"""Moving and renaming take the links along, after showing what changes."""
import unittest

from test_note_switch import BrowserHarness

FILES = {"Alpha.md": b"# a\n", "Beta.md": b"see [[Alpha]] and [[Alpha#Top|a]]\r\n`[[Alpha]]`\r\n",
         "Gamma.md": b"nothing\n", "Projects/Plan.md": b"[[Alpha]]\n"}


class TreeHarness(BrowserHarness):
    def rename_from_tree(self, page, name, new):
        page.locator(f'.tree-item:has(.tree-name:text-is("{name}"))').click(button="right")
        page.locator(".tree-menu .menu-item", has_text="Rename").click()
        page.fill("#modal-body input", new)
        page.click("#modal-ok")

    def open_note(self, page, expect, name):
        page.locator(f'.tree-item:has(.tree-name:text-is("{name}"))').click()
        expect(page.locator("#current-file")).to_have_text(name)


class RenameLinksTest(TreeHarness):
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


PNG = (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
       b"\x00\x00\x00\rIDATx\xdacd\xf8\xcfP\x0f\x00\x03\x86\x01\x80Z4}k\x00\x00\x00\x00IEND\xaeB`\x82")
MOVES = {"Work/Beta.md": b"![pic](.attachments/a.png)\n", "Work/.attachments/a.png": PNG,
         "Old stuff/Keep.md": b"k\n", "Home.md": b"[[Work/Beta]] and [[Beta]]\n"}


class MoveLinksTest(TreeHarness):
    """B147: a moved note keeps its images, and the links by path reach it."""

    def drag(self, page, src, dst):
        page.evaluate("""([src, dst]) => {
            const dt = new DataTransfer(), at = (s) => document.querySelector(s);
            const send = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
            send(at(src), 'dragstart'); send(at(dst), 'dragover'); send(at(dst), 'drop'); send(at(src), 'dragend');
        }""", [src, dst])

    def test_a_moved_note_keeps_its_images_and_its_links(self):
        def body(page, root, expect):
            self.open_note(page, expect, "Beta")
            page.keyboard.press("Control+p")
            self.drag(page, '.tree-item.active', '.tree-dir[data-dir="Old stuff"]')
            expect(page.locator(".link-preview")).to_contain_text("[[Old stuff/Beta]] and [[Beta]]")
            expect(page.locator("#modal-ok")).to_have_text("Move and update 2 links")
            self.assertTrue((root / "Work" / "Beta.md").exists(), "nothing happens before the answer")
            page.click("#modal-ok")
            expect(page.locator("#stat-notice")).to_contain_text("links updated in 2 notes")
            self.assertEqual((root / "Old stuff" / "Beta.md").read_bytes(), b"![pic](../Work/.attachments/a.png)\n")
            self.assertEqual((root / "Home.md").read_bytes(), b"[[Old stuff/Beta]] and [[Beta]]\n")
            page.wait_for_function("() => { const i = document.querySelector('#preview img');"
                                   " return i && i.complete && i.naturalWidth === 1; }")

        self.run_page(MOVES, body)

    def test_a_renamed_folder_takes_the_links_and_the_open_draft_along(self):
        def body(page, root, expect):
            self.open_note(page, expect, "Home")
            page.fill("#editor", "draft [[Work/Beta]] ![p](Work/.attachments/a.png)")
            page.locator('.tree-dir[data-dir="Work"]').click(button="right")
            page.locator(".tree-menu .menu-item", has_text="Rename").click()
            page.fill("#modal-body input", "My job")
            page.click("#modal-ok")
            expect(page.locator("#modal-ok")).to_have_text("Rename and update 2 links")
            page.click("#modal-ok")
            expect(page.locator("#editor")).to_contain_text("draft [[My job/Beta]] ![p](My%20job/.attachments/a.png)")
            # %20 in an image's path is a space.
            page.keyboard.press("Control+p")
            page.wait_for_function("() => { const i = document.querySelector('#preview img');"
                                   " return i && i.complete && i.naturalWidth === 1; }")
            self.assertTrue((root / "My job" / "Beta.md").exists())

        self.run_page(MOVES, body)

    def test_a_move_that_breaks_nothing_asks_nothing(self):
        def body(page, root, expect):
            self.open_note(page, expect, "Home")
            self.drag(page, ".tree-item.active", '.tree-dir[data-dir="Old stuff"]')
            expect(page.locator("#stat-notice")).to_contain_text("moved to Old stuff")
            expect(page.locator("#modal")).to_be_hidden()

        self.run_page(MOVES, body)


if __name__ == "__main__":
    unittest.main()
