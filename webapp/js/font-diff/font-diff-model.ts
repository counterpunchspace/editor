import { isDeepEqual } from '../babelfont-model';
import {
    createSyntheticOperationsFromRustDocHandles,
    type SyntheticChangeOperation
} from '../python-post-execution';
import type { Babelfont } from '../babelfont';
import { userspaceToDesignspace, type UserspaceLocation } from '../locations';
import { createRustDocRootView, getRustDocBackend } from '../rust-doc-store';
import { isPlainObject } from '../yjs-prelim';

export type FontDiffItemKind = 'added' | 'modified' | 'removed';

export interface FontDiffDrawingSnapshot {
    drawingId: string;
    stationId: string | null;
    stationName: string | null;
    kind: FontDiffItemKind;
    beforeWidth: number | null;
    afterWidth: number | null;
    beforeShapes: unknown[];
    afterShapes: unknown[];
    beforeAnchors: unknown[];
    afterAnchors: unknown[];
    changedFields: string[];
}

export interface FontDiffGlyphItem {
    id: string;
    name: string;
    kind: FontDiffItemKind;
    drawings: FontDiffDrawingSnapshot[];
    changedProperties: string[];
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

export interface FontDiffSummaryCounts {
    totalOperations: number;
    glyphsAdded: number;
    glyphsModified: number;
    glyphsRemoved: number;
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
    glyphs: FontDiffGlyphItem[];
    kerning: FontDiffKerningItem[];
    features: FontDiffFeatureItem[];
    fontInfo: FontDiffPropertyItem[];
    operations: SyntheticChangeOperation[];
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

function readGlyphRecordByName(
    handle: number,
    glyphName: string
): Record<string, unknown> | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_glyph_names_json === 'function') {
        try {
            const rawNames = backend.doc_glyph_names_json(handle);
            if (typeof rawNames === 'string') {
                const names = JSON.parse(rawNames) as unknown[];
                const idx = names.indexOf(glyphName);
                if (idx >= 0) {
                    const rec = readJsonPathFromHandle(handle, ['glyphs', idx]);
                    return isPlainObject(rec) ? rec : null;
                }
                return null;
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
    afterHandle: number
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

    if (operations.length === 0) {
        return {
            isEmpty: true,
            summary: {
                totalOperations: 0,
                glyphsAdded: 0,
                glyphsModified: 0,
                glyphsRemoved: 0,
                kerningChanged: 0,
                featuresChanged: 0,
                fontInfoChanged: 0
            },
            glyphs: [],
            kerning: [],
            features: [],
            fontInfo: [],
            operations: []
        };
    }

    const stationNames = new Map<string, string>([
        ...readStationNameMap(beforeHandle),
        ...readStationNameMap(afterHandle)
    ]);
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
            let nonKerningChanged =
                beforeMasters.length !== afterMasters.length;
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
                        nonKerningChanged = true;
                    }
                } else {
                    nonKerningChanged = true;
                }
            }
            if (nonKerningChanged) {
                fontInfo.push({
                    id: `info:masters`,
                    kind: opKind(op),
                    label: 'Stations',
                    path,
                    beforeValue: op.oldValue,
                    afterValue: op.newValue,
                    operationIndices: [index]
                });
            }
            return;
        }

        if (head === 'features') {
            const sectionRaw = path[1];
            const section: 'features' | 'classes' | 'prefixes' =
                sectionRaw === 'classes'
                    ? 'classes'
                    : sectionRaw === 'prefixes'
                      ? 'prefixes'
                      : 'features';
            let tag = path.slice(2).join('.') || section;
            if (section === 'features' && typeof path[2] === 'number') {
                const afterFeats = readJsonPathFromHandle(afterHandle, [
                    'features',
                    'features',
                    path[2]
                ]);
                const beforeFeats = readJsonPathFromHandle(beforeHandle, [
                    'features',
                    'features',
                    path[2]
                ]);
                const tuple = Array.isArray(afterFeats)
                    ? afterFeats
                    : Array.isArray(beforeFeats)
                      ? beforeFeats
                      : null;
                if (tuple && typeof tuple[0] === 'string') {
                    tag = tuple[0];
                }
            }
            features.push({
                id: `feat:${section}:${tag}:${index}`,
                kind: opKind(op),
                section,
                tag,
                beforeCode: extractFeatureCode(op.oldValue),
                afterCode: extractFeatureCode(op.newValue),
                operationIndices: [index]
            });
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

    const glyphs: FontDiffGlyphItem[] = [];
    let glyphsAdded = 0;
    let glyphsModified = 0;
    let glyphsRemoved = 0;

    for (const [name, bucket] of glyphOpsByName.entries()) {
        const beforeGlyph = readGlyphRecordByName(beforeHandle, name);
        const afterGlyph = readGlyphRecordByName(afterHandle, name);
        let kind: FontDiffItemKind = 'modified';
        if (bucket.wholeOp?.op === 'add' || (!beforeGlyph && afterGlyph)) {
            kind = 'added';
            glyphsAdded += 1;
        } else if (
            bucket.wholeOp?.op === 'remove' ||
            (beforeGlyph && !afterGlyph)
        ) {
            kind = 'removed';
            glyphsRemoved += 1;
        } else {
            glyphsModified += 1;
        }

        const beforeLayers = mapLayersById(beforeGlyph);
        const afterLayers = mapLayersById(afterGlyph);
        const allLayerIds = new Set([
            ...beforeLayers.keys(),
            ...afterLayers.keys()
        ]);
        const drawings: FontDiffDrawingSnapshot[] = [];
        for (const lid of allLayerIds) {
            const bl = beforeLayers.get(lid) ?? null;
            const al = afterLayers.get(lid) ?? null;
            if (bl && al && isDeepEqual(bl, al)) continue;
            const dKind: FontDiffItemKind = !bl
                ? 'added'
                : !al
                  ? 'removed'
                  : 'modified';
            const stationId = extractStationId(al) ?? extractStationId(bl);
            drawings.push({
                drawingId: lid,
                stationId,
                stationName: stationId
                    ? (stationNames.get(stationId) ?? stationId)
                    : null,
                kind: dKind,
                beforeWidth: extractDrawingNumber(bl, 'width'),
                afterWidth: extractDrawingNumber(al, 'width'),
                beforeShapes: resolveRenderableShapes(
                    beforeHandle,
                    bl,
                    stationId
                ),
                afterShapes: resolveRenderableShapes(
                    afterHandle,
                    al,
                    stationId
                ),
                beforeAnchors: extractDrawingArray(bl, 'anchors'),
                afterAnchors: extractDrawingArray(al, 'anchors'),
                changedFields: classifyDrawingChanges(bl, al)
            });
        }

        if (defaultStationId) {
            const isDefault = (d: FontDiffDrawingSnapshot) =>
                d.stationId === defaultStationId &&
                d.drawingId === defaultStationId;
            const isAtDefault = (d: FontDiffDrawingSnapshot) =>
                d.stationId === defaultStationId;
            drawings.sort(
                (a, b) =>
                    Number(isDefault(b)) - Number(isDefault(a)) ||
                    Number(isAtDefault(b)) - Number(isAtDefault(a))
            );
        }

        glyphs.push({
            id: `glyph:${name}`,
            name,
            kind,
            drawings,
            changedProperties: Array.from(bucket.properties),
            operationIndices: bucket.opIndices
        });
    }

    glyphs.sort((a, b) => a.name.localeCompare(b.name));

    return {
        isEmpty: false,
        metrics,
        defaultStationId,
        summary: {
            totalOperations: operations.length,
            glyphsAdded,
            glyphsModified,
            glyphsRemoved,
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
