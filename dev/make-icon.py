"""Generate Zephyr's icon set with no dependencies.

The icon is one resolution-independent formula (the sidebar's wind mark: three
teal gusts ending in curls, on a dark rounded tile), drawn at 1024 px with 2x2
supersampling and box-filtered down to the smaller power-of-two sizes; sizes
that are not a power-of-two fraction of 1024 (24 and 48 px for the .ico) are
drawn directly with 4x4 supersampling. Writes:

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


# The mark is the wind glyph that sits beside the name in the app's sidebar
# (#i-wind in src/index.html), redrawn for a tile: three gusts of different
# lengths, each ending in a curl, on the app's dark ink. Coordinates are in the
# unit square; each stroke is a straight run followed by a circular arc given as
# (centre, radius, start angle, signed sweep), angles in degrees, y down.
STROKE = 0.068
GUSTS = [
    ((0.20, 0.37), (0.57, 0.37), (0.57, 0.275), 0.095, 90.0, -270.0),
    ((0.20, 0.53), (0.69, 0.53), (0.69, 0.625), 0.095, -90.0, 270.0),
    ((0.20, 0.69), (0.44, 0.69), (0.44, 0.765), 0.075, -90.0, 270.0),
]
INK_TOP, INK_BOTTOM = (29.0, 37.0, 47.0), (14.0, 17.0, 22.0)  # --surface lifted, --ink
TEAL, PALE = (86.0, 203.0, 184.0), (178.0, 240.0, 228.0)       # --accent, its highlight
TILE_MARGIN, TILE_RADIUS = 0.055, 0.2


def mix(a, b, t):
    return tuple(x + (y - x) * t for x, y in zip(a, b))


def segment_distance(p, a, b):
    ax, ay = p[0] - a[0], p[1] - a[1]
    bx, by = b[0] - a[0], b[1] - a[1]
    t = max(0.0, min(1.0, (ax * bx + ay * by) / (bx * bx + by * by)))
    return math.hypot(ax - bx * t, ay - by * t)


def arc_distance(p, centre, radius, start, sweep):
    dx, dy = p[0] - centre[0], p[1] - centre[1]
    angle = math.degrees(math.atan2(dy, dx))
    along = ((angle - start) * (1 if sweep > 0 else -1)) % 360.0
    if along <= abs(sweep):
        return abs(math.hypot(dx, dy) - radius)
    end = math.radians(start + sweep)
    ex, ey = centre[0] + radius * math.cos(end), centre[1] + radius * math.sin(end)
    sx, sy = centre[0] + radius * math.cos(math.radians(start)), centre[1] + radius * math.sin(math.radians(start))
    return min(math.hypot(p[0] - ex, p[1] - ey), math.hypot(p[0] - sx, p[1] - sy))


def tile_distance(u, v):
    """Signed distance to the rounded-square tile (negative inside)."""
    half = 0.5 - TILE_MARGIN - TILE_RADIUS
    qx, qy = abs(u - 0.5) - half, abs(v - 0.5) - half
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    return outside + min(max(qx, qy), 0.0) - TILE_RADIUS


def color(u: float, v: float) -> tuple[float, float, float, float]:
    """RGBA (0-255 floats, straight alpha) at (u, v) in the unit square."""
    edge = tile_distance(u, v)
    if edge > 0.0:
        return (INK_BOTTOM[0], INK_BOTTOM[1], INK_BOTTOM[2], 0.0)
    r, g, b = mix(INK_TOP, INK_BOTTOM, max(0.0, min(1.0, (v - TILE_MARGIN) / (1 - 2 * TILE_MARGIN))))
    if edge > -0.008:  # a hairline rim so the tile holds its shape on a dark desktop
        r, g, b = mix((r, g, b), (58.0, 70.0, 84.0), 0.7)
    p = (u, v)
    for start, end, centre, radius, angle, sweep in GUSTS:
        if min(segment_distance(p, start, end), arc_distance(p, centre, radius, angle, sweep)) <= STROKE / 2:
            # Each gust brightens as it travels, like air picking up speed.
            r, g, b = mix(TEAL, PALE, max(0.0, min(1.0, (u - 0.2) / 0.65)))
            break
    return (r, g, b, 255.0)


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
