// Zephyr — Editing aids: find and replace, [[link]]/#tag completion, formatting, the table-cell editor and pasted attachments.
import * as Q from '../qol.js';
import { $, cellEdit, editor, findBar, findCount, findInput, invoke, replaceInput, wrapper } from './dom.js';
import { prefs, S, state } from './state.js';
import { cycleEditorSize, togglePin, toggleTheme, toggleZen } from './layout.js';
import { baseName, el, fail, notice } from './modals.js';
import { updateCaret } from './editor.js';
import { renderPreview } from './preview.js';
import { touchCanvas } from './views.js';
import { editorLineHeight, renderOutline, switchTab } from './tabs.js';
import { openPalette } from './command-palette.js';
import { toggleAutosave } from './settings.js';

// ---------- find and replace inside the open note ----------

let findHits = [], findSel = -1, findTimer = 0;

const findOpts = () => ({ caseSensitive: $('find-case').classList.contains('active') });

function openFind() {
    if (state.canvas) { notice('Find reads note text; a canvas has none.'); return; }
    findBar.classList.remove('hidden');
    runFind();
    findInput.focus();
    findInput.select();
}

function hideFind() {
    findBar.classList.add('hidden');
    clearTimeout(findTimer);
    editor.focus();
}

function runFind() {
    findHits = Q.findMatches(editor.value, findInput.value, findOpts());
    findSel = findHits.length ? Q.matchAround(findHits, editor.selectionStart, 1) : -1;
    drawFindCount();
    if (findSel >= 0) highlightMatch(findHits[findSel]);
}

function drawFindCount() {
    findCount.textContent = findHits.length
        ? `${findSel + 1} / ${findHits.length}`
        : (findInput.value ? 'no match' : '');
}

// The match is selected in the editor, so the replacement is one keystroke away.
function highlightMatch(hit) {
    editor.selectionStart = hit.start;
    editor.selectionEnd = hit.end;
    editor.scrollTop = Q.scrollTopForLine(
        Q.caretPosition(editor.value, hit.start).line, editorLineHeight(), editor.clientHeight, 26);
    updateCaret();
}

function stepFind(dir) {
    if (!findHits.length) { runFind(); return; }
    findSel = Q.matchAround(findHits, editor.selectionStart, dir);
    highlightMatch(findHits[findSel]);
    drawFindCount();
}

function replaceCurrent() {
    if (!findHits.length) { fail('Nothing to replace.'); return; }
    const hit = findHits[Math.max(0, findSel)];
    const r = Q.replaceOne(editor.value, hit, replaceInput.value);
    editor.value = r.text;
    editor.selectionStart = editor.selectionEnd = r.caret;
    editor.dispatchEvent(new Event('input'));
    findHits = Q.findMatches(editor.value, findInput.value, findOpts());
    findSel = findHits.length ? Math.min(findHits.length - 1, findSel) : -1;
    drawFindCount();
    if (findSel >= 0) highlightMatch(findHits[findSel]);
}

function replaceAllMatches() {
    if (!findInput.value) { fail('Nothing to replace.'); return; }
    const r = Q.replaceAll(editor.value, findInput.value, replaceInput.value, findOpts());
    if (!r.count) { fail('Nothing to replace.'); return; }
    editor.value = r.text;
    editor.dispatchEvent(new Event('input'));
    runFind();
    notice(`replaced ${r.count} occurrence${r.count === 1 ? '' : 's'}`);
}

// ---------- [[link]] and #tag completion while typing ----------

let suggest;
let suggestHits = [], suggestKind = null, suggestSel = 0;

function hideSuggestions() {
    suggest.classList.add('hidden');
    suggestHits = [];
    suggestKind = null;
}

// A tag being typed: # followed by the letters so far, at the caret.
function tagRequest(text, caret) {
    const i = Math.min(caret, text.length);
    const m = /(?:^|\s)#([\p{L}\p{N}_/-]*)$/u.exec(text.slice(Math.max(0, i - 60), i));
    return m ? { query: m[1], from: i - m[1].length - 1 } : null;
}

function refreshSuggestions() {
    if (state.canvas || !prefs.suggest) { hideSuggestions(); return; }
    const caret = editor.selectionStart;
    const link = Q.linkRequest(editor.value, caret);
    if (link) {
        const notes = state.index
            ? state.index.files.map(f => ({ name: baseName(f.name), path: f.path, words: f.words }))
            : [];
        suggestHits = Q.completeLinks(link.query, notes, 8);
        suggestKind = { type: 'link', from: link.from };
    } else {
        const tag = tagRequest(editor.value, caret);
        if (!tag || !state.index) { hideSuggestions(); return; }
        suggestHits = Q.completeLinks(tag.query, state.index.tags.map(t => ({ name: t.tag, words: t.count })), 8);
        suggestKind = { type: 'tag', from: tag.from };
    }
    if (!suggestHits.length) { hideSuggestions(); return; }
    suggestSel = 0;
    drawSuggestions();
}

function acceptSuggestion(hit) {
    const caret = editor.selectionStart;
    const head = suggestKind.type === 'link' ? '[[' + hit.name + ']]' : '#' + hit.name;
    editor.value = editor.value.slice(0, suggestKind.from) + head + editor.value.slice(caret);
    editor.selectionStart = editor.selectionEnd = suggestKind.from + head.length;
    editor.dispatchEvent(new Event('input'));
    hideSuggestions();
    updateCaret();
}

let probe = null;

// The card sits under the caret: the textarea's own font metrics say how far
// the text on this line already runs.
function drawSuggestions() {
    const caret = editor.selectionStart;
    const lineStart = Q.lineBounds(editor.value, caret).start;
    if (!probe) probe = document.createElement('canvas').getContext('2d');
    const cs = getComputedStyle(editor);
    probe.font = `${cs.fontSize} ${cs.fontFamily}`;
    const w = probe.measureText(editor.value.slice(lineStart, caret)).width;
    const list = el('div', 'suggest-list');
    suggestHits.forEach((h, i) => {
        const row = el('div', 'suggest-item' + (i === suggestSel ? ' selected' : ''));
        row.appendChild(el('span', undefined, h.name));
        row.appendChild(el('span', 'sub', suggestKind.type === 'tag' ? `${h.words} notes` : `${h.words} words`));
        row.onmousedown = (ev) => { ev.preventDefault(); acceptSuggestion(h); };
        list.appendChild(row);
    });
    suggest.textContent = '';
    suggest.appendChild(list);
    const pos = Q.caretPosition(editor.value, caret);
    const lh = editorLineHeight();
    suggest.style.left = Math.max(6, Math.min(wrapper.clientWidth - 210, 26 + w)) + 'px';
    suggest.style.top = Math.max(4, Math.min(wrapper.clientHeight - 150,
        (pos.line - 1) * lh - editor.scrollTop + lh + 2)) + 'px';
    suggest.classList.remove('hidden');
}

function suggestKey(ev) {
    if (!suggestHits.length) return false;
    if (ev.key === 'Escape') { hideSuggestions(); return true; }
    if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        suggestSel = (suggestSel + 1) % suggestHits.length;
        drawSuggestions();
        return true;
    }
    if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        suggestSel = (suggestSel - 1 + suggestHits.length) % suggestHits.length;
        drawSuggestions();
        return true;
    }
    if (ev.key === 'Enter' || ev.key === 'Tab') {
        ev.preventDefault();
        acceptSuggestion(suggestHits[suggestSel]);
        return true;
    }
    return false;
}

// ---------- markdown formatting, without leaving the keyboard ----------

function wrapSelection(before, after) {
    const r = Q.wrap(editor.value, editor.selectionStart, editor.selectionEnd, before, after);
    editor.value = r.text;
    editor.selectionStart = r.selStart;
    editor.selectionEnd = r.selEnd;
    editor.dispatchEvent(new Event('input'));
    updateCaret();
}

function prefixLine(prefix) {
    const { start, end } = Q.lineBounds(editor.value, editor.selectionStart);
    const bare = editor.value.slice(start, end).replace(/^(#{1,6}\s|>\s|[-*+]\s(?:\[[ xX]\]\s)?)/, '');
    const next = prefix + bare;
    editor.value = editor.value.slice(0, start) + next + editor.value.slice(end);
    editor.selectionStart = editor.selectionEnd = start + next.length;
    editor.dispatchEvent(new Event('input'));
    renderOutline();
    updateCaret();
}

// Ctrl+Shift+H walks a line plain → h1 → h2 … h6 → plain.
function cycleHeading() {
    const { start, end } = Q.lineBounds(editor.value, editor.selectionStart);
    const line = editor.value.slice(start, end);
    const cur = /^(#{1,6})\s/.exec(line);
    const bare = line.replace(/^#{1,6}\s/, '');
    const next = cur ? (cur[1].length >= 6 ? bare : '#'.repeat(cur[1].length + 1) + ' ' + bare) : '# ' + bare;
    editor.value = editor.value.slice(0, start) + next + editor.value.slice(end);
    editor.selectionStart = editor.selectionEnd = start + next.length;
    editor.dispatchEvent(new Event('input'));
    renderOutline();
    updateCaret();
}

function duplicateLine() {
    const { start, end } = Q.lineBounds(editor.value, editor.selectionStart);
    const line = editor.value.slice(start, end);
    editor.value = editor.value.slice(0, end) + '\n' + line + editor.value.slice(end);
    editor.selectionStart = editor.selectionEnd = end + 1 + line.length;
    editor.dispatchEvent(new Event('input'));
    updateCaret();
}

function insertAtCaret(text) {
    const at = editor.selectionStart;
    editor.value = editor.value.slice(0, at) + text + editor.value.slice(editor.selectionEnd);
    editor.selectionStart = editor.selectionEnd = at + text.length;
    editor.dispatchEvent(new Event('input'));
    updateCaret();
}

function insertToday() { insertAtCaret(Q.localDate()); }

function toggleTaskLine() {
    const r = Q.toggleTaskAt(editor.value, editor.selectionStart);
    if (!r || !r.changed) { fail('That line is not a task.'); return; }
    editor.value = r.text;
    editor.selectionStart = editor.selectionEnd = r.caret;
    editor.dispatchEvent(new Event('input'));
    renderPreview();
    updateCaret();
}

// Ctrl+Shift+<letter> is the QoL layer: the palette's commands, without the palette.
function applyFormat(ev) {
    switch (ev.key.toLowerCase()) {
        case 'b': wrapSelection('**', '**'); return true;
        case 'i': wrapSelection('*', '*'); return true;
        case 'c': wrapSelection('`', '`'); return true;
        case 'q': prefixLine('> '); return true;
        case 'l': prefixLine('- '); return true;
        case 'h': cycleHeading(); return true;
        case 'd': duplicateSelection(); return true;
        case 'j': insertToday(); return true;
        case 'f': openFind(); return true;
        case 'p': togglePin(); return true;
        case 'o': switchTab('outline'); return true;
        case 'k': openPalette(); return true;
        case 'm': toggleAutosave(); return true;
        case 'z': toggleZen(); return true;
        case 't': toggleTheme(); return true;
        case 'e': cycleEditorSize(1); return true;
        case 'w': cycleEditorSize(-1); return true;
        default: return false;
    }
}

function duplicateSelection() {
    if (state.canvas && S.drawing) {
        if (!S.drawing.duplicateSelected()) { fail('Select a node first.'); return; }
        touchCanvas();
        return;
    }
    if (state.file) duplicateLine();
    else fail('No note open.');
}

// ---------- visual table-cell editor ----------
// A textarea has no cells, so an overlay sits over the one the caret is in and
// writes raw Markdown back when you leave it. A hidden mirror of the editor
// (same font, padding, width) measures where that cell really is, wrapped
// lines and all.

let mirror;

function measureCell(cell) {
    const style = getComputedStyle(editor);
    mirror.style.font = style.font;
    mirror.style.padding = style.padding;
    mirror.style.width = `${editor.clientWidth}px`;
    mirror.style.transform = `translateY(${-editor.scrollTop}px)`;
    mirror.textContent = '';
    const lines = editor.value.split('\n');
    const lineStart = Q.lineBounds(editor.value, cell.start).start;
    for (let i = 0; i < cell.line; i++) {
        const row = el('div', 'mirror-line');
        if (i === cell.line - 1) {
            const from = cell.start - lineStart, to = cell.end - lineStart;
            row.appendChild(document.createTextNode(lines[i].slice(0, from)));
            const span = el('span', 'mirror-cell');
            span.textContent = lines[i].slice(from, to);
            row.appendChild(span);
            row.appendChild(document.createTextNode(lines[i].slice(to)));
        } else {
            row.textContent = lines[i];
        }
        mirror.appendChild(row);
    }
    const span = mirror.lastChild.querySelector('.mirror-cell');
    const r = span.getBoundingClientRect();
    const base = wrapper.getBoundingClientRect();
    return { left: r.left - base.left, top: r.top - base.top, width: r.width, height: r.height };
}

function openCellEditor() {
    if (state.canvas || !state.file) { notice('Open a note first.'); return; }
    const cell = Q.tableBlockAt(editor.value, editor.selectionStart);
    if (!cell) { notice('The cursor is not inside a table cell.'); return; }
    const box = measureCell(cell);
    cellEdit.value = cell.value;
    cellEdit.dataset.start = String(cell.start);
    cellEdit.dataset.end = String(cell.end);
    cellEdit.style.left = `${box.left}px`;
    cellEdit.style.top = `${box.top}px`;
    cellEdit.style.width = `${Math.max(120, box.width)}px`;
    cellEdit.style.minHeight = `${Math.max(26, box.height)}px`;
    cellEdit.classList.remove('hidden');
    cellEdit.focus();
    cellEdit.select();
}

function closeCellEditor(commit) {
    if (cellEdit.classList.contains('hidden')) return;
    const start = Number(cellEdit.dataset.start);
    const end = Number(cellEdit.dataset.end);
    cellEdit.classList.add('hidden');
    if (!commit) { editor.focus(); return; }
    if (editor.value.slice(start, end) === cellEdit.value) { editor.focus(); return; }
    editor.value = Q.replaceTableCell(editor.value, start, end, cellEdit.value);
    editor.selectionStart = editor.selectionEnd = start;
    editor.dispatchEvent(new Event('input'));   // autosave, preview, outline
    editor.focus();
}

// ---------- attachments ----------
// Pasting an image saves it beside the note and drops a ![](...) at the cursor.

const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;   // MAX_ATTACHMENT_BYTES in lib.rs

function fileToBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const text = String(reader.result);
            resolve(text.startsWith('base64,') ? text.slice(7) : text);
        };
        reader.onerror = () => reject(reader.error || new Error('Could not read that file'));
        reader.readAsDataURL(file);
    });
}

async function savePastedFile(file) {
    if (!/^image\//i.test(file.type || '')) { notice(`Skipped ${file.name}: not an image`); return; }
    if (file.size > MAX_ATTACHMENT_BYTES) {
        fail(`That image is ${Math.round(file.size / 1024)} KB (max 6 MB).`);
        return;
    }
    try {
        const hit = await invoke('save_attachment', {
            note: state.file, name: file.name || 'paste', data: await fileToBase64(file)
        });
        insertAtCaret(`![](${hit.rel})`);
        notice(`Attached ${hit.rel} (${Math.round(hit.bytes / 1024)} KB)`);
        renderPreview();
    } catch (e) { fail(e); }
}

// Values that need other modules, set once every module has loaded (main.js).
function setup() {
    suggest = el('div', 'suggest hidden');
    mirror = el('div', 'mirror');
}

// Wiring that touches the page, run by main.js once every module has loaded.
function init() {

    findInput.addEventListener('input', () => {
        clearTimeout(findTimer);
        findTimer = setTimeout(runFind, 120);
    });
    findInput.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        stepFind(ev.shiftKey ? -1 : 1);
    });
    replaceInput.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        replaceAllMatches();
    });
    $('find-next').onclick = () => stepFind(1);
    $('find-prev').onclick = () => stepFind(-1);
    $('find-close').onclick = hideFind;
    $('find-case').onclick = () => { $('find-case').classList.toggle('active'); runFind(); };
    $('replace-one').onclick = replaceCurrent;
    $('replace-all').onclick = replaceAllMatches;
    $('toggle-find').onclick = openFind;
    wrapper.appendChild(suggest);
    wrapper.appendChild(mirror);

    cellEdit.addEventListener('keydown', (ev) => {
        ev.stopPropagation();   // typing into a cell is not a keyboard shortcut
        if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); closeCellEditor(true); }
        if (ev.key === 'Escape') { ev.preventDefault(); closeCellEditor(false); }
    });
    cellEdit.addEventListener('blur', () => closeCellEditor(true));
    editor.addEventListener('click', () => {
        // Clicking inside a cell opens the editor over it; clicking outside one
        // leaves the plain text cursor alone.
        if (!cellEdit.classList.contains('hidden')) return;
        if (!Q.tableBlockAt(editor.value, editor.selectionStart)) return;
        openCellEditor();
    });

    // Plain text pastes keep the browser's default behaviour; files become assets.
    editor.addEventListener('paste', async (ev) => {
        const files = ev.clipboardData && ev.clipboardData.files;
        if (!files || !files.length) return;
        if (!state.file) { ev.preventDefault(); fail('Open a note before pasting an image.'); return; }
        ev.preventDefault();
        for (const file of files) await savePastedFile(file);
    });
}

export { findHits, findSel, findTimer, findOpts, openFind, hideFind, runFind, drawFindCount, highlightMatch,
    stepFind, replaceCurrent, replaceAllMatches, suggest, suggestHits, suggestKind, suggestSel, hideSuggestions,
    tagRequest, refreshSuggestions, acceptSuggestion, probe, drawSuggestions, suggestKey, wrapSelection, prefixLine,
    cycleHeading, duplicateLine, insertAtCaret, insertToday, toggleTaskLine, applyFormat, duplicateSelection,
    mirror, measureCell, openCellEditor, closeCellEditor, MAX_ATTACHMENT_BYTES, fileToBase64, savePastedFile, setup,
    init };
