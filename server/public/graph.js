'use strict';
// Force-directed note graph on a canvas. Colors come from CSS tokens.
(function () {
  function mount(host, opts) {
    const { nodes, edges, current, label, onOpen } = opts;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const canvas = document.createElement('canvas');
    canvas.className = 'graph-canvas';
    host.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    const probe = document.createElement('span');
    probe.hidden = true;
    host.appendChild(probe);
    const color = (v) => { probe.style.color = `var(${v})`; return getComputedStyle(probe).color; };
    let C = {};
    const readColors = () => { C = { text: color('--text'), muted: color('--muted'), accent: color('--accent'), line: color('--line'), bg: color('--bg'), font: getComputedStyle(host).fontFamily }; };
    readColors();

    const idx = new Map();
    const N = nodes.map((n, i) => {
      const a = (i / Math.max(1, nodes.length)) * Math.PI * 2;
      const r = 60 + (i % 7) * 18;
      const o = { id: n.p, label: label(n.p), x: Math.cos(a) * r, y: Math.sin(a) * r, vx: 0, vy: 0, deg: 0, fixed: false };
      idx.set(n.p, o);
      return o;
    });
    const L = [];
    for (const [a, b] of edges) {
      const s = idx.get(a), t = idx.get(b);
      if (s && t) { L.push({ s, t }); s.deg++; t.deg++; }
    }
    for (const n of N) n.r = 4 + Math.min(8, Math.sqrt(n.deg) * 2.2);

    let W = 0, H = 0, dpr = 1, alpha = 1, hover = null, cur = current, raf = 0, dirty = true;
    const view = { x: 0, y: 0, k: 1 };

    function resize() {
      const r = host.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1;
      W = Math.max(1, r.width); H = Math.max(1, r.height);
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
      dirty = true; kick();
    }
    const ro = new ResizeObserver(resize);
    ro.observe(host);

    function step() {
      const k = alpha;
      const ax = W > 0 && H > 0 ? Math.min(2.2, Math.max(0.6, H / W)) : 1;
      for (let i = 0; i < N.length; i++) {
        const a = N[i];
        for (let j = i + 1; j < N.length; j++) {
          const b = N[j];
          let dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
          if (d2 > 250000) continue;
          if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
          const f = (5200 / d2) * k, d = Math.sqrt(d2);
          dx = (dx / d) * f; dy = (dy / d) * f;
          a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy;
        }
      }
      for (const { s, t } of L) {
        const dx = t.x - s.x, dy = t.y - s.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = (d - 95) * 0.04 * k;
        const fx = (dx / d) * f, fy = (dy / d) * f;
        s.vx += fx; s.vy += fy; t.vx -= fx; t.vy -= fy;
      }
      for (const n of N) {
        n.vx -= n.x * 0.012 * k * ax; n.vy -= n.y * 0.012 * k / ax;
        if (n.fixed) { n.vx = 0; n.vy = 0; continue; }
        n.vx *= 0.82; n.vy *= 0.82;
        n.x += n.vx; n.y += n.vy;
      }
      alpha *= 0.985;
    }

    const toScreen = (n) => ({ x: W / 2 + view.x + n.x * view.k, y: H / 2 + view.y + n.y * view.k });
    const neighbors = (n) => { const s = new Set([n]); for (const { s: a, t: b } of L) { if (a === n) s.add(b); if (b === n) s.add(a); } return s; };

    function draw() {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const focus = hover || idx.get(cur) || null;
      const near = hover ? neighbors(hover) : null;
      ctx.lineWidth = 1;
      for (const { s, t } of L) {
        const a = toScreen(s), b = toScreen(t);
        const hot = near && near.has(s) && near.has(t) && (s === hover || t === hover);
        ctx.globalAlpha = near ? (hot ? 0.9 : 0.15) : 0.7;
        ctx.strokeStyle = hot ? C.text : C.line;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
      ctx.font = `500 12px ${C.font}`;
      ctx.textAlign = 'center';
      const labels = [];
      for (const n of N) {
        const p = toScreen(n), r = n.r * Math.max(0.7, Math.min(1.6, view.k));
        const isCur = n.id === cur, dim = near && !near.has(n);
        ctx.globalAlpha = dim ? 0.2 : 1;
        ctx.fillStyle = isCur ? C.accent : n === hover ? C.text : C.muted;
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
        if (!dim) labels.push({ n, p, r, pri: n === hover ? 3 : isCur ? 2 : near && near.has(n) ? 1 : 0 });
      }
      labels.sort((a, b) => b.pri - a.pri || b.n.deg - a.n.deg);
      const placed = [];
      for (const { n, p, r, pri } of labels) {
        const tw = ctx.measureText(n.label).width;
        const x = Math.max(tw / 2 + 8, Math.min(W - tw / 2 - 8, p.x)), y = p.y + r + 14;
        const box = { l: x - tw / 2 - 3, r: x + tw / 2 + 3, t: y - 12, b: y + 4 };
        if (!pri && placed.some((q) => box.l < q.r && box.r > q.l && box.t < q.b && box.b > q.t)) continue;
        placed.push(box);
        ctx.globalAlpha = pri >= 2 ? 1 : 0.85;
        ctx.fillStyle = C.text;
        ctx.fillText(n.label, x, y);
      }
      ctx.globalAlpha = 1;
      void focus;
    }

    function frame() {
      raf = 0;
      if (alpha > 0.02) { step(); dirty = true; }
      if (dirty) { draw(); dirty = false; }
      if (alpha > 0.02 || dirty) kick();
    }
    function kick() { if (!raf) raf = requestAnimationFrame(frame); }
    function fit() {
      if (!N.length) return;
      let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (const n of N) { x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x); y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y); }
      const w = Math.max(60, x1 - x0) + 260, h = Math.max(60, y1 - y0) + 120;
      view.k = Math.max(0.3, Math.min(2, Math.min(W / w, H / h)));
      view.x = -((x0 + x1) / 2) * view.k; view.y = -((y0 + y1) / 2) * view.k;
      dirty = true; kick();
    }

    const pick = (x, y) => {
      let best = null, bd = 1e9;
      for (const n of N) {
        const p = toScreen(n), d = Math.hypot(p.x - x, p.y - y), r = Math.max(n.r * view.k, 10);
        if (d < r + 6 && d < bd) { best = n; bd = d; }
      }
      return best;
    };
    const local = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

    const pointers = new Map();
    let drag = null, moved = 0, pinch = null;
    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      const p = local(e);
      pointers.set(e.pointerId, p);
      moved = 0;
      if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: view.k }; drag = null; return; }
      const n = pick(p.x, p.y);
      drag = n ? { node: n, ox: p.x, oy: p.y } : { pan: true, ox: p.x, oy: p.y, vx: view.x, vy: view.y };
      if (n) n.fixed = true;
    });
    canvas.addEventListener('pointermove', (e) => {
      const p = local(e);
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, p);
      if (pinch && pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        view.k = Math.max(0.3, Math.min(4, pinch.k * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.d)));
        dirty = true; kick(); return;
      }
      if (drag) {
        moved = Math.max(moved, Math.hypot(p.x - drag.ox, p.y - drag.oy));
        if (drag.pan) { view.x = drag.vx + (p.x - drag.ox); view.y = drag.vy + (p.y - drag.oy); }
        else {
          drag.node.x = (p.x - W / 2 - view.x) / view.k; drag.node.y = (p.y - H / 2 - view.y) / view.k;
          alpha = Math.max(alpha, 0.3);
        }
        dirty = true; kick();
      } else if (e.pointerType === 'mouse') {
        const n = pick(p.x, p.y);
        if (n !== hover) { hover = n; canvas.classList.toggle('pointing', !!n); dirty = true; kick(); }
      }
    });
    const end = (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (drag) {
        if (drag.node) { drag.node.fixed = false; if (moved < 6) onOpen(drag.node.id); }
        drag = null;
      }
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', () => { if (hover) { hover = null; dirty = true; kick(); } });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = local(e), k0 = view.k;
      const k1 = Math.max(0.3, Math.min(4, k0 * Math.exp(-e.deltaY * 0.0015)));
      view.x = p.x - W / 2 - ((p.x - W / 2 - view.x) / k0) * k1;
      view.y = p.y - H / 2 - ((p.y - H / 2 - view.y) / k0) * k1;
      view.k = k1; dirty = true; kick();
    }, { passive: false });

    resize();
    for (let i = 0; i < (reduce ? 400 : 200); i++) step();
    if (reduce) alpha = 0; else alpha = Math.max(alpha, 0.25);
    fit();
    return {
      zoom(f) { view.k = Math.max(0.3, Math.min(4, view.k * f)); dirty = true; kick(); },
      reset() { fit(); },
      refreshColors() { readColors(); dirty = true; kick(); },
      destroy() { cancelAnimationFrame(raf); ro.disconnect(); canvas.remove(); probe.remove(); },
    };
  }
  window.Graph = { mount };
})();
