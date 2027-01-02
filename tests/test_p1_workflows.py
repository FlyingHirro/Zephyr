"""The P1 workflow checks, in a real browser against the Rust dev server.

Each class is one "Done when" line of the P1 roadmap (the reliability roadmap,
removed in 70f5ffb; see git history). Shares the throwaway-vault harness of tests/test_note_switch.py. Needs playwright plus Chromium.

Run: python tests/test_p1_workflows.py   (or: python -m unittest discover -s tests)
"""
import json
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
        self.expect_text(page, self.FILES["Hub.md"].decode())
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
            page.locator("#modal button", has_text="Projects/Plan.md").click()
            expect(page.locator("#preview")).to_contain_text("project plan")

        self.run_page(self.FILES, body)


class UnresolvedLinkTest(BrowserHarness):
    """B121: a wikilink to a note that does not exist is marked, so it does not
    look like one that does. The link table the preview resolves through decides."""

    FILES = {
        "Hub.md": b"[[Gamma]] and [[Nowhere]]\n",
        "Gamma.md": b"gamma body\n",
    }

    def test_unresolved_link_is_marked(self):
        def body(page, root, expect):
            self.jump(page, "Hub")
            page.click("#toggle-preview")
            links = page.locator("#preview .wikilink")
            expect(links).to_have_count(2)
            assert "unresolved" not in (links.nth(0).get_attribute("class") or "")
            assert "unresolved" in (links.nth(1).get_attribute("class") or "")

        self.run_page(self.FILES, body)


class UnresolvedClickCreatesTheRightNote(BrowserHarness):
    """B131: clicking a link whose name needs cleaning creates the note the
    link can then find; a name with __ stays one note instead of inventing a
    folder; an embed is text, not a link that offers to create a note."""

    FILES = {
        "Hub.md": b"[[What is Rust?]] [[My __strong init__]] ![[photo.png]]\n",
    }

    def test_a_cleaned_name_creates_the_note_the_link_finds(self):
        def body(page, root, expect):
            self.jump(page, "Hub")
            page.click("#toggle-preview")
            # The embed is text, not a link: two wikilinks, not three.
            links = page.locator("#preview .wikilink")
            expect(links).to_have_count(2)
            # The __ name kept its underscores: no bold markup in the note
            # it names.
            self.assertEqual(links.nth(1).get_attribute("data-note"), "My __strong init__")

            # Clicking it creates the note with the ? cleaned away...
            links.nth(0).click()
            expect(page.locator(".tree-name", has_text="What is Rust")).to_have_count(1)
            self.assertTrue((root / "What is Rust.md").is_file())
            # ...and the link now resolves, so a second click opens it instead
            # of failing on "already exists".
            self.jump(page, "Hub")
            links = page.locator("#preview .wikilink")
            expect(links).to_have_count(2)
            assert "unresolved" not in (links.nth(0).get_attribute("class") or "")
            # Nothing else was invented: no folder from the bold markup, no
            # note from the embed.
            self.assertFalse((root / "My strong").exists())
            self.assertFalse((root / "photo.png.md").exists())
            self.assertEqual(sorted(p.name for p in root.rglob("*.md")),
                             ["Hub.md", "What is Rust.md"])

        self.run_page(self.FILES, body)


class RenameTest(BrowserHarness):
    """P1.1: renaming to "Release 1.2" makes "Release 1.2.md", which stays in the
    tree, reopens, and leaves nothing at the old path."""

    def test_a_dotted_title_stays_a_note(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "alpha body\n")
            self.act(page, "rename-file")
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
            self.expect_text(page, "alpha body\n")

        self.run_page({"Alpha.md": b"alpha body\n", "Beta.md": b"[[Alpha]]\n"}, body)

    def test_a_note_cannot_be_renamed_into_a_canvas(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.act(page, "rename-file")
            page.fill("#rename-input", "Board.canvas")
            page.press("#rename-input", "Enter")
            expect(page.locator("#modal-body")).to_contain_text("cannot become a canvas")
            self.assertTrue((root / "Alpha.md").is_file())
            self.assertFalse((root / "Board.canvas").exists())

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class ExternalChangeTest(BrowserHarness):
    """P1.2: outside renames, swaps and late answers converge on the real file set
    without a restart. The dev server's watcher has no event channel to the page,
    so this is the fallback poll finding them; in the app the watcher makes it sooner."""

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
            self.expect_text(page, "a\n")
            page.evaluate("(a) => window.__TAURI__.core.invoke('harness_delay', a)",
                          {"ms": 1500, "commands": ["vault_index", "vault_index_delta", "list_canvas"],
                           "roots": [str(root)]})
            page.fill("#editor", "a, edited\n")
            page.clock.run_for(1000)             # the autosave lands
            expect(self.badge(page)).to_contain_text("Saved")
            page.clock.run_for(1000)             # the index refresh for vault A is asked for
            self.server.set_vault(other)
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
            self.expect_text(page, "---\nrank: 2\n---\nbeta body\n")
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
            # The date shows once, in the card's footer, not again in its text.
            card = page.locator(".board-card", has_text="Tomorrow")
            expect(card.locator(".board-card-text")).to_have_text("Tomorrow")
            expect(card.locator(".board-due")).to_have_text(f"\U0001F4C5 {tomorrow}")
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


HEADER_METRICS = """() => {
  const r = (n) => n.getBoundingClientRect();
  const shown = (n) => n && getComputedStyle(n).display !== 'none' && r(n).width > 0;
  const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const head = document.getElementById('editor-header');
  const title = document.getElementById('current-file');
  const save = document.getElementById('save-state');
  const acts = [...document.querySelectorAll('#editor-header .editor-actions .icon-btn')].filter(shown);
  const misses = [];
  for (const b of acts) {
    const x = r(b);
    const hit = document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2);
    if (!hit || !(b === hit || b.contains(hit))) misses.push(b.id + ' -> ' + (hit ? (hit.id || hit.className) : 'nothing'));
  }
  const ids = ['toggle-preview', 'toggle-find', 'toggle-outline', 'toggle-split', 'toggle-graph', 'toggle-table',
               'toggle-board', 'toggle-zen', 'pin-file', 'templates', 'rename-file', 'delete-file'];
  return {
    title: r(title).width, titleNeeds: title.scrollWidth,
    saveShown: shown(save) && save.textContent.length > 0, saveText: save.textContent,
    saveClipped: r(save).right > r(head).right + 0.5 || save.scrollWidth > save.clientWidth + 1,
    saveOverlaps: acts.filter((b) => overlap(r(save), r(b))).map((b) => b.id),
    titleOverlaps: acts.filter((b) => overlap(r(title), r(b))).map((b) => b.id),
    misses,
    hidden: ids.filter((id) => !shown(document.getElementById(id))),
    moreShown: shown(document.getElementById('more-actions')),
  };
}"""


class HeaderLayoutTest(BrowserHarness):
    """P1.5: with a real note open (long name, unsaved, a failed save, the widest
    side bars, larger text), every visible header button is the thing under its
    centre, the title keeps a usable width, the save state is whole and clear of the
    buttons, and every hidden action is in the "more" menu."""

    SIZES = [(760, 480), (1100, 720), (1280, 720), (1440, 900)]
    LONG = "Quarterly planning notes for the platform team, second draft"
    MIN_TITLE = 72

    def check_header(self, page, label):
        m = page.evaluate(HEADER_METRICS)
        where = f"{label}: {m}"
        self.assertEqual(m["misses"], [], where)
        self.assertGreaterEqual(m["title"], min(self.MIN_TITLE, m["titleNeeds"]), where)
        self.assertTrue(m["saveShown"], where)
        self.assertFalse(m["saveClipped"], where)
        self.assertEqual(m["saveOverlaps"], [], where)
        self.assertEqual(m["titleOverlaps"], [], where)
        if m["hidden"]:
            self.assertTrue(m["moreShown"], where)
            page.click("#more-actions")
            offered = page.eval_on_selector_all("#actions-menu .menu-item", "els => els.map(e => e.dataset.action)")
            self.assertEqual(offered, m["hidden"], f"{label}: the menu must list exactly the hidden actions")
            page.keyboard.press("Escape")
        else:
            self.assertFalse(m["moreShown"], where)
        return m

    def open_long_note(self, page, expect):
        self.jump(page, "Quarterly planning")
        expect(page.locator("#current-file")).to_have_text(self.LONG)

    def test_every_size_with_an_unsaved_long_note(self):
        def body(page, root, expect):
            self.open_long_note(page, expect)
            page.evaluate("() => window.__TAURI__.core.invoke('harness_delay', {ms: 60000, commands: ['write_file']})")
            page.fill("#editor", "typing, not saved yet")
            expect(self.badge(page)).to_contain_text("Unsaved")
            for w, h in self.SIZES:
                page.set_viewport_size({"width": w, "height": h})
                page.wait_for_timeout(150)
                self.check_header(page, f"{w}x{h} unsaved")

        self.run_page({f"{self.LONG}.md": b"body\n", "Other.md": b"x\n"}, body)

    def test_every_size_with_a_failed_save_and_the_widest_side_bars(self):
        def body(page, root, expect):
            self.open_long_note(page, expect)
            page.evaluate("() => window.__TAURI__.core.invoke('harness_fail', {commands: ['write_file'], times: 5})")
            page.fill("#editor", "this will not land")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("Save failed")
            page.click("#modal-cancel")
            expect(self.badge(page)).to_have_text("save failed — resolve")
            for w, h in self.SIZES:
                page.set_viewport_size({"width": w, "height": h})
                page.wait_for_timeout(150)
                self.check_header(page, f"{w}x{h} failed save")
            # Side bars dragged to their widest narrow the pane without the window
            # changing: the header follows the pane, not the window.
            page.set_viewport_size({"width": 1280, "height": 720})
            page.evaluate("() => { const s = document.documentElement.style;"
                          " s.setProperty('--sidebar-w', '420px'); s.setProperty('--panel-w', '460px'); }")
            page.wait_for_timeout(150)
            m = self.check_header(page, "1280x720, widest side bars")
            self.assertIn("rename-file", m["hidden"])

        self.run_page({f"{self.LONG}.md": b"body\n"}, body)

    def test_larger_text_still_fits(self):
        # Browser zoom at 125% is what "larger text" does to a page: the same window
        # holds 1/1.25 as many CSS pixels, drawn at 1.25 device pixels each. (The CSS
        # `zoom` property is not the same thing: media queries never see it.)
        def body(page, root, expect):
            self.open_long_note(page, expect)
            for w, h in self.SIZES:
                page.set_viewport_size({"width": round(w / 1.25), "height": round(h / 1.25)})
                page.wait_for_timeout(150)
                self.check_header(page, f"{w}x{h} window at 125%")

        self.run_page({f"{self.LONG}.md": b"body\n"}, body, page_options={"device_scale_factor": 1.25})

    def test_the_header_and_the_rows_work_from_the_keyboard(self):
        def body(page, root, expect):
            self.open_long_note(page, expect)
            page.set_viewport_size({"width": 1100, "height": 720})
            # The "more" menu: focus it, open it with Enter, walk to Rename, use it.
            page.focus("#more-actions")
            page.keyboard.press("Enter")
            expect(page.locator("#actions-menu")).to_be_visible()
            self.assertEqual(page.evaluate("document.activeElement.getAttribute('role')"), "menuitem")
            for _ in range(20):
                if page.evaluate("document.activeElement.dataset.action") == "rename-file":
                    break
                page.keyboard.press("ArrowDown")
            page.keyboard.press("Enter")
            expect(page.locator("#rename-input")).to_be_visible()
            page.keyboard.press("Escape")
            # Esc on the menu closes it and gives the focus back to its button.
            page.focus("#more-actions")
            page.keyboard.press("Enter")
            page.keyboard.press("Escape")
            expect(page.locator("#actions-menu")).to_be_hidden()
            self.assertEqual(page.evaluate("document.activeElement.id"), "more-actions")
            # A tree row is a tab stop and opens on Enter.
            row = page.locator(".tree-item", has_text="Other")
            self.assertEqual(row.get_attribute("role"), "button")
            row.focus()
            page.keyboard.press("Enter")
            expect(page.locator("#current-file")).to_have_text("Other")
            # Every icon-only control has a name a screen reader can say.
            unnamed = page.evaluate("() => [...document.querySelectorAll('button')].filter(b =>"
                                    " !b.textContent.trim() && !b.getAttribute('aria-label')).map(b => b.id)")
            self.assertEqual(unnamed, [])

        self.run_page({f"{self.LONG}.md": b"body\n", "Other.md": b"x\n"}, body)


class WideBoardTest(BrowserHarness):
    """P1.5: the board can take the whole window, and says when columns are off
    to the side."""

    def test_full_width_folds_the_side_bars_and_shows_every_column(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Tasks")).to_have_count(1)
            page.set_viewport_size({"width": 1100, "height": 720})
            page.keyboard.press("Control+Shift+g")
            expect(page.locator(".board-scroll-hint")).to_be_visible()
            page.locator(".board-bar .chip-btn", has_text="Full width").click()
            expect(page.locator("#sidebar")).to_be_hidden()
            expect(page.locator("#right-panel")).to_be_hidden()
            page.wait_for_timeout(150)
            fits = page.evaluate("() => { const g = document.querySelector('.board-grid');"
                                 " return g.scrollWidth <= document.getElementById('board-view').clientWidth + 1; }")
            self.assertTrue(fits, "five columns still do not fit at full width")
            page.keyboard.press("Escape")                     # back to the note: the bars return
            expect(page.locator("#sidebar")).to_be_visible()

        self.run_page({"Tasks.md": b"- [ ] one\n"}, body)


class EditorShortcutTest(BrowserHarness):
    """A Ctrl+Shift shortcut pressed in the editor acts once. The editor's own
    key handler and the page's both knew the letter, so each acted: bold wrapped
    twice, zen toggled on and straight back off, the theme skipped one."""

    def test_a_shortcut_in_the_editor_acts_once(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "word")
            page.click("#editor")
            page.keyboard.press("Control+a")
            page.keyboard.press("Control+Shift+b")
            self.expect_text(page, "**word**")
            seen["theme"] = page.evaluate("document.documentElement.className")
            page.keyboard.press("Control+Shift+t")                  # dark -> void, not past it
            seen["theme after"] = page.evaluate("document.documentElement.className")
            page.keyboard.press("Control+Shift+z")
            seen["zen"] = page.evaluate("document.body.classList.contains('zen')")

        self.run_page({"Alpha.md": b"word"}, body)
        self.assertEqual((seen["theme"], seen["theme after"]), ("", "void"))
        self.assertTrue(seen["zen"], "zen toggled twice: on and back off")


class PreviewTaskListTest(BrowserHarness):
    """A task in the preview shows its box, not a list bullet beside the box,
    and its words start where a plain item's words do."""

    MEASURE = """() => {
        const textLeft = (li) => {
            const node = [...li.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.getBoundingClientRect().left;
        };
        const task = document.querySelector('#preview li[data-line]');
        const plain = document.querySelector('#preview li:not([data-line])');
        return { bullet: getComputedStyle(task).listStyleType,
                 task: textLeft(task), plain: textLeft(plain) };
    }"""

    def test_a_task_item_has_a_box_and_no_bullet(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "List")
            page.click("#toggle-preview")
            expect(page.locator("#preview li[data-line] .task-box")).to_have_count(2)
            seen.update(page.evaluate(self.MEASURE))

        self.run_page({"List.md": b"- [ ] open task\n- [x] done task\n- plain item\n"}, body)
        self.assertEqual(seen["bullet"], "none")
        self.assertAlmostEqual(seen["task"], seen["plain"], delta=2, msg=seen)


class SelectionStaysInView(BrowserHarness):
    """B120: after about ten presses of the down arrow the selected row used to
    sit below the visible list. The palette and the switcher keep it in view."""

    FILES_20 = {f"Note {k:02d}.md": b"body\n" for k in range(20)}

    def test_the_switcher_keeps_the_selection_in_view(self):
        def body(page, root, expect):
            # The switcher needs the index; wait for the tree before asking.
            expect(page.locator(".tree-name")).to_have_count(20)
            page.keyboard.press("Control+k")
            expect(page.locator("#quick-switcher")).to_be_visible()
            for _ in range(15):
                page.keyboard.press("ArrowDown")
            page.wait_for_timeout(200)
            self.selected_in_view(page, expect, "#switcher-list")

        self.run_page(self.FILES_20, body)

    def test_the_palette_keeps_the_selection_in_view(self):
        def body(page, root, expect):
            page.keyboard.press("Control+Shift+K")
            expect(page.locator("#palette")).to_be_visible()
            for _ in range(15):
                page.keyboard.press("ArrowDown")
            page.wait_for_timeout(200)
            self.selected_in_view(page, expect, "#palette-list")

        self.run_page({"Alpha.md": b"body\n"}, body)

    def selected_in_view(self, page, expect, list_id):
        sel = page.locator(f"{list_id} .switch-item.selected")
        expect(sel).to_have_count(1)
        box = sel.bounding_box()
        list_box = page.locator(list_id).bounding_box()
        self.assertIsNotNone(box, "there is no selected row")
        self.assertGreaterEqual(box["y"], list_box["y"] - 1, "the selection is above the visible list")
        self.assertLessEqual(box["y"] + box["height"], list_box["y"] + list_box["height"] + 1,
                             "the selection is below the visible list")


class DailyTemplateOpensTheSecondTime(BrowserHarness):
    """B123: the guide says to press Ctrl+T then Enter each morning. The second
    time that day it used to say "File already exists" instead of opening the
    note."""

    def test_the_second_press_opens_todays_note(self):
        def body(page, root, expect):
            # The vault must be loaded before a template can be written.
            expect(page.locator(".tree-name", has_text="Existing")).to_be_visible()
            page.keyboard.press("Control+t")
            expect(page.locator("#template-menu")).to_be_visible()
            page.keyboard.press("Enter")
            # The first press wrote today's daily note and opened it; the tree
            # shows both notes once the create has landed.
            expect(page.locator(".tree-name")).to_have_count(2)
            made = [p for p in root.rglob("*.md") if p.name != "Existing.md"]
            self.assertEqual(len(made), 1, made)
            stem = made[0].stem
            expect(page.locator("#current-file")).to_have_text(stem)

            # The second press opens it instead of failing.
            page.keyboard.press("Control+t")
            page.keyboard.press("Enter")
            page.wait_for_timeout(500)
            expect(page.locator("#current-file")).to_have_text(stem)
            self.assertFalse(page.locator("#modal").is_visible(),
                             "the second press showed a modal instead of opening the note")
            self.assertEqual(len([p for p in root.rglob("*.md") if p.name != "Existing.md"]), 1,
                             "the second press created a second note")

        self.run_page({"Existing.md": b"body\n"}, body)


class ShortcutsFollowTheKeyNotTheCharacter(BrowserHarness):
    """B122: on a Russian layout every shortcut tried was dead, because the
    handlers compared event.key - the character the layout prints - instead
    of event.code - the key's position. Alt+1..4 also never worked while the
    editor had focus."""

    def test_ctrl_t_works_on_a_russian_layout(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_be_visible()
            # A Russian layout prints "е" where QWERTY has T: the physical
            # KeyT still means Ctrl+T.
            page.evaluate("""(key) => document.dispatchEvent(new KeyboardEvent('keydown', {
                key: key, code: 'KeyT', ctrlKey: true, bubbles: true, cancelable: true }))""", "е")
            expect(page.locator("#template-menu")).to_be_visible()

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)

    def test_alt_digits_reach_the_tabs_from_the_editor(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            expect(page.locator("#current-file")).to_have_text("Alpha")
            # An AZERTY digit row prints "&" where QWERTY has 1, and the
            # editor keeps the focus: the Tasks tab still switches.
            page.evaluate("""() => (document.querySelector('#editor-host .cm-content')
                || document.getElementById('editor-host')).dispatchEvent(new KeyboardEvent('keydown', {
                key: '&', code: 'Digit2', altKey: true, bubbles: true, cancelable: true }))""")
            expect(page.locator("#panel-tasks")).to_be_visible()

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)

    def test_graph_letters_follow_the_key_position(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            read = """() => { for (const k of Object.keys(localStorage)) {
                const v = localStorage.getItem(k);
                if (v && v.includes('graphLabels')) return JSON.parse(v).graphLabels; } return null; }"""
            before = page.evaluate(read)
            # "в" is what a Russian layout prints on the physical KeyL.
            page.evaluate("""() => document.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'в', code: 'KeyL', bubbles: true, cancelable: true }))""")
            page.wait_for_timeout(250)
            self.assertNotEqual(page.evaluate(read), before,
                                "the graph letter shortcut was dead on the layout")

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)

    def test_editor_undo_survives_a_russian_layout(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.click("#editor-host .cm-content")
            page.keyboard.type("keepme")
            page.wait_for_timeout(200)
            before = page.evaluate(self.EDITOR_TEXT)
            self.assertIn("keepme", before)
            # A Russian layout prints "я" on KeyZ; CodeMirror's undo used to
            # bind the character and stay dead.
            page.evaluate("""() => document.querySelector('#editor-host .cm-content').dispatchEvent(
                new KeyboardEvent('keydown', { key: 'я', code: 'KeyZ', ctrlKey: true,
                                               bubbles: true, cancelable: true }))""")
            page.wait_for_timeout(300)
            self.assertNotIn("keepme", page.evaluate(self.EDITOR_TEXT),
                             "Ctrl+Z was dead on the layout: the typing did not undo")

        self.run_page({"Alpha.md": b"seed\n"}, body)


class ListAndFormatKeysBehave(BrowserHarness):
    """B125: Enter on an empty item ends the list, ordered items count up,
    bold toggles instead of stacking four stars, and the bullet prefix
    touches every selected line while keeping a task's checkbox."""

    VALUE = "document.getElementById('editor-host').editor.value"

    def value(self, page):
        return page.evaluate(self.VALUE)

    def caret_to_end(self, page):
        page.click("#editor")
        page.keyboard.press("Control+End")

    def test_enter_on_an_empty_item_ends_the_list(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.type("- milk")
            page.keyboard.press("Enter")      # continues the list as "- "
            page.keyboard.press("Enter")      # empty item: the list ends
            self.assertEqual(self.value(page), "# Alpha\n- milk\n")
        self.run_page({"Alpha.md": b"# Alpha\n"}, body)

    def test_ordered_items_count_up(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.type("1. one")
            page.keyboard.press("Enter")
            self.assertEqual(self.value(page), "# Alpha\n1. one\n2. ")
        self.run_page({"Alpha.md": b"# Alpha\n"}, body)

    def test_bold_twice_toggles_back(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.type("say hi")
            page.keyboard.press("Shift+ArrowLeft")
            page.keyboard.press("Shift+ArrowLeft")   # "hi" is selected
            page.keyboard.press("Control+Shift+b")   # wraps it
            page.keyboard.press("Control+Shift+b")   # and takes it off again
            self.assertEqual(self.value(page), "# Alpha\nsay hi")
        self.run_page({"Alpha.md": b"# Alpha\n"}, body)

    def test_bullet_prefix_touches_every_line_and_keeps_tasks(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.type("alpha")
            page.keyboard.press("Enter")
            page.keyboard.type("beta")
            page.evaluate("""() => { const e = document.getElementById('editor-host').editor;
                e.selectionStart = 8; e.selectionEnd = 19; }""")
            page.keyboard.press("Control+Shift+l")
            self.assertEqual(self.value(page), "# Alpha\n- alpha\n- beta")
            page.evaluate("""() => { const e = document.getElementById('editor-host').editor;
                e.value = "- [ ] x\\n"; e.selectionStart = 0; e.selectionEnd = 7;
                e.dispatchEvent(new Event('input')); }""")
            page.keyboard.press("Control+Shift+l")
            self.assertEqual(self.value(page), "- [ ] x\n")
        self.run_page({"Alpha.md": b"# Alpha\n"}, body)


class CompareDialogStaysReachable(BrowserHarness):
    """B124: the conflict comparison is taller than the window: it must
    scroll inside, mark what differs between the versions, and leave Back
    reachable by mouse."""

    LONG = "".join(f"line {k}\n" for k in range(40))

    def test_the_compare_dialog_scrolls_marks_and_returns(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+M")     # autosave off
            page.fill("#editor", self.LONG)
            (root / "Alpha.md").write_text(self.LONG.replace("line 5\n", "line five\n", 1),
                                           encoding="utf-8")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            page.locator("#modal button", has_text="Compare").click()
            expect(page.locator("#modal-title")).to_have_text("Three versions of this file")
            # The dialog is taller than the window: it must scroll inside.
            moved = page.locator("#modal").evaluate(
                "(e) => { e.scrollTop = 99999; const ok = e.scrollTop > 0; e.scrollTop = 0; return ok; }")
            self.assertTrue(moved, "the tall compare dialog cannot be scrolled")
            # Each pane scrolls its own long text.
            pane = page.locator(".compare-text").first
            self.assertGreater(pane.evaluate("(e) => e.scrollHeight"),
                               pane.evaluate("(e) => e.clientHeight"),
                               "a pane does not scroll its text")
            # What differs between the draft and the disk is marked.
            self.assertGreater(page.locator("#modal .cmp-diff").count(), 0,
                               "nothing marks what differs")
            # Back is reachable: clicking it returns to the dialog.
            page.locator("#modal button", has_text="Back").click()
            expect(page.locator("#modal-title")).to_have_text("Outside change")

        self.run_page({"Alpha.md": b"alpha body\n"}, body)


class QuotedAndNumberedTasksAreTasks(BrowserHarness):
    """B126: the preview draws a checkbox for tasks in quotes and numbered
    lists; the index, the board, the Tasks panel and the CLI left them out
    and a click did nothing. A line that starts with a link whose text is
    [x] is not a done task."""

    FILES = {
        "Hub.md": (b"# Hub\n\n> - [ ] quoted task\n\n1. [ ] numbered task\n\n"
                   b"- [ ] plain task\n\n[x](https://example.com) as a link.\n"),
    }

    def test_the_index_reports_them_and_a_click_ticks_them(self):
        def body(page, root, expect):
            self.jump(page, "Hub")
            # The Tasks panel counts the index: quoted, numbered, plain - and
            # not the link line.
            page.click('.tab[data-tab="tasks"]')
            expect(page.locator(".task-summary")).to_contain_text("of 3 done in the vault")
            # Clicking the checkbox in the preview ticks the task in the
            # buffer, keeping its shape, and the file gets it too.
            page.click("#toggle-preview")
            boxes = page.locator("#preview .task-box")
            expect(boxes).to_have_count(3)
            boxes.nth(0).click()
            page.wait_for_timeout(300)
            self.assertIn("> - [x] quoted task", page.evaluate(self.EDITOR_TEXT),
                          "the quoted task did not tick in the buffer")
            page.wait_for_timeout(1600)
            disk = (root / "Hub.md").read_text(encoding="utf-8")
            self.assertIn("> - [x] quoted task", disk, "the tick never reached the file")
            self.assertIn("1. [ ] numbered task", disk, "the numbered task lost its shape")

        self.run_page(self.FILES, body)


class DateMovesAnnounceAndUndo(BrowserHarness):
    """B127: dragging a card to Backlog erased its due date without a word,
    and every date move said "Task reopened". The notice now names the date
    it replaced and offers Undo."""

    # The heading is a canary: a wrong line number would eat it, and the task
    # sits on line 3, so the drop exercises a real line offset.
    FILES = {"Board.md": "# Board\n\n- [ ] march task 📅 2026-03-15\n".encode("utf-8")}

    def test_a_backlog_drop_names_the_old_date_and_undoes(self):
        def body(page, root, expect):
            self.jump(page, "Board")
            page.click("#toggle-board")
            expect(page.locator(".board-card")).to_have_count(1)
            # One shared DataTransfer, the way test_file_management drags.
            page.evaluate("""() => {
                const dt = new DataTransfer();
                const card = document.querySelector('.board-card');
                card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
                const col = document.querySelector('.board-col[data-col="backlog"]');
                col.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: dt }));
                col.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }));
            }""")
            notice = page.locator("#stat-notice")
            expect(notice).to_contain_text("Due date cleared — was 📅 2026-03-15")
            page.wait_for_timeout(1600)
            self.assertEqual((root / "Board.md").read_text(encoding="utf-8"),
                             "# Board\n\n- [ ] march task\n", "the date did not clear")
            # Undo puts the March date back.
            page.click("#stat-notice .notice-action")
            page.wait_for_timeout(1600)
            self.assertIn("📅 2026-03-15", (root / "Board.md").read_text(encoding="utf-8"),
                          "Undo did not restore the date")

        self.run_page(self.FILES, body)


class WebLinkBoardsOpen(BrowserHarness):
    """B139: a standard web-link card used to stop the whole board from
    opening. A board with url links opens editable now, and a board Zephyr
    cannot write safely opens read-only instead of being refused."""

    WEB = json.dumps({"nodes": [
        {"id": "a", "type": "link", "url": "https://example.com",
         "x": 0, "y": 0, "width": 200, "height": 60, "text": "web"},
        {"id": "b", "type": "text", "x": 300, "y": 0, "width": 200, "height": 60, "text": "note"},
    ], "edges": [{"id": "e1", "fromNode": "a", "toNode": "b"}]}).encode("utf-8")

    BROKEN = json.dumps({"nodes": [
        {"id": "a", "type": "text", "x": 0, "y": 0, "width": 200, "height": 60, "text": "a"},
        {"id": "c", "type": "link", "x": 300, "y": 0, "width": 200, "height": 60},
    ], "edges": [{"id": "e1", "fromNode": "a", "toNode": "ghost"}]}).encode("utf-8")

    def test_a_url_link_board_opens_and_a_broken_one_opens_read_only(self):
        def body(page, root, expect):
            self.jump(page, "Web")
            expect(page.locator("#drawing-canvas")).to_be_visible()
            expect(self.badge(page)).not_to_have_text("read-only")
            self.jump(page, "Broken")
            expect(page.locator("#drawing-canvas")).to_be_visible()
            expect(self.badge(page)).to_have_text("read-only")

        self.run_page({"Web.canvas": self.WEB, "Broken.canvas": self.BROKEN}, body)


class NoteLinkCardIsAFileCard(BrowserHarness):
    """B140: a note card Zephyr draws is saved as the spec's `file` card,
    not a Zephyr-only link field - other tools get an endpoint to draw."""

    FILES = {"Board.canvas": json.dumps({"nodes": [
        {"id": "n1", "type": "text", "x": 0, "y": 0, "width": 800, "height": 600,
         "text": "card"},
    ], "edges": []}).encode("utf-8")}

    def test_the_link_dialog_makes_a_file_card(self):
        def body(page, root, expect):
            self.jump(page, "Board")
            expect(page.locator("#drawing-canvas")).to_be_visible()
            # A click without movement selects the card; the board fills the
            # view, so the pane's middle is on it (the card-edit probe's trick).
            box = page.locator("#drawing-canvas").bounding_box()
            page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page.click("#canvas-link")
            expect(page.locator("#modal-title")).to_have_text("Link this node to a note")
            page.fill("#modal-body input", "Beta")
            page.click("#modal-ok")
            expect(page.locator("#modal")).to_be_hidden()
            page.wait_for_timeout(1600)   # past the 700 ms autosave window
            doc = json.loads((root / "Board.canvas").read_text(encoding="utf-8"))
            self.assertEqual(doc["nodes"][0]["type"], "file",
                             "the card is not a spec file card")
            self.assertEqual(doc["nodes"][0].get("file"), "Beta",
                             "the card has no file target")
            self.assertNotIn("link", doc["nodes"][0],
                             "the Zephyr-only link field is back")

        self.run_page(self.FILES, body)


if __name__ == "__main__":
    unittest.main()
