# Zephyr

A lightweight, fast, no-bloat Markdown note-taking app. The antithesis of Electron-heavy alternatives.

> The name "Zephyr" is a placeholder — Hiro will rename the app later.

## Features

- **Local-first**: Your notes are plain `.md` files on disk. No database, no cloud.
- **Instant**: Rust backend for file I/O. Starts in milliseconds.
- **Vault index**: One cached pass over the vault collects links, backlinks, headings and tasks; it is rebuilt only when a file's mtime changes.
- **Wiki-links**: `[[Note Name]]` and aliased `[[Note Name|display]]`, with unresolved links marked.
- **Backlinks**: The Links panel shows what references the current note.
- **Folders**: The tree walks subfolders. `[[Projects/Alpha]]` resolves by vault-relative path (falling back to a bare name match), and clicking an unresolved link creates the note — creating the folder too if it is missing.
- **Search**: Case-insensitive search across the vault, scanned on parallel threads, scored by match count with a bonus for name hits, plus line snippets.
- **Quick switcher**: `Ctrl+K` fuzzy subsequence match on note names, matched letters highlighted, keyboard-navigable.
- **Graph view**: Force-directed canvas of note links (up to 380 nodes); drag, hover, click a node to open it.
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
| `Ctrl+G` | Graph tab |
| `Esc` | Close switcher/templates, or return to the editor |

The right panel has three tabs: **Links** (outgoing + backlinks), **Graph** and **Tasks**.

## Tech stack

- **Backend**: Rust (Tauri 2) — file I/O, vault scan, search, link resolution, task toggling.
- **Frontend**: Vanilla HTML/CSS/JS. No frameworks, no bundler, no build step — `src/` is plain source.
- **Zero runtime dependencies** in the frontend; Mermaid and LaTeX are home-grown subsets.
- **No Electron.** Node appears only in `tests/*.mjs`, dev-side probes of `src/markdown.js`; nothing from Node ships in the app.

Philosophy: *if a feature can't be implemented without significantly increasing memory footprint or adding a massive dependency, it gets the axe.* Built-in features only — no plugin ecosystem.

## Development

### Prerequisites

- [Rust](https://rustup.rs/) (stable) — the MSVC toolchain (`stable-x86_64-pc-windows-msvc`)
- [Tauri prerequisites](https://tauri.app/start/prerequisites/) — on Windows that means Visual Studio Build Tools with the **Desktop development with C++** workload, which provides `link.exe`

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

### Frontend harness (dev-only)

`dev/ipc-harness/server.py` serves `src/` over HTTP with a `window.__TAURI__` stub backed by a Python mirror of `src-tauri/src/lib.rs` (same ordering, scoring, link resolution, task toggling and cache-freshness rules). It exercises the real frontend in a browser without the native folder picker.

```bash
python dev/ipc-harness/server.py     # http://127.0.0.1:8123/index.html
```

Environment: `ZEPHYR_VAULT` (the vault returned by `plugin:dialog|open`; defaults to `examples/vault`) and `ZEPHYR_PORT` (default 8123).

The harness is never part of the app build. **Every new or renamed Rust command must be mirrored there in the same session**, or browser tests silently lie.

### Dev tests

```bash
node tests/markdown.test.mjs                # 30 checks: links, tasks, math, tables, mermaid, escaping
node tests/probe.mjs                        # prints parser output for tasks + mermaid, for eyeballing
python -m unittest tests.test_harness_ipc   # 13 tests against the harness mirror of lib.rs
python -m unittest discover -s tests        # all Python tests
```

The Node files are probes, not part of the app. `node tests/markdown.test.mjs` passes on Node v26.13.1.

The Rust side has its own unit tests:

```bash
cargo test --lib    # link resolution, task toggling, cache freshness, index/search throughput
```

`cargo test` needs the MSVC linker (`link.exe`). On a machine without Visual Studio Build Tools' VC tools it compiles and then stops at the link stage; `cargo check --all-targets` type-checks everything without linking.

## Usage

1. Open Zephyr
2. Click **Vault** (`Ctrl+O`) and select your notes folder
3. Click a `.md` file, or `Ctrl+K` to jump to one
4. Write, search, link, tick tasks — done.

Folders named `.git`, `node_modules`, `.obsidian` and `.trash` are skipped by the vault scan.

## Not built yet

- **Lightweight drawing canvas** — planned; no module exists yet.
- **Performance benchmark** — measured: `index_and_search_throughput_on_a_large_vault` (in `src-tauri/src/lib.rs`) builds a 1,200-note vault and reports **index 51 ms, search 28 ms** in the release profile (62 ms / 28 ms in debug). Single runs on Rust 1.100.1 on a dev box — order of magnitude, not a spec. Startup time and memory footprint are still unmeasured.
- **App rename** — waiting on Hiro's decision; will touch `Cargo.toml`, `tauri.conf.json` and this README.

There is no git repository yet (`.gitignore` exists, no `.git`).
