// Dev-side probe of src/canvas.js: drives the editor's mouse handlers against a
// fake canvas, so resize / link / delete behaviour is checked without a browser.
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/canvas.js', import.meta.url)), 'utf8');

const listeners = {};
const rects = [];
const ctx = {
    canvas: null,
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left',
    setTransform() {}, clearRect() {}, strokeRect() {},
    // Recorded so a check can ask where draw() painted a 10px square (the handle).
    fillRect(x, y, w, h) { rects.push({ x, y, w, h }); },
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {},
    arc() {}, rect() {}, roundRect() {}, ellipse() {}, closePath() {}, setLineDash() {}, fillText() {},
    save() {}, restore() {}, translate() {}, rotate() {}, clip() {},
    measureText: (s) => ({ width: String(s).length * 6 })
};
// Record every colour draw() paints with, so a theme change is observable.
const painted = [];
Object.defineProperty(ctx, 'fillStyle', { get: () => '', set: (v) => painted.push(v) });

const canvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
};

globalThis.window = { devicePixelRatio: 1, addEventListener: () => {}, removeEventListener: () => {} };
const CanvasView = await import(new URL('../src/canvas.js', import.meta.url));
const api = CanvasView.create(canvas, { onChange: () => {} });

const fired = [];
function fire(type, ev) {
    fired.push(type);
    listeners[type]({ preventDefault: () => {}, ...ev });
}
const screen = (x, y) => {
    const c = api.camera();
    return { x: (x - c.x) * c.scale, y: (y - c.y) * c.scale };
};
const doc = () => api.getData();

// Conditions are evaluated where the check is written, so probes that select or
// move things between checks keep their meaning when node:test runs the bodies.
function check(label, cond, detail = '') {
    test(label, () => { assert.ok(cond, detail ? `${label} — ${detail}` : label); });
}

api.setData({
    nodes: [
        { id: 'n1', type: 'text', x: 0, y: 0, width: 120, height: 60, text: 'Alpha' },
        { id: 'n2', type: 'text', x: 300, y: 160, width: 120, height: 60, text: 'Beta' }
    ],
    edges: []
});
const scale = api.camera().scale;
check('two nodes loaded', api.stats().nodes === 2, `got ${api.stats().nodes}`);

// Drag the selected node's corner: the node grows, not moves.
api.select('n1');
const corner = screen(120, 60);
fire('mousedown', { clientX: corner.x, clientY: corner.y });
fire('mousemove', { clientX: corner.x + 40, clientY: corner.y + 25 });
fire('mouseup', { clientX: corner.x + 40, clientY: corner.y + 25 });
const grown = doc().nodes.find(n => n.id === 'n1');
check('corner drag resizes width', Math.abs(grown.width - (120 + 40 / scale)) < 1, `width ${grown.width}`);
check('corner drag resizes height', Math.abs(grown.height - (60 + 25 / scale)) < 1, `height ${grown.height}`);
check('resize keeps the node anchored', grown.x === 0 && grown.y === 0);

// Shift+drag from one node to another creates an edge.
fire('mousedown', { clientX: screen(60, 30).x, clientY: screen(60, 30).y, shiftKey: true });
fire('mousemove', { clientX: screen(360, 190).x, clientY: screen(360, 190).y, shiftKey: true });
fire('mouseup', { clientX: screen(360, 190).x, clientY: screen(360, 190).y, shiftKey: true });
check('shift+drag links two nodes', api.stats().edges === 1, `got ${api.stats().edges}`);
const edge = doc().edges[0];
check('edges are spelled the JSON Canvas way', edge && edge.fromNode === 'n1' && edge.toNode === 'n2' && !('fromId' in edge), JSON.stringify(edge));

// The same pair twice is not worth a second edge.
fire('mousedown', { clientX: screen(60, 30).x, clientY: screen(60, 30).y, shiftKey: true });
fire('mouseup', { clientX: screen(360, 190).x, clientY: screen(360, 190).y, shiftKey: true });
check('duplicate edge is ignored', api.stats().edges === 1, `got ${api.stats().edges}`);

// Clicking an edge selects it; Delete removes it.
const centers = doc().nodes.map(n => ({ x: n.x + n.width / 2, y: n.y + n.height / 2 }));
const mid = screen((centers[0].x + centers[1].x) / 2, (centers[0].y + centers[1].y) / 2);
fire('mousedown', { clientX: mid.x, clientY: mid.y });
check('click on an edge selects it', api.selectedEdge() === edge.id, `got ${api.selectedEdge()}`);
fire('keydown', { key: 'Delete' });
check('Delete removes the selected edge', api.stats().edges === 0, `got ${api.stats().edges}`);

// Deleting a node takes its edges with it.
api.addEdge('n1', 'n2');
api.select('n1');
fire('keydown', { key: 'Delete' });
check('Delete removes the node', api.stats().nodes === 1, `got ${api.stats().nodes}`);
check('its edges go too', api.stats().edges === 0, `got ${api.stats().edges}`);

// Escape clears the selection instead of deleting anything.
api.select('n2');
fire('keydown', { key: 'Escape' });
check('Escape deselects', api.selected() === null);
check('Escape does not delete', api.stats().nodes === 1);

// Double-click on an empty spot adds a node through the handler.
let added = null;
const withHandlers = CanvasView.create(canvas, {
    onAdd: (x, y) => { added = { x, y }; }
});
withHandlers.setData({ nodes: [{ id: 'z', type: 'text', x: 0, y: 0, width: 100, height: 40, text: 'Z' }], edges: [] });
const cam2 = withHandlers.camera();
const spot = { x: 500, y: 400 };
fire('dblclick', { clientX: (spot.x - cam2.x) * cam2.scale, clientY: (spot.y - cam2.y) * cam2.scale });
check('double-click asks for a new node at that world point', added && added.x === spot.x && added.y === spot.y, JSON.stringify(added));

// ---------- QoL: keyboard nudges, grid snap, colour, duplicate, link ----------
// The shared fake canvas now points at the last instance's handlers, so this block
// drives a canvas of its own.
const qolListeners = {};
const qolCanvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { qolListeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
};
const qol = CanvasView.create(qolCanvas, { onChange: () => {} });
const fireQol = (type, ev) => qolListeners[type]({ preventDefault: () => {}, ...ev });
const qdoc = () => qol.getData();
const qnode = (id) => qdoc().nodes.find(n => n.id === id);

qol.setData({
    nodes: [
        { id: 'a', type: 'text', x: 100, y: 100, width: 120, height: 60, text: 'Alpha' },
        { id: 'b', type: 'text', x: 400, y: 300, width: 120, height: 60, text: 'Beta' }
    ],
    edges: [{ id: 'e1', fromId: 'a', toId: 'b' }]
});
qol.fit();

qol.select('a');
check('selection kind reports a node', qol.selectionKind() === 'node', qol.selectionKind());
const nudgeFrom = qnode('a');
fireQol('keydown', { key: 'ArrowRight' });
check('arrow key nudges by one grid step', qnode('a').x === nudgeFrom.x + 40, `x ${qnode('a').x}`);
fireQol('keydown', { key: 'ArrowUp', shiftKey: true });
check('shift+arrow nudges by a single pixel', qnode('a').y === nudgeFrom.y - 1, `y ${qnode('a').y}`);
qol.select(null);
check('nudge does nothing with nothing selected', qol.nudge(10, 0) === false);

qol.select('a');
qol.setSnap(true);
const beforeSnap = qnode('a');
fireQol('keydown', { key: 'ArrowRight' });
const snapped = qnode('a');
check('snap lands the node on the 40px grid', snapped.x % 40 === 0, `x ${snapped.x}`);
check('snap still moved the node', snapped.x !== beforeSnap.x, `x ${beforeSnap.x} -> ${snapped.x}`);
check('a fine nudge still lands on the grid while snap is on', (qol.nudge(1, 0), qnode('a').x % 40 === 0), `x ${qnode('a').x}`);
qol.setSnap(false);

// An edge is picked by clicking it, the same way a person would.
const qa = qnode('a'), qb = qnode('b');
const camQ = qol.camera();
const midQ = { x: (qa.x + qa.width / 2 - camQ.x) * camQ.scale, y: (qa.y + qa.height / 2 - camQ.y) * camQ.scale };
const qbMid = { x: (qb.x + qb.width / 2 - camQ.x) * camQ.scale, y: (qb.y + qb.height / 2 - camQ.y) * camQ.scale };
fireQol('mousedown', { clientX: (midQ.x + qbMid.x) / 2, clientY: (midQ.y + qbMid.y) / 2 });
check('clicking an edge selects it', qol.selectedEdge() === 'e1', `got ${qol.selectedEdge()}`);
check('selection kind reports an edge', qol.selectionKind() === 'edge', qol.selectionKind());
qol.setColor('3');
check('an edge can be coloured', qdoc().edges[0].color === '3', JSON.stringify(qdoc().edges[0]));

qol.select('a');
qol.setColor('1');
check('a node can be coloured', qnode('a').color === '1', JSON.stringify(qnode('a')));
qol.setColor(null);
check('a colour can be cleared', !qnode('a').color, JSON.stringify(qnode('a')));
check('the palette offers six colours', Object.keys(CanvasView.palette).length === 6);

const countBefore = qol.stats().nodes;
const copyId = qol.duplicateSelected();
check('duplicate copies the selected node', qol.stats().nodes === countBefore + 1 && copyId, `${countBefore} -> ${qol.stats().nodes}`);
check('the copy becomes the selection', qol.selected() === copyId, `selected ${qol.selected()}`);
check('the copy lands clear of the original', qnode(copyId).x !== qnode('a').x);
qol.linkSelected('Beta');
const linked = qnode(copyId);
// B140: a note card is the spec's file card - other tools have an endpoint
// to draw - not a Zephyr-only link field.
check('linkSelected makes a file card', linked.type === 'file' && linked.file === 'Beta', JSON.stringify(linked));
check('linkSelected drops the text', !linked.text, JSON.stringify(linked));
qol.unlinkSelected();
const unlinked = qnode(copyId);
check('unlinkSelected puts the name back as text', unlinked.type === 'text' && unlinked.text === 'Beta', JSON.stringify(unlinked));
check('unlink clears the file target', !unlinked.file, JSON.stringify(unlinked));

// B140: boards Zephyr wrote before carry their own spellings - they keep
// working, and a re-linked card migrates to the spec shape.
qol.setData({
    nodes: [
        { id: 'old', type: 'link', link: 'Gamma', x: 0, y: 0, width: 120, height: 60 },
        { id: 'keep', type: 'text', x: 200, y: 0, width: 120, height: 60, text: 'x' }
    ],
    edges: [{ id: 'e9', fromId: 'old', toId: 'keep', label: null, color: null }]
});
qol.select('old');
qol.unlinkSelected();
check('an old link card unlinks like a new one', qnode('old').type === 'text' && qnode('old').text === 'Gamma', JSON.stringify(qnode('old')));
check('an old edge keeps its own spelling', qdoc().edges[0].fromId === 'old', JSON.stringify(qdoc().edges[0]));
qol.linkSelected('Delta');
check('re-linking migrates the card to the spec shape', qnode('old').type === 'file' && qnode('old').file === 'Delta' && !qnode('old').link, JSON.stringify(qnode('old')));

painted.length = 0;
qol.setTheme({ bg: '#f5f7fa' });
check('a light theme repaints the canvas', painted.includes('#f5f7fa'), painted.slice(0, 6).join(' '));

// ---------- reading and writing a board the editor never drew ----------
// A .canvas from elsewhere can carry geometry, node types, shapes and edge keys
// Zephyr does not paint. Those stay exactly as the file wrote them; only what is
// drawn is clamped.
const oddListeners = {};
const oddCanvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { oddListeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
};
const odd = CanvasView.create(oddCanvas, { onChange: () => {} });
odd.setData({
    nodes: [
        { id: 'big', type: 'shape', shape: 'hexagon', x: 10 ** 9, y: -(10 ** 9),
          width: 5000, height: 4, text: 'decide', color: '2', strokeWidth: 3 },
        { id: 'file', type: 'file', file: 'img/diagram.png', x: 10, y: 10, width: 120, height: 90 },
        { id: 'grp', type: 'group', label: 'this week', x: 0, y: 0, width: 600, height: 300 }
    ],
    edges: [{ id: 'e1', fromNode: 'big', toNode: 'file', label: 'go', width: 2 }]
});
const oddDoc = () => odd.getData();
check('geometry is kept raw, not clamped', oddDoc().nodes[0].x === 10 ** 9 && oddDoc().nodes[0].width === 5000,
    JSON.stringify(oddDoc().nodes[0]));
check('an unknown shape stays named', oddDoc().nodes[0].shape === 'hexagon');
check('a field the editor does not draw survives the round trip', oddDoc().nodes[0].strokeWidth === 3);
check('a file node keeps its file', oddDoc().nodes[1].file === 'img/diagram.png');
check('a group keeps its type and label', oddDoc().nodes[2].type === 'group' && oddDoc().nodes[2].label === 'this week');
check('an edge spelled fromNode/toNode is read', odd.stats().edges === 1, `got ${odd.stats().edges}`);
check('an edge key the editor does not use survives', oddDoc().edges[0].width === 2 && oddDoc().edges[0].fromNode === 'big');
const snapshot = odd.getData();
snapshot.nodes[0].x = 1;
check('getData hands out copies, not the live document', oddDoc().nodes[0].x === 10 ** 9);

// A huge node is still reachable: the paint is clamped, the geometry is not.
odd.select('big');
check('a node the size of a city block can still be selected', odd.selected() === 'big');

// ---------- read-only and write-in-flight ----------
let refusals = 0;
const roListeners = {};
const roCanvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { roListeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
};
const ro = CanvasView.create(roCanvas, {
    onChange: () => { refusals -= 1; },      // would mean a write nobody asked for
    onReadOnly: () => { refusals += 1; }
});
const roDoc = () => ro.getData();
const fireRo = (type, ev) => roListeners[type]({ preventDefault: () => {}, ...ev });
ro.setData({ nodes: [{ id: 'k', type: 'text', x: 100, y: 100, width: 120, height: 60, text: 'keep' }], edges: [] });
ro.setReadOnly(true);
check('a read-only board reports itself', ro.isReadOnly() === true);
ro.select('k');
check('looking around is still allowed', ro.selected() === 'k');
ro.nudge(40, 0);
ro.setColor('2');
ro.linkSelected('Alpha');
ro.duplicateSelected();
ro.removeNode('k');
const untouched = roDoc();
check('nothing on a read-only board moves', untouched.nodes[0].x === 100 && untouched.nodes[0].y === 100);
check('a read-only board keeps its text and colour', untouched.nodes[0].text === 'keep' && !untouched.nodes[0].color);
check('a read-only board gains no nodes', untouched.nodes.length === 1);
check('the editor is told why the edit was refused', refusals > 0, `refusals ${refusals}`);
let askedToAdd = 0;
ro.setReadOnly(true);
const roWithAdd = CanvasView.create(roCanvas, {
    onAdd: () => { askedToAdd += 1; },
    onReadOnly: () => { refusals += 1; }
});
roWithAdd.setData({ nodes: [{ id: 'k', type: 'text', x: 100, y: 100, width: 120, height: 60, text: 'keep' }], edges: [] });
roWithAdd.setReadOnly(true);
fireRo('dblclick', { clientX: 600, clientY: 400 });
check('double-clicking empty space does not add to a read-only board', askedToAdd === 0 && roWithAdd.getData().nodes.length === 1);
ro.setReadOnly(false);
ro.select('k');
ro.nudge(40, 0);
check('the same board is editable once it is no longer read-only', ro.getData().nodes[0].x === 140);

// A write in flight is not a read-only document: it is a momentary lock, and the
// board is still writable afterwards.
ro.setLocked(true);
ro.nudge(40, 0);
check('a write in flight refuses edits', ro.getData().nodes[0].x === 140);
check('a lock is not read-only', ro.isReadOnly() === false);
ro.setLocked(false);
ro.nudge(40, 0);
check('the board is editable again when the write lands', ro.getData().nodes[0].x === 180);



// The board's own top-level fields, and edges written the standard way, have to survive
// the editor. A review found document metadata dropped on save, and a standard
// fromNode/toNode edge left dangling when the node it pointed at was deleted.
api.setData({
    canvas: '1.0',
    meta: { title: 'my custom board' },
    nodes: [
        { id: 'k1', type: 'text', x: 0, y: 0, width: 120, height: 60, text: 'One' },
        { id: 'k2', type: 'text', x: 300, y: 0, width: 120, height: 60, text: 'Two' }
    ],
    edges: [{ id: 'e1', fromNode: 'k1', toNode: 'k2' }]
});
check('document metadata survives loading', doc().meta && doc().meta.title === 'my custom board', JSON.stringify(doc()));
check('the canvas version key survives loading', doc().canvas === '1.0');
check('a standard edge is read', api.stats().edges === 1, `got ${api.stats().edges}`);

api.select('k1');
check('moving a node keeps the metadata', api.nudge(40, 0) && doc().meta?.title === 'my custom board', JSON.stringify(doc()));
check('the move is recorded', doc().nodes.find(n => n.id === 'k1').x !== 0);

api.removeNode('k1');
check('deleting a node takes the standard edge with it', api.stats().edges === 0, `got ${api.stats().edges}`);
check('no dangling edge is left to save', doc().edges.length === 0, JSON.stringify(doc().edges));
check('metadata survives the deletion too', doc().meta?.title === 'my custom board' && doc().canvas === '1.0');

// A node added by the editor keeps a document that still carries the file's fields.
api.addNode('text', 0, 0);
const shaped = doc();
check('an edited board still carries its top-level fields',
    shaped.meta?.title === 'my custom board' && shaped.canvas === '1.0', JSON.stringify(shaped));
check('nodes and edges are still arrays', Array.isArray(shaped.nodes) && Array.isArray(shaped.edges));

// ---------- UI review 2026-12-17: drags that leave the pane, undo, the handle ----------
// One fake canvas per scenario, so each block drives its own listeners.
function fakeCanvas() {
    const box = {};
    return {
        box,
        canvas: {
            getContext: () => ctx,
            addEventListener: (type, fn) => { box[type] = fn; },
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
            width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
        },
        fire(type, ev) { box[type]({ preventDefault: () => {}, ...ev }); }
    };
}

// A drag that wanders into the sidebar must not die halfway: the graph keeps
// tracking a drag that leaves its canvas on purpose, the canvas did not.
{
    const f = fakeCanvas();
    const view = CanvasView.create(f.canvas, { onChange: () => {} });
    view.setData({ nodes: [{ id: 'a', type: 'text', x: 100, y: 100, width: 120, height: 60, text: 'A' }], edges: [] });
    const cam = view.camera();
    const scr = (x, y) => ({ x: (x - cam.x) * cam.scale, y: (y - cam.y) * cam.scale });
    const start = scr(160, 130);
    f.fire('mousedown', { clientX: start.x, clientY: start.y });
    f.fire('mouseleave', {});                                    // the pointer wanders off the pane
    f.fire('mousemove', { clientX: start.x + 120, clientY: start.y });
    f.fire('mouseup', { clientX: start.x + 120, clientY: start.y });
    const moved = view.getData().nodes[0];
    check('a drag keeps going when the pointer leaves the pane',
        Math.abs(moved.x - (100 + 120 / cam.scale)) < 1, `x ${moved.x}, wanted ${100 + 120 / cam.scale}`);
}

// Delete on a canvas is instant and autosaved: one stray Backspace used to be
// unrecoverable. Ctrl+Z inside the canvas view brings the last removal back.
{
    const f = fakeCanvas();
    const seen = [];
    const view = CanvasView.create(f.canvas, { onChange: () => seen.push(1) });
    view.setData({
        nodes: [
            { id: 'a', type: 'text', x: 100, y: 100, width: 120, height: 60, text: 'A' },
            { id: 'b', type: 'text', x: 400, y: 300, width: 120, height: 60, text: 'B' }
        ],
        edges: [{ id: 'e1', fromId: 'a', toId: 'b' }]
    });
    view.select('a');
    f.fire('keydown', { key: 'Delete' });
    check('Delete removes the node', view.stats().nodes === 1 && view.stats().edges === 0,
        JSON.stringify(view.stats()));
    f.fire('keydown', { key: 'z', ctrlKey: true });
    const back = view.getData();
    check('Ctrl+Z brings the deleted node back', back.nodes.length === 2, JSON.stringify(back.nodes));
    check('Ctrl+Z brings its edges back too', back.edges.length === 1 && back.edges[0].id === 'e1',
        JSON.stringify(back.edges));
    check('the undo is reported like any other change', seen.length >= 2, `onChange x${seen.length}`);

    // An edge deletion is undoable as well: click the edge, Delete, Ctrl+Z.
    const cam = view.camera();   // setData fits the camera, so convert through it
    const mid = { x: (310 - cam.x) * cam.scale, y: (230 - cam.y) * cam.scale };
    f.fire('mousedown', { clientX: mid.x, clientY: mid.y });
    f.fire('mouseup', { clientX: mid.x, clientY: mid.y });
    check('the edge is selected for the probe', view.selectedEdge() === 'e1', `got ${view.selectedEdge()}`);
    f.fire('keydown', { key: 'Delete' });
    check('Delete removes the edge', view.stats().edges === 0, JSON.stringify(view.stats()));
    f.fire('keydown', { key: 'z', ctrlKey: true });
    check('Ctrl+Z brings the deleted edge back', view.stats().edges === 1, JSON.stringify(view.stats()));
    f.fire('keydown', { key: 'z', ctrlKey: true });
    check('a second Ctrl+Z has nothing left to take back', view.stats().edges === 1);
}

// The resize handle is hit-tested against the node's clamped box (2000px), but
// drawn at the raw corner: an imported node wider than the clamp painted a
// handle nothing could ever grab.
{
    const f = fakeCanvas();
    const view = CanvasView.create(f.canvas, { onChange: () => {} });
    view.setData({ nodes: [{ id: 'w', type: 'text', x: 0, y: 0, width: 2500, height: 60, text: 'Wide' }], edges: [] });
    view.fit();
    rects.length = 0;
    view.select('w');
    view.redraw();
    const cam = view.camera();
    const drawnCorner = { x: (2000 - cam.x) * cam.scale, y: (60 - cam.y) * cam.scale };
    const handles = rects.filter(r => r.w === 10 && r.h === 10);
    check('the resize handle is drawn where it can be grabbed',
        handles.some(r => Math.abs(r.x + 5 - drawnCorner.x) < 0.5 && Math.abs(r.y + 5 - drawnCorner.y) < 0.5),
        JSON.stringify({ handles, drawnCorner }));
}
// B96: a deletion belongs to the board it happened on. Loading another board
// must clear the delete-undo slot, or Ctrl+Z on board B pastes board A's card
// into B — and with its edge, B is stuck on a failed save.
{
    const f = fakeCanvas();
    const view = CanvasView.create(f.canvas, { onChange: () => {} });
    view.setData({
        nodes: [
            { id: 'a1', type: 'text', x: 0, y: 0, width: 120, height: 60, text: 'Alpha' },
            { id: 'a2', type: 'text', x: 300, y: 0, width: 120, height: 60, text: 'Beta' }
        ],
        edges: [{ id: 'e1', fromId: 'a1', toId: 'a2' }]
    });
    view.removeNode('a1');
    view.setData({ nodes: [{ id: 'b1', type: 'text', x: 0, y: 0, width: 120, height: 60, text: 'Gamma' }], edges: [] });
    f.fire('keydown', { ctrlKey: true, key: 'z' });
    const data = view.getData();
    check('B96: loading a board clears the delete-undo slot',
        data.nodes.length === 1 && data.nodes[0].id === 'b1' && data.edges.length === 0,
        JSON.stringify(data));
}
// ---------- B102: a far card keeps its place when it is dragged ----------
// The bug: drag, nudge and resize clamped coordinates to fixed limits, so a
// card at 20000,20000 dragged 5 px was saved at 8000,8000 and a 1500x1000
// card resized 3 px became 1200x900. The fix clamps the movement, not the
// coordinates: reading a board never clamped, so editing one must not either.
const farListeners = {};
const farCanvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { farListeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
};
const far = CanvasView.create(farCanvas, { onChange: () => {} });
const farFire = (type, ev) => farListeners[type]({ preventDefault: () => {}, ...ev });
const farScreen = (wx, wy) => {
    const c = far.camera();
    return { x: (wx - c.x) * c.scale, y: (wy - c.y) * c.scale };
};

far.setData({ nodes: [{ id: 'f', type: 'text', x: 20000, y: 20000, width: 240, height: 60, text: 'far' }], edges: [] });
const fcam = far.camera();
const fcenter = farScreen(20000 + 120, 20000 + 30);
farFire('mousedown', { clientX: fcenter.x, clientY: fcenter.y });
farFire('mousemove', { clientX: fcenter.x + 5, clientY: fcenter.y + 5 });
farFire('mouseup', { clientX: fcenter.x + 5, clientY: fcenter.y + 5 });
const movedFar = far.getData().nodes[0];
check('B102 a 5 px drag on a far card moves it 5 px, not to a clamp',
    Math.abs(movedFar.x - (20000 + 5 / fcam.scale)) < 0.01 && Math.abs(movedFar.y - (20000 + 5 / fcam.scale)) < 0.01,
    `got ${movedFar.x}, ${movedFar.y}`);

// A card already larger than the old maximum keeps growing when resized.
far.setData({ nodes: [{ id: 'g', type: 'text', x: 0, y: 0, width: 1500, height: 1000, text: 'big' }], edges: [] });
const gcam = far.camera();
far.select('g');
const gcorner = farScreen(1500, 1000);
farFire('mousedown', { clientX: gcorner.x, clientY: gcorner.y });
farFire('mousemove', { clientX: gcorner.x + 3, clientY: gcorner.y + 3 });
farFire('mouseup', { clientX: gcorner.x + 3, clientY: gcorner.y + 3 });
const grownFar = far.getData().nodes[0];
check('B102 resizing a 1500x1000 card by 3 px grows it, not shrinks it to a clamp',
    Math.abs(grownFar.width - (1500 + 3 / gcam.scale)) < 0.01 && Math.abs(grownFar.height - (1000 + 3 / gcam.scale)) < 0.01,
    `got ${grownFar.width}x${grownFar.height}`);

// The arrow-key nudge follows the same rule: movement, not coordinates.
far.setData({ nodes: [{ id: 'h', type: 'text', x: 20000, y: 20000, width: 240, height: 60, text: 'far' }], edges: [] });
far.select('h');
farFire('keydown', { key: 'ArrowRight', shiftKey: true });
check('B102 nudging a far card moves it one pixel, not to a clamp',
    far.getData().nodes[0].x === 20001, `got ${far.getData().nodes[0].x}`);

// The minimums still hold: a resize below the floor stops there.
far.setData({ nodes: [{ id: 'k', type: 'text', x: 0, y: 0, width: 100, height: 60, text: 'small' }], edges: [] });
far.select('k');
const kcorner = farScreen(100, 60);
farFire('mousedown', { clientX: kcorner.x, clientY: kcorner.y });
farFire('mousemove', { clientX: kcorner.x - 500, clientY: kcorner.y - 500 });
farFire('mouseup', { clientX: kcorner.x - 500, clientY: kcorner.y - 500 });
const shrunk = far.getData().nodes[0];
check('B102 a resize below the minimum stops at the minimum',
    shrunk.width === 60 && shrunk.height === 30, `got ${shrunk.width}x${shrunk.height}`);

// ---------- B102 follow-up: the grid dots stay visible ----------
// Hiro's manual test: the dots "blend in too well with the rest of the board".
// The grid is painted right after the background, so in the default theme it
// is the first rgba colour draw() uses; its alpha has to clear a visibility
// floor. The void and light palettes live in qol.js and are scanned below.
painted.length = 0;
api.setTheme({});
const gridPainted = painted.find((c) => /^rgba\(/.test(c));
const gridAlpha = gridPainted ? parseFloat(gridPainted.split(',').pop()) : 0;
check('B102 the default grid dots clear the visibility floor', gridAlpha >= 0.15,
    `grid alpha ${gridAlpha}`);

const qolSrc = readFileSync(fileURLToPath(new URL('../src/qol.js', import.meta.url)), 'utf8');
const palBlock = (qolSrc.match(/const CANVAS_PALETTES = \{[\s\S]*?\n\};/) || [''])[0];
const paletteAlpha = (name) => {
    const at = palBlock.indexOf(name + ':');
    if (at < 0) return -1;
    const m = palBlock.slice(at).match(/grid: 'rgba\(\d+, \d+, \d+, ([\d.]+)\)'/);
    return m ? parseFloat(m[1]) : -1;
};
check('B102 the void palette grid clears the visibility floor', paletteAlpha('void') >= 0.15,
    `alpha ${paletteAlpha('void')}`);
check('B102 the light palette grid clears the visibility floor', paletteAlpha('light') >= 0.15,
    `alpha ${paletteAlpha('light')}`);
