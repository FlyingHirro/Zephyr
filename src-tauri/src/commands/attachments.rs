//! Attachment and asset commands.

use crate::*;

#[tauri::command(async)]
pub fn save_attachment(
    note: String,
    name: Option<String>,
    data: String,
    state: tauri::State<'_, AppState>,
) -> Result<Attachment, String> {
    let note = vault_path(&state, &note)?;
    let bytes = base64_decode(&data)?;
    save_attachment_at(&note, name.as_deref().unwrap_or("paste"), &bytes)
}

#[tauri::command(async)]
pub fn read_asset(path: String, state: tauri::State<'_, AppState>) -> Result<Asset, String> {
    let path = vault_path(&state, &path)?;
    read_asset_at(&path)
}
