"""Generate Zephyr's icon set with no dependencies.

The icon is one resolution-independent formula (a teal disc crossed by a pale
band), drawn at 1024 px with 2x2 supersampling and box-filtered down to the
smaller power-of-two sizes; sizes that are not a power-of-two fraction of 1024
(24 and 48 px for the .ico) are drawn directly with 4x4 supersampling. Writes:

    src-tauri/icons/32x32.png, 64x64.png, 128x128.png, 128x128@2x.png (256),
                    icon.png (512), icon-1024.png
    src-tauri/icons/icon.ico    16, 24, 32, 48, 64 and 256 px, PNG-compressed
    src-tauri/icons/icon.icns   32 to 1024 px, retina pairs included

Run from the project root:  python dev/make-icon.py   (takes a few seconds)
tests/test_icons.py checks what it writes.
"""
import math
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"
MASTER = 1024


def color(u: float, v: float) -> tuple[float, float, float, float]:
    """RGBA (0-255 floats, straight alpha) at (u, v) in the unit square."""
    cx = cy = 0.5
    d = math.hypot(u - cx, v - cy) / 0.5
    if d > 1.0:
        return (12.0, 16.0, 22.0, 0.0)
    band = abs((u - v * 0.6) - cx * 0.55) / 0.42
    if band < 0.28:
        r, g, b = 190.0, 236.0, 232.0
    else:
        t = 1.0 - d
        r = min(255.0, 40 + 110 * t)
        g = min(255.0, 150 + 100 * t)
        b = min(255.0, 150 + 105 * t)
    a = 255.0 * max(0.0, min(1.0, (1.0 - d) * 4))
    return (r, g, b, a)


def render(size: int, samples: int) -> list[list[tuple[float, float, float, float]]]:
    """Premultiplied RGBA rows, each pixel the mean of samples x samples points."""
    rows = []
    n = samples * samples
    for y in range(size):
        row = []
        for x in range(size):
            pr = pg = pb = pa = 0.0
            for sy in range(samples):
                v = (y + (sy + 0.5) / samples) / size
                for sx in range(samples):
                    r, g, b, a = color((x + (sx + 0.5) / samples) / size, v)
                    f = a / 255.0
                    pr += r * f
                    pg += g * f
                    pb += b * f
                    pa += a
            row.append((pr / n, pg / n, pb / n, pa / n))
        rows.append(row)
    return rows


def shrink(rows, factor: int):
    """Box filter by an integer factor, on premultiplied colour."""
    size = len(rows) // factor
    n = factor * factor
    out = []
    for y in range(size):
        row = []
        for x in range(size):
            acc = [0.0, 0.0, 0.0, 0.0]
            for yy in range(y * factor, (y + 1) * factor):
                src = rows[yy]
                for xx in range(x * factor, (x + 1) * factor):
                    p = src[xx]
                    acc[0] += p[0]
                    acc[1] += p[1]
                    acc[2] += p[2]
                    acc[3] += p[3]
            row.append(tuple(c / n for c in acc))
        out.append(row)
    return out


def chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def encode_png(rows) -> bytes:
    size = len(rows)
    raw = bytearray()
    for row in rows:
        raw.append(0)  # scanline filter: none
        for pr, pg, pb, pa in row:
            if pa <= 0.0:
                raw.extend((0, 0, 0, 0))
                continue
            k = 255.0 / pa  # back to straight alpha
            raw.extend((min(255, round(pr * k)), min(255, round(pg * k)),
                        min(255, round(pb * k)), min(255, round(pa))))
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
            + chunk(b"IEND", b""))


def encode_ico(pngs: dict[int, bytes]) -> bytes:
    sizes = sorted(pngs)
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    directory, images = b"", b""
    for size in sizes:
        data = pngs[size]
        edge = 0 if size >= 256 else size  # 0 means 256 in an ICO directory
        directory += struct.pack("<BBBBHHII", edge, edge, 0, 0, 1, 32, len(data), offset)
        images += data
        offset += len(data)
    return header + directory + images


def encode_icns(pngs: dict[int, bytes]) -> bytes:
    # Each OSType names a size; the @2x types reuse a larger PNG.
    types = [("ic11", 32), ("ic12", 64), ("ic07", 128), ("ic13", 256),
             ("ic08", 256), ("ic14", 512), ("ic09", 512), ("ic10", 1024)]
    body = b""
    for kind, size in types:
        data = pngs[size]
        body += kind.encode("ascii") + struct.pack(">I", len(data) + 8) + data
    return b"icns" + struct.pack(">I", len(body) + 8) + body


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    master = render(MASTER, 2)
    pngs = {MASTER: encode_png(master)}
    for size in (512, 256, 128, 64, 32, 16):
        pngs[size] = encode_png(shrink(master, MASTER // size))
    for size in (24, 48):
        pngs[size] = encode_png(render(size, 4))

    files = {
        "32x32.png": pngs[32], "64x64.png": pngs[64], "128x128.png": pngs[128],
        "128x128@2x.png": pngs[256], "icon.png": pngs[512], "icon-1024.png": pngs[1024],
        "icon.ico": encode_ico({s: pngs[s] for s in (16, 24, 32, 48, 64, 256)}),
        "icon.icns": encode_icns(pngs),
    }
    for name, data in files.items():
        (OUT / name).write_bytes(data)
        print(f"wrote {OUT / name} ({len(data)} bytes)")


if __name__ == "__main__":
    main()
