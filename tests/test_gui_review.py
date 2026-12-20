"""The 2026-12-20 GUI review: what a person sees, checked in a real browser
against the Rust dev server. Every test below failed before the review's fixes.

The last class is the visual check: it walks every view at two window widths
and in each theme, and asserts what a screenshot can hide - the view's own
element is on top at its centre, nothing scrolls sideways, the header's buttons
stay inside the header and apart, and every canvas is drawn at the size it is
shown. With ZEPHYR_SHOTS=<folder> it also saves a screenshot of each view
there for a person to look at (CI uploads them).

Run: python -m unittest tests/test_gui_review.py   (needs playwright)
"""
import json
import os
import unittest
from pathlib import Path

from test_note_switch import BrowserHarness

CANVAS = json.dumps({
    "nodes": [
        {"id": "a", "type": "text", "x": 0, "y": 0, "width": 240, "height": 80, "text": "First idea"},
        {"id": "b", "type": "text", "x": 420, "y": 260, "width": 240, "height": 80, "text": "Second idea"},
    ],
    "edges": [{"id": "e1", "fromNode": "a", "toNode": "b"}],
}).encode("utf-8")

VAULT = {
    "Alpha.md": "# Alpha\n\nAlpha links to [[Beta]] and [[Projects/Gamma]].\n\n- [ ] ship it 📅 2026-12-15\n".encode("utf-8"),
    "Beta.md": b"---\nstatus: draft\ntags: [demo]\n---\n# Beta\n\nBeta links back to [[Alpha]].\n",
    "Projects/Gamma.md": b"---\nstatus: done\n---\n# Gamma\n\nA project note.\n",
    "Board.canvas": CANVAS,
}

# Is the element the one a click at its centre lands on?
ON_TOP = """(sel) => {
    const e = document.querySelector(sel);
    if (!e) return 'missing';
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height) return 'not laid out';
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    if (hit && (hit === e || e.contains(hit))) return 'ok';
    return 'covered by ' + (hit ? (hit.id ? '#' + hit.id : hit.tagName.toLowerCase() + '.' + hit.className) : 'nothing');
}"""

# Every visible canvas drawn at the size it is shown, in device pixels.
CANVAS_SIZES = """() => [...document.querySelectorAll('canvas')]
    .filter((c) => c.offsetParent && c.getBoundingClientRect().width > 0)
    .map((c) => {
        const r = c.getBoundingClientRect();
        const d = window.devicePixelRatio || 1;
        const w = Math.round(r.width * d), h = Math.round(r.height * d);
        return Math.abs(c.width - w) > 2 || Math.abs(c.height - h) > 2
            ? `#${c.id} is drawn at ${c.width}x${c.height} and shown at ${w}x${h}` : null;
    }).filter(Boolean)"""

# The header's visible buttons sit inside the header and do not overlap.
HEADER = """() => {
    const head = document.querySelector('#editor-header').getBoundingClientRect();
    const shown = [...document.querySelectorAll('#editor-header button')]
        .filter((b) => b.offsetParent && getComputedStyle(b).visibility !== 'hidden')
        .map((b) => [b.id || b.textContent.trim(), b.getBoundingClientRect()]);
    const out = [];
    for (const [name, r] of shown) {
        if (r.left < head.left - 1 || r.right > head.right + 1 || r.top < head.top - 1 || r.bottom > head.bottom + 1)
            out.push(`${name} sticks out of the header`);
    }
    for (let i = 0; i < shown.length; i++) for (let j = i + 1; j < shown.length; j++) {
        const [a, ra] = shown[i], [b, rb] = shown[j];
        const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (w > 1 && h > 1) out.push(`${a} overlaps ${b}`);
    }
    return out;
}"""

SIDEWAYS = "() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth"


def themed(theme):
    """A `before` hook that starts the page in a theme, as a saved preference."""
    def before(page):
        page.add_init_script(f"localStorage.setItem('zephyr:prefs', JSON.stringify({{theme: '{theme}'}}))")
    return before


class WelcomeScreenTest(BrowserHarness):
    """The designed welcome screen ("A quiet place for your notes") shared a grid
    cell with the editor, which came later in the page and painted over it: a
    click at its centre landed on the editor, and people saw one grey line."""

    def test_the_welcome_screen_is_what_shows_before_a_note_is_open(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            self.assertEqual(page.evaluate(ON_TOP, "#empty-state"), "ok")
            expect(page.locator("#empty-note")).to_be_visible()
            page.locator("#empty-note").click()
            expect(page.locator("#modal")).to_be_visible()

        self.run_page(VAULT, body)


class CanvasSharpnessTest(BrowserHarness):
    """A board measured its canvas while it was still hidden, got 0, drew at
    120x120 and was stretched to fill the pane: blurred on every open, and
    framed for a 120 px box."""

    def test_a_board_is_drawn_at_the_size_it_is_shown(self):
        def body(page, root, expect):
            page.locator(".tree-name", has_text="Board").click()
            expect(page.locator("#drawing-canvas")).to_be_visible()
            page.wait_for_timeout(300)
            self.assertEqual(page.evaluate(CANVAS_SIZES), [])
            size = page.evaluate("() => { const c = document.querySelector('#drawing-canvas'); return [c.width, c.height]; }")
            self.assertGreater(size[0], 400, "the board is still drawn for a tiny box")

        self.run_page(VAULT, body)

    def test_a_board_fills_its_pane_rather_than_a_corner(self):
        # Fitted to the 120 px it measured while hidden, the board sat as a tiny
        # cluster in the top left. Its two nodes are 660 world px apart; fitted
        # to an ~800 px pane they span most of it. Read from the pixels: the
        # rows and columns where node fills are drawn.
        def body(page, root, expect):
            page.locator(".tree-name", has_text="Board").click()
            expect(page.locator("#drawing-canvas")).to_be_visible()
            page.wait_for_timeout(300)
            # A window resize draws sharp again, which is when the framing for
            # 120 px shows: the board shrank to a corner.
            page.set_viewport_size({"width": 1500, "height": 900})
            page.wait_for_timeout(400)
            span = page.evaluate("""() => {
                const c = document.querySelector('#drawing-canvas');
                const g = c.getContext('2d');
                const { data, width, height } = g.getImageData(0, 0, c.width, c.height);
                const bg = data.slice(0, 3);
                let x0 = width, x1 = -1;
                for (let y = 0; y < height; y += 4) for (let x = 0; x < width; x += 4) {
                    const i = (y * width + x) * 4;
                    const d = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
                    if (d > 40) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); }
                }
                return x1 < 0 ? 0 : (x1 - x0) / width;
            }""")
            self.assertGreater(span, 0.5, f"the board covers {span:.0%} of the pane's width")

        self.run_page(VAULT, body)


class ConflictDialogTest(BrowserHarness):
    """The conflict dialog listed "Compare" twice (every choice as a secondary
    button, then the first again as the primary one), and "Overwrite the disk",
    the only choice that loses data, looked like the safe ones."""

    def test_each_choice_appears_once_and_the_destructive_ones_look_it(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.fill("#editor", "my draft\n")
            (root / "Alpha.md").write_text("changed outside\n", encoding="utf-8")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            labels = page.evaluate("""() => [...document.querySelectorAll('#modal button')]
                .filter((b) => b.offsetParent).map((b) => b.textContent.trim())""")
            self.assertEqual(labels.count("Compare"), 1, labels)
            overwrite = page.locator("#modal button", has_text="Overwrite the disk")
            safe = page.locator("#modal button", has_text="Save a copy")
            colour = "(b) => getComputedStyle(b).color"
            danger = page.evaluate("() => getComputedStyle(document.documentElement).getPropertyValue('--danger').trim()")
            self.assertNotEqual(overwrite.evaluate(colour), safe.evaluate(colour),
                                "Overwrite the disk looks like Save a copy")
            self.assertEqual(page.evaluate(f"() => {{ const s = document.createElement('span'); s.style.color = '{danger}'; document.body.appendChild(s); const c = getComputedStyle(s).color; s.remove(); return c; }}"),
                             overwrite.evaluate(colour), "Overwrite the disk is not in the danger colour")

        self.run_page({"Alpha.md": b"on disk\n"}, body)


class ZenSeparatorTest(BrowserHarness):
    """Zen hid the header's separators with a rule that a container query
    outranked, so two stray bars stood beside the zen button."""

    def test_zen_leaves_no_separator_in_the_header(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.act(page, "toggle-zen")
            expect(page.locator("body.zen")).to_have_count(1)
            self.assertEqual(page.locator("#editor-header .action-sep:visible").count(), 0)

        self.run_page(VAULT, body)


class NarrowSplitTest(BrowserHarness):
    """Below 980 px the split view's preview half is hidden by CSS, so Ctrl+E
    switched to a split that looked exactly like the editor, with no word why."""

    def test_split_in_a_narrow_window_says_why_it_does_not_split(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+e")
            expect(page.locator("#stat-notice")).to_contain_text("wider")
            self.assertFalse(page.evaluate("() => document.querySelector('#editor-wrapper').classList.contains('split')"))

        self.run_page(VAULT, body, page_options={"viewport": {"width": 900, "height": 760}})

    def test_split_in_a_wide_window_still_splits(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.keyboard.press("Control+e")
            expect(page.locator("#editor-wrapper.split")).to_have_count(1)
            expect(page.locator("#preview")).to_be_visible()

        self.run_page(VAULT, body)


class VaultViewHeaderTest(BrowserHarness):
    """The graph, the board and the table are about the whole vault, but the
    header kept the last note's title and its "Opened" pill and the status bar
    its word count and caret. A canvas read "canvas · canvas" in the status bar."""

    def test_vault_wide_views_name_themselves_not_the_last_note(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            expect(page.locator("#current-file")).to_have_text("Alpha")
            for key, name in (("Control+g", "Graph"), ("Control+Shift+g", "Kanban"), ("Control+Shift+v", "Database")):
                page.keyboard.press(key)
                expect(page.locator("#view-title")).to_contain_text(name)
                expect(page.locator("#current-file")).to_be_hidden()
                expect(page.locator("#save-state")).to_be_hidden()
                expect(page.locator("#stat-caret")).to_be_hidden()
                expect(page.locator("#status-bar .stat-group")).to_be_hidden()
                page.keyboard.press("Escape")
                expect(page.locator("#current-file")).to_have_text("Alpha")
                expect(page.locator("#view-title")).to_be_hidden()
            expect(page.locator("#stat-caret")).to_be_visible()

        self.run_page(VAULT, body)

    def test_a_canvas_status_bar_does_not_say_canvas_twice(self):
        def body(page, root, expect):
            page.locator(".tree-name", has_text="Board").click()
            expect(page.locator("#drawing-canvas")).to_be_visible()
            page.wait_for_timeout(200)
            text = page.locator("#status-bar").inner_text()
            self.assertEqual(text.lower().count("canvas"), 1, text)

        self.run_page(VAULT, body)


class VisualCheckTest(BrowserHarness):
    """Every view, at a wide and a narrow window, in each theme."""

    SHOTS = os.environ.get("ZEPHYR_SHOTS")

    def walk(self, theme, width, height):
        seen = []

        def look(page, view, selector):
            page.wait_for_timeout(350)
            where = f"{theme} {width}px {view}"
            if selector:
                seen.append((where, "on top", page.evaluate(ON_TOP, selector)))
            seen.append((where, "sideways scroll", page.evaluate(SIDEWAYS)))
            seen.append((where, "canvas sizes", page.evaluate(CANVAS_SIZES)))
            seen.append((where, "header", page.evaluate(HEADER)))
            if self.SHOTS:
                Path(self.SHOTS).mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(Path(self.SHOTS) / f"{theme}-{width}-{view}.png"))

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            look(page, "00-welcome", "#empty-state")
            self.jump(page, "Alpha")
            expect(page.locator("#current-file")).to_have_text("Alpha")
            look(page, "01-editor", "#editor-host")
            page.keyboard.press("Control+p")
            look(page, "02-preview", "#preview")
            page.keyboard.press("Control+p")
            page.keyboard.press("Control+e")
            look(page, "03-split", "#editor-host")
            page.keyboard.press("Control+e")
            page.keyboard.press("Control+g")
            look(page, "04-graph", "#graph-canvas")
            page.keyboard.press("Escape")
            page.keyboard.press("Control+Shift+g")
            look(page, "05-board", "#board-view")
            page.keyboard.press("Escape")
            page.keyboard.press("Control+Shift+v")
            look(page, "06-database", "#table-view")
            page.keyboard.press("Escape")
            page.locator(".tree-name", has_text="Board").click()
            expect(page.locator("#drawing-canvas")).to_be_visible()
            look(page, "07-canvas", "#drawing-canvas")
            self.jump(page, "Alpha")
            expect(page.locator("#current-file")).to_have_text("Alpha")
            page.keyboard.press("Control+Shift+k")
            look(page, "08-palette", "#palette")
            page.keyboard.press("Escape")
            page.keyboard.press("Control+Shift+s")
            look(page, "09-settings", "#settings")
            page.keyboard.press("Escape")
            page.fill("#editor", "my draft\n")
            (root / "Alpha.md").write_text("changed outside\n", encoding="utf-8")
            page.keyboard.press("Control+s")
            expect(page.locator("#modal-title")).to_have_text("Outside change")
            look(page, "10-conflict", "#modal")

        self.run_page(VAULT, body, before=themed(theme),
                      page_options={"viewport": {"width": width, "height": height}})
        problems = [f"{where}: {what}: {got}" for where, what, got in seen
                    if not (got == "ok" or got == [] or (what == "sideways scroll" and got <= 1))]
        self.assertEqual(problems, [])

    def test_dark_wide(self):
        self.walk("dark", 1400, 860)

    def test_dark_narrow(self):
        self.walk("dark", 900, 760)

    def test_light_wide(self):
        self.walk("light", 1400, 860)

    def test_void_wide(self):
        self.walk("void", 1400, 860)


if __name__ == "__main__":
    unittest.main()
