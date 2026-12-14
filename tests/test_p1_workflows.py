"""The P1 workflow checks, in a real browser against the dev IPC harness.

Each class is one "Done when" line of ZEPHYR_RELIABILITY_REVAMP.md, P1. Shares the
throwaway-vault harness of tests/test_note_switch.py. Needs playwright plus Chromium.

Run: python tests/test_p1_workflows.py   (or: python -m unittest discover -s tests)
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_note_switch import BrowserHarness  # noqa: E402


class LinkResolutionTest(BrowserHarness):
    """P1.1: every spelling of a link finds the existing note; the root note wins
    a bare name; an ambiguous name asks instead of guessing."""

    FILES = {
        "Hub.md": (b"[[Projects/Gamma]] [[Projects/Gamma.md]] [[Projects/Gamma#Plan|Work]] "
                   b"[[Gamma]] [[Plan]]\n"),
        "Gamma.md": b"root gamma\n",
        "Projects/Gamma.md": b"project gamma\n\n## Plan\n\nsteps\n",
        "Projects/Plan.md": b"project plan\n",
        "Archive/Plan.md": b"archived plan\n",
    }

    def open_hub_preview(self, page, expect):
        self.jump(page, "Hub")
        expect(self.editor(page)).to_have_value(self.FILES["Hub.md"].decode())
        page.click("#toggle-preview")
        expect(page.locator("#preview .wikilink")).to_have_count(5)

    def test_every_spelling_opens_the_existing_note(self):
        def body(page, root, expect):
            for i, wanted in [(0, "project gamma"), (1, "project gamma"), (2, "project gamma"),
                              (3, "root gamma")]:
                self.open_hub_preview(page, expect)
                page.locator("#preview .wikilink").nth(i).click()
                expect(page.locator("#preview")).to_contain_text(wanted)
                # Nothing was created: the link found the note that was already there.
                self.assertFalse((root / "Projects" / "Gamma.md.md").exists())
                self.assertEqual(sorted(p.name for p in root.rglob("*.md")),
                                 ["Gamma.md", "Gamma.md", "Hub.md", "Plan.md", "Plan.md"])
                page.click("#toggle-preview")   # back to the editor for the next round

        self.run_page(self.FILES, body)

    def test_an_ambiguous_name_offers_a_picker(self):
        def body(page, root, expect):
            self.open_hub_preview(page, expect)
            page.locator("#preview .wikilink").nth(4).click()
            expect(page.locator("#modal-title")).to_have_text("Which note?")
            page.locator("#modal-extra button", has_text="Projects/Plan.md").click()
            expect(page.locator("#preview")).to_contain_text("project plan")

        self.run_page(self.FILES, body)


class RenameTest(BrowserHarness):
    """P1.1: renaming to "Release 1.2" makes "Release 1.2.md", which stays in the
    tree, reopens, and leaves nothing at the old path."""

    def test_a_dotted_title_stays_a_note(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("alpha body\n")
            page.click("#rename-file")
            page.fill("#rename-input", "Release 1.2")
            page.press("#rename-input", "Enter")
            expect(page.locator("#current-file")).to_have_text("Release 1.2")
            expect(page.locator(".tree-name", has_text="Release 1.2")).to_have_count(1)
            self.assertTrue((root / "Release 1.2.md").is_file())
            self.assertFalse((root / "Alpha.md").exists())
            self.assertFalse((root / "Release 1.2").exists())
            # Reopening from the tree reads the same bytes back.
            self.jump(page, "Beta")
            self.jump(page, "Release 1.2")
            expect(self.editor(page)).to_have_value("alpha body\n")

        self.run_page({"Alpha.md": b"alpha body\n", "Beta.md": b"[[Alpha]]\n"}, body)

    def test_a_note_cannot_be_renamed_into_a_canvas(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.click("#rename-file")
            page.fill("#rename-input", "Board.canvas")
            page.press("#rename-input", "Enter")
            expect(page.locator("#modal-body")).to_contain_text("cannot become a canvas")
            self.assertTrue((root / "Alpha.md").is_file())
            self.assertFalse((root / "Board.canvas").exists())

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class ExternalChangeTest(BrowserHarness):
    """P1.2: outside renames, swaps and late answers converge on the real file set
    without a restart. The harness has no watcher, so this is the fallback poll
    finding them; Rust's watcher only makes it sooner."""

    def tree(self, page):
        return sorted(t.strip() for t in page.locator(".tree-name").all_inner_texts())

    def test_a_rename_that_keeps_the_mtime_reaches_the_tree(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            (root / "Alpha.md").rename(root / "Renamed.md")     # same mtime, same count
            page.clock.run_for(16000)
            expect(page.locator(".tree-name", has_text="Renamed")).to_have_count(1)
            self.assertEqual(self.tree(page), ["Beta", "Renamed"])

        self.run_page({"Alpha.md": b"a\n", "Beta.md": b"b\n"}, body,
                      before=lambda page: page.clock.install())

    def test_a_delete_plus_a_create_reaches_the_tree(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            (root / "Alpha.md").unlink()
            (root / "Gamma.md").write_bytes(b"g\n")
            page.clock.run_for(16000)
            expect(page.locator(".tree-name", has_text="Gamma")).to_have_count(1)
            self.assertEqual(self.tree(page), ["Beta", "Gamma"])

        self.run_page({"Alpha.md": b"a\n", "Beta.md": b"b\n"}, body,
                      before=lambda page: page.clock.install())

    def test_a_change_seen_while_a_dialog_is_open_lands_when_it_closes(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            page.click("#new-note")                       # a dialog is open
            expect(page.locator("#modal")).to_be_visible()
            (root / "Alpha.md").rename(root / "Renamed.md")
            page.clock.run_for(16000)                     # the poll fires under the dialog
            self.assertEqual(self.tree(page), ["Alpha"], "the tree changed under an open dialog")
            page.click("#modal-cancel")
            page.clock.run_for(1000)
            expect(page.locator(".tree-name", has_text="Renamed")).to_have_count(1)

        self.run_page({"Alpha.md": b"a\n"}, body, before=lambda page: page.clock.install())

    def test_a_late_answer_from_the_old_vault_never_fills_the_new_one(self):
        import tempfile

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            other = Path(tempfile.mkdtemp(prefix="zephyr-b-")).resolve()
            (other / "OnlyInB.md").write_bytes(b"b\n")
            # Vault A's next index answer is slow. A save asks for it (the index is
            # refreshed after every save), then the user switches to vault B before
            # it arrives.
            self.jump(page, "Alpha")
            expect(self.editor(page)).to_have_value("a\n")
            page.evaluate("(a) => window.__TAURI__.core.invoke('harness_delay', a)",
                          {"ms": 1500, "commands": ["vault_index", "list_canvas"], "roots": [str(root)]})
            page.fill("#editor", "a, edited\n")
            page.clock.run_for(1000)             # the autosave lands
            expect(self.badge(page)).to_contain_text("Saved")
            page.clock.run_for(1000)             # the index refresh for vault A is asked for
            self.server.VAULT = other
            page.click("#open-folder")
            expect(page.locator(".tree-name", has_text="OnlyInB")).to_have_count(1)
            page.wait_for_timeout(2500)          # A's late answer has arrived by now
            self.assertEqual(self.tree(page), ["OnlyInB"])
            expect(page.locator("#modal")).to_be_hidden()

        self.run_page({"Alpha.md": b"a\n"}, body, before=lambda page: page.clock.install())


class DatabaseViewTest(BrowserHarness):
    """P1.3: the table filters while you type, lists real folders, opens notes in
    the editor, sorts numbers as numbers, and asks once when the backend fails."""

    FILES = {
        "Alpha.md": b"---\nrank: 10\n---\nalpha\n",
        "Projects/Beta.md": b"---\nrank: 2\n---\nbeta body\n",
        "Projects/Sub/Delta.md": b"delta\n",
        "Gamma.md": b"---\nrank: x\n---\ngamma\n",
    }

    def open_table(self, page, expect):
        expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
        page.click("#toggle-table")
        expect(page.locator(".table-count")).to_contain_text("notes")

    def names(self, page):
        return [t.strip() for t in page.locator(".table-row:not(.head) .table-cell.name b").all_inner_texts()]

    def test_typing_in_the_filter_keeps_the_focus(self):
        def body(page, root, expect):
            self.open_table(page, expect)
            page.click(".table-filter")
            page.keyboard.type("Beta")            # no refocusing between letters
            expect(page.locator(".table-filter")).to_have_value("Beta")
            self.assertTrue(page.evaluate("document.activeElement.classList.contains('table-filter')"))
            self.assertEqual(self.names(page), ["Beta.md"])
            expect(page.locator(".table-count")).to_have_text("1 of 4 notes")

        self.run_page(self.FILES, body)

    def test_a_folder_lists_its_descendants_and_the_root_has_a_label(self):
        def body(page, root, expect):
            self.open_table(page, expect)
            chips = [t.strip() for t in page.locator(".table-folders .chip-btn").all_inner_texts()]
            self.assertEqual(chips, ["Whole vault", "Projects", "Projects / Sub"])
            page.locator(".table-folders .chip-btn", has_text="Projects").first.click()
            expect(page.locator(".table-count")).to_have_text("2 notes")
            self.assertEqual(sorted(self.names(page)), ["Beta.md", "Delta.md"])

        self.run_page(self.FILES, body)

    def test_opening_a_row_shows_its_editor_and_the_table_comes_back_as_it_was(self):
        def body(page, root, expect):
            self.open_table(page, expect)
            page.click(".table-filter")
            page.keyboard.type("beta")
            page.locator(".table-row:not(.head)").first.click()
            expect(self.editor(page)).to_be_visible()
            expect(self.editor(page)).to_have_value("---\nrank: 2\n---\nbeta body\n")
            expect(page.locator("#table-view")).to_be_hidden()
            page.click("#toggle-table")
            expect(page.locator(".table-filter")).to_have_value("beta")
            self.assertEqual(self.names(page), ["Beta.md"])

        self.run_page(self.FILES, body)

    def test_a_numeric_column_sorts_as_numbers_with_empties_last(self):
        files = {"A.md": b"---\nrank: 10\n---\n", "B.md": b"---\nrank: 2\n---\n", "C.md": b"no rank\n"}

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="A")).to_have_count(1)
            page.click("#toggle-table")
            expect(page.locator(".table-count")).to_have_text("3 notes")
            page.locator(".table-sort .chip-btn", has_text="rank").click()
            self.assertEqual(self.names(page), ["B.md", "A.md", "C.md"])
            page.locator(".table-sort .chip-btn", has_text="rank").click()
            self.assertEqual(self.names(page), ["A.md", "B.md", "C.md"])

        self.run_page(files, body)

    def test_a_failed_load_asks_once_until_retry(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            page.evaluate("() => window.__TAURI__.core.invoke('harness_fail', "
                          "{commands: ['get_folder_metadata'], times: 1})")
            page.click("#toggle-table")
            expect(page.locator(".table-failed")).to_be_visible()
            page.wait_for_timeout(1500)
            asked = [c for c, _ in calls if c == "get_folder_metadata"]
            self.assertEqual(len(asked), 1, "a failed load asked again on its own")
            page.locator(".table-failed .chip-btn", has_text="Retry").click()
            expect(page.locator(".table-count")).to_have_text("4 notes")
            self.assertEqual(len([c for c, _ in calls if c == "get_folder_metadata"]), 2)

        calls = []
        original = self.run_page

        def capture(files, fn):
            # run_page returns the recorded calls only at the end; watch live instead.
            def wrapped(page, root, expect):
                page.on("request", lambda req: calls.append((req.url.rsplit("/", 1)[-1], None))
                        if "/ipc/" in req.url else None)
                fn(page, root, expect)
            return original(files, wrapped)

        capture(self.FILES, body)


class BoardDateTest(BrowserHarness):
    """P1.4: board moves set the box and the date together, on the user's local
    calendar day, near midnight on both sides of UTC; a card dropped back into its
    own column changes nothing."""

    TASKS = ("- [ ] Ship\n"
             "- [x] Finished \U0001F4C5 2026-12-10\n"
             "- [ ] Tomorrow \U0001F4C5 {tomorrow}\n")

    def drag(self, page, text, column):
        card = page.locator(".board-card", has_text=text)
        card.drag_to(page.locator(f".board-col[data-col='{column}']"))

    def wait_for(self, page, path, wanted):
        for _ in range(60):
            if path.read_text(encoding="utf-8") == wanted:
                return
            page.wait_for_timeout(100)
        self.assertEqual(path.read_text(encoding="utf-8"), wanted)

    def check_zone(self, zone, instant, today, tomorrow):
        tasks = self.TASKS.format(tomorrow=tomorrow).encode()

        def body(page, root, expect):
            path = root / "Tasks.md"
            expect(page.locator(".tree-name", has_text="Tasks")).to_have_count(1)
            page.click("#toggle-board")
            # The board's own label names the local day, not the UTC one.
            expect(page.locator(".board-bar")).to_contain_text(today)
            # Dropping "Tomorrow" back into Upcoming changes nothing.
            self.drag(page, "Tomorrow", "upcoming")
            page.wait_for_timeout(400)
            self.assertEqual(path.read_bytes(), tasks)
            # Today dates an open task today ...
            self.drag(page, "Ship", "today")
            expected = tasks.decode().replace("- [ ] Ship\n", f"- [ ] Ship \U0001F4C5 {today}\n")
            self.wait_for(page, path, expected)
            # ... and reopens a finished one with today's date, in one edit.
            expect(page.locator(".board-col[data-col='done'] .board-card", has_text="Finished")).to_have_count(1)
            self.drag(page, "Finished", "today")
            expected = expected.replace("- [x] Finished \U0001F4C5 2026-12-10", f"- [ ] Finished \U0001F4C5 {today}")
            self.wait_for(page, path, expected)
            expect(page.locator(".board-col[data-col='today'] .board-card", has_text="Finished")).to_have_count(1)
            # Done ticks it and keeps the date.
            self.drag(page, "Ship", "done")
            self.wait_for(page, path, expected.replace("- [ ] Ship", "- [x] Ship"))

        self.run_page({"Tasks.md": tasks}, body,
                      before=lambda page: page.clock.install(time=instant),
                      page_options={"timezone_id": zone})

    def test_utc_minus_8_at_half_past_eleven_at_night(self):
        # 2026-12-13T07:30Z is 23:30 on the 12th in Los Angeles.
        self.check_zone("America/Los_Angeles", "2026-12-13T07:30:00Z", "2026-12-12", "2026-12-13")

    def test_utc_plus_10_at_half_past_midnight(self):
        # 2026-12-12T14:30Z is 00:30 on the 13th in Brisbane.
        self.check_zone("Australia/Brisbane", "2026-12-12T14:30:00Z", "2026-12-13", "2026-12-14")


if __name__ == "__main__":
    unittest.main()
