/**
 * Thin TS interface to the Rust `yrs` CRDT engine in `counterpunch-core`.
 */
import { getRustDocBackend } from './rust-doc-store';
type FullYrsBackend = typeof import('../wasm-dist/babelfont_fontc_web');

export interface YjsUpdateInspection {
    structCount: number;
    minClocks: Record<string, number>;
    maxClocks: Record<string, number>;
    clients: number[];
    parentSubs: string[];
    deleteRanges: Array<[number, number, number]>;
}
export type RustUnsentRowVerdict =
    | { verdict: 'integrated' }
    | { verdict: 'ready' }
    | { verdict: 'waiting'; gap?: string | null };
interface YrsRefTag {
    __yrsRef: 'map' | 'array' | 'text';
    id: number;
}
export interface YrsTransaction {
    origin: unknown;
    local: boolean;
    doc: RustYrsDoc;
    beforeState: Map<number, number>;
    afterState: Map<number, number>;
    changed: Map<unknown, Set<string | null>>;
    deleteSet: { clients: Map<number, unknown[]> };
}

const b = (): FullYrsBackend =>
    getRustDocBackend() as unknown as FullYrsBackend;
const genClientId = (): number => {
    if (
        typeof crypto !== 'undefined' &&
        typeof crypto.getRandomValues === 'function'
    ) {
        const buf = new Uint32Array(1);
        crypto.getRandomValues(buf);
        return buf[0]! & 0x7fffffff;
    }
    return Math.floor(Math.random() * 0x7fffffff);
};
const isRef = (v: unknown): v is YrsRefTag =>
    typeof v === 'object' &&
    v !== null &&
    '__yrsRef' in v &&
    typeof (v as YrsRefTag).id === 'number';
const wrap = (doc: RustYrsDoc, raw: unknown): unknown =>
    !isRef(raw)
        ? raw
        : raw.__yrsRef === 'map'
          ? doc._wrapMap(raw.id)
          : raw.__yrsRef === 'array'
            ? doc._wrapArray(raw.id)
            : doc._wrapText(raw.id);

export const emptyDocStateV1 = (): Uint8Array => b().yjs_empty_doc_state();
export const mergeYjsUpdates = (u: ReadonlyArray<Uint8Array>): Uint8Array =>
    !u.length
        ? emptyDocStateV1()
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
    JSON.parse(b().yjs_inspect_update_json(u));
export const splitYjsUpdateV1 = (
    u: Uint8Array,
    target: number,
    max: number
): Uint8Array[] | null => b().yjs_split_update(u, target, max) ?? null;
export const assertEncodableStateV1 = (bytes: Uint8Array, id: string): void => {
    b().yjs_assert_encodable_state(bytes, id);
};
export const listBrokenDocumentsRust = (): Array<{
    documentId: string;
    reason: string;
    detail?: string;
}> => JSON.parse(b().yjs_list_broken_documents_json());
export const clearBrokenDocumentRust = (id: string): void => {
    b().yjs_clear_broken_document(id);
};
export const clearAllBrokenDocumentsRust = (): void => {
    b().yjs_clear_all_broken_documents();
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
    mapName: string,
    keyName: string
): string[] =>
    JSON.parse(
        b().yjs_extract_root_map_string_values_json(u, mapName, keyName)
    );
export function decodeStateVector(sv: Uint8Array): Map<number, number> {
    const out = new Map<number, number>();
    if (!sv?.byteLength) return out;
    for (const [k, v] of Object.entries(
        JSON.parse(b().yjs_decode_state_vector_json(sv)) as Record<
            string,
            number
        >
    ))
        out.set(Number(k), v);
    return out;
}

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
    private _prelim: Map<string, unknown> | null;
    private _obs = new Map<
        (...a: unknown[]) => void,
        (u: Uint8Array, o: unknown, d: RustYrsDoc) => void
    >();
    get _prelimMap(): Map<string, unknown> | null {
        return this._prelim;
    }
    constructor(entries?: Iterable<readonly [string, T]>) {
        super();
        this._prelim = new Map();
        if (entries) for (const [k, v] of entries) this._prelim.set(k, v);
    }
    static _fromAttached<U = unknown>(doc: RustYrsDoc, id: number): YrsMap<U> {
        const m = new YrsMap<U>();
        m._doc = doc;
        m._refId = id;
        m._prelim = null;
        return m;
    }
    _attachAndFlush(doc: RustYrsDoc, id: number): void {
        const p = this._prelim;
        this._doc = doc;
        this._refId = id;
        this._prelim = null;
        doc._registerMap(id, this);
        if (p?.size) for (const [k, v] of p.entries()) this.set(k, v as T);
    }
    get size(): number {
        return this._doc
            ? b().yrs_map_size(this._doc.handle, this._refId)
            : (this._prelim?.size ?? 0);
    }
    has(k: string): boolean {
        return this._doc
            ? b().yrs_map_has(this._doc.handle, this._refId, k)
            : (this._prelim?.has(k) ?? false);
    }
    get(k: string): T | undefined {
        if (!this._doc) return this._prelim?.get(k) as T | undefined;
        const w = wrap(
            this._doc,
            b().yrs_map_get(this._doc.handle, this._refId, k)
        );
        if (w instanceof YrsAbstractType) {
            w.parent = this;
            w._parentSub = k;
        }
        return w as T | undefined;
    }
    set(k: string, v: T): T {
        if (!this._doc) {
            this._prelim!.set(k, v);
            return v;
        }
        const doc = this._doc;
        doc._mutate(() => {
            if (v instanceof YrsMap) {
                const id = b().yrs_map_set_new_map(doc.handle, this._refId, k);
                v.parent = this;
                v._parentSub = k;
                v._createdInTxnId = doc._currentTxnId;
                v._attachAndFlush(doc, id);
            } else if (v instanceof YrsArray) {
                const id = b().yrs_map_set_new_array(
                    doc.handle,
                    this._refId,
                    k
                );
                v.parent = this;
                v._parentSub = k;
                v._createdInTxnId = doc._currentTxnId;
                v._attachAndFlush(doc, id);
            } else if (v instanceof YrsText) {
                const id = b().yrs_map_set_new_text(
                    doc.handle,
                    this._refId,
                    k,
                    v._prelimText ?? ''
                );
                v.parent = this;
                v._parentSub = k;
                v._createdInTxnId = doc._currentTxnId;
                v._attach(doc, id);
            } else b().yrs_map_set_primitive(doc.handle, this._refId, k, v);
        });
        return v;
    }
    delete(k: string): void {
        if (!this._doc) this._prelim?.delete(k);
        else
            this._doc._mutate(() =>
                b().yrs_map_delete(this._doc!.handle, this._refId, k)
            );
    }
    clear(): void {
        if (!this._doc) this._prelim?.clear();
        else
            this._doc._mutate(() =>
                b().yrs_map_clear(this._doc!.handle, this._refId)
            );
    }
    keys(): IterableIterator<string> {
        return !this._doc
            ? ((this._prelim?.keys() ??
                  [][Symbol.iterator]()) as IterableIterator<string>)
            : b()
                  .yrs_map_keys(this._doc.handle, this._refId)
                  [Symbol.iterator]();
    }
    *entries(): IterableIterator<[string, T]> {
        for (const k of this.keys()) yield [k, this.get(k) as T];
    }
    *values(): IterableIterator<T> {
        for (const k of this.keys()) yield this.get(k) as T;
    }
    [Symbol.iterator](): IterableIterator<[string, T]> {
        return this.entries();
    }
    forEach(cb: (v: T, k: string, m: YrsMap<T>) => void): void {
        for (const [k, v] of this.entries()) cb(v, k, this);
    }
    toJSON(): Record<string, unknown> {
        if (!this._doc) {
            const out: Record<string, unknown> = {};
            if (this._prelim)
                for (const [k, v] of this._prelim.entries())
                    out[k] = v instanceof YrsAbstractType ? v.toJSON() : v;
            return out;
        }
        return JSON.parse(
            b().yrs_ref_map_to_json(this._doc.handle, this._refId)
        );
    }
    get _map(): Map<string, { id: { client: number; clock: number } }> {
        const doc = this._doc,
            refId = this._refId;
        return {
            get(key: string) {
                const raw = doc
                    ? b().yrs_map_item_id_json(doc.handle, refId, key)
                    : null;
                return raw
                    ? {
                          id: JSON.parse(raw) as {
                              client: number;
                              clock: number;
                          }
                      }
                    : undefined;
            }
        } as unknown as Map<string, { id: { client: number; clock: number } }>;
    }
    observe(cb: (...a: unknown[]) => void): void {
        if (!this._doc || this._obs.has(cb)) return;
        let last = this.toJSON(),
            lastStr = JSON.stringify(last);
        const h = (_u: Uint8Array, origin: unknown, doc: RustYrsDoc) => {
            const next = this.toJSON(),
                nextStr = JSON.stringify(next);
            if (nextStr === lastStr) return;
            const keysChanged = new Set<string>();
            for (const k of new Set([
                ...Object.keys(last),
                ...Object.keys(next)
            ]))
                if (JSON.stringify(last[k]) !== JSON.stringify(next[k]))
                    keysChanged.add(k);
            last = next;
            lastStr = nextStr;
            cb({ target: this, keysChanged, transaction: { origin, doc } });
        };
        this._obs.set(cb, h);
        this._doc.on('update', h);
    }
    unobserve(cb: (...a: unknown[]) => void): void {
        const h = this._obs.get(cb);
        if (h && this._doc) this._doc.off('update', h);
        this._obs.delete(cb);
    }
    observeDeep(cb: (...a: unknown[]) => void): void {
        this.observe(cb);
    }
    unobserveDeep(cb: (...a: unknown[]) => void): void {
        this.unobserve(cb);
    }
    setJsonTree(k: string, v: unknown): void {
        if (!this._doc) {
            this._prelim!.set(k, v);
            return;
        }
        this._doc._mutate(() =>
            b().yrs_map_set_json(
                this._doc!.handle,
                this._refId,
                k,
                JSON.stringify(v)
            )
        );
    }
}

export class YrsArray<T = unknown> extends YrsAbstractType {
    private _prelim: unknown[] | null = [];
    get _prelimArr(): unknown[] | null {
        return this._prelim;
    }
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
        a._prelim = null;
        return a;
    }
    _attachAndFlush(doc: RustYrsDoc, id: number): void {
        const p = this._prelim;
        this._doc = doc;
        this._refId = id;
        this._prelim = null;
        doc._registerArray(id, this);
        if (p?.length) this.insert(0, p as T[]);
    }
    get length(): number {
        return this._doc
            ? b().yrs_array_len(this._doc.handle, this._refId)
            : (this._prelim?.length ?? 0);
    }
    get(i: number): T {
        return !this._doc
            ? (this._prelim![i] as T)
            : (wrap(
                  this._doc,
                  b().yrs_array_get(this._doc.handle, this._refId, i)
              ) as T);
    }
    insert(index: number, content: T[]): void {
        if (!content.length) return;
        if (!this._doc) {
            this._prelim!.splice(index, 0, ...content);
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
    }
    push(c: T[]): void {
        this.insert(this.length, c);
    }
    unshift(c: T[]): void {
        this.insert(0, c);
    }
    delete(i: number, len = 1): void {
        if (len <= 0) return;
        if (!this._doc) this._prelim!.splice(i, len);
        else
            this._doc._mutate(() =>
                b().yrs_array_delete(this._doc!.handle, this._refId, i, len)
            );
    }
    toArray(): T[] {
        if (!this._doc) return [...(this._prelim ?? [])] as T[];
        return Array.from({ length: this.length }, (_v, i) => this.get(i));
    }
    slice(s = 0, e?: number): T[] {
        return this.toArray().slice(s, e);
    }
    forEach(cb: (v: T, i: number, a: YrsArray<T>) => void): void {
        this.toArray().forEach((v, i) => cb(v, i, this));
    }
    map<R>(cb: (v: T, i: number, a: YrsArray<T>) => R): R[] {
        return this.toArray().map((v, i) => cb(v, i, this));
    }
    [Symbol.iterator](): IterableIterator<T> {
        return this.toArray()[Symbol.iterator]();
    }
    toJSON(): unknown[] {
        return !this._doc
            ? (this._prelim ?? []).map((v) =>
                  v instanceof YrsAbstractType ? v.toJSON() : v
              )
            : JSON.parse(
                  b().yrs_ref_array_to_json(this._doc.handle, this._refId)
              );
    }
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
        doc._registerText(id, this);
    }
    get length(): number {
        return this._doc
            ? b().yrs_text_len(this._doc.handle, this._refId)
            : (this._prelimText?.length ?? 0);
    }
    insert(i: number, s: string): void {
        if (!s) return;
        if (!this._doc) {
            const c = this._prelimText ?? '';
            this._prelimText = c.slice(0, i) + s + c.slice(i);
        } else
            this._doc._mutate(() =>
                b().yrs_text_insert(this._doc!.handle, this._refId, i, s)
            );
    }
    delete(i: number, len: number): void {
        if (len <= 0) return;
        if (!this._doc) {
            const c = this._prelimText ?? '';
            this._prelimText = c.slice(0, i) + c.slice(i + len);
        } else
            this._doc._mutate(() =>
                b().yrs_text_delete(this._doc!.handle, this._refId, i, len)
            );
    }
    toString(): string {
        return this._doc
            ? b().yrs_text_to_string(this._doc.handle, this._refId)
            : (this._prelimText ?? '');
    }
    toJSON(): string {
        return this.toString();
    }
}

const pendingDestroy: number[] = [];
let drainScheduled = false;
function scheduleDestroy(h: number): void {
    pendingDestroy.push(h);
    if (drainScheduled) return;
    drainScheduled = true;
    const drain = () => {
        drainScheduled = false;
        while (pendingDestroy.length) {
            try {
                b().yrs_doc_destroy(pendingDestroy.pop()!);
            } catch {}
        }
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(drain);
    else Promise.resolve().then(drain);
}
const cleanupReg =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<number>(scheduleDestroy)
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
    private _updL = new Set<
        (u: Uint8Array, o: unknown, d: RustYrsDoc) => void
    >();
    private _afterL = new Set<(tr: YrsTransaction, d: RustYrsDoc) => void>();
    private _destL = new Set<() => void>();
    private _maps = new Map<number, YrsMap<unknown>>();
    private _arrays = new Map<number, YrsArray<unknown>>();
    private _texts = new Map<number, YrsText>();
    readonly share = new Map<string, YrsAbstractType>();

    constructor(opts: { clientId?: number; gc?: boolean } = {}) {
        const skipGc = opts.gc === false;
        this.gc = !skipGc;
        this._handle = b().yrs_doc_create(
            typeof opts.clientId === 'number' ? opts.clientId : genClientId(),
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
        this._maps.clear();
        this._arrays.clear();
        this._texts.clear();
        cleanupReg?.register(this, this._handle, this);
    }
    _registerMap(id: number, m: YrsMap<unknown>): void {
        this._maps.set(id, m);
    }
    _registerArray(id: number, a: YrsArray<unknown>): void {
        this._arrays.set(id, a);
    }
    _registerText(id: number, t: YrsText): void {
        this._texts.set(id, t);
    }
    _wrapMap<T = unknown>(id: number): YrsMap<T> {
        let c = this._maps.get(id);
        if (!c) {
            c = YrsMap._fromAttached(this, id);
            this._maps.set(id, c);
        }
        return c as YrsMap<T>;
    }
    _wrapArray<T = unknown>(id: number): YrsArray<T> {
        let c = this._arrays.get(id);
        if (!c) {
            c = YrsArray._fromAttached(this, id);
            this._arrays.set(id, c);
        }
        return c as YrsArray<T>;
    }
    _wrapText(id: number): YrsText {
        let c = this._texts.get(id);
        if (!c) {
            c = YrsText._fromAttached(this, id);
            this._texts.set(id, c);
        }
        return c;
    }
    getMap<T = unknown>(n = ''): YrsMap<T> {
        const m = this._wrapMap<T>(b().yrs_doc_get_map_ref(this.handle, n));
        m._parentSub = n;
        this.share.set(n, m);
        return m;
    }
    getArray<T = unknown>(n = ''): YrsArray<T> {
        const a = this._wrapArray<T>(b().yrs_doc_get_array_ref(this.handle, n));
        a._parentSub = n;
        this.share.set(n, a);
        return a;
    }
    getText(n = ''): YrsText {
        const t = this._wrapText(b().yrs_doc_get_text_ref(this.handle, n));
        t._parentSub = n;
        this.share.set(n, t);
        return t;
    }
    on(
        ev: 'update' | 'afterTransaction' | 'destroy',
        l: (...a: never[]) => void
    ): void {
        (ev === 'update'
            ? this._updL
            : ev === 'afterTransaction'
              ? this._afterL
              : this._destL
        ).add(l as never);
    }
    once(ev: 'destroy', l: () => void): void {
        if (ev === 'destroy') this._destL.add(l);
    }
    off(
        ev: 'update' | 'afterTransaction' | 'destroy',
        l: (...a: never[]) => void
    ): void {
        (ev === 'update'
            ? this._updL
            : ev === 'afterTransaction'
              ? this._afterL
              : this._destL
        ).delete(l as never);
    }
    private _buildTr(
        origin: unknown,
        beforeSv: Uint8Array,
        afterSv: Uint8Array,
        update?: Uint8Array
    ): YrsTransaction {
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
        return {
            origin,
            local: origin !== 'remote',
            doc: this,
            beforeState: decodeStateVector(beforeSv),
            afterState: decodeStateVector(afterSv),
            changed,
            deleteSet: { clients: delClients }
        };
    }
    _mutate(fn: () => void): void {
        if (this._txnDepth > 0 || (!this._updL.size && !this._afterL.size))
            fn();
        else this.transact(fn, null);
    }
    transact<T>(fn: (tr: YrsTransaction) => T, origin: unknown = null): T {
        const track = this._updL.size > 0 || this._afterL.size > 0;
        let svBefore: Uint8Array | null = null;
        if (this._txnDepth === 0) {
            this._currentTxnId = ++this._txnSeq;
            svBefore = this._txnSvBefore = track
                ? this.encodeStateVector()
                : null;
            this._txnOrigin = origin;
            if (track && !this._destroyed) {
                b().yrs_doc_begin_txn(this.handle);
                this._txnRec = true;
            }
        }
        this._txnDepth += 1;
        const tr: YrsTransaction = {
            origin: this._txnOrigin,
            local: this._txnOrigin !== 'remote',
            doc: this,
            beforeState: decodeStateVector(
                svBefore ?? this.encodeStateVector()
            ),
            afterState: new Map(),
            changed: new Map(),
            deleteSet: { clients: new Map() }
        };
        try {
            return fn(tr);
        } finally {
            this._txnDepth -= 1;
            if (this._txnDepth === 0) {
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
                if (sv && !this._destroyed) {
                    if (diff.byteLength > 2 && this._updL.size)
                        for (const l of [...this._updL]) l(diff, orig, this);
                    if (this._afterL.size) {
                        const fin = this._buildTr(
                            orig,
                            sv,
                            this.encodeStateVector(),
                            diff
                        );
                        for (const l of [...this._afterL]) l(fin, this);
                    }
                }
            }
        }
    }
    encodeState(sv?: Uint8Array): Uint8Array {
        return sv?.byteLength
            ? b().yrs_doc_encode_diff_v1(this.handle, sv)
            : b().yrs_doc_encode_state_v1(this.handle);
    }
    encodeDiff(sv: Uint8Array): Uint8Array {
        return b().yrs_doc_encode_diff_v1(this.handle, sv);
    }
    encodeStateVector(): Uint8Array {
        return b().yrs_doc_encode_state_vector_v1(this.handle);
    }
    encodeSnapshot(): Uint8Array {
        return b().yrs_doc_encode_snapshot_v1(this.handle);
    }
    private _applyImpl(
        u: Uint8Array,
        orig: unknown,
        applyFn: () => void
    ): void {
        if (!u.byteLength) return;
        const tUpd = this._updL.size > 0,
            tAfter = this._afterL.size > 0;
        const svB = tAfter ? this.encodeStateVector() : null,
            noop = tAfter ? this.isUpdateNoop(u) : false;
        const rec = tUpd && !this._txnRec;
        if (rec) b().yrs_doc_begin_txn(this.handle);
        let delta: Uint8Array = u;
        try {
            applyFn();
        } finally {
            if (rec && !this._destroyed) {
                try {
                    delta = b().yrs_doc_end_txn(this.handle);
                } catch {
                    delta = new Uint8Array(0);
                }
            }
        }
        if (tUpd && !this._destroyed && (!rec || delta.byteLength > 2))
            for (const l of [...this._updL]) l(rec ? delta : u, orig, this);
        if (tAfter && svB && !this._destroyed) {
            const tr = this._buildTr(
                orig,
                svB,
                this.encodeStateVector(),
                noop ? undefined : u
            );
            for (const l of [...this._afterL]) l(tr, this);
        }
    }
    applyUpdate(u: Uint8Array, orig: unknown = null): void {
        this._applyImpl(u, orig, () =>
            b().yrs_doc_apply_update_v1(this.handle, u)
        );
    }
    applyUpdateWithIntegrity(
        u: Uint8Array,
        id: string,
        orig: unknown = null
    ): void {
        this._applyImpl(u, orig, () =>
            b().yrs_doc_apply_update_with_integrity(this.handle, u, id)
        );
    }
    takeLastSyncRevisions(): string[] {
        if (this._destroyed) return [];
        try {
            return JSON.parse(
                b().yrs_doc_take_last_sync_revisions_json(this.handle)
            );
        } catch {
            return [];
        }
    }
    assertEncodable(id: string): void {
        if (this._mockPendingStructs)
            throw new Error(
                `ClockGapError: "${id}": this copy holds changes it could not place`
            );
        if (this._mockPendingDs)
            throw new Error(
                `ClockGapError: "${id}": this copy holds deletions it could not place`
            );
        b().yrs_doc_assert_encodable(this.handle, id);
    }
    unsentRowIsIntegrated(u: Uint8Array): boolean {
        return b().yrs_doc_unsent_row_is_integrated(this.handle, u);
    }
    classifyUnsentRow(u: Uint8Array, id: string): RustUnsentRowVerdict {
        return JSON.parse(
            b().yrs_doc_classify_unsent_row_json(this.handle, u, id)
        );
    }
    keysChangedSinceSnapshot(r: string, snap: Uint8Array): string[] {
        return JSON.parse(
            b().yrs_doc_keys_changed_since_snapshot_json(this.handle, r, snap)
        );
    }
    isUntouchedSeedEntry(
        r: string,
        k: string,
        c: number,
        clk: number
    ): boolean {
        return b().yrs_doc_is_untouched_seed_entry(this.handle, r, k, c, clk);
    }
    getStateClock(c: number): number {
        return b().yrs_doc_get_state_clock(this.handle, c);
    }
    hasDeletedMapKey(r: string, k: string): boolean {
        return b().yrs_doc_has_deleted_map_key(this.handle, r, k);
    }
    isUpdateNoop(u: Uint8Array): boolean {
        return b().yrs_doc_is_update_noop(this.handle, u);
    }
    hasNoPendingState(): boolean {
        return b().yrs_doc_has_no_pending_state(this.handle);
    }
    hasDeletions(): boolean {
        return b().yrs_doc_has_deletions(this.handle);
    }
    structCount(): number {
        return b().yrs_doc_struct_count(this.handle);
    }
    get store() {
        if (!this._storeFacade) {
            const self = this;
            this._storeFacade = {
                doc: self,
                get pendingStructs() {
                    return self._mockPendingStructs !== undefined
                        ? self._mockPendingStructs
                        : self.hasNoPendingState()
                          ? null
                          : {};
                },
                set pendingStructs(v: object | null) {
                    self._mockPendingStructs = v;
                },
                get pendingDs() {
                    return self._mockPendingDs !== undefined
                        ? self._mockPendingDs
                        : self.hasNoPendingState()
                          ? null
                          : {};
                },
                set pendingDs(v: object | null) {
                    self._mockPendingDs = v;
                },
                clients: {
                    forEach(cb: (s: unknown[], c: number) => void) {
                        const n = self.structCount();
                        if (n > 0)
                            cb({ length: n } as unknown[], self.clientID);
                    }
                }
            };
        }
        return this._storeFacade;
    }
    destroy(): void {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const cb of [...this._destL]) {
            try {
                cb();
            } catch {}
        }
        this._destL.clear();
        this._afterL.clear();
        this._updL.clear();
        this._maps.clear();
        this._arrays.clear();
        this._texts.clear();
        cleanupReg?.unregister(this);
        b().yrs_doc_destroy(this._handle);
    }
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
export const encodeStateAsUpdate = (
    d: RustYrsDoc,
    sv?: Uint8Array
): Uint8Array => d.encodeState(sv);
export const encodeStateVector = (d: RustYrsDoc): Uint8Array =>
    d.encodeStateVector();
export const applyUpdate = (d: RustYrsDoc, u: Uint8Array, o?: unknown): void =>
    d.applyUpdate(u, o);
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
    private _capturing = true;
    private _last: unknown;
    private _busy = false;
    private _l: () => void;
    constructor(scope: YrsAbstractType) {
        if (!scope.doc)
            throw new Error('UndoManager requires an attached YrsAbstractType');
        this._scope = scope;
        this._doc = scope.doc;
        this._last = JSON.parse(JSON.stringify(scope.toJSON()));
        this._l = () => {
            if (this._busy) return;
            const next = JSON.parse(JSON.stringify(this._scope.toJSON()));
            if (JSON.stringify(next) === JSON.stringify(this._last)) return;
            if (!this._capturing || !this.undoStack.length) {
                this.undoStack.push({ before: this._last, after: next });
                this._capturing = true;
            } else this.undoStack[this.undoStack.length - 1]!.after = next;
            this.redoStack.length = 0;
            this._last = next;
        };
        this._doc.on('update', this._l);
    }
    stopCapturing(): void {
        this._capturing = false;
    }
    private _apply(snap: unknown): void {
        if (
            !(this._scope instanceof YrsMap) ||
            !snap ||
            typeof snap !== 'object'
        )
            return;
        const map = this._scope as YrsMap<unknown>,
            obj = snap as Record<string, unknown>;
        this._doc.transact(() => {
            for (const k of [...map.keys()]) if (!(k in obj)) map.delete(k);
            for (const [k, v] of Object.entries(obj)) {
                const cur = map.get(k);
                if (
                    JSON.stringify(
                        cur instanceof YrsAbstractType ? cur.toJSON() : cur
                    ) !== JSON.stringify(v)
                )
                    map.setJsonTree(k, v);
            }
        });
    }
    undo(): void {
        const e = this.undoStack.pop();
        if (!e) return;
        this._busy = true;
        try {
            this._apply(e.before);
            this.redoStack.push(e);
            this._last = JSON.parse(JSON.stringify(e.before));
        } finally {
            this._busy = false;
        }
    }
    redo(): void {
        const e = this.redoStack.pop();
        if (!e) return;
        this._busy = true;
        try {
            this._apply(e.after);
            this.undoStack.push(e);
            this._last = JSON.parse(JSON.stringify(e.after));
        } finally {
            this._busy = false;
        }
    }
    destroy(): void {
        this._doc.off('update', this._l);
    }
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
