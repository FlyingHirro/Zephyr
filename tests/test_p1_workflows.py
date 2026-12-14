"""The P1 workflow checks, in a real browser against the dev IPC harness.

Each class is one "Done when" line of ZEPHYR_RELIABILITY_REVAMP.md, P1. Shares the
throwaway-vault harness of tests/test_note_switch.py. Needs playwright plus Chromium.

Run: python tests/test_p1_workflows.py   (or: python -m unittest discover -s tests)
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_note_switch import BrowserHarness  # noqa: E402


class LinkResolutionTest(BrowserHarness):
    """P1.1: every spelling of a link finds the existing note; the root note wins
    a bare name; an ambiguous name asks instead of guessing."""

    FILES = {
        "Hub.md": (b"[[Projects/Gamma]] [[Projects/Gamma.md]] [[Projects/Gamma#Plan|Work]] "
                   b"[[Gamma]] [[Plan]]\n"),
        "Gamma.md": b"root gamma\n",
        "Projects/Gamma.md": b"project gamma\n\n## Plan\n\nsteps\n",
        "Projects/Plan.md": b"project plan\n",
        "Archive/Plan.md": b"archived plan\n",
    }

    def open_hub_preview(self, page, expect):
        self.jump(page, "Hub")
        expect(self.editor(page)).to_have_value(self.FILES["Hub.md"].decode())
        page.click("#toggle-preview")
        expect(page.locator("#preview .wikilink")).to_have_count(5)

    def test_every_spelling_opens_the_existing_note(self):
        def body(page, root, expect):
            for i, wanted in [(0, "project gamma"), (1, "project gamma"), (2, "project gamma"),
                              (3, "root gamma")]:
                self.open_hub_preview(page, expect)
                page.locator("#preview .wikilink").nth(i).click()
                expect(page.locator("#preview")).to_contain_text(wanted)
                # Nothing was created: the link found the note that was already there.
                self.assertFalse((root / "Projects" / "Gamma.md.md").exists())
                self.assertEqual(sorted(p.name for p in root.rglob("*.md")),
                                 ["Gamma.md", "Gamma.md", "Hub.md", "Plan.md", "Plan.md"])
                page.click("#toggle-preview")   # back to the editor for the next round

        self.run_page(self.FILES, body)

    def test_an_ambiguous_name_offers_a_picker(self):
        def body(page, root, expect):
            self.open_hub_preview(page, expect)
            page.locator("#preview .wikilink").nth(4).click()
            expect(page.locator("#modal-title")).to_have_text("Which note?")
            page.locator("#modal-extra button", has_text="Projects/Plan.md").click()
            expect(page.locator("#preview")).to_contain_text("project plan")

        self.run_page(self.FILES, body)


class RenameTest(BrowserHarness):
    """P1.1: renaming to "Release 1.2" makes "Release 1.2.md", which stays in the
    tree, reopens, and leaves nothing at the old path."""

    def test_a_dotted_title_stays_a_note(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("alpha body\n")
            page.click("#rename-file")
            page.fill("#rename-input", "Release 1.2")
            page.press("#rename-input", "Enter")
            expect(page.locator("#current-file")).to_have_text("Release 1.2")
            expect(page.locator(".tree-name", has_text="Release 1.2")).to_have_count(1)
            self.assertTrue((root / "Release 1.2.md").is_file())
            self.assertFalse((root / "Alpha.md").exists())
            self.assertFalse((root / "Release 1.2").exists())
            # Reopening from the tree reads the same bytes back.
            self.jump(page, "Beta")
            self.jump(page, "Release 1.2")
            expect(self.editor(page)).to_have_value("alpha body\n")

        self.run_page({"Alpha.md": b"alpha body\n", "Beta.md": b"[[Alpha]]\n"}, body)

    def test_a_note_cannot_be_renamed_into_a_canvas(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.click("#rename-file")
            page.fill("#rename-input", "Board.canvas")
            page.press("#rename-input", "Enter")
            expect(page.locator("#modal-body")).to_contain_text("cannot become a canvas")
            self.assertTrue((root / "Alpha.md").is_file())
            self.assertFalse((root / "Board.canvas").exists())

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


if __name__ == "__main__":
    unittest.main()
