//! `.canvas` documents (JSON Canvas 1.0): lossless reads, the subset Zephyr can
//! draw, read-only detection, validation and bounded writes.

use crate::*;

// Canvas documents are JSON beside the notes: bounded so a stray file cannot
// blow up the view or the memory footprint.
pub(crate) const MAX_CANVAS_NODES: usize = 300;

pub(crate) const MAX_CANVAS_EDGES: usize = 600;

// The ceilings sit where real boards actually live. Nothing is truncated or
// re-shaped behind the user's back: past a ceiling the board is reported and
// opened read-only, and an oversized write is refused before it touches disk.
pub(crate) const MAX_CANVAS_BYTES: usize = 1_000_000;

pub(crate) const MAX_CANVAS_TEXT: usize = 5_000;

pub(crate) const MAX_CANVAS_LABEL: usize = 200;

pub(crate) const CANVAS_SHAPES: [&str; 5] = ["rounded", "square", "diamond", "ellipse", "hexagon"];

// Node types Zephyr can draw and write back byte-for-byte. Anything else is a problem.
pub(crate) const CANVAS_NODE_TYPES: [&str; 5] = ["text", "shape", "link", "file", "group"];

/// A `.canvas` node. Field names match the JSON Canvas shapes (`type`, `fromId`,
/// `fromNode`, `file`, `group`) so other tools' files load unchanged. Every key
/// Zephyr does not know lands in `extra` and is written back verbatim, so editing
/// one node cannot delete a property Zephyr never read.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CanvasNode {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub shape: Option<String>,
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default)]
    pub width: f64,
    #[serde(default)]
    pub height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// An edge. Both endpoint spellings are accepted, and whichever one the file used
/// is the one written back. Edges Zephyr draws new are spelled the spec way,
/// `fromNode`/`toNode` (B140), so other tools have ends to draw.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CanvasEdge {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "fromId", default, skip_serializing_if = "Option::is_none")]
    pub from_id: Option<String>,
    #[serde(rename = "fromNode", default, skip_serializing_if = "Option::is_none")]
    pub from_node: Option<String>,
    #[serde(rename = "toId", default, skip_serializing_if = "Option::is_none")]
    pub to_id: Option<String>,
    #[serde(rename = "toNode", default, skip_serializing_if = "Option::is_none")]
    pub to_node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CanvasDoc {
    #[serde(default)]
    pub nodes: Vec<CanvasNode>,
    #[serde(default)]
    pub edges: Vec<CanvasEdge>,
    /// `"canvas": "1.0"` and any other top-level key, kept verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl CanvasDoc {
    /// The `canvas` version key, if the file carries one. Only the tests read it.
    #[cfg(test)]
    pub fn canvas_hint(&self) -> Option<String> {
        self.extra.get("canvas").and_then(|v| v.as_str()).map(|s| s.to_string())
    }
}

/// The endpoints of an edge, whichever spelling the file uses.
pub(crate) fn edge_endpoints(edge: &CanvasEdge) -> (String, String) {
    (
        edge.from_id.clone().or_else(|| edge.from_node.clone()).unwrap_or_default(),
        edge.to_id.clone().or_else(|| edge.to_node.clone()).unwrap_or_default(),
    )
}

/// What a canvas opens as: the document exactly as the file holds it, the version
/// it was read at, and everything Zephyr could not round-trip.
#[derive(Serialize, Clone, Debug)]
pub struct CanvasRead {
    pub doc: CanvasDoc,
    pub revision: String,
    /// True when editing this board would lose or distort data.
    pub read_only: bool,
    pub problems: Vec<String>,
    pub bytes: usize,
}

#[derive(Serialize, Clone)]
pub struct CanvasEntry {
    pub name: String,
    pub path: String,
    pub size: usize,
    pub mtime_ms: u64,
}

pub(crate) fn create_canvas_at(state: &AppState, path: &Path, doc: CanvasDoc) -> Result<WriteOutcome, String> {
    let json = serialize_canvas(&doc)?;
    if json.len() > MAX_CANVAS_BYTES {
        return Err(format!(
            "this canvas would be {} bytes (max {MAX_CANVAS_BYTES}); Zephyr did not write it",
            json.len()
        ));
    }
    let _gate = state.store.gate.lock().map_err(|e| e.to_string())?;
    if path.exists() {
        return Err("File already exists".to_string());
    }
    create_at(&state.store, path, &json)
}

pub(crate) fn collect_canvas_files(root: &Path) -> Vec<PathBuf> {
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && is_ignored(e.path())))
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_type().is_file() && e.path().extension().map(|x| x.eq_ignore_ascii_case("canvas")).unwrap_or(false)
        })
        .map(|e| e.path().to_path_buf())
        .collect()
}

/// The id every edge ends up with: its own, trimmed, or a generated `e{i}` that no
/// other edge already uses. Two edges sharing an explicit id are not refused here -
/// inspect_canvas reports the board read-only, because the board deletes and
/// selects edges by id and one Delete would remove both.
pub(crate) fn edge_ids(edges: &[CanvasEdge]) -> Vec<String> {
    let mut taken = std::collections::HashSet::new();
    for e in edges {
        let id = e.id.trim();
        if !id.is_empty() {
            taken.insert(id.to_string());
        }
    }
    let mut out = Vec::with_capacity(edges.len());
    for (i, e) in edges.iter().enumerate() {
        let id = e.id.trim();
        if !id.is_empty() {
            out.push(id.to_string());
            continue;
        }
        let mut name = format!("e{i}");
        let mut n = 1;
        while taken.contains(&name) {
            name = format!("e{i}-{n}");
            n += 1;
        }
        taken.insert(name.clone());
        out.push(name);
    }
    out
}

/// What a canvas can and cannot round-trip. B139/D11: nothing here is refused -
/// structural damage and unsupported shapes alike are reported and open the board
/// read-only, so no edit can quietly drop a type, a field, a length or an edge
/// shape Zephyr does not understand. Only a file that cannot be parsed at all
/// (read_canvas_at) stays a hard error.
pub(crate) fn inspect_canvas(doc: &CanvasDoc) -> Result<(Vec<String>, bool), String> {
    // B139/D11: a board Zephyr cannot draw or write losslessly opens read-only
    // with its problems named - it is never refused. Only a file that cannot
    // be parsed at all, or is oversized, stays a hard error (read_canvas_at).
    let mut ids = std::collections::HashSet::new();
    let mut problems = Vec::new();
    let mut read_only = false;
    if doc.nodes.len() > MAX_CANVAS_NODES {
        read_only = true;
        problems.push(format!(
            "Canvas has {} nodes (max {MAX_CANVAS_NODES}), so Zephyr will not write it",
            doc.nodes.len()
        ));
    }
    if doc.edges.len() > MAX_CANVAS_EDGES {
        read_only = true;
        problems.push(format!(
            "Canvas has {} edges (max {MAX_CANVAS_EDGES}), so Zephyr will not write it",
            doc.edges.len()
        ));
    }
    for (index, n) in doc.nodes.iter().enumerate() {
        let id = n.id.trim();
        if id.is_empty() {
            read_only = true;
            problems.push(format!("node {index} has no id, so Zephyr will not write it"));
            continue;
        }
        if !ids.insert(id.to_string()) {
            read_only = true;
            problems.push(format!("node \"{id}\" has an id another node already uses"));
            continue;
        }
        if !CANVAS_NODE_TYPES.contains(&n.kind.as_str()) {
            read_only = true;
            problems.push(format!("node \"{id}\" is type \"{}\", which Zephyr does not draw", n.kind));
        }
        if let Some(shape) = &n.shape {
            if !CANVAS_SHAPES.contains(&shape.as_str()) {
                read_only = true;
                problems.push(format!("node \"{id}\" is shape \"{shape}\", which Zephyr does not draw"));
            }
        }
        if n.kind == "group" {
            // A group is a frame around other nodes: it carries no geometry.
            continue;
        }
        if !n.x.is_finite() || !n.y.is_finite() {
            read_only = true;
            problems.push(format!("node \"{id}\" has coordinates Zephyr cannot place"));
        }
        if !n.width.is_finite() || !n.height.is_finite() || n.width <= 0.0 || n.height <= 0.0 {
            read_only = true;
            problems.push(format!("node \"{id}\" has no usable size"));
        }
        if let Some(text) = &n.text {
            if text.chars().count() > MAX_CANVAS_TEXT {
                read_only = true;
                problems
                    .push(format!("node \"{id}\" holds {} characters (max {MAX_CANVAS_TEXT})", text.chars().count()));
            }
        }
        if let Some(label) = &n.label {
            if label.chars().count() > MAX_CANVAS_LABEL {
                read_only = true;
                problems.push(format!(
                    "node \"{id}\" has a label of {} characters (max {MAX_CANVAS_LABEL})",
                    label.chars().count()
                ));
            }
        }
        // B139: a link node is standard with a `url`; Zephyr's own `link`
        // counts too. A node with neither is a problem to read around, not
        // a refusal to open.
        if n.kind == "link"
            && n.link.as_ref().map(|l| l.trim().is_empty()).unwrap_or(true)
            && n.url.as_ref().map(|u| u.trim().is_empty()).unwrap_or(true)
        {
            read_only = true;
            problems.push(format!("link node \"{id}\" has no target, so Zephyr will not write it"));
        }
        if n.kind == "file"
            && n.file.as_ref().map(|f| f.trim().is_empty()).unwrap_or(true)
            && n.url.as_ref().map(|u| u.trim().is_empty()).unwrap_or(true)
        {
            read_only = true;
            problems.push(format!("file node \"{id}\" has no file or url, so Zephyr will not write it"));
        }
    }

    let names = edge_ids(&doc.edges);
    let mut seen = std::collections::HashSet::new();
    for (i, e) in doc.edges.iter().enumerate() {
        let id = e.id.trim();
        if !id.is_empty() && !seen.insert(id.to_string()) {
            // One id on two edges would put both on one Delete.
            read_only = true;
            problems.push(format!("edge \"{id}\" reuses an id another edge has, so Zephyr will not write it"));
        }
        let (from, to) = edge_endpoints(e);
        if from.trim().is_empty() || to.trim().is_empty() {
            read_only = true;
            problems.push(format!("edge \"{}\" has no endpoints, so Zephyr will not write it", names[i]));
        } else if !ids.contains(from.as_str()) || !ids.contains(to.as_str()) {
            read_only = true;
            problems.push(format!("edge \"{}\" points at a node that is not on the canvas", names[i]));
        }
        if let Some(label) = &e.label {
            if label.chars().count() > MAX_CANVAS_LABEL {
                read_only = true;
                problems.push(format!(
                    "edge \"{}\" has a label of {} characters (max {MAX_CANVAS_LABEL})",
                    names[i],
                    label.chars().count()
                ));
            }
        }
        if e.id.trim().is_empty() {
            // An edge needs an id to be selectable. Naming one adds a key, drops none.
            problems.push(format!("edge {i} has no id, so Zephyr names it \"{}\"", names[i]));
        }
    }
    Ok((problems, read_only))
}

/// Open a canvas: the document exactly as the file holds it, the version it was
/// read at, and every problem Zephyr found. Geometry is never clamped here; the
/// view may clamp what it draws, the file keeps what it says.
pub(crate) fn read_canvas_at(path: String) -> Result<CanvasRead, String> {
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_CANVAS_BYTES {
        return Err(format!("Canvas file is too large ({} bytes, max {MAX_CANVAS_BYTES})", bytes.len()));
    }
    let text = String::from_utf8(bytes.clone()).map_err(|_| {
        format!(
            "{} is not UTF-8 text",
            Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(path.clone())
        )
    })?;
    let mut doc: CanvasDoc = serde_json::from_str(&text).map_err(|e| {
        format!(
            "{} is not a canvas file: {e}",
            Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(path.clone())
        )
    })?;
    // A node with no `type` is a text node by the shape every tool writes; saying
    // so is honest, and the type Zephyr writes back is the one it read.
    let mut missing_type = Vec::new();
    for n in doc.nodes.iter_mut() {
        if n.kind.trim().is_empty() {
            let id = n.id.trim().to_string();
            missing_type.push(format!("node \"{id}\" has no type, so Zephyr reads it as text"));
            n.kind = "text".to_string();
        }
    }
    let (problems, read_only) = inspect_canvas(&doc)?;
    // Edges without an id still need one to be selectable; the problems say it happened.
    let names = edge_ids(&doc.edges);
    for (e, name) in doc.edges.iter_mut().zip(names) {
        e.id = name;
    }
    Ok(CanvasRead {
        doc,
        revision: revision_of(&bytes),
        read_only,
        problems: missing_type.into_iter().chain(problems).collect(),
        bytes: bytes.len(),
    })
}

/// Serialize a candidate document, refusing anything Zephyr could not reopen.
pub(crate) fn serialize_canvas(doc: &CanvasDoc) -> Result<String, String> {
    let (problems, read_only) = inspect_canvas(doc)?;
    if read_only {
        return Err(problems
            .first()
            .map(|p| format!("Zephyr cannot write this board safely: {p}"))
            .unwrap_or_else(|| "unsupported canvas".to_string()));
    }
    serde_json::to_string_pretty(doc).map_err(|e| e.to_string())
}

/// Write a canvas only while the disk still holds `expected`, and only after the
/// candidate has been checked. An oversized candidate is rejected before the
/// original is touched; nothing is ever truncated to fit.
pub(crate) fn save_canvas_doc(
    vault: &Path,
    state: &AppState,
    path: &Path,
    doc: CanvasDoc,
    expected: Option<&str>,
) -> Result<WriteOutcome, String> {
    let json = serialize_canvas(&doc)?;
    if json.len() > MAX_CANVAS_BYTES {
        return Err(format!(
            "this canvas would be {} bytes (max {MAX_CANVAS_BYTES}); Zephyr did not write it",
            json.len()
        ));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    save_locked(vault, &state.store, path, &json, expected)
}

pub(crate) fn list_canvas_in(root: &Path) -> Result<Vec<CanvasEntry>, String> {
    if !root.is_dir() {
        return Err(format!("Not a directory: {}", root.display()));
    }
    let mut out = Vec::new();
    for path in collect_canvas_files(root) {
        out.push(CanvasEntry {
            name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            path: path.to_string_lossy().to_string(),
            size: path.metadata().map(|m| m.len()).unwrap_or(0) as usize,
            mtime_ms: mtime_ms(&path),
        });
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    Ok(out)
}
