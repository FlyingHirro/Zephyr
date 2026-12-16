"""Round-three regressions from the P0 review, in a real browser against the Rust dev server.

The reviewer reproduced these with artificial delays and filesystem failures, and every
one of them was a silent data-loss window: an outside reload arriving after a keystroke,
a rename that moved an older version, the disk badge overwriting with no revision,
autosave that quietly stopped, a failed navigation that left an editor with no document
behind it, a failed save that locked the editor forever, and a trash move that called a
function the refactor had removed. The dev server runs lib.rs's own commands and can delay or
fail named ones, so these checks drive the real frontend under its real CSP.

Run: python tests/test_p0_round3.py   (or: python -m unittest discover -s tests)
"""
import re
import unittest

try:
    from test_note_switch import BrowserHarness
except ImportError:  # discovered from the repo root
    from tests.test_note_switch import BrowserHarness


class LateReloadTest(BrowserHarness):
    """An outside version that arrives late must not replace bytes typed while it was
    still on its way."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_a_reload_arriving_after_a_keystroke_keeps_the_keystroke(self):
        seen = {}

        def body(page, root, expect):
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.keyboard.press("Control+Shift+m")   # manual save: nothing writes on its own
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("local A")
            # The file changes outside Zephyr, and the probe plus the re-read arrive late.
            (root / "Alpha.md").write_bytes(b"outside B")
            self.invoke(page, "harness_delay", {"ms": 800, "commands": ["file_state", "read_file"]})
            page.evaluate("() => window.__TAURI__.event.emit('vault-changed', null)")
            page.wait_for_timeout(250)          # the watcher fired; the probe is in flight
            page.fill("#editor", "local A plus my typing")
            expect(self.badge(page)).to_have_text("Unsaved…")
            page.wait_for_timeout(1600)         # the outside version finally lands
            expect(self.editor(page)).to_have_value("local A plus my typing")
            expect(self.badge(page)).to_have_text("changed outside — resolve")
            seen["disk"] = (root / "Alpha.md").read_bytes()
            seen["errors"] = errors
            self.invoke(page, "harness_delay", {"ms": 0})

        requests = self.run_page({"Alpha.md": b"local A"}, body, watch=("write_file",))
        self.assertEqual(seen["disk"], b"outside B", "the app wrote over the outside edit")
        self.assertEqual([cmd for cmd, _ in requests], [],
                         f"nothing should have been written: {requests}")
        self.assertEqual(seen["errors"], [])


class RenameTransactionTest(BrowserHarness):
    """A rename is a transaction: the buffer is frozen while the save lands, and the
    version that moves is the version the editor holds."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_a_rename_waits_for_the_version_the_editor_holds(self):
        seen = {}

        def body(page, root, expect):
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.keyboard.press("Control+Shift+m")   # the save has to come from the rename itself
            self.jump(page, "Alpha")
            page.fill("#editor", "draft before the rename")
            self.invoke(page, "harness_delay", {"ms": 800, "commands": ["write_file", "rename_note"]})
            self.act(page, "rename-file")
            page.fill("#rename-input", "Gamma")
            page.keyboard.press("Enter")
            page.wait_for_timeout(300)
            # Editing is frozen for the whole transaction, so no newer bytes can arrive.
            expect(self.editor(page)).not_to_be_editable()
            page.wait_for_timeout(2000)
            expect(self.editor(page)).to_be_editable()
            expect(self.editor(page)).to_have_value("draft before the rename")
            seen["renamed"] = (root / "Gamma.md").read_bytes() if (root / "Gamma.md").exists() else None
            seen["old"] = (root / "Alpha.md").exists()
            seen["errors"] = errors
            self.invoke(page, "harness_delay", {"ms": 0})

        self.run_page({"Alpha.md": b"old A"}, body)
        self.assertEqual(seen["renamed"], b"draft before the rename",
                         "the renamed file is not the version the editor held")
        self.assertFalse(seen["old"], "the old name survived the rename")
        self.assertEqual(seen["errors"], [])


class BadgeConflictTest(BrowserHarness):
    """Clicking “changed on disk” enters the same conflict resolution a failed save
    does, so an overwrite carries the revision the user was shown."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_the_badge_overwrite_replaces_only_the_version_it_showed(self):
        seen = {}

        def body(page, root, expect):
            page.keyboard.press("Control+Shift+m")   # manual save, so the badge is the only door
            self.jump(page, "Alpha")
            page.fill("#editor", "my draft")
            (root / "Alpha.md").write_bytes(b"outside B")
            page.evaluate("() => window.__TAURI__.event.emit('vault-changed', null)")
            page.wait_for_timeout(500)
            expect(self.badge(page)).to_have_text("changed outside — resolve")
            expect(page.locator("#stat-disk")).to_be_visible()
            page.click("#stat-disk")
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            # Another outside edit lands while the dialog is open.
            (root / "Alpha.md").write_bytes(b"outside C")
            page.locator("#modal-extra button", has_text="Overwrite the disk").click()
            page.wait_for_timeout(400)
            seen["after_first"] = (root / "Alpha.md").read_bytes()
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            # Now the dialog is about version C, so this one may replace it.
            page.locator("#modal-extra button", has_text="Overwrite the disk").click()
            page.wait_for_timeout(400)
            seen["after_second"] = (root / "Alpha.md").read_bytes()
            expect(self.editor(page)).to_have_value("my draft")

        requests = self.run_page({"Alpha.md": b"A"}, body, watch=("write_file",))
        self.assertEqual(seen["after_first"], b"outside C",
                         "an unseen outside version was overwritten through the badge")
        self.assertEqual(seen["after_second"], b"my draft")
        sent = [r[1].get("expectedRevision") for r in requests if r[0] == "write_file"]
        self.assertTrue(sent and all(revision for revision in sent),
                        f"an overwrite sent no revision: {sent}")


class AutosaveResumeTest(BrowserHarness):
    """A write that lands while newer keystrokes exist must re-arm autosave, or the
    draft sits in memory with no timer behind it."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_autosave_resumes_after_a_write_that_landed_late(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.invoke(page, "harness_delay", {"ms": 700, "commands": ["write_file"]})
            page.fill("#editor", "abc")
            page.wait_for_timeout(780)          # the timer fired; the write is in flight
            page.fill("#editor", "abcdef")      # typed while that write is still running
            page.wait_for_timeout(3200)         # long enough for the rescheduled save
            seen["disk"] = (root / "Alpha.md").read_bytes()
            expect(self.editor(page)).to_have_value("abcdef")
            expect(self.badge(page)).to_have_text(re.compile("^Saved"))
            self.invoke(page, "harness_delay", {"ms": 0})

        self.run_page({"Alpha.md": b"abc"}, body)
        self.assertEqual(seen["disk"], b"abcdef", "autosave stopped with the newer draft in memory")


class FailedNavigationTest(BrowserHarness):
    """A navigation that cannot open the destination must leave the document it was
    leaving open and savable, not an editable editor with no session behind it."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_a_failed_open_leaves_a_savable_editor(self):
        seen = {}

        def body(page, root, expect):
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.keyboard.press("Control+Shift+m")   # manual save
            self.jump(page, "Alpha")
            page.fill("#editor", "typed A")
            self.invoke(page, "harness_fail", {"commands": ["read_file"], "times": 1})
            self.jump(page, "Beta")
            page.wait_for_selector("#modal-title")
            expect(page.locator("#modal-title")).to_have_text("Unsaved changes")
            page.locator("#modal-extra button", has_text="Throw it away").click()
            # Beta never opened, and the failure is shown as a dialog over the note that
            # is still in front of the editor.
            page.wait_for_selector("#modal-title")
            expect(page.locator("#modal-title")).to_have_text("Zephyr")
            page.click("#modal-cancel")
            page.wait_for_timeout(400)
            expect(self.editor(page)).to_have_value("old A")
            expect(self.editor(page)).to_be_editable()
            expect(self.badge(page)).to_have_text("Opened")
            page.fill("#editor", "typed A then more")
            page.keyboard.press("Control+s")
            page.wait_for_timeout(600)
            seen["alpha"] = (root / "Alpha.md").read_bytes()
            seen["errors"] = errors

        self.run_page({"Alpha.md": b"old A", "Beta.md": b"old B"}, body)
        self.assertEqual(seen["alpha"], b"typed A then more",
                         "Ctrl+S found nowhere to save to after a failed navigation")
        self.assertEqual(seen["errors"], [])


class CloseUnlockTest(BrowserHarness):
    """A write that fails while closing must hand the editor back, not keep it locked."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_a_failed_save_while_closing_unlocks_the_editor(self):
        def body(page, root, expect):
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            self.jump(page, "Alpha")
            page.fill("#editor", "draft that cannot be written")
            # Enough failures that the retry after the dialog also misses: the editor
            # must still be writable, not frozen by a lock nobody released.
            self.invoke(page, "harness_fail", {"commands": ["write_file"], "times": 3})
            page.keyboard.press("Control+Shift+x")   # request a close
            page.wait_for_selector("#modal-title")
            expect(page.locator("#modal-title")).to_have_text("Save failed")
            page.click("#modal-cancel")
            page.wait_for_timeout(400)
            expect(self.editor(page)).to_be_editable()
            expect(self.badge(page)).to_have_text("save failed — resolve")
            self.assertEqual(errors, [])

        self.run_page({"Alpha.md": b"A"}, body)


class TrashSaveTest(BrowserHarness):
    """“Save it, then move” must save the selected document and move that version."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_save_then_move_moves_the_version_the_editor_holds(self):
        seen = {}

        def body(page, root, expect):
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            self.jump(page, "Alpha")
            page.fill("#editor", "draft before the trash move")
            self.invoke(page, "harness_delay", {"ms": 600, "commands": ["write_file"]})
            self.act(page, "delete-file")
            page.wait_for_selector("#modal-title")
            expect(page.locator("#modal-title")).to_have_text("Move to trash")
            page.click("#modal-ok")            # "Save it, then move"
            page.wait_for_timeout(1800)
            trash = root / ".trash" / "Alpha.md"
            seen["trash"] = trash.read_bytes() if trash.exists() else None
            seen["errors"] = errors
            self.invoke(page, "harness_delay", {"ms": 0})

        self.run_page({"Alpha.md": b"A"}, body)
        self.assertEqual(seen["errors"], [], "the trash move threw before moving the note")
        self.assertEqual(seen["trash"], b"draft before the trash move",
                         "the trash holds a version nobody was looking at")


class TaskToggleStateTest(BrowserHarness):
    """The tasks panel describes the note as it was on disk; with autosave off the
    checkbox state has to come from the buffer, or a second click ticks it again."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_clicking_a_task_twice_toggles_it_in_the_buffer(self):
        note = b"# Alpha\n\n- [ ] buy milk\n"
        seen = {}

        def body(page, root, expect):
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.keyboard.press("Control+Shift+m")   # manual save
            self.jump(page, "Alpha")
            page.click('button[data-tab="tasks"]')
            page.wait_for_selector(".task-row")
            # The row's centre sits over the "line N" chip, so the checkbox is clicked.
            page.locator(".task-row .task-box").click()
            expect(self.editor(page)).to_have_value("# Alpha\n\n- [x] buy milk\n")
            page.locator(".task-row .task-box").click()
            expect(self.editor(page)).to_have_value("# Alpha\n\n- [ ] buy milk\n")
            page.keyboard.press("Control+s")
            page.wait_for_timeout(500)
            seen["disk"] = (root / "Alpha.md").read_bytes()
            seen["errors"] = errors

        requests = self.run_page({"Alpha.md": note}, body,
                                 watch=("apply_task_edit", "write_file"))
        self.assertEqual(seen["disk"], b"# Alpha\n\n- [ ] buy milk\n",
                         "two clicks left the task ticked instead of toggling it")
        self.assertEqual([cmd for cmd, _ in requests], ["write_file"],
                         f"the ticks went to the disk directly: {requests}")
        self.assertEqual(seen["errors"], [])


if __name__ == "__main__":
    unittest.main()
