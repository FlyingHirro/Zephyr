"""![[Note]] and ![[photo.png]] in the preview."""
import base64
import unittest

from test_note_switch import BrowserHarness

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
FILES = {
    "Home.md": "Top\n\n![[Part]]\n\n![[Long#Second]]\n\n![[pic.png|40]] ![[gone.png]]\n\n![[Nobody]]\n".encode(),
    "Work/Part.md": "---\nstatus: x\n---\npart text\n\n- [ ] a task\n\n![[Home]] ![near](near.png)\n".encode(),
    "Long.md": b"# First\none\n# Second\ntwo\n# Third\nthree\n",
    "Work/near.png": PNG, "Pictures/pic.png": PNG,
}


class EmbedTest(BrowserHarness):
    def open_note(self, page, expect, name):
        page.locator(f'.tree-item:has(.tree-name:text-is("{name}"))').click()
        expect(page.locator("#current-file")).to_have_text(name)

    def test_notes_sections_and_pictures_show_in_place(self):
        def body(page, root, expect):
            self.open_note(page, expect, "Home")
            page.keyboard.press("Control+p")
            notes = page.locator("#preview .embed-note")
            expect(notes).to_have_count(2)
            expect(notes.nth(0)).to_contain_text("part text")
            self.assertNotIn("status", notes.nth(0).inner_text())
            self.assertEqual(notes.nth(0).locator("[data-line]").count(), 0, "an embedded task is not tickable")
            expect(notes.nth(0).locator('.wikilink[data-note="Home"]')).to_be_visible()   # no loop
            expect(notes.nth(1)).to_contain_text("two")
            self.assertNotIn("three", notes.nth(1).inner_text())
            loaded = "i => i.complete && i.naturalWidth === 1"
            pic = page.locator('#preview img[data-embed="pic.png"]')
            expect(pic).to_have_attribute("src", "data:image/png;base64," + base64.b64encode(PNG).decode())
            self.assertEqual(pic.get_attribute("width"), "40")
            self.assertTrue(notes.nth(0).locator("img").evaluate(loaded), "a picture beside the embedded note")
            expect(page.locator('#preview img[data-embed="gone.png"]')).to_have_class("missing")
            expect(page.locator('#preview .embed .wikilink[data-note="Nobody"]')).to_be_visible()
            page.locator('.embed-title[data-note="Part"]').click()
            expect(page.locator("#current-file")).to_have_text("Part")
            # What is typed there shows in the notes that embed it.
            page.keyboard.press("Control+p")
            page.locator(".cm-content").click()
            page.keyboard.press("Control+End")
            page.keyboard.type("fresh words")
            page.keyboard.press("Control+s")
            self.open_note(page, expect, "Home")
            page.keyboard.press("Control+p")
            expect(page.locator("#preview .embed-note").nth(0)).to_contain_text("fresh words")

        self.run_page(FILES, body)


if __name__ == "__main__":
    unittest.main()
