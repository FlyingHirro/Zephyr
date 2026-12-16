// Zephyr — The Tauri handle, the IPC entry point and the page elements every module looks up.
import * as Ipc from '../core/ipc.js';

const TAURI = window.__TAURI__;
// Every backend call goes through core/ipc.js: results as sent, failures as
// IpcError with the backend's own words.
const invoke = Ipc.create(TAURI);

const $ = (id) => document.getElementById(id);
const editor = $('editor');
const preview = $('preview');
const tree = $('file-tree');
const results = $('search-results');
const searchInput = $('search-input');
const fileTitle = $('current-file');
const renameInput = $('rename-input');
const saveState = $('save-state');
const emptyState = $('empty-state');
const wrapper = $('editor-wrapper');
const graphCanvas = $('graph-canvas');
const graphHint = $('graph-hint');
const graphTip = $('graph-tip');
const drawingCanvas = $('drawing-canvas');
const canvasHint = $('canvas-hint');
const canvasName = $('canvas-name');
const canvasNameBtn = $('canvas-name-btn');
const canvasNameInput = $('canvas-name-input');
const tableView = $('table-view');
const boardView = $('board-view');
const cellEdit = $('cell-edit');

const findBar = $('find-bar');
const findInput = $('find-input');
const replaceInput = $('replace-input');
const findCount = $('find-count');
const diskBadge = $('stat-disk');
const paneToolbar = $('pane-toolbar');
const outlinePanel = $('panel-outline');
const palette = $('palette');
const paletteInput = $('palette-input');
const paletteList = $('palette-list');
const settingsOverlay = $('settings');
const settingsBody = $('settings-body');

const switcher = $('quick-switcher');
const switcherInput = $('switcher-input');
const switcherList = $('switcher-list');

const templateMenu = $('template-menu');
const templateList = $('template-list');
const moreBtn = $('more-actions');
const actionsMenu = $('actions-menu');

export { TAURI, invoke, $, editor, preview, tree, results, searchInput, fileTitle, renameInput, saveState,
    emptyState, wrapper, graphCanvas, graphHint, graphTip, drawingCanvas, canvasHint, canvasName, canvasNameBtn,
    canvasNameInput, tableView, boardView, cellEdit, findBar, findInput, replaceInput, findCount, diskBadge,
    paneToolbar, outlinePanel, palette, paletteInput, paletteList, settingsOverlay, settingsBody, switcher,
    switcherInput, switcherList, templateMenu, templateList, moreBtn, actionsMenu };
