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
function safeUrl(escaped, schemes, allowDataImage) {
    const raw = escaped
        .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    // Browsers ignore control characters and whitespace inside a scheme
    // ("java\tscript:"), so strip them before looking at it.
    const probe = raw.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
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

function latex(tex) {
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
                out += `<span class="frac"><span class="num">${latex(num)}</span><span class="den">${latex(den)}</span></span>`;
                i = j;
                continue;
            }
            if (name === 'sqrt') {
                let body = '';
                const p = i + name.length + 1;
                if (tex[p] === '{') { const a = braceArg(tex, p); body = a[0]; j = a[1]; }
                else { while (j < tex.length && /[^\s^_{}]/.test(tex[j])) body += tex[j++]; }
                out += `<span class="sqrt">${latex(body)}</span>`;
                i = j;
                continue;
            }
            if (name === 'left' || name === 'right') {
                if (tex[j] === '.') { j++; }
                else if (tex[j] === '(' || tex[j] === ')' || tex[j] === '[' || tex[j] === ']') { out += esc(tex[j]); j++; }
                else if (tex[j] === '{') { const a = braceArg(tex, j); out += latex(a[0]); j = a[1]; }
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
                out += `<span style="border-top:1px solid var(--muted);padding-top:2px">${latex(a[0])}</span>`;
                i = a[1];
                continue;
            }
            if (name === 'boxed') {
                const a = tex[i + name.length + 1] === '{' ? braceArg(tex, i + name.length + 1) : ['', tex.length];
                out += `<span style="border:1px solid var(--line);border-radius:4px;padding:2px 6px">${latex(a[0])}</span>`;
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
            out += `<sup>${latex(body)}</sup>`;
            i = j;
            continue;
        }
        if (c === '_') {
            let j = i + 1, body = '';
            if (tex[j] === '{') { const a = braceArg(tex, j); body = a[0]; j = a[1]; }
            else { while (j < tex.length && /[^\s^{}]/.test(tex[j])) body += tex[j++]; }
            out += `<sub>${latex(body)}</sub>`;
            i = j;
            continue;
        }
        if (c === '{') { const a = braceArg(tex, i); out += latex(a[0]); i = a[1]; continue; }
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

function mermaid(src) {
    const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
    if (!lines.length) return '';
    const head = lines[0].match(/^(graph|flowchart)\s+(TD|TB|LR|RL|BT)/i);
    if (!head) return '';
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

    for (const line of lines.slice(1)) {
        const m = line.match(/^([A-Za-z0-9_]+(?:\s*(?:\[\[.*?\]\]|\(.*?\)|\{.*?\}|\[.*?\]))?)\s*(-->|-.->|==>|<-->)\s*(?:\|([^|]*)\|)?\s*([A-Za-z0-9_]+(?:\s*(?:\[\[.*?\]\]|\(.*?\)|\{.*?\}|\[.*?\]))?)$/);
        if (!m) continue;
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

    if (!nodes.size) return '';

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
            grid.push(`<div class="board-card${t.done ? ' done' : ''}">${esc(t.text)}`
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
                .map((t) => `<span class="cal-task${t.done ? ' done' : ''}">${esc(t.text)}</span>`).join('');
            const more = hits.length > 3 ? `<span class="cal-more">+${hits.length - 3}</span>` : '';
            cells.push(`<div class="${cls}"><span class="cal-num">${d}</span>${note}${more}</div>`);
        }
        cells.push('</div>', '</div>');
        parts.push(cells.join(''));
    }
    parts.push('</div>');
    return parts.join('');
}

function parseInline(text) {
    const stash = [];
    const hold = (html) => { stash.push(html); return `\u0000${stash.length - 1}\u0000`; };

    let s = text;

    // Protect code + math before escaping/other rules.
    s = s.replace(/`([^`]+)`/g, (_, c) => hold(`<code>${esc(c)}</code>`));
    s = s.replace(/\$\$([^$]+)\$\$/g, (_, c) => hold(`<span class="math math-block">${latex(c.trim())}</span>`));
    s = s.replace(/\$([^$\s][^$]*?)\$/g, (_, c) => hold(`<span class="math">${latex(c)}</span>`));

    s = esc(s);

    s = s.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__(.+?)__/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+?)\*/g, '<em>$1</em>');
    s = s.replace(/(?<![\w])_([^_]+?)_(?![\w])/g, '<em>$1</em>');
    s = s.replace(/~~(.+?)~~/g, '<del>$1</del>');
    s = s.replace(/==(.+?)==/g, '<mark style="background:var(--accent-soft);color:var(--accent);border-radius:3px;padding:1px 4px">$1</mark>');
    s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, url) => {
        const src = safeUrl(url, IMAGE_SCHEMES, true);
        return src ? `<img src="${src}" alt="${alt}" />` : alt;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => {
        const href = safeUrl(url, LINK_SCHEMES, false);
        return href ? `<a href="${href}">${label}</a>` : label;
    });
    // s is already escaped here, so the label must not be escaped again
    // (that turned [[A & B]] into the visible text "A &amp; B").
    // [[Note]], [[Note#Heading]] and [[Note|alias]] all work; the anchor becomes
    // the heading id so the preview can scroll to it after opening the note.
    s = s.replace(/\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, (_, name, _x, alias) => {
        const raw = name.trim();
        const hash = raw.indexOf('#');
        const target = hash < 0 ? raw : raw.slice(0, hash);
        const id = hash < 0 ? '' : slug(raw.slice(hash + 1));
        return `<a class="wikilink" data-note="${target}"${id ? ` data-anchor="${id}"` : ''}>${alias || raw}</a>`;
    });
    s = s.replace(/(^|[\s(])#([\p{L}\p{N}_\/-]+)/gu, (whole, pre, raw) => {
        const tag = normalizeTag(raw);
        return tag ? `${pre}<span class="tag" data-tag="${tag}">#${raw}</span>` : whole;
    });

    s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)]);
    return s;
}

// ---------- Block level ----------

const CALLOUT_TYPES = { note: '', info: '', tip: 'tip', warning: 'warning', danger: 'danger', bug: 'danger', quote: '' };

// `used` dedupes heading ids across nested blocks (callouts, blockquotes);
// `offset` is how many lines were already consumed, so a task inside a
// callout still reports the line the file actually has.
function parseMarkdown(md, used, offset) {
    used = used || new Map();
    offset = offset || 0;
    const lines = md.split('\n');
    let html = '';
    let i = 0;

    // Frontmatter as chips; tags become clickable tag chips.
    const block = frontmatter(lines);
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

    let inList = false, listType = '';
    let inTable = false, tableRows = [];

    const closeList = () => { if (inList) { html += listType === 'ul' ? '</ul>' : '</ol>'; inList = false; } };
    const closeTable = () => {
        if (!inTable) return;
        html += '<table>';
        tableRows.forEach((row, r) => {
            const cells = row.split('|').slice(1, -1).map(c => c.trim());
            const tag = r === 0 ? 'th' : 'td';
            html += `<tr>${cells.map(c => `<${tag}>${parseInline(c)}</${tag}>`).join('')}</tr>`;
        });
        html += '</table>';
        inTable = false;
        tableRows = [];
    };

    while (i < lines.length) {
        const line = lines[i];

        // Fenced code / mermaid
        if (line.trim().startsWith('```')) {
            closeList(); closeTable();
            const lang = line.trim().slice(3).trim().toLowerCase();
            const body = [];
            i++;
            while (i < lines.length && !lines[i].trim().startsWith('```')) { body.push(lines[i]); i++; }
            i++;
            const code = body.join('\n');
            if (lang === 'mermaid') html += mermaid(code);
            else if (lang === 'kanban' || lang === 'calendar') html += kanban(code, lang);
            else html += `<pre><code${lang ? ` class="lang-${lang}"` : ''}>${highlight(code)}</code></pre>`;
            continue;
        }

        // Display math: $$ on its own lines, with the TeX spanning many lines.
        if (line.trim() === '$$') {
            closeList(); closeTable();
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
            closeList(); closeTable();
            const type = CALLOUT_TYPES[callout[1].toLowerCase()] ?? '';
            const title = callout[2].trim() || callout[1].toUpperCase();
            const body = [];
            const bodyStart = i + 1;
            i++;
            while (i < lines.length && /^>\s?/.test(lines[i]) && !/^>\s*\[!\w+\]/.test(lines[i])) {
                body.push(lines[i].replace(/^>\s?/, ''));
                i++;
            }
            html += `<div class="callout ${type}"><div class="callout-title">${esc(title)}</div>${parseMarkdown(body.join('\n'), used, offset + bodyStart)}</div>`;
            continue;
        }

        // Blockquote
        if (/^>\s?/.test(line)) {
            closeList(); closeTable();
            const body = [];
            const bodyStart = i;
            while (i < lines.length && /^>\s?/.test(lines[i]) && !/^>\s*\[!\w+\]/.test(lines[i])) {
                body.push(lines[i].replace(/^>\s?/, ''));
                i++;
            }
            html += `<blockquote>${parseMarkdown(body.join('\n'), used, offset + bodyStart)}</blockquote>`;
            continue;
        }

        // Tables
        if (line.trim().startsWith('|') && line.includes('|')) {
            if (/^\|[\s\-:|]+\|$/.test(line.trim())) { i++; continue; }
            closeList();
            inTable = true;
            tableRows.push(line);
            i++;
            continue;
        }
        closeTable();

        // Headings
        const h = line.match(/^(#{1,6})\s+(.+)$/);
        if (h) {
            closeList();
            html += `<h${h[1].length} id="${anchorId(h[2].trim(), used)}">${parseInline(h[2].trim())}</h${h[1].length}>`;
            i++;
            continue;
        }

        // Rules
        if (/^(-{3,}|_{3,}|\*{3,})$/.test(line.trim())) {
            closeList();
            html += '<hr />';
            i++;
            continue;
        }

        // Tasks
        const task = line.match(/^\s*[-*+]\s+\[( |x|X)\s*\]\s?(.*)$/);
        if (task) {
            if (!inList || listType !== 'ul') { closeList(); html += '<ul>'; inList = true; listType = 'ul'; }
            const done = task[1].toLowerCase() === 'x';
            // data-line lets the preview tick this box by calling the same
            // apply_task_edit the task panel uses, at the real file line.
            html += `<li class="${done ? 'done' : ''}" data-line="${offset + i + 1}"><span class="task-box ${done ? 'done' : ''}">${done ? '✓' : ''}</span>${parseInline(task[2])}</li>`;
            i++;
            continue;
        }

        // Lists
        const ul = line.match(/^\s*[-*+]\s+(.+)$/);
        if (ul) {
            if (!inList || listType !== 'ul') { closeList(); html += '<ul>'; inList = true; listType = 'ul'; }
            html += `<li>${parseInline(ul[1])}</li>`;
            i++;
            continue;
        }
        const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
        if (ol) {
            if (!inList || listType !== 'ol') { closeList(); html += '<ol>'; inList = true; listType = 'ol'; }
            html += `<li>${parseInline(ol[1])}</li>`;
            i++;
            continue;
        }
        closeList();

        if (line.trim() === '') { i++; continue; }

        // Paragraph: gather consecutive text lines into one <p>.
        const para = [line];
        i++;
        while (i < lines.length && lines[i].trim() !== '' &&
            lines[i].trim() !== '$$' &&
            !lines[i].trim().startsWith('```') && !/^#{1,6}\s/.test(lines[i]) &&
            !/^>\s?/.test(lines[i]) && !/^\s*[-*+]\s/.test(lines[i]) && !/^\s*\d+[.)]\s/.test(lines[i]) &&
            !lines[i].trim().startsWith('|')) {
            para.push(lines[i]);
            i++;
        }
        html += `<p>${para.map(parseInline).join('<br />')}</p>`;
    }

    closeList();
    closeTable();
    return html;
}

export { parseMarkdown as parse, latex, mermaid, highlight, normalizeTag, slug, readFrontmatter, frontmatterFields, frontmatterTags };
