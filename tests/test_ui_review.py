"""The 2026-12-17 UI review: every check below failed against the code before
the review fixes. Each one is an interaction a person can actually hit, driven
here in a real browser against the Rust dev server.

Run: python tests/test_ui_review.py   (or: python -m unittest discover -s tests)
"""
import time
import unittest
from pathlib import Path

from test_note_switch import BrowserHarness


class HotkeyLeakTest(BrowserHarness):
    """The graph's bare-letter shortcuts (l, u, c, t) listened on the document
    with no check of what was focused: typing "lutc" in the search box while the
    graph was open swallowed every letter and toggled three graph settings."""

    def test_graph_hotkeys_do_not_fire_while_typing_in_a_field(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            # The setting the 'l' hotkey toggles, read before the letters go in.
            before = page.evaluate("""() => {
                for (const k of Object.keys(localStorage)) {
                    const v = localStorage.getItem(k);
                    if (v && v.includes('graphLabels')) return JSON.parse(v).graphLabels;
                }
                return null;
            }""")
            page.click("#search-input")
            page.keyboard.type("lutc")
            self.assertEqual(page.input_value("#search-input"), "lutc",
                             "the graph hotkeys ate the letters typed in the search box")
            after = page.evaluate("""() => {
                for (const k of Object.keys(localStorage)) {
                    const v = localStorage.getItem(k);
                    if (v && v.includes('graphLabels')) return JSON.parse(v).graphLabels;
                }
                return null;
            }""")
            self.assertEqual(after, before, "the graph hotkeys fired while typing in the search box")

        self.run_page({"Alpha.md": b"# Alpha\n", "Beta.md": b"# Beta\n"}, body)


class EscapeLeakTest(BrowserHarness):
    """One Escape keypress used to do two things: the document-level handler hid
    the quick switcher or the template menu without returning, then kept going
    into the zen / view / find-bar layers below."""

    def test_escape_from_the_switcher_leaves_the_view_alone(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            page.keyboard.press("Control+k")
            expect(page.locator("#quick-switcher")).to_be_visible()
            page.keyboard.press("Escape")
            expect(page.locator("#quick-switcher")).to_be_hidden()
            self.assertEqual(page.evaluate("document.getElementById('graph-canvas').classList.contains('hidden')"),
                             False, "one Esc closed both the switcher and the graph view")

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)

    def test_escape_from_the_rename_field_leaves_zen_alone(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            # Double-click the title, not Ctrl+R: Chromium keeps that one for
            # itself, and the header's pencil is hidden at this pane width.
            page.dblclick("#current-file")                    # the title becomes a field
            expect(page.locator("#rename-input")).to_be_visible()
            page.keyboard.press("Control+Shift+z")           # zen on: the sidebar hides
            expect(page.locator("#sidebar")).to_be_hidden()
            page.keyboard.press("Escape")
            expect(page.locator("#rename-input")).to_be_hidden()
            self.assertEqual(page.evaluate("document.body.classList.contains('zen')"), True,
                             "one Esc cancelled the rename and also left zen mode")
            expect(page.locator("#sidebar")).to_be_hidden()

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)


class ModalEnterTest(BrowserHarness):
    """The ask() dialogs (New note, canvas node text, edge label) had an input
    and an OK button but no Enter binding: pressing Enter — what everyone
    presses — did nothing at all."""

    def test_enter_in_the_new_note_dialog_creates_the_note(self):
        def body(page, root, expect):
            page.wait_for_selector(".tree-name")             # the vault scan landed
            page.keyboard.press("Control+n")
            expect(page.locator("#modal-title")).to_have_text("New note")
            page.fill("#modal-body input", "Probe")
            page.keyboard.press("Enter")
            deadline = time.monotonic() + 5
            while not (root / "Probe.md").exists() and time.monotonic() < deadline:
                page.wait_for_timeout(100)
            self.assertTrue((root / "Probe.md").exists(), "Enter in the dialog did not create the note")

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)


class TemplateMenuKeyboardTest(BrowserHarness):
    """openTemplates() called templateMenu.focus(), but the overlay div has no
    tabindex, so focus stayed wherever it was: the arrow keys and Enter never
    reached the menu's own handler, and Enter went to whatever had focus
    instead of picking a template."""

    def test_the_template_menu_answers_the_keyboard(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+t")
            expect(page.locator("#template-menu")).to_be_visible()
            page.keyboard.press("ArrowDown")     # second template: Meeting
            page.keyboard.press("Enter")
            deadline = time.monotonic() + 5
            meetings = []
            while time.monotonic() < deadline:
                meetings = list(root.glob("Meeting*.md"))
                if meetings:
                    break
                page.wait_for_timeout(100)
            self.assertTrue(meetings, "Enter in the template menu created nothing")
            self.assertEqual((root / "Alpha.md").read_text(encoding="utf-8"), "# Alpha\n",
                             "the keystrokes meant for the menu reached the note")

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)


class TaskModeTest(BrowserHarness):
    """Settings offered "unfinished tasks" as the value 'undone', but the filter
    and the Tasks panel chips only know 'open': picking it silently showed every
    task including finished ones, and no chip read as active."""

    def test_the_settings_task_filter_matches_the_tasks_panel(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+Shift+S")
            expect(page.locator("#settings")).to_be_visible()
            chosen = page.evaluate("""() => {
                const sel = [...document.querySelectorAll('#settings-body select')]
                    .find(s => [...s.options].some(o => o.value === 'note'));
                if (!sel) return 'no task-mode select';
                const values = [...sel.options].map(o => o.value);
                const want = values.includes('open') ? 'open'
                           : values.includes('undone') ? 'undone' : null;
                if (!want) return 'no unfinished option';
                sel.value = want;
                sel.dispatchEvent(new Event('change'));
                return want;
            }""")
            self.assertIn(chosen, ("open", "undone"), chosen)
            page.keyboard.press("Escape")
            page.click('button[data-tab="tasks"]')
            page.wait_for_selector(".task-row")
            self.assertEqual(page.locator(".task-row.done").count(), 0,
                             "the unfinished filter still shows finished tasks")

        self.run_page({"Alpha.md": b"# Alpha\n\n- [ ] ship it\n",
                       "Beta.md": b"# Beta\n\n- [x] done long ago\n"}, body)


class TableScrollTest(BrowserHarness):
    """The database view wiped its body on every re-render, which collapsed the
    scroll container: scrolling a long table and touching a sort or the filter
    jumped back to the top."""

    def test_the_table_keeps_its_scroll_across_a_sort(self):
        files = {f"N{i:02d}.md": f"---\nstatus: draft\n---\n# N{i}\n".encode() for i in range(40)}

        def body(page, root, expect):
            page.wait_for_selector(".tree-name")             # the vault scan landed
            page.keyboard.press("Control+Shift+V")
            expect(page.locator("#table-view")).to_be_visible()
            page.wait_for_function(
                "() => document.querySelectorAll('#table-view .table-row:not(.head)').length >= 20")
            top = page.evaluate("""() => {
                const v = document.getElementById('table-view');
                v.scrollTop = 300;
                return v.scrollTop;
            }""")
            self.assertGreater(top, 0, "the table is too short to scroll; the probe is wrong")
            # A JS click on the first sort chip: Playwright's own click would
            # scroll the bar back into view first, undoing the very position
            # under test. The handler fired is the one a real click fires.
            page.evaluate("() => document.querySelector('#table-view .table-sort .chip-btn').click()")
            page.wait_for_timeout(300)
            after = page.evaluate("document.getElementById('table-view').scrollTop")
            self.assertGreater(after, 0, "sorting the table threw the scroll position away")

        self.run_page(files, body)


class ShowMoreFocusTest(BrowserHarness):
    """The Tasks panel rebuilds itself for "Show N more", which destroys the
    focused button: a keyboard user pressing Enter on it was dropped to the
    page body with no idea where the focus went."""

    def test_show_more_keeps_the_focus_on_the_next_show_more(self):
        tasks = "\n".join(f"- [ ] task {i}" for i in range(700))
        files = {"Many.md": ("# Many\n\n" + tasks + "\n").encode()}

        def body(page, root, expect):
            self.jump(page, "Many")
            page.click('button[data-tab="tasks"]')
            page.wait_for_selector(".list-more")
            page.focus(".list-more")
            page.keyboard.press("Enter")
            page.wait_for_timeout(300)
            cls = page.evaluate("document.activeElement && document.activeElement.className || ''")
            self.assertIn("list-more", cls, f"focus fell to: {cls!r}")
            self.assertGreater(page.locator(".task-row").count(), 300,
                               "the second page of tasks never rendered")

        self.run_page(files, body)


if __name__ == "__main__":
    unittest.main()
