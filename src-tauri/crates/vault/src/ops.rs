//! The CLI's write operations and index queries beyond the original eight
//! commands (0.2.6 ideas 2–5): the lifecycle (append, prepend, insert, edit,
//! rename, move, delete, restore), the frontmatter keys (set-prop, rm-prop), the
//! task flip, and the queries grep cannot answer (links, unresolved, orphans,
//! outline, folder, props).
//!
//! The conflict rule does not bend: every op reads the note it touches, applies
//! its change in memory, and writes through `save_locked` with the revision it
//! read. A note that changed on disk in between is a conflict — exit code 3 —
//! never an overwrite. Rename and move rewrite the wiki-links pointing at the
//! note (prose only, code untouched): the semantic part raw file tools cannot
//! do, and the reason an agent should prefer this CLI.

use crate::cli::{conflicted, failed, rel, usage, CliError};
use crate::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use walkdir::WalkDir;

/// Exit code for "changed under you" (0.2.6 idea 6): an agent loop can tell a
/// conflict from a failure.
pub const CONFLICT_EXIT: i32 = 3;

/// The default result cap for the list-shaped commands (0.2.6 idea 6). Search
/// keeps its own cap (`MAX_SEARCH_FILES`); `--limit` overrides both.
pub const DEFAULT_LIMIT: usize = 500;

/// The per-command store the ops write through: the vault is set so the journal
/// can place an entry; the change log and the temp counter come along default.
pub fn store(root: &Path) -> Store {
    let state = Store::default();
    *state.vault.lock().unwrap_or_else(|e| e.into_inner()) = Some(root.to_path_buf());
    state
}

/// The note's content and the revision of its exact bytes, as they are now.
pub fn read_note(path: &str) -> Result<(String, String), CliError> {
    let bytes = fs::read(path).map_err(|e| failed(format!("{path}: {e}")))?;
    let content = String::from_utf8(bytes.clone()).map_err(|_| failed(format!("{path} is not UTF-8 text")))?;
    Ok((content, revision_of(&bytes)))
}

/// Save `content` over `path`, refusing when the bytes changed since `expected`.
/// Returns the new revision. A conflict is exit code 3; an I/O failure exit 1.
pub fn write_note(root: &Path, state: &Store, path: &Path, content: &str, expected: &str) -> Result<String, CliError> {
    match save_locked(root, state, path, content, Some(expected)) {
        Ok(out) if out.status == "saved" => Ok(out.revision),
        Ok(out) if out.status == CONFLICT => Err(conflicted(format!(
            "{} changed on disk since this command read it; nothing was written",
            path.display()
        ))),
        Ok(out) => {
            Err(failed(out.message.unwrap_or_else(|| format!("{}: write outcome {}", path.display(), out.status))))
        }
        Err(e) if e == CONFLICT => Err(conflicted(format!(
            "{} changed on disk between the read and the write; nothing was written",
            path.display()
        ))),
        Err(e) => Err(failed(e)),
    }
}

// ---------- the text ops (idea 2): the rest of the file stays byte-for-byte ----------

/// `append`: the text joins the end, on a line of its own unless the file
/// already ends with a newline or the text starts with one.
pub fn append_text(content: &str, text: &str) -> String {
    if text.is_empty() {
        return content.to_string();
    }
    if content.is_empty() {
        return text.to_string();
    }
    if content.ends_with('\n') || text.starts_with('\n') {
        format!("{content}{text}")
    } else {
        format!("{content}\n{text}")
    }
}

/// `prepend`: the text goes on top of the body, under the frontmatter when the
/// note has one (a note's metadata stays the first thing in the file).
pub fn prepend_text(content: &str, text: &str) -> String {
    if text.is_empty() {
        return content.to_string();
    }
    let (_, body) = split_frontmatter(content);
    let head = &content[..content.len() - body.len()];
    let block = if text.ends_with('\n') { text.to_string() } else { format!("{text}\n") };
    format!("{head}{block}{body}")
}

/// `insert`: the text becomes a whole line (or lines) at 1-based position
/// `line`; `line` may be one past the last line, which appends. A line inside
/// the frontmatter is refused: the body starts after it.
pub fn insert_text(content: &str, line: usize, text: &str) -> Result<String, String> {
    if line == 0 {
        return Err("Line numbers start at 1".to_string());
    }
    if text.is_empty() {
        return Ok(content.to_string());
    }
    if let Some((open_end, close_start, _)) = frontmatter_span(content) {
        let fm_lines = content[open_end..close_start].lines().count() + 2;
        if line <= fm_lines {
            return Err(format!("Line {line} is inside the note's frontmatter (lines 1..={fm_lines})"));
        }
    }
    let block = if text.ends_with('\n') { text.to_string() } else { format!("{text}\n") };
    let mut out = String::new();
    let mut count = 0usize;
    for raw in content.split_inclusive('\n') {
        count += 1;
        if count == line {
            out.push_str(&block);
        }
        out.push_str(raw);
    }
    if line == count + 1 {
        // After the last line: a file that does not end in a newline gains one,
        // so the inserted text lands on a line of its own.
        if !content.is_empty() && !content.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&block);
    } else if line > count + 1 {
        return Err(format!("Line {line} is past the end of the note ({} lines)", count));
    }
    Ok(out)
}

// ---------- rename and move: the links pointing at the note follow it ----------

/// Every prose `[[...]]` in `content` whose name resolves to `old_path` is
/// rewritten to `new_text`, keeping any `#heading` and `|alias` and every other
/// byte: line endings, code blocks and the text around the link included.
/// Returns the new content and how many links were rewritten.
pub fn rewrite_links(content: &str, table: &LinkTable, old_path: &str, new_text: &str) -> (String, usize) {
    rewrite_links_with(content, table, old_path, |_| new_text.to_string())
}

/// `rewrite_links`, with the new text chosen per link from the name it was
/// written with, so a caller can keep each link's own style.
pub fn rewrite_links_with(
    content: &str,
    table: &LinkTable,
    old_path: &str,
    new_text: impl Fn(&str) -> String,
) -> (String, usize) {
    let mut by_line: HashMap<usize, (String, usize)> = HashMap::new();
    for line in prose_lines(content) {
        let text = line.text.as_ref();
        // The masked line keeps every byte offset of the raw one, so the edits
        // found here apply to `line.raw` unchanged.
        let mut edits: Vec<(usize, usize, String)> = Vec::new();
        let mut cursor = 0usize;
        while let Some(pos) = text[cursor..].find("[[") {
            let start = cursor + pos + 2;
            let Some(end) = text[start..].find("]]") else { break };
            let inner = &text[start..start + end];
            cursor = start + end + 2;
            let cut = inner.find(['|', '#']).unwrap_or(inner.len());
            let head = &inner[..cut];
            let name = head.trim();
            if name.is_empty() || table.target(name) != Some(old_path) {
                continue;
            }
            let lead = head.len() - head.trim_start().len();
            edits.push((start + lead, start + lead + name.len(), new_text(name)));
        }
        if edits.is_empty() {
            continue;
        }
        let mut rebuilt = line.raw.to_string();
        for (s, e, text) in edits.iter().rev() {
            rebuilt.replace_range(*s..*e, text);
        }
        by_line.insert(line.number, (rebuilt, edits.len()));
    }
    if by_line.is_empty() {
        return (content.to_string(), 0);
    }
    let mut out = String::with_capacity(content.len());
    let mut count = 0usize;
    for (i, elem) in content.split_inclusive('\n').enumerate() {
        match by_line.get(&(i + 1)) {
            Some((rebuilt, n)) => {
                count += *n;
                // The rebuilt line replaces the body; the original terminator
                // (LF, CRLF or none) goes back on.
                let term = if elem.ends_with("\r\n") {
                    "\r\n"
                } else if elem.ends_with('\n') {
                    "\n"
                } else {
                    ""
                };
                out.push_str(rebuilt);
                out.push_str(term);
            }
            None => out.push_str(elem),
        }
    }
    (out, count)
}

/// The notes whose prose links resolve to `path` (the note itself excluded).
fn affected_notes(index: &VaultIndex, path: &str) -> Vec<PathBuf> {
    index
        .files
        .iter()
        .filter(|meta| meta.path != path && meta.links.iter().any(|l| index.links.target(l) == Some(path)))
        .map(|meta| PathBuf::from(&meta.path))
        .collect()
}

/// A rewrite plan: the files to change (path, rewritten content, the revision
/// each was read at), and the per-note link counts the rename prints.
type RewritePlan = (Vec<(PathBuf, String, String)>, Vec<Value>);

/// Read every affected note and compute its rewritten content, so the writes
/// happen in one pass after the file itself moved.
fn plan_rewrites(root: &Path, index: &VaultIndex, path: &str, link_text: &str) -> Result<RewritePlan, CliError> {
    let mut writes = Vec::new();
    let mut rewritten = Vec::new();
    for p in affected_notes(index, path) {
        let (content, rev) = read_note(&p.to_string_lossy())?;
        let (next, n) = rewrite_links(&content, &index.links, path, link_text);
        if n > 0 {
            rewritten.push(json!({ "rel": rel(root, &p.to_string_lossy()), "links": n }));
            writes.push((p, next, rev));
        }
    }
    Ok((writes, rewritten))
}

/// The file name a rename produces: the note keeps its `.md`, the typed name may
/// carry it or not, and the other type's extension is refused rather than
/// turning a note into a board (the app's rule).
fn note_file_name(typed: &str) -> Result<String, CliError> {
    let mut name = typed.trim().to_string();
    let lower = name.to_lowercase();
    if lower.ends_with(".md") {
        name.truncate(name.len() - 3);
    } else if lower.ends_with(".canvas") {
        return Err(failed("A note cannot become a canvas by renaming it: leave out \".canvas\""));
    }
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(usage("The new name is empty"));
    }
    if name.contains(['/', '\\']) {
        return Err(failed("The new name must not contain path separators; use move for that"));
    }
    if name.trim_matches('.').is_empty() {
        return Err(failed("The new name must not be only dots"));
    }
    Ok(format!("{name}.md"))
}

/// `rename`: the note's file name changes in place; every wiki-link that
/// resolved to it is rewritten to the new name. Refuses to clobber a target.
pub fn rename_note(
    root: &Path,
    state: &Store,
    index: &VaultIndex,
    path: &str,
    typed: &str,
    dry: bool,
) -> Result<Value, CliError> {
    let old = Path::new(path);
    let name = note_file_name(typed)?;
    let parent = old.parent().ok_or_else(|| failed("No parent directory"))?;
    let target = parent.join(name);
    let old_rel = rel(root, path);
    if target == old {
        return Ok(json!({ "note": old_rel, "status": "unchanged", "renamed_to": old_rel }));
    }
    if target.exists() {
        return Err(failed(format!("A note already exists at {}", rel(root, &target.to_string_lossy()))));
    }
    let new_rel = rel(root, &target.to_string_lossy());
    // The folder does not change, so links keep the bare-name form.
    let link_text = strip_md(&new_rel).to_string();
    let (writes, rewritten) = plan_rewrites(root, index, path, &link_text)?;
    if dry {
        return Ok(json!({
            "dry_run": true,
            "rename": { "from": old_rel, "to": new_rel },
            "links_rewritten": rewritten,
        }));
    }
    move_no_clobber(old, &target).map_err(|e| failed(format!("{}: {e}", old.display())))?;
    for (p, next, rev) in writes {
        write_note(root, state, &p, &next, &rev)?;
    }
    Ok(json!({
        "note": old_rel,
        "renamed_to": new_rel,
        "path": target.to_string_lossy(),
        "status": "renamed",
        "links_rewritten": rewritten,
    }))
}

/// `move`: the note goes to another folder (created when missing); every
/// wiki-link that resolved to it is rewritten to the new path.
pub fn move_note(
    root: &Path,
    real: &Path,
    state: &Store,
    index: &VaultIndex,
    path: &str,
    folder_arg: &str,
    dry: bool,
) -> Result<Value, CliError> {
    let old = Path::new(path);
    let file_name = old.file_name().map(|n| n.to_string_lossy().to_string()).ok_or_else(|| failed("No file name"))?;
    let folder = folder_arg.trim().replace('\\', "/");
    let folder = folder.trim_matches('/');
    let folder = if folder == "." { "" } else { folder };
    let target = if folder.is_empty() { root.join(&file_name) } else { root.join(folder).join(&file_name) };
    inside_vault(real, &target).map_err(failed)?;
    let old_rel = rel(root, path);
    let new_rel = rel(root, &target.to_string_lossy());
    if target == old {
        return Err(failed(format!("{} is already in that folder", old_rel)));
    }
    if target.exists() {
        return Err(failed(format!("A note already exists at {new_rel}")));
    }
    // A folder move changes the path links must carry.
    let link_text = strip_md(&new_rel).to_string();
    let (writes, rewritten) = plan_rewrites(root, index, path, &link_text)?;
    let folder_created = !folder.is_empty() && !root.join(folder).is_dir();
    if dry {
        return Ok(json!({
            "dry_run": true,
            "move": { "from": old_rel, "to": new_rel },
            "folder_created": folder_created,
            "links_rewritten": rewritten,
        }));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| failed(format!("{}: {e}", parent.display())))?;
    }
    move_no_clobber(old, &target).map_err(|e| failed(format!("{}: {e}", old.display())))?;
    for (p, next, rev) in writes {
        write_note(root, state, &p, &next, &rev)?;
    }
    Ok(json!({
        "note": old_rel,
        "moved_to": new_rel,
        "path": target.to_string_lossy(),
        "status": "moved",
        "folder_created": folder_created,
        "links_rewritten": rewritten,
    }))
}

// ---------- delete and restore: the trash, never outright ----------

/// `delete`: the note goes to the vault's trash, never outright; `restore`
/// brings it back. The links pointing at it stay written — they read as
/// unresolved until the note returns or is re-linked.
pub fn delete_note(root: &Path, path: &str, dry: bool) -> Result<Value, CliError> {
    let deleted_rel = rel(root, path);
    if dry {
        // The trash target as move_to_trash would pick it; a name already in
        // the trash gains a ~n suffix there.
        let mut to = format!("{TRASH_DIR}/{deleted_rel}");
        let mut n = 2;
        while root.join(&to).exists() && n <= 100 {
            to = format!("{TRASH_DIR}/{deleted_rel}~{n}");
            n += 1;
        }
        return Ok(json!({ "dry_run": true, "delete": deleted_rel, "to": to }));
    }
    let trash = move_to_trash(root, Path::new(path)).map_err(failed)?;
    Ok(json!({
        "deleted": deleted_rel,
        "trash": rel(root, &trash.to_string_lossy()),
        "status": "deleted",
    }))
}

/// `restore`: the note comes back from the trash to where it was deleted from.
/// The identifier is the note's old path, its name, or the trash path `delete`
/// reported. A name already at the target is refused, not overwritten.
pub fn restore_note(root: &Path, ident: &str) -> Result<Value, CliError> {
    let trash_root = root.join(TRASH_DIR);
    if !trash_root.is_dir() {
        return Err(failed("The vault's trash is empty"));
    }
    let wanted = {
        let trimmed = ident.trim().replace('\\', "/");
        let trimmed = trimmed.trim_matches('/');
        // `delete` prints the trash path; accept it back.
        trimmed.strip_prefix(&format!("{TRASH_DIR}/")).unwrap_or(trimmed).to_string()
    };
    let mut exact: Option<PathBuf> = None;
    let mut by_name: Vec<PathBuf> = Vec::new();
    for entry in WalkDir::new(&trash_root).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let trash_rel =
            entry.path().strip_prefix(&trash_root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        if note_key(&trash_rel) == note_key(&wanted) {
            exact = Some(entry.path().to_path_buf());
        } else if note_key(trash_rel.rsplit('/').next().unwrap_or("")) == note_key(&wanted) {
            by_name.push(entry.path().to_path_buf());
        }
    }
    let found = match exact {
        Some(path) => path,
        None if by_name.len() == 1 => by_name.remove(0),
        None if by_name.is_empty() => return Err(failed(format!("Nothing in the trash matches {ident:?}"))),
        None => {
            let names: Vec<String> = by_name.iter().map(|p| rel(root, &p.to_string_lossy()).to_string()).collect();
            return Err(failed(format!(
                "{ident:?} matches {} trashed notes: {}. Name one by its path.",
                names.len(),
                names.join(", ")
            )));
        }
    };
    let rel_in_trash =
        found.strip_prefix(&trash_root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
    let target = restore_from_trash(root, &rel_in_trash).map_err(failed)?;
    Ok(json!({
        "restored_to": rel(root, &target.to_string_lossy()),
        "from": rel_in_trash,
        "status": "restored",
    }))
}

// ---------- frontmatter keys (idea 3) and the task flip (idea 4) ----------

/// `set-prop`: one frontmatter key written back; the rest of the file stays
/// byte-for-byte.
pub fn set_prop(root: &Path, state: &Store, path: &str, key: &str, value: &str) -> Result<Value, CliError> {
    let (content, revision) = read_note(path)?;
    let next = set_frontmatter_key(&content, key, value).map_err(failed)?;
    if next == content {
        return Ok(json!({ "note": rel(root, path), "status": "unchanged", "key": key.trim() }));
    }
    let revision = write_note(root, state, Path::new(path), &next, &revision)?;
    Ok(json!({
        "note": rel(root, path),
        "status": "saved",
        "key": key.trim(),
        "revision": revision,
    }))
}

/// `rm-prop`: one frontmatter key removed. A key that is not there is an error,
/// so an agent loop can tell "removed" from "was never set".
pub fn rm_prop(root: &Path, state: &Store, path: &str, key: &str) -> Result<Value, CliError> {
    let (content, revision) = read_note(path)?;
    let (next, removed) = remove_frontmatter_key(&content, key).map_err(failed)?;
    if !removed {
        return Err(failed(format!("No property {:?} on {}", key, rel(root, path))));
    }
    let revision = write_note(root, state, Path::new(path), &next, &revision)?;
    Ok(json!({
        "note": rel(root, path),
        "status": "saved",
        "key": key.trim(),
        "revision": revision,
    }))
}

/// `task`: flip one checkbox in place. The line number comes from `tasks`; the
/// edit is checked against the file's revision, so a note that changed on disk
/// is a conflict (exit 3) and a line that is not a task is a failure (exit 1).
pub fn flip_task(root: &Path, state: &Store, path: &str, line: usize, done: bool) -> Result<Value, CliError> {
    let file = Path::new(path);
    let (_, revision) = read_note(path)?;
    let out = apply_task_edit_at(state, root, file, line, None, Some(&revision), Some(done), None).map_err(failed)?;
    match out.status.as_str() {
        "saved" | "unchanged" => Ok(json!({
            "note": rel(root, path),
            "line": out.line,
            "line_text": out.line_text,
            "status": out.status,
            "revision": out.revision,
        })),
        "conflict" => Err(conflicted(format!(
            "{} changed on disk since this command read it; nothing was written",
            file.display()
        ))),
        _ => Err(failed(out.message.unwrap_or_else(|| format!("The task edit failed on line {line}")))),
    }
}

// ---------- the queries grep cannot (idea 5): answers from the index ----------

/// `links`: the note's outgoing links as written, each resolved or marked
/// unresolved — the index's view, headless.
pub fn links_json(root: &Path, index: &VaultIndex, path: &str) -> Value {
    let meta = index.files.iter().find(|f| f.path == path).expect("resolved note is indexed");
    let links: Vec<Value> = meta
        .links
        .iter()
        .map(|l| match index.links.target(l) {
            Some(target) => json!({ "target": l, "resolved": true, "to": rel(root, target) }),
            None => json!({ "target": l, "resolved": false }),
        })
        .collect();
    json!({ "note": rel(root, path), "links": links })
}

/// `unresolved`: every link name in the vault that reaches no note, and the
/// notes asking for it (each note at most 20 names listed).
pub fn unresolved_json(root: &Path, index: &VaultIndex) -> Value {
    let mut asked: HashMap<&str, Vec<String>> = HashMap::new();
    for meta in &index.files {
        let (_, ghosts) = link_targets(&index.links, meta);
        for ghost in ghosts {
            asked.entry(ghost).or_default().push(rel(root, &meta.path));
        }
    }
    let mut out: Vec<(&str, &Vec<String>)> = asked.iter().map(|(k, v)| (*k, v)).collect();
    out.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(b.0)));
    let items: Vec<Value> = out
        .iter()
        .map(|(name, from)| {
            let shown: Vec<&str> = from.iter().take(20).map(String::as_str).collect();
            json!({ "name": name, "count": from.len(), "from": shown })
        })
        .collect();
    json!({ "unresolved": items, "total": out.len() })
}

/// `orphans`: the notes with no relation at all — no incoming and no outgoing
/// resolved link (the graph's degree-zero nodes, headless).
pub fn orphans_json(root: &Path, index: &VaultIndex) -> Value {
    let items: Vec<Value> = index
        .files
        .iter()
        .zip(index.nodes.iter())
        .filter(|(_, node)| node.resolved && node.degree == 0)
        .map(|(meta, _)| {
            json!({ "rel": rel(root, &meta.path), "name": meta.name.trim_end_matches(".md"), "words": meta.words })
        })
        .collect();
    json!({ "orphans": items, "total": items.len() })
}

/// `outline`: the note's headings with line numbers and levels, for surgical
/// later edits.
pub fn outline_json(root: &Path, path: &str) -> Result<Value, CliError> {
    let (content, _) = read_note(path)?;
    let outline: Vec<Value> = extract_headings_numbered(&content)
        .into_iter()
        .map(|(line, level, text)| json!({ "line": line, "level": level, "text": text }))
        .collect();
    Ok(json!({ "note": rel(root, path), "outline": outline }))
}

/// `props`: one note's frontmatter as JSON — the database view's per-row data,
/// headless. `yaml` says whether the block read as YAML.
pub fn props_json(root: &Path, index: &VaultIndex, path: &str) -> Value {
    let meta = index.files.iter().find(|f| f.path == path).expect("resolved note is indexed");
    let (yaml, props) = frontmatter_json(meta.frontmatter.as_deref().unwrap_or(""));
    json!({ "note": rel(root, path), "yaml": yaml, "props": props })
}

/// `folder`: the database view's rows for one folder — every note directly
/// inside it, with its frontmatter keys. `total` counts the folder's notes even
/// past the cap.
pub fn folder_json(
    root: &Path,
    index: &VaultIndex,
    folder_arg: &str,
    limit: usize,
) -> Result<(Value, usize, usize), CliError> {
    let folder = folder_arg.trim().replace('\\', "/");
    let folder = folder.trim_matches('/');
    let folder = if folder.is_empty() || folder == "." { "" } else { folder };
    let dir = if folder.is_empty() { root.to_path_buf() } else { root.join(folder) };
    if !dir.is_dir() {
        return Err(failed(format!("Not a directory: {folder}")));
    }
    let prefix = if folder.is_empty() { String::new() } else { format!("{folder}/") };
    let mut rows = Vec::new();
    let mut total = 0usize;
    for meta in &index.files {
        let meta_rel = rel(root, &meta.path);
        let Some(rest) = meta_rel.strip_prefix(&prefix) else { continue };
        // Direct children only: one segment, no further "/".
        if rest.is_empty() || rest.contains('/') {
            continue;
        }
        total += 1;
        if rows.len() < limit {
            let (yaml, props) = frontmatter_json(meta.frontmatter.as_deref().unwrap_or(""));
            rows.push(json!({
                "rel": meta_rel,
                "name": meta.name.trim_end_matches(".md"),
                "words": meta.words,
                "tags": meta.tags,
                "yaml": yaml,
                "props": props,
            }));
        }
    }
    Ok((
        json!({
            "folder": if folder.is_empty() { "/" } else { folder },
            "notes": rows,
            "total": total,
        }),
        total,
        rows.len(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zephyr-ops-{tag}-{}-{}", now_ms(), std::process::id()));
        fs::create_dir_all(dir.join("Projects")).unwrap();
        fs::write(dir.join("Alpha.md"), "# Alpha\nSee [[Beta]].\n- [ ] task one\n").unwrap();
        fs::write(dir.join("Beta.md"), "# Beta\n").unwrap();
        fs::write(dir.join("Projects/Gamma.md"), "# Gamma\n[[Beta]] here\n").unwrap();
        dir
    }

    fn absolute(dir: &Path) -> PathBuf {
        std::path::absolute(dir).unwrap()
    }

    #[test]
    fn text_ops_keep_the_rest_byte_for_byte() {
        assert_eq!(append_text("a", "b"), "a\nb");
        assert_eq!(append_text("a\n", "b"), "a\nb");
        assert_eq!(append_text("a", "\nb"), "a\nb");
        assert_eq!(append_text("", "b"), "b");
        assert_eq!(append_text("a", ""), "a");
        assert_eq!(prepend_text("# T\nbody\n", "Hello"), "Hello\n# T\nbody\n");
        assert_eq!(prepend_text("---\nk: v\n---\nbody\n", "Hello"), "---\nk: v\n---\nHello\nbody\n");
        assert_eq!(prepend_text("body", "Hi\n"), "Hi\nbody");
        assert_eq!(prepend_text("", "Hi"), "Hi\n");
        assert_eq!(insert_text("a\nb\n", 2, "x"), Ok("a\nx\nb\n".to_string()));
        assert_eq!(insert_text("a\nb\n", 3, "x"), Ok("a\nb\nx\n".to_string()));
        // A file without a final newline gains one, so the line lands whole.
        assert_eq!(insert_text("a\nb", 3, "x"), Ok("a\nb\nx\n".to_string()));
        assert_eq!(insert_text("", 1, "x"), Ok("x\n".to_string()));
        assert_eq!(insert_text("a\n", 1, ""), Ok("a\n".to_string()));
        assert!(insert_text("a\n", 0, "x").is_err());
        assert!(insert_text("a\nb\n", 9, "x").is_err());
        // Inside the frontmatter is refused; after it is fine.
        assert!(insert_text("---\nk: v\n---\nbody\n", 2, "x").is_err());
        assert_eq!(insert_text("---\nk: v\n---\nbody\n", 4, "x"), Ok("---\nk: v\n---\nx\nbody\n".to_string()));
    }

    #[test]
    fn rewrite_links_replaces_what_resolves_and_nothing_else() {
        let dir = vault("rewrite");
        let root = absolute(&dir);
        let index = build_index(&root);
        let beta = index.links.target("Beta").expect("Beta is indexed").to_string();
        let content = "# A\nSee [[Beta]] and [[beta|alias]] and [[Beta#Head|al]].\n`[[Beta]]` in code stays.\n[[Betax]] is another name.\n";
        let (next, count) = rewrite_links(content, &index.links, &beta, "Delta");
        assert_eq!(count, 3);
        assert!(next.contains("[[Delta]]"));
        assert!(next.contains("[[Delta|alias]]"));
        assert!(next.contains("[[Delta#Head|al]]"));
        assert!(next.contains("`[[Beta]]` in code stays."));
        assert!(next.contains("[[Betax]]"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rename_rewrites_links_and_never_clobbers() {
        let dir = vault("rename");
        let root = absolute(&dir);
        let index = build_index(&root);
        let path = index.links.target("Beta").unwrap().to_string();
        let state = store(&root);
        let out = rename_note(&root, &state, &index, &path, "Delta", false).unwrap();
        assert_eq!(out["renamed_to"], "Delta.md");
        assert!(!dir.join("Beta.md").exists());
        assert!(dir.join("Delta.md").exists());
        let alpha = fs::read_to_string(dir.join("Alpha.md")).unwrap();
        assert!(alpha.contains("[[Delta]]") && !alpha.contains("[[Beta]]"));
        let gamma = fs::read_to_string(dir.join("Projects/Gamma.md")).unwrap();
        assert!(gamma.contains("[[Delta]]"));
        // The rewritten links resolve: a fresh index sees both backlinks.
        let index2 = build_index(&root);
        let new_path = dir.join("Delta.md").to_string_lossy().to_string();
        assert_eq!(index2.backlinks.get(new_path.as_str()).map(|b| b.len()), Some(2));
        // A target that exists is refused, and nothing changes.
        fs::write(dir.join("E.md"), "# E\n").unwrap();
        let index3 = build_index(&root);
        let e = index3.links.target("E").unwrap().to_string();
        let err = rename_note(&root, &state, &index3, &e, "Delta", false).unwrap_err();
        assert_eq!(err.code, 1);
        assert!(dir.join("E.md").exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn move_rewrites_links_to_the_new_path() {
        let dir = vault("moveop");
        let root = absolute(&dir);
        let real = root.canonicalize().unwrap();
        let index = build_index(&root);
        let path = index.links.target("Beta").unwrap().to_string();
        let state = store(&root);
        let out = move_note(&root, &real, &state, &index, &path, "Projects", false).unwrap();
        assert_eq!(out["moved_to"], "Projects/Beta.md");
        assert!(!dir.join("Beta.md").exists());
        assert!(dir.join("Projects/Beta.md").exists());
        let alpha = fs::read_to_string(dir.join("Alpha.md")).unwrap();
        assert!(alpha.contains("[[Projects/Beta]]"));
        // Outside the vault is refused.
        let err = move_note(&root, &real, &state, &index, &path, "../../etc", false).unwrap_err();
        assert_eq!(err.code, 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn delete_goes_to_the_trash_and_restore_brings_it_back() {
        let dir = vault("trash");
        let root = absolute(&dir);
        let index = build_index(&root);
        let path = index.links.target("Beta").unwrap().to_string();
        let out = delete_note(&root, &path, false).unwrap();
        assert_eq!(out["trash"], ".trash/Beta.md");
        assert!(!dir.join("Beta.md").exists());
        assert!(dir.join(".trash/Beta.md").exists());
        // The links still say [[Beta]] — restore puts the note back for them.
        let out = restore_note(&root, "Beta").unwrap();
        assert_eq!(out["restored_to"], "Beta.md");
        assert!(dir.join("Beta.md").exists());
        assert!(!dir.join(".trash/Beta.md").exists());
        // Delete again, and a fresh note takes the name: the restore is
        // refused, the fresh note untouched, the trashed one still there.
        delete_note(&root, &path, false).unwrap();
        fs::write(dir.join("Beta.md"), "# Fresh Beta\n").unwrap();
        let err = restore_note(&root, "Beta").unwrap_err();
        assert_eq!(err.code, 1);
        assert_eq!(fs::read_to_string(dir.join("Beta.md")).unwrap(), "# Fresh Beta\n");
        assert!(dir.join(".trash/Beta.md").exists());
        // A second deletion is Beta.md~2 in the trash, and still comes back as a note.
        delete_note(&root, &path, false).unwrap();
        let out = restore_note(&root, ".trash/Beta.md~2").unwrap();
        assert_eq!(out["restored_to"], "Beta.md");
        assert_eq!(fs::read_to_string(dir.join("Beta.md")).unwrap(), "# Fresh Beta\n");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_note_that_changed_on_disk_is_a_conflict_not_an_overwrite() {
        let dir = vault("conflict");
        let root = absolute(&dir);
        let state = store(&root);
        let path = dir.join("Alpha.md");
        let (content, revision) = read_note(&path.to_string_lossy()).unwrap();
        // Something else writes the note between the read and the write.
        fs::write(&path, "# Alpha, changed outside\n").unwrap();
        let err = write_note(&root, &state, &path, &format!("{content}appended"), &revision).unwrap_err();
        assert_eq!(err.code, CONFLICT_EXIT);
        assert_eq!(err.status.as_deref(), Some("conflict"));
        // The outside edit survived.
        assert_eq!(fs::read_to_string(&path).unwrap(), "# Alpha, changed outside\n");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn set_prop_touches_one_key_and_keeps_the_rest() {
        let dir = vault("props");
        let root = absolute(&dir);
        let state = store(&root);
        let path = dir.join("Alpha.md");
        fs::write(&path, "---\ntags: [work]\nstatus: draft\n---\n# Alpha\nSee [[Beta]].\n").unwrap();
        set_prop(&root, &state, &path.to_string_lossy(), "status", "done").unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "---\ntags: [work]\nstatus: done\n---\n# Alpha\nSee [[Beta]].\n"
        );
        rm_prop(&root, &state, &path.to_string_lossy(), "tags").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "---\nstatus: done\n---\n# Alpha\nSee [[Beta]].\n");
        // A key that is not there is an error, not a silent success.
        let err = rm_prop(&root, &state, &path.to_string_lossy(), "ghost").unwrap_err();
        assert_eq!(err.code, 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn task_flips_one_checkbox_in_place() {
        let dir = vault("taskflip");
        let root = absolute(&dir);
        let state = store(&root);
        let path = dir.join("Alpha.md");
        // Line 3 of the fixture's Alpha is "- [ ] task one".
        let out = flip_task(&root, &state, &path.to_string_lossy(), 3, true).unwrap();
        assert_eq!(out["status"], "saved");
        assert_eq!(fs::read_to_string(&path).unwrap(), "# Alpha\nSee [[Beta]].\n- [x] task one\n");
        // A line that is not a task fails.
        let err = flip_task(&root, &state, &path.to_string_lossy(), 1, true).unwrap_err();
        assert_eq!(err.code, 1);
        fs::remove_dir_all(&dir).ok();
    }
}
