//! zephyr-vault: the vault on disk, shared by the desktop app and zephyr-cli.
//!
//! Everything here is plain Rust over plain files: versioned reads, guarded
//! writes and exclusive creates (storage), the index of links, tags and tasks
//! (index), full-text search (search), and the line-level task edits (tasks). No
//! window, no Tauri: the CLI builds without a WebView, and both front ends get
//! the same rules because there is only one copy of them. Moved out of the app
//! crate unchanged (P2.3).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

pub mod changes;
pub mod cli;
pub mod delta;
pub mod frontmatter;
pub mod incremental;
pub mod index;
pub mod prose;
pub mod search;
pub mod storage;
pub mod tasks;
#[cfg(test)]
mod tests;

pub use changes::*;
pub use frontmatter::*;
pub use incremental::*;
pub use index::*;
pub use prose::*;
pub use search::*;
pub use storage::*;
pub use tasks::*;

/// What the vault's writers share: the open vault, the cached index, the change
/// counter, the write gate and the temporary-name counter. The app keeps one in
/// its state; each command borrows it.
#[derive(Default)]
pub struct Store {
    /// The folder picked in the native dialog, canonicalized. Only `open_vault`
    /// sets it, and every file command refuses paths outside it, so a script
    /// that got into the webview still cannot touch the rest of the disk.
    pub vault: Mutex<Option<PathBuf>>,
    // Shared, not copied: a warm hit hands out the same index instead of deep-cloning
    // 1200 notes, their links and the backlink maps on every refresh.
    pub cache: Mutex<Option<Arc<VaultIndex>>>,
    /// The vault's change counter and the paths behind it (see changes.rs). Every
    /// Zephyr write, rename, delete and every watcher event moves it; an index
    /// remembers the value it was built against, so a change that lands during a
    /// scan is never cleared by that scan finishing, and the next request applies
    /// just the paths logged since. Shared with the watcher's callback, which logs
    /// a change the moment it arrives instead of after the debounce.
    pub changes: Arc<Changes>,
    /// The folder a watcher feeds the change log from, and when (ms) it started.
    /// Only for an index scanned after that is the log known to hold every
    /// change since, so an update from it is trusted without a stat walk; without
    /// a watcher (zephyr-cli) the walk still runs.
    pub watched: Mutex<Option<(PathBuf, u64)>>,
    /// Every Zephyr write goes through this gate, so two saves of one file cannot
    /// interleave and a version check cannot be undercut by a concurrent write.
    pub gate: Mutex<()>,
    /// B134 stage 3: the last few index transitions (see delta.rs), so a
    /// refresh can carry the changes since the page's generation instead of
    /// the whole vault. A page further behind than the log gets the full
    /// index, which is always correct.
    pub delta_log: Mutex<Vec<delta::IndexDelta>>,
    /// Counter for temporary-file names, so two saves never share one.
    pub tmp: AtomicU64,
}

// .attachments holds pasted images: they belong to a note, not to the tree.
// .zephyr-journal holds drafts Zephyr could not write (see save_locked). None of
// these are vault content, so the index and the file tree skip them.
pub const JOURNAL_DIR: &str = ".zephyr-journal";
/// Deleted files, in the folders they were deleted from (see storage::move_to_trash).
pub const TRASH_DIR: &str = ".trash";

pub const IGNORED_DIRS: [&str; 6] = ["node_modules", ".git", ".obsidian", TRASH_DIR, ".attachments", JOURNAL_DIR];

pub const MAX_SEARCH_FILES: usize = 60;

pub const MAX_MATCHES_PER_FILE: usize = 6;

// A draft that could not be saved is journaled up to this size, one entry per file.
// A recovery draft is bigger than a conflict preview: losing the draft of a long
// note is the whole point of the journal. Past this the draft is refused loudly
// rather than silently dropped.
pub const JOURNAL_MAX_BYTES: usize = 4_000_000;

// How much of the outside version is handed back for a comparison.
pub const MAX_CONFLICT_PREVIEW: usize = 200_000;

pub const CONFLICT: &str = "conflict";

#[derive(Serialize, Clone, Default)]
pub struct NoteMeta {
    pub path: String,
    pub name: String,
    pub size: usize,
    pub mtime_ms: u64,
    pub words: usize,
    /// Wiki-link targets exactly as written (may be unresolved).
    pub links: Vec<String>,
    pub headings: Vec<String>,
    /// Lowercased, sorted, deduplicated: frontmatter `tags:` plus inline #tags.
    pub tags: Vec<String>,
    /// B130: why this file could not be read as text ("not UTF-8 text",
    /// "cannot be read"). None for every note the index can read; the file is
    /// still listed, so the tree and stats stop hiding it.
    pub unreadable: Option<String>,
    /// The YAML block, kept from the one read the index makes, so the metadata
    /// table does not read the vault a second time. Backend-only.
    #[serde(skip)]
    pub frontmatter: Option<String>,
    /// This note's tasks; the index's `tasks` is these, note after note.
    #[serde(skip)]
    pub tasks: Vec<Arc<TaskItem>>,
}

/// A file as the freshness probe sees it: path, mtime in ms, length in bytes.
/// The path is shared: an incremental update copies the snapshot, not its paths.
pub type FileStamp = (Arc<str>, u64, u64);

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct TagCount {
    pub tag: String,
    /// Number of notes carrying the tag (not occurrences).
    pub count: usize,
}

#[derive(Serialize, Clone)]
pub struct TaskItem {
    pub file: String,
    pub file_name: String,
    pub line: usize,
    pub text: String,
    pub done: bool,
    pub indent: usize,
    /// A `📅 2026-12-11` annotation scraped off the task line, if it has one.
    pub due: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct GraphNode {
    pub id: String,
    pub name: String,
    pub degree: usize,
    pub resolved: bool,
}

#[derive(Serialize, Clone)]
pub struct GraphEdge {
    pub from: String,
    pub to: String,
}

#[derive(Serialize, Clone, Default)]
pub struct VaultStats {
    pub notes: usize,
    pub words: usize,
    pub bytes: usize,
    pub edges: usize,
    pub unresolved: usize,
    pub tasks: usize,
    pub done_tasks: usize,
    pub tags: usize,
    pub rebuild_ms: u64,
}

#[derive(Serialize, Clone)]
pub struct VaultIndex {
    pub root: String,
    pub generated_ms: u64,
    /// Wall clock when the scan began, before any file was read. A file whose
    /// mtime is at or after this may have changed mid-scan, so it marks the
    /// index stale. Backend-only: the frontend never sees it.
    #[serde(skip)]
    pub scan_started_ms: u64,
    /// The change counter this index was built against. The page compares it to
    /// the last one it saw to know the table and the board are out of date.
    pub generation: u64,
    /// Every note path with its mtime and size, as seen when the scan began. The
    /// freshness probe compares the whole set: an outside rename that keeps the
    /// mtime, or a delete plus a create that keeps the count, still changes it.
    #[serde(skip)]
    pub snapshot: Vec<FileStamp>,
    /// Notes read again after the scan (an incremental update): each one's own
    /// "scan began" time, which the probe uses for it in place of `scan_started_ms`.
    #[serde(skip)]
    pub late_stamps: HashMap<String, u64>,
    /// The link table the graph and the backlinks were resolved with.
    #[serde(skip)]
    pub links: Arc<LinkTable>,
    /// Note path -> its position in `files` (and among the resolved `nodes`).
    #[serde(skip)]
    pub rank: Arc<HashMap<String, usize>>,
    // Shared pieces: an incremental update copies the index's spine and replaces
    // the few entries that changed, instead of deep-copying ten thousand notes.
    /// Sorted by lowercased name, then path.
    pub files: Vec<Arc<NoteMeta>>,
    /// The notes, in `files` order, then unresolved link targets by name.
    pub nodes: Vec<Arc<GraphNode>>,
    /// One per linked pair, sorted by the pair's paths; `from` is the note that
    /// links (the lesser path when both do).
    pub edges: Vec<Arc<GraphEdge>>,
    /// target file path -> files that link to it, in `files` order
    pub backlinks: HashMap<Arc<str>, Arc<Vec<String>>>,
    pub tasks: Vec<Arc<TaskItem>>,
    /// Every tag in the vault, busiest first.
    pub tags: Vec<TagCount>,
    pub stats: VaultStats,
}

/// What `read_file` hands back: the text, the version it was read at, and the
/// newline shape, so a save can say which version it expected to replace.
#[derive(Serialize, Clone, Debug)]
pub struct FileContent {
    pub content: String,
    pub revision: String,
    /// "crlf" when the file uses \r\n, "lf" otherwise.
    pub eol: String,
    pub final_newline: bool,
    pub bytes: usize,
    pub mtime_ms: u64,
}

/// What the disk holds right now, for the changed-on-disk check.
#[derive(Serialize, Clone, Debug)]
pub struct DiskState {
    pub exists: bool,
    /// B108: the file is there but cannot be read right now (a lock, a
    /// dropped network drive). Not the same as gone.
    pub unreadable: bool,
    pub revision: String,
    pub bytes: usize,
    pub mtime_ms: u64,
}

/// The result of a save. Only "saved" and "created" mean the bytes landed;
/// "conflict" and "missing" are typed results rather than errors, so the page can
/// offer Compare / Save a copy / Reload / Overwrite instead of assuming.
#[derive(Serialize, Clone, Debug)]
pub struct WriteOutcome {
    pub status: String,
    /// The version these bytes have, or the version found on disk.
    pub revision: String,
    pub disk_revision: Option<String>,
    pub disk_content: Option<String>,
    pub message: Option<String>,
    pub bytes: usize,
    pub mtime_ms: u64,
}

/// One task edit, checked against a known version and a known task text.
#[derive(Serialize, Clone, Debug)]
pub struct TaskEditOutcome {
    /// "saved" | "unchanged" | "conflict" | "missing" | "stale"
    pub status: String,
    pub revision: String,
    pub line: usize,
    pub line_text: Option<String>,
    pub message: Option<String>,
}

/// A draft Zephyr could not write, kept until the user resolves it.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct JournalEntry {
    pub path: String,
    pub message: String,
    pub saved_ms: u64,
    pub content: String,
}

/// Something in the vault changed, nobody knows where: the next index is a full scan.
pub fn mark_changed(changes: &Changes) {
    changes.unknown();
}

/// This path changed (written, created, deleted, renamed from or to): the next
/// index reads it again and keeps the rest.
pub fn mark_path_changed(changes: &Changes, path: &Path) {
    changes.path(path);
}

pub fn outside_vault(path: &Path) -> String {
    format!("Refused: {} is outside the open vault", path.display())
}

/// `path`, if it lies inside `vault` (already canonical). The path may not
/// exist yet (a new note in a new folder): the deepest part that does exist is
/// resolved, symlinks included, so a link cannot lead outside. `..` is refused
/// outright rather than reasoned about.
pub fn inside_vault(vault: &Path, path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(outside_vault(path));
    }
    let mut existing = path;
    // symlink_metadata, not exists(): a dangling symlink must be resolved
    // (and fail), not skipped, or a write would follow it out of the vault.
    while existing.symlink_metadata().is_err() {
        existing = existing.parent().ok_or_else(|| outside_vault(path))?;
    }
    let real = existing.canonicalize().map_err(|_| outside_vault(path))?;
    if real.starts_with(vault) {
        Ok(path.to_path_buf())
    } else {
        Err(outside_vault(path))
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn mtime_ms(path: &Path) -> u64 {
    path.metadata()
        .and_then(|m| m.modified())
        .map(|t| t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0))
        .unwrap_or(0)
}

// ---------- versions, guarded writes, journaled drafts (the rules: storage.rs) ----------
