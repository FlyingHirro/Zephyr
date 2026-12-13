I reviewed your [`p0-reliability`](https://github.com/FlyingHirro/Zephyr/tree/p0-reliability) branch at commit [`d9bf773`](https://github.com/FlyingHirro/Zephyr/commit/d9bf77372b2562031723c86c8d3fbd018106d013).

And honestly? **This is a substantial improvement over master.** You've addressed several of the fundamental architectural problems I identified.

But I'm glad you said *somewhat* implemented, because I managed to break it again.

**My recommendation is to keep the branch open and hold off on merging.**

# 1. Updated assessment

| Category | Previous | Now |
|---|---:|---:|
| Data integrity | 2/10 | **5.5/10** |
| Frontend architecture | 4.5/10 | **6/10** |
| Rust backend | 7/10 | **7.5/10** |
| Testing | 6/10 | **7/10** |
| Maintainability | 4.5/10 | **5.5/10** |
| Release readiness | 3/10 | **4.5/10** |

You've made meaningful progress. The remaining issues increasingly involve interactions between operations, failed requests and asynchronous timing.

## P0 completion estimate

| Milestone | Estimated completion | Verdict |
|---|---:|---|
| P0.1 — Document ownership | 80% | Good foundation |
| P0.2 — Navigation and shutdown | 55% | Significant issues remain |
| P0.3 — Reliable storage | 65% | Needs hardening |
| P0.4 — Task editing | 65% | Partially reliable |
| P0.5 — Canvas preservation | 70% | Improved considerably |
| **Overall** | **~67%** | **Keep working** |

These percentages represent my assessment of functional readiness, rather than the number of completed checkboxes.

---

# 2. What you genuinely fixed

I reran the original failure scenarios against your new frontend using Chromium and disposable vaults.

| Original issue | Result |
|---|---|
| Switching notes before autosave | ✅ Fixed in my test |
| Accidentally rewriting the next note | ✅ Fixed |
| Clicking a task erasing an existing unsaved paragraph | ✅ Fixed in the original scenario |
| Ctrl+S overwriting an external modification | ✅ Conflict detected |
| Autosave overwriting an external modification | ✅ Conflict detected |
| Unsupported canvas being silently overwritten | ✅ Read-only protection works |
| Canvas file nodes losing their references | ✅ Preserved |
| 2,300-character canvas text being truncated | ✅ Preserved |
| Moving completed tasks into Today | ✅ Correctly reopened |
| Editing without an active document | ✅ Editor disabled |
| Preserving CRLF when editing a note | ❌ Still broken |

The most satisfying result was the original autosave regression.

### Before

```text
Alpha.md: Original content
Beta.md:  Unexpectedly rewritten
Status:   Saved
```

### After

```text
Alpha.md: New draft
Beta.md:  Original bytes preserved exactly
Status:   Opened
```

That's the behavior I wanted to see.

---

# 3. Your best architectural decision

## `src/core/documents.js`

[View source](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/core/documents.js)

This is easily my favorite change in the entire branch.

You now have document sessions containing:

```javascript
{
    id,
    path,
    generation,
    content,
    snapshot,
    edits,
    savedEdits,
    writing,
    savedRevision,
    diskRevision,
    dirty,
    state,
    readOnly
}
```

The separation between local edit counters and disk revisions is particularly important.

I also like:

- The injectable scheduler.
- DOM-independent persistence logic.
- Explicit conflict outcomes.
- Exclusive file creation.
- Document-owned autosave timers.
- The distinction between saved and pending edits.
- The new regression tests.

This is a module worth keeping and developing further.

However, the main application controller still circumvents some of the protections this module provides.

---

# 4. Critical remaining bugs

## 🔴 P0 — You can still lose text while switching notes

**Confirmed through browser testing with a deliberately delayed file read.**

You fixed the original autosave problem. There's another timing window.

### Reproduction

1. Open Alpha.
2. Disable autosave.
3. Click Beta.
4. While Beta is loading, continue typing in Alpha.
5. Allow Beta to finish loading.
6. Return to Alpha.

My result:

```text
Before Beta finished loading:
    Alpha contained "late edit"
    Status: Unsaved

After Beta opened:
    Alpha remained in the dirty session list

After returning to Alpha:
    Original disk contents displayed
    Dirty sessions: 0
    "late edit" disappeared
```

### Why it happens

In [navigate(), lines 565–590](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/app.js#L565-L590), you resolve the current document before requesting the next one.

```javascript
if (!(await settleCurrent('switching documents')))
    return false;
```

Then you asynchronously read the destination.

During that read, the previous editor remains editable.

When the destination arrives, navigation proceeds without checking whether new edits occurred. Returning to Alpha subsequently creates a fresh session that replaces its existing dirty session.

### Fix

- Capture the outgoing session ID and edit counter.
- Recheck both after the destination finishes loading.
- Preserve existing dirty sessions when reopening documents.
- Prevent navigation from replacing a dirty session without resolving it.

Your navigation sequence counter handles competing navigation requests. It doesn't handle edits that happen during navigation.

---

## 🔴 P0 — Task editing can still destroy unsaved work

**Confirmed through browser testing.**

This time I started with a clean document.

1. Click a checkbox in the Tasks panel.
2. Delay the backend task response.
3. Continue writing in the editor.
4. Allow the task response to complete.

### Actual result

```text
Before response:

- [ ] First
[[Projects/Gamma]]
late edit
```

```text
After response:

- [x] First
[[Projects/Gamma]]
```

The newly typed paragraph disappeared.

The status returned to `Opened`.

The problem is in [editTask(), lines 2385–2389](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/app.js#L2385-L2389).

```javascript
if (session && docs.current(t.file) === session) {
    const next = await docs.reload(session, transport);
    if (next) adopt(next);
}
```

You verify that it's the same session, but you don't verify that the session remained unchanged.

### My recommendation

**Every task modification affecting the active note should go through the editor buffer, regardless of whether the document is currently dirty.**

That eliminates this particular split between clean and dirty editing behavior.

It also solves another inconsistency I confirmed:

| Manual autosave mode | Current behavior |
|---|---|
| Clean note, click checkbox | Immediately writes to disk |
| Dirty note, click checkbox | Remains unsaved |

The same user action should have predictable persistence behavior.

---

## 🔴 P0 — Deleting a note loses its unsaved draft

**Confirmed.**

Your new trash implementation is a significant improvement over permanent deletion.

Unfortunately, it only preserves what was already on disk.

I tested:

1. Disable autosave.
2. Open Alpha.
3. Type a unique paragraph.
4. Delete Alpha.
5. Inspect `.trash` and the recovery journal.

The trash contained the original disk version.

The new paragraph was nowhere in the disposable vault.

[deleteFlow(), lines 2957–2981](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/app.js#L2957-L2981) cancels the pending timer and moves the existing file before dropping the session.

Your confirmation dialog says:

> Nothing is deleted outright: put the file back to restore it.

That is misleading when unsaved changes exist.

### Fix

For dirty documents, offer explicit choices:

- **Save and move to trash**
- **Discard changes and move to trash**
- **Cancel**

Alternatively, preserve the current draft as a recoverable copy before moving the original.

---

## 🔴 P0 — The second window-close request bypasses protection

**Found through Rust source inspection. Requires native verification.**

This is arguably the most concerning implementation decision in the branch.

[lib.rs, lines 2606–2619](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src-tauri/src/lib.rs#L2606-L2619)

```rust
let already_asked = window
    .state::<AppState>()
    .close_asked
    .swap(true, Ordering::Acquire);

if already_asked {
    return;
}

api.prevent_close();
```

Consider this sequence:

1. I have an unsaved note.
2. I click the window's close button.
3. Zephyr asks whether to save.
4. I cancel.
5. I continue working for an hour.
6. I click close again.

The Rust flag remains set after cancellation. The next close request is allowed through without repeating the protection.

The same issue can occur following a failed save.

### Fix

Replace the boolean with explicit states.

```text
Idle
  ↓
WaitingForResolution
  ├── Cancel → Idle
  ├── Failure → Idle
  └── Success → AuthorizedToClose
```

Only an explicitly authorized close should bypass the guard.

Repeated close requests while a dialog is pending should focus the existing dialog.

---

## 🔴 P0 — Your recovery journal has filename collisions

**Confirmed against the harness. The Rust implementation uses the same naming rule.**

This one is subtle.

[lib.rs, lines 607–616](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src-tauri/src/lib.rs#L607-L616)

```rust
flat.replace(['/', '\\'], "-")
```

This means two different documents can produce identical journal filenames.

| Document | Journal filename |
|---|---|
| `Projects/Gamma.md` | `Projects-Gamma.md.zjournal` |
| `Projects-Gamma.md` | `Projects-Gamma.md.zjournal` |

I created both notes.

Then I generated a conflict for the first document, verified that the journal existed, and successfully saved the second document.

The first document's recovery journal disappeared.

### Fix

Mirror the vault directory structure inside the journal:

```text
.zephyr-journal/
├── Projects/
│   └── Gamma.md.zjournal
└── Projects-Gamma.md.zjournal
```

Alternatively, use a stable, collision-resistant identifier derived from the complete vault-relative path.

Also address these related issues:

- Journal writes currently use direct `fs::write()`.
- Journal write errors are frequently discarded with `.ok()`.
- Missing-file saves don't create a journal entry.
- The 1 MB journal limit can leave larger drafts without recovery.
- Reading an external revision through `docs.reload()` can clear an existing journal automatically.

Your recovery system needs reliability guarantees of its own.

---

# 5. The conflict system needs another iteration

The ordinary conflict detection worked correctly.

I tested both manual saving and automatic saving after modifying the underlying file externally.

Neither silently overwrote the external version.

That's a major improvement.

However, I found another scenario.

### Reproduction

1. Write a local draft.
2. Modify the file externally to version B.
3. Attempt to save.
4. Zephyr correctly opens the conflict dialog.
5. Modify the file externally again to version C.
6. Choose Overwrite.

Zephyr overwrote version C without detecting that it had changed since the conflict was presented.

The request contained:

```json
{
  "expectedRevision": null
}
```

This comes from [documents.js, line 255](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/core/documents.js#L249-L259).

### Recommended behavior

An overwrite decision should authorize replacement of the specific version the user was shown.

```text
Original revision: A
First external revision: B
User approves replacing: B
Current actual revision: C

Result: Present a new conflict.
```

You already have most of the necessary machinery.

---

# 6. Canvas — considerable improvement, two major problems

The original canvas failure is largely fixed.

I successfully saved an edited board containing:

- A file node referencing `Alpha.md`.
- A 2,300-character text node.
- A standard `fromNode` / `toNode` edge.

All three survived.

## Problem A — Top-level metadata disappears

Your Rust implementation correctly preserves unknown top-level JSON fields using `#[serde(flatten)]`.

Your frontend discards them.

[canvas.js, lines 533–562](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/canvas.js#L533-L562)

I opened a board with the following structure:

```json
{
  "canvas": "1.0",
  "meta": {
    "title": "my custom board"
  },
  "nodes": [],
  "edges": []
}
```

After moving a node on the populated test board and saving, the resulting file contained only `nodes` and `edges` at the top level.

The custom node property survived. The document metadata disappeared.

Your new tests check unknown node and edge fields, but miss document-level fields.

## Problem B — Deleting a connected node breaks standard canvases

[canvas.js, line 504](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/canvas.js#L501-L515)

```javascript
doc.edges = doc.edges.filter(
    e => e.fromId !== id && e.toId !== id
);
```

You've implemented an `endsOf()` helper supporting both edge formats, but this removal path still uses only the legacy fields.

I deleted a node connected through a standard JSON Canvas edge.

Zephyr attempted to save a board containing one remaining node and one dangling edge.

The backend correctly refused to save it.

Then Zephyr displayed an **Outside change** dialog, despite no outside change occurring.

I selected **Save a copy**.

Zephyr reported:

```text
Copy written as Other-conflict
```

I attempted to reopen that copy.

```text
Edge "e1" points at a node that is not on the canvas
```

**The recovery action created a document Zephyr could not reopen.**

The copy path bypasses canvas validation by using the generic `create_file` command.

This needs addressing before P0.5 can be considered complete.

---

# 7. Performance regression introduced by P0

This is something I would fix relatively soon.

[documents.js, lines 158–166](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/core/documents.js#L158-L166)

```javascript
session.editRevision = revisionOf(textOf(session));
```

Every editor input now computes a complete document hash using two passes of BigInt arithmetic.

I measured the direct `docs.touch()` operation in Chromium.

| Document size | Measured time |
|---|---:|
| 1 MiB | Approximately **184 ms** |

That's a single measurement in my environment, excluding the rest of the editor's processing.

You already have an edit counter.

```javascript
session.edits += 1;
```

Use that counter for ordinary editing. Compute content hashes when necessary for persistence or comparison.

There's also a second performance issue. [writeDocument()](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/app.js#L673-L682) temporarily makes the editor read-only during every save.

I delayed an autosave response and typed `def` after `abc`.

```text
Expected: abcdef
Actual:   abc
```

The keystrokes were ignored.

Your save engine already supports distinguishing edits made during a write. Let it handle that responsibility during routine autosaves. Reserve editor locking for transitions that genuinely require it.

---

# 8. The flush implementation can freeze the interface

[documents.js, lines 287–310](https://github.com/FlyingHirro/Zephyr/blob/d9bf773/src/core/documents.js#L287-L310)

When a document is already being written, `save()` returns `busy`.

`flush()` immediately tries again.

And again.

And again.

I tested the engine with a simulated write scheduled to complete after 5 ms and a deliberately shortened 150 ms flush timeout.

```text
Expected: Save finishes after approximately 5 ms

Actual:
    Flush timed out after 150 ms
    Original save subsequently completed
```

The repeated asynchronous retries can starve the event loop, preventing the original operation from completing.

Your production timeout is eight seconds.

### Fix

Store the active write promise on the session and await it when another operation needs to flush that document.

Then check whether additional edits still need saving.

This should be one of your next commits because it directly affects shutdown reliability.

---

# 9. Test results

I verified the branch files against their GitHub blob hashes before running the review.

| Suite | Result |
|---|---|
| JavaScript tests | **445/445 passed** |
| Existing rapid-switch browser regression | ✅ Passed |
| Existing read-only canvas browser regression | ✅ Passed |
| Python discovery | **49 passed, 1 failure, 3 errors** |
| Rust native suite | Unverified |

The four Python issues require some context.

### Node test runner

Your Python wrapper runs:

```bash
node --test tests/
```

That failed under Node 24.22.3 in my environment.

Both of the following worked:

```bash
node --test
```

```bash
node --test tests/*.test.mjs
```

### Generated Tauri schemas

Three tests require generated files under:

```text
src-tauri/gen/schemas/
```

Those files are intentionally excluded by `.gitignore`.

A fresh checkout without a previous Tauri build therefore fails these tests.

Run the necessary generation step before executing the manifest tests in CI.

I couldn't independently run the Rust tests because the environment still lacks the native Rust and WebKitGTK development toolchain. My findings about close handling and Windows replacement are therefore source-level observations.

---

# 10. Updated worklist before merging

Here's what I'd put at the top of your roadmap now.

| Priority | Change | Estimated effort |
|---|---|---:|
| 🔴 Critical | Fix close cancellation and authorization | 1–3 hours |
| 🔴 Critical | Preserve edits during navigation | 2–4 hours |
| 🔴 Critical | Route active task changes through the buffer | 2–4 hours |
| 🔴 Critical | Protect unsaved drafts during deletion | 1–2 hours |
| 🔴 Critical | Eliminate recovery journal collisions | 2–3 hours |
| 🔴 Critical | Await pending writes during flush | 1–3 hours |
| 🔴 Critical | Validate canvas copies and preserve metadata | 2–4 hours |
| High | Revalidate explicit conflict overwrites | 1–3 hours |
| High | Preserve edited CRLF documents | 1–2 hours |
| High | Remove per-keystroke BigInt hashing | 1–2 hours |
| High | Stop locking the editor during routine autosave | 1–3 hours |
| High | Verify native Windows replacement behavior | 2–5 hours |
| High | Expand regression coverage and fix clean-checkout tests | 4–8 hours |

**Estimated remaining work: approximately 21–46 focused hours.**

These are rough estimates including verification, with some opportunities to combine related changes.

---

# 11. One thing I want to be particularly honest about

Your `ZEPHYR_RELIABILITY_REVAMP.md` currently says that every P0 checkbox except two has been completed.

I would reopen several of those boxes.

You've implemented much of the intended functionality, but the acceptance criteria still fail in some important situations.

For example:

| Claimed capability | Actual status |
|---|---|
| Every edit has an owner | Mostly true |
| Unsaved edits survive navigation | Incomplete |
| External modifications are protected | Mostly true |
| Every failed save has a recovery draft | Incomplete |
| Task editing preserves unrelated changes | Incomplete |
| Canvas round trips are lossless | Incomplete |
| Window closing safely resolves unsaved changes | Incomplete |

Also, the roadmap file has escaped Markdown headings, escaped emphasis and numerous `&nbsp;` entries. Clean that up when convenient so it renders properly on GitHub.

---

# Final verdict

I'm considerably more optimistic about Zephyr after reviewing this branch.

You responded to the previous review by addressing the underlying persistence architecture. The introduction of a dedicated save engine, revision checks, temporary-file replacement, recovery journals, exclusive creation and browser regression tests represents meaningful engineering progress.

The next challenge is making those systems cooperate correctly under adverse conditions.

| Question | Answer |
|---|---|
| Is this branch substantially better than master? | **Absolutely.** |
| Was the architectural direction correct? | **Yes.** |
| Are the original critical bugs largely addressed? | **Yes.** |
| Can I still reproduce data loss? | **Yes.** |
| Would I merge it today? | **No.** |
| Should you start P1? | **No.** |
| Should you rewrite everything again? | **Definitely not.** |

My biggest recommendation now is to start treating **every `await` between reading application state and modifying application state as a potential source of stale information.**

That principle alone would have prevented several of the remaining bugs.

You've made substantial progress in a short amount of time. Keep the architecture you've introduced, fix the remaining failure paths, and resist the temptation to declare P0 finished simply because the existing tests pass.
