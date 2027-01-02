//! Vault-wide commands: the index, search, backlinks, the table view's
//! metadata, and opening web links.

use crate::*;
use tauri::Manager;

/// Shows the native folder picker and makes the chosen folder the vault.
/// The picker runs here, not in the page, so the page cannot name a vault
/// the user never chose. Async so the blocking dialog stays off the main thread.
#[tauri::command]
pub async fn open_vault<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    #[cfg(feature = "webview-selftest")]
    if let Some(dir) = crate::selftest::vault() {
        return set_vault(&state, &dir).map(Some);
    }
    // B101: the picker belongs to the window. An ownerless dialog let the
    // window keep typing behind it, and the switch then dropped those drafts.
    let mut picker = app.dialog().file().set_title("Choose your notes folder");
    if let Some(window) = app.webview_windows().get("main") {
        picker = picker.set_parent(window);
    }
    let Some(picked) = picker.blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let answer = set_vault(&state, &path)?;
    // B115: remember the pick for the next launch. A failure here is not
    // fatal — the vault is open; only the next launch will not find it.
    if let Ok(dir) = app.path().app_config_dir() {
        let _ = save_last_vault(&dir, &path);
    }
    Ok(Some(answer))
}

/// The file that remembers the last vault (B115), inside the app's config
/// directory. The page never names a vault: the backend writes the path when
/// the user picks one and reads it back at startup.
fn last_vault_file(config: &Path) -> PathBuf {
    config.join("zephyr.json")
}

pub(crate) fn save_last_vault(config: &Path, path: &Path) -> Result<(), String> {
    fs::create_dir_all(config).map_err(|e| format!("{}: {e}", config.display()))?;
    let body = serde_json::json!({ "last_vault": path.to_string_lossy() }).to_string();
    fs::write(last_vault_file(config), body).map_err(|e| format!("{}: {e}", last_vault_file(config).display()))
}

pub(crate) fn load_last_vault(config: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(last_vault_file(config)).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json.get("last_vault")?.as_str().map(PathBuf::from)
}

/// B115: reopen the vault the app remembered. The page asks without naming
/// anything; a missing, corrupt or gone folder answers None and the app waits
/// for the picker.
#[tauri::command]
pub async fn reopen_last_vault<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let Ok(dir) = app.path().app_config_dir() else { return Ok(None) };
    let Some(path) = load_last_vault(&dir) else { return Ok(None) };
    if !path.is_dir() {
        return Ok(None);
    }
    set_vault(&state, &path).map(Some)
}

/// Makes `path` the open vault and answers the path to hand the page. Shared by
/// the folder picker and the dev server, which has no picker.
pub(crate) fn set_vault(state: &AppState, path: &Path) -> Result<String, String> {
    let real = path.canonicalize().map_err(|e| e.to_string())?;
    // Before the index or the page sees the folder: a note an interrupted
    // pre-0.2.2 Windows save left aside goes back to its path first.
    recover_interrupted_saves(&real);
    *state.store.vault.lock().map_err(|e| e.to_string())? = Some(real);
    mark_changed(&state.store.changes);
    // The path as picked, not canonical: on Windows canonicalize() yields
    // \\?\C:\... paths the frontend's path helpers do not expect.
    Ok(path.to_string_lossy().to_string())
}

/// Only http(s) and mailto links leave the app, and none with whitespace or
/// control characters in them.
pub(crate) fn external_url_allowed(url: &str) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    let allowed = ["http://", "https://", "mailto:"].iter().any(|p| lower.starts_with(p));
    if !allowed || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("Refused to open {url}"));
    }
    Ok(())
}

/// Opens a web or mail link in the system's default handler. Only http(s)
/// and mailto are accepted, whatever the page asks for.
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    external_url_allowed(&url)?;
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", &url]);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(&url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("Could not open {url}: {e}"))
}

#[tauri::command(async)]
pub fn search_files(root: String, query: String, state: tauri::State<'_, AppState>) -> Result<SearchOutcome, String> {
    search_in(&vault_path(&state, &root)?, &query)
}

#[tauri::command(async)]
pub fn vault_index(
    root: String,
    force: Option<bool>,
    links: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let path = vault_path(&state, &root)?;
    let path = path.as_path();
    if !path.is_dir() {
        return Err(format!("Not a directory: {root}"));
    }
    let index = index_for(path, &state.store, force.unwrap_or(false))?;
    index_value(&index, links)
}

/// The index as the page receives it: everything, or without the graph's
/// edges and the backlinks table when the refresh asked for the slim copy
/// (B134 stage 2: the two heaviest shares of a measured vault, read only by
/// the graph and the links panel, which fetch what they need on demand).
fn index_value(index: &VaultIndex, links: Option<bool>) -> Result<serde_json::Value, String> {
    let mut value = serde_json::to_value(index).map_err(|e| e.to_string())?;
    if links == Some(false) {
        if let Some(obj) = value.as_object_mut() {
            obj.remove("edges");
            obj.remove("backlinks");
        }
    }
    Ok(value)
}

/// B134 stage 3: the changes since the generation the page holds, or the full
/// slim index when no recorded chain covers it. The page merges what it gets;
/// the tree, the board and the graph sort what they draw, so a merge only has
/// to be right about which entries exist, never about their order.
#[tauri::command(async)]
pub fn vault_index_delta(
    root: String,
    since: u64,
    links: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let path = vault_path(&state, &root)?;
    let path = path.as_path();
    if !path.is_dir() {
        return Err(format!("Not a directory: {root}"));
    }
    let index = index_for(path, &state.store, false)?;
    if index.generation <= since {
        // The page is current: nothing to carry, and no rebuild to pay for.
        return Ok(serde_json::json!({
            "kind": "delta",
            "generation": index.generation,
            "generated_ms": index.generated_ms,
            "files": [],
            "removed": [],
            "nodes": [],
            "removed_nodes": [],
            "tasks": [],
            "tags": null,
            "stats": index.stats,
        }));
    }
    let log = state.store.delta_log.lock().map_err(|e| e.to_string())?;
    match delta::chain_for(&log, since, index.generation) {
        Some(chain) => {
            let merged = delta::merge(&chain);
            Ok(serde_json::json!({
                "kind": "delta",
                "generation": index.generation,
                "generated_ms": index.generated_ms,
                "files": merged.files,
                "removed": merged.removed,
                "nodes": merged.nodes,
                "removed_nodes": merged.removed_nodes,
                "tasks": merged.tasks,
                "tags": merged.tags,
                "stats": merged.stats,
            }))
        }
        None => {
            // No chain covers the page's generation - the log kept fewer
            // transitions than the gap, or a race broke one. The full index
            // is always correct; it is just larger.
            let full = index_value(&index, links)?;
            Ok(serde_json::json!({ "kind": "full", "index": full }))
        }
    }
}

#[tauri::command(async)]
pub fn get_backlinks(root: String, filename: String, state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
    let path = vault_path(&state, &root)?;
    let path = path.as_path();
    if !path.is_dir() {
        return Err(format!("Not a directory: {root}"));
    }
    let index = index_for(path, &state.store, false)?;
    let Some(target) = resolve_note(&index, path, &filename) else {
        return Ok(Vec::new());
    };
    Ok(index.backlinks.get(target.as_str()).map(|b| b.to_vec()).unwrap_or_default())
}

#[tauri::command(async)]
pub fn get_folder_metadata(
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
        index: cache.index.clone(),
        generation: cache.generation,
        rows: rows_in_folder(&cache.rows, want),
    }))
}
