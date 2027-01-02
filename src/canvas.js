// Zephyr Canvas — tiny .canvas editor on a 2D canvas. No dependencies.
// Drag a node to move it, drag its corner to resize, Shift+drag from one node to
// another to link them, click an edge to select it, double-click an edge to label it.
// Format is the JSON Canvas spec: { nodes:[{id,type,x,y,width,height,text,file,url,shape,color}],
// edges:[{id,fromNode,toNode,label,color}] } - edges Zephyr draws new are spelled the spec
// way (B140); edges a loaded file already carried keep their own spelling, so an untouched
// board saves the same bytes it read.
const PALETTE = { '1': '#e2707a', '2': '#f0b564', '3': '#56cbb8', '4': '#9ec7f0', '5': '#c9a0dc', '6': '#8b9aab' };

// Same idea as the graph: setTheme merges overrides onto these defaults, so a
// light theme repaints the canvas without touching the document.
const DARK_THEME = {
    bg: '#0e1116', grid: 'rgba(139, 154, 171, 0.3)',
    fill: 'rgba(27, 34, 43, 0.92)', stroke: 'rgba(139, 154, 171, 0.6)',
    text: 'rgba(219, 227, 234, 0.88)', linkText: '#9ad6cf',
    sel: '#56cbb8', selFill: 'rgba(86, 203, 184, 0.14)', hover: 'rgba(86, 203, 184, 0.6)',
    handle: '#56cbb8', handleHover: '#8fe3d4',
    edge: 'rgba(139, 154, 171, 0.35)', edgeLit: '#56cbb8', label: 'rgba(219, 227, 234, 0.75)',
    connect: 'rgba(86, 203, 184, 0.85)'
};
// The floors a card keeps. There are no ceilings: a file may carry a 40000px
// node or a card at 20000,20000, and reading a board never clamped it, so
// dragging, nudging or resizing one must not either (B102) — that used to
// teleport a far card to the clamp and shrink a big one to 1200x900.
const MIN_W = 60, MIN_H = 30;
// A board can carry geometry Zephyr never drew: an imported canvas may name a
// 40000px node. Those numbers stay exactly as the file wrote them; only what is
// painted is clamped, so a huge board still reads instead of being rewritten
// into something smaller.
const DRAW_W = 2000, DRAW_H = 2000;
const GRID = 40;
const HANDLE = 10;      // resize handle, in screen px
const EDGE_HIT = 7;     // how close to an edge counts as clicking it (screen px)

function colorOf(c, theme) {
    const plain = theme ? theme.stroke : 'rgba(139, 154, 171, 0.6)';
    if (!c) return plain;
    if (PALETTE[c]) return PALETTE[c];
    if (/^#[0-9a-f]{3,8}$/i.test(c)) return c;
    return plain;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

function create(canvas, handlers) {
    const h = handlers || {};
    const ctx = canvas.getContext('2d');
    let doc = { nodes: [], edges: [] };
    // A read-only document (an oversized or malformed .canvas) and a write in
    // flight both refuse edits. Looking around, selecting and following links
    // stay allowed: read-only protects the file, not the reader.
    let readOnly = false, locked = false;
    const editable = () => !readOnly && !locked;
    const refuse = () => { if (readOnly) h.onReadOnly && h.onReadOnly(); };
    let view = { x: 0, y: 0, scale: 1 };
    let selected = null, selEdge = null, hover = null, hoverHandle = false;
    let drag = null, pan = null, resizer = null, connect = null, mouse = { x: 0, y: 0 };
    let W = 0, H = 0, dpr = 1;
    // The dot grid, painted once per zoom level and blitted (see draw()), and
    // the last node or edge Delete took away, for Ctrl+Z.
    let gridCache = null;
    let lastDeleted = null;
    let theme = { ...DARK_THEME };
    // snap: drags, new nodes and arrow nudges land on the grid.
    let snap = false;
    const snapTo = (v) => (snap ? Math.round(v / GRID) * GRID : Math.round(v));

    // A board opened while its canvas is still hidden measures 0 here. It used to
    // fall back to 120x120, which the pane then stretched (blurred) and fit()
    // framed for a 120 px box. Now a hidden canvas is left alone, the observer
    // below measures again once it has a size, and a fit waits for that.
    let fitWhenShown = false;
    function resize() {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        dpr = window.devicePixelRatio || 1;
        W = rect.width;
        H = rect.height;
        canvas.width = Math.round(W * dpr);
        canvas.height = Math.round(H * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (fitWhenShown) { fitWhenShown = false; fit(); }
        draw();
    }

    const toWorld = (px, py) => ({ x: px / view.scale + view.x, y: py / view.scale + view.y });
    const toScreen = (wx, wy) => ({ x: (wx - view.x) * view.scale, y: (wy - view.y) * view.scale });
    const nodeById = (id) => doc.nodes.find(n => n.id === id);
    // An edge keeps whichever spelling the file used. Both are read; neither is rewritten.
    const endsOf = (e) => [String(e.fromId ?? e.fromNode ?? ''), String(e.toId ?? e.toNode ?? '')];
    // Display geometry only: the raw numbers stay untouched in the document.
    const box = (n) => ({
        x: num(n.x, 0), y: num(n.y, 0),
        w: clamp(num(n.width, 0), 0, DRAW_W), h: clamp(num(n.height, 0), 0, DRAW_H)
    });
    const fileName = (v) => String(v).replace(/\\/g, '/').split('/').pop();

    function bounds() {
        if (!doc.nodes.length) return null;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const n of doc.nodes) {
            if (n.type === 'group' && !Number.isFinite(n.width)) continue;
            const g = box(n);
            x0 = Math.min(x0, g.x); y0 = Math.min(y0, g.y);
            x1 = Math.max(x1, g.x + g.w); y1 = Math.max(y1, g.y + g.h);
        }
        return { x0, y0, x1, y1 };
    }

    function fit() {
        const b = bounds();
        if (!b) { view = { x: 0, y: 0, scale: 1 }; return; }
        const pad = 40;
        const bw = b.x1 - b.x0 + pad * 2, bh = b.y1 - b.y0 + pad * 2;
        view.scale = clamp(Math.min(W / bw, H / bh), 0.25, 1.6);
        view.x = b.x0 - pad - (W / view.scale - bw) / 2;
        view.y = b.y0 - pad - (H / view.scale - bh) / 2;
    }

    function wrapText(text, width) {
        const words = String(text).split(/\s+/).filter(Boolean);
        const lines = [];
        let line = '';
        for (const word of words) {
            const next = line ? line + ' ' + word : word;
            if (ctx.measureText(next).width > width && line) { lines.push(line); line = word; }
            else line = next;
        }
        if (line) lines.push(line);
        return lines;
    }

    // Point on a node's border along the ray from its centre toward (wx, wy).
    function borderPoint(n, wx, wy) {
        const g = box(n);
        const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
        const dx = wx - cx, dy = wy - cy;
        if (!dx && !dy) return { x: cx, y: cy };
        const tx = dx ? (g.w / 2) / Math.abs(dx) : Infinity;
        const ty = dy ? (g.h / 2) / Math.abs(dy) : Infinity;
        const t = Math.min(tx, ty);
        return { x: cx + dx * t, y: cy + dy * t };
    }

    function draw() {
        ctx.clearRect(0, 0, W, H);
        ctx.fillStyle = theme.bg;
        ctx.fillRect(0, 0, W, H);

        // Faint grid so dragging has something to push against. At the minimum
        // drawn zoom that is some nine thousand dots, so the grid is painted
        // once into an offscreen canvas and blitted: redrawing the dots on
        // every hover change and every pan frame was the stutter.
        if (view.scale > 0.45) {
            const step = GRID * view.scale;
            const offX = ((-view.x * view.scale) % step + step) % step;
            const offY = ((-view.y * view.scale) % step + step) % step;
            const cw = Math.ceil(W) + Math.ceil(step) * 2;
            const ch = Math.ceil(H) + Math.ceil(step) * 2;
            const usable = (g) => g && g.step === step && g.color === theme.grid && g.cw >= cw && g.ch >= ch;
            if (!usable(gridCache) && typeof document !== 'undefined' && document.createElement && ctx.createPattern) {
                const tile = document.createElement('canvas');
                tile.width = Math.max(1, Math.ceil(cw * dpr));
                tile.height = Math.max(1, Math.ceil(ch * dpr));
                const tctx = tile.getContext('2d');
                if (tctx) {
                    tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
                    tctx.fillStyle = theme.grid;
                    for (let x = 0; x <= cw; x += step)
                        for (let y = 0; y <= ch; y += step) tctx.fillRect(x, y, 1.5, 1.5);
                    gridCache = { step, color: theme.grid, tile, cw, ch };
                }
            }
            if (usable(gridCache) && ctx.drawImage) {
                ctx.drawImage(gridCache.tile, offX - step, offY - step, gridCache.cw, gridCache.ch);
            } else {
                ctx.fillStyle = theme.grid;
                for (let x = offX; x < W; x += step) {
                    for (let y = offY; y < H; y += step) ctx.fillRect(x, y, 1.5, 1.5);
                }
            }
        }

        ctx.font = `${Math.round(12 * view.scale)}px "Segoe UI", system-ui, sans-serif`;

        // Groups are frames, so they go under the nodes they enclose.
        for (const n of doc.nodes) {
            if (n.type !== 'group') continue;
            const g = box(n);
            if (!g.w || !g.h) continue;
            const sx = (g.x - view.x) * view.scale, sy = (g.y - view.y) * view.scale;
            ctx.strokeStyle = colorOf(n.color, theme);
            ctx.lineWidth = 1.4;
            ctx.setLineDash([7, 5]);
            ctx.beginPath();
            // Width and height are world units too: scaled like every other node.
            const sw = g.w * view.scale, sh = g.h * view.scale;
            ctx.roundRect(sx, sy, sw, sh, Math.min(12 * view.scale, sw / 4, sh / 4));
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = theme.label;
            ctx.textAlign = 'left';
            if (n.label) ctx.fillText(String(n.label), sx + 10 * view.scale, sy + 15 * view.scale);
        }

        for (const e of doc.edges) {
            const [fromId, toId] = endsOf(e);
            const a = nodeById(fromId), b = nodeById(toId);
            if (!a || !b) continue;
            const ag = box(a), bg = box(b);
            const ac = { x: ag.x + ag.w / 2, y: ag.y + ag.h / 2 };
            const bc = { x: bg.x + bg.w / 2, y: bg.y + bg.h / 2 };
            const p1 = borderPoint(a, bc.x, bc.y), p2 = borderPoint(b, ac.x, ac.y);
            const lit = selEdge === e.id || (selected && (fromId === selected || toId === selected));
            ctx.strokeStyle = e.color ? colorOf(e.color, theme) : (lit ? theme.edgeLit : theme.edge);
            ctx.lineWidth = lit ? 2.2 : 1.4;
            const sx1 = (p1.x - view.x) * view.scale, sy1 = (p1.y - view.y) * view.scale;
            const sx2 = (p2.x - view.x) * view.scale, sy2 = (p2.y - view.y) * view.scale;
            ctx.beginPath();
            ctx.moveTo(sx1, sy1);
            ctx.lineTo(sx2, sy2);
            ctx.stroke();
            // Arrowhead at the target.
            const ang = Math.atan2(sy2 - sy1, sx2 - sx1);
            const size = 7 * view.scale;
            ctx.fillStyle = ctx.strokeStyle;
            ctx.beginPath();
            ctx.moveTo(sx2, sy2);
            ctx.lineTo(sx2 - size * Math.cos(ang - 0.4), sy2 - size * Math.sin(ang - 0.4));
            ctx.lineTo(sx2 - size * Math.cos(ang + 0.4), sy2 - size * Math.sin(ang + 0.4));
            ctx.closePath();
            ctx.fill();
            if (e.label) {
                ctx.fillStyle = theme.label;
                ctx.textAlign = 'center';
                ctx.fillText(e.label, (sx1 + sx2) / 2, (sy1 + sy2) / 2 - 6 * view.scale);
            }
        }

        for (const n of doc.nodes) {
            if (n.type === 'group') continue;   // painted above, under the nodes
            const g = box(n);
            const sx = (g.x - view.x) * view.scale, sy = (g.y - view.y) * view.scale;
            const sw = g.w * view.scale, sh = g.h * view.scale;
            const stroke = colorOf(n.color, theme);
            const isSel = selected === n.id, isHover = hover === n.id;
            ctx.fillStyle = isSel ? theme.selFill : theme.fill;
            ctx.strokeStyle = isSel ? theme.sel : isHover ? theme.hover : stroke;
            ctx.lineWidth = isSel ? 2 : 1.4;
            const shape = n.shape || 'rounded';
            ctx.beginPath();
            if (shape === 'ellipse') {
                ctx.ellipse(sx + sw / 2, sy + sh / 2, sw / 2, sh / 2, 0, 0, Math.PI * 2);
            } else if (shape === 'diamond') {
                ctx.moveTo(sx + sw / 2, sy); ctx.lineTo(sx + sw, sy + sh / 2);
                ctx.lineTo(sx + sw / 2, sy + sh); ctx.lineTo(sx, sy + sh / 2);
                ctx.closePath();
            } else if (shape === 'hexagon') {
                const notch = Math.min(sw, sh) * 0.22;
                ctx.moveTo(sx + notch, sy); ctx.lineTo(sx + sw - notch, sy);
                ctx.lineTo(sx + sw, sy + sh / 2); ctx.lineTo(sx + sw - notch, sy + sh);
                ctx.lineTo(sx + notch, sy + sh); ctx.lineTo(sx, sy + sh / 2);
                ctx.closePath();
            } else if (shape === 'square') {
                ctx.rect(sx, sy, sw, sh);
            } else {
                ctx.roundRect(sx, sy, sw, sh, Math.min(10 * view.scale, sw / 4, sh / 4));
            }
            ctx.fill();
            ctx.stroke();

            // A file node points at a vault file, a url node at the outside world;
            // both read as a name, neither is editable text.
            const text = n.link ? fileName(n.link).replace(/\.md$/, '')
                : n.file ? fileName(n.file)
                : n.url ? String(n.url)
                : (n.text || '');
            ctx.fillStyle = n.link || n.file || n.url ? theme.linkText : theme.text;
            ctx.textAlign = 'left';
            const pad = 10 * view.scale;
            const lines = wrapText(text, sw - pad * 2);
            const lineH = 1.45 * Math.round(12 * view.scale);
            const top = sy + sh / 2 - (Math.min(lines.length, Math.floor(sh / lineH)) * lineH) / 2 + lineH * 0.8;
            const cap = Math.min(lines.length, Math.max(1, Math.floor(sh / lineH)));
            for (let i = 0; i < cap; i++) {
                const line = lines[i];
                ctx.fillText(i === cap - 1 && lines.length > cap ? line.slice(0, 18) + '…' : line, sx + pad, top + i * lineH);
            }
        }

        // Resize handle on the selected node's bottom-right corner — at the
        // corner the node is actually drawn to (box() clamps an oversized node),
        // so the handle is always where a click can reach it.
        const sel = selected ? nodeById(selected) : null;
        if (sel) {
            const g = box(sel);
            const c = toScreen(g.x + g.w, g.y + g.h);
            ctx.fillStyle = hoverHandle ? theme.handleHover : theme.handle;
            ctx.fillRect(c.x - HANDLE / 2, c.y - HANDLE / 2, HANDLE, HANDLE);
        }

        // Dashed preview while Shift+dragging a new edge.
        if (connect) {
            const a = nodeById(connect.fromId);
            if (a) {
                const w = toWorld(mouse.x, mouse.y);
                const p1 = borderPoint(a, w.x, w.y);
                const s1 = toScreen(p1.x, p1.y);
                ctx.setLineDash([5, 4]);
                ctx.strokeStyle = theme.connect;
                ctx.lineWidth = 1.6;
                ctx.beginPath();
                ctx.moveTo(s1.x, s1.y);
                ctx.lineTo(mouse.x, mouse.y);
                ctx.stroke();
                ctx.setLineDash([]);
                const ang = Math.atan2(mouse.y - s1.y, mouse.x - s1.x);
                const size = 7 * view.scale;
                ctx.fillStyle = theme.connect;
                ctx.beginPath();
                ctx.moveTo(mouse.x, mouse.y);
                ctx.lineTo(mouse.x - size * Math.cos(ang - 0.4), mouse.y - size * Math.sin(ang - 0.4));
                ctx.lineTo(mouse.x - size * Math.cos(ang + 0.4), mouse.y - size * Math.sin(ang + 0.4));
                ctx.closePath();
                ctx.fill();
            }
        }
    }

    function nodeAt(wx, wy) {
        for (let i = doc.nodes.length - 1; i >= 0; i--) {
            const n = doc.nodes[i];
            if (n.type === 'group') continue;   // a frame is not a thing to grab
            const g = box(n);
            if (wx >= g.x && wx <= g.x + g.w && wy >= g.y && wy <= g.y + g.h) return n;
        }
        return null;
    }

    // Screen-space corner of the selected node: the resize handle.
    function handleAt(n, p) {
        const g = box(n);
        const c = toScreen(g.x + g.w, g.y + g.h);
        return Math.abs(p.x - c.x) <= HANDLE && Math.abs(p.y - c.y) <= HANDLE;
    }

    // Nearest edge within EDGE_HIT screen px, or null.
    function edgeAt(wx, wy) {
        const tol = EDGE_HIT / view.scale;
        let best = null, bestDist = tol;
        for (const e of doc.edges) {
            const [fromId, toId] = endsOf(e);
            const a = nodeById(fromId), b = nodeById(toId);
            if (!a || !b) continue;
            const ag = box(a), bg = box(b);
            const ax = ag.x + ag.w / 2, ay = ag.y + ag.h / 2;
            const dx = bg.x + bg.w / 2 - ax, dy = bg.y + bg.h / 2 - ay;
            const len2 = dx * dx + dy * dy;
            const t = len2 ? clamp(((wx - ax) * dx + (wy - ay) * dy) / len2, 0, 1) : 0;
            const dist = Math.hypot(wx - (ax + dx * t), wy - (ay + dy * t));
            if (dist < bestDist) { bestDist = dist; best = e; }
        }
        return best;
    }

    const local = (ev) => {
        const rect = canvas.getBoundingClientRect();
        return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    };

    canvas.addEventListener('mousedown', (ev) => {
        canvas.tabIndex = 0;
        canvas.focus();
        // Keep a drag alive when the pointer wanders off the pane: without the
        // capture the moves stop at the border and the node is left half-moved.
        if (canvas.setPointerCapture) {
            try { canvas.setPointerCapture(ev.pointerId); } catch (_) { /* a synthetic event has no pointer */ }
        }
        const p = local(ev);
        mouse = p;
        const w = toWorld(p.x, p.y);
        const hit = nodeAt(w.x, w.y);
        const sel = selected ? nodeById(selected) : null;
        if (editable() && sel && !ev.shiftKey && handleAt(sel, p)) {
            resizer = { id: sel.id, sx: p.x, sy: p.y, w: sel.width, h: sel.height, moved: false };
            canvas.style.cursor = 'nwse-resize';
            return;
        }
        if (editable() && ev.shiftKey && hit) {
            connect = { fromId: hit.id };
            selected = hit.id;
            selEdge = null;
            canvas.style.cursor = 'crosshair';
            draw();
            return;
        }
        if (hit && !editable()) {
            refuse();
            selected = hit.id; selEdge = null; draw();
            return;
        }
        if (hit) drag = { id: hit.id, dx: w.x - hit.x, dy: w.y - hit.y, moved: false };
        else {
            const edge = edgeAt(w.x, w.y);
            if (edge) { selected = null; selEdge = edge.id; draw(); return; }
            pan = { sx: p.x, sy: p.y, ox: view.x, oy: view.y, moved: false };
        }
    });

    canvas.addEventListener('mousemove', (ev) => {
        const p = local(ev);
        mouse = p;
        const w = toWorld(p.x, p.y);
        if (resizer) {
            const n = nodeById(resizer.id);
            if (n) {
                n.width = Math.max(MIN_W, snap ? snapTo(resizer.w + (p.x - resizer.sx) / view.scale) : resizer.w + (p.x - resizer.sx) / view.scale);
                n.height = Math.max(MIN_H, snap ? snapTo(resizer.h + (p.y - resizer.sy) / view.scale) : resizer.h + (p.y - resizer.sy) / view.scale);
                resizer.moved = true;
                h.onChange && h.onChange();
                draw();
            }
        } else if (connect) {
            draw();
        } else if (drag) {
            const n = nodeById(drag.id);
            if (n) {
                n.x = snap ? snapTo(w.x - drag.dx) : w.x - drag.dx;
                n.y = snap ? snapTo(w.y - drag.dy) : w.y - drag.dy;
                drag.moved = true;
                h.onChange && h.onChange();
                draw();
            }
        } else if (pan) {
            view.x = pan.ox - (p.x - pan.sx) / view.scale;
            view.y = pan.oy - (p.y - pan.sy) / view.scale;
            pan.moved = true;
            draw();
        } else {
            const hit = nodeAt(w.x, w.y);
            const selNow = selected ? nodeById(selected) : null;
            const overHandle = !!(selNow && handleAt(selNow, p));
            if (overHandle !== hoverHandle) { hoverHandle = overHandle; draw(); }
            if (hit !== hover) { hover = hit ? hit.id : null; draw(); }
            canvas.style.cursor = overHandle ? 'nwse-resize' : hit ? 'grab' : 'default';
        }
    });

    canvas.addEventListener('mouseup', (ev) => {
        const p = local(ev);
        const w = toWorld(p.x, p.y);
        if (resizer) {
            if (resizer.moved) h.onChange && h.onChange();
            resizer = null;
        } else if (connect) {
            const target = nodeAt(w.x, w.y);
            if (target && target.id !== connect.fromId && addEdge(connect.fromId, target.id)) {
                h.onChange && h.onChange();
            }
            connect = null;
            canvas.style.cursor = 'default';
        } else if (drag && !drag.moved) selected = drag.id;
        else if (pan && !pan.moved) { selected = null; selEdge = null; }
        drag = null; pan = null;
        draw();
    });

    canvas.addEventListener('mouseleave', () => {
        // Hover only: a drag, resize or link keeps going — the pointer capture
        // above keeps the events coming, and cancelling here dropped a
        // half-moved node into the autosave at the pane's edge. The graph has
        // always tracked drags on the document for exactly this reason.
        hover = null;
        if (!drag && !pan && !resizer && !connect) canvas.style.cursor = 'default';
        draw();
    });

    canvas.addEventListener('dblclick', (ev) => {
        const w = toWorld(local(ev).x, local(ev).y);
        const hit = nodeAt(w.x, w.y);
        if (hit) {
            const target = hit.link || hit.file || hit.url;
            if (target && h.onOpen) { h.onOpen(String(target)); return; }
            if (!editable()) { refuse(); return; }
            if (h.onEdit) h.onEdit(hit);
        } else {
            const edge = edgeAt(w.x, w.y);
            if (edge) {
                selected = null; selEdge = edge.id;
                draw();
                if (editable()) h.onLabel && h.onLabel(edge);
                else refuse();
                return;
            }
            if (!editable()) { refuse(); return; }
            h.onAdd && h.onAdd(snapTo(w.x), snapTo(w.y));
        }
    });

    canvas.addEventListener('wheel', (ev) => {
        ev.preventDefault();
        const p = local(ev);
        const before = toWorld(p.x, p.y);
        view.scale = clamp(view.scale * (ev.deltaY < 0 ? 1.12 : 0.89), 0.25, 3);
        view.x = before.x - p.x / view.scale;
        view.y = before.y - p.y / view.scale;
        draw();
    }, { passive: false });

    canvas.addEventListener('keydown', (ev) => {
        // Ctrl+Z takes back the last deletion: Delete is instant and autosaved,
        // so one stray Backspace used to be unrecoverable. B122: the letter is
        // read from the key's position too, so a layout that prints something
        // else on KeyZ cannot kill the undo. (Self-contained on purpose: this
        // file imports nothing.)
        if ((ev.ctrlKey || ev.metaKey) && ((ev.key || '').toLowerCase() === 'z' || ev.code === 'KeyZ')) {
            if (restoreLastDeleted()) { h.onChange && h.onChange(); ev.preventDefault(); }
            return;
        }
        if (ev.key === 'Escape') { selected = null; selEdge = null; draw(); return; }
        // Arrows nudge the selected node; Shift makes the step a pixel, not a grid cell.
        if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight' || ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
            const step = ev.shiftKey ? 1 : GRID;
            const dx = ev.key === 'ArrowLeft' ? -step : ev.key === 'ArrowRight' ? step : 0;
            const dy = ev.key === 'ArrowUp' ? -step : ev.key === 'ArrowDown' ? step : 0;
            if (nudge(dx, dy)) ev.preventDefault();
            return;
        }
        if (ev.key === 'Delete' || ev.key === 'Backspace') {
            if (!editable()) { refuse(); return; }
            if (selected) {
                removeNode(selected);
                h.onChange && h.onChange();
                ev.preventDefault();
            } else if (selEdge) {
                removeEdge(selEdge);
                h.onChange && h.onChange();
                ev.preventDefault();
            }
        }
    });

    function nextId(prefix) {
        const taken = prefix === 'e'
            ? (id) => doc.edges.some(e => e.id === id)
            : (id) => nodeById(id);
        let i = 1;
        while (taken(prefix + i)) i++;
        return prefix + i;
    }

    function addNode(x, y, text) {
        if (!editable()) { refuse(); return null; }
        const node = { id: nextId('n'), type: 'text', x, y, width: 220, height: 60, text: text || '' };
        doc.nodes.push(node);
        selected = node.id;
        draw();
        return node;
    }

    function removeNode(id) {
        if (!editable()) { refuse(); return; }
        const node = doc.nodes.find(n => n.id === id) || null;
        // Both spellings of an edge, or deleting a node leaves a dangling
        // edge and the board opens read-only afterwards.
        const gone = doc.edges.filter(e => {
            const [fromId, toId] = endsOf(e);
            return fromId === id || toId === id;
        });
        lastDeleted = { nodes: node ? [node] : [], edges: gone };
        doc.nodes = doc.nodes.filter(n => n.id !== id);
        doc.edges = doc.edges.filter(e => !gone.includes(e));
        if (selected === id) selected = null;
        selEdge = null;
        draw();
    }

    // Shift+drag lands here: same pair twice is not an edge worth keeping.
    function addEdge(fromId, toId) {
        if (!editable()) { refuse(); return null; }
        if (!fromId || !toId || fromId === toId) return null;
        if (doc.edges.some(e => {
            const [a, b] = endsOf(e);
            return a === fromId && b === toId;
        })) return null;
        // B140: an edge Zephyr draws new is spelled the JSON Canvas way,
        // fromNode/toNode - other tools get ends to draw. Edges a loaded file
        // already carried keep their own spelling; endsOf reads both.
        const edge = { id: nextId('e'), fromNode: fromId, toNode: toId, label: null, color: null };
        doc.edges.push(edge);
        selected = null;
        selEdge = edge.id;
        draw();
        return edge;
    }

    function removeEdge(id) {
        if (!editable()) { refuse(); return; }
        const edge = doc.edges.find(e => e.id === id) || null;
        if (edge) lastDeleted = { nodes: [], edges: [edge] };
        doc.edges = doc.edges.filter(e => e.id !== id);
        if (selEdge === id) selEdge = null;
        draw();
    }

    // The one step back Delete gets: the last node or edge removed, with the
    // edges that went with it. Ctrl+Z in the canvas view puts it back.
    function restoreLastDeleted() {
        if (!lastDeleted || !editable()) return false;
        for (const n of lastDeleted.nodes) if (!doc.nodes.includes(n)) doc.nodes.push(n);
        for (const e of lastDeleted.edges) if (!doc.edges.includes(e)) doc.edges.push(e);
        if (lastDeleted.nodes[0]) selected = lastDeleted.nodes[0].id;
        lastDeleted = null;
        draw();
        return true;
    }

    // Loading is not a rewrite: every field the file carried stays in the
    // document, including types and shapes this editor does not draw, so saving
    // an untouched board returns the same bytes it read.
    function setData(next) {
        // A deletion belongs to the board it happened on (B96): loading another
        // board clears the undo slot, or Ctrl+Z pastes the old card — and its
        // edge — into the new one, where the edge fails the save.
        lastDeleted = null;
        // Everything the file carries above the node list - the `canvas` version,
        // a `meta` object, anything else - is kept as-is, so saving an untouched
        // board returns the same shape it read.
        const { nodes, edges, ...extra } = next || {};
        doc = {
            ...extra,
            nodes: (next.nodes || []).map((n, i) => {
                const raw = { ...n };
                raw.id = String(n.id ?? `n${i + 1}`);
                raw.type = n.type || 'text';
                raw.x = num(n.x, 0);
                raw.y = num(n.y, 0);
                raw.width = num(n.width, n.type === 'group' ? 0 : 220);
                raw.height = num(n.height, n.type === 'group' ? 0 : 60);
                return raw;
            }),
            edges: (next.edges || []).map((e, i) => {
                const raw = { ...e };
                raw.id = String(e.id ?? `e${i + 1}`);
                return raw;
            })
        };
        selected = null; selEdge = null; hover = null; hoverHandle = false;
        resizer = null; connect = null;
        resize();
        if (W && H && canvas.getBoundingClientRect().width) fit();
        else fitWhenShown = true;
        draw();
    }

    // Saving is not a rewrite either: every field the read kept goes back.
    function getData() {
        const { nodes, edges, ...extra } = doc;
        return {
            ...extra,
            nodes: doc.nodes.map((n) => ({ ...n })),
            edges: doc.edges.map((e) => ({ ...e }))
        };
    }

    // ---------- QoL edits: toolbar chips and arrow keys drive these ----------

    function selectionKind() { return selected ? 'node' : selEdge ? 'edge' : null; }

    // Paint the selected node, or the selected edge, with a palette value.
    function setColor(value) {
        if (!editable()) { refuse(); return null; }
        const v = value === null || value === undefined || value === '' ? null : String(value);
        if (selected) {
            const n = nodeById(selected);
            if (!n) return null;
            n.color = v;
            h.onChange && h.onChange();
            draw();
            return 'node';
        }
        if (selEdge) {
            const e = doc.edges.find(x => x.id === selEdge);
            if (!e) return null;
            e.color = v;
            h.onChange && h.onChange();
            draw();
            return 'edge';
        }
        return null;
    }

    function nudge(dx, dy) {
        if (!editable()) { refuse(); return false; }
        if (!selected) return false;
        const n = nodeById(selected);
        if (!n) return false;
        n.x = snap ? snapTo(n.x + dx) : n.x + dx;
        n.y = snap ? snapTo(n.y + dy) : n.y + dy;
        h.onChange && h.onChange();
        draw();
        return true;
    }

    // A text node becomes a file card (the JSON Canvas way of pointing at a
    // note - B140: not a Zephyr-only link field other tools cannot read), and
    // back again: the name returns as plain text.
    function linkSelected(target) {
        if (!editable()) { refuse(); return false; }
        const n = selected ? nodeById(selected) : null;
        const name = String(target || '').trim();
        if (!n || !name) return false;
        n.type = 'file';
        n.file = name;
        n.text = '';
        n.link = null;
        h.onChange && h.onChange();
        draw();
        return true;
    }

    function unlinkSelected() {
        if (!editable()) { refuse(); return false; }
        const n = selected ? nodeById(selected) : null;
        // B140: note cards are file cards now; the old link field still
        // unlinks on boards Zephyr wrote before.
        if (!n || (n.type !== 'link' && n.type !== 'file')) return false;
        n.text = String(n.file || n.link || '').replace(/\\/g, '/').replace(/\.md$/, '').split('/').pop();
        n.type = 'text';
        n.file = null;
        n.link = null;
        h.onChange && h.onChange();
        draw();
        return true;
    }

    function duplicateSelected() {
        if (!editable()) { refuse(); return null; }
        const n = selected ? nodeById(selected) : null;
        if (!n) return null;
        const copy = { ...n, id: nextId('n'), x: snapTo(n.x + GRID), y: snapTo(n.y + GRID) };
        doc.nodes.push(copy);
        selected = copy.id;
        selEdge = null;
        h.onChange && h.onChange();
        draw();
        return copy.id;
    }

    function setTheme(next) { theme = { ...DARK_THEME, ...(next || {}) }; draw(); }
    function setSnap(on) { snap = !!on; draw(); }
    // Read-only comes from the backend's read; locked covers a write in flight.
    function setReadOnly(on) { readOnly = !!on; if (readOnly) { drag = null; resizer = null; connect = null; draw(); } }
    function setLocked(on) { locked = !!on; if (locked) { drag = null; resizer = null; connect = null; draw(); } }

    window.addEventListener('resize', resize);
    // Shown, hidden, or the pane resized by a divider: no window event for those.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => resize()).observe(canvas);
    resize();

    return {
        setData, getData, resize, fit, redraw: draw, addNode, removeNode,
        addEdge, removeEdge,
        select: (id) => { selected = id; selEdge = null; draw(); },
        selected: () => selected,
        selectedEdge: () => selEdge,
        selectionKind, setColor, nudge, duplicateSelected,
        linkSelected, unlinkSelected, setTheme, setSnap,
        setReadOnly, setLocked, isReadOnly: () => readOnly,
        colors: () => ({ ...PALETTE }),
        stats: () => ({ nodes: doc.nodes.length, edges: doc.edges.length }),
        camera: () => ({ ...view })
    };
}

export { create, PALETTE as palette };
