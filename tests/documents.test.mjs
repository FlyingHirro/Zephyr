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
const docs = await import(new URL('../src/core/documents.js', import.meta.url));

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
            // The real create_file rejects when the file exists (notes.rs). The
            // fake used to answer with a status instead, which hid the reject
            // path the page has to survive (B93).
            if (req.path in files) throw new Error('File already exists');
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
    // Re-creating over a file that appeared in the meantime is refused — and
    // it is not a dead end (B93): the file is read, the normal conflict opens,
    // and the newer bytes are untouched.
    docs.touch(session, 'again\n');
    disk.files['Alpha.md'] = 'someone else wrote this\n';
    const clash = await docs.recreate(session, disk);
    assert.equal(clash.status, 'conflict');
    assert.equal(session.state, 'conflict');
    assert.equal(session.diskRevision, rev('someone else wrote this\n'));
    assert.equal(disk.files['Alpha.md'], 'someone else wrote this\n', 'the newer file is untouched');
});

test('B93: a save never sends a null revision to a file that exists', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    // The state the old recreate() left behind: blocked, with no known disk
    // version. An ordinary save used to send expectedRevision null, which
    // drops the version check and replaces the newer file silently.
    session.state = 'blocked';
    session.diskRevision = null;
    session.lastError = 'File already exists';
    docs.touch(session, 'my draft\n');
    const attempt = await docs.save(session, disk);
    assert.equal(attempt.status, 'conflict', 'the file is read and the normal conflict opens');
    assert.equal(session.state, 'conflict');
    assert.equal(session.diskRevision, rev('one\n'), 'the dialog shows the version actually on disk');
    assert.equal(disk.files['Alpha.md'], 'one\n', 'the file on disk is untouched');
    assert.equal(disk.calls.write.length, 0, 'no write went out with a null revision');
});

// B97: while a conflict is open the dialog promises the draft is kept in the
// journal, but nothing was journaled unless a save had already failed — and
// typing afterwards never reached the journal at all. A crash lost the newer
// sentences, and the watcher's "deleted outside" path journaled nothing.
function journaling(disk, writes) {
    disk.journalWrite = async (req) => {
        writes.push(req);
        disk.kept.set(req.path, req.content);
        return { status: 'ok' };
    };
}

test('B97: a conflict journals the draft, and typing during it journals again', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const writes = [];
    journaling(disk, writes);
    const session = opened('Alpha.md', 'one\n', disk);
    disk.files['Alpha.md'] = 'theirs\n';            // the outside change
    docs.touch(session, 'mine so far\n');
    await docs.markConflict(session, disk, 'something changed outside');
    assert.equal(session.state, 'conflict');
    assert.equal(writes.length, 1, 'the draft is journaled when the conflict opens');
    assert.equal(writes[0].content, 'mine so far\n', 'the journal holds the draft, not the disk');
    // More typing while the dialog is open: the journal must follow.
    docs.touch(session, 'mine so far\nplus five more sentences\n');
    const attempt = await docs.save(session, disk);
    assert.equal(attempt.status, 'blocked', 'a conflict still blocks the save');
    assert.equal(writes.length, 2, 'the later edit was journaled too');
    assert.equal(writes[1].content, 'mine so far\nplus five more sentences\n');
    assert.equal(disk.files['Alpha.md'], 'theirs\n', 'the outside version is untouched');
    // Typing the same bytes again does not journal a third time.
    await docs.save(session, disk);
    assert.equal(writes.length, 2, 'an unchanged draft is not journaled twice');
});

test('B97: the watcher\'s markMissing journals the draft too', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const writes = [];
    journaling(disk, writes);
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'draft that must survive\n');
    delete disk.files['Alpha.md'];
    await docs.markMissing(session, 'gone', disk);
    assert.equal(session.state, 'missing');
    assert.equal(writes.length, 1, 'the draft is journaled the moment the file is found gone');
    assert.equal(writes[0].content, 'draft that must survive\n');
});

test('a failed read leaves the document where it was', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'draft\n');
    const ghost = docs.current('Ghost.md');
    assert.equal(ghost, null);
    // A failed read is a result, not an exception: the caller has nothing to adopt and
    // the draft stays put.
    const outcome = await docs.reload(session, { ...disk, read: async () => { throw new Error('disk is busy'); } });
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.message, 'disk is busy');
    assert.equal(session.content, 'draft\n');
    assert.equal(session.dirty, true);
});

test('reloading rebuilds the session instead of patching it', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    disk.files['Alpha.md'] = 'theirs\n';
    docs.touch(session, 'mine\n');
    await docs.save(session, disk);
    const outcome = await docs.reload(session, disk);
    assert.equal(outcome.status, 'reloaded');
    const next = outcome.session;
    assert.notEqual(next.id, session.id);
    assert.equal(next.content, 'theirs\n');
    assert.equal(next.dirty, false);
    assert.equal(next.diskRevision, rev('theirs\n'));
    assert.equal(docs.current('Alpha.md'), next);
    // A re-read is not a decision. The recovery draft stays until the user picks a
    // side, so reloading cannot quietly throw the draft away.
    assert.notEqual(await docs.journal(next, disk), null, 'reload cleared the recovery draft');
    const chosen = await docs.resolveJournal(next, disk, 'keep-disk');
    assert.equal(chosen.status, 'disk');
    assert.equal(await docs.journal(docs.current('Alpha.md'), disk), null,
        'the deliberate choice is what clears the journal');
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

// --- the review round: line endings, keystroke cost, an in-flight flush, and what an
// overwrite is actually allowed to replace ---

test('a note that came off disk with CRLF goes back with CRLF', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\r\ntwo\r\n' });
    const session = docs.open('Alpha.md', 'one\r\ntwo\r\n',
        { type: 'note', revision: rev('one\r\ntwo\r\n'), eol: 'crlf', final_newline: true });
    assert.equal(session.content, 'one\ntwo\n', 'the buffer holds what a textarea gives us');
    assert.equal(session.dirty, false, 'normalising line endings is not an edit');
    docs.touch(session, 'one\nthree\n');
    const result = await docs.save(session, disk);
    assert.equal(result.status, 'saved');
    assert.equal(disk.calls.write[0].content, 'one\r\nthree\r\n', 'the save flattened the file');
    assert.equal(disk.files['Alpha.md'], 'one\r\nthree\r\n');
    assert.equal(session.diskRevision, rev('one\r\nthree\r\n'));
    assert.equal(session.dirty, false);
});

test('a keystroke moves the edit counter, not a content hash', () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'two\n');
    docs.touch(session, 'three\n');
    assert.equal(session.editRevision, null, 'touch() must not hash the whole document');
    assert.equal(session.edits, 2);
    assert.equal(session.dirty, true);
});

test('flush waits for a write already in flight instead of retrying it', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'two\n');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = { ...disk, write: async (req) => { await gate; return disk.write(req); } };
    const inflight = docs.save(session, slow);
    setTimeout(release, 5);
    const flushed = await docs.flush(slow, { timeoutMs: 120 });
    assert.equal(flushed.ok, true, `the flush gave up: ${JSON.stringify(flushed)}`);
    assert.equal((await inflight).status, 'saved');
    assert.equal(disk.calls.write.length, 1, 'a busy document must not be written twice');
    assert.equal(disk.files['Alpha.md'], 'two\n');
});

test('a forced write after a failed save still carries the last known disk version', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'A\n' });
    const session = opened('Alpha.md', 'A\n', disk);
    docs.touch(session, 'mine\n');
    const write = disk.write;
    disk.write = async () => { throw new Error('the file is locked'); };
    const failed = await docs.save(session, disk);
    disk.write = write;
    assert.equal(failed.status, 'blocked');
    assert.equal(session.conflictRevision, null, 'a failed write is not a conflict');
    disk.files['Alpha.md'] = 'sync client\n';  // someone else writes in the meantime
    const forced = await docs.overwrite(session, disk);
    assert.equal(disk.calls.write[0].expectedRevision, rev('A\n'), 'the retry dropped the version check');
    assert.equal(forced.status, 'conflict');
    assert.equal(disk.files['Alpha.md'], 'sync client\n', 'the outside version must survive');
});

test('an overwrite authorizes the version the user was shown, not whatever is there now', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'A\n' });
    const session = opened('Alpha.md', 'A\n', disk);
    docs.touch(session, 'mine\n');
    disk.files['Alpha.md'] = 'B\n';            // outside edit, before the save
    const first = await docs.save(session, disk);
    assert.equal(first.status, 'conflict');
    assert.equal(session.conflictRevision, rev('B\n'), 'the dialog is about version B');
    disk.files['Alpha.md'] = 'C\n';            // another outside edit while the dialog is open
    const second = await docs.overwrite(session, disk);
    assert.equal(second.status, 'conflict', 'the overwrite replaced a version nobody was shown');
    assert.equal(disk.files['Alpha.md'], 'C\n', 'the outside version must survive');
    assert.equal(disk.calls.write[1].expectedRevision, rev('B\n'));
    const third = await docs.overwrite(session, disk);
    assert.equal(third.status, 'saved');
    assert.equal(disk.files['Alpha.md'], 'mine\n');
    assert.equal(session.conflictRevision, null);
});

test('a plain re-read keeps the recovery draft; only a deliberate choice drops it', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'A\n' });
    const session = opened('Alpha.md', 'A\n', disk);
    docs.touch(session, 'mine\n');
    disk.files['Alpha.md'] = 'B\n';
    await docs.save(session, disk);
    assert.ok(disk.kept.has('Alpha.md'), 'the conflict should have journaled the draft');
    const reloaded = (await docs.reload(session, disk)).session;
    assert.equal(reloaded.content, 'B\n');
    assert.ok(disk.kept.has('Alpha.md'), 'a re-read must not throw the recovery copy away');
    const chosen = await docs.resolveJournal(docs.current('Alpha.md'), disk, 'keep-disk');
    assert.equal(chosen.status, 'disk');
    assert.ok(!disk.kept.has('Alpha.md'), 'the deliberate choice is what clears the journal');
});

test('a draft can be journaled on purpose before the file moves', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'A\n' });
    const session = opened('Alpha.md', 'A\n', disk);
    docs.touch(session, 'draft\n');
    disk.journalWrite = async (req) => { disk.kept.set(req.path, req.content); return { status: 'ok' }; };
    const result = await docs.journalDraft(session, disk, 'kept before the trash move');
    assert.equal(result.status, 'journaled');
    assert.equal(disk.kept.get('Alpha.md'), 'draft\n');
    const refusing = { ...disk, journalWrite: async () => ({ status: 'blocked', message: 'no room' }) };
    assert.equal((await docs.journalDraft(session, refusing, 'try again')).status, 'blocked');
});

test('a canvas copy goes through the validating creator', async () => {
    const disk = fakeDisk({ 'Board.canvas': JSON.stringify({ nodes: [], edges: [] }) });
    const session = docs.open('Board.canvas', { nodes: [], edges: [] },
        { type: 'canvas', revision: rev(JSON.stringify({ nodes: [], edges: [] })) });
    docs.touch(session, { nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 10, height: 10, text: 'x' }],
        edges: [{ id: 'e1', fromId: 'n1', toId: 'ghost' }] });
    let created = null;
    disk.createCanvas = async (req) => { created = req; return { status: 'created', revision: rev('x') }; };
    const copy = await docs.keepCopy(session, disk);
    assert.equal(copy.status, 'copied');
    assert.equal(copy.path, 'Board-conflict.canvas');
    assert.ok(created, 'a canvas copy must not go through the plain file creator');
    assert.equal(created.path, 'Board-conflict.canvas');
    assert.equal(created.doc.edges[0].toId, 'ghost', 'the backend decides whether the board is valid');
    assert.equal(disk.calls.create.length, 0, 'the unvalidating creator was used');
});

test('an outside reload that arrives late does not overwrite newer keystrokes', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'outside\n' });
    const session = opened('Alpha.md', 'local\n', disk);
    let release;
    const slow = { ...disk, read: (req) => new Promise((resolve) => { release = () => resolve(disk.read(req)); }) };
    const pending = docs.reload(session, slow);
    // The disk version is on its way; a keystroke lands while it is still loading.
    docs.touch(session, 'local plus typed\n');
    release();
    const outcome = await pending;
    assert.equal(outcome.status, 'conflict', 'the bytes that arrived are not the document anymore');
    assert.equal(session.content, 'local plus typed\n', 'the newer draft survives the reload');
    assert.equal(session.dirty, true);
    assert.equal(session.state, 'conflict');
    assert.equal(session.diskContent, 'outside\n');
    assert.equal(session.conflictRevision, rev('outside\n'));
});

test('conflict entered through the badge carries the version it will replace', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'outside\n' });
    const session = opened('Alpha.md', 'local\n', disk);
    docs.touch(session, 'draft\n');
    await docs.markConflict(session, disk, 'something changed outside Zephyr');
    assert.equal(session.state, 'conflict');
    assert.equal(session.conflictRevision, rev('outside\n'));
    assert.equal(session.diskContent, 'outside\n');
    // Another outside change lands while the dialog is open: the overwrite the user
    // agreed to must not replace it unseen.
    disk.files['Alpha.md'] = 'outside twice\n';
    const result = await docs.overwrite(session, disk);
    assert.equal(result.status, 'conflict');
    assert.equal(disk.files['Alpha.md'], 'outside twice\n');
    assert.equal(disk.calls.write[0].expectedRevision, rev('outside\n'),
        'an overwrite never sends a null revision');
});

test('a write that lands while newer keystrokes exist re-arms autosave', async () => {
    const sched = fakeScheduler();
    withHooks({ clock: fakeClock().now, scheduler: sched });
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    let runs = 0;
    const autosave = async () => { runs += 1; await docs.save(session, disk); };
    docs.touch(session, 'two\n');
    docs.armAutosave(session, autosave, 700);
    let releaseWrite;
    const slow = { ...disk, write: (req) => new Promise((resolve) => { releaseWrite = () => resolve(disk.write(req)); }) };
    const inFlight = docs.save(session, slow);
    docs.touch(session, 'two three\n');
    releaseWrite();
    await inFlight;
    assert.equal(runs, 0);
    assert.equal(sched.pending.length, 1, 'the newer bytes need a timer, or autosave stops');
    assert.equal(sched.pending[0].ms, 700);
    sched.fire();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runs, 1);
    assert.equal(disk.files['Alpha.md'], 'two three\n');
    assert.equal(session.dirty, false);
    withHooks({ clock: () => Date.now(), scheduler: { set: () => null, clear: () => {} } });
});

test('throwing a draft away keeps the document open and savable', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'draft\n');
    docs.discard(session);
    assert.equal(session.dirty, false);
    assert.equal(session.state, 'clean');
    assert.equal(session.content, 'one\n', 'the discarded draft really goes away');
    assert.equal(docs.current('Alpha.md'), session, 'discarding is not closing');
    docs.touch(session, 'typed after discarding\n');
    const result = await docs.save(session, disk);
    assert.equal(result.status, 'saved');
    assert.equal(disk.files['Alpha.md'], 'typed after discarding\n');
});

test('a flush reports a rejected write instead of throwing', async () => {
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = opened('Alpha.md', 'one\n', disk);
    docs.touch(session, 'draft\n');
    session.writing = true;
    session.writePromise = Promise.reject(new Error('the disk is full'));
    const result = await docs.flush(disk);
    assert.equal(result.ok, false);
    assert.deepEqual(result.unresolved, ['Alpha.md']);
    assert.equal(session.state, 'blocked');
    assert.equal(session.writing, false, 'a failed write is not left marked as in flight');
});

// tests/fixtures/text-rules.json: the page computes the same revision for the
// same bytes as lib.rs, so "unchanged" means the same thing on
// both sides of the IPC.
const textRules = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/text-rules.json', import.meta.url)), 'utf8'));
for (const c of textRules.revision) {
    test(`the page's revision of ${JSON.stringify(c.text).slice(0, 30)} matches lib.rs`, () => {
        assert.equal(rev(c.text), c.revision);
    });
}

// ---------- B100: "Throw them away" must not disarm the disk check ----------
// The bug: a conflict kept the outside revision as "the one Zephyr read", so
// after a discard the next save matched it and replaced the outside version
// silently. The fix: a discard with a transport re-reads the disk and adopts
// it; one that cannot read it keeps no believed revision at all.

test('B100 discarding after a conflict adopts the disk version', async () => {
    docs.closeAll();
    const files = { '/v/A.md': 'first\n' };
    const disk = fakeDisk(files);
    const session = docs.open('/v/A.md', 'first\n', { revision: rev('first\n') });
    files['/v/A.md'] = 'outside edit\n';                 // changed outside Zephyr
    docs.touch(session, 'my draft\n');
    const clash = await docs.save(session, disk);
    assert.equal(clash.status, 'conflict');
    await docs.discard(session, disk);
    assert.equal(session.content, 'outside edit\n', 'the buffer is what the disk holds');
    assert.equal(session.diskRevision, rev('outside edit\n'), 'the believed revision is the disk one');
    assert.equal(session.conflictRevision, null);
    assert.equal(session.dirty, false);
    assert.equal(session.state, 'clean');
    assert.equal(docs.current('/v/A.md'), session, 'discarding is not closing');
    const again = await docs.save(session, disk);
    assert.equal(again.status, 'clean', 'there is nothing left to write');
    assert.equal(files['/v/A.md'], 'outside edit\n', 'the outside version survived');
    assert.equal(disk.calls.write.length, 1, 'only the conflicted attempt wrote');
});

test('B100 a discard that cannot read the disk keeps no believed revision', async () => {
    docs.closeAll();
    const files = { '/v/A.md': 'first\n' };
    const disk = fakeDisk(files);
    const session = docs.open('/v/A.md', 'first\n', {});
    files['/v/A.md'] = 'outside edit\n';
    docs.touch(session, 'my draft\n');
    await docs.save(session, disk);                       // conflict
    let reads = 0;
    const blind = {
        ...disk,
        read: async (req) => { reads += 1; if (reads === 1) throw new Error('the disk is busy'); return disk.read(req); }
    };
    await docs.discard(session, blind);
    assert.equal(session.diskRevision, null, 'a revision Zephyr could not verify is not one it may keep');
    docs.touch(session, 'typed again\n');
    const result = await docs.save(session, blind);
    assert.equal(result.status, 'conflict', 'the next save resolves the disk first instead of replacing it');
    assert.equal(files['/v/A.md'], 'outside edit\n');
});

test('B100 a discard without a transport still drops the draft synchronously', () => {
    docs.closeAll();
    const disk = fakeDisk({ 'Alpha.md': 'one\n' });
    const session = docs.open('Alpha.md', 'one\n', {});
    docs.touch(session, 'draft\n');
    docs.discard(session);
    assert.equal(session.dirty, false);
    assert.equal(session.content, 'one\n');
});
