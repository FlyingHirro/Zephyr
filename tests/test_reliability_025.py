"""0.2.5 Reliability: the first-five-minutes bugs, in a real browser.

One test per bug the roadmap lists under "The first five minutes" and the
reload safety net (B98): text typed behind the folder picker survives the
switch (B101), the vault reopens without picking it again (B115), keys stay
inside the dialog (B116), the editor has focus after creating or switching to
a note (B117), opening a note leaves the board behind it (B118), and the page
journals dirty drafts while you type and refuses the WebView's own menu (B98).

Shares the throwaway-vault harness of tests/test_note_switch.py. Needs
playwright plus Chromium.

Run: python tests/test_reliability_025.py   (or: python -m unittest discover -s tests)
"""
import sys
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parent))
from devserver import DevServer  # noqa: E402
from test_note_switch import BrowserHarness, playwright_module  # noqa: E402


class FolderPickerTest(BrowserHarness):
    def test_text_typed_behind_the_picker_survives_the_switch(self):
        # B101: the picker does not block the window. Text typed while it is
        # open is newer than the settle before it, so the switch settles again
        # instead of dropping the session — and the typed bytes reach the disk.
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")     # autosave off
            self.server.invoke("harness_delay", {"ms": 1200, "commands": ["open_vault"]})
            page.click("#open-folder")                 # the picker is "open" now
            page.wait_for_timeout(200)
            page.fill("#editor", "typed behind the picker")
            expect(page.locator("#modal-title")).to_have_text("Unsaved changes")
            page.locator("#modal button", has_text="Save them all").click()
            # The stats line already said "notes" for the first vault, so it is
            # no sign that the save landed: wait for the bytes themselves.
            saved = root / "Alpha.md"
            deadline = time.monotonic() + 5
            while saved.read_text(encoding="utf-8") == "alpha body\n" and time.monotonic() < deadline:
                page.wait_for_timeout(50)
            expect(page.locator("#vault-stats")).to_contain_text("notes")
            self.assertEqual(saved.read_text(encoding="utf-8"),
                             "typed behind the picker",
                             "the text typed behind the picker was lost")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class RememberedVaultTest(BrowserHarness):
    def test_the_vault_reopens_without_picking_it_again(self):
        # B115: the backend remembers the vault and the page reopens it at
        # startup — no picker, no empty screen, and the page never names the
        # vault itself (open_vault is never called).
        pw = playwright_module()
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            (root / "Alpha.md").write_text("alpha body\n", encoding="utf-8")
            with DevServer(root) as server:
                server.call("harness_last_vault", {"root": str(root)})
                with pw.sync_playwright() as driver:
                    browser = driver.chromium.launch()
                    page = browser.new_page(viewport={"width": 1400, "height": 800})
                    page.goto(server.url)
                    pw.expect(page.locator("#vault-stats")).to_contain_text("notes", timeout=8000)
                    pw.expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
                    calls = server.call("harness_calls")
                    self.assertEqual(calls.get("open_vault", 0), 0,
                                     "the page named the vault itself instead of asking the backend")
                    browser.close()

    def test_without_a_remembered_vault_the_app_waits(self):
        # The dev server answers null unless a test says otherwise: every
        # other suite depends on the empty start, and so does a first launch.
        def body(page, root, expect):
            expect(page.locator("#vault-stats")).to_have_text("No vault open")
            self.jump(page, "Alpha")       # run_page clicked #open-folder for us
            expect(page.locator("#vault-stats")).to_contain_text("notes")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class DialogFocusTest(BrowserHarness):
    def test_keys_stay_inside_the_dialog(self):
        # B116: with "Move to trash" open, typing wrote into the note behind
        # it. The dialog takes focus, keeps Tab inside itself, and hands focus
        # back on close. The dialog is opened with a dispatched click so the
        # editor keeps the focus the repro had — that is the whole bug.
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "alpha body\n")
            page.click("#editor")
            page.locator("#delete-file").dispatch_event("click")
            expect(page.locator("#modal-title")).to_have_text("Move to trash")
            inside = "document.getElementById('modal').contains(document.activeElement)"
            self.assertTrue(page.evaluate(inside), "the dialog never took focus")
            page.keyboard.type("BEHIND")
            self.expect_text(page, "alpha body\n", timeout=1.0)
            self.assertNotIn("BEHIND", page.evaluate(self.EDITOR_TEXT),
                             "keys typed in the dialog went to the note behind it")
            for _ in range(4):
                page.keyboard.press("Tab")
                self.assertTrue(page.evaluate(inside), "Tab escaped the dialog")
            page.keyboard.press("Escape")
            expect(page.locator("#modal")).to_be_hidden()
            page.keyboard.type("RESTORED")
            self.assertIn("RESTORED", page.evaluate(self.EDITOR_TEXT),
                          "focus was not handed back on close")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class FocusAfterOpenTest(BrowserHarness):
    def test_typing_after_creating_a_note_lands_in_it(self):
        # B117: Ctrl+N, a name, Enter, then type — the text used to go nowhere
        # because nothing focused the editor after the navigation.
        def body(page, root, expect):
            # The vault is open before the keystroke: Ctrl+N mid-open would
            # race createNote's "open a vault first" guard.
            expect(page.locator("#vault-stats")).to_contain_text("notes")
            page.keyboard.press("Control+n")
            expect(page.locator("#modal-title")).to_have_text("New note")
            page.fill("#modal-body input", "Typed")
            page.keyboard.press("Enter")
            expect(page.locator("#current-file")).to_have_text("Typed")
            page.keyboard.type("HELLO WORLD")
            self.assertIn("HELLO WORLD", page.evaluate(self.EDITOR_TEXT),
                          "the keystrokes after creating went nowhere")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_the_caret_lands_after_the_auto_title(self):
        # B117 follow-up (Hiro's manual test): the new note carries its name
        # as a title, but the caret sat at position 0 — typing landed before
        # the title. It belongs after the title block, so typing continues
        # the body instead of unmaking the title.
        def body(page, root, expect):
            expect(page.locator("#vault-stats")).to_contain_text("notes")
            page.keyboard.press("Control+n")
            expect(page.locator("#modal-title")).to_have_text("New note")
            page.fill("#modal-body input", "Typed")
            page.keyboard.press("Enter")
            expect(page.locator("#current-file")).to_have_text("Typed")
            page.keyboard.type("HELLO")
            text = page.evaluate(self.EDITOR_TEXT)
            self.assertTrue(text.startswith("# Typed"),
                            f"typing landed before the auto-title: {text!r}")
            self.assertIn("HELLO", text, "the keystrokes went nowhere")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_typing_after_the_quick_switcher_lands_in_the_note(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+k")
            page.keyboard.type("Beta")
            page.keyboard.press("Enter")
            expect(page.locator("#current-file")).to_have_text("Beta")
            page.keyboard.type("FROM SWITCHER")
            self.assertIn("FROM SWITCHER", page.evaluate(self.EDITOR_TEXT),
                          "the keystrokes after the switcher went nowhere")

        self.run_page({"Alpha.md": b"alpha body\n", "Beta.md": b"beta body\n"}, body)


class JournalRestoreTest(BrowserHarness):
    def test_the_kept_draft_comes_back_into_the_editor(self):
        # B98 follow-up (Hiro's test): the journal did its job — the text was
        # in .zephyr-journal/ — but nothing brought it back. Opening a note
        # with a kept draft now asks; Restore puts the draft back as unsaved
        # text, and saving it lands the bytes and clears the entry.
        def body(page, root, expect):
            # The journal commands take the same absolute path the page uses;
            # a relative one is refused as outside the vault.
            self.server.call("journal_save", {
                "path": str(root / "Alpha.md"),
                "content": "alpha body\nDRAFT TEXT\n",
                "message": "draft kept while you type",
            })
            self.jump(page, "Alpha")
            expect(page.locator("#modal-title")).to_have_text("Kept draft")
            page.locator("#modal button", has_text="Restore into the editor").click()
            self.expect_text(page, "alpha body\nDRAFT TEXT\n")
            expect(self.badge(page)).to_have_text("Unsaved…")
            # The disk still holds the old version until the person saves.
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"),
                             "alpha body\n",
                             "the restored draft hit the disk before the save")
            page.keyboard.press("Control+s")
            expect(self.badge(page)).to_contain_text("Saved")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"),
                             "alpha body\nDRAFT TEXT\n",
                             "the restored draft never reached the disk")
            self.assertEqual(self.server.call("journal_list", {}), [],
                             "the journal entry survived the save that landed its bytes")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_discarding_the_draft_leaves_the_note_as_it_is(self):
        def body(page, root, expect):
            self.server.call("journal_save", {
                "path": str(root / "Alpha.md"), "content": "draft that is not on disk\n",
                "message": "draft kept while you type",
            })
            self.jump(page, "Alpha")
            expect(page.locator("#modal-title")).to_have_text("Kept draft")
            page.locator("#modal button", has_text="Discard the draft").click()
            self.expect_text(page, "alpha body\n")
            expect(self.badge(page)).to_have_text("Opened")
            self.assertEqual(self.server.call("journal_list", {}), [],
                             "the discarded draft is still in the journal")
            self.assertFalse((root / ".zephyr-journal" / "Alpha.md.zjournal").exists(),
                             "the journal file survived the discard")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_escape_leaves_the_draft_for_another_day(self):
        def body(page, root, expect):
            self.server.call("journal_save", {
                "path": str(root / "Alpha.md"), "content": "draft that is not on disk\n",
                "message": "draft kept while you type",
            })
            self.jump(page, "Alpha")
            expect(page.locator("#modal-title")).to_have_text("Kept draft")
            page.keyboard.press("Escape")
            expect(page.locator("#modal")).to_be_hidden()
            self.expect_text(page, "alpha body\n")
            self.assertEqual(len(self.server.call("journal_list", {})), 1,
                             "an Escape threw the draft away")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class BoardHidesNoteTest(BrowserHarness):
    def test_opening_a_note_leaves_the_board(self):
        # B118: clicking a card loaded the note behind the board, which stayed
        # on screen until Esc. Opening a note must leave the board view.
        def body(page, root, expect):
            self.jump(page, "Alpha")
            # The note is open before the board comes up: toggling mid-navigation
            # would race the very switch B118 fixes.
            expect(page.locator("#current-file")).to_have_text("Alpha")
            page.keyboard.press("Control+Shift+G")
            expect(page.locator("#board-view")).to_be_visible()
            expect(page.locator(".board-card")).to_have_count(1)
            page.locator(".board-card").first.click()
            expect(page.locator("#board-view")).to_be_hidden()
            expect(page.locator("#editor")).to_be_visible()
            expect(page.locator("#current-file")).to_have_text("Alpha")

        self.run_page({"Alpha.md": b"# Alpha\n\n- [ ] pay rent\n"}, body)


class ReloadSafetyTest(BrowserHarness):
    def test_the_page_refuses_the_webviews_own_menu(self):
        # B98: right-click outside the editor opened the WebView's menu, whose
        # Reload dropped everything unsaved. The page owns right-click now.
        def body(page, root, expect):
            prevented = page.evaluate(
                "() => { const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });"
                " document.body.dispatchEvent(ev); return ev.defaultPrevented; }")
            self.assertTrue(prevented, "the default context menu was not suppressed")
            blocked = page.evaluate(
                "() => { const ev = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });"
                " document.dispatchEvent(ev); return ev.defaultPrevented; }")
            self.assertTrue(blocked, "F5 was not blocked")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)

    def test_dirty_drafts_are_journaled_while_you_type(self):
        # B98: with autosave off, a reload or a crash keeps whatever the
        # journal holds. The page journals dirty drafts on an interval, so a
        # reload costs at most one interval of typing — recoverable.
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")     # autosave off
            page.fill("#editor", "journal me")
            page.clock.run_for(11_000)                 # past the journal interval
            page.wait_for_timeout(300)
            kept = self.server.invoke("journal_read", {"path": str(root / "Alpha.md")})["result"]
            self.assertIsNotNone(kept, "the draft was never journaled")
            self.assertEqual(kept["content"], "journal me")

        self.run_page({"Alpha.md": b"alpha body\n"}, body,
                      before=lambda page: page.clock.install())


if __name__ == "__main__":
    unittest.main()
