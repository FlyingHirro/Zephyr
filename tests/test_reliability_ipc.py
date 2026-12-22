"""The reliability review's backend promises, driven through the Rust dev server.

These are the claims a frontend test cannot see: the recovery journal mirrors the
vault's own layout (so `Projects/Gamma.md` and `Projects-Gamma.md` keep separate
drafts), a journal failure is told to the user instead of swallowed, a save of a
vanished file still keeps its draft, a new canvas is validated before it is written,
and the window-close guard only waves through a close the page authorised.

Run: python tests/test_reliability_ipc.py   (or: python -m unittest discover -s tests)
"""
import json
import os
import tempfile
import time
import unittest
from pathlib import Path

from devserver import DevServerCase

ROOT = Path(__file__).resolve().parents[1]


class ReliabilityMirrorTest(DevServerCase):
    def setUp(self):
        self.vault = Path(tempfile.mkdtemp(prefix="zephyr-reliability-"))
        (self.vault / "Alpha.md").write_text("# Alpha\n\n- [ ] buy milk\n", encoding="utf-8")
        (self.vault / "Beta.md").write_text("# Beta\n", encoding="utf-8")
        # The freshness probe counts a file stamped in the same millisecond as the scan
        # as stale, so the fixtures must be clearly older than any scan here.
        old = time.time() - 1.0
        for path in self.vault.iterdir():
            os.utime(path, (old, old))
        self.serve(self.vault)


    def test_recovery_drafts_mirror_the_vault_layout(self):
        # `Projects/Gamma.md` and `Projects-Gamma.md` are two documents. Flattening the
        # journal path gave them one entry, so saving one dropped the other's draft.
        (self.vault / "Projects").mkdir()
        (self.vault / "Projects" / "Gamma.md").write_text("nested\n", encoding="utf-8")
        (self.vault / "Projects-Gamma.md").write_text("flat\n", encoding="utf-8")
        nested = self.invoke("write_file", {"path": str(self.vault / "Projects" / "Gamma.md"),
                                            "content": "nested draft\n", "expectedRevision": "no-such"})
        flat = self.invoke("write_file", {"path": str(self.vault / "Projects-Gamma.md"),
                                          "content": "flat draft\n", "expectedRevision": "no-such"})
        self.assertEqual(nested["result"]["status"], "conflict")
        self.assertEqual(flat["result"]["status"], "conflict")
        listed = self.invoke("journal_list")["result"]
        self.assertEqual(len(listed), 2, f"one entry swallowed the other: {listed}")
        self.assertEqual({e["content"] for e in listed}, {"nested draft\n", "flat draft\n"})

        # B91: a save retires an entry only when it lands the entry's own
        # bytes — saving the flat note's other text keeps its draft.
        saved = self.invoke("write_file", {"path": str(self.vault / "Projects-Gamma.md"),
                                           "content": "flat draft\n"})
        self.assertEqual(saved["result"]["status"], "saved")
        left = self.invoke("journal_list")["result"]
        self.assertEqual([e["content"] for e in left], ["nested draft\n"],
                         "saving one note cleared the other's recovery draft")

    def test_a_vanished_file_still_keeps_its_draft(self):
        note = self.vault / "Alpha.md"
        note.unlink()
        gone = self.invoke("write_file", {"path": str(note), "content": "my draft\n",
                                          "expectedRevision": "whatever"})
        self.assertEqual(gone["result"]["status"], "missing")
        self.assertIn(".zephyr-journal", gone["result"]["message"],
                      "the answer never said where the draft went")
        kept = self.invoke("journal_read", {"path": str(note)})["result"]
        self.assertIsNotNone(kept, "the draft was thrown away")
        self.assertEqual(kept["content"], "my draft\n")

    def test_a_journal_failure_is_told_to_the_user(self):
        # The entry's own path is a directory, so nothing can be written there.
        (self.vault / ".zephyr-journal" / "Alpha.md.zjournal").mkdir(parents=True)
        clash = self.invoke("write_file", {"path": str(self.vault / "Alpha.md"),
                                           "content": "mine\n", "expectedRevision": "no-such"})
        self.assertEqual(clash["result"]["status"], "conflict")
        self.assertIn("recovery copy failed", clash["result"]["message"],
                      "a swallowed journal error: " + clash["result"]["message"])

    def test_journal_save_keeps_a_draft_and_says_when_it_cannot(self):
        alpha = str(self.vault / "Alpha.md")
        ok = self.invoke("journal_save", {"path": alpha, "content": "kept on purpose\n",
                                          "message": "before the move"})
        self.assertEqual(ok["result"]["status"], "ok")
        entry = self.invoke("journal_read", {"path": alpha})["result"]
        self.assertEqual(entry["content"], "kept on purpose\n")
        big = self.invoke("journal_save", {"path": alpha, "content": "x" * 4_000_001})
        self.assertEqual(big["result"]["status"], "blocked")
        self.assertIn("too big to journal", big["result"]["message"])
        # A draft outside the vault is refused, not written somewhere random.
        outside = self.invoke("journal_save", {"path": "/tmp/definitely-outside.md",
                                               "content": "nope\n"})
        self.assertFalse(outside["ok"], "a path outside the vault was journaled")

    def test_create_canvas_refuses_a_board_zephyr_cannot_reopen(self):
        board = str(self.vault / "Board.canvas")
        dangling = {"canvas": "1.0", "meta": {"title": "mine"},
                    "nodes": [{"id": "a", "type": "text", "x": 0, "y": 0,
                               "width": 80, "height": 40, "text": "hi"}],
                    "edges": [{"id": "e", "fromNode": "a", "toNode": "ghost"}]}
        refused = self.invoke("create_canvas", {"path": board, "doc": dangling})
        self.assertFalse(refused["ok"], "an invalid board was written")
        self.assertFalse((self.vault / "Board.canvas").exists())
        good = {"canvas": "1.0", "meta": {"title": "mine"},
                "nodes": [{"id": "a", "type": "text", "x": 0, "y": 0,
                           "width": 80, "height": 40, "text": "hi"}],
                "edges": []}
        made = self.invoke("create_canvas", {"path": board, "doc": good})
        self.assertTrue(made["ok"], made.get("error"))
        written = json.loads((self.vault / "Board.canvas").read_text(encoding="utf-8"))
        self.assertEqual(written["meta"], {"title": "mine"}, "document metadata was dropped")
        reopened = self.invoke("read_canvas", {"path": board})
        self.assertTrue(reopened["ok"], reopened.get("error"))
        again = self.invoke("create_canvas", {"path": board, "doc": good})
        self.assertFalse(again["ok"], "a second create overwrote the first")

    def test_a_close_only_slips_past_when_the_page_authorised_it(self):
        self.assertTrue(self.invoke("close_requested")["result"]["prevented"],
                        "the first close request was waved through")
        self.assertEqual(self.server.state()["close_state"], "waiting")
        # The page cancelled its dialog: the next request is deferred too, not waved
        # through the way a stale boolean used to do.
        self.invoke("close_cancel")
        self.assertEqual(self.server.state()["close_state"], "idle")
        self.assertTrue(self.invoke("close_requested")["result"]["prevented"],
                        "a cancelled close left the next request unprotected")
        # Only a close the page resolved goes through.
        self.invoke("close_window")
        self.assertEqual(self.server.state()["close_state"], "authorized")
        self.assertFalse(self.invoke("close_requested")["result"]["prevented"])

    def test_the_read_delay_hook_slows_reads_only(self):
        # Browser tests depend on this to watch what happens while a document loads.
        self.invoke("harness_delay", {"ms": 150})
        started = time.monotonic()
        self.invoke("read_file", {"path": str(self.vault / "Alpha.md")})
        self.assertGreaterEqual(time.monotonic() - started, 0.14)
        self.invoke("harness_delay", {"ms": 0})
        started = time.monotonic()
        self.invoke("file_state", {"path": str(self.vault / "Alpha.md")})
        self.assertLess(time.monotonic() - started, 0.14)


if __name__ == "__main__":
    unittest.main()
