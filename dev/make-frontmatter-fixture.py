"""Builds tests/fixtures/frontmatter.json, with each expected value computed by
PyYAML (BaseLoader: every scalar as written) as an independent YAML reading.

    python3 dev/make-frontmatter-fixture.py > tests/fixtures/frontmatter.json

Needs PyYAML (pip install pyyaml); the tests themselves only read the JSON."""
import json, sys, re, yaml

def show(v):
    if v is None: return ""
    if isinstance(v, str):
        return "" if v in ("~", "null", "Null", "NULL") else v.rstrip()
    if isinstance(v, list): return ", ".join(s for s in (show(x) for x in v) if s)
    if isinstance(v, dict): return ", ".join(f"{k}: {show(x)}" if show(x) else str(k) for k, x in v.items())
    return str(v)

def norm_tag(raw):
    t = raw.strip().strip('"\'').lstrip('#').strip('/')
    ok = t and all(c.isalnum() or c in '_-/' for c in t) and not all(c.isdigit() or c == '/' for c in t)
    return t.lower() if ok else None

def tags_of(v):
    out = []
    if isinstance(v, str):
        out += [t for t in (norm_tag(p) for p in re.split(r"[,\s]+", v)) if t]
    elif isinstance(v, list):
        out += [t for t in (norm_tag(x) for x in v if isinstance(x, str)) if t]
    return out

CASES = [
  ("a colon inside a value (no space after it) and an inline comment", "url: https://example.com/a:b\nstatus: done # finished early\n"),
  ("double and single quotes, with escapes", "title: \"Plan: Q3 \\\"draft\\\"\"\nalt: 'it''s'\n"),
  ("a literal block keeps its line breaks", "summary: |\n  line one\n  line two\nnext: x\n"),
  ("a folded block joins lines, a blank line is a break", "desc: >\n  folded\n  text\n\n  para\n"),
  ("block chomping indicators", "keep: |+\n  kept\n\nstrip: >-\n  stripped\n  too\n"),
  ("block lists, indented or not, with a comment", "tags:\n  - Work\n  - \"idea\" # quoted\nowners:\n- Ada\n- Grace\n"),
  ("a flow list over two lines; an all-digit tag is not a tag", "tags: [alpha,\n  \"beta\", 2024]\naliases: [One, Two]\n"),
  ("a nested map", "author:\n  name: Ada\n  role: lead\n"),
  ("empty and null values", "due:\nnone: ~\nalso: null\n"),
  ("comment lines and blank lines", "# a comment\nstatus: open\n\n# another\n"),
  ("a plain value over two lines", "note: this is\n  continued\n"),
  ("a tag string with a comment", "tags: a, b # not a tag\n"),
  ("tag is a synonym of tags, any case", "Tag: solo\n"),
  ("scalars stay as written", "count: 007\ndone: yes\nratio: 1.50\n"),
  ("keys with spaces, and unicode", "Due date: 2026-01-01\nt\u00edtulo: caf\u00e9 \u2615\n"),
  ("CRLF line endings", "title: Windows\r\ntags: [crlf]\r\n"),
  ("tags: #a #b is a YAML comment, but it is what the writer meant: read as tags", "tags: #deep #Work\nstatus: x\n"),
]
FALLBACK = [
  ("not YAML: ': ' inside a plain value (real notes do this); lines fold, comments and all", "title: Re: Weekly sync\nstatus: done # finished early\ntags: [one, Two]\n",
   [["title", "Re: Weekly sync"], ["status", "done # finished early"]], ["one", "two"]),
  ("not YAML: text after a closed quote, so the line folding applies", "note: \"long\"\n  continues here\n",
   [["note", "\"long\", continues here"]], []),
  ("not YAML: an unclosed flow list", "key: [unclosed\nother: x\n", [["key", "[unclosed"], ["other", "x"]], []),
]

cases = []
for why, fm in CASES:
    data = yaml.load(fm, Loader=yaml.BaseLoader) or {}
    fields, tags = [], []
    for k, v in data.items():
        if k.strip().lower() in ("tags", "tag"):
            tags += tags_of(v)
            if not v:
                # The one place Zephyr reads past YAML: a tags line whose whole
                # value is a comment of #tags (see frontmatter.rs).
                for line in fm.splitlines():
                    m = re.match(r"^(tags|tag)\s*:\s*(#.*)$", line, re.I)
                    if m and m.group(1).lower() == k.strip().lower():
                        tags += [t for t in (norm_tag(p) for p in re.split(r"[,\s]+", m.group(2))) if t]
        else:
            fields.append([k, show(v)])
    cases.append({"why": why, "frontmatter": fm, "yaml": True, "fields": fields, "tags": sorted(set(tags))})
for why, fm, fields, tags in FALLBACK:
    try:
        yaml.load(fm, Loader=yaml.BaseLoader)
        sys.exit(f"expected a YAML error: {why}")
    except yaml.YAMLError:
        pass
    cases.append({"why": why, "frontmatter": fm, "yaml": False, "fields": fields, "tags": tags})

out = {
  "about": "Frontmatter as the table (Rust, crates/vault/src/frontmatter.rs) and the preview's chips (src/markdown.js) read it. Valid YAML is read as YAML: every expected value here was computed by an independent YAML parser (PyYAML, scalars as written). A block that is not YAML falls back to folding lines under the key above them. Display: a value as text, a list joined with ', ', a map as 'key: value' pairs, null and ~ as empty, trailing line breaks dropped. Tags: from tags:/tag:, a string split on commas and spaces, list items whole.",
  "cases": cases,
}
print(json.dumps(out, ensure_ascii=False, indent=2))
