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

    def test_dialog_open_returns_the_stubbed_vault(self):
        result = self.invoke("plugin:dialog|open")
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

    def test_index_html_serves_the_tauri_stub(self):
        with urllib.request.urlopen(
            f"http://127.0.0.1:{self.port}/index.html", timeout=REQUEST_TIMEOUT) as response:
            html = response.read().decode("utf-8")
        self.assertIn("harness-stub.js", html)

    def test_stub_answers_percent_encoded_plugin_commands(self):
        # plugin:dialog|open reaches the server as plugin%3Adialog%7Copen.
        encoded = quote("plugin:dialog|open")
        self.assertEqual(encoded, "plugin%3Adialog%7Copen")
        self.assertTrue(self.invoke("plugin:dialog|open")["ok"])


if __name__ == "__main__":
    unittest.main()
