// Zephyr — The rendered preview: links, images from the vault, scroll sync, and switching between views.
import * as Q from '../qol.js';
import * as Markdown from '../markdown.js';
import * as docs from '../core/documents.js';
import { $, button, boardView, canvasHint, canvasName, drawingCanvas, editor, emptyState, graphCanvas, graphHint, graphTip,
    invoke, paneToolbar, preview, tableView, TAURI, wrapper } from './dom.js';
import { prefs, S, state } from './state.js';
import { saveSession } from './layout.js';
import { baseName, el, fail, icon, modalChoice, notice, relPath } from './modals.js';
import { createNote, navigate, refresh } from './sidebar.js';
import { jumpToAnchor } from './editor.js';
import { graphStale, renderBoard, renderGraph, renderTable } from './views.js';
import { editTask, selectTag } from './tabs.js';

// ---------- preview ----------

function renderPreview() {
    preview.textContent = '';
    const inner = el('div', 'preview-inner');
    inner.innerHTML = Markdown.parse(editor.value);
    preview.appendChild(inner);
    // A task box in the preview ticks the same operation the panel uses, against
    // the task text the index actually reported — not a line number alone.
    preview.querySelectorAll('li[data-line]').forEach((/** @type {HTMLElement} */ li) => {
        const box = /** @type {HTMLElement} */ (li.querySelector('.task-box')) || li;
        box.onclick = async (ev) => {
            ev.stopPropagation();
            if (!state.file) return;
            const line = Number(li.dataset.line);
            const t = (state.index && state.index.tasks || []).find(x => x.file === state.file && x.line === line);
            if (!t) { notice(`line ${line} is not a task in the index`); await refresh(true); return; }
            // A toggle, decided from the buffer: the index row only changes after a
            // save, so its `done` is stale once the box was ticked in the editor.
            await editTask(t, { toggle: true });
        };
    });
    wire(inner, state.file);
    loadEmbeds(inner, [state.file]);
}

// What rendered Markdown needs to work, wherever it is shown. `note` is the file
// it came from: relative links and images start there.
function wire(root, note) {
    root.querySelectorAll('.wikilink').forEach((/** @type {HTMLElement} */ a) => {
        a.onclick = () => { openLink(a.dataset.note, a.dataset.anchor); };
    });
    // #tags (inline or frontmatter chips) open the Tags panel on that tag.
    root.querySelectorAll('.tag[data-tag]').forEach((/** @type {HTMLElement} */ t) => {
        t.onclick = () => selectTag(t.dataset.tag);
    });
    // Relative image paths point at files beside the note, which the webview
    // cannot read; Rust hands back the bytes as a data URL.
    loadAssets(root, note);
    // Ordinary Markdown links must never navigate the app window itself:
    // web and mail links go to the system browser, #anchors scroll the
    // preview, and relative paths open the note they name.
    root.querySelectorAll('a[href]').forEach((/** @type {HTMLAnchorElement} */ a) => {
        a.onclick = (ev) => {
            ev.preventDefault();
            followLink(a.getAttribute('href'), note);
        };
    });
}

// ![[Note]] shows the note where it is written, read-only. `chain` is the notes
// around it, outermost first: a note never shows inside itself, and past
// EMBED_DEPTH, or when it cannot be shown, it stays the link it already is.
const EMBED_DEPTH = 3, EMBED_CHARS = 200_000;
// path -> text, so split view does not read them at every keystroke. A save drops
// that note's, and a new index drops them all.
const embedTexts = new Map();
async function loadEmbeds(root, chain) {
    if (!TAURI || !chain[0] || chain.length > EMBED_DEPTH) return;
    await Promise.all([...root.querySelectorAll('.embed')].map(async (/** @type {HTMLElement} */ span) => {
        const link = /** @type {HTMLElement | null} */ (span.querySelector('.wikilink'));
        const path = link && resolveLink(link.dataset.note).path;
        if (!path || chain.includes(path)) return;
        let text = embedTexts.get(path);
        if (text === undefined) {
            try { text = (await invoke('read_file', { path })).content; } catch (_) { return; }
            embedTexts.set(path, text);
            if (!root.isConnected) return;      // rendered again while this was read
        }
        const shown = text.length <= EMBED_CHARS ? Q.embedText(text, link.dataset.anchor) : null;
        if (shown === null) return;
        const body = el('div', 'embed-body');
        body.innerHTML = Markdown.parse(shown);
        // Its boxes and headings are another file's: no ticking by this note's
        // line numbers, and no second element with an id this note also has.
        body.querySelectorAll('[data-line]').forEach((n) => n.removeAttribute('data-line'));
        body.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
        const box = el('div', 'embed-note');
        link.classList.add('embed-title');
        box.appendChild(link);
        box.appendChild(body);
        span.replaceWith(box);
        wire(body, path);
        await loadEmbeds(body, [...chain, path]);
    }));
}

function followLink(href, note = state.file) {
    if (/^(https?:|mailto:)/i.test(href)) {
        invoke('open_external', { url: href }).catch(fail);
        return;
    }
    if (href.startsWith('#')) {
        const target = document.getElementById(href.slice(1));
        if (target && preview.contains(target)) target.scrollIntoView({ block: 'start' });
        return;
    }
    const rel = unescaped(href.split('#')[0]).replace(/\\/g, '/').replace(/\.md$/i, '');
    if (!rel) return;
    // Relative to the open note's folder first, then as a vault path or name.
    const here = note ? relPath(note).split('/').slice(0, -1) : [];
    const parts = [];
    for (const seg of here.concat(rel.split('/'))) {
        if (seg === '..') parts.pop();
        else if (seg && seg !== '.') parts.push(seg);
    }
    const near = resolveLink(parts.join('/'));
    const hit = near.path ? near : resolveLink(rel);
    if (!hit.path) { fail('No note matches the link: ' + href); return; }
    pickNote(rel, hit.candidates).then((path) => { if (path) navigate(path); });
}

// Every link click resolves through Q.linkTable, the rule lib.rs also
// follows (tests/fixtures/link-resolution.json), so the preview,
// the Links panel, the graph, backlinks and the CLI agree on where a link goes.
let linkTableFor = null, linkTableCache = null;
function resolveLink(name) {
    if (!state.index) return { path: null, candidates: [] };
    if (linkTableFor !== state.index) {
        linkTableFor = state.index;
        linkTableCache = Q.linkTable(state.index.files, relPath);
    }
    return linkTableCache.resolve(name);
}

// A bare name that several notes share is the user's call, not a guess.
async function pickNote(name, candidates) {
    if (candidates.length < 2) return candidates[0] || null;
    const body = el('div', undefined, `${candidates.length} notes are called “${name}”. Which one did you mean?`);
    const action = await modalChoice('Which note?', body,
        candidates.map((path) => ({ kind: 'open', path, label: relPath(path) })));
    return action ? action.path : null;
}

// Open what a link names: the note, a choice between notes, or a new note when
// nothing matches.
async function openLink(name, anchor) {
    const hit = resolveLink(name);
    if (!hit.path) { await createNote(String(name).trim()); return; }
    const path = await pickNote(String(name).trim(), hit.candidates);
    if (!path) return;
    const ok = await navigate(path);
    if (ok && anchor) jumpToAnchor(anchor);
}

// One place decides what the middle panel shows: editor, preview, split,
// a .canvas document, or the graph.
function applyView() {
    // Any view change ends a panel peek.
    if (state.view !== S.appliedView) { state.panelPeek = false; S.appliedView = state.view; }
    const graphOn = state.view === 'graph';
    const canvasOn = !!state.canvas && !graphOn;
    const tableOn = state.view === 'table' && !canvasOn;
    const boardOn = state.view === 'board' && !canvasOn;
    const paneOn = !graphOn && !canvasOn && !tableOn && !boardOn;
    graphCanvas.classList.toggle('hidden', !graphOn);
    graphTip.classList.toggle('hidden', !graphOn);
    graphHint.classList.toggle('hidden', !graphOn || !!(state.index && state.index.nodes.length));
    drawingCanvas.classList.toggle('hidden', !canvasOn);
    canvasHint.classList.toggle('hidden', !canvasOn);
    canvasName.classList.toggle('hidden', !canvasOn);
    tableView.classList.toggle('hidden', !tableOn);
    boardView.classList.toggle('hidden', !boardOn);
    // With nothing open the welcome screen owns the pane. The editor shares its
    // grid cell and comes later in the page, so left visible it painted over it.
    const welcome = paneOn && !state.file;
    editor.classList.toggle('hidden', !paneOn || welcome || state.view === 'preview');
    preview.classList.toggle('hidden', !paneOn || welcome || state.view === 'edit');
    emptyState.classList.toggle('hidden', !welcome);
    button('empty-note').disabled = !state.root;
    button('empty-switch').disabled = !state.root;
    button('empty-canvas').disabled = !state.root;
    // No destination means no editor: keystrokes here would have nowhere to go.
    editor.disabled = !state.file;
    editor.placeholder = state.file
        ? 'Start writing… Markdown, [[wiki-links]], tasks, $latex$, mermaid'
        : 'Nothing open — Ctrl+N writes a note, Ctrl+O opens a vault';
    const readOnlyBoard = canvasOn && !!state.canvas && !!(docs.current(state.file) || {}).readOnly;
    $('canvas-readonly').classList.toggle('hidden', !readOnlyBoard);
    canvasHint.classList.toggle('hidden', !canvasOn || readOnlyBoard);
    wrapper.classList.toggle('split', state.view === 'split' && paneOn);
    $('toggle-preview').classList.toggle('active', state.view === 'preview');
    $('toggle-split').classList.toggle('active', state.view === 'split');
    $('toggle-graph').classList.toggle('active', graphOn);
    $('toggle-table').classList.toggle('active', tableOn);
    $('toggle-board').classList.toggle('active', boardOn);
    button('toggle-preview').disabled = graphOn || canvasOn || boardOn;
    button('toggle-split').disabled = graphOn || canvasOn || boardOn;
    // Find reads the note's text; the views that hide it should say so, not
    // open a bar that searches an invisible buffer.
    button('toggle-find').disabled = graphOn || canvasOn || tableOn || boardOn;
    // The chips under the pane only mean something in the pane they belong to.
    paneToolbar.classList.toggle('hidden', !graphOn && !canvasOn);
    $('canvas-tools').classList.toggle('hidden', !canvasOn);
    $('graph-tools').classList.toggle('hidden', !graphOn);
    document.body.classList.toggle('no-panel', state.view === 'preview' && !graphOn && !state.panelPeek);
    if (graphOn) {
        if (S.graph) S.graph.resume();
        if (graphStale || !S.graph) renderGraph();
        requestAnimationFrame(() => { if (S.graph) { S.graph.resize(); S.graph.fit(); } });
    } else if (S.graph) {
        S.graph.pause();
    }
    // The graph, the board and the table are about the whole vault: the header
    // names the view, and the note's title, save state and editor figures step
    // aside until a note is back on screen (they used to stay, describing it).
    const vaultView = graphOn ? 'Graph' : boardOn ? 'Kanban board' : tableOn ? 'Database' : '';
    document.body.classList.toggle('vault-view', !!vaultView);
    $('view-title').textContent = vaultView;
    $('view-title').classList.toggle('hidden', !vaultView);
    document.body.classList.toggle('wide-view', !!prefs.wideViews && (tableOn || boardOn));
    if (tableOn) renderTable();
    if (boardOn) renderBoard();
    if (paneOn && state.view !== 'edit') renderPreview();
}

function setView(view) {
    if (state.canvas && view !== 'graph') return;   // a canvas has no editor/preview halves
    // Only a way of showing the note is somewhere to come back to: remembering
    // 'table' or 'board' here made Esc "return" to the view it was leaving.
    if (view === 'edit' || view === 'preview' || view === 'split') state.prevView = view;
    state.view = view;
    applyView();
    saveSession();   // so re-opening the vault returns to this view
}

function togglePreview() { setView(state.view === 'preview' ? 'edit' : 'preview'); }
// Below 980 px the split's preview half is hidden (style.css), so a split there
// looked exactly like the editor. Say why instead of switching to it.
const SPLIT_MIN = 980;
function toggleSplit() {
    if (state.view !== 'split' && window.matchMedia(`(max-width: ${SPLIT_MIN}px)`).matches) {
        notice(`Split view needs a window wider than ${SPLIT_MIN} px`);
        return;
    }
    setView(state.view === 'split' ? 'edit' : 'split');
}
function toggleTable() { setView(state.view === 'table' ? 'edit' : 'table'); }
function toggleBoard() { setView(state.view === 'board' ? 'edit' : 'board'); }

// Ctrl+G hands the middle panel to the graph; pressing it again returns
// to whatever was on screen. Canvas mode keeps its own document.
function toggleGraph() {
    if (state.view === 'graph') {
        state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
    } else {
        state.prevView = state.view;
        state.view = 'graph';
    }
    applyView();
}

// In split view the two panes travel together, matched by scroll fraction.
let scrollOwner = null;
function syncScroll(from, to) {
    if (state.view !== 'split' || scrollOwner === to) return;
    const fromMax = from.scrollHeight - from.clientHeight;
    const toMax = to.scrollHeight - to.clientHeight;
    if (fromMax <= 0 || toMax <= 0) return;
    scrollOwner = from;
    to.scrollTop = (from.scrollTop / fromMax) * toMax;
    requestAnimationFrame(() => { scrollOwner = null; });
}

// ---------- links panel ----------

function outgoingLinks(text) {
    return Q.wikiLinks(text);
}

function renderLinks() {
    const out = $('outlinks-list');
    const back = $('backlinks-list');
    out.textContent = '';
    back.textContent = '';
    if (state.canvas) {
        const s = S.drawing ? S.drawing.stats() : { nodes: state.canvas.nodes.length, edges: state.canvas.edges.length };
        out.appendChild(el('div', 'empty-note', `${s.nodes} nodes · ${s.edges} edges`));
        back.appendChild(el('div', 'empty-note', 'Canvas files are not indexed'));
        return;
    }
    if (!state.index || !state.file) {
        out.appendChild(el('div', 'empty-note', 'No note open'));
        back.appendChild(el('div', 'empty-note', 'Nothing references this note yet'));
        return;
    }
    const names = outgoingLinks(editor.value);
    if (!names.length) out.appendChild(el('div', 'empty-note', 'This note links nowhere'));
    for (const name of names) {
        const hit = resolveLink(name);
        const row = el('div', 'link-item' + (hit.path ? '' : ' unresolved'));
        row.appendChild(icon(hit.path ? 'i-link' : 'i-plus'));
        row.appendChild(el('span', undefined, name));
        if (hit.candidates.length > 1) {
            row.appendChild(el('span', 'sub', `${hit.candidates.length} notes`));
            row.title = 'Several notes have this name: ' + hit.candidates.map(relPath).join(', ');
        } else if (hit.path) {
            row.title = relPath(hit.path);
        }
        row.onclick = () => { openLink(name); };
        out.appendChild(row);
    }
    const backlinks = state.index.backlinks[state.file] || [];
    if (!backlinks.length) back.appendChild(el('div', 'empty-note', 'Nothing references this note yet'));
    for (const src of backlinks) {
        const row = el('div', 'link-item');
        row.appendChild(icon('i-link'));
        row.appendChild(el('span', undefined, baseName(src)));
        row.onclick = () => navigate(src);
        back.appendChild(row);
    }
}

// Images read for the preview, as data URLs, keyed by the file they came from.
// Bounded: once the cached text passes ASSET_CACHE_CHARS the least recently
// used images are dropped (and read again if they are shown again).
const ASSET_CACHE_CHARS = 32 * 1024 * 1024;
const assetUrls = Q.sizedCache(ASSET_CACHE_CHARS);

// `my%20photo.png` is the file "my photo.png".
function unescaped(address) {
    try { return decodeURIComponent(address); } catch (_) { return address; }
}

// A Markdown image path is relative to the note that holds it, and lib.rs only
// takes absolute vault paths, so the two are joined here. Anything climbing out
// of the vault returns null and is reported as unreadable instead of tried.
// An image's path, resolved against the note that embeds it. Splits on path
// separators only (a folder may have a space in its name) and keeps the root:
// "/home/me/vault/a.md" stays absolute, "C:\\vault\\a.md" keeps its drive.
function assetPath(src, notePath) {
    const file = String(notePath);
    const lead = /^[\\/]/.test(file) ? '/' : '';
    const base = file.split(/[/\\]/).filter(Boolean);
    base.pop();
    for (const part of String(src).split(/[/\\]/)) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (!base.length) return null;
            base.pop();
            continue;
        }
        base.push(part);
    }
    return base.length ? lead + base.join('/') : null;
}

// Images are read a few at a time rather than one after another, cached by
// the file they resolve to (two notes can both say "pic.png" and mean
// different files), and resolved against the note that rendered them even if
// the user has moved on by the time a read comes back.
const ASSET_READS = 6;
// Remote images never load: a note is untrusted, and an image on someone
// else's server is a read receipt. The CSP (img-src) is what blocks them;
// this only says so instead of leaving a broken picture.
function markRemoteImages(root) {
    for (const img of root.querySelectorAll('img')) {
        if (!/^https?:/i.test(img.getAttribute('src') || '')) continue;
        img.classList.add('remote-blocked');
        img.title = `Remote image blocked for privacy: ${img.getAttribute('src')}`;
    }
}

// The file ![[photo.png]] names, asked once per note and name: finding it can
// mean walking the vault, and split view renders at every keystroke.
async function embedPath(name, note) {
    const key = `embed:${note}\n${name}`;
    let path = assetUrls.get(key);
    if (path === undefined) {
        path = (await invoke('find_asset', { root: state.root, note, name })) || '';
        assetUrls.set(key, path);
    }
    if (!path) throw new Error('no such file in the vault');
    return path;
}

async function loadAssets(root, note) {
    markRemoteImages(root);
    if (!TAURI || !note) return;
    const imgs = [...root.querySelectorAll('img')].filter((i) => {
        const src = i.getAttribute('src') || '';
        return i.dataset.embed || src && !/^(https?:|data:|blob:)/i.test(src);
    });
    const load = async (img) => {
        const src = img.dataset.embed || img.getAttribute('src');
        try {
            const path = img.dataset.embed ? await embedPath(src, note) : assetPath(unescaped(src), note);
            const cached = path && assetUrls.get(path);
            if (cached) { img.src = cached; return; }
            if (!path) throw new Error('the path leaves the vault');
            const asset = await invoke('read_asset', { path });
            const url = `data:${asset.mime};base64,${asset.data}`;
            assetUrls.set(path, url);
            img.src = url;
        } catch (e) {
            img.classList.add('missing');
            img.title = `Cannot read ${src}: ${e}`;
        }
    };
    let next = 0;
    const worker = async () => { while (next < imgs.length) await load(imgs[next++]); };
    await Promise.all(Array.from({ length: Math.min(ASSET_READS, imgs.length) }, worker));
}

// Wiring that touches the page, run by main.js once every module has loaded.
function init() {
    editor.addEventListener('scroll', () => syncScroll(editor, preview));
    preview.addEventListener('scroll', () => syncScroll(preview, editor));
}

export { renderPreview, wire, loadEmbeds, embedTexts, embedPath, followLink, linkTableFor, linkTableCache, resolveLink, pickNote, openLink, applyView,
    setView, togglePreview, toggleSplit, toggleTable, toggleBoard, toggleGraph, scrollOwner, syncScroll,
    outgoingLinks, renderLinks, ASSET_CACHE_CHARS, assetUrls, assetPath, ASSET_READS, markRemoteImages, loadAssets,
    init };
