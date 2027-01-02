//! The window-close guard's commands.

use crate::*;

/// Tells the window guard that the page gave up on this close: a cancelled dialog or
/// a failed save must not leave the next close request unprotected.
#[tauri::command]
pub fn close_cancel(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.close_state.store(CLOSE_IDLE, Ordering::Release);
    Ok(())
}

/// Closes the window once the page has resolved unsaved work. This is the
/// page's side of the guarded close; the guard's own last resort for a page
/// that stopped answering (B149) takes the same path through the same
/// authorization.
#[tauri::command]
pub fn close_window<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    authorize_and_close(&app, &state.close_state)
}
