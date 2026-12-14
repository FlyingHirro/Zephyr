//! Full-text search over the vault's notes. Moved out of the app crate unchanged.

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

pub fn search_in(root: &Path, query: &str) -> Result<Vec<SearchResult>, String> {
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
