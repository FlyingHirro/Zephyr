"""The 2026-12-17 UI review's static half: every fix leaves a mark in the
source, and a mark that disappears means the fix was reverted.

The browser probes in test_ui_review.py drive the real page; these checks
pin the source itself so a quiet `git revert` cannot take a fix back
without failing here too. One marker per fix, chosen because it is the
fix and not something that happens to sit next to it.
"""
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "src"
TESTS = Path(__file__).resolve().parent


class ReviewFixesTest(unittest.TestCase):
    """Each changed file carries the marker of its review fix."""

    MARKERS = {
        # app layer
        "app/command-palette.js": "if (templateMenu.classList.contains('hidden')) S.templateSel = 0;",
        "app/editing.js": "notice('Find works on a note — leave the view first.')",
        "app/editor.js": "document.title = 'Zephyr';",
        "app/events.js": "const inField = (ev) =>",
        "app/modals.js": "modalOk.click();",
        "app/preview.js": "button('toggle-find').disabled",
        "app/settings.js": "['open', 'unfinished tasks']",
        "app/sidebar.js": "document.title = 'Zephyr';",
        "app/tabs.js": "hadMoreFocus",
        # views
        "views/database.js": "const keep = tableView.scrollTop;",
        "views/kanban.js": "colScroll",
        # the two view engines
        "canvas.js": "setPointerCapture",
        "graph.js": "nbrEdges === edges",
        # page and styles
        "index.html": 'role="dialog"',
        "style.css": ".link-item .sub",
    }

    def test_every_fix_is_still_in_the_source(self):
        for rel, marker in self.MARKERS.items():
            text = (SRC / rel).read_text(encoding="utf-8")
            self.assertIn(marker, text,
                          f"{rel}: the review fix is gone — {marker!r} is not in the file")

    def test_the_escape_guards_return_and_stop(self):
        text = (SRC / "app/events.js").read_text(encoding="utf-8")
        # One Escape, one action: the overlay closes return instead of falling through.
        self.assertIn("if (!switcher.classList.contains('hidden')) { switcher.classList.add('hidden'); return; }", text)
        self.assertIn("if (!templateMenu.classList.contains('hidden')) { templateMenu.classList.add('hidden'); return; }", text)
        # The field handlers stop the press from reaching the document.
        self.assertGreaterEqual(text.count("ev.stopPropagation()"), 4)

    def test_the_graph_hotkeys_respect_the_field(self):
        text = (SRC / "app/events.js").read_text(encoding="utf-8")
        # Bare letters must not fire while typing (B70): the graph-letter
        # branch keeps the field guard. Alt+1..4 must NOT carry one - B122:
        # they were dead while the editor had focus, and Alt+digits type
        # nothing, so the guard only broke them. The probe in
        # test_p1_workflows presses Alt+2 from inside the editor.
        self.assertRegex(text, r"state\.view === 'graph' && !inField\(ev\)")
        self.assertNotRegex(text, r"if \(ev\.altKey && [^\n]*inField")

    def test_the_canvas_undo_keeps_the_last_removal(self):
        text = (SRC / "canvas.js").read_text(encoding="utf-8")
        self.assertIn("lastDeleted", text)
        self.assertIn("restoreLastDeleted", text)

    def test_the_browser_probes_are_still_named(self):
        # The two node suites carry the review's probes by name.
        canvas = (TESTS / "canvas.test.mjs").read_text(encoding="utf-8")
        graph = (TESTS / "graph.test.mjs").read_text(encoding="utf-8")
        self.assertIn("a drag keeps going when the pointer leaves the pane", canvas)
        self.assertIn("the selected label follows its node across a rebuild", graph)

    def test_the_dialog_semantics_are_in_the_page(self):
        text = (SRC / "index.html").read_text(encoding="utf-8")
        for overlay in ("quick-switcher", "template-menu", "modal", "settings", "palette"):
            self.assertIn(f'id="{overlay}"', text, f"{overlay} is gone from the page")
        self.assertGreaterEqual(text.count('role="dialog"'), 5)


if __name__ == "__main__":
    unittest.main()