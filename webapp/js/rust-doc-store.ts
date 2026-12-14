/**
 * Stateless, zero-JS-heap-copy Proxy views over the Rust-owned `RustDocStore`
 * (`counterpunch-core/src/doc_store.rs` in `babelfont_fontc_web` WASM).
 *
 * Eliminates `this._data` in `babelfont-model.ts` and `this._fontJson` in
 * `patch-sync-engine.ts`: all font data lives exclusively in Rust WASM linear
 * memory (shared between main thread and `fontc-worker.ts` in the browser, and
 * loaded directly via `wasm-dist-node` in Node/Jest).
 */

import * as webWasm from '../wasm-dist/babelfont_fontc_web';

export const RUST_DOC_HANDLE = Symbol.for('counterpunch.rustDocHandle');
export const RUST_DOC_PATH = Symbol.for('counterpunch.rustDocPath');
const proxyLifetimeRetainer = new WeakMap<object, object>();

export interface RustDocBackend {
    doc_open_json(json: string): number;
    doc_copy(handle: number): number;
    doc_close(handle: number): boolean;
    doc_to_json(handle: number): string;
    doc_revision(handle: number): number;
    doc_get_path_json(handle: number, pathJson: string): string;
    doc_value_kind(handle: number, pathJson: string): number;
    doc_get_str(handle: number, pathJson: string): string | undefined;
    doc_set_path_json(
        handle: number,
        pathJson: string,
        valueJson: string
    ): boolean;
    doc_delete_path(handle: number, pathJson: string): boolean;
    doc_has_path(handle: number, pathJson: string): boolean;
    doc_object_keys_json(handle: number, pathJson: string): string;
    doc_array_len(handle: number, pathJson: string): number;
    doc_array_push_json(
        handle: number,
        pathJson: string,
        valueJson: string
    ): number;
    doc_array_splice_json(
        handle: number,
        pathJson: string,
        start: number,
        deleteCount: number,
        itemsJson: string
    ): string;
    doc_get_f64(handle: number, pathJson: string): number;
    doc_set_f64(handle: number, pathJson: string, value: number): boolean;
    doc_glyph_count(handle: number): number;
    doc_glyph_index_by_name(handle: number, name: string): number;
    doc_glyph_names_json(handle: number): string;
    doc_drawing_get_width(
        handle: number,
        glyphIdx: number,
        layerIdx: number
    ): number;
    doc_drawing_set_width(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        width: number
    ): boolean;
    doc_node_count(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number
    ): number;
    doc_node_get_x(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        nodeIdx: number
    ): number;
    doc_node_get_y(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        nodeIdx: number
    ): number;
    doc_node_set_xy(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        nodeIdx: number,
        x: number,
        y: number
    ): boolean;
    doc_anchor_get_x?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        anchorIdx: number
    ): number;
    doc_anchor_get_y?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        anchorIdx: number
    ): number;
    doc_anchor_set_xy?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        anchorIdx: number,
        x: number,
        y: number
    ): boolean;
    doc_component_set_translation?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        tx: number,
        ty: number
    ): boolean;
    doc_glyph_drawing_indices(handle: number, glyphIdx: number): Int32Array;
    doc_drawing_path_indices(
        handle: number,
        glyphIdx: number,
        layerIdx: number
    ): Int32Array;
    doc_drawing_bounds(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        includeAnchors: boolean
    ): Float64Array;
    set_shared_memory_unified_mode?(enabled: boolean): void;
    is_shared_memory_unified_mode?(): boolean;
    doc_publish_shared_active_font?(
        handle: number,
        mergeIntoExisting: boolean
    ): number;
    doc_publish_shared_active_font_delta?(
        handle: number,
        changedGlyphsJson: string,
        mergeIntoExisting: boolean
    ): number;
    doc_publish_shared_preview_glyphs?(
        handle: number,
        glyphNamesJson: string
    ): number;
    ydoc_hydrate_local_glyphs_batch(
        handle: number,
        itemsJson: string,
        clientIdBase: number
    ): Uint8Array;
    ydoc_hydrate_local_glyphs_from_shared_worker(
        handle: number,
        pairsJson: string,
        clientIdBase: number
    ): Uint8Array;
    doc_compile(handle: number, optionsJson: string): Uint8Array;
    doc_shape(
        handle: number,
        text: string,
        locationJson: string,
        featuresJson: string
    ): string;
    // Stage B: Canonical counterpunch-core domain operations
    doc_recompose_cascade?(
        handle: number,
        seedGlyphsJson: string,
        stationId: string | undefined,
        publishMode: number
    ): string;
    doc_recompose_cascade_ex?(
        handle: number,
        seedGlyphsJson: string,
        stationId: string | undefined,
        allowedGlyphsJson: string | undefined,
        preserveGlyphsJson: string | undefined,
        skipSelfGlyphsJson: string | undefined,
        skipComposites: boolean,
        publishMode: number
    ): string;
    doc_recompose_cascade_with_diff?(
        handle: number,
        seedGlyphsJson: string,
        stationId: string | undefined,
        allowedGlyphsJson: string | undefined,
        preserveGlyphsJson: string | undefined,
        skipSelfGlyphsJson: string | undefined,
        skipComposites: boolean,
        publishMode: number
    ): string;
    doc_recompose_for_kerning_pair_with_diff?(
        handle: number,
        firstKey: string,
        secondKey: string,
        stationId: string | undefined,
        publishMode: number
    ): string;
    doc_recompose_for_kerning_group_membership_with_diff?(
        handle: number,
        glyphNamesJson: string,
        publishMode: number
    ): string;
    doc_get_automatic_composition_layout?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        allowManual: boolean
    ): string;
    doc_get_automatic_component_target_anchor_options?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        compIdx: number
    ): string;
    doc_path_insert_node?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        segmentIdx: number,
        t: number
    ): number;
    doc_path_curve_segment?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        segmentIdx: number
    ): boolean;
    doc_path_collapse_segment?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        segmentIdx: number
    ): boolean;
    doc_path_delete_keeping_shape?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        nodeIndicesJson: string,
        tolerance: number
    ): boolean;
    doc_path_reverse?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number
    ): boolean;
    ydoc_encode_geometry_topology?(topologyJson: string): string;
    core_parse_metrics_key?(rawKey: string, glyphNamesJson: string): string;
    core_extend_axes_for_designspace_location?(
        axesJson: string,
        designLocJson: string
    ): string;
    core_analyze_opentype_code?(code: string): string;
    core_count_deleted_glyph_tokens_in_feature_code?(
        code: string,
        deletedJson: string
    ): number;
    core_collect_feature_lines_referencing_deleted_glyphs?(
        code: string,
        deletedJson: string
    ): string;
    core_feature_code_references_deleted_glyph?(
        code: string,
        deletedJson: string
    ): boolean;
    core_strip_deleted_glyph_tokens_from_class_code?(
        code: string,
        deletedJson: string
    ): string;
    core_comment_out_feature_lines_referencing_deleted_glyphs?(
        code: string,
        deletedJson: string
    ): string;
    core_svg_path_bounds?(svgD: string): string;
    core_paths_bounds?(pathsJson: string): string;
    core_intersect_paths_with_line?(
        pathsJson: string,
        x1: number,
        y1: number,
        x2: number,
        y2: number
    ): string;
    core_join_cubics?(aJson: string, bJson: string, tolerance: number): string;
    ydoc_decode_geometry_topology?(raw: string): string;
    ydoc_split_shapes_for_ydoc?(shapesJson: string): string;
    ydoc_reconstruct_shapes_from_geometry?(
        topologyJson: string,
        positionsJson: string,
        shapeDataJson: string
    ): string;
    yrs_map_write_drawing_geometry?(
        handle: number,
        mapId: number,
        shapesJson: string
    ): void;
    yrs_map_read_drawing_geometry?(
        handle: number,
        mapId: number
    ): string | undefined;
    yrs_map_assert_drawing_geometry_complete?(
        handle: number,
        mapId: number
    ): void;
    yrs_map_replace_json_entry?(
        handle: number,
        mapId: number,
        key: string,
        valueJson: string
    ): void;
    yrs_array_diff_json?(
        handle: number,
        arrayId: number,
        itemsJson: string
    ): void;
    yrs_map_from_ytype?(
        handle: number,
        mapId: number,
        parentSub: string | undefined,
        isDrawing: boolean,
        glyphName?: string
    ): string;
    yrs_array_from_ytype?(handle: number, arrayId: number): string;
    yrs_map_from_ydrawing?(
        handle: number,
        mapId: number,
        glyphName?: string
    ): string;
    yrs_map_get_path?(handle: number, mapId: number, pathJson: string): string;
    yrs_map_stabilize_indexed_path?(
        handle: number,
        mapId: number,
        pathJson: string
    ): string;
    yrs_map_apply_indexed_array?(
        handle: number,
        mapId: number,
        arrayKey: string,
        itemsJson: string
    ): string;
    yrs_map_replace_contents?(
        handle: number,
        mapId: number,
        recordJson: string
    ): void;
    yrs_map_write_drawing_format_specific?(
        handle: number,
        mapId: number,
        valueJson: string
    ): boolean;
    yrs_map_merge_drawing_delta?(
        handle: number,
        mapId: number,
        deltaJson: string
    ): string;
    yrs_map_delete_path?(handle: number, mapId: number, pathJson: string): void;
    yrs_map_set_path?(
        handle: number,
        mapId: number,
        pathJson: string,
        valueJson: string,
        hasValue: boolean,
        insert: boolean
    ): string;
    yrs_font_map_to_json?(handle: number, fontMapId: number): string;
    yrs_map_fill_glyph?(handle: number, mapId: number, glyphJson: string): void;
    yrs_map_json_to_core_font?(
        handle: number,
        mapId: number,
        fontJson: string
    ): void;
    yrs_map_json_to_ydoc?(
        handle: number,
        mapId: number,
        fontJson: string
    ): void;
    yrs_read_live_indexed_pair_ids?(
        handle: number,
        byIdMapId: number,
        orderArrayId: number,
        arrayKey: string
    ): string;
    doc_recompose_for_kerning_pair?(
        handle: number,
        firstKey: string,
        secondKey: string,
        stationId: string | undefined,
        publishMode: number
    ): string;
    doc_recompose_for_kerning_group_membership?(
        handle: number,
        glyphNamesJson: string,
        publishMode: number
    ): string;
    doc_collect_component_dependents?(
        handle: number,
        seedGlyphsJson: string
    ): string;
    doc_move_anchor_and_cascade?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        anchorIdx: number,
        x: number,
        y: number,
        publishMode: number
    ): string;
    doc_set_lsb_and_cascade?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        targetLsb: number,
        publishMode: number
    ): string;
    doc_set_rsb_and_cascade?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        targetRsb: number,
        publishMode: number
    ): string;
    doc_set_width_and_cascade?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        width: number,
        publishMode: number
    ): string;
    doc_move_node_and_cascade?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        nodeIdx: number,
        x: number,
        y: number,
        publishMode: number
    ): string;
    doc_parse_metrics_key?(raw: string): string;
    doc_drawing_lsb?(
        handle: number,
        glyphIdx: number,
        layerIdx: number
    ): number;
    doc_drawing_rsb?(
        handle: number,
        glyphIdx: number,
        layerIdx: number
    ): number;
    doc_resolve_ltr_kerning?(
        handle: number,
        stationId: string,
        leftGlyph: string,
        rightGlyph: string
    ): number;
    doc_calculate_outline_compatibility?(
        handle: number,
        glyphName: string
    ): string;
    doc_preflight_delete_glyphs?(handle: number, namesJson: string): string;
    doc_preflight_manual_component_conversion?(handle: number): string;
    doc_convert_matching_manual_components?(
        handle: number,
        publishMode: number
    ): string;
    // Canonical Rust SFNT introspection (babelfont-fontc-build/src/font_reader.rs)
    get_glyph_name?(fontBytes: Uint8Array, glyphId: number): string;
    get_glyph_order?(fontBytes: Uint8Array): string[];
    get_font_axes?(fontBytes: Uint8Array): string;
    get_font_features_with_tables?(fontBytes: Uint8Array): string;
    get_stylistic_set_names?(fontBytes: Uint8Array): string;
}

let cachedBackend: RustDocBackend | null = null;

function isNodeRuntime(): boolean {
    return (
        typeof process !== 'undefined' &&
        Boolean(process.versions && process.versions.node)
    );
}

/**
 * Synchronously resolve the active Rust `RustDocStore` WASM backend:
 * - In Node/Jest: loads `webapp/wasm-dist-node/babelfont_fontc_web.js` once (~13ms).
 * - In Browser: uses the shared-memory `webapp/wasm-dist/babelfont_fontc_web` module.
 */
export function isRustDocReady(): boolean {
    if (isNodeRuntime()) {
        return true;
    }
    try {
        const backend = getRustDocBackend();
        return (
            typeof backend.doc_revision === 'function' &&
            backend.doc_revision(0) === 0
        );
    } catch {
        return false;
    }
}

export function getRustDocBackend(): RustDocBackend {
    if (cachedBackend) {
        return cachedBackend;
    }
    if (
        isNodeRuntime() &&
        typeof module !== 'undefined' &&
        typeof module.require === 'function'
    ) {
        const nodeReq = module.require.bind(module) as NodeRequire;
        const pathMod = nodeReq('path') as typeof import('path');
        const nodeWasmPath = pathMod.resolve(
            __dirname,
            '../wasm-dist-node/babelfont_fontc_web.js'
        );
        const mod = nodeReq(nodeWasmPath) as RustDocBackend;
        if (typeof mod.doc_open_json === 'function') {
            cachedBackend = mod;
            return cachedBackend;
        }
    }
    const webMod = webWasm as unknown as RustDocBackend;
    if (typeof webMod.doc_open_json === 'function') {
        cachedBackend = webMod;
        return cachedBackend;
    }
    throw new Error(
        'RustDocStore WASM backend is unavailable (doc_open_json not found).'
    );
}

const docCleanupRegistry: FinalizationRegistry<number> | null =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<number>((handle) => {
              docLifetimeTokens.delete(handle);
              docProxyCaches.delete(handle);
              glyphReadWindows.delete(handle);
              dirtyCodepointGlyphs.delete(handle);
              try {
                  getRustDocBackend().doc_close(handle);
              } catch {
                  // Best-effort GC cleanup
              }
          })
        : null;

const docLifetimeTokens = new Map<number, WeakRef<object>>();
const plainObjectToHandle = new WeakMap<object, number>();

type ProxyCacheEntry = {
    ref: WeakRef<object>;
    isArray: boolean;
};

const docProxyCaches = new Map<number, Map<string, ProxyCacheEntry>>();

const proxyCleanupRegistry: FinalizationRegistry<{
    handle: number;
    key: string;
}> | null =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<{ handle: number; key: string }>(
              ({ handle, key }) => {
                  const cache = docProxyCaches.get(handle);
                  if (!cache) return;
                  const entry = cache.get(key);
                  if (entry && entry.ref.deref() === undefined) {
                      cache.delete(key);
                  }
              }
          )
        : null;

function getOrCreateLifetimeToken(handle: number): object {
    let token = docLifetimeTokens.get(handle)?.deref();
    if (!token) {
        token = {};
        if (typeof WeakRef !== 'undefined') {
            docLifetimeTokens.set(handle, new WeakRef(token));
        }
        docCleanupRegistry?.register(token, handle, token);
    }
    return token;
}

function getInternedProxy(
    handle: number,
    key: string,
    isArray: boolean
): object | undefined {
    const cache = docProxyCaches.get(handle);
    const entry = cache?.get(key);
    if (!entry) return undefined;
    const obj = entry.ref.deref();
    if (!obj || entry.isArray !== isArray) {
        cache?.delete(key);
        return undefined;
    }
    return obj;
}

function internProxy(
    handle: number,
    key: string,
    isArray: boolean,
    proxy: object
): void {
    if (typeof WeakRef === 'undefined') return;
    let cache = docProxyCaches.get(handle);
    if (!cache) {
        cache = new Map();
        docProxyCaches.set(handle, cache);
    }
    cache.set(key, { ref: new WeakRef(proxy), isArray });
    proxyCleanupRegistry?.register(proxy, { handle, key });
}

function invalidateProxySubtree(
    handle: number,
    basePath: (string | number)[],
    includeSelf: boolean
): void {
    const cache = docProxyCaches.get(handle);
    if (!cache || cache.size === 0) return;
    const exact = proxyCacheKey(basePath);
    if (includeSelf) {
        cache.delete(exact);
    }
    const prefix = basePath.length === 0 ? '' : exact + '\0';
    for (const key of cache.keys()) {
        if ((prefix === '' || key.startsWith(prefix)) && key !== exact) {
            cache.delete(key);
        }
    }
}

export function retainRustDocToken(handle: number): object {
    return getOrCreateLifetimeToken(handle);
}

export function registerRustDocForGC(_owner: object, handle: number): void {
    // Lifetime is managed via the shared per-handle token stored on live
    // root/sub proxy targets and Font/PatchSyncEngine instances.
    getOrCreateLifetimeToken(handle);
}

export function unregisterRustDocForGC(_owner: object): void {
    // No-op: shared per-handle token handles GC cleanup safely.
}

export function openRustDoc(input: string | Record<string, unknown>): number {
    const backend = getRustDocBackend();
    if (
        input &&
        typeof input === 'object' &&
        typeof (input as Record<symbol, unknown>)[RUST_DOC_HANDLE] === 'number'
    ) {
        const existingHandle = (input as Record<symbol, number>)[
            RUST_DOC_HANDLE
        ];
        const existingPath = (input as Record<symbol, (string | number)[]>)[
            RUST_DOC_PATH
        ];
        if (!existingPath || existingPath.length === 0) {
            return existingHandle;
        }
    }
    if (input && typeof input === 'object') {
        const mapped = plainObjectToHandle.get(input);
        if (mapped !== undefined && backend.doc_revision(mapped) > 0) {
            return mapped;
        }
    }
    const json =
        typeof input === 'string' ? input : JSON.stringify(input ?? {});
    const handle = backend.doc_open_json(json);
    getOrCreateLifetimeToken(handle);
    if (input && typeof input === 'object') {
        plainObjectToHandle.set(input, handle);
    }
    return handle;
}

export function copyRustDoc(handle: number): number {
    const copied = getRustDocBackend().doc_copy(handle);
    getOrCreateLifetimeToken(copied);
    return copied;
}

export function closeRustDoc(handle: number): boolean {
    glyphReadWindows.delete(handle);
    dirtyCodepointGlyphs.delete(handle);
    docProxyCaches.delete(handle);
    const token = docLifetimeTokens.get(handle)?.deref();
    if (token) {
        docCleanupRegistry?.unregister(token);
    }
    docLifetimeTokens.delete(handle);
    return getRustDocBackend().doc_close(handle);
}

export function getRustDocHandle(value: unknown): number | null {
    if (value && typeof value === 'object') {
        const h = (value as Record<symbol, unknown>)[RUST_DOC_HANDLE];
        if (typeof h === 'number') return h;
    }
    return null;
}

export function getRustDocPath(value: unknown): (string | number)[] | null {
    if (value && typeof value === 'object') {
        const p = (value as Record<symbol, unknown>)[RUST_DOC_PATH];
        if (Array.isArray(p)) return p as (string | number)[];
    }
    return null;
}

export function isSharedMemoryUnifiedMode(): boolean {
    try {
        const backend = getRustDocBackend();
        return backend.is_shared_memory_unified_mode?.() === true;
    } catch {
        return false;
    }
}

export function publishRustDocToSharedActiveFont(
    handle: number,
    mergeIntoExisting = false,
    changedGlyphs?: string[]
): number {
    const backend = getRustDocBackend();
    if (
        changedGlyphs &&
        changedGlyphs.length > 0 &&
        typeof backend.doc_publish_shared_active_font_delta === 'function'
    ) {
        return backend.doc_publish_shared_active_font_delta(
            handle,
            JSON.stringify(changedGlyphs),
            mergeIntoExisting
        );
    }
    if (typeof backend.doc_publish_shared_active_font !== 'function') {
        return 0;
    }
    return backend.doc_publish_shared_active_font(handle, mergeIntoExisting);
}

export function publishSharedPreviewGlyphs(
    handle: number,
    glyphNames: string[]
): number {
    const backend = getRustDocBackend();
    if (typeof backend.doc_publish_shared_preview_glyphs !== 'function') {
        return 0;
    }
    return backend.doc_publish_shared_preview_glyphs(
        handle,
        JSON.stringify(glyphNames)
    );
}

/**
 * Evict only the mutated glyph indices from `glyphReadWindows` and advance
 * `win.rev` to match Rust's new `doc_revision(handle)` so unaffected cached
 * glyphs stay hot across Rust-side cascades.
 */
function syncReadWindowAfterRustMutation(
    handle: number,
    mutatedGlyphNames: readonly string[]
): void {
    const win = glyphReadWindows.get(handle);
    if (!win) return;
    const backend = getRustDocBackend();
    for (const name of mutatedGlyphNames) {
        const idx = backend.doc_glyph_index_by_name(handle, name);
        if (idx >= 0) {
            win.glyphs.delete(idx);
        }
    }
    win.rev = backend.doc_revision(handle);
}

export function runRustRecomposeCascade(
    handle: number,
    seedGlyphNames: string[],
    stationId?: string,
    publishMode = 0,
    options?: {
        allowedGlyphNames?: Iterable<string>;
        preserveGlyphNames?: Iterable<string>;
        skipSelfGlyphNames?: Iterable<string>;
        skipComposites?: boolean;
    }
): string[] | null {
    const backend = getRustDocBackend();
    const hasFilter =
        Boolean(options?.allowedGlyphNames) ||
        Boolean(options?.preserveGlyphNames) ||
        Boolean(options?.skipSelfGlyphNames) ||
        Boolean(options?.skipComposites);
    try {
        let raw: string;
        if (hasFilter) {
            if (typeof backend.doc_recompose_cascade_ex !== 'function') {
                return null;
            }
            raw = backend.doc_recompose_cascade_ex(
                handle,
                JSON.stringify(seedGlyphNames),
                stationId,
                options?.allowedGlyphNames
                    ? JSON.stringify(Array.from(options.allowedGlyphNames))
                    : undefined,
                options?.preserveGlyphNames
                    ? JSON.stringify(Array.from(options.preserveGlyphNames))
                    : undefined,
                options?.skipSelfGlyphNames
                    ? JSON.stringify(Array.from(options.skipSelfGlyphNames))
                    : undefined,
                Boolean(options?.skipComposites),
                publishMode
            );
        } else {
            if (typeof backend.doc_recompose_cascade !== 'function') {
                return null;
            }
            raw = backend.doc_recompose_cascade(
                handle,
                JSON.stringify(seedGlyphNames),
                stationId,
                publishMode
            );
        }
        const mutated = raw ? (JSON.parse(raw) as string[]) : [];
        if (mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, mutated);
        }
        return mutated;
    } catch {
        return null;
    }
}

export interface RustCascadeLayerDiff {
    glyphIdx: number;
    layerIdx: number;
    glyphName?: string;
    layerId?: string;
    oldWidth: number | null;
    newWidth: number | null;
    compDiffs: Array<
        [number, Record<string, unknown>, Record<string, unknown>]
    >;
    nodeDiffs: Array<[string, string, string]>;
    anchorDiffs: Array<[number, number, number, number, number]>;
}

export function runRustRecomposeCascadeWithDiff(
    handle: number,
    seedGlyphNames: string[],
    stationId?: string,
    publishMode = 0,
    options?: {
        allowedGlyphNames?: Iterable<string>;
        preserveGlyphNames?: Iterable<string>;
        skipSelfGlyphNames?: Iterable<string>;
        skipComposites?: boolean;
    }
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_recompose_cascade_with_diff !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_recompose_cascade_with_diff(
            handle,
            JSON.stringify(seedGlyphNames),
            stationId,
            options?.allowedGlyphNames
                ? JSON.stringify(Array.from(options.allowedGlyphNames))
                : undefined,
            options?.preserveGlyphNames
                ? JSON.stringify(Array.from(options.preserveGlyphNames))
                : undefined,
            options?.skipSelfGlyphNames
                ? JSON.stringify(Array.from(options.skipSelfGlyphNames))
                : undefined,
            Boolean(options?.skipComposites),
            publishMode
        );
        const parsed = JSON.parse(raw) as {
            mutated: string[];
            diffs: RustCascadeLayerDiff[];
        };
        if (parsed.mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, parsed.mutated);
        }
        return parsed;
    } catch {
        return null;
    }
}

export function runRustRecomposeForKerningPairWithDiff(
    handle: number,
    firstKey: string,
    secondKey: string,
    stationId?: string,
    publishMode = 0
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_recompose_for_kerning_pair_with_diff !== 'function'
    ) {
        return null;
    }
    try {
        const raw = backend.doc_recompose_for_kerning_pair_with_diff(
            handle,
            firstKey,
            secondKey,
            stationId,
            publishMode
        );
        const parsed = JSON.parse(raw) as {
            mutated: string[];
            diffs: RustCascadeLayerDiff[];
        };
        if (parsed.mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, parsed.mutated);
        }
        return parsed;
    } catch {
        return null;
    }
}

export function runRustRecomposeForKerningGroupMembershipWithDiff(
    handle: number,
    glyphNames: string[],
    publishMode = 0
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_recompose_for_kerning_group_membership_with_diff !==
        'function'
    ) {
        return null;
    }
    try {
        const raw =
            backend.doc_recompose_for_kerning_group_membership_with_diff(
                handle,
                JSON.stringify(glyphNames),
                publishMode
            );
        const parsed = JSON.parse(raw) as {
            mutated: string[];
            diffs: RustCascadeLayerDiff[];
        };
        if (parsed.mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, parsed.mutated);
        }
        return parsed;
    } catch {
        return null;
    }
}

export interface RustAutomaticCompositionLayout {
    placements: Array<{
        translationX: number;
        translationY: number;
        attached: boolean;
        hasAttachment: boolean;
    }>;
    baseBounds: {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
        width: number;
        height: number;
    } | null;
    baseAdvanceWidth: number;
    derivedWidth: number;
}

export function runRustGetAutomaticCompositionLayout(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    allowManual = false
): RustAutomaticCompositionLayout | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_get_automatic_composition_layout !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_get_automatic_composition_layout(
            handle,
            glyphIdx,
            layerIdx,
            allowManual
        );
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustAutomaticCompositionLayout;
    } catch {
        return null;
    }
}

export function runRustGetAutomaticComponentTargetAnchorOptions(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    compIdx: number
): string[] | null {
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_get_automatic_component_target_anchor_options !==
        'function'
    ) {
        return null;
    }
    try {
        const raw = backend.doc_get_automatic_component_target_anchor_options(
            handle,
            glyphIdx,
            layerIdx,
            compIdx
        );
        if (!raw) return [];
        return JSON.parse(raw) as string[];
    } catch {
        return null;
    }
}

export function runRustPreflightManualComponentConversion(handle: number): {
    convertibleGlyphNames: string[];
    compositeGlyphCount: number;
} | null {
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_preflight_manual_component_conversion !== 'function'
    ) {
        return null;
    }
    try {
        const raw = backend.doc_preflight_manual_component_conversion(handle);
        if (!raw || raw === 'null') return null;
        const parsed = JSON.parse(raw) as {
            convertible_glyph_names?: string[];
            composite_glyph_count?: number;
        };
        if (!Array.isArray(parsed.convertible_glyph_names)) return null;
        return {
            convertibleGlyphNames: parsed.convertible_glyph_names,
            compositeGlyphCount: parsed.composite_glyph_count ?? 0
        };
    } catch {
        return null;
    }
}

export function runRustOutlineCompatibility(
    handle: number,
    glyphName: string
): {
    compatible: boolean;
    drawingCount: number;
    referenceDrawingId?: string;
    incompatibleDrawingIds: string[];
} | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_calculate_outline_compatibility !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_calculate_outline_compatibility(
            handle,
            glyphName
        );
        if (!raw || raw === 'null') return null;
        const parsed = JSON.parse(raw) as {
            compatible: boolean;
            drawing_count: number;
            reference_drawing_id?: string | null;
            incompatible_drawing_ids: string[];
        };
        return {
            compatible: parsed.compatible,
            drawingCount: parsed.drawing_count,
            referenceDrawingId: parsed.reference_drawing_id ?? undefined,
            incompatibleDrawingIds: parsed.incompatible_drawing_ids
        };
    } catch {
        return null;
    }
}

export function runRustRecomposeForKerningPair(
    handle: number,
    firstKey: string,
    secondKey: string,
    stationId?: string,
    publishMode = 0
): string[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_recompose_for_kerning_pair !== 'function') {
        return null;
    }
    const raw = backend.doc_recompose_for_kerning_pair(
        handle,
        firstKey,
        secondKey,
        stationId,
        publishMode
    );
    const mutated = raw ? (JSON.parse(raw) as string[]) : [];
    if (mutated.length > 0) {
        syncReadWindowAfterRustMutation(handle, mutated);
    }
    return mutated;
}

export function runRustRecomposeForKerningGroupMembership(
    handle: number,
    glyphNames: string[],
    publishMode = 0
): string[] | null {
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_recompose_for_kerning_group_membership !== 'function'
    ) {
        return null;
    }
    const raw = backend.doc_recompose_for_kerning_group_membership(
        handle,
        JSON.stringify(glyphNames),
        publishMode
    );
    const mutated = raw ? (JSON.parse(raw) as string[]) : [];
    if (mutated.length > 0) {
        syncReadWindowAfterRustMutation(handle, mutated);
    }
    return mutated;
}

export function runRustMoveAnchorAndCascade(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    anchorIdx: number,
    x: number,
    y: number,
    publishMode = 0
): string[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_move_anchor_and_cascade !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_move_anchor_and_cascade(
            handle,
            glyphIdx,
            layerIdx,
            anchorIdx,
            x,
            y,
            publishMode
        );
        const mutated = raw ? (JSON.parse(raw) as string[]) : [];
        if (mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, mutated);
        }
        return mutated;
    } catch {
        return null;
    }
}

export function runRustSetLsbAndCascade(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    targetLsb: number,
    publishMode = 0
): string[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_set_lsb_and_cascade !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_set_lsb_and_cascade(
            handle,
            glyphIdx,
            layerIdx,
            targetLsb,
            publishMode
        );
        const mutated = raw ? (JSON.parse(raw) as string[]) : [];
        if (mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, mutated);
        }
        return mutated;
    } catch {
        return null;
    }
}

export function runRustSetRsbAndCascade(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    targetRsb: number,
    publishMode = 0
): string[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_set_rsb_and_cascade !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_set_rsb_and_cascade(
            handle,
            glyphIdx,
            layerIdx,
            targetRsb,
            publishMode
        );
        const mutated = raw ? (JSON.parse(raw) as string[]) : [];
        if (mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, mutated);
        }
        return mutated;
    } catch {
        return null;
    }
}

export function runRustSetWidthAndCascade(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    width: number,
    publishMode = 0
): string[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_set_width_and_cascade !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_set_width_and_cascade(
            handle,
            glyphIdx,
            layerIdx,
            width,
            publishMode
        );
        const mutated = raw ? (JSON.parse(raw) as string[]) : [];
        if (mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, mutated);
        }
        return mutated;
    } catch {
        return null;
    }
}

export function runRustMoveNodeAndCascade(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    shapeIdx: number,
    nodeIdx: number,
    x: number,
    y: number,
    publishMode = 0
): string[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_move_node_and_cascade !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_move_node_and_cascade(
            handle,
            glyphIdx,
            layerIdx,
            shapeIdx,
            nodeIdx,
            x,
            y,
            publishMode
        );
        const mutated = raw ? (JSON.parse(raw) as string[]) : [];
        if (mutated.length > 0) {
            syncReadWindowAfterRustMutation(handle, mutated);
        }
        return mutated;
    } catch {
        return null;
    }
}

export function runRustResolveLtrKerning(
    handle: number,
    stationId: string,
    leftGlyph: string,
    rightGlyph: string
): number | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_resolve_ltr_kerning !== 'function') {
        return null;
    }
    return backend.doc_resolve_ltr_kerning(
        handle,
        stationId,
        leftGlyph,
        rightGlyph
    );
}

function proxyCacheKey(path: (string | number)[]): string {
    const len = path.length;
    if (len === 0) return '';
    if (len === 1) return String(path[0]);
    if (len === 2) return `${path[0]}\0${path[1]}`;
    if (len === 3) return `${path[0]}\0${path[1]}\0${path[2]}`;
    if (len === 4) return `${path[0]}\0${path[1]}\0${path[2]}\0${path[3]}`;
    return path.join('\0');
}

function encodePath(path: (string | number)[]): string {
    return path.length === 0 ? '[]' : JSON.stringify(path);
}

function parseJsonOrUndefined(raw: string): unknown {
    if (!raw) return undefined;
    return JSON.parse(raw);
}

function isArrayIndexKey(prop: string | symbol): number | null {
    if (typeof prop !== 'string') return null;
    if (prop.length === 0) return null;
    const n = Number(prop);
    if (Number.isInteger(n) && n >= 0 && String(n) === prop) {
        return n;
    }
    return null;
}

/**
 * Tiny revision-gated read-through window (at most 4 glyphs per handle, ~20 KB).
 * Automatically invalidated whenever `doc_revision(handle)` advances on any
 * Rust mutation, so it can never serve stale data while avoiding thousands of
 * redundant WASM crossings when walking a single glyph's drawings/nodes.
 */
const MAX_GLYPH_READ_WINDOW = 256;
const glyphReadWindows = new Map<
    number,
    {
        rev: number;
        glyphs: Map<number, Record<string, unknown>>;
        metaFields: Map<string, unknown>;
        glyphNames: string[] | null;
        glyphCodepoints: Map<number, number[] | undefined>;
        catalogCodepointsByName: Map<string, number[]> | null | undefined;
    }
>();

const dirtyCodepointGlyphs = new Map<number, Set<string>>();

function markGlyphCodepointsDirty(
    handle: number,
    glyphName: string | undefined
): void {
    if (!glyphName) return;
    let set = dirtyCodepointGlyphs.get(handle);
    if (!set) {
        set = new Set();
        dirtyCodepointGlyphs.set(handle, set);
    }
    set.add(glyphName);
}

function markInsertedGlyphItemsDirty(handle: number, items: unknown[]): void {
    for (const item of items) {
        if (
            item &&
            typeof item === 'object' &&
            typeof (item as Record<string, unknown>).name === 'string'
        ) {
            markGlyphCodepointsDirty(
                handle,
                (item as Record<string, unknown>).name as string
            );
        }
    }
}

function getDocReadWindow(backend: RustDocBackend, handle: number) {
    const rev = backend.doc_revision(handle);
    let win = glyphReadWindows.get(handle);
    if (!win || win.rev !== rev) {
        win = {
            rev,
            glyphs: new Map(),
            metaFields: new Map(),
            glyphNames: null,
            glyphCodepoints: new Map(),
            catalogCodepointsByName: undefined
        };
        glyphReadWindows.set(handle, win);
    }
    return win;
}

function readCachedGlyphName(
    backend: RustDocBackend,
    handle: number,
    glyphIdx: number
): string | undefined {
    const win = getDocReadWindow(backend, handle);
    if (win.glyphNames === null) {
        try {
            win.glyphNames = JSON.parse(
                backend.doc_glyph_names_json(handle)
            ) as string[];
        } catch {
            win.glyphNames = [];
        }
    }
    return win.glyphNames[glyphIdx];
}

function readCachedGlyphObject(
    backend: RustDocBackend,
    handle: number,
    glyphIdx: number
): Record<string, unknown> | undefined {
    const win = getDocReadWindow(backend, handle);
    const hit = win.glyphs.get(glyphIdx);
    if (hit !== undefined) {
        // Refresh LRU position on hit
        win.glyphs.delete(glyphIdx);
        win.glyphs.set(glyphIdx, hit);
        return hit;
    }
    const raw = backend.doc_get_path_json(handle, `["glyphs",${glyphIdx}]`);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (win.glyphs.size >= MAX_GLYPH_READ_WINDOW) {
        const oldestKey = win.glyphs.keys().next().value;
        if (oldestKey !== undefined) {
            win.glyphs.delete(oldestKey);
        }
    }
    win.glyphs.set(glyphIdx, parsed);
    return parsed;
}

const CACHED_SMALL_META_KEYS = new Set([
    'masters',
    'axes',
    'instances',
    'names',
    'upm',
    'version',
    'note',
    'date',
    'features',
    'format_specific',
    'glyphCatalog',
    'glyphOrder',
    'codepointIndex',
    'first_kern_groups',
    'second_kern_groups'
]);

function readCachedMetaField(
    backend: RustDocBackend,
    handle: number,
    key: string
): { hit: true; value: unknown } | { hit: false } {
    if (!CACHED_SMALL_META_KEYS.has(key)) return { hit: false };
    const win = getDocReadWindow(backend, handle);
    if (win.metaFields.has(key)) {
        return { hit: true, value: win.metaFields.get(key) };
    }
    const raw = backend.doc_get_path_json(handle, JSON.stringify([key]));
    const parsed = raw ? JSON.parse(raw) : undefined;
    win.metaFields.set(key, parsed);
    return { hit: true, value: parsed };
}

function stepPlainValue(
    root: unknown,
    path: (string | number)[],
    startIdx: number
): unknown {
    let cur: unknown = root;
    for (let i = startIdx; i < path.length; i++) {
        if (cur === null || cur === undefined || typeof cur !== 'object') {
            return undefined;
        }
        cur = (cur as Record<string | number, unknown>)[path[i]];
    }
    return cur;
}

function readCachedGlyphCodepoints(
    backend: RustDocBackend,
    handle: number,
    glyphIdx: number
): number[] | undefined {
    const win = getDocReadWindow(backend, handle);
    const cachedGlyph = win.glyphs.get(glyphIdx);
    if (cachedGlyph !== undefined) {
        return cachedGlyph.codepoints as number[] | undefined;
    }
    if (win.glyphCodepoints.has(glyphIdx)) {
        return win.glyphCodepoints.get(glyphIdx);
    }
    const name = readCachedGlyphName(backend, handle, glyphIdx);
    const isDirtyCodepoints =
        Boolean(name) &&
        dirtyCodepointGlyphs.get(handle)?.has(name as string) === true;
    if (!isDirtyCodepoints) {
        if (win.catalogCodepointsByName === undefined) {
            const catMeta = readCachedMetaField(
                backend,
                handle,
                'glyphCatalog'
            );
            if (
                catMeta.hit &&
                catMeta.value &&
                typeof catMeta.value === 'object'
            ) {
                const byName = new Map<string, number[]>();
                for (const entry of Object.values(
                    catMeta.value as Record<string, unknown>
                )) {
                    if (!entry || typeof entry !== 'object') continue;
                    const rec = entry as Record<string, unknown>;
                    if (
                        rec.deleted === true ||
                        typeof rec.name !== 'string' ||
                        !rec.name ||
                        !Array.isArray(rec.codepoints)
                    ) {
                        continue;
                    }
                    byName.set(rec.name, rec.codepoints as number[]);
                }
                win.catalogCodepointsByName = byName.size > 0 ? byName : null;
            } else {
                win.catalogCodepointsByName = null;
            }
        }
        if (
            win.catalogCodepointsByName !== null &&
            name &&
            win.catalogCodepointsByName.has(name)
        ) {
            const cps = win.catalogCodepointsByName.get(name)!;
            win.glyphCodepoints.set(glyphIdx, cps);
            return cps;
        }
    }
    const raw = backend.doc_get_path_json(
        handle,
        encodePath(['glyphs', glyphIdx, 'codepoints'])
    );
    const parsed = raw ? (JSON.parse(raw) as number[]) : undefined;
    win.glyphCodepoints.set(glyphIdx, parsed);
    return parsed;
}

function readCachedPlainAtPath(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[]
): { hit: true; value: unknown } | { hit: false } {
    if (
        path.length >= 3 &&
        path[0] === 'glyphs' &&
        typeof path[1] === 'number' &&
        path[2] === 'codepoints'
    ) {
        const cps = readCachedGlyphCodepoints(backend, handle, path[1]);
        const val = path.length === 3 ? cps : stepPlainValue(cps, path, 3);
        return { hit: true, value: val };
    }
    if (
        path.length >= 2 &&
        path[0] === 'glyphs' &&
        typeof path[1] === 'number'
    ) {
        const glyphObj = readCachedGlyphObject(backend, handle, path[1]);
        if (glyphObj === undefined) return { hit: true, value: undefined };
        const val =
            path.length === 2 ? glyphObj : stepPlainValue(glyphObj, path, 2);
        return { hit: true, value: val };
    }
    if (path.length >= 1 && typeof path[0] === 'string') {
        const meta = readCachedMetaField(backend, handle, path[0]);
        if (meta.hit) {
            const val =
                path.length === 1
                    ? meta.value
                    : stepPlainValue(meta.value, path, 1);
            return { hit: true, value: val };
        }
    }
    return { hit: false };
}

/**
 * Inspect whether a path in `RustDocStore` holds an array, object, primitive, or missing.
 */
function readValueOrProxy(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[]
): unknown {
    // Fast zero-serialization paths for glyph array entries and scalar headers.
    if (path[0] === 'glyphs' && typeof path[1] === 'number') {
        if (path.length === 2) {
            if (path[1] < 0 || path[1] >= backend.doc_glyph_count(handle)) {
                return undefined;
            }
            return createRustDocObjectProxy(backend, handle, path);
        }
        if (path.length === 3 && path[2] === 'name') {
            return readCachedGlyphName(backend, handle, path[1]);
        }
        if (path.length === 3 && (path[2] === 'id' || path[2] === 'category')) {
            const win = getDocReadWindow(backend, handle);
            const cachedGlyph = win.glyphs.get(path[1]);
            if (cachedGlyph !== undefined) {
                return cachedGlyph[path[2]];
            }
            return backend.doc_get_str(handle, encodePath(path));
        }
    }
    const cached = readCachedPlainAtPath(backend, handle, path);
    if (cached.hit) {
        const val = cached.value;
        if (val === null || val === undefined || typeof val !== 'object') {
            return val;
        }
        return Array.isArray(val)
            ? createRustDocArrayProxy(backend, handle, path)
            : createRustDocObjectProxy(backend, handle, path);
    }

    const pJson = encodePath(path);
    const kind = backend.doc_value_kind(handle, pJson);
    switch (kind) {
        case 0:
            return undefined;
        case 1:
            return null;
        case 2:
            return false;
        case 3:
            return true;
        case 4:
            return backend.doc_get_f64(handle, pJson);
        case 5:
            return backend.doc_get_str(handle, pJson);
        case 6:
            return createRustDocArrayProxy(backend, handle, path);
        case 7:
            return createRustDocObjectProxy(backend, handle, path);
        default:
            return undefined;
    }
}

function safeJsonStringify(value: unknown): string | undefined {
    try {
        return JSON.stringify(value);
    } catch {
        const seen = new WeakSet<object>();
        return JSON.stringify(value, (_k, v) => {
            if (typeof v === 'function' || typeof v === 'symbol') {
                return undefined;
            }
            if (v && typeof v === 'object') {
                if (seen.has(v)) {
                    return undefined;
                }
                seen.add(v);
            }
            return v;
        });
    }
}

function patchReadWindowAfterGlyphWrite(
    backend: RustDocBackend,
    handle: number,
    prevRev: number,
    path: (string | number)[],
    value: unknown,
    isDelete: boolean,
    preSerializedJson?: string
): void {
    const win = glyphReadWindows.get(handle);
    const isWarmWin = Boolean(win && win.rev === prevRev);
    const oldGlyphName =
        isWarmWin &&
        path.length === 2 &&
        path[0] === 'glyphs' &&
        typeof path[1] === 'number'
            ? (win!.glyphNames?.[path[1]] ??
              (typeof win!.glyphs.get(path[1])?.name === 'string'
                  ? (win!.glyphs.get(path[1])!.name as string)
                  : undefined))
            : undefined;

    if (isWarmWin && win) {
        const nextRev = backend.doc_revision(handle);
        if (
            path.length >= 3 &&
            path[0] === 'glyphs' &&
            typeof path[1] === 'number'
        ) {
            const gIdx = path[1];
            const cachedGlyph = win.glyphs.get(gIdx);
            if (cachedGlyph !== undefined) {
                let parent: unknown = cachedGlyph;
                for (let i = 2; i < path.length - 1; i++) {
                    if (
                        parent === null ||
                        parent === undefined ||
                        typeof parent !== 'object'
                    ) {
                        parent = undefined;
                        break;
                    }
                    parent = (parent as Record<string | number, unknown>)[
                        path[i]
                    ];
                }
                const lastKey = path[path.length - 1];
                if (
                    parent !== null &&
                    parent !== undefined &&
                    typeof parent === 'object'
                ) {
                    if (isDelete) {
                        delete (parent as Record<string | number, unknown>)[
                            lastKey
                        ];
                    } else if (value === null || typeof value !== 'object') {
                        (parent as Record<string | number, unknown>)[lastKey] =
                            value;
                    } else if (getRustDocHandle(value) === null) {
                        // Keep glyph warm in read window on plain object/array writes
                        // (e.g. component.transform during automatic recomposition)
                        try {
                            (parent as Record<string | number, unknown>)[
                                lastKey
                            ] = JSON.parse(
                                preSerializedJson !== undefined
                                    ? preSerializedJson
                                    : JSON.stringify(value)
                            );
                        } catch {
                            win.glyphs.delete(gIdx);
                        }
                    } else {
                        // Evict only this one glyph so metaFields & glyphNames stay warm
                        win.glyphs.delete(gIdx);
                    }
                } else {
                    win.glyphs.delete(gIdx);
                }
            }
            if (path.length === 3 && path[2] === 'name') {
                win.glyphCodepoints.delete(gIdx);
                if (win.glyphNames) {
                    if (typeof value === 'string') {
                        win.glyphNames[gIdx] = value;
                    } else {
                        win.glyphNames = null;
                    }
                }
            }
            if (path[2] === 'codepoints') {
                win.glyphCodepoints.delete(gIdx);
                if (win.catalogCodepointsByName) {
                    const gName = win.glyphNames?.[gIdx];
                    if (gName) {
                        win.catalogCodepointsByName.delete(gName);
                    } else {
                        win.catalogCodepointsByName = undefined;
                    }
                }
            }
            win.rev = nextRev;
        } else if (
            path.length === 2 &&
            path[0] === 'glyphs' &&
            typeof path[1] === 'number'
        ) {
            const gIdx = path[1];
            win.glyphs.delete(gIdx);
            win.glyphCodepoints.delete(gIdx);
            if (win.catalogCodepointsByName) {
                win.catalogCodepointsByName = undefined;
            }
            if (win.glyphNames) {
                const newName =
                    !isDelete &&
                    value &&
                    typeof value === 'object' &&
                    typeof (value as Record<string, unknown>).name === 'string'
                        ? ((value as Record<string, unknown>).name as string)
                        : null;
                if (newName !== null && gIdx < win.glyphNames.length) {
                    win.glyphNames[gIdx] = newName;
                } else {
                    win.glyphNames = null;
                }
            }
            win.rev = nextRev;
        } else if (
            path.length >= 3 &&
            path[0] === 'masters' &&
            typeof path[1] === 'number' &&
            (path[2] === 'kerning' || path[2] === 'kerning_rtl')
        ) {
            const cachedMasters = win.metaFields.get('masters');
            if (win.metaFields.has('masters')) {
                const master =
                    Array.isArray(cachedMasters) &&
                    cachedMasters[path[1]] &&
                    typeof cachedMasters[path[1]] === 'object'
                        ? (cachedMasters[path[1]] as Record<string, unknown>)
                        : null;
                if (master && path.length === 4) {
                    const kernField = path[2];
                    const pairKey = path[3];
                    let kernObj = master[kernField] as
                        Record<string | number, unknown> | undefined;
                    if (isDelete) {
                        if (kernObj && typeof kernObj === 'object') {
                            delete kernObj[pairKey];
                        }
                    } else if (value === null || typeof value !== 'object') {
                        if (!kernObj || typeof kernObj !== 'object') {
                            kernObj = {};
                            master[kernField] = kernObj;
                        }
                        kernObj[pairKey] = value;
                    } else {
                        win.metaFields.delete('masters');
                    }
                } else if (master && path.length === 3) {
                    if (isDelete) {
                        delete master[path[2]];
                    } else if (
                        value &&
                        typeof value === 'object' &&
                        getRustDocHandle(value) === null
                    ) {
                        try {
                            master[path[2]] = JSON.parse(
                                preSerializedJson !== undefined
                                    ? preSerializedJson
                                    : JSON.stringify(value)
                            );
                        } catch {
                            win.metaFields.delete('masters');
                        }
                    } else {
                        win.metaFields.delete('masters');
                    }
                } else {
                    win.metaFields.delete('masters');
                }
            }
            win.rev = nextRev;
        } else if (
            path.length >= 1 &&
            typeof path[0] === 'string' &&
            CACHED_SMALL_META_KEYS.has(path[0])
        ) {
            win.metaFields.delete(path[0]);
            if (path[0] === 'glyphCatalog') {
                win.catalogCodepointsByName = undefined;
                win.glyphCodepoints.clear();
            }
            win.rev = nextRev;
        }
    }

    // Update dirtyCodepointGlyphs after warm-window patching so any fallback
    // readCachedGlyphName() sees the updated revision and never wipes `win`.
    if (
        (path.length === 1 && path[0] === 'glyphs') ||
        (path.length >= 1 && path[0] === 'glyphCatalog')
    ) {
        dirtyCodepointGlyphs.delete(handle);
    } else if (
        path.length >= 3 &&
        path[0] === 'glyphs' &&
        typeof path[1] === 'number' &&
        path[2] === 'codepoints'
    ) {
        markGlyphCodepointsDirty(
            handle,
            readCachedGlyphName(backend, handle, path[1])
        );
    } else if (
        path.length === 3 &&
        path[0] === 'glyphs' &&
        typeof path[1] === 'number' &&
        path[2] === 'name'
    ) {
        if (!isDelete && typeof value === 'string' && value) {
            markGlyphCodepointsDirty(handle, value);
        }
    } else if (
        path.length === 2 &&
        path[0] === 'glyphs' &&
        typeof path[1] === 'number'
    ) {
        if (oldGlyphName) {
            markGlyphCodepointsDirty(handle, oldGlyphName);
        }
        if (
            !isDelete &&
            value &&
            typeof value === 'object' &&
            typeof (value as Record<string, unknown>).name === 'string'
        ) {
            markGlyphCodepointsDirty(
                handle,
                (value as Record<string, unknown>).name as string
            );
        }
    }
}

function patchReadWindowAfterSubArrayMutation(
    backend: RustDocBackend,
    handle: number,
    prevRev: number,
    basePath: (string | number)[]
): void {
    const win = glyphReadWindows.get(handle);
    if (win && win.rev === prevRev) {
        const nextRev = backend.doc_revision(handle);
        if (
            basePath.length >= 2 &&
            basePath[0] === 'glyphs' &&
            typeof basePath[1] === 'number'
        ) {
            const gIdx = basePath[1];
            win.glyphs.delete(gIdx);
            if (basePath.length >= 3 && basePath[2] === 'codepoints') {
                win.glyphCodepoints.delete(gIdx);
                if (win.catalogCodepointsByName) {
                    const gName = win.glyphNames?.[gIdx];
                    if (gName) {
                        win.catalogCodepointsByName.delete(gName);
                    } else {
                        win.catalogCodepointsByName = undefined;
                    }
                }
            }
            win.rev = nextRev;
        } else if (basePath.length === 1 && basePath[0] === 'glyphs') {
            win.glyphs.clear();
            win.glyphCodepoints.clear();
            win.glyphNames = null;
            win.rev = nextRev;
        } else if (
            basePath.length >= 1 &&
            typeof basePath[0] === 'string' &&
            CACHED_SMALL_META_KEYS.has(basePath[0])
        ) {
            win.metaFields.delete(basePath[0]);
            if (basePath[0] === 'glyphCatalog') {
                win.catalogCodepointsByName = undefined;
                win.glyphCodepoints.clear();
            }
            win.rev = nextRev;
        }
    }

    if (basePath.length >= 1 && basePath[0] === 'glyphCatalog') {
        dirtyCodepointGlyphs.delete(handle);
    } else if (
        basePath.length >= 3 &&
        basePath[0] === 'glyphs' &&
        typeof basePath[1] === 'number' &&
        basePath[2] === 'codepoints'
    ) {
        markGlyphCodepointsDirty(
            handle,
            readCachedGlyphName(backend, handle, basePath[1])
        );
    }
}

function writeValueAtPath(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[],
    value: unknown
): boolean {
    const prevRev = backend.doc_revision(handle);
    if (value === undefined) {
        invalidateProxySubtree(handle, path, true);
        const ok = backend.doc_delete_path(handle, encodePath(path));
        if (ok) {
            patchReadWindowAfterGlyphWrite(
                backend,
                handle,
                prevRev,
                path,
                undefined,
                true
            );
        }
        return ok;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        // Hot numeric fast-paths
        let ok: boolean;
        if (
            path.length === 5 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            path[4] === 'width' &&
            typeof path[1] === 'number' &&
            typeof path[3] === 'number'
        ) {
            ok = backend.doc_drawing_set_width(handle, path[1], path[3], value);
        } else if (
            path.length === 9 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            path[4] === 'shapes' &&
            path[6] === 'nodes' &&
            (path[8] === 'x' || path[8] === 'y') &&
            typeof path[1] === 'number' &&
            typeof path[3] === 'number' &&
            typeof path[5] === 'number' &&
            typeof path[7] === 'number'
        ) {
            const curX =
                path[8] === 'x'
                    ? value
                    : backend.doc_node_get_x(
                          handle,
                          path[1],
                          path[3],
                          path[5],
                          path[7]
                      );
            const curY =
                path[8] === 'y'
                    ? value
                    : backend.doc_node_get_y(
                          handle,
                          path[1],
                          path[3],
                          path[5],
                          path[7]
                      );
            ok = backend.doc_node_set_xy(
                handle,
                path[1],
                path[3],
                path[5],
                path[7],
                Number.isNaN(curX) ? 0 : curX,
                Number.isNaN(curY) ? 0 : curY
            );
        } else if (
            path.length === 7 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            path[4] === 'anchors' &&
            (path[6] === 'x' || path[6] === 'y') &&
            typeof path[1] === 'number' &&
            typeof path[3] === 'number' &&
            typeof path[5] === 'number' &&
            typeof backend.doc_anchor_set_xy === 'function' &&
            typeof backend.doc_anchor_get_x === 'function' &&
            typeof backend.doc_anchor_get_y === 'function'
        ) {
            const curX =
                path[6] === 'x'
                    ? value
                    : backend.doc_anchor_get_x(
                          handle,
                          path[1],
                          path[3],
                          path[5]
                      );
            const curY =
                path[6] === 'y'
                    ? value
                    : backend.doc_anchor_get_y(
                          handle,
                          path[1],
                          path[3],
                          path[5]
                      );
            ok = backend.doc_anchor_set_xy(
                handle,
                path[1],
                path[3],
                path[5],
                Number.isNaN(curX) ? 0 : curX,
                Number.isNaN(curY) ? 0 : curY
            );
        } else {
            ok = backend.doc_set_f64(handle, encodePath(path), value);
        }
        if (ok) {
            patchReadWindowAfterGlyphWrite(
                backend,
                handle,
                prevRev,
                path,
                value,
                false
            );
        }
        return ok;
    }
    if (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === 'number' &&
        typeof value[1] === 'number' &&
        Number.isFinite(value[0]) &&
        Number.isFinite(value[1]) &&
        path.length === 8 &&
        path[0] === 'glyphs' &&
        path[2] === 'layers' &&
        path[4] === 'shapes' &&
        path[6] === 'transform' &&
        path[7] === 'translation' &&
        typeof path[1] === 'number' &&
        typeof path[3] === 'number' &&
        typeof path[5] === 'number' &&
        typeof backend.doc_component_set_translation === 'function'
    ) {
        const ok = backend.doc_component_set_translation(
            handle,
            path[1],
            path[3],
            path[5],
            value[0],
            value[1]
        );
        if (ok) {
            patchReadWindowAfterGlyphWrite(
                backend,
                handle,
                prevRev,
                path,
                [value[0], value[1]],
                false
            );
        }
        return ok;
    }
    const jsonVal = safeJsonStringify(value);
    if (jsonVal === undefined) {
        invalidateProxySubtree(handle, path, true);
        const ok = backend.doc_delete_path(handle, encodePath(path));
        if (ok) {
            patchReadWindowAfterGlyphWrite(
                backend,
                handle,
                prevRev,
                path,
                undefined,
                true
            );
        }
        return ok;
    }
    if (value !== null && typeof value === 'object') {
        invalidateProxySubtree(handle, path, true);
    }
    const ok = backend.doc_set_path_json(handle, encodePath(path), jsonVal);
    if (ok) {
        patchReadWindowAfterGlyphWrite(
            backend,
            handle,
            prevRev,
            path,
            value,
            false,
            jsonVal
        );
    }
    return ok;
}

function getArrayLengthFast(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[]
): number {
    if (path.length === 1 && path[0] === 'glyphs') {
        return backend.doc_glyph_count(handle);
    }
    const cached = readCachedPlainAtPath(backend, handle, path);
    if (cached.hit) {
        return Array.isArray(cached.value) ? cached.value.length : 0;
    }
    return Math.max(0, backend.doc_array_len(handle, encodePath(path)));
}

function createRustDocArrayProxy(
    backend: RustDocBackend,
    handle: number,
    basePath: (string | number)[]
): unknown[] {
    const cacheKey = proxyCacheKey(basePath);
    const cached = getInternedProxy(handle, cacheKey, true);
    if (cached) {
        return cached as unknown[];
    }
    let pJsonCache: string | null = null;
    const getPJson = (): string => (pJsonCache ??= encodePath(basePath));
    const lifetimeToken = getOrCreateLifetimeToken(handle);
    const target: unknown[] = [];

    const proxy: unknown[] = new Proxy(target, {
        get(_t, prop, receiver) {
            if (prop === RUST_DOC_HANDLE) return handle;
            if (prop === RUST_DOC_PATH) return basePath;
            if (prop === 'length') {
                return getArrayLengthFast(backend, handle, basePath);
            }
            if (prop === 'toJSON') {
                return () => {
                    const cached = readCachedPlainAtPath(
                        backend,
                        handle,
                        basePath
                    );
                    if (cached.hit) {
                        return cached.value ?? [];
                    }
                    return (
                        parseJsonOrUndefined(
                            backend.doc_get_path_json(handle, getPJson())
                        ) ?? []
                    );
                };
            }
            if (prop === Symbol.iterator) {
                return function* () {
                    const len = getArrayLengthFast(backend, handle, basePath);
                    for (let i = 0; i < len; i++) {
                        yield readValueOrProxy(backend, handle, [
                            ...basePath,
                            i
                        ]);
                    }
                };
            }
            if (prop === 'push') {
                return (...items: unknown[]) => {
                    const prevRev = backend.doc_revision(handle);
                    let newLen = getArrayLengthFast(backend, handle, basePath);
                    for (const item of items) {
                        newLen = backend.doc_array_push_json(
                            handle,
                            getPJson(),
                            safeJsonStringify(item) ?? 'null'
                        );
                    }
                    if (basePath.length === 1 && basePath[0] === 'glyphs') {
                        markInsertedGlyphItemsDirty(handle, items);
                    }
                    const win = glyphReadWindows.get(handle);
                    if (
                        win &&
                        win.rev === prevRev &&
                        basePath.length === 1 &&
                        basePath[0] === 'glyphs'
                    ) {
                        if (win.glyphNames) {
                            for (const item of items) {
                                const name =
                                    item &&
                                    typeof item === 'object' &&
                                    typeof (item as Record<string, unknown>)
                                        .name === 'string'
                                        ? ((item as Record<string, unknown>)
                                              .name as string)
                                        : '';
                                win.glyphNames.push(name);
                            }
                        }
                        win.rev = backend.doc_revision(handle);
                    } else {
                        patchReadWindowAfterSubArrayMutation(
                            backend,
                            handle,
                            prevRev,
                            basePath
                        );
                    }
                    return newLen;
                };
            }
            if (prop === 'pop') {
                return () => {
                    const len = getArrayLengthFast(backend, handle, basePath);
                    if (len === 0) return undefined;
                    const prevRev = backend.doc_revision(handle);
                    invalidateProxySubtree(
                        handle,
                        [...basePath, len - 1],
                        true
                    );
                    const removed = JSON.parse(
                        backend.doc_array_splice_json(
                            handle,
                            getPJson(),
                            len - 1,
                            1,
                            '[]'
                        )
                    ) as unknown[];
                    patchReadWindowAfterSubArrayMutation(
                        backend,
                        handle,
                        prevRev,
                        basePath
                    );
                    return removed[0];
                };
            }
            if (prop === 'shift') {
                return () => {
                    const len = getArrayLengthFast(backend, handle, basePath);
                    if (len === 0) return undefined;
                    const prevRev = backend.doc_revision(handle);
                    invalidateProxySubtree(handle, basePath, false);
                    const removed = JSON.parse(
                        backend.doc_array_splice_json(
                            handle,
                            getPJson(),
                            0,
                            1,
                            '[]'
                        )
                    ) as unknown[];
                    patchReadWindowAfterSubArrayMutation(
                        backend,
                        handle,
                        prevRev,
                        basePath
                    );
                    return removed[0];
                };
            }
            if (prop === 'unshift') {
                return (...items: unknown[]) => {
                    const prevRev = backend.doc_revision(handle);
                    invalidateProxySubtree(handle, basePath, false);
                    backend.doc_array_splice_json(
                        handle,
                        getPJson(),
                        0,
                        0,
                        JSON.stringify(items)
                    );
                    if (basePath.length === 1 && basePath[0] === 'glyphs') {
                        markInsertedGlyphItemsDirty(handle, items);
                    }
                    patchReadWindowAfterSubArrayMutation(
                        backend,
                        handle,
                        prevRev,
                        basePath
                    );
                    return getArrayLengthFast(backend, handle, basePath);
                };
            }
            if (prop === 'splice') {
                return (
                    start: number,
                    deleteCount?: number,
                    ...items: unknown[]
                ) => {
                    const len = getArrayLengthFast(backend, handle, basePath);
                    const s =
                        start < 0
                            ? Math.max(len + start, 0)
                            : Math.min(start, len);
                    const dc =
                        deleteCount === undefined
                            ? len - s
                            : Math.max(0, Math.min(deleteCount, len - s));
                    const prevRev = backend.doc_revision(handle);
                    invalidateProxySubtree(handle, basePath, false);
                    const rawRemoved = backend.doc_array_splice_json(
                        handle,
                        getPJson(),
                        s,
                        dc,
                        JSON.stringify(items)
                    );
                    if (basePath.length === 1 && basePath[0] === 'glyphs') {
                        markInsertedGlyphItemsDirty(handle, items);
                    }
                    const win = glyphReadWindows.get(handle);
                    if (
                        win &&
                        win.rev === prevRev &&
                        basePath.length === 1 &&
                        basePath[0] === 'glyphs'
                    ) {
                        win.glyphs.clear();
                        win.glyphCodepoints.clear();
                        if (win.glyphNames) {
                            const insertedNames = items.map((item) =>
                                item &&
                                typeof item === 'object' &&
                                typeof (item as Record<string, unknown>)
                                    .name === 'string'
                                    ? ((item as Record<string, unknown>)
                                          .name as string)
                                    : ''
                            );
                            win.glyphNames.splice(s, dc, ...insertedNames);
                        }
                        win.rev = backend.doc_revision(handle);
                    } else {
                        patchReadWindowAfterSubArrayMutation(
                            backend,
                            handle,
                            prevRev,
                            basePath
                        );
                    }
                    return JSON.parse(rawRemoved) as unknown[];
                };
            }
            if (prop === 'reverse' || prop === 'sort') {
                return (compareFn?: (a: unknown, b: unknown) => number) => {
                    const prevRev = backend.doc_revision(handle);
                    const materialized = (parseJsonOrUndefined(
                        backend.doc_get_path_json(handle, getPJson())
                    ) ?? []) as unknown[];
                    if (prop === 'reverse') {
                        materialized.reverse();
                    } else {
                        materialized.sort(compareFn);
                    }
                    invalidateProxySubtree(handle, basePath, false);
                    backend.doc_set_path_json(
                        handle,
                        getPJson(),
                        JSON.stringify(materialized)
                    );
                    patchReadWindowAfterSubArrayMutation(
                        backend,
                        handle,
                        prevRev,
                        basePath
                    );
                    return receiver;
                };
            }

            const idx = isArrayIndexKey(prop);
            if (idx !== null) {
                const len = getArrayLengthFast(backend, handle, basePath);
                if (idx >= len) return undefined;
                return readValueOrProxy(backend, handle, [...basePath, idx]);
            }

            const protoVal = Reflect.get(Array.prototype, prop, receiver);
            if (typeof protoVal === 'function') {
                return protoVal.bind(receiver);
            }
            return protoVal;
        },
        set(_t, prop, value) {
            if (prop === 'length') {
                const targetLen = Math.max(0, Number(value) | 0);
                const curLen = getArrayLengthFast(backend, handle, basePath);
                if (targetLen < curLen) {
                    const prevRev = backend.doc_revision(handle);
                    invalidateProxySubtree(handle, basePath, false);
                    backend.doc_array_splice_json(
                        handle,
                        getPJson(),
                        targetLen,
                        curLen - targetLen,
                        '[]'
                    );
                    patchReadWindowAfterSubArrayMutation(
                        backend,
                        handle,
                        prevRev,
                        basePath
                    );
                }
                return true;
            }
            const idx = isArrayIndexKey(prop);
            if (idx !== null) {
                writeValueAtPath(backend, handle, [...basePath, idx], value);
                return true;
            }
            return true;
        },
        has(_t, prop) {
            if (
                prop === 'length' ||
                prop === RUST_DOC_HANDLE ||
                prop === RUST_DOC_PATH
            ) {
                return true;
            }
            const idx = isArrayIndexKey(prop);
            if (idx !== null) {
                return idx < getArrayLengthFast(backend, handle, basePath);
            }
            return prop in Array.prototype;
        },
        ownKeys() {
            const len = getArrayLengthFast(backend, handle, basePath);
            const keys: string[] = new Array(len + 1);
            for (let i = 0; i < len; i++) {
                keys[i] = String(i);
            }
            keys[len] = 'length';
            return keys;
        },
        getOwnPropertyDescriptor(_t, prop) {
            if (prop === 'length') {
                return {
                    value: getArrayLengthFast(backend, handle, basePath),
                    writable: true,
                    enumerable: false,
                    configurable: false
                };
            }
            const idx = isArrayIndexKey(prop);
            if (
                idx !== null &&
                idx < getArrayLengthFast(backend, handle, basePath)
            ) {
                return {
                    value: readValueOrProxy(backend, handle, [
                        ...basePath,
                        idx
                    ]),
                    writable: true,
                    enumerable: true,
                    configurable: true
                };
            }
            return undefined;
        }
    });

    proxyLifetimeRetainer.set(proxy, lifetimeToken);
    internProxy(handle, cacheKey, true, proxy);
    return proxy;
}

function createRustDocObjectProxy(
    backend: RustDocBackend,
    handle: number,
    basePath: (string | number)[]
): Record<string, unknown> {
    const cacheKey = proxyCacheKey(basePath);
    const cached = getInternedProxy(handle, cacheKey, false);
    if (cached) {
        return cached as Record<string, unknown>;
    }
    let pJsonCache: string | null = null;
    const getPJson = (): string => (pJsonCache ??= encodePath(basePath));
    const lifetimeToken = getOrCreateLifetimeToken(handle);
    const target: Record<string, unknown> = {};

    const proxy = new Proxy(target, {
        get(_t, prop) {
            if (prop === RUST_DOC_HANDLE) return handle;
            if (prop === RUST_DOC_PATH) return basePath;
            if (prop === 'toJSON') {
                return () => {
                    const cached = readCachedPlainAtPath(
                        backend,
                        handle,
                        basePath
                    );
                    if (cached.hit) {
                        return cached.value ?? {};
                    }
                    return (
                        parseJsonOrUndefined(
                            basePath.length === 0
                                ? backend.doc_to_json(handle)
                                : backend.doc_get_path_json(handle, getPJson())
                        ) ?? {}
                    );
                };
            }
            if (typeof prop === 'symbol') {
                return Reflect.get(Object.prototype, prop);
            }
            if (
                prop === 'valueOf' ||
                prop === 'toString' ||
                prop === 'hasOwnProperty' ||
                prop === 'constructor'
            ) {
                return Reflect.get(Object.prototype, prop);
            }
            return readValueOrProxy(backend, handle, [...basePath, prop]);
        },
        set(_t, prop, value) {
            if (typeof prop === 'symbol') return true;
            writeValueAtPath(backend, handle, [...basePath, prop], value);
            return true;
        },
        deleteProperty(_t, prop) {
            if (typeof prop === 'symbol') return true;
            const childPath = [...basePath, prop];
            const prevRev = backend.doc_revision(handle);
            invalidateProxySubtree(handle, childPath, true);
            const ok = backend.doc_delete_path(handle, encodePath(childPath));
            if (ok) {
                patchReadWindowAfterGlyphWrite(
                    backend,
                    handle,
                    prevRev,
                    childPath,
                    undefined,
                    true
                );
            }
            return true;
        },
        has(_t, prop) {
            if (prop === RUST_DOC_HANDLE || prop === RUST_DOC_PATH) return true;
            if (typeof prop === 'symbol') return false;
            const cached = readCachedPlainAtPath(backend, handle, basePath);
            if (cached.hit) {
                return (
                    cached.value !== null &&
                    cached.value !== undefined &&
                    typeof cached.value === 'object' &&
                    Object.prototype.hasOwnProperty.call(cached.value, prop)
                );
            }
            return backend.doc_has_path(
                handle,
                encodePath([...basePath, prop])
            );
        },
        ownKeys() {
            const cached = readCachedPlainAtPath(backend, handle, basePath);
            if (cached.hit) {
                return cached.value && typeof cached.value === 'object'
                    ? Object.keys(cached.value as Record<string, unknown>)
                    : [];
            }
            return JSON.parse(
                backend.doc_object_keys_json(handle, getPJson())
            ) as string[];
        },
        getOwnPropertyDescriptor(_t, prop) {
            if (typeof prop === 'symbol') return undefined;
            const cached = readCachedPlainAtPath(backend, handle, basePath);
            if (cached.hit) {
                if (
                    !cached.value ||
                    typeof cached.value !== 'object' ||
                    !Object.prototype.hasOwnProperty.call(cached.value, prop)
                ) {
                    return undefined;
                }
                return {
                    value: readValueOrProxy(backend, handle, [
                        ...basePath,
                        prop
                    ]),
                    writable: true,
                    enumerable: true,
                    configurable: true
                };
            }
            if (
                !backend.doc_has_path(handle, encodePath([...basePath, prop]))
            ) {
                return undefined;
            }
            return {
                value: readValueOrProxy(backend, handle, [...basePath, prop]),
                writable: true,
                enumerable: true,
                configurable: true
            };
        }
    });

    proxyLifetimeRetainer.set(proxy, lifetimeToken);
    internProxy(handle, cacheKey, false, proxy);
    return proxy;
}

/**
 * Create a root stateless Rust-backed view over `docHandle`.
 * Holds ZERO JS font data in V8 heap.
 */
export function createRustDocRootView<T = Record<string, unknown>>(
    handle: number
): T {
    const backend = getRustDocBackend();
    return createRustDocObjectProxy(backend, handle, []) as unknown as T;
}

/**
 * Create (or retrieve interned) array Proxy at `path` without touching Rust or
 * parsing any glyph JSON. Caller guarantees `path` addresses an array.
 */
export function createRustDocArrayProxyAtPath<T = unknown[]>(
    handle: number,
    path: (string | number)[]
): T {
    const backend = getRustDocBackend();
    return createRustDocArrayProxy(backend, handle, path) as unknown as T;
}

/**
 * Batch-hydrate local sparse glyphs directly in Rust:
 * encodes each glyph into Counterpunch Yjs v1 shard bytes via `yrs`,
 * stamps stable IDs, and upserts directly into `RustDocStore` in O(1) per glyph.
 */
function decodeHydratedGlyphShardBatch(
    handle: number,
    packed: Uint8Array
): Array<{ glyphId: string; bytes: Uint8Array }> {
    // Invalidate read window & proxy caches for updated glyphs
    glyphReadWindows.delete(handle);
    const view = new DataView(
        packed.buffer,
        packed.byteOffset,
        packed.byteLength
    );
    let offset = 0;
    const count = view.getUint32(offset, true);
    offset += 4;
    const decoder = new TextDecoder();
    const out: Array<{ glyphId: string; bytes: Uint8Array }> = new Array(count);
    for (let i = 0; i < count; i++) {
        const idLen = view.getUint32(offset, true);
        offset += 4;
        const glyphId = decoder.decode(packed.subarray(offset, offset + idLen));
        offset += idLen;
        const bytesLen = view.getUint32(offset, true);
        offset += 4;
        const bytes = packed.slice(offset, offset + bytesLen);
        offset += bytesLen;
        out[i] = { glyphId, bytes };
    }
    return out;
}

export function hydrateLocalGlyphsBatchInRust(
    handle: number,
    items: Array<{
        glyphId: string;
        glyphName: string;
        glyphJson: Record<string, unknown>;
    }>,
    clientIdBase: number
): Array<{ glyphId: string; bytes: Uint8Array }> {
    const backend = getRustDocBackend();
    const packed = backend.ydoc_hydrate_local_glyphs_batch(
        handle,
        JSON.stringify(items),
        clientIdBase
    );
    return decodeHydratedGlyphShardBatch(handle, packed);
}

/**
 * Lock-free shared-memory hydration: reads requested glyphs directly from
 * `SHARED_WORKER_FONT` in shared WASM memory with zero `requestGlyphsJsonBatch`
 * or JS JSON round-trips. Returns `null` when `SHARED_WORKER_FONT` is not populated.
 */
export function hydrateLocalGlyphsFromSharedWorkerInRust(
    handle: number,
    pairs: Array<{ glyphId: string; glyphName: string }>,
    clientIdBase: number
): Array<{ glyphId: string; bytes: Uint8Array }> | null {
    const backend = getRustDocBackend();
    if (
        typeof backend.ydoc_hydrate_local_glyphs_from_shared_worker !==
        'function'
    ) {
        return null;
    }
    const packed = backend.ydoc_hydrate_local_glyphs_from_shared_worker(
        handle,
        JSON.stringify(pairs),
        clientIdBase
    );
    if (!packed || packed.byteLength < 4) {
        return null;
    }
    return decodeHydratedGlyphShardBatch(handle, packed);
}

/**
 * Recursively materialize any live `RustDocStore` Proxy inside `value` into a
 * plain structured-cloneable JS value while leaving binary buffers, typed
 * arrays, transferables, and plain objects untouched (zero allocation when no
 * proxies are present).
 */
export function unwrapRustDocProxiesForStructuredClone<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (getRustDocHandle(value) !== null) {
        return JSON.parse(JSON.stringify(value)) as T;
    }
    if (
        ArrayBuffer.isView(value) ||
        value instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer !== 'undefined' &&
            value instanceof SharedArrayBuffer) ||
        (typeof MessagePort !== 'undefined' && value instanceof MessagePort) ||
        (typeof Blob !== 'undefined' && value instanceof Blob) ||
        value instanceof Date ||
        value instanceof RegExp ||
        value instanceof Map ||
        value instanceof Set
    ) {
        return value;
    }
    if (Array.isArray(value)) {
        let changed = false;
        const out = new Array<unknown>(value.length);
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            const next = unwrapRustDocProxiesForStructuredClone(item);
            if (next !== item) changed = true;
            out[i] = next;
        }
        return (changed ? out : value) as T;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
        return value;
    }
    const obj = value as Record<string, unknown>;
    let changed = false;
    const keys = Object.keys(obj);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = obj[k];
        const next = unwrapRustDocProxiesForStructuredClone(v);
        if (next !== v) changed = true;
        out[k] = next;
    }
    return (changed ? out : value) as T;
}
