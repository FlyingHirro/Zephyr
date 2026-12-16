//! The crate's own tests: the shared fixtures (which the harness and the page
//! also run), the CLI against those same fixtures, and storage under injected
//! failures. They need no Tauri: `cargo test -p zephyr-vault`.

use super::*;
use std::path::PathBuf;

fn temp_vault(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("zephyr-vault-test-{tag}-{}-{}", now_ms(), std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// tests/fixtures/link-resolution.json: the same answers the page (qol.js) and
/// the Python harness give.
#[test]
fn links_resolve_like_the_page_and_the_harness() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../../tests/fixtures/link-resolution.json")).unwrap();
    let root = PathBuf::from("/vault");
    let abs = |rel: &str| root.join(rel).to_string_lossy().to_string();
    let files: Vec<String> = fixture["files"].as_array().unwrap().iter().map(|f| abs(f.as_str().unwrap())).collect();
    let table = LinkTable::new(&root, files.iter().map(String::as_str));
    for case in fixture["resolve"].as_array().unwrap() {
        let link = case["link"].as_str().unwrap();
        let got = table.resolve(link);
        let want = case["path"].as_str().map(abs);
        assert_eq!(got.path, want, "link {link:?}: {}", case["why"]);
        let candidates: Vec<String> =
            case["candidates"].as_array().unwrap().iter().map(|c| abs(c.as_str().unwrap())).collect();
        assert_eq!(got.candidates, candidates, "candidates for {link:?}");
    }
    assert_eq!(table.resolve(&abs("Projects/Gamma.md")).path, Some(abs("Projects/Gamma.md")));
    for case in fixture["extract"].as_array().unwrap() {
        let want: Vec<String> =
            case["links"].as_array().unwrap().iter().map(|l| l.as_str().unwrap().to_string()).collect();
        assert_eq!(extract_links(case["text"].as_str().unwrap()), want, "{}", case["text"]);
    }
}

/// tests/fixtures/text-rules.json: revisions, line endings, task lines and
/// line splicing, the same cases the harness and the page run. this crate is the
/// reference: where the others differ, they are wrong.
#[test]
fn shared_text_rules_hold() {
    let f: serde_json::Value =
        serde_json::from_str(include_str!("../../../../tests/fixtures/text-rules.json")).unwrap();
    let opt = |v: &serde_json::Value| v.as_str().map(str::to_string);
    for c in f["revision"].as_array().unwrap() {
        let text = c["text"].as_str().unwrap();
        assert_eq!(revision_of(text.as_bytes()), c["revision"].as_str().unwrap(), "revision of {text:?}");
    }
    for c in f["eol"].as_array().unwrap() {
        let root = temp_vault("text-rules-eol");
        let path = root.join("n.md");
        fs::write(&path, c["text"].as_str().unwrap()).unwrap();
        let read = read_content_at(&path).unwrap();
        assert_eq!(read.eol, c["eol"].as_str().unwrap(), "eol of {:?}", c["text"]);
        assert_eq!(read.final_newline, c["final_newline"].as_bool().unwrap(), "final newline of {:?}", c["text"]);
        fs::remove_dir_all(&root).ok();
    }
    for c in f["task_line"].as_array().unwrap() {
        let line = c["line"].as_str().unwrap();
        let got = if task_marker(line).is_none() {
            None
        } else {
            let mut out = line.to_string();
            if let Some(done) = c["done"].as_bool() {
                out = set_task_state(&out, done).unwrap();
            }
            if let Some(due) = c["due"].as_str() {
                out = set_due_token(&out, if due.is_empty() { None } else { Some(due) });
            }
            Some(out)
        };
        assert_eq!(got, opt(&c["expect"]), "task line {line:?}");
    }
    for c in f["task_text"].as_array().unwrap() {
        assert_eq!(task_text(c["line"].as_str().unwrap()), opt(&c["text"]), "task text of {:?}", c["line"]);
    }
    for c in f["line_body"].as_array().unwrap() {
        let got = line_body(c["content"].as_str().unwrap(), c["line"].as_u64().unwrap() as usize);
        assert_eq!(got, opt(&c["expect"]), "line {} of {:?}", c["line"], c["content"]);
    }
    let strings = |v: &serde_json::Value| -> Vec<String> {
        v.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect()
    };
    for c in f["dates"].as_array().unwrap() {
        let raw = c["raw"].as_str().unwrap();
        let want = c["valid"].as_bool().unwrap().then(|| raw.to_string());
        assert_eq!(valid_date(raw), want, "valid_date({raw:?})");
        assert_eq!(extract_due(&format!("call 📅 {raw} soon")), want, "due date of {raw:?}");
    }
    for c in f["prose"].as_array().unwrap() {
        let content = c["content"].as_str().unwrap();
        let why = c["why"].as_str().unwrap();
        assert_eq!(extract_headings(content), strings(&c["headings"]), "headings: {why}");
        assert_eq!(extract_links(content), strings(&c["links"]), "links: {why}");
        assert_eq!(extract_tags(content), strings(&c["tags"]), "tags: {why}");
        let lines: Vec<u64> = extract_tasks(content, "n.md", "n.md").iter().map(|t| t.line as u64).collect();
        let want: Vec<u64> = c["task_lines"].as_array().unwrap().iter().map(|n| n.as_u64().unwrap()).collect();
        assert_eq!(lines, want, "task lines: {why}");
    }
    for c in f["splice"].as_array().unwrap() {
        let got = splice_line(
            c["content"].as_str().unwrap(),
            c["line"].as_u64().unwrap() as usize,
            c["body"].as_str().unwrap(),
        );
        assert_eq!(got, opt(&c["expect"]), "splice line {} of {:?}", c["line"], c["content"]);
    }
}

/// The roadmap's check for the shared crate: desktop and CLI agree on the same
/// fixtures. `zephyr-cli get <link>` must find, on a real vault holding the
/// fixture's files, exactly the note the app resolves that link to; where the
/// app sees several candidates the CLI refuses and names them all; where the app
/// finds none the CLI says so.
#[test]
fn the_cli_finds_notes_like_the_app_resolves_links() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../../tests/fixtures/link-resolution.json")).unwrap();
    let root = temp_vault("cli-links");
    for f in fixture["files"].as_array().unwrap() {
        let path = root.join(f.as_str().unwrap());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, format!("# {}\n", f.as_str().unwrap())).unwrap();
    }
    let vault = root.to_string_lossy().to_string();
    let get = |link: &str| {
        let args = vec!["get".to_string(), link.to_string(), "--vault".to_string(), vault.clone()];
        cli::run(&args, None, &mut "".as_bytes()).map(|(v, _)| v)
    };
    let mut checked = 0;
    for case in fixture["resolve"].as_array().unwrap() {
        let link = case["link"].as_str().unwrap();
        if link.trim().is_empty() {
            continue; // the CLI refuses an empty name as bad usage, before any lookup
        }
        let candidates: Vec<&str> =
            case["candidates"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
        let got = get(link);
        match candidates.as_slice() {
            [] => {
                let err = got.expect_err(link);
                assert!(err.message.contains("No note matches"), "{link:?}: {}", err.message);
            }
            [one] => {
                let v = got.unwrap_or_else(|e| panic!("{link:?}: {}", e.message));
                assert_eq!(v["rel"], *one, "{link:?} ({})", case["why"]);
            }
            many => {
                let err = got.expect_err(link);
                for c in many {
                    assert!(err.message.contains(c), "{link:?} should name {c}: {}", err.message);
                }
            }
        }
        checked += 1;
    }
    assert!(checked > 10, "the fixture stopped yielding cases");
    fs::remove_dir_all(&root).ok();
}

/// storage: a save that fails at any step of the write leaves the file's old
/// bytes in place, removes its temporary file, keeps the draft in the journal,
/// does not count as a change, and is reported as an error. A retry then lands.
#[test]
fn an_injected_failure_preserves_the_old_bytes() {
    for step in ["create", "write", "sync", "replace"] {
        let root = temp_vault(&format!("fault-{step}"));
        let path = root.join("Note.md");
        fs::write(&path, "old bytes\n").unwrap();
        let store = Store::default();
        let before = revision_of(b"old bytes\n");
        let changes = store.changes.load(Ordering::SeqCst);

        storage::FAIL_AT.with(|f| f.set(Some(step)));
        let out = save_locked(&root, &store, &path, "new draft\n", Some(&before));
        storage::FAIL_AT.with(|f| f.set(None));

        let err = out.expect_err(step);
        assert!(err.contains(&format!("injected failure at {step}")), "{step}: {err}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "old bytes\n", "{step}: the old bytes survive");
        let left: Vec<String> = fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(".zephyr-tmp-"))
            .collect();
        assert!(left.is_empty(), "{step}: temporary files left behind: {left:?}");
        let kept = journal_read_at(&root, &path).unwrap().expect(step);
        assert_eq!(kept.content, "new draft\n", "{step}: the draft is journaled");
        assert_eq!(store.changes.load(Ordering::SeqCst), changes, "{step}: a failed write is not a change");

        let retry = save_locked(&root, &store, &path, "new draft\n", Some(&before)).unwrap();
        assert_eq!(retry.status, "saved", "{step}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "new draft\n", "{step}: the retry lands");
        assert!(journal_read_at(&root, &path).unwrap().is_none(), "{step}: and clears the journal");
        fs::remove_dir_all(&root).ok();
    }
}

/// The CLI writes through storage, like the app: `add` is `create_at`, so it is
/// exclusive and synced to disk the same way, and the CLI has no write path of
/// its own that could drift from the app's.
#[test]
fn the_cli_has_no_write_path_of_its_own() {
    let src = include_str!("cli.rs");
    let code = &src[..src.find("#[cfg(test)]").unwrap_or(src.len())];
    for own in ["OpenOptions", "fs::write", "File::create", "write_all"] {
        assert!(!code.contains(own), "cli.rs writes by itself ({own}); go through storage");
    }
    assert!(code.contains("create_at("), "add goes through storage::create_at");
}

/// tests/fixtures/graph-edges.json: a link is a relation between two notes, not a
/// tally of mentions. Repeating [[Beta]] in one note is one edge, one neighbour in
/// the degree and one backlink row. The graph layout reads those numbers, so
/// multiplying them is what crushed the view in a large vault.
#[test]
fn graph_edges_are_relations_not_mention_counts() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../../tests/fixtures/graph-edges.json")).unwrap();
    let root = temp_vault("graph-edges");
    for (name, text) in fixture["notes"].as_object().unwrap() {
        fs::write(root.join(name), text.as_str().unwrap()).unwrap();
    }
    let index = build_index(&root);
    // The index speaks in absolute paths; the fixture names notes by file.
    let base =
        |p: &str| std::path::Path::new(p).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();

    let mut pairs: Vec<(String, String)> = index
        .edges
        .iter()
        .map(|e| {
            let (from, to) = (base(&e.from), base(&e.to));
            if from < to {
                (from, to)
            } else {
                (to, from)
            }
        })
        .collect();
    pairs.sort();
    let mut want: Vec<(String, String)> = fixture["expect"]["edges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            let a = e[0].as_str().unwrap().to_string();
            let b = e[1].as_str().unwrap().to_string();
            if a < b {
                (a, b)
            } else {
                (b, a)
            }
        })
        .collect();
    want.sort();
    assert_eq!(pairs, want, "{}", fixture["why"].as_str().unwrap());
    assert_eq!(index.stats.edges, fixture["expect"]["stats_edges"].as_u64().unwrap() as usize);

    for (id, degree) in fixture["expect"]["degrees"].as_object().unwrap() {
        let node = index.nodes.iter().find(|n| base(&n.id) == *id).unwrap();
        assert_eq!(node.degree, degree.as_u64().unwrap() as usize, "degree of {id}");
    }
    for (target, sources) in fixture["expect"]["backlinks"].as_object().unwrap() {
        let key = root.join(target).to_string_lossy().to_string();
        let mut got: Vec<String> = index.backlinks.get(&key).unwrap().iter().map(|p| base(p)).collect();
        got.sort();
        let mut want: Vec<String> =
            sources.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect();
        want.sort();
        assert_eq!(got, want, "backlinks of {target} name the same note twice");
    }
    // A link to a note nobody has written is a ghost node, and its degree is how
    // many notes ask for it — once per asking note, not once per mention.
    for (name, count) in fixture["expect"]["unresolved"].as_object().unwrap() {
        let ghost = index.nodes.iter().find(|n| n.id == format!("u:{name}")).unwrap();
        assert!(!ghost.resolved, "{name} should be an unresolved node");
        assert_eq!(ghost.degree, count.as_u64().unwrap() as usize, "ghost {name} counted per mention");
    }
    fs::remove_dir_all(&root).ok();
}
