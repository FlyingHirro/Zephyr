#!/usr/bin/env python3
"""The P2.2 workflow benchmark: the six scenarios of the reliability roadmap
(removed in 70f5ffb; see git history), run in Chromium against the dev IPC harness, plus the native Rust numbers.

    uv run --no-project --with playwright==1.65.2 python dev/bench/run.py
    uv run ... python dev/bench/run.py --sizes 1200 --runs 1 --edit-seconds 10   # quick look
    uv run ... python dev/bench/run.py --compare before.json after.json

What it measures, and what it does not:
  * The page is the real frontend (src/) in Chromium, under the app's CSP. The
    backend is the Python mirror of lib.rs, so backend times in the page numbers
    are Python's. Request counts, stale renders and page-side times are what this
    half is for; they do not depend on the backend's speed.
  * --native also runs the ignored Rust test bench_vault_at_scale against the same
    generated vaults: index, metadata and search times and peak memory of the real
    backend, in a release build.
  * Neither half is a packaged app in WebKitGTK or WebView2: no native WebView,
    no native watcher (the benchmark emits vault-changed the way the watcher would).
    Compare runs on the same machine only.

Every vault comes from dev/bench/make_vault.py with a fixed seed, so the same size
is the same bytes on every run. Results go to --out as JSON, with the machine,
browser and fixture recorded beside the numbers, and a table is printed.
"""
import argparse
import importlib.util
import json
import os
import platform
import random
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread

ROOT = Path(__file__).resolve().parents[2]
HARNESS = ROOT / "dev" / "ipc-harness" / "server.py"
sys.path.insert(0, str(Path(__file__).resolve().parent))
import make_vault  # noqa: E402

GRAPH = ("graph_seed", "graph_tick", "graph_stop")

# Installed before the app's own script: input-to-next-frame for every key, every
# render of the search results (with the term it highlights and the term in the
# box at that moment), and image load completion.
PROBE = r"""
(() => {
  const B = window.__bench = { keys: [], renders: [], marks: {} };
  addEventListener('keydown', (ev) => {
    const t0 = ev.timeStamp;
    requestAnimationFrame(() => setTimeout(() => B.keys.push(performance.now() - t0), 0));
  }, true);
  addEventListener('DOMContentLoaded', () => {
    const results = document.getElementById('search-results') || document.querySelector('.search-results');
    if (!results) return;
    new MutationObserver(() => {
      if (results.classList.contains('hidden')) return;
      const lit = results.querySelector('b');
      const input = document.getElementById('search-input');
      B.renders.push({ at: performance.now(), term: lit ? lit.textContent.toLowerCase() : null,
                       box: input ? input.value.toLowerCase() : null, empty: !lit });
    }).observe(results, { childList: true });
  });
})();
"""


def load_harness():
    spec = importlib.util.spec_from_file_location("zephyr_bench_harness", HARNESS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def pct(values, p):
    if not values:
        return None
    ordered = sorted(values)
    k = min(len(ordered) - 1, max(0, round(p / 100 * (len(ordered) - 1))))
    return round(ordered[k], 2)


def machine():
    cpu = platform.processor() or ""
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                cpu = line.split(":", 1)[1].strip()
                break
    except OSError:
        pass
    return {"os": platform.platform(), "cpu": cpu, "cores": os.cpu_count(), "python": platform.python_version()}


class Session:
    """One fresh Chromium page on one generated vault."""

    def __init__(self, pw, harness, vault: Path, viewport=(1400, 860)):
        self.harness, self.vault = harness, vault
        harness.VAULT = vault
        harness.state["index"] = None
        harness.state["changes"] += 1
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), harness.Handler)
        self.worker = Thread(target=self.http.serve_forever, daemon=True)
        self.worker.start()
        self.browser = pw.chromium.launch()
        self.page = self.browser.new_page(viewport={"width": viewport[0], "height": viewport[1]})
        self.page.add_init_script(PROBE)
        self.cdp = self.page.context.new_cdp_session(self.page)
        self.cdp.send("Performance.enable")
        self.heap_peak = 0

    def close(self):
        self.browser.close()
        self.http.shutdown()
        self.worker.join()

    def calls(self, reset=False):
        return self.page.evaluate(
            "(reset) => window.__TAURI__.core.invoke('harness_calls', {reset, detail: true})", reset)

    def heap(self, gc=False):
        if gc:
            self.cdp.send("HeapProfiler.collectGarbage")
        metrics = {m["name"]: m["value"] for m in self.cdp.send("Performance.getMetrics")["metrics"]}
        used = metrics.get("JSHeapUsedSize", 0)
        self.heap_peak = max(self.heap_peak, used)
        return round(used / 1e6, 2)

    def bench(self):
        return self.page.evaluate("() => { const b = window.__bench; const out = JSON.parse(JSON.stringify(b));"
                                  " b.keys.length = 0; b.renders.length = 0; return out; }")


def count(calls, *names):
    return sum(calls["calls"].get(n, 0) for n in names)


def scenario_open(s: Session, notes: int):
    page = s.page
    t0 = time.perf_counter()
    page.goto(f"http://127.0.0.1:{s.http.server_port}/")
    page.click("#open-folder")
    if notes:
        page.wait_for_selector(".tree-name", timeout=120000)
    else:
        page.wait_for_function("() => /notes/.test(document.getElementById('vault-stats').textContent)")
    tree_ms = (time.perf_counter() - t0) * 1000
    first = page.locator(".tree-item .tree-name").first
    t1 = time.perf_counter()
    first.click()
    page.wait_for_function("() => { const e = document.getElementById('editor');"
                           " return e && !e.disabled && e.value.length > 0; }", timeout=60000)
    editable_ms = (time.perf_counter() - t1) * 1000
    calls = s.calls(reset=True)
    return {
        "to_tree_ms": round(tree_ms, 1),
        "tree_to_editable_ms": round(editable_ms, 1),
        "first_editable_ms": round(tree_ms + editable_ms, 1),
        "backend_index_ms": calls["ms"].get("vault_index", 0),
        "index_builds": calls["builds"],
        "heap_mb": s.heap(gc=True),
    }


def scenario_edit(s: Session, seconds: float, rng: random.Random):
    """Type for `seconds` at about 12 keys a second, in the note already open."""
    page = s.page
    page.click("#editor")
    page.keyboard.press("Control+End")
    s.bench()
    s.calls(reset=True)
    words = make_vault.WORDS
    deadline = time.perf_counter() + seconds
    typed = 0
    while time.perf_counter() < deadline:
        text = " " + " ".join(rng.choice(words) for _ in range(4))
        page.keyboard.type(text, delay=80)
        typed += len(text)
    page.wait_for_timeout(1500)              # the last autosave and its refresh land
    b = s.bench()
    calls = s.calls(reset=True)
    keys = b["keys"]
    return {
        "seconds": seconds, "keys": typed,
        "input_delay_ms": {"median": pct(keys, 50), "p95": pct(keys, 95), "max": pct(keys, 100)},
        "writes": count(calls, "write_file"),
        "index_requests": count(calls, "vault_index"),
        "full_scans": calls["builds"],
        "graph_requests": count(calls, *GRAPH),
        "backend_ms": round(sum(calls["ms"].values()), 1),
        "heap_mb": s.heap(),
    }


def scenario_search(s: Session):
    """Type a query in bursts, pausing past the debounce between them, so several
    searches overlap the way a real hesitant typist's do."""
    page = s.page
    page.click("#search-input")
    page.fill("#search-input", "")
    s.bench()
    s.calls(reset=True)
    bursts = ["zep", "hyr", " gal", "lery"]
    final = "".join(bursts)
    last_key = 0.0
    for i, chunk in enumerate(bursts):
        page.keyboard.type(chunk, delay=35)
        last_key = page.evaluate("performance.now()")
        if i < len(bursts) - 1:
            page.wait_for_timeout(260)
    page.wait_for_timeout(3000)
    b = s.bench()
    calls = s.calls(reset=True)
    renders = b["renders"]
    stale = [r for r in renders if r["term"] is not None and r["term"] != r["box"]]
    latest = [r for r in renders if r["term"] == final and r["at"] >= last_key]
    shown = renders[-1]["term"] if renders else None
    page.fill("#search-input", "")
    page.keyboard.press("Escape")
    return {
        "searches": count(calls, "search_files"),
        "renders": len(renders),
        "stale_renders": len(stale),
        "time_to_latest_ms": round(latest[0]["at"] - last_key, 1) if latest else None,
        "final_results_match_box": shown == final,
        "backend_search_ms": calls["ms"].get("search_files", 0),
    }


def scenario_images(s: Session, images: int):
    page = s.page
    if not images:
        return None
    before = s.heap(gc=True)
    s.calls(reset=True)
    t0 = time.perf_counter()
    page.locator(".tree-name", has_text="Gallery").first.click()
    page.wait_for_function("() => document.getElementById('editor').value.includes('Gallery')")
    page.keyboard.press("Control+p")
    page.wait_for_function(
        "(n) => { const imgs = [...document.querySelectorAll('#preview img')];"
        " return imgs.length >= n && imgs.every(i => (i.complete && i.naturalWidth > 0) || i.classList.contains('missing')); }",
        arg=images, timeout=120000)
    preview_ms = (time.perf_counter() - t0) * 1000
    loaded = page.evaluate("() => [...document.querySelectorAll('#preview img')].filter(i => i.naturalWidth > 0).length")
    during = s.heap()
    reads_first = count(s.calls(reset=True), "read_asset")
    page.keyboard.press("Control+p")
    page.locator(".tree-item .tree-name").filter(has_not_text="Gallery").first.click()
    page.wait_for_timeout(400)
    after = s.heap(gc=True)
    # A second visit: what was kept, and what is read again.
    page.locator(".tree-name", has_text="Gallery").first.click()
    page.keyboard.press("Control+p")
    t1 = time.perf_counter()
    page.wait_for_function(
        "(n) => { const imgs = [...document.querySelectorAll('#preview img')];"
        " return imgs.length >= n && imgs.every(i => (i.complete && i.naturalWidth > 0) || i.classList.contains('missing')); }",
        arg=images, timeout=120000)
    again_ms = (time.perf_counter() - t1) * 1000
    reads_again = count(s.calls(reset=True), "read_asset")
    page.keyboard.press("Control+p")
    return {
        "images": images, "loaded": loaded, "preview_ms": round(preview_ms, 1), "reads": reads_first,
        "heap_before_mb": before, "heap_open_mb": during, "heap_after_close_mb": after,
        "retained_mb": round(after - before, 2),
        "second_visit_ms": round(again_ms, 1), "second_visit_reads": reads_again,
    }


def scenario_board(s: Session, vault: Path):
    """An outside edit while the board is open: how long until its card shows,
    and how many refreshes it took. The benchmark emits vault-changed the way the
    native watcher would after its debounce."""
    page = s.page
    page.keyboard.press("Control+Shift+g")
    page.wait_for_selector(".board-grid")
    s.calls(reset=True)
    marker = f"bench card {int(time.time() * 1000) % 100000}"
    target = vault / "Bench outside.md"
    target.write_text(f"# Outside\n\n- [ ] {marker}\n", encoding="utf-8")
    t0 = time.perf_counter()
    page.evaluate("() => window.__TAURI__.event.emit('vault-changed', {})")
    page.wait_for_function("(m) => [...document.querySelectorAll('.board-card')].some(c => c.textContent.includes(m))",
                           arg=marker, timeout=60000)
    seen_ms = (time.perf_counter() - t0) * 1000
    page.wait_for_timeout(600)
    calls = s.calls(reset=True)
    target.unlink()
    page.keyboard.press("Escape")
    return {"card_visible_ms": round(seen_ms, 1), "index_requests": count(calls, "vault_index"),
            "full_scans": calls["builds"], "metadata_requests": count(calls, "get_folder_metadata")}


def scenario_idle(s: Session, idle_seconds: float, cycles: int):
    page = s.page
    page.locator(".tree-item .tree-name").first.click()
    start_heap = s.heap(gc=True)
    s.calls(reset=True)
    page.wait_for_timeout(idle_seconds * 1000)
    idle = s.calls(reset=True)
    views = ["Control+p", "Control+p", "Control+e", "Control+e", "Control+g", "Control+g",
             "Control+Shift+v", "Escape", "Control+Shift+g", "Escape"]
    heaps = []
    for _ in range(cycles):
        for key in views:
            page.keyboard.press(key)
            page.wait_for_timeout(120)
        heaps.append(s.heap(gc=True))
    changes = s.calls(reset=True)
    return {
        "idle_seconds": idle_seconds, "idle_requests": sum(idle["calls"].values()),
        "idle_by_command": idle["calls"],
        "cycles": cycles, "cycle_requests": sum(changes["calls"].values()),
        "cycle_graph_requests": count(changes, *GRAPH),
        "heap_start_mb": start_heap, "heap_per_cycle_mb": heaps,
        # After a GC at the end of each cycle. A cache that is held and released
        # moves this up and down; a leak only goes up. The range says which.
        "heap_growth_mb": round(heaps[-1] - heaps[0], 2) if heaps else None,
        "heap_range_mb": round(max(heaps) - min(heaps), 2) if heaps else None,
        "heap_rising": bool(heaps) and all(b > a + 0.5 for a, b in zip(heaps, heaps[1:])),
    }


def run_size(pw, harness, notes, args, rng):
    images = 0 if notes == 0 else args.images
    with TemporaryDirectory(prefix=f"zephyr-bench-{notes}-") as folder:
        vault = Path(folder)
        made = make_vault.make(vault, notes, images, args.seed, datetime(2026, 12, 13).date())
        if notes == 0:
            # "Empty" is a fresh vault with the one note a new user writes first.
            (vault / "Welcome.md").write_text("# Welcome\n\nFirst note.\n", encoding="utf-8")
            made["notes"] = 1
        s = Session(pw, harness, vault)
        try:
            out = {"fixture": made}
            out["open"] = scenario_open(s, made["notes"])
            out["edit"] = scenario_edit(s, args.edit_seconds, rng)
            out["search"] = scenario_search(s)
            out["images"] = scenario_images(s, images)
            out["board"] = scenario_board(s, vault)
            out["idle"] = scenario_idle(s, args.idle_seconds, args.cycles)
            out["heap_peak_mb"] = round(s.heap_peak / 1e6, 2)
            out["browser"] = s.browser.version
        finally:
            s.close()
        native = run_native(vault) if args.native else None
    out["native"] = native
    return out


def run_native(vault: Path):
    env = dict(os.environ, ZEPHYR_BENCH_VAULT=str(vault))
    proc = subprocess.run(["cargo", "test", "--release", "--lib", "-q", "--", "--ignored", "--nocapture",
                           "bench_vault_at_scale"], cwd=ROOT / "src-tauri", env=env,
                          capture_output=True, text=True, timeout=1800)
    for line in proc.stdout.splitlines():
        if line.startswith("zephyr-bench: "):
            return json.loads(line[len("zephyr-bench: "):])
    return {"error": (proc.stderr or proc.stdout)[-800:]}


def median_of(runs, path):
    values = []
    for run in runs:
        v = run
        for key in path:
            v = v.get(key) if isinstance(v, dict) else None
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            values.append(v)
    return round(statistics.median(values), 2) if values else None


ROWS = [
    ("first editable note (ms)", ("open", "first_editable_ms")),
    ("  of which index, harness (ms)", ("open", "backend_index_ms")),
    ("edit: input delay median (ms)", ("edit", "input_delay_ms", "median")),
    ("edit: input delay p95 (ms)", ("edit", "input_delay_ms", "p95")),
    ("edit: writes", ("edit", "writes")),
    ("edit: full scans", ("edit", "full_scans")),
    ("edit: graph requests", ("edit", "graph_requests")),
    ("search: requests", ("search", "searches")),
    ("search: stale renders", ("search", "stale_renders")),
    ("search: time to latest (ms)", ("search", "time_to_latest_ms")),
    ("images: loaded", ("images", "loaded")),
    ("images: preview (ms)", ("images", "preview_ms")),
    ("images: second visit (ms)", ("images", "second_visit_ms")),
    ("images: retained after close (MB)", ("images", "retained_mb")),
    ("board: card visible (ms)", ("board", "card_visible_ms")),
    ("board: full scans", ("board", "full_scans")),
    ("idle: requests", ("idle", "idle_requests")),
    ("views: graph requests", ("idle", "cycle_graph_requests")),
    ("views: heap, first → last cycle (MB)", ("idle", "heap_growth_mb")),
    ("views: heap range over cycles (MB)", ("idle", "heap_range_mb")),
    ("JS heap peak (MB)", ("heap_peak_mb",)),
    ("native: index cold (ms)", ("native", "index_cold_ms", "median")),
    ("native: index after a save (ms)", ("native", "index_after_one_save_ms", "median")),
    ("native: metadata (ms)", ("native", "metadata_build_ms", "median")),
    ("native: search (ms)", ("native", "search_common_ms", "median")),
    ("native: peak RSS (MB)", ("native", "peak_rss_kb")),
]


def table(report, other=None):
    sizes = list(report["sizes"])
    head = "| | " + " | ".join(f"{s} notes" for s in sizes) + " |"
    lines = [head, "|---" * (len(sizes) + 1) + "|"]
    for label, path in ROWS:
        cells = []
        for size in sizes:
            v = median_of(report["sizes"][size], path)
            if v is not None and path[-1] == "peak_rss_kb":
                v = round(v / 1024, 1)
            cell = "—" if v is None else str(v)
            if other and size in other["sizes"]:
                w = median_of(other["sizes"][size], path)
                if w is not None and path[-1] == "peak_rss_kb":
                    w = round(w / 1024, 1)
                if w is not None and v is not None:
                    cell = f"{w} → {v}"
            cells.append(cell)
        if any(c != "—" for c in cells):
            lines.append(f"| {label} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sizes", default="0,1200,10000", help="comma-separated note counts")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--edit-seconds", type=float, default=60)
    ap.add_argument("--idle-seconds", type=float, default=10)
    ap.add_argument("--cycles", type=int, default=5)
    ap.add_argument("--images", type=int, default=40)
    ap.add_argument("--seed", type=int, default=20261213)
    ap.add_argument("--native", action="store_true", help="also run the Rust bench on each vault")
    ap.add_argument("--label", default="", help="what this run is, e.g. a commit")
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--compare", nargs=2, type=Path, metavar=("BEFORE", "AFTER"),
                    help="print a before → after table from two result files and exit")
    args = ap.parse_args()

    if args.compare:
        before, after = (json.loads(p.read_text()) for p in args.compare)
        print(f"{before.get('label') or args.compare[0]} → {after.get('label') or args.compare[1]}\n")
        print(table(after, before))
        return

    from playwright.sync_api import sync_playwright
    harness = load_harness()
    sizes = [int(x) for x in args.sizes.split(",") if x.strip()]
    report = {
        "label": args.label,
        "when": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "commit": subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT,
                                 capture_output=True, text=True).stdout.strip(),
        "dirty": bool(subprocess.run(["git", "status", "--porcelain", "src", "src-tauri/src", "dev"], cwd=ROOT,
                                     capture_output=True, text=True).stdout.strip()),
        "machine": machine(),
        "mode": "Chromium (Playwright) + Python IPC harness; native = Rust release build",
        "settings": {k: v for k, v in vars(args).items() if k not in ("out", "compare")},
        "sizes": {},
    }
    with sync_playwright() as pw:
        for notes in sizes:
            runs = []
            for r in range(args.runs):
                rng = random.Random(args.seed + r)
                print(f"… {notes} notes, run {r + 1}/{args.runs}", file=sys.stderr, flush=True)
                runs.append(run_size(pw, harness, notes, args, rng))
            report["sizes"][str(notes)] = runs
    report["browser"] = next((run["browser"] for runs in report["sizes"].values() for run in runs), None)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=1))
    m = report["machine"]
    print(f"{m['os']} · {m['cpu']} · {m['cores']} threads · Chromium {report['browser']} · "
          f"commit {report['commit']}{' (dirty)' if report['dirty'] else ''} · median of {args.runs}\n")
    print(table(report))


if __name__ == "__main__":
    main()
