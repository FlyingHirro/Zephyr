# Zephyr architecture

This file is for people working on Zephyr. It covers how the app is put together, what it promises about your files, how each subsystem behaves, and how it is tested and measured. The [README](../README.md) is the short version for users.

- [Layout of the repository](#layout-of-the-repository)
- [Design rules](#design-rules)
- [Data integrity](#data-integrity)
- [The vault index](#the-vault-index)
- [Frontend](#frontend)
- [Subsystems in detail](#subsystems-in-detail)
- [Security model](#security-model)
- [Command line (`zephyr-cli`)](#command-line-zephyr-cli)
- [Development and tests](#development-and-tests)
- [Performance](#performance)

## Layout of the repository

| Path | What it holds |
|---|---|
| `src-tauri/src/` | The Tauri app. `lib.rs` is the bootstrap (module list, command registration); `state.rs` holds `AppState` and the close guard; `commands/` holds the Tauri commands, one file per domain; `canvas.rs`, `graph.rs`, `metadata.rs`, `attachments.rs`, `files.rs` and `watcher.rs` hold the logic; `tests/` holds the unit tests by module |
| `src-tauri/crates/vault/` | `zephyr-vault`, the crate the app and `zephyr-cli` share: storage, index, prose scanning, search, task edits, the CLI. It has no Tauri or WebView dependency |
| `src/` | The frontend: plain HTML/CSS/JS with no build step (`index.html`, `main.js`, `app/`, `qol.js`, `markdown.js`, `graph.js`, `canvas.js`, `core/`, `views/`), plus `vendor/cm6.js`, the editor's prebuilt CodeMirror bundle |
| `src-tauri/src/dev_server.rs` | Development-only HTTP server (feature `dev-server`) that serves `src/` with a `window.__TAURI__` stub backed by the app's own commands |
| `dev/` | Benchmarks, the layout check, the icon generator, screenshot and smoke-vault scripts, and `cm6/`, which builds `src/vendor/cm6.js` |
| `tests/` | Node suites (`*.test.mjs`), Python/Chromium suites (`test_*.py`) and shared fixtures (`tests/fixtures/*.json`) |

## Design rules

- **Local-first.** Notes are plain `.md` files on disk. There is no database and no cloud.
- **No bloat.** If a feature needs a large dependency or a big jump in memory, it is dropped. There is no plugin system. The Rust side depends on Tauri plus three small crates: `notify` (the vault watcher), `rayon` (graph physics) and `yaml-rust2` (frontmatter, without its optional encoding support). The frontend's one runtime dependency is the editor, CodeMirror 6, shipped as a single prebuilt module (`src/vendor/cm6.js`, 310 KiB minified) so the app keeps no build step. The preview's Markdown, Mermaid and LaTeX are small home-grown subsets.
- **No Electron.** The UI runs in the system WebView: WebKitGTK on Linux, WebView2 on Windows. Node only runs the tests and never ships.
- **Notes are untrusted input.** See [Security model](#security-model).

## Data integrity

These guarantees must survive every refactor:

- **Atomic writes.** A save writes a temp file beside the target (`create_new`), writes the bytes, `fsync`s it, then replaces the target with one rename (on Windows too, where `fs::rename` replaces an existing file), so the note's path always holds the old bytes or the new ones. The original is never deleted or moved aside first. Up to 0.2.1 a Windows save moved the note to `.zephyr-old-<name>` before the new bytes moved in, and a crash between the two left nothing at the path; opening a vault now puts such a note back and keeps the newer text as its recovery draft (`recover_interrupted_saves`).
- **Optimistic concurrency.** Every read returns a `revision` (`revision_of`, computed from the bytes), and every save sends the revision it believes is on disk. If the file changed outside Zephyr, the save comes back as a **conflict** rather than overwriting it. The user then picks Compare, Save a copy, Reload or Overwrite, and only Overwrite drops the version check.
- **Bytes are preserved.** CRLF or LF line endings and a missing final newline come back exactly as they were read. `tests/fixtures/text-rules.json` pins these rules for the Rust side and the page.
- **Each document owns its saves.** A session holds the path, the draft, an edit counter and the version it last read. Autosave, `Ctrl+S`, task ticks, navigation, rename and quit all go through that session. A timer can never write a file you have already left, and text typed while a write is in flight stays dirty instead of being marked saved.
- **Draft journal.** A save that cannot land leaves its draft in `.zephyr-journal/`. The journal mirrors the vault's layout, so `Projects/Gamma.md` and `Projects-Gamma.md` keep separate drafts. There is one entry per file, it is listed in Settings and can be discarded, and it is never indexed. When a file disappears, its draft is kept and only written back if the user chooses to.
- **The trash gives back what it took.** `trash_list` shows every file in `.trash/` with the path it came from, a `~2` suffix undone, and `trash_restore` moves one back with the same no-clobber rule. `zephyr-cli restore` uses the same code.
- **A move or a rename changes other notes only as shown.** `move_preview` lists every line whose link would stop reaching its file, with each note's revision. `move_with_links` rewrites only notes still at that revision, under one write gate, and reports the rest as left alone. Both use `plan_moves` (`crates/vault/src/relink.rs`), as does the CLI: wiki-links, and relative Markdown links and images, of a note or a whole folder. A bare `[[Name]]` stays bare while it still reaches the note; otherwise it becomes the vault path.
- **Three-state window close guard.** Closing the window flushes unsaved work first. Only a close the page has authorized goes through, and a cancelled dialog or a failed save re-arms the guard.
- **Nothing is overwritten by accident.** New notes and canvases are created exclusively (`create_new`). Deletes move the file to `.trash/`, in the folder it was deleted from: `Projects/Alpha.md` goes to `.trash/Projects/Alpha.md`. A move never replaces a file already there (a hard link is refused on a taken name, and a later delete becomes `Alpha.md~2`). Attachments are created exclusively as well, and a name clash becomes `shot-1.png`.

Folders named `.git`, `node_modules`, `.obsidian`, `.trash`, `.attachments` and `.zephyr-journal` are skipped by the vault scan.

## The vault index

One pass over the vault collects links, backlinks, headings, tags, tasks and frontmatter for every note (`crates/vault/src/index.rs`): a full build reads each note once, then `assemble` puts the lists in one canonical order (notes by name, edges by path, ghosts by name), so the result depends only on what the notes say. The metadata table is built from the same read; it opens no files of its own.

**Keeping it current** (`changes.rs`, `incremental.rs`). Every save, create, delete and rename, and every watcher event, moves the vault's change counter and logs the path it touched. An index remembers the counter it was built at, and the next request applies only the paths logged since:

- A note whose text changed is patched in place: its links are diffed against its old links, and only the backlink rows, edges, degrees, ghosts, tasks and tags they touch change.
- A note added, deleted or renamed changes what a bare `[[Name]]` may resolve to, so the index is assembled again from the notes it already holds, reading only the new ones.
- A folder, a path outside the vault, a watcher error or an overflowing log (over 2,048 paths) means a full scan.

With a watcher on the vault, the log holds every change, so an update is trusted as it is (only for an index scanned after the watcher started). Without one (`zephyr-cli`), the update must also pass the freshness check. That check is a stat-only probe across threads, and it still runs when nothing was logged, comparing every note's path, modification time and size with the snapshot. `an_incremental_update_equals_a_full_build` holds the updated index to a full build after hundreds of random edits, creates, deletes and renames.

**What counts as prose** (`crates/vault/src/prose.rs`). Headings, tasks, wiki-links and inline tags come from prose only:

- The YAML frontmatter at the top of a note is skipped.
- Fenced code blocks are skipped. A fence is three or more backticks or tildes, closed by a run of the same character that is at least as long. An unclosed fence runs to the end of the note.
- Inline code spans are masked. A run of N backticks is closed by the next run of exactly N.

So a `# comment` in a Python block is not a heading, and `` `[[Example]]` `` is not a link. Task line numbers still count the skipped lines, so task edits land on the right line. The page's Outline (`qol.js outline()`) uses the same fence rule, and the `prose` cases in `tests/fixtures/text-rules.json` run against all three implementations.

**Tags** are `#tags` in the text plus `tags:` in the frontmatter (`tags: a, b`, `tags: [a, b]` or a `- item` list, with `tag:` as a synonym). They are case-insensitive. Nested tags (`#project/alpha`) are included when you pick the parent, and all-digit tags like `#123` are ignored. A string of tags is split on commas and spaces, while a list item is one tag or none. `tags: #a #b` is a YAML comment, but it is read as tags because that is what the writer meant.

**Frontmatter** (`crates/vault/src/frontmatter.rs`) is read as YAML by `yaml-rust2`, with default features off. Its event parser builds a small tree, so an alias is never expanded and a "billion laughs" block costs nothing; events and nesting are capped. Real notes often break YAML (`title: Re: weekly sync` puts `: ` inside a plain value), so a block the parser rejects is folded line by line instead: `key: value` lines, with `- item` and indented lines joined to the key above them. The table shows a value as text, a list joined with `, ` and a map as `key: value` pairs. The preview's chips read frontmatter with a YAML subset in `markdown.js`, which falls back to the same folding for what it leaves out (flow maps, anchors, tabs). `tests/fixtures/frontmatter.json` holds both readers to values computed by an independent YAML parser (`dev/make-frontmatter-fixture.py`, PyYAML). A differential run of 3,000 random blocks found no case where the readers disagree, other than the subset falling back.

**Due dates** are a `📅 YYYY-MM-DD` token on a task line. The day must exist on the calendar (leap years are checked), and the same rule applies in Rust and the page.

**Link resolution** (`LinkTable`) tries the vault-relative path first (`[[Projects/Alpha]]`), then falls back to a bare name match, ignoring case. When several notes match, the link is ambiguous and every candidate is reported. `tests/fixtures/link-resolution.json` is shared by the app, the CLI and the page.

## Frontend

The frontend is vanilla HTML/CSS/JS with no frameworks, no bundler and no build step: `src/` is the shipped source. Every file is a native ES module. `index.html` loads one, `src/main.js`, which imports the rest; nothing is put on `window`.

The app itself lives in `src/app/`, one module per area:

| Module | Owns |
|---|---|
| `dom.js` | The Tauri handle, `invoke`, `$` and the page elements the modules look up |
| `state.js` | The `state` object, preferences, and `S`: the values more than one module reassigns (an ES module cannot assign another module's binding) |
| `ipc.js` | Wiring the save engine (`core/documents.js`) to the backend; drafts a failed write left behind |
| `layout.js` | Themes, zen mode, panel widths, the session kept across launches |
| `modals.js` | DOM helpers and dialogs: ask, confirm, choose, compare, notices |
| `sidebar.js` | Opening the vault, re-indexing, the file tree, navigation, create/rename/delete, search |
| `code-editor.js` | The note editor: CodeMirror 6 behind a textarea-shaped surface (`value`, selection, `scrollTop`, listeners) |
| `editor.js` | Dirty and saved state, writes, disk conflicts, closing the window, caret and stats |
| `preview.js` | The rendered preview, links panel, vault images, scroll sync, switching views |
| `views.js` | Graph, canvas, database and board views, and the chips that drive them |
| `tabs.js` | The right-hand panel: outline, unresolved links, orphans, tags, tasks |
| `editing.js` | Find and replace, `[[link]]`/`#tag` completion, formatting, the table-cell editor, pasted and dropped attachments |
| `command-palette.js` | The command palette, quick switcher and templates |
| `settings.js` | The settings dialog |
| `trash.js` | The trash dialog: what was deleted, and restoring it |
| `events.js` | Keyboard and mouse wiring, the "more" menu, accessible rows, startup |

The modules import each other freely, cycles included, so their top level only declares. Anything that needs another module at load time goes in the module's `setup()`, and anything that touches the page (listeners, the first render) in its `init()`. `main.js` runs every `setup()` and then every `init()`, in a fixed order. A Node test checks that each module's top level holds no loose statements and that `main.js` imports every module.

The DOM-free interface helpers live in `src/qol.js` so Node can unit-test them. These include fuzzy matching, find and replace, the outline, editor edits, filters, preferences, kanban columns and calendar dates. Other modules:

- `src/core/ipc.js` is the single path to the backend.
- `src/core/documents.js` is the save engine, with per-document sessions, conflicts and the journal.
- `src/core/navigation.js` handles leaving and opening documents.
- `src/views/` holds the database view and the board.
- `src/markdown.js` is the Markdown renderer: headings, lists, tables, callouts, fenced code with highlighting, a Mermaid flowchart subset, a LaTeX subset, and the `kanban` and `calendar` embeds.
- `src/graph.js` draws the graph canvas, and `src/canvas.js` is the `.canvas` editor.

Spacing comes from one scale (`--gutter`, `--row-y`/`--row-x`, `--gap`, `--pad`). The sidebar and the right panel each have a draggable hairline (180–480 px and 200–520 px, remembered), and a narrow window clamps both.

## Subsystems in detail

**Embeds** (`loadEmbeds` in `src/app/preview.js`). `![[Note]]` renders first as an ordinary wiki-link, then the note's text replaces it, so whatever cannot be shown is still a link. The body goes through the same renderer as any note, loses its `data-line` and `id` attributes (its task boxes are another file's lines), and resolves links and images from its own folder. The notes around an embed are passed down, which stops cycles, and three levels is the limit. `![[photo.png]]` asks `find_asset`, which looks beside the note, in `.attachments/`, at the path from the vault root, then anywhere in the vault. A picture embed is not a link, in the index or in the interface.

**Search** (`crates/vault/src/search.rs`). A query is split into words, or phrases in quotes, and a note matches when its name and text hold all of them. Text is folded first: lowercase, and Latin letters without their accents. `foldText` in `qol.js` is the same rule for highlighting and fuzzy matching, and `tests/fixtures/text-rules.json` holds the cases both must pass.

**The editor** (`src/app/code-editor.js`, P4.3). The note is edited in CodeMirror 6, which replaced a `<textarea>`. The modules still talk to it through the surface they were written against (`editor.value`, `selectionStart`/`selectionEnd`, `scrollTop`, `addEventListener('input' | 'keydown' | …)`, `readOnly`), so the save engine, conflicts and the close guard did not change. Underneath:

- `editor.value = text` is one undoable step covering only the span that differs (`Q.textChange`). The app's own edits (formatting, list continuation, task toggles, replace) share one history with typing. Ctrl+Z and Ctrl+Y undo and redo; Ctrl+Shift+Z stays zen.
- `editor.load(text)` opens a document with a fresh history, so undo never reaches into the previous note. `editor.reload(text)` adopts a version from disk outside the history, so undo cannot bring back text an outside change replaced and have autosave write it over that change.
- The app's key handlers run before CodeMirror's keymap, which is CodeMirror's standard keys minus the ones the app owns (Enter is a plain newline, and the app continues lists). A key either one handles is not also a page shortcut.
- Markdown is highlighted with `md-*` classes that `style.css` colours from the theme variables, so all three themes apply without code. YAML frontmatter is one dim block, by the same rule as the vault crate.
- Folding works on headings (the section up to the next heading of the same or higher level), lists, quotes, code blocks, tables and frontmatter, from the gutter or with Ctrl+Shift+[ and ] (Ctrl+Alt+[ and ] for everything).
- The document holds LF only, as the textarea did; the file's own line endings are restored on save.

`dev/cm6/` pins the CodeMirror packages and bundles them into `src/vendor/cm6.js` with esbuild (`npm ci && npm run build`); the file's header lists every package and version it holds, and a Node test checks that against the pins. `src/vendor/cm6.d.ts` declares its exports for the type check. Tests reach the editor as `#editor-host.editor`, and `#editor` is CodeMirror's text element, so `page.fill('#editor', …)` types into it.

**Markdown** (`src/markdown.js`, evaluated in P4.2). The preview keeps its own renderer, which runs synchronously in the page with no dependency. Two alternatives were measured on the 652 CommonMark 0.31.2 spec examples (`dev/commonmark-score.mjs`):

| | Spec examples matched | Cost |
|---|---|---|
| `markdown.js` | 175 (26.8%) | none; all 652 render in about 13 ms |
| `pulldown-cmark` 0.13 (Rust) | 640 (98.2%) | all 652 in under 1 ms, plus an IPC round trip for every preview render |

The score undersells `markdown.js` because Zephyr departs from CommonMark on purpose in several ways:

- A line break is a `<br>`, as in Obsidian.
- Raw HTML is shown as text, never run.
- Lists stay tight.
- Wiki-links, `#tags`, callouts, math, Mermaid and task boxes that carry the file line they sit on are Zephyr's own syntax.

Moving the preview to `pulldown-cmark` would mean:

- reimplementing all of that as event rewrites;
- escaping its raw HTML events, since it passes HTML through by default;
- making every caller of `parse` asynchronous.

A frontend CommonMark library would add a runtime dependency and an HTML sanitizer, against the no-dependency rule. So the renderer stays, and the gaps that real notes hit are fixed and tested against `tests/fixtures/notes/Project plan.md`, a note with multiline YAML, a table, nested lists with tasks, a fence inside a fence, a callout and raw HTML. Fixed in P4.2:

- Fences follow the index's rule, so a ```` fence can show a ``` block.
- Lists nest by indentation, and an item's indented lines (a sub-list, a paragraph, code) stay inside it.
- A `|` in a code span or written `\|` no longer splits a table cell, and the delimiter row sets each column's alignment.
- A link's `"title"` is a title, and an address may hold balanced parentheses.

Added after the 2026-12-19 review: setext headings (a paragraph underlined with `===` or `---`), indented code blocks (four spaces or a tab at the start of a block; they cannot interrupt a paragraph), and reference links (`[text][label]`, `[text][]`, and a bare `[label]` when the note defines it; definitions are collected outside fences, render as nothing, and `[^1]:` footnotes are not definitions). A Mermaid diagram outside the flowchart subset shows its source under a note instead of vanishing. The Outline and the index still read `#` headings only, so a setext heading is not in the Outline. Still not supported: loose-list paragraphs.

**Graph view** (`Ctrl+G`). The physics runs in Rust (`graph_seed`, `graph_tick`, `graph_stop`). A spatial hash puts nodes into 200 px cells so repulsion only reads neighbouring cells, and `rayon` spreads the force math across cores. Springs stay serial because they write two nodes at once. The backend accepts up to 4000 nodes and keeps the busiest above that. The canvas only draws: each frame takes the flat coordinate array from `graph_tick`, and a dragged node is pinned by index. If the backend is unreachable, the page falls back to its own simulation.

A link is a relation between two notes, not a count of mentions. Repeating `[[Beta]]` in one note is still one edge, and two notes linking each other is also one edge. Room is measured in node size, so a hub pushes its neighbours further out. Gravity weakens as notes are added, and once the forces cool, a contact sweep stops two notes being drawn on top of each other. A refresh with the same notes and links does not move anything. Each layout is named, so a late reply cannot revive or move one the user has closed. `tests/fixtures/graph-physics.json` pins these numbers and cases for both layout engines: Rust (`graph_seed`/`graph_tick`) and the fallback in `graph.js` that takes over if the backend layout fails. Each engine's own tests run the same file.

**Canvas** (`.canvas`, [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/)). A board is read exactly as the file holds it. Coordinates, node types, shapes, edge keys and properties Zephyr does not draw are kept as they are, not clamped, renamed or dropped. Zephyr can draw text, shape (`rounded`, `square`, `diamond`, `ellipse`, `hexagon`), note-link and file nodes, plus edges written as `fromId`/`toId` or `fromNode`/`toNode`. A board that uses anything outside that set opens **read-only** and is never written back. Edits are refused past 300 nodes or 600 edges, and a candidate over 1 MB is rejected on its exact UTF-8 byte count before the original is touched. Canvas files are listed in the tree but are not indexed or searched.

**Kanban hub** (`Ctrl+Shift+G`). The hub collects every task into Overdue, Today, Upcoming, Backlog and Done, sorted by the `📅` date. Dragging a card rewrites the date on disk (`set_task_due`): Overdue gets yesterday, Today gets today, Upcoming gets three days out, Backlog removes the date, and Done ticks the box. Every task edit checks both the file's version and the line's text before writing. Dates are calendar days in local time, never instants, so they stay correct across midnight and daylight-saving changes (`tests/dates.test.mjs`).

**Database view** (`Ctrl+Shift+V`). The current folder is shown as a spreadsheet, with columns for words, tasks, modification time, tags and every frontmatter key. Rust parses the frontmatter once per vault and caches it.

**Watcher.** `notify` watches the vault and tells the page when something changed outside the app. Reading the vault does not count as a change. A 15-second poll is the fallback.

**Attachments.** A pasted image, or one dropped on the editor, is saved in `.attachments/` beside the note, with a timestamped name, and `![](.attachments/…)` is inserted at the cursor (for a drop, where it landed). The window turns off Tauri's own drag-and-drop handler (`dragDropEnabled: false`), so a dropped file reaches the page as an ordinary HTML5 drop; that also keeps the board's card drags working on Windows. A file dropped anywhere but the editor is refused, so the webview never navigates away from the app to show it. A single vault-wide folder was considered and rejected: every link would become `../../.attachments/…` and break when a folder moves, while per-folder attachments move with their folder. Images in the preview are read through `read_asset` and shown as `data:` URLs (up to 6 MB in, 4 MB shown).

## Security model

Notes are treated as untrusted:

- Markdown links and images may only point at `http(s)`, `mailto` or a relative path. `javascript:`, `file:` and other schemes render as plain text.
- Web links open in the system browser.
- The Content Security Policy (`src-tauri/tauri.conf.json`) blocks injected scripts (`script-src 'self'`, `object-src 'none'`, no frames).
- **Remote images are blocked.** `img-src` is `'self' data: blob:`, so `![](https://tracker.example/pixel.png)` is never fetched and cannot leak your IP address or the time you read the note. The preview marks such an image as blocked. Vault images do not need the network because they arrive as `data:` URLs from `read_asset`. `tests/test_privacy.py` checks this in Chromium under the real CSP.
- The backend refuses any path outside the vault picked in the folder dialog.
- Zephyr sends no telemetry.

## Command line (`zephyr-cli`)

`zephyr-cli` runs vault commands without a window and prints JSON, so scripts and agents can work with a vault. It is built from `crates/vault`, the same crate as the app's storage, index, search, link resolution and task rules, so the two cannot drift apart. It needs no Tauri or WebView to build: `cd src-tauri && cargo build --release -p zephyr-vault`. Like the app, it never touches a file outside the vault.

```bash
zephyr-cli list   --vault ~/notes          # every note: path, rel, name, words, tags, links, headings
zephyr-cli search --vault ~/notes "graph view"
zephyr-cli get    --vault ~/notes Projects/Alpha    # content + metadata + backlinks
zephyr-cli add    --vault ~/notes "Inbox/Idea" "text of the note"   # or pipe the text on stdin
zephyr-cli tasks  --vault ~/notes --open   # or --done
zephyr-cli tags   --vault ~/notes          # counts; `tags work` lists the notes tagged #work (and #work/...)
zephyr-cli backlinks --vault ~/notes Alpha
zephyr-cli stats  --vault ~/notes
zephyr-cli rename --vault ~/notes Alpha Beta --dry-run   # the plan, nothing written
zephyr-cli mcp    --vault ~/notes          # the same commands as MCP tools over stdio
```

You can set `ZEPHYR_VAULT` instead of passing `--vault` each time. A note can be named by its name (`Alpha`), its vault path (`Projects/Alpha`) or a full path, and a vault path wins over a name. `add` creates folders as needed and refuses to overwrite. Output is indented on a terminal and on one line when piped (`--pretty` and `--compact` override this). `--help` lists every command, reading and writing. Writes go through the app's conflict-checked save. Exit codes are 0 for success, 1 when the command failed, 2 for bad usage and 3 for a conflict: the note changed on disk since it was read, and nothing was written. Errors go to stderr as `{"error": "..."}`.

`mcp` (`crates/vault/src/mcp.rs`) speaks JSON-RPC 2.0, one message per line. Each tool runs the command it is named after, except `list`, which is served as `notes`. The user guide has the client configuration, and `skills/` the instructions for agents.

## Development and tests

### Prerequisites

- [Rust](https://rustup.rs/) (stable) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/):
  - **Windows**: Visual Studio Build Tools with the *Desktop development with C++* workload.
  - **Debian/Ubuntu**: `libwebkit2gtk-4.1-dev libgtk-3-dev libxdo-dev libsoup-3.0-dev librsvg2-dev`.
  - **Arch**: `webkit2gtk-4.1 libxdo gtk3 libsoup3 openssl`.
- The Tauri CLI: `cargo install tauri-cli --locked`.
- For the browser tests: Python 3.11+, `python -m pip install -r tests/requirements.txt` and `python -m playwright install chromium`, plus Node 22+.

```bash
cd src-tauri && cargo tauri dev        # run in dev mode
cd src-tauri && cargo tauri build      # release build and bundles
./Zephyr.sh                            # rebuild and launch (Linux); Zephyr.bat on Windows
./Zephyr.sh --install                  # Linux: app-menu entry plus zephyr/zephyr-cli on PATH
```

On Windows, `Zephyr.vbs` starts an already-built app without a console window.

### Dev server

`src-tauri/src/dev_server.rs` (built with the `dev-server` feature, never part of the app) serves `src/` over HTTP with a `window.__TAURI__` stub. Every `invoke()` is POSTed to `/ipc/<command>` and runs through `commands()`, the same handler list the app registers, on Tauri's mock runtime. Arguments are decoded and answers encoded exactly as in the app, so the browser suites test the real backend. Only what needs a desktop is stood in for: `open_vault` answers the configured folder instead of showing a picker, `open_external` applies the allowlist and opens nothing, `close_window` records the authorised close, and `close_requested` runs the window's close decision. The server sends the app's CSP, so browser checks run under the same rules.

Test-only commands: `harness_delay` and `harness_fail` inject latency and failures, `harness_calls` counts what the page sent, `harness_vault` sets the folder the next `open_vault` picks, and `harness_state` reports the close guard, the graph layout, the watcher and the backend's limits. `tests/devserver.py` starts a server on a free port for a test, building it on first use (or set `ZEPHYR_DEV_SERVER` to a prebuilt binary).

```bash
cd src-tauri && cargo run --features dev-server --bin zephyr-dev-server
                                     # http://127.0.0.1:8123/  (ZEPHYR_VAULT, ZEPHYR_PORT)
python dev/smoke-vault.py            # a throwaway 60-note vault in .smoke-vault/
python dev/screenshots.py            # regenerate docs/screenshots/
```

Never point the server at `examples/vault`: anything that touches the editor autosaves. A new command needs nothing here: once it is in `commands()`, the dev server serves it.

### Real-WebView self-test

The browser suites run the page in Chromium, which is not the WebView users get. `cargo build --features webview-selftest --bin zephyr` builds the app with `tests/webview/selftest.js` injected into its own WebView (`src-tauri/src/selftest.rs`). The script opens a vault, opens a note, types into CodeMirror, waits for the autosave on disk, makes an outside change and checks the conflict dialog and its overwrite, renders the preview, drags a card across the board, and fails on any error, unhandled rejection or CSP violation the engine reports. A page script cannot make a real drag: a synthetic `DragEvent` skips the platform's own drag loop, which is where WebView2 broke the board (B68, `dragDropEnabled: false` is the fix). So for that step the app prints where to drag in screen pixels and the test driver moves the real mouse. It does so on Windows; on Linux the step reports itself skipped, and the drop logic is covered in Chromium. The app prints each step and exits 0 or 1. The only other difference from the shipped app: `open_vault` takes `ZEPHYR_SELFTEST_VAULT` instead of the folder picker. Releases never build the feature.

```bash
ZEPHYR_WEBVIEW_SELFTEST=1 python -m unittest discover -s tests -p test_webview_selftest.py   # opens a window
```

CI runs it on Linux (WebKitGTK, under Xvfb) and Windows (WebView2).

### Test suites

```bash
cd src-tauri && cargo test --workspace     # Rust: storage, index, prose, journal, close guard, graph, canvas, CLI
python -m pytest tests                     # everything else: dev server IPC, Chromium regressions, layout,
                                           # the Node suites, manifests, icons, encoding, privacy
node --test tests/qol.test.mjs             # (any single Node suite; pytest runs them all)
python dev/layout-check.py                 # the Chromium layout checks on their own
npx -p typescript tsc -p jsconfig.json     # the JSDoc type check (no build: it only checks)
```

**What a person sees** (`tests/test_gui_review.py`, `tests/test_contrast.py`): the visual check walks every view (welcome screen, editor, preview, split, graph, board, database, canvas, palette, settings, the conflict dialog) at a wide and a narrow window and in each theme, and asserts what a screenshot can hide: the view's own element is on top at its centre, nothing scrolls sideways, the header's buttons stay inside the header and apart, and every canvas is drawn at the size it is shown. With `ZEPHYR_SHOTS=<folder>` it saves a screenshot of each view; CI keeps them as the run's `screenshots` artifact for two weeks. The contrast test reads the three themes from `style.css` and holds every text colour to WCAG AA (4.5:1) on every background.

The frontend's types are JSDoc, checked by TypeScript through `jsconfig.json` (`checkJs`): the IPC payloads in `src/core/ipc.js`, the app state in `src/app/state.js` and the page elements in `src/app/dom.js`. `types/globals.d.ts` declares `window.__TAURI__` for the checker only.

`cargo test` needs a linker: MSVC's `link.exe` on Windows, or the system `cc` elsewhere. `cargo check --all-targets` type-checks without linking.

CI (`.github/workflows/ci.yml`) runs `cargo fmt --check`, `cargo clippy -D warnings`, the Rust tests, `tsc --noEmit` and the Python/Node/Chromium suites on every push and pull request. Release builds for Linux and Windows are made by `.github/workflows/release.yml` when a `v*` tag is pushed. That workflow also stages `zephyr-cli` and passes `src-tauri/tauri.installers.conf.json`, which adds it to the installers; a plain `cargo tauri build` does not include it.

## Performance

Measured on one development machine (Arch Linux, Hyprland/Wayland, 16 threads, WebKitGTK 2.54.4, release build). Treat these as orders of magnitude, not a specification.

- **Startup:** about **0.26 s** from launch until the window has loaded its UI, editor included (median of 5, no vault open, measured on 2026-12-20 on an AMD Ryzen 7 5700X3D). The script checks for the loaded page every 50 ms, so read it as ±0.05 s. `dev/measure-startup.sh` repeats the measurement. In headless Chromium the editor bundle takes about 40 ms to import and 10 ms to create. In return a 1 MB note opens in about 28 ms, where the old textarea took about 230 ms, because CodeMirror only lays out the lines on screen.
- **Memory** with no vault open: about **212 MB PSS** (407 MB RSS, measured with startup above) across three processes: the app, WebKit's page process and WebKit's network process. Most of this is WebKitGTK and the shared GTK libraries, not Zephyr. PSS divides shared libraries between processes, while RSS counts them in full for each process (RSS is the number `top` shows). On Linux, `WEBKIT_DISABLE_DMABUF_RENDERER=1` saved about 40 MB PSS at the cost of more CPU spent drawing.
- **Mixed vaults at scale** (`dev/bench/make_vault.py`: folders, frontmatter, links, tasks, tags and canvases), release build, median of 3, on an AMD Ryzen 7 5700X3D:

  | | 1,200 notes | 10,000 notes |
  |---|---|---|
  | Index, cold | 13 ms | 118 ms |
  | Index, after one save | 12 ms | 115 ms |
  | Index, cached | 1.3 ms | 7.4 ms |
  | Table metadata | 4 ms | 36 ms |
  | Search | 2 ms | 18 ms |
  | Peak memory of the indexing process | 23 MB | 139 MB |

  The "after one save" row predates incremental indexing (P4.1), when a save rebuilt the whole index. In a 4-thread container on a 9,836-note vault, P4.1 took a save from 848 ms to about 3 ms, a new note to about 130 ms (assembled again, not scanned), and a cold build from 805 ms to about 230 ms. Cold builds got faster because partial-path links are looked up among notes with the same name instead of all notes, and each distinct link text is resolved once.

  These run on a worker thread, not the window's thread. `ZEPHYR_BENCH_VAULT=<vault> cargo test --release --lib -- --ignored --nocapture bench_vault_at_scale` measures a vault of your own.
- **Graph crowding** (`dev/bench/graph_crowding.py`): on a 240-note vault the map grew from 346 px to 697 px across, and overlapping notes went from 12 pairs to 0. On a 1,200-note hub vault, overlapping pairs went from 1,389 to 129.
- **Workflows** (`dev/bench/run.py`): drives the real frontend in Chromium against the dev server while opening a vault, typing for a minute, searching while typing, opening an image-heavy note, editing outside the app with the board open, and idling. It records request counts, stale renders, input delay and heap use, and `--compare before.json after.json` prints the difference.
