//! The vault's change log (P4.1): a counter that every change moves, and the
//! paths behind each move, so the next index request reads only what changed.
//!
//! The counter is what the index has always been checked against: an index
//! remembers the value it was built at, and a change during a build moves the
//! counter past it. The log adds where: a save, a create, a delete, a rename or a
//! watcher event names its path, and `index_for` applies those paths to the
//! cached index. A change nobody can place (a watcher error, a new vault, a log
//! that overflowed) is "unknown", and the next index is a full scan.

use crate::*;

/// Past this many paths without an index request, the log stops listing them and
/// the next request scans the vault: a bulk change is cheaper to rescan than to
/// replay one path at a time.
pub const MAX_LOGGED_CHANGES: usize = 2048;

#[derive(Default)]
pub struct Changes {
    counter: AtomicU64,
    log: Mutex<ChangeLog>,
}

#[derive(Default)]
struct ChangeLog {
    /// (the counter value this change produced, the path it named)
    entries: Vec<(u64, PathBuf)>,
    /// The counter value of the last change without a path.
    unknown_at: u64,
    /// Entries up to here were dropped (see `prune`): nobody can ask past it.
    floor: u64,
}

/// What changed since an index was built.
#[derive(Debug, PartialEq)]
pub enum Since {
    /// Nothing Zephyr or the watcher saw.
    Same,
    /// These paths, up to and including this counter value.
    Paths(u64, Vec<PathBuf>),
    /// Something that names no path, or more than the log keeps: scan again.
    Unknown(u64),
}

impl Changes {
    fn lock(&self) -> std::sync::MutexGuard<'_, ChangeLog> {
        // The log holds no invariant a panicking writer could break halfway.
        self.log.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The counter now.
    pub fn current(&self) -> u64 {
        self.counter.load(Ordering::SeqCst)
    }

    /// A change that names no path.
    pub fn unknown(&self) {
        let mut log = self.lock();
        let now = self.counter.fetch_add(1, Ordering::SeqCst) + 1;
        log.unknown_at = now;
        log.entries.clear();
    }

    /// A change to this path.
    pub fn path(&self, path: &Path) {
        let mut log = self.lock();
        let now = self.counter.fetch_add(1, Ordering::SeqCst) + 1;
        if log.entries.len() >= MAX_LOGGED_CHANGES {
            log.unknown_at = now;
            log.entries.clear();
        } else {
            log.entries.push((now, path.to_path_buf()));
        }
    }

    /// What changed after counter value `generation`. Read under the log's lock,
    /// so the paths and the counter value returned belong together.
    pub fn since(&self, generation: u64) -> Since {
        let log = self.lock();
        let now = self.current();
        if now == generation {
            return Since::Same;
        }
        if generation < log.floor || log.unknown_at > generation || now < generation {
            return Since::Unknown(now);
        }
        let mut seen = std::collections::HashSet::new();
        let mut paths: Vec<PathBuf> = Vec::new();
        for (at, path) in &log.entries {
            if *at > generation && seen.insert(path) {
                paths.push(path.clone());
            }
        }
        Since::Paths(now, paths)
    }

    /// The cached index is at `generation`: entries up to it are no longer needed.
    pub fn prune(&self, generation: u64) {
        let mut log = self.lock();
        if generation > log.floor {
            log.entries.retain(|(at, _)| *at > generation);
            log.floor = generation;
        }
    }
}
