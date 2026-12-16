//! Frontmatter fields for the database view: one row per note, cached per vault.

use crate::*;

// The table view: frontmatter keys as columns, bounded so one stray note cannot
// widen the grid forever.
pub(crate) const MAX_META_FIELDS: usize = 24;

pub(crate) const META_FIELD_CHARS: usize = 140;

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

/// The rows plus the index they were derived from, so a new index is the only
/// thing that invalidates them.
#[derive(Debug, Clone, Serialize)]
pub struct MetaCache {
    pub root: String,
    /// The very index the rows came from. Its timestamps are not enough: two scans
    /// can start in the same millisecond at the same generation.
    #[serde(skip)]
    pub index: std::sync::Weak<VaultIndex>,
    /// The index generation these rows came from, so the page can tell a table
    /// built from an older index from the current one.
    pub generation: u64,
    pub rows: Vec<MetadataRow>,
}

/// Top-level frontmatter keys folded into fields: a `- item` list or an
/// indented continuation belongs to the key above it, joined with ", ". Not a
/// YAML parser, and the same rule the preview's chips use; `tags:` is left out
/// because the view has a tag column of its own.
pub(crate) fn frontmatter_fields(frontmatter: &str) -> Vec<MetaField> {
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
pub(crate) fn folder_of(root: &Path, path: &str) -> String {
    let rel = Path::new(path)
        .strip_prefix(root)
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|_| Path::new(path).file_name().map(PathBuf::from).unwrap_or_default());
    rel.parent().map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default()
}

/// Read every note again to turn its frontmatter into table rows. Threaded like
/// the index build, and cached until the index itself is rebuilt.
pub(crate) fn build_metadata(root: &Path, index: &VaultIndex) -> Vec<MetadataRow> {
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
pub(crate) fn metadata_for(root: &Path, state: &AppState, force: bool) -> Result<Arc<MetaCache>, String> {
    let index = index_for(root, &state.store, force)?;
    let hit = state.meta.lock().map_err(|e| e.to_string())?.clone();
    if !force
        && hit
            .as_ref()
            .is_some_and(|m| m.root == index.root && std::sync::Weak::ptr_eq(&m.index, &Arc::downgrade(&index)))
    {
        return Ok(hit.expect("cached metadata"));
    }
    let cache = Arc::new(MetaCache {
        root: index.root.clone(),
        index: Arc::downgrade(&index),
        generation: index.generation,
        rows: build_metadata(root, &index),
    });
    *state.meta.lock().map_err(|e| e.to_string())? = Some(cache.clone());
    Ok(cache)
}

/// Keep only the rows in `folder`, and in its subfolders.
pub(crate) fn rows_in_folder(rows: &[MetadataRow], folder: &str) -> Vec<MetadataRow> {
    rows.iter().filter(|r| r.folder == folder || r.folder.starts_with(&format!("{folder}/"))).cloned().collect()
}
