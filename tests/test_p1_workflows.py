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


class ExternalChangeTest(BrowserHarness):
    """P1.2: outside renames, swaps and late answers converge on the real file set
    without a restart. The harness has no watcher, so this is the fallback poll
    finding them; Rust's watcher only makes it sooner."""

    def tree(self, page):
        return sorted(t.strip() for t in page.locator(".tree-name").all_inner_texts())

    def test_a_rename_that_keeps_the_mtime_reaches_the_tree(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            (root / "Alpha.md").rename(root / "Renamed.md")     # same mtime, same count
            page.clock.run_for(16000)
            expect(page.locator(".tree-name", has_text="Renamed")).to_have_count(1)
            self.assertEqual(self.tree(page), ["Beta", "Renamed"])

        self.run_page({"Alpha.md": b"a\n", "Beta.md": b"b\n"}, body,
                      before=lambda page: page.clock.install())

    def test_a_delete_plus_a_create_reaches_the_tree(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            (root / "Alpha.md").unlink()
            (root / "Gamma.md").write_bytes(b"g\n")
            page.clock.run_for(16000)
            expect(page.locator(".tree-name", has_text="Gamma")).to_have_count(1)
            self.assertEqual(self.tree(page), ["Beta", "Gamma"])

        self.run_page({"Alpha.md": b"a\n", "Beta.md": b"b\n"}, body,
                      before=lambda page: page.clock.install())

    def test_a_change_seen_while_a_dialog_is_open_lands_when_it_closes(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            page.click("#new-note")                       # a dialog is open
            expect(page.locator("#modal")).to_be_visible()
            (root / "Alpha.md").rename(root / "Renamed.md")
            page.clock.run_for(16000)                     # the poll fires under the dialog
            self.assertEqual(self.tree(page), ["Alpha"], "the tree changed under an open dialog")
            page.click("#modal-cancel")
            page.clock.run_for(1000)
            expect(page.locator(".tree-name", has_text="Renamed")).to_have_count(1)

        self.run_page({"Alpha.md": b"a\n"}, body, before=lambda page: page.clock.install())

    def test_a_late_answer_from_the_old_vault_never_fills_the_new_one(self):
        import tempfile

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            other = Path(tempfile.mkdtemp(prefix="zephyr-b-")).resolve()
            (other / "OnlyInB.md").write_bytes(b"b\n")
            # Vault A's next index answer is slow. A save asks for it (the index is
            # refreshed after every save), then the user switches to vault B before
            # it arrives.
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("a\n")
            page.evaluate("(a) => window.__TAURI__.core.invoke('harness_delay', a)",
                          {"ms": 1500, "commands": ["vault_index", "list_canvas"], "roots": [str(root)]})
            page.fill("#editor", "a, edited\n")
            page.clock.run_for(1000)             # the autosave lands
            expect(self.badge(page)).to_contain_text("Saved")
            page.clock.run_for(1000)             # the index refresh for vault A is asked for
            self.server.VAULT = other
            page.click("#open-folder")
            expect(page.locator(".tree-name", has_text="OnlyInB")).to_have_count(1)
            page.wait_for_timeout(2500)          # A's late answer has arrived by now
            self.assertEqual(self.tree(page), ["OnlyInB"])
            expect(page.locator("#modal")).to_be_hidden()

        self.run_page({"Alpha.md": b"a\n"}, body, before=lambda page: page.clock.install())


if __name__ == "__main__":
    unittest.main()
