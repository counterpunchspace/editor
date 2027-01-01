/** Thin TS interface to the Rust `yrs` CRDT engine in `counterpunch-core`. */
import {
    getRustDocBackend,
    isCurrentRustDocRuntimeRealm
} from './rust-doc-store';
type B = typeof import('../wasm-dist/babelfont_fontc_web');

export interface YjsUpdateInspection {
    structCount: number;
    minClocks: Record<string, number>;
    maxClocks: Record<string, number>;
    clients: number[];
    parentSubs: string[];
    deleteRanges: Array<[number, number, number]>;
}
/** `[client, clock]` */
export type YjsItemId = [number, number];
/** `[client, clock, length]` */
export type YjsItemRange = [number, number, number];
/** The drawing structures and deletions an update carries. */
export interface UpdateStructures {
    written: Array<{
        item: YjsItemId;
        base: YjsItemId | null;
        structure: string;
    }>;
    deleted: YjsItemRange[];
}
/** Two simultaneous structure edits of a glyph; lists follow its drawings. */
export interface CombinedStructures {
    /** Null when they can’t be combined; `refusal` says why. */
    combined: Array<{
        structure: { shapes: Array<{ id: string; n?: string[] }> };
        /** Ids of the shapes the lost edit changed or added there. */
        ours: string[];
    }> | null;
    refusal: string | null;
    /** The drawings that corresponded to others and now don’t. */
    apart: number[];
}
/**
 * How a map entry stands to its key’s current entry. `lost` holds the asked
 * entry and those it builds on that the current entry does not build on;
 * `rival` is the entry that was written over `common` instead.
 */
export interface MapEntryRelation {
    current: YjsItemId | null;
    common: YjsItemId | null;
    rival: YjsItemId | null;
    lost: YjsItemRange[];
}
/** Where structure entries stand; see `structureEntryStates`. */
export interface StructureEntryStates {
    drawings: Array<{
        /** The entry of the drawing’s map. */
        map: YjsItemId | null;
        drawing: string | null;
        deleted: boolean;
    }>;
    /**
     * Per asked entry its drawing’s index, whether the current structure
     * builds on it, and whether an entry in the asked ranges does. 0: the
     * document does not hold it. 1: it was collected with its drawing.
     */
    states: Array<0 | 1 | [drawing: number, kept: boolean, seen: boolean]>;
}
export type RustUnsentRowVerdict =
    | { verdict: 'integrated' }
    | { verdict: 'ready' }
    | { verdict: 'waiting'; gap?: string | null };
export interface YrsTransaction {
    origin: unknown;
    local: boolean;
    doc: RustYrsDoc;
    beforeState: Map<number, number>;
    afterState: Map<number, number>;
    changed: Map<unknown, Set<string | null>>;
    deleteSet: { clients: Map<number, unknown[]> };
}
type RefTag = { __yrsRef: 'map' | 'array' | 'text'; id: number };
type Ev = 'update' | 'afterTransaction' | 'destroy';
const b = (): B => getRustDocBackend() as unknown as B;
const P = JSON.parse,
    J = JSON.stringify;
const genCid = (): number =>
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
        ? crypto.getRandomValues(new Uint32Array(1))[0]! & 0x7fffffff
        : Math.floor(Math.random() * 0x7fffffff);
const isRef = (v: unknown): v is RefTag =>
    typeof v === 'object' &&
    v !== null &&
    '__yrsRef' in v &&
    typeof (v as RefTag).id === 'number';
const wrap = (doc: RustYrsDoc, raw: unknown): unknown =>
    isRef(raw) ? doc._wrap(raw.__yrsRef, raw.id) : raw;

export const mergeYjsUpdates = (u: ReadonlyArray<Uint8Array>): Uint8Array =>
    !u.length
        ? b().yjs_empty_doc_state()
        : u.length === 1
          ? new Uint8Array(u[0]!)
          : b().yjs_merge_updates(Array.from(u));
export const encodeStateVectorFromUpdateV1 = (u: Uint8Array): Uint8Array =>
    b().yjs_encode_state_vector_from_update(u);
export const diffYjsUpdateV1 = (u: Uint8Array, sv: Uint8Array): Uint8Array =>
    b().yjs_diff_update(u, sv);
export const countEncodedStructsV1 = (u: Uint8Array): number =>
    b().yjs_count_encoded_structs(u);
export const inspectYjsUpdateV1 = (u: Uint8Array): YjsUpdateInspection =>
    P(b().yjs_inspect_update_json(u));
export const structuresInUpdateV1 = (u: Uint8Array): UpdateStructures =>
    P(b().yjs_structures_in_update_json(u));
/** `drawings` is a list of `{base, ours, theirs}` as JSON. */
export const combineStructures = (
    drawings: string,
    orderMatters: boolean
): CombinedStructures => P(b().combine_structures_json(drawings, orderMatters));
export const splitYjsUpdateV1 = (
    u: Uint8Array,
    t: number,
    m: number
): Uint8Array[] | null => b().yjs_split_update(u, t, m) ?? null;
export const assertEncodableStateV1 = (u: Uint8Array, id: string): void => {
    try {
        b().yjs_assert_encodable_state(u, id);
    } catch (e) {
        throw e instanceof Error ? e : new Error(String(e));
    }
};
export const clearBrokenDocumentRust = (id: string): void => {
    b().yjs_clear_broken_document(id);
};
export const ensureCoreHasGlyphsMapV1 = (u: Uint8Array): Uint8Array =>
    b().yjs_ensure_core_has_glyphs_map(u);
export const assertCompleteGlyphStateV1 = (u: Uint8Array, id: string): void => {
    b().yjs_assert_complete_glyph_state(u, id);
};
export const isCompleteDocumentStateV1 = (u: Uint8Array, id: string): boolean =>
    b().yjs_is_complete_document_state(u, id);
export const extractRootMapStringValuesV1 = (
    u: Uint8Array,
    m: string,
    k: string
): string[] => P(b().yjs_extract_root_map_string_values_json(u, m, k));
export const decodeStateVector = (sv: Uint8Array): Map<number, number> =>
    !sv?.byteLength
        ? new Map()
        : new Map(
              Object.entries(
                  P(b().yjs_decode_state_vector_json(sv)) as Record<
                      string,
                      number
                  >
              ).map(([k, v]) => [Number(k), v])
          );

export abstract class YrsAbstractType {
    protected _doc: RustYrsDoc | null = null;
    protected _refId = 0;
    parent: YrsAbstractType | null = null;
    _parentSub: string | null = null;
    _createdInTxnId = 0;
    get rustRefId(): number {
        return this._refId;
    }
    get doc(): RustYrsDoc | null {
        return this._doc;
    }
    get _item(): { parentSub: string | null } | null {
        return this._parentSub !== null ? { parentSub: this._parentSub } : null;
    }
    abstract toJSON(): unknown;
}

export class YrsMap<T = unknown> extends YrsAbstractType {
    private _p: Map<string, unknown> | null;
    private _obs = new Map<
        (...a: unknown[]) => void,
        (u: Uint8Array, o: unknown, d: RustYrsDoc) => void
    >();
    constructor(entries?: Iterable<readonly [string, T]>) {
        super();
        this._p = new Map(
            entries as Iterable<readonly [string, unknown]> | undefined
        );
    }
    static _fromAttached<U = unknown>(doc: RustYrsDoc, id: number): YrsMap<U> {
        const m = new YrsMap<U>();
        m._doc = doc;
        m._refId = id;
        m._p = null;
        return m;
    }
    _attachAndFlush(doc: RustYrsDoc, id: number): void {
        const p = this._p;
        this._doc = doc;
        this._refId = id;
        this._p = null;
        doc._register('map', id, this);
        if (p?.size) for (const [k, v] of p.entries()) this.set(k, v as T);
    }
    get size(): number {
        return this._doc
            ? b().yrs_map_size(this._doc.handle, this._refId)
            : (this._p?.size ?? 0);
    }
    has = (k: string): boolean =>
        this._doc
            ? b().yrs_map_has(this._doc.handle, this._refId, k)
            : (this._p?.has(k) ?? false);
    get = (k: string): T | undefined => {
        if (!this._doc) return this._p?.get(k) as T | undefined;
        const w = wrap(
            this._doc,
            b().yrs_map_get(this._doc.handle, this._refId, k)
        );
        if (w instanceof YrsAbstractType) {
            w.parent = this;
            w._parentSub = k;
        }
        return w as T | undefined;
    };
    set = (k: string, v: T): T => {
        if (!this._doc) {
            this._p!.set(k, v);
            return v;
        }
        const doc = this._doc;
        doc._mutate(() => {
            if (v instanceof YrsAbstractType) {
                v.parent = this;
                v._parentSub = k;
                v._createdInTxnId = doc._currentTxnId;
                if (v instanceof YrsMap)
                    v._attachAndFlush(
                        doc,
                        b().yrs_map_set_new_map(doc.handle, this._refId, k)
                    );
                else if (v instanceof YrsArray)
                    v._attachAndFlush(
                        doc,
                        b().yrs_map_set_new_array(doc.handle, this._refId, k)
                    );
                else if (v instanceof YrsText)
                    v._attach(
                        doc,
                        b().yrs_map_set_new_text(
                            doc.handle,
                            this._refId,
                            k,
                            v._prelimText ?? ''
                        )
                    );
            } else b().yrs_map_set_primitive(doc.handle, this._refId, k, v);
        });
        return v;
    };
    delete = (k: string): void => {
        if (!this._doc) this._p?.delete(k);
        else
            this._doc._mutate(() =>
                b().yrs_map_delete(this._doc!.handle, this._refId, k)
            );
    };
    clear = (): void => {
        if (!this._doc) this._p?.clear();
        else
            this._doc._mutate(() =>
                b().yrs_map_clear(this._doc!.handle, this._refId)
            );
    };
    keys = (): IterableIterator<string> =>
        !this._doc
            ? ((this._p?.keys() ??
                  [][Symbol.iterator]()) as IterableIterator<string>)
            : b()
                  .yrs_map_keys(this._doc.handle, this._refId)
                  [Symbol.iterator]();
    *entries(): IterableIterator<[string, T]> {
        for (const k of this.keys()) yield [k, this.get(k) as T];
    }
    *values(): IterableIterator<T> {
        for (const k of this.keys()) yield this.get(k) as T;
    }
    [Symbol.iterator](): IterableIterator<[string, T]> {
        return this.entries();
    }
    forEach = (cb: (v: T, k: string, m: YrsMap<T>) => void): void => {
        for (const [k, v] of this.entries()) cb(v, k, this);
    };
    toJSON = (): Record<string, unknown> =>
        this._doc
            ? P(b().yrs_ref_map_to_json(this._doc.handle, this._refId))
            : Object.fromEntries(
                  [...(this._p?.entries() ?? [])].map(([k, v]) => [
                      k,
                      v instanceof YrsAbstractType ? v.toJSON() : v
                  ])
              );
    get _map(): Map<string, { id: { client: number; clock: number } }> {
        const doc = this._doc,
            refId = this._refId;
        return {
            get: (key: string) => {
                const raw = doc
                    ? b().yrs_map_item_id_json(doc.handle, refId, key)
                    : null;
                return raw ? { id: P(raw) } : undefined;
            }
        } as unknown as Map<string, { id: { client: number; clock: number } }>;
    }
    /** The item of each key; null for one the map lacks. */
    itemIds = (keys: readonly string[]): Array<YjsItemId | null> => {
        if (!this._doc || !keys.length) return keys.map(() => null);
        const ids = b().yrs_map_item_ids(this._doc.handle, this._refId, [
            ...keys
        ]);
        return keys.map((_key, index) =>
            ids[2 * index] < 0 ? null : [ids[2 * index], ids[2 * index + 1]]
        );
    };
    observe = (cb: (...a: unknown[]) => void): void => {
        if (!this._doc || this._obs.has(cb)) return;
        let last = this.toJSON(),
            lastStr = J(last);
        const h = (_u: Uint8Array, origin: unknown, doc: RustYrsDoc) => {
            const next = this.toJSON(),
                nextStr = J(next);
            if (nextStr === lastStr) return;
            const keysChanged = new Set(
                [
                    ...new Set([...Object.keys(last), ...Object.keys(next)])
                ].filter((k) => J(last[k]) !== J(next[k]))
            );
            last = next;
            lastStr = nextStr;
            cb({ target: this, keysChanged, transaction: { origin, doc } });
        };
        this._obs.set(cb, h);
        this._doc.on('update', h);
    };
    unobserve = (cb: (...a: unknown[]) => void): void => {
        const h = this._obs.get(cb);
        if (h && this._doc) this._doc.off('update', h);
        this._obs.delete(cb);
    };
    observeDeep = (cb: (...a: unknown[]) => void): void => this.observe(cb);
    unobserveDeep = (cb: (...a: unknown[]) => void): void => this.unobserve(cb);
    setJsonTree = (k: string, v: unknown): void => {
        if (!this._doc) this._p!.set(k, v);
        else
            this._doc._mutate(() =>
                b().yrs_map_set_json(this._doc!.handle, this._refId, k, J(v))
            );
    };
}

export class YrsArray<T = unknown> extends YrsAbstractType {
    private _p: unknown[] | null = [];
    static from<U>(items: U[]): YrsArray<U> {
        const a = new YrsArray<U>();
        a.push(items);
        return a;
    }
    static _fromAttached<U = unknown>(
        doc: RustYrsDoc,
        id: number
    ): YrsArray<U> {
        const a = new YrsArray<U>();
        a._doc = doc;
        a._refId = id;
        a._p = null;
        return a;
    }
    _attachAndFlush(doc: RustYrsDoc, id: number): void {
        const p = this._p;
        this._doc = doc;
        this._refId = id;
        this._p = null;
        doc._register('array', id, this);
        if (p?.length) this.insert(0, p as T[]);
    }
    get length(): number {
        return this._doc
            ? b().yrs_array_len(this._doc.handle, this._refId)
            : (this._p?.length ?? 0);
    }
    get = (i: number): T =>
        !this._doc
            ? (this._p![i] as T)
            : (wrap(
                  this._doc,
                  b().yrs_array_get(this._doc.handle, this._refId, i)
              ) as T);
    insert = (index: number, content: T[]): void => {
        if (!content.length) return;
        if (!this._doc) {
            this._p!.splice(index, 0, ...content);
            return;
        }
        const doc = this._doc;
        doc._mutate(() => {
            let pos = index;
            for (const item of content) {
                if (item instanceof YrsMap)
                    item._attachAndFlush(
                        doc,
                        b().yrs_array_insert_new_map(
                            doc.handle,
                            this._refId,
                            pos
                        )
                    );
                else if (item instanceof YrsArray)
                    item._attachAndFlush(
                        doc,
                        b().yrs_array_insert_new_array(
                            doc.handle,
                            this._refId,
                            pos
                        )
                    );
                else if (item instanceof YrsText)
                    item._attach(
                        doc,
                        b().yrs_array_insert_new_text(
                            doc.handle,
                            this._refId,
                            pos,
                            item._prelimText ?? ''
                        )
                    );
                else
                    b().yrs_array_insert_primitive(
                        doc.handle,
                        this._refId,
                        pos,
                        item
                    );
                pos += 1;
            }
        });
    };
    push = (c: T[]): void => this.insert(this.length, c);
    unshift = (c: T[]): void => this.insert(0, c);
    delete = (i: number, len = 1): void => {
        if (len <= 0) return;
        if (!this._doc) this._p!.splice(i, len);
        else
            this._doc._mutate(() =>
                b().yrs_array_delete(this._doc!.handle, this._refId, i, len)
            );
    };
    toArray = (): T[] => {
        if (!this._doc) return [...(this._p ?? [])] as T[];
        // One by one, each item is looked up from the start of the list: too
        // slow for a long glyph order.
        const values = this.toJSON();
        return values.every((v) => typeof v === 'string') &&
            typeof this.get(0) !== 'object'
            ? (values as T[])
            : values.map((_v, i) => this.get(i));
    };
    slice = (s = 0, e?: number): T[] => this.toArray().slice(s, e);
    forEach = (cb: (v: T, i: number, a: YrsArray<T>) => void): void =>
        this.toArray().forEach((v, i) => cb(v, i, this));
    map = <R>(cb: (v: T, i: number, a: YrsArray<T>) => R): R[] =>
        this.toArray().map((v, i) => cb(v, i, this));
    [Symbol.iterator](): IterableIterator<T> {
        return this.toArray()[Symbol.iterator]();
    }
    toJSON = (): unknown[] =>
        !this._doc
            ? (this._p ?? []).map((v) =>
                  v instanceof YrsAbstractType ? v.toJSON() : v
              )
            : P(b().yrs_ref_array_to_json(this._doc.handle, this._refId));
}

export class YrsText extends YrsAbstractType {
    _prelimText: string | null;
    constructor(initial = '') {
        super();
        this._prelimText = initial;
    }
    static _fromAttached(doc: RustYrsDoc, id: number): YrsText {
        const t = new YrsText('');
        t._doc = doc;
        t._refId = id;
        t._prelimText = null;
        return t;
    }
    _attach(doc: RustYrsDoc, id: number): void {
        this._doc = doc;
        this._refId = id;
        this._prelimText = null;
        doc._register('text', id, this);
    }
    get length(): number {
        return this._doc
            ? b().yrs_text_len(this._doc.handle, this._refId)
            : (this._prelimText?.length ?? 0);
    }
    insert = (i: number, s: string): void => {
        if (!s) return;
        if (!this._doc)
            this._prelimText =
                (this._prelimText ?? '').slice(0, i) +
                s +
                (this._prelimText ?? '').slice(i);
        else
            this._doc._mutate(() =>
                b().yrs_text_insert(this._doc!.handle, this._refId, i, s)
            );
    };
    delete = (i: number, len: number): void => {
        if (len <= 0) return;
        if (!this._doc)
            this._prelimText =
                (this._prelimText ?? '').slice(0, i) +
                (this._prelimText ?? '').slice(i + len);
        else
            this._doc._mutate(() =>
                b().yrs_text_delete(this._doc!.handle, this._refId, i, len)
            );
    };
    toString = (): string =>
        this._doc
            ? b().yrs_text_to_string(this._doc.handle, this._refId)
            : (this._prelimText ?? '');
    toJSON = (): string => this.toString();
}

const pendingDestroy: number[] = [];
let draining = false;
const cleanupReg =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<number>((h) => {
              pendingDestroy.push(h);
              if (draining) return;
              draining = true;
              const drain = () => {
                  draining = false;
                  if (!isCurrentRustDocRuntimeRealm()) {
                      pendingDestroy.length = 0;
                      return;
                  }
                  while (pendingDestroy.length) {
                      try {
                          b().yrs_doc_destroy(pendingDestroy.pop()!);
                      } catch {}
                  }
              };
              if (typeof queueMicrotask === 'function') queueMicrotask(drain);
              else Promise.resolve().then(drain);
          })
        : null;

const REF_KIND: Record<'map' | 'array' | 'text', 0 | 1 | 2> = {
    map: 0,
    array: 1,
    text: 2
};
type RefCleanupHeld = {
    docRef: WeakRef<RustYrsDoc>;
    handle: number;
    key: string;
    kind: 0 | 1 | 2;
    id: number;
};
const refCleanupReg =
    typeof FinalizationRegistry !== 'undefined' &&
    typeof WeakRef !== 'undefined'
        ? new FinalizationRegistry<RefCleanupHeld>((held) => {
              if (!isCurrentRustDocRuntimeRealm()) return;
              const doc = held.docRef.deref();
              if (
                  !doc ||
                  doc._isDestroyed ||
                  doc._currentHandle !== held.handle
              )
                  return;
              const cur = doc._getWeakRef(held.key);
              if (cur && cur.deref() !== undefined) return;
              doc._deleteWeakRef(held.key);
              try {
                  const release = (
                      b() as {
                          yrs_doc_release_ref?: (
                              h: number,
                              k: number,
                              id: number
                          ) => boolean;
                      }
                  ).yrs_doc_release_ref;
                  release?.(held.handle, held.kind, held.id);
              } catch {}
          })
        : null;

export class RustYrsDoc {
    private _handle: number;
    private _destroyed = false;
    gc: boolean;
    private _txnDepth = 0;
    private _txnSeq = 0;
    _currentTxnId = 0;
    private _txnSvBefore: Uint8Array | null = null;
    private _txnRec = false;
    private _txnOrigin: unknown = null;
    private _mockPendingStructs: object | null | undefined = undefined;
    private _mockPendingDs: object | null | undefined = undefined;
    private _storeFacade: {
        doc: RustYrsDoc;
        pendingStructs: object | null;
        pendingDs: object | null;
        clients: { forEach: (cb: (s: unknown[], c: number) => void) => void };
    } | null = null;
    private _ls: Record<Ev, Set<(...a: never[]) => void>> = {
        update: new Set(),
        afterTransaction: new Set(),
        destroy: new Set()
    };
    private _refs = new Map<string, WeakRef<YrsAbstractType>>();
    private _selfWeakRef: WeakRef<RustYrsDoc> | null =
        typeof WeakRef !== 'undefined' ? new WeakRef(this) : null;
    readonly share = new Map<string, YrsAbstractType>();

    constructor(opts: { clientId?: number; gc?: boolean } = {}) {
        const skipGc = opts.gc === false;
        this.gc = !skipGc;
        this._handle = b().yrs_doc_create(
            typeof opts.clientId === 'number' ? opts.clientId : genCid(),
            skipGc
        );
        cleanupReg?.register(this, this._handle, this);
    }
    get handle(): number {
        if (this._destroyed) throw new Error('RustYrsDoc has been destroyed');
        return this._handle;
    }
    get clientID(): number {
        return b().yrs_doc_client_id(this.handle);
    }
    set clientID(next: number) {
        if (!Number.isFinite(next) || next < 0 || this.clientID === next)
            return;
        const prev = this.handle,
            state = b().yrs_doc_encode_state_v1(prev),
            nh = b().yrs_doc_create(next, !this.gc);
        if (state.byteLength > 2) b().yrs_doc_apply_update_v1(nh, state);
        cleanupReg?.unregister(this);
        b().yrs_doc_destroy(prev);
        this._handle = nh;
        this._clearRefs();
        cleanupReg?.register(this, this._handle, this);
    }
    private _clearRefs(): void {
        if (refCleanupReg) {
            for (const wr of this._refs.values()) {
                const r = wr.deref();
                if (r) refCleanupReg.unregister(r);
            }
        }
        this._refs.clear();
        this.share.clear();
    }
    get _isDestroyed(): boolean {
        return this._destroyed;
    }
    get _currentHandle(): number {
        return this._handle;
    }
    hasDeletedMapKey(rootName: string, key: string): boolean {
        return (
            (
                b() as unknown as {
                    yrs_doc_has_deleted_map_key?: (
                        handle: number,
                        rootName: string,
                        key: string
                    ) => boolean;
                }
            ).yrs_doc_has_deleted_map_key?.(this.handle, rootName, key) === true
        );
    }
    _getWeakRef = (key: string): WeakRef<YrsAbstractType> | undefined =>
        this._refs.get(key);
    _deleteWeakRef = (key: string): void => {
        this._refs.delete(key);
    };
    private _trackRef = (
        k: 'map' | 'array' | 'text',
        id: number,
        r: YrsAbstractType,
        registerFinalizer: boolean
    ): void => {
        const key = `${k}:${id}`;
        this._refs.set(key, new WeakRef(r));
        if (registerFinalizer && refCleanupReg && this._selfWeakRef) {
            refCleanupReg.register(
                r,
                {
                    docRef: this._selfWeakRef,
                    handle: this._handle,
                    key,
                    kind: REF_KIND[k],
                    id
                },
                r
            );
        }
    };
    _register = (
        k: 'map' | 'array' | 'text',
        id: number,
        r: YrsAbstractType
    ): void => {
        this._trackRef(k, id, r, true);
    };
    _wrap = (
        k: 'map' | 'array' | 'text',
        id: number,
        registerFinalizer = true
    ): YrsAbstractType => {
        const key = `${k}:${id}`;
        let c = this._refs.get(key)?.deref();
        if (!c) {
            c =
                k === 'map'
                    ? YrsMap._fromAttached(this, id)
                    : k === 'array'
                      ? YrsArray._fromAttached(this, id)
                      : YrsText._fromAttached(this, id);
            this._trackRef(k, id, c, registerFinalizer);
        } else if (!registerFinalizer) {
            refCleanupReg?.unregister(c);
        }
        return c;
    };
    _wrapMap = <T = unknown>(id: number): YrsMap<T> =>
        this._wrap('map', id) as YrsMap<T>;
    _wrapArray = <T = unknown>(id: number): YrsArray<T> =>
        this._wrap('array', id) as YrsArray<T>;
    private _root = <T extends YrsAbstractType>(
        k: 'map' | 'array' | 'text',
        n: string,
        id: number
    ): T => {
        const r = this._wrap(k, id, false) as T;
        r._parentSub = n;
        this.share.set(n, r);
        return r;
    };
    getMap = <T = unknown>(n = ''): YrsMap<T> =>
        this._root('map', n, b().yrs_doc_get_map_ref(this.handle, n));
    getArray = <T = unknown>(n = ''): YrsArray<T> =>
        this._root('array', n, b().yrs_doc_get_array_ref(this.handle, n));
    getText = (n = ''): YrsText =>
        this._root('text', n, b().yrs_doc_get_text_ref(this.handle, n));
    on = (ev: Ev, l: (...a: never[]) => void): void => {
        this._ls[ev].add(l);
    };
    once = (ev: 'destroy', l: () => void): void => {
        if (ev === 'destroy') this._ls.destroy.add(l);
    };
    off = (ev: Ev, l: (...a: never[]) => void): void => {
        this._ls[ev].delete(l);
    };
    private _emitAfter = (
        origin: unknown,
        beforeSv: Uint8Array,
        update?: Uint8Array
    ): void => {
        if (!this._ls.afterTransaction.size || this._destroyed) return;
        const changed = new Map<unknown, Set<string | null>>(),
            delClients = new Map<number, unknown[]>();
        if (update && update.byteLength > 2) {
            try {
                const info = inspectYjsUpdateV1(update);
                if (info.structCount > 0)
                    changed.set(this, new Set(info.parentSubs));
                for (const [c, clock, len] of info.deleteRanges) {
                    const l = delClients.get(c) ?? [];
                    l.push({ clock, len });
                    delClients.set(c, l);
                }
            } catch {}
        }
        const tr: YrsTransaction = {
            origin,
            local: origin !== 'remote',
            doc: this,
            beforeState: decodeStateVector(beforeSv),
            afterState: decodeStateVector(this.encodeStateVector()),
            changed,
            deleteSet: { clients: delClients }
        };
        for (const l of [...this._ls.afterTransaction])
            (l as (tr: YrsTransaction, d: RustYrsDoc) => void)(tr, this);
    };
    _mutate = (fn: () => void): void => {
        if (
            this._txnDepth > 0 ||
            (!this._ls.update.size && !this._ls.afterTransaction.size)
        )
            fn();
        else this.transact(fn, null);
    };
    transact<T>(fn: (tr: YrsTransaction) => T, origin: unknown = null): T {
        const track =
            this._ls.update.size > 0 || this._ls.afterTransaction.size > 0;
        let svB: Uint8Array | null = null;
        if (this._txnDepth === 0) {
            this._currentTxnId = ++this._txnSeq;
            svB = this._txnSvBefore =
                this._ls.afterTransaction.size > 0
                    ? this.encodeStateVector()
                    : null;
            this._txnOrigin = origin;
            if (track && !this._destroyed) {
                b().yrs_doc_begin_txn(this.handle);
                this._txnRec = true;
            }
        }
        this._txnDepth += 1;
        const doc = this;
        const capturedSv = svB ?? this._txnSvBefore;
        let cachedBeforeState: Map<number, number> | null = null;
        const tr: YrsTransaction = {
            origin: this._txnOrigin,
            local: this._txnOrigin !== 'remote',
            doc: this,
            get beforeState(): Map<number, number> {
                if (cachedBeforeState === null) {
                    cachedBeforeState = decodeStateVector(
                        capturedSv ?? doc.encodeStateVector()
                    );
                }
                return cachedBeforeState;
            },
            afterState: new Map(),
            changed: new Map(),
            deleteSet: { clients: new Map() }
        };
        try {
            return fn(tr);
        } finally {
            if (--this._txnDepth === 0) {
                this._currentTxnId = 0;
                const sv = this._txnSvBefore,
                    rec = this._txnRec,
                    orig = this._txnOrigin;
                this._txnSvBefore = null;
                this._txnRec = false;
                this._txnOrigin = null;
                let diff: Uint8Array = new Uint8Array(0);
                if (rec && !this._destroyed) {
                    try {
                        diff = b().yrs_doc_end_txn(this.handle);
                    } catch {}
                }
                if (
                    rec &&
                    !this._destroyed &&
                    diff.byteLength > 2 &&
                    this._ls.update.size
                ) {
                    for (const l of [...this._ls.update])
                        (
                            l as (
                                u: Uint8Array,
                                o: unknown,
                                d: RustYrsDoc
                            ) => void
                        )(diff, orig, this);
                }
                if (sv && !this._destroyed) {
                    this._emitAfter(orig, sv, diff);
                }
            }
        }
    }
    private static readonly NETWORK_APPLY_ORIGINS: ReadonlySet<unknown> =
        new Set<unknown>(['system-remote', 'peer-remote', 'cloud-remote']);
    private _applyImpl = (
        parts: readonly Uint8Array[],
        orig: unknown,
        applyFn: () => unknown
    ): boolean => {
        if (!parts.length || !parts[0].byteLength) return false;
        const tUpd = this._ls.update.size > 0,
            tAfter = this._ls.afterTransaction.size > 0;
        const svB = tAfter ? this.encodeStateVector() : null;
        // Network/remote applies never need `observe_update_v1` diff re-encoding
        // (saves ~1.85 MiB transient WASM buffers per apply, CW-59). Local/worker
        // applies still diff so over-broad worker state bytes never re-travel.
        const rec =
            tUpd &&
            !this._txnRec &&
            !RustYrsDoc.NETWORK_APPLY_ORIGINS.has(orig);
        if (rec) b().yrs_doc_begin_txn(this.handle);
        let delta: Uint8Array = parts[0];
        let didChange = true;
        try {
            const res = applyFn();
            didChange = res === undefined ? true : Boolean(res);
        } finally {
            if (rec && !this._destroyed) {
                try {
                    delta = b().yrs_doc_end_txn(this.handle);
                } catch {
                    delta = new Uint8Array(0);
                }
            }
        }
        if (
            tUpd &&
            !this._destroyed &&
            (rec ? delta.byteLength > 2 : didChange)
        )
            for (const l of [...this._ls.update]) {
                const fn = l as (
                    u: Uint8Array,
                    o: unknown,
                    d: RustYrsDoc
                ) => void;
                if (rec) fn(delta, orig, this);
                else for (const part of parts) fn(part, orig, this);
            }
        if (svB) this._emitAfter(orig, svB, didChange ? parts[0] : undefined);
        return didChange;
    };
    encodeState = (sv?: Uint8Array): Uint8Array =>
        sv?.byteLength
            ? b().yrs_doc_encode_diff_v1(this.handle, sv)
            : b().yrs_doc_encode_state_v1(this.handle);
    encodeStateVector = (): Uint8Array =>
        b().yrs_doc_encode_state_vector_v1(this.handle);
    encodeSnapshot = (): Uint8Array =>
        b().yrs_doc_encode_snapshot_v1(this.handle);
    applyUpdate = (u: Uint8Array, o: unknown = null): boolean =>
        this._applyImpl([u], o, () =>
            b().yrs_doc_apply_update_v1(this.handle, u)
        );
    applyUpdateWithIntegrity = (
        u: Uint8Array,
        id: string,
        o: unknown = null
    ): boolean =>
        this._applyImpl([u], o, () =>
            b().yrs_doc_apply_update_with_integrity(this.handle, u, id)
        );
    applyUpdatesWithIntegrity = (
        updates: readonly Uint8Array[],
        id: string,
        o: unknown = null
    ): boolean => {
        const nonEmpty = updates.filter((part) => part.byteLength > 0);
        if (!nonEmpty.length) return false;
        if (nonEmpty.length === 1)
            return this.applyUpdateWithIntegrity(nonEmpty[0], id, o);
        const batchFn = (b() as Record<string, unknown>)
            .yrs_doc_apply_updates_with_integrity as
            | ((handle: number, parts: Uint8Array[], docId: string) => unknown)
            | undefined;
        if (typeof batchFn !== 'function') {
            let anyChanged = false;
            for (const part of nonEmpty)
                if (this.applyUpdateWithIntegrity(part, id, o))
                    anyChanged = true;
            return anyChanged;
        }
        return this._applyImpl(nonEmpty, o, () =>
            batchFn(this.handle, nonEmpty, id)
        );
    };
    takeLastSyncRevisions = (): string[] => {
        if (this._destroyed) return [];
        try {
            return P(b().yrs_doc_take_last_sync_revisions_json(this.handle));
        } catch {
            return [];
        }
    };
    assertEncodable = (id: string): void => {
        if (this._mockPendingStructs)
            throw new Error(
                `ClockGapError: "${id}": this copy holds changes it could not place`
            );
        if (this._mockPendingDs)
            throw new Error(
                `ClockGapError: "${id}": this copy holds deletions it could not place`
            );
        b().yrs_doc_assert_encodable(this.handle, id);
    };
    unsentRowIsIntegrated = (u: Uint8Array): boolean =>
        b().yrs_doc_unsent_row_is_integrated(this.handle, u);
    classifyUnsentRow = (u: Uint8Array, id: string): RustUnsentRowVerdict =>
        P(b().yrs_doc_classify_unsent_row_json(this.handle, u, id));
    keysChangedSinceSnapshot = (r: string, snap: Uint8Array): string[] =>
        P(b().yrs_doc_keys_changed_since_snapshot_json(this.handle, r, snap));
    isUntouchedSeedEntry = (
        r: string,
        k: string,
        c: number,
        clk: number
    ): boolean =>
        b().yrs_doc_is_untouched_seed_entry(this.handle, r, k, c, clk);
    /** All in one walk per drawing; ids the document lacks are allowed. */
    structureEntryStates = (
        items: readonly YjsItemId[],
        ranges: readonly YjsItemRange[]
    ): StructureEntryStates =>
        P(
            b().yrs_doc_structure_entry_states_json(
                this.handle,
                new Float64Array(items.flat()),
                new Float64Array(ranges.flat())
            )
        );
    /** Null when this document does not hold the entry. */
    mapEntryRelation = ([c, clk]: YjsItemId): MapEntryRelation | null =>
        P(b().yrs_doc_map_entry_relation_json(this.handle, c, clk) ?? 'null');
    /** The current structure entry of every drawing of a glyph document. */
    structureEntries = (): Array<{
        drawing: string;
        map: YjsItemId;
        item: YjsItemId;
    }> => P(b().yrs_doc_structure_entries_json(this.handle));
    /**
     * The structure entries `item` builds on that `before` does not, newest
     * first and with `item` itself.
     */
    structureEntriesSince = (
        [c, clk]: YjsItemId,
        before: YjsItemId
    ): YjsItemId[] =>
        P(
            b().yrs_doc_structure_entries_since_json(
                this.handle,
                c,
                clk,
                new Float64Array(before)
            )
        );
    /**
     * What the author of an item had seen of this glyph in that commit: by
     * client, the clock of the newest revision. Empty when that can’t be told.
     */
    commitsSeenByWriter = ([c, clk]: YjsItemId): Map<number, number> =>
        new Map<number, number>(
            P(
                b().yrs_doc_commits_seen_by_writer_json(this.handle, c, clk) ??
                    '[]'
            )
        );
    getStateClock = (c: number): number =>
        b().yrs_doc_get_state_clock(this.handle, c);
    isUpdateNoop = (u: Uint8Array): boolean =>
        b().yrs_doc_is_update_noop(this.handle, u);
    hasNoPendingState = (): boolean =>
        b().yrs_doc_has_no_pending_state(this.handle);
    hasDeletions = (): boolean => b().yrs_doc_has_deletions(this.handle);
    structCount = (): number => b().yrs_doc_struct_count(this.handle);
    get store() {
        if (!this._storeFacade) {
            const s = this;
            this._storeFacade = {
                doc: s,
                get pendingStructs() {
                    return s._mockPendingStructs !== undefined
                        ? s._mockPendingStructs
                        : s.hasNoPendingState()
                          ? null
                          : {};
                },
                set pendingStructs(v: object | null) {
                    s._mockPendingStructs = v;
                },
                get pendingDs() {
                    return s._mockPendingDs !== undefined
                        ? s._mockPendingDs
                        : s.hasNoPendingState()
                          ? null
                          : {};
                },
                set pendingDs(v: object | null) {
                    s._mockPendingDs = v;
                },
                clients: {
                    forEach: (cb: (st: unknown[], c: number) => void) => {
                        const n = s.structCount();
                        if (n > 0) cb({ length: n } as unknown[], s.clientID);
                    }
                }
            };
        }
        return this._storeFacade;
    }
    destroy = (options?: { skipMaterialize?: boolean }): void => {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const cb of [...this._ls.destroy]) {
            try {
                (cb as () => void)();
            } catch {}
        }
        this._ls.destroy.clear();
        this._ls.afterTransaction.clear();
        this._ls.update.clear();
        this._clearRefs();
        cleanupReg?.unregister(this);
        const backend = b() as ReturnType<typeof b> & {
            yrs_doc_destroy_without_materialize?: (handle: number) => void;
        };
        if (
            options?.skipMaterialize === true &&
            typeof backend.yrs_doc_destroy_without_materialize === 'function'
        ) {
            backend.yrs_doc_destroy_without_materialize(this._handle);
        } else {
            backend.yrs_doc_destroy(this._handle);
        }
    };
}

export {
    RustYrsDoc as Doc,
    YrsMap as Map,
    YrsArray as Array,
    YrsText as Text,
    YrsAbstractType as AbstractType
};
export type { YrsTransaction as Transaction };
export type Snapshot = Uint8Array;
export const emptySnapshot: Snapshot = new Uint8Array([0, 0]);
export const getCollectedEncodedByteLength = (
    doc: RustYrsDoc
): number | null => {
    try {
        const backend = b() as ReturnType<typeof b> & {
            yrs_doc_collected_byte_length?: (handle: number) => number;
        };
        if (typeof backend?.yrs_doc_collected_byte_length !== 'function')
            return null;
        return backend.yrs_doc_collected_byte_length(doc.handle);
    } catch {
        return null;
    }
};
export const encodeStateAsUpdate = (
    d: RustYrsDoc,
    sv?: Uint8Array
): Uint8Array => d.encodeState(sv);
export const encodeStateVector = (d: RustYrsDoc): Uint8Array =>
    d.encodeStateVector();
export const applyUpdate = (
    d: RustYrsDoc,
    u: Uint8Array,
    o?: unknown
): boolean => d.applyUpdate(u, o);
export const mergeUpdates = mergeYjsUpdates;
export const encodeStateVectorFromUpdate = encodeStateVectorFromUpdateV1;
export const diffUpdate = diffYjsUpdateV1;
export const snapshot = (d: RustYrsDoc): Snapshot => d.encodeSnapshot();
export const encodeSnapshot = (s: Snapshot): Uint8Array => s;
export const decodeSnapshot = (s: Uint8Array): Snapshot => s;
export const getState = (store: { doc?: RustYrsDoc }, c: number): number =>
    store?.doc ? store.doc.getStateClock(c) : 0;

export class UndoManager {
    private _scope: YrsAbstractType;
    private _doc: RustYrsDoc;
    readonly undoStack: Array<{ before: unknown; after: unknown }> = [];
    readonly redoStack: Array<{ before: unknown; after: unknown }> = [];
    private _cap = true;
    private _last: unknown;
    private _busy = false;
    private _l: () => void;
    constructor(scope: YrsAbstractType) {
        if (!scope.doc)
            throw new Error('UndoManager requires an attached YrsAbstractType');
        this._scope = scope;
        this._doc = scope.doc;
        this._last = P(J(scope.toJSON()));
        this._l = () => {
            if (this._busy) return;
            const next = P(J(this._scope.toJSON()));
            if (J(next) === J(this._last)) return;
            if (!this._cap || !this.undoStack.length) {
                this.undoStack.push({ before: this._last, after: next });
                this._cap = true;
            } else this.undoStack[this.undoStack.length - 1]!.after = next;
            this.redoStack.length = 0;
            this._last = next;
        };
        this._doc.on('update', this._l);
    }
    stopCapturing = (): void => {
        this._cap = false;
    };
    private _step = (
        from: typeof this.undoStack,
        to: typeof this.undoStack,
        key: 'before' | 'after'
    ): void => {
        const e = from.pop();
        if (
            !e ||
            !(this._scope instanceof YrsMap) ||
            !e[key] ||
            typeof e[key] !== 'object'
        )
            return;
        this._busy = true;
        try {
            const map = this._scope as YrsMap<unknown>,
                obj = e[key] as Record<string, unknown>;
            this._doc.transact(() => {
                for (const k of [...map.keys()]) if (!(k in obj)) map.delete(k);
                for (const [k, v] of Object.entries(obj)) {
                    const cur = map.get(k);
                    if (
                        J(
                            cur instanceof YrsAbstractType ? cur.toJSON() : cur
                        ) !== J(v)
                    )
                        map.setJsonTree(k, v);
                }
            });
            to.push(e);
            this._last = P(J(e[key]));
        } finally {
            this._busy = false;
        }
    };
    undo = (): void => this._step(this.undoStack, this.redoStack, 'before');
    redo = (): void => this._step(this.redoStack, this.undoStack, 'after');
    destroy = (): void => this._doc.off('update', this._l);
}

export function decodeUpdate(u: Uint8Array): {
    structs: Array<{ id: { client: number; clock: number }; length: number }>;
    ds: { clients: Map<number, Array<{ clock: number; len: number }>> };
} {
    const info = inspectYjsUpdateV1(u);
    const structs = Object.entries(info.minClocks).map(([k, min]) => ({
        id: { client: Number(k), clock: min },
        length: Math.max(1, (info.maxClocks[k] ?? min) - min)
    }));
    const c0 = info.clients[0] ?? 0,
        m0 = info.minClocks[String(c0)] ?? 0;
    while (structs.length < info.structCount)
        structs.push({ id: { client: c0, clock: m0 }, length: 1 });
    const dsClients = new Map<number, Array<{ clock: number; len: number }>>();
    for (const [c, clock, len] of info.deleteRanges) {
        const l = dsClients.get(c) ?? [];
        l.push({ clock, len });
        dsClients.set(c, l);
    }
    return { structs, ds: { clients: dsClients } };
}
