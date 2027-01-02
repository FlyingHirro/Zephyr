// Zephyr QoL — pure logic behind the interface niceties: heading outlines, find and
// replace, editor text edits, wiki-link completion, panel filters, graph subsets and
// small local prefs. No DOM, no dependencies: every rule here is testable from Node
// (tests/qol.test.mjs) without a window.
// ---------- heading anchors ----------

// The id a heading gets in the preview. [[Note#Some Heading]] and
// [text](#some-heading) both land on the block whose id is this slug.
function slug(text) {
    return String(text)
        .replace(/[*_`~#[\]]/g, ' ')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_ -]/gu, '')
        .replace(/[\s_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'heading';
}

// Repeated headings need distinct ids: the second becomes slug-2, then slug-3.
function uniqueSlug(text, used) {
    const base = slug(text);
    const seen = used.get(base) || 0;
    used.set(base, seen + 1);
    return seen === 0 ? base : base + '-' + (seen + 1);
}

// A fence opens on three or more backticks or tildes (a backtick fence's info
// holds no backtick) and closes on a run of the same character, at least as
// long, alone on its line. A list marker in front ("- ```py", B129) does not
// hide the fence: the index, the outline and the preview must agree on what
// is code. Same rule as crates/vault/src/prose.rs.
function fenceOpen(line) {
    const m = /^\s*(?:[-*+][ ]+|\d{1,9}[.)][ ]+)?(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m || (m[1][0] === '`' && m[2].includes('`'))) return null;
    return m[1];
}
function fenceCloses(line, open) {
    const t = line.trim();
    return t.length >= open.length && [...t].every((c) => c === open[0]);
}

// Headings of a note, in document order, with the line each one sits on.
// Frontmatter and fenced code are skipped: a `#` inside a code block is not
// a heading, and neither is a YAML key.
function outline(text, cap) {
    const lines = String(text).split('\n');
    const out = [];
    let i = 0;
    if ((lines[0] || '').replace(/\r$/, '').trim() === '---') {
        const close = lines.findIndex((l, idx) => idx > 0 && /^(---|\.\.\.)\s*$/.test(l));
        if (close > 0) i = close + 1;
    }
    let fence = null;
    for (; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, '');
        if (fence) { if (fenceCloses(line, fence)) fence = null; continue; }
        fence = fenceOpen(line);
        if (fence) continue;
        const h = /^(#{1,6})\s+(.+)$/.exec(line);
        if (!h) continue;
        const title = h[2].trim();
        out.push({ level: h[1].length, text: title, line: i + 1, id: slug(title) });
        if (out.length >= (cap || 200)) break;
    }
    return out;
}

// ---------- fuzzy matching (switcher, palette, link completion) ----------

function fuzzy(query, text) {
    const q = String(query).toLowerCase(), t = String(text).toLowerCase();
    if (!q) return { score: 1, marks: [] };
    const direct = t.indexOf(q);
    if (direct >= 0) return { score: 1000 - direct + (t.startsWith(q) ? 200 : 0), marks: [] };
    let i = 0;
    const marks = [];
    for (const ch of q) {
        const at = t.indexOf(ch, i);
        if (at < 0) return null;
        marks.push(at);
        i = at + 1;
    }
    return { score: 500 - (marks[marks.length - 1] - marks[0]), marks };
}

// ---------- key events that follow the layout ----------

// B122: a shortcut means the key's position, not the character the layout
// prints on it. event.key is the truth where the two agree; event.code (the
// physical key) is the fallback on a Russian layout, an AZERTY digit row and
// anywhere else the character differs. Both read a plain {key, code} object.
function letterOf(ev) {
    const k = String((ev && ev.key) || '').toLowerCase();
    if (/^[a-z]$/.test(k)) return k;
    const m = /^Key([A-Z])$/.exec(String((ev && ev.code) || ''));
    return m ? m[1].toLowerCase() : '';
}

function digitOf(ev) {
    const k = String((ev && ev.key) || '');
    if (/^[1-9]$/.test(k)) return k;
    const m = /^(?:Digit|Numpad)([1-9])$/.exec(String((ev && ev.code) || ''));
    return m ? m[1] : '';
}

// ---------- find & replace ----------

function findMatches(text, needle, opts) {
    const o = opts || {};
    const t = String(text), n = String(needle);
    if (!n) return [];
    const limit = o.limit || 5000;
    const out = [];
    if (o.caseSensitive) {
        let at = t.indexOf(n);
        while (at >= 0) {
            out.push({ start: at, end: at + n.length });
            if (out.length >= limit) break;
            at = t.indexOf(n, at + n.length);
        }
        return out;
    }
    // Case-insensitive without lowercasing the whole text (B95): some letters
    // grow when lowercased — the Turkish dotted capital I becomes an i plus a
    // combining dot — and a grown letter shifts every offset after it, so
    // Replace wrote a letter off for every match behind it. The fold compares
    // one character at a time, so the offsets never move.
    outer: for (let i = 0; i + n.length <= t.length; i++) {
        for (let j = 0; j < n.length; j++) {
            const a = t[i + j].toLowerCase(), b = n[j].toLowerCase();
            if (a === b) continue;
            // Letters whose lowercase form has another length still match on
            // their first code point, so İ finds i.
            if (a.length === 1 && b.length === 1) continue outer;
            if (a.codePointAt(0) !== b.codePointAt(0)) continue outer;
        }
        out.push({ start: i, end: i + n.length });
        if (out.length >= limit) break;
    }
    return out;
}

// Which match sits just after (dir 1) or just before (dir -1) the caret,
// wrapping around the ends of the note. -1 means "no match chosen yet".
function matchAround(matches, caret, dir) {
    if (!matches.length) return -1;
    if (dir >= 0) {
        for (let i = 0; i < matches.length; i++) if (matches[i].start > caret) return i;
        return 0;
    }
    for (let i = matches.length - 1; i >= 0; i--) if (matches[i].start < caret) return i;
    return matches.length - 1;
}

function replaceOne(text, hit, replacement) {
    const next = text.slice(0, hit.start) + replacement + text.slice(hit.end);
    return { text: next, caret: hit.start + replacement.length };
}

function replaceAll(text, needle, replacement, opts) {
    const hits = findMatches(text, needle, opts);
    if (!hits.length) return { text, count: 0 };
    let out = '', last = 0;
    for (const h of hits) { out += text.slice(last, h.start) + replacement; last = h.end; }
    out += text.slice(last);
    return { text: out, count: hits.length };
}

// ---------- editor text edits ----------

function lineBounds(text, index) {
    const start = index === 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
    let end = text.indexOf('\n', index);
    if (end < 0) end = text.length;
    return { start, end };
}

function caretPosition(text, index) {
    const i = Math.max(0, Math.min(index, text.length));
    return {
        line: text.slice(0, i).split('\n').length,
        col: i - (i === 0 ? 0 : text.lastIndexOf('\n', i - 1) + 1) + 1
    };
}

// Character offset of the first byte of a 1-based line.
function lineOffset(text, line) {
    let idx = 0;
    for (let l = 1; l < line; l++) {
        const nl = text.indexOf('\n', idx);
        if (nl < 0) return text.length;
        idx = nl + 1;
    }
    return idx;
}

function selectionWords(text) {
    return String(text).split(/\s+/).filter(Boolean).length;
}

// The one span where `next` differs from `text`: { from, to, insert } over `text`.
// The editor applies `editor.value = next` as this change, so an edit the app
// makes is one undoable step and the rest of the note (and the caret, folds and
// highlighting around it) is left alone. A surrogate pair is never cut in half.
function textChange(text, next) {
    const a = String(text), b = String(next);
    const max = Math.min(a.length, b.length);
    let head = 0;
    while (head < max && a.charCodeAt(head) === b.charCodeAt(head)) head++;
    if (head > 0 && head < max && isHighSurrogate(a.charCodeAt(head - 1))) head--;
    let tail = 0;
    while (tail < max - head && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) tail++;
    if (tail > 0 && isLowSurrogate(a.charCodeAt(a.length - tail)) && a.length - tail > head) tail--;
    return { from: head, to: a.length - tail, insert: b.slice(head, b.length - tail) };
}
const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

// Wrap or unwrap a selection: typing the marker over already-marked text
// takes it off again, so Ctrl+B on bold text goes back to plain.
function wrap(text, start, end, before, after) {
    const inner = text.slice(start, end);
    if (inner.length >= before.length + after.length &&
        inner.startsWith(before) && inner.endsWith(after)) {
        const bare = inner.slice(before.length, inner.length - after.length);
        return { text: text.slice(0, start) + bare + text.slice(end), selStart: start, selEnd: start + bare.length };
    }
    // B125: markers around the selection (or the caret) - the second press
    // of a toggle takes them off instead of stacking a second pair, which
    // is how "bold twice" used to end up as four stars on each side.
    if (start >= before.length && end + after.length <= text.length &&
        text.slice(start - before.length, start) === before &&
        text.slice(end, end + after.length) === after) {
        return {
            text: text.slice(0, start - before.length) + inner + text.slice(end + after.length),
            selStart: start - before.length,
            selEnd: start - before.length + inner.length,
        };
    }
    const next = before + inner + after;
    const selStart = start + before.length;
    return { text: text.slice(0, start) + next + text.slice(end), selStart, selEnd: selStart + inner.length };
}

// Tab over a multi-line selection indents every touched line, not just the caret.
function indentLines(text, start, end, indent) {
    const pad = indent || '  ';
    const from = lineBounds(text, start).start;
    const body = text.slice(from, end);
    const next = body.split('\n').map(l => pad + l).join('\n');
    return { text: text.slice(0, from) + next + text.slice(end), selStart: from, selEnd: from + next.length };
}

function outdentLines(text, start, end) {
    const from = lineBounds(text, start).start;
    const body = text.slice(from, end);
    const next = body.split('\n').map(l => {
        if (l.startsWith('  ')) return l.slice(2);
        if (l.startsWith('\t')) return l.slice(1);
        if (l.startsWith(' ')) return l.slice(1);
        return l;
    }).join('\n');
    return { text: text.slice(0, from) + next + text.slice(end), selStart: from, selEnd: from + next.length };
}

// B125: Enter on a list line continues the list the way a writer expects.
// An empty item ends the list instead of adding another marker, and an
// ordered item counts up. Returns the new text and caret, or null when the
// part of the line before the caret is not a list item.
function continueList(text, caret, selEnd) {
    const end = Math.max(caret, selEnd == null ? caret : selEnd);
    const lineStart = text.lastIndexOf('\n', caret - 1) + 1;
    const lineEnd = text.indexOf('\n', lineStart);
    const full = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
    // B126: a numbered task ("1. [ ] ") keeps its box when continued, like
    // a bullet task does.
    const m = /^(\s*)((?:[-*+]\s+\[[ xX]\]\s|\d+[.)]\s+\[[ xX]\]\s|[-*+]\s|\d+[.)]\s))/.exec(text.slice(lineStart, caret));
    if (!m) return null;
    // An empty item: the marker comes off, the list ends, the caret stays.
    if (caret === end && caret === lineStart + full.length && full.trim() === m[0].trim()) {
        return { text: text.slice(0, lineStart) + text.slice(lineStart + m[0].length), caret: lineStart };
    }
    let prefix = m[0].replace(/[xX]/, ' ');
    // B125: ordered items count up - "1." continues as "2.".
    prefix = prefix.replace(/^(\s*)(\d+)([.)])/, (w, sp, n, close) => `${sp}${Number(n) + 1}${close}`);
    return {
        text: text.slice(0, caret) + '\n' + prefix + text.slice(end),
        caret: caret + 1 + prefix.length,
    };
}

// B125: a line prefix applies to every touched line, not just the first,
// and a task keeps its checkbox under the new prefix ("- [ ] x" survives
// "- " instead of losing the box). Empty lines are left alone.
function reprefixLines(text, start, end, prefix) {
    const from = lineBounds(text, start).start;
    let stop = end;
    // A selection that ends right after a newline does not touch that line.
    if (stop > from && text[stop - 1] === '\n') stop -= 1;
    const to = lineBounds(text, stop).end;
    const body = text.slice(from, to);
    const next = body.split('\n')
        .map((l) => (l.trim() ? prefix + l.replace(/^(?:#{1,6}\s|>\s|[-*+]\s+|\d+[.)]\s+)/, '') : l))
        .join('\n');
    return { text: text.slice(0, from) + next + text.slice(to), selStart: from, selEnd: from + next.length };
}

// B124: the compare dialog marks the lines a version does not share with
// the version it is compared against. The common prefix and suffix line
// counts: everything between them is the changed region, on both sides.
function diffLines(a, b) {
    const la = String(a).split('\n'), lb = String(b).split('\n');
    let pre = 0;
    while (pre < la.length && pre < lb.length && la[pre] === lb[pre]) pre++;
    let suf = 0;
    while (suf < la.length - pre && suf < lb.length - pre
        && la[la.length - 1 - suf] === lb[lb.length - 1 - suf]) suf++;
    return { pre, suf };
}

// Ctrl+Enter on a line: tick the box, untick it, or make the line a task.
function toggleTaskAt(text, caret) {
    const { start, end } = lineBounds(text, caret);
    const line = text.slice(start, end);
    let next = null;
    if (/\[[ xX]\]/.test(line)) {
        next = line.indexOf('[ ]') >= 0 ? line.replace('[ ]', '[x]') : line.replace(/\[[xX]\]/, '[ ]');
    } else if (/^\s*[-*+]\s+\S/.test(line)) {
        next = line.replace(/^(\s*[-*+]\s+)/, '$1[ ] ');
    } else if (/^\s*\d+[.)]\s+\S/.test(line)) {
        next = line.replace(/^(\s*\d+[.)]\s+)/, '$1[ ] ');
    } else if (line.trim()) {
        next = '- [ ] ' + line;
    } else {
        return { text, caret, changed: false };
    }
    return { text: text.slice(0, start) + next + text.slice(end), caret: start + next.length, changed: true };
}

// ---------- wiki-link completion ----------

// Is the caret inside an unfinished [[link? Returns the text typed so far and
// the offset of the opening brackets, or null.
function linkRequest(text, caret) {
    const i = Math.min(caret, text.length);
    const from = Math.max(0, i - 80);
    const m = /\[\[([^\][\n]*)$/.exec(text.slice(from, i));
    return m ? { query: m[1], from: from + m.index } : null;
}

function completeLinks(query, notes, limit) {
    const cap = limit || 8;
    const scored = [];
    for (const n of notes) {
        const name = String(n.name === undefined ? n : n.name);
        const hit = fuzzy(query, name);
        if (!hit) continue;
        scored.push({
            name,
            path: n.path || null,
            words: n.words || 0,
            score: hit.score + (n.words || 0) * 0.01,
            marks: hit.marks
        });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, cap);
}

// ---------- note identity and link resolution ----------
// One rule, written twice on purpose: here, for the page, and in
// crates/vault/src/index.rs (LinkTable). tests/fixtures/link-resolution.json
// holds the cases both must agree on, so the preview, the Links panel, the graph, backlinks
// and the CLI never disagree about where a link goes.

const NOTE_EXT = /\.md$/i;
// B131: the characters joinVault strips when a link creates a note (the
// Windows-illegal ones). Stripped on both sides of the key, so a link
// resolves to the note its own click would have made.
const UNSAFE_CHARS = /[:*?"<>|]/g;

// A note's identity: its vault-relative path with `/` separators, the one
// recognised extension dropped, case folded. A dot anywhere else is part of the
// title ("Release 1.2").
function noteKey(rel) {
    return String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(NOTE_EXT, '').replace(UNSAFE_CHARS, '').toLowerCase();
}

// What a link asks for, in the same shape. Anchors and aliases are already gone
// (wikiLinks strips them); this only tidies the path.
function linkKey(ident) {
    let s = String(ident == null ? '' : ident).trim();
    s = s.replace(/\\+$/, '');          // [[A\|B]] in a table leaves the escape behind
    s = s.replace(/\\/g, '/');
    while (s.startsWith('./')) s = s.slice(2);
    s = s.replace(/^\/+/, '').trim();
    return s.replace(NOTE_EXT, '').replace(UNSAFE_CHARS, '').toLowerCase();
}

// A line with its inline code spans blanked out, one mask character per
// character: a run of N backticks opens a span that closes at the next run of
// exactly N, and a run with no partner is literal. Same rule as
// mask_code_spans in crates/vault/src/prose.rs.
function maskCodeSpans(line) {
    if (!line.includes('`')) return line;
    const runAt = (i) => { let n = 0; while (line[i + n] === '`') n++; return n; };
    let out = '';
    let i = 0;
    while (i < line.length) {
        if (line[i] !== '`') { out += line[i++]; continue; }
        const open = runAt(i);
        let j = i + open;
        let end = -1;
        while (j < line.length) {
            if (line[j] !== '`') { j++; continue; }
            const run = runAt(j);
            if (run === open) { end = j + run; break; }
            j += run;
        }
        if (end < 0) { out += line.slice(i, i + open); i += open; continue; }
        out += '\u001a'.repeat(end - i);
        i = end;
    }
    return out;
}

// The prose of a note, line by line, code spans masked: what links are read
// from. Frontmatter and fenced code are not prose. Same walk as prose_lines in
// crates/vault/src/prose.rs (split_frontmatter in index.rs for the top).
function proseLines(text) {
    const src = String(text || '').replace(/^\ufeff/, '');
    const lines = src.split('\n').map((l) => l.replace(/\r$/, ''));
    let i = 0;
    if (/^---\r?\n/.test(src)) {
        const close = lines.findIndex((l, k) => k > 0 && /^(---|\.\.\.)$/.test(l.trimEnd()));
        if (close > 0) i = close + 1;
    }
    const out = [];
    let fence = null;
    for (; i < lines.length; i++) {
        const line = lines[i];
        if (fence) { if (fenceCloses(line, fence)) fence = null; continue; }
        fence = fenceOpen(line);
        if (fence) continue;
        out.push(maskCodeSpans(line));
    }
    return out;
}

// The link targets in a note's prose, as written: [[Note]], [[Note#Heading]],
// [[Note|alias]] and [[Note#Heading|alias]] all name "Note". Links inside
// code or frontmatter are not links (extract_links in index.rs agrees).
function wikiLinks(text) {
    const out = [];
    for (const src of proseLines(text)) {
        let cursor = 0;
        for (;;) {
            const open = src.indexOf('[[', cursor);
            if (open < 0) break;
            const close = src.indexOf(']]', open + 2);
            if (close < 0) break;
            const name = src.slice(open + 2, close).split(/[|#]/)[0].trim();
            if (name) out.push(name);
            cursor = close + 2;
        }
    }
    return out;
}

// Candidates are ordered the same way everywhere: shallower first, then by key,
// then by path, compared as plain strings (no locale).
const byPlace = (a, b) => a.depth - b.depth || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// `relOf(path)` gives a file's vault-relative path. resolve(link) answers
// { path, candidates }: path is the note the link opens (null if none), and
// more than one candidate means the bare name was ambiguous - the page asks,
// the index and the CLI take the first.
function linkTable(files, relOf) {
    const byKey = new Map(), byStem = new Map(), byPath = new Map(), all = [];
    for (const f of files || []) {
        const path = typeof f === 'string' ? f : f.path;
        const key = noteKey(relOf(path));
        const entry = { path, key, depth: key.split('/').length };
        all.push(entry);
        byPath.set(String(path).toLowerCase(), entry);
        const held = byKey.get(key);
        if (!held || byPlace(entry, held) < 0) byKey.set(key, entry);
        const stem = key.slice(key.lastIndexOf('/') + 1);
        if (!byStem.has(stem)) byStem.set(stem, []);
        byStem.get(stem).push(entry);
    }
    for (const list of byStem.values()) list.sort(byPlace);
    all.sort(byPlace);
    const answer = (list) => ({ path: list.length ? list[0].path : null, candidates: list.map(e => e.path) });
    function resolve(ident) {
        const raw = String(ident == null ? '' : ident).trim();
        const whole = byPath.get(raw.toLowerCase());
        if (whole) return answer([whole]);
        const key = linkKey(raw);
        if (!key) return answer([]);
        const exact = byKey.get(key);
        if (exact) return answer([exact]);
        // A bare name matches any note with that name; a partial path matches
        // the end of a note path at a folder boundary.
        if (!key.includes('/')) return answer(byStem.get(key) || []);
        return answer(all.filter(e => e.key.endsWith('/' + key)));
    }
    return { resolve };
}

// ---------- vault index queries ----------

// Tags nest: #project matches #project/alpha. Same rule as the backend index.
function tagMatches(noteTag, wanted) {
    return noteTag === wanted || noteTag.startsWith(wanted + '/');
}

function tagIndex(index) {
    const map = new Map();
    for (const f of (index && index.files) || []) map.set(f.path, f.tags || []);
    return map;
}

function notesByTag(index, tag) {
    if (!index || !tag) return [];
    return index.files.filter(f => (f.tags || []).some(t => tagMatches(t, tag)));
}

// Links that point at a note nobody has written yet, most-linked first.
function unresolvedLinks(index) {
    if (!index) return [];
    return index.nodes
        .filter(n => !n.resolved)
        .map(n => ({ name: n.name, count: n.degree }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

// Notes the vault links to from nowhere: no outgoing link, no backlink.
function orphanNotes(index) {
    if (!index) return [];
    return index.nodes
        .filter(n => n.resolved && n.degree === 0)
        .map(n => ({ path: n.id, name: n.name }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

// The graph as a subset: one tag, and unresolved nodes on or off.
function graphSubset(index, opts) {
    const o = opts || {};
    if (!index) return { nodes: [], edges: [] };
    const tags = tagIndex(index);
    const showUnresolved = o.showUnresolved !== false;
    const keep = index.nodes.filter(n => {
        if (!n.resolved) return showUnresolved;
        if (o.tag) return (tags.get(n.id) || []).some(t => tagMatches(t, o.tag));
        return true;
    });
    const ids = new Set(keep.map(n => n.id));
    return { nodes: keep, edges: index.edges.filter(e => ids.has(e.from) && ids.has(e.to)) };
}

// ---------- task panel ----------

function taskFilter(tasks, opts) {
    const o = opts || {};
    const mode = o.mode || 'all';
    return (tasks || []).filter(t => {
        if (mode === 'open' && t.done) return false;
        if (mode === 'done' && !t.done) return false;
        if (o.note && t.file !== o.note) return false;
        return true;
    });
}

function groupTasks(tasks) {
    const byFile = new Map();
    for (const t of tasks || []) {
        if (!byFile.has(t.file)) byFile.set(t.file, []);
        byFile.get(t.file).push(t);
    }
    return [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

// Search hits arrive with every matching line; this trims them for display
// and finds where the term sits in each line so it can be highlighted.
function matchLines(hit, term, limit) {
    const lower = String(term).toLowerCase();
    return (hit.matches || []).slice(0, limit || 3).map(m => {
        const text = String(m.text || '');
        return { line: m.line, text, idx: text.toLowerCase().indexOf(lower) };
    });
}

// ---------- folder colours for the graph ----------

// HSL -> #rrggbb, so a palette can be painted on a canvas and picked with
// <input type="color"> without any colour library.
function hslHex(h, s, l) {
    const hue = ((h % 360) + 360) % 360;
    const sat = clamp01(s / 100), light = clamp01(l / 100);
    const c = (1 - Math.abs(2 * light - 1)) * sat;
    const x = c * (1 - Math.abs((hue / 60) % 2 - 1));
    const m = light - c / 2;
    const seg = hue < 60 ? [c, x, 0] : hue < 120 ? [x, c, 0] : hue < 180 ? [0, c, x]
        : hue < 240 ? [0, x, c] : hue < 300 ? [x, 0, c] : [c, 0, x];
    return '#' + seg.map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('');
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));

// Perceived brightness; blues read much dimmer than greens at the same lightness.
const luminance = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
};

// FNV-1a, so two folders that differ by a single path segment end up on
// different hues -- a rolling "h * 31" hash kept putting 'work' and 'play'
// in the same colour.
function folderHash(name) {
    let h = 2166136261;
    for (const ch of String(name || '')) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
    // FNV's low bits are lazy; mixing them out stops folders stacking on the
    // same palette slot.
    h ^= h >>> 15;
    h = Math.imul(h, 2246822507) >>> 0;
    h ^= h >>> 13;
    return h >>> 0;
}

// Only #rgb and #rrggbb count as a colour; anything else is ignored.
function normalizeColor(value) {
    const s = String(value || '').trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(s)) return s;
    if (/^#[0-9a-f]{3}$/.test(s)) return '#' + s.slice(1).split('').map(c => c + c).join('');
    return '';
}

// The colour a folder gets: what the user picked, else a hue its name hashes to.
// Sampling the hue wheel (360 of them) instead of a small set of slots keeps two
// different folders apart. The seed rotates every automatic colour (shuffle).
// Unresolved ghosts are painted by the theme, not here.
function folderColorFor(folder, chosen, seed) {
    const picked = chosen && normalizeColor(chosen[folder || '']);
    if (picked) return picked;
    const h = folderHash(folder || '');
    const hue = (h + (Number(seed) || 0) * 41) % 360;
    const sat = 42 + (h % 22);
    let light = 52 + ((h >> 6) % 22);
    let hex = hslHex(hue, sat, light);
    // A dark blue and a bright yellow are not equally readable, so each colour
    // is nudged into the same brightness band.
    while (luminance(hex) < 0.42 && light < 84) {
        light += 3;
        hex = hslHex(hue, sat, light);
    }
    while (luminance(hex) > 0.8 && light > 42) {
        light -= 2;
        hex = hslHex(hue, sat, light);
    }
    return hex;
}

// The vault's folders, '' for the root, biggest first: the list you want to
// colour starts where the notes are.
function folderList(entries) {
    const counts = new Map();
    for (const e of (entries || [])) {
        const folder = e.folder || '';
        counts.set(folder, (counts.get(folder) || 0) + (e.count || 1));
    }
    const named = [...counts.keys()].filter(f => f)
        .sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));
    return (counts.has('') ? [''] : []).concat(named);
}

// ---------- themes ----------
// Three themes, all driven by the CSS variables in style.css: dark is the
// default, void is the same layout on near-black ink for a dark room, light
// is for a bright one. The graph and the canvas paint themselves, so each
// theme also carries the colour keys those two modules read. dark returns
// null: the modules' own defaults already are the dark theme.
const THEMES = ['dark', 'void', 'light'];

const GRAPH_PALETTES = {
    void: {
        bg: '#04060a', edge: 'rgba(127, 146, 164, 0.26)', edgeLit: 'rgba(79, 214, 189, 0.82)',
        node: 'rgba(127, 146, 164, 0.58)', nodeLit: '#8fe3d4', active: '#4fd6bd',
        nodeDim: 'rgba(127, 146, 164, 0.17)', edgeDim: 'rgba(127, 146, 164, 0.08)',
        unresolved: 'rgba(242, 183, 107, 0.46)', unresolvedEdge: 'rgba(242, 183, 107, 0.62)',
        text: 'rgba(200, 213, 224, 0.74)', textLit: '#4fd6bd',
        tip: 'rgba(4, 6, 10, 0.92)', tipText: '#c8d5e0', tipMuted: 'rgba(200, 213, 224, 0.62)'
    },
    light: {
        bg: '#f7f8fa', edge: 'rgba(90, 110, 124, 0.28)', edgeLit: 'rgba(25, 115, 99, 0.8)',
        node: 'rgba(90, 110, 124, 0.5)', nodeLit: '#2f9d8b', active: '#197363',
        nodeDim: 'rgba(90, 110, 124, 0.16)', edgeDim: 'rgba(90, 110, 124, 0.08)',
        unresolved: 'rgba(138, 93, 36, 0.45)', unresolvedEdge: 'rgba(138, 93, 36, 0.65)',
        text: 'rgba(29, 36, 44, 0.75)', textLit: '#197363',
        tip: 'rgba(236, 238, 242, 0.92)', tipText: '#1d242c', tipMuted: 'rgba(29, 36, 44, 0.6)'
    }
};

// Keys mirror canvas.js's DEFAULT_THEME, so no dark colour leaks through.
const CANVAS_PALETTES = {
    void: {
        bg: '#04060a', grid: 'rgba(200, 213, 224, 0.2)', fill: 'rgba(200, 213, 224, 0.05)',
        stroke: 'rgba(127, 146, 164, 0.55)', text: '#c8d5e0', linkText: '#8fe3d4',
        sel: '#4fd6bd', selFill: 'rgba(79, 214, 189, 0.13)', hover: 'rgba(242, 183, 107, 0.6)',
        handle: '#7f92a4', handleHover: '#f2b76b',
        edge: 'rgba(127, 146, 164, 0.5)', edgeLit: '#8fe3d4', label: '#7f92a4', connect: '#f2b76b'
    },
    light: {
        bg: '#f7f8fa', grid: 'rgba(29, 36, 44, 0.18)', fill: 'rgba(29, 36, 44, 0.04)',
        stroke: 'rgba(29, 36, 44, 0.35)', text: '#1d242c', linkText: '#197363',
        sel: '#197363', selFill: 'rgba(25, 115, 99, 0.12)', hover: 'rgba(138, 93, 36, 0.6)',
        handle: '#475462', handleHover: '#8a5d24',
        edge: 'rgba(29, 36, 44, 0.4)', edgeLit: '#197363', label: '#475462', connect: '#8a5d24'
    }
};

function isTheme(name) { return THEMES.includes(name);
}
// One key walks the whole list instead of flipping between two: dark -> void
// -> light -> dark.
function nextTheme(name) { return THEMES[(THEMES.indexOf(name) + 1) % THEMES.length];
}
function graphPalette(theme) { return GRAPH_PALETTES[theme] || null; }
function canvasPalette(theme) { return CANVAS_PALETTES[theme] || null; }

// ---------- panel widths ----------
// The two side bars are draggable, so a drag, an arrow-key nudge or a value
// loaded from prefs all end up here: junk falls back to the default instead of
// leaving a 1px sidebar or a bar wider than the window.
const PANEL_LIMITS = {
    sidebar: { min: 180, max: 480, default: 272 },
    panel: { min: 200, max: 520, default: 334 }
};

function clampPanelWidth(which, value) {
    const lim = PANEL_LIMITS[which];
    if (!lim) return 0;
    const n = Number(value);
    if (!Number.isFinite(n)) return lim.default;
    return Math.min(lim.max, Math.max(lim.min, Math.round(n)));
}

// The width a bar is allowed to take, read from prefs. A missing or null width
// is junk, not 0: it goes back to the default instead of pinching the bar shut.
function panelWidth(prefs, which) {
    const saved = prefs && prefs[which === 'sidebar' ? 'sidebarWidth' : 'panelWidth'];
    return clampPanelWidth(which, saved == null ? NaN : saved);
}

// ---------- local prefs, recents, pins, session ----------

function createStore(storage) {
    const get = (key, fallback) => {
        try {
            const raw = storage && storage.getItem(key);
            return raw == null ? fallback : JSON.parse(raw);
        } catch (_) { return fallback; }
    };
    const set = (key, value) => {
        try { if (storage) storage.setItem(key, JSON.stringify(value)); } catch (_) { /* private mode, full disk */ }
    };
    return { get, set };
}

const vaultKey = (vault, what) => 'zephyr:vault:' + String(vault).toLowerCase() + ':' + what;

function loadPrefs(store, defaults) {
    const saved = store.get('zephyr:prefs', {});
    const merged = { ...(defaults || {}), ...saved };
    if (!Array.isArray(merged.collapsed)) merged.collapsed = (defaults && defaults.collapsed) || [];
    if (typeof merged.editorSize !== 'number') merged.editorSize = (defaults && defaults.editorSize) || 13.5;
    // A number saved as a string still means the same thing; junk falls back.
    const num = (value, fallback) => {
        const n = Number(value);
        return Number.isFinite(n) ? n : fallback;
    };
    merged.autosaveMs = num(merged.autosaveMs, (defaults && defaults.autosaveMs) || 700);
    merged.paletteSeed = num(merged.paletteSeed, (defaults && defaults.paletteSeed) || 0);
    // A theme nobody knows about would leave the page half-painted.
    if (!isTheme(merged.theme)) merged.theme = isTheme(defaults && defaults.theme) ? defaults.theme : THEMES[0];
    // Panel widths are pixels a person dragged: clamp them, never trust them.
    merged.sidebarWidth = panelWidth(merged, 'sidebar');
    merged.panelWidth = panelWidth(merged, 'panel');
    return merged;
}

function savePrefs(store, prefs) { store.set('zephyr:prefs', prefs); }

function pushRecent(store, vault, path, limit) {
    if (!vault || !path) return [];
    const list = recentPaths(store, vault).filter(p => p !== path);
    list.unshift(path);
    const kept = list.slice(0, limit || 12);
    store.set(vaultKey(vault, 'recent'), kept);
    return kept;
}

function recentPaths(store, vault) {
    const list = store.get(vaultKey(vault, 'recent'), []);
    return Array.isArray(list) ? list : [];
}

function pins(store, vault) {
    const list = store.get(vaultKey(vault, 'pins'), []);
    return new Set(Array.isArray(list) ? list : []);
}

// Returns whether the note is pinned afterwards.
function togglePin(store, vault, path) {
    const set = pins(store, vault);
    const now = !set.has(path);
    if (now) set.add(path); else set.delete(path);
    store.set(vaultKey(vault, 'pins'), [...set]);
    return now;
}

// A renamed file keeps its place: in the recents, the pins and the remembered
// session, the old path becomes the new one. Returns what changed, for tests.
function renamePath(store, vault, from, to) {
    if (!vault || !from || !to || from === to) return { recent: false, pinned: false, session: false };
    const recent = recentPaths(store, vault);
    const hadRecent = recent.includes(from);
    if (hadRecent) store.set(vaultKey(vault, 'recent'), recent.map(p => (p === from ? to : p)).filter((p, i, a) => a.indexOf(p) === i));
    const pinned = pins(store, vault);
    const hadPin = pinned.has(from);
    if (hadPin) { pinned.delete(from); pinned.add(to); store.set(vaultKey(vault, 'pins'), [...pinned]); }
    const session = loadSession(store, vault);
    const hadSession = !!(session && session.file === from);
    if (hadSession) saveSession(store, vault, { ...session, file: to });
    return { recent: hadRecent, pinned: hadPin, session: hadSession };
}

function saveSession(store, vault, obj) {
    if (!vault) return;
    store.set(vaultKey(vault, 'session'), obj || {});
}

function loadSession(store, vault) {
    if (!vault) return null;
    const s = store.get(vaultKey(vault, 'session'), null);
    return s && typeof s === 'object' ? s : null;
}

function readingTime(words) {
    return Math.max(1, Math.round((words || 0) / 220));
}

// Folder colours are per vault: two vaults can have a folder with the same
// name and no reason to share a colour.
function folderColors(store, vault) {
    if (!vault) return {};
    const saved = store.get(vaultKey(vault, 'colors'), {});
    const out = {};
    for (const [folder, value] of Object.entries(saved && typeof saved === 'object' ? saved : {})) {
        const hex = normalizeColor(value);
        if (hex) out[folder] = hex;
    }
    return out;
}

// Returns the vault's colour map after the pick; a bad colour changes nothing.
function setFolderColor(store, vault, folder, hex) {
    if (!vault) return {};
    const map = folderColors(store, vault);
    const color = normalizeColor(hex);
    if (!color) return map;
    map[folder || ''] = color;
    store.set(vaultKey(vault, 'colors'), map);
    return map;
}

function clearFolderColor(store, vault, folder) {
    if (!vault) return {};
    const map = folderColors(store, vault);
    delete map[folder || ''];
    store.set(vaultKey(vault, 'colors'), map);
    return map;
}

function resetFolderColors(store, vault) {
    if (vault) store.set(vaultKey(vault, 'colors'), {});
    return {};
}

// ---------- Markdown tables: cells you can click ----------
// The editor keeps plain text, so a table is lines full of pipes. These find
// the cell under the caret and rewrite it without disturbing the rest of the row.

const TABLE_LINE = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR = /^\s*\|[-:\s|]+\|\s*$/;

function tableCells(line) {
    // Each pipe-delimited cell with the offsets of its contents in the line.
    // A row ends with a pipe, so a cell whose closing pipe is the last
    // character is not a cell.
    const cells = [];
    let i = 0;
    while (i < line.length) {
        if (line[i] !== '|') { i++; continue; }
        let j = i + 1;
        while (j < line.length) {
            // A `\|` is content, not a border (B94): skipping only to the next
            // pipe made every escaped-pipe cell split in two.
            if (line[j] === '\\') { j += 2; continue; }
            if (line[j] === '|') break;
            j++;
        }
        if (j < line.length) cells.push({ raw: line.slice(i + 1, j), start: i + 1, end: j });
        i = j;
    }
    return cells;
}

function tableBlockAt(text, index) {
    // The cell the caret sits in, with its offsets in the whole document.
    const bounds = lineBounds(text, index);
    const line = text.slice(bounds.start, bounds.end);
    if (!TABLE_LINE.test(line) || TABLE_SEPARATOR.test(line)) return null;
    const cells = tableCells(line);
    if (cells.length < 2) return null;
    // The caret is a document offset; the cell offsets live inside the line.
    // Comparing them directly found no cell below the first line (B94).
    const at = index - bounds.start;
    const column = cells.findIndex((c) => at >= c.start && at <= c.end);
    if (column === -1) return null;
    const cell = cells[column];
    return {
        start: bounds.start + cell.start,
        end: bounds.start + cell.end,
        value: cell.raw.trim(),
        column,
        columns: cells.length,
        line: 1 + text.slice(0, bounds.start).split('\n').length - 1
    };
}

function replaceTableCell(text, start, end, value) {
    // One cell swapped out; the pipes around it stay exactly where they were.
    const clean = String(value).replace(/\n/g, ' ').replace(/\|/g, '\\|').trim();
    return text.slice(0, start) + ' ' + clean + ' ' + text.slice(end);
}

function tableAt(text, caret) {
    // The whole table around the caret: header, separator and body rows.
    const bounds = lineBounds(text, caret);
    const lines = text.split('\n');
    const caretLine = 1 + text.slice(0, bounds.start).split('\n').length - 1;
    let first = caretLine - 1;
    while (first > 0 && TABLE_LINE.test(lines[first - 1])) first--;
    let last = caretLine;
    while (last < lines.length && TABLE_LINE.test(lines[last])) last++;
    const rows = lines.slice(first, last).map((line) => tableCells(line).map((c) => c.raw.trim()));
    if (rows.length < 2 || !TABLE_SEPARATOR.test(lines[first + 1] || '')) return null;
    return { start: first, end: last, header: rows[0], rows: rows.slice(2) };
}

// ---------- database view ----------
// The rows arrive from Rust already parsed; these shape them for display.

const META_NAME_KEY = '__name';

function metaValue(row, key) {
    if (key === META_NAME_KEY) return String(row.name || '');
    if (key === '__folder') return String(row.folder || '');
    if (key === '__words') return String(row.words || 0);
    if (key === '__modified') return String(row.mtime_ms || 0);
    if (key === '__tasks') return String(row.open_tasks || 0);
    if (key === '__tags') return (row.tags || []).join(' ');
    const field = (row.fields || []).find((f) => f.key === key);
    return field ? String(field.value) : '';
}

const META_NUMERIC_KEYS = new Set(['__modified', '__words', '__tasks']);
const NUMBER_LIKE = /^[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/i;

// A column is numeric when every value it has is a number: "2, 10" sorts as
// numbers, "v2, v10" as text. Empty cells sort last in both directions, and the
// path breaks ties, so the same rows always come out in the same order.
function metaSort(rows, key, dir) {
    const sign = dir === -1 ? -1 : 1;
    const values = new Map(rows.map((row) => [row, metaValue(row, key).trim()]));
    const builtin = META_NUMERIC_KEYS.has(key);
    const filled = [...values.values()].filter((v) => v !== '');
    const numeric = builtin || (filled.length > 0 && filled.every((v) => NUMBER_LIKE.test(v)));
    const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return [...rows].sort((a, b) => {
        const x = values.get(a), y = values.get(b);
        const xEmpty = !builtin && x === '', yEmpty = !builtin && y === '';
        if (xEmpty || yEmpty) return xEmpty && yEmpty ? byPath(a, b) : xEmpty ? 1 : -1;
        let cmp;
        if (numeric) cmp = (Number(x) || 0) - (Number(y) || 0);
        else {
            const xl = x.toLowerCase(), yl = y.toLowerCase();
            cmp = xl < yl ? -1 : xl > yl ? 1 : 0;
        }
        return cmp ? cmp * sign : byPath(a, b);
    });
}

// Every folder that holds a note, its ancestors included, with how many notes
// sit in it and below. Built from vault-relative paths, so a note in
// Work/Projects makes both "Work" and "Work/Projects" choosable. The vault root
// is not listed: the table offers it as its own, labelled choice.
function vaultFolders(relPaths) {
    const counts = new Map();
    for (const rel of relPaths || []) {
        const parts = String(rel).replace(/\\/g, '/').split('/').slice(0, -1).filter(Boolean);
        for (let i = 1; i <= parts.length; i++) {
            const folder = parts.slice(0, i).join('/');
            counts.set(folder, (counts.get(folder) || 0) + 1);
        }
    }
    return [...counts.keys()].sort((a, b) => {
        const x = a.toLowerCase(), y = b.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
    }).map((folder) => ({ folder, count: counts.get(folder) }));
}

function metaFilter(rows, query, keys) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => {
        const hay = [row.name, row.folder, metaValue(row, '__tags')]
            .concat(keys.map((k) => metaValue(row, k)))
            .join(' ')
            .toLowerCase();
        return hay.includes(q);
    });
}

function metaColumns(rows, limit) {
    // Columns in the order they first appear, most-used keys first.
    const count = new Map();
    for (const row of rows) {
        for (const f of row.fields || []) {
            if (f.key && !f.key.startsWith('_')) count.set(f.key, (count.get(f.key) || 0) + 1);
        }
    }
    return [...count.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, Math.max(1, limit))
        .map(([key]) => key);
}

// ---------- Kanban ----------
// Columns are decided by the `📅` date on the task, same shape as the embed.

const KANBAN_COLUMNS = [
    { id: 'overdue', label: 'Overdue', tone: 'danger' },
    { id: 'today', label: 'Today', tone: 'accent' },
    { id: 'upcoming', label: 'Upcoming', tone: 'info' },
    { id: 'backlog', label: 'Backlog', tone: 'muted' },
    { id: 'done', label: 'Done', tone: 'success' }
];

// The token after the calendar mark, if it is a real calendar day. Same rule
// as the vault crate's extract_due / valid_date (tests/fixtures/text-rules.json).
function validDate(raw) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (!m) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] || 0;
    return y >= 1 && d >= 1 && d <= days;
}

function dueDate(text) {
    const m = String(text).match(/\u{1F4C5}\s*(\S*)/u);
    return m && validDate(m[1]) ? m[1] : '';
}

// A task's words without the date token dueDate reads: a board card or a day
// cell shows the date on its own, so leaving it in the text says it twice. An
// invalid date is shown nowhere else, so it stays.
function taskLabel(text) {
    const s = String(text);
    const m = s.match(/\s*\u{1F4C5}\s*(\S*)/u);
    if (!m || m.index === undefined || !validDate(m[1])) return s.trim();
    return (s.slice(0, m.index).trimEnd() + ' ' + s.slice(m.index + m[0].length).trimStart()).trim();
}

// ---------- calendar dates ----------
// A task's date is a calendar day, not an instant. "Today" is read from the
// local clock's year, month and day; arithmetic happens on the calendar, never
// on milliseconds, so near midnight in UTC-08 or UTC+10, or across a daylight-
// saving change, the date is the one on the user's wall calendar.

const pad2 = (n) => String(n).padStart(2, '0');

function localDate(when) {
    const d = when instanceof Date ? when : new Date(when === undefined ? Date.now() : when);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// `iso` plus `days` calendar days. Computed in UTC on purpose: a calendar date
// has no time zone, and UTC has no daylight-saving days of 23 or 25 hours.
function addDays(iso, days) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return '';
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(days || 0)));
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function daySlice(iso, from, days) {
    return iso >= from && iso <= addDays(from, days);
}

// Which column a task sits in today.
function kanbanColumnOf(t, today) {
    const day = String(today || '').slice(0, 10);
    if (t.done) return 'done';
    const due = t.due || dueDate(t.text);
    if (!due) return 'backlog';
    if (due < day) return 'overdue';
    if (due === day) return 'today';
    if (daySlice(due, day, 7)) return 'upcoming';
    return 'backlog';
}

// What dropping a card on a column means, defined once. `null` means nothing
// changes: a card dropped back into its own column keeps its date (a task due
// tomorrow stays due tomorrow in Upcoming). Otherwise `done` is the box and
// `due` the date: a date sets it, '' removes it, undefined leaves it alone.
//   Overdue  -> open, due yesterday
//   Today    -> open, due today
//   Upcoming -> open, due in three days
//   Backlog  -> open, no date
//   Done     -> ticked, date kept
function boardMove(t, column, today) {
    if (kanbanColumnOf(t, today) === column) return null;
    switch (column) {
        case 'overdue': return { done: false, due: addDays(today, -1) };
        case 'today': return { done: false, due: addDays(today, 0) };
        case 'upcoming': return { done: false, due: addDays(today, 3) };
        case 'backlog': return { done: false, due: '' };
        case 'done': return { done: true, due: undefined };
        default: return null;
    }
}

// B127: a date move names the date it replaced. Dragging a card to Backlog
// used to erase a March date without a word and say "Task reopened".
// newDue: undefined or null leaves the date alone, "" clears it, anything
// else sets it. Returns the notice text, or null when the date did not move.
function dueMoveNote(oldDue, newDue) {
    if (newDue === undefined || newDue === null) return null;
    const had = oldDue || '';
    const now = newDue || '';
    if (had === now) return null;
    const was = had ? `was 📅 ${had}` : 'it had no date';
    return now === '' ? `Due date cleared — ${was}` : `Due date set to ${now} — ${was}`;
}

// B103: which task a dropped card means. The drag carries the card's own text;
// a line number alone can name a different task after an outside edit moved
// things under the drag, so the text resolves first and the line is only a
// fallback for a card with no text to carry. Text that matches nothing is
// stale — not a guess at whatever now sits at that line.
function taskForDrop(tasks, path, line, text) {
    if (typeof text === 'string' && text !== '') {
        return (tasks || []).find((t) => t.file === path && (t.text || '') === text) || null;
    }
    return (tasks || []).find((t) => t.file === path && t.line === line) || null;
}

function kanbanColumns(tasks, today) {
    const cols = { overdue: [], today: [], upcoming: [], backlog: [], done: [] };
    for (const t of tasks || []) cols[kanbanColumnOf(t, today)].push(t);
    for (const col of Object.values(cols)) {
        col.sort((a, b) => (a.due || '') < (b.due || '') ? -1 : (a.due || '') > (b.due || '') ? 1 : 0);
    }
    return cols;
}

// A cache of strings bounded by their total length, least recently used out
// first. The preview keeps images in one (as data URLs), so a vault full of
// pictures cannot grow the page without limit. The entry just added is never
// the one dropped, even if it alone is over the limit.
function sizedCache(limit) {
    const map = new Map();
    let size = 0;
    return {
        get(key) {
            const value = map.get(key);
            if (value !== undefined) { map.delete(key); map.set(key, value); }
            return value;
        },
        set(key, value) {
            if (map.has(key)) size -= map.get(key).length;
            map.delete(key);
            map.set(key, value);
            size += value.length;
            for (const [old, kept] of map) {
                if (size <= limit || old === key) break;
                map.delete(old);
                size -= kept.length;
            }
        },
        has: (key) => map.has(key),
        clear() { map.clear(); size = 0; },
        get size() { return size; },
        get count() { return map.size; },
    };
}

export { sizedCache, slug, uniqueSlug, fenceOpen, fenceCloses, outline, fuzzy, findMatches, matchAround, replaceOne,
    letterOf, digitOf,
    replaceAll, lineBounds, caretPosition, lineOffset, selectionWords, textChange, wrap,
    indentLines, outdentLines, continueList, reprefixLines, diffLines, toggleTaskAt, linkRequest, completeLinks, noteKey, linkKey,
    wikiLinks, linkTable, tagMatches, tagIndex, notesByTag, unresolvedLinks, orphanNotes,
    graphSubset, taskFilter, groupTasks, matchLines, hslHex, luminance, folderHash, normalizeColor,
    folderColorFor, folderList, THEMES, isTheme, nextTheme, graphPalette, canvasPalette,
    GRAPH_PALETTES, CANVAS_PALETTES, PANEL_LIMITS, clampPanelWidth, panelWidth, createStore,
    loadPrefs, savePrefs, pushRecent, recentPaths, pins, togglePin, renamePath, saveSession,
    loadSession, readingTime, folderColors, setFolderColor, clearFolderColor, resetFolderColors,
    tableCells, tableBlockAt, replaceTableCell, tableAt, TABLE_LINE, TABLE_SEPARATOR, META_NAME_KEY,
    metaValue, metaSort, metaFilter, metaColumns, vaultFolders, KANBAN_COLUMNS, dueDate, taskLabel, validDate,
    daySlice, kanbanColumns, kanbanColumnOf, boardMove, dueMoveNote, taskForDrop, localDate, addDays };
