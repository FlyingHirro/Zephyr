"""B90: a canvas card's text keeps its lines, and an unchanged edit writes nothing.

The edit dialog used a single-line input: the card's newlines were stripped
on the way in, and every Save of an untouched card still marked the board
dirty and rewrote the file. The probes open a card holding a multiline note,
check the dialog is a textarea holding the real text, Save without changing
anything (the file must not move), then edit and save with the lines intact.

Run: python tests/test_canvas_card_edit.py   (or: python -m unittest discover -s tests)
"""
import json
import time
import unittest

from test_note_switch import BrowserHarness


class CanvasCardEditTest(BrowserHarness):
    BOARD = {
        "nodes": [{
            "id": "n1", "type": "text", "x": 0, "y": 0, "width": 800, "height": 600,
            "text": "# Plan\n- first\n- second",
        }],
        "edges": [],
    }
    FILES = {"Board.canvas": json.dumps(BOARD).encode("utf-8")}

    def open_card(self, page):
        # The board fills the view after fit(), so the pane's middle is on the card.
        page.evaluate("""() => {
            const c = document.querySelector('#drawing-canvas');
            const r = c.getBoundingClientRect();
            c.dispatchEvent(new MouseEvent('dblclick', {
                bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
            }));
        }""")

    def test_the_edit_dialog_is_a_textarea_and_an_unchanged_save_writes_nothing(self):
        def body(page, root, expect):
            self.jump(page, "Board")
            expect(page.locator('#drawing-canvas')).to_be_visible()
            self.open_card(page)
            expect(page.locator('#modal-title')).to_have_text("Edit node")
            box = page.locator('#modal-body textarea')
            expect(box).to_have_count(1)
            self.assertEqual(box.input_value(), "# Plan\n- first\n- second",
                             "the dialog lost the card's lines")
            before = (root / "Board.canvas").read_bytes()
            requests = len(self.requests)
            page.click("#modal-ok")
            expect(page.locator('#modal')).to_be_hidden()
            time.sleep(1.5)   # past the 700 ms autosave window: nothing may have been written
            self.assertEqual(len(self.requests), requests,
                             "an unchanged card still wrote the file")
            self.assertEqual((root / "Board.canvas").read_bytes(), before,
                             "an unchanged card still rewrote the file")

        self.run_page(self.FILES, body)

    def test_an_edited_card_saves_with_its_lines_intact(self):
        def body(page, root, expect):
            self.jump(page, "Board")
            expect(page.locator('#drawing-canvas')).to_be_visible()
            self.open_card(page)
            box = page.locator('#modal-body textarea')
            expect(box).to_have_count(1)
            box.fill("# Plan\n- first\n- second\n- third")
            page.click("#modal-ok")
            expect(page.locator('#modal')).to_be_hidden()
            text = ""
            deadline = time.time() + 8
            while time.time() < deadline:
                text = (root / "Board.canvas").read_text(encoding="utf-8")
                if "- third" in text:
                    break
                time.sleep(0.2)
            else:
                self.fail("the edited card never reached the disk")
            self.assertIn("# Plan\n- first\n- second\n- third",
                          json.loads(text)["nodes"][0]["text"],
                          "the saved card lost its lines")

        self.run_page(self.FILES, body)


if __name__ == "__main__":
    unittest.main()