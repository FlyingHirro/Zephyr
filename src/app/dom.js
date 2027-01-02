// Zephyr — The Tauri handle, the IPC entry point and the page elements every module looks up.
import * as Ipc from '../core/ipc.js';
import { createEditor } from './code-editor.js';

/** @type {import('../core/ipc.js').TauriBridge | undefined} */
const TAURI = window.__TAURI__;
// Every backend call goes through core/ipc.js: results as sent, failures as
// IpcError with the backend's own words.
/** @type {import('../core/ipc.js').Invoke} */
const invoke = Ipc.create(TAURI);

/**
 * A page element by id. Markup and code are checked against each other by the
 * Node tests (every id the app reaches for exists in index.html).
 * @param {string} id
 * @returns {HTMLElement}
 */
const $ = (id) => document.getElementById(id);
/**
 * A button by id, for the places that enable or disable one.
 * @param {string} id
 * @returns {HTMLButtonElement}
 */
const button = (id) => /** @type {HTMLButtonElement} */ ($(id));
// The note editor: CodeMirror behind the textarea-shaped surface the modules use.
const editor = createEditor($('editor-host'));
const preview = $('preview');
const tree = $('file-tree');
const results = $('search-results');
const searchInput = /** @type {HTMLInputElement} */ ($('search-input'));
const fileTitle = $('current-file');
const renameInput = /** @type {HTMLInputElement} */ ($('rename-input'));
const saveState = $('save-state');
const emptyState = $('empty-state');
const wrapper = $('editor-wrapper');
const graphCanvas = /** @type {HTMLCanvasElement} */ ($('graph-canvas'));
const graphHint = $('graph-hint');
const graphTip = $('graph-tip');
const drawingCanvas = /** @type {HTMLCanvasElement} */ ($('drawing-canvas'));
const canvasHint = $('canvas-hint');
const canvasName = $('canvas-name');
const canvasNameBtn = /** @type {HTMLButtonElement} */ ($('canvas-name-btn'));
const canvasNameInput = /** @type {HTMLInputElement} */ ($('canvas-name-input'));
const tableView = $('table-view');
const boardView = $('board-view');
const cellEdit = /** @type {HTMLTextAreaElement} */ ($('cell-edit'));

const findBar = $('find-bar');
const findInput = /** @type {HTMLInputElement} */ ($('find-input'));
const replaceInput = /** @type {HTMLInputElement} */ ($('replace-input'));
const findCount = $('find-count');
const diskBadge = $('stat-disk');
const paneToolbar = $('pane-toolbar');
const outlinePanel = $('panel-outline');
const palette = $('palette');
const paletteInput = /** @type {HTMLInputElement} */ ($('palette-input'));
const paletteList = $('palette-list');
const settingsOverlay = $('settings');
const settingsBody = $('settings-body');

const switcher = $('quick-switcher');
const switcherInput = /** @type {HTMLInputElement} */ ($('switcher-input'));
const switcherList = $('switcher-list');

const templateMenu = $('template-menu');
const templateList = $('template-list');
const moreBtn = /** @type {HTMLButtonElement} */ ($('more-actions'));
const actionsMenu = $('actions-menu');

// B112: the dialog elements are captured here, at load, before any note is
// previewed. Heading ids are plain slugs and getElementById returns the first
// match in document order — the preview pane precedes the dialog in index.html,
// so a heading whose slug is "modal" would otherwise shadow the real dialog and
// a delete would be "confirmed" with nothing shown on screen.
const modalBox = $('modal');
const modalTitle = $('modal-title');
const modalBody = $('modal-body');
const modalOk = $('modal-ok');
const modalExtra = $('modal-extra');
const modalCancel = $('modal-cancel');

export { TAURI, invoke, $, button, editor, preview, tree, results, searchInput, fileTitle, renameInput, saveState,
    emptyState, wrapper, graphCanvas, graphHint, graphTip, drawingCanvas, canvasHint, canvasName, canvasNameBtn,
    canvasNameInput, tableView, boardView, cellEdit, findBar, findInput, replaceInput, findCount, diskBadge,
    paneToolbar, outlinePanel, palette, paletteInput, paletteList, settingsOverlay, settingsBody, switcher,
    switcherInput, switcherList, templateMenu, templateList, moreBtn, actionsMenu,
    modalBox, modalTitle, modalBody, modalOk, modalExtra, modalCancel };
