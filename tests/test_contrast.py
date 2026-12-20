"""Every colour used for text is readable on every background it sits on, in
all three themes: WCAG AA, 4.5:1 for normal text (Zephyr's UI text is 10.5 to
14 px, never "large").

2026-12-20 GUI review: --dim measured 2.8 to 3.5:1 in every theme and is used
for word counts, hints, gutters and section labels; the light theme's accent
(links, headings in the editor, the active note) was 3.2 to 3.7:1.
"""
import re
import unittest
from pathlib import Path

CSS = Path(__file__).resolve().parent.parent / "src" / "style.css"
TEXT = ("text", "muted", "dim", "accent", "accent-2", "danger")
BACKGROUNDS = ("ink", "surface", "surface-2")
# Labels drawn on a filled button.
ON = (("on-accent", "accent"), ("on-danger", "danger"))
AA = 4.5


def themes():
    """{theme: {variable: '#rrggbb'}} for :root (dark), html.light and html.void."""
    css = CSS.read_text(encoding="utf-8")
    out = {}
    for name, selector in (("dark", r":root"), ("light", r"html\.light"), ("void", r"html\.void")):
        block = re.search(selector + r"\s*\{(.*?)\n\}", css, re.S).group(1)
        out[name] = {k: v.lower() for k, v in re.findall(r"--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;", block)}
    return out


def luminance(hex_colour):
    channels = [int(hex_colour[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    lin = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def ratio(a, b):
    la, lb = luminance(a), luminance(b)
    return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)


class ContrastTest(unittest.TestCase):
    def test_every_text_colour_passes_aa_on_every_background(self):
        low = []
        for theme, colours in themes().items():
            for fg in TEXT:
                for bg in BACKGROUNDS:
                    r = ratio(colours[fg], colours[bg])
                    if r < AA:
                        low.append(f"{theme}: --{fg} on --{bg} is {r:.2f}:1")
        self.assertEqual(low, [])

    def test_button_labels_pass_aa_on_their_fill(self):
        low = []
        for theme, colours in themes().items():
            for fg, bg in ON:
                r = ratio(colours[fg], colours[bg])
                if r < AA:
                    low.append(f"{theme}: --{fg} on --{bg} is {r:.2f}:1")
        self.assertEqual(low, [])

    def test_every_theme_defines_every_colour_this_checks(self):
        for theme, colours in themes().items():
            for name in TEXT + BACKGROUNDS + tuple(n for pair in ON for n in pair):
                self.assertIn(name, colours, f"{theme} has no hex --{name}")


if __name__ == "__main__":
    unittest.main()
