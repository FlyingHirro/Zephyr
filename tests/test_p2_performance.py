"""P2 checks, in a real browser against the Rust dev server: work the user cannot
see is not done, and the work they can see still is.

The dev server counts every command the page sends (harness_calls), so these checks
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


class GraphCalls:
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


class GraphWorkTest(GraphCalls, BrowserHarness):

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


class GraphFocusTest(GraphCalls, BrowserHarness):
    """A click focuses a note: the rest of the vault fades and its own name is drawn
    in full. Opening a note is a double-click. A probe that never clicks a node
    cannot prove any of it, so this one does."""

    G = "document.getElementById('graph-canvas').graph"

    def node_point(self, page, box):
        """The screen position of the first written note (never a ghost link).
        Returns id, name, x and y in page coordinates."""
        cam = page.evaluate(f"{self.G}.camera()")
        picked = page.evaluate(
            f"() => document.getElementById('graph-canvas').graph.positions().find(p => !p.id.startsWith('u:'))")
        self.assertIsNotNone(picked, "no written note was drawn")
        return picked["id"], box["x"] + (picked["x"] - cam["x"]) * cam["scale"], \
            box["y"] + (picked["y"] - cam["y"]) * cam["scale"]

    def test_a_click_focuses_a_note_and_a_double_click_opens_it(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Hub")).to_have_count(1)
            self.jump(page, "Hub")
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            self.ticks_settle(page)
            box = page.locator("#graph-canvas").bounding_box()
            self.assertEqual(page.evaluate(f"{self.G}.selected()"), None)
            self.assertEqual(page.evaluate(f"{self.G}.dimmed()"), 0)

            # A click with no movement: focus, not navigation.
            node_id, sx, sy = self.node_point(page, box)
            page.mouse.move(sx, sy)
            page.mouse.down()
            page.mouse.up()
            focus = page.evaluate(f"{self.G}.selected()")
            self.assertIsNotNone(focus, "the click selected nothing")
            self.assertEqual(focus["id"], node_id, focus)
            self.assertGreater(page.evaluate(f"{self.G}.dimmed()"), 0,
                               "a focused note should leave the rest of the vault faded")
            # The graph is still the graph: the note did not open.
            expect(page.locator("#graph-canvas")).to_be_visible()
            name = focus["name"]

            # A click on empty space clears the focus.
            page.mouse.move(box["x"] + 10, box["y"] + box["height"] - 10)
            page.mouse.down()
            page.mouse.up()
            self.assertEqual(page.evaluate(f"{self.G}.selected()"), None)
            self.assertEqual(page.evaluate(f"{self.G}.dimmed()"), 0)

            # A double-click on the note opens it and leaves graph view.
            node_id, sx, sy = self.node_point(page, box)
            self.assertEqual(node_id, focus["id"], "the note moved under the pointer mid-probe")
            page.mouse.dblclick(sx, sy)
            expect(page.locator("#graph-canvas")).to_be_hidden()
            expect(page.locator("#current-file")).to_have_text(name)

        self.run_page(LINKED, body)


def png(width, height):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "dev" / "bench"))
    import make_vault
    return make_vault.png(width, height, width * 1000 + height)


class GraphStillTest(GraphCalls, BrowserHarness):
    """A settled graph stays still when the index is refreshed but its notes and
    links are the same: a refresh is not a reason to move. (The fallback poll
    refreshes every 15 seconds, and the native watcher reports every change; each
    one used to re-seed the layout and shake the nodes.) A real new link still
    moves it."""

    G = "document.getElementById('graph-canvas').graph"

    def open_settled(self, page, expect):
        expect(page.locator(".tree-name", has_text="Hub")).to_have_count(1)
        self.jump(page, "Hub")
        page.keyboard.press("Control+g")
        expect(page.locator("#graph-canvas")).to_be_visible()
        self.ticks_settle(page)
        return page.evaluate(f"{self.G}.positions()")

    def drift(self, a, b):
        return max(abs(p["x"] - q["x"]) + abs(p["y"] - q["y"]) for p, q in zip(a, b))

    def changed(self, page):
        """What the native watcher does: tell the page the vault changed."""
        page.evaluate("window.__TAURI__.event.emit('vault-changed')")

    def test_a_refresh_with_the_same_notes_and_links_moves_nothing(self):
        def body(page, root, expect):
            settled = self.open_settled(page, expect)
            self.calls(page, reset=True)
            for _ in range(3):
                self.changed(page)
                page.wait_for_timeout(700)
            self.ticks_settle(page)
            # B134 stage 3: the refreshes ask for the changes since the page's
            # generation - counted by either route.
            calls = self.calls(page)
            self.assertGreaterEqual(calls.get("vault_index", 0) + calls.get("vault_index_delta", 0), 3,
                                    "the refreshes happened")
            self.assertEqual(self.graph_calls(page), {"graph_seed": 0, "graph_tick": 0, "graph_stop": 0})
            self.assertEqual(self.drift(settled, page.evaluate(f"{self.G}.positions()")), 0)

        self.run_page(LINKED, body)

    def test_a_new_link_still_moves_it(self):
        def body(page, root, expect):
            settled = self.open_settled(page, expect)
            self.calls(page, reset=True)
            (root / "Beta.md").write_bytes(b"# Beta\n\n[[Gamma]] [[Hub]]\n")
            self.changed(page)
            self.ticks_settle(page)
            self.assertEqual(self.graph_calls(page)["graph_seed"], 1)
            self.assertGreater(self.drift(settled, page.evaluate(f"{self.G}.positions()")), 1)

        self.run_page(LINKED, body)


class GraphGenerationTest(GraphCalls, BrowserHarness):
    def test_closing_the_graph_while_its_seed_is_on_its_way_leaves_no_layout_behind(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Hub")).to_have_count(1)
            self.jump(page, "Hub")
            page.evaluate("() => window.__TAURI__.core.invoke('harness_delay',"
                          " {ms: 900, commands: ['graph_seed'], times: 1})")
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            page.wait_for_timeout(150)                   # the seed is in flight
            page.keyboard.press("Escape")                # close before it lands
            expect(page.locator("#graph-canvas")).to_be_hidden()
            page.wait_for_timeout(1500)                  # the seed lands after the stop
            self.assertFalse(self.server.state()["graph"], "the backend kept a layout nobody can see")
            expect(page.locator("#modal")).to_be_hidden()   # a refused late seed is not an error
            self.assertEqual(self.graph_calls(page)["graph_tick"], 0)
            # Opening it again works normally.
            page.keyboard.press("Control+g")
            self.ticks_settle(page)
            self.assertTrue(self.server.state()["graph"])
            self.assertEqual(page.evaluate("document.getElementById('graph-canvas').graph.backend()"), "rust")

        self.run_page(LINKED, body)


class SaveRefreshIndexTest(GraphCalls, BrowserHarness):
    """B134: a save's index refresh must not force a full rebuild - the
    backend patches the cached index from the changed paths in a few
    milliseconds instead of scanning the vault. The dev server counts the
    forced vault_index calls apart, so this checks a count, not a time."""

    FILES = LINKED

    def test_a_save_refreshes_the_index_without_forcing(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.calls(page, reset=True)
            page.fill("#editor", "# Alpha\n\nsaved words for the index")
            page.keyboard.press("Control+s")
            # The afterSave timer (800 ms) asks for the refresh; the watcher's
            # own sync asks too, unforced. Give the timer room to fire.
            page.wait_for_timeout(2500)
            detail = page.evaluate(
                "() => window.__TAURI__.core.invoke('harness_calls',"
                " {reset: false, detail: true})")
            # B134 stage 3: the save's refresh asks for the changes since the
            # page's generation - counted by either route.
            calls = detail["calls"]
            self.assertGreaterEqual(calls.get("vault_index", 0) + calls.get("vault_index_delta", 0), 1,
                                    "the save never refreshed the index")
            self.assertEqual(detail["forced_index"], 0,
                             "the save's refresh forced a full index rebuild")

        self.run_page(self.FILES, body)


class SlimIndexTest(GraphCalls, BrowserHarness):
    """B134 stage 2: the refresh carries no edges and no backlinks. The graph
    fetches its edges when it opens; the links panel its backlinks per note -
    both counted here, so the check does not depend on the machine's speed."""

    FILES = LINKED

    def test_graph_and_panel_fetch_what_the_refresh_no_longer_carries(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "# Alpha\n\n[[Beta]] [[Hub]]\n")
            # Alpha has two backlinks: Hub and Delta link to it. The panel
            # fills from the per-note command now.
            expect(page.locator("#backlinks-list .link-item")).to_have_count(2)
            # The graph fetches its edges when it opens.
            self.calls(page, reset=True)
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            self.ticks_settle(page)
            counts = self.calls(page)
            self.assertGreaterEqual(counts.get("graph_edges", 0), 1, counts)

        self.run_page(self.FILES, body)

    def test_a_typing_burst_carries_changes_not_the_vault(self):
        """B134 stage 3: the save's refresh folds the change into the page's
        copy of the index instead of resending it - counted, not timed."""
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "# Alpha\n\n[[Beta]] [[Hub]]\n")
            self.calls(page, reset=True)
            page.click("#editor")
            page.keyboard.press("Control+End")
            page.keyboard.type(" See [[Zeta]]")
            expect(self.badge(page)).to_contain_text("Saved")
            # The merged index feeds the stats: the vault already carries one
            # unresolved link (Gamma's [[Missing]]), so the new [[Zeta]] makes
            # two - and "2 unresolved" is text only the merged index renders.
            # The expect waits for the refresh to land and render.
            expect(page.locator("#stat-index")).to_contain_text("2 unresolved")
            counts = self.calls(page)
            self.assertGreaterEqual(counts.get("vault_index_delta", 0), 1, counts)
            self.assertEqual(counts.get("vault_index", 0), 0, counts)

        self.run_page(self.FILES, body)


class PreviewImageTest(BrowserHarness):
    """Found by the P2.2 benchmark: on Linux and macOS no image in a preview ever
    loaded (the absolute path lost its leading slash), a folder with a space in
    its name split in two, and two notes using the same relative name could show
    each other's picture."""

    def shown_sizes(self, page, expect, count):
        expect(page.locator("#preview img")).to_have_count(count)
        page.wait_for_function(
            "(n) => [...document.querySelectorAll('#preview img')].every(i => i.complete && i.naturalWidth > 0"
            " || i.classList.contains('missing'))", arg=count)
        return page.eval_on_selector_all(
            "#preview img", "imgs => imgs.map(i => i.classList.contains('missing') ? i.title : i.naturalWidth)")

    def test_images_load_relative_to_their_own_note(self):
        files = {
            "Root note.md": b"# Root\n\n![a](.attachments/pic.png)\n![b](.attachments/wide.png)\n",
            ".attachments/pic.png": png(30, 20),
            ".attachments/wide.png": png(90, 20),
            "My Notes/Inner note.md": b"# Inner\n\n![c](.attachments/pic.png)\n![d](../.attachments/wide.png)\n",
            "My Notes/.attachments/pic.png": png(50, 20),
        }

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Root note")).to_have_count(1)
            self.jump(page, "Root note")
            page.keyboard.press("Control+p")
            self.assertEqual(self.shown_sizes(page, expect, 2), [30, 90])
            page.keyboard.press("Control+p")
            self.jump(page, "Inner note")
            expect(page.locator("#current-file")).to_have_text("Inner note")
            page.keyboard.press("Control+p")
            # Its own pic.png (50 wide), not the root note's, and a path out of its folder.
            self.assertEqual(self.shown_sizes(page, expect, 2), [50, 90])

        self.run_page(files, body)


class StaleSearchTest(BrowserHarness):
    """Found by the P2.2 benchmark at 10,000 notes: three renders out of four
    showed results for an older query than the one in the box."""

    def test_a_slow_early_search_never_replaces_the_latest_results(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Zephyr notes")).to_have_count(1)
            # The first search (for "zep") answers 1.5 s late; the second is quick.
            page.evaluate("() => window.__TAURI__.core.invoke('harness_delay',"
                          " {ms: 1500, commands: ['search_files'], times: 1})")
            page.click("#search-input")
            page.keyboard.type("zep", delay=30)
            page.wait_for_timeout(400)                  # past the debounce: "zep" is asked
            page.keyboard.type("hyr", delay=30)
            lit = page.locator("#search-results b").first
            expect(lit).to_have_text("zephyr", ignore_case=True)
            page.wait_for_timeout(1800)                 # the late "zep" answer lands now
            words = page.eval_on_selector_all("#search-results b", "bs => bs.map(b => b.textContent.toLowerCase())")
            self.assertTrue(words and all(w == "zephyr" for w in words), words)
            self.assertEqual(page.input_value("#search-input"), "zephyr")

        self.run_page({"Zephyr notes.md": b"# Zephyr notes\n\nzephyr wind\nzeppelin\n",
                       "Other.md": b"zeppelin only\n"}, body)


class LongListTest(BrowserHarness):
    """Found by the P2.2 benchmark at 10,000 notes: the board drew all ~30,000
    cards (an outside edit took 6 s to show), and the Tasks panel rebuilt every
    row on every autosave while hidden behind the Links tab."""

    TASKS = "".join(f"- [ ] chore {i}\n" for i in range(700)).encode()

    def test_the_board_draws_a_page_per_column_and_counts_them_all(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Chores")).to_have_count(1)
            page.keyboard.press("Control+Shift+g")
            column = page.locator(".board-col[data-col='backlog']")
            expect(column.locator(".board-count")).to_have_text("700")
            expect(column.locator(".board-card")).to_have_count(300)
            column.locator(".list-more").click()
            expect(column.locator(".board-card")).to_have_count(600)
            column.locator(".list-more").click()
            expect(column.locator(".board-card")).to_have_count(700)
            expect(column.locator(".list-more")).to_have_count(0)

        self.run_page({"Chores.md": self.TASKS}, body)

    def test_the_tasks_panel_is_drawn_only_when_shown_and_a_page_at_a_time(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Chores")).to_have_count(1)
            self.jump(page, "Notes")
            page.fill("#editor", "edited, so the vault refreshes\n")
            expect(self.badge(page)).to_contain_text("Saved")
            page.wait_for_timeout(1200)                 # the post-save refresh has run
            self.assertEqual(page.locator("#panel-tasks .task-row").count(), 0)
            page.locator(".tab[data-tab='tasks']").click()
            expect(page.locator("#panel-tasks .task-row")).to_have_count(300)
            page.locator("#panel-tasks .list-more").click()
            expect(page.locator("#panel-tasks .task-row")).to_have_count(600)
            # Ticking a task from the panel still works and the panel stays current.
            page.locator("#panel-tasks .task-row").first.click()
            expect(page.locator("#panel-tasks .task-row.done")).to_have_count(1)

        self.run_page({"Chores.md": self.TASKS, "Notes.md": b"x\n"}, body)


class TreeTest(BrowserHarness):
    """Opening a note moves the tree's highlight instead of redrawing the tree,
    except when the tree is ordered by what was opened last."""

    def active(self, page):
        return page.eval_on_selector_all(".tree-item.active .tree-name", "els => els.map(e => e.textContent)")

    def names(self, page):
        return page.eval_on_selector_all(".tree-item .tree-name", "els => els.map(e => e.textContent)")

    def test_the_highlight_follows_the_open_note_and_the_recent_order_follows_too(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Charlie")).to_have_count(1)
            self.jump(page, "Bravo")
            expect(page.locator("#current-file")).to_have_text("Bravo")
            self.assertEqual(self.active(page), ["Bravo"])
            first_row = page.locator(".tree-item").first.element_handle()
            self.jump(page, "Charlie")
            expect(page.locator("#current-file")).to_have_text("Charlie")
            self.assertEqual(self.active(page), ["Charlie"])
            # Same row nodes: the tree was not rebuilt to move the highlight.
            self.assertTrue(page.evaluate("(row) => row.isConnected", first_row))
            self.assertEqual(self.names(page), ["Alpha", "Bravo", "Charlie"])
            # Ordered by recent use, opening a note reorders the tree.
            page.evaluate("() => { const p = JSON.parse(localStorage.getItem('zephyr:prefs') || '{}');"
                          " p.treeSort = 'recent'; localStorage.setItem('zephyr:prefs', JSON.stringify(p)); }")
            page.reload()
            page.click("#open-folder")
            expect(page.locator(".tree-name", has_text="Charlie")).to_have_count(1)
            self.jump(page, "Alpha")
            expect(page.locator("#current-file")).to_have_text("Alpha")
            self.assertEqual(self.names(page), ["Alpha", "Charlie", "Bravo"])
            self.assertEqual(self.active(page), ["Alpha"])

        self.run_page({"Alpha.md": b"a\n", "Bravo.md": b"b\n", "Charlie.md": b"c\n"}, body)


class BoardMoveTest(BrowserHarness):
    """P2.3, before the board moved to src/views/kanban.js: one move is one task
    edit, of the task that was dragged, and nothing else in the file changes.
    The board's own checks (BoardDateTest, LongListTest, WideBoardTest) cover
    its dates, paging and width."""

    NOTE = b"# Chores\r\n\r\n- [ ] first\r\n- [ ] second\r\n  - [ ] nested third\r\ntrailing text"

    def test_one_drag_is_one_edit_of_one_line(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Chores")).to_have_count(1)
            page.keyboard.press("Control+Shift+g")
            card = page.locator(".board-card", has_text="second")
            expect(card).to_have_count(1)
            card.drag_to(page.locator(".board-col[data-col='done']"))
            expect(page.locator(".board-col[data-col='done'] .board-card", has_text="second")).to_have_count(1)
            page.wait_for_timeout(400)
            edits = [args for cmd, args in self.requests if cmd == "apply_task_edit"]
            self.assertEqual(len(edits), 1, edits)
            self.assertEqual(edits[0]["line"], 4)
            self.assertEqual(edits[0]["expectedText"], "second")
            self.assertEqual((root / "Chores.md").read_bytes(), self.NOTE.replace(b"- [ ] second", b"- [x] second"))
            # The other cards are where they were.
            expect(page.locator(".board-col[data-col='backlog'] .board-card")).to_have_count(2)
            # Clicking a card still opens its note at the task's line.
            page.locator(".board-card", has_text="first").click()
            expect(page.locator("#current-file")).to_have_text("Chores")

        self.run_page({"Chores.md": self.NOTE}, body, watch=("apply_task_edit",))

class DatabaseStateTest(BrowserHarness):
    """P2.3: the table owns its state in src/views/database.js. A new vault
    clears the folder and the filter and loads that vault's rows; the sort the
    user chose survives, as it did when the state lived in app.js."""

    def test_a_new_vault_starts_the_table_again_but_keeps_the_sort(self):
        from tempfile import TemporaryDirectory

        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Alpha")).to_have_count(1)
            page.click("#toggle-table") if page.locator("#toggle-table").is_visible() else page.keyboard.press("Control+Shift+v")
            expect(page.locator(".table-count")).to_have_text("3 notes")
            page.locator(".table-folders .chip-btn", has_text="Projects").click()
            expect(page.locator(".table-count")).to_have_text("2 notes")
            page.fill(".table-filter", "beta")
            expect(page.locator(".table-count")).to_have_text("1 of 2 notes")
            page.locator(".table-sort .chip-btn", has_text="words").click()
            expect(page.locator(".table-sort .chip-btn.active")).to_contain_text("words")
            with TemporaryDirectory() as other:
                (Path(other) / "OnlyInB.md").write_bytes(b"b\n")
                self.server.set_vault(Path(other).resolve())
                page.click("#open-folder")
                expect(page.locator(".tree-name", has_text="OnlyInB")).to_have_count(1)
                page.keyboard.press("Control+Shift+v")
                expect(page.locator(".table-count")).to_have_text("1 notes")
                expect(page.locator(".table-filter")).to_have_value("")
                expect(page.locator(".table-folders .chip-btn.active")).to_have_text("Whole vault")
                expect(page.locator(".table-sort .chip-btn.active")).to_contain_text("words")

        self.run_page({"Alpha.md": b"a\n", "Projects/Beta.md": b"beta\n", "Projects/Gamma.md": b"g\n"}, body)


def hub_vault(notes=180, spokes=60, extras=4):
    """A vault shaped like a real one: three hub notes, every note linking a few,
    and hub mentions repeated so the index has to treat a link as a relation."""
    files = {}
    for h in range(3):
        targets = [f"[[Note {(h * 7 + i * 11) % notes}]]" for i in range(spokes)]
        files[f"Hub {h}.md"] = f"# Hub {h}\n\n{' '.join(targets)}\n\n{' '.join(targets[:12])}\n".encode("utf-8")
    for i in range(notes):
        targets = [f"[[Note {(i * 5 + 3 + k * 17) % notes}]]" for k in range(extras)]
        files[f"Note {i}.md"] = f"# Note {i}\n\n{' '.join(targets)}\n".encode("utf-8")
    return files


class GraphCrowdingTest(GraphCalls, BrowserHarness):
    """A large vault in the graph pane. Before the fix the layout collapsed into a
    fixed-size knot: notes drawn on top of each other, every name piled on the next.
    The page's own probe reports the crowding, so this checks what the user is shown."""

    G = "document.getElementById('graph-canvas').graph"

    def test_a_large_vault_gets_a_map_not_a_knot(self):
        def body(page, root, expect):
            expect(page.locator(".tree-name", has_text="Hub 0")).to_have_count(1)
            self.jump(page, "Hub 0")
            page.keyboard.press("Control+g")
            expect(page.locator("#graph-canvas")).to_be_visible()
            self.ticks_settle(page)

            stats = page.evaluate(f"{self.G}.crowdingStats()")
            self.assertGreaterEqual(stats["nodes"], 180, stats)
            self.assertLessEqual(stats["overlapping"], 6,
                                 f"{stats['overlapping']} notes are drawn on top of each other")
            self.assertGreaterEqual(stats["nearestScreen"], 14, stats)
            self.assertGreater(stats["labels"], 0, "no names drawn at all")
            self.assertLessEqual(stats["labels"], stats["nodes"], stats)

            # A repeated [[link]] is one relation between two notes, not several springs.
            index = page.evaluate("(root) => window.__TAURI__.core.invoke('vault_index', {root, force: true})",
                                  str(root))
            pairs = {tuple(sorted((e["from"], e["to"]))) for e in index["edges"]}
            self.assertEqual(len(index["edges"]), len(pairs), "repeated mentions became extra edges")
            self.assertEqual(index["stats"]["edges"], len(pairs))

            # The hubs are the biggest nodes, and a hub is capped, not enormous.
            biggest = max(page.evaluate(f"{self.G}.positions()"), key=lambda p: p["r"])
            self.assertTrue(Path(biggest["id"]).name.startswith("Hub"), biggest)
            self.assertLessEqual(biggest["r"], 13, biggest)

        self.run_page(hub_vault(), body)


if __name__ == "__main__":
    unittest.main()
