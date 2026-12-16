//! The app's shared state: the open vault (zephyr_vault::Store), the table and
//! graph caches, the vault watcher and the window-close guard.

use crate::*;

/// Window-close states. A boolean is not enough: cancelling a save must put the
/// guard back, so the next close request gets the same protection.
pub(crate) const CLOSE_IDLE: u8 = 0;

/// A close request is being resolved by the page.
pub(crate) const CLOSE_WAITING: u8 = 1;

/// The page resolved unsaved work and asked to close; this one may go through.
pub(crate) const CLOSE_AUTHORIZED: u8 = 2;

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
    /// back to idle, so a second request is protected like the first.
    pub(crate) close_state: AtomicU8,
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
