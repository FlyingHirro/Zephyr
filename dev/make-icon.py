"""Generate src-tauri/icons/icon.png (64x64 RGBA) with no dependencies.

Linux/macOS bundling needs icon.png; Windows keeps the hand-packed icon.ico.
Run from the project root:  python dev/make-icon.py
"""
import math
import struct
import zlib

W = H = 64
OUT = "src-tauri/icons/icon.png"


def chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def pixel(x: int, y: int) -> tuple[int, int, int, int]:
    cx = cy = W / 2 - 0.5
    d = math.hypot(x - cx, y - cy) / (W / 2)
    if d > 1.0:
        return (12, 16, 22, 0)
    band = abs((x - y * 0.6) - cx * 0.55) / (W * 0.42)
    if band < 0.28:
        r, g, b = 190, 236, 232
    else:
        t = 1.0 - d
        r = min(255, int(40 + 110 * t))
        g = min(255, int(150 + 100 * t))
        b = min(255, int(150 + 105 * t))
    a = int(255 * max(0.0, min(1.0, (1.0 - d) * 4)))
    return (r, g, b, a)


def main() -> None:
    raw = bytearray()
    for y in range(H):
        raw.append(0)  # scanline filter: none
        for x in range(W):
            raw.extend(pixel(x, y))
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    with open(OUT, "wb") as fh:
        fh.write(png)
    print(f"wrote {OUT} ({len(png)} bytes)")


if __name__ == "__main__":
    main()
