// Zephyr — The save engine: wires core/documents.js to the backend and keeps the drafts a failed write left behind.
import * as docs from '../core/documents.js';
import { invoke } from './dom.js';
import { S } from './state.js';
import { fail } from './modals.js';

// ---------- the save engine ----------
// One engine owns destination + bytes + version + pending timer per document.
// Every save goes through it, so there is no code path that writes the old file
// with the new document's content.
const transport = {
    read: (req) => docs.typeOf(req.path) === 'canvas'
        ? invoke('read_canvas', { path: req.path })
        : invoke('read_file', { path: req.path }),
    write: (req) => req.type === 'canvas'
        ? invoke('save_canvas', { path: req.path, doc: req.doc, expectedRevision: req.expectedRevision })
        : invoke('write_file', { path: req.path, content: req.content, expectedRevision: req.expectedRevision }),
    create: (req) => req.type === 'canvas'
        ? invoke('create_file', { path: req.path, content: JSON.stringify(req.doc) })
        : invoke('create_file', { path: req.path, content: req.content }),
    // A new board goes through the canvas creator, which validates it. create_file
    // would happily write a board with a dangling edge that Zephyr then refuses to
    // open.
    createCanvas: (req) => invoke('create_canvas', { path: req.path, doc: req.doc }),
    journalRead: (req) => invoke('journal_read', { path: req.path }),
    journalWrite: (req) => invoke('journal_save', { path: req.path, content: req.content, message: req.message }),
    journalDiscard: (req) => invoke('journal_discard', { path: req.path }),
};

// The graph's forces run in Rust (graph_seed / graph_tick / graph_stop): a
// spatial hash plus rayon keeps a big vault moving, and there is no canvas
// budget anymore. Without IPC the canvas keeps its own local layout.
const graphSim = {
    live: false,
    closed: 0,          // the newest layout generation the page has closed
    async seed(ids, edges, positions, alpha, generation) {
        try {
            // Rust owns the cooling schedule; the canvas only supplies positions.
            const tick = await invoke('graph_seed', { nodes: ids, edges, positions, generation });
            graphSim.live = true;
            return tick;
        } catch (e) {
            // A layout closed before its seed landed is refused by design.
            if (generation > graphSim.closed) { graphSim.live = false; fail(e); }
            return null;
        }
    },
    async tick(hold, generation) {
        try { return await invoke('graph_tick', { hold, generation }); }
        catch (e) {
            // A tick that lost the race with graph_stop is no failure: the graph
            // was closed and has already stopped listening.
            if (graphSim.live && generation > graphSim.closed) { graphSim.live = false; fail(e); }
            return null;
        }
    },
    // Sent even while the seed is still on its way: the generation lets the
    // backend refuse that seed when it lands after the stop.
    stop(generation) {
        graphSim.live = false;
        graphSim.closed = Math.max(graphSim.closed, generation || 0);
        invoke('graph_stop', { generation }).catch(() => {});
    }
};

export { transport, graphSim };
