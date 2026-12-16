// Zephyr — Themes, zen mode, panel widths, and the session (open note and view) kept across launches.
import * as Q from '../qol.js';
import { $, editor, settingsOverlay } from './dom.js';
import { metaOf, prefs, S, state, store } from './state.js';
import { fail, notice } from './modals.js';
import { navigate, renderTree } from './sidebar.js';
import { updateCaret } from './editor.js';
import { setView } from './preview.js';
import { selectTag, switchTab } from './tabs.js';
import { renderSettings, settingsOpen } from './settings.js';

function applyChrome() {
    document.documentElement.classList.toggle('light', prefs.theme === 'light');
    document.documentElement.classList.toggle('void', prefs.theme === 'void');
    document.body.classList.toggle('zen', !!prefs.zen);
    document.documentElement.style.setProperty('--editor-size', prefs.editorSize + 'px');
    applyPanelWidths();
    $('toggle-zen').classList.toggle('active', !!prefs.zen);
    // Theme and text size now live in Settings: refresh its rows if they are on screen.
    if (!settingsOverlay.classList.contains('hidden')) renderSettings();
    $('pin-file').classList.toggle('active', !!state.file && Q.pins(store, state.root).has(state.file));
    if (S.graph) S.graph.setTheme(Q.graphPalette(prefs.theme));
    if (S.drawing) S.drawing.setTheme(Q.canvasPalette(prefs.theme));
    Q.savePrefs(store, prefs);
}

// dark -> void -> light -> dark: one key walks every theme instead of flipping.
function toggleTheme() { prefs.theme = Q.nextTheme(prefs.theme); applyChrome(); notice('theme: ' + prefs.theme); }
function toggleZen() {
    prefs.zen = !prefs.zen;
    applyChrome();
    notice(prefs.zen ? 'zen: on — Esc brings the chrome back' : 'zen: off');
}

// ---------- panel widths ----------
// The hairline between the bars is a divider you can drag, nudge with the arrow
// keys while it is focused, or double-click to hand back the default. The width
// is saved; the limits live in qol.js so a saved junk value cannot shrink a bar
// into nothing.
const WIDTH_KEYS = { sidebar: 'sidebarWidth', panel: 'panelWidth' };

function applyPanelWidths() {
    document.documentElement.style.setProperty('--sidebar-w', Q.panelWidth(prefs, 'sidebar') + 'px');
    document.documentElement.style.setProperty('--panel-w', Q.panelWidth(prefs, 'panel') + 'px');
}

function setPanelWidth(which, px, settle) {
    const key = WIDTH_KEYS[which];
    if (!key) return 0;
    prefs[key] = Q.clampPanelWidth(which, px);
    applyPanelWidths();
    if (!settle) return prefs[key];
    Q.savePrefs(store, prefs);
    // The graph and the canvas paint themselves, so they need the new box.
    if (S.graph) S.graph.resize();
    if (S.drawing) S.drawing.resize();
    if (settingsOpen()) renderSettings();
    notice(`${which} ${prefs[key]}px`);
    return prefs[key];
}

function attachResizer(node, which) {
    let from = 0, startW = 0;
    const held = () => node.classList.contains('dragging');
    node.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        from = ev.clientX;
        startW = Q.panelWidth(prefs, which);
        node.classList.add('dragging');
        document.body.classList.add('resizing');
        // Capture so the drag keeps going even when the pointer leaves the strip.
        if (node.setPointerCapture) node.setPointerCapture(ev.pointerId);
    });
    node.addEventListener('pointermove', (ev) => {
        if (!held()) return;
        // Dragging right widens the sidebar; dragging right narrows the panel.
        const dir = which === 'sidebar' ? 1 : -1;
        setPanelWidth(which, startW + dir * (ev.clientX - from), false);
    });
    const stop = () => {
        if (!held()) return;
        node.classList.remove('dragging');
        document.body.classList.remove('resizing');
        setPanelWidth(which, prefs[WIDTH_KEYS[which]], true);
    };
    node.addEventListener('pointerup', stop);
    node.addEventListener('pointercancel', stop);
    node.addEventListener('dblclick', () => setPanelWidth(which, Q.PANEL_LIMITS[which].default, true));
    node.addEventListener('keydown', (ev) => {
        const step = ev.shiftKey ? 40 : 12;
        if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
            const grow = which === 'sidebar' ? ev.key === 'ArrowRight' : ev.key === 'ArrowLeft';
            ev.preventDefault();
            setPanelWidth(which, Q.panelWidth(prefs, which) + (grow ? step : -step), true);
        } else if (ev.key === 'Home' || ev.key === 'Enter') {
            ev.preventDefault();
            setPanelWidth(which, Q.PANEL_LIMITS[which].default, true);
        }
    });
}
function cycleEditorSize(dir) {
    prefs.editorSize = Math.min(22, Math.max(10, prefs.editorSize + dir * 1.5));
    applyChrome();
}
function togglePin() {
    if (!state.file) { fail('No note open.'); return; }
    $('pin-file').classList.toggle('active', Q.togglePin(store, state.root, state.file));
    renderTree();
}

function saveSession() {
    if (!state.root) return;
    Q.saveSession(store, state.root, {
        file: state.file, view: state.view, tab: state.tab,
        caret: editor.selectionStart, scrollTop: editor.scrollTop, tagFilter: state.tagFilter
    });
}

// Re-picking the same vault puts you back where you left off: the note,
// the view, the panel tab, the caret and the scroll position.
async function restoreSession() {
    const s = Q.loadSession(store, state.root);
    if (!s) return;
    if (s.tab) switchTab(s.tab);
    if (!s.file || !metaOf(s.file)) return;
    await navigate(s.file);
    editor.selectionStart = editor.selectionEnd = s.caret || 0;
    if (s.scrollTop) editor.scrollTop = s.scrollTop;
    if (s.view && s.view !== 'edit') setView(s.view);
    if (s.tagFilter) selectTag(s.tagFilter);
    updateCaret();
}

export { applyChrome, toggleTheme, toggleZen, WIDTH_KEYS, applyPanelWidths, setPanelWidth, attachResizer,
    cycleEditorSize, togglePin, saveSession, restoreSession };
