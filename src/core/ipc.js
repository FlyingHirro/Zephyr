// The page's one door to the backend (src-tauri/src/lib.rs, or the dev harness's
// Python mirror). Two promises, whatever the bridge does underneath:
//   - a result arrives exactly as the backend sent it. A conflict, a missing file
//     or a stale task is a *result* (see WriteOutcome), never an exception, so the
//     draft and the disk version reach the UI intact;
//   - a failure always arrives as an IpcError carrying the backend's own message
//     and the command that failed. Tauri rejects with a bare string and the harness
//     with an Error; both read the same here, so a message shown in the harness is
//     the message the app shows.
// DOM-free, so the Node tests load it as is.
(function (global) {
  'use strict';

  /**
   * One file read. `revision` names these exact bytes; hand it back on the next
   * write so the backend can tell whether the disk moved underneath.
   * @typedef {object} FileContent
   * @property {string} content
   * @property {string} revision
   * @property {'lf'|'crlf'} eol
   * @property {boolean} final_newline
   * @property {number} bytes
   * @property {number} mtime_ms
   */

  /**
   * The answer to every write (write_file, create_file, save_canvas, ...).
   * `conflict`: the disk is not the version the write was based on; nothing was
   * written, and `disk_content`/`disk_revision` say what is there instead.
   * @typedef {object} WriteOutcome
   * @property {'saved'|'created'|'conflict'|'missing'} status
   * @property {string} revision
   * @property {string} [disk_revision]
   * @property {string|null} [disk_content]
   * @property {string|null} [message]
   */

  /**
   * apply_task_edit: one task line, checked against the text and the version the
   * page saw. `stale`: the line no longer says what the page thought.
   * @typedef {object} TaskEditOutcome
   * @property {'saved'|'conflict'|'missing'|'stale'|'unchanged'} status
   * @property {string} revision
   * @property {number} line
   * @property {string|null} line_text
   * @property {string|null} message
   */

  /**
   * file_state: the version on disk, without reading the note.
   * @typedef {object} DiskState
   * @property {boolean} exists
   * @property {string} revision
   * @property {number} bytes
   * @property {number} mtime_ms
   */

  /** A failed backend call: the backend's message, and the command that failed. */
  class IpcError extends Error {
    /**
     * @param {string} command
     * @param {string} message
     */
    constructor(command, message) {
      super(message);
      this.name = 'IpcError';
      this.command = command;
    }

    // `${e}` reads like the backend's message, as the bare string Tauri sends did.
    toString() { return this.message; }
  }

  /** The words of anything a bridge might reject with. */
  function errorText(e) {
    if (typeof e === 'string') return e;
    if (e instanceof Error) return e.message;
    if (e === null || e === undefined) return 'Unknown error';
    return String(e);
  }

  /**
   * @param {{core?: {invoke?: (cmd: string, args?: object) => Promise<any>}}} [tauri]
   * @returns {(cmd: string, args?: object) => Promise<any>}
   */
  function create(tauri) {
    const raw = tauri && tauri.core && tauri.core.invoke;
    if (!raw) {
      return (cmd) => Promise.reject(
        new IpcError(cmd, 'Tauri IPC unavailable: Zephyr must run inside the app window'));
    }
    return function invoke(cmd, args) {
      let pending;
      try {
        pending = raw(cmd, args);
      } catch (e) {
        return Promise.reject(new IpcError(cmd, errorText(e)));
      }
      return Promise.resolve(pending).catch((e) => { throw new IpcError(cmd, errorText(e)); });
    };
  }

  global.ZephyrIpc = { create, IpcError, errorText };
})(typeof window !== 'undefined' ? window : globalThis);
