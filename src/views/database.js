// The database view: every note's frontmatter as rows (or cards), narrowed to a
// folder, filtered and sorted. The rows come from Rust (get_folder_metadata),
// cached against the index scan, so this is a view over data, not a second parser.
// It owns its own state (the rows, the load status, folder, filter, sort and
// layout) and reports a chosen row through onOpen; app.js decides what opening
// means. Moved out of app.js (P2.3); the code is unchanged apart from where its
// state lives.
(function (global) {
    'use strict';

    const Q = global.ZephyrQol;

    /**
     * @param {HTMLElement} tableView  the element the table fills
     * @param {{
     *   invoke: (cmd: string, args?: object) => Promise<any>,
     *   errorText: (e: any) => string,
     *   el: (tag: string, cls?: string, text?: string) => HTMLElement,
     *   chipButton: (label: string, active: boolean, run: () => void, title?: string) => HTMLElement,
     *   relPath: (path: string) => string,
     *   root: () => string|null,
     *   index: () => object|null,
     *   shown: () => boolean,
     *   barExtras: () => HTMLElement[],
     *   onOpen: (path: string) => void,
     * }} deps
     */
    function create(tableView, deps) {
        const { el, chipButton } = deps;
        const fresh = () => ({
            rows: null,        // database rows from get_folder_metadata
            folder: '',        // folder the view is narrowed to ('' = whole vault)
            key: '',           // column to sort by ('' = file name)
            dir: 1,            // 1 ascending, -1 descending
            filter: '',        // substring filter over name, folder, tags and columns
            gallery: false,    // cards instead of rows
            status: 'idle',    // idle, loading, ready or failed: see loadMeta
            error: '',         // why the last load failed, shown beside Retry
        });
        let t = fresh();

        // The table's rows go through four states: idle (nothing asked yet), loading,
        // ready and failed. A failure stays a failure until the user retries, chooses
        // another folder or reloads: rendering never asks again on its own, so a broken
        // backend costs one request, not one per frame.
        let metaTicket = 0;
        function invalidate() {
            t.rows = null;
            if (t.status !== 'failed') t.status = 'idle';
        }

        async function loadMeta(force) {
            if (!deps.root()) { t.rows = null; t.status = 'idle'; return []; }
            const root = deps.root(), folder = t.folder;
            const ticket = ++metaTicket;
            t.status = 'loading';
            try {
                const cache = await deps.invoke('get_folder_metadata', {
                    root,
                    folder: folder || null,
                    force: !!force
                });
                // Rows for another vault, another folder or an older request belong to a
                // question nobody is waiting on any more.
                if (ticket !== metaTicket || deps.root() !== root || t.folder !== folder) return t.rows;
                t.rows = cache.rows || [];
                t.status = 'ready';
                t.error = '';
            } catch (e) {
                if (ticket !== metaTicket || deps.root() !== root) return t.rows;
                t.rows = null;
                t.status = 'failed';
                t.error = deps.errorText(e);
            }
            return t.rows;
        }

        // A user action (folder chip, Reload, Retry) is allowed to ask again.
        function reloadTable(force) {
            t.rows = null;
            t.status = 'idle';
            loadMeta(force).then(() => { if (deps.shown()) renderTable(); });
            renderTable();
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
            if (!deps.root()) {
                tableShell = null;
                tableView.textContent = '';
                tableView.appendChild(el('div', 'empty-note', 'Open a vault'));
                return;
            }
            if (!tableShell || tableShell.root !== deps.root() || !tableView.contains(tableShell.bar)) buildTableShell();
            if (t.status === 'idle') {
                loadMeta(false).then(() => { if (deps.shown()) renderTable(); });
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
            filter.value = t.filter;
            filter.oninput = () => { t.filter = filter.value; renderTableBody(); };
            tools.appendChild(filter);
            const layout = chipButton('', false, () => { t.gallery = !t.gallery; renderTableSort(); renderTableBody(); }, 'Cards or rows');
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
            tableShell = { root: deps.root(), bar, nav, filter, layout, sort, count, body, wide };
        }

        function renderTableFolders() {
            const { nav } = tableShell;
            nav.textContent = '';
            const choose = (folder) => () => { t.folder = folder; reloadTable(false); };
            nav.appendChild(chipButton('Whole vault', t.folder === '', choose(''), 'Every note in the vault'));
            const index = deps.index();
            const rels = index ? index.files.map((f) => deps.relPath(f.path)) : [];
            for (const { folder, count } of Q.vaultFolders(rels)) {
                nav.appendChild(chipButton(folder.replace(/\//g, ' / '), t.folder === folder,
                    choose(folder), `${count} note${count === 1 ? '' : 's'} in ${folder} and below`));
            }
        }

        function tableKeys() {
            const all = t.rows ? Q.metaColumns(t.rows, Infinity) : [];
            return { shown: all.slice(0, TABLE_COLUMNS), hidden: all.slice(TABLE_COLUMNS) };
        }

        function renderTableSort() {
            const { sort, layout, count, wide } = tableShell;
            wide.textContent = '';
            for (const extra of deps.barExtras()) wide.appendChild(extra);
            layout.textContent = t.gallery ? 'Gallery' : 'Rows';
            layout.classList.toggle('active', t.gallery);
            sort.textContent = '';
            const { shown, hidden } = tableKeys();
            for (const key of [Q.META_NAME_KEY, '__folder', '__modified', '__words', '__tasks', ...shown]) {
                const label = key.startsWith('__') ? key.slice(2) : key;
                const active = (t.key || Q.META_NAME_KEY) === key;
                const chip = chipButton(label + (active ? (t.dir === 1 ? ' ↑' : ' ↓') : ''), active, () => {
                    if ((t.key || Q.META_NAME_KEY) === key) t.dir = -t.dir;
                    else { t.key = key; t.dir = 1; }
                    renderTableSort();
                    renderTableBody();
                }, active ? (t.dir === 1 ? 'Ascending — click to flip' : 'Descending — click to flip') : 'Sort by this column');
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
            if (t.status === 'failed') {
                count.textContent = '';
                const box = el('div', 'empty-note table-failed');
                box.appendChild(el('div', undefined, 'The table could not be loaded: ' + (t.error || 'unknown error')));
                box.appendChild(chipButton('Retry', false, () => reloadTable(false), 'Ask again'));
                body.appendChild(box);
                return;
            }
            if (!t.rows) {
                count.textContent = '';
                body.appendChild(el('div', 'empty-note', 'Loading…'));
                return;
            }
            const { shown: keys, hidden } = tableKeys();
            const rows = Q.metaSort(Q.metaFilter(t.rows, t.filter, keys.concat(hidden)),
                t.key || Q.META_NAME_KEY, t.dir);
            count.textContent = rows.length === t.rows.length
                ? `${rows.length} notes` : `${rows.length} of ${t.rows.length} notes`;
            if (!t.rows.length) {
                body.appendChild(el('div', 'empty-note', t.folder ? `No notes in ${t.folder}` : 'No notes in this vault yet'));
                return;
            }
            if (!rows.length) {
                body.appendChild(el('div', 'empty-note', 'No notes match that filter'));
                return;
            }
            if (t.gallery) {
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
            line.onclick = () => { deps.onOpen(row.path); };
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
            card.onclick = () => { deps.onOpen(row.path); };
            return card;
        }

        return {
            render: renderTable,
            // A new index: the rows are out of date (a failure stays a failure).
            invalidate,
            // A user action may ask again: Reload, Retry, a folder chip, the palette.
            reload: reloadTable,
            // A new vault: everything starts again, sort and layout included.
            reset() {
                const { key, dir, gallery } = t;
                t = fresh();
                Object.assign(t, { key, dir, gallery });
                metaTicket++;
                tableShell = null;
            },
            status: () => t.status,
        };
    }

    global.ZephyrDatabase = { create };
})(typeof window !== 'undefined' ? window : globalThis);
