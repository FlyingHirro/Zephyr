"""P2 checks, in a real browser against the dev IPC harness: work the user cannot
see is not done, and the work they can see still is.

The harness counts every command the page sends (harness_calls), so these checks
count requests rather than time anything: a count does not depend on how fast the
machine running the suite is.

Run: python -m unittest tests.test_p2_performance
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_note_switch import BrowserHarness  # noqa: E402

GRAPH_CALLS = ("graph_seed", "graph_tick", "graph_stop")

# A small linked vault: enough nodes and edges that a layout has work to do.
LINKED = {
    "Hub.md": b"# Hub\n\n[[Alpha]] [[Beta]] [[Gamma]] [[Delta]]\n",
    "Alpha.md": b"# Alpha\n\n[[Beta]] [[Hub]]\n",
    "Beta.md": b"# Beta\n\n[[Gamma]]\n",
    "Gamma.md": b"# Gamma\n\n[[Delta]] [[Missing]]\n",
    "Delta.md": b"# Delta\n\n[[Alpha]]\n",
}


class GraphWorkTest(BrowserHarness):
    def calls(self, page, reset=False):
        return page.evaluate(
            "(reset) => window.__TAURI__.core.invoke('harness_calls', {reset})", reset)

    def graph_calls(self, page, reset=False):
        counts = self.calls(page, reset)
        return {name: counts.get(name, 0) for name in GRAPH_CALLS}

    def ticks_settle(self, page, within_ms=8000):
        """Wait until graph_tick stops being asked for; return how many there were."""
        last, still = -1, 0
        for _ in range(within_ms // 250):
            page.wait_for_timeout(250)
            now = self.calls(page).get("graph_tick", 0)
            still = still + 1 if now == last else 0
            if still >= 3:
                return now
            last = now
        self.fail(f"graph_tick never stopped: {last} after {within_ms}ms")

    def test_an_editor_only_session_asks_for_no_layout(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Hub")).to_have_count(1)
            self.jump(page, "Hub")
            expect(page.locator("#current-file")).to_have_text("Hub")
            # Typing, autosave, Ctrl+S, switching notes, a forced index refresh:
            # each of these used to reseed and tick a graph nobody was looking at.
            page.fill("#editor", "# Hub\n\n[[Alpha]] [[Beta]] [[Epsilon]]\n")
            expect(self.badge(page)).to_contain_text("Saved")
            self.jump(page, "Alpha")
            expect(page.locator("#current-file")).to_have_text("Alpha")
            page.fill("#editor", "# Alpha\n\n[[Hub]] edited\n")
            page.keyboard.press("Control+s")
            expect(self.badge(page)).to_contain_text("Saved")
            self.jump(page, "Gamma")
            page.keyboard.press("Control+Shift+v")          # the table, then back
            page.keyboard.press("Escape")
            page.wait_for_timeout(1500)
            self.assertEqual(self.graph_calls(page), {"graph_seed": 0, "graph_tick": 0, "graph_stop": 0})

        self.run_page(LINKED, body)

    def test_the_graph_still_settles_pans_zooms_and_drags_and_stops_when_left(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Hub")).to_have_count(1)
            self.jump(page, "Hub")
            self.calls(page, reset=True)
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            graph = "document.getElementById('graph-canvas').graph"
            # It seeds once, ticks while it settles, then stops asking.
            settled = self.ticks_settle(page)
            counts = self.graph_calls(page)
            self.assertEqual(counts["graph_seed"], 1, counts)
            self.assertGreater(settled, 0, counts)
            self.assertEqual(page.evaluate(f"{graph}.nodeCount()"), 6)     # five notes and [[Missing]]
            self.assertEqual(page.evaluate(f"{graph}.backend()"), "rust")

            # Pan: dragging empty space moves the camera.
            box = page.locator("#graph-canvas").bounding_box()
            before = page.evaluate(f"{graph}.camera()")
            page.mouse.move(box["x"] + 12, box["y"] + box["height"] - 12)
            page.mouse.down()
            page.mouse.move(box["x"] + 80, box["y"] + box["height"] - 60, steps=5)
            page.mouse.up()
            after = page.evaluate(f"{graph}.camera()")
            self.assertNotEqual((before["x"], before["y"]), (after["x"], after["y"]))

            # Zoom: the wheel changes the scale.
            page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page.mouse.wheel(0, -200)
            self.assertNotEqual(page.evaluate(f"{graph}.camera()")["scale"], after["scale"])

            # Drag a node: it follows the pointer, and the layout ticks while held.
            self.ticks_settle(page)
            cam = page.evaluate(f"{graph}.camera()")
            node = page.evaluate(f"{graph}.positions()[0]")
            sx = box["x"] + (node["x"] - cam["x"]) * cam["scale"]
            sy = box["y"] + (node["y"] - cam["y"]) * cam["scale"]
            held_from = self.calls(page).get("graph_tick", 0)
            page.mouse.move(sx, sy)
            page.mouse.down()
            page.mouse.move(sx + 40, sy + 30, steps=8)
            page.wait_for_timeout(300)
            self.assertEqual(page.evaluate(f"{graph}.dragging()")["id"], node["id"])
            self.assertGreater(self.calls(page).get("graph_tick", 0), held_from)
            page.mouse.up()
            moved = page.evaluate(f"{graph}.positions()").__iter__()
            moved = next(p for p in moved if p["id"] == node["id"])
            self.assertGreater(abs(moved["x"] - node["x"]) + abs(moved["y"] - node["y"]), 5)

            # Leaving mid-settle stops the layout here and in the backend, and a
            # tick already on its way does not start it again.
            page.evaluate(f"{graph}.fit()")
            page.mouse.down()          # (released below: a stray press must not hold a node)
            page.mouse.up()
            page.keyboard.press("Escape")
            expect(page.locator("#graph-canvas")).to_be_hidden()
            page.wait_for_timeout(200)
            stopped_at = self.graph_calls(page)
            self.assertGreaterEqual(stopped_at["graph_stop"], 1, stopped_at)
            page.wait_for_timeout(1200)
            self.assertEqual(self.graph_calls(page)["graph_tick"], stopped_at["graph_tick"])

            # Editing while it is hidden costs nothing; coming back reseeds once.
            self.calls(page, reset=True)
            page.fill("#editor", "# Hub\n\n[[Alpha]] [[Zeta]]\n")
            expect(self.badge(page)).to_contain_text("Saved")
            page.wait_for_timeout(800)
            self.assertEqual(self.graph_calls(page), {"graph_seed": 0, "graph_tick": 0, "graph_stop": 0})
            page.keyboard.press("Control+g")
            self.ticks_settle(page)
            self.assertEqual(self.graph_calls(page)["graph_seed"], 1)
            names = page.evaluate(f"{graph}.positions().map(p => p.id)")
            self.assertIn("u:Zeta", names)       # the edit made while hidden is drawn

        self.run_page(LINKED, body)


if __name__ == "__main__":
    unittest.main()
