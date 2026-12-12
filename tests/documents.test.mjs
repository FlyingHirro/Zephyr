// The save engine is DOM-free, so it can be driven directly: a fake transport stands
// in for the backend, and a fake scheduler stands in for setTimeout. Every check here
// is a promise the page makes about who owns the bytes, the version and the timer.
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/core/documents.js', import.meta.url)), 'utf8');
globalThis.window = {};
new Function(src)();
const docs = globalThis.window.documents;

const rev = (text) => docs.revisionOf(text);

// A disk that answers exactly like lib.rs: guarded writes, exclusive creates,
// journaled drafts, and a version string derived from the bytes.
// Each disk starts from a clean engine: sessions are module state, and a leftover
// dirty document from another test would answer this one's questions about dirty().
function fakeDisk(files, kept = new Map()) {
    docs.closeAll();
    const calls = { read: [], write: [], create: [] };
    const body = (req) => typeof req.content === 'string' ? req.content : JSON.stringify(req.doc);
    return {
        calls, kept, files,
        async read(req) {
            calls.read.push(req.path);
            if (!(req.path in files)) throw new Error(`there is no file at ${req.path}`);
            return { content: files[req.path], revision: rev(files[req.path]), eol: 'lf', final_newline: true };
        },
        async write(req) {
            calls.write.push(req);
            if (!(req.path in files)) {
                return { status: 'missing', message: `there is no file at ${req.path}` };
            }
            const diskRev = rev(files[req.path]);
            if (req.expectedRevision !== null && req.expectedRevision !== diskRev) {
                kept.set(req.path, body(req));
                return {
                    status: 'conflict', revision: null, disk_revision: diskRev, disk_content: files[req.path],
                    message: 'the file changed since Zephyr read it'
                };
            }
            files[req.path] = body(req);
            kept.delete(req.path);
            return { status: 'saved', revision: rev(files[req.path]) };
        },
        async create(req) {
            calls.create.push(req);
            if (req.path in files) return { status: 'conflict', message: 'that file already exists' };
            files[req.path] = body(req);
            return { status: 'created', revision: rev(files[req.path]) };
        },
        async journalRead(req) {
            const content = kept.get(req.path);
            return content === undefined ? null : { path: req.path, content, message: 'kept', saved_ms: 1 };
        },
        async journalDiscard(req) { kept.delete(req.path); }
    };
}

function fakeClock(start = 1000) {
    let t = start;
    return { now: () => t, advance: (ms) => { t += ms; } };
}

function fakeScheduler() {
    const pending = [];
    return {
        pending,
        set: (fn, ms) => { const item = { fn, ms }; pending.push(item); return item; },
        clear: (item) => { const at = pending.indexOf(item); if (at >= 0) pending.splice(at, 1); },
        fire() { for (const item of pending.splice(0, pending.length)) item.fn(); }
    };
}

function withHooks(hooks) { docs.configure(hooks); }

function opened(path, content, disk) {
    const read = { content, revision: rev(content) };
    return docs.open(path, content, { type: 'note', revision: read.revision, eol: 'lf', final_newline: true });
}

test('a save carries the destination and the bytes together', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    assert.equal(session.dirty, false);
    docs.touch(session, 'two\n');
    const result = await docs.save(session, disk);
    assert.equal(result.status, 'saved');
    assert.equal(disk.calls.write.length, 1);
    assert.equal(disk.calls.write[0].path, 'Alpha.md');
    assert.equal(disk.calls.write[0].type, 'note');
    assert.equal(disk.calls.write[0].content, 'two\n');
    assert.equal(disk.calls.write[0].expectedRevision, rev('one\n'));
    assert.equal(disk.files['Alpha.md'], 'two\n');
    assert.equal(session.dirty, false);
    assert.equal(session.state, 'clean');
    assert.equal(session.diskRevision, rev('two\n'));
});

test('the same bytes are never saved twice', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'two\n');
    assert.equal((await docs.save(session, disk)).status, 'saved');
    const again = await docs.save(session, disk);
    assert.equal(again.status, 'clean');
    assert.equal(disk.calls.write.length, 1);
});

test('Ctrl+S cannot queue a second write of the same document', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = { ...disk, write: async (req) => { await gate; return disk.write(req); } };
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'two\n');
    const first = docs.save(session, slow);
    assert.equal(session.writing, true, 'the write is in flight');
    const second = await docs.save(session, slow);
    assert.equal(second.status, 'busy');
    release();
    assert.equal((await first).status, 'saved');
    assert.equal(disk.calls.write.length, 1, 'one write reached the disk');
});

test('bytes typed while a write is in flight stay unsaved', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = { ...disk, write: async (req) => { await gate; return disk.write(req); } };
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'two\n');
    const first = docs.save(session, slow);
    // The editor is locked while writing, but a paste or a task tick can still land
    // after the response: those bytes are newer than what the disk got.
    docs.touch(session, 'three\n');
    release();
    const result = await first;
    assert.equal(result.status, 'saved');
    assert.equal(result.again, true, 'the engine reports there is still something to save');
    assert.equal(session.dirty, true);
    assert.equal(session.content, 'three\n');
    assert.equal(disk.files['Alpha.md'], 'two\n');
    assert.equal((await docs.save(session, disk)).status, 'saved');
    assert.equal(disk.files['Alpha.md'], 'three\n');
    assert.equal(session.dirty, false);
});

test('a conflict is a result, not an overwrite', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    disk.files['Alpha.md'] = 'written outside\n';
    docs.touch(session, 'my draft\n');
    const result = await docs.save(session, disk);
    assert.equal(result.status, 'conflict');
    assert.equal(disk.files['Alpha.md'], 'written outside\n', 'the outside version stays put');
    assert.equal(session.dirty, true, 'the draft is still here');
    assert.equal(session.state, 'conflict');
    assert.equal(session.diskContent, 'written outside\n');
    assert.equal((await docs.save(session, disk)).status, 'blocked', 'nothing retries until the user decides');
    assert.equal(disk.calls.write.length, 1, 'a blocked save sends nothing to the disk');
});

test('overwriting is deliberate and clears the journal', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    disk.files['Alpha.md'] = 'written outside\n';
    docs.touch(session, 'mine\n');
    await docs.save(session, disk);            // conflicts, journaling the draft
    assert.notEqual(await docs.journal(session, disk), null);
    const forced = await docs.overwrite(session, disk);
    assert.equal(forced.status, 'saved');
    assert.equal(disk.files['Alpha.md'], 'mine\n');
    assert.equal(await docs.journal(session, disk), null);
    assert.equal(session.dirty, false);
});

test('compare shows the draft, the disk and what was last saved', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'mine\n');
    disk.files['Alpha.md'] = 'theirs\n';
    await docs.save(session, disk);
    const cmp = docs.compare(session);
    assert.equal(cmp.mine, 'mine\n');
    assert.equal(cmp.theirs, 'theirs\n');
    assert.equal(cmp.saved, 'one\n');
    assert.equal(cmp.diskRevision, rev('theirs\n'));
    assert.equal(cmp.editRevision, rev('mine\n'));
});

test('a copy goes beside the original, never over it', async () => {
    const disk = fakeDisk({ 'notes/Alpha.md': 'one\n' });
    const session = opened('notes/Alpha.md', 'one\n', disk);
    disk.files['notes/Alpha.md'] = 'theirs\n';
    docs.touch(session, 'mine\n');
    await docs.save(session, disk);
    const copy = await docs.keepCopy(session, disk);
    assert.equal(copy.status, 'copied');
    assert.equal(copy.path, 'notes/Alpha-conflict.md');
    assert.equal(disk.files['notes/Alpha-conflict.md'], 'mine\n');
    assert.equal(disk.files['notes/Alpha.md'], 'theirs\n', 'the outside version is untouched');
    assert.equal(disk.calls.create[0].path, 'notes/Alpha-conflict.md');
    assert.equal(docs.conflictPath('Board.canvas'), 'Board-conflict.canvas');
});

test('a deleted file keeps its draft and can be written back', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    delete disk.files['Alpha.md'];
    docs.markMissing(session, 'there is no file at Alpha.md anymore');
    assert.equal(session.state, 'missing');
    assert.equal(session.content, 'one\n', 'nothing was lost');
    assert.equal((await docs.save(session, disk)).status, 'blocked');
    const back = await docs.recreate(session, disk);
    assert.equal(back.status, 'created');
    assert.equal(disk.files['Alpha.md'], 'one\n');
    assert.equal(session.dirty, false);
    assert.equal(session.state, 'clean');
    assert.equal(session.diskRevision, rev('one\n'));
    // Re-creating over a file that appeared in the meantime is refused.
    docs.touch(session, 'again\n');
    disk.files['Alpha.md'] = 'someone else wrote this\n';
    assert.equal((await docs.recreate(session, disk)).status, 'missing');
    assert.equal(disk.files['Alpha.md'], 'someone else wrote this\n');
});

test('a failed read leaves the document where it was', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'draft\n');
    const ghost = docs.current('Ghost.md');
    assert.equal(ghost, null);
    await assert.rejects(() => docs.reload(session, { ...disk, read: async () => { throw new Error('disk is busy'); } }));
    assert.equal(session.content, 'draft\n');
    assert.equal(session.dirty, true);
});

test('reloading rebuilds the session instead of patching it', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    disk.files['Alpha.md'] = 'theirs\n';
    docs.touch(session, 'mine\n');
    await docs.save(session, disk);
    const next = await docs.reload(session, disk);
    assert.notEqual(next.id, session.id);
    assert.equal(next.content, 'theirs\n');
    assert.equal(next.dirty, false);
    assert.equal(next.diskRevision, rev('theirs\n'));
    assert.equal(docs.current('Alpha.md'), next);
    assert.equal(await docs.journal(next, disk), null);
});

test('reopening a path is a new document, not the old one', () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const first = opened('Alpha.md', 'one\n', disk);
    docs.close('Alpha.md');
    const second = opened('Alpha.md', 'other\n', disk);
    assert.notEqual(second.id, first.id);
    assert.ok(second.generation > first.generation, 'the id counts opens, so it never names two documents');
    assert.equal(second.content, 'other\n');
    assert.equal(second.dirty, false, 'a fresh open starts with nothing pending');
    assert.equal(docs.current('Alpha.md'), second);
});

test('one pending timer per document, owned by the document', () => {
    const sched = fakeScheduler();
    const clock = fakeClock();
    withHooks({ clock: clock.now, scheduler: sched });
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    let fired = 0;
    docs.armFlush(session, () => { fired += 1; }, 700);
    docs.armFlush(session, () => { fired += 1; }, 700);
    assert.equal(sched.pending.length, 1, 'a new edit replaces the pending write, it does not queue one');
    assert.equal(sched.pending[0].ms, 700);
    sched.fire();
    assert.equal(fired, 1);
    docs.clearFlush(session);
    assert.equal(sched.pending.length, 0);
    withHooks({ clock: () => Date.now(), scheduler: { set: () => null, clear: () => {} } });
});

test('a vault switch drops every session, timer and believed version', () => {
    const sched = fakeScheduler();
    withHooks({ clock: fakeClock().now, scheduler: sched });
    const disk = fakeDisk({ 'Alpha.md': 'one\n', 'Beta.md': 'two\n' });
    const alpha = opened('Alpha.md', 'one\n', disk);
    const beta = opened('Beta.md', 'two\n', disk);
    docs.touch(alpha, 'draft\n');
    docs.armFlush(alpha, () => {}, 700);
    docs.armFlush(beta, () => {}, 700);
    docs.closeAll();
    assert.equal(docs.list().length, 0);
    assert.equal(docs.dirty().length, 0);
    assert.equal(docs.current('Alpha.md'), null);
    assert.equal(sched.pending.length, 0, 'no timer from the old vault survives');
    withHooks({ clock: () => Date.now(), scheduler: { set: () => null, clear: () => {} } });
});

test('flush moves every document in order and stops at a conflict', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n', 'Beta.md': 'two\n' });
    const alpha = opened('Alpha.md', 'one\n', disk);
    const beta = opened('Beta.md', 'two\n', disk);
    docs.touch(alpha, 'a\n');
    docs.touch(beta, 'b\n');
    disk.files['Beta.md'] = 'written outside\n';
    const first = await docs.flush(disk);
    assert.equal(first.ok, false);
    assert.deepEqual(first.unresolved, ['Beta.md']);
    assert.equal(disk.files['Alpha.md'], 'a\n');
    assert.equal(disk.files['Beta.md'], 'written outside\n');
    // Resolving the conflict lets the same flush finish.
    const forced = await docs.overwrite(beta, disk);
    assert.equal(forced.status, 'saved');
    const second = await docs.flush(disk);
    assert.equal(second.ok, true);
    assert.deepEqual(second.unresolved, []);
    assert.equal(disk.files['Beta.md'], 'b\n');
});

test('a flush with nothing pending answers immediately', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    opened('Alpha.md', 'one\n', disk);
    assert.equal((await docs.flush(disk)).ok, true);
    assert.equal(disk.calls.write.length, 0);
});

test('a canvas carries a document, not a string', async () => {
    const board = { nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 200, height: 60, text: 'hi' }], edges: [] };
    const disk = fakeDisk({ 'Board.canvas': JSON.stringify(board) });
    const session = docs.open('Board.canvas', board, { type: 'canvas', revision: rev(JSON.stringify(board)) });
    assert.equal(session.type, 'canvas');
    docs.touch(session, { ...board, nodes: [{ ...board.nodes[0], x: 40 }] });
    const result = await docs.save(session, disk);
    assert.equal(result.status, 'saved');
    assert.equal(disk.calls.write[0].type, 'canvas');
    assert.equal(disk.calls.write[0].doc.nodes[0].x, 40);
    assert.equal(disk.calls.write[0].content, undefined, 'a canvas is never sent as text');
    assert.equal(disk.files['Board.canvas'], JSON.stringify({ ...board, nodes: [{ ...board.nodes[0], x: 40 }] }));
});

test('a read-only document refuses a save', async () => {
    const disk = fakeDisk({ 'Odd.canvas': '{"nodes":[],"edges":[]}' });
    const session = docs.open('Odd.canvas', { nodes: [], edges: [] },
        { type: 'canvas', revision: rev('{"nodes":[],"edges":[]}'), read_only: true,
          problems: ['node "a" is type "sticky"'] });
    docs.touch(session, { nodes: [{ id: 'a' }], edges: [] });
    const result = await docs.save(session, disk);
    assert.equal(result.status, 'blocked');
    assert.equal(disk.calls.write.length, 0);
    assert.equal(session.readOnly, true);
    assert.equal(session.problems.length, 1);
});

test('dirty() lists the documents that still need a decision', () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n', 'Beta.md': 'two\n', 'Gamma.md': 'three\n' });
    const alpha = opened('Alpha.md', 'one\n', disk);
    const beta = opened('Beta.md', 'two\n', disk);
    const gamma = opened('Gamma.md', 'three\n', disk);
    docs.touch(alpha, 'draft\n');
    docs.markMissing(beta, 'gone');
    assert.deepEqual(docs.dirty().map((s) => s.path).sort(), ['Alpha.md', 'Beta.md']);
    assert.equal(gamma.dirty, false);
});

test('typeOf separates boards from notes', () => {
    assert.equal(docs.typeOf('Board.canvas'), 'canvas');
    assert.equal(docs.typeOf('notes/Alpha.md'), 'note');
    assert.equal(docs.typeOf('alpha.canvas.md'), 'note');
});
