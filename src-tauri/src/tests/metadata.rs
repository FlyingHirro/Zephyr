use super::*;

#[test]
fn frontmatter_fields_fold_lists_and_drop_tags() {
    let fields = frontmatter_fields(
        "status: doing\nowner:\n  - Ada\n  - Grace\ntags: work, deep\nnote: \"long\"\n  continues here\n",
    );
    assert_eq!(fields[0].key, "status");
    assert_eq!(fields[0].value, "doing");
    assert_eq!(fields[1].key, "owner");
    assert_eq!(fields[1].value, "Ada, Grace");
    assert_eq!(fields[2].key, "note");
    assert_eq!(fields[2].value, "\"long\", continues here", "quotes stay, exactly as the preview shows them");
    assert_eq!(fields.len(), 3, "tags belongs to the tag column, not a column of its own");
}

#[test]
fn metadata_rows_describe_every_note() {
    let root = temp_vault("meta");
    write(&root.join("Journal.md"), "---\nstatus: done\n---\nBody body\n");
    write(
        &root.join("Projects/Deep/Nested.md"),
        "---\nstatus: idea\ntags: #deep\n---\nNested body\n- [ ] 📅 2026-12-11 Dig\n",
    );
    write(&root.join("Alpha.md"), "# Alpha\nplain note, no frontmatter\n");
    write(&root.join("Projects/Beta.md"), "---\nowner: ada\n---\n- [x] 📅 2026-01-02 Shipped\n");
    write(&root.join("Gamma.md"), "---\nstatus: idea\n---\n- [ ] Dig deeper\n");
    let state = AppState::default();
    let cache = metadata_for(&root, &state, false).unwrap();
    let row = |name: &str| cache.rows.iter().find(|r| r.name == name).expect("row").clone();
    assert_eq!(cache.rows.len(), 5);
    assert_eq!(row("Journal.md").folder, "");
    assert_eq!(row("Journal.md").fields[0].value, "done");
    assert_eq!(row("Journal.md").words, 6, "frontmatter counts as words, as the stats do");
    assert_eq!(row("Alpha.md").fields, Vec::<MetaField>::new(), "no frontmatter, no columns");
    let nested = row("Nested.md");
    assert_eq!(nested.folder, "Projects/Deep");
    assert_eq!(nested.tags, vec!["deep".to_string()]);
    assert_eq!(nested.open_tasks, 1);
    assert_eq!(nested.done_tasks, 0);
    let beta = row("Beta.md");
    assert_eq!(beta.folder, "Projects");
    assert_eq!(beta.done_tasks, 1);
    assert_eq!(beta.open_tasks, 0);
    assert_eq!(rows_in_folder(&cache.rows, "Projects").len(), 2, "the folder and its subfolder");
    assert_eq!(rows_in_folder(&cache.rows, "Projects/Deep").len(), 1);
    // Writing a note invalidates the rows, because the index behind them rebuilds.
    fs::write(root.join("Journal.md"), "---\nstatus: open\n---\nBody\n").unwrap();
    let rebuilt = metadata_for(&root, &state, false).unwrap();
    assert!(!Arc::ptr_eq(&cache, &rebuilt));
    assert_eq!(rebuilt.rows.iter().find(|r| r.name == "Journal.md").unwrap().fields[0].value, "open");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn metadata_view_reads_a_large_vault_in_one_go() {
    let root = std::env::temp_dir().join(format!("zephyr-meta-{}-{}", std::process::id(), now_ms()));
    for i in 0..900 {
        let folder = if i % 3 == 0 { "Projects" } else { "" };
        let body = format!("---\nstatus: step{}\nowner: ada\ntags: work\n---\nNote {i}\n", i % 4);
        write(&root.join(folder).join(format!("Note{i}.md")), &body);
    }
    let state = AppState::default();
    let started = Instant::now();
    let cache = metadata_for(&root, &state, false).unwrap();
    let ms = started.elapsed().as_millis();
    assert_eq!(cache.rows.len(), 900);
    assert!(cache.rows.iter().all(|r| r.fields.len() == 2), "tags is not a column");
    assert_eq!(rows_in_folder(&cache.rows, "Projects").len(), 300);
    assert!(ms < 600, "the database view crawled: {ms}ms");
    assert!(Arc::ptr_eq(&cache, &metadata_for(&root, &state, false).unwrap()));
    fs::remove_dir_all(&root).ok();
}

/// Two scans can start in the same millisecond at the same generation (a write
/// with no watcher, then two quick requests). The rows belong to the index they
/// were made from, not to its timestamps: a different index is different rows.
#[test]
fn metadata_rows_follow_their_index_not_its_timestamps() {
    let root = temp_vault("meta-identity");
    write(&root.join("Journal.md"), "---\nstatus: done\n---\nBody\n");
    let state = AppState::default();
    let before = metadata_for(&root, &state, false).unwrap();
    let held = index_for(&root, &state.store, false).unwrap();
    write(&root.join("Journal.md"), "---\nstatus: open\n---\nBody\n");
    // A rebuild that happens to carry the same scan start and generation.
    // Written "before" that scan, so the probe finds it fresh.
    let past = UNIX_EPOCH + std::time::Duration::from_millis(held.scan_started_ms - 1000);
    fs::File::options().write(true).open(root.join("Journal.md")).unwrap().set_modified(past).unwrap();
    let mut same_stamps = build_index_at(&root, held.generation);
    same_stamps.scan_started_ms = held.scan_started_ms;
    *state.store.cache.lock().unwrap() = Some(Arc::new(same_stamps));
    let after = metadata_for(&root, &state, false).unwrap();
    assert_eq!(after.rows[0].fields[0].value, "open", "rows from the old index were handed out");
    assert!(!Arc::ptr_eq(&before, &after));
    fs::remove_dir_all(&root).ok();
}
