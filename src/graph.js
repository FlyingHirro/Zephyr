// Zephyr Graph — tiny force-directed canvas renderer, no dependencies.
// The layout lives in world coordinates and the camera is separate from it:
// drag empty space to pan, wheel to zoom, double-click (or 0) to frame the
// whole graph, drag a node to move it, click a node to open its note.
(function () {
    'use strict';

    const MAX_NODES = 380;
    const MIN_SCALE = 0.2, MAX_SCALE = 4;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    function create(canvas, onSelect) {
        const ctx = canvas.getContext('2d');
        let nodes = [], edges = [], active = null, hover = null;
        let alpha = 0, raf = 0, drag = null, pan = null, mouse = { x: -1e4, y: -1e4 };
        let W = 0, H = 0, dpr = 1;
        // cam.x/y is the world point sitting at the screen origin.
        let cam = { x: 0, y: 0, scale: 1 };
        let anchor = { x: 0, y: 0 };   // gravity target; panning does not move it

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
            let list = rawNodes.slice();
            if (list.length > MAX_NODES) {
                list.sort((a, b) => b.degree - a.degree);
                const keep = new Set(list.slice(0, MAX_NODES).map(n => n.id));
                list = list.filter(n => keep.has(n.id));
            }
            const ids = new Set(list.map(n => n.id));
            const prev = new Map(nodes.map(n => [n.id, n]));
            nodes = list.map((n, i) => ({
                ...n,
                // Keep existing positions so an auto-save refresh doesn't scatter the layout.
                x: prev.has(n.id) ? prev.get(n.id).x : anchor.x + Math.cos(i * 2.4) * 60 + (i % 7) * 8,
                y: prev.has(n.id) ? prev.get(n.id).y : anchor.y + Math.sin(i * 2.4) * 60 + (i % 5) * 8,
                vx: prev.has(n.id) ? prev.get(n.id).vx : 0,
                vy: prev.has(n.id) ? prev.get(n.id).vy : 0,
                r: Math.min(13, 3.5 + Math.sqrt(n.degree) * 2.4)
            }));
            edges = rawEdges.filter(e => ids.has(e.from) && ids.has(e.to));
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

        function step() {
            const n = nodes.length;
            if (!n) {
                // Nothing to simulate: stop the loop instead of spinning forever.
                alpha = 0;
                return;
            }
            // Repulsion (cheap, capped range)
            for (let i = 0; i < n; i++) {
                const a = nodes[i];
                for (let j = i + 1; j < n; j++) {
                    const b = nodes[j];
                    let dx = a.x - b.x, dy = a.y - b.y;
                    let d2 = dx * dx + dy * dy;
                    if (d2 > 40000) continue;
                    if (d2 < 1) { d2 = 1; dx = 1; dy = 0.5; }
                    const f = (2600 / d2) * alpha;
                    const d = Math.sqrt(d2);
                    a.vx += (dx / d) * f; a.vy += (dy / d) * f;
                    b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
                }
            }
            // Springs
            const byId = new Map(nodes.map(x => [x.id, x]));
            for (const e of edges) {
                const a = byId.get(e.from), b = byId.get(e.to);
                if (!a || !b) continue;
                const dx = b.x - a.x, dy = b.y - a.y;
                const d = Math.sqrt(dx * dx + dy * dy) || 1;
                const f = ((d - 78) / d) * 0.12 * alpha;
                a.vx += dx * f; a.vy += dy * f;
                b.vx -= dx * f; b.vy -= dy * f;
            }
            // Gravity toward the graph's own centre, so panning never drags it.
            for (const p of nodes) {
                p.vx += (anchor.x - p.x) * 0.0016 * alpha;
                p.vy += (anchor.y - p.y) * 0.0016 * alpha;
                if (drag && drag.id === p.id) { p.vx = p.vy = 0; continue; }
                p.x += Math.max(-14, Math.min(14, p.vx));
                p.y += Math.max(-14, Math.min(14, p.vy));
                p.vx *= 0.55; p.vy *= 0.55;
            }
            alpha *= 0.94;
        }

        function draw() {
            ctx.clearRect(0, 0, W, H);
            ctx.fillStyle = '#0e1116';
            ctx.fillRect(0, 0, W, H);
            const focusId = hover ? hover.id : active;
            const focusSet = focusId ? neighborsOf(focusId) : null;
            const byId = new Map(nodes.map(x => [x.id, x]));

            ctx.lineWidth = 1;
            for (const e of edges) {
                const a = byId.get(e.from), b = byId.get(e.to);
                if (!a || !b) continue;
                const p1 = toScreen(a.x, a.y), p2 = toScreen(b.x, b.y);
                const lit = focusId && (e.from === focusId || e.to === focusId);
                ctx.strokeStyle = lit ? 'rgba(86, 203, 184, 0.75)' : 'rgba(139, 154, 171, 0.22)';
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
                if (isActive) ctx.fillStyle = '#56cbb8';
                else if (p.unresolved) ctx.fillStyle = 'rgba(240, 181, 100, 0.45)';
                else if (lit) ctx.fillStyle = '#9ad6cf';
                else ctx.fillStyle = 'rgba(139, 154, 171, 0.55)';
                ctx.fill();
                if (p.unresolved) {
                    ctx.strokeStyle = 'rgba(240, 181, 100, 0.6)';
                    ctx.setLineDash([3, 3]);
                    ctx.stroke();
                    ctx.setLineDash([]);
                }
                if (isActive || lit || p.degree >= 6) {
                    ctx.fillStyle = isActive ? '#56cbb8' : 'rgba(219, 227, 234, 0.75)';
                    const label = p.name.length > 18 ? p.name.slice(0, 17) + '…' : p.name;
                    ctx.fillText(label, s.x, s.y + r + fontPx);
                }
            }
        }

        function kick() {
            if (raf) return;
            const loop = () => {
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

        canvas.addEventListener('mousemove', (ev) => {
            const p = local(ev);
            mouse = p;
            const w = toWorld(p.x, p.y);
            if (drag) {
                // Move the node itself: step() only freezes it, so without this
                // a node drag would leave the layout where it was.
                drag.node.x = w.x; drag.node.y = w.y;
                drag.moved = true;
                alpha = Math.max(alpha, 0.35);
                kick();
            } else if (pan) {
                cam.x = pan.cx - (p.x - pan.sx) / cam.scale;
                cam.y = pan.cy - (p.y - pan.sy) / cam.scale;
                pan.moved = true;
                draw();
            } else {
                const hit = nodeAt(w.x, w.y);
                if (hit !== hover) { hover = hit; draw(); }
                canvas.style.cursor = hit ? 'pointer' : 'grab';
            }
        });

        canvas.addEventListener('mousedown', (ev) => {
            canvas.tabIndex = 0;
            canvas.focus();
            const p = local(ev);
            const hit = nodeAt(p.x / cam.scale + cam.x, p.y / cam.scale + cam.y);
            if (hit) drag = { id: hit.id, node: hit, moved: false };
            else pan = { sx: p.x, sy: p.y, cx: cam.x, cy: cam.y, moved: false };
            canvas.style.cursor = hit ? 'grabbing' : 'move';
        });

        canvas.addEventListener('mouseup', (ev) => {
            const p = local(ev);
            const hit = nodeAt(p.x / cam.scale + cam.x, p.y / cam.scale + cam.y);
            const wasDrag = drag;
            drag = null; pan = null;
            canvas.style.cursor = hit ? 'pointer' : 'default';
            // A click (no movement) on a node opens its note; a drag just moves it.
            if (hit && wasDrag && wasDrag.node === hit && !wasDrag.moved && onSelect) onSelect(hit);
        });

        canvas.addEventListener('mouseleave', () => {
            hover = null; drag = null; pan = null;
            canvas.style.cursor = 'default';
            draw();
        });

        canvas.addEventListener('wheel', (ev) => {
            ev.preventDefault();
            zoomBy(ev.deltaY < 0 ? 1.12 : 0.89, local(ev));
        }, { passive: false });

        canvas.addEventListener('dblclick', () => fit());

        canvas.addEventListener('keydown', (ev) => {
            if (ev.key === '+' || ev.key === '=') { zoomBy(1.15); ev.preventDefault(); }
            else if (ev.key === '-' || ev.key === '_') { zoomBy(0.87); ev.preventDefault(); }
            else if (ev.key === '0') { fit(); ev.preventDefault(); }
        });

        window.addEventListener('resize', resize);
        resize();

        const api = {
            setData, resize, redraw: draw, fit, zoomBy,
            setActive: (p) => { active = p; draw(); },
            camera: () => ({ ...cam }),
            positions: () => nodes.map(n => ({ id: n.id, x: n.x, y: n.y }))
        };
        canvas.graph = api;   // handle for dev probes (tests/*.mjs, the IPC harness)
        return api;
    }

    window.ZephyrGraph = { create };
})();
