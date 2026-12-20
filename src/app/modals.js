// Zephyr — DOM helpers and the modal dialogs: ask, confirm, choose, compare, notices and failures.
import * as Ipc from '../core/ipc.js';
import { $ } from './dom.js';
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

function modal(title, bodyNode, okLabel, danger) {
    // One dialog at a time: a new one (a window close, say) cancels the one on
    // screen, so its caller gets null and unwinds instead of waiting forever.
    if (closeDialog) closeDialog();
    return new Promise((resolve) => {
        const box = $('modal');
        $('modal-title').textContent = title;
        const body = $('modal-body');
        body.textContent = '';
        body.appendChild(bodyNode);
        const ok = $('modal-ok');
        ok.textContent = okLabel || 'OK';
        // The colour comes from the theme, not from a hex painted here.
        ok.className = 'primary-btn' + (danger ? ' danger' : '');
        box.classList.remove('hidden');
        const close = (value) => {
            box.classList.add('hidden');
            $('modal-extra').textContent = '';
            $('modal-ok').onclick = null;
            $('modal-cancel').onclick = null;
            closeDialog = null;
            resolve(value);
        };
        $('modal-ok').onclick = () => {
            const input = body.querySelector('input');
            close(input ? input.value : true);
        };
        $('modal-cancel').onclick = () => close(null);
        const input = body.querySelector('input');
        if (input) {
            input.focus();
            input.select();
            // Enter is what everyone presses to say "yes": it confirms the
            // dialog instead of doing nothing at all.
            input.addEventListener('keydown', (ev) => {
                if (ev.key !== 'Enter' || ev.isComposing) return;
                ev.preventDefault();
                $('modal-ok').click();
            });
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

function confirmBox(title, message) {
    return modal(title, el('div', undefined, message), 'Delete', true);
}

// A dialog with real choices: each button answers with its action, Cancel answers
// null. The first action is the primary button and the rest sit above it, each
// once (the first used to be listed twice), destructive ones in the danger colour.
function modalChoice(title, bodyNode, actions) {
    if (closeDialog) closeDialog();
    return new Promise((resolve) => {
        const box = $('modal');
        $('modal-title').textContent = title;
        const body = $('modal-body');
        body.textContent = '';
        body.appendChild(bodyNode);
        const extra = $('modal-extra');
        extra.textContent = '';
        let done = false;
        const close = (value) => {
            if (done) return;
            done = true;
            box.classList.add('hidden');
            extra.textContent = '';
            $('modal-ok').onclick = null;
            $('modal-cancel').onclick = null;
            closeDialog = null;
            resolve(value);
        };
        actions.slice(1).forEach((action) => {
            const button = el('button', 'ghost-btn' + (action.danger ? ' danger' : ''), action.label);
            button.onclick = () => close(action);
            extra.appendChild(button);
        });
        const ok = $('modal-ok');
        ok.textContent = actions[0].label;
        ok.className = 'primary-btn' + (actions[0].danger ? ' danger' : '');
        ok.onclick = () => close(actions[0]);
        $('modal-cancel').onclick = () => close(null);
        closeDialog = () => close(null);
        box.classList.remove('hidden');
    });
}

function comparePane(label, text, sub) {
    const pane = el('div', 'compare-pane');
    pane.appendChild(el('div', 'compare-head', label));
    if (sub) pane.appendChild(el('div', 'compare-sub', sub));
    pane.appendChild(el('pre', 'compare-text', text === null || text === undefined ? '(nothing on disk)' : text));
    return pane;
}

function fail(err) {
  const msg = Ipc.errorText(err);
  modal('Zephyr', el('div', undefined, msg), 'Dismiss');
}

// A short line in the status bar. For "that worked": stopping someone with a
// modal to announce a success is a tax, not a feature.
let noticeTimer = 0;
function notice(msg) {
    const line = $('stat-notice');
    line.textContent = msg;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { line.textContent = ''; }, 4000);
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
const joinVault = (name) => {
    const parts = String(name).replace(/\.md$/i, '').split(/[\\/]/)
        .map(s => s.trim().replace(/[:*?"<>|]/g, '').trim())
        .filter(Boolean);
    if (!parts.length) return null;
    return vaultBase() + vaultSep() + parts.join(vaultSep()) + '.md';
};

export { el, icon, modal, ask, confirmBox, modalChoice, comparePane, fail, noticeTimer, notice, closeDialog,
    baseName, relPath, vaultBase, vaultSep, joinVault };
