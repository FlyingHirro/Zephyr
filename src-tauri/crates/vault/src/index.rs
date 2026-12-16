//! The vault index: scanning notes, parsing links, tags and tasks, resolving
//! links, building the snapshot and deciding whether it is still fresh. Moved out
//! of lib.rs unchanged (P2.3).

use crate::*;

/// Stat-only, split across threads: serially this probe cost more than the
/// rebuild it was supposed to skip. Sorted by path, so two stamps compare whole.
pub fn stamp_files(paths: &[PathBuf]) -> Vec<FileStamp> {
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

pub fn is_ignored(dir: &Path) -> bool {
    dir
        .file_name()
        .map(|n| IGNORED_DIRS.contains(&n.to_string_lossy().as_ref()))
        .unwrap_or(false)
}

pub fn collect_md_files(root: &Path) -> Vec<PathBuf> {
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

/// `[[Note]]`, `[[Note|alias]]` and `[[Note#Heading]]` in a note's prose (see
/// [`prose_lines`]): never in code, never across a line break.
pub fn extract_links(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in prose_lines(content) {
        let text = line.text.as_ref();
        let mut cursor = 0usize;
        while let Some(pos) = text[cursor..].find("[[") {
            let start = cursor + pos + 2;
            let Some(end) = text[start..].find("]]") else { break };
            let raw = &text[start..start + end];
            let name = raw.split(['|', '#']).next().unwrap_or("").trim();
            if !name.is_empty() {
                out.push(name.to_string());
            }
            cursor = start + end + 2;
        }
    }
    out
}

/// ATX headings in a note's prose, as written (code spans in them included).
pub fn extract_headings(content: &str) -> Vec<String> {
    prose_lines(content)
        .filter_map(|line| {
            let trimmed = line.raw.trim_start();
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
pub fn split_frontmatter(content: &str) -> (Option<&str>, &str) {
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
pub fn normalize_tag(raw: &str) -> Option<String> {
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
pub fn frontmatter_tags(frontmatter: &str) -> Vec<String> {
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
/// inline code spans are skipped (see [`body_prose_lines`]).
pub fn inline_tags(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in body_prose_lines(body) {
        let mut prev: Option<char> = None;
        let chars: Vec<char> = line.text.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if c == '#' && prev.is_none_or(|p| p.is_whitespace() || p == '(') {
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
pub fn extract_tags(content: &str) -> Vec<String> {
    let (frontmatter, body) = split_frontmatter(content);
    let mut tags = frontmatter.map(frontmatter_tags).unwrap_or_default();
    tags.extend(inline_tags(body));
    tags.sort();
    tags.dedup();
    tags
}

/// Task lines in a note's prose. `line` is the 1-based line in the whole note.
pub fn extract_tasks(content: &str, file: &str, file_name: &str) -> Vec<TaskItem> {
    let mut out = Vec::new();
    for prose in prose_lines(content) {
        let line = prose.raw;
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
            line: prose.number,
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
pub fn extract_due(text: &str) -> Option<String> {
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

/// `2026-12-11` and nothing else: four digits, two, two, and a day that exists
/// on the calendar (no `2026-02-30`, no `2025-02-29`, no year zero).
pub fn valid_date(raw: &str) -> Option<String> {
    let parts: Vec<&str> = raw.split('-').collect();
    let shape = parts.len() == 3
        && parts[0].len() == 4
        && parts[1].len() == 2
        && parts[2].len() == 2
        && parts.iter().all(|p| p.chars().all(|c| c.is_ascii_digit()));
    if !shape {
        return None;
    }
    let num = |p: &str| p.parse::<u32>().ok();
    let (year, month, day) = (num(parts[0])?, num(parts[1])?, num(parts[2])?);
    (year >= 1 && (1..=days_in_month(year, month)).contains(&day)).then(|| raw.to_string())
}

/// Days in a month of the proleptic Gregorian calendar; 0 for a month that is not one.
pub fn days_in_month(year: u32, month: u32) -> u32 {
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    }
}

pub fn scan_note(path: &Path) -> Option<(NoteMeta, Vec<TaskItem>)> {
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
pub fn note_key(rel: &str) -> String {
    let s = rel.replace('\\', "/");
    let s = s.trim_start_matches('/');
    strip_md(s).to_lowercase()
}

/// One trailing `.md`, in any case.
pub fn strip_md(s: &str) -> &str {
    let n = s.len();
    if n >= 3 && s.is_char_boundary(n - 3) && s[n - 3..].eq_ignore_ascii_case(".md") {
        &s[..n - 3]
    } else {
        s
    }
}

/// What a link asks for, in the same shape as `note_key`.
pub fn link_key(ident: &str) -> String {
    let s = ident.trim().trim_end_matches('\\');
    let mut s = s.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    let s = s.trim_start_matches('/').trim();
    strip_md(s).to_lowercase()
}

pub fn rel_of(root: &Path, path: &str) -> String {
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

pub struct LinkEntry {
    pub path: String,
    pub key: String,
    pub depth: usize,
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
pub fn resolve_note(index: &VaultIndex, root: &Path, ident: &str) -> Option<String> {
    LinkTable::new(root, index.files.iter().map(|f| f.path.as_str())).resolve(ident).path
}

/// Every note a bare name or path could mean, for a caller that must not guess.
pub fn note_candidates(index: &VaultIndex, root: &Path, ident: &str) -> Vec<String> {
    LinkTable::new(root, index.files.iter().map(|f| f.path.as_str())).resolve(ident).candidates
}

pub fn build_index(root: &Path) -> VaultIndex {
    build_index_at(root, 0)
}

pub fn build_index_at(root: &Path, generation: u64) -> VaultIndex {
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
    // A graph edge is a relation between two notes, not a tally of mentions. One
    // note that says [[Beta]] three times is three links in the text but one line
    // in the graph, one spring in the layout and one neighbour in the degree: the
    // old per-mention count multiplied forces, which is what crushed the layout in
    // a large vault (see tests/fixtures/graph-edges.json).
    let mut seen_pairs: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    let mut seen_back: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    let mut seen_ghost: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();

    for (meta, _) in &scanned {
        for link in &meta.links {
            let target = table.resolve(link).path;
            match target.as_ref() {
                Some(target) => {
                    if target == &meta.path {
                        continue;
                    }
                    if seen_back.insert((target.clone(), meta.path.clone())) {
                        backlinks
                            .entry(target.clone())
                            .or_default()
                            .push(meta.path.clone());
                    }
                    let pair = if meta.path < *target {
                        (meta.path.clone(), target.clone())
                    } else {
                        (target.clone(), meta.path.clone())
                    };
                    if seen_pairs.insert(pair) {
                        edges.push(GraphEdge {
                            from: meta.path.clone(),
                            to: target.clone(),
                        });
                        *degree.entry(meta.path.clone()).or_insert(0) += 1;
                        *degree.entry(target.clone()).or_insert(0) += 1;
                    }
                }
                None => {
                    if seen_ghost.insert((link.clone(), meta.path.clone())) {
                        *unresolved.entry(link.clone()).or_insert(0) += 1;
                    }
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
    // Only the notes that exist get a neighbour count. A ghost's degree is how many
    // notes ask for it, which is what makes a much-requested ghost a bigger node.
    for node in nodes.iter_mut().filter(|node| node.resolved) {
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
pub fn is_fresh(root: &Path, cached: &VaultIndex) -> bool {
    if cached.root != root.to_string_lossy() {
        return false;
    }
    let now = stamp_files(&collect_md_files(root));
    now == cached.snapshot && now.iter().all(|(_, mtime, _)| *mtime < cached.scan_started_ms)
}

pub fn index_for(root: &Path, state: &Store, force: bool) -> Result<Arc<VaultIndex>, String> {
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
pub fn keep_newest(slot: &mut Option<Arc<VaultIndex>>, index: Arc<VaultIndex>) {
    let newer_held = slot
        .as_ref()
        .is_some_and(|held| held.root == index.root && held.generation > index.generation);
    if !newer_held {
        *slot = Some(index);
    }
}
