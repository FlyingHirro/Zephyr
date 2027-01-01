//! Which parts of a note are prose. Headings, tasks, links and tags are read from
//! prose only: a `# comment` in a fenced Python block is not a heading, a
//! `` `[[Example]]` `` is not a link, and the YAML frontmatter at the top of a note
//! is neither. Every extractor in `index` walks the note through [`prose_lines`],
//! so they cannot disagree about where code starts and ends.
//!
//! The rules follow CommonMark where it matters for a line scanner:
//! * A fence is a line of three or more backticks or tildes (a backtick fence's
//!   info string holds no backtick). It closes on a line of the same character,
//!   at least as long, with nothing but whitespace after it. An unclosed fence
//!   runs to the end of the note. Indentation is not limited to three spaces, so
//!   a fence inside a list item counts too.
//! * A code span opens with a run of N backticks and closes at the next run of
//!   exactly N; a run with no partner on the same line is literal text.

use std::borrow::Cow;

use crate::index::split_frontmatter;

/// What a code span is replaced with in [`ProseLine::text`]: one byte per byte,
/// so offsets into the line stay valid, and a character that is neither
/// whitespace nor part of any syntax, so `` `x`#tag `` stays glued (not a tag).
pub const CODE_MASK: char = '\u{1a}';

/// One line of prose in a note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProseLine<'a> {
    /// 1-based, counted like `str::lines()` over the whole note (frontmatter and
    /// code included), so it matches the line numbers task edits use.
    pub number: usize,
    /// The line as written (without its line ending).
    pub raw: &'a str,
    /// The line with every inline code span replaced by [`CODE_MASK`] bytes.
    pub text: Cow<'a, str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Fence {
    marker: u8,
    len: usize,
}

fn fence_open(line: &str) -> Option<Fence> {
    // B129: a fence can open on the same line as a list marker ("- ```py");
    // strip the marker so the closing fence closes it instead of opening a
    // fence that hides the rest of the note. Same rule as qol.js fenceOpen.
    let trimmed = line.trim_start();
    let trimmed = list_marker_prefix(trimmed).unwrap_or(trimmed);
    let marker = *trimmed.as_bytes().first()?;
    if marker != b'`' && marker != b'~' {
        return None;
    }
    let len = trimmed.bytes().take_while(|&b| b == marker).count();
    if len < 3 || (marker == b'`' && trimmed[len..].contains('`')) {
        return None;
    }
    Some(Fence { marker, len })
}

/// The "- " / "* " / "+ " or "1. " / "1) " a fence may open behind (B129),
/// with its spaces. A thematic break ("---", "***") has no space after the
/// marker and is not one; neither is a marker without a space ("-item").
fn list_marker_prefix(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let i = if matches!(bytes.first(), Some(b'-' | b'*' | b'+')) {
        1
    } else {
        let mut n = 0;
        while n < 9 && bytes.get(n).is_some_and(u8::is_ascii_digit) {
            n += 1;
        }
        if n == 0 || !matches!(bytes.get(n), Some(b'.' | b')')) {
            return None;
        }
        n + 1
    };
    let rest = s.get(i..)?;
    let spaces = rest.len() - rest.trim_start_matches(' ').len();
    if spaces == 0 {
        return None;
    }
    Some(&rest[spaces..])
}

fn fence_closes(line: &str, open: Fence) -> bool {
    let trimmed = line.trim();
    let len = trimmed.bytes().take_while(|&b| b == open.marker).count();
    len >= open.len && len == trimmed.len()
}

/// The line with its inline code spans masked (see [`CODE_MASK`]).
pub fn mask_code_spans(line: &str) -> Cow<'_, str> {
    if !line.contains('`') {
        return Cow::Borrowed(line);
    }
    let bytes = line.as_bytes();
    let mut out = bytes.to_vec();
    let run_at = |i: usize| bytes[i..].iter().take_while(|&&b| b == b'`').count();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'`' {
            i += 1;
            continue;
        }
        let open = run_at(i);
        let mut j = i + open;
        let mut close = None;
        while j < bytes.len() {
            if bytes[j] == b'`' {
                let run = run_at(j);
                if run == open {
                    close = Some(j + run);
                    break;
                }
                j += run;
            } else {
                j += 1;
            }
        }
        match close {
            Some(end) => {
                // The span starts and ends on a backtick, so it covers whole
                // characters and the masked bytes stay valid UTF-8.
                out[i..end].fill(CODE_MASK as u8);
                i = end;
            }
            None => i += open,
        }
    }
    Cow::Owned(String::from_utf8(out).expect("masking ASCII-delimited spans keeps UTF-8"))
}

/// Iterator over the prose lines of a note. See [`prose_lines`].
pub struct ProseLines<'a> {
    lines: std::iter::Enumerate<std::str::Lines<'a>>,
    skip_until: usize,
    fence: Option<Fence>,
}

impl<'a> Iterator for ProseLines<'a> {
    type Item = ProseLine<'a>;

    fn next(&mut self) -> Option<ProseLine<'a>> {
        for (index, raw) in self.lines.by_ref() {
            if index < self.skip_until {
                continue;
            }
            if let Some(open) = self.fence {
                if fence_closes(raw, open) {
                    self.fence = None;
                }
                continue;
            }
            if let Some(open) = fence_open(raw) {
                self.fence = Some(open);
                continue;
            }
            return Some(ProseLine { number: index + 1, raw, text: mask_code_spans(raw) });
        }
        None
    }
}

/// The prose lines of a whole note: frontmatter and fenced code skipped, code
/// spans masked.
pub fn prose_lines(content: &str) -> ProseLines<'_> {
    let skip_until = match split_frontmatter(content) {
        // The opening `---`, the frontmatter's own lines, the closing line.
        (Some(frontmatter), _) => frontmatter.lines().count() + 2,
        (None, _) => 0,
    };
    ProseLines { lines: content.lines().enumerate(), skip_until, fence: None }
}

/// The prose lines of a note body that has already lost its frontmatter: a
/// leading `---` here is a thematic break, not another frontmatter block.
pub fn body_prose_lines(body: &str) -> ProseLines<'_> {
    ProseLines { lines: body.lines().enumerate(), skip_until: 0, fence: None }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn numbers(content: &str) -> Vec<usize> {
        prose_lines(content).map(|l| l.number).collect()
    }

    #[test]
    fn fences_and_frontmatter_are_not_prose() {
        assert_eq!(numbers("a\n```\nb\n```\nc"), vec![1, 5]);
        assert_eq!(numbers("---\nk: v\n---\nbody"), vec![4]);
        assert_eq!(numbers("---\n---\nbody"), vec![3]);
        assert_eq!(numbers("\u{feff}---\nk: v\n---\nbody"), vec![4]);
        // Not frontmatter: it does not open the note, or it never closes.
        assert_eq!(numbers("x\n---\nk: v\n---\n"), vec![1, 2, 3, 4]);
        assert_eq!(numbers("---\nk: v\n"), vec![1, 2]);
        // A body passed on its own keeps a leading thematic break.
        assert_eq!(body_prose_lines("---\nk\n---\n").count(), 3);
    }

    #[test]
    fn fence_rules() {
        assert_eq!(numbers("``\nx"), vec![1, 2], "two backticks are not a fence");
        assert_eq!(numbers("``` a`b\nx"), vec![1, 2], "a backtick fence's info has no backtick");
        assert_eq!(numbers("~~~ a`b\nx\n~~~\ny"), vec![4], "a tilde fence's info may");
        assert_eq!(numbers("```rust\nx\n```   \ny"), vec![4], "trailing spaces close");
        assert_eq!(numbers("```\nx\n``\ny"), Vec::<usize>::new(), "a shorter run does not close");
        // B129: a fence may open on the list marker line ("- ```py"); the
        // closing fence then closes it and the rest of the note stays prose.
        assert_eq!(numbers("- ```py\nx\n```\n# y"), vec![4], "a fence behind a bullet is a fence");
        assert_eq!(numbers("1. ```\nx\n```\ny"), vec![4], "and behind an ordered marker");
        assert_eq!(numbers("- item\n```\nx"), vec![1], "a plain list item is not a fence");
    }

    #[test]
    fn code_spans_are_masked_byte_for_byte() {
        let m = CODE_MASK.to_string();
        assert_eq!(mask_code_spans("no code"), "no code");
        assert_eq!(mask_code_spans("a `b` c"), format!("a {} c", m.repeat(3)));
        assert_eq!(mask_code_spans("``x ` y`` z"), format!("{} z", m.repeat(9)));
        assert_eq!(mask_code_spans("lone ` tick"), "lone ` tick");
        assert_eq!(mask_code_spans("`é`").len(), "`é`".len());
        assert_eq!(mask_code_spans("``a` b"), "``a` b", "no run of two closes it");
    }
}
