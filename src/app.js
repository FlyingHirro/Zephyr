// Zephyr — vanilla controller over the Rust/Tauri commands. No frameworks, no build step.
(function () {
    'use strict';

    const TAURI = window.__TAURI__;
    const invoke = TAURI && TAURI.core && TAURI.core.invoke
        ? TAURI.core.invoke
        : (() => { throw new Error('Tauri IPC unavailable: Zephyr must run inside the app window'); });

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
        tagFilter: null,   // tag chosen in the Tags panel (or by clicking a #tag)
        tasksShown: 300,   // rows the Tasks panel draws before "Show more"
        boardShown: {},    // cards drawn per board column, past the first page
        panelPeek: false,  // right panel shown in full preview after a #tag click
        meta: null,        // database rows from get_folder_metadata
        metaFolder: '',    // folder the database view is narrowed to ('' = whole vault)
        metaKey: '',       // column to sort by ('' = file name)
        metaDir: 1,        // 1 ascending, -1 descending
        metaFilter: '',    // substring filter over name, folder, tags and columns
        metaGallery: false, // cards instead of rows
        metaStatus: 'idle', // idle, loading, ready or failed: see loadMeta
        metaError: ''      // why the last load failed, shown beside Retry
    };
    let appliedView = null;

    // Per-document pending writes and their timers belong to the save engine
    // (core/documents.js); these are the page's own view-refresh timers.
    let searchTimer = 0, previewTimer = 0, indexTimer = 0;
    let outlineTimer = 0;
    let metaTimer = 0;
    let graph = null;
    let drawing = null;

    // ---------- the save engine ----------
    // One engine owns destination + bytes + version + pending timer per document.
    // Every save goes through it, so there is no code path that writes the old file
    // with the new document's content.
    const docs = window.documents;
    const transport = {
        read: (req) => docs.typeOf(req.path) === 'canvas'
            ? invoke('read_canvas', { path: req.path })
            : invoke('read_file', { path: req.path }),
        write: (req) => req.type === 'canvas'
            ? invoke('save_canvas', { path: req.path, doc: req.doc, expectedRevision: req.expectedRevision })
            : invoke('write_file', { path: req.path, content: req.content, expectedRevision: req.expectedRevision }),
        create: (req) => req.type === 'canvas'
            ? invoke('create_file', { path: req.path, content: JSON.stringify(req.doc) })
            : invoke('create_file', { path: req.path, content: req.content }),
        // A new board goes through the canvas creator, which validates it. create_file
        // would happily write a board with a dangling edge that Zephyr then refuses to
        // open.
        createCanvas: (req) => invoke('create_canvas', { path: req.path, doc: req.doc }),
        journalRead: (req) => invoke('journal_read', { path: req.path }),
        journalWrite: (req) => invoke('journal_save', { path: req.path, content: req.content, message: req.message }),
        journalDiscard: (req) => invoke('journal_discard', { path: req.path }),
    };
    let navSeq = 0;      // a response is valid only for the navigation that asked for it
    let keptDrafts = []; // journaled drafts the backend is holding, listed in Settings
    let closing = false;
    const isStale = (seq) => seq !== navSeq;

    // The graph's forces run in Rust (graph_seed / graph_tick / graph_stop): a
    // spatial hash plus rayon keeps a big vault moving, and there is no canvas
    // budget anymore. Without IPC the canvas keeps its own local layout.
    const graphSim = {
        live: false,
        closed: 0,          // the newest layout generation the page has closed
        async seed(ids, edges, positions, alpha, generation) {
            try {
                // Rust owns the cooling schedule; the canvas only supplies positions.
                const tick = await invoke('graph_seed', { nodes: ids, edges, positions, generation });
                graphSim.live = true;
                return tick;
            } catch (e) {
                // A layout closed before its seed landed is refused by design.
                if (generation > graphSim.closed) { graphSim.live = false; fail(e); }
                return null;
            }
        },
        async tick(hold, generation) {
            try { return await invoke('graph_tick', { hold, generation }); }
            catch (e) {
                // A tick that lost the race with graph_stop is no failure: the graph
                // was closed and has already stopped listening.
                if (graphSim.live && generation > graphSim.closed) { graphSim.live = false; fail(e); }
                return null;
            }
        },
        // Sent even while the seed is still on its way: the generation lets the
        // backend refuse that seed when it lands after the stop.
        stop(generation) {
            graphSim.live = false;
            graphSim.closed = Math.max(graphSim.closed, generation || 0);
            invoke('graph_stop', { generation }).catch(() => {});
        }
    };

    // ---------- QoL: prefs, themes, recents, session ----------

    const Q = window.ZephyrQol;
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
    let graphTag = null;      // graph narrowed to one tag, if asked
    let colorPick = -1;       // canvas colour cycle position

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

    // The graph and the canvas paint themselves, so every theme hands them a
    // matching palette. Those palettes live in qol.js (graphPalette/canvasPalette),
    // where a test can check they use the colour keys the modules actually read.

    const metaOf = (path) =>
        (state.index && state.index.files.find(f => f.path === path)) ||
        state.canvases.find(c => c.path === path) || {};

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
        if (graph) graph.setTheme(Q.graphPalette(prefs.theme));
        if (drawing) drawing.setTheme(Q.canvasPalette(prefs.theme));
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
        if (graph) graph.resize();
        if (drawing) drawing.resize();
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

    // ---------- helpers ----------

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
            if (input) { input.focus(); input.select(); }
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
    // null. The first action is the primary button so the dialog still reads normally.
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
            actions.forEach((action) => {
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
      const msg = typeof err === 'string' ? err : (err && err.message) || String(err);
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
        // Everything that belonged to the old vault is dropped at once: sessions,
        // believed revisions, pending timers and caches.
        navSeq++;
        docs.closeAll();
        clearTimeout(searchTimer); clearTimeout(previewTimer);
        clearTimeout(indexTimer); clearTimeout(outlineTimer); clearTimeout(metaTimer);
        state.root = chosen;
        state.file = null;
        state.canvas = null;
        state.view = 'edit';
        state.prevView = 'edit';
        state.index = null;
        state.canvases = [];
        state.meta = null;
        state.metaStatus = 'idle';     // a new vault gets a fresh try, even after a failure
        state.metaError = '';
        metaTicket++;
        tableShell = null;
        state.metaFolder = '';
        state.metaFilter = '';
        state.tagFilter = null;
        state.tasksShown = LIST_PAGE;
        state.boardShown = {};
        graphTag = null;
        keptDrafts = [];
        assetUrls.clear();
        editor.value = '';
        editor.readOnly = false;
        fileTitle.textContent = '—';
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

    async function refreshOnce(force) {
        const root = state.root;
        if (!root) return;
        let index, canvases;
        try {
            index = await invoke('vault_index', { root, force: !!force });
            // Canvas files sit beside the notes but are not part of the .md index.
            canvases = await invoke('list_canvas', { root }).catch(() => []);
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
        for (const f of state.index.files) {
            const dir = folderOf(f.path);
            if (!folders.has(dir)) folders.set(dir, []);
            folders.get(dir).push(f);
        }
        for (const dir of [...folders.keys()].sort()) {
            const items = folders.get(dir).sort(sort);
            if (dir) {
                const head = el('div', 'tree-dir' + (collapsed.has(dir) ? ' collapsed' : ''));
                head.appendChild(el('span', 'tree-caret', collapsed.has(dir) ? '▸' : '▾'));
                if (prefs.graphFolderColors) {
                    const dot = el('span', 'folder-dot');
                    dot.style.background = Q.folderColorFor(dir, chosen, prefs.paletteSeed);
                    dot.title = 'Graph colour for this folder — pick it in Settings';
                    head.appendChild(dot);
                }
                head.appendChild(el('span', undefined, dir.replace(/\//g, ' / ')));
                head.appendChild(el('span', 'tree-count', String(items.length)));
                head.title = collapsed.has(dir) ? 'Expand this folder' : 'Collapse this folder';
                head.onclick = () => {
                    const i = prefs.collapsed.indexOf(dir);
                    if (i >= 0) prefs.collapsed.splice(i, 1); else prefs.collapsed.push(dir);
                    Q.savePrefs(store, prefs);
                    renderTree();
                };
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
        const seq = ++navSeq;
        const type = docs.typeOf(path);
        let read = null;
        // A navigation is a transition, so the editor and the board are locked for its
        // whole duration: an edit typed into the document we are leaving while the next
        // one is still being read would land in a session about to be closed, and its
        // bytes would vanish on the way back.
        lockEditor(true);
        try {
            const leaving = docs.current(state.file);
            if (leaving && !(await settlePath(leaving, 'switching documents'))) return false;
            if (isStale(seq)) return false;
            try {
                read = type === 'canvas'
                    ? await invoke('read_canvas', { path })
                    : await invoke('read_file', { path });
            } catch (e) {
                // A failed read leaves the old document exactly where it was: no blank
                // editor, no lost draft, no half-open title. The badge is repainted, so
                // it cannot claim a state the session no longer has.
                if (!isStale(seq)) fail(e);
                refreshSaveBadge();
                return false;
            }
            if (isStale(seq)) return false;
            // The destination may still hold unsaved bytes from something else (a task
            // tick on another note, a write that failed earlier). Resolve them before
            // opening: docs.open would replace that session and drop its draft.
            const destination = docs.current(path);
            if (destination && !(await settlePath(destination, 'that document still has unsaved changes'))) return false;
            if (isStale(seq)) return false;
            closeCellEditor(false);
        } finally {
            lockEditor(false);
        }
        const session = docs.open(path, type === 'canvas' ? read.doc : read.content,
            type === 'canvas'
                ? { type: 'canvas', revision: read.revision, read_only: read.read_only, problems: read.problems }
                : { type: 'note', revision: read.revision, eol: read.eol, final_newline: read.final_newline });
        applyDocument(path, session);
        return true;
    }

    function applyDocument(path, session) {
        state.file = path;
        state.canvas = session.type === 'canvas' ? session.content : null;
        fileTitle.textContent = baseName(path);
        canvasNameBtn.textContent = baseName(path);
        document.title = 'Zephyr — ' + baseName(path);
        if (session.type === 'canvas') {
            editor.value = '';
            const view = ensureDrawing();
            view.setData(session.content);
            view.setReadOnly(session.readOnly);
            view.setSnap(prefs.canvasSnap);
            view.resize();
            state.view = state.view === 'graph' ? 'edit' : state.view;
        } else {
            editor.value = session.content;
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
        if (drawing) drawing.setLocked(locked);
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
        clearTimeout(indexTimer);
        indexTimer = setTimeout(() => refresh(true), 800);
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
    async function settlePath(session, reason) {
        if (!session) return true;
        if (session.state === 'conflict' || session.state === 'missing' || session.state === 'blocked') {
            return await resolveConflict(session);
        }
        if (!session.dirty) { docs.clearFlush(session); return true; }
        if (!prefs.autosaveMs) {
            const action = await leaveChoice(session, reason);
            if (!action) return false;
            // "Throw it away" drops the draft but keeps the session: closing here would
            // leave an editable editor with nothing behind it, and Ctrl+S would say
            // there is nowhere to save to. The buffer goes back to the saved version, so
            // the badge and the text agree.
            if (action.kind === 'discard') {
                docs.discard(session);
                if (session.path === state.file) {
                    editor.value = session.content;
                    renderPreview();
                    updateEditorStats();
                    updateCaret();
                    applyView();
                    refreshSaveBadge();
                }
                return true;
            }
        }
        docs.clearFlush(session);
        const result = await writeDocument(session, { lock: true });
        if (result.status === 'saved' || result.status === 'clean') {
            const left = docs.current(session.path);
            return !left || !left.dirty;
        }
        return await resolveConflict(session);
    }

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
        if (!disk.exists) {
            if (session.dirty) {
                docs.markMissing(session, `${baseName(state.file)} was deleted outside Zephyr. Your draft is still here.`);
                refreshSaveBadge();
                await resolveConflict(session);
            } else {
                notice(`${baseName(state.file)} was deleted outside Zephyr`);
                docs.close(state.file);
                state.file = null;
                state.canvas = null;
                editor.value = '';
                fileTitle.textContent = '—';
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
            const caret = editor.selectionStart, scroll = editor.scrollTop;
            editor.value = session.content;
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
        body.appendChild(comparePane('Your draft', cmp.mine, cmp.editRevision));
        body.appendChild(comparePane('On disk', cmp.theirs, cmp.diskRevision));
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
            editor.value = '';
            fileTitle.textContent = '—';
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
            const body = el('div', undefined,
                `${reason}: ${pending.length} document${pending.length === 1 ? '' : 's'} still have unsaved changes.`);
            const action = await modalChoice('Unsaved changes', body, [
                { kind: 'save', label: 'Save them all' },
                { kind: 'discard', label: 'Throw them away', danger: true },
            ]);
            if (!action) return false;
            if (action.kind === 'discard') { discardAll(pending); return true; }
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

    // "Throw them away" drops each draft but keeps its session, like settlePath's
    // discard: the caller may still back out (a cancelled folder picker), and the note
    // on screen must stay a real, savable document rather than an editor with nothing
    // behind it. A file that is gone has no saved version to go back to, so it closes.
    function discardAll(sessions) {
        for (const session of sessions) {
            if (session.state === 'missing') {
                docs.close(session.path);
                if (session.path === state.file) {
                    state.file = null;
                    state.canvas = null;
                    editor.value = '';
                    fileTitle.textContent = '—';
                    applyView();
                    renderLinks();
                }
                continue;
            }
            docs.discard(session);
            if (session.path === state.file) adopt(session);
        }
        refreshSaveBadge();
    }

    async function requestClose() {
        if (closing) return;
        closing = true;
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
        } finally { closing = false; }
    }

    function updateEditorStats() {
        if (state.canvas && drawing) {
            const s = drawing.stats();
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

    const lineHeight = () => {
        const lh = parseFloat(getComputedStyle(editor).lineHeight);
        return Number.isFinite(lh) && lh > 0 ? lh : 22;
    };

    // Where the caret is, and what is selected: the numbers people actually
    // ask "how many words have I highlighted" about.
    function updateCaret() {
        if (state.canvas) {
            $('stat-caret').textContent = 'canvas';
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
        editor.scrollTop = Q.scrollTopForLine(line, lineHeight(), editor.clientHeight, 26);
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

    // ---------- preview ----------

    function renderPreview() {
        preview.textContent = '';
        const inner = el('div', 'preview-inner');
        inner.innerHTML = window.ZephyrMarkdown.parse(editor.value);
        preview.appendChild(inner);
        preview.querySelectorAll('.wikilink').forEach((a) => {
            a.onclick = () => { openLink(a.dataset.note, a.dataset.anchor); };
        });
        // A task box in the preview ticks the same operation the panel uses, against
        // the task text the index actually reported — not a line number alone.
        preview.querySelectorAll('li[data-line]').forEach((li) => {
            const box = li.querySelector('.task-box') || li;
            box.onclick = async (ev) => {
                ev.stopPropagation();
                if (!state.file) return;
                const line = Number(li.dataset.line);
                const t = (state.index && state.index.tasks || []).find(x => x.file === state.file && x.line === line);
                if (!t) { notice(`line ${line} is not a task in the index`); await refresh(true); return; }
                // A toggle, decided from the buffer: the index row only changes after a
                // save, so its `done` is stale once the box was ticked in the editor.
                await editTask(t, { toggle: true });
            };
        });
        // #tags (inline or frontmatter chips) open the Tags panel on that tag.
        preview.querySelectorAll('.tag[data-tag]').forEach((t) => {
            t.onclick = () => selectTag(t.dataset.tag);
        });
        // Relative image paths point at files beside the note, which the webview
        // cannot read; Rust hands back the bytes as a data URL.
        loadAssets(inner);
        // Ordinary Markdown links must never navigate the app window itself:
        // web and mail links go to the system browser, #anchors scroll the
        // preview, and relative paths open the note they name.
        preview.querySelectorAll('a[href]').forEach((a) => {
            a.onclick = (ev) => {
                ev.preventDefault();
                followLink(a.getAttribute('href'));
            };
        });
    }

    function followLink(href) {
        if (/^(https?:|mailto:)/i.test(href)) {
            invoke('open_external', { url: href }).catch(fail);
            return;
        }
        if (href.startsWith('#')) {
            const target = document.getElementById(href.slice(1));
            if (target && preview.contains(target)) target.scrollIntoView({ block: 'start' });
            return;
        }
        let rel = href.split('#')[0];
        try { rel = decodeURIComponent(rel); } catch (_) { /* keep it as written */ }
        rel = rel.replace(/\\/g, '/').replace(/\.md$/i, '');
        if (!rel) return;
        // Relative to the open note's folder first, then as a vault path or name.
        const here = state.file ? relPath(state.file).split('/').slice(0, -1) : [];
        const parts = [];
        for (const seg of here.concat(rel.split('/'))) {
            if (seg === '..') parts.pop();
            else if (seg && seg !== '.') parts.push(seg);
        }
        const near = resolveLink(parts.join('/'));
        const hit = near.path ? near : resolveLink(rel);
        if (!hit.path) { fail('No note matches the link: ' + href); return; }
        pickNote(rel, hit.candidates).then((path) => { if (path) navigate(path); });
    }

    // Every link click resolves through Q.linkTable, the rule lib.rs and the
    // harness also follow (tests/fixtures/link-resolution.json), so the preview,
    // the Links panel, the graph, backlinks and the CLI agree on where a link goes.
    let linkTableFor = null, linkTableCache = null;
    function resolveLink(name) {
        if (!state.index) return { path: null, candidates: [] };
        if (linkTableFor !== state.index) {
            linkTableFor = state.index;
            linkTableCache = Q.linkTable(state.index.files, relPath);
        }
        return linkTableCache.resolve(name);
    }

    // A bare name that several notes share is the user's call, not a guess.
    async function pickNote(name, candidates) {
        if (candidates.length < 2) return candidates[0] || null;
        const body = el('div', undefined, `${candidates.length} notes are called “${name}”. Which one did you mean?`);
        const action = await modalChoice('Which note?', body,
            candidates.map((path) => ({ kind: 'open', path, label: relPath(path) })));
        return action ? action.path : null;
    }

    // Open what a link names: the note, a choice between notes, or a new note when
    // nothing matches.
    async function openLink(name, anchor) {
        const hit = resolveLink(name);
        if (!hit.path) { await createNote(String(name).trim()); return; }
        const path = await pickNote(String(name).trim(), hit.candidates);
        if (!path) return;
        const ok = await navigate(path);
        if (ok && anchor) jumpToAnchor(anchor);
    }

    // One place decides what the middle panel shows: editor, preview, split,
    // a .canvas document, or the graph.
    function applyView() {
        // Any view change ends a panel peek.
        if (state.view !== appliedView) { state.panelPeek = false; appliedView = state.view; }
        const graphOn = state.view === 'graph';
        const canvasOn = !!state.canvas && !graphOn;
        const tableOn = state.view === 'table' && !canvasOn;
        const boardOn = state.view === 'board' && !canvasOn;
        const paneOn = !graphOn && !canvasOn && !tableOn && !boardOn;
        graphCanvas.classList.toggle('hidden', !graphOn);
        graphTip.classList.toggle('hidden', !graphOn);
        graphHint.classList.toggle('hidden', !graphOn || !!(state.index && state.index.nodes.length));
        drawingCanvas.classList.toggle('hidden', !canvasOn);
        canvasHint.classList.toggle('hidden', !canvasOn);
        canvasName.classList.toggle('hidden', !canvasOn);
        tableView.classList.toggle('hidden', !tableOn);
        boardView.classList.toggle('hidden', !boardOn);
        editor.classList.toggle('hidden', !paneOn || state.view === 'preview');
        preview.classList.toggle('hidden', !paneOn || state.view === 'edit');
        emptyState.classList.toggle('hidden', !paneOn || !!state.file);
        $('empty-note').disabled = !state.root;
        $('empty-switch').disabled = !state.root;
        $('empty-canvas').disabled = !state.root;
        // No destination means no editor: keystrokes here would have nowhere to go.
        editor.disabled = !state.file;
        editor.placeholder = state.file
            ? 'Start writing… Markdown, [[wiki-links]], tasks, $latex$, mermaid'
            : 'Nothing open — Ctrl+N writes a note, Ctrl+O opens a vault';
        const readOnlyBoard = canvasOn && !!state.canvas && !!(docs.current(state.file) || {}).readOnly;
        $('canvas-readonly').classList.toggle('hidden', !readOnlyBoard);
        canvasHint.classList.toggle('hidden', !canvasOn || readOnlyBoard);
        wrapper.classList.toggle('split', state.view === 'split' && paneOn);
        $('toggle-preview').classList.toggle('active', state.view === 'preview');
        $('toggle-split').classList.toggle('active', state.view === 'split');
        $('toggle-graph').classList.toggle('active', graphOn);
        $('toggle-table').classList.toggle('active', tableOn);
        $('toggle-board').classList.toggle('active', boardOn);
        $('toggle-preview').disabled = graphOn || canvasOn || boardOn;
        $('toggle-split').disabled = graphOn || canvasOn || boardOn;
        // The chips under the pane only mean something in the pane they belong to.
        paneToolbar.classList.toggle('hidden', !graphOn && !canvasOn);
        $('canvas-tools').classList.toggle('hidden', !canvasOn);
        $('graph-tools').classList.toggle('hidden', !graphOn);
        document.body.classList.toggle('no-panel', state.view === 'preview' && !graphOn && !state.panelPeek);
        if (graphOn) {
            if (graph) graph.resume();
            if (graphStale || !graph) renderGraph();
            requestAnimationFrame(() => { if (graph) { graph.resize(); graph.fit(); } });
        } else if (graph) {
            graph.pause();
        }
        document.body.classList.toggle('wide-view', !!prefs.wideViews && (tableOn || boardOn));
        if (tableOn) renderTable();
        if (boardOn) renderBoard();
        if (paneOn && state.view !== 'edit') renderPreview();
    }

    function setView(view) {
        if (state.canvas && view !== 'graph') return;   // a canvas has no editor/preview halves
        // Only a way of showing the note is somewhere to come back to: remembering
        // 'table' or 'board' here made Esc "return" to the view it was leaving.
        if (view === 'edit' || view === 'preview' || view === 'split') state.prevView = view;
        state.view = view;
        applyView();
        saveSession();   // so re-opening the vault returns to this view
    }

    function togglePreview() { setView(state.view === 'preview' ? 'edit' : 'preview'); }
    function toggleSplit() { setView(state.view === 'split' ? 'edit' : 'split'); }
    function toggleTable() { setView(state.view === 'table' ? 'edit' : 'table'); }
    function toggleBoard() { setView(state.view === 'board' ? 'edit' : 'board'); }

    // Ctrl+G hands the middle panel to the graph; pressing it again returns
    // to whatever was on screen. Canvas mode keeps its own document.
    function toggleGraph() {
        if (state.view === 'graph') {
            state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
        } else {
            state.prevView = state.view;
            state.view = 'graph';
        }
        applyView();
    }

    // In split view the two panes travel together, matched by scroll fraction.
    let scrollOwner = null;
    function syncScroll(from, to) {
        if (state.view !== 'split' || scrollOwner === to) return;
        const fromMax = from.scrollHeight - from.clientHeight;
        const toMax = to.scrollHeight - to.clientHeight;
        if (fromMax <= 0 || toMax <= 0) return;
        scrollOwner = from;
        to.scrollTop = (from.scrollTop / fromMax) * toMax;
        requestAnimationFrame(() => { scrollOwner = null; });
    }
    editor.addEventListener('scroll', () => syncScroll(editor, preview));
    preview.addEventListener('scroll', () => syncScroll(preview, editor));

    // ---------- links panel ----------

    function outgoingLinks(text) {
        return Q.wikiLinks(text);
    }

    function renderLinks() {
        const out = $('outlinks-list');
        const back = $('backlinks-list');
        out.textContent = '';
        back.textContent = '';
        if (state.canvas) {
            const s = drawing ? drawing.stats() : { nodes: state.canvas.nodes.length, edges: state.canvas.edges.length };
            out.appendChild(el('div', 'empty-note', `${s.nodes} nodes · ${s.edges} edges`));
            back.appendChild(el('div', 'empty-note', 'Canvas files are not indexed'));
            return;
        }
        if (!state.index || !state.file) {
            out.appendChild(el('div', 'empty-note', 'No note open'));
            back.appendChild(el('div', 'empty-note', 'Nothing references this note yet'));
            return;
        }
        const names = outgoingLinks(editor.value);
        if (!names.length) out.appendChild(el('div', 'empty-note', 'This note links nowhere'));
        for (const name of names) {
            const hit = resolveLink(name);
            const row = el('div', 'link-item' + (hit.path ? '' : ' unresolved'));
            row.appendChild(icon(hit.path ? 'i-link' : 'i-plus'));
            row.appendChild(el('span', undefined, name));
            if (hit.candidates.length > 1) {
                row.appendChild(el('span', 'sub', `${hit.candidates.length} notes`));
                row.title = 'Several notes have this name: ' + hit.candidates.map(relPath).join(', ');
            } else if (hit.path) {
                row.title = relPath(hit.path);
            }
            row.onclick = () => { openLink(name); };
            out.appendChild(row);
        }
        const backlinks = state.index.backlinks[state.file] || [];
        if (!backlinks.length) back.appendChild(el('div', 'empty-note', 'Nothing references this note yet'));
        for (const src of backlinks) {
            const row = el('div', 'link-item');
            row.appendChild(icon('i-link'));
            row.appendChild(el('span', undefined, baseName(src)));
            row.onclick = () => navigate(src);
            back.appendChild(row);
        }
    }

    // ---------- graph ----------

    // The graph is drawn only while it is on screen. Anything that changes its
    // data while it is hidden just marks it stale; opening it draws once from the
    // current index, and leaving it stops the layout here and in Rust.
    let graphStale = true;
    function renderGraph() {
        if (state.view !== 'graph') { graphStale = true; return; }
        graphStale = false;
        if (!graph) graph = window.ZephyrGraph.create(graphCanvas, (node) => {
            // Clicking a node leaves graph view and opens the note behind it.
            if (state.view === 'graph') state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
            applyView();
            if (node.path) navigate(node.path);
            else createNote(node.name);
        }, TAURI ? graphSim : null);
        if (graphTag && state.index && !state.index.tags.some(t => Q.tagMatches(t.tag, graphTag))) graphTag = null;
        if (!state.index || !state.index.nodes.length) {
            graph.setData([], [], null);
            applyView();
            return;
        }
        const subset = Q.graphSubset(state.index, { tag: graphTag, showUnresolved: prefs.graphUnresolved });
        const words = new Map(state.index.files.map(f => [f.path, f.words]));
        const chosen = Q.folderColors(store, state.root);
        const nodes = subset.nodes.map((n) => {
            const folder = n.resolved ? folderOf(n.id) : '';
            return {
                id: n.id,
                name: n.name,
                degree: n.degree,
                path: n.resolved ? n.id : null,
                unresolved: !n.resolved,
                words: words.get(n.id) || 0,
                folder,
                // One colour per folder: what you picked, else a hue from its name.
                color: prefs.graphFolderColors ? Q.folderColorFor(folder, chosen, prefs.paletteSeed) : null
            };
        });
        graph.setData(nodes, subset.edges, state.file);
        graph.setOptions({
            labels: prefs.graphLabels,
            tooltip: true,
            folderColors: prefs.graphFolderColors,
            legend: prefs.graphFolderColors
        });
        graph.setTheme(Q.graphPalette(prefs.theme));
        $('graph-tag').textContent = graphTag ? `tag: ${graphTag}` : 'tag: all';
    }

    // ---------- canvas ----------

    function touchCanvas() {
        const session = docs.current(state.file);
        if (!session || session.readOnly) { notice('That board is read-only: Zephyr will not write it'); return; }
        state.canvas = drawing.getData();
        docs.touch(session, state.canvas);
        refreshSaveBadge();
        docs.armAutosave(session, () => saveDocument(session), prefs.autosaveMs);
        updateEditorStats();
        renderLinks();
    }

    function ensureDrawing() {
        if (!drawing) {
            drawing = window.ZephyrCanvas.create(drawingCanvas, {
                onChange: touchCanvas,
                onAdd: (x, y) => ask('New node', '', 'Add').then((text) => {
                    if (text === null) return;
                    drawing.addNode(x, y, text);
                    touchCanvas();
                }),
                onEdit: (node) => ask('Edit node', node.text, 'Save').then((text) => {
                    if (text === null) return;
                    node.text = text;
                    drawing.redraw();
                    touchCanvas();
                }),
                onOpen: (target) => {
                    const text = String(target);
                    if (/^(https?:|mailto:)/i.test(text)) { invoke('open_external', { url: text }).catch(fail); return; }
                    const hit = resolveLink(text);
                    if (!hit.path) { fail(`No note named ${text} in this vault.`); return; }
                    pickNote(text, hit.candidates).then((path) => { if (path) navigate(path); });
                },
                onLabel: (edge) => ask('Edge label', edge.label || '', 'Save').then((text) => {
                    if (text === null) return;
                    edge.label = text.trim();
                    drawing.redraw();
                    touchCanvas();
                }),
                onReadOnly: () => notice('That board is read-only: Zephyr will not write it')
            });
        }
        drawing.setSnap(prefs.canvasSnap);
        drawing.setTheme(Q.canvasPalette(prefs.theme));
        return drawing;
    }

    // A canvas is opened by the same navigate() as a note: applyDocument() hands the
    // document to the drawing view, and saving goes through the engine like any save.

    async function newCanvasFlow() {
        if (!state.root) { fail('Open a vault first (Ctrl+O).'); return; }
        const name = await ask('New canvas', 'Untitled');
        if (name === null) return;
        const parts = String(name).split(/[\\/]/).map(s => s.trim().replace(/[:*?"<>|]/g, '').trim()).filter(Boolean);
        if (!parts.length) { fail('That name is not usable.'); return; }
        const path = vaultBase() + vaultSep() + parts.join(vaultSep()) + '.canvas';
        const starter = {
            nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 240, height: 60, text: parts[parts.length - 1] }],
            edges: []
        };
        try {
            // Exclusive create: an existing board is reported, never replaced.
            await invoke('create_file', { path, content: JSON.stringify(starter) });
        } catch (e) { fail(e); return; }
        await refresh(true);
        await navigate(path);
    }

    // ---------- outline, unresolved links, orphans ----------

    function editorLineHeight() {
        const px = parseFloat(getComputedStyle(editor).lineHeight);
        return Number.isFinite(px) ? px : parseFloat(getComputedStyle(editor).fontSize) * 1.5;
    }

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

    // ---------- find and replace inside the open note ----------

    let findHits = [], findSel = -1, findTimer = 0;

    const findOpts = () => ({ caseSensitive: $('find-case').classList.contains('active') });

    function openFind() {
        if (state.canvas) { notice('Find reads note text; a canvas has none.'); return; }
        findBar.classList.remove('hidden');
        runFind();
        findInput.focus();
        findInput.select();
    }

    function hideFind() {
        findBar.classList.add('hidden');
        clearTimeout(findTimer);
        editor.focus();
    }

    function runFind() {
        findHits = Q.findMatches(editor.value, findInput.value, findOpts());
        findSel = findHits.length ? Q.matchAround(findHits, editor.selectionStart, 1) : -1;
        drawFindCount();
        if (findSel >= 0) highlightMatch(findHits[findSel]);
    }

    function drawFindCount() {
        findCount.textContent = findHits.length
            ? `${findSel + 1} / ${findHits.length}`
            : (findInput.value ? 'no match' : '');
    }

    // The match is selected in the editor, so the replacement is one keystroke away.
    function highlightMatch(hit) {
        editor.selectionStart = hit.start;
        editor.selectionEnd = hit.end;
        editor.scrollTop = Q.scrollTopForLine(
            Q.caretPosition(editor.value, hit.start).line, editorLineHeight(), editor.clientHeight, 26);
        updateCaret();
    }

    function stepFind(dir) {
        if (!findHits.length) { runFind(); return; }
        findSel = Q.matchAround(findHits, editor.selectionStart, dir);
        highlightMatch(findHits[findSel]);
        drawFindCount();
    }

    function replaceCurrent() {
        if (!findHits.length) { fail('Nothing to replace.'); return; }
        const hit = findHits[Math.max(0, findSel)];
        const r = Q.replaceOne(editor.value, hit, replaceInput.value);
        editor.value = r.text;
        editor.selectionStart = editor.selectionEnd = r.caret;
        editor.dispatchEvent(new Event('input'));
        findHits = Q.findMatches(editor.value, findInput.value, findOpts());
        findSel = findHits.length ? Math.min(findHits.length - 1, findSel) : -1;
        drawFindCount();
        if (findSel >= 0) highlightMatch(findHits[findSel]);
    }

    function replaceAllMatches() {
        if (!findInput.value) { fail('Nothing to replace.'); return; }
        const r = Q.replaceAll(editor.value, findInput.value, replaceInput.value, findOpts());
        if (!r.count) { fail('Nothing to replace.'); return; }
        editor.value = r.text;
        editor.dispatchEvent(new Event('input'));
        runFind();
        notice(`replaced ${r.count} occurrence${r.count === 1 ? '' : 's'}`);
    }

    findInput.addEventListener('input', () => {
        clearTimeout(findTimer);
        findTimer = setTimeout(runFind, 120);
    });
    findInput.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        stepFind(ev.shiftKey ? -1 : 1);
    });
    replaceInput.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        replaceAllMatches();
    });
    $('find-next').onclick = () => stepFind(1);
    $('find-prev').onclick = () => stepFind(-1);
    $('find-close').onclick = hideFind;
    $('find-case').onclick = () => { $('find-case').classList.toggle('active'); runFind(); };
    $('replace-one').onclick = replaceCurrent;
    $('replace-all').onclick = replaceAllMatches;
    $('toggle-find').onclick = openFind;

    // ---------- [[link]] and #tag completion while typing ----------

    const suggest = el('div', 'suggest hidden');
    wrapper.appendChild(suggest);
    let suggestHits = [], suggestKind = null, suggestSel = 0;

    function hideSuggestions() {
        suggest.classList.add('hidden');
        suggestHits = [];
        suggestKind = null;
    }

    // A tag being typed: # followed by the letters so far, at the caret.
    function tagRequest(text, caret) {
        const i = Math.min(caret, text.length);
        const m = /(?:^|\s)#([\p{L}\p{N}_/-]*)$/u.exec(text.slice(Math.max(0, i - 60), i));
        return m ? { query: m[1], from: i - m[1].length - 1 } : null;
    }

    function refreshSuggestions() {
        if (state.canvas || !prefs.suggest) { hideSuggestions(); return; }
        const caret = editor.selectionStart;
        const link = Q.linkRequest(editor.value, caret);
        if (link) {
            const notes = state.index
                ? state.index.files.map(f => ({ name: baseName(f.name), path: f.path, words: f.words }))
                : [];
            suggestHits = Q.completeLinks(link.query, notes, 8);
            suggestKind = { type: 'link', from: link.from };
        } else {
            const tag = tagRequest(editor.value, caret);
            if (!tag || !state.index) { hideSuggestions(); return; }
            suggestHits = Q.completeLinks(tag.query, state.index.tags.map(t => ({ name: t.tag, words: t.count })), 8);
            suggestKind = { type: 'tag', from: tag.from };
        }
        if (!suggestHits.length) { hideSuggestions(); return; }
        suggestSel = 0;
        drawSuggestions();
    }

    function acceptSuggestion(hit) {
        const caret = editor.selectionStart;
        const head = suggestKind.type === 'link' ? '[[' + hit.name + ']]' : '#' + hit.name;
        editor.value = editor.value.slice(0, suggestKind.from) + head + editor.value.slice(caret);
        editor.selectionStart = editor.selectionEnd = suggestKind.from + head.length;
        editor.dispatchEvent(new Event('input'));
        hideSuggestions();
        updateCaret();
    }

    let probe = null;

    // The card sits under the caret: the textarea's own font metrics say how far
    // the text on this line already runs.
    function drawSuggestions() {
        const caret = editor.selectionStart;
        const lineStart = Q.lineBounds(editor.value, caret).start;
        if (!probe) probe = document.createElement('canvas').getContext('2d');
        const cs = getComputedStyle(editor);
        probe.font = `${cs.fontSize} ${cs.fontFamily}`;
        const w = probe.measureText(editor.value.slice(lineStart, caret)).width;
        const list = el('div', 'suggest-list');
        suggestHits.forEach((h, i) => {
            const row = el('div', 'suggest-item' + (i === suggestSel ? ' selected' : ''));
            row.appendChild(el('span', undefined, h.name));
            row.appendChild(el('span', 'sub', suggestKind.type === 'tag' ? `${h.words} notes` : `${h.words} words`));
            row.onmousedown = (ev) => { ev.preventDefault(); acceptSuggestion(h); };
            list.appendChild(row);
        });
        suggest.textContent = '';
        suggest.appendChild(list);
        const pos = Q.caretPosition(editor.value, caret);
        const lh = editorLineHeight();
        suggest.style.left = Math.max(6, Math.min(wrapper.clientWidth - 210, 26 + w)) + 'px';
        suggest.style.top = Math.max(4, Math.min(wrapper.clientHeight - 150,
            (pos.line - 1) * lh - editor.scrollTop + lh + 2)) + 'px';
        suggest.classList.remove('hidden');
    }

    function suggestKey(ev) {
        if (!suggestHits.length) return false;
        if (ev.key === 'Escape') { hideSuggestions(); return true; }
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            suggestSel = (suggestSel + 1) % suggestHits.length;
            drawSuggestions();
            return true;
        }
        if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            suggestSel = (suggestSel - 1 + suggestHits.length) % suggestHits.length;
            drawSuggestions();
            return true;
        }
        if (ev.key === 'Enter' || ev.key === 'Tab') {
            ev.preventDefault();
            acceptSuggestion(suggestHits[suggestSel]);
            return true;
        }
        return false;
    }

    // ---------- markdown formatting, without leaving the keyboard ----------

    function wrapSelection(before, after) {
        const r = Q.wrap(editor.value, editor.selectionStart, editor.selectionEnd, before, after);
        editor.value = r.text;
        editor.selectionStart = r.selStart;
        editor.selectionEnd = r.selEnd;
        editor.dispatchEvent(new Event('input'));
        updateCaret();
    }

    function prefixLine(prefix) {
        const { start, end } = Q.lineBounds(editor.value, editor.selectionStart);
        const bare = editor.value.slice(start, end).replace(/^(#{1,6}\s|>\s|[-*+]\s(?:\[[ xX]\]\s)?)/, '');
        const next = prefix + bare;
        editor.value = editor.value.slice(0, start) + next + editor.value.slice(end);
        editor.selectionStart = editor.selectionEnd = start + next.length;
        editor.dispatchEvent(new Event('input'));
        renderOutline();
        updateCaret();
    }

    // Ctrl+Shift+H walks a line plain → h1 → h2 … h6 → plain.
    function cycleHeading() {
        const { start, end } = Q.lineBounds(editor.value, editor.selectionStart);
        const line = editor.value.slice(start, end);
        const cur = /^(#{1,6})\s/.exec(line);
        const bare = line.replace(/^#{1,6}\s/, '');
        const next = cur ? (cur[1].length >= 6 ? bare : '#'.repeat(cur[1].length + 1) + ' ' + bare) : '# ' + bare;
        editor.value = editor.value.slice(0, start) + next + editor.value.slice(end);
        editor.selectionStart = editor.selectionEnd = start + next.length;
        editor.dispatchEvent(new Event('input'));
        renderOutline();
        updateCaret();
    }

    function duplicateLine() {
        const { start, end } = Q.lineBounds(editor.value, editor.selectionStart);
        const line = editor.value.slice(start, end);
        editor.value = editor.value.slice(0, end) + '\n' + line + editor.value.slice(end);
        editor.selectionStart = editor.selectionEnd = end + 1 + line.length;
        editor.dispatchEvent(new Event('input'));
        updateCaret();
    }

    function insertAtCaret(text) {
        const at = editor.selectionStart;
        editor.value = editor.value.slice(0, at) + text + editor.value.slice(editor.selectionEnd);
        editor.selectionStart = editor.selectionEnd = at + text.length;
        editor.dispatchEvent(new Event('input'));
        updateCaret();
    }

    function insertToday() { insertAtCaret(Q.localDate()); }

    function toggleTaskLine() {
        const r = Q.toggleTaskAt(editor.value, editor.selectionStart);
        if (!r || !r.changed) { fail('That line is not a task.'); return; }
        editor.value = r.text;
        editor.selectionStart = editor.selectionEnd = r.caret;
        editor.dispatchEvent(new Event('input'));
        renderPreview();
        updateCaret();
    }

    // Ctrl+Shift+<letter> is the QoL layer: the palette's commands, without the palette.
    function applyFormat(ev) {
        switch (ev.key.toLowerCase()) {
            case 'b': wrapSelection('**', '**'); return true;
            case 'i': wrapSelection('*', '*'); return true;
            case 'c': wrapSelection('`', '`'); return true;
            case 'q': prefixLine('> '); return true;
            case 'l': prefixLine('- '); return true;
            case 'h': cycleHeading(); return true;
            case 'd': duplicateSelection(); return true;
            case 'j': insertToday(); return true;
            case 'f': openFind(); return true;
            case 'p': togglePin(); return true;
            case 'o': switchTab('outline'); return true;
            case 'k': openPalette(); return true;
            case 'm': toggleAutosave(); return true;
            case 'z': toggleZen(); return true;
            case 't': toggleTheme(); return true;
            case 'e': cycleEditorSize(1); return true;
            case 'w': cycleEditorSize(-1); return true;
            default: return false;
        }
    }

    function duplicateSelection() {
        if (state.canvas && drawing) {
            if (!drawing.duplicateSelected()) { fail('Select a node first.'); return; }
            touchCanvas();
            return;
        }
        if (state.file) duplicateLine();
        else fail('No note open.');
    }

    // Turning autosave off remembers the delay, so switching it back on returns
    // to the delay you had chosen instead of a flat 700 ms.
    let autosaveMemory = prefs.autosaveMs || 700;

    // Autosave is a preference about timing, never a document state: turning it off
    // keeps every draft, turning it on re-arms one pending write per document.
    function applyAutosave() {
        for (const session of docs.list()) {
            docs.clearFlush(session);
            if (prefs.autosaveMs > 0 && session.dirty && !session.readOnly) {
                docs.armAutosave(session, () => saveDocument(session), prefs.autosaveMs);
            }
        }
        refreshSaveBadge();
        notice(prefs.autosaveMs ? `autosave ${prefs.autosaveMs}ms` : 'autosave off — Ctrl+S saves');
        if (settingsOpen()) renderSettings();
    }

    function toggleAutosave() {
        if (prefs.autosaveMs) { autosaveMemory = prefs.autosaveMs; prefs.autosaveMs = 0; }
        else prefs.autosaveMs = autosaveMemory || 700;
        Q.savePrefs(store, prefs);
        applyAutosave();
    }

    // ---------- command palette ----------

    let paletteHits = [], paletteSel = 0;

    const COMMANDS = [
        { label: 'New note', keys: 'Ctrl+N', run: newNoteFlow },
        { label: 'New canvas', keys: 'Ctrl+D', run: newCanvasFlow },
        { label: 'New note from template', keys: 'Ctrl+T', run: openTemplates },
        { label: 'Open vault folder', keys: 'Ctrl+O', run: pickVault },
        { label: 'Quick switcher', keys: 'Ctrl+K', run: openSwitcher },
        { label: 'Save now', keys: 'Ctrl+S', run: saveNow },
        { label: 'Preview', keys: 'Ctrl+P', run: togglePreview },
        { label: 'Split editor and preview', keys: 'Ctrl+E', run: toggleSplit },
        { label: 'Graph view', keys: 'Ctrl+G', run: toggleGraph },
        { label: 'Frame the graph', keys: '0 in graph', run: () => graph && graph.fit() },
        { label: 'Database view of this folder', keys: 'Ctrl+Shift+V', run: toggleTable },
        { label: 'Kanban board of every task', keys: 'Ctrl+Shift+G', run: toggleBoard },
        { label: 'Edit the table cell under the cursor', keys: 'Ctrl+Shift+A', run: openCellEditor },
        { label: 'Reload the database view', keys: '', run: () => loadMeta(true).then(renderTable) },
        { label: 'Outline of this note', keys: 'Ctrl+Shift+O', run: () => switchTab('outline') },
        { label: 'Tasks panel', keys: 'Alt+2', run: () => switchTab('tasks') },
        { label: 'Tags panel', keys: 'Alt+3', run: () => switchTab('tags') },
        { label: 'Links panel', keys: 'Alt+1', run: () => switchTab('links') },
        { label: 'Find and replace in this note', keys: 'Ctrl+Shift+F', run: openFind },
        { label: 'Pin or unpin this note', keys: 'Ctrl+Shift+P', run: togglePin },
        { label: 'Rename this note', keys: 'Ctrl+R', run: startRename },
        { label: 'Move this note to the trash', keys: '', run: deleteFlow },
        { label: 'Close Zephyr', keys: 'Ctrl+Shift+X', run: requestClose },
        { label: 'Cycle theme: dark → void → light', keys: 'Ctrl+Shift+T', run: toggleTheme },
        { label: 'Zen mode', keys: 'Ctrl+Shift+Z', run: toggleZen },
        { label: 'Larger text', keys: 'Ctrl+Shift+E', run: () => cycleEditorSize(1) },
        { label: 'Smaller text', keys: 'Ctrl+Shift+W', run: () => cycleEditorSize(-1) },
        { label: 'Toggle autosave', keys: 'Ctrl+Shift+M', run: toggleAutosave },
        { label: 'Bold selection', keys: 'Ctrl+Shift+B', run: () => wrapSelection('**', '**') },
        { label: 'Italic selection', keys: 'Ctrl+Shift+I', run: () => wrapSelection('*', '*') },
        { label: 'Inline code', keys: 'Ctrl+Shift+C', run: () => wrapSelection('`', '`') },
        { label: 'Quote this line', keys: 'Ctrl+Shift+Q', run: () => prefixLine('> ') },
        { label: 'Make this line a list item', keys: 'Ctrl+Shift+L', run: () => prefixLine('- ') },
        { label: 'Cycle heading level', keys: 'Ctrl+Shift+H', run: cycleHeading },
        { label: 'Tick or untick this task', keys: 'Ctrl+Enter', run: toggleTaskLine },
        { label: 'Duplicate line or node', keys: 'Ctrl+Shift+D', run: duplicateSelection },
        { label: 'Insert today’s date', keys: 'Ctrl+Shift+J', run: insertToday },
        { label: 'Settings', keys: 'Ctrl+Shift+S', run: openSettings },
        { label: 'Sort the file tree', run: cycleTreeSort },
        { label: 'Collapse or expand every folder', run: () => $('tree-collapse').click() },
        { label: 'Toggle graph labels', keys: 'L in graph', run: toggleGraphLabels },
        { label: 'Show unresolved links in the graph', keys: 'U in graph', run: toggleGraphUnresolved },
        { label: 'Colour graph nodes by folder', keys: 'C in graph', run: toggleFolderColors },
        { label: 'Shuffle the automatic folder colours', run: shufflePalette },
        { label: 'Reset the folder colours you picked', run: resetFolderColors },
        { label: 'Filter the graph by tag', keys: 'T in graph', run: () => $('graph-tag').click() },
        { label: 'Toggle canvas grid snap', run: toggleCanvasSnap },
        { label: 'Colour the selected node or link', run: () => $('canvas-color').click() },
        { label: 'Link the selected node to a note', run: () => $('canvas-link').click() }
    ];

    function openPalette() {
        palette.classList.remove('hidden');
        paletteInput.value = '';
        paletteSel = 0;
        drawPalette();
        paletteInput.focus();
    }

    function hidePalette() {
        palette.classList.add('hidden');
        if (!editor.classList.contains('hidden')) editor.focus();
    }

    function drawPalette() {
        const q = paletteInput.value.trim();
        paletteHits = !q ? COMMANDS.slice() : COMMANDS
            .map(c => ({ c, hit: Q.fuzzy(q, c.label) }))
            .filter(x => x.hit)
            .sort((a, b) => b.hit.score - a.hit.score)
            .map(x => x.c);
        paletteSel = Math.min(paletteSel, Math.max(0, paletteHits.length - 1));
        paletteList.textContent = '';
        if (!paletteHits.length) paletteList.appendChild(el('div', 'empty-note', 'No command matches that'));
        paletteHits.forEach((c, i) => {
            const row = el('div', 'switch-item' + (i === paletteSel ? ' selected' : ''));
            row.appendChild(el('span', undefined, c.label));
            if (c.keys) row.appendChild(el('span', 'sub', c.keys));
            row.onclick = () => { paletteSel = i; acceptPalette(); };
            paletteList.appendChild(row);
        });
    }

    function acceptPalette() {
        const c = paletteHits[paletteSel];
        hidePalette();
        if (!c) return;
        try { c.run(); } catch (e) { fail(e); }
    }

    paletteInput.addEventListener('input', () => { paletteSel = 0; drawPalette(); });
    paletteInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); hidePalette(); return; }
        if (ev.key === 'Enter') { ev.preventDefault(); acceptPalette(); return; }
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            paletteSel = Math.min(paletteHits.length - 1, paletteSel + 1);
            drawPalette();
        }
        if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            paletteSel = Math.max(0, paletteSel - 1);
            drawPalette();
        }
    });

    // ---------- chips that drive the canvas and the graph ----------

    const CANVAS_COLORS = Object.keys(window.ZephyrCanvas.palette);

    // The chips that stayed are the ones Settings cannot cover: what the pane does
    // right now, not how the app behaves. Everything else became a setting.
    $('toggle-outline').onclick = () => switchTab('outline');
    $('toggle-zen').onclick = toggleZen;
    $('pin-file').onclick = togglePin;
    // The badge is a decision, not a reload: comparing first is what keeps a draft
    // from being thrown away by one click.
    diskBadge.onclick = () => {
        const session = docs.current(state.file);
        if (!session) return;
        // Same initialization as a failed save: the version on disk is captured first,
        // so the dialog compares real versions and an overwrite carries the revision the
        // user agreed to replace. Setting the state by hand used to send
        // expectedRevision: null and replace bytes nobody had seen.
        docs.markConflict(session, transport,
            'Something changed this file outside Zephyr while you were typing.')
            .then((ready) => resolveConflict(ready));
    };

    function settingsOpen() { return !settingsOverlay.classList.contains('hidden'); }

    function toggleCanvasSnap() {
        prefs.canvasSnap = !prefs.canvasSnap;
        Q.savePrefs(store, prefs);
        if (drawing) drawing.setSnap(prefs.canvasSnap);
        if (settingsOpen()) renderSettings();
    };
    $('canvas-duplicate').onclick = duplicateSelection;
    $('canvas-color').onclick = () => {
        if (!drawing) return;
        if (!drawing.selectionKind()) { fail('Select a node or an edge first.'); return; }
        colorPick = (colorPick + 1) % (CANVAS_COLORS.length + 1);
        const key = colorPick >= CANVAS_COLORS.length ? null : CANVAS_COLORS[colorPick];
        drawing.setColor(key);
        $('canvas-color').textContent = key ? `colour ${key}` : 'colour none';
    };
    $('canvas-link').onclick = async () => {
        if (!drawing) return;
        if (drawing.selectionKind() === 'edge') { fail('That is an edge, not a node.'); return; }
        if (drawing.selectionKind() !== 'node') { fail('Select a node first.'); return; }
        const node = drawing.getData().nodes.find(n => n.id === drawing.selected());
        const name = await ask('Link this node to a note', node && node.type === 'link' ? node.link : '');
        if (name === null) return;
        if (!String(name).trim()) { drawing.unlinkSelected(); return; }
        drawing.linkSelected(baseName(String(name).trim()));
    };

    function toggleGraphLabels() {
        prefs.graphLabels = !prefs.graphLabels;
        Q.savePrefs(store, prefs);
        if (graph) graph.setOptions({ labels: prefs.graphLabels });
        if (settingsOpen()) renderSettings();
    }
    function toggleGraphUnresolved() {
        prefs.graphUnresolved = !prefs.graphUnresolved;
        Q.savePrefs(store, prefs);
        renderGraph();
        if (settingsOpen()) renderSettings();
    }
    function toggleFolderColors() {
        prefs.graphFolderColors = !prefs.graphFolderColors;
        Q.savePrefs(store, prefs);
        renderGraph();
        renderTree();
        if (settingsOpen()) renderSettings();
    }
    // Rotating the wheel re-colours every folder that has no colour of its own.
    function shufflePalette() {
        prefs.paletteSeed = (prefs.paletteSeed + 1) % 360;
        Q.savePrefs(store, prefs);
        renderGraph();
        renderTree();
        if (settingsOpen()) renderSettings();
    }
    $('graph-tag').onclick = () => {
        if (!state.index || !state.index.tags.length) { graphTag = null; renderGraph(); return; }
        const tags = state.index.tags.map(t => t.tag);
        const i = tags.indexOf(graphTag);
        graphTag = i >= tags.length - 1 ? null : tags[i + 1];
        renderGraph();
    };

    // ---------- tree sorting and folding ----------

    const TREE_ORDER = ['name', 'mtime', 'words', 'recent'];
    function cycleTreeSort() {
        prefs.treeSort = TREE_ORDER[(TREE_ORDER.indexOf(prefs.treeSort) + 1) % TREE_ORDER.length];
        Q.savePrefs(store, prefs);
        renderTree();
        if (settingsOpen()) renderSettings();
    }
    $('tree-collapse').onclick = () => {
        const dirs = state.index
            ? [...new Set(state.index.files.map(f => folderOf(f.path)).filter(Boolean))]
            : [];
        prefs.collapsed = prefs.collapsed.length ? [] : dirs;
        Q.savePrefs(store, prefs);
        renderTree();
    };
    // ---------- settings ----------

    // Everything the removed chips used to do, plus the things that never had a
    // button: folder colours, the palette, suggestion popups, the autosave delay.
    // There is no Apply button — a change lands the moment you make it.
    function chip(text, active, onclick, title) {
        const b = el('button', 'chip-btn' + (active ? ' active' : ''), text);
        if (title) b.title = title;
        b.onclick = onclick;
        return b;
    }

    function settingRow(label, hint, control) {
        const line = el('div', 'settings-row');
        const head = el('div', 'settings-label');
        head.appendChild(el('span', undefined, label));
        if (hint) head.appendChild(el('span', 'settings-hint', hint));
        line.appendChild(head);
        line.appendChild(control);
        return line;
    }

    function settingActions(...buttons) {
        const acts = el('div', 'settings-actions');
        for (const b of buttons) acts.appendChild(b);
        return acts;
    }

    function settingPick(label, hint, options, current, choose) {
        const sel = el('select', 'settings-select');
        for (const [value, text] of options) {
            const opt = el('option', undefined, text);
            opt.value = value;
            if (String(value) === String(current)) opt.selected = true;
            sel.appendChild(opt);
        }
        sel.onchange = () => choose(sel.value);
        return settingRow(label, hint, sel);
    }

    function folderColourSection(chosen) {
        const sec = el('div', 'settings-section');
        sec.appendChild(el('div', 'section-label', 'Folder colours · graph'));
        if (!state.index) { sec.appendChild(el('div', 'empty-note', 'Open a vault to name its folders.')); return sec; }
        const folders = Q.folderList(state.index.files.map((f) => ({ folder: folderOf(f.path) })));
        if (!folders.length) { sec.appendChild(el('div', 'empty-note', 'Every note sits in the vault root.')); return sec; }
        for (const folder of folders) {
            const color = Q.folderColorFor(folder, chosen, prefs.paletteSeed);
            const line = el('div', 'settings-row colour-row');
            const head = el('div', 'settings-label');
            const swatch = el('span', 'swatch');
            swatch.style.background = color;
            head.appendChild(swatch);
            head.appendChild(el('span', undefined, folder ? folder.replace(/\//g, ' / ') : 'vault root'));
            head.appendChild(el('span', 'settings-hint', chosen[folder] ? 'your colour' : 'automatic'));
            line.appendChild(head);
            const pick = el('input');
            pick.type = 'color';
            pick.className = 'swatch-input';
            pick.value = color;
            pick.title = 'Pick a colour for this folder';
            pick.oninput = () => {
                Q.setFolderColor(store, state.root, folder, pick.value);
                renderGraph();
                renderTree();
            };
            line.appendChild(settingActions(
                pick,
                chip('reset', false, () => {
                    Q.clearFolderColor(store, state.root, folder);
                    renderGraph();
                    renderTree();
                    renderSettings();
                }, 'Give this folder back to its automatic colour')
            ));
            sec.appendChild(line);
        }
        sec.appendChild(settingRow('Automatic colours', 'unpicked folders get a hue from their name',
            settingActions(
                chip('shuffle', false, shufflePalette, 'Give every unpicked folder a new hue'),
                chip('reset all', false, resetFolderColors, 'Drop every colour you picked')
            )));
        return sec;
    }

    function renderSettings() {
        const chosen = Q.folderColors(store, state.root);
        settingsBody.textContent = '';

        const look = el('div', 'settings-section');
        look.appendChild(el('div', 'section-label', 'Appearance'));
        look.appendChild(settingPick('Theme', 'Ctrl+Shift+T cycles',
            Q.THEMES.map((t) => [t, t]), prefs.theme,
            (v) => { prefs.theme = v; applyChrome(); }));
        look.appendChild(settingRow('Zen mode', 'Ctrl+Shift+Z · Esc',
            chip(prefs.zen ? 'on' : 'off', !!prefs.zen, toggleZen, 'Just the note, nothing else')));
        look.appendChild(settingRow('Editor text', `${prefs.editorSize}px`,
            settingActions(
                chip('smaller', false, () => cycleEditorSize(-1), 'Ctrl+Shift+W'),
                chip('larger', false, () => cycleEditorSize(1), 'Ctrl+Shift+E')
            )));
        for (const [label, which] of [['Sidebar width', 'sidebar'], ['Side panel width', 'panel']]) {
            const lim = Q.PANEL_LIMITS[which];
            look.appendChild(settingRow(label, `${Q.panelWidth(prefs, which)}px · drag the hairline between the bars`,
                settingActions(
                    chip('narrower', false, () => setPanelWidth(which, Q.panelWidth(prefs, which) - 24, true), `Down to ${lim.min}px`),
                    chip('wider', false, () => setPanelWidth(which, Q.panelWidth(prefs, which) + 24, true), `Up to ${lim.max}px`),
                    chip('reset', false, () => setPanelWidth(which, lim.default, true), `Back to ${lim.default}px`)
                )));
        }

        const editing = el('div', 'settings-section');
        editing.appendChild(el('div', 'section-label', 'Editing'));
        editing.appendChild(settingPick('Autosave', 'notes and canvases · Ctrl+Shift+M toggles it',
            [['0', 'off — Ctrl+S only'], ['400', '400 ms'], ['700', '700 ms'], ['1500', '1.5 s'], ['3000', '3 s']],
            prefs.autosaveMs, (v) => {
                prefs.autosaveMs = Number(v);
                if (prefs.autosaveMs) autosaveMemory = prefs.autosaveMs;
                Q.savePrefs(store, prefs);
                applyAutosave();
            }));
        editing.appendChild(settingRow('Link and tag suggestions', 'while typing [[ or #',
            chip(prefs.suggest ? 'on' : 'off', prefs.suggest, toggleSuggest, 'Note and tag names under the caret')));
        editing.appendChild(settingPick('Tasks panel shows', 'Alt+2',
            [['all', 'every open task'], ['note', 'this note only'], ['done', 'finished tasks'], ['undone', 'unfinished tasks']],
            prefs.taskMode, (v) => {
                prefs.taskMode = v;
                Q.savePrefs(store, prefs);
                renderTasks();
                renderSettings();
            }));

        const vault = el('div', 'settings-section');
        vault.appendChild(el('div', 'section-label', 'Vault'));
        vault.appendChild(settingPick('File tree order', 'folder heads stay alphabetical',
            [['name', 'name'], ['mtime', 'last modified'], ['words', 'word count'], ['recent', 'recently opened']],
            prefs.treeSort, (v) => {
                prefs.treeSort = v;
                Q.savePrefs(store, prefs);
                renderTree();
                renderSettings();
            }));
        vault.appendChild(settingRow('Folded folders', `${prefs.collapsed.length} of them`,
            chip(prefs.collapsed.length ? 'unfold all' : 'fold all', !!prefs.collapsed.length,
                () => $('tree-collapse').click(), 'A folder head folds just itself')));
        vault.appendChild(settingRow('Colour nodes by folder', 'c in the graph',
            chip(prefs.graphFolderColors ? 'on' : 'off', prefs.graphFolderColors, toggleFolderColors,
                'One colour per folder, with a legend beside the graph')));
        vault.appendChild(folderColourSection(chosen));
        vault.appendChild(keptSection());

        const panes = el('div', 'settings-section');
        panes.appendChild(el('div', 'section-label', 'Graph and canvas'));
        panes.appendChild(settingRow('Label every node', 'l in the graph',
            chip(prefs.graphLabels ? 'on' : 'off', prefs.graphLabels, toggleGraphLabels,
                'Off: only the node you are looking at')));
        panes.appendChild(settingRow('Unresolved links', 'u in the graph',
            chip(prefs.graphUnresolved ? 'shown' : 'hidden', prefs.graphUnresolved, toggleGraphUnresolved,
                'Ghost nodes for notes nobody has written yet')));
        panes.appendChild(settingRow('Canvas grid snap', '40px grid',
            chip(prefs.canvasSnap ? 'on' : 'off', prefs.canvasSnap, toggleCanvasSnap,
                'Align drags and new nodes')));

        settingsBody.appendChild(look);
        settingsBody.appendChild(editing);
        settingsBody.appendChild(vault);
        settingsBody.appendChild(panes);
    }

    function openSettings() {
        renderSettings();
        settingsOverlay.classList.remove('hidden');
        loadKept();
    }

    function hideSettings() { settingsOverlay.classList.add('hidden'); }

    function toggleSuggest() {
        prefs.suggest = !prefs.suggest;
        Q.savePrefs(store, prefs);
        hideSuggestions();
        if (prefs.suggest) refreshSuggestions();
        if (settingsOpen()) renderSettings();
    }

    // Where the kept files live, and how to get rid of them or compare them.
    async function loadKept() {
        if (!state.root) { keptDrafts = []; return; }
        try { keptDrafts = await invoke('journal_list'); } catch (_) { keptDrafts = []; }
        if (settingsOpen()) renderSettings();
    }

    async function compareKept(entry) {
        let disk = null;
        try { disk = await invoke('read_file', { path: entry.path }); } catch (_) { disk = null; }
        const body = el('div', 'compare');
        body.appendChild(comparePane('Kept draft', entry.content,
            `${entry.message} · ${new Date(entry.saved_ms).toLocaleString()}`));
        body.appendChild(comparePane('On disk', disk ? disk.content : null, disk ? disk.revision : 'no file'));
        await modalChoice('Kept draft', body, [{ kind: 'back', label: 'Back' }]);
    }

    function keptSection() {
        const sec = el('div', 'settings-section');
        sec.appendChild(el('div', 'section-label', 'Kept files'));
        sec.appendChild(el('div', 'empty-note',
            'A save that could not land is journaled under .zephyr-journal/; a deleted note moves to .trash/. Nothing is deleted outright.'));
        if (!keptDrafts.length) sec.appendChild(el('div', 'empty-note', 'No kept drafts right now.'));
        for (const entry of keptDrafts) {
            const line = el('div', 'settings-row');
            const head = el('div', 'settings-label');
            head.appendChild(el('span', undefined, baseName(entry.path)));
            head.appendChild(el('span', 'settings-hint',
                `${entry.message} · ${new Date(entry.saved_ms).toLocaleString()}`));
            line.appendChild(head);
            line.appendChild(settingActions(
                chip('compare', false, () => compareKept(entry), 'Show the kept draft beside the file on disk'),
                chip('discard', false, async () => {
                    await invoke('journal_discard', { path: entry.path }).catch(fail);
                    await loadKept();
                }, 'Throw this kept draft away')
            ));
            sec.appendChild(line);
        }
        sec.appendChild(settingRow('Kept drafts', `${keptDrafts.length} journaled`,
            chip('reload', false, loadKept, 'Ask the backend what it is holding')));
        return sec;
    }

    function resetFolderColors() {
        if (!state.root) { fail('Open a vault first.'); return; }
        Q.resetFolderColors(store, state.root);
        renderGraph();
        renderTree();
        if (settingsOpen()) renderSettings();
    }

    function switchTab(tab) {
        state.tab = tab;
        document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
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
            if (ev && ev.shiftKey) { graphTag = tag; renderGraph(); setView('graph'); return; }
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
                    if (ev && ev.shiftKey) { graphTag = tag; renderGraph(); setView('graph'); return; }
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

    // Only a marker at the start of the line counts, so a literal "[ ]" inside the
    // task's own text is never touched.
    function taskMarkerOf(line) {
        const indent = line.length - line.trimStart().length;
        const body = line.slice(indent);
        let start = null;
        if (body.startsWith('-') || body.startsWith('*') || body.startsWith('+')) {
            const after = body.slice(1);
            if (!after.trimStart().startsWith('[')) return null;
            start = indent + 1 + (after.length - after.trimStart().length);
        } else if (body.startsWith('[')) {
            start = indent;
        } else {
            return null;
        }
        const rest = line.slice(start);
        if (rest.startsWith('[ ]')) return { start, end: start + 3, done: false };
        if (rest.startsWith('[x]') || rest.startsWith('[X]')) return { start, end: start + 3, done: true };
        return null;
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
                notice(prefs.autosaveMs ? 'Changed in the buffer — it will be saved shortly'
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
        if (!disk.exists) {
            fail(`${baseName(t.file)} is no longer on disk.`);
            await refresh(true);
            return false;
        }
        // A toggle is resolved here, against the line as it is on disk: the backend
        // only sets an explicit state, and a null `done` means "leave the box alone".
        // The revision of that same read is the one the edit must match.
        let done = opts.done === undefined ? null : opts.done;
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
            notice(outcome.status === 'unchanged' ? 'Already as it should be'
                : done !== null
                    ? (done ? 'Task ticked' : 'Task reopened')
                    : opts.due === '' ? 'Due date cleared' : 'Due date set');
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
    }

    // ---------- database view ----------
    // Frontmatter keys become columns. The rows come from Rust (get_folder_metadata),
    // cached against the index scan, so this is a view over data, not a second parser.

    // Images read for the preview, as data URLs, keyed by the file they came from.
    // Bounded: once the cached text passes ASSET_CACHE_CHARS the least recently
    // used images are dropped (and read again if they are shown again).
    const ASSET_CACHE_CHARS = 32 * 1024 * 1024;
    const assetUrls = Q.sizedCache(ASSET_CACHE_CHARS);

    // The table's rows go through four states: idle (nothing asked yet), loading,
    // ready and failed. A failure stays a failure until the user retries, chooses
    // another folder or reloads: rendering never asks again on its own, so a broken
    // backend costs one request, not one per frame.
    let metaTicket = 0;
    function invalidateMeta() {
        state.meta = null;
        if (state.metaStatus !== 'failed') state.metaStatus = 'idle';
    }

    async function loadMeta(force) {
        if (!state.root) { state.meta = null; state.metaStatus = 'idle'; return []; }
        const root = state.root, folder = state.metaFolder;
        const ticket = ++metaTicket;
        state.metaStatus = 'loading';
        try {
            const cache = await invoke('get_folder_metadata', {
                root,
                folder: folder || null,
                force: !!force
            });
            // Rows for another vault, another folder or an older request belong to a
            // question nobody is waiting on any more.
            if (ticket !== metaTicket || state.root !== root || state.metaFolder !== folder) return state.meta;
            state.meta = cache.rows || [];
            state.metaStatus = 'ready';
            state.metaError = '';
        } catch (e) {
            if (ticket !== metaTicket || state.root !== root) return state.meta;
            state.meta = null;
            state.metaStatus = 'failed';
            state.metaError = typeof e === 'string' ? e : (e && e.message) || String(e);
        }
        return state.meta;
    }

    // A user action (folder chip, Reload, Retry) is allowed to ask again.
    function reloadTable(force) {
        state.meta = null;
        state.metaStatus = 'idle';
        loadMeta(force).then(() => { if (state.view === 'table') renderTable(); });
        renderTable();
    }

    function chipButton(label, active, onClick, title) {
        const chip = el('button', 'chip-btn' + (active ? ' active' : ''), label);
        if (title) chip.title = title;
        chip.onclick = (ev) => { ev.stopPropagation(); onClick(); };
        return chip;
    }

    function relTime(ms) {
        const days = Math.round((Date.now() - Number(ms || 0)) / 86400000);
        if (days <= 0) return 'today';
        if (days === 1) return 'yesterday';
        if (days < 30) return `${days}d ago`;
        return new Date(Number(ms)).toLocaleDateString();
    }

    // The table is a shell built once per vault: the folder chips, the filter input,
    // the sort chips and the rows each have their own container and are redrawn on
    // their own. Typing in the filter redraws only the rows and the count, so the
    // input keeps its focus, its selection and any IME composition in progress.
    let tableShell = null;
    const TABLE_COLUMNS = 8;

    function renderTable() {
        if (!state.root) {
            tableShell = null;
            tableView.textContent = '';
            tableView.appendChild(el('div', 'empty-note', 'Open a vault'));
            return;
        }
        if (!tableShell || tableShell.root !== state.root || !tableView.contains(tableShell.bar)) buildTableShell();
        if (state.metaStatus === 'idle') {
            loadMeta(false).then(() => { if (state.view === 'table') renderTable(); });
        }
        renderTableFolders();
        renderTableSort();
        renderTableBody();
    }

    function buildTableShell() {
        tableView.textContent = '';
        const bar = el('div', 'table-bar');
        const nav = el('div', 'table-folders');
        const tools = el('div', 'table-tools');
        const filter = el('input', 'table-filter');
        filter.type = 'text';
        filter.placeholder = 'Filter rows';
        filter.setAttribute('aria-label', 'Filter rows');
        filter.value = state.metaFilter;
        filter.oninput = () => { state.metaFilter = filter.value; renderTableBody(); };
        tools.appendChild(filter);
        const layout = chipButton('', false, () => { state.metaGallery = !state.metaGallery; renderTableSort(); renderTableBody(); }, 'Cards or rows');
        tools.appendChild(layout);
        tools.appendChild(chipButton('Reload', false, () => reloadTable(true), 'Re-read every note'));
        const wide = el('span', 'table-wide');
        tools.appendChild(wide);
        const sort = el('div', 'table-sort');
        const count = el('span', 'table-count');
        bar.appendChild(nav);
        bar.appendChild(tools);
        bar.appendChild(sort);
        const body = el('div', 'table-body');
        tableView.appendChild(bar);
        tableView.appendChild(body);
        tableShell = { root: state.root, bar, nav, filter, layout, sort, count, body, wide };
    }

    function renderTableFolders() {
        const { nav } = tableShell;
        nav.textContent = '';
        const choose = (folder) => () => { state.metaFolder = folder; reloadTable(false); };
        nav.appendChild(chipButton('Whole vault', state.metaFolder === '', choose(''), 'Every note in the vault'));
        const rels = state.index ? state.index.files.map((f) => relPath(f.path)) : [];
        for (const { folder, count } of Q.vaultFolders(rels)) {
            nav.appendChild(chipButton(folder.replace(/\//g, ' / '), state.metaFolder === folder,
                choose(folder), `${count} note${count === 1 ? '' : 's'} in ${folder} and below`));
        }
    }

    function tableKeys() {
        const all = state.meta ? Q.metaColumns(state.meta, Infinity) : [];
        return { shown: all.slice(0, TABLE_COLUMNS), hidden: all.slice(TABLE_COLUMNS) };
    }

    function renderTableSort() {
        const { sort, layout, count, wide } = tableShell;
        wide.textContent = '';
        wide.appendChild(wideChip());
        layout.textContent = state.metaGallery ? 'Gallery' : 'Rows';
        layout.classList.toggle('active', state.metaGallery);
        sort.textContent = '';
        const { shown, hidden } = tableKeys();
        for (const key of [Q.META_NAME_KEY, '__folder', '__modified', '__words', '__tasks', ...shown]) {
            const label = key.startsWith('__') ? key.slice(2) : key;
            const active = (state.metaKey || Q.META_NAME_KEY) === key;
            const chip = chipButton(label + (active ? (state.metaDir === 1 ? ' ↑' : ' ↓') : ''), active, () => {
                if ((state.metaKey || Q.META_NAME_KEY) === key) state.metaDir = -state.metaDir;
                else { state.metaKey = key; state.metaDir = 1; }
                renderTableSort();
                renderTableBody();
            }, active ? (state.metaDir === 1 ? 'Ascending — click to flip' : 'Descending — click to flip') : 'Sort by this column');
            sort.appendChild(chip);
        }
        // The column limit is stated, not silent: the rest are still searchable.
        if (hidden.length) {
            const more = el('span', 'table-more', `+${hidden.length} more field${hidden.length === 1 ? '' : 's'}`);
            more.title = `Only the ${TABLE_COLUMNS} most-used fields get a column. The filter still searches these: ${hidden.join(', ')}`;
            sort.appendChild(more);
        }
        sort.appendChild(count);
    }

    function renderTableBody() {
        const { body, count } = tableShell;
        body.textContent = '';
        if (state.metaStatus === 'failed') {
            count.textContent = '';
            const box = el('div', 'empty-note table-failed');
            box.appendChild(el('div', undefined, 'The table could not be loaded: ' + (state.metaError || 'unknown error')));
            box.appendChild(chipButton('Retry', false, () => reloadTable(false), 'Ask again'));
            body.appendChild(box);
            return;
        }
        if (!state.meta) {
            count.textContent = '';
            body.appendChild(el('div', 'empty-note', 'Loading…'));
            return;
        }
        const { shown: keys, hidden } = tableKeys();
        const rows = Q.metaSort(Q.metaFilter(state.meta, state.metaFilter, keys.concat(hidden)),
            state.metaKey || Q.META_NAME_KEY, state.metaDir);
        count.textContent = rows.length === state.meta.length
            ? `${rows.length} notes` : `${rows.length} of ${state.meta.length} notes`;
        if (!state.meta.length) {
            body.appendChild(el('div', 'empty-note', state.metaFolder ? `No notes in ${state.metaFolder}` : 'No notes in this vault yet'));
            return;
        }
        if (!rows.length) {
            body.appendChild(el('div', 'empty-note', 'No notes match that filter'));
            return;
        }
        if (state.metaGallery) {
            const grid = el('div', 'table-gallery');
            for (const row of rows) grid.appendChild(galleryCard(row, keys));
            body.appendChild(grid);
            return;
        }
        const head = el('div', 'table-row head');
        head.appendChild(el('span', 'table-cell name', 'name'));
        for (const key of keys) head.appendChild(el('span', 'table-cell', key));
        head.appendChild(el('span', 'table-cell num', 'words'));
        head.appendChild(el('span', 'table-cell num', 'tasks'));
        head.appendChild(el('span', 'table-cell num', 'edited'));
        body.appendChild(head);
        for (const row of rows) body.appendChild(tableRowEl(row, keys));
    }

    // A row opens its note through the shared transition, and the editor is shown
    // when it lands. The table keeps its folder, filter and sort in `state`, so
    // coming back to it finds the same view.
    async function openFromTable(path) {
        const ok = await navigate(path);
        if (!ok) return;
        state.view = 'edit';
        state.prevView = 'edit';
        applyView();
        saveSession();
    }

    function tableRowEl(row, keys) {
        const line = el('div', 'table-row');
        const name = el('span', 'table-cell name');
        name.appendChild(el('b', undefined, row.name));
        if (row.folder) name.appendChild(el('span', 'sub', row.folder.replace(/\//g, ' / ')));
        line.appendChild(name);
        for (const key of keys) {
            const value = Q.metaValue(row, key);
            const cell = el('span', 'table-cell', value || '·');
            if (!value) cell.classList.add('blank');
            cell.title = value ? `${key}: ${value}` : `${key}: not set`;
            line.appendChild(cell);
        }
        line.appendChild(el('span', 'table-cell num', String(row.words)));
        line.appendChild(el('span', 'table-cell num',
            row.open_tasks ? `${row.open_tasks} open` : row.done_tasks ? `${row.done_tasks} done` : '—'));
        line.appendChild(el('span', 'table-cell num', relTime(row.mtime_ms)));
        line.title = row.path;
        line.onclick = () => { openFromTable(row.path); };
        return line;
    }

    function galleryCard(row, keys) {
        const card = el('div', 'table-card');
        card.appendChild(el('div', 'table-card-name', row.name));
        const fields = el('div', 'table-card-fields');
        for (const key of keys.slice(0, 4)) {
            const value = Q.metaValue(row, key);
            if (value) fields.appendChild(el('span', 'table-card-field', `${key}: ${value}`));
        }
        if (row.tags.length) fields.appendChild(el('span', 'table-card-field', row.tags.map(t => `#${t}`).join(' ')));
        if (!fields.childNodes.length) fields.appendChild(el('span', 'sub', 'no frontmatter'));
        card.appendChild(fields);
        card.appendChild(el('div', 'table-card-foot',
            `${row.words} words · ${row.open_tasks} open tasks · ${relTime(row.mtime_ms)}`));
        card.title = row.path;
        card.onclick = () => { openFromTable(row.path); };
        return card;
    }

    // ---------- Kanban hub ----------
    // Columns come from the 📅 date on each task. Dragging a card runs the same
    // single task operation: marker, date token, or both, against a row the index
    // reported and a revision just read from disk.

    // The local calendar day (Q.localDate), never toISOString(): that is UTC, and
    // a day off for anyone east or west of Greenwich near midnight.
    const todayIso = () => Q.localDate();

    function renderBoard() {
        const scroll = boardView.scrollLeft;
        boardView.textContent = '';
        if (!state.index) { boardView.appendChild(el('div', 'empty-note', 'Open a vault')); return; }
        const tasks = state.index.tasks || [];
        const today = todayIso();
        const cols = Q.kanbanColumns(tasks, today);

        const bar = el('div', 'board-bar');
        bar.appendChild(el('span', 'board-title', 'Kanban'));
        bar.appendChild(el('span', 'sub', `${tasks.length} tasks · ${today}`));
        bar.appendChild(el('span', 'sub', 'drag a card between columns'));
        bar.appendChild(wideChip());
        const hint = el('span', 'board-scroll-hint hidden', 'more columns → scroll sideways, or drag a card to the edge');
        bar.appendChild(hint);
        boardView.appendChild(bar);

        const grid = el('div', 'board-grid');
        for (const col of Q.KANBAN_COLUMNS) {
            const cellEl = el('div', 'board-col tone-' + col.tone);
            cellEl.dataset.col = col.id;
            const head = el('div', 'board-head');
            head.appendChild(el('span', undefined, col.label));
            head.appendChild(el('span', 'board-count', String(cols[col.id].length)));
            cellEl.appendChild(head);
            const body = el('div', 'board-body');
            const list = cols[col.id];
            if (!list.length) body.appendChild(el('div', 'empty-note', 'Nothing here'));
            // A column of thousands is drawn a page at a time; the count above is
            // the real one.
            const shown = state.boardShown[col.id] || LIST_PAGE;
            for (const t of list.slice(0, shown)) body.appendChild(boardCard(t));
            if (list.length > shown) {
                const more = chipButton(`Show ${Math.min(LIST_PAGE, list.length - shown)} more`, false, () => {
                    state.boardShown[col.id] = shown + LIST_PAGE;
                    renderBoard();
                }, `${list.length - shown} more cards in this column`);
                more.classList.add('list-more');
                body.appendChild(more);
            }
            cellEl.appendChild(body);
            cellEl.addEventListener('dragover', (ev) => { ev.preventDefault(); cellEl.classList.add('drop-on'); });
            cellEl.addEventListener('dragleave', () => cellEl.classList.remove('drop-on'));
            cellEl.addEventListener('drop', async (ev) => {
                ev.preventDefault();
                cellEl.classList.remove('drop-on');
                const path = ev.dataTransfer.getData('text/plain');
                const line = Number(ev.dataTransfer.getData('text/zephyr-line') || 0);
                if (!path || !line) return;
                await moveTask(path, line, col.id);
            });
            grid.appendChild(cellEl);
        }
        boardView.appendChild(grid);
        boardView.scrollLeft = scroll;
        // Columns that do not fit are said to exist, not silently cut off.
        requestAnimationFrame(() => hint.classList.toggle('hidden', grid.scrollWidth <= boardView.clientWidth + 1));
    }

    // While a card is dragged, holding it near the left or right edge scrolls the
    // board, so every column can be reached in one drag.
    boardView.addEventListener('dragover', (ev) => {
        const box = boardView.getBoundingClientRect();
        const edge = 56;
        if (ev.clientX < box.left + edge) boardView.scrollLeft -= 18;
        else if (ev.clientX > box.right - edge) boardView.scrollLeft += 18;
    });

    function boardCard(t) {
        const due = t.due || Q.dueDate(t.text);
        const card = el('div', 'board-card' + (t.done ? ' done' : ''));
        card.draggable = true;
        card.appendChild(el('div', 'board-card-text', t.text || '(empty task)'));
        const foot = el('div', 'board-card-foot');
        if (due) foot.appendChild(el('span', 'board-due', `📅 ${due}`));
        foot.appendChild(el('span', 'sub', baseName(t.file)));
        card.appendChild(foot);
        card.title = `${t.file}:${t.line}`;
        card.onclick = () => navigate(t.file).then((ok) => { if (ok) scrollEditorToLine(t.line, true); });
        card.addEventListener('dragstart', (ev) => {
            ev.dataTransfer.setData('text/plain', t.file);
            ev.dataTransfer.setData('text/zephyr-line', String(t.line));
            ev.dataTransfer.effectAllowed = 'move';
            card.classList.add('picked');
        });
        card.addEventListener('dragend', () => card.classList.remove('picked'));
        return card;
    }

    // Dragging a card is the same single operation: marker, date token, or both.
    // The card stays where it was when the edit does not land.
    // The rules live in Q.boardMove, once: each column sets the box and the date
    // together, and a card dropped back into its own column changes nothing.
    async function moveTask(path, line, colId) {
        const t = (state.index && state.index.tasks || []).find(x => x.file === path && x.line === line);
        if (!t) { notice('That card no longer matches the file'); await refresh(true); return; }
        const move = Q.boardMove(t, colId, todayIso());
        if (!move) { notice('Already in that column — nothing changed'); return; }
        await editTask(t, { done: move.done, due: move.due });
    }

    // ---------- visual table-cell editor ----------
    // A textarea has no cells, so an overlay sits over the one the caret is in and
    // writes raw Markdown back when you leave it. A hidden mirror of the editor
    // (same font, padding, width) measures where that cell really is, wrapped
    // lines and all.

    const mirror = el('div', 'mirror');
    wrapper.appendChild(mirror);

    function measureCell(cell) {
        const style = getComputedStyle(editor);
        mirror.style.font = style.font;
        mirror.style.padding = style.padding;
        mirror.style.width = `${editor.clientWidth}px`;
        mirror.style.transform = `translateY(${-editor.scrollTop}px)`;
        mirror.textContent = '';
        const lines = editor.value.split('\n');
        const lineStart = Q.lineBounds(editor.value, cell.start).start;
        for (let i = 0; i < cell.line; i++) {
            const row = el('div', 'mirror-line');
            if (i === cell.line - 1) {
                const from = cell.start - lineStart, to = cell.end - lineStart;
                row.appendChild(document.createTextNode(lines[i].slice(0, from)));
                const span = el('span', 'mirror-cell');
                span.textContent = lines[i].slice(from, to);
                row.appendChild(span);
                row.appendChild(document.createTextNode(lines[i].slice(to)));
            } else {
                row.textContent = lines[i];
            }
            mirror.appendChild(row);
        }
        const span = mirror.lastChild.querySelector('.mirror-cell');
        const r = span.getBoundingClientRect();
        const base = wrapper.getBoundingClientRect();
        return { left: r.left - base.left, top: r.top - base.top, width: r.width, height: r.height };
    }

    function openCellEditor() {
        if (state.canvas || !state.file) { notice('Open a note first.'); return; }
        const cell = Q.tableBlockAt(editor.value, editor.selectionStart);
        if (!cell) { notice('The cursor is not inside a table cell.'); return; }
        const box = measureCell(cell);
        cellEdit.value = cell.value;
        cellEdit.dataset.start = String(cell.start);
        cellEdit.dataset.end = String(cell.end);
        cellEdit.style.left = `${box.left}px`;
        cellEdit.style.top = `${box.top}px`;
        cellEdit.style.width = `${Math.max(120, box.width)}px`;
        cellEdit.style.minHeight = `${Math.max(26, box.height)}px`;
        cellEdit.classList.remove('hidden');
        cellEdit.focus();
        cellEdit.select();
    }

    function closeCellEditor(commit) {
        if (cellEdit.classList.contains('hidden')) return;
        const start = Number(cellEdit.dataset.start);
        const end = Number(cellEdit.dataset.end);
        cellEdit.classList.add('hidden');
        if (!commit) { editor.focus(); return; }
        if (editor.value.slice(start, end) === cellEdit.value) { editor.focus(); return; }
        editor.value = Q.replaceTableCell(editor.value, start, end, cellEdit.value);
        editor.selectionStart = editor.selectionEnd = start;
        editor.dispatchEvent(new Event('input'));   // autosave, preview, outline
        editor.focus();
    }

    cellEdit.addEventListener('keydown', (ev) => {
        ev.stopPropagation();   // typing into a cell is not a keyboard shortcut
        if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); closeCellEditor(true); }
        if (ev.key === 'Escape') { ev.preventDefault(); closeCellEditor(false); }
    });
    cellEdit.addEventListener('blur', () => closeCellEditor(true));
    editor.addEventListener('click', () => {
        // Clicking inside a cell opens the editor over it; clicking outside one
        // leaves the plain text cursor alone.
        if (!cellEdit.classList.contains('hidden')) return;
        if (!Q.tableBlockAt(editor.value, editor.selectionStart)) return;
        openCellEditor();
    });

    // ---------- attachments ----------
    // Pasting an image saves it beside the note and drops a ![](...) at the cursor.

    const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;   // MAX_ATTACHMENT_BYTES in lib.rs

    function fileToBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const text = String(reader.result);
                resolve(text.startsWith('base64,') ? text.slice(7) : text);
            };
            reader.onerror = () => reject(reader.error || new Error('Could not read that file'));
            reader.readAsDataURL(file);
        });
    }

    async function savePastedFile(file) {
        if (!/^image\//i.test(file.type || '')) { notice(`Skipped ${file.name}: not an image`); return; }
        if (file.size > MAX_ATTACHMENT_BYTES) {
            fail(`That image is ${Math.round(file.size / 1024)} KB (max 6 MB).`);
            return;
        }
        try {
            const hit = await invoke('save_attachment', {
                note: state.file, name: file.name || 'paste', data: await fileToBase64(file)
            });
            insertAtCaret(`![](${hit.rel})`);
            notice(`Attached ${hit.rel} (${Math.round(hit.bytes / 1024)} KB)`);
            renderPreview();
        } catch (e) { fail(e); }
    }

    // Plain text pastes keep the browser's default behaviour; files become assets.
    editor.addEventListener('paste', async (ev) => {
        const files = ev.clipboardData && ev.clipboardData.files;
        if (!files || !files.length) return;
        if (!state.file) { ev.preventDefault(); fail('Open a note before pasting an image.'); return; }
        ev.preventDefault();
        for (const file of files) await savePastedFile(file);
    });

    // A Markdown image path is relative to the note that holds it, and lib.rs only
    // takes absolute vault paths, so the two are joined here. Anything climbing out
    // of the vault returns null and is reported as unreadable instead of tried.
    // An image's path, resolved against the note that embeds it. Splits on path
    // separators only (a folder may have a space in its name) and keeps the root:
    // "/home/me/vault/a.md" stays absolute, "C:\\vault\\a.md" keeps its drive.
    function assetPath(src, notePath) {
        const file = String(notePath);
        const lead = /^[\\/]/.test(file) ? '/' : '';
        const base = file.split(/[/\\]/).filter(Boolean);
        base.pop();
        for (const part of String(src).split(/[/\\]/)) {
            if (!part || part === '.') continue;
            if (part === '..') {
                if (!base.length) return null;
                base.pop();
                continue;
            }
            base.push(part);
        }
        return base.length ? lead + base.join('/') : null;
    }

    // Images are read a few at a time rather than one after another, cached by
    // the file they resolve to (two notes can both say "pic.png" and mean
    // different files), and resolved against the note that rendered them even if
    // the user has moved on by the time a read comes back.
    const ASSET_READS = 6;
    async function loadAssets(root) {
        if (!TAURI || !state.file) return;
        const note = state.file;
        const imgs = [...root.querySelectorAll('img')].filter((i) => {
            const src = i.getAttribute('src') || '';
            return src && !/^(https?:|data:|blob:)/i.test(src);
        });
        const load = async (img) => {
            const src = img.getAttribute('src');
            const path = assetPath(src, note);
            const cached = path && assetUrls.get(path);
            if (cached) { img.src = cached; return; }
            try {
                if (!path) throw new Error('the path leaves the vault');
                const asset = await invoke('read_asset', { path });
                const url = `data:${asset.mime};base64,${asset.data}`;
                assetUrls.set(path, url);
                img.src = url;
            } catch (e) {
                img.classList.add('missing');
                img.title = `Cannot read ${src}: ${e}`;
            }
        };
        let next = 0;
        const worker = async () => { while (next < imgs.length) await load(imgs[next++]); };
        await Promise.all(Array.from({ length: Math.min(ASSET_READS, imgs.length) }, worker));
    }

    // ---------- create / rename / delete ----------

    async function createNote(name, content) {
        if (!state.root) { fail('Open a vault first (Ctrl+O).'); return; }
        const path = joinVault(name || '');
        if (!path) { fail('That name is not usable.'); return; }
        try {
            await invoke('create_file', { path, content: content || '' });
            await refresh(true);
            await navigate(path);
        } catch (e) { fail(e); }
    }

    async function newNoteFlow() {
        const name = await ask('New note', 'Untitled');
        if (name === null) return;
        await createNote(name, `# ${name.trim()}\n\n`);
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
        const inbound = (state.index && state.index.backlinks[oldPath]) || [];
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
            const now = (state.index && state.index.backlinks[path]) || [];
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
            editor.value = '';
            fileTitle.textContent = '—';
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
            const hits = await invoke('search_files', { root, query: term });
            if (seq !== searchSeq || root !== state.root || searchInput.value !== term) return;
            results.textContent = '';
            tree.classList.add('hidden');
            results.classList.remove('hidden');
            if (!hits.length) { results.appendChild(el('div', 'empty-note', 'No matches')); return; }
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

    // ---------- quick switcher ----------

    const switcher = $('quick-switcher');
    const switcherInput = $('switcher-input');
    const switcherList = $('switcher-list');
    let switcherHits = [], switcherSel = 0;

    function fuzzy(query, text) {
        const q = query.toLowerCase(), t = text.toLowerCase();
        if (!q) return { score: 1, marks: [] };
        const direct = t.indexOf(q);
        if (direct >= 0) return { score: 1000 - direct, marks: [] };
        let i = 0;
        const marks = [];
        for (const ch of q) {
            const at = t.indexOf(ch, i);
            if (at < 0) return null;
            marks.push(at);
            i = at + 1;
        }
        return { score: 500 - (marks[marks.length - 1] - marks[0]), marks };
    }

    function openSwitcher() {
        if (!state.index) { fail('Open a vault first (Ctrl+O).'); return; }
        switcher.classList.remove('hidden');
        switcherInput.value = '';
        switcherSel = 0;
        filterSwitcher('');
        switcherInput.focus();
    }

    function filterSwitcher(query) {
        const pinned = Q.pins(store, state.root);
        const recent = Q.recentPaths(store, state.root);
        const scored = [];
        for (const f of state.index.files) {
            const name = baseName(f.name);
            const hit = fuzzy(query, name);
            if (!hit) continue;
            // Word count is a mild tie-break; pinned notes lead and recently opened
            // ones beat everything else.
            const rank = recent.indexOf(f.path);
            scored.push({
                path: f.path, name, words: f.words, pinned: pinned.has(f.path), marks: hit.marks,
                score: hit.score + f.words * 0.01 + (pinned.has(f.path) ? 3000 : 0) + (rank >= 0 ? 200 - rank * 8 : 0)
            });
        }
        scored.sort((a, b) => b.score - a.score);
        switcherHits = scored.slice(0, 40);
        switcherSel = 0;
        drawSwitcher(query);
    }

    function drawSwitcher(query) {
        switcherList.textContent = '';
        if (!switcherHits.length) { switcherList.appendChild(el('div', 'empty-note', 'No matching notes')); return; }
        switcherHits.forEach((hit, i) => {
            const row = el('div', 'switch-item' + (i === switcherSel ? ' selected' : ''));
            const label = el('span');
            if (query && hit.marks.length) {
                let last = 0;
                for (const m of hit.marks) {
                    label.appendChild(document.createTextNode(hit.name.slice(last, m)));
                    label.appendChild(el('mark', undefined, hit.name[m]));
                    last = m + 1;
                }
                label.appendChild(document.createTextNode(hit.name.slice(last)));
            } else {
                label.textContent = hit.name;
            }
            row.appendChild(label);
            if (hit.pinned) row.appendChild(el('span', 'pin', '●'));
            row.appendChild(el('span', 'sub', `${hit.words} words`));
            row.onclick = () => { switcher.classList.add('hidden'); navigate(hit.path); };
            switcherList.appendChild(row);
        });
    }

    function switcherEnter() {
        const hit = switcherHits[switcherSel];
        switcher.classList.add('hidden');
        if (hit) navigate(hit.path);
    }

    // ---------- templates ----------

    const TEMPLATES = [
        {
            id: 'daily', label: 'Daily note',
            name: () => Q.localDate(),
            body: () => {
                const day = Q.localDate();
                const pretty = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
                return `---\ndate: ${day}\ntags: daily\n---\n\n# ${pretty}\n\n## Focus\n\n- [ ] \n\n## Notes\n\n## Log\n\n`;
            }
        },
        {
            id: 'meeting', label: 'Meeting',
            name: () => `Meeting ${Q.localDate()}`,
            body: () => `# Meeting — ${new Date().toLocaleDateString()}\n\n**Attendees:**\n\n**Decisions:**\n\n- \n\n**Action items:**\n\n- [ ] Owner: — Due: —\n`
        },
        {
            id: 'tasks', label: 'Task list',
            name: () => 'Tasks',
            body: () => `# Tasks\n\n## Today\n\n- [ ] \n\n## Later\n\n- [ ] \n\n## Done\n\n- [x] \n`
        },
        {
            id: 'reading', label: 'Reading notes',
            name: () => 'Reading — Untitled',
            body: () => `---\ntype: reading\nstatus: in progress\n---\n\n# Reading: Untitled\n\n**Author:**\n**Started:** ${Q.localDate()}\n\n## Highlights\n\n> \n\n## Takeaways\n\n- \n`
        },
        {
            id: 'diagram', label: 'Diagram note',
            name: () => 'Diagram',
            body: () => '# Diagram\n\n' + '```mermaid\n' + 'graph TD\n' + '  Start[Start] --> Decide{Decide?}\n' + '  Decide -->|yes| Ship([Ship])\n' + '  Decide -->|no| Rework\n' + '  Rework --> Decide\n' + '```\n'
        },
        {
            id: 'formula', label: 'Formula note',
            name: () => 'Formula',
            body: () => '# Formula\n\nInline math: $E = mc^2$, and $\\frac{a}{b} \\le \\sqrt{c}$.\n\n$$\n\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$\n'
        },
        {
            id: 'blank', label: 'Blank note',
            name: () => `Note ${Date.now() % 10000}`,
            body: () => ''
        }
    ];

    const templateMenu = $('template-menu');
    const templateList = $('template-list');
    let templateSel = 0;

    function openTemplates() {
        templateMenu.classList.remove('hidden');
        templateList.textContent = '';
        TEMPLATES.forEach((t, i) => {
            const row = el('div', 'switch-item' + (i === templateSel ? ' selected' : ''));
            row.appendChild(icon('i-template'));
            row.appendChild(el('span', undefined, t.label));
            row.onclick = () => useTemplate(t);
            templateList.appendChild(row);
        });
        templateMenu.focus();
    }

    async function useTemplate(t) {
        templateMenu.classList.add('hidden');
        await createNote(t.name(), t.body());
    }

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
            clearTimeout(previewTimer);
            previewTimer = setTimeout(renderPreview, 260);
        }
        clearTimeout(outlineTimer);
        outlineTimer = setTimeout(renderOutline, 500);
    });

    editor.addEventListener('click', updateCaret);
    editor.addEventListener('keyup', () => { updateCaret(); refreshSuggestions(); });
    editor.addEventListener('blur', hideSuggestions);
    editor.addEventListener('scroll', () => { if (!suggest.classList.contains('hidden')) drawSuggestions(); });

    editor.addEventListener('keydown', (ev) => {
        if (!suggest.classList.contains('hidden') && suggestKey(ev)) return;
        if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); toggleTaskLine(); return; }
        if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && applyFormat(ev)) { ev.preventDefault(); return; }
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
        if (ev.key === 'Escape') { renameInput.classList.add('hidden'); fileTitle.classList.remove('hidden'); }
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
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => runSearch(searchInput.value), 220);
    });

    switcherInput.addEventListener('input', () => filterSwitcher(switcherInput.value));
    switcherInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') { switcher.classList.add('hidden'); return; }
        if (ev.key === 'Enter') { ev.preventDefault(); switcherEnter(); return; }
        if (ev.key === 'ArrowDown') { ev.preventDefault(); switcherSel = Math.min(switcherHits.length - 1, switcherSel + 1); drawSwitcher(switcherInput.value); }
        if (ev.key === 'ArrowUp') { ev.preventDefault(); switcherSel = Math.max(0, switcherSel - 1); drawSwitcher(switcherInput.value); }
    });

    templateMenu.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') templateMenu.classList.add('hidden');
        if (ev.key === 'Enter') { ev.preventDefault(); useTemplate(TEMPLATES[templateSel]); }
        if (ev.key === 'ArrowDown') { ev.preventDefault(); templateSel = Math.min(TEMPLATES.length - 1, templateSel + 1); openTemplates(); }
        if (ev.key === 'ArrowUp') { ev.preventDefault(); templateSel = Math.max(0, templateSel - 1); openTemplates(); }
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
        if (ev.key === 'Escape') {
            if (!actionsMenu.classList.contains('hidden')) { closeActionsMenu(true); return; }
            // The cell editor sits on top of the page, so it is the first thing Esc closes.
            if (!cellEdit.classList.contains('hidden')) { closeCellEditor(false); return; }
            // Esc dismisses a dialog exactly like Cancel does.
            if (!$('modal').classList.contains('hidden')) { if (closeDialog) closeDialog(); return; }
            if (settingsOpen()) { hideSettings(); return; }
            switcher.classList.add('hidden');
            templateMenu.classList.add('hidden');
            if (!palette.classList.contains('hidden')) { hidePalette(); return; }
            if (!findBar.classList.contains('hidden')) { hideFind(); return; }
            if (prefs.zen) { toggleZen(); return; }
            if (state.view === 'graph' || state.view === 'table' || state.view === 'board') {
                state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
                applyView();
                return;
            }
            if (state.canvas && drawing) drawing.select(null);
            if (editor.classList.contains('hidden') && !preview.classList.contains('hidden')) setView('edit');
            hideSuggestions();
            return;
        }

        // Alt+1..4 reach the panel tabs without touching the mouse.
        if (ev.altKey && !(ev.ctrlKey || ev.metaKey)) {
            const tab = ['links', 'tasks', 'tags', 'outline'][Number(ev.key) - 1];
            if (tab) { ev.preventDefault(); switchTab(tab); return; }
        }

        // Bare letters drive the graph while it is on screen.
        if (state.view === 'graph' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
            switch (ev.key.toLowerCase()) {
                case 'l': ev.preventDefault(); toggleGraphLabels(); return;
                case 'u': ev.preventDefault(); toggleGraphUnresolved(); return;
                case 'c': ev.preventDefault(); toggleFolderColors(); return;
                case 't': ev.preventDefault(); $('graph-tag').click(); return;
                default: return;
            }
        }

        if (!(ev.ctrlKey || ev.metaKey)) return;
        if (!switcher.classList.contains('hidden') || !templateMenu.classList.contains('hidden') || !$('modal').classList.contains('hidden')) return;
        if (ev.shiftKey) {
            // Ctrl+Shift+<letter> is the QoL layer; palette letters stay theirs.
            if (ev.key.toLowerCase() === 's') {
                ev.preventDefault();
                if (settingsOpen()) hideSettings(); else openSettings();
                return;
            }
            if (ev.key.toLowerCase() === 'z') { ev.preventDefault(); toggleZen(); return; }
            if (ev.key.toLowerCase() === 'v') { ev.preventDefault(); toggleTable(); return; }
            if (ev.key.toLowerCase() === 'g') { ev.preventDefault(); toggleBoard(); return; }
            if (ev.key.toLowerCase() === 'a') { ev.preventDefault(); openCellEditor(); return; }
            if (ev.key.toLowerCase() === 'x') { ev.preventDefault(); requestClose(); return; }
            if (applyFormat(ev)) { ev.preventDefault(); return; }   // 'd' already lives in applyFormat
            return;
        }
        switch (ev.key.toLowerCase()) {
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
    document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => switchTab(t.dataset.tab); });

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
    const moreBtn = $('more-actions');
    const actionsMenu = $('actions-menu');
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
            const source = $(id);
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
        const first = actionsMenu.querySelector('.menu-item:not(:disabled)');
        if (first) first.focus();
    }
    moreBtn.onclick = () => {
        if (actionsMenu.classList.contains('hidden')) openActionsMenu(); else closeActionsMenu(true);
    };
    actionsMenu.addEventListener('keydown', (ev) => {
        const items = [...actionsMenu.querySelectorAll('.menu-item:not(:disabled)')];
        const at = items.indexOf(document.activeElement);
        const go = (i) => { ev.preventDefault(); items[(i + items.length) % items.length].focus(); };
        if (ev.key === 'ArrowDown') go(at + 1);
        else if (ev.key === 'ArrowUp') go(at - 1);
        else if (ev.key === 'Home') go(0);
        else if (ev.key === 'End') go(items.length - 1);
        else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeActionsMenu(true); }
        else if (ev.key === 'Tab') closeActionsMenu(false);
    });
    document.addEventListener('mousedown', (ev) => {
        if (!actionsMenu.contains(ev.target) && ev.target !== moreBtn && !moreBtn.contains(ev.target)) closeActionsMenu(false);
    });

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
    new MutationObserver((changes) => {
        for (const change of changes) {
            for (const node of change.addedNodes) {
                if (node.nodeType !== 1) continue;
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

    // The board and the table can take the whole window (both side bars fold
    // away while the view is open). Remembered, like the bar widths.
    function wideChip() {
        return chipButton(prefs.wideViews ? 'Full width ✓' : 'Full width', !!prefs.wideViews, () => {
            prefs.wideViews = !prefs.wideViews;
            Q.savePrefs(store, prefs);
            applyView();
        }, 'Fold both side bars away while this view is open');
    }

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

    // The watcher in Rust reports real disk changes through vault-changed; a slow
    // poll stays as the fallback for a window without the event API (the harness).
    function quiet() {
        return $('modal').classList.contains('hidden') && switcher.classList.contains('hidden')
            && actionsMenu.classList.contains('hidden')
            && templateMenu.classList.contains('hidden') && palette.classList.contains('hidden')
            && cellEdit.classList.contains('hidden');
    }
    // The window is only closed once every unsaved document has been resolved.
    if (TAURI && TAURI.event && TAURI.event.listen) {
        TAURI.event.listen('close-requested', () => {
            // A close request while a dialog is already open points at the dialog that
            // is there instead of stacking a second one behind it.
            if (closing) {
                if (!$('modal').classList.contains('hidden')) $('modal-ok').focus();
                return;
            }
            requestClose();
        }).catch(() => {});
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
    if (TAURI && TAURI.event && TAURI.event.listen) {
        TAURI.event.listen('vault-changed', () => {
            clearTimeout(metaTimer);
            metaTimer = setTimeout(requestSync, 140);
        }).catch(() => {});
    }
    setInterval(runPendingSync, 500);
    // The fallback for a missed event (or a window without the event API): the
    // backend's freshness probe is stat-only, so asking costs no file reads.
    setInterval(requestSync, 15000);
})();