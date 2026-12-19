/**
 * Pen path engine (compile-filter architecture).
 *
 * The skeleton `Path` lives directly in `drawing.shapes` as a normal editable path.
 * Pen metadata (`defaultWidth`, `penPoints`) lives on that path's `format_specific`
 * (mirrored into plist-safe `com.schriftgestalt.Glyphs.attr` for `.glyphs` round-trip).
 *
 * Expanded contours are computed on demand via the cached Rust/WASM evaluator
 * (`counterpunch-core/src/pen.rs`) for canvas fill, bbox/sidebearings, and `fontc`
 * compilation.
 */

import { getRustDocBackend } from './rust-doc-store';

export const PEN_DATA_KEY = 'com.counterpunch.pen';
export const GLYPHS_ATTR_KEY = 'com.schriftgestalt.Glyphs.attr';
export const MAX_PEN_ANGLE_DEG = 60;
export const MIN_PEN_TENSION = 0.2;
export const MAX_PEN_TENSION = 2.5;

export function clampPenTension(v: number): number {
    if (!Number.isFinite(v)) return 1.0;
    return Math.max(MIN_PEN_TENSION, Math.min(MAX_PEN_TENSION, v));
}

export function snapPenTension(v: number): {
    value: number;
    snappedToDefault: boolean;
} {
    const clamped = clampPenTension(Math.round(v * 100) / 100);
    if (Math.abs(clamped - 1.0) <= 0.035) {
        return { value: 1.0, snappedToDefault: true };
    }
    return { value: clamped, snappedToDefault: false };
}

export const PEN_TENSION_BASE_SCREEN_PX = 28;

export function getPenTensionKnobPositions(
    h: PenEvaluatedHandle,
    closed: boolean,
    segmentCount: number,
    invScale: number
): {
    inKnob: { x: number; y: number } | null;
    outKnob: { x: number; y: number } | null;
} {
    const isStart = h.t <= 1e-4;
    const isEnd = h.t >= 1.0 - 1e-4;
    if (!isStart && !isEnd) {
        return { inKnob: null, outKnob: null };
    }
    const isOpenPathStart = !closed && h.segmentIndex === 0 && isStart;
    const isOpenPathEnd =
        !closed && h.segmentIndex + 1 >= segmentCount && isEnd;
    const hasIn = !isOpenPathStart;
    const hasOut = !isOpenPathEnd;
    const baseDist = PEN_TENSION_BASE_SCREEN_PX * invScale;
    const tIn = clampPenTension(h.tensionIn ?? 1.0);
    const tOut = clampPenTension(h.tensionOut ?? 1.0);

    return {
        inKnob: hasIn
            ? {
                  x: h.cx - h.tx * (baseDist * tIn),
                  y: h.cy - h.ty * (baseDist * tIn)
              }
            : null,
        outKnob: hasOut
            ? {
                  x: h.cx + h.tx * (baseDist * tOut),
                  y: h.cy + h.ty * (baseDist * tOut)
              }
            : null
    };
}

export interface PenTensionRail {
    minPt: { x: number; y: number };
    defaultPt: { x: number; y: number };
    maxPt: { x: number; y: number };
    curPt: { x: number; y: number };
    value: number;
}

export function getPenTensionRailGeometry(
    h: PenEvaluatedHandle,
    closed: boolean,
    segmentCount: number,
    invScale: number
): {
    inRail: PenTensionRail | null;
    outRail: PenTensionRail | null;
} {
    const isStart = h.t <= 1e-4;
    const isEnd = h.t >= 1.0 - 1e-4;
    if (!isStart && !isEnd) {
        return { inRail: null, outRail: null };
    }
    const isOpenPathStart = !closed && h.segmentIndex === 0 && isStart;
    const isOpenPathEnd =
        !closed && h.segmentIndex + 1 >= segmentCount && isEnd;
    const baseDist = PEN_TENSION_BASE_SCREEN_PX * invScale;
    const mk = (sign: 1 | -1, val: number): PenTensionRail => {
        const clamped = clampPenTension(val);
        const pt = (f: number) => ({
            x: h.cx + h.tx * sign * (baseDist * f),
            y: h.cy + h.ty * sign * (baseDist * f)
        });
        return {
            minPt: pt(MIN_PEN_TENSION),
            defaultPt: pt(1.0),
            maxPt: pt(MAX_PEN_TENSION),
            curPt: pt(clamped),
            value: clamped
        };
    };
    return {
        inRail: !isOpenPathStart ? mk(-1, h.tensionIn ?? 1.0) : null,
        outRail: !isOpenPathEnd ? mk(1, h.tensionOut ?? 1.0) : null
    };
}

/**
 * Estimate the local concave-side curvature radius `R = 1 / |kappa|` at a pen point.
 * Returns `{ side: 'left' | 'right', radius }` when the curve bends noticeably, or `null`
 * on straight/flat segments. Used as a soft inner-radius fold fence during outer-handle drag.
 */
export function estimateLocalInnerFoldLimit(
    nodes: readonly PenNode[],
    closed: boolean,
    segmentIndex: number,
    t: number
): { side: 'left' | 'right'; radius: number } | null {
    const segs = extractSkeletonSegments(nodes, closed);
    const seg = segs[segmentIndex];
    if (!seg || seg.type !== 'cubic' || seg.pts.length < 4) return null;
    const [p0, p1, p2, p3] = seg.pts;
    const tc = Math.max(0, Math.min(1, t));
    const mt = 1 - tc;
    const d0x = p1.x - p0.x;
    const d0y = p1.y - p0.y;
    const d1x = p2.x - p1.x;
    const d1y = p2.y - p1.y;
    const d2x = p3.x - p2.x;
    const d2y = p3.y - p2.y;
    const vx = 3 * (mt * mt * d0x + 2 * mt * tc * d1x + tc * tc * d2x);
    const vy = 3 * (mt * mt * d0y + 2 * mt * tc * d1y + tc * tc * d2y);
    const ax = 6 * (mt * (d1x - d0x) + tc * (d2x - d1x));
    const ay = 6 * (mt * (d1y - d0y) + tc * (d2y - d1y));
    const sp = Math.hypot(vx, vy);
    if (sp < 1e-4) return null;
    const kappa = (vx * ay - vy * ax) / (sp * sp * sp);
    if (Math.abs(kappa) < 1e-4) return null;
    return {
        side: kappa > 0 ? 'left' : 'right',
        radius: 1 / Math.abs(kappa)
    };
}

export interface PenNode {
    x: number;
    y: number;
    nodetype: string;
    smooth?: boolean;
    format_specific?: Record<string, unknown>;
}

export interface PenPointData {
    id: string;
    segmentIndex: number;
    t: number;
    leftWidth: number;
    rightWidth: number;
    /** Optional independent incoming widths at sharp corner miter nodes. */
    leftWidthIn?: number;
    rightWidthIn?: number;
    /** Optional flat cut across the outer miter spike on sharp corners (e.g. V, W, A, M, Z). */
    cornerCut?: boolean;
    cutDepth?: number;
    cutAngleDeg?: number;
    angleDeg: number;
    /** Incoming curve tension at this pen point (default 1.0, range 0.2..2.5). */
    tensionIn?: number;
    /** Outgoing curve tension at this pen point (default 1.0, range 0.2..2.5). */
    tensionOut?: number;
    /** Last evaluated canvas position, used to remap after structural skeleton edits. */
    lastPos?: [number, number];
}

export interface PathPenData {
    version: 1;
    defaultWidth: number;
    /** Segment count when `penPoints` were last authored (detects structural edits). */
    segmentCount?: number;
    penPoints: PenPointData[];
}

export interface PenEvaluatedHandle {
    id: string;
    segmentIndex: number;
    t: number;
    cx: number;
    cy: number;
    lx: number;
    ly: number;
    rx: number;
    ry: number;
    leftWidth: number;
    rightWidth: number;
    leftWidthIn?: number;
    rightWidthIn?: number;
    isCorner?: boolean;
    cornerCut?: boolean;
    outerIsLeft?: boolean;
    cutDepth?: number;
    cutAngleDeg?: number;
    cutQ1x?: number;
    cutQ1y?: number;
    cutQ2x?: number;
    cutQ2y?: number;
    bisX?: number;
    bisY?: number;
    angleDeg: number;
    tensionIn: number;
    tensionOut: number;
    nx: number;
    ny: number;
    nInX?: number;
    nInY?: number;
    tx: number;
    ty: number;
}

export interface PenEvaluatedContour {
    nodes: PenNode[];
    closed: boolean;
}

export interface PenEvalResult {
    contours: PenEvaluatedContour[];
    handles: PenEvaluatedHandle[];
    preview?: PenEvaluatedHandle;
}

type PenWasmBackend = {
    evaluate_pen_path_json?: (inputJson: string) => string;
};

const PEN_EVAL_CACHE_MAX = 64;
const penEvalCache = new Map<string, PenEvalResult>();

export function clearPenEvalCache(): void {
    penEvalCache.clear();
}

if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
) {
    window.addEventListener('fontLoaded', clearPenEvalCache);
}

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
    const val = cache.get(key);
    if (val !== undefined) {
        cache.delete(key);
        cache.set(key, val);
    }
    return val;
}

function lruSet<V>(cache: Map<string, V>, key: string, val: V): void {
    if (cache.has(key)) {
        cache.delete(key);
    } else if (cache.size >= PEN_EVAL_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, val);
}

function getPenWasm(): PenWasmBackend | null {
    try {
        return getRustDocBackend() as unknown as PenWasmBackend;
    } catch {
        return null;
    }
}

let idCounter = 0;
export function generatePenId(prefix: string = 'pp'): string {
    idCounter += 1;
    return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

export function isOffCurveNodeType(nodetype: string | undefined): boolean {
    return nodetype === 'OffCurve' || nodetype === 'o';
}

export function normalizeNodeTypeForRust(nodetype: string | undefined): string {
    switch (nodetype) {
        case 'o':
        case 'OffCurve':
            return 'OffCurve';
        case 'm':
        case 'Move':
            return 'Move';
        case 'ms':
        case 'MoveSmooth':
            return 'MoveSmooth';
        case 'l':
        case 'Line':
            return 'Line';
        case 'ls':
        case 'LineSmooth':
            return 'LineSmooth';
        case 'c':
        case 'Curve':
            return 'Curve';
        case 'cs':
        case 'CurveSmooth':
            return 'CurveSmooth';
        case 'q':
        case 'QCurve':
            return 'QCurve';
        case 'qs':
        case 'QCurveSmooth':
            return 'QCurveSmooth';
        default:
            return nodetype || 'Line';
    }
}

// ============================================================================
// Path-level format_specific persistence (Babelfont + Glyphs attr plist-safe)
// ============================================================================

export function toPlistSafePathPenData(
    penData: PathPenData
): Record<string, unknown> {
    return {
        version: 1,
        defaultWidth: penData.defaultWidth,
        ...(typeof penData.segmentCount === 'number'
            ? { segmentCount: penData.segmentCount }
            : {}),
        penPoints: penData.penPoints.map((pp) => ({
            id: pp.id,
            segmentIndex: pp.segmentIndex,
            t: pp.t,
            leftWidth: pp.leftWidth,
            rightWidth: pp.rightWidth,
            ...(typeof pp.leftWidthIn === 'number' &&
            Number.isFinite(pp.leftWidthIn)
                ? { leftWidthIn: Math.max(0, pp.leftWidthIn) }
                : {}),
            ...(typeof pp.rightWidthIn === 'number' &&
            Number.isFinite(pp.rightWidthIn)
                ? { rightWidthIn: Math.max(0, pp.rightWidthIn) }
                : {}),
            ...(pp.cornerCut
                ? {
                      cornerCut: true,
                      ...(typeof pp.cutDepth === 'number' &&
                      Number.isFinite(pp.cutDepth)
                          ? { cutDepth: pp.cutDepth }
                          : {}),
                      ...(typeof pp.cutAngleDeg === 'number' &&
                      Number.isFinite(pp.cutAngleDeg)
                          ? { cutAngleDeg: pp.cutAngleDeg }
                          : {})
                  }
                : {}),
            angleDeg: pp.angleDeg,
            ...(typeof pp.tensionIn === 'number' &&
            Math.abs(pp.tensionIn - 1.0) > 1e-4
                ? { tensionIn: clampPenTension(pp.tensionIn) }
                : {}),
            ...(typeof pp.tensionOut === 'number' &&
            Math.abs(pp.tensionOut - 1.0) > 1e-4
                ? { tensionOut: clampPenTension(pp.tensionOut) }
                : {}),
            ...(pp.lastPos ? { lastPos: [pp.lastPos[0], pp.lastPos[1]] } : {})
        }))
    };
}

export function readPathPenData(
    formatSpecific: Record<string, unknown> | null | undefined
): PathPenData | null {
    if (!formatSpecific || typeof formatSpecific !== 'object') return null;
    const glyphsAttr = formatSpecific[GLYPHS_ATTR_KEY];
    const raw =
        formatSpecific[PEN_DATA_KEY] ??
        (glyphsAttr &&
        typeof glyphsAttr === 'object' &&
        !Array.isArray(glyphsAttr)
            ? (glyphsAttr as Record<string, unknown>)[PEN_DATA_KEY]
            : null);
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Partial<PathPenData>;
    if (!Array.isArray(rec.penPoints)) return null;
    return {
        version: 1,
        defaultWidth:
            typeof rec.defaultWidth === 'number' && rec.defaultWidth > 0
                ? rec.defaultWidth
                : 85,
        ...(typeof rec.segmentCount === 'number'
            ? { segmentCount: rec.segmentCount }
            : {}),
        penPoints: rec.penPoints
            .map((pp) => {
                const rawT = Number(pp.t) || 0;
                const tc = Math.max(0, Math.min(1, rawT));
                if (tc > 1e-4 && tc < 1 - 1e-4) return null;
                return {
                    id: String(pp.id),
                    segmentIndex: Number(pp.segmentIndex) || 0,
                    t: tc <= 1e-4 ? 0 : 1,
                    leftWidth: Math.max(0, Number(pp.leftWidth) || 0),
                    rightWidth: Math.max(0, Number(pp.rightWidth) || 0),
                    ...(typeof pp.leftWidthIn === 'number' &&
                    Number.isFinite(pp.leftWidthIn)
                        ? { leftWidthIn: Math.max(0, pp.leftWidthIn) }
                        : {}),
                    ...(typeof pp.rightWidthIn === 'number' &&
                    Number.isFinite(pp.rightWidthIn)
                        ? { rightWidthIn: Math.max(0, pp.rightWidthIn) }
                        : {}),
                    ...(pp.cornerCut
                        ? {
                              cornerCut: true,
                              ...(typeof pp.cutDepth === 'number' &&
                              Number.isFinite(pp.cutDepth)
                                  ? { cutDepth: pp.cutDepth }
                                  : {}),
                              ...(typeof pp.cutAngleDeg === 'number' &&
                              Number.isFinite(pp.cutAngleDeg)
                                  ? { cutAngleDeg: pp.cutAngleDeg }
                                  : {})
                          }
                        : {}),
                    angleDeg: Number(pp.angleDeg) || 0,
                    ...(typeof pp.tensionIn === 'number' &&
                    Number.isFinite(pp.tensionIn)
                        ? { tensionIn: clampPenTension(pp.tensionIn) }
                        : {}),
                    ...(typeof pp.tensionOut === 'number' &&
                    Number.isFinite(pp.tensionOut)
                        ? { tensionOut: clampPenTension(pp.tensionOut) }
                        : {}),
                    ...(Array.isArray(pp.lastPos) && pp.lastPos.length === 2
                        ? {
                              lastPos: [
                                  Number(pp.lastPos[0]) || 0,
                                  Number(pp.lastPos[1]) || 0
                              ] as [number, number]
                          }
                        : {})
                };
            })
            .filter((pp): pp is PenPointData => pp !== null)
    };
}

export function pathHasPenFlag(
    formatSpecific: Record<string, unknown> | null | undefined
): boolean {
    return readPathPenData(formatSpecific) !== null;
}

export function writePathPenDataToFormatSpecific(
    formatSpecific: Record<string, unknown> | null | undefined,
    penData: PathPenData | null
): Record<string, unknown> {
    const nextFs: Record<string, unknown> = { ...(formatSpecific || {}) };
    const prevAttr =
        nextFs[GLYPHS_ATTR_KEY] &&
        typeof nextFs[GLYPHS_ATTR_KEY] === 'object' &&
        !Array.isArray(nextFs[GLYPHS_ATTR_KEY])
            ? { ...(nextFs[GLYPHS_ATTR_KEY] as Record<string, unknown>) }
            : {};

    if (penData) {
        const safe = toPlistSafePathPenData(penData);
        nextFs[PEN_DATA_KEY] = safe;
        prevAttr[PEN_DATA_KEY] = safe;
        nextFs[GLYPHS_ATTR_KEY] = prevAttr;
    } else {
        delete nextFs[PEN_DATA_KEY];
        delete prevAttr[PEN_DATA_KEY];
        if (Object.keys(prevAttr).length > 0) {
            nextFs[GLYPHS_ATTR_KEY] = prevAttr;
        } else {
            delete nextFs[GLYPHS_ATTR_KEY];
        }
    }
    return nextFs;
}

// ============================================================================
// wght-based default thickness inference
// ============================================================================

export function inferDefaultPenWidth(
    fontModel:
        | {
              upm?: number;
              axes?: Array<{ id?: string; tag?: string; default?: number }>;
              stations?: Array<{
                  id?: string;
                  location?: Record<string, number>;
              }>;
          }
        | null
        | undefined,
    drawingModel?: {
        master?:
            | { DefaultForMaster?: string; AssociatedWithMaster?: string }
            | string;
        location?: Record<string, number>;
    } | null
): number {
    const upm =
        typeof fontModel?.upm === 'number' && fontModel.upm > 0
            ? fontModel.upm
            : 1000;
    const scale = upm / 1000;

    let wghtValue: number | null = null;
    const wghtAxis = fontModel?.axes?.find(
        (a) => (a.tag || '').toLowerCase() === 'wght'
    );
    const wghtKeys = new Set<string>(['wght']);
    if (wghtAxis?.id) wghtKeys.add(wghtAxis.id);

    const readWghtFromLoc = (
        loc: Record<string, number> | undefined
    ): number | null => {
        if (!loc) return null;
        for (const k of wghtKeys) {
            const v = loc[k];
            if (typeof v === 'number' && Number.isFinite(v)) return v;
        }
        return null;
    };

    wghtValue = readWghtFromLoc(drawingModel?.location);
    if (wghtValue === null && drawingModel?.master && fontModel?.stations) {
        const masterId =
            typeof drawingModel.master === 'string'
                ? drawingModel.master
                : drawingModel.master.DefaultForMaster ||
                  drawingModel.master.AssociatedWithMaster;
        if (masterId) {
            const st = fontModel.stations.find((s) => s.id === masterId);
            wghtValue = readWghtFromLoc(st?.location);
        }
    }
    if (wghtValue === null && typeof wghtAxis?.default === 'number') {
        wghtValue = wghtAxis.default;
    }

    if (wghtValue === null) {
        return Math.max(8, Math.round(85 * scale));
    }

    const stops: Array<[number, number]> = [
        [100, 25],
        [400, 85],
        [700, 155],
        [900, 210]
    ];
    let stem1000 = 85;
    if (wghtValue <= stops[0][0]) {
        stem1000 = Math.max(12, stops[0][1] * (wghtValue / stops[0][0]));
    } else if (wghtValue >= stops[stops.length - 1][0]) {
        const last = stops[stops.length - 1];
        const prev = stops[stops.length - 2];
        const slope = (last[1] - prev[1]) / (last[0] - prev[0]);
        stem1000 = Math.min(320, last[1] + (wghtValue - last[0]) * slope);
    } else {
        for (let i = 0; i < stops.length - 1; i++) {
            const [w0, s0] = stops[i];
            const [w1, s1] = stops[i + 1];
            if (wghtValue >= w0 && wghtValue <= w1) {
                const u = (wghtValue - w0) / (w1 - w0);
                stem1000 = s0 + (s1 - s0) * u;
                break;
            }
        }
    }

    return Math.max(8, Math.round(stem1000 * scale));
}

// ============================================================================
// Rust/WASM evaluation & expansion (cached via LRU)
// ============================================================================

export function evaluatePenPath(
    nodes: readonly PenNode[],
    closed: boolean,
    penPoints: readonly PenPointData[],
    defaultWidth: number,
    previewQuery?: { segmentIndex: number; t: number } | null
): PenEvalResult {
    if (!nodes || nodes.length < 2) {
        return { contours: [], handles: [] };
    }
    const wasm = getPenWasm();
    if (!wasm?.evaluate_pen_path_json) {
        return { contours: [], handles: [] };
    }

    const payload = {
        nodes: nodes.map((n) => ({
            x: n.x,
            y: n.y,
            nodetype: normalizeNodeTypeForRust(n.nodetype),
            smooth: Boolean(n.smooth)
        })),
        closed: Boolean(closed),
        defaultWidth,
        penPoints: penPoints.map((p) => ({
            id: p.id,
            segmentIndex: p.segmentIndex,
            t: p.t,
            leftWidth: p.leftWidth,
            rightWidth: p.rightWidth,
            ...(typeof p.leftWidthIn === 'number' &&
            Number.isFinite(p.leftWidthIn)
                ? { leftWidthIn: Math.max(0, p.leftWidthIn) }
                : {}),
            ...(typeof p.rightWidthIn === 'number' &&
            Number.isFinite(p.rightWidthIn)
                ? { rightWidthIn: Math.max(0, p.rightWidthIn) }
                : {}),
            ...(p.cornerCut
                ? {
                      cornerCut: true,
                      ...(typeof p.cutDepth === 'number' &&
                      Number.isFinite(p.cutDepth)
                          ? { cutDepth: p.cutDepth }
                          : {}),
                      ...(typeof p.cutAngleDeg === 'number' &&
                      Number.isFinite(p.cutAngleDeg)
                          ? { cutAngleDeg: p.cutAngleDeg }
                          : {})
                  }
                : {}),
            angleDeg: p.angleDeg,
            tensionIn:
                typeof p.tensionIn === 'number'
                    ? clampPenTension(p.tensionIn)
                    : 1.0,
            tensionOut:
                typeof p.tensionOut === 'number'
                    ? clampPenTension(p.tensionOut)
                    : 1.0
        })),
        ...(previewQuery
            ? {
                  previewQuery: {
                      segmentIndex: previewQuery.segmentIndex,
                      t: previewQuery.t
                  }
              }
            : {})
    };

    const json = JSON.stringify(payload);
    const cached = lruGet(penEvalCache, json);
    if (cached) return cached;

    try {
        const result = JSON.parse(
            wasm.evaluate_pen_path_json(json)
        ) as PenEvalResult;
        lruSet(penEvalCache, json, result);
        return result;
    } catch (err) {
        console.warn('[PenEngine] Failed to evaluate pen path:', err);
        return { contours: [], handles: [] };
    }
}

/**
 * Expand a pen path into closed filled contours (mirror of `expandStrokedPathContours`).
 * Returns `null` if the path does not have pen data enabled.
 */
export function expandPenPathContours(
    nodes: readonly PenNode[],
    closed: boolean,
    formatSpecific: Record<string, unknown> | null | undefined
): PenEvaluatedContour[] | null {
    const penData = readPathPenData(formatSpecific);
    if (!penData) return null;
    const activePoints = resolveEffectivePenPoints(nodes, closed, penData);
    return evaluatePenPath(nodes, closed, activePoints, penData.defaultWidth)
        .contours;
}

/**
 * Resolve pen points for a skeleton, automatically remapping via `lastPos` if a
 * structural outline edit (insert/delete/cut) changed the segment count.
 */
export function resolveEffectivePenPoints(
    nodes: readonly PenNode[],
    closed: boolean,
    penData: PathPenData
): PenPointData[] {
    const segCount = extractSkeletonSegments(nodes, closed).length;
    if (
        typeof penData.segmentCount === 'number' &&
        penData.segmentCount !== segCount &&
        segCount > 0
    ) {
        return remapPenPointsToSkeleton(penData.penPoints, nodes, closed);
    }
    return penData.penPoints;
}

// ============================================================================
// Skeleton geometry & Shift+Cmd triplet drag math
// ============================================================================

export interface SkeletonSegment {
    segmentIndex: number;
    startNodeIndex: number;
    endNodeIndex: number;
    type: 'line' | 'quad' | 'cubic';
    pts: Array<{ x: number; y: number }>;
}

export function extractSkeletonSegments(
    nodes: readonly PenNode[],
    closed: boolean
): SkeletonSegment[] {
    const n = nodes.length;
    if (n < 2) return [];
    const onIndices: number[] = [];
    for (let i = 0; i < n; i++) {
        if (!isOffCurveNodeType(nodes[i].nodetype)) onIndices.push(i);
    }
    if (onIndices.length < 2) return [];

    const segCount = closed ? onIndices.length : onIndices.length - 1;
    const out: SkeletonSegment[] = [];
    for (let k = 0; k < segCount; k++) {
        const sIdx = onIndices[k];
        const eIdx = onIndices[(k + 1) % onIndices.length];
        const offs: Array<{ x: number; y: number }> = [];
        let cur = (sIdx + 1) % n;
        while (cur !== eIdx) {
            if (isOffCurveNodeType(nodes[cur].nodetype)) {
                offs.push({ x: nodes[cur].x, y: nodes[cur].y });
            }
            cur = (cur + 1) % n;
        }
        const p0 = { x: nodes[sIdx].x, y: nodes[sIdx].y };
        const pEnd = { x: nodes[eIdx].x, y: nodes[eIdx].y };
        if (offs.length === 0) {
            out.push({
                segmentIndex: k,
                startNodeIndex: sIdx,
                endNodeIndex: eIdx,
                type: 'line',
                pts: [p0, pEnd]
            });
        } else if (offs.length === 1) {
            out.push({
                segmentIndex: k,
                startNodeIndex: sIdx,
                endNodeIndex: eIdx,
                type: 'quad',
                pts: [p0, offs[0], pEnd]
            });
        } else {
            out.push({
                segmentIndex: k,
                startNodeIndex: sIdx,
                endNodeIndex: eIdx,
                type: 'cubic',
                pts: [p0, offs[0], offs[offs.length - 1], pEnd]
            });
        }
    }
    return out;
}

export function evalSkeletonSegment(
    seg: SkeletonSegment,
    t: number
): { x: number; y: number } {
    const tc = Math.max(0, Math.min(1, t));
    const u = 1 - tc;
    if (seg.type === 'line') {
        return {
            x: seg.pts[0].x * u + seg.pts[1].x * tc,
            y: seg.pts[0].y * u + seg.pts[1].y * tc
        };
    }
    if (seg.type === 'quad') {
        const [p0, p1, p2] = seg.pts;
        return {
            x: u * u * p0.x + 2 * u * tc * p1.x + tc * tc * p2.x,
            y: u * u * p0.y + 2 * u * tc * p1.y + tc * tc * p2.y
        };
    }
    const [p0, p1, p2, p3] = seg.pts;
    return {
        x:
            u * u * u * p0.x +
            3 * u * u * tc * p1.x +
            3 * u * tc * tc * p2.x +
            tc * tc * tc * p3.x,
        y:
            u * u * u * p0.y +
            3 * u * u * tc * p1.y +
            3 * u * tc * tc * p2.y +
            tc * tc * tc * p3.y
    };
}

export interface NearestSkeletonHit {
    segmentIndex: number;
    t: 0 | 1;
    x: number;
    y: number;
    dist: number;
    snappedNodeIndex: number;
}

/**
 * Find the nearest skeleton on-curve node within `maxRadius` (defaults to `Infinity`).
 * Pen points live strictly on skeleton nodes — never mid-segment.
 */
export function findNearestSkeletonNode(
    nodes: readonly PenNode[],
    closed: boolean,
    x: number,
    y: number,
    maxRadius: number = Infinity
): NearestSkeletonHit | null {
    const segs = extractSkeletonSegments(nodes, closed);
    if (segs.length === 0) return null;

    let bestDist = maxRadius;
    let bestHit: NearestSkeletonHit | null = null;
    for (const seg of segs) {
        const pStart = seg.pts[0];
        const dStart = Math.hypot(x - pStart.x, y - pStart.y);
        if (dStart < bestDist) {
            bestDist = dStart;
            bestHit = {
                segmentIndex: seg.segmentIndex,
                t: 0,
                x: pStart.x,
                y: pStart.y,
                dist: dStart,
                snappedNodeIndex: seg.startNodeIndex
            };
        }
        if (!closed && seg.segmentIndex === segs.length - 1) {
            const pEnd = seg.pts[seg.pts.length - 1];
            const dEnd = Math.hypot(x - pEnd.x, y - pEnd.y);
            if (dEnd < bestDist) {
                bestDist = dEnd;
                bestHit = {
                    segmentIndex: seg.segmentIndex,
                    t: 1,
                    x: pEnd.x,
                    y: pEnd.y,
                    dist: dEnd,
                    snappedNodeIndex: seg.endNodeIndex
                };
            }
        }
    }
    return bestHit;
}

export function seedPenPointsForSkeleton(
    nodes: readonly PenNode[],
    closed: boolean,
    defaultWidth: number
): PenPointData[] {
    const segs = extractSkeletonSegments(nodes, closed);
    if (segs.length === 0) return [];
    const half = Math.max(1, defaultWidth * 0.5);
    const points: PenPointData[] = [];
    for (const seg of segs) {
        const p0 = seg.pts[0];
        points.push({
            id: generatePenId('pp'),
            segmentIndex: seg.segmentIndex,
            t: 0,
            leftWidth: half,
            rightWidth: half,
            angleDeg: 0,
            lastPos: [p0.x, p0.y]
        });
    }
    if (!closed) {
        const lastSeg = segs[segs.length - 1];
        const pEnd = lastSeg.pts[lastSeg.pts.length - 1];
        points.push({
            id: generatePenId('pp'),
            segmentIndex: lastSeg.segmentIndex,
            t: 1,
            leftWidth: half,
            rightWidth: half,
            angleDeg: 0,
            lastPos: [pEnd.x, pEnd.y]
        });
    }
    return points;
}

export function getSkeletonNodeIndexForPenPoint(
    nodes: readonly PenNode[],
    closed: boolean,
    segmentIndex: number,
    t: number
): number | null {
    const segs = extractSkeletonSegments(nodes, closed);
    const seg = segs[segmentIndex];
    if (!seg) return null;
    if (t <= 1e-3) return seg.startNodeIndex;
    if (t >= 1 - 1e-3) return seg.endNodeIndex;
    return null;
}

export function remapPenPointsToSkeleton(
    penPoints: readonly PenPointData[],
    nodes: readonly PenNode[],
    closed: boolean
): PenPointData[] {
    const segs = extractSkeletonSegments(nodes, closed);
    if (segs.length === 0) return [];
    const seenNodes = new Set<number>();
    const out: PenPointData[] = [];
    for (const p of penPoints) {
        if (p.lastPos) {
            const hit = findNearestSkeletonNode(
                nodes,
                closed,
                p.lastPos[0],
                p.lastPos[1]
            );
            if (hit && !seenNodes.has(hit.snappedNodeIndex)) {
                seenNodes.add(hit.snappedNodeIndex);
                out.push({
                    ...p,
                    segmentIndex: hit.segmentIndex,
                    t: hit.t,
                    lastPos: [hit.x, hit.y]
                });
                continue;
            }
        }
        const clampedSeg = Math.max(
            0,
            Math.min(segs.length - 1, p.segmentIndex)
        );
        const clampedT: 0 | 1 =
            p.t >= 0.5 && !closed && clampedSeg === segs.length - 1 ? 1 : 0;
        const nodeIdx =
            clampedT === 0
                ? segs[clampedSeg].startNodeIndex
                : segs[clampedSeg].endNodeIndex;
        if (seenNodes.has(nodeIdx)) continue;
        seenNodes.add(nodeIdx);
        const pt = evalSkeletonSegment(segs[clampedSeg], clampedT);
        out.push({
            ...p,
            segmentIndex: clampedSeg,
            t: clampedT,
            lastPos: [pt.x, pt.y]
        });
    }
    return out;
}

export interface OuterHandleDragResult {
    centerDeltaX: number;
    centerDeltaY: number;
    leftWidth: number;
    rightWidth: number;
    angleDeg: number;
}

function rotateUnitNormal(
    nx: number,
    ny: number,
    angleDeg: number
): [number, number] {
    const rad = (angleDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return [nx * c - ny * s, nx * s + ny * c];
}

function clampedPenAngleDeg(
    nx: number,
    ny: number,
    ux: number,
    uy: number
): number {
    const angleDeg =
        (Math.atan2(nx * uy - ny * ux, nx * ux + ny * uy) * 180) / Math.PI;
    return Math.max(-MAX_PEN_ANGLE_DEG, Math.min(MAX_PEN_ANGLE_DEG, angleDeg));
}

function buildCenteredOuterDragResult(
    startHandle: PenEvaluatedHandle,
    side: 'left' | 'right',
    pinnedX: number,
    pinnedY: number,
    dirX: number,
    dirY: number,
    span: number,
    centerFrac: number,
    angleDeg: number
): OuterHandleDragResult {
    const newCenterX = pinnedX + dirX * (span * centerFrac);
    const newCenterY = pinnedY + dirY * (span * centerFrac);
    const newLeft =
        side === 'left' ? span * (1 - centerFrac) : span * centerFrac;
    const newRight =
        side === 'left' ? span * centerFrac : span * (1 - centerFrac);
    return {
        centerDeltaX: newCenterX - startHandle.cx,
        centerDeltaY: newCenterY - startHandle.cy,
        leftWidth: Math.max(0, newLeft),
        rightWidth: Math.max(0, newRight),
        angleDeg
    };
}

export function computeOuterHandleDrag(
    startHandle: PenEvaluatedHandle,
    side: 'left' | 'right',
    pointerX: number,
    pointerY: number,
    options: { lockAngle: boolean; movesSkeletonCenter: boolean }
): OuterHandleDragResult {
    const pinnedX = side === 'left' ? startHandle.rx : startHandle.lx;
    const pinnedY = side === 'left' ? startHandle.ry : startHandle.ly;

    const totalStart = Math.max(
        1e-4,
        startHandle.leftWidth + startHandle.rightWidth
    );
    const centerFrac =
        side === 'left'
            ? startHandle.rightWidth / totalStart
            : startHandle.leftWidth / totalStart;

    const [u0x, u0y] = rotateUnitNormal(
        startHandle.nx,
        startHandle.ny,
        startHandle.angleDeg
    );
    const sign = side === 'left' ? 1 : -1;

    if (options.lockAngle) {
        const dirX = u0x * sign;
        const dirY = u0y * sign;
        const span = Math.max(
            0,
            (pointerX - pinnedX) * dirX + (pointerY - pinnedY) * dirY
        );

        if (options.movesSkeletonCenter) {
            return buildCenteredOuterDragResult(
                startHandle,
                side,
                pinnedX,
                pinnedY,
                dirX,
                dirY,
                span,
                centerFrac,
                startHandle.angleDeg
            );
        }
        const draggedWidth = Math.max(
            0,
            (pointerX - startHandle.cx) * dirX +
                (pointerY - startHandle.cy) * dirY
        );
        return {
            centerDeltaX: 0,
            centerDeltaY: 0,
            leftWidth: side === 'left' ? draggedWidth : startHandle.leftWidth,
            rightWidth:
                side === 'right' ? draggedWidth : startHandle.rightWidth,
            angleDeg: startHandle.angleDeg
        };
    }

    const vx = pointerX - pinnedX;
    const vy = pointerY - pinnedY;
    const span = Math.hypot(vx, vy);
    if (span < 1e-4) {
        return {
            centerDeltaX: 0,
            centerDeltaY: 0,
            leftWidth: 0,
            rightWidth: 0,
            angleDeg: startHandle.angleDeg
        };
    }

    const angleDeg = clampedPenAngleDeg(
        startHandle.nx,
        startHandle.ny,
        (vx / span) * sign,
        (vy / span) * sign
    );
    const [clampedUx, clampedUy] = rotateUnitNormal(
        startHandle.nx,
        startHandle.ny,
        angleDeg
    );

    if (options.movesSkeletonCenter) {
        return buildCenteredOuterDragResult(
            startHandle,
            side,
            pinnedX,
            pinnedY,
            clampedUx * sign,
            clampedUy * sign,
            span,
            centerFrac,
            angleDeg
        );
    }

    const cxVecX = pointerX - startHandle.cx;
    const cxVecY = pointerY - startHandle.cy;
    const draggedDist = Math.max(0, Math.hypot(cxVecX, cxVecY));
    const uxFree = draggedDist > 1e-4 ? (cxVecX / draggedDist) * sign : u0x;
    const uyFree = draggedDist > 1e-4 ? (cxVecY / draggedDist) * sign : u0y;
    const angleFree = clampedPenAngleDeg(
        startHandle.nx,
        startHandle.ny,
        uxFree,
        uyFree
    );
    return {
        centerDeltaX: 0,
        centerDeltaY: 0,
        leftWidth: side === 'left' ? draggedDist : startHandle.leftWidth,
        rightWidth: side === 'right' ? draggedDist : startHandle.rightWidth,
        angleDeg: angleFree
    };
}

export function computeCenterTripletShift(
    startHandle: PenEvaluatedHandle,
    pointerX: number,
    pointerY: number
): {
    centerDeltaX: number;
    centerDeltaY: number;
    leftWidth: number;
    rightWidth: number;
    snappedCenter: boolean;
} {
    const [ux, uy] = rotateUnitNormal(
        startHandle.nx,
        startHandle.ny,
        startHandle.angleDeg
    );

    const proj =
        (pointerX - startHandle.cx) * ux + (pointerY - startHandle.cy) * uy;
    let shift = Math.max(
        -startHandle.rightWidth,
        Math.min(startHandle.leftWidth, proj)
    );
    const total = startHandle.leftWidth + startHandle.rightWidth;
    const centerShift = 0.5 * (startHandle.leftWidth - startHandle.rightWidth);
    let snappedCenter = false;
    if (
        total > 4 &&
        Math.abs(shift - centerShift) <= Math.max(2.5, total * 0.035)
    ) {
        shift = centerShift;
        snappedCenter = true;
    }

    return {
        centerDeltaX: ux * shift,
        centerDeltaY: uy * shift,
        leftWidth: Math.max(0, startHandle.leftWidth - shift),
        rightWidth: Math.max(0, startHandle.rightWidth + shift),
        snappedCenter
    };
}

export interface PenThicknessAdjustResult {
    leftWidth: number;
    rightWidth: number;
    angleDeg: number;
}

/**
 * Adjust a pen point's total width and angle around its center point in response
 * to a 2D canvas drag `(deltaX, deltaY)` in glyph units:
 * - Positive `deltaX` (dragging right) increases the X component of the pen vector;
 *   negative `deltaX` (dragging left) decreases it.
 * - Positive `deltaY` (dragging up) increases the Y component of the pen vector;
 *   negative `deltaY` (dragging down) decreases it.
 * - Preserves asymmetric left/right split ratios around the center point and clamps
 *   total per-axis width to >= 1 unit and angle to `[-MAX_PEN_ANGLE_DEG, MAX_PEN_ANGLE_DEG]`.
 */
export function computePenThicknessAdjust(
    startHandle: PenEvaluatedHandle,
    deltaX: number,
    deltaY: number,
    options?: { lockAngle?: boolean }
): PenThicknessAdjustResult {
    const [dx0, dy0] = rotateUnitNormal(
        startHandle.nx,
        startHandle.ny,
        startHandle.angleDeg
    );

    const total0 = Math.max(0, startHandle.leftWidth + startHandle.rightWidth);
    const fracL = total0 > 1e-4 ? startHandle.leftWidth / total0 : 0.5;
    const fracR = 1 - fracL;

    const wx = Math.max(1, total0 + deltaX);
    const wy = Math.max(1, total0 + deltaY);
    const vx = dx0 * wx;
    const vy = dy0 * wy;
    const newTotal = Math.hypot(vx, vy);

    const angleDeg = options?.lockAngle
        ? startHandle.angleDeg
        : clampedPenAngleDeg(
              startHandle.nx,
              startHandle.ny,
              newTotal > 1e-6 ? vx / newTotal : dx0,
              newTotal > 1e-6 ? vy / newTotal : dy0
          );

    return {
        leftWidth: newTotal * fracL,
        rightWidth: newTotal * fracR,
        angleDeg
    };
}

export interface PenNudgeSegmentSnapshot {
    anchor: { x: number; y: number; smooth?: boolean };
    nearIndex: number;
    nearStart: { x: number; y: number };
    farIndex: number | null;
    farStart: { x: number; y: number } | null;
}

/**
 * Box-proportional (interpolated) nudge for a single skeleton curve segment
 * adjacent to a moving on-curve node: scales both off-curve handles from the
 * original `(anchor, movingStart)` bounding box into `(anchor, movingStart + d)`
 * (the exact same box-scaling rule used by the outline engine). Smooth nodes
 * keep their original handle tangent directions ($G^1$).
 */
export function computeInterpolatedNudgeHandles(
    seg: PenNudgeSegmentSnapshot,
    movingStart: { x: number; y: number; smooth?: boolean },
    dx: number,
    dy: number
): {
    near: { x: number; y: number };
    far: { x: number; y: number } | null;
} {
    const oldDx = movingStart.x - seg.anchor.x;
    const oldDy = movingStart.y - seg.anchor.y;
    const newDx = oldDx + dx;
    const newDy = oldDy + dy;

    const axisScale = (oldSpan: number, newSpan: number): number | null => {
        if (Math.abs(oldSpan) < 1.0 || Math.abs(newSpan) < 1.0) return null;
        if (Math.sign(oldSpan) !== Math.sign(newSpan)) return null;
        return Math.max(0.1, Math.min(4.0, newSpan / oldSpan));
    };

    const sx = axisScale(oldDx, newDx);
    const sy = axisScale(oldDy, newDy);

    const scaleRel = (
        rx0: number,
        ry0: number,
        keepTangent: boolean
    ): { x: number; y: number } => {
        let rx = sx !== null ? rx0 * sx : rx0;
        let ry = sy !== null ? ry0 * sy : ry0;
        if (keepTangent) {
            const len0 = Math.hypot(rx0, ry0);
            if (len0 > 1e-4) {
                const ux = rx0 / len0;
                const uy = ry0 / len0;
                const proj = Math.max(0.1 * len0, rx * ux + ry * uy);
                rx = ux * proj;
                ry = uy * proj;
            }
        }
        return { x: rx, y: ry };
    };

    const nearRel = scaleRel(
        seg.nearStart.x - movingStart.x,
        seg.nearStart.y - movingStart.y,
        Boolean(movingStart.smooth)
    );
    const near = {
        x: movingStart.x + dx + nearRel.x,
        y: movingStart.y + dy + nearRel.y
    };

    let far: { x: number; y: number } | null = null;
    if (seg.farStart) {
        const farRel = scaleRel(
            seg.farStart.x - seg.anchor.x,
            seg.farStart.y - seg.anchor.y,
            Boolean(seg.anchor.smooth)
        );
        far = {
            x: seg.anchor.x + farRel.x,
            y: seg.anchor.y + farRel.y
        };
    }

    return { near, far };
}

export interface CornerHandleDragResult {
    leftWidth: number;
    rightWidth: number;
    leftWidthIn: number;
    rightWidthIn: number;
}

/**
 * Drag one diamond (`'left'` or `'right'`) on a Corner Miter pen point in 2D:
 * projects `(glyphX - cx, glyphY - cy)` onto the incoming and outgoing stroke
 * normals so both stroke widths adjust independently while the opposite diamond
 * and the skeleton corner node stay completely pinned.
 * Holding `Alt` (`lockRatio: true`) scales incoming and outgoing widths together.
 */
export function computeCornerHandleDrag(
    startHandle: PenEvaluatedHandle,
    part: 'left' | 'right',
    glyphX: number,
    glyphY: number,
    options?: { lockRatio?: boolean }
): CornerHandleDragResult {
    const sign = part === 'left' ? 1 : -1;
    const nInX = (startHandle.nInX ?? startHandle.nx) * sign;
    const nInY = (startHandle.nInY ?? startHandle.ny) * sign;
    const nOutX = startHandle.nx * sign;
    const nOutY = startHandle.ny * sign;

    const dx = glyphX - startHandle.cx;
    const dy = glyphY - startHandle.cy;

    let wIn = Math.max(0, dx * nInX + dy * nInY);
    let wOut = Math.max(0, dx * nOutX + dy * nOutY);

    if (options?.lockRatio) {
        const sx =
            (part === 'left' ? startHandle.lx : startHandle.rx) -
            startHandle.cx;
        const sy =
            (part === 'left' ? startHandle.ly : startHandle.ry) -
            startHandle.cy;
        const sLen = Math.hypot(sx, sy);
        if (sLen > 1e-4) {
            const scale = Math.max(0, (dx * sx + dy * sy) / (sLen * sLen));
            const baseIn =
                part === 'left'
                    ? (startHandle.leftWidthIn ?? startHandle.leftWidth)
                    : (startHandle.rightWidthIn ?? startHandle.rightWidth);
            const baseOut =
                part === 'left'
                    ? startHandle.leftWidth
                    : startHandle.rightWidth;
            wIn = baseIn * scale;
            wOut = baseOut * scale;
        }
    }

    const baseLIn = startHandle.leftWidthIn ?? startHandle.leftWidth;
    const baseRIn = startHandle.rightWidthIn ?? startHandle.rightWidth;

    if (part === 'left') {
        return {
            leftWidth: wOut,
            rightWidth: startHandle.rightWidth,
            leftWidthIn: wIn,
            rightWidthIn: baseRIn
        };
    }
    return {
        leftWidth: startHandle.leftWidth,
        rightWidth: wOut,
        leftWidthIn: baseLIn,
        rightWidthIn: wIn
    };
}

export interface CornerCutDragResult {
    cutDepth: number;
    cutAngleDeg: number;
}

/**
 * Drag the outer diamond on a Cut corner pen point:
 * - Default (`allowTilt = false`): keeps the absolute glyph-space cut angle locked
 *   and slides `cutDepth` cleanly along the cut line's normal (up/down for horizontal `0°`,
 *   left/right for vertical `90°`).
 * - With `Alt` (`allowTilt = true`): tilts the absolute glyph-space `cutAngleDeg` in `(-90°, 90°]`
 *   with magnetic 3° snap at `0°` (horizontal) and `90°` (vertical).
 */
export function computeCornerCutDrag(
    startHandle: PenEvaluatedHandle,
    glyphX: number,
    glyphY: number,
    options?: { allowTilt?: boolean }
): CornerCutDragResult {
    const cutNX = startHandle.bisX ?? startHandle.nx;
    const cutNY = startHandle.bisY ?? startHandle.ny;
    const perpX = -cutNY;
    const perpY = cutNX;

    const dx = glyphX - startHandle.cx;
    const dy = glyphY - startHandle.cy;
    const cutDepth = dx * cutNX + dy * cutNY;

    let cutAngleDeg = startHandle.cutAngleDeg ?? 0;
    if (options?.allowTilt) {
        const startOuterX = startHandle.outerIsLeft
            ? startHandle.lx
            : startHandle.rx;
        const startOuterY = startHandle.outerIsLeft
            ? startHandle.ly
            : startHandle.ry;
        const shiftPerp =
            (glyphX - startOuterX) * perpX + (glyphY - startOuterY) * perpY;
        const span = Math.max(
            24,
            Math.hypot(
                (startHandle.cutQ2x ?? startOuterX) -
                    (startHandle.cutQ1x ?? startOuterX),
                (startHandle.cutQ2y ?? startOuterY) -
                    (startHandle.cutQ1y ?? startOuterY)
            )
        );
        const deltaDeg = (Math.atan2(shiftPerp, span) * 180) / Math.PI;
        let raw = (startHandle.cutAngleDeg ?? 0) + deltaDeg;
        while (raw > 90) raw -= 180;
        while (raw <= -90) raw += 180;
        // Magnetic 3° snap to horizontal (0°) and vertical (90°)
        if (Math.abs(raw) < 3.0) {
            raw = 0;
        } else if (Math.abs(Math.abs(raw) - 90) < 3.0) {
            raw = 90;
        }
        cutAngleDeg = raw;
    }

    return { cutDepth, cutAngleDeg };
}
