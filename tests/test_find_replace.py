"""B95: find and replace writes where the matches are, not where they used to be.

Two probes in a real browser against the dev server: replacing one match after
the note changed underneath the search (the bar's positions went stale and the
replacement landed inside a neighbouring word), and Replace all in a note
holding the Turkish dotted capital I (lowercasing that letter grows it by one
code unit, so every match after it sat one letter off).

Run: python tests/test_find_replace.py   (or: python -m unittest discover -s tests)
"""
import unittest

from test_note_switch import BrowserHarness


class FindReplaceTest(BrowserHarness):
    FILES = {"Alpha.md": b"one small cat two\n"}

    def open_find(self, page, needle, replacement):
        self.act(page, "toggle-find")
        page.fill("#find-input", needle)
        page.fill("#replace-input", replacement)
        # The bar re-runs its search on a 120 ms debounce after the needle
        # changes; let it land so the old code has fresh hits to go stale with.
        page.wait_for_timeout(300)

    def test_replace_one_after_the_note_changed_hits_the_match_not_an_old_offset(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            self.expect_text(page, "one small cat two\n")
            self.open_find(page, "cat", "dog")
            # The note changes while the bar is open: every old offset moves.
            page.click("#editor")
            page.keyboard.press("Control+Home")
            page.keyboard.type("X")
            page.click("#replace-one")
            self.expect_text(page, "Xone small dog two\n")

        self.run_page(self.FILES, body)

    def test_replace_all_keeps_its_place_after_a_dotted_capital_I(self):
        def body(page, root, expect):
            self.jump(page, "Alpha")
            page.fill("#editor", "\u0130stanbul eski otel")
            self.open_find(page, "otel", "OTEL")
            page.click("#replace-all")
            self.expect_text(page, "\u0130stanbul eski OTEL")

        self.run_page({"Alpha.md": "\u0130stanbul eski otel\n".encode("utf-8")}, body)


if __name__ == "__main__":
    unittest.main()