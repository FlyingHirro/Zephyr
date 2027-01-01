use super::*;

/// B111: a crafted canvas with absurd nesting is refused, not fatal. serde_json
/// 1.0.157 enforces the nesting limit that RUSTSEC-2026-0650 let a crafted file
/// bypass, so the stack overflow becomes an ordinary parse error.
#[test]
fn a_deeply_nested_canvas_is_refused_not_fatal() {
    let root = temp_vault("b111");
    let path = root.join("Deep.canvas");
    let deep = format!("{}{}", "[".repeat(10000), "]".repeat(10000));
    fs::write(&path, format!(r#"{{"nodes":[],"edges":[],"x":{deep}}}"#)).unwrap();
    let out = read_canvas_at(path.to_string_lossy().to_string());
    assert!(out.is_err(), "the crafted canvas is refused, not parsed: {out:?}");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn canvas_read_keeps_the_file_as_it_is_and_names_unnamed_edges() {
    let root = temp_vault("canvas-read");
    let path = root.join("Board.canvas");
    fs::write(
        &path,
        r#"{"canvas":"1.0","nodes":[{"id":"a","type":"shape","shape":"hexagon","x":1e9,"y":-1e9,"width":5000,"height":4,"text":"decide","color":"2","zephyrNote":"keep me"},{"id":"b","type":"link","x":10,"y":20,"width":160,"height":50,"link":"welcome.md"},{"id":"c","type":"file","file":"Notes/Beta.md","x":0,"y":0,"width":120,"height":60},{"id":"d","type":"group","x":-40,"y":-40,"width":600,"height":300,"label":"Plan","group":"b"}],"edges":[{"id":"","fromNode":"a","toNode":"b","label":"go","suggestedStyle":3}]}"#,
    )
    .unwrap();
    let read = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
    assert!(!read.read_only, "supported shapes and types were flagged: {:?}", read.problems);
    assert_eq!(read.revision, revision_of(fs::read(&path).unwrap().as_slice()));
    assert_eq!(read.doc.canvas_hint().as_deref(), Some("1.0"));
    assert_eq!(read.doc.nodes.len(), 4);
    // Geometry is not clamped on the way in: the file keeps what it says.
    assert_eq!(read.doc.nodes[0].x, 1e9);
    assert_eq!(read.doc.nodes[0].width, 5000.0);
    assert_eq!(read.doc.nodes[0].shape.as_deref(), Some("hexagon"));
    assert_eq!(read.doc.nodes[0].extra.get("zephyrNote").and_then(|v| v.as_str()), Some("keep me"));
    assert_eq!(read.doc.nodes[2].file.as_deref(), Some("Notes/Beta.md"));
    assert_eq!(read.doc.nodes[3].kind, "group");
    assert_eq!(read.doc.nodes[0].text.as_deref(), Some("decide"));
    assert_eq!(read.doc.nodes[1].text, None, "a node with no text does not gain one");
    assert_eq!(edge_endpoints(&read.doc.edges[0]), ("a".to_string(), "b".to_string()));
    assert_eq!(read.doc.edges[0].from_node.as_deref(), Some("a"), "the file's own spelling is kept");
    assert_eq!(read.doc.edges[0].from_id, None);
    assert_eq!(read.doc.edges[0].extra.get("suggestedStyle").and_then(|v| v.as_i64()), Some(3));
    assert_eq!(read.doc.edges[0].id, "e0");
    assert_eq!(read.problems, vec!["edge 0 has no id, so Zephyr names it \"e0\"".to_string()]);

    // Writing the same document back keeps every field, including the unknown ones.
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    let wrote = save_canvas_doc(&vault, &state, &path, read.doc.clone(), Some(&read.revision)).unwrap();
    assert_eq!(wrote.status, "saved");
    let again = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
    assert!(!again.read_only, "a board Zephyr wrote itself was unreadable: {:?}", again.problems);
    assert_eq!(again.doc.nodes.len(), 4);
    assert_eq!(again.doc.nodes[0].x, 1e9);
    assert_eq!(again.doc.nodes[0].extra.get("zephyrNote").and_then(|v| v.as_str()), Some("keep me"));
    assert_eq!(again.doc.nodes[0].shape.as_deref(), Some("hexagon"));
    assert_eq!(again.doc.nodes[3].kind, "group");
    assert_eq!(again.doc.edges[0].from_node.as_deref(), Some("a"));
    assert_eq!(again.doc.edges[0].from_id, None);
    assert_eq!(again.doc.edges[0].extra.get("suggestedStyle").and_then(|v| v.as_i64()), Some(3));
    assert_eq!(again.doc.canvas_hint().as_deref(), Some("1.0"));
    fs::remove_dir_all(&root).ok();
}

#[test]
fn an_unsupported_canvas_opens_read_only_and_is_never_written_back() {
    let root = temp_vault("canvas-readonly");
    let path = root.join("Alien.canvas");
    let long = "a very long text that Zephyr would otherwise shorten";
    let original = format!(
        r#"{{"nodes":[{{"id":"a","type":"mindmap","x":0,"y":0,"width":100,"height":40}},{{"id":"b","type":"shape","shape":"star","x":10,"y":10,"width":80,"height":40,"text":"{long}"}}],"edges":[]}}"#
    );
    fs::write(&path, &original).unwrap();
    let read = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert_eq!(read.problems.len(), 2, "{:?}", read.problems);
    assert!(read.problems[0].contains("mindmap"));
    assert!(read.problems[1].contains("star"));
    // Nothing Zephyr does not understand gets clamped or dropped on the way in.
    assert_eq!(read.doc.nodes[1].text.as_deref(), Some(long));
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    let err = save_canvas_doc(&vault, &state, &path, read.doc.clone(), Some(&read.revision)).unwrap_err();
    assert!(err.contains("cannot write this board"), "{err}");
    assert_eq!(fs::read_to_string(&path).unwrap(), original, "a refused write touched the file");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_broken_canvas_opens_read_only_and_only_unparseable_files_are_refused() {
    let root = temp_vault("canvas-bad");
    // B139/D11: a board Zephyr cannot draw or write losslessly opens
    // read-only with its problems named - it is never refused. Only a file
    // that cannot be parsed or is oversized stays a hard error.
    let dup = root.join("dup.canvas");
    fs::write(&dup, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"a","x":1,"y":1}]}"#).unwrap();
    let read = read_canvas_at(dup.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("another node already uses")), "{:?}", read.problems);

    // Two edges sharing an id would both go on one Delete: read-only, as before.
    let dup_edge = root.join("dup-edge.canvas");
    fs::write(&dup_edge, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"b","x":1,"y":1}],"edges":[{"id":"x","fromId":"a","toId":"b"},{"id":" x ","fromId":"b","toId":"a"}]}"#).unwrap();
    let read = read_canvas_at(dup_edge.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("reuses an id")), "{:?}", read.problems);

    // A generated name never collides with an id another edge already has.
    let named = root.join("named.canvas");
    fs::write(&named, r#"{"nodes":[{"id":"a","x":0,"y":0},{"id":"b","x":1,"y":1}],"edges":[{"id":"e1","fromId":"a","toId":"b"},{"id":"","fromId":"b","toId":"a"}]}"#).unwrap();
    let read = read_canvas_at(named.to_string_lossy().to_string()).unwrap();
    assert_eq!(read.doc.edges[0].id, "e1");
    assert_eq!(read.doc.edges[1].id, "e1-1");
    assert_eq!(read.problems.last().map(String::as_str), Some("edge 1 has no id, so Zephyr names it \"e1-1\""));

    let dangling = root.join("bad.canvas");
    fs::write(&dangling, r#"{"nodes":[{"id":"a","x":0,"y":0}],"edges":[{"id":"e","fromId":"a","toId":"ghost"}]}"#)
        .unwrap();
    let read = read_canvas_at(dangling.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("not on the canvas")), "{:?}", read.problems);

    let linkless = root.join("linkless.canvas");
    fs::write(&linkless, r#"{"nodes":[{"id":"a","type":"link","x":0,"y":0,"link":"   "}]}"#).unwrap();
    let read = read_canvas_at(linkless.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("has no target")), "{:?}", read.problems);

    let fileless = root.join("fileless.canvas");
    fs::write(&fileless, r#"{"nodes":[{"id":"a","type":"file","x":0,"y":0,"width":80,"height":40}]}"#).unwrap();
    let read = read_canvas_at(fileless.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("has no file or url")), "{:?}", read.problems);

    let nameless = root.join("nameless.canvas");
    fs::write(&nameless, r#"{"nodes":[{"id":"   ","x":0,"y":0}]}"#).unwrap();
    let read = read_canvas_at(nameless.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("has no id")), "{:?}", read.problems);

    let edgeless = root.join("edgeless.canvas");
    fs::write(&edgeless, r#"{"nodes":[{"id":"a","x":0,"y":0}],"edges":[{"id":"e"}]}"#).unwrap();
    let read = read_canvas_at(edgeless.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("has no endpoints")), "{:?}", read.problems);

    let huge = root.join("huge.canvas");
    let junk = "x".repeat(MAX_CANVAS_BYTES + 1);
    fs::write(&huge, format!("{{\"nodes\":[],\"junk\":\"{junk}\"}}")).unwrap();
    assert!(read_canvas_at(huge.to_string_lossy().to_string()).unwrap_err().contains("too large"));

    let many = root.join("many.canvas");
    let mut node_json = String::new();
    for i in 0..MAX_CANVAS_NODES + 1 {
        if i > 0 {
            node_json.push(',');
        }
        node_json.push_str(&format!("{{\"id\":\"n{i}\",\"x\":0,\"y\":0}}"));
    }
    fs::write(&many, format!("{{\"nodes\":[{node_json}],\"edges\":[]}}")).unwrap();
    let read = read_canvas_at(many.to_string_lossy().to_string()).unwrap();
    assert!(read.read_only);
    assert!(read.problems.iter().any(|p| p.contains("max")), "{:?}", read.problems);

    // A candidate too big to write is refused before the original is touched.
    let board = root.join("Board.canvas");
    fs::write(&board, r#"{"nodes":[{"id":"a","x":0,"y":0,"width":100,"height":40,"text":"small"}],"edges":[]}"#)
        .unwrap();
    let before = fs::read_to_string(&board).unwrap();
    // A node with no `type` is read as text, and said to be.
    let opened = read_canvas_at(board.to_string_lossy().to_string()).unwrap();
    assert!(!opened.read_only);
    assert_eq!(opened.problems, vec!["node \"a\" has no type, so Zephyr reads it as text".to_string()]);
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    let mut fat = read_canvas_at(board.to_string_lossy().to_string()).unwrap().doc;
    fat.nodes[0].text = Some("z".repeat(MAX_CANVAS_TEXT));
    for i in 1..MAX_CANVAS_NODES {
        fat.nodes.push(CanvasNode {
            id: format!("n{i}"),
            kind: "text".to_string(),
            x: 0.0,
            y: 0.0,
            width: 100.0,
            height: 40.0,
            text: Some("z".repeat(MAX_CANVAS_TEXT)),
            ..CanvasNode::default()
        });
    }
    let err = save_canvas_doc(&vault, &state, &board, fat, None).unwrap_err();
    assert!(err.contains("did not write it"), "{err}");
    assert_eq!(fs::read_to_string(&board).unwrap(), before, "an oversized canvas clobbered the file");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_web_link_board_opens_and_zephyr_writes_it_back() {
    let root = temp_vault("canvas-web");
    let path = root.join("Web.canvas");
    // B139: the standard web-link card - `url`, not Zephyr's own `link` -
    // used to stop the whole board from opening.
    fs::write(&path, r#"{"nodes":[{"id":"a","type":"link","url":"https://example.com","x":0,"y":0,"width":200,"height":60,"text":"web"}],"edges":[]}"#).unwrap();
    let read = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
    assert!(!read.read_only, "{:?}", read.problems);
    assert!(read.problems.is_empty(), "{:?}", read.problems);
    assert_eq!(read.doc.nodes[0].url.as_deref(), Some("https://example.com"));
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    let wrote = save_canvas_doc(&vault, &state, &path, read.doc.clone(), Some(&read.revision)).unwrap();
    assert_eq!(wrote.status, "saved");
    let again = read_canvas_at(path.to_string_lossy().to_string()).unwrap();
    assert!(!again.read_only, "{:?}", again.problems);
    assert_eq!(again.doc.nodes[0].url.as_deref(), Some("https://example.com"), "the url did not survive the write");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_new_edge_is_spelled_the_spec_way_on_disk() {
    // B140: an edge Zephyr draws carries fromNode/toNode - the JSON Canvas
    // spelling - while a file's own spelling round-trips untouched.
    let doc: CanvasDoc = serde_json::from_str(
        r#"{"nodes":[{"id":"a","type":"text","x":0,"y":0,"width":80,"height":40},{"id":"b","type":"text","x":100,"y":0,"width":80,"height":40}],"edges":[{"id":"e1","fromId":"a","toId":"b"}]}"#,
    ).unwrap();
    let json = serialize_canvas(&doc).unwrap();
    assert!(json.contains("\"fromId\": \"a\""), "the file's own spelling changed: {json}");
    assert!(!json.contains("fromNode"), "{json}");
    let mut spec = doc.clone();
    let e = &mut spec.edges[0];
    e.from_id = None;
    e.to_id = None;
    e.from_node = Some("a".to_string());
    e.to_node = Some("b".to_string());
    let json = serialize_canvas(&spec).unwrap();
    assert!(json.contains("\"fromNode\": \"a\""), "{json}");
    assert!(!json.contains("fromId"), "{json}");
}

#[test]
fn list_canvas_finds_canvas_files_and_skips_junk_dirs() {
    let root = temp_vault("canvas-list");
    write(&root.join("Board.canvas"), r#"{"nodes":[],"edges":[]}"#);
    write(&root.join("sub").join("other.canvas"), r#"{"nodes":[],"edges":[]}"#);
    write(&root.join(".trash").join("Junk.canvas"), r#"{"nodes":[],"edges":[]}"#);
    write(&root.join("UPPER.CANVAS"), r#"{"nodes":[],"edges":[]}"#);
    write(&root.join("note.md"), "not a canvas");
    let entries = list_canvas_in(&root).unwrap();
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["Board.canvas", "other.canvas", "UPPER.CANVAS"]);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_new_canvas_is_checked_before_it_is_written() {
    let root = temp_vault("create-canvas");
    let state = vault_state(&root);
    let board = root.canonicalize().unwrap().join("Board.canvas");
    let dangling: CanvasDoc = serde_json::from_value(serde_json::json!({
        "canvas": "1.0",
        "meta": { "title": "mine" },
        "nodes": [{ "id": "a", "type": "text", "x": 0, "y": 0, "width": 80, "height": 40, "text": "hi" }],
        "edges": [{ "id": "e", "fromNode": "a", "toNode": "ghost" }],
    }))
    .unwrap();
    assert!(create_canvas_at(&state, &board, dangling).is_err());
    assert!(!board.exists(), "an invalid board was written anyway");

    let good: CanvasDoc = serde_json::from_value(serde_json::json!({
        "canvas": "1.0",
        "meta": { "title": "mine" },
        "nodes": [{ "id": "a", "type": "text", "x": 0, "y": 0, "width": 80, "height": 40, "text": "hi" }],
        "edges": [],
    }))
    .unwrap();
    assert_eq!(create_canvas_at(&state, &board, good.clone()).unwrap().status, "created");
    let text = fs::read_to_string(&board).unwrap();
    assert!(text.contains("\"title\": \"mine\""), "top-level metadata was dropped: {text}");
    assert!(create_canvas_at(&state, &board, good).is_err(), "a second create is not an overwrite");
    fs::remove_dir_all(&root).ok();
}
