"""The rules the Python harness must share with lib.rs, checked against the same
files lib.rs checks itself against.

tests/fixtures/text-rules.json  revisions, line endings, task lines, line splicing, prose
tests/fixtures/link-resolution.json  (run in test_harness_ipc.py)
lib.rs MAX_* limits               every one has the same value in the harness, and
                                  the page's copies (graph.js) agree as well

lib.rs is the reference: a difference here is a bug in the mirror.

Run: python -m unittest tests.test_shared_rules
"""
import importlib.util
import json
import math
import re
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = json.loads((ROOT / "tests" / "fixtures" / "text-rules.json").read_text(encoding="utf-8"))
GRAPH = json.loads((ROOT / "tests" / "fixtures" / "graph-physics.json").read_text(encoding="utf-8"))
EDGES = json.loads((ROOT / "tests" / "fixtures" / "graph-edges.json").read_text(encoding="utf-8"))


def harness():
    spec = importlib.util.spec_from_file_location("zephyr_rules_harness", ROOT / "dev" / "ipc-harness" / "server.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


RUST_SOURCES = [*sorted((ROOT / "src-tauri" / "src").rglob("*.rs")),
                *sorted((ROOT / "src-tauri" / "crates" / "vault" / "src").rglob("*.rs"))]
# The app crate's own sources (the graph layout lives in src-tauri/src/graph.rs).
APP_SOURCES = sorted((ROOT / "src-tauri" / "src").rglob("*.rs"))


def rust_limits():
    """Every `const MAX_…: usize = …;` in the app and the shared vault crate, evaluated."""
    source = "\n".join(p.read_text(encoding="utf-8") for p in RUST_SOURCES)
    out = {}
    for name, expr in re.findall(r"^(?:pub(?:\(crate\))? )?const (MAX_\w+): \w+ = ([^;]+);", source, flags=re.M):
        if re.fullmatch(r"[\d_ *+]+", expr.strip()):
            out[name] = eval(expr.replace("_", ""))  # digits, spaces and * only
    return out


class TextRulesTest(unittest.TestCase):
    h = harness()

    def test_revisions(self):
        for case in FIXTURE["revision"]:
            self.assertEqual(self.h.revision_of(case["text"].encode("utf-8")), case["revision"], repr(case["text"]))

    def test_line_endings(self):
        # The harness reports these from the bytes in cmd_read_file; the rule is the
        # same two expressions, so check them on the bytes directly.
        for case in FIXTURE["eol"]:
            data = case["text"].encode("utf-8")
            eol = "crlf" if b"\r\n" in data else "lf"
            self.assertEqual(eol, case["eol"], repr(case["text"]))
            self.assertEqual(data.endswith(b"\n"), case["final_newline"], repr(case["text"]))
        source = (ROOT / "dev" / "ipc-harness" / "server.py").read_text(encoding="utf-8")
        self.assertIn('"eol": "crlf" if b"\\r\\n" in data else "lf"', source)
        self.assertIn('"final_newline": data.endswith(b"\\n")', source)

    def test_dates(self):
        for case in FIXTURE["dates"]:
            want = case["raw"] if case["valid"] else None
            self.assertEqual(self.h.valid_date(case["raw"]), want, case)
            self.assertEqual(self.h.extract_due(f"call \N{CALENDAR} {case['raw']} soon"), want, case)

    def test_prose(self):
        h = self.h
        for case in FIXTURE["prose"]:
            content, why = case["content"], case["why"]
            self.assertEqual(h.extract_headings(content), case["headings"], f"headings: {why}")
            self.assertEqual(h.extract_links(content), case["links"], f"links: {why}")
            self.assertEqual(h.extract_tags(content), case["tags"], f"tags: {why}")
            lines = [t["line"] for t in h.extract_tasks(content, "n.md", "n.md")]
            self.assertEqual(lines, case["task_lines"], f"task lines: {why}")

    def test_task_lines(self):
        h = self.h
        for case in FIXTURE["task_line"]:
            line = case["line"]
            if h.task_marker(line) is None:
                got = None
            else:
                got = line
                if "done" in case:
                    got = h.set_task_state(got, case["done"])
                if "due" in case:
                    got = h.set_due_token(got, case["due"] or None)
            self.assertEqual(got, case["expect"], f"{line!r}: {case.get('why', '')}")

    def test_task_text(self):
        for case in FIXTURE["task_text"]:
            self.assertEqual(self.h.task_text(case["line"]), case["text"], f"{case['line']!r}: {case.get('why', '')}")

    def test_line_body(self):
        for case in FIXTURE["line_body"]:
            self.assertEqual(self.h.line_body(case["content"], case["line"]), case["expect"],
                             f"line {case['line']} of {case['content']!r}")

    def test_splice(self):
        for case in FIXTURE["splice"]:
            self.assertEqual(self.h.splice_line(case["content"], case["line"], case["body"]), case["expect"],
                             f"line {case['line']} of {case['content']!r}: {case.get('why', '')}")


class GraphPhysicsTest(unittest.TestCase):
    """tests/fixtures/graph-physics.json: the graph layout's numbers and the crowding
    cases. lib.rs is the reference; the page (graph.js) and this harness are mirrors,
    so all three are checked against the same file and run the same cases."""
    h = harness()

    def test_the_layout_numbers_are_one_shared_copy(self):
        rust = "\n".join(p.read_text(encoding="utf-8") for p in APP_SOURCES)
        page = (ROOT / "src" / "graph.js").read_text(encoding="utf-8")
        for name, value in GRAPH["constants"].items():
            kind = "usize" if name == "GRAPH_RELAX_SWEEPS" else "f64"
            found = re.search(rf"^(?:pub(?:\(crate\))? )?const {name}: {kind} = ([^;]+);", rust, flags=re.M)
            self.assertIsNotNone(found, f"lib.rs has no {name}")
            expr = found.group(1).strip()
            if re.fullmatch(r'[\d.]+', expr):
                self.assertEqual(float(expr), float(value), f"lib.rs {name}")
            else:
                # Derived rather than written out: check the derivation itself.
                self.assertEqual(expr, "GRAPH_CELL * GRAPH_CELL", f"lib.rs {name}")
                self.assertEqual(value, GRAPH["constants"]["GRAPH_CELL"] ** 2, f"fixture {name}")
            self.assertEqual(getattr(self.h, name), value, f"the harness has no {name} or a different one")
            js = re.search(rf"const {name} = ([\d.]+);", page)
            self.assertIsNotNone(js, f"graph.js has no {name}")
            self.assertEqual(float(js.group(1)), float(value), f"graph.js {name}")
        # The range is derived from the cell in lib.rs, written out in the others.
        self.assertIn("const GRAPH_REPULSION_RANGE2: f64 = GRAPH_CELL * GRAPH_CELL;", rust)
        self.assertEqual(float(re.search(r"const GRAPH_REPULSION_RANGE2 = ([\d.]+);", page).group(1)),
                         GRAPH["constants"]["GRAPH_CELL"] ** 2)

    def test_the_node_radius_is_one_rule(self):
        c = GRAPH["constants"]
        for degree in (0, 1, 4, 9, 40, 100, 1000):
            want = min(c["GRAPH_NODE_RADIUS_MAX"],
                       c["GRAPH_NODE_RADIUS_BASE"] + math.sqrt(degree) * c["GRAPH_NODE_RADIUS_PER_DEGREE"])
            self.assertEqual(self.h.graph_radius(degree), want, f"radius at degree {degree}")
        page = (ROOT / "src" / "graph.js").read_text(encoding="utf-8")
        for name in ("GRAPH_NODE_RADIUS_MAX", "GRAPH_NODE_RADIUS_BASE", "GRAPH_NODE_RADIUS_PER_DEGREE"):
            self.assertIn(name, page, f"graph.js does not size nodes with {name}")

    def test_the_harness_layout_grows_with_the_vault(self):
        """The same cases lib.rs and graph.js run. The layout freezes when alpha
        reaches GRAPH_ALPHA_FLOOR, and that frozen map is what the user is shown."""
        h = self.h
        gen = GRAPH["generator"]
        for case in GRAPH["cases"]:
            n = case["nodes"]
            ids = [f"n{i}" for i in range(n)]
            pairs: set[tuple[int, int]] = set()
            flat: list[int] = []

            def link(a: int, b: int) -> None:
                if a == b:
                    return
                key = (min(a, b), max(a, b))
                if key in pairs:
                    return
                pairs.add(key)
                flat.extend((a, b))

            for hub in range(gen["hubs"]):
                for i in range(case["spokes"]):
                    link(hub, (hub * gen["hub_offset"] + i * gen["hub_stride"]) % n)
            for i in range(n):
                for k in range(case["extras"]):
                    link(i, (i * gen["extra_stride"] + gen["extra_offset"] + k * gen["extra_spacing"]) % n)

            sim = h.GraphSim(ids, flat)
            frames = 0
            while sim.alpha > GRAPH["constants"]["GRAPH_ALPHA_FLOOR"]:
                h.sim_step(sim)
                frames += 1
            self.assertLessEqual(frames, 120, f"{case['name']} never cooled")

            radius = [h.graph_radius(d) for d in sim.degree]
            bins: dict[tuple[int, int], list[int]] = {}
            for i in range(n):
                bins.setdefault((int(sim.pos[2 * i] // 60), int(sim.pos[2 * i + 1] // 60)), []).append(i)
            overlapping = 0
            nearest = math.inf
            for i in range(n):
                gx, gy = int(sim.pos[2 * i] // 60), int(sim.pos[2 * i + 1] // 60)
                for dx in range(-2, 3):
                    for dy in range(-2, 3):
                        for j in bins.get((gx + dx, gy + dy), ()):
                            if j <= i:
                                continue
                            d = math.hypot(sim.pos[2 * i] - sim.pos[2 * j], sim.pos[2 * i + 1] - sim.pos[2 * j + 1])
                            nearest = min(nearest, d)
                            if d < radius[i] + radius[j]:
                                overlapping += 1
            xs = sim.pos[0::2]
            ys = sim.pos[1::2]
            extent = max(max(xs) - min(xs), max(ys) - min(ys))
            inv = case["invariants"]
            was = inv["was"]
            self.assertLessEqual(overlapping, inv["overlapping_pairs_at_most"],
                                 f"{case['name']}: {overlapping} pairs of notes are drawn on top of "
                                 f"each other; before the fix, {was}")
            self.assertGreaterEqual(nearest, inv["nearest_neighbour_at_least"],
                                    f"{case['name']}: nearest neighbour {nearest:.1f} px; before the fix, {was}")
            self.assertGreaterEqual(extent, inv["extent_at_least"],
                                    f"{case['name']}: the map is only {extent:.0f} px across; before the fix, {was}")

    def test_index_edges_are_relations_not_mention_counts(self):
        """tests/fixtures/graph-edges.json, the same file zephyr-vault's own test runs."""
        h = self.h
        root = Path(tempfile.mkdtemp(prefix="zephyr-edges-"))
        for name, text in EDGES["notes"].items():
            (root / name).write_text(text, encoding="utf-8")
        index = h.build_index(root)
        # The harness speaks in absolute paths; the fixture names notes by file.
        name = lambda path: Path(path).name
        pairs = sorted({tuple(sorted((name(e["from"]), name(e["to"])))) for e in index["edges"]})
        want = sorted(tuple(sorted(pair)) for pair in EDGES["expect"]["edges"])
        self.assertEqual(pairs, want, EDGES["why"])
        self.assertEqual(index["stats"]["edges"], EDGES["expect"]["stats_edges"])
        for node in index["nodes"]:
            if name(node["id"]) in EDGES["expect"]["degrees"]:
                self.assertEqual(node["degree"], EDGES["expect"]["degrees"][name(node["id"])],
                                 f"degree of {node['id']} counted mentions, not neighbours")
        backlinks = {name(key): sorted(name(source) for source in rows)
                     for key, rows in index["backlinks"].items()}
        for target, sources in EDGES["expect"]["backlinks"].items():
            self.assertEqual(backlinks[target], sorted(sources),
                             f"backlinks of {target} name the same note twice")
        ghosts = {node["name"]: node["degree"] for node in index["nodes"] if not node["resolved"]}
        for ghost, count in EDGES["expect"]["unresolved"].items():
            self.assertEqual(ghosts[ghost], count, f"ghost {ghost} counted per mention")


class LimitsTest(unittest.TestCase):
    def test_every_rust_limit_has_the_same_value_in_the_harness(self):
        h = harness()
        limits = rust_limits()
        self.assertGreater(len(limits), 10, "the lib.rs pattern stopped matching")
        # Two that live in the shared crate, so a move cannot drop them unseen.
        self.assertIn("MAX_SEARCH_FILES", limits)
        self.assertIn("MAX_CONFLICT_PREVIEW", limits)
        for name, value in limits.items():
            self.assertTrue(hasattr(h, name), f"the harness has no {name}")
            self.assertEqual(getattr(h, name), value, name)

    def test_the_graph_canvas_uses_the_backend_ceilings(self):
        limits = rust_limits()
        graph = (ROOT / "src" / "graph.js").read_text(encoding="utf-8")
        nodes = int(re.search(r"const SIM_MAX_NODES = (\d+);", graph).group(1))
        edges = int(re.search(r"const SIM_MAX_EDGES = (\d+);", graph).group(1))
        self.assertEqual(nodes, limits["MAX_GRAPH_NODES"])
        self.assertEqual(edges, limits["MAX_GRAPH_EDGES"])


if __name__ == "__main__":
    unittest.main()
