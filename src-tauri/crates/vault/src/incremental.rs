//! Updating an index from the paths that changed (P4.1), instead of reading the
//! whole vault again. The result is the index a full build would produce, list
//! for list (the `an_incremental_update_equals_a_full_build` test holds it to that).
//!
//! Two speeds. A note whose text changed, where nothing was added or removed,
//! is patched in place: its links are diffed against the note's old links, and
//! only the backlink rows, edges, degrees and ghosts they touch change. A note
//! added, deleted or renamed changes the link table itself (a bare `[[Name]]` may
//! now mean another note), so the index is assembled again from the notes it
//! already holds, reading only the changed files. Anything that is not a note
//! path (a folder, a path outside the vault) is answered with None: scan again.

use crate::*;

/// How a changed path bears on the index.
enum Relevance {
    /// Not something the index lists (a canvas, a file in .trash, a temp file).
    Skip,
    /// A note path, normalised the way a scan spells it.
    Note(String),
    /// Something only a scan can account for: a folder, the root, a path outside.
    Rescan,
}

fn relevance(prev: &VaultIndex, root: &Path, path: &Path) -> Relevance {
    let Ok(rel) = path.strip_prefix(root) else { return Relevance::Rescan };
    let parts: Vec<&std::ffi::OsStr> = rel
        .components()
        .map(|c| match c {
            Component::Normal(part) => Some(part),
            _ => None,
        })
        .collect::<Option<_>>()
        .unwrap_or_default();
    let Some((last, folders)) = parts.split_last() else { return Relevance::Rescan };
    // The scan never enters an ignored folder at any depth.
    if parts.iter().any(|p| IGNORED_DIRS.contains(&p.to_string_lossy().as_ref())) {
        return Relevance::Skip;
    }
    // Nor follows a link to a folder.
    let mut dir = root.to_path_buf();
    for folder in folders {
        dir.push(folder);
        if dir.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
            return Relevance::Skip;
        }
    }
    let full = dir.join(last);
    if full.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Relevance::Rescan;
    }
    if full.extension().is_some_and(|x| x.eq_ignore_ascii_case("md")) {
        return Relevance::Note(full.to_string_lossy().to_string());
    }
    // A folder that is gone (deleted or renamed away) is not an .md path, but the
    // notes it held are indexed under it.
    let prefix = format!("{}{}", full.to_string_lossy(), std::path::MAIN_SEPARATOR);
    let at = prev.snapshot.partition_point(|s| *s.0 < *prefix);
    if prev.snapshot.get(at).is_some_and(|s| s.0.starts_with(&prefix)) {
        return Relevance::Rescan;
    }
    Relevance::Skip
}

/// Whether the disk holds a file spelt exactly like this. On a disk that ignores
/// case, `beta.md` opens `Beta.md`; the scan lists `Beta.md`, and so must we.
#[cfg(any(target_os = "macos", windows))]
fn spelt_exactly(path: &Path) -> bool {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else { return false };
    fs::read_dir(dir).map(|it| it.filter_map(|e| e.ok()).any(|e| e.file_name() == name)).unwrap_or(false)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn spelt_exactly(_path: &Path) -> bool {
    true
}

/// One changed note path as it is now.
struct Fresh {
    path: String,
    /// None: no regular file there now (deleted, renamed away, a symlink).
    stamp: Option<FileStamp>,
    /// None: gone, or not readable as text (the scan stamps it but lists no note).
    meta: Option<NoteMeta>,
}

fn read_now(path: String) -> Fresh {
    let p = Path::new(&path);
    let is_file = p.symlink_metadata().is_ok_and(|m| m.file_type().is_file()) && spelt_exactly(p);
    if !is_file {
        return Fresh { path, stamp: None, meta: None };
    }
    // Stamped before it is read, like the scan.
    let stamp = stamp_of(p);
    let meta = scan_note(p);
    Fresh { path, stamp: Some(stamp), meta }
}

/// `prev` with these paths read again, at `generation`. None when only a scan
/// can say what changed.
pub fn apply_changes(prev: &VaultIndex, root: &Path, paths: &[PathBuf], generation: u64) -> Option<VaultIndex> {
    let started = Instant::now();
    if prev.root != root.to_string_lossy() {
        return None;
    }
    let mut notes: Vec<String> = Vec::new();
    for path in paths {
        match relevance(prev, root, path) {
            Relevance::Skip => {}
            Relevance::Note(note) if notes.contains(&note) => {}
            Relevance::Note(note) => notes.push(note),
            Relevance::Rescan => return None,
        }
    }
    let read_from = now_ms();
    let fresh: Vec<Fresh> = notes.into_iter().map(read_now).collect();
    apply_fresh(prev, root, fresh, read_from, generation, started)
}

/// `prev` with the note at `path` read again (written or created).
pub fn upsert_file(prev: &VaultIndex, root: &Path, path: &Path, generation: u64) -> Option<VaultIndex> {
    apply_changes(prev, root, &[path.to_path_buf()], generation)
}

/// `prev` without the note at `path`, whatever the disk says.
pub fn remove_file(prev: &VaultIndex, root: &Path, path: &Path, generation: u64) -> Option<VaultIndex> {
    let started = Instant::now();
    if prev.root != root.to_string_lossy() {
        return None;
    }
    let note = match relevance(prev, root, path) {
        Relevance::Note(note) => note,
        Relevance::Skip => return Some(VaultIndex { generation, ..prev.clone() }),
        Relevance::Rescan => return None,
    };
    let gone = Fresh { path: note, stamp: None, meta: None };
    apply_fresh(prev, root, vec![gone], now_ms(), generation, started)
}

fn apply_fresh(
    prev: &VaultIndex,
    root: &Path,
    fresh: Vec<Fresh>,
    read_from: u64,
    generation: u64,
    started: Instant,
) -> Option<VaultIndex> {
    let mut snapshot = prev.snapshot.clone();
    let mut late_stamps = prev.late_stamps.clone();
    for f in &fresh {
        let at = snapshot.partition_point(|s| *s.0 < *f.path);
        let held = snapshot.get(at).is_some_and(|s| *s.0 == *f.path);
        match (&f.stamp, held) {
            (Some(stamp), true) => snapshot[at] = stamp.clone(),
            (Some(stamp), false) => snapshot.insert(at, stamp.clone()),
            (None, true) => {
                snapshot.remove(at);
            }
            (None, false) => {}
        }
        if f.stamp.is_some() {
            late_stamps.insert(f.path.clone(), read_from);
        } else {
            late_stamps.remove(&f.path);
        }
    }

    // A note that appeared or went away changes what links resolve to: assemble
    // again from the notes already held, plus the ones just read.
    let reshaped = fresh.iter().any(|f| prev.rank.contains_key(&f.path) != f.meta.is_some());
    if reshaped {
        let touched: std::collections::HashSet<&str> = fresh.iter().map(|f| f.path.as_str()).collect();
        let mut files: Vec<Arc<NoteMeta>> =
            prev.files.iter().filter(|m| !touched.contains(m.path.as_str())).cloned().collect();
        files.extend(fresh.into_iter().filter_map(|f| f.meta).map(Arc::new));
        let base = Base { snapshot, scan_started_ms: prev.scan_started_ms, late_stamps };
        return Some(assemble(root, files, base, generation, started));
    }

    let mut next = VaultIndex { snapshot, late_stamps, ..prev.clone() };
    for f in fresh {
        if let Some(meta) = f.meta {
            patch_note(&mut next, Arc::new(meta))?;
        }
    }
    next.generation = generation;
    next.generated_ms = now_ms();
    next.stats.rebuild_ms = started.elapsed().as_millis() as u64;
    Some(next)
}

/// Put a note's new text in place of its old one, when the set of notes is the
/// same: the link table still answers every link the same way, so only the
/// links this note gained or lost move anything. None if the index does not hold
/// what it should (then the caller scans).
fn patch_note(index: &mut VaultIndex, new: Arc<NoteMeta>) -> Option<()> {
    let rank = index.rank.clone();
    let table = index.links.clone();
    let pos = *rank.get(&new.path)?;
    let old = std::mem::replace(&mut index.files[pos], new.clone());
    let path = new.path.as_str();

    let start: usize = index.files[..pos].iter().map(|m| m.tasks.len()).sum();
    index.tasks.splice(start..start + old.tasks.len(), new.tasks.iter().cloned());

    let (old_targets, old_ghosts) = link_targets(&table, &old);
    let (new_targets, new_ghosts) = link_targets(&table, &new);
    let lost: Vec<&str> = old_targets.iter().filter(|t| new_targets.binary_search(t).is_err()).copied().collect();
    let gained: Vec<&str> = new_targets.iter().filter(|t| old_targets.binary_search(t).is_err()).copied().collect();

    for target in &lost {
        let list = index.backlinks.get_mut(*target)?;
        Arc::make_mut(list).retain(|s| s != path);
        if list.is_empty() {
            index.backlinks.remove(*target);
        }
    }
    for target in &gained {
        let list = Arc::make_mut(index.backlinks.entry(Arc::from(*target)).or_default());
        let at = list.partition_point(|s| rank.get(s).is_some_and(|&r| r < pos));
        list.insert(at, path.to_string());
    }

    for target in lost.iter().chain(&gained) {
        let other = index.files.get(*rank.get(*target)?)?.clone();
        let other_links_here = link_targets(&table, &other).0.binary_search(&path).is_ok();
        let links_now = new_targets.binary_search(target).is_ok();
        let (a, b) = if path < *target { (path, *target) } else { (*target, path) };
        let a_links_b = if a == path { links_now } else { other_links_here };
        let found = index.edges.binary_search_by(|e| edge_key(e).cmp(&(a, b)));
        match (links_now || other_links_here, found) {
            // The other note still links here: the edge stays, maybe turned round.
            (true, Ok(at)) => index.edges[at] = Arc::new(edge_of(a, b, a_links_b)),
            (true, Err(at)) => {
                index.edges.insert(at, Arc::new(edge_of(a, b, a_links_b)));
                bump_degree(index, pos, 1)?;
                bump_degree(index, *rank.get(*target)?, 1)?;
            }
            (false, Ok(at)) => {
                index.edges.remove(at);
                bump_degree(index, pos, -1)?;
                bump_degree(index, *rank.get(*target)?, -1)?;
            }
            (false, Err(_)) => return None,
        }
    }

    let notes = index.files.len();
    for ghost in old_ghosts.iter().filter(|g| new_ghosts.binary_search(g).is_err()) {
        let at = notes + index.nodes[notes..].binary_search_by(|n| n.name.as_str().cmp(ghost)).ok()?;
        let node = Arc::make_mut(&mut index.nodes[at]);
        node.degree -= 1;
        if node.degree == 0 {
            index.nodes.remove(at);
        }
    }
    for ghost in new_ghosts.iter().filter(|g| old_ghosts.binary_search(g).is_err()) {
        match index.nodes[notes..].binary_search_by(|n| n.name.as_str().cmp(ghost)) {
            Ok(at) => Arc::make_mut(&mut index.nodes[notes + at]).degree += 1,
            Err(at) => index.nodes.insert(notes + at, Arc::new(ghost_node(ghost, 1))),
        }
    }
    // The node keeps its degree; its name cannot change with the path unchanged.
    let degree = index.nodes[pos].degree;
    index.nodes[pos] = Arc::new(note_node(&new, degree));

    if old.tags != new.tags {
        let mut counts: HashMap<String, usize> = index.tags.drain(..).map(|t| (t.tag, t.count)).collect();
        for tag in &old.tags {
            *counts.get_mut(tag)? -= 1;
        }
        for tag in &new.tags {
            *counts.entry(tag.clone()).or_insert(0) += 1;
        }
        index.tags = sorted_tags(counts.into_iter());
    }

    let done = |m: &NoteMeta| m.tasks.iter().filter(|t| t.done).count();
    let stats = &mut index.stats;
    stats.words = stats.words + new.words - old.words;
    stats.bytes = stats.bytes + new.size - old.size;
    stats.done_tasks = stats.done_tasks + done(&new) - done(&old);
    stats.tasks = index.tasks.len();
    stats.edges = index.edges.len();
    stats.unresolved = index.nodes.len() - notes;
    stats.tags = index.tags.len();
    Some(())
}

fn bump_degree(index: &mut VaultIndex, pos: usize, by: isize) -> Option<()> {
    let node = Arc::make_mut(index.nodes.get_mut(pos)?);
    node.degree = node.degree.checked_add_signed(by)?;
    Some(())
}
