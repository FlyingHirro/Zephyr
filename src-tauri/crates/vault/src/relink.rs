//! What moving or renaming a note or a folder does to the links in the vault,
//! worked out before anything is written: the app shows this plan, and applies
//! only what it showed. The CLI writes the same plan.

use crate::ops::{rewrite_prose, wiki_names};
use crate::*;

/// One line a move changes, 1-based, as it is and as it will be.
#[derive(Serialize, Clone, Debug)]
pub struct LinkLine {
    pub line: usize,
    pub before: String,
    pub after: String,
}

/// One note whose links follow the move. `revision` names the bytes the plan
/// was made from: a note that changed since is not the one that was shown.
#[derive(Serialize, Clone, Debug)]
pub struct NoteRelink {
    pub path: String,
    pub links: usize,
    pub revision: String,
    pub lines: Vec<LinkLine>,
    #[serde(skip)]
    pub content: String,
}

/// Whether a name can be written inside `[[ ]]` and mean itself: `#` starts a
/// heading, `|` an alias, and a bracket ends or breaks the link.
pub fn linkable(name: &str) -> bool {
    !name.contains(['#', '|', '[', ']'])
}

/// What a move changes. `linkable` is false when a link had to stay behind
/// because the new path cannot be written inside `[[ ]]`.
pub struct MovePlan {
    pub linkable: bool,
    pub notes: Vec<NoteRelink>,
}

/// Where `path` is once `old`, a file or a folder, has become `new`.
pub fn moved_path(path: &str, old: &str, new: &str) -> Option<String> {
    let rest = path.strip_prefix(old)?;
    (rest.is_empty() || rest.starts_with(['/', '\\'])).then(|| format!("{new}{rest}"))
}

/// Every link that would stop reaching its file when `old` becomes `new`, in
/// every note: wiki-links, and Markdown links and images by relative path. A
/// link that still works is left as it is written. A bare name stays bare while
/// that reaches the note; otherwise it becomes the path in the vault.
pub fn plan_moves(root: &Path, index: &VaultIndex, old: &str, new: &str) -> Result<MovePlan, String> {
    let now = |path: &str| moved_path(path, old, new).unwrap_or_else(|| path.to_string());
    let paths: Vec<String> = index.files.iter().map(|f| now(&f.path)).collect();
    let after = LinkTable::new(root, paths.iter().map(String::as_str));
    // The new text of a wiki-link that breaks; Err when no text can reach it.
    let wiki = |name: &str| -> Option<Result<String, ()>> {
        let goal = now(index.links.target(name)?);
        if after.target(name) == Some(goal.as_str()) {
            return None;
        }
        let rel = rel_of(root, &goal);
        let full = strip_md(&rel);
        let bare = full.rsplit('/').next().unwrap_or(full);
        let keep_bare = !name.contains(['/', '\\']) && after.target(bare) == Some(goal.as_str());
        let text = if keep_bare { bare } else { full };
        Some(if linkable(text) { Ok(text.to_string()) } else { Err(()) })
    };

    let mut plan = MovePlan { linkable: true, notes: Vec::new() };
    for (meta, home) in index.files.iter().zip(&paths) {
        let breaks: Vec<_> = meta.links.iter().filter_map(|l| wiki(l)).collect();
        plan.linkable &= breaks.iter().all(|b| b.is_ok());
        let content = fs::read(&meta.path).map_err(|e| e.to_string()).and_then(|bytes| {
            let revision = revision_of(&bytes);
            String::from_utf8(bytes).map(|text| (text, revision)).map_err(|_| "not UTF-8 text".to_string())
        });
        let (content, revision) = match content {
            Ok(read) => read,
            Err(e) if !breaks.is_empty() => return Err(format!("{}: {e}", meta.path)),
            Err(_) => continue,
        };
        let from = folder_of(root, &meta.path);
        let to = folder_of(root, home);
        let (next, links) = rewrite_prose(&content, |line| {
            let mut edits: Vec<(usize, usize, String)> = wiki_names(line)
                .into_iter()
                .filter_map(|(at, name)| Some((at, at + name.len(), wiki(name)?.ok()?)))
                .collect();
            edits.extend(addresses(line).into_iter().filter_map(|(at, address)| {
                let text = moved_address(root, &from, &to, address, &now)?;
                Some((at, at + address.len(), text))
            }));
            edits.sort_by_key(|e| e.0);
            edits.dedup_by(|b, a| b.0 < a.1);
            edits
        });
        if next == content {
            continue;
        }
        let lines = content
            .lines()
            .zip(next.lines())
            .enumerate()
            .filter(|(_, (before, after))| before != after)
            .map(|(i, (before, after))| LinkLine { line: i + 1, before: before.into(), after: after.into() })
            .collect();
        plan.notes.push(NoteRelink { path: meta.path.to_string(), links, revision, lines, content: next });
    }
    plan.notes.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(plan)
}

/// The folder a file is in, as names from the vault root.
fn folder_of(root: &Path, path: &str) -> Vec<String> {
    let mut parts: Vec<String> = rel_of(root, path).split('/').map(str::to_string).collect();
    parts.pop();
    parts
}

/// The addresses of `[text](address)`, `![alt](address)` and
/// `[label]: address` on a line, without a title or `<>`, and where each starts.
fn addresses(text: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut add = |start: usize, inner: &str| {
        let lead = inner.len() - inner.trim_start().len();
        let (start, inner) = (start + lead, inner.trim());
        if let Some(rest) = inner.strip_prefix('<') {
            if let Some(end) = rest.find('>') {
                out.push((start + 1, &text[start + 1..start + 1 + end]));
            }
            return;
        }
        let title =
            inner.char_indices().find(|&(i, c)| c.is_whitespace() && inner[i..].trim_start().starts_with(['"', '\'']));
        let len = title.map_or(inner.len(), |(i, _)| i);
        out.push((start, &text[start..start + len]));
    };
    let defines = |&at: &usize| text.trim_start().starts_with('[') && text[at..].starts_with("]:");
    if let Some(close) = text.find(']').filter(defines) {
        add(close + 2, &text[close + 2..]);
        return out;
    }
    let mut cursor = 0usize;
    while let Some(pos) = text[cursor..].find("](") {
        let start = cursor + pos + 2;
        cursor = start;
        let mut depth = 0usize;
        for (i, c) in text[start..].char_indices() {
            match c {
                '(' => depth += 1,
                ')' if depth > 0 => depth -= 1,
                ')' => {
                    add(start, &text[start..start + i]);
                    cursor = start + i;
                    break;
                }
                _ => {}
            }
        }
    }
    out
}

/// The address that reaches the same file from the note's new folder, or None
/// when the one written still does, or never named a file in the vault.
fn moved_address(
    root: &Path,
    from: &[String],
    to: &[String],
    address: &str,
    now: &dyn Fn(&str) -> String,
) -> Option<String> {
    let cut = address.find('#').unwrap_or(address.len());
    let (written, anchor) = address.split_at(cut);
    // A web address, a whole path and an escaped one are not ours to change.
    if written.is_empty() || written.contains([':', '\\']) || written.starts_with('/') {
        return None;
    }
    let decoded = percent_decode(written);
    let (target, bare) = [decoded.as_str(), written].into_iter().find_map(|name| {
        let parts = walk(from, name)?;
        let path = parts.iter().fold(root.to_path_buf(), |p, part| p.join(part)).to_string_lossy().to_string();
        let at = |tail: &str| PathBuf::from(format!("{path}{tail}"));
        // Neither end moved, so there is no reason to ask the disk.
        if from == to && [path.clone(), format!("{path}.md")].iter().all(|p| now(p) == *p) {
            return None;
        }
        // `[text](Note)` opens Note.md, as in the app.
        if at("").is_file() {
            Some((at(""), false))
        } else {
            at(".md").is_file().then(|| (at(".md"), true))
        }
    })?;
    let goal = rel_of(root, &now(&target.to_string_lossy()));
    let goal = if bare { strip_md(&goal) } else { &goal };
    let goal: Vec<&str> = goal.split('/').collect();
    if walk(to, &decoded).or_else(|| walk(to, written)).is_some_and(|p| p == goal) {
        return None;
    }
    let shared = to.iter().zip(&goal[..goal.len() - 1]).take_while(|(a, b)| a.as_str() == **b).count();
    let mut parts = vec![".."; to.len() - shared];
    parts.extend(&goal[shared..]);
    Some(percent_encode(&parts.join("/")) + anchor)
}

/// `path` followed from `folder`; None when it leaves the vault.
fn walk(folder: &[String], path: &str) -> Option<Vec<String>> {
    let mut at = folder.to_vec();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                at.pop()?;
            }
            _ => at.push(part.to_string()),
        }
    }
    (!at.is_empty()).then_some(at)
}

/// `%20` and its like as the bytes they stand for; the text as it is when that
/// is not UTF-8.
fn percent_decode(text: &str) -> String {
    let mut out = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((&b, tail)) = rest.split_first() {
        let hex = tail.get(..2).and_then(|h| std::str::from_utf8(h).ok()).filter(|h| !h.starts_with('+'));
        match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(byte) if b == b'%' => {
                out.push(byte);
                rest = &tail[2..];
            }
            _ => {
                out.push(b);
                rest = tail;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_string())
}

/// Only what would end or change a Markdown address is encoded.
fn percent_encode(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for c in path.chars() {
        if c.is_ascii_whitespace() || "()<>%#?\"'*`[]".contains(c) {
            out.push_str(&format!("%{:02X}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault(tag: &str, notes: &[(&str, &str)]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zephyr-relink-{tag}-{}-{}", now_ms(), std::process::id()));
        for (name, text) in notes {
            let path = dir.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        dir
    }

    fn at(dir: &Path, rel: &str) -> String {
        rel.split('/').fold(dir.to_path_buf(), |p, part| p.join(part)).to_string_lossy().to_string()
    }

    #[test]
    fn links_keep_their_style_and_everything_else_its_bytes() {
        let dir = vault(
            "style",
            &[
                ("Projects/Beta.md", "# Beta\nback to [[Beta#Head]]\n"),
                ("A.md", "[[Beta]] and [[Projects/Beta|the plan]]\r\n`[[Beta]]`\r\nplain"),
                ("B.md", "[[Other]]\n"),
            ],
        );
        let index = build_index(&dir);
        let plan =
            plan_moves(&dir, &index, &at(&dir, "Projects/Beta.md"), &at(&dir, "Projects/Delta.md")).unwrap().notes;
        assert_eq!(plan.len(), 2, "the note's links to itself follow too, and B.md is left out");
        assert_eq!(plan[0].content, "[[Delta]] and [[Projects/Delta|the plan]]\r\n`[[Beta]]`\r\nplain");
        assert_eq!((plan[0].links, plan[0].lines.len(), plan[0].lines[0].line), (2, 1, 1));
        assert_eq!(plan[1].content, "# Beta\nback to [[Delta#Head]]\n");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_bare_name_that_would_reach_another_note_becomes_a_path() {
        let dir = vault("taken", &[("Projects/Beta.md", "b"), ("Delta.md", "another"), ("A.md", "[[Beta]]")]);
        let index = build_index(&dir);
        let plan =
            plan_moves(&dir, &index, &at(&dir, "Projects/Beta.md"), &at(&dir, "Projects/Delta.md")).unwrap().notes;
        assert_eq!(plan[0].content, "[[Projects/Delta]]");
        fs::remove_dir_all(&dir).ok();
    }

    fn texts(plan: &MovePlan, dir: &Path) -> Vec<(String, String)> {
        plan.notes.iter().map(|n| (rel_of(dir, &n.path), n.content.clone())).collect()
    }

    #[test]
    fn a_moved_note_keeps_its_images_and_the_links_that_reach_it() {
        let dir = vault(
            "move",
            &[
                ("Work/Beta.md", "![a](.attachments/a.png \"t\") [up](../Top.md#x) [web](https://a.b/c) ![no](gone.png)\n\n[ref]: .attachments/a.png\n"),
                ("Work/.attachments/a.png", "png"),
                ("Top.md", "[[Beta]] [[Work/Beta|b]] [b](Work/Beta.md) [b](Work/Beta) `[b](Work/Beta.md)`\n"),
                ("Work/Near.md", "[b](<Beta.md>)\n"),
            ],
        );
        let index = build_index(&dir);
        let plan = plan_moves(&dir, &index, &at(&dir, "Work/Beta.md"), &at(&dir, "Old stuff/In/Beta.md")).unwrap();
        assert_eq!(
            texts(&plan, &dir),
            [
                (
                    "Top.md".to_string(),
                    "[[Beta]] [[Old stuff/In/Beta|b]] [b](Old%20stuff/In/Beta.md) [b](Old%20stuff/In/Beta) `[b](Work/Beta.md)`\n".to_string()
                ),
                (
                    "Work/Beta.md".to_string(),
                    "![a](../../Work/.attachments/a.png \"t\") [up](../../Top.md#x) [web](https://a.b/c) ![no](gone.png)\n\n[ref]: ../../Work/.attachments/a.png\n".to_string()
                ),
                ("Work/Near.md".to_string(), "[b](<../Old%20stuff/In/Beta.md>)\n".to_string()),
            ]
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_renamed_folder_changes_only_what_reached_into_it_by_path() {
        let dir = vault(
            "folder",
            &[
                ("Work/A.md", "[[B]] [[Work/B]] ![i](.attachments/i.png) [b](B.md) [t](../Top.md)\n"),
                ("Work/B.md", "b\n"),
                ("Work/.attachments/i.png", "png"),
                ("Workshop/W.md", "[[Work/B]]\n"),
                ("Top.md", "[[A]] ![i](Work/.attachments/i.png)\n"),
            ],
        );
        let index = build_index(&dir);
        let plan = plan_moves(&dir, &index, &at(&dir, "Work"), &at(&dir, "Job")).unwrap();
        assert_eq!(
            texts(&plan, &dir),
            [
                ("Top.md".to_string(), "[[A]] ![i](Job/.attachments/i.png)\n".to_string()),
                (
                    "Work/A.md".to_string(),
                    "[[B]] [[Job/B]] ![i](.attachments/i.png) [b](B.md) [t](../Top.md)\n".to_string()
                ),
                ("Workshop/W.md".to_string(), "[[Job/B]]\n".to_string()),
            ]
        );
        assert!(plan.linkable);
        // A folder a link cannot name: the wiki-links stay, paths still follow.
        let plan = plan_moves(&dir, &index, &at(&dir, "Work"), &at(&dir, "C#")).unwrap();
        assert!(!plan.linkable);
        assert_eq!(texts(&plan, &dir), [("Top.md".to_string(), "[[A]] ![i](C%23/.attachments/i.png)\n".to_string())]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_link_that_a_move_would_hand_to_another_note_is_pinned() {
        // The shallower Beta answers [[Beta]]; once it sinks, the other would.
        let dir = vault("shadow", &[("Beta.md", "1"), ("X/Beta.md", "2"), ("A.md", "[[Beta]]")]);
        let index = build_index(&dir);
        let plan = plan_moves(&dir, &index, &at(&dir, "Beta.md"), &at(&dir, "X/Y/Beta.md")).unwrap();
        assert_eq!(texts(&plan, &dir), [("A.md".to_string(), "[[X/Y/Beta]]".to_string())]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn names_that_mean_something_inside_a_link_are_not_linkable() {
        assert!(linkable("Release 1.2"));
        for name in ["C# notes", "a|b", "[draft]"] {
            assert!(!linkable(name), "{name}");
        }
    }
}
