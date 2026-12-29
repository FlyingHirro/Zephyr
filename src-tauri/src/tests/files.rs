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

#[test]
fn a_rename_rewrites_only_the_notes_that_were_shown_as_they_were_shown() {
    let root = temp_vault("rename-links");
    let state = vault_state(&root);
    let at = |name: &str| root.join(name).to_string_lossy().to_string();
    write(&root.join("Beta.md"), "# b\n");
    write(&root.join("A.md"), "see [[Beta]]\r\n");
    write(&root.join("B.md"), "see [[Beta]]\n");
    write(&root.join("C.md"), "nothing yet\n");

    let preview = move_preview_at(&state, &at(""), &at("Beta.md"), &MoveTo::Name("Delta".into())).unwrap();
    assert_eq!(preview.notes.iter().map(|n| n.path.clone()).collect::<Vec<_>>(), [at("A.md"), at("B.md")]);
    assert!(root.join("Beta.md").exists(), "a preview writes nothing");
    let shown: Vec<ShownNote> =
        preview.notes.iter().map(|n| ShownNote { path: n.path.clone(), revision: n.revision.clone() }).collect();

    // After the preview, B changes and C starts linking.
    fs::write(root.join("B.md"), "see [[Beta]], edited\n").unwrap();
    fs::write(root.join("C.md"), "now [[Beta]]\n").unwrap();
    let out = move_with_links_at(&state, &at(""), &at("Beta.md"), &MoveTo::Name("Delta".into()), &shown).unwrap();

    assert_eq!(out.path, at("Delta.md"));
    assert!(root.join("Delta.md").exists() && !root.join("Beta.md").exists());
    assert_eq!(out.updated, [at("A.md")]);
    assert_eq!(out.left, [at("B.md"), at("C.md")]);
    assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "see [[Delta]]\r\n");
    assert_eq!(fs::read_to_string(root.join("B.md")).unwrap(), "see [[Beta]], edited\n");
    assert_eq!(fs::read_to_string(root.join("C.md")).unwrap(), "now [[Beta]]\n");
}

#[test]
fn a_rename_that_cannot_happen_rewrites_nothing() {
    let root = temp_vault("rename-links-refused");
    let state = vault_state(&root);
    let at = |name: &str| root.join(name).to_string_lossy().to_string();
    write(&root.join("Beta.md"), "[[Beta#Top]]\n");
    write(&root.join("Taken.md"), "t\n");
    write(&root.join("A.md"), "[[Beta]]\n");

    assert!(move_preview_at(&state, &at(""), &at("Beta.md"), &MoveTo::Name("Taken".into())).is_err());
    assert!(move_with_links_at(&state, &at(""), &at("Beta.md"), &MoveTo::Name("Taken".into()), &[]).is_err());
    assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "[[Beta]]\n");
    // "C#" would read as a heading of "C" inside a link.
    let preview = move_preview_at(&state, &at(""), &at("Beta.md"), &MoveTo::Name("C#".into())).unwrap();
    assert!(!preview.linkable && preview.notes.is_empty());
}

#[test]
fn moving_a_note_and_renaming_a_folder_take_their_links_along() {
    let root = temp_vault("move-links");
    let state = vault_state(&root);
    let at = |name: &str| root.join(name).to_string_lossy().to_string();
    write(&root.join("Work/Beta.md"), "![i](.attachments/i.png)\r\n");
    write(&root.join("Work/.attachments/i.png"), "png");
    write(&root.join("A.md"), "[[Work/Beta]] [[Beta]]\n");
    fs::create_dir_all(root.join("Archive")).unwrap();
    let go = |path: &str, to: MoveTo| {
        let seen = move_preview_at(&state, &at(""), &at(path), &to).unwrap();
        let shown: Vec<ShownNote> =
            seen.notes.iter().map(|n| ShownNote { path: n.path.clone(), revision: n.revision.clone() }).collect();
        move_with_links_at(&state, &at(""), &at(path), &to, &shown).unwrap()
    };
    let read = |name: &str| fs::read_to_string(root.join(name)).unwrap();

    let out = go("Work/Beta.md", MoveTo::Folder("Archive".into()));
    assert_eq!(
        (out.path, out.updated, out.left.len()),
        (at("Archive/Beta.md"), vec![at("A.md"), at("Archive/Beta.md")], 0)
    );
    assert_eq!(read("A.md"), "[[Archive/Beta]] [[Beta]]\n");
    assert_eq!(read("Archive/Beta.md"), "![i](../Work/.attachments/i.png)\r\n");

    let out = go("Work", MoveTo::Name("Job".into()));
    assert_eq!((out.path, out.updated), (at("Job"), vec![at("Archive/Beta.md")]));
    assert_eq!(read("Archive/Beta.md"), "![i](../Job/.attachments/i.png)\r\n");

    // Refused moves are refused before anything is planned or written.
    let inside = MoveTo::Folder("Archive/In".into());
    assert!(move_with_links_at(&state, &at(""), &at("Archive"), &inside, &[]).is_err());
    let out = MoveTo::Folder("../out".into());
    assert!(move_with_links_at(&state, &at(""), &at("A.md"), &out, &[]).is_err());
    assert!(root.join("A.md").exists());
}
