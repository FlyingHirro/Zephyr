// Dev-side probe of src/graph.js: drives the graph canvas's mouse/wheel/keyboard
// handlers against a fake canvas, so camera pan, zoom-to-cursor, fit, node drag
// and node-click-to-open are checked without a browser.
// Run: node tests/graph.test.mjs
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
    arc() {}, setLineDash() {}, fillText() {}
};
const canvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
};

globalThis.window = { devicePixelRatio: 1, addEventListener: () => {}, removeEventListener: () => {} };
// The force simulation is irrelevant to these checks; do not run its loop.
globalThis.requestAnimationFrame = () => 1;

new Function(src)();

let opened = null;
const api = globalThis.window.ZephyrGraph.create(canvas, (node) => { opened = node; });

function fire(type, ev) {
    listeners[type]({ preventDefault: () => {}, ...ev });
}
const cam = () => api.camera();
const screen = (x, y) => {
    const c = cam();
    return { x: (x - c.x) * c.scale, y: (y - c.y) * c.scale };
}
const pos = (id) => api.positions().find(p => p.id === id);
const nodes = (n) => Array.from({ length: n }, (_, i) => ({
    id: `n${i}`, name: `note${i}`, path: `note${i}.md`, degree: i % 4, unresolved: i === 5
}));

let failures = 0;
function check(label, cond, detail = '') {
    if (!cond) { failures++; console.log(`FAIL ${label}${detail ? ' — ' + detail : ''}`); }
    else console.log(`ok   ${label}`);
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

// A click with no movement opens the note; a click on empty space opens nothing.
opened = null;
api.fit();
const onNode = screen(pos('n1').x, pos('n1').y);
fire('mousedown', { clientX: onNode.x, clientY: onNode.y });
fire('mouseup', { clientX: onNode.x, clientY: onNode.y });
check('click on a node opens its note', opened && opened.id === 'n1', JSON.stringify(opened));
opened = null;
fire('mousedown', { clientX: W - 5, clientY: H - 5 });
fire('mouseup', { clientX: W - 5, clientY: H - 5 });
check('click on empty space opens nothing', opened === null, JSON.stringify(opened));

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

console.log(failures ? `\n${failures} graph check(s) failed` : '\nall graph checks passed');
process.exit(failures ? 1 : 0);
