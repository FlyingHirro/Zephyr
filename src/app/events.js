// Zephyr — Keyboard and mouse wiring, the "more" menu, accessible rows, and the startup sequence.
import * as Q from '../qol.js';
import * as docs from '../core/documents.js';
import { $, button, actionsMenu, canvasNameBtn, canvasNameInput, cellEdit, editor, fileTitle, findBar, invoke, modalBox,
    modalOk, moreBtn, palette, preview, renameInput, searchInput, settingsOverlay, switcher, switcherInput, TAURI,
    templateMenu } from './dom.js';
import { prefs, S, state, store } from './state.js';
import { applyChrome, attachResizer, toggleZen } from './layout.js';
import { closeDialog, el, notice } from './modals.js';
import { adoptVault, commitCanvasRename, commitRename, deleteFlow, newNoteFlow, pickVault, requestSync, runPendingSync,
    runSearch, startCanvasRename, startRename } from './sidebar.js';
import { refreshSaveBadge, requestClose, saveDocument, saveNow, startDraftJournal, updateCaret, updateEditorStats } from './editor.js';
import { applyView, renderPreview, setView, toggleBoard, toggleGraph, togglePreview, toggleSplit, toggleTable } from './preview.js';
import { chipButton, newCanvasFlow, toggleFolderColors, toggleGraphLabels, toggleGraphUnresolved } from './views.js';
import { renderOutline, switchTab } from './tabs.js';
import { applyFormat, closeCellEditor, drawSuggestions, hideFind, hideSuggestions, openCellEditor,
    refreshSuggestions, suggest, suggestKey, toggleTaskLine } from './editing.js';
import { drawSwitcher, filterSwitcher, hidePalette, openSwitcher, openTemplates, switcherEnter, switcherHits,
    TEMPLATES, useTemplate } from './command-palette.js';
import { hideSettings, openSettings, settingsOpen } from './settings.js';

// ---------- the "more" menu ----------
// Lists exactly the header actions the pane is too narrow to show, with their
// shortcuts; each item clicks the real button, so there is one code path per
// action. Opens from the button or with Enter/Space on it, walks with the arrow
// keys, closes on Esc, Tab or a click elsewhere.
const HEADER_ACTIONS = [
    ['toggle-preview', 'Preview', 'Ctrl+P'],
    ['toggle-find', 'Find and replace', 'Ctrl+Shift+F'],
    ['toggle-outline', 'Outline', 'Ctrl+Shift+O'],
    ['toggle-split', 'Split view', 'Ctrl+E'],
    ['toggle-graph', 'Graph', 'Ctrl+G'],
    ['toggle-table', 'Database view', 'Ctrl+Shift+V'],
    ['toggle-board', 'Kanban board', 'Ctrl+Shift+G'],
    ['toggle-zen', 'Zen mode', 'Ctrl+Shift+Z'],
    ['pin-file', 'Pin this note', 'Ctrl+Shift+P'],
    ['templates', 'Templates', 'Ctrl+T'],
    ['rename-file', 'Rename', 'Ctrl+R'],
    ['delete-file', 'Move to trash…', ''],
];
const hiddenActions = () => HEADER_ACTIONS.filter(([id]) => {
    const b = $(id);
    return b && getComputedStyle(b).display === 'none';
});
function closeActionsMenu(refocus) {
    if (actionsMenu.classList.contains('hidden')) return;
    actionsMenu.classList.add('hidden');
    moreBtn.setAttribute('aria-expanded', 'false');
    if (refocus) moreBtn.focus();
}
function openActionsMenu() {
    actionsMenu.textContent = '';
    for (const [id, label, keys] of hiddenActions()) {
        const source = button(id);
        const item = el('button', 'menu-item' + (source.classList.contains('danger') ? ' danger' : '')
            + (source.classList.contains('active') ? ' active' : ''));
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.dataset.action = id;
        item.disabled = source.disabled;
        item.appendChild(el('span', 'menu-label', label));
        if (keys) item.appendChild(el('span', 'menu-keys', keys));
        item.onclick = () => { closeActionsMenu(false); source.click(); };
        actionsMenu.appendChild(item);
    }
    if (!actionsMenu.childNodes.length) return;
    actionsMenu.classList.remove('hidden');
    moreBtn.setAttribute('aria-expanded', 'true');
    const first = /** @type {HTMLElement | null} */ (actionsMenu.querySelector('.menu-item:not(:disabled)'));
    if (first) first.focus();
}

// ---------- rows that act like buttons ----------
// The tree, the panels, search results, the table and the board build rows as
// divs with a click handler. Each one that gets added to the page is given a tab
// stop and the button role here, and Enter or Space clicks it, so every row a
// mouse can use, a keyboard can too. Native controls already behave.
const NATIVE = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'LABEL', 'OPTION']);
function actionable(node) {
    if (node.nodeType !== 1 || !node.onclick || NATIVE.has(node.tagName)) return;
    if (node.tagName === 'A' && node.hasAttribute('href')) return;
    if (node.classList.contains('actionable')) return;
    if (!node.hasAttribute('tabindex')) node.tabIndex = 0;
    if (!node.hasAttribute('role')) node.setAttribute('role', 'button');
    node.classList.add('actionable');
}

// The board and the table can take the whole window (both side bars fold
// away while the view is open). Remembered, like the bar widths.
function wideChip() {
    return chipButton(prefs.wideViews ? 'Full width ✓' : 'Full width', !!prefs.wideViews, () => {
        prefs.wideViews = !prefs.wideViews;
        Q.savePrefs(store, prefs);
        applyView();
    }, 'Fold both side bars away while this view is open');
}

// The watcher in Rust reports real disk changes through vault-changed; a slow
// poll stays as the fallback for a window without the event API (the dev server).
function quiet() {
    return modalBox.classList.contains('hidden') && switcher.classList.contains('hidden')
        && actionsMenu.classList.contains('hidden')
        && templateMenu.classList.contains('hidden') && palette.classList.contains('hidden')
        && cellEdit.classList.contains('hidden');
}

// Where a bare letter belongs: in a field the person is typing in, not a
// hotkey. The graph's l/u/c/t and Alt+1..4 used to fire through search,
// switcher, find and dialog inputs alike, eating the letters and toggling
// settings nobody asked for.
const inField = (ev) => {
    const t = ev.target;
    return t instanceof HTMLElement && (NATIVE.has(t.tagName) || t.isContentEditable);
};

// Wiring that touches the page, run by main.js once every module has loaded.
function init() {

    // ---------- events ----------

    editor.addEventListener('input', () => {
        const session = docs.current(state.file);
        // The editor is disabled when nothing is open, so there is nothing to record.
        if (!session) { updateEditorStats(); return; }
        if (session.readOnly) { notice('That document is read-only'); return; }
        docs.touch(session, editor.value);
        refreshSaveBadge();
        updateEditorStats();
        refreshSuggestions();
        // Autosave is a preference about timing; the pending timer belongs to the
        // document, so a new edit replaces the previous one instead of queueing.
        docs.armAutosave(session, () => saveDocument(session), prefs.autosaveMs);
        if (state.view === 'split' || state.view === 'preview') {
            clearTimeout(S.previewTimer);
            S.previewTimer = setTimeout(renderPreview, 260);
        }
        clearTimeout(S.outlineTimer);
        S.outlineTimer = setTimeout(renderOutline, 500);
    });

    editor.addEventListener('click', updateCaret);
    editor.addEventListener('keyup', () => { updateCaret(); refreshSuggestions(); });
    editor.addEventListener('blur', hideSuggestions);
    editor.addEventListener('scroll', () => { if (!suggest.classList.contains('hidden')) drawSuggestions(); });

    editor.addEventListener('keydown', (ev) => {
        if (!suggest.classList.contains('hidden') && suggestKey(ev)) return;
        if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); toggleTaskLine(); return; }
        if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && applyFormat(ev)) { ev.preventDefault(); return; }
        // B122: CodeMirror's undo binds the printed character, so a layout
        // that prints "я" on KeyZ killed Ctrl+Z. Re-send the press as the
        // letter CM knows. The re-sent event carries key "z", so this does
        // not recurse, and a Latin Ctrl+Z still goes straight to CM.
        if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() !== 'z'
            && Q.letterOf(ev) === 'z') {
            ev.target.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'z', code: ev.code || 'KeyZ', ctrlKey: ev.ctrlKey, metaKey: ev.metaKey,
                bubbles: true, cancelable: true,
            }));
            return;
        }
        // Tab indents the whole selection; Shift+Tab takes it back off.
        if (ev.key === 'Tab' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
            ev.preventDefault();
            const edit = ev.shiftKey
                ? Q.outdentLines(editor.value, editor.selectionStart, editor.selectionEnd)
                : (editor.selectionEnd > editor.selectionStart
                    ? Q.indentLines(editor.value, editor.selectionStart, editor.selectionEnd)
                    : null);
            if (edit) {
                editor.value = edit.text;
                editor.selectionStart = edit.selStart;
                editor.selectionEnd = edit.selEnd;
            } else {
                const start = editor.selectionStart;
                editor.value = editor.value.slice(0, start) + '  ' + editor.value.slice(editor.selectionEnd);
                editor.selectionStart = editor.selectionEnd = start + 2;
            }
            editor.dispatchEvent(new Event('input'));
            updateCaret();
            return;
        }
        if (ev.key === 'Enter' && !ev.ctrlKey && !ev.shiftKey) {
            const start = editor.selectionStart;
            const lineStart = editor.value.lastIndexOf('\n', start - 1) + 1;
            const line = editor.value.slice(lineStart, start);
            const m = line.match(/^\s*(?:[-*+]\s+\[[ xX]\]\s|[-*+]\s|\d+[.)]\s)/);
            if (m) {
                ev.preventDefault();
                const prefix = m[0].replace(/[xX]/, ' ');
                editor.value = editor.value.slice(0, start) + '\n' + prefix + editor.value.slice(editor.selectionEnd);
                editor.selectionStart = editor.selectionEnd = start + 1 + prefix.length;
                editor.dispatchEvent(new Event('input'));
            }
        }
    });

    renameInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); commitRename(); }
        if (ev.key === 'Escape') {
            ev.stopPropagation();   // one Escape closes the rename — nothing else
            renameInput.classList.add('hidden');
            fileTitle.classList.remove('hidden');
        }
    });
    renameInput.addEventListener('blur', () => { if (!renameInput.classList.contains('hidden')) commitRename(); });
    fileTitle.addEventListener('dblclick', startRename);
    canvasNameBtn.onclick = startCanvasRename;
    canvasNameInput.addEventListener('keydown', (ev) => {
        // Keep Delete/Backspace/Enter away from the canvas's own shortcuts.
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); commitCanvasRename(true); }
        if (ev.key === 'Escape') { ev.preventDefault(); commitCanvasRename(false); }
    });
    canvasNameInput.addEventListener('blur', () => commitCanvasRename(true));

    searchInput.addEventListener('input', () => {
        clearTimeout(S.searchTimer);
        S.searchTimer = setTimeout(() => runSearch(searchInput.value), 220);
    });

    switcherInput.addEventListener('input', () => filterSwitcher(switcherInput.value));
    switcherInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') { ev.stopPropagation(); switcher.classList.add('hidden'); return; }
        if (ev.key === 'Enter') { ev.preventDefault(); switcherEnter(); return; }
        if (ev.key === 'ArrowDown') { ev.preventDefault(); S.switcherSel = Math.min(switcherHits.length - 1, S.switcherSel + 1); drawSwitcher(switcherInput.value); }
        if (ev.key === 'ArrowUp') { ev.preventDefault(); S.switcherSel = Math.max(0, S.switcherSel - 1); drawSwitcher(switcherInput.value); }
    });

    templateMenu.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); templateMenu.classList.add('hidden'); return; }
        if (ev.key === 'Enter') { ev.preventDefault(); useTemplate(TEMPLATES[S.templateSel]); }
        if (ev.key === 'ArrowDown') { ev.preventDefault(); S.templateSel = Math.min(TEMPLATES.length - 1, S.templateSel + 1); openTemplates(); }
        if (ev.key === 'ArrowUp') { ev.preventDefault(); S.templateSel = Math.max(0, S.templateSel - 1); openTemplates(); }
    });

    document.querySelectorAll('.overlay').forEach((o) => {
        o.addEventListener('mousedown', (ev) => {
            if (ev.target !== o) return;
            // The dialog's backdrop means cancel. Hiding it alone would leave the
            // await in deleteFlow / ask hanging on a promise nobody can settle.
            if (o.id === 'modal') { if (closeDialog) closeDialog(); return; }
            o.classList.add('hidden');
        });
    });

    document.addEventListener('keydown', (ev) => {
        // A key an element already acted on (the editor's formatting keys, a
        // menu's Enter) is not a page shortcut as well.
        if (ev.defaultPrevented) return;
        if (ev.key === 'Escape') {
            if (!actionsMenu.classList.contains('hidden')) { closeActionsMenu(true); return; }
            // The cell editor sits on top of the page, so it is the first thing Esc closes.
            if (!cellEdit.classList.contains('hidden')) { closeCellEditor(false); return; }
            // Esc dismisses a dialog exactly like Cancel does.
            if (!modalBox.classList.contains('hidden')) { if (closeDialog) closeDialog(); return; }
            if (settingsOpen()) { hideSettings(); return; }
            // One Escape does one thing: closing an overlay is the whole press,
            // not the first of several layers it used to fall through.
            if (!switcher.classList.contains('hidden')) { switcher.classList.add('hidden'); return; }
            if (!templateMenu.classList.contains('hidden')) { templateMenu.classList.add('hidden'); return; }
            if (!palette.classList.contains('hidden')) { hidePalette(); return; }
            if (!findBar.classList.contains('hidden')) { hideFind(); return; }
            if (prefs.zen) { toggleZen(); return; }
            if (state.view === 'graph' || state.view === 'table' || state.view === 'board') {
                state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
                applyView();
                return;
            }
            if (state.canvas && S.drawing) S.drawing.select(null);
            if (editor.classList.contains('hidden') && !preview.classList.contains('hidden')) setView('edit');
            hideSuggestions();
            return;
        }

        // Alt+1..4 reach the panel tabs without touching the mouse. B122: the
        // digit's position (event.code), not the character the layout prints
        // on it (an AZERTY digit row is &é"'), and a focused editor does not
        // swallow it: Alt+digits type nothing, and AltGr arrives as ctrl+alt,
        // already excluded here.
        if (ev.altKey && !(ev.ctrlKey || ev.metaKey)) {
            const digit = Q.digitOf(ev);
            const tab = digit && ['links', 'tasks', 'tags', 'outline'][Number(digit) - 1];
            if (tab) { ev.preventDefault(); switchTab(tab); return; }
        }

        // Bare letters drive the graph while it is on screen. B122: the
        // letter is read from the key's position, so the letters work on a
        // layout that prints something else there.
        if (state.view === 'graph' && !inField(ev) && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
            switch (Q.letterOf(ev)) {
                case 'l': ev.preventDefault(); toggleGraphLabels(); return;
                case 'u': ev.preventDefault(); toggleGraphUnresolved(); return;
                case 'c': ev.preventDefault(); toggleFolderColors(); return;
                case 't': ev.preventDefault(); $('graph-tag').click(); return;
                default: return;
            }
        }

        if (!(ev.ctrlKey || ev.metaKey)) return;
        if (!switcher.classList.contains('hidden') || !templateMenu.classList.contains('hidden') || !modalBox.classList.contains('hidden')) return;
        if (ev.shiftKey) {
            // Ctrl+Shift+<letter> is the QoL layer; palette letters stay theirs.
            // B122: the letter is read from the key's position, so the layer
            // works on a layout that prints something else there.
            const letter = Q.letterOf(ev);
            if (letter === 's') {
                ev.preventDefault();
                if (settingsOpen()) hideSettings(); else openSettings();
                return;
            }
            if (letter === 'z') { ev.preventDefault(); toggleZen(); return; }
            if (letter === 'v') { ev.preventDefault(); toggleTable(); return; }
            if (letter === 'g') { ev.preventDefault(); toggleBoard(); return; }
            if (letter === 'a') { ev.preventDefault(); openCellEditor(); return; }
            if (letter === 'x') { ev.preventDefault(); requestClose(); return; }
            if (applyFormat(ev)) { ev.preventDefault(); return; }   // 'd' already lives in applyFormat
            return;
        }
        // B122: the switch reads the key's position (event.code as the
        // fallback), so Ctrl+S and friends work on any layout.
        switch (Q.letterOf(ev)) {
            case 's': ev.preventDefault(); saveNow(); break;
            case 'n': ev.preventDefault(); newNoteFlow(); break;
            case 'o': ev.preventDefault(); if (state.root) openSwitcher(); else pickVault(); break;
            case 'k': ev.preventDefault(); openSwitcher(); break;
            case 'p': ev.preventDefault(); togglePreview(); break;
            case 'e': ev.preventDefault(); toggleSplit(); break;
            case 't': ev.preventDefault(); openTemplates(); break;
            case 'f': ev.preventDefault(); searchInput.focus(); searchInput.select(); break;
            case 'r': ev.preventDefault(); startRename(); break;
            case 'g': ev.preventDefault(); toggleGraph(); break;
            case 'd': ev.preventDefault(); newCanvasFlow(); break;
        }
    });

    $('open-folder').onclick = pickVault;
    $('empty-open').onclick = pickVault;
    $('empty-note').onclick = newNoteFlow;
    $('empty-switch').onclick = openSwitcher;
    $('empty-canvas').onclick = newCanvasFlow;
    $('new-note').onclick = newNoteFlow;
    $('new-canvas').onclick = newCanvasFlow;
    $('toggle-preview').onclick = togglePreview;
    $('toggle-split').onclick = toggleSplit;
    $('toggle-graph').onclick = toggleGraph;
    $('toggle-table').onclick = toggleTable;
    $('toggle-board').onclick = toggleBoard;
    $('templates').onclick = openTemplates;
    $('rename-file').onclick = startRename;
    $('delete-file').onclick = deleteFlow;
    document.querySelectorAll('.tab').forEach((/** @type {HTMLElement} */ t) => { t.onclick = () => switchTab(t.dataset.tab); });
    moreBtn.onclick = () => {
        if (actionsMenu.classList.contains('hidden')) openActionsMenu(); else closeActionsMenu(true);
    };
    actionsMenu.addEventListener('keydown', (ev) => {
        const items = /** @type {HTMLElement[]} */ ([...actionsMenu.querySelectorAll('.menu-item:not(:disabled)')]);
        const at = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
        const go = (i) => { ev.preventDefault(); items[(i + items.length) % items.length].focus(); };
        if (ev.key === 'ArrowDown') go(at + 1);
        else if (ev.key === 'ArrowUp') go(at - 1);
        else if (ev.key === 'Home') go(0);
        else if (ev.key === 'End') go(items.length - 1);
        else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeActionsMenu(true); }
        else if (ev.key === 'Tab') closeActionsMenu(false);
    });
    document.addEventListener('mousedown', (ev) => {
        const target = /** @type {Node} */ (ev.target);
        if (!actionsMenu.contains(target) && target !== moreBtn && !moreBtn.contains(target)) closeActionsMenu(false);
    });
    new MutationObserver((changes) => {
        for (const change of changes) {
            for (const node of change.addedNodes) {
                if (!(node instanceof Element)) continue;
                actionable(node);
                node.querySelectorAll('*').forEach(actionable);
            }
        }
    }).observe(document.body, { childList: true, subtree: true });
    document.addEventListener('keydown', (ev) => {
        const t = ev.target;
        if (!(t instanceof HTMLElement) || !t.classList.contains('actionable')) return;
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        ev.preventDefault();
        ev.stopPropagation();
        t.click();
    }, true);
    // The rows already on the page when the observer started.
    document.querySelectorAll('*').forEach(actionable);

    applyChrome();
    attachResizer($('resize-sidebar'), 'sidebar');
    attachResizer($('resize-panel'), 'panel');
    $('open-settings').onclick = openSettings;
    $('settings-close').onclick = hideSettings;
    // Clicking the dim backdrop, but not the panel itself, closes it.
    settingsOverlay.onclick = (ev) => { if (ev.target === settingsOverlay) hideSettings(); };
    updateEditorStats();
    switchTab('links');
    applyView();
    // The window is only closed once every unsaved document has been resolved.
    if (TAURI && TAURI.event && TAURI.event.listen) {
        TAURI.event.listen('close-requested', () => {
            // A close request while a dialog is already open points at the dialog that
            // is there instead of stacking a second one behind it.
            if (S.closing) {
                if (!modalBox.classList.contains('hidden')) modalOk.focus();
                return;
            }
            requestClose();
        }).catch(() => {});
    }
    if (TAURI && TAURI.event && TAURI.event.listen) {
        TAURI.event.listen('vault-changed', () => {
            clearTimeout(S.metaTimer);
            S.metaTimer = setTimeout(requestSync, 140);
        }).catch(() => {});
    }
    setInterval(runPendingSync, 500);
    // The fallback for a missed event (or a window without the event API): the
    // backend's freshness probe is stat-only, so asking costs no file reads.
    setInterval(requestSync, 15000);
    // B98: dirty drafts are journaled on an interval, so a reload or a crash
    // keeps the last interval of typing in .zephyr-journal/ instead of losing it.
    startDraftJournal();
    // B98: the WebView's own menu — and its Reload — were one right-click or
    // one F5 away, and a reload dropped every unsaved draft. The page owns
    // right-click (the tree draws its own menu), and F5 and Ctrl+R never
    // reload the page. Ctrl+R still reaches the rename handler below:
    // preventDefault stops the reload, not the page.
    document.addEventListener('contextmenu', (ev) => { ev.preventDefault(); });
    document.addEventListener('keydown', (ev) => {
        // B122: the letter is read from the key's position, so a Russian
        // layout cannot slip a reload past the blocker.
        if (ev.key === 'F5' || ((ev.ctrlKey || ev.metaKey) && Q.letterOf(ev) === 'r')) {
            ev.preventDefault();
        }
    }, true);
    // B115: the app remembers the vault it last opened. The backend answers
    // with the stored path (or nothing) and the page reopens it — the page
    // still cannot name a vault.
    invoke('reopen_last_vault')
        .then((root) => { if (root) return adoptVault(root); })
        .catch(() => {});
}

export { HEADER_ACTIONS, hiddenActions, closeActionsMenu, openActionsMenu, NATIVE, actionable, wideChip, quiet,
    init };
