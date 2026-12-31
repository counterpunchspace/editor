import type { Babelfont } from './babelfont';
import { generateStableId } from './change-bridge-ydoc';
import {
    GLYPHS_ATTR_KEY,
    glyphsAttrFromFormatSpecific
} from './punch-fill-contours';
import { GLYPHS_USER_DATA_KEY, PEN_POINTS_KEY } from './pen-engine';
import { getRustDocBackend } from './rust-doc-store';
import { lruGet, lruSet } from './type-guards';

const STROKE_CACHE_MAX_ENTRIES = 128;
const strokeExpansionCache = new Map<string, ExpandedStrokeContour[] | null>();
const penPointHandlesCache = new Map<string, PenPointHandleGeometry[]>();

export function clearPathStrokeCaches(): void {
    strokeExpansionCache.clear();
    penPointHandlesCache.clear();
}

if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
) {
    window.addEventListener('fontLoaded', clearPathStrokeCaches);
}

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

export { GLYPHS_USER_DATA_KEY, PEN_POINTS_KEY };

export type PenPointSpec = {
    t: number;
    width?: number;
    height?: number;
    angle?: number;
    strokePos?: number;
    progIn?: number;
    progOut?: number;
};

export type PenPointHandleGeometry = {
    nodeIndex: number;
    onCurveIndex: number;
    segIndex: number;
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
    progIn: number;
    progOut: number;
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
    if (!fs || typeof fs !== 'object') return null;
    const attr = glyphsAttrFromFormatSpecific(fs);
    if (!attr || attr.strokeWidth === undefined || attr.strokeWidth === null) {
        return null;
    }
    const wasm = getRustDocBackend() as {
        core_read_stroke_settings?: (fsJson: string) => string;
    };
    if (typeof wasm.core_read_stroke_settings === 'function') {
        try {
            const strokeAttr: Record<string, unknown> = {
                strokeWidth: attr.strokeWidth
            };
            if (attr.strokeHeight !== undefined)
                strokeAttr.strokeHeight = attr.strokeHeight;
            if (attr.strokePos !== undefined)
                strokeAttr.strokePos = attr.strokePos;
            if (attr.lineCapStart !== undefined)
                strokeAttr.lineCapStart = attr.lineCapStart;
            if (attr.lineCapEnd !== undefined)
                strokeAttr.lineCapEnd = attr.lineCapEnd;
            if (attr.lineJoin !== undefined)
                strokeAttr.lineJoin = attr.lineJoin;
            const raw = wasm.core_read_stroke_settings(
                JSON.stringify({ [GLYPHS_ATTR_KEY]: strokeAttr })
            );
            if (!raw || raw === 'null') return null;
            return JSON.parse(raw) as PathStrokeSettings;
        } catch {
            // Fall through if WASM backend is unavailable in isolated unit tests.
        }
    }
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

/**
 * A node’s pen points in stored order. That is not their order along the
 * segment: one that moves past another keeps its place in the list, since to
 * give it a new one would replace it and lose what somebody else changes in
 * it at the same time.
 */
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
        const t = rawT === null ? 0 : Math.max(0, Math.min(1, rawT));
        const rawW = readNum(rec.width);
        const rawH = readNum(rec.height);
        const rawA = readNum(rec.angle);
        const rawPos = readNum(rec.strokePos);
        const rawProgIn = readNum(rec.progIn);
        const rawProgOut = readNum(rec.progOut);
        const spec: PenPointSpec = { t };
        if (rawW !== null && rawW > 0) spec.width = rawW;
        if (rawH !== null && rawH > 0) spec.height = rawH;
        if (rawA !== null) spec.angle = rawA;
        if (rawPos !== null) spec.strokePos = Math.max(0, Math.min(1, rawPos));
        if (rawProgIn !== null)
            spec.progIn = Math.max(0, Math.min(4, rawProgIn));
        if (rawProgOut !== null)
            spec.progOut = Math.max(0, Math.min(4, rawProgOut));
        out.push(spec);
    }
    return out;
}

export function pathHasPenPoints(nodes: readonly StrokeNode[]): boolean {
    for (const n of nodes) {
        if (readNodePenPoints(n.format_specific).length > 0) return true;
    }
    return false;
}

function normalizeNodeType(raw: string): string {
    switch (raw) {
        case 'Move':
        case 'Line':
        case 'OffCurve':
        case 'Curve':
        case 'QCurve':
            return raw;
        default: {
            const lower = String(raw || '').toLowerCase();
            if (lower === 'move') return 'Move';
            if (lower === 'offcurve') return 'OffCurve';
            if (lower === 'curve') return 'Curve';
            if (lower === 'qcurve') return 'QCurve';
            return 'Line';
        }
    }
}

function buildBabelfontPathJson(
    nodes: readonly StrokeNode[],
    closed: boolean,
    formatSpecific: Record<string, unknown> | null | undefined
): string {
    const cleanNodes = nodes.map((n) => {
        const entry: Record<string, unknown> = {
            x: Number(n.x) || 0,
            y: Number(n.y) || 0,
            nodetype: normalizeNodeType(n.nodetype),
            smooth: Boolean(n.smooth)
        };
        if (n.format_specific && Object.keys(n.format_specific).length > 0) {
            entry.format_specific = n.format_specific;
        }
        return entry;
    });
    const payload: Record<string, unknown> = {
        nodes: cleanNodes,
        closed: Boolean(closed)
    };
    if (formatSpecific && Object.keys(formatSpecific).length > 0) {
        payload.format_specific = formatSpecific;
    }
    return JSON.stringify(payload);
}

type StrokeWasmBackend = {
    expand_path_stroke_json?: (
        pathJson: string,
        removeOverlaps: boolean
    ) => string;
    evaluate_pen_point_handles_json?: (pathJson: string) => string;
};

function getStrokeWasm(): StrokeWasmBackend | null {
    try {
        return getRustDocBackend() as unknown as StrokeWasmBackend;
    } catch {
        return null;
    }
}

type RawRustPenPointHandle = {
    nodeIndex: number;
    onCurveIndex: number;
    segIndex: number;
    penPointIndex: number;
    t: number;
    center: [number, number];
    left: [number, number];
    right: [number, number];
    tangent: [number, number];
    width: number;
    height: number;
    angle: number;
    position: number;
    progIn: number;
    progOut: number;
};

/**
 * Evaluate on-canvas handle geometry (center, left edge, right edge, tangent, nib)
 * for all explicit Glyphs 4 pen points on a stroked path via Rust/WASM.
 */
export function evaluatePathPenPointHandles(
    nodes: readonly StrokeNode[],
    closed: boolean,
    formatSpecific: Record<string, unknown> | null | undefined
): PenPointHandleGeometry[] {
    if (!nodes.length) return [];
    if (readPathStrokeSettings(formatSpecific) === null) return [];
    if (!pathHasPenPoints(nodes)) return [];
    const wasm = getStrokeWasm();
    if (!wasm?.evaluate_pen_point_handles_json) return [];
    try {
        const json = buildBabelfontPathJson(nodes, closed, formatSpecific);
        const cached = lruGet(penPointHandlesCache, json);
        if (cached !== undefined) return cached;
        const raw = JSON.parse(
            wasm.evaluate_pen_point_handles_json(json)
        ) as RawRustPenPointHandle[];
        if (!Array.isArray(raw)) return [];
        const result = raw.map((h) => ({
            nodeIndex: h.nodeIndex,
            onCurveIndex: h.onCurveIndex,
            segIndex: h.segIndex,
            penPointIndex: h.penPointIndex,
            t: h.t,
            center: { x: h.center[0], y: h.center[1] },
            left: { x: h.left[0], y: h.left[1] },
            right: { x: h.right[0], y: h.right[1] },
            tangent: { x: h.tangent[0], y: h.tangent[1] },
            width: h.width,
            height: h.height,
            angle: h.angle,
            position: h.position,
            progIn: h.progIn,
            progOut: h.progOut
        }));
        lruSet(penPointHandlesCache, json, result, STROKE_CACHE_MAX_ENTRIES);
        return result;
    } catch {
        return [];
    }
}

/** Convert an expanded stroke contour into a stored Babelfont path shape (PM-113). */
export function expandedContourToPathData(
    contour: ExpandedStrokeContour
): Babelfont.Path {
    return {
        id: generateStableId(),
        closed: true,
        nodes: contour.nodes.map((nd) => ({
            id: generateStableId(),
            x: Math.round(nd.x * 100) / 100,
            y: Math.round(nd.y * 100) / 100,
            nodetype: nd.nodetype as Babelfont.NodeType,
            ...(nd.smooth ? { smooth: true } : {})
        }))
    };
}

/**
 * Expand a Glyphs 3/4 stroked path into closed filled contours via Rust/WASM
 * (`counterpunch-core/src/expand_strokes.rs` — single source of truth).
 * Returns `null` if the path does not have `strokeWidth > 0`.
 */
export function expandStrokedPathContours(
    nodes: readonly StrokeNode[],
    closed: boolean,
    formatSpecific: Record<string, unknown> | null | undefined,
    removeOverlaps = false
): ExpandedStrokeContour[] | null {
    if (!nodes.length) return null;
    if (readPathStrokeSettings(formatSpecific) === null) return null;
    const wasm = getStrokeWasm();
    if (!wasm?.expand_path_stroke_json) return null;
    try {
        const json = buildBabelfontPathJson(nodes, closed, formatSpecific);
        const cacheKey = `${json}\0${removeOverlaps ? '1' : '0'}`;
        if (strokeExpansionCache.has(cacheKey)) {
            return lruGet(strokeExpansionCache, cacheKey) ?? null;
        }
        const parsed = JSON.parse(
            wasm.expand_path_stroke_json(json, removeOverlaps)
        ) as Array<{ nodes?: StrokeNode[]; closed?: boolean }> | null;
        const result = Array.isArray(parsed)
            ? parsed.map((c) => ({
                  nodes: Array.isArray(c.nodes) ? c.nodes : [],
                  closed: true as const
              }))
            : null;
        lruSet(
            strokeExpansionCache,
            cacheKey,
            result,
            STROKE_CACHE_MAX_ENTRIES
        );
        return result;
    } catch {
        return null;
    }
}
