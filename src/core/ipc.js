// The page's one door to the backend (src-tauri/src/lib.rs; in the browser tests,
// the same commands behind the dev server's HTTP stand-in). Two promises, whatever the bridge does underneath:
//   - a result arrives exactly as the backend sent it. A conflict, a missing file
//     or a stale task is a *result* (see WriteOutcome), never an exception, so the
//     draft and the disk version reach the UI intact;
//   - a failure always arrives as an IpcError carrying the backend's own message
//     and the command that failed. Tauri rejects with a bare string and the harness
//     with an Error; both read the same here, so a message shown in the harness is
//     the message the app shows.
// DOM-free, so the Node tests load it as is.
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

/**
 * One note in the index (vault crate, NoteMeta).
 * @typedef {object} NoteMeta
 * @property {string} path
 * @property {string} name
 * @property {number} size
 * @property {number} mtime_ms
 * @property {number} words
 * @property {string[]} links    wiki-link targets as written, resolved or not
 * @property {string[]} headings
 * @property {string[]} tags     lowercased, sorted, deduplicated
 */

/**
 * A `- [ ]` line outside code (vault crate, TaskItem). `line` is 1-based.
 * @typedef {object} TaskItem
 * @property {string} file
 * @property {string} file_name
 * @property {number} line
 * @property {string} text
 * @property {boolean} done
 * @property {number} indent
 * @property {string|null} due   a valid `📅 YYYY-MM-DD`, or null
 */

/** @typedef {{tag: string, count: number}} TagCount */
/** @typedef {{id: string, name: string, degree: number, resolved: boolean}} GraphNode */
/** @typedef {{from: string, to: string}} GraphEdge */

/**
 * @typedef {object} VaultStats
 * @property {number} notes
 * @property {number} words
 * @property {number} bytes
 * @property {number} edges
 * @property {number} unresolved
 * @property {number} tasks
 * @property {number} done_tasks
 * @property {number} tags
 * @property {number} rebuild_ms
 */

/**
 * What open_vault and get_index answer (vault crate, VaultIndex). `generation`
 * moves whenever the vault changes; the page compares it to the last one seen.
 * @typedef {object} VaultIndex
 * @property {string} root
 * @property {number} generated_ms
 * @property {number} generation
 * @property {NoteMeta[]} files
 * @property {GraphNode[]} nodes
 * @property {GraphEdge[]} edges
 * @property {Object<string, string[]>} backlinks  target path -> paths linking to it
 * @property {TaskItem[]} tasks
 * @property {TagCount[]} tags   busiest first
 * @property {VaultStats} stats
 */

/**
 * trash_list: one file in the trash. `item` is what trash_restore takes;
 * `home` is the vault path it goes back to.
 * @typedef {{item: string, home: string, bytes: number, mtime_ms: number}} TrashItem
 */

/**
 * rename_preview: the links a rename would rewrite, line by line. `linkable`
 * is false when the new name cannot be written inside `[[ ]]`.
 * @typedef {object} RenamePreview
 * @property {boolean} linkable
 * @property {{path: string, links: number, revision: string,
 *   lines: {line: number, before: string, after: string}[]}[]} notes
 */

/**
 * rename_note_with_links. `left`: notes whose links stayed, because they were
 * not the version the preview showed or could not be written.
 * @typedef {object} RenameOutcome
 * @property {string} path
 * @property {string[]} updated
 * @property {string[]} left
 */

/**
 * One search_vault hit: the note, and its matching lines (1-based).
 * @typedef {object} SearchResult
 * @property {string} file
 * @property {string} name
 * @property {number} score
 * @property {{line: number, text: string}[]} matches
 */

/**
 * A JSON Canvas document (src-tauri/src/canvas.rs, CanvasDoc). Unknown keys on
 * the document, its nodes and its edges are kept and written back unchanged.
 * @typedef {object} CanvasDoc
 * @property {Array<{id: string, type: string, x: number, y: number, width: number, height: number,
 *   shape?: string|null, text?: string, link?: string, file?: string, url?: string, label?: string,
 *   group?: string, color?: string, [key: string]: any}>} nodes
 * @property {Array<{id: string, fromNode?: string, toNode?: string, label?: string, color?: string,
 *   [key: string]: any}>} edges
 */

/**
 * read_canvas: the document, its version, and whether it may be saved.
 * `read_only` with `problems`: the file did not parse cleanly, so saving it
 * would lose what the parser could not understand.
 * @typedef {object} CanvasRead
 * @property {CanvasDoc} doc
 * @property {string} revision
 * @property {boolean} read_only
 * @property {string[]} problems
 * @property {number} bytes
 */

/** @typedef {{name: string, path: string, size: number, mtime_ms: number}} CanvasEntry */

/**
 * The part of `window.__TAURI__` the page uses.
 * @typedef {object} TauriBridge
 * @property {{invoke?: Invoke}} [core]
 * @property {{listen?: (event: string, handler: (event: any) => void) => Promise<unknown>}} [event]
 * @property {any} [window]
 */

/**
 * The page's invoke: a command name and its arguments, answered with the
 * command's result or rejected with an IpcError.
 * @typedef {(cmd: string, args?: object) => Promise<any>} Invoke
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

/**
 * The words of anything a bridge might reject with.
 * @param {unknown} e
 * @returns {string}
 */
function errorText(e) {
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message;
  if (e === null || e === undefined) return 'Unknown error';
  return String(e);
}

/**
 * @param {TauriBridge} [tauri]
 * @returns {Invoke}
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

export { create, IpcError, errorText };
