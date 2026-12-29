//! `zephyr-cli mcp`: the vault as MCP tools over stdio (0.2.6 idea 1).
//!
//! A hand-rolled JSON-RPC 2.0 server — `initialize`, `tools/list`, `tools/call`,
//! `ping` — one message per line, no dependencies: the axe rule stands, and the
//! protocol surface an agent needs is small. The tools mirror the CLI's commands
//! and call the library directly (no shelling out, no second JSON layer), with
//! the CLI's own resolution rules, safety and output shapes: `add` refuses to
//! overwrite, paths stay inside the vault, results stay capped, and a write
//! against a note that changed on disk comes back as a conflict (D28: the tool
//! set carries writes from day one, guarded by the conflict rule and the trash).
//!
//! The protocol owns stdin: tool text arrives in the call's arguments, never on
//! the pipe, so a stray write can never be mistaken for protocol input.

use crate::cli;
use serde_json::{json, Value};
use std::io::{BufRead, Write};

/// The protocol version this server speaks, and the one it answers with when a
/// client asked for a version it did not name.
const PROTOCOL: &str = "2024-11-05";

const USAGE_MCP: &str = "\
zephyr-cli mcp — serve a Zephyr vault as MCP tools over stdio.

Usage: zephyr-cli mcp [--vault <dir>]

Speaks JSON-RPC 2.0, one message per line (MCP protocol 2024-11-05):
initialize, tools/list, tools/call, ping. The tools are the CLI's commands —
reads (notes, search, get, tasks, tags, backlinks, stats, props, links,
unresolved, orphans, outline, folder) and writes (add, append, prepend,
insert, edit, rename, move, delete, restore, set-prop, rm-prop, task).
Tool text arrives in the call's arguments; a write against a note that changed
on disk comes back as an error result with status \"conflict\".";

/// `zephyr-cli mcp`: resolve the vault once, then serve until the client goes.
pub fn run_main(args: Vec<String>, env_vault: Option<String>) -> i32 {
    let mut vault: Option<String> = None;
    let mut it = args.iter().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                println!("{USAGE_MCP}");
                return 0;
            }
            "--vault" => match it.next() {
                Some(dir) => vault = Some(dir.clone()),
                None => {
                    eprintln!("{}", json!({ "error": "--vault needs a directory" }));
                    return 2;
                }
            },
            other => {
                if let Some(dir) = other.strip_prefix("--vault=") {
                    vault = Some(dir.to_string());
                } else {
                    eprintln!("{}", json!({ "error": format!("Unknown option {other:?}") }));
                    return 2;
                }
            }
        }
    }
    let (root, _real) = match cli::open_vault_dir(vault, env_vault) {
        Ok(resolved) => resolved,
        Err(err) => {
            eprintln!("{}", json!({ "error": err.message }));
            return err.code;
        }
    };
    let dir = root.to_string_lossy().to_string();
    let mut stdin = std::io::stdin().lock();
    let mut out = std::io::stdout().lock();
    if let Err(e) = serve(&dir, &mut stdin, &mut out) {
        eprintln!("{}", json!({ "error": format!("mcp: {e}") }));
        return 1;
    }
    0
}

/// The request loop: one JSON message per line in, one response per line out.
/// A notification (no `id`) gets no reply; the loop ends at EOF.
pub fn serve(vault: &str, stdin: &mut dyn BufRead, out: &mut dyn Write) -> std::io::Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        if stdin.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if line.trim().is_empty() {
            continue;
        }
        let Some(response) = handle(line.trim(), vault) else { continue };
        out.write_all(response.to_string().as_bytes())?;
        out.write_all(b"\n")?;
        out.flush()?;
    }
}

/// One message in, its response out — None for a notification.
fn handle(line: &str, vault: &str) -> Option<Value> {
    let msg: Value = match serde_json::from_str(line) {
        Ok(msg) => msg,
        Err(e) => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32700, "message": format!("Parse error: {e}") }
            }))
        }
    };
    let obj = match msg.as_object() {
        Some(obj) => obj,
        None => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32600, "message": "Invalid Request" }
            }))
        }
    };
    // A notification (no id) is answered with nothing, per the protocol.
    let id = obj.get("id")?;
    let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
    match method {
        "initialize" => {
            let params = obj.get("params");
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": params.and_then(|p| p.get("protocolVersion")).and_then(Value::as_str).unwrap_or(PROTOCOL),
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "zephyr-cli", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": "A Zephyr vault as tools. A note is named by its name (Alpha), a vault path (Projects/Alpha) or a full path inside the vault. Writes refuse a note that changed on disk: the result then carries status \"conflict\". The full agent manual ships in the repo: the skills/ pack (zephyr-vault, zephyr-vault-writing, zephyr-mcp)."
                }
            }))
        }
        "tools/list" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tools() } })),
        "ping" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
        "tools/call" => Some(call(id.clone(), obj.get("params").cloned().unwrap_or(Value::Null), vault)),
        m if m.starts_with("notifications/") => None,
        other => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {other}") }
        })),
    }
}

/// tools/call: build the CLI's arguments, run the command, shape the result.
fn call(id: Value, params: Value, vault: &str) -> Value {
    let name = match params.get("name").and_then(Value::as_str) {
        Some(name) => name.to_string(),
        None => return error(id, -32602, "Missing tool name"),
    };
    if !tools().iter().any(|t| t["name"] == name) {
        return error(id, -32602, format!("Unknown tool {name:?}"));
    }
    let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
    if !arguments.is_object() {
        return error(id, -32602, "\"arguments\" must be an object");
    }
    let argv = match call_tool(&name, &arguments) {
        Ok(argv) => argv,
        Err(message) => return tool_result(id, message, true),
    };
    // The protocol owns stdin: no op may read from the pipe.
    let mut silent = std::io::empty();
    match cli::run(&argv, Some(vault.to_string()), &mut silent) {
        Ok((value, _)) => tool_result(id, value.to_string(), false),
        Err(err) => {
            // The CLI's error shape, plus the exit code so an agent loop can
            // tell a conflict (3) from a failure (1).
            let mut text = json!({ "error": err.message, "exit": err.code });
            if let Some(status) = &err.status {
                text["status"] = json!(status);
            }
            tool_result(id, text.to_string(), true)
        }
    }
}

fn error(id: Value, code: i32, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn tool_result(id: Value, text: String, is_error: bool) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "content": [{ "type": "text", "text": text }],
            "isError": is_error,
        }
    })
}

/// The tool's arguments become the CLI's arguments. Text is required in the
/// call — the protocol owns stdin — and the vault rides in the call, not the
/// arguments, so argv stays exactly what a human would type.
fn call_tool(name: &str, args: &Value) -> Result<Vec<String>, String> {
    let text = |key: &str| -> Result<String, String> {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| format!("Missing or non-string argument {key:?}"))
    };
    let number = |key: &str| -> Result<usize, String> {
        args.get(key)
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| format!("Argument {key:?} must be a number"))
    };
    let mut argv = match name {
        "notes" => vec!["list".to_string()],
        "search" => vec!["search".to_string(), text("query")?],
        "get" => vec!["get".to_string(), text("note")?],
        "add" => vec!["add".to_string(), text("note")?, text("text")?],
        "append" => vec!["append".to_string(), text("note")?, text("text")?],
        "prepend" => vec!["prepend".to_string(), text("note")?, text("text")?],
        "insert" => vec!["insert".to_string(), text("note")?, number("line")?.to_string(), text("text")?],
        "edit" => vec!["edit".to_string(), text("note")?, text("text")?],
        "rename" => vec!["rename".to_string(), text("note")?, text("new")?],
        "move" => vec!["move".to_string(), text("note")?, text("folder")?],
        "delete" => vec!["delete".to_string(), text("note")?],
        "restore" => vec!["restore".to_string(), text("note")?],
        "props" => vec!["props".to_string(), text("note")?],
        "set-prop" => vec!["set-prop".to_string(), text("note")?, text("key")?, text("value")?],
        "rm-prop" => vec!["rm-prop".to_string(), text("note")?, text("key")?],
        "task" => {
            let done = args
                .get("done")
                .and_then(Value::as_bool)
                .ok_or_else(|| "Argument \"done\" must be true or false".to_string())?;
            vec![
                "task".to_string(),
                text("note")?,
                number("line")?.to_string(),
                if done { "--done".to_string() } else { "--open".to_string() },
            ]
        }
        "links" => vec!["links".to_string(), text("note")?],
        "unresolved" => vec!["unresolved".to_string()],
        "orphans" => vec!["orphans".to_string()],
        "outline" => vec!["outline".to_string(), text("note")?],
        "folder" => vec!["folder".to_string(), text("folder")?],
        "stats" => vec!["stats".to_string()],
        "tags" => match args.get("tag").and_then(Value::as_str) {
            Some(tag) => vec!["tags".to_string(), tag.to_string()],
            None => vec!["tags".to_string()],
        },
        "tasks" => vec!["tasks".to_string()],
        "backlinks" => vec!["backlinks".to_string(), text("note")?],
        _ => return Err(format!("Unknown tool {name:?}")),
    };
    if let Some(v) = args.get("limit") {
        match v.as_u64().and_then(|n| usize::try_from(n).ok()) {
            Some(n) if n >= 1 => {
                argv.push("--limit".to_string());
                argv.push(n.to_string());
            }
            _ => return Err("Argument \"limit\" must be a number of at least 1".to_string()),
        }
    }
    Ok(argv)
}

/// The tool set: the CLI's commands, one tool each, with the argument shapes
/// `call_tool` accepts. Reads and writes from day one (D28): the guards — the
/// conflict rule, the trash, the caps — travel with them.
pub fn tools() -> Vec<Value> {
    let note = json!({ "type": "string", "description": "A note: its name (Alpha), a vault path (Projects/Alpha) or a full path inside the vault." });
    let text = json!({ "type": "string", "description": "The text to write." });
    let limit = json!({ "type": "integer", "description": "Cap the results (default 500; search 60)." });
    let line = json!({ "type": "integer", "description": "The 1-based line number, from `tasks` or `outline`." });
    vec![
        json!({ "name": "notes", "description": "Every note in the vault: path, name, words, tags, links, headings.", "inputSchema": { "type": "object", "properties": { "limit": limit }, "required": [] } }),
        json!({ "name": "search", "description": "Full-text search, best matches first. A note matches when it holds every word; case and accents are ignored, and \"quoted words\" stay together.", "inputSchema": { "type": "object", "properties": { "query": { "type": "string" }, "limit": limit }, "required": ["query"] } }),
        json!({ "name": "get", "description": "One note's content, metadata and backlinks.", "inputSchema": { "type": "object", "properties": { "note": note }, "required": ["note"] } }),
        json!({ "name": "add", "description": "Create a note. Refuses to overwrite: an existing note comes back as an error, never clobbered.", "inputSchema": { "type": "object", "properties": { "note": note, "text": text }, "required": ["note", "text"] } }),
        json!({ "name": "append", "description": "Add text at the end of a note. Refuses when the note changed on disk (status \"conflict\").", "inputSchema": { "type": "object", "properties": { "note": note, "text": text }, "required": ["note", "text"] } }),
        json!({ "name": "prepend", "description": "Add text on top of a note's body, under its frontmatter.", "inputSchema": { "type": "object", "properties": { "note": note, "text": text }, "required": ["note", "text"] } }),
        json!({ "name": "insert", "description": "Add text as a line at a position; line numbers come from `outline`.", "inputSchema": { "type": "object", "properties": { "note": note, "line": line, "text": text }, "required": ["note", "line", "text"] } }),
        json!({ "name": "edit", "description": "Replace a note's content. Refuses when the note changed on disk (status \"conflict\").", "inputSchema": { "type": "object", "properties": { "note": note, "text": text }, "required": ["note", "text"] } }),
        json!({ "name": "rename", "description": "Rename a note in place; links that would stop reaching it are rewritten to the new name.", "inputSchema": { "type": "object", "properties": { "note": note, "new": { "type": "string", "description": "The new file name (with or without .md)." } }, "required": ["note", "new"] } }),
        json!({ "name": "move", "description": "Move a note to another folder (created when missing); links and images that would break are rewritten.", "inputSchema": { "type": "object", "properties": { "note": note, "folder": { "type": "string", "description": "The vault-relative folder, \"\" for the vault root." } }, "required": ["note", "folder"] } }),
        json!({ "name": "delete", "description": "Move a note to the vault's trash — never outright; `restore` brings it back.", "inputSchema": { "type": "object", "properties": { "note": note }, "required": ["note"] } }),
        json!({ "name": "restore", "description": "Bring a trashed note back to where it was deleted from.", "inputSchema": { "type": "object", "properties": { "note": note }, "required": ["note"] } }),
        json!({ "name": "props", "description": "One note's frontmatter as JSON.", "inputSchema": { "type": "object", "properties": { "note": note }, "required": ["note"] } }),
        json!({ "name": "set-prop", "description": "Write one frontmatter key; the rest of the note stays byte-for-byte.", "inputSchema": { "type": "object", "properties": { "note": note, "key": { "type": "string" }, "value": { "type": "string" } }, "required": ["note", "key", "value"] } }),
        json!({ "name": "rm-prop", "description": "Remove one frontmatter key.", "inputSchema": { "type": "object", "properties": { "note": note, "key": { "type": "string" } }, "required": ["note", "key"] } }),
        json!({ "name": "task", "description": "Flip one checkbox in place. Line numbers come from `tasks`.", "inputSchema": { "type": "object", "properties": { "note": note, "line": line, "done": { "type": "boolean", "description": "true ticks it, false unticks it." } }, "required": ["note", "line", "done"] } }),
        json!({ "name": "links", "description": "A note's outgoing links, resolved and unresolved marked.", "inputSchema": { "type": "object", "properties": { "note": note }, "required": ["note"] } }),
        json!({ "name": "unresolved", "description": "Every link name in the vault that reaches no note, and the notes asking for it.", "inputSchema": { "type": "object", "properties": {}, "required": [] } }),
        json!({ "name": "orphans", "description": "Notes with no links in or out.", "inputSchema": { "type": "object", "properties": {}, "required": [] } }),
        json!({ "name": "outline", "description": "A note's headings with line numbers and levels.", "inputSchema": { "type": "object", "properties": { "note": note }, "required": ["note"] } }),
        json!({ "name": "folder", "description": "A folder's notes with their frontmatter keys — the database view's rows, headless.", "inputSchema": { "type": "object", "properties": { "folder": { "type": "string" }, "limit": limit }, "required": ["folder"] } }),
        json!({ "name": "stats", "description": "Vault totals: notes, words, links, tags, tasks.", "inputSchema": { "type": "object", "properties": {}, "required": [] } }),
        json!({ "name": "tags", "description": "Tag counts, or the notes carrying one tag.", "inputSchema": { "type": "object", "properties": { "tag": { "type": "string" }, "limit": limit }, "required": [] } }),
        json!({ "name": "tasks", "description": "Every task in the vault, with file and line.", "inputSchema": { "type": "object", "properties": { "limit": limit }, "required": [] } }),
        json!({ "name": "backlinks", "description": "Notes that link to a note.", "inputSchema": { "type": "object", "properties": { "note": note }, "required": ["note"] } }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handle_answers_the_protocol() {
        let init =
            handle(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#, ".")
                .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(init["result"]["serverInfo"]["name"], "zephyr-cli");
        assert!(init["result"]["capabilities"]["tools"].is_object());
        // A notification gets no reply.
        assert!(handle(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#, ".").is_none());
        // An unknown method is an error, an unparseable line a parse error.
        let unknown = handle(r#"{"jsonrpc":"2.0","id":2,"method":"bogus"}"#, ".").unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
        let bad = handle("not json", ".").unwrap();
        assert_eq!(bad["error"]["code"], -32700);
        // The tool set is the CLI's commands: 25, each named with an object schema.
        let list = handle(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#, ".").unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 25);
        assert!(tools.iter().all(|t| t["name"].is_string() && t["inputSchema"]["type"] == "object"));
        assert!(tools.iter().any(|t| t["name"] == "add" && t["inputSchema"]["required"][1] == "text"));
    }

    #[test]
    fn tool_arguments_become_cli_arguments() {
        let args = json!({ "note": "Alpha", "line": 3, "done": true });
        assert_eq!(call_tool("task", &args).unwrap(), vec!["task", "Alpha", "3", "--done"]);
        let args = json!({ "note": "Alpha", "text": "x" });
        assert_eq!(call_tool("append", &args).unwrap(), vec!["append", "Alpha", "x"]);
        // Missing or wrong arguments are a message, not a panic.
        assert!(call_tool("get", &json!({})).is_err());
        assert!(call_tool("insert", &json!({ "note": "A", "line": "x", "text": "t" })).is_err());
        assert!(call_tool("task", &json!({ "note": "A", "line": 1, "done": "yes" })).is_err());
        assert!(call_tool("bogus", &json!({})).is_err());
        // The limit rides along when given.
        assert_eq!(call_tool("notes", &json!({ "limit": 10 })).unwrap(), vec!["list", "--limit", "10"]);
        assert!(call_tool("notes", &json!({ "limit": 0 })).is_err());
    }
}
