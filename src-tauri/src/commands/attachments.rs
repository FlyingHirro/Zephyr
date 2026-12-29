//! Attachment and asset commands.

use crate::*;

#[tauri::command]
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

/// Where the picture in `![[name]]` is, or null.
#[tauri::command(async)]
pub fn find_asset(
    root: String,
    note: String,
    name: String,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let found = find_asset_at(&vault_path(&state, &root)?, &vault_path(&state, &note)?, &name);
    Ok(found.map(|p| p.to_string_lossy().to_string()))
}
