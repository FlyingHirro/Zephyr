use super::*;
use std::sync::atomic::AtomicU64;

/// The watcher, on a real folder: reading the vault the way the app does
/// (index scan, freshness probe, canvas list, opening a note, its disk state)
/// is not a change, and every kind of write is. notify reports opens on Linux;
/// counting them made every index scan announce the next one, forever, and
/// the graph never stopped moving.
#[test]
fn the_watcher_counts_writes_and_not_reads() {
    let root = temp_vault("watch-reads").canonicalize().unwrap();
    for i in 0..5 {
        write(&root.join(format!("N{i}.md")), &format!("# N{i}\n[[N0]]\n"));
    }
    write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
    let counted = Arc::new(AtomicU64::new(0));
    let tally = counted.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if counts_as_change(&res) {
            tally.fetch_add(1, Ordering::SeqCst);
        }
    })
    .unwrap();
    watcher.watch(&root, RecursiveMode::Recursive).unwrap();
    let settle = || thread::sleep(Duration::from_millis(400));
    let take = || {
        settle();
        counted.swap(0, Ordering::SeqCst)
    };
    settle();
    counted.store(0, Ordering::SeqCst);

    let index = build_index(&root);
    assert!(is_fresh(&root, &index));
    list_canvas_in(&root).unwrap();
    read_content_at(&root.join("N1.md")).unwrap();
    disk_state_at(&root.join("N1.md"));
    read_canvas_at(root.join("Board.canvas").to_string_lossy().to_string()).unwrap();
    assert_eq!(take(), 0, "reading the vault counted as a change");

    let store = Store::default();
    *store.vault.lock().unwrap() = Some(root.clone());
    let rev = revision_of(&fs::read(root.join("N1.md")).unwrap());
    save_at(&store, &root.join("N1.md"), "# N1\nedited\n", Some(&rev)).unwrap();
    assert!(take() > 0, "a save was not seen");
    fs::write(root.join("Outside.md"), "made elsewhere\n").unwrap();
    assert!(take() > 0, "an outside create was not seen");
    fs::OpenOptions::new().append(true).open(root.join("N2.md")).unwrap().write_all(b"more\n").unwrap();
    assert!(take() > 0, "an outside append was not seen");
    fs::rename(root.join("N3.md"), root.join("N3b.md")).unwrap();
    assert!(take() > 0, "a rename was not seen");
    fs::remove_file(root.join("N4.md")).unwrap();
    assert!(take() > 0, "a delete was not seen");
    assert!(counts_as_change(&Err(notify::Error::generic("queue overflow"))), "an error is a change we could not see");
    drop(watcher);
    fs::remove_dir_all(&root).ok();
}

/// The index without its timings, as the page sees it.
fn seen(index: &VaultIndex) -> serde_json::Value {
    let mut v = serde_json::to_value(index).unwrap();
    let obj = v.as_object_mut().unwrap();
    obj.remove("generated_ms");
    obj.remove("generation");
    obj["stats"].as_object_mut().unwrap().remove("rebuild_ms");
    v
}

/// P4.1: with the watcher feeding the change log, a save, an outside edit and an
/// outside create are each applied to the cached index without a scan (the scan
/// start it carries stays the first one), and the result is what a scan finds.
/// A folder renamed outside is a scan.
#[test]
fn the_watcher_feeds_the_index_the_paths_that_changed() {
    let root = temp_vault("watch-index").canonicalize().unwrap();
    for i in 0..5 {
        write(&root.join(format!("N{i}.md")), &format!("# N{i}\n[[N0]] #t{i}\n- [ ] task {i}\n"));
    }
    write(&root.join("Sub/Inner.md"), "[[N1]]\n");
    let store = Store::default();
    *store.vault.lock().unwrap() = Some(root.clone());
    let changes = store.changes.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        log_event(&changes, &res);
    })
    .unwrap();
    watcher.watch(&root, RecursiveMode::Recursive).unwrap();
    *store.watched.lock().unwrap() = Some((root.clone(), now_ms()));
    let settle = || thread::sleep(Duration::from_millis(300));
    settle();

    let first = index_for(&root, &store, false).unwrap();
    let check = |what: &str, scanned: bool| {
        settle();
        let index = index_for(&root, &store, false).unwrap();
        assert_eq!(index.scan_started_ms != first.scan_started_ms, scanned, "{what}: scanned?");
        assert_eq!(seen(&index), seen(&build_index(&root)), "{what}");
    };

    let rev = revision_of(&fs::read(root.join("N1.md")).unwrap());
    save_at(&store, &root.join("N1.md"), "# N1\n[[N2]] [[Ghost]] #new\n- [x] done\n", Some(&rev)).unwrap();
    check("a save", false);
    fs::write(root.join("N2.md"), "outside edit [[N3]]\n").unwrap();
    check("an outside edit", false);
    fs::write(root.join("N5.md"), "made elsewhere [[N1]]\n").unwrap();
    check("an outside create", false);
    fs::remove_file(root.join("N4.md")).unwrap();
    check("an outside delete", false);
    fs::rename(root.join("Sub"), root.join("Moved")).unwrap();
    check("a folder renamed outside", true);
    drop(watcher);
    fs::remove_dir_all(&root).ok();
}

/// Without a watcher the log only holds Zephyr's own writes: an index updated from
/// it still has to pass the stat walk, so an outside edit is not missed.
#[test]
fn without_a_watcher_an_outside_edit_is_still_seen() {
    let root = temp_vault("unwatched-index");
    write(&root.join("A.md"), "[[B]]\n");
    write(&root.join("B.md"), "plain\n");
    let store = Store::default();
    *store.vault.lock().unwrap() = Some(root.clone());
    thread::sleep(Duration::from_millis(5));
    index_for(&root, &store, false).unwrap();
    thread::sleep(Duration::from_millis(5));
    fs::write(root.join("B.md"), "outside [[A]] #seen\n").unwrap();
    let rev = revision_of(&fs::read(root.join("A.md")).unwrap());
    save_at(&store, &root.join("A.md"), "[[B]] again\n", Some(&rev)).unwrap();
    let index = index_for(&root, &store, false).unwrap();
    assert_eq!(seen(&index), seen(&build_index(&root)));
    assert!(index.tags.iter().any(|t| t.tag == "seen"), "the outside edit is in the index");
    fs::remove_dir_all(&root).ok();
}
