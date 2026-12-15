// Zephyr Graph — tiny force-directed canvas renderer, no dependencies.
// The layout lives in world coordinates and the camera is separate from it:
// drag empty space to pan, wheel to zoom, double-click empty space (or 0) to
// frame the whole graph, drag a node to move it, click a node to focus it and
// double-click a node to open its note.
(function () {
    'use strict';

    // With the Rust layout there is no canvas budget; the ceiling is Rust's.
    // The local fallback keeps the old limit so a tab without IPC stays smooth.
    const LOCAL_MAX_NODES = 380;
    // step() pays for every edge every frame as well as every pair of nodes, so
    // the local layout has an edge ceiling too. Rust's are 4000 and 8000.
    const LOCAL_MAX_EDGES = 1500;
    const SIM_MAX_NODES = 4000;
    const SIM_MAX_EDGES = 8000;
    const MIN_SCALE = 0.2, MAX_SCALE = 4;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    // The layout's numbers, shared with src-tauri/src/lib.rs and the dev harness by
    // tests/fixtures/graph-physics.json: repulsion takes a node's own size into
    // account and grows with the vault, a hub's springs are weak, gravity lets go as
    // notes are added, and no two notes may end up drawn on top of each other.
    const GRAPH_CELL = 200;
    const GRAPH_REPULSION_RANGE2 = 40000;
    const GRAPH_REPULSION = 2600;
    const GRAPH_CONTACT_GAP = 1.35;
    const GRAPH_REPULSION_NODES = 300;
    const GRAPH_CONTACT = 0.6;
    const GRAPH_SPRING = 0.9;
    const GRAPH_SPRING_REST = 78;
    const GRAPH_REST_PER_DEGREE = 12;
    const GRAPH_GRAVITY = 0.0012;
    const GRAPH_GRAVITY_NODES = 400;
    const GRAPH_VELOCITY_CLAMP = 14;
    const GRAPH_DAMPING = 0.55;
    const GRAPH_ALPHA_DECAY = 0.94;
    const GRAPH_ALPHA_FLOOR = 0.02;
    const GRAPH_DRAG_ALPHA_FLOOR = 0.12;
    const GRAPH_RELAX_SWEEPS = 3;
    const GRAPH_NODE_RADIUS_BASE = 3.5;
    const GRAPH_NODE_RADIUS_PER_DEGREE = 2.4;
    const GRAPH_NODE_RADIUS_MAX = 13;
    // Room a name needs on screen: about 18 characters at 11px, and one line tall.
    const LABEL_ROOM_W = 55, LABEL_ROOM_H = 12;

    // Colours live here so a light theme can repaint the graph without touching
    // the layout: setTheme merges overrides onto these dark defaults.
    const DARK_THEME = {
        bg: '#0e1116',
        edge: 'rgba(139, 154, 171, 0.22)', edgeLit: 'rgba(86, 203, 184, 0.75)',
        node: 'rgba(139, 154, 171, 0.55)', nodeLit: '#9ad6cf', active: '#56cbb8',
        unresolved: 'rgba(240, 181, 100, 0.45)', unresolvedEdge: 'rgba(240, 181, 100, 0.6)',
        // A focused note pushes the rest of the vault into the background; these
        // are the faded colours, so the focus reads as depth rather than a repaint.
        nodeDim: 'rgba(139, 154, 171, 0.16)', edgeDim: 'rgba(139, 154, 171, 0.07)',
        text: 'rgba(219, 227, 234, 0.75)', textLit: '#56cbb8',
        tip: 'rgba(20, 26, 33, 0.9)', tipText: '#dbe3ea', tipMuted: 'rgba(219, 227, 234, 0.6)'
    };

    // `sim` is the Rust-backed layout ({seed, tick}); without it the canvas runs
    // its own step() with the same constants.
    function create(canvas, onSelect, sim) {
        const ctx = canvas.getContext('2d');
        let nodes = [], edges = [], byId = new Map(), active = null, hover = null;
        // The clicked note. While it is held every other note fades and its own
        // name is drawn in full; the selection ends on a click on empty space,
        // on Escape, or when the node itself leaves the graph.
        let selected = null;
        // How many notes the last draw() faded, for probes and tests.
        let dimmedDrawn = 0;
        let order = [], simEdges = [], indexById = new Map(), needsSeed = false;
        // Each backend request carries a ticket; `inflight` is the ticket being
        // waited for, 0 when none is. pause() and a fresh seed move on to a new
        // ticket, so an answer for an older layout or a closed view is dropped and
        // never schedules another frame.
        let ticket = 0, inflight = 0;
        // Hidden means no frames and no backend requests at all. The data and the
        // positions are kept, so showing it again carries on where it was.
        let visible = true;
        let backendHolds = false;      // the backend has a layout of ours to forget
        // The backend's name for the current layout: new on every seed, and taken
        // from the clock so it keeps increasing across a page reload.
        let layout = 0;
        let raw = { nodes: [], edges: [] }, total = { nodes: 0, edges: 0 };
        // Busiest notes first: names are drawn where they have room, in this order.
        let labelOrder = [];
        let labelsDrawn = 0;
        // A backend that refuses, or answers with nothing, hands the physics back
        // to this canvas instead of waiting on a frame that never lands.
        let backendLive = !!sim;
        let alpha = 0, raf = 0, drag = null, pan = null, mouse = { x: -1e4, y: -1e4 };
        // The camera has a frame of its own: a pan repaints on the display's
        // rhythm whether or not the layout is moving, and never waits on Rust.
        let panRaf = 0;
        let W = 0, H = 0, dpr = 1;
        // cam.x/y is the world point sitting at the screen origin.
        let cam = { x: 0, y: 0, scale: 1 };
        let anchor = { x: 0, y: 0 };   // gravity target; panning does not move it
        let theme = { ...DARK_THEME };
        // labels: name every node instead of only the interesting ones;
        // tooltip: a hover card with degree and word count;
        // folderColors: paint each node in its folder's colour, with a legend.
        let opts = { labels: false, tooltip: true, folderColors: false, legend: true };

        const toScreen = (x, y) => ({ x: (x - cam.x) * cam.scale, y: (y - cam.y) * cam.scale });
        const toWorld = (sx, sy) => ({ x: sx / cam.scale + cam.x, y: sy / cam.scale + cam.y });
        const local = (ev) => {
            const rect = canvas.getBoundingClientRect();
            return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        };

        function resize() {
            const rect = canvas.getBoundingClientRect();
            dpr = window.devicePixelRatio || 1;
            W = Math.max(120, rect.width);
            H = Math.max(120, rect.height);
            canvas.width = Math.round(W * dpr);
            canvas.height = Math.round(H * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            draw();
        }

        function setData(rawNodes, rawEdges, activePath) {
            active = activePath || null;
            raw = { nodes: rawNodes, edges: rawEdges };
            build(sim && backendLive, true);
        }

        const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

        // The best-connected notes, and the edges between them, up to the ceilings
        // of whichever layout is running. A backend that fails mid-way hands a big
        // graph to step(), which is quadratic: it is cut down to the local ceilings
        // first instead of freezing the window.
        function build(onBackend, refresh) {
            const maxNodes = onBackend ? SIM_MAX_NODES : LOCAL_MAX_NODES;
            const maxEdges = onBackend ? SIM_MAX_EDGES : LOCAL_MAX_EDGES;
            const rawNodes = raw.nodes, rawEdges = raw.edges;
            let list = rawNodes.slice();
            if (list.length > maxNodes) {
                list.sort((a, b) => b.degree - a.degree);
                const keep = new Set(list.slice(0, maxNodes).map(n => n.id));
                list = list.filter(n => keep.has(n.id));
            }
            const ids = new Set(list.map(n => n.id));
            const prev = new Map(nodes.map(n => [n.id, n]));
            const prevOrder = order, prevEdges = simEdges;
            nodes = list.map((n, i) => ({
                ...n,
                // Keep existing positions so an auto-save refresh doesn't scatter the layout.
                x: prev.has(n.id) ? prev.get(n.id).x : anchor.x + Math.cos(i * 2.4) * 60 + (i % 7) * 8,
                y: prev.has(n.id) ? prev.get(n.id).y : anchor.y + Math.sin(i * 2.4) * 60 + (i % 5) * 8,
                vx: prev.has(n.id) ? prev.get(n.id).vx : 0,
                vy: prev.has(n.id) ? prev.get(n.id).vy : 0,
                // The radius is the node's own room: repulsion, springs and the
                // contact rule all read it, so it must match the Rust layout.
                r: Math.min(GRAPH_NODE_RADIUS_MAX, GRAPH_NODE_RADIUS_BASE + Math.sqrt(n.degree) * GRAPH_NODE_RADIUS_PER_DEGREE),
                slot: i
            }));
            labelOrder = nodes.filter(n => n.degree >= 6).sort((a, b) => b.degree - a.degree);
            edges = rawEdges.filter(e => ids.has(e.from) && ids.has(e.to)).slice(0, maxEdges);
            total = { nodes: rawNodes.length, edges: rawEdges.length };
            // Rebuilt once per data change, not once per frame: step() and draw()
            // both look nodes up by id, and 380 allocations per frame is a stutter.
            byId = new Map(nodes.map(x => [x.id, x]));
            // A focus on a note that is no longer drawn is no focus at all.
            if (selected && !byId.has(selected.id)) selected = null;
            // The Rust layout runs in the order we draw: ids, flat index pairs, and
            // the positions it already has, so a refresh nudges instead of scattering.
            order = nodes.map(n => n.id);
            indexById = new Map(order.map((id, i) => [id, i]));
            simEdges = edges.flatMap(e => [indexById.get(e.from), indexById.get(e.to)]);
            // A refresh with the same notes and the same links leaves the layout as
            // it is: only names, colours and the highlight can differ, so it is a
            // redraw. Re-seeding here shook a settled graph on every index refresh.
            if (refresh && sameList(prevOrder, order) && sameList(prevEdges, simEdges)) {
                draw();
                return;
            }
            needsSeed = true;
            ticket++;                   // an answer about the previous data is stale
            inflight = 0;
            // New nodes need a real settle; a plain refresh only nudges.
            const fresh = prev.size && list.every(n => prev.has(n.id));
            alpha = fresh ? Math.max(alpha, 0.15) : 1;
            if (!fresh) fit();
            kick();
        }

        function neighborsOf(id) {
            const set = new Set();
            for (const e of edges) {
                if (e.from === id) set.add(e.to);
                if (e.to === id) set.add(e.from);
            }
            return set;
        }

        // Frame every node in the viewport.
        function fit() {
            if (!nodes.length) { cam = { x: 0, y: 0, scale: 1 }; draw(); return; }
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (const p of nodes) {
                x0 = Math.min(x0, p.x - p.r); y0 = Math.min(y0, p.y - p.r);
                x1 = Math.max(x1, p.x + p.r); y1 = Math.max(y1, p.y + p.r);
            }
            anchor = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
            const pad = 36;
            const bw = (x1 - x0) + pad * 2, bh = (y1 - y0) + pad * 2;
            cam.scale = clamp(Math.min(W / bw, H / bh), MIN_SCALE, MAX_SCALE);
            cam.x = anchor.x - (W / cam.scale) / 2;
            cam.y = anchor.y - (H / cam.scale) / 2;
            draw();
        }

        // Zoom keeping the screen point `at` fixed in world space.
        function zoomBy(factor, at) {
            const p = at || { x: W / 2, y: H / 2 };
            const before = toWorld(p.x, p.y);
            cam.scale = clamp(cam.scale * factor, MIN_SCALE, MAX_SCALE);
            cam.x = before.x - p.x / cam.scale;
            cam.y = before.y - p.y / cam.scale;
            draw();
        }

        // Same rule as the Rust layout: room is measured in node sizes, a hub's
        // springs are weak, and a 1,000-note vault needs a bigger map than 20 notes.
        function step() {
            const n = nodes.length;
            if (!n) {
                // Nothing to simulate: stop the loop instead of spinning forever.
                alpha = 0;
                return;
            }
            const rep = GRAPH_REPULSION * (1 + n / GRAPH_REPULSION_NODES);
            const gravity = GRAPH_GRAVITY / (1 + n / GRAPH_GRAVITY_NODES);
            // Repulsion (cheap, capped range)
            for (let i = 0; i < n; i++) {
                const a = nodes[i];
                for (let j = i + 1; j < n; j++) {
                    const b = nodes[j];
                    let dx = a.x - b.x, dy = a.y - b.y;
                    let d2 = dx * dx + dy * dy;
                    if (d2 > GRAPH_REPULSION_RANGE2) continue;
                    if (d2 < 1) { d2 = 1; dx = 1; dy = 0.5; }
                    const d = Math.sqrt(d2);
                    const need = (a.r + b.r) * GRAPH_CONTACT_GAP;
                    let f = rep * need * need / 100 / d2 * alpha;
                    if (d < need) {
                        // A cooled layout must never keep two notes overlapping, so
                        // this push does not wait for alpha.
                        f += GRAPH_CONTACT * (need - d);
                    }
                    a.vx += (dx / d) * f; a.vy += (dy / d) * f;
                    b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
                }
            }
            // Springs: stiffness follows the less-connected end, so a hub is not
            // dragged by a hundred links, and the rest length grows with the busier
            // end so its spokes have room to spread around it.
            for (const e of edges) {
                const a = byId.get(e.from), b = byId.get(e.to);
                if (!a || !b) continue;
                const dx = b.x - a.x, dy = b.y - a.y;
                const d = Math.sqrt(dx * dx + dy * dy) || 1;
                const da = a.degree, db = b.degree;
                const rest = GRAPH_SPRING_REST + GRAPH_REST_PER_DEGREE * Math.sqrt(Math.max(da, db));
                const stiff = GRAPH_SPRING / Math.max(1, Math.min(da, db));
                const f = ((d - rest) / d) * stiff * alpha;
                a.vx += dx * f; a.vy += dy * f;
                b.vx -= dx * f; b.vy -= dy * f;
            }
            // Gravity toward the graph's own centre, so panning never drags it.
            for (const p of nodes) {
                p.vx += (anchor.x - p.x) * gravity * alpha;
                p.vy += (anchor.y - p.y) * gravity * alpha;
                if (drag && drag.id === p.id) { p.vx = p.vy = 0; continue; }
                p.x += clamp(p.vx, -GRAPH_VELOCITY_CLAMP, GRAPH_VELOCITY_CLAMP);
                p.y += clamp(p.vy, -GRAPH_VELOCITY_CLAMP, GRAPH_VELOCITY_CLAMP);
                p.vx *= GRAPH_DAMPING; p.vy *= GRAPH_DAMPING;
            }
            relax();
            // While a node is held, the layout stays awake at a gentle energy:
            // neighbours follow it smoothly instead of pulsing kick → settle → kick.
            alpha = drag ? Math.max(alpha * GRAPH_ALPHA_DECAY, GRAPH_DRAG_ALPHA_FLOOR) : alpha * GRAPH_ALPHA_DECAY;
        }

        // Contact relaxation, straight on positions: forces alone leave a cooled
        // layout with notes drawn over each other. Binned by cell so it stays cheap.
        function relax() {
            for (let sweep = 0; sweep < GRAPH_RELAX_SWEEPS; sweep++) {
                const bins = new Map();
                for (const p of nodes) {
                    const key = `${Math.floor(p.x / GRAPH_CELL)},${Math.floor(p.y / GRAPH_CELL)}`;
                    const group = bins.get(key);
                    if (group) group.push(p); else bins.set(key, [p]);
                }
                for (const p of nodes) {
                    const held = drag && drag.id === p.id;
                    const gx = Math.floor(p.x / GRAPH_CELL), gy = Math.floor(p.y / GRAPH_CELL);
                    for (let dx = -1; dx <= 1; dx++) {
                        for (let dy = -1; dy <= 1; dy++) {
                            const group = bins.get(`${gx + dx},${gy + dy}`);
                            if (!group) continue;
                            for (const q of group) {
                                // One half of each pair only, or both push twice.
                                if (q.slot <= p.slot) continue;
                                const need = (p.r + q.r) * GRAPH_CONTACT_GAP;
                                const ddx = q.x - p.x, ddy = q.y - p.y;
                                const d = Math.hypot(ddx, ddy);
                                if (d >= need || d < 1e-6) continue;
                                const qHeld = drag && drag.id === q.id;
                                const push = (need - d) / (held || qHeld ? 2 : 4);
                                if (!held) { p.x -= ddx / d * push * 2; p.y -= ddy / d * push * 2; }
                                if (!qHeld) { q.x += ddx / d * push * 2; q.y += ddy / d * push * 2; }
                            }
                        }
                    }
                }
            }
        }

        // Folder → label, colour and node count, busiest folder first. Links to
        // notes nobody has written get a row of their own in the ghost colour.
        function legendRows() {
            if (!opts.folderColors || !opts.legend) return [];
            const byFolder = new Map();
            let ghosts = 0;
            for (const p of nodes) {
                if (p.unresolved) { ghosts++; continue; }
                if (!p.color) continue;
                const key = p.folder || '';
                if (!byFolder.has(key)) {
                    byFolder.set(key, {
                        label: key ? key.replace(/\//g, ' / ') : 'vault root', color: p.color, count: 0
                    });
                }
                byFolder.get(key).count++;
            }
            const rows = [...byFolder.values()].sort(
                (a, b) => b.count - a.count || a.label.localeCompare(b.label));
            if (ghosts) rows.push({ label: '(outside the vault)', color: theme.unresolved, count: ghosts });
            return rows;
        }

        function drawLegend() {
            const rows = legendRows().slice(0, 14);
            if (rows.length < 2) return;
            const fontPx = Math.round(10.5 * clamp(cam.scale, 0.8, 1.3));
            ctx.font = `${fontPx}px "Segoe UI", system-ui, sans-serif`;
            ctx.textAlign = 'left';
            let w = 0;
            for (const row of rows) w = Math.max(w, ctx.measureText(row.label).width);
            const rowH = fontPx + 5;
            const bw = w + 30, bh = rows.length * rowH + 10;
            const x = W - bw - 8, y = 8;
            ctx.fillStyle = theme.tip;
            ctx.fillRect(x, y, bw, bh);
            rows.forEach((row, i) => {
                const baseline = y + 8 + rowH * i + fontPx - 1;
                ctx.fillStyle = row.color;
                ctx.fillRect(x + 8, baseline - fontPx + 2, 9, 9);
                ctx.fillStyle = theme.tipText;
                ctx.fillText(row.label, x + 22, baseline);
                ctx.fillStyle = theme.tipMuted;
                ctx.fillText(String(row.count), x + bw - 10, baseline);
            });
        }

        function draw() {
            ctx.clearRect(0, 0, W, H);
            ctx.fillStyle = theme.bg;
            ctx.fillRect(0, 0, W, H);
            const focusId = hover ? hover.id : (selected ? selected.id : active);
            const focusSet = focusId ? neighborsOf(focusId) : null;
            // Fading belongs to the click, not to a cursor passing through: hover
            // lights a neighbourhood, a selection dimms everything else.
            const dim = !!selected;
            dimmedDrawn = 0;

            ctx.lineWidth = 1;
            for (const e of edges) {
                const a = byId.get(e.from), b = byId.get(e.to);
                if (!a || !b) continue;
                const p1 = toScreen(a.x, a.y), p2 = toScreen(b.x, b.y);
                const lit = focusId && (e.from === focusId || e.to === focusId);
                ctx.strokeStyle = lit ? theme.edgeLit : (dim ? theme.edgeDim : theme.edge);
                ctx.beginPath();
                ctx.moveTo(p1.x, p1.y);
                ctx.lineTo(p2.x, p2.y);
                ctx.stroke();
            }

            const fontPx = Math.round(11 * clamp(cam.scale, 0.75, 1.5));
            ctx.font = `${fontPx}px "Segoe UI", system-ui, sans-serif`;
            ctx.textAlign = 'center';
            for (const p of nodes) {
                const s = toScreen(p.x, p.y);
                const isActive = p.path === active;
                const lit = focusId && (p.id === focusId || (focusSet && focusSet.has(p.id)));
                const r = (isActive ? p.r + 2.5 : p.r) * cam.scale;
                if (s.x < -40 || s.x > W + 40 || s.y < -40 || s.y > H + 40) continue;
                ctx.beginPath();
                ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
                // A folder colour keeps its identity when hovered; the lit ring says
                // "this one is under the cursor" instead of repainting it teal.
                ctx.fillStyle = isActive ? theme.active
                    : lit ? theme.nodeLit
                    : dim ? theme.nodeDim
                    : p.unresolved ? theme.unresolved
                    : (opts.folderColors && p.color) ? p.color
                    : theme.node;
                if (dim && !lit && !isActive) dimmedDrawn++;
                ctx.fill();
                if (lit && !isActive) {
                    ctx.strokeStyle = theme.edgeLit;
                    ctx.lineWidth = 1.5;
                    ctx.stroke();
                    ctx.lineWidth = 1;
                }
                if (p.unresolved) {
                    ctx.strokeStyle = theme.unresolvedEdge;
                    ctx.setLineDash([3, 3]);
                    ctx.stroke();
                    ctx.setLineDash([]);
                }
            }

            // Names go on where they have room. The note you are looking at is always
            // named; the rest are named busiest-first, and a name that would land on
            // another name is left out. In a 200-note vault that is the difference
            // between a map and a wall of text. "Name every note" is the user's own
            // request, so it names every note.
            // Drawn name centres, bucketed so a name can ask whether it has room.
            // The room is the name's own box, checked exactly: a name two rows above
            // is fine, a name one pixel too close is not.
            const rooms = new Map();
            const named = new Set();
            labelsDrawn = 0;
            const bucket = (sx, sy) => `${Math.floor(sx / LABEL_ROOM_W)},${Math.floor(sy / LABEL_ROOM_H)}`;
            const roomFree = (sx, sy) => {
                const gx = Math.floor(sx / LABEL_ROOM_W), gy = Math.floor(sy / LABEL_ROOM_H);
                for (let dx = -2; dx <= 2; dx++) {
                    for (let dy = -1; dy <= 1; dy++) {
                        for (const q of rooms.get(`${gx + dx},${gy + dy}`) || []) {
                            if (Math.abs(q.x - sx) < LABEL_ROOM_W && Math.abs(q.y - sy) < LABEL_ROOM_H) return false;
                        }
                    }
                }
                return true;
            };
            // A name is shortened to fit the crowd; the note you selected is shown
            // whole, because you asked for it.
            const paintLabel = (p, sx, sy, colour, needsRoom, full) => {
                if (needsRoom && !roomFree(sx, sy)) return;
                const group = rooms.get(bucket(sx, sy));
                if (group) group.push({ x: sx, y: sy }); else rooms.set(bucket(sx, sy), [{ x: sx, y: sy }]);
                named.add(p.id);
                ctx.fillStyle = colour;
                ctx.fillText(full || p.name.length <= 18 ? p.name : p.name.slice(0, 17) + '…', sx, sy);
                labelsDrawn++;
            };
            // The selected note is named in full first, so it claims its room before
            // the crowd takes it, and only while it is selected.
            if (selected) {
                const s = toScreen(selected.x, selected.y);
                paintLabel(selected, s.x, s.y + selected.r * cam.scale + fontPx, theme.textLit, false, true);
            }
            for (const p of nodes) {
                const s = toScreen(p.x, p.y);
                if (s.x < -40 || s.x > W + 40 || s.y < -40 || s.y > H + 40) continue;
                const isActive = p.path === active;
                const lit = focusId && (p.id === focusId || (focusSet && focusSet.has(p.id)));
                if (isActive || lit) {
                    paintLabel(p, s.x, s.y + (isActive ? p.r + 2.5 : p.r) * cam.scale + fontPx,
                        isActive ? theme.textLit : theme.text, false);
                }
            }
            const nameEverything = opts.labels && cam.scale > 0.45;
            for (const p of nameEverything ? nodes : labelOrder) {
                if (named.has(p.id)) continue;
                const s = toScreen(p.x, p.y);
                if (s.x < -40 || s.x > W + 40 || s.y < -40 || s.y > H + 40) continue;
                paintLabel(p, s.x, s.y + p.r * cam.scale + fontPx, theme.text, !nameEverything);
            }

            drawLegend();

            if (opts.tooltip && hover) {
                const detail = `${hover.degree} link${hover.degree === 1 ? '' : 's'}` +
                    (hover.words ? ` · ${hover.words} words` : '') +
                    (hover.folder ? ` · ${hover.folder.replace(/\//g, ' / ')}` : '');
                ctx.font = `${Math.round(11 * clamp(cam.scale, 0.8, 1.4))}px "Segoe UI", system-ui, sans-serif`;
                ctx.textAlign = 'left';
                const w = Math.max(ctx.measureText(hover.name).width, ctx.measureText(detail).width) + 14;
                const x = clamp(mouse.x + 12, 4, Math.max(4, W - w));
                const y = clamp(mouse.y - 36, 4, Math.max(4, H - 44));
                ctx.fillStyle = theme.tip;
                ctx.fillRect(x, y, w, 42);
                ctx.fillStyle = theme.tipText;
                ctx.fillText(hover.name.length > 26 ? hover.name.slice(0, 25) + '…' : hover.name, x + 7, y + 17);
                ctx.fillStyle = theme.tipMuted;
                ctx.fillText(detail, x + 7, y + 32);
            }
        }

        // A pointer event can arrive faster than the screen refreshes. The handler
        // only records where the pointer went; the frame applies it once per frame,
        // so a drag lands on the display's rhythm instead of jittering between events.
        function applyDrag() {
            if (!drag) return;
            drag.node.x = drag.tx;
            drag.node.y = drag.ty;
        }

        function applyPan() {
            if (!pan) return;
            cam.x = pan.cx - (pan.px - pan.sx) / cam.scale;
            cam.y = pan.cy - (pan.py - pan.sy) / cam.scale;
        }

        // The layout loop used to carry the pan, and the Rust branch of it never
        // applied it: the view sat still for the whole drag and jumped on release.
        function schedulePan() {
            if (!visible || panRaf) return;
            panRaf = requestAnimationFrame(() => {
                panRaf = 0;
                applyPan();
                draw();
            });
        }

        // false means the backend has nothing to say, which is how the canvas
        // learns it is on its own again.
        function applyTick(tick) {
            // An answer for a different number of nodes is no answer: applying it
            // would write undefined positions into the layout.
            if (!tick || !Array.isArray(tick.positions) || tick.positions.length !== nodes.length * 2) return false;
            for (let i = 0; i < nodes.length; i++) {
                nodes[i].x = tick.positions[2 * i];
                nodes[i].y = tick.positions[2 * i + 1];
            }
            alpha = tick.alpha ?? 0;
            return true;
        }

        // One frame per call: the answer repaints, and while there is still energy
        // (or a drag pinning a node) the next frame is asked for.
        function tickBackend(seed) {
            const mine = ++ticket;
            inflight = mine;
            const held = drag ? indexById.get(drag.id) : undefined;
            const hold = drag && held !== undefined ? [held, drag.tx, drag.ty] : null;
            if (seed) { backendHolds = true; layout = Math.max(Date.now(), layout + 1); }
            const request = seed
                ? sim.seed(order, simEdges, nodes.flatMap(n => [n.x, n.y]), alpha, layout)
                : sim.tick(hold, layout);
            const stale = () => inflight !== mine;
            request.then((tick) => {
                if (stale()) return;
                inflight = 0;
                if (!applyTick(tick)) { fallBack(); return; }
                draw();
                if (alpha > 0.02 || drag) kick();
            }).catch(() => {
                if (stale()) return;
                inflight = 0;
                fallBack();
            });
            draw();
        }

        // The backend is gone for this graph: carry on locally, within the local
        // ceilings, from the positions already on screen.
        function fallBack() {
            backendLive = false;
            if (nodes.length > LOCAL_MAX_NODES || edges.length > LOCAL_MAX_EDGES) {
                const at = new Map(nodes.map(n => [n.id, n]));
                build(false);
                for (const n of nodes) {
                    const was = at.get(n.id);
                    if (was) { n.x = was.x; n.y = was.y; }
                }
            }
            alpha = Math.max(alpha, 0.3);
            kick();
        }

        function pause() {
            if (!visible) return;
            visible = false;
            if (raf) cancelAnimationFrame(raf);
            if (panRaf) cancelAnimationFrame(panRaf);
            raf = 0; panRaf = 0;
            ticket++;
            inflight = 0;
            // The backend forgets this layout; showing it again seeds from the
            // positions kept here.
            if (sim && backendLive && backendHolds) {
                needsSeed = true;
                backendHolds = false;
                if (sim.stop) sim.stop(layout);
            }
            drag = null; pan = null;
        }

        function resume() {
            if (visible) return;
            visible = true;
            if (alpha > 0.02) kick();
            else draw();
        }

        function kick() {
            if (!visible || raf || inflight) return;
            const loop = () => {
                raf = 0;
                applyPan();                    // a layout frame draws the camera as it is now
                if (sim && backendLive) {      // physics in Rust, one call per frame
                    tickBackend(needsSeed);
                    needsSeed = false;
                    return;                   // tickBackend schedules the next kick
                }
                if (drag) applyDrag();                  // neighbours follow the held node
                step();
                draw();
                if (alpha > 0.02 || drag) { raf = requestAnimationFrame(loop); } else { raf = 0; }
            };
            raf = requestAnimationFrame(loop);
        }

        // Hit test in world space, generous by the zoom level.
        function nodeAt(wx, wy) {
            const slack = 6 / cam.scale;
            for (let i = nodes.length - 1; i >= 0; i--) {
                const p = nodes[i];
                const dx = wx - p.x, dy = wy - p.y;
                if (dx * dx + dy * dy <= (p.r + slack) * (p.r + slack)) return p;
            }
            return null;
        }

        function onMove(ev) {
            const p = local(ev);
            mouse = p;
            const w = toWorld(p.x, p.y);
            if (drag) {
                drag.tx = w.x; drag.ty = w.y;
                if (Math.abs(p.x - drag.sx) + Math.abs(p.y - drag.sy) > 3) drag.moved = true;
                kick();
                return;
            }
            if (pan) {
                pan.px = p.x; pan.py = p.y;
                if (Math.abs(p.x - pan.sx) + Math.abs(p.y - pan.sy) > 2) pan.moved = true;
                schedulePan();
                return;
            }
            const hit = nodeAt(w.x, w.y);
            if (hit !== hover) { hover = hit; draw(); }
            canvas.style.cursor = hit ? 'pointer' : 'grab';
        }

        function onDown(ev) {
            canvas.tabIndex = 0;
            canvas.focus();
            const p = local(ev);
            const hit = nodeAt(p.x / cam.scale + cam.x, p.y / cam.scale + cam.y);
            if (hit) drag = { id: hit.id, node: hit, sx: p.x, sy: p.y, tx: hit.x, ty: hit.y, moved: false };
            else pan = { sx: p.x, sy: p.y, px: p.x, py: p.y, cx: cam.x, cy: cam.y, moved: false };
            canvas.style.cursor = hit ? 'grabbing' : 'move';
            // Keep tracking outside the pane: a drag that wanders off the canvas
            // should follow the pointer, not snap back when the cursor leaves.
            if (typeof document !== 'undefined') {
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            }
        }

        function onUp(ev) {
            const p = local(ev);
            const hit = nodeAt(p.x / cam.scale + cam.x, p.y / cam.scale + cam.y);
            const wasDrag = drag, wasPan = pan;
            // Land the final position now, even if no frame ran since the last move.
            if (drag) applyDrag();
            if (pan) applyPan();
            drag = null; pan = null;
            if (typeof document !== 'undefined') {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            }
            canvas.style.cursor = hit ? 'pointer' : 'default';
            // A click (no movement) focuses the node: the rest fades, its name is
            // drawn in full. Double-clicking it opens the note (see dblclick). A
            // drag just moves the node; a click on empty space clears the focus.
            if (hit && wasDrag && wasDrag.node === hit && !wasDrag.moved) selected = hit;
            else if (!hit && wasPan && !wasPan.moved) selected = null;
            draw();
        }

        canvas.addEventListener('mousemove', onMove);
        canvas.addEventListener('mousedown', onDown);
        canvas.addEventListener('mouseup', onUp);

        canvas.addEventListener('mouseleave', () => {
            // Hover only: a drag or pan is still tracked on the document.
            hover = null;
            canvas.style.cursor = drag || pan ? canvas.style.cursor : 'default';
            draw();
        });

        canvas.addEventListener('wheel', (ev) => {
            ev.preventDefault();
            zoomBy(ev.deltaY < 0 ? 1.12 : 0.89, local(ev));
        }, { passive: false });

        // On a node that is a request to open it; on empty space it frames the graph.
        canvas.addEventListener('dblclick', (ev) => {
            const p = local(ev);
            const hit = nodeAt(p.x / cam.scale + cam.x, p.y / cam.scale + cam.y);
            if (hit) { if (onSelect) onSelect(hit); }
            else fit();
        });

        canvas.addEventListener('keydown', (ev) => {
            if (ev.key === '+' || ev.key === '=') { zoomBy(1.15); ev.preventDefault(); }
            else if (ev.key === '-' || ev.key === '_') { zoomBy(0.87); ev.preventDefault(); }
            else if (ev.key === '0') { fit(); ev.preventDefault(); }
            else if (ev.key === 'Escape' && selected) {
                // Clear the focus; the app's own Escape still leaves graph view.
                selected = null;
                draw();
            }
        });

        window.addEventListener('resize', resize);
        resize();

        const api = {
            setData, resize, redraw: draw, fit, zoomBy, pause, resume,
            visible: () => visible,
            // How much of the graph is drawn, against how much there is.
            shown: () => ({ nodes: nodes.length, edges: edges.length, ofNodes: total.nodes, ofEdges: total.edges }),
            setActive: (p) => { active = p; draw(); },
            // The focused note, if any, and how many notes the last frame faded.
            selected: () => (selected ? { id: selected.id, name: selected.name, degree: selected.degree } : null),
            select: (id) => { selected = id === null ? null : (byId.get(id) || null); draw(); },
            dimmed: () => dimmedDrawn,
            camera: () => ({ ...cam }),
            positions: () => nodes.map(n => ({ id: n.id, x: n.x, y: n.y, r: n.r })),
            // Dev probe: how crowded the pane is right now, in screen pixels.
            crowdingStats: () => {
                const scale = cam.scale;
                const bins = new Map();
                for (const p of nodes) {
                    const key = `${Math.floor(p.x * scale / 60)},${Math.floor(p.y * scale / 60)}`;
                    const group = bins.get(key);
                    if (group) group.push(p); else bins.set(key, [p]);
                }
                let overlapping = 0;
                let nearest = Infinity;
                for (const p of nodes) {
                    const gx = Math.floor(p.x * scale / 60), gy = Math.floor(p.y * scale / 60);
                    for (let dx = -2; dx <= 2; dx++) {
                        for (let dy = -2; dy <= 2; dy++) {
                            for (const q of bins.get(`${gx + dx},${gy + dy}`) || []) {
                                if (q.slot <= p.slot) continue;
                                const d = Math.hypot((q.x - p.x) * scale, (q.y - p.y) * scale);
                                nearest = Math.min(nearest, d);
                                if (d < (p.r + q.r) * scale) overlapping++;
                            }
                        }
                    }
                }
                return { nodes: nodes.length, edges: edges.length, overlapping,
                         nearestScreen: nodes.length ? nearest : 0, labels: labelsDrawn, scale };
            },
            setTheme: (t) => { theme = { ...DARK_THEME, ...(t || {}) }; draw(); },
            setOptions: (o) => { opts = { ...opts, ...(o || {}) }; draw(); },
            options: () => ({ ...opts }),
            hoverInfo: () => (hover ? {
                id: hover.id, name: hover.name, degree: hover.degree,
                words: hover.words || 0, folder: hover.folder || ''
            } : null),
            legend: () => legendRows(),
            dragging: () => (drag ? { id: drag.id, moved: drag.moved } : null),
            nodeCount: () => nodes.length,
            backend: () => (sim && backendLive ? 'rust' : 'local')
        };
        canvas.graph = api;   // handle for dev probes (tests/*.mjs, the IPC harness)
        return api;
    }

    window.ZephyrGraph = { create };
})();
