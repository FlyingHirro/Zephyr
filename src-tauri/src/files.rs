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

/// Two paths name one file (a case-only rename on a case-insensitive disk).
pub(crate) fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}
