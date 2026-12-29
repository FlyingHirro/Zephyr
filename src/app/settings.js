// Zephyr — The settings dialog and the preferences it edits.
import * as Q from '../qol.js';
import * as docs from '../core/documents.js';
import { $, invoke, settingsBody, settingsOverlay } from './dom.js';
import { prefs, S, state, store } from './state.js';
import { applyChrome, cycleEditorSize, setPanelWidth, toggleZen } from './layout.js';
import { baseName, comparePane, el, fail, modalChoice, notice } from './modals.js';
import { folderOf, renderTree } from './sidebar.js';
import { refreshSaveBadge, saveDocument } from './editor.js';
import { renderGraph, shufflePalette, toggleCanvasSnap, toggleFolderColors, toggleGraphLabels,
    toggleGraphUnresolved } from './views.js';
import { renderTasks } from './tabs.js';
import { hideSuggestions, refreshSuggestions } from './editing.js';
import { openTrash } from './trash.js';

// Turning autosave off remembers the delay, so switching it back on returns
// to the delay you had chosen instead of a flat 700 ms.
let autosaveMemory;

// Autosave is a preference about timing, never a document state: turning it off
// keeps every draft, turning it on re-arms one pending write per document.
function applyAutosave() {
    for (const session of docs.list()) {
        docs.clearFlush(session);
        if (prefs.autosaveMs > 0 && session.dirty && !session.readOnly) {
            docs.armAutosave(session, () => saveDocument(session), prefs.autosaveMs);
        }
    }
    refreshSaveBadge();
    notice(prefs.autosaveMs ? `autosave ${prefs.autosaveMs}ms` : 'autosave off — Ctrl+S saves');
    if (settingsOpen()) renderSettings();
}

function toggleAutosave() {
    if (prefs.autosaveMs) { autosaveMemory = prefs.autosaveMs; prefs.autosaveMs = 0; }
    else prefs.autosaveMs = autosaveMemory || 700;
    Q.savePrefs(store, prefs);
    applyAutosave();
}

function settingsOpen() { return !settingsOverlay.classList.contains('hidden'); }
// ---------- settings ----------

// Everything the removed chips used to do, plus the things that never had a
// button: folder colours, the palette, suggestion popups, the autosave delay.
// There is no Apply button — a change lands the moment you make it.
function chip(text, active, onclick, title) {
    const b = el('button', 'chip-btn' + (active ? ' active' : ''), text);
    if (title) b.title = title;
    b.onclick = onclick;
    return b;
}

function settingRow(label, hint, control) {
    const line = el('div', 'settings-row');
    const head = el('div', 'settings-label');
    head.appendChild(el('span', undefined, label));
    if (hint) head.appendChild(el('span', 'settings-hint', hint));
    line.appendChild(head);
    line.appendChild(control);
    return line;
}

function settingActions(...buttons) {
    const acts = el('div', 'settings-actions');
    for (const b of buttons) acts.appendChild(b);
    return acts;
}

function settingPick(label, hint, options, current, choose) {
    const sel = el('select', 'settings-select');
    for (const [value, text] of options) {
        const opt = el('option', undefined, text);
        opt.value = value;
        if (String(value) === String(current)) opt.selected = true;
        sel.appendChild(opt);
    }
    sel.onchange = () => choose(sel.value);
    return settingRow(label, hint, sel);
}

function folderColourSection(chosen) {
    const sec = el('div', 'settings-section');
    sec.appendChild(el('div', 'section-label', 'Folder colours · graph'));
    if (!state.index) { sec.appendChild(el('div', 'empty-note', 'Open a vault to name its folders.')); return sec; }
    const folders = Q.folderList(state.index.files.map((f) => ({ folder: folderOf(f.path) })));
    if (!folders.length) { sec.appendChild(el('div', 'empty-note', 'Every note sits in the vault root.')); return sec; }
    for (const folder of folders) {
        const color = Q.folderColorFor(folder, chosen, prefs.paletteSeed);
        const line = el('div', 'settings-row colour-row');
        const head = el('div', 'settings-label');
        const swatch = el('span', 'swatch');
        swatch.style.background = color;
        head.appendChild(swatch);
        head.appendChild(el('span', undefined, folder ? folder.replace(/\//g, ' / ') : 'vault root'));
        head.appendChild(el('span', 'settings-hint', chosen[folder] ? 'your colour' : 'automatic'));
        line.appendChild(head);
        const pick = el('input');
        pick.type = 'color';
        pick.className = 'swatch-input';
        pick.value = color;
        pick.title = 'Pick a colour for this folder';
        pick.oninput = () => {
            Q.setFolderColor(store, state.root, folder, pick.value);
            renderGraph();
            renderTree();
        };
        line.appendChild(settingActions(
            pick,
            chip('reset', false, () => {
                Q.clearFolderColor(store, state.root, folder);
                renderGraph();
                renderTree();
                renderSettings();
            }, 'Give this folder back to its automatic colour')
        ));
        sec.appendChild(line);
    }
    sec.appendChild(settingRow('Automatic colours', 'unpicked folders get a hue from their name',
        settingActions(
            chip('shuffle', false, shufflePalette, 'Give every unpicked folder a new hue'),
            chip('reset all', false, resetFolderColors, 'Drop every colour you picked')
        )));
    return sec;
}

function renderSettings() {
    const chosen = Q.folderColors(store, state.root);
    settingsBody.textContent = '';

    const look = el('div', 'settings-section');
    look.appendChild(el('div', 'section-label', 'Appearance'));
    look.appendChild(settingPick('Theme', 'Ctrl+Shift+T cycles',
        Q.THEMES.map((t) => [t, t]), prefs.theme,
        (v) => { prefs.theme = v; applyChrome(); }));
    look.appendChild(settingRow('Zen mode', 'Ctrl+Shift+Z · Esc',
        chip(prefs.zen ? 'on' : 'off', !!prefs.zen, toggleZen, 'Just the note, nothing else')));
    look.appendChild(settingRow('Editor text', `${prefs.editorSize}px`,
        settingActions(
            chip('smaller', false, () => cycleEditorSize(-1), 'Ctrl+Shift+W'),
            chip('larger', false, () => cycleEditorSize(1), 'Ctrl+Shift+E')
        )));
    for (const [label, which] of [['Sidebar width', 'sidebar'], ['Side panel width', 'panel']]) {
        const lim = Q.PANEL_LIMITS[which];
        look.appendChild(settingRow(label, `${Q.panelWidth(prefs, which)}px · drag the hairline between the bars`,
            settingActions(
                chip('narrower', false, () => setPanelWidth(which, Q.panelWidth(prefs, which) - 24, true), `Down to ${lim.min}px`),
                chip('wider', false, () => setPanelWidth(which, Q.panelWidth(prefs, which) + 24, true), `Up to ${lim.max}px`),
                chip('reset', false, () => setPanelWidth(which, lim.default, true), `Back to ${lim.default}px`)
            )));
    }

    const editing = el('div', 'settings-section');
    editing.appendChild(el('div', 'section-label', 'Editing'));
    editing.appendChild(settingPick('Autosave', 'notes and canvases · Ctrl+Shift+M toggles it',
        [['0', 'off — Ctrl+S only'], ['400', '400 ms'], ['700', '700 ms'], ['1500', '1.5 s'], ['3000', '3 s']],
        prefs.autosaveMs, (v) => {
            prefs.autosaveMs = Number(v);
            if (prefs.autosaveMs) autosaveMemory = prefs.autosaveMs;
            Q.savePrefs(store, prefs);
            applyAutosave();
        }));
    editing.appendChild(settingRow('Link and tag suggestions', 'while typing [[ or #',
        chip(prefs.suggest ? 'on' : 'off', prefs.suggest, toggleSuggest, 'Note and tag names under the caret')));
    editing.appendChild(settingPick('Tasks panel shows', 'Alt+2',
        // 'open', not 'undone': the task filter and the panel chips know 'open'.
        [['all', 'every open task'], ['note', 'this note only'], ['done', 'finished tasks'], ['open', 'unfinished tasks']],
        prefs.taskMode, (v) => {
            prefs.taskMode = v;
            Q.savePrefs(store, prefs);
            renderTasks();
            renderSettings();
        }));

    const vault = el('div', 'settings-section');
    vault.appendChild(el('div', 'section-label', 'Vault'));
    vault.appendChild(settingPick('File tree order', 'folder heads stay alphabetical',
        [['name', 'name'], ['mtime', 'last modified'], ['words', 'word count'], ['recent', 'recently opened']],
        prefs.treeSort, (v) => {
            prefs.treeSort = v;
            Q.savePrefs(store, prefs);
            renderTree();
            renderSettings();
        }));
    vault.appendChild(settingRow('Folded folders', `${prefs.collapsed.length} of them`,
        chip(prefs.collapsed.length ? 'unfold all' : 'fold all', !!prefs.collapsed.length,
            () => $('tree-collapse').click(), 'A folder head folds just itself')));
    vault.appendChild(settingRow('Colour nodes by folder', 'c in the graph',
        chip(prefs.graphFolderColors ? 'on' : 'off', prefs.graphFolderColors, toggleFolderColors,
            'One colour per folder, with a legend beside the graph')));
    vault.appendChild(folderColourSection(chosen));
    vault.appendChild(keptSection());

    const panes = el('div', 'settings-section');
    panes.appendChild(el('div', 'section-label', 'Graph and canvas'));
    panes.appendChild(settingRow('Label every node', 'l in the graph',
        chip(prefs.graphLabels ? 'on' : 'off', prefs.graphLabels, toggleGraphLabels,
            'Off: only the node you are looking at')));
    panes.appendChild(settingRow('Unresolved links', 'u in the graph',
        chip(prefs.graphUnresolved ? 'shown' : 'hidden', prefs.graphUnresolved, toggleGraphUnresolved,
            'Ghost nodes for notes nobody has written yet')));
    panes.appendChild(settingRow('Canvas grid snap', '40px grid',
        chip(prefs.canvasSnap ? 'on' : 'off', prefs.canvasSnap, toggleCanvasSnap,
            'Align drags and new nodes')));

    settingsBody.appendChild(look);
    settingsBody.appendChild(editing);
    settingsBody.appendChild(vault);
    settingsBody.appendChild(panes);
}

function openSettings() {
    renderSettings();
    settingsOverlay.classList.remove('hidden');
    loadKept();
}

function hideSettings() { settingsOverlay.classList.add('hidden'); }

function toggleSuggest() {
    prefs.suggest = !prefs.suggest;
    Q.savePrefs(store, prefs);
    hideSuggestions();
    if (prefs.suggest) refreshSuggestions();
    if (settingsOpen()) renderSettings();
}

// Where the kept files live, and how to get rid of them or compare them.
async function loadKept() {
    if (!state.root) { S.keptDrafts = []; return; }
    try { S.keptDrafts = await invoke('journal_list'); } catch (_) { S.keptDrafts = []; }
    if (settingsOpen()) renderSettings();
}

async function compareKept(entry) {
    let disk = null;
    try { disk = await invoke('read_file', { path: entry.path }); } catch (_) { disk = null; }
    const body = el('div', 'compare');
    body.appendChild(comparePane('Kept draft', entry.content,
        `${entry.message} · ${new Date(entry.saved_ms).toLocaleString()}`));
    body.appendChild(comparePane('On disk', disk ? disk.content : null, disk ? disk.revision : 'no file'));
    await modalChoice('Kept draft', body, [{ kind: 'back', label: 'Back' }]);
}

function keptSection() {
    const sec = el('div', 'settings-section');
    sec.appendChild(el('div', 'section-label', 'Kept files'));
    sec.appendChild(el('div', 'empty-note',
        'A save that could not land is journaled under .zephyr-journal/; a deleted note moves to .trash/. Nothing is deleted outright.'));
    if (!S.keptDrafts.length) sec.appendChild(el('div', 'empty-note', 'No kept drafts right now.'));
    for (const entry of S.keptDrafts) {
        const line = el('div', 'settings-row');
        const head = el('div', 'settings-label');
        head.appendChild(el('span', undefined, baseName(entry.path)));
        head.appendChild(el('span', 'settings-hint',
            `${entry.message} · ${new Date(entry.saved_ms).toLocaleString()}`));
        line.appendChild(head);
        line.appendChild(settingActions(
            chip('compare', false, () => compareKept(entry), 'Show the kept draft beside the file on disk'),
            chip('discard', false, async () => {
                await invoke('journal_discard', { path: entry.path }).catch(fail);
                await loadKept();
            }, 'Throw this kept draft away')
        ));
        sec.appendChild(line);
    }
    sec.appendChild(settingRow('Kept drafts', `${S.keptDrafts.length} journaled`,
        chip('reload', false, loadKept, 'Ask the backend what it is holding')));
    sec.appendChild(settingRow('Trash', 'deleted notes, ready to go back',
        chip('open', false, () => { hideSettings(); openTrash(); }, 'See what was deleted and restore it')));
    return sec;
}

function resetFolderColors() {
    if (!state.root) { fail('Open a vault first.'); return; }
    Q.resetFolderColors(store, state.root);
    renderGraph();
    renderTree();
    if (settingsOpen()) renderSettings();
}

// Values that need other modules, set once every module has loaded (main.js).
function setup() {
    autosaveMemory = prefs.autosaveMs || 700;
}

export { autosaveMemory, applyAutosave, toggleAutosave, settingsOpen, chip, settingRow, settingActions, settingPick,
    folderColourSection, renderSettings, openSettings, hideSettings, toggleSuggest, loadKept, compareKept,
    keptSection, resetFolderColors, setup };
