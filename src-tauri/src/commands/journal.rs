//! Commands on the draft journal (.zephyr-journal/).

use crate::*;

#[tauri::command]
pub fn journal_list(state: tauri::State<'_, AppState>) -> Result<Vec<JournalEntry>, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    Ok(journal_entries(&vault))
}

#[tauri::command]
pub fn journal_read(path: String, state: tauri::State<'_, AppState>) -> Result<Option<JournalEntry>, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    journal_read_at(&vault, &vault_path(&state, &path)?)
}

/// Keep a draft somewhere recoverable, on purpose. Used when a dirty document is
/// about to be moved to the trash: the draft survives the move.
#[derive(Serialize)]
pub(crate) struct JournalOutcome {
    pub(crate) status: String,
    pub(crate) message: Option<String>,
}

#[tauri::command(async)]
pub fn journal_save(
    path: String,
    content: String,
    message: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<JournalOutcome, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let target = vault_path(&state, &path)?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    match journal_write(&vault, &target, &content, message.as_deref().unwrap_or("draft kept deliberately")) {
        Ok(()) => Ok(JournalOutcome { status: "ok".to_string(), message: None }),
        Err(e) => Ok(JournalOutcome { status: "blocked".to_string(), message: Some(e) }),
    }
}

/// Drops the journaled draft for one file: the user chose to throw it away.
#[tauri::command(async)]
pub fn journal_discard(path: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    journal_clear(&vault, &vault_path(&state, &path)?);
    Ok(())
}
