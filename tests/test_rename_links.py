"""Renaming a note takes the links to it along, after showing what changes."""
import unittest

from test_note_switch import BrowserHarness

FILES = {"Alpha.md": b"# a\n", "Beta.md": b"see [[Alpha]] and [[Alpha#Top|a]]\r\n`[[Alpha]]`\r\n",
         "Gamma.md": b"nothing\n", "Projects/Plan.md": b"[[Alpha]]\n"}


class RenameLinksTest(BrowserHarness):
    def rename_from_tree(self, page, name, new):
        page.locator(f'.tree-item:has(.tree-name:text-is("{name}"))').click(button="right")
        page.locator(".tree-menu .menu-item", has_text="Rename").click()
        page.fill("#modal-body input", new)
        page.click("#modal-ok")

    def open_note(self, page, expect, name):
        page.locator(f'.tree-item:has(.tree-name:text-is("{name}"))').click()
        expect(page.locator("#current-file")).to_have_text(name)

    def test_the_preview_shows_the_lines_and_the_links_follow(self):
        def body(page, root, expect):
            self.open_note(page, expect, "Alpha")
            self.act(page, "rename-file")
            page.fill("#rename-input", "Delta")
            page.press("#rename-input", "Enter")
            preview = page.locator(".link-preview")
            expect(preview).to_contain_text("see [[Delta]] and [[Delta#Top|a]]")
            expect(preview).to_contain_text("Projects/Plan.md")
            expect(page.locator("#modal-ok")).to_have_text("Rename and update 3 links")
            self.assertTrue((root / "Alpha.md").exists(), "nothing happens before the answer")
            page.click("#modal-ok")
            expect(page.locator("#current-file")).to_have_text("Delta")
            expect(page.locator("#stat-notice")).to_contain_text("links updated in 2 notes")
            self.assertEqual((root / "Beta.md").read_bytes(),
                             b"see [[Delta]] and [[Delta#Top|a]]\r\n`[[Alpha]]`\r\n")
            self.assertEqual((root / "Projects" / "Plan.md").read_bytes(), b"[[Delta]]\n")

        self.run_page(FILES, body)

    def test_cancel_renames_nothing_and_leaving_the_links_only_renames(self):
        def body(page, root, expect):
            expect(page.locator(".tree-item")).to_have_count(4)
            self.rename_from_tree(page, "Alpha", "Delta")
            expect(page.locator(".link-preview")).to_be_visible()
            page.click("#modal-cancel")
            expect(page.locator("#modal")).to_be_hidden()
            self.assertTrue((root / "Alpha.md").exists())
            self.rename_from_tree(page, "Alpha", "Delta")
            page.locator("#modal-extra button", has_text="leave links").click()
            expect(page.locator("#stat-notice")).to_contain_text("2 notes still link to")
            self.assertTrue((root / "Delta.md").exists())
            self.assertEqual((root / "Beta.md").read_bytes(), FILES["Beta.md"])

        self.run_page(FILES, body)

    def test_the_open_note_keeps_its_draft_and_shows_the_new_link(self):
        def body(page, root, expect):
            self.open_note(page, expect, "Plan")
            page.fill("#editor", "just typed [[Alpha]]")
            self.rename_from_tree(page, "Alpha", "Delta")
            expect(page.locator(".link-preview")).to_contain_text("just typed [[Delta]]")
            page.click("#modal-ok")
            expect(page.locator("#editor")).to_contain_text("just typed [[Delta]]")
            self.assertIn(b"just typed [[Delta]]", (root / "Projects" / "Plan.md").read_bytes())
            # The editor holds the new version, so typing on is no conflict.
            page.fill("#editor", "typed after")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal")).to_be_hidden()
            expect(page.locator("#save-state")).to_contain_text("Saved")
            self.assertIn(b"typed after", (root / "Projects" / "Plan.md").read_bytes())

        self.run_page(FILES, body)

    def test_a_note_nobody_links_to_is_renamed_without_a_question(self):
        def body(page, root, expect):
            expect(page.locator(".tree-item")).to_have_count(4)
            self.rename_from_tree(page, "Gamma", "Omega")
            expect(page.locator('.tree-name:text-is("Omega")')).to_be_visible()
            expect(page.locator("#modal")).to_be_hidden()

        self.run_page(FILES, body)

    def test_a_name_a_link_cannot_hold_leaves_the_links_and_says_so(self):
        def body(page, root, expect):
            expect(page.locator(".tree-item")).to_have_count(4)
            self.rename_from_tree(page, "Alpha", "C# notes")
            expect(page.locator("#stat-notice")).to_contain_text("a link cannot hold #")
            self.assertTrue((root / "C# notes.md").exists())
            self.assertEqual((root / "Beta.md").read_bytes(), FILES["Beta.md"])

        self.run_page(FILES, body)


if __name__ == "__main__":
    unittest.main()
