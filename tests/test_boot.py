"""The page boots as native ES modules with nothing in the console.

index.html loads one module (main.js), which imports everything else; no file puts
anything on window. A missing export, a typo in an import path or a module that
throws at load time shows up here as a console error or an uncaught exception,
so this drives the main views once and expects silence.
"""
import unittest

from test_note_switch import BrowserHarness


class BootTest(BrowserHarness):
    def test_the_app_boots_and_runs_its_views_without_console_errors(self):
        problems = []

        def listen(page):
            page.on("console", lambda m: m.type in ("error", "warning") and problems.append(f"{m.type}: {m.text}"))
            page.on("pageerror", lambda e: problems.append(f"uncaught: {e}"))

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            self.assertEqual(page.evaluate("Object.keys(window).filter(k => k.startsWith('Zephyr'))"), [],
                             "a module still writes to window")
            self.jump(page, "Alpha")
            page.keyboard.press("Control+p")                       # preview
            expect(page.locator("#preview h1")).to_have_text("Alpha")
            page.keyboard.press("Control+p")
            page.keyboard.press("Control+g")                       # graph
            expect(page.locator("#graph-canvas")).to_be_visible()
            page.wait_for_timeout(300)
            page.keyboard.press("Escape")
            page.keyboard.press("Control+Shift+g")                 # board
            expect(page.locator(".board-card", has_text="ship it")).to_have_count(1)
            page.keyboard.press("Control+Shift+v")                 # table
            expect(page.locator("#table-view")).to_be_visible()
            page.keyboard.press("Control+Shift+k")                 # palette
            expect(page.locator("#palette")).to_be_visible()
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)

        self.run_page({"Alpha.md": b"# Alpha\n\nSee [[Beta]].\n\n- [ ] ship it\n",
                       "Beta.md": b"---\nstatus: draft\n---\n# Beta\n"}, body, before=listen)
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
