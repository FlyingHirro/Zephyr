"""The P0 regression checks, in a real browser against the dev IPC harness.

These are the claims the reliability review asked for: typing in a note and
immediately leaving it must write that note's bytes and touch nothing else, and a
board Zephyr cannot write safely must open read-only and never be written back.
The harness serves src/ with a stubbed window.__TAURI__, so the frontend runs under
its real CSP against a Python mirror of lib.rs. Needs playwright plus Chromium
(`python -m playwright install chromium`).

Run: python tests/test_note_switch.py   (or: python -m unittest discover -s tests)
"""
import importlib.util
import json
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread

ROOT = Path(__file__).resolve().parent.parent
HARNESS = ROOT / "dev" / "ipc-harness" / "server.py"


def load_harness():
    spec = importlib.util.spec_from_file_location("zephyr_harness", HARNESS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def playwright_module():
    try:
        import playwright.sync_api
    except ImportError:
        raise unittest.SkipTest(
            "playwright is not installed; run `python -m playwright install chromium` "
            "to run the browser checks")
    return playwright.sync_api


class BrowserHarness(unittest.TestCase):
    """A throwaway vault, an ephemeral port, a fresh Chromium session. Never the
    example vault: anything that touches the editor writes."""

    def run_page(self, files, body, watch=("write_file", "save_canvas"), before=None, page_options=None):
        pw = playwright_module()
        server = load_harness()
        self.server = server          # a test body may point the harness elsewhere
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            server.VAULT = root
            # The harness caches one index for one vault; this test owns a new one.
            server.state["index"] = None
            server.state["changes"] += 1
            for name, data in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_bytes(data)
            requests = []
            self.requests = requests      # live: a test body can read what was sent so far
            with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as http:
                worker = Thread(target=http.serve_forever, daemon=True)
                worker.start()
                try:
                    with pw.sync_playwright() as driver:
                        browser = driver.chromium.launch()
                        page = browser.new_page(**{"viewport": {"width": 1400, "height": 800},
                                                   **(page_options or {})})

                        def record(req):
                            for cmd in watch:
                                if req.url.endswith(f"/ipc/{cmd}"):
                                    requests.append((cmd, req.post_data_json or {}))

                        page.on("request", record)
                        if before:
                            before(page)
                        page.goto(f"http://127.0.0.1:{http.server_port}/")
                        page.click("#open-folder")
                        body(page, root, pw.expect)
                        browser.close()
                finally:
                    http.shutdown()
                    worker.join()
            return requests

    def act(self, page, action_id):
        """Use a header action the way a person would: the button if the pane is
        wide enough to show it, the "more" menu otherwise."""
        button = page.locator(f"#{action_id}")
        if button.is_visible():
            button.click()
            return
        page.click("#more-actions")
        page.locator(f"#actions-menu [data-action='{action_id}']").click()

    def jump(self, page, name):
        page.locator(".tree-name", has_text=name).click()

    def editor(self, page):
        return page.locator("#editor")

    def badge(self, page):
        return page.locator("#save-state")


class DocumentNavigationTest(BrowserHarness):
    def test_switch_before_autosave_writes_the_note_it_was_typing_in(self):
        original_b = b"original B\r\nsecond line\r\n"
        captured = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("old A")
            # Time stops, so the autosave timer cannot fire before the switch happens.
            page.clock.install()
            page.clock.pause_at(page.evaluate("Date.now() + 1000") / 1000)
            page.fill("#editor", "new A")
            # Leaving a note is no reason to save the note you are entering.
            self.jump(page, "Beta")
            # Beta opens as a clean document: nothing about Alpha is carried into it.
            expect(self.badge(page)).to_have_text("Opened")
            # A browser normalises CRLF in a textarea; the file keeps its endings.
            expect(self.editor(page)).to_have_value("original B\nsecond line\n")
            page.clock.run_for(2000)
            page.wait_for_load_state("networkidle")
            # Read the vault while it still exists, before the temp folder is cleaned.
            captured["alpha"] = (root / "Alpha.md").read_bytes()
            captured["beta"] = (root / "Beta.md").read_bytes()

        requests = self.run_page({"Alpha.md": b"old A", "Beta.md": original_b}, body)
        self.assertEqual(captured["alpha"], b"new A", "the typed text never reached Alpha")
        self.assertEqual(captured["beta"], original_b, "Beta was rewritten, endings and all")
        paths = [args.get("path", "") for cmd, args in requests]
        self.assertTrue(any(p.endswith("Alpha.md") for p in paths),
                        f"nothing was saved on the way out of Alpha: {paths}")
        self.assertFalse(any(p.endswith("Beta.md") for p in paths),
                         f"Beta received a write it never asked for: {paths}")


class CanvasProtectionTest(BrowserHarness):
    def test_a_board_zephyr_cannot_write_opens_read_only_and_is_never_written(self):
        board = json.dumps({
            "nodes": [
                {"id": "a", "type": "sticky", "x": 0, "y": 0, "width": 200, "height": 60,
                 "text": "keep me"},
                {"id": "b", "type": "shape", "shape": "star", "x": 300, "y": 0,
                 "width": 200, "height": 60},
            ],
            "edges": [],
        }).encode("utf-8")
        written = []

        def body(page, root, expect):
            self.jump(page, "Board")
            expect(self.badge(page)).to_have_text("read-only")
            page.keyboard.press("Control+s")
            page.wait_for_timeout(500)
            written.append((root / "Board.canvas").read_bytes())

        requests = self.run_page({"Board.canvas": board}, body,
                                 watch=("save_canvas", "write_file"))
        self.assertEqual(written[0], board, "a read-only board must not be rewritten")
        self.assertEqual([cmd for cmd, _ in requests], [],
                         f"the save still reached the backend: {requests}")


class NavigationLockTest(BrowserHarness):
    """The window the review found edits in: a document that is still loading. The
    editor is locked for the whole transition, so no bytes can arrive that the
    response does not describe."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_nothing_is_typed_into_a_document_that_is_still_loading(self):
        seen = {}

        def body(page, root, expect):
            # A read that arrives late is the window; 400ms makes it wide enough to see.
            self.invoke(page, "harness_delay", {"ms": 400})
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("old A")
            page.clock.install()
            page.clock.pause_at(page.evaluate("Date.now() + 1000") / 1000)
            page.fill("#editor", "typed A")
            expect(self.badge(page)).to_have_text("Unsaved…")
            self.jump(page, "Beta")
            # Locked while leaving Alpha and while Beta is still arriving.
            expect(self.editor(page)).not_to_be_editable()
            page.wait_for_timeout(700)
            expect(self.editor(page)).to_be_editable()
            expect(self.badge(page)).to_have_text("Opened")
            expect(self.editor(page)).to_have_value("old B")
            seen["alpha"] = (root / "Alpha.md").read_bytes()
            seen["beta"] = (root / "Beta.md").read_bytes()
            self.invoke(page, "harness_delay", {"ms": 0})
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("typed A")

        self.run_page({"Alpha.md": b"old A", "Beta.md": b"old B"}, body)
        self.assertEqual(seen["alpha"], b"typed A", "the draft left with the note")
        self.assertEqual(seen["beta"], b"old B", "Beta got a write it never asked for")


class TaskBufferTest(BrowserHarness):
    """A tick in the Tasks panel is an edit to the open note, so it goes through the
    editor buffer: the file only changes when that document is saved."""

    def test_a_tick_edits_the_buffer_and_writes_nothing_yet(self):
        note = b"# Alpha\n\n- [ ] buy milk\n\nA paragraph typed but not saved.\n"
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.clock.install()
            page.clock.pause_at(page.evaluate("Date.now() + 1000") / 1000)
            page.fill("#editor", "# Alpha\n\n- [ ] buy milk\n\nLate paragraph\n")
            page.click('button[data-tab="tasks"]')
            page.wait_for_selector(".task-row")
            page.click(".task-row")
            expect(self.editor(page)).to_have_value("# Alpha\n\n- [x] buy milk\n\nLate paragraph\n")
            expect(self.badge(page)).to_have_text("Unsaved…")
            seen["disk_before"] = (root / "Alpha.md").read_bytes()
            page.keyboard.press("Control+s")
            page.wait_for_timeout(500)
            seen["disk_after"] = (root / "Alpha.md").read_bytes()

        requests = self.run_page({"Alpha.md": note}, body,
                                 watch=("apply_task_edit", "write_file"))
        self.assertEqual(seen["disk_before"], note,
                         "the tick rewrote the file underneath the editor")
        self.assertEqual(seen["disk_after"], b"# Alpha\n\n- [x] buy milk\n\nLate paragraph\n",
                         "the tick never reached the disk")
        self.assertEqual([cmd for cmd, _ in requests], ["write_file"],
                         f"the save went through the wrong door: {requests}")


class TrashDraftTest(BrowserHarness):
    """Moving an unsaved note to the trash asks first, and offers to keep the draft."""

    def invoke(self, page, cmd, args):
        return page.evaluate("(a) => window.__TAURI__.core.invoke(a.cmd, a.args)",
                             {"cmd": cmd, "args": args})

    def test_a_dirty_draft_is_offered_and_kept(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.clock.install()
            page.clock.pause_at(page.evaluate("Date.now() + 1000") / 1000)
            page.fill("#editor", "a draft nobody saved\n")
            self.act(page, "delete-file")
            expect(page.locator("#modal-title")).to_have_text("Move to trash")
            expect(page.locator("#modal-body")).to_contain_text("unsaved changes")
            page.locator("#modal-extra button", has_text="Keep the draft").click()
            page.wait_for_timeout(600)
            seen["trash"] = (root / ".trash" / "Alpha.md").read_bytes()
            seen["journal"] = self.invoke(page, "journal_read", {"path": str(root / "Alpha.md")})
            seen["vault"] = (root / "Alpha.md").exists()

        self.run_page({"Alpha.md": b"old A\n"}, body)
        self.assertFalse(seen["vault"], "the note is still in the vault")
        self.assertEqual(seen["trash"], b"old A\n", "the file on disk is what should move")
        self.assertIsNotNone(seen["journal"], "the draft was thrown away with the file")
        self.assertEqual(seen["journal"]["content"], "a draft nobody saved\n")


class ConflictOverwriteTest(BrowserHarness):
    """Overwrite authorizes the version the dialog showed. If the disk moved again
    while the dialog was open, the overwrite conflicts again instead of replacing
    something nobody saw."""

    def test_overwrite_only_replaces_the_version_the_user_saw(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.fill("#editor", "my draft\n")
            (root / "Alpha.md").write_text("outside B\n", encoding="utf-8")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            # The disk moves again while the dialog is open.
            (root / "Alpha.md").write_text("outside C\n", encoding="utf-8")
            page.locator("#modal-extra button", has_text="Overwrite the disk").click()
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            seen["mid"] = (root / "Alpha.md").read_text(encoding="utf-8")
            page.locator("#modal-extra button", has_text="Overwrite the disk").click()
            page.wait_for_timeout(600)
            seen["final"] = (root / "Alpha.md").read_text(encoding="utf-8")

        self.run_page({"Alpha.md": b"outside A\n"}, body)
        self.assertEqual(seen["mid"], "outside C\n", "an unseen version was replaced")
        self.assertEqual(seen["final"], "my draft\n", "the deliberate overwrite never landed")


class LineEndingTest(BrowserHarness):
    """A textarea only ever holds LF. A note that came off disk with CRLF has to go
    back with CRLF, or typing in it rewrites every line."""

    def test_editing_a_crlf_note_keeps_crlf_on_disk(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Beta")
            expect(self.editor(page)).to_have_value("one\ntwo\n")
            page.clock.install()
            page.clock.pause_at(page.evaluate("Date.now() + 1000") / 1000)
            page.fill("#editor", "one\nthree\n")
            page.keyboard.press("Control+s")
            page.wait_for_timeout(500)
            seen["disk"] = (root / "Beta.md").read_bytes()

        self.run_page({"Beta.md": b"one\r\ntwo\r\n"}, body)
        self.assertEqual(seen["disk"], b"one\r\nthree\r\n", "the file was flattened")


if __name__ == "__main__":
    unittest.main()
