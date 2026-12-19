//! Vault-wide commands: the index, search, backlinks, the table view's
//! metadata, and opening web links.

use crate::*;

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
    let Some(picked) = app.dialog().file().set_title("Choose your notes folder").blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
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
pub fn search_files(
    root: String,
    query: String,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<SearchResult>, String> {
    search_in(&vault_path(&state, &root)?, &query)
}

#[tauri::command(async)]
pub fn vault_index(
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
