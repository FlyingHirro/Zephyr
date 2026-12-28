---
name: zephyr-mcp
description: Wire an MCP client to a Zephyr vault through zephyr-cli mcp — JSON-RPC 2.0 over stdio, 25 tools, config snippets, tool conventions, and the conflict/isError behaviour. Use when connecting Claude Code, Verna or any MCP client to a Zephyr vault.
---

# Zephyr vault — MCP wiring

`zephyr-cli mcp` serves the vault as **25 MCP tools** over stdio: hand-rolled
JSON-RPC 2.0, one message per line, zero dependencies. The protocol owns
stdin — a client (or a probe with real pipes) drives it; never feed it from a
shell heredoc mixed with other commands. The same tools as the CLI, same
shapes: reads in `zephyr-vault`, writes in `zephyr-vault-writing`.

## Commands

- `mcp` — `zephyr-cli mcp [--vault <dir>]`; the vault may go before or after
  the command, like every other command. `zephyr-cli mcp --help` for the
  short version.

## Config

```json
{"mcpServers": {"zephyr": {"command": "zephyr-cli", "args": ["mcp", "--vault", "/path/to/vault"]}}}
```

`ZEPHYR_VAULT` works instead of the flag. The `initialize` response carries
an `instructions` field — the server's own one-paragraph manual.

## Conventions

- The roster is the protocol's, not this file's: ask `tools/list`. 25 tools,
  named after their command — one rename: `list` is served as `notes`.
- Arguments come from each tool's `inputSchema` — `note`, `text`, `query`,
  `line`, `new`, `folder`, `key`, `value`, `done`, `tag`, `limit`. `task`
  takes `done: true|false`, not the CLI's `--done|--open` flags.
- A write whose note changed on disk answers `isError: true` with
  `status "conflict"` in the text — re-read and retry, like the CLI's exit 3.
- Notifications (no `id`) get no response; `ping` answers `{}`.
- Note resolution is the app's: name, vault path or full path inside the
  vault; a vault path wins over a name.
