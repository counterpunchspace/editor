// Web Worker for fontc WASM compilation with babelfont-rs
// Direct .babelfont JSON → TTF compilation (no file system)
// Consolidated worker supporting multiple message protocols

import * as wasmExports from '../wasm-dist/babelfont_fontc_web.js';
import init, {
    compile_cached_font,
    compile_cached_font_to_debug_hash,
    compile_cached_font_from_last_layout_closure,
    compile_debug_cached_font_from_last_layout_closure,
    compile_preview_cached_font_from_last_layout_closure,
    store_font,
    init_ydoc_from_state,
    apply_yjs_update,
    reset_ydoc_set,
    reset_ydoc_set_preserving_font_cache,
    seed_ydoc_document,
    unload_ydoc_documents,
    rebuild_caches_from_ydoc_set,
    merge_ydoc_set_into_font_cache,
    patch_seeded_glyph_shards_into_font_cache,
    apply_preview_layer_overlay,
    apply_shared_preview_layer_overlay,
    clear_preview_layer_overlay,
    set_preview_kerning_overlay,
    clear_preview_kerning_overlay,
    dump_layer_state_json,
    dump_worker_cache_state_json,
    get_cache_memory_stats,
    add_master_with_interpolated_layers_yjs,
    add_axis_with_master_copies_yjs,
    refine_layer_snapshots_yjs,
    remove_masters_yjs,
    get_debug_cached_font_bytes,
    inspect_debug_cached_font,
    list_debug_cached_font_children,
    prime_layout_closure_cache,
    prime_debug_layout_closure_cache,
    prime_preview_layout_closure_cache,
    adopt_preview_layout_closure_from_last,
    interpolate_glyph,
    reinterpolate_layer_yjs,
    reinterpolate_master_layers_yjs,
    open_font_file,
    open_font_file_sparse,
    get_glyphs_json_batch,
    get_glyphs_outlines,
    get_glyphs_overview_binary,
    set_debug_font_cache_max_bytes,
    validate_feature_source_with_full_filter_pipeline,
    set_compile_feature_overlay,
    filtered_boolean_fingerprints,
    boolean_op_paths,
    save_font_as_glyphs,
    save_cached_font_as_glyphs,
    save_cached_font_as_glyphs_with_version,
    export_cached_font_as_babelfont_json,
    save_font_source_entries,
    save_cached_font_source_entries,
    designspace_source_files,
    ufo_glyph_files_for_paths,
    yjs_ensure_core_has_glyphs_map,
    load_ufo_glyphs,
    set_shared_memory_unified_mode,
    sync_shared_font_on_worker,
    load_glyphspackage_glyphs,
    unread_source_files,
    designspace_glyph_files_for_paths,
    load_designspace_glyphs,
    version
} from '../wasm-dist/babelfont_fontc_web.js';
import {
    timelineMark,
    timelineSpanEnd,
    timelineSpanStart
} from './perf-timeline';
import {
    buildApplyYjsUpdateMetadataJson,
    sanitizeApplyYjsUpdateDrawingTargets,
    type ApplyYjsUpdateDrawingTarget
} from './apply-yjs-update-metadata';
// Keep the WASM import static so development rebuilds re-emit its worker chunk.
import { fingerprintFontJson } from './font-json-fingerprint';
import {
    adoptUniqueTransferableBytes,
    toTransferableArrayBuffer
} from './transferable-bytes';

type RustYjsBatchResult = {
    update?: Uint8Array;
    updates?: Array<{ documentId: string; update: Uint8Array }>;
    metadataJson?: string;
};

/**
 * Refuse a Rust batch result without its core packet or metadata. An edit
 * that came back without them is never passed on as an empty edit.
 */
function requireRustBatchResult(
    result: RustYjsBatchResult
): asserts result is RustYjsBatchResult & {
    update: Uint8Array;
    metadataJson: string;
} {
    if (!(result?.update instanceof Uint8Array)) {
        throw new Error('Rust batch returned no Yjs update.');
    }
    if (typeof result.metadataJson !== 'string' || !result.metadataJson) {
        throw new Error('Rust batch returned no metadata.');
    }
}

/** Parse a JSON result from Rust; a result that does not parse is an error. */
function parseRustResultJson<T>(resultJson: unknown, operation: string): T {
    if (typeof resultJson !== 'string') {
        throw new Error(`${operation} returned no JSON result.`);
    }
    return JSON.parse(resultJson) as T;
}

// Note: This is a Web Worker, cannot import Logger from main thread
// Using standard console.log with facility prefix

export type WasmInitState =
    | { kind: 'uninitialized' }
    | { kind: 'initializing'; promise: Promise<string> }
    | { kind: 'ready'; version: string };

export type PrimedClosure = {
    baseSubsetKey: string;
    closureGlyphCount: number;
};

export type WorkerPreviewOverlayState =
    | { kind: 'idle'; closure: PrimedClosure | null }
    | {
          kind: 'staged';
          lanes: 'drawing' | 'kerning' | 'both';
          closure: PrimedClosure | null;
      };

export function transitionWorkerPreviewOverlayState(
    current: WorkerPreviewOverlayState,
    action:
        | { type: 'stage'; lane: 'drawing' | 'kerning' }
        | { type: 'clear-lane'; lane: 'drawing' | 'kerning' }
        | { type: 'set-closure'; closure: PrimedClosure | null }
        | { type: 'reset' }
): WorkerPreviewOverlayState {
    switch (action.type) {
        case 'reset':
            return { kind: 'idle', closure: null };
        case 'set-closure':
            return { ...current, closure: action.closure };
        case 'stage':
            return {
                kind: 'staged',
                lanes:
                    current.kind === 'staged' && current.lanes !== action.lane
                        ? 'both'
                        : action.lane,
                closure: current.closure
            };
        case 'clear-lane':
            if (current.kind !== 'staged') {
                return current;
            }
            if (current.lanes === action.lane) {
                return { kind: 'idle', closure: current.closure };
            }
            if (current.lanes === 'both') {
                return {
                    kind: 'staged',
                    lanes: action.lane === 'drawing' ? 'kerning' : 'drawing',
                    closure: current.closure
                };
            }
            return current;
    }
}

type WorkerCacheState = {
    cachedBabelfontJsonFingerprint: string | null;
    mainClosure: PrimedClosure | null;
    previewOverlay: WorkerPreviewOverlayState;
    fontCacheEpoch: number;
    lastAppliedCompileFeatureOverlay: string | null;
};

let wasmInitState: WasmInitState = { kind: 'uninitialized' };
const workerCacheState: WorkerCacheState = {
    cachedBabelfontJsonFingerprint: null, // Compact fingerprint for storeFontJson dedup
    mainClosure: null,
    previewOverlay: { kind: 'idle', closure: null },
    fontCacheEpoch: 0,
    lastAppliedCompileFeatureOverlay: null
};
const PERF_TRACE_CONTEXT_GLOBAL_KEY = '__cpPerfTraceContext';
const PERF_TRACE_SUFFIX_GLOBAL_KEY = '__cpPerfTraceSuffix';
const MAX_DUMP_DRAWING_TARGETS = 256;

function hasStagedPreviewLane(lane: 'drawing' | 'kerning'): boolean {
    const state = workerCacheState.previewOverlay;
    return (
        state.kind === 'staged' &&
        (state.lanes === lane || state.lanes === 'both')
    );
}

function isWasmInitialized(): boolean {
    return wasmInitState.kind === 'ready';
}

function getPrimedClosure(isPreview: boolean): PrimedClosure | null {
    return isPreview
        ? workerCacheState.previewOverlay.closure
        : workerCacheState.mainClosure;
}

function setPrimedClosure(
    isPreview: boolean,
    baseSubsetKey: string,
    closureGlyphCount: number
): void {
    const entry: PrimedClosure = { baseSubsetKey, closureGlyphCount };
    if (isPreview) {
        workerCacheState.previewOverlay = transitionWorkerPreviewOverlayState(
            workerCacheState.previewOverlay,
            { type: 'set-closure', closure: entry }
        );
    } else {
        workerCacheState.mainClosure = entry;
    }
}

const SOURCE_WASM_OPS: Record<string, (...opArgs: string[]) => string> = {
    save_font_as_glyphs: (a) => save_font_as_glyphs(a),
    save_cached_font_as_glyphs: () => save_cached_font_as_glyphs(),
    save_cached_font_as_glyphs_with_version: (v) =>
        save_cached_font_as_glyphs_with_version(Number(v)),
    export_cached_font_as_babelfont_json: () =>
        export_cached_font_as_babelfont_json(),
    save_font_source_entries: (a, b, c) => save_font_source_entries(a, b, c),
    save_cached_font_source_entries: (a, b) =>
        save_cached_font_source_entries(a, b),
    designspace_source_files: (a) => designspace_source_files(a),
    ufo_glyph_files_for_paths: (a, b) => ufo_glyph_files_for_paths(a, b),
    load_ufo_glyphs: (a, b, c, d) => load_ufo_glyphs(a, b, c, d),
    load_glyphspackage_glyphs: (a, b) => load_glyphspackage_glyphs(a, b),
    designspace_glyph_files_for_paths: (a, b, c) =>
        designspace_glyph_files_for_paths(a, b, c),
    load_designspace_glyphs: (a, b, c, d) =>
        load_designspace_glyphs(a, b, c, d),
    unread_source_files: (a) => unread_source_files(a)
};

function resetPreviewOverlaySentinels(): void {
    workerCacheState.previewOverlay = transitionWorkerPreviewOverlayState(
        workerCacheState.previewOverlay,
        { type: 'reset' }
    );
}

function resetWorkerClosureSentinels(
    epochAction: 'bump' | 'zero' | 'keep'
): void {
    workerCacheState.cachedBabelfontJsonFingerprint = null;
    workerCacheState.mainClosure = null;
    resetPreviewOverlaySentinels();
    // Force the next compile to resynchronize Rust's COMPILE_FEATURE_OVERLAY,
    // because some reset paths (storeFontJson, seedYdoc with preserveLocalFont,
    // replaceYdocDocuments) do not call clear_font_cache() in Rust.
    workerCacheState.lastAppliedCompileFeatureOverlay = null;
    if (epochAction === 'bump') {
        workerCacheState.fontCacheEpoch += 1;
    } else if (epochAction === 'zero') {
        workerCacheState.fontCacheEpoch = 0;
    }
}

function applyDebugMemoryBudget(memoryBudgetBytes: unknown): void {
    if (
        typeof memoryBudgetBytes === 'number' &&
        Number.isFinite(memoryBudgetBytes) &&
        memoryBudgetBytes > 0
    ) {
        set_debug_font_cache_max_bytes(
            Math.max(1, Math.floor(memoryBudgetBytes))
        );
    }
}

function handleOpenFontMessage(
    data: {
        id?: unknown;
        filename?: string;
        contents?: string | Uint8Array;
        packageEntries?: Record<string, Uint8Array>;
        projectEntries?: Record<string, Uint8Array>;
        preserveWorkerCache?: boolean;
    },
    config: {
        messageType: 'openFont' | 'openFontSparse';
        wasmOpen: (filename: string, payload: string | Uint8Array) => string;
        resultField: 'babelfontJson' | 'envelopeJson';
        includePayloadDebug?: boolean;
    }
): void {
    const { id, filename, contents, packageEntries, projectEntries } = data;
    const entryMap = packageEntries || projectEntries;
    let payloadForDebug: string | null = null;

    if (!filename || (!contents && !entryMap)) {
        self.postMessage({
            id,
            type: config.messageType,
            error: 'Missing filename or input contents'
        });
        return;
    }

    const openFontSpanId = timelineSpanStart(
        `font.worker.${config.messageType}`
    );

    try {
        timelineMark(`font.worker.${config.messageType}.started`);

        const payload =
            entryMap && typeof entryMap === 'object'
                ? prepareOpenFontWasmInput(undefined, entryMap)
                : prepareOpenFontWasmInput(contents);

        if (config.includePayloadDebug) {
            payloadForDebug =
                typeof payload === 'string'
                    ? payload
                    : Array.from(payload.subarray(0, 32), (byte) =>
                          String.fromCharCode(byte)
                      ).join('');
        }

        const result = config.wasmOpen(filename, payload);

        // CW-255: Only reset worker caches/sentinels after parsing succeeds so
        // a failed openFont / openFontSparse never wipes the currently open
        // font's live FONT_CACHE / Y_DOC or closure sentinels.
        if (
            config.messageType === 'openFont' &&
            data.preserveWorkerCache !== true
        ) {
            reset_ydoc_set();
            resetWorkerClosureSentinels('bump');
        } else if (config.messageType === 'openFontSparse') {
            // Rust `open_font_file_sparse` already atomically called
            // `reset_ydoc_set()` + `install_native_font_cache(font)` on
            // success; do NOT call `reset_ydoc_set()` again here.
            resetWorkerClosureSentinels('bump');
        }

        self.postMessage({
            id,
            type: config.messageType,
            filename,
            [config.resultField]: result
        });
        timelineMark(`font.worker.${config.messageType}.success`);
    } catch (e: unknown) {
        timelineMark(`font.worker.${config.messageType}.failed`);
        if (config.includePayloadDebug) {
            console.error(`[Fontc Worker] Error opening font:`, e, {
                filename,
                hasContents: contents !== undefined,
                hasEntryMap: !!entryMap,
                payloadDebug: payloadForDebug
                    ? payloadDebugPrefix(payloadForDebug)
                    : 'payload-unavailable'
            });
        } else {
            console.error('[Fontc Worker] Error opening font (sparse):', e);
        }
        postTypedWorkerError(id, config.messageType, e);
    } finally {
        timelineSpanEnd(openFontSpanId);
    }
}

function handleDebugFontQuery(
    data: { id?: unknown; fontHash?: unknown; requestJson?: unknown },
    messageType: 'inspectDebugCachedFont' | 'listDebugCachedFontChildren',
    responseType: 'inspected' | 'listed',
    runQuery: (fontHash: string, requestJson: string) => string
): void {
    if (!requireInitialized(data.id)) {
        return;
    }

    const spanId = timelineSpanStart(`font.worker.${messageType}`);
    try {
        const fontHash = String(data.fontHash || '').trim();
        if (!fontHash) {
            throw new Error('fontHash is required.');
        }
        if (typeof data.requestJson !== 'string') {
            throw new Error('requestJson is required.');
        }

        const result = runQuery(fontHash, data.requestJson);
        self.postMessage({
            type: responseType,
            id: data.id,
            result,
            workerPostedAtMs: performance.timeOrigin + performance.now()
        });
        timelineMark(`font.worker.${messageType}.success`);
    } catch (error: unknown) {
        timelineMark(`font.worker.${messageType}.failed`);
        postWorkerError(data.id, error);
    } finally {
        timelineSpanEnd(spanId);
    }
}

function normalizeSeedDocumentBytes(
    documentId: string,
    state: Uint8Array | ArrayBufferLike
): Uint8Array {
    const raw = state instanceof Uint8Array ? state : new Uint8Array(state);
    return documentId === 'font-core'
        ? yjs_ensure_core_has_glyphs_map(raw)
        : raw;
}

function applyCompileFeatureOverlay(data: { featureOverlay?: unknown }): void {
    const text =
        typeof data.featureOverlay === 'string' ? data.featureOverlay : '';
    if (text === workerCacheState.lastAppliedCompileFeatureOverlay) {
        return;
    }
    set_compile_feature_overlay(text);
    workerCacheState.lastAppliedCompileFeatureOverlay = text;
}

function stagePreviewKerningOverlayInWorker(kerningOverlay: unknown): string {
    const entries = Array.isArray(kerningOverlay) ? kerningOverlay : [];
    const resultJson = set_preview_kerning_overlay(JSON.stringify(entries));
    parseRustResultJson<{ count?: number } | null>(
        resultJson,
        'set_preview_kerning_overlay'
    );
    workerCacheState.previewOverlay = transitionWorkerPreviewOverlayState(
        workerCacheState.previewOverlay,
        entries.length > 0
            ? { type: 'stage', lane: 'kerning' }
            : { type: 'clear-lane', lane: 'kerning' }
    );
    return resultJson;
}

function stagePreviewDrawingOverlayInWorker(overlay: {
    layerUpdates?: unknown;
    sharedPreviewTargets?: unknown;
    changedGlyphs?: unknown;
    nonGlyphChangeHints?: unknown;
    layerTargets?: unknown;
    invalidateLayoutClosure?: unknown;
}): { resultJson: string; skipped?: string } {
    const updateMetadataJson = JSON.stringify({
        changedGlyphs: Array.isArray(overlay.changedGlyphs)
            ? overlay.changedGlyphs
            : [],
        nonGlyphChangeHints: Array.isArray(overlay.nonGlyphChangeHints)
            ? overlay.nonGlyphChangeHints
            : [],
        layerTargets: Array.isArray(overlay.layerTargets)
            ? overlay.layerTargets
            : []
    });
    const layerUpdates = Array.isArray(overlay.layerUpdates)
        ? overlay.layerUpdates
        : [];
    const sharedPreviewTargets = Array.isArray(overlay.sharedPreviewTargets)
        ? overlay.sharedPreviewTargets
        : [];
    const useSharedTargets =
        sharedPreviewTargets.length > 0 && layerUpdates.length === 0;
    const resultJson = useSharedTargets
        ? apply_shared_preview_layer_overlay(
              JSON.stringify(sharedPreviewTargets),
              updateMetadataJson
          )
        : apply_preview_layer_overlay(
              JSON.stringify(layerUpdates),
              updateMetadataJson
          );
    const parsedResult = parseRustResultJson<{
        skipped?: string;
    } | null>(
        resultJson,
        useSharedTargets
            ? 'apply_shared_preview_layer_overlay'
            : 'apply_preview_layer_overlay'
    );
    const wasSkipped = parsedResult?.skipped != null;
    if (!wasSkipped) {
        workerCacheState.previewOverlay = transitionWorkerPreviewOverlayState(
            workerCacheState.previewOverlay,
            layerUpdates.length > 0 || sharedPreviewTargets.length > 0
                ? { type: 'stage', lane: 'drawing' }
                : { type: 'clear-lane', lane: 'drawing' }
        );
        if (overlay.invalidateLayoutClosure !== false) {
            workerCacheState.previewOverlay =
                transitionWorkerPreviewOverlayState(
                    workerCacheState.previewOverlay,
                    { type: 'set-closure', closure: null }
                );
        }
    }
    return {
        resultJson,
        skipped: wasSkipped ? parsedResult!.skipped : undefined
    };
}

function handleRustYjsBatchMessage(
    messageType: string,
    id: unknown,
    runBatch: () => RustYjsBatchResult
): void {
    const spanId = timelineSpanStart(`font.worker.${messageType}`);
    try {
        timelineMark(`font.worker.${messageType}.started`);
        const result = runBatch();
        requireRustBatchResult(result);
        const transferList: Transferable[] = [];
        const seenBuffers = new Set<Transferable>();
        const adoptForTransfer = (bytes: Uint8Array): Uint8Array =>
            adoptUniqueTransferableBytes(bytes, seenBuffers, transferList);
        const update = adoptForTransfer(result.update);
        const updates = Array.isArray(result.updates)
            ? result.updates.map((entry) =>
                  entry.update instanceof Uint8Array
                      ? { ...entry, update: adoptForTransfer(entry.update) }
                      : entry
              )
            : result.updates;
        const payload = {
            id,
            type: messageType,
            success: true,
            update,
            updates,
            metadataJson: result.metadataJson
        };
        if (transferList.length > 0) {
            (
                self as unknown as {
                    postMessage: (
                        message: unknown,
                        transfer: Transferable[]
                    ) => void;
                }
            ).postMessage(payload, transferList);
        } else {
            self.postMessage(payload);
        }
        timelineMark(`font.worker.${messageType}.success`);
    } catch (e: unknown) {
        timelineMark(`font.worker.${messageType}.failed`);
        console.error(`[Fontc Worker] ${messageType} error:`, e);
        self.postMessage({
            id,
            type: messageType,
            success: false,
            error: String(e)
        });
    } finally {
        timelineSpanEnd(spanId);
    }
}

type TimelineTraceContext = {
    process?: string;
    traceId?: string;
    parentSpanId?: string;
    requestId?: string;
    fontRevisionKey?: string;
};

type DumpLayerTarget = ApplyYjsUpdateDrawingTarget;

function payloadDebugPrefix(payload: string): string {
    const snippet = payload.slice(0, 32).replace(/\n/g, '\\n');
    const byteCodes = Array.from(payload.slice(0, 16), (ch) =>
        ch.charCodeAt(0).toString(16).padStart(2, '0')
    ).join(' ');
    return `len=${payload.length} prefix="${snippet}" codes=${byteCodes}`;
}

function normalizeTraceContext(
    rawContext: unknown,
    messageType: string,
    requestId: unknown
): TimelineTraceContext {
    const candidate =
        rawContext && typeof rawContext === 'object'
            ? (rawContext as Record<string, unknown>)
            : {};
    const fallbackRequestId =
        requestId === undefined || requestId === null
            ? 'no-id'
            : String(requestId);

    return {
        process:
            typeof candidate.process === 'string'
                ? candidate.process
                : undefined,
        traceId:
            typeof candidate.traceId === 'string' && candidate.traceId.length
                ? candidate.traceId
                : `${messageType}-${fallbackRequestId}`,
        parentSpanId:
            typeof candidate.parentSpanId === 'string'
                ? candidate.parentSpanId
                : undefined,
        requestId:
            typeof candidate.requestId === 'string'
                ? candidate.requestId
                : fallbackRequestId,
        fontRevisionKey:
            typeof candidate.fontRevisionKey === 'string'
                ? candidate.fontRevisionKey
                : undefined
    };
}

function withProcess(
    context: TimelineTraceContext,
    processName: string,
    parentSpanId?: string
): TimelineTraceContext {
    return {
        ...context,
        process: processName,
        parentSpanId: parentSpanId ?? context.parentSpanId
    };
}

function sanitizeTracePart(value: unknown): string {
    if (typeof value !== 'string') {
        return '';
    }
    return value.trim().replace(/[|=:# \t\n\r]/g, '_');
}

function formatPerfTraceSuffix(context: TimelineTraceContext): string {
    const parts: string[] = [];
    const proc = sanitizeTracePart(context.process);
    if (proc) parts.push(`proc=${proc}`);
    const trace = sanitizeTracePart(context.traceId);
    if (trace) parts.push(`trace=${trace}`);
    const parent = sanitizeTracePart(context.parentSpanId);
    if (parent) parts.push(`parent=${parent}`);
    const req = sanitizeTracePart(context.requestId);
    if (req) parts.push(`req=${req}`);
    const rev = sanitizeTracePart(context.fontRevisionKey);
    if (rev) parts.push(`rev=${rev}`);
    return parts.length > 0 ? `|${parts.join('|')}` : '';
}

function setWasmPerfTraceContext(context: TimelineTraceContext | null): void {
    try {
        const g = globalThis as Record<string, unknown>;
        if (context) {
            g[PERF_TRACE_CONTEXT_GLOBAL_KEY] = context;
            g[PERF_TRACE_SUFFIX_GLOBAL_KEY] = formatPerfTraceSuffix(context);
            return;
        }
        delete g[PERF_TRACE_CONTEXT_GLOBAL_KEY];
        delete g[PERF_TRACE_SUFFIX_GLOBAL_KEY];
    } catch {
        // Best-effort tracing only
    }
}

function normalizeWorkerError(error: unknown): {
    message: string;
    payload?: unknown;
    stack?: string;
} {
    if (error instanceof Error) {
        return {
            message: error.message || error.toString(),
            stack: error.stack
        };
    }

    if (typeof error === 'string') {
        return { message: error };
    }

    if (error && typeof error === 'object') {
        const errObject = error as Record<string, unknown>;
        const objectMessage =
            typeof errObject.message === 'string' ? errObject.message : null;

        return {
            message:
                objectMessage ||
                (() => {
                    try {
                        return JSON.stringify(errObject);
                    } catch {
                        return String(error);
                    }
                })(),
            payload: error
        };
    }

    return {
        message: String(error)
    };
}

function postWorkerError(id: unknown, error: unknown): void {
    const normalizedError = normalizeWorkerError(error);
    self.postMessage({
        type: 'error',
        id,
        error: normalizedError.message,
        errorPayload: normalizedError.payload,
        stack: normalizedError.stack
    });
}

function postTypedWorkerError(
    id: unknown,
    type: string,
    error: unknown,
    extra?: Record<string, unknown>
): void {
    const normalizedError = normalizeWorkerError(error);
    self.postMessage({
        id,
        type,
        ...(extra || {}),
        error: normalizedError.message
    });
}

function requireInitialized(id: unknown): boolean {
    if (isWasmInitialized()) {
        return true;
    }
    self.postMessage({
        type: 'error',
        id,
        error: 'Worker not initialized'
    });
    return false;
}

/**
 * Convert worker `openFont` input into a WASM `open_font_file` payload.
 * Byte sources stay `Uint8Array` (copied once inside WASM). Entry maps stay
 * a JSON string of UTF-8 file texts. Conversion does not `store_font`.
 */
export function prepareOpenFontWasmInput(
    contents: string | Uint8Array | undefined,
    entryMap?: Record<string, Uint8Array | string>
): string | Uint8Array {
    if (entryMap && typeof entryMap === 'object') {
        const utf8Decoder = new TextDecoder('utf-8');
        const stringEntries: Record<string, string> = {};

        for (const [relativePath, fileContents] of Object.entries(entryMap)) {
            if (fileContents instanceof Uint8Array) {
                stringEntries[relativePath] = utf8Decoder.decode(fileContents);
            } else if (typeof fileContents === 'string') {
                stringEntries[relativePath] = fileContents;
            } else {
                throw new Error(
                    `Invalid project entry type at ${relativePath}`
                );
            }
        }
        return JSON.stringify(stringEntries);
    }

    if (typeof contents === 'string' || contents instanceof Uint8Array) {
        return contents;
    }

    throw new Error(`Expected Uint8Array|string, got ${typeof contents}`);
}

/** Serialize an optional location map to canonical key-sorted JSON without crashing on null/undefined. */
export function serializeLocationJson(location: unknown): string {
    if (!location || typeof location !== 'object' || Array.isArray(location)) {
        return '{}';
    }
    const keys = Object.keys(location).sort();
    if (keys.length === 0) {
        return '{}';
    }
    const sorted: Record<string, unknown> = {};
    const record = location as Record<string, unknown>;
    for (const key of keys) {
        sorted[key] = record[key];
    }
    return JSON.stringify(sorted);
}

function postCompiledResult(
    payload: {
        id: number;
        time_taken: number;
        filename?: string;
        fontRevisionKey?: string;
        fontHash?: string;
        closureGlyphCount?: number;
        compileSource?: string;
        workerPostedAtMs?: number;
    },
    bytes: Uint8Array
) {
    const transferSpanId = timelineSpanStart(
        'font.worker.compiledResult.transfer',
        { byteLength: bytes.byteLength }
    );
    const prepareSpanId = timelineSpanStart(
        'font.worker.compiledResult.prepareTransferBuffer'
    );
    const resultBuffer = toTransferableArrayBuffer(bytes);
    timelineSpanEnd(prepareSpanId);

    const postMessageSpanId = timelineSpanStart(
        'font.worker.compiledResult.postMessage'
    );
    (
        self as unknown as {
            postMessage: (message: unknown, transfer: Transferable[]) => void;
        }
    ).postMessage(
        {
            type: 'compiled',
            ...payload,
            workerPostedAtMs:
                payload.workerPostedAtMs ??
                performance.timeOrigin + performance.now(),
            result: resultBuffer
        },
        [resultBuffer]
    );
    timelineSpanEnd(postMessageSpanId);
    timelineSpanEnd(transferSpanId);
}

function postFontHashResult(payload: {
    id: number;
    time_taken: number;
    filename?: string;
    fontHash: string;
}) {
    self.postMessage({
        type: 'compiled',
        ...payload,
        workerPostedAtMs: performance.timeOrigin + performance.now()
    });
}

const MISSING_PRIMED_LAYOUT_CLOSURE_RE =
    /(?:No primed (?:preview |debug )?layout closure|Primed (?:preview |debug )?layout closure key not found in cache)/;

export function isMissingPrimedLayoutClosureError(error: unknown): boolean {
    const message =
        error instanceof Error
            ? error.message
            : typeof error === 'string'
              ? error
              : error && typeof error === 'object' && 'message' in error
                ? String((error as { message?: unknown }).message || '')
                : '';
    return MISSING_PRIMED_LAYOUT_CLOSURE_RE.test(message);
}

export function shouldReprimeMissingLayoutClosure(
    error: unknown,
    baseSubsetGlyphs: unknown
): boolean {
    return (
        isMissingPrimedLayoutClosureError(error) &&
        Array.isArray(baseSubsetGlyphs)
    );
}

export function compileFromLastLayoutClosureWithReprime<T = Uint8Array>(
    options: Record<string, unknown>,
    effectiveSubsetKey: string,
    baseSubsetGlyphs: string[] | null,
    compileFromLastClosure: (options: Record<string, unknown>) => T,
    primeLayoutClosure: (subsetKey: string, subsetGlyphsJson: string) => number,
    onReprime?: (closureGlyphCount: number) => void
): T {
    try {
        return compileFromLastClosure(options);
    } catch (error) {
        if (!shouldReprimeMissingLayoutClosure(error, baseSubsetGlyphs)) {
            throw error;
        }

        const closureGlyphCount = primeLayoutClosure(
            effectiveSubsetKey,
            JSON.stringify(baseSubsetGlyphs)
        );
        onReprime?.(closureGlyphCount);
        return compileFromLastClosure(options);
    }
}

/**
 * Build the JSON metadata payload for `apply_yjs_update`.
 * Kept as a pure helper so Jest can assert the worker forwards rename
 * identity records instead of silently dropping them.
 */
export { buildApplyYjsUpdateMetadataJson } from './apply-yjs-update-metadata';

export function sanitizeDumpLayerTargets(
    drawingTargets: unknown,
    maxTargets = MAX_DUMP_DRAWING_TARGETS
): DumpLayerTarget[] {
    return sanitizeApplyYjsUpdateDrawingTargets(
        drawingTargets,
        maxTargets,
        'dumpDrawingState'
    );
}

async function initializeWasm(
    traceContext?: TimelineTraceContext,
    sharedInit?: {
        module?: WebAssembly.Module;
        memory?: WebAssembly.Memory;
    }
) {
    if (wasmInitState.kind === 'ready') {
        return wasmInitState.version;
    }
    if (wasmInitState.kind === 'initializing') {
        return wasmInitState.promise;
    }

    let resolveRun!: (ver: string) => void;
    let rejectRun!: (err: unknown) => void;
    const promise = new Promise<string>((resolve, reject) => {
        resolveRun = resolve;
        rejectRun = reject;
    });
    // Avoid unhandled rejection when no second caller joins the initializing promise.
    promise.catch(() => undefined);
    wasmInitState = { kind: 'initializing', promise };

    const initSpanId = timelineSpanStart(
        'font.worker.initializeWasm',
        undefined,
        traceContext
    );
    try {
        timelineMark(
            'font.worker.initializeWasm.started',
            withProcess(traceContext || {}, 'worker', initSpanId)
        );
        // Check if SharedArrayBuffer is available
        if (typeof SharedArrayBuffer === 'undefined') {
            throw new Error(
                'SharedArrayBuffer is not available. Make sure the page is served with proper CORS headers:\n' +
                    'Cross-Origin-Embedder-Policy: require-corp\n' +
                    'Cross-Origin-Opener-Policy: same-origin'
            );
        }

        const workerInitStartMs = performance.now();
        let initPath = 'cold-fetch';
        if (sharedInit?.module && sharedInit?.memory) {
            initPath = 'shared-module+memory';
            await init({
                module_or_path: sharedInit.module,
                memory: sharedInit.memory
            });
            if (typeof set_shared_memory_unified_mode === 'function') {
                set_shared_memory_unified_mode(true);
            }
        } else if (sharedInit?.memory) {
            initPath = 'shared-memory-only';
            await init({ memory: sharedInit.memory });
            if (typeof set_shared_memory_unified_mode === 'function') {
                set_shared_memory_unified_mode(true);
            }
        } else if (sharedInit?.module) {
            initPath = 'shared-module-only';
            await init({ module_or_path: sharedInit.module });
        } else {
            await init();
        }
        console.log(
            `[WASM] fontc-worker initialized in ${(performance.now() - workerInitStartMs).toFixed(1)}ms (path=${initPath})`
        );

        // NOTE: initThreadPool causes Memory cloning errors in some browsers (Brave, etc.)
        // Skip it - fontc will run single-threaded but still works
        // await initThreadPool(1);

        const ver = version();
        wasmInitState = { kind: 'ready', version: ver };
        timelineMark(
            'font.worker.initializeWasm.ready',
            withProcess(traceContext || {}, 'worker', initSpanId)
        );

        resolveRun(ver);
        return ver;
    } catch (error: any) {
        wasmInitState = { kind: 'uninitialized' };
        timelineMark(
            'font.worker.initializeWasm.failed',
            withProcess(traceContext || {}, 'worker', initSpanId)
        );
        console.error('[Fontc Worker] Initialization error:', error);
        rejectRun(error);
        throw error;
    } finally {
        timelineSpanEnd(initSpanId);
    }
}

export type WorkerDispatchState =
    | { kind: 'idle' }
    | { kind: 'running-sync' }
    | { kind: 'queued'; tail: Promise<void> };

let workerDispatchState: WorkerDispatchState = { kind: 'idle' };

export function getWorkerDispatchState(): Readonly<WorkerDispatchState> {
    return Object.freeze({ ...workerDispatchState });
}

type WorkerMessageContext = {
    data: any;
    messageType: string;
    messageTraceContext: TimelineTraceContext;
    messageSpanId: string;
};

type WorkerMessageHandler = (ctx: WorkerMessageContext) => Promise<void> | void;

/**
 * Shared handler wrapper owning timeline spans, `.started`/`.success`/`.failed`
 * marks, optional `requireInitialized`, and normalized worker error posting.
 * Stays synchronous (returning `void`) when `body` is synchronous so `CW-92`'s
 * zero-microtask fast path is preserved.
 */
function runWorkerHandler(
    ctx: WorkerMessageContext,
    config: {
        spanName?: string;
        requireInit?: boolean;
        initWasm?: boolean;
        errorMode: 'worker' | 'typed';
        errorExtra?: Record<string, unknown>;
        errorLogLabel?: string;
        markStarted?: boolean;
        markSuccess?: boolean;
        withTraceOnSpan?: boolean;
        onErrorBeforePost?: () => void;
        suppressErrorLog?: (errorText: string) => boolean;
    },
    body: (spanId: string | null) => Promise<void> | void
): Promise<void> | void {
    const { data, messageType, messageTraceContext, messageSpanId } = ctx;
    if (config.requireInit && !requireInitialized(data.id)) {
        return;
    }

    const spanId = config.spanName
        ? config.withTraceOnSpan
            ? timelineSpanStart(
                  config.spanName,
                  undefined,
                  withProcess(messageTraceContext, 'worker', messageSpanId)
              )
            : timelineSpanStart(config.spanName)
        : null;
    const markMeta =
        config.spanName && config.withTraceOnSpan && spanId !== null
            ? withProcess(messageTraceContext, 'worker', spanId)
            : undefined;

    const onSuccess = () => {
        if (config.spanName && config.markSuccess !== false) {
            timelineMark(`${config.spanName}.success`, markMeta);
        }
    };
    const onError = (error: unknown) => {
        if (config.spanName) {
            timelineMark(`${config.spanName}.failed`, markMeta);
        }
        config.onErrorBeforePost?.();
        const logLabel =
            config.errorLogLabel ??
            (config.initWasm ? `${messageType} error` : undefined);
        if (logLabel) {
            const msg = normalizeWorkerError(error).message;
            if (!config.suppressErrorLog || !config.suppressErrorLog(msg)) {
                console.error(`[Fontc Worker] ${logLabel}:`, error);
            }
        }
        if (config.errorMode === 'worker') {
            postWorkerError(data.id, error);
        } else {
            postTypedWorkerError(
                data.id,
                messageType,
                error,
                config.errorExtra
            );
        }
    };
    const endSpan = spanId !== null ? () => timelineSpanEnd(spanId) : undefined;

    if (config.spanName && config.markStarted) {
        timelineMark(`${config.spanName}.started`, markMeta);
    }
    if (config.initWasm) {
        return runWithWasmInitialized(
            () => {
                body(spanId);
                onSuccess();
            },
            onError,
            endSpan
        );
    }

    try {
        const maybePromise = body(spanId);
        if (
            maybePromise &&
            typeof (maybePromise as Promise<void>).then === 'function'
        ) {
            return (maybePromise as Promise<void>)
                .then(onSuccess, onError)
                .finally(() => {
                    endSpan?.();
                });
        }
        onSuccess();
        endSpan?.();
    } catch (error: unknown) {
        onError(error);
        endSpan?.();
    }
}

type TypedWorkerHandlerOptions = {
    spanName?: string | null;
    initWasm?: boolean;
    errorExtra?:
        Record<string, unknown> | ((data: any) => Record<string, unknown>);
    errorLogLabel?: string | ((data: any) => string);
    markStarted?: boolean;
    onErrorBeforePost?: () => void;
    suppressErrorLog?: (errorText: string) => boolean;
};

const suppressNoFontLoadedError = (msg: string): boolean =>
    msg.includes('No font loaded');

function compileWorkerHandler(
    type: string,
    handler: (data: any) => void
): WorkerMessageHandler {
    const spanName = `font.worker.${type}`;
    return (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName,
                requireInit: true,
                errorMode: 'worker'
            },
            () => handler(ctx.data)
        );
}

function typedWorkerHandler(
    type: string,
    handler: (data: any) => Record<string, unknown> | void,
    opts: TypedWorkerHandlerOptions = {}
): WorkerMessageHandler {
    const spanName =
        opts.spanName === null
            ? undefined
            : (opts.spanName ??
              (opts.initWasm ? undefined : `font.worker.${type}`));
    return (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName,
                initWasm: opts.initWasm,
                errorMode: 'typed',
                errorExtra:
                    typeof opts.errorExtra === 'function'
                        ? opts.errorExtra(ctx.data)
                        : opts.errorExtra,
                errorLogLabel:
                    typeof opts.errorLogLabel === 'function'
                        ? opts.errorLogLabel(ctx.data)
                        : (opts.errorLogLabel ??
                          (opts.initWasm ? undefined : `${type} error`)),
                markStarted: opts.markStarted,
                onErrorBeforePost: opts.onErrorBeforePost,
                suppressErrorLog: opts.suppressErrorLog
            },
            () => {
                const payload = handler(ctx.data);
                if (payload !== undefined) {
                    self.postMessage({ id: ctx.data.id, type, ...payload });
                }
            }
        );
}

async function handleInitMessage(ctx: WorkerMessageContext): Promise<void> {
    const { messageTraceContext, messageSpanId } = ctx;
    try {
        const ver: string = await initializeWasm(
            withProcess(messageTraceContext, 'worker', messageSpanId),
            {
                module: ctx.data?.module,
                memory: ctx.data?.memory
            }
        );
        timelineMark('font.worker.init.success', {
            ...messageTraceContext,
            process: 'worker',
            parentSpanId: messageSpanId
        });
        self.postMessage({ type: 'ready', version: ver });
    } catch (error: unknown) {
        timelineMark('font.worker.init.failed', {
            ...messageTraceContext,
            process: 'worker',
            parentSpanId: messageSpanId
        });
        const normalizedError = normalizeWorkerError(error);
        self.postMessage({
            type: 'error',
            error: normalizedError.message,
            errorPayload: normalizedError.payload,
            stack: normalizedError.stack
        });
    }
}

function handleCompileEditingCachedMessage(ctx: WorkerMessageContext): void {
    const { data, messageTraceContext, messageSpanId } = ctx;
    if (!requireInitialized(data.id)) {
        return;
    }

    const isFusedPreview = data.type === 'previewOverlayAndCompile';
    const compilePayload = isFusedPreview
        ? {
              ...(data.compileRequest || {}),
              id: data.id,
              _usePreviewDrawingOverlay: true
          }
        : data;
    const compileEditingSpanId = timelineSpanStart(
        'font.worker.compileEditingCached',
        undefined,
        withProcess(messageTraceContext, 'worker', messageSpanId)
    );

    let stagedCompileFilterOverlayInTurn = false;
    try {
        const kerningOverlay = Array.isArray(data.kerningOverlay)
            ? data.kerningOverlay
            : Array.isArray(data.overlayLayers?.kerningUpdates)
              ? data.overlayLayers.kerningUpdates
              : null;
        if (isFusedPreview) {
            if (kerningOverlay) {
                stagePreviewKerningOverlayInWorker(kerningOverlay);
            } else if (hasStagedPreviewLane('kerning')) {
                clear_preview_kerning_overlay();
                workerCacheState.previewOverlay =
                    transitionWorkerPreviewOverlayState(
                        workerCacheState.previewOverlay,
                        { type: 'clear-lane', lane: 'kerning' }
                    );
            }

            if (
                data.overlayLayers &&
                ((Array.isArray(data.overlayLayers.layerUpdates) &&
                    data.overlayLayers.layerUpdates.length > 0) ||
                    (Array.isArray(data.overlayLayers.sharedPreviewTargets) &&
                        data.overlayLayers.sharedPreviewTargets.length > 0))
            ) {
                stagePreviewDrawingOverlayInWorker(data.overlayLayers);
            } else if (hasStagedPreviewLane('drawing')) {
                // Clear only the drawing overlay lane so a kerning-only
                // fused preview never inherits stale layer overrides
                // while preserving PREVIEW_KERNING_OVERLAY. Skip the
                // WASM round-trip when no drawing overlay is staged.
                stagePreviewDrawingOverlayInWorker({
                    layerUpdates: [],
                    changedGlyphs: [],
                    nonGlyphChangeHints: [],
                    layerTargets: [],
                    invalidateLayoutClosure: false
                });
            }
        } else if (
            compilePayload.compileFilterOverlay &&
            Array.isArray(compilePayload.compileFilterOverlay.layerUpdates) &&
            compilePayload.compileFilterOverlay.layerUpdates.length > 0
        ) {
            // Fused compile-filter drawing overlay: stage synchronously before
            // the authoritative compile and clear in `finally` inside the same
            // worker turn so a live drag starting concurrently cannot be wiped.
            stagePreviewDrawingOverlayInWorker(
                compilePayload.compileFilterOverlay
            );
            stagedCompileFilterOverlayInTurn = true;
        }

        timelineMark(
            'font.worker.compileEditingCached.started',
            withProcess(messageTraceContext, 'worker', compileEditingSpanId)
        );
        const startTime = performance.now();
        const {
            id,
            options,
            subsetGlyphs,
            subsetKey,
            layoutClosureKey,
            fontRevisionKey,
            _compileSource
        } = compilePayload;
        const _usePreviewDrawingOverlay = Boolean(
            compilePayload._usePreviewDrawingOverlay ??
            compilePayload._usePreviewLayerOverlay
        );

        if (compilePayload.babelfontJson !== '__incremental_drawing__') {
            throw new Error(
                'compileEditingCached requires the incremental Yjs worker cache; full babelfont JSON fallback is disabled'
            );
        }

        const revisionKey = String(fontRevisionKey ?? 'unknown');
        const incomingSubsetKey =
            typeof subsetKey === 'string' ? subsetKey : '';
        const incomingLayoutClosureKey =
            typeof layoutClosureKey === 'string'
                ? layoutClosureKey
                : incomingSubsetKey;
        const effectiveSubsetKey = `${workerCacheState.fontCacheEpoch}:${incomingLayoutClosureKey}`;
        const baseSubsetGlyphs = Array.isArray(subsetGlyphs)
            ? subsetGlyphs
            : null;

        applyCompileFeatureOverlay(compilePayload);

        if (_compileSource === 'feature-code') {
            const validateFeaturesSpanId = timelineSpanStart(
                'font.worker.compileEditingCached.validateFeatureSource'
            );
            try {
                validate_feature_source_with_full_filter_pipeline(
                    options || {}
                );
                timelineMark(
                    'font.worker.compileEditingCached.validateFeatureSource.valid',
                    {
                        parentSpanId: validateFeaturesSpanId
                    }
                );
            } finally {
                timelineSpanEnd(validateFeaturesSpanId);
            }
        }

        const primeClosureSpanId = timelineSpanStart(
            'font.worker.compileEditingCached.primeLayoutClosure'
        );
        try {
            const currentClosure = getPrimedClosure(_usePreviewDrawingOverlay);
            const currentCachedBaseSubsetKey =
                currentClosure?.baseSubsetKey ?? null;
            let needsPrimeClosure =
                currentClosure === null ||
                currentClosure.baseSubsetKey !== effectiveSubsetKey;
            const isOutlineIncrementalCompile =
                String(_compileSource || '').startsWith('mouse-drag') ||
                String(_compileSource || '').startsWith('keyboard');

            if (
                needsPrimeClosure &&
                _usePreviewDrawingOverlay &&
                isOutlineIncrementalCompile &&
                workerCacheState.mainClosure !== null &&
                workerCacheState.mainClosure.baseSubsetKey ===
                    effectiveSubsetKey &&
                adopt_preview_layout_closure_from_last()
            ) {
                workerCacheState.previewOverlay =
                    transitionWorkerPreviewOverlayState(
                        workerCacheState.previewOverlay,
                        {
                            type: 'set-closure',
                            closure: { ...workerCacheState.mainClosure }
                        }
                    );
                needsPrimeClosure = false;
                timelineMark(
                    'font.worker.compileEditingCached.primeLayoutClosure.adoptedAuthoritative'
                );
            }

            if (needsPrimeClosure && isOutlineIncrementalCompile) {
                timelineMark(
                    'font.worker.compileEditingCached.primeLayoutClosure.outlineSubsetChanged'
                );
                console.warn(
                    '[FontWorker] Subset key changed during outline incremental compile',
                    {
                        _compileSource,
                        previousSubsetKey: currentCachedBaseSubsetKey,
                        incomingSubsetKey: effectiveSubsetKey,
                        hasSubsetGlyphs: !!baseSubsetGlyphs?.length
                    }
                );
            }

            if (needsPrimeClosure) {
                if (!baseSubsetGlyphs) {
                    throw new Error(
                        'Missing subsetGlyphs for changed subsetKey.'
                    );
                }

                const primedClosureGlyphCount = _usePreviewDrawingOverlay
                    ? prime_preview_layout_closure_cache(
                          effectiveSubsetKey,
                          JSON.stringify(baseSubsetGlyphs)
                      )
                    : prime_layout_closure_cache(
                          effectiveSubsetKey,
                          JSON.stringify(baseSubsetGlyphs)
                      );
                setPrimedClosure(
                    _usePreviewDrawingOverlay,
                    effectiveSubsetKey,
                    primedClosureGlyphCount
                );
                timelineMark(
                    'font.worker.compileEditingCached.primeLayoutClosure.primed'
                );
                timelineMark(
                    'font.worker.compileEditingCached.primeLayoutClosure.phaseA.computed',
                    { parentSpanId: primeClosureSpanId }
                );
            } else {
                timelineMark(
                    'font.worker.compileEditingCached.primeLayoutClosure.reused'
                );
                timelineMark(
                    'font.worker.compileEditingCached.primeLayoutClosure.phaseA.cache_hit',
                    { parentSpanId: primeClosureSpanId }
                );
            }
        } finally {
            timelineSpanEnd(primeClosureSpanId);
        }

        const compileCachedSpanId = timelineSpanStart(
            'font.worker.compileEditingCached.compileCachedFont'
        );
        // YJS_ONLY: Reads from CANONICAL_JSON_CACHE (Rust-internal) —
        // no JSON crosses the JS/Rust boundary.
        let compiledBytes: Uint8Array;
        try {
            compiledBytes = compileFromLastLayoutClosureWithReprime(
                options || {},
                effectiveSubsetKey,
                baseSubsetGlyphs,
                _usePreviewDrawingOverlay
                    ? compile_preview_cached_font_from_last_layout_closure
                    : compile_cached_font_from_last_layout_closure,
                _usePreviewDrawingOverlay
                    ? prime_preview_layout_closure_cache
                    : prime_layout_closure_cache,
                (closureGlyphCount) => {
                    timelineMark(
                        'font.worker.compileEditingCached.compileCachedFont.reprimeMissingClosure',
                        { parentSpanId: compileCachedSpanId }
                    );
                    setPrimedClosure(
                        _usePreviewDrawingOverlay,
                        effectiveSubsetKey,
                        closureGlyphCount
                    );
                }
            );
            timelineMark(
                'font.worker.compileEditingCached.compileCachedFont.resultReady',
                {
                    parentSpanId: compileCachedSpanId
                }
            );
            timelineMark(
                'font.worker.compileEditingCached.compileCachedFont.phaseA.compile_done',
                { parentSpanId: compileCachedSpanId }
            );
        } finally {
            timelineSpanEnd(compileCachedSpanId);
        }
        const endTime = performance.now();

        postCompiledResult(
            {
                id,
                time_taken: endTime - startTime,
                fontRevisionKey: revisionKey,
                closureGlyphCount:
                    getPrimedClosure(_usePreviewDrawingOverlay)
                        ?.closureGlyphCount || 0,
                compileSource: _compileSource
            },
            compiledBytes
        );
        timelineMark(
            'font.worker.compileEditingCached.success',
            withProcess(messageTraceContext, 'worker', compileEditingSpanId)
        );
    } catch (error: unknown) {
        if (isFusedPreview) {
            // A failed fused preview already mutated PREVIEW_OVERLAY /
            // PREVIEW_KERNING_OVERLAY before compilation threw; drop
            // both so subsequent committed compileEditingCached calls
            // at the same FONT_CACHE_EPOCH never inherit the failed
            // overlay.
            resetPreviewOverlaySentinels();
            try {
                // Clears both PREVIEW_OVERLAY and PREVIEW_KERNING_OVERLAY in Rust.
                clear_preview_layer_overlay();
            } catch {
                // Preserve the primary compile error.
            }
        }
        timelineMark(
            'font.worker.compileEditingCached.failed',
            withProcess(messageTraceContext, 'worker', compileEditingSpanId)
        );
        postWorkerError(data.id, error);
    } finally {
        if (stagedCompileFilterOverlayInTurn) {
            resetPreviewOverlaySentinels();
            try {
                clear_preview_layer_overlay();
            } catch {
                // Best-effort cleanup of single-turn compile-filter overlay.
            }
        }
        timelineSpanEnd(compileEditingSpanId);
    }
}

const handleCompileDebugCachedMessage = compileWorkerHandler(
    'compileDebugCached',
    (data) => {
        const startTime = performance.now();
        applyCompileFeatureOverlay(data);
        const { id, options, subsetGlyphs, filename, memoryBudgetBytes } = data;
        const baseSubsetGlyphs = Array.isArray(subsetGlyphs)
            ? subsetGlyphs
            : null;

        if (!baseSubsetGlyphs) {
            throw new Error('compileDebugCached requires subsetGlyphs.');
        }

        applyDebugMemoryBudget(memoryBudgetBytes);

        let closureGlyphCount = prime_debug_layout_closure_cache(
            JSON.stringify(baseSubsetGlyphs)
        );
        const fontHash = compileFromLastLayoutClosureWithReprime(
            options || {},
            '',
            baseSubsetGlyphs,
            compile_debug_cached_font_from_last_layout_closure,
            (_subsetKey, subsetGlyphsJson) =>
                prime_debug_layout_closure_cache(subsetGlyphsJson),
            (reprimedCount) => {
                closureGlyphCount = reprimedCount;
            }
        );

        const compiledBytes = get_debug_cached_font_bytes(fontHash);
        const endTime = performance.now();

        postCompiledResult(
            {
                id,
                filename: filename || 'debug-font.ttf',
                time_taken: endTime - startTime,
                fontHash,
                closureGlyphCount
            },
            compiledBytes
        );
    }
);

const COMPILE_AND_DEBUG_HANDLERS: Record<string, WorkerMessageHandler> = {
    init: handleInitMessage,
    compileEditingCached: handleCompileEditingCachedMessage,
    previewOverlayAndCompile: handleCompileEditingCachedMessage,
    compileDebugCached: handleCompileDebugCachedMessage,
    compileCached: compileWorkerHandler('compileCached', (data) => {
        const startTime = performance.now();
        applyCompileFeatureOverlay(data);
        const compiledBytes = compile_cached_font(data.options || {});
        const endTime = performance.now();

        postCompiledResult(
            {
                id: data.id,
                time_taken: endTime - startTime,
                filename: data.filename || 'font.ttf'
            },
            compiledBytes
        );
    }),
    compileBinaryFont: compileWorkerHandler('compileBinaryFont', (data) => {
        const startTime = performance.now();
        applyCompileFeatureOverlay(data);
        applyDebugMemoryBudget(data.memoryBudgetBytes);
        const fontHash = compile_cached_font_to_debug_hash(data.options || {});
        const endTime = performance.now();
        postFontHashResult({
            id: data.id,
            filename: data.filename || 'analysis-font.ttf',
            time_taken: endTime - startTime,
            fontHash
        });
    }),
    getDebugCachedFont: compileWorkerHandler('getDebugCachedFont', (data) => {
        const fontHash = String(data.fontHash || '').trim();
        if (!fontHash) {
            throw new Error('fontHash is required.');
        }
        const compiledBytes = get_debug_cached_font_bytes(fontHash);
        postCompiledResult(
            {
                id: data.id,
                filename: 'analysis-font.ttf',
                time_taken: 0,
                fontHash
            },
            compiledBytes
        );
    }),
    inspectDebugCachedFont: (ctx) =>
        handleDebugFontQuery(
            ctx.data,
            'inspectDebugCachedFont',
            'inspected',
            inspect_debug_cached_font
        ),
    listDebugCachedFontChildren: (ctx) =>
        handleDebugFontQuery(
            ctx.data,
            'listDebugCachedFontChildren',
            'listed',
            list_debug_cached_font_children
        )
};

function withWasmInitialized(fn: () => void): Promise<void> | void {
    if (isWasmInitialized()) {
        fn();
        return;
    }
    return initializeWasm().then(fn);
}

/**
 * Run `fn` synchronously when WASM is already initialized (`CW-92`/`CW-166`
 * zero-microtask fast path), or chain behind `initializeWasm()` otherwise,
 * routing sync throws and async rejections to `onError` and running optional
 * `onFinally` cleanup on both paths (CM-5).
 */
function runWithWasmInitialized(
    fn: () => void,
    onError: (error: unknown) => void,
    onFinally?: () => void
): Promise<void> | void {
    try {
        const maybePromise = withWasmInitialized(fn);
        if (maybePromise) {
            const handled = maybePromise.catch(onError);
            return onFinally ? handled.finally(onFinally) : handled;
        }
        onFinally?.();
    } catch (error: unknown) {
        onError(error);
        onFinally?.();
    }
}

function resetRustYdocBestEffort(): void {
    if (!isWasmInitialized()) {
        return;
    }
    try {
        reset_ydoc_set();
    } catch {
        // Preserve the primary error.
    }
}

function handleStoreFontJsonMessage(
    ctx: WorkerMessageContext
): Promise<void> | void {
    const { data } = ctx;
    const { id, babelfontJson } = data;
    if (!babelfontJson) {
        self.postMessage({
            id,
            type: 'storeFontJson',
            error: 'Missing babelfontJson'
        });
        return;
    }
    return runWorkerHandler(
        ctx,
        {
            initWasm: true,
            errorMode: 'typed',
            spanName: 'font.worker.storeFontJson',
            markStarted: true,
            markSuccess: false,
            errorLogLabel: 'Error storing font JSON'
        },
        () => {
            const incomingFingerprint = fingerprintFontJson(babelfontJson);
            if (
                !data.forceStore &&
                workerCacheState.cachedBabelfontJsonFingerprint ===
                    incomingFingerprint
            ) {
                self.postMessage({
                    id,
                    type: 'storeFontJson',
                    success: true,
                    skipped: 'cached',
                    cachedSize: babelfontJson.length,
                    message: `Font already cached: ${babelfontJson.length} bytes`
                });
                timelineMark('font.worker.storeFontJson.skippedCached');
                return;
            }
            // Clear JS-side closure sentinels BEFORE mutating Rust state so
            // a mid-way failure never leaves stale priming keys behind.
            resetWorkerClosureSentinels('bump');
            store_font(babelfontJson);
            workerCacheState.cachedBabelfontJsonFingerprint =
                incomingFingerprint;
            self.postMessage({
                id,
                type: 'storeFontJson',
                success: true,
                cachedSize: babelfontJson.length,
                message: `Font cached: ${babelfontJson.length} bytes`
            });
            timelineMark('font.worker.storeFontJson.success');
        }
    );
}

const handleSeedYdocMessage = typedWorkerHandler(
    'seedYdoc',
    ({ state, documents, preserveLocalFont, skipRebuildFontCache }) => {
        resetWorkerClosureSentinels('bump');
        if (Array.isArray(documents) && documents.length) {
            if (preserveLocalFont === true) {
                reset_ydoc_set_preserving_font_cache();
            } else {
                reset_ydoc_set();
            }
            for (const document of documents) {
                seed_ydoc_document(
                    document.documentId,
                    normalizeSeedDocumentBytes(
                        document.documentId,
                        document.state
                    )
                );
            }
            if (skipRebuildFontCache !== true) {
                if (preserveLocalFont === true) {
                    merge_ydoc_set_into_font_cache();
                } else {
                    rebuild_caches_from_ydoc_set();
                }
            }
        } else {
            const raw =
                state instanceof Uint8Array ? state : new Uint8Array(state);
            init_ydoc_from_state(yjs_ensure_core_has_glyphs_map(raw));
        }
        return { success: true };
    },
    {
        initWasm: true,
        errorExtra: { success: false },
        onErrorBeforePost: resetRustYdocBestEffort
    }
);

const handleReplaceYdocDocumentsMessage = typedWorkerHandler(
    'replaceYdocDocuments',
    ({ documents, preserveLocalFont }) => {
        if (!Array.isArray(documents) || !documents.length) {
            throw new Error('replaceYdocDocuments requires at least one shard');
        }
        const seededGlyphIds: string[] = [];
        let hasNonGlyphShard = false;
        for (const document of documents) {
            if (
                typeof document.documentId === 'string' &&
                document.documentId.startsWith('glyph:')
            ) {
                seededGlyphIds.push(document.documentId.slice('glyph:'.length));
            } else {
                hasNonGlyphShard = true;
            }
        }
        // Glyph-only shard replaces keep `mainClosure` warm so steady-state
        // outline shard catch-up skips re-priming (enforced by
        // `fontc-worker-layout-closure.test.js`); if Rust cleared
        // `LAST_LAYOUT_CLOSURE_CACHE_KEY`, `compileFromLastLayoutClosureWithReprime`
        // recovers cleanly.
        if (hasNonGlyphShard) {
            resetWorkerClosureSentinels('bump');
        } else {
            workerCacheState.cachedBabelfontJsonFingerprint = null;
            resetPreviewOverlaySentinels();
        }
        for (const document of documents) {
            seed_ydoc_document(
                document.documentId,
                normalizeSeedDocumentBytes(document.documentId, document.state)
            );
        }
        if (hasNonGlyphShard) {
            if (preserveLocalFont === true) {
                merge_ydoc_set_into_font_cache();
            } else {
                rebuild_caches_from_ydoc_set();
            }
        } else if (seededGlyphIds.length > 0) {
            patch_seeded_glyph_shards_into_font_cache(
                JSON.stringify(seededGlyphIds)
            );
        }
        return { success: true };
    },
    {
        initWasm: true,
        errorExtra: { success: false },
        onErrorBeforePost: () => {
            resetWorkerClosureSentinels('bump');
            resetRustYdocBestEffort();
        }
    }
);

const handleUnloadYdocDocumentsMessage = typedWorkerHandler(
    'unloadYdocDocuments',
    ({ documentIds }) => {
        const ids = Array.isArray(documentIds)
            ? documentIds.filter(
                  (docId): docId is string =>
                      typeof docId === 'string' && docId.startsWith('glyph:')
              )
            : [];
        const removedCount =
            isWasmInitialized() && ids.length
                ? unload_ydoc_documents(JSON.stringify(ids))
                : 0;
        if (removedCount > 0) {
            resetWorkerClosureSentinels('bump');
        }
        return { success: true, removedCount };
    },
    { errorExtra: { success: false } }
);

const handleApplyYjsUpdateMessage = typedWorkerHandler(
    'applyYjsUpdate',
    ({
        update,
        changedGlyphs,
        layerTargets: drawingTargets,
        nonGlyphChangeHints,
        glyphRenames,
        invalidateLayoutClosure,
        documentId
    }) => {
        const startTime = performance.now();
        const updateMetadataJson = buildApplyYjsUpdateMetadataJson({
            changedGlyphs,
            nonGlyphChangeHints,
            layerTargets: drawingTargets,
            glyphRenames,
            invalidateLayoutClosure,
            documentId
        });
        const resultJson = apply_yjs_update(
            update instanceof Uint8Array ? update : new Uint8Array(update),
            updateMetadataJson
        );
        const parsedResult = parseRustResultJson<{
            skipped?: string;
            changedGlyphs?: unknown;
            workerCacheStatus?: {
                layoutClosureCleared?: boolean;
                cacheNeutral?: boolean;
                [key: string]: unknown;
            };
        } | null>(resultJson, 'apply_yjs_update');
        const wasSkipped = parsedResult?.skipped != null;
        if (!wasSkipped) {
            workerCacheState.cachedBabelfontJsonFingerprint = null;
            if (parsedResult?.workerCacheStatus?.cacheNeutral !== true) {
                resetPreviewOverlaySentinels();
            }
            if (
                invalidateLayoutClosure !== false ||
                parsedResult?.workerCacheStatus?.layoutClosureCleared === true
            ) {
                workerCacheState.mainClosure = null;
                workerCacheState.fontCacheEpoch += 1;
            }
        }
        return {
            success: true,
            result: resultJson,
            time_taken: performance.now() - startTime,
            workerCacheStatus:
                parsedResult &&
                typeof parsedResult === 'object' &&
                parsedResult.workerCacheStatus &&
                typeof parsedResult.workerCacheStatus === 'object'
                    ? parsedResult.workerCacheStatus
                    : undefined,
            skipped: wasSkipped ? parsedResult!.skipped : undefined
        };
    },
    {
        initWasm: true,
        errorExtra: { success: false },
        // Rust's apply_yjs_update calls reset_ydoc_set() on rejection,
        // dropping closure and preview caches; mirror that reset here.
        onErrorBeforePost: () => resetWorkerClosureSentinels('bump')
    }
);

const handleApplyPreviewDrawingOverlayMessage = typedWorkerHandler(
    'applyPreviewDrawingOverlay',
    ({
        layerUpdates: drawingUpdates,
        changedGlyphs,
        layerTargets: drawingTargets,
        nonGlyphChangeHints,
        invalidateLayoutClosure
    }) => {
        const startTime = performance.now();
        const { resultJson, skipped } = stagePreviewDrawingOverlayInWorker({
            layerUpdates: drawingUpdates,
            changedGlyphs,
            layerTargets: drawingTargets,
            nonGlyphChangeHints,
            invalidateLayoutClosure
        });
        return {
            success: true,
            result: resultJson,
            time_taken: performance.now() - startTime,
            skipped
        };
    },
    { initWasm: true, errorExtra: { success: false } }
);

function handleGetMemoryStatsMessage(ctx: WorkerMessageContext): void {
    const statsSpanId = timelineSpanStart('font.worker.getMemoryStats');
    const { id } = ctx.data;
    const perfWithMemory = performance as Performance & {
        memory?: { usedJSHeapSize?: number };
    };
    const workerUsedBytes =
        typeof perfWithMemory.memory?.usedJSHeapSize === 'number'
            ? perfWithMemory.memory.usedJSHeapSize
            : null;

    try {
        let rust = null;
        let rustError: string | undefined;
        if (isWasmInitialized()) {
            try {
                rust = JSON.parse(get_cache_memory_stats());
            } catch (error) {
                rustError = String(error);
            }
        }

        self.postMessage({
            id,
            type: 'getMemoryStats',
            workerUsedBytes,
            cachedBabelfontJsonChars: 0,
            rust,
            error: rustError
        });
    } catch (e: any) {
        console.error('[Fontc Worker] getMemoryStats error:', e);
        self.postMessage({
            id,
            type: 'getMemoryStats',
            workerUsedBytes,
            cachedBabelfontJsonChars: 0,
            rust: null,
            error: e.toString()
        });
    } finally {
        timelineSpanEnd(statsSpanId);
    }
}

const handleSyncSharedFontMessage = typedWorkerHandler(
    'syncSharedFont',
    ({
        changedGlyphs,
        metaChanged,
        invalidateLayoutClosure,
        clearOutlines,
        clearLigatureOutlinesOnly,
        glyphTopologyOnly
    }) => {
        if (!isWasmInitialized()) {
            return { success: false, error: 'WASM not initialized' };
        }
        const glyphsArr = Array.isArray(changedGlyphs) ? changedGlyphs : [];
        const raw = (
            sync_shared_font_on_worker as unknown as (
                changedGlyphsJson: string,
                metaChanged: boolean,
                invalidateLayoutClosure?: boolean,
                clearOutlines?: boolean,
                clearLigatureOutlinesOnly?: boolean,
                glyphTopologyOnly?: boolean
            ) => string
        )(
            JSON.stringify(glyphsArr),
            Boolean(metaChanged),
            invalidateLayoutClosure !== false,
            clearOutlines !== false,
            Boolean(clearLigatureOutlinesOnly),
            Boolean(glyphTopologyOnly)
        );
        const parsed = JSON.parse(raw);
        if (
            invalidateLayoutClosure !== false &&
            (metaChanged || glyphsArr.length === 0) &&
            parsed.layoutClosureCleared !== false
        ) {
            resetWorkerClosureSentinels('bump');
        } else {
            workerCacheState.cachedBabelfontJsonFingerprint = null;
            resetPreviewOverlaySentinels();
            if (parsed.layoutClosureCleared === true) {
                workerCacheState.mainClosure = null;
                workerCacheState.fontCacheEpoch += 1;
            }
        }
        return {
            success: true,
            epoch: parsed.epoch,
            changedGlyphs: parsed.changedGlyphs,
            workerCacheStatus: {
                coherent: true,
                filterEpoch: parsed.epoch,
                subsetCacheEpoch: parsed.epoch
            }
        };
    },
    { errorExtra: { success: false } }
);

const PRE_INIT_HANDLERS: Record<string, WorkerMessageHandler> = {
    ...COMPILE_AND_DEBUG_HANDLERS,
    storeFontJson: handleStoreFontJsonMessage,
    seedYdoc: handleSeedYdocMessage,
    syncSharedFont: handleSyncSharedFontMessage,
    clearWorkerYdocTransient: typedWorkerHandler(
        'clearWorkerYdocTransient',
        () => {
            if (isWasmInitialized()) {
                const wasmAny = wasmExports as Record<string, unknown>;
                const isUnified =
                    typeof wasmAny.is_shared_memory_unified_mode ===
                        'function' &&
                    (
                        wasmAny.is_shared_memory_unified_mode as () => boolean
                    )() === true;
                if (
                    isUnified &&
                    typeof wasmAny.reset_ydoc_set_clearing_font_cache ===
                        'function'
                ) {
                    (
                        wasmAny.reset_ydoc_set_clearing_font_cache as () => void
                    )();
                } else {
                    reset_ydoc_set_preserving_font_cache();
                }
            }
            return { success: true };
        },
        { errorExtra: { success: false } }
    ),
    replaceYdocDocuments: handleReplaceYdocDocumentsMessage,
    unloadYdocDocuments: handleUnloadYdocDocumentsMessage,
    applyYjsUpdate: handleApplyYjsUpdateMessage,
    applyPreviewDrawingOverlay: handleApplyPreviewDrawingOverlayMessage,
    clearPreviewDrawingOverlay: typedWorkerHandler(
        'clearPreviewDrawingOverlay',
        () => {
            if (isWasmInitialized()) {
                clear_preview_layer_overlay();
            }
            resetPreviewOverlaySentinels();
            return { success: true };
        },
        { errorExtra: { success: false } }
    ),
    clearCache: typedWorkerHandler(
        'clearCache',
        () => {
            if (isWasmInitialized()) {
                reset_ydoc_set();
            }
            resetWorkerClosureSentinels('zero');
            return { success: true };
        },
        { errorLogLabel: 'Error clearing cache', markStarted: true }
    ),
    getMemoryStats: handleGetMemoryStatsMessage
};

const AUTO_INIT_HANDLERS: Record<string, WorkerMessageHandler> = {
    interpolate: typedWorkerHandler(
        'interpolate',
        ({
            glyphName,
            location,
            extrapolate,
            rootLayerIds: rootDrawingIds
        }) => {
            const locationJson = serializeLocationJson(location);
            const drawingJson = interpolate_glyph(
                glyphName,
                locationJson,
                extrapolate === true,
                JSON.stringify(rootDrawingIds || [])
            );
            return { result: drawingJson, glyphName };
        },
        {
            errorExtra: (data) => ({ glyphName: data.glyphName }),
            errorLogLabel: 'Interpolation error',
            markStarted: true
        }
    ),
    reinterpolateDrawingYjs: (ctx) => {
        const { id, glyphName, layerId: drawingId } = ctx.data;
        handleRustYjsBatchMessage(
            'reinterpolateDrawingYjs',
            id,
            () =>
                reinterpolate_layer_yjs(
                    glyphName,
                    drawingId
                ) as RustYjsBatchResult
        );
    },
    reinterpolateStationDrawingsYjs: (ctx) => {
        const { id, masterId: stationId } = ctx.data;
        handleRustYjsBatchMessage(
            'reinterpolateStationDrawingsYjs',
            id,
            () =>
                reinterpolate_master_layers_yjs(stationId) as RustYjsBatchResult
        );
    },
    addStationWithInterpolatedDrawingsYjs: (ctx) => {
        const { id, master: station, interpolationLocations, axes } = ctx.data;
        handleRustYjsBatchMessage(
            'addStationWithInterpolatedDrawingsYjs',
            id,
            () => {
                const payload = JSON.stringify({
                    master: station,
                    ...(Array.isArray(axes) && axes.length ? { axes } : {}),
                    ...(Array.isArray(interpolationLocations) &&
                    interpolationLocations.length
                        ? {
                              interpolationLocations:
                                  interpolationLocations.map((location) => ({
                                      glyphName: location.glyphName,
                                      designLocation: Object.entries(
                                          (location.designLocation ??
                                              {}) as Record<string, number>
                                      )
                                  }))
                          }
                        : {})
                });
                return add_master_with_interpolated_layers_yjs(
                    payload
                ) as RustYjsBatchResult;
            }
        );
    },
    addAxisWithStationCopiesYjs: (ctx) => {
        const { id, plan } = ctx.data;
        handleRustYjsBatchMessage(
            'addAxisWithStationCopiesYjs',
            id,
            () =>
                add_axis_with_master_copies_yjs(
                    JSON.stringify(plan)
                ) as RustYjsBatchResult
        );
    },
    refineDrawingSnapshotsYjs: (ctx) => {
        const { id, baseUpdate, overrides, baseUpdates } = ctx.data;
        handleRustYjsBatchMessage('refineDrawingSnapshotsYjs', id, () => {
            if (!(baseUpdate instanceof Uint8Array)) {
                throw new Error(
                    'refineDrawingSnapshotsYjs needs the base batch’s Yjs update.'
                );
            }
            if (!Array.isArray(overrides)) {
                throw new Error(
                    'refineDrawingSnapshotsYjs needs a list of drawing overrides.'
                );
            }
            return refine_layer_snapshots_yjs(
                baseUpdate,
                JSON.stringify(overrides),
                baseUpdates
            ) as RustYjsBatchResult;
        });
    },
    removeStationsYjs: (ctx) => {
        const { id, masterIds: stationIds } = ctx.data;
        handleRustYjsBatchMessage(
            'removeStationsYjs',
            id,
            () =>
                remove_masters_yjs(
                    JSON.stringify(stationIds ?? [])
                ) as RustYjsBatchResult
        );
    },
    openFont: (ctx) =>
        // FULLJSON_NECESSARY (A1/N1): Rust converts .glyphs/.ufo/etc. to
        // babelfont JSON and returns it to JS. Do not store_font here:
        // seedYdoc / init_ydoc_from_state rebuilds worker caches from the
        // JS Y.Doc snapshot so CRDT identities match.
        handleOpenFontMessage(ctx.data, {
            messageType: 'openFont',
            wasmOpen: open_font_file,
            resultField: 'babelfontJson',
            includePayloadDebug: true
        }),
    openFontSparse: (ctx) =>
        handleOpenFontMessage(ctx.data, {
            messageType: 'openFontSparse',
            wasmOpen: open_font_file_sparse,
            resultField: 'envelopeJson'
        }),
    getGlyphsJsonBatch: typedWorkerHandler(
        'getGlyphsJsonBatch',
        ({ glyphNames }: { glyphNames: string[] }) => ({
            glyphsJson: get_glyphs_json_batch(
                JSON.stringify(Array.isArray(glyphNames) ? glyphNames : [])
            )
        }),
        { errorLogLabel: 'Error hydrating glyph batch' }
    ),
    getGlyphOutlines: typedWorkerHandler(
        'getGlyphOutlines',
        ({ glyphNames, location, flattenComponents }) => ({
            outlinesJson: get_glyphs_outlines(
                JSON.stringify(glyphNames),
                serializeLocationJson(location),
                flattenComponents
            )
        }),
        {
            errorLogLabel: 'Error getting glyph outlines',
            markStarted: true,
            suppressErrorLog: suppressNoFontLoadedError
        }
    ),
    getGlyphOutlinesBinary: typedWorkerHandler(
        'getGlyphOutlinesBinary',
        ({ id, glyphNames, location }) => {
            const bytes = get_glyphs_overview_binary(
                JSON.stringify(glyphNames),
                serializeLocationJson(location)
            );
            const buffer = toTransferableArrayBuffer(bytes);
            self.postMessage(
                {
                    id,
                    type: 'getGlyphOutlinesBinary',
                    buffer,
                    byteOffset: 0,
                    byteLength: buffer.byteLength
                },
                { transfer: [buffer] }
            );
        },
        {
            errorLogLabel: 'Error getting binary glyph outlines',
            suppressErrorLog: suppressNoFontLoadedError
        }
    ),
    dumpDrawingState: typedWorkerHandler(
        'dumpDrawingState',
        ({ layerTargets: drawingTargets }) => ({
            dumpJson: dump_layer_state_json(
                JSON.stringify(sanitizeDumpLayerTargets(drawingTargets))
            )
        })
    ),
    dumpWorkerCacheState: typedWorkerHandler('dumpWorkerCacheState', () => ({
        dumpJson: dump_worker_cache_state_json()
    })),
    booleanOpPaths: typedWorkerHandler(
        'booleanOpPaths',
        ({ op, pathSets: rawPathSets, pathsJson }) => {
            const pathSets = Array.isArray(rawPathSets)
                ? rawPathSets
                : typeof pathsJson === 'string'
                  ? JSON.parse(pathsJson)
                  : null;
            if (!Array.isArray(pathSets)) {
                throw new Error('Boolean operation expected a path-set list');
            }
            const results = pathSets.map((paths) =>
                JSON.parse(boolean_op_paths(op, JSON.stringify(paths)))
            );
            return { paths: results };
        }
    ),
    filteredBooleanFingerprints: typedWorkerHandler(
        'filteredBooleanFingerprints',
        ({ glyphName }) => ({
            fingerprints: filtered_boolean_fingerprints(glyphName)
        })
    ),
    sourceWasmOp: typedWorkerHandler(
        'sourceWasmOp',
        ({ op, args }: { op: string; args: string[] }) => {
            const fn = Object.prototype.hasOwnProperty.call(SOURCE_WASM_OPS, op)
                ? SOURCE_WASM_OPS[op]
                : undefined;
            if (!fn) {
                throw new Error(`Unknown sourceWasmOp: ${op}`);
            }
            return { result: fn(...(Array.isArray(args) ? args : [])) };
        },
        { errorLogLabel: (data) => `sourceWasmOp(${String(data.op)}) error` }
    )
};

function dispatchHandler(
    table: Record<string, WorkerMessageHandler>,
    messageKey: string,
    ctx: WorkerMessageContext
): boolean | Promise<boolean> {
    if (
        !messageKey ||
        !Object.prototype.hasOwnProperty.call(table, messageKey)
    ) {
        return false;
    }
    const result = table[messageKey](ctx);
    return result && typeof (result as Promise<void>).then === 'function'
        ? (result as Promise<void>).then(() => true)
        : true;
}

async function handleWorkerMessage(event: MessageEvent): Promise<void> {
    const data = event.data;
    const messageType = data?.type || 'legacy';
    const rawTraceContext = normalizeTraceContext(
        data?.traceContext,
        messageType,
        data?.id
    );
    const messageTraceContext = withProcess(rawTraceContext, 'worker');
    const messageSpanId = timelineSpanStart(
        `font.worker.message.${messageType}`,
        undefined,
        messageTraceContext
    );
    setWasmPerfTraceContext(
        withProcess(messageTraceContext, 'worker', messageSpanId)
    );
    timelineMark(`font.worker.message.${messageType}.received`, {
        ...messageTraceContext,
        process: 'worker',
        parentSpanId: messageSpanId
    });

    const ctx: WorkerMessageContext = {
        data,
        messageType,
        messageTraceContext,
        messageSpanId
    };

    try {
        const messageKey = typeof data?.type === 'string' ? data.type : '';
        // Protocol 1 + cold-safe handlers (manage their own init or stay cold).
        const preInit = dispatchHandler(PRE_INIT_HANDLERS, messageKey, ctx);
        if (preInit) {
            if (typeof preInit !== 'boolean') await preInit;
            return;
        }

        // Protocol 2: Direct messages (from font-compilation.js)
        // Auto-initialize if not already done
        if (!isWasmInitialized()) {
            if (!data?.type) {
                try {
                    await initializeWasm(undefined, {
                        module: data?.module,
                        memory: data?.memory
                    });
                    self.postMessage({ ready: true });
                } catch (error: any) {
                    self.postMessage({
                        error: `Failed to initialize babelfont-fontc WASM: ${error.message}`
                    });
                }
                return; // Legacy {} init trigger; not a compilation request
            }
            try {
                await initializeWasm();
            } catch (error: unknown) {
                const normalizedError = normalizeWorkerError(error);
                self.postMessage({
                    id: data?.id,
                    type: data?.type || 'error',
                    error: `Failed to initialize babelfont-fontc WASM: ${normalizedError.message}`
                });
                return;
            }
        }

        const autoInit = dispatchHandler(AUTO_INIT_HANDLERS, messageKey, ctx);
        if (autoInit) {
            if (typeof autoInit !== 'boolean') await autoInit;
            return;
        }

        if (!data?.type && data?.module) {
            // Its start message, after something else already started it.
            self.postMessage({
                error: 'The compile worker was started before it got the shared memory'
            });
            return;
        }

        console.error(
            `[Fontc Worker] Unknown message type: ${String(data?.type)} (id ${String(data?.id)})`
        );
        if (data?.id !== undefined) {
            self.postMessage({
                id: data.id,
                type: 'error',
                error: `Unknown worker message type: ${String(data?.type ?? 'undefined')}`
            });
        }
    } finally {
        if (workerDispatchState.kind === 'running-sync') {
            workerDispatchState = { kind: 'idle' };
        }
        setWasmPerfTraceContext(null);
        timelineSpanEnd(messageSpanId);
    }
}

// Handle compilation requests - supports both message protocols.
// Serialize messages in strict FIFO order whenever an async handler (such as
// `await initializeWasm()`) is suspended, so subsequent messages cannot race
// `requireInitialized` or clobber `__cpPerfTraceContext`. Synchronous post-init
// messages complete immediately with zero microtask queueing overhead (CW-92).
function registerWorkerMessageTail(next: Promise<void>): Promise<void> {
    const tail = next.catch(() => undefined);
    workerDispatchState = { kind: 'queued', tail };
    void tail.finally(() => {
        if (
            workerDispatchState.kind === 'queued' &&
            workerDispatchState.tail === tail
        ) {
            workerDispatchState = { kind: 'idle' };
        }
    });
    return next;
}

let workerPerfClearMessageCount = 0;

self.onmessage = (event) => {
    workerPerfClearMessageCount += 1;
    if (workerPerfClearMessageCount % 200 === 0) {
        performance.clearMarks?.();
        performance.clearMeasures?.();
    }
    const run = () => handleWorkerMessage(event);
    if (workerDispatchState.kind === 'idle') {
        workerDispatchState = { kind: 'running-sync' };
        const next = run();
        if (getWorkerDispatchState().kind === 'idle') {
            return next;
        }
        return registerWorkerMessageTail(next);
    }
    const base =
        workerDispatchState.kind === 'queued'
            ? workerDispatchState.tail
            : Promise.resolve();
    const next = base.then(run, run);
    return registerWorkerMessageTail(next);
};
