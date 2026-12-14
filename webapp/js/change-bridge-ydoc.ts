/**
 * Y.Doc ↔ JSON synchronization bridge (thin TS wrapper over `counterpunch-core`).
 */

import * as Y from './rust-yrs';
import { getRustDocBackend } from './rust-doc-store';
import { ensureCoreHasGlyphsMapV1 } from './rust-yrs';
import { isDeepEqual } from './babelfont-model';
import {
    omitRestingDrawingRuntimeKeys,
    RESTING_DRAWING_IDENTITY_KEYS,
    RESTING_DRAWING_RUNTIME_KEYS,
    RestingDrawingWriteError,
    toRestingComponentTransform,
    toRestingDrawingJson
} from './resting-drawing-json';
import { recordCollabTrace } from './collab-trace';
import {
    isPlainObject,
    isYArray,
    isYMap,
    yArrayToArray,
    yMapForEach,
    yMapGet,
    yMapHas,
    yMapKeys,
    yMapSize
} from './yjs-prelim';

export const GEOMETRY_TOPOLOGY_VERSION = 1;
export const DRAWING_GEOMETRY_TOPOLOGY_KEY = 'geometryTopology';
export const DRAWING_NODE_POSITIONS_KEY = 'nodePositionsById';
export const DRAWING_SHAPE_DATA_KEY = 'shapeDataById';
export const DRAWING_FORMAT_SPECIFIC_KEY = 'format_specific';

export const INDEXED_MAP_KEYS: Record<string, { byId: string; order: string }> =
    {
        anchors: { byId: 'anchorsById', order: 'anchorOrder' },
        guides: { byId: 'guidesById', order: 'guideOrder' },
        features: { byId: 'featuresById', order: 'featureOrder' }
    };

export const YMAP_INFRASTRUCTURE_KEYS = new Set([
    'kind',
    'anchorsById',
    'anchorOrder',
    'guidesById',
    'guideOrder',
    'featuresById',
    'featureOrder',
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_NODE_POSITIONS_KEY,
    DRAWING_SHAPE_DATA_KEY
]);

const IDENTITY_KEYS = new Set<string>(RESTING_DRAWING_IDENTITY_KEYS);
const RUNTIME_KEYS = new Set<string>(RESTING_DRAWING_RUNTIME_KEYS);

export type PathGeometryShape = {
    id: string;
    k: 'P';
    c: boolean;
    n: string[];
    t: string[];
    s: boolean[];
};
export type ComponentGeometryShape = { id: string; k: 'C' };
export type GeometryShape = PathGeometryShape | ComponentGeometryShape;
export type GeometryTopology = {
    v: number;
    g: number;
    shapes: GeometryShape[];
};

export class DrawingGeometryIntegrityError extends TypeError {
    constructor(message: string) {
        super(message);
        this.name = 'DrawingGeometryIntegrityError';
    }
}

export class MissingDrawingError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MissingDrawingError';
    }
}

export function isYTypeNewInCurrentTransaction(
    type: Y.Map<unknown> | Y.Array<unknown>
): boolean {
    const doc = type.doc;
    return (
        !doc ||
        (doc._currentTxnId > 0 && type._createdInTxnId === doc._currentTxnId)
    );
}

export function recordLateDrawingChildMap(
    drawingMap: Y.Map<unknown>,
    key: string
): void {
    if (isYTypeNewInCurrentTransaction(drawingMap)) return;
    const glyphMap = drawingMap.parent?.parent;
    const glyphName =
        glyphMap instanceof Y.Map ? yMapGet(glyphMap, 'name') : undefined;
    const drawingId = drawingMap._item?.parentSub;
    recordCollabTrace(
        'drawing-child-map-created-late',
        typeof glyphName === 'string' ? [glyphName] : [],
        { drawing: typeof drawingId === 'string' ? drawingId : null, key }
    );
}

export function generateStableId(): string {
    if (
        typeof crypto !== 'undefined' &&
        typeof crypto.randomUUID === 'function'
    ) {
        return crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function rethrowRustError(err: unknown, context = 'Y.Doc write'): never {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('RESTING_WRITE:'))
        throw new RestingDrawingWriteError(msg.slice(14), context);
    if (msg.startsWith('MISSING_DRAWING:'))
        throw new MissingDrawingError(msg.slice(16));
    if (msg.startsWith('INTEGRITY:'))
        throw new DrawingGeometryIntegrityError(msg.slice(10));
    if (msg.startsWith('TYPE:')) throw new TypeError(msg.slice(5));
    throw err instanceof Error ? err : new Error(msg);
}

function parseReadResult(raw: string): unknown {
    const parsed = JSON.parse(raw) as unknown;
    if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as Record<string, unknown>).__ydocReadEnvelope === true
    ) {
        const env = parsed as {
            v: unknown;
            t: Array<{
                glyphs: string[];
                order: string;
                deleted: string[];
                repeated: string[];
            }>;
        };
        for (const tr of env.t) {
            recordCollabTrace('keyed-pair-order-skipped', tr.glyphs, {
                order: tr.order,
                deleted: tr.deleted,
                repeated: tr.repeated
            });
        }
        return env.v;
    }
    return parsed;
}

function isDrawingYMap(map: Y.Map<unknown>): boolean {
    if (
        map._item?.parentSub &&
        map.parent instanceof Y.Map &&
        map.parent._item?.parentSub === 'layers'
    )
        return true;
    return (
        geometryHasNormalizedStorage(map) ||
        yMapHas(map, 'anchorsById') ||
        yMapHas(map, 'guidesById')
    );
}

function drawingGlyphName(drawingMap: Y.Map<unknown>): string | undefined {
    const glyphMap = drawingMap.parent?.parent;
    const name = glyphMap instanceof Y.Map ? yMapGet(glyphMap, 'name') : null;
    return typeof name === 'string' ? name : undefined;
}

function locateDrawingMap(
    root: Y.Map<unknown>,
    path: (string | number)[]
): Y.Map<unknown> | null {
    if (path.length >= 4 && path[0] === 'glyphs' && path[2] === 'layers') {
        const glyphs = root.get('glyphs');
        const glyph = isYMap(glyphs) ? glyphs.get(String(path[1])) : null;
        const layers = isYMap(glyph) ? glyph.get('layers') : null;
        const d = isYMap(layers) ? layers.get(String(path[3])) : null;
        return isYMap(d) ? d : null;
    }
    if (path.length >= 2 && path[0] === 'layers') {
        const layers = root.get('layers');
        const d = isYMap(layers) ? layers.get(String(path[1])) : null;
        return isYMap(d) ? d : null;
    }
    return null;
}

function runDocTxn<T>(doc: Y.Doc, fn: () => T, context = 'Y.Doc write'): T {
    let out!: T;
    try {
        doc.transact(() => {
            out = fn();
        });
        return out;
    } catch (err) {
        rethrowRustError(err, context);
    }
}

function recordTidiedOrderTrace(owner: Y.Map<unknown>, arrayKey: string): void {
    const mapping = INDEXED_MAP_KEYS[arrayKey];
    if (!mapping) return;
    const byId = owner.get(mapping.byId);
    const order = owner.get(mapping.order);
    if (!isYMap(byId) || !isYArray(order)) return;
    const seen = new Set<string>();
    const deleted: string[] = [];
    const repeated: string[] = [];
    for (const raw of yArrayToArray(order)) {
        if (typeof raw !== 'string') return;
        if (seen.has(raw)) {
            repeated.push(raw);
            continue;
        }
        seen.add(raw);
        if (yMapGet(byId, raw) === undefined) deleted.push(raw);
    }
    if (deleted.length > 0 || repeated.length > 0) {
        const g = drawingGlyphName(owner);
        recordCollabTrace('keyed-pair-order-tidied', g ? [g] : [], {
            order: mapping.order,
            deleted,
            repeated
        });
    }
}

// ── Normalized Drawing Geometry ──────────────────────────────────────

export function encodePackedXY(x: unknown, y: unknown): string {
    const nx = Number(x),
        ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny))
        throw new TypeError('Node coordinates must be finite numbers.');
    return `${nx} ${ny}`;
}

export function decodePackedXY(packed: unknown): { x: number; y: number } {
    if (typeof packed !== 'string')
        throw new TypeError('Packed node position must be a string.');
    const parts = packed.split(' ');
    if (parts.length !== 2)
        throw new TypeError('Packed node position must be "x y".');
    const x = Number(parts[0]),
        y = Number(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y))
        throw new TypeError('Packed node position must be finite.');
    return { x, y };
}

export function encodeGeometryTopology(topology: GeometryTopology): string {
    try {
        return getRustDocBackend().ydoc_encode_geometry_topology!(
            JSON.stringify(topology)
        );
    } catch (err) {
        throw new TypeError(err instanceof Error ? err.message : String(err));
    }
}

export function decodeGeometryTopology(raw: unknown): GeometryTopology {
    if (typeof raw !== 'string')
        throw new TypeError('geometryTopology must be a JSON string.');
    try {
        return JSON.parse(
            getRustDocBackend().ydoc_decode_geometry_topology!(raw)
        ) as GeometryTopology;
    } catch (err) {
        throw new TypeError(err instanceof Error ? err.message : String(err));
    }
}

function ensureInputShapeIds(shapes: unknown[]): void {
    for (const raw of shapes) {
        if (!isPlainObject(raw)) continue;
        if (typeof raw.id !== 'string' || !raw.id) raw.id = generateStableId();
        if (Array.isArray(raw.nodes)) {
            for (const n of raw.nodes) {
                if (isPlainObject(n) && (typeof n.id !== 'string' || !n.id))
                    n.id = generateStableId();
            }
        }
    }
}

export function splitShapesForYDoc(shapes: unknown[]): {
    topology: GeometryTopology;
    positions: Record<string, string>;
    shapeData: Record<string, Record<string, unknown>>;
} {
    ensureInputShapeIds(shapes);
    try {
        return JSON.parse(
            getRustDocBackend().ydoc_split_shapes_for_ydoc!(
                JSON.stringify(shapes)
            )
        );
    } catch (err) {
        rethrowRustError(err);
    }
}

export function reconstructShapesFromGeometry(
    topology: GeometryTopology,
    positions: Record<string, unknown>,
    shapeData: Record<string, unknown>
): Record<string, unknown>[] {
    try {
        return JSON.parse(
            getRustDocBackend().ydoc_reconstruct_shapes_from_geometry!(
                JSON.stringify(topology),
                JSON.stringify(positions ?? {}),
                JSON.stringify(shapeData ?? {})
            )
        );
    } catch (err) {
        rethrowRustError(err);
    }
}

function requireChildMap(
    drawingMap: Y.Map<unknown>,
    key: string
): Y.Map<unknown> {
    const child = yMapGet(drawingMap, key);
    if (!isYMap(child)) {
        throw new DrawingGeometryIntegrityError(
            child === undefined
                ? `The drawing’s geometry has no ${key} map.`
                : `The drawing’s ${key} is not a map.`
        );
    }
    return child;
}

export function writeDrawingGeometry(
    drawingMap: Y.Map<unknown>,
    shapes: unknown[],
    toY: (value: unknown) => unknown = (v) => v,
    _replaceMap?: (
        targetMap: Y.Map<unknown>,
        nextRecord: Record<string, unknown>
    ) => void
): void {
    ensureInputShapeIds(shapes);
    if (drawingMap.doc && drawingMap.rustRefId > 0) {
        runDocTxn(drawingMap.doc, () => {
            if (!yMapHas(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY)) {
                for (const key of [
                    DRAWING_NODE_POSITIONS_KEY,
                    DRAWING_SHAPE_DATA_KEY
                ]) {
                    if (!isYMap(yMapGet(drawingMap, key)))
                        recordLateDrawingChildMap(drawingMap, key);
                }
            }
            getRustDocBackend().yrs_map_write_drawing_geometry!(
                drawingMap.doc!.handle,
                drawingMap.rustRefId,
                JSON.stringify(shapes)
            );
        });
        return;
    }
    const { topology, positions, shapeData } = splitShapesForYDoc(shapes);
    const prevRaw = yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY);
    const prev = prevRaw !== undefined ? decodeGeometryTopology(prevRaw) : null;
    topology.g = (prev?.g ?? 0) + 1;
    drawingMap.set(
        DRAWING_GEOMETRY_TOPOLOGY_KEY,
        encodeGeometryTopology(topology)
    );
    const ensurePrelim = (key: string): Y.Map<unknown> => {
        const cur = yMapGet(drawingMap, key);
        if (isYMap(cur)) return cur;
        if (prev)
            throw new DrawingGeometryIntegrityError(
                `The drawing’s geometry has no ${key} map.`
            );
        const m = new Y.Map<unknown>();
        drawingMap.set(key, m);
        return m;
    };
    const posMap = ensurePrelim(DRAWING_NODE_POSITIONS_KEY);
    for (const [k, v] of Object.entries(positions))
        if (yMapGet(posMap, k) !== v) posMap.set(k, v);
    const sdMap = ensurePrelim(DRAWING_SHAPE_DATA_KEY);
    for (const [k, v] of Object.entries(shapeData)) sdMap.set(k, toY(v));
}

export function assertDrawingGeometryComplete(
    drawingMap: Y.Map<unknown>
): void {
    if (drawingMap.doc && drawingMap.rustRefId > 0) {
        try {
            getRustDocBackend().yrs_map_assert_drawing_geometry_complete!(
                drawingMap.doc.handle,
                drawingMap.rustRefId
            );
        } catch (err) {
            rethrowRustError(err);
        }
        return;
    }
    if (!yMapHas(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY)) return;
    reconstructShapesFromGeometry(
        decodeGeometryTopology(
            yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        ),
        requireChildMap(drawingMap, DRAWING_NODE_POSITIONS_KEY).toJSON(),
        requireChildMap(drawingMap, DRAWING_SHAPE_DATA_KEY).toJSON()
    );
}

export function readDrawingGeometry(
    drawingMap: Y.Map<unknown>
): Record<string, unknown>[] | null {
    if (drawingMap.doc && drawingMap.rustRefId > 0) {
        try {
            const raw = getRustDocBackend().yrs_map_read_drawing_geometry!(
                drawingMap.doc.handle,
                drawingMap.rustRefId
            );
            return raw == null ? null : JSON.parse(raw);
        } catch (err) {
            rethrowRustError(err);
        }
    }
    const rawTopo = yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY);
    if (rawTopo === undefined) return null;
    return reconstructShapesFromGeometry(
        decodeGeometryTopology(rawTopo),
        requireChildMap(drawingMap, DRAWING_NODE_POSITIONS_KEY).toJSON(),
        requireChildMap(drawingMap, DRAWING_SHAPE_DATA_KEY).toJSON()
    );
}

export function writeNodePosition(
    drawingMap: Y.Map<unknown>,
    nodeId: string,
    x: number,
    y: number
): void {
    const posMap = requireChildMap(drawingMap, DRAWING_NODE_POSITIONS_KEY);
    const packed = encodePackedXY(x, y);
    if (yMapGet(posMap, nodeId) !== packed) posMap.set(nodeId, packed);
}

export function geometryHasNormalizedStorage(
    drawingMap: Y.Map<unknown>
): boolean {
    return yMapHas(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY);
}

export function getDrawingTopology(
    drawingMap: Y.Map<unknown>
): GeometryTopology {
    return decodeGeometryTopology(
        yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY)
    );
}

export function topologyEqualsForNodes(
    previousNodes: unknown[],
    nextNodes: unknown[]
): boolean {
    if (previousNodes.length !== nextNodes.length) return false;
    return previousNodes.every((node, i) => {
        const p = isPlainObject(node) ? node : null;
        const n = isPlainObject(nextNodes[i]) ? nextNodes[i] : null;
        return Boolean(
            p &&
            n &&
            p.id === n.id &&
            typeof n.nodetype === 'string' &&
            p.nodetype === n.nodetype &&
            (p.smooth === true) === (n.smooth === true)
        );
    });
}

// ── Value normalization & JSON → Y.Doc ───────────────────────────────

export function normalizeValueForYDocWrite(value: unknown): unknown {
    if (!isPlainObject(value)) return value;
    const record = omitRestingDrawingRuntimeKeys(
        value as Record<string, unknown>
    );
    if ('Path' in record || 'Component' in record)
        throw new TypeError(
            'Wrapped shapes are not allowed before writing to Y.Doc.'
        );
    if ('nodes' in record) {
        if (!Array.isArray(record.nodes))
            throw new TypeError('Y.Doc path nodes must be arrays.');
        if (typeof record.closed !== 'boolean')
            throw new TypeError('Y.Doc paths must have a boolean closed flag.');
        return record;
    }
    if ('reference' in record) {
        const { tcenter: _tc, ...rest } = record;
        return {
            ...rest,
            transform: toRestingComponentTransform(record.transform)
        };
    }
    return record;
}

export function drawingToYMap(
    drawingData: Record<string, unknown>
): Y.Map<unknown> {
    const map = new Y.Map<unknown>();
    const clean = toRestingDrawingJson(drawingData, { context: 'Y.Doc write' });
    for (const [k, v] of Object.entries(clean)) {
        if (
            k !== 'shapes' &&
            k !== 'anchors' &&
            k !== 'guides' &&
            k !== DRAWING_FORMAT_SPECIFIC_KEY
        )
            map.set(k, toYType(v));
    }
    const fsVal = clean[DRAWING_FORMAT_SPECIFIC_KEY];
    const fsMap = new Y.Map<unknown>();
    if (fsVal !== undefined && fsVal !== null) {
        if (!isPlainObject(fsVal))
            throw new RestingDrawingWriteError(
                'drawing format_specific is not a plain object',
                'Y.Doc write'
            );
        for (const [k, v] of Object.entries(fsVal)) fsMap.set(k, toYType(v));
    }
    map.set(DRAWING_FORMAT_SPECIFIC_KEY, fsMap);
    writeDrawingGeometry(
        map,
        Array.isArray(clean.shapes) ? clean.shapes : [],
        toYType
    );
    for (const arrayKey of ['anchors', 'guides'] as const) {
        const { byId: bKey, order: oKey } = INDEXED_MAP_KEYS[arrayKey]!;
        const byId = new Y.Map<unknown>(),
            order = new Y.Array<unknown>(),
            seen = new Set<string>();
        if (Array.isArray(clean[arrayKey])) {
            for (const item of clean[arrayKey] as unknown[]) {
                if (!isPlainObject(item))
                    throw new RestingDrawingWriteError(
                        `an entry of ${arrayKey} is not a plain object`,
                        'Y.Doc write'
                    );
                const id =
                    typeof item.id === 'string' && item.id
                        ? item.id
                        : generateStableId();
                if (seen.has(id))
                    throw new RestingDrawingWriteError(
                        `${arrayKey} entry “${id}” appears twice`,
                        'Y.Doc write'
                    );
                seen.add(id);
                item.id = id;
                byId.set(id, toYType(item));
                order.push([id]);
            }
        }
        map.set(bKey, byId);
        map.set(oKey, order);
    }
    return map;
}

export function writeDrawingFormatSpecific(
    drawingMap: Y.Map<unknown>,
    value: unknown
): void {
    if (value !== undefined && value !== null && !isPlainObject(value)) {
        throw new RestingDrawingWriteError(
            'drawing format_specific is not a plain object',
            'Y.Doc write'
        );
    }
    if (drawingMap.doc && drawingMap.rustRefId > 0) {
        const created = runDocTxn(drawingMap.doc, () =>
            getRustDocBackend().yrs_map_write_drawing_format_specific!(
                drawingMap.doc!.handle,
                drawingMap.rustRefId,
                value == null ? '' : JSON.stringify(value)
            )
        );
        if (created)
            recordLateDrawingChildMap(drawingMap, DRAWING_FORMAT_SPECIFIC_KEY);
        return;
    }
    const fsMap = new Y.Map<unknown>();
    if (isPlainObject(value))
        for (const [k, v] of Object.entries(value)) fsMap.set(k, toYType(v));
    drawingMap.set(DRAWING_FORMAT_SPECIFIC_KEY, fsMap);
}

export function ensureGlyphDrawingsMap(
    glyphMap: Y.Map<unknown>
): Y.Map<unknown> {
    const existing = glyphMap.get('layers');
    if (isYMap(existing)) return existing;
    const g = yMapGet(glyphMap, 'name');
    const label = typeof g === 'string' ? ` of “${g}”` : '';
    throw new MissingDrawingError(
        existing === undefined
            ? `The drawings${label} are missing from the document. Drawings are only created together with their glyph.`
            : `The drawings${label} are not stored as a map keyed by drawing id.`
    );
}

export function createGlyphDrawingsMap(
    glyphMap: Y.Map<unknown>
): Y.Map<unknown> {
    if (glyphMap.get('layers') !== undefined) {
        throw new MissingDrawingError(
            'This glyph already has drawings; they are created only once, with the glyph.'
        );
    }
    const drawings = new Y.Map<unknown>();
    glyphMap.set('layers', drawings);
    if (glyphMap.get('layerOrder') === undefined)
        glyphMap.set('layerOrder', new Y.Array<unknown>());
    return drawings;
}

export function applyDrawingDelta(
    fontMap: Y.Map<unknown>,
    glyphName: string,
    drawingId: string,
    drawingData: Record<string, unknown>
): void {
    const glyphsMap = fontMap.get('glyphs');
    const glyphMap = isYMap(glyphsMap)
        ? glyphsMap.get(glyphName)
        : fontMap.get('layers') !== undefined ||
            fontMap.get('name') === glyphName
          ? fontMap
          : null;
    if (!isYMap(glyphMap)) {
        throw new MissingDrawingError(
            `Glyph “${glyphName}” is missing from the document; its drawing “${drawingId}” cannot be written.`
        );
    }
    const drawings = ensureGlyphDrawingsMap(glyphMap);
    const drawingMap = drawings.get(drawingId);
    if (!isYMap(drawingMap)) {
        if (drawingData.id !== undefined && drawingData.id !== drawingId) {
            throw new RestingDrawingWriteError(
                `drawing id “${String(drawingData.id)}” does not match its key “${drawingId}”`,
                'Y.Doc write'
            );
        }
        drawings.set(drawingId, drawingToYMap(drawingData));
        return;
    }
    const sanitized = toRestingDrawingJson(drawingData, {
        existing: { is_background: drawingMap.get('is_background') },
        mode: 'delta',
        context: 'Y.Doc write'
    });
    if (sanitized.id !== undefined && sanitized.id !== drawingId) {
        throw new RestingDrawingWriteError(
            `drawing id “${String(sanitized.id)}” does not match its key “${drawingId}”`,
            'Y.Doc write'
        );
    }
    mergeDrawingDeltaIntoYMap(
        drawingMap,
        normalizeValueForYDocWrite(sanitized) as Record<string, unknown>
    );
}

export function mergeDrawingDeltaIntoYMap(
    drawingMap: Y.Map<unknown>,
    deltaRecord: Record<string, unknown>,
    _writeGenericEntry?: (
        targetMap: Y.Map<unknown>,
        key: string,
        value: unknown
    ) => void
): void {
    if (!drawingMap.doc || drawingMap.rustRefId <= 0) return;
    const late = runDocTxn(
        drawingMap.doc,
        () =>
            JSON.parse(
                getRustDocBackend().yrs_map_merge_drawing_delta!(
                    drawingMap.doc!.handle,
                    drawingMap.rustRefId,
                    JSON.stringify(deltaRecord)
                )
            ) as string[]
    );
    for (const key of late) recordLateDrawingChildMap(drawingMap, key);
}

export function buildDrawingDiffDeltaWithOldValues(
    drawingJson: Record<string, unknown>,
    baseDrawingJson: Record<string, unknown> | null | undefined,
    drawingId: string,
    cloneValue: <T>(value: T) => T,
    options?: {
        preserveOmittedFields?: boolean;
        includeOldValues?: boolean;
        isEqual?: (a: unknown, b: unknown) => boolean;
    }
): {
    delta: Record<string, unknown>;
    oldValues: Record<string, unknown>;
} | null {
    const delta: Record<string, unknown> = { id: drawingId };
    const oldValues: Record<string, unknown> = {};
    const incOld = options?.includeOldValues !== false;
    const eq = options?.isEqual ?? isDeepEqual;
    const isSkip = (k: string) =>
        RUNTIME_KEYS.has(k) || YMAP_INFRASTRUCTURE_KEYS.has(k);
    const isCol = (k: string) =>
        k === 'shapes' || k === 'anchors' || k === 'guides';
    let changed = false;
    for (const [k, v] of [
        ...Object.entries(drawingJson).filter(([k]) => !isCol(k)),
        ...Object.entries(drawingJson).filter(([k]) => isCol(k))
    ]) {
        if (isSkip(k)) continue;
        const base = baseDrawingJson?.[k];
        if (eq(v, base)) continue;
        delta[k] = cloneValue(v);
        if (incOld)
            oldValues[k] =
                base !== undefined
                    ? cloneValue(base)
                    : IDENTITY_KEYS.has(k)
                      ? undefined
                      : isCol(k)
                        ? []
                        : null;
        changed = true;
    }
    if (!options?.preserveOmittedFields) {
        for (const k of Object.keys(baseDrawingJson || {})) {
            if (
                k === 'id' ||
                isSkip(k) ||
                IDENTITY_KEYS.has(k) ||
                k in drawingJson
            )
                continue;
            const base = baseDrawingJson?.[k];
            if (isCol(k) && Array.isArray(base) && base.length === 0) continue;
            delta[k] = isCol(k) ? [] : null;
            if (incOld) oldValues[k] = cloneValue(base);
            changed = true;
        }
    }
    return changed ? { delta, oldValues } : null;
}

export function buildDrawingDiffDelta(
    drawingJson: Record<string, unknown>,
    baseDrawingJson: Record<string, unknown> | null | undefined,
    drawingId: string,
    cloneValue: <T>(value: T) => T
): Record<string, unknown> | null {
    return (
        buildDrawingDiffDeltaWithOldValues(
            drawingJson,
            baseDrawingJson,
            drawingId,
            cloneValue,
            { includeOldValues: false }
        )?.delta ?? null
    );
}

export function applyIndexedMapArray(
    drawingMap: Y.Map<unknown>,
    arrayKey: string,
    nextArray: unknown[]
): void {
    if (drawingMap.doc && drawingMap.rustRefId > 0) {
        recordTidiedOrderTrace(drawingMap, arrayKey);
        const late = runDocTxn(
            drawingMap.doc,
            () =>
                JSON.parse(
                    getRustDocBackend().yrs_map_apply_indexed_array!(
                        drawingMap.doc!.handle,
                        drawingMap.rustRefId,
                        arrayKey,
                        JSON.stringify(nextArray)
                    )
                ) as string[]
        );
        for (const key of late) recordLateDrawingChildMap(drawingMap, key);
        return;
    }
    const mapping = INDEXED_MAP_KEYS[arrayKey];
    if (!mapping) return;
    const byId = new Y.Map<unknown>(),
        order = new Y.Array<unknown>();
    for (const item of nextArray) {
        const rec =
            arrayKey === 'features' && Array.isArray(item)
                ? { id: generateStableId(), tag: item[0], code: item[1] }
                : isPlainObject(item)
                  ? {
                        ...item,
                        id:
                            typeof item.id === 'string' && item.id
                                ? item.id
                                : generateStableId()
                    }
                  : item;
        const id = isPlainObject(rec) ? String(rec.id) : generateStableId();
        byId.set(id, toYType(rec));
        order.push([id]);
    }
    drawingMap.set(mapping.byId, byId);
    drawingMap.set(mapping.order, order);
}

export function replaceYMapContents(
    targetMap: Y.Map<unknown>,
    nextRecord: Record<string, unknown>
): void {
    const norm = normalizeValueForYDocWrite(nextRecord) as Record<
        string,
        unknown
    >;
    if (targetMap.doc && targetMap.rustRefId > 0) {
        runDocTxn(targetMap.doc, () => {
            getRustDocBackend().yrs_map_replace_contents!(
                targetMap.doc!.handle,
                targetMap.rustRefId,
                JSON.stringify(norm)
            );
        });
        return;
    }
    for (const k of yMapKeys(targetMap))
        if (!(k in norm) && !YMAP_INFRASTRUCTURE_KEYS.has(k))
            targetMap.delete(k);
    for (const [k, v] of Object.entries(norm))
        if (v !== undefined) targetMap.set(k, toYType(v));
}

export function toYType(value: unknown): unknown {
    if (value instanceof Y.Map || value instanceof Y.Array)
        return toYType(fromYType(value));
    if (Array.isArray(value)) {
        const a = new Y.Array();
        a.push(value.map(toYType));
        return a;
    }
    if (isPlainObject(value)) {
        const norm = normalizeValueForYDocWrite(value) as Record<
            string,
            unknown
        >;
        if ('shapes' in norm && Array.isArray(norm.shapes))
            return drawingToYMap(norm);
        const map = new Y.Map();
        if ('nodetype' in norm) {
            for (const [k, v] of Object.entries(norm))
                if (k !== 'id' && v !== undefined) map.set(k, toYType(v));
            return map;
        }
        const isFeats =
            Array.isArray(norm.features) &&
            (norm.classes !== undefined || norm.prefixes !== undefined);
        for (const [k, v] of Object.entries(norm)) {
            if (v === undefined) continue;
            if (isFeats && k === 'features' && Array.isArray(v))
                applyIndexedMapArray(map, 'features', v);
            else map.set(k, toYType(v));
        }
        return map;
    }
    return value;
}

export function fillGlyphYMap(
    glyphJson: Record<string, unknown>,
    glyphMap: Y.Map<unknown>
): void {
    if (glyphMap.doc && glyphMap.rustRefId > 0) {
        runDocTxn(
            glyphMap.doc,
            () => {
                getRustDocBackend().yrs_map_fill_glyph!(
                    glyphMap.doc!.handle,
                    glyphMap.rustRefId,
                    JSON.stringify(glyphJson)
                );
            },
            'glyph creation'
        );
        return;
    }
    let wroteLayers = false;
    for (const [gk, gv] of Object.entries(glyphJson)) {
        if (gv === undefined) continue;
        if (gk === 'layers' && Array.isArray(gv)) {
            const drawings = new Y.Map(),
                order = new Y.Array<unknown>();
            for (const d of gv as Record<string, unknown>[]) {
                const id = String(d?.id ?? '');
                drawings.set(id, drawingToYMap(d));
                order.push([id]);
            }
            glyphMap.set('layers', drawings);
            glyphMap.set('layerOrder', order);
            wroteLayers = true;
        } else if (gk === 'codepoints' && Array.isArray(gv)) {
            const m = new Y.Map<unknown>();
            for (const cp of gv) m.set(String(cp), true);
            glyphMap.set('codepoints', m);
        } else glyphMap.set(gk, toYType(gv));
    }
    if (!wroteLayers) {
        glyphMap.set('layers', new Y.Map<unknown>());
        glyphMap.set('layerOrder', new Y.Array<unknown>());
    }
}

export function jsonToCoreFontMap(
    json: Record<string, unknown>,
    fontMap: Y.Map<unknown>
): void {
    if (fontMap.doc && fontMap.rustRefId > 0) {
        runDocTxn(fontMap.doc, () => {
            getRustDocBackend().yrs_map_json_to_core_font!(
                fontMap.doc!.handle,
                fontMap.rustRefId,
                JSON.stringify(json)
            );
        });
    }
}

export function jsonToYDoc(
    json: Record<string, unknown>,
    fontMap: Y.Map<unknown>
): void {
    if (fontMap.doc && fontMap.rustRefId > 0) {
        runDocTxn(
            fontMap.doc,
            () => {
                getRustDocBackend().yrs_map_json_to_ydoc!(
                    fontMap.doc!.handle,
                    fontMap.rustRefId,
                    JSON.stringify(json)
                );
            },
            'glyph creation'
        );
    }
}

// ── Y.Doc → JSON & Path Operations ───────────────────────────────────

export function fromYType(value: unknown): unknown {
    if (value instanceof Y.Text)
        throw new TypeError(
            'Y.Text values are not supported in the font Y.Doc.'
        );
    if (value instanceof Y.Map) {
        if (value.doc && value.rustRefId > 0) {
            const sub =
                typeof value._item?.parentSub === 'string'
                    ? value._item.parentSub
                    : undefined;
            try {
                return parseReadResult(
                    getRustDocBackend().yrs_map_from_ytype!(
                        value.doc.handle,
                        value.rustRefId,
                        sub,
                        isDrawingYMap(value),
                        drawingGlyphName(value)
                    )
                );
            } catch (err) {
                rethrowRustError(err);
            }
        }
        if (isDrawingYMap(value)) return fromYDrawing(value);
        const obj: Record<string, unknown> = {};
        yMapForEach(value, (v: unknown, k: string) => {
            if (k !== 'featuresById' && k !== 'featureOrder')
                obj[k] = fromYType(v);
        });
        return obj;
    }
    if (value instanceof Y.Array) {
        if (value.doc && value.rustRefId > 0) {
            try {
                return parseReadResult(
                    getRustDocBackend().yrs_array_from_ytype!(
                        value.doc.handle,
                        value.rustRefId
                    )
                );
            } catch (err) {
                rethrowRustError(err);
            }
        }
        return yArrayToArray(value).map(fromYType);
    }
    return value;
}

export function fromYDrawing(value: unknown): unknown {
    if (value instanceof Y.Map) {
        if (value.doc && value.rustRefId > 0) {
            try {
                return parseReadResult(
                    getRustDocBackend().yrs_map_from_ydrawing!(
                        value.doc.handle,
                        value.rustRefId,
                        drawingGlyphName(value)
                    )
                );
            } catch (err) {
                rethrowRustError(err);
            }
        }
        const obj: Record<string, unknown> = {};
        yMapForEach(value, (v: unknown, k: string) => {
            if (
                YMAP_INFRASTRUCTURE_KEYS.has(k) ||
                k === 'shapes' ||
                k === 'anchors' ||
                k === 'guides' ||
                (k === DRAWING_FORMAT_SPECIFIC_KEY &&
                    v instanceof Y.Map &&
                    yMapSize(v) === 0)
            )
                return;
            obj[k] = fromYType(v);
        });
        obj.shapes = readDrawingGeometry(value) ?? [];
        for (const arrayKey of ['anchors', 'guides'] as const) {
            const { byId: bKey, order: oKey } = INDEXED_MAP_KEYS[arrayKey]!;
            const byId = yMapGet(value, bKey),
                order = yMapGet(value, oKey);
            if (byId instanceof Y.Map && order instanceof Y.Array) {
                obj[arrayKey] = readLiveIndexedPairIds(
                    byId,
                    order,
                    arrayKey
                ).map((id) => fromYType(yMapGet(byId, id)));
            }
        }
        if (!('master' in obj)) obj.master = { type: 'FreeFloating' };
        return obj;
    }
    return fromYType(value);
}

export function readLiveIndexedPairIds(
    byId: Y.Map<unknown>,
    order: Y.Array<unknown>,
    arrayKey: string
): string[] {
    const mapping = INDEXED_MAP_KEYS[arrayKey]!;
    const ids: string[] = [],
        listed = new Set<string>();
    for (const id of yArrayToArray(order)) {
        if (typeof id !== 'string')
            throw new MissingDrawingError(
                `The ${arrayKey} are damaged in the document: ${mapping.order} holds a value that is not an id.`
            );
        if (listed.has(id)) continue;
        listed.add(id);
        if (yMapGet(byId, id) !== undefined) ids.push(id);
    }
    for (const id of yMapKeys(byId)) {
        if (!listed.has(id))
            throw new MissingDrawingError(
                `Indexed-map integrity error: ${mapping.byId} holds ${arrayKey.replace(/s$/, '')} id ${id}, which ${mapping.order} does not list.`
            );
    }
    return ids;
}

export function yDocToJson(fontMap: Y.Map<unknown>): Record<string, unknown> {
    if (fontMap.doc && fontMap.rustRefId > 0) {
        try {
            return parseReadResult(
                getRustDocBackend().yrs_font_map_to_json!(
                    fontMap.doc.handle,
                    fontMap.rustRefId
                )
            ) as Record<string, unknown>;
        } catch (err) {
            rethrowRustError(err);
        }
    }
    return fromYType(fontMap) as Record<string, unknown>;
}

export function ensureCoreUpdateHasGlyphsMap(update: Uint8Array): Uint8Array {
    return ensureCoreHasGlyphsMapV1(update);
}

export function getYPath(
    root: Y.Map<unknown>,
    path: (string | number)[]
): unknown {
    if (!root.doc || root.rustRefId <= 0) return undefined;
    try {
        const env = JSON.parse(
            getRustDocBackend().yrs_map_get_path!(
                root.doc.handle,
                root.rustRefId,
                JSON.stringify(path)
            )
        ) as {
            kind: 'undefined' | 'ymap' | 'yarray' | 'value';
            id?: number;
            value?: unknown;
            traces?: Array<{
                arrayKey: string;
                skippedIds: string[];
                duplicateIds: string[];
            }>;
        };
        if (Array.isArray(env.traces)) {
            for (const t of env.traces) {
                if (t.skippedIds.length > 0 || t.duplicateIds.length > 0) {
                    recordCollabTrace('keyed-pair-order-skipped', [], {
                        order: INDEXED_MAP_KEYS[t.arrayKey]?.order,
                        deleted: t.skippedIds,
                        repeated: t.duplicateIds
                    });
                }
            }
        }
        if (env.kind === 'undefined') return undefined;
        if (env.kind === 'ymap') return root.doc._wrapMap(env.id!);
        if (env.kind === 'yarray') return root.doc._wrapArray(env.id!);
        return env.value;
    } catch (err) {
        rethrowRustError(err);
    }
}

export function stabilizeIndexedMapPath(
    root: Y.Map<unknown>,
    path: (string | number)[]
): (string | number)[] {
    if (!root.doc || root.rustRefId <= 0) return [...path];
    return JSON.parse(
        getRustDocBackend().yrs_map_stabilize_indexed_path!(
            root.doc.handle,
            root.rustRefId,
            JSON.stringify(path)
        )
    ) as (string | number)[];
}

export function diffYArray(arr: Y.Array<unknown>, nextValues: unknown[]): void {
    if (arr.doc && arr.rustRefId > 0) {
        runDocTxn(arr.doc, () => {
            getRustDocBackend().yrs_array_diff_json!(
                arr.doc!.handle,
                arr.rustRefId,
                JSON.stringify(nextValues)
            );
        });
        return;
    }
    if (arr.length > 0) arr.delete(0, arr.length);
    if (nextValues.length > 0) arr.insert(0, nextValues.map(toYType));
}

export function setYPath(
    root: Y.Map<unknown>,
    path: (string | number)[],
    value: unknown,
    options?: { insert?: boolean }
): void {
    if (path.length === 0 || !root.doc || root.rustRefId <= 0) return;
    const hasValue = value !== undefined;
    const normalized = hasValue ? normalizeValueForYDocWrite(value) : null;
    const late = runDocTxn(
        root.doc,
        () =>
            JSON.parse(
                getRustDocBackend().yrs_map_set_path!(
                    root.doc!.handle,
                    root.rustRefId,
                    JSON.stringify(path),
                    hasValue ? JSON.stringify(normalized) : '',
                    hasValue,
                    Boolean(options?.insert)
                )
            ) as string[]
    );
    if (late.length > 0) {
        const d = locateDrawingMap(root, path);
        if (d) for (const key of late) recordLateDrawingChildMap(d, key);
    }
}

export function deleteYPath(
    root: Y.Map<unknown>,
    path: (string | number)[]
): void {
    if (path.length === 0 || !root.doc || root.rustRefId <= 0) return;
    runDocTxn(
        root.doc,
        () => {
            getRustDocBackend().yrs_map_delete_path!(
                root.doc!.handle,
                root.rustRefId,
                JSON.stringify(path)
            );
        },
        'Y.Doc delete'
    );
}
