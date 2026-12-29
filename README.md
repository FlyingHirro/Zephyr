# Zephyr

A fast, local-first Markdown notes app. Your notes stay plain `.md` files in a folder you choose, and Zephyr adds wiki-links, a graph, tasks and a kanban board on top of them without a database, a cloud account, telemetry or Electron.

> [!WARNING]
> **Alpha.** Zephyr is a personal project, built on and actively used on Linux and Windows. The installers are unsigned, so Windows SmartScreen will warn before the first run, and each release carries a `SHA256SUMS` file to check them against. Your notes stay plain files, but **back up your notes folder** before trying it.

![Zephyr's editor and preview side by side](docs/screenshots/editor.png)

- **Starts in about a quarter of a second** on a desktop Linux machine, and uses the system WebView through Tauri, so there is no bundled browser. Most of its idle memory belongs to the WebView itself ([numbers](docs/ARCHITECTURE.md#performance)).
- **Careful with your files.** Every save is atomic and checks the file's version, so a change made outside the app shows up as a conflict for you to resolve instead of being overwritten. Line endings are kept as they were. Drafts that cannot be saved go to a recovery journal, and deleted notes go to `.trash/`.
- **Private by default.** There is no telemetry, and notes are treated as untrusted: remote images are blocked, so opening a note never tells anyone you read it.
- **Scriptable.** `zephyr-cli` reads, searches and edits a vault as JSON, using the same code as the app, and `zephyr-cli mcp` serves it to AI assistants.

## Screenshots

| Graph of your links | Every task on one board |
|---|---|
| ![Graph view](docs/screenshots/graph.png) | ![Kanban hub](docs/screenshots/tasks.png) |

## Features

- **Wiki-links and backlinks**: `[[Note]]`, `[[Note|alias]]` and `[[Folder/Note#Heading]]`. Unresolved links are marked, and clicking one creates the note.
- **Graph view** (`Ctrl+G`): a force-directed map of your notes, with physics in Rust that stays smooth past a thousand notes. Notes are coloured by folder; click a note to focus it and double-click to open it.
- **Tasks and kanban** (`Ctrl+Shift+G`): every `- [ ]` in the vault on one board, sorted into Overdue, Today, Upcoming, Backlog and Done by the `📅 YYYY-MM-DD` token. Dragging a card rewrites the date in the file.
- **Tags, outline and search**: `#tags` and frontmatter `tags:`, a heading outline, fast full-vault search that ignores accents, and a fuzzy quick switcher (`Ctrl+K`). Code blocks are skipped, so a `# comment` in a code sample does not become a heading.
- **Database view** (`Ctrl+Shift+V`): a folder shown as a sortable, filterable table or gallery built from frontmatter.
- **Canvas**: `.canvas` boards in [JSON Canvas](https://jsoncanvas.org/) format. Boards from other apps are read without losing anything, and a board Zephyr cannot fully edit opens read-only.
- **Rich Markdown with no dependencies**: tables, callouts, highlighted code, embedded notes and images (`![[Note]]`, `![[photo.png]]`), a subset of Mermaid (flowcharts; other diagram types show their source) and of LaTeX math, and `kanban` and `calendar` embeds.
- **An editor that knows Markdown**: highlighting as you type, one undo history for everything (`Ctrl+Z`, `Ctrl+Y`), and folding of headings, lists and code blocks (`Ctrl+Shift+[` and `]`), in [CodeMirror 6](https://codemirror.net/).
- **Writing comforts**: autosave, split view, templates, a command palette (`Ctrl+Shift+K`), find and replace, link and tag completion, pasted or dropped images, three themes and a zen mode.

Press `Ctrl+Shift+K` in the app for the full list of commands and their shortcuts.

**New to Zephyr?** The [user guide](docs/USER_GUIDE.md) starts with a ten-minute tutorial and then covers every feature, with a full shortcut reference.

## What it is not

- **No sync.** Zephyr reads and writes a folder on your disk and nothing else. You can keep that folder in a sync tool or a git repository yourself; Zephyr notices changes made outside it, but working alongside sync tools has not been tested.
- **No mobile app**, and no web version.
- **No plugins.** Features are built in or left out.
- **No publishing, sharing or real-time collaboration.**
- **Not a full CommonMark renderer.** The preview is Zephyr's own, and some less common Markdown (paragraphs inside loose lists, for one) renders differently from other apps. Your files are never rewritten to suit it.

## Install

Download the build for your platform from [**GitHub Releases**](https://github.com/FlyingHirro/Zephyr/releases): an `.AppImage`, `.deb` or `.rpm` for Linux, an `.msi` or `.exe` for Windows.

### Build from source

You need [Rust](https://rustup.rs/), the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your platform and the Tauri CLI (`cargo install tauri-cli --locked`). Then run:

```bash
cd src-tauri
cargo tauri build          # bundles land in src-tauri/target/release/bundle/
```

On Linux, `./Zephyr.sh` rebuilds and launches the app, and `./Zephyr.sh --install` adds it to your app menu with `zephyr` and `zephyr-cli` on your PATH. On Windows, use `Zephyr.bat`.

## Command line

```bash
zephyr-cli search --vault ~/notes "graph view"
zephyr-cli get    --vault ~/notes Projects/Alpha     # content, metadata and backlinks
zephyr-cli tasks  --vault ~/notes --open
zephyr-cli add    --vault ~/notes "Inbox/Idea" "text of the note"
zephyr-cli rename --vault ~/notes Alpha Beta --dry-run    # the links it would rewrite
zephyr-cli mcp    --vault ~/notes                         # MCP server over stdio
```

`zephyr-cli --help` lists all the commands, and the [user guide](docs/USER_GUIDE.md#command-line-zephyr-cli) explains them and the MCP setup. Set `ZEPHYR_VAULT` to skip `--vault`. The installers include `zephyr-cli`.

## How it works

The architecture, data-integrity guarantees, security model, test suites and benchmarks are documented in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

MIT. See [LICENSE](LICENSE).
