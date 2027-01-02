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

/// tests/fixtures/link-resolution.json: the same answers the page (qol.js) gives.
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
    // B126: the index reports exactly the checkboxes the preview draws.
    for c in f["task_extract"].as_array().unwrap() {
        let line = c["line"].as_str().unwrap();
        let why = c["why"].as_str().unwrap_or(line);
        let tasks = extract_tasks(&format!("{line}\n"), "n.md", "n.md");
        let want = &c["task"];
        if want.is_null() {
            assert!(tasks.is_empty(), "B126 extraction of {line:?}: {} task(s) found ({why})", tasks.len());
        } else {
            assert_eq!(tasks.len(), 1, "B126 extraction of {line:?} ({why})");
            let t = &tasks[0];
            assert_eq!(t.done, want["done"].as_bool().unwrap(), "done of {line:?}");
            assert_eq!(t.text, want["text"].as_str().unwrap(), "text of {line:?}");
            if let Some(due) = want.get("due").and_then(|d| d.as_str()) {
                assert_eq!(t.due.as_deref(), Some(due), "due of {line:?}");
            }
        }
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
        let changes = store.changes.current();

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
        assert_eq!(store.changes.current(), changes, "{step}: a failed write is not a change");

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
        let mut got: Vec<String> = index.backlinks.get(key.as_str()).unwrap().iter().map(|p| base(p)).collect();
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

/// Everything the page sees of an index, minus the fields that differ between
/// two builds of the same vault by design (when, how long, against which count).
fn canonical(index: &VaultIndex) -> serde_json::Value {
    let mut v = serde_json::to_value(index).unwrap();
    let obj = v.as_object_mut().unwrap();
    obj.remove("generated_ms");
    obj.remove("generation");
    obj["stats"].as_object_mut().unwrap().remove("rebuild_ms");
    v
}

/// A small deterministic generator, so a failing sequence can be replayed.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[(self.next() % items.len() as u64) as usize]
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
}

const NAMES: [&str; 9] = [
    "Alpha.md",
    "Beta.md",
    "Gamma.md",
    "sub/Gamma.md",
    "sub/Delta.md",
    "Echo.md",
    "deep/x/Foxtrot.md",
    "Gamma 2.md",
    "sub/Alpha.md",
];

fn random_note(rng: &mut Rng) -> String {
    let links = [
        "Alpha",
        "Beta",
        "Gamma",
        "sub/Gamma",
        "Delta",
        "Echo",
        "Foxtrot",
        "Missing",
        "missing",
        "Nowhere",
        "x/Foxtrot",
        "Alpha.md",
    ];
    let tags = ["#one", "#two", "#Two", "#three/sub", "#123"];
    let mut out = String::new();
    if rng.chance(40) {
        out.push_str(&format!("---\ntags: [{}, four]\nstatus: draft\n---\n", rng.pick(&["five", "one", "six"])));
    }
    let lines = 1 + rng.next() % 6;
    for _ in 0..lines {
        match rng.next() % 5 {
            0 => out.push_str(&format!("See [[{}]] and [[{}|alias]].\n", rng.pick(&links), rng.pick(&links))),
            1 => out.push_str(&format!("- [{}] task {} {}\n", rng.pick(&[" ", "x"]), rng.next() % 9, rng.pick(&tags))),
            2 => out.push_str(&format!("# Heading {}\n", rng.next() % 4)),
            3 => out.push_str(&format!("words {} {}\n", rng.pick(&tags), rng.next() % 100)),
            _ => out.push_str(&format!("[[{}#Part]] `[[Code]]`\n", rng.pick(&links))),
        }
    }
    out
}

fn write_note(root: &Path, rel: &str, text: &str) -> PathBuf {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, text).unwrap();
    path
}

/// P4.1: an index updated in place from the paths that changed is the index a full
/// scan builds — files, graph, backlinks, ghosts, tasks, tags and stats alike — and
/// it stays fresh to the probe. Edits, creates, deletes, renames, files that are
/// not notes and files in ignored folders, in random order.
#[test]
fn an_incremental_update_equals_a_full_build() {
    let root = temp_vault("incremental");
    let mut rng = Rng(0x9e3779b97f4a7c15);
    for rel in &NAMES[..6] {
        write_note(&root, rel, &random_note(&mut rng));
    }
    std::thread::sleep(std::time::Duration::from_millis(5));
    let mut index = build_index_at(&root, 0);
    let mut generation = 0;
    for step in 0..400 {
        let mut changed = Vec::new();
        let ops = 1 + rng.next() % 3;
        for _ in 0..ops {
            let rel = *rng.pick(&NAMES);
            let path = root.join(rel);
            match rng.next() % 10 {
                0..=4 => changed.push(write_note(&root, rel, &random_note(&mut rng))),
                5 | 6 => {
                    if path.exists() {
                        fs::remove_file(&path).unwrap();
                    }
                    changed.push(path);
                }
                7 => {
                    let to = root.join(rng.pick(&NAMES));
                    if path.exists() && !to.exists() {
                        fs::create_dir_all(to.parent().unwrap()).unwrap();
                        fs::rename(&path, &to).unwrap();
                    }
                    changed.push(path);
                    changed.push(to);
                }
                8 => changed.push(write_note(&root, ".trash/Old.md", &random_note(&mut rng))),
                _ => changed.push(write_note(&root, &format!("{}.canvas", rel), "{}")),
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(3));
        generation += 1;
        index = apply_changes(&index, &root, &changed, generation).unwrap_or_else(|| panic!("step {step}: no update"));
        let full = build_index_at(&root, generation);
        assert_eq!(canonical(&index), canonical(&full), "step {step}: {changed:?}");
        assert_eq!(index.snapshot, full.snapshot, "step {step}: snapshot");
        assert!(is_fresh(&root, &index), "step {step}: the updated index is fresh");
    }
    fs::remove_dir_all(&root).ok();
}

/// tests/fixtures/frontmatter.json: frontmatter read as YAML where it is YAML (the
/// expected values come from an independent YAML parser), folded by line where
/// it is not, and the same as the preview's chips (markdown.js) in both cases.
#[test]
fn frontmatter_reads_like_yaml_and_the_preview() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../../tests/fixtures/frontmatter.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let why = case["why"].as_str().unwrap();
        let text = case["frontmatter"].as_str().unwrap();
        let fm = read_frontmatter(text);
        assert_eq!(fm.yaml, case["yaml"].as_bool().unwrap(), "{why}: read as YAML?");
        let want: Vec<(String, String)> = case["fields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (f[0].as_str().unwrap().to_string(), f[1].as_str().unwrap().to_string()))
            .collect();
        assert_eq!(fm.fields(), want, "{why}");
        let mut tags = frontmatter_tags(text);
        tags.sort();
        tags.dedup();
        let want: Vec<String> =
            case["tags"].as_array().unwrap().iter().map(|t| t.as_str().unwrap().to_string()).collect();
        assert_eq!(tags, want, "{why}: tags");
    }
}

/// An alias is never expanded: a "billion laughs" block costs nothing, and the
/// alias reads as empty.
#[test]
fn frontmatter_aliases_are_not_expanded() {
    let mut bomb = String::from("a: &a [x, x, x, x, x, x, x, x, x, x]\n");
    for (i, name) in "bcdefghij".chars().enumerate() {
        let prev = (b'a' + i as u8) as char;
        bomb.push_str(&format!("{name}: &{name} [*{prev}, *{prev}, *{prev}, *{prev}, *{prev}, *{prev}, *{prev}, *{prev}, *{prev}, *{prev}]\n"));
    }
    let started = Instant::now();
    let fm = read_frontmatter(&bomb);
    assert!(fm.yaml);
    assert!(started.elapsed().as_millis() < 500, "an alias was expanded");
    assert_eq!(fm.fields()[1], ("b".to_string(), String::new()));
}

/// tests/fixtures/notes/Project plan.md, a note shaped like real ones, as the
/// index reads it: links, headings, tasks and tags from prose only (never from
/// the fence inside a fence, or a code span), nested tasks at their own lines,
/// and its multiline YAML as fields.
#[test]
fn a_complex_note_indexes_like_it_reads() {
    let note = include_str!("../../../../tests/fixtures/notes/Project plan.md");
    let root = temp_vault("complex-note");
    let path = root.join("Project plan.md");
    fs::write(&path, note).unwrap();
    let meta = scan_note(&path).unwrap();
    assert_eq!(meta.links, vec!["Grace", "Specs", "RFC 12", "Callout Link"]);
    assert_eq!(meta.headings, vec!["Q3 plan", "Tasks"]);
    assert_eq!(meta.tags, vec!["project", "search", "team/search"]);
    let line_of = |text: &str| note.lines().position(|l| l.contains(text)).unwrap() + 1;
    let tasks: Vec<(usize, &str, bool, Option<&str>)> =
        meta.tasks.iter().map(|t| (t.line, t.text.as_str(), t.done, t.due.as_deref())).collect();
    assert_eq!(
        tasks,
        vec![
            (line_of("Draft [[RFC 12]]"), "Draft [[RFC 12]] 📅 2026-07-01", false, Some("2026-07-01")),
            (line_of("Review with"), "Review with #team/search", true, None),
            (line_of("- [ ] Ship"), "Ship", false, None),
        ]
    );
    let fm = read_frontmatter(meta.frontmatter.as_deref().unwrap());
    assert!(fm.yaml);
    assert_eq!(
        fm.fields(),
        vec![
            ("title".to_string(), "Q3 plan: search rewrite".to_string()),
            ("status".to_string(), "active".to_string()),
            ("owners".to_string(), "Ada, Grace".to_string()),
            ("summary".to_string(), "Replace the search backend.\nKeep the API stable.".to_string()),
        ]
    );
    fs::remove_dir_all(&root).ok();
}

/// Up to 0.2.1 a Windows save moved the note aside to `.zephyr-old-<name>`
/// before the new bytes moved in. A crash between the two left no file at the
/// note's path: the old text in `.zephyr-old-*`, the new in `.zephyr-tmp-*`, and
/// nothing that ever looked for them. Opening the vault puts the note back and
/// keeps the newer text as a recovery draft.
#[test]
fn a_save_interrupted_between_two_renames_is_recovered_when_the_vault_opens() {
    let root = temp_vault("interrupted-save");
    fs::create_dir_all(root.join("Projects")).unwrap();
    fs::write(root.join("Projects").join(".zephyr-old-Alpha.md"), "old text\n").unwrap();
    fs::write(root.join("Projects").join(".zephyr-tmp-Alpha.md-7"), "new text\n").unwrap();

    let restored = recover_interrupted_saves(&root);

    let note = root.join("Projects").join("Alpha.md");
    assert_eq!(restored, vec![note.to_string_lossy().to_string()]);
    assert_eq!(fs::read_to_string(&note).unwrap(), "old text\n", "the note is back at its path");
    let draft = journal_read_at(&root, &note).unwrap().expect("the newer text is kept as a draft");
    assert_eq!(draft.content, "new text\n");
    let left: Vec<String> = fs::read_dir(root.join("Projects"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .filter(|n| n.starts_with(".zephyr-"))
        .collect();
    assert!(left.is_empty(), "leftovers: {left:?}");
    fs::remove_dir_all(&root).ok();
}

/// A backup beside a note that is still there: the save landed and only the
/// clean-up failed. The note is the truth; nothing is touched or deleted.
#[test]
fn a_stale_backup_beside_its_note_is_left_alone() {
    let root = temp_vault("stale-backup");
    fs::write(root.join("Alpha.md"), "current\n").unwrap();
    fs::write(root.join(".zephyr-old-Alpha.md"), "older\n").unwrap();

    assert!(recover_interrupted_saves(&root).is_empty());
    assert_eq!(fs::read_to_string(root.join("Alpha.md")).unwrap(), "current\n");
    assert_eq!(fs::read_to_string(root.join(".zephyr-old-Alpha.md")).unwrap(), "older\n");
    fs::remove_dir_all(&root).ok();
}

/// The replace is one rename on every platform: `fs::rename` replaces an
/// existing file on Windows too (MoveFileExW with MOVEFILE_REPLACE_EXISTING).
/// CI runs this crate on windows-latest, so the overwrite is checked there.
#[test]
fn a_replace_overwrites_the_target_in_one_step() {
    let root = temp_vault("replace");
    let target = root.join("Note.md");
    let tmp = root.join(".zephyr-tmp-Note.md-1");
    fs::write(&target, "old\n").unwrap();
    fs::write(&tmp, "new\n").unwrap();

    replace_file(&target, &tmp).unwrap();

    assert_eq!(fs::read_to_string(&target).unwrap(), "new\n");
    let names: Vec<String> =
        fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
    assert_eq!(names, vec!["Note.md".to_string()]);

    // Pinned in the source too: no platform branch that moves the note aside.
    // A Windows checkout has CRLF line endings.
    let source = include_str!("storage.rs").replace("\r\n", "\n");
    let body = &source[source.find("pub fn replace_file").unwrap()..];
    let body = &body[..body.find("\n}\n").unwrap()];
    assert!(!body.contains("cfg(windows)"), "replace_file must not have a Windows two-step path");
    assert!(!body.contains("zephyr-old"), "replace_file must not move the original aside");
    fs::remove_dir_all(&root).ok();
}

/// storage: after the rename, the folder holding the note is synced too (on
/// Unix), or a power cut soon after a save can bring back the old directory
/// entry and with it the old bytes. 2026-12-20 review: "the parent directory
/// is not fsynced after the rename".
#[cfg(unix)]
#[test]
fn a_save_syncs_the_folder_that_holds_the_note() {
    let root = temp_vault("dirsync");
    fs::create_dir_all(root.join("Projects")).unwrap();
    let path = root.join("Projects").join("Note.md");
    fs::write(&path, "old\n").unwrap();
    let store = Store::default();
    storage::SYNCED_DIRS.with(|d| d.borrow_mut().clear());
    let out = save_locked(&root, &store, &path, "new\n", Some(&revision_of(b"old\n"))).unwrap();
    assert_eq!(out.status, "saved");
    let synced = storage::SYNCED_DIRS.with(|d| d.borrow().clone());
    assert_eq!(synced, vec![root.join("Projects")], "the note's own folder is synced, once");
    fs::remove_dir_all(&root).ok();
}

/// storage: the folder sync comes after the new bytes are in place, so when it
/// fails the save still counts as saved: reporting a failure would journal a
/// draft that is already on disk and tell the person their note was not saved.
#[cfg(unix)]
#[test]
fn a_failed_folder_sync_does_not_fail_a_save_that_landed() {
    let root = temp_vault("dirsync-fail");
    let path = root.join("Note.md");
    fs::write(&path, "old\n").unwrap();
    let store = Store::default();
    storage::FAIL_AT.with(|f| f.set(Some("dirsync")));
    let out = save_locked(&root, &store, &path, "new\n", Some(&revision_of(b"old\n")));
    storage::FAIL_AT.with(|f| f.set(None));
    assert_eq!(out.unwrap().status, "saved");
    assert_eq!(fs::read_to_string(&path).unwrap(), "new\n");
    assert!(journal_read_at(&root, &path).unwrap().is_none(), "nothing to recover");
    fs::remove_dir_all(&root).ok();
}
// ---------- Deep review 2026-12-22: the save, storage and index batch ----------

/// B108: an unreadable file is not a gone one. A Windows file lock or a
/// dropped network drive must not report the open note as deleted outside.
#[cfg(unix)]
#[test]
fn an_unreadable_note_is_reported_unreadable_not_deleted() {
    use std::os::unix::fs::PermissionsExt;
    let root = temp_vault("b108");
    let path = root.join("Locked.md");
    fs::write(&path, "text\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
    let disk = disk_state_at(&path);
    assert!(disk.exists, "B108: an unreadable file is still there");
    assert!(disk.unreadable, "B108: and the state says it cannot be read");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    let gone = disk_state_at(&root.join("Nope.md"));
    assert!(!gone.exists && !gone.unreadable, "a missing file is simply gone");
    fs::remove_dir_all(&root).ok();
}

/// B105: a save through a symlink updates the real file and keeps the link.
/// Renaming the temp over the link would destroy it and leave the real file
/// holding the old text.
#[cfg(unix)]
#[test]
fn saving_a_symlinked_note_updates_the_real_file() {
    let root = temp_vault("b105");
    let real = root.join("Real.md");
    fs::write(&real, "old text\n").unwrap();
    let link = root.join("Link.md");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let store = Store::default();
    let out = save_locked(&root, &store, &link, "new text\n", None).unwrap();
    assert_eq!(out.status, "saved");
    assert_eq!(fs::read_to_string(&real).unwrap(), "new text\n", "B105: the real file gets the edit");
    assert!(link.symlink_metadata().unwrap().file_type().is_symlink(), "B105: the link itself survives");
    fs::remove_dir_all(&root).ok();
}

/// B106: a create whose write fails removes the half-made file. The note is
/// ours alone (create_new), so nothing else can be lost by removing it — and
/// leaving it behind would block the next attempt with "already exists".
#[test]
fn a_failed_create_leaves_no_truncated_note() {
    let root = temp_vault("b106");
    let store = Store::default();
    let path = root.join("Big.md");
    for step in ["create-write", "create-sync"] {
        storage::FAIL_AT.with(|f| f.set(Some(step)));
        let out = create_at(&store, &path, &"x".repeat(50_000));
        storage::FAIL_AT.with(|f| f.set(None));
        assert!(out.is_err(), "{step}: the failure is reported");
        assert!(!path.exists(), "{step}: no truncated file is left behind (B106)");
    }
    fs::remove_dir_all(&root).ok();
}

/// B107: a note whose name is near the filesystem's 255-byte limit can still
/// be saved and journaled: the temp and journal names must not add to it.
#[test]
fn a_note_with_a_very_long_name_can_still_be_saved_and_journaled() {
    let root = temp_vault("b107");
    // 83 Japanese characters = 249 bytes, plus ".md" = 252: a legal name that
    // overflows the limit as soon as a prefix or suffix is added.
    let name = format!("{}.md", "あ".repeat(83));
    let path = root.join(&name);
    let store = Store::default();
    let created = create_at(&store, &path, "start\n").unwrap();
    let out = save_locked(&root, &store, &path, "edited bytes\n", Some(&created.revision)).unwrap();
    assert_eq!(out.status, "saved", "B107: the save lands");
    assert_eq!(fs::read_to_string(&path).unwrap(), "edited bytes\n");
    // And a failed save's draft can still be placed under the same name.
    let draft = journal_write(&root, &path, "a kept draft\n", "test");
    assert!(draft.is_ok(), "B107: the journal copy lands: {:?}", draft.err());
    assert!(journal_read_at(&root, &path).unwrap().is_some());
    fs::remove_dir_all(&root).ok();
}

/// B104: a note's line ending is its majority's, not "any CRLF wins". A file
/// with 501 LF lines and one CRLF line saves as LF, so git sees one line
/// changed instead of 502. A tie goes to LF.
#[test]
fn mixed_line_endings_resolve_to_the_majority() {
    let root = temp_vault("b104");
    let path = root.join("Mixed.md");
    fs::write(&path, b"a\r\nb\nc\nd\ne\n").unwrap();
    let read = read_content_at(&path).unwrap();
    assert_eq!(read.eol, "lf", "B104: LF is the majority (1 CRLF against 4 LF)");
    fs::write(&path, b"a\r\nb\r\nc\r\nd\n").unwrap();
    let read = read_content_at(&path).unwrap();
    assert_eq!(read.eol, "crlf", "CRLF is the majority (3 against 1)");
    fs::write(&path, b"all\r\nlines\r\n").unwrap();
    let read = read_content_at(&path).unwrap();
    assert_eq!(read.eol, "crlf", "a pure CRLF file stays CRLF (B12)");
    fs::remove_dir_all(&root).ok();
}

/// B92: the page's paths can arrive in a form strip_prefix does not match —
/// through a symlink on Linux, or as `C:\...` against a canonical
/// `\\?\C:\...` vault on Windows. The journal and the trash must still find
/// the note, or the draft dies silently.
#[cfg(unix)]
#[test]
fn a_note_path_through_a_symlink_still_journals_and_trashes() {
    let real = temp_vault("b92-real");
    let link = std::env::temp_dir().join(format!("zephyr-vault-test-b92-link-{}-{}", now_ms(), std::process::id()));
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let vault = real.canonicalize().unwrap();
    let path = link.join("Note.md");
    fs::write(&path, "old\n").unwrap();
    // The picked form (through the link) against the canonical vault:
    let placed = journal_path(&vault, &path);
    assert!(placed.is_some(), "B92: a journal entry can be placed for a symlinked path");
    journal_write(&vault, &path, "a kept draft\n", "test").unwrap();
    assert!(journal_read_at(&vault, &path).unwrap().is_some(), "B92: and read back");
    let trashed = move_to_trash(&vault, &path).unwrap();
    assert!(trashed.exists(), "B92: the delete works from the picked form");
    fs::remove_dir_all(&real).ok();
    fs::remove_file(&link).ok();
}

/// B92: a journal entry that cannot be placed is an error, never a silent
/// "your draft is kept" that keeps nothing.
#[test]
fn a_journal_entry_that_cannot_be_placed_is_an_error() {
    let vault = temp_vault("b92-vault");
    let outside = temp_vault("b92-outside");
    let target = outside.join("Note.md");
    fs::write(&target, "old\n").unwrap();
    let err = journal_write(&vault, &target, "draft\n", "test").unwrap_err();
    assert!(err.contains("not inside"), "B92: {err}");
    fs::remove_dir_all(&vault).ok();
    fs::remove_dir_all(&outside).ok();
}

/// B130: a note that is not UTF-8 is still listed, with the reason, instead
/// of vanishing from the tree, search and stats while "already exists"
/// blocks a new note of the same name.
#[test]
fn a_note_that_is_not_utf8_is_listed_as_unreadable() {
    let root = temp_vault("b130");
    let path = root.join("Latin1.md");
    // "héllo" in Latin-1: 0xE9 is not valid UTF-8.
    fs::write(&path, b"h\xe9llo\n").unwrap();
    let meta = scan_note(&path).expect("B130: a non-UTF-8 note is still listed");
    assert!(meta.unreadable.is_some(), "B130: and says why");
    assert_eq!(meta.name, "Latin1.md");
    assert_eq!(meta.size, 6, "the size is the file's real size");
    fs::remove_dir_all(&root).ok();
}
/// B132: search matches every query word in any order (accents and case
/// fold), ranks a note with query words in its title above body-only
/// mentions, and reports the true total when the shown list is capped.
#[test]
fn search_matches_words_in_any_order_and_puts_titles_first() {
    let root = temp_vault("b132-words");
    // The words live on different lines: the old exact-phrase search missed this.
    fs::write(root.join("Notes.md"), "The beta is quick\na nested brown fox\n").unwrap();
    // The bug's complaint: 30 body mentions must not outrank one title hit.
    fs::write(root.join("Journal.md"), "alpha mention\n".repeat(30)).unwrap();
    fs::write(root.join("Alpha ideas.md"), "one alpha line\n").unwrap();
    // Accents fold: "CAFE" finds "café".
    fs::write(root.join("Cafe.md"), "I love café mornings\n").unwrap();

    let out = search_in(&root, "nested beta").unwrap();
    assert_eq!(out.total, 1, "B132: both words anywhere in the note is a match");
    assert_eq!(out.results[0].name, "Notes.md");

    let out = search_in(&root, "alpha").unwrap();
    assert_eq!(out.total, 2);
    assert_eq!(out.results[0].name, "Alpha ideas.md", "B132: the title ranks first");
    assert_eq!(out.results[0].score, 21);
    assert_eq!(out.results[1].name, "Journal.md");
    assert_eq!(out.results[1].score, 30);

    let out = search_in(&root, "CAFE").unwrap();
    assert_eq!(out.total, 1, "B132: accents and case fold");
    assert_eq!(out.results[0].name, "Cafe.md");

    fs::remove_dir_all(&root).ok();
}

/// B132: the list is capped at MAX_SEARCH_FILES, but the total counts every
/// matching file, so the page can say "60 of 137" instead of stopping silently.
#[test]
fn search_reports_the_total_beyond_the_shown_list() {
    let root = temp_vault("b132-total");
    for k in 0..65 {
        fs::write(root.join(format!("Zzt {k}.md")), "zzt body\n").unwrap();
    }
    let out = search_in(&root, "zzt").unwrap();
    assert_eq!(out.results.len(), MAX_SEARCH_FILES);
    assert_eq!(out.total, 65, "B132: the total is not the length of the shown list");
    assert_eq!(search_in(&root, "   ").unwrap().total, 0, "a blank query matches nothing");
    fs::remove_dir_all(&root).ok();
}
