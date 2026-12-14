/** Thin TS wrapper over `counterpunch-core::ydoc` (canonical Y.Doc ↔ JSON codec). */
import * as Y from './rust-yrs';
import { ensureCoreHasGlyphsMapV1 } from './rust-yrs';
import { getRustDocBackend } from './rust-doc-store';
import {
    omitRestingDrawingRuntimeKeys,
    RestingDrawingWriteError,
    toRestingComponentTransform,
    toRestingDrawingJson
} from './resting-drawing-json';
import { recordCollabTrace } from './collab-trace';
import {
    isPlainObject,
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

type YMapU = Y.Map<unknown>;
type YArrU = Y.Array<unknown>;
type Rec = Record<string, unknown>;
const J = JSON.stringify;
const P = JSON.parse;
const b = () => getRustDocBackend();
const hasDoc = (t: YMapU | YArrU): boolean => Boolean(t.doc && t.rustRefId > 0);

export const isYTypeNewInCurrentTransaction = (t: YMapU | YArrU): boolean =>
    !t.doc ||
    (t.doc._currentTxnId > 0 && t._createdInTxnId === t.doc._currentTxnId);

export const generateStableId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function rethrow(err: unknown, ctx = 'Y.Doc write'): never {
    const m = err instanceof Error ? err.message : String(err);
    if (m.startsWith('RESTING_WRITE:'))
        throw new RestingDrawingWriteError(m.slice(14), ctx);
    if (m.startsWith('MISSING_DRAWING:'))
        throw new MissingDrawingError(m.slice(16));
    if (m.startsWith('INTEGRITY:'))
        throw new DrawingGeometryIntegrityError(m.slice(10));
    if (m.startsWith('TYPE:')) throw new TypeError(m.slice(5));
    throw err instanceof Error ? err : new Error(m);
}
const call = <T>(fn: () => T, ctx = 'Y.Doc write'): T => {
    try {
        return fn();
    } catch (e) {
        rethrow(e, ctx);
    }
};
const mTxn = <T>(
    t: YMapU | YArrU,
    fn: (h: number, r: number) => T,
    ctx = 'Y.Doc write'
): T => {
    let out!: T;
    return call(() => {
        t.doc!.transact(() => {
            out = fn(t.doc!.handle, t.rustRefId);
        });
        return out;
    }, ctx);
};
const isDrawingMap = (m: YMapU): boolean =>
    (Boolean(m._item?.parentSub) &&
        m.parent instanceof Y.Map &&
        m.parent._item?.parentSub === 'layers') ||
    yMapHas(m, DRAWING_GEOMETRY_TOPOLOGY_KEY) ||
    yMapHas(m, 'anchorsById') ||
    yMapHas(m, 'guidesById');

const drawingGlyph = (m: YMapU): string | undefined => {
    const gm = m.parent?.parent;
    const n = gm instanceof Y.Map ? yMapGet(gm, 'name') : null;
    return typeof n === 'string' ? n : undefined;
};
function lateChild(dm: YMapU, key: string): void {
    if (isYTypeNewInCurrentTransaction(dm)) return;
    const g = drawingGlyph(dm);
    recordCollabTrace('drawing-child-map-created-late', g ? [g] : [], {
        drawing:
            typeof dm._item?.parentSub === 'string' ? dm._item.parentSub : null,
        key
    });
}
function parseRead(raw: string): unknown {
    const p = P(raw) as Rec | null;
    if (p && typeof p === 'object' && p.__ydocReadEnvelope === true) {
        for (const tr of p.t as Array<Rec>)
            recordCollabTrace(
                'keyed-pair-order-skipped',
                tr.glyphs as string[],
                {
                    order: tr.order,
                    deleted: tr.deleted,
                    repeated: tr.repeated
                }
            );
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
function prelimFromJson(v: unknown): unknown {
    if (!isPlainObject(v)) return v;
    if ('__ym' in v && isPlainObject(v.__ym)) {
        const m = new Y.Map<unknown>();
        for (const [k, val] of Object.entries(v.__ym))
            m.set(k, prelimFromJson(val));
        return m;
    }
    if ('__ya' in v && Array.isArray(v.__ya)) {
        const a = new Y.Array<unknown>();
        a.push(v.__ya.map(prelimFromJson));
        return a;
    }
    return v;
}
function withDocMap<T>(
    m: YMapU,
    fn: (h: number, r: number) => T,
    syncBack = false,
    ctx = 'Y.Doc write'
): T {
    if (hasDoc(m))
        return syncBack
            ? mTxn(m, fn, ctx)
            : call(() => fn(m.doc!.handle, m.rustRefId), ctx);
    const d = new Y.Doc(),
        root = d.getMap('r');
    root.set('m', clonePrelim(m));
    try {
        const a = root.get('m') as YMapU;
        const out = syncBack
            ? mTxn(a, fn, ctx)
            : call(() => fn(a.doc!.handle, a.rustRefId), ctx);
        if (syncBack) {
            const next = P(
                b().yrs_map_to_prelim_json(d.handle, a.rustRefId)
            ) as { __ym: Rec };
            for (const k of yMapKeys(m)) if (!(k in next.__ym)) m.delete(k);
            for (const [k, v] of Object.entries(next.__ym))
                m.set(k, prelimFromJson(v));
        }
        return out;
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
export const encodeGeometryTopology = (t: unknown): string => {
    try {
        return b().ydoc_encode_geometry_topology(J(t));
    } catch (e) {
        throw new TypeError(e instanceof Error ? e.message : String(e));
    }
};
export function decodeGeometryTopology(raw: unknown): Rec {
    if (typeof raw !== 'string')
        throw new TypeError('geometryTopology must be a JSON string.');
    try {
        return P(b().ydoc_decode_geometry_topology(raw));
    } catch (e) {
        throw new TypeError(e instanceof Error ? e.message : String(e));
    }
}
export const splitShapesForYDoc = (shapes: unknown[]) => {
    ensureShapeIds(shapes);
    return call(() => P(b().ydoc_split_shapes_for_ydoc(J(shapes)))) as {
        topology: { v: number; g: number; shapes: unknown[] };
        positions: Record<string, string>;
        shapeData: Record<string, Rec>;
    };
};
export const reconstructShapesFromGeometry = (
    topo: unknown,
    pos: Rec,
    sd: Rec
): Rec[] =>
    call(() =>
        P(
            b().ydoc_reconstruct_shapes_from_geometry(
                J(topo),
                J(pos ?? {}),
                J(sd ?? {})
            )
        )
    );

export function writeDrawingGeometry(
    dm: YMapU,
    shapes: unknown[],
    _toY?: (v: unknown) => unknown,
    _rm?: unknown
): void {
    ensureShapeIds(shapes);
    withDocMap(
        dm,
        (h, r) => {
            if (hasDoc(dm) && !yMapHas(dm, DRAWING_GEOMETRY_TOPOLOGY_KEY))
                for (const k of [
                    DRAWING_NODE_POSITIONS_KEY,
                    DRAWING_SHAPE_DATA_KEY
                ])
                    if (!isYMap(yMapGet(dm, k))) lateChild(dm, k);
            b().yrs_map_write_drawing_geometry(h, r, J(shapes));
        },
        true
    );
}
export const assertDrawingGeometryComplete = (m: YMapU): void =>
    withDocMap(m, (h, r) => b().yrs_map_assert_drawing_geometry_complete(h, r));
export const readDrawingGeometry = (m: YMapU): Rec[] | null =>
    withDocMap(m, (h, r) => {
        const raw = b().yrs_map_read_drawing_geometry(h, r);
        return raw == null ? null : P(raw);
    });
export function writeNodePosition(
    m: YMapU,
    nodeId: string,
    x: number,
    y: number
): void {
    const pos = yMapGet(m, DRAWING_NODE_POSITIONS_KEY);
    if (!isYMap(pos))
        throw new DrawingGeometryIntegrityError(
            pos === undefined
                ? `The drawing’s geometry has no ${DRAWING_NODE_POSITIONS_KEY} map.`
                : `The drawing’s ${DRAWING_NODE_POSITIONS_KEY} is not a map.`
        );
    const packed = encodePackedXY(x, y);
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
    const rec = omitRestingDrawingRuntimeKeys(value as Rec);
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
export function drawingToYMap(data: Rec): YMapU {
    const clean = toRestingDrawingJson(data, { context: 'Y.Doc write' });
    if (Array.isArray(clean.shapes)) ensureShapeIds(clean.shapes);
    return prelimFromJson(
        call(() => P(b().ydoc_drawing_to_prelim_json(J(clean))))
    ) as YMapU;
}
export function writeDrawingFormatSpecific(m: YMapU, val: unknown): void {
    if (val !== undefined && val !== null && !isPlainObject(val))
        throw new RestingDrawingWriteError(
            'drawing format_specific is not a plain object',
            'Y.Doc write'
        );
    if (
        withDocMap(
            m,
            (h, r) =>
                b().yrs_map_write_drawing_format_specific(
                    h,
                    r,
                    val == null ? '' : J(val)
                ),
            true
        )
    )
        if (hasDoc(m)) lateChild(m, DRAWING_FORMAT_SPECIFIC_KEY);
}
export function ensureGlyphDrawingsMap(gm: YMapU): YMapU {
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
export function createGlyphDrawingsMap(gm: YMapU): YMapU {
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
    fontMap: YMapU,
    glyphName: string,
    drawingId: string,
    data: Rec
): void {
    const gs = fontMap.get('glyphs');
    const gm = isYMap(gs)
        ? gs.get(glyphName)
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
    const clean = toRestingDrawingJson(data, {
        existing: isYMap(dm)
            ? { is_background: dm.get('is_background') }
            : undefined,
        mode: isYMap(dm) ? 'delta' : 'replace',
        context: 'Y.Doc write'
    });
    if (Array.isArray(clean.shapes)) ensureShapeIds(clean.shapes);
    const late = withDocMap(
        fontMap,
        (h, r) =>
            P(
                b().yrs_map_apply_drawing_delta(
                    h,
                    r,
                    glyphName,
                    drawingId,
                    J(normalizeValueForYDocWrite(clean))
                )
            ) as string[],
        true
    );
    if (isYMap(dm)) for (const k of late) lateChild(dm, k);
}
export function mergeDrawingDeltaIntoYMap(
    dm: YMapU,
    delta: Rec,
    _w?: (m: YMapU, k: string, v: unknown) => void
): void {
    if (!hasDoc(dm)) return;
    for (const k of mTxn(
        dm,
        (h, r) => P(b().yrs_map_merge_drawing_delta(h, r, J(delta))) as string[]
    ))
        lateChild(dm, k);
}
export function buildDrawingDiffDeltaWithOldValues(
    drawing: Rec,
    base: Rec | null | undefined,
    drawingId: string,
    _clone: <T>(v: T) => T,
    opts?: {
        preserveOmittedFields?: boolean;
        includeOldValues?: boolean;
        isEqual?: (a: unknown, b: unknown) => boolean;
    }
): { delta: Rec; oldValues: Rec } | null {
    const raw = b().ydoc_build_drawing_diff_delta(
        J(drawing),
        base ? J(base) : undefined,
        drawingId,
        Boolean(opts?.preserveOmittedFields),
        opts?.includeOldValues !== false
    );
    return raw ? P(raw) : null;
}
export const buildDrawingDiffDelta = (
    d: Rec,
    base: Rec | null | undefined,
    id: string,
    clone: <T>(v: T) => T
) =>
    buildDrawingDiffDeltaWithOldValues(d, base, id, clone, {
        includeOldValues: false
    })?.delta ?? null;

export function applyIndexedMapArray(
    m: YMapU,
    arrayKey: string,
    next: unknown[]
): void {
    const mp = INDEXED_MAP_KEYS[arrayKey];
    if (!mp) return;
    const res = withDocMap(
        m,
        (h, r) =>
            P(b().yrs_map_apply_indexed_array(h, r, arrayKey, J(next))) as {
                late: string[];
                deleted: string[];
                repeated: string[];
            },
        true
    );
    if (hasDoc(m) && (res.deleted.length || res.repeated.length)) {
        const g = drawingGlyph(m);
        recordCollabTrace('keyed-pair-order-tidied', g ? [g] : [], {
            order: mp.order,
            deleted: res.deleted,
            repeated: res.repeated
        });
    }
    if (hasDoc(m)) for (const k of res.late) lateChild(m, k);
}
export const replaceYMapContents = (m: YMapU, next: Rec): void => {
    const norm = normalizeValueForYDocWrite(next) as Rec;
    withDocMap(m, (h, r) => b().yrs_map_replace_contents(h, r, J(norm)), true);
};
export function toYType(v: unknown): unknown {
    if (v instanceof Y.Map || v instanceof Y.Array)
        return toYType(fromYType(v));
    if (v === undefined || v === null || typeof v !== 'object') return v;
    if (isPlainObject(v) && 'shapes' in v && Array.isArray(v.shapes))
        return drawingToYMap(v);
    return prelimFromJson(
        call(() =>
            P(b().ydoc_value_to_prelim_json(J(normalizeValueForYDocWrite(v))))
        )
    );
}
export const fillGlyphYMap = (g: Rec, m: YMapU): void => {
    if (hasDoc(m))
        mTxn(m, (h, r) => b().yrs_map_fill_glyph(h, r, J(g)), 'glyph creation');
};
export const jsonToCoreFontMap = (j: Rec, m: YMapU): void => {
    if (hasDoc(m)) mTxn(m, (h, r) => b().yrs_map_json_to_core_font(h, r, J(j)));
};
export const jsonToYDoc = (j: Rec, m: YMapU): void => {
    if (Array.isArray(j.glyphs))
        for (const g of j.glyphs)
            if (isPlainObject(g) && Array.isArray(g.layers))
                for (const l of g.layers)
                    if (isPlainObject(l) && Array.isArray(l.shapes))
                        ensureShapeIds(l.shapes);
    if (hasDoc(m))
        mTxn(
            m,
            (h, r) => b().yrs_map_json_to_ydoc(h, r, J(j)),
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
        return withDocMap(v, (h, r) =>
            parseRead(
                b().yrs_map_from_ytype(
                    h,
                    r,
                    sub,
                    isDrawingMap(v),
                    drawingGlyph(v)
                )
            )
        );
    }
    if (v instanceof Y.Array)
        return hasDoc(v)
            ? call(() =>
                  parseRead(
                      b().yrs_array_from_ytype(v.doc!.handle, v.rustRefId)
                  )
              )
            : yArrayToArray(v).map(fromYType);
    return v;
}
export const fromYDrawing = (v: unknown): unknown =>
    v instanceof Y.Map
        ? withDocMap(v, (h, r) =>
              parseRead(b().yrs_map_from_ydrawing(h, r, drawingGlyph(v)))
          )
        : fromYType(v);

export function readLiveIndexedPairIds(
    byId: YMapU,
    order: YArrU,
    arrayKey: string
): string[] {
    if (hasDoc(byId) && hasDoc(order))
        return call(() =>
            P(
                b().yrs_read_indexed_pair_ids(
                    byId.doc!.handle,
                    byId.rustRefId,
                    order.rustRefId,
                    arrayKey
                )
            )
        );
    const d = new Y.Doc(),
        r = d.getMap('r');
    r.set('m', clonePrelim(byId));
    r.set('a', clonePrelim(order));
    try {
        const m = r.get('m') as YMapU,
            a = r.get('a') as YArrU;
        return call(() =>
            P(
                b().yrs_read_indexed_pair_ids(
                    d.handle,
                    m.rustRefId,
                    a.rustRefId,
                    arrayKey
                )
            )
        );
    } finally {
        d.destroy();
    }
}
export const yDocToJson = (m: YMapU): Rec =>
    withDocMap(m, (h, r) => parseRead(b().yrs_font_map_to_json(h, r)) as Rec);
export const ensureCoreUpdateHasGlyphsMap = (u: Uint8Array): Uint8Array =>
    ensureCoreHasGlyphsMapV1(u);
export function getYPath(root: YMapU, path: (string | number)[]): unknown {
    if (!hasDoc(root)) return undefined;
    const env = call(() =>
        P(b().yrs_map_get_path(root.doc!.handle, root.rustRefId, J(path)))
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
    return env.kind === 'undefined'
        ? undefined
        : env.kind === 'ymap'
          ? root.doc!._wrapMap(env.id!)
          : env.kind === 'yarray'
            ? root.doc!._wrapArray(env.id!)
            : env.value;
}
export const stabilizeIndexedMapPath = (
    root: YMapU,
    path: (string | number)[]
): (string | number)[] =>
    hasDoc(root)
        ? P(
              b().yrs_map_stabilize_indexed_path(
                  root.doc!.handle,
                  root.rustRefId,
                  J(path)
              )
          )
        : [...path];

export function diffYArray(arr: YArrU, next: unknown[]): void {
    if (hasDoc(arr)) {
        mTxn(arr, (h, r) => b().yrs_array_diff_json(h, r, J(next)));
        return;
    }
    if (arr.length > 0) arr.delete(0, arr.length);
    if (next.length > 0) arr.insert(0, next.map(toYType));
}
export function setYPath(
    root: YMapU,
    path: (string | number)[],
    value: unknown,
    options?: { insert?: boolean }
): void {
    if (!path.length || !hasDoc(root)) return;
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
    const late = mTxn(
        root,
        (h, r) =>
            P(
                b().yrs_map_set_path(
                    h,
                    r,
                    J(path),
                    has ? J(norm) : '',
                    has,
                    Boolean(options?.insert)
                )
            ) as string[]
    );
    if (late.length) {
        const d = getYPath(
            root,
            path[0] === 'glyphs' ? path.slice(0, 4) : path.slice(0, 2)
        );
        if (isYMap(d)) for (const k of late) lateChild(d, k);
    }
}
export const deleteYPath = (root: YMapU, path: (string | number)[]): void => {
    if (path.length && hasDoc(root))
        mTxn(
            root,
            (h, r) => b().yrs_map_delete_path(h, r, J(path)),
            'Y.Doc delete'
        );
};
