// src/core/ipc.js: the page's one door to the backend. A result comes through
// exactly as the backend sent it (a conflict is a result, not an error), and a
// failure always arrives as an IpcError carrying the backend's own words and the
// command that failed, whether the bridge rejected with a string (Tauri) or an
// Error (the dev server's stub).
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/core/ipc.js', import.meta.url)), 'utf8');
globalThis.window = globalThis;
const { create, IpcError, errorText } = await import(new URL('../src/core/ipc.js', import.meta.url));

const bridge = (impl) => ({ core: { invoke: impl } });

test('a conflict reaches the UI intact', async () => {
    const outcome = {
        status: 'conflict', revision: 'v1-a-b', disk_revision: 'v2-c-d',
        disk_content: 'theirs\n', message: 'the file changed since Zephyr read it',
    };
    const invoke = create(bridge(async () => outcome));
    const got = await invoke('write_file', { path: '/v/a.md', content: 'mine\n' });
    assert.equal(got, outcome, 'the same object, not a copy or a rewrite');
    assert.deepEqual(got, {
        status: 'conflict', revision: 'v1-a-b', disk_revision: 'v2-c-d',
        disk_content: 'theirs\n', message: 'the file changed since Zephyr read it',
    });
});

test('the arguments reach the bridge unchanged', async () => {
    let seen = null;
    const invoke = create(bridge(async (cmd, args) => { seen = [cmd, args]; return null; }));
    const args = { path: '/v/a.md', expectedRevision: 'v1-a-b' };
    await invoke('write_file', args);
    assert.equal(seen[0], 'write_file');
    assert.equal(seen[1], args);
});

test('a string rejection (Tauri) becomes an IpcError with the backend text', async () => {
    const invoke = create(bridge(async () => { throw 'Refused: /x is outside the open vault'; }));
    await assert.rejects(invoke('read_asset', { path: '/x' }), (e) => {
        assert.ok(e instanceof IpcError);
        assert.ok(e instanceof Error);
        assert.equal(e.message, 'Refused: /x is outside the open vault');
        assert.equal(e.command, 'read_asset');
        assert.equal(`${e}`, 'Refused: /x is outside the open vault', 'no "Error: " prefix in messages');
        return true;
    });
});

test('an Error rejection (the dev server stub) reads exactly the same', async () => {
    const invoke = create(bridge(async () => { throw new Error('Refused: /x is outside the open vault'); }));
    await assert.rejects(invoke('read_asset', { path: '/x' }), (e) => {
        assert.equal(`${e}`, 'Refused: /x is outside the open vault');
        assert.equal(e.command, 'read_asset');
        return true;
    });
});

test('a bridge that throws synchronously still gives a rejected promise', async () => {
    const invoke = create(bridge(() => { throw new Error('bad arguments'); }));
    const p = invoke('vault_index', {});
    assert.ok(p instanceof Promise);
    await assert.rejects(p, /bad arguments/);
});

test('without the app window every call fails, as a promise, with the reason', async () => {
    const invoke = create(undefined);
    await assert.rejects(invoke('vault_index', {}), (e) => {
        assert.ok(e instanceof IpcError);
        assert.match(e.message, /must run inside the app window/);
        return true;
    });
});

test('errorText reads strings, Errors and anything else', () => {
    assert.equal(errorText('plain'), 'plain');
    assert.equal(errorText(new Error('boxed')), 'boxed');
    assert.equal(errorText(new IpcError('x', 'typed')), 'typed');
    assert.equal(errorText({ toString: () => 'odd' }), 'odd');
    assert.equal(errorText(null), 'Unknown error');
});
