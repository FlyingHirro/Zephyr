// One save engine for every document Zephyr edits — notes and canvases alike.
//
// It owns what the disk is believed to hold, so the page never has to remember a
// revision, never sends the same bytes twice, and never edits the document it is
// leaving while a transition is in flight. DOM-free on purpose: the same engine
// runs in the webview, in the Node tests and in the dev harness.
//
// The contract with the backend (src-tauri/src/lib.rs, whose commands the dev
// server also runs for the browser tests):
//   read  -> { content, revision, eol, final_newline }        note
//           { doc, revision, read_only, problems }           canvas
//   write -> { status: "saved" | "created" | "conflict" | "missing", revision,
//              disk_revision, disk_content, message }
// A conflict is a result, not an error: the draft stays exactly where it is and the
// user decides, so nothing outside Zephyr ever overwrites a note silently.
// configure() returns the module itself, so calls can be chained as before.
import * as api from './documents.js';

const MASK = 0xFFFFFFFFFFFFFFFFn;
const FWD_SEED = 0xcbf29ce4842223f5n;
const FWD_MUL = 0x100000001b3n;
const BACK_SEED = 0x9e3779b97f4a7c15n;
const BACK_MUL = 0x85ebca6b99ea9b77n;

function bytesOf(text) {
  const s = String(text);
  if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(s));
  const out = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

// The same double FNV the backend runs, so a revision computed in the page is the
// same string the backend would hand back for the same bytes.
function revisionOf(text) {
  const bytes = bytesOf(text);
  let forward = FWD_SEED;
  for (const b of bytes) forward = ((forward ^ BigInt(b)) * FWD_MUL) & MASK;
  let back = BACK_SEED;
  for (let i = bytes.length - 1; i >= 0; i--) back = ((back ^ BigInt(bytes[i])) * BACK_MUL) & MASK;
  return 'v' + bytes.length + '-' + forward.toString(16).padStart(16, '0') + '-' + back.toString(16).padStart(16, '0');
}

function typeOf(path) {
  return /\.canvas$/i.test(String(path)) ? 'canvas' : 'note';
}

// What a save of this session would put on disk, as text. A canvas is a document
// object; its revision is the revision of the JSON Zephyr would write. A note is
// held in the buffer with LF line endings (that is what a textarea gives us), so a
// file that came off disk with CRLF is converted back on the way out - typing in a
// CRLF note must not silently flatten the whole file.
function textOf(session) {
  if (session.type === 'canvas') return JSON.stringify(session.content);
  const text = String(session.content);
  return session.eol === 'crlf' ? text.replace(/\n/g, '\r\n') : text;
}

function field(outcome, name) {
  if (outcome == null) return null;
  if (outcome[name] !== undefined && outcome[name] !== null) return outcome[name];
  const camel = name.replace(/_([a-z])/g, (m, c) => c.toUpperCase());
  if (outcome[camel] !== undefined && outcome[camel] !== null) return outcome[camel];
  return null;
}

const sessions = new Map();
// Opens are counted per path and survive a close, so an id never names two
// documents: the note opened after a close is a different session, with a
// different id, even though it is the same file.
const generations = new Map();
let clock = () => Date.now();
let scheduler = {
  set: (fn, ms) => (typeof setTimeout === 'function' ? setTimeout(fn, ms) : null),
  clear: (handle) => { if (typeof clearTimeout === 'function') clearTimeout(handle); },
};

function configure(hooks) {
  if (hooks && typeof hooks.clock === 'function') clock = hooks.clock;
  if (hooks && hooks.scheduler) scheduler = hooks.scheduler;
  return api;
}

/// A session per open. An old document is never reused as the new one: closing it
/// drops the session, and reopening hands back a fresh id for the same path.
function open(path, rawContent, meta) {
  const key = String(path || '');
  if (!key) throw new Error('documents: open needs a path');
  const info = meta || {};
  const revision = info.revision != null ? String(info.revision) : null;
  const type = info.type || typeOf(key);
  const eol = info.eol || 'lf';
  // The buffer always holds LF text; the line endings the file actually uses are
  // remembered here and restored when the document is written.
  const content = type === 'note' && eol === 'crlf'
    ? String(rawContent).replace(/\r\n/g, '\n')
    : rawContent;
  const generation = generations.get(key) || 0;
  generations.set(key, generation + 1);
  const session = {
    id: key + '#' + generation,
    path: key,
    type,
    generation,
    content,
    // The last version Zephyr knows was written. Edits never move this, so a
    // comparison always has the saved text to sit against.
    snapshot: content,
    editRevision: null,
    // An edit counter, not a content comparison: the saved counter only moves to
    // the counter that was actually sent, so bytes typed during a write stay dirty.
    edits: 0,
    savedEdits: 0,
    // True while a write for this document is in flight: Ctrl+S and a timer can
    // never queue a second write of the same file.
    writing: false,
    savedRevision: revision,
    diskRevision: revision,
    diskContent: null,
    eol,
    finalNewline: info.final_newline !== undefined ? !!info.final_newline : true,
    dirty: false,
    // clean | pending | conflict | missing | blocked
    state: 'clean',
    savedAt: null,
    lastError: null,
    problems: info.problems || [],
    readOnly: !!info.read_only,
    flush: null,
    writes: 0,
    // The disk version the user was shown when the conflict appeared. An
    // overwrite authorizes replacing exactly that version, so a second outside
    // edit since the dialog is a new conflict, not a silent win.
    conflictRevision: null,
    // The write currently in flight, so a flush can wait for it instead of
    // hammering save() and starving the event loop.
    writePromise: null,
    // The autosave the caller armed. Kept on the session so a write that lands
    // while newer keystrokes exist can re-arm it instead of leaving autosave dead.
    autosaveMs: info.autosaveMs || 0,
    autosaveFn: info.autosaveFn || null,
  };
  sessions.set(key, session);
  return session;
}

function current(path) {
  return sessions.get(String(path || '')) || null;
}

function close(path) {
  const session = current(path);
  if (!session) return false;
  clearFlush(session);
  sessions.delete(session.path);
  return true;
}

function list() {
  return Array.from(sessions.values());
}

/// Drops every session: a vault switch throws away the old vault's documents,
/// timers and believed disk versions in one go.
function closeAll() {
  for (const session of list()) clearFlush(session);
  sessions.clear();
}

/// Documents that still need the user's attention before anything else moves.
function dirty() {
  return list().filter((s) => s.dirty || s.state === 'conflict' || s.state === 'missing' || s.state === 'blocked');
}

function touch(session, content) {
  if (!session) return null;
  if (content === session.content) return session;
  session.content = content;
  // No content hash here: a keystroke only moves the counter. Hashing the whole
  // document on every input costs ~180 ms on a 1 MiB note; persistence and
  // comparison compute a revision when they actually need one.
  session.edits += 1;
  session.dirty = true;
  if (session.state === 'clean') session.state = 'pending';
  return session;
}

/// A timer the caller owns but the session keeps: a canvas that changed arms a
/// flush, and any new edit replaces it, so there is one pending write per file.
function armFlush(session, fn, ms) {
  if (!session) return null;
  clearFlush(session);
  session.flush = { fn, ms, handle: scheduler.set(fn, ms) };
  return session.flush;
}

function clearFlush(session) {
  if (session && session.flush) {
    scheduler.clear(session.flush.handle);
    session.flush = null;
  }
  return session;
}

/// The autosave timer, owned by the session: an edit arms it, and settle() re-arms
// it when a write landed while newer bytes existed. Without that re-arm, a keystroke
// during a write leaves the document dirty with no timer behind it, and autosave
// quietly stops.
function armAutosave(session, fn, ms) {
  if (!session) return null;
  session.autosaveFn = fn;
  session.autosaveMs = ms || 0;
  if (session.autosaveMs && session.dirty && !session.readOnly && !session.writing) {
    armFlush(session, fn, session.autosaveMs);
  } else {
    clearFlush(session);
  }
  return session;
}

/// "Throw the draft away", decided by the user: the draft is dropped, the session
// stays open and savable. Closing a session is not a way to discard a draft - it
// would leave an editable editor with nothing behind it.
//
// B100: a discard must not keep the outside revision as "the one Zephyr read".
// A conflict overwrites diskRevision with the unverified outside version, so a
// discard that kept it would let the next save match that number and replace the
// outside version silently. With a transport, the file is read again and adopted:
// the buffer and the believed revision both become what the disk holds. Without
// one the reset is synchronous and the revision stays as it was (the backend's
// own check still guards it); when the re-read fails, no revision is kept at all,
// so the next save resolves the disk state first instead of trusting a number.
async function discard(session, transport) {
  if (!session) return null;
  clearFlush(session);
  // "Throw it away" means the draft is gone: the buffer goes back to the version
  // Zephyr last wrote, but the document stays open, so Ctrl+S still has a target and
  // the editor is not a blank box with nothing behind it.
  session.content = session.snapshot;
  session.edits = session.savedEdits;
  session.dirty = false;
  session.state = 'clean';
  session.savedAt = null;
  session.lastError = null;
  session.conflictRevision = null;
  if (!transport || !transport.read) return session;
  let read = null;
  try { read = await transport.read({ path: session.path }); } catch (_) { read = null; }
  if (!read) {
    session.diskRevision = null;
    session.diskContent = null;
    return session;
  }
  // Bytes typed while the disk was being read are newer than anything this
  // response describes: they stay, and the document goes back to conflict
  // resolution instead of being overwritten by the version that arrived.
  const live = current(session.path);
  if (!live || live !== session) return session;
  session.content = session.type === 'canvas' ? read.doc : read.content;
  session.snapshot = session.content;
  session.savedEdits = session.edits;
  session.diskRevision = read.revision != null ? String(read.revision) : null;
  session.eol = read.eol || session.eol;
  if (read.final_newline !== undefined) session.finalNewline = !!read.final_newline;
  return session;
}

// The payload carries the destination and the bytes together, plus the document
// type, so a transport can never be handed the wrong kind of body.
function payload(session, expected) {
  return session.type === 'canvas'
    ? { path: session.path, type: 'canvas', doc: session.content, expectedRevision: expected }
    // The disk form, not the buffer: a note that came off disk with CRLF goes back
    // with CRLF.
    : { path: session.path, type: 'note', content: textOf(session), expectedRevision: expected };
}

function settle(session, outcome, sent, sentEdits) {
  const status = outcome && outcome.status;
  if (status === 'saved' || status === 'created') {
    const revision = String(outcome.revision || revisionOf(textOf(session)));
    session.conflictRevision = null;
    session.savedRevision = revision;
    session.diskRevision = revision;
    session.savedAt = clock();
    session.snapshot = sent;
    session.lastError = null;
    // Only the counter that was sent is acknowledged. Anything typed while the
    // write was in flight is a newer edit: it stays dirty and the next pass saves it.
    session.savedEdits = sentEdits;
    session.dirty = session.edits !== sentEdits;
    session.state = session.dirty ? 'pending' : 'clean';
    clearFlush(session);
    // `again` has to be acted on: the keystrokes that arrived during this write need
    // a timer, or autosave stops with the draft sitting in memory forever.
    if (session.dirty && session.autosaveMs && session.autosaveFn && !session.readOnly) {
      armFlush(session, session.autosaveFn, session.autosaveMs);
    }
    return { status: 'saved', revision, path: session.path, again: session.dirty };
  }
  if (status === 'conflict') {
    session.state = 'conflict';
    session.diskRevision = field(outcome, 'disk_revision') || session.diskRevision;
    // Remember what the dialog is about, so Overwrite replaces this version and
    // no other.
    session.conflictRevision = session.diskRevision;
    session.diskContent = field(outcome, 'disk_content');
    session.lastError = outcome.message || 'the file on disk changed since Zephyr read it';
    return {
      status: 'conflict',
      message: session.lastError,
      diskRevision: session.diskRevision,
      diskContent: session.diskContent,
      path: session.path,
    };
  }
  if (status === 'missing') {
    session.state = 'missing';
    session.diskRevision = null;
    session.diskContent = null;
    session.lastError = outcome.message || 'the file is no longer on disk';
    return { status: 'missing', message: session.lastError, path: session.path };
  }
  session.state = 'blocked';
  session.lastError = (outcome && outcome.message) || 'the backend answered with no status';
  return { status: 'blocked', message: session.lastError, path: session.path };
}

/// One guarded write. `options.force` overwrites deliberately, which is the only
/// way to drop the version check — and it is a choice the user made, not a default.
async function save(session, transport, options) {
  if (!session) return { status: 'blocked', message: 'no document is open' };
  if (session.readOnly) return { status: 'blocked', message: 'this document is read-only', path: session.path };
  const force = !!(options && options.force);
  // A conflict blocks an ordinary save. An overwrite is not a save retry: it is
  // the user's decision to put their draft on disk, so it is the one call that
  // may drop the version check while the disk disagrees.
  if (!force && session.state === 'conflict') {
    // B97: typing during a conflict is never saved, so the journal entry from
    // the first failed save would go stale. Keep it current — deduped, so the
    // same bytes are never written twice.
    await journalNow(session, transport, 'the draft grew while the conflict was unresolved');
    return { status: 'blocked', message: 'outside changes are still unresolved', path: session.path };
  }
  if (session.state === 'missing') {
    await journalNow(session, transport, 'the draft grew while the file was gone');
    return { status: 'blocked', message: session.lastError || 'the file is no longer on disk', path: session.path };
  }
  if (!session.dirty) return { status: 'clean', revision: session.diskRevision, path: session.path };
  if (session.writing) return { status: 'busy', message: 'that document is already being written', path: session.path };
  const sent = session.content;
  const sentEdits = session.edits;
  session.editRevision = revisionOf(textOf(session));
  session.state = 'pending';
  session.writes += 1;
  session.writing = true;
  // A deliberate overwrite still carries a version: the one the user was shown.
  // Without it, an outside edit that landed after the dialog would be replaced
  // without anyone seeing it.
  // A forced write from any other state (a failed write, say) has no shown version,
  // so it carries the last one Zephyr knew: null would drop the check altogether.
  // (conflictRevision is only ever set by a conflict, and cleared once one is settled.)
  const expected = force && session.conflictRevision != null
    ? session.conflictRevision
    : session.diskRevision;
  // A null expected revision means Zephyr does not know what is on disk (the
  // file went missing and came back, B93). Never send it: a write with no
  // version replaces bytes nobody saw. Resolve the disk state first — a file
  // that exists again opens the normal conflict, and a file that is still
  // gone lets the backend journal the draft and answer "missing".
  if (!force && expected == null) {
    let read = null;
    try { read = await transport.read({ path: session.path }); } catch (_) { read = null; }
    if (read) {
      session.writing = false;
      conflictFrom(session, read, 'the file changed on disk while Zephyr could not see it');
      return {
        status: 'conflict',
        message: session.lastError,
        diskRevision: session.diskRevision,
        diskContent: session.diskContent,
        path: session.path,
      };
    }
  }
  const send = transport.write(payload(session, expected));
  session.writePromise = send;
  let outcome;
  try {
    outcome = await send;
  } catch (err) {
    session.writing = false;
    session.writePromise = null;
    session.state = 'blocked';
    session.lastError = (err && err.message) || String(err);
    return { status: 'blocked', message: session.lastError, path: session.path };
  }
  session.writing = false;
  session.writePromise = null;
  return settle(session, outcome, sent, sentEdits);
}

const overwrite = (session, transport) => save(session, transport, { force: true });

/// One file at a time, in order: two documents never write over each other.
async function saveAll(transport, paths) {
  const keys = paths ? paths.map(String) : Array.from(sessions.keys());
  const results = [];
  for (const key of keys) {
    const session = sessions.get(key);
    if (!session || !session.dirty) continue;
    results.push(await save(session, transport));
  }
  return results;
}

/// Everything unsaved, in order, until the disk agrees. Resolves false when a
/// document is still unresolved, which is what a window close has to wait for.
/// A document the flush cannot move - a conflict, a missing file, a failed write -
/// is reported once, and the flush stops rather than asking the user again.
async function flush(transport, options) {
  const limit = (options && options.timeoutMs) || 8000;
  const started = clock();
  const stuck = new Set();
  for (;;) {
    const pending = dirty();
    if (!pending.length) return { ok: stuck.size === 0, unresolved: Array.from(stuck) };
    if (clock() - started > limit) {
      for (const session of pending) stuck.add(session.path);
      return { ok: false, unresolved: Array.from(stuck), message: 'the save did not finish in time' };
    }
    let moved = false;
    for (const session of pending) {
      // B149: every wait below races the flush's own limit. A write that never
      // lands used to hold the flush - and the window close behind it - forever;
      // when the limit passes the document counts as stuck and the next pass
      // answers. A late write still settles on its own, and the engine's re-arm
      // saves it once the disk answers.
      const left = () => Math.max(0, limit - (clock() - started));
      // A write already in flight is not a retry: wait for it, then look again.
      // Retrying a busy document spins the event loop and starves the very write
      // the flush is waiting on.
      if (session.writing && session.writePromise) {
        moved = true;
        // A write that rejects is a stuck document, not an exception to propagate:
        // the caller (a window close) must still get a clean answer and unlock.
        let raceTimer = null;
        const outcome = await Promise.race([
            session.writePromise.then(() => null, (err) => err),
            new Promise((resolve) => { raceTimer = setTimeout(() => resolve('timeout'), left()); }),
        ]);
        // The losing side leaves no timer behind: a bound that never fires must
        // not hold the event loop (or a test run) after the answer is out.
        clearTimeout(raceTimer);
        if (outcome === 'timeout') {
            stuck.add(session.path);
            continue;
        }
        if (outcome) {
            session.writing = false;
            session.writePromise = null;
            session.state = 'blocked';
            session.lastError = (outcome && outcome.message) || String(outcome);
            stuck.add(session.path);
        }
        // Look again in the next pass: the write has answered, but its settle may
        // not have run yet, and treating a still-busy document as stuck here would
        // retry it.
        continue;
      }
      if (session.state === 'conflict' || session.state === 'missing' || session.state === 'blocked' || !session.dirty) {
        stuck.add(session.path);
        continue;
      }
      moved = true;
      let saveTimer = null;
      const outcome = await Promise.race([
          save(session, transport).then((r) => ({ r }), (err) => ({ err })),
          new Promise((resolve) => { saveTimer = setTimeout(() => resolve(null), left()); }),
      ]);
      clearTimeout(saveTimer);
      if (!outcome) {
          // The limit passed while the save was in flight: the next pass answers.
          stuck.add(session.path);
          continue;
      }
      if (outcome.err) {
          session.writing = false;
          session.writePromise = null;
          session.state = 'blocked';
          session.lastError = (outcome.err && outcome.err.message) || String(outcome.err);
          stuck.add(session.path);
          continue;
      }
      if (outcome.r.status !== 'saved') stuck.add(session.path);
    }
    if (!moved) return { ok: stuck.size === 0, unresolved: Array.from(stuck) };
  }
}

/// The three versions a conflict has, ready to show side by side.
function compare(session) {
  if (!session) return null;
  return {
    path: session.path,
    mine: session.content,
    editRevision: session.editRevision || revisionOf(textOf(session)),
    theirs: session.diskContent,
    diskRevision: session.diskRevision,
    saved: session.snapshot,
    savedRevision: session.savedRevision,
    journaled: null,
  };
}

/// Where a copy of a contested draft goes: beside the original, never over it.
function conflictPath(path) {
  const text = String(path);
  const dot = text.lastIndexOf('.');
  const slash = text.lastIndexOf('/');
  if (dot > slash) return text.slice(0, dot) + '-conflict' + text.slice(dot);
  return text + '-conflict.md';
}

async function keepCopy(session, transport) {
  if (!session) return { status: 'blocked', message: 'no document is open' };
  const target = conflictPath(session.path);
  const body = payload(session, null);
  body.path = target;
  // A copy goes to a path that does not exist yet, so it is an exclusive create:
  // a guarded write there would answer "missing" and lose the draft. A canvas copy
  // goes through the canvas creator, which validates the board — otherwise the
  // recovery action would hand back a file Zephyr cannot reopen.
  let outcome;
  try {
    outcome = await (session.type === 'canvas' && transport.createCanvas
      ? transport.createCanvas({ path: target, type: 'canvas', doc: session.content })
      : (transport.create || transport.write)(body));
  } catch (err) {
    return { status: 'blocked', message: (err && err.message) || String(err), path: target };
  }
  if (outcome && (outcome.status === 'saved' || outcome.status === 'created')) {
    return { status: 'copied', path: target, revision: outcome.revision };
  }
  return { status: 'blocked', message: (outcome && outcome.message) || 'the copy was not written', path: target };
}

/// The file is no longer on disk. The draft stays exactly where it is, and the
/// only way forward is a deliberate choice: write it back, or close the document.
async function markMissing(session, message, transport) {
  if (!session) return null;
  session.state = 'missing';
  session.diskRevision = null;
  session.diskContent = null;
  session.lastError = message || 'the file is no longer on disk';
  clearFlush(session);
  // B97: the watcher found the file gone before any save could journal it.
  // The draft goes to the journal now, so a crash while the dialog is open
  // cannot lose it.
  await journalNow(session, transport, 'the file was deleted outside Zephyr; the draft is kept');
  return session;
}

/// Recreating a deleted document: exclusive create, then the counters agree.
async function recreate(session, transport) {
  if (!session) return { status: 'blocked', message: 'no document is open' };
  if (!transport.create) return { status: 'blocked', message: 'this backend cannot create files', path: session.path };
  let outcome;
  try {
    outcome = await transport.create(payload(session, null));
  } catch (err) {
    // The real command rejects when the file exists (B93); the reject is not
    // a dead end, it is handled below like any other failed create.
    outcome = { status: 'blocked', message: (err && err.message) || String(err) };
  }
  if (outcome && (outcome.status === 'created' || outcome.status === 'saved')) {
    session.savedRevision = String(outcome.revision || revisionOf(textOf(session)));
    session.diskRevision = session.savedRevision;
    session.snapshot = session.content;
    session.savedEdits = session.edits;
    session.dirty = false;
    session.state = 'clean';
    session.savedAt = clock();
    session.lastError = null;
    clearFlush(session);
    return { status: 'created', revision: session.savedRevision, path: session.path };
  }
  // The create failed. The file may have come back while Zephyr could not see
  // it (a git checkout, say): read what is there now and open the normal
  // conflict, so the draft is never written over bytes nobody saw and the
  // session never carries a null disk revision into the next save (B93).
  let read = null;
  try { read = await transport.read({ path: session.path }); } catch (_) { read = null; }
  if (read) {
    conflictFrom(session, read, (outcome && outcome.message) || 'the file came back on disk');
    return {
      status: 'conflict',
      message: session.lastError,
      diskRevision: session.diskRevision,
      diskContent: session.diskContent,
      path: session.path,
    };
  }
  session.state = 'missing';
  session.lastError = (outcome && outcome.message) || 'the file could not be written back';
  return { status: 'missing', message: session.lastError, path: session.path };
}

/// What a conflict has to remember: the disk version the user is being shown, so an
// overwrite authorizes that version and no other. Both entry points - a failed save
// and the "changed on disk" badge - go through here.
function conflictFrom(session, read, message) {
  if (!session) return null;
  session.state = 'conflict';
  session.diskRevision = read && read.revision != null ? String(read.revision) : session.diskRevision;
  session.conflictRevision = session.diskRevision;
  session.diskContent = read
    ? (session.type === 'canvas' ? JSON.stringify(read.doc) : read.content)
    : session.diskContent;
  session.lastError = message || 'the file on disk changed since Zephyr read it';
  clearFlush(session);
  return session;
}

/// Enter conflict resolution from the badge or the watcher: read what is on disk
// right now and record it, so the dialog compares real versions and an overwrite
// carries the revision the user agreed to replace. Without this the badge path
// overwrote with expectedRevision null and replaced bytes nobody had seen.
async function markConflict(session, transport, message) {
  if (!session) return null;
  if (session.state === 'conflict' || session.state === 'missing' || session.state === 'blocked') return session;
  if (session.readOnly) return session;
  let read;
  try {
    read = await transport.read({ path: session.path });
  } catch (err) {
    session.state = 'blocked';
    session.lastError = (err && err.message) || String(err);
    return session;
  }
  if (!read) {
    session.state = 'blocked';
    session.lastError = 'the file could not be read';
    return session;
  }
  // The disk may agree after all (the watcher raced a save of ours). Then there is
  // nothing to resolve.
  if (read.revision != null && String(read.revision) === session.diskRevision && !session.dirty) {
    clearFlush(session);
    return session;
  }
  const conflicted = conflictFrom(session, read, message);
  // B97: the conflict dialog promises the draft is kept in the journal, but
  // nothing was journaled unless a save had already failed — and typing
  // afterwards never reached the journal at all. Journal it now, so a crash
  // while the dialog is open cannot lose the draft.
  await journalNow(session, transport, 'the file changed on disk; the draft is kept until you resolve it');
  return conflicted;
}

/// Reads the disk again and adopts it: the draft is dropped, deliberately, and the
/// session is rebuilt rather than patched, so nothing stale survives the reload.
/// The session identity and edit counter are captured before the read: bytes typed
/// while the disk was being read are newer than anything this response describes,
/// so they are kept and the document goes to conflict resolution instead of being
/// overwritten by the version that arrived.
async function reload(session, transport, options) {
  if (!session) return { status: 'blocked', session: null, message: 'no document is open' };
  const capturedId = session.id;
  const capturedEdits = session.edits;
  let read;
  try {
    read = await transport.read({ path: session.path });
  } catch (err) {
    return { status: 'blocked', session, message: (err && err.message) || String(err) };
  }
  if (!read) return { status: 'blocked', session, message: 'the file could not be read' };
  const live = current(session.path);
  if (!live || live !== session || live.id !== capturedId || live.edits !== capturedEdits) {
    if (live) conflictFrom(live, read, 'you typed while the outside version was arriving');
    return { status: 'conflict', session: live || session };
  }
  const meta = session.type === 'canvas'
    ? { type: 'canvas', revision: read.revision, read_only: read.read_only, problems: read.problems }
    : { type: 'note', revision: read.revision, eol: read.eol, final_newline: read.final_newline };
  const next = open(session.path, session.type === 'canvas' ? read.doc : read.content, meta);
  // A plain re-read does not throw the recovery draft away: that is the user's
  // decision, made in resolveJournal("keep-disk").
  if (options && options.discardJournal && transport.journalDiscard) {
    await transport.journalDiscard({ path: session.path });
  }
  return { status: 'reloaded', session: next };
}

/// Put the current draft somewhere recoverable, deliberately. Used when a dirty
/// document is about to be moved to the trash: the draft survives the move.
async function journalDraft(session, transport, message) {
  if (!session) return { status: 'blocked', message: 'no document is open' };
  if (!transport.journalWrite) return { status: 'blocked', message: 'this backend cannot journal drafts', path: session.path };
  let outcome;
  try {
    outcome = await transport.journalWrite({ path: session.path, content: textOf(session), message: message || 'draft kept before the file was moved' });
  } catch (err) {
    return { status: 'blocked', message: (err && err.message) || String(err), path: session.path };
  }
  return outcome && outcome.status === 'ok'
    ? { status: 'journaled', path: session.path }
    : { status: 'blocked', message: (outcome && outcome.message) || 'the draft was not journaled', path: session.path };
}

/// Journal the draft unless the journal already holds exactly these bytes
/// (B97): the conflict dialog and the watcher's "deleted outside" path both
/// promise the draft survives, and typing afterwards must keep that promise
/// true without rewriting the same bytes on every keystroke.
async function journalNow(session, transport, message) {
  if (!session || !transport || !transport.journalWrite) return null;
  const text = textOf(session);
  if (session.journaledText === text) return null;
  const outcome = await journalDraft(session, transport, message);
  if (outcome && outcome.status === 'journaled') session.journaledText = text;
  return outcome;
}

/// The draft the backend kept when a save could not land.
async function journal(session, transport) {
  if (!session || !transport.journalRead) return null;
  return await transport.journalRead({ path: session.path });
}

/// "keep-disk" throws the draft away, "keep-mine" writes it over the outside
/// change, "discard" only clears the journal. There is no automatic winner.
async function resolveJournal(session, transport, choice) {
  if (!session) return { status: 'blocked', message: 'no document is open' };
  const kept = await journal(session, transport);
  if (choice === 'keep-disk') {
    const outcome = await reload(session, transport, { discardJournal: true });
    if (outcome.status !== 'reloaded') {
      return { status: 'blocked', message: outcome.message || 'you typed while the disk version was arriving', session: outcome.session };
    }
    return { status: 'disk', session: outcome.session, discarded: kept };
  }
  if (choice === 'keep-mine') {
    const result = await overwrite(session, transport);
    return { ...result, kept: kept };
  }
  if (choice === 'discard') {
    if (transport.journalDiscard) await transport.journalDiscard({ path: session.path });
    return { status: 'discarded', session, discarded: kept };
  }
  return { status: 'blocked', message: 'unknown choice: ' + String(choice) };
}

export { open, current, close, list, dirty, touch, save, overwrite, saveAll, flush, armFlush,
    clearFlush, closeAll, markMissing, markConflict, conflictFrom, discard, recreate, armAutosave,
    compare, conflictPath, keepCopy, reload, journalDraft, journalNow, journal, resolveJournal, revisionOf,
    textOf, typeOf, configure };
