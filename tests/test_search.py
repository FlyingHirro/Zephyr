"""Searching the vault: words apart, accents ignored."""
import unittest

from test_note_switch import BrowserHarness

FILES = {
    "Ata.md": "A Reunião foi sobre o plano\n".encode(),
    "Outra.md": "uma reunião qualquer\n".encode(),
}


class SearchTest(BrowserHarness):
    def test_search_takes_words_apart_and_ignores_accents(self):
        def body(page, root, expect):
            expect(page.locator(".tree-item")).to_have_count(2)
            page.fill("#search-input", "plano reuniao")
            expect(page.locator(".result-item")).to_have_count(1)
            self.assertEqual(page.locator("#search-results b").all_text_contents(), ["Reunião", "plano"])
            page.fill("#search-input", "reuniao")
            expect(page.locator(".result-item")).to_have_count(2)

        self.run_page(FILES, body)


if __name__ == "__main__":
    unittest.main()
