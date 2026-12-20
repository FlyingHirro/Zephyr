// Zephyr's real-WebView self-test. Injected into the app's own WebView by the
// `webview-selftest` build (src-tauri/src/selftest.rs); never shipped. It drives
// the interface the way a person would, as far as a page script can, and
// reports every step to the app, which prints them and exits 0 or 1.
// Run by tests/test_webview_selftest.py.
(() => {
    if (window.top !== window || window.__zephyrSelftest) return;
    window.__zephyrSelftest = true;

    const steps = [];
    const problems = [];
    // Anything the engine refuses or throws while the app runs: a CSP rule this
    // WebView reads differently, a module that fails to load, a stray rejection.
    window.addEventListener('error', (e) => problems.push(`error: ${e.message} (${e.filename}:${e.lineno})`));
    window.addEventListener('unhandledrejection', (e) => problems.push(`unhandled rejection: ${e.reason && (e.reason.message || e.reason)}`));
    document.addEventListener('securitypolicyviolation', (e) => problems.push(`CSP refused ${e.blockedURI || 'inline'} (${e.violatedDirective})`));

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    async function until(what, check, ms = 10000) {
        const end = Date.now() + ms;
        for (;;) {
            let value;
            try { value = await check(); } catch (_) { value = null; }
            if (value) return value;
            if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
            await sleep(50);
        }
    }
    const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
    const sep = navigator.userAgent.includes('Windows') ? '\\' : '/';
    const treeItem = (name) => [...document.querySelectorAll('.tree-name')].find((n) => n.textContent.trim() === name);

    // Text typed into CodeMirror through the editing command a keyboard uses:
    // the caret goes to the end of the note, then insertText.
    function typeAtEnd(text) {
        const content = document.querySelector('#editor-host .cm-content');
        content.focus();
        const lines = content.querySelectorAll('.cm-line');
        const last = lines[lines.length - 1];
        const range = document.createRange();
        range.selectNodeContents(last);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, text);
    }
    const press = (key, opts = {}) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }));

    // A body may return { skip: why } when this platform cannot run the step.
    async function step(name, body) {
        try {
            const result = await body();
            steps.push(result && result.skip ? `skip ${name}: ${result.skip}` : `ok   ${name}`);
        } catch (e) {
            steps.push(`FAIL ${name}: ${e.message}`);
            throw e;
        }
    }

    async function run() {
        let vault = '';
        let alpha = '';
        await step(`the page loads its modules (${navigator.userAgent})`, async () => {
            await until('the vault button', () => document.querySelector('#open-folder'), 20000);
            await until('the Tauri bridge', () => window.__TAURI__ && window.__TAURI__.core);
        });
        await step('opening the vault lists its notes', async () => {
            document.querySelector('#open-folder').click();
            await until('Alpha and Beta in the tree', () => treeItem('Alpha') && treeItem('Beta'));
            vault = (await invoke('selftest_vault')) || '';
        });
        await step('opening a note shows it in the editor', async () => {
            treeItem('Alpha').click();
            await until('the note in CodeMirror', () => {
                const c = document.querySelector('#editor-host .cm-content');
                return c && c.textContent.includes('Alpha body');
            });
            alpha = vault ? `${vault}${sep}Alpha.md` : '';
            if (!alpha) throw new Error('no vault folder from the app');
        });
        await step('typing autosaves to the disk', async () => {
            typeAtEnd(' typed in the webview');
            await until('the typed text on disk', async () => (await invoke('read_file', { path: alpha })).content.includes('typed in the webview'), 8000);
        });
        await step('an outside change and a save open the conflict dialog', async () => {
            const before = (await invoke('read_file', { path: alpha })).content;
            typeAtEnd(' after the outside change');
            await invoke('selftest_touch', { path: alpha, text: before.replace('Alpha body', 'Changed outside') });
            press('s', { ctrlKey: true });
            await until('the Outside change dialog', () => {
                const title = document.querySelector('#modal-title');
                return title && !document.querySelector('#modal').classList.contains('hidden') && title.textContent.includes('Outside change');
            });
        });
        await step('overwriting from the dialog writes the draft', async () => {
            const button = await until('the overwrite button', () => [...document.querySelectorAll('#modal-extra button')].find((b) => b.textContent.includes('Overwrite')));
            button.click();
            await until('the draft on disk', async () => (await invoke('read_file', { path: alpha })).content.includes('after the outside change'), 8000);
        });
        await step('the preview renders headings, links and the Mermaid note', async () => {
            document.querySelector('#toggle-preview').click();
            await until('the rendered preview', () => {
                const p = document.querySelector('#preview');
                return p && p.querySelector('h1') && p.querySelector('a.wikilink') && p.querySelector('.mermaid-unsupported');
            });
        });
        // B68: with the window's drag-drop handler on, WebView2 never let an
        // HTML5 drag start. Only a real mouse goes through the platform's drag
        // loop, so the driver moves it (selftest.rs, selftest_drag). What the
        // page saw on the way tells a missing mouse apart from a broken drag.
        await step('a card dragged with the real mouse moves to another column', async () => {
            const beta = `${vault}${sep}Beta.md`;
            document.querySelector('#toggle-board').click();
            // The board renders again as the index refreshes, so a card found
            // early can be gone from the page by the time it is measured (CI on
            // Windows measured 0x0 and dragged from the window's corner). Find
            // both ends again until they have a size and stay put.
            const findCard = () => [...document.querySelectorAll('.board-col[data-col="overdue"] .board-card')]
                .find((c) => c.textContent.includes('Ship the selftest'));
            const findTarget = () => document.querySelector('.board-col[data-col="today"] .board-body');
            await until('the overdue card', findCard);
            findCard().scrollIntoView({ block: 'center', inline: 'center' });
            const placed = () => {
                const card = findCard();
                const target = findTarget();
                if (!card || !target) return null;
                const a = card.getBoundingClientRect();
                const b = target.getBoundingClientRect();
                return a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 ? { card, a, b } : null;
            };
            let spot = null;
            const where = () => {
                const view = document.querySelector('#board-view');
                const r = view ? view.getBoundingClientRect() : null;
                return `window ${innerWidth}x${innerHeight}, board view ${view ? (view.classList.contains('hidden') ? 'hidden' : 'shown') : 'missing'}`
                    + (r ? ` at ${Math.round(r.width)}x${Math.round(r.height)}` : '');
            };
            await until(`the card and the Today column, laid out and still (${where()})`, async () => {
                const first = placed();
                await sleep(300);
                const again = placed();
                if (!first || !again || first.card !== again.card) return false;
                const moved = Math.abs(first.a.x - again.a.x) + Math.abs(first.a.y - again.a.y) + Math.abs(first.b.x - again.b.x);
                spot = again;
                return moved < 1;
            });
            // A press on the card itself: a person's mouse elsewhere on a
            // developer's desktop must not read as the driver's.
            const seen = { mouse: false, dragstart: false, drop: false };
            spot.card.addEventListener('mousedown', () => { seen.mouse = true; }, true);
            document.addEventListener('dragstart', () => { seen.dragstart = true; }, true);
            document.addEventListener('drop', () => { seen.drop = true; }, true);
            const { a, b } = spot;
            const driven = await invoke('selftest_drag', {
                from: [a.x + a.width / 2, a.y + a.height / 2],
                to: [b.x + b.width / 2, b.y + Math.min(b.height / 2, 80)],
            });
            if (!driven) return { skip: 'no driver moves the real mouse on this platform' };
            try {
                await until('the moved card on disk', async () => !(await invoke('read_file', { path: beta })).content.includes('2020-01-02'), 15000);
            } catch (e) {
                throw new Error(`${e.message} (dragged from ${Math.round(a.x + a.width / 2)},${Math.round(a.y + a.height / 2)} in the page; mouse pressed on the card: ${seen.mouse}, dragstart: ${seen.dragstart}, drop: ${seen.drop})`);
            }
        });
        await step('nothing was refused or thrown on the way', async () => {
            if (problems.length) throw new Error(problems.join('; '));
        });
    }

    const start = () => run().then(
        () => invoke('selftest_report', { ok: true, steps }),
        (e) => invoke('selftest_report', { ok: false, steps: [...steps, ...problems.map((p) => `seen ${p}`), `stopped: ${e.message}`] }),
    );
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
})();
