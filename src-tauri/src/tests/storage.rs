use super::*;

#[test]
fn revisions_come_from_the_bytes_not_the_clock() {
    assert_eq!(revision_of(b"hello"), revision_of(b"hello"));
    assert_ne!(revision_of(b"hello"), revision_of(b"hell o"));
    assert_ne!(revision_of(b"hello"), revision_of(b"helloo"));
    assert!(revision_of(b"").starts_with("v0-"));
    assert_eq!(revision_of(b"hello").len(), 3 + 16 + 1 + 16);
}

#[test]
fn a_save_checks_the_version_it_thinks_it_read() {
    let root = temp_vault("guarded");
    let note = root.join("Alpha.md");
    write(&note, "one\n");
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    let mine = "two\n";
    let saved = save_at(&state.store, &note, mine, Some(&revision_of(b"one\n"))).unwrap();
    assert_eq!(saved.status, "saved");
    assert_eq!(saved.revision, revision_of(mine.as_bytes()));
    assert_eq!(fs::read_to_string(&note).unwrap(), mine);

    // Something else rewrote the file: the save is refused, the draft is kept.
    fs::write(&note, "three\n").unwrap();
    let clash = save_at(&state.store, &note, "four\n", Some(&revision_of(mine.as_bytes()))).unwrap();
    assert_eq!(clash.status, "conflict");
    assert_eq!(clash.disk_revision.as_deref(), Some(revision_of(b"three\n").as_str()));
    assert_eq!(clash.disk_content.as_deref(), Some("three\n"));
    assert_eq!(fs::read_to_string(&note).unwrap(), "three\n");
    let journaled = journal_read_at(&vault, &note).unwrap().expect("draft kept");
    assert_eq!(journaled.content, "four\n");

    // A deliberate overwrite of *different* bytes does not erase a kept draft
    // (B91): the journal holds "four\n", the save lands "five\n" — the entry
    // stays until the draft's own bytes reach the disk or the user discards it.
    let forced = save_at(&state.store, &note, "five\n", None).unwrap();
    assert_eq!(forced.status, "saved");
    let kept = journal_read_at(&vault, &note).unwrap().expect("the kept draft survives an unrelated save");
    assert_eq!(kept.content, "four\n");
    assert_eq!(fs::read_to_string(&note).unwrap(), "five\n");

    // Same bytes as the disk: reported as saved without touching anything.
    let noop = save_at(&state.store, &note, "five\n", Some(&revision_of(b"five\n"))).unwrap();
    assert_eq!(noop.status, "saved");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn an_unrelated_save_does_not_erase_a_kept_draft() {
    let root = temp_vault("journal-kept");
    let note = root.join("Alpha.md");
    write(&note, "one\n");
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    // A save that could not land kept the draft in the journal.
    journal_write(&vault, &note, "the draft\n", "disk changed").unwrap();
    // An ordinary save of other text lands: the draft must stay (B91).
    let saved = save_at(&state.store, &note, "other text\n", Some(&revision_of(b"one\n"))).unwrap();
    assert_eq!(saved.status, "saved");
    let kept = journal_read_at(&vault, &note).unwrap().expect("the draft was erased by an unrelated save");
    assert_eq!(kept.content, "the draft\n");
    // A save of the draft's own bytes lands it on disk: now the entry goes.
    let landed = save_at(&state.store, &note, "the draft\n", Some(&revision_of(b"other text\n"))).unwrap();
    assert_eq!(landed.status, "saved");
    assert!(
        journal_read_at(&vault, &note).unwrap().is_none(),
        "the journal clears when the draft's own bytes reach the disk"
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_save_replaces_the_file_and_never_leaves_a_temp_behind() {
    let root = temp_vault("temp-write");
    let note = root.join("Alpha.md");
    write(&note, "one\n");
    #[cfg(unix)]
    std::fs::hard_link(&note, root.join("hard.md")).unwrap();
    let state = vault_state(&root);
    save_at(&state.store, &note, "two\n", Some(&revision_of(b"one\n"))).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // The temp is renamed over the note, so the note's old inode is never
        // deleted: the second name still holds the bytes that were there before,
        // and the note itself points at the new ones.
        assert_eq!(fs::read_to_string(&note).unwrap(), "two\n");
        assert_eq!(fs::read_to_string(root.join("hard.md")).unwrap(), "one\n");
        assert_eq!(fs::metadata(&note).unwrap().nlink(), 1);
        assert_eq!(fs::metadata(root.join("hard.md")).unwrap().nlink(), 1);
    }
    let leftovers: Vec<String> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.starts_with(".zephyr-"))
        .collect();
    assert_eq!(leftovers, Vec::<String>::new(), "temporary files left behind");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_save_to_a_vanished_file_does_not_create_one() {
    let root = temp_vault("vanished");
    let note = root.join("Alpha.md");
    write(&note, "one\n");
    let state = vault_state(&root);
    fs::remove_file(&note).unwrap();
    let gone = save_at(&state.store, &note, "two\n", Some(&revision_of(b"one\n"))).unwrap();
    assert_eq!(gone.status, "missing");
    assert!(!note.exists(), "Zephyr recreated a file the user deleted");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_new_file_is_created_exclusively() {
    let root = temp_vault("create");
    let note = root.join("New.md");
    let state = vault_state(&root);
    let made = create_at(&state.store, &note, "fresh\n").unwrap();
    assert_eq!(made.status, "created");
    assert_eq!(fs::read_to_string(&note).unwrap(), "fresh\n");
    assert!(create_at(&state.store, &note, "clobbered\n").is_err());
    assert_eq!(fs::read_to_string(&note).unwrap(), "fresh\n", "an existing file was overwritten");
    // A folder that does not exist yet is made, not escaped.
    let nested = root.join("Deep/Newer.md");
    assert_eq!(create_at(&state.store, &nested, "x\n").unwrap().status, "created");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_delete_moves_the_file_to_the_trash_the_index_skips() {
    let root = temp_vault("trash");
    write(&root.join("Alpha.md"), "one\n");
    write(&root.join("Beta.md"), "two\n");
    let vault = root.canonicalize().unwrap();
    assert_eq!(build_index(&vault).stats.notes, 2);
    let trashed = move_to_trash(&vault, &vault.join("Alpha.md")).unwrap();
    assert_eq!(trashed.file_name().unwrap().to_string_lossy(), "Alpha.md");
    assert!(!vault.join("Alpha.md").exists());
    assert_eq!(fs::read_to_string(&trashed).unwrap(), "one\n", "the bytes are recoverable");
    assert_eq!(build_index(&vault).stats.notes, 1, ".trash is not vault content");
    // Deleting the same name twice does not overwrite the first copy.
    write(&root.join("Alpha.md"), "three\n");
    let again = move_to_trash(&vault, &vault.join("Alpha.md")).unwrap();
    assert_eq!(again.file_name().unwrap().to_string_lossy(), "Alpha.md~2");
    assert_eq!(fs::read_to_string(&trashed).unwrap(), "one\n");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn the_trash_keeps_the_folder_a_note_was_deleted_from() {
    let root = temp_vault("trash-tree");
    write(&root.join("Projects/Alpha.md"), "projects\n");
    write(&root.join("Archive/Alpha.md"), "archive\n");
    write(&root.join("Alpha.md"), "root\n");
    let vault = root.canonicalize().unwrap();
    let a = move_to_trash(&vault, &vault.join("Projects/Alpha.md")).unwrap();
    let b = move_to_trash(&vault, &vault.join("Archive/Alpha.md")).unwrap();
    let c = move_to_trash(&vault, &vault.join("Alpha.md")).unwrap();
    // Same name, three folders: three places in the trash, none renamed.
    assert_eq!(a, vault.join(".trash/Projects/Alpha.md"));
    assert_eq!(b, vault.join(".trash/Archive/Alpha.md"));
    assert_eq!(c, vault.join(".trash/Alpha.md"));
    assert_eq!(fs::read_to_string(&a).unwrap(), "projects\n");
    assert_eq!(fs::read_to_string(&b).unwrap(), "archive\n");
    // A second delete from the same folder keeps the first copy.
    write(&vault.join("Projects/Alpha.md"), "again\n");
    let d = move_to_trash(&vault, &vault.join("Projects/Alpha.md")).unwrap();
    assert_eq!(d, vault.join(".trash/Projects/Alpha.md~2"));
    assert_eq!(fs::read_to_string(&a).unwrap(), "projects\n");
    assert_eq!(fs::read_to_string(&d).unwrap(), "again\n");
    // Nothing outside the vault, and nothing already in the trash, goes in.
    assert!(move_to_trash(&vault, &root.parent().unwrap().join("elsewhere.md")).is_err());
    assert!(move_to_trash(&vault, &a).is_err(), "the trash is not trashed into itself");
    assert_eq!(fs::read_to_string(&a).unwrap(), "projects\n");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_trash_name_taken_while_moving_is_never_overwritten() {
    // The move itself refuses an existing target, so a file that appears in
    // the trash between the check and the move survives.
    let root = temp_vault("trash-race");
    write(&root.join("Alpha.md"), "new\n");
    let vault = root.canonicalize().unwrap();
    write(&vault.join(".trash/Alpha.md"), "old\n");
    assert!(matches!(
        move_no_clobber(&vault.join("Alpha.md"), &vault.join(".trash/Alpha.md")),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists
    ));
    assert_eq!(fs::read_to_string(vault.join(".trash/Alpha.md")).unwrap(), "old\n");
    assert_eq!(fs::read_to_string(vault.join("Alpha.md")).unwrap(), "new\n");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn disk_state_and_note_reads_report_the_version_without_guessing() {
    let root = temp_vault("disk-state");
    write(&root.join("Crlf.md"), "a\r\nb\r\n");
    let hit = disk_state_at(&root.join("Crlf.md"));
    assert!(hit.exists);
    assert_eq!(hit.revision, revision_of("a\r\nb\r\n".as_bytes()));
    assert_eq!(hit.bytes, 6);
    let miss = disk_state_at(&root.join("Ghost.md"));
    assert!(!miss.exists);
    assert_eq!(miss.revision, "");
    let crlf = read_content_at(&root.join("Crlf.md")).unwrap();
    assert_eq!(crlf.eol, "crlf");
    assert!(crlf.final_newline);
    write(&root.join("Lf.md"), "a\nb");
    let lf = read_content_at(&root.join("Lf.md")).unwrap();
    assert_eq!(lf.eol, "lf");
    assert!(!lf.final_newline);
    assert!(read_content_at(&root.join("Ghost.md")).is_err());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn vault_scope_allows_inside_and_refuses_outside() {
    let root = temp_vault("scope");
    write(&root.join("a.md"), "one");
    let vault = root.canonicalize().unwrap();
    // Existing note, the vault itself, and a note in a folder not yet made.
    assert!(inside_vault(&vault, &root.join("a.md")).is_ok());
    assert!(inside_vault(&vault, &root).is_ok());
    assert!(inside_vault(&vault, &root.join("New/Folder/b.md")).is_ok());
    // Escapes: parent segments, a sibling folder, relative paths.
    assert!(inside_vault(&vault, &root.join("../x.md")).is_err());
    assert!(inside_vault(&vault, &root.join("sub/../../x.md")).is_err());
    assert!(inside_vault(&vault, &std::env::temp_dir().join("elsewhere.md")).is_err());
    assert!(inside_vault(&vault, Path::new("a.md")).is_err());
    let sibling = PathBuf::from(format!("{}-sibling", root.display()));
    assert!(inside_vault(&vault, &sibling.join("x.md")).is_err(), "prefix match is not containment");
    fs::remove_dir_all(&root).ok();
}

#[cfg(unix)]
#[test]
fn vault_scope_refuses_symlinks_that_lead_outside() {
    let root = temp_vault("symlink");
    let outside = temp_vault("symlink-outside");
    let vault = root.canonicalize().unwrap();
    std::os::unix::fs::symlink(&outside, root.join("out")).unwrap();
    std::os::unix::fs::symlink(outside.join("missing.md"), root.join("dangling.md")).unwrap();
    assert!(inside_vault(&vault, &root.join("out/x.md")).is_err());
    assert!(inside_vault(&vault, &root.join("dangling.md")).is_err());
    fs::remove_dir_all(&root).ok();
    fs::remove_dir_all(&outside).ok();
}

#[test]
fn open_external_refuses_non_web_links() {
    for url in [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/html,x",
        "/usr/bin/xterm",
        "https://example.com/ --flag",
        "https://example.com/\nx",
        "-https://x",
    ] {
        assert!(open_external(url.to_string()).is_err(), "{url:?} was accepted");
    }
}

#[test]
fn rename_refuses_dot_only_names() {
    let root = temp_vault("dots");
    write(&root.join("a.md"), "one");
    let dirty = Changes::default();
    let path = root.join("a.md").to_string_lossy().to_string();
    assert!(rename_note_at(path.clone(), "..".into(), &dirty).is_err());
    assert!(rename_note_at(path, "...".into(), &dirty).is_err());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn rename_note_keeps_an_explicit_extension() {
    let root = temp_vault("rename-ext");
    write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
    write(&root.join("Note.md"), "hi");
    let state = AppState::default();
    let canvas = rename_note_at(
        root.join("Board.canvas").to_string_lossy().to_string(),
        "Plan.canvas".to_string(),
        &state.store.changes,
    )
    .unwrap();
    assert_eq!(Path::new(&canvas).file_name().unwrap().to_string_lossy(), "Plan.canvas");
    let note =
        rename_note_at(root.join("Note.md").to_string_lossy().to_string(), "Renamed".to_string(), &state.store.changes)
            .unwrap();
    assert_eq!(Path::new(&note).file_name().unwrap().to_string_lossy(), "Renamed.md");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_rename_keeps_the_documents_type_and_the_dots_in_its_title() {
    let root = temp_vault("rename-dots");
    write(&root.join("Alpha.md"), "a");
    write(&root.join("Taken.md"), "t");
    write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
    let state = AppState::default();
    let at = |name: &str| root.join(name).to_string_lossy().to_string();

    // A dot in the title is not an extension: the note stays a note, in the tree.
    let renamed = rename_note_at(at("Alpha.md"), "Release 1.2".into(), &state.store.changes).unwrap();
    assert_eq!(renamed, at("Release 1.2.md"));
    assert!(!root.join("Alpha.md").exists(), "the old path is gone");
    assert!(!root.join("Release 1.2").exists(), "no extension-less file was made");
    let index = build_index(&root);
    assert!(index.files.iter().any(|f| f.path == renamed), "the renamed note is still indexed");

    // Typing the note's own extension is the same rename.
    let again = rename_note_at(renamed.clone(), "Release 1.3.MD".into(), &state.store.changes).unwrap();
    assert_eq!(again, at("Release 1.3.md"));

    // A note never becomes a canvas, nor a canvas a note.
    let err = rename_note_at(again.clone(), "Plan.canvas".into(), &state.store.changes).unwrap_err();
    assert!(err.contains("cannot become a canvas"), "{err}");
    assert!(root.join("Release 1.3.md").exists());
    let err = rename_note_at(at("Board.canvas"), "Plan.md".into(), &state.store.changes).unwrap_err();
    assert!(err.contains("cannot become a note"), "{err}");
    let board = rename_note_at(at("Board.canvas"), "Plan v2".into(), &state.store.changes).unwrap();
    assert_eq!(board, at("Plan v2.canvas"));

    // A collision changes nothing.
    let err = rename_note_at(again.clone(), "Taken".into(), &state.store.changes).unwrap_err();
    assert!(err.contains("already exists"), "{err}");
    assert_eq!(fs::read_to_string(root.join("Taken.md")).unwrap(), "t");
    assert!(root.join("Release 1.3.md").exists(), "the old name survives a refused rename");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn the_journal_is_not_vault_content_and_holds_one_draft_per_file() {
    assert!(IGNORED_DIRS.contains(&JOURNAL_DIR));
    assert!(IGNORED_DIRS.contains(&".trash"));
    assert!(is_ignored(Path::new("/v/.zephyr-journal")));
    let root = temp_vault("journal-scope");
    write(&root.join("Alpha.md"), "one\n");
    let vault = root.canonicalize().unwrap();
    journal_write(&vault, &vault.join("Alpha.md"), "draft\n", "disk changed").unwrap();
    assert_eq!(build_index(&vault).stats.notes, 1, "the journal leaked into the index");
    assert_eq!(collect_md_files(&vault).len(), 1, "the journal folder looked like notes");
    let listed = journal_entries(&vault);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].content, "draft\n");
    assert!(journal_path(&vault, &vault.join("Alpha.md")).unwrap().ends_with("Alpha.md.zjournal"));
    journal_clear(&vault, &vault.join("Alpha.md"));
    assert!(journal_read_at(&vault, &vault.join("Alpha.md")).unwrap().is_none());
    let err =
        journal_write(&vault, &vault.join("Alpha.md"), &"x".repeat(JOURNAL_MAX_BYTES + 1), "too big").unwrap_err();
    assert!(err.contains("too big to journal"), "{err}");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn recovery_drafts_mirror_the_vault_layout() {
    // `Projects/Gamma.md` and `Projects-Gamma.md` are two documents. Flattening the
    // path gave them one journal entry, so saving one erased the other's draft.
    let root = temp_vault("journal-shape");
    write(&root.join("Projects/Gamma.md"), "nested\n");
    write(&root.join("Projects-Gamma.md"), "flat\n");
    let vault = root.canonicalize().unwrap();
    let nested = vault.join("Projects/Gamma.md");
    let flat = vault.join("Projects-Gamma.md");
    assert_ne!(journal_path(&vault, &nested), journal_path(&vault, &flat));
    journal_write(&vault, &nested, "nested draft\n", "disk changed").unwrap();
    journal_write(&vault, &flat, "flat draft\n", "disk changed").unwrap();
    assert_eq!(journal_entries(&vault).len(), 2, "one entry per document");

    // A save of the flat note's own draft clears its own journal entry and must
    // leave the other alone (B91: a save of different bytes keeps the entry —
    // see an_unrelated_save_does_not_erase_a_kept_draft).
    let state = vault_state(&root);
    assert_eq!(save_at(&state.store, &flat, "flat draft\n", None).unwrap().status, "saved");
    let listed = journal_entries(&vault);
    assert_eq!(listed.len(), 1, "the nested draft vanished: {listed:?}");
    assert_eq!(listed[0].content, "nested draft\n");
    assert!(journal_read_at(&vault, &nested).unwrap().is_some());
    assert!(journal_read_at(&vault, &flat).unwrap().is_none());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_vanished_file_still_keeps_its_draft() {
    let root = temp_vault("vanished-journal");
    let note = root.join("Alpha.md");
    write(&note, "one\n");
    let state = vault_state(&root);
    fs::remove_file(&note).unwrap();
    let gone = save_at(&state.store, &note, "my draft\n", Some(&revision_of(b"one\n"))).unwrap();
    assert_eq!(gone.status, "missing");
    assert!(
        gone.message.as_deref().unwrap().contains(".zephyr-journal"),
        "the answer never said where the draft went: {:?}",
        gone.message
    );
    let vault = root.canonicalize().unwrap();
    let kept = journal_read_at(&vault, &note).unwrap().expect("the draft was thrown away");
    assert_eq!(kept.content, "my draft\n");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_conflict_reports_a_recovery_copy_that_failed() {
    let root = temp_vault("journal-fails");
    let note = root.join("Alpha.md");
    write(&note, "one\n");
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    // The journal entry's own path is a directory, so nothing can be written there.
    fs::create_dir_all(vault.join(JOURNAL_DIR).join("Alpha.md.zjournal")).unwrap();
    let clash = save_at(&state.store, &note, "mine\n", Some(&revision_of(b"other\n"))).unwrap();
    assert_eq!(clash.status, "conflict");
    assert!(
        clash.message.as_deref().unwrap().contains("recovery copy failed"),
        "a swallowed journal error: {:?}",
        clash.message
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_close_only_slips_past_when_the_page_authorised_it() {
    let state = AppState::default();
    assert_eq!(state.close_state.load(Ordering::Acquire), CLOSE_IDLE);
    // First request: deferred to the page.
    assert!(close_deferred(&state));
    assert_eq!(state.close_state.load(Ordering::Acquire), CLOSE_WAITING);
    // The user cancelled the dialog: a second request is deferred too, not waved
    // through the way the old boolean did.
    state.close_state.store(CLOSE_IDLE, Ordering::Release);
    assert!(close_deferred(&state));
    // A failed save is the same story: still idle, still protected.
    state.close_state.store(CLOSE_IDLE, Ordering::Release);
    assert!(close_deferred(&state));
    // Only the close the page resolved and asked for goes through.
    state.close_state.store(CLOSE_AUTHORIZED, Ordering::Release);
    assert!(!close_deferred(&state));
}

/// Opening a vault (the folder picker and the dev server both go through
/// set_vault) puts back a note a pre-0.2.2 Windows save left only in its backup.
#[test]
fn opening_a_vault_recovers_a_note_an_interrupted_save_left_aside() {
    let root = temp_vault("open-recovers");
    write(&root.join(".zephyr-old-Alpha.md"), "old text\n");
    let state = AppState::default();

    set_vault(&state, &root).unwrap();

    assert_eq!(fs::read_to_string(root.join("Alpha.md")).unwrap(), "old text\n");
    assert!(!root.join(".zephyr-old-Alpha.md").exists());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_trashed_file_goes_back_where_it_was_and_never_over_another() {
    let vault = temp_vault("trash-restore").canonicalize().unwrap();
    let state = vault_state(&vault);
    write(&vault.join("Projects/Alpha.md"), "first");
    move_to_trash(&vault, &vault.join("Projects/Alpha.md")).unwrap();
    write(&vault.join("Projects/Alpha.md"), "second");
    move_to_trash(&vault, &vault.join("Projects/Alpha.md")).unwrap();
    let items = list_trash(&vault);
    assert_eq!(items.iter().map(|t| t.item.as_str()).collect::<Vec<_>>(), ["Projects/Alpha.md", "Projects/Alpha.md~2"]);
    assert!(items.iter().all(|t| t.home == "Projects/Alpha.md"));

    // Its folder is gone: it comes back with the note.
    fs::remove_dir(vault.join("Projects")).unwrap();
    assert_eq!(restore_at(&state, "Projects/Alpha.md~2").unwrap(), "Projects/Alpha.md");
    assert_eq!(fs::read_to_string(vault.join("Projects/Alpha.md")).unwrap(), "second");
    let taken = restore_at(&state, "Projects/Alpha.md").unwrap_err();
    assert!(taken.contains("already exists"), "{taken}");
    assert_eq!(fs::read_to_string(vault.join("Projects/Alpha.md")).unwrap(), "second");
    assert_eq!(fs::read_to_string(vault.join(".trash/Projects/Alpha.md")).unwrap(), "first");

    for bad in ["../Projects/Alpha.md", "", "/etc/passwd", "Projects", "Nope.md"] {
        assert!(restore_at(&state, bad).is_err(), "{bad:?}");
    }
}

#[test]
fn a_folder_deleted_twice_goes_back_to_one_name() {
    let vault = temp_vault("trash-folders").canonicalize().unwrap();
    for note in ["One.md", "Two.md"] {
        write(&vault.join("Work").join(note), note);
        move_to_trash(&vault, &vault.join("Work")).unwrap();
    }
    write(&vault.join("Draft~2/Three.md"), "a folder really called that");
    move_to_trash(&vault, &vault.join("Draft~2")).unwrap();
    let homes: Vec<String> = list_trash(&vault).into_iter().map(|t| t.home).collect();
    assert_eq!(homes, ["Draft~2/Three.md", "Work/One.md", "Work/Two.md"]);
    restore_from_trash(&vault, "Work~2/Two.md").unwrap();
    assert!(vault.join("Work/Two.md").is_file());
    assert!(!vault.join(".trash/Work~2").exists(), "an emptied trash folder goes away");
}
