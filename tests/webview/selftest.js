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

    async function step(name, body) {
        try {
            await body();
            steps.push(`ok   ${name}`);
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
