//! The notify watcher on the open vault: which events count as a change, and the
//! debounce loop that turns a burst into one `vault-changed` event.

use crate::*;

/// Whether a watcher event can mean the vault changed. notify also reports reads
/// (it watches opens on Linux), and Zephyr reads the whole vault to index it:
/// counting those made every index scan announce the next one, so the page
/// refreshed about twice a second forever and the graph never stopped moving.
/// Closing a file that was open for writing still counts.
pub(crate) fn counts_as_change(res: &notify::Result<notify::Event>) -> bool {
    use notify::event::{AccessKind, AccessMode, EventKind};
    match res {
        // An error is a change we could not see: invalidate rather than trust the
        // cache (a dropped event queue reports here).
        Err(_) => true,
        Ok(event) => match event.kind {
            EventKind::Access(AccessKind::Close(AccessMode::Write)) => true,
            EventKind::Access(_) => false,
            _ => true,
        },
    }
}

/// Put a watcher event in the change log, if it is a change: each path it names,
/// so the next index reads just those again, or "unknown" when it names none or
/// says events were lost. Returns whether it counted.
pub(crate) fn log_event(changes: &Changes, res: &notify::Result<notify::Event>) -> bool {
    if !counts_as_change(res) {
        return false;
    }
    match res {
        Ok(event) if !event.need_rescan() && !event.paths.is_empty() => {
            for path in &event.paths {
                mark_path_changed(changes, path);
            }
        }
        // An error, or a queue that overflowed: the log cannot say what moved.
        _ => mark_changed(changes),
    }
    true
}

/// Watch the vault in the background and emit `vault-changed` when something
/// moved. Replaces any watcher from a previous vault; the old debounce thread
/// notices `alive` and exits.
#[tauri::command]
pub fn watch_vault<R: tauri::Runtime>(
    root: String,
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let path = vault_path(&state, &root)?;
    {
        let slot = state.watcher.lock().map_err(|e| e.to_string())?;
        if slot.as_ref().map(|w| w.root == path).unwrap_or(false) {
            return Ok(());
        }
    }
    let flag = Arc::new(AtomicBool::new(false));
    let debounce_flag = flag.clone();
    let changes = state.store.changes.clone();
    let alive = Arc::new(AtomicBool::new(true));
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if log_event(&changes, &res) {
            debounce_flag.store(true, Ordering::Relaxed);
        }
    })
    .map_err(|e| format!("Vault watcher could not start: {e}"))?;
    watcher
        .watch(&path, RecursiveMode::Recursive)
        .map_err(|e| format!("Vault watcher could not watch {}: {e}", path.display()))?;
    // From now on every change in the folder reaches the log: an index scanned
    // after this moment can be updated from the log alone.
    *state.store.watched.lock().map_err(|e| e.to_string())? = Some((path.clone(), now_ms()));
    let previous = state.watcher.lock().map_err(|e| e.to_string())?.replace(VaultWatch {
        watcher,
        root: path.clone(),
        alive: alive.clone(),
    });
    if let Some(old) = previous {
        old.alive.store(false, Ordering::Relaxed);
    }
    thread::spawn(move || {
        while alive.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(250));
            if flag.compare_exchange(true, false, Ordering::Acquire, Ordering::Acquire).is_ok()
                && app.emit("vault-changed", ()).is_err()
            {
                return;
            }
        }
    });
    Ok(())
}
