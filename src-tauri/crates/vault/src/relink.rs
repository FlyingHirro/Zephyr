//! What a rename does to the wiki-links pointing at the note, worked out before
//! anything is written: the app shows this plan, and applies only what it showed.
//!
//! The links are found by the CLI's own rule (`ops::rewrite_links_with`): prose
//! only, resolved like the index resolves them.

use crate::ops::rewrite_links_with;
use crate::*;

/// One line a rename changes, 1-based, as it is and as it will be.
#[derive(Serialize, Clone, Debug)]
pub struct LinkLine {
    pub line: usize,
    pub before: String,
    pub after: String,
}

/// One note whose links follow the rename. `revision` names the bytes the plan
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

/// Every note, the renamed one included, whose links resolve to `old_path`,
/// rewritten for `new_path`. A link written as a bare name stays one while that
/// name still leads to the note; any other becomes the path in the vault.
pub fn plan_relinks(
    root: &Path,
    index: &VaultIndex,
    old_path: &str,
    new_path: &str,
) -> Result<Vec<NoteRelink>, String> {
    let after =
        LinkTable::new(root, index.files.iter().map(|f| if f.path == old_path { new_path } else { f.path.as_str() }));
    let rel = Path::new(new_path).strip_prefix(root).map_err(|_| outside_vault(Path::new(new_path)))?;
    let rel = rel.to_string_lossy().replace('\\', "/");
    let full = strip_md(&rel);
    let bare = full.rsplit('/').next().unwrap_or(full);
    let bare_works = after.target(bare) == Some(new_path);
    let text = |name: &str| {
        let keep_bare = bare_works && !name.contains(['/', '\\']);
        if keep_bare { bare } else { full }.to_string()
    };

    let mut plan = Vec::new();
    for meta in &index.files {
        if !meta.links.iter().any(|l| index.links.target(l) == Some(old_path)) {
            continue;
        }
        let bytes = fs::read(&meta.path).map_err(|e| format!("{}: {e}", meta.path))?;
        let revision = revision_of(&bytes);
        let content = String::from_utf8(bytes).map_err(|_| format!("{} is not UTF-8 text", meta.path))?;
        let (next, links) = rewrite_links_with(&content, &index.links, old_path, text);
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
        plan.push(NoteRelink { path: meta.path.to_string(), links, revision, lines, content: next });
    }
    plan.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(plan)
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
        let plan = plan_relinks(&dir, &index, &at(&dir, "Projects/Beta.md"), &at(&dir, "Projects/Delta.md")).unwrap();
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
        let plan = plan_relinks(&dir, &index, &at(&dir, "Projects/Beta.md"), &at(&dir, "Projects/Delta.md")).unwrap();
        assert_eq!(plan[0].content, "[[Projects/Delta]]");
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
