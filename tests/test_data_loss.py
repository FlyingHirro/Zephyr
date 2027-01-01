"""The paths that can lose notes — items 1 and 2 of the review's test idea —
in a real browser against the Rust dev server.

1. Closing with unsaved text, by shortcut and by the window's close request,
   with autosave on and off: what lands on disk afterwards, and whether the
   close was authorized.
2. Every button of the "Outside change" and "File is gone" dialogs, followed
   by more typing and another save.

The 0.2.4 suite stayed green through 26 breakages in src/app because nothing
probed these paths; these do. Needs playwright plus Chromium.

Run: python tests/test_data_loss.py   (or: python -m unittest discover -s tests)
"""
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_note_switch import BrowserHarness  # noqa: E402


class CloseStateMixin:
    """The close authorization lands over IPC a moment after the dialog closes;
    poll for it instead of racing it."""

    def wait_close_state(self, page, wanted):
        deadline = time.monotonic() + 5
        name = self.server.state()["close_state"]
        while name != wanted and time.monotonic() < deadline:
            page.wait_for_timeout(50)
            name = self.server.state()["close_state"]
        return name


class CloseWithUnsavedTextTest(BrowserHarness, CloseStateMixin):
    def test_the_shortcut_saves_everything_when_asked(self):
        # Autosave off: Ctrl+Shift+X asks, "Save them all" writes the draft,
        # and only then is the close authorized.
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")     # autosave off
            page.fill("#editor", "unsaved words")
            page.keyboard.press("Control+Shift+X")
            expect(page.locator("#modal-title")).to_have_text("Unsaved changes")
            page.locator("#modal button", has_text="Save them all").click()
            expect(page.locator("#modal")).to_be_hidden()
            # The close is authorized only after every write has landed, so wait
            # for that before reading the disk: on a loaded runner the write can
            # still be in flight when the dialog closes (CI caught this race).
            self.assertEqual(self.wait_close_state(page, "authorized"), "authorized")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"), "unsaved words",
                             "the close went through without the draft on disk")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_the_dialog_names_the_files_it_means(self):
        # Hiro's request: the dialog said only "1 document still have unsaved
        # changes". It now names them — vault-relative, extension and all — so
        # the person knows exactly what is about to be saved or thrown away.
        def body(page, root, expect):
            self.jump(page, "Gamma")
            page.keyboard.press("Control+Shift+M")     # autosave off
            page.fill("#editor", "unsaved words")
            page.keyboard.press("Control+Shift+X")
            expect(page.locator("#modal-title")).to_have_text("Unsaved changes")
            expect(page.locator("#modal-body")).to_contain_text("Projects/Gamma.md")
            page.locator("#modal button", has_text="Save them all").click()
            expect(page.locator("#modal")).to_be_hidden()
            # Wait for the authorized close — it comes only after the write has
            # landed — before reading the disk; a loaded runner can still have
            # the write in flight when the dialog closes.
            self.assertEqual(self.wait_close_state(page, "authorized"), "authorized")
            self.assertEqual((root / "Projects" / "Gamma.md").read_text(encoding="utf-8"),
                             "unsaved words")

        self.run_page({"Alpha.md": b"alpha body\n", "Projects/Gamma.md": b"gamma body\n"}, body)

    def test_the_shortcut_honours_throwing_it_away(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")
            page.fill("#editor", "draft to lose")
            page.keyboard.press("Control+Shift+X")
            expect(page.locator("#modal-title")).to_have_text("Unsaved changes")
            page.locator("#modal button", has_text="Throw them away").click()
            expect(page.locator("#modal")).to_be_hidden()
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"), "alpha body\n",
                             "throwing it away still wrote the draft")
            self.assertEqual(self.wait_close_state(page, "authorized"), "authorized")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_the_window_close_request_gets_the_same_protection(self):
        # The window's X emits close-requested, exactly like the app's guard.
        # With autosave on the draft has landed by itself; the close needs no
        # question.
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.fill("#editor", "autosaved words")
            page.wait_for_timeout(1500)                # the autosave timer
            page.evaluate("window.__TAURI__.event.emit('close-requested')")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"), "autosaved words",
                             "autosave never landed before the close")
            self.assertEqual(self.wait_close_state(page, "authorized"), "authorized")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class CloseWithAHungSaveTest(BrowserHarness, CloseStateMixin):
    """B149: a save that never lands used to hold the close forever with no
    word. The flush now answers after its limit, the draft goes to the
    journal - what is known - and the close is offered anyway."""

    def test_a_hung_save_still_offers_the_close(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")     # autosave off: the draft stays dirty
            page.fill("#editor", "words that will not land")
            # A save that takes a minute: the flush's limit passes while the
            # write is still in flight, and the write never lets go.
            page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                          {"cmd": "harness_delay",
                           "args": {"ms": 60000, "commands": ["write_file"]}})
            page.evaluate("window.__TAURI__.event.emit('close-requested')")
            # Autosave is off, so the first question is the standing one; the
            # flush behind "Save them all" is where a hung write holds the close.
            expect(page.locator("#modal-title")).to_have_text("Unsaved changes")
            page.locator("#modal button", has_text="Save them all").click()
            expect(page.locator("#modal-title")).to_have_text("Closing Zephyr", timeout=25000)
            text = page.locator("#modal-body").inner_text()
            self.assertIn("journal", text.lower(),
                          f"the offer does not mention the journal: {text}")
            page.locator("#modal button", has_text="Close anyway").click()
            expect(page.locator("#modal")).to_be_hidden()
            self.assertEqual(self.wait_close_state(page, "authorized"), "authorized")
            entries = page.evaluate("window.__TAURI__.core.invoke('journal_list')")
            self.assertTrue(entries, "the draft never reached the journal")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class OutsideChangeTest(BrowserHarness):
    def test_compare_copy_reload_then_typing_and_saving(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")     # autosave off
            page.fill("#editor", "my draft")
            (root / "Alpha.md").write_text("the outside version\n", encoding="utf-8")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            # Compare shows the three versions; Back returns to the dialog.
            page.locator("#modal button", has_text="Compare").click()
            expect(page.locator("#modal-title")).to_have_text("Three versions of this file")
            page.locator("#modal button", has_text="Back").click()
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            # Save a copy writes the draft beside the file, never over it.
            page.locator("#modal button", has_text="Save a copy").click()
            expect(page.locator("#stat-notice")).to_contain_text("Copy written")
            self.assertTrue((root / "Alpha-conflict.md").is_file(),
                            "the recovery copy never landed")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"),
                             "the outside version\n", "the copy replaced the file")
            # Reload the disk version adopts it; the draft is gone on purpose.
            page.locator("#modal button", has_text="Reload the disk version").click()
            expect(page.locator("#modal")).to_be_hidden()
            self.expect_text(page, "the outside version\n")
            # ... and typing after that saves against the version believed now.
            page.fill("#editor", "the outside version\nmore typing")
            page.keyboard.press("Control+s")
            expect(page.locator("#stat-notice")).to_have_text("Saved")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"),
                             "the outside version\nmore typing")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_overwrite_is_a_deliberate_choice_that_lands(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")
            page.fill("#editor", "my draft wins")
            (root / "Alpha.md").write_text("the outside version\n", encoding="utf-8")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            page.locator("#modal button", has_text="Overwrite the disk").click()
            expect(page.locator("#modal")).to_be_hidden()
            # The notice comes only after the overwrite has landed; reading the
            # disk before that races the write on a loaded runner (CI caught it).
            expect(page.locator("#stat-notice")).to_have_text("Overwritten deliberately")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"), "my draft wins",
                             "the deliberate overwrite did not land")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class FileIsGoneTest(BrowserHarness):
    def test_write_it_back_recreates_the_note_and_typing_continues(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")
            page.fill("#editor", "draft that must survive")
            (root / "Alpha.md").unlink()
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("File is gone")
            page.locator("#modal button", has_text="Write it back").click()
            expect(page.locator("#stat-notice")).to_have_text("Written back")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"),
                             "draft that must survive")
            page.fill("#editor", "draft that must survive\nand more")
            page.keyboard.press("Control+s")
            expect(page.locator("#stat-notice")).to_have_text("Saved")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"),
                             "draft that must survive\nand more")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_closing_the_document_says_goodbye_cleanly(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")
            page.fill("#editor", "draft with no file")
            (root / "Alpha.md").unlink()
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("File is gone")
            page.locator("#modal button", has_text="Close this document").click()
            expect(page.locator("#modal")).to_be_hidden()
            expect(page.locator("#current-file")).to_have_text("—")
            self.assertFalse((root / "Alpha.md").exists(),
                             "closing recreated the file behind the user's back")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_cancelling_keeps_the_draft_and_the_dialog_comes_back(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")
            page.fill("#editor", "draft on a vanished file")
            (root / "Alpha.md").unlink()
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("File is gone")
            page.keyboard.press("Escape")
            expect(page.locator("#modal")).to_be_hidden()
            expect(self.badge(page)).to_have_text("gone from disk — resolve")
            self.expect_text(page, "draft on a vanished file")
            # Typing more and saving again meets the same dialog, not a write.
            page.fill("#editor", "draft on a vanished file, longer")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("File is gone")
            self.assertFalse((root / "Alpha.md").exists(),
                             "a vanished file was recreated without being asked")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


if __name__ == "__main__":
    unittest.main()
