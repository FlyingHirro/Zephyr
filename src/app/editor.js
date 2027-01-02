// Zephyr — The editor: dirty and saved state, writes, conflicts with the disk, closing the window, caret and stats.
import * as Q from '../qol.js';
import * as docs from '../core/documents.js';
import * as Navigation from '../core/navigation.js';
import { $, diskBadge, editor, fileTitle, invoke, preview, saveState } from './dom.js';
import { prefs, S, state } from './state.js';
import { transport } from './ipc.js';
import { baseName, comparePane, el, fail, modalChoice, notice, relPath } from './modals.js';
import { refresh } from './sidebar.js';
import { applyView, renderLinks, renderPreview } from './preview.js';
import { ensureDrawing } from './views.js';
import { renderOutline } from './tabs.js';
import { closeCellEditor } from './editing.js';

// ---------- saving ----------

function markSaved(label) {
    saveState.className = 'save-state saved';
    saveState.textContent = label;
}

function markDirty() {
    saveState.className = 'save-state dirty';
    saveState.textContent = 'Unsaved…';
}

function setDiskBadge(on) {
    diskBadge.classList.toggle('hidden', !on);
}

// The badge states a real outcome. A preference (autosave on or off) is not a
// document state and never writes "Saved" by itself.
function refreshSaveBadge() {
    const session = docs.current(state.file);
    if (!session) {
        saveState.className = 'save-state';
        saveState.textContent = '';
        return;
    }
    if (session.state === 'conflict') { saveState.className = 'save-state conflict'; saveState.textContent = 'changed outside — resolve'; }
    else if (session.state === 'missing') { saveState.className = 'save-state conflict'; saveState.textContent = 'gone from disk — resolve'; }
    else if (session.state === 'blocked') { saveState.className = 'save-state conflict'; saveState.textContent = 'save failed — resolve'; }
    else if (session.dirty) markDirty();
    else if (session.readOnly) { saveState.className = 'save-state'; saveState.textContent = 'read-only'; }
    else markSaved(session.savedAt
        ? 'Saved ' + new Date(session.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : 'Opened');
}

// While a write or a navigation is in flight the document cannot be edited, so no
// bytes can arrive that the response does not describe. Locks are counted, not
// boolean: a navigation locks the transition, the save it performs locks its own
// write, and the inner one finishing must not unlock the outer one.
let lockDepth = 0;
function lockEditor(on) {
    lockDepth = Math.max(0, lockDepth + (on ? 1 : -1));
    const locked = lockDepth > 0;
    editor.readOnly = locked;
    if (S.drawing) S.drawing.setLocked(locked);
    document.body.classList.toggle('writing', locked);
}

// Locking is a transition tool, not a save tool: an ordinary autosave must not
// swallow keystrokes. The engine already keeps bytes typed during a write dirty.
// A write already in flight is not a failure: wait for it to answer, then save
// whatever is still unsaved. Reporting `busy` to a caller that only knows saved,
// clean or conflict sent it to the "Outside change" dialog with nothing outside.
async function writeDocument(session, options) {
    const lock = !!(options && options.lock);
    if (lock) lockEditor(true);
    try {
        let result = await docs.save(session, transport);
        for (let tries = 0; result.status === 'busy' && tries < 20; tries++) {
            if (session.writePromise) await session.writePromise.catch(() => {});
            // Let the in-flight save() settle its session before looking again.
            await Promise.resolve();
            result = await docs.save(session, transport);
        }
        if (result.status === 'saved') afterSave(session);
        return result;
    } finally {
        if (lock) lockEditor(false);
    }
}

function afterSave(session) {
    setDiskBadge(false);
    refreshSaveBadge();
    // Bytes typed while the write was in flight are newer than what landed: the
    // editor keeps them and the document stays unsaved.
    if (session.type === 'note' && session.path === state.file && editor.value !== session.content) {
        docs.touch(session, editor.value);
        refreshSaveBadge();
        notice('Kept as unsaved: you typed while it was writing');
    }
    clearTimeout(S.indexTimer);
    // B134: a save changes one note's bytes - the backend patches the cached
    // index from the changed paths in a few milliseconds. Forcing a full
    // rebuild here sent the whole vault's index back over IPC on every burst
    // of typing: 26 MB at 9,836 notes, 3.4 MB at 1,198.
    S.indexTimer = setTimeout(() => refresh(), 800);
}

async function saveDocument(session) {
    const result = await writeDocument(session);
    if (result.status === 'saved' || result.status === 'clean' || result.status === 'busy') return result;
    refreshSaveBadge();
    await resolveConflict(session);
    refreshSaveBadge();
    return result;
}

// Ctrl+S: one attempt per document, no save queued behind it.
async function saveNow() {
    const session = docs.current(state.file);
    if (!session) { fail('Nothing open — there is nowhere to save to.'); return; }
    if (session.readOnly) { notice('That board is read-only: Zephyr will not write it'); return; }
    docs.clearFlush(session);
    const result = await writeDocument(session);
    if (result.status === 'clean') { notice('Nothing to save'); return; }
    if (result.status === 'busy') { notice('That document is already being written'); return; }
    if (result.status === 'saved') { notice('Saved'); return; }
    // The badge says "save failed" now, and still does if the dialog is dismissed.
    refreshSaveBadge();
    await resolveConflict(session);
    refreshSaveBadge();
}

// Leaving a document: its pending write lands, or the user decides what happens
// to the draft. Nothing is thrown away silently. Any document can be settled, not
// just the one on screen, because navigation may be about to replace it.
// The decisions of leaving and opening live in core/navigation.js; the dialogs,
// the editor lock and the messages are this page's.
const navigation = Navigation.create({
    docs,
    read: (path, type) => (type === 'canvas'
        ? invoke('read_canvas', { path })
        : invoke('read_file', { path })),
    write: (session) => writeDocument(session, { lock: true }),
    autosaveMs: () => prefs.autosaveMs,
    askLeave: (session, reason) => leaveChoice(session, reason),
    resolve: (session) => resolveConflict(session),
    discarded: (session) => {
        if (session.path !== state.file) return;
        editor.load(session.content);
        renderPreview();
        updateEditorStats();
        updateCaret();
        applyView();
        refreshSaveBadge();
    },
    lock: (on) => lockEditor(on),
    beforeOpen: () => closeCellEditor(false),
    readFailed: (e, stale) => {
        // The badge is repainted, so it cannot claim a state the session no
        // longer has.
        if (!stale) fail(e);
        refreshSaveBadge();
    },
});

function leaveChoice(session, reason) {
    const body = el('div', undefined,
        `${reason}: ${baseName(session.path)} has unsaved changes, and autosave is off, so nothing has been written yet.`);
    return modalChoice('Unsaved changes', body, [
        { kind: 'save', label: 'Save it' },
        { kind: 'discard', label: 'Throw it away', danger: true },
    ]);
}

// Plain files on disk, so something else may edit them while you type. A
// different revision plus unsaved keystrokes is a conflict, not a silent win.
async function checkDisk() {
    if (!state.root || !state.file) return;
    const session = docs.current(state.file);
    if (!session) return;
    // A conflict is never dismissed by the watcher: only the user resolves it.
    if (session.state === 'conflict' || session.state === 'missing' || session.state === 'blocked') return;
    let disk;
    try { disk = await invoke('file_state', { path: state.file }); } catch (_) { return; }
    if (docs.current(state.file) !== session) return;
    if (disk.unreadable) {
        // B108: cannot be read right now is not deleted — a lock or a dropped
        // network drive must not close the note or discard the draft. The save
        // path reports read errors honestly on its own.
        return;
    }
    if (!disk.exists) {
        if (session.dirty) {
            // B97: pass the transport so the draft is journaled the moment the
            // file is found gone — the dialog's promise needs the journal behind it.
            await docs.markMissing(session, `${baseName(state.file)} was deleted outside Zephyr. Your draft is still here.`, transport);
            refreshSaveBadge();
            await resolveConflict(session);
        } else {
            notice(`${baseName(state.file)} was deleted outside Zephyr`);
            docs.close(state.file);
            state.file = null;
            state.canvas = null;
            editor.load('');
            fileTitle.textContent = '—';
            document.title = 'Zephyr';
            refreshSaveBadge();
            applyView();
            renderLinks();
        }
        return;
    }
    if (disk.revision === session.diskRevision) { setDiskBadge(false); refreshSaveBadge(); return; }
    if (session.dirty) {
        // Capture the disk version now, through the same initialization a failed save
        // uses, so an overwrite later replaces exactly this version.
        await docs.markConflict(session, transport,
            'Something changed this file outside Zephyr while you were typing.');
        setDiskBadge(true);
        refreshSaveBadge();
        notice('Changed outside Zephyr while you were typing — click “changed on disk” to resolve');
        return;
    }
    // Nothing unsaved: adopt the outside version, keeping the caret and the scroll.
    const outcome = await docs.reload(session, transport).catch(() => null);
    if (!outcome) { fail('The outside version could not be read; nothing was replaced.'); return; }
    if (outcome.status === 'reloaded') { adopt(outcome.session); return; }
    if (outcome.status === 'conflict') {
        // Keystrokes landed while the disk version was being read. The draft stays
        // and the outside version waits for a decision, instead of wiping the edit.
        setDiskBadge(true);
        refreshSaveBadge();
        notice('You typed while the outside version was arriving — nothing was replaced');
        return;
    }
    fail(outcome.message || 'The outside version could not be read; nothing was replaced.');
}

// A document the engine already knows about, painted again without a new read.
function adopt(session) {
    if (session.path !== state.file) return;
    if (session.type === 'canvas') {
        state.canvas = session.content;
        const view = ensureDrawing();
        view.setData(session.content);
        view.setReadOnly(session.readOnly);
        view.setSnap(prefs.canvasSnap);
        view.resize();
    } else {
        // The outside version replaces the text without becoming an undo step:
        // Ctrl+Z must not bring back what it replaced.
        const caret = editor.selectionStart, scroll = editor.scrollTop;
        editor.reload(session.content);
        editor.selectionStart = editor.selectionEnd = caret;
        editor.scrollTop = scroll;
        if (state.view !== 'edit') renderPreview();
        renderOutline();
    }
    setDiskBadge(false);
    refreshSaveBadge();
    updateEditorStats();
    updateCaret();
}

async function showCompare(session, kept) {
    const cmp = docs.compare(session);
    const body = el('div', 'compare');
    // B124: the draft and the disk pane mark the lines each side does not
    // share - the conflict itself. The reference versions stay plain.
    body.appendChild(comparePane('Your draft', cmp.mine, cmp.editRevision, cmp.theirs));
    body.appendChild(comparePane('On disk', cmp.theirs, cmp.diskRevision, cmp.mine));
    body.appendChild(comparePane('Last saved by Zephyr', cmp.saved, cmp.savedRevision));
    if (kept) body.appendChild(comparePane('Kept by the backend', kept.content, `${kept.message} · ${new Date(kept.saved_ms).toLocaleString()}`));
    await modalChoice('Three versions of this file', body, [{ kind: 'back', label: 'Back' }]);
}

// The conflict dialog keeps offering its four actions until one of them settles.
async function resolveConflict(session) {
    if (session && docs.current(session.path) !== session) session = docs.current(session.path);
    if (!session) return true;
    if (session.state === 'missing') return await resolveMissing(session);
    let kept = null;
    try { kept = await docs.journal(session, transport); } catch (_) { kept = null; }
    const body = el('div');
    body.appendChild(el('div', undefined, session.lastError || 'The file on disk is not the version Zephyr read.'));
    body.appendChild(el('div', 'sub', kept
        ? 'Your draft is also kept in .zephyr-journal/ until this is resolved.'
        : 'Nothing was written. Your draft is still in the editor.'));
    // A write that failed (a locked file, a permission error) is not an outside
    // change: say so, and offer a retry that still checks the disk version.
    for (;;) {
        // Looked at each round: a retry that meets an outside edit is a conflict.
        const failed = session.state === 'blocked';
        const action = await modalChoice(failed ? 'Save failed' : 'Outside change', body, [
            { kind: 'compare', label: 'Compare' },
            { kind: 'copy', label: 'Save a copy' },
            { kind: 'disk', label: 'Reload the disk version', danger: true },
            failed ? { kind: 'mine', label: 'Try saving again' }
                : { kind: 'mine', label: 'Overwrite the disk', danger: true },
        ]);
        if (!action) return false;
        if (action.kind === 'compare') { await showCompare(session, kept); continue; }
        if (action.kind === 'copy') {
            const copy = await docs.keepCopy(session, transport);
            notice(copy.status === 'copied' ? `Copy written as ${baseName(copy.path)}` : `The copy did not land: ${copy.message}`);
            if (copy.status === 'copied') await refresh(true);
            continue;
        }
        if (action.kind === 'disk') {
            const outcome = await docs.reload(session, transport).catch((e) => { fail(e); return null; });
            if (!outcome) return false;
            if (outcome.status === 'conflict') {
                notice('You typed while the disk version was arriving. Nothing was replaced.');
                refreshSaveBadge();
                continue;
            }
            if (outcome.status !== 'reloaded') {
                fail(outcome.message || 'The disk version could not be read; nothing was replaced.');
                return false;
            }
            adopt(outcome.session);
            notice('Reloaded the outside version; your draft was dropped deliberately');
            const left = docs.current(outcome.session.path);
            return !left || !left.dirty;
        }
        lockEditor(true);
        try {
            const result = await docs.overwrite(session, transport);
            if (result.status === 'saved') { afterSave(session); notice(failed ? 'Saved' : 'Overwritten deliberately'); return !session.dirty; }
            if (result.status === 'conflict') body.firstChild.textContent = session.lastError;
            notice(result.message || 'That write did not land.');
        } finally {
            lockEditor(false);
        }
    }
}

async function resolveMissing(session) {
    const body = el('div', undefined,
        `${baseName(session.path)} is no longer on disk. Your draft is still here, so nothing has been lost.`);
    const action = await modalChoice('File is gone', body, [
        { kind: 'write', label: 'Write it back' },
        { kind: 'close', label: 'Close this document', danger: true },
    ]);
    if (!action) return false;
    if (action.kind === 'write') {
        const result = await docs.recreate(session, transport);
        if (result.status === 'created') {
            refreshSaveBadge();
            await refresh(true);
            notice('Written back');
            return true;
        }
        fail(result.message || 'It could not be written back.');
        return false;
    }
    docs.close(session.path);
    if (session.path === state.file) {
        state.file = null;
        state.canvas = null;
        editor.load('');
        fileTitle.textContent = '—';
        document.title = 'Zephyr';
        refreshSaveBadge();
        applyView();
        renderLinks();
    }
    await refresh(true);
    return true;
}

// Everything unsaved, in order, until the disk agrees. Used by a vault switch
// and a window close: neither may move on while a document is unresolved.
async function settleEverything(reason) {
    const pending = docs.dirty();
    if (!pending.length) return true;
    if (!prefs.autosaveMs) {
        // Hiro's request: the count alone left the person guessing which
        // notes were meant. The names go in, vault-relative so two files
        // called Gamma.md in different folders stay distinct.
        const names = pending.map((s) => relPath(s.path)).join(', ');
        const body = el('div', undefined,
            `${reason}: ${pending.length} document${pending.length === 1 ? '' : 's'} still have unsaved changes: ${names}.`);
        const action = await modalChoice('Unsaved changes', body, [
            { kind: 'save', label: 'Save them all' },
            { kind: 'discard', label: 'Throw them away', danger: true },
        ]);
        if (!action) return false;
        if (action.kind === 'discard') { await discardAll(pending); return true; }
    }
    // Every unresolved document gets its own decision, and the flush runs again
    // after them: resolving the first one is not permission to drop the rest.
    for (let round = 0; round < 5; round++) {
        lockEditor(true);
        let result;
        try {
            result = await docs.flush(transport);
        } finally {
            // A write that rejects must not leave the editor locked forever.
            lockEditor(false);
        }
        if (result.ok && !docs.dirty().length) { refreshSaveBadge(); return true; }
        // B149: a save that never lands used to hold the close forever with no
        // word. The flush now answers after its limit; the drafts go to the
        // journal - what is known - and the user decides: close anyway (the
        // late write still lands on its own), or keep working.
        if (!result.ok && result.message === 'the save did not finish in time') {
            const names = [];
            let journaled = false;
            for (const path of result.unresolved) {
                const stuck = docs.current(path);
                if (!stuck) continue;
                names.push(relPath(stuck.path));
                const outcome = await docs.journalNow(stuck, transport,
                    'the save did not finish before the close; the draft is kept');
                journaled = journaled || Boolean(outcome);
            }
            const what = names.length ? names.join(', ') : 'the drafts';
            const body = el('div', undefined,
                `${what} did not save in time. `
                + (journaled ? 'The draft is in the journal.'
                    : 'The draft could not be journaled - closing loses it.')
                + ' Close anyway?');
            const action = await modalChoice(reason, body, [
                { kind: 'close', label: 'Close anyway', danger: true },
                { kind: 'wait', label: 'Keep working' },
            ]);
            if (action && action.kind === 'close') { refreshSaveBadge(); return true; }
            return false;
        }
        // The documents that did not land are blocked, so the badge says "save failed"
        // instead of the "Unsaved" the last keystroke left there.
        refreshSaveBadge();
        notice('Nothing moved until the conflict is resolved');
        for (const path of result.unresolved) {
            const stuck = docs.current(path);
            if (stuck && !(await resolveConflict(stuck))) return false;
        }
        if (!docs.dirty().length) { refreshSaveBadge(); return true; }
    }
    notice('Some documents are still unresolved');
    return false;
}

// "Throw them away" drops each draft but keeps its session, like navigation.settle's
// discard: the caller may still back out (a cancelled folder picker), and the note
// on screen must stay a real, savable document rather than an editor with nothing
// behind it. A file that is gone has no saved version to go back to, so it closes.
//
// B100: the discard re-reads the disk (docs.discard), so a session that was in
// conflict adopts the outside version instead of keeping its unverified revision —
// the note on screen becomes what the disk holds, and the next save cannot
// replace it silently.
async function discardAll(sessions) {
    for (const session of sessions) {
        if (session.state === 'missing') {
            docs.close(session.path);
            if (session.path === state.file) {
                state.file = null;
                state.canvas = null;
                editor.load('');
                fileTitle.textContent = '—';
                document.title = 'Zephyr';
                applyView();
                renderLinks();
            }
            continue;
        }
        await docs.discard(session, transport);
        if (session.path === state.file) adopt(session);
    }
    refreshSaveBadge();
}

async function requestClose() {
    if (S.closing) return;
    S.closing = true;
    try {
        if (!(await settleEverything('Closing Zephyr'))) {
            // Declined or failed: hand the window's guard back to idle, so the next
            // close request gets the same protection instead of slipping past it.
            await invoke('close_cancel').catch(() => {});
            notice('Still open: the unsaved draft is still here');
            return;
        }
        await invoke('close_window');
    } catch (e) {
        await invoke('close_cancel').catch(() => {});
        fail(e);
    } finally { S.closing = false; }
}

function updateEditorStats() {
    if (state.canvas && S.drawing) {
        const s = S.drawing.stats();
        $('stat-words').textContent = `${s.nodes} nodes`;
        $('stat-chars').textContent = `${s.edges} edges`;
        $('stat-read').textContent = 'canvas';
        return;
    }
    const text = editor.value;
    const words = text.split(/\s+/).filter(Boolean).length;
    $('stat-words').textContent = `${words} words`;
    $('stat-chars').textContent = `${text.length} chars`;
    $('stat-read').textContent = words ? `${Q.readingTime(words)} min read` : '—';
}

// Where the caret is, and what is selected: the numbers people actually
// ask "how many words have I highlighted" about.
function updateCaret() {
    // A canvas has no caret; the figures before it already say "canvas".
    if (state.canvas) {
        $('stat-caret').textContent = '';
        $('stat-sel').textContent = '';
        $('stat-sel-sep').classList.toggle('hidden', true);
        return;
    }
    const pos = Q.caretPosition(editor.value, editor.selectionStart);
    $('stat-caret').textContent = `line ${pos.line}, col ${pos.col}`;
    const sel = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    const words = sel ? Q.selectionWords(sel) : 0;
    $('stat-sel').textContent = words ? `${words} selected` : '';
    $('stat-sel-sep').classList.toggle('hidden', !words);
}

function scrollEditorToLine(line, select) {
    const off = Q.lineOffset(editor.value, line);
    if (select) editor.selectionStart = off, editor.selectionEnd = Q.lineBounds(editor.value, off).end;
    editor.focus();
    editor.scrollToLine(line);
    updateCaret();
}

// [[Note#Some Heading]] and [text](#some-heading) both land somewhere.
function jumpToAnchor(anchor) {
    if (!anchor) return;
    const node = document.getElementById(anchor);
    if (node && preview.contains(node)) { node.scrollIntoView({ block: 'start' }); return; }
    const head = Q.outline(editor.value).find(h => h.id === anchor || h.id.startsWith(anchor + '-'));
    if (head) scrollEditorToLine(head.line, true);
}

// B98: with autosave off, a reload or a crash keeps whatever the journal holds.
// Dirty documents are journaled on an interval — deduped by the engine, so the
// same bytes are never written twice — and a reload then costs at most one
// interval of typing, recoverable from .zephyr-journal/.
export const DRAFT_JOURNAL_MS = 10_000;
function startDraftJournal() {
    setInterval(() => {
        for (const session of docs.dirty()) {
            if (session.dirty && !session.readOnly) {
                docs.journalNow(session, transport, 'draft kept while you type').catch(() => {});
            }
        }
    }, DRAFT_JOURNAL_MS);
}

export { markSaved, markDirty, setDiskBadge, refreshSaveBadge, lockDepth, lockEditor, writeDocument, afterSave,
    saveDocument, saveNow, navigation, leaveChoice, checkDisk, adopt, showCompare, resolveConflict, resolveMissing,
    settleEverything, discardAll, requestClose, updateEditorStats, updateCaret, scrollEditorToLine,
    jumpToAnchor, startDraftJournal };
