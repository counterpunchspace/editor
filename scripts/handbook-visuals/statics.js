// Static scenes (no dur). Same kit, same look as the animations.
(function () {
  const S = window.SCENES;
  const { lp, lerp, bez } = K;

  // A real n outline with on- and off-curve points (used by several images).
  function nContour(s = 1, dx = 0, dy = 0) {
    const P = (x, y) => ({ x: x * s + dx, y: y * s + dy });
    const n = {
      p1: P(250, 300), p2: P(250, 120), p3: P(290, 120), p4: P(290, 150), p5: P(365, 115), p6: P(450, 200),
      p7: P(450, 300), p8: P(410, 300), p9: P(410, 205), p10: P(360, 152), p11: P(290, 210), p12: P(290, 300)
    };
    const segs = [
      { a: n.p1, b: n.p2 }, { a: n.p2, b: n.p3 }, { a: n.p3, b: n.p4 },
      { a: n.p4, h1: P(305, 128), h2: P(330, 115), b: n.p5 },
      { a: n.p5, h1: P(420, 115), h2: P(450, 145), b: n.p6 },
      { a: n.p6, b: n.p7 }, { a: n.p7, b: n.p8 }, { a: n.p8, b: n.p9 },
      { a: n.p9, h1: P(410, 170), h2: P(395, 152), b: n.p10 },
      { a: n.p10, h1: P(325, 152), h2: P(290, 175), b: n.p11 },
      { a: n.p11, b: n.p12 }, { a: n.p12, b: n.p1 }
    ];
    const smooth = new Set([n.p5, n.p6, n.p9, n.p10, n.p11]);
    return { n, segs, smooth };
  }
  function drawN(ctx, T, c, selected) {
    K.outline(ctx, T, c.segs, { closed: true, fill: 1 });
    for (const s of c.segs) if (s.h1) {
      const selA = s.a === selected, selB = s.b === selected;
      K.handle(ctx, T, s.a, s.h1, { color: selA ? T.accent : T.handle });
      K.handle(ctx, T, s.b, s.h2, { color: selB ? T.accent : T.handle });
    }
    for (const s of c.segs) K.node(ctx, T, s.a, c.smooth.has(s.a), { sel: s.a === selected });
  }
  function windowFrame(ctx, T, x, y, w, h) {
    K.rr(ctx, x, y, w, h, 12); ctx.fillStyle = T.bg; ctx.fill(); ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.stroke();
    for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.arc(x + 16 + i * 13, y + 14, 3.5, 0, Math.PI * 2); ctx.fillStyle = T.line; ctx.fill(); }
  }
  function panel(ctx, T, x, y, w, h, o = {}) {
    K.rr(ctx, x, y, w, h, 9);
    ctx.fillStyle = o.active ? T.accentSoft : T.surface; ctx.fill();
    if (o.active) { ctx.strokeStyle = T.accent; ctx.lineWidth = 1.4; ctx.stroke(); }
  }

  // ------------------------------------------------------------ Workspace map
  S['getting-started/images/workspace-map'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      windowFrame(ctx, T, 40, 20, 640, 320);
      const regions = [
        ['Docs', 'D', 52, 40, 112, 288],
        ['Font Info', 'I', 172, 40, 126, 172],
        ['Overview', 'O', 306, 40, 150, 172],
        ['Editor', 'E', 464, 40, 204, 172, true],
        ['Assistant', 'A', 172, 220, 118, 108],
        ['Scripts', 'Y', 296, 220, 118, 108],
        ['Konsole', 'K', 420, 220, 118, 108],
        ['History', 'H', 544, 220, 124, 108]
      ];
      for (const [name, key, x, y, w, h, active] of regions) {
        panel(ctx, T, x, y, w, h, { active });
        K.text(ctx, name, x + 12, y + 20, { size: 12.5, weight: 600, color: active ? T.accent : T.text });
        K.keycap(ctx, T, x + w - 34, y + h - 20, key, 22, false);
      }
      for (let i = 0; i < 8; i++) {
        const gx = 318 + (i % 4) * 32, gy = 72 + Math.floor(i / 4) * 40;
        K.rr(ctx, gx, gy, 26, 32, 4); ctx.fillStyle = T.bg; ctx.fill();
        K.text(ctx, 'abcdefgh'[i], gx + 13, gy + 16, { size: 13, weight: 600, color: T.text, align: 'center' });
      }
      K.text(ctx, 'Hamburg', 566, 128, { size: 28, weight: 650, color: T.solid, align: 'center' });
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, keys: ['Cmd/Ctrl', 'Shift'], text: '+ letter opens a view' }], 1);
    }
  };

  // ------------------------------------------------------------ Hero workspace
  S['getting-started/images/workspace'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      windowFrame(ctx, T, 40, 20, 640, 320);
      panel(ctx, T, 52, 40, 170, 288);
      K.text(ctx, 'Overview', 64, 58, { size: 12, weight: 600, color: T.muted });
      const letters = 'abcdefghijklmnop';
      for (let i = 0; i < 16; i++) {
        const gx = 64 + (i % 4) * 38, gy = 74 + Math.floor(i / 4) * 46;
        K.rr(ctx, gx, gy, 32, 38, 5); ctx.fillStyle = i === 13 ? T.accentSoft : T.bg; ctx.fill();
        if (i === 13) { ctx.strokeStyle = T.accent; ctx.lineWidth = 1.3; ctx.stroke(); }
        K.text(ctx, letters[i], gx + 16, gy + 19, { size: 15, weight: 600, color: T.text, align: 'center' });
      }
      K.text(ctx, 'Editor', 240, 58, { size: 12, weight: 600, color: T.muted });
      K.text(ctx, 'Hamburgefonstiv', 240, 88, { size: 22, weight: 650, color: T.solid });
      const c = nContour(0.72, 200, 92);
      K.metrics(ctx, T, W, [[c.n.p2.y, null], [c.n.p1.y, null]], 240, 660);
      drawN(ctx, T, c, c.n.p5);
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Draw, compile and proof in one window' }], 1);
    }
  };

  // ---------------------------------------------------------- Glyph canvas
  S['editor/images/glyph-canvas'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      const c = nContour(1, 10, -20);
      K.metrics(ctx, T, W, [[c.n.p2.y, 'x-height'], [c.n.p1.y, 'baseline']]);
      drawN(ctx, T, c, c.n.p5);
      K.cursor(ctx, T, c.n.p5.x + 4, c.n.p5.y + 6, {});
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Click a point to select it, then drag to move it' }], 1);
    }
  };

  // ------------------------------------------------------------ Edit tools
  function toolIcon(ctx, T, kind, cx, cy, color) {
    ctx.save(); ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1.6; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (kind === 'Text') K.text(ctx, 'T', cx, cy + 1, { size: 19, weight: 600, color, align: 'center' });
    if (kind === 'Select') {
      ctx.translate(cx - 5, cy - 9); ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, 16); ctx.lineTo(4, 12.5); ctx.lineTo(7, 18); ctx.lineTo(9, 17); ctx.lineTo(6.2, 11.5); ctx.lineTo(11, 11.5); ctx.closePath(); ctx.fill();
    }
    if (kind === 'Pen') {
      ctx.beginPath(); ctx.moveTo(cx - 10, cy + 8); ctx.bezierCurveTo(cx - 10, cy - 4, cx - 2, cy - 8, cx + 6, cy - 8); ctx.stroke();
      ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(cx + 6, cy - 8); ctx.lineTo(cx + 12, cy - 8); ctx.stroke();
      ctx.beginPath(); ctx.arc(cx + 12, cy - 8, 2, 0, Math.PI * 2); ctx.stroke();
      ctx.fillRect(cx - 12.5, cy + 5.5, 5, 5);
    }
    if (kind === 'Insert') {
      ctx.beginPath(); ctx.moveTo(cx - 12, cy + 6); ctx.quadraticCurveTo(cx, cy - 12, cx + 12, cy + 6); ctx.stroke();
      ctx.beginPath(); ctx.arc(cx, cy - 3, 3.2, 0, Math.PI * 2); ctx.fillStyle = T.bg; ctx.fill(); ctx.stroke();
      ctx.lineWidth = 1.4; ctx.beginPath(); ctx.moveTo(cx + 8, cy - 11); ctx.lineTo(cx + 8, cy - 5); ctx.moveTo(cx + 5, cy - 8); ctx.lineTo(cx + 11, cy - 8); ctx.stroke();
    }
    if (kind === 'Convert') {
      ctx.beginPath(); ctx.moveTo(cx - 12, cy + 7); ctx.bezierCurveTo(cx - 6, cy - 10, cx + 6, cy - 10, cx + 12, cy + 7); ctx.stroke();
      ctx.lineWidth = 1; ctx.setLineDash([2, 2]); ctx.beginPath(); ctx.moveTo(cx - 12, cy + 7); ctx.lineTo(cx + 12, cy + 7); ctx.stroke();
    }
    if (kind === 'Cut') {
      for (const s of [-1, 1]) { ctx.beginPath(); ctx.arc(cx + s * 5, cy + 6, 3.4, 0, Math.PI * 2); ctx.stroke(); }
      ctx.beginPath(); ctx.moveTo(cx - 3, cy + 3); ctx.lineTo(cx + 7, cy - 10); ctx.moveTo(cx + 3, cy + 3); ctx.lineTo(cx - 7, cy - 10); ctx.stroke();
    }
    ctx.restore();
  }
  S['editor/images/edit-tools'] = {
    W: 720, H: 220,
    render(ctx, T, t, W, H) {
      const tools = [['Text', 'T'], ['Select', 'V'], ['Pen', 'P'], ['Insert', 'I'], ['Convert', 'C'], ['Cut', '']];
      const iw = 74, x0 = (W - tools.length * iw - 8) / 2, y = 44;
      K.rr(ctx, x0, y, tools.length * iw + 8, 56, 12); ctx.fillStyle = T.surface; ctx.fill();
      tools.forEach(([name, key], i) => {
        const x = x0 + 4 + i * iw;
        const on = name === 'Pen';
        if (on) { K.rr(ctx, x + 2, y + 4, iw - 4, 48, 9); ctx.fillStyle = T.bg; ctx.fill(); ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.stroke(); }
        toolIcon(ctx, T, name, x + iw / 2, y + 28, on ? T.accent : T.muted);
        K.text(ctx, name, x + iw / 2, y + 76, { size: 12, weight: 500, color: T.text, align: 'center' });
        if (key) K.text(ctx, key, x + iw / 2, y + 94, { size: 11, mono: true, color: T.faint, align: 'center' });
      });
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Click a tool, or press its letter' }], 1);
    }
  };

  // ---------------------------------------------------------------- Save
  S['files/images/save'] = {
    W: 720, H: 220,
    render(ctx, T, t, W, H) {
      K.rr(ctx, 70, 56, 580, 46, 11); ctx.fillStyle = T.surface; ctx.fill();
      ['File', 'Edit', 'Font', 'View'].forEach((m, i) => K.text(ctx, m, 92 + i * 44, 79, { size: 12.5, color: T.muted }));
      ctx.font = `600 13.5px ${K.FONT}`;
      const name = 'Fustat.glyphs', w = ctx.measureText(name).width;
      K.text(ctx, name, 360 - 6, 79, { size: 13.5, weight: 600, color: T.text, align: 'center' });
      ctx.beginPath(); ctx.arc(360 - 6 + w / 2 + 11, 79, 4, 0, Math.PI * 2); ctx.fillStyle = T.accent; ctx.fill();
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, keys: ['Cmd/Ctrl', 'S'], text: 'saves. The dot means unsaved changes.' }], 1);
    }
  };

  // ------------------------------------------------------------ Overview
  S['overview/images/overview'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      K.rr(ctx, 96, 26, 528, 32, 8); ctx.fillStyle = T.surface; ctx.fill();
      ctx.beginPath(); ctx.arc(116, 42, 5, 0, Math.PI * 2); ctx.strokeStyle = T.faint; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(120, 46); ctx.lineTo(124, 50); ctx.stroke();
      K.text(ctx, 'Search glyphs', 134, 42, { size: 12.5, color: T.faint });
      const rows = ['ABCDEFGH', 'abcdefgh', 'nopqrstu'];
      rows.forEach((row, r) => [...row].forEach((ch, i) => {
        const x = 96 + i * 67, y = 72 + r * 76;
        const sel = ch === 'a';
        K.rr(ctx, x, y, 60, 68, 8); ctx.fillStyle = sel ? T.accentSoft : T.surface; ctx.fill();
        if (sel) { ctx.strokeStyle = T.accent; ctx.lineWidth = 1.4; ctx.stroke(); }
        K.text(ctx, ch, x + 30, y + 30, { size: 28, weight: 600, color: T.solid, align: 'center' });
        K.text(ctx, ch, x + 30, y + 58, { size: 9.5, color: T.faint, align: 'center' });
      }));
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Double-click a glyph to open it in the Editor' }], 1);
    }
  };

  // ------------------------------------------------------------ Font locations
  function locIcon(ctx, T, kind, cx, cy) {
    ctx.save(); ctx.strokeStyle = T.ink; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    if (kind === 0) { K.rr(ctx, cx - 22, cy - 16, 44, 28, 3); ctx.stroke(); ctx.beginPath(); ctx.moveTo(cx - 28, cy + 17); ctx.lineTo(cx + 28, cy + 17); ctx.stroke(); }
    if (kind === 1) {
      ctx.beginPath(); ctx.moveTo(cx - 20, cy + 12);
      ctx.arc(cx - 14, cy + 3, 9, Math.PI * 0.6, Math.PI * 1.45); ctx.arc(cx + 1, cy - 5, 13, Math.PI * 1.1, Math.PI * 1.95); ctx.arc(cx + 15, cy + 4, 8, Math.PI * 1.5, Math.PI * 0.45);
      ctx.closePath(); ctx.stroke();
    }
    if (kind === 2) {
      for (const [x, y] of [[cx - 10, cy - 14], [cx - 10, cy + 14], [cx + 12, cy - 4]]) { ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.stroke(); }
      ctx.beginPath(); ctx.moveTo(cx - 10, cy - 10); ctx.lineTo(cx - 10, cy + 10); ctx.moveTo(cx - 10, cy + 6); ctx.quadraticCurveTo(cx + 12, cy + 4, cx + 12, cy); ctx.stroke();
    }
    if (kind === 3) {
      K.rr(ctx, cx - 24, cy - 17, 48, 34, 4); ctx.stroke(); ctx.beginPath(); ctx.moveTo(cx - 24, cy - 8); ctx.lineTo(cx + 24, cy - 8); ctx.stroke();
      for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.arc(cx - 18 + i * 5, cy - 12.5, 1.2, 0, Math.PI * 2); ctx.fillStyle = T.ink; ctx.fill(); }
    }
    ctx.restore();
  }
  S['files/images/font-locations'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      const items = [
        ['This computer', 'Files on your disk. Saves back in place.'],
        ['Cloud', 'Edit live with others.'],
        ['GitHub', 'Open repositories, save as commits.'],
        ['Browser storage', 'Quick experiments in this browser.']
      ];
      const w = 142, gap = 14, x0 = (W - (4 * w + 3 * gap)) / 2;
      items.forEach(([name, desc], i) => {
        const x = x0 + i * (w + gap), y = 64;
        K.rr(ctx, x, y, w, 220, 12); ctx.fillStyle = T.surface; ctx.fill();
        locIcon(ctx, T, i, x + w / 2, y + 66);
        K.text(ctx, name, x + w / 2, y + 128, { size: 14, weight: 600, color: T.text, align: 'center' });
        ctx.font = `500 12px ${K.FONT}`;
        K.wrap(ctx, desc, w - 28).forEach((ln, j) => K.text(ctx, ln, x + w / 2, y + 154 + j * 17, { size: 12, color: T.muted, align: 'center' }));
      });
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Local fonts stay on your computer unless you choose otherwise' }], 1);
    }
  };

  // ---------------------------------------------------------- Filter combining
  S['overview/images/filter-combining'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      const halves = [
        { cx: 200, a: 'Letters', b: 'Marks', note: 'Same section: shows both', union: true, la: 'a', lb: '¨' },
        { cx: 520, a: 'Arabic', b: 'Figures', note: 'Different sections: shows the overlap', union: false, la: 'ب', lb: '7', mid: '٣' }
      ];
      for (const h of halves) {
        const cy = 168, r = 64, A = { x: h.cx - 38, y: cy }, B = { x: h.cx + 38, y: cy };
        const circle = (p) => { ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); };
        if (h.union) {
          ctx.save(); ctx.fillStyle = T.accentSoft; circle(A); ctx.fill(); circle(B); ctx.fill(); ctx.restore();
          ctx.strokeStyle = T.accent; ctx.lineWidth = 1.5; circle(A); ctx.stroke(); circle(B); ctx.stroke();
        } else {
          ctx.save(); circle(A); ctx.clip(); ctx.fillStyle = T.accentSoft; circle(B); ctx.fill(); ctx.fill(); ctx.restore();
          ctx.strokeStyle = T.line; ctx.lineWidth = 1.5; circle(A); ctx.stroke(); circle(B); ctx.stroke();
          ctx.save(); circle(A); ctx.clip(); ctx.strokeStyle = T.accent; circle(B); ctx.stroke(); ctx.restore();
          ctx.save(); circle(B); ctx.clip(); ctx.strokeStyle = T.accent; circle(A); ctx.stroke(); ctx.restore();
        }
        const dim = h.union ? T.text : T.faint;
        K.text(ctx, h.la, A.x - 22, cy, { size: 24, weight: 600, color: dim, align: 'center' });
        K.text(ctx, h.lb, B.x + 22, cy + (h.union ? 10 : 0), { size: h.union ? 40 : 24, weight: 600, color: dim, align: 'center' });
        if (h.mid) K.text(ctx, h.mid, h.cx, cy, { size: 24, weight: 600, color: T.text, align: 'center' });
        K.text(ctx, h.a, A.x - 24, cy + r + 22, { size: 12.5, weight: 600, color: T.text, align: 'center' });
        K.text(ctx, h.b, B.x + 24, cy + r + 22, { size: 12.5, weight: 600, color: T.text, align: 'center' });
        K.text(ctx, h.note, h.cx, cy + r + 52, { size: 12.5, color: T.muted, align: 'center' });
      }
      ctx.strokeStyle = T.line; ctx.beginPath(); ctx.moveTo(360, 90); ctx.lineTo(360, 300); ctx.stroke();
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, keys: ['Shift'], text: 'or Cmd/Ctrl + click combines filters' }], 1);
    }
  };

  // -------------------------------------------------------- Contour direction
  function arrowOnEllipse(ctx, color, cx, cy, rx, ry, theta, ccw) {
    const p = { x: cx + rx * Math.cos(theta), y: cy + ry * Math.sin(theta) };
    let d = { x: -rx * Math.sin(theta), y: ry * Math.cos(theta) }; // direction of increasing theta (clockwise on screen)
    if (ccw) d = { x: -d.x, y: -d.y };
    const l = Math.hypot(d.x, d.y); d = { x: d.x / l, y: d.y / l };
    const n = { x: -d.y, y: d.x };
    ctx.beginPath();
    ctx.moveTo(p.x + d.x * 8, p.y + d.y * 8);
    ctx.lineTo(p.x - d.x * 5 + n.x * 6, p.y - d.y * 5 + n.y * 6);
    ctx.lineTo(p.x - d.x * 5 - n.x * 6, p.y - d.y * 5 - n.y * 6);
    ctx.closePath(); ctx.fillStyle = color; ctx.fill();
  }
  S['editor/images/contour-direction'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      const cx = 360, cy = 178;
      ctx.save(); ctx.beginPath();
      ctx.ellipse(cx, cy, 112, 124, 0, 0, Math.PI * 2); ctx.ellipse(cx, cy, 58, 74, 0, 0, Math.PI * 2);
      ctx.fillStyle = T.fill; ctx.fill('evenodd'); ctx.restore();
      ctx.lineWidth = 2;
      ctx.strokeStyle = T.accent; ctx.beginPath(); ctx.ellipse(cx, cy, 112, 124, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = T.orange; ctx.beginPath(); ctx.ellipse(cx, cy, 58, 74, 0, 0, Math.PI * 2); ctx.stroke();
      for (const th of [-Math.PI / 2, Math.PI / 2, Math.PI]) arrowOnEllipse(ctx, T.accent, cx, cy, 112, 124, th, true);
      for (const th of [-Math.PI / 2, Math.PI / 2]) arrowOnEllipse(ctx, T.orange, cx, cy, 58, 74, th, false);
      K.text(ctx, 'Outer contour', 160, 150, { size: 13.5, weight: 600, color: T.accent, align: 'right' });
      K.text(ctx, 'counter-clockwise', 160, 170, { size: 12.5, color: T.muted, align: 'right' });
      K.text(ctx, 'Counter (hole)', 560, 150, { size: 13.5, weight: 600, color: T.orange });
      K.text(ctx, 'clockwise', 560, 170, { size: 12.5, color: T.muted });
      ctx.strokeStyle = T.line; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(168, 160); ctx.lineTo(244, 160); ctx.moveTo(552, 160); ctx.lineTo(420, 160); ctx.stroke();
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Wrong way round? Right-click the contour and choose Reverse path direction' }], 1);
    }
  };

  // ------------------------------------------------------------ Assistant
  S['ai/images/assistant'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      K.rr(ctx, 160, 20, 400, 320, 12); ctx.fillStyle = T.surface; ctx.fill();
      K.text(ctx, 'Assistant', 180, 44, { size: 13, weight: 600, color: T.text });
      K.rr(ctx, 488, 33, 52, 22, 11); ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.stroke();
      ctx.beginPath(); ctx.arc(499, 44, 7, 0, Math.PI * 2); ctx.fillStyle = T.faint; ctx.fill();
      K.text(ctx, 'Off', 522, 44, { size: 11, color: T.muted, align: 'center' });
      const q = 'Which glyphs have no Unicode value?';
      ctx.font = `500 13px ${K.FONT}`;
      const qw = ctx.measureText(q).width + 24;
      K.rr(ctx, 540 - qw, 76, qw, 34, 12); ctx.fillStyle = T.accentSoft; ctx.fill();
      K.text(ctx, q, 540 - qw + 12, 93, { size: 13, color: T.text });
      K.text(ctx, '12 glyphs have no Unicode value:', 180, 140, { size: 13, color: T.text });
      K.text(ctx, 'a.sc   b.sc   c.sc   d.sc   …', 180, 164, { size: 12.5, mono: true, color: T.muted });
      K.text(ctx, 'Want a filter that lists them?', 180, 192, { size: 13, color: T.text });
      K.rr(ctx, 176, 284, 368, 40, 10); ctx.fillStyle = T.bg; ctx.fill(); ctx.strokeStyle = T.line; ctx.stroke();
      K.text(ctx, 'Ask the Assistant…', 192, 304, { size: 13, color: T.faint });
      ctx.beginPath(); ctx.arc(522, 304, 12, 0, Math.PI * 2); ctx.fillStyle = T.accent; ctx.fill();
      ctx.strokeStyle = T.onAccent; ctx.lineWidth = 1.8; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(522, 310); ctx.lineTo(522, 298); ctx.moveTo(517, 303); ctx.lineTo(522, 298); ctx.lineTo(527, 303); ctx.stroke();
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'It can only change your font after you turn editing on' }], 1);
    }
  };

  // --------------------------------------------------------- Python views
  S['python/images/python-views'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      K.rr(ctx, 50, 24, 370, 300, 12); ctx.fillStyle = T.surface; ctx.fill();
      K.rr(ctx, 432, 24, 238, 300, 12); ctx.fill();
      K.text(ctx, 'Scripts', 68, 46, { size: 12.5, weight: 600, color: T.muted });
      K.text(ctx, 'Konsole', 450, 46, { size: 12.5, weight: 600, color: T.muted });
      const code = [
        [['# List glyphs without Unicode', T.faint]],
        [],
        [['font', T.text], [' = ', T.muted], ['Font', T.accent], ['()', T.muted]],
        [['for', T.purple], [' g ', T.text], ['in', T.purple], [' font.glyphs:', T.text]],
        [['    if not', T.purple], [' g.codepoints:', T.text]],
        [['        ', T.text], ['print', T.accent], ['(g.name)', T.text]]
      ];
      ctx.font = `500 13px ${K.MONO}`;
      code.forEach((line, i) => {
        let x = 68;
        for (const [s, c] of line) { K.text(ctx, s, x, 82 + i * 24, { size: 13, mono: true, color: c }); x += ctx.measureText(s).width; }
      });
      const out = [['>>> len(Font().glyphs)', T.text], ['412', T.muted], ['a.sc', T.muted], ['b.sc', T.muted], ['>>> ', T.text]];
      out.forEach(([s, c], i) => K.text(ctx, s, 450, 82 + i * 24, { size: 13, mono: true, color: c }));
      ctx.fillStyle = T.accent; ctx.fillRect(486, 172, 2, 16);
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Scripts for reusable code, Konsole for quick checks' }], 1);
    }
  };

  // ------------------------------------------------------------ Designspace
  S['type-design/images/designspace'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      const O = { x: 250, y: 290 }, X = { x: 210, y: 0 }, Y = { x: 96, y: -62 }, Z = { x: 0, y: -170 };
      const P = (i, j, k) => ({ x: O.x + i * X.x + j * Y.x + k * Z.x, y: O.y + i * X.y + j * Y.y + k * Z.y });
      const edges = [];
      for (const [a, b] of [[[0, 0, 0], [1, 0, 0]], [[0, 0, 0], [0, 1, 0]], [[0, 0, 0], [0, 0, 1]], [[1, 0, 0], [1, 1, 0]], [[1, 0, 0], [1, 0, 1]], [[0, 1, 0], [1, 1, 0]], [[0, 1, 0], [0, 1, 1]], [[0, 0, 1], [1, 0, 1]], [[0, 0, 1], [0, 1, 1]], [[1, 1, 0], [1, 1, 1]], [[1, 0, 1], [1, 1, 1]], [[0, 1, 1], [1, 1, 1]]]) edges.push([P(...a), P(...b), a.join() === '0,0,0' || b.join() === '0,0,0' ? 0 : 1]);
      for (const [a, b, back] of edges) {
        ctx.save(); if (back) ctx.setLineDash([3, 4]);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = back ? T.line : T.faint; ctx.lineWidth = back ? 1 : 1.4; ctx.stroke(); ctx.restore();
      }
      const station = (p, label, o = {}) => {
        ctx.beginPath(); ctx.arc(p.x, p.y, 9, 0, Math.PI * 2); ctx.fillStyle = T.bg; ctx.fill();
        ctx.strokeStyle = o.gray ? T.faint : T.accent; ctx.lineWidth = 1.6; ctx.stroke();
        if (o.def) { ctx.beginPath(); ctx.arc(p.x, p.y, 13.5, 0, Math.PI * 2); ctx.stroke(); }
        if (!o.gray) { ctx.beginPath(); ctx.arc(p.x, p.y, 3.6, 0, Math.PI * 2); ctx.fillStyle = T.accent; ctx.fill(); }
        K.text(ctx, label, p.x + (o.dx || 0), p.y + (o.dy || 0), { size: 12.5, weight: o.gray ? 500 : 600, color: o.gray ? T.faint : T.text, align: o.align || 'left' });
      };
      station(P(1, 1, 0), 'Bold Wide', { gray: true, dx: 16 });
      station(P(1, 0, 1), 'Bold Display', { gray: true, dx: 16, dy: -2 });
      station(P(0, 1, 1), 'Wide Display', { gray: true, dx: -16, align: 'right', dy: -14 });
      station(P(1, 1, 1), 'Bold Wide Display', { gray: true, dx: 16 });
      station(O, 'Light (default)', { def: true, dx: -20, align: 'right' });
      station(P(1, 0, 0), 'Bold', { dx: 0, dy: 26, align: 'center' });
      station(P(0, 1, 0), 'Wide', { dx: 16, dy: 2 });
      station(P(0, 0, 1), 'Display', { dx: -18, align: 'right' });
      const fr = P(0.45, 0, 0);
      ctx.beginPath(); ctx.arc(fr.x, fr.y, 4.5, 0, Math.PI * 2); ctx.fillStyle = T.green; ctx.fill();
      K.text(ctx, 'Regular (free drawing)', fr.x, fr.y + 22, { size: 11.5, color: T.green, align: 'center' });
      K.text(ctx, 'weight →', P(0.5, 0, 0).x, O.y + 46, { size: 11, color: T.faint, align: 'center' });
      K.text(ctx, 'optical size ↑', O.x - 66, P(0, 0, 0.5).y, { size: 11, color: T.faint, align: 'right' });
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'You draw at the stations; the font fills in everything between' }], 1);
    }
  };

  // ------------------------------------------------------------ Pen anatomy
  S['editor/images/pen-anatomy'] = {
    W: 720, H: 405,
    render(ctx, T, t, W, H) {
      const S0 = { x: 200, y: 300 }, S1 = { x: 360, y: 128 }, S2 = { x: 520, y: 300 };
      const segs = [[S0, { x: 200, y: 200 }, { x: 270, y: 128 }, S1], [S1, { x: 450, y: 128 }, { x: 520, y: 200 }, S2]];
      const hw = [20, 30, 20];
      const left = [], right = [];
      segs.forEach((sg, si) => {
        for (let i = 0; i <= 40; i++) {
          const u = i / 40, p = bez(...sg, u);
          const p2 = bez(...sg, Math.min(1, u + 0.001)), p1 = bez(...sg, Math.max(0, u - 0.001));
          let dx = p2.x - p1.x, dy = p2.y - p1.y; const l = Math.hypot(dx, dy); dx /= l; dy /= l;
          const s = u * u * (3 - 2 * u), w = lerp(hw[si], hw[si + 1], s);
          left.push({ x: p.x - dy * w, y: p.y + dx * w }); right.push({ x: p.x + dy * w, y: p.y - dx * w });
        }
      });
      ctx.beginPath(); left.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      for (let i = right.length - 1; i >= 0; i--) ctx.lineTo(right[i].x, right[i].y);
      ctx.closePath(); ctx.fillStyle = T.fill; ctx.fill(); ctx.strokeStyle = T.ink; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(S0.x, S0.y); for (const sg of segs) ctx.bezierCurveTo(sg[1].x, sg[1].y, sg[2].x, sg[2].y, sg[3].x, sg[3].y);
      ctx.strokeStyle = T.accent; ctx.lineWidth = 1.6; ctx.stroke();
      // Pen points: a bar across each skeleton node with diamond handles.
      const bars = [[S0, { x: 1, y: 0 }, hw[0]], [S1, { x: 0, y: 1 }, hw[1]], [S2, { x: 1, y: 0 }, hw[2]]];
      for (const [p, n, w] of bars) {
        const a = { x: p.x - n.x * w, y: p.y - n.y * w }, b = { x: p.x + n.x * w, y: p.y + n.y * w };
        ctx.strokeStyle = T.accentLine; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        for (const q of [a, b]) {
          ctx.save(); ctx.translate(q.x, q.y); ctx.rotate(Math.PI / 4); ctx.beginPath(); ctx.rect(-4, -4, 8, 8);
          ctx.fillStyle = T.nodeFill; ctx.fill(); ctx.strokeStyle = T.accent; ctx.lineWidth = 1.5; ctx.stroke(); ctx.restore();
        }
        K.smooth(ctx, T, p, { color: T.accent });
      }
      // Tension rail on the right segment
      ctx.strokeStyle = T.purple; ctx.globalAlpha = 0.4; ctx.lineWidth = 3; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(384, 128); ctx.lineTo(446, 128); ctx.stroke(); ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(424, 128, 5, 0, Math.PI * 2); ctx.fillStyle = T.purple; ctx.fill();
      // Labels
      const label = (txt, x, y, tx, ty, color, align = 'left') => {
        ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(tx, ty); ctx.stroke();
        K.text(ctx, txt, tx + (align === 'left' ? 6 : -6), ty, { size: 12.5, weight: 600, color, align });
      };
      label('Pen handle', 360, 98, 300, 62, T.accent, 'right');
      label('Tension', 424, 122, 470, 68, T.purple);
      label('Skeleton node', 200, 300, 140, 330, T.text, 'right');
      label('Outline', 548, 250, 600, 230, T.text);
      K.captions(ctx, T, W, H, [{ a: -1, b: 99, text: 'Shape the skeleton and its pen points, and the outline follows' }], 1);
    }
  };
})();
