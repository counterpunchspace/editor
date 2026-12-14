/**
 * Thin TS wrapper over `counterpunch-core::ydoc` (canonical Y.Doc ↔ JSON codec).
 */
import * as Y from './rust-yrs';
import { ensureCoreHasGlyphsMapV1 } from './rust-yrs';
import { getRustDocBackend } from './rust-doc-store';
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
    yMapKeys
} from './yjs-prelim';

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
const ID_KEYS = new Set<string>(RESTING_DRAWING_IDENTITY_KEYS);
const RT_KEYS = new Set<string>(RESTING_DRAWING_RUNTIME_KEYS);

export class DrawingGeometryIntegrityError extends TypeError {
    constructor(m: string) {
        super(m);
        this.name = 'DrawingGeometryIntegrityError';
    }
}
export class MissingDrawingError extends Error {
    constructor(m: string) {
        super(m);
        this.name = 'MissingDrawingError';
    }
}
export const isYTypeNewInCurrentTransaction = (
    t: Y.Map<unknown> | Y.Array<unknown>
): boolean =>
    !t.doc ||
    (t.doc._currentTxnId > 0 && t._createdInTxnId === t.doc._currentTxnId);

export const generateStableId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function rethrowRust(err: unknown, ctx = 'Y.Doc write'): never {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('RESTING_WRITE:'))
        throw new RestingDrawingWriteError(msg.slice(14), ctx);
    if (msg.startsWith('MISSING_DRAWING:'))
        throw new MissingDrawingError(msg.slice(16));
    if (msg.startsWith('INTEGRITY:'))
        throw new DrawingGeometryIntegrityError(msg.slice(10));
    if (msg.startsWith('TYPE:')) throw new TypeError(msg.slice(5));
    throw err instanceof Error ? err : new Error(msg);
}
const b = () => getRustDocBackend();
const isDrawingMap = (m: Y.Map<unknown>): boolean =>
    (Boolean(m._item?.parentSub) &&
        m.parent instanceof Y.Map &&
        m.parent._item?.parentSub === 'layers') ||
    yMapHas(m, DRAWING_GEOMETRY_TOPOLOGY_KEY) ||
    yMapHas(m, 'anchorsById') ||
    yMapHas(m, 'guidesById');

const drawingGlyph = (m: Y.Map<unknown>): string | undefined => {
    const gm = m.parent?.parent;
    const n = gm instanceof Y.Map ? yMapGet(gm, 'name') : null;
    return typeof n === 'string' ? n : undefined;
};
function lateChild(dm: Y.Map<unknown>, key: string): void {
    if (isYTypeNewInCurrentTransaction(dm)) return;
    const g = drawingGlyph(dm);
    recordCollabTrace('drawing-child-map-created-late', g ? [g] : [], {
        drawing:
            typeof dm._item?.parentSub === 'string' ? dm._item.parentSub : null,
        key
    });
}
function runTxn<T>(doc: Y.Doc, fn: () => T, ctx = 'Y.Doc write'): T {
    let out!: T;
    try {
        doc.transact(() => {
            out = fn();
        });
        return out;
    } catch (e) {
        rethrowRust(e, ctx);
    }
}
function parseRead(raw: string): unknown {
    const p = JSON.parse(raw) as Record<string, unknown> | null;
    if (p && typeof p === 'object' && p.__ydocReadEnvelope === true) {
        for (const tr of p.t as Array<{
            glyphs: string[];
            order: string;
            deleted: string[];
            repeated: string[];
        }>)
            recordCollabTrace('keyed-pair-order-skipped', tr.glyphs, {
                order: tr.order,
                deleted: tr.deleted,
                repeated: tr.repeated
            });
        return p.v;
    }
    return p;
}
function clonePrelim(v: unknown): unknown {
    if (v instanceof Y.Map) {
        const c = new Y.Map<unknown>();
        yMapForEach(v, (x, k) => c.set(k, clonePrelim(x)));
        return c;
    }
    if (v instanceof Y.Array) {
        const c = new Y.Array<unknown>();
        c.push(yArrayToArray(v).map(clonePrelim));
        return c;
    }
    return v;
}
function withDocMap<T>(m: Y.Map<unknown>, fn: (a: Y.Map<unknown>) => T): T {
    if (m.doc && m.rustRefId > 0) return fn(m);
    const d = new Y.Doc();
    const r = d.getMap('r');
    r.set('m', clonePrelim(m));
    try {
        return fn(r.get('m') as Y.Map<unknown>);
    } finally {
        d.destroy();
    }
}
function ensureShapeIds(shapes: unknown[]): void {
    for (const s of shapes) {
        if (!isPlainObject(s)) continue;
        if (typeof s.id !== 'string' || !s.id) s.id = generateStableId();
        if (Array.isArray(s.nodes))
            for (const n of s.nodes)
                if (isPlainObject(n) && (typeof n.id !== 'string' || !n.id))
                    n.id = generateStableId();
    }
}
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
    const p = packed.split(' '),
        x = Number(p[0]),
        y = Number(p[1]);
    if (p.length !== 2 || !Number.isFinite(x) || !Number.isFinite(y))
        throw new TypeError('Packed node position must be "x y".');
    return { x, y };
}
export function encodeGeometryTopology(t: unknown): string {
    try {
        return b().ydoc_encode_geometry_topology(JSON.stringify(t));
    } catch (e) {
        throw new TypeError(e instanceof Error ? e.message : String(e));
    }
}
export function decodeGeometryTopology(raw: unknown): Record<string, unknown> {
    if (typeof raw !== 'string')
        throw new TypeError('geometryTopology must be a JSON string.');
    try {
        return JSON.parse(b().ydoc_decode_geometry_topology(raw));
    } catch (e) {
        throw new TypeError(e instanceof Error ? e.message : String(e));
    }
}
export function splitShapesForYDoc(shapes: unknown[]): {
    topology: { v: number; g: number; shapes: unknown[] };
    positions: Record<string, string>;
    shapeData: Record<string, Record<string, unknown>>;
} {
    ensureShapeIds(shapes);
    try {
        return JSON.parse(
            b().ydoc_split_shapes_for_ydoc(JSON.stringify(shapes))
        );
    } catch (e) {
        rethrowRust(e);
    }
}
export function reconstructShapesFromGeometry(
    topology: unknown,
    positions: Record<string, unknown>,
    shapeData: Record<string, unknown>
): Record<string, unknown>[] {
    try {
        return JSON.parse(
            b().ydoc_reconstruct_shapes_from_geometry(
                JSON.stringify(topology),
                JSON.stringify(positions ?? {}),
                JSON.stringify(shapeData ?? {})
            )
        );
    } catch (e) {
        rethrowRust(e);
    }
}
function reqChildMap(m: Y.Map<unknown>, k: string): Y.Map<unknown> {
    const c = yMapGet(m, k);
    if (!isYMap(c))
        throw new DrawingGeometryIntegrityError(
            c === undefined
                ? `The drawing’s geometry has no ${k} map.`
                : `The drawing’s ${k} is not a map.`
        );
    return c;
}
export function writeDrawingGeometry(
    dm: Y.Map<unknown>,
    shapes: unknown[],
    toY: (v: unknown) => unknown = (v) => v,
    _rm?: unknown
): void {
    ensureShapeIds(shapes);
    if (dm.doc && dm.rustRefId > 0) {
        runTxn(dm.doc, () => {
            if (!yMapHas(dm, DRAWING_GEOMETRY_TOPOLOGY_KEY))
                for (const k of [
                    DRAWING_NODE_POSITIONS_KEY,
                    DRAWING_SHAPE_DATA_KEY
                ])
                    if (!isYMap(yMapGet(dm, k))) lateChild(dm, k);
            b().yrs_map_write_drawing_geometry(
                dm.doc!.handle,
                dm.rustRefId,
                JSON.stringify(shapes)
            );
        });
        return;
    }
    const { topology, positions, shapeData } = splitShapesForYDoc(shapes);
    const prevRaw = yMapGet(dm, DRAWING_GEOMETRY_TOPOLOGY_KEY);
    const prev = prevRaw !== undefined ? decodeGeometryTopology(prevRaw) : null;
    topology.g = (Number(prev?.g) || 0) + 1;
    dm.set(DRAWING_GEOMETRY_TOPOLOGY_KEY, encodeGeometryTopology(topology));
    const ensure = (k: string) => {
        const c = yMapGet(dm, k);
        if (isYMap(c)) return c;
        if (prev)
            throw new DrawingGeometryIntegrityError(
                `The drawing’s geometry has no ${k} map.`
            );
        const child = new Y.Map<unknown>();
        dm.set(k, child);
        return child;
    };
    const pos = ensure(DRAWING_NODE_POSITIONS_KEY),
        sd = ensure(DRAWING_SHAPE_DATA_KEY);
    for (const [k, v] of Object.entries(positions)) pos.set(k, v);
    for (const [k, v] of Object.entries(shapeData)) sd.set(k, toY(v));
}
export function assertDrawingGeometryComplete(m: Y.Map<unknown>): void {
    withDocMap(m, (a) => {
        try {
            b().yrs_map_assert_drawing_geometry_complete(
                a.doc!.handle,
                a.rustRefId
            );
        } catch (e) {
            rethrowRust(e);
        }
    });
}
export function readDrawingGeometry(
    m: Y.Map<unknown>
): Record<string, unknown>[] | null {
    return withDocMap(m, (a) => {
        try {
            const raw = b().yrs_map_read_drawing_geometry(
                a.doc!.handle,
                a.rustRefId
            );
            return raw == null ? null : JSON.parse(raw);
        } catch (e) {
            rethrowRust(e);
        }
    });
}
export function writeNodePosition(
    m: Y.Map<unknown>,
    nodeId: string,
    x: number,
    y: number
): void {
    const pos = reqChildMap(m, DRAWING_NODE_POSITIONS_KEY),
        packed = encodePackedXY(x, y);
    if (yMapGet(pos, nodeId) !== packed) pos.set(nodeId, packed);
}
export const topologyEqualsForNodes = (
    a: unknown[],
    next: unknown[]
): boolean =>
    a.length === next.length &&
    a.every((node, i) => {
        const p = isPlainObject(node) ? node : null,
            n = isPlainObject(next[i]) ? next[i] : null;
        return Boolean(
            p &&
            n &&
            p.id === n.id &&
            typeof n.nodetype === 'string' &&
            p.nodetype === n.nodetype &&
            (p.smooth === true) === (n.smooth === true)
        );
    });
export function normalizeValueForYDocWrite(value: unknown): unknown {
    if (!isPlainObject(value)) return value;
    const rec = omitRestingDrawingRuntimeKeys(value as Record<string, unknown>);
    if ('Path' in rec || 'Component' in rec)
        throw new TypeError(
            'Wrapped shapes are not allowed before writing to Y.Doc.'
        );
    if ('nodes' in rec) {
        if (!Array.isArray(rec.nodes))
            throw new TypeError('Y.Doc path nodes must be arrays.');
        if (typeof rec.closed !== 'boolean')
            throw new TypeError('Y.Doc paths must have a boolean closed flag.');
        return rec;
    }
    if ('reference' in rec) {
        const { tcenter: _tc, ...rest } = rec;
        return {
            ...rest,
            transform: toRestingComponentTransform(rec.transform)
        };
    }
    return rec;
}
export function drawingToYMap(data: Record<string, unknown>): Y.Map<unknown> {
    const map = new Y.Map<unknown>();
    const clean = toRestingDrawingJson(data, { context: 'Y.Doc write' });
    for (const [k, v] of Object.entries(clean))
        if (
            k !== 'shapes' &&
            k !== 'anchors' &&
            k !== 'guides' &&
            k !== DRAWING_FORMAT_SPECIFIC_KEY
        )
            map.set(k, toYType(v));
    writeDrawingFormatSpecific(map, clean[DRAWING_FORMAT_SPECIFIC_KEY]);
    writeDrawingGeometry(
        map,
        Array.isArray(clean.shapes) ? clean.shapes : [],
        toYType
    );
    for (const key of ['anchors', 'guides'] as const) {
        const items = Array.isArray(clean[key])
            ? (clean[key] as unknown[])
            : [];
        const seen = new Set<string>();
        for (const item of items) {
            if (!isPlainObject(item))
                throw new RestingDrawingWriteError(
                    `an entry of ${key} is not a plain object`,
                    'Y.Doc write'
                );
            const id =
                typeof item.id === 'string' && item.id
                    ? item.id
                    : generateStableId();
            if (seen.has(id))
                throw new RestingDrawingWriteError(
                    `${key} entry “${id}” appears twice`,
                    'Y.Doc write'
                );
            seen.add(id);
            item.id = id;
        }
        applyIndexedMapArray(map, key, items);
    }
    return map;
}
export function writeDrawingFormatSpecific(
    m: Y.Map<unknown>,
    val: unknown
): void {
    if (val !== undefined && val !== null && !isPlainObject(val))
        throw new RestingDrawingWriteError(
            'drawing format_specific is not a plain object',
            'Y.Doc write'
        );
    if (m.doc && m.rustRefId > 0) {
        if (
            runTxn(m.doc, () =>
                b().yrs_map_write_drawing_format_specific(
                    m.doc!.handle,
                    m.rustRefId,
                    val == null ? '' : JSON.stringify(val)
                )
            )
        )
            lateChild(m, DRAWING_FORMAT_SPECIFIC_KEY);
        return;
    }
    const fs = new Y.Map<unknown>();
    if (isPlainObject(val))
        for (const [k, v] of Object.entries(val)) fs.set(k, toYType(v));
    m.set(DRAWING_FORMAT_SPECIFIC_KEY, fs);
}
export function ensureGlyphDrawingsMap(gm: Y.Map<unknown>): Y.Map<unknown> {
    const ex = gm.get('layers');
    if (isYMap(ex)) return ex;
    const g = yMapGet(gm, 'name'),
        lbl = typeof g === 'string' ? ` of “${g}”` : '';
    throw new MissingDrawingError(
        ex === undefined
            ? `The drawings${lbl} are missing from the document. Drawings are only created together with their glyph.`
            : `The drawings${lbl} are not stored as a map keyed by drawing id.`
    );
}
export function createGlyphDrawingsMap(gm: Y.Map<unknown>): Y.Map<unknown> {
    if (gm.get('layers') !== undefined)
        throw new MissingDrawingError(
            'This glyph already has drawings; they are created only once, with the glyph.'
        );
    const d = new Y.Map<unknown>();
    gm.set('layers', d);
    if (gm.get('layerOrder') === undefined)
        gm.set('layerOrder', new Y.Array<unknown>());
    return d;
}
export function applyDrawingDelta(
    fontMap: Y.Map<unknown>,
    glyphName: string,
    drawingId: string,
    data: Record<string, unknown>
): void {
    const glyphs = fontMap.get('glyphs');
    const gm = isYMap(glyphs)
        ? glyphs.get(glyphName)
        : fontMap.get('layers') !== undefined ||
            fontMap.get('name') === glyphName
          ? fontMap
          : null;
    if (!isYMap(gm))
        throw new MissingDrawingError(
            `Glyph “${glyphName}” is missing from the document; its drawing “${drawingId}” cannot be written.`
        );
    const drawings = ensureGlyphDrawingsMap(gm),
        dm = drawings.get(drawingId);
    const checkId = (id: unknown) => {
        if (id !== undefined && id !== drawingId)
            throw new RestingDrawingWriteError(
                `drawing id “${String(id)}” does not match its key “${drawingId}”`,
                'Y.Doc write'
            );
    };
    if (!isYMap(dm)) {
        checkId(data.id);
        drawings.set(drawingId, drawingToYMap(data));
        return;
    }
    const clean = toRestingDrawingJson(data, {
        existing: { is_background: dm.get('is_background') },
        mode: 'delta',
        context: 'Y.Doc write'
    });
    checkId(clean.id);
    mergeDrawingDeltaIntoYMap(
        dm,
        normalizeValueForYDocWrite(clean) as Record<string, unknown>
    );
}
export function mergeDrawingDeltaIntoYMap(
    dm: Y.Map<unknown>,
    delta: Record<string, unknown>,
    _w?: (m: Y.Map<unknown>, k: string, v: unknown) => void
): void {
    if (!dm.doc || dm.rustRefId <= 0) return;
    const late = runTxn(
        dm.doc,
        () =>
            JSON.parse(
                b().yrs_map_merge_drawing_delta(
                    dm.doc!.handle,
                    dm.rustRefId,
                    JSON.stringify(delta)
                )
            ) as string[]
    );
    for (const k of late) lateChild(dm, k);
}
export function buildDrawingDiffDeltaWithOldValues(
    drawing: Record<string, unknown>,
    base: Record<string, unknown> | null | undefined,
    drawingId: string,
    clone: <T>(v: T) => T,
    opts?: {
        preserveOmittedFields?: boolean;
        includeOldValues?: boolean;
        isEqual?: (a: unknown, b: unknown) => boolean;
    }
): {
    delta: Record<string, unknown>;
    oldValues: Record<string, unknown>;
} | null {
    const delta: Record<string, unknown> = { id: drawingId },
        oldValues: Record<string, unknown> = {};
    const incOld = opts?.includeOldValues !== false,
        eq = opts?.isEqual ?? isDeepEqual;
    const skip = (k: string) =>
        RT_KEYS.has(k) || YMAP_INFRASTRUCTURE_KEYS.has(k);
    const col = (k: string) =>
        k === 'shapes' || k === 'anchors' || k === 'guides';
    let changed = false;
    const ents = Object.entries(drawing);
    for (const [k, v] of [
        ...ents.filter(([k]) => !col(k)),
        ...ents.filter(([k]) => col(k))
    ]) {
        if (skip(k) || eq(v, base?.[k])) continue;
        delta[k] = clone(v);
        if (incOld)
            oldValues[k] =
                base?.[k] !== undefined
                    ? clone(base[k])
                    : ID_KEYS.has(k)
                      ? undefined
                      : col(k)
                        ? []
                        : null;
        changed = true;
    }
    if (!opts?.preserveOmittedFields) {
        for (const k of Object.keys(base || {})) {
            if (k === 'id' || skip(k) || ID_KEYS.has(k) || k in drawing)
                continue;
            const bv = base?.[k];
            if (col(k) && Array.isArray(bv) && !bv.length) continue;
            delta[k] = col(k) ? [] : null;
            if (incOld) oldValues[k] = clone(bv);
            changed = true;
        }
    }
    return changed ? { delta, oldValues } : null;
}
export const buildDrawingDiffDelta = (
    d: Record<string, unknown>,
    base: Record<string, unknown> | null | undefined,
    id: string,
    clone: <T>(v: T) => T
) =>
    buildDrawingDiffDeltaWithOldValues(d, base, id, clone, {
        includeOldValues: false
    })?.delta ?? null;

export function applyIndexedMapArray(
    m: Y.Map<unknown>,
    arrayKey: string,
    next: unknown[]
): void {
    const mp = INDEXED_MAP_KEYS[arrayKey];
    if (!mp) return;
    if (m.doc && m.rustRefId > 0) {
        const byId = m.get(mp.byId),
            order = m.get(mp.order);
        if (isYMap(byId) && isYArray(order)) {
            const seen = new Set<string>(),
                del: string[] = [],
                rep: string[] = [];
            let ok = true;
            for (const raw of yArrayToArray(order)) {
                if (typeof raw !== 'string') {
                    ok = false;
                    break;
                }
                if (seen.has(raw)) rep.push(raw);
                else {
                    seen.add(raw);
                    if (yMapGet(byId, raw) === undefined) del.push(raw);
                }
            }
            if (ok && (del.length || rep.length)) {
                const g = drawingGlyph(m);
                recordCollabTrace('keyed-pair-order-tidied', g ? [g] : [], {
                    order: mp.order,
                    deleted: del,
                    repeated: rep
                });
            }
        }
        const late = runTxn(
            m.doc,
            () =>
                JSON.parse(
                    b().yrs_map_apply_indexed_array(
                        m.doc!.handle,
                        m.rustRefId,
                        arrayKey,
                        JSON.stringify(next)
                    )
                ) as string[]
        );
        for (const k of late) lateChild(m, k);
        return;
    }
    const byId = new Y.Map<unknown>(),
        order = new Y.Array<unknown>();
    for (const item of next) {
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
    m.set(mp.byId, byId);
    m.set(mp.order, order);
}
export function replaceYMapContents(
    m: Y.Map<unknown>,
    next: Record<string, unknown>
): void {
    const norm = normalizeValueForYDocWrite(next) as Record<string, unknown>;
    if (m.doc && m.rustRefId > 0) {
        runTxn(m.doc, () =>
            b().yrs_map_replace_contents(
                m.doc!.handle,
                m.rustRefId,
                JSON.stringify(norm)
            )
        );
        return;
    }
    for (const k of yMapKeys(m))
        if (!(k in norm) && !YMAP_INFRASTRUCTURE_KEYS.has(k)) m.delete(k);
    for (const [k, v] of Object.entries(norm))
        if (v !== undefined) m.set(k, toYType(v));
}
export function toYType(v: unknown): unknown {
    if (v instanceof Y.Map || v instanceof Y.Array)
        return toYType(fromYType(v));
    if (Array.isArray(v)) {
        const a = new Y.Array();
        a.push(v.map(toYType));
        return a;
    }
    if (isPlainObject(v)) {
        const norm = normalizeValueForYDocWrite(v) as Record<string, unknown>;
        if ('shapes' in norm && Array.isArray(norm.shapes))
            return drawingToYMap(norm);
        const map = new Y.Map(),
            isFeats =
                Array.isArray(norm.features) &&
                (norm.classes !== undefined || norm.prefixes !== undefined);
        for (const [k, item] of Object.entries(norm)) {
            if (item === undefined || ('nodetype' in norm && k === 'id'))
                continue;
            if (isFeats && k === 'features' && Array.isArray(item))
                applyIndexedMapArray(map, 'features', item);
            else map.set(k, toYType(item));
        }
        return map;
    }
    return v;
}
export const fillGlyphYMap = (
    g: Record<string, unknown>,
    m: Y.Map<unknown>
): void => {
    if (m.doc && m.rustRefId > 0)
        runTxn(
            m.doc,
            () =>
                b().yrs_map_fill_glyph(
                    m.doc!.handle,
                    m.rustRefId,
                    JSON.stringify(g)
                ),
            'glyph creation'
        );
};
export const jsonToCoreFontMap = (
    j: Record<string, unknown>,
    m: Y.Map<unknown>
): void => {
    if (m.doc && m.rustRefId > 0)
        runTxn(m.doc, () =>
            b().yrs_map_json_to_core_font(
                m.doc!.handle,
                m.rustRefId,
                JSON.stringify(j)
            )
        );
};
export const jsonToYDoc = (
    j: Record<string, unknown>,
    m: Y.Map<unknown>
): void => {
    if (Array.isArray(j.glyphs))
        for (const g of j.glyphs)
            if (isPlainObject(g) && Array.isArray(g.layers))
                for (const l of g.layers)
                    if (isPlainObject(l) && Array.isArray(l.shapes))
                        ensureShapeIds(l.shapes);
    if (m.doc && m.rustRefId > 0)
        runTxn(
            m.doc,
            () =>
                b().yrs_map_json_to_ydoc(
                    m.doc!.handle,
                    m.rustRefId,
                    JSON.stringify(j)
                ),
            'glyph creation'
        );
};
export function fromYType(v: unknown): unknown {
    if (v instanceof Y.Text)
        throw new TypeError(
            'Y.Text values are not supported in the font Y.Doc.'
        );
    if (v instanceof Y.Map) {
        const sub =
            typeof v._item?.parentSub === 'string'
                ? v._item.parentSub
                : undefined;
        const drw = isDrawingMap(v),
            g = drawingGlyph(v);
        return withDocMap(v, (a) => {
            try {
                return parseRead(
                    b().yrs_map_from_ytype(
                        a.doc!.handle,
                        a.rustRefId,
                        sub,
                        drw,
                        g
                    )
                );
            } catch (e) {
                rethrowRust(e);
            }
        });
    }
    if (v instanceof Y.Array) {
        if (v.doc && v.rustRefId > 0) {
            try {
                return parseRead(
                    b().yrs_array_from_ytype(v.doc.handle, v.rustRefId)
                );
            } catch (e) {
                rethrowRust(e);
            }
        }
        return yArrayToArray(v).map(fromYType);
    }
    return v;
}
export function fromYDrawing(v: unknown): unknown {
    if (!(v instanceof Y.Map)) return fromYType(v);
    const g = drawingGlyph(v);
    return withDocMap(v, (a) => {
        try {
            return parseRead(
                b().yrs_map_from_ydrawing(a.doc!.handle, a.rustRefId, g)
            );
        } catch (e) {
            rethrowRust(e);
        }
    });
}
export function readLiveIndexedPairIds(
    byId: Y.Map<unknown>,
    order: Y.Array<unknown>,
    arrayKey: string
): string[] {
    const mp = INDEXED_MAP_KEYS[arrayKey]!,
        ids: string[] = [],
        listed = new Set<string>();
    for (const id of yArrayToArray(order)) {
        if (typeof id !== 'string')
            throw new MissingDrawingError(
                `The ${arrayKey} are damaged in the document: ${mp.order} holds a value that is not an id.`
            );
        if (!listed.has(id)) {
            listed.add(id);
            if (yMapGet(byId, id) !== undefined) ids.push(id);
        }
    }
    for (const id of yMapKeys(byId))
        if (!listed.has(id))
            throw new MissingDrawingError(
                `Indexed-map integrity error: ${mp.byId} holds ${arrayKey.replace(/s$/, '')} id ${id}, which ${mp.order} does not list.`
            );
    return ids;
}
export const yDocToJson = (m: Y.Map<unknown>): Record<string, unknown> =>
    withDocMap(m, (a) => {
        try {
            return parseRead(
                b().yrs_font_map_to_json(a.doc!.handle, a.rustRefId)
            ) as Record<string, unknown>;
        } catch (e) {
            rethrowRust(e);
        }
    });

export const ensureCoreUpdateHasGlyphsMap = (u: Uint8Array): Uint8Array =>
    ensureCoreHasGlyphsMapV1(u);

export function getYPath(
    root: Y.Map<unknown>,
    path: (string | number)[]
): unknown {
    if (!root.doc || root.rustRefId <= 0) return undefined;
    try {
        const env = JSON.parse(
            b().yrs_map_get_path(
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
        for (const t of env.traces ?? [])
            if (t.skippedIds.length || t.duplicateIds.length)
                recordCollabTrace('keyed-pair-order-skipped', [], {
                    order: INDEXED_MAP_KEYS[t.arrayKey]?.order,
                    deleted: t.skippedIds,
                    repeated: t.duplicateIds
                });
        if (env.kind === 'undefined') return undefined;
        if (env.kind === 'ymap') return root.doc._wrapMap(env.id!);
        if (env.kind === 'yarray') return root.doc._wrapArray(env.id!);
        return env.value;
    } catch (e) {
        rethrowRust(e);
    }
}
export const stabilizeIndexedMapPath = (
    root: Y.Map<unknown>,
    path: (string | number)[]
): (string | number)[] =>
    root.doc && root.rustRefId > 0
        ? JSON.parse(
              b().yrs_map_stabilize_indexed_path(
                  root.doc.handle,
                  root.rustRefId,
                  JSON.stringify(path)
              )
          )
        : [...path];

export function diffYArray(arr: Y.Array<unknown>, next: unknown[]): void {
    if (arr.doc && arr.rustRefId > 0) {
        runTxn(arr.doc, () =>
            b().yrs_array_diff_json(
                arr.doc!.handle,
                arr.rustRefId,
                JSON.stringify(next)
            )
        );
        return;
    }
    if (arr.length > 0) arr.delete(0, arr.length);
    if (next.length > 0) arr.insert(0, next.map(toYType));
}
export function setYPath(
    root: Y.Map<unknown>,
    path: (string | number)[],
    value: unknown,
    options?: { insert?: boolean }
): void {
    if (!path.length || !root.doc || root.rustRefId <= 0) return;
    if (Array.isArray(value)) {
        const last = path[path.length - 1];
        if (last === 'shapes') ensureShapeIds(value);
        else if (last === 'nodes')
            for (const n of value)
                if (isPlainObject(n) && (typeof n.id !== 'string' || !n.id))
                    n.id = generateStableId();
    }
    const has = value !== undefined,
        norm = has ? normalizeValueForYDocWrite(value) : null;
    const late = runTxn(
        root.doc,
        () =>
            JSON.parse(
                b().yrs_map_set_path(
                    root.doc!.handle,
                    root.rustRefId,
                    JSON.stringify(path),
                    has ? JSON.stringify(norm) : '',
                    has,
                    Boolean(options?.insert)
                )
            ) as string[]
    );
    if (late.length) {
        const layers =
            path[0] === 'glyphs' && path[2] === 'layers'
                ? (() => {
                      const gs = root.get('glyphs'),
                          g = isYMap(gs) ? gs.get(String(path[1])) : null;
                      return isYMap(g) ? g.get('layers') : null;
                  })()
                : path[0] === 'layers'
                  ? root.get('layers')
                  : null;
        const d = isYMap(layers)
            ? layers.get(String(path[path[0] === 'glyphs' ? 3 : 1]))
            : null;
        if (isYMap(d)) for (const k of late) lateChild(d, k);
    }
}
export function deleteYPath(
    root: Y.Map<unknown>,
    path: (string | number)[]
): void {
    if (!path.length || !root.doc || root.rustRefId <= 0) return;
    runTxn(
        root.doc,
        () =>
            b().yrs_map_delete_path(
                root.doc!.handle,
                root.rustRefId,
                JSON.stringify(path)
            ),
        'Y.Doc delete'
    );
}
