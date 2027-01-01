// Zephyr — The vault: opening it, re-indexing, the file tree, navigation, create/rename/delete and search.
import * as Q from '../qol.js';
import * as docs from '../core/documents.js';
import { $, canvasNameBtn, canvasNameInput, drawingCanvas, editor, fileTitle, findBar, invoke, renameInput, results,
    searchInput, tree } from './dom.js';
import { LIST_PAGE, prefs, S, state, store } from './state.js';
import { transport } from './ipc.js';
import { applyChrome, restoreSession, saveSession } from './layout.js';
import { ask, askTarget, baseName, confirmBox, el, fail, icon, joinVault, modalChoice, notice, relPath,
    vaultBase, vaultSep } from './modals.js';
import { checkDisk, lockEditor, navigation, refreshSaveBadge, resolveConflict, scrollEditorToLine, setDiskBadge,
    settleEverything, updateCaret, updateEditorStats, writeDocument } from './editor.js';
import { applyView, assetUrls, renderLinks, renderPreview } from './preview.js';
import { board, database, ensureDrawing, invalidateMeta, renderBoard, renderGraph, renderTable } from './views.js';
import { renderOutline, renderTags, renderTasks } from './tabs.js';
import { hideSuggestions, runFind } from './editing.js';
import { renderSettings, settingsOpen } from './settings.js';
import { quiet } from './events.js';

// A comparator per sort mode. "recent" ranks every path once, up front: the
// comparator used to read pins and recents out of localStorage on every
// comparison, some 130,000 JSON parses to sort a 10,000-note tree.
function treeSorter(mode, pinned) {
    const byName = (a, b) => a.name.localeCompare(b.name);
    if (mode === 'mtime') return (a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0) || byName(a, b);
    if (mode === 'words') return (a, b) => (b.words || 0) - (a.words || 0) || byName(a, b);
    if (mode === 'recent') {
        const order = new Map(Q.recentPaths(store, state.root).map((p, i) => [p, i]));
        const rank = (path) => (pinned.has(path) ? -1 : order.has(path) ? order.get(path) : 1000);
        return (a, b) => rank(a.path) - rank(b.path) || byName(a, b);
    }
    return byName;
}

// ---------- vault ----------

async function pickVault() {
    // Unsaved work is resolved before the backend changes the active vault,
    // so a draft can never be aimed at the new vault's matching path.
    if (!(await settleEverything('Opening a different vault'))) return;
    let chosen = null;
    try {
        // The backend shows the picker and remembers the folder: every
        // file command is then confined to it.
        chosen = await invoke('open_vault');
    } catch (e) {
      fail('Could not open the folder picker: ' + (e && e.message ? e.message : e));
        return;
    }
    if (!chosen) return;
    // B101: the picker does not block the window. Text typed while it was
    // open is newer than the settle above, so settle once more before the
    // old vault's documents are dropped — otherwise those keystrokes are
    // lost with the sessions below.
    if (!(await settleEverything('Opening a different vault'))) return;
    await adoptVault(chosen);
}

// Everything that belonged to the old vault is dropped at once: sessions,
// believed revisions, pending timers and caches. The page never chooses the
// folder, it only adopts the answer — the picker's, or the remembered one.
async function adoptVault(chosen) {
    navigation.cancel();
    docs.closeAll();
    clearTimeout(S.searchTimer); clearTimeout(S.previewTimer);
    clearTimeout(S.indexTimer); clearTimeout(S.outlineTimer); clearTimeout(S.metaTimer);
    state.root = chosen;
    state.file = null;
    state.canvas = null;
    state.view = 'edit';
    state.prevView = 'edit';
    state.index = null;
    state.canvases = [];
    state.folders = [];
    state.selFolder = '';
    database.reset();              // a new vault gets a fresh try, even after a failure
    dismissedDrafts.clear();       // a new vault gets its own draft questions
    state.tagFilter = null;
    state.tasksShown = LIST_PAGE;
    board.reset();
    S.graphTag = null;
    S.keptDrafts = [];
    assetUrls.clear();
    editor.load('');
    editor.readOnly = false;
    fileTitle.textContent = '—';
    document.title = 'Zephyr';
    refreshSaveBadge();
    applyView();
    await refresh(true);
    await restoreSession();
}

// One refresh at a time. A request that arrives while one is running is not
// dropped and not run in parallel: it marks one more pass, which starts when the
// current one ends, so a change that landed mid-scan is always picked up and
// a burst of watcher events costs two scans, not twenty.
let refreshing = null, refreshAgain = false, refreshForce = false;
function refresh(force) {
    refreshForce = refreshForce || !!force;
    if (refreshing) { refreshAgain = true; return refreshing; }
    refreshing = (async () => {
        try {
            do {
                refreshAgain = false;
                const forced = refreshForce;
                refreshForce = false;
                await refreshOnce(forced);
            } while (refreshAgain && state.root);
        } finally {
            refreshing = null;
        }
    })();
    return refreshing;
}

// B134 stage 2: backlinks arrive per note - the refresh no longer carries the
// vault's table - and the move/rename warnings ask for them like the links
// panel does.
const backlinksFor = (p) => invoke('get_backlinks', { root: state.root, filename: p }).catch(() => []);

// B134 stage 3: fold the recorded changes into the page's copy of the index.
// The tree, the board and the graph sort what they draw, so the merge only
// has to be right about which entries exist - never about their order. A
// note the delta does not mention is the note the page already has.
function mergeDelta(index, reply) {
    const files = new Map(index.files.map((f) => [f.path, f]));
    for (const f of reply.files) files.set(f.path, f);
    for (const p of reply.removed) files.delete(p);
    const nodes = new Map(index.nodes.map((n) => [n.id, n]));
    for (const n of reply.nodes) nodes.set(n.id, n);
    for (const id of reply.removed_nodes) nodes.delete(id);
    const changed = new Set(reply.tasks.map((t) => t.file));
    for (const p of reply.removed) changed.add(p);
    const tasks = index.tasks.filter((t) => !changed.has(t.file));
    for (const t of reply.tasks) tasks.push(...t.tasks);
    return {
        ...index,
        generation: reply.generation,
        generated_ms: reply.generated_ms,
        files: [...files.values()],
        nodes: [...nodes.values()],
        tasks,
        tags: reply.tags || index.tags,
        stats: reply.stats || index.stats,
    };
}

async function refreshOnce(force) {
    const root = state.root;
    if (!root) return;
    let index, canvases, folders;
    try {
        // B134 stage 3: a normal refresh asks for the changes since the
        // page's generation and folds them into its copy of the index; a
        // forced one (a rename, a move, a conflict), the first load, and any
        // reply without a recorded chain still take the whole slim index.
        // B134 stage 2: the refresh asks without the graph's edges and the
        // backlinks table - the two heaviest shares of a measured vault -
        // and fetches what it needs per note or on demand.
        if (force || !state.index || typeof state.index.generation !== 'number') {
            index = await invoke('vault_index', { root, force: !!force, links: false });
        } else {
            const reply = await invoke('vault_index_delta', { root, since: state.index.generation, links: false });
            index = reply.kind === 'full' ? reply.index : mergeDelta(state.index, reply);
        }
        // Canvas files sit beside the notes but are not part of the .md index.
        canvases = await invoke('list_canvas', { root }).catch(() => []);
        // B89: the tree shows the disk, not just the notes — every folder, the
        // empty ones included. A vault that cannot list folders still indexes.
        folders = await invoke('list_folders', { root }).catch(() => []);
    } catch (e) {
        if (state.root === root) fail(e);
        return;
    }
    // A reply for a vault that is no longer open must not populate this one.
    if (state.root !== root) return;
    // A new index means the table rows and the board are out of date too, even
    // with no note open: they are views over the index, not over the editor.
    const rebuilt = !state.index || state.index.generation !== index.generation
        || state.index.generated_ms !== index.generated_ms;
    state.index = index;
    state.canvases = canvases;
    state.folders = folders;
    // A selected folder that moved away or was renamed stops being selected.
    if (state.selFolder && !folders.some((f) => f.path === state.selFolder)) state.selFolder = '';
    if (rebuilt) invalidateMeta();
    // The Rust watcher starts here and is idempotent per vault, so a
    // re-open costs nothing. It is what makes vault-changed real.
    invoke('watch_vault', { root }).catch(() => {});
    renderStats();
    renderTree();
    renderLinks();
    renderTasks();
    renderTags();
    renderGraph();
    updateEditorStats();
    assetUrls.clear();          // a note's images may have changed on disk
    if (state.view === 'table') renderTable();
    if (state.view === 'board') renderBoard();
}

function renderStats() {
    const s = state.index && state.index.stats;
    const vaultStats = $('vault-stats');
    if (!s) { vaultStats.textContent = 'No vault open'; $('stat-index').textContent = ''; return; }
    vaultStats.textContent = `${s.notes} notes · ${s.words} words · ${s.tasks - s.done_tasks}/${s.tasks} tasks · ${s.tags} tags`;
    $('stat-index').textContent = `${s.edges} links · ${s.unresolved} unresolved · index ${s.rebuild_ms}ms`;
}

// One row factory for notes and canvases, so the sort, the pin dot and the
// word count stay identical in both halves of the tree.
// path → its row in the tree, so moving the highlight does not redraw the tree.
let treeRows = new Map();
function treeRow(f, canvas, pinned) {
    const row = el('div', 'tree-item' + (canvas ? ' canvas' : '') + (f.path === state.file ? ' active' : ''));
    treeRows.set(f.path, row);
    row.appendChild(icon(canvas ? 'i-canvas' : 'i-pencil'));
    row.appendChild(el('span', 'tree-name', baseName(f.name)));
    if (!canvas) row.appendChild(el('span', 'tree-count', `${f.words}w`));
    if (pinned.has(f.path)) row.appendChild(el('span', 'tree-count pin', '●'));
    row.title = canvas
        ? f.path
        : `${f.path}\n${f.words} words · ${f.tags.length ? f.tags.join(' ') : 'no tags'}`;
    row.onclick = () => navigate(f.path);
    row.draggable = true;
    row.addEventListener('dragstart', (ev) => startTreeDrag(ev, f.path));
    row.addEventListener('dragend', endTreeDrag);
    row.addEventListener('contextmenu', (ev) => showTreeMenu(ev, { kind: 'file', path: f.path }));
    return row;
}

function folderOf(path) {
    const rel = relPath(path);
    const slash = rel.lastIndexOf('/');
    return slash === -1 ? '' : rel.slice(0, slash);
}

function renderTree() {
    tree.textContent = '';
    treeRows = new Map();
    if (!state.index) return;
    const pinned = Q.pins(store, state.root);
    const sort = treeSorter(prefs.treeSort, pinned);
    const collapsed = new Set(prefs.collapsed);
    // The same colour the graph will use, so a folder is recognisable in both places.
    const chosen = Q.folderColors(store, state.root);
    const folders = new Map();
    // B89: the disk decides which folders exist; the notes only fill them in.
    // A folder with no note anywhere inside still shows, so it can be selected,
    // dropped into or renamed like any other.
    for (const entry of state.folders || []) {
        if (!folders.has(entry.path)) folders.set(entry.path, []);
    }
    for (const f of state.index.files) {
        const dir = folderOf(f.path);
        if (!folders.has(dir)) folders.set(dir, []);
        folders.get(dir).push(f);
    }
    for (const dir of [...folders.keys()].sort()) {
        const items = folders.get(dir).sort(sort);
        if (dir) {
            const head = el('div', 'tree-dir' + (collapsed.has(dir) ? ' collapsed' : '')
                + (state.selFolder === dir ? ' selected' : ''));
            head.dataset.dir = dir;
            const caret = el('span', 'tree-caret', collapsed.has(dir) ? '▸' : '▾');
            caret.title = collapsed.has(dir) ? 'Expand this folder' : 'Collapse this folder';
            caret.onclick = (ev) => {
                ev.stopPropagation();       // the caret folds; the row selects
                const i = prefs.collapsed.indexOf(dir);
                if (i >= 0) prefs.collapsed.splice(i, 1); else prefs.collapsed.push(dir);
                Q.savePrefs(store, prefs);
                renderTree();
            };
            head.appendChild(caret);
            if (prefs.graphFolderColors) {
                const dot = el('span', 'folder-dot');
                dot.style.background = Q.folderColorFor(dir, chosen, prefs.paletteSeed);
                dot.title = 'Graph colour for this folder — pick it in Settings';
                head.appendChild(dot);
            }
            head.appendChild(el('span', undefined, dir.replace(/\//g, ' / ')));
            head.appendChild(el('span', 'tree-count', String(items.length)));
            head.title = 'New notes land here — right-click for more';
            head.onclick = () => selectFolder(dir);
            head.draggable = true;
            head.addEventListener('dragstart', (ev) => startTreeDrag(ev, absOf(dir)));
            head.addEventListener('dragend', endTreeDrag);
            head.addEventListener('contextmenu', (ev) => showTreeMenu(ev, { kind: 'folder', path: absOf(dir) }));
            tree.appendChild(head);
        }
        if (collapsed.has(dir)) continue;
        for (const f of items) tree.appendChild(treeRow(f, false, pinned));
    }
    if (state.canvases.length) {
        tree.appendChild(el('div', 'tree-dir', 'Canvas'));
        for (const c of [...state.canvases].sort(sort)) tree.appendChild(treeRow(c, true, pinned));
    }
    const anyCollapsed = [...folders.keys()].some(d => d && collapsed.has(d));
    $('tree-collapse').classList.toggle('active', anyCollapsed);
}

// ---------- selecting, dragging and the tree's own menu (0.2.4) ----------
// The tree is where the files live, so it is also where they are managed: a
// folder click picks the target for new notes, rows and folders drag onto
// folders to move, and a right-click opens one menu for both kinds.

// A tree folder key ("Projects/Deep") as the absolute path the commands take.
function absOf(dir) {
    return dir ? vaultBase() + vaultSep() + dir.split('/').join(vaultSep()) : state.root;
}

function selectFolder(dir) {
    state.selFolder = dir;
    for (const head of tree.querySelectorAll('.tree-dir.selected')) head.classList.remove('selected');
    const heads = /** @type {NodeListOf<HTMLElement>} */ (tree.querySelectorAll('.tree-dir'));
    for (const head of heads) {
        if (head.dataset.dir === dir) head.classList.add('selected');
    }
}

// ---------- drag to move ----------
// HTML5 drag-and-drop inside the page; the move itself is the backend's
// move_path, under its write gate. The payload lives in a module variable
// because dragover cannot read the dataTransfer (browsers protect it until
// the drop), and the dataTransfer carries a copy for the platform's sake.
let dragPath = null;
function startTreeDrag(ev, path) {
    dragPath = path;
    ev.dataTransfer.setData('text/plain', path);
    ev.dataTransfer.effectAllowed = 'move';
}
function endTreeDrag() {
    dragPath = null;
    tree.classList.remove('drop-root');
    for (const head of tree.querySelectorAll('.tree-dir.drop-target')) head.classList.remove('drop-target');
}

function wireTreeDropTargets() {
    tree.addEventListener('dragover', (ev) => {
        if (!dragPath) return;
        ev.preventDefault();                    // this tree takes drops
        ev.dataTransfer.dropEffect = 'move';
        const head = ev.target instanceof Element ? ev.target.closest('.tree-dir') : null;
        for (const other of tree.querySelectorAll('.tree-dir.drop-target')) {
            if (other !== head) other.classList.remove('drop-target');
        }
        if (head) head.classList.add('drop-target');
        // Empty tree space means the vault root.
        tree.classList.toggle('drop-root', !head && !(ev.target instanceof Element && ev.target.closest('.tree-item')));
    });
    tree.addEventListener('drop', (ev) => {
        if (!dragPath) return;
        ev.preventDefault();
        const onRow = ev.target instanceof Element && ev.target.closest('.tree-item');
        const head = /** @type {HTMLElement|null} */ (
            onRow ? null : (ev.target instanceof Element ? ev.target.closest('.tree-dir') : null));
        const path = dragPath;
        endTreeDrag();
        if (onRow) return;                      // dropped on a note: no folder means no move
        movePathTo(path, head ? head.dataset.dir : '');
    });
    tree.addEventListener('dragleave', (ev) => {
        if (ev.target === tree) tree.classList.remove('drop-root');
    });
}

// Pins, recents and the remembered session follow a file — or everything
// under a folder — to its new path, the bookkeeping a header rename does.
function followPath(oldPath, newPath) {
    const sep = vaultSep();
    const affected = (p) => p === oldPath || p.startsWith(oldPath + sep);
    const rewrite = (p) => newPath + p.slice(oldPath.length);
    for (const p of Q.recentPaths(store, state.root).filter(affected)) Q.renamePath(store, state.root, p, rewrite(p));
    for (const p of [...Q.pins(store, state.root)].filter(affected)) Q.renamePath(store, state.root, p, rewrite(p));
    const remembered = Q.loadSession(store, state.root);
    if (remembered && remembered.file && affected(remembered.file)) {
        Q.renamePath(store, state.root, remembered.file, rewrite(remembered.file));
    }
    return { affected, rewrite };
}

// One move for notes, canvases and folders: the backend rewrites the path on
// disk under the write gate; the page settles any dirty document first (the
// rename rule), follows the bookkeeping, and reopens what was open.
async function movePathTo(path, destDir) {
    if (!state.root || !path) return;
    if (folderOf(path) === destDir) return;     // already there: a drop is not an error
    const isFolder = (state.folders || []).some((f) => absOf(f.path) === path);
    if (isFolder && destDir === relPath(path)) return;   // a folder onto its own head
    // A dirty document in the way is saved first, exactly like renaming it:
    // the move only ever moves bytes that are on disk.
    if (state.file && (state.file === path || state.file.startsWith(path + vaultSep()))) {
        const session = docs.current(state.file);
        if (session && (session.dirty || session.state !== 'clean')) {
            const settled = docs.current(state.file);
            if (!settled) return;
            docs.clearFlush(settled);
            const result = await writeDocument(settled, { lock: true });
            if (result.status !== 'saved' && result.status !== 'clean') {
                fail('Nothing was moved until the save resolved.');
                await resolveConflict(settled);
                return;
            }
            if (settled.dirty || settled.edits !== settled.savedEdits) {
                fail('You typed while the save was landing — nothing was moved.');
                return;
            }
        }
    }
    // B147: the rename's warning, for the move - links written against the
    // old path stop resolving, and nothing outside the moved file is rewritten.
    const inbound = await backlinksFor(path);
    try {
        const moved = await invoke('move_path', { path, dest: destDir });
        const movedBook = followPath(path, moved);
        let reopen = null;
        if (state.file && movedBook.affected(state.file)) {
            const open = docs.current(state.file);
            reopen = movedBook.rewrite(state.file);
            if (open) docs.close(open.path);
            state.file = null;
            state.canvas = null;
            editor.load('');
            fileTitle.textContent = '—';
            document.title = 'Zephyr';
            refreshSaveBadge();
            setDiskBadge(false);
            state.view = state.view === 'graph' ? 'edit' : state.view;
        }
        if (state.selFolder && movedBook.affected(absOf(state.selFolder))) state.selFolder = '';
        assetUrls.clear();
        await refresh(true);
        if (reopen) await navigate(reopen);
        const now = await backlinksFor(moved);
        const still = inbound.filter((p) => p !== path && !now.includes(p));
        notice(`moved to ${destDir ? destDir.replace(/\//g, ' / ') : 'the vault root'}`
            + (still.length
                ? ` — ${still.length} note${still.length === 1 ? '' : 's'} still link to “${baseName(path)}” — their links were left as written`
                : ''));
    } catch (e) { fail(e); }
}

// ---------- the one right-click menu ----------
// The same menu for notes and folders, items per target; every action goes
// through the path the shortcuts and buttons already use. One Escape closes
// it and nothing else (the lesson the overlays taught).
let treeMenu = null, treeMenuAway = null;
function closeTreeMenu() {
    if (!treeMenu) return;
    const node = treeMenu;
    treeMenu = null;
    if (treeMenuAway) document.removeEventListener('mousedown', treeMenuAway);
    treeMenuAway = null;
    node.remove();
}

function showTreeMenu(ev, target) {
    ev.preventDefault();
    ev.stopPropagation();
    closeTreeMenu();
    if (target.kind === 'folder') selectFolder(relPath(target.path));
    const menu = el('div', 'actions-menu tree-menu');
    menu.setAttribute('role', 'menu');
    const item = (label, run, danger) => {
        const button = el('button', 'menu-item' + (danger ? ' danger' : ''), label);
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        button.onclick = () => { closeTreeMenu(); run(); };
        menu.appendChild(button);
        return button;
    };
    if (target.kind === 'folder') {
        item('New note here…', () => newNoteFlow(relPath(target.path)));
        item('New folder here…', () => newFolderFlow(relPath(target.path)));
        item('Rename…', () => renameTarget(target));
        item('Move to trash', () => deleteTarget(target), true);
    } else {
        item('Rename…', () => renameTarget(target));
        item('Move to trash', () => deleteTarget(target), true);
    }
    document.body.appendChild(menu);
    treeMenu = menu;
    const rect = menu.getBoundingClientRect();
    menu.style.left = Math.max(4, Math.min(ev.clientX, window.innerWidth - rect.width - 8)) + 'px';
    menu.style.top = Math.max(4, Math.min(ev.clientY, window.innerHeight - rect.height - 8)) + 'px';
    menu.addEventListener('keydown', (menuEv) => {
        if (menuEv.key === 'Escape') {
            menuEv.preventDefault();
            menuEv.stopPropagation();          // one Escape closes the menu, nothing below it
            closeTreeMenu();
            return;
        }
        // B148: the menu keeps the keyboard. Arrows walk it, Tab cycles inside
        // rather than leaking the focus Escape could no longer get back, and
        // Home/End jump. While the menu is open, focus stays on a button.
        const buttons = [...menu.querySelectorAll('button')];
        if (!buttons.length) return;
        const at = buttons.findIndex((b) => b === document.activeElement);
        const down = menuEv.key === 'ArrowDown' || (menuEv.key === 'Tab' && !menuEv.shiftKey);
        const from = at < 0 ? (down ? -1 : 0) : at;
        const go = (i) => buttons[((i % buttons.length) + buttons.length) % buttons.length].focus();
        if (menuEv.key === 'ArrowDown') { menuEv.preventDefault(); go(from + 1); }
        else if (menuEv.key === 'ArrowUp') { menuEv.preventDefault(); go(from - 1); }
        else if (menuEv.key === 'Tab') { menuEv.preventDefault(); go(from + (menuEv.shiftKey ? -1 : 1)); }
        else if (menuEv.key === 'Home') { menuEv.preventDefault(); go(0); }
        else if (menuEv.key === 'End') { menuEv.preventDefault(); go(buttons.length - 1); }
    });
    const first = menu.querySelector('button');
    if (first) first.focus();
    treeMenuAway = (downEv) => { if (treeMenu && !treeMenu.contains(downEv.target)) closeTreeMenu(); };
    document.addEventListener('mousedown', treeMenuAway);
}

// ---------- create / rename / delete targets ----------

async function renameTarget(target) {
    if (!state.root) return;
    // An open note renames through the header's own transaction, draft and all.
    if (target.kind !== 'folder' && target.path === state.file) { startRename(); return; }
    const name = await ask(target.kind === 'folder' ? 'Rename folder' : 'Rename note',
        baseName(target.path), 'Rename');
    if (name === null) return;
    // B99: a folder rename moves everything under it, and the reopen below
    // closes the open session without settling it. The same settle-first rule
    // as a move: a dirty document in the way is saved before the rename, or
    // its unsaved text dies with the closed session.
    if (state.file && (state.file === target.path || state.file.startsWith(target.path + vaultSep()))) {
        const settled = docs.current(state.file);
        if (settled && (settled.dirty || settled.state !== 'clean')) {
            const settled = docs.current(state.file);
            if (!settled) return;
            docs.clearFlush(settled);
            const result = await writeDocument(settled, { lock: true });
            if (result.status !== 'saved' && result.status !== 'clean') {
                fail('Nothing was renamed until the save resolved.');
                await resolveConflict(settled);
                return;
            }
            if (settled.dirty || settled.edits !== settled.savedEdits) {
                fail('You typed while the save was landing — nothing was renamed.');
                return;
            }
        }
    }
    try {
        const moved = target.kind === 'folder'
            ? await invoke('rename_folder', { path: target.path, newName: name })
            : await invoke('rename_note', { path: target.path, newName: name });
        let reopen = null;
        if (state.file && (state.file === target.path || state.file.startsWith(target.path + vaultSep()))) {
            const open = docs.current(state.file);
            reopen = moved + state.file.slice(target.path.length);
            if (open) docs.close(open.path);
            state.file = null;
            state.canvas = null;
        }
        followPath(target.path, moved);
        await refresh(true);
        if (reopen) await navigate(reopen);
        notice(`renamed to “${baseName(moved)}”`);
    } catch (e) { fail(e); }
}

async function deleteTarget(target) {
    if (!state.root) return;
    // The open note goes through deleteFlow: the draft decision and the trash
    // transaction it owns. Anything else only needs the same trash, not the draft.
    if (target.path === state.file) { deleteFlow(); return; }
    const ok = await confirmBox('Move to trash',
        `Move “${baseName(target.path)}” into the vault's .trash folder? Nothing is deleted outright: put the file back to restore it.`);
    if (!ok) return;
    try {
        const trash = await invoke('delete_file', { path: target.path });
        await refresh(true);
        notice(`moved to ${relPath(trash)}`);
    } catch (e) { fail(e); }
}

async function newFolderFlow(destDir) {
    if (!state.root) { fail('Open a vault first (Ctrl+O).'); return; }
    const name = await ask('New folder', 'New folder');
    if (name === null) return;
    const clean = String(name).trim().replace(/[:*?"<>|]/g, '').replace(/[/\\]/g, '').trim();
    if (!clean) { fail('That name is not usable.'); return; }
    const parts = destDir ? destDir.split('/').filter(Boolean) : [];
    const path = vaultBase() + vaultSep() + [...parts, clean].join(vaultSep());
    try {
        await invoke('create_folder', { path });
        state.selFolder = [...parts, clean].join('/');
        await refresh(true);
    } catch (e) { fail(e); }
}

// Opening a note only moves the highlight, unless the tree is ordered by what
// was opened last: then the order itself changed.
function markTreeActive() {
    if (prefs.treeSort === 'recent') { renderTree(); return; }
    for (const row of tree.querySelectorAll('.tree-item.active')) row.classList.remove('active');
    const row = treeRows.get(state.file);
    if (row) row.classList.add('active');
}

// ---------- navigation ----------
// One path decides the destination, resolves what is being left, reads the new
// document and renders it. Every caller — tree, links, search, switcher, graph,
// table, board, task jumps, session restore — goes through here.
async function navigate(path) {
    if (!path) { fail('Nothing to open.'); return false; }
    if (!state.root) { fail('Open a vault folder first (Ctrl+O).'); return false; }
    const landed = await navigation.open(path, state.file);
    if (!landed) return false;
    const { type, read } = landed;
    const session = docs.open(path, type === 'canvas' ? read.doc : read.content,
        type === 'canvas'
            ? { type: 'canvas', revision: read.revision, read_only: read.read_only, problems: read.problems }
            : { type: 'note', revision: read.revision, eol: read.eol, final_newline: read.final_newline });
    // B98 follow-up (Hiro's test): the journal kept the draft, but nothing
    // brought it back — the text sat in .zephyr-journal/ until someone found
    // it under Settings. A kept draft now meets the note at the door:
    // restore puts it back as unsaved text, discard throws it away, Escape
    // leaves it for another day. There is no automatic winner — the same
    // rule resolveJournal follows.
    if (type === 'note' && !dismissedDrafts.has(path)) {
        const draft = await keptDraftOf(path, read.content);
        if (draft) await offerKeptDraft(path, session, draft);
    }
    applyDocument(path, session);
    return true;
}

function applyDocument(path, session) {
    state.file = path;
    state.canvas = session.type === 'canvas' ? session.content : null;
    // B118: opening a note leaves the board or the table behind it. The note
    // is what was asked for; staying on the board made the click look like
    // it failed, and the note sat behind the view until Esc.
    if (!state.canvas && (state.view === 'board' || state.view === 'table')) {
        state.view = 'edit';
        state.prevView = 'edit';
    }
    fileTitle.textContent = baseName(path);
    canvasNameBtn.textContent = baseName(path);
    document.title = 'Zephyr — ' + baseName(path);
    if (session.type === 'canvas') {
        editor.load('');
        const view = ensureDrawing();
        view.setData(session.content);
        view.setReadOnly(session.readOnly);
        view.setSnap(prefs.canvasSnap);
        view.resize();
        state.view = state.view === 'graph' ? 'edit' : state.view;
    } else {
        editor.load(session.content);
    }
    setDiskBadge(false);
    refreshSaveBadge();
    Q.pushRecent(store, state.root, path);
    applyView();
    markTreeActive();
    renderLinks();
    renderTasks();
    renderTags();
    renderOutline();
    renderGraph();
    updateEditorStats();
    updateCaret();
    applyChrome();
    hideSuggestions();
    if (!findBar.classList.contains('hidden')) runFind();
    if (state.view !== 'edit' && session.type === 'note') renderPreview();
    saveSession();
}

// ---------- tree sorting and folding ----------

const TREE_ORDER = ['name', 'mtime', 'words', 'recent'];
function cycleTreeSort() {
    prefs.treeSort = TREE_ORDER[(TREE_ORDER.indexOf(prefs.treeSort) + 1) % TREE_ORDER.length];
    Q.savePrefs(store, prefs);
    renderTree();
    if (settingsOpen()) renderSettings();
}

// ---------- create / rename / delete ----------

async function createNote(name, content, dest) {
    if (!state.root) { fail('Open a vault first (Ctrl+O).'); return; }
    const path = joinVault(name || '', dest);
    if (!path) { fail('That name is not usable.'); return; }
    try {
        await invoke('create_file', { path, content: content || '' });
        if (dest) state.selFolder = dest;
        await refresh(true);
        await navigate(path);
        // B117: the note was created from a dialog; without the focus the
        // keystrokes that follow land on the page body and go nowhere.
        focusEditorAfterOpen();
        // B117 follow-up (Hiro's test): the caret sat at position 0, so a
        // note created with its name as a title took typing before the
        // title. The caret belongs at the end of the content — typing
        // continues the body instead of unmaking the title.
        if (state.file === path) editor.selectionStart = editor.selectionEnd = editor.value.length;
    } catch (e) { fail(e); }
}

// B98 follow-up: the draft the journal kept for a path, when it differs from
// what is on disk. A quiet read: no vault, no entry, or an entry that matches
// the disk all mean "nothing to offer".
async function keptDraftOf(path, diskContent) {
    try {
        const entry = await invoke('journal_read', { path });
        if (!entry || entry.content === diskContent) return null;
        return entry;
    } catch (_) { return null; }
}

// Escape means "not now": the note opens as it is on disk and the draft stays
// in the journal (and under Settings) until the person answers. The set is per
// run and per vault, so a dismissed draft does not nag on every open.
const dismissedDrafts = new Set();

async function offerKeptDraft(path, session, entry) {
    const body = el('div', undefined,
        `Zephyr kept an unsaved draft of this note while you were typing ` +
        `(${entry.message} · ${new Date(entry.saved_ms).toLocaleString()}). ` +
        `The note opens as it is on disk; restoring puts the draft back in ` +
        `the editor as unsaved text.`);
    const action = await modalChoice('Kept draft', body, [
        { kind: 'restore', label: 'Restore into the editor' },
        { kind: 'discard', label: 'Discard the draft', danger: true },
    ]);
    if (action && action.kind === 'restore') {
        // The draft becomes the buffer: one edit's worth of dirty state, so
        // the save badge, the close guard and the save gate all treat it as
        // the unsaved work it is. A file that changed since the draft was
        // kept raises the ordinary conflict on the next sync — no silent win.
        docs.touch(session, entry.content);
        notice('Draft restored — Ctrl+S keeps it');
    } else if (action && action.kind === 'discard') {
        await invoke('journal_discard', { path }).catch(() => {});
        notice('Kept draft discarded');
    } else {
        dismissedDrafts.add(path);
    }
}

// B117: after a navigation that started from a dialog or the switcher, the
// editor takes the focus back so typing lands in the note that just opened.
function focusEditorAfterOpen() {
    if (state.file && !editor.classList.contains('hidden')) editor.focus();
}

// The new-note dialog targets the selected folder (0.2.4): it says where the
// note will land and offers every folder in the vault to change that. `folder`
// overrides the selection (the tree menu's "New note here…"); onclick callers
// that pass the event are ignored, not mistaken for a folder.
async function newNoteFlow(folder) {
    if (typeof folder !== 'string') folder = state.selFolder || '';
    const dirs = (state.folders || []).map((f) => f.path);
    const target = await askTarget('New note', 'Untitled', dirs, folder);
    if (!target) return;
    const title = baseName(target.name) || 'Untitled';
    await createNote(target.name, `# ${title}\n\n`, target.folder);
}

function startRename() {
    if (!state.file) { fail('No note open.'); return; }
    renameInput.value = baseName(state.file);
    renameInput.classList.remove('hidden');
    fileTitle.classList.add('hidden');
    renameInput.focus();
    renameInput.select();
}

async function commitRename() {
    renameInput.classList.add('hidden');
    fileTitle.classList.remove('hidden');
    await renameCurrent(renameInput.value);
}

// One rename path for the header (Ctrl+R, double-click the title) and the
// canvas view's own name chip. It is a transaction: the buffer is frozen while the
// save lands, and the counters are checked afterwards. One completed save is not
// proof the document is safe to rename - bytes typed during that save are newer, and
// renaming then would move a file the editor no longer holds.
async function renameCurrent(raw) {
    const name = String(raw || '').trim();
    if (!name || !state.file || name === baseName(state.file)) return;
    const session = docs.current(state.file);
    if (!session) return;
    // The backend keeps the document's own extension: "Release 1.2" stays a note,
    // and typing ".canvas" on a note is refused instead of converting it.
    const oldPath = state.file;
    const inbound = await backlinksFor(oldPath);
    lockEditor(true);
    try {
        docs.clearFlush(session);
        if (session.dirty || session.state !== 'clean') {
            const result = await writeDocument(session);
            if (result.status !== 'saved' && result.status !== 'clean') {
                fail('Nothing was renamed until the conflict is resolved.');
                await resolveConflict(session);
                return;
            }
        }
        const settled = docs.current(session.path);
        if (!settled || settled !== session || settled.dirty || settled.edits !== settled.savedEdits) {
            fail('You changed this note while the save was landing — nothing was renamed.');
            refreshSaveBadge();
            return;
        }
        const path = await invoke('rename_note', { path: state.file, newName: name });
        docs.close(session.path);
        state.file = null;
        state.canvas = null;
        // Recents, pins and the remembered session follow the file; the asset
        // cache is keyed by the note's folder, which a rename keeps.
        Q.renamePath(store, state.root, oldPath, path);
        await refresh(true);
        await navigate(path);
        // Inbound links are left as written: rewriting other notes is a separate,
        // previewed operation, not a side effect of renaming this one.
        const now = await backlinksFor(path);
        const still = inbound.filter((p) => p !== oldPath && !now.includes(p));
        if (still.length) notice(`${still.length} note${still.length === 1 ? '' : 's'} still link to “${baseName(oldPath)}” — their links were left as written`);
    } catch (e) { fail(e); }
    finally { lockEditor(false); }
}

function startCanvasRename() {
    if (!state.canvas || !state.file) return;
    canvasNameInput.value = baseName(state.file);
    canvasNameBtn.classList.add('hidden');
    canvasNameInput.classList.remove('hidden');
    canvasNameInput.focus();
    canvasNameInput.select();
}

async function commitCanvasRename(keep) {
    if (canvasNameInput.classList.contains('hidden')) return;
    canvasNameInput.classList.add('hidden');
    canvasNameBtn.classList.remove('hidden');
    if (keep) await renameCurrent(canvasNameInput.value);
    if (drawingCanvas && !drawingCanvas.classList.contains('hidden')) drawingCanvas.focus();
}

async function deleteFlow() {
    if (!state.file) { fail('Nothing open.'); return; }
    const session = docs.current(state.file);
    const unresolved = session && (session.dirty || session.state !== 'clean');
    if (unresolved) {
        // Trash only holds what was on disk. Say so and let the user pick where the
        // draft goes, instead of promising that nothing is lost.
        const action = await modalChoice('Move to trash', el('div', undefined,
            `“${baseName(state.file)}” has unsaved changes. Moving it to .trash moves only the bytes on disk; the draft needs a decision.`),
            [
                { kind: 'save', label: 'Save it, then move' },
                { kind: 'journal', label: 'Keep the draft in .zephyr-journal/, then move', danger: true },
                { kind: 'cancel', label: 'Cancel' },
            ]);
        if (!action || action.kind === 'cancel') return;
        if (action.kind === 'save') {
            // Trash only moves what is on disk: save the selected document and check
            // the counters before moving it, so a newer keystroke is not left behind.
            const settled = docs.current(state.file);
            if (!settled) return;
            docs.clearFlush(settled);
            const result = await writeDocument(settled, { lock: true });
            if (result.status !== 'saved' && result.status !== 'clean') {
                fail('Nothing was moved until the save resolved.');
                await resolveConflict(settled);
                return;
            }
            if (settled.dirty || settled.edits !== settled.savedEdits) {
                fail('You typed while the save was landing — nothing was moved.');
                return;
            }
        } else {
            const kept = await docs.journalDraft(session, transport,
                'draft kept when the file was moved to the trash');
            if (kept.status !== 'journaled') {
                fail(`${kept.message || 'The draft could not be journaled'} — nothing was moved.`);
                return;
            }
        }
    } else {
        const ok = await confirmBox('Move to trash',
            `Move “${baseName(state.file)}” into the vault's .trash folder? Nothing is deleted outright: put the file back to restore it.`);
        if (!ok) return;
    }
    const current = docs.current(state.file);
    if (current) docs.clearFlush(current);
    try {
        const trash = await invoke('delete_file', { path: state.file });
        if (session) docs.close(session.path);
        state.file = null;
        state.canvas = null;
        editor.load('');
        fileTitle.textContent = '—';
        document.title = 'Zephyr';
        refreshSaveBadge();
        setDiskBadge(false);
        state.view = state.view === 'graph' ? 'edit' : state.view;
        assetUrls.clear();
        await refresh(true);
        applyView();
        renderLinks();
        notice(`moved to ${relPath(trash)}`);
    } catch (e) { fail(e); }
}

// ---------- search ----------

// Searches overlap when the typing pauses past the debounce: each reply is
// drawn only if it is for the latest search, in the vault still open, and the
// box still says what it was asked for. A slow "zep" arriving after a fast
// "zephyr" used to replace the newer results.
let searchSeq = 0;
async function runSearch(term) {
    const seq = ++searchSeq;
    if (!state.root || !term.trim()) {
        results.classList.add('hidden');
        tree.classList.remove('hidden');
        return;
    }
    const root = state.root;
    try {
        const out = await invoke('search_files', { root, query: term });
        if (seq !== searchSeq || root !== state.root || searchInput.value !== term) return;
        const hits = out.results;
        results.textContent = '';
        tree.classList.add('hidden');
        results.classList.remove('hidden');
        if (!hits.length) { results.appendChild(el('div', 'empty-note', 'No matches')); return; }
        // B132: the total counts every matching note, so a capped list says
        // "60 of 137 notes" instead of stopping silently.
        results.appendChild(el('div', 'result-count',
            out.total > hits.length ? `${hits.length} of ${out.total} notes`
                                    : `${out.total} ${out.total === 1 ? 'note' : 'notes'}`));
        for (const hit of hits) {
            const item = el('div', 'result-item');
            const head = el('div', 'result-file');
            head.appendChild(el('span', undefined, baseName(hit.file)));
            head.appendChild(el('span', 'result-score', String(hit.score)));
            item.appendChild(head);
            // Every matching line, numbered: clicking lands the editor on that
            // line instead of the top of the file.
            const shown = Q.matchLines(hit, term, 3);
            if (!shown.length) {
                const line = el('div', 'result-line');
                line.textContent = hit.name;
                item.appendChild(line);
            }
            for (const m of shown) {
                const line = el('div', 'result-line');
                line.appendChild(el('span', 'result-ln', String(m.line)));
                if (m.idx >= 0) {
                    line.appendChild(document.createTextNode(m.text.slice(0, m.idx)));
                    line.appendChild(el('b', undefined, m.text.slice(m.idx, m.idx + term.length)));
                    line.appendChild(document.createTextNode(m.text.slice(m.idx + term.length)));
                } else {
                    line.appendChild(document.createTextNode(m.text));
                }
                line.onclick = (ev) => {
                    ev.stopPropagation();
                    navigate(hit.file).then((ok) => { if (ok) scrollEditorToLine(m.line, true); });
                };
                item.appendChild(line);
            }
            item.onclick = () => navigate(hit.file);
            results.appendChild(item);
        }
    } catch (e) { if (seq === searchSeq) fail(e); }
}
// Watcher events and the fallback poll both ask for the same thing: look at the
// disk again. A request made while a dialog is open is kept, not dropped, and
// runs once the dialog closes.
let syncPending = false;
function requestSync() {
    syncPending = true;
    runPendingSync();
}
function runPendingSync() {
    if (!syncPending || !state.root || !quiet()) return;
    syncPending = false;
    refresh(false).catch(() => {});
    checkDisk().catch(() => {});
}

// Wiring that touches the page, run by main.js once every module has loaded.
function init() {
    $('tree-collapse').onclick = () => {
        const dirs = new Set((state.folders || []).map((f) => f.path));
        if (state.index) for (const f of state.index.files) {
            const dir = folderOf(f.path);
            if (dir) dirs.add(dir);
        }
        prefs.collapsed = prefs.collapsed.length ? [] : [...dirs];
        Q.savePrefs(store, prefs);
        renderTree();
    };
    wireTreeDropTargets();
}

export { treeSorter, pickVault, adoptVault, refreshing, refreshAgain, refreshForce, refresh, refreshOnce, renderStats, treeRows,
    treeRow, folderOf, renderTree, markTreeActive, navigate, applyDocument, TREE_ORDER, cycleTreeSort, createNote,
    newNoteFlow, startRename, commitRename, renameCurrent, startCanvasRename, commitCanvasRename, deleteFlow,
    searchSeq, runSearch, syncPending, requestSync, runPendingSync, selectFolder, absOf, movePathTo, showTreeMenu,
    closeTreeMenu, newFolderFlow, renameTarget, deleteTarget, init };
