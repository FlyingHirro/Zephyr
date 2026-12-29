---
name: zephyr-vault-writing
description: Change a Zephyr vault safely with zephyr-cli — append/prepend/insert/edit, rename/move with wiki-link rewriting, delete to the trash, frontmatter keys, task checkboxes, dry-runs, and the conflict model (exit 3). Use when you need to modify notes, frontmatter or tasks in a Zephyr vault.
---

# Zephyr vault — change things

Every write is the app's conflict-checked save (`save_locked` with the
revision the command read): a note that changed on disk underneath answers
**exit 3** with `"status": "conflict"` on stderr — nothing was written, and an
agent loop should re-read (`get`), re-apply and retry. Text comes from the
arguments joined by spaces, or from **stdin** when there are none. The reading
half: `zephyr-vault`.

## Commands

- `add <note> [text...]` — create; refuses to overwrite; folders are created. `{bytes, created: true, path, rel}`. A full path inside the vault names that note; any other absolute path is refused (exit 1).
- `append <note> [text...]` — at the end of the note.
- `prepend <note> [text...]` — on top of the body, under the frontmatter.
- `insert <note> <line> [text...]` — a new line at a position (`outline`'s line numbers). `edit <note> [text...]` — replace the note's content. All three, with append/prepend, answer `{bytes, note, path, revision, status: "saved", words}`; `insert`/`edit` refuse a line inside the note's frontmatter (exit 1, the error names the range).
- `rename <note> <new>` — rename in place; links that would stop reaching it (wiki-links and relative Markdown links) are rewritten; a clobbering target is refused. `{links_rewritten: [{links, rel}], note, path, renamed_to, status: "renamed"}`
- `move <note> <folder>` — to another folder (created when missing); links and images that would break, the note's own included, are rewritten; a `[[Name]]` that still reaches the note stays. `{folder_created, links_rewritten, moved_to, note, path, status: "moved"}`
- `delete <note>` — to the vault's `.trash/`, never outright: `{deleted, status: "deleted", trash}`. `restore <note>` — brings the last removal back to where it was deleted from: `{from, restored_to, status: "restored"}`.
- `set-prop <note> <key> <value>` / `rm-prop <note> <key>` — one frontmatter key, the rest of the file byte-for-byte: `{key, note, revision, status: "saved"}`
- `task <note> <line> --done|--open` — flip one checkbox in place; a line that is not a task fails (exit 1): `{line, line_text, note, revision, status: "saved"}`

## Safety

- `--dry-run` on `rename` / `move` / `delete` prints the planned rewrites and
  moves and changes nothing.
- A conflict (exit 3) is not a failure to brute-force: the note changed
  underneath — re-read it, re-apply your change on the fresh content, retry.
- `delete` goes to the vault's `.trash/` (a name already in the trash gains a
  `~n` suffix); there is no delete-for-good command, by design.
- Frontmatter conventions: `conventions.md` in the `zephyr-vault` skill.
