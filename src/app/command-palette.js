// Zephyr — The command palette, the quick switcher and templates.
import * as Q from '../qol.js';
import { $, editor, palette, paletteInput, paletteList, switcher, switcherInput, switcherList, templateList,
    templateMenu } from './dom.js';
import { S, state, store } from './state.js';
import { cycleEditorSize, togglePin, toggleTheme, toggleZen } from './layout.js';
import { baseName, el, fail, icon, vaultBase, vaultSep } from './modals.js';
import { createNote, cycleTreeSort, deleteFlow, navigate, newNoteFlow, pickVault, startRename } from './sidebar.js';
import { requestClose, saveNow } from './editor.js';
import { toggleBoard, toggleGraph, togglePreview, toggleSplit, toggleTable } from './preview.js';
import { database, newCanvasFlow, shufflePalette, toggleCanvasSnap, toggleFolderColors, toggleGraphLabels,
    toggleGraphUnresolved } from './views.js';
import { switchTab } from './tabs.js';
import { cycleHeading, duplicateSelection, insertToday, openCellEditor, openFind, prefixLine, toggleTaskLine,
    wrapSelection } from './editing.js';
import { openSettings, resetFolderColors, toggleAutosave } from './settings.js';

// ---------- command palette ----------

let paletteHits = [], paletteSel = 0;

let COMMANDS;

function openPalette() {
    palette.classList.remove('hidden');
    paletteInput.value = '';
    paletteSel = 0;
    drawPalette();
    paletteInput.focus();
}

function hidePalette() {
    palette.classList.add('hidden');
    if (!editor.classList.contains('hidden')) editor.focus();
}

function drawPalette() {
    const q = paletteInput.value.trim();
    paletteHits = !q ? COMMANDS.slice() : COMMANDS
        .map(c => ({ c, hit: Q.fuzzy(q, c.label) }))
        .filter(x => x.hit)
        .sort((a, b) => b.hit.score - a.hit.score)
        .map(x => x.c);
    paletteSel = Math.min(paletteSel, Math.max(0, paletteHits.length - 1));
    paletteList.textContent = '';
    if (!paletteHits.length) paletteList.appendChild(el('div', 'empty-note', 'No command matches that'));
    paletteHits.forEach((c, i) => {
        const row = el('div', 'switch-item' + (i === paletteSel ? ' selected' : ''));
        row.appendChild(el('span', undefined, c.label));
        if (c.keys) row.appendChild(el('span', 'sub', c.keys));
        row.onclick = () => { paletteSel = i; acceptPalette(); };
        paletteList.appendChild(row);
    });
    // B120: enough presses of the arrow key put the selection below the
    // visible list; keep it in view.
    const sel = paletteList.querySelector('.switch-item.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
}

function acceptPalette() {
    const c = paletteHits[paletteSel];
    hidePalette();
    if (!c) return;
    try { c.run(); } catch (e) { fail(e); }
}
let switcherHits = [];

function fuzzy(query, text) {
    const q = query.toLowerCase(), t = text.toLowerCase();
    if (!q) return { score: 1, marks: [] };
    const direct = t.indexOf(q);
    if (direct >= 0) return { score: 1000 - direct, marks: [] };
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

function openSwitcher() {
    if (!state.index) { fail('Open a vault first (Ctrl+O).'); return; }
    switcher.classList.remove('hidden');
    switcherInput.value = '';
    S.switcherSel = 0;
    filterSwitcher('');
    switcherInput.focus();
}

function filterSwitcher(query) {
    const pinned = Q.pins(store, state.root);
    const recent = Q.recentPaths(store, state.root);
    const scored = [];
    for (const f of state.index.files) {
        const name = baseName(f.name);
        const hit = fuzzy(query, name);
        if (!hit) continue;
        // Word count is a mild tie-break; pinned notes lead and recently opened
        // ones beat everything else.
        const rank = recent.indexOf(f.path);
        scored.push({
            path: f.path, name, words: f.words, pinned: pinned.has(f.path), marks: hit.marks,
            score: hit.score + f.words * 0.01 + (pinned.has(f.path) ? 3000 : 0) + (rank >= 0 ? 200 - rank * 8 : 0)
        });
    }
    scored.sort((a, b) => b.score - a.score);
    switcherHits = scored.slice(0, 40);
    S.switcherSel = 0;
    drawSwitcher(query);
}

function drawSwitcher(query) {
    switcherList.textContent = '';
    if (!switcherHits.length) { switcherList.appendChild(el('div', 'empty-note', 'No matching notes')); return; }
    switcherHits.forEach((hit, i) => {
        const row = el('div', 'switch-item' + (i === S.switcherSel ? ' selected' : ''));
        const label = el('span');
        if (query && hit.marks.length) {
            let last = 0;
            for (const m of hit.marks) {
                label.appendChild(document.createTextNode(hit.name.slice(last, m)));
                label.appendChild(el('mark', undefined, hit.name[m]));
                last = m + 1;
            }
            label.appendChild(document.createTextNode(hit.name.slice(last)));
        } else {
            label.textContent = hit.name;
        }
        row.appendChild(label);
        if (hit.pinned) row.appendChild(el('span', 'pin', '●'));
        row.appendChild(el('span', 'sub', `${hit.words} words`));
        row.onclick = () => {
            switcher.classList.add('hidden');
            // B117: the note takes the focus, so typing continues in it.
            navigate(hit.path).then((ok) => { if (ok && !editor.classList.contains('hidden')) editor.focus(); });
        };
        switcherList.appendChild(row);
    });
    // B120: keep the selection in view (same rule as the palette).
    const sel = switcherList.querySelector('.switch-item.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
}

function switcherEnter() {
    const hit = switcherHits[S.switcherSel];
    switcher.classList.add('hidden');
    // B117: the note takes the focus, so typing continues in it.
    if (hit) navigate(hit.path).then((ok) => { if (ok && !editor.classList.contains('hidden')) editor.focus(); });
}

// ---------- templates ----------

const TEMPLATES = [
    {
        id: 'daily', label: 'Daily note',
        name: () => Q.localDate(),
        body: () => {
            const day = Q.localDate();
            const pretty = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
            return `---\ndate: ${day}\ntags: daily\n---\n\n# ${pretty}\n\n## Focus\n\n- [ ] \n\n## Notes\n\n## Log\n\n`;
        }
    },
    {
        id: 'meeting', label: 'Meeting',
        name: () => `Meeting ${Q.localDate()}`,
        body: () => `# Meeting — ${new Date().toLocaleDateString()}\n\n**Attendees:**\n\n**Decisions:**\n\n- \n\n**Action items:**\n\n- [ ] Owner: — Due: —\n`
    },
    {
        id: 'tasks', label: 'Task list',
        name: () => 'Tasks',
        body: () => `# Tasks\n\n## Today\n\n- [ ] \n\n## Later\n\n- [ ] \n\n## Done\n\n- [x] \n`
    },
    {
        id: 'reading', label: 'Reading notes',
        name: () => 'Reading — Untitled',
        body: () => `---\ntype: reading\nstatus: in progress\n---\n\n# Reading: Untitled\n\n**Author:**\n**Started:** ${Q.localDate()}\n\n## Highlights\n\n> \n\n## Takeaways\n\n- \n`
    },
    {
        id: 'diagram', label: 'Diagram note',
        name: () => 'Diagram',
        body: () => '# Diagram\n\n' + '```mermaid\n' + 'graph TD\n' + '  Start[Start] --> Decide{Decide?}\n' + '  Decide -->|yes| Ship([Ship])\n' + '  Decide -->|no| Rework\n' + '  Rework --> Decide\n' + '```\n'
    },
    {
        id: 'formula', label: 'Formula note',
        name: () => 'Formula',
        body: () => '# Formula\n\nInline math: $E = mc^2$, and $\\frac{a}{b} \\le \\sqrt{c}$.\n\n$$\n\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$\n'
    },
    {
        id: 'blank', label: 'Blank note',
        name: () => `Note ${Date.now() % 10000}`,
        body: () => ''
    }
];

function openTemplates() {
    // Opening the menu starts the pick fresh; a redraw inside the menu (the
    // arrow keys) keeps the choice.
    if (templateMenu.classList.contains('hidden')) S.templateSel = 0;
    templateMenu.classList.remove('hidden');
    templateList.textContent = '';
    TEMPLATES.forEach((t, i) => {
        const row = el('div', 'switch-item' + (i === S.templateSel ? ' selected' : ''));
        row.appendChild(icon('i-template'));
        row.appendChild(el('span', undefined, t.label));
        row.onclick = () => useTemplate(t);
        templateList.appendChild(row);
    });
    // B120: the same rule as the palette, though seven rows never overflow.
    const sel = templateList.querySelector('.switch-item.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
    templateMenu.focus();
}

async function useTemplate(t) {
    templateMenu.classList.add('hidden');
    const name = t.name();
    // B123: the guide says Ctrl+T then Enter each morning; the second time
    // that day the note exists, and the point is to open it, not to meet
    // "File already exists".
    const target = state.root && state.index ? vaultBase() + vaultSep() + `${name}.md` : null;
    if (target && state.index.files.some((f) => f.path === target)) {
        await navigate(target);
        return;
    }
    await createNote(name, t.body());
}

// Values that need other modules, set once every module has loaded (main.js).
function setup() {
    COMMANDS = [
        { label: 'New note', keys: 'Ctrl+N', run: newNoteFlow },
        { label: 'New canvas', keys: 'Ctrl+D', run: newCanvasFlow },
        { label: 'New note from template', keys: 'Ctrl+T', run: openTemplates },
        { label: 'Open vault folder', keys: 'Ctrl+O', run: pickVault },
        { label: 'Quick switcher', keys: 'Ctrl+K', run: openSwitcher },
        { label: 'Save now', keys: 'Ctrl+S', run: saveNow },
        { label: 'Preview', keys: 'Ctrl+P', run: togglePreview },
        { label: 'Split editor and preview', keys: 'Ctrl+E', run: toggleSplit },
        { label: 'Graph view', keys: 'Ctrl+G', run: toggleGraph },
        { label: 'Frame the graph', keys: '0 in graph', run: () => S.graph && S.graph.fit() },
        { label: 'Database view of this folder', keys: 'Ctrl+Shift+V', run: toggleTable },
        { label: 'Kanban board of every task', keys: 'Ctrl+Shift+G', run: toggleBoard },
        { label: 'Edit the table cell under the cursor', keys: 'Ctrl+Shift+A', run: openCellEditor },
        { label: 'Reload the database view', keys: '', run: () => database.reload(true) },
        { label: 'Outline of this note', keys: 'Ctrl+Shift+O', run: () => switchTab('outline') },
        { label: 'Tasks panel', keys: 'Alt+2', run: () => switchTab('tasks') },
        { label: 'Tags panel', keys: 'Alt+3', run: () => switchTab('tags') },
        { label: 'Links panel', keys: 'Alt+1', run: () => switchTab('links') },
        { label: 'Find and replace in this note', keys: 'Ctrl+Shift+F', run: openFind },
        { label: 'Pin or unpin this note', keys: 'Ctrl+Shift+P', run: togglePin },
        { label: 'Rename this note', keys: 'Ctrl+R', run: startRename },
        { label: 'Move this note to the trash', keys: '', run: deleteFlow },
        { label: 'Close Zephyr', keys: 'Ctrl+Shift+X', run: requestClose },
        { label: 'Cycle theme: dark → void → light', keys: 'Ctrl+Shift+T', run: toggleTheme },
        { label: 'Zen mode', keys: 'Ctrl+Shift+Z', run: toggleZen },
        { label: 'Larger text', keys: 'Ctrl+Shift+E', run: () => cycleEditorSize(1) },
        { label: 'Smaller text', keys: 'Ctrl+Shift+W', run: () => cycleEditorSize(-1) },
        { label: 'Toggle autosave', keys: 'Ctrl+Shift+M', run: toggleAutosave },
        { label: 'Bold selection', keys: 'Ctrl+Shift+B', run: () => wrapSelection('**', '**') },
        { label: 'Italic selection', keys: 'Ctrl+Shift+I', run: () => wrapSelection('*', '*') },
        { label: 'Inline code', keys: 'Ctrl+Shift+C', run: () => wrapSelection('`', '`') },
        { label: 'Quote this line', keys: 'Ctrl+Shift+Q', run: () => prefixLine('> ') },
        { label: 'Make this line a list item', keys: 'Ctrl+Shift+L', run: () => prefixLine('- ') },
        { label: 'Cycle heading level', keys: 'Ctrl+Shift+H', run: cycleHeading },
        { label: 'Tick or untick this task', keys: 'Ctrl+Enter', run: toggleTaskLine },
        { label: 'Duplicate line or node', keys: 'Ctrl+Shift+D', run: duplicateSelection },
        { label: 'Insert today’s date', keys: 'Ctrl+Shift+J', run: insertToday },
        { label: 'Settings', keys: 'Ctrl+Shift+S', run: openSettings },
        { label: 'Sort the file tree', run: cycleTreeSort },
        { label: 'Collapse or expand every folder', run: () => $('tree-collapse').click() },
        { label: 'Toggle graph labels', keys: 'L in graph', run: toggleGraphLabels },
        { label: 'Show unresolved links in the graph', keys: 'U in graph', run: toggleGraphUnresolved },
        { label: 'Colour graph nodes by folder', keys: 'C in graph', run: toggleFolderColors },
        { label: 'Shuffle the automatic folder colours', run: shufflePalette },
        { label: 'Reset the folder colours you picked', run: resetFolderColors },
        { label: 'Filter the graph by tag', keys: 'T in graph', run: () => $('graph-tag').click() },
        { label: 'Toggle canvas grid snap', run: toggleCanvasSnap },
        { label: 'Colour the selected node or link', run: () => $('canvas-color').click() },
        { label: 'Link the selected node to a note', run: () => $('canvas-link').click() }
    ];
}

// Wiring that touches the page, run by main.js once every module has loaded.
function init() {

    paletteInput.addEventListener('input', () => { paletteSel = 0; drawPalette(); });
    paletteInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); hidePalette(); return; }
        if (ev.key === 'Enter') { ev.preventDefault(); acceptPalette(); return; }
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            paletteSel = Math.min(paletteHits.length - 1, paletteSel + 1);
            drawPalette();
        }
        if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            paletteSel = Math.max(0, paletteSel - 1);
            drawPalette();
        }
    });
}

export { paletteHits, paletteSel, COMMANDS, openPalette, hidePalette, drawPalette, acceptPalette, switcherHits,
    fuzzy, openSwitcher, filterSwitcher, drawSwitcher, switcherEnter, TEMPLATES, openTemplates, useTemplate, setup,
    init };
