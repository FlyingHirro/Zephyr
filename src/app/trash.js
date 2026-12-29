// Zephyr — The trash: what was deleted, and putting it back.
import * as Q from '../qol.js';
import { invoke } from './dom.js';
import { state } from './state.js';
import { el, fail, modalChoice } from './modals.js';
import { chip, settingActions } from './settings.js';
import { refresh } from './sidebar.js';

async function openTrash() {
    if (!state.root) { fail('Open a vault first.'); return; }
    const root = state.root;
    const body = el('div');
    const said = el('div', 'trash-said');
    said.setAttribute('role', 'status');
    const list = el('div', 'trash-list');
    list.tabIndex = 0;
    body.appendChild(said);
    body.appendChild(list);

    const draw = async () => {
        /** @type {import('../core/ipc.js').TrashItem[]} */
        const items = await invoke('trash_list');
        list.textContent = '';
        if (!items.length) { list.appendChild(el('div', 'empty-note', 'The trash is empty.')); return; }
        for (const group of Q.trashGroups(items)) {
            if (group.folder) {
                const head = row(`${group.folder}/`, `${group.items.length} files`, 'restore all', group.items);
                head.classList.add('trash-folder');
                list.appendChild(head);
            }
            for (const t of group.items) {
                list.appendChild(row(t.home, `last edited ${new Date(t.mtime_ms).toLocaleString()}`, 'restore', [t]));
            }
        }
    };
    const row = (name, hint, label, items) => {
        const line = el('div', 'settings-row');
        const text = el('div', 'settings-label');
        text.appendChild(el('span', undefined, name));
        text.appendChild(el('span', 'settings-hint', hint));
        line.appendChild(text);
        line.appendChild(settingActions(chip(label, false, () => restore(items), `Put back ${name}`)));
        return line;
    };
    const restore = async (items) => {
        if (state.root !== root) return;
        let back = 0;
        const problems = [];
        for (const t of items) {
            try { await invoke('trash_restore', { item: t.item }); back += 1; }
            catch (e) { problems.push(String(e)); }
        }
        const done = back === 1 && items.length === 1 ? `Restored ${items[0].home}.` : `Restored ${back} of ${items.length} files.`;
        said.textContent = [back ? done : '', ...problems.slice(0, 3),
            problems.length > 3 ? `and ${problems.length - 3} more` : ''].filter(Boolean).join(' ');
        said.classList.toggle('bad', problems.length > 0);
        await draw().catch(fail);
        if (back) await refresh(true);
    };

    try { await draw(); } catch (e) { fail(e); return; }
    await modalChoice('Trash', body, [{ kind: 'done', label: 'Done' }]);
}

export { openTrash };
