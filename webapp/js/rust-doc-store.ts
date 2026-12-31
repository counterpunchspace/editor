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
import type { Babelfont } from './babelfont';
import { isCollabTraceOn, recordCollabTrace } from './collab-trace';
import { followPath, forgetItemMoves, itemMoves } from './held-items';
import { isRecord } from './type-guards';

export const RUST_DOC_HANDLE = Symbol.for('counterpunch.rustDocHandle');
export const RUST_DOC_PATH = Symbol.for('counterpunch.rustDocPath');
const RUST_DOC_BIRTH = Symbol.for('counterpunch.rustDocBirth');

export type RustDocBackend = typeof webWasm & {
    doc_batch_outline_compatibility_summary?(handle: number): string;
    doc_wrong_contour_direction_glyph_names?(handle: number): string;
    doc_meta_revision?(handle: number): number;
    doc_glyph_revision?(handle: number, glyphName: string): number;
    doc_array_splice_discard?(
        handle: number,
        pathJson: string,
        start: number,
        deleteCount: number,
        itemsJson: string
    ): boolean;
    yrs_drawing_to_rust_doc?(
        yrsHandle: number,
        docHandle: number,
        glyphIdx: number,
        drawingId: string
    ): boolean;
    yrs_drawing_set_node_positions?(
        yrsHandle: number,
        mapRefId: number,
        drawingId: string,
        entriesJson: string
    ): unknown;
    doc_compute_drawing_fingerprint?(
        handle: number,
        glyphName: string,
        drawingId: string
    ): string | undefined | null;
    rust_doc_drawing_merge_to_yrs?(
        docHandle: number,
        yrsHandle: number,
        mapId: number,
        glyphName: string,
        drawingId: string,
        captureBefore: boolean
    ): string;
    yrs_map_drawing_fingerprint?(
        yrsHandle: number,
        mapId: number
    ): string | undefined;
    doc_reorder_glyphs?(
        handle: number,
        keepIndices: Uint32Array
    ): number | boolean;
    doc_clear_glyph_format_specific?(
        handle: number,
        glyphIndex: number
    ): boolean;
    doc_topology_revision?(handle: number): number;
    doc_referencing_glyph_candidates_json?(
        handle: number,
        targetsJson: string
    ): string;
    doc_scan_component_graph_json?(handle: number): string;
    doc_scan_metrics_keys_json?(handle: number): string;
    doc_meta_delete_glyph_hits?(handle: number, namesJson: string): string;
    doc_enter_sandbox_write_guard?(allowedHandle: number, token: string): void;
    doc_exit_sandbox_write_guard?(token: string): void;
    doc_is_sandbox_write_guard_active?(): boolean;
    doc_drawing_to_compile_bake?(
        handle: number,
        glyphIdx: number,
        layerIdx: number
    ): string;
    doc_drawing_horizontal_slice_bounds?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        y: number
    ): Float64Array;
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
    doc_is_automatic_aligned_drawing?(
        handle: number,
        glyphIdx: number,
        layerIdx: number
    ): number;
    doc_set_lsb_and_cascade_with_diff?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        targetLsb: number,
        publishMode: number
    ): string;
    doc_set_rsb_and_cascade_with_diff?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        targetRsb: number,
        publishMode: number
    ): string;
    doc_set_width_and_cascade_with_diff?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        width: number,
        publishMode: number
    ): string;
    doc_positioning_rules?(handle: number): string;
    doc_feature_classes_with?(handle: number, glyph: string): string;
    doc_match_positioning_rules?(handle: number, runsJson: string): string;
    doc_plan_positioning_edit?(handle: number, editJson: string): string;
    doc_plan_kerning_group_classes?(handle: number): string;
    doc_positioning_example_candidates?(
        handle: number,
        ruleId: string,
        unloaded: string
    ): string;
    doc_positioning_examples?(
        handle: number,
        ruleId: string,
        fontId: number,
        features: string,
        unloaded: string
    ): string;
    core_rewrite_feature_code_for_rename?(
        code: string,
        renamesJson: string
    ): string;
    core_normalize_imported_drawings_json?(fontJson: string): string;
    doc_resolve_kerning_pair?(
        handle: number,
        stationId: string,
        firstGlyph: string,
        secondGlyph: string,
        isRtl: boolean
    ): number;
    core_userspace_to_designspace?(locJson: string, axesJson: string): string;
    core_designspace_to_userspace?(locJson: string, axesJson: string): string;
    core_normalize_location?(locJson: string, axesJson: string): string;
    core_normalize_value?(
        v: number,
        axisJson: string,
        extrapolate: boolean
    ): number;
    doc_move_anchor_and_cascade_with_diff?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        anchorIdx: number,
        x: number,
        y: number,
        publishMode: number
    ): string;
    doc_move_node_and_cascade_with_diff?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        shapeIdx: number,
        nodeIdx: number,
        x: number,
        y: number,
        publishMode: number
    ): string;
    doc_resolve_metrics_key?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        side: string
    ): string;
    doc_decompose_component_shapes?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        compIdx: number
    ): string;
    core_rewrite_metrics_key_for_rename?(
        key: string,
        renamesJson: string
    ): string;
    core_inspect_sfnt_summary?(bytes: Uint8Array): string;
    core_read_stroke_settings?(fsJson: string): string;
    core_read_inktrap_config?(fsJson: string): string;
    core_remap_pen_points_to_skeleton?(
        penPointsJson: string,
        nodesJson: string,
        closed: boolean,
        defaultWidth: number
    ): string;
    doc_build_new_glyph_json?(
        handle: number,
        name: string,
        category: string
    ): string;
    doc_build_duplicated_glyph_json?(
        handle: number,
        sourceName: string,
        newName: string
    ): string;
    yrs_map_fill_glyph_from_doc_store?(
        docHandle: number,
        glyphIndex: number,
        yrsHandle: number,
        mapId: number
    ): string;
    doc_drawing_get_offset?(
        handle: number,
        glyphIdx: number,
        layerIdx: number
    ): number;
    doc_drawing_set_offset?(
        handle: number,
        glyphIdx: number,
        layerIdx: number,
        offset: number
    ): boolean;
    doc_canonicalize_drawings?(docHandle: number): boolean;
    doc_assert_drawing_widths?(handle: number, context: string): void;
    doc_build_cloud_owned_and_deps?(handle: number): string;
    harfrust_set_variations_typed?(
        fontId: number,
        tagsPacked: Uint32Array,
        values: Float32Array
    ): void;
};

const RUST_DOC_BACKEND_GLOBAL = Symbol.for('counterpunch.rustDocBackend');
let cachedBackend: RustDocBackend | null = null;

/**
 * Publish the initialized browser WASM backend on `globalThis` so separate
 * webpack entry bundles (such as `glyph-overview.js` and `find-glyph-dialog.js`)
 * share the single live `RustDocStore` instance initialized by `bootstrap.js`.
 */
export function registerRustDocBackend(backend: RustDocBackend): void {
    if (isNodeRuntime() || typeof backend?.doc_open_json !== 'function') {
        return;
    }
    cachedBackend = backend;
    if (typeof globalThis !== 'undefined') {
        (globalThis as Record<symbol, unknown>)[RUST_DOC_BACKEND_GLOBAL] =
            backend;
    }
}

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
    if (isNodeRuntime()) return true;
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
    if (!isNodeRuntime() && typeof globalThis !== 'undefined') {
        const shared = (globalThis as Record<symbol, unknown>)[
            RUST_DOC_BACKEND_GLOBAL
        ] as RustDocBackend | undefined;
        if (shared && typeof shared.doc_open_json === 'function') {
            cachedBackend = shared;
            return shared;
        }
    }
    if (cachedBackend) return cachedBackend;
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

type GlyphReadWindow = {
    rev: number;
    metaRev: number;
    topoRev: number;
    glyphs: Map<number, Record<string, unknown>>;
    metaFields: Map<string, unknown>;
    glyphNames: string[] | null;
    glyphCodepoints: Map<number, number[] | undefined>;
};

type ProxyCacheEntry = {
    ref: WeakRef<object>;
    isArray: boolean;
    token: object;
};

type SharedRustDocRuntimeState = {
    backend: RustDocBackend | null;
    docLifetimeTokens: Map<number, WeakRef<object>>;
    plainObjectToHandle: WeakMap<object, number>;
    docProxyCaches: Map<number, Map<string, ProxyCacheEntry>>;
    glyphReadWindows: Map<number, GlyphReadWindow>;
    docCleanupRegistry: FinalizationRegistry<{
        handle: number;
        ref: WeakRef<object> | null;
    }> | null;
    proxyCleanupRegistry: FinalizationRegistry<{
        handle: number;
        key: string;
    }> | null;
};

// Share lifetime tokens, proxy caches, read windows, and FinalizationRegistries
// across webpack entry bundles (`bootstrap.js`, `glyph-overview.js`,
// `find-glyph-dialog.js`, `launcher.js`) so a secondary bundle never creates an
// unretained lifetime token whose GC closes a live handle in the shared DOC_STORE.
const RUST_DOC_STATE_GLOBAL = Symbol.for('counterpunch.rustDocRuntimeState');

function getSharedRustDocState(): SharedRustDocRuntimeState {
    // In Node/Jest, `jest.resetModules()` reloads `wasm-dist-node` into a fresh
    // WASM linear memory whose `DOC_STORE` handle IDs restart at 1. Bind the
    // shared runtime state to the active Node backend instance so stale caches
    // and FinalizationRegistry callbacks from an earlier module realm never
    // collide with or close handles in the new WASM store.
    let nodeBackend: RustDocBackend | null = null;
    if (isNodeRuntime()) {
        try {
            nodeBackend = getRustDocBackend();
        } catch {
            nodeBackend = null;
        }
    }
    const g = globalThis as Record<symbol, unknown>;
    const existing = g[RUST_DOC_STATE_GLOBAL] as
        SharedRustDocRuntimeState | undefined;
    if (existing && (!nodeBackend || existing.backend === nodeBackend)) {
        return existing;
    }

    const docLifetimeTokens = new Map<number, WeakRef<object>>();
    const plainObjectToHandle = new WeakMap<object, number>();
    const docProxyCaches = new Map<number, Map<string, ProxyCacheEntry>>();
    const glyphReadWindows = new Map<number, GlyphReadWindow>();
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
                      if (entry && entry.ref.deref() === undefined)
                          cache.delete(key);
                  }
              )
            : null;
    const docCleanupRegistry: FinalizationRegistry<{
        handle: number;
        ref: WeakRef<object> | null;
    }> | null =
        typeof FinalizationRegistry !== 'undefined'
            ? new FinalizationRegistry<{
                  handle: number;
                  ref: WeakRef<object> | null;
              }>(({ handle, ref }) => {
                  // Guard against same-origin navigation where a previous
                  // document's FinalizationRegistry fires after `WindowProxy`
                  // (`globalThis`) has switched to the new document's WASM
                  // backend and `DOC_STORE` (which reuses handle IDs from 1).
                  if (
                      (globalThis as Record<symbol, unknown>)[
                          RUST_DOC_STATE_GLOBAL
                      ] !== state
                  ) {
                      return;
                  }
                  const currentRef = docLifetimeTokens.get(handle);
                  if (ref !== null && currentRef !== ref) return;
                  if (currentRef?.deref() !== undefined) return;
                  docLifetimeTokens.delete(handle);
                  const cache = docProxyCaches.get(handle);
                  if (cache) {
                      for (const entry of cache.values())
                          proxyCleanupRegistry?.unregister(entry.token);
                      cache.clear();
                      docProxyCaches.delete(handle);
                  }
                  glyphReadWindows.delete(handle);
                  try {
                      getRustDocBackend().doc_close(handle);
                  } catch {
                      // Best-effort GC cleanup
                  }
              })
            : null;

    const state: SharedRustDocRuntimeState = {
        backend: nodeBackend,
        docLifetimeTokens,
        plainObjectToHandle,
        docProxyCaches,
        glyphReadWindows,
        docCleanupRegistry,
        proxyCleanupRegistry
    };
    g[RUST_DOC_STATE_GLOBAL] = state;
    return state;
}

const sharedRustDocState = getSharedRustDocState();
const {
    docLifetimeTokens,
    plainObjectToHandle,
    docProxyCaches,
    glyphReadWindows,
    docCleanupRegistry,
    proxyCleanupRegistry
} = sharedRustDocState;

/**
 * True while this document/realm still owns the active `RustDoc` runtime state
 * on `globalThis`. Returns `false` if a same-origin navigation replaced the
 * document behind `WindowProxy` so stale `FinalizationRegistry` callbacks from
 * an unloaded page never close handles in the new page’s WASM store.
 */
export function isCurrentRustDocRuntimeRealm(): boolean {
    if (typeof globalThis === 'undefined') return true;
    return (
        (globalThis as Record<symbol, unknown>)[RUST_DOC_STATE_GLOBAL] ===
        sharedRustDocState
    );
}

function deleteProxyCacheEntry(
    cache: Map<string, ProxyCacheEntry>,
    key: string
): void {
    const entry = cache.get(key);
    if (!entry) return;
    proxyCleanupRegistry?.unregister(entry.token);
    cache.delete(key);
}

function getOrCreateLifetimeToken(handle: number): object {
    let token = docLifetimeTokens.get(handle)?.deref();
    if (!token) {
        token = {};
        const ref = typeof WeakRef !== 'undefined' ? new WeakRef(token) : null;
        if (ref) docLifetimeTokens.set(handle, ref);
        docCleanupRegistry?.register(token, { handle, ref }, token);
    }
    return token;
}

/**
 * Return the strong lifetime token for `handle` so callers holding a raw
 * numeric `RustDoc` handle (without a `Font` or Proxy view) prevent
 * `FinalizationRegistry` from closing the handle prematurely during GC.
 */
export function retainRustDocHandle(handle: number): object {
    return getOrCreateLifetimeToken(handle);
}

function isDeepProxyCacheKey(key: string): boolean {
    const first = key.indexOf('\0');
    return first >= 0 && key.indexOf('\0', first + 1) >= 0;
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
        if (cache) deleteProxyCacheEntry(cache, key);
        return undefined;
    }
    // PM-265: promote live hits to MRU so hot root/glyph proxies don't thrash.
    if (cache) {
        cache.delete(key);
        cache.set(key, entry);
    }
    return obj;
}

const MAX_DOC_PROXY_CACHE_ENTRIES = 4096;
const DOC_PROXY_CACHE_EVICT_TARGET = 3072;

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
    if (cache.has(key)) deleteProxyCacheEntry(cache, key);
    else if (cache.size >= MAX_DOC_PROXY_CACHE_ENTRIES) {
        // PM-265: sweep dead WeakRefs first before evicting any live proxy.
        for (const [candidateKey, candidateEntry] of cache) {
            if (candidateEntry.ref.deref() === undefined) {
                proxyCleanupRegistry?.unregister(candidateEntry.token);
                cache.delete(candidateKey);
            }
        }
        // Amortized O(1) eviction: when still above the low-water mark, batch-
        // evict the oldest deep entries (path depth > 2) down to
        // DOC_PROXY_CACHE_EVICT_TARGET so subsequent internProxy calls do not
        // re-scan the entire cache on every single proxy creation. Fall back to
        // oldest entries if shallow entries alone exceed the target.
        if (cache.size > DOC_PROXY_CACHE_EVICT_TARGET) {
            for (const candidateKey of cache.keys()) {
                if (cache.size <= DOC_PROXY_CACHE_EVICT_TARGET) break;
                if (isDeepProxyCacheKey(candidateKey)) {
                    deleteProxyCacheEntry(cache, candidateKey);
                }
            }
            if (cache.size > DOC_PROXY_CACHE_EVICT_TARGET) {
                for (const candidateKey of cache.keys()) {
                    if (cache.size <= DOC_PROXY_CACHE_EVICT_TARGET) break;
                    deleteProxyCacheEntry(cache, candidateKey);
                }
            }
        }
    }
    const token = {};
    cache.set(key, { ref: new WeakRef(proxy), isArray, token });
    proxyCleanupRegistry?.register(proxy, { handle, key }, token);
}

function invalidateProxySubtree(
    handle: number,
    basePath: (string | number)[],
    includeSelf: boolean
): void {
    const cache = docProxyCaches.get(handle);
    if (!cache || cache.size === 0) return;
    const exact = proxyCacheKey(basePath);
    if (includeSelf) deleteProxyCacheEntry(cache, exact);
    const prefix = basePath.length === 0 ? '' : exact + '\0';
    for (const [key, entry] of cache) {
        if (
            entry.ref.deref() === undefined ||
            ((prefix === '' || key.startsWith(prefix)) && key !== exact)
        ) {
            proxyCleanupRegistry?.unregister(entry.token);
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
        if (!existingPath || existingPath.length === 0) return existingHandle;
    }
    if (input && typeof input === 'object') {
        const mapped = plainObjectToHandle.get(input);
        if (mapped !== undefined && backend.doc_revision(mapped) > 0)
            return mapped;
    }
    const json =
        typeof input === 'string' ? input : JSON.stringify(input ?? {});
    const handle = backend.doc_open_json(json);
    if (isCollabTraceOn()) {
        const hasFeatures =
            typeof input === 'string'
                ? input.includes('"features"')
                : Boolean(
                      input &&
                      typeof input === 'object' &&
                      'features' in input &&
                      (input as Record<string, unknown>).features != null
                  );
        recordCollabTrace('features-rustdoc-op', [], {
            op: 'openRustDoc',
            handle,
            hasFeatures
        });
    }
    if (input && typeof input === 'object')
        plainObjectToHandle.set(input, handle);
    return handle;
}

export function copyRustDoc(handle: number): number {
    return getRustDocBackend().doc_copy(handle);
}

export function restoreRustDocFromHandle(
    targetHandle: number,
    sourceHandle: number
): boolean {
    if (targetHandle <= 0 || sourceHandle <= 0) return false;
    const backend = getRustDocBackend();
    const snapshotJson = backend.doc_to_json(sourceHandle);
    if (!snapshotJson) return false;
    glyphReadWindows.delete(targetHandle);
    clearDocProxyCache(targetHandle);
    return backend.doc_set_path_json(targetHandle, '[]', snapshotJson);
}

/** Views asked for from now on are made anew; those in use stay valid. */
export function clearRustDocProxies(handle: number): void {
    clearDocProxyCache(handle);
}

function clearDocProxyCache(handle: number): void {
    const cache = docProxyCaches.get(handle);
    if (!cache) return;
    for (const entry of cache.values())
        proxyCleanupRegistry?.unregister(entry.token);
    docProxyCaches.delete(handle);
}

export function closeRustDoc(handle: number): boolean {
    forgetItemMoves(handle);
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_is_sandbox_write_guard_active === 'function' &&
        backend.doc_is_sandbox_write_guard_active()
    ) {
        const closed = backend.doc_close(handle);
        if (!closed) return false;
        glyphReadWindows.delete(handle);
        clearDocProxyCache(handle);
        const token = docLifetimeTokens.get(handle)?.deref();
        if (token) docCleanupRegistry?.unregister(token);
        docLifetimeTokens.delete(handle);
        return true;
    }
    glyphReadWindows.delete(handle);
    clearDocProxyCache(handle);
    const token = docLifetimeTokens.get(handle)?.deref();
    if (token) docCleanupRegistry?.unregister(token);
    docLifetimeTokens.delete(handle);
    return backend.doc_close(handle);
}

function generateSandboxGuardToken(): string {
    if (
        typeof crypto !== 'undefined' &&
        typeof crypto.getRandomValues === 'function'
    ) {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
            ''
        );
    }
    return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Enter Rust-enforced sandbox write-guard mode for `allowedHandle`.
 * While active, only `allowedHandle` (and child copies created during the guard)
 * can be mutated or closed in Rust `DOC_STORE`; all live font handles,
 * `SHARED_ACTIVE_FONT`, and `YRS_DOC_ARENA` mutations are rejected in Rust.
 *
 * The capability token is held strictly inside the returned release closure
 * (never exposed on `window` or to Python).
 */
export function enterSandboxWriteGuard(allowedHandle: number): () => void {
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_enter_sandbox_write_guard !== 'function' ||
        typeof backend.doc_exit_sandbox_write_guard !== 'function'
    ) {
        throw new Error(
            'Rust sandbox write guard is unavailable in the loaded WASM backend.'
        );
    }
    const token = generateSandboxGuardToken();
    backend.doc_enter_sandbox_write_guard(allowedHandle, token);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        backend.doc_exit_sandbox_write_guard!(token);
    };
}

export function isSandboxWriteGuardActive(): boolean {
    try {
        const backend = getRustDocBackend();
        return (
            typeof backend.doc_is_sandbox_write_guard_active === 'function' &&
            backend.doc_is_sandbox_write_guard_active()
        );
    } catch {
        return false;
    }
}

export function withSandboxWriteGuardSync<T>(
    allowedHandle: number,
    fn: () => T
): T {
    const release = enterSandboxWriteGuard(allowedHandle);
    try {
        return fn();
    } finally {
        release();
    }
}

export async function withSandboxWriteGuard<T>(
    allowedHandle: number,
    fn: () => Promise<T> | T
): Promise<T> {
    const release = enterSandboxWriteGuard(allowedHandle);
    try {
        return await fn();
    } finally {
        release();
    }
}

export function getRustDocHandle(value: unknown): number | null {
    if (value && typeof value === 'object') {
        const h = (value as Record<symbol, unknown>)[RUST_DOC_HANDLE];
        if (typeof h === 'number') return h;
    }
    return null;
}

/**
 * Validate all drawing widths for `handle` inside Rust without traversing
 * JS↔WASM Proxy traps. Returns `true` when checked in Rust, or `false` when
 * the loaded WASM backend does not expose `doc_assert_drawing_widths` (e.g. a
 * Jest mock). Throws if Rust detects a non-finite drawing width.
 */
export function assertRustDocDrawingWidths(
    handle: number,
    context: string
): boolean {
    const backend = getRustDocBackend();
    if (typeof backend.doc_assert_drawing_widths !== 'function') {
        return false;
    }
    backend.doc_assert_drawing_widths(handle, context);
    return true;
}

/** The path a view was made for, and when (see held-items.ts). */
export function getRustDocBirth(
    value: unknown
): { path: (string | number)[]; epoch: number } | null {
    if (getRustDocHandle(value) === null) return null;
    return (
        value as Record<symbol, { path: (string | number)[]; epoch: number }>
    )[RUST_DOC_BIRTH];
}

export type ChangedGlyph = {
    name: string;
    beforeIndex: number | null;
    afterIndex: number | null;
};

/** The glyphs that differ between two copies of a font; null if unknown. */
export function readChangedGlyphs(
    beforeHandle: number,
    afterHandle: number
): ChangedGlyph[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_diff_changed_glyph_names !== 'function') return null;
    try {
        const raw = backend.doc_diff_changed_glyph_names(
            beforeHandle,
            afterHandle
        );
        const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(parsed)) return null;
        const placeOf = (value: unknown): number | null =>
            typeof value === 'number' && Number.isInteger(value) && value >= 0
                ? value
                : null;
        return parsed.flatMap((entry): ChangedGlyph[] =>
            isRecord(entry) && typeof entry.name === 'string' && entry.name
                ? [
                      {
                          name: entry.name,
                          beforeIndex: placeOf(
                              entry.beforeIndex ?? entry.before_index
                          ),
                          afterIndex: placeOf(
                              entry.afterIndex ?? entry.after_index
                          )
                      }
                  ]
                : []
        );
    } catch {
        return null;
    }
}

export function getRustDocPath(value: unknown): (string | number)[] | null {
    if (value && typeof value === 'object') {
        const p = (value as Record<symbol, unknown>)[RUST_DOC_PATH];
        if (Array.isArray(p)) return p as (string | number)[];
    }
    return null;
}

export function getRustReferencingGlyphCandidates(
    docRoot: unknown,
    targets: Iterable<string>
): Set<string> | null {
    const handle = getRustDocHandle(docRoot);
    if (handle === null) return null;
    try {
        const backend = getRustDocBackend();
        if (
            typeof backend.doc_referencing_glyph_candidates_json !== 'function'
        ) {
            return null;
        }
        const targetList = Array.from(targets);
        if (targetList.length === 0) return new Set();
        const raw = backend.doc_referencing_glyph_candidates_json(
            handle,
            JSON.stringify(targetList)
        );
        if (typeof raw !== 'string') return null;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return null;
        return new Set(
            parsed.filter((name): name is string => typeof name === 'string')
        );
    } catch {
        return null;
    }
}

export type RustComponentGraphEntry = [
    glyphName: string,
    refs: string[],
    hasAutoAlignedDrawing: boolean
];

export function scanRustComponentGraph(
    handle: number
): RustComponentGraphEntry[] | null {
    if (handle <= 0) return null;
    try {
        const backend = getRustDocBackend();
        if (typeof backend.doc_scan_component_graph_json !== 'function') {
            return null;
        }
        const raw = backend.doc_scan_component_graph_json(handle);
        if (typeof raw !== 'string') return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
            ? (parsed as RustComponentGraphEntry[])
            : null;
    } catch {
        return null;
    }
}

export type RustMetricsKeyScanEntry = [
    glyphName: string,
    drawingId: string,
    side: 'left' | 'right',
    parsed: ParsedMetricsKey
];

export function scanRustMetricsKeyEntries(
    handle: number
): RustMetricsKeyScanEntry[] | null {
    if (handle <= 0) return null;
    try {
        const backend = getRustDocBackend();
        if (typeof backend.doc_scan_metrics_keys_json !== 'function') {
            return null;
        }
        const raw = backend.doc_scan_metrics_keys_json(handle);
        if (typeof raw !== 'string') return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
            ? (parsed as RustMetricsKeyScanEntry[])
            : null;
    } catch {
        return null;
    }
}

export interface RustMetaDeleteGlyphHits {
    kerningStations: Array<number | string>;
    rtlKerningStations: Array<number | string>;
    firstKernGroupsHit: boolean;
    secondKernGroupsHit: boolean;
    featuresHit: boolean;
}

export function getRustMetaDeleteGlyphHits(
    handle: number,
    names: Iterable<string>
): RustMetaDeleteGlyphHits | null {
    if (!Number.isInteger(handle) || handle <= 0) return null;
    try {
        const backend = getRustDocBackend();
        if (typeof backend.doc_meta_delete_glyph_hits !== 'function') {
            return null;
        }
        const nameList = Array.from(names);
        const raw = backend.doc_meta_delete_glyph_hits(
            handle,
            JSON.stringify(nameList)
        );
        if (typeof raw !== 'string') return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        return {
            kerningStations: Array.isArray(parsed.kerningStations)
                ? parsed.kerningStations
                : Array.isArray(parsed.kerning_stations)
                  ? parsed.kerning_stations
                  : [],
            rtlKerningStations: Array.isArray(parsed.rtlKerningStations)
                ? parsed.rtlKerningStations
                : Array.isArray(parsed.rtl_kerning_stations)
                  ? parsed.rtl_kerning_stations
                  : [],
            firstKernGroupsHit: Boolean(
                parsed.firstKernGroupsHit ?? parsed.first_kern_groups_hit
            ),
            secondKernGroupsHit: Boolean(
                parsed.secondKernGroupsHit ?? parsed.second_kern_groups_hit
            ),
            featuresHit: Boolean(parsed.featuresHit ?? parsed.features_hit)
        };
    } catch {
        return null;
    }
}

export function getRustGlyphLayerCount(
    glyphsProxy: unknown,
    glyphIndex: number
): number | null {
    const handle = getRustDocHandle(glyphsProxy);
    if (handle === null) return null;
    if (!Number.isInteger(glyphIndex) || glyphIndex < 0) return null;
    try {
        const backend = getRustDocBackend();
        if (typeof backend.doc_array_len !== 'function') return null;
        const len = backend.doc_array_len(
            handle,
            encodePath(['glyphs', glyphIndex, 'layers'])
        );
        return typeof len === 'number' && len >= 0 ? len : null;
    } catch {
        return null;
    }
}

export function getRustDocRevision(handle: number): number {
    try {
        return getRustDocBackend().doc_revision(handle);
    } catch {
        return 0;
    }
}

/**
 * A number that changes with every write to the glyph, whoever makes it, and
 * never comes back; 0 when the document has no such glyph.
 */
export function getRustDocGlyphRevision(
    handle: number,
    glyphName: string
): number {
    try {
        const backend = getRustDocBackend();
        return typeof backend.doc_glyph_revision === 'function'
            ? backend.doc_glyph_revision(handle, glyphName)
            : backend.doc_revision(handle);
    } catch {
        return 0;
    }
}

export function getRustDocMetaRevision(handle: number): number {
    try {
        const backend = getRustDocBackend();
        return typeof backend.doc_meta_revision === 'function'
            ? backend.doc_meta_revision(handle)
            : backend.doc_revision(handle);
    } catch {
        return 0;
    }
}

export function getRustDocTopologyRevision(handle: number): number {
    try {
        const backend = getRustDocBackend();
        return typeof backend.doc_topology_revision === 'function'
            ? backend.doc_topology_revision(handle)
            : backend.doc_revision(handle);
    } catch {
        return 0;
    }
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
    if (typeof backend.doc_publish_shared_active_font !== 'function') return 0;
    return backend.doc_publish_shared_active_font(handle, mergeIntoExisting);
}

export function publishSharedPreviewGlyphs(
    handle: number,
    glyphNames: string[]
): number {
    const backend = getRustDocBackend();
    if (typeof backend.doc_publish_shared_preview_glyphs !== 'function')
        return 0;
    return backend.doc_publish_shared_preview_glyphs(
        handle,
        JSON.stringify(glyphNames)
    );
}

function syncReadWindowAfterRustMutation(
    handle: number,
    mutatedGlyphNames: readonly string[],
    prevRev: number
): void {
    const win = glyphReadWindows.get(handle);
    if (!win || win.rev !== prevRev) return;
    const backend = getRustDocBackend();
    for (const name of mutatedGlyphNames) {
        const idx = backend.doc_glyph_index_by_name(handle, name);
        if (idx >= 0) {
            win.glyphs.delete(idx);
            win.glyphCodepoints.delete(idx);
        }
    }
    win.rev = backend.doc_revision(handle);
}

/**
 * Single-glyph read-window invalidation for drawing-only Rust-direct writes
 * (PM-254): drops only `glyphIdx`'s cached glyph object and advances `win.rev`
 * without discarding `glyphNames`, `glyphCodepoints`, or sibling glyphs.
 */
export function invalidateGlyphReadWindowEntry(
    handle: number,
    glyphIdx: number,
    prevRev?: number
): void {
    invalidateProxySubtree(handle, ['glyphs', glyphIdx], false);
    const win = glyphReadWindows.get(handle);
    if (!win) return;
    win.glyphs.delete(glyphIdx);
    if (prevRev !== undefined && win.rev === prevRev) {
        win.rev = getRustDocBackend().doc_revision(handle);
    }
}

export function syncReadWindowAfterDirectGlyphWrite(
    handle: number,
    glyphIdx: number,
    prevRev: number
): void {
    invalidateProxySubtree(handle, ['glyphs', glyphIdx], false);
    const win = glyphReadWindows.get(handle);
    if (!win || win.rev !== prevRev) return;
    win.glyphs.delete(glyphIdx);
    win.glyphCodepoints.delete(glyphIdx);
    win.glyphNames = null;
    win.rev = getRustDocBackend().doc_revision(handle);
}

interface RecomposeCascadeOptions {
    allowedGlyphNames?: Iterable<string>;
    preserveGlyphNames?: Iterable<string>;
    skipSelfGlyphNames?: Iterable<string>;
    skipComposites?: boolean;
}

function serializeRecomposeFilterArgs(options?: RecomposeCascadeOptions): {
    hasFilter: boolean;
    allowedJson: string | undefined;
    preserveJson: string | undefined;
    skipSelfJson: string | undefined;
    skipComposites: boolean;
} {
    const allowedJson = options?.allowedGlyphNames
        ? JSON.stringify(Array.from(options.allowedGlyphNames))
        : undefined;
    const preserveJson = options?.preserveGlyphNames
        ? JSON.stringify(Array.from(options.preserveGlyphNames))
        : undefined;
    const skipSelfJson = options?.skipSelfGlyphNames
        ? JSON.stringify(Array.from(options.skipSelfGlyphNames))
        : undefined;
    const skipComposites = Boolean(options?.skipComposites);
    return {
        hasFilter: Boolean(
            allowedJson || preserveJson || skipSelfJson || skipComposites
        ),
        allowedJson,
        preserveJson,
        skipSelfJson,
        skipComposites
    };
}

export function runRustRecomposeCascade(
    handle: number,
    seedGlyphNames: string[],
    stationId?: string,
    publishMode = 0,
    options?: RecomposeCascadeOptions
): string[] | null {
    const filter = serializeRecomposeFilterArgs(options);
    return runRustMutatedGlyphs(handle, (backend) => {
        if (filter.hasFilter) {
            if (typeof backend.doc_recompose_cascade_ex !== 'function')
                return undefined;
            return backend.doc_recompose_cascade_ex(
                handle,
                JSON.stringify(seedGlyphNames),
                stationId,
                filter.allowedJson,
                filter.preserveJson,
                filter.skipSelfJson,
                filter.skipComposites,
                publishMode
            );
        }
        if (typeof backend.doc_recompose_cascade !== 'function')
            return undefined;
        return backend.doc_recompose_cascade(
            handle,
            JSON.stringify(seedGlyphNames),
            stationId,
            publishMode
        );
    });
}

export interface RustCascadeLayerDiff {
    glyphIdx: number;
    layerIdx: number;
    glyphName?: string;
    layerId?: string;
    oldWidth: number | null;
    newWidth: number | null;
    oldOffset?: number | null;
    newOffset?: number | null;
    compDiffs: Array<
        [number, Record<string, unknown>, Record<string, unknown>]
    >;
    nodeDiffs: Array<[string, string, string]>;
    anchorDiffs: Array<[number, number, number, number, number]>;
}

function runRustCascadeWithDiff(
    handle: number,
    invoke: (backend: RustDocBackend) => string | undefined
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const backend = getRustDocBackend();
    try {
        const prevRev = backend.doc_revision(handle);
        const raw = invoke(backend);
        if (raw === undefined) return null;
        const parsed = JSON.parse(raw) as {
            mutated: string[];
            diffs: RustCascadeLayerDiff[];
        };
        if (parsed.mutated.length > 0)
            syncReadWindowAfterRustMutation(handle, parsed.mutated, prevRev);
        return parsed;
    } catch {
        return null;
    }
}

export function runRustRecomposeCascadeWithDiff(
    handle: number,
    seedGlyphNames: string[],
    stationId?: string,
    publishMode = 0,
    options?: RecomposeCascadeOptions
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const filter = serializeRecomposeFilterArgs(options);
    return runRustCascadeWithDiff(handle, (backend) =>
        typeof backend.doc_recompose_cascade_with_diff === 'function'
            ? backend.doc_recompose_cascade_with_diff(
                  handle,
                  JSON.stringify(seedGlyphNames),
                  stationId,
                  filter.allowedJson,
                  filter.preserveJson,
                  filter.skipSelfJson,
                  filter.skipComposites,
                  publishMode
              )
            : undefined
    );
}

export function runRustCascadeWithDiffOp<Args extends unknown[]>(
    handle: number,
    method: keyof RustDocBackend,
    ...args: Args
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    return runRustCascadeWithDiff(handle, (backend) => {
        const fn = backend[method] as
            ((handle: number, ...a: Args) => string | undefined) | undefined;
        return typeof fn === 'function' ? fn(handle, ...args) : undefined;
    });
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

export interface RustCompileDrawingBake {
    width: number;
    placements: Array<[number, number]>;
}

export function getRustDocDrawingLsb(
    handle: number,
    glyphIdx: number,
    layerIdx: number
): number | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_drawing_lsb !== 'function') return null;
    const v = backend.doc_drawing_lsb(handle, glyphIdx, layerIdx);
    return Number.isNaN(v) ? null : v;
}

export function getRustDocDrawingRsb(
    handle: number,
    glyphIdx: number,
    layerIdx: number
): number | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_drawing_rsb !== 'function') return null;
    const v = backend.doc_drawing_rsb(handle, glyphIdx, layerIdx);
    return Number.isNaN(v) ? null : v;
}

export function getRustDocDrawingHorizontalSliceBounds(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    y: number
): [number, number] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_drawing_horizontal_slice_bounds !== 'function')
        return null;
    const raw = backend.doc_drawing_horizontal_slice_bounds(
        handle,
        glyphIdx,
        layerIdx,
        y
    );
    return raw.length === 2 ? [raw[0], raw[1]] : null;
}

export function getRustDocIsAutomaticAlignedDrawing(
    handle: number,
    glyphIdx: number,
    layerIdx: number
): boolean | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_is_automatic_aligned_drawing !== 'function')
        return null;
    const raw = backend.doc_is_automatic_aligned_drawing(
        handle,
        glyphIdx,
        layerIdx
    );
    if (typeof raw === 'boolean') return raw;
    if (typeof raw !== 'number' || raw < 0) return null;
    return raw === 1;
}

export function runRustDrawingMutationWithDiff(
    handle: number,
    op:
        | 'doc_set_lsb_and_cascade_with_diff'
        | 'doc_set_rsb_and_cascade_with_diff'
        | 'doc_set_width_and_cascade_with_diff',
    glyphIdx: number,
    layerIdx: number,
    value: number,
    publishMode = 0
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const backend = getRustDocBackend();
    const fn = backend[op];
    if (typeof fn !== 'function') return null;
    try {
        const raw = fn(handle, glyphIdx, layerIdx, value, publishMode);
        clearDocProxyCache(handle);
        if (!raw) return { mutated: [], diffs: [] };
        return JSON.parse(raw) as {
            mutated: string[];
            diffs: RustCascadeLayerDiff[];
        };
    } catch {
        return null;
    }
}

export function runRustMoveAnchorWithDiff(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    anchorIdx: number,
    x: number,
    y: number,
    publishMode = 0
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_move_anchor_and_cascade_with_diff !== 'function')
        return null;
    try {
        const raw = backend.doc_move_anchor_and_cascade_with_diff(
            handle,
            glyphIdx,
            layerIdx,
            anchorIdx,
            x,
            y,
            publishMode
        );
        clearDocProxyCache(handle);
        if (!raw) return { mutated: [], diffs: [] };
        return JSON.parse(raw) as {
            mutated: string[];
            diffs: RustCascadeLayerDiff[];
        };
    } catch {
        return null;
    }
}

export function runRustMoveNodeWithDiff(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    shapeIdx: number,
    nodeIdx: number,
    x: number,
    y: number,
    publishMode = 0
): { mutated: string[]; diffs: RustCascadeLayerDiff[] } | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_move_node_and_cascade_with_diff !== 'function')
        return null;
    try {
        const raw = backend.doc_move_node_and_cascade_with_diff(
            handle,
            glyphIdx,
            layerIdx,
            shapeIdx,
            nodeIdx,
            x,
            y,
            publishMode
        );
        clearDocProxyCache(handle);
        if (!raw) return { mutated: [], diffs: [] };
        return JSON.parse(raw) as {
            mutated: string[];
            diffs: RustCascadeLayerDiff[];
        };
    } catch {
        return null;
    }
}

export interface RustMetricsKeyResolution {
    input: string;
    value: number | null;
    error: string | null;
    referencedGlyphNames: string[];
    isLocal: boolean;
}

export function runRustResolveMetricsKey(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    side: 'left' | 'right'
): RustMetricsKeyResolution | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_resolve_metrics_key !== 'function') return null;
    try {
        const raw = backend.doc_resolve_metrics_key(
            handle,
            glyphIdx,
            layerIdx,
            side
        );
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustMetricsKeyResolution;
    } catch {
        return null;
    }
}

export function runRustDecomposeComponentShapes(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    compIdx: number
): unknown[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_decompose_component_shapes !== 'function')
        return null;
    try {
        const raw = backend.doc_decompose_component_shapes(
            handle,
            glyphIdx,
            layerIdx,
            compIdx
        );
        if (!raw || raw === 'null') return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function runRustBuildNewGlyphJson(
    handle: number,
    name: string,
    category: string
): Record<string, unknown> | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_build_new_glyph_json !== 'function') return null;
    try {
        const raw = backend.doc_build_new_glyph_json(handle, name, category);
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as Record<string, unknown>;
    } catch {
        return null;
    }
}

export function runRustBuildDuplicatedGlyphJson(
    handle: number,
    sourceName: string,
    newName: string
): { insertIndex: number; glyph: Record<string, unknown> } | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_build_duplicated_glyph_json !== 'function')
        return null;
    try {
        const raw = backend.doc_build_duplicated_glyph_json(
            handle,
            sourceName,
            newName
        );
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as {
            insertIndex: number;
            glyph: Record<string, unknown>;
        };
    } catch {
        return null;
    }
}

export function runRustGetDrawingCompileBake(
    handle: number,
    glyphIdx: number,
    layerIdx: number
): RustCompileDrawingBake | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_drawing_to_compile_bake !== 'function') return null;
    try {
        const raw = backend.doc_drawing_to_compile_bake(
            handle,
            glyphIdx,
            layerIdx
        );
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustCompileDrawingBake;
    } catch {
        return null;
    }
}

export function runRustGetAutomaticCompositionLayout(
    handle: number,
    glyphIdx: number,
    layerIdx: number,
    allowManual = false
): RustAutomaticCompositionLayout | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_get_automatic_composition_layout !== 'function')
        return null;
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
    )
        return null;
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
    if (typeof backend.doc_preflight_manual_component_conversion !== 'function')
        return null;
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

export interface RustConvertToCounterpunchOptions {
    renameGlyphs?: boolean;
    automaticComponents?: boolean;
    automaticKerningGroups?: boolean;
    kerningGroupsMode?: 'fill-missing' | 'replace-all';
    automaticFeatures?: boolean;
}

export interface RustGeneratedFeatureBlock {
    block: string;
    tag: string;
    code: string;
    placement?: string;
}

export interface RustGeneratedFeatureClass {
    name: string;
    code: string;
    block: string;
}

export interface RustGeneratedFeatureBatch {
    generatorId: string;
    version: string;
    capability: string;
    blocks: RustGeneratedFeatureBlock[];
    classes: RustGeneratedFeatureClass[];
}

export interface RustConvertToCounterpunchInputs {
    codepointNames?: Record<string, string>;
    extraRenames?: Record<string, string>;
    kerningSkillHints?: Record<string, RustSkillKerningGroupHint>;
    generatedFeatures?: RustGeneratedFeatureBatch[];
}

export interface RustSkippedGlyphRename {
    name: string;
    target: string;
    reason: string;
}

export interface RustConvertToCounterpunchResult {
    renamed: Array<[string, string]>;
    skippedRenames: RustSkippedGlyphRename[];
    convertedGlyphNames: string[];
    compositeGlyphCount: number;
    kerningGroupChangeCount: number;
    migratedKerningPairCount: number;
    preservedKerningExceptionCount?: number;
    excludedTabularKerningCount?: number;
    enabledManagedKerningGroups: boolean;
    removedFeatureCount: number;
    keptFeatureCount: number;
    generatedFeatureCount: number;
}

export interface RustGlyphFeatureSnapshotRow {
    name: string;
    codepoints: number[];
    category: string;
    components: string[];
}

export function runRustPlanCounterpunchGlyphRenames(
    handle: number,
    codepointNames: Record<string, string>,
    extraRenames: Record<string, string> = {}
): {
    renames: Array<[string, string]>;
    skipped: RustSkippedGlyphRename[];
} | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_plan_counterpunch_glyph_renames !== 'function')
        return null;
    const raw = backend.doc_plan_counterpunch_glyph_renames(
        handle,
        JSON.stringify(codepointNames),
        JSON.stringify(extraRenames)
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as {
        renames: Array<[string, string]>;
        skipped: RustSkippedGlyphRename[];
    };
}

export interface RustAddStationRequest {
    station?: Babelfont.Master;
    location?: Record<string, number>;
    metricTemplateStationId?: string;
    stationId?: string;
    stationName?: string;
}

export interface RustAddStationResult {
    stationId: string;
    stationName: string;
    axesChanged: boolean;
    addedDrawingCount: number;
    promotedFreeDrawingCount: number;
    recomposedGlyphCount: number;
    changedGlyphs: string[];
}

export interface RustRemoveStationsResult {
    removedStationIds: string[];
    restoredFreeDrawingCount: number;
    removedDrawingCount: number;
    updatedBackgroundCount: number;
    changedGlyphs: string[];
}

export interface RustReinterpolateStationResult {
    stationId: string;
    reinterpolatedDrawingCount: number;
    recomposedGlyphCount: number;
    changedGlyphs: string[];
}

export interface RustAddAxisStationCopy {
    sourceStationId: string;
    newStationId?: string;
    newStationName?: string;
    value: number;
}

export interface RustAddAxisRequest {
    axis?: Babelfont.Axis;
    tag?: string;
    name?: string;
    min?: number;
    default?: number;
    max?: number;
    map?: Array<[number, number]>;
    existingValue?: number;
    copies?: RustAddAxisStationCopy[];
    copyKerning?: boolean;
    copyFreeDrawings?: boolean;
    copyInstances?: boolean;
    masters?: Babelfont.Master[];
    instances?: Babelfont.Instance[];
}

export interface RustAddAxisResult {
    axisTag: string;
    axisName: string;
    addedStationIds: string[];
    copiedDrawingCount: number;
    updatedDrawingCount: number;
    changedGlyphs: string[];
}

export function runRustAddStation(
    handle: number,
    request: RustAddStationRequest
): RustAddStationResult | null {
    const backend = getRustDocBackend() as Record<string, unknown>;
    const fn = backend.doc_add_station;
    if (typeof fn !== 'function') return null;
    const raw = (fn as (h: number, req: string) => string)(
        handle,
        JSON.stringify(request)
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as RustAddStationResult;
}

export function runRustRemoveStations(
    handle: number,
    stationIds: string[]
): RustRemoveStationsResult | null {
    const backend = getRustDocBackend() as Record<string, unknown>;
    const fn = backend.doc_remove_stations;
    if (typeof fn !== 'function') return null;
    const raw = (fn as (h: number, ids: string) => string)(
        handle,
        JSON.stringify(stationIds)
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as RustRemoveStationsResult;
}

export function runRustReinterpolateStation(
    handle: number,
    stationId: string
): RustReinterpolateStationResult | null {
    const backend = getRustDocBackend() as Record<string, unknown>;
    const fn = backend.doc_reinterpolate_station;
    if (typeof fn !== 'function') return null;
    const raw = (fn as (h: number, id: string) => string)(handle, stationId);
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as RustReinterpolateStationResult;
}

export function runRustAddAxis(
    handle: number,
    request: RustAddAxisRequest
): RustAddAxisResult | null {
    const backend = getRustDocBackend() as Record<string, unknown>;
    const fn = backend.doc_add_axis;
    if (typeof fn !== 'function') return null;
    const raw = (fn as (h: number, req: string) => string)(
        handle,
        JSON.stringify(request)
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as RustAddAxisResult;
}

export function runRustConvertToCounterpunch(
    handle: number,
    options: RustConvertToCounterpunchOptions,
    inputs: RustConvertToCounterpunchInputs = {}
): RustConvertToCounterpunchResult | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_convert_to_counterpunch !== 'function') return null;
    const raw = backend.doc_convert_to_counterpunch(
        handle,
        JSON.stringify(options),
        JSON.stringify(inputs)
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as RustConvertToCounterpunchResult;
}

/** One amount in a positioning rule’s value. */
export type PositioningAmount =
    | { kind: 'literal'; value: number }
    /** A Glyphs number value, without its `$`. */
    | { kind: 'number'; name: string }
    | { kind: 'other'; code: string };

/** `[xPlacement, yPlacement, xAdvance, yAdvance]` */
export type PositioningAmounts<T> = [T, T, T, T];

export interface PositioningRuleSlot {
    role: 'before' | 'marked' | 'after';
    code: string;
    className: string | null;
    glyphs: string[];
    value: {
        amounts: PositioningAmounts<PositioningAmount>;
        record: string | null;
        /** Written as one number, the advance. */
        advanceOnly: boolean;
    } | null;
}

export interface PositioningRuleExample {
    text: string;
    features: string[];
}

export interface PositioningRule {
    id: string;
    featureIndex: number | null;
    featureTag: string;
    prefixName: string | null;
    lookup: string;
    line: number;
    code: string;
    slots: PositioningRuleSlot[];
    exceptions: PositioningRuleSlot[][];
    between:
        | { kind: 'lookPast' }
        | { kind: 'stop' }
        | { kind: 'custom'; glyphs: string[]; code: string };
    /**
     * Marks that still keep the rule from applying although it looks past
     * others: on its outermost letters only when `isLimited`.
     */
    unignored: { code: string; isLimited: boolean } | null;
    example: PositioningRuleExample | null;
    readOnlyReason: string | null;
    overriddenByAutomatic: boolean;
    sharedWith: string[];
}

export interface PositioningRules {
    rules: PositioningRule[];
    /** Number name → station id → value. */
    numbers: Record<string, Record<string, number>>;
    /** Class name → the kerning group it was made from. */
    kerningGroups: Record<string, PositioningKerningGroup>;
}

export interface PositioningKerningGroup {
    side: 'first' | 'second';
    name: string;
}

export interface PositioningRuleHit {
    ruleId: string;
    run: number;
    /** Glyph index in the run, per slot of the rule. */
    glyphs: number[];
}

export interface PositioningSlotSpec {
    /** Glyph names and `@classes`, separated by spaces. */
    code?: string;
    kerningGroup?: PositioningKerningGroup;
    moves?: boolean;
    /** Slot of the existing rule whose value and code this slot keeps. */
    from?: number;
}

export interface PositioningValueEdit {
    slot: number;
    stationId: string;
    /** `null` leaves an amount as it is. */
    amounts: PositioningAmounts<number | null>;
}

/** `placement` moves letters and leaves their neighbours in place. */
export type PositioningRuleKind = 'marks' | 'kerning' | 'placement';

export type PositioningRuleEdit =
    | {
          op: 'create';
          kind: PositioningRuleKind;
          lookup?: string;
          slots: PositioningSlotSpec[];
          lookPastMarks: boolean;
          example?: PositioningRuleExample;
          value?: PositioningValueEdit;
      }
    | {
          /** A rule for single glyphs that takes over from one covering them. */
          op: 'createOverride';
          ruleId: string;
          /** `from`: slot of the existing rule; none for a mark it ignores. */
          slots: { glyph: string; from?: number }[];
          example?: PositioningRuleExample;
      }
    | {
          op: 'setValue';
          ruleId: string;
          value: PositioningValueEdit;
          onlyThisRule?: boolean;
      }
    | { op: 'setSlots'; ruleId: string; slots: PositioningSlotSpec[] }
    | { op: 'setBetween'; ruleId: string; lookPastMarks: boolean }
    | {
          op: 'setExample';
          ruleId: string;
          example: PositioningRuleExample | null;
      }
    | { op: 'delete'; ruleId: string };

export interface PositioningEditPlan {
    classes: Record<string, string>;
    prefixes: Record<string, string>;
    features: {
        index: number;
        tag: string;
        code: string;
        insert: boolean;
    }[];
    numberNames: string[] | null;
    numberValues: Record<string, number[]>;
    ruleId: string | null;
    /** Glyphs to load before the edit can be planned; the rest is empty then. */
    needsGlyphs: string[];
}

export function runRustPositioningRules(handle: number): PositioningRules {
    const raw = getRustDocBackend().doc_positioning_rules?.(handle);
    return raw
        ? (JSON.parse(raw) as PositioningRules)
        : { rules: [], numbers: {}, kerningGroups: {} };
}

export function runRustFeatureClassesWith(
    handle: number,
    glyph: string
): [name: string, size: number][] {
    const raw = getRustDocBackend().doc_feature_classes_with?.(handle, glyph);
    return raw ? (JSON.parse(raw) as [string, number][]) : [];
}

export function runRustMatchPositioningRules(
    handle: number,
    runs: string[][]
): PositioningRuleHit[] {
    const raw = getRustDocBackend().doc_match_positioning_rules?.(
        handle,
        JSON.stringify(runs)
    );
    return raw ? (JSON.parse(raw) as PositioningRuleHit[]) : [];
}

export function runRustPlanPositioningEdit(
    handle: number,
    edit: PositioningRuleEdit
): PositioningEditPlan {
    const plan = getRustDocBackend().doc_plan_positioning_edit;
    if (!plan) throw new Error('Positioning rules are not available.');
    return JSON.parse(
        plan(handle, JSON.stringify(edit))
    ) as PositioningEditPlan;
}

export function runRustPlanKerningGroupClasses(
    handle: number
): Pick<PositioningEditPlan, 'classes' | 'prefixes'> {
    const raw = getRustDocBackend().doc_plan_kerning_group_classes?.(handle);
    return raw
        ? (JSON.parse(raw) as PositioningEditPlan)
        : { classes: {}, prefixes: {} };
}

export function runRustPositioningExampleCandidates(
    handle: number,
    ruleId: string,
    unloaded: Record<string, number[]>
): string {
    return (
        getRustDocBackend().doc_positioning_example_candidates?.(
            handle,
            ruleId,
            JSON.stringify(unloaded)
        ) ?? ''
    );
}

export interface PositioningExamples {
    examples: { text: string; glyphs: string[] }[];
    /** Glyphs of the rule no text was found for. */
    missing: string[];
}

export function runRustPositioningExamples(
    handle: number,
    ruleId: string,
    shaperFontId: number,
    features: string[],
    unloaded: Record<string, number[]>
): PositioningExamples {
    const raw = getRustDocBackend().doc_positioning_examples?.(
        handle,
        ruleId,
        shaperFontId,
        features.join(','),
        JSON.stringify(unloaded)
    );
    return raw
        ? (JSON.parse(raw) as PositioningExamples)
        : { examples: [], missing: [] };
}

export function runRustApplyFeatureTakeover(
    handle: number,
    generated: RustGeneratedFeatureBatch[]
): {
    removedCount: number;
    keptCount: number;
    generatedCount: number;
    retainedKeys: string[];
} | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_apply_feature_takeover !== 'function') return null;
    const raw = backend.doc_apply_feature_takeover(
        handle,
        JSON.stringify(generated)
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as {
        removedCount: number;
        keptCount: number;
        generatedCount: number;
        retainedKeys: string[];
    };
}

export function runRustGlyphFeatureSnapshot(
    handle: number
): RustGlyphFeatureSnapshotRow[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_glyph_feature_snapshot_json !== 'function')
        return null;
    const raw = backend.doc_glyph_feature_snapshot_json(handle);
    if (!raw) return null;
    return JSON.parse(raw) as RustGlyphFeatureSnapshotRow[];
}

export interface RustSkillKerningGroupHint {
    left?: string;
    right?: string;
    exclude?: boolean;
}

export interface RustKerningGroupChangeRow {
    glyph: string;
    side: 'left' | 'right';
    previousGroup: string | null;
    nextGroup: string | null;
    source: string;
}

export interface RustStationKerningPatch {
    stationId: string;
    kerning?: Record<string, number>;
    kerningRtl?: Record<string, number>;
}

export interface RustKerningGroupPlan {
    changes: RustKerningGroupChangeRow[];
    keptCount: number;
    migratedPairCount: number;
    preservedExceptionCount?: number;
    nextFirstGroups: Record<string, string[]>;
    nextSecondGroups: Record<string, string[]>;
    stationPatches: RustStationKerningPatch[];
}

export interface RustPropagateKerningGroupsPatch {
    changes: RustKerningGroupChangeRow[];
    nextFirstGroups: Record<string, string[]> | null;
    nextSecondGroups: Record<string, string[]> | null;
}

export interface RustKerningPairReconcilePatch {
    migratedPairCount: number;
    removedOrphanCount: number;
    preservedExceptionCount?: number;
    stationPatches: RustStationKerningPatch[];
}

export interface RustKerningGroupRenamePatch {
    changed: boolean;
    updatedPairCount: number;
    nextGroups: Record<string, string[]>;
    stationPatches: RustStationKerningPatch[];
}

export interface RustKerningGroupMergePatch {
    changed: boolean;
    movedMemberCount: number;
    migratedPairCount: number;
    removedPairCount: number;
    nextGroups: Record<string, string[]>;
    stationPatches: RustStationKerningPatch[];
}

export interface RustKerningPairCleanupPlan {
    promotedCount: number;
    removedRedundantCount: number;
}

export interface RustKerningPairCleanupPatch extends RustKerningPairCleanupPlan {
    stationPatches: RustStationKerningPatch[];
}

export function runRustResolveAutomaticKerningTerminal(
    handle: number,
    glyphName: string,
    drawingId: string | undefined,
    side: 'left' | 'right'
): string | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_resolve_automatic_kerning_terminal !== 'function')
        return null;
    try {
        const raw = backend.doc_resolve_automatic_kerning_terminal(
            handle,
            glyphName,
            drawingId ?? null,
            side
        );
        if (!raw || raw === 'null') return null;
        const parsed: unknown = JSON.parse(raw);
        return typeof parsed === 'string' ? parsed : null;
    } catch {
        return null;
    }
}

export function runRustPlanAutomaticKerningGroups(
    handle: number,
    skillHints: Record<string, RustSkillKerningGroupHint>,
    mode: 'fill-missing' | 'replace-all',
    skipGlyphs: string[],
    onlyGlyphs?: string[] | null,
    onlySide?: 'left' | 'right' | null
): RustKerningGroupPlan | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_plan_automatic_kerning_groups !== 'function')
        return null;
    try {
        const raw = backend.doc_plan_automatic_kerning_groups(
            handle,
            JSON.stringify(skillHints),
            mode,
            JSON.stringify(skipGlyphs),
            onlyGlyphs ? JSON.stringify(onlyGlyphs) : null,
            onlySide ?? null
        );
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustKerningGroupPlan;
    } catch {
        return null;
    }
}

export function runRustComputeReconcileKerningPairsForGroupChanges(
    handle: number,
    previousFirstGroups?: Record<string, string[]> | null,
    previousSecondGroups?: Record<string, string[]> | null,
    migrateEmptiedIntoExisting: boolean = false
): RustKerningPairReconcilePatch | null {
    const backend = getRustDocBackend();
    if (
        typeof backend.doc_compute_reconcile_kerning_pairs_for_group_changes !==
        'function'
    )
        return null;
    try {
        const raw =
            backend.doc_compute_reconcile_kerning_pairs_for_group_changes(
                handle,
                previousFirstGroups
                    ? JSON.stringify(previousFirstGroups)
                    : null,
                previousSecondGroups
                    ? JSON.stringify(previousSecondGroups)
                    : null,
                migrateEmptiedIntoExisting
            );
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustKerningPairReconcilePatch;
    } catch {
        return null;
    }
}

export function runRustComputePropagateBaseKerningGroups(
    handle: number,
    changedGlyphs: string[],
    previousFirstGroups?: Record<string, string[]> | null,
    previousSecondGroups?: Record<string, string[]> | null
): RustPropagateKerningGroupsPatch | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_compute_propagate_base_kerning_groups !== 'function')
        return null;
    try {
        const raw = backend.doc_compute_propagate_base_kerning_groups(
            handle,
            JSON.stringify(changedGlyphs),
            previousFirstGroups ? JSON.stringify(previousFirstGroups) : null,
            previousSecondGroups ? JSON.stringify(previousSecondGroups) : null
        );
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustPropagateKerningGroupsPatch;
    } catch {
        return null;
    }
}

export function runRustComputeKerningGroupRename(
    handle: number,
    isFirst: boolean,
    oldName: string,
    newName: string
): RustKerningGroupRenamePatch | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_compute_kerning_group_rename !== 'function')
        return null;
    const raw = backend.doc_compute_kerning_group_rename(
        handle,
        isFirst,
        oldName,
        newName
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as RustKerningGroupRenamePatch;
}

export function runRustComputeKerningGroupMerge(
    handle: number,
    isFirst: boolean,
    sourceName: string,
    targetName: string
): RustKerningGroupMergePatch | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_compute_kerning_group_merge !== 'function')
        return null;
    const raw = backend.doc_compute_kerning_group_merge(
        handle,
        isFirst,
        sourceName,
        targetName
    );
    if (!raw || raw === 'null') return null;
    return JSON.parse(raw) as RustKerningGroupMergePatch;
}

export function runRustPlanKerningPairCleanup(
    handle: number
): RustKerningPairCleanupPlan | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_plan_kerning_pair_cleanup !== 'function')
        return null;
    try {
        const raw = backend.doc_plan_kerning_pair_cleanup(handle);
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustKerningPairCleanupPlan;
    } catch {
        return null;
    }
}

export function runRustComputeKerningPairCleanup(
    handle: number
): RustKerningPairCleanupPatch | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_compute_kerning_pair_cleanup !== 'function')
        return null;
    try {
        const raw = backend.doc_compute_kerning_pair_cleanup(handle);
        if (!raw || raw === 'null') return null;
        return JSON.parse(raw) as RustKerningPairCleanupPatch;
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
    if (typeof backend.doc_calculate_outline_compatibility !== 'function')
        return null;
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

export function runRustBatchOutlineCompatibilitySummary(handle: number): {
    incompatibleGlyphNames: string[];
    subtractionGlyphNames: string[];
} | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_batch_outline_compatibility_summary !== 'function')
        return null;
    try {
        const raw = backend.doc_batch_outline_compatibility_summary(handle);
        if (!raw || raw === 'null') return null;
        const parsed = JSON.parse(raw) as {
            incompatible_glyph_names: string[];
            subtraction_glyph_names: string[];
        };
        return {
            incompatibleGlyphNames: parsed.incompatible_glyph_names ?? [],
            subtractionGlyphNames: parsed.subtraction_glyph_names ?? []
        };
    } catch {
        return null;
    }
}

export function runRustWrongContourDirectionGlyphs(
    handle: number
): string[] | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_wrong_contour_direction_glyph_names !== 'function')
        return null;
    try {
        const raw = backend.doc_wrong_contour_direction_glyph_names(handle);
        if (!raw || raw === 'null') return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as string[]) : null;
    } catch {
        return null;
    }
}

export function runRustMutatedGlyphsOp<Args extends unknown[]>(
    handle: number,
    method: keyof RustDocBackend,
    ...args: Args
): string[] | null {
    return runRustMutatedGlyphs(handle, (backend) => {
        const fn = backend[method] as
            | ((handle: number, ...a: Args) => string | null | undefined)
            | undefined;
        return typeof fn === 'function' ? fn(handle, ...args) : undefined;
    });
}

function runRustMutatedGlyphs(
    handle: number,
    invoke: (backend: RustDocBackend) => string | null | undefined
): string[] | null {
    const backend = getRustDocBackend();
    try {
        const prevRev = backend.doc_revision(handle);
        const raw = invoke(backend);
        if (raw === undefined) return null;
        const mutated = raw ? (JSON.parse(raw) as string[]) : [];
        if (mutated.length > 0)
            syncReadWindowAfterRustMutation(handle, mutated, prevRev);
        return mutated;
    } catch {
        return null;
    }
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
    if (Number.isInteger(n) && n >= 0 && String(n) === prop) return n;
    return null;
}

/**
 * Revision-gated read-through window (at most 16 glyphs per handle).
 * Glyph entries, `glyphNames`, and `glyphCodepoints` are keyed on
 * `doc_revision(handle)`, while metadata fields are keyed on
 * `doc_meta_revision(handle)` (when exported by WASM) so glyph-only edits
 * never discard and re-parse `masters`/`features`/`glyphCatalog`.
 */
const MAX_GLYPH_READ_WINDOW = 8;

function getDocMetaRevision(backend: RustDocBackend, handle: number): number {
    return typeof backend.doc_meta_revision === 'function'
        ? backend.doc_meta_revision(handle)
        : backend.doc_revision(handle);
}

function getDocTopologyRevision(
    backend: RustDocBackend,
    handle: number
): number {
    return typeof backend.doc_topology_revision === 'function'
        ? backend.doc_topology_revision(handle)
        : backend.doc_revision(handle);
}

function getDocReadWindow(backend: RustDocBackend, handle: number) {
    const rev = backend.doc_revision(handle);
    const metaRev = getDocMetaRevision(backend, handle);
    const topoRev = getDocTopologyRevision(backend, handle);
    let win = glyphReadWindows.get(handle);
    if (!win) {
        win = {
            rev,
            metaRev,
            topoRev,
            glyphs: new Map(),
            metaFields: new Map(),
            glyphNames: null,
            glyphCodepoints: new Map()
        };
        glyphReadWindows.set(handle, win);
        return win;
    }
    if (win.rev !== rev) {
        win.rev = rev;
        win.glyphs.clear();
    }
    const hasTopoRev = typeof backend.doc_topology_revision === 'function';
    if (win.topoRev !== topoRev || (!hasTopoRev && win.metaRev !== metaRev)) {
        win.topoRev = topoRev;
        win.glyphNames = null;
        win.glyphCodepoints.clear();
    }
    if (win.metaRev !== metaRev) {
        win.metaRev = metaRev;
        win.metaFields.clear();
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
    const lightGetter = (
        backend as {
            doc_get_glyph_light_json?: (
                docHandle: number,
                index: number
            ) => string;
        }
    ).doc_get_glyph_light_json;
    const raw =
        typeof lightGetter === 'function'
            ? lightGetter(handle, glyphIdx)
            : backend.doc_get_path_json(handle, `["glyphs",${glyphIdx}]`);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (win.glyphs.size >= MAX_GLYPH_READ_WINDOW) {
        const oldestKey = win.glyphs.keys().next().value;
        if (oldestKey !== undefined) win.glyphs.delete(oldestKey);
    }
    win.glyphs.set(glyphIdx, parsed);
    if (raw.length > 64 * 1024) {
        queueMicrotask(() => {
            if (win.glyphs.get(glyphIdx) === parsed) {
                win.glyphs.delete(glyphIdx);
            }
        });
    }
    return parsed;
}

const CACHED_SMALL_META_KEYS = new Set([
    'axes',
    'instances',
    'names',
    'upm',
    'version',
    'note',
    'date',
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
    if (win.metaFields.has(key))
        return { hit: true, value: win.metaFields.get(key) };
    const raw = backend.doc_get_path_json(handle, JSON.stringify([key]));
    const parsed = raw ? JSON.parse(raw) : undefined;
    win.metaFields.set(key, parsed);
    if (raw && raw.length > 64 * 1024) {
        queueMicrotask(() => {
            if (win.metaFields.get(key) === parsed) {
                win.metaFields.delete(key);
            }
        });
    }
    return { hit: true, value: parsed };
}

function stepPlainValue(
    root: unknown,
    path: (string | number)[],
    startIdx: number
): unknown {
    let cur: unknown = root;
    for (let i = startIdx; i < path.length; i++) {
        if (cur === null || cur === undefined || typeof cur !== 'object')
            return undefined;
        cur = (cur as Record<string | number, unknown>)[path[i]];
    }
    return cur;
}

const MAX_GLYPH_CODEPOINTS_CACHE = 4096;

function readCachedGlyphCodepoints(
    backend: RustDocBackend,
    handle: number,
    glyphIdx: number
): number[] | undefined {
    const win = getDocReadWindow(backend, handle);
    const cachedGlyph = win.glyphs.get(glyphIdx);
    if (cachedGlyph !== undefined)
        return cachedGlyph.codepoints as number[] | undefined;
    if (win.glyphCodepoints.has(glyphIdx)) {
        const hit = win.glyphCodepoints.get(glyphIdx);
        // PM-318: promote hit to MRU.
        win.glyphCodepoints.delete(glyphIdx);
        win.glyphCodepoints.set(glyphIdx, hit);
        return hit;
    }
    const raw = backend.doc_get_path_json(
        handle,
        encodePath(['glyphs', glyphIdx, 'codepoints'])
    );
    const parsed = raw ? (JSON.parse(raw) as number[]) : undefined;
    if (win.glyphCodepoints.size >= MAX_GLYPH_CODEPOINTS_CACHE) {
        const oldestKey = win.glyphCodepoints.keys().next().value;
        if (oldestKey !== undefined) win.glyphCodepoints.delete(oldestKey);
    }
    win.glyphCodepoints.set(glyphIdx, parsed);
    return parsed;
}

function isFormatSpecificGlyphPath(path: (string | number)[]): boolean {
    return (
        path[2] === 'format_specific' ||
        (path[2] === 'layers' && path[4] === 'format_specific')
    );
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
        if (
            path.length === 2 ||
            (path.length === 4 && path[2] === 'layers') ||
            isFormatSpecificGlyphPath(path)
        ) {
            return { hit: false };
        }
        const glyphObj = readCachedGlyphObject(backend, handle, path[1]);
        if (glyphObj === undefined) return { hit: true, value: undefined };
        const val = stepPlainValue(glyphObj, path, 2);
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
            if (path[1] < 0 || path[1] >= backend.doc_glyph_count(handle))
                return undefined;
            return createRustDocObjectProxy(backend, handle, path);
        }
        if (path.length === 3 && path[2] === 'name')
            return readCachedGlyphName(backend, handle, path[1]);
        if (path.length === 3 && (path[2] === 'id' || path[2] === 'category')) {
            const win = getDocReadWindow(backend, handle);
            const cachedGlyph = win.glyphs.get(path[1]);
            if (cachedGlyph !== undefined) {
                const cachedVal = cachedGlyph[path[2]];
                if (
                    cachedVal === null ||
                    cachedVal === undefined ||
                    typeof cachedVal !== 'object'
                )
                    return cachedVal;
                return Array.isArray(cachedVal)
                    ? createRustDocArrayProxy(backend, handle, path)
                    : createRustDocObjectProxy(backend, handle, path);
            }
            const strVal = backend.doc_get_str(handle, encodePath(path));
            if (strVal !== undefined || path[2] === 'id') return strVal;
            // `category` can be an object (`{ Custom: "..." }`); fall through
            // to `doc_value_kind` so object categories return a live proxy.
        }
    }
    const cached = readCachedPlainAtPath(backend, handle, path);
    if (cached.hit) {
        const val = cached.value;
        if (val === null || val === undefined || typeof val !== 'object')
            return val;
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
            if (typeof v === 'function' || typeof v === 'symbol')
                return undefined;
            if (v && typeof v === 'object') {
                if (seen.has(v)) return undefined;
                seen.add(v);
            }
            return v;
        });
    }
}

const CLONE_JSON_FALLBACK = Symbol('cloneJsonFallback');

function cloneJsonNormalizedInner(value: object, stack: object[]): unknown {
    if (stack.includes(value)) return CLONE_JSON_FALLBACK;
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function')
        return CLONE_JSON_FALLBACK;
    if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype)
            return CLONE_JSON_FALLBACK;
        stack.push(value);
        const out = new Array(value.length);
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (
                item === undefined ||
                typeof item === 'function' ||
                typeof item === 'symbol'
            ) {
                out[i] = null;
            } else if (typeof item === 'number') {
                out[i] = Number.isFinite(item) ? (item === 0 ? 0 : item) : null;
            } else if (
                item === null ||
                typeof item === 'boolean' ||
                typeof item === 'string'
            ) {
                out[i] = item;
            } else if (typeof item === 'bigint') {
                stack.pop();
                return CLONE_JSON_FALLBACK;
            } else {
                const cloned = cloneJsonNormalizedInner(item as object, stack);
                if (cloned === CLONE_JSON_FALLBACK) {
                    stack.pop();
                    return CLONE_JSON_FALLBACK;
                }
                out[i] = cloned;
            }
        }
        stack.pop();
        return out;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
        return CLONE_JSON_FALLBACK;
    stack.push(value);
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const prop = (value as Record<string, unknown>)[key];
        if (
            prop === undefined ||
            typeof prop === 'function' ||
            typeof prop === 'symbol'
        ) {
            continue;
        }
        if (typeof prop === 'number') {
            out[key] = Number.isFinite(prop) ? (prop === 0 ? 0 : prop) : null;
        } else if (
            prop === null ||
            typeof prop === 'boolean' ||
            typeof prop === 'string'
        ) {
            out[key] = prop;
        } else if (typeof prop === 'bigint') {
            stack.pop();
            return CLONE_JSON_FALLBACK;
        } else {
            const cloned = cloneJsonNormalizedInner(prop as object, stack);
            if (cloned === CLONE_JSON_FALLBACK) {
                stack.pop();
                return CLONE_JSON_FALLBACK;
            }
            out[key] = cloned;
        }
    }
    stack.pop();
    return out;
}

/**
 * Fast JSON-normalizing deep clone for plain JS values written into the
 * hot glyph read window (PM-29). Matches `JSON.parse(JSON.stringify(value))`
 * without JSON serialize/parse overhead for plain objects, arrays, and
 * primitives, falling back only for custom `toJSON`, non-plain prototypes,
 * `BigInt`, or circular references.
 */
export function cloneJsonNormalizedValue(
    value: unknown,
    preSerializedJson?: string
): unknown {
    if (
        value === null ||
        typeof value === 'boolean' ||
        typeof value === 'string'
    )
        return value;
    if (typeof value === 'number')
        return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
    if (typeof value === 'object') {
        const cloned = cloneJsonNormalizedInner(value, []);
        if (cloned !== CLONE_JSON_FALLBACK) return cloned;
    }
    return JSON.parse(
        preSerializedJson !== undefined
            ? preSerializedJson
            : JSON.stringify(value)
    );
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
    if (isWarmWin && win) {
        const nextRev = backend.doc_revision(handle);
        if (
            path.length >= 3 &&
            path[0] === 'glyphs' &&
            typeof path[1] === 'number'
        ) {
            if (isFormatSpecificGlyphPath(path)) {
                win.rev = nextRev;
            } else {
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
                            if (Array.isArray(parent)) {
                                win.glyphs.delete(gIdx);
                            } else {
                                delete (
                                    parent as Record<string | number, unknown>
                                )[lastKey];
                            }
                        } else if (
                            value === null ||
                            typeof value !== 'object'
                        ) {
                            (parent as Record<string | number, unknown>)[
                                lastKey
                            ] = value;
                        } else if (getRustDocHandle(value) === null) {
                            // Keep glyph warm in read window on plain object/array writes
                            // (e.g. component.transform during automatic recomposition)
                            try {
                                (parent as Record<string | number, unknown>)[
                                    lastKey
                                ] = cloneJsonNormalizedValue(
                                    value,
                                    preSerializedJson
                                );
                            } catch {
                                win.glyphs.delete(gIdx);
                            }
                        } else {
                            // Evict only this one glyph so metaFields & glyphNames stay warm
                            win.glyphs.delete(gIdx);
                        }
                    } else win.glyphs.delete(gIdx);
                }
                if (path.length === 3 && path[2] === 'name') {
                    win.glyphCodepoints.delete(gIdx);
                    if (win.glyphNames) {
                        if (typeof value === 'string')
                            win.glyphNames[gIdx] = value;
                        else win.glyphNames = null;
                    }
                }
                if (path[2] === 'codepoints') {
                    win.glyphCodepoints.delete(gIdx);
                }
                win.rev = nextRev;
            }
        } else if (
            path.length === 2 &&
            path[0] === 'glyphs' &&
            typeof path[1] === 'number'
        ) {
            const gIdx = path[1];
            if (isDelete) {
                win.glyphs.clear();
                win.glyphCodepoints.clear();
                win.glyphNames = null;
            } else {
                win.glyphs.delete(gIdx);
                win.glyphCodepoints.delete(gIdx);
                if (win.glyphNames) {
                    const newName =
                        value &&
                        typeof value === 'object' &&
                        typeof (value as Record<string, unknown>).name ===
                            'string'
                            ? ((value as Record<string, unknown>)
                                  .name as string)
                            : null;
                    if (newName !== null && gIdx < win.glyphNames.length)
                        win.glyphNames[gIdx] = newName;
                    else win.glyphNames = null;
                }
            }
            win.rev = nextRev;
        } else {
            evictSmallMetaKeyFromReadWindow(
                backend,
                handle,
                win,
                path,
                nextRev
            );
        }
    }
}

function evictSmallMetaKeyFromReadWindow(
    backend: RustDocBackend,
    handle: number,
    win: { metaFields: Map<string, unknown>; rev: number; metaRev: number },
    path: (string | number)[],
    nextRev: number
): void {
    if (
        path.length >= 1 &&
        typeof path[0] === 'string' &&
        path[0] !== 'glyphs'
    ) {
        win.metaFields.delete(path[0]);
        win.rev = nextRev;
        win.metaRev = getDocMetaRevision(backend, handle);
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
            }
            win.rev = nextRev;
        } else if (basePath.length === 1 && basePath[0] === 'glyphs') {
            win.glyphs.clear();
            win.glyphCodepoints.clear();
            win.glyphNames = null;
            win.rev = nextRev;
            win.metaRev = getDocMetaRevision(backend, handle);
        } else {
            evictSmallMetaKeyFromReadWindow(
                backend,
                handle,
                win,
                basePath,
                nextRev
            );
        }
    }
}

function syncReadWindowAfterSplice(
    backend: RustDocBackend,
    handle: number,
    prevRev: number,
    basePath: (string | number)[],
    start: number,
    deleteCount: number,
    items: unknown[]
): void {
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
                typeof (item as Record<string, unknown>).name === 'string'
                    ? ((item as Record<string, unknown>).name as string)
                    : ''
            );
            win.glyphNames.splice(start, deleteCount, ...insertedNames);
        }
        win.rev = backend.doc_revision(handle);
        win.metaRev = getDocMetaRevision(backend, handle);
    } else {
        patchReadWindowAfterSubArrayMutation(
            backend,
            handle,
            prevRev,
            basePath
        );
    }
}

/**
 * Splice an array in place while discarding the removed elements. When `arr` is
 * a RustDoc-backed array proxy and `doc_array_splice_discard` is available,
 * avoids serializing and `JSON.parse`-ing the removed elements across WASM (CW-80).
 */
export function spliceArrayDiscard(
    arr: unknown[],
    start: number,
    deleteCount?: number,
    ...items: unknown[]
): void {
    const rec = arr as unknown as Record<symbol, unknown>;
    const handle = rec?.[RUST_DOC_HANDLE];
    const basePath = rec?.[RUST_DOC_PATH];
    if (typeof handle === 'number' && Array.isArray(basePath)) {
        const backend = getRustDocBackend();
        if (typeof backend.doc_array_splice_discard === 'function') {
            const len = getArrayLengthFast(backend, handle, basePath);
            const s =
                start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
            const dc =
                deleteCount === undefined
                    ? len - s
                    : Math.max(0, Math.min(deleteCount, len - s));
            const prevRev = backend.doc_revision(handle);
            invalidateProxySubtree(handle, basePath, false);
            backend.doc_array_splice_discard(
                handle,
                encodePath(basePath),
                s,
                dc,
                JSON.stringify(items)
            );
            syncReadWindowAfterSplice(
                backend,
                handle,
                prevRev,
                basePath,
                s,
                dc,
                items
            );
            return;
        }
    }
    if (deleteCount === undefined) arr.splice(start);
    else arr.splice(start, deleteCount, ...items);
}

/**
 * Direct Rust YrsDoc -> RustDocStore single-drawing sync (CW-87).
 * Returns `null` when the WASM export is unavailable so the caller falls back to JS.
 */
export function yrsDrawingToRustDoc(
    yrsHandle: number,
    docHandle: number,
    glyphIdx: number,
    drawingId: string
): boolean | null {
    const backend = getRustDocBackend();
    if (typeof backend.yrs_drawing_to_rust_doc !== 'function') return null;
    return backend.yrs_drawing_to_rust_doc(
        yrsHandle,
        docHandle,
        glyphIdx,
        drawingId
    );
}

function clonePlainSnapshotValue<T>(value: T): T {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        const len = value.length;
        const out = new Array(len);
        for (let i = 0; i < len; i++) {
            out[i] = clonePlainSnapshotValue(value[i]);
        }
        return out as unknown as T;
    }
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const keys = Object.keys(src);
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        out[k] = clonePlainSnapshotValue(src[k]);
    }
    return out as T;
}

/**
 * Snapshot a RustDocStore proxy into a detached plain JS value in a single pass
 * (PM-266):
 * - Cache hit in read window: deep-clones the cached plain value (0 JSON
 *   serialization, 0 WASM crossing, never mutates the read-window cache).
 * - Cache miss: parses `doc_to_json` / `doc_get_path_json` directly (1 parse,
 *   0 `JSON.stringify`, 0 second `JSON.parse`).
 * - Non-proxy values: returns `value` unchanged.
 */
export function snapshotRustDocProxy<T>(value: T): T {
    const handle = getRustDocHandle(value);
    if (handle === null) return value;
    const path = getRustDocPath(value);
    if (path === null) return value;
    const backend = getRustDocBackend();
    const cached = readCachedPlainAtPath(backend, handle, path);
    if (cached.hit) {
        return clonePlainSnapshotValue(cached.value) as T;
    }
    const raw =
        path.length === 0
            ? backend.doc_to_json(handle)
            : backend.doc_get_path_json(handle, encodePath(path));
    return parseJsonOrUndefined(raw) as T;
}

/**
 * `snapshotRustDocProxy` for a caller that walks the value: a glyph, its
 * drawings, one drawing and a `format_specific` come back as the view they
 * are, so the caller reads them entry by entry. As one text they can take
 * megabytes, and WebAssembly memory is never given back.
 */
export function snapshotRustDocPart<T>(value: T): T {
    const path = getRustDocPath(value);
    const isLarge =
        path !== null &&
        (path.length === 0 ||
            (path[0] === 'glyphs' &&
                (path.length <= 2 ||
                    (path[2] === 'layers' && path.length <= 4) ||
                    (isFormatSpecificGlyphPath(path) &&
                        path[path.length - 1] === 'format_specific'))));
    return isLarge ? value : snapshotRustDocProxy(value);
}

function isViewOf(
    value: object,
    handle: number,
    path: readonly (string | number)[]
): boolean {
    if (getRustDocHandle(value) !== handle) return false;
    const viewPath = getRustDocPath(value);
    return (
        viewPath?.length === path.length &&
        path.every((part, i) => viewPath[i] === part)
    );
}

/** Whether `next` says what is stored at `path`, given as `stored`. */
function isSameStoredValue(
    stored: unknown,
    next: unknown,
    handle: number,
    path: (string | number)[]
): boolean {
    if (stored === next) return true;
    if (
        typeof stored !== 'object' ||
        typeof next !== 'object' ||
        stored === null ||
        next === null
    )
        return false;
    // A new drawing holds views of the parts that weren’t edited.
    if (isViewOf(next, handle, path)) return true;
    if (Array.isArray(stored) !== Array.isArray(next)) return false;
    const sameAt = (key: string | number, a: unknown, b: unknown): boolean => {
        path.push(key);
        const isSame = isSameStoredValue(a, b, handle, path);
        path.pop();
        return isSame;
    };
    if (Array.isArray(stored)) {
        const other = next as unknown[];
        return (
            stored.length === other.length &&
            stored.every((item, i) => sameAt(i, item, other[i]))
        );
    }
    const a = stored as Record<string, unknown>;
    const b = next as Record<string, unknown>;
    let count = 0;
    for (const key of Object.keys(b)) {
        const value = b[key];
        if (value === undefined) continue;
        count += 1;
        if (!sameAt(key, a[key], value)) return false;
    }
    return Object.keys(a).length === count;
}

/** Write the entries of `next` that differ from the stored object. */
function writeChangedEntries(
    stored: Record<string, unknown>,
    next: Record<string, unknown>,
    sameEntry: (key: string) => boolean
): void {
    for (const key of Object.keys(stored)) {
        if (next[key] === undefined) delete stored[key];
    }
    for (const key of Object.keys(next)) {
        if (next[key] !== undefined && !sameEntry(key)) stored[key] = next[key];
    }
}

/**
 * Make the stored drawing `drawings[index]` equal `next`, writing only what
 * differs: a `format_specific` can take megabytes, and WebAssembly memory is
 * never given back, so an edit of a point must not send it through again.
 * It is compared, and written, entry by entry.
 */
export function writeStoredDrawing(
    drawings: unknown[],
    index: number,
    next: object
): void {
    const stored = drawings[index] as Record<string, unknown> | undefined;
    const handle = getRustDocHandle(stored);
    const path = getRustDocPath(stored);
    if (!stored || handle === null || path === null) {
        drawings[index] = next;
        return;
    }
    const backend = getRustDocBackend();
    const fields = next as Record<string, unknown>;
    writeChangedEntries(stored, fields, (key) => {
        const value = fields[key];
        const fieldPath = [...path, key];
        const cached = readCachedPlainAtPath(backend, handle, fieldPath);
        const storedValue = cached.hit ? cached.value : stored[key];
        if (key !== 'format_specific' || !storedValue || !value)
            return isSameStoredValue(storedValue, value, handle, fieldPath);
        if (isViewOf(value, handle, fieldPath)) return true;
        const storedEntries = storedValue as Record<string, unknown>;
        const entries = value as Record<string, unknown>;
        writeChangedEntries(storedEntries, entries, (entry) =>
            isSameStoredValue(storedEntries[entry], entries[entry], handle, [
                ...fieldPath,
                entry
            ])
        );
        return true;
    });
}

/**
 * Compute a drawing's canonical fingerprint directly in RustDocStore without
 * materializing full glyph/drawing JSON on the JS heap (CW-88).
 */
export function computeRustDocDrawingFingerprint(
    glyphsOrHandle: unknown,
    glyphName: string,
    drawingId: string
): string | null {
    const handle =
        typeof glyphsOrHandle === 'number'
            ? glyphsOrHandle
            : getRustDocHandle(glyphsOrHandle);
    if (handle === null) return null;
    const backend = getRustDocBackend();
    if (typeof backend.doc_compute_drawing_fingerprint !== 'function')
        return null;
    const fp = backend.doc_compute_drawing_fingerprint(
        handle,
        glyphName,
        drawingId
    );
    return typeof fp === 'string' && fp.length > 0 ? fp : null;
}

/**
 * Reorder / subset `glyphs` in place inside RustDocStore by existing slot
 * indices, avoiding full-font JS array serialization on `_syncAllGlyphsFromYDoc` (CW-100).
 */
export function reorderRustGlyphs(
    glyphsProxy: unknown,
    keepIndices: number[]
): boolean {
    const handle = getRustDocHandle(glyphsProxy);
    if (handle === null) return false;
    const backend = getRustDocBackend();
    if (typeof backend.doc_reorder_glyphs !== 'function') return false;
    const currentLen = backend.doc_glyph_count(handle);
    if (
        keepIndices.length === currentLen &&
        keepIndices.every((idx, i) => idx === i)
    ) {
        return true;
    }
    const prevRev = backend.doc_revision(handle);
    const res = backend.doc_reorder_glyphs(
        handle,
        Uint32Array.from(keepIndices)
    );
    if (res === 1) return true;
    if (res === 2 || (res as unknown) === true) {
        invalidateProxySubtree(handle, ['glyphs'], false);
        patchReadWindowAfterSubArrayMutation(backend, handle, prevRev, [
            'glyphs'
        ]);
        return true;
    }
    return false;
}

/**
 * Release heavy `format_specific` payloads on an existing glyph slot inside
 * RustDocStore prior to a large catch-up apply (CW-106).
 */
export function clearRustGlyphFormatSpecific(
    glyphsProxy: unknown,
    glyphIndex: number
): boolean {
    const handle = getRustDocHandle(glyphsProxy);
    if (handle === null || glyphIndex < 0) return false;
    const backend = getRustDocBackend();
    if (typeof backend.doc_clear_glyph_format_specific !== 'function')
        return false;
    const prevRev = backend.doc_revision(handle);
    const ok =
        backend.doc_clear_glyph_format_specific(handle, glyphIndex) === true;
    if (ok) {
        invalidateProxySubtree(handle, ['glyphs', glyphIndex], false);
        syncReadWindowAfterDirectGlyphWrite(handle, glyphIndex, prevRev);
    }
    return ok;
}

function writeValueAtPath(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[],
    value: unknown
): boolean {
    if (isCollabTraceOn() && (path.length === 0 || path[0] === 'features')) {
        recordCollabTrace('features-rustdoc-op', [], {
            op: 'writeValueAtPath',
            handle,
            path,
            valueKind:
                value === undefined
                    ? 'undefined'
                    : value === null
                      ? 'null'
                      : typeof value,
            caller: (new Error().stack || '').split('\n').slice(1, 5)
        });
    }
    const prevRev = backend.doc_revision(handle);
    const deleteAndPatch = (): boolean => {
        invalidateProxySubtree(handle, path, true);
        const ok = backend.doc_delete_path(handle, encodePath(path));
        if (ok)
            patchReadWindowAfterGlyphWrite(
                backend,
                handle,
                prevRev,
                path,
                undefined,
                true
            );
        return ok;
    };
    const resolveAxisPair = (
        axis: 'x' | 'y',
        next: number,
        getX: () => number,
        getY: () => number
    ): [number, number] => {
        const curX = axis === 'x' ? next : getX();
        const curY = axis === 'y' ? next : getY();
        return [Number.isNaN(curX) ? 0 : curX, Number.isNaN(curY) ? 0 : curY];
    };
    if (value === undefined) return deleteAndPatch();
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
        )
            ok = backend.doc_drawing_set_width(handle, path[1], path[3], value);
        else if (
            path.length === 5 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            path[4] === 'offset' &&
            typeof path[1] === 'number' &&
            typeof path[3] === 'number' &&
            typeof backend.doc_drawing_set_offset === 'function'
        )
            ok = backend.doc_drawing_set_offset(
                handle,
                path[1],
                path[3],
                value
            );
        else if (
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
            const [g, l, s, n] = [path[1], path[3], path[5], path[7]];
            const [x, y] = resolveAxisPair(
                path[8],
                value,
                () => backend.doc_node_get_x(handle, g, l, s, n),
                () => backend.doc_node_get_y(handle, g, l, s, n)
            );
            ok = backend.doc_node_set_xy(handle, g, l, s, n, x, y);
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
            const [g, l, a] = [path[1], path[3], path[5]];
            const [x, y] = resolveAxisPair(
                path[6],
                value,
                () => backend.doc_anchor_get_x!(handle, g, l, a),
                () => backend.doc_anchor_get_y!(handle, g, l, a)
            );
            ok = backend.doc_anchor_set_xy(handle, g, l, a, x, y);
        } else ok = backend.doc_set_f64(handle, encodePath(path), value);
        if (ok)
            patchReadWindowAfterGlyphWrite(
                backend,
                handle,
                prevRev,
                path,
                value,
                false
            );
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
        if (ok)
            patchReadWindowAfterGlyphWrite(
                backend,
                handle,
                prevRev,
                path,
                [value[0], value[1]],
                false
            );
        return ok;
    }
    const jsonVal = safeJsonStringify(value);
    if (jsonVal === undefined) return deleteAndPatch();
    if (value !== null && typeof value === 'object')
        invalidateProxySubtree(handle, path, true);
    const ok = backend.doc_set_path_json(handle, encodePath(path), jsonVal);
    if (ok)
        patchReadWindowAfterGlyphWrite(
            backend,
            handle,
            prevRev,
            path,
            value,
            false,
            jsonVal
        );
    return ok;
}

function getArrayLengthFast(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[]
): number {
    if (path.length === 1 && path[0] === 'glyphs')
        return backend.doc_glyph_count(handle);
    const cached = readCachedPlainAtPath(backend, handle, path);
    if (cached.hit)
        return Array.isArray(cached.value) ? cached.value.length : 0;
    return Math.max(0, backend.doc_array_len(handle, encodePath(path)));
}

/**
 * What the views of a document share: where the view reads and writes. The
 * traps are methods of the class, as closures of every view’s own would take
 * several times the memory of what a view holds.
 */
abstract class RustDocView {
    private json: string | null = null;
    private epoch = itemMoves.epoch;
    readonly birthEpoch = this.epoch;
    readonly birthPath: (string | number)[];
    /** Keeps the document open while a view of it is in use. */
    readonly lifetimeToken: object;
    constructor(
        readonly backend: RustDocBackend,
        readonly handle: number,
        public path: (string | number)[]
    ) {
        this.birthPath = path;
        this.lifetimeToken = getOrCreateLifetimeToken(handle);
    }
    pathJson(): string {
        return (this.json ??= encodePath(this.path));
    }
    /** Goes where its item went (see held-items.ts). */
    settle(): void {
        if (this.epoch === itemMoves.epoch) return;
        this.path = followPath(this.handle, this.path, this.epoch);
        this.epoch = itemMoves.epoch;
        this.json = null;
    }
}

class RustDocArrayView extends RustDocView implements ProxyHandler<unknown[]> {
    get(_t: unknown[], prop: string | symbol, receiver: unknown): unknown {
        if (prop === RUST_DOC_HANDLE) return this.handle;
        if (prop === RUST_DOC_BIRTH)
            return { path: this.birthPath, epoch: this.birthEpoch };
        this.settle();
        const { backend, handle } = this;
        if (prop === RUST_DOC_PATH) return this.path;
        if (prop === 'length')
            return getArrayLengthFast(backend, handle, this.path);
        if (prop === 'toJSON') {
            return () => {
                const cached = readCachedPlainAtPath(
                    backend,
                    handle,
                    this.path
                );
                if (cached.hit)
                    return clonePlainSnapshotValue(cached.value) ?? [];
                return (
                    parseJsonOrUndefined(
                        backend.doc_get_path_json(handle, this.pathJson())
                    ) ?? []
                );
            };
        }
        if (prop === Symbol.iterator) {
            const read = () => this.path;
            return function* () {
                const len = getArrayLengthFast(backend, handle, read());
                for (let i = 0; i < len; i++) {
                    yield readValueOrProxy(backend, handle, [...read(), i]);
                }
            };
        }
        if (prop === 'push') {
            return (...items: unknown[]) => {
                const prevRev = backend.doc_revision(handle);
                let newLen = getArrayLengthFast(backend, handle, this.path);
                for (const item of items) {
                    newLen = backend.doc_array_push_json(
                        handle,
                        this.pathJson(),
                        safeJsonStringify(item) ?? 'null'
                    );
                }
                const win = glyphReadWindows.get(handle);
                if (
                    win &&
                    win.rev === prevRev &&
                    this.path.length === 1 &&
                    this.path[0] === 'glyphs'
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
                    win.metaRev = getDocMetaRevision(backend, handle);
                } else {
                    patchReadWindowAfterSubArrayMutation(
                        backend,
                        handle,
                        prevRev,
                        this.path
                    );
                }
                return newLen;
            };
        }
        const mutateArrayAndSync = <T>(
            mutate: () => T,
            options?: {
                invalidatePath?: (string | number)[];
                includeSelf?: boolean;
                skipPatch?: boolean;
            }
        ): T => {
            const prevRev = backend.doc_revision(handle);
            invalidateProxySubtree(
                handle,
                options?.invalidatePath ?? this.path,
                options?.includeSelf ?? false
            );
            const result = mutate();
            if (!options?.skipPatch) {
                patchReadWindowAfterSubArrayMutation(
                    backend,
                    handle,
                    prevRev,
                    this.path
                );
            }
            return result;
        };
        if (prop === 'pop' || prop === 'shift') {
            const isPop = prop === 'pop';
            return () => {
                const len = getArrayLengthFast(backend, handle, this.path);
                if (len === 0) return undefined;
                const idx = isPop ? len - 1 : 0;
                return mutateArrayAndSync(
                    () =>
                        (
                            JSON.parse(
                                backend.doc_array_splice_json(
                                    handle,
                                    this.pathJson(),
                                    idx,
                                    1,
                                    '[]'
                                )
                            ) as unknown[]
                        )[0],
                    isPop
                        ? {
                              invalidatePath: [...this.path, idx],
                              includeSelf: true
                          }
                        : undefined
                );
            };
        }
        if (prop === 'unshift') {
            return (...items: unknown[]) =>
                mutateArrayAndSync(() => {
                    backend.doc_array_splice_json(
                        handle,
                        this.pathJson(),
                        0,
                        0,
                        JSON.stringify(items)
                    );
                    return getArrayLengthFast(backend, handle, this.path);
                });
        }
        if (prop === 'splice') {
            return (
                start: number,
                deleteCount?: number,
                ...items: unknown[]
            ) => {
                const len = getArrayLengthFast(backend, handle, this.path);
                const s =
                    start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
                const dc =
                    deleteCount === undefined
                        ? len - s
                        : Math.max(0, Math.min(deleteCount, len - s));
                const prevRev = backend.doc_revision(handle);
                const rawRemoved = mutateArrayAndSync(
                    () =>
                        backend.doc_array_splice_json(
                            handle,
                            this.pathJson(),
                            s,
                            dc,
                            JSON.stringify(items)
                        ),
                    { skipPatch: true }
                );
                syncReadWindowAfterSplice(
                    backend,
                    handle,
                    prevRev,
                    this.path,
                    s,
                    dc,
                    items
                );
                return JSON.parse(rawRemoved) as unknown[];
            };
        }
        if (prop === 'reverse' || prop === 'sort') {
            return (compareFn?: (a: unknown, b: unknown) => number) => {
                const materialized = (parseJsonOrUndefined(
                    backend.doc_get_path_json(handle, this.pathJson())
                ) ?? []) as unknown[];
                if (prop === 'reverse') materialized.reverse();
                else materialized.sort(compareFn);
                mutateArrayAndSync(() => {
                    backend.doc_set_path_json(
                        handle,
                        this.pathJson(),
                        JSON.stringify(materialized)
                    );
                });
                return receiver;
            };
        }
        const idx = isArrayIndexKey(prop);
        if (idx !== null) {
            const len = getArrayLengthFast(backend, handle, this.path);
            if (idx >= len) return undefined;
            return readValueOrProxy(backend, handle, [...this.path, idx]);
        }
        const protoVal = Reflect.get(Array.prototype, prop, receiver);
        if (typeof protoVal === 'function') return protoVal.bind(receiver);
        return protoVal;
    }
    set(_t: unknown[], prop: string | symbol, value: unknown): boolean {
        this.settle();
        const { backend, handle } = this;
        if (prop === 'length') {
            const targetLen = Math.max(0, Number(value) | 0);
            const curLen = getArrayLengthFast(backend, handle, this.path);
            if (targetLen < curLen) {
                const prevRev = backend.doc_revision(handle);
                invalidateProxySubtree(handle, this.path, false);
                if (typeof backend.doc_array_splice_discard === 'function')
                    backend.doc_array_splice_discard(
                        handle,
                        this.pathJson(),
                        targetLen,
                        curLen - targetLen,
                        '[]'
                    );
                else
                    backend.doc_array_splice_json(
                        handle,
                        this.pathJson(),
                        targetLen,
                        curLen - targetLen,
                        '[]'
                    );
                patchReadWindowAfterSubArrayMutation(
                    backend,
                    handle,
                    prevRev,
                    this.path
                );
            }
            return true;
        }
        const idx = isArrayIndexKey(prop);
        if (idx !== null) {
            writeValueAtPath(backend, handle, [...this.path, idx], value);
            return true;
        }
        return true;
    }
    has(_t: unknown[], prop: string | symbol): boolean {
        if (
            prop === 'length' ||
            prop === RUST_DOC_HANDLE ||
            prop === RUST_DOC_PATH
        )
            return true;
        this.settle();
        const { backend, handle } = this;
        const idx = isArrayIndexKey(prop);
        if (idx !== null)
            return idx < getArrayLengthFast(backend, handle, this.path);
        return prop in Array.prototype;
    }
    ownKeys(): string[] {
        this.settle();
        const { backend, handle } = this;
        const len = getArrayLengthFast(backend, handle, this.path);
        const keys: string[] = new Array(len + 1);
        for (let i = 0; i < len; i++) keys[i] = String(i);
        keys[len] = 'length';
        return keys;
    }
    getOwnPropertyDescriptor(
        _t: unknown[],
        prop: string | symbol
    ): PropertyDescriptor | undefined {
        this.settle();
        const { backend, handle } = this;
        if (prop === 'length') {
            return {
                value: getArrayLengthFast(backend, handle, this.path),
                writable: true,
                enumerable: false,
                configurable: false
            };
        }
        const idx = isArrayIndexKey(prop);
        if (
            idx !== null &&
            idx < getArrayLengthFast(backend, handle, this.path)
        ) {
            return {
                value: readValueOrProxy(backend, handle, [...this.path, idx]),
                writable: true,
                enumerable: true,
                configurable: true
            };
        }
        return undefined;
    }
}

class RustDocObjectView
    extends RustDocView
    implements ProxyHandler<Record<string, unknown>>
{
    get(_t: Record<string, unknown>, prop: string | symbol): unknown {
        if (prop === RUST_DOC_HANDLE) return this.handle;
        if (prop === RUST_DOC_BIRTH)
            return { path: this.birthPath, epoch: this.birthEpoch };
        this.settle();
        const { backend, handle } = this;
        if (prop === RUST_DOC_PATH) return this.path;
        if (prop === 'toJSON') {
            return () => {
                const cached = readCachedPlainAtPath(
                    backend,
                    handle,
                    this.path
                );
                if (cached.hit)
                    return clonePlainSnapshotValue(cached.value) ?? {};
                return (
                    parseJsonOrUndefined(
                        this.path.length === 0
                            ? backend.doc_to_json(handle)
                            : backend.doc_get_path_json(handle, this.pathJson())
                    ) ?? {}
                );
            };
        }
        if (typeof prop === 'symbol')
            return Reflect.get(Object.prototype, prop);
        if (
            prop === 'valueOf' ||
            prop === 'toString' ||
            prop === 'hasOwnProperty' ||
            prop === 'constructor'
        )
            return Reflect.get(Object.prototype, prop);
        return readValueOrProxy(backend, handle, [...this.path, prop]);
    }
    set(
        _t: Record<string, unknown>,
        prop: string | symbol,
        value: unknown
    ): boolean {
        this.settle();
        const { backend, handle } = this;
        if (typeof prop === 'symbol') return true;
        writeValueAtPath(backend, handle, [...this.path, prop], value);
        return true;
    }
    deleteProperty(
        _t: Record<string, unknown>,
        prop: string | symbol
    ): boolean {
        this.settle();
        const { backend, handle } = this;
        if (typeof prop === 'symbol') return true;
        const childPath = [...this.path, prop];
        if (
            isCollabTraceOn() &&
            (childPath.length === 0 || childPath[0] === 'features')
        ) {
            recordCollabTrace('features-rustdoc-op', [], {
                op: 'deleteProperty',
                handle,
                path: childPath,
                caller: (new Error().stack || '').split('\n').slice(1, 5)
            });
        }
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
    }
    has(_t: Record<string, unknown>, prop: string | symbol): boolean {
        if (prop === RUST_DOC_HANDLE || prop === RUST_DOC_PATH) return true;
        if (typeof prop === 'symbol') return false;
        this.settle();
        const { backend, handle } = this;
        const cached = readCachedPlainAtPath(backend, handle, this.path);
        if (cached.hit) {
            return (
                cached.value !== null &&
                cached.value !== undefined &&
                typeof cached.value === 'object' &&
                Object.prototype.hasOwnProperty.call(cached.value, prop)
            );
        }
        return backend.doc_has_path(handle, encodePath([...this.path, prop]));
    }
    ownKeys(): string[] {
        this.settle();
        const { backend, handle } = this;
        const cached = readCachedPlainAtPath(backend, handle, this.path);
        if (cached.hit) {
            return cached.value && typeof cached.value === 'object'
                ? Object.keys(cached.value as Record<string, unknown>)
                : [];
        }
        return JSON.parse(
            backend.doc_object_keys_json(handle, this.pathJson())
        ) as string[];
    }
    getOwnPropertyDescriptor(
        _t: Record<string, unknown>,
        prop: string | symbol
    ): PropertyDescriptor | undefined {
        this.settle();
        const { backend, handle } = this;
        if (typeof prop === 'symbol') return undefined;
        const cached = readCachedPlainAtPath(backend, handle, this.path);
        if (cached.hit) {
            if (
                !cached.value ||
                typeof cached.value !== 'object' ||
                !Object.prototype.hasOwnProperty.call(cached.value, prop)
            )
                return undefined;
            return {
                value: readValueOrProxy(backend, handle, [...this.path, prop]),
                writable: true,
                enumerable: true,
                configurable: true
            };
        }
        // A drawing isn’t cached whole, but its fields are, and the value
        // below reads them anyway; asking the document walks the outline.
        const childPath = [...this.path, prop];
        const field = readCachedPlainAtPath(backend, handle, childPath);
        if (
            field.hit
                ? field.value === undefined
                : !backend.doc_has_path(handle, encodePath(childPath))
        )
            return undefined;
        return {
            value: readValueOrProxy(backend, handle, childPath),
            writable: true,
            enumerable: true,
            configurable: true
        };
    }
}

/** The view of `path`, made once for as long as it is in use. */
function internedView<T extends object>(
    handle: number,
    path: (string | number)[],
    isArray: boolean,
    make: () => T
): T {
    const cacheKey = proxyCacheKey(path);
    const cached = getInternedProxy(handle, cacheKey, isArray);
    if (cached) return cached as T;
    const proxy = make();
    internProxy(handle, cacheKey, isArray, proxy);
    return proxy;
}

function createRustDocArrayProxy(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[]
): unknown[] {
    return internedView(
        handle,
        path,
        true,
        () => new Proxy([], new RustDocArrayView(backend, handle, path))
    );
}

function createRustDocObjectProxy(
    backend: RustDocBackend,
    handle: number,
    path: (string | number)[]
): Record<string, unknown> {
    return internedView(
        handle,
        path,
        false,
        () => new Proxy({}, new RustDocObjectView(backend, handle, path))
    );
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

export interface HydratedCloudGlyphBatchEntry {
    glyphId: string;
    storedName: string | null;
    syncRevision: string | null;
    isEmpty: boolean;
    ok: boolean;
}

/**
 * Batch cloud glyph hydration: sends all `(glyphId, yjsBytes)` shards into
 * `counterpunch-core` in one WASM call, decodes + validates drawing geometry
 * in Rust, upserts directly into `DOC_STORE[handle]`, aligns glyph order once,
 * and returns dormant shard metadata without allocating throwaway JS `Y.Doc`s.
 */
export function hydrateCloudGlyphsBatchInRust(
    handle: number,
    shards: ReadonlyArray<{ glyphId: string; bytes: Uint8Array }>,
    options?: { deferAlign?: boolean }
): HydratedCloudGlyphBatchEntry[] | null {
    const backend = getRustDocBackend() as unknown as {
        ydoc_hydrate_cloud_glyphs_batch?: (
            h: number,
            packed: Uint8Array
        ) => string;
        ydoc_hydrate_cloud_glyphs_batch_no_align?: (
            h: number,
            packed: Uint8Array
        ) => string;
    };
    const hydrateFn =
        options?.deferAlign &&
        typeof backend.ydoc_hydrate_cloud_glyphs_batch_no_align === 'function'
            ? backend.ydoc_hydrate_cloud_glyphs_batch_no_align
            : backend.ydoc_hydrate_cloud_glyphs_batch;
    if (typeof hydrateFn !== 'function') {
        return null;
    }
    const encoder = new TextEncoder();
    const encodedIds: Uint8Array[] = new Array(shards.length);
    let totalBytes = 4;
    for (let i = 0; i < shards.length; i++) {
        const idBytes = encoder.encode(shards[i]!.glyphId);
        encodedIds[i] = idBytes;
        totalBytes += 4 + idBytes.byteLength + 4 + shards[i]!.bytes.byteLength;
    }
    const packed = new Uint8Array(totalBytes);
    const view = new DataView(
        packed.buffer,
        packed.byteOffset,
        packed.byteLength
    );
    let offset = 0;
    view.setUint32(offset, shards.length, true);
    offset += 4;
    for (let i = 0; i < shards.length; i++) {
        const idBytes = encodedIds[i]!;
        const bytes = shards[i]!.bytes;
        view.setUint32(offset, idBytes.byteLength, true);
        offset += 4;
        packed.set(idBytes, offset);
        offset += idBytes.byteLength;
        view.setUint32(offset, bytes.byteLength, true);
        offset += 4;
        packed.set(bytes, offset);
        offset += bytes.byteLength;
    }
    const rawJson = hydrateFn(handle, packed);
    glyphReadWindows.delete(handle);
    return JSON.parse(rawJson) as HydratedCloudGlyphBatchEntry[];
}

export function alignRustDocGlyphsToGlyphOrder(handle: number): void {
    const backend = getRustDocBackend() as unknown as {
        doc_align_glyphs_to_glyph_order?: (h: number) => void;
    };
    if (typeof backend.doc_align_glyphs_to_glyph_order === 'function') {
        backend.doc_align_glyphs_to_glyph_order(handle);
        glyphReadWindows.delete(handle);
    }
}

export function encodeJsonMapUpdateV1InRust(
    rootMapName: string,
    entries: Record<string, unknown>
): Uint8Array | null {
    const backend = getRustDocBackend() as unknown as {
        yrs_encode_json_map_update_v1?: (
            mapName: string,
            json: string
        ) => Uint8Array;
    };
    if (typeof backend.yrs_encode_json_map_update_v1 !== 'function') {
        return null;
    }
    const raw = backend.yrs_encode_json_map_update_v1(
        rootMapName,
        JSON.stringify(entries)
    );
    return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}

export interface RustCloudOwnedAndDeps {
    glyphOrder: string[];
    glyphCatalog: Record<
        string,
        {
            glyphId: string;
            name: string;
            codepoints: number[];
            productionName?: string;
            latestGlyphRevision: string;
            exported?: boolean;
            deleted?: boolean;
            generation: number;
            componentIds?: string[];
        }
    >;
    codepointIndex: Record<string, string[]>;
    fontDeps: {
        edges: Record<
            string,
            Record<string, 'component' | 'metrics-key' | 'both'>
        >;
        sourceRevision: Record<string, string>;
    };
}

/**
 * Build cloud-owned catalog, codepoint index, glyph order, and font-deps in a
 * single Rust pass over `DOC_STORE[handle]` (mutating `doc.meta` in-place).
 * Returns `null` when the WASM export is unavailable so callers fall back to JS.
 */
export function buildCloudOwnedAndDepsInRust(
    handle: number
): RustCloudOwnedAndDeps | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_build_cloud_owned_and_deps !== 'function') {
        return null;
    }
    try {
        const raw = backend.doc_build_cloud_owned_and_deps(handle);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as RustCloudOwnedAndDeps;
        clearDocProxyCache(handle);
        return parsed;
    } catch {
        return null;
    }
}

/**
 * Build a canonical Room Layout 2 seed document set from `DOC_STORE[handle]`
 * via shared `counterpunch-core::ydoc::CloudRoomState::seed_from_font_json`.
 */
export function seedDocumentSetFromRustDocInRust(
    handle: number
): Array<{ documentId: string; bytes: Uint8Array }> | null {
    const backend = getRustDocBackend() as unknown as {
        ydoc_seed_document_set_from_rust_doc?: (h: number) => Uint8Array;
    };
    if (typeof backend.ydoc_seed_document_set_from_rust_doc !== 'function') {
        return null;
    }
    const packed = backend.ydoc_seed_document_set_from_rust_doc(handle);
    return decodeHydratedGlyphShardBatch(handle, packed).map(
        ({ glyphId: documentId, bytes }) => ({ documentId, bytes })
    );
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
    )
        return null;
    const packed = backend.ydoc_hydrate_local_glyphs_from_shared_worker(
        handle,
        JSON.stringify(pairs),
        clientIdBase
    );
    if (!packed || packed.byteLength < 4) return null;
    return decodeHydratedGlyphShardBatch(handle, packed);
}

/**
 * Recursively materialize any live `RustDocStore` Proxy inside `value` into a
 * plain structured-cloneable JS value while leaving binary buffers, typed
 * arrays, transferables, and plain objects untouched (zero allocation when no
 * proxies are present).
 */
export function unwrapRustDocProxiesForStructuredClone<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object')
        return value;
    if (getRustDocHandle(value) !== null) return snapshotRustDocProxy(value);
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
    )
        return value;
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
    if (proto !== Object.prototype && proto !== null) return value;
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

export type ParsedMetricsKey =
    | { kind: 'constant'; value: number; referencedGlyphNames: string[] }
    | {
          kind: 'automatic-offset';
          delta: number;
          referencedGlyphNames: string[];
      }
    | {
          kind: 'reference';
          glyphName: string | null;
          mirror: boolean;
          offsetY: number | null;
          operation: { operator: '+' | '-' | '*' | '/'; value: number } | null;
          referencedGlyphNames: string[];
      };

export type GlyphNameLookup =
    ReadonlySet<string> | ReadonlyMap<string, unknown> | readonly string[];

const METRICS_KEY_SUFFIX_OPERATORS = new Set(['@', '+', '-', '*', '/']);

export const isPlainNumericText = (value: string): boolean =>
    /^[+-]?\d+(?:\.\d+)?$/.test(value.trim());

export function matchGlyphNamePrefix(
    glyphNames: GlyphNameLookup,
    text: string
): { glyphName: string; rest: string } | null {
    if (!text) return null;
    const lookup: ReadonlySet<string> | ReadonlyMap<string, unknown> =
        Array.isArray(glyphNames)
            ? new Set(glyphNames)
            : (glyphNames as
                  ReadonlySet<string> | ReadonlyMap<string, unknown>);
    if (lookup.has(text)) return { glyphName: text, rest: '' };
    for (let i = text.length - 1; i > 0; i -= 1) {
        if (!METRICS_KEY_SUFFIX_OPERATORS.has(text[i])) continue;
        const candidate = text.slice(0, i);
        if (lookup.has(candidate))
            return { glyphName: candidate, rest: text.slice(i) };
    }
    return null;
}

export function parseMetricsKeyText(
    rawKey: string,
    glyphNames: GlyphNameLookup
): ParsedMetricsKey | { error: string } {
    const trimmed = rawKey.trim();
    if (!trimmed) return { error: 'Empty metrics key' };
    const names: readonly string[] = Array.isArray(glyphNames)
        ? glyphNames
        : Array.from(
              (
                  glyphNames as
                      ReadonlySet<string> | ReadonlyMap<string, unknown>
              ).keys()
          );
    const parsed = JSON.parse(
        getRustDocBackend().core_parse_metrics_key!(
            rawKey,
            JSON.stringify(names)
        )
    ) as ParsedMetricsKey | { error: string };
    if ('error' in parsed) {
        let body = trimmed.startsWith('==')
            ? trimmed.slice(2)
            : trimmed.startsWith('=')
              ? trimmed.slice(1)
              : trimmed;
        if (body.startsWith('|')) body = body.slice(1);
        if (body && !matchGlyphNamePrefix(glyphNames, body)) {
            return {
                error: `Unknown glyph reference in metrics key: ${rawKey}`
            };
        }
    }
    return parsed;
}
