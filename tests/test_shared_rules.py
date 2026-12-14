"""The rules the Python harness must share with lib.rs, checked against the same
files lib.rs checks itself against.

tests/fixtures/text-rules.json  revisions, line endings, task lines, line splicing
tests/fixtures/link-resolution.json  (run in test_harness_ipc.py)
lib.rs MAX_* limits               every one has the same value in the harness, and
                                  the page's copies (graph.js) agree as well

lib.rs is the reference: a difference here is a bug in the mirror.

Run: python -m unittest tests.test_shared_rules
"""
import importlib.util
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = json.loads((ROOT / "tests" / "fixtures" / "text-rules.json").read_text(encoding="utf-8"))


def harness():
    spec = importlib.util.spec_from_file_location("zephyr_rules_harness", ROOT / "dev" / "ipc-harness" / "server.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


RUST_SOURCES = [ROOT / "src-tauri" / "src" / "lib.rs",
                *sorted((ROOT / "src-tauri" / "crates" / "vault" / "src").glob("*.rs"))]


def rust_limits():
    """Every `const MAX_…: usize = …;` in the app and the shared vault crate, evaluated."""
    source = "\n".join(p.read_text(encoding="utf-8") for p in RUST_SOURCES)
    out = {}
    for name, expr in re.findall(r"^(?:pub )?const (MAX_\w+): \w+ = ([^;]+);", source, flags=re.M):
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
