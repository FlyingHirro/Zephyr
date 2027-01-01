//! The app's shared state: the open vault (zephyr_vault::Store), the table and
//! graph caches, the vault watcher and the window-close guard.

use crate::*;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// Window-close states. A boolean is not enough: cancelling a save must put the
/// guard back, so the next close request gets the same protection.
pub(crate) const CLOSE_IDLE: u8 = 0;

/// A close request is being resolved by the page.
pub(crate) const CLOSE_WAITING: u8 = 1;

/// The page resolved unsaved work and asked to close; this one may go through.
pub(crate) const CLOSE_AUTHORIZED: u8 = 2;

/// B149: how long a deferred close waits for the page before the offer goes
/// out natively. A page whose process is gone never answers; the window would
/// stay unclosable without the offer.
pub(crate) const CLOSE_GRACE_MS: u64 = 8_000;

/// A background watcher on the vault folder. notify's inotify backend is the
/// only new dependency: it reports real changes instead of the page polling the
/// disk, and the debounce loop below turns a burst into one refresh.
pub(crate) struct VaultWatch {
    /// Held, never read: dropping it stops watching the vault.
    #[allow(dead_code)]
    pub(crate) watcher: RecommendedWatcher,
    pub(crate) root: PathBuf,
    pub(crate) alive: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct AppState {
    /// The open vault, its index cache, change counter and write gate: the part
    /// zephyr-cli shares (zephyr_vault::Store).
    pub(crate) store: Store,
    /// The table view's rows, derived from the same scan as the index.
    pub(crate) meta: Mutex<Option<Arc<MetaCache>>>,
    /// The graph layout while the graph view is open.
    pub(crate) graph: Mutex<GraphSlot>,
    /// The notify watcher on the open vault.
    pub(crate) watcher: Mutex<Option<VaultWatch>>,
    /// Window-close guard: CLOSE_IDLE, CLOSE_WAITING or CLOSE_AUTHORIZED. Only a
    /// close the page authorized goes through; cancelling or failing a save puts it
    /// back to idle, so a second request is protected like the first. An Arc so
    /// the unresponsive-page timer (B149) can hold it while the app runs.
    pub(crate) close_state: Arc<AtomicU8>,
    /// B149: true while one unresponsive-page timer is outstanding, so a repeat
    /// close request does not arm a second one.
    pub(crate) close_timer: Arc<AtomicBool>,
}

pub(crate) fn vault_path(state: &AppState, path: &str) -> Result<PathBuf, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    inside_vault(&vault, Path::new(path))
}

/// Decide a close request: only a close the page authorized goes through. Returns
/// true when the request is deferred to the page, which also gets a fresh event so a
/// dialog it is still showing can be found again.
pub(crate) fn close_deferred(state: &AppState) -> bool {
    if state.close_state.load(Ordering::Acquire) == CLOSE_AUTHORIZED {
        return false;
    }
    state.close_state.store(CLOSE_WAITING, Ordering::Release);
    true
}

/// Authorize the close and take the window down - the guarded path, not around
/// it. The page's close_window stores the same authorization; B149's timer for
/// a page that stopped answering uses this when the page has no voice left.
pub(crate) fn authorize_and_close<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    close_state: &Arc<AtomicU8>,
) -> Result<(), String> {
    close_state.store(CLOSE_AUTHORIZED, Ordering::Release);
    // Tauri hands out the windows as a map; whichever one this is, it closes.
    let windows = app.webview_windows();
    match windows.get("main").cloned().or_else(|| windows.values().next().cloned()) {
        Some(window) => window.close().map_err(|e| e.to_string())?,
        None => app.exit(0),
    }
    Ok(())
}
