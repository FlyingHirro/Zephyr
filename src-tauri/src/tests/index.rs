use super::*;

#[test]
fn extracts_wikilinks_with_alias_and_anchor() {
    let links = extract_links("see [[Alpha]] and [[Beta|gamma]] and [[Folder/Note#section]]");
    assert_eq!(links, vec!["Alpha", "Beta", "Folder/Note"]);
}

#[test]
fn ignores_unclosed_wikilink_and_empty_target() {
    assert_eq!(extract_links("broken [[Alpha"), Vec::<String>::new());
    assert_eq!(extract_links("[[]] [[ ]]"), Vec::<String>::new());
}

#[test]
fn headings_only_from_hash_lines_and_capped() {
    let content = "# Alpha\n## Beta\n###  Gamma  \nnot a heading\n#hashtag\n#";
    assert_eq!(extract_headings(content), vec!["Alpha", "Beta", "Gamma"]);
    let many = (0..70).map(|i| format!("# h{i}")).collect::<Vec<_>>().join("\n");
    assert_eq!(extract_headings(&many).len(), 64);
}

#[test]
fn tasks_detect_markers_indent_and_line_numbers() {
    // B126: one task grammar - the checkboxes the preview draws. A bare
    // `[ ]` is prose to the preview, so the index does not report it;
    // quoted and numbered list items are tasks.
    let content = "- [ ] first\n  * [x] nested\n+ [X] plus\nplain line\n[ ] bare\n> - [ ] quoted\n2. [x] numbered";
    let tasks = extract_tasks(content, "f.md", "f.md");
    assert_eq!(tasks.len(), 5);
    assert_eq!(tasks[0].text, "first");
    assert!(!tasks[0].done);
    assert!(tasks[1].done);
    assert_eq!(tasks[1].indent, 2);
    assert!(tasks[2].done);
    assert_eq!(tasks[2].line, 3);
    assert_eq!(tasks[2].file_name, "f.md");
    assert_eq!(tasks[3].text, "quoted");
    assert_eq!(tasks[4].line, 7);
    assert!(tasks[4].done);
}

#[test]
fn tasks_scrape_due_dates_from_the_index() {
    let root = temp_vault("due");
    write(&root.join("Board.md"), "- [ ] Ship Zephyr\n- [x] 📅 2026-01-02 Shipped\n");
    let index = build_index(&root);
    let ship = index.tasks.iter().find(|t| t.text == "Ship Zephyr").expect("task");
    assert_eq!(ship.due, None);
    let shipped = index.tasks.iter().find(|t| t.text.contains("Shipped")).expect("task");
    assert_eq!(shipped.due.as_deref(), Some("2026-01-02"));
    fs::remove_dir_all(&root).ok();
}

#[test]
fn index_resolves_links_backlinks_unresolved_and_stats() {
    let root = temp_vault("index");
    write(&root.join("alpha.md"), "# Alpha\nlinks to [[beta]] and [[ghost]]\n- [ ] todo\n- [x] done\n");
    write(&root.join("sub").join("beta.md"), "# Beta\n[[alpha]]\n");
    let index = build_index(&root);
    assert_eq!(index.stats.notes, 2);
    // alpha links beta and beta links alpha: one relation, one edge. Counting
    // both directions (and every mention) gave the layout two springs pulling
    // the same pair, which is what crushed it in a large vault.
    assert_eq!(index.stats.edges, 1);
    assert_eq!(index.stats.unresolved, 1);
    assert_eq!(index.stats.tasks, 2);
    assert_eq!(index.stats.done_tasks, 1);
    assert!(index.nodes.iter().any(|n| !n.resolved && n.name == "ghost"));

    let beta = resolve_note(&index, &root, "beta").expect("bare name resolves");
    assert_eq!(index.backlinks.get(beta.as_str()).map(|v| v.len()), Some(1));
    assert_eq!(resolve_note(&index, &root, "sub/beta.md").expect("relative resolves"), beta);
    assert_eq!(resolve_note(&index, &root, "beta.md").expect("suffix resolves"), beta);
    assert_eq!(resolve_note(&index, &root, &beta).expect("absolute resolves"), beta);
    assert!(resolve_note(&index, &root, "nope").is_none());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn index_skips_junk_dirs_and_accepts_uppercase_extension() {
    let root = temp_vault("junk");
    write(&root.join("notes.md"), "hi");
    write(&root.join(".git").join("x.md"), "junk");
    write(&root.join(".obsidian").join("y.md"), "junk");
    write(&root.join(".trash").join("z.md"), "junk");
    write(&root.join("node_modules").join("w.md"), "junk");
    write(&root.join("UPPER.MD"), "hi there");
    let index = build_index(&root);
    assert_eq!(index.stats.notes, 2);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn freshness_probe_detects_new_files() {
    let root = temp_vault("fresh");
    write(&root.join("a.md"), "one");
    let state = AppState::default();
    let first = index_for(&root, &state.store, false).unwrap();
    assert!(is_fresh(&root, &first));
    std::thread::sleep(std::time::Duration::from_millis(30));
    write(&root.join("b.md"), "two");
    assert!(!is_fresh(&root, &first));
    let second = index_for(&root, &state.store, false).unwrap();
    assert_eq!(second.stats.notes, 2);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn cache_is_reused_when_clean_and_forced_rebuild_after_write() {
    let root = temp_vault("cache");
    write(&root.join("a.md"), "one");
    let state = AppState::default();
    let first = index_for(&root, &state.store, false).unwrap();
    assert_eq!(first.stats.notes, 1);
    let again = index_for(&root, &state.store, false).unwrap();
    assert_eq!(first.stats.notes, again.stats.notes);
    assert_eq!(first.generated_ms, again.generated_ms);
    // A warm hit hands out the same index; it must not deep-copy the vault.
    assert!(Arc::ptr_eq(&first, &again), "warm hit deep-cloned the index");
    fs::write(root.join("c.md"), "three").unwrap();
    mark_changed(&state.store.changes);
    let third = index_for(&root, &state.store, false).unwrap();
    assert_eq!(third.stats.notes, 2);
    // A rebuild hands out a new index. (Comparing generated_ms here was
    // flaky: a fast rebuild lands in the same millisecond.)
    assert!(!Arc::ptr_eq(&first, &third), "dirty vault was not rebuilt");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn frontmatter_is_split_only_when_it_opens_the_note() {
    let (fm, body) = split_frontmatter("---\ntags: a\n---\n# Title\n");
    assert_eq!(fm, Some("tags: a\n"));
    assert_eq!(body, "# Title\n");
    let (fm, body) = split_frontmatter("\u{feff}---\r\ntitle: x\r\n...\r\nbody");
    assert_eq!(fm, Some("title: x\r\n"));
    assert_eq!(body, "body");
    // Not at the top, or never closed: ordinary Markdown.
    assert_eq!(split_frontmatter("text\n---\ntags: a\n---\n").0, None);
    assert_eq!(split_frontmatter("---\ntags: a\nno end\n").0, None);
    assert_eq!(split_frontmatter("--- \n").0, None);
}

#[test]
fn frontmatter_tags_in_every_common_shape() {
    assert_eq!(frontmatter_tags("tags: daily"), vec!["daily"]);
    assert_eq!(frontmatter_tags("tags: a, b c"), vec!["a", "b", "c"]);
    assert_eq!(frontmatter_tags("tags: [Work, \"#Project/Alpha\", 'x']"), vec!["work", "project/alpha", "x"]);
    assert_eq!(
        frontmatter_tags("title: t\ntags:\n  - one\n  - \"two\"\n\n- three\nauthor: me"),
        vec!["one", "two", "three"]
    );
    assert_eq!(frontmatter_tags("Tag: solo"), vec!["solo"]);
    // Nested keys, other keys, numbers and junk are not tags.
    assert!(frontmatter_tags("meta:\n  tags: nested").is_empty());
    assert!(frontmatter_tags("title: tags are here").is_empty());
    // A list item is one tag or none: "two words" is one item with a space in it.
    assert_eq!(frontmatter_tags("tags: [2024, ok, \"two words\"]"), vec!["ok"]);
    assert_eq!(frontmatter_tags("tags: a!b, c"), vec!["c"]);
}

#[test]
fn inline_tags_follow_the_preview_rule() {
    let body = "# Heading\nA #Tag and (#paren) and #nested/deep-tag_1.\n\
                url https://x.com/#frag, [[Note#Section]], #123 issue, mid#word\n\
                `#code` but #after-code\n```\n#in-fence\n```\n~~~\n#also-fenced\n~~~\n#back";
    assert_eq!(inline_tags(body), vec!["tag", "paren", "nested/deep-tag_1", "after-code", "back"]);
    assert_eq!(inline_tags("#café #日本"), vec!["café", "日本"]);
}

#[test]
fn note_tags_merge_frontmatter_and_body_and_the_index_counts_notes() {
    let root = temp_vault("tags");
    write(&root.join("a.md"), "---\ntags: [work, idea]\n---\nBody #Idea #idea #later\n");
    write(&root.join("b.md"), "Just #work here, and #work again.\n");
    write(&root.join("c.md"), "---\ntitle: no tags\n---\n# Plain\n");
    let index = build_index(&root);
    let a = index.files.iter().find(|f| f.name == "a.md").unwrap();
    assert_eq!(a.tags, vec!["idea", "later", "work"]);
    let c = index.files.iter().find(|f| f.name == "c.md").unwrap();
    assert!(c.tags.is_empty());
    let counts: Vec<(&str, usize)> = index.tags.iter().map(|t| (t.tag.as_str(), t.count)).collect();
    assert_eq!(counts, vec![("work", 2), ("idea", 1), ("later", 1)]);
    assert_eq!(index.stats.tags, 3);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn edit_stamped_at_scan_start_marks_the_index_stale() {
    let root = temp_vault("race");
    write(&root.join("a.md"), "one");
    let index = build_index(&root);
    assert!(is_fresh(&root, &index));
    // An edit landing in the same millisecond the scan began may have been
    // written after the scan read the file: it must not count as fresh.
    let stamp = UNIX_EPOCH + std::time::Duration::from_millis(index.scan_started_ms);
    fs::File::options().write(true).open(root.join("a.md")).unwrap().set_modified(stamp).unwrap();
    assert!(!is_fresh(&root, &index), "same-millisecond edit was treated as fresh");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn an_outside_rename_that_keeps_the_mtime_is_seen() {
    let root = temp_vault("rename-mtime");
    write(&root.join("Alpha.md"), "a");
    write(&root.join("Beta.md"), "b");
    backdate(&root.join("Alpha.md"), 60_000);
    backdate(&root.join("Beta.md"), 60_000);
    let state = AppState::default();
    let first = index_for(&root, &state.store, false).unwrap();
    // fs::rename keeps the mtime and the count; no watcher event is sent here.
    fs::rename(root.join("Alpha.md"), root.join("Renamed.md")).unwrap();
    assert!(!is_fresh(&root, &first), "a rename with the same mtime looked fresh");
    let second = index_for(&root, &state.store, false).unwrap();
    let names: Vec<&str> = second.files.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(names, vec!["Beta.md", "Renamed.md"]);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_delete_plus_a_create_that_keeps_the_count_is_seen() {
    let root = temp_vault("swap");
    write(&root.join("Alpha.md"), "a");
    backdate(&root.join("Alpha.md"), 60_000);
    let state = AppState::default();
    let first = index_for(&root, &state.store, false).unwrap();
    fs::remove_file(root.join("Alpha.md")).unwrap();
    write(&root.join("Gamma.md"), "g");
    backdate(&root.join("Gamma.md"), 60_000);
    let second = index_for(&root, &state.store, false).unwrap();
    assert!(!Arc::ptr_eq(&first, &second));
    assert_eq!(second.files[0].name, "Gamma.md");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_change_during_a_scan_is_not_cleared_by_that_scan() {
    let root = temp_vault("mid-scan");
    write(&root.join("Alpha.md"), "a");
    backdate(&root.join("Alpha.md"), 60_000);
    let state = AppState::default();
    // A scan reads the counter (0), a change lands while it runs (counter 1),
    // and the scan finishes and is cached with the value it started from.
    let during = Arc::new(build_index_at(&root, state.store.changes.current()));
    mark_changed(&state.store.changes);
    *state.store.cache.lock().unwrap() = Some(during.clone());
    // The finished scan did not clear anything: the next request builds again.
    let next = index_for(&root, &state.store, false).unwrap();
    assert!(!Arc::ptr_eq(&during, &next), "a change during the scan was forgotten");
    assert_eq!(next.generation, 1);
    // And now it is fresh: no further change, same files.
    assert!(Arc::ptr_eq(&next, &index_for(&root, &state.store, false).unwrap()));
    // An older build that finishes last does not replace the newer one.
    keep_newest(&mut state.store.cache.lock().unwrap(), Arc::new(build_index_at(&root, 0)));
    assert_eq!(state.store.cache.lock().unwrap().as_ref().unwrap().generation, 1);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn the_index_links_a_partial_path_and_prefers_the_root_note() {
    let root = temp_vault("link-index");
    write(&root.join("Gamma.md"), "root gamma");
    write(&root.join("Projects/Gamma.md"), "project gamma");
    write(&root.join("Hub.md"), "[[Gamma]] [[Projects/Gamma#Plan|Work]] [[Projects/Gamma.md]]");
    let index = build_index(&root);
    let at = |rel: &str| root.join(rel).to_string_lossy().to_string();
    assert_eq!(index.backlinks.get(at("Gamma.md").as_str()).map(|b| b.len()), Some(1));
    // Two ways of naming the same note from the same note is one backlink, not
    // two: the panel is a list of sources, not a tally of mentions.
    assert_eq!(index.backlinks.get(at("Projects/Gamma.md").as_str()).map(|b| b.len()), Some(1));
    assert_eq!(index.stats.unresolved, 0);
    fs::remove_dir_all(&root).ok();
}
