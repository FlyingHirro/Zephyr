// Zephyr backend — plain .md files on disk plus a cached vault index
// (wiki-links, tasks, stats). No database, no cloud, no async runtime.

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

pub mod cli;

// .attachments holds pasted images: they belong to a note, not to the tree.
// .zephyr-journal holds drafts Zephyr could not write (see save_locked). None of
// these are vault content, so the index and the file tree skip them.
const JOURNAL_DIR: &str = ".zephyr-journal";
const IGNORED_DIRS: [&str; 6] = ["node_modules", ".git", ".obsidian", ".trash", ".attachments", JOURNAL_DIR];
const MAX_SEARCH_FILES: usize = 60;
const MAX_MATCHES_PER_FILE: usize = 6;
// Canvas documents are JSON beside the notes: bounded so a stray file cannot
// blow up the view or the memory footprint.
const MAX_CANVAS_NODES: usize = 300;
const MAX_CANVAS_EDGES: usize = 600;
// The ceilings sit where real boards actually live. Nothing is truncated or
// re-shaped behind the user's back: past a ceiling the board is reported and
// opened read-only, and an oversized write is refused before it touches disk.
const MAX_CANVAS_BYTES: usize = 1_000_000;
const MAX_CANVAS_TEXT: usize = 5_000;
const MAX_CANVAS_LABEL: usize = 200;
const CANVAS_SHAPES: [&str; 5] = ["rounded", "square", "diamond", "ellipse", "hexagon"];
// Node types Zephyr can draw and write back byte-for-byte. Anything else is a problem.
const CANVAS_NODE_TYPES: [&str; 5] = ["text", "shape", "link", "file", "group"];
// A draft that could not be saved is journaled up to this size, one entry per file.
// A recovery draft is bigger than a conflict preview: losing the draft of a long
// note is the whole point of the journal. Past this the draft is refused loudly
// rather than silently dropped.
const JOURNAL_MAX_BYTES: usize = 4_000_000;

/// Window-close states. A boolean is not enough: cancelling a save must put the
/// guard back, so the next close request gets the same protection.
const CLOSE_IDLE: u8 = 0;
/// A close request is being resolved by the page.
const CLOSE_WAITING: u8 = 1;
/// The page resolved unsaved work and asked to close; this one may go through.
const CLOSE_AUTHORIZED: u8 = 2;
// How much of the outside version is handed back for a comparison.
const MAX_CONFLICT_PREVIEW: usize = 200_000;
const CONFLICT: &str = "conflict";
// Pasted attachments land in a folder beside the note that references them, so
// a note can carry its images without a cloud.
const ATTACHMENT_DIR: &str = ".attachments";
const MAX_ATTACHMENT_BYTES: usize = 6 * 1024 * 1024;
// Reading an image into the page costs a base64 string, so displayed assets are
// capped tighter than saved ones.
const MAX_ASSET_BYTES: usize = 4 * 1024 * 1024;
const MAX_ATTACHMENT_NAME: usize = 60;
// The table view: frontmatter keys as columns, bounded so one stray note cannot
// widen the grid forever.
const MAX_META_FIELDS: usize = 24;
const META_FIELD_CHARS: usize = 140;
// Graph physics moved here: the spatial hash makes repulsion near-linear, so the
// old canvas cap of 380 nodes is no longer the limit.
const MAX_GRAPH_NODES: usize = 4000;
const MAX_GRAPH_EDGES: usize = 8000;
const GRAPH_CELL: f64 = 200.0;
const GRAPH_REPULSION_RANGE2: f64 = GRAPH_CELL * GRAPH_CELL;

#[derive(Serialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Vec<FileEntry>,
}

#[derive(Serialize, Clone)]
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
}

/// A file as the freshness probe sees it: path, mtime in ms, length in bytes.
pub type FileStamp = (String, u64, u64);

/// Stat-only, split across threads: serially this probe cost more than the
/// rebuild it was supposed to skip. Sorted by path, so two stamps compare whole.
fn stamp_files(paths: &[PathBuf]) -> Vec<FileStamp> {
    let threads = paths.len().div_ceil(200).clamp(1, 8);
    let chunk = paths.len().div_ceil(threads).max(1);
    let mut handles = Vec::new();
    for group in paths.chunks(chunk) {
        let group = group.to_vec();
        handles.push(thread::spawn(move || {
            group
                .iter()
                .map(|p| {
                    let len = p.metadata().map(|m| m.len()).unwrap_or(0);
                    (p.to_string_lossy().to_string(), mtime_ms(p), len)
                })
                .collect::<Vec<_>>()
        }));
    }
    let mut out: Vec<FileStamp> = handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect();
    out.sort();
    out
}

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

#[derive(Serialize, Clone)]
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
pub struct Match {
    pub line: usize,
    pub text: String,
}

#[derive(Serialize, Clone)]
pub struct SearchResult {
    pub file: String,
    pub name: String,
    pub score: usize,
    pub matches: Vec<Match>,
}

/// A `.canvas` node. Field names match the JSON Canvas shapes (`type`, `fromId`,
/// `fromNode`, `file`, `group`) so other tools' files load unchanged. Every key
/// Zephyr does not know lands in `extra` and is written back verbatim, so editing
/// one node cannot delete a property Zephyr never read.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CanvasNode {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub shape: Option<String>,
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default)]
    pub width: f64,
    #[serde(default)]
    pub height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// An edge. Both endpoint spellings are accepted, and whichever one the file used
/// is the one written back: `fromId`/`toId` on Zephyr's own boards, `fromNode`/
/// `toNode` on files from other tools.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CanvasEdge {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "fromId", default, skip_serializing_if = "Option::is_none")]
    pub from_id: Option<String>,
    #[serde(rename = "fromNode", default, skip_serializing_if = "Option::is_none")]
    pub from_node: Option<String>,
    #[serde(rename = "toId", default, skip_serializing_if = "Option::is_none")]
    pub to_id: Option<String>,
    #[serde(rename = "toNode", default, skip_serializing_if = "Option::is_none")]
    pub to_node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CanvasDoc {
    #[serde(default)]
    pub nodes: Vec<CanvasNode>,
    #[serde(default)]
    pub edges: Vec<CanvasEdge>,
    /// `"canvas": "1.0"` and any other top-level key, kept verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl CanvasDoc {
    /// The `canvas` version key, if the file carries one.
    pub fn canvas_hint(&self) -> Option<String> {
        self.extra.get("canvas").and_then(|v| v.as_str()).map(|s| s.to_string())
    }
}

/// The endpoints of an edge, whichever spelling the file uses.
fn edge_endpoints(edge: &CanvasEdge) -> (String, String) {
    (
        edge.from_id.clone().or_else(|| edge.from_node.clone()).unwrap_or_default(),
        edge.to_id.clone().or_else(|| edge.to_node.clone()).unwrap_or_default(),
    )
}

/// What a canvas opens as: the document exactly as the file holds it, the version
/// it was read at, and everything Zephyr could not round-trip.
#[derive(Serialize, Clone, Debug)]
pub struct CanvasRead {
    pub doc: CanvasDoc,
    pub revision: String,
    /// True when editing this board would lose or distort data.
    pub read_only: bool,
    pub problems: Vec<String>,
    pub bytes: usize,
}

#[derive(Serialize, Clone)]
pub struct CanvasEntry {
    pub name: String,
    pub path: String,
    pub size: usize,
    pub mtime_ms: u64,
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
    pub files: Vec<NoteMeta>,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    /// target file path -> files that link to it
    pub backlinks: HashMap<String, Vec<String>>,
    pub tasks: Vec<TaskItem>,
    /// Every tag in the vault, busiest first.
    pub tags: Vec<TagCount>,
    pub stats: VaultStats,
}

/// One frontmatter key as the table view shows it.
#[derive(Debug, PartialEq, Clone, Serialize)]
pub struct MetaField {
    pub key: String,
    pub value: String,
}

/// A row of the database view: where the note is, what it is worth, and what
/// its frontmatter claims.
#[derive(Debug, Clone, Serialize)]
pub struct MetadataRow {
    pub path: String,
    pub name: String,
    /// Vault-relative folder ("Projects"), "" for the vault root.
    pub folder: String,
    pub words: usize,
    pub mtime_ms: u64,
    pub tags: Vec<String>,
    pub fields: Vec<MetaField>,
    pub open_tasks: usize,
    pub done_tasks: usize,
}

/// The rows plus the scan they were derived from, so a rebuild of the index is
/// the only thing that invalidates them.
#[derive(Debug, Clone, Serialize)]
pub struct MetaCache {
    pub root: String,
    #[serde(skip)]
    pub scan_started_ms: u64,
    /// The index generation these rows came from, so the page can tell a table
    /// built from an older index from the current one.
    pub generation: u64,
    pub rows: Vec<MetadataRow>,
}

/// A pasted attachment: where it went, and the path the note should reference.
#[derive(Serialize, Clone)]
pub struct Attachment {
    pub path: String,
    /// Relative to the note's own folder, for `![](...)` in the Markdown.
    pub rel: String,
    pub mime: String,
    pub bytes: usize,
}

#[derive(Serialize, Clone)]
pub struct Asset {
    pub data: String,
    pub mime: String,
    pub bytes: usize,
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

/// One frame of the force-directed layout. Positions are flat `[x, y, ...]`,
/// in the order the frontend seeded them.
#[derive(Serialize, Clone)]
pub struct GraphTick {
    pub positions: Vec<f64>,
    pub alpha: f64,
}

/// The layout's own state: positions, velocities, an edge index and a spatial
/// hash rebuilt per tick. Held while the graph view is open.
#[derive(Default)]
struct GraphSim {
    ids: Vec<String>,
    pos: Vec<f64>,
    vel: Vec<f64>,
    edges: Vec<(usize, usize)>,
    alpha: f64,
    anchor: (f64, f64),
    hold: Option<(usize, f64, f64)>,
}

/// The open graph's layout, with the generation the page gave it. Seeds, ticks
/// and stops run on the thread pool and can overtake one another; generations
/// keep a stop from being undone by a seed that was already on its way, and a
/// tick for an old layout from moving a new one. Generation 0 means "untagged".
#[derive(Default)]
struct GraphSlot {
    sim: Option<GraphSim>,
    generation: u64,
    /// The newest generation the page has closed.
    stopped: u64,
}

fn slot_seed(slot: &Mutex<GraphSlot>, sim: GraphSim, generation: u64) -> Result<(), String> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    if generation != 0 && (generation <= slot.stopped || generation < slot.generation) {
        return Err("That graph layout was already closed or replaced".to_string());
    }
    slot.sim = Some(sim);
    slot.generation = generation;
    Ok(())
}

fn slot_tick(slot: &Mutex<GraphSlot>, hold: Option<[f64; 3]>, generation: u64) -> Result<GraphTick, String> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    if generation != 0 && generation != slot.generation {
        return Err("That graph layout was replaced".to_string());
    }
    let Some(sim) = slot.sim.as_mut() else {
        return Err("No graph is running".to_string());
    };
    sim.hold = hold.map(|[i, x, y]| (i as usize, x, y));
    Ok(sim_step(sim))
}

fn slot_stop(slot: &Mutex<GraphSlot>, generation: u64) -> Result<(), String> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    if generation == 0 {
        slot.sim = None;
        return Ok(());
    }
    slot.stopped = slot.stopped.max(generation);
    if slot.generation <= generation {
        slot.sim = None;
    }
    Ok(())
}

/// A background watcher on the vault folder. notify's inotify backend is the
/// only new dependency: it reports real changes instead of the page polling the
/// disk, and the debounce loop below turns a burst into one refresh.
struct VaultWatch {
    /// Held, never read: dropping it stops watching the vault.
    #[allow(dead_code)]
    watcher: RecommendedWatcher,
    root: PathBuf,
    alive: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct AppState {
    // Shared, not copied: a warm hit hands out the same index instead of deep-cloning
    // 1200 notes, their links and the backlink maps on every refresh.
    cache: Mutex<Option<Arc<VaultIndex>>>,
    /// The table view's rows, derived from the same scan as the index.
    meta: Mutex<Option<Arc<MetaCache>>>,
    /// The graph layout while the graph view is open.
    graph: Mutex<GraphSlot>,
    /// The notify watcher on the open vault.
    watcher: Mutex<Option<VaultWatch>>,
    /// The vault's change counter. Every Zephyr write, rename, delete and every
    /// watcher event moves it; an index remembers the value it was built against,
    /// so a change that lands during a scan is never cleared by that scan finishing.
    /// Shared with the watcher's callback, which bumps it the moment a change
    /// arrives instead of after the debounce.
    changes: Arc<AtomicU64>,
    /// Every Zephyr write goes through this gate, so two saves of one file cannot
    /// interleave and a version check cannot be undercut by a concurrent write.
    gate: Mutex<()>,
    /// Counter for temporary-file names, so two saves never share one.
    tmp: AtomicU64,
    /// Window-close guard: CLOSE_IDLE, CLOSE_WAITING or CLOSE_AUTHORIZED. Only a
    /// close the page authorized goes through; cancelling or failing a save puts it
    /// back to idle, so a second request is protected like the first.
    close_state: AtomicU8,
    /// The folder picked in the native dialog, canonicalized. Only `open_vault`
    /// sets it, and every file command refuses paths outside it, so a script
    /// that got into the webview still cannot touch the rest of the disk.
    vault: Mutex<Option<PathBuf>>,
}

/// Something in the vault changed: any cached index is now suspect.
fn mark_changed(changes: &AtomicU64) {
    changes.fetch_add(1, Ordering::SeqCst);
}

fn outside_vault(path: &Path) -> String {
    format!("Refused: {} is outside the open vault", path.display())
}

/// `path`, if it lies inside `vault` (already canonical). The path may not
/// exist yet (a new note in a new folder): the deepest part that does exist is
/// resolved, symlinks included, so a link cannot lead outside. `..` is refused
/// outright rather than reasoned about.
fn inside_vault(vault: &Path, path: &Path) -> Result<PathBuf, String> {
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

fn vault_path(state: &AppState, path: &str) -> Result<PathBuf, String> {
    let vault = state
        .vault
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "No vault is open".to_string())?;
    inside_vault(&vault, Path::new(path))
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn mtime_ms(path: &Path) -> u64 {
    path.metadata()
        .and_then(|m| m.modified())
        .map(|t| t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0))
        .unwrap_or(0)
}

// ---------- versions, guarded writes, journaled drafts ----------

/// The version of a file's exact bytes. Content-derived, so an edit made by
/// another program that left the modification time alone is still a new version.
fn revision_of(bytes: &[u8]) -> String {
    let len = bytes.len();
    let mut forward: u64 = 0xcbf29ce4842223f5;
    let mut back: u64 = 0x9e3779b97f4a7c15;
    for b in bytes {
        forward ^= *b as u64;
        forward = forward.wrapping_mul(0x100000001b3);
    }
    for b in bytes.iter().rev() {
        back ^= *b as u64;
        back = back.wrapping_mul(0x85ebca6b99ea9b77);
    }
    format!("v{len}-{forward:016x}-{back:016x}")
}

fn read_content_at(path: &Path) -> Result<FileContent, String> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let content = String::from_utf8(bytes.clone())
        .map_err(|_| format!("{} is not UTF-8 text", path.display()))?;
    Ok(FileContent {
        content,
        revision: revision_of(&bytes),
        eol: if bytes.windows(2).any(|w| w == b"\r\n") { "crlf".to_string() } else { "lf".to_string() },
        final_newline: bytes.ends_with(b"\n"),
        bytes: bytes.len(),
        mtime_ms: mtime_ms(path),
    })
}

fn disk_state_at(path: &Path) -> DiskState {
    match fs::read(path) {
        Ok(bytes) => DiskState { exists: true, revision: revision_of(&bytes), bytes: bytes.len(), mtime_ms: mtime_ms(path) },
        Err(_) => DiskState { exists: false, revision: String::new(), bytes: 0, mtime_ms: 0 },
    }
}

/// The version of one file, for a check that must not read the whole note.
#[tauri::command]
fn file_state(path: String, state: tauri::State<'_, AppState>) -> Result<DiskState, String> {
    Ok(disk_state_at(&vault_path(&state, &path)?))
}

fn tmp_name(target: &Path, counter: u64) -> String {
    let base = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // Nothing after the last dot, so a temp file never looks like a note or a canvas.
    format!(".zephyr-tmp-{base}-{counter}")
}

/// Put `tmp` in place of `target` without deleting the original first.
fn replace_file(target: &Path, tmp: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        fs::rename(tmp, target).map_err(|e| format!("could not replace {}: {e}", target.display()))
    }
    #[cfg(windows)]
    {
        // Windows refuses to rename over an existing file, so the original is moved
        // aside rather than deleted; if the swap fails it goes back, and the bytes
        // the user had are never simply gone.
        let backup = target
            .parent()
            .map(|p| p.join(format!(".zephyr-old-{}", target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default())))
            .ok_or_else(|| "No parent directory".to_string())?;
        fs::rename(target, &backup).map_err(|e| format!("could not move {} aside: {e}", target.display()))?;
        if let Err(e) = fs::rename(tmp, target) {
            fs::rename(&backup, target).ok();
            fs::remove_file(tmp).ok();
            return Err(format!("could not replace {}: {e}", target.display()));
        }
        fs::remove_file(&backup).ok();
        Ok(())
    }
    #[cfg(not(any(unix, windows)))]
    {
        fs::rename(tmp, target).map_err(|e| format!("could not replace {}: {e}", target.display()))
    }
}

/// The bytes land in a temporary file that is flushed and synced, the target is
/// checked again while the write gate is held, then the temp replaces it.
fn write_via_temp(target: &Path, tmp: &Path, bytes: &[u8], expected: Option<&str>) -> Result<(), String> {
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(tmp)
        .map_err(|e| format!("{}: {e}", tmp.display()))?;
    #[cfg(unix)]
    if let Ok(mode) = target.metadata().map(|m| m.permissions()) {
        file.set_permissions(mode).map_err(|e| e.to_string())?;
    }
    file.write_all(bytes).map_err(|e| format!("{}: {e}", tmp.display()))?;
    file.flush().map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    if let Some(want) = expected {
        let again = fs::read(target).ok().map(|b| revision_of(&b));
        if again.as_deref() != Some(want) {
            return Err(CONFLICT.to_string());
        }
    }
    replace_file(target, tmp)
}

fn conflict_outcome(disk: &[u8], disk_rev: &str, mine: &str, journal_warning: Option<String>) -> WriteOutcome {
    let preview: String = String::from_utf8_lossy(disk).chars().take(MAX_CONFLICT_PREVIEW).collect();
    let message = match journal_warning {
        Some(w) => format!("The file on disk changed since Zephyr read it. Nothing was written; your draft is in the editor, but the recovery copy failed: {w}"),
        None => "The file on disk changed since Zephyr read it. Nothing was written; your draft is kept.".to_string(),
    };
    WriteOutcome {
        status: CONFLICT.to_string(),
        revision: mine.to_string(),
        disk_revision: Some(disk_rev.to_string()),
        disk_content: Some(preview),
        message: Some(message),
        bytes: disk.len(),
        mtime_ms: 0,
    }
}

/// Where a draft that could not be written is kept: one entry per document,
/// replaced by the next failed save and removed once a save lands.
fn journal_path(vault: &Path, target: &Path) -> Option<PathBuf> {
    // Mirror the vault's own layout inside the journal. Flatting `Projects/Gamma.md`
    // to `Projects-Gamma.md` gave it the same entry as a note literally named
    // `Projects-Gamma.md`, and saving one erased the other's recovery draft.
    let rel = target.strip_prefix(vault).ok()?;
    Some(PathBuf::from(format!("{}.zjournal", vault.join(JOURNAL_DIR).join(rel).display())))
}

fn journal_write(vault: &Path, target: &Path, content: &str, message: &str) -> Result<(), String> {
    let Some(file) = journal_path(vault, target) else { return Ok(()); };
    if content.len() > JOURNAL_MAX_BYTES {
        return Err(format!("the draft is {} bytes (max {JOURNAL_MAX_BYTES}), too big to journal", content.len()));
    }
    // The journal mirrors the vault, so the entry's own folder has to exist.
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let entry = JournalEntry { path: target.to_string_lossy().to_string(), message: message.to_string(), saved_ms: now_ms(), content: content.to_string() };
    let text = serde_json::to_string(&entry).map_err(|e| e.to_string())?;
    // Write beside it and move in, like every other write: a half-written journal
    // entry is a recovery copy nobody can read.
    let tmp = file.with_extension("zjournal-tmp");
    let mut handle = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("{}: {e}", tmp.display()))?;
    handle.write_all(text.as_bytes()).map_err(|e| format!("{}: {e}", tmp.display()))?;
    handle.sync_all().map_err(|e| format!("{}: {e}", tmp.display()))?;
    drop(handle);
    fs::rename(&tmp, &file).map_err(|e| {
        fs::remove_file(&tmp).ok();
        format!("{}: {e}", file.display())
    })
}

fn journal_read_at(vault: &Path, target: &Path) -> Result<Option<JournalEntry>, String> {
    let Some(file) = journal_path(vault, target) else { return Ok(None); };
    if !file.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(Some(serde_json::from_str(&text).map_err(|e| format!("{}: {e}", file.display()))?))
}

fn journal_clear(vault: &Path, target: &Path) {
    if let Some(file) = journal_path(vault, target) {
        fs::remove_file(file).ok();
    }
}

/// Every journaled draft in the vault, by path.
fn journal_entries(vault: &Path) -> Vec<JournalEntry> {
    let dir = vault.join(JOURNAL_DIR);
    if !dir.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry in WalkDir::new(&dir).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        if let Ok(text) = fs::read_to_string(entry.path()) {
            if let Ok(item) = serde_json::from_str::<JournalEntry>(&text) {
                out.push(item);
            }
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

#[tauri::command]
fn journal_list(state: tauri::State<'_, AppState>) -> Result<Vec<JournalEntry>, String> {
    let vault = state.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    Ok(journal_entries(&vault))
}

#[tauri::command]
fn journal_read(path: String, state: tauri::State<'_, AppState>) -> Result<Option<JournalEntry>, String> {
    let vault = state.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    journal_read_at(&vault, &vault_path(&state, &path)?)
}

/// Keep a draft somewhere recoverable, on purpose. Used when a dirty document is
/// about to be moved to the trash: the draft survives the move.
#[derive(Serialize)]
struct JournalOutcome {
    status: String,
    message: Option<String>,
}

#[tauri::command]
fn journal_save(path: String, content: String, message: Option<String>, state: tauri::State<'_, AppState>) -> Result<JournalOutcome, String> {
    let vault = state.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let target = vault_path(&state, &path)?;
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    match journal_write(&vault, &target, &content, message.as_deref().unwrap_or("draft kept deliberately")) {
        Ok(()) => Ok(JournalOutcome { status: "ok".to_string(), message: None }),
        Err(e) => Ok(JournalOutcome { status: "blocked".to_string(), message: Some(e) }),
    }
}

/// Drops the journaled draft for one file: the user chose to throw it away.
#[tauri::command]
fn journal_discard(path: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let vault = state.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    journal_clear(&vault, &vault_path(&state, &path)?);
    Ok(())
}

/// Save `content` over `path`. The caller must already hold `state.gate`; the
/// version check, the temp write and the replace happen under that one lock.
fn save_locked(vault: &Path, state: &AppState, path: &Path, content: &str, expected: Option<&str>) -> Result<WriteOutcome, String> {
    let bytes = content.as_bytes();
    let mine = revision_of(bytes);
    let disk = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // The file is gone but the draft is real: keep it, or the draft dies with
            // the answer.
            let note = match journal_write(vault, path, content, "the file vanished before this save could land") {
                Ok(()) => "Your draft is kept in .zephyr-journal/.".to_string(),
                Err(j) => format!("Your draft could not be journaled: {j}"),
            };
            return Ok(WriteOutcome {
                status: "missing".to_string(),
                revision: mine,
                disk_revision: None,
                disk_content: None,
                message: Some(format!("There is no file at {} anymore. Zephyr did not create one. {note}", path.display())),
                bytes: bytes.len(),
                mtime_ms: 0,
            });
        }
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let disk_rev = revision_of(&disk);
    if expected.is_some() && expected != Some(disk_rev.as_str()) {
        // A failed recovery copy is reported, not swallowed: "nothing was written" is
        // a promise the user is entitled to check.
        let warning = journal_write(vault, path, content, "the file on disk changed before this save could land").err();
        return Ok(conflict_outcome(&disk, &disk_rev, &mine, warning));
    }
    if disk == bytes {
        journal_clear(vault, path);
        return Ok(WriteOutcome { status: "saved".to_string(), revision: disk_rev.clone(), disk_revision: Some(disk_rev), disk_content: None, message: None, bytes: bytes.len(), mtime_ms: mtime_ms(path) });
    }
    let parent = path.parent().ok_or_else(|| "No parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = parent.join(tmp_name(path, state.tmp.fetch_add(1, Ordering::Relaxed)));
    if let Err(e) = write_via_temp(path, &tmp, bytes, expected) {
        fs::remove_file(&tmp).ok();
        let warning = journal_write(vault, path, content, &e).err();
        if e.starts_with(CONFLICT) {
            return Ok(conflict_outcome(&disk, &disk_rev, &mine, warning));
        }
        return Err(match warning {
            Some(w) => format!("{e} (and the recovery copy failed: {w})"),
            None => e,
        });
    }
    journal_clear(vault, path);
    mark_changed(&state.changes);
    Ok(WriteOutcome { status: "saved".to_string(), revision: mine.clone(), disk_revision: Some(mine), disk_content: None, message: None, bytes: bytes.len(), mtime_ms: mtime_ms(path) })
}

fn save_at(state: &AppState, path: &Path, content: &str, expected: Option<&str>) -> Result<WriteOutcome, String> {
    let vault = state.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    save_locked(&vault, state, path, content, expected)
}

fn is_ignored(dir: &Path) -> bool {
    dir
        .file_name()
        .map(|n| IGNORED_DIRS.contains(&n.to_string_lossy().as_ref()))
        .unwrap_or(false)
}

fn collect_md_files(root: &Path) -> Vec<PathBuf> {
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && is_ignored(e.path())))
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_type().is_file()
                && e
                    .path()
                    .extension()
                    .map(|x| x.eq_ignore_ascii_case("md"))
                    .unwrap_or(false)
        })
        .map(|e| e.path().to_path_buf())
        .collect()
}

fn extract_links(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(pos) = content[cursor..].find("[[") {
        let start = cursor + pos + 2;
        let Some(end) = content[start..].find("]]") else { break };
        let raw = &content[start..start + end];
        let name = raw.split(['|', '#']).next().unwrap_or("").trim();
        if !name.is_empty() {
            out.push(name.to_string());
        }
        cursor = start + end + 2;
    }
    out
}

fn extract_headings(content: &str) -> Vec<String> {
    content
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            if !trimmed.starts_with('#') {
                return None;
            }
            let hashes = trimmed.chars().take_while(|c| *c == '#').count();
            // ATX heading: hashes must be followed by whitespace, so prose
            // like "#hashtag" is not a heading.
            let rest = &trimmed[hashes..];
            if !(rest.starts_with(' ') || rest.starts_with('\t')) {
                return None;
            }
            let text = rest.trim();
            (!text.is_empty()).then(|| text.to_string())
        })
        .take(64)
        .collect()
}

/// Splits leading YAML frontmatter from a note: `(Some(frontmatter), body)`.
/// It must open on the very first line with `---` and close with a `---` or
/// `...` line; anything else is ordinary Markdown and `(None, content)`.
fn split_frontmatter(content: &str) -> (Option<&str>, &str) {
    let text = content.strip_prefix('\u{feff}').unwrap_or(content);
    let Some(after_open) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) else {
        return (None, content);
    };
    let mut offset = 0usize;
    for line in after_open.split_inclusive('\n') {
        let bare = line.trim_end();
        if bare == "---" || bare == "..." {
            return (Some(&after_open[..offset]), &after_open[offset + line.len()..]);
        }
        offset += line.len();
    }
    (None, content)
}

/// One tag as written (`#Project/Alpha`, `"draft"`) to its index form
/// (`project/alpha`), or None when it is not a usable tag. Letters, digits,
/// `_`, `-` and `/` only, and not all digits, so `#123` stays an issue number.
fn normalize_tag(raw: &str) -> Option<String> {
    let tag = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .trim_start_matches('#')
        .trim_matches('/');
    let valid = !tag.is_empty()
        && tag.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '/'))
        && !tag.chars().all(|c| c.is_ascii_digit() || c == '/');
    valid.then(|| tag.to_lowercase())
}

/// Tags from frontmatter, in the shapes notes actually use:
/// `tags: a, b` · `tags: a b` · `tags: [a, "b"]` · a `- item` list on the
/// following lines. `tag:` is accepted as a synonym. Not a YAML parser.
fn frontmatter_tags(frontmatter: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_list = false;
    for line in frontmatter.lines() {
        if in_list {
            let item = line.trim_start();
            if let Some(rest) = item.strip_prefix('-') {
                out.extend(normalize_tag(rest));
                continue;
            }
            if item.is_empty() {
                continue;
            }
            in_list = false;
        }
        // Top-level keys only: an indented `tags:` belongs to something else.
        if line.starts_with([' ', '\t']) {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        if !matches!(key.trim().to_lowercase().as_str(), "tags" | "tag") {
            continue;
        }
        let value = value.trim();
        if value.is_empty() {
            in_list = true;
            continue;
        }
        let value = value.strip_prefix('[').and_then(|v| v.strip_suffix(']')).unwrap_or(value);
        out.extend(value.split([',', ' ', '\t']).filter_map(normalize_tag));
    }
    out
}

/// Inline `#tags` in a note body. The same rule as the preview: the `#`
/// starts the text or follows whitespace or `(`, so headings (`# Title`),
/// URL fragments and `[[Note#Heading]]` are not tags. Fenced code blocks and
/// inline code spans are skipped.
fn inline_tags(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut fence: Option<&str> = None;
    for line in body.lines() {
        let trimmed = line.trim_start();
        if let Some(open) = fence {
            if trimmed.starts_with(open) {
                fence = None;
            }
            continue;
        }
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fence = Some(&trimmed[..3]);
            continue;
        }
        let mut in_code = false;
        let mut prev: Option<char> = None;
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if c == '`' {
                in_code = !in_code;
            } else if c == '#' && !in_code && prev.is_none_or(|p| p.is_whitespace() || p == '(') {
                let tag: String = chars[i + 1..]
                    .iter()
                    .take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '/'))
                    .collect();
                if let Some(tag) = normalize_tag(&tag) {
                    out.push(tag);
                }
            }
            prev = Some(c);
            i += 1;
        }
    }
    out
}

/// All tags of a note, lowercased, sorted and deduplicated.
fn extract_tags(content: &str) -> Vec<String> {
    let (frontmatter, body) = split_frontmatter(content);
    let mut tags = frontmatter.map(frontmatter_tags).unwrap_or_default();
    tags.extend(inline_tags(body));
    tags.sort();
    tags.dedup();
    tags
}

fn extract_tasks(content: &str, file: &str, file_name: &str) -> Vec<TaskItem> {
    let mut out = Vec::new();
    for (i, line) in content.lines().enumerate() {
        let indent = line.len() - line.trim_start().len();
        let body = line.trim_start();
        let rest = match body
            .strip_prefix("- [")
            .or_else(|| body.strip_prefix("* ["))
            .or_else(|| body.strip_prefix("+ ["))
            .or_else(|| body.strip_prefix("["))
        {
            Some(r) => r,
            None => continue,
        };
        let (done, tail) = if let Some(t) = rest.strip_prefix("x]") {
            (true, t)
        } else if let Some(t) = rest.strip_prefix("X]") {
            (true, t)
        } else if let Some(t) = rest.strip_prefix(" ]") {
            (false, t)
        } else {
            continue;
        };
        let text = tail.trim().to_string();
        out.push(TaskItem {
            file: file.to_string(),
            file_name: file_name.to_string(),
            line: i + 1,
            text,
            done,
            indent,
            due: extract_due(tail),
        });
    }
    out
}

/// A `📅 YYYY-MM-DD` annotation anywhere on a task line: the marker, optional
/// spaces, then a date-shaped token. Anything else is not a due date.
fn extract_due(text: &str) -> Option<String> {
    let chars: Vec<char> = text.chars().collect();
    let at = chars.iter().position(|c| *c == '📅')?;
    let mut i = at + 1;
    while i < chars.len() && chars[i].is_whitespace() {
        i += 1;
    }
    let start = i;
    while i < chars.len() && !chars[i].is_whitespace() {
        i += 1;
    }
    let token: String = chars[start..i].iter().collect();
    valid_date(&token)
}

/// `2026-12-11` and nothing else: four digits, two, two.
fn valid_date(raw: &str) -> Option<String> {
    let parts: Vec<&str> = raw.split('-').collect();
    let shape = parts.len() == 3
        && parts[0].len() == 4
        && parts[1].len() == 2
        && parts[2].len() == 2
        && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()));
    shape.then(|| raw.to_string())
}


fn scan_note(path: &Path) -> Option<(NoteMeta, Vec<TaskItem>)> {
    let content = fs::read_to_string(path).ok()?;
    let name = path.file_name()?.to_string_lossy().to_string();
    let meta = NoteMeta {
        path: path.to_string_lossy().to_string(),
        name: name.clone(),
        size: content.len(),
        mtime_ms: mtime_ms(path),
        words: content.split_whitespace().count(),
        links: extract_links(&content),
        headings: extract_headings(&content),
        tags: extract_tags(&content),
    };
    let tasks = extract_tasks(&content, &meta.path, &name);
    Some((meta, tasks))
}

/// A note's identity: its vault-relative path with `/` separators, the one
/// recognised extension dropped, case folded. A dot anywhere else belongs to the
/// title ("Release 1.2"). Same rule as `noteKey` in qol.js and the Python harness.
fn note_key(rel: &str) -> String {
    let s = rel.replace('\\', "/");
    let s = s.trim_start_matches('/');
    strip_md(s).to_lowercase()
}

/// One trailing `.md`, in any case.
fn strip_md(s: &str) -> &str {
    let n = s.len();
    if n >= 3 && s.is_char_boundary(n - 3) && s[n - 3..].eq_ignore_ascii_case(".md") {
        &s[..n - 3]
    } else {
        s
    }
}

/// What a link asks for, in the same shape as `note_key`.
fn link_key(ident: &str) -> String {
    let s = ident.trim().trim_end_matches('\\');
    let mut s = s.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    let s = s.trim_start_matches('/').trim();
    strip_md(s).to_lowercase()
}

fn rel_of(root: &Path, path: &str) -> String {
    match Path::new(path).strip_prefix(root) {
        Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
        Err(_) => Path::new(path)
            .file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or_default(),
    }
}

/// Where a link goes. `candidates` holds more than one path when a bare name is
/// ambiguous: the page offers a picker, the index and the CLI take the first.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolution {
    pub path: Option<String>,
    pub candidates: Vec<String>,
}

struct LinkEntry {
    path: String,
    key: String,
    depth: usize,
}

/// The vault's notes, keyed for link lookups. Built once per index; every caller
/// (graph edges, backlinks, `get_backlinks`, the CLI) resolves through it, and
/// tests/fixtures/link-resolution.json pins its answers to the page's and the
/// harness's.
pub struct LinkTable {
    entries: Vec<LinkEntry>,
    by_key: HashMap<String, usize>,
    by_stem: HashMap<String, Vec<usize>>,
    by_path: HashMap<String, usize>,
}

impl LinkTable {
    pub fn new<'a>(root: &Path, paths: impl IntoIterator<Item = &'a str>) -> LinkTable {
        let mut entries: Vec<LinkEntry> = paths
            .into_iter()
            .map(|p| {
                let key = note_key(&rel_of(root, p));
                let depth = key.split('/').count();
                LinkEntry { path: p.to_string(), key, depth }
            })
            .collect();
        // Shallower first, then by key, then by path: the order every candidate
        // list uses, so "first" means the same thing in all three implementations.
        entries.sort_by(|a, b| a.depth.cmp(&b.depth).then_with(|| a.key.cmp(&b.key)).then_with(|| a.path.cmp(&b.path)));
        let mut by_key = HashMap::new();
        let mut by_stem: HashMap<String, Vec<usize>> = HashMap::new();
        let mut by_path = HashMap::new();
        for (i, e) in entries.iter().enumerate() {
            by_key.entry(e.key.clone()).or_insert(i);
            let stem = e.key.rsplit('/').next().unwrap_or("").to_string();
            by_stem.entry(stem).or_default().push(i);
            by_path.insert(e.path.to_lowercase(), i);
        }
        LinkTable { entries, by_key, by_stem, by_path }
    }

    fn answer(&self, hits: &[usize]) -> Resolution {
        Resolution {
            path: hits.first().map(|&i| self.entries[i].path.clone()),
            candidates: hits.iter().map(|&i| self.entries[i].path.clone()).collect(),
        }
    }

    pub fn resolve(&self, ident: &str) -> Resolution {
        let raw = ident.trim();
        if let Some(&i) = self.by_path.get(&raw.to_lowercase()) {
            return self.answer(&[i]);
        }
        let key = link_key(raw);
        if key.is_empty() {
            return self.answer(&[]);
        }
        if let Some(&i) = self.by_key.get(&key) {
            return self.answer(&[i]);
        }
        // A bare name matches any note with that name; a partial path matches the
        // end of a note path at a folder boundary.
        if !key.contains('/') {
            return self.answer(self.by_stem.get(&key).map(Vec::as_slice).unwrap_or(&[]));
        }
        let tail = format!("/{key}");
        let hits: Vec<usize> = (0..self.entries.len()).filter(|&i| self.entries[i].key.ends_with(&tail)).collect();
        self.answer(&hits)
    }
}

/// Resolve a note identifier (absolute path, vault-relative path, or bare name,
/// with or without `.md`) to the indexed file's absolute path.
fn resolve_note(index: &VaultIndex, root: &Path, ident: &str) -> Option<String> {
    LinkTable::new(root, index.files.iter().map(|f| f.path.as_str())).resolve(ident).path
}

/// Every note a bare name or path could mean, for a caller that must not guess.
pub fn note_candidates(index: &VaultIndex, root: &Path, ident: &str) -> Vec<String> {
    LinkTable::new(root, index.files.iter().map(|f| f.path.as_str())).resolve(ident).candidates
}


fn build_index(root: &Path) -> VaultIndex {
    build_index_at(root, 0)
}

fn build_index_at(root: &Path, generation: u64) -> VaultIndex {
    let started = Instant::now();
    let scan_started_ms = now_ms();
    let paths = collect_md_files(root);
    // Stamped before any file is read: a change after this point shows up as a
    // different stamp (or an mtime at or after the scan start) on the next probe.
    let snapshot = stamp_files(&paths);

    let workers = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let chunk = paths.len().div_ceil(workers).max(1);

    let mut handles = Vec::new();
    for group in paths.chunks(chunk) {
        let group = group.to_vec();
        handles.push(thread::spawn(move || {
            group
                .iter()
                .filter_map(|p| scan_note(p.as_path()))
                .collect::<Vec<_>>()
        }));
    }
    let mut scanned = Vec::new();
    for handle in handles {
        if let Ok(part) = handle.join() {
            scanned.extend(part);
        }
    }
    scanned.sort_by_key(|a| a.0.name.to_lowercase());

    // Wiki-link resolution goes through the same table as the page and the CLI.
    let table = LinkTable::new(root, scanned.iter().map(|(m, _)| m.path.as_str()));

    let mut nodes: Vec<GraphNode> = scanned
        .iter()
        .map(|(m, _)| GraphNode {
            id: m.path.clone(),
            name: m.name.trim_end_matches(".md").to_string(),
            degree: 0,
            resolved: true,
        })
        .collect();
    let mut degree: HashMap<String, usize> = HashMap::new();
    let mut edges = Vec::new();
    let mut backlinks: HashMap<String, Vec<String>> = HashMap::new();
    let mut unresolved: HashMap<String, usize> = HashMap::new();

    for (meta, _) in &scanned {
        for link in &meta.links {
            let target = table.resolve(link).path;
            match target.as_ref() {
                Some(target) => {
                    if target == &meta.path {
                        continue;
                    }
                    edges.push(GraphEdge {
                        from: meta.path.clone(),
                        to: target.clone(),
                    });
                    *degree.entry(meta.path.clone()).or_insert(0) += 1;
                    *degree.entry(target.clone()).or_insert(0) += 1;
                    backlinks
                        .entry(target.clone())
                        .or_default()
                        .push(meta.path.clone());
                }
                None => {
                    *unresolved.entry(link.clone()).or_insert(0) += 1;
                }
            }
        }
    }

    for (name, count) in unresolved.clone() {
        nodes.push(GraphNode {
            id: format!("u:{name}"),
            name,
            degree: count,
            resolved: false,
        });
    }
    for node in nodes.iter_mut() {
        node.degree = degree.get(&node.id).copied().unwrap_or(0);
    }

    let tasks: Vec<TaskItem> = scanned.iter().flat_map(|(_, t)| t.clone()).collect();
    let mut tag_counts: HashMap<&str, usize> = HashMap::new();
    for (meta, _) in &scanned {
        for tag in &meta.tags {
            *tag_counts.entry(tag.as_str()).or_insert(0) += 1;
        }
    }
    let mut tags: Vec<TagCount> = tag_counts
        .into_iter()
        .map(|(tag, count)| TagCount { tag: tag.to_string(), count })
        .collect();
    tags.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
    let tag_total = tags.len();
    let notes = scanned.len();
    let words = scanned.iter().map(|(m, _)| m.words).sum();
    let bytes = scanned.iter().map(|(m, _)| m.size).sum();
    let edge_count = edges.len();
    let task_count = tasks.len();
    let done_tasks = tasks.iter().filter(|t| t.done).count();

    VaultIndex {
        root: root.to_string_lossy().to_string(),
        generated_ms: now_ms(),
        scan_started_ms,
        generation,
        snapshot,
        files: scanned.iter().map(|(m, _)| m.clone()).collect(),
        nodes,
        edges,
        backlinks,
        tasks,
        stats: VaultStats {
            tags: tag_total,
            notes,
            words,
            bytes,
            edges: edge_count,
            unresolved: unresolved.len(),
            tasks: task_count,
            done_tasks,
            rebuild_ms: started.elapsed().as_millis() as u64,
        },
        tags,
    }
}

/// Cheap freshness probe: stat-only walk, no file contents read. Fresh means the
/// same set of paths with the same mtime and size as when the scan began, and
/// none of them stamped at or after the scan start (it may have changed while it
/// was being read). Count and timestamps alone are not enough: an outside rename
/// keeps both.
fn is_fresh(root: &Path, cached: &VaultIndex) -> bool {
    if cached.root != root.to_string_lossy() {
        return false;
    }
    let now = stamp_files(&collect_md_files(root));
    now == cached.snapshot && now.iter().all(|(_, mtime, _)| *mtime < cached.scan_started_ms)
}

fn index_for(root: &Path, state: &AppState, force: bool) -> Result<Arc<VaultIndex>, String> {
    // Read before the scan: a change that arrives while the scan runs moves the
    // counter past this value, so the index it produces is already stale and the
    // next request builds again. Nothing is ever "cleared".
    let generation = state.changes.load(Ordering::SeqCst);
    {
        let cache = state.cache.lock().map_err(|e| e.to_string())?;
        if let Some(hit) = cache.as_ref() {
            if !force && hit.generation == generation && is_fresh(root, hit) {
                // Arc clone: bump the refcount, do not copy the vault.
                return Ok(hit.clone());
            }
        }
    }
    let index = Arc::new(build_index_at(root, generation));
    keep_newest(&mut *state.cache.lock().map_err(|e| e.to_string())?, index.clone());
    Ok(index)
}

/// Two builds may race: an older one finishing last must not replace a newer one.
fn keep_newest(slot: &mut Option<Arc<VaultIndex>>, index: Arc<VaultIndex>) {
    let newer_held = slot
        .as_ref()
        .is_some_and(|held| held.root == index.root && held.generation > index.generation);
    if !newer_held {
        *slot = Some(index);
    }
}


/// Shows the native folder picker and makes the chosen folder the vault.
/// The picker runs here, not in the page, so the page cannot name a vault
/// the user never chose. Async so the blocking dialog stays off the main thread.
#[tauri::command]
async fn open_vault(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    let Some(picked) = app
        .dialog()
        .file()
        .set_title("Choose your notes folder")
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let real = path.canonicalize().map_err(|e| e.to_string())?;
    *state.vault.lock().map_err(|e| e.to_string())? = Some(real);
    mark_changed(&state.changes);
    // The path as picked, not canonical: on Windows canonicalize() yields
    // \\?\C:\... paths the frontend's path helpers do not expect.
    Ok(Some(path.to_string_lossy().to_string()))
}

/// Opens a web or mail link in the system's default handler. Only http(s)
/// and mailto are accepted, whatever the page asks for.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    let allowed = ["http://", "https://", "mailto:"].iter().any(|p| lower.starts_with(p));
    if !allowed || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("Refused to open {url}"));
    }
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", &url]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(&url);
        c
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(&url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("Could not open {url}: {e}"))
}

#[tauri::command(async)]
fn list_dir(dir: String, state: tauri::State<'_, AppState>) -> Result<Vec<FileEntry>, String> {
    let root = vault_path(&state, &dir)?;
    let root = root.as_path();
    if !root.is_dir() {
        return Err(format!("Not a directory: {dir}"));
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if is_ignored(&path) {
            continue;
        }
        let is_dir = path.is_dir();
        if !is_dir && !path.extension().map(|e| e.eq_ignore_ascii_case("md")).unwrap_or(false) {
            continue;
        }
        entries.push(FileEntry {
            name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            path: path.to_string_lossy().to_string(),
            is_dir,
            children: vec![],
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

/// Read a note, plus the version it was read at and the newline shape it uses.
#[tauri::command(async)]
fn read_file(path: String, state: tauri::State<'_, AppState>) -> Result<FileContent, String> {
    let path = vault_path(&state, &path)?;
    read_content_at(&path)
}

/// Save with the version the page read. A mismatch is a typed conflict, not an
/// error, so the page can compare, save a copy, reload or overwrite deliberately.
#[tauri::command]
fn write_file(
    path: String,
    content: String,
    expected_revision: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<WriteOutcome, String> {
    let path = vault_path(&state, &path)?;
    save_at(&state, &path, &content, expected_revision.as_deref())
}

/// A brand-new file, written only if the destination is free: exclusive creation,
/// like the CLI's `add`, so a collision cannot overwrite another file.
#[tauri::command]
fn create_file(
    path: String,
    content: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<WriteOutcome, String> {
    let path = vault_path(&state, &path)?;
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    if path.exists() {
        return Err("File already exists".to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    create_at(&state, &path, &content.unwrap_or_default())
}

/// A brand-new board, validated like a save is. Going through `create_file` would
/// write a board Zephyr refuses to open - a dangling edge, an unsupported node - and
/// the recovery action would hand back something unreadable.
#[tauri::command]
fn create_canvas(path: String, doc: CanvasDoc, state: tauri::State<'_, AppState>) -> Result<WriteOutcome, String> {
    create_canvas_at(&state, &vault_path(&state, &path)?, doc)
}

fn create_canvas_at(state: &AppState, path: &Path, doc: CanvasDoc) -> Result<WriteOutcome, String> {
    let json = serialize_canvas(&doc)?;
    if json.len() > MAX_CANVAS_BYTES {
        return Err(format!("this canvas would be {} bytes (max {MAX_CANVAS_BYTES}); Zephyr did not write it", json.len()));
    }
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    if path.exists() {
        return Err("File already exists".to_string());
    }
    create_at(state, path, &json)
}

/// Exclusive creation: `create_new` means the file is never overwritten, and the
/// bytes are flushed and synced before the outcome is reported.
fn create_at(state: &AppState, path: &Path, text: &str) -> Result<WriteOutcome, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| format!("{} already exists or could not be created: {e}", path.display()))?;
    file.write_all(text.as_bytes()).map_err(|e| format!("{}: {e}", path.display()))?;
    file.sync_all().map_err(|e| e.to_string())?;
    mark_changed(&state.changes);
    Ok(WriteOutcome {
        status: "created".to_string(),
        revision: revision_of(text.as_bytes()),
        disk_revision: None,
        disk_content: None,
        message: None,
        bytes: text.len(),
        mtime_ms: mtime_ms(path),
    })
}

/// The vault's trash folder: a deleted file is moved there rather than removed,
/// and the index skips it, so one careless click is not a data loss.
fn move_to_trash(vault: &Path, path: &Path) -> Result<PathBuf, String> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| "No file name".to_string())?;
    let dir = vault.join(".trash");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut target = dir.join(&name);
    let mut n = 2;
    while target.exists() {
        if n > 100 {
            return Err(format!("too many files already named {name} in .trash"));
        }
        target = dir.join(format!("{name}~{n}"));
        n += 1;
    }
    fs::rename(path, &target).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(target)
}

#[tauri::command]
fn delete_file(path: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    let path = vault_path(&state, &path)?;
    let vault = state
        .vault
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "No vault is open".to_string())?;
    // Under the write gate: a delete must not race with a save that would
    // recreate the file the user just threw away.
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    let trash = move_to_trash(&vault, &path)?;
    mark_changed(&state.changes);
    Ok(trash.to_string_lossy().to_string())
}

/// Decide a close request: only a close the page authorized goes through. Returns
/// true when the request is deferred to the page, which also gets a fresh event so a
/// dialog it is still showing can be found again.
fn close_deferred(state: &AppState) -> bool {
    if state.close_state.load(Ordering::Acquire) == CLOSE_AUTHORIZED {
        return false;
    }
    state.close_state.store(CLOSE_WAITING, Ordering::Release);
    true
}

/// Tells the window guard that the page gave up on this close: a cancelled dialog or
/// a failed save must not leave the next close request unprotected.
#[tauri::command]
fn close_cancel(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.close_state.store(CLOSE_IDLE, Ordering::Release);
    Ok(())
}

/// Closes the window once the page has resolved unsaved work. Only this path
/// authorizes a close; every other request is deferred to the page.
#[tauri::command]
fn close_window(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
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

#[tauri::command(async)]
fn search_files(root: String, query: String, state: tauri::State<'_, AppState>) -> Result<Vec<SearchResult>, String> {
    search_in(&vault_path(&state, &root)?, &query)
}

fn search_in(root: &Path, query: &str) -> Result<Vec<SearchResult>, String> {
    if !root.is_dir() {
        return Err(format!("Not a directory: {root:?}"));
    }
    let needle = query.to_lowercase();
    let files = collect_md_files(root);
    let workers = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let chunk = files.len().div_ceil(workers).max(1);

    let mut handles = Vec::new();
    for group in files.chunks(chunk) {
        let group = group.to_vec();
        let needle = needle.clone();
        handles.push(thread::spawn(move || {
            let mut hits = Vec::new();
            for path in &group {
                let Ok(content) = fs::read_to_string(path) else {
                    continue;
                };
                let mut matches = Vec::new();
                let mut score = 0usize;
                for (i, line) in content.lines().enumerate() {
                    if line.to_lowercase().contains(&needle) {
                        score += 1;
                        if matches.len() < MAX_MATCHES_PER_FILE {
                            matches.push(Match {
                                line: i + 1,
                                text: line.trim().chars().take(160).collect(),
                            });
                        }
                    }
                }
                let name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                if name.to_lowercase().contains(&needle) {
                    score += 20;
                }
                if score > 0 {
                    hits.push(SearchResult {
                        file: path.to_string_lossy().to_string(),
                        name,
                        score,
                        matches,
                    });
                }
            }
            hits
        }));
    }

    let mut results = Vec::new();
    for handle in handles {
        if let Ok(part) = handle.join() {
            results.extend(part);
        }
    }
    results.sort_by(|a, b| b.score.cmp(&a.score).then(a.name.cmp(&b.name)));
    results.truncate(MAX_SEARCH_FILES);
    Ok(results)
}

#[tauri::command(async)]
fn vault_index(
    root: String,
    force: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<Arc<VaultIndex>, String> {
    let path = vault_path(&state, &root)?;
    let path = path.as_path();
    if !path.is_dir() {
        return Err(format!("Not a directory: {root}"));
    }
    index_for(path, &state, force.unwrap_or(false))
}

#[tauri::command(async)]
fn get_backlinks(
    root: String,
    filename: String,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let path = vault_path(&state, &root)?;
    let path = path.as_path();
    if !path.is_dir() {
        return Err(format!("Not a directory: {root}"));
    }
    let index = index_for(path, &state, false)?;
    let Some(target) = resolve_note(&index, path, &filename) else {
        return Ok(Vec::new());
    };
    Ok(index.backlinks.get(&target).cloned().unwrap_or_default())
}

#[tauri::command]
fn rename_note(path: String, new_name: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    vault_path(&state, &path)?;
    // Through the write gate, so a rename never lands between a save's version
    // check and its replace.
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    rename_note_at(path, new_name, &state.changes)
}

/// The file name a rename produces. The extension comes from the document being
/// renamed, never from the typed name: "Release 1.2" stays a note called
/// "Release 1.2.md", typing the note's own extension is accepted, and typing the
/// other type's extension is refused rather than turning a note into a board.
fn renamed_file_name(old: &Path, typed: &str) -> Result<String, String> {
    let ext = old
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .filter(|e| e == "md" || e == "canvas")
        .ok_or_else(|| "Only notes and canvases can be renamed here".to_string())?;
    let other = if ext == "md" { "canvas" } else { "md" };
    let mut name = typed.trim().to_string();
    let lower = name.to_lowercase();
    if lower.ends_with(&format!(".{ext}")) {
        name.truncate(name.len() - ext.len() - 1);
    } else if lower.ends_with(&format!(".{other}")) {
        return Err(if ext == "md" {
            "A note cannot become a canvas by renaming it: leave out \".canvas\"".to_string()
        } else {
            "A canvas cannot become a note by renaming it: leave out \".md\"".to_string()
        });
    }
    let name = name.trim();
    if name.is_empty() {
        return Err("Empty name".to_string());
    }
    if name.contains(['/', '\\']) {
        return Err("Name must not contain path separators".to_string());
    }
    if name.trim_matches('.').is_empty() {
        return Err("Name must not be only dots".to_string());
    }
    Ok(format!("{name}.{ext}"))
}

fn rename_note_at(path: String, new_name: String, changes: &AtomicU64) -> Result<String, String> {
    let old = PathBuf::from(&path);
    let name = renamed_file_name(&old, &new_name)?;
    let parent = old
        .parent()
        .ok_or_else(|| "No parent directory".to_string())?;
    let target = parent.join(&name);
    if target == old {
        return Ok(path);
    }
    // A collision changes nothing: the old file keeps its name. A case-only rename
    // on a case-insensitive disk finds "itself" here, which is the same file and
    // may go ahead.
    if target.exists() && !same_file(&old, &target) {
        return Err(format!("A file named {name} already exists — nothing was renamed"));
    }
    fs::rename(&old, &target).map_err(|e| e.to_string())?;
    mark_changed(changes);
    Ok(target.to_string_lossy().to_string())
}

/// Two paths name one file (a case-only rename on a case-insensitive disk).
fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// The checkbox of a task line as a byte range, plus whether it is ticked. Only a
/// marker at the start of the line counts, so a literal `[ ]` inside the task's own
/// text is never touched.
fn task_marker(line: &str) -> Option<(usize, usize, bool)> {
    let indent = line.len() - line.trim_start().len();
    let body = &line[indent..];
    let marker_start = match body.chars().next() {
        Some('-' | '*' | '+') => {
            let after = &body[1..];
            if !after.trim_start().starts_with('[') {
                return None;
            }
            indent + 1 + (after.len() - after.trim_start().len())
        }
        Some(_) if body.starts_with('[') => indent,
        _ => return None,
    };
    let rest = &line[marker_start..];
    let done = if rest.starts_with("[ ]") {
        false
    } else if rest.starts_with("[x]") || rest.starts_with("[X]") {
        true
    } else {
        return None;
    };
    Some((marker_start, marker_start + "[ ]".len(), done))
}

/// Tick or untick a task, leaving the rest of the line byte-for-byte intact.
fn set_task_state(line: &str, done: bool) -> Option<String> {
    let (start, end, current) = task_marker(line)?;
    if current == done {
        return Some(line.to_string());
    }
    Some(format!("{}{}{}", &line[..start], if done { "[x]" } else { "[ ]" }, &line[end..]))
}

/// The task's text exactly as the index reports it (a `📅` token included), so the
/// page can hand back what it believed the line said.
fn task_text(line: &str) -> Option<String> {
    let (_start, end, _done) = task_marker(line)?;
    Some(line[end..].trim().to_string())
}

/// The `📅` token: replaced where it sits, appended when there is none, or dropped.
/// Everything else on the line stays exactly as it was, including trailing spaces.
fn set_due_token(line: &str, due: Option<&str>) -> String {
    let chars: Vec<char> = line.chars().collect();
    let Some(at) = chars.iter().position(|c| *c == '📅') else {
        return match due {
            // The date goes after the text, so the text's trailing spaces move.
            Some(date) => format!("{} 📅 {date}", line.trim_end()),
            None => line.to_string(),
        };
    };
    let mut i = at + 1;
    while i < chars.len() && chars[i].is_whitespace() {
        i += 1;
    }
    let mut j = i;
    while j < chars.len() && !chars[j].is_whitespace() {
        j += 1;
    }
    match due {
        Some(date) => {
            let mut out: String = chars[..i].iter().collect();
            out.push_str(date);
            out.extend(chars[j..].iter());
            out
        }
        None => {
            // The marker and its token go, along with the space that separated them
            // from the text. The text's own trailing whitespace stays put.
            let head: String = chars[..at].iter().collect();
            let mut out = head.trim_end().to_string();
            out.extend(chars[j..].iter());
            out
        }
    }
}

/// One 1-based line without its terminator, or None past the end of the file.
fn line_body(content: &str, line: usize) -> Option<String> {
    content
        .split_inclusive('\n')
        .enumerate()
        .find(|(i, _)| i + 1 == line)
        .map(|(_, raw)| raw.trim_end_matches('\n').trim_end_matches('\r').to_string())
}

/// Replace one 1-based line, keeping every other byte: line endings, CRLF,
/// indentation and a missing final newline all survive.
fn splice_line(content: &str, line: usize, new_body: &str) -> Option<String> {
    let mut start = 0usize;
    for (i, raw) in content.split_inclusive('\n').enumerate() {
        if i + 1 == line {
            // The replacement goes where the line's body was; the terminator and
            // everything after it come straight from the original bytes.
            let end = start + raw.trim_end_matches('\n').trim_end_matches('\r').len();
            return Some(format!("{}{}{}", &content[..start], new_body, &content[end..]));
        }
        start += raw.len();
    }
    None
}

/// The one task operation: the marker, the due date, or both, against a version the
/// caller read and a task text the caller saw. A line number alone is never trusted.
fn apply_task_edit_at(
    state: &AppState,
    vault: &Path,
    path: &Path,
    line: usize,
    expected_text: Option<&str>,
    expected_revision: Option<&str>,
    done: Option<bool>,
    due: Option<&str>,
) -> Result<TaskEditOutcome, String> {
    let answer = |status: &str, revision: String, line_text: Option<String>, message: String| TaskEditOutcome {
        status: status.to_string(),
        revision,
        line,
        line_text,
        message: Some(message),
    };
    let content = match fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(answer("missing", String::new(), None, format!("there is no file at {}", path.display())));
        }
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let disk_rev = revision_of(content.as_bytes());
    if expected_revision.is_some() && expected_revision != Some(disk_rev.as_str()) {
        return Ok(answer("conflict", disk_rev, line_body(&content, line), "the file changed since Zephyr read it; nothing was written".to_string()));
    }
    let Some(old) = line_body(&content, line) else {
        return Ok(answer("stale", disk_rev, None, format!("line {line} is past the end of the file")));
    };
    if task_marker(&old).is_none() {
        return Ok(answer("stale", disk_rev, Some(old.clone()), format!("line {line} is not a task: {}", old.trim())));
    }
    if let Some(want) = expected_text {
        if task_text(&old).as_deref() != Some(want) {
            return Ok(answer("stale", disk_rev, Some(old.clone()), format!("line {line} now reads {:?}", old.trim())));
        }
    }
    let mut updated = old.clone();
    if let Some(want_done) = done {
        updated = set_task_state(&updated, want_done).ok_or_else(|| "Not a task line".to_string())?;
    }
    if let Some(token) = due {
        updated = set_due_token(&updated, if token.is_empty() { None } else { Some(token) });
    }
    if updated == old {
        return Ok(TaskEditOutcome { status: "unchanged".to_string(), revision: disk_rev, line, line_text: Some(old), message: None });
    }
    let next = splice_line(&content, line, &updated).ok_or_else(|| "Line not found".to_string())?;
    let wrote = save_locked(vault, state, path, &next, Some(disk_rev.as_str()))?;
    Ok(TaskEditOutcome {
        status: wrote.status,
        revision: wrote.revision,
        line,
        line_text: Some(updated),
        message: wrote.message,
    })
}

/// `due`: a date sets the token, an empty string removes it, nothing leaves it alone.
#[tauri::command]
fn apply_task_edit(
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
    let vault = state
        .vault
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    apply_task_edit_at(&state, &vault, &path, line, expected_text.as_deref(), expected_revision.as_deref(), done, token.as_deref())
}

fn collect_canvas_files(root: &Path) -> Vec<PathBuf> {
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && is_ignored(e.path())))
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_type().is_file()
                && e
                    .path()
                    .extension()
                    .map(|x| x.eq_ignore_ascii_case("canvas"))
                    .unwrap_or(false)
        })
        .map(|e| e.path().to_path_buf())
        .collect()
}

/// The id every edge ends up with: its own, trimmed, or a generated `e{i}` that no
/// other edge already uses. Two edges with the same explicit id are refused: the
/// board deletes and selects edges by id, so one Delete would remove both.
fn edge_ids(edges: &[CanvasEdge]) -> Result<Vec<String>, String> {
    let mut taken = std::collections::HashSet::new();
    for e in edges {
        let id = e.id.trim();
        if !id.is_empty() && !taken.insert(id.to_string()) {
            return Err(format!("Duplicate canvas edge id \"{id}\""));
        }
    }
    let mut out = Vec::with_capacity(edges.len());
    for (i, e) in edges.iter().enumerate() {
        let id = e.id.trim();
        if !id.is_empty() {
            out.push(id.to_string());
            continue;
        }
        let mut name = format!("e{i}");
        let mut n = 1;
        while taken.contains(&name) {
            name = format!("e{i}-{n}");
            n += 1;
        }
        taken.insert(name.clone());
        out.push(name);
    }
    Ok(out)
}

/// What a canvas can and cannot round-trip. Structural damage is an error; anything
/// merely unsupported is reported and opens read-only, so no edit can quietly drop
/// a type, a field, a length or an edge shape Zephyr does not understand.
fn inspect_canvas(doc: &CanvasDoc) -> Result<(Vec<String>, bool), String> {
    if doc.nodes.len() > MAX_CANVAS_NODES {
        return Err(format!("Canvas has {} nodes (max {MAX_CANVAS_NODES})", doc.nodes.len()));
    }
    if doc.edges.len() > MAX_CANVAS_EDGES {
        return Err(format!("Canvas has {} edges (max {MAX_CANVAS_EDGES})", doc.edges.len()));
    }

    let mut ids = std::collections::HashSet::new();
    let mut problems = Vec::new();
    let mut read_only = false;
    for n in &doc.nodes {
        let id = n.id.trim();
        if id.is_empty() {
            return Err("Canvas node without an id".to_string());
        }
        if !ids.insert(id.to_string()) {
            return Err(format!("Duplicate canvas node id \"{id}\""));
        }
        if !CANVAS_NODE_TYPES.contains(&n.kind.as_str()) {
            read_only = true;
            problems.push(format!("node \"{id}\" is type \"{}\", which Zephyr does not draw", n.kind));
        }
        if let Some(shape) = &n.shape {
            if !CANVAS_SHAPES.contains(&shape.as_str()) {
                read_only = true;
                problems.push(format!("node \"{id}\" is shape \"{shape}\", which Zephyr does not draw"));
            }
        }
        if n.kind == "group" {
            // A group is a frame around other nodes: it carries no geometry.
            continue;
        }
        if !n.x.is_finite() || !n.y.is_finite() {
            read_only = true;
            problems.push(format!("node \"{id}\" has coordinates Zephyr cannot place"));
        }
        if !n.width.is_finite() || !n.height.is_finite() || n.width <= 0.0 || n.height <= 0.0 {
            read_only = true;
            problems.push(format!("node \"{id}\" has no usable size"));
        }
        if let Some(text) = &n.text {
            if text.chars().count() > MAX_CANVAS_TEXT {
                read_only = true;
                problems.push(format!("node \"{id}\" holds {} characters (max {MAX_CANVAS_TEXT})", text.chars().count()));
            }
        }
        if let Some(label) = &n.label {
            if label.chars().count() > MAX_CANVAS_LABEL {
                read_only = true;
                problems.push(format!("node \"{id}\" has a label of {} characters (max {MAX_CANVAS_LABEL})", label.chars().count()));
            }
        }
        if n.kind == "link" && n.link.as_ref().map(|l| l.trim().is_empty()).unwrap_or(true) {
            return Err(format!("Link node \"{id}\" has no target"));
        }
        if n.kind == "file"
            && n.file.as_ref().map(|f| f.trim().is_empty()).unwrap_or(true)
            && n.url.as_ref().map(|u| u.trim().is_empty()).unwrap_or(true)
        {
            return Err(format!("File node \"{id}\" has no file or url"));
        }
    }

    let names = edge_ids(&doc.edges)?;
    for (i, e) in doc.edges.iter().enumerate() {
        let (from, to) = edge_endpoints(e);
        if from.trim().is_empty() || to.trim().is_empty() {
            return Err(format!("Edge \"{}\" has no endpoints", e.id.trim()));
        }
        if !ids.contains(from.as_str()) || !ids.contains(to.as_str()) {
            return Err(format!("Edge \"{}\" points at a node that is not on the canvas", e.id.trim()));
        }
        if let Some(label) = &e.label {
            if label.chars().count() > MAX_CANVAS_LABEL {
                read_only = true;
                problems.push(format!("edge \"{}\" has a label of {} characters (max {MAX_CANVAS_LABEL})", e.id.trim(), label.chars().count()));
            }
        }
        if e.id.trim().is_empty() {
            // An edge needs an id to be selectable. Naming one adds a key, drops none.
            problems.push(format!("edge {i} has no id, so Zephyr names it \"{}\"", names[i]));
        }
    }
    Ok((problems, read_only))
}

/// Open a canvas: the document exactly as the file holds it, the version it was
/// read at, and every problem Zephyr found. Geometry is never clamped here; the
/// view may clamp what it draws, the file keeps what it says.
fn read_canvas_at(path: String) -> Result<CanvasRead, String> {
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_CANVAS_BYTES {
        return Err(format!("Canvas file is too large ({} bytes, max {MAX_CANVAS_BYTES})", bytes.len()));
    }
    let text = String::from_utf8(bytes.clone()).map_err(|_| {
        format!("{} is not UTF-8 text", Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(path.clone()))
    })?;
    let mut doc: CanvasDoc = serde_json::from_str(&text).map_err(|e| {
        format!("{} is not a canvas file: {e}", Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(path.clone()))
    })?;
    // A node with no `type` is a text node by the shape every tool writes; saying
    // so is honest, and the type Zephyr writes back is the one it read.
    let mut missing_type = Vec::new();
    for n in doc.nodes.iter_mut() {
        if n.kind.trim().is_empty() {
            let id = n.id.trim().to_string();
            missing_type.push(format!("node \"{id}\" has no type, so Zephyr reads it as text"));
            n.kind = "text".to_string();
        }
    }
    let (problems, read_only) = inspect_canvas(&doc)?;
    // Edges without an id still need one to be selectable; the problems say it happened.
    let names = edge_ids(&doc.edges)?;
    for (e, name) in doc.edges.iter_mut().zip(names) {
        e.id = name;
    }
    Ok(CanvasRead {
        doc,
        revision: revision_of(&bytes),
        read_only,
        problems: missing_type.into_iter().chain(problems).collect(),
        bytes: bytes.len(),
    })
}

#[tauri::command(async)]
fn read_canvas(path: String, state: tauri::State<'_, AppState>) -> Result<CanvasRead, String> {
    vault_path(&state, &path)?;
    read_canvas_at(path)
}

/// Serialize a candidate document, refusing anything Zephyr could not reopen.
fn serialize_canvas(doc: &CanvasDoc) -> Result<String, String> {
    let (problems, read_only) = inspect_canvas(doc)?;
    if read_only {
        return Err(problems
            .first()
            .map(|p| format!("Zephyr cannot write this board safely: {p}"))
            .unwrap_or_else(|| "unsupported canvas".to_string()));
    }
    serde_json::to_string_pretty(doc).map_err(|e| e.to_string())
}

/// Write a canvas only while the disk still holds `expected`, and only after the
/// candidate has been checked. An oversized candidate is rejected before the
/// original is touched; nothing is ever truncated to fit.
fn save_canvas_doc(vault: &Path, state: &AppState, path: &Path, doc: CanvasDoc, expected: Option<&str>) -> Result<WriteOutcome, String> {
    let json = serialize_canvas(&doc)?;
    if json.len() > MAX_CANVAS_BYTES {
        return Err(format!("this canvas would be {} bytes (max {MAX_CANVAS_BYTES}); Zephyr did not write it", json.len()));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    save_locked(vault, state, path, &json, expected)
}

#[tauri::command]
fn save_canvas(
    path: String,
    doc: CanvasDoc,
    expected_revision: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<WriteOutcome, String> {
    let path = vault_path(&state, &path)?;
    let vault = state
        .vault
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    save_canvas_doc(&vault, &state, &path, doc, expected_revision.as_deref())
}

#[tauri::command(async)]
fn list_canvas(root: String, state: tauri::State<'_, AppState>) -> Result<Vec<CanvasEntry>, String> {
    list_canvas_in(&vault_path(&state, &root)?)
}

fn list_canvas_in(root: &Path) -> Result<Vec<CanvasEntry>, String> {
    if !root.is_dir() {
        return Err(format!("Not a directory: {}", root.display()));
    }
    let mut out = Vec::new();
    for path in collect_canvas_files(root) {
        out.push(CanvasEntry {
            name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            path: path.to_string_lossy().to_string(),
            size: path.metadata().map(|m| m.len()).unwrap_or(0) as usize,
            mtime_ms: mtime_ms(&path),
        });
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    Ok(out)
}

/// Top-level frontmatter keys folded into fields: a `- item` list or an
/// indented continuation belongs to the key above it, joined with ", ". Not a
/// YAML parser, and the same rule the preview's chips use; `tags:` is left out
/// because the view has a tag column of its own.
fn frontmatter_fields(frontmatter: &str) -> Vec<MetaField> {
    let mut entries: Vec<(String, Vec<String>)> = Vec::new();
    for raw in frontmatter.lines() {
        let line = raw.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let item = line.trim_start();
        if let Some(last) = entries.last_mut() {
            if item.starts_with('-') || line.starts_with([' ', '\t']) {
                let value = item.trim_start_matches('-').trim().to_string();
                if !value.is_empty() {
                    last.1.push(value);
                }
                continue;
            }
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        let key = key.trim().to_string();
        if key.is_empty() {
            continue;
        }
        entries.push((key, vec![value.trim().to_string()]));
    }
    entries
        .into_iter()
        .filter(|(key, _)| !matches!(key.to_lowercase().as_str(), "tags" | "tag"))
        .map(|(key, items)| MetaField {
            key,
            value: items
                .into_iter()
                .filter(|v| !v.is_empty())
                .collect::<Vec<_>>()
                .join(", ")
                .chars()
                .take(META_FIELD_CHARS)
                .collect(),
        })
        .take(MAX_META_FIELDS)
        .collect()
}

/// Vault-relative parent folder with `/` separators: "Projects", "" for root.
fn folder_of(root: &Path, path: &str) -> String {
    let rel = Path::new(path)
        .strip_prefix(root)
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|_| Path::new(path).file_name().map(|f| PathBuf::from(f)).unwrap_or_default());
    rel
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

/// Read every note again to turn its frontmatter into table rows. Threaded like
/// the index build, and cached until the index itself is rebuilt.
fn build_metadata(root: &Path, index: &VaultIndex) -> Vec<MetadataRow> {
    let paths = collect_md_files(root);
    let workers = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let chunk = paths.len().div_ceil(workers).max(1);

    let mut handles = Vec::new();
    for group in paths.chunks(chunk) {
        let group = group.to_vec();
        let root = root.to_path_buf();
        handles.push(thread::spawn(move || {
            group
                .iter()
                .filter_map(|p| {
                    let content = fs::read_to_string(p).ok()?;
                    let (frontmatter, _) = split_frontmatter(&content);
                    let path = p.to_string_lossy().to_string();
                    Some(MetadataRow {
                        name: p.file_name()?.to_string_lossy().to_string(),
                        folder: folder_of(&root, &path),
                        words: content.split_whitespace().count(),
                        mtime_ms: mtime_ms(p),
                        tags: extract_tags(&content),
                        fields: frontmatter.map(frontmatter_fields).unwrap_or_default(),
                        open_tasks: 0,
                        done_tasks: 0,
                        path,
                    })
                })
                .collect::<Vec<_>>()
        }));
    }
    let mut rows = Vec::new();
    for handle in handles {
        if let Ok(part) = handle.join() {
            rows.extend(part);
        }
    }
    rows.sort_by_key(|r| r.name.to_lowercase());

    let mut counts: HashMap<&str, (usize, usize)> = HashMap::new();
    for task in &index.tasks {
        let slot = counts.entry(task.file.as_str()).or_insert((0, 0));
        if task.done {
            slot.1 += 1;
        } else {
            slot.0 += 1;
        }
    }
    for row in &mut rows {
        if let Some((open, done)) = counts.get(row.path.as_str()) {
            row.open_tasks = *open;
            row.done_tasks = *done;
        }
    }
    rows
}

/// Rows for a vault, reused until the index they came from is rebuilt: freshness
/// rides on the index, so a cache hit here costs no file reads at all.
fn metadata_for(root: &Path, state: &AppState, force: bool) -> Result<Arc<MetaCache>, String> {
    let index = index_for(root, state, force)?;
    let hit = state.meta.lock().map_err(|e| e.to_string())?.clone();
    if !force
        && hit
            .as_ref()
            .is_some_and(|m| m.root == index.root && m.scan_started_ms == index.scan_started_ms && m.generation == index.generation)
    {
        return Ok(hit.expect("cached metadata"));
    }
    let cache = Arc::new(MetaCache {
        root: index.root.clone(),
        scan_started_ms: index.scan_started_ms,
        generation: index.generation,
        rows: build_metadata(root, &index),
    });
    *state.meta.lock().map_err(|e| e.to_string())? = Some(cache.clone());
    Ok(cache)
}

#[tauri::command(async)]
fn get_folder_metadata(
    root: String,
    folder: Option<String>,
    force: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<Arc<MetaCache>, String> {
    let path = vault_path(&state, &root)?;
    let path = path.as_path();
    if !path.is_dir() {
        return Err(format!("Not a directory: {root}"));
    }
    let cache = metadata_for(path, &state, force.unwrap_or(false))?;
    let Some(want) = folder
        .as_ref()
        .map(|f| f.trim().trim_end_matches('/'))
        .filter(|f| !f.is_empty())
    else {
        return Ok(cache);
    };
    Ok(Arc::new(MetaCache {
        root: cache.root.clone(),
        scan_started_ms: cache.scan_started_ms,
        generation: cache.generation,
        rows: rows_in_folder(&cache.rows, want),
    }))
}


const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() / 3 * 4 + 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16
            | (*chunk.get(1).unwrap_or(&0) as u32) << 8
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(B64[(n >> 18) as usize] as char);
        out.push(B64[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// Decode base64 without a dependency: whitespace and padding are ignored, and a
/// stray character is an error rather than a silently truncated blob.
fn base64_decode(raw: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(raw.len() / 4 * 3 + 3);
    let mut acc = 0u32;
    let mut bits = 0u32;
    for c in raw.chars() {
        if c == '\n' || c == '\r' || c == ' ' || c == '=' {
            continue;
        }
        let Some(v) = B64.iter().position(|b| *b as char == c) else {
            return Err("Not base64".to_string());
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits == 24 {
            out.push((acc >> 16) as u8);
            out.push((acc >> 8) as u8);
            out.push(acc as u8);
            acc = 0;
            bits = 0;
        }
    }
    // A tail of two or three characters carries one or two real bytes; the rest
    // of the accumulated bits is padding.
    match bits {
        0 => Ok(out),
        12 => {
            out.push((acc >> 4) as u8);
            Ok(out)
        }
        18 => {
            out.push((acc >> 10) as u8);
            out.push((acc >> 2) as u8);
            Ok(out)
        }
        _ => Err("Not base64".to_string()),
    }
}

/// MIME from the name first, then the magic bytes: a paste usually arrives
/// without a name, and an extension can lie.
fn mime_for(name: Option<&str>, bytes: &[u8]) -> String {
    let ext = name
        .and_then(|n| Path::new(n).extension())
        .map(|e| e.to_string_lossy().to_lowercase());
    match ext.as_deref() {
        Some("png") => return "image/png".to_string(),
        Some("jpg" | "jpeg") => return "image/jpeg".to_string(),
        Some("gif") => return "image/gif".to_string(),
        Some("webp") => return "image/webp".to_string(),
        Some("svg") => return "image/svg+xml".to_string(),
        Some("pdf") => return "application/pdf".to_string(),
        Some("bmp") => return "image/bmp".to_string(),
        _ => {}
    }
    // Signatures spelled as numbers, so no escape sequences to get wrong.
    if bytes.starts_with(&[0x89, 80, 78, 71, 13, 10, 26, 10]) {
        "image/png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else if bytes.starts_with(b"%PDF") {
        "application/pdf"
    } else if bytes.starts_with(b"<svg") || bytes.starts_with(b"<?xml") {
        "image/svg+xml"
    } else {
        "application/octet-stream"
    }
    .to_string()
}

/// UTC stamp for attachment names: `2026-07-21-164502`. Hand-rolled because
/// chrono would be the heavyweight way to get one string.
fn timestamp_stamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86400) as i64;
    let time = secs % 86400;
    // Howard Hinnant's civil-from-days: no lookup table, no library.
    let z = days + 719468;
    let era = z / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100 + yoe / 400);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!(
        "{year:04}-{month:02}-{day:02}-{:02}{:02}{:02}",
        time / 3600,
        (time % 3600) / 60,
        time % 60
    )
}

/// Filesystem-safe name for a pasted attachment: basename only, no separators,
/// no exotic characters, and an extension matching what the bytes really are.
fn safe_attachment_name(raw: &str, mime: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let cleaned: String = base
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '-' })
        .collect();
    let cleaned = cleaned.trim_matches('-').trim_matches('_').to_string();
    let stem = if cleaned.trim_matches('.').is_empty() { "paste".to_string() } else { cleaned };
    let short: String = stem.chars().take(MAX_ATTACHMENT_NAME).collect();
    if short.contains('.') {
        short
    } else {
        let suffix = match mime {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "image/bmp" => "bmp",
            "application/pdf" => "pdf",
            _ => "bin",
        };
        format!("{short}.{suffix}")
    }
}

fn save_attachment_at(note: &Path, name: &str, bytes: &[u8]) -> Result<Attachment, String> {
    if bytes.is_empty() {
        return Err("Nothing to save".to_string());
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!("Attachment is {} bytes (max {MAX_ATTACHMENT_BYTES})", bytes.len()));
    }
    let dir = note
        .parent()
        .ok_or_else(|| "No parent directory".to_string())?
        .join(ATTACHMENT_DIR);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mime = mime_for(Some(name), bytes);
    let stem = safe_attachment_name(name, &mime);
    let stamp = timestamp_stamp();
    let mut file = dir.join(format!("{stamp}-{stem}"));
    let mut attempt = 1;
    while file.exists() {
        if attempt > 100 {
            return Err("Too many attachments already named like this".to_string());
        }
        file = dir.join(format!("{stamp}-{stem}-{attempt}"));
        attempt += 1;
    }
    fs::write(&file, bytes).map_err(|e| e.to_string())?;
    Ok(Attachment {
        rel: format!(
            "{ATTACHMENT_DIR}/{}",
            file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
        ),
        mime,
        bytes: bytes.len(),
        path: file.to_string_lossy().to_string(),
    })
}

fn read_asset_at(path: &Path) -> Result<Asset, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(format!("Asset is {} bytes (max {MAX_ASSET_BYTES})", bytes.len()));
    }
    Ok(Asset {
        data: base64_encode(&bytes),
        mime: mime_for(Some(&path.to_string_lossy()), &bytes),
        bytes: bytes.len(),
    })
}

#[tauri::command]
fn save_attachment(
    note: String,
    name: Option<String>,
    data: String,
    state: tauri::State<'_, AppState>,
) -> Result<Attachment, String> {
    let note = vault_path(&state, &note)?;
    let bytes = base64_decode(&data)?;
    save_attachment_at(&note, name.as_deref().unwrap_or("paste"), &bytes)
}

#[tauri::command(async)]
fn read_asset(path: String, state: tauri::State<'_, AppState>) -> Result<Asset, String> {
    let path = vault_path(&state, &path)?;
    read_asset_at(&path)
}

/// One step of the force-directed layout. Repulsion is the expensive part, so it
/// goes through a spatial hash (a node only ever sees the nine cells around it)
/// and across threads; springs stay serial because they write two nodes at once
/// and would race. Same constants the canvas fallback uses.
fn sim_step(sim: &mut GraphSim) -> GraphTick {
    let n = sim.ids.len();
    if n == 0 {
        sim.alpha = 0.0;
        return GraphTick { positions: vec![], alpha: 0.0 };
    }
    let alpha = sim.alpha.max(0.02);
    let mut cells: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(n);
    for i in 0..n {
        let key = (
            (sim.pos[2 * i] / GRAPH_CELL).floor() as i64,
            (sim.pos[2 * i + 1] / GRAPH_CELL).floor() as i64,
        );
        cells.entry(key).or_default().push(i);
    }
    {
        let GraphSim { pos, vel, edges, anchor, hold, .. } = &mut *sim;
        let cell_of = |x: f64, y: f64| ((x / GRAPH_CELL).floor() as i64, (y / GRAPH_CELL).floor() as i64);
        vel.par_chunks_mut(2).enumerate().for_each(|(i, v)| {
            let x = pos[2 * i];
            let y = pos[2 * i + 1];
            let key = cell_of(x, y);
            let mut fx = 0.0;
            let mut fy = 0.0;
            for dx in -1..=1 {
                for dy in -1..=1 {
                    let Some(group) = cells.get(&(key.0 + dx, key.1 + dy)) else { continue };
                    for &j in group {
                        if j == i {
                            continue;
                        }
                        let mut ddx = x - pos[2 * j];
                        let mut ddy = y - pos[2 * j + 1];
                        let mut d2 = ddx * ddx + ddy * ddy;
                        if d2 > GRAPH_REPULSION_RANGE2 {
                            continue;
                        }
                        if d2 < 1.0 {
                            d2 = 1.0;
                            ddx = 1.0;
                            ddy = 0.5;
                        }
                        let f = (2600.0 / d2) * alpha;
                        let d = d2.sqrt();
                        fx += (ddx / d) * f;
                        fy += (ddy / d) * f;
                    }
                }
            }
            v[0] += fx;
            v[1] += fy;
        });
        for edge in edges.iter() {
            let (a, b) = *edge;
            let dx = pos[2 * b] - pos[2 * a];
            let dy = pos[2 * b + 1] - pos[2 * a + 1];
            let d = (dx * dx + dy * dy).sqrt().max(1.0);
            let f = ((d - 78.0) / d) * 0.12 * alpha;
            vel[2 * a] += dx * f;
            vel[2 * a + 1] += dy * f;
            vel[2 * b] -= dx * f;
            vel[2 * b + 1] -= dy * f;
        }
        let (ax, ay) = *anchor;
        vel.par_chunks_mut(2).zip(pos.par_chunks_mut(2)).for_each(|(v, p)| {
            v[0] += (ax - p[0]) * 0.0016 * alpha;
            v[1] += (ay - p[1]) * 0.0016 * alpha;
            p[0] += v[0].clamp(-14.0, 14.0);
            p[1] += v[1].clamp(-14.0, 14.0);
            v[0] *= 0.55;
            v[1] *= 0.55;
        });
        if let Some((i, x, y)) = *hold {
            if i < n {
                pos[2 * i] = x;
                pos[2 * i + 1] = y;
                vel[2 * i] = 0.0;
                vel[2 * i + 1] = 0.0;
            }
        }
    }
    sim.alpha = if sim.hold.is_some() {
        (sim.alpha * 0.94).max(0.12)
    } else {
        sim.alpha * 0.94
    };
    GraphTick { positions: sim.pos.clone(), alpha: sim.alpha }
}

/// Start the layout. `edges` arrive as flat index pairs into `nodes`, in the
/// same order the frontend renders, so a tick needs no id lookup.
#[tauri::command(async)]
fn graph_seed(
    nodes: Vec<String>,
    edges: Vec<usize>,
    positions: Option<Vec<f64>>,
    generation: Option<u64>,
    state: tauri::State<'_, AppState>,
) -> Result<GraphTick, String> {
    let mut sim = make_sim(nodes, edges)?;
    // Positions the canvas already has, in the same order as `nodes`: refreshing
    // the index should nudge the layout, not scatter it back to the spiral.
    if let Some(p) = positions {
        if p.len() == sim.pos.len() {
            sim.pos = p;
        }
    }
    let tick = sim_step(&mut sim);
    slot_seed(&state.graph, sim, generation.unwrap_or(0))?;
    Ok(tick)
}

/// Build the layout from ids and flat index pairs. The ceilings are the point:
/// the spatial hash made the old 380-node canvas limit pointless.
fn make_sim(nodes: Vec<String>, edges: Vec<usize>) -> Result<GraphSim, String> {
    if nodes.len() > MAX_GRAPH_NODES {
        return Err(format!("Graph has {} nodes (max {MAX_GRAPH_NODES})", nodes.len()));
    }
    if edges.len() > MAX_GRAPH_EDGES * 2 {
        return Err("Graph has too many edges".to_string());
    }
    let n = nodes.len();
    let mut sim = GraphSim {
        ids: nodes,
        vel: vec![0.0; n * 2],
        alpha: 1.0,
        ..GraphSim::default()
    };
    // A spread-out spiral, like the canvas fallback, so switching backends does
    // not jump the layout.
    for i in 0..n {
        let f = i as f64;
        sim.pos.push(f % 7.0 * 8.0 - 24.0 + f.cos() * 60.0);
        sim.pos.push(f % 5.0 * 9.0 - 22.0 + f.sin() * 60.0);
    }
    for pair in edges.chunks(2) {
        if pair.len() == 2 && pair[0] < n && pair[1] < n && pair[0] != pair[1] {
            sim.edges.push((pair[0], pair[1]));
        }
    }
    Ok(sim)
}

/// Keep only the rows in `folder`, and in its subfolders.
fn rows_in_folder(rows: &[MetadataRow], folder: &str) -> Vec<MetadataRow> {
    rows.iter()
        .filter(|r| r.folder == folder || r.folder.starts_with(&format!("{folder}/")))
        .cloned()
        .collect()
}

/// Advance one frame. `hold` is `[index, x, y]` for a node being dragged.
#[tauri::command(async)]
fn graph_tick(
    hold: Option<[f64; 3]>,
    generation: Option<u64>,
    state: tauri::State<'_, AppState>,
) -> Result<GraphTick, String> {
    slot_tick(&state.graph, hold, generation.unwrap_or(0))
}

#[tauri::command]
fn graph_stop(generation: Option<u64>, state: tauri::State<'_, AppState>) -> Result<(), String> {
    slot_stop(&state.graph, generation.unwrap_or(0))
}

/// Watch the vault in the background and emit `vault-changed` when something
/// moved. Replaces any watcher from a previous vault; the old debounce thread
/// notices `alive` and exits.
#[tauri::command]
fn watch_vault(
    root: String,
    app: tauri::AppHandle,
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
    let changes = state.changes.clone();
    let alive = Arc::new(AtomicBool::new(true));
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        // An error is a change we could not see: invalidate rather than trust the
        // cache (a dropped event queue reports here).
        let _ = res;
        mark_changed(&changes);
        debounce_flag.store(true, Ordering::Relaxed);
    })
    .map_err(|e| format!("Vault watcher could not start: {e}"))?;
    watcher
        .watch(&path, RecursiveMode::Recursive)
        .map_err(|e| format!("Vault watcher could not watch {}: {e}", path.display()))?;
    let previous = state
        .watcher
        .lock()
        .map_err(|e| e.to_string())?
        .replace(VaultWatch { watcher, root: path.clone(), alive: alive.clone() });
    if let Some(old) = previous {
        old.alive.store(false, Ordering::Relaxed);
    }
    thread::spawn(move || {
        while alive.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(250));
            if flag.compare_exchange(true, false, Ordering::Acquire, Ordering::Acquire).is_ok() {
                if app.emit("vault-changed", ()).is_err() {
                    return;
                }
            }
        }
    });
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // Dev measurement hook (dev/measure-startup.sh): with ZEPHYR_STARTUP_PROBE
        // set, report when the page has finished loading. Silent otherwise.
        .on_page_load(|_webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && std::env::var_os("ZEPHYR_STARTUP_PROBE").is_some()
            {
                eprintln!("zephyr-startup-probe: page loaded");
            }
        })
        // A close request goes to the page first: Zephyr resolves unsaved work and
        // answers with close_window. Only that authorized close goes through. Any other
        // request is deferred again - including a repeat while a dialog is open, which
        // re-emits so the dialog can be found - so cancelling a save cannot leave the
        // next close unprotected.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                if !close_deferred(&state) {
                    return;
                }
                api.prevent_close();
                let _ = window.app_handle().emit("close-requested", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_vault,
            open_external,
            close_window,
            list_dir,
            read_file,
            file_state,
            write_file,
            delete_file,
            create_file,
            create_canvas,
            close_cancel,
            journal_list,
            journal_read,
            journal_save,
            journal_discard,
            search_files,
            vault_index,
            get_backlinks,
            apply_task_edit,
            rename_note,
            read_canvas,
            save_canvas,
            list_canvas,
            get_folder_metadata,
            save_attachment,
            read_asset,
            graph_seed,
            graph_tick,
            graph_stop,
            watch_vault
        ])
        .manage(AppState::default())
        .run(tauri::generate_context!())
        .expect("error while running Zephyr");
}


#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn extracts_wikilinks_with_alias_and_anchor() {
        let links = extract_links("see [[Alpha]] and [[Beta|gamma]] and [[Folder/Note#section]]");
        assert_eq!(links, vec!["Alpha", "Beta", "Folder/Note"]);
    }

    #[test]
    fn ignores_unclosed_wikilink_and_empty_target() {
        assert_eq!(extract_links("broken [[Alpha"), Vec::<String>::new());
        assert_eq!(extract_links("[[]] [[ ]]"), Vec::<String>::new());
    }

    #[test]
    fn headings_only_from_hash_lines_and_capped() {
        let content = "# Alpha\n## Beta\n###  Gamma  \nnot a heading\n#hashtag\n#";
        assert_eq!(extract_headings(content), vec!["Alpha", "Beta", "Gamma"]);
        let many = (0..70).map(|i| format!("# h{i}")).collect::<Vec<_>>().join("\n");
        assert_eq!(extract_headings(&many).len(), 64);
    }

    #[test]
    fn tasks_detect_markers_indent_and_line_numbers() {
        let content = "- [ ] first\n  * [x] nested\n+ [X] plus\nplain line\n[ ] bare";
        let tasks = extract_tasks(content, "f.md", "f.md");
        assert_eq!(tasks.len(), 4);
        assert_eq!(tasks[0].text, "first");
        assert!(!tasks[0].done);
        assert!(tasks[1].done);
        assert_eq!(tasks[1].indent, 2);
        assert!(tasks[2].done);
        assert_eq!(tasks[3].line, 5);
        assert_eq!(tasks[3].file_name, "f.md");
    }

    #[test]
    fn task_marker_only_reads_the_leading_checkbox() {
        assert_eq!(task_marker("- [ ] ship"), Some((2, 5, false)));
        assert_eq!(task_marker("  * [x] nested"), Some((4, 7, true)));
        assert_eq!(task_marker("+ [X] plus"), Some((2, 5, true)));
        assert_eq!(task_marker("[ ] bare"), Some((0, 3, false)));
        // A checkbox inside the task's own text is not the marker.
        assert_eq!(task_marker("- [ ] write the literal [ ] marker"), Some((2, 5, false)));
        assert_eq!(task_marker("just prose"), None);
        assert_eq!(task_marker("- ship it"), None);
        assert_eq!(task_marker("- [ ]"), Some((2, 5, false)));
        assert_eq!(task_marker(""), None);
    }

    #[test]
    fn ticking_a_task_leaves_the_rest_of_the_line_alone() {
        assert_eq!(set_task_state("- [ ] ship", true).as_deref(), Some("- [x] ship"));
        assert_eq!(set_task_state("- [X] ship", false).as_deref(), Some("- [ ] ship"));
        // Already in the requested state: the line comes back unchanged.
        assert_eq!(set_task_state("- [x] ship", true).as_deref(), Some("- [x] ship"));
        assert_eq!(set_task_state("- [ ] write the literal [ ] marker", true).as_deref(), Some("- [x] write the literal [ ] marker"));
        assert_eq!(set_task_state("   - [ ] indented  ", true).as_deref(), Some("   - [x] indented  "));
        assert_eq!(set_task_state("just prose", true), None);
        assert_eq!(task_text("- [x] 📅 2026-01-02 Shipped").as_deref(), Some("📅 2026-01-02 Shipped"));
        assert_eq!(task_text("- [ ] write [ ] literally"), Some("write [ ] literally".to_string()));
    }

    #[test]
    fn due_token_moves_replaces_or_clears_without_touching_the_text() {
        assert_eq!(set_due_token("- [ ] Ship", Some("2026-12-11")), "- [ ] Ship 📅 2026-12-11");
        assert_eq!(set_due_token("- [ ] Ship 📅 2026-12-11", Some("2027-01-05")), "- [ ] Ship 📅 2027-01-05");
        assert_eq!(set_due_token("- [ ] Ship 📅 2026-12-11", None), "- [ ] Ship");
        assert_eq!(set_due_token("- [ ] Ship 📅 2026-12-11 later", None), "- [ ] Ship later");
        assert_eq!(set_due_token("- [ ] Ship  📅  2026-12-11", Some("2027-01-05")), "- [ ] Ship  📅  2027-01-05");
        assert_eq!(set_due_token("- [ ] Ship", None), "- [ ] Ship");
        assert_eq!(valid_date("2026-12-1"), None);
        assert_eq!(valid_date("2026-12-11"), Some("2026-12-11".to_string()));
    }

    #[test]
    fn splice_line_keeps_crlf_indentation_and_the_missing_final_newline() {
        let crlf = "- [ ] a\r\n- [ ] b\r\n- [ ] c";
        assert_eq!(line_body(crlf, 2).as_deref(), Some("- [ ] b"));
        assert_eq!(splice_line(crlf, 2, "- [x] b").as_deref(), Some("- [ ] a\r\n- [x] b\r\n- [ ] c"));
        assert_eq!(splice_line("- [ ] a\n", 1, "- [x] a").as_deref(), Some("- [x] a\n"));
        assert_eq!(splice_line("- [ ] a", 1, "- [x] a").as_deref(), Some("- [x] a"));
        assert_eq!(splice_line("- [ ] a", 2, "- [x] a"), None);
    }

    #[test]
    fn tasks_scrape_due_dates_from_the_index() {
        let root = temp_vault("due");
        write(&root.join("Board.md"), "- [ ] Ship Zephyr\n- [x] 📅 2026-01-02 Shipped\n");
        let index = build_index(&root);
        let ship = index.tasks.iter().find(|t| t.text == "Ship Zephyr").expect("task");
        assert_eq!(ship.due, None);
        let shipped = index.tasks.iter().find(|t| t.text.contains("Shipped")).expect("task");
        assert_eq!(shipped.due.as_deref(), Some("2026-01-02"));
        fs::remove_dir_all(&root).ok();
    }

    /// A state with a vault already chosen, which is what every file command needs.
    fn vault_state(root: &Path) -> AppState {
        let state = AppState::default();
        *state.vault.lock().unwrap() = Some(root.canonicalize().unwrap());
        state
    }

    #[test]
    fn a_task_edit_checks_the_version_and_the_text_it_believes_it_sees() {
        let root = temp_vault("task-edit");
        // CRLF, an indented subtask, a trailing space and no final newline:
        // none of that may move when a checkbox or a date changes.
        let note = root.join("Board.md");
        write(&note, "- [ ] Ship 📅 2026-01-02  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose");
        let state = vault_state(&root);
        let vault = root.canonicalize().unwrap();
        let rev = revision_of(fs::read(&note).unwrap().as_slice());

        // The text the index reports for this line, due token included.
        let flip = apply_task_edit_at(&state, &vault, &note, 1, Some("Ship 📅 2026-01-02"), Some(&rev), Some(true), None).unwrap();
        assert_eq!(flip.status, "saved");
        assert_eq!(flip.line_text.as_deref(), Some("- [x] Ship 📅 2026-01-02  "));
        assert_eq!(fs::read_to_string(&note).unwrap(), "- [x] Ship 📅 2026-01-02  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose");

        // The date moves, and the marker stays as it is.
        let disk = disk_state_at(&note);
        let moved = apply_task_edit_at(&state, &vault, &note, 1, None, Some(disk.revision.as_str()), None, Some("2027-03-04")).unwrap();
        assert_eq!(moved.status, "saved");
        assert_eq!(moved.line_text.as_deref(), Some("- [x] Ship 📅 2027-03-04  "));
        let cleared = apply_task_edit_at(&state, &vault, &note, 1, None, None, None, Some("")).unwrap();
        assert_eq!(cleared.status, "saved");
        assert_eq!(cleared.line_text.as_deref(), Some("- [x] Ship  "));

        // A line that is not a task, and a line past the end.
        assert_eq!(apply_task_edit_at(&state, &vault, &note, 4, None, None, Some(true), None).unwrap().status, "stale");
        assert_eq!(apply_task_edit_at(&state, &vault, &note, 9, None, None, Some(true), None).unwrap().status, "stale");

        // The text moved under the caller: the line is reported, not rewritten.
        let stale = apply_task_edit_at(&state, &vault, &note, 1, Some("Ship Zephyr"), None, Some(false), None).unwrap();
        assert_eq!(stale.status, "stale");
        assert_eq!(stale.line_text.as_deref(), Some("- [x] Ship  "));
        // The message shows the line trimmed; line_text keeps the bytes as they are.
        assert_eq!(stale.message.as_deref(), Some("line 1 now reads \"- [x] Ship\""));
        assert_eq!(fs::read_to_string(&note).unwrap(), "- [x] Ship  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose");

        // An already-ticked task is untouched, and says so.
        let same = apply_task_edit_at(&state, &vault, &note, 3, Some("Done"), None, Some(true), None).unwrap();
        assert_eq!(same.status, "unchanged");
        assert_eq!(same.message, None);

        // A version that is not what the disk holds: conflict, and nothing written.
        let before = fs::read_to_string(&note).unwrap();
        let clash = apply_task_edit_at(&state, &vault, &note, 3, Some("Done"), Some("v0-0000000000000000-0000000000000000"), Some(false), None).unwrap();
        assert_eq!(clash.status, "conflict");
        assert_eq!(clash.revision, revision_of(before.as_bytes()));
        assert_eq!(fs::read_to_string(&note).unwrap(), before);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn revisions_come_from_the_bytes_not_the_clock() {
        assert_eq!(revision_of(b"hello"), revision_of(b"hello"));
        assert_ne!(revision_of(b"hello"), revision_of(b"hell o"));
        assert_ne!(revision_of(b"hello"), revision_of(b"helloo"));
        assert!(revision_of(b"").starts_with("v0-"));
        assert_eq!(revision_of(b"hello").len(), 3 + 16 + 1 + 16);
    }

    #[test]
    fn a_save_checks_the_version_it_thinks_it_read() {
        let root = temp_vault("guarded");
        let note = root.join("Alpha.md");
        write(&note, "one\n");
        let state = vault_state(&root);
        let vault = root.canonicalize().unwrap();
        let mine = "two\n";
        let saved = save_at(&state, &note, mine, Some(&revision_of(b"one\n"))).unwrap();
        assert_eq!(saved.status, "saved");
        assert_eq!(saved.revision, revision_of(mine.as_bytes()));
        assert_eq!(fs::read_to_string(&note).unwrap(), mine);

        // Something else rewrote the file: the save is refused, the draft is kept.
        fs::write(&note, "three\n").unwrap();
        let clash = save_at(&state, &note, "four\n", Some(&revision_of(mine.as_bytes()))).unwrap();
        assert_eq!(clash.status, "conflict");
        assert_eq!(clash.disk_revision.as_deref(), Some(revision_of(b"three\n").as_str()));
        assert_eq!(clash.disk_content.as_deref(), Some("three\n"));
        assert_eq!(fs::read_to_string(&note).unwrap(), "three\n");
        let journaled = journal_read_at(&vault, &note).unwrap().expect("draft kept");
        assert_eq!(journaled.content, "four\n");

        // Overwriting deliberately clears the journal.
        let forced = save_at(&state, &note, "five\n", None).unwrap();
        assert_eq!(forced.status, "saved");
        assert!(journal_read_at(&vault, &note).unwrap().is_none());
        assert_eq!(fs::read_to_string(&note).unwrap(), "five\n");

        // Same bytes as the disk: reported as saved without touching anything.
        let noop = save_at(&state, &note, "five\n", Some(&revision_of(b"five\n"))).unwrap();
        assert_eq!(noop.status, "saved");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_save_replaces_the_file_and_never_leaves_a_temp_behind() {
        let root = temp_vault("temp-write");
        let note = root.join("Alpha.md");
        write(&note, "one\n");
        #[cfg(unix)]
        std::fs::hard_link(&note, root.join("hard.md")).unwrap();
        let state = vault_state(&root);
        save_at(&state, &note, "two\n", Some(&revision_of(b"one\n"))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            // The temp is renamed over the note, so the note's old inode is never
            // deleted: the second name still holds the bytes that were there before,
            // and the note itself points at the new ones.
            assert_eq!(fs::read_to_string(&note).unwrap(), "two\n");
            assert_eq!(fs::read_to_string(root.join("hard.md")).unwrap(), "one\n");
            assert_eq!(fs::metadata(&note).unwrap().nlink(), 1);
            assert_eq!(fs::metadata(root.join("hard.md")).unwrap().nlink(), 1);
        }
        let leftovers: Vec<String> = fs::read_dir(&root)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(".zephyr-"))
            .collect();
        assert_eq!(leftovers, Vec::<String>::new(), "temporary files left behind");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_save_to_a_vanished_file_does_not_create_one() {
        let root = temp_vault("vanished");
        let note = root.join("Alpha.md");
        write(&note, "one\n");
        let state = vault_state(&root);
        fs::remove_file(&note).unwrap();
        let gone = save_at(&state, &note, "two\n", Some(&revision_of(b"one\n"))).unwrap();
        assert_eq!(gone.status, "missing");
        assert!(!note.exists(), "Zephyr recreated a file the user deleted");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_new_file_is_created_exclusively() {
        let root = temp_vault("create");
        let note = root.join("New.md");
        let state = vault_state(&root);
        let made = create_at(&state, &note, "fresh\n").unwrap();
        assert_eq!(made.status, "created");
        assert_eq!(fs::read_to_string(&note).unwrap(), "fresh\n");
        assert!(create_at(&state, &note, "clobbered\n").is_err());
        assert_eq!(fs::read_to_string(&note).unwrap(), "fresh\n", "an existing file was overwritten");
        // A folder that does not exist yet is made, not escaped.
        let nested = root.join("Deep/Newer.md");
        assert_eq!(create_at(&state, &nested, "x\n").unwrap().status, "created");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_delete_moves_the_file_to_the_trash_the_index_skips() {
        let root = temp_vault("trash");
        write(&root.join("Alpha.md"), "one\n");
        write(&root.join("Beta.md"), "two\n");
        let vault = root.canonicalize().unwrap();
        assert_eq!(build_index(&vault).stats.notes, 2);
        let trashed = move_to_trash(&vault, &vault.join("Alpha.md")).unwrap();
        assert_eq!(trashed.file_name().unwrap().to_string_lossy(), "Alpha.md");
        assert!(!vault.join("Alpha.md").exists());
        assert_eq!(fs::read_to_string(&trashed).unwrap(), "one\n", "the bytes are recoverable");
        assert_eq!(build_index(&vault).stats.notes, 1, ".trash is not vault content");
        // Deleting the same name twice does not overwrite the first copy.
        write(&root.join("Alpha.md"), "three\n");
        let again = move_to_trash(&vault, &vault.join("Alpha.md")).unwrap();
        assert_eq!(again.file_name().unwrap().to_string_lossy(), "Alpha.md~2");
        assert_eq!(fs::read_to_string(&trashed).unwrap(), "one\n");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn disk_state_and_note_reads_report_the_version_without_guessing() {
        let root = temp_vault("disk-state");
        write(&root.join("Crlf.md"), "a\r\nb\r\n");
        let hit = disk_state_at(&root.join("Crlf.md"));
        assert!(hit.exists);
        assert_eq!(hit.revision, revision_of("a\r\nb\r\n".as_bytes()));
        assert_eq!(hit.bytes, 6);
        let miss = disk_state_at(&root.join("Ghost.md"));
        assert!(!miss.exists);
        assert_eq!(miss.revision, "");
        let crlf = read_content_at(&root.join("Crlf.md")).unwrap();
        assert_eq!(crlf.eol, "crlf");
        assert!(crlf.final_newline);
        write(&root.join("Lf.md"), "a\nb");
        let lf = read_content_at(&root.join("Lf.md")).unwrap();
        assert_eq!(lf.eol, "lf");
        assert!(!lf.final_newline);
        assert!(read_content_at(&root.join("Ghost.md")).is_err());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn index_resolves_links_backlinks_unresolved_and_stats() {
        let root = temp_vault("index");
        write(
            &root.join("alpha.md"),
            "# Alpha\nlinks to [[beta]] and [[ghost]]\n- [ ] todo\n- [x] done\n",
        );
        write(&root.join("sub").join("beta.md"), "# Beta\n[[alpha]]\n");
        let index = build_index(&root);
        assert_eq!(index.stats.notes, 2);
        assert_eq!(index.stats.edges, 2);
        assert_eq!(index.stats.unresolved, 1);
        assert_eq!(index.stats.tasks, 2);
        assert_eq!(index.stats.done_tasks, 1);
        assert!(index.nodes.iter().any(|n| !n.resolved && n.name == "ghost"));

        let beta = resolve_note(&index, &root, "beta").expect("bare name resolves");
        assert_eq!(index.backlinks.get(&beta).map(|v| v.len()), Some(1));
        assert_eq!(resolve_note(&index, &root, "sub/beta.md").expect("relative resolves"), beta);
        assert_eq!(resolve_note(&index, &root, "beta.md").expect("suffix resolves"), beta);
        assert_eq!(resolve_note(&index, &root, &beta).expect("absolute resolves"), beta);
        assert!(resolve_note(&index, &root, "nope").is_none());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn index_skips_junk_dirs_and_accepts_uppercase_extension() {
        let root = temp_vault("junk");
        write(&root.join("notes.md"), "hi");
        write(&root.join(".git").join("x.md"), "junk");
        write(&root.join(".obsidian").join("y.md"), "junk");
        write(&root.join(".trash").join("z.md"), "junk");
        write(&root.join("node_modules").join("w.md"), "junk");
        write(&root.join("UPPER.MD"), "hi there");
        let index = build_index(&root);
        assert_eq!(index.stats.notes, 2);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn freshness_probe_detects_new_files() {
        let root = temp_vault("fresh");
        write(&root.join("a.md"), "one");
        let state = AppState::default();
        let first = index_for(&root, &state, false).unwrap();
        assert!(is_fresh(&root, &first));
        std::thread::sleep(std::time::Duration::from_millis(30));
        write(&root.join("b.md"), "two");
        assert!(!is_fresh(&root, &first));
        let second = index_for(&root, &state, false).unwrap();
        assert_eq!(second.stats.notes, 2);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn cache_is_reused_when_clean_and_forced_rebuild_after_write() {
        let root = temp_vault("cache");
        write(&root.join("a.md"), "one");
        let state = AppState::default();
        let first = index_for(&root, &state, false).unwrap();
        assert_eq!(first.stats.notes, 1);
        let again = index_for(&root, &state, false).unwrap();
        assert_eq!(first.stats.notes, again.stats.notes);
        assert_eq!(first.generated_ms, again.generated_ms);
        // A warm hit hands out the same index; it must not deep-copy the vault.
        assert!(Arc::ptr_eq(&first, &again), "warm hit deep-cloned the index");
        fs::write(root.join("c.md"), "three").unwrap();
        mark_changed(&state.changes);
        let third = index_for(&root, &state, false).unwrap();
        assert_eq!(third.stats.notes, 2);
        // A rebuild hands out a new index. (Comparing generated_ms here was
        // flaky: a fast rebuild lands in the same millisecond.)
        assert!(!Arc::ptr_eq(&first, &third), "dirty vault was not rebuilt");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn frontmatter_is_split_only_when_it_opens_the_note() {
        let (fm, body) = split_frontmatter("---\ntags: a\n---\n# Title\n");
        assert_eq!(fm, Some("tags: a\n"));
        assert_eq!(body, "# Title\n");
        let (fm, body) = split_frontmatter("\u{feff}---\r\ntitle: x\r\n...\r\nbody");
        assert_eq!(fm, Some("title: x\r\n"));
        assert_eq!(body, "body");
        // Not at the top, or never closed: ordinary Markdown.
        assert_eq!(split_frontmatter("text\n---\ntags: a\n---\n").0, None);
        assert_eq!(split_frontmatter("---\ntags: a\nno end\n").0, None);
        assert_eq!(split_frontmatter("--- \n").0, None);
    }

    #[test]
    fn frontmatter_tags_in_every_common_shape() {
        assert_eq!(frontmatter_tags("tags: daily"), vec!["daily"]);
        assert_eq!(frontmatter_tags("tags: a, b c"), vec!["a", "b", "c"]);
        assert_eq!(frontmatter_tags("tags: [Work, \"#Project/Alpha\", 'x']"), vec!["work", "project/alpha", "x"]);
        assert_eq!(frontmatter_tags("title: t\ntags:\n  - one\n  - \"two\"\n\n- three\nauthor: me"), vec!["one", "two", "three"]);
        assert_eq!(frontmatter_tags("Tag: solo"), vec!["solo"]);
        // Nested keys, other keys, numbers and junk are not tags.
        assert!(frontmatter_tags("meta:\n  tags: nested").is_empty());
        assert!(frontmatter_tags("title: tags are here").is_empty());
        assert_eq!(frontmatter_tags("tags: [2024, ok, \"two words\"]"), vec!["ok", "two", "words"]);
        assert_eq!(frontmatter_tags("tags: a!b, c"), vec!["c"]);
    }

    #[test]
    fn inline_tags_follow_the_preview_rule() {
        let body = "# Heading\nA #Tag and (#paren) and #nested/deep-tag_1.\n\
                    url https://x.com/#frag, [[Note#Section]], #123 issue, mid#word\n\
                    `#code` but #after-code\n```\n#in-fence\n```\n~~~\n#also-fenced\n~~~\n#back";
        assert_eq!(inline_tags(body), vec!["tag", "paren", "nested/deep-tag_1", "after-code", "back"]);
        assert_eq!(inline_tags("#café #日本"), vec!["café", "日本"]);
    }

    #[test]
    fn note_tags_merge_frontmatter_and_body_and_the_index_counts_notes() {
        let root = temp_vault("tags");
        write(&root.join("a.md"), "---\ntags: [work, idea]\n---\nBody #Idea #idea #later\n");
        write(&root.join("b.md"), "Just #work here, and #work again.\n");
        write(&root.join("c.md"), "---\ntitle: no tags\n---\n# Plain\n");
        let index = build_index(&root);
        let a = index.files.iter().find(|f| f.name == "a.md").unwrap();
        assert_eq!(a.tags, vec!["idea", "later", "work"]);
        let c = index.files.iter().find(|f| f.name == "c.md").unwrap();
        assert!(c.tags.is_empty());
        let counts: Vec<(&str, usize)> = index.tags.iter().map(|t| (t.tag.as_str(), t.count)).collect();
        assert_eq!(counts, vec![("work", 2), ("idea", 1), ("later", 1)]);
        assert_eq!(index.stats.tags, 3);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn vault_scope_allows_inside_and_refuses_outside() {
        let root = temp_vault("scope");
        write(&root.join("a.md"), "one");
        let vault = root.canonicalize().unwrap();
        // Existing note, the vault itself, and a note in a folder not yet made.
        assert!(inside_vault(&vault, &root.join("a.md")).is_ok());
        assert!(inside_vault(&vault, &root).is_ok());
        assert!(inside_vault(&vault, &root.join("New/Folder/b.md")).is_ok());
        // Escapes: parent segments, a sibling folder, relative paths.
        assert!(inside_vault(&vault, &root.join("../x.md")).is_err());
        assert!(inside_vault(&vault, &root.join("sub/../../x.md")).is_err());
        assert!(inside_vault(&vault, &std::env::temp_dir().join("elsewhere.md")).is_err());
        assert!(inside_vault(&vault, Path::new("a.md")).is_err());
        let sibling = PathBuf::from(format!("{}-sibling", root.display()));
        assert!(inside_vault(&vault, &sibling.join("x.md")).is_err(), "prefix match is not containment");
        fs::remove_dir_all(&root).ok();
    }

    #[cfg(unix)]
    #[test]
    fn vault_scope_refuses_symlinks_that_lead_outside() {
        let root = temp_vault("symlink");
        let outside = temp_vault("symlink-outside");
        let vault = root.canonicalize().unwrap();
        std::os::unix::fs::symlink(&outside, root.join("out")).unwrap();
        std::os::unix::fs::symlink(outside.join("missing.md"), root.join("dangling.md")).unwrap();
        assert!(inside_vault(&vault, &root.join("out/x.md")).is_err());
        assert!(inside_vault(&vault, &root.join("dangling.md")).is_err());
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&outside).ok();
    }

    #[test]
    fn open_external_refuses_non_web_links() {
        for url in ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "/usr/bin/xterm",
                    "https://example.com/ --flag", "https://example.com/\nx", "-https://x"] {
            assert!(open_external(url.to_string()).is_err(), "{url:?} was accepted");
        }
    }

    #[test]
    fn rename_refuses_dot_only_names() {
        let root = temp_vault("dots");
        write(&root.join("a.md"), "one");
        let dirty = AtomicU64::new(0);
        let path = root.join("a.md").to_string_lossy().to_string();
        assert!(rename_note_at(path.clone(), "..".into(), &dirty).is_err());
        assert!(rename_note_at(path, "...".into(), &dirty).is_err());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn edit_stamped_at_scan_start_marks_the_index_stale() {
        let root = temp_vault("race");
        write(&root.join("a.md"), "one");
        let index = build_index(&root);
        assert!(is_fresh(&root, &index));
        // An edit landing in the same millisecond the scan began may have been
        // written after the scan read the file: it must not count as fresh.
        let stamp = UNIX_EPOCH + std::time::Duration::from_millis(index.scan_started_ms);
        fs::File::options()
            .write(true)
            .open(root.join("a.md"))
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        assert!(!is_fresh(&root, &index), "same-millisecond edit was treated as fresh");
        fs::remove_dir_all(&root).ok();
    }

    /// Backdate a file, so the probe's "stamped at or after the scan" rule cannot
    /// be what makes these checks pass: only the path set may.
    fn backdate(path: &Path, ms_ago: u64) {
        let stamp = std::time::SystemTime::now() - std::time::Duration::from_millis(ms_ago);
        fs::File::options().write(true).open(path).unwrap().set_modified(stamp).unwrap();
    }

    #[test]
    fn an_outside_rename_that_keeps_the_mtime_is_seen() {
        let root = temp_vault("rename-mtime");
        write(&root.join("Alpha.md"), "a");
        write(&root.join("Beta.md"), "b");
        backdate(&root.join("Alpha.md"), 60_000);
        backdate(&root.join("Beta.md"), 60_000);
        let state = AppState::default();
        let first = index_for(&root, &state, false).unwrap();
        // fs::rename keeps the mtime and the count; no watcher event is sent here.
        fs::rename(root.join("Alpha.md"), root.join("Renamed.md")).unwrap();
        assert!(!is_fresh(&root, &first), "a rename with the same mtime looked fresh");
        let second = index_for(&root, &state, false).unwrap();
        let names: Vec<&str> = second.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["Beta.md", "Renamed.md"]);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_delete_plus_a_create_that_keeps_the_count_is_seen() {
        let root = temp_vault("swap");
        write(&root.join("Alpha.md"), "a");
        backdate(&root.join("Alpha.md"), 60_000);
        let state = AppState::default();
        let first = index_for(&root, &state, false).unwrap();
        fs::remove_file(root.join("Alpha.md")).unwrap();
        write(&root.join("Gamma.md"), "g");
        backdate(&root.join("Gamma.md"), 60_000);
        let second = index_for(&root, &state, false).unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert_eq!(second.files[0].name, "Gamma.md");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_change_during_a_scan_is_not_cleared_by_that_scan() {
        let root = temp_vault("mid-scan");
        write(&root.join("Alpha.md"), "a");
        backdate(&root.join("Alpha.md"), 60_000);
        let state = AppState::default();
        // A scan reads the counter (0), a change lands while it runs (counter 1),
        // and the scan finishes and is cached with the value it started from.
        let during = Arc::new(build_index_at(&root, state.changes.load(Ordering::SeqCst)));
        mark_changed(&state.changes);
        *state.cache.lock().unwrap() = Some(during.clone());
        // The finished scan did not clear anything: the next request builds again.
        let next = index_for(&root, &state, false).unwrap();
        assert!(!Arc::ptr_eq(&during, &next), "a change during the scan was forgotten");
        assert_eq!(next.generation, 1);
        // And now it is fresh: no further change, same files.
        assert!(Arc::ptr_eq(&next, &index_for(&root, &state, false).unwrap()));
        // An older build that finishes last does not replace the newer one.
        keep_newest(&mut state.cache.lock().unwrap(), Arc::new(build_index_at(&root, 0)));
        assert_eq!(state.cache.lock().unwrap().as_ref().unwrap().generation, 1);
        fs::remove_dir_all(&root).ok();
    }

    /// Throughput smoke test over a synthetic vault: 1200 notes spread across
    /// folders, each with links and tasks. Each measurement is repeated so the
    /// printed numbers are a median, not one lucky pass. The bounds are generous
    /// so a debug build is never flaky.
    #[test]
    fn index_and_search_throughput_on_a_large_vault() {
        let root = temp_vault("throughput");
        let notes = 1200usize;
        let mut seed = 12345u64;
        for i in 0..notes {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let target = (seed >> 16) as usize % notes;
            let folder = if i % 7 == 0 { format!("folder{}", i % 5) } else { String::new() };
            let body = (0..12)
                .map(|k| if k % 4 == 0 { format!("line {k} mentions zephyr") } else { format!("plain line {k}") })
                .collect::<Vec<_>>()
                .join("\n");
            write(
                &root.join(folder).join(format!("note{i}.md")),
                &format!("# Note {i}\n{body}\n[[note{target}]]\n- [ ] task {i}\n- [x] done {i}\n"),
            );
        }

        let median = |runs: &mut Vec<u64>| {
            runs.sort_unstable();
            runs[runs.len() / 2]
        };

        // Cold rebuilds: the walk every vault-open pays for.
        let state = AppState::default();
        let mut cold = Vec::new();
        for _ in 0..3 {
            let started = Instant::now();
            let index = index_for(&root, &state, true).unwrap();
            assert_eq!(index.stats.notes, notes);
            assert_eq!(index.stats.tasks, notes * 2);
            assert!(index.stats.edges > 0);
            cold.push(started.elapsed().as_millis() as u64);
        }
        // Warm hits: freshness probe + cached clone, what typing actually costs.
        let mut warm = Vec::new();
        for _ in 0..5 {
            let started = Instant::now();
            let index = index_for(&root, &state, false).unwrap();
            assert_eq!(index.stats.notes, notes);
            warm.push(started.elapsed().as_millis() as u64);
        }
        let mut search = Vec::new();
        for _ in 0..3 {
            let started = Instant::now();
            let hits = search_in(&root, "zephyr")
                .unwrap_or_else(|e| panic!("search failed: {e}"));
            assert_eq!(hits.len(), MAX_SEARCH_FILES);
            assert!(hits.iter().all(|h| h.matches.len() <= MAX_MATCHES_PER_FILE));
            search.push(started.elapsed().as_millis() as u64);
        }

        let index_ms = median(&mut cold);
        let cache_ms = median(&mut warm);
        let search_ms = median(&mut search);
        println!(
            "throughput over {notes} notes (median of 3): rebuild {index_ms}ms ({}..{}ms), cached refresh {cache_ms}ms ({}..{}ms), search {search_ms}ms ({}..{}ms)",
            cold.iter().min().unwrap(), cold.iter().max().unwrap(),
            warm.iter().min().unwrap(), warm.iter().max().unwrap(),
            search.iter().min().unwrap(), search.iter().max().unwrap()
        );
        assert!(index_ms < 1500, "index took {index_ms}ms");
        assert!(search_ms < 1500, "search took {search_ms}ms");
        fs::remove_dir_all(&root).ok();
    }

    /// A command without `async` runs on the main thread in Tauri 2 (the macro
    /// calls it inline from the IPC handler), so while it works the window cannot
    /// paint or take input. Measured at 10,000 notes: 112 ms for the index rebuild
    /// every autosave asks for, 30 ms for table metadata, 16 ms per search. These
    /// read or compute and never write, so they run on the thread pool instead;
    /// writes and the close handshake stay in order on the main thread.
    #[test]
    fn heavy_commands_stay_off_the_main_thread() {
        let source = include_str!("lib.rs");
        for name in [
            "list_dir", "read_file", "search_files", "vault_index", "get_backlinks", "read_canvas",
            "list_canvas", "get_folder_metadata", "read_asset", "graph_seed", "graph_tick",
        ] {
            let wanted = format!("#[tauri::command(async)]\nfn {name}(");
            assert!(source.contains(&wanted), "{name} must be #[tauri::command(async)]");
        }
    }

    /// Native backend numbers for a generated vault (dev/bench/make_vault.py), not
    /// part of the normal run:
    ///
    ///   ZEPHYR_BENCH_VAULT=/path/to/vault cargo test --release --lib -- --ignored --nocapture bench_vault_at_scale
    ///
    /// Prints one `zephyr-bench:` JSON line (dev/bench/run.py collects it). It writes
    /// and then removes one note, `Bench scratch.md`, to time what a save costs.
    #[test]
    #[ignore]
    fn bench_vault_at_scale() {
        let Ok(dir) = std::env::var("ZEPHYR_BENCH_VAULT") else {
            println!("set ZEPHYR_BENCH_VAULT to a vault made by dev/bench/make_vault.py");
            return;
        };
        let root = PathBuf::from(dir);
        let runs: usize = std::env::var("ZEPHYR_BENCH_RUNS").ok().and_then(|r| r.parse().ok()).unwrap_or(5);
        let ms = |t: Instant| t.elapsed().as_secs_f64() * 1000.0;
        let summary = |mut v: Vec<f64>| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            serde_json::json!({ "median": v[v.len() / 2], "min": v[0], "max": v[v.len() - 1], "runs": v.len() })
        };
        let state = AppState::default();

        let mut cold = Vec::new();
        let mut notes = 0;
        for _ in 0..runs {
            let t = Instant::now();
            let index = index_for(&root, &state, true).unwrap();
            cold.push(ms(t));
            notes = index.stats.notes;
        }
        let mut cached = Vec::new();
        for _ in 0..runs {
            let t = Instant::now();
            index_for(&root, &state, false).unwrap();
            cached.push(ms(t));
        }
        // What one save costs the index: the write marks a change, and the next
        // request rebuilds.
        let scratch = root.join("Bench scratch.md");
        let mut after_save = Vec::new();
        for k in 0..runs {
            fs::write(&scratch, format!("# Scratch\n\nedit {k} links [[Note 1]]\n")).unwrap();
            mark_changed(&state.changes);
            let t = Instant::now();
            index_for(&root, &state, false).unwrap();
            after_save.push(ms(t));
        }
        let index = index_for(&root, &state, false).unwrap();
        let mut metadata = Vec::new();
        for _ in 0..runs {
            let t = Instant::now();
            let rows = build_metadata(&root, &index);
            metadata.push(ms(t));
            assert!(!rows.is_empty() || notes == 0);
        }
        let mut search_common = Vec::new();
        let mut search_rare = Vec::new();
        for _ in 0..runs {
            let t = Instant::now();
            search_in(&root, "zephyr").unwrap();
            search_common.push(ms(t));
            let t = Instant::now();
            search_in(&root, "no such phrase anywhere").unwrap();
            search_rare.push(ms(t));
        }
        fs::remove_file(&scratch).ok();
        // Peak resident memory of this process (Linux), the closest native number
        // to "what does indexing this vault cost".
        let peak_kb = fs::read_to_string("/proc/self/status").ok().and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmHWM:"))
                .and_then(|l| l.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok()))
        });
        let report = serde_json::json!({
            "vault": root.display().to_string(),
            "notes": notes,
            "build": if cfg!(debug_assertions) { "debug" } else { "release" },
            "threads": rayon::current_num_threads(),
            "index_cold_ms": summary(cold),
            "index_cached_ms": summary(cached),
            "index_after_one_save_ms": summary(after_save),
            "metadata_build_ms": summary(metadata),
            "search_common_ms": summary(search_common),
            "search_rare_ms": summary(search_rare),
            "peak_rss_kb": peak_kb,
        });
        println!("zephyr-bench: {report}");
    }

    #[test]
    fn canvas_read_keeps_the_file_as_it_is_and_names_unnamed_edges() {
        let root = temp_vault("canvas-read");
        let path = root.join("Board.canvas");
        fs::write(
            &path,
            r#"{"canvas":"1.0","nodes":[{"id":"a","type":"shape","shape":"hexagon","x":1e9,"y":-1e9,"width":5000,"height":4,"text":"decide","color":"2","zephyrNote":"keep me"},{"id":"b","type":"link","x":10,"y":20,"width":160,"height":50,"link":"welcome.md"},{"id":"c","type":"file","file":"Notes/Beta.md","x":0,"y":0,"width":120,"height":60},{"id":"d","type":"group","x":-40,"y":-40,"width":600,"height":300,"label":"Plan","group":"b"}],"edges":[{"id":"","fromNode":"a","toNode":"b","label":"go","suggestedStyle":3}]}"#,
        )
        .unwrap();
        let read = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
        assert!(!read.read_only, "supported shapes and types were flagged: {:?}", read.problems);
        assert_eq!(read.revision, revision_of(fs::read(&path).unwrap().as_slice()));
        assert_eq!(read.doc.canvas_hint().as_deref(), Some("1.0"));
        assert_eq!(read.doc.nodes.len(), 4);
        // Geometry is not clamped on the way in: the file keeps what it says.
        assert_eq!(read.doc.nodes[0].x, 1e9);
        assert_eq!(read.doc.nodes[0].width, 5000.0);
        assert_eq!(read.doc.nodes[0].shape.as_deref(), Some("hexagon"));
        assert_eq!(read.doc.nodes[0].extra.get("zephyrNote").and_then(|v| v.as_str()), Some("keep me"));
        assert_eq!(read.doc.nodes[2].file.as_deref(), Some("Notes/Beta.md"));
        assert_eq!(read.doc.nodes[3].kind, "group");
        assert_eq!(read.doc.nodes[0].text.as_deref(), Some("decide"));
        assert_eq!(read.doc.nodes[1].text, None, "a node with no text does not gain one");
        assert_eq!(edge_endpoints(&read.doc.edges[0]), ("a".to_string(), "b".to_string()));
        assert_eq!(read.doc.edges[0].from_node.as_deref(), Some("a"), "the file's own spelling is kept");
        assert_eq!(read.doc.edges[0].from_id, None);
        assert_eq!(read.doc.edges[0].extra.get("suggestedStyle").and_then(|v| v.as_i64()), Some(3));
        assert_eq!(read.doc.edges[0].id, "e0");
        assert_eq!(read.problems, vec!["edge 0 has no id, so Zephyr names it \"e0\"".to_string()]);

        // Writing the same document back keeps every field, including the unknown ones.
        let state = vault_state(&root);
        let vault = root.canonicalize().unwrap();
        let wrote = save_canvas_doc(&vault, &state, &path, read.doc.clone(), Some(&read.revision)).unwrap();
        assert_eq!(wrote.status, "saved");
        let again = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
        assert!(!again.read_only, "a board Zephyr wrote itself was unreadable: {:?}", again.problems);
        assert_eq!(again.doc.nodes.len(), 4);
        assert_eq!(again.doc.nodes[0].x, 1e9);
        assert_eq!(again.doc.nodes[0].extra.get("zephyrNote").and_then(|v| v.as_str()), Some("keep me"));
        assert_eq!(again.doc.nodes[0].shape.as_deref(), Some("hexagon"));
        assert_eq!(again.doc.nodes[3].kind, "group");
        assert_eq!(again.doc.edges[0].from_node.as_deref(), Some("a"));
        assert_eq!(again.doc.edges[0].from_id, None);
        assert_eq!(again.doc.edges[0].extra.get("suggestedStyle").and_then(|v| v.as_i64()), Some(3));
        assert_eq!(again.doc.canvas_hint().as_deref(), Some("1.0"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn an_unsupported_canvas_opens_read_only_and_is_never_written_back() {
        let root = temp_vault("canvas-readonly");
        let path = root.join("Alien.canvas");
        let long = "a very long text that Zephyr would otherwise shorten";
        let original = format!(
            r#"{{"nodes":[{{"id":"a","type":"mindmap","x":0,"y":0,"width":100,"height":40}},{{"id":"b","type":"shape","shape":"star","x":10,"y":10,"width":80,"height":40,"text":"{long}"}}],"edges":[]}}"#
        );
        fs::write(&path, &original).unwrap();
        let read = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
        assert!(read.read_only);
        assert_eq!(read.problems.len(), 2, "{:?}", read.problems);
        assert!(read.problems[0].contains("mindmap"));
        assert!(read.problems[1].contains("star"));
        // Nothing Zephyr does not understand gets clamped or dropped on the way in.
        assert_eq!(read.doc.nodes[1].text.as_deref(), Some(long));
        let state = vault_state(&root);
        let vault = root.canonicalize().unwrap();
        let err = save_canvas_doc(&vault, &state, &path, read.doc.clone(), Some(&read.revision)).unwrap_err();
        assert!(err.contains("cannot write this board"), "{err}");
        assert_eq!(fs::read_to_string(&path).unwrap(), original, "a refused write touched the file");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn canvas_rejects_duplicate_ids_dangling_edges_and_huge_files() {
        let root = temp_vault("canvas-bad");
        let dup = root.join("dup.canvas");
        fs::write(&dup, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"a","x":1,"y":1}]}"#).unwrap();
        assert!(read_canvas_at(dup.to_string_lossy().to_string()).unwrap_err().contains("Duplicate canvas node id"));

        // Two edges sharing an id would both go on one Delete: refused, as before.
        let dup_edge = root.join("dup-edge.canvas");
        fs::write(&dup_edge, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"b","x":1,"y":1}],"edges":[{"id":"x","fromId":"a","toId":"b"},{"id":" x ","fromId":"b","toId":"a"}]}"#).unwrap();
        assert!(read_canvas_at(dup_edge.to_string_lossy().to_string()).unwrap_err().contains("Duplicate canvas edge id"));

        // A generated name never collides with an id another edge already has.
        let named = root.join("named.canvas");
        fs::write(&named, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"b","x":1,"y":1}],"edges":[{"id":"e1","fromId":"a","toId":"b"},{"id":"","fromId":"b","toId":"a"}]}"#).unwrap();
        let read = read_canvas_at(named.to_string_lossy().to_string()).unwrap();
        assert_eq!(read.doc.edges[0].id, "e1");
        assert_eq!(read.doc.edges[1].id, "e1-1");
        assert_eq!(read.problems.last().map(String::as_str), Some("edge 1 has no id, so Zephyr names it \"e1-1\""));

        let dangling = root.join("bad.canvas");
        fs::write(&dangling, r#"{"nodes":[{"id":"a","x":0,"y":0}],"edges":[{"id":"e","fromId":"a","toId":"ghost"}]}"#).unwrap();
        assert!(read_canvas_at(dangling.to_string_lossy().to_string()).unwrap_err().contains("not on the canvas"));

        let linkless = root.join("linkless.canvas");
        fs::write(&linkless, r#"{"nodes":[{"id":"a","type":"link","x":0,"y":0,"link":"   "}]}"#).unwrap();
        assert!(read_canvas_at(linkless.to_string_lossy().to_string()).unwrap_err().contains("has no target"));

        let fileless = root.join("fileless.canvas");
        fs::write(&fileless, r#"{"nodes":[{"id":"a","type":"file","x":0,"y":0,"width":80,"height":40}]}"#).unwrap();
        assert!(read_canvas_at(fileless.to_string_lossy().to_string()).unwrap_err().contains("has no file or url"));

        let nameless = root.join("nameless.canvas");
        fs::write(&nameless, r#"{"nodes":[{"id":"   ","x":0,"y":0}]}"#).unwrap();
        assert!(read_canvas_at(nameless.to_string_lossy().to_string()).unwrap_err().contains("without an id"));

        let edgeless = root.join("edgeless.canvas");
        fs::write(&edgeless, r#"{"nodes":[{"id":"a","x":0,"y":0}],"edges":[{"id":"e"}]}"#).unwrap();
        assert!(read_canvas_at(edgeless.to_string_lossy().to_string()).unwrap_err().contains("has no endpoints"));

        let huge = root.join("huge.canvas");
        let junk = "x".repeat(MAX_CANVAS_BYTES + 1);
        fs::write(&huge, format!("{{\"nodes\":[],\"junk\":\"{junk}\"}}")).unwrap();
        assert!(read_canvas_at(huge.to_string_lossy().to_string()).unwrap_err().contains("too large"));

        let many = root.join("many.canvas");
        let mut node_json = String::new();
        for i in 0..MAX_CANVAS_NODES + 1 {
            if i > 0 {
                node_json.push(',');
            }
            node_json.push_str(&format!("{{\"id\":\"n{i}\",\"x\":0,\"y\":0}}"));
        }
        fs::write(&many, format!("{{\"nodes\":[{node_json}],\"edges\":[]}}")).unwrap();
        assert!(read_canvas_at(many.to_string_lossy().to_string()).unwrap_err().contains("max"));

        // A candidate too big to write is refused before the original is touched.
        let board = root.join("Board.canvas");
        fs::write(&board, r#"{"nodes":[{"id":"a","x":0,"y":0,"width":100,"height":40,"text":"small"}],"edges":[]}"#).unwrap();
        let before = fs::read_to_string(&board).unwrap();
        // A node with no `type` is read as text, and said to be.
        let opened = read_canvas_at(board.to_string_lossy().to_string()).unwrap();
        assert!(!opened.read_only);
        assert_eq!(opened.problems, vec!["node \"a\" has no type, so Zephyr reads it as text".to_string()]);
        let state = vault_state(&root);
        let vault = root.canonicalize().unwrap();
        let mut fat = read_canvas_at(board.to_string_lossy().to_string()).unwrap().doc;
        fat.nodes[0].text = Some("z".repeat(MAX_CANVAS_TEXT));
        for i in 1..MAX_CANVAS_NODES {
            fat.nodes.push(CanvasNode {
                id: format!("n{i}"),
                kind: "text".to_string(),
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: 40.0,
                text: Some("z".repeat(MAX_CANVAS_TEXT)),
                ..CanvasNode::default()
            });
        }
        let err = save_canvas_doc(&vault, &state, &board, fat, None).unwrap_err();
        assert!(err.contains("did not write it"), "{err}");
        assert_eq!(fs::read_to_string(&board).unwrap(), before, "an oversized canvas clobbered the file");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn list_canvas_finds_canvas_files_and_skips_junk_dirs() {
        let root = temp_vault("canvas-list");
        write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
        write(&root.join("sub").join("other.canvas"), r#"{"nodes":[],"edges":[]}"#);
        write(&root.join(".trash").join("Junk.canvas"), r#"{"nodes":[],"edges":[]}"#);
        write(&root.join("UPPER.CANVAS"), r#"{"nodes":[],"edges":[]}"#);
        write(&root.join("note.md"), "not a canvas");
        let entries = list_canvas_in(&root).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["Board.canvas", "other.canvas", "UPPER.CANVAS"]);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rename_note_keeps_an_explicit_extension() {
        let root = temp_vault("rename-ext");
        write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
        write(&root.join("Note.md"), "hi");
        let state = AppState::default();
        let canvas = rename_note_at(root.join("Board.canvas").to_string_lossy().to_string(), "Plan.canvas".to_string(), &state.changes).unwrap();
        assert_eq!(Path::new(&canvas).file_name().unwrap().to_string_lossy(), "Plan.canvas");
        let note = rename_note_at(root.join("Note.md").to_string_lossy().to_string(), "Renamed".to_string(), &state.changes).unwrap();
        assert_eq!(Path::new(&note).file_name().unwrap().to_string_lossy(), "Renamed.md");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_rename_keeps_the_documents_type_and_the_dots_in_its_title() {
        let root = temp_vault("rename-dots");
        write(&root.join("Alpha.md"), "a");
        write(&root.join("Taken.md"), "t");
        write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
        let state = AppState::default();
        let at = |name: &str| root.join(name).to_string_lossy().to_string();

        // A dot in the title is not an extension: the note stays a note, in the tree.
        let renamed = rename_note_at(at("Alpha.md"), "Release 1.2".into(), &state.changes).unwrap();
        assert_eq!(renamed, at("Release 1.2.md"));
        assert!(!root.join("Alpha.md").exists(), "the old path is gone");
        assert!(!root.join("Release 1.2").exists(), "no extension-less file was made");
        let index = build_index(&root);
        assert!(index.files.iter().any(|f| f.path == renamed), "the renamed note is still indexed");

        // Typing the note's own extension is the same rename.
        let again = rename_note_at(renamed.clone(), "Release 1.3.MD".into(), &state.changes).unwrap();
        assert_eq!(again, at("Release 1.3.md"));

        // A note never becomes a canvas, nor a canvas a note.
        let err = rename_note_at(again.clone(), "Plan.canvas".into(), &state.changes).unwrap_err();
        assert!(err.contains("cannot become a canvas"), "{err}");
        assert!(root.join("Release 1.3.md").exists());
        let err = rename_note_at(at("Board.canvas"), "Plan.md".into(), &state.changes).unwrap_err();
        assert!(err.contains("cannot become a note"), "{err}");
        let board = rename_note_at(at("Board.canvas"), "Plan v2".into(), &state.changes).unwrap();
        assert_eq!(board, at("Plan v2.canvas"));

        // A collision changes nothing.
        let err = rename_note_at(again.clone(), "Taken".into(), &state.changes).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(fs::read_to_string(root.join("Taken.md")).unwrap(), "t");
        assert!(root.join("Release 1.3.md").exists(), "the old name survives a refused rename");
        fs::remove_dir_all(&root).ok();
    }

    /// tests/fixtures/link-resolution.json: the same answers the page (qol.js) and
    /// the Python harness give.
    #[test]
    fn links_resolve_like_the_page_and_the_harness() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/link-resolution.json")).unwrap();
        let root = PathBuf::from("/vault");
        let abs = |rel: &str| root.join(rel).to_string_lossy().to_string();
        let files: Vec<String> = fixture["files"].as_array().unwrap().iter().map(|f| abs(f.as_str().unwrap())).collect();
        let table = LinkTable::new(&root, files.iter().map(String::as_str));
        for case in fixture["resolve"].as_array().unwrap() {
            let link = case["link"].as_str().unwrap();
            let got = table.resolve(link);
            let want = case["path"].as_str().map(abs);
            assert_eq!(got.path, want, "link {link:?}: {}", case["why"]);
            let candidates: Vec<String> = case["candidates"].as_array().unwrap().iter().map(|c| abs(c.as_str().unwrap())).collect();
            assert_eq!(got.candidates, candidates, "candidates for {link:?}");
        }
        assert_eq!(table.resolve(&abs("Projects/Gamma.md")).path, Some(abs("Projects/Gamma.md")));
        for case in fixture["extract"].as_array().unwrap() {
            let want: Vec<String> = case["links"].as_array().unwrap().iter().map(|l| l.as_str().unwrap().to_string()).collect();
            assert_eq!(extract_links(case["text"].as_str().unwrap()), want, "{}", case["text"]);
        }
    }

    /// tests/fixtures/text-rules.json: revisions, line endings, task lines and
    /// line splicing, the same cases the harness and the page run. lib.rs is the
    /// reference: where the others differ, they are wrong.
    #[test]
    fn shared_text_rules_hold() {
        let f: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/text-rules.json")).unwrap();
        let opt = |v: &serde_json::Value| v.as_str().map(str::to_string);
        for c in f["revision"].as_array().unwrap() {
            let text = c["text"].as_str().unwrap();
            assert_eq!(revision_of(text.as_bytes()), c["revision"].as_str().unwrap(), "revision of {text:?}");
        }
        for c in f["eol"].as_array().unwrap() {
            let root = temp_vault("text-rules-eol");
            let path = root.join("n.md");
            fs::write(&path, c["text"].as_str().unwrap()).unwrap();
            let read = read_content_at(&path).unwrap();
            assert_eq!(read.eol, c["eol"].as_str().unwrap(), "eol of {:?}", c["text"]);
            assert_eq!(read.final_newline, c["final_newline"].as_bool().unwrap(), "final newline of {:?}", c["text"]);
            fs::remove_dir_all(&root).ok();
        }
        for c in f["task_line"].as_array().unwrap() {
            let line = c["line"].as_str().unwrap();
            let got = if task_marker(line).is_none() {
                None
            } else {
                let mut out = line.to_string();
                if let Some(done) = c["done"].as_bool() {
                    out = set_task_state(&out, done).unwrap();
                }
                if let Some(due) = c["due"].as_str() {
                    out = set_due_token(&out, if due.is_empty() { None } else { Some(due) });
                }
                Some(out)
            };
            assert_eq!(got, opt(&c["expect"]), "task line {line:?}");
        }
        for c in f["task_text"].as_array().unwrap() {
            assert_eq!(task_text(c["line"].as_str().unwrap()), opt(&c["text"]), "task text of {:?}", c["line"]);
        }
        for c in f["line_body"].as_array().unwrap() {
            let got = line_body(c["content"].as_str().unwrap(), c["line"].as_u64().unwrap() as usize);
            assert_eq!(got, opt(&c["expect"]), "line {} of {:?}", c["line"], c["content"]);
        }
        for c in f["splice"].as_array().unwrap() {
            let got = splice_line(c["content"].as_str().unwrap(), c["line"].as_u64().unwrap() as usize, c["body"].as_str().unwrap());
            assert_eq!(got, opt(&c["expect"]), "splice line {} of {:?}", c["line"], c["content"]);
        }
    }

    #[test]
    fn the_index_links_a_partial_path_and_prefers_the_root_note() {
        let root = temp_vault("link-index");
        write(&root.join("Gamma.md"), "root gamma");
        write(&root.join("Projects/Gamma.md"), "project gamma");
        write(&root.join("Hub.md"), "[[Gamma]] [[Projects/Gamma#Plan|Work]] [[Projects/Gamma.md]]");
        let index = build_index(&root);
        let at = |rel: &str| root.join(rel).to_string_lossy().to_string();
        assert_eq!(index.backlinks.get(&at("Gamma.md")).map(Vec::len), Some(1));
        assert_eq!(index.backlinks.get(&at("Projects/Gamma.md")).map(Vec::len), Some(2));
        assert_eq!(index.stats.unresolved, 0);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn frontmatter_fields_fold_lists_and_drop_tags() {
        let fields = frontmatter_fields(
            "status: doing\nowner:\n  - Ada\n  - Grace\ntags: work, deep\nnote: \"long\"\n  continues here\n",
        );
        assert_eq!(fields[0].key, "status");
        assert_eq!(fields[0].value, "doing");
        assert_eq!(fields[1].key, "owner");
        assert_eq!(fields[1].value, "Ada, Grace");
        assert_eq!(fields[2].key, "note");
        assert_eq!(fields[2].value, "\"long\", continues here", "quotes stay, exactly as the preview shows them");
        assert_eq!(fields.len(), 3, "tags belongs to the tag column, not a column of its own");
    }

    #[test]
    fn metadata_rows_describe_every_note() {
        let root = temp_vault("meta");
        write(&root.join("Journal.md"), "---\nstatus: done\n---\nBody body\n");
        write(
            &root.join("Projects/Deep/Nested.md"),
            "---\nstatus: idea\ntags: #deep\n---\nNested body\n- [ ] 📅 2026-12-11 Dig\n",
        );
        write(&root.join("Alpha.md"), "# Alpha\nplain note, no frontmatter\n");
        write(&root.join("Projects/Beta.md"), "---\nowner: ada\n---\n- [x] 📅 2026-01-02 Shipped\n");
        write(&root.join("Gamma.md"), "---\nstatus: idea\n---\n- [ ] Dig deeper\n");
        let state = AppState::default();
        let cache = metadata_for(&root, &state, false).unwrap();
        let row = |name: &str| cache.rows.iter().find(|r| r.name == name).expect("row").clone();
        assert_eq!(cache.rows.len(), 5);
        assert_eq!(row("Journal.md").folder, "");
        assert_eq!(row("Journal.md").fields[0].value, "done");
        assert_eq!(row("Journal.md").words, 6, "frontmatter counts as words, as the stats do");
        assert_eq!(row("Alpha.md").fields, Vec::<MetaField>::new(), "no frontmatter, no columns");
        let nested = row("Nested.md");
        assert_eq!(nested.folder, "Projects/Deep");
        assert_eq!(nested.tags, vec!["deep".to_string()]);
        assert_eq!(nested.open_tasks, 1);
        assert_eq!(nested.done_tasks, 0);
        let beta = row("Beta.md");
        assert_eq!(beta.folder, "Projects");
        assert_eq!(beta.done_tasks, 1);
        assert_eq!(beta.open_tasks, 0);
        assert_eq!(rows_in_folder(&cache.rows, "Projects").len(), 2, "the folder and its subfolder");
        assert_eq!(rows_in_folder(&cache.rows, "Projects/Deep").len(), 1);
        // Writing a note invalidates the rows, because the index behind them rebuilds.
        fs::write(root.join("Journal.md"), "---\nstatus: open\n---\nBody\n").unwrap();
        let rebuilt = metadata_for(&root, &state, false).unwrap();
        assert!(!Arc::ptr_eq(&cache, &rebuilt));
        assert_eq!(
            rebuilt.rows.iter().find(|r| r.name == "Journal.md").unwrap().fields[0].value,
            "open"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn metadata_view_reads_a_large_vault_in_one_go() {
        let root = std::env::temp_dir().join(format!("zephyr-meta-{}-{}", std::process::id(), now_ms()));
        for i in 0..900 {
            let folder = if i % 3 == 0 { "Projects" } else { "" };
            let body = format!("---\nstatus: step{}\nowner: ada\ntags: work\n---\nNote {i}\n", i % 4);
            write(&root.join(folder).join(format!("Note{i}.md")), &body);
        }
        let state = AppState::default();
        let started = Instant::now();
        let cache = metadata_for(&root, &state, false).unwrap();
        let ms = started.elapsed().as_millis();
        assert_eq!(cache.rows.len(), 900);
        assert!(cache.rows.iter().all(|r| r.fields.len() == 2), "tags is not a column");
        assert_eq!(rows_in_folder(&cache.rows, "Projects").len(), 300);
        assert!(ms < 600, "the database view crawled: {ms}ms");
        assert!(Arc::ptr_eq(&cache, &metadata_for(&root, &state, false).unwrap()));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn base64_round_trips_every_length() {
        for len in 0..200 {
            let bytes: Vec<u8> = (0..len).map(|i| (i * 7 + 13) as u8).collect();
            assert_eq!(base64_decode(&base64_encode(&bytes)).expect("decoded"), bytes);
        }
        assert!(base64_decode("!!!! not base64").is_err());
        assert!(base64_decode("AAAAB").is_err(), "a lone leftover nibble is not base64");
    }

    #[test]
    fn attachments_land_beside_the_note_and_read_back() {
        let root = temp_vault("attach");
        write(&root.join("Projects/Beta.md"), "# Beta\n");
        let note = root.join("Projects/Beta.md");
        let png: Vec<u8> = [0x89u8, 80, 78, 71, 13, 10, 26, 10]
            .into_iter()
            .chain((0..40u8).map(|i| i))
            .collect();
        let saved = save_attachment_at(&note, "screenshot 2026?!png", &png).expect("saved");
        assert_eq!(saved.mime, "image/png");
        assert_eq!(saved.bytes, png.len());
        assert!(saved.rel.starts_with(".attachments/"));
        let file = PathBuf::from(&saved.path);
        assert_eq!(file.parent().unwrap(), note.parent().unwrap().join(".attachments"));
        let name = file.file_name().unwrap().to_string_lossy().to_string();
        assert!(name.ends_with(".png") && !name.contains(' ') && !name.contains('?'));
        let stamp = timestamp_stamp();
        assert!(name.len() > stamp.len(), "names are timestamped: {name}");
        assert_eq!(name[..10], stamp[..10], "stamped with today at least");
        let asset = read_asset_at(&file).expect("asset");
        assert_eq!(asset.mime, "image/png");
        assert_eq!(base64_decode(&asset.data).expect("decoded"), png);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn attachments_are_bounded_and_named_sensibly() {
        let root = temp_vault("bounds");
        write(&root.join("Alpha.md"), "# Alpha\n");
        let note = root.join("Alpha.md");
        assert!(save_attachment_at(&note, "x.png", &[]).is_err());
        assert!(save_attachment_at(&note, "x.png", &vec![0u8; MAX_ATTACHMENT_BYTES + 1]).is_err());
        assert_eq!(safe_attachment_name("../../evil/../a b.png", "image/png"), "a-b.png");
        assert_eq!(safe_attachment_name("no-extension", "image/webp"), "no-extension.webp");
        assert_eq!(safe_attachment_name("!!!", "image/png"), "paste.png");
        assert!(read_asset_at(&root.join("missing.png")).is_err());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn timestamp_stamp_is_shaped_like_a_date() {
        let stamp = timestamp_stamp();
        let parts: Vec<&str> = stamp.split('-').collect();
        assert_eq!(parts.len(), 4, "{stamp}");
        assert!(parts.iter().all(|p| p.chars().all(|c| c.is_ascii_digit())));
        assert_eq!(parts[0].len(), 4);
        assert_eq!(parts[3].len(), 6);
    }

    #[test]
    fn graph_layout_spreads_nodes_far_past_the_old_cap() {
        let ids: Vec<String> = (0..900).map(|i| format!("note-{i}")).collect();
        let edges: Vec<usize> = (0..899).flat_map(|i| [i, i + 1]).collect();
        let mut sim = make_sim(ids, edges).expect("sim");
        let first = sim_step(&mut sim);
        assert_eq!(first.positions.len(), 1800);
        assert!(first.positions.iter().all(|v| v.is_finite()));
        for _ in 0..40 {
            sim_step(&mut sim);
        }
        let dist = |a: usize, b: usize| {
            let dx = sim.pos[2 * a] - sim.pos[2 * b];
            let dy = sim.pos[2 * a + 1] - sim.pos[2 * b + 1];
            (dx * dx + dy * dy).sqrt()
        };
        assert!(dist(0, 1) > 20.0, "springs hold a chain apart, not collapsed");
        assert!(dist(0, 800) > 200.0, "repulsion pushes the far end away");
        assert!(sim.alpha < 1.0, "the layout cools");
    }

    #[test]
    fn graph_tick_pins_a_dragged_node() {
        let ids: Vec<String> = (0..6).map(|i| format!("n{i}")).collect();
        let edges: Vec<usize> = (0..5).flat_map(|i| [i, i + 1]).collect();
        let mut sim = make_sim(ids, edges).expect("sim");
        sim.hold = Some((2, 123.0, -45.0));
        let tick = sim_step(&mut sim);
        assert_eq!(tick.positions[4], 123.0);
        assert_eq!(tick.positions[5], -45.0);
        assert!(tick.alpha >= 0.12, "a drag keeps the layout warm");
    }

    fn small_sim() -> GraphSim {
        make_sim((0..3).map(|i| format!("n{i}")).collect(), vec![0, 1, 1, 2]).expect("sim")
    }

    #[test]
    fn a_stop_that_overtakes_its_seed_is_not_undone_by_it() {
        let slot = Mutex::new(GraphSlot::default());
        // Page: seed layout 5, then close the graph. The stop is handled first.
        slot_stop(&slot, 5).unwrap();
        assert!(slot_seed(&slot, small_sim(), 5).is_err(), "the closed layout must not start");
        assert!(slot.lock().unwrap().sim.is_none());
        // Opening the graph again is a newer layout, and runs.
        slot_seed(&slot, small_sim(), 6).unwrap();
        assert!(slot_tick(&slot, None, 6).is_ok());
    }

    #[test]
    fn a_tick_for_an_old_layout_does_not_move_the_new_one() {
        let slot = Mutex::new(GraphSlot::default());
        slot_seed(&slot, small_sim(), 7).unwrap();
        slot_seed(&slot, small_sim(), 8).unwrap();
        let before = slot.lock().unwrap().sim.as_ref().unwrap().pos.clone();
        assert!(slot_tick(&slot, None, 7).is_err());
        assert_eq!(slot.lock().unwrap().sim.as_ref().unwrap().pos, before);
        // An older seed arriving late does not replace the newer layout either.
        assert!(slot_seed(&slot, small_sim(), 7).is_err());
        assert_eq!(slot.lock().unwrap().generation, 8);
        // A stop for the old layout leaves the new one running.
        slot_stop(&slot, 7).unwrap();
        assert!(slot_tick(&slot, None, 8).is_ok());
        slot_stop(&slot, 8).unwrap();
        assert!(slot_tick(&slot, None, 8).is_err());
    }

    #[test]
    fn untagged_requests_behave_as_before() {
        let slot = Mutex::new(GraphSlot::default());
        slot_seed(&slot, small_sim(), 0).unwrap();
        assert!(slot_tick(&slot, None, 0).is_ok());
        slot_stop(&slot, 0).unwrap();
        assert!(slot_tick(&slot, None, 0).is_err());
    }

    #[test]
    fn graph_seed_refuses_the_ceiling() {
        let ids: Vec<String> = (0..MAX_GRAPH_NODES + 1).map(|i| format!("n{i}")).collect();
        assert!(make_sim(ids, vec![]).is_err());
    }

    #[test]
    fn the_journal_is_not_vault_content_and_holds_one_draft_per_file() {
        assert!(IGNORED_DIRS.contains(&JOURNAL_DIR));
        assert!(IGNORED_DIRS.contains(&".trash"));
        assert!(is_ignored(Path::new("/v/.zephyr-journal")));
        let root = temp_vault("journal-scope");
        write(&root.join("Alpha.md"), "one\n");
        let vault = root.canonicalize().unwrap();
        journal_write(&vault, &vault.join("Alpha.md"), "draft\n", "disk changed").unwrap();
        assert_eq!(build_index(&vault).stats.notes, 1, "the journal leaked into the index");
        assert_eq!(collect_md_files(&vault).len(), 1, "the journal folder looked like notes");
        let listed = journal_entries(&vault);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].content, "draft\n");
        assert!(journal_path(&vault, &vault.join("Alpha.md")).unwrap().ends_with("Alpha.md.zjournal"));
        journal_clear(&vault, &vault.join("Alpha.md"));
        assert!(journal_read_at(&vault, &vault.join("Alpha.md")).unwrap().is_none());
        let err = journal_write(&vault, &vault.join("Alpha.md"), &"x".repeat(JOURNAL_MAX_BYTES + 1), "too big").unwrap_err();
        assert!(err.contains("too big to journal"), "{err}");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn recovery_drafts_mirror_the_vault_layout() {
        // `Projects/Gamma.md` and `Projects-Gamma.md` are two documents. Flattening the
        // path gave them one journal entry, so saving one erased the other's draft.
        let root = temp_vault("journal-shape");
        write(&root.join("Projects/Gamma.md"), "nested\n");
        write(&root.join("Projects-Gamma.md"), "flat\n");
        let vault = root.canonicalize().unwrap();
        let nested = vault.join("Projects/Gamma.md");
        let flat = vault.join("Projects-Gamma.md");
        assert_ne!(journal_path(&vault, &nested), journal_path(&vault, &flat));
        journal_write(&vault, &nested, "nested draft\n", "disk changed").unwrap();
        journal_write(&vault, &flat, "flat draft\n", "disk changed").unwrap();
        assert_eq!(journal_entries(&vault).len(), 2, "one entry per document");

        // A save of the flat note clears its own journal and must leave the other alone.
        let state = vault_state(&root);
        assert_eq!(save_at(&state, &flat, "flat now\n", None).unwrap().status, "saved");
        let listed = journal_entries(&vault);
        assert_eq!(listed.len(), 1, "the nested draft vanished: {listed:?}");
        assert_eq!(listed[0].content, "nested draft\n");
        assert!(journal_read_at(&vault, &nested).unwrap().is_some());
        assert!(journal_read_at(&vault, &flat).unwrap().is_none());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_vanished_file_still_keeps_its_draft() {
        let root = temp_vault("vanished-journal");
        let note = root.join("Alpha.md");
        write(&note, "one\n");
        let state = vault_state(&root);
        fs::remove_file(&note).unwrap();
        let gone = save_at(&state, &note, "my draft\n", Some(&revision_of(b"one\n"))).unwrap();
        assert_eq!(gone.status, "missing");
        assert!(gone.message.as_deref().unwrap().contains(".zephyr-journal"),
                "the answer never said where the draft went: {:?}", gone.message);
        let vault = root.canonicalize().unwrap();
        let kept = journal_read_at(&vault, &note).unwrap().expect("the draft was thrown away");
        assert_eq!(kept.content, "my draft\n");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_conflict_reports_a_recovery_copy_that_failed() {
        let root = temp_vault("journal-fails");
        let note = root.join("Alpha.md");
        write(&note, "one\n");
        let state = vault_state(&root);
        let vault = root.canonicalize().unwrap();
        // The journal entry's own path is a directory, so nothing can be written there.
        fs::create_dir_all(vault.join(JOURNAL_DIR).join("Alpha.md.zjournal")).unwrap();
        let clash = save_at(&state, &note, "mine\n", Some(&revision_of(b"other\n"))).unwrap();
        assert_eq!(clash.status, "conflict");
        assert!(clash.message.as_deref().unwrap().contains("recovery copy failed"),
                "a swallowed journal error: {:?}", clash.message);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_close_only_slips_past_when_the_page_authorised_it() {
        let state = AppState::default();
        assert_eq!(state.close_state.load(Ordering::Acquire), CLOSE_IDLE);
        // First request: deferred to the page.
        assert!(close_deferred(&state));
        assert_eq!(state.close_state.load(Ordering::Acquire), CLOSE_WAITING);
        // The user cancelled the dialog: a second request is deferred too, not waved
        // through the way the old boolean did.
        state.close_state.store(CLOSE_IDLE, Ordering::Release);
        assert!(close_deferred(&state));
        // A failed save is the same story: still idle, still protected.
        state.close_state.store(CLOSE_IDLE, Ordering::Release);
        assert!(close_deferred(&state));
        // Only the close the page resolved and asked for goes through.
        state.close_state.store(CLOSE_AUTHORIZED, Ordering::Release);
        assert!(!close_deferred(&state));
    }

    #[test]
    fn a_new_canvas_is_checked_before_it_is_written() {
        let root = temp_vault("create-canvas");
        let state = vault_state(&root);
        let board = root.canonicalize().unwrap().join("Board.canvas");
        let dangling: CanvasDoc = serde_json::from_value(serde_json::json!({
            "canvas": "1.0",
            "meta": { "title": "mine" },
            "nodes": [{ "id": "a", "type": "text", "x": 0, "y": 0, "width": 80, "height": 40, "text": "hi" }],
            "edges": [{ "id": "e", "fromNode": "a", "toNode": "ghost" }],
        }))
        .unwrap();
        assert!(create_canvas_at(&state, &board, dangling).is_err());
        assert!(!board.exists(), "an invalid board was written anyway");

        let good: CanvasDoc = serde_json::from_value(serde_json::json!({
            "canvas": "1.0",
            "meta": { "title": "mine" },
            "nodes": [{ "id": "a", "type": "text", "x": 0, "y": 0, "width": 80, "height": 40, "text": "hi" }],
            "edges": [],
        }))
        .unwrap();
        assert_eq!(create_canvas_at(&state, &board, good.clone()).unwrap().status, "created");
        let text = fs::read_to_string(&board).unwrap();
        assert!(text.contains("\"title\": \"mine\""), "top-level metadata was dropped: {text}");
        assert!(create_canvas_at(&state, &board, good).is_err(), "a second create is not an overwrite");
        fs::remove_dir_all(&root).ok();
    }
}
