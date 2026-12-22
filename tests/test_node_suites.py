"""Run the Node suites from the Python suite, so one command covers both languages.

The Node files are the real checks on the frontend: `documents.test.mjs` owns the save
engine, `canvas.test.mjs` owns lossless board reads and read-only protection, and
`qol.test.mjs` owns the single navigation path. This test reads their source (so a
deleted check is visible in the failure message) and runs them the way a developer
would.

The runner names the files rather than a directory: on Node 24.22.3 `node --test tests/`
matches no test files and exits 1, while `node --test <file>...` runs them. Naming them
also means a suite that is renamed or deleted fails here instead of vanishing.
"""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NODE_FILES = [
    "tests/documents.test.mjs",
    "tests/canvas.test.mjs",
    "tests/graph.test.mjs",
    "tests/markdown.test.mjs",
    "tests/qol.test.mjs",
    "tests/sidebar.test.mjs",
    "tests/dates.test.mjs",
    "tests/ipc.test.mjs",
    "tests/navigation.test.mjs",
    "tests/vendor.test.mjs",
]

# Claims that must exist in the suites, so a deleted check cannot pass silently.
REQUIRED = {
    "tests/documents.test.mjs": [
        "a conflict is a result, not an overwrite",
        "bytes typed while a write is in flight stay unsaved",
        "a vault switch drops every session, timer and believed version",
        "flush moves every document in order and stops at a conflict",
        # The reliability review's fixes, claimed in the suite that owns them.
        "a note that came off disk with CRLF goes back with CRLF",
        "a keystroke moves the edit counter, not a content hash",
        "flush waits for a write already in flight instead of retrying it",
        "an overwrite authorizes the version the user was shown",
        "a plain re-read keeps the recovery draft",
        "a canvas copy goes through the validating creator",
        # Round three: a reload that arrives after a keystroke, the badge's version,
        # autosave that resumes, and a draft thrown away that stays open.
        "an outside reload that arrives late does not overwrite newer keystrokes",
        "conflict entered through the badge carries the version it will replace",
        "a write that lands while newer keystrokes exist re-arms autosave",
        "throwing a draft away keeps the document open and savable",
        "a flush reports a rejected write instead of throwing",
    ],
    "tests/navigation.test.mjs": [
        # P2.3: leaving and opening, against the real save engine.
        "a failed save blocks a transition",
        "only the latest navigation lands",
    ],
    "tests/ipc.test.mjs": [
        # P2.3: the page's one door to the backend.
        "a conflict reaches the UI intact",
        "a string rejection (Tauri) becomes an IpcError with the backend text",
    ],
    "tests/dates.test.mjs": [
        # P1.4: local calendar days, one table of board rules.
        "UTC-08: half past eleven at night is still today, not tomorrow",
        "UTC+10: half past midnight is already today, not yesterday",
        "a daylight-saving change does not skip or repeat a day",
        "a card dropped back into its own column changes nothing",
    ],
    "tests/canvas.test.mjs": [
        "a field the editor does not draw survives the round trip",
        "an edge spelled fromNode/toNode is read",
        "nothing on a read-only board moves",
        "geometry is kept raw, not clamped",
        "document metadata survives loading",
        "deleting a node takes the standard edge with it",
    ],
    "tests/qol.test.mjs": [
        "one navigation path opens a note or a canvas and refreshes every panel",
        "renaming updates the window title",
    ],
    "tests/sidebar.test.mjs": [
        # 0.2.4: the tree's file-management rules, pinned in the source.
        "the tree asks the disk for its folders",
        "folders the disk reports exist even with no notes",
        "a folder click selects the new-note target",
        "a dirty document is saved before it moves",
        "one Escape closes the menu and nothing below",
        "the new-note dialog offers every folder",
    ],
    "tests/graph.test.mjs": [
        "a dangling edge is tolerated",
        "pan leaves the layout alone",
    ],
    "tests/markdown.test.mjs": [
        "wikilink element",
        "task checked",
    ],
}


class NodeSuiteTest(unittest.TestCase):
    def test_node_suites_carry_the_p0_checks(self):
        for name in NODE_FILES:
            source = (ROOT / name).read_text(encoding="utf-8")
            for claim in REQUIRED.get(name, ()):
                self.assertIn(claim, source, f"{name} no longer checks: {claim}")

    def test_node_suites_pass(self):
        try:
            result = subprocess.run(["node", "--test", "--test-reporter=spec", *NODE_FILES], cwd=ROOT,
                                    capture_output=True, text=True, timeout=300)
        except FileNotFoundError:
            self.fail("node is not installed; the frontend suites cannot run")
        self.assertEqual(result.returncode, 0,
                         f"node --test {' '.join(NODE_FILES)} failed:\n{result.stdout}\n{result.stderr}")
        self.assertIn("ℹ pass", result.stdout)
        self.assertIn("ℹ fail 0", result.stdout)
        # Five suites, five files: an empty run is not a pass.
        self.assertIn("ℹ tests", result.stdout)


if __name__ == "__main__":
    unittest.main()
