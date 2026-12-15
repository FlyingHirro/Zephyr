#!/usr/bin/env python3
"""How crowded the graph view is, measured the way the page experiences it.

The layout freezes when the page stops asking for ticks (alpha <= GRAPH_ALPHA_FLOOR),
so this runs the layout to that point and then measures the map the user is shown:
extent against the pane, notes drawn on top of each other, gaps between them, and
labels landing on each other's text.

Modes, for the same graph:
  today     lib.rs before the crowding fix: per-mention edges, size-blind repulsion,
            one spring stiffness for every link, fixed gravity, no contact rule.
  fixture   the rules in tests/fixtures/graph-physics.json, edges deduplicated.

Usage:
  dev/bench/graph_crowding.py                  # the fixture cases only
  dev/bench/graph_crowding.py --vault PATH     # a vault too (read-only scan)
  dev/bench/graph_crowding.py --pane 840 640
"""
import argparse
import json
import math
import os
import re
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FIXTURE = os.path.join(ROOT, "tests", "fixtures", "graph-physics.json")
LINK_RE = re.compile(r"\[\[([^\]]+)\]\]")
IGNORED = {".git", ".obsidian", "node_modules", ".venv", ".attachments"}
CELL = 200.0

# lib.rs before the fix, kept here so the measurement can show what it did.
TODAY = {
    "GRAPH_REPULSION_NODES": None, "GRAPH_CONTACT_GAP": None, "GRAPH_CONTACT": None,
    "GRAPH_SPRING": 0.12, "GRAPH_REST_PER_DEGREE": None,
    "GRAPH_GRAVITY": 0.0016, "GRAPH_GRAVITY_NODES": None, "GRAPH_RELAX_SWEEPS": 0,
}


def fixture():
    with open(FIXTURE, encoding="utf-8") as handle:
        return json.load(handle)


def radius(degree, c):
    return min(c["GRAPH_NODE_RADIUS_MAX"],
               c["GRAPH_NODE_RADIUS_BASE"] + math.sqrt(degree) * c["GRAPH_NODE_RADIUS_PER_DEGREE"])


def layout(names, edges, c, dedup=True):
    """Mirror of lib.rs sim_step, run to the point the page stops asking for ticks."""
    names = sorted(set(names))
    idx = {name: i for i, name in enumerate(names)}
    pairs = []
    seen = set()
    for a, b in edges:
        if a not in idx or b not in idx or a == b:
            continue
        key = (min(a, b), max(a, b)) if dedup else (a, b)
        if key in seen:
            continue
        seen.add(key)
        pairs.append((idx[a], idx[b]))
    n = len(names)
    pos = []
    for i in range(n):
        f = float(i)
        pos += [f % 7 * 8 - 24 + math.cos(f) * 60, f % 5 * 9 - 22 + math.sin(f) * 60]
    vel = [0.0] * (n * 2)
    degree = [0] * n
    for a, b in pairs:
        degree[a] += 1
        degree[b] += 1
    gap = c["GRAPH_CONTACT_GAP"]
    radii = [radius(d, c) if gap else 6.0 for d in degree]
    anchor = (sum(pos[0::2]) / n, sum(pos[1::2]) / n)
    rep = c["GRAPH_REPULSION"] * (1.0 + n / c["GRAPH_REPULSION_NODES"] if c["GRAPH_REPULSION_NODES"] else 1.0)
    gravity = c["GRAPH_GRAVITY"] / (1.0 + n / c["GRAPH_GRAVITY_NODES"] if c["GRAPH_GRAVITY_NODES"] else 1.0)
    alpha = 1.0
    frames = 0
    while alpha > c["GRAPH_ALPHA_FLOOR"]:
        frames += 1
        cells = defaultdict(list)
        for i in range(n):
            cells[(math.floor(pos[2 * i] / CELL), math.floor(pos[2 * i + 1] / CELL))].append(i)
        for i in range(n):
            x, y = pos[2 * i], pos[2 * i + 1]
            key = (math.floor(x / CELL), math.floor(y / CELL))
            fx = fy = 0.0
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for j in cells.get((key[0] + dx, key[1] + dy), ()):
                        if j == i:
                            continue
                        ddx, ddy = x - pos[2 * j], y - pos[2 * j + 1]
                        d2 = ddx * ddx + ddy * ddy
                        if d2 > c["GRAPH_REPULSION_RANGE2"]:
                            continue
                        if d2 < 1.0:
                            away = 1.0 if i < j else -1.0
                            d2 = 1.0
                            ddx, ddy = away, 0.5 * away
                        d = math.sqrt(d2)
                        if gap:
                            need = (radii[i] + radii[j]) * gap
                            force = rep * need * need / 100.0 / d2 * alpha
                            if d < need:
                                force += c["GRAPH_CONTACT"] * (need - d)
                        else:
                            force = c["GRAPH_REPULSION"] / d2 * alpha
                        fx += ddx / d * force
                        fy += ddy / d * force
            vel[2 * i] += fx
            vel[2 * i + 1] += fy
        for a, b in pairs:
            dx, dy = pos[2 * b] - pos[2 * a], pos[2 * b + 1] - pos[2 * a + 1]
            d = max(math.sqrt(dx * dx + dy * dy), 1.0)
            if c["GRAPH_REST_PER_DEGREE"]:
                da, db = degree[a], degree[b]
                rest = c["GRAPH_SPRING_REST"] + c["GRAPH_REST_PER_DEGREE"] * math.sqrt(max(da, db))
                stiff = c["GRAPH_SPRING"] / max(1, min(da, db))
            else:
                rest, stiff = c["GRAPH_SPRING_REST"], c["GRAPH_SPRING"]
            force = ((d - rest) / d) * stiff * alpha
            vel[2 * a] += dx * force
            vel[2 * a + 1] += dy * force
            vel[2 * b] -= dx * force
            vel[2 * b + 1] -= dy * force
        for i in range(n):
            vel[2 * i] += (anchor[0] - pos[2 * i]) * gravity * alpha
            vel[2 * i + 1] += (anchor[1] - pos[2 * i + 1]) * gravity * alpha
            pos[2 * i] += max(-c["GRAPH_VELOCITY_CLAMP"], min(c["GRAPH_VELOCITY_CLAMP"], vel[2 * i]))
            pos[2 * i + 1] += max(-c["GRAPH_VELOCITY_CLAMP"], min(c["GRAPH_VELOCITY_CLAMP"], vel[2 * i + 1]))
            vel[2 * i] *= c["GRAPH_DAMPING"]
            vel[2 * i + 1] *= c["GRAPH_DAMPING"]
        for _ in range(c["GRAPH_RELAX_SWEEPS"]):
            bins = defaultdict(list)
            for i in range(n):
                bins[(math.floor(pos[2 * i] / CELL), math.floor(pos[2 * i + 1] / CELL))].append(i)
            for i in range(n):
                key = (math.floor(pos[2 * i] / CELL), math.floor(pos[2 * i + 1] / CELL))
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        for j in bins.get((key[0] + dx, key[1] + dy), ()):
                            if j <= i:
                                continue
                            need = (radii[i] + radii[j]) * gap
                            ddx, ddy = pos[2 * j] - pos[2 * i], pos[2 * j + 1] - pos[2 * i + 1]
                            d = math.hypot(ddx, ddy)
                            if d >= need or d < 1e-6:
                                continue
                            push = (need - d) / 2
                            pos[2 * i] -= ddx / d * push
                            pos[2 * i + 1] -= ddy / d * push
                            pos[2 * j] += ddx / d * push
                            pos[2 * j + 1] += ddy / d * push
        alpha *= c["GRAPH_ALPHA_DECAY"]
    return pos, radii, degree, frames


def fixture_graph(case, gen):
    """The generator rule the fixture states, so Rust, the page and this tool build
    the same graph from the same numbers."""
    n = case["nodes"]
    names = [f"n{i}" for i in range(n)]
    edges = []
    for h in range(gen["hubs"]):
        for i in range(case["spokes"]):
            t = (h * gen["hub_offset"] + i * gen["hub_stride"]) % n
            if t != h:
                edges.append((names[h], names[t]))
    for i in range(n):
        for k in range(case["extras"]):
            t = (i * gen["extra_stride"] + gen["extra_offset"] + k * gen["extra_spacing"]) % n
            if t != i:
                edges.append((names[i], names[t]))
    return names, edges


def scan(folder):
    """Notes and wiki-link edges, read-only. Links resolve by bare name, as Zephyr does."""
    names = []
    for base, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if d not in IGNORED]
        for fn in files:
            if fn.endswith(".md"):
                names.append(os.path.relpath(os.path.join(base, fn), folder).replace(os.sep, "/"))
    names.sort()
    by_name = {}
    for path in names:
        by_name.setdefault(path.split("/")[-1][:-3], path)
    edges = []
    occurrences = 0
    for path in names:
        try:
            text = open(os.path.join(folder, path), encoding="utf-8").read()
        except (UnicodeDecodeError, OSError):
            continue
        for raw in LINK_RE.findall(text):
            target = raw.strip().split("|")[0]
            match = by_name.get(target)
            if match and match != path:
                edges.append((path, match))
                occurrences += 1
    return names, edges, occurrences


def metrics(pos, radii, degree, pane_w, pane_h):
    """What the pane shows after fit(): tiny dots, overlapping notes, colliding names."""
    n = len(radii)
    xs, ys = pos[0::2], pos[1::2]
    extent = (max(xs) - min(xs), max(ys) - min(ys))
    scale = min(pane_w * 0.94 / max(extent[0], 1.0), pane_h * 0.94 / max(extent[1], 1.0))
    bins = defaultdict(list)
    for i in range(n):
        bins[(int(pos[2 * i] // 60), int(pos[2 * i + 1] // 60))].append(i)
    overlap = 0
    nn = []
    for i in range(n):
        gx, gy = int(pos[2 * i] // 60), int(pos[2 * i + 1] // 60)
        best = 1e9
        for dx in (-2, -1, 0, 1, 2):
            for dy in (-2, -1, 0, 1, 2):
                for j in bins.get((gx + dx, gy + dy), ()):
                    if j == i:
                        continue
                    d = math.hypot(pos[2 * i] - pos[2 * j], pos[2 * i + 1] - pos[2 * j + 1])
                    best = min(best, d)
                    if d < radii[i] + radii[j]:
                        overlap += 1
        nn.append(best)
    nn.sort()
    boxes = []
    drawn = 0
    blocked = 0
    for i in sorted(range(n), key=lambda k: -degree[k]):
        sx, sy = pos[2 * i] * scale, (pos[2 * i + 1] + radii[i] + 11) * scale
        if any(abs(bx - sx) < 55 and abs(by - sy) < 12 for bx, by in boxes):
            blocked += 1
            continue
        boxes.append((sx, sy))
        drawn += 1
    return dict(extent=extent, scale=scale, overlap=overlap // 2, nn_min=nn[0], nn_med=nn[n // 2],
                labels=drawn, blocked=blocked, node_px=2 * min(radii) * scale)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vault", help="a vault to scan read-only, in addition to the fixture cases")
    parser.add_argument("--pane", type=int, nargs=2, metavar=("W", "H"), help="pane size, default 840x640")
    args = parser.parse_args()
    box = fixture()
    constants, gen = box["constants"], box["generator"]
    pane = tuple(args.pane) if args.pane else (840, 640)
    graphs = [(case["name"], fixture_graph(case, gen), False) for case in box["cases"]]
    if args.vault:
        names, edges, occurrences = scan(args.vault)
        graphs.append((os.path.basename(args.vault.rstrip("/")), (names, edges), False))
        print(f"vault: {len(set(names))} notes, {occurrences} link occurrences, "
              f"{len(set((min(a, b), max(a, b)) for a, b in edges))} distinct pairs")
    for name, (nodes, edges), dedup in graphs:
        for mode, c in (("today", {**constants, **TODAY}), ("fixture", constants)):
            # "today" runs the graph as the index used to hand it out: every mention
            # is an edge. "fixture" runs the deduplicated graph.
            pos, radii, degree, frames = layout(nodes, edges, c, dedup=dedup or mode == "fixture")
            m = metrics(pos, radii, degree, *pane)
            print(f"{name:<14} {mode:<8} notes {len(set(nodes)):>5} edges {len(edges):>5} "
                  f"frames {frames:>3} extent {m['extent'][0]:>5.0f}x{m['extent'][1]:<5.0f} "
                  f"scale {m['scale']:.2f} node_px {m['node_px']:>4.1f} overlap {m['overlap']:>6} "
                  f"nn_min {m['nn_min']:>6.1f} nn_med {m['nn_med']:>6.1f} "
                  f"labels {m['labels']:>4} blocked {m['blocked']:>4}", flush=True)


if __name__ == "__main__":
    main()
