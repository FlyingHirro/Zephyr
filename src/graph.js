// Zephyr Graph — tiny force-directed canvas renderer, no dependencies.
(function () {
    'use strict';

    const MAX_NODES = 380;

    function create(canvas, onSelect) {
        const ctx = canvas.getContext('2d');
        let nodes = [], edges = [], active = null, hover = null;
        let alpha = 0, raf = 0, drag = null, mouse = { x: -1e4, y: -1e4 };
        let W = 0, H = 0, dpr = 1;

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
                x: prev.has(n.id) ? prev.get(n.id).x : W / 2 + Math.cos(i * 2.4) * 60 + (i % 7) * 8,
                y: prev.has(n.id) ? prev.get(n.id).y : H / 2 + Math.sin(i * 2.4) * 60 + (i % 5) * 8,
                vx: prev.has(n.id) ? prev.get(n.id).vx : 0,
                vy: prev.has(n.id) ? prev.get(n.id).vy : 0,
                r: Math.min(13, 3.5 + Math.sqrt(n.degree) * 2.4)
            }));
            edges = rawEdges.filter(e => ids.has(e.from) && ids.has(e.to));
            // New nodes need a real settle; a plain refresh only nudges.
            alpha = prev.size && list.every(n => prev.has(n.id)) ? Math.max(alpha, 0.15) : 1;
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
            // Gravity toward centre
            for (const p of nodes) {
                p.vx += (W / 2 - p.x) * 0.0016 * alpha;
                p.vy += (H / 2 - p.y) * 0.0016 * alpha;
                if (drag && drag.id === p.id) { p.vx = p.vy = 0; continue; }
                p.x += Math.max(-14, Math.min(14, p.vx));
                p.y += Math.max(-14, Math.min(14, p.vy));
                p.vx *= 0.55; p.vy *= 0.55;
                p.x = Math.max(16, Math.min(W - 16, p.x));
                p.y = Math.max(16, Math.min(H - 16, p.y));
            }
            alpha *= 0.94;
        }

        function draw() {
            ctx.clearRect(0, 0, W, H);
            const focusId = hover ? hover.id : active;
            const focusSet = focusId ? neighborsOf(focusId) : null;
            const byId = new Map(nodes.map(x => [x.id, x]));

            ctx.lineWidth = 1;
            for (const e of edges) {
                const a = byId.get(e.from), b = byId.get(e.to);
                if (!a || !b) continue;
                const lit = focusId && (e.from === focusId || e.to === focusId);
                ctx.strokeStyle = lit ? 'rgba(86, 203, 184, 0.75)' : 'rgba(139, 154, 171, 0.22)';
                ctx.beginPath();
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
                ctx.stroke();
            }

            for (const p of nodes) {
                const isActive = p.path === active;
                const lit = focusId && (p.id === focusId || (focusSet && focusSet.has(p.id)));
                const r = isActive ? p.r + 2.5 : p.r;
                ctx.beginPath();
                ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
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
                    ctx.font = '11px "Segoe UI", system-ui, sans-serif';
                    ctx.textAlign = 'center';
                    const label = p.name.length > 18 ? p.name.slice(0, 17) + '…' : p.name;
                    ctx.fillText(label, p.x, p.y + r + 12);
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

        function nodeAt(x, y) {
            for (let i = nodes.length - 1; i >= 0; i--) {
                const p = nodes[i];
                const dx = x - p.x, dy = y - p.y;
                if (dx * dx + dy * dy <= (p.r + 6) * (p.r + 6)) return p;
            }
            return null;
        }

        canvas.addEventListener('mousemove', (ev) => {
            const rect = canvas.getBoundingClientRect();
            mouse.x = ev.clientX - rect.left;
            mouse.y = ev.clientY - rect.top;
            if (drag) {
                drag.x = mouse.x; drag.y = mouse.y;
                alpha = Math.max(alpha, 0.35);
                kick();
            } else {
                const hit = nodeAt(mouse.x, mouse.y);
                if (hit !== hover) { hover = hit; draw(); }
                canvas.style.cursor = hit ? 'pointer' : 'default';
            }
        });

        canvas.addEventListener('mouseleave', () => {
            hover = null;
            drag = null;
            canvas.style.cursor = 'default';
            draw();
        });

        canvas.addEventListener('mousedown', (ev) => {
            const rect = canvas.getBoundingClientRect();
            const hit = nodeAt(ev.clientX - rect.left, ev.clientY - rect.top);
            if (hit) drag = hit;
        });

        canvas.addEventListener('mouseup', (ev) => {
            const rect = canvas.getBoundingClientRect();
            const hit = nodeAt(ev.clientX - rect.left, ev.clientY - rect.top);
            const wasDrag = drag;
            drag = null;
            if (hit && hit === wasDrag && onSelect) onSelect(hit);
        });

        window.addEventListener('resize', resize);
        resize();

        return { setData, resize, redraw: draw, setActive: (p) => { active = p; draw(); } };
    }

    window.ZephyrGraph = { create };
})();