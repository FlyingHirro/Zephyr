// Zephyr backend — plain .md files on disk plus a cached vault index
// (wiki-links, tasks, stats). No database, no cloud, no async runtime.

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

pub use zephyr_vault::cli;
pub use zephyr_vault::*;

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
/// Window-close states. A boolean is not enough: cancelling a save must put the
/// guard back, so the next close request gets the same protection.
const CLOSE_IDLE: u8 = 0;
/// A close request is being resolved by the page.
const CLOSE_WAITING: u8 = 1;
/// The page resolved unsaved work and asked to close; this one may go through.
const CLOSE_AUTHORIZED: u8 = 2;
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
// The layout's numbers, one copy of them shared with the page and the dev harness
// through tests/fixtures/graph-physics.json: repulsion takes a node's own size into
// account and grows with the vault, a hub's springs are weak, gravity weakens as
// notes are added, and no two notes may end up drawn on top of each other.
const GRAPH_CELL: f64 = 200.0;
const GRAPH_REPULSION_RANGE2: f64 = GRAPH_CELL * GRAPH_CELL;
const GRAPH_REPULSION: f64 = 2600.0;
const GRAPH_CONTACT_GAP: f64 = 1.35;
const GRAPH_REPULSION_NODES: f64 = 300.0;
const GRAPH_CONTACT: f64 = 0.6;
const GRAPH_SPRING: f64 = 0.9;
const GRAPH_SPRING_REST: f64 = 78.0;
const GRAPH_REST_PER_DEGREE: f64 = 12.0;
const GRAPH_GRAVITY: f64 = 0.0012;
const GRAPH_GRAVITY_NODES: f64 = 400.0;
const GRAPH_VELOCITY_CLAMP: f64 = 14.0;
const GRAPH_DAMPING: f64 = 0.55;
const GRAPH_ALPHA_DECAY: f64 = 0.94;
const GRAPH_ALPHA_FLOOR: f64 = 0.02;
const GRAPH_DRAG_ALPHA_FLOOR: f64 = 0.12;
const GRAPH_RELAX_SWEEPS: usize = 3;
const GRAPH_NODE_RADIUS_BASE: f64 = 3.5;
const GRAPH_NODE_RADIUS_PER_DEGREE: f64 = 2.4;
const GRAPH_NODE_RADIUS_MAX: f64 = 13.0;

/// The radius a node of this degree draws at. The page paints the same shape, and
/// the fixture pins the formula.
fn graph_radius(degree: usize) -> f64 {
    let room = GRAPH_NODE_RADIUS_BASE + (degree as f64).sqrt() * GRAPH_NODE_RADIUS_PER_DEGREE;
    if room > GRAPH_NODE_RADIUS_MAX {
        GRAPH_NODE_RADIUS_MAX
    } else {
        room
    }
}

#[derive(Serialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Vec<FileEntry>,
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
    /// Distinct neighbours per node and the radius they draw at. Both decide how
    /// much room a node needs: repulsion, spring stiffness and contact use them.
    degree: Vec<usize>,
    radius: Vec<f64>,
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
    /// The open vault, its index cache, change counter and write gate: the part
    /// zephyr-cli shares (zephyr_vault::Store).
    store: Store,
    /// The table view's rows, derived from the same scan as the index.
    meta: Mutex<Option<Arc<MetaCache>>>,
    /// The graph layout while the graph view is open.
    graph: Mutex<GraphSlot>,
    /// The notify watcher on the open vault.
    watcher: Mutex<Option<VaultWatch>>,
    /// Window-close guard: CLOSE_IDLE, CLOSE_WAITING or CLOSE_AUTHORIZED. Only a
    /// close the page authorized goes through; cancelling or failing a save puts it
    /// back to idle, so a second request is protected like the first.
    close_state: AtomicU8,
}

fn vault_path(state: &AppState, path: &str) -> Result<PathBuf, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    inside_vault(&vault, Path::new(path))
}
/// The version of one file, for a check that must not read the whole note.
#[tauri::command]
fn file_state(path: String, state: tauri::State<'_, AppState>) -> Result<DiskState, String> {
    Ok(disk_state_at(&vault_path(&state, &path)?))
}

#[tauri::command]
fn journal_list(state: tauri::State<'_, AppState>) -> Result<Vec<JournalEntry>, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    Ok(journal_entries(&vault))
}

#[tauri::command]
fn journal_read(path: String, state: tauri::State<'_, AppState>) -> Result<Option<JournalEntry>, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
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
fn journal_save(
    path: String,
    content: String,
    message: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<JournalOutcome, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let target = vault_path(&state, &path)?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    match journal_write(&vault, &target, &content, message.as_deref().unwrap_or("draft kept deliberately")) {
        Ok(()) => Ok(JournalOutcome { status: "ok".to_string(), message: None }),
        Err(e) => Ok(JournalOutcome { status: "blocked".to_string(), message: Some(e) }),
    }
}

/// Drops the journaled draft for one file: the user chose to throw it away.
#[tauri::command]
fn journal_discard(path: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    journal_clear(&vault, &vault_path(&state, &path)?);
    Ok(())
}

/// Shows the native folder picker and makes the chosen folder the vault.
/// The picker runs here, not in the page, so the page cannot name a vault
/// the user never chose. Async so the blocking dialog stays off the main thread.
#[tauri::command]
async fn open_vault(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    let Some(picked) = app.dialog().file().set_title("Choose your notes folder").blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let real = path.canonicalize().map_err(|e| e.to_string())?;
    *state.store.vault.lock().map_err(|e| e.to_string())? = Some(real);
    mark_changed(&state.store.changes);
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
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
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
    save_at(&state.store, &path, &content, expected_revision.as_deref())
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
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    if path.exists() {
        return Err("File already exists".to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    create_at(&state.store, &path, &content.unwrap_or_default())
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
        return Err(format!(
            "this canvas would be {} bytes (max {MAX_CANVAS_BYTES}); Zephyr did not write it",
            json.len()
        ));
    }
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    if path.exists() {
        return Err("File already exists".to_string());
    }
    create_at(&state.store, path, &json)
}

#[tauri::command]
fn delete_file(path: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    let path = vault_path(&state, &path)?;
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    // Under the write gate: a delete must not race with a save that would
    // recreate the file the user just threw away.
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    let trash = move_to_trash(&vault, &path)?;
    mark_changed(&state.store.changes);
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
    index_for(path, &state.store, force.unwrap_or(false))
}

#[tauri::command(async)]
fn get_backlinks(root: String, filename: String, state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
    let path = vault_path(&state, &root)?;
    let path = path.as_path();
    if !path.is_dir() {
        return Err(format!("Not a directory: {root}"));
    }
    let index = index_for(path, &state.store, false)?;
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
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    rename_note_at(path, new_name, &state.store.changes)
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
    let parent = old.parent().ok_or_else(|| "No parent directory".to_string())?;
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

fn collect_canvas_files(root: &Path) -> Vec<PathBuf> {
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && is_ignored(e.path())))
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_type().is_file() && e.path().extension().map(|x| x.eq_ignore_ascii_case("canvas")).unwrap_or(false)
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
                problems
                    .push(format!("node \"{id}\" holds {} characters (max {MAX_CANVAS_TEXT})", text.chars().count()));
            }
        }
        if let Some(label) = &n.label {
            if label.chars().count() > MAX_CANVAS_LABEL {
                read_only = true;
                problems.push(format!(
                    "node \"{id}\" has a label of {} characters (max {MAX_CANVAS_LABEL})",
                    label.chars().count()
                ));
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
                problems.push(format!(
                    "edge \"{}\" has a label of {} characters (max {MAX_CANVAS_LABEL})",
                    e.id.trim(),
                    label.chars().count()
                ));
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
        format!(
            "{} is not UTF-8 text",
            Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(path.clone())
        )
    })?;
    let mut doc: CanvasDoc = serde_json::from_str(&text).map_err(|e| {
        format!(
            "{} is not a canvas file: {e}",
            Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(path.clone())
        )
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
fn save_canvas_doc(
    vault: &Path,
    state: &AppState,
    path: &Path,
    doc: CanvasDoc,
    expected: Option<&str>,
) -> Result<WriteOutcome, String> {
    let json = serialize_canvas(&doc)?;
    if json.len() > MAX_CANVAS_BYTES {
        return Err(format!(
            "this canvas would be {} bytes (max {MAX_CANVAS_BYTES}); Zephyr did not write it",
            json.len()
        ));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    save_locked(vault, &state.store, path, &json, expected)
}

#[tauri::command]
fn save_canvas(
    path: String,
    doc: CanvasDoc,
    expected_revision: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<WriteOutcome, String> {
    let path = vault_path(&state, &path)?;
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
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
    rel.parent().map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default()
}

/// Read every note again to turn its frontmatter into table rows. Threaded like
/// the index build, and cached until the index itself is rebuilt.
fn build_metadata(root: &Path, index: &VaultIndex) -> Vec<MetadataRow> {
    let paths = collect_md_files(root);
    let workers = thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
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
    let index = index_for(root, &state.store, force)?;
    let hit = state.meta.lock().map_err(|e| e.to_string())?.clone();
    if !force
        && hit.as_ref().is_some_and(|m| {
            m.root == index.root && m.scan_started_ms == index.scan_started_ms && m.generation == index.generation
        })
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
    let Some(want) = folder.as_ref().map(|f| f.trim().trim_end_matches('/')).filter(|f| !f.is_empty()) else {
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
        let n =
            (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | (*chunk.get(2).unwrap_or(&0) as u32);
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
    let ext = name.and_then(|n| Path::new(n).extension()).map(|e| e.to_string_lossy().to_lowercase());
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
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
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
    format!("{year:04}-{month:02}-{day:02}-{:02}{:02}{:02}", time / 3600, (time % 3600) / 60, time % 60)
}

/// Filesystem-safe name for a pasted attachment: basename only, no separators,
/// no exotic characters, and an extension matching what the bytes really are.
fn safe_attachment_name(raw: &str, mime: &str) -> String {
    let base = Path::new(raw).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let cleaned: String =
        base.chars().map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '-' }).collect();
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

/// Writes `bytes` to a new file in `dir` named `name`, or `stem-1.ext`,
/// `stem-2.ext` … when that is taken. The filesystem decides what is taken
/// (`create_new`, which fails on an existing name in the same step that creates
/// it), so two pastes landing in the same second can never overwrite each other
/// or a file put there by something else. The bytes are fsynced; a write that
/// fails removes the half-written file instead of leaving it behind.
fn create_unique(dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    // `.hidden` has no extension; `a.tar.gz` keeps `.gz` last.
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], Some(&name[dot + 1..])),
        _ => (name, None),
    };
    for attempt in 0..=100 {
        let candidate = match (attempt, ext) {
            (0, _) => name.to_string(),
            (n, Some(ext)) => format!("{stem}-{n}.{ext}"),
            (n, None) => format!("{stem}-{n}"),
        };
        let path = dir.join(&candidate);
        let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        if let Err(e) = std::io::Write::write_all(&mut file, bytes).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(format!("{}: {e}", path.display()));
        }
        return Ok(path);
    }
    Err("Too many attachments already named like this".to_string())
}

/// Pasted and dropped files go to `.attachments/` beside the note that received
/// them, and the note links to them as `.attachments/<name>`. (A single vault-wide
/// folder was considered: it would turn every link into `../../.attachments/…`,
/// which breaks as soon as the note's folder moves; per-folder attachments move
/// with their folder. Any image path relative to the note, the vault-wide
/// `.attachments/` of other apps included, is read the same way by read_asset.)
fn save_attachment_at(note: &Path, name: &str, bytes: &[u8]) -> Result<Attachment, String> {
    if bytes.is_empty() {
        return Err("Nothing to save".to_string());
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!("Attachment is {} bytes (max {MAX_ATTACHMENT_BYTES})", bytes.len()));
    }
    let dir = note.parent().ok_or_else(|| "No parent directory".to_string())?.join(ATTACHMENT_DIR);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mime = mime_for(Some(name), bytes);
    let stem = safe_attachment_name(name, &mime);
    let stamp = timestamp_stamp();
    let file = create_unique(&dir, &format!("{stamp}-{stem}"), bytes)?;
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
    Ok(Asset { data: base64_encode(&bytes), mime: mime_for(Some(&path.to_string_lossy()), &bytes), bytes: bytes.len() })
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
    let alpha = sim.alpha.max(GRAPH_ALPHA_FLOOR);
    // A vault of 1,000 notes needs a bigger map than one of 20: repulsion grows
    // with the graph and gravity lets go, or every vault ends up the same blob.
    let rep = GRAPH_REPULSION * (1.0 + n as f64 / GRAPH_REPULSION_NODES);
    let gravity = GRAPH_GRAVITY / (1.0 + n as f64 / GRAPH_GRAVITY_NODES);
    let mut cells: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(n);
    for i in 0..n {
        let key = ((sim.pos[2 * i] / GRAPH_CELL).floor() as i64, (sim.pos[2 * i + 1] / GRAPH_CELL).floor() as i64);
        cells.entry(key).or_default().push(i);
    }
    {
        let GraphSim { pos, vel, edges, anchor, hold, degree, radius, .. } = &mut *sim;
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
                            // Too close to have a direction: push the pair apart along
                            // a fixed line, each its own way. The same push for both
                            // sent two overlapping notes off together at full speed.
                            let away = if i < j { 1.0 } else { -1.0 };
                            d2 = 1.0;
                            ddx = away;
                            ddy = 0.5 * away;
                        }
                        // Room is measured in node sizes, not in a constant: a hub
                        // pushes its neighbours further out than a stub does. Under
                        // the contact distance the push does not wait for alpha,
                        // because a cooled layout must never keep two notes overlapping.
                        let need = (radius[i] + radius[j]) * GRAPH_CONTACT_GAP;
                        let mut f = rep * need * need / 100.0 / d2 * alpha;
                        let d = d2.sqrt();
                        if d < need {
                            f += GRAPH_CONTACT * (need - d);
                        }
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
            // A hub with a hundred links must not be dragged by a hundred springs:
            // stiffness follows the less-connected end, and the rest length grows
            // with the busier one so its spokes have room to spread around it.
            let (da, db) = (degree[a], degree[b]);
            let rest = GRAPH_SPRING_REST + GRAPH_REST_PER_DEGREE * (da.max(db) as f64).sqrt();
            let stiff = GRAPH_SPRING / (da.min(db).max(1) as f64);
            let f = ((d - rest) / d) * stiff * alpha;
            vel[2 * a] += dx * f;
            vel[2 * a + 1] += dy * f;
            vel[2 * b] -= dx * f;
            vel[2 * b + 1] -= dy * f;
        }
        let (ax, ay) = *anchor;
        vel.par_chunks_mut(2).zip(pos.par_chunks_mut(2)).for_each(|(v, p)| {
            v[0] += (ax - p[0]) * gravity * alpha;
            v[1] += (ay - p[1]) * gravity * alpha;
            p[0] += v[0].clamp(-GRAPH_VELOCITY_CLAMP, GRAPH_VELOCITY_CLAMP);
            p[1] += v[1].clamp(-GRAPH_VELOCITY_CLAMP, GRAPH_VELOCITY_CLAMP);
            v[0] *= GRAPH_DAMPING;
            v[1] *= GRAPH_DAMPING;
        });
        // Contact relaxation, straight on positions: forces alone leave a cooled
        // layout with notes drawn over each other, and alpha is floor-bound forever.
        // A pair pushed apart can land on a third note, so this sweeps: each pass
        // clears what the last one left behind. Held to the cells the nodes just
        // moved through, so it stays near-linear.
        for _ in 0..GRAPH_RELAX_SWEEPS {
            let mut bins: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(n);
            for i in 0..n {
                bins.entry(cell_of(pos[2 * i], pos[2 * i + 1])).or_default().push(i);
            }
            for i in 0..n {
                let key = cell_of(pos[2 * i], pos[2 * i + 1]);
                let held = hold.map(|(h, _, _)| h) == Some(i);
                for dx in -1..=1 {
                    for dy in -1..=1 {
                        let Some(group) = bins.get(&(key.0 + dx, key.1 + dy)) else {
                            continue;
                        };
                        for &j in group {
                            if j <= i {
                                continue;
                            }
                            let need = (radius[i] + radius[j]) * GRAPH_CONTACT_GAP;
                            let ddx = pos[2 * j] - pos[2 * i];
                            let ddy = pos[2 * j + 1] - pos[2 * i + 1];
                            let d = (ddx * ddx + ddy * ddy).sqrt();
                            if d >= need || d < 1e-6 {
                                continue;
                            }
                            let pushed = (need - d) / 2.0;
                            let other_held = hold.map(|(h, _, _)| h) == Some(j);
                            let share = if held || other_held { pushed * 2.0 } else { pushed };
                            if !held {
                                pos[2 * i] -= ddx / d * share;
                                pos[2 * i + 1] -= ddy / d * share;
                            }
                            if !other_held {
                                pos[2 * j] += ddx / d * share;
                                pos[2 * j + 1] += ddy / d * share;
                            }
                        }
                    }
                }
            }
        }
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
        (sim.alpha * GRAPH_ALPHA_DECAY).max(GRAPH_DRAG_ALPHA_FLOOR)
    } else {
        sim.alpha * GRAPH_ALPHA_DECAY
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
    let mut sim = GraphSim { ids: nodes, vel: vec![0.0; n * 2], alpha: 1.0, ..GraphSim::default() };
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
    sim.degree = vec![0; n];
    for &(a, b) in sim.edges.iter() {
        sim.degree[a] += 1;
        sim.degree[b] += 1;
    }
    sim.radius = sim.degree.iter().map(|d| graph_radius(*d)).collect();
    Ok(sim)
}

/// Keep only the rows in `folder`, and in its subfolders.
fn rows_in_folder(rows: &[MetadataRow], folder: &str) -> Vec<MetadataRow> {
    rows.iter().filter(|r| r.folder == folder || r.folder.starts_with(&format!("{folder}/"))).cloned().collect()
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

/// Whether a watcher event can mean the vault changed. notify also reports reads
/// (it watches opens on Linux), and Zephyr reads the whole vault to index it:
/// counting those made every index scan announce the next one, so the page
/// refreshed about twice a second forever and the graph never stopped moving.
/// Closing a file that was open for writing still counts.
fn counts_as_change(res: &notify::Result<notify::Event>) -> bool {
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

/// Watch the vault in the background and emit `vault-changed` when something
/// moved. Replaces any watcher from a previous vault; the old debounce thread
/// notices `alive` and exits.
#[tauri::command]
fn watch_vault(root: String, app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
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
        if !counts_as_change(&res) {
            return;
        }
        mark_changed(&changes);
        debounce_flag.store(true, Ordering::Relaxed);
    })
    .map_err(|e| format!("Vault watcher could not start: {e}"))?;
    watcher
        .watch(&path, RecursiveMode::Recursive)
        .map_err(|e| format!("Vault watcher could not watch {}: {e}", path.display()))?;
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
    use std::io::Write;
    use std::time::Instant;

    /// The watcher, on a real folder: reading the vault the way the app does
    /// (index scan, freshness probe, canvas list, opening a note, its disk state)
    /// is not a change, and every kind of write is. notify reports opens on Linux;
    /// counting them made every index scan announce the next one, forever, and
    /// the graph never stopped moving.
    #[test]
    fn the_watcher_counts_writes_and_not_reads() {
        let root = temp_vault("watch-reads").canonicalize().unwrap();
        for i in 0..5 {
            write(&root.join(format!("N{i}.md")), &format!("# N{i}\n[[N0]]\n"));
        }
        write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
        let counted = Arc::new(AtomicU64::new(0));
        let tally = counted.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if counts_as_change(&res) {
                tally.fetch_add(1, Ordering::SeqCst);
            }
        })
        .unwrap();
        watcher.watch(&root, RecursiveMode::Recursive).unwrap();
        let settle = || thread::sleep(Duration::from_millis(400));
        let take = || {
            settle();
            counted.swap(0, Ordering::SeqCst)
        };
        settle();
        counted.store(0, Ordering::SeqCst);

        let index = build_index(&root);
        assert!(is_fresh(&root, &index));
        list_canvas_in(&root).unwrap();
        read_content_at(&root.join("N1.md")).unwrap();
        disk_state_at(&root.join("N1.md"));
        read_canvas_at(root.join("Board.canvas").to_string_lossy().to_string()).unwrap();
        assert_eq!(take(), 0, "reading the vault counted as a change");

        let store = Store::default();
        *store.vault.lock().unwrap() = Some(root.clone());
        let rev = revision_of(&fs::read(root.join("N1.md")).unwrap());
        save_at(&store, &root.join("N1.md"), "# N1\nedited\n", Some(&rev)).unwrap();
        assert!(take() > 0, "a save was not seen");
        fs::write(root.join("Outside.md"), "made elsewhere\n").unwrap();
        assert!(take() > 0, "an outside create was not seen");
        fs::OpenOptions::new().append(true).open(root.join("N2.md")).unwrap().write_all(b"more\n").unwrap();
        assert!(take() > 0, "an outside append was not seen");
        fs::rename(root.join("N3.md"), root.join("N3b.md")).unwrap();
        assert!(take() > 0, "a rename was not seen");
        fs::remove_file(root.join("N4.md")).unwrap();
        assert!(take() > 0, "a delete was not seen");
        assert!(
            counts_as_change(&Err(notify::Error::generic("queue overflow"))),
            "an error is a change we could not see"
        );
        drop(watcher);
        fs::remove_dir_all(&root).ok();
    }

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
        assert_eq!(
            set_task_state("- [ ] write the literal [ ] marker", true).as_deref(),
            Some("- [x] write the literal [ ] marker")
        );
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
        *state.store.vault.lock().unwrap() = Some(root.canonicalize().unwrap());
        state
    }

    #[test]
    fn a_task_edit_checks_the_version_and_the_text_it_believes_it_sees() {
        let root = temp_vault("task-edit");
        // CRLF, an indented subtask, a trailing space and no final newline:
        // none of that may move when a checkbox or a date changes.
        let note = root.join("Board.md");
        write(
            &note,
            "- [ ] Ship 📅 2026-01-02  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose",
        );
        let state = vault_state(&root);
        let vault = root.canonicalize().unwrap();
        let rev = revision_of(fs::read(&note).unwrap().as_slice());

        // The text the index reports for this line, due token included.
        let flip = apply_task_edit_at(
            &state.store,
            &vault,
            &note,
            1,
            Some("Ship 📅 2026-01-02"),
            Some(&rev),
            Some(true),
            None,
        )
        .unwrap();
        assert_eq!(flip.status, "saved");
        assert_eq!(flip.line_text.as_deref(), Some("- [x] Ship 📅 2026-01-02  "));
        assert_eq!(
            fs::read_to_string(&note).unwrap(),
            "- [x] Ship 📅 2026-01-02  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose"
        );

        // The date moves, and the marker stays as it is.
        let disk = disk_state_at(&note);
        let moved = apply_task_edit_at(
            &state.store,
            &vault,
            &note,
            1,
            None,
            Some(disk.revision.as_str()),
            None,
            Some("2027-03-04"),
        )
        .unwrap();
        assert_eq!(moved.status, "saved");
        assert_eq!(moved.line_text.as_deref(), Some("- [x] Ship 📅 2027-03-04  "));
        let cleared = apply_task_edit_at(&state.store, &vault, &note, 1, None, None, None, Some("")).unwrap();
        assert_eq!(cleared.status, "saved");
        assert_eq!(cleared.line_text.as_deref(), Some("- [x] Ship  "));

        // A line that is not a task, and a line past the end.
        assert_eq!(
            apply_task_edit_at(&state.store, &vault, &note, 4, None, None, Some(true), None).unwrap().status,
            "stale"
        );
        assert_eq!(
            apply_task_edit_at(&state.store, &vault, &note, 9, None, None, Some(true), None).unwrap().status,
            "stale"
        );

        // The text moved under the caller: the line is reported, not rewritten.
        let stale =
            apply_task_edit_at(&state.store, &vault, &note, 1, Some("Ship Zephyr"), None, Some(false), None).unwrap();
        assert_eq!(stale.status, "stale");
        assert_eq!(stale.line_text.as_deref(), Some("- [x] Ship  "));
        // The message shows the line trimmed; line_text keeps the bytes as they are.
        assert_eq!(stale.message.as_deref(), Some("line 1 now reads \"- [x] Ship\""));
        assert_eq!(
            fs::read_to_string(&note).unwrap(),
            "- [x] Ship  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose"
        );

        // An already-ticked task is untouched, and says so.
        let same = apply_task_edit_at(&state.store, &vault, &note, 3, Some("Done"), None, Some(true), None).unwrap();
        assert_eq!(same.status, "unchanged");
        assert_eq!(same.message, None);

        // A version that is not what the disk holds: conflict, and nothing written.
        let before = fs::read_to_string(&note).unwrap();
        let clash = apply_task_edit_at(
            &state.store,
            &vault,
            &note,
            3,
            Some("Done"),
            Some("v0-0000000000000000-0000000000000000"),
            Some(false),
            None,
        )
        .unwrap();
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
        let saved = save_at(&state.store, &note, mine, Some(&revision_of(b"one\n"))).unwrap();
        assert_eq!(saved.status, "saved");
        assert_eq!(saved.revision, revision_of(mine.as_bytes()));
        assert_eq!(fs::read_to_string(&note).unwrap(), mine);

        // Something else rewrote the file: the save is refused, the draft is kept.
        fs::write(&note, "three\n").unwrap();
        let clash = save_at(&state.store, &note, "four\n", Some(&revision_of(mine.as_bytes()))).unwrap();
        assert_eq!(clash.status, "conflict");
        assert_eq!(clash.disk_revision.as_deref(), Some(revision_of(b"three\n").as_str()));
        assert_eq!(clash.disk_content.as_deref(), Some("three\n"));
        assert_eq!(fs::read_to_string(&note).unwrap(), "three\n");
        let journaled = journal_read_at(&vault, &note).unwrap().expect("draft kept");
        assert_eq!(journaled.content, "four\n");

        // Overwriting deliberately clears the journal.
        let forced = save_at(&state.store, &note, "five\n", None).unwrap();
        assert_eq!(forced.status, "saved");
        assert!(journal_read_at(&vault, &note).unwrap().is_none());
        assert_eq!(fs::read_to_string(&note).unwrap(), "five\n");

        // Same bytes as the disk: reported as saved without touching anything.
        let noop = save_at(&state.store, &note, "five\n", Some(&revision_of(b"five\n"))).unwrap();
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
        save_at(&state.store, &note, "two\n", Some(&revision_of(b"one\n"))).unwrap();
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
        let gone = save_at(&state.store, &note, "two\n", Some(&revision_of(b"one\n"))).unwrap();
        assert_eq!(gone.status, "missing");
        assert!(!note.exists(), "Zephyr recreated a file the user deleted");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_new_file_is_created_exclusively() {
        let root = temp_vault("create");
        let note = root.join("New.md");
        let state = vault_state(&root);
        let made = create_at(&state.store, &note, "fresh\n").unwrap();
        assert_eq!(made.status, "created");
        assert_eq!(fs::read_to_string(&note).unwrap(), "fresh\n");
        assert!(create_at(&state.store, &note, "clobbered\n").is_err());
        assert_eq!(fs::read_to_string(&note).unwrap(), "fresh\n", "an existing file was overwritten");
        // A folder that does not exist yet is made, not escaped.
        let nested = root.join("Deep/Newer.md");
        assert_eq!(create_at(&state.store, &nested, "x\n").unwrap().status, "created");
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
    fn the_trash_keeps_the_folder_a_note_was_deleted_from() {
        let root = temp_vault("trash-tree");
        write(&root.join("Projects/Alpha.md"), "projects\n");
        write(&root.join("Archive/Alpha.md"), "archive\n");
        write(&root.join("Alpha.md"), "root\n");
        let vault = root.canonicalize().unwrap();
        let a = move_to_trash(&vault, &vault.join("Projects/Alpha.md")).unwrap();
        let b = move_to_trash(&vault, &vault.join("Archive/Alpha.md")).unwrap();
        let c = move_to_trash(&vault, &vault.join("Alpha.md")).unwrap();
        // Same name, three folders: three places in the trash, none renamed.
        assert_eq!(a, vault.join(".trash/Projects/Alpha.md"));
        assert_eq!(b, vault.join(".trash/Archive/Alpha.md"));
        assert_eq!(c, vault.join(".trash/Alpha.md"));
        assert_eq!(fs::read_to_string(&a).unwrap(), "projects\n");
        assert_eq!(fs::read_to_string(&b).unwrap(), "archive\n");
        // A second delete from the same folder keeps the first copy.
        write(&vault.join("Projects/Alpha.md"), "again\n");
        let d = move_to_trash(&vault, &vault.join("Projects/Alpha.md")).unwrap();
        assert_eq!(d, vault.join(".trash/Projects/Alpha.md~2"));
        assert_eq!(fs::read_to_string(&a).unwrap(), "projects\n");
        assert_eq!(fs::read_to_string(&d).unwrap(), "again\n");
        // Nothing outside the vault, and nothing already in the trash, goes in.
        assert!(move_to_trash(&vault, &root.parent().unwrap().join("elsewhere.md")).is_err());
        assert!(move_to_trash(&vault, &a).is_err(), "the trash is not trashed into itself");
        assert_eq!(fs::read_to_string(&a).unwrap(), "projects\n");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_trash_name_taken_while_moving_is_never_overwritten() {
        // The move itself refuses an existing target, so a file that appears in
        // the trash between the check and the move survives.
        let root = temp_vault("trash-race");
        write(&root.join("Alpha.md"), "new\n");
        let vault = root.canonicalize().unwrap();
        write(&vault.join(".trash/Alpha.md"), "old\n");
        assert!(matches!(
            move_no_clobber(&vault.join("Alpha.md"), &vault.join(".trash/Alpha.md")),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists
        ));
        assert_eq!(fs::read_to_string(vault.join(".trash/Alpha.md")).unwrap(), "old\n");
        assert_eq!(fs::read_to_string(vault.join("Alpha.md")).unwrap(), "new\n");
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
        write(&root.join("alpha.md"), "# Alpha\nlinks to [[beta]] and [[ghost]]\n- [ ] todo\n- [x] done\n");
        write(&root.join("sub").join("beta.md"), "# Beta\n[[alpha]]\n");
        let index = build_index(&root);
        assert_eq!(index.stats.notes, 2);
        // alpha links beta and beta links alpha: one relation, one edge. Counting
        // both directions (and every mention) gave the layout two springs pulling
        // the same pair, which is what crushed it in a large vault.
        assert_eq!(index.stats.edges, 1);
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
        let first = index_for(&root, &state.store, false).unwrap();
        assert!(is_fresh(&root, &first));
        std::thread::sleep(std::time::Duration::from_millis(30));
        write(&root.join("b.md"), "two");
        assert!(!is_fresh(&root, &first));
        let second = index_for(&root, &state.store, false).unwrap();
        assert_eq!(second.stats.notes, 2);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn cache_is_reused_when_clean_and_forced_rebuild_after_write() {
        let root = temp_vault("cache");
        write(&root.join("a.md"), "one");
        let state = AppState::default();
        let first = index_for(&root, &state.store, false).unwrap();
        assert_eq!(first.stats.notes, 1);
        let again = index_for(&root, &state.store, false).unwrap();
        assert_eq!(first.stats.notes, again.stats.notes);
        assert_eq!(first.generated_ms, again.generated_ms);
        // A warm hit hands out the same index; it must not deep-copy the vault.
        assert!(Arc::ptr_eq(&first, &again), "warm hit deep-cloned the index");
        fs::write(root.join("c.md"), "three").unwrap();
        mark_changed(&state.store.changes);
        let third = index_for(&root, &state.store, false).unwrap();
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
        assert_eq!(
            frontmatter_tags("title: t\ntags:\n  - one\n  - \"two\"\n\n- three\nauthor: me"),
            vec!["one", "two", "three"]
        );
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
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,x",
            "/usr/bin/xterm",
            "https://example.com/ --flag",
            "https://example.com/\nx",
            "-https://x",
        ] {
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
        fs::File::options().write(true).open(root.join("a.md")).unwrap().set_modified(stamp).unwrap();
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
        let first = index_for(&root, &state.store, false).unwrap();
        // fs::rename keeps the mtime and the count; no watcher event is sent here.
        fs::rename(root.join("Alpha.md"), root.join("Renamed.md")).unwrap();
        assert!(!is_fresh(&root, &first), "a rename with the same mtime looked fresh");
        let second = index_for(&root, &state.store, false).unwrap();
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
        let first = index_for(&root, &state.store, false).unwrap();
        fs::remove_file(root.join("Alpha.md")).unwrap();
        write(&root.join("Gamma.md"), "g");
        backdate(&root.join("Gamma.md"), 60_000);
        let second = index_for(&root, &state.store, false).unwrap();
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
        let during = Arc::new(build_index_at(&root, state.store.changes.load(Ordering::SeqCst)));
        mark_changed(&state.store.changes);
        *state.store.cache.lock().unwrap() = Some(during.clone());
        // The finished scan did not clear anything: the next request builds again.
        let next = index_for(&root, &state.store, false).unwrap();
        assert!(!Arc::ptr_eq(&during, &next), "a change during the scan was forgotten");
        assert_eq!(next.generation, 1);
        // And now it is fresh: no further change, same files.
        assert!(Arc::ptr_eq(&next, &index_for(&root, &state.store, false).unwrap()));
        // An older build that finishes last does not replace the newer one.
        keep_newest(&mut state.store.cache.lock().unwrap(), Arc::new(build_index_at(&root, 0)));
        assert_eq!(state.store.cache.lock().unwrap().as_ref().unwrap().generation, 1);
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
            let index = index_for(&root, &state.store, true).unwrap();
            assert_eq!(index.stats.notes, notes);
            assert_eq!(index.stats.tasks, notes * 2);
            assert!(index.stats.edges > 0);
            cold.push(started.elapsed().as_millis() as u64);
        }
        // Warm hits: freshness probe + cached clone, what typing actually costs.
        let mut warm = Vec::new();
        for _ in 0..5 {
            let started = Instant::now();
            let index = index_for(&root, &state.store, false).unwrap();
            assert_eq!(index.stats.notes, notes);
            warm.push(started.elapsed().as_millis() as u64);
        }
        let mut search = Vec::new();
        for _ in 0..3 {
            let started = Instant::now();
            let hits = search_in(&root, "zephyr").unwrap_or_else(|e| panic!("search failed: {e}"));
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
            "list_dir",
            "read_file",
            "search_files",
            "vault_index",
            "get_backlinks",
            "read_canvas",
            "list_canvas",
            "get_folder_metadata",
            "read_asset",
            "graph_seed",
            "graph_tick",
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
            let index = index_for(&root, &state.store, true).unwrap();
            cold.push(ms(t));
            notes = index.stats.notes;
        }
        let mut cached = Vec::new();
        for _ in 0..runs {
            let t = Instant::now();
            index_for(&root, &state.store, false).unwrap();
            cached.push(ms(t));
        }
        // What one save costs the index: the write marks a change, and the next
        // request rebuilds.
        let scratch = root.join("Bench scratch.md");
        let mut after_save = Vec::new();
        for k in 0..runs {
            fs::write(&scratch, format!("# Scratch\n\nedit {k} links [[Note 1]]\n")).unwrap();
            mark_changed(&state.store.changes);
            let t = Instant::now();
            index_for(&root, &state.store, false).unwrap();
            after_save.push(ms(t));
        }
        let index = index_for(&root, &state.store, false).unwrap();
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
        assert!(read_canvas_at(dup_edge.to_string_lossy().to_string())
            .unwrap_err()
            .contains("Duplicate canvas edge id"));

        // A generated name never collides with an id another edge already has.
        let named = root.join("named.canvas");
        fs::write(&named, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"b","x":1,"y":1}],"edges":[{"id":"e1","fromId":"a","toId":"b"},{"id":"","fromId":"b","toId":"a"}]}"#).unwrap();
        let read = read_canvas_at(named.to_string_lossy().to_string()).unwrap();
        assert_eq!(read.doc.edges[0].id, "e1");
        assert_eq!(read.doc.edges[1].id, "e1-1");
        assert_eq!(read.problems.last().map(String::as_str), Some("edge 1 has no id, so Zephyr names it \"e1-1\""));

        let dangling = root.join("bad.canvas");
        fs::write(&dangling, r#"{"nodes":[{"id":"a","x":0,"y":0}],"edges":[{"id":"e","fromId":"a","toId":"ghost"}]}"#)
            .unwrap();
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
        fs::write(&board, r#"{"nodes":[{"id":"a","x":0,"y":0,"width":100,"height":40,"text":"small"}],"edges":[]}"#)
            .unwrap();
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
        let canvas = rename_note_at(
            root.join("Board.canvas").to_string_lossy().to_string(),
            "Plan.canvas".to_string(),
            &state.store.changes,
        )
        .unwrap();
        assert_eq!(Path::new(&canvas).file_name().unwrap().to_string_lossy(), "Plan.canvas");
        let note = rename_note_at(
            root.join("Note.md").to_string_lossy().to_string(),
            "Renamed".to_string(),
            &state.store.changes,
        )
        .unwrap();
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
        let renamed = rename_note_at(at("Alpha.md"), "Release 1.2".into(), &state.store.changes).unwrap();
        assert_eq!(renamed, at("Release 1.2.md"));
        assert!(!root.join("Alpha.md").exists(), "the old path is gone");
        assert!(!root.join("Release 1.2").exists(), "no extension-less file was made");
        let index = build_index(&root);
        assert!(index.files.iter().any(|f| f.path == renamed), "the renamed note is still indexed");

        // Typing the note's own extension is the same rename.
        let again = rename_note_at(renamed.clone(), "Release 1.3.MD".into(), &state.store.changes).unwrap();
        assert_eq!(again, at("Release 1.3.md"));

        // A note never becomes a canvas, nor a canvas a note.
        let err = rename_note_at(again.clone(), "Plan.canvas".into(), &state.store.changes).unwrap_err();
        assert!(err.contains("cannot become a canvas"), "{err}");
        assert!(root.join("Release 1.3.md").exists());
        let err = rename_note_at(at("Board.canvas"), "Plan.md".into(), &state.store.changes).unwrap_err();
        assert!(err.contains("cannot become a note"), "{err}");
        let board = rename_note_at(at("Board.canvas"), "Plan v2".into(), &state.store.changes).unwrap();
        assert_eq!(board, at("Plan v2.canvas"));

        // A collision changes nothing.
        let err = rename_note_at(again.clone(), "Taken".into(), &state.store.changes).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(fs::read_to_string(root.join("Taken.md")).unwrap(), "t");
        assert!(root.join("Release 1.3.md").exists(), "the old name survives a refused rename");
        fs::remove_dir_all(&root).ok();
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
        // Two ways of naming the same note from the same note is one backlink, not
        // two: the panel is a list of sources, not a tally of mentions.
        assert_eq!(index.backlinks.get(&at("Projects/Gamma.md")).map(Vec::len), Some(1));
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
        assert_eq!(rebuilt.rows.iter().find(|r| r.name == "Journal.md").unwrap().fields[0].value, "open");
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
        let png: Vec<u8> = [0x89u8, 80, 78, 71, 13, 10, 26, 10].into_iter().chain((0..40u8).map(|i| i)).collect();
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
    fn an_attachment_never_overwrites_a_file_already_there() {
        let root = temp_vault("attach-unique");
        let dir = root.join(".attachments");
        write(&dir.join("shot.png"), "first");
        write(&dir.join("shot-1.png"), "second");
        let made = create_unique(&dir, "shot.png", b"third").expect("created");
        assert_eq!(made, dir.join("shot-2.png"), "the extension stays last");
        assert_eq!(fs::read(&made).unwrap(), b"third");
        assert_eq!(fs::read_to_string(dir.join("shot.png")).unwrap(), "first");
        assert_eq!(fs::read_to_string(dir.join("shot-1.png")).unwrap(), "second");
        // No extension: the counter is simply appended.
        write(&dir.join("blob"), "x");
        assert_eq!(create_unique(&dir, "blob", b"y").unwrap(), dir.join("blob-1"));
        // A dotfile's dot is not an extension separator.
        write(&dir.join(".hidden"), "x");
        assert_eq!(create_unique(&dir, ".hidden", b"y").unwrap(), dir.join(".hidden-1"));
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

    #[test]
    fn two_nodes_on_the_same_spot_push_apart_instead_of_flying_off_together() {
        // Two unlinked notes the spiral dropped on (almost) one point: in the
        // Roblox Research vault they ran off together at full speed for a second.
        let mut sim = make_sim(vec!["a".into(), "b".into()], vec![]).expect("sim");
        sim.pos = vec![62.0, 116.4, 62.3, 116.4];
        for _ in 0..10 {
            sim_step(&mut sim);
        }
        let (dx, dy) = (sim.pos[2] - sim.pos[0], sim.pos[3] - sim.pos[1]);
        assert!((dx * dx + dy * dy).sqrt() > 20.0, "they separate: {:?}", sim.pos);
        let mid = ((sim.pos[0] + sim.pos[2]) / 2.0, (sim.pos[1] + sim.pos[3]) / 2.0);
        assert!(
            (mid.0 - 62.15).abs() < 30.0 && (mid.1 - 116.4).abs() < 30.0,
            "the pair stays where it spawned: {:?}",
            sim.pos
        );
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
        let err =
            journal_write(&vault, &vault.join("Alpha.md"), &"x".repeat(JOURNAL_MAX_BYTES + 1), "too big").unwrap_err();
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
        assert_eq!(save_at(&state.store, &flat, "flat now\n", None).unwrap().status, "saved");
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
        let gone = save_at(&state.store, &note, "my draft\n", Some(&revision_of(b"one\n"))).unwrap();
        assert_eq!(gone.status, "missing");
        assert!(
            gone.message.as_deref().unwrap().contains(".zephyr-journal"),
            "the answer never said where the draft went: {:?}",
            gone.message
        );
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
        let clash = save_at(&state.store, &note, "mine\n", Some(&revision_of(b"other\n"))).unwrap();
        assert_eq!(clash.status, "conflict");
        assert!(
            clash.message.as_deref().unwrap().contains("recovery copy failed"),
            "a swallowed journal error: {:?}",
            clash.message
        );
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

    /// The layout's numbers, one copy of them in tests/fixtures/graph-physics.json,
    /// which the page and the dev harness check against the same file.
    #[test]
    fn the_layout_numbers_match_the_fixture() {
        let fixture: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/graph-physics.json"))
                .unwrap(),
        )
        .unwrap();
        let constants = fixture["constants"].as_object().unwrap();
        let pinned: [(&str, f64); 15] = [
            ("GRAPH_CELL", GRAPH_CELL),
            ("GRAPH_REPULSION", GRAPH_REPULSION),
            ("GRAPH_CONTACT_GAP", GRAPH_CONTACT_GAP),
            ("GRAPH_REPULSION_NODES", GRAPH_REPULSION_NODES),
            ("GRAPH_CONTACT", GRAPH_CONTACT),
            ("GRAPH_SPRING", GRAPH_SPRING),
            ("GRAPH_SPRING_REST", GRAPH_SPRING_REST),
            ("GRAPH_REST_PER_DEGREE", GRAPH_REST_PER_DEGREE),
            ("GRAPH_GRAVITY", GRAPH_GRAVITY),
            ("GRAPH_GRAVITY_NODES", GRAPH_GRAVITY_NODES),
            ("GRAPH_VELOCITY_CLAMP", GRAPH_VELOCITY_CLAMP),
            ("GRAPH_DAMPING", GRAPH_DAMPING),
            ("GRAPH_ALPHA_DECAY", GRAPH_ALPHA_DECAY),
            ("GRAPH_ALPHA_FLOOR", GRAPH_ALPHA_FLOOR),
            ("GRAPH_DRAG_ALPHA_FLOOR", GRAPH_DRAG_ALPHA_FLOOR),
        ];
        for (name, value) in pinned {
            assert_eq!(constants[name].as_f64(), Some(value), "{name} drifted from the fixture");
        }
        assert_eq!(constants["GRAPH_RELAX_SWEEPS"].as_u64(), Some(GRAPH_RELAX_SWEEPS as u64));
        assert_eq!(GRAPH_REPULSION_RANGE2, GRAPH_CELL * GRAPH_CELL);
        assert_eq!(constants["GRAPH_NODE_RADIUS_BASE"].as_f64(), Some(GRAPH_NODE_RADIUS_BASE));
        assert_eq!(constants["GRAPH_NODE_RADIUS_PER_DEGREE"].as_f64(), Some(GRAPH_NODE_RADIUS_PER_DEGREE));
        assert_eq!(constants["GRAPH_NODE_RADIUS_MAX"].as_f64(), Some(GRAPH_NODE_RADIUS_MAX));
        // A note with a hundred neighbours is a hub, and hubs are capped: the page
        // draws the same shape, so the radius is one rule, not two.
        assert_eq!(graph_radius(0), GRAPH_NODE_RADIUS_BASE);
        assert_eq!(graph_radius(1000), GRAPH_NODE_RADIUS_MAX);
        assert!(graph_radius(4) > graph_radius(1), "a better-linked note is a bigger node");
    }

    /// The crowding cases from the same fixture, run the way the page runs them: the
    /// layout freezes when alpha reaches GRAPH_ALPHA_FLOOR, and that frozen map is
    /// what the user sees. Before this fix the 300-note case laid 55 pairs of notes
    /// on top of each other inside 385 px of map; a 1,200-note vault did it 1,389
    /// times inside 542 px.
    #[test]
    fn a_large_vault_gets_a_map_not_a_knot() {
        let fixture: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/graph-physics.json"))
                .unwrap(),
        )
        .unwrap();
        let gen = fixture["generator"].as_object().unwrap();
        let hubs = gen["hubs"].as_u64().unwrap() as usize;
        let hub_offset = gen["hub_offset"].as_u64().unwrap() as usize;
        let hub_stride = gen["hub_stride"].as_u64().unwrap() as usize;
        let extra_stride = gen["extra_stride"].as_u64().unwrap() as usize;
        let extra_offset = gen["extra_offset"].as_u64().unwrap() as usize;
        let extra_spacing = gen["extra_spacing"].as_u64().unwrap() as usize;
        for case in fixture["cases"].as_array().unwrap() {
            let nodes = case["nodes"].as_u64().unwrap() as usize;
            let spokes = case["spokes"].as_u64().unwrap() as usize;
            let extras = case["extras"].as_u64().unwrap() as usize;
            let mut seen: std::collections::HashSet<(usize, usize)> = std::collections::HashSet::new();
            let mut flat: Vec<usize> = Vec::new();
            for h in 0..hubs {
                for i in 0..spokes {
                    let b = (h * hub_offset + i * hub_stride) % nodes;
                    if h != b && seen.insert((h.min(b), h.max(b))) {
                        flat.push(h);
                        flat.push(b);
                    }
                }
            }
            for i in 0..nodes {
                for k in 0..extras {
                    let b = (i * extra_stride + extra_offset + k * extra_spacing) % nodes;
                    if i != b && seen.insert((i.min(b), i.max(b))) {
                        flat.push(i);
                        flat.push(b);
                    }
                }
            }
            let ids: Vec<String> = (0..nodes).map(|i| format!("n{i}")).collect();
            let mut sim = make_sim(ids, flat).unwrap();
            // Run to the freeze point, not past it: the page stops asking there.
            while sim.alpha > GRAPH_ALPHA_FLOOR {
                sim_step(&mut sim);
            }
            let pos = &sim.pos;
            let cell = 60.0;
            let mut bins: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(nodes);
            for i in 0..nodes {
                bins.entry(((pos[2 * i] / cell).floor() as i64, (pos[2 * i + 1] / cell).floor() as i64))
                    .or_default()
                    .push(i);
            }
            let mut overlapping = 0usize;
            let mut nearest = f64::MAX;
            for i in 0..nodes {
                let key = ((pos[2 * i] / cell).floor() as i64, (pos[2 * i + 1] / cell).floor() as i64);
                for dx in -2..=2 {
                    for dy in -2..=2 {
                        for &j in bins.get(&(key.0 + dx, key.1 + dy)).map(|v| v.as_slice()).unwrap_or(&[]) {
                            if j <= i {
                                continue;
                            }
                            let d =
                                ((pos[2 * i] - pos[2 * j]).powi(2) + (pos[2 * i + 1] - pos[2 * j + 1]).powi(2)).sqrt();
                            nearest = nearest.min(d);
                            if d < sim.radius[i] + sim.radius[j] {
                                overlapping += 1;
                            }
                        }
                    }
                }
            }
            let xs: Vec<f64> = pos.iter().step_by(2).copied().collect();
            let ys: Vec<f64> = pos.iter().skip(1).step_by(2).copied().collect();
            let span =
                |values: &[f64]| values.iter().fold((f64::MAX, f64::MIN), |acc, v| (acc.0.min(*v), acc.1.max(*v)));
            let (x_lo, x_hi) = span(&xs);
            let (y_lo, y_hi) = span(&ys);
            let extent = (x_hi - x_lo).max(y_hi - y_lo);
            let inv = &case["invariants"];
            let was = inv["was"].as_str().unwrap();
            assert!(
                overlapping <= inv["overlapping_pairs_at_most"].as_u64().unwrap() as usize,
                "{}: {overlapping} pairs of notes are drawn on top of each other; before the fix, {was}",
                case["name"]
            );
            assert!(
                nearest >= inv["nearest_neighbour_at_least"].as_f64().unwrap(),
                "{}: nearest neighbour {nearest:.1} px; before the fix, {was}",
                case["name"]
            );
            assert!(
                extent >= inv["extent_at_least"].as_f64().unwrap(),
                "{}: the map is only {extent:.0} px across; before the fix, {was}",
                case["name"]
            );
        }
    }
}
