//! The window-close guard's commands.

use crate::*;

/// Tells the window guard that the page gave up on this close: a cancelled dialog or
/// a failed save must not leave the next close request unprotected.
#[tauri::command]
pub fn close_cancel(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.close_state.store(CLOSE_IDLE, Ordering::Release);
    Ok(())
}

/// Closes the window once the page has resolved unsaved work. Only this path
/// authorizes a close; every other request is deferred to the page.
#[tauri::command]
pub fn close_window<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    state.close_state.store(CLOSE_AUTHORIZED, Ordering::Release);
    // The page has resolved its unsaved work, so closing is safe. Tauri hands out
    // the windows as a map; whichever one this is, it closes.
    let windows = app.webview_windows();
    match windows.get("main").cloned().or_else(|| windows.values().next().cloned()) {
        Some(window) => window.close().map_err(|e| e.to_string())?,
        None => app.exit(0),
    }
    Ok(())
}
