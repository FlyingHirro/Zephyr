// Zephyr — Shared state: the app state object, preferences, and the mutable values (S) several modules reassign.
import * as Q from '../qol.js';

// Values more than one module reassigns. An ES module cannot assign another
// module's binding, so these live on one object that every module shares.
const S = {
    appliedView: null,
    // Per-document pending writes and their timers belong to the save engine
    // (core/documents.js); these are the page's own view-refresh timers.
    searchTimer: 0,
    previewTimer: 0,
    indexTimer: 0,
    outlineTimer: 0,
    metaTimer: 0,
    graph: null,
    drawing: null,
    keptDrafts: [],
    closing: false,
    graphTag: null,
    colorPick: -1,
    switcherSel: 0,
    templateSel: 0,
};

const state = {
    root: null,
    file: null,
    content: '',
    view: 'edit',      // edit | preview | split | graph | table | board
    prevView: 'edit',  // what Ctrl+G / Esc returns to
    tab: 'links',
    index: null,
    canvas: null,      // CanvasDoc while a .canvas file is open, else null
    canvases: [],      // canvas files in the vault, from list_canvas
    tagFilter: null,   // tag chosen in the Tags panel (or by clicking a #tag)
    tasksShown: 300,   // rows the Tasks panel draws before "Show more"
    panelPeek: false,  // right panel shown in full preview after a #tag click
    // The database view keeps its own rows, folder, filter and sort
    // (src/views/database.js).
};

// ---------- QoL: prefs, themes, recents, session ----------

// Long lists (tasks, board columns) draw this many rows, then offer more.
const LIST_PAGE = 300;
const store = Q.createStore(window.localStorage);
const DEFAULT_PREFS = {
    theme: 'dark', zen: false, wideViews: false, editorSize: 13.5, autosaveMs: 700,
    treeSort: 'name', collapsed: [], graphLabels: false, graphUnresolved: true,
    canvasSnap: true, taskMode: 'all',
    graphFolderColors: true, paletteSeed: 0, suggest: true,
    sidebarWidth: Q.PANEL_LIMITS.sidebar.default, panelWidth: Q.PANEL_LIMITS.panel.default
};
let prefs = Q.loadPrefs(store, DEFAULT_PREFS);

// The graph and the canvas paint themselves, so every theme hands them a
// matching palette. Those palettes live in qol.js (graphPalette/canvasPalette),
// where a test can check they use the colour keys the modules actually read.

const metaOf = (path) =>
    (state.index && state.index.files.find(f => f.path === path)) ||
    state.canvases.find(c => c.path === path) || {};

export { S, state, LIST_PAGE, store, DEFAULT_PREFS, prefs, metaOf };
