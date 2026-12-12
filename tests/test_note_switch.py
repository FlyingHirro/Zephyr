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

    def run_page(self, files, body, watch=("write_file", "save_canvas")):
        pw = playwright_module()
        server = load_harness()
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            server.VAULT = root
            # The harness caches one index for one vault; this test owns a new one.
            server.state["index"] = None
            server.state["dirty"] = True
            for name, data in files.items():
                (root / name).write_bytes(data)
            requests = []
            with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as http:
                worker = Thread(target=http.serve_forever, daemon=True)
                worker.start()
                try:
                    with pw.sync_playwright() as driver:
                        browser = driver.chromium.launch()
                        page = browser.new_page(viewport={"width": 1400, "height": 800})

                        def record(req):
                            for cmd in watch:
                                if req.url.endswith(f"/ipc/{cmd}"):
                                    requests.append((cmd, req.post_data_json or {}))

                        page.on("request", record)
                        page.goto(f"http://127.0.0.1:{http.server_port}/")
                        page.click("#open-folder")
                        body(page, root, pw.expect)
                        browser.close()
                finally:
                    http.shutdown()
                    worker.join()
            return requests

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


if __name__ == "__main__":
    unittest.main()
