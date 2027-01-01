// Zephyr — DOM helpers and the modal dialogs: ask, confirm, choose, compare, notices and failures.
import * as Ipc from '../core/ipc.js';
import * as Q from '../qol.js';
import { $, modalBox, modalTitle, modalBody, modalOk, modalExtra, modalCancel } from './dom.js';
import { state } from './state.js';

// ---------- helpers ----------

/**
 * A new element with an optional class and text.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} [cls]
 * @param {string} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
}

function icon(use) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'i');
    const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    u.setAttribute('href', '#' + use);
    svg.appendChild(u);
    return svg;
}

// B116: keep Tab inside the dialog. Without it a keyboard user walks out of the
// dialog into the note behind it and types there — and a dialog that cannot be
// Tabbed through cannot be used from the keyboard at all.
const FOCUSABLE = 'button:not([disabled]), input, textarea, select, [tabindex]:not([tabindex="-1"])';
function trapFocus(box) {
    const onKey = (ev) => {
        if (ev.key !== 'Tab') return;
        const items = Array.from(box.querySelectorAll(FOCUSABLE)).filter((n) => n.offsetParent !== null);
        if (!items.length) { ev.preventDefault(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        const at = document.activeElement;
        if (!box.contains(at)) { ev.preventDefault(); (ev.shiftKey ? last : first).focus(); }
        else if (ev.shiftKey && at === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && at === last) { ev.preventDefault(); first.focus(); }
    };
    box.addEventListener('keydown', onKey);
    return () => box.removeEventListener('keydown', onKey);
}

// B116: whatever had focus before the dialog opens gets it back on close, so
// the keyboard never lands on the page body between two dialogs.
function refocus(opener) {
    if (opener && document.contains(opener) && typeof opener.focus === 'function') {
        try { opener.focus(); } catch (_) { /* a node that cannot take focus is no loss */ }
    }
}

function modal(title, bodyNode, okLabel, danger, read) {
    // One dialog at a time: a new one (a window close, say) cancels the one on
    // screen, so its caller gets null and unwinds instead of waiting forever.
    if (closeDialog) closeDialog();
    return new Promise((resolve) => {
        const box = modalBox;
        const opener = document.activeElement;
        const releaseTrap = trapFocus(box);
        modalTitle.textContent = title;
        const body = modalBody;
        body.textContent = '';
        body.appendChild(bodyNode);
        const ok = modalOk;
        ok.textContent = okLabel || 'OK';
        // The colour comes from the theme, not from a hex painted here.
        ok.className = 'primary-btn' + (danger ? ' danger' : '');
        box.classList.remove('hidden');
        const close = (value) => {
            box.classList.add('hidden');
            modalExtra.textContent = '';
            modalOk.onclick = null;
            modalCancel.onclick = null;
            closeDialog = null;
            releaseTrap();
            refocus(opener);
            resolve(value);
        };
        modalOk.onclick = () => {
            const input = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */
                (body.querySelector('input, textarea'));
            // `read` lets a dialog answer with more than the text field (the
            // new-note dialog also answers with the folder it targets).
            close(read ? read(body) : (input ? input.value : true));
        };
        modalCancel.onclick = () => close(null);
        const field = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */
            (body.querySelector('input, textarea'));
        if (field) {
            field.focus();
            field.select();
            // Enter is what everyone presses to say "yes": it confirms the
            // dialog instead of doing nothing at all. In a textarea Enter is
            // a newline, so only a single-line field confirms (B90).
            const input = field instanceof HTMLTextAreaElement ? null : field;
            if (input) {
                input.addEventListener('keydown', (ev) => {
                    if (ev.key !== 'Enter' || ev.isComposing) return;
                    ev.preventDefault();
                    modalOk.click();
                });
            }
        } else {
            // B116: a dialog with no field still takes the focus — the safe
            // button, so keys typed "in" the dialog act on it, not on the note.
            ok.focus();
        }
        closeDialog = () => close(null);
    });
}

function ask(title, initial, okLabel) {
    const input = el('input');
    input.value = initial || '';
    input.spellcheck = false;
    return modal(title, input, okLabel || 'Create');
}

// Multi-line ask (B90): a canvas card's text holds whole lines, and a
// single-line input strips their newlines. Enter types a newline there;
// Save is the button.
function askText(title, initial, okLabel) {
    const input = el('textarea');
    input.value = initial || '';
    input.rows = 6;
    input.spellcheck = false;
    return modal(title, input, okLabel || 'Save');
}

// The new-note dialog (0.2.4): a name, a line saying where the note will land
// and a dropdown of every folder in the vault to change that. Answers
// { name, folder } (folder: a vault-relative path with forward slashes, or ""
// for the vault root), or null when cancelled.
function askTarget(title, initial, folders, selected) {
    const body = el('div');
    const input = el('input');
    input.value = initial || '';
    input.spellcheck = false;
    const where = el('div', 'ask-where');
    const select = el('select', 'ask-folder');
    const dirs = ['', ...(folders || [])];
    for (const dir of dirs) {
        const option = el('option', undefined, dir ? dir.replace(/\//g, ' / ') : 'Vault root');
        option.value = dir;
        select.appendChild(option);
    }
    select.value = dirs.includes(selected) ? selected : '';
    const say = () => {
        where.textContent = select.value
            ? `The note lands into ${select.value.replace(/\//g, ' / ')}.`
            : 'The note lands into the vault root.';
    };
    select.addEventListener('change', say);
    say();
    body.appendChild(input);
    body.appendChild(where);
    body.appendChild(select);
    return modal(title, body, 'Create', false, () => ({ name: input.value, folder: select.value }));
}

function confirmBox(title, message) {
    return modal(title, el('div', undefined, message), 'Delete', true);
}

// A dialog with real choices: each button answers with its action, Cancel answers
// null. The first action is the primary button and the rest sit above it, each
// once (the first used to be listed twice), destructive ones in the danger colour.
function modalChoice(title, bodyNode, actions) {
    if (closeDialog) closeDialog();
    return new Promise((resolve) => {
        const box = modalBox;
        const opener = document.activeElement;
        const releaseTrap = trapFocus(box);
        modalTitle.textContent = title;
        const body = modalBody;
        body.textContent = '';
        body.appendChild(bodyNode);
        const extra = modalExtra;
        extra.textContent = '';
        let done = false;
        const close = (value) => {
            if (done) return;
            done = true;
            box.classList.add('hidden');
            extra.textContent = '';
            modalOk.onclick = null;
            modalCancel.onclick = null;
            closeDialog = null;
            releaseTrap();
            refocus(opener);
            resolve(value);
        };
        actions.slice(1).forEach((action) => {
            const button = el('button', 'ghost-btn' + (action.danger ? ' danger' : ''), action.label);
            button.onclick = () => close(action);
            extra.appendChild(button);
        });
        const ok = modalOk;
        ok.textContent = actions[0].label;
        ok.className = 'primary-btn' + (actions[0].danger ? ' danger' : '');
        ok.onclick = () => close(actions[0]);
        modalCancel.onclick = () => close(null);
        closeDialog = () => close(null);
        box.classList.remove('hidden');
        // B116: the first action takes the focus, so a keyboard user can answer
        // the dialog without a mouse and without typing into the note behind it.
        ok.focus();
    });
}

function comparePane(label, text, sub, base) {
    const pane = el('div', 'compare-pane');
    pane.appendChild(el('div', 'compare-head', label));
    if (sub) pane.appendChild(el('div', 'compare-sub', sub));
    const shown = text === null || text === undefined ? '(nothing on disk)' : text;
    const pre = el('pre', 'compare-text');
    // B124: the lines this version does not share with the version it is
    // compared against are marked, so the eye lands on the difference.
    if (base !== null && base !== undefined && text !== null && text !== undefined && text !== base) {
        const lines = shown.split('\n');
        const d = Q.diffLines(shown, base);
        const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        pre.innerHTML = lines.map((l, i) => (
            i >= d.pre && i < lines.length - d.suf ? `<span class="cmp-diff">${esc(l)}</span>` : esc(l)
        )).join('\n');
    } else {
        pre.textContent = shown;
    }
    pane.appendChild(pre);
    return pane;
}

function fail(err) {
  const msg = Ipc.errorText(err);
  modal('Zephyr', el('div', undefined, msg), 'Dismiss');
}

// A short line in the status bar. For "that worked": stopping someone with a
// modal to announce a success is a tax, not a feature.
let noticeTimer = 0;
// A notice can carry one action - a date move offers Undo (B127). An action
// notice stays on screen twice as long, so it can be read and clicked.
function notice(msg, action) {
    const line = $('stat-notice');
    line.textContent = msg;
    if (action) {
        const b = el('button', 'notice-action', action.label);
        b.onclick = () => { line.textContent = ''; action.run(); };
        line.appendChild(b);
    }
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { line.textContent = ''; }, action ? 8000 : 4000);
}

// Set while a dialog is open, so the backdrop and Esc can cancel it: hiding
// #modal alone would leave deleteFlow / ask waiting on a promise nobody settles.
let closeDialog = null;

const baseName = (p) => p.split(/[\\/]/).pop().replace(/\.(md|canvas)$/, '');
const relPath = (p) => (state.root ? p.slice(state.root.length + 1) : p).replace(/\\/g, '/');
// New paths use whatever separator the vault root actually uses, so creating
// notes/canvases works on Windows (`C:\vault`) and POSIX (`/home/hiro/vault`).
const vaultBase = () => (state.root || '').replace(/[\\/]+$/, '');
const vaultSep = () => (state.root && state.root.includes('/') ? '/' : '\\');
// Wiki-links may name a subfolder ([[Projects/Alpha]]): keep the folder
// parts, sanitize each segment, and let the backend create the directory.
const joinVault = (name, dest) => {
    // `dest` is the chosen target folder (vault-relative, forward slashes):
    // the note lands inside it, and its folders come along on create.
    const dirs = dest ? String(dest).split('/').map(s => s.trim()).filter(Boolean) : [];
    const parts = String(name).replace(/\.md$/i, '').split(/[\\/]/)
        .map(s => s.trim().replace(/[:*?"<>|]/g, '').trim())
        .filter(Boolean);
    const all = [...dirs, ...parts];
    if (!all.length) return null;
    return vaultBase() + vaultSep() + all.join(vaultSep()) + '.md';
};

export { el, icon, modal, ask, askText, askTarget, confirmBox, modalChoice, comparePane, fail, noticeTimer, notice, closeDialog,
    baseName, relPath, vaultBase, vaultSep, joinVault };
