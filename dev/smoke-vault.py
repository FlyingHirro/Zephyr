"""Dev-only fixture: builds a throwaway vault for browser smoke tests.

Keeps the real examples/vault untouched — the frontend autosaves, so a probe
that opens a note would otherwise rewrite files in the repo.

    python dev/smoke-vault.py            # -> .smoke-vault/ (60 notes + 1 canvas)
    python dev/smoke-vault.py some/dir   # -> that directory instead
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / ".smoke-vault"

TOPICS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]
NOTES = 60

OUT.mkdir(parents=True, exist_ok=True)
for i in range(NOTES):
    folder = TOPICS[i % len(TOPICS)] if i % 3 == 0 else ""
    target = NOTES - 1 - (i % 12)          # a handful of hubs, so the graph has shape
    topic = TOPICS[i % len(TOPICS)]
    body = "\n".join(
        f"- [ ] step {k} of {topic}" if k % 3 == 0 else f"plain line {k}"
        for k in range(14)
    )
    path = (OUT / folder / f"note{i}.md") if folder else (OUT / f"note{i}.md")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"# Note {i}\n\nRefs [[note{target}]] and [[{topic}]].\n\n{body}\n", encoding="utf-8")

import json
canvas = {
    "nodes": [
        {"id": "a", "type": "text", "x": 0, "y": 0, "width": 220, "height": 60, "text": "Smoke board"},
        {"id": "b", "type": "link", "x": 320, "y": 120, "width": 160, "height": 50, "link": "note0.md"},
    ],
    "edges": [{"id": "e1", "fromId": "a", "toId": "b", "label": "opens"}],
}
(OUT / "Board.canvas").write_text(json.dumps(canvas, indent=2), encoding="utf-8")
print(f"smoke vault: {NOTES} notes + Board.canvas at {OUT}")
