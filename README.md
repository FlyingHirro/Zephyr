# Zephyr

A lightweight, fast, no-bloat Markdown note-taking app. The antithesis of Electron-heavy alternatives.

## Features

- **Local-first**: Your notes are plain `.md` files on disk. No database, no cloud.
- **Instant**: Rust backend for file I/O. Starts in milliseconds.
- **Vault index**: One cached pass over the vault collects links, backlinks, headings and tasks; it is rebuilt only when a file's mtime changes.
- **Wiki-links**: `[[Note Name]]` and aliased `[[Note Name|display]]`, with unresolved links marked.
- **Backlinks**: The Links panel shows what references the current note.
- **Folders**: The tree walks subfolders. `[[Projects/Alpha]]` resolves by vault-relative path (falling back to a bare name match), and clicking an unresolved link creates the note — creating the folder too if it is missing.
- **Search**: Case-insensitive search across the vault, scanned on parallel threads, scored by match count with a bonus for name hits, plus line snippets.
- **Quick switcher**: `Ctrl+K` fuzzy subsequence match on note names, matched letters highlighted, keyboard-navigable.
- **Graph view**: `Ctrl+G` turns the whole middle panel into a force-directed canvas of note links (up to 380 nodes, busiest kept). Drag empty space to pan, wheel or `+`/`-` to zoom (zoom stays anchored under the cursor), double-click or `0` to frame the whole graph, drag a node to park it where you want, click a node to open its note.
- **Canvas**: `.canvas` files — drag nodes, pan and zoom (wheel), double-click empty space to add a node, double-click a node to edit its text, drag a selected node's corner to resize it, Shift+drag from one node to another to link them, click an edge to select it, `Delete` removes the selected node or edge, and a `link` node opens its note. The JSON shape matches Obsidian's `.canvas`, so their files load unchanged; capped at 300 nodes / 600 edges / 500 KB. Canvas files are documents, not notes: they are listed in the tree but not indexed or searched.
- **Tasks**: `- [ ]` checkboxes from every note in one global Tasks panel; clicking a task writes the checkbox back to its file.
- **Markdown**: Full rendering with zero dependencies — headings, lists, tables, blockquotes, fenced code with highlighting.
- **Callouts**: `> [!note]`, `[!info]`, `[!tip]`, `[!warning]`, `[!danger]`, `[!bug]`, `[!quote]`, Obsidian-style.
- **Mermaid**: A flowchart subset (`graph`/`flowchart` with `TD`/`TB`/`LR`/`RL`/`BT`, node shapes, edge labels, dashed/thick edges) rendered to inline SVG.
- **LaTeX**: A lightweight subset — `$…$` inline, and display math as `$$…$$` or a `$$` fence on its own lines, centred as its own block — Greek letters, `\frac`, `\sqrt`, sub/superscripts, operators, relations (`\le`, `\ge`, `\ne`, `\approx`). No KaTeX.
- **Templates**: Daily note, Meeting, Task list, Reading notes, Diagram note, Formula note, Blank note — `Ctrl+T`.
- **Auto-save**: Edits are saved automatically after a short delay (`Ctrl+S` forces it).
- **Editor niceties**: `Tab` indents, `Enter` continues a list or task line, rename/delete in the header, live word/char/reading-time stats, and split view (`Ctrl+E`) keeps the editor and preview scrolling together.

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
| `Ctrl+R` | Rename note |
| `Ctrl+G` | Graph view in the middle panel (`Esc` back) |
| `Ctrl+D` | New canvas |
| `Esc` | Close switcher/templates, or return to the editor |

The right panel has two tabs: **Links** (outgoing + backlinks) and **Tasks**. The graph is not a tab — it takes over the middle panel.

## Tech stack

- **Backend**: Rust (Tauri 2) — file I/O, vault scan, search, link resolution, task toggling.
- **Frontend**: Vanilla HTML/CSS/JS. No frameworks, no bundler, no build step — `src/` is plain source.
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

### Frontend harness (dev-only)

`dev/ipc-harness/server.py` serves `src/` over HTTP with a `window.__TAURI__` stub backed by a Python mirror of `src-tauri/src/lib.rs` (same ordering, scoring, link resolution, task toggling and cache-freshness rules). It exercises the real frontend in a browser without the native folder picker.

```bash
python dev/ipc-harness/server.py     # http://127.0.0.1:8123/index.html
```

Environment: `ZEPHYR_VAULT` (the vault returned by `plugin:dialog|open`; defaults to `examples/vault`) and `ZEPHYR_PORT` (default 8123).

`python dev/smoke-vault.py` writes a throwaway vault (60 notes across folders, 300 tasks, one `.canvas`) into `.smoke-vault/`. Point `ZEPHYR_VAULT` at it for browser checks — anything that touches the editor autosaves, so never drive the harness against `examples/vault`.

The harness is never part of the app build. **Every new or renamed Rust command must be mirrored there in the same session**, or browser tests silently lie.

### Dev tests

```bash
node tests/markdown.test.mjs                # 30 checks: links, tasks, math, tables, mermaid, escaping
node tests/graph.test.mjs                   # 23 checks: camera pan, zoom-to-cursor, fit, node drag, click-to-open, node cap
node tests/canvas.test.mjs                  # 14 checks: corner resize, Shift+drag linking, edge select/delete
node tests/probe.mjs                        # prints parser output for tasks + mermaid, for eyeballing
python -m unittest tests.test_harness_ipc   # 17 tests against the harness mirror of lib.rs
python -m unittest discover -s tests        # all Python tests
```

The Node files are probes, not part of the app. `node tests/markdown.test.mjs` passes on Node v26.13.1.

The Rust side has its own unit tests:

```bash
cargo test --lib    # link resolution, task toggling, cache freshness, canvas validation, index/search throughput
```

`cargo test` needs a linker: MSVC's `link.exe` on Windows, the system `cc` on Linux/macOS. On a machine without the right toolchain it compiles and then stops at the link stage; `cargo check --all-targets` type-checks everything without linking.

## Usage

1. Open Zephyr
2. Click **Vault** (`Ctrl+O`) and select your notes folder
3. Click a `.md` file or a `.canvas`, or `Ctrl+K` to jump to a note; `Ctrl+D` draws a new canvas
4. Write, search, link, tick tasks — done.

Folders named `.git`, `node_modules`, `.obsidian` and `.trash` are skipped by the vault scan.

## Not built yet

- **Performance benchmark** — measured by `index_and_search_throughput_on_a_large_vault` (in `src-tauri/src/lib.rs`) on a synthetic 1,200-note vault, median of 3 runs, release profile on Rust 1.100.1: **cold rebuild 31 ms, cached refresh 10 ms, search 17 ms** (`cargo test --lib --release -- --nocapture`). Order of magnitude on one dev box, not a spec. Startup time and memory footprint are still unmeasured.
- **Canvas rename from the canvas view** — renaming a `.canvas` still goes through the header (`Ctrl+R`), not the canvas itself.
- **Startup time and memory footprint** — "starts in milliseconds" has never been measured; measure before repeating it.
