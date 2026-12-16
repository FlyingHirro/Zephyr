"""The note editor is CodeMirror 6 (src/app/code-editor.js over src/vendor/cm6.js).

What the textarea could not do and the editor now must: Markdown highlighted while
typing, one undo history that covers typing and the app's own edits (formatting,
list continuation, task toggles), heading and block folding, and colours that
follow all three themes. And what it must keep: the app's keyboard shortcuts win
over CodeMirror's, opening another note starts a fresh history, and an outside
change Zephyr adopted can never be brought back by Ctrl+Z.

Run: python tests/test_editor.py   (or: python -m unittest discover -s tests)
"""
import base64
import json
import unittest
from pathlib import Path

from test_note_switch import BrowserHarness

ROOT = Path(__file__).resolve().parent.parent
PNG = base64.b64encode((ROOT / "src-tauri" / "icons" / "32x32.png").read_bytes()).decode()

VALUE = "document.getElementById('editor-host').editor.value"


class EditorTest(BrowserHarness):
    def value(self, page):
        return page.evaluate(VALUE)

    def caret_to_end(self, page):
        page.click("#editor")
        page.keyboard.press("Control+End")

    def test_markdown_is_highlighted_while_typing(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.fill("#editor", "# Title\n\nSome **bold**, *soft* and `code` with [a link](https://example.com).\n")
            for cls, text in [("md-heading", "Title"), ("md-strong", "bold"), ("md-emphasis", "soft"),
                              ("md-code", "code"), ("md-link", "a link")]:
                expect(page.locator(f"#editor .{cls}", has_text=text).first).to_be_visible()
            # Markers are quieter than the text they mark.
            expect(page.locator("#editor .md-mark", has_text="#").first).to_be_visible()
            expect(page.locator("#editor .md-mark", has_text="**").first).to_be_visible()

        self.run_page({"Alpha.md": b"alpha\n"}, body)

    def test_frontmatter_is_one_quiet_block(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            expect(page.locator("#editor .md-meta", has_text="title: Plan").first).to_be_visible()
            # Plain Markdown would make a link of the list and a heading of the block.
            expect(page.locator("#editor .md-link")).to_have_count(0)
            expect(page.locator("#editor .md-heading", has_text="Body")).to_have_count(1)
            expect(page.locator("#editor .md-heading", has_text="title")).to_have_count(0)
            page.click("#editor .cm-line >> nth=0")
            page.keyboard.press("Control+Shift+BracketLeft")
            expect(page.locator("#editor .cm-foldPlaceholder")).to_have_count(1)
            expect(page.locator("#editor", has_text="tags:")).to_have_count(0)
            # A rule on the first line that nothing closes is not frontmatter, and
            # the note still opens whole.
            self.jump(page, "Rule")
            self.expect_text(page, "---\n# Head\nbody\n")
            self.assertEqual(errors, [])

        errors = []
        self.run_page({"Alpha.md": b"---\ntitle: Plan\ntags: [a, b]\n---\n# Body\ntext\n",
                       "Rule.md": b"---\n# Head\nbody\n"}, body,
                      before=lambda page: page.on("pageerror", lambda e: errors.append(str(e))))

    def test_undo_and_redo_cover_typing_and_the_apps_own_edits(self):
        seen = {}

        def body(page, root, expect):
            page.keyboard.press("Control+Shift+m")   # manual save: only Ctrl+S writes
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.type("- milk")
            page.wait_for_timeout(600)               # a pause closes the typing step
            page.keyboard.press("Enter")             # the app continues the list
            page.keyboard.type("eggs")
            self.assertEqual(self.value(page), "# Alpha\n- milk\n- eggs")
            page.wait_for_timeout(600)
            page.keyboard.press("Control+Shift+b")   # the app wraps the word under the caret
            page.keyboard.press("Control+z")
            self.assertEqual(self.value(page), "# Alpha\n- milk\n- eggs", "undo skipped the app's bold")
            page.keyboard.press("Control+z")
            page.keyboard.press("Control+z")
            self.assertEqual(self.value(page), "# Alpha\n- milk", "the list continuation is not its own step")
            page.keyboard.press("Control+y")
            self.assertEqual(self.value(page), "# Alpha\n- milk\n- ", "redo did not bring the step back")
            # Undo and redo are edits like any other: the document records them.
            page.keyboard.press("Control+s")
            page.wait_for_timeout(500)
            seen["disk"] = (root / "Alpha.md").read_text(encoding="utf-8")
            # Ctrl+Shift+Z is zen here, as it was before; it never redoes.
            before = self.value(page)
            page.keyboard.press("Control+Shift+z")
            seen["zen"] = page.evaluate("document.body.classList.contains('zen')")
            seen["after_zen"] = self.value(page) == before

        self.run_page({"Alpha.md": b"# Alpha\n"}, body)
        self.assertEqual(seen["disk"], "# Alpha\n- milk\n- ")
        self.assertTrue(seen["zen"], "Ctrl+Shift+Z no longer toggles zen")
        self.assertTrue(seen["after_zen"], "Ctrl+Shift+Z changed the text")

    def test_opening_another_note_starts_a_fresh_history(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.type("typed in alpha")
            self.jump(page, "Beta")
            self.expect_text(page, "beta\n")
            page.click("#editor")
            page.keyboard.press("Control+z")
            page.wait_for_timeout(200)
            self.assertEqual(self.value(page), "beta\n", "undo reached into the previous note")

        self.run_page({"Alpha.md": b"alpha\n", "Beta.md": b"beta\n"}, body)

    def test_an_adopted_outside_change_is_not_undone(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.type(" mine")
            page.keyboard.press("Control+s")
            expect(self.badge(page)).to_contain_text("Saved")
            (root / "Alpha.md").write_bytes(b"outside\n")
            page.evaluate("() => window.__TAURI__.event.emit('vault-changed', null)")
            self.expect_text(page, "outside\n")
            page.click("#editor")
            page.keyboard.press("Control+z")
            page.keyboard.press("Control+z")
            page.wait_for_timeout(800)
            seen["value"] = self.value(page)
            seen["disk"] = (root / "Alpha.md").read_bytes()

        self.run_page({"Alpha.md": b"alpha\n"}, body)
        self.assertNotIn("alpha", seen["value"], "undo brought back the version the outside change replaced")
        self.assertEqual(seen["disk"], b"outside\n")

    def test_headings_and_blocks_fold(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            expect(page.locator("#editor-host .cm-foldGutter")).to_be_visible()
            page.click("#editor .cm-line >> nth=0")
            page.keyboard.press("Home")
            page.keyboard.press("Control+Shift+BracketLeft")
            expect(page.locator("#editor .cm-foldPlaceholder")).to_have_count(1)
            expect(page.locator("#editor", has_text="first body line")).to_have_count(0)
            expect(page.locator("#editor")).to_contain_text("# Second")
            self.assertEqual(self.value(page), NOTE, "folding changed the text")
            page.keyboard.press("Control+Shift+BracketRight")
            expect(page.locator("#editor .cm-foldPlaceholder")).to_have_count(0)
            expect(page.locator("#editor")).to_contain_text("first body line")

        NOTE = "# First\nfirst body line\nmore\n# Second\nsecond body\n"
        self.run_page({"Alpha.md": NOTE.encode()}, body)

    def test_the_editor_follows_all_three_themes(self):
        seen = []

        def body(page, root, expect):
            self.jump(page, "Alpha")
            resolve = """(name) => { const p = document.createElement('div'); p.style.color = `var(${name})`;
                document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; }"""
            for _ in range(3):
                page.wait_for_timeout(100)
                seen.append({
                    "theme": page.evaluate("document.documentElement.className"),
                    "bg": page.evaluate("getComputedStyle(document.querySelector('#editor-host .cm-editor')).backgroundColor"),
                    "ink": page.evaluate(f"({resolve})('--ink')"),
                    "fg": page.evaluate("getComputedStyle(document.getElementById('editor')).color"),
                    "text": page.evaluate(f"({resolve})('--text')"),
                    "head": page.evaluate("getComputedStyle([...document.querySelectorAll('#editor .md-heading')]"
                                          ".find((e) => e.textContent.includes('Alpha'))).color"),
                    "accent": page.evaluate(f"({resolve})('--accent')"),
                })
                page.keyboard.press("Control+Shift+t")

        self.run_page({"Alpha.md": b"# Alpha\nbody\n"}, body)
        self.assertEqual(len({s["ink"] for s in seen}), 3, f"three themes expected: {seen}")
        for s in seen:
            self.assertEqual(s["bg"], s["ink"], s)
            self.assertEqual(s["fg"], s["text"], s)
            self.assertEqual(s["head"], s["accent"], s)

    def test_the_apps_editing_keys_still_work(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.caret_to_end(page)
            page.keyboard.press("Enter")
            page.keyboard.type("- [ ] task")
            page.keyboard.press("Control+Enter")             # toggles the task on this line
            self.assertEqual(self.value(page), "# Alpha\n- [x] task")
            page.keyboard.press("Enter")                     # continues as an open task
            self.assertEqual(self.value(page), "# Alpha\n- [x] task\n- [ ] ")
            page.keyboard.press("Shift+Home")
            page.keyboard.press("Tab")                       # indents the selected line
            self.assertEqual(self.value(page), "# Alpha\n- [x] task\n  - [ ] ")
            page.keyboard.press("Control+a")
            page.keyboard.press("Shift+Tab")
            self.assertEqual(self.value(page), "# Alpha\n- [x] task\n- [ ] ")
            page.keyboard.press("Control+End")
            page.keyboard.type("[[Al")                       # link completion
            expect(page.locator(".suggest-item", has_text="Alpha")).to_be_visible()
            page.keyboard.press("Enter")
            self.assertEqual(self.value(page), "# Alpha\n- [x] task\n- [ ] [[Alpha]]")

        self.run_page({"Alpha.md": b"# Alpha"}, body)


# Pastes an image file at the caret, the way the clipboard hands one over.
PASTE = """(b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'shot.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    return !document.getElementById('editor').dispatchEvent(ev);
}"""


class PastedImageTest(BrowserHarness):
    """A pasted image is saved beside the note, byte for byte, and linked at the
    caret. It never was: the page sent the whole data: URL, header included, and
    the backend refused it as "Not base64"."""

    def test_a_pasted_image_is_saved_and_linked(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "alpha")
            page.click("#editor")
            page.keyboard.press("Control+End")
            seen["taken"] = page.evaluate(PASTE, PNG)
            expect(page.locator("#stat-notice")).to_contain_text("Attached")
            seen["text"] = page.evaluate(self.EDITOR_TEXT)
            seen["saved"] = [(p.name, p.read_bytes()) for p in (root / ".attachments").iterdir()]

        self.run_page({"Alpha.md": b"alpha"}, body)
        self.assertTrue(seen["taken"])
        self.assertEqual(len(seen["saved"]), 1)
        name, data = seen["saved"][0]
        self.assertEqual(data, base64.b64decode(PNG))
        self.assertEqual(seen["text"], f"alpha![](.attachments/{name})")


# Drops an image file at `offset` in the note (or, with a selector, on that
# element) the way the operating system does; true when the page took the drop.
DROP = """([b64, offset, selector]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'diagram.png', { type: 'image/png' }));
    let target, x, y;
    if (selector) {
        target = document.querySelector(selector);
        const box = target.getBoundingClientRect();
        x = box.left + box.width / 2; y = box.top + box.height / 2;
    } else {
        target = document.getElementById('editor');
        const at = document.getElementById('editor-host').editor.coordsAt(offset);
        x = at.left + 1; y = (at.top + at.bottom) / 2;
    }
    const ev = new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true, clientX: x, clientY: y });
    return !target.dispatchEvent(ev);
}"""


class DroppedImageTest(BrowserHarness):
    """An image file dropped on the editor is saved beside the note, the same as a
    pasted one, and linked where it was dropped. Dropped anywhere else, a file is
    refused, so the webview never navigates away from the app to show it."""

    def test_a_dropped_image_is_attached_where_it_lands(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "first line\nsecond line\n")
            seen["taken"] = page.evaluate(DROP, [PNG, len("first line"), None])
            expect(page.locator("#stat-notice")).to_contain_text("Attached")
            seen["text"] = page.evaluate(self.EDITOR_TEXT)
            seen["saved"] = sorted(p.name for p in (root / ".attachments").iterdir())

        self.run_page({"Alpha.md": b"first line\nsecond line\n"}, body)
        self.assertTrue(seen["taken"])
        self.assertEqual(len(seen["saved"]), 1, seen)
        self.assertEqual(seen["text"], f"first line![](.attachments/{seen['saved'][0]})\nsecond line\n")

    def test_a_file_dropped_outside_the_editor_is_refused(self):
        seen = {}

        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "alpha\n")
            seen["taken"] = page.evaluate(DROP, [PNG, 0, "#sidebar"])

        self.run_page({"Alpha.md": b"alpha\n"}, body)
        self.assertTrue(seen["taken"], "the webview would open the dropped file in place of the app")

    def test_the_window_hands_dropped_files_to_the_page(self):
        # With Tauri's own drag-and-drop handler on, the webview never sees a
        # dropped file (and on Windows, HTML5 drags such as the board's break).
        conf = json.loads((ROOT / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
        for window in conf["app"]["windows"]:
            self.assertIs(window.get("dragDropEnabled"), False, window.get("title"))


if __name__ == "__main__":
    unittest.main()
