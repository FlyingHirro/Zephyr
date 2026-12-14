#!/usr/bin/env python3
"""Write a deterministic, mixed vault for benchmarks: the same seed and size always
give the same bytes, so a before/after comparison measures the code, not the data.

    python dev/bench/make_vault.py DEST --notes 1200        (DEST must be empty or absent)

What is in it, roughly in the proportions of a real vault:
  - notes spread over nested folders (a third at the root), 40-400 words each;
  - wikilinks by bare name, by vault path, to headings, with aliases, and some to
    notes that do not exist;
  - frontmatter on half the notes (status, a numeric priority, tags, a due date);
  - open and done tasks, some with due dates around today;
  - inline #tags;
  - one canvas per 200 notes;
  - "Gallery.md", which embeds --images PNGs from .attachments/.
Every note mentions "zephyr" on some lines, so a search has real work to do.
"""
import argparse
import random
import struct
import sys
import zlib
from datetime import date, timedelta
from pathlib import Path

WORDS = ("alpha beta gamma delta orbit signal draft review budget roadmap sprint "
         "design notes meeting launch metric client release research outline ledger "
         "garden archive reading summary question answer kernel cache index").split()
FOLDERS = ["", "", "", "Projects", "Projects/Gamma", "Projects/Gamma/Specs", "Areas",
           "Areas/Health", "Journal", "Journal/2026", "Reading", "Archive/Old"]
TAGS = ["work", "idea", "todo", "reading", "health", "project/gamma", "draft"]
STATUS = ["todo", "doing", "done", "blocked", ""]


def png(width, height, seed):
    """A small valid PNG, different for every seed."""
    rng = random.Random(seed)
    rows = b"".join(b"\x00" + bytes(rng.randrange(256) for _ in range(width * 3)) for _ in range(height))
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows, 6)) + chunk(b"IEND", b"")


def make(dest: Path, notes: int, images: int, seed: int, today: date) -> dict:
    rng = random.Random(seed)
    names = []
    for i in range(notes):
        folder = FOLDERS[i % len(FOLDERS)]
        # Some bare names repeat in different folders, as they do in real vaults.
        stem = f"Note {i}" if i % 50 else f"Index {i % 7}"
        names.append((folder, stem))
    counts = {"notes": 0, "links": 0, "tasks": 0, "canvases": 0, "images": 0, "bytes": 0}
    for i, (folder, stem) in enumerate(names):
        lines = []
        if i % 2 == 0:
            due = today + timedelta(days=rng.randint(-10, 20))
            lines += ["---", f"status: {rng.choice(STATUS)}", f"priority: {rng.randint(1, 12)}",
                      f"tags: [{rng.choice(TAGS)}, {rng.choice(TAGS)}]", f"due: {due.isoformat()}", "---"]
        lines.append(f"# {stem}")
        for para in range(rng.randint(2, 8)):
            words = [rng.choice(WORDS) for _ in range(rng.randint(15, 50))]
            if para % 3 == 0:
                words.insert(rng.randrange(len(words)), "zephyr")
            if rng.random() < 0.3:
                words.append(f"#{rng.choice(TAGS)}")
            lines.append(" ".join(words))
            for _ in range(rng.randint(0, 3)):
                kind = rng.random()
                t_folder, t_stem = names[rng.randrange(notes)]
                if kind < 0.55:
                    link = f"[[{t_stem}]]"
                elif kind < 0.75:
                    link = f"[[{(t_folder + '/' if t_folder else '')}{t_stem}]]"
                elif kind < 0.85:
                    link = f"[[{t_stem}#Section {rng.randint(1, 3)}|see {t_stem}]]"
                else:
                    link = f"[[Missing {rng.randint(0, notes // 10)}]]"
                lines.append(f"Related: {link}")
                counts["links"] += 1
            if rng.random() < 0.6:
                due = today + timedelta(days=rng.randint(-5, 10))
                mark = "x" if rng.random() < 0.3 else " "
                suffix = f" 📅 {due.isoformat()}" if rng.random() < 0.5 else ""
                lines.append(f"- [{mark}] {rng.choice(WORDS)} {rng.choice(WORDS)}{suffix}")
                counts["tasks"] += 1
            lines.append(f"## Section {para + 1}")
        path = dest / folder / f"{stem}.md"
        if path.exists():           # a repeated bare name in the same folder: skip it
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        data = ("\n".join(lines) + "\n").encode("utf-8")
        path.write_bytes(data)
        counts["notes"] += 1
        counts["bytes"] += len(data)

    for c in range(max(1, notes // 200) if notes else 0):
        nodes = [{"id": f"n{k}", "type": "text", "text": f"card {k} zephyr", "x": k * 260, "y": (k % 3) * 160,
                  "width": 240, "height": 120} for k in range(12)]
        edges = [{"id": f"e{k}", "fromNode": f"n{k}", "toNode": f"n{k + 1}"} for k in range(11)]
        import json
        (dest / f"Board {c}.canvas").write_text(json.dumps({"nodes": nodes, "edges": edges}, indent=1))
        counts["canvases"] += 1

    if images:
        attachments = dest / ".attachments"
        attachments.mkdir(parents=True, exist_ok=True)
        body = ["# Gallery", ""]
        for k in range(images):
            (attachments / f"shot-{k}.png").write_bytes(png(160, 120, seed + k))
            body.append(f"![shot {k}](.attachments/shot-{k}.png)")
            body.append(f"Shot {k} of the zephyr gallery.")
        (dest / "Gallery.md").write_text("\n".join(body) + "\n")
        counts["notes"] += 1
        counts["images"] = images
    return counts


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("dest", type=Path)
    ap.add_argument("--notes", type=int, default=1200)
    ap.add_argument("--images", type=int, default=40, help="PNGs embedded in Gallery.md (0 for none)")
    ap.add_argument("--seed", type=int, default=20261213)
    ap.add_argument("--today", default="2026-12-13", help="date the task and due dates are spread around")
    args = ap.parse_args()
    if args.dest.exists() and any(args.dest.iterdir()):
        sys.exit(f"{args.dest} is not empty; give an empty or new folder")
    args.dest.mkdir(parents=True, exist_ok=True)
    counts = make(args.dest, args.notes, args.images, args.seed, date.fromisoformat(args.today))
    print(" ".join(f"{k}={v}" for k, v in counts.items()))


if __name__ == "__main__":
    main()
