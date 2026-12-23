// The Kanban board: every task in the vault in five columns (overdue, today,
// upcoming, backlog, done). This file draws it and reports what the user did;
// it never edits a note. A drop calls onMove(path, line, column) and a click
// calls onOpen(task); the app (src/app/) turns those into one task edit or one navigation.
// The column rules live in qol.js (kanbanColumns, boardMove).
// Moved out of app.js unchanged (P2.3).
import * as Q from '../qol.js';

/**
 * @param {HTMLElement} boardView  the element the board fills
 * @param {{
 *   el: <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K],
 *   chipButton: (label: string, active: boolean, run: () => void, title?: string) => HTMLElement,
 *   baseName: (path: string) => string,
 *   barExtras: () => HTMLElement[],
 *   onOpen: (task: object) => void,
 *   onMove: (path: string, line: number, column: string, text: string) => Promise<void>,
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
        // A rebuild drops each column's scroll position and the focus on its
        // "Show more" button; remember both, so a drop or a page of cards
        // leaves the reader where they were.
        const colScroll = new Map();
        for (const bodyEl of boardView.querySelectorAll('.board-body'))
            if (bodyEl.scrollTop) colScroll.set(bodyEl.parentElement.dataset.col, bodyEl.scrollTop);
        const hadMoreFocus = !!(document.activeElement && document.activeElement.classList
            && document.activeElement.classList.contains('list-more'));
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
            // A depth counter, not dragleave: crossing a card inside the column
            // fires leave+enter and made the highlight flicker.
            let depth = 0;
            cellEl.addEventListener('dragenter', (ev) => { ev.preventDefault(); depth += 1; cellEl.classList.add('drop-on'); });
            cellEl.addEventListener('dragover', (ev) => { ev.preventDefault(); });
            cellEl.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) cellEl.classList.remove('drop-on'); });
            cellEl.addEventListener('drop', async (ev) => {
                ev.preventDefault();
                depth = 0;
                cellEl.classList.remove('drop-on');
                const path = ev.dataTransfer.getData('text/plain');
                const line = Number(ev.dataTransfer.getData('text/zephyr-line') || 0);
                // B103: the card's own text travels with the drag. A line number
                // alone can name a different task after an outside edit moved
                // things under the drag; the drop resolves by text, not by line.
                const text = ev.dataTransfer.getData('text/zephyr-text');
                if (!path || !line) return;
                await deps.onMove(path, line, col.id, text);
            });
            grid.appendChild(cellEl);
        }
        boardView.appendChild(grid);
        boardView.scrollLeft = scroll;
        for (const bodyEl of boardView.querySelectorAll('.board-body')) {
            const at = colScroll.get(bodyEl.parentElement.dataset.col);
            if (at) bodyEl.scrollTop = at;
        }
        if (hadMoreFocus) {
            const more = /** @type {HTMLElement | null} */ (boardView.querySelector('.list-more'));
            if (more) more.focus();
        }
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
        card.appendChild(el('div', 'board-card-text', Q.taskLabel(t.text || '') || '(empty task)'));
        const foot = el('div', 'board-card-foot');
        if (due) foot.appendChild(el('span', 'board-due', `📅 ${due}`));
        foot.appendChild(el('span', 'sub', deps.baseName(t.file)));
        card.appendChild(foot);
        card.title = `${t.file}:${t.line}`;
        card.onclick = () => deps.onOpen(t);
        card.addEventListener('dragstart', (ev) => {
            ev.dataTransfer.setData('text/plain', t.file);
            ev.dataTransfer.setData('text/zephyr-line', String(t.line));
            ev.dataTransfer.setData('text/zephyr-text', t.text || '');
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

export { create };
