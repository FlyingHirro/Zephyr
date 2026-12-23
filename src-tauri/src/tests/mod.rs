//! Unit tests for the app crate, by the module they cover. Shared helpers live
//! here; each file below does `use super::*`.

use super::*;
use std::io::Write;
use std::time::Instant;

mod attachments;
mod canvas;
mod files;
mod graph;
mod index;
mod metadata;
mod perf;
mod storage;
mod tasks;
mod vaultconfig;
mod watcher;

fn temp_vault(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("zephyr-test-{tag}-{}-{}", now_ms(), std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// Writes a note stamped a minute in the past, so a scan that starts right
/// after sees it as settled (a same-millisecond stamp counts as stale).
fn write(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
    let past = SystemTime::now() - std::time::Duration::from_secs(60);
    fs::File::options().write(true).open(path).unwrap().set_modified(past).unwrap();
}

/// A state with a vault already chosen, which is what every file command needs.
fn vault_state(root: &Path) -> AppState {
    let state = AppState::default();
    *state.store.vault.lock().unwrap() = Some(root.canonicalize().unwrap());
    state
}

/// Backdate a file, so the probe's "stamped at or after the scan" rule cannot
/// be what makes these checks pass: only the path set may.
fn backdate(path: &Path, ms_ago: u64) {
    let stamp = std::time::SystemTime::now() - std::time::Duration::from_millis(ms_ago);
    fs::File::options().write(true).open(path).unwrap().set_modified(stamp).unwrap();
}
