// Zephyr backend — plain .md files on disk plus a cached vault index
// (wiki-links, tasks, stats). No database, no cloud, no async runtime.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

pub mod cli;

const IGNORED_DIRS: [&str; 4] = ["node_modules", ".git", ".obsidian", ".trash"];
const MAX_SEARCH_FILES: usize = 60;
const MAX_MATCHES_PER_FILE: usize = 6;
// Canvas documents are JSON beside the notes: bounded so a stray file cannot
// blow up the view or the memory footprint.
const MAX_CANVAS_NODES: usize = 300;
const MAX_CANVAS_EDGES: usize = 600;
const MAX_CANVAS_BYTES: usize = 512_000;
const MAX_CANVAS_TEXT: usize = 2000;
const MAX_CANVAS_LABEL: usize = 120;
const CANVAS_SHAPES: [&str; 4] = ["rounded", "square", "diamond", "ellipse"];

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

/// A `.canvas` document node. Field names match Obsidian's `.canvas` JSON
/// (`type`, `fromId`, `toId`) so their files load unchanged.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CanvasNode {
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
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub link: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CanvasEdge {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "fromId")]
    pub from_id: String,
    #[serde(rename = "toId")]
    pub to_id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CanvasDoc {
    #[serde(default)]
    pub nodes: Vec<CanvasNode>,
    #[serde(default)]
    pub edges: Vec<CanvasEdge>,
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

#[derive(Default)]
pub struct AppState {
    // Shared, not copied: a warm hit hands out the same index instead of deep-cloning
    // 1200 notes, their links and the backlink maps on every refresh.
    cache: Mutex<Option<Arc<VaultIndex>>>,
    dirty: Mutex<bool>,
    /// The folder picked in the native dialog, canonicalized. Only `open_vault`
    /// sets it, and every file command refuses paths outside it, so a script
    /// that got into the webview still cannot touch the rest of the disk.
    vault: Mutex<Option<PathBuf>>,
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
        out.push(TaskItem {
            file: file.to_string(),
            file_name: file_name.to_string(),
            line: i + 1,
            text: tail.trim().to_string(),
            done,
            indent,
        });
    }
    out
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

/// Resolve a note identifier (absolute path, vault-relative path, or bare
/// name, with or without `.md`) to the indexed file's absolute path.
fn resolve_note(index: &VaultIndex, root: &Path, ident: &str) -> Option<String> {
    let rel = ident.replace('\\', "/").trim_end_matches(".md").to_lowercase();
    let stem = ident.trim_end_matches(".md").to_lowercase();
    // Most specific first: a vault-relative path or full path beats a bare
    // name, so "Beta" means the root Beta.md even when Projects/Beta.md
    // happens to sort earlier.
    let files = &index.files;
    files
        .iter()
        .find(|f| relative_key(root, &f.path) == rel || f.path.to_lowercase() == ident.to_lowercase())
        .or_else(|| files.iter().find(|f| f.name.to_lowercase().trim_end_matches(".md") == stem))
        .map(|f| f.path.clone())
}

fn relative_key(root: &Path, path: &str) -> String {
    let stem = |s: String| s.replace('\\', "/").trim_end_matches(".md").to_lowercase();
    match Path::new(path).strip_prefix(root) {
        Ok(rel) => stem(rel.to_string_lossy().to_string()),
        Err(_) => stem(
            Path::new(path)
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_default(),
        ),
    }
}


fn build_index(root: &Path) -> VaultIndex {
    let started = Instant::now();
    let scan_started_ms = now_ms();
    let paths = collect_md_files(root);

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

    // Wiki-link resolution: vault-relative path first, then bare basename.
    let mut by_rel: HashMap<String, String> = HashMap::new();
    let mut by_name: HashMap<String, String> = HashMap::new();
    for (meta, _) in &scanned {
        by_rel
            .entry(relative_key(root, &meta.path))
            .or_insert_with(|| meta.path.clone());
        by_name
            .entry(meta.name.to_lowercase().trim_end_matches(".md").to_string())
            .or_insert_with(|| meta.path.clone());
    }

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
            let rel = link.replace('\\', "/").trim_end_matches(".md").to_lowercase();
            let target = by_rel
                .get(&rel)
                .or_else(|| by_name.get(link.to_lowercase().trim_end_matches(".md")));
            match target {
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

/// Cheap freshness probe: stat-only walk, no file contents read.
fn is_fresh(root: &Path, cached: &VaultIndex) -> bool {
    if cached.root != root.to_string_lossy() {
        return false;
    }
    let paths = collect_md_files(root);
    if paths.len() != cached.files.len() {
        return false;
    }
    // Stat-only, and split across threads like the index build: serially this
    // probe cost more than the rebuild it was supposed to skip.
    // Strictly before the scan began: a file stamped in the same millisecond
    // the scan started may have been written after it was read.
    let started = cached.scan_started_ms;
    let threads = paths.len().div_ceil(200).clamp(1, 8);
    let chunk = paths.len().div_ceil(threads).max(1);
    let mut handles = Vec::new();
    for group in paths.chunks(chunk) {
        let group = group.to_vec();
        handles.push(thread::spawn(move || {
            group.iter().all(|p| mtime_ms(p) < started)
        }));
    }
    handles.into_iter().all(|h| h.join().unwrap_or(false))
}

fn index_for(root: &Path, state: &AppState, force: bool) -> Result<Arc<VaultIndex>, String> {
    let cache = state.cache.lock().map_err(|e| e.to_string())?;
    let dirty = *state.dirty.lock().map_err(|e| e.to_string())?;
    if !force && !dirty && cache.as_ref().map(|c| is_fresh(root, c)).unwrap_or(false) {
        // Arc clone: bump the refcount, do not copy the vault.
        return Ok(cache.clone().expect("cached index"));
    }
    drop(cache);
    let index = Arc::new(build_index(root));
    *state.cache.lock().map_err(|e| e.to_string())? = Some(index.clone());
    *state.dirty.lock().map_err(|e| e.to_string())? = false;
    Ok(index)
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
    *state.dirty.lock().map_err(|e| e.to_string())? = true;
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

#[tauri::command]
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

#[tauri::command]
fn read_file(path: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    let path = vault_path(&state, &path)?;
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_file(path: String, content: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let path = vault_path(&state, &path)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, content).map_err(|e| e.to_string())?;
    *state.dirty.lock().map_err(|e| e.to_string())? = true;
    Ok(())
}

#[tauri::command]
fn delete_file(path: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let path = vault_path(&state, &path)?;
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    *state.dirty.lock().map_err(|e| e.to_string())? = true;
    Ok(())
}

#[tauri::command]
fn create_file(path: String, content: Option<String>, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let path = vault_path(&state, &path)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if path.exists() {
        return Err("File already exists".to_string());
    }
    fs::write(&path, content.unwrap_or_default()).map_err(|e| e.to_string())?;
    *state.dirty.lock().map_err(|e| e.to_string())? = true;
    Ok(())
}

#[tauri::command]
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

#[tauri::command]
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

#[tauri::command]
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
    rename_note_at(path, new_name, &state.dirty)
}

fn rename_note_at(path: String, new_name: String, dirty: &Mutex<bool>) -> Result<String, String> {
    let name = new_name.trim();
    if name.is_empty() {
        return Err("Empty name".to_string());
    }
    // A name carrying an extension is used as-is (so Board.canvas stays a
    // canvas); a bare name keeps the historical .md default.
    let name = if name.contains('.') {
        name.to_string()
    } else {
        format!("{name}.md")
    };
    if name.contains(['/', '\\']) {
        return Err("Name must not contain path separators".to_string());
    }
    if name.trim_matches('.').is_empty() {
        return Err("Name must not be only dots".to_string());
    }
    let old = PathBuf::from(&path);
    let parent = old
        .parent()
        .ok_or_else(|| "No parent directory".to_string())?;
    let target = parent.join(&name);
    if target == old {
        return Ok(path);
    }
    if target.exists() {
        return Err(format!("A note named {name} already exists"));
    }
    fs::rename(&old, &target).map_err(|e| e.to_string())?;
    *dirty.lock().map_err(|e| e.to_string())? = true;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
fn toggle_task(path: String, line: usize, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let path = vault_path(&state, &path)?;
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut lines: Vec<String> = content.lines().map(|l| l.to_string()).collect();
    let Some(target) = lines.get_mut(line.saturating_sub(1)) else {
        return Err("Line not found".to_string());
    };
    if !toggle_task_line(target) {
        return Err("Not a task line".to_string());
    }
    fs::write(&path, format!("{}\n", lines.join("\n"))).map_err(|e| e.to_string())?;
    *state.dirty.lock().map_err(|e| e.to_string())? = true;
    Ok(())
}

/// Flip a checkbox line. Returns false when the line has no task checkbox.
fn toggle_task_line(line: &mut String) -> bool {
    if line.contains("[ ]") {
        *line = line.replace("[ ]", "[x]");
        true
    } else if line.contains("[x]") || line.contains("[X]") {
        *line = line.replace("[x]", "[ ]").replace("[X]", "[ ]");
        true
    } else {
        false
    }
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

/// Validate and clamp a canvas document. Anything unusable is an error rather
/// than a silent fix, so a hand-edited file tells the user what is wrong.
fn normalize_canvas(doc: CanvasDoc) -> Result<CanvasDoc, String> {
    if doc.nodes.len() > MAX_CANVAS_NODES {
        return Err(format!("Canvas has {} nodes (max {MAX_CANVAS_NODES})", doc.nodes.len()));
    }
    if doc.edges.len() > MAX_CANVAS_EDGES {
        return Err(format!("Canvas has {} edges (max {MAX_CANVAS_EDGES})", doc.edges.len()));
    }

    let mut ids = std::collections::HashSet::new();
    let mut nodes = Vec::with_capacity(doc.nodes.len());
    for mut n in doc.nodes {
        let id = n.id.trim().to_string();
        if id.is_empty() {
            return Err("Canvas node without an id".to_string());
        }
        if !ids.insert(id.clone()) {
            return Err(format!("Duplicate canvas node id \"{id}\""));
        }
        if !n.x.is_finite() {
            n.x = 0.0;
        }
        if !n.y.is_finite() {
            n.y = 0.0;
        }
        n.x = n.x.clamp(-8000.0, 8000.0);
        n.y = n.y.clamp(-8000.0, 8000.0);
        n.width = if n.width.is_finite() { n.width.clamp(60.0, 1200.0) } else { 220.0 };
        n.height = if n.height.is_finite() { n.height.clamp(30.0, 900.0) } else { 60.0 };
        if n.text.chars().count() > MAX_CANVAS_TEXT {
            n.text = n.text.chars().take(MAX_CANVAS_TEXT).collect();
        }
        if n.kind != "shape" && n.kind != "link" {
            n.kind = "text".to_string();
        }
        if let Some(shape) = &n.shape {
            if !CANVAS_SHAPES.contains(&shape.as_str()) {
                n.shape = Some("rounded".to_string());
            }
        }
        if n.kind == "shape" && n.shape.is_none() {
            n.shape = Some("rounded".to_string());
        }
        if n.kind == "link" && n.link.as_ref().map(|l| l.trim().is_empty()).unwrap_or(true) {
            return Err(format!("Link node \"{id}\" has no target"));
        }
        nodes.push(n);
    }

    let mut edge_ids = std::collections::HashSet::new();
    let mut edges = Vec::with_capacity(doc.edges.len());
    for (i, mut e) in doc.edges.into_iter().enumerate() {
        if !ids.contains(e.from_id.as_str()) || !ids.contains(e.to_id.as_str()) {
            return Err(format!("Edge \"{}\" points at a node that is not on the canvas", e.id.trim()));
        }
        let id = if e.id.trim().is_empty() {
            format!("e{i}")
        } else {
            e.id.trim().to_string()
        };
        if !edge_ids.insert(id.clone()) {
            return Err(format!("Duplicate canvas edge id \"{id}\""));
        }
        e.id = id;
        if let Some(label) = &e.label {
            if label.chars().count() > MAX_CANVAS_LABEL {
                e.label = Some(label.chars().take(MAX_CANVAS_LABEL).collect());
            }
        }
        edges.push(e);
    }

    Ok(CanvasDoc { nodes, edges })
}

#[tauri::command]
fn read_canvas(path: String, state: tauri::State<'_, AppState>) -> Result<CanvasDoc, String> {
    vault_path(&state, &path)?;
    read_canvas_at(path)
}

fn read_canvas_at(path: String) -> Result<CanvasDoc, String> {
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    if content.len() > MAX_CANVAS_BYTES {
        return Err(format!("Canvas file is too large ({} bytes, max {MAX_CANVAS_BYTES})", content.len()));
    }
    let doc: CanvasDoc = serde_json::from_str(&content)
        .map_err(|e| format!("{} is not a canvas file: {e}", Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(path)))?;
    normalize_canvas(doc)
}

#[tauri::command]
fn write_canvas(path: String, doc: CanvasDoc, state: tauri::State<'_, AppState>) -> Result<(), String> {
    vault_path(&state, &path)?;
    write_canvas_doc(&path, doc, &state.dirty)
}

fn write_canvas_doc(path: &str, doc: CanvasDoc, dirty: &Mutex<bool>) -> Result<(), String> {
    let doc = normalize_canvas(doc)?;
    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())?;
    *dirty.lock().map_err(|e| e.to_string())? = true;
    Ok(())
}

#[tauri::command]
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
        .invoke_handler(tauri::generate_handler![
            open_vault,
            open_external,
            list_dir,
            read_file,
            write_file,
            delete_file,
            create_file,
            search_files,
            vault_index,
            get_backlinks,
            toggle_task,
            rename_note,
            read_canvas,
            write_canvas,
            list_canvas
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
    fn toggle_flips_both_directions_and_rejects_plain_lines() {
        let mut open = "- [ ] ship".to_string();
        assert!(toggle_task_line(&mut open));
        assert_eq!(open, "- [x] ship");
        assert!(toggle_task_line(&mut open));
        assert_eq!(open, "- [ ] ship");
        let mut upper = "- [X] done".to_string();
        assert!(toggle_task_line(&mut upper));
        assert_eq!(upper, "- [ ] done");
        let mut plain = "just prose".to_string();
        assert!(!toggle_task_line(&mut plain));
        assert_eq!(plain, "just prose");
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
        *state.dirty.lock().unwrap() = true;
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
        let dirty = Mutex::new(false);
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

    #[test]
    fn canvas_round_trip_clamps_geometry_and_keeps_links() {
        let root = temp_vault("canvas");
        let path = root.join("Board.canvas");
        fs::write(
            &path,
            r#"{"nodes":[{"id":"a","type":"shape","shape":"hexagon","x":1e9,"y":-1e9,"width":5000,"height":4,"text":"decide","color":"2"},{"id":"b","type":"link","x":10,"y":20,"width":160,"height":50,"link":"welcome.md"}],"edges":[{"id":"","fromId":"a","toId":"b","label":"go"}]}"#,
        )
        .unwrap();
        let doc = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
        assert_eq!(doc.nodes.len(), 2);
        assert_eq!(doc.nodes[0].x, 8000.0);
        assert_eq!(doc.nodes[0].y, -8000.0);
        assert_eq!(doc.nodes[0].width, 1200.0);
        assert_eq!(doc.nodes[0].height, 30.0);
        assert_eq!(doc.nodes[0].kind, "shape");
        assert_eq!(doc.nodes[0].shape.as_deref(), Some("rounded"));
        assert_eq!(doc.nodes[1].kind, "link");
        assert_eq!(doc.nodes[1].link.as_deref(), Some("welcome.md"));
        assert_eq!(doc.edges[0].id, "e0");
        assert_eq!(doc.edges[0].to_id, "b");

        let state = AppState::default();
        write_canvas_doc(path.to_string_lossy().as_ref(), doc.clone(), &state.dirty).unwrap();
        let again = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
        assert_eq!(again.nodes.len(), 2);
        assert_eq!(again.edges.len(), 1);
        assert_eq!(again.nodes[0].text, "decide");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn canvas_rejects_duplicate_ids_dangling_edges_and_huge_files() {
        let root = temp_vault("canvas-bad");
        let dup = root.join("dup.canvas");
        fs::write(&dup, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"a","x":1,"y":1}]}"#).unwrap();
        assert!(read_canvas_at(dup.to_string_lossy().to_string()).unwrap_err().contains("Duplicate canvas node id"));

        let dangling = root.join("bad.canvas");
        fs::write(&dangling, r#"{"nodes":[{"id":"a","x":0,"y":0}],"edges":[{"id":"e","fromId":"a","toId":"ghost"}]}"#).unwrap();
        assert!(read_canvas_at(dangling.to_string_lossy().to_string()).unwrap_err().contains("not on the canvas"));

        let linkless = root.join("linkless.canvas");
        fs::write(&linkless, r#"{"nodes":[{"id":"a","type":"link","x":0,"y":0,"link":"   "}]}"#).unwrap();
        assert!(read_canvas_at(linkless.to_string_lossy().to_string()).unwrap_err().contains("has no target"));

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
        let canvas = rename_note_at(root.join("Board.canvas").to_string_lossy().to_string(), "Plan.canvas".to_string(), &state.dirty).unwrap();
        assert_eq!(Path::new(&canvas).file_name().unwrap().to_string_lossy(), "Plan.canvas");
        let note = rename_note_at(root.join("Note.md").to_string_lossy().to_string(), "Renamed".to_string(), &state.dirty).unwrap();
        assert_eq!(Path::new(&note).file_name().unwrap().to_string_lossy(), "Renamed.md");
        fs::remove_dir_all(&root).ok();
    }
}
