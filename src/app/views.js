// Zephyr — The graph, canvas, database and board views, and the chips that drive them.
import * as Q from '../qol.js';
import * as GraphView from '../graph.js';
import * as CanvasView from '../canvas.js';
import * as Ipc from '../core/ipc.js';
import * as docs from '../core/documents.js';
import * as KanbanView from '../views/kanban.js';
import * as DatabaseView from '../views/database.js';
import { $, boardView, diskBadge, drawingCanvas, graphCanvas, invoke, tableView, TAURI } from './dom.js';
import { LIST_PAGE, prefs, S, state, store } from './state.js';
import { graphSim, transport } from './ipc.js';
import { saveSession, togglePin, toggleZen } from './layout.js';
import { ask, askText, baseName, el, fail, notice, relPath, vaultBase, vaultSep } from './modals.js';
import { createNote, folderOf, navigate, refresh, renderTree } from './sidebar.js';
import { refreshSaveBadge, resolveConflict, saveDocument, scrollEditorToLine, updateEditorStats } from './editor.js';
import { applyView, pickNote, renderLinks, resolveLink } from './preview.js';
import { editTask, switchTab } from './tabs.js';
import { duplicateSelection } from './editing.js';
import { renderSettings, settingsOpen } from './settings.js';
import { wideChip } from './events.js';

// ---------- graph ----------

// The graph is drawn only while it is on screen. Anything that changes its
// data while it is hidden just marks it stale; opening it draws once from the
// current index, and leaving it stops the layout here and in Rust.
let graphStale = true;
// B134 stage 2: a fetch is in flight, and the graph view's resume is waiting
// for the draw that follows it.
let graphPendingDraw = false;
let graphResumeLater = false;

// B134 stage 2: showing the graph view resumes its layout - unless the edges
// are on their way, in which case the resume waits for the draw: resume
// re-seeds the layout the backend forgot, and a seed over data that is about
// to be replaced is work thrown away - and a second seed the tests count.
function resumeGraph() {
    if (!S.graph) return;
    if (graphPendingDraw) { graphResumeLater = true; return; }
    S.graph.resume();
}
function renderGraph() {
    if (state.view !== 'graph') { graphStale = true; return; }
    graphStale = false;
    if (!S.graph) S.graph = GraphView.create(graphCanvas, (node) => {
        // Double-clicking a node leaves graph view and opens the note behind it;
        // a single click only focuses it, so a browse does not leave the graph.
        if (state.view === 'graph') state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
        applyView();
        if (node.path) navigate(node.path);
        else createNote(node.name);
    }, TAURI ? graphSim : null);
    if (S.graphTag && state.index && !state.index.tags.some(t => Q.tagMatches(t.tag, S.graphTag))) S.graphTag = null;
    if (!state.index || !state.index.nodes.length) {
        S.graph.setData([], [], null);
        applyView();
        return;
    }
    // B134 stage 2: the graph's edges arrive on demand - the refresh no
    // longer carries them. The draw waits for the fetch; a view change
    // during it leaves the draw to nobody. The resume waits for the draw
    // too (resumeGraph defers it), so the layout seeds once, over the data
    // that will actually be drawn.
    graphPendingDraw = true;
    graphEdges().then((edges) => {
        graphPendingDraw = false;
        if (state.view !== 'graph') { graphResumeLater = false; return; }
        drawGraph(edges);
        if (graphResumeLater) {
            graphResumeLater = false;
            if (S.graph) S.graph.resume();
        }
    });
}

// B134 stage 2: the graph's edges, fetched on demand and cached against the
// vault and the index generation, so a refreshed index re-fetches the next
// time the graph draws and a new vault never sees the old one's edges.
let graphEdgesCache = null;
let graphEdgesKey = '';
let graphEdgesPending = null;
let graphEdgesPendingKey = '';
function graphEdges() {
    const key = state.root && state.index ? `${state.root}:${state.index.generation}` : '';
    if (graphEdgesCache && graphEdgesKey === key) return Promise.resolve(graphEdgesCache);
    if (graphEdgesPending && graphEdgesPendingKey === key) return graphEdgesPending;
    graphEdgesPendingKey = key;
    graphEdgesPending = invoke('graph_edges', { root: state.root })
        .then((edges) => {
            graphEdgesCache = edges || [];
            graphEdgesKey = key;
            graphEdgesPending = null;
            return graphEdgesCache;
        })
        .catch(() => { graphEdgesPending = null; return []; });
    return graphEdgesPending;
}

// B134 stage 2: what drawGraph last drew, so a render over unchanged data
// re-applies the options without seeding the layout a second time.
let drawnKey = '';
let drawnEdges = null;

function drawGraph(edges) {
    // A second render over the same data - a refresh landing while the graph
    // is open, two view switches in one burst - re-applies the options but
    // must not seed again: the seed counter is a promise these tests keep,
    // and a layout that re-seeds on every render scatters itself (the same
    // reason a refresh nudges positions instead of resetting them).
    const key = `${state.root}|${state.index.generation}|${S.graphTag}|${prefs.graphUnresolved}`;
    const fresh = !(drawnKey === key && drawnEdges === edges);
    if (fresh) {
        drawnKey = key;
        drawnEdges = edges;
        const subset = Q.graphSubset({ ...state.index, edges }, { tag: S.graphTag, showUnresolved: prefs.graphUnresolved });
        const words = new Map(state.index.files.map(f => [f.path, f.words]));
        const chosen = Q.folderColors(store, state.root);
        const nodes = subset.nodes.map((n) => {
            const folder = n.resolved ? folderOf(n.id) : '';
            return {
                id: n.id,
                name: n.name,
                degree: n.degree,
                path: n.resolved ? n.id : null,
                unresolved: !n.resolved,
                words: words.get(n.id) || 0,
                folder,
                // One colour per folder: what you picked, else a hue from its name.
                color: prefs.graphFolderColors ? Q.folderColorFor(folder, chosen, prefs.paletteSeed) : null
            };
        });
        S.graph.setData(nodes, subset.edges, state.file);
    }
    S.graph.setOptions({
        labels: prefs.graphLabels,
        tooltip: true,
        folderColors: prefs.graphFolderColors,
        legend: prefs.graphFolderColors
    });
    S.graph.setTheme(Q.graphPalette(prefs.theme));
    $('graph-tag').textContent = S.graphTag ? `tag: ${S.graphTag}` : 'tag: all';
}

// ---------- canvas ----------

function touchCanvas() {
    const session = docs.current(state.file);
    if (!session || session.readOnly) { notice('That board is read-only: Zephyr will not write it'); return; }
    state.canvas = S.drawing.getData();
    docs.touch(session, state.canvas);
    refreshSaveBadge();
    docs.armAutosave(session, () => saveDocument(session), prefs.autosaveMs);
    updateEditorStats();
    renderLinks();
}

function ensureDrawing() {
    if (!S.drawing) {
        S.drawing = CanvasView.create(drawingCanvas, {
            onChange: touchCanvas,
            onAdd: (x, y) => ask('New node', '', 'Add').then((text) => {
                if (text === null) return;
                S.drawing.addNode(x, y, text);
                touchCanvas();
            }),
            // B90: a card's text holds whole lines — a single-line input
            // stripped them — and an unchanged Save must not rewrite the file.
            onEdit: (node) => askText('Edit node', node.text, 'Save').then((text) => {
                if (text === null || text === node.text) return;
                node.text = text;
                S.drawing.redraw();
                touchCanvas();
            }),
            onOpen: (target) => {
                const text = String(target);
                if (/^(https?:|mailto:)/i.test(text)) { invoke('open_external', { url: text }).catch(fail); return; }
                const hit = resolveLink(text);
                if (!hit.path) { fail(`No note named ${text} in this vault.`); return; }
                pickNote(text, hit.candidates).then((path) => { if (path) navigate(path); });
            },
            onLabel: (edge) => ask('Edge label', edge.label || '', 'Save').then((text) => {
                if (text === null) return;
                edge.label = text.trim();
                S.drawing.redraw();
                touchCanvas();
            }),
            onReadOnly: () => notice('That board is read-only: Zephyr will not write it')
        });
    }
    S.drawing.setSnap(prefs.canvasSnap);
    S.drawing.setTheme(Q.canvasPalette(prefs.theme));
    return S.drawing;
}

// A canvas is opened by the same navigate() as a note: applyDocument() hands the
// document to the drawing view, and saving goes through the engine like any save.

async function newCanvasFlow() {
    if (!state.root) { fail('Open a vault first (Ctrl+O).'); return; }
    const name = await ask('New canvas', 'Untitled');
    if (name === null) return;
    const parts = String(name).split(/[\\/]/).map(s => s.trim().replace(/[:*?"<>|]/g, '').trim()).filter(Boolean);
    if (!parts.length) { fail('That name is not usable.'); return; }
    const path = vaultBase() + vaultSep() + parts.join(vaultSep()) + '.canvas';
    const starter = {
        nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 240, height: 60, text: parts[parts.length - 1] }],
        edges: []
    };
    try {
        // Exclusive create: an existing board is reported, never replaced.
        await invoke('create_file', { path, content: JSON.stringify(starter) });
    } catch (e) { fail(e); return; }
    await refresh(true);
    await navigate(path);
}

// ---------- chips that drive the canvas and the graph ----------

const CANVAS_COLORS = Object.keys(CanvasView.palette);

function toggleCanvasSnap() {
    prefs.canvasSnap = !prefs.canvasSnap;
    Q.savePrefs(store, prefs);
    if (S.drawing) S.drawing.setSnap(prefs.canvasSnap);
    if (settingsOpen()) renderSettings();
};

function toggleGraphLabels() {
    prefs.graphLabels = !prefs.graphLabels;
    Q.savePrefs(store, prefs);
    if (S.graph) S.graph.setOptions({ labels: prefs.graphLabels });
    if (settingsOpen()) renderSettings();
}
function toggleGraphUnresolved() {
    prefs.graphUnresolved = !prefs.graphUnresolved;
    Q.savePrefs(store, prefs);
    renderGraph();
    if (settingsOpen()) renderSettings();
}
function toggleFolderColors() {
    prefs.graphFolderColors = !prefs.graphFolderColors;
    Q.savePrefs(store, prefs);
    renderGraph();
    renderTree();
    if (settingsOpen()) renderSettings();
}
// Rotating the wheel re-colours every folder that has no colour of its own.
function shufflePalette() {
    prefs.paletteSeed = (prefs.paletteSeed + 1) % 360;
    Q.savePrefs(store, prefs);
    renderGraph();
    renderTree();
    if (settingsOpen()) renderSettings();
}

function chipButton(label, active, onClick, title) {
    const chip = el('button', 'chip-btn' + (active ? ' active' : ''), label);
    if (title) chip.title = title;
    chip.onclick = (ev) => { ev.stopPropagation(); onClick(); };
    return chip;
}

// A row opens its note through the shared transition, and the editor is shown
// when it lands. The table keeps its folder, filter and sort in `state`, so
// coming back to it finds the same view.
async function openFromTable(path) {
    const ok = await navigate(path);
    if (!ok) return;
    state.view = 'edit';
    state.prevView = 'edit';
    applyView();
    saveSession();
}

// ---------- database view ----------
// Frontmatter keys become columns. The rows come from Rust (get_folder_metadata),
// cached against the index scan, so this is a view over data, not a second parser.

// The table itself is src/views/database.js; this side owns what opening a
// row means.
let database;
const renderTable = () => database.render();
const invalidateMeta = () => database.invalidate();

// ---------- Kanban hub ----------
// Columns come from the 📅 date on each task. Dragging a card runs the same
// single task operation: marker, date token, or both, against a row the index
// reported and a revision just read from disk.

// The local calendar day (Q.localDate), never toISOString(): that is UTC, and
// a day off for anyone east or west of Greenwich near midnight.
const todayIso = () => Q.localDate();

// The board itself is src/views/kanban.js; this side owns what a click or a
// drop does.
let board;
function renderBoard() { board.render(state.index, todayIso()); }

// Dragging a card is the same single operation: marker, date token, or both.
// The card stays where it was when the edit does not land.
// The rules live in Q.boardMove, once: each column sets the box and the date
// together, and a card dropped back into its own column changes nothing.
// B103: the drop carries the card's own text. A line number alone can name a
// different task after an outside edit moved things under the drag: resolve by
// the text first (Q.taskForDrop), and the backend's expectedText check is the
// last line of the same rule. A card whose text matches nothing is stale.
async function moveTask(path, line, colId, text) {
    const t = Q.taskForDrop((state.index && state.index.tasks) || [], path, line, text);
    if (!t) { notice('That card no longer matches the file'); await refresh(true); return; }
    const move = Q.boardMove(t, colId, todayIso());
    if (!move) { notice('Already in that column — nothing changed'); return; }
    await editTask(t, { done: move.done, due: move.due });
}

// Values that need other modules, set once every module has loaded (main.js).
function setup() {
    database = DatabaseView.create(tableView, {
        invoke, errorText: Ipc.errorText, el, chipButton, relPath,
        root: () => state.root,
        index: () => state.index,
        shown: () => state.view === 'table',
        barExtras: () => [wideChip()],
        onOpen: (path) => { openFromTable(path); },
    });
    board = KanbanView.create(boardView, {
        el, chipButton, baseName,
        barExtras: () => [wideChip()],
        onOpen: (t) => navigate(t.file).then((ok) => { if (ok) scrollEditorToLine(t.line, true); }),
        onMove: (path, line, column, text) => moveTask(path, line, column, text),
        page: LIST_PAGE,
    });
}

// Wiring that touches the page, run by main.js once every module has loaded.
function init() {

    // The chips that stayed are the ones Settings cannot cover: what the pane does
    // right now, not how the app behaves. Everything else became a setting.
    $('toggle-outline').onclick = () => switchTab('outline');
    $('toggle-zen').onclick = toggleZen;
    $('pin-file').onclick = togglePin;
    // The badge is a decision, not a reload: comparing first is what keeps a draft
    // from being thrown away by one click.
    diskBadge.onclick = () => {
        const session = docs.current(state.file);
        if (!session) return;
        // Same initialization as a failed save: the version on disk is captured first,
        // so the dialog compares real versions and an overwrite carries the revision the
        // user agreed to replace. Setting the state by hand used to send
        // expectedRevision: null and replace bytes nobody had seen.
        docs.markConflict(session, transport,
            'Something changed this file outside Zephyr while you were typing.')
            .then((ready) => resolveConflict(ready));
    };
    $('canvas-duplicate').onclick = duplicateSelection;
    $('canvas-color').onclick = () => {
        if (!S.drawing) return;
        if (!S.drawing.selectionKind()) { fail('Select a node or an edge first.'); return; }
        S.colorPick = (S.colorPick + 1) % (CANVAS_COLORS.length + 1);
        const key = S.colorPick >= CANVAS_COLORS.length ? null : CANVAS_COLORS[S.colorPick];
        S.drawing.setColor(key);
        $('canvas-color').textContent = key ? `colour ${key}` : 'colour none';
    };
    $('canvas-link').onclick = async () => {
        if (!S.drawing) return;
        if (S.drawing.selectionKind() === 'edge') { fail('That is an edge, not a node.'); return; }
        if (S.drawing.selectionKind() !== 'node') { fail('Select a node first.'); return; }
        const node = S.drawing.getData().nodes.find(n => n.id === S.drawing.selected());
        // B140: note cards are file cards now; the old link field still
        // pre-fills on boards Zephyr wrote before.
        const name = await ask('Link this node to a note',
            node && node.file ? node.file : node && node.type === 'link' ? (node.link || '') : '');
        if (name === null) return;
        if (!String(name).trim()) { S.drawing.unlinkSelected(); return; }
        S.drawing.linkSelected(baseName(String(name).trim()));
    };
    $('graph-tag').onclick = () => {
        if (!state.index || !state.index.tags.length) { S.graphTag = null; renderGraph(); return; }
        const tags = state.index.tags.map(t => t.tag);
        const i = tags.indexOf(S.graphTag);
        S.graphTag = i >= tags.length - 1 ? null : tags[i + 1];
        renderGraph();
    };
}

export { graphStale, renderGraph, resumeGraph, touchCanvas, ensureDrawing, newCanvasFlow, CANVAS_COLORS, toggleCanvasSnap,
    toggleGraphLabels, toggleGraphUnresolved, toggleFolderColors, shufflePalette, chipButton, openFromTable,
    database, renderTable, invalidateMeta, todayIso, board, renderBoard, moveTask, setup, init };
