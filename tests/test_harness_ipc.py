"""Regression tests for the dev IPC harness (dev/ipc-harness/server.py).

The harness serves src/ plus a window.__TAURI__ stub whose invoke() calls are
POSTed to /ipc/<command> (percent-encoded, like the stub does) and answered by a
Python mirror of src-tauri/src/lib.rs. These tests drive that HTTP surface over
loopback with a request timeout, so a handler deadlock fails loudly instead of
hanging the suite.
"""
import base64
import importlib.util
import json
import os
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
        # The freshness probe counts a file stamped in the same millisecond as the
        # scan as stale (same rule as lib.rs), so the fixtures must be clearly
        # older than any scan this test makes.
        old = time.time() - 1.0
        for path in self.vault.iterdir():
            os.utime(path, (old, old))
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
        # Alpha links Beta and Beta links Alpha: one relation, one edge. Counting
        # both directions gave the layout two springs pulling the same pair.
        self.assertEqual(index["stats"]["edges"], 1)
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

        # Gamma.md is a new note: a guarded save answers "missing" for a file that
        # is not on disk yet, so a new note goes through the exclusive create.
        self.invoke("create_file", {"path": str(self.vault / "Gamma.md"),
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

    def test_one_task_operation_ticks_only_the_marker(self):
        path = self.vault / "Alpha.md"
        read = self.invoke("read_file", {"path": str(path)})["result"]
        ticked = self.invoke("apply_task_edit", {
            "path": str(path), "line": 5, "expectedText": "buy milk",
            "expectedRevision": read["revision"], "done": True, "due": None})["result"]
        self.assertEqual(ticked["status"], "saved")
        self.assertIn("- [x] buy milk", path.read_text(encoding="utf-8"))
        reopened = self.invoke("apply_task_edit", {
            "path": str(path), "line": 5, "expectedText": "buy milk",
            "expectedRevision": ticked["revision"], "done": False, "due": None})["result"]
        self.assertEqual(reopened["status"], "saved")
        self.assertIn("- [ ] buy milk", path.read_text(encoding="utf-8"))

    def test_a_task_row_that_no_longer_matches_is_reported_not_written(self):
        path = self.vault / "Alpha.md"
        read = self.invoke("read_file", {"path": str(path)})["result"]
        wrong_text = self.invoke("apply_task_edit", {
            "path": str(path), "line": 5, "expectedText": "buy coffee",
            "expectedRevision": read["revision"], "done": True, "due": None})["result"]
        self.assertEqual(wrong_text["status"], "stale")
        self.assertIn("buy milk", wrong_text["line_text"])
        self.assertIn("- [ ] buy milk", path.read_text(encoding="utf-8"))

        heading = self.invoke("apply_task_edit", {
            "path": str(path), "line": 1, "expectedText": "Alpha",
            "expectedRevision": read["revision"], "done": True, "due": None})["result"]
        self.assertEqual(heading["status"], "stale")
        self.assertIn("not a task", heading["message"])

        off = self.invoke("apply_task_edit", {
            "path": str(path), "line": 99, "expectedText": None,
            "expectedRevision": read["revision"], "done": True, "due": None})["result"]
        self.assertEqual(off["status"], "stale")
        self.assertIn("past the end", off["message"])

    def test_a_save_against_a_version_nobody_read_is_a_result_not_an_overwrite(self):
        path = self.vault / "Alpha.md"
        mine = self.invoke("read_file", {"path": str(path)})["result"]
        self.invoke("write_file", {"path": str(path), "content": "# Alpha\n\nchanged outside.\n"})
        outcome = self.invoke("write_file", {
            "path": str(path), "content": "# Alpha\n\nmy draft\n",
            "expectedRevision": mine["revision"]})["result"]
        self.assertEqual(outcome["status"], "conflict")
        self.assertIn("changed since Zephyr read it", outcome["message"])
        self.assertEqual(path.read_text(encoding="utf-8"), "# Alpha\n\nchanged outside.\n")

        # The draft a save could not land is journaled, listed, and discardable.
        kept = self.invoke("journal_read", {"path": str(path)})["result"]
        self.assertIn("my draft", kept["content"])
        listed = self.invoke("journal_list")["result"]
        self.assertEqual([entry["path"] for entry in listed], [str(path)])
        self.invoke("journal_discard", {"path": str(path)})
        self.assertIsNone(self.invoke("journal_read", {"path": str(path)})["result"])

        # A save carrying the version that is actually on disk lands.
        fresh = self.invoke("read_file", {"path": str(path)})["result"]
        saved = self.invoke("write_file", {"path": str(path), "content": "# Alpha\n\nkept\n",
                                           "expectedRevision": fresh["revision"]})["result"]
        self.assertEqual(saved["status"], "saved")
        self.assertEqual(self.invoke("file_state", {"path": str(path)})["result"]["revision"],
                         saved["revision"])

    def test_no_version_is_the_deliberate_overwrite(self):
        path = self.vault / "Alpha.md"
        mine = self.invoke("read_file", {"path": str(path)})["result"]
        self.invoke("write_file", {"path": str(path), "content": "# Alpha\n\nchanged outside.\n"})
        forced = self.invoke("write_file", {"path": str(path), "content": "# Alpha\n\nmine wins\n",
                                            "expectedRevision": None})["result"]
        self.assertEqual(forced["status"], "saved")
        self.assertIn("mine wins", path.read_text(encoding="utf-8"))
        self.assertIsNone(self.invoke("journal_read", {"path": str(path)})["result"])

    def test_create_file_is_exclusive(self):
        made = self.invoke("create_file", {"path": str(self.vault / "New.md"), "content": "# New\n"})
        self.assertTrue(made["ok"])
        self.assertEqual(made["result"]["status"], "created")
        again = self.invoke("create_file", {"path": str(self.vault / "New.md"), "content": "overwrite"})
        self.assertFalse(again["ok"])
        self.assertIn("already exists", again["error"])
        self.assertEqual((self.vault / "New.md").read_text(encoding="utf-8"), "# New\n")

    def test_delete_moves_the_note_to_the_trash_folder(self):
        path = self.vault / "Alpha.md"
        body = path.read_text(encoding="utf-8")
        trash = self.invoke("delete_file", {"path": str(path)})["result"]
        self.assertFalse(path.exists())
        self.assertEqual(Path(trash).parent, self.vault / ".trash")
        self.assertEqual(Path(trash).read_text(encoding="utf-8"), body)
        # A second delete of the same path reports it instead of pretending.
        self.assertFalse(self.invoke("delete_file", {"path": str(path)})["ok"])
        # The trash folder is not vault content.
        index = self.invoke("vault_index", {"root": str(self.vault), "force": True})["result"]
        self.assertEqual(index["stats"]["notes"], 1)

    def test_delete_keeps_the_folder_inside_the_trash(self):
        (self.vault / "Projects").mkdir()
        nested = self.vault / "Projects" / "Beta.md"
        nested.write_text("nested beta\n", encoding="utf-8")
        trash = Path(self.invoke("delete_file", {"path": str(nested)})["result"])
        self.assertEqual(trash, self.vault / ".trash" / "Projects" / "Beta.md")
        self.assertEqual(trash.read_text(encoding="utf-8"), "nested beta\n")
        # The root Beta.md lands beside it, not on top of it.
        root_trash = Path(self.invoke("delete_file", {"path": str(self.vault / "Beta.md")})["result"])
        self.assertEqual(root_trash, self.vault / ".trash" / "Beta.md")
        self.assertEqual(trash.read_text(encoding="utf-8"), "nested beta\n")

    def test_close_window_is_a_command_the_page_can_ask_for(self):
        self.assertTrue(self.invoke("close_window")["ok"])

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

    def test_canvas_read_is_lossless_and_a_save_goes_through_the_gate(self):
        path = self.vault / "Board.canvas"
        path.write_text(json.dumps({
            "nodes": [
                {"id": "a", "type": "shape", "shape": "hexagon", "x": 10 ** 9, "y": -10 ** 9,
                 "width": 5000, "height": 4, "text": "decide", "color": "2", "strokeWidth": 3},
                {"id": "b", "type": "link", "x": 1, "y": 2, "width": 160, "height": 50, "link": "Alpha.md"},
                {"id": "c", "type": "file", "file": "img/diagram.png", "x": 40, "y": 40,
                 "width": 120, "height": 90},
                {"id": "g", "type": "group", "label": "this week", "x": 0, "y": 0,
                 "width": 600, "height": 300},
            ],
            "edges": [{"id": "", "fromNode": "a", "toNode": "b", "label": "go", "width": 2}],
        }), encoding="utf-8")

        read = self.invoke("read_canvas", {"path": str(path)})
        self.assertTrue(read["ok"])
        doc = read["result"]["doc"]
        # Nothing is clamped, renamed or dropped: the file keeps the numbers it wrote.
        self.assertEqual(doc["nodes"][0]["x"], 10 ** 9)
        self.assertEqual(doc["nodes"][0]["width"], 5000)
        self.assertEqual(doc["nodes"][0]["shape"], "hexagon")
        self.assertEqual(doc["nodes"][0]["strokeWidth"], 3)
        self.assertEqual(doc["nodes"][2]["file"], "img/diagram.png")
        self.assertEqual(doc["nodes"][3]["type"], "group")
        self.assertEqual(doc["edges"][0]["fromNode"], "a")
        self.assertEqual(doc["edges"][0]["width"], 2)
        # An edge without an id gets one, so it can be selected; no key is dropped.
        self.assertEqual(doc["edges"][0]["id"], "e0")
        self.assertEqual(read["result"]["read_only"], False)
        # Naming an unnamed edge is a problem worth telling the user about, and it
        # says what changed rather than hiding it.
        self.assertEqual(read["result"]["problems"], ['edge 0 has no id, so Zephyr names it "e0"'])

        saved = self.invoke("save_canvas", {"path": str(path), "doc": doc,
                                            "expectedRevision": read["result"]["revision"]})["result"]
        self.assertEqual(saved["status"], "saved")
        again = self.invoke("read_canvas", {"path": str(path)})["result"]
        self.assertEqual(again["doc"], doc)

    def test_a_board_zephyr_cannot_write_is_read_read_only(self):
        path = self.vault / "Odd.canvas"
        path.write_text(json.dumps({"nodes": [
            {"id": "a", "type": "sticky", "x": 0, "y": 0, "width": 200, "height": 60, "text": "hi"},
            {"id": "b", "type": "shape", "shape": "star", "x": 0, "y": 0, "width": 200, "height": 60},
        ], "edges": []}), encoding="utf-8")
        read = self.invoke("read_canvas", {"path": str(path)})["result"]
        self.assertTrue(read["read_only"])
        self.assertEqual(len(read["problems"]), 2)
        # Read-only still reads: the document is exactly what the file holds.
        self.assertEqual(read["doc"]["nodes"][1]["shape"], "star")
        refused = self.invoke("save_canvas", {"path": str(path), "doc": read["doc"],
                                             "expectedRevision": read["revision"]})
        self.assertFalse(refused["ok"])
        self.assertIn("cannot write this board", refused["error"])
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["nodes"][0]["type"], "sticky")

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

    def test_rename_keeps_the_documents_type_and_the_dots_in_its_title(self):
        renamed = self.invoke("rename_note", {"path": str(self.vault / "Alpha.md"), "newName": "Release 1.2"})
        self.assertEqual(renamed["result"], str(self.vault / "Release 1.2.md"))
        self.assertFalse((self.vault / "Release 1.2").exists())
        index = self.invoke("vault_index", {"root": str(self.vault), "force": True})["result"]
        self.assertIn(str(self.vault / "Release 1.2.md"), [f["path"] for f in index["files"]])
        cross = self.invoke("rename_note", {"path": str(self.vault / "Release 1.2.md"), "newName": "Plan.canvas"})
        self.assertFalse(cross["ok"])
        self.assertIn("cannot become a canvas", cross["error"])
        self.assertTrue((self.vault / "Release 1.2.md").is_file())

    def test_links_resolve_like_lib_rs_and_the_page(self):
        """tests/fixtures/link-resolution.json: the same cases lib.rs and qol.js run."""
        fixture = json.loads((ROOT / "tests" / "fixtures" / "link-resolution.json").read_text(encoding="utf-8"))
        root = Path("/vault")
        table = self.harness.LinkTable(root, [str(root / f) for f in fixture["files"]])
        for case in fixture["resolve"]:
            got = table.resolve(case["link"])
            want = None if case["path"] is None else str(root / case["path"])
            self.assertEqual(got["path"], want, f"{case['link']!r}: {case.get('why', '')}")
            self.assertEqual(got["candidates"], [str(root / c) for c in case["candidates"]], case["link"])
        for case in fixture["extract"]:
            self.assertEqual(self.harness.extract_links(case["text"]), case["links"], case["text"])

    def test_an_outside_rename_that_keeps_the_mtime_is_seen(self):
        root = str(self.vault)
        first = self.invoke("vault_index", {"root": root})["result"]
        os.rename(self.vault / "Alpha.md", self.vault / "Renamed.md")   # keeps mtime and count
        second = self.invoke("vault_index", {"root": root})["result"]
        self.assertEqual(sorted(f["name"] for f in second["files"]), ["Beta.md", "Renamed.md"])
        self.assertEqual(sorted(f["name"] for f in first["files"]), ["Alpha.md", "Beta.md"])

    def test_a_delete_plus_a_create_that_keeps_the_count_is_seen(self):
        root = str(self.vault)
        self.invoke("vault_index", {"root": root})
        (self.vault / "Alpha.md").unlink()
        (self.vault / "Gamma.md").write_text("g", encoding="utf-8")
        old = time.time() - 1.0
        os.utime(self.vault / "Gamma.md", (old, old))
        names = sorted(f["name"] for f in self.invoke("vault_index", {"root": root})["result"]["files"])
        self.assertEqual(names, ["Beta.md", "Gamma.md"])

    def test_a_change_during_a_scan_is_not_cleared_by_it(self):
        h = self.harness
        stale = h.build_index(self.vault, h.state["changes"])
        h.mark_changed()                       # lands while that scan "runs"
        h.state["index"] = stale
        fresh = h.index_for(self.vault, False)
        self.assertIsNot(fresh, stale)
        self.assertEqual(fresh["generation"], stale["generation"] + 1)
        self.assertIs(h.index_for(self.vault, False), fresh)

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


class FeatureIPCTest(unittest.TestCase):
    """The commands added for the database view, the Kanban hub, pasted attachments
    and the graph layout. Same ceilings, same errors, same shape as lib.rs."""

    def setUp(self):
        self.harness = load_harness()
        self.vault = Path(tempfile.mkdtemp(prefix="zephyr-features-"))
        (self.vault / "Alpha.md").write_text(
            "---\nstatus: doing\nowner: hiro\ntags:\n  - Work\n---\n"
            "# Alpha\n\n- [ ] ship the table \N{CALENDAR} 2026-12-11\n"
            "- [x] write the parser \N{CALENDAR} 2026-12-09\n",
            encoding="utf-8")
        (self.vault / "Projects").mkdir()
        (self.vault / "Projects" / "Beta.md").write_text("---\nstatus: done\n---\n# Beta\n\n- [ ] later\n", encoding="utf-8")
        old = time.time() - 1.0
        for path in self.vault.rglob("*"):
            if path.is_file():
                os.utime(path, (old, old))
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
        except Exception as exc:
            self.fail(f"{cmd} did not answer within {REQUEST_TIMEOUT}s: {exc!r}")

    def test_metadata_rows_carry_frontmatter_folders_and_tasks(self):
        rows = self.invoke("get_folder_metadata", {"root": str(self.vault), "force": True})["result"]["rows"]
        alpha = next(r for r in rows if r["name"] == "Alpha.md")
        beta = next(r for r in rows if r["name"] == "Beta.md")
        self.assertEqual(alpha["folder"], "")
        self.assertEqual(beta["folder"], "Projects")
        # Tags are their own column, so they stay out of the frontmatter fields.
        self.assertEqual({f["key"] for f in alpha["fields"]}, {"status", "owner"})
        self.assertEqual(next(f["value"] for f in alpha["fields"] if f["key"] == "owner"), "hiro")
        self.assertEqual(alpha["tags"], ["work"])
        self.assertEqual((alpha["open_tasks"], alpha["done_tasks"]), (1, 1))
        self.assertEqual((beta["open_tasks"], beta["done_tasks"]), (1, 0))

    def test_metadata_folder_filter_covers_nested_notes(self):
        all_rows = self.invoke("get_folder_metadata", {"root": str(self.vault)})["result"]["rows"]
        self.assertEqual(len(all_rows), 2)
        nested = self.invoke("get_folder_metadata", {"root": str(self.vault), "folder": "Projects"})["result"]["rows"]
        self.assertEqual([r["name"] for r in nested], ["Beta.md"])
        missing = self.invoke("get_folder_metadata", {"root": str(self.vault), "folder": "Nowhere"})["result"]["rows"]
        self.assertEqual(missing, [])

    def test_metadata_rows_rebuild_when_the_index_rebuilds(self):
        first = self.invoke("get_folder_metadata", {"root": str(self.vault), "force": True})["result"]
        again = self.invoke("get_folder_metadata", {"root": str(self.vault)})["result"]
        self.assertEqual(first["rows"], again["rows"])
        self.invoke("create_file", {"path": str(self.vault / "Gamma.md"), "content": "---\nstatus: new\n---\n# Gamma\n"})
        time.sleep(0.01)
        rebuilt = self.invoke("get_folder_metadata", {"root": str(self.vault)})["result"]
        self.assertEqual([r["name"] for r in rebuilt["rows"]], ["Alpha.md", "Beta.md", "Gamma.md"])

    def test_tasks_carry_their_due_date(self):
        tasks = self.invoke("vault_index", {"root": str(self.vault), "force": True})["result"]["tasks"]
        self.assertEqual({t["due"] for t in tasks}, {"2026-12-11", "2026-12-09", None})

    def test_task_date_is_rewritten_added_and_cleared(self):
        path = self.vault / "Alpha.md"
        # lib.rs counts lines from 1, frontmatter included: the tasks are 9 and 10.
        read = self.invoke("read_file", {"path": str(path)})["result"]
        moved = self.invoke("apply_task_edit", {
            "path": str(path), "line": 9,
            "expectedText": "ship the table \N{CALENDAR} 2026-12-11",
            "expectedRevision": read["revision"], "done": None, "due": "2026-12-25"})["result"]
        self.assertEqual(moved["status"], "saved")
        self.assertIn("- [ ] ship the table \N{CALENDAR} 2026-12-25", path.read_text(encoding="utf-8"))

        cleared = self.invoke("apply_task_edit", {
            "path": str(path), "line": 10,
            "expectedText": "write the parser \N{CALENDAR} 2026-12-09",
            "expectedRevision": moved["revision"], "done": None, "due": ""})["result"]
        self.assertEqual(cleared["status"], "saved")
        self.assertIn("- [x] write the parser", path.read_text(encoding="utf-8"))
        self.assertNotIn("\N{CALENDAR}", path.read_text(encoding="utf-8").splitlines()[9])

        # Marker and date in one call: the row changes once, not twice.
        both = self.invoke("apply_task_edit", {
            "path": str(path), "line": 9,
            "expectedText": "ship the table \N{CALENDAR} 2026-12-25",
            "expectedRevision": cleared["revision"], "done": True, "due": "2026-12-30"})["result"]
        self.assertEqual(both["status"], "saved")
        self.assertIn("- [x] ship the table \N{CALENDAR} 2026-12-30", path.read_text(encoding="utf-8"))

    def test_task_edit_rejects_bad_dates_plain_lines_and_a_stale_version(self):
        path = self.vault / "Alpha.md"
        read = self.invoke("read_file", {"path": str(path)})["result"]
        bad = self.invoke("apply_task_edit", {"path": str(path), "line": 9,
                                             "expectedText": "ship the table \N{CALENDAR} 2026-12-11",
                                             "expectedRevision": read["revision"], "done": None,
                                             "due": "soon"})
        self.assertFalse(bad["ok"])
        self.assertIn("Not a date", bad["error"])

        plain = self.invoke("apply_task_edit", {"path": str(path), "line": 7,
                                               "expectedText": None, "expectedRevision": read["revision"],
                                               "done": None, "due": "2026-12-11"})["result"]
        self.assertEqual(plain["status"], "stale")
        self.assertIn("not a task", plain["message"])

        rewritten = self.invoke("write_file", {"path": str(path), "content": "# Alpha\n\nrewritten\n"})["result"]
        contested = self.invoke("apply_task_edit", {"path": str(path), "line": 1,
                                                   "expectedText": None, "expectedRevision": read["revision"],
                                                   "done": True, "due": None})["result"]
        self.assertEqual(contested["status"], "conflict")
        self.assertEqual(contested["revision"], rewritten["revision"])
        self.assertEqual(path.read_text(encoding="utf-8"), "# Alpha\n\nrewritten\n")

    def test_task_edit_keeps_crlf_and_a_missing_final_newline(self):
        path = self.vault / "Crlf.md"
        path.write_text("---\r\nstatus: doing\r\n---\r\n- [ ] ship \r\nno final newline", newline="")
        read = self.invoke("read_file", {"path": str(path)})["result"]
        self.assertEqual(read["eol"], "crlf")
        self.assertEqual(read["final_newline"], False)
        ticked = self.invoke("apply_task_edit", {"path": str(path), "line": 4,
                                                 "expectedText": "ship", "expectedRevision": read["revision"],
                                                 "done": True, "due": None})["result"]
        self.assertEqual(ticked["status"], "saved")
        self.assertEqual(path.read_bytes(),
                         b"---\r\nstatus: doing\r\n---\r\n- [x] ship \r\nno final newline")

    def test_save_attachment_lands_beside_the_note(self):
        png = b"\x89PNG\r\n\x1a\n" + b"zephyr pixels"
        note = str(self.vault / "Alpha.md")
        saved = self.invoke("save_attachment", {"note": note, "name": "screenshot.png",
                                               "data": base64.b64encode(png).decode("ascii")})
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["result"]["mime"], "image/png")
        self.assertTrue(saved["result"]["rel"].startswith(".attachments/"))
        stored = Path(saved["result"]["path"])
        self.assertTrue(stored.is_file())
        self.assertEqual(stored.read_bytes(), png)
        # A second paste in the same second must not overwrite the first.
        second = self.invoke("save_attachment", {"note": note, "name": "screenshot.png",
                                                "data": base64.b64encode(png).decode("ascii")})
        self.assertEqual(Path(second["result"]["path"]), stored.with_name(stored.stem + "-1.png"))
        self.assertEqual(stored.read_bytes(), png)
        # Attachments are not notes: they stay out of the tree and the index.
        names = {entry["name"] for entry in self.invoke("list_dir", {"dir": str(self.vault)})["result"]}
        self.assertNotIn(self.harness.ATTACHMENT_DIR, names)

    def test_attachment_limits_and_rejections(self):
        empty = self.invoke("save_attachment", {"note": str(self.vault / "Alpha.md"),
                                               "data": ""})
        self.assertFalse(empty["ok"])
        self.assertIn("Nothing to save", empty["error"])
        junk = self.invoke("save_attachment", {"note": str(self.vault / "Alpha.md"),
                                              "data": "not base64!!"})
        self.assertFalse(junk["ok"])
        self.assertIn("Not base64", junk["error"])
        huge = self.invoke("save_attachment", {"note": str(self.vault / "Alpha.md"),
                                              "data": base64.b64encode(b"x" * (self.harness.MAX_ATTACHMENT_BYTES + 1)).decode("ascii")})
        self.assertFalse(huge["ok"])
        self.assertIn("max", huge["error"])
        outside = self.invoke("save_attachment", {"note": "/tmp/elsewhere.md",
                                                 "data": base64.b64encode(b"hi").decode("ascii")})
        self.assertFalse(outside["ok"])
        self.assertIn("outside the open vault", outside["error"])

    def test_read_asset_returns_base64_and_mime(self):
        png = b"\x89PNG\r\n\x1a\n" + b"zephyr pixels"
        stored = self.vault / ".attachments" / "shot.png"
        stored.parent.mkdir(exist_ok=True)
        stored.write_bytes(png)
        asset = self.invoke("read_asset", {"path": str(stored)})
        self.assertTrue(asset["ok"])
        self.assertEqual(asset["result"]["mime"], "image/png")
        self.assertEqual(base64.b64decode(asset["result"]["data"]), png)
        big = self.vault / ".attachments" / "big.bin"
        big.write_bytes(b"z" * (self.harness.MAX_ASSET_BYTES + 1))
        refused = self.invoke("read_asset", {"path": str(big)})
        self.assertFalse(refused["ok"])
        self.assertIn("max", refused["error"])
        outside = self.invoke("read_asset", {"path": "/etc/hostname"})
        self.assertFalse(outside["ok"])
        self.assertIn("outside the open vault", outside["error"])

    def test_graph_seed_tick_and_stop_mirror_the_backend(self):
        seed = self.invoke("graph_seed", {"nodes": ["a", "b", "c"], "edges": [0, 1, 1, 2]})
        self.assertTrue(seed["ok"])
        self.assertEqual(len(seed["result"]["positions"]), 6)
        self.assertLess(seed["result"]["alpha"], 1.0)
        held = self.invoke("graph_tick", {"hold": [1, 5.0, 7.0]})
        self.assertEqual(held["result"]["positions"][2], 5.0)
        self.assertEqual(held["result"]["positions"][3], 7.0)
        self.assertGreater(held["result"]["alpha"], 0.11)
        wild = self.invoke("graph_tick", {"hold": [99, 1.0, 2.0]})
        self.assertTrue(wild["ok"], wild.get("error"))   # an index nobody has is ignored
        self.assertTrue(self.invoke("graph_stop")["ok"])
        stopped = self.invoke("graph_tick", {})
        self.assertFalse(stopped["ok"])
        self.assertIn("No graph is running", stopped["error"])

    def test_graph_seed_keeps_the_positions_the_canvas_already_has(self):
        # An index refresh must nudge the layout, not scatter it back to the spiral.
        seed = self.invoke("graph_seed", {"nodes": ["a", "b"], "edges": [0, 1],
                                         "positions": [100.0, 200.0, 120.0, 210.0]})
        positions = seed["result"]["positions"]
        self.assertLess(abs(positions[0] - 100.0), 15.0)
        self.assertLess(abs(positions[1] - 200.0), 15.0)
        short = self.invoke("graph_seed", {"nodes": ["a", "b"], "edges": [0, 1],
                                          "positions": [1.0, 2.0]})
        self.assertNotEqual(short["result"]["positions"][0], 1.0)

    def test_graph_seed_bounds_mirror_lib_rs(self):
        too_many = self.invoke("graph_seed", {"nodes": [f"n{i}" for i in range(self.harness.MAX_GRAPH_NODES + 1)],
                                       "edges": []})
        self.assertFalse(too_many["ok"])
        self.assertIn(str(self.harness.MAX_GRAPH_NODES), too_many["error"])
        odd_edge = self.invoke("graph_seed", {"nodes": ["a", "b"], "edges": [0, 1, 1]})
        # lib.rs walks edges in pairs and drops the lone trailing index.
        self.assertTrue(odd_edge["ok"])
        self.assertEqual(len(odd_edge["result"]["positions"]), 4)
        empty = self.invoke("graph_seed", {"nodes": [], "edges": []})
        self.assertEqual(empty["result"]["positions"], [])
        self.assertEqual(empty["result"]["alpha"], 0.0)

    def test_repulsion_stays_local_to_nearby_nodes(self):
        # The spatial hash reads neighbouring cells only, so a node three cells
        # away is never pushed; it feels the anchor, which nudges it by ~1px.
        seed = self.invoke("graph_seed", {"nodes": ["a", "b", "far"], "edges": [],
                                         "positions": [0.0, 0.0, 30.0, 0.0, 600.0, 0.0]})
        self.assertTrue(seed["ok"], seed.get("error"))
        pos = seed["result"]["positions"]
        self.assertLess(pos[0], -1.0)                 # pushed away from its neighbour
        self.assertGreater(pos[2], 30.0)
        self.assertLess(abs(pos[4] - 600.0), 2.0)     # the distant node barely moved

    def test_watch_vault_is_a_no_op_for_the_same_root(self):
        first = self.invoke("watch_vault", {"root": str(self.vault)})
        self.assertTrue(first["ok"])
        self.assertEqual(self.harness.state["watched"], str(self.vault))
        self.assertTrue(self.invoke("watch_vault", {"root": str(self.vault)})["ok"])
        outside = self.invoke("watch_vault", {"root": "/tmp"})
        self.assertFalse(outside["ok"])
        self.assertIn("outside the open vault", outside["error"])


if __name__ == "__main__":
    unittest.main()
