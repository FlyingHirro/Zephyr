"""Every text file in the repository is UTF-8 without a BOM, and carries no mojibake.

Mojibake is what UTF-8 looks like after a trip through Windows-1252: the calendar
emoji (U+1F4C5) turns into U+00F0 and three cp1252 symbols, an em dash into
U+00E2 U+20AC U+201D. The check looks for
a Latin-1 lead byte character (U+00C2..U+00F4) followed by a character that only
appears when a UTF-8 continuation byte was decoded as cp1252 or Latin-1.
"""
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEXT_SUFFIXES = {".md", ".py", ".js", ".mjs", ".rs", ".toml", ".json", ".html", ".css",
                 ".sh", ".bat", ".vbs", ".yml", ".yaml", ".canvas", ".txt"}
# A UTF-8 lead byte read as Latin-1, then a continuation byte read as Latin-1 (C1
# controls, U+0080..U+00BF) or as cp1252 (the curly quotes, dashes, euro and the like).
MOJIBAKE = re.compile("[\u00c2-\u00f4][\u0080-\u00bf\u0152\u0153\u0160\u0161\u0178"
                      "\u017d\u017e\u0192\u02c6\u02dc\u2013\u2014\u2018-\u201e"
                      "\u2020-\u2022\u2026\u2030\u2039\u203a\u20ac\u2122]")


def tracked_text_files():
    out = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True)
    for name in out.stdout.decode("utf-8").split("\0"):
        if name and Path(name).suffix.lower() in TEXT_SUFFIXES:
            yield ROOT / name


class EncodingTest(unittest.TestCase):
    def test_text_files_are_utf8_without_bom_or_mojibake(self):
        problems = []
        for path in tracked_text_files():
            if not path.exists():  # deleted in the working tree, not yet committed
                continue
            raw = path.read_bytes()
            rel = path.relative_to(ROOT)
            if raw.startswith(b"\xef\xbb\xbf"):
                problems.append(f"{rel}: starts with a UTF-8 BOM")
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError as exc:
                problems.append(f"{rel}: not UTF-8 ({exc})")
                continue
            for number, line in enumerate(text.splitlines(), 1):
                match = MOJIBAKE.search(line)
                if match:
                    problems.append(f"{rel}:{number}: mojibake {match.group()!r}")
        self.assertEqual(problems, [], "\n".join(problems))

    def test_the_detector_catches_a_mangled_calendar_emoji(self):
        mangled = "📅".encode("utf-8").decode("cp1252", errors="replace")
        self.assertRegex(mangled, MOJIBAKE)
        self.assertRegex("— dash".encode("utf-8").decode("cp1252"), MOJIBAKE)
        self.assertNotRegex("📅 café — naïve, ü, é", MOJIBAKE)


if __name__ == "__main__":
    unittest.main()
