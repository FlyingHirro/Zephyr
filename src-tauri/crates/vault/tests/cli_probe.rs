//! Probes against the real `zephyr-cli` binary, on a throwaway vault: the
//! 0.2.6 done criteria a page probe cannot reach — the MCP server speaks real
//! JSON-RPC over real pipes, and the lifecycle works from the outside exactly
//! the way an agent's shell would drive it: rename rewrites the links two
//! notes carry, delete lands in the trash, restore brings the note back, and
//! `add` takes a full path inside the vault (B133). Never points at a real
//! vault (a rule of this repo, not just of this file).

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_zephyr-cli"))
}

struct Throwaway(std::path::PathBuf);

impl Drop for Throwaway {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

fn throwaway(tag: &str, files: &[(&str, &str)]) -> Throwaway {
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    let dir = std::env::temp_dir().join(format!("zephyr-probe-{tag}-{millis}-{}", std::process::id()));
    for (name, text) in files {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    Throwaway(dir)
}

/// One CLI run: (exit code, stdout JSON or null, stderr JSON or null).
fn run(v: &Throwaway, args: &[&str]) -> (i32, Option<Value>, Option<Value>) {
    let out = bin().args(args).arg("--vault").arg(v.0.to_string_lossy().as_ref()).output().expect("the binary runs");
    let stdout = serde_json::from_slice(&out.stdout).ok();
    let stderr = serde_json::from_slice(&out.stderr).ok();
    (out.status.code().unwrap_or(-1), stdout, stderr)
}

#[test]
fn the_lifecycle_probe_on_a_throwaway_vault() {
    // Idea 2's done criterion, against the real binary: rename a note two
    // others link to, both links still resolve; delete lands in the trash;
    // restore brings it back; `add` takes a full path inside the vault (B133).
    let v = throwaway(
        "lifecycle",
        &[
            ("Alpha.md", "# Alpha\nSee [[Beta]].\n"),
            ("Beta.md", "# Beta\n"),
            ("Projects/Gamma.md", "# Gamma\n[[Beta]]\n"),
        ],
    );
    // rename: both links follow.
    let (code, out, _) = run(&v, &["rename", "Beta", "Delta"]);
    assert_eq!(code, 0, "rename failed");
    assert_eq!(out.unwrap()["renamed_to"], "Delta.md");
    assert!(!v.0.join("Beta.md").exists());
    assert!(v.0.join("Delta.md").exists());
    let alpha = std::fs::read_to_string(v.0.join("Alpha.md")).unwrap();
    assert!(alpha.contains("[[Delta]]") && !alpha.contains("[[Beta]]"));
    let gamma = std::fs::read_to_string(v.0.join("Projects/Gamma.md")).unwrap();
    assert!(gamma.contains("[[Delta]]") && !gamma.contains("[[Beta]]"));
    // The rewritten links resolve: both notes are backlinks of Delta.
    let (code, out, _) = run(&v, &["backlinks", "Delta"]);
    assert_eq!(code, 0);
    assert_eq!(out.unwrap()["backlinks"].as_array().unwrap().len(), 2);
    // delete: to the trash, out of the index.
    let (code, out, _) = run(&v, &["delete", "Delta"]);
    assert_eq!(code, 0);
    assert_eq!(out.unwrap()["trash"], ".trash/Delta.md");
    assert!(v.0.join(".trash/Delta.md").exists());
    let (code, out, _) = run(&v, &["list"]);
    assert_eq!(code, 0);
    let listed = out.unwrap();
    let rels: Vec<&str> = listed.as_array().unwrap().iter().map(|n| n["rel"].as_str().unwrap()).collect();
    assert!(!rels.contains(&"Delta.md"));
    // restore: back where it was, the links still resolving.
    let (code, out, _) = run(&v, &["restore", "Delta"]);
    assert_eq!(code, 0);
    assert_eq!(out.unwrap()["restored_to"], "Delta.md");
    assert!(v.0.join("Delta.md").exists());
    let alpha = std::fs::read_to_string(v.0.join("Alpha.md")).unwrap();
    assert!(alpha.contains("[[Delta]]"));
    // B133: a full path inside the vault names that note.
    let full = v.0.join("Probed").join("Deep.md");
    let (code, out, _) = run(&v, &["add", &full.to_string_lossy(), "hello"]);
    assert_eq!(code, 0, "add with a full path failed");
    assert_eq!(out.unwrap()["rel"], "Probed/Deep.md");
    assert_eq!(std::fs::read_to_string(&full).unwrap(), "hello");
    // An absolute path outside the vault is refused, and nothing is written.
    let outside = std::env::temp_dir().join(format!("zephyr-probe-outside-{}.md", std::process::id()));
    let (code, _, err) = run(&v, &["add", &outside.to_string_lossy(), "x"]);
    assert_eq!(code, 1);
    assert!(err.unwrap()["error"].as_str().unwrap().contains("outside the vault"));
    assert!(!outside.exists());
    // A task line that is not a task fails, not silently "succeeds".
    let (code, _, err) = run(&v, &["task", "Alpha", "1", "--done"]);
    assert_eq!(code, 1);
    assert!(err.is_some());
}

#[test]
fn mcp_speaks_real_json_rpc_over_stdio() {
    // Idea 1's done criterion: a real binary, real pipes, real JSON-RPC —
    // initialize, tools/list, a read and a write (D28: writes from day one),
    // and the error paths.
    let v =
        throwaway("mcp", &[("Alpha.md", "---\ntags: [work]\n---\n# Alpha\nSee [[Beta]].\n"), ("Beta.md", "# Beta\n")]);
    let mut child = bin()
        .args(["mcp", "--vault", v.0.to_string_lossy().as_ref()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("the binary spawns");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    // initialize: the protocol version comes back, the server names itself.
    let resp = rpc(
        &mut stdin,
        &mut stdout,
        &json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": { "name": "probe", "version": "0" } }
        }),
    );
    assert_eq!(resp["result"]["protocolVersion"], "2024-11-05");
    assert_eq!(resp["result"]["serverInfo"]["name"], "zephyr-cli");
    assert!(resp["result"]["capabilities"]["tools"].is_object());
    // A notification gets no reply: send it, then ask the next question.
    notify(&mut stdin, &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    // tools/list: the CLI's commands, reads and writes.
    let resp = rpc(&mut stdin, &mut stdout, &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }));
    let tools = resp["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 25);
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    for expected in ["notes", "search", "get", "add", "append", "rename", "delete", "restore", "task", "folder"] {
        assert!(names.contains(&expected), "tool {expected} is missing");
    }
    // A read: stats.
    let resp = call(&mut stdin, &mut stdout, 3, "stats", json!({}));
    assert_eq!(resp["result"]["isError"], false);
    let stats: Value = serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(stats["notes"], 2);
    // A write from day one (D28): add, then read it back through the vault.
    let resp = call(&mut stdin, &mut stdout, 4, "add", json!({ "note": "Probed", "text": "hello via MCP" }));
    assert_eq!(resp["result"]["isError"], false);
    assert!(std::fs::read_to_string(v.0.join("Probed.md")).unwrap().contains("hello via MCP"));
    let resp = call(&mut stdin, &mut stdout, 5, "get", json!({ "note": "Probed" }));
    assert!(resp["result"]["content"][0]["text"].as_str().unwrap().contains("hello via MCP"));
    // An error path: a note that does not exist, with the exit code alongside.
    let resp = call(&mut stdin, &mut stdout, 6, "get", json!({ "note": "Ghost" }));
    assert_eq!(resp["result"]["isError"], true);
    let err: Value = serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(err["exit"], 1);
    // An unknown tool and an unknown method are JSON-RPC errors.
    let resp = rpc(
        &mut stdin,
        &mut stdout,
        &json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "bogus" } }),
    );
    assert_eq!(resp["error"]["code"], -32602);
    let resp = rpc(&mut stdin, &mut stdout, &json!({ "jsonrpc": "2.0", "id": 8, "method": "bogus/method" }));
    assert_eq!(resp["error"]["code"], -32601);
    // ping, then EOF: the child ends cleanly.
    let resp = rpc(&mut stdin, &mut stdout, &json!({ "jsonrpc": "2.0", "id": 9, "method": "ping" }));
    assert!(resp.get("result").is_some());
    drop(stdin);
    assert!(child.wait().unwrap().success());
}

#[test]
fn mcp_accepts_the_vault_before_the_command() {
    // Every other command takes `--vault <dir>` before it; `mcp` bypasses
    // run() (it owns stdio), so main() has to find the command the same way.
    let v = throwaway("mcp-order", &[("Alpha.md", "# Alpha\n")]);
    let mut child = bin()
        .args(["--vault", v.0.to_string_lossy().as_ref(), "mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the binary spawns");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let resp =
        rpc(&mut stdin, &mut stdout, &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }));
    assert_eq!(resp["result"]["protocolVersion"], "2024-11-05");
    drop(stdin);
    assert!(child.wait().unwrap().success());
}

#[test]
fn the_skill_pack_documents_every_command() {
    // The agent skills ship with the product (skills/, D29). Docs that drift
    // from the binary rot silently; this is the pin: every command the binary
    // answers is documented in the pack, and every command a skill lists
    // under "## Commands" exists (as a command or an MCP tool).
    let skills = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../skills");
    assert!(skills.is_dir(), "the skills pack ships with the repo");

    // The binary's own commands, from its help text: two-space-indented lines
    // whose first token is a lowercase word (options start with '-').
    let help = bin().arg("--help").output().expect("--help runs");
    assert!(help.status.success());
    let usage = String::from_utf8(help.stdout).unwrap();
    let mut commands: Vec<String> = Vec::new();
    for line in usage.lines() {
        let Some(rest) = line.strip_prefix("  ") else { continue };
        let token: String = rest.chars().take_while(|c| *c != ' ' && *c != '[').collect();
        if !token.is_empty() && !token.starts_with('-') && token.chars().all(|c| c.is_ascii_lowercase() || c == '-') {
            commands.push(token);
        }
    }
    assert!(commands.contains(&"list".to_string()));
    assert!(commands.contains(&"mcp".to_string()));

    // The pack: every markdown file in every skill dir.
    let mut pack = String::new();
    let mut listed: Vec<String> = Vec::new();
    let mut dirs: Vec<_> = std::fs::read_dir(&skills)
        .expect("the skills dir reads")
        .map(|e| e.expect("a skill dir entry").path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    for dir in dirs {
        for entry in std::fs::read_dir(&dir).expect("a skill dir reads") {
            let path = entry.expect("a skill file entry").path();
            if path.extension().map(|e| e == "md").unwrap_or(false) {
                let text = std::fs::read_to_string(&path).expect("a skill reads as utf-8");
                pack.push_str(&text);
                let mut in_commands = false;
                for line in text.lines() {
                    if line.starts_with("## ") {
                        in_commands = line == "## Commands";
                        continue;
                    }
                    if in_commands && line.starts_with("- `") {
                        let token: String =
                            line[3..].chars().take_while(|c| c.is_ascii_lowercase() || *c == '-').collect();
                        listed.push(token);
                    }
                }
            }
        }
    }

    for c in &commands {
        let documented = pack.contains(&format!("`{c}`")) || pack.contains(&format!("`{c} "));
        assert!(documented, "the skill pack documents no `{c}` — the binary and the docs drifted");
    }

    // The MCP roster, from the binary itself: listed names must be commands or tools.
    let v = throwaway("skills", &[("Alpha.md", "# Alpha\n")]);
    let mut child = bin()
        .args(["mcp", "--vault", v.0.to_string_lossy().as_ref()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("the binary spawns");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let resp = rpc(&mut stdin, &mut stdout, &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
    drop(stdin);
    let _ = child.wait();
    let mut tools: Vec<String> = Vec::new();
    if let Some(arr) = resp["result"]["tools"].as_array() {
        for t in arr {
            if let Some(n) = t["name"].as_str() {
                tools.push(n.to_string());
            }
        }
    }
    assert!(!listed.is_empty(), "the skills document commands under \"## Commands\"");
    for t in &listed {
        assert!(
            commands.contains(t) || tools.contains(t),
            "a skill lists `{t}` under \"## Commands\", but the binary knows no such command or tool"
        );
    }

    // The naming convention the zephyr-mcp skill claims: tools are named
    // after their command, with `list` served as `notes`, and `mcp` has no
    // tool. A rename or a new command fails here until the docs catch up.
    let mut expected: Vec<String> = commands.iter().filter(|c| *c != "mcp" && *c != "list").cloned().collect();
    expected.push("notes".to_string());
    expected.sort();
    let mut got = tools.clone();
    got.sort();
    assert_eq!(got, expected, "the tool roster drifted from the command names the skills describe");
}

fn rpc(stdin: &mut impl Write, stdout: &mut impl BufRead, msg: &Value) -> Value {
    writeln!(stdin, "{msg}").unwrap();
    stdin.flush().unwrap();
    let mut line = String::new();
    assert!(stdout.read_line(&mut line).unwrap() > 0, "the server answered");
    serde_json::from_str(line.trim()).expect("one JSON line out")
}

fn notify(stdin: &mut impl Write, msg: &Value) {
    writeln!(stdin, "{msg}").unwrap();
    stdin.flush().unwrap();
}

fn call(stdin: &mut impl Write, stdout: &mut impl BufRead, id: i64, name: &str, arguments: Value) -> Value {
    rpc(
        stdin,
        stdout,
        &json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": arguments } }),
    )
}
