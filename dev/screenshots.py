"""Dev-only: regenerate the README screenshots in docs/screenshots/.

Serves the real frontend through the Rust dev server against a throwaway copy of
examples/vault plus a generated cluster of linked notes (so the graph has some
shape), and captures it in Chromium at 2x. Needs the playwright package.

    python dev/screenshots.py
"""
import datetime
import shutil
import tempfile
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "screenshots"
sys.path.insert(0, str(ROOT / "tests"))
from devserver import DevServer  # noqa: E402
VIEW = {"width": 1360, "height": 820}


def seed(vault: Path) -> None:
    shutil.copytree(ROOT / "examples" / "vault", vault, dirs_exist_ok=True)
    topics = ["Research", "Writing", "Garden", "Reading", "Travel", "Recipes"]
    for i, topic in enumerate(topics):
        folder = vault / topic
        folder.mkdir(exist_ok=True)
        (folder / f"{topic}.md").write_text(
            f"# {topic}\n\nHub for {topic.lower()} notes. Back to [[welcome]].\n", encoding="utf-8")
        for k in range(7):
            links = f"[[{topic}]] [[{topic} {(k + 3) % 7}]]"
            if k == 0:
                links += f" [[{topics[(i + 1) % len(topics)]}]]"
            # Spread the tasks over the board: overdue, today, upcoming, backlog, done.
            offset = (-2, 0, 3, None, "done", 1, None)[k]
            if offset == "done":
                task = f"- [x] {topic.lower()} draft {k}"
            elif offset is None:
                task = f"- [ ] someday: {topic.lower()} idea {k}"
            else:
                due = datetime.date.today() + datetime.timedelta(days=offset)
                task = f"- [ ] {topic.lower()} step {k} \N{CALENDAR} {due.isoformat()}"
            (folder / f"{topic} {k}.md").write_text(
                f"# {topic} {k}\n\n{links}\n\n{task}\n", encoding="utf-8")


def main() -> None:
    from playwright.sync_api import sync_playwright

    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as folder:
        vault = Path(folder).resolve()
        seed(vault)
        with DevServer(vault, timeout=60) as server:
            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                page = browser.new_page(viewport=VIEW, device_scale_factor=2)
                page.goto(server.url)
                page.click("#open-folder")
                page.locator(".tree-name", has_text="welcome").first.click()
                page.click("#editor")                     # the shortcut acts from the editor
                page.keyboard.press("Control+e")          # split: editor and preview
                page.wait_for_timeout(600)
                page.screenshot(path=str(OUT / "editor.png"))

                page.keyboard.press("Control+e")
                page.keyboard.press("Control+g")
                # Polled from here: the page's CSP refuses wait_for_function's eval.
                for _ in range(200):
                    if page.evaluate("(() => { const g = document.getElementById('graph-canvas').graph;"
                                     " return !!g && g.positions().length > 20; })()"):
                        break
                    page.wait_for_timeout(100)
                page.wait_for_timeout(4000)               # let the layout settle
                page.evaluate("document.getElementById('graph-canvas').graph.fit()")
                page.wait_for_timeout(500)
                page.screenshot(path=str(OUT / "graph.png"))

                page.keyboard.press("Escape")
                page.keyboard.press("Control+Shift+g")
                page.wait_for_selector(".board-card")
                page.get_by_role("button", name="Full width").click()
                page.wait_for_timeout(400)
                page.screenshot(path=str(OUT / "tasks.png"))
                browser.close()
    for name in ("editor.png", "graph.png", "tasks.png"):
        print(f"wrote {OUT / name} ({(OUT / name).stat().st_size} bytes)")


if __name__ == "__main__":
    main()
