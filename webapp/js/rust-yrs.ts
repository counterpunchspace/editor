/**
 * Canonical TypeScript interface to the Rust `yrs` CRDT engine in
 * `counterpunch-core` (exposed via `babelfont_fontc_web` WASM).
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

function backend(): FullYrsBackend {
    return getRustDocBackend() as unknown as FullYrsBackend;
}

function generateClientId(): number {
    if (
        typeof crypto !== 'undefined' &&
        typeof crypto.getRandomValues === 'function'
    ) {
        const buf = new Uint32Array(1);
        crypto.getRandomValues(buf);
        return buf[0]! & 0x7fffffff;
    }
    return Math.floor(Math.random() * 0x7fffffff);
}

// ── Stateless CRDT byte helpers ──────────────────────────────────────

export function emptyDocStateV1(): Uint8Array {
    return backend().yjs_empty_doc_state();
}
export function mergeYjsUpdates(
    updates: ReadonlyArray<Uint8Array>
): Uint8Array {
    if (!updates.length) return emptyDocStateV1();
    if (updates.length === 1) return new Uint8Array(updates[0]!);
    return backend().yjs_merge_updates(Array.from(updates));
}
export function encodeStateVectorFromUpdateV1(update: Uint8Array): Uint8Array {
    return backend().yjs_encode_state_vector_from_update(update);
}
export function diffYjsUpdateV1(
    update: Uint8Array,
    stateVector: Uint8Array
): Uint8Array {
    return backend().yjs_diff_update(update, stateVector);
}
export function countEncodedStructsV1(update: Uint8Array): number {
    return backend().yjs_count_encoded_structs(update);
}
export function inspectYjsUpdateV1(update: Uint8Array): YjsUpdateInspection {
    return JSON.parse(
        backend().yjs_inspect_update_json(update)
    ) as YjsUpdateInspection;
}
export function splitYjsUpdateV1(
    update: Uint8Array,
    targetBytes: number,
    maxBytes: number
): Uint8Array[] | null {
    return backend().yjs_split_update(update, targetBytes, maxBytes) ?? null;
}
export function assertEncodableStateV1(
    bytes: Uint8Array,
    documentId: string
): void {
    backend().yjs_assert_encodable_state(bytes, documentId);
}
export function listBrokenDocumentsRust(): Array<{
    documentId: string;
    reason: string;
    detail?: string;
}> {
    return JSON.parse(backend().yjs_list_broken_documents_json());
}
export function clearBrokenDocumentRust(documentId: string): void {
    backend().yjs_clear_broken_document(documentId);
}
export function clearAllBrokenDocumentsRust(): void {
    backend().yjs_clear_all_broken_documents();
}
export function ensureCoreHasGlyphsMapV1(update: Uint8Array): Uint8Array {
    return backend().yjs_ensure_core_has_glyphs_map(update);
}
export function assertCompleteGlyphStateV1(
    update: Uint8Array,
    documentId: string
): void {
    backend().yjs_assert_complete_glyph_state(update, documentId);
}
export function isCompleteDocumentStateV1(
    update: Uint8Array,
    documentId: string
): boolean {
    return backend().yjs_is_complete_document_state(update, documentId);
}
export function decodeStateVector(svBytes: Uint8Array): Map<number, number> {
    const out = new Map<number, number>();
    if (!svBytes || !svBytes.byteLength) return out;
    const raw = JSON.parse(
        backend().yjs_decode_state_vector_json(svBytes)
    ) as Record<string, number>;
    for (const [k, v] of Object.entries(raw)) out.set(Number(k), v);
    return out;
}
export function extractRootMapStringValuesV1(
    update: Uint8Array,
    mapName: string,
    keyName: string
): string[] {
    return JSON.parse(
        backend().yjs_extract_root_map_string_values_json(
            update,
            mapName,
            keyName
        )
    );
}

// ── Shared Types ─────────────────────────────────────────────────────

function isYrsRefTag(val: unknown): val is YrsRefTag {
    return (
        typeof val === 'object' &&
        val !== null &&
        '__yrsRef' in val &&
        typeof (val as YrsRefTag).id === 'number'
    );
}

function wrapRustValue(doc: RustYrsDoc, raw: unknown): unknown {
    if (!isYrsRefTag(raw)) return raw;
    if (raw.__yrsRef === 'map') return doc._wrapMap(raw.id);
    if (raw.__yrsRef === 'array') return doc._wrapArray(raw.id);
    return doc._wrapText(raw.id);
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

function isBatchablePrelim(val: unknown): boolean {
    if (
        val === null ||
        typeof val === 'string' ||
        typeof val === 'number' ||
        typeof val === 'boolean'
    )
        return true;
    if (val instanceof YrsMap && !val.doc && val._prelimMap) {
        for (const v of val._prelimMap.values())
            if (!isBatchablePrelim(v)) return false;
        return true;
    }
    if (val instanceof YrsArray && !val.doc && val._prelimArr) {
        for (const v of val._prelimArr) if (!isBatchablePrelim(v)) return false;
        return true;
    }
    return false;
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
    private _observers = new Map<
        (...args: unknown[]) => void,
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

    static _fromAttached<U = unknown>(
        doc: RustYrsDoc,
        refId: number
    ): YrsMap<U> {
        const m = new YrsMap<U>();
        m._doc = doc;
        m._refId = refId;
        m._prelim = null;
        return m;
    }

    _attachOnly(doc: RustYrsDoc, refId: number): void {
        this._doc = doc;
        this._refId = refId;
        this._prelim = null;
        doc._registerMap(refId, this);
    }

    _attachAndFlush(doc: RustYrsDoc, refId: number): void {
        const pending = this._prelim;
        this._attachOnly(doc, refId);
        if (pending && pending.size > 0)
            for (const [k, v] of pending.entries()) this.set(k, v as T);
    }

    get size(): number {
        return this._doc
            ? backend().yrs_map_size(this._doc.handle, this._refId)
            : (this._prelim?.size ?? 0);
    }
    has(key: string): boolean {
        return this._doc
            ? backend().yrs_map_has(this._doc.handle, this._refId, key)
            : (this._prelim?.has(key) ?? false);
    }

    get(key: string): T | undefined {
        if (!this._doc) return this._prelim?.get(key) as T | undefined;
        const wrapped = wrapRustValue(
            this._doc,
            backend().yrs_map_get(this._doc.handle, this._refId, key)
        );
        if (wrapped instanceof YrsAbstractType) {
            wrapped.parent = this;
            wrapped._parentSub = key;
        }
        return wrapped as T | undefined;
    }

    set(key: string, value: T): T {
        if (!this._doc) {
            this._prelim!.set(key, value);
            return value;
        }
        const doc = this._doc;
        doc._mutate(() => {
            if (value instanceof YrsMap) {
                if (
                    !value.doc &&
                    value._prelimMap &&
                    value._prelimMap.size > 0 &&
                    isBatchablePrelim(value)
                ) {
                    backend().yrs_map_set_json(
                        doc.handle,
                        this._refId,
                        key,
                        JSON.stringify(value.toJSON())
                    );
                    const raw = backend().yrs_map_get(
                        doc.handle,
                        this._refId,
                        key
                    );
                    if (isYrsRefTag(raw) && raw.__yrsRef === 'map') {
                        value.parent = this;
                        value._parentSub = key;
                        value._createdInTxnId = doc._currentTxnId;
                        value._attachOnly(doc, raw.id);
                    }
                } else {
                    const id = backend().yrs_map_set_new_map(
                        doc.handle,
                        this._refId,
                        key
                    );
                    value.parent = this;
                    value._parentSub = key;
                    value._createdInTxnId = doc._currentTxnId;
                    value._attachAndFlush(doc, id);
                }
            } else if (value instanceof YrsArray) {
                if (
                    !value.doc &&
                    value._prelimArr &&
                    value._prelimArr.length > 0 &&
                    isBatchablePrelim(value)
                ) {
                    backend().yrs_map_set_json(
                        doc.handle,
                        this._refId,
                        key,
                        JSON.stringify(value.toJSON())
                    );
                    const raw = backend().yrs_map_get(
                        doc.handle,
                        this._refId,
                        key
                    );
                    if (isYrsRefTag(raw) && raw.__yrsRef === 'array') {
                        value.parent = this;
                        value._parentSub = key;
                        value._createdInTxnId = doc._currentTxnId;
                        value._attachOnly(doc, raw.id);
                    }
                } else {
                    const id = backend().yrs_map_set_new_array(
                        doc.handle,
                        this._refId,
                        key
                    );
                    value.parent = this;
                    value._parentSub = key;
                    value._createdInTxnId = doc._currentTxnId;
                    value._attachAndFlush(doc, id);
                }
            } else if (value instanceof YrsText) {
                const id = backend().yrs_map_set_new_text(
                    doc.handle,
                    this._refId,
                    key,
                    value._prelimText ?? ''
                );
                value.parent = this;
                value._parentSub = key;
                value._createdInTxnId = doc._currentTxnId;
                value._attach(doc, id);
            } else {
                backend().yrs_map_set_primitive(
                    doc.handle,
                    this._refId,
                    key,
                    value
                );
            }
        });
        return value;
    }

    delete(key: string): void {
        if (!this._doc) {
            this._prelim?.delete(key);
            return;
        }
        this._doc._mutate(() =>
            backend().yrs_map_delete(this._doc!.handle, this._refId, key)
        );
    }

    clear(): void {
        if (!this._doc) {
            this._prelim?.clear();
            return;
        }
        this._doc._mutate(() =>
            backend().yrs_map_clear(this._doc!.handle, this._refId)
        );
    }

    keys(): IterableIterator<string> {
        if (!this._doc)
            return (this._prelim?.keys() ??
                [][Symbol.iterator]()) as IterableIterator<string>;
        return backend()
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
    forEach(cb: (value: T, key: string, map: YrsMap<T>) => void): void {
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
            backend().yrs_ref_map_to_json(this._doc.handle, this._refId)
        ) as Record<string, unknown>;
    }

    get _map(): Map<string, { id: { client: number; clock: number } }> {
        const doc = this._doc,
            refId = this._refId;
        return {
            get(key: string) {
                if (!doc) return undefined;
                const raw = backend().yrs_map_item_id_json(
                    doc.handle,
                    refId,
                    key
                );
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

    observe(cb: (...args: unknown[]) => void): void {
        if (!this._doc || this._observers.has(cb)) return;
        let lastObj = this.toJSON(),
            lastJson = JSON.stringify(lastObj);
        const handler = (_u: Uint8Array, origin: unknown, doc: RustYrsDoc) => {
            const nextObj = this.toJSON(),
                nextJson = JSON.stringify(nextObj);
            if (nextJson === lastJson) return;
            const keysChanged = new Set<string>();
            for (const k of new Set([
                ...Object.keys(lastObj),
                ...Object.keys(nextObj)
            ])) {
                if (JSON.stringify(lastObj[k]) !== JSON.stringify(nextObj[k]))
                    keysChanged.add(k);
            }
            lastObj = nextObj;
            lastJson = nextJson;
            cb({ target: this, keysChanged, transaction: { origin, doc } });
        };
        this._observers.set(cb, handler);
        this._doc.on('update', handler);
    }

    unobserve(cb: (...args: unknown[]) => void): void {
        const h = this._observers.get(cb);
        if (h && this._doc) this._doc.off('update', h);
        this._observers.delete(cb);
    }
    observeDeep(cb: (...args: unknown[]) => void): void {
        this.observe(cb);
    }
    unobserveDeep(cb: (...args: unknown[]) => void): void {
        this.unobserve(cb);
    }

    setJsonTree(key: string, value: unknown): void {
        if (!this._doc) {
            this._prelim!.set(key, value);
            return;
        }
        this._doc._mutate(() =>
            backend().yrs_map_set_json(
                this._doc!.handle,
                this._refId,
                key,
                JSON.stringify(value)
            )
        );
    }
}

export class YrsArray<T = unknown> extends YrsAbstractType {
    private _prelim: unknown[] | null;
    get _prelimArr(): unknown[] | null {
        return this._prelim;
    }
    constructor() {
        super();
        this._prelim = [];
    }

    static from<U>(items: U[]): YrsArray<U> {
        const a = new YrsArray<U>();
        a.push(items);
        return a;
    }
    static _fromAttached<U = unknown>(
        doc: RustYrsDoc,
        refId: number
    ): YrsArray<U> {
        const a = new YrsArray<U>();
        a._doc = doc;
        a._refId = refId;
        a._prelim = null;
        return a;
    }

    _attachOnly(doc: RustYrsDoc, refId: number): void {
        const pending = this._prelim;
        this._doc = doc;
        this._refId = refId;
        this._prelim = null;
        doc._registerArray(refId, this);
        if (pending && pending.length > 0) {
            for (let i = 0; i < pending.length; i += 1) {
                const item = pending[i];
                if (
                    (item instanceof YrsMap || item instanceof YrsArray) &&
                    !item.doc
                ) {
                    const raw = backend().yrs_array_get(doc.handle, refId, i);
                    if (
                        isYrsRefTag(raw) &&
                        ((item instanceof YrsMap && raw.__yrsRef === 'map') ||
                            (item instanceof YrsArray &&
                                raw.__yrsRef === 'array'))
                    ) {
                        item._attachOnly(doc, raw.id);
                    }
                }
            }
        }
    }

    _attachAndFlush(doc: RustYrsDoc, refId: number): void {
        const pending = this._prelim;
        this._doc = doc;
        this._refId = refId;
        this._prelim = null;
        doc._registerArray(refId, this);
        if (pending && pending.length > 0) this.insert(0, pending as T[]);
    }

    get length(): number {
        return this._doc
            ? backend().yrs_array_len(this._doc.handle, this._refId)
            : (this._prelim?.length ?? 0);
    }
    get(index: number): T {
        if (!this._doc) return this._prelim![index] as T;
        return wrapRustValue(
            this._doc,
            backend().yrs_array_get(this._doc.handle, this._refId, index)
        ) as T;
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
                        backend().yrs_array_insert_new_map(
                            doc.handle,
                            this._refId,
                            pos
                        )
                    );
                else if (item instanceof YrsArray)
                    item._attachAndFlush(
                        doc,
                        backend().yrs_array_insert_new_array(
                            doc.handle,
                            this._refId,
                            pos
                        )
                    );
                else if (item instanceof YrsText)
                    item._attach(
                        doc,
                        backend().yrs_array_insert_new_text(
                            doc.handle,
                            this._refId,
                            pos,
                            item._prelimText ?? ''
                        )
                    );
                else
                    backend().yrs_array_insert_primitive(
                        doc.handle,
                        this._refId,
                        pos,
                        item
                    );
                pos += 1;
            }
        });
    }

    push(content: T[]): void {
        this.insert(this.length, content);
    }
    unshift(content: T[]): void {
        this.insert(0, content);
    }
    delete(index: number, length = 1): void {
        if (length <= 0) return;
        if (!this._doc) {
            this._prelim!.splice(index, length);
            return;
        }
        this._doc._mutate(() =>
            backend().yrs_array_delete(
                this._doc!.handle,
                this._refId,
                index,
                length
            )
        );
    }

    toArray(): T[] {
        if (!this._doc) return [...(this._prelim ?? [])] as T[];
        const len = this.length,
            out: T[] = new Array(len);
        for (let i = 0; i < len; i += 1) out[i] = this.get(i);
        return out;
    }
    slice(start = 0, end?: number): T[] {
        return this.toArray().slice(start, end);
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
        if (!this._doc)
            return (this._prelim ?? []).map((v) =>
                v instanceof YrsAbstractType ? v.toJSON() : v
            );
        return JSON.parse(
            backend().yrs_ref_array_to_json(this._doc.handle, this._refId)
        ) as unknown[];
    }
}

export class YrsText extends YrsAbstractType {
    _prelimText: string | null;
    constructor(initial = '') {
        super();
        this._prelimText = initial;
    }
    static _fromAttached(doc: RustYrsDoc, refId: number): YrsText {
        const t = new YrsText('');
        t._doc = doc;
        t._refId = refId;
        t._prelimText = null;
        return t;
    }
    _attach(doc: RustYrsDoc, refId: number): void {
        this._doc = doc;
        this._refId = refId;
        this._prelimText = null;
        doc._registerText(refId, this);
    }
    get length(): number {
        return this._doc
            ? backend().yrs_text_len(this._doc.handle, this._refId)
            : (this._prelimText?.length ?? 0);
    }
    insert(index: number, chunk: string): void {
        if (!chunk) return;
        if (!this._doc) {
            const c = this._prelimText ?? '';
            this._prelimText = c.slice(0, index) + chunk + c.slice(index);
            return;
        }
        this._doc._mutate(() =>
            backend().yrs_text_insert(
                this._doc!.handle,
                this._refId,
                index,
                chunk
            )
        );
    }
    delete(index: number, length: number): void {
        if (length <= 0) return;
        if (!this._doc) {
            const c = this._prelimText ?? '';
            this._prelimText = c.slice(0, index) + c.slice(index + length);
            return;
        }
        this._doc._mutate(() =>
            backend().yrs_text_delete(
                this._doc!.handle,
                this._refId,
                index,
                length
            )
        );
    }
    toString(): string {
        return this._doc
            ? backend().yrs_text_to_string(this._doc.handle, this._refId)
            : (this._prelimText ?? '');
    }
    toJSON(): string {
        return this.toString();
    }
}

// ── RustYrsDoc ───────────────────────────────────────────────────────

const pendingDestroyHandles: number[] = [];
let destroyDrainScheduled = false;
function scheduleHandleDestroy(handle: number): void {
    pendingDestroyHandles.push(handle);
    if (destroyDrainScheduled) return;
    destroyDrainScheduled = true;
    const drain = () => {
        destroyDrainScheduled = false;
        while (pendingDestroyHandles.length > 0) {
            try {
                backend().yrs_doc_destroy(pendingDestroyHandles.pop()!);
            } catch {
                /* shutdown */
            }
        }
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(drain);
    else Promise.resolve().then(drain);
}

const docCleanupRegistry =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<number>(scheduleHandleDestroy)
        : null;

export class RustYrsDoc {
    private _handle: number;
    private _destroyed = false;
    gc: boolean;
    private _txnDepth = 0;
    private _txnSeq = 0;
    _currentTxnId = 0;
    private _txnSvBefore: Uint8Array | null = null;
    private _txnRecording = false;
    private _txnOrigin: unknown = null;
    private _mockPendingStructs: object | null | undefined = undefined;
    private _mockPendingDs: object | null | undefined = undefined;
    private _storeFacade: {
        doc: RustYrsDoc;
        pendingStructs: object | null;
        pendingDs: object | null;
        clients: {
            forEach: (cb: (structs: unknown[], client: number) => void) => void;
        };
    } | null = null;
    private _updateListeners = new Set<
        (u: Uint8Array, o: unknown, d: RustYrsDoc) => void
    >();
    private _afterTransactionListeners = new Set<
        (tr: YrsTransaction, d: RustYrsDoc) => void
    >();
    private _destroyListeners = new Set<() => void>();
    private _mapCache = new Map<number, YrsMap<unknown>>();
    private _arrayCache = new Map<number, YrsArray<unknown>>();
    private _textCache = new Map<number, YrsText>();
    readonly share = new Map<string, YrsAbstractType>();

    constructor(options: { clientId?: number; gc?: boolean } = {}) {
        const skipGc = options.gc === false;
        this.gc = !skipGc;
        const clientId =
            typeof options.clientId === 'number'
                ? options.clientId
                : generateClientId();
        this._handle = backend().yrs_doc_create(clientId, skipGc);
        docCleanupRegistry?.register(this, this._handle, this);
    }

    get handle(): number {
        if (this._destroyed) throw new Error('RustYrsDoc has been destroyed');
        return this._handle;
    }

    get clientID(): number {
        return backend().yrs_doc_client_id(this.handle);
    }
    set clientID(next: number) {
        if (!Number.isFinite(next) || next < 0 || this.clientID === next)
            return;
        const prev = this.handle,
            state = backend().yrs_doc_encode_state_v1(prev);
        const nextHandle = backend().yrs_doc_create(next, !this.gc);
        if (state.byteLength > 2)
            backend().yrs_doc_apply_update_v1(nextHandle, state);
        docCleanupRegistry?.unregister(this);
        backend().yrs_doc_destroy(prev);
        this._handle = nextHandle;
        this._mapCache.clear();
        this._arrayCache.clear();
        this._textCache.clear();
        docCleanupRegistry?.register(this, this._handle, this);
    }

    _registerMap(id: number, m: YrsMap<unknown>): void {
        this._mapCache.set(id, m);
    }
    _registerArray(id: number, a: YrsArray<unknown>): void {
        this._arrayCache.set(id, a);
    }
    _registerText(id: number, t: YrsText): void {
        this._textCache.set(id, t);
    }

    _wrapMap<T = unknown>(id: number): YrsMap<T> {
        let c = this._mapCache.get(id);
        if (!c) {
            c = YrsMap._fromAttached(this, id);
            this._mapCache.set(id, c);
        }
        return c as YrsMap<T>;
    }
    _wrapArray<T = unknown>(id: number): YrsArray<T> {
        let c = this._arrayCache.get(id);
        if (!c) {
            c = YrsArray._fromAttached(this, id);
            this._arrayCache.set(id, c);
        }
        return c as YrsArray<T>;
    }
    _wrapText(id: number): YrsText {
        let c = this._textCache.get(id);
        if (!c) {
            c = YrsText._fromAttached(this, id);
            this._textCache.set(id, c);
        }
        return c;
    }

    getMap<T = unknown>(name = ''): YrsMap<T> {
        const m = this._wrapMap<T>(
            backend().yrs_doc_get_map_ref(this.handle, name)
        );
        m._parentSub = name;
        this.share.set(name, m);
        return m;
    }
    getArray<T = unknown>(name = ''): YrsArray<T> {
        const a = this._wrapArray<T>(
            backend().yrs_doc_get_array_ref(this.handle, name)
        );
        a._parentSub = name;
        this.share.set(name, a);
        return a;
    }
    getText(name = ''): YrsText {
        const t = this._wrapText(
            backend().yrs_doc_get_text_ref(this.handle, name)
        );
        t._parentSub = name;
        this.share.set(name, t);
        return t;
    }

    on(
        event: 'update' | 'afterTransaction' | 'destroy',
        listener: (...args: never[]) => void
    ): void {
        if (event === 'update') this._updateListeners.add(listener as never);
        else if (event === 'afterTransaction')
            this._afterTransactionListeners.add(listener as never);
        else if (event === 'destroy')
            this._destroyListeners.add(listener as never);
    }
    once(event: 'destroy', listener: () => void): void {
        if (event === 'destroy') this._destroyListeners.add(listener);
    }
    off(
        event: 'update' | 'afterTransaction' | 'destroy',
        listener: (...args: never[]) => void
    ): void {
        if (event === 'update') this._updateListeners.delete(listener as never);
        else if (event === 'afterTransaction')
            this._afterTransactionListeners.delete(listener as never);
        else if (event === 'destroy')
            this._destroyListeners.delete(listener as never);
    }

    private _buildTransaction(
        origin: unknown,
        beforeSv: Uint8Array,
        afterSv: Uint8Array,
        update?: Uint8Array
    ): YrsTransaction {
        const changed = new Map<unknown, Set<string | null>>();
        const deleteClients = new Map<number, unknown[]>();
        if (update && update.byteLength > 2) {
            try {
                const info = inspectYjsUpdateV1(update);
                if (info.structCount > 0)
                    changed.set(this, new Set(info.parentSubs));
                for (const [client, clock, len] of info.deleteRanges) {
                    const list = deleteClients.get(client) ?? [];
                    list.push({ clock, len });
                    deleteClients.set(client, list);
                }
            } catch {
                /* synthetic */
            }
        }
        return {
            origin,
            local: origin !== 'remote',
            doc: this,
            beforeState: decodeStateVector(beforeSv),
            afterState: decodeStateVector(afterSv),
            changed,
            deleteSet: { clients: deleteClients }
        };
    }

    _mutate(fn: () => void): void {
        if (
            this._txnDepth > 0 ||
            (this._updateListeners.size === 0 &&
                this._afterTransactionListeners.size === 0)
        ) {
            fn();
            return;
        }
        this.transact(fn, null);
    }

    transact<T>(fn: (tr: YrsTransaction) => T, origin: unknown = null): T {
        const needTrack =
            this._updateListeners.size > 0 ||
            this._afterTransactionListeners.size > 0;
        let svBeforeBytes: Uint8Array | null = null;
        if (this._txnDepth === 0) {
            this._txnSeq += 1;
            this._currentTxnId = this._txnSeq;
            this._txnSvBefore = needTrack ? this.encodeStateVector() : null;
            svBeforeBytes = this._txnSvBefore;
            this._txnOrigin = origin;
            if (needTrack && !this._destroyed) {
                backend().yrs_doc_begin_txn(this.handle);
                this._txnRecording = true;
            }
        }
        this._txnDepth += 1;
        const tr: YrsTransaction = {
            origin: this._txnOrigin,
            local: this._txnOrigin !== 'remote',
            doc: this,
            beforeState: decodeStateVector(
                svBeforeBytes ?? this.encodeStateVector()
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
                const svBefore = this._txnSvBefore,
                    wasRec = this._txnRecording,
                    txnOrigin = this._txnOrigin;
                this._txnSvBefore = null;
                this._txnRecording = false;
                this._txnOrigin = null;
                let diff: Uint8Array = new Uint8Array(0);
                if (wasRec && !this._destroyed) {
                    try {
                        diff = backend().yrs_doc_end_txn(this.handle);
                    } catch {
                        /* noop */
                    }
                }
                if (svBefore && !this._destroyed) {
                    if (diff.byteLength > 2 && this._updateListeners.size > 0) {
                        for (const l of [...this._updateListeners])
                            l(diff, txnOrigin, this);
                    }
                    if (this._afterTransactionListeners.size > 0) {
                        const finishedTr = this._buildTransaction(
                            txnOrigin,
                            svBefore,
                            this.encodeStateVector(),
                            diff
                        );
                        for (const l of [...this._afterTransactionListeners])
                            l(finishedTr, this);
                    }
                }
            }
        }
    }

    encodeState(stateVector?: Uint8Array): Uint8Array {
        return stateVector && stateVector.byteLength > 0
            ? backend().yrs_doc_encode_diff_v1(this.handle, stateVector)
            : backend().yrs_doc_encode_state_v1(this.handle);
    }
    encodeDiff(sv: Uint8Array): Uint8Array {
        return backend().yrs_doc_encode_diff_v1(this.handle, sv);
    }
    encodeStateVector(): Uint8Array {
        return backend().yrs_doc_encode_state_vector_v1(this.handle);
    }
    encodeSnapshot(): Uint8Array {
        return backend().yrs_doc_encode_snapshot_v1(this.handle);
    }

    private _applyUpdateImpl(
        update: Uint8Array,
        origin: unknown,
        applyFn: () => void
    ): void {
        if (!update.byteLength) return;
        const trackUpdate = this._updateListeners.size > 0,
            trackAfter = this._afterTransactionListeners.size > 0;
        const svBefore = trackAfter ? this.encodeStateVector() : null;
        const wasNoop = trackAfter ? this.isUpdateNoop(update) : false;
        const shouldRecord = trackUpdate && !this._txnRecording;
        if (shouldRecord) backend().yrs_doc_begin_txn(this.handle);
        let appliedDelta: Uint8Array = update;
        try {
            applyFn();
        } finally {
            if (shouldRecord && !this._destroyed) {
                try {
                    appliedDelta = backend().yrs_doc_end_txn(this.handle);
                } catch {
                    appliedDelta = new Uint8Array(0);
                }
            }
        }
        if (
            trackUpdate &&
            !this._destroyed &&
            (!shouldRecord || appliedDelta.byteLength > 2)
        ) {
            const payload = shouldRecord ? appliedDelta : update;
            for (const l of [...this._updateListeners])
                l(payload, origin, this);
        }
        if (trackAfter && svBefore && !this._destroyed) {
            const tr = this._buildTransaction(
                origin,
                svBefore,
                this.encodeStateVector(),
                wasNoop ? undefined : update
            );
            for (const l of [...this._afterTransactionListeners]) l(tr, this);
        }
    }

    applyUpdate(update: Uint8Array, origin: unknown = null): void {
        this._applyUpdateImpl(update, origin, () =>
            backend().yrs_doc_apply_update_v1(this.handle, update)
        );
    }
    applyUpdateWithIntegrity(
        update: Uint8Array,
        documentId: string,
        origin: unknown = null
    ): void {
        this._applyUpdateImpl(update, origin, () =>
            backend().yrs_doc_apply_update_with_integrity(
                this.handle,
                update,
                documentId
            )
        );
    }

    takeLastSyncRevisions(): string[] {
        if (this._destroyed) return [];
        try {
            return JSON.parse(
                backend().yrs_doc_take_last_sync_revisions_json(this.handle)
            ) as string[];
        } catch {
            return [];
        }
    }
    assertEncodable(documentId: string): void {
        if (this._mockPendingStructs)
            throw new Error(
                `ClockGapError: "${documentId}": this copy holds changes it could not place`
            );
        if (this._mockPendingDs)
            throw new Error(
                `ClockGapError: "${documentId}": this copy holds deletions it could not place`
            );
        backend().yrs_doc_assert_encodable(this.handle, documentId);
    }
    unsentRowIsIntegrated(update: Uint8Array): boolean {
        return backend().yrs_doc_unsent_row_is_integrated(this.handle, update);
    }
    classifyUnsentRow(
        update: Uint8Array,
        documentId: string
    ): RustUnsentRowVerdict {
        return JSON.parse(
            backend().yrs_doc_classify_unsent_row_json(
                this.handle,
                update,
                documentId
            )
        ) as RustUnsentRowVerdict;
    }
    keysChangedSinceSnapshot(
        rootMapName: string,
        snapshot: Uint8Array
    ): string[] {
        return JSON.parse(
            backend().yrs_doc_keys_changed_since_snapshot_json(
                this.handle,
                rootMapName,
                snapshot
            )
        ) as string[];
    }
    isUntouchedSeedEntry(
        rootMapName: string,
        key: string,
        seedClient: number,
        seedClock: number
    ): boolean {
        return backend().yrs_doc_is_untouched_seed_entry(
            this.handle,
            rootMapName,
            key,
            seedClient,
            seedClock
        );
    }
    getStateClock(clientId: number): number {
        return backend().yrs_doc_get_state_clock(this.handle, clientId);
    }
    hasDeletedMapKey(rootMapName: string, key: string): boolean {
        return backend().yrs_doc_has_deleted_map_key(
            this.handle,
            rootMapName,
            key
        );
    }
    isUpdateNoop(update: Uint8Array): boolean {
        return backend().yrs_doc_is_update_noop(this.handle, update);
    }
    hasNoPendingState(): boolean {
        return backend().yrs_doc_has_no_pending_state(this.handle);
    }
    hasDeletions(): boolean {
        return backend().yrs_doc_has_deletions(this.handle);
    }
    structCount(): number {
        return backend().yrs_doc_struct_count(this.handle);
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
                    forEach(cb: (structs: unknown[], client: number) => void) {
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
        for (const cb of [...this._destroyListeners]) {
            try {
                cb();
            } catch {
                /* noop */
            }
        }
        this._destroyListeners.clear();
        this._afterTransactionListeners.clear();
        this._updateListeners.clear();
        this._mapCache.clear();
        this._arrayCache.clear();
        this._textCache.clear();
        docCleanupRegistry?.unregister(this);
        backend().yrs_doc_destroy(this._handle);
    }
}

// ── Yjs-compatible free-function aliases & UndoManager ───────────────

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
    doc: RustYrsDoc,
    sv?: Uint8Array
): Uint8Array => doc.encodeState(sv);
export const encodeStateVector = (doc: RustYrsDoc): Uint8Array =>
    doc.encodeStateVector();
export const applyUpdate = (
    doc: RustYrsDoc,
    update: Uint8Array,
    origin?: unknown
): void => doc.applyUpdate(update, origin);
export const mergeUpdates = mergeYjsUpdates;
export const encodeStateVectorFromUpdate = encodeStateVectorFromUpdateV1;
export const diffUpdate = diffYjsUpdateV1;
export const snapshot = (doc: RustYrsDoc): Snapshot => doc.encodeSnapshot();
export const encodeSnapshot = (snap: Snapshot): Uint8Array => snap;
export const decodeSnapshot = (bytes: Uint8Array): Snapshot => bytes;
export const getState = (
    store: { doc?: RustYrsDoc },
    clientId: number
): number => (store?.doc ? store.doc.getStateClock(clientId) : 0);

export class UndoManager {
    private _scope: YrsAbstractType;
    private _doc: RustYrsDoc;
    readonly undoStack: Array<{ before: unknown; after: unknown }> = [];
    readonly redoStack: Array<{ before: unknown; after: unknown }> = [];
    private _capturing = true;
    private _lastSnapshot: unknown;
    private _inUndoRedo = false;
    private _listener: () => void;

    constructor(scope: YrsAbstractType) {
        if (!scope.doc)
            throw new Error('UndoManager requires an attached YrsAbstractType');
        this._scope = scope;
        this._doc = scope.doc;
        this._lastSnapshot = JSON.parse(JSON.stringify(scope.toJSON()));
        this._listener = () => {
            if (this._inUndoRedo) return;
            const next = JSON.parse(JSON.stringify(this._scope.toJSON()));
            if (JSON.stringify(next) === JSON.stringify(this._lastSnapshot))
                return;
            if (!this._capturing || !this.undoStack.length) {
                this.undoStack.push({
                    before: this._lastSnapshot,
                    after: next
                });
                this._capturing = true;
            } else this.undoStack[this.undoStack.length - 1]!.after = next;
            this.redoStack.length = 0;
            this._lastSnapshot = next;
        };
        this._doc.on('update', this._listener);
    }

    stopCapturing(): void {
        this._capturing = false;
    }
    private _applySnapshot(snap: unknown): void {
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
        this._inUndoRedo = true;
        try {
            this._applySnapshot(e.before);
            this.redoStack.push(e);
            this._lastSnapshot = JSON.parse(JSON.stringify(e.before));
        } finally {
            this._inUndoRedo = false;
        }
    }
    redo(): void {
        const e = this.redoStack.pop();
        if (!e) return;
        this._inUndoRedo = true;
        try {
            this._applySnapshot(e.after);
            this.undoStack.push(e);
            this._lastSnapshot = JSON.parse(JSON.stringify(e.after));
        } finally {
            this._inUndoRedo = false;
        }
    }
    destroy(): void {
        this._doc.off('update', this._listener);
    }
}

export function decodeUpdate(update: Uint8Array): {
    structs: Array<{ id: { client: number; clock: number }; length: number }>;
    ds: { clients: Map<number, Array<{ clock: number; len: number }>> };
} {
    const info = inspectYjsUpdateV1(update);
    const structs = Object.entries(info.minClocks).map(([k, min]) => ({
        id: { client: Number(k), clock: min },
        length: Math.max(1, (info.maxClocks[k] ?? min) - min)
    }));
    const c0 = info.clients[0] ?? 0,
        m0 = info.minClocks[String(c0)] ?? 0;
    while (structs.length < info.structCount)
        structs.push({ id: { client: c0, clock: m0 }, length: 1 });
    const dsClients = new Map<number, Array<{ clock: number; len: number }>>();
    for (const [client, clock, len] of info.deleteRanges) {
        const list = dsClients.get(client) ?? [];
        list.push({ clock, len });
        dsClients.set(client, list);
    }
    return { structs, ds: { clients: dsClients } };
}
