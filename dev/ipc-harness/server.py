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
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

SRC = Path(__file__).resolve().parents[2] / "src"
VAULT = Path(os.environ.get("ZEPHYR_VAULT", SRC.parent / "examples" / "vault"))
PORT = int(os.environ.get("ZEPHYR_PORT", "8123"))

# .attachments holds pasted images, .trash deleted files and .zephyr-journal the
# drafts Zephyr could not write: none of them are vault content.
IGNORED_DIRS = {"node_modules", ".git", ".obsidian", ".trash", ".attachments", ".zephyr-journal"}
MAX_SEARCH_FILES = 60
MAX_MATCHES_PER_FILE = 6
HEADINGS_CAP = 64
MAX_CANVAS_NODES = 300
MAX_CANVAS_EDGES = 600
# Same ceilings as lib.rs: past a ceiling the board is reported and opened
# read-only, and an oversized write is refused before it touches disk.
MAX_CANVAS_BYTES = 1_000_000
MAX_CANVAS_TEXT = 5_000
MAX_CANVAS_LABEL = 200
CANVAS_SHAPES = {"rounded", "square", "diamond", "ellipse", "hexagon"}
CANVAS_NODE_TYPES = {"text", "shape", "link", "file", "group"}
# A draft that could not be saved is journaled up to this size, one entry per file.
# Same ceiling as lib.rs: a long note's draft is the reason the journal exists.
JOURNAL_DIR = ".zephyr-journal"
JOURNAL_MAX_BYTES = 4_000_000
# Window-close guard, same states as lib.rs. The harness has no window, so the
# close-request logic is mirrored here and reachable from the tests.
CLOSE_IDLE = 0
CLOSE_WAITING = 1
CLOSE_AUTHORIZED = 2
# How much of the outside version is handed back for a comparison.
MAX_CONFLICT_PREVIEW = 200_000
CONFLICT = "conflict"
# Attachments, the database view and the graph layout, same ceilings as lib.rs.
ATTACHMENT_DIR = ".attachments"
MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024
MAX_ASSET_BYTES = 4 * 1024 * 1024
MAX_ATTACHMENT_NAME = 60
MAX_META_FIELDS = 24
META_FIELD_CHARS = 140
MAX_GRAPH_NODES = 4000
MAX_GRAPH_EDGES = 8000
# Graph physics, the same numbers lib.rs and src/graph.js read (fixture:
# tests/fixtures/graph-physics.json).
GRAPH_CELL = 200.0
GRAPH_REPULSION_RANGE2 = GRAPH_CELL * GRAPH_CELL
GRAPH_REPULSION = 2600.0
GRAPH_CONTACT_GAP = 1.35
GRAPH_REPULSION_NODES = 300.0
GRAPH_CONTACT = 0.6
GRAPH_SPRING = 0.9
GRAPH_SPRING_REST = 78.0
GRAPH_REST_PER_DEGREE = 12.0
GRAPH_GRAVITY = 0.0012
GRAPH_GRAVITY_NODES = 400.0
GRAPH_VELOCITY_CLAMP = 14.0
GRAPH_DAMPING = 0.55
GRAPH_ALPHA_DECAY = 0.94
GRAPH_ALPHA_FLOOR = 0.02
GRAPH_DRAG_ALPHA_FLOOR = 0.12
GRAPH_RELAX_SWEEPS = 3
GRAPH_NODE_RADIUS_BASE = 3.5
GRAPH_NODE_RADIUS_PER_DEGREE = 2.4
GRAPH_NODE_RADIUS_MAX = 13.0


def graph_radius(degree: int) -> float:
    """Mirror of lib.rs graph_radius: degree sizes the node, and the node sizes its room."""
    return min(GRAPH_NODE_RADIUS_MAX,
               GRAPH_NODE_RADIUS_BASE + math.sqrt(degree) * GRAPH_NODE_RADIUS_PER_DEGREE)

# "changes" is lib.rs's change counter: every write, rename and delete moves it, and
# an index remembers the value it was built against.
state = {"index": None, "changes": 0, "meta": None, "graph": None, "watched": None,
         # lib.rs close_state, and how many close requests the page has been given.
         "close_state": CLOSE_IDLE, "close_requests": 0,
         # Dev-only fault injection, so a browser test can watch the windows that
         # normal testing never hits: a command arriving late, or a filesystem call
         # failing while something is already in flight.
         "slow_ms": 0,
         "slow_commands": ["read_file", "read_canvas", "file_state"],
         "fail_times": {},
         # How many times each command was called, so a browser test can count the
         # work a session does (graph ticks while the graph is hidden, scans, reads).
         "calls": {}, "call_ms": {}, "builds": 0}
# RLock, not Lock: do_POST holds this while dispatching, and index_for() takes
# it again on the same thread (vault_index / get_backlinks) — a plain Lock
# would deadlock there.
lock = threading.RLock()


def mark_changed() -> None:
    with lock:
        state["changes"] += 1


def now_ms() -> int:
    return int(time.time() * 1000)


def mtime_ms(path: Path) -> int:
    try:
        return int(path.stat().st_mtime * 1000)
    except OSError:
        return 0


# ---------- versions, guarded writes, journaled drafts ----------

MASK = (1 << 64) - 1
FWD_SEED = 0xcbf29ce4842223f5
FWD_MUL = 0x100000001b3
BACK_SEED = 0x9e3779b97f4a7c15
BACK_MUL = 0x85ebca6b99ea9b77


def revision_of(data: bytes) -> str:
    """Mirror of crates/vault/src/storage.rs revision_of: the version of the exact bytes, forward and
    backward FNV, so an outside edit that left the mtime alone is still a new version."""
    forward = FWD_SEED
    for b in data:
        forward = ((forward ^ b) * FWD_MUL) & MASK
    back = BACK_SEED
    for b in reversed(data):
        back = ((back ^ b) * BACK_MUL) & MASK
    return f"v{len(data)}-{forward:016x}-{back:016x}"


# Every Zephyr write goes through this gate, so two saves of one file cannot
# interleave and a version check cannot be undercut by a concurrent write.
write_gate = threading.Lock()
tmp_counter = iter(range(1_000_000))


def tmp_name(target: Path, counter: int) -> str:
    # Nothing after the last dot, so a temp file never looks like a note or a canvas.
    return f".zephyr-tmp-{target.name}-{counter}"


def write_via_temp(target: Path, tmp: Path, data: bytes, expected) -> None:
    """Mirror of lib.rs write_via_temp: create_new, write, flush, sync, keep the
    target's mode, recheck the expected version, then replace without deleting the
    original first."""
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    try:
        try:
            os.fchmod(fd, target.stat().st_mode & 0o7777)
        except OSError:
            pass
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    if expected is not None:
        try:
            again = revision_of(target.read_bytes())
        except OSError:
            again = None
        if again != expected:
            tmp.unlink(missing_ok=True)
            raise ValueError(CONFLICT)
    os.replace(tmp, target)


def conflict_outcome(disk: bytes, disk_rev: str, mine: str, journal_warning=None) -> dict:
    preview = disk.decode("utf-8", "replace")[:MAX_CONFLICT_PREVIEW]
    message = (f"The file on disk changed since Zephyr read it. Nothing was written; "
               f"your draft is in the editor, but the recovery copy failed: {journal_warning}"
               if journal_warning else
               "The file on disk changed since Zephyr read it. Nothing was written; your draft is kept.")
    return {"status": CONFLICT, "revision": mine, "disk_revision": disk_rev,
            "disk_content": preview, "message": message,
            "bytes": len(disk), "mtime_ms": 0}


def journal_path(target: Path):
    """Mirror of lib.rs journal_path: the journal mirrors the vault's own layout, so
    `Projects/Gamma.md` and `Projects-Gamma.md` keep separate recovery drafts."""
    try:
        rel = target.resolve().relative_to(VAULT.resolve())
    except ValueError:
        return None
    return Path(str(VAULT / JOURNAL_DIR / rel) + ".zjournal")


def journal_write(target: Path, content: str, message: str) -> None:
    """Mirror of lib.rs journal_write: one entry per document, replaced by the next
    failed save and removed once a save lands. A failure is raised, never swallowed -
    "nothing was written" is a promise the user can check."""
    file = journal_path(target)
    if file is None:
        return
    size = len(content.encode("utf-8"))
    if size > JOURNAL_MAX_BYTES:
        raise ValueError(f"the draft is {size} bytes (max {JOURNAL_MAX_BYTES}), too big to journal")
    file.parent.mkdir(parents=True, exist_ok=True)
    entry = {"path": str(target), "message": message, "saved_ms": now_ms(), "content": content}
    text = json.dumps(entry)
    tmp = file.with_name(file.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
    try:
        os.write(fd, text.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    try:
        os.replace(tmp, file)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def journal_read_at(target: Path):
    file = journal_path(target)
    if file is None or not file.exists():
        return None
    return json.loads(file.read_text(encoding="utf-8"))


def journal_clear(target: Path) -> None:
    file = journal_path(target)
    if file is not None:
        file.unlink(missing_ok=True)


def journal_entries() -> list[dict]:
    dir_ = VAULT / JOURNAL_DIR
    if not dir_.is_dir():
        return []
    out = []
    for p in sorted(dir_.rglob("*.zjournal")):
        if not p.is_file():
            continue
        try:
            out.append(json.loads(p.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError):
            continue
    return sorted(out, key=lambda e: e["path"])


def save_at(path: Path, content: str, expected) -> dict:
    """Mirror of crates/vault/src/storage.rs save_locked: the version check, the temp write and the replace
    happen under one gate. Only "saved" and "created" mean the bytes landed."""
    data = content.encode("utf-8")
    mine = revision_of(data)
    try:
        disk = path.read_bytes()
    except FileNotFoundError:
        # The file is gone but the draft is real: keep it, like lib.rs does.
        try:
            journal_write(path, content, "the file vanished before this save could land")
            note = "Your draft is kept in .zephyr-journal/."
        except (OSError, ValueError) as exc:
            note = f"Your draft could not be journaled: {exc}"
        return {"status": "missing", "revision": mine, "disk_revision": None, "disk_content": None,
                "message": f"There is no file at {path} anymore. Zephyr did not create one. {note}",
                "bytes": len(data), "mtime_ms": 0}
    disk_rev = revision_of(disk)
    if expected is not None and expected != disk_rev:
        try:
            journal_write(path, content, "the file on disk changed before this save could land")
            warning = None
        except (OSError, ValueError) as exc:
            warning = str(exc)
        return conflict_outcome(disk, disk_rev, mine, warning)
    if disk == data:
        journal_clear(path)
        return {"status": "saved", "revision": disk_rev, "disk_revision": disk_rev,
                "disk_content": None, "message": None, "bytes": len(data), "mtime_ms": mtime_ms(path)}
    parent = path.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp = parent / tmp_name(path, next(tmp_counter))
    try:
        write_via_temp(path, tmp, data, expected)
    except ValueError as exc:
        tmp.unlink(missing_ok=True)
        if str(exc) == CONFLICT:
            try:
                journal_write(path, content, "the file on disk changed before this save could land")
                warning = None
            except (OSError, ValueError) as inner:
                warning = str(inner)
            return conflict_outcome(disk, disk_rev, mine, warning)
        raise
    except OSError as exc:
        tmp.unlink(missing_ok=True)
        try:
            journal_write(path, content, f"could not replace {path}: {exc}")
        except (OSError, ValueError) as inner:
            raise ValueError(f"could not replace {path}: {exc} (and the recovery copy failed: {inner})") from exc
        raise
    journal_clear(path)
    mark_changed()
    return {"status": "saved", "revision": mine, "disk_revision": mine, "disk_content": None,
            "message": None, "bytes": len(data), "mtime_ms": mtime_ms(path)}


def create_at(path: Path, text: str) -> dict:
    """Mirror of lib.rs create_at: exclusive creation, never an overwrite."""
    data = text.encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    mark_changed()
    return {"status": "created", "revision": revision_of(data), "disk_revision": None,
            "disk_content": None, "message": None, "bytes": len(data), "mtime_ms": mtime_ms(path)}


def move_to_trash(target: Path) -> Path:
    """Mirror of storage::move_to_trash: a delete moves the file into .trash, in the
    folder it was deleted from, never over a file already there."""
    try:
        rel = target.relative_to(VAULT)
    except ValueError as exc:
        raise ValueError(f"{target} is not inside the vault") from exc
    if rel.parts and rel.parts[0] == ".trash":
        raise ValueError(f"{target} is already in the trash")
    name = target.name
    dir_ = VAULT / ".trash" / rel.parent
    dir_.mkdir(parents=True, exist_ok=True)
    for n in range(1, 101):
        dest = dir_ / (name if n == 1 else f"{name}~{n}")
        try:
            os.link(target, dest)       # fails on an occupied name, like the Rust side
        except FileExistsError:
            continue
        os.unlink(target)
        return dest
    raise ValueError(f"too many files already named {name} in {dir_}")


def read_content_at(path: Path) -> dict:
    """Mirror of lib.rs read_content_at: the text plus the version it was read at."""
    data = path.read_bytes()
    try:
        content = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"{path} is not UTF-8 text") from exc
    return {"content": content, "revision": revision_of(data),
            "eol": "crlf" if b"\r\n" in data else "lf",
            "final_newline": data.endswith(b"\n"), "bytes": len(data), "mtime_ms": mtime_ms(path)}


def disk_state_at(path: Path) -> dict:
    try:
        data = path.read_bytes()
    except OSError:
        return {"exists": False, "revision": "", "bytes": 0, "mtime_ms": 0}
    return {"exists": True, "revision": revision_of(data), "bytes": len(data), "mtime_ms": mtime_ms(path)}


# ---------- one task operation ----------

# Rust's char::is_whitespace, str::trim and friends use the Unicode White_Space
# property. Python's isspace() and strip() also count U+001C–U+001F, so a line
# Rust calls plain text would be a task here. tests/fixtures/text-rules.json pins it.
RUST_WHITESPACE = frozenset("\t\n\x0b\x0c\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
                            "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000")
RUST_WS = "".join(sorted(RUST_WHITESPACE))


def rust_lstrip(text: str) -> str:
    return text.lstrip(RUST_WS)


def rust_strip(text: str) -> str:
    return text.strip(RUST_WS)


def task_marker(line: str):
    """Mirror of lib.rs task_marker: only a marker at the start of the line counts, so
    a literal `[ ]` inside the task's own text is never touched."""
    indent = len(line) - len(rust_lstrip(line))
    body = line[indent:]
    if body[:1] in ("-", "*", "+"):
        after = body[1:]
        if not rust_lstrip(after).startswith("["):
            return None
        marker_start = indent + 1 + (len(after) - len(rust_lstrip(after)))
    elif body.startswith("["):
        marker_start = indent
    else:
        return None
    rest = line[marker_start:]
    if rest.startswith("[ ]"):
        done = False
    elif rest.startswith("[x]") or rest.startswith("[X]"):
        done = True
    else:
        return None
    return marker_start, marker_start + 3, done


def task_text(line: str):
    hit = task_marker(line)
    return None if hit is None else rust_strip(line[hit[1]:])


def set_task_state(line: str, done: bool):
    hit = task_marker(line)
    if hit is None:
        return None
    start, end, current = hit
    if current == done:
        return line
    return f"{line[:start]}{'[x]' if done else '[ ]'}{line[end:]}"


def set_due_token(line: str, due):
    """Mirror of lib.rs set_due_token: replace, append or drop the calendar token,
    leaving everything else on the line exactly as it was."""
    chars = list(line)
    try:
        at = chars.index("\N{CALENDAR}")
    except ValueError:
        return f"{line.rstrip(RUST_WS)} \N{CALENDAR} {due}" if due is not None else line
    i = at + 1
    while i < len(chars) and chars[i] in RUST_WHITESPACE:
        i += 1
    j = i
    while j < len(chars) and chars[j] not in RUST_WHITESPACE:
        j += 1
    if due is not None:
        return "".join(chars[:i]) + due + "".join(chars[j:])
    return "".join(chars[:at]).rstrip(RUST_WS) + "".join(chars[j:])


def line_body(content: str, line: int):
    parts = content.split("\n")
    if parts and parts[-1] == "":
        parts.pop()
    if line < 1 or line > len(parts):
        return None
    body = parts[line - 1]
    return body[:-1] if body.endswith("\r") else body


def splice_line(content: str, line: int, new_body: str):
    """Mirror of lib.rs splice_line: only the line's body changes, so CRLF,
    indentation and a missing final newline all survive. Lines are split the way
    Rust's split_inclusive does: nothing after a final newline is a line."""
    start = 0
    for i, raw in enumerate(_split_inclusive(content)):
        if i + 1 == line:
            body = raw[:-1] if raw.endswith("\n") else raw
            body = body[:-1] if body.endswith("\r") else body
            return content[:start] + new_body + content[start + len(body):]
        start += len(raw)
    return None


def _split_inclusive(content: str) -> list[str]:
    """str::split_inclusive('\n'): every piece keeps its '\n'; no empty tail."""
    parts = content.split("\n")
    out = [p + "\n" for p in parts[:-1]]
    if parts[-1]:
        out.append(parts[-1])
    return out


def apply_task_edit_at(path: Path, line: int, expected_text, expected_revision, done, due) -> dict:
    """Mirror of lib.rs apply_task_edit_at: the marker, the date, or both, against a
    version the caller read and a task text the caller saw. A line number alone is
    never trusted."""
    def answer(status, revision, line_text, message):
        return {"status": status, "revision": revision, "line": line,
                "line_text": line_text, "message": message}

    # Bytes, not text: read_text would quietly turn CRLF into LF and hand back a
    # version the caller never read.
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return answer("missing", "", None, f"there is no file at {path}")
    try:
        content = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"{path.name} is not UTF-8 text") from exc
    disk_rev = revision_of(data)
    if expected_revision is not None and expected_revision != disk_rev:
        return answer("conflict", disk_rev, line_body(content, line),
                      "the file changed since Zephyr read it; nothing was written")
    old = line_body(content, line)
    if old is None:
        return answer("stale", disk_rev, None, f"line {line} is past the end of the file")
    if task_marker(old) is None:
        return answer("stale", disk_rev, old, f"line {line} is not a task: {old.strip()}")
    if expected_text is not None and task_text(old) != expected_text:
        return answer("stale", disk_rev, old, f'line {line} now reads "{old.strip()}"')
    updated = old
    if done is not None:
        ticked = set_task_state(updated, bool(done))
        if ticked is None:
            raise ValueError("Not a task line")
        updated = ticked
    if due is not None:
        updated = set_due_token(updated, due if due else None)
    if updated == old:
        return {"status": "unchanged", "revision": disk_rev, "line": line,
                "line_text": old, "message": None}
    next_text = splice_line(content, line, updated)
    if next_text is None:
        raise ValueError("Line not found")
    with write_gate:
        wrote = save_at(path, next_text, disk_rev)
    return {"status": wrote["status"], "revision": wrote["revision"], "line": line,
            "line_text": updated, "message": wrote["message"]}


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


# Mirror of crates/vault/src/prose.rs: which lines of a note are prose. Fenced
# code and frontmatter are skipped; inline code spans are masked byte for byte
# (one mask character per UTF-8 byte in Rust; here per character, which is all
# a line scanner needs).
CODE_MASK = "\x1a"


def _fence_open(line: str):
    trimmed = line.lstrip()
    if not trimmed or trimmed[0] not in "`~":
        return None
    marker = trimmed[0]
    n = len(trimmed) - len(trimmed.lstrip(marker))
    if n < 3 or (marker == "`" and "`" in trimmed[n:]):
        return None
    return marker, n


def _fence_closes(line: str, fence) -> bool:
    marker, n = fence
    trimmed = line.strip()
    run = len(trimmed) - len(trimmed.lstrip(marker))
    return run >= n and run == len(trimmed)


def mask_code_spans(line: str) -> str:
    if "`" not in line:
        return line
    out = list(line)

    def run_at(i):
        j = i
        while j < len(line) and line[j] == "`":
            j += 1
        return j - i

    i = 0
    while i < len(line):
        if line[i] != "`":
            i += 1
            continue
        opened = run_at(i)
        j, close = i + opened, None
        while j < len(line):
            if line[j] == "`":
                run = run_at(j)
                if run == opened:
                    close = j + run
                    break
                j += run
            else:
                j += 1
        if close is None:
            i += opened
        else:
            out[i:close] = CODE_MASK * (close - i)
            i = close
    return "".join(out)


def prose_lines(content: str, frontmatter: bool = True):
    """(1-based line number, raw line, masked line) for every prose line."""
    skip = 0
    if frontmatter:
        fm, _ = split_frontmatter(content)
        if fm is not None:
            skip = len(_lines(fm)) + 2
    fence = None
    for index, raw in enumerate(_lines(content)):
        if index < skip:
            continue
        if fence:
            if _fence_closes(raw, fence):
                fence = None
            continue
        opened = _fence_open(raw)
        if opened:
            fence = opened
            continue
        yield index + 1, raw, mask_code_spans(raw)


def extract_links(content: str) -> list[str]:
    out = []
    for _, _, text in prose_lines(content):
        cursor = 0
        while True:
            pos = text.find("[[", cursor)
            if pos < 0:
                break
            start = pos + 2
            end = text.find("]]", start)
            if end < 0:
                break
            raw = text[start:end]
            name = raw.split("|")[0].split("#")[0].strip()
            if name:
                out.append(name)
            cursor = end + 2
    return out


def extract_headings(content: str) -> list[str]:
    out = []
    for _, line, _ in prose_lines(content):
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
    for number, line, _ in prose_lines(content):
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
        out.append({"file": file, "file_name": file_name, "line": number,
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


def days_in_month(year: int, month: int) -> int:
    leap = (year % 4 == 0 and year % 100 != 0) or year % 400 == 0
    if month == 2:
        return 29 if leap else 28
    return {1: 31, 3: 31, 4: 30, 5: 31, 6: 30, 7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31}.get(month, 0)


def valid_date(raw: str):
    """Mirror of vault valid_date: YYYY-MM-DD and a day that exists."""
    parts = raw.split("-")
    if not (len(parts) == 3 and len(parts[0]) == 4 and len(parts[1]) == 2 and len(parts[2]) == 2
            and all(c in "0123456789" for p in parts for c in p)):
        return None
    year, month, day = (int(p) for p in parts)
    return raw if year >= 1 and 1 <= day <= days_in_month(year, month) else None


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
    """The older date-only rule from before one task operation existed: kept as a
    reference for the token shape. apply_task_edit_at is what the commands use."""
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
    out = []
    for _, _, line in prose_lines(body, frontmatter=False):
        prev = None
        for i, c in enumerate(line):
            if c == "#" and (prev is None or prev.isspace() or prev == "("):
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


def strip_md(s: str) -> str:
    """One trailing .md, in any case (lib.rs strip_md)."""
    return s[:-3] if s.lower().endswith(".md") else s


def note_key(rel: str) -> str:
    """lib.rs note_key / qol.js noteKey: vault path, / separators, no .md, folded."""
    return strip_md(rel.replace("\\", "/").lstrip("/")).lower()


def link_key(ident: str) -> str:
    s = ident.strip().rstrip("\\").replace("\\", "/")
    while s.startswith("./"):
        s = s[2:]
    return strip_md(s.lstrip("/").strip()).lower()


def rel_of(root: Path, path: str) -> str:
    p = Path(path)
    try:
        return str(p.relative_to(root)).replace("\\", "/")
    except ValueError:
        return p.name


class LinkTable:
    """crates/vault/src/index.rs LinkTable: the answers are pinned by tests/fixtures/link-resolution.json."""

    def __init__(self, root: Path, paths):
        entries = []
        for p in paths:
            key = note_key(rel_of(root, p))
            entries.append({"path": p, "key": key, "depth": len(key.split("/"))})
        entries.sort(key=lambda e: (e["depth"], e["key"], e["path"]))
        self.entries = entries
        self.by_key, self.by_stem, self.by_path = {}, {}, {}
        for e in entries:
            self.by_key.setdefault(e["key"], e)
            self.by_stem.setdefault(e["key"].rsplit("/", 1)[-1], []).append(e)
            self.by_path[e["path"].lower()] = e

    @staticmethod
    def answer(hits):
        return {"path": hits[0]["path"] if hits else None, "candidates": [e["path"] for e in hits]}

    def resolve(self, ident: str) -> dict:
        raw = (ident or "").strip()
        whole = self.by_path.get(raw.lower())
        if whole:
            return self.answer([whole])
        key = link_key(raw)
        if not key:
            return self.answer([])
        if key in self.by_key:
            return self.answer([self.by_key[key]])
        if "/" not in key:
            return self.answer(self.by_stem.get(key, []))
        tail = "/" + key
        return self.answer([e for e in self.entries if e["key"].endswith(tail)])


def collect_canvas_files(root: Path) -> list[Path]:
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORED_DIRS]
        for f in filenames:
            if f.lower().endswith(".canvas"):
                out.append(Path(dirpath) / f)
    return out


def canvas_endpoints(edge: dict) -> tuple[str, str]:
    """Mirror of lib.rs edge_endpoints: whichever spelling the file used."""
    return (str(edge.get("fromId") or edge.get("fromNode") or ""),
            str(edge.get("toId") or edge.get("toNode") or ""))


def finite(v, fallback=0.0) -> float:
    if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
        return float(v)
    return fallback


def inspect_canvas(doc: dict) -> tuple[list[str], bool]:
    """Mirror of lib.rs inspect_canvas: nothing is dropped or re-shaped, so a board
    Zephyr cannot write back byte-for-byte is reported instead of normalized."""
    nodes_in = doc.get("nodes") or []
    edges_in = doc.get("edges") or []
    if len(nodes_in) > MAX_CANVAS_NODES:
        raise ValueError(f"Canvas has {len(nodes_in)} nodes (max {MAX_CANVAS_NODES})")
    if len(edges_in) > MAX_CANVAS_EDGES:
        raise ValueError(f"Canvas has {len(edges_in)} edges (max {MAX_CANVAS_EDGES})")

    ids = set()
    problems: list[str] = []
    read_only = False
    for raw in nodes_in:
        ident = str(raw.get("id", "")).strip()
        if not ident:
            raise ValueError("Canvas node without an id")
        if ident in ids:
            raise ValueError(f'Duplicate canvas node id "{ident}"')
        ids.add(ident)
        kind = str(raw.get("type") or "")
        if kind not in CANVAS_NODE_TYPES:
            read_only = True
            problems.append(f'node "{ident}" is type "{kind}", which Zephyr does not draw')
        shape = raw.get("shape")
        if shape is not None and str(shape) not in CANVAS_SHAPES:
            read_only = True
            problems.append(f'node "{ident}" is shape "{shape}", which Zephyr does not draw')
        if kind == "group":
            # A group is a frame around other nodes: it carries no geometry.
            continue
        if not math.isfinite(finite(raw.get("x"), math.nan)) or not math.isfinite(finite(raw.get("y"), math.nan)):
            read_only = True
            problems.append(f'node "{ident}" has coordinates Zephyr cannot place')
        w = finite(raw.get("width"), math.nan)
        h = finite(raw.get("height"), math.nan)
        if not math.isfinite(w) or not math.isfinite(h) or w <= 0.0 or h <= 0.0:
            read_only = True
            problems.append(f'node "{ident}" has no usable size')
        text = raw.get("text")
        if isinstance(text, str) and len(text) > MAX_CANVAS_TEXT:
            read_only = True
            problems.append(f'node "{ident}" holds {len(text)} characters (max {MAX_CANVAS_TEXT})')
        label = raw.get("label")
        if isinstance(label, str) and len(label) > MAX_CANVAS_LABEL:
            read_only = True
            problems.append(f'node "{ident}" has a label of {len(label)} characters (max {MAX_CANVAS_LABEL})')
        if kind == "link" and not str(raw.get("link") or "").strip():
            raise ValueError(f'Link node "{ident}" has no target')
        if kind == "file" and not str(raw.get("file") or "").strip() and not str(raw.get("url") or "").strip():
            raise ValueError(f'File node "{ident}" has no file or url')

    for i, raw in enumerate(edges_in):
        from_id, to_id = canvas_endpoints(raw)
        ident = str(raw.get("id", "")).strip()
        if not from_id.strip() or not to_id.strip():
            raise ValueError(f'Edge "{ident}" has no endpoints')
        if from_id not in ids or to_id not in ids:
            raise ValueError(f'Edge "{ident}" points at a node that is not on the canvas')
        label = raw.get("label")
        if isinstance(label, str) and len(label) > MAX_CANVAS_LABEL:
            read_only = True
            problems.append(f'edge "{ident}" has a label of {len(label)} characters (max {MAX_CANVAS_LABEL})')
        if not ident:
            # An edge needs an id to be selectable; naming one adds a key, drops none.
            problems.append(f'edge {i} has no id, so Zephyr names it "e{i}"')
    return problems, read_only


def canvas_read_at(path: Path) -> dict:
    """Mirror of lib.rs read_canvas_at: the document exactly as the file holds it, the
    version it was read at, and every problem Zephyr found. Geometry is never clamped
    here: the view may clamp what it draws, the file keeps what it says."""
    data = path.read_bytes()
    if len(data) > MAX_CANVAS_BYTES:
        raise ValueError(f"Canvas file is too large ({len(data)} bytes, max {MAX_CANVAS_BYTES})")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"{path.name} is not UTF-8 text") from exc
    try:
        doc = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{path.name} is not a canvas file: {exc}") from exc
    if not isinstance(doc, dict):
        raise ValueError(f"{path.name} is not a canvas file")
    missing_type = []
    for raw in doc.get("nodes") or []:
        if isinstance(raw, dict) and not str(raw.get("type") or "").strip():
            missing_type.append(f'node "{str(raw.get("id", "")).strip()}" has no type, so Zephyr reads it as text')
            raw["type"] = "text"
    problems, read_only = inspect_canvas(doc)
    for i, raw in enumerate(doc.get("edges") or []):
        if not isinstance(raw, dict):
            continue
        raw["id"] = f"e{i}" if not str(raw.get("id", "")).strip() else str(raw["id"]).strip()
    return {"doc": doc, "revision": revision_of(data), "read_only": read_only,
            "problems": missing_type + problems, "bytes": len(data)}


def normalize_canvas(doc) -> dict:
    """Old mirror of lib.rs normalize_canvas: kept only as a reference for the shape
    of the previous clamping rules; the canvas commands no longer use it."""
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


def stamp_files(paths) -> list:
    """lib.rs stamp_files: (path, mtime ms, length), sorted by path."""
    out = []
    for p in paths:
        try:
            size = p.stat().st_size
        except OSError:
            size = 0
        out.append((str(p), mtime_ms(p), size))
    return sorted(out)


def build_index(root: Path, generation: int = 0) -> dict:
    state["builds"] += 1          # counted for benchmarks: a full scan, not a cache hit
    started = time.perf_counter()
    scan_started_ms = now_ms()
    paths = collect_md_files(root)
    snapshot = stamp_files(paths)
    scanned = [pair for pair in (scan_note(p) for p in paths) if pair]
    scanned.sort(key=lambda pair: pair[0]["name"].lower())

    table = LinkTable(root, [m["path"] for m, _ in scanned])

    nodes = [{"id": m["path"], "name": trim_md(m["name"]), "degree": 0, "resolved": True} for m, _ in scanned]
    degree: dict[str, int] = {}
    edges = []
    backlinks: dict[str, list[str]] = {}
    unresolved: dict[str, int] = {}
    # Mirror of build_index: one edge per unordered pair, one backlink row per
    # source note, one ghost mention per source note.
    seen_pairs: set[tuple[str, str]] = set()
    seen_back: set[tuple[str, str]] = set()
    seen_ghost: set[tuple[str, str]] = set()

    for meta, _ in scanned:
        for link in meta["links"]:
            target = table.resolve(link)["path"]
            if target:
                if target == meta["path"]:
                    continue
                if (target, meta["path"]) not in seen_back:
                    seen_back.add((target, meta["path"]))
                    backlinks.setdefault(target, []).append(meta["path"])
                pair = (meta["path"], target) if meta["path"] < target else (target, meta["path"])
                if pair in seen_pairs:
                    continue
                seen_pairs.add(pair)
                edges.append({"from": meta["path"], "to": target})
                degree[meta["path"]] = degree.get(meta["path"], 0) + 1
                degree[target] = degree.get(target, 0) + 1
            else:
                if (link, meta["path"]) in seen_ghost:
                    continue
                seen_ghost.add((link, meta["path"]))
                unresolved[link] = unresolved.get(link, 0) + 1

    for name, count in unresolved.items():
        nodes.append({"id": f"u:{name}", "name": name, "degree": count, "resolved": False})
    # Only notes that exist get a neighbour count; a ghost keeps its degree, which
    # is how many notes ask for it (mirror of crates/vault/src/index.rs).
    for node in nodes:
        if node["resolved"]:
            node["degree"] = degree.get(node["id"], 0)

    tasks = [t for _, ts in scanned for t in ts]
    tag_counts: dict[str, int] = {}
    for meta, _ in scanned:
        for tag in meta["tags"]:
            tag_counts[tag] = tag_counts.get(tag, 0) + 1
    tags = [{"tag": t, "count": c} for t, c in sorted(tag_counts.items(), key=lambda kv: (-kv[1], kv[0]))]
    return {"root": str(root), "generated_ms": now_ms(), "_scan_started_ms": scan_started_ms,
            "generation": generation, "_snapshot": snapshot,
            "files": [m for m, _ in scanned], "nodes": nodes, "edges": edges,
            "backlinks": backlinks, "tasks": tasks, "tags": tags,
            "stats": {"notes": len(scanned), "words": sum(m["words"] for m, _ in scanned),
                      "bytes": sum(m["size"] for m, _ in scanned), "edges": len(edges),
                      "unresolved": len(unresolved), "tasks": len(tasks),
                      "done_tasks": sum(1 for t in tasks if t["done"]),
                      "tags": len(tags),
                      "rebuild_ms": int((time.perf_counter() - started) * 1000)}}


def is_fresh(root: Path, cached: dict) -> bool:
    """crates/vault/src/index.rs is_fresh: the same paths with the same mtime and size, none stamped at
    or after the scan start. A rename that keeps the mtime changes the path set."""
    if cached["root"] != str(root):
        return False
    now = stamp_files(collect_md_files(root))
    return now == cached["_snapshot"] and all(m < cached["_scan_started_ms"] for _, m, _ in now)


def index_for(root: Path, force: bool) -> dict:
    with lock:
        generation = state["changes"]
        cached = state["index"]
        if not force and cached and cached["generation"] == generation and is_fresh(root, cached):
            return cached
        index = build_index(root, generation)
        held = state["index"]
        if not (held and held["root"] == index["root"] and held["generation"] > index["generation"]):
            state["index"] = index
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
            and hit["_scan_started_ms"] == index["_scan_started_ms"] \
            and hit["generation"] == index["generation"]:
        return hit
    cache = {"root": index["root"], "_scan_started_ms": index["_scan_started_ms"],
             "generation": index["generation"],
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
    return {"root": cache["root"], "generation": cache["generation"], "rows": rows}


def cmd_close_window(args):
    """Mirror of lib.rs close_window: only a close the page authorized goes through.
    The harness has no window, so the guard state is what gets recorded."""
    state["close_state"] = CLOSE_AUTHORIZED
    return None


def cmd_close_cancel(args):
    """Mirror of lib.rs close_cancel: the page gave up on this close, so the next
    request is protected like the first."""
    state["close_state"] = CLOSE_IDLE
    return None


def cmd_close_requested(args):
    """Mirror of lib.rs's CloseRequested handler. An authorized close goes through;
    everything else is deferred to the page, and a repeat while a dialog is open is
    deferred again rather than slipping past."""
    if state["close_state"] == CLOSE_AUTHORIZED:
        return {"prevented": False, "emit": None}
    state["close_state"] = CLOSE_WAITING
    state["close_requests"] += 1
    return {"prevented": True, "emit": "close-requested"}


def cmd_harness_delay(args):
    """Harness-only: make the next calls arrive late, so a browser test can observe the
    window where a document is still loading or a save is still in flight.
    `commands` defaults to the reads; a test can name write_file, rename_note and so on."""
    state["slow_ms"] = int(args.get("ms") or 0)
    commands = args.get("commands")
    state["slow_commands"] = list(commands) if commands else ["read_file", "read_canvas", "file_state"]
    # Optional: only calls about these vault roots are slowed, so a test can make
    # the old vault's answer arrive after the new vault's.
    state["slow_roots"] = list(args.get("roots") or [])
    # Optional: only the next `times` matching calls are slowed, so a test can make
    # an early request answer after a later one.
    state["slow_times"] = int(args["times"]) if args.get("times") is not None else None
    return {"ms": state["slow_ms"], "commands": state["slow_commands"], "roots": state["slow_roots"],
            "times": state["slow_times"]}


def cmd_harness_fail(args):
    """Harness-only: make the next `times` calls of `commands` fail like a filesystem
    error would, so a test can watch what the app does when a write does not land."""
    commands = args.get("commands") or []
    times = int(args.get("times") or 1)
    for name in commands:
        state["fail_times"][str(name)] = times
    return dict(state["fail_times"])


def cmd_harness_calls(args):
    """Harness-only: how many times each command has been called since the last
    reset. `reset: true` starts the count again; the harness_* commands themselves
    are never counted."""
    counts = dict(state["calls"])
    if args.get("detail"):
        counts = {"calls": counts, "ms": {k: round(v, 2) for k, v in state["call_ms"].items()},
                  "builds": state["builds"]}
    if args.get("reset"):
        state["calls"], state["call_ms"], state["builds"] = {}, {}, 0
    return counts


def cmd_journal_save(args):
    """Mirror of lib.rs journal_save: keep a draft somewhere recoverable, deliberately,
    and report a failure instead of swallowing it."""
    with write_gate:
        try:
            journal_write(Path(args["path"]), args.get("content") or "",
                          args.get("message") or "draft kept deliberately")
        except (OSError, ValueError) as exc:
            return {"status": "blocked", "message": str(exc)}
    return {"status": "ok", "message": None}


def resolve_note(index: dict, root: Path, ident: str):
    return LinkTable(root, [f["path"] for f in index["files"]]).resolve(ident)["path"]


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
    return read_content_at(Path(args["path"]))


def cmd_file_state(args):
    return disk_state_at(Path(args["path"]))


def cmd_write_file(args):
    # Tauri turns camelCase command arguments into snake_case; the harness sees the
    # page's spelling verbatim, so both names are accepted.
    expected = args.get("expected_revision") if "expected_revision" in args else args.get("expectedRevision")
    with write_gate:
        return save_at(Path(args["path"]), args.get("content") or "", expected)


def cmd_delete_file(args):
    path = Path(args["path"])
    if not path.exists():
        raise ValueError(f"There is no file at {path}")
    with write_gate:
        trash = move_to_trash(path)
    mark_changed()
    return str(trash)


def cmd_create_file(args):
    path = Path(args["path"])
    if path.exists():
        raise ValueError("File already exists")
    return create_at(path, args.get("content") or "")


def cmd_create_canvas(args):
    """Mirror of lib.rs create_canvas: a new board is validated like a save is, so a
    copy never lands as a file Zephyr refuses to open."""
    doc = args.get("doc") or {}
    problems, read_only = inspect_canvas(doc)
    if read_only:
        raise ValueError(
            f"Zephyr cannot write this board safely: {problems[0] if problems else 'unsupported canvas'}")
    text = json.dumps(doc, indent=2)
    data = text.encode("utf-8")
    if len(data) > MAX_CANVAS_BYTES:
        raise ValueError(f"Canvas would be {len(data)} bytes (max {MAX_CANVAS_BYTES}); nothing was written")
    path = Path(args["path"])
    with write_gate:
        if path.exists():
            raise ValueError("File already exists")
        return create_at(path, text)


def cmd_journal_list(args):
    return journal_entries()


def cmd_journal_read(args):
    return journal_read_at(Path(args["path"]))


def cmd_journal_discard(args):
    journal_clear(Path(args["path"]))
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


def renamed_file_name(old: Path, typed: str) -> str:
    """lib.rs renamed_file_name: the extension comes from the document, not the name."""
    ext = old.suffix[1:].lower()
    if ext not in ("md", "canvas"):
        raise ValueError("Only notes and canvases can be renamed here")
    other = "canvas" if ext == "md" else "md"
    name = typed.strip()
    if name.lower().endswith("." + ext):
        name = name[: -len(ext) - 1]
    elif name.lower().endswith("." + other):
        raise ValueError('A note cannot become a canvas by renaming it: leave out ".canvas"' if ext == "md"
                         else 'A canvas cannot become a note by renaming it: leave out ".md"')
    name = name.strip()
    if not name:
        raise ValueError("Empty name")
    if "/" in name or "\\" in name:
        raise ValueError("Name must not contain path separators")
    if not name.strip("."):
        raise ValueError("Name must not be only dots")
    return f"{name}.{ext}"


def cmd_rename_note(args):
    old = Path(args["path"])
    name = renamed_file_name(old, args.get("newName") or args.get("new_name") or "")
    target = old.parent / name
    if target == old:
        return str(old)
    with lock:
        if target.exists() and not old.samefile(target):
            raise ValueError(f"A file named {name} already exists — nothing was renamed")
        old.rename(target)
        mark_changed()
    return str(target)


def cmd_read_canvas(args):
    return canvas_read_at(Path(args["path"]))


def cmd_save_canvas(args):
    """Mirror of lib.rs save_canvas_doc: the candidate is checked against the ceilings,
    then written through the guarded save. An oversized or unwritable board is refused
    before the original is touched."""
    doc = args.get("doc") or {}
    problems, read_only = inspect_canvas(doc)
    if read_only:
        raise ValueError(
            f"Zephyr cannot write this board safely: {problems[0] if problems else 'unsupported canvas'}")
    text = json.dumps(doc, indent=2)
    data = text.encode("utf-8")
    if len(data) > MAX_CANVAS_BYTES:
        raise ValueError(f"Canvas would be {len(data)} bytes (max {MAX_CANVAS_BYTES}); nothing was written")
    expected = args.get("expected_revision") if "expected_revision" in args else args.get("expectedRevision")
    with write_gate:
        return save_at(Path(args["path"]), text, expected)


def cmd_list_canvas(args):
    root = Path(args["root"])
    if not root.is_dir():
        raise ValueError(f"Not a directory: {args['root']}")
    entries = [{"name": p.name, "path": str(p), "size": p.stat().st_size,
                "mtime_ms": mtime_ms(p)} for p in collect_canvas_files(root)]
    entries.sort(key=lambda e: e["name"].lower())
    return entries


def cmd_apply_task_edit(args):
    raw = str(args.get("due") or "").strip()
    if args.get("due") is None:
        token = None
    elif not raw:
        token = ""
    else:
        date = valid_date(raw.lstrip("\N{CALENDAR}").strip())
        if date is None:
            raise ValueError(f"Not a date: {args.get('due')}")
        token = date
    expected_text = args.get("expected_text") if "expected_text" in args else args.get("expectedText")
    expected_rev = args.get("expected_revision") if "expected_revision" in args else args.get("expectedRevision")
    return apply_task_edit_at(Path(args["path"]), int(args["line"]), expected_text,
                             expected_rev, args.get("done"), token)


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


def create_unique(directory: Path, name: str, data: bytes) -> Path:
    """Mirror of lib.rs create_unique: exclusive creation, `stem-N.ext` on a clash."""
    dot = name.rfind(".")
    stem, ext = (name[:dot], name[dot + 1:]) if dot > 0 else (name, None)
    for attempt in range(101):
        candidate = name if attempt == 0 else (f"{stem}-{attempt}.{ext}" if ext is not None else f"{stem}-{attempt}")
        path = directory / candidate
        try:
            with open(path, "xb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
        except FileExistsError:
            continue
        return path
    raise ValueError("Too many attachments already named like this")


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
    target = create_unique(directory, f"{stamp}-{stem}", bytes_)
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
        self.degree = [0] * n
        for a, b in self.edges:
            self.degree[a] += 1
            self.degree[b] += 1
        self.radius = [graph_radius(d) for d in self.degree]


def sim_step(sim: GraphSim) -> dict:
    n = len(sim.ids)
    if n == 0:
        sim.alpha = 0.0
        return {"positions": [], "alpha": 0.0}
    alpha = max(sim.alpha, GRAPH_ALPHA_FLOOR)
    # Same rule as lib.rs: repulsion grows with the vault, gravity lets go.
    rep = GRAPH_REPULSION * (1.0 + n / GRAPH_REPULSION_NODES)
    gravity = GRAPH_GRAVITY / (1.0 + n / GRAPH_GRAVITY_NODES)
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
                        # Each its own way, as in lib.rs: one push for both sent a
                        # pair of overlapping notes off together.
                        away = 1.0 if i < j else -1.0
                        d2 = 1.0
                        ddx, ddy = away, 0.5 * away
                    need = (sim.radius[i] + sim.radius[j]) * GRAPH_CONTACT_GAP
                    d = math.sqrt(d2)
                    force = rep * need * need / 100.0 / d2 * alpha
                    if d < need:
                        # A cooled layout must never keep two notes overlapping.
                        force += GRAPH_CONTACT * (need - d)
                    fx += (ddx / d) * force
                    fy += (ddy / d) * force
        sim.vel[2 * i] += fx
        sim.vel[2 * i + 1] += fy
    for a, b in sim.edges:
        dx = sim.pos[2 * b] - sim.pos[2 * a]
        dy = sim.pos[2 * b + 1] - sim.pos[2 * a + 1]
        d = max(math.sqrt(dx * dx + dy * dy), 1.0)
        da, db = sim.degree[a], sim.degree[b]
        rest = GRAPH_SPRING_REST + GRAPH_REST_PER_DEGREE * math.sqrt(max(da, db))
        stiff = GRAPH_SPRING / max(1, min(da, db))
        force = ((d - rest) / d) * stiff * alpha
        sim.vel[2 * a] += dx * force
        sim.vel[2 * a + 1] += dy * force
        sim.vel[2 * b] -= dx * force
        sim.vel[2 * b + 1] -= dy * force
    ax, ay = sim.anchor
    for i in range(n):
        sim.vel[2 * i] += (ax - sim.pos[2 * i]) * gravity * alpha
        sim.vel[2 * i + 1] += (ay - sim.pos[2 * i + 1]) * gravity * alpha
        sim.pos[2 * i] += max(-GRAPH_VELOCITY_CLAMP, min(GRAPH_VELOCITY_CLAMP, sim.vel[2 * i]))
        sim.pos[2 * i + 1] += max(-GRAPH_VELOCITY_CLAMP, min(GRAPH_VELOCITY_CLAMP, sim.vel[2 * i + 1]))
        sim.vel[2 * i] *= GRAPH_DAMPING
        sim.vel[2 * i + 1] *= GRAPH_DAMPING
    for _ in range(GRAPH_RELAX_SWEEPS):
        # Contact relaxation, same rule as lib.rs: notes may not be drawn on top
        # of each other, so positions are corrected instead of waiting for forces.
        bins: dict[tuple[int, int], list[int]] = {}
        for i in range(n):
            key = (math.floor(sim.pos[2 * i] / GRAPH_CELL), math.floor(sim.pos[2 * i + 1] / GRAPH_CELL))
            bins.setdefault(key, []).append(i)
        for i in range(n):
            key = (math.floor(sim.pos[2 * i] / GRAPH_CELL), math.floor(sim.pos[2 * i + 1] / GRAPH_CELL))
            held = sim.hold is not None and sim.hold[0] == i
            for dx in range(-1, 2):
                for dy in range(-1, 2):
                    for j in bins.get((key[0] + dx, key[1] + dy), ()):
                        if j <= i:
                            continue
                        need = (sim.radius[i] + sim.radius[j]) * GRAPH_CONTACT_GAP
                        ddx = sim.pos[2 * j] - sim.pos[2 * i]
                        ddy = sim.pos[2 * j + 1] - sim.pos[2 * i + 1]
                        d = math.hypot(ddx, ddy)
                        if d >= need or d < 1e-6:
                            continue
                        pushed = (need - d) / 2
                        other_held = sim.hold is not None and sim.hold[0] == j
                        share = pushed * 2 if (held or other_held) else pushed
                        if not held:
                            sim.pos[2 * i] -= ddx / d * share
                            sim.pos[2 * i + 1] -= ddy / d * share
                        if not other_held:
                            sim.pos[2 * j] += ddx / d * share
                            sim.pos[2 * j + 1] += ddy / d * share
    if sim.hold is not None:
        i, x, y = sim.hold
        if i < n:
            sim.pos[2 * i] = x
            sim.pos[2 * i + 1] = y
            sim.vel[2 * i] = 0.0
            sim.vel[2 * i + 1] = 0.0
    sim.alpha = max(sim.alpha * GRAPH_ALPHA_DECAY, GRAPH_DRAG_ALPHA_FLOOR) \
        if sim.hold is not None else sim.alpha * GRAPH_ALPHA_DECAY
    return {"positions": list(sim.pos), "alpha": sim.alpha}


# Mirror of lib.rs GraphSlot: the layout and the generation the page gave it, and
# the newest generation the page has closed. 0 means untagged.
graph_slot = {"generation": 0, "stopped": 0}


def cmd_graph_seed(args):
    sim = GraphSim(list(args.get("nodes") or []), [int(e) for e in (args.get("edges") or [])])
    positions = args.get("positions")
    if positions and len(positions) == len(sim.pos):
        sim.pos = [float(p) for p in positions]
    tick = sim_step(sim)
    generation = int(args.get("generation") or 0)
    if generation and (generation <= graph_slot["stopped"] or generation < graph_slot["generation"]):
        raise ValueError("That graph layout was already closed or replaced")
    state["graph"] = sim
    graph_slot["generation"] = generation
    return tick


def cmd_graph_tick(args):
    generation = int(args.get("generation") or 0)
    if generation and generation != graph_slot["generation"]:
        raise ValueError("That graph layout was replaced")
    sim = state["graph"]
    if sim is None:
        raise ValueError("No graph is running")
    hold = args.get("hold")
    sim.hold = (int(hold[0]), float(hold[1]), float(hold[2])) if hold else None
    return sim_step(sim)


def cmd_graph_stop(args):
    generation = int(args.get("generation") or 0)
    if not generation:
        state["graph"] = None
        return None
    graph_slot["stopped"] = max(graph_slot["stopped"], generation)
    if graph_slot["generation"] <= generation:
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
    "file_state": cmd_file_state,
    "write_file": cmd_write_file,
    "delete_file": cmd_delete_file,
    "create_file": cmd_create_file,
    "create_canvas": cmd_create_canvas,
    "close_requested": cmd_close_requested,
    "journal_list": cmd_journal_list,
    "journal_save": cmd_journal_save,
    "journal_read": cmd_journal_read,
    "journal_discard": cmd_journal_discard,
    "search_files": cmd_search_files,
    "vault_index": cmd_vault_index,
    "get_backlinks": cmd_get_backlinks,
    "apply_task_edit": cmd_apply_task_edit,
    "rename_note": cmd_rename_note,
    "read_canvas": cmd_read_canvas,
    "save_canvas": cmd_save_canvas,
    "list_canvas": cmd_list_canvas,
    "get_folder_metadata": cmd_get_folder_metadata,
    "close_window": cmd_close_window,
    "close_cancel": cmd_close_cancel,
    # Harness-only fault injection, so a browser test can make a call arrive late or
    # fail like the filesystem would. Never part of the app.
    "harness_delay": cmd_harness_delay,
    "harness_fail": cmd_harness_fail,
    "harness_calls": cmd_harness_calls,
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
  },
  // The app listens for close-requested and vault-changed, and guards on TAURI.event
  // being there. Without this the harness never installs those listeners, so a test
  // could not exercise the close path at all.
  event: {
    handlers: {},
    listen: async (name, handler) => {
      const list = window.__TAURI__.event.handlers[name] || [];
      list.push(handler);
      window.__TAURI__.event.handlers[name] = list;
      return () => { window.__TAURI__.event.handlers[name] = []; };
    },
    emit: async (name, payload) => {
      for (const handler of (window.__TAURI__.event.handlers[name] || [])) {
        await handler({ event: name, payload });
      }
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
        # src/ has subdirectories now (src/core/documents.js), so the guard is
        # "still inside src", not "directly in src".
        try:
            candidate.relative_to(SRC.resolve())
        except ValueError:
            return self._send(404, b"not found", "text/plain")
        if not candidate.is_file():
            return self._send(404, b"not found", "text/plain")
        return self._send(200, candidate.read_bytes(), MIME.get(candidate.suffix, "application/octet-stream"))

    def do_POST(self):
        cmd = unquote(self.path[len("/ipc/"):]).split("?")[0]
        try:
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            # The page sends camelCase argument names, like Tauri's invoke does, and
            # lib.rs takes snake_case, so the names are folded here.
            args = {re.sub(r"([A-Z])", lambda m: "_" + m.group(1).lower(), key): value
                    for key, value in (json.loads(raw or b"{}") or {}).items()}
            fn = COMMANDS.get(cmd)
            if fn is None:
                raise ValueError(f"Unknown command: {cmd}")
            if not cmd.startswith("harness_"):
                with lock:
                    state["calls"][cmd] = state["calls"].get(cmd, 0) + 1
            # Dev-only fault injection, slept before the lock so a slow call does not
            # block every other command. Browser tests use it to watch what happens
            # while a read is still loading or a save is still in flight.
            delay = state["slow_ms"] if cmd in state["slow_commands"] else 0
            if delay and state.get("slow_roots") and args.get("root") not in state["slow_roots"]:
                delay = 0
            if delay and state.get("slow_times") is not None:
                with lock:
                    if state["slow_times"] <= 0:
                        delay = 0
                    else:
                        state["slow_times"] -= 1
            if delay:
                time.sleep(delay / 1000.0)
            if state["fail_times"].get(cmd, 0) > 0:
                state["fail_times"][cmd] -= 1
                raise ValueError(f"Simulated filesystem failure for {cmd}")
            started = time.perf_counter()
            with lock:
                result = fn(args)
            if not cmd.startswith("harness_"):
                spent = (time.perf_counter() - started) * 1000.0
                state["call_ms"][cmd] = state["call_ms"].get(cmd, 0.0) + spent
            payload = {"ok": True, "result": result}
        except Exception as exc:  # surfaced to the frontend as an invoke rejection
            payload = {"ok": False, "error": str(exc)}
        self._send(200, json.dumps(payload).encode("utf-8"), "application/json")


if __name__ == "__main__":
    print(f"Zephyr IPC harness: http://127.0.0.1:{PORT}/index.html  vault={VAULT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
