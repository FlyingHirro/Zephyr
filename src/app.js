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

    const state = {
        root: null,
        file: null,
        content: '',
        view: 'edit',      // edit | preview | split | graph
        prevView: 'edit',  // what Ctrl+G / Esc returns to
        tab: 'links',
        index: null,
        canvas: null,      // CanvasDoc while a .canvas file is open, else null
        canvases: [],      // canvas files in the vault, from list_canvas
        tagFilter: null,   // tag chosen in the Tags panel (or by clicking a #tag)
        panelPeek: false   // right panel shown in full preview after a #tag click
    };
    let appliedView = null;

    let saveTimer = 0, searchTimer = 0, previewTimer = 0, indexTimer = 0, canvasTimer = 0;
    let graph = null;
    let drawing = null;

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
        return new Promise((resolve) => {
            const box = $('modal');
            $('modal-title').textContent = title;
            const body = $('modal-body');
            body.textContent = '';
            body.appendChild(bodyNode);
            const ok = $('modal-ok');
            ok.textContent = okLabel || 'OK';
            ok.style.background = danger ? 'var(--danger)' : 'var(--accent)';
            ok.style.color = danger ? '#2a1216' : '#0d1a18';
            box.classList.remove('hidden');
            const close = (value) => {
                box.classList.add('hidden');
                $('modal-ok').onclick = null;
                $('modal-cancel').onclick = null;
                resolve(value);
            };
            $('modal-ok').onclick = () => {
                const input = body.querySelector('input');
                close(input ? input.value : true);
            };
            $('modal-cancel').onclick = () => close(null);
            const input = body.querySelector('input');
            if (input) { input.focus(); input.select(); }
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

    function fail(err) {
      const msg = typeof err === 'string' ? err : (err && err.message) || String(err);
      modal('Zephyr', el('div', undefined, msg), 'Dismiss');
    }

    const baseName = (p) => p.split(/[\\/]/).pop().replace(/\.(md|canvas)$/, '');
    const relPath = (p) => (state.root ? p.slice(state.root.length + 1) : p).replace(/\\/g, '/');
    // New paths use whatever separator the vault root actually uses, so creating
    // notes/canvases works on Windows (`C:\vault`) and POSIX (`/home/hiro/vault`).
    const vaultBase = () => (state.root || '').replace(/[\\/]+$/, '');
    const vaultSep = () => (state.root && state.root.includes('/') ? '/' : '\\');
    // Wiki-links may name a subfolder ([[Projects/Alpha]]): keep the folder
    // parts, sanitize each segment, and let the backend create the directory.
    const joinVault = (name) => {
        const parts = String(name).split(/[\\/]/)
            .map(s => s.trim().replace(/[:*?"<>|]/g, '').trim())
            .filter(Boolean);
        if (!parts.length) return null;
        return vaultBase() + vaultSep() + parts.join(vaultSep()) + '.md';
    };

    // ---------- vault ----------

    async function pickVault() {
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
        state.root = chosen;
        state.file = null;
        state.canvas = null;
        state.view = 'edit';
        clearTimeout(canvasTimer);
        fileTitle.textContent = '—';
        applyView();
        await refresh(true);
    }

    async function refresh(force) {
        if (!state.root) return;
        try {
            state.index = await invoke('vault_index', { root: state.root, force: !!force });
            // Canvas files sit beside the notes but are not part of the .md index.
            state.canvases = await invoke('list_canvas', { root: state.root }).catch(() => []);
        } catch (e) { fail(e); return; }
        renderStats();
        renderTree();
        renderLinks();
        renderTasks();
        renderTags();
        renderGraph();
        updateEditorStats();
    }

    function renderStats() {
        const s = state.index && state.index.stats;
        const vaultStats = $('vault-stats');
        if (!s) { vaultStats.textContent = 'No vault open'; $('stat-index').textContent = ''; return; }
        vaultStats.textContent = `${s.notes} notes · ${s.words} words · ${s.tasks - s.done_tasks}/${s.tasks} tasks · ${s.tags} tags`;
        $('stat-index').textContent = `${s.edges} links · ${s.unresolved} unresolved · index ${s.rebuild_ms}ms`;
    }

    function renderTree() {
        tree.textContent = '';
        if (!state.index) return;
        const folders = new Map();
        for (const f of state.index.files) {
            const rel = relPath(f.path);
            const slash = rel.lastIndexOf('/');
            const dir = slash === -1 ? '' : rel.slice(0, slash);
            if (!folders.has(dir)) folders.set(dir, []);
            folders.get(dir).push(f);
        }
        for (const dir of [...folders.keys()].sort()) {
            if (dir) tree.appendChild(el('div', 'tree-dir', dir.replace(/\//g, ' / ')));
            const items = folders.get(dir).sort((a, b) => a.name.localeCompare(b.name));
            for (const f of items) {
                const row = el('div', 'tree-item' + (f.path === state.file ? ' active' : ''));
                row.appendChild(icon('i-pencil'));
                row.appendChild(el('span', 'tree-name', baseName(f.name)));
                row.title = f.path;
                row.onclick = () => openFile(f.path);
                tree.appendChild(row);
            }
        }
        if (state.canvases.length) {
            tree.appendChild(el('div', 'tree-dir', 'Canvas'));
            for (const c of state.canvases) {
                const row = el('div', 'tree-item canvas' + (c.path === state.file ? ' active' : ''));
                row.appendChild(icon('i-canvas'));
                row.appendChild(el('span', 'tree-name', baseName(c.name)));
                row.title = c.path;
                row.onclick = () => openCanvas(c.path);
                tree.appendChild(row);
            }
        }
    }

    async function openFile(path) {
        try {
            state.content = await invoke('read_file', { path });
        } catch (e) { fail(e); return; }
        state.canvas = null;
        clearTimeout(canvasTimer);
        state.file = path;
        editor.value = state.content;
        fileTitle.textContent = baseName(path);
        markSaved('Opened');
        applyView();
        renderTree();
        renderLinks();
        renderTags();
        renderGraph();
        updateEditorStats();
        if (state.view !== 'edit') renderPreview();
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

    async function saveNow() {
        if (!state.file) return;
        if (state.canvas) return saveCanvasNow();
        try {
            await invoke('write_file', { path: state.file, content: editor.value });
            state.content = editor.value;
            markSaved('Saved ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
            clearTimeout(indexTimer);
            indexTimer = setTimeout(() => refresh(true), 800);
        } catch (e) { fail(e); }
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
        $('stat-read').textContent = words ? `${Math.max(1, Math.round(words / 220))} min read` : '—';
    }

    // ---------- preview ----------

    function renderPreview() {
        preview.textContent = '';
        const inner = el('div', 'preview-inner');
        inner.innerHTML = window.ZephyrMarkdown.parse(editor.value);
        preview.appendChild(inner);
        preview.querySelectorAll('.wikilink').forEach((a) => {
            a.onclick = () => {
                const hit = findNote(a.dataset.note);
                if (hit) openFile(hit.path);
                else createNote(a.dataset.note);
            };
        });
        // #tags (inline or frontmatter chips) open the Tags panel on that tag.
        preview.querySelectorAll('.tag[data-tag]').forEach((t) => {
            t.onclick = () => selectTag(t.dataset.tag);
        });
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
        const hit = findNote(parts.join('/')) || findNote(rel);
        if (hit) openFile(hit.path);
        else fail('No note matches the link: ' + href);
    }

    function findNote(name) {
        if (!state.index) return null;
        const wanted = String(name).toLowerCase().replace(/\.md$/, '');
        return state.index.files.find(f =>
            baseName(f.name).toLowerCase() === wanted || relPath(f.path).toLowerCase() === wanted) || null;
    }

    // One place decides what the middle panel shows: editor, preview, split,
    // a .canvas document, or the graph.
    function applyView() {
        // Any view change ends a panel peek.
        if (state.view !== appliedView) { state.panelPeek = false; appliedView = state.view; }
        const graphOn = state.view === 'graph';
        const canvasOn = !!state.canvas && !graphOn;
        graphCanvas.classList.toggle('hidden', !graphOn);
        graphTip.classList.toggle('hidden', !graphOn);
        graphHint.classList.toggle('hidden', !graphOn || !!(state.index && state.index.nodes.length));
        drawingCanvas.classList.toggle('hidden', !canvasOn);
        canvasHint.classList.toggle('hidden', !canvasOn);
        canvasName.classList.toggle('hidden', !canvasOn);
        editor.classList.toggle('hidden', graphOn || canvasOn || state.view === 'preview');
        preview.classList.toggle('hidden', graphOn || canvasOn || state.view === 'edit');
        emptyState.classList.toggle('hidden', !!state.root || graphOn || canvasOn);
        wrapper.classList.toggle('split', state.view === 'split' && !graphOn && !canvasOn);
        $('toggle-preview').classList.toggle('active', state.view === 'preview');
        $('toggle-split').classList.toggle('active', state.view === 'split');
        $('toggle-graph').classList.toggle('active', graphOn);
        $('toggle-preview').disabled = graphOn || canvasOn;
        $('toggle-split').disabled = graphOn || canvasOn;
        document.body.classList.toggle('no-panel', state.view === 'preview' && !graphOn && !state.panelPeek);
        if (graphOn) requestAnimationFrame(() => { if (graph) { graph.resize(); graph.fit(); } });
        if (!graphOn && !canvasOn && state.view !== 'edit') renderPreview();
    }

    function setView(view) {
        if (state.canvas && view !== 'graph') return;   // a canvas has no editor/preview halves
        if (view !== 'graph') state.prevView = view;
        state.view = view;
        applyView();
    }

    function togglePreview() { setView(state.view === 'preview' ? 'edit' : 'preview'); }
    function toggleSplit() { setView(state.view === 'split' ? 'edit' : 'split'); }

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
        const names = [];
        const re = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
        let m;
        while ((m = re.exec(text))) {
            const name = m[1].trim();
            if (name) names.push(name);
        }
        return names;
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
            const hit = findNote(name);
            const row = el('div', 'link-item' + (hit ? '' : ' unresolved'));
            row.appendChild(icon(hit ? 'i-link' : 'i-plus'));
            row.appendChild(el('span', undefined, name));
            row.onclick = () => { hit ? openFile(hit.path) : createNote(name); };
            out.appendChild(row);
        }
        const backlinks = state.index.backlinks[state.file] || [];
        if (!backlinks.length) back.appendChild(el('div', 'empty-note', 'Nothing references this note yet'));
        for (const src of backlinks) {
            const row = el('div', 'link-item');
            row.appendChild(icon('i-link'));
            row.appendChild(el('span', undefined, baseName(src)));
            row.onclick = () => openFile(src);
            back.appendChild(row);
        }
    }

    // ---------- graph ----------

    function renderGraph() {
        if (!graph) graph = window.ZephyrGraph.create(graphCanvas, (node) => {
            // Clicking a node leaves graph view and opens the note behind it.
            if (state.view === 'graph') state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
            applyView();
            if (node.path) openFile(node.path);
            else createNote(node.name);
        });
        if (!state.index || !state.index.nodes.length) {
            graph.setData([], [], null);
            applyView();
            return;
        }
        const nodes = state.index.nodes.map(n => ({
            id: n.id,
            name: n.name,
            degree: n.degree,
            path: n.resolved ? n.id : null,
            unresolved: !n.resolved
        }));
        graph.setData(nodes, state.index.edges, state.file);
    }

    // ---------- canvas ----------

    function touchCanvas() {
        state.canvas = drawing.getData();
        markDirty();
        clearTimeout(canvasTimer);
        canvasTimer = setTimeout(saveCanvasNow, 700);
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
                onOpen: (link) => {
                    const hit = findNote(String(link).replace(/\.md$/, ''));
                    if (hit) openFile(hit.path);
                    else fail(`No note named ${link} in this vault.`);
                },
                onLabel: (edge) => ask('Edge label', edge.label || '', 'Save').then((text) => {
                    if (text === null) return;
                    edge.label = text.trim();
                    drawing.redraw();
                    touchCanvas();
                })
            });
        }
        return drawing;
    }

    async function openCanvas(path) {
        let doc;
        try {
            doc = await invoke('read_canvas', { path });
        } catch (e) { fail(e); return; }
        state.canvas = doc;
        state.file = path;
        state.content = '';
        state.view = state.view === 'graph' ? 'edit' : state.view;
        clearTimeout(saveTimer);
        fileTitle.textContent = baseName(path);
        canvasNameBtn.textContent = baseName(path);
        markSaved('Opened');
        const view = ensureDrawing();
        view.setData(doc);
        view.resize();
        applyView();
        renderTree();
        renderLinks();
        renderTags();
        renderGraph();
        updateEditorStats();
    }

    async function saveCanvasNow() {
        if (!state.file || !state.canvas || !drawing) return;
        try {
            await invoke('write_canvas', { path: state.file, doc: drawing.getData() });
            state.canvas = drawing.getData();
            markSaved('Saved ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        } catch (e) { fail(e); }
    }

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
            await invoke('create_file', { path, content: JSON.stringify(starter) });
            await refresh(true);
            await openCanvas(path);
        } catch (e) { fail(e); }
    }

    function switchTab(tab) {
        state.tab = tab;
        document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
        $('panel-links').classList.toggle('hidden', tab !== 'links');
        $('panel-tasks').classList.toggle('hidden', tab !== 'tasks');
        $('panel-tags').classList.toggle('hidden', tab !== 'tags');
        if (tab === 'tasks') renderTasks();
        if (tab === 'tags') renderTags();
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
        row.onclick = () => { state.tagFilter = active ? null : tag; renderTags(); };
        return row;
    }

    function renderTags() {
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
                chip.onclick = () => { state.tagFilter = tag; renderTags(); };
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
                row.onclick = () => openFile(f.path);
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

    // ---------- tasks ----------

    function renderTasks() {
        const panel = $('panel-tasks');
        panel.textContent = '';
        if (!state.index) { panel.appendChild(el('div', 'empty-note', 'Open a vault')); return; }
        const tasks = state.index.tasks;
        if (!tasks.length) { panel.appendChild(el('div', 'empty-note', 'No `- [ ]` tasks in this vault')); return; }
        const done = tasks.filter(t => t.done).length;
        panel.appendChild(el('div', 'task-summary', `${done} of ${tasks.length} done`));
        const byFile = new Map();
        for (const t of tasks) {
            if (!byFile.has(t.file)) byFile.set(t.file, []);
            byFile.get(t.file).push(t);
        }
        for (const [path, list] of byFile) {
            const group = el('div', 'task-group');
            group.appendChild(el('div', 'section-label', baseName(path)));
            for (const t of list) {
                const row = el('div', 'task-row' + (t.done ? ' done' : ''));
                const box = el('span', 'task-box' + (t.done ? ' done' : ''));
                box.textContent = t.done ? '✓' : '';
                row.appendChild(box);
                const body = el('div');
                body.appendChild(el('div', 'task-text', t.text || '(empty task)'));
                row.appendChild(body);
                row.onclick = async () => {
                    try {
                        await invoke('toggle_task', { path: t.file, line: t.line });
                        if (state.file === t.file) {
                            state.content = await invoke('read_file', { path: t.file });
                            editor.value = state.content;
                            markSaved('Saved');
                        }
                        await refresh(true);
                    } catch (e) { fail(e); }
                };
                group.appendChild(row);
            }
            panel.appendChild(group);
        }
    }

    // ---------- create / rename / delete ----------

    async function createNote(name, content) {
        if (!state.root) { fail('Open a vault first (Ctrl+O).'); return; }
        const path = joinVault(name || '');
        if (!path) { fail('That name is not usable.'); return; }
        try {
            await invoke('create_file', { path, content: content || '' });
            await refresh(true);
            await openFile(path);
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

    // A pending autosave must land before the rename: a debounced write firing
    // mid-rename would recreate the old file beside the renamed one.
    async function flushPendingSave() {
        const pending = saveState.classList.contains('dirty');
        clearTimeout(saveTimer);
        clearTimeout(canvasTimer);
        if (pending) await saveNow();
    }

    // One rename path for the header (Ctrl+R, double-click the title) and the
    // canvas view's own name chip.
    async function renameCurrent(raw) {
        const name = String(raw || '').trim();
        if (!name || !state.file || name === baseName(state.file)) return;
        try {
            await flushPendingSave();
            const withExt = name.includes('.') ? name : name + (state.canvas ? '.canvas' : '.md');
            const path = await invoke('rename_note', { path: state.file, newName: withExt });
            state.file = path;
            fileTitle.textContent = baseName(path);
            canvasNameBtn.textContent = baseName(path);
            await refresh(true);
        } catch (e) { fail(e); }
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
        if (!state.file) { fail('No note open.'); return; }
        const ok = await confirmBox('Delete note', `Delete “${baseName(state.file)}” permanently? Plain files on disk, no trash.`);
        if (!ok) return;
        try {
            await invoke('delete_file', { path: state.file });
            state.file = null;
            state.content = '';
            editor.value = '';
            editor.classList.add('hidden');
            emptyState.classList.remove('hidden');
            fileTitle.textContent = '—';
            saveState.textContent = '';
            state.canvas = null;
            clearTimeout(canvasTimer);
            state.view = state.view === 'graph' ? 'edit' : state.view;
            await refresh(true);
            applyView();
            renderLinks();
        } catch (e) { fail(e); }
    }

    // ---------- search ----------

    async function runSearch(term) {
        if (!state.root || !term.trim()) {
            results.classList.add('hidden');
            tree.classList.remove('hidden');
            return;
        }
        try {
            const hits = await invoke('search_files', { root: state.root, query: term });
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
                const line = el('div', 'result-line');
                const text = (hit.matches[0] && hit.matches[0].text) || hit.name;
                const idx = text.toLowerCase().indexOf(term.toLowerCase());
                if (idx >= 0) {
                    line.appendChild(document.createTextNode(text.slice(0, idx)));
                    line.appendChild(el('b', undefined, text.slice(idx, idx + term.length)));
                    line.appendChild(document.createTextNode(text.slice(idx + term.length)));
                } else {
                    line.textContent = text;
                }
                item.appendChild(line);
                item.onclick = () => openFile(hit.file);
                results.appendChild(item);
            }
        } catch (e) { fail(e); }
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
        const scored = [];
        for (const f of state.index.files) {
            const name = baseName(f.name);
            const hit = fuzzy(query, name);
            if (hit) scored.push({ path: f.path, name, words: f.words, score: hit.score + f.words * 0.01, marks: hit.marks });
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
            row.appendChild(el('span', 'sub', `${hit.words} words`));
            row.onclick = () => { switcher.classList.add('hidden'); openFile(hit.path); };
            switcherList.appendChild(row);
        });
    }

    function switcherEnter() {
        const hit = switcherHits[switcherSel];
        switcher.classList.add('hidden');
        if (hit) openFile(hit.path);
    }

    // ---------- templates ----------

    const TEMPLATES = [
        {
            id: 'daily', label: 'Daily note',
            name: () => new Date().toISOString().slice(0, 10),
            body: () => {
                const day = new Date().toISOString().slice(0, 10);
                const pretty = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
                return `---\ndate: ${day}\ntags: daily\n---\n\n# ${pretty}\n\n## Focus\n\n- [ ] \n\n## Notes\n\n## Log\n\n`;
            }
        },
        {
            id: 'meeting', label: 'Meeting',
            name: () => `Meeting ${new Date().toISOString().slice(0, 10)}`,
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
            body: () => `---\ntype: reading\nstatus: in progress\n---\n\n# Reading: Untitled\n\n**Author:**\n**Started:** ${new Date().toISOString().slice(0, 10)}\n\n## Highlights\n\n> \n\n## Takeaways\n\n- \n`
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
        markDirty();
        updateEditorStats();
        clearTimeout(saveTimer);
        saveTimer = setTimeout(saveNow, 700);
        if (state.view === 'split') {
            clearTimeout(previewTimer);
            previewTimer = setTimeout(renderPreview, 260);
        }
    });

    editor.addEventListener('keydown', (ev) => {
        if (ev.key === 'Tab' && !ev.ctrlKey && !ev.metaKey) {
            ev.preventDefault();
            const start = editor.selectionStart;
            editor.value = editor.value.slice(0, start) + '  ' + editor.value.slice(editor.selectionEnd);
            editor.selectionStart = editor.selectionEnd = start + 2;
            editor.dispatchEvent(new Event('input'));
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
        o.addEventListener('mousedown', (ev) => { if (ev.target === o) o.classList.add('hidden'); });
    });

    document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
            switcher.classList.add('hidden');
            templateMenu.classList.add('hidden');
            if (state.view === 'graph') {
                state.view = state.canvas ? 'edit' : (state.prevView || 'edit');
                applyView();
                return;
            }
            if (state.canvas && drawing) drawing.select(null);
            if (editor.classList.contains('hidden') && !preview.classList.contains('hidden')) setView('edit');
            return;
        }
        if (!(ev.ctrlKey || ev.metaKey)) return;
        if (!switcher.classList.contains('hidden') || !templateMenu.classList.contains('hidden') || !$('modal').classList.contains('hidden')) return;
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
    $('new-note').onclick = newNoteFlow;
    $('new-canvas').onclick = newCanvasFlow;
    $('toggle-preview').onclick = togglePreview;
    $('toggle-split').onclick = toggleSplit;
    $('toggle-graph').onclick = toggleGraph;
    $('templates').onclick = openTemplates;
    $('rename-file').onclick = startRename;
    $('delete-file').onclick = deleteFlow;
    document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => switchTab(t.dataset.tab); });

    updateEditorStats();
    switchTab('links');
    applyView();
})();