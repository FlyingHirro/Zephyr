//! The file-management rules of 0.2.4: every folder in the tree (B89),
//! creating folders, and moving notes and folders without clobbering.

use super::*;

#[test]
fn folders_in_lists_every_folder_even_the_empty_ones() {
    let root = temp_vault("folders-empty");
    write(&root.join("Alpha.md"), "# a\n");
    fs::create_dir_all(root.join("Empty")).unwrap();
    fs::create_dir_all(root.join("Projects/Deep/Deeper")).unwrap();
    write(&root.join("Projects/Gamma.md"), "# g\n");

    let folders = folders_in(&root).unwrap();
    let paths: Vec<String> = folders.iter().map(|f| f.path.clone()).collect();
    assert!(paths.contains(&"Empty".to_string()), "an empty folder must be listed: {paths:?}");
    assert!(paths.contains(&"Projects".to_string()));
    assert!(paths.contains(&"Projects/Deep".to_string()));
    assert!(paths.contains(&"Projects/Deep/Deeper".to_string()), "nested empty folders too: {paths:?}");
    assert!(!paths.contains(&"".to_string()), "the vault root is not one of its own folders");
}

#[test]
fn folders_in_skips_ignored_folders() {
    let root = temp_vault("folders-ignored");
    for hidden in [".trash", ".attachments", ".git", "node_modules", ".obsidian", ".zephyr-journal"] {
        fs::create_dir_all(root.join(hidden)).unwrap();
        fs::create_dir_all(root.join(hidden).join("Inside")).unwrap();
    }
    let paths: Vec<String> = folders_in(&root).unwrap().iter().map(|f| f.path.clone()).collect();
    assert!(paths.is_empty(), "ignored folders and everything under them stay out: {paths:?}");
}

#[test]
fn create_folder_at_makes_the_folder_and_refuses_twice() {
    let root = temp_vault("create-folder");
    let state = vault_state(&root);
    let made = root.join("Notes").join("2026");
    create_folder_at(&state, &made.to_string_lossy()).unwrap();
    assert!(made.is_dir());
    let again = create_folder_at(&state, &made.to_string_lossy());
    assert!(again.is_err(), "an existing folder is never silently reused");
    // Outside the vault is refused like every other path.
    assert!(create_folder_at(&state, "/tmp/zephyr-nope-0.2.4").is_err());
}

#[test]
fn move_path_moves_a_note_and_keeps_the_folder() {
    let root = temp_vault("move-note");
    let state = vault_state(&root);
    write(&root.join("Projects").join("Alpha.md"), "# a\n");
    fs::create_dir_all(root.join("Archive")).unwrap();

    let moved = move_path_in(&state, &root.join("Projects/Alpha.md").to_string_lossy(), "Archive").unwrap();
    let moved = PathBuf::from(&moved);
    assert_eq!(moved, root.join("Archive").join("Alpha.md"));
    assert!(moved.is_file() && !root.join("Projects/Alpha.md").exists());
}

#[test]
fn moving_a_note_carries_copies_of_the_images_it_references() {
    // B147: the note's links are .attachments/<name> beside it, so a move to
    // another folder used to leave "Cannot read .attachments/..." behind.
    // The referenced images are copied along; the originals stay for the
    // notes in the old folder that may link to them too.
    let root = temp_vault("move-attachments");
    let state = vault_state(&root);
    let body = "![pic](.attachments/20260101-pic.png)\nsee .attachments/other.png too\n";
    write(&root.join("Projects").join("Alpha.md"), body);
    write(&root.join("Projects").join(".attachments").join("20260101-pic.png"), "img");
    write(&root.join("Projects").join(".attachments").join("other.png"), "img2");
    fs::create_dir_all(root.join("Archive")).unwrap();

    let moved = move_path_in(&state, &root.join("Projects/Alpha.md").to_string_lossy(), "Archive").unwrap();
    let moved = PathBuf::from(&moved);

    assert!(moved.is_file());
    assert!(root.join("Archive/.attachments/20260101-pic.png").is_file(), "the referenced image did not come along");
    assert!(root.join("Archive/.attachments/other.png").is_file(), "the second reference did not come along");
    assert!(root.join("Projects/.attachments/20260101-pic.png").is_file(), "the original was moved, not copied");
    assert_eq!(fs::read_to_string(&moved).unwrap(), body, "the note's text changed");
}

#[test]
fn move_path_moves_a_whole_folder_with_its_contents() {
    let root = temp_vault("move-folder");
    let state = vault_state(&root);
    write(&root.join("Work").join("Team").join("Plan.md"), "# p\n");
    fs::create_dir_all(root.join("Old")).unwrap();

    let moved = move_path_in(&state, &root.join("Work/Team").to_string_lossy(), "Old").unwrap();
    let moved = PathBuf::from(&moved);
    assert_eq!(moved, root.join("Old/Team"));
    assert_eq!(fs::read_to_string(moved.join("Plan.md")).unwrap(), "# p\n");
    assert!(!root.join("Work/Team").exists());
}

#[test]
fn move_path_refuses_the_dangerous_shapes() {
    let root = temp_vault("move-refused");
    let state = vault_state(&root);
    write(&root.join("Projects/Alpha.md"), "# a\n");
    write(&root.join("Archive/Alpha.md"), "# other\n");
    write(&root.join("Work/Team/Plan.md"), "# p\n");

    // A collision changes nothing.
    let err = move_path_in(&state, &root.join("Projects/Alpha.md").to_string_lossy(), "Archive").unwrap_err();
    assert!(err.contains("already"), "{err}");
    assert!(root.join("Projects/Alpha.md").exists(), "the original stays");
    // A folder never moves into itself or a folder inside it.
    assert!(move_path_in(&state, &root.join("Work").to_string_lossy(), "Work/Team").is_err());
    assert!(move_path_in(&state, &root.join("Work/Team").to_string_lossy(), "Work/Team").is_err());
    // A path that is not there cannot move, and neither can a path outside.
    assert!(move_path_in(&state, &root.join("Ghost.md").to_string_lossy(), "").is_err());
    assert!(move_path_in(&state, "/tmp/zephyr-nope-0.2.4.md", "").is_err());
    // Moving a note back to where it already is says so.
    assert!(move_path_in(&state, &root.join("Projects/Alpha.md").to_string_lossy(), "Projects").is_err());
}

#[test]
fn rename_folder_at_renames_and_refuses_a_collision() {
    let root = temp_vault("rename-folder");
    let state = vault_state(&root);
    write(&root.join("Work").join("Team").join("Plan.md"), "# p\n");

    let renamed = rename_folder_at(&state, &root.join("Work/Team").to_string_lossy(), "People").unwrap();
    assert_eq!(PathBuf::from(&renamed), root.join("Work/People"));
    assert_eq!(fs::read_to_string(root.join("Work/People/Plan.md")).unwrap(), "# p\n");
    // A collision, a separator and an empty name are all refused.
    write(&root.join("Work/People2.md"), "x\n");
    assert!(rename_folder_at(&state, &root.join("Work/People").to_string_lossy(), "People2.md").is_err());
    assert!(rename_folder_at(&state, &root.join("Work/People").to_string_lossy(), "a/b").is_err());
    assert!(rename_folder_at(&state, &root.join("Work/People").to_string_lossy(), "  ").is_err());
    // A file goes through rename_note, not this.
    assert!(rename_folder_at(&state, &root.join("Work/People2.md").to_string_lossy(), "Nope").is_err());
}

#[test]
fn move_path_to_root_lands_in_the_vault() {
    let root = temp_vault("move-root");
    let state = vault_state(&root);
    write(&root.join("Projects/Alpha.md"), "# a\n");
    let moved = move_path_in(&state, &root.join("Projects/Alpha.md").to_string_lossy(), "").unwrap();
    assert_eq!(PathBuf::from(&moved), root.join("Alpha.md"));
}

/// B109: the rename target must stay in the note's own folder. On Windows a
/// name starting with a drive letter can make join() replace the whole path
/// ("C: drive cleanup" landed at the root of drive C); the guard in
/// rename_note_at refuses any target that left the folder. On Linux a colon
/// is a legal character, so the rename goes through — the guard must not
/// fire on names that stay put.
#[test]
fn rename_keeps_the_target_inside_the_notes_folder() {
    let root = temp_vault("b109");
    let state = vault_state(&root);
    write(&root.join("Note.md"), "# n\n");
    let path = root.join("Note.md").to_string_lossy().to_string();
    let renamed = rename_note_at(path, "C: drive cleanup".into(), &state.store.changes).unwrap();
    assert_eq!(PathBuf::from(&renamed), root.join("C: drive cleanup.md"));
    assert!(root.join("C: drive cleanup.md").is_file());
    assert!(!root.join("Note.md").exists());
}
