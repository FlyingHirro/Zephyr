"""Regression tests for the dev IPC harness (dev/ipc-harness/server.py).

The harness serves src/ plus a window.__TAURI__ stub whose invoke() calls are
POSTed to /ipc/<command> (percent-encoded, like the stub does) and answered by a
Python mirror of src-tauri/src/lib.rs. These tests drive that HTTP surface over
loopback with a request timeout, so a handler deadlock fails loudly instead of
hanging the suite.
"""
import importlib.util
import json
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
HARNESS = ROOT / "dev" / "ipc-harness" / "server.py"
REQUEST_TIMEOUT = 3.0


def load_harness():
    spec = importlib.util.spec_from_file_location("zephyr_ipc_harness", HARNESS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class HarnessIPCTest(unittest.TestCase):
    def setUp(self):
        self.harness = load_harness()
        self.vault = Path(tempfile.mkdtemp(prefix="zephyr-vault-"))
        (self.vault / "Alpha.md").write_text(
            "# Alpha\n\nSee [[Beta]] and [[Ghost]].\n\n- [ ] buy milk\n- [x] ship it\n",
            encoding="utf-8")
        (self.vault / "Beta.md").write_text(
            "# Beta\n\nBack to [[Alpha|the first note]].\n",
            encoding="utf-8")
        self.harness.VAULT = self.vault
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.harness.Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.cleanup)

    def cleanup(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=REQUEST_TIMEOUT)

    def invoke(self, cmd, args=None):
        url = f"http://127.0.0.1:{self.port}/ipc/{quote(cmd)}"
        request = urllib.request.Request(
            url, method="POST",
            data=json.dumps(args or {}).encode("utf-8"),
            headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            self.fail(f"{cmd} returned HTTP {exc.code}")
        except Exception as exc:
            self.fail(f"{cmd} did not answer within {REQUEST_TIMEOUT}s: {exc!r}")

    def test_vault_index_collects_frontmatter_and_inline_tags(self):
        (self.vault / "Gamma.md").write_text(
            "---\ntags:\n  - Work\n  - idea\n---\n# Gamma\n\nAlso #work and #later, not `#code`.\n",
            encoding="utf-8")
        (self.vault / "Delta.md").write_text("Plain #work note.\n", encoding="utf-8")
        index = self.invoke("vault_index", {"root": str(self.vault), "force": True})["result"]
        gamma = next(f for f in index["files"] if f["name"] == "Gamma.md")
        self.assertEqual(gamma["tags"], ["idea", "later", "work"])
        self.assertEqual(index["tags"][0], {"tag": "work", "count": 2})
        self.assertEqual({t["tag"] for t in index["tags"]}, {"work", "idea", "later"})
        self.assertEqual(index["stats"]["tags"], 3)

    def test_open_vault_returns_the_stubbed_vault(self):
        result = self.invoke("open_vault")
        self.assertTrue(result["ok"])
        self.assertEqual(result["result"], str(self.vault))

    def test_list_dir_lists_notes(self):
        result = self.invoke("list_dir", {"dir": str(self.vault)})
        self.assertTrue(result["ok"])
        names = sorted(entry["name"] for entry in result["result"])
        self.assertEqual(names, ["Alpha.md", "Beta.md"])

    def test_vault_index_resolves_links_and_tasks(self):
        # Regression: do_POST holds the index lock while dispatching, and
        # index_for() takes it again on the same thread. A plain Lock deadlocked
        # here, leaving the request (and the UI) hanging forever.
        result = self.invoke("vault_index", {"root": str(self.vault)})
        self.assertTrue(result["ok"])
        index = result["result"]
        self.assertEqual(index["stats"]["notes"], 2)
        self.assertEqual(index["stats"]["edges"], 2)
        self.assertEqual(index["stats"]["unresolved"], 1)
        self.assertEqual(index["stats"]["tasks"], 2)
        self.assertEqual(index["stats"]["done_tasks"], 1)
        names = {node["name"] for node in index["nodes"] if node["resolved"]}
        self.assertEqual(names, {"Alpha", "Beta"})
        unresolved = {node["name"] for node in index["nodes"] if not node["resolved"]}
        self.assertEqual(unresolved, {"Ghost"})

    def test_index_cache_is_reused_then_rebuilt_after_a_write(self):
        first = self.invoke("vault_index", {"root": str(self.vault)})["result"]
        again = self.invoke("vault_index", {"root": str(self.vault)})["result"]
        # Same generated_ms means the cached index was returned, not rescanned.
        self.assertEqual(first["generated_ms"], again["generated_ms"])
        self.assertEqual(first, again)

        self.invoke("write_file", {"path": str(self.vault / "Gamma.md"),
                                   "content": "# Gamma\n\n- [ ] third note\n"})
        time.sleep(0.01)
        rebuilt = self.invoke("vault_index", {"root": str(self.vault)})["result"]
        self.assertGreater(rebuilt["generated_ms"], first["generated_ms"])
        self.assertEqual(rebuilt["stats"]["notes"], 3)
        self.assertEqual(rebuilt["stats"]["tasks"], 3)

    def test_get_backlinks_uses_the_cached_index(self):
        self.invoke("vault_index", {"root": str(self.vault)})
        result = self.invoke("get_backlinks", {"root": str(self.vault),
                                               "filename": "Alpha.md"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["result"], [str(self.vault / "Beta.md")])

    def test_search_scores_name_matches(self):
        result = self.invoke("search_files", {"root": str(self.vault), "query": "alpha"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["result"][0]["name"], "Alpha.md")
        # lib.rs adds +20 when the file name contains the query (needle is a
        # substring of the name, not the other way round).
        self.assertEqual(result["result"][0]["score"], 21)

    def test_toggle_task_writes_the_checkbox_back(self):
        path = self.vault / "Alpha.md"
        self.invoke("toggle_task", {"path": str(path), "line": 5})
        self.assertIn("- [x] buy milk", path.read_text(encoding="utf-8"))
        self.invoke("toggle_task", {"path": str(path), "line": 5})
        self.assertIn("- [ ] buy milk", path.read_text(encoding="utf-8"))

    def test_toggle_task_rejects_non_task_lines(self):
        result = self.invoke("toggle_task", {"path": str(self.vault / "Alpha.md"), "line": 1})
        self.assertFalse(result["ok"])
        self.assertIn("Not a task line", result["error"])

    def test_rename_note_rejects_collisions_and_paths(self):
        collision = self.invoke("rename_note", {"path": str(self.vault / "Alpha.md"),
                                                "newName": "Beta"})
        self.assertFalse(collision["ok"])
        self.assertIn("already exists", collision["error"])
        separator = self.invoke("rename_note", {"path": str(self.vault / "Alpha.md"),
                                                "newName": "nested/name"})
        self.assertFalse(separator["ok"])
        self.assertIn("path separators", separator["error"])
        renamed = self.invoke("rename_note", {"path": str(self.vault / "Alpha.md"),
                                              "newName": "AlphaRenamed"})
        self.assertTrue(renamed["ok"])
        self.assertEqual(renamed["result"], str(self.vault / "AlphaRenamed.md"))
        self.assertTrue((self.vault / "AlphaRenamed.md").is_file())

    def test_nested_note_creation_and_relative_link_resolution(self):
        # A wiki-link can name a folder path; the backend creates the folder and
        # the index resolves [[Projects/Beta]] by vault-relative path, so a
        # same-named note at the root does not steal the link.
        (self.vault / "Projects").mkdir()
        (self.vault / "Projects" / "Beta.md").write_text("# Nested Beta\n", encoding="utf-8")
        (self.vault / "Beta.md").write_text("# Root Beta\n", encoding="utf-8")
        created = self.invoke("create_file", {"path": str(self.vault / "Projects" / "Gamma.md"),
                                             "content": "# Gamma\n\n[[Projects/Beta]]\n"})
        self.assertTrue(created["ok"])
        self.assertTrue((self.vault / "Projects" / "Gamma.md").is_file())

        index = self.invoke("vault_index", {"root": str(self.vault), "force": True})["result"]
        self.assertEqual(index["stats"]["notes"], 4)
        self.assertEqual(index["stats"]["unresolved"], 1)

        nested = self.invoke("get_backlinks", {"root": str(self.vault),
                                               "filename": "Projects/Beta.md"})["result"]
        self.assertEqual(nested, [str(self.vault / "Projects" / "Gamma.md")])
        at_root = self.invoke("get_backlinks", {"root": str(self.vault),
                                                "filename": "Beta.md"})["result"]
        self.assertEqual(at_root, [str(self.vault / "Alpha.md")])

    def test_unknown_command_is_reported_as_a_rejection(self):
        result = self.invoke("no_such_command")
        self.assertFalse(result["ok"])
        self.assertIn("Unknown command", result["error"])

    def test_list_canvas_finds_canvas_files_without_touching_the_note_index(self):
        (self.vault / "Board.canvas").write_text(
            json.dumps({"nodes": [{"id": "a", "type": "text", "x": 0, "y": 0,
                                   "width": 200, "height": 60, "text": "hi"}], "edges": []}),
            encoding="utf-8")
        result = self.invoke("list_canvas", {"root": str(self.vault)})
        self.assertTrue(result["ok"])
        self.assertEqual([entry["name"] for entry in result["result"]], ["Board.canvas"])
        # Canvas files are documents, not notes: the .md index must not count them.
        index = self.invoke("vault_index", {"root": str(self.vault), "force": True})["result"]
        self.assertEqual(index["stats"]["notes"], 2)

    def test_canvas_round_trip_clamps_geometry_and_backs_up_the_shape(self):
        path = self.vault / "Board.canvas"
        path.write_text(json.dumps({
            "nodes": [
                {"id": "a", "type": "shape", "shape": "hexagon", "x": 10 ** 9, "y": -10 ** 9,
                 "width": 5000, "height": 4, "text": "decide", "color": "2"},
                {"id": "b", "type": "link", "x": 1, "y": 2, "width": 160, "height": 50, "link": "Alpha.md"},
            ],
            "edges": [{"id": "", "fromId": "a", "toId": "b", "label": "go"}],
        }), encoding="utf-8")

        read = self.invoke("read_canvas", {"path": str(path)})
        self.assertTrue(read["ok"])
        nodes = read["result"]["nodes"]
        self.assertEqual(nodes[0]["x"], 8000.0)
        self.assertEqual(nodes[0]["y"], -8000.0)
        self.assertEqual(nodes[0]["width"], 1200.0)
        self.assertEqual(nodes[0]["height"], 30.0)
        self.assertEqual(nodes[0]["shape"], "rounded")   # unknown shape falls back
        self.assertEqual(nodes[1]["link"], "Alpha.md")
        self.assertEqual(read["result"]["edges"][0]["id"], "e0")

        self.invoke("write_canvas", {"path": str(path), "doc": read["result"]})
        again = self.invoke("read_canvas", {"path": str(path)})["result"]
        self.assertEqual(len(again["nodes"]), 2)
        self.assertEqual(again["nodes"][0]["text"], "decide")
        self.assertEqual(again["nodes"][0]["color"], "2")

    def test_canvas_rejects_duplicate_ids_dangling_edges_and_junk(self):
        dup = self.vault / "dup.canvas"
        dup.write_text(json.dumps({"nodes": [{"id": "a"}, {"id": "a"}]}), encoding="utf-8")
        self.assertIn("Duplicate canvas node id", self.invoke("read_canvas", {"path": str(dup)})["error"])

        dangling = self.vault / "dangling.canvas"
        dangling.write_text(json.dumps({"nodes": [{"id": "a"}],
                                        "edges": [{"id": "e", "fromId": "a", "toId": "ghost"}]}), encoding="utf-8")
        self.assertIn("not on the canvas", self.invoke("read_canvas", {"path": str(dangling)})["error"])

        linkless = self.vault / "linkless.canvas"
        linkless.write_text(json.dumps({"nodes": [{"id": "a", "type": "link", "link": "  "}]}), encoding="utf-8")
        self.assertIn("has no target", self.invoke("read_canvas", {"path": str(linkless)})["error"])

        junk = self.vault / "junk.canvas"
        junk.write_text("not json at all", encoding="utf-8")
        self.assertIn("not a canvas file", self.invoke("read_canvas", {"path": str(junk)})["error"])

        huge = self.vault / "huge.canvas"
        huge.write_text(json.dumps({"nodes": [], "junk": "x" * (self.harness.MAX_CANVAS_BYTES + 1)}),
                        encoding="utf-8")
        self.assertIn("too large", self.invoke("read_canvas", {"path": str(huge)})["error"])

    def test_rename_note_keeps_an_explicit_extension(self):
        (self.vault / "Board.canvas").write_text(json.dumps({"nodes": [], "edges": []}), encoding="utf-8")
        canvas = self.invoke("rename_note", {"path": str(self.vault / "Board.canvas"),
                                             "newName": "Plan.canvas"})
        self.assertTrue(canvas["ok"])
        self.assertEqual(canvas["result"], str(self.vault / "Plan.canvas"))
        self.assertTrue((self.vault / "Plan.canvas").is_file())
        note = self.invoke("rename_note", {"path": str(self.vault / "Alpha.md"), "newName": "Renamed"})
        self.assertEqual(note["result"], str(self.vault / "Renamed.md"))

    def test_index_html_serves_the_tauri_stub(self):
        with urllib.request.urlopen(
            f"http://127.0.0.1:{self.port}/index.html", timeout=REQUEST_TIMEOUT) as response:
            html = response.read().decode("utf-8")
        self.assertIn("harness-stub.js", html)

    def test_index_html_carries_the_app_csp(self):
        url = f"http://127.0.0.1:{self.port}/index.html"
        with urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT) as response:
            csp = response.headers.get("Content-Security-Policy", "")
        self.assertIn("script-src 'self'", csp)
        self.assertIn("object-src 'none'", csp)

    def test_stub_decodes_percent_encoded_command_names(self):
        # A plugin-style name reaches the server as plugin%3Adialog%7Copen and
        # must be decoded back. The page no longer has the dialog permission
        # (open_vault replaced it), so it is reported as unknown — by name.
        encoded = quote("plugin:dialog|open")
        self.assertEqual(encoded, "plugin%3Adialog%7Copen")
        result = self.invoke("plugin:dialog|open")
        self.assertFalse(result["ok"])
        self.assertIn("Unknown command: plugin:dialog|open", result["error"])

    def test_file_commands_refuse_paths_outside_the_vault(self):
        outside = Path(tempfile.mkdtemp(prefix="zephyr-outside-"))
        (outside / "secret.md").write_text("secret", encoding="utf-8")
        attempts = [
            ("read_file", {"path": str(outside / "secret.md")}),
            ("write_file", {"path": str(outside / "x.md"), "content": "x"}),
            ("delete_file", {"path": str(outside / "secret.md")}),
            ("read_file", {"path": str(self.vault / ".." / outside.name / "secret.md")}),
            ("list_dir", {"dir": str(outside)}),
            ("vault_index", {"root": str(outside)}),
            ("read_file", {"path": "Alpha.md"}),
        ]
        for cmd, args in attempts:
            result = self.invoke(cmd, args)
            self.assertFalse(result["ok"], f"{cmd} {args} was allowed")
            self.assertIn("outside the open vault", result["error"])
        self.assertTrue((outside / "secret.md").exists())
        self.assertFalse((outside / "x.md").exists())
        # A brand-new folder inside the vault is still fine.
        made = self.invoke("create_file", {"path": str(self.vault / "New" / "Deep" / "n.md"), "content": "hi"})
        self.assertTrue(made["ok"], made)

    def test_open_external_only_accepts_web_and_mail(self):
        self.assertTrue(self.invoke("open_external", {"url": "https://example.com"})["ok"])
        self.assertTrue(self.invoke("open_external", {"url": "mailto:a@example.com"})["ok"])
        for url in ("javascript:alert(1)", "file:///etc/passwd", "/usr/bin/xterm"):
            self.assertFalse(self.invoke("open_external", {"url": url})["ok"], url)


if __name__ == "__main__":
    unittest.main()
