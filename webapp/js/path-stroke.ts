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

export const GLYPHS_USER_DATA_KEY = 'com.schriftgestalt.Glyphs.userData';
export const PEN_POINTS_KEY = 'penPoints';

export type PenPointSpec = {
    t: number;
    width?: number;
    height?: number;
    angle?: number;
    strokePos?: number;
};

export type PenPointHandleGeometry = {
    nodeIndex: number;
    onCurveIndex: number;
    penPointIndex: number | null;
    t: number;
    center: { x: number; y: number };
    left: { x: number; y: number };
    right: { x: number; y: number };
    tangent: { x: number; y: number };
    width: number;
    height: number;
    angle: number;
    position: number;
};

export type StrokeNode = {
    x: number;
    y: number;
    nodetype: string;
    smooth?: boolean;
    format_specific?: Record<string, unknown> | null;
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

export function readNodePenPoints(
    fs: Record<string, unknown> | null | undefined
): PenPointSpec[] {
    const ud = fs?.[GLYPHS_USER_DATA_KEY];
    if (!ud || typeof ud !== 'object' || Array.isArray(ud)) return [];
    const arr = (ud as Record<string, unknown>)[PEN_POINTS_KEY];
    if (!Array.isArray(arr) || arr.length === 0) return [];
    const out: PenPointSpec[] = [];
    for (const item of arr) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const rawT = readNum(rec.t);
        const t = rawT === null ? 0 : Math.max(0, Math.min(0.999999, rawT));
        const rawW = readNum(rec.width);
        const rawH = readNum(rec.height);
        const rawA = readNum(rec.angle);
        const rawPos = readNum(rec.strokePos);
        const spec: PenPointSpec = { t };
        if (rawW !== null && rawW > 0) spec.width = rawW;
        if (rawH !== null && rawH > 0) spec.height = rawH;
        if (rawA !== null) spec.angle = rawA;
        if (rawPos !== null) spec.strokePos = Math.max(0, Math.min(1, rawPos));
        out.push(spec);
    }
    out.sort((a, b) => a.t - b.t);
    return out;
}

export function pathHasPenPoints(nodes: readonly StrokeNode[]): boolean {
    for (const n of nodes) {
        if (readNodePenPoints(n.format_specific).length > 0) return true;
    }
    return false;
}

type NibState = {
    width: number;
    height: number;
    angleDeg: number;
    pos: number;
};

function resolveNibState(
    spec: PenPointSpec,
    settings: PathStrokeSettings,
    hasExplicitHeight: boolean
): NibState {
    const width = spec.width ?? settings.strokeWidth;
    const height =
        spec.height ?? (hasExplicitHeight ? settings.strokeHeight : width);
    const angleDeg = spec.angle ?? 0;
    const pos = spec.strokePos ?? settings.strokePos;
    return { width, height, angleDeg, pos };
}

function lerpPt(a: Pt, b: Pt, t: number): Pt {
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

type ArcTable = {
    segLengths: number[];
    cumLengths: number[];
    totalLength: number;
    /** Per-segment cumulative chord-length samples (9 samples for t = 0..1 in steps of 1/8). */
    subSamples: number[][];
};

function buildArcTable(segs: readonly Seg[]): ArcTable {
    const segLengths: number[] = [];
    const cumLengths: number[] = [0];
    const subSamples: number[][] = [];
    let total = 0;
    const SAMPLES = 8;
    for (const seg of segs) {
        if (seg.kind === 'line') {
            const len = hypot(sub(seg.p1, seg.p0));
            segLengths.push(len);
            subSamples.push([0, len]);
            total += len;
        } else {
            const samples: number[] = [0];
            let acc = 0;
            let prev = seg.p0;
            for (let k = 1; k <= SAMPLES; k++) {
                const pt = evalCubicPt(
                    seg.p0,
                    seg.c1,
                    seg.c2,
                    seg.p1,
                    k / SAMPLES
                );
                acc += hypot(sub(pt, prev));
                samples.push(acc);
                prev = pt;
            }
            segLengths.push(acc);
            subSamples.push(samples);
            total += acc;
        }
        cumLengths.push(total);
    }
    return { segLengths, cumLengths, totalLength: total, subSamples };
}

function arcLengthAt(table: ArcTable, segIdx: number, t: number): number {
    if (segIdx <= 0 && t <= 0) return 0;
    if (segIdx >= table.segLengths.length) return table.totalLength;
    const base = table.cumLengths[segIdx];
    const tc = Math.max(0, Math.min(1, t));
    const samples = table.subSamples[segIdx];
    if (samples.length === 2) {
        return base + samples[1] * tc;
    }
    const scaled = tc * (samples.length - 1);
    const idx = Math.min(samples.length - 2, Math.floor(scaled));
    const frac = scaled - idx;
    return base + samples[idx] + (samples[idx + 1] - samples[idx]) * frac;
}

type PchipChannel = {
    xs: number[];
    ys: number[];
    ms: number[];
    period: number; // >0 for closed paths, 0 for open
};

function buildPchipChannel(
    xs: number[],
    ys: number[],
    closedPeriod: number
): PchipChannel {
    const n = xs.length;
    if (n <= 1) {
        return { xs, ys, ms: [0], period: closedPeriod };
    }
    if (closedPeriod > 0) {
        const hs: number[] = [];
        const ds: number[] = [];
        for (let i = 0; i < n; i++) {
            const next = (i + 1) % n;
            const h =
                next === 0 ? xs[0] + closedPeriod - xs[i] : xs[next] - xs[i];
            const safeH = Math.max(1e-9, h);
            hs.push(safeH);
            ds.push((ys[next] - ys[i]) / safeH);
        }
        const ms: number[] = new Array(n).fill(0);
        for (let i = 0; i < n; i++) {
            const prev = (i - 1 + n) % n;
            const d0 = ds[prev];
            const d1 = ds[i];
            if (d0 * d1 <= 0) {
                ms[i] = 0;
            } else {
                const h0 = hs[prev];
                const h1 = hs[i];
                const w1 = 2 * h1 + h0;
                const w2 = h1 + 2 * h0;
                ms[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
            }
        }
        return { xs, ys, ms, period: closedPeriod };
    }

    const hs: number[] = [];
    const ds: number[] = [];
    for (let i = 0; i < n - 1; i++) {
        const h = Math.max(1e-9, xs[i + 1] - xs[i]);
        hs.push(h);
        ds.push((ys[i + 1] - ys[i]) / h);
    }
    if (n === 2) {
        return { xs, ys, ms: [ds[0], ds[0]], period: 0 };
    }
    const ms: number[] = new Array(n).fill(0);
    for (let i = 1; i < n - 1; i++) {
        const d0 = ds[i - 1];
        const d1 = ds[i];
        if (d0 * d1 <= 0) {
            ms[i] = 0;
        } else {
            const h0 = hs[i - 1];
            const h1 = hs[i];
            const w1 = 2 * h1 + h0;
            const w2 = h1 + 2 * h0;
            ms[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
        }
    }
    // Standard Fritsch-Carlson / SciPy PCHIP endpoint slopes (monotone, no overshoot)
    const endSlope = (
        h0: number,
        h1: number,
        d0: number,
        d1: number
    ): number => {
        if (Math.abs(d0) < 1e-12) return 0;
        let m = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
        if (m * d0 <= 0) return 0;
        if (d0 * d1 <= 0 && Math.abs(m) > 3 * Math.abs(d0)) {
            m = 3 * d0;
        } else if (Math.abs(m) > 3 * Math.abs(d0)) {
            m = 3 * d0;
        }
        return m;
    };
    ms[0] = endSlope(hs[0], hs[1], ds[0], ds[1]);
    ms[n - 1] = endSlope(hs[n - 2], hs[n - 3], ds[n - 2], ds[n - 3]);
    return { xs, ys, ms, period: 0 };
}

function evalPchip(ch: PchipChannel, x: number): number {
    const n = ch.xs.length;
    if (n === 0) return 0;
    if (n === 1) return ch.ys[0];
    let xq = x;
    if (ch.period > 0) {
        xq = x % ch.period;
        if (xq < 0) xq += ch.period;
    } else {
        if (xq <= ch.xs[0]) return ch.ys[0];
        if (xq >= ch.xs[n - 1]) return ch.ys[n - 1];
    }
    let prev = n - 1;
    let next = 0;
    let found = false;
    for (let i = 0; i < n; i++) {
        if (ch.xs[i] >= xq - 1e-9) {
            next = i;
            prev = i === 0 ? n - 1 : i - 1;
            found = true;
            break;
        }
    }
    if (!found) {
        prev = n - 1;
        next = 0;
    }
    const x0 = ch.xs[prev];
    let x1 = ch.xs[next];
    let xe = xq;
    if (ch.period > 0 && x1 < x0) {
        x1 += ch.period;
        if (xe < x0) xe += ch.period;
    }
    const h = x1 - x0;
    if (Math.abs(h) < 1e-9) return ch.ys[next];
    const r = Math.max(0, Math.min(1, (xe - x0) / h));
    const r2 = r * r;
    const r3 = r2 * r;
    const h00 = 2 * r3 - 3 * r2 + 1;
    const h10 = r3 - 2 * r2 + r;
    const h01 = -2 * r3 + 3 * r2;
    const h11 = r3 - r2;
    return (
        h00 * ch.ys[prev] +
        h10 * h * ch.ms[prev] +
        h01 * ch.ys[next] +
        h11 * h * ch.ms[next]
    );
}

type NibSpline = {
    width: PchipChannel;
    height: PchipChannel;
    angleDeg: PchipChannel;
    pos: PchipChannel;
};

function buildNibSpline(
    stops: Array<{ s: number; nib: NibState }>,
    totalLength: number,
    closed: boolean
): NibSpline {
    // Deduplicate stops with nearly identical arc length (keep last)
    const dedup: Array<{ s: number; nib: NibState }> = [];
    for (const st of stops) {
        if (
            dedup.length > 0 &&
            Math.abs(st.s - dedup[dedup.length - 1].s) < 1e-6
        ) {
            dedup[dedup.length - 1] = st;
        } else {
            dedup.push(st);
        }
    }
    const xs = dedup.map((d) => d.s);
    const ws = dedup.map((d) => d.nib.width);
    const hs = dedup.map((d) => d.nib.height);
    const ps = dedup.map((d) => d.nib.pos);
    // Unwrap angles so consecutive stops rotate along shortest arc
    const as: number[] = [];
    for (let i = 0; i < dedup.length; i++) {
        let a = dedup[i].nib.angleDeg;
        if (i > 0) {
            let delta = (a - as[i - 1]) % 360;
            if (delta > 180) delta -= 360;
            else if (delta < -180) delta += 360;
            a = as[i - 1] + delta;
        }
        as.push(a);
    }
    const period = closed ? Math.max(1e-6, totalLength) : 0;
    return {
        width: buildPchipChannel(xs, ws, period),
        height: buildPchipChannel(xs, hs, period),
        angleDeg: buildPchipChannel(xs, as, period),
        pos: buildPchipChannel(xs, ps, period)
    };
}

function evalNibSpline(spline: NibSpline, s: number): NibState {
    return {
        width: Math.max(0.1, evalPchip(spline.width, s)),
        height: Math.max(0.1, evalPchip(spline.height, s)),
        angleDeg: evalPchip(spline.angleDeg, s),
        pos: Math.max(0, Math.min(1, evalPchip(spline.pos, s)))
    };
}

function nibOffsetVectors(tHat: Pt, nib: NibState): { left: Pt; right: Pt } {
    const n = leftNormal(tHat);
    let dir = n;
    let effW = nib.width;
    if (Math.abs(nib.angleDeg) > 1e-6) {
        const rad = (nib.angleDeg * Math.PI) / 180;
        const sa = Math.sin(rad);
        const ca = Math.cos(rad);
        dir = { x: n.x * ca - n.y * sa, y: n.x * sa + n.y * ca };
    } else if (Math.abs(nib.height - nib.width) > 1e-4) {
        const rx = nib.width * 0.5;
        const ry = nib.height * 0.5;
        effW = 2 * Math.hypot(rx * n.x, ry * n.y);
    }
    return {
        left: mul(dir, effW * nib.pos),
        right: mul(dir, -effW * (1 - nib.pos))
    };
}

function splitSegAtParams(
    seg: Seg,
    ts: number[]
): Array<{ seg: Seg; ta: number; tb: number }> {
    if (!ts.length) return [{ seg, ta: 0, tb: 1 }];
    const out: Array<{ seg: Seg; ta: number; tb: number }> = [];
    let prev = 0;
    for (const t of ts) {
        if (t <= prev + 1e-6 || t >= 1 - 1e-6) continue;
        if (seg.kind === 'line') {
            out.push({
                seg: {
                    kind: 'line',
                    p0: lerpPt(seg.p0, seg.p1, prev),
                    p1: lerpPt(seg.p0, seg.p1, t)
                },
                ta: prev,
                tb: t
            });
        } else {
            out.push({
                seg: {
                    kind: 'cubic',
                    ...subCubic(seg.p0, seg.c1, seg.c2, seg.p1, prev, t)
                },
                ta: prev,
                tb: t
            });
        }
        prev = t;
    }
    if (seg.kind === 'line') {
        out.push({
            seg: { kind: 'line', p0: lerpPt(seg.p0, seg.p1, prev), p1: seg.p1 },
            ta: prev,
            tb: 1
        });
    } else {
        out.push({
            seg: {
                kind: 'cubic',
                ...subCubic(seg.p0, seg.c1, seg.c2, seg.p1, prev, 1)
            },
            ta: prev,
            tb: 1
        });
    }
    return out;
}

function evalCubicPt(p0: Pt, c1: Pt, c2: Pt, p1: Pt, t: number): Pt {
    const u = 1 - t;
    const uu = u * u;
    const tt = t * t;
    return {
        x:
            uu * u * p0.x +
            3 * uu * t * c1.x +
            3 * u * tt * c2.x +
            tt * t * p1.x,
        y: uu * u * p0.y + 3 * uu * t * c1.y + 3 * u * tt * c2.y + tt * t * p1.y
    };
}

function evalCubicTan(p0: Pt, c1: Pt, c2: Pt, p1: Pt, t: number): Pt {
    const u = 1 - t;
    const dx =
        3 * u * u * (c1.x - p0.x) +
        6 * u * t * (c2.x - c1.x) +
        3 * t * t * (p1.x - c2.x);
    const dy =
        3 * u * u * (c1.y - p0.y) +
        6 * u * t * (c2.y - c1.y) +
        3 * t * t * (p1.y - c2.y);
    const len = Math.hypot(dx, dy);
    if (len > 1e-7) return { x: dx / len, y: dy / len };
    // Degenerate endpoint handle: fall back to secant
    const eps = 1e-3;
    const t0 = Math.max(0, t - eps);
    const t1 = Math.min(1, t + eps);
    const raw = sub(
        evalCubicPt(p0, c1, c2, p1, t1),
        evalCubicPt(p0, c1, c2, p1, t0)
    );
    return hypot(raw) > 1e-9 ? unitVec(raw) : { x: 1, y: 0 };
}

function offsetSubsegVariable(
    seg: Seg,
    segIdx: number,
    ta: number,
    tb: number,
    arcTable: ArcTable,
    spline: NibSpline,
    sideLeft: boolean
): Seg[] {
    const pick = (tHat: Pt, origT: number): Pt => {
        const s = arcLengthAt(arcTable, segIdx, origT);
        const nib = evalNibSpline(spline, s);
        const { left, right } = nibOffsetVectors(tHat, nib);
        return sideLeft ? left : right;
    };
    if (seg.kind === 'line') {
        const tHat = unitVec(sub(seg.p1, seg.p0));
        if (hypot(tHat) < 1e-9) return [];
        const evalQ = (u: number): Pt => {
            const origT = ta + (tb - ta) * u;
            return add(lerpPt(seg.p0, seg.p1, u), pick(tHat, origT));
        };
        const h = 1e-3;
        const q0 = evalQ(0);
        const q3 = evalQ(1);
        const d0 = mul(
            add(add(mul(q0, -3), mul(evalQ(h), 4)), mul(evalQ(2 * h), -1)),
            1 / (2 * h)
        );
        const d1 = mul(
            add(add(mul(q3, 3), mul(evalQ(1 - h), -4)), evalQ(1 - 2 * h)),
            1 / (2 * h)
        );
        return [
            {
                kind: 'cubic',
                p0: q0,
                c1: add(q0, mul(d0, 1 / 3)),
                c2: sub(q3, mul(d1, 1 / 3)),
                p1: q3
            }
        ];
    }

    // Subdivide cubic into 4 fixed Hermite sub-cubics for C1 continuity across
    // smooth nodes and identical topology across variable-font stations.
    const evalQ = (u: number): Pt => {
        const origT = ta + (tb - ta) * u;
        const pt = evalCubicPt(seg.p0, seg.c1, seg.c2, seg.p1, u);
        const tan = evalCubicTan(seg.p0, seg.c1, seg.c2, seg.p1, u);
        return add(pt, pick(tan, origT));
    };
    const N = 4;
    const dt = 1 / N;
    const h = 1e-3;
    const out: Seg[] = [];
    for (let k = 0; k < N; k++) {
        const u0 = k * dt;
        const u1 = (k + 1) * dt;
        const q0 = evalQ(u0);
        const q3 = evalQ(u1);
        // 2nd-order one-sided finite differences for exact C1 endpoint tangents
        const d0 = mul(
            add(
                add(mul(q0, -3), mul(evalQ(u0 + h), 4)),
                mul(evalQ(u0 + 2 * h), -1)
            ),
            1 / (2 * h)
        );
        const d1 = mul(
            add(add(mul(q3, 3), mul(evalQ(u1 - h), -4)), evalQ(u1 - 2 * h)),
            1 / (2 * h)
        );
        out.push({
            kind: 'cubic',
            p0: q0,
            c1: add(q0, mul(d0, dt / 3)),
            c2: sub(q3, mul(d1, dt / 3)),
            p1: q3
        });
    }
    return out;
}

function strokeWithPenPoints(
    nodes: readonly StrokeNode[],
    closed: boolean,
    settings: PathStrokeSettings,
    hasExplicitHeight: boolean
): ExpandedStrokeContour[] {
    const segs = extractSegments(nodes, closed);
    if (!segs.length) return [];
    const numSegs = segs.length;
    const arcTable = buildArcTable(segs);

    const onCurveNodes = nodes.filter((n) => n.nodetype !== 'OffCurve');
    const stops: Array<{ s: number; nib: NibState }> = [];
    const interiorTs: number[][] = Array.from({ length: numSegs }, () => []);

    for (let ocIdx = 0; ocIdx < onCurveNodes.length; ocIdx++) {
        const pps = readNodePenPoints(onCurveNodes[ocIdx].format_specific);
        for (const pp of pps) {
            const nib = resolveNibState(pp, settings, hasExplicitHeight);
            if (ocIdx < numSegs) {
                stops.push({ s: arcLengthAt(arcTable, ocIdx, pp.t), nib });
                if (pp.t > 1e-6 && pp.t < 1 - 1e-6) {
                    interiorTs[ocIdx].push(pp.t);
                }
            } else if (!closed && ocIdx === numSegs) {
                stops.push({ s: arcTable.totalLength, nib });
            }
        }
    }
    if (!stops.length) return [];
    stops.sort((a, b) => a.s - b.s);
    const spline = buildNibSpline(stops, arcTable.totalLength, closed);

    const leftGroups: Seg[][] = [];
    const rightGroups: Seg[][] = [];
    for (let segIdx = 0; segIdx < numSegs; segIdx++) {
        const subs = splitSegAtParams(segs[segIdx], interiorTs[segIdx]);
        const lg: Seg[] = [];
        const rg: Seg[] = [];
        for (const { seg: subSeg, ta, tb } of subs) {
            lg.push(
                ...offsetSubsegVariable(
                    subSeg,
                    segIdx,
                    ta,
                    tb,
                    arcTable,
                    spline,
                    true
                )
            );
            rg.push(
                ...offsetSubsegVariable(
                    subSeg,
                    segIdx,
                    ta,
                    tb,
                    arcTable,
                    spline,
                    false
                )
            );
        }
        if (lg.length && rg.length) {
            leftGroups.push(lg);
            rightGroups.push(rg);
        }
    }
    if (!leftGroups.length) return [];

    const n = leftGroups.length;
    let rawContours: StrokeNode[][];
    if (closed) {
        const leftOut: StrokeNode[] = [];
        for (let i = 0; i < n; i++) {
            for (const s of leftGroups[i]) pushSegNodes(leftOut, s);
            const nextI = (i + 1) % n;
            const nib = evalNibSpline(spline, arcTable.cumLengths[nextI]);
            pushJoinNodes(
                leftOut,
                leftGroups[i][leftGroups[i].length - 1],
                leftGroups[nextI][0],
                segEnd(segs[i]),
                nib.width * nib.pos,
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
            const origVertexIdx = (n - i) % n;
            const nib = evalNibSpline(
                spline,
                arcTable.cumLengths[origVertexIdx]
            );
            pushJoinNodes(
                rightOut,
                revGroups[i][revGroups[i].length - 1],
                revGroups[nextI][0],
                revVerts[i],
                nib.width * (1 - nib.pos),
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
        const out: StrokeNode[] = [];
        for (let i = 0; i < n; i++) {
            for (const s of leftGroups[i]) pushSegNodes(out, s);
            if (i + 1 < n) {
                const nib = evalNibSpline(spline, arcTable.cumLengths[i + 1]);
                pushJoinNodes(
                    out,
                    leftGroups[i][leftGroups[i].length - 1],
                    leftGroups[i + 1][0],
                    segEnd(segs[i]),
                    nib.width * nib.pos,
                    settings.lineJoin
                );
            }
        }
        const endNib = evalNibSpline(spline, arcTable.totalLength);
        const lastLeft = leftGroups[n - 1][leftGroups[n - 1].length - 1];
        const lastRight = rightGroups[n - 1][rightGroups[n - 1].length - 1];
        pushCapNodes(
            out,
            segEnd(lastLeft),
            segEnd(lastRight),
            segEndTan(lastLeft),
            endNib.width * 0.5,
            settings.lineCapEnd
        );
        for (let i = n - 1; i >= 0; i--) {
            for (let j = rightGroups[i].length - 1; j >= 0; j--) {
                pushSegNodes(out, segRev(rightGroups[i][j]));
            }
            if (i > 0) {
                const nib = evalNibSpline(spline, arcTable.cumLengths[i]);
                pushJoinNodes(
                    out,
                    segRev(rightGroups[i][0]),
                    segRev(rightGroups[i - 1][rightGroups[i - 1].length - 1]),
                    segStart(segs[i]),
                    nib.width * (1 - nib.pos),
                    settings.lineJoin
                );
            }
        }
        const startNib = evalNibSpline(spline, 0);
        const firstLeft = leftGroups[0][0];
        const firstRight = rightGroups[0][0];
        pushCapNodes(
            out,
            segStart(firstRight),
            segStart(firstLeft),
            mul(segStartTan(firstLeft), -1),
            startNib.width * 0.5,
            settings.lineCapStart
        );
        rawContours = [
            signedAreaNodes(out) < 0 ? reverseClosedNodes(out) : out
        ];
    }

    return rawContours.map((c) => ({ nodes: c, closed: true as const }));
}

/**
 * Evaluate on-canvas handle geometry (center, left edge, right edge, tangent, nib)
 * for all existing pen points on a stroked path, plus optional selected on-curve nodes
 * that do not yet have a `t == 0` pen point.
 */
export function evaluatePathPenPointHandles(
    nodes: readonly StrokeNode[],
    closed: boolean,
    formatSpecific: Record<string, unknown> | null | undefined,
    extraOnCurveNodeIndexes?: ReadonlySet<number>
): PenPointHandleGeometry[] {
    const hasPenPts = pathHasPenPoints(nodes);
    const pathSettings = readPathStrokeSettings(formatSpecific);
    // Mutual exclusion: pen-point handles only render on paths using penPoints
    // (never on paths using uniform path.stroke).
    if (!hasPenPts || pathSettings !== null) return [];
    let fallbackW = 40;
    for (const nd of nodes) {
        for (const pp of readNodePenPoints(nd.format_specific)) {
            if (pp.width && pp.width > 0) {
                fallbackW = pp.width;
                break;
            }
        }
        if (fallbackW !== 40) break;
    }
    const settings: PathStrokeSettings = {
        strokeWidth: fallbackW,
        strokeHeight: fallbackW,
        strokePos: 0.5,
        lineCapStart: 0,
        lineCapEnd: 0,
        lineJoin: 0
    };
    const segs = extractSegments(nodes, closed);
    if (!segs.length) return [];
    const hasExplicitHeight = false;
    const numSegs = segs.length;
    const arcTable = buildArcTable(segs);

    const onCurveMap: Array<{ nodeIndex: number; ocIndex: number }> = [];
    for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].nodetype !== 'OffCurve') {
            onCurveMap.push({ nodeIndex: i, ocIndex: onCurveMap.length });
        }
    }

    const stops: Array<{ s: number; nib: NibState }> = [];
    for (const { nodeIndex, ocIndex } of onCurveMap) {
        const pps = readNodePenPoints(nodes[nodeIndex].format_specific);
        for (const pp of pps) {
            const nib = resolveNibState(pp, settings, hasExplicitHeight);
            if (ocIndex < numSegs)
                stops.push({ s: arcLengthAt(arcTable, ocIndex, pp.t), nib });
            else if (!closed && ocIndex === numSegs)
                stops.push({ s: arcTable.totalLength, nib });
        }
    }
    stops.sort((a, b) => a.s - b.s);
    const spline =
        stops.length > 0
            ? buildNibSpline(stops, arcTable.totalLength, closed)
            : null;

    const evalPointAndTan = (
        ocIndex: number,
        t: number
    ): { pt: Pt; tan: Pt } => {
        if (ocIndex < numSegs) {
            const s = segs[ocIndex];
            if (s.kind === 'line') {
                return {
                    pt: lerpPt(s.p0, s.p1, t),
                    tan: unitVec(sub(s.p1, s.p0))
                };
            }
            const pt = evalCubicPt(s.p0, s.c1, s.c2, s.p1, t);
            const t0 = Math.max(0, t - 1e-4);
            const t1 = Math.min(1, t + 1e-4);
            const raw = sub(
                evalCubicPt(s.p0, s.c1, s.c2, s.p1, t1),
                evalCubicPt(s.p0, s.c1, s.c2, s.p1, t0)
            );
            return {
                pt,
                tan: hypot(raw) > 1e-9 ? unitVec(raw) : segStartTan(s)
            };
        }
        const last = segs[numSegs - 1];
        return { pt: segEnd(last), tan: segEndTan(last) };
    };

    const result: PenPointHandleGeometry[] = [];
    for (const { nodeIndex, ocIndex } of onCurveMap) {
        const pps = readNodePenPoints(nodes[nodeIndex].format_specific);
        let hasT0 = false;
        for (let ppIdx = 0; ppIdx < pps.length; ppIdx++) {
            const pp = pps[ppIdx];
            if (pp.t < 1e-6) hasT0 = true;
            const nib = resolveNibState(pp, settings, hasExplicitHeight);
            const { pt, tan } = evalPointAndTan(ocIndex, pp.t);
            const { left, right } = nibOffsetVectors(tan, nib);
            result.push({
                nodeIndex,
                onCurveIndex: ocIndex,
                penPointIndex: ppIdx,
                t: pp.t,
                center: pt,
                left: add(pt, left),
                right: add(pt, right),
                tangent: tan,
                width: nib.width,
                height: nib.height,
                angle: nib.angleDeg,
                position: nib.pos
            });
        }
        if (!hasT0 && extraOnCurveNodeIndexes?.has(nodeIndex)) {
            const s =
                ocIndex < numSegs
                    ? arcTable.cumLengths[ocIndex]
                    : arcTable.totalLength;
            const nib = spline
                ? evalNibSpline(spline, s)
                : {
                      width: settings.strokeWidth,
                      height: settings.strokeHeight,
                      angleDeg: 0,
                      pos: settings.strokePos
                  };
            const { pt, tan } = evalPointAndTan(ocIndex, 0);
            const { left, right } = nibOffsetVectors(tan, nib);
            result.push({
                nodeIndex,
                onCurveIndex: ocIndex,
                penPointIndex: null,
                t: 0,
                center: pt,
                left: add(pt, left),
                right: add(pt, right),
                tangent: tan,
                width: nib.width,
                height: nib.height,
                angle: nib.angleDeg,
                position: nib.pos
            });
        }
    }
    return result;
}

/**
 * Synchronously expand a Glyphs 3/4 stroked path (including Glyphs 4 `penPoints`)
 * into closed filled contours.
 * Matches `counterpunch-core/src/expand_strokes.rs` (variable-compatible mode).
 */
export function expandStrokedPathContours(
    nodes: readonly {
        x: number;
        y: number;
        nodetype?: string;
        format_specific?: Record<string, unknown> | null;
    }[],
    closed: boolean,
    formatSpecific: Record<string, unknown> | null | undefined
): ExpandedStrokeContour[] | null {
    const strokeNodes = nodes as readonly StrokeNode[];
    const hasPenPts = pathHasPenPoints(strokeNodes);
    let settings = readPathStrokeSettings(formatSpecific);
    if (!settings) {
        if (!hasPenPts) return null;
        let fallbackW = 40;
        for (const nd of strokeNodes) {
            for (const pp of readNodePenPoints(nd.format_specific)) {
                if (pp.width && pp.width > 0) {
                    fallbackW = pp.width;
                    break;
                }
            }
            if (fallbackW !== 40) break;
        }
        settings = {
            strokeWidth: fallbackW,
            strokeHeight: fallbackW,
            strokePos: 0.5,
            lineCapStart: 0,
            lineCapEnd: 0,
            lineJoin: 0
        };
    }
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

    if (hasPenPts) {
        const attr = glyphsAttrFromFormatSpecific(formatSpecific);
        const hasExplicitHeight =
            attr !== null && readNum(attr.strokeHeight) !== null;
        return strokeWithPenPoints(
            strokeNodes,
            closed,
            settings,
            hasExplicitHeight
        );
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
