"""Notes are untrusted: opening one must not reach out to the network.

A Markdown image pointing at a remote server is a tracking pixel (it leaks the
reader's IP address and the moment they read the note). The CSP in
src-tauri/tauri.conf.json therefore allows images only from the app itself and
from data:/blob: URLs, which is how vault images are shown (read_asset returns
their bytes). The dev server serves the page under that same CSP.
"""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from test_note_switch import BrowserHarness
from test_p2_performance import png

ROOT = Path(__file__).resolve().parent.parent


def img_src():
    conf = json.loads((ROOT / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    return conf["app"]["security"]["csp"]["img-src"].split()


class CspConfigTest(unittest.TestCase):
    def test_images_are_never_fetched_from_the_network(self):
        sources = img_src()
        for remote in ("http:", "https:", "*", "ws:", "wss:"):
            self.assertNotIn(remote, sources, f"img-src allows {remote}: notes could load tracking pixels")
        for source in sources:
            self.assertFalse(source.startswith(("http://", "https://")) and "localhost" not in source,
                             f"img-src allows a remote origin: {source}")
        # Vault images arrive as data: URLs; the app's own icons as 'self'.
        self.assertIn("data:", sources)
        self.assertIn("'self'", sources)


class RemoteImageTest(BrowserHarness):
    def test_a_remote_image_is_never_requested_and_a_vault_image_still_shows(self):
        hits = []

        class Pixel(BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.end_headers()
                self.wfile.write(png(4, 4))

            def log_message(self, *args):
                pass

        tracker = ThreadingHTTPServer(("127.0.0.1", 0), Pixel)
        threading.Thread(target=tracker.serve_forever, daemon=True).start()
        self.addCleanup(tracker.server_close)
        self.addCleanup(tracker.shutdown)
        port = tracker.server_address[1]
        note = (f"# Mail\n\n![local](.attachments/pic.png)\n\n"
                f"![pixel](http://127.0.0.1:{port}/pixel.png)\n").encode("utf-8")
        files = {"Mail.md": note, ".attachments/pic.png": png(30, 20)}

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Mail")).to_have_count(1)
            self.jump(page, "Mail")
            page.keyboard.press("Control+p")
            expect(page.locator("#preview img")).to_have_count(2)
            local = page.locator("#preview img[alt='local']")
            page.wait_for_function(
                "() => { const i = document.querySelector(\"#preview img[alt='local']\");"
                " return i && i.complete && i.naturalWidth > 0; }")
            self.assertEqual(local.evaluate("i => i.naturalWidth"), 30)
            remote = page.locator("#preview img[alt='pixel']")
            expect(remote).to_have_class("remote-blocked")
            self.assertIn("blocked", remote.get_attribute("title"))
            page.wait_for_timeout(500)   # give a request every chance to go out

        self.run_page(files, body)
        self.assertEqual(hits, [], "opening a note fetched a remote image")


if __name__ == "__main__":
    unittest.main()
