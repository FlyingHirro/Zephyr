//! Task lines and line splicing: finding a `- [ ]` marker, ticking it, setting a
//! due date, and replacing one line without touching the rest of the file (its
//! line endings and final newline included). tests/fixtures/text-rules.json
//! holds the cases the harness and the page must agree on. Moved unchanged.

use crate::*;

/// The checkbox of a task line as a byte range, plus whether it is ticked. Only a
/// marker at the start of the line counts, so a literal `[ ]` inside the task's own
/// text is never touched.
pub fn task_marker(line: &str) -> Option<(usize, usize, bool)> {
    let indent = line.len() - line.trim_start().len();
    let body = &line[indent..];
    let marker_start = match body.chars().next() {
        Some('-' | '*' | '+') => {
            let after = &body[1..];
            if !after.trim_start().starts_with('[') {
                return None;
            }
            indent + 1 + (after.len() - after.trim_start().len())
        }
        Some(_) if body.starts_with('[') => indent,
        _ => return None,
    };
    let rest = &line[marker_start..];
    let done = if rest.starts_with("[ ]") {
        false
    } else if rest.starts_with("[x]") || rest.starts_with("[X]") {
        true
    } else {
        return None;
    };
    Some((marker_start, marker_start + "[ ]".len(), done))
}

/// Tick or untick a task, leaving the rest of the line byte-for-byte intact.
pub fn set_task_state(line: &str, done: bool) -> Option<String> {
    let (start, end, current) = task_marker(line)?;
    if current == done {
        return Some(line.to_string());
    }
    Some(format!("{}{}{}", &line[..start], if done { "[x]" } else { "[ ]" }, &line[end..]))
}

/// The task's text exactly as the index reports it (a `📅` token included), so the
/// page can hand back what it believed the line said.
pub fn task_text(line: &str) -> Option<String> {
    let (_start, end, _done) = task_marker(line)?;
    Some(line[end..].trim().to_string())
}

/// The `📅` token: replaced where it sits, appended when there is none, or dropped.
/// Everything else on the line stays exactly as it was, including trailing spaces.
pub fn set_due_token(line: &str, due: Option<&str>) -> String {
    let chars: Vec<char> = line.chars().collect();
    let Some(at) = chars.iter().position(|c| *c == '📅') else {
        return match due {
            // The date goes after the text, so the text's trailing spaces move.
            Some(date) => format!("{} 📅 {date}", line.trim_end()),
            None => line.to_string(),
        };
    };
    let mut i = at + 1;
    while i < chars.len() && chars[i].is_whitespace() {
        i += 1;
    }
    let mut j = i;
    while j < chars.len() && !chars[j].is_whitespace() {
        j += 1;
    }
    match due {
        Some(date) => {
            let mut out: String = chars[..i].iter().collect();
            out.push_str(date);
            out.extend(chars[j..].iter());
            out
        }
        None => {
            // The marker and its token go, along with the space that separated them
            // from the text. The text's own trailing whitespace stays put.
            let head: String = chars[..at].iter().collect();
            let mut out = head.trim_end().to_string();
            out.extend(chars[j..].iter());
            out
        }
    }
}

/// One 1-based line without its terminator, or None past the end of the file.
pub fn line_body(content: &str, line: usize) -> Option<String> {
    content
        .split_inclusive('\n')
        .enumerate()
        .find(|(i, _)| i + 1 == line)
        .map(|(_, raw)| raw.trim_end_matches('\n').trim_end_matches('\r').to_string())
}

/// Replace one 1-based line, keeping every other byte: line endings, CRLF,
/// indentation and a missing final newline all survive.
pub fn splice_line(content: &str, line: usize, new_body: &str) -> Option<String> {
    let mut start = 0usize;
    for (i, raw) in content.split_inclusive('\n').enumerate() {
        if i + 1 == line {
            // The replacement goes where the line's body was; the terminator and
            // everything after it come straight from the original bytes.
            let end = start + raw.trim_end_matches('\n').trim_end_matches('\r').len();
            return Some(format!("{}{}{}", &content[..start], new_body, &content[end..]));
        }
        start += raw.len();
    }
    None
}

/// The one task operation: the marker, the due date, or both, against a version the
/// caller read and a task text the caller saw. A line number alone is never trusted.
// Each argument is one fact the edit is checked against; a struct would only rename them.
#[allow(clippy::too_many_arguments)]
pub fn apply_task_edit_at(
    state: &Store,
    vault: &Path,
    path: &Path,
    line: usize,
    expected_text: Option<&str>,
    expected_revision: Option<&str>,
    done: Option<bool>,
    due: Option<&str>,
) -> Result<TaskEditOutcome, String> {
    let answer = |status: &str, revision: String, line_text: Option<String>, message: String| TaskEditOutcome {
        status: status.to_string(),
        revision,
        line,
        line_text,
        message: Some(message),
    };
    let content = match fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(answer("missing", String::new(), None, format!("there is no file at {}", path.display())));
        }
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let disk_rev = revision_of(content.as_bytes());
    if expected_revision.is_some() && expected_revision != Some(disk_rev.as_str()) {
        return Ok(answer(
            "conflict",
            disk_rev,
            line_body(&content, line),
            "the file changed since Zephyr read it; nothing was written".to_string(),
        ));
    }
    let Some(old) = line_body(&content, line) else {
        return Ok(answer("stale", disk_rev, None, format!("line {line} is past the end of the file")));
    };
    if task_marker(&old).is_none() {
        return Ok(answer("stale", disk_rev, Some(old.clone()), format!("line {line} is not a task: {}", old.trim())));
    }
    if let Some(want) = expected_text {
        if task_text(&old).as_deref() != Some(want) {
            return Ok(answer("stale", disk_rev, Some(old.clone()), format!("line {line} now reads {:?}", old.trim())));
        }
    }
    let mut updated = old.clone();
    if let Some(want_done) = done {
        updated = set_task_state(&updated, want_done).ok_or_else(|| "Not a task line".to_string())?;
    }
    if let Some(token) = due {
        updated = set_due_token(&updated, if token.is_empty() { None } else { Some(token) });
    }
    if updated == old {
        return Ok(TaskEditOutcome {
            status: "unchanged".to_string(),
            revision: disk_rev,
            line,
            line_text: Some(old),
            message: None,
        });
    }
    let next = splice_line(&content, line, &updated).ok_or_else(|| "Line not found".to_string())?;
    let wrote = save_locked(vault, state, path, &next, Some(disk_rev.as_str()))?;
    Ok(TaskEditOutcome {
        status: wrote.status,
        revision: wrote.revision,
        line,
        line_text: Some(updated),
        message: wrote.message,
    })
}
