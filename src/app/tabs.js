// Zephyr — The right-hand panel tabs: outline, unresolved links, orphans, tags and tasks.
import * as Q from '../qol.js';
import * as docs from '../core/documents.js';
import { $, editor, invoke, outlinePanel, preview } from './dom.js';
import { LIST_PAGE, prefs, S, state, store } from './state.js';
import { transport } from './ipc.js';
import { saveSession } from './layout.js';
import { baseName, el, fail, icon, notice } from './modals.js';
import { createNote, navigate, refresh } from './sidebar.js';
import { adopt, refreshSaveBadge, resolveConflict, scrollEditorToLine, setDiskBadge, updateCaret, updateEditorStats,
    writeDocument } from './editor.js';
import { renderPreview, setView } from './preview.js';
import { chipButton, renderBoard, renderGraph } from './views.js';

// ---------- outline, unresolved links, orphans ----------

function renderOutline() {
    outlinePanel.textContent = '';
    if (state.canvas) { outlinePanel.appendChild(el('div', 'empty-note', 'Canvas files have no headings.')); return; }
    if (!state.file) { outlinePanel.appendChild(el('div', 'empty-note', 'No note open.')); return; }
    const heads = Q.outline(editor.value);
    const caretLine = Q.caretPosition(editor.value, editor.selectionStart).line;
    let sel = -1;
    heads.forEach((h, i) => { if (h.line <= caretLine) sel = i; });

    const sec = el('div', 'panel-section');
    sec.appendChild(el('div', 'section-label', `Outline · ${heads.length}`));
    if (!heads.length) sec.appendChild(el('div', 'empty-note', 'No headings yet — a line starting with # counts.'));
    heads.forEach((h, i) => {
        const row = el('div', 'outline-item lvl-' + h.level + (i === sel ? ' selected' : ''));
        row.appendChild(el('span', 'lvl', 'h' + h.level));
        row.appendChild(el('span', 'txt', h.text));
        row.title = `line ${h.line} — click to jump`;
        row.onclick = () => {
            scrollEditorToLine(h.line, true);
            const node = document.getElementById(h.id);
            if (node && preview.contains(node)) node.scrollIntoView({ block: 'start' });
        };
        sec.appendChild(row);
    });
    outlinePanel.appendChild(sec);

    // Links that point at a note nobody has written yet, most-requested first.
    const unresolved = state.index ? Q.unresolvedLinks(state.index) : [];
    const usec = el('div', 'panel-section');
    usec.appendChild(el('div', 'section-label', `Unresolved links · ${unresolved.length}`));
    if (!unresolved.length) usec.appendChild(el('div', 'empty-note', 'Every link points at a note that exists.'));
    for (const u of unresolved.slice(0, 25)) {
        const row = el('div', 'link-item unresolved');
        row.appendChild(icon('i-plus'));
        row.appendChild(el('span', undefined, u.name));
        row.appendChild(el('span', 'link-count', String(u.count)));
        row.title = 'Write this note';
        row.onclick = () => createNote(u.name);
        usec.appendChild(row);
    }
    outlinePanel.appendChild(usec);

    const orphans = state.index ? Q.orphanNotes(state.index) : [];
    const osc = el('div', 'panel-section');
    osc.appendChild(el('div', 'section-label', `Orphan notes · ${orphans.length}`));
    if (!orphans.length) osc.appendChild(el('div', 'empty-note', 'Every note is linked from somewhere.'));
    for (const o of orphans.slice(0, 25)) {
        const row = el('div', 'link-item');
        row.appendChild(icon('i-pencil'));
        row.appendChild(el('span', undefined, baseName(o.name)));
        row.onclick = () => navigate(o.path);
        osc.appendChild(row);
    }
    outlinePanel.appendChild(osc);
}

function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tab').forEach((/** @type {HTMLElement} */ t) => t.classList.toggle('active', t.dataset.tab === tab));
    $('panel-links').classList.toggle('hidden', tab !== 'links');
    $('panel-tasks').classList.toggle('hidden', tab !== 'tasks');
    $('panel-tags').classList.toggle('hidden', tab !== 'tags');
    $('panel-outline').classList.toggle('hidden', tab !== 'outline');
    if (tab === 'tasks') renderTasks();
    if (tab === 'tags') renderTags();
    if (tab === 'outline') renderOutline();
    saveSession();
}

// ---------- tags ----------

// A tag matches itself and everything nested under it: #project shows
// notes tagged #project/alpha too.
const tagMatches = (noteTag, wanted) => noteTag === wanted || noteTag.startsWith(wanted + '/');

function selectTag(tag) {
    state.tagFilter = tag;
    // Full preview hides the right panel; show it until the view changes.
    if (document.body.classList.contains('no-panel')) {
        state.panelPeek = true;
        document.body.classList.remove('no-panel');
    }
    switchTab('tags');
}

function tagRow(tag, count, active) {
    const row = el('div', 'link-item tag-item' + (active ? ' active' : ''));
    row.appendChild(el('span', 'tag', '#' + tag));
    if (count !== undefined) row.appendChild(el('span', 'link-count', String(count)));
    row.onclick = (ev) => {
        if (ev && ev.shiftKey) { S.graphTag = tag; renderGraph(); setView('graph'); return; }
        state.tagFilter = active ? null : tag;
        renderTags();
    };
    return row;
}

function renderTags() {
    if (state.tab !== 'tags') return;
    const panel = $('panel-tags');
    panel.textContent = '';
    if (!state.index) { panel.appendChild(el('div', 'empty-note', 'Open a vault')); return; }
    const all = state.index.tags || [];
    if (state.tagFilter && !all.some(t => tagMatches(t.tag, state.tagFilter))) state.tagFilter = null;

    const current = state.file && !state.canvas && state.index.files.find(f => f.path === state.file);
    const here = el('div', 'panel-section');
    here.appendChild(el('div', 'section-label', 'Tags in this note'));
    if (!current || !current.tags.length) {
        const why = state.canvas ? 'Canvas files are not indexed' : current ? 'No tags — add #tag or tags: in frontmatter' : 'No note open';
        here.appendChild(el('div', 'empty-note', why));
    } else {
        const chips = el('div', 'tag-chips');
        for (const tag of current.tags) {
            const chip = el('span', 'tag tag-chip' + (tag === state.tagFilter ? ' active' : ''), '#' + tag);
            // Shift-click sends the tag to the graph instead of the note list.
            chip.onclick = (ev) => {
                if (ev && ev.shiftKey) { S.graphTag = tag; renderGraph(); setView('graph'); return; }
                state.tagFilter = tag;
                renderTags();
            };
            chips.appendChild(chip);
        }
        here.appendChild(chips);
    }
    panel.appendChild(here);

    if (state.tagFilter) {
        const wanted = state.tagFilter;
        const notes = state.index.files.filter(f => f.tags.some(t => tagMatches(t, wanted)));
        const sec = el('div', 'panel-section');
        const head = el('div', 'section-label tag-filter-head');
        head.appendChild(el('span', undefined, `Notes tagged #${wanted} · ${notes.length}`));
        const clear = el('button', 'tag-clear', '×');
        clear.title = 'Clear tag filter';
        clear.onclick = () => { state.tagFilter = null; renderTags(); };
        head.appendChild(clear);
        sec.appendChild(head);
        for (const f of notes) {
            const row = el('div', 'link-item' + (f.path === state.file ? ' active' : ''));
            row.appendChild(icon('i-link'));
            row.appendChild(el('span', undefined, baseName(f.path)));
            row.onclick = () => navigate(f.path);
            sec.appendChild(row);
        }
        panel.appendChild(sec);
    }

    const sec = el('div', 'panel-section');
    sec.appendChild(el('div', 'section-label', `All tags · ${all.length}`));
    if (!all.length) sec.appendChild(el('div', 'empty-note', 'No tags in this vault yet'));
    for (const t of all) sec.appendChild(tagRow(t.tag, t.count, t.tag === state.tagFilter));
    panel.appendChild(sec);
}

// ---------- one task operation ----------
// A task row is identified by path, line, the task text the index reported and a
// revision just read from disk. The backend changes the marker and the date token
// and nothing else; the answer is an outcome, never a silent success.

const DUE_MARK = '\u{1F4C5}';   // 📅 — the same token the backend looks for

// The checkbox of a task line, mirroring the vault crate's task_marker:
// quote prefixes, then a bullet or ordered marker or nothing, then the box.
// B126: quotes ("> " any number of times) and ordered markers ("1. ",
// "12) ") join bullets and bare boxes, and the box must be followed by a
// space or the end of the line - "[x](url)" is a link whose text is x,
// not a done task.
function taskMarkerOf(line) {
    let pos = 0;
    let rest = line;
    for (;;) {
        const trimmed = rest.replace(/^\s+/, '');
        pos += rest.length - trimmed.length;
        rest = trimmed;
        if (!rest.startsWith('>')) break;
        pos += 1;
        rest = rest.slice(1);
    }
    const first = rest.charAt(0);
    if (first >= '0' && first <= '9') {
        const m = /^\d{1,9}[.)]/.exec(rest);
        if (!m) return null;
        pos += m[0].length;
        rest = rest.slice(m[0].length);
    } else if (first === '-' || first === '*' || first === '+') {
        const after = rest.slice(1);
        const ws = after.length - after.replace(/^\s+/, '').length;
        pos += 1 + ws;
        rest = after.slice(ws);
    }
    if (!rest.startsWith('[')) return null;
    let done = null;
    if (rest.startsWith('[ ]')) done = false;
    else if (rest.startsWith('[x]') || rest.startsWith('[X]')) done = true;
    else return null;
    const after = rest.slice(3);
    if (after !== '' && !/^\s/.test(after)) return null;
    return { start: pos, end: pos + 3, done };
}

function taskTextOf(line) {
    const hit = taskMarkerOf(line);
    return hit === null ? null : line.slice(hit.end).trim();
}

function setTaskState(line, done) {
    const hit = taskMarkerOf(line);
    if (!hit) return null;
    if (hit.done === done) return line;
    return line.slice(0, hit.start) + (done ? '[x]' : '[ ]') + line.slice(hit.end);
}

// Replace, append or drop the calendar token, leaving the rest of the line alone.
function setDueToken(line, due) {
    const at = line.indexOf(DUE_MARK);
    if (at < 0) return due ? line.trimEnd() + ' ' + DUE_MARK + ' ' + due : line;
    let i = at + DUE_MARK.length;
    while (i < line.length && /\s/.test(line[i])) i += 1;
    let j = i;
    while (j < line.length && !/\s/.test(line[j])) j += 1;
    return due ? line.slice(0, i) + due + line.slice(j)
               : line.slice(0, at).trimEnd() + line.slice(j);
}

function applyTaskText(line, opts) {
    let updated = line;
    if (opts.done !== undefined && opts.done !== null) {
        const ticked = setTaskState(updated, !!opts.done);
        if (ticked === null) return null;
        updated = ticked;
    }
    // undefined/null leaves the date alone; "" clears it.
    if (opts.due !== undefined && opts.due !== null) updated = setDueToken(updated, opts.due);
    return updated;
}

// The active buffer takes the same change through the editor's normal path, so
// unrelated edits, the caret and the scroll position survive.
function editActiveTask(t, opts) {
    const off = Q.lineOffset(editor.value, t.line);
    const { start, end } = Q.lineBounds(editor.value, off);
    const line = editor.value.slice(start, end);
    if (taskMarkerOf(line) === null) {
        notice(`line ${t.line} is not a task anymore: ${line.trim()}`);
        return null;
    }
    if (t.text !== null && t.text !== undefined && taskTextOf(line) !== t.text) {
        notice(`line ${t.line} now reads “${line.trim()}” — that row was stale`);
        return null;
    }
    // The checkbox state comes from the line in the buffer, not from the index row:
    // with autosave off, the panel still describes the note as it was on disk, so a
    // second click would tick a task that is already ticked in the editor.
    // `toggle` flips the box; otherwise an absent `done` leaves it alone, so a
    // date-only edit (a Kanban move) never ticks or unticks the task.
    const hit = taskMarkerOf(line);
    const wanted = opts.toggle ? !hit.done : opts.done;
    const updated = applyTaskText(line, { ...opts, done: wanted });
    if (updated === null) { notice(`line ${t.line} is not a task`); return null; }
    if (updated === line) return 'unchanged';
    const caret = editor.selectionStart, scroll = editor.scrollTop;
    editor.value = editor.value.slice(0, start) + updated + editor.value.slice(end);
    const shift = updated.length - line.length;
    editor.selectionStart = editor.selectionEnd = caret > end ? caret + shift : Math.min(caret, start + updated.length);
    editor.scrollTop = scroll;
    editor.dispatchEvent(new Event('input'));
    return 'buffered';
}

async function editTask(t, opts) {
    if (!state.root || !t || !t.file) { fail('Open a vault first (Ctrl+O).'); return false; }
    const session = docs.current(t.file);
    // B127: a date move names the date it replaced and offers Undo. The undo
    // re-applies the old row's date to the same line; the line's text has
    // moved on by then, so the text check is skipped on purpose.
    const dueNote = Q.dueMoveNote(t.due, opts.due);
    const undoEdit = () => editTask({ ...t, text: null }, { done: t.done, due: t.due || '' });
    // A tick in the note you are looking at always goes through the buffer, dirty
    // or not: editing the file underneath an open editor is what lost unsaved
    // paragraphs, and clicking a checkbox should mean the same thing whether the
    // note was already dirty or not. Unresolved states go to the resolve flow, not
    // to an edit layered on top of them.
    if (t.file === state.file && session && !session.readOnly &&
        (session.state === 'clean' || session.state === 'pending')) {
        const outcome = editActiveTask(t, opts);
        if (outcome === null) { await refresh(true); return false; }
        if (outcome === 'buffered') {
            renderPreview();
            renderOutline();
            updateEditorStats();
            updateCaret();
            // B127: the date move names the date it replaced, and Undo is there.
            if (dueNote) notice(dueNote, { label: 'Undo', run: undoEdit });
            else notice(prefs.autosaveMs ? 'Changed in the buffer — it will be saved shortly'
                : 'Changed in the buffer — it stays unsaved until you save');
        } else {
            notice('Already as it should be');
        }
        if (state.tab === 'tasks') renderTasks();
        if (state.view === 'board') renderBoard();
        return true;
    }
    // Another document's unsaved bytes are not on disk yet: land them first, or
    // the tick would write a version nobody is looking at.
    if (session && session.dirty) {
        docs.clearFlush(session);
        const wrote = await writeDocument(session);
        if (wrote.status !== 'saved') return await resolveConflict(session);
    }
    let disk;
    try { disk = await invoke('file_state', { path: t.file }); } catch (e) { fail(e); return false; }
    if (disk.unreadable) {
        // B108: cannot be read right now is not gone — say so, close nothing.
        fail(`${baseName(t.file)} cannot be read right now.`);
        return false;
    }
    if (!disk.exists) {
        fail(`${baseName(t.file)} is no longer on disk.`);
        await refresh(true);
        return false;
    }
    // A toggle is resolved here, against the line as it is on disk: the backend
    // only sets an explicit state, and a null `done` means "leave the box alone".
    // The revision of that same read is the one the edit must match.
    let done = opts.done === undefined ? null : opts.done;
    let prevDone = null;
    if (opts.toggle) {
        let read;
        try { read = await invoke('read_file', { path: t.file }); } catch (e) { fail(e); return false; }
        const off = Q.lineOffset(read.content, t.line);
        const { start, end } = Q.lineBounds(read.content, off);
        const hit = taskMarkerOf(read.content.slice(start, end).replace(/\r$/, ''));
        if (hit === null) {
            notice(`line ${t.line} is not a task anymore`);
            await refresh(true);
            return false;
        }
        prevDone = hit.done;
        done = !hit.done;
        disk = { exists: true, revision: read.revision };
    }
    let outcome;
    try {
        outcome = await invoke('apply_task_edit', {
            path: t.file,
            line: t.line,
            expectedText: t.text === undefined ? null : t.text,
            expectedRevision: disk.revision,
            done,
            due: opts.due === undefined ? null : opts.due
        });
    } catch (e) { fail(e); return false; }
    if (outcome.status === 'saved' || outcome.status === 'unchanged') {
        if (session && docs.current(t.file) === session) {
            const settled = await docs.reload(session, transport).catch(() => null);
            if (settled && settled.status === 'reloaded') adopt(settled.session);
            else if (settled && settled.status === 'conflict') {
                notice('You typed in this note while the tick landed — nothing was replaced');
                setDiskBadge(true);
                refreshSaveBadge();
            }
        }
        if (outcome.status === 'unchanged') {
            notice('Already as it should be');
        } else if (dueNote) {
            // B127: the date is named, and Undo is offered.
            notice(dueNote, { label: 'Undo', run: undoEdit });
        } else {
            // "Reopened" only when the box really was ticked before - B127:
            // a date move used to report it for every move.
            const wasDone = prevDone === null ? t.done : prevDone;
            notice(done === true ? 'Task ticked'
                : done === false && wasDone === true ? 'Task reopened'
                : opts.due === '' ? 'Due date cleared' : 'Due date set');
        }
        await refresh(true);
        return true;
    }
    if (outcome.status === 'stale') {
        notice(outcome.message || 'That row no longer matches the file');
        await refresh(true);
        return false;
    }
    if (outcome.status === 'conflict') {
        notice('Something changed this note outside Zephyr');
        const open = docs.current(t.file);
        if (open) await resolveConflict(open);
        await refresh(true);
        return false;
    }
    if (outcome.status === 'missing') {
        fail(`${baseName(t.file)} is no longer on disk.`);
        await refresh(true);
        return false;
    }
    fail(outcome.message || 'The task edit did not land.');
    return false;
}

// The Tasks and Tags panels are drawn only while their tab is showing:
// switchTab draws them on the way in, so a hidden one is never out of date
// when it is seen. A vault refresh used to rebuild every task row on every
// autosave, behind the Links tab.
function renderTasks() {
    if (state.tab !== 'tasks') return;
    const panel = $('panel-tasks');
    // "Show more" rebuilds the panel: keep the focus on the next page button
    // instead of dropping a keyboard user to the page body.
    const hadMoreFocus = !!(document.activeElement && document.activeElement.classList
        && document.activeElement.classList.contains('list-more'));
    panel.textContent = '';
    if (!state.index) { panel.appendChild(el('div', 'empty-note', 'Open a vault')); return; }
    const modes = [['all', 'all'], ['open', 'open'], ['done', 'done'], ['note', 'this note']];
    const chips = el('div', 'task-filters');
    for (const [mode, label] of modes) {
        const chip = el('button', 'chip-btn' + (prefs.taskMode === mode ? ' active' : ''), label);
        chip.onclick = () => { prefs.taskMode = mode; Q.savePrefs(store, prefs); renderTasks(); };
        chips.appendChild(chip);
    }
    panel.appendChild(chips);

    const onNote = prefs.taskMode === 'note';
    const tasks = Q.taskFilter(state.index.tasks, {
        mode: onNote ? 'all' : prefs.taskMode,
        note: onNote ? state.file : null
    });
    const all = state.index.tasks;
    const done = tasks.filter(t => t.done).length;
    panel.appendChild(el('div', 'task-summary',
        `${done} shown · ${all.filter(t => t.done).length} of ${all.length} done in the vault`));
    if (!tasks.length) {
        panel.appendChild(el('div', 'empty-note',
            onNote ? 'No `- [ ]` tasks in this note.' : 'No `- [ ]` tasks match this filter.'));
        return;
    }
    // Grouped by file, and the note you are reading leads the list.
    const groups = Q.groupTasks(tasks).sort((a, b) =>
        (a[0] === state.file ? -1 : 0) - (b[0] === state.file ? -1 : 0) || a[0].localeCompare(b[0]));
    // A long list is drawn a page at a time; the rest is one click away.
    let budget = state.tasksShown;
    for (const [path, list] of groups) {
        if (budget <= 0) break;
        const group = el('div', 'task-group');
        group.appendChild(el('div', 'section-label', baseName(path)));
        for (const t of list) {
            if (budget-- <= 0) break;
            const row = el('div', 'task-row' + (t.done ? ' done' : ''));
            const box = el('span', 'task-box' + (t.done ? ' done' : ''));
            box.textContent = t.done ? '✓' : '';
            row.appendChild(box);
            const body = el('div');
            body.appendChild(el('div', 'task-text', t.text || '(empty task)'));
            row.appendChild(body);
            // The line number is a button of its own: open the note at that line.
            const jump = el('button', 'chip-btn task-jump', `line ${t.line}`);
            jump.title = 'Open this note at line ' + t.line;
            jump.onclick = (ev) => {
                ev.stopPropagation();
                navigate(t.file).then((ok) => { if (ok) scrollEditorToLine(t.line, true); });
            };
            row.appendChild(jump);
            row.onclick = () => editTask(t, { toggle: true });
            group.appendChild(row);
        }
        panel.appendChild(group);
    }
    if (tasks.length > state.tasksShown) {
        const more = chipButton(`Show ${Math.min(LIST_PAGE, tasks.length - state.tasksShown)} more`
            + ` (${tasks.length - state.tasksShown} not shown)`, false, () => {
            state.tasksShown += LIST_PAGE;
            renderTasks();
        }, 'Draw the next page of tasks');
        more.classList.add('list-more');
        panel.appendChild(more);
    }
    if (hadMoreFocus) {
        const next = /** @type {HTMLElement | null} */ (panel.querySelector('.list-more'));
        if (next) next.focus();
    }
}

export { renderOutline, switchTab, tagMatches, selectTag, tagRow, renderTags, DUE_MARK,
    taskMarkerOf, taskTextOf, setTaskState, setDueToken, applyTaskText, editActiveTask, editTask, renderTasks };
