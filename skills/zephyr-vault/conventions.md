# Zephyr vault conventions

The rules `zephyr-cli` and the app share — the same code answers both, pinned
by the repo's fixtures (`tests/fixtures/link-resolution.json` and friends),
so CLI and app cannot disagree.

## Notes

Plain `.md` files in any folders; no database, the files are the data. The
index ignores `node_modules`, `.git`, `.obsidian`, `.trash`, `.attachments`
and the journal directory — the app and the CLI agree on that list.

## Wiki-links

Forms: `[[Name]]`, `[[Name|alias]]`, `[[Name#Heading]]` — the target is the
part before `|` or `#`, trimmed. Only links in **prose** count: never inside
code fences, never across a line break (`extract_links`, index.rs). Whether a
target *reaches* a note — name vs vault path vs full path, case rules — is the
app's link engine (`link_key`, `link_targets`); `links`, `unresolved`,
`orphans` and `backlinks` answer under it. A grep pipeline guesses, and guesses
drift.

## Frontmatter

A YAML block between `---` fences opening on the note's first line (`...` also
closes it); anything else is ordinary Markdown. Parsed event-driven with a
depth and event cap (D22 — a hostile block costs nothing). `props` and
`folder` expose it as JSON; `set-prop` / `rm-prop` touch one key and leave the
rest of the file byte-for-byte.

## Tasks

`- [ ]` / `- [x]` lines at any indent. `tasks` reports `{done, indent, line,
path, rel, text}`; `task <note> <line>` flips one checkbox in place; a line
that is not a task fails rather than silently "succeeding".

## Trash

`delete` moves the note to `<vault>/.trash/<original vault path>`; a name
already in the trash gains a `~n` suffix. `restore` brings the last removal
back to where it was deleted from. Nothing is deleted outright.

## Resolution priority

A vault path (`Projects/Alpha`) wins over a name (`Alpha`) when both exist; a
full path inside the vault names that note; any other absolute path is refused
with exit 1 and nothing written (B133 — the old `add` nested full paths below
the vault instead).
