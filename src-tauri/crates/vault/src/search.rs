//! Full-text search over the vault's notes. Moved out of the app crate.

use crate::*;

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

/// The shown list is capped at MAX_SEARCH_FILES; `total` counts every file
/// that matched, so the page can say "60 of 137 notes" instead of stopping
/// silently (B132).
#[derive(Serialize, Clone)]
pub struct SearchOutcome {
    pub results: Vec<SearchResult>,
    pub total: usize,
}

/// B132: case and the common Latin accents fold, so "CAFE" finds "café".
fn fold(s: &str) -> String {
    s.chars()
        .flat_map(|c| c.to_lowercase())
        .map(|c| match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
            'ç' => 'c',
            'è' | 'é' | 'ê' | 'ë' => 'e',
            'ì' | 'í' | 'î' | 'ï' => 'i',
            'ñ' => 'n',
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' => 'o',
            'ù' | 'ú' | 'û' | 'ü' => 'u',
            'ý' | 'ÿ' => 'y',
            other => other,
        })
        .collect()
}

pub fn search_in(root: &Path, query: &str) -> Result<SearchOutcome, String> {
    if !root.is_dir() {
        return Err(format!("Not a directory: {root:?}"));
    }
    // B132: every word must appear somewhere in the note, in any order; the
    // old code looked for the whole query as one lowercased substring.
    let words: Vec<String> = query.split_whitespace().map(fold).filter(|w| !w.is_empty()).collect();
    if words.is_empty() {
        return Ok(SearchOutcome { results: Vec::new(), total: 0 });
    }
    let files = collect_md_files(root);
    let workers = thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
    let chunk = files.len().div_ceil(workers).max(1);

    let mut handles = Vec::new();
    for group in files.chunks(chunk) {
        let group = group.to_vec();
        let words = words.clone();
        handles.push(thread::spawn(move || {
            let mut hits = Vec::new();
            for path in &group {
                let Ok(content) = fs::read_to_string(path) else {
                    continue;
                };
                let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                let folded_name = fold(&name);
                // B132: titles come first - how many query words the name holds.
                let title_hits = words.iter().filter(|w| folded_name.contains(w.as_str())).count();
                let mut seen = vec![false; words.len()];
                let mut matches = Vec::new();
                let mut score = 0usize;
                for (i, line) in content.lines().enumerate() {
                    let folded = fold(line);
                    let mut line_hit = false;
                    for (k, word) in words.iter().enumerate() {
                        if folded.contains(word) {
                            seen[k] = true;
                            line_hit = true;
                        }
                    }
                    if line_hit {
                        score += 1;
                        if matches.len() < MAX_MATCHES_PER_FILE {
                            matches.push(Match { line: i + 1, text: line.trim().chars().take(160).collect() });
                        }
                    }
                }
                // The note matches when every word appears somewhere in it.
                if !seen.iter().all(|s| *s) {
                    continue;
                }
                score += 20 * title_hits;
                hits.push((
                    title_hits,
                    SearchResult { file: path.to_string_lossy().to_string(), name, score, matches },
                ));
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
    let total = results.len();
    results.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.score.cmp(&a.1.score)).then(a.1.name.cmp(&b.1.name)));
    let shown = results.into_iter().take(MAX_SEARCH_FILES).map(|(_, r)| r).collect();
    Ok(SearchOutcome { results: shown, total })
}
