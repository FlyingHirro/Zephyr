//! Canvas commands.

use crate::*;

/// A brand-new board, validated like a save is. Going through `create_file` would
/// write a board Zephyr refuses to open - a dangling edge, an unsupported node - and
/// the recovery action would hand back something unreadable.
#[tauri::command(async)]
pub fn create_canvas(path: String, doc: CanvasDoc, state: tauri::State<'_, AppState>) -> Result<WriteOutcome, String> {
    create_canvas_at(&state, &vault_path(&state, &path)?, doc)
}

#[tauri::command(async)]
pub fn read_canvas(path: String, state: tauri::State<'_, AppState>) -> Result<CanvasRead, String> {
    vault_path(&state, &path)?;
    read_canvas_at(path)
}

#[tauri::command(async)]
pub fn save_canvas(
    path: String,
    doc: CanvasDoc,
    expected_revision: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<WriteOutcome, String> {
    let path = vault_path(&state, &path)?;
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    save_canvas_doc(&vault, &state, &path, doc, expected_revision.as_deref())
}

#[tauri::command(async)]
pub fn list_canvas(root: String, state: tauri::State<'_, AppState>) -> Result<Vec<CanvasEntry>, String> {
    list_canvas_in(&vault_path(&state, &root)?)
}
