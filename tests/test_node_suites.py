"""Run the Node suites from the Python suite, so one command covers both languages.

The Node files are the real checks on the frontend: `documents.test.mjs` owns the save
engine, `canvas.test.mjs` owns lossless board reads and read-only protection, and
`qol.test.mjs` owns the single navigation path. This test reads their source (so a
deleted check is visible in the failure message) and runs them with the same runner a
developer would use, `node --test tests/`.
"""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NODE_SUITES = ["tests/documents.test.mjs", "tests/canvas.test.mjs", "tests/qol.test.mjs"]

# Claims that must exist in the suites, so a deleted check cannot pass silently.
REQUIRED = {
    "tests/documents.test.mjs": [
        "a conflict is a result, not an overwrite",
        "bytes typed while a write is in flight stay unsaved",
        "a vault switch drops every session, timer and believed version",
        "flush moves every document in order and stops at a conflict",
    ],
    "tests/canvas.test.mjs": [
        "a field the editor does not draw survives the round trip",
        "an edge spelled fromNode/toNode is read",
        "nothing on a read-only board moves",
        "geometry is kept raw, not clamped",
    ],
    "tests/qol.test.mjs": [
        "one navigation path opens a note or a canvas and refreshes every panel",
        "renaming updates the window title",
    ],
}


class NodeSuiteTest(unittest.TestCase):
    def test_node_suites_carry_the_p0_checks(self):
        for name in NODE_SUITES:
            source = (ROOT / name).read_text(encoding="utf-8")
            for claim in REQUIRED[name]:
                self.assertIn(claim, source, f"{name} no longer checks: {claim}")

    def test_node_suites_pass(self):
        try:
            result = subprocess.run(["node", "--test", "tests/"], cwd=ROOT,
                                    capture_output=True, text=True, timeout=300)
        except FileNotFoundError:
            self.fail("node is not installed; the frontend suites cannot run")
        self.assertEqual(result.returncode, 0,
                         f"node --test tests/ failed:\n{result.stdout}\n{result.stderr}")
        self.assertIn("ℹ pass", result.stdout)
        self.assertIn("ℹ fail 0", result.stdout)


if __name__ == "__main__":
    unittest.main()
