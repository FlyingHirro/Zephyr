//! Full-text search over the vault's notes. A note matches when every word of
//! the query is somewhere in it; words in `"quotes"` must stand together. Case
//! and accents do not count: `reuniao` finds `Reunião`.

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

/// A letter without its accent, for the letters Unicode builds from a plain
/// Latin one and a mark. `ø` and `ß` are letters of their own and stay.
fn plain_letter(c: char) -> char {
    match c {
        'à'..='å' | 'ā' | 'ă' | 'ą' | 'ǎ' | 'ạ'..='ặ' => 'a',
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => 'c',
        'ď' => 'd',
        'è'..='ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' | 'ẹ'..='ệ' => 'e',
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => 'g',
        'ĥ' => 'h',
        'ì'..='ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ǐ' | 'ỉ' | 'ị' => 'i',
        'ĵ' => 'j',
        'ķ' => 'k',
        'ĺ' | 'ļ' | 'ľ' => 'l',
        'ñ' | 'ń' | 'ņ' | 'ň' => 'n',
        'ò'..='ö' | 'ō' | 'ŏ' | 'ő' | 'ơ' | 'ǒ' | 'ọ'..='ợ' => 'o',
        'ŕ' | 'ŗ' | 'ř' => 'r',
        'ś' | 'ŝ' | 'ş' | 'š' | 'ș' => 's',
        'ţ' | 'ť' | 'ț' => 't',
        'ù'..='ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' | 'ư' | 'ǔ' | 'ụ'..='ự' => 'u',
        'ŵ' => 'w',
        'ý' | 'ÿ' | 'ŷ' | 'ỳ'..='ỹ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        _ => c,
    }
}

/// Text as search compares it: lowercase, no accents (`foldText` in qol.js).
pub fn fold(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    text.chars()
        .flat_map(char::to_lowercase)
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .map(plain_letter)
        .collect()
}

/// The query's words, folded, each once; a quoted part is one word
/// (`searchTerms` in qol.js).
pub fn search_terms(query: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (i, part) in fold(query).split('"').enumerate() {
        let words = if i % 2 == 1 { vec![part.trim()] } else { part.split_whitespace().collect() };
        for word in words {
            if !word.is_empty() && !out.iter().any(|w| w == word) {
                out.push(word.to_string());
            }
        }
    }
    out
}

/// One note against the terms: its score and best lines, or None when a term is
/// nowhere in it. A line counts once per term, and more when the terms stand
/// together in it as typed; a term in the name counts 20.
fn search_note(name: &str, content: &str, terms: &[String]) -> Option<(usize, Vec<Match>)> {
    let folded_name = fold(name);
    let mut seen: Vec<bool> = terms.iter().map(|t| folded_name.contains(t.as_str())).collect();
    let mut score = 20 * seen.iter().filter(|s| **s).count();
    let phrase = terms.join(" ");
    let mut lines: Vec<(usize, usize, &str)> = Vec::new();
    for (i, line) in content.lines().enumerate() {
        let folded = fold(line);
        let mut worth = 0;
        for (term, seen) in terms.iter().zip(seen.iter_mut()) {
            if folded.contains(term.as_str()) {
                worth += 1;
                *seen = true;
            }
        }
        if worth > 1 && folded.contains(&phrase) {
            worth += terms.len();
        }
        if worth > 0 {
            score += worth;
            lines.push((worth, i + 1, line));
        }
    }
    if !seen.iter().all(|s| *s) {
        return None;
    }
    // Stable, so lines worth the same stay in the note's order.
    lines.sort_by_key(|(worth, ..)| std::cmp::Reverse(*worth));
    let matches = lines
        .into_iter()
        .take(MAX_MATCHES_PER_FILE)
        .map(|(_, line, text)| Match { line, text: text.trim().chars().take(160).collect() })
        .collect();
    Some((score, matches))
}

pub fn search_in(root: &Path, query: &str) -> Result<Vec<SearchResult>, String> {
    search_in_with_limit(root, query, MAX_SEARCH_FILES)
}

/// Search with an explicit result cap: the CLI's `--limit` raises or lowers it
/// (0.2.6 idea 6); the app keeps `MAX_SEARCH_FILES`.
pub fn search_in_with_limit(root: &Path, query: &str, limit: usize) -> Result<Vec<SearchResult>, String> {
    if !root.is_dir() {
        return Err(format!("Not a directory: {root:?}"));
    }
    let terms = search_terms(query);
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    let files = collect_md_files(root);
    let workers = thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
    let chunk = files.len().div_ceil(workers).max(1);

    let mut handles = Vec::new();
    for group in files.chunks(chunk) {
        let group = group.to_vec();
        let terms = terms.clone();
        handles.push(thread::spawn(move || {
            let mut hits = Vec::new();
            for path in &group {
                let Ok(content) = fs::read_to_string(path) else {
                    continue;
                };
                let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                if let Some((score, matches)) = search_note(&name, &content, &terms) {
                    hits.push(SearchResult { file: path.to_string_lossy().to_string(), name, score, matches });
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
    results.truncate(limit);
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_word_must_be_in_the_note_and_accents_do_not_count() {
        let terms = search_terms("reuniao plano");
        let hit = |name: &str, text: &str| search_note(name, text, &terms);
        let (score, lines) = hit("a.md", "O Plano\nReunião\nreunião, plano\nREUNIAO PLANO").unwrap();
        assert_eq!(lines.iter().map(|m| m.line).collect::<Vec<_>>(), [4, 3, 1, 2], "the best lines come first");
        assert_eq!(score, 8);
        assert!(hit("a.md", "only a plano here").is_none());
        // A word in the name counts for the note.
        assert_eq!(hit("Reunião.md", "o plano").unwrap().0, 21);
    }

    #[test]
    fn quotes_keep_words_together() {
        let terms = search_terms("\"graph view\"");
        assert!(search_note("a.md", "the Graph View", &terms).is_some());
        assert!(search_note("a.md", "view the graph", &terms).is_none());
    }
}
