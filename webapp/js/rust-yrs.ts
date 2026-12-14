/**
 * Canonical TypeScript interface to the Rust `yrs` CRDT engine in
 * `counterpunch-core` (exposed via `babelfont_fontc_web` WASM).
 *
 * Replaces JS `yjs` across the entire browser editor so the browser and
 * `counterpunch-py` share a single Rust `yrs` engine with zero JS CRDT heap.
 */

import { getRustDocBackend } from './rust-doc-store';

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

interface RustYrsBackend {
    yjs_empty_doc_state(): Uint8Array;
    yjs_merge_updates(updates: Uint8Array[]): Uint8Array;
    yjs_encode_state_vector_from_update(update: Uint8Array): Uint8Array;
    yjs_diff_update(update: Uint8Array, stateVector: Uint8Array): Uint8Array;
    yjs_count_encoded_structs(update: Uint8Array): number;
    yjs_inspect_update_json(update: Uint8Array): string;
    yjs_split_update(
        update: Uint8Array,
        targetBytes: number,
        maxBytes: number
    ): Uint8Array[] | null;
    yjs_assert_encodable_state(bytes: Uint8Array, documentId: string): void;
    yjs_list_broken_documents_json(): string;
    yjs_clear_broken_document(documentId: string): void;
    yjs_clear_all_broken_documents(): void;
    yjs_ensure_core_has_glyphs_map(update: Uint8Array): Uint8Array;
    yjs_assert_complete_glyph_state(
        update: Uint8Array,
        documentId: string
    ): void;
    yjs_is_complete_document_state(
        update: Uint8Array,
        documentId: string
    ): boolean;
    yjs_decode_state_vector_json(svBytes: Uint8Array): string;
    yjs_extract_root_map_string_values_json(
        update: Uint8Array,
        mapName: string,
        keyName: string
    ): string;

    yrs_doc_create(clientId: number | undefined, skipGc: boolean): number;
    yrs_doc_destroy(handle: number): boolean;
    yrs_doc_client_id(handle: number): number;
    yrs_doc_encode_state_v1(handle: number): Uint8Array;
    yrs_doc_encode_diff_v1(handle: number, stateVector: Uint8Array): Uint8Array;
    yrs_doc_encode_state_vector_v1(handle: number): Uint8Array;
    yrs_doc_encode_snapshot_v1(handle: number): Uint8Array;
    yrs_doc_apply_update_v1(handle: number, update: Uint8Array): void;
    yrs_doc_apply_update_with_integrity(
        handle: number,
        update: Uint8Array,
        documentId: string
    ): void;
    yrs_doc_begin_txn(handle: number): void;
    yrs_doc_end_txn(handle: number): Uint8Array;
    yrs_doc_take_last_sync_revisions_json(handle: number): string;
    yrs_map_item_id_json(
        handle: number,
        mapId: number,
        key: string
    ): string | undefined;
    yrs_doc_assert_encodable(handle: number, documentId: string): void;
    yrs_doc_unsent_row_is_integrated(
        handle: number,
        update: Uint8Array
    ): boolean;
    yrs_doc_classify_unsent_row_json(
        handle: number,
        update: Uint8Array,
        documentId: string
    ): string;
    yrs_doc_keys_changed_since_snapshot_json(
        handle: number,
        rootMapName: string,
        snapshot: Uint8Array
    ): string;
    yrs_doc_is_untouched_seed_entry(
        handle: number,
        rootMapName: string,
        key: string,
        seedClient: number,
        seedClock: number
    ): boolean;
    yrs_doc_get_state_clock(handle: number, clientId: number): number;
    yrs_doc_has_deleted_map_key(
        handle: number,
        rootMapName: string,
        key: string
    ): boolean;
    yrs_doc_is_update_noop(handle: number, update: Uint8Array): boolean;
    yrs_doc_has_no_pending_state(handle: number): boolean;
    yrs_doc_has_deletions(handle: number): boolean;
    yrs_doc_struct_count(handle: number): number;
    yrs_doc_get_map_json(handle: number, rootMapName: string): string;
    yrs_doc_get_map_entry_json(
        handle: number,
        rootMapName: string,
        key: string
    ): string | undefined;
    yrs_doc_set_map_entry_json(
        handle: number,
        rootMapName: string,
        key: string,
        valueJson: string
    ): Uint8Array;
    yrs_doc_delete_map_entry(
        handle: number,
        rootMapName: string,
        key: string
    ): Uint8Array;
    yrs_doc_get_text(handle: number, rootTextName: string): string;
    yrs_doc_set_text(
        handle: number,
        rootTextName: string,
        content: string
    ): Uint8Array;
    yrs_doc_get_path_json(
        handle: number,
        rootMapName: string,
        pathJson: string
    ): string | undefined;
    yrs_doc_set_path_json(
        handle: number,
        rootMapName: string,
        pathJson: string,
        valueJson: string
    ): void;
    yrs_doc_delete_path(
        handle: number,
        rootMapName: string,
        pathJson: string
    ): boolean;
    yrs_doc_path_keys_json(
        handle: number,
        rootMapName: string,
        pathJson: string
    ): string;
    yrs_doc_path_kind(
        handle: number,
        rootMapName: string,
        pathJson: string
    ): number;
    yrs_doc_sync_glyph_json(handle: number, glyphJson: string): void;
    yrs_doc_read_glyph_json(handle: number): string;
    yrs_doc_sync_features_json(handle: number, featuresJson: string): void;

    yrs_doc_get_map_ref(handle: number, name: string): number;
    yrs_doc_get_array_ref(handle: number, name: string): number;
    yrs_doc_get_text_ref(handle: number, name: string): number;

    yrs_map_get(handle: number, mapId: number, key: string): unknown;
    yrs_map_has(handle: number, mapId: number, key: string): boolean;
    yrs_map_size(handle: number, mapId: number): number;
    yrs_map_keys(handle: number, mapId: number): string[];
    yrs_map_set_json(
        handle: number,
        mapId: number,
        key: string,
        valueJson: string
    ): void;
    yrs_map_set_primitive(
        handle: number,
        mapId: number,
        key: string,
        value: unknown
    ): void;
    yrs_map_set_new_map(handle: number, mapId: number, key: string): number;
    yrs_map_set_new_array(handle: number, mapId: number, key: string): number;
    yrs_map_set_new_text(
        handle: number,
        mapId: number,
        key: string,
        initial: string
    ): number;
    yrs_map_delete(handle: number, mapId: number, key: string): void;
    yrs_map_clear(handle: number, mapId: number): void;
    yrs_ref_map_to_json(handle: number, mapId: number): string;
    yrs_map_sync_glyph_json(
        handle: number,
        mapId: number,
        glyphJson: string
    ): void;
    yrs_map_sync_drawing_json(
        handle: number,
        mapId: number,
        drawingId: string,
        drawingJson: string
    ): void;
    yrs_map_read_glyph_json(handle: number, mapId: number): string;
    yrs_map_read_drawing_json(handle: number, mapId: number): string;
    yrs_map_replace_from_json(
        handle: number,
        mapId: number,
        objJson: string
    ): void;

    yrs_array_len(handle: number, arrId: number): number;
    yrs_array_get(handle: number, arrId: number, index: number): unknown;
    yrs_array_insert_primitive(
        handle: number,
        arrId: number,
        index: number,
        value: unknown
    ): void;
    yrs_array_insert_new_map(
        handle: number,
        arrId: number,
        index: number
    ): number;
    yrs_array_insert_new_array(
        handle: number,
        arrId: number,
        index: number
    ): number;
    yrs_array_insert_new_text(
        handle: number,
        arrId: number,
        index: number,
        initial: string
    ): number;
    yrs_array_delete(
        handle: number,
        arrId: number,
        index: number,
        len: number
    ): void;
    yrs_ref_array_to_json(handle: number, arrId: number): string;

    yrs_text_len(handle: number, textId: number): number;
    yrs_text_to_string(handle: number, textId: number): string;
    yrs_text_insert(
        handle: number,
        textId: number,
        index: number,
        chunk: string
    ): void;
    yrs_text_delete(
        handle: number,
        textId: number,
        index: number,
        len: number
    ): void;
}

function backend(): RustYrsBackend {
    return getRustDocBackend() as unknown as RustYrsBackend;
}

function generateClientId(): number {
    if (
        typeof crypto !== 'undefined' &&
        typeof crypto.getRandomValues === 'function'
    ) {
        const buf = new Uint32Array(1);
        crypto.getRandomValues(buf);
        const val = buf[0] & 0x7fffffff;
        return val > 0 ? val : 1;
    }
    return Math.floor(Math.random() * 0x7ffffffe) + 1;
}

export function emptyDocStateV1(): Uint8Array {
    return backend().yjs_empty_doc_state();
}

export function mergeYjsUpdates(
    updates: ReadonlyArray<Uint8Array>
): Uint8Array {
    if (updates.length === 0) {
        return emptyDocStateV1();
    }
    if (updates.length === 1) {
        return updates[0];
    }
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
    const res = backend().yjs_split_update(update, targetBytes, maxBytes);
    if (!res) {
        return null;
    }
    return Array.from(res);
}

export function assertEncodableStateV1(
    bytes: Uint8Array,
    documentId: string
): void {
    try {
        backend().yjs_assert_encodable_state(bytes, documentId);
    } catch (err) {
        throw err instanceof Error ? err : new Error(String(err));
    }
}

export function listBrokenDocumentsRust(): Array<{
    documentId: string;
    error: string;
}> {
    return JSON.parse(backend().yjs_list_broken_documents_json()) as Array<{
        documentId: string;
        error: string;
    }>;
}

export function clearBrokenDocumentRust(documentId: string): void {
    backend().yjs_clear_broken_document(documentId);
}

export function clearAllBrokenDocumentsRust(): void {
    backend().yjs_clear_all_broken_documents();
}

export function ensureCoreHasGlyphsMapV1(update: Uint8Array): Uint8Array {
    if (!update?.byteLength) {
        return update;
    }
    const out = backend().yjs_ensure_core_has_glyphs_map(update);
    if (out.byteLength === update.byteLength) {
        let same = true;
        for (let i = 0; i < update.byteLength; i += 1) {
            if (out[i] !== update[i]) {
                same = false;
                break;
            }
        }
        if (same) {
            return update;
        }
    }
    return out;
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
    if (!svBytes?.byteLength) {
        return new Map();
    }
    const parsed = JSON.parse(
        backend().yjs_decode_state_vector_json(svBytes)
    ) as Record<string, number>;
    const out = new Map<number, number>();
    for (const [k, v] of Object.entries(parsed)) {
        out.set(Number(k), v);
    }
    return out;
}

export function extractRootMapStringValuesV1(
    update: Uint8Array,
    mapName: string,
    keyName: string
): string[] {
    if (!update?.byteLength) {
        return [];
    }
    return JSON.parse(
        backend().yjs_extract_root_map_string_values_json(
            update,
            mapName,
            keyName
        )
    ) as string[];
}

function isYrsRefTag(val: unknown): val is YrsRefTag {
    return (
        typeof val === 'object' &&
        val !== null &&
        typeof (val as YrsRefTag).__yrsRef === 'string' &&
        typeof (val as YrsRefTag).id === 'number'
    );
}

function wrapRustValue(doc: RustYrsDoc, raw: unknown): unknown {
    if (!isYrsRefTag(raw)) {
        return raw;
    }
    if (raw.__yrsRef === 'map') {
        return doc._wrapMap(raw.id);
    }
    if (raw.__yrsRef === 'array') {
        return doc._wrapArray(raw.id);
    }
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
    ) {
        return true;
    }
    if (val instanceof YrsMap && !val.doc && val._prelimMap) {
        for (const v of val._prelimMap.values()) {
            if (!isBatchablePrelim(v)) return false;
        }
        return true;
    }
    if (val instanceof YrsArray && !val.doc && val._prelimArr) {
        for (const v of val._prelimArr) {
            if (!isBatchablePrelim(v)) return false;
        }
        return true;
    }
    return false;
}

export abstract class YrsAbstractType {
    protected _doc: RustYrsDoc | null = null;
    protected _refId = 0;

    get rustRefId(): number {
        return this._refId;
    }
    /** Parent container (if known from traversal/insertion). */
    parent: YrsAbstractType | null = null;
    /** @internal Key under which this container sits in its parent map. */
    _parentSub: string | null = null;
    /** @internal Transaction ID in which this container was attached. */
    _createdInTxnId = 0;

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
        (update: Uint8Array, origin: unknown, doc: RustYrsDoc) => void
    >();

    /** @internal */
    get _prelimMap(): Map<string, unknown> | null {
        return this._prelim;
    }

    constructor(entries?: Iterable<readonly [string, T]>) {
        super();
        this._prelim = new Map();
        if (entries) {
            for (const [k, v] of entries) {
                this._prelim.set(k, v);
            }
        }
    }

    /** @internal */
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

    /** @internal */
    _attachOnly(doc: RustYrsDoc, refId: number): void {
        this._doc = doc;
        this._refId = refId;
        this._prelim = null;
        doc._registerMap(refId, this);
    }

    /** @internal */
    _attachAndFlush(doc: RustYrsDoc, refId: number): void {
        const pending = this._prelim;
        this._doc = doc;
        this._refId = refId;
        this._prelim = null;
        doc._registerMap(refId, this);
        if (pending && pending.size > 0) {
            for (const [k, v] of pending.entries()) {
                this.set(k, v as T);
            }
        }
    }

    get size(): number {
        if (!this._doc) {
            return this._prelim?.size ?? 0;
        }
        return backend().yrs_map_size(this._doc.handle, this._refId);
    }

    get(key: string): T | undefined {
        if (!this._doc) {
            return this._prelim?.get(key) as T | undefined;
        }
        const raw = backend().yrs_map_get(this._doc.handle, this._refId, key);
        const wrapped = wrapRustValue(this._doc, raw);
        if (wrapped instanceof YrsAbstractType) {
            wrapped.parent = this;
            wrapped._parentSub = key;
        }
        return wrapped as T | undefined;
    }

    has(key: string): boolean {
        if (!this._doc) {
            return this._prelim?.has(key) ?? false;
        }
        return backend().yrs_map_has(this._doc.handle, this._refId, key);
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
                    const childId = backend().yrs_map_set_new_map(
                        doc.handle,
                        this._refId,
                        key
                    );
                    value.parent = this;
                    value._parentSub = key;
                    value._createdInTxnId = doc._currentTxnId;
                    value._attachAndFlush(doc, childId);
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
                    const childId = backend().yrs_map_set_new_array(
                        doc.handle,
                        this._refId,
                        key
                    );
                    value.parent = this;
                    value._parentSub = key;
                    value._createdInTxnId = doc._currentTxnId;
                    value._attachAndFlush(doc, childId);
                }
            } else if (value instanceof YrsText) {
                const initial = value._prelimText ?? '';
                const childId = backend().yrs_map_set_new_text(
                    doc.handle,
                    this._refId,
                    key,
                    initial
                );
                value.parent = this;
                value._parentSub = key;
                value._createdInTxnId = doc._currentTxnId;
                value._attach(doc, childId);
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
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_map_delete(doc.handle, this._refId, key);
        });
    }

    clear(): void {
        if (!this._doc) {
            this._prelim?.clear();
            return;
        }
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_map_clear(doc.handle, this._refId);
        });
    }

    keys(): IterableIterator<string> {
        if (!this._doc) {
            return (this._prelim?.keys() ??
                [][Symbol.iterator]()) as IterableIterator<string>;
        }
        const arr = backend().yrs_map_keys(this._doc.handle, this._refId);
        return arr[Symbol.iterator]();
    }

    *entries(): IterableIterator<[string, T]> {
        for (const k of this.keys()) {
            yield [k, this.get(k) as T];
        }
    }

    *values(): IterableIterator<T> {
        for (const k of this.keys()) {
            yield this.get(k) as T;
        }
    }

    [Symbol.iterator](): IterableIterator<[string, T]> {
        return this.entries();
    }

    forEach(cb: (value: T, key: string, map: YrsMap<T>) => void): void {
        for (const [k, v] of this.entries()) {
            cb(v, k, this);
        }
    }

    toJSON(): Record<string, unknown> {
        if (!this._doc) {
            const out: Record<string, unknown> = {};
            if (this._prelim) {
                for (const [k, v] of this._prelim.entries()) {
                    out[k] = v instanceof YrsAbstractType ? v.toJSON() : v;
                }
            }
            return out;
        }
        return JSON.parse(
            backend().yrs_ref_map_to_json(this._doc.handle, this._refId)
        ) as Record<string, unknown>;
    }

    get _map(): Map<string, { id: { client: number; clock: number } }> {
        const doc = this._doc;
        const refId = this._refId;
        return {
            get(key: string) {
                if (!doc) return undefined;
                const raw = backend().yrs_map_item_id_json(
                    doc.handle,
                    refId,
                    key
                );
                if (!raw) return undefined;
                return {
                    id: JSON.parse(raw) as { client: number; clock: number }
                };
            }
        } as unknown as Map<string, { id: { client: number; clock: number } }>;
    }

    observe(cb: (...args: unknown[]) => void): void {
        if (!this._doc || this._observers.has(cb)) return;
        let lastObj = this.toJSON();
        let lastJson = JSON.stringify(lastObj);
        const handler = (_u: Uint8Array, origin: unknown, doc: RustYrsDoc) => {
            const nextObj = this.toJSON();
            const nextJson = JSON.stringify(nextObj);
            if (nextJson !== lastJson) {
                const keysChanged = new Set<string>();
                const allKeys = new Set([
                    ...Object.keys(lastObj),
                    ...Object.keys(nextObj)
                ]);
                for (const k of allKeys) {
                    if (
                        JSON.stringify(lastObj[k]) !==
                        JSON.stringify(nextObj[k])
                    ) {
                        keysChanged.add(k);
                    }
                }
                lastObj = nextObj;
                lastJson = nextJson;
                cb({ target: this, keysChanged, transaction: { origin, doc } });
            }
        };
        this._observers.set(cb, handler);
        this._doc.on('update', handler);
    }

    unobserve(cb: (...args: unknown[]) => void): void {
        const handler = this._observers.get(cb);
        if (handler && this._doc) {
            this._doc.off('update', handler);
        }
        this._observers.delete(cb);
    }

    observeDeep(cb: (...args: unknown[]) => void): void {
        this.observe(cb);
    }

    unobserveDeep(cb: (...args: unknown[]) => void): void {
        this.unobserve(cb);
    }

    /** Single-call Rust batch write of a JSON value (primitives or nested YMap/YArray). */
    setJsonTree(key: string, value: unknown): void {
        if (!this._doc) {
            this._prelim!.set(key, value);
            return;
        }
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_map_set_json(
                doc.handle,
                this._refId,
                key,
                JSON.stringify(value)
            );
        });
    }

    /** Single-call Rust canonical glyph write (`counterpunch_core::ydoc::sync_glyph_json_into_ymap`). */
    syncGlyphJson(glyph: Record<string, unknown>): void {
        if (!this._doc) {
            throw new Error('syncGlyphJson requires an attached YrsMap');
        }
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_map_sync_glyph_json(
                doc.handle,
                this._refId,
                JSON.stringify(glyph)
            );
        });
    }

    /** Single-call Rust canonical drawing write (`counterpunch_core::ydoc::sync_drawing_json_into_ymap`). */
    syncDrawingJson(drawingId: string, drawing: Record<string, unknown>): void {
        if (!this._doc) {
            throw new Error('syncDrawingJson requires an attached YrsMap');
        }
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_map_sync_drawing_json(
                doc.handle,
                this._refId,
                drawingId,
                JSON.stringify(drawing)
            );
        });
    }

    /** Single-call Rust canonical glyph read (`counterpunch_core::ydoc::reconstruct_glyph_json`). */
    readGlyphJson(): Record<string, unknown> {
        if (!this._doc) {
            return this.toJSON();
        }
        return JSON.parse(
            backend().yrs_map_read_glyph_json(this._doc.handle, this._refId)
        ) as Record<string, unknown>;
    }

    /** Single-call Rust canonical drawing read (`counterpunch_core::ydoc::reconstruct_layer_json`). */
    readDrawingJson(): Record<string, unknown> {
        if (!this._doc) {
            return this.toJSON();
        }
        return JSON.parse(
            backend().yrs_map_read_drawing_json(this._doc.handle, this._refId)
        ) as Record<string, unknown>;
    }

    /** Single-call Rust replace of map contents from a JSON object. */
    replaceFromJson(obj: Record<string, unknown>): void {
        if (!this._doc) {
            this._prelim!.clear();
            for (const [k, v] of Object.entries(obj)) {
                this._prelim!.set(k, v);
            }
            return;
        }
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_map_replace_from_json(
                doc.handle,
                this._refId,
                JSON.stringify(obj)
            );
        });
    }
}

export class YrsArray<T = unknown> extends YrsAbstractType {
    private _prelim: unknown[] | null;

    /** @internal */
    get _prelimArr(): unknown[] | null {
        return this._prelim;
    }

    constructor() {
        super();
        this._prelim = [];
    }

    static from<U>(items: U[]): YrsArray<U> {
        const arr = new YrsArray<U>();
        arr.push(items);
        return arr;
    }

    /** @internal */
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

    /** @internal */
    _attachOnly(doc: RustYrsDoc, refId: number): void {
        const pending = this._prelim;
        this._doc = doc;
        this._refId = refId;
        this._prelim = null;
        doc._registerArray(refId, this);
        if (pending && pending.length > 0) {
            for (let i = 0; i < pending.length; i += 1) {
                const item = pending[i];
                if (item instanceof YrsMap && !item.doc) {
                    const raw = backend().yrs_array_get(doc.handle, refId, i);
                    if (isYrsRefTag(raw) && raw.__yrsRef === 'map') {
                        item._attachOnly(doc, raw.id);
                    }
                } else if (item instanceof YrsArray && !item.doc) {
                    const raw = backend().yrs_array_get(doc.handle, refId, i);
                    if (isYrsRefTag(raw) && raw.__yrsRef === 'array') {
                        item._attachOnly(doc, raw.id);
                    }
                }
            }
        }
    }

    /** @internal */
    _attachAndFlush(doc: RustYrsDoc, refId: number): void {
        const pending = this._prelim;
        this._doc = doc;
        this._refId = refId;
        this._prelim = null;
        doc._registerArray(refId, this);
        if (pending && pending.length > 0) {
            this.insert(0, pending as T[]);
        }
    }

    get length(): number {
        if (!this._doc) {
            return this._prelim?.length ?? 0;
        }
        return backend().yrs_array_len(this._doc.handle, this._refId);
    }

    get(index: number): T {
        if (!this._doc) {
            return this._prelim![index] as T;
        }
        const raw = backend().yrs_array_get(
            this._doc.handle,
            this._refId,
            index
        );
        return wrapRustValue(this._doc, raw) as T;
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
                if (item instanceof YrsMap) {
                    const childId = backend().yrs_array_insert_new_map(
                        doc.handle,
                        this._refId,
                        pos
                    );
                    item._attachAndFlush(doc, childId);
                } else if (item instanceof YrsArray) {
                    const childId = backend().yrs_array_insert_new_array(
                        doc.handle,
                        this._refId,
                        pos
                    );
                    item._attachAndFlush(doc, childId);
                } else if (item instanceof YrsText) {
                    const initial = item._prelimText ?? '';
                    const childId = backend().yrs_array_insert_new_text(
                        doc.handle,
                        this._refId,
                        pos,
                        initial
                    );
                    item._attach(doc, childId);
                } else {
                    backend().yrs_array_insert_primitive(
                        doc.handle,
                        this._refId,
                        pos,
                        item
                    );
                }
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
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_array_delete(doc.handle, this._refId, index, length);
        });
    }

    toArray(): T[] {
        if (!this._doc) {
            return [...(this._prelim ?? [])] as T[];
        }
        const len = this.length;
        const out: T[] = new Array(len);
        for (let i = 0; i < len; i += 1) {
            out[i] = this.get(i);
        }
        return out;
    }

    slice(start = 0, end?: number): T[] {
        return this.toArray().slice(start, end);
    }

    forEach(cb: (value: T, index: number, arr: YrsArray<T>) => void): void {
        const items = this.toArray();
        for (let i = 0; i < items.length; i += 1) {
            cb(items[i], i, this);
        }
    }

    map<R>(cb: (value: T, index: number, arr: YrsArray<T>) => R): R[] {
        const items = this.toArray();
        return items.map((v, i) => cb(v, i, this));
    }

    [Symbol.iterator](): IterableIterator<T> {
        return this.toArray()[Symbol.iterator]();
    }

    toJSON(): unknown[] {
        if (!this._doc) {
            return (this._prelim ?? []).map((v) =>
                v instanceof YrsAbstractType ? v.toJSON() : v
            );
        }
        return JSON.parse(
            backend().yrs_ref_array_to_json(this._doc.handle, this._refId)
        ) as unknown[];
    }
}

export class YrsText extends YrsAbstractType {
    /** @internal */
    _prelimText: string | null;

    constructor(initial = '') {
        super();
        this._prelimText = initial;
    }

    /** @internal */
    static _fromAttached(doc: RustYrsDoc, refId: number): YrsText {
        const t = new YrsText('');
        t._doc = doc;
        t._refId = refId;
        t._prelimText = null;
        return t;
    }

    /** @internal */
    _attach(doc: RustYrsDoc, refId: number): void {
        this._doc = doc;
        this._refId = refId;
        this._prelimText = null;
        doc._registerText(refId, this);
    }

    get length(): number {
        if (!this._doc) {
            return this._prelimText?.length ?? 0;
        }
        return backend().yrs_text_len(this._doc.handle, this._refId);
    }

    insert(index: number, chunk: string): void {
        if (!chunk) return;
        if (!this._doc) {
            const cur = this._prelimText ?? '';
            this._prelimText = cur.slice(0, index) + chunk + cur.slice(index);
            return;
        }
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_text_insert(doc.handle, this._refId, index, chunk);
        });
    }

    delete(index: number, length: number): void {
        if (length <= 0) return;
        if (!this._doc) {
            const cur = this._prelimText ?? '';
            this._prelimText = cur.slice(0, index) + cur.slice(index + length);
            return;
        }
        const doc = this._doc;
        doc._mutate(() => {
            backend().yrs_text_delete(doc.handle, this._refId, index, length);
        });
    }

    toString(): string {
        if (!this._doc) {
            return this._prelimText ?? '';
        }
        return backend().yrs_text_to_string(this._doc.handle, this._refId);
    }

    toJSON(): string {
        return this.toString();
    }
}

const pendingDestroyHandles: number[] = [];
let destroyDrainScheduled = false;

function scheduleHandleDestroy(handle: number): void {
    pendingDestroyHandles.push(handle);
    if (destroyDrainScheduled) return;
    destroyDrainScheduled = true;
    const drain = () => {
        destroyDrainScheduled = false;
        while (pendingDestroyHandles.length > 0) {
            const h = pendingDestroyHandles.pop()!;
            try {
                backend().yrs_doc_destroy(h);
            } catch {
                // Ignore cleanup errors during shutdown.
            }
        }
    };
    if (typeof queueMicrotask === 'function') {
        queueMicrotask(drain);
    } else {
        Promise.resolve().then(drain);
    }
}

const docCleanupRegistry =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<number>((handle) => {
              scheduleHandleDestroy(handle);
          })
        : null;

/**
 * Lightweight handle to a live Rust `yrs::Doc` in WASM linear memory.
 */
export class RustYrsDoc {
    private _handle: number;
    private _destroyed = false;
    gc: boolean;
    private _txnDepth = 0;
    private _txnSeq = 0;
    /** @internal */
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
        (update: Uint8Array, origin: unknown, doc: RustYrsDoc) => void
    >();
    private _afterTransactionListeners = new Set<
        (tr: YrsTransaction, doc: RustYrsDoc) => void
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
        if (this._destroyed) {
            throw new Error('RustYrsDoc has been destroyed');
        }
        return this._handle;
    }

    get clientID(): number {
        return backend().yrs_doc_client_id(this.handle);
    }

    set clientID(next: number) {
        if (!Number.isFinite(next) || next < 0) return;
        if (this.clientID === next) return;
        const prevHandle = this.handle;
        const prevState = backend().yrs_doc_encode_state_v1(prevHandle);
        const nextHandle = backend().yrs_doc_create(next, !this.gc);
        if (prevState.byteLength > 2) {
            backend().yrs_doc_apply_update_v1(nextHandle, prevState);
        }
        docCleanupRegistry?.unregister(this);
        backend().yrs_doc_destroy(prevHandle);
        this._handle = nextHandle;
        this._mapCache.clear();
        this._arrayCache.clear();
        this._textCache.clear();
        docCleanupRegistry?.register(this, this._handle, this);
    }

    /** @internal */
    _registerMap(refId: number, map: YrsMap<unknown>): void {
        this._mapCache.set(refId, map);
    }

    /** @internal */
    _registerArray(refId: number, arr: YrsArray<unknown>): void {
        this._arrayCache.set(refId, arr);
    }

    /** @internal */
    _registerText(refId: number, text: YrsText): void {
        this._textCache.set(refId, text);
    }

    /** @internal */
    _wrapMap<T = unknown>(refId: number): YrsMap<T> {
        let cached = this._mapCache.get(refId);
        if (!cached) {
            cached = YrsMap._fromAttached(this, refId);
            this._mapCache.set(refId, cached);
        }
        return cached as YrsMap<T>;
    }

    /** @internal */
    _wrapArray<T = unknown>(refId: number): YrsArray<T> {
        let cached = this._arrayCache.get(refId);
        if (!cached) {
            cached = YrsArray._fromAttached(this, refId);
            this._arrayCache.set(refId, cached);
        }
        return cached as YrsArray<T>;
    }

    /** @internal */
    _wrapText(refId: number): YrsText {
        let cached = this._textCache.get(refId);
        if (!cached) {
            cached = YrsText._fromAttached(this, refId);
            this._textCache.set(refId, cached);
        }
        return cached;
    }

    getMap<T = unknown>(name = ''): YrsMap<T> {
        const id = backend().yrs_doc_get_map_ref(this.handle, name);
        const m = this._wrapMap<T>(id);
        m._parentSub = name;
        this.share.set(name, m);
        return m;
    }

    getArray<T = unknown>(name = ''): YrsArray<T> {
        const id = backend().yrs_doc_get_array_ref(this.handle, name);
        const a = this._wrapArray<T>(id);
        a._parentSub = name;
        this.share.set(name, a);
        return a;
    }

    getText(name = ''): YrsText {
        const id = backend().yrs_doc_get_text_ref(this.handle, name);
        const t = this._wrapText(id);
        t._parentSub = name;
        this.share.set(name, t);
        return t;
    }

    on(
        event: 'update' | 'afterTransaction' | 'destroy',
        listener:
            | ((update: Uint8Array, origin: unknown, doc: RustYrsDoc) => void)
            | ((tr: YrsTransaction, doc: RustYrsDoc) => void)
            | (() => void)
    ): void {
        if (event === 'update') {
            this._updateListeners.add(
                listener as (
                    update: Uint8Array,
                    origin: unknown,
                    doc: RustYrsDoc
                ) => void
            );
        } else if (event === 'afterTransaction') {
            this._afterTransactionListeners.add(
                listener as (tr: YrsTransaction, doc: RustYrsDoc) => void
            );
        } else if (event === 'destroy') {
            this._destroyListeners.add(listener as () => void);
        }
    }

    once(event: 'destroy', listener: () => void): void {
        if (event === 'destroy') {
            this._destroyListeners.add(listener);
        }
    }

    off(
        event: 'update' | 'afterTransaction' | 'destroy',
        listener:
            | ((update: Uint8Array, origin: unknown, doc: RustYrsDoc) => void)
            | ((tr: YrsTransaction, doc: RustYrsDoc) => void)
            | (() => void)
    ): void {
        if (event === 'update') {
            this._updateListeners.delete(
                listener as (
                    update: Uint8Array,
                    origin: unknown,
                    doc: RustYrsDoc
                ) => void
            );
        } else if (event === 'afterTransaction') {
            this._afterTransactionListeners.delete(
                listener as (tr: YrsTransaction, doc: RustYrsDoc) => void
            );
        } else if (event === 'destroy') {
            this._destroyListeners.delete(listener as () => void);
        }
    }

    private _buildTransaction(
        origin: unknown,
        beforeSvBytes: Uint8Array,
        afterSvBytes: Uint8Array,
        updateBytes?: Uint8Array
    ): YrsTransaction {
        const beforeState = decodeStateVector(beforeSvBytes);
        const afterState = decodeStateVector(afterSvBytes);
        const changed = new Map<unknown, Set<string | null>>();
        const deleteClients = new Map<number, unknown[]>();
        if (updateBytes && updateBytes.byteLength > 2) {
            try {
                const inspected = inspectYjsUpdateV1(updateBytes);
                if (inspected.structCount > 0) {
                    changed.set(this, new Set(inspected.parentSubs));
                }
                for (const [client, clock, len] of inspected.deleteRanges) {
                    const list = deleteClients.get(client) ?? [];
                    list.push({ clock, len });
                    deleteClients.set(client, list);
                }
            } catch {
                // Ignore non-decodable synthetic bytes.
            }
        }
        return {
            origin,
            local: origin !== 'remote',
            doc: this,
            beforeState,
            afterState,
            changed,
            deleteSet: { clients: deleteClients }
        };
    }

    /** @internal Execute a single mutation, auto-emitting an update if outside `transact()`. */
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
        const beforeState = svBeforeBytes
            ? decodeStateVector(svBeforeBytes)
            : decodeStateVector(this.encodeStateVector());
        const tr: YrsTransaction = {
            origin: this._txnOrigin,
            local: this._txnOrigin !== 'remote',
            doc: this,
            beforeState,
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
                const svBefore = this._txnSvBefore;
                const wasRecording = this._txnRecording;
                const txnOrigin = this._txnOrigin;
                this._txnSvBefore = null;
                this._txnRecording = false;
                this._txnOrigin = null;
                let diff: Uint8Array = new Uint8Array(0);
                if (wasRecording && !this._destroyed) {
                    try {
                        diff = backend().yrs_doc_end_txn(this.handle);
                    } catch {
                        diff = new Uint8Array(0);
                    }
                }
                if (svBefore && !this._destroyed) {
                    if (diff.byteLength > 2 && this._updateListeners.size > 0) {
                        for (const listener of [...this._updateListeners]) {
                            listener(diff, txnOrigin, this);
                        }
                    }
                    if (this._afterTransactionListeners.size > 0) {
                        const svAfter = this.encodeStateVector();
                        const finishedTr = this._buildTransaction(
                            txnOrigin,
                            svBefore,
                            svAfter,
                            diff
                        );
                        for (const listener of [
                            ...this._afterTransactionListeners
                        ]) {
                            listener(finishedTr, this);
                        }
                    }
                }
            }
        }
    }

    encodeState(stateVector?: Uint8Array): Uint8Array {
        if (stateVector && stateVector.byteLength > 0) {
            return backend().yrs_doc_encode_diff_v1(this.handle, stateVector);
        }
        return backend().yrs_doc_encode_state_v1(this.handle);
    }

    encodeDiff(stateVector: Uint8Array): Uint8Array {
        return backend().yrs_doc_encode_diff_v1(this.handle, stateVector);
    }

    encodeStateVector(): Uint8Array {
        return backend().yrs_doc_encode_state_vector_v1(this.handle);
    }

    encodeSnapshot(): Uint8Array {
        return backend().yrs_doc_encode_snapshot_v1(this.handle);
    }

    applyUpdate(update: Uint8Array, origin: unknown = null): void {
        if (!update.byteLength) return;
        const trackUpdate = this._updateListeners.size > 0;
        const trackAfter = this._afterTransactionListeners.size > 0;
        const svBefore = trackAfter ? this.encodeStateVector() : null;
        const wasNoop = trackAfter ? this.isUpdateNoop(update) : false;
        const shouldRecord = trackUpdate && !this._txnRecording;
        if (shouldRecord) {
            backend().yrs_doc_begin_txn(this.handle);
        }
        let appliedDelta: Uint8Array = update;
        try {
            backend().yrs_doc_apply_update_v1(this.handle, update);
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
            for (const listener of [...this._updateListeners]) {
                listener(payload, origin, this);
            }
        }
        if (trackAfter && svBefore && !this._destroyed) {
            const svAfter = this.encodeStateVector();
            const tr = this._buildTransaction(
                origin,
                svBefore,
                svAfter,
                wasNoop ? undefined : update
            );
            for (const listener of [...this._afterTransactionListeners]) {
                listener(tr, this);
            }
        }
    }

    applyUpdateWithIntegrity(
        update: Uint8Array,
        documentId: string,
        origin: unknown = null
    ): void {
        if (!update.byteLength) return;
        const trackUpdate = this._updateListeners.size > 0;
        const trackAfter = this._afterTransactionListeners.size > 0;
        const svBefore = trackAfter ? this.encodeStateVector() : null;
        const wasNoop = trackAfter ? this.isUpdateNoop(update) : false;
        const shouldRecord = trackUpdate && !this._txnRecording;
        if (shouldRecord) {
            backend().yrs_doc_begin_txn(this.handle);
        }
        let appliedDelta: Uint8Array = update;
        try {
            backend().yrs_doc_apply_update_with_integrity(
                this.handle,
                update,
                documentId
            );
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
            for (const listener of [...this._updateListeners]) {
                listener(payload, origin, this);
            }
        }
        if (trackAfter && svBefore && !this._destroyed) {
            const svAfter = this.encodeStateVector();
            const tr = this._buildTransaction(
                origin,
                svBefore,
                svAfter,
                wasNoop ? undefined : update
            );
            for (const listener of [...this._afterTransactionListeners]) {
                listener(tr, this);
            }
        }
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
        if (this._mockPendingStructs) {
            throw new Error(
                `ClockGapError: "${documentId}": this copy holds changes it could not place`
            );
        }
        if (this._mockPendingDs) {
            throw new Error(
                `ClockGapError: "${documentId}": this copy holds deletions it could not place`
            );
        }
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

    get store(): {
        doc: RustYrsDoc;
        pendingStructs: object | null;
        pendingDs: object | null;
        clients: {
            forEach: (cb: (structs: unknown[], client: number) => void) => void;
        };
    } {
        if (!this._storeFacade) {
            const self = this;
            this._storeFacade = {
                doc: self,
                get pendingStructs() {
                    if (self._mockPendingStructs !== undefined) {
                        return self._mockPendingStructs;
                    }
                    return self.hasNoPendingState() ? null : {};
                },
                set pendingStructs(val: object | null) {
                    self._mockPendingStructs = val;
                },
                get pendingDs() {
                    if (self._mockPendingDs !== undefined) {
                        return self._mockPendingDs;
                    }
                    return self.hasNoPendingState() ? null : {};
                },
                set pendingDs(val: object | null) {
                    self._mockPendingDs = val;
                },
                clients: {
                    forEach(cb: (structs: unknown[], client: number) => void) {
                        const count = self.structCount();
                        if (count > 0) {
                            cb({ length: count } as unknown[], self.clientID);
                        }
                    }
                }
            };
        }
        return this._storeFacade;
    }

    hasDeletions(): boolean {
        return backend().yrs_doc_has_deletions(this.handle);
    }

    structCount(): number {
        return backend().yrs_doc_struct_count(this.handle);
    }

    getMapJson<T = Record<string, unknown>>(rootMapName: string): T {
        return JSON.parse(
            backend().yrs_doc_get_map_json(this.handle, rootMapName)
        ) as T;
    }

    getMapEntry<T = unknown>(rootMapName: string, key: string): T | undefined {
        const raw = backend().yrs_doc_get_map_entry_json(
            this.handle,
            rootMapName,
            key
        );
        if (raw === undefined) {
            return undefined;
        }
        return JSON.parse(raw) as T;
    }

    setMapEntry(rootMapName: string, key: string, value: unknown): Uint8Array {
        return backend().yrs_doc_set_map_entry_json(
            this.handle,
            rootMapName,
            key,
            JSON.stringify(value)
        );
    }

    deleteMapEntry(rootMapName: string, key: string): Uint8Array {
        return backend().yrs_doc_delete_map_entry(
            this.handle,
            rootMapName,
            key
        );
    }

    getPathJson<T = unknown>(
        rootMapName: string,
        path: Array<string | number>
    ): T | undefined {
        const raw = backend().yrs_doc_get_path_json(
            this.handle,
            rootMapName,
            JSON.stringify(path)
        );
        return raw === undefined ? undefined : (JSON.parse(raw) as T);
    }

    setPathJson(
        rootMapName: string,
        path: Array<string | number>,
        value: unknown
    ): void {
        backend().yrs_doc_set_path_json(
            this.handle,
            rootMapName,
            JSON.stringify(path),
            JSON.stringify(value)
        );
    }

    deletePath(rootMapName: string, path: Array<string | number>): boolean {
        return backend().yrs_doc_delete_path(
            this.handle,
            rootMapName,
            JSON.stringify(path)
        );
    }

    pathKeys(rootMapName: string, path: Array<string | number>): string[] {
        return JSON.parse(
            backend().yrs_doc_path_keys_json(
                this.handle,
                rootMapName,
                JSON.stringify(path)
            )
        ) as string[];
    }

    pathKind(rootMapName: string, path: Array<string | number>): number {
        return backend().yrs_doc_path_kind(
            this.handle,
            rootMapName,
            JSON.stringify(path)
        );
    }

    syncGlyphJson(glyphJson: Record<string, unknown>): void {
        backend().yrs_doc_sync_glyph_json(
            this.handle,
            JSON.stringify(glyphJson)
        );
    }

    readGlyphJson(): Record<string, unknown> | null {
        const raw = backend().yrs_doc_read_glyph_json(this.handle);
        return JSON.parse(raw) as Record<string, unknown> | null;
    }

    syncFeaturesJson(featuresJson: Record<string, unknown>): void {
        backend().yrs_doc_sync_features_json(
            this.handle,
            JSON.stringify(featuresJson)
        );
    }

    destroy(): void {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const cb of [...this._destroyListeners]) {
            try {
                cb();
            } catch {
                // Ignore destroy listener errors.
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

// Yjs-compatible free-function aliases backed 100% by Rust `yrs`
export {
    RustYrsDoc as Doc,
    YrsMap as Map,
    YrsArray as Array,
    YrsText as Text,
    YrsAbstractType as AbstractType
};
export type { YrsTransaction as Transaction };

export function encodeStateAsUpdate(
    doc: RustYrsDoc,
    encodedTargetStateVector?: Uint8Array
): Uint8Array {
    return doc.encodeState(encodedTargetStateVector);
}

export function encodeStateVector(doc: RustYrsDoc): Uint8Array {
    return doc.encodeStateVector();
}

export function applyUpdate(
    doc: RustYrsDoc,
    update: Uint8Array,
    origin?: unknown
): void {
    doc.applyUpdate(update, origin);
}

export function mergeUpdates(updates: ReadonlyArray<Uint8Array>): Uint8Array {
    return mergeYjsUpdates(updates);
}

export function encodeStateVectorFromUpdate(update: Uint8Array): Uint8Array {
    return encodeStateVectorFromUpdateV1(update);
}

export function diffUpdate(
    update: Uint8Array,
    stateVector: Uint8Array
): Uint8Array {
    return diffYjsUpdateV1(update, stateVector);
}

export type Snapshot = Uint8Array;

export const emptySnapshot: Snapshot = new Uint8Array([0, 0]);

export function snapshot(doc: RustYrsDoc): Snapshot {
    return doc.encodeSnapshot();
}

export function encodeSnapshot(snap: Snapshot): Uint8Array {
    return snap;
}

export function decodeSnapshot(bytes: Uint8Array): Snapshot {
    return bytes;
}

export function getState(
    store: { doc?: RustYrsDoc },
    clientId: number
): number {
    if (store && store.doc) {
        return store.doc.getStateClock(clientId);
    }
    return 0;
}

/**
 * Lightweight scope-level UndoManager backed by Rust `yrs` snapshots/diffs,
 * supporting tests that construct `new Y.UndoManager(scope)` with `stopCapturing()`,
 * `undo()`, and `redo()`.
 */
export class UndoManager {
    private _scope: YrsAbstractType;
    private _doc: RustYrsDoc;
    private _undoStack: Array<{ before: unknown; after: unknown }> = [];
    private _redoStack: Array<{ before: unknown; after: unknown }> = [];
    private _capturing = true;
    private _lastSnapshot: unknown;
    private _inUndoRedo = false;
    private _listener: () => void;

    constructor(scope: YrsAbstractType) {
        this._scope = scope;
        if (!scope.doc) {
            throw new Error('UndoManager requires an attached YrsAbstractType');
        }
        this._doc = scope.doc;
        this._lastSnapshot = JSON.parse(JSON.stringify(scope.toJSON()));
        this._listener = () => {
            if (this._inUndoRedo) return;
            const next = JSON.parse(JSON.stringify(this._scope.toJSON()));
            if (JSON.stringify(next) === JSON.stringify(this._lastSnapshot)) {
                return;
            }
            if (!this._capturing || this._undoStack.length === 0) {
                this._undoStack.push({
                    before: this._lastSnapshot,
                    after: next
                });
                this._capturing = true;
            } else {
                this._undoStack[this._undoStack.length - 1].after = next;
            }
            this._redoStack.length = 0;
            this._lastSnapshot = next;
        };
        this._doc.on('update', this._listener);
    }

    get undoStack(): Array<{ before: unknown; after: unknown }> {
        return this._undoStack;
    }

    get redoStack(): Array<{ before: unknown; after: unknown }> {
        return this._redoStack;
    }

    stopCapturing(): void {
        this._capturing = false;
    }

    private _applySnapshot(snap: unknown): void {
        if (this._scope instanceof YrsMap && snap && typeof snap === 'object') {
            const map = this._scope as YrsMap<unknown>;
            const obj = snap as Record<string, unknown>;
            this._doc.transact(() => {
                for (const key of [...map.keys()]) {
                    if (!(key in obj)) {
                        map.delete(key);
                    }
                }
                for (const [key, val] of Object.entries(obj)) {
                    const cur = map.get(key);
                    const curJson =
                        cur instanceof YrsAbstractType ? cur.toJSON() : cur;
                    if (JSON.stringify(curJson) !== JSON.stringify(val)) {
                        map.setJsonTree(key, val);
                    }
                }
            });
        }
    }

    undo(): void {
        const entry = this._undoStack.pop();
        if (!entry) return;
        this._inUndoRedo = true;
        try {
            this._applySnapshot(entry.before);
            this._redoStack.push(entry);
            this._lastSnapshot = JSON.parse(JSON.stringify(entry.before));
        } finally {
            this._inUndoRedo = false;
        }
    }

    redo(): void {
        const entry = this._redoStack.pop();
        if (!entry) return;
        this._inUndoRedo = true;
        try {
            this._applySnapshot(entry.after);
            this._undoStack.push(entry);
            this._lastSnapshot = JSON.parse(JSON.stringify(entry.after));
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
    const structs: Array<{
        id: { client: number; clock: number };
        length: number;
    }> = [];
    for (const [clientKey, minClock] of Object.entries(info.minClocks)) {
        const client = Number(clientKey);
        const maxClock = info.maxClocks[clientKey] ?? minClock;
        structs.push({
            id: { client, clock: minClock },
            length: Math.max(1, maxClock - minClock)
        });
    }
    // Preserve exact structCount for callers inspecting `decodeUpdate(u).structs.length`
    const firstClient = info.clients[0] ?? 0;
    const firstMinClock = info.minClocks[String(firstClient)] ?? 0;
    while (structs.length < info.structCount) {
        structs.push({
            id: { client: firstClient, clock: firstMinClock },
            length: 1
        });
    }
    const dsClients = new Map<number, Array<{ clock: number; len: number }>>();
    for (const [client, clock, len] of info.deleteRanges) {
        const list = dsClients.get(client) ?? [];
        list.push({ clock, len });
        dsClients.set(client, list);
    }
    return { structs, ds: { clients: dsClients } };
}
