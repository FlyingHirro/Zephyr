// src/core/navigation.js: leaving one document and opening another, against the
// real save engine (core/documents.js) and a disk that answers like lib.rs. The
// dialogs are scripted: each test says what the user would choose.
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const load = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
globalThis.window = globalThis;
const docs = await import(new URL('../src/core/documents.js', import.meta.url));
const Navigation = await import(new URL('../src/core/navigation.js', import.meta.url));
const rev = (text) => docs.revisionOf(text);

// A disk like lib.rs: guarded writes; `failWrites` makes writes fail the way a
// locked or read-only file does.
function disk(files) {
    docs.closeAll();
    const calls = { read: [], write: [] };
    return {
        files, calls, failWrites: false,
        async read(path) {
            calls.read.push(path);
            if (!(path in files)) throw 'there is no file at ' + path;
            return { content: files[path], revision: rev(files[path]), eol: 'lf', final_newline: true };
        },
        async write(req) {
            calls.write.push(req.path);
            if (this.failWrites) throw 'Permission denied (os error 13)';
            if (req.expectedRevision !== null && req.expectedRevision !== rev(files[req.path])) {
                return { status: 'conflict', disk_revision: rev(files[req.path]), disk_content: files[req.path],
                         message: 'the file changed since Zephyr read it' };
            }
            files[req.path] = req.content;
            return { status: 'saved', revision: rev(req.content) };
        },
    };
}

// The page's side, scripted. `answers` says what each dialog returns.
function harness(d, answers = {}) {
    const seen = { asked: [], resolved: [], discarded: [], locks: [], readFailed: [], opened: 0 };
    const transport = { read: (req) => d.read(req.path), write: (req) => d.write(req) };
    const nav = Navigation.create({
        docs,
        read: (path) => d.read(path),
        write: (session) => docs.save(session, transport),
        autosaveMs: () => (answers.autosave === undefined ? 700 : answers.autosave),
        askLeave: async (session, reason) => { seen.asked.push(reason); return answers.leave || null; },
        resolve: async (session) => { seen.resolved.push(session.path); return !!answers.resolve; },
        discarded: (session) => seen.discarded.push(session.path),
        lock: (on) => seen.locks.push(on),
        beforeOpen: () => { seen.opened++; },
        readFailed: (e, stale) => seen.readFailed.push([String(e), stale]),
    });
    return { nav, seen };
}

async function openNote(d, path) {
    const r = await d.read(path);
    return docs.open(path, r.content, { type: 'note', revision: r.revision, eol: 'lf', final_newline: true });
}

test('a failed save blocks a transition', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n' });
    const a = await openNote(d, '/v/A.md');
    docs.touch(a, 'a, edited\n');
    d.failWrites = true;
    const { nav, seen } = harness(d, { resolve: false });       // the user keeps the draft
    const out = await nav.open('/v/B.md', '/v/A.md');
    assert.equal(out, null, 'nothing is opened');
    assert.deepEqual(seen.resolved, ['/v/A.md'], 'the failure is put to the user');
    assert.deepEqual(d.calls.read, ['/v/A.md'], 'B is never even read');
    assert.equal(docs.current('/v/A.md').content, 'a, edited\n', 'the draft is still there');
    assert.ok(docs.current('/v/A.md').dirty);
    assert.equal(d.files['/v/A.md'], 'a\n', 'and the disk is untouched');
    assert.deepEqual(seen.locks, [true, false], 'the editor is unlocked again');
});

test('an outside change met on the way out blocks it too, until resolved', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n' });
    const a = await openNote(d, '/v/A.md');
    docs.touch(a, 'mine\n');
    d.files['/v/A.md'] = 'theirs\n';
    const blocked = harness(d, { resolve: false });
    assert.equal(await blocked.nav.open('/v/B.md', '/v/A.md'), null);
    assert.equal(docs.current('/v/A.md').state, 'conflict');
    const resolved = harness(d, { resolve: true });                  // e.g. a copy was saved
    const out = await resolved.nav.open('/v/B.md', '/v/A.md');
    assert.equal(out.path, '/v/B.md');
    assert.equal(out.read.content, 'b\n');
});

test('a save that lands lets the transition through, once', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n' });
    const a = await openNote(d, '/v/A.md');
    docs.touch(a, 'a2\n');
    const { nav, seen } = harness(d);
    const out = await nav.open('/v/B.md', '/v/A.md');
    assert.equal(out.path, '/v/B.md');
    assert.equal(out.type, 'note');
    assert.equal(d.files['/v/A.md'], 'a2\n');
    assert.deepEqual(d.calls.write, ['/v/A.md']);
    assert.equal(seen.opened, 1);
    assert.deepEqual(seen.resolved, []);
});

test('with autosave off the user is asked, and cancelling keeps them where they are', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n' });
    const a = await openNote(d, '/v/A.md');
    docs.touch(a, 'a2\n');
    const { nav, seen } = harness(d, { autosave: 0, leave: null });
    assert.equal(await nav.open('/v/B.md', '/v/A.md'), null);
    assert.deepEqual(seen.asked, ['switching documents']);
    assert.deepEqual(d.calls.write, []);
    assert.ok(docs.current('/v/A.md').dirty);
});

test('"throw it away" drops the draft on purpose, writes nothing, and goes on', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n' });
    const a = await openNote(d, '/v/A.md');
    docs.touch(a, 'a2\n');
    const { nav, seen } = harness(d, { autosave: 0, leave: { kind: 'discard' } });
    const out = await nav.open('/v/B.md', '/v/A.md');
    assert.equal(out.path, '/v/B.md');
    assert.deepEqual(d.calls.write, []);
    assert.deepEqual(seen.discarded, ['/v/A.md']);
    assert.equal(docs.current('/v/A.md').content, 'a\n');
});

test('a read that fails leaves the old document open', async () => {
    const d = disk({ '/v/A.md': 'a\n' });
    await openNote(d, '/v/A.md');
    const { nav, seen } = harness(d);
    assert.equal(await nav.open('/v/Gone.md', '/v/A.md'), null);
    assert.deepEqual(seen.readFailed, [['there is no file at /v/Gone.md', false]]);
    assert.equal(seen.opened, 0);
    assert.deepEqual(seen.locks, [true, false]);
});

test('the destination\'s own unsaved bytes are settled before it is opened', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n' });
    const b = await openNote(d, '/v/B.md');
    docs.touch(b, 'b, ticked elsewhere\n');
    await openNote(d, '/v/A.md');
    const { nav } = harness(d);
    const out = await nav.open('/v/B.md', '/v/A.md');
    assert.equal(out.path, '/v/B.md');
    assert.equal(d.files['/v/B.md'], 'b, ticked elsewhere\n', 'saved, not replaced by the read');
});

test('only the latest navigation lands', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n', '/v/C.md': 'c\n' });
    await openNote(d, '/v/A.md');
    let release;
    const slow = new Promise((r) => { release = r; });
    const read = d.read.bind(d);
    d.read = async (path) => { if (path === '/v/B.md') await slow; return read(path); };
    const { nav, seen } = harness(d);
    const first = nav.open('/v/B.md', '/v/A.md');
    const second = await nav.open('/v/C.md', '/v/A.md');
    release();
    assert.equal(second.path, '/v/C.md');
    assert.equal(await first, null, 'the older answer is dropped');
    assert.equal(seen.opened, 1);
});

test('a vault switch cancels a navigation in flight', async () => {
    const d = disk({ '/v/A.md': 'a\n', '/v/B.md': 'b\n' });
    let release;
    const slow = new Promise((r) => { release = r; });
    const read = d.read.bind(d);
    d.read = async (path) => { await slow; return read(path); };
    const { nav, seen } = harness(d);
    const pending = nav.open('/v/B.md', null);
    nav.cancel();
    release();
    assert.equal(await pending, null);
    assert.equal(seen.opened, 0);
});
