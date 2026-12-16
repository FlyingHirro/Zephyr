//! Frontmatter (P4.2): the YAML block at the top of a note, read as YAML by a
//! real parser (yaml-rust2), and folded line by line only when it is not YAML.
//!
//! Real notes break YAML all the time (`title: Re: weekly sync` puts `: ` inside a
//! plain value), and a note must not lose its fields over it, so a block the
//! parser rejects falls back to the old rule: `key: value` lines, with `- item`
//! and indented lines folded into the key above them.
//!
//! The parser is driven event by event into a small tree of our own instead of
//! its loader: an alias is never expanded (a "billion laughs" block costs
//! nothing and reads as empty), and the events and the depth are capped.
//!
//! The preview's chips (`readFrontmatter` in src/markdown.js) read the same way,
//! and tests/fixtures/frontmatter.json holds both to values an independent YAML
//! parser computed.

use crate::*;
use yaml_rust2::parser::{Event, Parser};
use yaml_rust2::scanner::TScalarStyle;

/// Past this many parser events, or this much nesting, a block is not read as YAML.
pub const MAX_FRONTMATTER_EVENTS: usize = 20_000;
pub const MAX_FRONTMATTER_DEPTH: usize = 32;

/// A frontmatter value: text, a list or a map, in the order written.
#[derive(Debug, Clone, PartialEq)]
pub enum FmValue {
    Text(String),
    List(Vec<FmValue>),
    Map(Vec<(String, FmValue)>),
}

impl FmValue {
    /// As the table and the chips show it: a list joined with ", ", a map as
    /// `key: value` pairs, trailing line breaks dropped.
    pub fn display(&self) -> String {
        match self {
            FmValue::Text(text) => text.trim_end().to_string(),
            FmValue::List(items) => {
                items.iter().map(FmValue::display).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
            }
            FmValue::Map(pairs) => pairs
                .iter()
                .map(|(key, value)| match value.display() {
                    shown if shown.is_empty() => key.clone(),
                    shown => format!("{key}: {shown}"),
                })
                .collect::<Vec<_>>()
                .join(", "),
        }
    }
}

/// A note's frontmatter: its top-level keys in order, and whether it was read as
/// YAML (false: it was not YAML, and the lines were folded).
#[derive(Debug, Clone, PartialEq)]
pub struct Frontmatter {
    pub yaml: bool,
    pub entries: Vec<(String, FmValue)>,
}

fn is_tags_key(key: &str) -> bool {
    matches!(key.trim().to_lowercase().as_str(), "tags" | "tag")
}

/// A string of tags: `a, b`, `a b`, `[a, b]` (when folded).
fn split_tags(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split([',', ' ', '\t', '\r', '\n']).filter_map(normalize_tag)
}

impl Frontmatter {
    /// Every key but `tags:`/`tag:` (the table has a tag column of its own), with
    /// its value as shown.
    pub fn fields(&self) -> Vec<(String, String)> {
        self.entries
            .iter()
            .filter(|(key, _)| !is_tags_key(key))
            .map(|(key, value)| (key.clone(), value.display()))
            .collect()
    }

    /// The tags `tags:`/`tag:` name: a string split on commas and spaces, list
    /// items whole. Folded, the line's own value is the string and the folded
    /// lines are the items.
    pub fn tags(&self) -> Vec<String> {
        let mut out = Vec::new();
        for (_, value) in self.entries.iter().filter(|(key, _)| is_tags_key(key)) {
            match value {
                FmValue::Text(text) if !self.yaml => {
                    let text = text.strip_prefix('[').and_then(|t| t.strip_suffix(']')).unwrap_or(text);
                    out.extend(split_tags(text));
                }
                FmValue::Text(text) => out.extend(split_tags(text)),
                FmValue::List(items) => {
                    for (i, item) in items.iter().enumerate() {
                        let FmValue::Text(text) = item else { continue };
                        if !self.yaml && i == 0 {
                            let text = text.strip_prefix('[').and_then(|t| t.strip_suffix(']')).unwrap_or(text);
                            out.extend(split_tags(text));
                        } else {
                            out.extend(normalize_tag(text));
                        }
                    }
                }
                FmValue::Map(_) => {}
            }
        }
        out
    }
}

/// The frontmatter block (without its `---` lines) as YAML, or folded by line
/// when it is not YAML.
pub fn read_frontmatter(text: &str) -> Frontmatter {
    match parse_yaml(text) {
        Some(mut entries) => {
            for (key, value) in entries.iter_mut().filter(|(key, _)| is_tags_key(key)) {
                if *value == FmValue::Text(String::new()) {
                    if let Some(written) = comment_tags(text, key) {
                        *value = FmValue::Text(written);
                    }
                }
            }
            Frontmatter { yaml: true, entries }
        }
        None => Frontmatter { yaml: false, entries: fold_lines(text) },
    }
}

/// `tags: #deep #work` is a YAML comment, so YAML reads no tags at all; but it is
/// what the writer meant, and the one place Zephyr reads past YAML. The text
/// after `key:` when it starts with `#`.
fn comment_tags(text: &str, key: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let (k, rest) = line.split_once(':')?;
        let rest = rest.trim();
        (k.trim() == key && !line.starts_with([' ', '\t']) && rest.starts_with('#')).then(|| rest.to_string())
    })
}

/// Tags from frontmatter (see [`Frontmatter::tags`]).
pub fn frontmatter_tags(frontmatter: &str) -> Vec<String> {
    read_frontmatter(frontmatter).tags()
}

enum Frame {
    List(Vec<FmValue>),
    /// The pairs so far, and a key waiting for its value.
    Map(Vec<(String, FmValue)>, Option<String>),
}

fn key_text(value: FmValue) -> String {
    match value {
        FmValue::Text(text) => text,
        other => other.display(),
    }
}

/// None when the text is not YAML (or is too big to read as YAML).
fn parse_yaml(text: &str) -> Option<Vec<(String, FmValue)>> {
    let mut parser = Parser::new_from_str(text);
    let mut stack: Vec<Frame> = Vec::new();
    let mut root: Option<FmValue> = None;
    for _ in 0..MAX_FRONTMATTER_EVENTS {
        let (event, _) = parser.next_token().ok()?;
        let value = match event {
            Event::StreamEnd | Event::DocumentEnd => {
                return Some(match root {
                    Some(FmValue::Map(pairs)) => pairs,
                    // An empty block, or a block that is one value: no keys.
                    _ => Vec::new(),
                });
            }
            Event::SequenceStart(..) | Event::MappingStart(..) if stack.len() >= MAX_FRONTMATTER_DEPTH => return None,
            Event::SequenceStart(..) => {
                stack.push(Frame::List(Vec::new()));
                continue;
            }
            Event::MappingStart(..) => {
                stack.push(Frame::Map(Vec::new(), None));
                continue;
            }
            Event::SequenceEnd => match stack.pop()? {
                Frame::List(items) => FmValue::List(items),
                Frame::Map(..) => return None,
            },
            Event::MappingEnd => match stack.pop()? {
                Frame::Map(pairs, None) => FmValue::Map(pairs),
                _ => return None,
            },
            Event::Scalar(text, style, _, _) => {
                let null = style == TScalarStyle::Plain && matches!(text.as_str(), "~" | "null" | "Null" | "NULL");
                FmValue::Text(if null { String::new() } else { text })
            }
            // Never expanded: what it points at is not copied, however often.
            Event::Alias(_) => FmValue::Text(String::new()),
            Event::StreamStart | Event::DocumentStart | Event::Nothing => continue,
        };
        match stack.last_mut() {
            None => root = Some(value),
            Some(Frame::List(items)) => items.push(value),
            Some(Frame::Map(pairs, pending)) => match pending.take() {
                None => *pending = Some(key_text(value)),
                Some(key) => pairs.push((key, value)),
            },
        }
    }
    None
}

/// The fallback for a block that is not YAML: `key: value` lines, with `- item`
/// and indented lines folded into the key above them. A key with folded lines is
/// a list whose first item is the line's own value.
fn fold_lines(text: &str) -> Vec<(String, FmValue)> {
    let mut entries: Vec<(String, String, Vec<String>)> = Vec::new();
    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let item = line.trim_start();
        if let Some(last) = entries.last_mut() {
            if item.starts_with('-') || line.starts_with([' ', '\t']) {
                let value = item.trim_start_matches('-').trim().to_string();
                if !value.is_empty() {
                    last.2.push(value);
                }
                continue;
            }
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        let key = key.trim().to_string();
        if !key.is_empty() {
            entries.push((key, value.trim().to_string(), Vec::new()));
        }
    }
    entries
        .into_iter()
        .map(|(key, value, items)| {
            if items.is_empty() {
                (key, FmValue::Text(value))
            } else {
                let mut list = vec![FmValue::Text(value)];
                list.extend(items.into_iter().map(FmValue::Text));
                (key, FmValue::List(list))
            }
        })
        .collect()
}
