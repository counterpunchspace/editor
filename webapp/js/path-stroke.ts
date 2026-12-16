import { glyphsAttrFromFormatSpecific } from './punch-fill-contours';

export type GlyphsCapCode = 0 | 1 | 2 | 3;
export type GlyphsJoinCode = 0 | 1 | 2;
export type StrokeCapStyle = 'butt' | 'round' | 'roundInscribed' | 'square';
export type StrokeJoinStyle = 'miter' | 'round' | 'bevel';

export type PathStrokeOptions = {
    width?: number | null;
    height?: number | null;
    position?: number | null;
    cap?: StrokeCapStyle | GlyphsCapCode | null;
    capStart?: StrokeCapStyle | GlyphsCapCode | null;
    capEnd?: StrokeCapStyle | GlyphsCapCode | null;
    join?: StrokeJoinStyle | GlyphsJoinCode | null;
};

const CAP_NAMES: readonly StrokeCapStyle[] = [
    'butt',
    'round',
    'roundInscribed',
    'square'
];
const JOIN_NAMES: readonly StrokeJoinStyle[] = ['miter', 'round', 'bevel'];

export function glyphsCapCodeToName(code: GlyphsCapCode): StrokeCapStyle {
    return CAP_NAMES[code] ?? 'butt';
}

export function strokeCapNameToCode(
    value: StrokeCapStyle | GlyphsCapCode | string | number
): GlyphsCapCode {
    if (typeof value === 'number') {
        const r = Math.round(value);
        return r === 1 || r === 2 || r === 3 ? r : 0;
    }
    const normalized = String(value).trim().toLowerCase();
    if (normalized === 'round' || normalized === '1') return 1;
    if (
        normalized === 'roundinscribed' ||
        normalized === 'round_inscribed' ||
        normalized === 'round-inscribed' ||
        normalized === '2'
    )
        return 2;
    if (normalized === 'square' || normalized === '3') return 3;
    if (normalized === 'butt' || normalized === 'flat' || normalized === '0')
        return 0;
    throw new Error(
        `Invalid stroke cap style: ${JSON.stringify(value)}. Expected "butt", "round", "roundInscribed", or "square".`
    );
}

export function glyphsJoinCodeToName(code: GlyphsJoinCode): StrokeJoinStyle {
    return JOIN_NAMES[code] ?? 'miter';
}

export function strokeJoinNameToCode(
    value: StrokeJoinStyle | GlyphsJoinCode | string | number
): GlyphsJoinCode {
    if (typeof value === 'number') {
        const r = Math.round(value);
        return r === 1 || r === 2 ? r : 0;
    }
    const normalized = String(value).trim().toLowerCase();
    if (normalized === 'round' || normalized === '1') return 1;
    if (normalized === 'bevel' || normalized === '2') return 2;
    if (normalized === 'miter' || normalized === '0') return 0;
    throw new Error(
        `Invalid stroke join style: ${JSON.stringify(value)}. Expected "miter", "round", or "bevel".`
    );
}

export type PathStrokeSettings = {
    strokeWidth: number;
    strokeHeight: number;
    strokePos: number;
    lineCapStart: GlyphsCapCode;
    lineCapEnd: GlyphsCapCode;
    lineJoin: GlyphsJoinCode;
};

export type PathStrokePatch = {
    strokeWidth?: number | null;
    strokeHeight?: number | null;
    strokePos?: number | null;
    lineCapStart?: GlyphsCapCode | null;
    lineCapEnd?: GlyphsCapCode | null;
    lineJoin?: GlyphsJoinCode | null;
};

export type StrokeNode = {
    x: number;
    y: number;
    nodetype: string;
    smooth?: boolean;
};

export type ExpandedStrokeContour = {
    nodes: StrokeNode[];
    closed: true;
};

const KAPPA = 0.5522847498307936;
const MITER_LIMIT = 10.0;

function readNum(v: unknown): number | null {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
        const n = Number(v.trim());
        if (Number.isFinite(n)) return n;
    }
    return null;
}

function clampCap(v: number | null): GlyphsCapCode {
    const r = v === null ? 0 : Math.round(v);
    if (r === 1 || r === 2 || r === 3) return r;
    return 0;
}

function clampJoin(v: number | null): GlyphsJoinCode {
    const r = v === null ? 0 : Math.round(v);
    if (r === 1 || r === 2) return r;
    return 0;
}

export function readPathStrokeSettings(
    fs: Record<string, unknown> | null | undefined
): PathStrokeSettings | null {
    const attr = glyphsAttrFromFormatSpecific(fs);
    if (!attr) return null;
    const width = readNum(attr.strokeWidth);
    if (width === null || width <= 0) return null;
    const rawH = readNum(attr.strokeHeight);
    const height = rawH !== null && rawH > 0 ? rawH : width;
    const rawPos = readNum(attr.strokePos);
    const pos = rawPos !== null ? Math.max(0, Math.min(1, rawPos)) : 0.5;
    return {
        strokeWidth: width,
        strokeHeight: height,
        strokePos: pos,
        lineCapStart: clampCap(readNum(attr.lineCapStart)),
        lineCapEnd: clampCap(readNum(attr.lineCapEnd)),
        lineJoin: clampJoin(readNum(attr.lineJoin))
    };
}

export function pathHasStrokeFlag(
    fs: Record<string, unknown> | null | undefined
): boolean {
    return readPathStrokeSettings(fs) !== null;
}

// ── Geometry primitives (1:1 mirror of counterpunch-core/src/expand_strokes.rs) ─

type Pt = { x: number; y: number };
type Seg =
    | { kind: 'line'; p0: Pt; p1: Pt }
    | { kind: 'cubic'; p0: Pt; c1: Pt; c2: Pt; p1: Pt };

function add(a: Pt, b: Pt): Pt {
    return { x: a.x + b.x, y: a.y + b.y };
}
function sub(a: Pt, b: Pt): Pt {
    return { x: a.x - b.x, y: a.y - b.y };
}
function mul(a: Pt, s: number): Pt {
    return { x: a.x * s, y: a.y * s };
}
function hypot(a: Pt): number {
    return Math.hypot(a.x, a.y);
}
function cross(a: Pt, b: Pt): number {
    return a.x * b.y - a.y * b.x;
}
function midpoint(a: Pt, b: Pt): Pt {
    return { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
}
function leftNormal(v: Pt): Pt {
    const l = hypot(v);
    return l > 1e-9 ? { x: -v.y / l, y: v.x / l } : { x: 0, y: 1 };
}
function unitVec(v: Pt): Pt {
    const l = hypot(v);
    return l > 1e-9 ? { x: v.x / l, y: v.y / l } : { x: 1, y: 0 };
}
function intersectLines(a0: Pt, da: Pt, b0: Pt, db: Pt): Pt | null {
    const d = cross(da, db);
    if (Math.abs(d) < 1e-6) return null;
    const t = cross(sub(b0, a0), db) / d;
    return add(a0, mul(da, t));
}

function segStart(s: Seg): Pt {
    return s.p0;
}
function segEnd(s: Seg): Pt {
    return s.p1;
}
function segStartTan(s: Seg): Pt {
    if (s.kind === 'line') return unitVec(sub(s.p1, s.p0));
    const d1 = sub(s.c1, s.p0);
    if (d1.x * d1.x + d1.y * d1.y > 1e-9) return unitVec(d1);
    const d2 = sub(s.c2, s.p0);
    if (d2.x * d2.x + d2.y * d2.y > 1e-9) return unitVec(d2);
    return unitVec(sub(s.p1, s.p0));
}
function segEndTan(s: Seg): Pt {
    if (s.kind === 'line') return unitVec(sub(s.p1, s.p0));
    const d1 = sub(s.p1, s.c2);
    if (d1.x * d1.x + d1.y * d1.y > 1e-9) return unitVec(d1);
    const d2 = sub(s.p1, s.c1);
    if (d2.x * d2.x + d2.y * d2.y > 1e-9) return unitVec(d2);
    return unitVec(sub(s.p1, s.p0));
}
function segRev(s: Seg): Seg {
    if (s.kind === 'line') return { kind: 'line', p0: s.p1, p1: s.p0 };
    return { kind: 'cubic', p0: s.p1, c1: s.c2, c2: s.c1, p1: s.p0 };
}

function splitCubicHalf(p0: Pt, c1: Pt, c2: Pt, p1: Pt): [Seg, Seg] {
    const m01 = midpoint(p0, c1);
    const m12 = midpoint(c1, c2);
    const m23 = midpoint(c2, p1);
    const m012 = midpoint(m01, m12);
    const m123 = midpoint(m12, m23);
    const m = midpoint(m012, m123);
    return [
        { kind: 'cubic', p0, c1: m01, c2: m012, p1: m },
        { kind: 'cubic', p0: m, c1: m123, c2: m23, p1 }
    ];
}

function subCubic(
    p0: Pt,
    c1: Pt,
    c2: Pt,
    p1: Pt,
    t0: number,
    t1: number
): { p0: Pt; c1: Pt; c2: Pt; p1: Pt } {
    const evalC = (t: number): Pt => {
        const mt = 1 - t;
        return {
            x:
                mt * mt * mt * p0.x +
                3 * mt * mt * t * c1.x +
                3 * mt * t * t * c2.x +
                t * t * t * p1.x,
            y:
                mt * mt * mt * p0.y +
                3 * mt * mt * t * c1.y +
                3 * mt * t * t * c2.y +
                t * t * t * p1.y
        };
    };
    const evalD = (t: number): Pt => {
        const mt = 1 - t;
        return {
            x:
                3 * mt * mt * (c1.x - p0.x) +
                6 * mt * t * (c2.x - c1.x) +
                3 * t * t * (p1.x - c2.x),
            y:
                3 * mt * mt * (c1.y - p0.y) +
                6 * mt * t * (c2.y - c1.y) +
                3 * t * t * (p1.y - c2.y)
        };
    };
    const dt = (t1 - t0) / 3;
    const np0 = evalC(t0);
    const np1 = evalC(t1);
    return {
        p0: np0,
        c1: add(np0, mul(evalD(t0), dt)),
        c2: sub(np1, mul(evalD(t1), dt)),
        p1: np1
    };
}

function tillerHansonCubic(p0: Pt, c1: Pt, c2: Pt, p1: Pt, d: number): Seg {
    const e0 = sub(c1, p0);
    const e1 = sub(c2, c1);
    const e2 = sub(p1, c2);
    const n0 = leftNormal(
        e0.x * e0.x + e0.y * e0.y > 1e-9
            ? e0
            : sub(c2, p0).x ** 2 + sub(c2, p0).y ** 2 > 1e-9
              ? sub(c2, p0)
              : sub(p1, p0)
    );
    const n2 = leftNormal(
        e2.x * e2.x + e2.y * e2.y > 1e-9
            ? e2
            : sub(p1, c1).x ** 2 + sub(p1, c1).y ** 2 > 1e-9
              ? sub(p1, c1)
              : sub(p1, p0)
    );
    const n1 = leftNormal(e1.x * e1.x + e1.y * e1.y > 1e-9 ? e1 : sub(p1, p0));

    const q0 = add(p0, mul(n0, d));
    const q3 = add(p1, mul(n2, d));
    const a0 = q0;
    const a1 = add(c1, mul(n0, d));
    const b0 = add(c1, mul(n1, d));
    const b1 = add(c2, mul(n1, d));
    const d0 = add(c2, mul(n2, d));
    const d1 = q3;

    const maxDev = Math.abs(d) * 4 + 1e-3;
    const i1 = intersectLines(a0, sub(a1, a0), b0, sub(b1, b0));
    const q1 = i1 && hypot(sub(i1, a1)) < maxDev ? i1 : a1;
    const i2 = intersectLines(b0, sub(b1, b0), d0, sub(d1, d0));
    const q2 = i2 && hypot(sub(i2, d0)) < maxDev ? i2 : d0;
    return { kind: 'cubic', p0: q0, c1: q1, c2: q2, p1: q3 };
}

function offsetSeg(seg: Seg, d: number): Seg[] {
    if (seg.kind === 'line') {
        const n = leftNormal(sub(seg.p1, seg.p0));
        return [
            {
                kind: 'line',
                p0: add(seg.p0, mul(n, d)),
                p1: add(seg.p1, mul(n, d))
            }
        ];
    }
    const [h1, h2] = splitCubicHalf(seg.p0, seg.c1, seg.c2, seg.p1);
    return [
        tillerHansonCubic(
            h1.p0,
            (h1 as Extract<Seg, { kind: 'cubic' }>).c1,
            (h1 as Extract<Seg, { kind: 'cubic' }>).c2,
            h1.p1,
            d
        ),
        tillerHansonCubic(
            h2.p0,
            (h2 as Extract<Seg, { kind: 'cubic' }>).c1,
            (h2 as Extract<Seg, { kind: 'cubic' }>).c2,
            h2.p1,
            d
        )
    ];
}

function extractSegments(
    nodes: readonly { x: number; y: number; nodetype?: string }[],
    closed: boolean
): Seg[] {
    if (!nodes.length) return [];
    const segs: Seg[] = [];
    const n = nodes.length;
    let startIdx = 0;
    if (closed) {
        for (let i = n - 1; i >= 0; i--) {
            if (nodes[i].nodetype !== 'OffCurve') {
                startIdx = i;
                break;
            }
        }
    }
    let curr: Pt = { x: nodes[startIdx].x, y: nodes[startIdx].y };
    const offs: Pt[] = [];
    const count = closed ? n : n - 1;
    for (let step = 1; step <= count; step++) {
        const nd = nodes[(startIdx + step) % n];
        const pt: Pt = { x: nd.x, y: nd.y };
        if (nd.nodetype === 'OffCurve') {
            offs.push(pt);
            continue;
        }
        if (offs.length === 0) {
            if (hypot(sub(pt, curr)) > 1e-6) {
                segs.push({ kind: 'line', p0: curr, p1: pt });
            }
        } else if (offs.length === 2) {
            segs.push({
                kind: 'cubic',
                p0: curr,
                c1: offs[0],
                c2: offs[1],
                p1: pt
            });
        } else if (offs.length === 1) {
            const q = offs[0];
            segs.push({
                kind: 'cubic',
                p0: curr,
                c1: {
                    x: curr.x + (2 / 3) * (q.x - curr.x),
                    y: curr.y + (2 / 3) * (q.y - curr.y)
                },
                c2: {
                    x: pt.x + (2 / 3) * (q.x - pt.x),
                    y: pt.y + (2 / 3) * (q.y - pt.y)
                },
                p1: pt
            });
        }
        offs.length = 0;
        curr = pt;
    }
    return segs;
}

function pushSegNodes(out: StrokeNode[], seg: Seg): void {
    if (seg.kind === 'line') {
        out.push({ x: seg.p1.x, y: seg.p1.y, nodetype: 'Line' });
    } else {
        out.push({ x: seg.c1.x, y: seg.c1.y, nodetype: 'OffCurve' });
        out.push({ x: seg.c2.x, y: seg.c2.y, nodetype: 'OffCurve' });
        out.push({ x: seg.p1.x, y: seg.p1.y, nodetype: 'Curve' });
    }
}

function pushJoinNodes(
    out: StrokeNode[],
    prev: Seg,
    next: Seg,
    center: Pt,
    radius: number,
    join: GlyphsJoinCode
): void {
    const pEnd = segEnd(prev);
    const pStart = segStart(next);
    if (join === 2) {
        out.push({ x: pStart.x, y: pStart.y, nodetype: 'Line' });
        return;
    }
    if (join === 0) {
        const limit = Math.abs(radius) * MITER_LIMIT;
        const m = intersectLines(
            pEnd,
            segEndTan(prev),
            pStart,
            segStartTan(next)
        );
        const pt =
            m && hypot(sub(m, center)) <= limit ? m : midpoint(pEnd, pStart);
        out.push({ x: pt.x, y: pt.y, nodetype: 'Line' });
        out.push({ x: pStart.x, y: pStart.y, nodetype: 'Line' });
        return;
    }
    // Round join
    const v0 = sub(pEnd, center);
    const v1 = sub(pStart, center);
    if (hypot(v0) > 1e-6 && hypot(v1) > 1e-6) {
        let da = Math.atan2(v1.y, v1.x) - Math.atan2(v0.y, v0.x);
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        const k = (4 / 3) * Math.tan(da / 4);
        const c1 = add(pEnd, mul({ x: -v0.y, y: v0.x }, k));
        const c2 = sub(pStart, mul({ x: -v1.y, y: v1.x }, k));
        out.push({ x: c1.x, y: c1.y, nodetype: 'OffCurve' });
        out.push({ x: c2.x, y: c2.y, nodetype: 'OffCurve' });
        out.push({ x: pStart.x, y: pStart.y, nodetype: 'Curve' });
    } else {
        out.push({ x: pStart.x, y: pStart.y, nodetype: 'Line' });
    }
}

function pushCapNodes(
    out: StrokeNode[],
    from: Pt,
    to: Pt,
    outDir: Pt,
    halfW: number,
    cap: GlyphsCapCode
): void {
    if (cap === 0) {
        out.push({ x: to.x, y: to.y, nodetype: 'Line' });
        return;
    }
    if (cap === 3) {
        const ext = mul(outDir, halfW);
        const a = add(from, ext);
        const b = add(to, ext);
        out.push({ x: a.x, y: a.y, nodetype: 'Line' });
        out.push({ x: b.x, y: b.y, nodetype: 'Line' });
        out.push({ x: to.x, y: to.y, nodetype: 'Line' });
        return;
    }
    const mid = midpoint(from, to);
    const rVec = hypot(sub(from, mid));
    const apex = add(mid, mul(outDir, rVec));
    const c1 = add(from, mul(outDir, rVec * KAPPA));
    const c2 = add(apex, mul(sub(from, mid), KAPPA));
    const c3 = add(apex, mul(sub(to, mid), KAPPA));
    const c4 = add(to, mul(outDir, rVec * KAPPA));
    out.push({ x: c1.x, y: c1.y, nodetype: 'OffCurve' });
    out.push({ x: c2.x, y: c2.y, nodetype: 'OffCurve' });
    out.push({ x: apex.x, y: apex.y, nodetype: 'Curve', smooth: true });
    out.push({ x: c3.x, y: c3.y, nodetype: 'OffCurve' });
    out.push({ x: c4.x, y: c4.y, nodetype: 'OffCurve' });
    out.push({ x: to.x, y: to.y, nodetype: 'Curve' });
}

function ellipseNodes(
    cx: number,
    cy: number,
    rx: number,
    ry: number
): StrokeNode[] {
    const kx = rx * KAPPA;
    const ky = ry * KAPPA;
    return [
        { x: cx + rx, y: cy + ky, nodetype: 'OffCurve' },
        { x: cx + kx, y: cy + ry, nodetype: 'OffCurve' },
        { x: cx, y: cy + ry, nodetype: 'Curve', smooth: true },
        { x: cx - kx, y: cy + ry, nodetype: 'OffCurve' },
        { x: cx - rx, y: cy + ky, nodetype: 'OffCurve' },
        { x: cx - rx, y: cy, nodetype: 'Curve', smooth: true },
        { x: cx - rx, y: cy - ky, nodetype: 'OffCurve' },
        { x: cx - kx, y: cy - ry, nodetype: 'OffCurve' },
        { x: cx, y: cy - ry, nodetype: 'Curve', smooth: true },
        { x: cx + kx, y: cy - ry, nodetype: 'OffCurve' },
        { x: cx + rx, y: cy - ky, nodetype: 'OffCurve' },
        { x: cx + rx, y: cy, nodetype: 'Curve', smooth: true }
    ];
}

function signedAreaNodes(nodes: readonly StrokeNode[]): number {
    const on = nodes.filter((n) => n.nodetype !== 'OffCurve');
    if (on.length < 3) return 0;
    let a = 0;
    for (let i = 0; i < on.length; i++) {
        const p = on[i];
        const q = on[(i + 1) % on.length];
        a += p.x * q.y - q.x * p.y;
    }
    return a * 0.5;
}

function reverseClosedNodes(nodes: StrokeNode[]): StrokeNode[] {
    if (nodes.length <= 1) return nodes;
    const rev: StrokeNode[] = [];
    const n = nodes.length;
    for (let i = n - 1; i >= 0; i--) {
        const curr = nodes[i];
        const next = nodes[(i + 1) % n];
        if (curr.nodetype === 'OffCurve') {
            rev.push({ ...curr });
        } else {
            rev.push({
                ...curr,
                nodetype: next.nodetype === 'OffCurve' ? 'Curve' : 'Line'
            });
        }
    }
    return rev;
}

/**
 * Synchronously expand a Glyphs 3 stroked path into closed filled contours.
 * Matches `counterpunch-core/src/expand_strokes.rs` (variable-compatible mode).
 */
export function expandStrokedPathContours(
    nodes: readonly { x: number; y: number; nodetype?: string }[],
    closed: boolean,
    formatSpecific: Record<string, unknown> | null | undefined
): ExpandedStrokeContour[] | null {
    const settings = readPathStrokeSettings(formatSpecific);
    if (!settings) return null;
    if (!nodes.length) return [];

    // Single-node or zero-length dot -> ellipse
    const isPoint =
        nodes.length === 1 ||
        (nodes.length === 2 &&
            Math.hypot(nodes[0].x - nodes[1].x, nodes[0].y - nodes[1].y) <
                1e-4);
    if (isPoint) {
        return [
            {
                nodes: ellipseNodes(
                    nodes[0].x,
                    nodes[0].y,
                    settings.strokeWidth * 0.5,
                    settings.strokeHeight * 0.5
                ),
                closed: true
            }
        ];
    }

    const aniso = Math.abs(settings.strokeHeight - settings.strokeWidth) > 1e-4;
    const yScale = settings.strokeWidth / settings.strokeHeight;
    const scaledNodes = aniso
        ? nodes.map((n) => ({ ...n, y: n.y * yScale }))
        : nodes;

    let segs = extractSegments(scaledNodes, closed);
    if (!segs.length) return [];

    // Inscribed round cap trim (cap == 2)
    if (!closed) {
        const r = settings.strokeWidth * 0.5;
        const trimS = settings.lineCapStart === 2 ? Math.max(0, r - 2) : 0;
        const trimE = settings.lineCapEnd === 2 ? Math.max(0, r - 2) : 0;
        if (trimS > 0) {
            const first = segs[0];
            if (first.kind === 'line') {
                const v = sub(first.p1, first.p0);
                const l = hypot(v);
                if (l > trimS + 1e-3) {
                    segs[0] = {
                        kind: 'line',
                        p0: add(first.p0, mul(v, trimS / l)),
                        p1: first.p1
                    };
                }
            } else {
                const approx =
                    hypot(sub(first.c1, first.p0)) +
                    hypot(sub(first.c2, first.c1)) +
                    hypot(sub(first.p1, first.c2));
                if (approx > trimS + 1e-3) {
                    const t = Math.min(0.45, trimS / approx);
                    const subC = subCubic(
                        first.p0,
                        first.c1,
                        first.c2,
                        first.p1,
                        t,
                        1
                    );
                    segs[0] = { kind: 'cubic', ...subC };
                }
            }
        }
        if (trimE > 0) {
            const last = segs[segs.length - 1];
            if (last.kind === 'line') {
                const v = sub(last.p1, last.p0);
                const l = hypot(v);
                if (l > trimE + 1e-3) {
                    segs[segs.length - 1] = {
                        kind: 'line',
                        p0: last.p0,
                        p1: sub(last.p1, mul(v, trimE / l))
                    };
                }
            } else {
                const approx =
                    hypot(sub(last.c1, last.p0)) +
                    hypot(sub(last.c2, last.c1)) +
                    hypot(sub(last.p1, last.c2));
                if (approx > trimE + 1e-3) {
                    const t = Math.max(0.55, 1 - trimE / approx);
                    const subC = subCubic(
                        last.p0,
                        last.c1,
                        last.c2,
                        last.p1,
                        0,
                        t
                    );
                    segs[segs.length - 1] = { kind: 'cubic', ...subC };
                }
            }
        }
    }

    const leftD = settings.strokeWidth * settings.strokePos;
    const rightD = settings.strokeWidth * (1 - settings.strokePos);
    const leftGroups = segs.map((s) => offsetSeg(s, leftD));
    const rightGroups = segs.map((s) => offsetSeg(s, -rightD));

    let rawContours: StrokeNode[][];
    if (closed) {
        const n = segs.length;
        const leftOut: StrokeNode[] = [];
        for (let i = 0; i < n; i++) {
            for (const s of leftGroups[i]) pushSegNodes(leftOut, s);
            const nextI = (i + 1) % n;
            pushJoinNodes(
                leftOut,
                leftGroups[i][leftGroups[i].length - 1],
                leftGroups[nextI][0],
                segEnd(segs[i]),
                leftD,
                settings.lineJoin
            );
        }
        const rightOut: StrokeNode[] = [];
        const revGroups = rightGroups
            .slice()
            .reverse()
            .map((g) => g.slice().reverse().map(segRev));
        const revVerts = segs.slice().reverse().map(segStart);
        for (let i = 0; i < n; i++) {
            for (const s of revGroups[i]) pushSegNodes(rightOut, s);
            const nextI = (i + 1) % n;
            pushJoinNodes(
                rightOut,
                revGroups[i][revGroups[i].length - 1],
                revGroups[nextI][0],
                revVerts[i],
                rightD,
                settings.lineJoin
            );
        }
        const aL = signedAreaNodes(leftOut);
        const aR = signedAreaNodes(rightOut);
        const outer = Math.abs(aR) >= Math.abs(aL) ? rightOut : leftOut;
        const inner = Math.abs(aR) >= Math.abs(aL) ? leftOut : rightOut;
        rawContours = [
            signedAreaNodes(outer) < 0 ? reverseClosedNodes(outer) : outer,
            signedAreaNodes(inner) > 0 ? reverseClosedNodes(inner) : inner
        ];
    } else {
        const n = segs.length;
        const out: StrokeNode[] = [];
        const firstLeft = leftGroups[0][0];
        for (let i = 0; i < n; i++) {
            for (const s of leftGroups[i]) pushSegNodes(out, s);
            if (i + 1 < n) {
                pushJoinNodes(
                    out,
                    leftGroups[i][leftGroups[i].length - 1],
                    leftGroups[i + 1][0],
                    segEnd(segs[i]),
                    leftD,
                    settings.lineJoin
                );
            }
        }
        const lastLeft = leftGroups[n - 1][leftGroups[n - 1].length - 1];
        const lastRight = rightGroups[n - 1][rightGroups[n - 1].length - 1];
        pushCapNodes(
            out,
            segEnd(lastLeft),
            segEnd(lastRight),
            segEndTan(lastLeft),
            settings.strokeWidth * 0.5,
            settings.lineCapEnd
        );
        for (let i = n - 1; i >= 0; i--) {
            for (let j = rightGroups[i].length - 1; j >= 0; j--) {
                pushSegNodes(out, segRev(rightGroups[i][j]));
            }
            if (i > 0) {
                pushJoinNodes(
                    out,
                    segRev(rightGroups[i][0]),
                    segRev(rightGroups[i - 1][rightGroups[i - 1].length - 1]),
                    segStart(segs[i]),
                    rightD,
                    settings.lineJoin
                );
            }
        }
        const firstRight = rightGroups[0][0];
        pushCapNodes(
            out,
            segStart(firstRight),
            segStart(firstLeft),
            mul(segStartTan(firstLeft), -1),
            settings.strokeWidth * 0.5,
            settings.lineCapStart
        );
        rawContours = [
            signedAreaNodes(out) < 0 ? reverseClosedNodes(out) : out
        ];
    }

    if (aniso) {
        const invY = 1 / yScale;
        rawContours = rawContours.map((c) =>
            c.map((nd) => ({ ...nd, y: nd.y * invY }))
        );
    }

    return rawContours.map((c) => ({ nodes: c, closed: true as const }));
}
