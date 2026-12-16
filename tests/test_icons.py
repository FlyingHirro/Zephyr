"""The app icon set is complete and sharp enough for HiDPI screens.

dev/make-icon.py draws the icon from one resolution-independent formula and
writes every file Tauri bundles: PNGs up to 1024 px, a multi-size .ico for
Windows and an .icns for macOS. These checks parse the files themselves (no
image library), so a truncated or mislabelled icon fails here rather than in a
release build.
"""
import json
import struct
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "src-tauri" / "icons"
PNGS = {"32x32.png": 32, "64x64.png": 64, "128x128.png": 128, "128x128@2x.png": 256,
        "icon.png": 512, "icon-1024.png": 1024}


def png_size(data: bytes):
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    assert data[12:16] == b"IHDR"
    return struct.unpack(">II", data[16:24])


class IconSetTest(unittest.TestCase):
    def test_pngs_have_their_sizes(self):
        for name, size in PNGS.items():
            self.assertEqual(png_size((ICONS / name).read_bytes()), (size, size), name)

    def test_ico_holds_every_windows_size_as_png(self):
        data = (ICONS / "icon.ico").read_bytes()
        reserved, kind, count = struct.unpack("<HHH", data[:6])
        self.assertEqual((reserved, kind), (0, 1), "not an icon file")
        sizes = set()
        for i in range(count):
            w, h, _, _, _, _, length, offset = struct.unpack("<BBBBHHII", data[6 + 16 * i:22 + 16 * i])
            image = data[offset:offset + length]
            self.assertEqual(len(image), length, "an entry runs past the end of the file")
            real = png_size(image)
            self.assertEqual(real, (w or 256, h or 256), "directory and image disagree")
            sizes.add(real[0])
        self.assertTrue({16, 24, 32, 48, 64, 256} <= sizes, sizes)

    def test_icns_holds_retina_sizes(self):
        data = (ICONS / "icon.icns").read_bytes()
        self.assertEqual(data[:4], b"icns")
        self.assertEqual(struct.unpack(">I", data[4:8])[0], len(data))
        found, at = {}, 8
        while at < len(data):
            kind, length = data[at:at + 4].decode("ascii"), struct.unpack(">I", data[at + 4:at + 8])[0]
            found[kind] = png_size(data[at + 8:at + length])[0]
            at += length
        self.assertEqual(at, len(data))
        want = {"ic07": 128, "ic08": 256, "ic09": 512, "ic10": 1024,
                "ic11": 32, "ic12": 64, "ic13": 256, "ic14": 512}
        self.assertEqual(found, want)

    def test_the_bundle_uses_the_whole_set(self):
        conf = json.loads((ROOT / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
        icons = conf["bundle"]["icon"]
        for name in ("icons/32x32.png", "icons/128x128.png", "icons/128x128@2x.png",
                     "icons/icon.png", "icons/icon.icns", "icons/icon.ico"):
            self.assertIn(name, icons)
            self.assertTrue((ROOT / "src-tauri" / name).is_file(), name)


if __name__ == "__main__":
    unittest.main()
