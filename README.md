# Zephyr

A lightweight, fast, no-bloat Markdown note-taking app. The antithesis of Electron-heavy alternatives.

## Features

- **Local-first**: Your notes are plain `.md` files on disk. No database, no cloud.
- **Fast**: Rust backend for file I/O. The window opens with the UI loaded in about **0.37 s** (measured, see [Performance](#performance)).
- **Vault index**: One cached pass over the vault collects links, backlinks, headings, tags and tasks; it is rebuilt only when a file's mtime changes.
- **Wiki-links**: `[[Note Name]]` and aliased `[[Note Name|display]]`, with unresolved links marked.
- **Backlinks**: The Links panel shows what references the current note.
- **Tags**: `#tags` in the text and `tags:` in YAML frontmatter (`tags: a, b`, `tags: [a, b]` or a `- item` list; `tag:` works too). The **Tags** panel lists every tag with its note count and filters notes by tag; clicking a `#tag` in the preview opens it there. Nested tags (`#project/alpha`) are included when you pick their parent (`#project`). Tags are case-insensitive, and all-digit ones like `#123` are left alone.
- **Frontmatter**: shown as a compact properties row at the top of the preview, with tags as clickable chips.
- **Database view**: `Ctrl+Shift+V` turns the middle panel into a spreadsheet of the current folder — one row per note, with columns for words, tasks, modified time, tags and every frontmatter key. Click a header to sort (numbers sort as numbers, empty last), type to filter across names, folders, tags and columns, or switch to a gallery of cards. Rust parses the YAML frontmatter once per vault and caches it, so the whole view is one command, no Dataview.
- **Table-cell editor**: `Ctrl+Shift+A`, or clicking a table cell in the editor, drops a single text input over that cell; `Enter` or moving out (`blur`) writes the new value back into the raw markdown line, padding the cell so the table keeps its shape. `Esc` drops the change.
- **Folders**: The tree walks subfolders. `[[Projects/Alpha]]` resolves by vault-relative path (falling back to a bare name match), and clicking an unresolved link creates the note — creating the folder too if it is missing.
- **Search**: Case-insensitive search across the vault, scanned on parallel threads, scored by match count with a bonus for name hits, plus line snippets.
- **Quick switcher**: `Ctrl+K` fuzzy subsequence match on note names, matched letters highlighted, keyboard-navigable.
- **Graph view**: `Ctrl+G` turns the whole middle panel into a force-directed canvas of note links. The physics runs in Rust — a spatial hash bins nodes into 200 px cells so repulsion only reads its neighbours, and rayon spreads the force math across cores — so a graph of thousands of nodes costs one tick per frame instead of an O(n²) loop. The backend accepts up to 4000 nodes; above that the busiest are kept. The canvas draws and nothing else; each frame takes the flat coordinate array from `graph_tick`, and a dragged node is pinned by index. If the backend is unreachable, the canvas falls back to its own simulation. Drag empty space to pan, wheel or `+`/`-` to zoom (zoom stays anchored under the cursor), double-click or `0` to frame the whole graph, drag a node to park it where you want, click a node to **focus** it (every other note fades and its own name is drawn in full) and double-click a node to open it — so browsing the map no longer throws you out of it. Nodes are labelled (toggle with `l`), hovering one shows a small card with its words and degree, `u` hides unresolved ghosts and `t` filters the graph to one tag. Nodes are coloured by folder — every note in a folder wears the same colour, and a legend beside the graph names them (`c` toggles this; Settings lets you pick a colour per folder).
- **Graph crowding**: a link is a relation between two notes, not a tally of mentions. Repeating `[[Beta]]` in one note is one edge, one spring and one neighbour; the same pair linked from both notes is still one edge. Room is measured in node size, so a hub pushes its neighbours further out, its own springs stay weak, gravity lets go as notes are added, and once the forces cool a contact sweep stops two notes being drawn on top of each other. Names go on where they have room, busiest note first — `l` names every note, because that is what you asked for.
- **Canvas**: `.canvas` files — click the name chip in the top-left corner to rename the canvas, drag nodes, pan and zoom (wheel), double-click empty space to add a node, double-click a node to edit its text, drag a selected node's corner to resize it, Shift+drag from one node to another to link them, click an edge to select it, `Delete` removes the selected node or edge, and a `link` node opens its note. Arrow keys nudge the selected node (`Shift` nudges one pixel), a snap toggle lands nodes, resizes and nudges on a 40 px grid, six colours can be painted on the selected node or edge, `Ctrl+Shift+D` duplicates the selection, and the toolbar turns a text node into a note link and back. The `.canvas` shape follows [JSON Canvas](https://jsoncanvas.org/spec/1.0/): a board is read exactly as the file holds it — coordinates, node types, shapes, edge keys and properties Zephyr does not draw are kept, not clamped, renamed or dropped. What Zephyr can draw is a subset: text, shape (`rounded`/`square`/`diamond`/`ellipse`/`hexagon`), note-link and file nodes, and edges spelled `fromId`/`toId` or the standard `fromNode`/`toNode`. A board that uses types, shapes or text lengths outside that subset opens **read-only**: you can look around and zoom, nothing is ever written back to it, and the badge says why. Edits past 300 nodes / 600 edges are refused, and a candidate over 1 MB is rejected on its exact UTF-8 byte count before the original is touched. Keep a copy of an imported board you plan to edit. Canvas files are documents, not notes: they are listed in the tree but not indexed or searched.
- **Tasks**: `- [ ]` checkboxes from every note in one global Tasks panel; clicking a task writes the checkbox back to its file.
- **Kanban hub**: `Ctrl+Shift+G` collects every task in the vault into five columns — Overdue, Today, Upcoming, Backlog, Done — sorted by the `📅 YYYY-MM-DD` token on the task line. Drag a card between columns and the date is rewritten on disk (`set_task_due`): Overdue gets yesterday, Today gets today, Upcoming gets three days out, Backlog takes the date off, Done ticks the box. A background watcher (`notify`) notices changes made outside the app and refreshes the board.
- **Markdown**: Full rendering with zero dependencies — headings, lists, tables, blockquotes, fenced code with highlighting.
- **Embeds**: a ` ```kanban ` block draws a board of the task lines inside it and a ` ```calendar ` block draws month grids for their `📅` dates — same parser engine as Mermaid, no extra library. An empty block stays a plain code block.
- **Pasted images**: paste a file into the editor and it is saved beside the note in `.attachments/` with a timestamped name, and `![](…)` lands at the cursor. Images in the preview are read through the backend (max 6 MB in, 4 MB shown), so pasted and vault-relative paths both render.
- **Callouts**: `> [!note]`, `[!info]`, `[!tip]`, `[!warning]`, `[!danger]`, `[!bug]`, `[!quote]`, Obsidian-style.
- **Mermaid**: A flowchart subset (`graph`/`flowchart` with `TD`/`TB`/`LR`/`RL`/`BT`, node shapes, edge labels, dashed/thick edges) rendered to inline SVG.
- **LaTeX**: A lightweight subset — `$…$` inline, and display math as `$$…$$` or a `$$` fence on its own lines, centred as its own block — Greek letters, `\frac`, `\sqrt`, sub/superscripts, operators, relations (`\le`, `\ge`, `\ne`, `\approx`). No KaTeX.
- **Templates**: Daily note, Meeting, Task list, Reading notes, Diagram note, Formula note, Blank note — `Ctrl+T`.
- **Auto-save**: Edits are saved automatically after a short delay (`Ctrl+S` forces it); `Ctrl+Shift+M` switches to manual-only.
- **Editor niceties**: `Tab` indents and `Shift+Tab` outdents every touched line, `Enter` continues a list or task line, rename/delete in the header, live word/char/reading-time stats, and split view (`Ctrl+E`) keeps the editor and preview scrolling together.
- **Formatting**: `Ctrl+Shift+B`/`I`/`C` wrap the selection in bold/italic/code (again to take it off), `Ctrl+Shift+Q`/`L` make the line a quote or a list item, `Ctrl+Shift+H` cycles its heading level, `Ctrl+Shift+D` duplicates the line, `Ctrl+Shift+J` inserts today's date, `Ctrl+Enter` ticks or unticks the task on the caret line.
- **Find & replace** in the open note: `Ctrl+Shift+F` (or the magnifier in the pane toolbar) — `Enter` steps to the next hit, `Shift+Enter` back, replace one or all, a case toggle and a live count.
- **Link and tag completion**: typing `[[` or `#` in the editor opens a small card of fuzzy matches; `Enter`/`Tab` accepts, `Esc` dismisses.
- **Outline tab** (`Alt+4`, `Ctrl+Shift+O`): the note's headings, every unresolved link (sorted by how often it is asked for) and every orphan note; clicking a heading jumps to it.
- **Heading anchors**: headings render with ids, so `[[Note#Heading]]` and `(#heading)` land on the block they name; repeated headings get `-2`, `-3` instead of colliding.
- **Command palette**: `Ctrl+Shift+K` lists every command, fuzzy-filtered and keyboard-navigable — the same things `Ctrl+Shift+<letter>` already do.
- **Recents, pins, session**: the last 12 notes per vault sit at the top of the switcher, `Ctrl+Shift+P` pins the current note (marked in the tree), and reopening the app restores the note, view and tab you left on.
- **Saving**: every open document owns its own save. A session holds the path, the draft, an edit counter and the version of the file it last read, and autosave, `Ctrl+S`, task ticks, navigation, rename and quit all go through that session — so a timer can never write the file you just left, and bytes typed while a write is in flight stay dirty instead of being acknowledged as saved. A save sends the destination, the bytes and the version it believes is on disk. If the file changed outside Zephyr the save comes back as a **conflict**, not an overwrite: Compare, Save a copy, Reload or Overwrite, and only Overwrite drops the version check. A save that cannot land leaves the draft in `.zephyr-journal/` (one entry per file, listed in Settings, discardable, never indexed). A file that vanished keeps its draft and is written back only by an explicit choice. Deletes move the file to `.trash/`; new files are created exclusively, so a collision never overwrites. Writes land in a temp file beside the target, flushed and synced, then replaced — the original is never deleted first. `Ctrl+Shift+X`, or closing the window, flushes unsaved work before quitting.

- **Settings** (`Ctrl+Shift+S`, or the gear): theme, zen, editor text size, autosave delay, link and tag suggestions, what the tasks panel shows, graph labels / unresolved ghosts / folder colours, canvas grid snap, and a colour per folder. Everything lands immediately — no Apply button. The one-off toggles that used to sit in the pane toolbars moved here; the toolbars keep only what you reach for while working.
- **Changed on disk**: the status bar notices when the file moves outside the app and offers the reload instead of overwriting it.
- **Themes and zen**: `Ctrl+Shift+T` walks dark → void → light (`void` is near-black ink for reading in a dark room; the graph and canvas repaint to match), `Ctrl+Shift+Z` hides the chrome for writing (`Esc` brings it back), and `Ctrl+Shift+E`/`W` step the editor font up and down. Settings has the same choice as a picker.
- **Roomy layout**: spacing comes from one scale (`--gutter`, `--row-y`/`--row-x`, `--gap`, `--pad`), so list rows, tabs, panels, dialogs and the status bar have real padding rather than text flush against a border. The four right-panel tabs are plain labels in pills (their icons were dropped: a glyph plus a gap ate the room the words needed), settings hints sit under their label, folder heads get a divider line, the header icons sit in four clusters split by hairlines instead of one long fence, and the status bar counts group together so a narrow window wraps them instead of squeezing them into one line.
- **Bars you can size**: the sidebar and the right panel each have a draggable hairline — drag it, hold `Shift` for finer steps, focus it and use arrow keys (`Shift` = one pixel), or double-click to hand the default back. Sizes are remembered (180–480 px sidebar, 200–520 px panel) and Settings has a row for each; a narrow window clamps them so nothing falls off the screen. A squeezed sidebar drops the button labels and then the name, so the logo never ends up underneath the **Vault** buttons.
- **Tree niceties**: sort by name, modified time or word count; collapse everything in one click; pinned notes carry a marker.
- **Task filters**: the Tasks panel can show open only, done only or just the open note, and each row's line number jumps to that line.

## Keyboard shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+O` | Open a vault (or the switcher if one is already open) |
| `Ctrl+K` | Quick switcher |
| `Ctrl+N` | New note |
| `Ctrl+S` | Save now |
| `Ctrl+F` | Focus search |
| `Ctrl+P` | Toggle preview |
| `Ctrl+E` | Toggle split view (editor + preview) |
| `Ctrl+T` | Templates |
| `Ctrl+R` | Rename the open note or canvas (or double-click its title) |
| `Ctrl+G` | Graph view in the middle panel (`Esc` back) |
| `Ctrl+D` | New canvas |
| `Esc` | Close switcher/templates/find bar, leave zen or the graph, or return to the editor |
| `Ctrl+Shift+K` | Command palette |
| `Ctrl+Shift+S` | Settings (`Esc`, `close` or a click on the backdrop shuts it) |
| `Ctrl+Shift+F` | Find & replace in the open note (`Enter` next hit, `Shift+Enter` previous) |
| `Ctrl+Shift+O` | Outline tab |
| `Ctrl+Shift+V` | Database view of the current folder (table or gallery) |
| `Ctrl+Shift+G` | Kanban hub of every task in the vault |
| `Ctrl+Shift+A` | Edit the markdown table cell under the cursor |
| `Alt+1`–`Alt+4` | Links / Tasks / Tags / Outline tab |
| `Ctrl+Shift+B` `I` `C` | Bold / italic / code around the selection |
| `Ctrl+Shift+Q` `L` `H` | Quote, list or cycle the heading of the current line |
| `Ctrl+Shift+D` | Duplicate the line, or the selected canvas node |
| `Ctrl+Shift+J` | Insert today's date at the caret |
| `Ctrl+Enter` | Tick or untick the task on the caret line |
| `Ctrl+Shift+P` | Pin / unpin the current note |
| `Ctrl+Shift+M` | Autosave on or off |
| `Ctrl+Shift+T` | Theme: dark → void → light |
| `Ctrl+Shift+Z` | Zen mode (`Esc` back) |
| Drag a hairline, or arrows on it | Resize the sidebar / side panel (`Shift` = finer, double-click = default) |
| `Ctrl+Shift+E` `W` | Editor font up / down |
| `[[` or `#` in the editor | Complete a wiki-link or a tag |
| `l` `u` `t` while the graph is up | Labels / unresolved links / tag filter |
| Arrows in the canvas | Nudge the selected node (`Shift` = one pixel) |

The right panel has four tabs: **Links** (outgoing + backlinks), **Tasks**, **Tags** and **Outline** (headings, unresolved links, orphan notes). The graph is not a tab — it takes over the middle panel.

## Tech stack

- **Backend**: Rust (Tauri 2) — file I/O, vault scan, search, link resolution, task toggling, frontmatter parsing (hand-rolled for the shapes Zephyr accepts — no YAML crate), due-date rewriting, attachment storage, a `notify` vault watcher, and the graph force simulation (`rayon` + spatial hash). Two light crates, `notify` and `rayon`, and nothing else.
- **Frontend**: Vanilla HTML/CSS/JS. No frameworks, no bundler, no build step — `src/` is plain source. The interface helpers that need no DOM (fuzzy match, find/replace, outline, editor edits, filters, prefs) live in `src/qol.js` as `window.ZephyrQol`, so Node can unit-test them.
- **Zero runtime dependencies** in the frontend; Mermaid and LaTeX are home-grown subsets.
- **No Electron.** Node appears only in `tests/*.mjs`, dev-side probes of `src/markdown.js`; nothing from Node ships in the app.

**Safety**: notes are treated as untrusted. Markdown links and images may only point at `http(s)`, `mailto` or a relative path (`javascript:`, `file:` and other schemes render as plain text); web links open in your system browser; a strict Content Security Policy blocks injected scripts; and the backend refuses any file path outside the vault you picked in the folder dialog.

Philosophy: *if a feature can't be implemented without significantly increasing memory footprint or adding a massive dependency, it gets the axe.* Built-in features only — no plugin ecosystem.

## Development

### Prerequisites

- [Rust](https://rustup.rs/) (stable)
- [Tauri prerequisites](https://tauri.app/start/prerequisites/), per platform:
  - **Windows**: Visual Studio Build Tools with the **Desktop development with C++** workload (`link.exe`), plus `icons/icon.ico` for bundling
  - **Linux (Arch)**: `webkit2gtk-4.1`, `libxdo`, `gtk3`, `libsoup3`, `openssl` — e.g. `sudo pacman -S --needed webkit2gtk-4.1 libxdo gtk3 libsoup3 openssl`
  - **Linux (Debian/Ubuntu)**: `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libxdo-dev`, `libsoup3.0-dev`
- The Tauri CLI: `cargo install tauri-cli --locked`

### Run in Dev Mode

```bash
cd src-tauri
cargo tauri dev
```

### Build for Production

```bash
cd src-tauri
cargo tauri build
```

The binary will be in `src-tauri/target/release/`.

Or just run the launcher in the project root, which rebuilds and opens the app:

```bash
./Zephyr.sh      # Linux / macOS
Zephyr.bat       # Windows
```

To start Zephyr without a terminal window:

- **Windows**: double-click `Zephyr.vbs`. It starts the app that is already built (run `Zephyr.bat` once after changing the code); if it was never built, it opens `Zephyr.bat` so build errors stay visible. Microsoft is phasing out VBScript, so on a future Windows where `.vbs` no longer runs, double-click `src-tauri\target\release\zephyr.exe` or pin it to Start; the release build never opens a console.
- **Linux**: `./Zephyr.sh --install` builds and then installs Zephyr as an app: a `.desktop` entry in `~/.local/share/applications` (so it shows up in your app menu/launcher with no terminal window) plus `zephyr` and `zephyr-cli` symlinks in `~/.local/bin`, so you can start it from any shell. `./Zephyr.sh --install-desktop` installs only the menu entry, and `./Zephyr.sh --uninstall` removes both — it leaves a PATH link alone if it points at some other build. Everything points at this checkout's build, so rerun `./Zephyr.sh --install` after changing the code.

### Command line (`zephyr-cli`)

`./Zephyr.sh` also builds `src-tauri/target/release/zephyr-cli`: the vault commands without a window, printing JSON, so scripts and agents can work with a vault. It is built from `src-tauri/crates/vault`, the crate that holds the app's storage, index, search, link resolution and task rules, so the two cannot drift apart, and it needs no Tauri or WebView to build: `cd src-tauri && cargo build --release -p zephyr-vault` works on a headless machine. Like the app, it never touches a file outside the vault.

```bash
zephyr-cli list   --vault ~/notes          # every note: path, rel, name, words, tags, links, headings
zephyr-cli search --vault ~/notes "graph view"
zephyr-cli get    --vault ~/notes Projects/Alpha    # content + metadata + backlinks
zephyr-cli add    --vault ~/notes "Inbox/Idea" "text of the note"   # or pipe the text on stdin
zephyr-cli tasks  --vault ~/notes --open   # or --done
zephyr-cli tags   --vault ~/notes          # counts; `tags work` lists the notes tagged #work (and #work/...)
zephyr-cli backlinks --vault ~/notes Alpha
zephyr-cli stats  --vault ~/notes
```

Set `ZEPHYR_VAULT` instead of passing `--vault` every time. A note is a name (`Alpha`), a vault path (`Projects/Alpha`) or a full path; a vault path wins over a name. `add` creates folders as needed and refuses to overwrite. Output is indented on a terminal and one line when piped (`--pretty` / `--compact` override). Exit codes: 0 ok, 1 the command failed, 2 bad usage; errors go to stderr as `{"error": "..."}`. `zephyr-cli --help` lists it all.

### Frontend harness (dev-only)

`dev/ipc-harness/server.py` serves `src/` over HTTP with a `window.__TAURI__` stub backed by a Python mirror of the Rust backend (`src-tauri/src/lib.rs` and `src-tauri/crates/vault/`) (same ordering, scoring, link resolution, task toggling, cache-freshness, frontmatter rows, due dates, attachments, asset reads, graph physics and watcher rules). It exercises the real frontend in a browser without the native folder picker.

```bash
python dev/ipc-harness/server.py     # http://127.0.0.1:8123/index.html
```

Environment: `ZEPHYR_VAULT` (the vault returned by `open_vault`; defaults to `examples/vault`) and `ZEPHYR_PORT` (default 8123). Like the app, the harness refuses paths outside that vault, and it serves the app's Content Security Policy so browser checks run under the same rules.

`python dev/smoke-vault.py` writes a throwaway vault (60 notes across folders, 300 tasks, one `.canvas`) into `.smoke-vault/`. Point `ZEPHYR_VAULT` at it for browser checks — anything that touches the editor autosaves, so never drive the harness against `examples/vault`.

The harness is never part of the app build. **Every new or renamed Rust command must be mirrored there in the same session**, or browser tests silently lie.

### Dev tests

```bash
node tests/qol.test.mjs                     # 233 checks: slugs, fuzzy match, find/replace, editor edits, link completion, filters, prefs, panel widths, markup coupling, the spacing scale, every class being styled, table cells, frontmatter columns and sorting, kanban columns and 📅 dates
node tests/markdown.test.mjs                # 81 checks: links, tasks, math, tables, mermaid, escaping, link safety, tags, frontmatter, heading anchors, kanban and calendar embeds
node tests/graph.test.mjs                   # 122 checks: camera pan, zoom-to-cursor, fit, node drag, click-to-focus, double-click-to-open, the faded background and the full name of the focused note, labels, hover, theme, the Rust backend contract (seed, held node, settling), the local fallback, the shared layout constants and the crowding cases (no notes overlapping, a gap kept, the map growing, names not landing on names)
node tests/canvas.test.mjs                  # 64 checks: corner resize, Shift+drag linking, edge select/delete, nudge, snap, colour, duplicate, link, lossless reads of foreign boards, read-only and write-in-flight protection, document metadata, node deletion taking its edges, validated copies
node tests/documents.test.mjs               # 27 checks: the save engine — session-owned writes, edit counters, one write per document, conflicts, journal, recreate, copies, timers, flush, CRLF, overwrite authorizing the revision shown
python -m unittest tests.test_harness_ipc   # 42 tests against the harness mirror of lib.rs
python -m unittest tests.test_reliability_ipc # 7 tests: journal layout, journal errors, vanished-file drafts, canvas creation, the close guard
python -m unittest tests.test_note_switch   # 7 Chromium checks: switching with a draft, a read-only board, the navigation lock, task ticks through the buffer, drafts in the trash, overwrite re-conflict, CRLF
python -m unittest discover -s tests        # all Python tests (125: harness, reliability, Chromium layout, Chromium regression, the Node suites, the manifests, the graph rules shared with lib.rs)
python dev/layout-check.py                  # 25 checks in real Chromium (needs playwright): the note filling its pane, zen stripping the chrome, the brand vs the vault buttons, hairline positions, dragging and clamping the bars, split view
python -m unittest tests.test_layout_check  # the same Chromium checks, as a test that fails if any of them regress
```

The Node files are probes, not part of the app. `node tests/markdown.test.mjs` passes on Node v26.13.1.

The Rust side has its own unit tests:

```bash
cargo test --lib    # 65 tests: link resolution, tags, cache freshness, vault scope, revisions from bytes, guarded saves and conflicts, temp-file replacement, the draft journal mirroring the vault layout, journal errors and vanished files, recoverable delete, exclusive create, canvas creation that validates, the three-state close guard, task edits that check version and text, canvas validation and read-only boards, CLI, frontmatter fields, 📅 due dates, attachments and asset limits, graph physics past the old cap, the layout's numbers against tests/fixtures/graph-physics.json, crowding cases (notes not drawn on top of each other), index/search throughput
```

`cargo test` needs a linker: MSVC's `link.exe` on Windows, the system `cc` on Linux/macOS. On a machine without the right toolchain it compiles and then stops at the link stage; `cargo check --all-targets` type-checks everything without linking.

## Usage

1. Open Zephyr
2. Click **Vault** (`Ctrl+O`) and select your notes folder
3. Click a `.md` file or a `.canvas`, or `Ctrl+K` to jump to a note; `Ctrl+D` draws a new canvas
4. Write, search, link, tick tasks — done.

Folders named `.git`, `node_modules`, `.obsidian`, `.trash`, `.attachments` and `.zephyr-journal` are skipped by the vault scan; pasted images live in `.attachments/` beside the note that references them, deleted files sit in `.trash/`, and a draft a save could not land sits in `.zephyr-journal/` until you resolve or discard it. The journal mirrors the vault's own layout, so `Projects/Gamma.md` and `Projects-Gamma.md` keep separate drafts.

## Performance

Measured on one dev box (Arch Linux, Hyprland/Wayland, 16 threads, WebKitGTK 2.54.4, release build, Rust 1.100.1). Treat these as orders of magnitude, not a spec.

- **Startup**: about **0.37 s** from launch until the window has loaded its UI (median of 5, no vault open). `dev/measure-startup.sh` repeats the measurement.
- **Memory** with no vault open: about **223 MB PSS** (440 MB RSS) across the three processes: the app, WebKit's page process and WebKit's network process. Most of it is WebKitGTK itself and the shared GTK libraries; PSS splits shared libraries fairly between processes, while RSS counts them in full for each one (it's the number `top` shows). On Linux, `WEBKIT_DISABLE_DMABUF_RENDERER=1` saved about 40 MB PSS (90 MB RSS) here, at the cost of more CPU spent drawing. It isn't the default.
- **Vault index and search**: on a synthetic 1,200-note vault, median of 3 runs: **cold rebuild 5 ms, cached refresh under 1 ms, search 1 ms** on this box (tag parsing included). The earlier Windows dev box measured 31 ms / 10 ms / 17 ms with the same test. Run it with `cargo test --lib --release -- --nocapture` (test `index_and_search_throughput_on_a_large_vault`).
- **Mixed vaults at scale** (`dev/bench/make_vault.py`: folders, frontmatter, links, tasks, tags, canvases), release build, median of 3, on an AMD Ryzen 7 5700X3D (16 threads):

  | | 1,200 notes | 10,000 notes |
  |---|---|---|
  | Index, cold | 13 ms | 118 ms |
  | Index, after one save | 12 ms | 115 ms |
  | Index, cached | 1.3 ms | 7.4 ms |
  | Table metadata | 4 ms | 36 ms |
  | Search | 2 ms | 18 ms |
  | Peak memory of the indexing process | 23 MB | 139 MB |

  These run on a worker thread, not the window's. `ZEPHYR_BENCH_VAULT=<vault> cargo test --release --lib -- --ignored --nocapture bench_vault_at_scale` measures a vault of your own making.
- **Graph crowding** (`dev/bench/graph_crowding.py`, the layout run to the freeze point the page settles at, through the Python mirror — so a few px either way): on a copy of this project's own vault (240 notes, 1,475 link occurrences) the map went from **346 px across to 697 px**, notes drawn on top of each other from **12 pairs to 0**, and the closest gap between neighbours from **9.6 px to 21.7 px**. On a synthetic 1,200-note hub vault: **542 px → 1,340 px**, **1,389 overlapping pairs → 129**, closest gap **0.4 px → 13.1 px**. `tests/fixtures/graph-physics.json` pins these cases for `lib.rs`, `graph.js` and the harness mirror.
- **Workflows**: `dev/bench/run.py` drives the real frontend in Chromium against the dev IPC harness: opening a vault, a minute of typing, searching while typing, an image-heavy note, an outside edit with the board open, and idling. It records request counts, stale renders, input delay and heap use, with the machine and browser beside the numbers, and `--compare before.json after.json` prints the difference. Its backend is the Python mirror, so its times include Python's; the counts do not depend on it. It is not a packaged build in WebKitGTK or WebView2.

## Not built yet

A plugin system, on purpose: Zephyr stays built-in only. The earlier feature backlog is all built: database view, kanban hub with drag-to-reschedule, visual table-cell editor, pasted attachments, graph physics in Rust, and ` ```kanban `/` ```calendar ` embeds.

## License

MIT. See [LICENSE](LICENSE).
