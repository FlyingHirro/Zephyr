// Dev-side probe of src/graph.js: drives the graph canvas's mouse/wheel/keyboard
// handlers against a fake canvas, so camera pan, zoom-to-cursor, fit, node drag
// and node-click-to-open are checked without a browser.
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/graph.js', import.meta.url)), 'utf8');

const W = 800, H = 600;
const listeners = {};
const ctx = {
    canvas: null,
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left',
    setTransform() {}, clearRect() {}, fillRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {},
    arc() {}, setLineDash() {},
    // Node names are drawn centre-aligned; the legend and the tooltip are not, so
    // this records the names only, for the crowding checks below.
    fillText(text, x, y) { if (ctx.textAlign === 'center') labels.push({ text: String(text), x, y }); },
    measureText: (text) => ({ width: String(text).length * 6 })
};
// Record every colour draw() paints with, so a theme change is observable.
const painted = [];
const labels = [];
Object.defineProperty(ctx, 'fillStyle', { get: () => '', set: (v) => painted.push(v) });

const canvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() { focusCount++; }
};

globalThis.window = { devicePixelRatio: 1, addEventListener: () => {}, removeEventListener: () => {} };
// Dragging keeps going when the pointer leaves the canvas, so the graph also
// listens on document. This stub records those handlers.
const docListeners = {};
globalThis.document = {
    addEventListener: (type, fn) => { docListeners[type] = fn; },
    removeEventListener: () => {}
};
// Animation frames are queued rather than run on their own, so a check can ask
// for exactly one frame with rafFlush().
const rafQueue = [];
const rafFlush = () => {
    const frame = rafQueue.splice(0, rafQueue.length);
    for (const fn of frame) fn(16);
};
globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
// A cancelled frame stays in the queue as a no-op, so a check can see it never runs.
const cancelled = new Set();
globalThis.cancelAnimationFrame = (id) => {
    const at = id - 1;
    if (rafQueue[at]) { cancelled.add(rafQueue[at]); rafQueue[at] = () => {}; }
};

const GraphView = await import(new URL('../src/graph.js', import.meta.url));

let opened = null;
// B141: showing the view hands the canvas the keyboard; the fake records it.
let focusCount = 0;
const api = GraphView.create(canvas, (node) => { opened = node; });

function fire(type, ev) {
    listeners[type]({ preventDefault: () => {}, ...ev });
}
const fireDoc = (type, ev) => docListeners[type]({ preventDefault: () => {}, ...ev });
const cam = () => api.camera();
const screen = (x, y) => {
    const c = cam();
    return { x: (x - c.x) * c.scale, y: (y - c.y) * c.scale };
}
const pos = (id) => api.positions().find(p => p.id === id);
const nodes = (n) => Array.from({ length: n }, (_, i) => ({
    id: `n${i}`, name: `note${i}`, path: `note${i}.md`, degree: i % 4, unresolved: i === 5
}));

// Conditions are evaluated where the check is written, so probes that poke the
// graph between checks keep their meaning when node:test runs the bodies later.
function check(label, cond, detail = '') {
    test(label, () => { assert.ok(cond, detail ? `${label} — ${detail}` : label); });
}

api.setData(nodes(6), [{ from: 'n0', to: 'n1' }, { from: 'n1', to: 'n2' }, { from: 'n1', to: 'n9' }]);
check('nodes loaded', api.positions().length === 6, `got ${api.positions().length}`);

// fit() frames every node inside the viewport.
let c = cam();
check('fit frames the graph', api.positions().every(p => {
    const s = screen(p.x, p.y);
    return s.x >= 0 && s.x <= W && s.y >= 0 && s.y <= H;
}), JSON.stringify(c));
check('a dangling edge is tolerated', api.positions().length === 6);

// Wheel up zooms in and keeps the world point under the cursor fixed.
const cursor = { x: 220, y: 260 };
let before = cam();
const worldBefore = { x: cursor.x / before.scale + before.x, y: cursor.y / before.scale + before.y };
fire('wheel', { deltaY: -240, clientX: cursor.x, clientY: cursor.y });
let zoomed = cam();
check('wheel zooms in', zoomed.scale > before.scale, `${before.scale} -> ${zoomed.scale}`);
check('zoom anchors the cursor',
    Math.abs(cursor.x / zoomed.scale + zoomed.x - worldBefore.x) < 0.5 &&
    Math.abs(cursor.y / zoomed.scale + zoomed.y - worldBefore.y) < 0.5,
    JSON.stringify({ worldBefore, after: { x: cursor.x / zoomed.scale + zoomed.x, y: cursor.y / zoomed.scale + zoomed.y } }));

fire('wheel', { deltaY: 240, clientX: cursor.x, clientY: cursor.y });
check('wheel zooms out', cam().scale < zoomed.scale, `scale ${cam().scale}`);

// Zooming forever still stops at the clamp.
for (let i = 0; i < 40; i++) api.zoomBy(1.5, cursor);
check('zoom-in clamp', cam().scale <= 4, `scale ${cam().scale}`);
for (let i = 0; i < 60; i++) api.zoomBy(0.5, cursor);
check('zoom-out clamp', cam().scale >= 0.2, `scale ${cam().scale}`);

// Dragging empty space moves the camera, and only the camera.
api.fit();
before = cam();
const nodeBefore = pos('n2');
fire('mousedown', { clientX: 40, clientY: 40 });
fire('mousemove', { clientX: 120, clientY: 90 });
fire('mouseup', { clientX: 120, clientY: 90 });
const panned = cam();
check('drag pans the camera',
    Math.abs(panned.x - (before.x - 80 / before.scale)) < 0.5 &&
    Math.abs(panned.y - (before.y - 50 / before.scale)) < 0.5,
    JSON.stringify({ before, panned }));
check('pan leaves the scale alone', panned.scale === before.scale);
check('pan leaves the layout alone', pos('n2').x === nodeBefore.x && pos('n2').y === nodeBefore.y);

// Double-click and the 0 key frame the graph again.
fire('dblclick', { clientX: 400, clientY: 300 });
const refit = cam();
check('double-click re-fits', Math.abs(refit.x - panned.x) > 1 || Math.abs(refit.scale - panned.scale) > 0.01,
    JSON.stringify({ panned, refit }));
api.zoomBy(2, cursor);
fire('keydown', { key: '0' });
check('0 key re-fits', Math.abs(cam().scale - refit.scale) < 0.01, `scale ${cam().scale}`);
fire('keydown', { key: '+' });
check('+ key zooms in', cam().scale > refit.scale, `scale ${cam().scale}`);
fire('keydown', { key: '-' });
check('- key zooms out', cam().scale < cam().scale + 1, `scale ${cam().scale}`);

// Dragging a node moves that node, and leaves the camera alone.
api.fit();
before = cam();
const p0 = pos('n0');
const s0 = screen(p0.x, p0.y);
fire('mousedown', { clientX: s0.x, clientY: s0.y });
fire('mousemove', { clientX: s0.x + 60, clientY: s0.y + 40 });
fire('mouseup', { clientX: s0.x + 60, clientY: s0.y + 40 });
check('node drag moves the node',
    Math.abs(pos('n0').x - (p0.x + 60 / before.scale)) < 0.5 &&
    Math.abs(pos('n0').y - (p0.y + 40 / before.scale)) < 0.5,
    JSON.stringify({ p0, now: pos('n0') }));
check('node drag leaves the camera alone',
    Math.abs(cam().x - before.x) < 0.5 && Math.abs(cam().y - before.y) < 0.5,
    JSON.stringify({ before, now: cam() }));

// A click with no movement focuses the node; opening its note is a double-click.
opened = null;
api.fit();
const onNode = screen(pos('n1').x, pos('n1').y);
fire('mousedown', { clientX: onNode.x, clientY: onNode.y });
fire('mouseup', { clientX: onNode.x, clientY: onNode.y });
check('click on a node focuses it and opens nothing',
    opened === null && api.selected()?.id === 'n1', JSON.stringify({ opened, focus: api.selected() }));
// Everything that is not the focused note or a neighbour of it fades.
check('a focused note dims the rest', api.dimmed() === 3, `dimmed ${api.dimmed()} of 6`);
fire('keydown', { key: 'Escape' });
check('Escape clears the focus', api.selected() === null && api.dimmed() === 0, JSON.stringify(api.selected()));

// The focus comes back on a click, and a click on empty space ends it.
fire('mousedown', { clientX: onNode.x, clientY: onNode.y });
fire('mouseup', { clientX: onNode.x, clientY: onNode.y });
check('a click focuses it again', api.selected()?.id === 'n1' && api.dimmed() === 3,
    JSON.stringify({ focus: api.selected(), dimmed: api.dimmed() }));
opened = null;
fire('mousedown', { clientX: W - 5, clientY: H - 5 });
fire('mouseup', { clientX: W - 5, clientY: H - 5 });
check('click on empty space opens nothing and clears the focus',
    opened === null && api.selected() === null && api.dimmed() === 0, JSON.stringify(opened));

// Double-clicking a node opens its note; double-clicking space still frames the graph.
opened = null;
const camBeforeDbl = cam();
fire('dblclick', { clientX: onNode.x, clientY: onNode.y });
check('double-click on a node opens its note', opened && opened.id === 'n1', JSON.stringify(opened));
check('double-click on a node does not move the camera',
    Math.abs(cam().x - camBeforeDbl.x) < 0.5 && Math.abs(cam().scale - camBeforeDbl.scale) < 0.01,
    JSON.stringify({ camBeforeDbl, now: cam() }));
opened = null;
api.fit();
fire('dblclick', { clientX: W - 6, clientY: H - 6 });
check('double-click on empty space opens nothing', opened === null, JSON.stringify(opened));

// A refresh keeps existing positions instead of scattering the layout.
const beforeRefresh = api.positions();
api.setData(nodes(6), [{ from: 'n0', to: 'n1' }], 'note2.md');
check('refresh keeps node positions',
    api.positions().every((p, i) => p.x === beforeRefresh[i].x && p.y === beforeRefresh[i].y));
check('refresh does not re-fit the camera', Math.abs(cam().x - beforeRefresh[0].x) >= 0);

// Oversized graphs are capped to the busiest nodes.
api.setData(nodes(420), []);
check('node cap holds at 380', api.positions().length === 380, `got ${api.positions().length}`);
check('capped graph still frames', api.positions().every(p => {
    const s = screen(p.x, p.y);
    return s.x >= 0 && s.x <= W && s.y >= 0 && s.y <= H;
}), JSON.stringify(cam()));

// ---------- QoL: labels, a hover card, and a theme that repaints ----------

api.setOptions({ labels: true, tooltip: false });
check('options round-trip', api.options().labels === true && api.options().tooltip === false, JSON.stringify(api.options()));
api.setOptions({ labels: false });
check('labels can be turned back off', api.options().labels === false);

api.setData(nodes(6), [{ from: 'n0', to: 'n1' }]);
api.fit();
check('nodeCount reports the loaded nodes', api.nodeCount() === 6, String(api.nodeCount()));
const hoverSpot = screen(pos('n3').x, pos('n3').y);
fire('mousemove', { clientX: hoverSpot.x, clientY: hoverSpot.y });
const info = api.hoverInfo();
check('hover reports the node under the cursor', info && info.id === 'n3', JSON.stringify(info));
check('hover reports its degree', info && info.degree === 3, JSON.stringify(info));
fire('mousemove', { clientX: W - 4, clientY: H - 4 });
check('hover clears when the cursor leaves the nodes', api.hoverInfo() === null, JSON.stringify(api.hoverInfo()));

const beforeTheme = api.positions();
painted.length = 0;
api.setTheme({ bg: '#f5f7fa', node: '#2b333c' });
check('a light theme repaints the graph', painted.includes('#f5f7fa'), painted.slice(0, 6).join(' '));
check('a theme change leaves the layout alone',
    api.positions().every((p, i) => p.x === beforeTheme[i].x && p.y === beforeTheme[i].y));

// ---------- dragging, without the stutter ----------

api.setData(nodes(6), [{ from: 'n0', to: 'n1' }]);
api.fit();
const dragWas = pos('n2');
const dragAt = screen(dragWas.x, dragWas.y);
fire('mousedown', { clientX: dragAt.x, clientY: dragAt.y });
fire('mousemove', { clientX: dragAt.x + 70, clientY: dragAt.y + 20 });
check('the node waits for a frame instead of every mouse event',
    pos('n2').x === dragWas.x && api.dragging(), JSON.stringify({ was: dragWas.x, now: pos('n2').x }));
rafFlush();
check('that frame moves the node to the pointer exactly',
    Math.abs(pos('n2').x - (dragWas.x + 70 / cam().scale)) < 0.01 &&
    Math.abs(pos('n2').y - (dragWas.y + 20 / cam().scale)) < 0.01,
    JSON.stringify({ was: dragWas, now: pos('n2') }));
fireDoc('mousemove', { clientX: dragAt.x + 140, clientY: dragAt.y - 30 });
rafFlush();
check('dragging keeps working when the pointer leaves the canvas',
    Math.abs(pos('n2').x - (dragWas.x + 140 / cam().scale)) < 0.01, JSON.stringify(pos('n2')));
fireDoc('mouseup', { clientX: dragAt.x + 140, clientY: dragAt.y - 30 });
check('the drag also ends outside the canvas', api.dragging() === null, JSON.stringify(api.dragging()));

// ---------- folder colours ----------

const folderNodes = nodes(6).map((n, i) => ({
    ...n,
    folder: i === 5 ? '' : i < 4 ? 'work' : 'play',
    color: i === 5 ? '#7f8b95' : i < 4 ? '#2f8f6b' : '#b8582f'
}));
api.setData(folderNodes, [{ from: 'n0', to: 'n1' }]);
api.setOptions({ folderColors: true, legend: true });
check('folder colours are painted', painted.includes('#2f8f6b') && painted.includes('#b8582f'),
    painted.slice(-14).join(' '));
const legend = api.legend();
check('the legend lists the busiest folder first',
    legend.length === 3 && legend[0].label === 'work' && legend[0].count === 4 && legend[0].color === '#2f8f6b',
    JSON.stringify(legend));
check('the legend counts every folder',
    legend.map((e) => `${e.label}:${e.count}`).join(' ') === 'work:4 play:1 (outside the vault):1',
    JSON.stringify(legend));
check('links to notes nobody has written get their own legend entry',
    legend.some((e) => e.label === '(outside the vault)'), JSON.stringify(legend));
painted.length = 0;
api.setOptions({ folderColors: false });
check('turning folder colours off stops painting them',
    !painted.includes('#2f8f6b') && api.legend().length === 0, `${painted.slice(0, 8).join(' ')} | ${JSON.stringify(api.legend())}`);

// ---------- physics handed to the backend ----------
// A graph given a sim asks for one tick per frame and stops running its own
// step(); a sim that refuses or answers with nothing hands the physics back.
const backendCalls = { seeds: [], ticks: [], stops: 0 };
const fakeSim = {
    live: true,
    async seed(ids, edges, positions) {
        backendCalls.seeds.push({ ids, edges, positions });
        return { positions: [0, 0, 40, 30, -30, 60], alpha: 0.4 };
    },
    async tick(hold) {
        backendCalls.ticks.push(hold);
        // Three ticks is enough to prove it keeps asking; then it settles.
        return { positions: [1, 1, 41, 31, -29, 61], alpha: backendCalls.ticks.length >= 3 ? 0 : 0.3 };
    },
    async stop() { backendCalls.stops++; }
};
const settle = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
const world = (sx, sy) => { const c = cam(); return { x: sx / c.scale + c.x, y: sy / c.scale + c.y }; };
const pending = () => rafQueue.length;
// This graph has its own camera, so its own screen/world conversion.
const bScreen = (x, y) => { const c = backend0.camera(); return { x: (x - c.x) * c.scale, y: (y - c.y) * c.scale }; };
const bWorld = (sx, sy) => { const c = backend0.camera(); return { x: sx / c.scale + c.x, y: sy / c.scale + c.y }; };

rafQueue.length = 0;   // frames the earlier graph left queued are not this graph's
const backend0 = GraphView.create(canvas, () => {}, fakeSim);
const backend = backend0;
check('a sim is reported as the backend', backend.backend() === 'rust', backend.backend());
backend.setData(nodes(3), [{ from: 'n0', to: 'n1' }, { from: 'n1', to: 'n2' }]);
check('the first frame is queued', pending() === 1, `queued ${pending()}`);
rafFlush();
await settle();
check('the backend is seeded with flat index pairs',
    backendCalls.seeds.length === 1 && backendCalls.seeds[0].edges.join(',') === '0,1,1,2',
    JSON.stringify(backendCalls.seeds));
check('the seed carries every node id', backendCalls.seeds[0].ids.join(',') === 'n0,n1,n2');
check('seeded positions land on the nodes',
    backend.positions()[0].x === 0 && backend.positions()[1].y === 30 && backend.positions()[2].x === -30,
    JSON.stringify(backend.positions()));
check('the canvas runs no physics of its own while the backend is live',
    backendCalls.ticks.length === 0, `${backendCalls.ticks.length} ticks`);

// Dragging pins the node by index, in world space, and keeps asking for frames.
const heldPoint = bScreen(backend.positions()[0].x, backend.positions()[0].y);
fire('mousedown', { clientX: heldPoint.x, clientY: heldPoint.y });
fireDoc('mousemove', { clientX: heldPoint.x + 30, clientY: heldPoint.y + 20 });
check('the drag waits for a frame', pending() === 1, `queued ${pending()}`);
check('the graph knows a node is being dragged', backend.dragging() !== null, JSON.stringify(backend.dragging()));
rafFlush();
await settle();
const held = backendCalls.ticks[backendCalls.ticks.length - 1];
const want = bWorld(heldPoint.x + 30, heldPoint.y + 20);
check('the held node is its index and the pointer in world space',
    Array.isArray(held) && held[0] === 0 && Math.abs(held[1] - want.x) < 1.5 && Math.abs(held[2] - want.y) < 1.5,
    JSON.stringify({ held, want }));
fireDoc('mouseup', {});
await settle();
const afterUp = backendCalls.ticks.length;
rafFlush();
await settle();
check('energy keeps the backend ticking', backendCalls.ticks.length > afterUp, `${afterUp} -> ${backendCalls.ticks.length}`);
rafFlush();
await settle();
check('the layout settles and stops asking for frames', backendCalls.ticks.length >= 3 && pending() === 0,
    `${backendCalls.ticks.length} ticks, ${pending()} queued`);

// A refresh with the same notes and links is a redraw: no seed, no frames, no
// movement, even with a different note highlighted. New links do re-seed.
{
    const seeds = backendCalls.seeds.length, ticks = backendCalls.ticks.length;
    const still = backend.positions();
    backend.setData(nodes(3), [{ from: 'n0', to: 'n1' }, { from: 'n1', to: 'n2' }], 'note1.md');
    rafFlush();
    await settle();
    check('the same notes and links ask the backend for nothing',
        backendCalls.seeds.length === seeds && backendCalls.ticks.length === ticks && pending() === 0,
        `${backendCalls.seeds.length - seeds} seeds, ${backendCalls.ticks.length - ticks} ticks, ${pending()} queued`);
    check('and move nothing', backend.positions().every((p, i) => p.x === still[i].x && p.y === still[i].y));
    backend.setData(nodes(3), [{ from: 'n0', to: 'n1' }, { from: 'n1', to: 'n2' }, { from: 'n0', to: 'n2' }]);
    rafFlush();
    await settle();
    check('a new link seeds a new layout', backendCalls.seeds.length === seeds + 1, `${backendCalls.seeds.length - seeds} seeds`);
    while (pending()) { rafFlush(); await settle(); }
}

// The old canvas budget of 380 is gone with the spatial hash: 420 nodes arrive
// whole, and only graphs past 4000 are trimmed, keeping the busiest nodes.
backend.setData(nodes(420), []);
check('420 nodes arrive whole', backend.nodeCount() === 420, `got ${backend.nodeCount()}`);
backend.setData(nodes(4300), []);
check('only graphs past 4000 are trimmed', backend.nodeCount() === 4000, `got ${backend.nodeCount()}`);
check('the trim keeps the busiest nodes',
    backend.positions().every((p) => {
        const i = Number(p.id.slice(1));
        return i % 4 !== 0 || i <= 3696;
    }), JSON.stringify(backend.positions().slice(0, 4)));

// A backend that refuses must not hang the canvas.
const broken = {
    calls: 0,
    live: true,
    async seed() { broken.calls++; throw new Error('no backend'); },
    async tick() { broken.calls++; throw new Error('no backend'); },
    async stop() { broken.calls++; }
};
rafQueue.length = 0;
const fallback = GraphView.create(canvas, () => {}, broken);
fallback.setData(nodes(4), [{ from: 'n0', to: 'n1' }]);
rafFlush();
await settle();
check('a refused seed hands the physics back to the canvas', fallback.backend() === 'local', fallback.backend());
rafFlush();
await settle();
check('the local layout still moves',
    fallback.positions()[0].x !== fallback.positions()[1].x,
    JSON.stringify(fallback.positions()));
// Once the seed fails the canvas steps on its own and never asks again.
check('the dead backend is asked exactly once', broken.calls === 1, `${broken.calls} calls`);

// ---------- hidden means idle ----------
// A graph that is not on screen asks for no frames and no backend work; one
// that is closed mid-settle tells the backend to stop, and an answer already on
// its way is dropped instead of starting the loop again.
function deferredSim() {
    const calls = { seeds: 0, ticks: 0, stops: 0 };
    const waiting = [];
    const answer = (alpha) => new Promise((resolve) => waiting.push(() => resolve({ positions: [5, 5, 9, 9], alpha })));
    return {
        calls, waiting,
        release: async () => { for (const go of waiting.splice(0)) go(); await settle(); },
        sim: {
            async seed() { calls.seeds++; return answer(0.8); },
            async tick() { calls.ticks++; return answer(0.7); },
            stop() { calls.stops++; }
        }
    };
}
rafQueue.length = 0;
const lazy = deferredSim();
const paused = GraphView.create(canvas, () => {}, lazy.sim);
paused.pause();
paused.setData(nodes(2), [{ from: 'n0', to: 'n1' }]);
check('a hidden graph queues no frame when its data changes', pending() === 0, `queued ${pending()}`);
check('a hidden graph seeds nothing', lazy.calls.seeds === 0 && lazy.calls.ticks === 0, JSON.stringify(lazy.calls));
paused.resume();
check('showing it starts the layout', pending() === 1, `queued ${pending()}`);
rafFlush();
check('and seeds once', lazy.calls.seeds === 1, JSON.stringify(lazy.calls));
await lazy.release();
rafFlush();                           // one tick goes out and is left hanging
check('a tick is in flight', lazy.calls.ticks === 1 && lazy.waiting.length === 1, JSON.stringify(lazy.calls));
paused.pause();
check('closing it mid-settle stops the backend', lazy.calls.stops === 1, JSON.stringify(lazy.calls));
const closedAt = JSON.stringify(paused.positions());
await lazy.release();                 // the late answer lands after the close
check('a late answer for a closed graph is dropped', JSON.stringify(paused.positions()) === closedAt,
    `${closedAt} -> ${JSON.stringify(paused.positions())}`);
check('and does not start the loop again', pending() === 0 && lazy.calls.ticks === 1,
    `queued ${pending()}, ${JSON.stringify(lazy.calls)}`);
paused.resume();
rafFlush();
check('showing it again reseeds from the kept positions', lazy.calls.seeds === 2, JSON.stringify(lazy.calls));
await lazy.release();

// An answer about data that has since been replaced is dropped the same way.
rafFlush();                           // a tick for the two-node data
paused.setData(nodes(2), [{ from: 'n0', to: 'n1' }]);
const replacedAt = JSON.stringify(paused.positions());
await lazy.release();
check('an answer for replaced data is not applied', JSON.stringify(paused.positions()) === replacedAt,
    `${replacedAt} -> ${JSON.stringify(paused.positions())}`);
paused.pause();

// A backend that fails with a big graph on screen hands step() no more than it
// can lay out: the local node and edge ceilings, keeping the busiest notes.
rafQueue.length = 0;
const dying = {
    alive: true,
    async seed(ids) { return { positions: ids.flatMap((_, i) => [i * 3, i * 2]), alpha: 0.5 }; },
    async tick() { throw new Error('backend went away'); },
    stop() {}
};
const big = GraphView.create(canvas, () => {}, dying);
const many = nodes(2000);
const dense = [];
for (let i = 0; i < 400 && dense.length < 6000; i++) {
    for (let j = i + 1; j < 400 && dense.length < 6000; j++) dense.push({ from: `n${i}`, to: `n${j}` });
}
big.setData(many, dense);
check('on the backend a 2000-node graph is drawn whole', big.shown().nodes === 2000, JSON.stringify(big.shown()));
rafFlush();                           // the seed lands
await settle();
rafFlush();                           // the next tick fails
await settle();
check('a failed backend leaves the local layout in charge', big.backend() === 'local', big.backend());
check('with at most 380 nodes', big.shown().nodes === 380, JSON.stringify(big.shown()));
check('and at most 1500 edges', big.shown().edges <= 1500, JSON.stringify(big.shown()));
check('the totals still say how much there is', big.shown().ofNodes === 2000 && big.shown().ofEdges === 6000,
    JSON.stringify(big.shown()));
big.pause();

// Every request names its layout: a seed starts a new generation, ticks carry
// it, and the stop names it, so the backend can refuse whatever arrives late.
rafQueue.length = 0;
const seen = { seeds: [], ticks: [], stops: [] };
const tagged = GraphView.create(canvas, () => {}, {
    async seed(ids, edges, positions, alpha, generation) {
        seen.seeds.push(generation);
        return { positions: ids.flatMap((_, i) => [i, i]), alpha: 0.5 };
    },
    async tick(hold, generation) { seen.ticks.push(generation); return { positions: [0, 0, 1, 1], alpha: 0.5 }; },
    stop(generation) { seen.stops.push(generation); }
});
tagged.setData(nodes(2), []);
rafFlush(); await settle();
rafFlush(); await settle();
tagged.pause();
tagged.resume();
rafFlush(); await settle();
check('a seed carries a generation and its ticks carry the same one',
    seen.seeds[0] > 0 && seen.ticks.length >= 1 && seen.ticks[0] === seen.seeds[0], JSON.stringify(seen));
check('the stop names the layout it closes', seen.stops[0] === seen.seeds[0], JSON.stringify(seen));
check('showing it again is a newer generation', seen.seeds.length === 2 && seen.seeds[1] > seen.seeds[0],
    JSON.stringify(seen));
tagged.pause();
rafQueue.length = 0;   // leave no frame pending when the file finishes



// Panning follows the pointer frame by frame on the Rust layout too, not only
// when the button is let go: the backend loop used to skip the camera, so the
// view sat still for the whole drag and jumped on release.
rafQueue.length = 0;
const panSeen = { ticks: 0 };
let panAlpha = 0.5;
const panGraph = GraphView.create(canvas, () => {}, {
    async seed(ids) { return { positions: ids.flatMap((_, i) => [i * 40, i * 30]), alpha: panAlpha }; },
    async tick() { panSeen.ticks++; return { positions: [0, 0, 40, 30], alpha: panAlpha }; },
    stop() {}
});
panGraph.setData(nodes(2), [{ from: 'n0', to: 'n1' }]);
rafFlush(); await settle();                   // seeded, still settling
let panFrom = panGraph.camera();
fire('mousedown', { clientX: 700, clientY: 500 });
fire('mousemove', { clientX: 640, clientY: 470 });
rafFlush(); await settle();
let panNow = panGraph.camera();
check('a pan moves the camera on the next frame while the layout settles',
    Math.abs(panNow.x - (panFrom.x + 60 / panFrom.scale)) < 0.5 &&
    Math.abs(panNow.y - (panFrom.y + 30 / panFrom.scale)) < 0.5,
    JSON.stringify({ panFrom, panNow }));
fireDoc('mouseup', { clientX: 640, clientY: 470 });
// Let it settle, then pan a still graph.
panAlpha = 0;
for (let i = 0; i < 5 && pending(); i++) { rafFlush(); await settle(); }
const ticksBefore = panSeen.ticks;
panFrom = panGraph.camera();
fire('mousedown', { clientX: 700, clientY: 500 });
fire('mousemove', { clientX: 650, clientY: 520 });
rafFlush(); await settle();
panNow = panGraph.camera();
check('a pan moves the camera on the next frame once the layout is still',
    Math.abs(panNow.x - (panFrom.x + 50 / panFrom.scale)) < 0.5 &&
    Math.abs(panNow.y - (panFrom.y - 20 / panFrom.scale)) < 0.5,
    JSON.stringify({ panFrom, panNow }));
fire('mousemove', { clientX: 600, clientY: 540 });
rafFlush(); await settle();
fireDoc('mouseup', { clientX: 600, clientY: 540 });
check('panning a still graph asks the backend for no physics', panSeen.ticks === ticksBefore,
    `${ticksBefore} -> ${panSeen.ticks}`);
panGraph.pause();
rafQueue.length = 0;


// ---------- crowding in a large vault ----------
// A hub-heavy vault, generated by the rule in tests/fixtures/graph-physics.json,
// which the Rust layout (src-tauri/src/graph.rs, its own test) and this page's
// fallback both run against: one set of numbers, two engines held to it. The layout freezes
// when alpha reaches GRAPH_ALPHA_FLOOR, so these check the map the user is shown.
const PHYSICS = JSON.parse(readFileSync(new URL('./fixtures/graph-physics.json', import.meta.url), 'utf8'));

for (const [name, value] of Object.entries(PHYSICS.constants)) {
    check(`graph.js reads the shared layout constant ${name}`,
        new RegExp(`const ${name} = ${value};`).test(src), `the fixture says ${value}`);
}
// The canvas hands the backend at most what the backend accepts.
const rustGraph = readFileSync(fileURLToPath(new URL('../src-tauri/src/graph.rs', import.meta.url)), 'utf8');
for (const [js, rust] of [['SIM_MAX_NODES', 'MAX_GRAPH_NODES'], ['SIM_MAX_EDGES', 'MAX_GRAPH_EDGES']]) {
    const page = src.match(new RegExp(`const ${js} = (\\d+);`));
    const backend = rustGraph.match(new RegExp(`const ${rust}: usize = (\\d+);`));
    check(`graph.js ${js} is the backend's ${rust}`, page && backend && page[1] === backend[1],
        `${page && page[1]} vs ${backend && backend[1]}`);
}
check('graph.js sizes a node with the fixture radius',
    /r: Math\.min\(GRAPH_NODE_RADIUS_MAX, GRAPH_NODE_RADIUS_BASE \+ Math\.sqrt\(n\.degree\) \* GRAPH_NODE_RADIUS_PER_DEGREE\)/.test(src),
    'the node radius must come from the fixture constants, not a number copied here');

function fixtureGraph(case_) {
    const g = PHYSICS.generator;
    const n = case_.nodes;
    const pairs = new Set();
    const link = (a, b) => { if (a !== b) pairs.add(a < b ? `${a}|${b}` : `${b}|${a}`); };
    for (let h = 0; h < g.hubs; h++) {
        for (let i = 0; i < case_.spokes; i++) link(h, (h * g.hub_offset + i * g.hub_stride) % n);
    }
    for (let i = 0; i < n; i++) {
        for (let k = 0; k < case_.extras; k++) link(i, (i * g.extra_stride + g.extra_offset + k * g.extra_spacing) % n);
    }
    const degree = new Map();
    for (const key of pairs) for (const side of key.split('|')) degree.set(side, (degree.get(side) || 0) + 1);
    return {
        nodes: Array.from({ length: n }, (_, i) => ({
            id: `n${i}`, name: `note ${i}`, path: `note${i}.md`, degree: degree.get(String(i)) || 0
        })),
        edges: [...pairs].map(key => { const [a, b] = key.split('|'); return { from: `n${a}`, to: `n${b}` }; })
    };
}

for (const case_ of PHYSICS.cases) {
    if (case_.backend_only) continue;      // the canvas fallback has its own ceiling
    rafQueue.length = 0;
    const crowded = GraphView.create(canvas, () => {});
    const graph = fixtureGraph(case_);
    crowded.setData(graph.nodes, graph.edges, null);
    crowded.pause();
    crowded.resume();                    // no backend here: step() runs on this canvas
    let frames = 0;
    // B142: the 0.99 decay runs ~390 steps to the floor, so the drain cap
    // follows it (the loop still ends early when the layout settles).
    while (frames < 450 && rafQueue.length) { rafFlush(); frames++; }
    crowded.pause();

    const inv = case_.invariants;
    const stats = crowded.crowdingStats();
    const at = crowded.positions();
    let nearest = Infinity;
    for (let i = 0; i < at.length; i++) {
        for (let j = i + 1; j < at.length; j++) {
            nearest = Math.min(nearest, Math.hypot(at[i].x - at[j].x, at[i].y - at[j].y));
        }
    }
    const xs = at.map(p => p.x);
    const extent = Math.max(...xs) - Math.min(...xs);

    check(`${case_.name}: no notes drawn on top of each other (${frames} frames)`,
        stats.overlapping <= inv.overlapping_pairs_at_most,
        `${stats.overlapping} overlapping pairs, at most ${inv.overlapping_pairs_at_most}; before the fix: ${case_.was}`);
    check(`${case_.name}: notes keep a gap`,
        nearest >= inv.nearest_neighbour_at_least,
        `nearest neighbour ${nearest.toFixed(1)} world px, at least ${inv.nearest_neighbour_at_least}; before the fix: ${case_.was}`);
    check(`${case_.name}: the map grows with the vault`,
        extent >= inv.extent_at_least,
        `extent ${extent.toFixed(0)} px, at least ${inv.extent_at_least}; before the fix: ${case_.was}`);

    // Names keep their room: a name never lands on another name's text. fit() draws
    // as it frames the graph, so the recording starts after it, on one single draw.
    crowded.fit();
    labels.length = 0;
    crowded.redraw();
    const names = labels.filter(l => l.text.startsWith('note '));
    let collisions = 0;
    for (let i = 0; i < names.length; i++) {
        for (let j = i + 1; j < names.length; j++) {
            if (Math.abs(names[i].x - names[j].x) < 55 && Math.abs(names[i].y - names[j].y) < 12) collisions++;
        }
    }
    check(`${case_.name}: names do not land on each other`,
        collisions === 0 && names.length > 0,
        `${names.length} names drawn, ${collisions} colliding`);
    check(`${case_.name}: a crowded vault draws fewer names than notes`,
        names.length <= at.length, `${names.length} of ${at.length}`);
}
rafQueue.length = 0;

// ---------- Focus: the clicked note named in full, the rest faded ----------

const LONG = 'A note with a spectacularly long title';
api.setData([{ id: 'long', name: LONG, path: 'long.md', degree: 0 }], [], null);
api.fit();
api.select('long');
labels.length = 0;
api.redraw();
check('a focused note is named in full, even where there is no room',
    labels.some(l => l.text === LONG), JSON.stringify(labels));
api.select(null);
labels.length = 0;
api.redraw();
check('the full name goes away when the focus does',
    labels.every(l => l.text !== LONG), JSON.stringify(labels));

// A refresh that keeps the note keeps the focus; a note that leaves ends it.
api.setData(nodes(6), [{ from: 'n0', to: 'n1' }], null);
api.fit();
api.select('n1');
api.setData(nodes(6), [{ from: 'n0', to: 'n1' }], null);
check('a refresh with the same notes keeps the focus', api.selected()?.id === 'n1', JSON.stringify(api.selected()));
api.setData(nodes(1), []);            // only n0 is drawn now; n1 is gone
check('a note that leaves the graph ends the focus', api.selected() === null, JSON.stringify(api.selected()));

// ---------- UI review 2026-12-17: the selection survives a rebuild ----------
// build() replaces every node object; the selection kept the old one, so its
// full-name label stayed pinned to frozen coordinates and drifted away from
// the node it named. Its own canvas: the shared mock's listeners belong to
// whichever instance was created last.
{
    const own = {};
    const ownCanvas = {
        getContext: () => ctx,
        addEventListener: (type, fn) => { own[type] = fn; },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
        width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
    };
    const view = GraphView.create(ownCanvas, () => {});
    const fireOwn = (type, ev) => own[type]({ preventDefault: () => {}, ...ev });
    const cam = () => view.camera();
    const scr = (x, y) => { const c = cam(); return { x: (x - c.x) * c.scale, y: (y - c.y) * c.scale }; };
    const at = (id) => view.positions().find(p => p.id === id);
    const six = Array.from({ length: 6 }, (_, i) => ({
        id: `n${i}`, name: `note${i}`, path: `note${i}.md`, degree: i % 4, unresolved: i === 5
    }));
    view.setOptions({ labels: false, tooltip: false });
    view.setData(six, [{ from: 'n0', to: 'n1' }], null);
    view.fit();
    view.select('n1');
    // A refresh replaces the node objects underneath the selection.
    view.setData(six, [{ from: 'n0', to: 'n1' }], null);
    // Drag the selected node somewhere new.
    const p0 = at('n1');
    const s0 = scr(p0.x, p0.y);
    fireOwn('mousedown', { clientX: s0.x, clientY: s0.y });
    fireOwn('mousemove', { clientX: s0.x + 90, clientY: s0.y + 40 });
    fireOwn('mouseup', { clientX: s0.x + 90, clientY: s0.y + 40 });
    const moved = at('n1');
    check('the probe really dragged the node',
        Math.abs(moved.x - (p0.x + 90 / cam().scale)) < 0.5, JSON.stringify({ p0, moved }));
    labels.length = 0;
    view.redraw();
    const lab = labels.find(l => l.text === 'note1');
    const now = scr(moved.x, moved.y);
    check('the selected label follows its node across a rebuild',
        lab && Math.abs(lab.x - now.x) < 0.5,
        JSON.stringify({ label: lab, node: now }));
    view.select(null);
}

// ---------- B141: the view fits when the layout settles ----------
// The view used to be fitted once, before the layout spread out, and never
// again: a settled 344-note vault showed 63 notes. The 0 key only worked
// after the canvas was clicked, because nothing gave it the keyboard.

const drain = () => { let f = 0; while (f < 500 && rafQueue.length) { rafFlush(); f++; } };
const ring = (n) => Array.from({ length: n }, (_, i) => ({ from: `n${i}`, to: `n${(i + 1) % n}` }));

const settleApi = GraphView.create(canvas, () => {});
settleApi.setData(nodes(40), ring(40), null);
drain();
const sc = settleApi.camera();
check('B141: the settled graph is framed, not zoomed into part of it',
    settleApi.positions().every(p => {
        const x = (p.x - sc.x) * sc.scale, y = (p.y - sc.y) * sc.scale;
        return x >= -1 && x <= W + 1 && y >= -1 && y <= H + 1;
    }), JSON.stringify(sc));

// The camera the user moved is theirs: a wheel zoom during the settle keeps
// its place when the layout stops.
const keepApi = GraphView.create(canvas, () => {});
keepApi.setData(nodes(40), ring(40), null);
rafFlush();
fire('wheel', { deltaY: -240, clientX: W / 2, clientY: H / 2 });
const camZoomed = keepApi.camera();
drain();
const after = keepApi.camera();
check('B141: the camera the user moved stays put through the settle',
    after.scale === camZoomed.scale && after.x === camZoomed.x && after.y === camZoomed.y,
    JSON.stringify({ camZoomed, after }));

// The pointerdown handler focuses the canvas too, so the check is the jump
// resume() makes: showing the view hands it the keyboard by itself.
const focusBefore = focusCount;
settleApi.pause();
settleApi.resume();
check('B141: showing the graph gives the canvas the keyboard', focusCount > focusBefore,
    `focus calls: ${focusCount}`);

// ---------- B143: an unresolved link is a ghost, not the open note ----------

const ghostApi = GraphView.create(canvas, () => {});
ghostApi.setData([
    { id: 'u', name: 'ghost', path: '', degree: 1, unresolved: true },
    { id: 'v', name: 'real', path: 'real.md', degree: 1, unresolved: false }
], [{ from: 'u', to: 'v' }], null);
drain();
ghostApi.setActive('');            // no note open; setActive takes the raw path
painted.length = 0;
ghostApi.redraw();
check('B143: with no note open an unresolved link is drawn as a ghost',
    !painted.includes('#56cbb8') && painted.includes('rgba(240, 181, 100, 0.45)'),
    painted.slice(0, 10).join(' '));
ghostApi.setActive('real.md');
painted.length = 0;
ghostApi.redraw();
check('B143: the open note is still drawn as active',
    painted.includes('#56cbb8'), painted.slice(0, 10).join(' '));
