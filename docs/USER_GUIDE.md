# Zephyr user guide

This guide starts with a short tutorial that walks you through Zephyr's main ideas in about ten minutes. After that comes a reference section for each feature, followed by a full list of keyboard shortcuts.

- [Tutorial: your first ten minutes](#tutorial-your-first-ten-minutes)
- [Vaults and files](#vaults-and-files)
- [Writing notes](#writing-notes)
- [Links, backlinks and the graph](#links-backlinks-and-the-graph)
- [Tags and frontmatter](#tags-and-frontmatter)
- [Tasks and the kanban board](#tasks-and-the-kanban-board)
- [Database view](#database-view)
- [Canvas boards](#canvas-boards)
- [Rich Markdown](#rich-markdown)
- [Templates](#templates)
- [Finding things](#finding-things)
- [Saving, conflicts and recovery](#saving-conflicts-and-recovery)
- [Settings](#settings)
- [Command line (`zephyr-cli`)](#command-line-zephyr-cli)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Tips and workflows](#tips-and-workflows)

---

## Tutorial: your first ten minutes

### 1. Open a vault

A **vault** is any folder of Markdown files. Zephyr does not import or copy anything. It reads and writes that folder in place.

Press `Ctrl+O` (or click **Open folder** on the welcome screen) and choose a folder. If you want a sample to experiment with, open `examples/vault/` from this repository. It contains a few linked notes, tasks, rendering demos and a canvas board.

> [!TIP]
> If you are trying Zephyr with notes you care about, back up the folder first. Zephyr is alpha software.

### 2. Create and edit a note

Press `Ctrl+N` and give the note a name. To put it in a subfolder, include the path, for example `Projects/Alpha`. Type some Markdown. Zephyr autosaves shortly after you stop typing; the badge in the status bar shows when the save has landed.

Press `Ctrl+P` to switch to the rendered preview and press it again to go back. Press `Ctrl+E` to see the editor and the preview side by side.

### 3. Link two notes

In your note, type `[[`. A list of the vault's notes appears. Pick one, or keep typing a name that does not exist yet, such as `[[Ideas]]`. In the preview, a link to a note that doesn't exist is styled as unresolved. Click it and Zephyr creates the note.

Open the **Links** panel on the right (`Alt+1`). It shows the note's outgoing links and its **backlinks**, which are the notes that link to it.

### 4. Add a task with a due date

Add these lines to any note:

```markdown
- [ ] Draft the proposal 📅 2026-12-24
- [ ] Read that paper
```

Press `Ctrl+Shift+J` to insert today's date at the cursor. Press `Ctrl+Enter` on a task line to tick or untick it.

Now press `Ctrl+Shift+G`. The **kanban board** shows every task in the vault, sorted by due date. Drag the "Read that paper" card to **Today**. Zephyr writes today's date into the note for you.

### 5. Look at the big picture

- `Ctrl+G` opens the **graph** of all your notes and the links between them. Click a node to focus it and double-click it to open the note.
- `Ctrl+K` opens the **quick switcher**. Type a few letters of any note's name and press `Enter` to open it.
- `Ctrl+Shift+K` opens the **command palette**, which lists every command and its shortcut. If you forget a shortcut, look here.

That's the core of Zephyr. The rest of this guide covers each feature in depth.

---

## Vaults and files

- **Open a vault** with `Ctrl+O`, or with the folder button at the top of the sidebar. When a vault is already open, `Ctrl+O` opens the quick switcher; use the command palette's *Open vault folder* command to switch to another vault.
- **The file tree** in the sidebar shows notes (`.md`) and canvases (`.canvas`). Click a folder heading to fold it. Change the sort order (name, last modified, word count or recently opened) from the command palette's *Sort the file tree* command or in Settings.
- **Pin a note** with `Ctrl+Shift+P`. Pinned notes are listed first in the quick switcher.
- **Rename** the current note with `Ctrl+R`, or any note or folder from its right-click menu. **Move** a note or folder by dragging it onto a folder, or onto empty space for the top of the vault. If a link or an image would stop working, Zephyr shows the lines that would change and asks whether to update them or leave them as written. That covers `[[wiki-links]]`, Markdown links and images, the moved notes' own included. Links that still work, such as a plain `[[Note]]` to a note that only changed folder, stay as you wrote them. Links inside code, and cards on a canvas, are never touched.
- **Delete** a note with the trash button or the *Move this note to the trash* command. Deleted notes are moved to `.trash/` inside the vault, never erased. To bring notes back, run *Open the trash and restore notes* from the command palette, or open **Settings → Kept files → Trash**: each file goes back to the folder it was deleted from, and a deleted folder can go back whole. Nothing is overwritten.
- **Changes from outside the app** show up automatically. You can edit notes in another editor, or pull them from git, while Zephyr is open. See [Saving, conflicts and recovery](#saving-conflicts-and-recovery) for what happens when both change the same file.

Zephyr keeps two hidden folders inside your vault:

| Folder | What it holds |
|---|---|
| `.trash/` | Notes you deleted |
| `.zephyr-journal/` | Drafts that could not be saved (see [recovery](#saving-conflicts-and-recovery)) |
| `.attachments/` | Images you pasted or dropped, one folder beside each note that uses them |

---

## Writing notes

The editor is CodeMirror 6 with Markdown highlighting as you type.

- **One undo history:** `Ctrl+Z` and `Ctrl+Y` undo and redo typing and formatting commands alike.
- **Folding:** `Ctrl+Shift+[` folds the heading, list or code block under the cursor, and `Ctrl+Shift+]` unfolds it.
- **Formatting shortcuts:**

  | Shortcut | Does |
  |---|---|
  | `Ctrl+Shift+B` | **Bold** the selection |
  | `Ctrl+Shift+I` | *Italic* the selection |
  | `Ctrl+Shift+C` | `Inline code` |
  | `Ctrl+Shift+H` | Cycle the line's heading level |
  | `Ctrl+Shift+Q` | Turn the line into a quote |
  | `Ctrl+Shift+L` | Turn the line into a list item |
  | `Ctrl+Shift+D` | Duplicate the line |
  | `Ctrl+Enter` | Tick or untick the task on this line |
  | `Ctrl+Shift+J` | Insert today's date |

- **Completion:** typing `[[` suggests note names and typing `#` suggests existing tags. You can turn this off in Settings.
- **Images:** paste an image or drag a file into the editor. Zephyr saves it to `.attachments/` next to the note and inserts the link.
- **Tables:** put the cursor in a Markdown table and press `Ctrl+Shift+A` to edit that cell in a small dialog, which is easier than lining up pipes by hand.
- **Find and replace** inside the note: `Ctrl+Shift+F`.
- **Views:** `Ctrl+P` toggles the preview, `Ctrl+E` toggles split view, and `Ctrl+Shift+Z` toggles zen mode, which hides everything but the note (`Esc` leaves it).
- **Text size:** `Ctrl+Shift+E` makes the editor text larger and `Ctrl+Shift+W` makes it smaller.

---

## Links, backlinks and the graph

### Wiki-links

| You write | It links to |
|---|---|
| `[[Note]]` | The note named `Note`, wherever it is in the vault |
| `[[Note\|shown text]]` | The same note, displayed as "shown text" |
| `[[Folder/Note]]` | A specific note when two notes share a name |
| `[[Note#Heading]]` | A heading inside the note |

### Embeds

Put a `!` in front to show the thing itself in the preview instead of a link to it:

| You write | The preview shows |
|---|---|
| `![[Note]]` | The whole note, without its frontmatter |
| `![[Note#Heading]]` | Only that section |
| `![[photo.png]]` | The image, wherever it is in the vault; one beside the note wins |
| `![[photo.png\|300]]` | The image 300 pixels wide (`300x200` sets the height too) |

An embedded note is read-only: click its title to open and edit it. Embeds go up to three notes deep, and a note is never shown inside itself. An embed that cannot be shown stays a link.

Ordinary Markdown links like `[text](other.md)` and `[text](https://…)` work too.

**Unresolved links** point to notes that don't exist yet. They are styled differently in the preview, and clicking one creates the note. This lets you write first and organize later: type `[[Some idea]]` now and fill it in when you get to it.

### The side panel

The panel on the right has four tabs:

| Tab | Shortcut | Shows |
|---|---|---|
| Links | `Alt+1` | Outgoing links and backlinks for the current note |
| Tasks | `Alt+2` | Tasks: in this note, in the whole vault, open or done (choose in Settings) |
| Tags | `Alt+3` | Every tag in the vault with its count |
| Outline | `Alt+4` or `Ctrl+Shift+O` | The note's headings; click one to jump to it |

### Graph view

Press `Ctrl+G`. Every note is a node and every link is a line between nodes.

| Action | How |
|---|---|
| Pan | Drag empty space |
| Zoom | Mouse wheel |
| Focus a note | Click its node |
| Open a note | Double-click its node |
| Move a node | Drag it |
| Frame the whole graph | Double-click empty space, or press `0` |
| Show or hide all labels | `L` |
| Show or hide unresolved links (as ghost nodes) | `U` |
| Colour nodes by folder | `C` |
| Filter by tag | `T` |

Folder colours are picked automatically. You can choose your own for each folder in Settings, or use the *Shuffle the automatic folder colours* command.

---

## Tags and frontmatter

Tag a note in either of two ways:

```markdown
---
tags: [project, work]
status: active
due: 2027-01-15
---

Inline tags work too: #idea #project/alpha
```

- Nested tags such as `#project/alpha` count under `#project` as well.
- A `#` inside a code block is not a tag, and a `# comment` in code is not a heading.
- Frontmatter is the YAML block between `---` lines at the very top of a note. Apart from `tags`, its fields are yours to define, and they become the columns of the [database view](#database-view).

---

## Tasks and the kanban board

A **task** is any Markdown checkbox line:

```markdown
- [ ] Not done yet
- [x] Done
- [ ] Has a due date 📅 2027-01-15
```

The due date is a `📅` followed by a date in `YYYY-MM-DD` format. `Ctrl+Shift+J` inserts today's date; add the `📅` yourself or copy it from another task.

### The board

`Ctrl+Shift+G` shows every task in the vault in five columns:

| Column | Contains | Dropping a card here… |
|---|---|---|
| **Overdue** | Open tasks due before today | Sets the date to yesterday |
| **Today** | Open tasks due today | Sets the date to today |
| **Upcoming** | Open tasks due in the next 7 days | Sets the date to 3 days from now |
| **Backlog** | Open tasks with no date, or due later than a week from now | Removes the date |
| **Done** | Ticked tasks | Ticks the task and keeps its date |

Dragging a card edits the line in its note, so the Markdown file is always the source of truth. Click a card to jump to the task in its note.

### Boards and calendars inside a note

You can also render a board or a month calendar inside any note from tasks written in a fenced block:

````markdown
```kanban
- [ ] Write intro 📅 2027-01-10
- [ ] Review 📅 2027-01-12
- [x] Outline
```

```calendar
- [ ] Dentist 📅 2027-01-08
- [ ] Release 📅 2027-01-20
```
````

These embedded tasks are part of the block rather than real vault tasks, so they don't appear on the main board.

---

## Database view

`Ctrl+Shift+V` shows a folder as a table built from frontmatter. Each note is a row and each frontmatter field is a column.

- Choose **Whole vault** or a single folder from the bar at the top.
- Click a column heading to sort by it, and click it again to reverse the order.
- Type in the filter box to narrow rows by name, folder, tag or any field value.
- Switch between **Rows** and **Gallery** (cards).
- Click a row to open the note.

This works well with consistent frontmatter. For example, give every note in `Reading/` the fields `author`, `status` and `rating`, and the database view becomes a reading tracker.

---

## Canvas boards

A canvas is a free-form board of cards and arrows, saved as a `.canvas` file in the open [JSON Canvas](https://jsoncanvas.org/) format, which other apps also use. Create one with `Ctrl+D`.

| Action | How |
|---|---|
| Add a card | Double-click empty space |
| Edit a card | Double-click it |
| Open a linked note | Double-click a card that links to a note |
| Move a card | Drag it, or nudge the selection with the arrow keys |
| Resize | Drag a card's corner |
| Connect two cards | `Shift`+drag from one card to the other |
| Label an arrow | Double-click it |
| Delete | Select a card or arrow and press `Delete` |
| Undo a delete | `Ctrl+Z` |
| Pan or zoom | Drag empty space; mouse wheel |

The command palette has commands to colour the selected card or arrow, link a card to a note, and turn grid snapping on or off. A canvas from another app that uses features Zephyr can't edit opens read-only, so nothing in it is lost.

---

## Rich Markdown

Zephyr renders these without any external libraries. Open `examples/vault/demos.md` to see each one.

**Callouts:**

```markdown
> [!warning] Watch out
> Callouts can hold *any* Markdown.
```

The available types are `note`, `info`, `tip`, `warning`, `danger`, `bug` and `quote`.

**Code** with syntax highlighting: use a fenced block with a language name, such as ` ```js `.

**Math** (a subset of LaTeX): `$E = mc^2$` inline, or a display block between `$$` lines.

**Diagrams** (a subset of Mermaid): flowcharts are drawn; other diagram types show their source.

````markdown
```mermaid
graph LR
  A[Idea] --> B{Worth it?}
  B -->|yes| C[Do it]
  B -->|no| D[Drop it]
```
````

Also supported: tables, footnotes, reference-style links, and the `kanban` and `calendar` blocks described [above](#boards-and-calendars-inside-a-note).

> [!NOTE]
> Remote images are not loaded, so opening a note never tells a server that you read it. Images in your vault display normally.

---

## Templates

`Ctrl+T` creates a note from a template:

| Template | Creates |
|---|---|
| Daily note | A note named with today's date (`2026-12-20`), with Focus, Notes and Log sections |
| Meeting | Attendees, decisions and action items |
| Task list | Today, Later and Done task sections |
| Reading notes | Frontmatter (`type`, `status`) plus highlights and takeaways |
| Diagram note | A starter Mermaid flowchart |
| Formula note | Inline and display math examples |
| Blank note | An empty note |

For a daily-journal habit, press `Ctrl+T` then `Enter` each morning: the daily note is the first template in the list.

---

## Finding things

| Tool | Shortcut | Use it for |
|---|---|---|
| Quick switcher | `Ctrl+K` | Opening a note by name. Matching is fuzzy, and pinned and recently opened notes come first |
| Search | `Ctrl+F` | Full-text search across the whole vault. Finds notes with every word you type; accents and case do not matter, and `"words in quotes"` must be together |
| Find and replace | `Ctrl+Shift+F` | Searching inside the current note |
| Outline | `Ctrl+Shift+O` | Jumping to a heading |
| Tags panel | `Alt+3` | Browsing by tag |
| Command palette | `Ctrl+Shift+K` | Finding any command |

---

## Saving, conflicts and recovery

Zephyr is designed never to lose your writing.

- **Autosave** writes a note shortly after you stop typing (700 ms by default). You can change the delay or turn autosave off in Settings, or toggle it with `Ctrl+Shift+M`. With autosave off, `Ctrl+S` saves.
- **Saves are atomic.** A crash or power cut during a save leaves either the old file or the new one, never half of each.
- **Outside changes are detected.** If a file changes on disk while you have unsaved edits to it, Zephyr does not overwrite it. The status bar says *changed outside — resolve*, and a dialog offers:
  - **Compare**: see your draft beside the version on disk.
  - **Save a copy**: write your draft to a new file and keep both.
  - **Reload the disk version**: discard your draft and load the version on disk.
  - **Overwrite the disk**: replace the disk version with your draft.
- **The recovery journal:** a draft that cannot be saved (for example, because the disk is full or the file is locked) is kept in `.zephyr-journal/`. Open **Settings → Kept files** to compare each kept draft with the file on disk, or to discard it.
- **Line endings** (LF or CRLF) are kept as they were in each file.

---

## Settings

Open Settings with `Ctrl+Shift+S`. Changes apply immediately; there is no Apply button.

- **Appearance:** theme (`dark`, `void` or `light`; `Ctrl+Shift+T` cycles them), zen mode, editor text size, and sidebar and side-panel widths. You can also drag the divider between panels to resize them.
- **Editing:** autosave delay, link and tag suggestions, and what the Tasks panel shows.
- **Vault:** file tree order, folding all folders, folder colours, and kept files.
- **Graph and canvas:** labels, unresolved links, and canvas grid snap.

---

## Command line (`zephyr-cli`)

`zephyr-cli` works with a vault without opening the app. It uses the same code as the app and prints JSON, so you can use it from scripts, shell aliases or other tools.

```bash
export ZEPHYR_VAULT=~/notes             # so you can leave out --vault

zephyr-cli list                         # every note with words, tags, links and headings
zephyr-cli search "graph view"          # full-text search, best matches first
zephyr-cli get Projects/Alpha           # content, metadata and backlinks
zephyr-cli add "Inbox/Idea" "text"      # create a note; it never overwrites one
echo "from a pipe" | zephyr-cli add "Inbox/Piped"
zephyr-cli tasks --open                 # open tasks across the vault
zephyr-cli tags project                 # notes tagged #project, nested tags included
zephyr-cli backlinks Alpha              # notes that link to Alpha
zephyr-cli links Alpha                  # what Alpha links to, missing notes marked
zephyr-cli unresolved                   # links that reach no note
zephyr-cli orphans                      # notes with no links in or out
zephyr-cli outline Alpha                # headings with their line numbers
zephyr-cli props Alpha                  # the frontmatter as JSON
zephyr-cli folder Projects              # a folder's notes with their frontmatter
zephyr-cli stats                        # vault totals
```

And to change notes:

```bash
zephyr-cli append Alpha "one more line"       # at the end; prepend adds under the frontmatter
zephyr-cli insert Alpha 12 "a new line 12"
zephyr-cli edit Alpha < new-text.md           # replaces the whole content
zephyr-cli task Alpha 8 --done                # or --open
zephyr-cli set-prop Alpha status active       # rm-prop removes a key
zephyr-cli rename Alpha Beta                  # links that would break are rewritten
zephyr-cli move Beta Archive                  # so are they here
zephyr-cli delete Beta                        # goes to the vault's trash
zephyr-cli restore Beta                       # and comes back
```

`rename`, `move` and `delete` take `--dry-run`, which prints what would change and changes nothing.

A note can be named by its name (`Alpha`), its path in the vault (`Projects/Alpha`), or a full path. Text comes from the arguments, or from stdin when there are none. Lists stop at 500 results and `search` at 60; `--limit <n>` changes that. Output is indented on a terminal and printed on one line when piped; use `--pretty` or `--compact` to choose. The exit code is `0` on success, `1` if the command failed, `2` for bad usage and `3` if the note changed on disk meanwhile, in which case nothing was written.

Example: quick capture from anywhere.

```bash
zephyr-cli add "Inbox/$(date +%F-%H%M)" "Call back about the lease"
```

The installers include `zephyr-cli`: the Linux packages put it on your PATH, and on Windows it sits next to the app's `.exe`. From a source checkout on Linux, run `./Zephyr.sh --install`.

### Use the vault from an AI assistant (MCP)

`zephyr-cli mcp` serves the vault to any assistant that speaks the [Model Context Protocol](https://modelcontextprotocol.io). Add it to the assistant's MCP configuration, with the full path to `zephyr-cli` if it is not on your PATH:

```json
{"mcpServers": {"zephyr": {"command": "zephyr-cli", "args": ["mcp", "--vault", "/path/to/vault"]}}}
```

The tools are the commands above (`list` is called `notes`), so **the assistant can change, move and delete notes**, inside that vault only. Deleted notes go to the trash. The [`skills/`](../skills) folder has instructions an assistant can load to use the CLI and the server well.

---

## Keyboard shortcuts

`Ctrl+Shift+K` (the command palette) shows this list inside the app.

### Notes and vault

| Shortcut | Action |
|---|---|
| `Ctrl+O` | Open a vault (or the quick switcher, once a vault is open) |
| `Ctrl+N` | New note |
| `Ctrl+T` | New note from a template |
| `Ctrl+D` | New canvas |
| `Ctrl+S` | Save now |
| `Ctrl+R` | Rename this note |
| `Ctrl+Shift+P` | Pin or unpin this note |
| `Ctrl+Shift+X` | Close Zephyr |

### Navigation and views

| Shortcut | Action |
|---|---|
| `Ctrl+K` | Quick switcher |
| `Ctrl+Shift+K` | Command palette |
| `Ctrl+F` | Search the vault |
| `Ctrl+P` | Toggle preview |
| `Ctrl+E` | Toggle split editor and preview |
| `Ctrl+G` | Graph view |
| `Ctrl+Shift+G` | Kanban board of every task |
| `Ctrl+Shift+V` | Database view |
| `Ctrl+Shift+O` | Outline |
| `Alt+1` … `Alt+4` | Links, Tasks, Tags, Outline panels |
| `Ctrl+Shift+Z` | Zen mode (`Esc` leaves it) |
| `Ctrl+Shift+S` | Settings |

### Editing

| Shortcut | Action |
|---|---|
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+Shift+B` / `I` / `C` | Bold / italic / inline code |
| `Ctrl+Shift+H` | Cycle heading level |
| `Ctrl+Shift+Q` | Quote the line |
| `Ctrl+Shift+L` | Make the line a list item |
| `Ctrl+Shift+D` | Duplicate the line |
| `Ctrl+Enter` | Tick or untick a task |
| `Ctrl+Shift+J` | Insert today's date |
| `Ctrl+Shift+F` | Find and replace in this note |
| `Ctrl+Shift+A` | Edit the table cell under the cursor |
| `Ctrl+Shift+[` / `]` | Fold / unfold |

### Appearance

| Shortcut | Action |
|---|---|
| `Ctrl+Shift+T` | Cycle theme |
| `Ctrl+Shift+E` / `W` | Larger / smaller text |
| `Ctrl+Shift+M` | Toggle autosave |

### In the graph

| Key | Action |
|---|---|
| `0` | Frame the whole graph |
| `L` | Toggle labels |
| `U` | Toggle unresolved links |
| `C` | Colour by folder |
| `T` | Filter by tag |

---

## Tips and workflows

- **Write first, link later.** Type `[[` around any idea worth its own page, even if the page doesn't exist yet. Unresolved links in the graph (`U`) show what's left to write.
- **A daily note as your inbox.** Start each day with the daily-note template, collect tasks in it with `📅` dates, and plan from the kanban board instead of opening each note.
- **Projects as folders, status in frontmatter.** Give each project note `status:` and `due:` fields, then use the database view on the projects folder as a dashboard.
- **Colour your graph by folder** (`C`) to see which areas of your notes connect to each other.
- **Keep the vault in git** for history and backups. Zephyr notices pulls and checkouts while it is open. Add `.zephyr-journal/` to `.gitignore` if you don't want kept drafts committed.
- **Capture from the terminal** with `zephyr-cli add`, and triage your `Inbox/` folder later in the app.
- **Forgot a shortcut?** Press `Ctrl+Shift+K` and type what you want to do.

For how Zephyr works internally (architecture, data integrity, security model and benchmarks), see [ARCHITECTURE.md](ARCHITECTURE.md).
