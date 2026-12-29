//! File-level helpers for the note commands: directory entries and renames.

use crate::*;

#[derive(Serialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Vec<FileEntry>,
}

/// The file name a rename produces. The extension comes from the document being
/// renamed, never from the typed name: "Release 1.2" stays a note called
/// "Release 1.2.md", typing the note's own extension is accepted, and typing the
/// other type's extension is refused rather than turning a note into a board.
pub(crate) fn renamed_file_name(old: &Path, typed: &str) -> Result<String, String> {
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

pub(crate) fn rename_note_at(path: String, new_name: String, changes: &Changes) -> Result<String, String> {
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
    let case_only = target.exists();
    if case_only && !same_file(&old, &target) {
        return Err(format!("A file named {name} already exists — nothing was renamed"));
    }
    fs::rename(&old, &target).map_err(|e| e.to_string())?;
    if case_only {
        // Both spellings open the one file on this disk: only a scan can tell
        // which one the folder lists now.
        mark_changed(changes);
    } else {
        mark_path_changed(changes, &old);
        mark_path_changed(changes, &target);
    }
    Ok(target.to_string_lossy().to_string())
}

/// What a move or a rename would do to links. `linkable` is false when the new
/// path cannot be written inside `[[ ]]`; those links then stay.
#[derive(Serialize, Clone)]
pub struct MovePreview {
    pub linkable: bool,
    pub notes: Vec<NoteRelink>,
}

/// A note the page showed in the preview, at the version it showed.
#[derive(Deserialize, Clone)]
pub struct ShownNote {
    pub path: String,
    pub revision: String,
}

/// A move that took the links along: where the file is now, the notes that
/// were rewritten, and the ones left as they were because they had moved on.
#[derive(Serialize, Clone)]
pub struct MoveOutcome {
    pub path: String,
    pub updated: Vec<String>,
    pub left: Vec<String>,
}

/// A move or a rename the page asks for: a note or folder to another folder of
/// the vault ("" = its root), or to another name where it is.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "lowercase")]
pub enum MoveTo {
    Folder(String),
    Name(String),
}

/// Where the move would put `old`, in the form the index uses.
fn moved_to(root: &Path, old: &Path, to: &MoveTo) -> Result<PathBuf, String> {
    let name = match to {
        MoveTo::Name(new) if old.is_dir() => folder_name(new)?,
        MoveTo::Name(new) => renamed_file_name(old, new)?,
        MoveTo::Folder(dest) => {
            let name = old.file_name().ok_or_else(|| "No file name".to_string())?;
            return Ok(dest.split('/').filter(|p| !p.is_empty()).fold(root.to_path_buf(), |p, d| p.join(d)).join(name));
        }
    };
    Ok(old.parent().ok_or_else(|| "No parent directory".to_string())?.join(name))
}

fn relink_plan(state: &AppState, root: &Path, old: &Path, to: &MoveTo) -> Result<MovePlan, String> {
    let target = moved_to(root, old, to)?;
    if target == old || !(old.is_dir() || old.extension().is_some_and(|e| e.eq_ignore_ascii_case("md"))) {
        return Ok(MovePlan { linkable: true, notes: Vec::new() });
    }
    if target.exists() && !same_file(old, &target) {
        let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        return Err(format!("A file or folder named {name} already exists there — nothing was changed"));
    }
    let index = index_for(root, &state.store, false)?;
    plan_moves(root, &index, &old.to_string_lossy(), &target.to_string_lossy())
}

/// Reads only: the plan the page shows before anything is moved.
pub(crate) fn move_preview_at(state: &AppState, root: &str, path: &str, to: &MoveTo) -> Result<MovePreview, String> {
    let plan = relink_plan(state, &vault_path(state, root)?, &vault_path(state, path)?, to)?;
    Ok(MovePreview { linkable: plan.linkable, notes: plan.notes })
}

/// Moves or renames, and rewrites the links in the notes the page showed. A note
/// that is not the version shown is left alone and reported, never guessed at,
/// and one failed write does not stop the others: the move has happened.
pub(crate) fn move_with_links_at(
    state: &AppState,
    root: &str,
    path: &str,
    to: &MoveTo,
    shown: &[ShownNote],
) -> Result<MoveOutcome, String> {
    let root = vault_path(state, root)?;
    let old = vault_path(state, path)?;
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    // One gate over the plan, the move and the writes: no save lands between.
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    let plan = relink_plan(state, &root, &old, to)?.notes;
    let target = moved_to(&root, &old, to)?;
    let moved = match to {
        MoveTo::Folder(dest) => move_path_gated(state, path, dest)?,
        MoveTo::Name(new) if old.is_dir() => rename_folder_gated(state, path, new)?,
        MoveTo::Name(new) => rename_note_at(path.to_string(), new.clone(), &state.store.changes)?,
    };
    let mut out = MoveOutcome { path: moved, updated: Vec::new(), left: Vec::new() };
    for note in plan {
        // A note that moved is written where it is now.
        let at = moved_path(&note.path, &old.to_string_lossy(), &target.to_string_lossy())
            .unwrap_or_else(|| note.path.clone());
        let as_shown = shown.iter().any(|s| s.path == note.path && s.revision == note.revision);
        let saved = as_shown
            && save_locked(&vault, &state.store, Path::new(&at), &note.content, Some(&note.revision))
                .is_ok_and(|w| w.status == "saved");
        if saved { &mut out.updated } else { &mut out.left }.push(at);
    }
    Ok(out)
}

/// One folder in the vault: `path` is relative to the vault with forward
/// slashes on every platform, the shape the page's tree and drop targets use.
#[derive(Serialize, Clone)]
pub struct FolderEntry {
    pub path: String,
    pub name: String,
}

/// Every folder in the vault, empty ones included (B89), with `.trash`,
/// `.attachments`, dot-folders and the other ignored names kept out exactly
/// like the index's walk does. Sorted by path.
pub(crate) fn folders_in(vault: &Path) -> Result<Vec<FolderEntry>, String> {
    let mut out = Vec::new();
    for entry in WalkDir::new(vault)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && is_ignored(e.path())))
    {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().is_dir() || entry.path() == vault {
            continue;
        }
        let rel = entry.path().strip_prefix(vault).map_err(|e| e.to_string())?;
        let path = rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/");
        let name = entry.file_name().to_string_lossy().to_string();
        out.push(FolderEntry { path, name });
    }
    out.sort_by_key(|a| a.path.to_lowercase());
    Ok(out)
}

/// A new folder inside the vault. It is created, never reused: a folder that
/// is already there is an error, like `create_file` on an existing note.
pub(crate) fn create_folder_at(state: &AppState, path: &str) -> Result<(), String> {
    let path = vault_path(state, path)?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    if path.exists() {
        return Err("That folder already exists".to_string());
    }
    // Parents come along like create_file's: "Notes/2026" works under a vault
    // that has no Notes yet. The target itself was just checked to be free.
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    mark_path_changed(&state.store.changes, &path);
    Ok(())
}

/// A folder's new name: like a file's, only the name changes — no separators,
/// not empty, not only dots.
fn folder_name(typed: &str) -> Result<String, String> {
    let name = typed.trim().to_string();
    if name.is_empty() {
        return Err("Empty name".to_string());
    }
    if name.contains(['/', '\\']) {
        return Err("Name must not contain path separators".to_string());
    }
    if name.trim_matches('.').is_empty() {
        return Err("Name must not be only dots".to_string());
    }
    Ok(name)
}

/// Renames a folder in place. Files go through `rename_note`; this never
/// overwrites, and a full rescan follows because every path under the folder
/// changed.
pub(crate) fn rename_folder_at(state: &AppState, path: &str, new_name: &str) -> Result<String, String> {
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    rename_folder_gated(state, path, new_name)
}

/// The caller holds the write gate.
fn rename_folder_gated(state: &AppState, path: &str, new_name: &str) -> Result<String, String> {
    let old = vault_path(state, path)?;
    let name = folder_name(new_name)?;
    if !old.is_dir() {
        return Err("Only folders can be renamed here".to_string());
    }
    let parent = old.parent().ok_or_else(|| "No parent directory".to_string())?;
    let target = parent.join(&name);
    if target == old {
        return Ok(path.to_string());
    }
    if target.exists() {
        return Err(format!("A file or folder named {name} already exists — nothing was renamed"));
    }
    fs::rename(&old, &target).map_err(|e| e.to_string())?;
    mark_changed(&state.store.changes);
    Ok(target.to_string_lossy().to_string())
}

/// Moves a note or a whole folder into `dest` (a vault-relative folder, or ""
/// for the vault root), keeping its name. Answers the new absolute path.
/// A collision, a move onto itself and a folder moved into its own subtree
/// are all refused with nothing changed.
///
/// Under the write gate, so a move never lands between a save's version check
/// and its replace — the same rule rename_note follows.
pub(crate) fn move_path_in(state: &AppState, path: &str, dest: &str) -> Result<String, String> {
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    move_path_gated(state, path, dest)
}

/// The caller holds the write gate.
fn move_path_gated(state: &AppState, path: &str, dest: &str) -> Result<String, String> {
    let src = vault_path(state, path)?;
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    // `dest` is vault-relative with forward slashes; every component must be
    // plain, so ".." cannot walk out and an ignored folder cannot hide a target.
    let dest_dir = if dest.trim().is_empty() {
        vault.clone()
    } else {
        let mut target = vault.clone();
        for part in dest.split('/') {
            if part.is_empty() || part == "." || part == ".." || is_ignored(Path::new(part)) {
                return Err(format!("Refused to move into {dest}"));
            }
            target = target.join(part);
        }
        target
    };
    // Nothing under the trash, journal or attachments moves by hand: those are
    // the app's own folders, and the tree never shows them.
    if src
        .strip_prefix(&vault)
        .map_err(|_| format!("{} is not inside the vault", src.display()))?
        .components()
        .next()
        .is_some_and(|c| is_ignored(Path::new(c.as_os_str())))
    {
        return Err(format!("{} is in a folder Zephyr keeps for itself", src.display()));
    }
    if !src.exists() {
        return Err(format!("{} is not there", src.display()));
    }
    let name = src.file_name().map(|n| n.to_string_lossy().to_string()).ok_or_else(|| "No file name".to_string())?;
    let target = dest_dir.join(&name);
    if src == target {
        return Err(format!("{name} is already in that folder"));
    }
    if target.symlink_metadata().is_ok() {
        return Err(format!("A file or folder named {name} already exists there — nothing was moved"));
    }
    if src.is_dir() && target.starts_with(&src) {
        return Err("A folder cannot move into itself".to_string());
    }
    fs::rename(&src, &target).map_err(|e| e.to_string())?;
    if src.is_dir() {
        // Every path under the folder moved: the next index is a full scan.
        mark_changed(&state.store.changes);
    } else {
        mark_path_changed(&state.store.changes, &src);
        mark_path_changed(&state.store.changes, &target);
    }
    Ok(target.to_string_lossy().to_string())
}

/// Restores one trashed file under the write gate and logs the change.
pub(crate) fn restore_at(state: &AppState, item: &str) -> Result<String, String> {
    let vault =
        state.store.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    let back = restore_from_trash(&vault, item)?;
    // The vault here is the canonical path, which the index may not use, so the
    // next index is a full scan rather than a patch of a path it cannot place.
    mark_changed(&state.store.changes);
    let rel = back.strip_prefix(&vault).map_err(|_| outside_vault(&back))?;
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

/// Two paths name one file (a case-only rename on a case-insensitive disk).
pub(crate) fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}
