// Zephyr — Shared state: the app state object, preferences, and the mutable values (S) several modules reassign.
import * as Q from '../qol.js';

/** @typedef {import('../core/ipc.js').VaultIndex} VaultIndex */
/** @typedef {import('../core/ipc.js').CanvasDoc} CanvasDoc */
/** @typedef {import('../core/ipc.js').CanvasEntry} CanvasEntry */
/** @typedef {'edit'|'preview'|'split'|'graph'|'table'|'board'} View */

/**
 * Values more than one module reassigns. An ES module cannot assign another
 * module's binding, so these live on one object that every module shares.
 * @type {{
 *   appliedView: View|null, searchTimer: any, previewTimer: any, indexTimer: any, outlineTimer: any,
 *   metaTimer: any, graph: any, drawing: any, keptDrafts: object[], closing: boolean,
 *   graphTag: string|null, colorPick: number, switcherSel: number, templateSel: number,
 * }}
 */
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

/**
 * What the page is showing. One object, mutated in place by every module.
 * @typedef {object} AppState
 * @property {string|null} root       the open vault folder
 * @property {string|null} file       the open note or canvas
 * @property {string} content         the open note's text as last loaded or saved
 * @property {View} view
 * @property {View} prevView          what Ctrl+G / Esc returns to
 * @property {string} tab             the right panel's tab
 * @property {VaultIndex|null} index
 * @property {CanvasDoc|null} canvas  while a .canvas file is open
 * @property {CanvasEntry[]} canvases
 * @property {{path: string, name: string}[]} folders  every folder in the vault, empty ones included (list_folders)
 * @property {string} selFolder   the folder new notes target: a vault-relative path, "" = the vault root
 * @property {string|null} tagFilter
 * @property {number} tasksShown
 * @property {boolean} panelPeek
 */
/** @type {AppState} */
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
    folders: [],       // every folder on disk, from list_folders (B89: empty ones too)
    selFolder: '',     // the target folder for new notes ("" = the vault root)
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
