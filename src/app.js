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

    const state = {
        root: null,
        file: null,
        content: '',
        view: 'edit',      // edit | preview | split
        tab: 'links',
        index: null
    };

    let saveTimer = 0, searchTimer = 0, previewTimer = 0, indexTimer = 0;
    let graph = null;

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

    const baseName = (p) => p.split(/[\\/]/).pop().replace(/\.md$/, '');
    const relPath = (p) => (state.root ? p.slice(state.root.length + 1) : p).replace(/\\/g, '/');
    // Wiki-links may name a subfolder ([[Projects/Alpha]]): keep the folder
    // parts, sanitize each segment, and let the backend create the directory.
    const joinVault = (name) => {
        const parts = String(name).split(/[\\/]/)
            .map(s => s.trim().replace(/[:*?"<>|]/g, '').trim())
            .filter(Boolean);
        if (!parts.length) return null;
        return state.root.replace(/[\\/]+$/, '') + '\\' + parts.join('\\') + '.md';
    };

    // ---------- vault ----------

    async function pickVault() {
        let chosen = null;
        try {
            chosen = await invoke('plugin:dialog|open', { options: { directory: true, title: 'Choose your notes folder' } });
        } catch (e) {
          fail('Folder picker needs the dialog plugin: ' + (e && e.message ? e.message : e));
            return;
        }
        if (!chosen) return;
        state.root = chosen;
        state.file = null;
        fileTitle.textContent = '—';
        editor.classList.remove('hidden');
        emptyState.classList.add('hidden');
        await refresh(true);
    }

    async function refresh(force) {
        if (!state.root) return;
        try {
            state.index = await invoke('vault_index', { root: state.root, force: !!force });
        } catch (e) { fail(e); return; }
        renderStats();
        renderTree();
        renderLinks();
        renderTasks();
        renderGraph();
        updateEditorStats();
    }

    function renderStats() {
        const s = state.index && state.index.stats;
        const vaultStats = $('vault-stats');
        if (!s) { vaultStats.textContent = 'No vault open'; $('stat-index').textContent = ''; return; }
        vaultStats.textContent = `${s.notes} notes · ${s.words} words · ${s.tasks - s.done_tasks}/${s.tasks} tasks`;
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
    }

    async function openFile(path) {
        try {
            state.content = await invoke('read_file', { path });
        } catch (e) { fail(e); return; }
        state.file = path;
        editor.value = state.content;
        editor.classList.remove('hidden');
        emptyState.classList.add('hidden');
        fileTitle.textContent = baseName(path);
        markSaved('Opened');
        renderTree();
        renderLinks();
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
        try {
            await invoke('write_file', { path: state.file, content: editor.value });
            state.content = editor.value;
            markSaved('Saved ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
            clearTimeout(indexTimer);
            indexTimer = setTimeout(() => refresh(true), 800);
        } catch (e) { fail(e); }
    }

    function updateEditorStats() {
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
    }

    function findNote(name) {
        if (!state.index) return null;
        const wanted = String(name).toLowerCase().replace(/\.md$/, '');
        return state.index.files.find(f =>
            baseName(f.name).toLowerCase() === wanted || relPath(f.path).toLowerCase() === wanted) || null;
    }

    function setView(view) {
        state.view = view;
        editor.classList.toggle('hidden', view === 'preview');
        preview.classList.toggle('hidden', view === 'edit');
        wrapper.classList.toggle('split', view === 'split');
        $('toggle-preview').classList.toggle('active', view === 'preview');
        $('toggle-split').classList.toggle('active', view === 'split');
        document.body.classList.toggle('no-panel', view === 'preview');
        if (view !== 'edit') renderPreview();
        if (graph) graph.resize();
    }

    function togglePreview() { setView(state.view === 'preview' ? 'edit' : 'preview'); }
    function toggleSplit() { setView(state.view === 'split' ? 'edit' : 'split'); }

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
            if (node.path) openFile(node.path);
            else createNote(node.name);
        });
        if (!state.index || !state.index.nodes.length) {
            graphHint.classList.remove('hidden');
            graph.setData([], [], null);
            return;
        }
        graphHint.classList.add('hidden');
        const nodes = state.index.nodes.map(n => ({
            id: n.id,
            name: n.name,
            degree: n.degree,
            path: n.resolved ? n.id : null,
            unresolved: !n.resolved
        }));
        graph.setData(nodes, state.index.edges, state.file);
    }

    function switchTab(tab) {
        state.tab = tab;
        document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
        $('panel-links').classList.toggle('hidden', tab !== 'links');
        $('panel-graph').classList.toggle('hidden', tab !== 'graph');
        $('panel-tasks').classList.toggle('hidden', tab !== 'tasks');
        if (tab === 'graph') {
            graphHint.classList.toggle('hidden', !!(state.index && state.index.nodes.length));
            requestAnimationFrame(() => graph && graph.resize());
        }
        if (tab === 'tasks') renderTasks();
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
        const name = renameInput.value.trim();
        renameInput.classList.add('hidden');
        fileTitle.classList.remove('hidden');
        if (!name || !state.file) return;
        try {
            const path = await invoke('rename_note', { path: state.file, newName: name });
            state.file = path;
            fileTitle.textContent = baseName(path);
            await refresh(true);
        } catch (e) { fail(e); }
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
            await refresh(true);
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
            case 'g': ev.preventDefault(); switchTab('graph'); break;
        }
    });

    $('open-folder').onclick = pickVault;
    $('empty-open').onclick = pickVault;
    $('new-note').onclick = newNoteFlow;
    $('toggle-preview').onclick = togglePreview;
    $('toggle-split').onclick = toggleSplit;
    $('templates').onclick = openTemplates;
    $('rename-file').onclick = startRename;
    $('delete-file').onclick = deleteFlow;
    document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => switchTab(t.dataset.tab); });

    updateEditorStats();
    switchTab('links');
})();