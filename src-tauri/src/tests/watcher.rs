use super::*;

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
