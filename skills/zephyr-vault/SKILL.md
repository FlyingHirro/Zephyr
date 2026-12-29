---
name: zephyr-vault
description: Read and query a Zephyr vault headlessly with zephyr-cli — search, get, tasks, tags, stats, backlinks, props, and the link/outline/folder queries that need the app's own rules (prose-only extraction, wiki-link resolution, YAML frontmatter). Use when you need to see or ask something about a Zephyr vault from a shell, script or agent loop.
---

# Zephyr vault — look and ask

`zephyr-cli` drives a Zephyr vault headlessly: the same index, search, link and
task engine as the app, JSON out, never touching a file outside the vault.
This skill is the reading half. Changes: `zephyr-vault-writing`. MCP wiring:
`zephyr-mcp`. `zephyr-cli --help` stays the exhaustive list.

## Ground rules

- The vault comes from `--vault <dir>` or `ZEPHYR_VAULT`, before or after the
  command; neither means exit 2.
- A note is named by its **name** (`Alpha`), a **vault path**
  (`Projects/Alpha`) or a **full path inside the vault**; a vault path wins
  over a name.
- Feed `rel` values (vault-relative, forward slashes) into later commands;
  `path` is the absolute form for scripts.
- JSON out: pipe through `jq`, don't eyeball-parse. Indented on a terminal,
  one line when piped (`--pretty` / `--compact`).
- Caps: list-shaped results cap at 500, `search` at 60; `--limit <n>` raises.
  A truncation notice goes to stderr — stdout stays pure JSON.
- Exit codes: 0 ok · 1 failed · 2 bad usage · 3 conflict (see the writing
  skill). Errors are JSON on stderr.
- **Never point the CLI at a real vault for a probe**: copy it to a throwaway
  dir first (Zephyr's own rule).

## Commands

- `list` — every note: `{headings[], links[], mtime_ms, name, path, rel, size, tags[], words}`
- `search <query>` — full text, best matches first. Every word must be in the note (its name counts), case and accents are ignored, `'"two words"'` stay together: `[{matches: [{line, text}], name, path, rel, score}]`
- `get <note>` — the `list` fields plus `{backlinks: [rel...], content: "raw markdown"}`
- `tasks [--open|--done]` — every task line: `[{done, indent, line, path, rel, text}]` (the lines feed `task`)
- `tags` — `[{count, tag}]`; `tags <tag>` — `{notes: [list entries], tag}` (nested tags such as `work/deep` included)
- `backlinks <note>` — `{backlinks: [{path, rel}], note}`
- `stats` — `{bytes, done_tasks, edges, notes, rebuild_ms, tags, tasks, unresolved, words}`
- `props <note>` — `{note, props: {...}, yaml}` — the frontmatter as JSON; empty when the note has none
- `links <note>` — `{links: [{resolved, target, to?}], note}` — `to` (the resolved rel) appears only when resolved
- `unresolved` — `{total, unresolved: [{count, from: [rel...], name}]}` — every link name that reaches no note, and who asks for it
- `orphans` — `{orphans: [{name, rel, words}], total}` — no links in or out
- `outline <note>` — `{note, outline: [{level, line, text}]}` — headings with line numbers, to aim later surgical edits
- `folder <path>` — `{folder, notes: [{name, props, rel, tags[], words, yaml}], total}` — a folder's notes × their frontmatter keys

## Why not grep

grep finds text; these commands answer questions **under the app's rules**,
and the answer comes from the same code the app runs, pinned by a shared
fixture (`link-resolution.json`), so CLI and app cannot disagree. grep
diverges three times over: it counts links and headings inside code fences
and frontmatter (the app reads prose only); it keeps `[[Beta|alias]]` whole
(the app targets `Beta`); and it cannot parse YAML frontmatter at all. For
one simple question on a small vault, grep is fine — the claim is about
correctness, not capability.

## Conventions

Deep version: [`conventions.md`](conventions.md). Short version: notes are
plain `.md`; links are `[[Name]]`, `[[Name|alias]]`, `[[Name#Heading]]`;
frontmatter is a YAML block between `---` fences; tasks are `- [ ]` /
`- [x]` lines; deletions go to the vault's `.trash/`, never outright.
