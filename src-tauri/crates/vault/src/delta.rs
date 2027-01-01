//! B134 stage 3: what changed between two indexes, so a refresh can carry the
//! changes instead of the whole vault.
//!
//! The incremental update already keeps Arcs: a note the patch did not touch
//! is the same Arc in both indexes, so the diff is mostly pointer comparison -
//! free on a vault of any size. What the patch touched is listed whole; the
//! page replaces entries by path or id and never has to guess. The store keeps
//! a short log of transitions; a page further behind than the log gets the
//! full index, which is always correct.

use crate::{GraphNode, NoteMeta, TagCount, TaskItem, VaultIndex, VaultStats};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// How many transitions the log keeps. A page further behind than the log
/// gets the full index - correct, just larger.
pub const LOG_MAX: usize = 64;

/// One file's tasks, whole: a file whose text changed carries every task it
/// now has, and an empty list means it has none now.
#[derive(Serialize, Clone)]
pub struct TaskFileDelta {
    pub file: String,
    pub tasks: Vec<Arc<TaskItem>>,
}

/// One generation's worth of change.
#[derive(Serialize, Clone)]
pub struct IndexDelta {
    pub from: u64,
    pub to: u64,
    /// Notes added or changed, keyed by path.
    pub files: Vec<Arc<NoteMeta>>,
    /// Paths that left the vault.
    pub removed: Vec<String>,
    /// Graph nodes added or changed, keyed by id.
    pub nodes: Vec<Arc<GraphNode>>,
    /// Node ids that left (a ghost whose note was written, say).
    pub removed_nodes: Vec<String>,
    /// The tasks of every file that changed or appeared.
    pub tasks: Vec<TaskFileDelta>,
    /// The tag list, when the set or a count moved; null when it did not.
    pub tags: Option<Vec<TagCount>>,
    /// The new stats, always: one small object.
    pub stats: VaultStats,
}

/// What moved between two indexes. Unchanged notes are the same Arc in both,
/// so this is pointer comparison for the bulk of a vault and a small walk of
/// what the patch touched.
pub fn diff(prev: &VaultIndex, next: &VaultIndex) -> IndexDelta {
    let mut old_files: HashMap<&str, &Arc<NoteMeta>> = HashMap::with_capacity(prev.files.len());
    for f in &prev.files {
        old_files.insert(f.path.as_str(), f);
    }
    let mut files = Vec::new();
    let mut next_paths: HashSet<&str> = HashSet::with_capacity(next.files.len());
    for f in &next.files {
        next_paths.insert(f.path.as_str());
        let touched = match old_files.get(f.path.as_str()) {
            Some(old) => !Arc::ptr_eq(old, f),
            None => true,
        };
        if touched {
            files.push(f.clone());
        }
    }
    let removed: Vec<String> =
        prev.files.iter().map(|f| f.path.as_str()).filter(|p| !next_paths.contains(p)).map(String::from).collect();

    let mut old_nodes: HashMap<&str, &Arc<GraphNode>> = HashMap::with_capacity(prev.nodes.len());
    for n in &prev.nodes {
        old_nodes.insert(n.id.as_str(), n);
    }
    let mut nodes = Vec::new();
    let mut next_ids: HashSet<&str> = HashSet::with_capacity(next.nodes.len());
    for n in &next.nodes {
        next_ids.insert(n.id.as_str());
        let touched = match old_nodes.get(n.id.as_str()) {
            Some(old) => !Arc::ptr_eq(old, n),
            None => true,
        };
        if touched {
            nodes.push(n.clone());
        }
    }
    let removed_nodes: Vec<String> =
        prev.nodes.iter().map(|n| n.id.as_str()).filter(|id| !next_ids.contains(id)).map(String::from).collect();

    // Tasks ride on files: a task is derived from its file's text, so every
    // task of a changed or appeared file is the whole task delta. The page
    // drops the tasks of removed paths itself.
    let tasks: Vec<TaskFileDelta> = files
        .iter()
        .map(|f| TaskFileDelta {
            file: f.path.clone(),
            tasks: next.tasks.iter().filter(|t| t.file == f.path).cloned().collect(),
        })
        .collect();

    IndexDelta {
        from: prev.generation,
        to: next.generation,
        files,
        removed,
        nodes,
        removed_nodes,
        tasks,
        tags: (prev.tags != next.tags).then(|| next.tags.clone()),
        stats: next.stats.clone(),
    }
}

/// Fold a chain of deltas into the net change: a later transition wins, an
/// entry that comes back after a removal stays, and the stats and the tags
/// are the last transition's.
pub fn merge(chain: &[IndexDelta]) -> IndexDelta {
    let mut files: HashMap<String, Arc<NoteMeta>> = HashMap::new();
    let mut removed: Vec<String> = Vec::new();
    let mut nodes: HashMap<String, Arc<GraphNode>> = HashMap::new();
    let mut removed_nodes: Vec<String> = Vec::new();
    let mut tasks: HashMap<String, Vec<Arc<TaskItem>>> = HashMap::new();
    let mut tags: Option<Vec<TagCount>> = None;
    let mut stats = VaultStats::default();
    let (from, to) = match (chain.first(), chain.last()) {
        (Some(first), Some(last)) => (first.from, last.to),
        _ => (0, 0),
    };
    for d in chain {
        for f in &d.files {
            files.insert(f.path.clone(), f.clone());
            removed.retain(|r| r != &f.path);
        }
        for r in &d.removed {
            files.remove(r);
            tasks.remove(r);
            if !removed.contains(r) {
                removed.push(r.clone());
            }
        }
        for n in &d.nodes {
            nodes.insert(n.id.clone(), n.clone());
            removed_nodes.retain(|x| x != &n.id);
        }
        for r in &d.removed_nodes {
            nodes.remove(r);
            if !removed_nodes.contains(r) {
                removed_nodes.push(r.clone());
            }
        }
        for t in &d.tasks {
            tasks.insert(t.file.clone(), t.tasks.clone());
        }
        if d.tags.is_some() {
            tags = d.tags.clone();
        }
        stats = d.stats.clone();
    }
    IndexDelta {
        from,
        to,
        files: files.into_values().collect(),
        removed,
        nodes: nodes.into_values().collect(),
        removed_nodes,
        tasks: tasks.into_iter().map(|(file, tasks)| TaskFileDelta { file, tasks }).collect(),
        tags,
        stats,
    }
}

/// The recorded transitions from `since` up to `current`, when the log holds
/// one unbroken chain for them. A page further behind than the log, or one
/// the log lost a transition for, gets None - and the full index, which is
/// always correct.
pub fn chain_for(log: &[IndexDelta], since: u64, current: u64) -> Option<Vec<IndexDelta>> {
    let mut out: Vec<IndexDelta> = Vec::new();
    let mut want = since;
    for d in log {
        if d.from != want {
            continue;
        }
        want = d.to;
        out.push(d.clone());
        if want >= current {
            return Some(out);
        }
    }
    None
}
