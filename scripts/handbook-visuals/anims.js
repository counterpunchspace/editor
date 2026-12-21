// Animated scenes. Each scene: { W, H, dur, render(ctx, T, t, W, H) }.
(function () {
  const S = window.SCENES;
  const { lp, lerp, lin, prog, dist, bez, split, balanced, track, inAny, ring } = K;

  // ---------------------------------------------------------------- Pen tool
  // Draws a "D" exactly the way the Pen tool behaves:
  // click = corner, click+drag = smooth handle (along a preceding line),
  // the next segment previews the balanced curve, a plain click ends it,
  // and the following straight line keeps the curve end smooth.
  S['editor/images/pen-drawing'] = {
    W: 720, H: 405, dur: 13.0,
    render(ctx, T, t, W, H) {
      const p0 = { x: 268, y: 300 }, p1 = { x: 268, y: 96 }, p2 = { x: 368, y: 96 };
      const p3 = { x: 470, y: 198 }, p4 = { x: 368, y: 300 };
      const H2 = { x: 424, y: 96 }, P3D = { x: 470, y: 256 };
      K.metrics(ctx, T, W, [[96, 'cap height'], [300, 'baseline']]);

      const cur = track([
        [0, 200, 350], [0.5, 200, 350], [1.2, p0.x, p0.y], [1.6, p0.x, p0.y], [2.6, p1.x, p1.y],
        [3.0, p1.x, p1.y], [3.9, p2.x, p2.y], [4.1, p2.x, p2.y], [4.9, H2.x, H2.y],
        [5.3, H2.x, H2.y], [6.6, p3.x, p3.y], [6.9, p3.x, p3.y], [7.7, P3D.x, P3D.y],
        [8.1, P3D.x, P3D.y], [9.2, p4.x, p4.y], [9.7, p4.x, p4.y], [10.7, p0.x, p0.y],
        [11.4, p0.x, p0.y], [12.3, 200, 350]
      ], t);
      const clicks = [1.35, 2.75, 9.45, 10.9];
      const presses = [[4.0, 5.1], [6.8, 7.9]];

      const segs = [], nodes = [];
      let preview = null, out = null, mirror = null, bull = 0, fill = 0;
      if (t >= 1.35) nodes.push({ p: p0 });
      if (t >= 1.35 && t < 2.75) preview = { a: p0, b: cur };
      if (t >= 2.75) { segs.push({ a: p0, b: p1 }); nodes.push({ p: p1 }); }
      if (t >= 2.75 && t < 4.0) preview = { a: p1, b: cur };
      if (t >= 4.0) {
        segs.push({ a: p1, b: p2 });
        const ox = t < 4.9 ? Math.max(p2.x, cur.x) : H2.x;
        out = { a: p2, h: { x: ox, y: p2.y } };
        nodes.push({ p: p2, smooth: ox - p2.x > 1 });
      }
      if (t >= 5.1 && t < 6.8) {
        const b = balanced(p2, H2, cur);
        preview = { a: p2, h1: b.h1, h2: b.h2, b: cur, ha: H2 };
      }
      if (t >= 6.8) {
        const b = balanced(p2, H2, p3);
        const oy = t < 7.7 ? Math.max(p3.y, cur.y) : P3D.y;
        const o3 = { x: p3.x, y: oy };
        const dragged = oy - p3.y > 1;
        const h2 = dragged ? { x: 2 * p3.x - o3.x, y: 2 * p3.y - o3.y } : b.h2;
        segs.push({ a: p2, h1: b.h1, h2, b: p3 });
        nodes.push({ p: p3, smooth: dragged });
        out = { a: p3, h: o3 };
        mirror = dragged ? { a: p3, h: h2 } : null;
      }
      if (t >= 7.9 && t < 9.45) {
        const b = balanced(p3, P3D, cur);
        preview = { a: p3, h1: b.h1, h2: b.h2, b: cur };
      }
      if (t >= 9.45) {
        out = null; mirror = null;
        const b = balanced(p3, P3D, p4);
        segs.push({ a: p3, h1: b.h1, h2: b.h2, b: p4 });
        nodes.push({ p: p4, smooth: t >= 10.9 || (t >= 9.45 && dist(cur, p4) > 18) });
      }
      if (t >= 9.45 && t < 10.9) {
        preview = { a: p4, b: cur };
        bull = lin(dist(cur, p0), 60, 25);
      }
      if (t >= 10.9) { segs.push({ a: p4, b: p0 }); fill = lin(t, 10.9, 11.4); }

      K.outline(ctx, T, segs, { closed: fill > 0, fill });
      if (preview) {
        ctx.save();
        ctx.beginPath(); ctx.moveTo(preview.a.x, preview.a.y);
        if (preview.h1) ctx.bezierCurveTo(preview.h1.x, preview.h1.y, preview.h2.x, preview.h2.y, preview.b.x, preview.b.y);
        else ctx.lineTo(preview.b.x, preview.b.y);
        ctx.strokeStyle = T.accent; ctx.lineWidth = 1.6; ctx.stroke();
        ctx.restore();
        if (preview.h1) {
          K.handle(ctx, T, preview.a, preview.h1, { color: T.accentLine });
          K.handle(ctx, T, preview.b, preview.h2, { color: T.accentLine });
        }
      }
      for (const s of segs) if (s.h1) { K.handle(ctx, T, s.a, s.h1); K.handle(ctx, T, s.b, s.h2); }
      if (out) K.handle(ctx, T, out.a, out.h, { color: T.accent, sel: true });
      if (mirror) K.handle(ctx, T, mirror.a, mirror.h, { color: T.accent, sel: true });
      if (bull > 0) K.bullseye(ctx, T, p0, bull);
      nodes.forEach((n, i) => K.node(ctx, T, n.p, n.smooth, { sel: fill === 0 && i === nodes.length - 1 }));

      K.cursor(ctx, T, cur.x, cur.y, { pressed: inAny(t, presses), ring: ring(t, clicks.concat(presses.map((p) => p[0]))) });
      K.captions(ctx, T, W, H, [
        { a: 0, b: 3.0, text: 'Click to place corner points' },
        { a: 3.0, b: 8.0, text: 'Click and drag to pull out a smooth curve' },
        { a: 8.0, b: 9.7, text: 'Click to end the curve' },
        { a: 9.7, b: 12.8, text: 'Click the first point to close the contour' }
      ], t);
    }
  };

  // ---------------------------------------------------------- Curve editing
  S['editor/images/curve-editing'] = {
    W: 720, H: 405, dur: 12.2,
    render(ctx, T, t, W, H) {
      const L = { x: 170, y: 296 }, R = { x: 550, y: 296 }, N0 = { x: 360, y: 118 };
      const hLs0 = { x: 170, y: 196 }, hRs0 = { x: 550, y: 196 };
      K.metrics(ctx, T, W, [[296, null]]);

      const cur = track([
        [0, 440, 250], [0.4, 440, 250], [1.2, 360, 118], [3.7, 360, 118], [4.4, 444, 118],
        [4.7, 444, 118], [6.0, 508, 78], [6.6, 508, 78], [7.5, 360, 118], [7.9, 360, 118],
        [9.2, 402, 86], [10.2, 402, 86], [11.1, 470, 250]
      ], t);
      // Beat 1: double-click turns the corner smooth; the handles line up.
      const u1 = prog(t, 1.9, 2.5);
      let hL = lp({ x: 285, y: 148 }, { x: 279, y: 118 }, u1);
      let hR = lp({ x: 442, y: 98 }, { x: 444, y: 118 }, u1);
      const isSmooth = t >= 1.85;
      // Beat 2: Shift-drag keeps the handle horizontal.
      let guide = false;
      if (t >= 4.6) {
        hR = { x: t < 6.0 ? Math.max(cur.x, 444) : 508, y: 118 };
        guide = t < 6.3;
      }
      // Beat 3: Cmd/Ctrl+Alt/Option-drag nudges the point; neighbors scale in proportion.
      let N = { ...N0 }, hLs = { ...hLs0 }, hRs = { ...hRs0 };
      if (t >= 7.9) {
        N = t < 9.2 ? { x: cur.x, y: cur.y } : { x: 402, y: 86 };
        const sxL = (N.x - L.x) / (N0.x - L.x), syL = (N.y - L.y) / (N0.y - L.y);
        const sxR = (N.x - R.x) / (N0.x - R.x), syR = (N.y - R.y) / (N0.y - R.y);
        const mapL = (p) => ({ x: L.x + (p.x - L.x) * sxL, y: L.y + (p.y - L.y) * syL });
        const mapR = (p) => ({ x: R.x + (p.x - R.x) * sxR, y: R.y + (p.y - R.y) * syR });
        hLs = mapL(hLs0); hL = mapL(hL); hR = mapR(hR); hRs = mapR(hRs0);
      }
      const selNode = t < 3.7 || t >= 7.8;
      const selHandle = t >= 4.6 && t < 7.0;

      if (guide) {
        ctx.save(); ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(150, 118); ctx.lineTo(600, 118);
        ctx.strokeStyle = T.accentLine; ctx.lineWidth = 1; ctx.stroke(); ctx.restore();
      }
      K.outline(ctx, T, [{ a: L, h1: hLs, h2: hL, b: N }, { a: N, h1: hR, h2: hRs, b: R }], { width: 2 });
      K.handle(ctx, T, L, hLs); K.handle(ctx, T, R, hRs);
      K.handle(ctx, T, N, hL, { color: selNode || selHandle ? T.accent : T.handle });
      K.handle(ctx, T, N, hR, { color: selNode || selHandle ? T.accent : T.handle, sel: selHandle });
      K.corner(ctx, T, L); K.corner(ctx, T, R);
      K.node(ctx, T, N, isSmooth, { sel: selNode });

      K.cursor(ctx, T, cur.x, cur.y, { pressed: inAny(t, [[4.6, 6.3], [7.8, 9.6]]), ring: ring(t, [1.45, 1.7, 4.6, 7.8]) });
      K.captions(ctx, T, W, H, [
        { a: 0, b: 3.6, text: 'Double-click a point to make it smooth' },
        { a: 3.6, b: 7.3, keys: ['Shift'], text: '+ drag a handle to keep it horizontal' },
        { a: 7.3, b: 12.0, keys: ['Cmd/Ctrl', 'Alt/Option'], text: '+ drag a point to nudge its curves in proportion' }
      ], t);
    }
  };

  // ------------------------------------------------- Insert, Convert, Cut
  S['editor/images/insert-convert-cut'] = {
    W: 720, H: 405, dur: 12.0,
    render(ctx, T, t, W, H) {
      const BL = { x: 262, y: 300 }, TL = { x: 262, y: 112 }, TR = { x: 400, y: 112 }, BR = { x: 400, y: 300 };
      const C1 = { x: 500, y: 112 }, C2 = { x: 500, y: 300 };
      const bz = (u) => bez(TR, C1, C2, BR, u);
      const M = bz(0.5); // the curve’s right-most point
      const tool = t < 4.2 ? 'Insert' : t < 8.0 ? 'Convert' : 'Cut';
      K.toolbar(ctx, T, W, ['Select', 'Pen', 'Insert', 'Convert', 'Cut'], tool);

      let cur;
      if (t < 1.3) cur = track([[0, 590, 170], [0.5, 590, 170], [1.3, bz(0.2).x, bz(0.2).y]], t);
      else if (t < 2.6) cur = bz(lerp(0.2, 0.5, prog(t, 1.4, 2.5)));
      else cur = track([[2.6, M.x, M.y], [4.5, M.x, M.y], [5.4, 262, 206], [8.2, 262, 206], [9.1, 262, 112], [10.6, 262, 112], [11.4, 330, 340]], t);

      const inserted = t >= 2.8;
      const converted = t >= 5.7, convA = lin(t, 5.7, 6.0);
      const cut = t >= 9.3, openA = lin(t, 9.3, 9.7);
      const [s1, s2] = split(TR, C1, C2, BR, 0.5);
      const left = converted ? { a: BL, h1: lp(BL, TL, 1 / 3), h2: lp(BL, TL, 2 / 3), b: TL } : { a: BL, b: TL };
      const right = inserted
        ? [{ a: TR, h1: s1[1], h2: s1[2], b: s1[3] }, { a: s2[0], h1: s2[1], h2: s2[2], b: BR }]
        : [{ a: TR, h1: C1, h2: C2, b: BR }];
      const segs = [left, { a: TL, b: TR }, ...right, { a: BR, b: BL }];
      K.outline(ctx, T, segs, { closed: !cut, fill: 1 - openA });

      for (const s of right) { K.handle(ctx, T, s.a, s.h1); K.handle(ctx, T, s.b, s.h2); }
      if (converted) {
        K.handle(ctx, T, BL, left.h1, { alpha: convA, color: t < 8 ? T.accent : T.handle });
        K.handle(ctx, T, TL, left.h2, { alpha: convA, color: t < 8 ? T.accent : T.handle });
      }
      if (t >= 1.3 && t < 2.8) K.smooth(ctx, T, cur, { color: T.accent });
      K.corner(ctx, T, BL); K.corner(ctx, T, TR); K.corner(ctx, T, BR);
      if (inserted) K.smooth(ctx, T, M, { sel: t < 4.2 });
      if (cut) {
        ctx.save(); ctx.globalAlpha = openA;
        ctx.beginPath(); ctx.arc(TL.x, TL.y, 8, 0, Math.PI * 2);
        ctx.strokeStyle = T.red; ctx.lineWidth = 1.5; ctx.stroke(); ctx.restore();
      }
      K.corner(ctx, T, TL, { sel: cut });

      K.cursor(ctx, T, cur.x, cur.y, { ring: ring(t, [2.8, 5.7, 9.3]) });
      K.captions(ctx, T, W, H, [
        { a: 0, b: 4.3, keys: ['I'], text: 'Insert: click a segment to add a point' },
        { a: 4.3, b: 8.1, keys: ['C'], text: 'Convert: click a straight segment to make it a curve' },
        { a: 8.1, b: 11.8, text: 'Cut: click a point to open the contour there' }
      ], t);
    }
  };

  // ------------------------------------------------------ Node snapping
  S['editor/images/node-snapping'] = {
    W: 720, H: 405, dur: 7.2,
    render(ctx, T, t, W, H) {
      const XH = 120, BASE = 300;
      K.metrics(ctx, T, W, [[XH, 'x-height'], [BASE, 'baseline']]);
      const P = { x: 420, y: BASE }, Q = { x: 548, y: BASE }, E0 = { x: 476, y: 178 };
      const cur = track([[0, 520, 240], [0.4, 520, 240], [1.1, E0.x, E0.y], [1.5, E0.x, E0.y], [2.8, 458, 116], [4.1, 423, 117], [5.0, 423, 117], [5.9, 520, 240]], t);
      const pressing = t >= 1.4 && t < 4.6;
      const raw = t < 1.5 ? E0 : (t < 4.1 ? cur : { x: 423, y: 117 });
      const sy = Math.abs(raw.y - XH) < 7, sx = Math.abs(raw.x - P.x) < 7;
      const E = { x: sx ? P.x : raw.x, y: sy ? XH : raw.y };

      const ref = [{ a: { x: 200, y: BASE }, b: { x: 200, y: XH } }, { a: { x: 200, y: XH }, b: { x: 244, y: XH } }, { a: { x: 244, y: XH }, b: { x: 244, y: BASE } }, { a: { x: 244, y: BASE }, b: { x: 200, y: BASE } }];
      K.outline(ctx, T, ref, { closed: true, fill: 1 });
      ref.forEach((s) => K.corner(ctx, T, s.a));

      if (pressing && sy) {
        ctx.save(); ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(60, XH); ctx.lineTo(W - 60, XH);
        ctx.strokeStyle = T.orange; ctx.lineWidth = 1.2; ctx.stroke(); ctx.restore();
      }
      if (pressing && sx) {
        ctx.save(); ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(P.x, BASE + 20); ctx.lineTo(P.x, XH - 30);
        ctx.strokeStyle = T.orange; ctx.lineWidth = 1.2; ctx.stroke(); ctx.restore();
        ctx.beginPath(); ctx.arc(P.x, P.y, 8, 0, Math.PI * 2); ctx.strokeStyle = T.orange; ctx.lineWidth = 1.5; ctx.stroke();
      }
      const tri = [{ a: P, b: Q }, { a: Q, b: E }, { a: E, b: P }];
      K.outline(ctx, T, tri, { closed: true, fill: 1 });
      K.corner(ctx, T, P); K.corner(ctx, T, Q);
      K.corner(ctx, T, E, { sel: true, color: pressing && (sx || sy) ? T.orange : T.accent });

      K.cursor(ctx, T, cur.x, cur.y, { pressed: pressing, ring: ring(t, [1.4]) });
      K.captions(ctx, T, W, H, [{ a: 0, b: 7.0, text: 'With Node Snapping on, points snap into line' }], t);
    }
  };

  // ---------------------------------------------------- Axes & stations
  S['editor/images/axes-interpolation'] = {
    W: 720, H: 405, dur: 10.0,
    render(ctx, T, t, W, H) {
      let wn = 0;
      if (t >= 1.3 && t < 4.4) wn = prog(t, 1.3, 4.3);
      else if (t >= 4.4 && t < 5.8) wn = 1;
      else if (t >= 5.8) wn = 1 - prog(t, 5.8, 8.4);
      const on = wn < 0.01 || wn > 0.99;
      const base = 250, cap = 70;
      K.metrics(ctx, T, W, [[cap, null], [base, null]], 150, 570);
      const sw = lerp(24, 68, wn), bar = lerp(20, 44, wn), gw = lerp(220, 276, wn);
      const l = 360 - gw / 2, r = 360 + gw / 2, mid = (cap + base) / 2 + 4;
      const pts = [
        [l, base], [l, cap], [l + sw, cap], [l + sw, mid - bar / 2], [r - sw, mid - bar / 2], [r - sw, cap],
        [r, cap], [r, base], [r - sw, base], [r - sw, mid + bar / 2], [l + sw, mid + bar / 2], [l + sw, base]
      ].map(([x, y]) => ({ x, y }));
      const segs = pts.map((p, i) => ({ a: p, b: pts[(i + 1) % pts.length] }));
      K.outline(ctx, T, segs, { closed: true, fill: 1, color: on ? T.ink : T.faint });
      pts.forEach((p) => K.corner(ctx, T, p, { gray: !on }));

      // Slider
      const x1 = 250, x2 = 470, y = 306, tx = lerp(x1, x2, wn);
      K.text(ctx, 'Weight', x1 - 18, y, { size: 12, color: T.muted, align: 'right' });
      K.rr(ctx, x1, y - 2, x2 - x1, 4, 2); ctx.fillStyle = T.line; ctx.fill();
      K.rr(ctx, x1, y - 2, Math.max(0, tx - x1), 4, 2); ctx.fillStyle = T.accent; ctx.fill();
      for (const [x, label] of [[x1, 'Light'], [x2, 'Bold']]) {
        ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fillStyle = T.accent; ctx.fill();
        K.text(ctx, label, x, y + 20, { size: 11, color: T.muted, align: 'center' });
      }
      ctx.beginPath(); ctx.arc(tx, y, 8, 0, Math.PI * 2); ctx.fillStyle = T.bg; ctx.fill();
      ctx.strokeStyle = T.accent; ctx.lineWidth = 2; ctx.stroke();
      K.text(ctx, String(Math.round(300 + wn * 400)), x2 + 20, y, { size: 12, mono: true, color: T.muted });

      const cur = t < 1.0 ? track([[0, 320, 360], [0.3, 320, 360], [1.0, x1, y]], t)
        : t < 8.6 ? { x: tx, y } : track([[8.6, tx, y], [9.4, 320, 360]], t);
      K.cursor(ctx, T, cur.x, cur.y, { pressed: inAny(t, [[1.1, 4.5], [5.6, 8.5]]) });
      const A = 'On a station, the drawing is editable', B = 'In between, the outline is interpolated and gray';
      K.captions(ctx, T, W, H, [
        { a: 0, b: 1.7, text: A }, { a: 1.7, b: 4.3, text: B }, { a: 4.3, b: 6.2, text: A },
        { a: 6.2, b: 8.4, text: B }, { a: 8.4, b: 9.8, text: A }
      ], t);
    }
  };

  // ------------------------------------------------- Sidebearing formula
  function strokeLetter(ctx, color, kind, x, base) {
    // Simple sans n / h built from strokes. x = outer left edge of the stem.
    const sw = 24, xh = 136, body = 112;
    const c = x + sw / 2, r = x + body - sw / 2, top = base - xh + sw / 2;
    ctx.save();
    ctx.strokeStyle = color; ctx.lineWidth = sw; ctx.lineCap = 'butt'; ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(c, base); ctx.lineTo(c, kind === 'h' ? base - 206 : base - xh); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(c, top + 46);
    ctx.bezierCurveTo(c, top + 8, c + 22, top, (c + r) / 2 + 4, top);
    ctx.bezierCurveTo(r - 12, top, r, top + 14, r, top + 46);
    ctx.lineTo(r, base); ctx.stroke();
    ctx.restore();
    return body;
  }
  S['editor/images/sidebearing-formula'] = {
    W: 720, H: 405, dur: 8.0,
    render(ctx, T, t, W, H) {
      const base = 252, scale = 0.5, rsb = 22;
      const Ln = lerp(40, 80, prog(t, 3.0, 3.6));
      const Lh = lerp(40, 80, prog(t, 3.9, 4.5));
      const cells = [
        { kind: 'n', x0: 140, L: Ln },
        { kind: 'h', x0: 420, L: Lh }
      ];
      for (const c of cells) {
        const lsb = c.L * scale, adv = lsb + 112 + rsb;
        ctx.fillStyle = T.accentSoft; ctx.fillRect(c.x0, base - 214, lsb, 214);
        ctx.strokeStyle = T.line; ctx.lineWidth = 1;
        for (const x of [c.x0, c.x0 + adv]) { ctx.beginPath(); ctx.moveTo(x, base - 222); ctx.lineTo(x, base + 12); ctx.stroke(); }
        ctx.strokeStyle = T.metric; ctx.beginPath(); ctx.moveTo(c.x0 - 16, base); ctx.lineTo(c.x0 + adv + 16, base); ctx.stroke();
        strokeLetter(ctx, T.solid, c.kind, c.x0 + lsb, base);
      }
      // Fields
      const fy = 300;
      K.text(ctx, 'LSB', 140, fy, { size: 12, color: T.muted });
      let nVal = '40';
      if (t >= 2.0) nVal = '8';
      if (t >= 2.3) nVal = '80';
      K.field(ctx, T, 172, fy, 64, nVal, { focus: t >= 1.5 && t < 2.9, selected: t >= 1.6 && t < 2.0 });
      K.text(ctx, 'LSB', 420, fy, { size: 12, color: T.muted });
      const pulse = t >= 3.9 && t < 4.8;
      K.field(ctx, T, 452, fy, 64, '=n', { focus: pulse, color: T.accent });
      K.text(ctx, String(Math.round(Lh)), 528, fy, { size: 13, mono: true, color: T.muted });

      const cur = track([[0, 330, 340], [0.5, 330, 340], [1.3, 214, 302], [2.6, 214, 302], [3.2, 300, 336], [6.6, 300, 336], [7.4, 330, 340]], t);
      K.cursor(ctx, T, cur.x, cur.y, { ring: ring(t, [1.5]) });
      K.captions(ctx, T, W, H, [
        { a: 0, b: 3.8, text: 'Type a new left sidebearing for n' },
        { a: 3.8, b: 7.8, text: 'h follows by itself, because its sidebearing is =n' }
      ], t);
    }
  };

  // ------------------------------------------------------- Text kerning
  function letterAV(ctx, color, kind, x, base, cap) {
    ctx.save();
    ctx.beginPath(); ctx.rect(x - 20, cap, 190, base - cap); ctx.clip();
    ctx.strokeStyle = color; ctx.lineWidth = 26; ctx.lineJoin = 'miter'; ctx.lineCap = 'butt';
    ctx.beginPath();
    if (kind === 'A') { ctx.moveTo(x + 8, base + 20); ctx.lineTo(x + 75, cap - 20); ctx.lineTo(x + 142, base + 20); }
    else { ctx.moveTo(x + 8, cap - 20); ctx.lineTo(x + 75, base + 20); ctx.lineTo(x + 142, cap - 20); }
    ctx.stroke();
    if (kind === 'A') { ctx.lineWidth = 20; ctx.beginPath(); ctx.moveTo(x + 36, base - 58); ctx.lineTo(x + 114, base - 58); ctx.stroke(); }
    ctx.restore();
  }
  S['editor/images/text-kerning'] = {
    W: 720, H: 405, dur: 7.6,
    render(ctx, T, t, W, H) {
      const base = 250, cap = 100, gw = 150;
      const taps = [1.6, 2.2, 2.8, 3.4, 4.0, 4.6];
      let k = 0;
      taps.forEach((tp) => { k -= 10 * K.easeOut((t - tp) / 0.18) * (t >= tp ? 1 : 0); });
      const kp = k * 0.6;
      const start = 360 - (3 * gw + kp) / 2;
      letterAV(ctx, T.solid, 'A', start, base, cap);
      letterAV(ctx, T.solid, 'V', start + gw + kp, base, cap);
      letterAV(ctx, T.solid, 'A', start + 2 * gw + kp, base, cap);
      ctx.strokeStyle = T.metric; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(120, base); ctx.lineTo(600, base); ctx.stroke();
      const cx = start + gw + kp / 2;
      ctx.strokeStyle = T.accent; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(cx, cap - 12); ctx.lineTo(cx, base + 14); ctx.stroke();
      const v = Math.round(k);
      K.text(ctx, v === 0 ? '0' : '−' + Math.abs(v), cx, cap - 30, { size: 13, mono: true, weight: 600, color: T.accent, align: 'center' });
      K.captions(ctx, T, W, H, [{
        a: 0, b: 7.4, keys: ['Shift', 'Alt/Option', '←'], text: 'Tighten the pair at the caret',
        active: (tt) => taps.some((tp) => tt >= tp && tt < tp + 0.2)
      }], t);
    }
  };

  // -------------------------------------------------- Auto composition
  function ring2(ctx, color, cx, cy) {
    ctx.save(); ctx.beginPath(); ctx.ellipse(cx, cy, 56, 62, 0, 0, Math.PI * 2);
    ctx.strokeStyle = color; ctx.lineWidth = 22; ctx.stroke(); ctx.restore();
  }
  function anchor(ctx, T, p, sel) {
    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(Math.PI / 4);
    ctx.beginPath(); ctx.rect(-4.2, -4.2, 8.4, 8.4);
    ctx.fillStyle = sel ? T.orange : T.nodeFill; ctx.fill(); ctx.strokeStyle = T.orange; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.restore();
  }
  S['editor/images/auto-composition'] = {
    W: 720, H: 405, dur: 8.4,
    render(ctx, T, t, W, H) {
      const cy = 218, ay = 124;
      const cur = track([[0, 610, 300], [3.0, 610, 300], [3.8, 240, ay], [4.2, 240, ay], [5.2, 276, ay], [6.6, 276, ay], [7.5, 610, 300]], t);
      const shift = t < 4.2 ? 0 : t < 5.2 ? cur.x - 240 : 36;
      const pressing = t >= 4.0 && t < 5.5;
      // Base glyph o with its top anchor
      ring2(ctx, T.solid, 240, cy);
      anchor(ctx, T, { x: 240 + shift, y: ay }, pressing);
      K.text(ctx, 'top', 250 + shift, ay - 14, { size: 11, color: T.orange });
      // Composite ö: base component + mark component attached at the anchor
      ring2(ctx, T.comp, 480, cy);
      const drop = K.easeOutBack(lin(t, 0.8, 1.6));
      const mx = 480 + shift, my = ay - 4 - (1 - drop) * 70;
      ctx.save(); ctx.globalAlpha = lin(t, 0.8, 1.1); ctx.fillStyle = T.comp;
      for (const dx of [-27, 27]) { ctx.beginPath(); ctx.arc(mx + dx, my, 13, 0, Math.PI * 2); ctx.fill(); }
      ctx.restore();
      ctx.strokeStyle = T.metric; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(150, cy + 73); ctx.lineTo(330, cy + 73); ctx.moveTo(390, cy + 73); ctx.lineTo(570, cy + 73); ctx.stroke();
      K.text(ctx, 'o', 240, 316, { size: 12, color: T.muted, align: 'center' });
      K.text(ctx, 'ö  (automatic)', 480, 316, { size: 12, color: T.muted, align: 'center' });
      K.cursor(ctx, T, cur.x, cur.y, { pressed: pressing, ring: ring(t, [4.0]) });
      K.captions(ctx, T, W, H, [
        { a: 0, b: 3.0, text: 'Marks snap onto the anchors of their base glyph' },
        { a: 3.0, b: 8.2, text: 'Move an anchor, and every composite follows' }
      ], t);
    }
  };

  // ----------------------------------------- Paragraph width & preview split
  S['editor/images/editor-preview-splits'] = {
    W: 720, H: 405, dur: 8.6,
    render(ctx, T, t, W, H) {
      const px = 70, py = 26, pw = 580, ph = 320;
      K.rr(ctx, px, py, pw, ph, 12); ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.stroke();
      const cur = track([[0, 560, 300], [0.4, 560, 300], [1.1, 600, 66], [1.3, 600, 66], [2.9, 400, 66], [3.5, 400, 66], [4.3, 622, 46], [5.8, 622, 46], [6.6, 520, 250]], t);
      const colW = t < 1.3 ? 490 : t < 2.9 ? cur.x - 110 : 290;
      const split = K.easeOut(lin(t, 4.6, 5.2));
      const divY = py + ph - 130 * split;
      const sentence = 'Typography gives language a lasting visual form.';
      // + button and size label
      ctx.beginPath(); ctx.arc(622, 46, 10, 0, Math.PI * 2); ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.fillStyle = T.bg; ctx.fill(); ctx.stroke();
      K.text(ctx, '+', 622, 45.5, { size: 15, color: T.muted, align: 'center' });
      K.text(ctx, '36 pt', 600, 46, { size: 11, mono: true, color: T.faint, align: 'right' });
      // Upper text
      ctx.save(); ctx.beginPath(); ctx.rect(px, py, pw, divY - py); ctx.clip();
      ctx.font = `600 30px ${K.FONT}`; ctx.fillStyle = T.solid; ctx.textBaseline = 'alphabetic';
      K.wrap(ctx, sentence, colW).forEach((ln, i) => ctx.fillText(ln, 110, 116 + i * 40));
      ctx.setLineDash([3, 4]); ctx.strokeStyle = T.accentLine; ctx.lineWidth = 1;
      for (const x of [110, 110 + colW]) { ctx.beginPath(); ctx.moveTo(x, 72); ctx.lineTo(x, 240); ctx.stroke(); }
      ctx.setLineDash([]);
      for (const x of [110, 110 + colW]) { ctx.beginPath(); ctx.arc(x, 66, 5.5, 0, Math.PI * 2); ctx.fillStyle = T.accent; ctx.fill(); }
      ctx.restore();
      if (split > 0) {
        ctx.strokeStyle = T.line; ctx.beginPath(); ctx.moveTo(px, divY); ctx.lineTo(px + pw, divY); ctx.stroke();
        ctx.save(); ctx.beginPath(); ctx.rect(px, divY, pw, py + ph - divY); ctx.clip();
        ctx.font = `600 15px ${K.FONT}`; ctx.fillStyle = T.solid; ctx.textBaseline = 'alphabetic';
        K.wrap(ctx, sentence, colW / 2).forEach((ln, i) => ctx.fillText(ln, 110, divY + 40 + i * 20));
        K.text(ctx, '18 pt', 630, divY + 20, { size: 11, mono: true, color: T.faint, align: 'right' });
        ctx.restore();
      }
      K.cursor(ctx, T, cur.x, cur.y, { pressed: inAny(t, [[1.2, 3.0]]), ring: ring(t, [1.2, 4.5]) });
      K.captions(ctx, T, W, H, [
        { a: 0, b: 3.4, text: 'Drag the handles to set the paragraph width' },
        { a: 3.4, b: 8.4, text: 'Click + to add a smaller live preview below' }
      ], t);
    }
  };

  // -------------------------------------------------------- Undo surfaces
  S['reference/images/undo-surfaces'] = {
    W: 720, H: 405, dur: 8.4,
    render(ctx, T, t, W, H) {
      const focusFI = lin(t, 3.7, 4.0);
      const views = [['Editor', 110], ['Overview', 280], ['Font Info', 450]];
      views.forEach(([name, x], i) => {
        const f = i === 0 ? 1 - focusFI : i === 2 ? focusFI : 0;
        K.rr(ctx, x, 34, 160, 56, 10); ctx.fillStyle = T.surface; ctx.fill();
        if (f > 0) { ctx.save(); ctx.globalAlpha = f; ctx.strokeStyle = T.accent; ctx.lineWidth = 1.6; ctx.stroke(); ctx.restore(); }
        K.text(ctx, name, x + 16, 62, { size: 13.5, weight: 600, color: T.text });
      });
      K.text(ctx, 'History', 110, 124, { size: 12, weight: 600, color: T.muted });
      const rows = [['Move point in “a”', 0, 2.0], ['Duplicate glyph “e”', 1, null], ['Change family name', 2, 5.3]];
      rows.forEach(([label, view, undoAt], i) => {
        const y = 156 + i * 44;
        const reach = view === 0 ? 1 - focusFI : view === 2 ? focusFI : 0;
        const alpha = 0.3 + 0.7 * reach;
        ctx.save(); ctx.globalAlpha = alpha;
        K.rr(ctx, 110, y - 17, 500, 34, 8); ctx.fillStyle = T.surface; ctx.fill();
        K.text(ctx, label, 128, y, { size: 13, color: T.text });
        K.text(ctx, views[view][0], 594, y, { size: 11.5, color: T.muted, align: 'right' });
        if (undoAt != null && t >= undoAt) {
          ctx.font = `500 13px ${K.FONT}`;
          const w = ctx.measureText(label).width * K.easeOut((t - undoAt) / 0.35);
          ctx.strokeStyle = T.muted; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(128, y + 0.5); ctx.lineTo(128 + w, y + 0.5); ctx.stroke();
        }
        ctx.restore();
      });
      const cur = track([[0, 560, 330], [2.7, 560, 330], [3.5, 540, 66], [4.0, 540, 66], [4.7, 590, 330]], t);
      K.cursor(ctx, T, cur.x, cur.y, { ring: ring(t, [3.7]) });
      K.captions(ctx, T, W, H, [
        { a: 0, b: 3.6, keys: ['Cmd/Ctrl', 'Z'], text: 'undoes edits of the focused view', active: (x) => x >= 1.8 && x < 2.1 },
        { a: 3.6, b: 8.2, keys: ['Cmd/Ctrl', 'Z'], text: 'in Font Info undoes font settings', active: (x) => x >= 5.1 && x < 5.4 }
      ], t);
    }
  };
})();
