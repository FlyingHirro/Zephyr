"""Dev-only IPC harness for Zephyr's frontend (not part of the app build).

Serves src/ over HTTP with a window.__TAURI__ stub whose invoke() calls are
handled by a Python mirror of src-tauri/src/lib.rs (same ordering, scoring,
link resolution, task toggling and cache freshness rules). Lets the real
frontend be exercised in a browser without the native folder picker.

    python dev/ipc-harness/server.py    # http://127.0.0.1:8123/index.html
Env: ZEPHYR_VAULT (vault returned by open_vault), ZEPHYR_PORT.
Like lib.rs, every path argument must lie inside that vault.
"""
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

IGNORED_DIRS = {"node_modules", ".git", ".obsidian", ".trash"}
MAX_SEARCH_FILES = 60
MAX_MATCHES_PER_FILE = 6
HEADINGS_CAP = 64
MAX_CANVAS_NODES = 300
MAX_CANVAS_EDGES = 600
MAX_CANVAS_BYTES = 512_000
MAX_CANVAS_TEXT = 2000
MAX_CANVAS_LABEL = 120
CANVAS_SHAPES = {"rounded", "square", "diamond", "ellipse"}

state = {"index": None, "dirty": False}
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
                    "text": tail.strip(), "done": done, "indent": indent})
    return out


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
        for key in ("path", "dir", "root"):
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
