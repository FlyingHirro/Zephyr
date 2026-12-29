//! Commands on single notes: state, listing, read, write, create, delete, rename.

use crate::*;

/// The version of one file, for a check that must not read the whole note.
#[tauri::command]
pub fn file_state(path: String, state: tauri::State<'_, AppState>) -> Result<DiskState, String> {
    Ok(disk_state_at(&vault_path(&state, &path)?))
}

#[tauri::command(async)]
pub fn list_dir(dir: String, state: tauri::State<'_, AppState>) -> Result<Vec<FileEntry>, String> {
    let root = vault_path(&state, &dir)?;
    let root = root.as_path();
    if !root.is_dir() {
        return Err(format!("Not a directory: {dir}"));
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if is_ignored(&path) {
            continue;
        }
        let is_dir = path.is_dir();
        if !is_dir && !path.extension().map(|e| e.eq_ignore_ascii_case("md")).unwrap_or(false) {
            continue;
        }
        entries.push(FileEntry {
            name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            path: path.to_string_lossy().to_string(),
            is_dir,
            children: vec![],
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

/// Read a note, plus the version it was read at and the newline shape it uses.
#[tauri::command(async)]
pub fn read_file(path: String, state: tauri::State<'_, AppState>) -> Result<FileContent, String> {
    let path = vault_path(&state, &path)?;
    read_content_at(&path)
}

/// Save with the version the page read. A mismatch is a typed conflict, not an
/// error, so the page can compare, save a copy, reload or overwrite deliberately.
#[tauri::command]
pub fn write_file(
    path: String,
    content: String,
    expected_revision: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<WriteOutcome, String> {
    let path = vault_path(&state, &path)?;
    save_at(&state.store, &path, &content, expected_revision.as_deref())
}

/// A brand-new file, written only if the destination is free: exclusive creation,
/// like the CLI's `add`, so a collision cannot overwrite another file.
#[tauri::command]
pub fn create_file(
    path: String,
    content: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<WriteOutcome, String> {
    let path = vault_path(&state, &path)?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    if path.exists() {
        return Err("File already exists".to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    create_at(&state.store, &path, &content.unwrap_or_default())
}

#[tauri::command]
pub fn delete_file(path: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    let path = vault_path(&state, &path)?;
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    // Under the write gate: a delete must not race with a save that would
    // recreate the file the user just threw away.
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    let trash = move_to_trash(&vault, &path)?;
    mark_path_changed(&state.store.changes, &path);
    Ok(trash.to_string_lossy().to_string())
}

/// What the vault's trash holds.
#[tauri::command(async)]
pub fn trash_list(state: tauri::State<'_, AppState>) -> Result<Vec<TrashItem>, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    Ok(list_trash(&vault))
}

/// Puts a trashed file back where it was deleted from; answers its path in the
/// vault, with forward slashes. Nothing is overwritten.
#[tauri::command(async)]
pub fn trash_restore(item: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    restore_at(&state, &item)
}

/// Every folder in the vault, empty ones included (B89): the tree draws the
/// disk, not just the note index.
#[tauri::command(async)]
pub fn list_folders(root: String, state: tauri::State<'_, AppState>) -> Result<Vec<FolderEntry>, String> {
    let root = vault_path(&state, &root)?;
    let root = root.as_path();
    if !root.is_dir() {
        return Err(format!("Not a directory: {}", root.display()));
    }
    folders_in(root)
}

/// A new folder in the vault, created only where nothing is yet.
#[tauri::command]
pub fn create_folder(path: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    create_folder_at(&state, &path)
}

/// Moves a note or a folder into another folder ("" = the vault root),
/// answering the new absolute path. Nothing is overwritten.
#[tauri::command]
pub fn move_path(path: String, dest: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    move_path_in(&state, &path, &dest)
}

/// Renames a folder in place; files keep using rename_note.
#[tauri::command]
pub fn rename_folder(path: String, new_name: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    rename_folder_at(&state, &path, &new_name)
}

#[tauri::command]
pub fn rename_note(path: String, new_name: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    vault_path(&state, &path)?;
    // Through the write gate, so a rename never lands between a save's version
    // check and its replace.
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    rename_note_at(path, new_name, &state.store.changes)
}

/// The links a move or a rename would rewrite, line by line. Nothing is written.
#[tauri::command(async)]
pub fn move_preview(
    root: String,
    path: String,
    to: MoveTo,
    state: tauri::State<'_, AppState>,
) -> Result<MovePreview, String> {
    move_preview_at(&state, &root, &path, &to)
}

/// move_path, rename_folder or rename_note, taking along the links in the notes
/// the preview showed.
#[tauri::command(async)]
pub fn move_with_links(
    root: String,
    path: String,
    to: MoveTo,
    notes: Vec<ShownNote>,
    state: tauri::State<'_, AppState>,
) -> Result<MoveOutcome, String> {
    move_with_links_at(&state, &root, &path, &to, &notes)
}
