"""The 0.2.4 file-management checks, in a real browser against the Rust dev
server: empty folders in the tree (B89), drag-to-move for notes and folders,
the one right-click menu, targeted note creation and folder creation.

Drag moves are probed with real DragEvents dispatched in the page — that runs
the handlers the platform drag would run, and every check then reads the file
on disk, so a move that only redrew the tree fails. (The native-drag question
on WebView2 is B68's story; this suite proves the wiring, not the platform.)

Run: python tests/test_file_management.py   (or: python -m unittest discover -s tests)
"""
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_note_switch import BrowserHarness  # noqa: E402


def exists(path):
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if path.exists():
            return True
        time.sleep(0.05)
    return False


class DragHelper(BrowserHarness):
    def drag(self, page, src_selector, dst_selector):
        """One HTML5 drag of `src` onto `dst`, then dragend — the event sequence
        the platform's drag loop delivers, on the real handlers."""
        # The locators resolve in Playwright (:text-is is not a DOM selector);
        # the events are dispatched on the real elements.
        src = page.locator(src_selector).element_handle()
        dst = page.locator(dst_selector).element_handle()
        page.evaluate(
            """([src, dst]) => {
                const dt = new DataTransfer();
                src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
                dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt, cancelable: true }));
                dst.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt, cancelable: true }));
                src.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
            }""",
            [src, dst],
        )


class EmptyFoldersTest(DragHelper):
    """B89: a folder with no note in it shows in the tree, nested folders
    included, and the folders Zephyr keeps for itself stay out."""

    FILES = {"Alpha.md": b"# a\n", "Projects/Gamma.md": b"# g\n"}

    def test_empty_folders_show_and_ignored_ones_do_not(self):
        def body(page, root, expect):
            expect(page.locator(".tree-dir", has_text="Projects")).to_be_visible()
            # Folders made after the page loaded appear on the next refresh —
            # reopening the vault is the app's own refresh path.
            self.server.invoke("create_folder", {"path": str(root / "Empty")})
            self.server.invoke("create_folder", {"path": str(root / "Projects" / "Deep" / "Deeper")})
            (root / ".trash").mkdir()
            page.click("#open-folder")
            expect(page.locator('.tree-dir[data-dir="Empty"]')).to_be_visible()
            expect(page.locator('.tree-dir[data-dir="Projects/Deep/Deeper"]')).to_be_visible()
            self.assertEqual(page.locator('.tree-dir[data-dir=".trash"]').count(), 0,
                             "the trash never shows in the tree")
            self.assertEqual(page.locator(".tree-dir").filter(has_text="Empty").first
                             .locator(".tree-count").text_content(), "0", "an empty folder counts zero")

        self.run_page(self.FILES, body)

    def test_a_folder_click_selects_the_target_for_new_notes(self):
        def body(page, root, expect):
            page.locator('.tree-dir[data-dir="Projects"]').click()
            expect(page.locator('.tree-dir.selected')).to_have_count(1)
            page.click("#new-note")
            expect(page.locator("#modal-title")).to_have_text("New note")
            # The popup says where the note lands, and the dropdown preselects it.
            expect(page.locator("#modal-body .ask-where")).to_contain_text("into Projects")
            self.assertEqual(page.locator("#modal-body select").input_value(), "Projects")
            page.fill("#modal-body input", "Delta")
            page.click("#modal-ok")
            self.assertTrue(exists(root / "Projects" / "Delta.md"), "the note landed in the selected folder")

        self.run_page(self.FILES, body)

    def test_the_dropdown_can_change_where_the_note_lands(self):
        def body(page, root, expect):
            page.click("#new-note")
            expect(page.locator("#modal-body .ask-where")).to_contain_text("vault root")
            page.locator("#modal-body select").select_option("Projects")
            expect(page.locator("#modal-body .ask-where")).to_contain_text("into Projects")
            page.fill("#modal-body input", "Epsilon")
            page.click("#modal-ok")
            self.assertTrue(exists(root / "Projects" / "Epsilon.md"))
            self.assertFalse((root / "Epsilon.md").exists(), "the root is no longer the target")

        self.run_page(self.FILES, body)


class DragMoveTest(DragHelper):
    """Notes and folders drag onto folders; the file on disk moves."""

    FILES = {"Alpha.md": b"# a\n", "Projects/Gamma.md": b"# g\n",
             "Work/Team/Plan.md": b"# p\n", "Old/Keep.md": b"# k\n",
             "Zeta.md": b"# z\n", "Archive/Zeta.md": b"# other z\n"}

    def test_a_note_drags_into_a_folder(self):
        def body(page, root, expect):
            self.drag(page, '.tree-item:has(.tree-name:text-is("Alpha"))',
                      '.tree-dir[data-dir="Projects"]')
            self.assertTrue(exists(root / "Projects" / "Alpha.md"), "the note moved on disk")
            self.assertFalse((root / "Alpha.md").exists())
            # The tree follows: Alpha is a row under Projects, which now counts two.
            expect(page.locator('.tree-item:has(.tree-name:text-is("Alpha"))')).to_be_visible()
            expect(page.locator('.tree-dir[data-dir="Projects"] .tree-count')).to_have_text("2")

        self.run_page(self.FILES, body)

    def test_a_folder_drags_into_a_folder(self):
        def body(page, root, expect):
            self.drag(page, '.tree-dir[data-dir="Work/Team"]', '.tree-dir[data-dir="Old"]')
            self.assertTrue(exists(root / "Old" / "Team" / "Plan.md"), "the whole folder moved")
            self.assertFalse((root / "Work" / "Team").exists())

        self.run_page(self.FILES, body)

    def test_a_drop_on_empty_tree_space_moves_to_the_root(self):
        def body(page, root, expect):
            self.drag(page, '.tree-item:has(.tree-name:text-is("Gamma"))', "#file-tree")
            self.assertTrue(exists(root / "Gamma.md"), "the note moved to the vault root")
            self.assertFalse((root / "Projects" / "Gamma.md").exists())

        self.run_page(self.FILES, body)

    def test_a_collision_moves_nothing(self):
        def body(page, root, expect):
            # Two notes are named Zeta; the row's title carries the full path,
            # so the root's one is told apart from Archive's.
            root_zeta = f'.tree-item[title^="{root}/Zeta.md"]'
            self.drag(page, root_zeta, '.tree-dir[data-dir="Archive"]')
            # Archive already holds Zeta.md: the backend refuses, nothing moves.
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and page.locator("#modal").is_hidden():
                page.wait_for_timeout(50)
            expect(page.locator("#modal")).to_be_visible()
            expect(page.locator("#modal-body")).to_contain_text("already exists")
            self.assertTrue((root / "Zeta.md").exists(), "the original stays")
            self.assertEqual((root / "Archive" / "Zeta.md").read_text(), "# other z\n")

        self.run_page(self.FILES, body)


class MoveWarnsTest(DragHelper):
    """B147: a move says what it could not fix - the notes still linking to
    the moved file by a path that no longer resolves, left as written - the
    same warning the rename gives. A bare name (no folder) follows the file
    by its stem, so the link here is written as a path, like the review's."""

    FILES = {"Projects/Gamma.md": b"# g\n", "Zeta.md": b"see [[Projects/Gamma]]\n",
             "Archive/Keep.md": b"# k\n"}

    def test_moving_a_note_warns_about_the_links_left_behind(self):
        def body(page, root, expect):
            self.drag(page, '.tree-item:has(.tree-name:text-is("Gamma"))',
                      '.tree-dir[data-dir="Archive"]')
            expect(page.locator("#stat-notice")).to_contain_text("still link", timeout=8000)
            # The link is left as written: nothing outside the moved file changed.
            self.assertEqual((root / "Zeta.md").read_text(encoding="utf-8"),
                             "see [[Projects/Gamma]]\n")
            self.assertTrue((root / "Archive" / "Gamma.md").is_file())

        self.run_page(self.FILES, body)


class TreeMenuTest(DragHelper):
    """One right-click menu for notes and folders; every action reuses the
    existing paths; one Escape closes it and nothing below."""

    FILES = {"Alpha.md": b"# a\n", "Beta.md": b"# b\n", "Gamma.md": b"# g\n",
             "Projects/Delta.md": b"# d\n"}

    def test_a_note_gets_rename_and_trash(self):
        def body(page, root, expect):
            page.locator('.tree-item:has(.tree-name:text-is("Beta"))').click(button="right")
            menu = page.locator(".tree-menu")
            expect(menu).to_be_visible()
            self.assertEqual(menu.locator(".menu-item").count(), 2, "a note: Rename and trash, nothing else")
            menu.locator(".menu-item", has_text="Rename").click()
            expect(page.locator("#modal-title")).to_have_text("Rename note")
            page.fill("#modal-body input", "Beta2")
            page.click("#modal-ok")
            self.assertTrue(exists(root / "Beta2.md"), "the note was renamed")
            self.assertFalse((root / "Beta.md").exists())

            page.locator('.tree-item:has(.tree-name:text-is("Gamma"))').click(button="right")
            page.locator(".tree-menu .menu-item", has_text="trash").click()
            page.click("#modal-ok")
            self.assertTrue(exists(root / ".trash" / "Gamma.md"), "trash, not delete")

        self.run_page(self.FILES, body)

    def test_a_folder_gets_its_own_subset(self):
        def body(page, root, expect):
            page.locator('.tree-dir[data-dir="Projects"]').click(button="right")
            menu = page.locator(".tree-menu")
            expect(menu).to_be_visible()
            labels = menu.locator(".menu-item").all_text_contents()
            self.assertEqual(len(labels), 4, f"a folder's menu: {labels}")
            # New note here targets that folder even without selecting it first.
            menu.locator(".menu-item", has_text="New note here").click()
            expect(page.locator("#modal-body .ask-where")).to_contain_text("into Projects")
            page.fill("#modal-body input", "Here")
            page.click("#modal-ok")
            self.assertTrue(exists(root / "Projects" / "Here.md"))
            # A folder can be created inside another folder.
            page.locator('.tree-dir[data-dir="Projects"]').click(button="right")
            page.locator(".tree-menu .menu-item", has_text="New folder here").click()
            page.fill("#modal-body input", "Sub")
            page.click("#modal-ok")
            self.assertTrue(exists(root / "Projects" / "Sub"))

        self.run_page(self.FILES, body)

    def test_one_escape_closes_the_menu_alone(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            zen_before = page.evaluate("document.body.classList.contains('zen')")
            page.locator('.tree-item:has(.tree-name:text-is("Alpha"))').click(button="right")
            expect(page.locator(".tree-menu")).to_be_visible()
            page.keyboard.press("Escape")
            self.assertEqual(page.locator(".tree-menu").count(), 0, "the menu is gone")
            # The press did not cascade: no zen, no view change, editor intact.
            self.assertEqual(page.evaluate("document.body.classList.contains('zen')"), zen_before)
            expect(page.locator("#editor")).to_be_visible()
            self.assertTrue((root / "Alpha.md").exists(), "the note is still there")

        self.run_page(self.FILES, body)

    def test_the_menu_sizes_to_its_content_not_the_window(self):
        # Hiro's test: right-clicking a tree row stretched the box from the
        # click point to the window's right edge. `.actions-menu` sets
        # `right: 12px` further down the sheet than the `.tree-menu` reset —
        # same specificity, later wins — so `left` (set inline at the click)
        # and `right` both applied, and the box filled the space between.
        def body(page, root, expect):
            page.locator('.tree-item:has(.tree-name:text-is("Beta"))').click(button="right")
            menu = page.locator(".tree-menu")
            expect(menu).to_be_visible()
            box = menu.bounding_box()
            viewport = page.viewport_size
            self.assertIsNotNone(box)
            self.assertLess(box["width"], 320,
                            f"the menu stretched to {box['width']}px — it sizes to its items, not the window")
            self.assertLess(box["x"] + box["width"], viewport["width"] - 100,
                            "the menu reaches for the window's right edge")

        self.run_page(self.FILES, body)

    def test_the_menu_keeps_the_keyboard_while_it_is_open(self):
        # B148: arrow keys did nothing, Tab left the menu, and Escape then no
        # longer closed it - the focus was gone. The menu walks with the
        # arrows, Tab cycles inside, and Escape closes from anywhere in it.
        def body(page, root, expect):
            page.locator('.tree-dir[data-dir="Projects"]').click(button="right")
            menu = page.locator(".tree-menu")
            expect(menu).to_be_visible()
            labels = ("New note here…", "New folder here…", "Rename…", "Move to trash")
            expect(menu.locator(".menu-item")).to_have_count(4)

            def active():
                return page.evaluate(
                    "document.activeElement ? document.activeElement.textContent : null")

            self.assertEqual(active(), labels[0], "focus does not start on the first item")
            page.keyboard.press("ArrowDown")
            self.assertEqual(active(), labels[1], "ArrowDown does not walk the menu")
            page.keyboard.press("ArrowUp")
            page.keyboard.press("ArrowUp")
            self.assertEqual(active(), labels[3], "ArrowUp does not wrap to the end")
            page.keyboard.press("Tab")
            self.assertIn(active(), labels, "Tab left the menu")
            page.keyboard.press("Escape")
            self.assertEqual(page.locator(".tree-menu").count(), 0,
                             "Escape does not close the menu after a Tab")

        self.run_page(self.FILES, body)


    def test_renaming_a_folder_saves_the_open_draft_first(self):
        """B99: a folder rename moves everything under it, and the reopen
        closes the open session. A dirty document must be saved first — its
        unsaved text must not die with the closed session. The probe turns
        autosave off, so the draft is genuinely dirty when the rename starts."""
        def body(page, root, expect):
            self.jump(page, "Delta")
            page.keyboard.press("Control+Shift+M")   # autosave off: the draft stays dirty
            page.fill("#editor", "# d\n\ntyped while dirty\n")
            page.locator('.tree-dir[data-dir="Projects"]').click(button="right")
            menu = page.locator(".tree-menu")
            expect(menu).to_be_visible()
            menu.locator(".menu-item", has_text="Rename").click()
            expect(page.locator("#modal-title")).to_have_text("Rename folder")
            page.fill("#modal-body input", "Projects2")
            page.click("#modal-ok")
            # The settle-first save lands before the rename: the text is on
            # disk under the new folder, not lost with the closed session.
            landed = root / "Projects2" / "Delta.md"
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and not landed.exists():
                time.sleep(0.05)
            self.assertTrue(landed.exists(), "the note moved with the folder")
            self.assertIn("typed while dirty", landed.read_text(),
                          "B99: the unsaved draft survived the folder rename")
            self.assertFalse((root / "Projects").exists(), "the old folder is gone")

        self.run_page(self.FILES, body)


if __name__ == "__main__":
    unittest.main()