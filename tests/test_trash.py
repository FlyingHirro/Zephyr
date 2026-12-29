"""The trash dialog: what was deleted is listed, and goes back where it was."""
import unittest

from test_note_switch import BrowserHarness

FILES = {"Alpha.md": b"# a\n", "Work/One.md": b"one\n", "Work/Deep/Two.md": b"two\n", "Keep.md": b"k\n"}


class TrashTest(BrowserHarness):
    def trash(self, page, root, *paths):
        for path in paths:
            self.assertTrue(self.server.invoke("delete_file", {"path": str(root / path)})["ok"])

    def open_trash(self, page, expect):
        page.keyboard.press("Control+Shift+k")
        page.keyboard.type("open the trash")
        page.keyboard.press("Enter")
        expect(page.locator("#modal-title")).to_have_text("Trash")

    def test_notes_and_whole_folders_go_back(self):
        def body(page, root, expect):
            expect(page.locator(".tree-item")).to_have_count(4)
            self.trash(page, root, "Alpha.md", "Work/One.md", "Work/Deep/Two.md")
            self.open_trash(page, expect)
            expect(page.locator(".trash-list")).to_contain_text("Work/Deep/Two.md")
            page.locator(".trash-list .settings-row", has_text="Alpha.md").locator("button").click()
            expect(page.locator(".trash-said")).to_have_text("Restored Alpha.md.")
            page.locator(".trash-folder button").click()
            expect(page.locator(".trash-list")).to_have_text("The trash is empty.")
            for name, data in FILES.items():
                self.assertEqual((root / name).read_bytes(), data)
            page.click("#modal-ok")
            expect(page.locator('.tree-name:text-is("Two")')).to_be_visible()

        self.run_page(FILES, body)

    def test_a_taken_name_keeps_both_files(self):
        def body(page, root, expect):
            expect(page.locator(".tree-item")).to_have_count(4)
            self.trash(page, root, "Alpha.md")
            (root / "Alpha.md").write_bytes(b"newer\n")
            self.open_trash(page, expect)
            page.locator(".trash-list button").click()
            expect(page.locator(".trash-said")).to_contain_text("already exists at Alpha.md")
            self.assertEqual((root / "Alpha.md").read_bytes(), b"newer\n")
            self.assertEqual((root / ".trash" / "Alpha.md").read_bytes(), b"# a\n")

        self.run_page(FILES, body)


if __name__ == "__main__":
    unittest.main()
