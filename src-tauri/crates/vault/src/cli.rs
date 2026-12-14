// Headless mode: the vault commands without a window, printing JSON, so
// scripts and agents can drive a vault. Built as the `zephyr-cli` binary
// (src/bin/zephyr-cli.rs); it reuses the same index, search and link
// resolution as the app, and like the app it never touches a file outside
// the vault.

use crate::*;
use serde_json::{json, Value};
use std::io::{IsTerminal, Read, Write};

pub const USAGE: &str = "\
zephyr-cli — use a Zephyr vault without opening the app. Prints JSON.

Usage: zephyr-cli <command> [arguments] [--vault <dir>] [--pretty|--compact]

Commands:
  list                    every note: path, name, words, tags, links, headings
  search <query>          full-text search, best matches first
  get <note>              one note's content plus metadata and backlinks
  add <note> [text...]    create a note; the text comes from the arguments, or
                          from stdin when there are none. Refuses to overwrite.
  tasks [--open|--done]   every `- [ ]` task in the vault
  tags [<tag>]            tag counts, or the notes carrying <tag> (nested tags
                          such as <tag>/sub included)
  backlinks <note>        notes that link to <note>
  stats                   vault totals

<note> is a name (Alpha), a vault path (Projects/Alpha) or a full path.

Options:
  --vault <dir>   the vault folder (default: $ZEPHYR_VAULT)
  --pretty        indented JSON (the default on a terminal)
  --compact       one-line JSON (the default when piped)
  -h, --help      this text

Exit codes: 0 ok · 1 the command failed · 2 bad usage. Errors are printed to
stderr as {\"error\": \"...\"}.
";

/// A failed command: the message and the process exit code.
#[derive(Debug, PartialEq)]
pub struct CliError {
    pub code: i32,
    pub message: String,
}

fn usage(message: impl Into<String>) -> CliError {
    CliError { code: 2, message: message.into() }
}

fn failed(message: impl Into<String>) -> CliError {
    CliError { code: 1, message: message.into() }
}

/// Parsed command line: the command word, its positional arguments and flags.
struct Args {
    command: String,
    rest: Vec<String>,
    vault: Option<String>,
    pretty: Option<bool>,
    open: bool,
    done: bool,
}

fn parse(args: &[String]) -> Result<Option<Args>, CliError> {
    let mut parsed = Args { command: String::new(), rest: Vec::new(), vault: None, pretty: None, open: false, done: false };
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
            other => {
                if let Some(dir) = other.strip_prefix("--vault=") {
                    parsed.vault = Some(dir.to_string());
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

fn open_vault_dir(flag: Option<String>, env: Option<String>) -> Result<(PathBuf, PathBuf), CliError> {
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
fn rel(root: &Path, path: &str) -> String {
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

/// Where `add` should create a note named `ident`: inside the vault, `.md`
/// unless the name already says so, with folders allowed (`Projects/Alpha`).
fn new_note_path(root: &Path, real: &Path, ident: &str) -> Result<PathBuf, CliError> {
    let ident = ident.trim().replace('\\', "/");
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

/// Runs one command and returns its JSON result. `stdin` is read only by
/// `add` when no text is given on the command line.
pub fn run(args: &[String], env_vault: Option<String>, stdin: &mut dyn Read) -> Result<(Value, Option<bool>), CliError> {
    let Some(a) = parse(args)? else {
        return Ok((Value::String(USAGE.to_string()), None));
    };
    let (root, real) = open_vault_dir(a.vault.clone(), env_vault)?;
    let value = match a.command.as_str() {
        "list" => {
            let index = build_index(&root);
            Value::Array(index.files.iter().map(|f| note_json(&root, f)).collect())
        }
        "search" => {
            if a.rest.is_empty() {
                return Err(usage("Missing search query"));
            }
            let hits = search_in(&root, &a.rest.join(" ")).map_err(failed)?;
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
            let backlinks: Vec<String> = index.backlinks.get(&path).map(|b| b.iter().map(|p| rel(&root, p)).collect()).unwrap_or_default();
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
            let content = if words.is_empty() {
                let mut text = String::new();
                stdin.read_to_string(&mut text).map_err(|e| failed(format!("stdin: {e}")))?;
                text
            } else {
                words.join(" ")
            };
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|e| failed(e.to_string()))?;
            }
            // create_new: never clobber a note that appeared since the check.
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|e| failed(format!("{}: {e}", path.display())))?;
            file.write_all(content.as_bytes()).map_err(|e| failed(e.to_string()))?;
            let path = path.to_string_lossy().to_string();
            json!({ "created": true, "path": path, "rel": rel(&root, &path), "bytes": content.len() })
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
                .map(|t| json!({ "path": t.file, "rel": rel(&root, &t.file), "line": t.line, "text": t.text, "done": t.done, "indent": t.indent }))
                .collect();
            Value::Array(tasks)
        }
        "tags" => {
            let index = build_index(&root);
            match a.rest.as_slice() {
                [] => json!(index.tags),
                [tag] => {
                    let wanted = normalize_tag(tag).ok_or_else(|| usage(format!("Not a tag: {tag}")))?;
                    let nested = format!("{wanted}/");
                    let notes: Vec<Value> = index
                        .files
                        .iter()
                        .filter(|f| f.tags.iter().any(|t| *t == wanted || t.starts_with(&nested)))
                        .map(|f| note_json(&root, f))
                        .collect();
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
                .get(&path)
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

/// Entry point for the binary: runs, prints, returns the exit code.
pub fn main(args: Vec<String>) -> i32 {
    let env_vault = std::env::var("ZEPHYR_VAULT").ok();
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
            eprintln!("{}", json!({ "error": err.message }));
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

    fn vault(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zephyr-cli-{tag}-{}-{}", now_ms(), std::process::id()));
        fs::create_dir_all(dir.join("Projects")).unwrap();
        fs::write(dir.join("Alpha.md"), "---\ntags: [work]\n---\n# Alpha\nSee [[Beta]].\n- [ ] open one\n- [x] done one\n").unwrap();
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
}
