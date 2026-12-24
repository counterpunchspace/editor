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
    clonePrelim,
    ensureShapeIds,
    generateStableId,
    isPlainObject,
    isYMap,
    prelimFromJson,
    yArrayToArray,
    yMapGet,
    yMapHas,
    yMapKeys
} from './yjs-prelim';

export { generateStableId };
export const DRAWING_GEOMETRY_TOPOLOGY_KEY = 'geometryTopology';
export const DRAWING_NODE_POSITIONS_KEY = 'nodePositionsById';
export const DRAWING_SHAPE_DATA_KEY = 'shapeDataById';
export const DRAWING_FORMAT_SPECIFIC_KEY = 'format_specific';
export const DRAWING_OFFSET_KEY = 'offset';
export const GLYPH_FORMAT_VERSION_KEY = 'formatVersion';
export const GLYPH_FORMAT_VERSION_WITH_OFFSET = 2;
export const INDEXED_MAP_KEYS: Record<string, { byId: string; order: string }> =
    {
        anchors: { byId: 'anchorsById', order: 'anchorOrder' },
        guides: { byId: 'guidesById', order: 'guideOrder' },
        features: { byId: 'featuresById', order: 'featureOrder' }
    };
export const YMAP_INFRASTRUCTURE_KEYS = new Set([
    'kind',
    GLYPH_FORMAT_VERSION_KEY,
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
    name = 'DrawingGeometryIntegrityError';
}
export class MissingDrawingError extends Error {
    name = 'MissingDrawingError';
}

type M = Y.Map<unknown>;
type A = Y.Array<unknown>;
type R = Record<string, unknown>;
type PSeg = (string | number)[];
const J = JSON.stringify,
    P = JSON.parse,
    b = () => getRustDocBackend();
const hasDoc = (t: M | A): boolean => Boolean(t.doc && t.rustRefId > 0);
export const isYTypeNewInCurrentTransaction = (t: M | A): boolean =>
    !t.doc ||
    (t.doc._currentTxnId > 0 && t._createdInTxnId === t.doc._currentTxnId);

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
    t: M | A,
    fn: (h: number, r: number) => T,
    ctx?: string
): T => {
    let out!: T;
    return call(() => {
        t.doc!.transact(() => {
            out = fn(t.doc!.handle, t.rustRefId);
        });
        return out;
    }, ctx);
};
const isDrawingMap = (m: M): boolean =>
    (Boolean(m._item?.parentSub) &&
        m.parent instanceof Y.Map &&
        m.parent._item?.parentSub === 'layers') ||
    yMapHas(m, DRAWING_GEOMETRY_TOPOLOGY_KEY) ||
    yMapHas(m, 'anchorsById') ||
    yMapHas(m, 'guidesById');
const drawingGlyph = (m: M): string | undefined => {
    const gm = m.parent?.parent,
        n = gm instanceof Y.Map ? yMapGet(gm, 'name') : null;
    return typeof n === 'string' ? n : undefined;
};
const lateChild = (dm: M, key: string): void => {
    if (isYTypeNewInCurrentTransaction(dm)) return;
    const g = drawingGlyph(dm);
    recordCollabTrace('drawing-child-map-created-late', g ? [g] : [], {
        drawing:
            typeof dm._item?.parentSub === 'string' ? dm._item.parentSub : null,
        key
    });
};
const parseRead = (raw: string): unknown => {
    const p = P(raw) as R | null;
    if (p && typeof p === 'object' && p.__ydocReadEnvelope === true) {
        for (const tr of p.t as Array<R>)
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
};
function withDocMap<T>(
    m: M,
    fn: (h: number, r: number) => T,
    sync = false,
    ctx?: string
): T {
    if (hasDoc(m))
        return sync
            ? mTxn(m, fn, ctx)
            : call(() => fn(m.doc!.handle, m.rustRefId), ctx);
    const d = new Y.Doc(),
        rt = d.getMap('r');
    rt.set('m', clonePrelim(m));
    try {
        const a = rt.get('m') as M;
        const out = sync
            ? mTxn(a, fn, ctx)
            : call(() => fn(a.doc!.handle, a.rustRefId), ctx);
        if (sync) {
            const nx = (
                P(b().yrs_map_to_prelim_json(d.handle, a.rustRefId)) as {
                    __ym: R;
                }
            ).__ym;
            for (const k of yMapKeys(m)) if (!(k in nx)) m.delete(k);
            for (const [k, v] of Object.entries(nx))
                m.set(k, prelimFromJson(v));
        }
        return out;
    } finally {
        d.destroy();
    }
}
export const encodePackedXY = (x: unknown, y: unknown): string => {
    const nx = Number(x),
        ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny))
        throw new TypeError('Node coordinates must be finite numbers.');
    return `${nx} ${ny}`;
};
export const decodePackedXY = (packed: unknown): { x: number; y: number } => {
    if (typeof packed !== 'string')
        throw new TypeError('Packed node position must be a string.');
    const p = packed.split(' ');
    if (p.length !== 2 || p[0].length === 0 || p[1].length === 0)
        throw new TypeError('Packed node position must be "x y".');
    const x = Number(p[0]),
        y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y))
        throw new TypeError('Packed node position must be "x y".');
    return { x, y };
};
const typeCall = <T>(fn: () => T): T => {
    try {
        return fn();
    } catch (e) {
        throw new TypeError(e instanceof Error ? e.message : String(e));
    }
};
export const encodeGeometryTopology = (t: unknown): string =>
    typeCall(() => b().ydoc_encode_geometry_topology(J(t)));
export const decodeGeometryTopology = (raw: unknown): R => {
    if (typeof raw !== 'string')
        throw new TypeError('geometryTopology must be a JSON string.');
    return typeCall(() => P(b().ydoc_decode_geometry_topology(raw)));
};
export const splitShapesForYDoc = (shapes: unknown[]) => {
    ensureShapeIds(shapes);
    return call(() => P(b().ydoc_split_shapes_for_ydoc(J(shapes)))) as {
        topology: { v: number; g: number; shapes: unknown[] };
        positions: Record<string, string>;
        shapeData: Record<string, R>;
    };
};
export const reconstructShapesFromGeometry = (t: unknown, p: R, s: R): R[] =>
    call(() =>
        P(
            b().ydoc_reconstruct_shapes_from_geometry(
                J(t),
                J(p ?? {}),
                J(s ?? {})
            )
        )
    );
export const writeDrawingGeometry = (
    dm: M,
    shapes: unknown[],
    _toY?: (v: unknown) => unknown,
    _rm?: unknown
): void => {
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
};
export const assertDrawingGeometryComplete = (m: M): void =>
    withDocMap(m, (h, r) => b().yrs_map_assert_drawing_geometry_complete(h, r));
export const readDrawingGeometry = (m: M): R[] | null =>
    withDocMap(m, (h, r) => {
        const raw = b().yrs_map_read_drawing_geometry(h, r);
        return raw == null ? null : P(raw);
    });
export const writeNodePosition = (
    m: M,
    id: string,
    x: number,
    y: number
): void => {
    const pos = yMapGet(m, DRAWING_NODE_POSITIONS_KEY);
    if (!isYMap(pos))
        throw new DrawingGeometryIntegrityError(
            pos === undefined
                ? `The drawing’s geometry has no ${DRAWING_NODE_POSITIONS_KEY} map.`
                : `The drawing’s ${DRAWING_NODE_POSITIONS_KEY} is not a map.`
        );
    const pk = encodePackedXY(x, y);
    if (yMapGet(pos, id) !== pk) pos.set(id, pk);
};
const normalizedNodeFormatSpecificJson = (v: unknown): string => {
    if (!isPlainObject(v)) return '';
    const keys = Object.keys(v);
    if (keys.length === 0) return '';
    return J(v);
};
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
            (p.smooth === true) === (n.smooth === true) &&
            (p.format_specific === n.format_specific ||
                normalizedNodeFormatSpecificJson(p.format_specific) ===
                    normalizedNodeFormatSpecificJson(n.format_specific))
        );
    });
export const normalizeValueForYDocWrite = (v: unknown): unknown => {
    if (!isPlainObject(v)) return v;
    const r = omitRestingDrawingRuntimeKeys(v as R);
    if ('Path' in r || 'Component' in r)
        throw new TypeError(
            'Wrapped shapes are not allowed before writing to Y.Doc.'
        );
    if ('nodes' in r) {
        if (!Array.isArray(r.nodes))
            throw new TypeError('Y.Doc path nodes must be arrays.');
        if (typeof r.closed !== 'boolean')
            throw new TypeError('Y.Doc paths must have a boolean closed flag.');
        return r;
    }
    if ('reference' in r) {
        const nextTransform = toRestingComponentTransform(r.transform);
        if (!('tcenter' in r) && J(nextTransform) === J(r.transform)) return r;
        const { tcenter: _, ...rest } = r;
        return { ...rest, transform: nextTransform };
    }
    return r;
};
export function drawingToYMap(data: R): M {
    const c = toRestingDrawingJson(data, { context: 'Y.Doc write' });
    if (Array.isArray(c.shapes)) ensureShapeIds(c.shapes);
    return prelimFromJson(
        call(() => P(b().ydoc_drawing_to_prelim_json(J(c))))
    ) as M;
}
export const writeDrawingFormatSpecific = (m: M, val: unknown): void => {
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
        ) &&
        hasDoc(m)
    )
        lateChild(m, DRAWING_FORMAT_SPECIFIC_KEY);
};
export const ensureGlyphDrawingsMap = (gm: M): M => {
    const ex = gm.get('layers');
    if (isYMap(ex)) return ex;
    const g = yMapGet(gm, 'name'),
        lbl = typeof g === 'string' ? ` of “${g}”` : '';
    throw new MissingDrawingError(
        ex === undefined
            ? `The drawings${lbl} are missing from the document. Drawings are only created together with their glyph.`
            : `The drawings${lbl} are not stored as a map keyed by drawing id.`
    );
};
export const createGlyphDrawingsMap = (gm: M): M => {
    if (gm.get('layers') !== undefined)
        throw new MissingDrawingError(
            'This glyph already has drawings; they are created only once, with the glyph.'
        );
    const d = new Y.Map<unknown>();
    gm.set('layers', d);
    if (gm.get('layerOrder') === undefined)
        gm.set('layerOrder', new Y.Array<unknown>());
    return d;
};
export function applyDrawingDelta(
    fm: M,
    gn: string,
    did: string,
    data: R
): void {
    const gs = fm.get('glyphs');
    const gm = isYMap(gs)
        ? gs.get(gn)
        : fm.get('layers') !== undefined || fm.get('name') === gn
          ? fm
          : null;
    if (!isYMap(gm))
        throw new MissingDrawingError(
            `Glyph “${gn}” is missing from the document; its drawing “${did}” cannot be written.`
        );
    const dm = ensureGlyphDrawingsMap(gm).get(did);
    const c = toRestingDrawingJson(data, {
        existing: isYMap(dm)
            ? { is_background: dm.get('is_background') }
            : undefined,
        mode: isYMap(dm) ? 'delta' : 'replace',
        context: 'Y.Doc write'
    });
    if (Array.isArray(c.shapes)) ensureShapeIds(c.shapes);
    const late = withDocMap(
        fm,
        (h, r) =>
            P(
                b().yrs_map_apply_drawing_delta(
                    h,
                    r,
                    gn,
                    did,
                    J(normalizeValueForYDocWrite(c))
                )
            ) as string[],
        true
    );
    if (isYMap(dm)) for (const k of late) lateChild(dm, k);
}
export const mergeDrawingDeltaIntoYMap = (
    dm: M,
    delta: R,
    _w?: (m: M, k: string, v: unknown) => void
): void => {
    if (hasDoc(dm))
        for (const k of mTxn(
            dm,
            (h, r) =>
                P(b().yrs_map_merge_drawing_delta(h, r, J(delta))) as string[]
        ))
            lateChild(dm, k);
};
export const settleYDrawingFromRustDoc = (
    docHandle: number,
    yDrawingMap: M,
    glyphName: string,
    drawingId: string,
    captureBefore: boolean
): {
    changed: boolean;
    late: string[];
    beforeJson?: R;
} | null => {
    if (!hasDoc(yDrawingMap)) return null;
    const backend = b();
    if (typeof backend.rust_doc_drawing_merge_to_yrs !== 'function')
        return null;
    const res = mTxn(yDrawingMap, (h, r) => {
        const raw = backend.rust_doc_drawing_merge_to_yrs!(
            docHandle,
            h,
            r,
            glyphName,
            drawingId,
            Boolean(captureBefore)
        );
        return typeof raw === 'string' && raw.length > 0
            ? (P(raw) as {
                  changed?: boolean;
                  late?: string[];
                  beforeJson?: R;
              } | null)
            : null;
    });
    if (!res || typeof res !== 'object') return null;
    const late = Array.isArray(res.late) ? res.late : [];
    for (const k of late) lateChild(yDrawingMap, k);
    return {
        changed: Boolean(res.changed),
        late,
        ...(res.beforeJson !== undefined ? { beforeJson: res.beforeJson } : {})
    };
};
export const computeYDrawingFingerprint = (yDrawingMap: M): string | null => {
    if (!hasDoc(yDrawingMap)) return null;
    const backend = b();
    if (typeof backend.yrs_map_drawing_fingerprint !== 'function') return null;
    const fp = call(() =>
        backend.yrs_map_drawing_fingerprint!(
            yDrawingMap.doc!.handle,
            yDrawingMap.rustRefId
        )
    );
    return typeof fp === 'string' && fp.length > 0 ? fp : null;
};
export const buildDrawingDiffDeltaWithOldValues = (
    d: R,
    base: R | null | undefined,
    id: string,
    _clone: <T>(v: T) => T,
    opts?: {
        preserveOmittedFields?: boolean;
        includeOldValues?: boolean;
        isEqual?: (a: unknown, b: unknown) => boolean;
    }
): { delta: R; oldValues: R } | null => {
    const raw = b().ydoc_build_drawing_diff_delta(
        J(d),
        base ? J(base) : undefined,
        id,
        Boolean(opts?.preserveOmittedFields),
        opts?.includeOldValues !== false
    );
    return raw ? P(raw) : null;
};
export const buildDrawingDiffDelta = (
    d: R,
    base: R | null | undefined,
    id: string,
    c: <T>(v: T) => T
) =>
    buildDrawingDiffDeltaWithOldValues(d, base, id, c, {
        includeOldValues: false
    })?.delta ?? null;
export const applyIndexedMapArray = (
    m: M,
    k: string,
    next: unknown[]
): void => {
    const mp = INDEXED_MAP_KEYS[k];
    if (!mp) return;
    const res = withDocMap(
        m,
        (h, r) =>
            P(b().yrs_map_apply_indexed_array(h, r, k, J(next))) as {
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
    if (hasDoc(m)) for (const lk of res.late) lateChild(m, lk);
};
export const replaceYMapContents = (m: M, next: R): void => {
    const norm = { ...(normalizeValueForYDocWrite(next) as R) };
    if ('code' in next && next.code === undefined && m.has('code'))
        norm.code = m.get('code');
    withDocMap(m, (h, r) => b().yrs_map_replace_contents(h, r, J(norm)), true);
};
export const toYType = (v: unknown): unknown => {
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
};
export const fillGlyphYMap = (g: R, m: M): void => {
    withDocMap(
        m,
        (h, r) => b().yrs_map_fill_glyph(h, r, J(g)),
        true,
        'glyph creation'
    );
};
export const fillGlyphYMapFromRustDoc = (
    docHandle: number,
    glyphIndex: number,
    glyphRootMap: M
): { id: string; name: string } | null => {
    if (!hasDoc(glyphRootMap)) return null;
    const backend = b();
    if (typeof backend.yrs_map_fill_glyph_from_doc_store !== 'function')
        return null;
    const raw = mTxn(
        glyphRootMap,
        (h, r) =>
            backend.yrs_map_fill_glyph_from_doc_store!(
                docHandle,
                glyphIndex,
                h,
                r
            ),
        'glyph creation'
    );
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const parsed = P(raw) as { id?: unknown; name?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const id = typeof parsed.id === 'string' ? parsed.id : '';
    if (!id) return null;
    const name =
        typeof parsed.name === 'string' && parsed.name.length > 0
            ? parsed.name
            : id;
    return { id, name };
};
export const jsonToCoreFontMap = (j: R, m: M): void => {
    withDocMap(m, (h, r) => b().yrs_map_json_to_core_font(h, r, J(j)), true);
};
export const jsonToYDoc = (j: R, m: M): void => {
    if (Array.isArray(j.glyphs))
        for (const g of j.glyphs)
            if (isPlainObject(g) && Array.isArray(g.layers))
                for (const l of g.layers)
                    if (isPlainObject(l) && Array.isArray(l.shapes))
                        ensureShapeIds(l.shapes);
    withDocMap(
        m,
        (h, r) => b().yrs_map_json_to_ydoc(h, r, J(j)),
        true,
        'glyph creation'
    );
};
export const fromYType = (v: unknown): unknown => {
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
};
export const fromYDrawing = (v: unknown): unknown =>
    v instanceof Y.Map
        ? withDocMap(v, (h, r) =>
              parseRead(b().yrs_map_from_ydrawing(h, r, drawingGlyph(v)))
          )
        : fromYType(v);
export const readLiveIndexedPairIds = (
    byId: M,
    order: A,
    k: string
): string[] => {
    if (hasDoc(byId) && hasDoc(order))
        return call(() =>
            P(
                b().yrs_read_indexed_pair_ids(
                    byId.doc!.handle,
                    byId.rustRefId,
                    order.rustRefId,
                    k
                )
            )
        );
    const d = new Y.Doc(),
        r = d.getMap('r');
    r.set('m', clonePrelim(byId));
    r.set('a', clonePrelim(order));
    try {
        return call(() =>
            P(
                b().yrs_read_indexed_pair_ids(
                    d.handle,
                    (r.get('m') as M).rustRefId,
                    (r.get('a') as A).rustRefId,
                    k
                )
            )
        );
    } finally {
        d.destroy();
    }
};
export const yDocToJson = (m: M): R =>
    withDocMap(m, (h, r) => parseRead(b().yrs_font_map_to_json(h, r)) as R);
export const ensureCoreUpdateHasGlyphsMap = (u: Uint8Array): Uint8Array => {
    const out = ensureCoreHasGlyphsMapV1(u);
    return out.byteLength === u.byteLength && out.every((v, i) => v === u[i])
        ? u
        : out;
};
export const getYPath = (root: M, path: PSeg): unknown => {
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
};
export const stabilizeIndexedMapPath = (root: M, path: PSeg): PSeg =>
    hasDoc(root)
        ? P(
              b().yrs_map_stabilize_indexed_path(
                  root.doc!.handle,
                  root.rustRefId,
                  J(path)
              )
          )
        : [...path];
export const diffYArray = (arr: A, next: unknown[]): void => {
    if (hasDoc(arr)) {
        mTxn(arr, (h, r) => b().yrs_array_diff_json(h, r, J(next)));
        return;
    }
    if (arr.length > 0) arr.delete(0, arr.length);
    if (next.length > 0) arr.insert(0, next.map(toYType));
};
export const setYPath = (
    root: M,
    path: PSeg,
    value: unknown,
    options?: { insert?: boolean }
): void => {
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
};
export const setYDrawingNodePositionsBatch = (
    root: M,
    drawingId: string,
    entries: Array<[string, unknown]>
): boolean => {
    if (!entries.length || !hasDoc(root)) return false;
    const backend = b();
    if (typeof backend.yrs_drawing_set_node_positions !== 'function')
        return false;
    const normalizedEntries = entries.map(([nodeId, value]) => [
        nodeId,
        value !== undefined ? normalizeValueForYDocWrite(value) : null
    ]);
    const late = mTxn(root, (h, r) => {
        const raw = backend.yrs_drawing_set_node_positions!(
            h,
            r,
            drawingId,
            J(normalizedEntries)
        );
        if (typeof raw === 'string' && raw.length > 0) {
            const parsed = P(raw);
            return Array.isArray(parsed) ? (parsed as string[]) : [];
        }
        return [];
    });
    if (late.length) {
        const d = getYPath(root, ['layers', drawingId]);
        if (isYMap(d)) for (const k of late) lateChild(d, k);
    }
    return true;
};
export const deleteYPath = (root: M, path: PSeg): void => {
    if (path.length && hasDoc(root))
        mTxn(
            root,
            (h, r) => b().yrs_map_delete_path(h, r, J(path)),
            'Y.Doc delete'
        );
};
