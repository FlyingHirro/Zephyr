"""Code is not prose: in the real page, against the dev server, a heading, a task or a
link written inside a fenced block or an inline code span shows up nowhere.

The rule itself is pinned by tests/fixtures/text-rules.json ("prose"), which the
vault crate and the page's outline both run; this checks that the
three places a reader would see the mistake (the Outline, the graph and the task
board) are fed by it.
"""
import unittest

from test_note_switch import BrowserHarness

CODE_NOTE = b"""# Snippets

```python
# comment
- [ ] fake task
see [[FakeLink]]
```

~~~
## also code
[[FakeTilde]]
~~~

Inline `[[FakeInline]]` is code too, but [[Ghost]] is a real link.

## Real heading

- [ ] real task
"""

LIST_FENCE_NOTE = b"""# List fence

- ```py
- [ ] fake task
```

## Real heading

- [ ] real task
[[Ghost]]
"""

G = "document.getElementById('graph-canvas').graph"


class CodeIsNotProseTest(BrowserHarness):
    def test_outline_graph_and_board_ignore_code(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Snippets")).to_have_count(1)
            self.jump(page, "Snippets")
            expect(page.locator("#current-file")).to_have_text("Snippets")

            # Outline: the two real headings, not the Python comment.
            page.click("#toggle-outline")
            items = page.locator("#panel-outline .outline-item .txt")
            expect(items).to_have_count(2)
            self.assertEqual(items.all_inner_texts(), ["Snippets", "Real heading"])

            # Graph: the real unresolved link is a ghost node; nothing in code is.
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            page.wait_for_function(f"() => {G}.positions().some(p => p.id === 'u:Ghost')")
            ids = page.evaluate(f"{G}.positions().map(p => p.id)")
            fakes = [i for i in ids if "Fake" in i]
            self.assertEqual(fakes, [], f"code became graph nodes: {ids}")
            page.keyboard.press("Escape")
            expect(page.locator("#graph-canvas")).to_be_hidden()

            # Task board: the real task only.
            page.keyboard.press("Control+Shift+g")
            expect(page.locator(".board-card", has_text="real task")).to_have_count(1)
            expect(page.locator(".board-card", has_text="fake task")).to_have_count(0)

        self.run_page({"Snippets.md": CODE_NOTE}, body)

    def test_a_fence_on_a_list_marker_line_does_not_hide_the_rest(self):
        """B129: the opening fence sits on the list marker line. The old index
        missed it, read the closing fence as an opening one, and hid every
        later heading and task from the Outline and the board."""
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="List fence")).to_have_count(1)
            self.jump(page, "List fence")
            expect(page.locator("#current-file")).to_have_text("List fence")

            # Outline: both real headings.
            page.click("#toggle-outline")
            items = page.locator("#panel-outline .outline-item .txt")
            expect(items).to_have_count(2)
            self.assertEqual(items.all_inner_texts(), ["List fence", "Real heading"])

            # Graph: the link after the fence is a ghost node; none from code.
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            page.wait_for_function(f"() => {G}.positions().some(p => p.id === 'u:Ghost')")
            ids = page.evaluate(f"{G}.positions().map(p => p.id)")
            self.assertEqual([i for i in ids if "Fake" in i], [], f"code became graph nodes: {ids}")
            page.keyboard.press("Escape")
            expect(page.locator("#graph-canvas")).to_be_hidden()

            # Task board: the real task only; the fenced one used to become a card.
            page.keyboard.press("Control+Shift+g")
            expect(page.locator(".board-card", has_text="real task")).to_have_count(1)
            expect(page.locator(".board-card", has_text="fake task")).to_have_count(0)

        self.run_page({"List fence.md": LIST_FENCE_NOTE}, body)


if __name__ == "__main__":
    unittest.main()
