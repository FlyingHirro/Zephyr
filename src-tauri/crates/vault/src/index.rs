//! The vault index: scanning notes, parsing links, tags and tasks, resolving
//! links, building the snapshot and deciding whether it is still fresh. Moved out
//! of lib.rs (P2.3); a full build is a scan plus [`assemble`], and an update from
//! the change log is in incremental.rs (P4.1).

use crate::*;

/// Stat-only, split across threads: serially this probe cost more than the
/// rebuild it was supposed to skip. Sorted by path, so two stamps compare whole.
pub fn stamp_files(paths: &[PathBuf]) -> Vec<FileStamp> {
    let threads = paths.len().div_ceil(200).clamp(1, 8);
    let chunk = paths.len().div_ceil(threads).max(1);
    let mut handles = Vec::new();
    for group in paths.chunks(chunk) {
        let group = group.to_vec();
        handles.push(thread::spawn(move || group.iter().map(|p| stamp_of(p)).collect::<Vec<_>>()));
    }
    let mut out: Vec<FileStamp> = handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect();
    out.sort();
    out
}

/// One file's stamp: path, mtime in ms, length.
pub fn stamp_of(path: &Path) -> FileStamp {
    let len = path.metadata().map(|m| m.len()).unwrap_or(0);
    (Arc::from(path.to_string_lossy().as_ref()), mtime_ms(path), len)
}

pub fn is_ignored(dir: &Path) -> bool {
    dir.file_name().map(|n| IGNORED_DIRS.contains(&n.to_string_lossy().as_ref())).unwrap_or(false)
}

pub fn collect_md_files(root: &Path) -> Vec<PathBuf> {
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && is_ignored(e.path())))
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_type().is_file() && e.path().extension().map(|x| x.eq_ignore_ascii_case("md")).unwrap_or(false)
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
    let tag = raw.trim().trim_matches(|c| c == '"' || c == '\'').trim_start_matches('#').trim_matches('/');
    let valid = !tag.is_empty()
        && tag.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '/'))
        && !tag.chars().all(|c| c.is_ascii_digit() || c == '/');
    valid.then(|| tag.to_lowercase())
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
            // B128: a Markdown link address `](...)` is a heading anchor or
            // a URL, not a tag, so `[Setup](#setup)` must not yield `setup`.
            // Skip the whole address; balanced parentheses keep a URL with
            // parentheses inside it skipped too.
            if c == ']' && chars.get(i + 1) == Some(&'(') {
                let mut depth = 0usize;
                let mut j = i + 1;
                while j < chars.len() {
                    if chars[j] == '(' {
                        depth += 1;
                    } else if chars[j] == ')' {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    j += 1;
                }
                prev = Some(')');
                i = if j < chars.len() { j + 1 } else { chars.len() };
                continue;
            }
            if c == '#' && prev.is_none_or(|p| p.is_whitespace() || p == '(') {
                let tag: String =
                    chars[i + 1..].iter().take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '/')).collect();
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
        // B126: the index reports exactly the checkboxes the preview draws -
        // list items (bullet, ordered or quoted) with a box. A bare `[ ]`
        // line is prose to the preview, so it is not reported here either.
        let Some((_, end, done)) = listed_task_marker(line) else { continue };
        let tail = &line[end..];
        out.push(TaskItem {
            file: file.to_string(),
            file_name: file_name.to_string(),
            line: prose.number,
            text: tail.trim().to_string(),
            done,
            indent: line.len() - line.trim_start().len(),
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
    let leap = (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400);
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    }
}

/// Everything the index keeps of one note, from one read. A file that is not
/// readable text is still listed, with the reason (B130): None only when the
/// file has no name at all.
pub fn scan_note(path: &Path) -> Option<NoteMeta> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(_) => return Some(unreadable_note(path, "cannot be read")),
    };
    let content = match String::from_utf8(bytes) {
        Ok(c) => c,
        Err(_) => return Some(unreadable_note(path, "not UTF-8 text")),
    };
    let name = path.file_name()?.to_string_lossy().to_string();
    let path = path.to_string_lossy().to_string();
    let tasks = extract_tasks(&content, &path, &name).into_iter().map(Arc::new).collect();
    Some(NoteMeta {
        size: content.len(),
        mtime_ms: mtime_ms(Path::new(&path)),
        words: content.split_whitespace().count(),
        links: extract_links(&content),
        headings: extract_headings(&content),
        tags: extract_tags(&content),
        unreadable: None,
        frontmatter: split_frontmatter(&content).0.map(str::to_string),
        tasks,
        path,
        name,
    })
}

/// B130: the index entry of a file that is not readable text — the real size
/// and mtime, no content-derived fields, and the reason it cannot be indexed.
/// It stays in the tree, search and stats instead of vanishing while
/// "already exists" blocks a new note of the same name.
fn unreadable_note(path: &Path, reason: &str) -> NoteMeta {
    NoteMeta {
        size: fs::metadata(path).map(|m| m.len() as usize).unwrap_or(0),
        mtime_ms: mtime_ms(path),
        unreadable: Some(reason.to_string()),
        path: path.to_string_lossy().to_string(),
        name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        ..Default::default()
    }
}

/// A note's identity: its vault-relative path with `/` separators, the one
/// recognised extension dropped, case folded. A dot anywhere else belongs to the
/// title ("Release 1.2"). Same rule as `noteKey` in qol.js.
pub fn note_key(rel: &str) -> String {
    let s = rel.replace('\\', "/");
    let s = s.trim_start_matches('/');
    strip_unsafe(strip_md(s)).to_lowercase()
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
    strip_unsafe(strip_md(s)).to_lowercase()
}

/// B131: the characters joinVault strips when a link creates a note (the
/// Windows-illegal ones), stripped on both sides of the key so a link
/// resolves to the note its own click would have made.
fn strip_unsafe(s: &str) -> String {
    s.replace([':', '*', '?', '"', '<', '>', '|'], "")
}

pub fn rel_of(root: &Path, path: &str) -> String {
    match Path::new(path).strip_prefix(root) {
        Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
        Err(_) => Path::new(path).file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default(),
    }
}

/// Where a link goes. `candidates` holds more than one path when a bare name is
/// ambiguous: the page offers a picker, the index and the CLI take the first.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolution {
    pub path: Option<String>,
    pub candidates: Vec<String>,
}

#[derive(Default)]
pub struct LinkEntry {
    pub path: String,
    pub key: String,
    pub depth: usize,
}

/// The vault's notes, keyed for link lookups. Built once per index; every caller
/// (graph edges, backlinks, `get_backlinks`, the CLI) resolves through it, and
/// tests/fixtures/link-resolution.json pins its answers to the page's and the
/// harness's.
#[derive(Default)]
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

    /// The entries a link could mean, in candidate order; only the first when
    /// `first_only`, which is all the index needs.
    fn hits(&self, ident: &str, first_only: bool) -> Vec<usize> {
        let raw = ident.trim();
        // Only a path can be a note's whole path.
        if raw.contains(['/', '\\']) {
            if let Some(&i) = self.by_path.get(&raw.to_lowercase()) {
                return vec![i];
            }
        }
        let key = link_key(raw);
        if key.is_empty() {
            return Vec::new();
        }
        if let Some(&i) = self.by_key.get(&key) {
            return vec![i];
        }
        // A bare name matches any note with that name; a partial path matches the
        // end of a note path at a folder boundary.
        let take = if first_only { 1 } else { usize::MAX };
        if !key.contains('/') {
            return self.by_stem.get(&key).map(|all| all.iter().take(take).copied().collect()).unwrap_or_default();
        }
        // Only a note with the same last name can end with this path, so look
        // among those: the same answer, in the same order, as walking every note.
        let tail = format!("/{key}");
        let stem = key.rsplit('/').next().unwrap_or("");
        let same_name = self.by_stem.get(stem).map(Vec::as_slice).unwrap_or(&[]);
        same_name.iter().copied().filter(|&i| self.entries[i].key.ends_with(&tail)).take(take).collect()
    }

    pub fn resolve(&self, ident: &str) -> Resolution {
        self.answer(&self.hits(ident, false))
    }

    /// Where a link goes, without the candidate list: `resolve(ident).path`.
    pub fn target(&self, ident: &str) -> Option<&str> {
        self.hits(ident, true).first().map(|&i| self.entries[i].path.as_str())
    }
}

/// A note's links as the index counts them: the notes they reach (each once,
/// never the note itself) and the names that reach none (each once), sorted.
pub fn link_targets<'a>(table: &'a LinkTable, meta: &'a NoteMeta) -> (Vec<&'a str>, Vec<&'a str>) {
    let mut targets = Vec::new();
    let mut ghosts = Vec::new();
    for link in &meta.links {
        match table.target(link) {
            Some(target) if target == meta.path => {}
            Some(target) => targets.push(target),
            None => ghosts.push(link.as_str()),
        }
    }
    targets.sort_unstable();
    targets.dedup();
    ghosts.sort_unstable();
    ghosts.dedup();
    (targets, ghosts)
}

/// The graph edge between two linked notes, `a < b`: from the one that links,
/// `a` when both do.
pub fn edge_of(a: &str, b: &str, a_links_b: bool) -> GraphEdge {
    if a_links_b {
        GraphEdge { from: a.to_string(), to: b.to_string() }
    } else {
        GraphEdge { from: b.to_string(), to: a.to_string() }
    }
}

/// An edge's place in `edges`: its two paths, lesser first.
pub fn edge_key(edge: &GraphEdge) -> (&str, &str) {
    if edge.from <= edge.to {
        (&edge.from, &edge.to)
    } else {
        (&edge.to, &edge.from)
    }
}

/// Resolve a note identifier (absolute path, vault-relative path, or bare name,
/// with or without `.md`) to the indexed file's absolute path.
pub fn resolve_note(index: &VaultIndex, _root: &Path, ident: &str) -> Option<String> {
    index.links.target(ident).map(str::to_string)
}

/// Every note a bare name or path could mean, for a caller that must not guess.
pub fn note_candidates(index: &VaultIndex, _root: &Path, ident: &str) -> Vec<String> {
    index.links.resolve(ident).candidates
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

    let workers = thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
    let chunk = paths.len().div_ceil(workers).max(1);

    let mut handles = Vec::new();
    for group in paths.chunks(chunk) {
        let group = group.to_vec();
        handles.push(thread::spawn(move || {
            group.iter().filter_map(|p| scan_note(p.as_path())).map(Arc::new).collect::<Vec<_>>()
        }));
    }
    let mut scanned = Vec::new();
    for handle in handles {
        if let Ok(part) = handle.join() {
            scanned.extend(part);
        }
    }
    let base = Base { snapshot, scan_started_ms, late_stamps: HashMap::new() };
    assemble(root, scanned, base, generation, started)
}

/// What an index knows about the disk apart from the notes' contents: the probe's
/// stamps and when each was taken.
pub struct Base {
    pub snapshot: Vec<FileStamp>,
    pub scan_started_ms: u64,
    pub late_stamps: HashMap<String, u64>,
}

/// The index of these notes. Every list comes out in one canonical order, which
/// depends only on the notes and never on the order they were read in, so an
/// index updated in place (incremental.rs) can be checked against a fresh build.
pub fn assemble(
    root: &Path,
    mut files: Vec<Arc<NoteMeta>>,
    base: Base,
    generation: u64,
    started: Instant,
) -> VaultIndex {
    files.sort_by_cached_key(|m| (m.name.to_lowercase(), m.path.clone()));
    // Wiki-link resolution goes through the same table as the page and the CLI.
    let table = LinkTable::new(root, files.iter().map(|m| m.path.as_str()));
    let rank: HashMap<String, usize> = files.iter().enumerate().map(|(i, m)| (m.path.clone(), i)).collect();

    // A graph edge is a relation between two notes, not a tally of mentions. One
    // note that says [[Beta]] three times is three links in the text but one line
    // in the graph, one spring in the layout and one neighbour in the degree: the
    // old per-mention count multiplied forces, which is what crushed the layout in
    // a large vault (see tests/fixtures/graph-edges.json).
    //
    // Notes are numbered by their place in `files` here, and each distinct link
    // text is resolved once: a vault says [[Index]] thousands of times.
    let mut resolved: HashMap<&str, Option<usize>> = HashMap::new();
    // Each note's place in path order: edges are listed by their paths, and two
    // numbers compare faster than two long paths.
    let mut path_order: Vec<usize> = (0..files.len()).collect();
    path_order.sort_unstable_by(|&a, &b| files[a].path.cmp(&files[b].path));
    let mut by_path = vec![0usize; files.len()];
    for (place, &i) in path_order.iter().enumerate() {
        by_path[i] = place;
    }
    // (lesser path's place, greater path's place, whether the lesser one links)
    let mut links: Vec<(usize, usize, bool)> = Vec::new();
    let mut sources: Vec<Vec<usize>> = vec![Vec::new(); files.len()];
    // A ghost counts the notes that ask for it, not the mentions.
    let mut unresolved: HashMap<&str, usize> = HashMap::new();
    let mut targets: Vec<usize> = Vec::new();
    let mut ghosts: Vec<&str> = Vec::new();
    for (from, meta) in files.iter().enumerate() {
        targets.clear();
        ghosts.clear();
        for link in &meta.links {
            let hit = *resolved
                .entry(link.as_str())
                .or_insert_with(|| table.target(link).and_then(|path| rank.get(path).copied()));
            match hit {
                Some(to) if to == from => {}
                Some(to) => targets.push(to),
                None => ghosts.push(link.as_str()),
            }
        }
        targets.sort_unstable();
        targets.dedup();
        ghosts.sort_unstable();
        ghosts.dedup();
        for &to in &targets {
            sources[to].push(from);
            let (f, t) = (by_path[from], by_path[to]);
            links.push(if f < t { (f, t, true) } else { (t, f, false) });
        }
        for &ghost in &ghosts {
            *unresolved.entry(ghost).or_insert(0) += 1;
        }
    }
    // One edge per pair, however many ways round it is linked.
    links.sort_unstable();
    let mut pairs: Vec<(usize, usize, bool)> = Vec::with_capacity(links.len());
    for (a, b, fwd) in links {
        match pairs.last_mut() {
            Some(last) if (last.0, last.1) == (a, b) => last.2 |= fwd,
            _ => pairs.push((a, b, fwd)),
        }
    }
    let mut degree = vec![0usize; files.len()];
    let edges: Vec<Arc<GraphEdge>> = pairs
        .into_iter()
        .map(|(a, b, fwd)| {
            let (a, b) = (path_order[a], path_order[b]);
            degree[a] += 1;
            degree[b] += 1;
            Arc::new(edge_of(&files[a].path, &files[b].path, fwd))
        })
        .collect();
    let backlinks: HashMap<Arc<str>, Arc<Vec<String>>> = sources
        .into_iter()
        .enumerate()
        .filter(|(_, from)| !from.is_empty())
        .map(|(to, from)| {
            let list = from.into_iter().map(|i| files[i].path.clone()).collect();
            (Arc::from(files[to].path.as_str()), Arc::new(list))
        })
        .collect();

    // Only the notes that exist get a neighbour count. A ghost's degree is how many
    // notes ask for it, which is what makes a much-requested ghost a bigger node.
    let mut nodes: Vec<Arc<GraphNode>> =
        files.iter().zip(&degree).map(|(m, &degree)| Arc::new(note_node(m, degree))).collect();
    let mut ghosts: Vec<(&str, usize)> = unresolved.into_iter().collect();
    ghosts.sort_unstable();
    let unresolved_count = ghosts.len();
    nodes.extend(ghosts.into_iter().map(|(name, count)| Arc::new(ghost_node(name, count))));

    let tasks: Vec<Arc<TaskItem>> = files.iter().flat_map(|m| m.tasks.iter().cloned()).collect();
    let mut tag_counts: HashMap<&str, usize> = HashMap::new();
    for meta in &files {
        for tag in &meta.tags {
            *tag_counts.entry(tag.as_str()).or_insert(0) += 1;
        }
    }
    let tags = sorted_tags(tag_counts.into_iter().map(|(tag, count)| (tag.to_string(), count)));
    let stats = VaultStats {
        tags: tags.len(),
        notes: files.len(),
        words: files.iter().map(|m| m.words).sum(),
        bytes: files.iter().map(|m| m.size).sum(),
        edges: edges.len(),
        unresolved: unresolved_count,
        tasks: tasks.len(),
        done_tasks: tasks.iter().filter(|t| t.done).count(),
        rebuild_ms: started.elapsed().as_millis() as u64,
    };
    VaultIndex {
        root: root.to_string_lossy().to_string(),
        generated_ms: now_ms(),
        scan_started_ms: base.scan_started_ms,
        generation,
        snapshot: base.snapshot,
        late_stamps: base.late_stamps,
        links: Arc::new(table),
        rank: Arc::new(rank),
        files,
        nodes,
        edges,
        backlinks,
        tasks,
        stats,
        tags,
    }
}

pub fn note_node(meta: &NoteMeta, degree: usize) -> GraphNode {
    GraphNode { id: meta.path.clone(), name: meta.name.trim_end_matches(".md").to_string(), degree, resolved: true }
}

pub fn ghost_node(name: &str, count: usize) -> GraphNode {
    GraphNode { id: format!("u:{name}"), name: name.to_string(), degree: count, resolved: false }
}

/// Tag counts, busiest first, then by tag.
pub fn sorted_tags(counts: impl Iterator<Item = (String, usize)>) -> Vec<TagCount> {
    let mut tags: Vec<TagCount> = counts.filter(|(_, c)| *c > 0).map(|(tag, count)| TagCount { tag, count }).collect();
    tags.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
    tags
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
    now == cached.snapshot
        && now
            .iter()
            .all(|(path, mtime, _)| *mtime < *cached.late_stamps.get(&**path).unwrap_or(&cached.scan_started_ms))
}

pub fn index_for(root: &Path, state: &Store, force: bool) -> Result<Arc<VaultIndex>, String> {
    let hit = state.cache.lock().map_err(|e| e.to_string())?.clone();
    if let Some(hit) = hit.filter(|hit| !force && hit.root == root.to_string_lossy()) {
        match state.changes.since(hit.generation) {
            // Arc clone: bump the refcount, do not copy the vault.
            Since::Same if is_fresh(root, &hit) => return Ok(hit),
            Since::Same | Since::Unknown(_) => {}
            Since::Paths(generation, paths) => {
                if let Some(next) = apply_changes(&hit, root, &paths, generation) {
                    // With a watcher on this folder the log holds every change, and
                    // the update is exact. Without one, something outside Zephyr may
                    // have changed too, so the stat walk still has to agree.
                    let watched = state
                        .watched
                        .lock()
                        .map_err(|e| e.to_string())?
                        .as_ref()
                        .is_some_and(|(folder, since)| folder.as_path() == root && hit.scan_started_ms > *since);
                    if watched || is_fresh(root, &next) {
                        // B134 stage 3: record what the patch changed, so the
                        // next vault_index_delta can carry the changes instead
                        // of the vault. The transition is recorded only when
                        // this index is the one the cache now holds: a race it
                        // resolved the other way leaves no chain, and a page
                        // without a chain gets the full index - always correct.
                        let next = Arc::new(next);
                        let delta = crate::delta::diff(&hit, &next);
                        store_index(state, next.clone())?;
                        let held = state.cache.lock().map_err(|e| e.to_string())?.clone();
                        if held.as_ref().is_some_and(|held| Arc::ptr_eq(held, &next)) {
                            if let Ok(mut log) = state.delta_log.lock() {
                                log.push(delta);
                                if log.len() > crate::delta::LOG_MAX {
                                    let drain = log.len() - crate::delta::LOG_MAX;
                                    log.drain(..drain);
                                }
                            }
                        }
                        return Ok(next);
                    }
                }
            }
        }
    }
    // Read before the scan: a change that arrives while the scan runs moves the
    // counter past this value, so the index it produces is already stale and the
    // next request builds again. Nothing is ever "cleared".
    let generation = state.changes.current();
    store_index(state, Arc::new(build_index_at(root, generation)))
}

/// Cache a new index (unless a newer one got there first) and drop the change
/// log entries it has taken in. The caller keeps the Arc: B134 stage 3 records
/// a transition only when this very index is the one the cache now holds.
fn store_index(state: &Store, index: Arc<VaultIndex>) -> Result<Arc<VaultIndex>, String> {
    let mut slot = state.cache.lock().map_err(|e| e.to_string())?;
    keep_newest(&mut slot, index.clone());
    if let Some(held) = slot.as_ref() {
        state.changes.prune(held.generation);
    }
    Ok(index)
}

/// Two builds may race: an older one finishing last must not replace a newer one.
pub fn keep_newest(slot: &mut Option<Arc<VaultIndex>>, index: Arc<VaultIndex>) {
    let newer_held = slot.as_ref().is_some_and(|held| held.root == index.root && held.generation > index.generation);
    if !newer_held {
        *slot = Some(index);
    }
}
