// Dev-side probe of src/canvas.js: drives the editor's mouse handlers against a
// fake canvas, so resize / link / delete behaviour is checked without a browser.
// Run: node tests/canvas.test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/canvas.js', import.meta.url)), 'utf8');

const listeners = {};
const ctx = {
    canvas: null,
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left',
    setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {},
    arc() {}, rect() {}, roundRect() {}, ellipse() {}, closePath() {}, setLineDash() {}, fillText() {},
    save() {}, restore() {}, translate() {}, rotate() {}, clip() {},
    measureText: (s) => ({ width: String(s).length * 6 })
};
const canvas = {
    getContext: () => ctx,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    width: 0, height: 0, style: {}, tabIndex: 0, focus() {}
};

globalThis.window = { devicePixelRatio: 1, addEventListener: () => {}, removeEventListener: () => {} };
new Function(src)();
const api = globalThis.window.ZephyrCanvas.create(canvas, { onChange: () => {} });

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

let failures = 0;
function check(label, cond, detail = '') {
    if (!cond) { failures++; console.log(`FAIL ${label}${detail ? ' — ' + detail : ''}`); }
    else console.log(`ok   ${label}`);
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
check('edge points the right way', edge && edge.fromId === 'n1' && edge.toId === 'n2', JSON.stringify(edge));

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
const withHandlers = globalThis.window.ZephyrCanvas.create(canvas, {
    onAdd: (x, y) => { added = { x, y }; }
});
withHandlers.setData({ nodes: [{ id: 'z', type: 'text', x: 0, y: 0, width: 100, height: 40, text: 'Z' }], edges: [] });
const cam2 = withHandlers.camera();
const spot = { x: 500, y: 400 };
fire('dblclick', { clientX: (spot.x - cam2.x) * cam2.scale, clientY: (spot.y - cam2.y) * cam2.scale });
check('double-click asks for a new node at that world point', added && added.x === spot.x && added.y === spot.y, JSON.stringify(added));

console.log(failures ? `\n${failures} canvas check(s) failed` : '\nall canvas checks passed');
process.exit(failures ? 1 : 0);
