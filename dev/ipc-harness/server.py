"""Dev-only IPC harness for Zephyr's frontend (not part of the app build).

Serves src/ over HTTP with a window.__TAURI__ stub whose invoke() calls are
handled by a Python mirror of src-tauri/src/lib.rs (same ordering, scoring,
link resolution, task toggling and cache freshness rules). Lets the real
frontend be exercised in a browser without the native folder picker.

    python dev/ipc-harness/server.py    # http://127.0.0.1:8123/index.html
Env: ZEPHYR_VAULT (vault returned by open_vault), ZEPHYR_PORT.
Like lib.rs, every path argument must lie inside that vault.
"""
import base64
import json
import math
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

SRC = Path(__file__).resolve().parents[2] / "src"
VAULT = Path(os.environ.get("ZEPHYR_VAULT", SRC.parent / "examples" / "vault"))
PORT = int(os.environ.get("ZEPHYR_PORT", "8123"))

# .attachments holds pasted images: they belong to a note, not to the tree.
IGNORED_DIRS = {"node_modules", ".git", ".obsidian", ".trash", ".attachments"}
MAX_SEARCH_FILES = 60
MAX_MATCHES_PER_FILE = 6
HEADINGS_CAP = 64
MAX_CANVAS_NODES = 300
MAX_CANVAS_EDGES = 600
MAX_CANVAS_BYTES = 512_000
MAX_CANVAS_TEXT = 2000
MAX_CANVAS_LABEL = 120
CANVAS_SHAPES = {"rounded", "square", "diamond", "ellipse"}
# Attachments, the database view and the graph layout, same ceilings as lib.rs.
ATTACHMENT_DIR = ".attachments"
MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024
MAX_ASSET_BYTES = 4 * 1024 * 1024
MAX_ATTACHMENT_NAME = 60
MAX_META_FIELDS = 24
META_FIELD_CHARS = 140
MAX_GRAPH_NODES = 4000
MAX_GRAPH_EDGES = 8000
GRAPH_CELL = 200.0
GRAPH_REPULSION_RANGE2 = GRAPH_CELL * GRAPH_CELL

state = {"index": None, "dirty": False, "meta": None, "graph": None, "watched": None}
# RLock, not Lock: do_POST holds this while dispatching, and index_for() takes
# it again on the same thread (vault_index / get_backlinks) — a plain Lock
# would deadlock there.
lock = threading.RLock()


def now_ms() -> int:
    return int(time.time() * 1000)


def mtime_ms(path: Path) -> int:
    try:
        return int(path.stat().st_mtime * 1000)
    except OSError:
        return 0


def trim_md(s: str) -> str:
    while s.endswith(".md"):
        s = s[:-3]
    return s


def collect_md_files(root: Path) -> list[Path]:
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORED_DIRS]
        for f in filenames:
            if f.lower().endswith(".md"):
                out.append(Path(dirpath) / f)
    return out


def extract_links(content: str) -> list[str]:
    out = []
    cursor = 0
    while True:
        pos = content.find("[[", cursor)
        if pos < 0:
            break
        start = pos + 2
        end = content.find("]]", start)
        if end < 0:
            break
        raw = content[start:end]
        name = raw.split("|")[0].split("#")[0].strip()
        if name:
            out.append(name)
        cursor = end + 2
    return out


def extract_headings(content: str) -> list[str]:
    out = []
    for line in content.splitlines():
        trimmed = line.lstrip()
        if not trimmed.startswith("#"):
            continue
        hashes = len(trimmed) - len(trimmed.lstrip("#"))
        rest = trimmed[hashes:]
        if not rest.startswith(" ") and not rest.startswith("\t"):
            continue
        text = rest.strip()
        if text:
            out.append(text)
        if len(out) >= HEADINGS_CAP:
            break
    return out


def extract_tasks(content: str, file: str, file_name: str) -> list[dict]:
    out = []
    for i, line in enumerate(content.splitlines()):
        indent = len(line) - len(line.lstrip())
        body = line.lstrip()
        rest = None
        for prefix in ("- [", "* [", "+ [", "["):
            if body.startswith(prefix):
                rest = body[len(prefix):]
                break
        if rest is None:
            continue
        if rest.startswith("x]") or rest.startswith("X]"):
            done, tail = True, rest[2:]
        elif rest.startswith(" ]"):
            done, tail = False, rest[2:]
        else:
            continue
        out.append({"file": file, "file_name": file_name, "line": i + 1,
                    "text": tail.strip(), "done": done, "indent": indent,
                    "due": extract_due(tail)})
    return out


def extract_due(text: str):
    """Mirror of lib.rs extract_due: the 📅 token, but only a real YYYY-MM-DD."""
    chars = list(text)
    try:
        at = chars.index("\N{CALENDAR}")
    except ValueError:
        return None
    i = at + 1
    while i < len(chars) and chars[i].isspace():
        i += 1
    start = i
    while i < len(chars) and not chars[i].isspace():
        i += 1
    return valid_date("".join(chars[start:i]))


def valid_date(raw: str):
    parts = raw.split("-")
    if len(parts) == 3 and len(parts[0]) == 4 and len(parts[1]) == 2 and len(parts[2]) == 2 \
            and all(p and all(c.isdigit() for c in p) for p in parts):
        return raw
    return None


def has_checkbox(line: str) -> bool:
    trimmed = line.lstrip()
    return trimmed.startswith(("- [", "* [", "+ [")) and \
        ("[ ]" in trimmed or "[x]" in trimmed or "[X]" in trimmed)


def strip_due(line: str) -> str:
    chars = list(line)
    try:
        at = chars.index("\N{CALENDAR}")
    except ValueError:
        return line.rstrip()
    i = at + 1
    while i < len(chars) and chars[i].isspace():
        i += 1
    while i < len(chars) and not chars[i].isspace():
        i += 1
    return "".join(chars[:at] + chars[i:]).rstrip()


def set_task_due_line(line: str, due) -> bool:
    """Mirror of lib.rs set_task_due_line: rewrite, add or clear the 📅 token."""
    if not has_checkbox(line):
        return False
    base = strip_due(line)
    return f"{base} \N{CALENDAR} {due}" if due is not None else base


def _lines(text: str) -> list[str]:
    # Rust's str::lines(): split on \n, drop one trailing \r, no final empty line.
    parts = text.split("\n")
    if parts and parts[-1] == "":
        parts.pop()
    return [p[:-1] if p.endswith("\r") else p for p in parts]


def split_frontmatter(content: str):
    """Mirror of lib.rs split_frontmatter: (frontmatter or None, body)."""
    text = content[1:] if content.startswith("\ufeff") else content
    if text.startswith("---\n"):
        after = text[4:]
    elif text.startswith("---\r\n"):
        after = text[5:]
    else:
        return None, content
    # Like Rust's split_inclusive('\n'): every line keeps its newline.
    pieces = after.split("\n")
    lines = [p + "\n" for p in pieces[:-1]] + ([pieces[-1]] if pieces[-1] else [])
    offset = 0
    for line in lines:
        if line.rstrip() in ("---", "..."):
            return after[:offset], after[offset + len(line):]
        offset += len(line)
    return None, content


def _tag_char(c: str) -> bool:
    return c.isalnum() or c in "_-/"


def normalize_tag(raw: str):
    tag = raw.strip().strip("\"'").lstrip("#").strip("/")
    if not tag or not all(_tag_char(c) for c in tag):
        return None
    if all(c.isdigit() or c == "/" for c in tag):
        return None
    return tag.lower()


def frontmatter_tags(frontmatter: str) -> list[str]:
    out, in_list = [], False
    for line in _lines(frontmatter):
        if in_list:
            item = line.lstrip()
            if item.startswith("-"):
                tag = normalize_tag(item[1:])
                if tag:
                    out.append(tag)
                continue
            if not item:
                continue
            in_list = False
        if line.startswith((" ", "\t")) or ":" not in line:
            continue
        key, value = line.split(":", 1)
        if key.strip().lower() not in ("tags", "tag"):
            continue
        value = value.strip()
        if not value:
            in_list = True
            continue
        if value.startswith("[") and value.endswith("]"):
            value = value[1:-1]
        for part in value.replace(",", " ").replace("\t", " ").split(" "):
            tag = normalize_tag(part)
            if tag:
                out.append(tag)
    return out


def inline_tags(body: str) -> list[str]:
    out, fence = [], None
    for line in _lines(body):
        trimmed = line.lstrip()
        if fence:
            if trimmed.startswith(fence):
                fence = None
            continue
        if trimmed.startswith(("```", "~~~")):
            fence = trimmed[:3]
            continue
        in_code, prev = False, None
        for i, c in enumerate(line):
            if c == "`":
                in_code = not in_code
            elif c == "#" and not in_code and (prev is None or prev.isspace() or prev == "("):
                j = i + 1
                while j < len(line) and _tag_char(line[j]):
                    j += 1
                tag = normalize_tag(line[i + 1:j])
                if tag:
                    out.append(tag)
            prev = c
    return out


def extract_tags(content: str) -> list[str]:
    frontmatter, body = split_frontmatter(content)
    tags = frontmatter_tags(frontmatter) if frontmatter is not None else []
    tags += inline_tags(body)
    return sorted(set(tags))


def scan_note(path: Path):
    try:
        content = path.read_text(encoding="utf-8")
    except OSError:
        return None
    meta = {"path": str(path), "name": path.name,
            "size": len(content.encode("utf-8")), "mtime_ms": mtime_ms(path),
            "words": len(content.split()), "links": extract_links(content),
            "headings": extract_headings(content), "tags": extract_tags(content)}
    return meta, extract_tasks(content, meta["path"], meta["name"])


def relative_key(root: Path, path: str) -> str:
    p = Path(path)
    try:
        rel = p.relative_to(root)
    except ValueError:
        rel = Path(p.name)
    return trim_md(str(rel).replace("\\", "/").lower())


def collect_canvas_files(root: Path) -> list[Path]:
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORED_DIRS]
        for f in filenames:
            if f.lower().endswith(".canvas"):
                out.append(Path(dirpath) / f)
    return out


def normalize_canvas(doc) -> dict:
    """Mirror of lib.rs normalize_canvas: same errors, same clamps."""
    nodes_in = doc.get("nodes") or []
    edges_in = doc.get("edges") or []
    if len(nodes_in) > MAX_CANVAS_NODES:
        raise ValueError(f"Canvas has {len(nodes_in)} nodes (max {MAX_CANVAS_NODES})")
    if len(edges_in) > MAX_CANVAS_EDGES:
        raise ValueError(f"Canvas has {len(edges_in)} edges (max {MAX_CANVAS_EDGES})")

    def coord(v, fallback=0.0):
        if isinstance(v, (int, float)) and math.isfinite(float(v)):
            return float(v)
        return fallback

    ids = set()
    nodes = []
    for raw in nodes_in:
        ident = str(raw.get("id", "")).strip()
        if not ident:
            raise ValueError("Canvas node without an id")
        if ident in ids:
            raise ValueError(f'Duplicate canvas node id "{ident}"')
        ids.add(ident)
        kind = raw.get("type")
        if kind not in ("text", "shape", "link"):
            kind = "text"
        shape = raw.get("shape")
        if shape is not None and shape not in CANVAS_SHAPES:
            shape = "rounded"
        if kind == "shape" and shape is None:
            shape = "rounded"
        link = raw.get("link")
        if kind == "link" and not str(link or "").strip():
            raise ValueError(f'Link node "{ident}" has no target')
        node = {"id": ident, "type": kind,
                "x": max(-8000.0, min(8000.0, coord(raw.get("x")))),
                "y": max(-8000.0, min(8000.0, coord(raw.get("y")))),
                "width": max(60.0, min(1200.0, coord(raw.get("width"), 220.0))),
                "height": max(30.0, min(900.0, coord(raw.get("height"), 60.0)))}
        if kind == "shape":
            node["shape"] = shape
        if kind == "link":
            node["link"] = str(link).strip()
        else:
            node["text"] = str(raw.get("text") or "")[:MAX_CANVAS_TEXT]
        if raw.get("color"):
            node["color"] = raw["color"]
        nodes.append(node)

    edge_ids = set()
    edges = []
    for i, raw in enumerate(edges_in):
        from_id, to_id = str(raw.get("fromId", "")), str(raw.get("toId", ""))
        if from_id not in ids or to_id not in ids:
            raise ValueError(f'Edge "{str(raw.get("id", ""))}" points at a node that is not on the canvas')
        eid = str(raw.get("id") or "").strip() or f"e{i}"
        if eid in edge_ids:
            raise ValueError(f'Duplicate canvas edge id "{eid}"')
        edge_ids.add(eid)
        edge = {"id": eid, "fromId": from_id, "toId": to_id}
        if raw.get("label"):
            edge["label"] = str(raw["label"])[:MAX_CANVAS_LABEL]
        if raw.get("color"):
            edge["color"] = raw["color"]
        edges.append(edge)
    return {"nodes": nodes, "edges": edges}


def build_index(root: Path) -> dict:
    started = time.perf_counter()
    scan_started_ms = now_ms()
    scanned = [pair for pair in (scan_note(p) for p in collect_md_files(root)) if pair]
    scanned.sort(key=lambda pair: pair[0]["name"].lower())

    by_rel, by_name = {}, {}
    for meta, _ in scanned:
        by_rel.setdefault(relative_key(root, meta["path"]), meta["path"])
        by_name.setdefault(trim_md(meta["name"].lower()), meta["path"])

    nodes = [{"id": m["path"], "name": trim_md(m["name"]), "degree": 0, "resolved": True} for m, _ in scanned]
    degree: dict[str, int] = {}
    edges = []
    backlinks: dict[str, list[str]] = {}
    unresolved: dict[str, int] = {}

    for meta, _ in scanned:
        for link in meta["links"]:
            rel = trim_md(link.replace("\\", "/").lower())
            target = by_rel.get(rel) or by_name.get(trim_md(link.lower()))
            if target:
                if target == meta["path"]:
                    continue
                edges.append({"from": meta["path"], "to": target})
                degree[meta["path"]] = degree.get(meta["path"], 0) + 1
                degree[target] = degree.get(target, 0) + 1
                backlinks.setdefault(target, []).append(meta["path"])
            else:
                unresolved[link] = unresolved.get(link, 0) + 1

    for name, count in unresolved.items():
        nodes.append({"id": f"u:{name}", "name": name, "degree": count, "resolved": False})
    for node in nodes:
        node["degree"] = degree.get(node["id"], 0)

    tasks = [t for _, ts in scanned for t in ts]
    tag_counts: dict[str, int] = {}
    for meta, _ in scanned:
        for tag in meta["tags"]:
            tag_counts[tag] = tag_counts.get(tag, 0) + 1
    tags = [{"tag": t, "count": c} for t, c in sorted(tag_counts.items(), key=lambda kv: (-kv[1], kv[0]))]
    return {"root": str(root), "generated_ms": now_ms(), "_scan_started_ms": scan_started_ms,
            "files": [m for m, _ in scanned], "nodes": nodes, "edges": edges,
            "backlinks": backlinks, "tasks": tasks, "tags": tags,
            "stats": {"notes": len(scanned), "words": sum(m["words"] for m, _ in scanned),
                      "bytes": sum(m["size"] for m, _ in scanned), "edges": len(edges),
                      "unresolved": len(unresolved), "tasks": len(tasks),
                      "done_tasks": sum(1 for t in tasks if t["done"]),
                      "tags": len(tags),
                      "rebuild_ms": int((time.perf_counter() - started) * 1000)}}


def is_fresh(root: Path, cached: dict) -> bool:
    if cached["root"] != str(root):
        return False
    count = 0
    for path in collect_md_files(root):
        count += 1
        # Same rule as lib.rs: stamped at or after the scan start means stale.
        if mtime_ms(path) >= cached["_scan_started_ms"]:
            return False
    return count == len(cached["files"])


def index_for(root: Path, force: bool) -> dict:
    with lock:
        cached = state["index"]
        if not force and not state["dirty"] and cached and is_fresh(root, cached):
            return cached
        index = build_index(root)
        state["index"] = index
        state["dirty"] = False
        return index


def folder_of(root: Path, path: str) -> str:
    """Vault-relative parent folder: "Projects", "" for the vault root."""
    try:
        rel = Path(path).relative_to(root)
    except ValueError:
        rel = Path(Path(path).name)
    parent = str(rel.parent).replace("\\", "/")
    return "" if parent == "." else parent


def frontmatter_fields(frontmatter: str) -> list[dict]:
    """Mirror of lib.rs frontmatter_fields: key/value pairs, list items folded in,
    tags left out (the table shows tags as their own column)."""
    entries: list[tuple[str, list[str]]] = []
    for raw in _lines(frontmatter):
        line = raw.rstrip()
        if not line.strip():
            continue
        item = line.lstrip()
        if entries and (item.startswith("-") or line[:1] in (" ", "\t")):
            value = item.lstrip("-").strip()
            if value:
                entries[-1][1].append(value)
            continue
        key, sep, value = line.partition(":")
        if not sep:
            continue
        key = key.strip()
        if not key:
            continue
        entries.append((key, [value.strip()]))
    out = []
    for key, items in entries:
        if key.lower() in ("tags", "tag"):
            continue
        out.append({"key": key, "value": ", ".join(v for v in items if v)[:META_FIELD_CHARS]})
    return out[:MAX_META_FIELDS]


def build_metadata(root: Path, index: dict) -> list[dict]:
    """Mirror of lib.rs build_metadata: one row per note, frontmatter as columns.
    lib.rs scans in chunks on threads; the rows are sorted by name either way, so
    the harness keeps the simple loop."""
    rows = []
    for path in collect_md_files(root):
        try:
            content = path.read_text(encoding="utf-8")
        except OSError:
            continue
        frontmatter, _ = split_frontmatter(content)
        rows.append({"path": str(path), "name": path.name,
                     "folder": folder_of(root, str(path)),
                     "words": len(content.split()), "mtime_ms": mtime_ms(path),
                     "tags": extract_tags(content),
                     "fields": frontmatter_fields(frontmatter) if frontmatter is not None else [],
                     "open_tasks": 0, "done_tasks": 0})
    rows.sort(key=lambda r: r["name"].lower())
    counts: dict[str, tuple[int, int]] = {}
    for task in index["tasks"]:
        open_, done = counts.get(task["file"], (0, 0))
        if task["done"]:
            counts[task["file"]] = (open_, done + 1)
        else:
            counts[task["file"]] = (open_ + 1, done)
    for row in rows:
        open_, done = counts.get(row["path"], (0, 0))
        row["open_tasks"] = open_
        row["done_tasks"] = done
    return rows


def metadata_for(root: Path, force: bool) -> dict:
    """Mirror of lib.rs metadata_for: rows are valid until the index is rescanned."""
    index = index_for(root, force)
    hit = state["meta"]
    if not force and hit and hit["root"] == index["root"] \
            and hit["_scan_started_ms"] == index["_scan_started_ms"]:
        return hit
    cache = {"root": index["root"], "_scan_started_ms": index["_scan_started_ms"],
             "rows": build_metadata(root, index)}
    state["meta"] = cache
    return cache


def cmd_get_folder_metadata(args):
    root = Path(args["root"])
    if not root.is_dir():
        raise ValueError(f"Not a directory: {args['root']}")
    cache = metadata_for(root, bool(args.get("force")))
    want = str(args.get("folder") or "").strip().rstrip("/")
    rows = cache["rows"]
    if want:
        rows = [r for r in rows if r["folder"] == want or r["folder"].startswith(f"{want}/")]
    return {"root": cache["root"], "rows": rows}


def cmd_set_task_due(args):
    raw = args.get("due")
    due = None
    if raw is not None and str(raw).strip():
        cleaned = str(raw).strip().lstrip("\N{CALENDAR}").strip()
        date = valid_date(cleaned)
        if date is None:
            raise ValueError(f"Not a date: {raw}")
        due = date
    path = Path(args["path"])
    lines = path.read_text(encoding="utf-8").splitlines()
    index = max(args["line"] - 1, 0)
    if index >= len(lines):
        raise ValueError("Line not found")
    updated = set_task_due_line(lines[index], due)
    if updated is False:
        raise ValueError("Not a task line")
    lines[index] = updated
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    state["dirty"] = True
    return None


def resolve_note(index: dict, root: Path, ident: str):
    rel = trim_md(ident.replace("\\", "/")).lower()
    stem = trim_md(ident).lower()
    # Like lib.rs: an exact vault path or full path wins over a bare name.
    for f in index["files"]:
        if relative_key(root, f["path"]) == rel or f["path"].lower() == ident.lower():
            return f["path"]
    for f in index["files"]:
        if trim_md(f["name"].lower()) == stem:
            return f["path"]
    return None


def cmd_list_dir(args):
    root = Path(args["dir"])
    if not root.is_dir():
        raise ValueError(f"Not a directory: {args['dir']}")
    entries = []
    for p in root.iterdir():
        if p.name in IGNORED_DIRS:
            continue
        is_dir = p.is_dir()
        if not is_dir and not p.name.lower().endswith(".md"):
            continue
        entries.append({"name": p.name, "path": str(p), "is_dir": is_dir, "children": []})
    entries.sort(key=lambda e: (0 if e["is_dir"] else 1, e["name"].lower()))
    return entries


def cmd_read_file(args):
    return Path(args["path"]).read_text(encoding="utf-8")


def cmd_write_file(args):
    path = Path(args["path"])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(args.get("content", ""), encoding="utf-8")
    state["dirty"] = True
    return None


def cmd_delete_file(args):
    Path(args["path"]).unlink()
    state["dirty"] = True
    return None


def cmd_create_file(args):
    path = Path(args["path"])
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        raise ValueError("File already exists")
    path.write_text(args.get("content") or "", encoding="utf-8")
    state["dirty"] = True
    return None


def cmd_search_files(args):
    root = Path(args["root"])
    if not root.is_dir():
        raise ValueError("Not a directory")
    needle = args["query"].lower()
    results = []
    for path in collect_md_files(root):
        try:
            content = path.read_text(encoding="utf-8")
        except OSError:
            continue
        matches = []
        score = 0
        for i, line in enumerate(content.splitlines()):
            if needle in line.lower():
                score += 1
                if len(matches) < MAX_MATCHES_PER_FILE:
                    matches.append({"line": i + 1, "text": line.strip()[:160]})
        if needle in path.name.lower():
            score += 20
        if score:
            results.append({"file": str(path), "name": path.name, "score": score, "matches": matches})
    results.sort(key=lambda r: (-r["score"], r["name"]))
    return results[:MAX_SEARCH_FILES]


def cmd_vault_index(args):
    root = Path(args["root"])
    if not root.is_dir():
        raise ValueError(f"Not a directory: {args['root']}")
    index = index_for(root, bool(args.get("force")))
    # lib.rs marks scan_started_ms #[serde(skip)]: keep it off the wire here too.
    return {k: v for k, v in index.items() if not k.startswith("_")}


def cmd_get_backlinks(args):
    root = Path(args["root"])
    if not root.is_dir():
        raise ValueError(f"Not a directory: {args['root']}")
    index = index_for(root, False)
    target = resolve_note(index, root, args["filename"])
    if not target:
        return []
    return index["backlinks"].get(target, [])


def cmd_rename_note(args):
    name = (args.get("newName") or args.get("new_name") or "").strip()
    if not name:
        raise ValueError("Empty name")
    # An explicit extension is kept (Board.canvas stays a canvas); a bare name
    # defaults to .md, same as lib.rs.
    name = name if "." in name else f"{name}.md"
    if "/" in name or "\\" in name:
        raise ValueError("Name must not contain path separators")
    old = Path(args["path"])
    target = old.parent / name
    if target == old:
        return str(old)
    if target.exists():
        raise ValueError(f"A note named {name} already exists")
    old.rename(target)
    state["dirty"] = True
    return str(target)


def cmd_read_canvas(args):
    path = Path(args["path"])
    raw = path.read_text(encoding="utf-8")
    if len(raw) > MAX_CANVAS_BYTES:
        raise ValueError(f"Canvas file is too large ({len(raw)} bytes, max {MAX_CANVAS_BYTES})")
    try:
        doc = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{path.name} is not a canvas file: {exc}") from exc
    return normalize_canvas(doc)


def cmd_write_canvas(args):
    doc = normalize_canvas(args.get("doc") or {})
    path = Path(args["path"])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, indent=2), encoding="utf-8")
    state["dirty"] = True
    return None


def cmd_list_canvas(args):
    root = Path(args["root"])
    if not root.is_dir():
        raise ValueError(f"Not a directory: {args['root']}")
    entries = [{"name": p.name, "path": str(p), "size": p.stat().st_size,
                "mtime_ms": mtime_ms(p)} for p in collect_canvas_files(root)]
    entries.sort(key=lambda e: e["name"].lower())
    return entries


def cmd_toggle_task(args):
    path = Path(args["path"])
    lines = path.read_text(encoding="utf-8").splitlines()
    line = args["line"] - 1
    if line < 0 or line >= len(lines):
        raise ValueError("Line not found")
    text = lines[line]
    if "[ ]" in text:
        lines[line] = text.replace("[ ]", "[x]")
    elif "[x]" in text or "[X]" in text:
        lines[line] = text.replace("[x]", "[ ]").replace("[X]", "[ ]")
    else:
        raise ValueError("Not a task line")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    state["dirty"] = True
    return None


def mime_for(name, bytes_: bytes) -> str:
    ext = Path(name).suffix.lower()[1:] if name else ""
    known = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
             "gif": "image/gif", "webp": "image/webp", "svg": "image/svg+xml",
             "pdf": "application/pdf", "bmp": "image/bmp"}
    if ext in known:
        return known[ext]
    if bytes_[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if bytes_[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if bytes_[:4] == b"GIF8":
        return "image/gif"
    if bytes_[:4] == b"RIFF" and bytes_[8:12] == b"WEBP":
        return "image/webp"
    if bytes_[:2] == b"BM":
        return "image/bmp"
    if bytes_[:4] == b"%PDF":
        return "application/pdf"
    if bytes_[:4] == b"<svg" or bytes_[:5] == b"<?xml":
        return "image/svg+xml"
    return "application/octet-stream"


def safe_attachment_name(raw: str, mime: str) -> str:
    base = Path(raw).name
    cleaned = "".join(c if c.isalnum() or c in ".-_" else "-" for c in base).strip("-_")
    stem = cleaned if cleaned.strip(".") else "paste"
    short = stem[:MAX_ATTACHMENT_NAME]
    if "." in short:
        return short
    suffix = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif",
              "image/webp": "webp", "image/svg+xml": "svg", "image/bmp": "bmp",
              "application/pdf": "pdf"}.get(mime, "bin")
    return f"{short}.{suffix}"


def timestamp_stamp() -> str:
    secs = int(time.time())
    days, clock = divmod(secs, 86400)
    # Howard Hinnant's civil-from-days, spelled the same way as lib.rs.
    z = days + 719468
    era = z // 146097
    doe = z - era * 146097
    yoe = (doe - doe // 1460 + doe // 36524 - doe // 146096) // 365
    y = yoe + era * 400
    doy = doe - (365 * yoe + yoe // 4 - yoe // 100 + yoe // 400)
    mp = (5 * doy + 2) // 153
    day = doy - (153 * mp + 2) // 5 + 1
    month = mp + 3 if mp < 10 else mp - 9
    year = y + 1 if month <= 2 else y
    return f"{year:04}-{month:02}-{day:02}-{clock // 3600:02d}{(clock % 3600) // 60:02d}{clock % 60:02d}"


def cmd_save_attachment(args):
    note = Path(args["note"])
    raw = str(args.get("data") or "")
    try:
        bytes_ = base64.b64decode(raw, validate=True)
    except Exception as exc:
        raise ValueError("Not base64") from exc
    if not bytes_:
        raise ValueError("Nothing to save")
    if len(bytes_) > MAX_ATTACHMENT_BYTES:
        raise ValueError(f"Attachment is {len(bytes_)} bytes (max {MAX_ATTACHMENT_BYTES})")
    mime = mime_for(args.get("name"), bytes_)
    stem = safe_attachment_name(str(args.get("name") or "paste"), mime)
    stamp = timestamp_stamp()
    directory = note.parent / ATTACHMENT_DIR
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{stamp}-{stem}"
    attempt = 1
    while target.exists():
        if attempt > 100:
            raise ValueError("Too many attachments already named like this")
        target = directory / f"{stamp}-{stem}-{attempt}"
        attempt += 1
    target.write_bytes(bytes_)
    return {"rel": f"{ATTACHMENT_DIR}/{target.name}", "mime": mime,
            "bytes": len(bytes_), "path": str(target)}


def cmd_read_asset(args):
    path = Path(args["path"])
    try:
        bytes_ = path.read_bytes()
    except OSError as exc:
        raise ValueError(str(exc)) from exc
    if len(bytes_) > MAX_ASSET_BYTES:
        raise ValueError(f"Asset is {len(bytes_)} bytes (max {MAX_ASSET_BYTES})")
    return {"data": base64.b64encode(bytes_).decode("ascii"),
            "mime": mime_for(str(path), bytes_), "bytes": len(bytes_)}


class GraphSim:
    """Mirror of lib.rs GraphSim: positions, velocities, flat edges, cooling alpha.
    lib.rs runs the passes on rayon; the numbers are the same either way, because a
    node's force reads only positions and each node writes its own velocity."""

    def __init__(self, ids: list[str], flat_edges: list[int]):
        if len(ids) > MAX_GRAPH_NODES:
            raise ValueError(f"Graph has {len(ids)} nodes (max {MAX_GRAPH_NODES})")
        if len(flat_edges) > MAX_GRAPH_EDGES * 2:
            raise ValueError("Graph has too many edges")
        n = len(ids)
        self.ids = ids
        self.pos = []
        for i in range(n):
            f = float(i)
            self.pos.append(f % 7.0 * 8.0 - 24.0 + math.cos(f) * 60.0)
            self.pos.append(f % 5.0 * 9.0 - 22.0 + math.sin(f) * 60.0)
        self.vel = [0.0] * (n * 2)
        self.alpha = 1.0
        self.anchor = (0.0, 0.0)
        self.hold = None
        pairs = zip(flat_edges[0::2], flat_edges[1::2])
        self.edges = [(a, b) for a, b in pairs if a < n and b < n and a != b]


def sim_step(sim: GraphSim) -> dict:
    n = len(sim.ids)
    if n == 0:
        sim.alpha = 0.0
        return {"positions": [], "alpha": 0.0}
    alpha = max(sim.alpha, 0.02)
    cells: dict[tuple[int, int], list[int]] = {}
    for i in range(n):
        key = (math.floor(sim.pos[2 * i] / GRAPH_CELL), math.floor(sim.pos[2 * i + 1] / GRAPH_CELL))
        cells.setdefault(key, []).append(i)
    for i in range(n):
        x = sim.pos[2 * i]
        y = sim.pos[2 * i + 1]
        key = (math.floor(x / GRAPH_CELL), math.floor(y / GRAPH_CELL))
        fx = fy = 0.0
        for dx in range(-1, 2):
            for dy in range(-1, 2):
                group = cells.get((key[0] + dx, key[1] + dy))
                if not group:
                    continue
                for j in group:
                    if j == i:
                        continue
                    ddx = x - sim.pos[2 * j]
                    ddy = y - sim.pos[2 * j + 1]
                    d2 = ddx * ddx + ddy * ddy
                    if d2 > GRAPH_REPULSION_RANGE2:
                        continue
                    if d2 < 1.0:
                        d2 = 1.0
                        ddx, ddy = 1.0, 0.5
                    force = (2600.0 / d2) * alpha
                    d = math.sqrt(d2)
                    fx += (ddx / d) * force
                    fy += (ddy / d) * force
        sim.vel[2 * i] += fx
        sim.vel[2 * i + 1] += fy
    for a, b in sim.edges:
        dx = sim.pos[2 * b] - sim.pos[2 * a]
        dy = sim.pos[2 * b + 1] - sim.pos[2 * a + 1]
        d = max(math.sqrt(dx * dx + dy * dy), 1.0)
        force = ((d - 78.0) / d) * 0.12 * alpha
        sim.vel[2 * a] += dx * force
        sim.vel[2 * a + 1] += dy * force
        sim.vel[2 * b] -= dx * force
        sim.vel[2 * b + 1] -= dy * force
    ax, ay = sim.anchor
    for i in range(n):
        sim.vel[2 * i] += (ax - sim.pos[2 * i]) * 0.0016 * alpha
        sim.vel[2 * i + 1] += (ay - sim.pos[2 * i + 1]) * 0.0016 * alpha
        sim.pos[2 * i] += max(-14.0, min(14.0, sim.vel[2 * i]))
        sim.pos[2 * i + 1] += max(-14.0, min(14.0, sim.vel[2 * i + 1]))
        sim.vel[2 * i] *= 0.55
        sim.vel[2 * i + 1] *= 0.55
    if sim.hold is not None:
        i, x, y = sim.hold
        if i < n:
            sim.pos[2 * i] = x
            sim.pos[2 * i + 1] = y
            sim.vel[2 * i] = 0.0
            sim.vel[2 * i + 1] = 0.0
    sim.alpha = max(sim.alpha * 0.94, 0.12) if sim.hold is not None else sim.alpha * 0.94
    return {"positions": list(sim.pos), "alpha": sim.alpha}


def cmd_graph_seed(args):
    sim = GraphSim(list(args.get("nodes") or []), [int(e) for e in (args.get("edges") or [])])
    positions = args.get("positions")
    if positions and len(positions) == len(sim.pos):
        sim.pos = [float(p) for p in positions]
    tick = sim_step(sim)
    state["graph"] = sim
    return tick


def cmd_graph_tick(args):
    sim = state["graph"]
    if sim is None:
        raise ValueError("No graph is running")
    hold = args.get("hold")
    sim.hold = (int(hold[0]), float(hold[1]), float(hold[2])) if hold else None
    return sim_step(sim)


def cmd_graph_stop(args):
    state["graph"] = None
    return None


def cmd_watch_vault(args):
    """lib.rs starts a notify watcher and emits vault-changed. Python has no watcher
    here, so the frontend's slow poll stays the fallback; the root is remembered so
    a re-open of the same vault is still a no-op."""
    root = Path(args["root"])
    if state["watched"] == str(root):
        return None
    state["watched"] = str(root)
    return None


def inside_vault(raw: str) -> None:
    """Mirror of lib.rs inside_vault: absolute, no '..', and the deepest part
    that exists resolves (symlinks included) to somewhere under the vault."""
    path = Path(raw)
    refused = ValueError(f"Refused: {raw} is outside the open vault")
    if not path.is_absolute() or ".." in path.parts:
        raise refused
    existing = path
    while not os.path.lexists(existing):
        if existing.parent == existing:
            raise refused
        existing = existing.parent
    try:
        real = existing.resolve(strict=True)
    except OSError:
        raise refused
    if not real.is_relative_to(Path(VAULT).resolve()):
        raise refused


def scoped(fn):
    def run(args):
        # lib.rs runs vault_path on every path-like argument, attachments included.
        for key in ("path", "dir", "root", "note"):
            if key in args:
                inside_vault(args[key])
        return fn(args)
    return run


COMMANDS = {
    "list_dir": cmd_list_dir,
    "read_file": cmd_read_file,
    "write_file": cmd_write_file,
    "delete_file": cmd_delete_file,
    "create_file": cmd_create_file,
    "search_files": cmd_search_files,
    "vault_index": cmd_vault_index,
    "get_backlinks": cmd_get_backlinks,
    "toggle_task": cmd_toggle_task,
    "rename_note": cmd_rename_note,
    "read_canvas": cmd_read_canvas,
    "write_canvas": cmd_write_canvas,
    "list_canvas": cmd_list_canvas,
    "get_folder_metadata": cmd_get_folder_metadata,
    "set_task_due": cmd_set_task_due,
    "save_attachment": cmd_save_attachment,
    "read_asset": cmd_read_asset,
    "graph_seed": cmd_graph_seed,
    "graph_tick": cmd_graph_tick,
    "graph_stop": cmd_graph_stop,
    "watch_vault": cmd_watch_vault,
}
COMMANDS = {name: scoped(fn) for name, fn in COMMANDS.items()}
COMMANDS["open_vault"] = lambda args: str(VAULT)
# The harness cannot open a browser; it only applies lib.rs's allowlist.
COMMANDS["open_external"] = lambda args: (
    None if str(args.get("url", "")).lower().startswith(("http://", "https://", "mailto:"))
    else (_ for _ in ()).throw(ValueError(f"Refused to open {args.get('url')}")))

STUB = """window.__TAURI__ = {
  core: {
    invoke: async (cmd, args = {}) => {
      const res = await fetch('/ipc/' + encodeURIComponent(cmd), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args)
      });
      const body = await res.json();
      if (!body.ok) throw new Error(body.error || 'IPC failed');
      return body.result;
    }
  }
};
"""

def app_csp() -> str:
    """The app's CSP from tauri.conf.json, so a browser probe trips over the
    same policy the app enforces. IPC here is fetch() to this server instead
    of Tauri's ipc: protocol, so connect-src points at 'self'."""
    conf = json.loads((SRC.parent / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    csp = dict(conf["app"]["security"]["csp"])
    csp["connect-src"] = "'self'"
    return "; ".join(f"{k} {v}" for k, v in csp.items())


MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, data, mime):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        if mime.startswith("text/html"):
            self.send_header("Content-Security-Policy", app_csp())
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/harness-stub.js":
            return self._send(200, STUB.encode(), MIME[".js"])
        if path in ("/", "/index.html"):
            html = (SRC / "index.html").read_text(encoding="utf-8")
            html = html.replace("<script", '<script src="harness-stub.js"></script>\n    <script', 1)
            return self._send(200, html.encode("utf-8"), MIME[".html"])
        candidate = (SRC / path.lstrip("/:")).resolve()
        if candidate.parent != SRC.resolve() or not candidate.is_file():
            return self._send(404, b"not found", "text/plain")
        return self._send(200, candidate.read_bytes(), MIME.get(candidate.suffix, "application/octet-stream"))

    def do_POST(self):
        cmd = unquote(self.path[len("/ipc/"):]).split("?")[0]
        try:
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            args = json.loads(raw or b"{}")
            fn = COMMANDS.get(cmd)
            if fn is None:
                raise ValueError(f"Unknown command: {cmd}")
            with lock:
                result = fn(args)
            payload = {"ok": True, "result": result}
        except Exception as exc:  # surfaced to the frontend as an invoke rejection
            payload = {"ok": False, "error": str(exc)}
        self._send(200, json.dumps(payload).encode("utf-8"), "application/json")


if __name__ == "__main__":
    print(f"Zephyr IPC harness: http://127.0.0.1:{PORT}/index.html  vault={VAULT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
