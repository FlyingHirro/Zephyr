// Zephyr Markdown — zero dependencies. Parses Markdown, wiki-links, callouts,
// a lightweight LaTeX subset and a lightweight Mermaid flowchart subset.
import * as Q from './qol.js';

const esc = (t) => t
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// ---------- URL safety ----------
// Notes can come from anywhere (a shared vault, a download), so a link or
// image may only point at the web, at mail, or at a relative path inside
// the vault. javascript:, data:, file: and every other scheme are dropped.
// Input arrives already HTML-escaped; it is decoded only for the check.
const LINK_SCHEMES = ['http', 'https', 'mailto'];
const IMAGE_SCHEMES = ['http', 'https'];
function safeUrl(escaped, schemes, allowDataImage, stash = []) {
    const raw = escaped
        .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    // B114: held escapes (the backslash rule) are still placeholders here, and
    // the probe strips control characters — a held `\:` would vanish and let
    // `javascript\:` through as a live link. Resolve the placeholders so the
    // scheme check sees the address as it will land on the page.
    // Browsers ignore control characters and whitespace inside a scheme
    // ("java\tscript:"), so strip them before looking at it.
    const probe = raw.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)] ?? '')
        .replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
    if (!probe) return null;
    const scheme = /^([a-z][a-z0-9+.-]*):/.exec(probe);
    if (!scheme) return escaped;
    if (schemes.includes(scheme[1])) return escaped;
    if (allowDataImage && /^data:image\/(png|jpe?g|gif|webp);/.test(probe)) return escaped;
    return null;
}

// ---------- Tags ----------
// Same rules as the backend index (lib.rs normalize_tag / inline_tags):
// letters, digits, _ - /, not all digits, compared lowercased.
function normalizeTag(raw) {
    const tag = String(raw).trim().replace(/^["']+|["']+$/g, '').replace(/^#+/, '').replace(/^\/+|\/+$/g, '');
    if (!tag || !/^[\p{L}\p{N}_\/-]+$/u.test(tag) || /^[\d\/]+$/.test(tag)) return null;
    return tag.toLowerCase();
}
const tagChip = (tag, label) => `<span class="tag" data-tag="${esc(tag)}">#${esc(label || tag)}</span>`;

// Heading anchors. Q.slug (qol.js) is the same rule the outline panel uses, so
// [[Note#Some Heading]] lands on the block whose id this produced. Repeated
// headings get slug-2, slug-3 … through the `used` map parseMarkdown carries.
const slug = (text) => Q.slug(text);
function anchorId(text, used) {
    if (!used) return slug(text);
    const base = slug(text);
    const seen = used.get(base) || 0;
    used.set(base, seen + 1);
    return seen === 0 ? base : base + '-' + (seen + 1);
}

// Leading YAML frontmatter: `---` on the first line, closed by `---` or
// `...`. Returns the line after it and the block's text.
function frontmatter(lines) {
    const first = (lines[0] || '').replace(/^\ufeff/, '').replace(/\r$/, '');
    if (first !== '---') return null;
    const end = lines.findIndex((l, idx) => idx > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (end < 0) return null;
    return { next: end + 1, text: lines.slice(1, end).join('\n') };
}

// ---------- frontmatter as YAML ----------
//
// The table reads frontmatter with a real YAML parser (crates/vault/src/
// frontmatter.rs); the chips read it with this subset of YAML, which covers
// what notes write: plain, quoted and block (| >) values, comments, lists in
// block or flow form, and nested maps. A block that is not YAML, or that uses
// what the subset leaves out (anchors, flow maps, ...), is folded by line,
// the old rule, as the backend folds a block its parser rejects.
// tests/fixtures/frontmatter.json holds both to an independent YAML parser.
// A value is { text } | { list: [value] } | { map: [[key, value]] }.

const FM_NULL = new Set(['~', 'null', 'Null', 'NULL']);

function fmIndent(line) {
    const m = /^( *)(\t?)/.exec(line);
    return m[2] ? -1 : m[1].length;           // a tab in indentation is not YAML
}

function fmBlank(line) {
    return /^\s*(#.*)?$/.test(line);
}

// A `key: rest` line, or null. The key is plain: no quotes, no indicators.
function fmKeyLine(text) {
    const m = /^([^\s\-?:,[\]{}#&*!|>'"%@`][^#]*?|-[^\s][^#]*?)\s*:(?:\s+(.*))?$/.exec(text);
    if (!m || /:\s/.test(m[1])) return null;
    return { key: m[1].trim(), rest: (m[2] || '').trim() };
}

// The value text after a plain scalar's comment is cut: `a b # c` -> `a b`.
function fmCutComment(text) {
    const at = text.search(/\s#/);
    return (at < 0 ? text : text.slice(0, at)).trim();
}

function fmQuoted(text) {
    if (text[0] === "'") {
        const m = /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(text);
        return m ? m[1].replace(/''/g, "'") : null;
    }
    const m = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(text);
    if (!m) return null;
    const esc = { '"': '"', '\\': '\\', '/': '/', n: '\n', t: '\t', r: '\r', '0': '\0', ' ': ' ' };
    let bad = false;
    const out = m[1].replace(/\\(.)/g, (_, c) => (c in esc ? esc[c] : (bad = true, '')));
    return bad ? null : out;
}

// One scalar inside a flow list: quoted, or plain without the flow indicators.
function fmFlowItem(text) {
    const t = text.trim();
    if (t[0] === '"' || t[0] === "'") return fmQuoted(t);
    if (!t || /[[\]{}#&*!|>%@`]/.test(t[0]) || /[[\]{}]|:\s|\s#/.test(t)) return null;
    return FM_NULL.has(t) ? '' : t;
}

// Split a flow list's inside on top-level commas (quotes respected).
function fmFlowItems(inside) {
    const items = [];
    let cur = '', quote = '';
    for (let k = 0; k < inside.length; k++) {
        const c = inside[k];
        if (quote) {
            cur += c;
            if (c === '\\' && quote === '"') cur += inside[++k] || '';
            else if (c === quote) quote = '';
        } else if (c === '"' || c === "'") { quote = c; cur += c; }
        else if (c === ',') { items.push(cur); cur = ''; }
        else cur += c;
    }
    if (quote) return null;
    if (cur.trim()) items.push(cur);
    else if (items.length && !cur.trim()) { /* a trailing comma */ }
    const out = [];
    for (const item of items) {
        const v = fmFlowItem(item);
        if (v === null) return null;
        out.push({ text: v });
    }
    return out;
}

// The value of a key (or list item) whose own line says `rest`, at line i,
// inside a parent indented `n`. Returns [value, next line] or null.
function fmValue(lines, i, n, rest) {
    if (rest === '' || rest[0] === '#') return fmNested(lines, i, n);
    if (rest[0] === '|' || rest[0] === '>') {
        const head = /^([|>])([+-]?)\s*(#.*)?$/.exec(rest);
        if (!head) return null;
        const body = [];
        let j = i, inner = -1;
        while (j < lines.length) {
            const line = lines[j];
            if (!line.trim()) { body.push(''); j++; continue; }
            const ind = fmIndent(line);
            if (ind < 0) return null;
            if (ind <= n) break;
            if (inner < 0) inner = ind;
            if (ind < inner) return null;
            if (ind > inner && head[1] === '>') return null;   // more-indented folded lines: not covered
            body.push(line.slice(inner));
            j++;
        }
        while (body.length && body[body.length - 1] === '') body.pop();
        let text;
        if (head[1] === '|') text = body.join('\n');
        else {
            text = '';
            let blanks = 0;
            for (const line of body) {
                if (line === '') { blanks++; continue; }
                text += text ? (blanks ? '\n'.repeat(blanks) : ' ') + line : line;
                blanks = 0;
            }
        }
        return [{ text }, j];
    }
    if (rest[0] === '[') {
        let flow = rest, j = i;
        while (!/\]\s*(#.*)?$/.test(flow)) {
            if (j >= lines.length || !lines[j].trim() || fmIndent(lines[j]) <= n) return null;
            flow += ' ' + lines[j].trim();
            j++;
        }
        const m = /^\[(.*)\]\s*(#.*)?$/.exec(flow);
        const items = m && fmFlowItems(m[1]);
        return items ? [{ list: items }, j] : null;
    }
    if (rest[0] === '"' || rest[0] === "'") {
        const text = fmQuoted(rest);
        return text === null ? null : [{ text }, i];
    }
    if (/^[{&*!%@`]/.test(rest) || /^[-?:](\s|$)/.test(rest)) return null;
    let text = fmCutComment(rest);
    if (/:\s|:$/.test(text)) return null;                  // `a: b: c` is not YAML
    let j = i;
    const cut = text !== rest;
    // A plain value continues on more-indented lines, folded with spaces.
    while (!cut && j < lines.length && lines[j].trim() && fmIndent(lines[j]) > n) {
        const more = lines[j].trim();
        if (more[0] === '#' || /:\s|:$|\s#/.test(more)) return null;
        text += ' ' + more;
        j++;
    }
    return [{ text: FM_NULL.has(text) ? '' : text }, j];
}

// What follows a key with nothing after it: a block list, a nested map, or
// nothing (an empty value).
function fmNested(lines, i, n) {
    let j = i;
    while (j < lines.length && fmBlank(lines[j])) j++;
    if (j >= lines.length) return [{ text: '' }, j];
    const ind = fmIndent(lines[j]);
    if (ind < 0) return null;
    const text = lines[j].slice(ind);
    if (ind >= n && /^-(\s|$)/.test(text)) return fmList(lines, j, ind, n);
    if (ind > n) return fmMap(lines, j, ind);
    return [{ text: '' }, i];
}

function fmList(lines, i, m, n) {
    const items = [];
    let j = i;
    while (j < lines.length) {
        if (fmBlank(lines[j])) { j++; continue; }
        const ind = fmIndent(lines[j]);
        if (ind < 0) return null;
        const text = lines[j].slice(ind);
        if (ind < m || (ind === m && !/^-(\s|$)/.test(text))) break;
        if (ind > m) return null;
        const rest = text.replace(/^-\s*/, '');
        // A map or a list inside a list item: not covered.
        if (/^-(\s|$)/.test(rest) || fmKeyLine(rest)) return null;
        const got = fmValue(lines, j + 1, m, rest);
        if (!got) return null;
        items.push(got[0]);
        j = got[1];
    }
    // A list at the key's own indent ends where the next key starts.
    if (m === n && j < lines.length && !fmBlank(lines[j]) && fmIndent(lines[j]) > n) return null;
    return [{ list: items }, j];
}

function fmMap(lines, i, m) {
    const pairs = [];
    let j = i;
    while (j < lines.length) {
        if (fmBlank(lines[j])) { j++; continue; }
        const ind = fmIndent(lines[j]);
        if (ind < 0) return null;
        if (ind < m) break;
        if (ind > m) return null;
        const kv = fmKeyLine(lines[j].slice(ind));
        if (!kv) return null;
        const got = fmValue(lines, j + 1, m, kv.rest);
        if (!got) return null;
        pairs.push([kv.key, got[0]]);
        j = got[1];
    }
    return [{ map: pairs }, j];
}

function fmYaml(lines) {
    // Tabs: YAML parsers disagree about them inside values; leave it to the fold.
    if (lines.some(l => l.includes('\t'))) return null;
    const entries = [];
    let j = 0;
    while (j < lines.length) {
        if (fmBlank(lines[j])) { j++; continue; }
        if (fmIndent(lines[j]) !== 0) return null;
        const kv = fmKeyLine(lines[j]);
        if (!kv) return null;
        const got = fmValue(lines, j + 1, 0, kv.rest);
        if (!got) return null;
        entries.push([kv.key, got[0]]);
        j = got[1];
    }
    return entries;
}

// The old rule, for a block that is not YAML: `key: value` lines, with
// `- item` and indented lines folded into the key above them.
function fmFold(lines) {
    const entries = [];
    for (const line of lines) {
        if (!line.trim()) continue;
        const item = line.trimStart();
        const last = entries[entries.length - 1];
        if (last && (item.startsWith('-') || /^\s/.test(line))) {
            const value = item.replace(/^-+/, '').trim();
            if (value) last.items.push(value);
            continue;
        }
        const idx = line.indexOf(':');
        if (idx < 0 || !line.slice(0, idx).trim()) continue;
        entries.push({ key: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim(), items: [] });
    }
    return entries.map(e => [e.key, e.items.length
        ? { list: [{ text: e.value }, ...e.items.map(text => ({ text }))] }
        : { text: e.value }]);
}

const isTagsKey = (key) => /^(tags|tag)$/i.test(key.trim());

function readFrontmatter(text) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const entries = fmYaml(lines);
    if (!entries) return { yaml: false, entries: fmFold(lines) };
    // `tags: #a #b` is a YAML comment, but it is what the writer meant.
    for (const entry of entries) {
        if (!isTagsKey(entry[0]) || entry[1].text !== '') continue;
        const line = lines.find(l => /^[^\s]/.test(l) && l.slice(0, l.indexOf(':')).trim() === entry[0]);
        const written = line && line.slice(line.indexOf(':') + 1).trim();
        if (written && written[0] === '#') entry[1] = { text: written };
    }
    return { yaml: true, entries };
}

function fmDisplay(value) {
    if ('text' in value) return value.text.replace(/\s+$/, '');
    if ('list' in value) return value.list.map(fmDisplay).filter(Boolean).join(', ');
    return value.map.map(([k, v]) => (fmDisplay(v) ? `${k}: ${fmDisplay(v)}` : k)).join(', ');
}

/** Every key but tags:/tag:, as [key, shown value]. */
function frontmatterFields(fm) {
    return fm.entries.filter(([key]) => !isTagsKey(key)).map(([key, value]) => [key, fmDisplay(value)]);
}

/** The tags tags:/tag: name: a string split on commas and spaces, list items
 *  whole (folded: the line's own value is the string). */
function frontmatterTags(fm) {
    const split = (text, unwrap) => {
        const t = unwrap ? text.replace(/^\[(.*)\]$/, '$1') : text;
        return t.split(/[,\s]+/).map(normalizeTag).filter(Boolean);
    };
    const out = [];
    for (const [key, value] of fm.entries) {
        if (!isTagsKey(key)) continue;
        if ('text' in value) out.push(...split(value.text, !fm.yaml));
        else if ('list' in value) {
            value.list.forEach((item, k) => {
                if (!('text' in item)) return;
                if (!fm.yaml && k === 0) out.push(...split(item.text, true));
                else { const tag = normalizeTag(item.text); if (tag) out.push(tag); }
            });
        }
    }
    return out;
}

// ---------- LaTeX subset ----------

const SYMBOLS = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ',
    eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ',
    nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ',
    upsilon: 'υ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓',
    leq: '≤', geq: '≥', neq: '≠', le: '≤', ge: '≥', ne: '≠', ll: '≪', gg: '≫',
    approx: '≈', equiv: '≡', propto: '∝',
    infty: '∞', sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇',
    forall: '∀', exists: '∃', emptyset: '∅', in: '∈', notin: '∉',
    subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩',
    to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐',
    leftrightarrow: '↔', mapsto: '↦', perp: '⊥', parallel: '∥',
    angle: '∠', star: '⋆', circ: '∘', langle: '⟨', rangle: '⟩',
    ldots: '…', cdots: '⋯', dots: '…',
    mathbb: 'b', mathrm: 'r', text: 't', operatorname: 'o'
};

function braceArg(src, i) {
    // src[i] must be '{'; returns [content, indexAfterBrace]
    let depth = 0, out = '';
    for (let j = i; j < src.length; j++) {
        const c = src[j];
        if (c === '{') { depth++; if (depth === 1) continue; }
        if (c === '}') { depth--; if (depth === 0) return [out, j + 1]; }
        out += c;
    }
    return [out, src.length];
}

// B113: nested fractions re-parse the same text at every level — 122 bytes
// took 1.5 s and 134 bytes 5.7 s. Cap the nesting and the length; beyond
// either, the source is shown instead of parsed.
const LATEX_MAX_DEPTH = 16;
const LATEX_MAX_LEN = 2000;
function latex(tex, depth = 0) {
    if (depth > LATEX_MAX_DEPTH || tex.length > LATEX_MAX_LEN) return esc(tex);
    let out = '';
    let i = 0;
    while (i < tex.length) {
        const c = tex[i];
        if (c === '\\') {
            let j = i + 1;
            if (tex[j] === ' ' || tex[j] === ',' || tex[j] === ';') { out += ' '; i = j + 1; continue; }
            let name = '';
            while (j < tex.length && /[A-Za-z]/.test(tex[j])) { name += tex[j++]; }
            if (!name) { out += esc(tex[j] || ''); i = j + 1; continue; }
            if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
                let num = '', den = '';
                if (tex[i + name.length + 1] === '{') {
                    const a = braceArg(tex, i + name.length + 1); num = a[0];
                    if (tex[a[1]] === '{') { const b = braceArg(tex, a[1]); den = b[0]; j = b[1]; }
                }
                out += `<span class="frac"><span class="num">${latex(num, depth + 1)}</span><span class="den">${latex(den, depth + 1)}</span></span>`;
                i = j;
                continue;
            }
            if (name === 'sqrt') {
                let body = '';
                const p = i + name.length + 1;
                if (tex[p] === '{') { const a = braceArg(tex, p); body = a[0]; j = a[1]; }
                else { while (j < tex.length && /[^\s^_{}]/.test(tex[j])) body += tex[j++]; }
                out += `<span class="sqrt">${latex(body, depth + 1)}</span>`;
                i = j;
                continue;
            }
            if (name === 'left' || name === 'right') {
                if (tex[j] === '.') { j++; }
                else if (tex[j] === '(' || tex[j] === ')' || tex[j] === '[' || tex[j] === ']') { out += esc(tex[j]); j++; }
                else if (tex[j] === '{') { const a = braceArg(tex, j); out += latex(a[0], depth + 1); j = a[1]; }
                i = j;
                continue;
            }
            if (name === 'text' || name === 'mathrm' || name === 'operatorname' || name === 'mathbb') {
                let body = '';
                const p = i + name.length + 1;
                if (tex[p] === '{') { const a = braceArg(tex, p); body = a[0]; j = a[1]; }
                else { while (j < tex.length && /[A-Za-z0-9]/.test(tex[j])) body += tex[j++]; }
                out += `<span style="font-style:normal">${esc(body)}</span>`;
                i = j;
                continue;
            }
            if (name === 'overline') {
                const a = tex[i + name.length + 1] === '{' ? braceArg(tex, i + name.length + 1) : ['', tex.length];
                out += `<span style="border-top:1px solid var(--muted);padding-top:2px">${latex(a[0], depth + 1)}</span>`;
                i = a[1];
                continue;
            }
            if (name === 'boxed') {
                const a = tex[i + name.length + 1] === '{' ? braceArg(tex, i + name.length + 1) : ['', tex.length];
                out += `<span style="border:1px solid var(--line);border-radius:4px;padding:2px 6px">${latex(a[0], depth + 1)}</span>`;
                i = a[1];
                continue;
            }
            const sym = SYMBOLS[name];
            if (sym) { out += sym; i = j; continue; }
            out += esc(name);
            i = j;
            continue;
        }
        if (c === '^') {
            let j = i + 1, body = '';
            if (tex[j] === '{') { const a = braceArg(tex, j); body = a[0]; j = a[1]; }
            else { while (j < tex.length && /[^\s_{}]/.test(tex[j])) body += tex[j++]; }
            out += `<sup>${latex(body, depth + 1)}</sup>`;
            i = j;
            continue;
        }
        if (c === '_') {
            let j = i + 1, body = '';
            if (tex[j] === '{') { const a = braceArg(tex, j); body = a[0]; j = a[1]; }
            else { while (j < tex.length && /[^\s^{}]/.test(tex[j])) body += tex[j++]; }
            out += `<sub>${latex(body, depth + 1)}</sub>`;
            i = j;
            continue;
        }
        if (c === '{') { const a = braceArg(tex, i); out += latex(a[0], depth + 1); i = a[1]; continue; }
        if (c === '\\' + '') { i++; continue; }
        out += esc(c);
        i++;
    }
    return out;
}

// ---------- Syntax highlight (generic, cheap) ----------

const KEYWORDS = new Set([
    'fn', 'let', 'mut', 'const', 'pub', 'use', 'struct', 'enum', 'impl', 'match', 'if', 'else',
    'for', 'while', 'loop', 'return', 'async', 'await', 'type', 'class', 'def', 'import', 'from',
    'export', 'function', 'var', 'new', 'this', 'try', 'catch', 'throw', 'switch', 'case', 'break',
    'continue', 'true', 'false', 'null', 'undefined', 'None', 'Some', 'Ok', 'Err', 'self', 'where',
    'static', 'unsafe', 'package', 'extends', 'interface', 'void', 'int', 'float', 'bool', 'string'
]);

function highlight(code) {
    let out = '';
    let i = 0;
    while (i < code.length) {
        const c = code[i];
        if (c === '"' || c === "'" || c === '`') {
            let j = i + 1;
            while (j < code.length && code[j] !== c) { if (code[j] === '\\' && j + 1 < code.length) j += 2; else j++; }
            out += `<span class="tok-str">${esc(code.slice(i, Math.min(j + 1, code.length)))}</span>`;
            i = j + 1;
            continue;
        }
        if (c === '/' && code[i + 1] === '/') {
            let j = i; while (j < code.length && code[j] !== '\n') j++;
            out += `<span class="tok-com">${esc(code.slice(i, j))}</span>`;
            i = j;
            continue;
        }
        if (c === '#' && (code[i + 1] === ' ' || /[A-Za-z]/.test(code[i + 1] || ''))) {
            let j = i; while (j < code.length && code[j] !== '\n') j++;
            out += `<span class="tok-com">${esc(code.slice(i, j))}</span>`;
            i = j;
            continue;
        }
        if (c === '-' && code[i + 1] === '-') {
            let j = i; while (j < code.length && code[j] !== '\n') j++;
            out += `<span class="tok-com">${esc(code.slice(i, j))}</span>`;
            i = j;
            continue;
        }
        if (/[0-9]/.test(c)) {
            let j = i; while (j < code.length && /[0-9._xXa-fA-F]/.test(code[j])) j++;
            out += `<span class="tok-num">${esc(code.slice(i, j))}</span>`;
            i = j;
            continue;
        }
        if (/[A-Za-z_]/.test(c)) {
            let j = i; while (j < code.length && /[A-Za-z0-9_]/.test(code[j])) j++;
            const word = code.slice(i, j);
            out += KEYWORDS.has(word) ? `<span class="tok-key">${esc(word)}</span>` : esc(word);
            i = j;
            continue;
        }
        out += esc(c);
        i++;
    }
    return out;
}

// ---------- Mermaid flowchart subset ----------

// B52: a diagram the subset cannot draw shows its source under a note, rather
// than vanishing from the preview.
const mermaidUnsupported = (src) => '<div class="mermaid mermaid-unsupported">'
    + '<div class="mermaid-note">This diagram type is not supported in the preview; its source is shown instead.</div>'
    + `<pre><code>${esc(src)}</code></pre></div>`;

function mermaid(src) {
    const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
    if (!lines.length) return '';
    const head = lines[0].match(/^(graph|flowchart)\s+(TD|TB|LR|RL|BT)/i);
    if (!head) return mermaidUnsupported(src);
    const dir = head[2].toUpperCase();
    const nodes = new Map();
    const edges = [];

    const shapeOf = (raw) => {
        if (raw.startsWith('[[')) return { shape: 'square', label: raw.slice(2, -2) };
        if (raw.startsWith('([')) return { shape: 'round', label: raw.slice(2, -2) };
        if (raw.startsWith('((')) return { shape: 'circle', label: raw.slice(2, -2) };
        if (raw.startsWith('(')) return { shape: 'round', label: raw.slice(1, -1) };
        if (raw.startsWith('{')) return { shape: 'diamond', label: raw.slice(1, -1) };
        if (raw.startsWith('[')) return { shape: 'rect', label: raw.slice(1, -1) };
        return { shape: 'rect', label: raw };
    };

    const absorb = (token) => {
        const m = token.match(/^([A-Za-z0-9_]+)\s*(\[\[.*?\]\]|\(.*?\)|\{.*?\}|\[.*?\])?$/);
        if (!m) return null;
        const id = m[1];
        const shape = m[2] ? shapeOf(m[2]) : { shape: 'rect', label: id };
        if (!nodes.has(id)) nodes.set(id, shape);
        else if (m[2]) nodes.set(id, shape);
        return id;
    };

    let unreadable = false;
    for (const line of lines.slice(1)) {
        const m = line.match(/^([A-Za-z0-9_]+(?:\s*(?:\[\[.*?\]\]|\(.*?\)|\{.*?\}|\[.*?\]))?)\s*(-->|-.->|==>|<-->)\s*(?:\|([^|]*)\|)?\s*([A-Za-z0-9_]+(?:\s*(?:\[\[.*?\]\]|\(.*?\)|\{.*?\}|\[.*?\]))?)$/);
        if (!m) { unreadable = true; continue; }
        const from = absorb(m[1]);
        const to = absorb(m[4]);
        if (!from || !to) continue;
        const arrow = m[2];
        edges.push({
            from,
            to,
            label: (m[3] || '').trim(),
            style: arrow === '-.->' ? 'dashed' : arrow === '==>' ? 'thick' : 'solid'
        });
    }

    if (unreadable || !nodes.size) return mermaidUnsupported(src);

    // Layer assignment: longest path from roots, with a cap for cycles.
    const adj = new Map();
    for (const [id] of nodes) adj.set(id, []);
    for (const e of edges) adj.get(e.from).push(e.to);
    const layer = new Map();
    let changed = true, guard = 0;
    for (const [id] of nodes) if (!edges.some(e => e.to === id)) layer.set(id, 0);
    while (changed && guard++ < 40) {
        changed = false;
        for (const e of edges) {
            const l = layer.get(e.from);
            if (l === undefined) continue;
            const want = l + 1;
            if (layer.get(e.to) === undefined || layer.get(e.to) < want) { layer.set(e.to, want); changed = true; }
        }
    }
    for (const [id] of nodes) if (layer.get(id) === undefined) layer.set(id, 0);

    const layers = [];
    for (const [id, l] of layer) {
        if (!layers[l]) layers[l] = [];
        layers[l].push(id);
    }
    layers.forEach(g => { if (g) g.sort(); });

    const vertical = dir === 'TD' || dir === 'TB' || dir === 'BT';
    const size = (label) => Math.min(150, Math.max(44, label.length * 7.5 + 22));
    const gapRow = vertical ? 92 : 150;
    const gapCol = vertical ? 150 : 92;

    let maxSpan = 0;
    for (const g of layers) if (g) maxSpan = Math.max(maxSpan, g.length * gapCol);
    const rows = layers.length;
    const W = vertical ? maxSpan + 60 : rows * gapRow + 60;
    const H = vertical ? rows * gapRow + 40 : maxSpan + 60;

    const pos = new Map();
    for (let l = 0; l < rows; l++) {
        const g = layers[l] || [];
        const span = g.length * gapCol;
        for (let k = 0; k < g.length; k++) {
            const along = (k + 0.5) * gapCol - span / 2 + (vertical ? W / 2 : H / 2);
            const across = l * gapRow + 30;
            pos.set(g[k], vertical ? { x: along, y: across } : { x: across, y: along });
        }
    }
    if (dir === 'BT' || dir === 'RL') {
        for (const [id, p] of pos) {
            if (dir === 'BT') p.y = H - p.y;
            if (dir === 'RL') p.x = W - p.x;
        }
    }

    const parts = [];
    parts.push(`<svg viewBox="0 0 ${Math.ceil(W)} ${Math.ceil(H)}" width="${Math.ceil(W)}" height="${Math.ceil(H)}" role="img">`);
    parts.push('<defs><marker id="zarrows" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 2L9 5L0 8z" fill="var(--muted)"/></marker></defs>');

    for (const e of edges) {
        const a = pos.get(e.from), b = pos.get(e.to);
        if (!a || !b) continue;
        const dash = e.style === 'dashed' ? ' stroke-dasharray="4 4"' : '';
        const w = e.style === 'thick' ? 2.2 : 1.2;
        parts.push(`<path class="edge" d="M${a.x} ${a.y} L${b.x} ${b.y}" stroke-width="${w}"${dash} marker-end="url(#zarrows)"/>`);
        if (e.label) {
            parts.push(`<text class="edge-label" x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 5}" text-anchor="middle">${esc(e.label)}</text>`);
        }
    }

    for (const [id, n] of nodes) {
        const p = pos.get(id);
        if (!p) continue;
        const w = size(n.label), h = n.shape === 'diamond' ? 46 : 34;
        const label = esc(n.label.length > 20 ? n.label.slice(0, 19) + '…' : n.label);
        if (n.shape === 'circle') {
            parts.push(`<g class="node"><circle cx="${p.x}" cy="${p.y}" r="${Math.min(w, 46) / 2}"/><text x="${p.x}" y="${p.y + 4}" text-anchor="middle">${label}</text></g>`);
        } else if (n.shape === 'diamond') {
            parts.push(`<g class="node"><polygon points="${p.x},${p.y - h / 2} ${p.x + w / 2},${p.y} ${p.x},${p.y + h / 2} ${p.x - w / 2},${p.y}"/><text x="${p.x}" y="${p.y + 4}" text-anchor="middle">${label}</text></g>`);
        } else {
            const rx = n.shape === 'round' ? h / 2 : 5;
            parts.push(`<g class="node"><rect x="${p.x - w / 2}" y="${p.y - h / 2}" width="${w}" height="${h}" rx="${rx}"/><text x="${p.x}" y="${p.y + 4}" text-anchor="middle">${label}</text></g>`);
        }
    }
    parts.push('</svg>');
    return `<div class="mermaid">${parts.join('')}</div>`;
}

// ---------- Inline ----------

// ```kanban and ```calendar: tasks written inside the fence, one per line,
// each maybe carrying its own 📅 date. Same five columns the hub uses, and
// calendar view drops the undated pile so the dates are what you read.
function kanban(code, lang) {
    if (!Q || !Q.kanbanColumns) return `<pre><code>${highlight(code)}</code></pre>`;
    const tasks = String(code).split('\n')
        .map((line) => {
            const lead = line.match(/^\s*(?:[-*]\s+)?(?:\[([ xX])\]\s*)?/);
            const text = line.slice(lead ? lead[0].length : 0).trim();
            return { text, done: lead ? /[xX]/.test(lead[1] || '') : false };
        })
        .filter((t) => t.text)
        .map((t) => ({ file: '', line: 0, text: t.text, done: t.done, due: Q.dueDate(t.text) }));
    if (!tasks.length) return `<pre><code>${highlight(code)}</code></pre>`;
    // The local calendar day: toISOString() is UTC, a day off near midnight.
    const today = Q.localDate ? Q.localDate() : new Date().toISOString().slice(0, 10);
    if (lang === 'calendar') return calendar(tasks, today, code);
    const cols = Q.kanbanColumns(tasks, today);
    const grid = [`<div class="embed-board" data-lang="${lang}">`];
    for (const col of Q.KANBAN_COLUMNS) {
        const items = cols[col.id];
        grid.push(`<div class="board-col tone-${col.tone}" data-col="${col.id}">`);
        grid.push(`<div class="board-head"><span>${col.label}</span>`
            + `<span class="board-count">${items.length}</span></div>`);
        if (!items.length) grid.push('<div class="empty-note">Nothing here</div>');
        for (const t of items) {
            grid.push(`<div class="board-card${t.done ? ' done' : ''}">${esc(Q.taskLabel(t.text))}`
                + (t.due ? `<span class="board-due">\u{1F4C5} ${t.due}</span>` : '')
                + '</div>');
        }
        grid.push('</div>');
    }
    grid.push('</div>');
    return grid.join('');
}

// ```calendar is a month grid, not a board: one cell per day, and the days that
// have a task due say which. Undated tasks stay out — the dates are the point.
function calendar(tasks, today, code) {
    const months = new Map();
    for (const t of tasks) {
        if (!t.due) continue;
        const key = t.due.slice(0, 7);
        if (!months.has(key)) months.set(key, new Map());
        const days = months.get(key);
        const day = Number(t.due.slice(8, 10));
        if (!days.has(day)) days.set(day, []);
        days.get(day).push(t);
    }
    if (!months.size) return `<pre><code>${highlight(code)}</code></pre>`;
    const WEEK = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
    const parts = ['<div class="embed-cal">'];
    for (const [key, days] of [...months.entries()].sort()) {
        const y = Number(key.slice(0, 4)), m = Number(key.slice(5, 7));
        const first = new Date(y, m - 1, 1);
        const lastDay = new Date(y, m, 0).getDate();
        const label = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
        const cells = [`<div class="cal-month" data-month="${key}">`,
            `<div class="cal-head">${esc(label)}</div>`, '<div class="cal-grid">'];
        for (const w of WEEK) cells.push(`<div class="cal-day cal-week">${w}</div>`);
        for (let i = 0; i < first.getDay(); i++) cells.push('<div class="cal-day cal-blank"></div>');
        for (let d = 1; d <= lastDay; d++) {
            const hits = days.get(d) || [];
            const iso = `${key}-${String(d).padStart(2, '0')}`;
            const cls = 'cal-day' + (hits.length ? ' cal-has' : '') + (iso === today ? ' cal-today' : '');
            const note = hits.slice(0, 3)
                .map((t) => `<span class="cal-task${t.done ? ' done' : ''}">${esc(Q.taskLabel(t.text))}</span>`).join('');
            const more = hits.length > 3 ? `<span class="cal-more">+${hits.length - 3}</span>` : '';
            cells.push(`<div class="${cls}"><span class="cal-num">${d}</span>${note}${more}</div>`);
        }
        cells.push('</div>', '</div>');
        parts.push(cells.join(''));
    }
    parts.push('</div>');
    return parts.join('');
}

// ---------- Reference links ----------

// `[label]: address "title"` lines, collected from the whole note (outside
// fences, inside quotes too) by the top-level parse before any block renders,
// so a link may come before its definition. `[^1]: …` is a footnote, not a
// definition. Labels match case-insensitively with whitespace collapsed; the
// first definition of a label wins.
const REF_DEF = /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*(<[^>]*>|\S+)(?:[ \t]+("[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;
const refKey = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();
let refs = new Map();
// B138: footnote definitions, and the first reference of each so the
// definition's backlink has somewhere to point. Both are per document: the
// top-level parse resets them, and a nested call must not re-collect.
let footnotes = new Map();
let fnSeen = new Map();

// `[^1]: text` defines a footnote. Single-line definitions: the reference
// links to it and the definition collects at the end of the note.
const FOOT_DEF = /^ {0,3}\[\^([^\]]+)\]:[ \t]*(.*)$/;
function collectFootnotes(lines) {
    const found = new Map();
    for (let i = 0; i < lines.length; i++) {
        const fence = Q.fenceOpen(lines[i]);
        if (fence) {
            i++;
            while (i < lines.length && !Q.fenceCloses(lines[i], fence)) i++;
            continue;
        }
        const m = FOOT_DEF.exec(lines[i]);
        if (!m) continue;
        // Keyed the way parseInline sees the label: escaped, then slugged.
        const id = slug(esc(m[1].trim()));
        if (!id || found.has(id)) continue;
        found.set(id, { id, text: m[2].trim() });
    }
    return found;
}
const isFootDef = (line) => FOOT_DEF.test(line);

function collectRefs(lines) {
    const found = new Map();
    for (let i = 0; i < lines.length; i++) {
        const fence = Q.fenceOpen(lines[i]);
        if (fence) {
            i++;
            while (i < lines.length && !Q.fenceCloses(lines[i], fence)) i++;
            continue;
        }
        const m = REF_DEF.exec(lines[i].replace(/^(?:>\s?)+/, ''));
        if (!m) continue;
        // Keyed by the escaped label: parseInline looks it up after escaping.
        const key = refKey(esc(m[1]));
        if (found.has(key)) continue;
        const url = m[2].startsWith('<') ? m[2].slice(1, -1) : m[2];
        found.set(key, { url: esc(url), title: m[3] ? esc(m[3].slice(1, -1)) : '' });
    }
    return found;
}

// A definition line this note defines: it renders as nothing.
const isRefDef = (line) => {
    const m = REF_DEF.exec(line);
    return !!m && refs.has(refKey(esc(m[1])));
};

// A line ending inside an unclosed construct: an open `[`, or an odd run of
// `**` or of single `*` (B138). Code spans are not consulted here - the
// heuristic may merge a line whose asterisk sits inside backticks, which
// changes a break into a space and nothing else.
function wrapsBreak(t) {
    if (/\[[^\]]*$/.test(t)) return true;
    const dbl = (t.match(/\*\*/g) || []).length;
    const stars = (t.match(/\*/g) || []).length;
    return dbl % 2 === 1 || (stars - 2 * dbl) % 2 === 1;
}

function parseInline(text) {
    const stash = [];
    const hold = (html) => { stash.push(html); return `\u0000${stash.length - 1}\u0000`; };

    let s = text;

    // Protect code + math before escaping/other rules.
    s = s.replace(/`([^`]+)`/g, (_, c) => hold(`<code>${esc(c)}</code>`));
    s = s.replace(/\$\$([^$]+)\$\$/g, (_, c) => hold(`<span class="math math-block">${latex(c.trim())}</span>`));
    s = s.replace(/\$([^$\s][^$]*?)\$(?!\d)/g, (_, c) => hold(`<span class="math">${latex(c)}</span>`));

    // Backslash escapes (CommonMark, 0.2.4): a backslash before ASCII
    // punctuation is that character, never syntax — `\*not emphasized*` is
    // literal. Held, so the emphasis rules below cannot see the character.
    s = s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, (_, c) => hold(esc(c)));
    // Character references: the five named ones and the numeric ones, decoded
    // to the character they name; esc() below re-escapes it, so `&amp;` shows
    // as "&" exactly once. An unknown or out-of-range reference stays text.
    const NAMED_REFS = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
    s = s.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});/g, (whole, name) => {
        if (NAMED_REFS[name]) return NAMED_REFS[name];
        const hex = name[1] === 'x' || name[1] === 'X';
        const code = parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
        return String.fromCodePoint(code);
    });

    s = esc(s);

    // B131: wiki links are read before emphasis, so a name's own __ or * can
    // never become markup inside the note it names: [[My __strong init__]]
    // used to hand the creator "My <strong>strong init</strong>", and the "/"
    // in "</strong>" even made a folder. The note is stashed like a URL, so
    // no later pass can touch it. An embed (![[photo.png]]) is not a link:
    // it stays text instead of offering to create a note named after the
    // image. s is already escaped here, so the label must not be escaped
    // again (that turned [[A & B]] into the visible text "A &amp; B").
    // [[Note]], [[Note#Heading]] and [[Note|alias]] all work; the anchor becomes
    // the heading id so the preview can scroll to it after opening the note.
    s = s.replace(/(?<!!)\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, (_, name, _x, alias) => {
        const raw = name.trim();
        const hash = raw.indexOf('#');
        const target = hash < 0 ? raw : raw.slice(0, hash);
        const id = hash < 0 ? '' : slug(raw.slice(hash + 1));
        return `<a class="wikilink" data-note="${hold(target)}"${id ? ` data-anchor="${id}"` : ''}>${alias || raw}</a>`;
    });

    // B138: a footnote reference - [^1], [^note 1] - links to the collected
    // definition; one without a definition stays text. The first reference
    // carries the id the definition's backlink points at.
    s = s.replace(/\[\^([^\]\s]+(?:\s[^\]\s]+)*)\]/g, (whole, label) => {
        const id = slug(label.trim());
        if (!footnotes.has(id)) return whole;
        const first = !fnSeen.has(id);
        fnSeen.set(id, true);
        return `<sup class="fnref"${first ? ` id="fnref-${id}"` : ''}><a href="#fn-${id}">${label}</a></sup>`;
    });
    s = s.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__(.+?)__/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+?)\*/g, '<em>$1</em>');
    s = s.replace(/(?<![\w])_([^_]+?)_(?![\w])/g, '<em>$1</em>');
    s = s.replace(/~~(.+?)~~/g, '<del>$1</del>');
    s = s.replace(/==(.+?)==/g, '<mark style="background:var(--accent-soft);color:var(--accent);border-radius:3px;padding:1px 4px">$1</mark>');
    // (address "title"): the address may hold one level of balanced
    // parentheses (javascript:alert(1), wiki/Foo_(bar)), and a title in
    // double or single quotes is a title, not part of the address.
    const target = String.raw`\(((?:[^()]|\([^()]*\))+?)(?:\s+(?:&quot;(.*?)&quot;|'([^']*)'))?\)`;
    const titled = (t1, t2) => (t1 ?? t2) ? ` title="${t1 ?? t2}"` : '';
    s = s.replace(new RegExp(String.raw`!\[([^\]]*)\]` + target, 'g'), (_, alt, url, t1, t2) => {
        const src = safeUrl(url.trim(), IMAGE_SCHEMES, true, stash);
        return src ? `<img src="${src}" alt="${alt}"${titled(t1, t2)} />` : alt;
    });
    s = s.replace(new RegExp(String.raw`\[([^\]]+)\]` + target, 'g'), (_, label, url, t1, t2) => {
        const href = safeUrl(url.trim(), LINK_SCHEMES, false, stash);
        return href ? `<a href="${href}"${titled(t1, t2)}>${label}</a>` : label;
    });
    // Reference links and images: [text][label], [text][] and, only for a
    // label the note defines, a bare [text]. An unknown label stays text.
    if (refs.size) {
        const titleOf = (d) => d.title ? ` title="${d.title}"` : '';
        s = s.replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (whole, alt, label) => {
            const d = refs.get(refKey(label || alt));
            if (!d) return whole;
            const src = safeUrl(d.url, IMAGE_SCHEMES, true, stash);
            return src ? `<img src="${src}" alt="${alt}"${titleOf(d)} />` : alt;
        });
        const link = (whole, text, label) => {
            const d = refs.get(refKey(label || text));
            if (!d) return whole;
            const href = safeUrl(d.url, LINK_SCHEMES, false, stash);
            return href ? `<a href="${href}"${titleOf(d)}>${text}</a>` : text;
        };
        s = s.replace(/\[([^\[\]]+)\]\[([^\[\]]*)\]/g, link);
        s = s.replace(/(?<![\[\]!\w])\[([^\[\]]+)\](?![[(\]:])/g, (whole, text) => link(whole, text, ''));
    }
    // (Wiki links are read right after escaping, before emphasis: B131.)
    s = s.replace(/(^|[\s(])#([\p{L}\p{N}_\/-]+)/gu, (whole, pre, raw) => {
        const tag = normalizeTag(raw);
        return tag ? `${pre}<span class="tag" data-tag="${tag}">#${raw}</span>` : whole;
    });

    // GFM autolinks (B138): a bare URL standing in the text becomes a link.
    // This runs after the explicit link, image and wiki rules, so a URL already
    // used as an href (inside quotes) or as a label is left alone; only a URL
    // in the open text is linked. Trailing sentence punctuation is not eaten.
    s = s.replace(/(^|[\s(])((?:https?|ftp):\/\/[^\s<>"']+)/g, (whole, pre, url) => {
        const cut = url.search(/[?.!,;:]+$/);
        const target = cut < 0 ? url : url.slice(0, cut);
        const tail = cut < 0 ? '' : url.slice(cut);
        return `${pre}<a href="${target}">${target}</a>${tail}`;
    });

    s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)]);
    return s;
}

// ---------- Block level ----------

// ---------- Lists ----------

// `- text`, `* text`, `+ text`, `1. text`, `1) text`: the item's indent, its
// marker, whether it is ordered, where its text starts, and the text.
function listItem(line) {
    const m = /^([ \t]*)([-*+]|\d{1,9}[.)])( +|$)(.*)$/.exec(line);
    if (!m) return null;
    // `---`, `***`, `* * *` and `- - -` are rules, not items.
    if (/^(?:-{3,}|_{3,}|\*{3,})$/.test(line.trim().replace(/[ \t]/g, ''))) return null;
    const indent = expandTabs(m[1]).length;
    const gap = m[3].length > 4 ? 1 : Math.max(m[3].length, 1);
    return {
        indent,
        ordered: !/[-*+]/.test(m[2]),
        start: parseInt(m[2], 10),
        content: indent + m[2].length + gap,
        text: m[4],
    };
}

// A line that starts a block of its own, so it never continues an item's text.
function startsBlock(line) {
    return !!(listItem(line) || Q.fenceOpen(line) || /^ {0,3}(#{1,6}\s|>|\|)/.test(line) || line.trim() === '$$');
}

// A leading tab is a tab stop of four columns, not one character (B137): a list
// indented with tabs nests exactly like the same list indented with spaces.
const expandTabs = (line) => line.replace(/^[ \t]+/, (ws) => {
    let col = 0, out = '';
    for (const ch of ws) {
        if (ch === '\t') { const next = (Math.floor(col / 4) + 1) * 4; out += ' '.repeat(next - col); col = next; }
        else { out += ' '; col++; }
    }
    return out;
});
const indentOf = (line) => { const e = expandTabs(line); return e.length - e.trimStart().length; };

// One list starting at line i, and every item of it: an item's text is its
// first line plus the lines that wrap it; lines indented to the item's text
// belong to the item and are Markdown of their own (a nested list, a
// paragraph, code). A task reports the line the file has it on.
function parseList(lines, i, used, offset) {
    const first = listItem(lines[i]);
    const tag = first.ordered ? 'ol' : 'ul';
    const start = first.ordered && first.start !== 1 ? ` start="${first.start}"` : '';
    let html = `<${tag}${start}>`;
    // An item indented past the last item's text is inside it (its body); one
    // short of that is the next item of this list, however it drifts.
    let last = first;
    while (i < lines.length) {
        const item = listItem(lines[i]);
        // Another list (other kind, or shallower than this one) ends this one.
        if (!item || item.ordered !== first.ordered || item.indent < first.indent || item.indent >= last.content) break;
        last = item;
        const at = i;
        const text = [item.text];
        i++;
        // Lines that wrap the item's text.
        while (i < lines.length && lines[i].trim() !== '' && indentOf(lines[i]) < item.content && !startsBlock(lines[i])) {
            text.push(lines[i].trim());
            i++;
        }
        // The item's own blocks: indented to its text, blank lines between them.
        const body = [];
        const bodyAt = i;
        while (i < lines.length) {
            const l = lines[i];
            if (l.trim() === '') {
                let k = i;
                while (k < lines.length && lines[k].trim() === '') k++;
                if (k < lines.length && indentOf(lines[k]) >= item.content) {
                    for (; i < k; i++) body.push('');
                    continue;
                }
                break;
            }
            if (indentOf(l) < item.content) break;
            body.push(expandTabs(l).slice(item.content));
            i++;
        }
        // B126: the box is exactly [ ], [x] or [X], and a space or the end
        // of the line must follow - "[x](url)" is a link whose text is x,
        // not a done task. This keeps the preview in step with what the
        // index reports (tests/fixtures/text-rules.json "task_extract").
        const task = /^\[( |x|X)\](\s+(.*))?$/.exec(text[0]);
        if (task) text[0] = task[2] || '';
        const inner = text.map(parseInline).join('<br />')
            + (body.length ? parseMarkdown(body.join('\n'), used, offset + bodyAt, true) : '');
        if (task) {
            const done = task[1].toLowerCase() === 'x';
            // data-line lets the preview tick this box by calling the same
            // apply_task_edit the task panel uses, at the real file line.
            html += `<li class="${done ? 'done' : ''}" data-line="${offset + at + 1}"><span class="task-box ${done ? 'done' : ''}">${done ? '✓' : ''}</span>${inner}</li>`;
        } else {
            html += `<li>${inner}</li>`;
        }
        // Blank lines between two items of this list.
        let k = i;
        while (k < lines.length && lines[k].trim() === '') k++;
        const next = k < lines.length && listItem(lines[k]);
        if (k > i && next && next.ordered === first.ordered && next.indent >= first.indent && next.indent < last.content) i = k;
    }
    return [html + `</${tag}>`, i];
}

// A table row's cells. A `|` inside a code span or written `\|` is part of the
// cell, not a border; `\|` shows as `|`.
function tableCells(row, literalTicks) {
    const cells = [];
    let cur = '', tick = 0;
    const t = row.trim();
    for (let k = 0; k < t.length; k++) {
        const c = t[k];
        if (c === '\\' && t[k + 1] === '|') { cur += '|'; k++; continue; }
        if (c === '`' && !literalTicks) {
            let run = 1;
            while (t[k + run] === '`') run++;
            if (!tick) tick = run; else if (tick === run) tick = 0;
            cur += t.slice(k, k + run);
            k += run - 1;
            continue;
        }
        if (c === '|' && !tick) { cells.push(cur); cur = ''; continue; }
        cur += c;
    }
    // A backtick that never closes is just a backtick.
    if (tick) return tableCells(row, true);
    cells.push(cur);
    // Leading and trailing borders.
    if (t.startsWith('|')) cells.shift();
    if (t.endsWith('|') && !t.endsWith('\\|')) cells.pop();
    return cells.map((c) => c.trim());
}

const CALLOUT_TYPES = { note: '', info: '', tip: 'tip', warning: 'warning', danger: 'danger', bug: 'danger', quote: '' };

// `used` dedupes heading ids across nested blocks (callouts, blockquotes);
// `offset` is how many lines were already consumed, so a task inside a
// callout still reports the line the file actually has; `nested` marks the
// inside of a list item, quote or callout, which has no frontmatter.
function parseMarkdown(md, used, offset, nested) {
    used = used || new Map();
    offset = offset || 0;
    const lines = md.split('\n');
    let html = '';
    let i = 0;
    if (!nested) {
        refs = collectRefs(lines);
        footnotes = collectFootnotes(lines);
        fnSeen = new Map();
    }

    // Frontmatter as chips; tags become clickable tag chips.
    const block = nested ? null : frontmatter(lines);
    if (block) {
        const fm = readFrontmatter(block.text);
        const chips = fm.entries.map(([key, value]) => {
            if (isTagsKey(key)) {
                const tags = frontmatterTags({ yaml: fm.yaml, entries: [[key, value]] });
                return tags.length ? `<span class="fm-tags"><b>${esc(key)}</b> ${tags.map(t => tagChip(t)).join(' ')}</span>` : '';
            }
            return `<span><b>${esc(key)}</b> ${esc(fmDisplay(value))}</span>`;
        }).filter(Boolean);
        if (chips.length) html += `<div class="frontmatter">${chips.join('')}</div>`;
        i = block.next;
    }

    let inTable = false, tableRows = [], tableAlign = [];

    const closeTable = () => {
        if (!inTable) return;
        html += '<table>';
        tableRows.forEach((row, r) => {
            const tag = r === 0 ? 'th' : 'td';
            html += `<tr>${tableCells(row).map((c, k) => {
                const align = tableAlign[k] ? ` style="text-align:${tableAlign[k]}"` : '';
                return `<${tag}${align}>${parseInline(c)}</${tag}>`;
            }).join('')}</tr>`;
        });
        html += '</table>';
        inTable = false;
        tableRows = [];
        tableAlign = [];
    };

    while (i < lines.length) {
        const line = lines[i];

        // Indented code: four spaces (or a tab) at the start of a block. It
        // cannot interrupt a paragraph (the paragraph below takes such lines),
        // and blank lines inside it belong to it.
        if (/^( {4}|\t)/.test(line) && line.trim() !== '') {
            closeTable();
            const body = [];
            while (i < lines.length && (/^( {4}|\t)/.test(lines[i]) || lines[i].trim() === '')) {
                body.push(lines[i].replace(/^( {1,4}|\t)/, ''));
                i++;
            }
            while (body.length && body[body.length - 1].trim() === '') body.pop();
            html += `<pre><code>${esc(body.join('\n'))}</code></pre>`;
            continue;
        }

        // Fenced code / mermaid. The fence rule the index and the outline use
        // (qol.js fenceOpen): backticks or tildes, closed by a run at least as
        // long, so a ```` fence can show a ``` block inside it.
        const fence = Q.fenceOpen(line);
        if (fence) {
            closeTable();
            // B110: the language reaches a class attribute, so only letters,
            // digits and hyphens are allowed — a crafted fence cannot break out
            // of the attribute and inject markup (B110 sent the window elsewhere
            // with no click). Anything else gets no class.
            // B129: the language sits after the fence, which may sit after a
            // list marker ("- ```python"), so strip the marker before slicing.
            const rawLang = line.trim().replace(/^([-*+]|\d{1,9}[.)])[ ]+/, '').slice(fence.length).trim().toLowerCase();
            const lang = /^[a-z0-9-]+$/.test(rawLang) ? rawLang : '';
            const body = [];
            i++;
            while (i < lines.length && !Q.fenceCloses(lines[i], fence)) { body.push(lines[i]); i++; }
            i++;
            const code = body.join('\n');
            if (lang === 'mermaid') html += mermaid(code);
            else if (lang === 'kanban' || lang === 'calendar') html += kanban(code, lang);
            else html += `<pre><code${lang ? ` class="lang-${lang}"` : ''}>${highlight(code)}</code></pre>`;
            continue;
        }

        // Display math: $$ on its own lines, with the TeX spanning many lines.
        if (line.trim() === '$$') {
            closeTable();
            const body = [];
            i++;
            while (i < lines.length && lines[i].trim() !== '$$') { body.push(lines[i]); i++; }
            if (i < lines.length) i++;
            html += `<div class="math math-block">${latex(body.join('\n').trim())}</div>`;
            continue;
        }

        // Callouts
        const callout = line.match(/^>\s*\[!(\w+)\]\s*(.*)$/);
        if (callout) {
            closeTable();
            const type = CALLOUT_TYPES[callout[1].toLowerCase()] ?? '';
            const title = callout[2].trim() || callout[1].toUpperCase();
            const body = [];
            const bodyStart = i + 1;
            i++;
            while (i < lines.length && /^>\s?/.test(lines[i]) && !/^>\s*\[!\w+\]/.test(lines[i])) {
                body.push(lines[i].replace(/^>\s?/, ''));
                i++;
            }
            html += `<div class="callout ${type}"><div class="callout-title">${esc(title)}</div>${parseMarkdown(body.join('\n'), used, offset + bodyStart, true)}</div>`;
            continue;
        }

        // Blockquote
        if (/^>\s?/.test(line)) {
            closeTable();
            const body = [];
            const bodyStart = i;
            while (i < lines.length && /^>\s?/.test(lines[i]) && !/^>\s*\[!\w+\]/.test(lines[i])) {
                body.push(lines[i].replace(/^>\s?/, ''));
                i++;
            }
            html += `<blockquote>${parseMarkdown(body.join('\n'), used, offset + bodyStart, true)}</blockquote>`;
            continue;
        }

        // Tables: the header row and its delimiter row, with or without the
        // outer pipes (B138: a table written without them showed as plain
        // text). A pipe-less header only starts a table when the delimiter
        // row follows; inside a table, any line with a pipe is a row - and a
        // dash-only row past the header is a row, not a second delimiter
        // (B136: those vanished).
        if (line.includes('|')) {
            const t = line.trim();
            const delim = /^[\s\-:|]+$/.test(t) && t.includes('-');
            const alignOf = (row) => tableCells(row).map((c) => (/^:-+:$/.test(c) ? 'center'
                : /^:-+$/.test(c) ? 'left' : /^-+:$/.test(c) ? 'right' : ''));
            if (delim && tableRows.length <= 1 && (inTable || t.startsWith('|'))) {
                // The delimiter row: `:--` left, `:-:` centre, `--:` right.
                tableAlign = alignOf(t);
                i++;
                continue;
            }
            if (delim && tableRows.length >= 2) {
                tableRows.push(line);   // a dash-only data row
                i++;
                continue;
            }
            if (inTable) {
                tableRows.push(line);
                i++;
                continue;
            }
            const nxt = (lines[i + 1] || '').trim();
            const nxtDelim = /^[\s\-:|]+$/.test(nxt) && nxt.includes('-');
            if (t.startsWith('|') || (nxtDelim && nxt.includes('|'))) {
                // A header row. Pipe-less headers need their delimiter below;
                // pipe-bounded ones start as before, delimiter or not.
                if (nxtDelim) tableAlign = alignOf(nxt);
                inTable = true;
                tableRows = [line];
                i += nxtDelim ? 2 : 1;
                continue;
            }
            // A pipe-less line with no delimiter below: prose, not a table.
        }
        closeTable();

        // Reference definitions render as nothing; a footnote definition
        // collects into the note's footnote section (B138).
        if (isRefDef(line) || isFootDef(line)) { i++; continue; }

        // Headings
        const h = line.match(/^(#{1,6})\s+(.+)$/);
        if (h) {
            html += `<h${h[1].length} id="${anchorId(h[2].trim(), used)}">${parseInline(h[2].trim())}</h${h[1].length}>`;
            i++;
            continue;
        }

        // Rules: three or more -, _ or *, optionally spaced apart - `* * *`,
        // `- - -` and cron-style `* * * * *` are rules, not lists (B136: the
        // stars vanished into nested emphasis).
        if (/^(?:-{3,}|_{3,}|\*{3,})$/.test(line.trim().replace(/[ \t]/g, ''))) {
            html += '<hr />';
            i++;
            continue;
        }

        // Lists (tasks are list items too), nested by indentation.
        if (listItem(line)) {
            const [list, next] = parseList(lines, i, used, offset);
            html += list;
            i = next;
            continue;
        }

        if (line.trim() === '') { i++; continue; }

        // Paragraph: gather consecutive text lines into one <p>. An underline
        // of = or - right below makes it a heading instead (setext).
        const para = [line];
        i++;
        let setext = 0;
        while (i < lines.length && lines[i].trim() !== '' &&
            lines[i].trim() !== '$$' &&
            !Q.fenceOpen(lines[i]) && !/^#{1,6}\s/.test(lines[i]) &&
            !/^>\s?/.test(lines[i]) && !/^\s*[-*+]\s/.test(lines[i]) && !/^\s*\d+[.)]\s/.test(lines[i]) &&
            !lines[i].trim().startsWith('|')) {
            const under = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[i]);
            if (under) { setext = under[1][0] === '=' ? 1 : 2; i++; break; }
            if (isRefDef(lines[i])) break;
            // B138: a construct that wraps the line break - a link whose
            // brackets are open, emphasis whose markers are unpaired - is one
            // piece; the lines merge so the inline pass sees it whole. GFM
            // renders a soft break inside a construct as a space anyway.
            const prev = para[para.length - 1];
            if (wrapsBreak(prev)) {
                para[para.length - 1] = prev + ' ' + lines[i];
                i++;
                continue;
            }
            para.push(lines[i]);
            i++;
        }
        if (setext) {
            const text = para.map((l) => l.trim());
            html += `<h${setext} id="${anchorId(text.join(' '), used)}">${text.map(parseInline).join('<br />')}</h${setext}>`;
            continue;
        }
        html += `<p>${para.map(parseInline).join('<br />')}</p>`;
    }

    closeTable();
    // B138: the footnote section, once per document, at the end.
    if (!nested && footnotes.size) {
        const items = [...footnotes.values()].map((f) =>
            `<li id="fn-${f.id}">${parseInline(f.text)}`
            + (fnSeen.has(f.id) ? ` <a href="#fnref-${f.id}" class="fnback">↩</a>` : '')
            + '</li>').join('');
        html += `<section class="footnotes"><ol>${items}</ol></section>`;
    }
    return html;
}

export { parseMarkdown as parse, latex, mermaid, highlight, normalizeTag, slug, readFrontmatter, frontmatterFields, frontmatterTags };
