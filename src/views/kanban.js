// The Kanban board: every task in the vault in five columns (overdue, today,
// upcoming, backlog, done). This file draws it and reports what the user did;
// it never edits a note. A drop calls onMove(path, line, column) and a click
// calls onOpen(task); app.js turns those into one task edit or one navigation.
// The column rules live in qol.js (kanbanColumns, boardMove).
// Moved out of app.js unchanged (P2.3).
(function (global) {
    'use strict';

    const Q = global.ZephyrQol;

    /**
     * @param {HTMLElement} boardView  the element the board fills
     * @param {{
     *   el: (tag: string, cls?: string, text?: string) => HTMLElement,
     *   chipButton: (label: string, active: boolean, run: () => void, title?: string) => HTMLElement,
     *   baseName: (path: string) => string,
     *   barExtras: () => HTMLElement[],
     *   onOpen: (task: object) => void,
     *   onMove: (path: string, line: number, column: string) => Promise<void>,
     *   page: number,
     * }} deps
     */
    function create(boardView, deps) {
        const { el, chipButton } = deps;
        const LIST_PAGE = deps.page;
        // Cards drawn per column past the first page; a new vault starts again.
        let shownIn = {};
        let last = { index: null, today: '' };

        function render(index, today) {
            last = { index, today };
            const scroll = boardView.scrollLeft;
            boardView.textContent = '';
            if (!index) { boardView.appendChild(el('div', 'empty-note', 'Open a vault')); return; }
            const tasks = index.tasks || [];
            const cols = Q.kanbanColumns(tasks, today);

            const bar = el('div', 'board-bar');
            bar.appendChild(el('span', 'board-title', 'Kanban'));
            bar.appendChild(el('span', 'sub', `${tasks.length} tasks · ${today}`));
            bar.appendChild(el('span', 'sub', 'drag a card between columns'));
            for (const extra of deps.barExtras()) bar.appendChild(extra);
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
                const shown = shownIn[col.id] || LIST_PAGE;
                for (const t of list.slice(0, shown)) body.appendChild(boardCard(t));
                if (list.length > shown) {
                    const more = chipButton(`Show ${Math.min(LIST_PAGE, list.length - shown)} more`, false, () => {
                        shownIn[col.id] = shown + LIST_PAGE;
                        render(last.index, last.today);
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
                    await deps.onMove(path, line, col.id);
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
            foot.appendChild(el('span', 'sub', deps.baseName(t.file)));
            card.appendChild(foot);
            card.title = `${t.file}:${t.line}`;
            card.onclick = () => deps.onOpen(t);
            card.addEventListener('dragstart', (ev) => {
                ev.dataTransfer.setData('text/plain', t.file);
                ev.dataTransfer.setData('text/zephyr-line', String(t.line));
                ev.dataTransfer.effectAllowed = 'move';
                card.classList.add('picked');
            });
            card.addEventListener('dragend', () => card.classList.remove('picked'));
            return card;
        }

        return {
            render,
            reset() { shownIn = {}; },
        };
    }

    global.ZephyrKanban = { create };
})(typeof window !== 'undefined' ? window : globalThis);
