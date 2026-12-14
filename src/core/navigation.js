// Leaving one document and opening another: the decisions, without the DOM.
//
// open(path) settles the document being left (saves it, asks, or hands a
// conflict to the user), reads the destination, settles anything still unsaved
// there, and returns what was read. It returns null whenever the transition must
// not happen: a save that did not land and was not resolved, a read that failed,
// a choice the user cancelled, or a newer navigation (or a vault switch) that
// started meanwhile. The caller renders only on a non-null answer, so the old
// document stays exactly where it was otherwise.
//
// Everything with a face is a callback: dialogs, the editor lock, error
// messages. app.js supplies them; the Node tests supply fakes and drive the real
// save engine (core/documents.js). Moved out of app.js (P2.3) unchanged.
(function (global) {
  'use strict';

  /**
   * @param {{
   *   docs: object,
   *   read: (path: string, type: 'note'|'canvas') => Promise<object>,
   *   write: (session: object) => Promise<{status: string}>,
   *   autosaveMs: () => number,
   *   askLeave: (session: object, reason: string) => Promise<{kind: 'save'|'discard'}|null>,
   *   resolve: (session: object) => Promise<boolean>,
   *   discarded: (session: object) => void,
   *   lock: (on: boolean) => void,
   *   beforeOpen: () => void,
   *   readFailed: (error: any, stale: boolean) => void,
   * }} h
   */
  function create(h) {
    const docs = h.docs;
    let seq = 0;      // a response is valid only for the navigation that asked for it
    const isStale = (mine) => mine !== seq;

    // Make one document safe to leave. True when it holds nothing unsaved any more
    // (saved, discarded on purpose, or resolved); false when the user kept it.
    async function settle(session, reason) {
      if (!session) return true;
      if (session.state === 'conflict' || session.state === 'missing' || session.state === 'blocked') {
        return await h.resolve(session);
      }
      if (!session.dirty) { docs.clearFlush(session); return true; }
      if (!h.autosaveMs()) {
        const action = await h.askLeave(session, reason);
        if (!action) return false;
        // "Throw it away" drops the draft but keeps the session: closing here would
        // leave an editable editor with nothing behind it, and Ctrl+S would say
        // there is nowhere to save to. The buffer goes back to the saved version, so
        // the badge and the text agree.
        if (action.kind === 'discard') {
          docs.discard(session);
          h.discarded(session);
          return true;
        }
      }
      docs.clearFlush(session);
      const result = await h.write(session);
      if (result.status === 'saved' || result.status === 'clean') {
        const left = docs.current(session.path);
        return !left || !left.dirty;
      }
      return await h.resolve(session);
    }

    /**
     * @param {string} path
     * @param {string|null} from  the document open now
     * @returns {Promise<{path: string, type: string, read: object}|null>}
     */
    async function open(path, from) {
      const mine = ++seq;
      const type = docs.typeOf(path);
      let read = null;
      // A navigation is a transition, so the editor and the board are locked for its
      // whole duration: an edit typed into the document we are leaving while the next
      // one is still being read would land in a session about to be closed, and its
      // bytes would vanish on the way back.
      h.lock(true);
      try {
        const leaving = docs.current(from);
        if (leaving && !(await settle(leaving, 'switching documents'))) return null;
        if (isStale(mine)) return null;
        try {
          read = await h.read(path, type);
        } catch (e) {
          // A failed read leaves the old document exactly where it was: no blank
          // editor, no lost draft, no half-open title.
          h.readFailed(e, isStale(mine));
          return null;
        }
        if (isStale(mine)) return null;
        // The destination may still hold unsaved bytes from something else (a task
        // tick on another note, a write that failed earlier). Resolve them before
        // opening: docs.open would replace that session and drop its draft.
        const destination = docs.current(path);
        if (destination && !(await settle(destination, 'that document still has unsaved changes'))) return null;
        if (isStale(mine)) return null;
        h.beforeOpen();
      } finally {
        h.lock(false);
      }
      return { path, type, read };
    }

    return {
      open,
      settle,
      // A vault switch: whatever navigation is in flight belongs to the old vault.
      cancel() { seq++; },
    };
  }

  global.ZephyrNavigation = { create };
})(typeof window !== 'undefined' ? window : globalThis);
