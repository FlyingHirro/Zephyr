\# Zephyr reliability roadmap

&nbsp;

\*\*Next milestone — protect every edit.\*\* A user should be able to type, switch notes, tick a task and close the app without having to think about a timer.

&nbsp;

\[Repository\](https\://github.com/FlyingHirro/Zephyr) · \[Reviewed revision \`b31aae4\`\](https\://github.com/FlyingHirro/Zephyr/commit/b31aae48147a75b063e3dc7818fc69843731427c) · 11 December 2026

&nbsp;

This is a proposed work plan. Links point to the reviewed revision so the evidence stays readable after the code moves.

**Local status after the P0 session.** Every P0 box below is ticked except two, which no local suite can close: the native window-close and keyboard-quit check (the app defers \`CloseRequested\` and asks the page to flush, but that has to be watched in a packaged build), and the native Windows/Linux replacement review with its validation-to-replacement race. Evidence behind the ticked boxes: \`node --test tests/\` (447 checks, including \`tests/documents.test.mjs\` and the read-only canvas checks), \`cargo test --locked --lib\` (51 tests), \`python -m unittest discover -s tests\` (53 tests: the harness mirror, the Chromium layout checks, the Chromium regression checks ported from the appendix into \`tests/test_note_switch.py\`, \`tests/test_node_suites.py\` which runs the Node suites, and \`tests/test_tauri_manifests.py\` which reads the capability and schema files).

&nbsp;

\#\# Where to start

&nbsp;

\*\*Open the first pull request for one bug.\*\* Type in Alpha, immediately open Beta, and make sure the edit reaches Alpha while Beta stays byte-for-byte identical. There is a runnable \[regression test at the end\](\#appendix). I ran it against the reviewed commit and it caught both failures.

&nbsp;

Keep the Rust core, vanilla frontend, plain Markdown files and CLI. Freeze feature additions while you fix persistence. A framework migration would leave the most important design question unanswered. Which document owns each pending change?

&nbsp;

\| Order \| Work item \| Dependency \| Evidence required to close it \|

\|---\|---\|---\|---\|

\| 1 \| P0.1 — Bind saves to documents \| None \| A rapid switch writes only Alpha \|

\| 2 \| P0.2 — Guard navigation, rename and close \| P0.1 \| Failed saves preserve the draft and block the transition \|

\| 3 \| P0.3 — Detect conflicts and replace files safely \| P0.1 \| Outside edits and interrupted writes survive \|

\| 4 \| P0.4 — Unify task edits \| P0.1 and P0.3 \| The intended checkbox changes and other text survives \|

\| 5 \| P0.5 — Protect imported canvases \| Start with read-only protection now \| Every accepted write can be reopened without missing content \|

\| 6 \| P1.1–P1.5 — Repair editing workflows \| Relevant P0 items \| The workflow checks below pass \|

\| 7 \| P2.1–P2.3 — Reduce background work and maintenance \| Start measuring now \| Repeatable benchmarks and automated tests \|

\| 8 \| Release checklist \| P0 and P1 complete \| Evidence from packaged builds on supported platforms \|

&nbsp;

\*\*P0\*\* blocks trusting the app with real data. \*\*P1\*\* blocks a credible public alpha. \*\*P2\*\* improves performance and maintainability. These priorities are recommendations. Fixing the first issue alone will not make a vault safe.

&nbsp;

\#\#\# What the review established

&nbsp;

\- The existing suites passed 405 JavaScript checks and 37 Python tests, including Chromium layout testing. The review used the installed Chromium executable with Playwright.

\- Browser observations below used Zephyr’s real frontend with \[the Python IPC harness\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/dev/ipc-harness/server.py) and disposable vaults. A harness result establishes frontend behavior under that backend. It cannot establish native filesystem timing or desktop event behavior.

\- Rust, Cargo and WebKitGTK development libraries were unavailable during the review. Rust findings are from source inspection. Native tests, native performance and crash recovery still need verification.

\- Items described as proposed behavior or acceptance checks are targets for future work. They do not imply every failure mode was observed.

&nbsp;

\#\#\# First working session

&nbsp;

1\. Create a branch for note switching. Keep unrelated formatting, file moves and new features out of the diff.

2\. Copy the \[appendix\](\#appendix) into \`tests/test\_note\_switch.py\`. Run it from the repository root. Confirm the failure includes the unexpected Beta write.

3\. Trace the timer from \[editor input\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2619-L2626) to \[saveNow\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L551-L563) and \[openFile\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L472-L501). Write down where the path and text come from at each step.

4\. Implement P0.1. Run the test again, then add a case with a delayed save response and a second edit.

5\. Attach before-and-after test output to the pull request. Review the diff for every assignment to the current document, dirty state and save indicator.

&nbsp;

Use throwaway vaults for all examples below. The current application can overwrite files during these tests.

&nbsp;

\#\# P0.1 — Make one document own each save

&nbsp;

\*\*Observed.\*\* With the default 700 ms delay, I typed in Alpha and opened Beta before the timer expired. Alpha still contained its old text. The only write targeted Beta and converted its CRLF line endings to LF. The status said Saved.

&nbsp;

\*\*Cause.\*\* The timer stores a callback. When the callback eventually runs, it reads the current file and textarea. Opening a document changes both. After awaiting the write, the callback reads the editor again, so an earlier response can also acknowledge text that was never sent.

&nbsp;

\*\*Start here.\*\* \[Save state and write logic\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L505-L563) · \[Autosave preference\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L1338-L1347) · \[Rename flush\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2351-L2375)

&nbsp;

\#\#\# Smallest safe first patch

&nbsp;

\- \[x\] Give the open document a stable session ID, a path and an edit counter. Increment the counter on any content mutation, including programmatic editing commands.

\- \[x\] On input, schedule a save belonging to that session. Capture a snapshot of the path, exact text and edit counter before sending a write. A timer from an inactive session must never read another session’s textarea.

\- \[x\] For the first patch, await a successful save of a dirty autosaved note before switching. Cancel the pending timer first. If the user has disabled autosave, follow the manual-mode choice in P0.2.

\- \[x\] Allow one write at a time per document. If the user types while a write is in flight, keep the newer draft dirty. Advance the saved counter only to the counter sent. Save the newest pending version next.

\- \[x\] A completion may update the status of its own session only. A failed write must return a failure to its caller. Showing a dialog and returning success lets the next operation continue.

\- \[x\] Derive the dirty indicator from document state. Remove CSS-class checks from persistence decisions and stop calling \`markSaved()\` when changing preferences.

&nbsp;

A useful minimal model is shown below. The names are suggestions.

&nbsp;

\`\`\`text

sessionId       unique for this opening of the document

vaultId         changes when the vault changes

path            destination owned by this session

draft           current editable content

editRevision    number of the latest edit

savedRevision   latest edit confirmed written

diskRevision    version read from disk or returned by a successful write

saveState       idle / writing / failed / conflict

dirty           editRevision differs from savedRevision

\`\`\`

&nbsp;

Keep the edit counter separate from the disk version. The former orders work inside Zephyr. The latter detects changes from other programs.

&nbsp;

\#\#\# Acceptance checks

&nbsp;

\- \[x\] Alpha → Beta before the timer fires saves the exact new Alpha text. Beta receives zero write requests and its original bytes survive.

\- \[x\] Type revision 2 while revision 1 is saving. When revision 1 completes, the editor still contains revision 2 and remains dirty until revision 2 succeeds.

\- \[x\] Press Ctrl+S while a timer is pending. One successful save of that revision is sufficient. The previous timer cannot write again after navigation.

\- \[x\] Disable autosave with a pending edit. No pending timer writes the draft after the setting changes, and the draft still shows as unsaved.

&nbsp;

\*\*Avoid the tempting one-line fix.\*\* Clearing the timer on navigation prevents the wrong write but still loses Alpha. Capturing the old path while reading the new textarea can write Beta’s contents into Alpha. Test the destination and the bytes together.

&nbsp;

\#\# P0.2 — Give every way of leaving a document the same rules

&nbsp;

\*\*Observed.\*\* On a fresh vault I could type into an editor with no active file. Ctrl+S returned without saving. Separately, code inspection shows that note, canvas and vault switches follow different timer rules. Rename attempts a flush, but a failed save can be swallowed.

&nbsp;

\*\*Start here.\*\* \[Vault selection\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L353-L373) · \[View visibility\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L703-L739) · \[Canvas open and save\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L918-L960) · \[Rename and delete\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2351-L2410) · \[Tauri application setup\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1961-L2001)

&nbsp;

Create one transition function. Route tree selections, links, search, switcher, graph nodes, database rows, task jumps, new documents, vault changes, rename and close through it. Check for pending work \*\*before\*\* invoking \`open\_vault\`, because the backend changes the active vault during selection.

&nbsp;

\| Current state \| Proposed behavior \|

\|---\|---\|

\| Vault selected, no file \| Show New note and Open note. Disable editing until there is a destination. \|

\| Clean document \| Open the requested target. Keep the old document visible if reading fails. \|

\| Dirty, autosave enabled \| Cancel the timer, await all required writes, then continue. \|

\| Dirty, manual mode \| Offer Save, Discard and Cancel. Cancel keeps the draft and current selection. \|

\| In-flight write \| Wait for its result. If another edit arrived, resolve that edit too. \|

\| Write failed or conflict detected \| Keep the current draft and location. Offer recovery before navigation. \|

\| Delete requested \| Confirm the exact target. Prevent a pending write from recreating a deleted file. Prefer recoverable deletion. \|

&nbsp;

\- \[ \] Handle desktop close requests at the Tauri window boundary. Defer closing while resolving unsaved work. Test the window close control and keyboard quit in native builds.

\- \[x\] Give each navigation request a sequence number. If Beta loads after the newer request for Gamma, ignore Beta’s response.

\- \[x\] Apply the same policy to canvas timers. \[touchCanvas\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L876-L883) currently schedules a fixed 700 ms save. Decide whether manual mode covers canvases and make the preference label explicit.

\- \[x\] Before changing a vault, resolve the old session. Then clear the old editor content, selections, view caches, delayed callbacks and vault-specific filters. Reject stale responses from the old vault.

\- \[x\] When a user types during a transition, retain the new edit or temporarily lock the editor while the final write completes.

&nbsp;

\*\*Done when\*\* opening an empty vault cannot produce an unsavable draft, Cancel leaves the screen and bytes unchanged, and an injected write failure stops rename, close and vault switching. Repeat note → canvas → note with an edit at each step.

&nbsp;

\#\# P0.3 — Preserve both sides of an external edit

&nbsp;

\*\*Observed.\*\* I edited Alpha locally, changed it outside Zephyr, waited for the changed-on-disk badge, then pressed Ctrl+S. The external revision disappeared. Autosave also overwrote a competing edit in a separate test.

&nbsp;

\*\*Start here.\*\* \[Disk polling and saving\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L519-L563) · \[Read, write and create commands\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L962-L999) · \[Watcher callback\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2821-L2841) · \[CLI exclusive creation\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/cli.rs\#L205-L230)

&nbsp;

\#\#\# Change the storage contract

&nbsp;

\| Operation \| Proposed contract \|

\|---\|---\|

\| Read \| Return content plus an opaque revision derived from the actual bytes read. Retain line-ending and final-newline information. \|

\| Save existing \| Send path, expected disk revision and proposed content. Return the new disk revision or a typed conflict, missing-file or I/O error. \|

\| Create \| Require a new destination. Reuse the CLI’s exclusive-create semantics so a collision cannot overwrite another file. \|

\| Resolve conflict \| Offer Compare, Save a copy, Reload and explicit Overwrite. Confirm destructive choices and recheck the version being replaced. \|

&nbsp;

\- \[x\] Serialize Zephyr’s own writes per file in Rust. Compare the expected revision against the file as part of the save operation, even if no watcher event arrived. Modification time alone can miss changes.

\- \[x\] Write the complete new bytes to a uniquely created temporary file beside the target. Preserve applicable permissions, flush and sync as appropriate, revalidate the target and use a platform-tested replacement operation. Clean up failed temporary writes. Never delete the original first.

\- \[ \] Keep the original file recoverable if replacement fails. Review native Windows and Linux behavior separately. Atomic replacement prevents partial content, but an unrelated process may still write between validation and replacement. Test that race and document the limits of the protection.

\- \[x\] On conflict, suspend automatic retries for this document. Preserve the local buffer and the outside revision until the user chooses. Never let the watcher dismiss an unresolved conflict by itself.

\- \[x\] Treat external deletion or rename as a distinct result. Ask before recreating the old path.

\- \[x\] Update the editor’s baseline using the successful write response. A cached index timestamp may still describe the version before the save.

\- \[x\] Add bounded recovery copies or a draft journal with an explicit retention policy. Keep recovery files out of normal indexing. Explain where copies live and how to remove or restore them.

&nbsp;

\*\*Failure tests.\*\* Inject failures before writing, during temporary-file output and immediately before replacement. For each one, compare original bytes, verify the local draft remains available and confirm the UI offers retry. Change a document externally with the same timestamp, try Ctrl+S and autosave separately, then verify neither path silently chooses a winner. Test both a missing file and a file created by another application at the requested destination.

&nbsp;

\#\# P0.4 — Make the editor, preview, Tasks and Kanban agree

&nbsp;

\*\*Observed.\*\* With autosave off, I appended text and clicked a task in the side panel. The app checked the box on disk, reloaded the older file into the editor and marked it Saved. My paragraph disappeared. In another test I inserted a task externally above two existing tasks. Clicking Second checked First.

&nbsp;

\*\*Start here.\*\* \[Preview\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L633-L649) · \[Task panel\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L1891-L1903) · \[Board\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2130-L2150) · \[Checkbox mutation\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1144-L1171) · \[Date mutation\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1492-L1518)

&nbsp;

\- \[x\] Build one task operation with the source path, expected revision, line, expected task text, desired completion state and optional due-date change. Prefer setting a desired state over flipping a checkbox on every retry.

\- \[x\] For the active document, edit the current buffer through the editor’s normal change path. Preserve unrelated edits, caret, scroll and undo where supported. In manual mode, keep the change unsaved.

\- \[x\] For another document, validate the revision and task at the recorded line. Refresh stale rows. If two candidates are identical, ask the user to choose again. Never guess based only on line number.

\- \[x\] Change only the leading task marker and recognized date token. Rust’s current whole-line replacement can also alter literal checkbox examples. Preserve CRLF, indentation and the original terminal newline.

\- \[x\] Commit completion and date changes together. Moving a card from Done into Today should reopen it and set the intended date in one operation. Keep the previous card position if saving fails.

&nbsp;

\*\*Fixture.\*\* Start with these lines, then append an unsaved paragraph and try each task control.

&nbsp;

\`\`\`text

\- \[ \] First

\- \[ \] Second — example text \[ \] must stay unchanged

\- \[x\] Finished 📅 2026-12-10

\`\`\`

&nbsp;

\*\*Done when\*\* only the selected marker changes, the paragraph survives, duplicate task labels are handled safely, and a failed write leaves both the note and board recoverable. Run the test with autosave on and off.

&nbsp;

&nbsp;

\#\# P0.5 — Make canvas saves reversible

&nbsp;

\*\*Observed.\*\* I opened a canvas containing a file node pointing to \`Alpha.md\` and a 2,300-character text node. After Ctrl+S, the file node had become empty text and 300 characters were missing. In a separate harness test, Zephyr wrote a 558,664-byte canvas and refused to reopen it. The read limit is 512,000 bytes.

&nbsp;

\*\*Start here.\*\* \[Rust schema\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L135-L179) · \[Normalization\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1193-L1265) · \[Read and write\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1273-L1298) · \[Frontend conversion\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/canvas.js\#L456-L491) · \[JSON Canvas specification\](https\://jsoncanvas.org/spec/1.0/)

&nbsp;

\#\#\# Immediate protection

&nbsp;

\- \[x\] Change the \[README compatibility claim\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/README.md\#L20) now. Describe the supported subset and advise using copies of imported boards.

\- \[x\] Detect unsupported types, fields, lengths and edge shapes \*\*before\*\* normalizing or dropping data. Open these boards read-only until a lossless write is possible. Disable autosave and Ctrl+S for the original path in this mode.

\- \[x\] Serialize the candidate once, check the exact UTF-8 byte length, then write those same bytes through P0.3. Reject oversized results without changing the original. Python’s character count and Rust’s byte count can differ.

&nbsp;

\#\#\# Full implementation

&nbsp;

\- \[x\] Retain original JSON properties at document, node and edge level. Keep display-only geometry clamps separate from persisted coordinates. Merge deliberate user edits into the original data.

\- \[x\] Support the standard \`fromNode\` and \`toNode\` edge names. Preserve existing Zephyr boards using \`fromId\` and \`toId\`. Document how users can explicitly convert older files.

\- \[x\] Support or preserve file, group, URL and text nodes. Keep the standard URL field distinct from Zephyr’s internal note-link representation.

\- \[x\] Reject edits beyond the supported limits with a clear message. Never truncate existing text or labels silently.

&nbsp;

\*\*Round-trip fixtures\*\*

&nbsp;

\| Input \| Required result \|

\|---\|---\|

\| File node pointing to \`Alpha.md\` \| Type and target survive, or original is read-only \|

\| 2,300-character text node \| All 2,300 characters survive \|

\| Unknown property and custom edge styling \| Editing one other node preserves those values \|

\| Standard edges and legacy Zephyr edges \| Correct endpoints survive reopening \|

\| Multi-byte text around 512,000 bytes \| Reader and writer agree at, below and above the limit \|

\| 260 nodes with 2,000 ASCII characters each \| Reject the oversized candidate before writing, or support reopening it under a revised limit \|

&nbsp;

Compare parsed JSON for untouched fields after an intentional edit. When opening and closing without edits, require that there was no write at all.

&nbsp;

\#\# P1 — Repair the workflows people use every day

&nbsp;

\#\#\# P1.1 — Resolve links consistently and keep dotted names visible

&nbsp;

\*\*Observed.\*\* The index resolved \`\[\[Projects/Gamma\]\]\`, but clicking it attempted to create the existing Markdown file. Renaming Alpha to \`Release 1.2\` produced a file named exactly \`Release 1.2\`. The file remained on disk and disappeared from the Markdown tree.

&nbsp;

\*\*Trace.\*\* The \[frontend resolver\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L694-L699) removes the extension from the requested identifier while \[relPath\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L335-L349) retains it on file paths. The \[Rust index\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L723-L756) uses a different key. \[Frontend rename\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2362-L2374) and \[Rust rename\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1110-L1141) both treat any dot as an extension.

&nbsp;

\- \[ \] Define one canonical relative key. Normalize separators and the recognized trailing extension consistently. Prefer exact vault-relative paths, then unambiguous bare names. Offer a picker for ambiguous bare names.

\- \[ \] Reuse the same resolution result for preview clicks, the Links panel, graph, backlinks and CLI. Keep heading anchors and aliases separate from file lookup.

\- \[ \] Derive the destination extension from the original document type. Preserve dots in the title. Reject collisions without changing the old name. Prevent accidental conversion between Markdown and canvas.

\- \[ \] Update the selected path, remembered session, pins, recents and cache after a successful rename. Decide separately whether inbound links should be rewritten. Preview any multi-file rewrite before applying it.

&nbsp;

\*\*Done when\*\* \`\[\[Projects/Gamma\]\]\`, \`\[\[Projects/Gamma.md\]\]\` and \`\[\[Projects/Gamma\#Plan\|Work\]\]\` find the existing note. With both \`Gamma.md\` and \`Projects/Gamma.md\`, the root-relative match wins for \`\[\[Gamma\]\]\`. Renaming to \`Release 1.2\` produces \`Release 1.2.md\`, survives reopening and leaves no file at the old path.

&nbsp;

\#\#\# P1.2 — Recognize external renames and keep views current

&nbsp;

\*\*Observed.\*\* After renaming Alpha outside the harness without changing content or modification time, the cached index still returned Alpha. The \[freshness check\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L836-L874) checks file count and timestamps relative to scan start. An unchanged count and older timestamps do not prove the path set is unchanged.

&nbsp;

\- \[ \] Compare canonical relative paths and per-file metadata against the previous snapshot. Invalidate old and new paths on rename. A full refresh is an acceptable first implementation when an event is ambiguous.

\- \[ \] Give each vault a change counter. If a filesystem change arrives during a scan, retain the invalidation and schedule another pass. Avoid clearing a newer change flag when an older build finishes.

\- \[ \] Coordinate \[watch events\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1915-L1959), \[frontend refresh\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L375-L395) and \[fallback polling\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2821-L2841). Coalesce duplicate requests and retry deferred work after a modal closes.

\- \[ \] Invalidate metadata rows when the vault or index revision changes. An open board or database needs updates even when no note is selected.

&nbsp;

\*\*Done when\*\* a rename with preserved mtime, a delete-plus-create with unchanged file count and an edit during a scan all converge on the real file set without restarting. A delayed response from vault A must never populate vault B.

&nbsp;

\#\#\# P1.3 — Make database filtering and navigation usable

&nbsp;

\*\*Observed.\*\* Typing \`Beta\` left only \`B\` in the field and moved focus to the page body. A row click changed the active note while the table stayed visible. A vault with a Projects folder displayed a blank folder button.

&nbsp;

\*\*Start here.\*\* \[Table rendering\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L1944-L2007) · \[Row clicks\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2009-L2045) · \[Folder helper\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/qol.js\#L395-L404) · \[Sort helper\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/qol.js\#L680-L691) · \[Rust note fields\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L60-L71)

&nbsp;

\- \[ \] Create the filter once. Update the results and count without replacing the focused input. Preserve selection and IME composition.

\- \[ \] Navigate through the shared document transition. Show the editor on success and retain enough table state to return to the same filter and sort.

\- \[ \] Build folder choices from a complete set of paths or metadata rows with a populated \`folder\` field. The current index entries lack that field. Give the root an explicit label and avoid duplicate blank buttons.

\- \[ \] Sort recognized numeric properties numerically. Keep empty values last in both directions and use a deterministic path tie-breaker. Document the column limit or add a column chooser.

\- \[ \] Replace the \[failed load → null → render → load\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L1916-L1948) cycle with explicit loading, empty, failed and ready states. Offer a retry button.

&nbsp;

\*\*Done when\*\* typing Beta without refocusing works, Projects lists its descendants, opening a result shows its editor, and a numeric column sorts \`2, 10, empty\` ascending and \`10, 2, empty\` descending. A failed metadata call stops after one request until retry.

&nbsp;

\#\#\# P1.4 — Use local calendar dates and predictable board moves

&nbsp;

\*\*Observed.\*\* Dragging a completed task to Today wrote a due date but kept the checked marker. The card stayed in Done. Source inspection also shows \[local date math followed by UTC conversion\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2053-L2067), which can shift the date near midnight.

&nbsp;

\- \[ \] Use local calendar components for Today, template dates, daily filenames and Insert Today. Keep timestamps for machine events separate from date-only task values.

\- \[ \] Define each board action once. Suggested rules follow the existing \[board UI\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L2130-L2150) and \[column classification\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/qol.js\#L741-L752).

&nbsp;

\| Destination \| Completed \| Due date \|

\|---\|---\|---\|

\| Overdue \| No \| Yesterday \|

\| Today \| No \| Today \|

\| Upcoming \| No \| Today plus three calendar days \|

\| Backlog \| No \| Remove date \|

\| Done \| Yes \| Preserve existing date \|

&nbsp;

\- \[ \] Do nothing when a card is dropped back into its current column. A task due tomorrow should keep that date if it remains in Upcoming.

\- \[ \] Test local midnight in UTC−08 and UTC+10 and a daylight-saving transition. Verify board labels, saved tokens and daily filenames agree after reopening.

&nbsp;

\#\#\# P1.5 — Give the filename and save status room

&nbsp;

At the configured \[1100 × 720 window size\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/tauri.conf.json\#L13-L21), the center pane measured 494 px in Chromium. The filename got \*\*0 px\*\*, the save label overlapped Preview, and the right panel covered Delete. The board needed 824 px inside that 494 px pane. This is a browser measurement. Repeat on native WebViews before choosing final breakpoints.

&nbsp;

\*\*Start here.\*\* \[Header markup\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/index.html\#L67-L92) · \[Header CSS\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/style.css\#L299-L332) · \[Board grid\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/style.css\#L1139-L1147) · \[Layout tests\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/dev/layout-check.py\#L40-L78)

&nbsp;

\- \[ \] Reserve space for a recognizable filename and save or conflict status. Keep only frequent actions visible at narrow pane widths. Move secondary and destructive actions to a keyboard-accessible overflow menu.

\- \[ \] Base layout changes on the actual editor pane width. Resizing a sidebar can break the header without changing the window width.

\- \[ \] Give the board and database a full-width option. If horizontal scrolling is intentional, make the affordance visible and every column reachable while dragging.

\- \[ \] Use native buttons or equivalent keyboard behavior for actionable rows. Give icon-only controls accessible names and visible focus states.

\- \[ \] Test 760 × 480, 1100 × 720, 1280 × 720 and 1440 × 900 with a loaded document, a long filename, a dirty state, a conflict and resized sidebars. Include keyboard-only navigation and increased text size.

&nbsp;

\*\*Done when\*\* each visible button’s center hits the intended control, the title has usable width, status text does not overlap actions, and every hidden action is available in the overflow menu. Extend the current layout suite with a real open document. A check that an element exists cannot catch a zero-width title.

&nbsp;

\#\# P2 — Make performance and maintenance measurable

&nbsp;

\#\#\# P2.1 — Stop work that the user cannot see

&nbsp;

\*\*Observed.\*\* During one roughly two-second editor-only harness run, the frontend sent two \`graph\_seed\` and 65 \`graph\_tick\` requests. I never opened the graph. This measured requests, not native CPU usage.

&nbsp;

\*\*Start here.\*\* \[Graph setup\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L832-L871) · \[Data updates\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/graph.js\#L64-L99) · \[Frame loop\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/graph.js\#L337-L372) · \[Rust graph limits\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1853-L1882)

&nbsp;

\- \[ \] While the graph is hidden, record that its data changed. Seed a simulation only when opening it. Stop the animation frame and backend simulation on exit.

\- \[ \] Tag simulation requests with a generation. Ignore responses from an older layout or a closed view. A late response must not restart the loop.

\- \[ \] On backend failure, enforce a conservative node limit before the quadratic JavaScript fallback. Handle the edge ceiling as well as the node ceiling.

\- \[ \] Count requests in a browser test. Opening a vault, editing, saving and switching notes without visiting Graph should produce zero seeds and zero ticks. Opening Graph must still settle, pan, zoom and support dragging.

&nbsp;

\#\#\# P2.2 — Benchmark the full editing experience

&nbsp;

The \[README measurements\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/README.md\#L201-L207) describe a specific developer machine. The \[existing Rust benchmark\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L2278-L2342) is a useful baseline for small synthetic notes. Keep both and add the following cases before making broader performance claims.

&nbsp;

\| Scenario \| What to record \|

\|---\|---\|

\| Start with an empty vault, then 1,200 and 10,000 mixed notes \| Time to first editable note, index duration and peak memory \|

\| Edit one note repeatedly for 60 seconds \| Median and 95th-percentile input delay, writes, full scans and graph requests \|

\| Search while typing a query quickly \| Time to latest results and count of stale responses rendered \|

\| Open a large image-heavy note, then switch away \| Preview time, memory after closing and retained assets \|

\| Edit externally while the board is open \| Delay until the correct card appears, number of refreshes \|

\| Leave the editor idle, then perform repeated view changes \| Idle CPU, memory and whether usage stabilizes \|

&nbsp;

Record OS, hardware, WebView version, build mode, fixture size and run count. Compare before and after on the same machine. Add a 50,000-note stress case only after the smaller runs are repeatable.

&nbsp;

The first places to measure are \[forced refresh after save\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src/app.js\#L551-L563), \[metadata rereads\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1382-L1415) and \[full-file search\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/src-tauri/src/lib.rs\#L1006-L1069). If scans dominate, update changed paths incrementally. If native UI stalls dominate, move expensive work off the UI thread and discard superseded results.

&nbsp;

\#\#\# P2.3 — Separate responsibilities without a rewrite

&nbsp;

The reviewed revision contains 2,841 lines in \`app.js\`, 2,632 in \`lib.rs\` and 1,119 in the Python mirror. The first extraction should protect the persistence rules. File length alone does not justify a rewrite.

&nbsp;

\| Suggested module \| Responsibility \| Test first \|

\|---\|---\|---\|

\| \`src/core/documents.js\` \| Drafts, revisions and session ownership \| An old acknowledgement cannot clear a newer edit \|

\| \`src/core/navigation.js\` \| Leave, save, cancel and open decisions \| A failed save blocks a transition \|

\| \`src/core/ipc.js\` \| Typed request shapes and error handling \| A conflict reaches the UI intact \|

\| \`src/views/database.js\` and \`kanban.js\` \| View state and rendering \| Focus survives filtering and one move updates one task \|

\| \`src-tauri/src/vault/storage.rs\` \| Versioned reads, exclusive creates and safe replacement \| An injected failure preserves old bytes \|

\| \`src-tauri/src/vault/index.rs\` \| Snapshot construction and invalidation \| An external rename invalidates the snapshot \|

\| A later shared Rust crate \| App and CLI use the same storage, link and task behavior \| Desktop and CLI agree on the same fixtures \|

&nbsp;

Adopt native ES modules incrementally. Add JSDoc types for document and IPC contracts if staying with JavaScript. Keep each extraction separate from behavior changes so failures are easy to isolate.

&nbsp;

Use the Python mirror for fast interface checks. Run shared fixture files through Rust and Python to expose differences in byte limits, newline handling, task mutations and link resolution. Eventually move storage verification to the shared Rust implementation. Keep native tests for window closing, filesystem watchers and actual replacement semantics.

&nbsp;

&nbsp;

\#\# Verification and release checklist

&nbsp;

\#\#\# Commands to run

&nbsp;

From the repository root, with Node, Python, Playwright and Chromium installed, run the current suites. Use a recent Playwright version with the Clock API for the appendix test.

&nbsp;

\`\`\`bash

node tests/markdown.test.mjs

node tests/qol.test.mjs

node tests/graph.test.mjs

node tests/canvas.test.mjs

python3 \-m unittest discover \-s tests

python3 dev/layout-check.py

\`\`\`

&nbsp;

The layout script also runs through Python test discovery. Running it on its own prints the individual geometry checks. If Playwright cannot find its browser, install Chromium in your development environment with \`python3 \-m playwright install chromium\`.

&nbsp;

On a machine with Rust and the \[Tauri build prerequisites\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/README.md\#L100-L116), run the native checks from the repository root.

&nbsp;

\`\`\`bash

cd src-tauri

cargo check \--locked \--all-targets

cargo test \--locked \--lib

cargo test \--locked \--lib \--release index\_and\_search\_throughput\_on\_a\_large\_vault \-- \--nocapture

\`\`\`

&nbsp;

The final command is a benchmark-style test. Record its output separately from functional pass counts. Once saved under the suggested filename, the appendix also runs through Python test discovery.

&nbsp;

\#\#\# Before inviting anyone to use real notes

&nbsp;

\- \[ \] All P0 and P1 acceptance checks pass. Capture before-and-after evidence for every data-loss fix.

\- \[ \] Add GitHub Actions jobs for Node, Python plus Chromium, and Rust with platform dependencies. Require green checks on change proposals. Run the new workflow tests explicitly in CI.

\- \[ \] Run a packaged build against a disposable vault on every advertised platform. Include external editor changes, window close during a save, interrupted writes, Unicode paths, CRLF, permission failures and restoration from a recovery copy.

\- \[ \] Reopen the vault after each destructive scenario. Compare on-disk bytes and expected filenames. A green save badge alone proves nothing.

\- \[ \] Correct the \[sample vault link\](https\://github.com/FlyingHirro/Zephyr/blob/b31aae48147a75b063e3dc7818fc69843731427c/examples/vault/welcome.md\#L6-L10) to \`\[\[reading-list\|reading list\]\]\` so the bundled example opens the actual file.

\- \[ \] Both shell scripts were tracked as \`100644\`. Commit executable bits for \`Zephyr.sh\` and \`dev/measure-startup.sh\`, or document invocation through Bash. Verify from a fresh checkout.

\- \[ \] Put an alpha warning, a screenshot, install instructions, supported formats and recovery instructions near the top of the README. Move the long shortcut reference into separate documentation.

\- \[ \] Verify claims for external-change handling, canvas compatibility, database sorting, session restoration and performance against the release candidate. List known limitations explicitly.

\- \[ \] Publish versioned builds only for platforms you tested. Provide checksums, a changelog and a short bug-report template that requests reproduction steps without requiring private notes.

&nbsp;

\#\#\# Keep each pull request reviewable

&nbsp;

Use one user-visible outcome per change. The \[large feature commit\](https\://github.com/FlyingHirro/Zephyr/commit/ebdc439571a8997c316ac452f68ec0aa8f32590c) added 7,326 lines across several features. Smaller diffs make it easier to isolate which change introduced a failure. Use this template for the next fix.

&nbsp;

\`\`\`markdown

\#\# User action

What did the user do, and what did the old build write to disk?

&nbsp;

\#\# Behavior after the change

Which document owns the edit? What happens if a write fails?

&nbsp;

\#\# Evidence

\- \[ \] Reproduced on the previous revision

\- \[ \] Added a regression test and verified it passes

\- \[ \] Compared original and final files, including untouched files

\- \[ \] Tested a delayed or failed response

\- \[ \] Recorded any platform or harness limits

&nbsp;

\#\# Remaining risk

Which adjacent case still needs a separate change?

\`\`\`

&nbsp;

\#\# Appendix

&nbsp;

\#\#\# Runnable regression test for P0.1

&nbsp;

Save the following block as \`tests/test\_note\_switch.py\` and run \`python3 tests/test\_note\_switch.py\` from the repository root. It creates a temporary vault, starts the existing harness on a local ephemeral port and uses a fresh Chromium session. It never opens the example vault. The test pauses browser time before editing, waits until Beta is displayed, then advances past the autosave delay.

&nbsp;

\*\*Expected on the reviewed commit\*\* — the final assertion fails. The observed values were old Alpha bytes, normalized Beta line endings and a write to Beta. \*\*Expected after the fix\*\* — Alpha contains \`new A\`, Beta retains its original CRLF bytes, and the request log contains no save to Beta.

&nbsp;

\`\`\`python

"""Run from the repository root with python3 tests/test\_note\_switch.py."""

from importlib.util import module\_from\_spec, spec\_from\_file\_location

from pathlib import Path

from tempfile import TemporaryDirectory

from threading import Thread

import unittest

&nbsp;

from playwright.sync\_api import expect, sync\_playwright

&nbsp;

spec \= spec\_from\_file\_location("zephyr\_harness", "dev/ipc-harness/server.py")

server \= module\_from\_spec(spec)

spec.loader.exec\_module(server)

&nbsp;

&nbsp;

class DocumentNavigationTest(unittest.TestCase):

&nbsp;&nbsp;&nbsp;&nbsp;def test\_switch\_before\_autosave(self):

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;with TemporaryDirectory() as folder:

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;server.VAULT \= root \= Path(folder).resolve()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;a, b \= root / "Alpha.md", root / "Beta.md"

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;a.write\_bytes(b"old A")

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;original\_b \= b"original B\\r\\nsecond line\\r\\n"

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;b.write\_bytes(original\_b)

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;with server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as http:

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;worker \= Thread(target=http.serve\_forever, daemon=True)

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;worker.start()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;try:

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;with sync\_playwright() as pw:

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;browser \= pw.chromium.launch()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page \= browser.new\_page(viewport={"width": 1400, "height": 800})

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;writes \= \[\]

&nbsp;

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;def record(req):

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;if req.url.endswith("/ipc/write\_file"):

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;writes.append(req.post\_data\_json\["path"\])

&nbsp;

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.on("request", record)

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.goto(f"http\://127.0.0.1:{http.server\_port}/")

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.click("\#open-folder")

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.locator(".tree-name", has\_text="Alpha").click()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;expect(page.locator("\#editor")).to\_have\_value("old A")

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.clock.install()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.clock.pause\_at(page.evaluate("Date.now() \+ 1000") / 1000\)

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.fill("\#editor", "new A")

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.locator(".tree-name", has\_text="Beta").click()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;expect(page.locator("\#editor")).to\_have\_value("original B\\nsecond line\\n")

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.clock.run\_for(2000)

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;page.wait\_for\_load\_state("networkidle")

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;browser.close()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;finally:

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;http.shutdown()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;worker.join()

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;actual \= (a.read\_bytes(), b.read\_bytes(), str(b) in writes)

&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;self.assertEqual(actual, (b"new A", original\_b, False), writes)

&nbsp;

&nbsp;

if \_\_name\_\_ \== "\_\_main\_\_":

&nbsp;&nbsp;&nbsp;&nbsp;unittest.main()

\`\`\`

&nbsp;

This is a focused regression test for the current HTTP harness. If you rename the save command, update the request recorder. If you replace the timer with a different scheduler, keep the requirement that the draft survives navigation and the untouched file receives no write. For the next test, delay Alpha’s first save response, type a second revision and check that the first acknowledgement cannot clear the dirty state.

&nbsp;

\*\*The first milestone is complete when you can type a sentence, change notes immediately, close Zephyr, reopen the vault and find exactly the sentence you wrote in exactly the file you intended.\*\*

&nbsp;

&nbsp;