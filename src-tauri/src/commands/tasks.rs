//! The one task edit command (tick, due date, or both).

use crate::*;

/// `due`: a date sets the token, an empty string removes it, nothing leaves it alone.
#[tauri::command(async)]
pub fn apply_task_edit(
    path: String,
    line: usize,
    expected_text: Option<String>,
    expected_revision: Option<String>,
    done: Option<bool>,
    due: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<TaskEditOutcome, String> {
    let raw = due.as_deref().map(|d| d.trim()).filter(|d| !d.is_empty());
    let clear_due = due.is_some() && raw.is_none();
    let set_due = raw
        .map(|r| valid_date(r.trim_start_matches('📅').trim()).ok_or_else(|| format!("Not a date: {r}")))
        .transpose()?;
    let token: Option<String> = match (set_due, clear_due) {
        (Some(date), _) => Some(date),
        (None, true) => Some(String::new()),
        (None, false) => None,
    };
    let path = vault_path(&state, &path)?;
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    apply_task_edit_at(
        &state.store,
        &vault,
        &path,
        line,
        expected_text.as_deref(),
        expected_revision.as_deref(),
        done,
        token.as_deref(),
    )
}
