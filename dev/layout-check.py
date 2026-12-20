#!/usr/bin/env python3
"""Render the real UI in Chromium and assert the things a screenshot can lie about.

Complaints this exists for: the note filling its pane, zen stripping the chrome, the
brand name spilling onto the vault buttons, the header hairlines sitting above where
they belong, and the two side bars being resizable.

    python dev/layout-check.py        (needs the playwright package)

The page runs against the Rust dev server over a throwaway vault with one note
open: with nothing open the pane shows the welcome screen, not the editor.
"""
import contextlib
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'tests'))
NOTE = '# Layout\n\n' + '\n\n'.join(f'Paragraph {i}: the quick brown fox jumps over the lazy dog.' for i in range(1, 30)) + '\n'


def main():
    from playwright.sync_api import sync_playwright

    from devserver import DevServer

    fails = []

    def check(name, ok, detail=''):
        print(('ok   ' if ok else 'FAIL ') + name + (f'   — {detail}' if detail else ''))
        if not ok:
            fails.append(name)

    with contextlib.ExitStack() as stack:
        vault = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        (vault / 'Layout.md').write_text(NOTE, encoding='utf-8')
        server = stack.enter_context(DevServer(vault))
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={'width': 1100, 'height': 720})
        page.goto(server.url)
        page.click('#open-folder')
        page.locator('.tree-name', has_text='Layout').click()
        page.wait_for_selector('#editor-host .cm-line')
        page.wait_for_timeout(350)

        def box(sel):
            js = ("() => { const n = document.querySelector('" + sel + "');"
                  " const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }")
            return page.evaluate(js)

        def shown(sel):
            js = ("() => { const n = document.querySelector('" + sel + "');"
                  " return getComputedStyle(n).display !== 'none' && n.getBoundingClientRect().width > 0; }")
            return page.evaluate(js)

        def brand_gap():
            js = ("() => { const b = document.querySelector('.brand').getBoundingClientRect();"
                  " const t = document.querySelector('#open-folder').getBoundingClientRect();"
                  " return { gap: t.left - b.right, logo: b.width }; }")
            return page.evaluate(js)

        # 1. The note owns the pane, not a strip at the bottom of it.
        wrap, ed = box('#editor-wrapper'), box('#editor-host')
        check('the editor fills its pane',
              abs(ed['h'] - wrap['h']) < 2 and abs(ed['w'] - wrap['w']) < 2,
              f"editor {ed['w']:.0f}x{ed['h']:.0f} in a {wrap['w']:.0f}x{wrap['h']:.0f} pane")

        # 2. Header hairlines sit level with the buttons they split. Measured in a
        # window wide enough that every cluster (and so every hairline) is shown.
        page.set_viewport_size({'width': 1700, 'height': 720})
        page.wait_for_timeout(150)
        seps = page.evaluate("() => [...document.querySelectorAll('.action-sep')]"
                             ".map(n => { const r = n.getBoundingClientRect(); return r.y + r.height / 2; })")
        btn = page.evaluate("() => { const r = document.querySelector('.editor-actions .icon-btn')"
                            ".getBoundingClientRect(); return r.y + r.height / 2; }")
        check('the header hairlines are centred on the buttons',
              seps and all(abs(y - btn) < 3 for y in seps), f"seps {seps} vs button {btn:.1f}")
        page.set_viewport_size({'width': 1100, 'height': 720})
        page.wait_for_timeout(150)

        # 3. The brand name cannot spill onto the vault buttons.
        clip = page.evaluate("() => ({ hidden: getComputedStyle(document.querySelector('.brand')).overflow === 'hidden',"
                             " ell: getComputedStyle(document.querySelector('.brand > span')).textOverflow === 'ellipsis' })")
        check('the brand clips instead of overflowing', clip['hidden'] and clip['ell'], str(clip))
        pinch = page.evaluate("() => { const prev = document.documentElement.style.getPropertyValue('--sidebar-w');"
                              " document.documentElement.style.setProperty('--sidebar-w', '180px');"
                              " const b = document.querySelector('.brand').getBoundingClientRect();"
                              " const t = document.querySelector('#open-folder').getBoundingClientRect();"
                              " const name = document.querySelector('.brand > span');"
                              " const out = { gap: t.left - b.right, logo: b.width,"
                              " clipped: name.scrollWidth >= name.clientWidth };"
                              " document.documentElement.style.setProperty('--sidebar-w', prev);"
                              " return out; }")
        check('at the narrowest sidebar the logo and the buttons do not overlap',
              pinch['gap'] >= 0 and pinch['logo'] > 20, str(pinch))

        # 4. Zen mode really strips the chrome.
        page.keyboard.press('Control+Shift+z')
        page.wait_for_timeout(200)
        check('Ctrl+Shift+Z turns zen on', page.evaluate("() => document.body.classList.contains('zen')"))
        for sel in ['#sidebar', '#right-panel', '#status-bar', '#resize-sidebar', '#resize-panel']:
            check(f'zen hides {sel}', not shown(sel))
        cont = box('#editor-container')
        check('zen keeps the pane in the middle column', cont['w'] > 1080, f"container {cont['w']:.0f}px")
        pane, zen_ed = box('#editor-wrapper'), box('#editor-host')
        check('zen gives the note the whole window',
              zen_ed['w'] > pane['w'] - 2 and zen_ed['h'] > pane['h'] - 2,
              f"editor {zen_ed['w']:.0f}x{zen_ed['h']:.0f} of a {pane['w']:.0f}x{pane['h']:.0f} window")
        # Where the text starts, past the margin and the fold gutter.
        pad = page.evaluate("() => document.querySelector('#editor .cm-line').getBoundingClientRect().left"
                            " - document.getElementById('editor-host').getBoundingClientRect().left")
        check('zen keeps the text off the far wall', pad > 90, f"text starts {pad:.0f}px in")
        page.keyboard.press('Escape')
        page.wait_for_timeout(200)
        check('Esc brings the chrome back',
              not page.evaluate("() => document.body.classList.contains('zen')") and shown('#sidebar'))

        # 5. Dragging a divider resizes the bar and remembers it.
        start = box('#sidebar')['w']
        strip = box('#resize-sidebar')
        page.mouse.move(strip['x'] + 4, strip['y'] + 120)
        page.mouse.down()
        page.mouse.move(strip['x'] + 64, strip['y'] + 120, steps=6)
        dragging = page.evaluate("() => document.body.classList.contains('resizing')")
        page.mouse.up()
        page.wait_for_timeout(150)
        wider = box('#sidebar')['w']
        saved = page.evaluate("() => { const p = JSON.parse(localStorage.getItem('zephyr:prefs') || '{}');"
                              " return p.sidebarWidth; }")
        check('dragging the sidebar divider widens it', abs(wider - start - 60) < 3, f"{start:.0f} -> {wider:.0f}")
        check('the drag is remembered', saved is not None and abs(saved - wider) < 3, f"prefs {saved}")
        check('the window says it is resizing while you drag', dragging)

        # 6. Keyboard nudging and double-click reset.
        page.focus('#resize-panel')
        page.keyboard.press('ArrowLeft')
        page.keyboard.press('ArrowLeft')
        nudge = box('#right-panel')['w']
        check('arrow keys resize the panel', abs(nudge - 358) < 3, f"{nudge:.0f}px")
        reset = box('#resize-panel')
        page.mouse.dblclick(reset['x'] + 4, 300)
        page.wait_for_timeout(150)
        check('double-click hands the default back', abs(box('#right-panel')['w'] - 334) < 3,
              f"{box('#right-panel')['w']:.0f}px")

        # 7. A dragged bar cannot be dragged past its limits.
        forced = page.evaluate("() => { const el = document.getElementById('resize-sidebar');"
                               " for (let i = 0; i < 40; i++) el.dispatchEvent(new KeyboardEvent('keydown',"
                               " { key: 'ArrowRight', shiftKey: true, bubbles: true }));"
                               " return document.getElementById('sidebar').getBoundingClientRect().width; }")
        check('the sidebar stops at its limit', forced <= 480, f"{forced:.0f}px")

        # 8. A narrow window clamps both bars and still has no overlap.
        page.set_viewport_size({'width': 760, 'height': 480})
        page.wait_for_timeout(250)
        side, panel = box('#sidebar')['w'], box('#right-panel')['w']
        check('a narrow window clamps the bars', side <= 224 and panel <= 272, f"{side:.0f} / {panel:.0f}")
        check('a narrow window keeps its divider inside the clamp',
              box('#resize-sidebar')['x'] + 9 <= side + 12, f"divider at {box('#resize-sidebar')['x']:.0f}")
        gap = brand_gap()['gap']
        check('a narrow window keeps the brand off the buttons', gap >= 0, f"gap {gap:.0f}px")
        narrow_ed, narrow_wrap = box('#editor-host')['w'], box('#editor-wrapper')['w']
        check('the note still fills the pane at 760px', abs(narrow_ed - narrow_wrap) < 2,
              f"{narrow_ed:.0f} vs {narrow_wrap:.0f}")

        # 9. Split view puts the preview beside the editor, not under it.
        page.set_viewport_size({'width': 1100, 'height': 720})
        page.keyboard.press('Control+e')      # split is in the "more" menu at this pane width
        page.wait_for_timeout(250)
        pair = page.evaluate("() => { const e = document.getElementById('editor-host').getBoundingClientRect();"
                             " const p = document.getElementById('preview').getBoundingClientRect();"
                             " const w = document.getElementById('editor-wrapper').getBoundingClientRect();"
                             " return { left: e.width, right: p.width, wrap: w.width,"
                             " beside: Math.abs(p.x - (e.x + e.width)) < 2, tall: Math.abs(p.height - w.height) < 2 }; }")
        check('split shows the editor and the preview side by side',
              pair['beside'] and pair['tall'] and abs(pair['left'] + pair['right'] - pair['wrap']) < 6
              and pair['left'] > 60 and pair['right'] > 60,
              f"editor {pair['left']:.0f}px + preview {pair['right']:.0f}px of a {pair['wrap']:.0f}px pane")

        browser.close()

    print('\n' + ('ALL OK' if not fails else f'{len(fails)} FAILED: ' + ', '.join(fails)))
    return 1 if fails else 0


if __name__ == '__main__':
    raise SystemExit(main())
