// Headless mode: the vault commands without a window, printing JSON, so
// scripts and agents can drive a vault. Built as the `zephyr-cli` binary
// (src/bin/zephyr-cli.rs); it reuses the same index, search and link
// resolution as the app, and like the app it never touches a file outside
// the vault. 0.2.6 added the lifecycle (append, prepend, insert, edit,
// rename, move, delete, restore), the frontmatter keys (set-prop, rm-prop),
// the task flip, the headless queries (props, links, unresolved, orphans,
// outline, folder), result caps, `--dry-run`, and the conflict exit code (3).

use crate::*;
use crate::{mcp, ops};
use serde_json::{json, Value};
use std::io::{IsTerminal, Read};

pub const USAGE: &str = "\
zephyr-cli — use a Zephyr vault without opening the app. Prints JSON.

Usage: zephyr-cli <command> [arguments] [--vault <dir>] [--pretty|--compact]

Reading:
  list                    every note: path, name, words, tags, links, headings
  search <query>          notes holding every word, best matches first; case
                          and accents are ignored, \"quoted words\" stay together
  get <note>              one note's content plus metadata and backlinks
  tasks [--open|--done]   every `- [ ]` task in the vault
  tags [<tag>]            tag counts, or the notes carrying <tag> (nested tags
                          such as <tag>/sub included)
  backlinks <note>        notes that link to <note>
  stats                   vault totals
  props <note>            the note's frontmatter as JSON
  links <note>            outgoing links, resolved and unresolved marked
  unresolved              every link name in the vault that reaches no note
  orphans                 notes with no links in or out
  outline <note>          headings with line numbers and levels
  folder <path>           a folder's notes with their frontmatter keys

Writing:
  add <note> [text...]    create a note; the text comes from the arguments, or
                          from stdin when there are none. Refuses to overwrite.
  append <note> [text...] add text at the end of a note
  prepend <note> [text...] add text on top of the body, under the frontmatter
  insert <note> <line> [text...]
                          add text as a whole line at <line> (1-based)
  edit <note> [text...]   replace the note's content
  rename <note> <new>     rename in place; links that would stop reaching it
                          are rewritten to the new name
  move <note> <folder>    move to <folder> (created when missing); links and
                          images that would break are rewritten
  delete <note>           move to the vault's trash, never outright
  restore <note>          bring a trashed note back to where it was
  set-prop <note> <key> <value>
                          write one frontmatter key; the rest stays as it was
  rm-prop <note> <key>    remove one frontmatter key
  task <note> <line> --done|--open
                          flip one checkbox in place

Agent mode:
  mcp                     serve the vault as MCP tools over stdio
                          (JSON-RPC 2.0; see `zephyr-cli mcp --help`)

<note> is a name (Alpha), a vault path (Projects/Alpha) or a full path inside
the vault. Text comes from the arguments, or from stdin when there are none.

Options:
  --vault <dir>   the vault folder (default: $ZEPHYR_VAULT)
  --limit <n>     cap list-shaped results (default 500, search 60)
  --dry-run       rename/move/delete: print the plan, change nothing
  --pretty        indented JSON (the default on a terminal)
  --compact       one-line JSON (the default when piped)
  -h, --help      this text

Exit codes: 0 ok · 1 the command failed · 2 bad usage · 3 the note changed on
disk since the command read it (a conflict; nothing was written). Errors are
printed to stderr as {\"error\": \"...\"}; a conflict adds {\"status\":
\"conflict\"}.
";

/// A failed command: the message, the process exit code, and — for a conflict —
/// the status an agent loop can branch on (0.2.6 idea 6).
#[derive(Debug, PartialEq)]
pub struct CliError {
    pub code: i32,
    pub message: String,
    /// Set only for a conflict: `"conflict"`.
    pub status: Option<String>,
}

pub fn usage(message: impl Into<String>) -> CliError {
    CliError { code: 2, message: message.into(), status: None }
}

pub fn failed(message: impl Into<String>) -> CliError {
    CliError { code: 1, message: message.into(), status: None }
}

/// The note changed on disk since this command read it: nothing was written.
pub fn conflicted(message: impl Into<String>) -> CliError {
    CliError { code: ops::CONFLICT_EXIT, message: message.into(), status: Some("conflict".to_string()) }
}

/// Parsed command line: the command word, its positional arguments and flags.
struct Args {
    command: String,
    rest: Vec<String>,
    vault: Option<String>,
    pretty: Option<bool>,
    open: bool,
    done: bool,
    limit: Option<usize>,
    dry: bool,
}

fn parse(args: &[String]) -> Result<Option<Args>, CliError> {
    let mut parsed = Args {
        command: String::new(),
        rest: Vec::new(),
        vault: None,
        pretty: None,
        open: false,
        done: false,
        limit: None,
        dry: false,
    };
    let mut it = args.iter();
    let mut only_positional = false;
    while let Some(arg) = it.next() {
        if only_positional || !arg.starts_with("--") && arg != "-h" {
            if parsed.command.is_empty() {
                parsed.command = arg.clone();
            } else {
                parsed.rest.push(arg.clone());
            }
            continue;
        }
        match arg.as_str() {
            "--" => only_positional = true,
            "-h" | "--help" => return Ok(None),
            "--vault" => parsed.vault = Some(it.next().ok_or_else(|| usage("--vault needs a folder"))?.clone()),
            "--pretty" => parsed.pretty = Some(true),
            "--compact" => parsed.pretty = Some(false),
            "--open" => parsed.open = true,
            "--done" => parsed.done = true,
            "--dry-run" => parsed.dry = true,
            "--limit" => {
                let value = it.next().ok_or_else(|| usage("--limit needs a number"))?;
                parsed.limit = Some(parse_limit(value)?);
            }
            other => {
                if let Some(dir) = other.strip_prefix("--vault=") {
                    parsed.vault = Some(dir.to_string());
                } else if let Some(value) = other.strip_prefix("--limit=") {
                    parsed.limit = Some(parse_limit(value)?);
                } else {
                    return Err(usage(format!("Unknown option {other}")));
                }
            }
        }
    }
    if parsed.command.is_empty() {
        return Ok(None);
    }
    Ok(Some(parsed))
}

fn parse_limit(value: &str) -> Result<usize, CliError> {
    match value.parse::<usize>() {
        Ok(n) if n >= 1 => Ok(n),
        _ => Err(usage(format!("--limit needs a number of at least 1, got {value:?}"))),
    }
}

pub fn open_vault_dir(flag: Option<String>, env: Option<String>) -> Result<(PathBuf, PathBuf), CliError> {
    let dir = flag
        .or(env)
        .filter(|d| !d.trim().is_empty())
        .ok_or_else(|| usage("No vault: pass --vault <dir> or set ZEPHYR_VAULT"))?;
    // Absolute, so every reported path works from any working directory;
    // not canonical, which on Windows would turn C:\ into \\?\C:\.
    let root = std::path::absolute(&dir).map_err(|e| failed(format!("{dir}: {e}")))?;
    if !root.is_dir() {
        return Err(failed(format!("Not a directory: {dir}")));
    }
    let real = root.canonicalize().map_err(|e| failed(format!("{dir}: {e}")))?;
    Ok((root, real))
}

/// The vault-relative path with forward slashes, the form agents should pass back.
pub fn rel(root: &Path, path: &str) -> String {
    Path::new(path)
        .strip_prefix(root)
        .map(|r| r.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.to_string())
}

fn note_json(root: &Path, f: &NoteMeta) -> Value {
    json!({
        "path": f.path,
        "rel": rel(root, &f.path),
        "name": f.name.trim_end_matches(".md"),
        "words": f.words,
        "size": f.size,
        "mtime_ms": f.mtime_ms,
        "tags": f.tags,
        "links": f.links,
        "headings": f.headings,
    })
}

/// The CLI's picker for an ambiguous bare name is the error message: it names every
/// candidate as a vault path, so the next command can be exact.
fn find_note(index: &VaultIndex, root: &Path, ident: &str) -> Result<String, CliError> {
    let candidates = note_candidates(index, root, ident);
    match candidates.as_slice() {
        [] => Err(failed(format!("No note matches {ident:?}"))),
        [one] => Ok(one.clone()),
        many => Err(failed(format!(
            "{ident:?} could be {} notes: {}. Name one by its vault path.",
            many.len(),
            many.iter().map(|p| rel(root, p)).collect::<Vec<_>>().join(", ")
        ))),
    }
}

fn one_arg<'a>(rest: &'a [String], what: &str) -> Result<&'a str, CliError> {
    match rest {
        [one] => Ok(one),
        [] => Err(usage(format!("Missing {what}"))),
        _ => Err(usage(format!("Expected one {what}, got {}", rest.len()))),
    }
}

/// The op's text: the arguments joined with spaces, or stdin when there are
/// none (as `add` does).
fn text_arg(words: &[String], stdin: &mut dyn Read) -> Result<String, CliError> {
    if words.is_empty() {
        let mut text = String::new();
        stdin.read_to_string(&mut text).map_err(|e| failed(format!("stdin: {e}")))?;
        Ok(text)
    } else {
        Ok(words.join(" "))
    }
}

/// What every write op prints so an agent can chain: the note's new rel, size
/// and revision (0.2.6 idea 2).
fn written(root: &Path, path: &str, content: &str, revision: String) -> Value {
    json!({
        "note": rel(root, path),
        "path": path,
        "status": "saved",
        "bytes": content.len(),
        "words": content.split_whitespace().count(),
        "revision": revision,
    })
}

/// A cap bit: stdout stays the pure JSON the command promises, and the notice
/// goes to stderr, where a script sees it without breaking a parse.
fn notice(command: &str, total: usize, kept: usize) {
    eprintln!("{}", json!({ "notice": format!("{command} capped at {kept} of {total}; pass --limit for more") }));
}

/// The identifier is written as an absolute path: a leading `/`, or a Windows
/// drive (`C:/`). After the backslash fold above, a verbatim prefix (`\\?\`)
/// arrives as `//?\`, caught by the leading slash.
fn is_absolute_form(ident: &str) -> bool {
    ident.starts_with('/')
        || (ident.len() >= 2 && ident.as_bytes()[1] == b':' && ident.as_bytes()[0].is_ascii_alphabetic())
}

/// Strip the vault's own prefix from an absolute path, at a component boundary
/// (B133): separators compared as `/`, case as written — an agent passes the
/// paths `list` prints.
fn strip_vault_prefix<'a>(ident: &'a str, root: &Path, real: &Path) -> Option<&'a str> {
    for base in [root, real] {
        let base = base.to_string_lossy().replace('\\', "/");
        let base = base.trim_end_matches('/');
        if let Some(rest) = ident.strip_prefix(base) {
            if rest.is_empty() || rest.starts_with('/') {
                return Some(rest.trim_start_matches('/'));
            }
        }
    }
    None
}

/// Where `add` should create a note named `ident`: inside the vault, `.md`
/// unless the name already says so, with folders allowed (`Projects/Alpha`).
/// A full path inside the vault names that note (B133): the vault's own prefix
/// is stripped instead of turning the path into a copy of itself under the
/// vault; any other absolute path is refused.
fn new_note_path(root: &Path, real: &Path, ident: &str) -> Result<PathBuf, CliError> {
    let ident = ident.trim().replace('\\', "/");
    let ident = if is_absolute_form(&ident) {
        match strip_vault_prefix(&ident, root, real) {
            Some(stripped) => stripped.to_string(),
            None => {
                return Err(failed(format!(
                    "{ident} is outside the vault ({}); name the note by its vault path",
                    root.display()
                )))
            }
        }
    } else {
        ident
    };
    let ident = ident.trim_matches('/');
    if ident.is_empty() {
        return Err(usage("The note name is empty"));
    }
    // Checked before ".md" is added, or ".." would pass as the file "...md".
    if ident.split('/').any(|seg| seg.trim().is_empty() || seg.trim_matches('.').is_empty()) {
        return Err(failed(format!("Not a usable note name: {ident}")));
    }
    let file = if ident.to_lowercase().ends_with(".md") { ident.to_string() } else { format!("{ident}.md") };
    let path = root.join(&file);
    inside_vault(real, &path).map_err(failed)?;
    Ok(path)
}

/// Runs one command and returns its JSON result. `stdin` is read only by the
/// text ops (`add`, `append`, `prepend`, `insert`, `edit`) when no text is
/// given on the command line.
pub fn run(
    args: &[String],
    env_vault: Option<String>,
    stdin: &mut dyn Read,
) -> Result<(Value, Option<bool>), CliError> {
    let Some(a) = parse(args)? else {
        return Ok((Value::String(USAGE.to_string()), None));
    };
    let (root, real) = open_vault_dir(a.vault.clone(), env_vault)?;
    // The cap for this command: search keeps its own default, the rest share one.
    let limit = a.limit.unwrap_or(if a.command == "search" { MAX_SEARCH_FILES } else { ops::DEFAULT_LIMIT });
    let value = match a.command.as_str() {
        "list" => {
            let index = build_index(&root);
            let total = index.files.len();
            let items: Vec<Value> = index.files.iter().take(limit).map(|f| note_json(&root, f)).collect();
            if total > items.len() {
                notice("list", total, items.len());
            }
            Value::Array(items)
        }
        "search" => {
            if a.rest.is_empty() {
                return Err(usage("Missing search query"));
            }
            let hits = search_in_with_limit(&root, &a.rest.join(" "), limit).map_err(failed)?;
            let hits: Vec<Value> = hits
                .iter()
                .map(|h| json!({ "path": h.file, "rel": rel(&root, &h.file), "name": h.name.trim_end_matches(".md"), "score": h.score, "matches": h.matches }))
                .collect();
            Value::Array(hits)
        }
        "get" => {
            let ident = one_arg(&a.rest, "note")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let meta = index.files.iter().find(|f| f.path == path).expect("resolved note is indexed");
            let content = fs::read_to_string(&path).map_err(|e| failed(format!("{path}: {e}")))?;
            let mut out = note_json(&root, meta);
            let backlinks: Vec<String> = index
                .backlinks
                .get(path.as_str())
                .map(|b| b.iter().map(|p| rel(&root, p)).collect())
                .unwrap_or_default();
            out["backlinks"] = json!(backlinks);
            out["content"] = json!(content);
            out
        }
        "add" => {
            let Some((ident, words)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let path = new_note_path(&root, &real, ident)?;
            if path.exists() {
                return Err(failed(format!("A note already exists at {}", rel(&root, &path.to_string_lossy()))));
            }
            let content = text_arg(words, stdin)?;
            // The app's create: folders as needed, exclusive (never clobbers a note
            // that appeared since the check above) and synced to disk.
            create_at(&Store::default(), &path, &content).map_err(failed)?;
            let path = path.to_string_lossy().to_string();
            json!({ "created": true, "path": path, "rel": rel(&root, &path), "bytes": content.len() })
        }
        "append" | "prepend" | "edit" => {
            let Some((ident, words)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let text = text_arg(words, stdin)?;
            let state = ops::store(&root);
            let (content, revision) = ops::read_note(&path)?;
            let next = match a.command.as_str() {
                "append" => ops::append_text(&content, &text),
                "prepend" => ops::prepend_text(&content, &text),
                _ => text,
            };
            if next == content {
                json!({ "note": rel(&root, &path), "path": path, "status": "unchanged", "bytes": content.len() })
            } else {
                let revision = ops::write_note(&root, &state, Path::new(&path), &next, &revision)?;
                written(&root, &path, &next, revision)
            }
        }
        "insert" => {
            let Some((ident, rest)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let Some((line_arg, words)) = rest.split_first() else {
                return Err(usage("Missing line number"));
            };
            let line: usize =
                line_arg.parse().map_err(|_| usage(format!("The line number must be a number, got {line_arg:?}")))?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let text = text_arg(words, stdin)?;
            let state = ops::store(&root);
            let (content, revision) = ops::read_note(&path)?;
            let next = ops::insert_text(&content, line, &text).map_err(failed)?;
            if next == content {
                json!({ "note": rel(&root, &path), "path": path, "status": "unchanged", "bytes": content.len() })
            } else {
                let revision = ops::write_note(&root, &state, Path::new(&path), &next, &revision)?;
                written(&root, &path, &next, revision)
            }
        }
        "rename" => {
            let Some((ident, rest)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let new = one_arg(rest, "new name")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let state = ops::store(&root);
            ops::rename_note(&root, &state, &index, &path, new, a.dry)?
        }
        "move" => {
            let Some((ident, rest)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let folder = one_arg(rest, "folder")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let state = ops::store(&root);
            ops::move_note(&root, &real, &state, &index, &path, folder, a.dry)?
        }
        "delete" => {
            let ident = one_arg(&a.rest, "note")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            ops::delete_note(&root, &path, a.dry)?
        }
        "restore" => {
            let ident = one_arg(&a.rest, "note")?;
            ops::restore_note(&root, ident)?
        }
        "props" => {
            let ident = one_arg(&a.rest, "note")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            ops::props_json(&root, &index, &path)
        }
        "set-prop" => {
            let Some((ident, rest)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let [key, value] = rest else {
                return Err(usage("Expected <note> <key> <value>"));
            };
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let state = ops::store(&root);
            ops::set_prop(&root, &state, &path, key, value)?
        }
        "rm-prop" => {
            let Some((ident, rest)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let [key] = rest else {
                return Err(usage("Expected <note> <key>"));
            };
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let state = ops::store(&root);
            ops::rm_prop(&root, &state, &path, key)?
        }
        "task" => {
            if a.open == a.done {
                return Err(usage("task needs --done or --open"));
            }
            let Some((ident, rest)) = a.rest.split_first() else {
                return Err(usage("Missing note name"));
            };
            let line_arg = one_arg(rest, "line number")?;
            let line: usize =
                line_arg.parse().map_err(|_| usage(format!("The line number must be a number, got {line_arg:?}")))?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let state = ops::store(&root);
            ops::flip_task(&root, &state, &path, line, a.done)?
        }
        "links" => {
            let ident = one_arg(&a.rest, "note")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            ops::links_json(&root, &index, &path)
        }
        "unresolved" => {
            let index = build_index(&root);
            let mut out = ops::unresolved_json(&root, &index);
            if let Some(items) = out["unresolved"].as_array_mut() {
                let total = items.len();
                items.truncate(limit);
                if total > items.len() {
                    notice("unresolved", total, items.len());
                }
            }
            out
        }
        "orphans" => {
            let index = build_index(&root);
            let mut out = ops::orphans_json(&root, &index);
            if let Some(items) = out["orphans"].as_array_mut() {
                let total = items.len();
                items.truncate(limit);
                if total > items.len() {
                    notice("orphans", total, items.len());
                }
            }
            out
        }
        "outline" => {
            let ident = one_arg(&a.rest, "note")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            ops::outline_json(&root, &path)?
        }
        "folder" => {
            let folder = one_arg(&a.rest, "folder path")?;
            let index = build_index(&root);
            let (out, total, kept) = ops::folder_json(&root, &index, folder, limit)?;
            if total > kept {
                notice("folder", total, kept);
            }
            out
        }
        "tasks" => {
            if a.open && a.done {
                return Err(usage("Pass --open or --done, not both"));
            }
            let index = build_index(&root);
            let tasks: Vec<Value> = index
                .tasks
                .iter()
                .filter(|t| !(a.open && t.done) && !(a.done && !t.done))
                .take(limit)
                .map(|t| json!({ "path": t.file, "rel": rel(&root, &t.file), "line": t.line, "text": t.text, "done": t.done, "indent": t.indent }))
                .collect();
            let total = index.tasks.iter().filter(|t| !(a.open && t.done) && !(a.done && !t.done)).count();
            if total > tasks.len() {
                notice("tasks", total, tasks.len());
            }
            Value::Array(tasks)
        }
        "tags" => {
            let index = build_index(&root);
            match a.rest.as_slice() {
                [] => {
                    let mut tags = index.tags.clone();
                    let total = tags.len();
                    tags.truncate(limit);
                    if total > tags.len() {
                        notice("tags", total, tags.len());
                    }
                    json!(tags)
                }
                [tag] => {
                    let wanted = normalize_tag(tag).ok_or_else(|| usage(format!("Not a tag: {tag}")))?;
                    let nested = format!("{wanted}/");
                    let matching: Vec<_> = index
                        .files
                        .iter()
                        .filter(|f| f.tags.iter().any(|t| *t == wanted || t.starts_with(&nested)))
                        .collect();
                    let total = matching.len();
                    let notes: Vec<Value> = matching.iter().take(limit).map(|f| note_json(&root, f)).collect();
                    if total > notes.len() {
                        notice("tags", total, notes.len());
                    }
                    json!({ "tag": wanted, "notes": notes })
                }
                _ => return Err(usage("Expected at most one tag")),
            }
        }
        "backlinks" => {
            let ident = one_arg(&a.rest, "note")?;
            let index = build_index(&root);
            let path = find_note(&index, &root, ident)?;
            let backlinks: Vec<Value> = index
                .backlinks
                .get(path.as_str())
                .map(|b| b.iter().map(|p| json!({ "path": p, "rel": rel(&root, p) })).collect())
                .unwrap_or_default();
            json!({ "note": rel(&root, &path), "backlinks": backlinks })
        }
        "stats" => {
            let index = build_index(&root);
            json!(index.stats)
        }
        other => return Err(usage(format!("Unknown command {other:?} (try --help)"))),
    };
    Ok((value, a.pretty))
}

/// Where the `mcp` command sits in the argument list — the first token that is
/// neither an option nor the value of `--vault`, the way `parse` sees every
/// other command. `mcp` needs this because it answers before `run()` parses
/// (it owns the process's stdio), and it must accept the same option order.
fn mcp_position(args: &[String]) -> Option<usize> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--vault" {
            i += 2; // the vault directory is the next token, not a command
        } else if a.starts_with('-') {
            i += 1;
        } else {
            return if a == "mcp" { Some(i) } else { None };
        }
    }
    None
}

/// Entry point for the binary: runs, prints, returns the exit code.
pub fn main(mut args: Vec<String>) -> i32 {
    let env_vault = std::env::var("ZEPHYR_VAULT").ok();
    // `mcp` speaks JSON-RPC on the process's stdio: it owns the loop, not run().
    // Like every other command it accepts `--vault <dir>` before it, so find
    // it at the command position and move it to the front for run_main.
    let args = match mcp_position(&args) {
        Some(0) => args,
        Some(at) => {
            let mut moved = vec![args.remove(at)];
            moved.extend(args);
            moved
        }
        None => args,
    };
    if args.first().map(|a| a == "mcp").unwrap_or(false) {
        return mcp::run_main(args, env_vault);
    }
    let mut stdin = std::io::stdin();
    match run(&args, env_vault, &mut stdin) {
        Ok((Value::String(help), None)) => {
            print!("{help}");
            0
        }
        Ok((value, pretty)) => {
            let pretty = pretty.unwrap_or_else(|| std::io::stdout().is_terminal());
            let text = if pretty { serde_json::to_string_pretty(&value) } else { serde_json::to_string(&value) };
            println!("{}", text.unwrap_or_else(|e| json!({ "error": e.to_string() }).to_string()));
            0
        }
        Err(err) => {
            let mut out = json!({ "error": err.message });
            if let Some(status) = &err.status {
                out["status"] = json!(status);
            }
            eprintln!("{}", out);
            if err.code == 2 {
                eprintln!("Run zephyr-cli --help for usage.");
            }
            err.code
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_position_finds_the_command_wherever_the_options_are() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<String>>();
        assert_eq!(mcp_position(&args(&["mcp"])), Some(0));
        assert_eq!(mcp_position(&args(&["--vault", "/tmp/x", "mcp"])), Some(2));
        assert_eq!(mcp_position(&args(&["--vault=/tmp/x", "mcp"])), Some(1));
        // A note named mcp is an argument, not the command.
        assert_eq!(mcp_position(&args(&["get", "mcp"])), None);
        assert_eq!(mcp_position(&args(&["list"])), None);
    }

    fn vault(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zephyr-cli-{tag}-{}-{}", now_ms(), std::process::id()));
        fs::create_dir_all(dir.join("Projects")).unwrap();
        fs::write(
            dir.join("Alpha.md"),
            "---\ntags: [work]\n---\n# Alpha\nSee [[Beta]].\n- [ ] open one\n- [x] done one\n",
        )
        .unwrap();
        fs::write(dir.join("Beta.md"), "# Beta\n#work/deep and #idea\n").unwrap();
        fs::write(dir.join("Projects/Beta.md"), "# Nested beta\n").unwrap();
        dir
    }

    fn cli(dir: &Path, args: &[&str]) -> Result<Value, CliError> {
        cli_stdin(dir, args, "")
    }

    fn cli_stdin(dir: &Path, args: &[&str], input: &str) -> Result<Value, CliError> {
        let mut argv: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        argv.extend(["--vault".to_string(), dir.to_string_lossy().to_string()]);
        run(&argv, None, &mut input.as_bytes()).map(|(v, _)| v)
    }

    #[test]
    fn list_get_and_backlinks_resolve_like_the_app() {
        let dir = vault("read");
        let list = cli(&dir, &["list"]).unwrap();
        assert_eq!(list.as_array().unwrap().len(), 3);
        let alpha = cli(&dir, &["get", "alpha"]).unwrap();
        assert_eq!(alpha["rel"], "Alpha.md");
        assert_eq!(alpha["tags"], json!(["work"]));
        assert!(alpha["content"].as_str().unwrap().contains("[[Beta]]"));
        assert!(Path::new(alpha["path"].as_str().unwrap()).is_absolute());
        // A bare name means the root note, a vault path the nested one.
        assert_eq!(cli(&dir, &["get", "Beta"]).unwrap()["rel"], "Beta.md");
        assert_eq!(cli(&dir, &["get", "Projects/Beta"]).unwrap()["rel"], "Projects/Beta.md");
        assert_eq!(cli(&dir, &["get", "Beta"]).unwrap()["backlinks"], json!(["Alpha.md"]));
        let back = cli(&dir, &["backlinks", "Beta"]).unwrap();
        assert_eq!(back["backlinks"][0]["rel"], "Alpha.md");
        assert_eq!(cli(&dir, &["get", "Ghost"]).unwrap_err().code, 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn search_tasks_tags_and_stats() {
        let dir = vault("query");
        let hits = cli(&dir, &["search", "nested", "beta"]).unwrap();
        assert_eq!(hits[0]["rel"], "Projects/Beta.md");
        assert_eq!(cli(&dir, &["tasks"]).unwrap().as_array().unwrap().len(), 2);
        assert_eq!(cli(&dir, &["tasks", "--open"]).unwrap()[0]["text"], "open one");
        assert_eq!(cli(&dir, &["tasks", "--done"]).unwrap()[0]["text"], "done one");
        assert_eq!(cli(&dir, &["tasks", "--open", "--done"]).unwrap_err().code, 2);
        let tags = cli(&dir, &["tags"]).unwrap();
        assert_eq!(tags.as_array().unwrap().len(), 3);
        // A tag includes its nested tags; the tag is normalized first.
        let work = cli(&dir, &["tags", "#Work"]).unwrap();
        assert_eq!(work["tag"], "work");
        let rels: Vec<&str> = work["notes"].as_array().unwrap().iter().map(|n| n["rel"].as_str().unwrap()).collect();
        assert_eq!(rels, vec!["Alpha.md", "Beta.md"]);
        assert_eq!(cli(&dir, &["stats"]).unwrap()["notes"], 3);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn add_creates_inside_the_vault_and_never_overwrites() {
        let dir = vault("add");
        let made = cli(&dir, &["add", "Ideas/New note", "hello", "world"]).unwrap();
        assert_eq!(made["rel"], "Ideas/New note.md");
        assert_eq!(fs::read_to_string(dir.join("Ideas/New note.md")).unwrap(), "hello world");
        let piped = cli_stdin(&dir, &["add", "From stdin.md"], "# Piped\n").unwrap();
        assert_eq!(piped["bytes"], 8);
        assert_eq!(fs::read_to_string(dir.join("From stdin.md")).unwrap(), "# Piped\n");
        // Existing notes are never replaced.
        let err = cli(&dir, &["add", "Alpha", "clobber"]).unwrap_err();
        assert_eq!(err.code, 1);
        assert!(fs::read_to_string(dir.join("Alpha.md")).unwrap().starts_with("---"));
        // Nothing outside the vault, and no junk names.
        for bad in ["../escape", "a/../../b", "..", "a//b", "/"] {
            assert!(cli(&dir, &["add", bad, "x"]).is_err(), "{bad} was accepted");
        }
        assert!(!dir.parent().unwrap().join("escape.md").exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn usage_errors_and_help() {
        let dir = vault("usage");
        assert_eq!(cli(&dir, &["frobnicate"]).unwrap_err().code, 2);
        assert_eq!(cli(&dir, &["get"]).unwrap_err().code, 2);
        assert_eq!(cli(&dir, &["search"]).unwrap_err().code, 2);
        assert_eq!(cli(&dir, &["list", "--bogus"]).unwrap_err().code, 2);
        let help = run(&["--help".to_string()], None, &mut "".as_bytes()).unwrap();
        assert!(matches!(help, (Value::String(ref s), None) if s.contains("Usage:")));
        // No vault anywhere is a usage error; ZEPHYR_VAULT works as the default.
        assert_eq!(run(&["list".to_string()], None, &mut "".as_bytes()).unwrap_err().code, 2);
        let env = Some(dir.to_string_lossy().to_string());
        assert!(run(&["stats".to_string()], env, &mut "".as_bytes()).is_ok());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn add_takes_a_full_path_inside_the_vault_and_refuses_outside() {
        // B133: a full path inside the vault names that note; the vault's own
        // prefix is stripped instead of nesting a copy of the path under it.
        let dir = vault("b133");
        let full = dir.join("Probed").join("Deep.md");
        let made = cli(&dir, &["add", &full.to_string_lossy(), "hello"]).unwrap();
        assert_eq!(made["rel"], "Probed/Deep.md");
        assert_eq!(fs::read_to_string(&full).unwrap(), "hello");
        // Outside the vault: refused, and nothing written anywhere.
        let outside = std::env::temp_dir().join(format!("zephyr-b133-outside-{}.md", now_ms()));
        let err = cli(&dir, &["add", &outside.to_string_lossy(), "x"]).unwrap_err();
        assert_eq!(err.code, 1);
        assert!(!outside.exists());
        // A leading-slash vault path is no longer a second way to say it.
        assert!(cli(&dir, &["add", "/Alpha.md", "x"]).is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_write_commands_run_over_the_cli() {
        let dir = vault("writes");
        // append
        let out = cli(&dir, &["append", "Alpha", "More text"]).unwrap();
        assert_eq!(out["status"], "saved");
        assert_eq!(out["note"], "Alpha.md");
        assert!(fs::read_to_string(dir.join("Alpha.md")).unwrap().ends_with("More text"));
        // prepend lands under the frontmatter, above the body.
        cli(&dir, &["prepend", "Alpha", "Top line"]).unwrap();
        let alpha = fs::read_to_string(dir.join("Alpha.md")).unwrap();
        assert!(alpha.starts_with("---\ntags: [work]\n---\nTop line\n"));
        // insert at a body line; inside the frontmatter is refused.
        cli(&dir, &["insert", "Alpha", "4", "First"]).unwrap();
        assert!(fs::read_to_string(dir.join("Alpha.md"))
            .unwrap()
            .starts_with("---\ntags: [work]\n---\nFirst\nTop line\n"));
        assert_eq!(cli(&dir, &["insert", "Alpha", "2", "x"]).unwrap_err().code, 1);
        // edit replaces the content; stdin when no text.
        cli_stdin(&dir, &["edit", "Beta"], "# Beta rewritten\n").unwrap();
        assert_eq!(fs::read_to_string(dir.join("Beta.md")).unwrap(), "# Beta rewritten\n");
        // task flips the checkbox on its line (line 8 now: First pushed things down).
        let out = cli(&dir, &["task", "Alpha", "8", "--done"]).unwrap();
        assert_eq!(out["status"], "saved");
        assert!(fs::read_to_string(dir.join("Alpha.md")).unwrap().contains("- [x] open one"));
        // A line that is not a task fails; the flags are required.
        assert_eq!(cli(&dir, &["task", "Alpha", "1", "--done"]).unwrap_err().code, 1);
        assert_eq!(cli(&dir, &["task", "Alpha", "8"]).unwrap_err().code, 2);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rename_move_delete_restore_over_the_cli() {
        let dir = vault("lifecycle");
        // rename: the links pointing at it follow.
        let out = cli(&dir, &["rename", "Beta", "Delta"]).unwrap();
        assert_eq!(out["renamed_to"], "Delta.md");
        assert_eq!(out["links_rewritten"][0]["rel"], "Alpha.md");
        assert!(fs::read_to_string(dir.join("Alpha.md")).unwrap().contains("[[Delta]]"));
        assert!(!dir.join("Beta.md").exists());
        // The rewritten links resolve.
        let back = cli(&dir, &["backlinks", "Delta"]).unwrap();
        assert_eq!(back["backlinks"][0]["rel"], "Alpha.md");
        // A target that exists is refused.
        cli(&dir, &["add", "E", "x"]).unwrap();
        assert_eq!(cli(&dir, &["rename", "Delta", "E"]).unwrap_err().code, 1);
        // move: a bare name still reaches the note and stays; a path follows,
        // and so does the note's own image. A folder move out is refused.
        cli(&dir, &["append", "Alpha", "[[Delta]] [d](Delta.md)"]).unwrap();
        cli(&dir, &["append", "Delta", "![i](i.png)"]).unwrap();
        fs::write(dir.join("i.png"), "png").unwrap();
        let out = cli(&dir, &["move", "Delta", "Projects"]).unwrap();
        assert_eq!(out["moved_to"], "Projects/Delta.md");
        assert_eq!(out["folder_created"], false);
        assert!(fs::read_to_string(dir.join("Alpha.md")).unwrap().contains("[[Delta]] [d](Projects/Delta.md)"));
        assert!(fs::read_to_string(dir.join("Projects/Delta.md")).unwrap().contains("![i](../i.png)"));
        assert_eq!(cli(&dir, &["move", "Delta", "../../etc"]).unwrap_err().code, 1);
        // delete: to the trash. restore: back where it was.
        let out = cli(&dir, &["delete", "Delta"]).unwrap();
        assert_eq!(out["trash"], ".trash/Projects/Delta.md");
        assert!(!dir.join("Projects/Delta.md").exists());
        let out = cli(&dir, &["restore", "Delta"]).unwrap();
        assert_eq!(out["restored_to"], "Projects/Delta.md");
        assert!(dir.join("Projects/Delta.md").exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn dry_run_plans_without_changing() {
        let dir = vault("dry");
        let out = cli(&dir, &["rename", "Beta", "Delta", "--dry-run"]).unwrap();
        assert_eq!(out["dry_run"], true);
        assert_eq!(out["rename"]["to"], "Delta.md");
        assert_eq!(out["links_rewritten"][0]["rel"], "Alpha.md");
        assert!(dir.join("Beta.md").exists());
        assert!(!dir.join("Delta.md").exists());
        assert!(fs::read_to_string(dir.join("Alpha.md")).unwrap().contains("[[Beta]]"));
        let out = cli(&dir, &["delete", "Alpha", "--dry-run"]).unwrap();
        assert_eq!(out["to"], ".trash/Alpha.md");
        assert!(dir.join("Alpha.md").exists());
        let out = cli(&dir, &["move", "Beta", "Archive", "--dry-run"]).unwrap();
        assert_eq!(out["move"]["to"], "Archive/Beta.md");
        assert_eq!(out["folder_created"], true);
        assert!(!dir.join("Archive").exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_queries_answer_from_the_index() {
        let dir = vault("queries");
        // links: resolved and unresolved marked.
        let links = cli(&dir, &["links", "Alpha"]).unwrap();
        assert_eq!(links["links"][0]["target"], "Beta");
        assert_eq!(links["links"][0]["resolved"], true);
        assert_eq!(links["links"][0]["to"], "Beta.md");
        // props: the frontmatter as JSON; set-prop and rm-prop keep the rest.
        let props = cli(&dir, &["props", "Alpha"]).unwrap();
        assert_eq!(props["yaml"], true);
        assert_eq!(props["props"]["tags"], json!(["work"]));
        cli(&dir, &["set-prop", "Alpha", "status", "done"]).unwrap();
        let alpha = fs::read_to_string(dir.join("Alpha.md")).unwrap();
        assert!(alpha.contains("status: done"));
        assert!(alpha.starts_with("---\ntags: [work]\n"));
        cli(&dir, &["rm-prop", "Alpha", "status"]).unwrap();
        assert!(!fs::read_to_string(dir.join("Alpha.md")).unwrap().contains("status"));
        assert_eq!(cli(&dir, &["rm-prop", "Alpha", "ghost"]).unwrap_err().code, 1);
        // outline: headings with lines and levels.
        let outline = cli(&dir, &["outline", "Alpha"]).unwrap();
        assert_eq!(outline["outline"][0], json!({ "line": 4, "level": 1, "text": "Alpha" }));
        // folder: direct children only.
        let folder = cli(&dir, &["folder", "."]).unwrap();
        assert_eq!(folder["total"], 2);
        assert_eq!(folder["notes"].as_array().unwrap().len(), 2);
        let nested = cli(&dir, &["folder", "Projects"]).unwrap();
        assert_eq!(nested["notes"][0]["rel"], "Projects/Beta.md");
        // orphans: the nested Beta has no links in or out.
        let orphans = cli(&dir, &["orphans"]).unwrap();
        let rels: Vec<&str> =
            orphans["orphans"].as_array().unwrap().iter().map(|o| o["rel"].as_str().unwrap()).collect();
        assert_eq!(rels, vec!["Projects/Beta.md"]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn caps_keep_results_bounded_and_limit_raises_them() {
        let dir = vault("caps");
        let all = cli(&dir, &["list"]).unwrap();
        assert_eq!(all.as_array().unwrap().len(), 3);
        let capped = cli(&dir, &["list", "--limit", "2"]).unwrap();
        assert_eq!(capped.as_array().unwrap().len(), 2);
        let raised = cli(&dir, &["list", "--limit", "10"]).unwrap();
        assert_eq!(raised.as_array().unwrap().len(), 3);
        assert_eq!(cli(&dir, &["list", "--limit", "0"]).unwrap_err().code, 2);
        assert_eq!(cli(&dir, &["list", "--limit", "x"]).unwrap_err().code, 2);
        assert_eq!(cli(&dir, &["list", "--limit=2"]).unwrap().as_array().unwrap().len(), 2);
        fs::remove_dir_all(&dir).ok();
    }
}
