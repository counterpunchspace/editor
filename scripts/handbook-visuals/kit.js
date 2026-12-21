// Counterpunch handbook visuals, v2 — one calm design language for every image.
(function () {
  const THEMES = {
    light: {
      bg: '#ffffff', surface: '#f4f5f7', surface2: '#eceef1', line: '#e3e6ea',
      text: '#17191e', muted: '#6b7280', faint: '#a7adb6',
      ink: '#1b1e24', fill: 'rgba(27,30,36,0.07)', solid: '#1b1e24',
      accent: '#2563eb', accentSoft: 'rgba(37,99,235,0.11)', accentLine: 'rgba(37,99,235,0.42)', onAccent: '#ffffff',
      red: '#e5484d', redSoft: 'rgba(229,72,77,0.12)', orange: '#e8770b', orangeSoft: 'rgba(232,119,11,0.14)',
      green: '#16a34a', purple: '#7c3aed',
      handle: '#a3a9b2', node: '#1b1e24', nodeFill: '#ffffff',
      metric: 'rgba(27,30,36,0.10)', metricLabel: 'rgba(27,30,36,0.32)',
      key: '#ffffff', keyEdge: '#d6dae0', keyText: '#3b414b',
      cursor: '#17191e', cursorEdge: '#ffffff', shadow: 'rgba(0,0,0,0.20)',
      comp: '#3a6fd9'
    },
    dark: {
      bg: '#16181d', surface: '#1e2127', surface2: '#262a31', line: '#2d3139',
      text: '#eceef2', muted: '#9aa1ab', faint: '#5f6670',
      ink: '#e8eaee', fill: 'rgba(232,234,238,0.08)', solid: '#e8eaee',
      accent: '#6ea6ff', accentSoft: 'rgba(110,166,255,0.15)', accentLine: 'rgba(110,166,255,0.48)', onAccent: '#0f1115',
      red: '#ff6b70', redSoft: 'rgba(255,107,112,0.15)', orange: '#ffa24a', orangeSoft: 'rgba(255,162,74,0.16)',
      green: '#4ade80', purple: '#a78bfa',
      handle: '#6c727c', node: '#e8eaee', nodeFill: '#16181d',
      metric: 'rgba(232,234,238,0.10)', metricLabel: 'rgba(232,234,238,0.32)',
      key: '#23272e', keyEdge: '#3a3f48', keyText: '#d5d9df',
      cursor: '#ffffff', cursorEdge: '#16181d', shadow: 'rgba(0,0,0,0.55)',
      comp: '#7fb0ff'
    }
  };
  const FONT = "Inter, -apple-system, 'SF Pro Text', 'Helvetica Neue', Arial, sans-serif";
  const MONO = "'IBM Plex Mono', 'SF Mono', ui-monospace, Menlo, monospace";

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const lp = (a, b, t) => ({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });
  const ease = (t) => { t = clamp(t, 0, 1); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
  const easeOut = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
  const easeOutBack = (t) => { t = clamp(t, 0, 1); const c = 1.4; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); };
  const lin = (t, a, b) => clamp((t - a) / (b - a), 0, 1);
  const prog = (t, a, b) => ease((t - a) / (b - a));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const bez = (p0, p1, p2, p3, t) => {
    const u = 1 - t;
    return {
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y
    };
  };
  const split = (p0, p1, p2, p3, t) => {
    const a = lp(p0, p1, t), b = lp(p1, p2, t), c = lp(p2, p3, t);
    const d = lp(a, b, t), e = lp(b, c, t), f = lp(d, e, t);
    return [[p0, a, d, f], [f, e, c, p3]];
  };

  // Same math as computeBalancedPenCurveHandles in contour-handle-geometry.ts.
  function balanced(start, out, end) {
    const odx = out.x - start.x, ody = out.y - start.y, ol = Math.hypot(odx, ody);
    const cdx = end.x - start.x, cdy = end.y - start.y, cl = Math.hypot(cdx, cdy);
    if (ol < 1e-4 || cl < 1e-4) return { h1: lp(start, end, 1 / 3), h2: lp(start, end, 2 / 3) };
    const fwd = cdx * odx + cdy * ody;
    const isH = Math.abs(ody) <= Math.abs(odx) * 0.08;
    const isV = Math.abs(odx) <= Math.abs(ody) * 0.08;
    if (fwd > 1e-4 && ((isH && Math.abs(cdy) > 1) || (isV && Math.abs(cdx) > 1))) {
      const corner = isH ? { x: end.x, y: start.y } : { x: start.x, y: end.y };
      const leg = dist(corner, start);
      if (leg > 1e-4) {
        const k = clamp(ol / leg, 0.48, 0.78);
        return { h1: lp(start, corner, k), h2: lp(end, corner, k) };
      }
    }
    const maxL = Math.max(cl * 1.25, 1), s = ol > maxL ? maxL / ol : 1;
    const q = { x: start.x + odx * s, y: start.y + ody * s };
    return { h1: lp(start, q, 2 / 3), h2: lp(end, q, 2 / 3) };
  }

  // Cursor path from keyframes [[t, x, y], ...], eased between keys.
  function track(keys, t) {
    if (t <= keys[0][0]) return { x: keys[0][1], y: keys[0][2] };
    for (let i = 0; i < keys.length - 1; i++) {
      const [t0, x0, y0] = keys[i], [t1, x1, y1] = keys[i + 1];
      if (t <= t1) { const u = t1 > t0 ? ease((t - t0) / (t1 - t0)) : 1; return { x: lerp(x0, x1, u), y: lerp(y0, y1, u) }; }
    }
    const l = keys[keys.length - 1];
    return { x: l[1], y: l[2] };
  }
  const inAny = (t, iv) => iv.some(([a, b]) => t >= a && t < b);
  function ring(t, times) {
    let r = null;
    for (const c of times) if (t >= c && t < c + 0.5) r = (t - c) / 0.5;
    return r;
  }

  const rr = (ctx, x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };

  function text(ctx, str, x, y, o = {}) {
    ctx.save();
    ctx.font = `${o.weight || 500} ${o.size || 13}px ${o.mono ? MONO : FONT}`;
    ctx.fillStyle = o.color;
    ctx.textAlign = o.align || 'left';
    ctx.textBaseline = o.baseline || 'middle';
    if (o.alpha != null) ctx.globalAlpha *= o.alpha;
    ctx.fillText(str, x, y);
    ctx.restore();
  }

  function keycap(ctx, T, x, y, label, w, active) {
    rr(ctx, x, y - 11, w, 22, 5);
    ctx.fillStyle = active ? T.accent : T.key; ctx.fill();
    ctx.strokeStyle = active ? T.accent : T.keyEdge; ctx.lineWidth = 1; ctx.stroke();
    text(ctx, label, x + w / 2, y + 0.5, { size: 11.5, weight: 600, color: active ? T.onAccent : T.keyText, align: 'center' });
  }

  // One quiet caption line at the bottom; fades in and out.
  function captions(ctx, T, W, H, list, t) {
    for (const c of list) {
      const a = Math.min(lin(t, c.a, c.a + 0.3), 1 - lin(t, c.b - 0.3, c.b));
      if (a <= 0) continue;
      ctx.save();
      ctx.globalAlpha = a;
      const keys = c.keys || [];
      ctx.font = `600 11.5px ${FONT}`;
      const kw = keys.map((k) => Math.max(24, ctx.measureText(k).width + 14));
      ctx.font = `500 14px ${FONT}`;
      const tw = ctx.measureText(c.text).width;
      const kTot = kw.reduce((s, w) => s + w + 5, 0) + (keys.length ? 5 : 0);
      let x = (W - (kTot + tw)) / 2;
      const y = H - 32;
      const active = c.active ? c.active(t) : false;
      keys.forEach((k, i) => { keycap(ctx, T, x, y, k, kw[i], active); x += kw[i] + 5; });
      if (keys.length) x += 5;
      text(ctx, c.text, x, y + 0.5, { size: 14, weight: 500, color: T.text });
      ctx.restore();
    }
  }

  function cursor(ctx, T, x, y, o = {}) {
    if (o.pressed) {
      ctx.beginPath(); ctx.arc(x, y, 11, 0, Math.PI * 2);
      ctx.fillStyle = T.accentSoft; ctx.fill();
    }
    if (o.ring != null) {
      ctx.save();
      ctx.beginPath(); ctx.arc(x, y, 6 + o.ring * 16, 0, Math.PI * 2);
      ctx.globalAlpha = (1 - o.ring) * 0.75;
      ctx.strokeStyle = T.accent; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.restore();
    }
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ctx.moveTo(0, 0); ctx.lineTo(0, 16.5); ctx.lineTo(4, 13); ctx.lineTo(7.2, 19.2);
    ctx.lineTo(9.6, 18.1); ctx.lineTo(6.5, 11.9); ctx.lineTo(11.6, 11.9); ctx.closePath();
    ctx.shadowColor = T.shadow; ctx.shadowBlur = 5; ctx.shadowOffsetY = 1.5;
    ctx.fillStyle = T.cursor; ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = T.cursorEdge; ctx.lineWidth = 1.2; ctx.lineJoin = 'round'; ctx.stroke();
    ctx.restore();
  }

  function corner(ctx, T, p, o = {}) {
    const s = o.s || 3.6;
    ctx.save();
    if (o.alpha != null) ctx.globalAlpha *= o.alpha;
    ctx.beginPath(); ctx.rect(p.x - s, p.y - s, 2 * s, 2 * s);
    ctx.fillStyle = o.sel ? (o.color || T.accent) : T.nodeFill; ctx.fill();
    ctx.strokeStyle = o.sel ? (o.color || T.accent) : (o.gray ? T.faint : (o.color || T.node));
    ctx.lineWidth = 1.5; ctx.stroke();
    ctx.restore();
  }
  function smooth(ctx, T, p, o = {}) {
    const r = o.r || 4.4;
    ctx.save();
    if (o.alpha != null) ctx.globalAlpha *= o.alpha;
    ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = o.sel ? (o.color || T.accent) : T.nodeFill; ctx.fill();
    ctx.strokeStyle = o.sel ? (o.color || T.accent) : (o.gray ? T.faint : (o.color || T.node));
    ctx.lineWidth = 1.5; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, 1.5, 0, Math.PI * 2);
    ctx.fillStyle = o.sel ? T.nodeFill : (o.gray ? T.faint : (o.color || T.node)); ctx.fill();
    ctx.restore();
  }
  function node(ctx, T, p, isSmooth, o) { (isSmooth ? smooth : corner)(ctx, T, p, o); }
  function handle(ctx, T, a, h, o = {}) {
    if (dist(a, h) < 0.8) return;
    ctx.save();
    if (o.alpha != null) ctx.globalAlpha *= o.alpha;
    const c = o.color || T.handle;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(h.x, h.y);
    ctx.strokeStyle = c; ctx.lineWidth = 1; ctx.stroke();
    ctx.beginPath(); ctx.arc(h.x, h.y, 3.1, 0, Math.PI * 2);
    ctx.fillStyle = o.sel ? c : T.nodeFill; ctx.fill();
    ctx.strokeStyle = c; ctx.lineWidth = 1.3; ctx.stroke();
    ctx.restore();
  }
  function bullseye(ctx, T, p, alpha = 1) {
    ctx.save(); ctx.globalAlpha *= alpha;
    ctx.beginPath(); ctx.arc(p.x, p.y, 10, 0, Math.PI * 2);
    ctx.fillStyle = T.redSoft; ctx.fill(); ctx.strokeStyle = T.red; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
  }
  function metrics(ctx, T, W, lines, x0 = 44, x1 = null) {
    for (const [y, label] of lines) {
      ctx.save();
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1 == null ? W - 44 : x1, y);
      ctx.strokeStyle = T.metric; ctx.lineWidth = 1; ctx.stroke();
      ctx.restore();
      if (label) text(ctx, label, x0, y - 9, { size: 10.5, color: T.metricLabel });
    }
  }
  function segsPath(ctx, segs, close) {
    ctx.beginPath();
    if (!segs.length) return;
    ctx.moveTo(segs[0].a.x, segs[0].a.y);
    for (const s of segs) {
      if (s.h1) ctx.bezierCurveTo(s.h1.x, s.h1.y, s.h2.x, s.h2.y, s.b.x, s.b.y);
      else ctx.lineTo(s.b.x, s.b.y);
    }
    if (close) ctx.closePath();
  }
  function outline(ctx, T, segs, o = {}) {
    if (!segs.length) return;
    ctx.save();
    if (o.fill) { segsPath(ctx, segs, true); ctx.globalAlpha = o.fill; ctx.fillStyle = T.fill; ctx.fill(); ctx.globalAlpha = 1; }
    segsPath(ctx, segs, Boolean(o.closed));
    ctx.strokeStyle = o.color || T.ink; ctx.lineWidth = o.width || 1.8; ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }
  function toolbar(ctx, T, W, items, active, y = 34) {
    ctx.save();
    ctx.font = `500 12px ${FONT}`;
    const pad = 12, gap = 2;
    const ws = items.map((s) => ctx.measureText(s).width + pad * 2);
    const total = ws.reduce((s, w) => s + w, 0) + gap * (items.length - 1) + 8;
    let x = (W - total) / 2;
    rr(ctx, x, y - 15, total, 30, 9);
    ctx.fillStyle = T.surface; ctx.fill();
    x += 4;
    items.forEach((s, i) => {
      const on = s === active;
      if (on) { rr(ctx, x, y - 11, ws[i], 22, 6); ctx.fillStyle = T.bg; ctx.fill(); ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.stroke(); }
      text(ctx, s, x + ws[i] / 2, y + 0.5, { size: 12, weight: on ? 600 : 500, color: on ? T.accent : T.muted, align: 'center' });
      x += ws[i] + gap;
    });
    ctx.restore();
  }
  function field(ctx, T, x, y, w, value, o = {}) {
    rr(ctx, x, y - 13, w, 26, 6);
    ctx.fillStyle = T.bg; ctx.fill();
    ctx.strokeStyle = o.focus ? T.accent : T.line; ctx.lineWidth = o.focus ? 1.5 : 1; ctx.stroke();
    if (o.selected) {
      ctx.font = `500 13px ${MONO}`;
      const tw = ctx.measureText(value).width;
      rr(ctx, x + 8, y - 9, tw + 4, 18, 3); ctx.fillStyle = T.accentSoft; ctx.fill();
    }
    text(ctx, value, x + 10, y + 0.5, { size: 13, mono: true, color: o.color || T.text });
  }
  function wrap(ctx, str, maxW) {
    const words = str.split(' '); const lines = []; let line = '';
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = w; } else line = test;
    }
    if (line) lines.push(line);
    return lines;
  }

  window.THEMES = THEMES;
  window.K = {
    FONT, MONO, clamp, lerp, lp, ease, easeOut, easeOutBack, lin, prog, dist, bez, split, balanced,
    track, inAny, ring, rr, text, keycap, captions, cursor, corner, smooth, node, handle, bullseye,
    metrics, segsPath, outline, toolbar, field, wrap
  };
  window.SCENES = {};

  window.renderFrame = function (name, mode, t, scale) {
    const sc = SCENES[name], T = THEMES[mode];
    const c = document.getElementById('c');
    const pw = Math.round(sc.W * scale), ph = Math.round(sc.H * scale);
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
    const ctx = c.getContext('2d');
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = T.bg; ctx.fillRect(0, 0, sc.W, sc.H);
    sc.render(ctx, T, t, sc.W, sc.H);
    if (sc.dur) {
      const a = Math.max(1 - lin(t, 0, 0.25), lin(t, sc.dur - 0.45, sc.dur));
      if (a > 0) { ctx.globalAlpha = a; ctx.fillStyle = T.bg; ctx.fillRect(0, 0, sc.W, sc.H); ctx.globalAlpha = 1; }
    }
    return c.toDataURL('image/png');
  };
})();
