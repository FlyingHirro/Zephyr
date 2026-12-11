"""Run dev/layout-check.py as a test: the geometry claims must hold in a real browser.

CSS-coupling tests can only check that a rule exists; this exercises the renderer, so a
rule that exists but does nothing (the zen-mode bug) cannot pass. Needs the playwright
package plus Chromium (`python -m playwright install chromium`).
"""
import contextlib
import importlib.util
import io
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CHECK = ROOT / 'dev' / 'layout-check.py'


def load_checker():
    spec = importlib.util.spec_from_file_location('zephyr_layout_check', CHECK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class LayoutCheckTest(unittest.TestCase):
    def test_dev_layout_check_is_importable(self):
        module = load_checker()
        self.assertTrue(callable(module.main))
        self.assertTrue(CHECK.is_file())

    def test_every_layout_check_passes_in_chromium(self):
        try:
            import playwright.sync_api  # noqa: F401
        except ImportError:
            self.fail('playwright is not installed; run '
                      '`python -m playwright install chromium` to run the browser checks')
        report = io.StringIO()
        with contextlib.redirect_stdout(report):
            code = load_checker().main()
        text = report.getvalue()
        self.assertEqual(code, 0, text)
        self.assertNotIn('FAIL ', text)
        self.assertIn('ALL OK', text)
        # The four complaints Hiro reported, by name, so a check cannot silently vanish.
        for claim in ('the editor fills its pane', 'zen hides #sidebar',
                      'the logo and the buttons do not overlap',
                      'the header hairlines are centred on the buttons',
                      'dragging the sidebar divider widens it'):
            self.assertIn(claim, text)


if __name__ == '__main__':
    unittest.main()
