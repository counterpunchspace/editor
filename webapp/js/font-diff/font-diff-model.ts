import { isDeepEqual } from '../babelfont-model';
import {
    createSyntheticOperationsFromRustDocHandles,
    type SyntheticChangeOperation
} from '../python-post-execution';
import type { Babelfont } from '../babelfont';
import { userspaceToDesignspace, type UserspaceLocation } from '../locations';
import { createRustDocRootView, getRustDocBackend } from '../rust-doc-store';
import { renamesIn } from '../storable-operations';
import { isPlainObject } from '../yjs-prelim';
import { keysOfList } from './three-way-merge';

export type FontDiffItemKind = 'added' | 'modified' | 'removed';

export interface FontDiffFieldChange {
    label: string;
    beforeValue: unknown;
    afterValue: unknown;
}

export type FontDiffDrawingKind = 'station' | 'copy' | 'free' | 'background';

export interface FontDiffDrawingSnapshot {
    drawingId: string;
    stationId: string | null;
    stationName: string | null;
    drawingKind?: FontDiffDrawingKind;
    kind: FontDiffItemKind;
    beforeWidth: number | null;
    afterWidth: number | null;
    beforeShapes: unknown[];
    afterShapes: unknown[];
    beforeAnchors: unknown[];
    afterAnchors: unknown[];
    changedFields: string[];
    metadataChanges?: FontDiffFieldChange[];
}

export interface FontDiffGlyphItem {
    id: string;
    name: string;
    beforeName?: string;
    kind: FontDiffItemKind;
    drawings: FontDiffDrawingSnapshot[];
    changedProperties: string[];
    propertyChanges?: FontDiffFieldChange[];
    operationIndices: number[];
}

export interface FontDiffKerningItem {
    id: string;
    kind: FontDiffItemKind;
    entryType: 'pair' | 'group';
    stationId: string | null;
    stationName: string | null;
    direction: 'ltr' | 'rtl' | null;
    left: string;
    right: string;
    beforeValue: unknown;
    afterValue: unknown;
    operationIndices: number[];
}

export interface FontDiffFeatureItem {
    id: string;
    kind: FontDiffItemKind;
    section: 'features' | 'classes' | 'prefixes';
    tag: string;
    beforeCode: string;
    afterCode: string;
    operationIndices: number[];
}

export interface FontDiffPropertyItem {
    id: string;
    kind: FontDiffItemKind;
    label: string;
    path: (string | number)[];
    beforeValue: unknown;
    afterValue: unknown;
    operationIndices: number[];
}

export interface FontDiffRenameItem {
    id: string;
    from: string;
    to: string;
}

export interface FontDiffStationItem {
    id: string;
    stationId: string;
    name: string;
    kind: FontDiffItemKind;
    beforeLocation: Record<string, number> | null;
    afterLocation: Record<string, number> | null;
    beforeMetrics: Record<string, number> | null;
    afterMetrics: Record<string, number> | null;
    fieldChanges: FontDiffFieldChange[];
    operationIndices: number[];
}

export interface FontDiffSummaryCounts {
    totalOperations: number;
    stationsChanged?: number;
    glyphsAdded: number;
    glyphsModified: number;
    glyphsRemoved: number;
    glyphsRenamed?: number;
    kerningChanged: number;
    featuresChanged: number;
    fontInfoChanged: number;
}

/** Vertical metrics of the default station, used to draw every glyph at one scale. */
export interface FontDiffMetrics {
    upm: number;
    ascender: number;
    descender: number;
}

export interface FontDiff {
    isEmpty: boolean;
    summary: FontDiffSummaryCounts;
    /** Default station metrics; glyph drawings are ordered default station first. */
    metrics?: FontDiffMetrics | null;
    defaultStationId?: string | null;
    stations?: FontDiffStationItem[];
    renames?: FontDiffRenameItem[];
    glyphs: FontDiffGlyphItem[];
    kerning: FontDiffKerningItem[];
    features: FontDiffFeatureItem[];
    fontInfo: FontDiffPropertyItem[];
    operations: SyntheticChangeOperation[];
}

export interface ComputeFontDiffOptions {
    renamedGlyphs?: ReadonlyArray<[string, string]>;
    /** Skip eager SVG shape resolution across all changed glyphs for fast previews. */
    deferShapes?: boolean;
}

function readJsonPathFromHandle(
    handle: number,
    path: (string | number)[]
): unknown {
    const backend = getRustDocBackend();
    if (typeof backend.doc_get_path_json === 'function') {
        try {
            const raw = backend.doc_get_path_json(handle, JSON.stringify(path));
            if (
                typeof raw === 'string' &&
                raw.length > 0 &&
                raw !== 'undefined'
            ) {
                return JSON.parse(raw);
            }
            return undefined;
        } catch {
            // Fall through to root view
        }
    }
    let cursor: unknown = createRustDocRootView(handle);
    for (const seg of path) {
        if (cursor == null || typeof cursor !== 'object') return undefined;
        cursor = (cursor as Record<string | number, unknown>)[seg];
    }
    return cursor;
}

let activeGlyphNameIndexCache: Map<number, Map<string, number>> | null = null;
let activeGlyphRecordCache: Map<
    number,
    Map<string, Record<string, unknown> | null>
> | null = null;

function readGlyphRecordByName(
    handle: number,
    glyphName: string
): Record<string, unknown> | null {
    if (activeGlyphRecordCache) {
        let perHandle = activeGlyphRecordCache.get(handle);
        if (!perHandle) {
            perHandle = new Map();
            activeGlyphRecordCache.set(handle, perHandle);
        }
        if (perHandle.has(glyphName)) {
            return perHandle.get(glyphName) ?? null;
        }
    }
    const backend = getRustDocBackend();
    if (typeof backend.doc_glyph_names_json === 'function') {
        try {
            let nameMap = activeGlyphNameIndexCache?.get(handle);
            if (!nameMap) {
                const rawNames = backend.doc_glyph_names_json(handle);
                if (typeof rawNames === 'string') {
                    const names = JSON.parse(rawNames) as unknown[];
                    nameMap = new Map<string, number>();
                    for (let i = 0; i < names.length; i += 1) {
                        const n = names[i];
                        if (typeof n === 'string') nameMap.set(n, i);
                    }
                    activeGlyphNameIndexCache?.set(handle, nameMap);
                }
            }
            if (nameMap) {
                const idx = nameMap.get(glyphName);
                const result =
                    idx !== undefined
                        ? (() => {
                              const rec = readJsonPathFromHandle(handle, [
                                  'glyphs',
                                  idx
                              ]);
                              return isPlainObject(rec) ? rec : null;
                          })()
                        : null;
                activeGlyphRecordCache?.get(handle)?.set(glyphName, result);
                return result;
            }
        } catch {
            // Fall through
        }
    }
    const root = createRustDocRootView(handle);
    const glyphs = Array.isArray(root.glyphs) ? root.glyphs : [];
    for (const g of glyphs) {
        if (isPlainObject(g) && g.name === glyphName) {
            return g;
        }
    }
    return null;
}

function readStationNameMap(handle: number): Map<string, string> {
    const map = new Map<string, string>();
    const rawMasters = readJsonPathFromHandle(handle, ['masters']);
    if (!Array.isArray(rawMasters)) return map;
    for (const m of rawMasters) {
        if (!isPlainObject(m) || typeof m.id !== 'string') continue;
        let label = m.id;
        if (
            isPlainObject(m.name) &&
            typeof m.name.dflt === 'string' &&
            m.name.dflt
        ) {
            label = m.name.dflt;
        } else if (typeof m.name === 'string' && m.name) {
            label = m.name;
        }
        map.set(m.id, label);
    }
    return map;
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The default station sits at every axis default (as in babelfont's
 * Font::default_master); a single station is always the default.
 */
function readDefaultStation(handle: number): Record<string, unknown> | null {
    const rawMasters = readJsonPathFromHandle(handle, ['masters']);
    const stations = Array.isArray(rawMasters)
        ? rawMasters.filter(isPlainObject)
        : [];
    if (stations.length === 0) return null;
    const rawAxes = readJsonPathFromHandle(handle, ['axes']);
    const axes = (Array.isArray(rawAxes) ? rawAxes : []).filter(
        isPlainObject
    ) as unknown as Babelfont.Axis[];
    if (axes.length === 0) return stations[0]!;
    let defaults: Record<string, number>;
    try {
        defaults = userspaceToDesignspace(
            Object.fromEntries(
                axes.map((axis) => [axis.tag, axis.default ?? 0])
            ) as UserspaceLocation,
            axes
        ) as Record<string, number>;
    } catch {
        return stations[0]!;
    }
    return (
        stations.find((station) => {
            const loc = isPlainObject(station.location) ? station.location : {};
            return axes.every(
                (axis) =>
                    (finiteNumber(loc[axis.tag]) ?? 0) ===
                    (defaults[axis.tag] ?? 0)
            );
        }) ?? stations[0]!
    );
}

/** Same metrics the glyph overview tiles use (`GlyphOverviewView.updateRenderMetrics`). */
function readDiffMetrics(
    handle: number,
    defaultStation: Record<string, unknown> | null
): FontDiffMetrics {
    const upm = finiteNumber(readJsonPathFromHandle(handle, ['upm'])) || 1000;
    const fallbackAscender = upm * 0.8;
    const fallbackDescender = -(upm * 0.2);
    const metrics = isPlainObject(defaultStation?.metrics)
        ? defaultStation.metrics
        : {};
    let ascender =
        finiteNumber(metrics.Ascender) ??
        finiteNumber(metrics.ascender) ??
        fallbackAscender;
    let descender =
        finiteNumber(metrics.Descender) ??
        finiteNumber(metrics.descender) ??
        fallbackDescender;
    const height = ascender - descender;
    if (!(height >= upm * 0.5 && height <= upm * 2)) {
        ascender = fallbackAscender;
        descender = fallbackDescender;
    }
    return { upm, ascender, descender };
}

function extractStationId(
    drawing: Record<string, unknown> | null
): string | null {
    if (!drawing) return null;
    const master = drawing.master;
    if (isPlainObject(master) && typeof master.master === 'string') {
        return master.master;
    }
    return null;
}

function extractDrawingNumber(
    drawing: Record<string, unknown> | null,
    key: string
): number | null {
    if (!drawing) return null;
    const v = drawing[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function extractDrawingArray(
    drawing: Record<string, unknown> | null,
    key: string
): unknown[] {
    if (!drawing) return [];
    const v = drawing[key];
    return Array.isArray(v) ? v : [];
}

interface AffineMatrix {
    a: number;
    b: number;
    c: number;
    d: number;
    tx: number;
    ty: number;
}

const IDENTITY_MATRIX: AffineMatrix = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function composeMatrix(
    parent: AffineMatrix,
    child: AffineMatrix
): AffineMatrix {
    return {
        a: parent.a * child.a + parent.c * child.b,
        b: parent.b * child.a + parent.d * child.b,
        c: parent.a * child.c + parent.c * child.d,
        d: parent.b * child.c + parent.d * child.d,
        tx: parent.a * child.tx + parent.c * child.ty + parent.tx,
        ty: parent.b * child.tx + parent.d * child.ty + parent.ty
    };
}

function decomposedTransformToMatrix(raw: unknown): AffineMatrix {
    if (!isPlainObject(raw)) return IDENTITY_MATRIX;
    const t = Array.isArray(raw.translation) ? raw.translation : [0, 0];
    const s = Array.isArray(raw.scale) ? raw.scale : [1, 1];
    const sk = Array.isArray(raw.skew) ? raw.skew : [0, 0];
    const rot =
        typeof raw.rotation === 'number' && Number.isFinite(raw.rotation)
            ? raw.rotation
            : 0;
    const tx = typeof t[0] === 'number' && Number.isFinite(t[0]) ? t[0] : 0;
    const ty = typeof t[1] === 'number' && Number.isFinite(t[1]) ? t[1] : 0;
    const sx = typeof s[0] === 'number' && Number.isFinite(s[0]) ? s[0] : 1;
    const sy = typeof s[1] === 'number' && Number.isFinite(s[1]) ? s[1] : 1;
    const skx = typeof sk[0] === 'number' && Number.isFinite(sk[0]) ? sk[0] : 0;
    const sky = typeof sk[1] === 'number' && Number.isFinite(sk[1]) ? sk[1] : 0;

    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    const tanX = skx !== 0 ? Math.tan(skx) : 0;
    const tanY = sky !== 0 ? Math.tan(sky) : 0;

    // Scale -> Skew -> Rotate -> Translate
    const m00 = sx + sx * tanY * 0;
    const m10 = sx * tanY;
    const m01 = sy * tanX;
    const m11 = sy;

    return {
        a: cos * m00 - sin * m10,
        b: sin * m00 + cos * m10,
        c: cos * m01 - sin * m11,
        d: sin * m01 + cos * m11,
        tx,
        ty
    };
}

function transformPathShape(
    shape: Record<string, unknown>,
    m: AffineMatrix
): Record<string, unknown> {
    const rawNodes = Array.isArray(shape.nodes) ? shape.nodes : [];
    const nodes = rawNodes.map((n) => {
        if (!isPlainObject(n)) return n;
        const x = typeof n.x === 'number' ? n.x : Number(n.x) || 0;
        const y = typeof n.y === 'number' ? n.y : Number(n.y) || 0;
        return {
            ...n,
            x: m.a * x + m.c * y + m.tx,
            y: m.b * x + m.d * y + m.ty
        };
    });
    return {
        closed: shape.closed !== false,
        nodes
    };
}

function findMatchingLayer(
    glyph: Record<string, unknown>,
    drawingId: string,
    stationId: string | null
): Record<string, unknown> | null {
    const layers = Array.isArray(glyph.layers) ? glyph.layers : [];
    let fallback: Record<string, unknown> | null = null;
    for (const l of layers) {
        if (!isPlainObject(l)) continue;
        if (!fallback) fallback = l;
        if (l.id === drawingId) return l;
        if (
            stationId &&
            isPlainObject(l.master) &&
            l.master.type === 'DefaultForMaster' &&
            l.master.master === stationId
        ) {
            return l;
        }
    }
    return fallback;
}

const GLYPHS_COMPONENT_ALIGNMENT_KEY = 'com.schriftgestalt.Glyphs.alignment';

function isAutoAlignedComponentShape(shape: Record<string, unknown>): boolean {
    const fs = isPlainObject(shape.format_specific)
        ? shape.format_specific
        : null;
    const val = fs?.[GLYPHS_COMPONENT_ALIGNMENT_KEY];
    return val === 1 || val === true;
}

/**
 * Resolve a drawing's `shapes` into renderable `Path` shapes by recursively
 * expanding any `Component` references against `handle` (with cycle protection).
 * Each returned shape is tagged with `__diffFillKind: 'path' | 'auto' | 'manual'`
 * so both the glyph overview tiles and the canvas diff view reuse the exact
 * Counterpunch path / manual-component / automatic-component colors.
 */
function resolveRenderableShapes(
    handle: number,
    drawing: Record<string, unknown> | null,
    stationId: string | null,
    matrix: AffineMatrix = IDENTITY_MATRIX,
    visited: Set<string> = new Set(),
    depth = 0,
    inheritedFillKind: 'path' | 'auto' | 'manual' = 'path'
): unknown[] {
    if (!drawing || depth > 8) return [];
    const rawShapes = extractDrawingArray(drawing, 'shapes');
    const out: unknown[] = [];
    const drawingId = typeof drawing.id === 'string' ? drawing.id : '';

    for (const shape of rawShapes) {
        if (!isPlainObject(shape)) continue;
        if (Array.isArray(shape.nodes)) {
            const transformed =
                matrix === IDENTITY_MATRIX
                    ? { ...shape }
                    : transformPathShape(shape, matrix);
            (transformed as Record<string, unknown>).__diffFillKind =
                inheritedFillKind;
            out.push(transformed);
            continue;
        }
        if (typeof shape.reference === 'string' && shape.reference) {
            const refName = shape.reference;
            if (visited.has(refName)) continue;
            const refGlyph = readGlyphRecordByName(handle, refName);
            if (!refGlyph) continue;
            const refLayer = findMatchingLayer(refGlyph, drawingId, stationId);
            if (!refLayer) continue;
            const compMatrix = composeMatrix(
                matrix,
                decomposedTransformToMatrix(shape.transform)
            );
            const nextVisited = new Set(visited);
            nextVisited.add(refName);
            const compFillKind: 'auto' | 'manual' =
                inheritedFillKind !== 'path'
                    ? inheritedFillKind
                    : isAutoAlignedComponentShape(shape)
                      ? 'auto'
                      : 'manual';
            out.push(
                ...resolveRenderableShapes(
                    handle,
                    refLayer,
                    stationId,
                    compMatrix,
                    nextVisited,
                    depth + 1,
                    compFillKind
                )
            );
        }
    }
    return out;
}

function mapLayersById(
    glyph: Record<string, unknown> | null
): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    if (!glyph || !Array.isArray(glyph.layers)) return out;
    for (const layer of glyph.layers) {
        if (isPlainObject(layer) && typeof layer.id === 'string' && layer.id) {
            out.set(layer.id, layer);
        }
    }
    return out;
}

function stripComponentAlignmentFlags(shapes: unknown[]): unknown[] {
    return shapes.map((s) => {
        if (!isPlainObject(s) || typeof s.reference !== 'string') return s;
        const copy = { ...s };
        if (isPlainObject(copy.format_specific)) {
            const fs = { ...copy.format_specific };
            delete fs['com.schriftgestalt.Glyphs.alignment'];
            delete fs['com.schriftgestalt.Glyphs.componentAlignmentExplicit'];
            if (Object.keys(fs).length === 0) {
                delete copy.format_specific;
            } else {
                copy.format_specific = fs;
            }
        }
        return copy;
    });
}

function classifyDrawingChanges(
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null
): string[] {
    if (!before && after) {
        const parts: string[] = ['added drawing'];
        const shapes = Array.isArray(after.shapes) ? after.shapes : [];
        if (shapes.length > 0) {
            const onlyComponents = shapes.every(
                (s) => isPlainObject(s) && typeof s.reference === 'string'
            );
            parts.push(onlyComponents ? 'components' : 'outlines');
        }
        const anchors = Array.isArray(after.anchors) ? after.anchors : [];
        if (anchors.length > 0) parts.push('anchors');
        return parts;
    }
    if (before && !after) {
        return ['removed drawing'];
    }
    if (!before || !after) return [];
    const changed: string[] = [];
    if (before.width !== after.width) changed.push('width');
    const bShapes = Array.isArray(before.shapes) ? before.shapes : [];
    const aShapes = Array.isArray(after.shapes) ? after.shapes : [];
    if (!isDeepEqual(bShapes, aShapes)) {
        const bStripped = stripComponentAlignmentFlags(bShapes);
        const aStripped = stripComponentAlignmentFlags(aShapes);
        const alignmentChanged =
            !isDeepEqual(bShapes, bStripped) || !isDeepEqual(aShapes, aStripped)
                ? !isDeepEqual(
                      bShapes.map((s) =>
                          isPlainObject(s)
                              ? isAutoAlignedComponentShape(s)
                              : null
                      ),
                      aShapes.map((s) =>
                          isPlainObject(s)
                              ? isAutoAlignedComponentShape(s)
                              : null
                      )
                  )
                : false;
        if (isDeepEqual(bStripped, aStripped)) {
            changed.push('automatic alignment');
        } else {
            const hasOnlyComponents =
                bShapes.every(
                    (s) => isPlainObject(s) && typeof s.reference === 'string'
                ) &&
                aShapes.every(
                    (s) => isPlainObject(s) && typeof s.reference === 'string'
                );
            if (alignmentChanged) {
                changed.push('automatic alignment');
            }
            changed.push(hasOnlyComponents ? 'components' : 'outlines');
        }
    }
    if (!isDeepEqual(before.anchors ?? [], after.anchors ?? [])) {
        changed.push('anchors');
    }
    if (!isDeepEqual(before.guides ?? [], after.guides ?? [])) {
        changed.push('guides');
    }
    if (!isDeepEqual(before.location ?? null, after.location ?? null)) {
        changed.push('location');
    }
    if (changed.length === 0) {
        changed.push('properties');
    }
    return changed;
}

function extractFeatureCode(value: unknown): string {
    if (typeof value === 'string') return value;
    if (isPlainObject(value) && typeof value.code === 'string') {
        return value.code;
    }
    if (Array.isArray(value) && value.length >= 2) {
        return extractFeatureCode(value[1]);
    }
    return value == null ? '' : JSON.stringify(value, null, 2);
}

function opKind(op: SyntheticChangeOperation): FontDiffItemKind {
    if (op.op === 'add') return 'added';
    if (op.op === 'remove') return 'removed';
    return 'modified';
}

function formatPropertyLabel(path: (string | number)[]): string {
    if (path.length === 0) return 'Font';
    const [head, ...rest] = path;
    if (head === 'names' && rest.length > 0) {
        return `Font name (${rest.join('.')})`;
    }
    if (head === 'masters') return `Stations (${rest.join('.') || 'list'})`;
    if (head === 'axes') return `Axes (${rest.join('.') || 'list'})`;
    if (head === 'instances') return `Instances (${rest.join('.') || 'list'})`;
    if (head === 'upm') return 'Units per em (UPM)';
    if (head === 'glyphOrder') return 'Glyph order';
    return path.map(String).join('.');
}

function parseKerningKey(rawKey: string): [string, string] {
    if (rawKey.includes('\u0000')) {
        const [l, r] = rawKey.split('\u0000');
        return [l ?? '', r ?? ''];
    }
    if (rawKey.includes(',')) {
        const idx = rawKey.indexOf(',');
        return [rawKey.slice(0, idx).trim(), rawKey.slice(idx + 1).trim()];
    }
    return [rawKey, ''];
}

function diffKerningMapEntries(
    stationId: string,
    stationName: string | null,
    direction: 'ltr' | 'rtl',
    beforeMap: unknown,
    afterMap: unknown,
    opIndex: number,
    out: FontDiffKerningItem[]
): void {
    const beforeObj = isPlainObject(beforeMap) ? beforeMap : {};
    const afterObj = isPlainObject(afterMap) ? afterMap : {};
    const keys = new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]);
    for (const key of keys) {
        const bVal = beforeObj[key];
        const aVal = afterObj[key];
        if (isDeepEqual(bVal, aVal)) continue;
        const [left, right] = parseKerningKey(key);
        const kind: FontDiffItemKind =
            bVal === undefined
                ? 'added'
                : aVal === undefined
                  ? 'removed'
                  : 'modified';
        out.push({
            id: `kern:${stationId}:${direction}:${key}`,
            kind,
            entryType: 'pair',
            stationId,
            stationName,
            direction,
            left,
            right,
            beforeValue: bVal ?? null,
            afterValue: aVal ?? null,
            operationIndices: [opIndex]
        });
    }
}

/**
 * Compute a categorized, serializable `FontDiff` between two `RustDoc` handles.
 * Reuses the O(|glyphs|) pointer-identity Rust diff (`doc_diff_changed_glyph_names`)
 * and `diffFontDataToPatchPairs`.
 */
export function computeFontDiff(
    beforeHandle: number,
    afterHandle: number,
    options?: ComputeFontDiffOptions
): FontDiff {
    const prevNameCache = activeGlyphNameIndexCache;
    const prevRecCache = activeGlyphRecordCache;
    activeGlyphNameIndexCache = new Map();
    activeGlyphRecordCache = new Map();
    try {
        return computeFontDiffInner(beforeHandle, afterHandle, options);
    } finally {
        activeGlyphNameIndexCache = prevNameCache;
        activeGlyphRecordCache = prevRecCache;
    }
}

/**
 * The font these operations meet can be another than the one they come from:
 * a glyph renamed since, a feature inserted before. So they also say which
 * item they mean.
 */
function addStableKeys(
    operations: SyntheticChangeOperation[],
    beforeHandle: number
): void {
    let featureKeys: string[] | null = null;
    for (const operation of operations) {
        const { path } = operation;
        if (
            path[0] === 'glyphs' &&
            operation.op === 'remove' &&
            path.length === 2
        ) {
            const { id } = operation.oldValue as { id?: unknown };
            if (typeof id === 'string' && id) operation.glyphId = id;
        } else if (path[0] === 'glyphs' && path.length > 2) {
            const id = readGlyphRecordByName(beforeHandle, String(path[1]))?.id;
            if (typeof id === 'string' && id) operation.glyphId = id;
        } else if (
            path[0] === 'features' &&
            path[1] === 'features' &&
            typeof path[2] === 'number'
        ) {
            if (!featureKeys) {
                const at = ['features', 'features'];
                const list = readJsonPathFromHandle(beforeHandle, at);
                featureKeys =
                    (Array.isArray(list) && keysOfList(at, list)) || [];
            }
            operation.featureKey = featureKeys[path[2]];
        }
    }
}

function computeFontDiffInner(
    beforeHandle: number,
    afterHandle: number,
    options?: ComputeFontDiffOptions
): FontDiff {
    const afterRoot = createRustDocRootView(afterHandle) as Record<
        string,
        unknown
    >;
    const operations = createSyntheticOperationsFromRustDocHandles(
        beforeHandle,
        afterHandle,
        null,
        afterRoot
    );

    addStableKeys(operations, beforeHandle);

    if (operations.length === 0) {
        return {
            isEmpty: true,
            summary: {
                totalOperations: 0,
                stationsChanged: 0,
                glyphsAdded: 0,
                glyphsModified: 0,
                glyphsRemoved: 0,
                glyphsRenamed: 0,
                kerningChanged: 0,
                featuresChanged: 0,
                fontInfoChanged: 0
            },
            stations: [],
            renames: [],
            glyphs: [],
            kerning: [],
            features: [],
            fontInfo: [],
            operations: []
        };
    }

    const afterStationNames = readStationNameMap(afterHandle);
    const stationNames = new Map<string, string>([
        ...readStationNameMap(beforeHandle),
        ...afterStationNames
    ]);
    const stationOrder = new Map<string, number>();
    let stationOrdIdx = 0;
    for (const sid of afterStationNames.keys()) {
        stationOrder.set(sid, stationOrdIdx++);
    }
    for (const sid of stationNames.keys()) {
        if (!stationOrder.has(sid)) {
            stationOrder.set(sid, stationOrdIdx++);
        }
    }
    const defaultStation = readDefaultStation(afterHandle);
    const defaultStationId =
        typeof defaultStation?.id === 'string' ? defaultStation.id : null;
    const metrics = readDiffMetrics(afterHandle, defaultStation);

    const glyphOpsByName = new Map<
        string,
        {
            opIndices: number[];
            properties: Set<string>;
            wholeOp?: SyntheticChangeOperation;
        }
    >();
    const stations: FontDiffStationItem[] = [];
    const kerning: FontDiffKerningItem[] = [];
    const features: FontDiffFeatureItem[] = [];
    const fontInfo: FontDiffPropertyItem[] = [];

    operations.forEach((op, index) => {
        const path = op.path;
        const head = path[0];

        if (head === 'glyphs' && typeof path[1] === 'string') {
            const glyphName = path[1];
            let bucket = glyphOpsByName.get(glyphName);
            if (!bucket) {
                bucket = { opIndices: [], properties: new Set() };
                glyphOpsByName.set(glyphName, bucket);
            }
            bucket.opIndices.push(index);
            if (path.length === 2) {
                bucket.wholeOp = op;
            } else if (path[2] !== 'layers') {
                bucket.properties.add(String(path[2]));
            }
            return;
        }

        if (head === 'first_kern_groups' || head === 'second_kern_groups') {
            if (path.length === 1) {
                const beforeMap = isPlainObject(op.oldValue)
                    ? (op.oldValue as Record<string, unknown>)
                    : {};
                const afterMap = isPlainObject(op.newValue)
                    ? (op.newValue as Record<string, unknown>)
                    : {};
                const allGroupNames = Array.from(
                    new Set([
                        ...Object.keys(beforeMap),
                        ...Object.keys(afterMap)
                    ])
                ).sort((a, b) => a.localeCompare(b));
                for (const groupName of allGroupNames) {
                    const beforeMembers = Array.isArray(beforeMap[groupName])
                        ? beforeMap[groupName]
                        : null;
                    const afterMembers = Array.isArray(afterMap[groupName])
                        ? afterMap[groupName]
                        : null;
                    if (isDeepEqual(beforeMembers, afterMembers)) continue;
                    const kind: FontDiffItemKind = !beforeMembers
                        ? 'added'
                        : !afterMembers
                          ? 'removed'
                          : 'modified';
                    kerning.push({
                        id: `kern-group:${head}:${groupName}`,
                        kind,
                        entryType: 'group',
                        stationId: null,
                        stationName: null,
                        direction: null,
                        left:
                            head === 'first_kern_groups' ? `@${groupName}` : '',
                        right:
                            head === 'second_kern_groups'
                                ? `@${groupName}`
                                : '',
                        beforeValue: beforeMembers,
                        afterValue: afterMembers,
                        operationIndices: [index]
                    });
                }
                return;
            }
            const groupName = path[1] != null ? String(path[1]) : head;
            kerning.push({
                id: `kern-group:${head}:${groupName}`,
                kind: opKind(op),
                entryType: 'group',
                stationId: null,
                stationName: null,
                direction: null,
                left: head === 'first_kern_groups' ? `@${groupName}` : '',
                right: head === 'second_kern_groups' ? `@${groupName}` : '',
                beforeValue: op.oldValue ?? null,
                afterValue: op.newValue ?? null,
                operationIndices: [index]
            });
            return;
        }

        if (head === 'masters' && path.length === 1) {
            const beforeMasters = Array.isArray(op.oldValue) ? op.oldValue : [];
            const afterMasters = Array.isArray(op.newValue) ? op.newValue : [];
            const beforeById = new Map<string, Record<string, unknown>>();
            const afterById = new Map<string, Record<string, unknown>>();
            for (const m of beforeMasters) {
                if (isPlainObject(m) && typeof m.id === 'string') {
                    beforeById.set(m.id, m);
                }
            }
            for (const m of afterMasters) {
                if (isPlainObject(m) && typeof m.id === 'string') {
                    afterById.set(m.id, m);
                }
            }
            const readNumberMap = (
                raw: unknown
            ): Record<string, number> | null => {
                if (!isPlainObject(raw)) return null;
                const out: Record<string, number> = {};
                for (const [k, v] of Object.entries(raw)) {
                    const n = finiteNumber(v);
                    if (n !== null) out[k] = n;
                }
                return out;
            };
            const formatStationNameValue = (
                raw: unknown
            ): string | undefined => {
                if (typeof raw === 'string') return raw;
                if (isPlainObject(raw) && typeof raw.dflt === 'string') {
                    return raw.dflt;
                }
                return undefined;
            };
            const buildStationFieldChanges = (
                bm: Record<string, unknown> | undefined,
                am: Record<string, unknown> | undefined
            ): FontDiffFieldChange[] => {
                const changes: FontDiffFieldChange[] = [];
                const bName = formatStationNameValue(bm?.name);
                const aName = formatStationNameValue(am?.name);
                if (bName !== aName) {
                    changes.push({
                        label: 'Name',
                        beforeValue: bName,
                        afterValue: aName
                    });
                }
                const bLoc = readNumberMap(bm?.location) ?? {};
                const aLoc = readNumberMap(am?.location) ?? {};
                const axisTags = Array.from(
                    new Set([...Object.keys(bLoc), ...Object.keys(aLoc)])
                ).sort();
                for (const tag of axisTags) {
                    if (bLoc[tag] !== aLoc[tag]) {
                        changes.push({
                            label: `Location · ${tag}`,
                            beforeValue: bLoc[tag],
                            afterValue: aLoc[tag]
                        });
                    }
                }
                const bMetrics = readNumberMap(bm?.metrics) ?? {};
                const aMetrics = readNumberMap(am?.metrics) ?? {};
                const metricKeys = Array.from(
                    new Set([
                        ...Object.keys(bMetrics),
                        ...Object.keys(aMetrics)
                    ])
                ).sort();
                for (const mk of metricKeys) {
                    if (bMetrics[mk] !== aMetrics[mk]) {
                        changes.push({
                            label: `Metric · ${mk}`,
                            beforeValue: bMetrics[mk],
                            afterValue: aMetrics[mk]
                        });
                    }
                }
                const bGuides = Array.isArray(bm?.guides) ? bm.guides : [];
                const aGuides = Array.isArray(am?.guides) ? am.guides : [];
                if (!isDeepEqual(bGuides, aGuides)) {
                    changes.push({
                        label: 'Guides',
                        beforeValue: bGuides.length > 0 ? bGuides : undefined,
                        afterValue: aGuides.length > 0 ? aGuides : undefined
                    });
                }
                if ((bm?.active ?? true) !== (am?.active ?? true)) {
                    changes.push({
                        label: 'Active',
                        beforeValue: bm ? (bm.active ?? true) : undefined,
                        afterValue: am ? (am.active ?? true) : undefined
                    });
                }
                if (
                    !isDeepEqual(
                        bm?.custom_ot_values ?? null,
                        am?.custom_ot_values ?? null
                    )
                ) {
                    changes.push({
                        label: 'Custom OpenType values',
                        beforeValue: bm?.custom_ot_values,
                        afterValue: am?.custom_ot_values
                    });
                }
                const bFs = isPlainObject(bm?.format_specific)
                    ? bm.format_specific
                    : {};
                const aFs = isPlainObject(am?.format_specific)
                    ? am.format_specific
                    : {};
                for (const k of Array.from(
                    new Set([...Object.keys(bFs), ...Object.keys(aFs)])
                ).sort()) {
                    if (!isDeepEqual(bFs[k], aFs[k])) {
                        changes.push({
                            label: `format_specific.${k}`,
                            beforeValue: bFs[k],
                            afterValue: aFs[k]
                        });
                    }
                }
                return changes;
            };

            const allIds = new Set([...beforeById.keys(), ...afterById.keys()]);
            for (const sid of allIds) {
                const bm = beforeById.get(sid);
                const am = afterById.get(sid);
                const sName = stationNames.get(sid) ?? sid;
                if (bm && am) {
                    if (!isDeepEqual(bm.kerning ?? {}, am.kerning ?? {})) {
                        diffKerningMapEntries(
                            sid,
                            sName,
                            'ltr',
                            bm.kerning,
                            am.kerning,
                            index,
                            kerning
                        );
                    }
                    if (
                        !isDeepEqual(bm.kerning_rtl ?? {}, am.kerning_rtl ?? {})
                    ) {
                        diffKerningMapEntries(
                            sid,
                            sName,
                            'rtl',
                            bm.kerning_rtl,
                            am.kerning_rtl,
                            index,
                            kerning
                        );
                    }
                    const stripKern = (m: Record<string, unknown>) => {
                        const copy = { ...m };
                        delete copy.kerning;
                        delete copy.kerning_rtl;
                        return copy;
                    };
                    if (!isDeepEqual(stripKern(bm), stripKern(am))) {
                        stations.push({
                            id: `station:${sid}`,
                            stationId: sid,
                            name: sName,
                            kind: 'modified',
                            beforeLocation: readNumberMap(bm.location),
                            afterLocation: readNumberMap(am.location),
                            beforeMetrics: readNumberMap(bm.metrics),
                            afterMetrics: readNumberMap(am.metrics),
                            fieldChanges: buildStationFieldChanges(bm, am),
                            operationIndices: [index]
                        });
                    }
                } else {
                    const kind: FontDiffItemKind = !bm ? 'added' : 'removed';
                    stations.push({
                        id: `station:${sid}`,
                        stationId: sid,
                        name: sName,
                        kind,
                        beforeLocation: bm ? readNumberMap(bm.location) : null,
                        afterLocation: am ? readNumberMap(am.location) : null,
                        beforeMetrics: bm ? readNumberMap(bm.metrics) : null,
                        afterMetrics: am ? readNumberMap(am.metrics) : null,
                        fieldChanges: buildStationFieldChanges(bm, am),
                        operationIndices: [index]
                    });
                }
            }
            return;
        }

        if (head === 'features') {
            const pushFeatureItem = (
                section: 'features' | 'classes' | 'prefixes',
                tag: string,
                kind: FontDiffItemKind,
                beforeCode: string,
                afterCode: string
            ) => {
                const existing = features.find(
                    (f) => f.section === section && f.tag === tag
                );
                if (existing) {
                    if (!existing.operationIndices.includes(index)) {
                        existing.operationIndices.push(index);
                    }
                    return;
                }
                features.push({
                    id: `feat:${section}:${tag}:${index}`,
                    kind,
                    section,
                    tag,
                    beforeCode,
                    afterCode,
                    operationIndices: [index]
                });
            };

            const diffFeatureTupleArray = (
                beforeArr: unknown,
                afterArr: unknown
            ) => {
                const indexTuples = (raw: unknown) => {
                    const arr = Array.isArray(raw) ? raw : [];
                    const counts = new Map<string, number>();
                    const entries: Array<{
                        key: string;
                        code: string;
                        raw: unknown;
                    }> = [];
                    for (const item of arr) {
                        if (!Array.isArray(item) || typeof item[0] !== 'string')
                            continue;
                        const baseTag = item[0];
                        const occ = (counts.get(baseTag) ?? 0) + 1;
                        counts.set(baseTag, occ);
                        const key =
                            occ === 1 ? baseTag : `${baseTag} (#${occ})`;
                        entries.push({
                            key,
                            code: extractFeatureCode(item[1]),
                            raw: item[1]
                        });
                    }
                    return entries;
                };
                const beforeEntries = indexTuples(beforeArr);
                const afterEntries = indexTuples(afterArr);
                const beforeByKey = new Map(
                    beforeEntries.map((e) => [e.key, e])
                );
                const afterByKey = new Map(afterEntries.map((e) => [e.key, e]));
                const orderedKeys: string[] = [];
                const seen = new Set<string>();
                for (const e of afterEntries) {
                    if (!seen.has(e.key)) {
                        seen.add(e.key);
                        orderedKeys.push(e.key);
                    }
                }
                for (const e of beforeEntries) {
                    if (!seen.has(e.key)) {
                        seen.add(e.key);
                        orderedKeys.push(e.key);
                    }
                }
                for (const key of orderedKeys) {
                    const b = beforeByKey.get(key);
                    const a = afterByKey.get(key);
                    if (b && a && isDeepEqual(b.raw, a.raw)) continue;
                    const kind: FontDiffItemKind = !b
                        ? 'added'
                        : !a
                          ? 'removed'
                          : 'modified';
                    pushFeatureItem(
                        'features',
                        key,
                        kind,
                        b?.code ?? '',
                        a?.code ?? ''
                    );
                }
            };

            const diffFeatureRecordMap = (
                section: 'classes' | 'prefixes',
                beforeRaw: unknown,
                afterRaw: unknown
            ) => {
                const bMap = isPlainObject(beforeRaw) ? beforeRaw : {};
                const aMap = isPlainObject(afterRaw) ? afterRaw : {};
                const keys = Array.from(
                    new Set([...Object.keys(aMap), ...Object.keys(bMap)])
                );
                for (const k of keys) {
                    const bv = bMap[k];
                    const av = aMap[k];
                    if (isDeepEqual(bv, av)) continue;
                    const kind: FontDiffItemKind =
                        bv === undefined
                            ? 'added'
                            : av === undefined
                              ? 'removed'
                              : 'modified';
                    pushFeatureItem(
                        section,
                        k,
                        kind,
                        bv === undefined ? '' : extractFeatureCode(bv),
                        av === undefined ? '' : extractFeatureCode(av)
                    );
                }
            };

            if (path.length === 1) {
                const bObj = isPlainObject(op.oldValue) ? op.oldValue : {};
                const aObj = isPlainObject(op.newValue) ? op.newValue : {};
                diffFeatureTupleArray(bObj.features, aObj.features);
                diffFeatureRecordMap('classes', bObj.classes, aObj.classes);
                diffFeatureRecordMap('prefixes', bObj.prefixes, aObj.prefixes);
                return;
            }

            const sectionRaw = path[1];
            const section: 'features' | 'classes' | 'prefixes' =
                sectionRaw === 'classes'
                    ? 'classes'
                    : sectionRaw === 'prefixes'
                      ? 'prefixes'
                      : 'features';

            if (path.length === 2) {
                if (section === 'features') {
                    diffFeatureTupleArray(op.oldValue, op.newValue);
                } else {
                    diffFeatureRecordMap(section, op.oldValue, op.newValue);
                }
                return;
            }

            if (section === 'features' && typeof path[2] === 'number') {
                const beforeTuple = readJsonPathFromHandle(beforeHandle, [
                    'features',
                    'features',
                    path[2]
                ]);
                const afterTuple = readJsonPathFromHandle(afterHandle, [
                    'features',
                    'features',
                    path[2]
                ]);
                const tuple = Array.isArray(afterTuple)
                    ? afterTuple
                    : Array.isArray(beforeTuple)
                      ? beforeTuple
                      : null;
                const tag =
                    tuple && typeof tuple[0] === 'string'
                        ? tuple[0]
                        : String(path[2]);
                const beforeCode = Array.isArray(beforeTuple)
                    ? extractFeatureCode(beforeTuple[1])
                    : extractFeatureCode(op.oldValue);
                const afterCode = Array.isArray(afterTuple)
                    ? extractFeatureCode(afterTuple[1])
                    : extractFeatureCode(op.newValue);
                pushFeatureItem(
                    'features',
                    tag,
                    opKind(op),
                    beforeCode,
                    afterCode
                );
                return;
            }

            const entryKey =
                typeof path[2] === 'string'
                    ? path[2]
                    : path.slice(2).join('.') || section;
            const beforeEntry = readJsonPathFromHandle(beforeHandle, [
                'features',
                section,
                entryKey
            ]);
            const afterEntry = readJsonPathFromHandle(afterHandle, [
                'features',
                section,
                entryKey
            ]);
            const kind: FontDiffItemKind =
                beforeEntry === undefined
                    ? 'added'
                    : afterEntry === undefined
                      ? 'removed'
                      : 'modified';
            pushFeatureItem(
                section,
                entryKey,
                kind,
                beforeEntry === undefined
                    ? ''
                    : extractFeatureCode(beforeEntry),
                afterEntry === undefined ? '' : extractFeatureCode(afterEntry)
            );
            return;
        }

        fontInfo.push({
            id: `info:${path.map(String).join('.')}`,
            kind: opKind(op),
            label: formatPropertyLabel(path),
            path,
            beforeValue: op.oldValue,
            afterValue: op.newValue,
            operationIndices: [index]
        });
    });

    const renames: FontDiffRenameItem[] = [];
    const renamedFromSet = new Set<string>();
    const renamedOldToNew = new Map<string, string>();
    const renamedToToFrom = new Map<string, string>();
    const renamedGlyphs =
        options?.renamedGlyphs ??
        renamesIn(operations).map(({ oldName, newName }) => [oldName, newName]);
    for (const [from, to] of renamedGlyphs) {
        if (!from || !to || from === to) continue;
        renames.push({ id: `rename:${from}->${to}`, from, to });
        renamedFromSet.add(from);
        renamedOldToNew.set(from, to);
        renamedToToFrom.set(to, from);
    }

    const normalizeNodeForComparison = (node: unknown): unknown => {
        if (!isPlainObject(node)) return node;
        if (node.smooth === false) {
            const copy = { ...node };
            delete copy.smooth;
            return copy;
        }
        return node;
    };

    const normalizeShapeForComparison = (
        shape: unknown,
        applyRenames: boolean
    ): unknown => {
        if (!isPlainObject(shape)) return shape;
        if (Array.isArray(shape.nodes)) {
            const normNodes = shape.nodes.map(normalizeNodeForComparison);
            const copy: Record<string, unknown> = {
                ...shape,
                nodes: normNodes
            };
            if (
                isPlainObject(copy.format_specific) &&
                Object.keys(copy.format_specific).length === 0
            ) {
                delete copy.format_specific;
            }
            return copy;
        }
        if (typeof shape.reference === 'string') {
            const copy: Record<string, unknown> = { ...shape };
            if (applyRenames) {
                const mapped = renamedOldToNew.get(shape.reference);
                if (mapped && mapped !== shape.reference) {
                    copy.reference = mapped;
                }
            }
            if (
                isPlainObject(copy.format_specific) &&
                Object.keys(copy.format_specific).length === 0
            ) {
                delete copy.format_specific;
            }
            return copy;
        }
        return shape;
    };

    const normalizeMetricsKeyForRename = (raw: unknown): unknown => {
        if (typeof raw !== 'string' || renamedOldToNew.size === 0) return raw;
        const m = /^(=+)(?:\|)?([A-Za-z0-9_.-]+)(.*)$/.exec(raw.trim());
        if (!m) return raw;
        const mapped = renamedOldToNew.get(m[2]!);
        if (!mapped) return raw;
        const mirror = raw.trim().slice(m[1]!.length).startsWith('|')
            ? '|'
            : '';
        return `${m[1]}${mirror}${mapped}${m[3]}`;
    };

    const normalizeLayerForComparison = (
        layer: Record<string, unknown> | null,
        applyRenames: boolean
    ): Record<string, unknown> | null => {
        if (!layer) return null;
        const copy: Record<string, unknown> = { ...layer };
        if (Array.isArray(copy.shapes)) {
            copy.shapes = copy.shapes.map((s) =>
                normalizeShapeForComparison(s, applyRenames)
            );
        }
        if (Array.isArray(copy.anchors) && copy.anchors.length === 0) {
            delete copy.anchors;
        }
        if (Array.isArray(copy.guides) && copy.guides.length === 0) {
            delete copy.guides;
        }
        if (isPlainObject(copy.format_specific)) {
            const fs: Record<string, unknown> = { ...copy.format_specific };
            if (applyRenames) {
                for (const mkKey of [
                    'com.schriftgestalt.Glyphs.leftMetricsKey',
                    'com.schriftgestalt.Glyphs.rightMetricsKey'
                ]) {
                    if (mkKey in fs) {
                        fs[mkKey] = normalizeMetricsKeyForRename(fs[mkKey]);
                    }
                }
            }
            if (Object.keys(fs).length === 0) {
                delete copy.format_specific;
            } else {
                copy.format_specific = fs;
            }
        }
        return copy;
    };

    const diffFormatSpecificKeys = (
        prefix: string,
        beforeFs: unknown,
        afterFs: unknown,
        out: FontDiffFieldChange[]
    ): void => {
        const bObj = isPlainObject(beforeFs) ? beforeFs : {};
        const aObj = isPlainObject(afterFs) ? afterFs : {};
        const keys = Array.from(
            new Set([...Object.keys(bObj), ...Object.keys(aObj)])
        ).sort();
        for (const k of keys) {
            if (isDeepEqual(bObj[k], aObj[k])) continue;
            out.push({
                label: `${prefix}.${k}`,
                beforeValue: bObj[k],
                afterValue: aObj[k]
            });
        }
    };

    const collectDrawingMetadataChanges = (
        bl: Record<string, unknown> | null,
        al: Record<string, unknown> | null
    ): FontDiffFieldChange[] => {
        const out: FontDiffFieldChange[] = [];
        if (!bl && !al) return out;
        diffFormatSpecificKeys(
            'drawing.format_specific',
            bl?.format_specific,
            al?.format_specific,
            out
        );
        // Component-level format_specific (e.g. automatic alignment)
        const bShapes = Array.isArray(bl?.shapes) ? bl!.shapes : [];
        const aShapes = Array.isArray(al?.shapes) ? al!.shapes : [];
        const maxLen = Math.max(bShapes.length, aShapes.length);
        for (let i = 0; i < maxLen; i += 1) {
            const bs = isPlainObject(bShapes[i]) ? bShapes[i] : null;
            const as = isPlainObject(aShapes[i]) ? aShapes[i] : null;
            if (!bs || !as) continue;
            if (
                typeof bs.reference === 'string' ||
                typeof as.reference === 'string'
            ) {
                const refName =
                    (typeof as.reference === 'string' && as.reference) ||
                    (typeof bs.reference === 'string' && bs.reference) ||
                    `#${i}`;
                const bFs = isPlainObject(bs.format_specific)
                    ? bs.format_specific
                    : {};
                const aFs = isPlainObject(as.format_specific)
                    ? as.format_specific
                    : {};
                const alignKey = GLYPHS_COMPONENT_ALIGNMENT_KEY;
                if (!isDeepEqual(bFs[alignKey], aFs[alignKey])) {
                    const fmtAlign = (v: unknown) =>
                        v === 1
                            ? 'automatic (1)'
                            : v === -1
                              ? 'manual (-1)'
                              : v === undefined
                                ? 'unset (manual)'
                                : String(v);
                    out.push({
                        label: `component “${refName}” alignment`,
                        beforeValue: fmtAlign(bFs[alignKey]),
                        afterValue: fmtAlign(aFs[alignKey])
                    });
                }
                const otherKeys = Array.from(
                    new Set([...Object.keys(bFs), ...Object.keys(aFs)])
                )
                    .filter((k) => k !== alignKey)
                    .sort();
                for (const k of otherKeys) {
                    if (isDeepEqual(bFs[k], aFs[k])) continue;
                    out.push({
                        label: `component “${refName}”.${k}`,
                        beforeValue: bFs[k],
                        afterValue: aFs[k]
                    });
                }
            }
        }
        return out;
    };

    const collectGlyphPropertyChanges = (
        beforeGlyph: Record<string, unknown> | null,
        afterGlyph: Record<string, unknown> | null,
        changedProps: string[]
    ): FontDiffFieldChange[] => {
        const out: FontDiffFieldChange[] = [];
        for (const prop of changedProps) {
            const bv = beforeGlyph?.[prop];
            const av = afterGlyph?.[prop];
            if (prop === 'format_specific') {
                const bObj = isPlainObject(bv) ? { ...bv } : {};
                for (const mkKey of [
                    'com.schriftgestalt.Glyphs.leftMetricsKey',
                    'com.schriftgestalt.Glyphs.rightMetricsKey'
                ]) {
                    if (mkKey in bObj) {
                        bObj[mkKey] = normalizeMetricsKeyForRename(bObj[mkKey]);
                    }
                }
                diffFormatSpecificKeys('format_specific', bObj, av, out);
            } else if (!isDeepEqual(bv, av)) {
                out.push({
                    label: prop,
                    beforeValue: bv,
                    afterValue: av
                });
            }
        }
        return out;
    };

    const formatDrawingTabLabel = (
        layer: Record<string, unknown> | null,
        lid: string,
        stationId: string | null,
        drawingKind: FontDiffDrawingKind
    ): string | null => {
        if (!stationId) {
            const rawName =
                typeof layer?.name === 'string' ? layer.name.trim() : '';
            return rawName || lid;
        }
        const base = stationNames.get(stationId) ?? stationId;
        if (drawingKind === 'station') return base;
        if (drawingKind === 'background') return `${base} (Background)`;
        const rawName =
            typeof layer?.name === 'string' ? layer.name.trim() : '';
        if (rawName && rawName !== base) {
            return rawName.startsWith(base) ? rawName : `${base} · ${rawName}`;
        }
        return `${base} (Copy)`;
    };

    const glyphs: FontDiffGlyphItem[] = [];
    let glyphsAdded = 0;
    let glyphsModified = 0;
    let glyphsRemoved = 0;

    for (const [name, bucket] of glyphOpsByName.entries()) {
        if (renamedFromSet.has(name) && !renamedToToFrom.has(name)) {
            continue;
        }
        const renamedFrom = renamedToToFrom.get(name) ?? null;
        const beforeGlyph = readGlyphRecordByName(
            beforeHandle,
            renamedFrom ?? name
        );
        const afterGlyph = readGlyphRecordByName(afterHandle, name);
        let kind: FontDiffItemKind = 'modified';
        if (renamedFrom) {
            kind = 'modified';
        } else if (
            bucket.wholeOp?.op === 'add' ||
            (!beforeGlyph && afterGlyph)
        ) {
            kind = 'added';
        } else if (
            bucket.wholeOp?.op === 'remove' ||
            (beforeGlyph && !afterGlyph)
        ) {
            kind = 'removed';
        }

        const beforeLayers = mapLayersById(beforeGlyph);
        const afterLayers = mapLayersById(afterGlyph);
        const allLayerIds = new Set([
            ...beforeLayers.keys(),
            ...afterLayers.keys()
        ]);
        const changedEntries: Array<{
            lid: string;
            bl: Record<string, unknown> | null;
            al: Record<string, unknown> | null;
            stationId: string | null;
            drawingKind: FontDiffDrawingKind;
        }> = [];
        for (const lid of allLayerIds) {
            const bl = beforeLayers.get(lid) ?? null;
            const al = afterLayers.get(lid) ?? null;
            const normBl = normalizeLayerForComparison(bl, true);
            const normAl = normalizeLayerForComparison(al, false);
            if (normBl && normAl && isDeepEqual(normBl, normAl)) continue;
            const stationId = extractStationId(al) ?? extractStationId(bl);
            const refLayer = al ?? bl;
            const isBackground = refLayer?.is_background === true;
            const masterType = isPlainObject(refLayer?.master)
                ? refLayer!.master.type
                : null;
            const drawingKind: FontDiffDrawingKind = isBackground
                ? 'background'
                : stationId !== null &&
                    (lid === stationId || masterType === 'DefaultForMaster')
                  ? 'station'
                  : masterType === 'FreeFloating' || stationId === null
                    ? 'free'
                    : 'copy';
            changedEntries.push({
                lid,
                bl,
                al,
                stationId,
                drawingKind
            });
        }

        const changedProps = Array.from(bucket.properties).filter(
            (prop) => !(renamedFrom && prop === 'name')
        );
        const propertyChanges = collectGlyphPropertyChanges(
            beforeGlyph,
            afterGlyph,
            changedProps
        );

        // Skip glyphs whose only change was renaming or updating component references to renamed glyphs.
        if (changedEntries.length === 0 && propertyChanges.length === 0) {
            if (renamedFrom || renamedOldToNew.size > 0) {
                continue;
            }
        }

        // Sort ALL station-bound default drawings FIRST (in font station order),
        // then copies / free drawings, then background drawings.
        const kindRank = (k: FontDiffDrawingKind): number =>
            k === 'station' ? 0 : k === 'copy' ? 1 : k === 'free' ? 2 : 3;
        changedEntries.sort((a, b) => {
            const rankDiff = kindRank(a.drawingKind) - kindRank(b.drawingKind);
            if (rankDiff !== 0) return rankDiff;
            const ordA =
                a.stationId != null
                    ? (stationOrder.get(a.stationId) ?? Number.MAX_SAFE_INTEGER)
                    : Number.MAX_SAFE_INTEGER;
            const ordB =
                b.stationId != null
                    ? (stationOrder.get(b.stationId) ?? Number.MAX_SAFE_INTEGER)
                    : Number.MAX_SAFE_INTEGER;
            if (ordA !== ordB) return ordA - ordB;
            return a.lid.localeCompare(b.lid);
        });

        const drawings: FontDiffDrawingSnapshot[] = changedEntries.map(
            ({ lid, bl, al, stationId, drawingKind }) => {
                const dKind: FontDiffItemKind = !bl
                    ? 'added'
                    : !al
                      ? 'removed'
                      : 'modified';
                return {
                    drawingId: lid,
                    stationId,
                    stationName: formatDrawingTabLabel(
                        al ?? bl,
                        lid,
                        stationId,
                        drawingKind
                    ),
                    drawingKind,
                    kind: dKind,
                    beforeWidth: extractDrawingNumber(bl, 'width'),
                    afterWidth: extractDrawingNumber(al, 'width'),
                    beforeShapes: options?.deferShapes
                        ? []
                        : resolveRenderableShapes(beforeHandle, bl, stationId),
                    afterShapes: options?.deferShapes
                        ? []
                        : resolveRenderableShapes(afterHandle, al, stationId),
                    beforeAnchors: extractDrawingArray(bl, 'anchors'),
                    afterAnchors: extractDrawingArray(al, 'anchors'),
                    changedFields: classifyDrawingChanges(bl, al),
                    metadataChanges: collectDrawingMetadataChanges(bl, al)
                };
            }
        );

        if (kind === 'added') glyphsAdded += 1;
        else if (kind === 'removed') glyphsRemoved += 1;
        else glyphsModified += 1;

        glyphs.push({
            id: `glyph:${name}`,
            name,
            beforeName: renamedFrom ?? undefined,
            kind,
            drawings,
            changedProperties: changedProps,
            propertyChanges,
            operationIndices: bucket.opIndices
        });
    }

    glyphs.sort((a, b) => a.name.localeCompare(b.name));

    return {
        isEmpty: false,
        metrics,
        defaultStationId,
        stations,
        renames,
        summary: {
            totalOperations: operations.length,
            stationsChanged: stations.length,
            glyphsAdded,
            glyphsModified,
            glyphsRemoved,
            glyphsRenamed: renames.length,
            kerningChanged: kerning.length,
            featuresChanged: features.length,
            fontInfoChanged: fontInfo.length
        },
        glyphs,
        kerning,
        features,
        fontInfo,
        operations
    };
}

export function formatFontDiffBriefSummary(diff: FontDiff): string {
    if (diff.isEmpty) return 'No font changes';
    const parts: string[] = [];
    const stationsChanged =
        diff.summary.stationsChanged ?? diff.stations?.length ?? 0;
    if (stationsChanged > 0) {
        parts.push(
            `${stationsChanged} ${stationsChanged === 1 ? 'station' : 'stations'}`
        );
    }
    const renamed = diff.summary.glyphsRenamed ?? diff.renames?.length ?? 0;
    if (renamed > 0) {
        parts.push(`${renamed} renamed`);
    }
    const totalGlyphs =
        diff.summary.glyphsAdded +
        diff.summary.glyphsModified +
        diff.summary.glyphsRemoved;
    if (totalGlyphs > 0) {
        parts.push(`${totalGlyphs} ${totalGlyphs === 1 ? 'glyph' : 'glyphs'}`);
    }
    if (diff.summary.kerningChanged > 0) {
        parts.push(
            `${diff.summary.kerningChanged} kerning ${diff.summary.kerningChanged === 1 ? 'change' : 'changes'}`
        );
    }
    if (diff.summary.featuresChanged > 0) {
        parts.push(
            `${diff.summary.featuresChanged} ${diff.summary.featuresChanged === 1 ? 'feature' : 'features'}`
        );
    }
    if (diff.summary.fontInfoChanged > 0) {
        parts.push(
            `${diff.summary.fontInfoChanged} font info ${diff.summary.fontInfoChanged === 1 ? 'field' : 'fields'}`
        );
    }
    return parts.length > 0
        ? parts.join(', ')
        : `${diff.summary.totalOperations} changes`;
}

/**
 * Lazily populate `beforeShapes` and `afterShapes` for one drawing snapshot
 * when `computeFontDiff(..., { deferShapes: true })` was used.
 */
export function resolveDrawingShapesOnDemand(
    beforeHandle: number,
    afterHandle: number,
    glyph: FontDiffGlyphItem,
    drawing: FontDiffDrawingSnapshot
): void {
    if (drawing.beforeShapes.length > 0 || drawing.afterShapes.length > 0) {
        return;
    }
    const prevNameCache = activeGlyphNameIndexCache;
    const prevRecCache = activeGlyphRecordCache;
    activeGlyphNameIndexCache = new Map();
    activeGlyphRecordCache = new Map();
    try {
        const beforeGlyph = readGlyphRecordByName(
            beforeHandle,
            glyph.beforeName ?? glyph.name
        );
        const afterGlyph = readGlyphRecordByName(afterHandle, glyph.name);
        const bl = mapLayersById(beforeGlyph).get(drawing.drawingId) ?? null;
        const al = mapLayersById(afterGlyph).get(drawing.drawingId) ?? null;
        if (bl) {
            drawing.beforeShapes = resolveRenderableShapes(
                beforeHandle,
                bl,
                drawing.stationId
            );
        }
        if (al) {
            drawing.afterShapes = resolveRenderableShapes(
                afterHandle,
                al,
                drawing.stationId
            );
        }
    } finally {
        activeGlyphNameIndexCache = prevNameCache;
        activeGlyphRecordCache = prevRecCache;
    }
}
