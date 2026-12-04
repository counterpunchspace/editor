// Web Worker for fontc WASM compilation with babelfont-rs
// Direct .babelfont JSON → TTF compilation (no file system)
// Consolidated worker supporting multiple message protocols

import init, {
    compile_babelfont,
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
    export_cached_font_as_babelfont_json,
    save_font_source_entries,
    save_cached_font_source_entries,
    designspace_source_files,
    ufo_glyph_files_for_paths,
    load_ufo_glyphs,
    load_glyphspackage_glyphs,
    designspace_glyph_files_for_paths,
    load_designspace_glyphs,
    version
} from '../wasm-dist/babelfont_fontc_web.js';
import {
    timelineMark,
    timelineSpanEnd,
    timelineSpanStart
} from './perf-timeline';
import { buildApplyYjsUpdateMetadataJson } from './apply-yjs-update-metadata';
// Keep the WASM import static so development rebuilds re-emit its worker chunk.
import { ensureCoreUpdateHasGlyphsMap } from './change-bridge-ydoc';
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

type WorkerCacheState = {
    cachedBabelfontJsonFingerprint: string | null;
    mainClosure: PrimedClosure | null;
    previewClosure: PrimedClosure | null;
    hasStagedPreviewDrawingOverlay: boolean;
    hasStagedPreviewKerningOverlay: boolean;
    fontCacheEpoch: number;
    lastAppliedCompileFeatureOverlay: string | null;
};

let wasmInitState: WasmInitState = { kind: 'uninitialized' };
const workerCacheState: WorkerCacheState = {
    cachedBabelfontJsonFingerprint: null, // Compact fingerprint for storeFontJson dedup
    mainClosure: null,
    previewClosure: null,
    hasStagedPreviewDrawingOverlay: false,
    hasStagedPreviewKerningOverlay: false,
    fontCacheEpoch: 0,
    lastAppliedCompileFeatureOverlay: null
};
const PERF_TRACE_CONTEXT_GLOBAL_KEY = '__cpPerfTraceContext';
const PERF_TRACE_SUFFIX_GLOBAL_KEY = '__cpPerfTraceSuffix';
const MAX_DUMP_DRAWING_TARGETS = 256;

function isWasmInitialized(): boolean {
    return wasmInitState.kind === 'ready';
}

function getPrimedClosure(isPreview: boolean): PrimedClosure | null {
    return isPreview
        ? workerCacheState.previewClosure
        : workerCacheState.mainClosure;
}

function setPrimedClosure(
    isPreview: boolean,
    baseSubsetKey: string,
    closureGlyphCount: number
): void {
    const entry: PrimedClosure = { baseSubsetKey, closureGlyphCount };
    if (isPreview) {
        workerCacheState.previewClosure = entry;
    } else {
        workerCacheState.mainClosure = entry;
    }
}

const SOURCE_WASM_OPS: Record<string, (...opArgs: string[]) => string> = {
    save_font_as_glyphs: (a) => save_font_as_glyphs(a),
    save_cached_font_as_glyphs: () => save_cached_font_as_glyphs(),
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
    load_designspace_glyphs: (a, b, c, d) => load_designspace_glyphs(a, b, c, d)
};

function resetPreviewOverlaySentinels(): void {
    workerCacheState.previewClosure = null;
    workerCacheState.hasStagedPreviewDrawingOverlay = false;
    workerCacheState.hasStagedPreviewKerningOverlay = false;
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
        // Opening a new font starts a fresh worker document. Drop any cached
        // subset/layout-closure and Y.Doc state from the previous font before
        // input conversion so a malformed entry map or first compile cannot
        // observe stale state from the previous font.
        reset_ydoc_set();
        resetWorkerClosureSentinels('bump');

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
    return documentId === 'font-core' ? ensureCoreUpdateHasGlyphsMap(raw) : raw;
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
    workerCacheState.hasStagedPreviewKerningOverlay = entries.length > 0;
    return resultJson;
}

function stagePreviewDrawingOverlayInWorker(overlay: {
    layerUpdates?: unknown;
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
    const resultJson = apply_preview_layer_overlay(
        JSON.stringify(layerUpdates),
        updateMetadataJson
    );
    const parsedResult = parseRustResultJson<{
        skipped?: string;
    } | null>(resultJson, 'apply_preview_layer_overlay');
    const wasSkipped = parsedResult?.skipped != null;
    if (!wasSkipped) {
        workerCacheState.hasStagedPreviewDrawingOverlay =
            layerUpdates.length > 0;
        if (overlay.invalidateLayoutClosure !== false) {
            workerCacheState.previewClosure = null;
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

type DumpLayerTarget = {
    glyphName: string;
    layerId: string;
};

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

function parseErrorLineColumn(message: string): {
    line?: number;
    column?: number;
} {
    const match = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (!match) return {};
    return {
        line: parseInt(match[1], 10),
        column: parseInt(match[2], 10)
    };
}

function getJsonSnippetAtLineColumn(
    jsonText: string,
    line: number,
    column: number,
    contextRadius: number = 120
): string {
    if (line < 1 || column < 1) return '';

    let offset = 0;
    let currentLine = 1;
    while (currentLine < line && offset < jsonText.length) {
        const nextNewline = jsonText.indexOf('\n', offset);
        if (nextNewline === -1) {
            return '';
        }
        offset = nextNewline + 1;
        currentLine++;
    }

    const targetOffset = Math.min(offset + column - 1, jsonText.length - 1);
    const start = Math.max(0, targetOffset - contextRadius);
    const end = Math.min(jsonText.length, targetOffset + contextRadius);
    const snippet = jsonText.slice(start, end);
    const pointerPad = Math.max(0, targetOffset - start);
    return `${snippet}\n${' '.repeat(pointerPad)}^`;
}

function inspectInvalidShapes(fontData: any, maxIssues: number = 8): string[] {
    const issues: string[] = [];

    const glyphEntries: Array<{ glyph: any; glyphIndex: number }> = [];
    if (Array.isArray(fontData?.glyphs)) {
        fontData.glyphs.forEach((g: any, i: number) =>
            glyphEntries.push({ glyph: g, glyphIndex: i })
        );
    } else if (fontData?.glyphs && typeof fontData.glyphs === 'object') {
        Object.values(fontData.glyphs).forEach((g: any, i: number) =>
            glyphEntries.push({ glyph: g, glyphIndex: i })
        );
    }

    const isValidShapeForUntaggedEnum = (shape: any): boolean => {
        if (!shape || typeof shape !== 'object') return false;

        const hasPathLike = 'nodes' in shape && Array.isArray(shape.nodes);
        const hasComponentLike =
            'reference' in shape && typeof shape.reference === 'string';

        return hasPathLike || hasComponentLike;
    };

    for (const { glyph, glyphIndex } of glyphEntries) {
        if (!glyph || !Array.isArray(glyph.layers)) continue;
        const glyphName = glyph.name || `[glyph-${glyphIndex}]`;

        for (
            let drawingIndex = 0;
            drawingIndex < glyph.layers.length;
            drawingIndex++
        ) {
            const drawing = glyph.layers[drawingIndex];
            if (!drawing || !Array.isArray(drawing.shapes)) continue;
            const drawingId = drawing.id || `[drawing-${drawingIndex}]`;

            for (
                let shapeIndex = 0;
                shapeIndex < drawing.shapes.length;
                shapeIndex++
            ) {
                const shape = drawing.shapes[shapeIndex];
                if (isValidShapeForUntaggedEnum(shape)) {
                    continue;
                }

                const keys =
                    shape && typeof shape === 'object'
                        ? Object.keys(shape).join(',')
                        : typeof shape;
                issues.push(
                    `glyph=${glyphName} drawing=${drawingId} drawingIndex=${drawingIndex} shapeIndex=${shapeIndex} keys=${keys}`
                );

                if (shape && typeof shape === 'object') {
                    const hint =
                        'Path' in shape || 'Component' in shape
                            ? ' (looks like wrapped shape: Path/Component key present)'
                            : '';
                    issues.push(`  shape=${JSON.stringify(shape)}${hint}`);
                }

                if (issues.length >= maxIssues * 2) {
                    return issues;
                }
            }
        }
    }

    return issues;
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

function postJsonParseDiagnostics(
    label: string,
    jsonText: string,
    errorText: string
): void {
    const { line, column } = parseErrorLineColumn(errorText);
    if (line && column) {
        try {
            const snippet = getJsonSnippetAtLineColumn(jsonText, line, column);
            if (snippet) {
                self.postMessage({
                    type: 'debug',
                    message: `[Worker] ${label} parse context (line ${line}, col ${column}):\n${snippet}`
                });
            }
        } catch {
            // Best-effort diagnostics only
        }
    }

    try {
        const parsed = JSON.parse(jsonText || '{}');
        const shapeIssues = inspectInvalidShapes(parsed);
        if (shapeIssues.length > 0) {
            self.postMessage({
                type: 'debug',
                message: `[Worker] ${label} potential invalid shapes:\n${shapeIssues.join('\n')}`
            });
        }
    } catch {
        // Best-effort diagnostics only
    }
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
    if (!Array.isArray(drawingTargets)) {
        throw new Error(
            'dumpDrawingState requires an array of drawing targets'
        );
    }

    if (drawingTargets.length > maxTargets) {
        throw new Error(
            `dumpDrawingState received ${drawingTargets.length} targets; max ${maxTargets}`
        );
    }

    return drawingTargets.map((target, index) => {
        const glyphName =
            typeof target?.glyphName === 'string'
                ? target.glyphName.trim()
                : '';
        const drawingId =
            typeof target?.layerId === 'string' ? target.layerId.trim() : '';

        if (!glyphName) {
            throw new Error(
                `dumpDrawingState target ${index} must include a non-empty glyphName`
            );
        }
        if (!drawingId) {
            throw new Error(
                `dumpDrawingState target ${index} must include a non-empty layerId`
            );
        }

        return { glyphName, layerId: drawingId };
    });
}

async function initializeWasm(traceContext?: TimelineTraceContext) {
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

        await init();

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
        spanName: string;
        requireInit?: boolean;
        errorMode: 'worker' | 'typed';
        errorExtra?: Record<string, unknown>;
        errorLogLabel?: string;
        markStarted?: boolean;
        withTraceOnSpan?: boolean;
        suppressErrorLog?: (errorText: string) => boolean;
    },
    body: (spanId: string) => Promise<void> | void
): Promise<void> | void {
    const { data, messageType, messageTraceContext, messageSpanId } = ctx;
    if (config.requireInit && !requireInitialized(data.id)) {
        return;
    }

    const spanId = config.withTraceOnSpan
        ? timelineSpanStart(
              config.spanName,
              undefined,
              withProcess(messageTraceContext, 'worker', messageSpanId)
          )
        : timelineSpanStart(config.spanName);
    const markMeta = config.withTraceOnSpan
        ? withProcess(messageTraceContext, 'worker', spanId)
        : undefined;

    const onSuccess = () => {
        timelineMark(`${config.spanName}.success`, markMeta);
    };
    const onError = (error: unknown) => {
        timelineMark(`${config.spanName}.failed`, markMeta);
        if (config.errorLogLabel) {
            const msg = normalizeWorkerError(error).message;
            if (!config.suppressErrorLog || !config.suppressErrorLog(msg)) {
                console.error(`[Fontc Worker] ${config.errorLogLabel}:`, error);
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

    try {
        if (config.markStarted) {
            timelineMark(`${config.spanName}.started`, markMeta);
        }
        const maybePromise = body(spanId);
        if (
            maybePromise &&
            typeof (maybePromise as Promise<void>).then === 'function'
        ) {
            return (maybePromise as Promise<void>)
                .then(onSuccess, onError)
                .finally(() => {
                    timelineSpanEnd(spanId);
                });
        }
        onSuccess();
        timelineSpanEnd(spanId);
    } catch (error: unknown) {
        onError(error);
        timelineSpanEnd(spanId);
    }
}

async function handleInitMessage(ctx: WorkerMessageContext): Promise<void> {
    const { messageTraceContext, messageSpanId } = ctx;
    try {
        const ver: string = await initializeWasm(
            withProcess(messageTraceContext, 'worker', messageSpanId)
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

function handleCompileMessage(ctx: WorkerMessageContext): void {
    const { data, messageTraceContext, messageSpanId } = ctx;
    if (!requireInitialized(data.id)) {
        return;
    }

    const compileSpanId = timelineSpanStart(
        'font.worker.compile',
        undefined,
        withProcess(messageTraceContext, 'worker', messageSpanId)
    );

    let cleanedJson = '';
    try {
        timelineMark(
            'font.worker.compile.started',
            withProcess(messageTraceContext, 'worker', compileSpanId)
        );
        const startTime = performance.now();

        cleanedJson =
            typeof data.babelfontJson === 'string'
                ? data.babelfontJson
                : JSON.stringify(data.babelfontJson);

        // Explicit export compilation for a Python-produced font. Editor
        // commits compile from the worker's Yjs-backed cache instead.
        const wasmCompileBridgeSpanId = timelineSpanStart(
            'font.worker.compile.invokeWasm'
        );
        let ttfBytes: Uint8Array;
        try {
            applyCompileFeatureOverlay(data);
            ttfBytes = compile_babelfont(cleanedJson, data.options || {});
        } finally {
            timelineSpanEnd(wasmCompileBridgeSpanId);
        }
        const endTime = performance.now();

        console.log(
            `[Fontc Worker] Compiled in ${(endTime - startTime).toFixed(0)}ms`
        );

        postCompiledResult(
            {
                id: data.id,
                time_taken: endTime - startTime
            },
            ttfBytes
        );
        timelineMark(
            'font.worker.compile.success',
            withProcess(messageTraceContext, 'worker', compileSpanId)
        );
    } catch (error: unknown) {
        timelineMark(
            'font.worker.compile.failed',
            withProcess(messageTraceContext, 'worker', compileSpanId)
        );
        console.error('[Fontc Worker] Error:', error);
        const normalizedError = normalizeWorkerError(error);
        postJsonParseDiagnostics(
            'JSON',
            cleanedJson || data.babelfontJson || '',
            normalizedError.message
        );
        postWorkerError(data.id, error);
    } finally {
        timelineSpanEnd(compileSpanId);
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
            } else if (workerCacheState.hasStagedPreviewKerningOverlay) {
                clear_preview_kerning_overlay();
                workerCacheState.hasStagedPreviewKerningOverlay = false;
            }

            if (
                data.overlayLayers &&
                Array.isArray(data.overlayLayers.layerUpdates) &&
                data.overlayLayers.layerUpdates.length > 0
            ) {
                stagePreviewDrawingOverlayInWorker(data.overlayLayers);
            } else if (workerCacheState.hasStagedPreviewDrawingOverlay) {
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
                workerCacheState.previewClosure = {
                    ...workerCacheState.mainClosure
                };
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

function handleCompileDebugCachedMessage(ctx: WorkerMessageContext): void {
    runWorkerHandler(
        ctx,
        {
            spanName: 'font.worker.compileDebugCached',
            requireInit: true,
            errorMode: 'worker'
        },
        () => {
            const { data } = ctx;
            const startTime = performance.now();
            applyCompileFeatureOverlay(data);
            const { id, options, subsetGlyphs, filename, memoryBudgetBytes } =
                data;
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
}

const COMPILE_AND_DEBUG_HANDLERS: Record<string, WorkerMessageHandler> = {
    init: handleInitMessage,
    compile: handleCompileMessage,
    compileEditingCached: handleCompileEditingCachedMessage,
    previewOverlayAndCompile: handleCompileEditingCachedMessage,
    compileDebugCached: handleCompileDebugCachedMessage,
    compileCached: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.compileCached',
                requireInit: true,
                errorMode: 'worker'
            },
            () => {
                const { data } = ctx;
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
            }
        ),
    compileBinaryFont: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.compileBinaryFont',
                requireInit: true,
                errorMode: 'worker'
            },
            () => {
                const { data } = ctx;
                const startTime = performance.now();
                applyCompileFeatureOverlay(data);
                applyDebugMemoryBudget(data.memoryBudgetBytes);
                const fontHash = compile_cached_font_to_debug_hash(
                    data.options || {}
                );
                const endTime = performance.now();
                postFontHashResult({
                    id: data.id,
                    filename: data.filename || 'analysis-font.ttf',
                    time_taken: endTime - startTime,
                    fontHash
                });
            }
        ),
    getDebugCachedFont: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.getDebugCachedFont',
                requireInit: true,
                errorMode: 'worker'
            },
            () => {
                const { data } = ctx;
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
            }
        ),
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

    const storeSpanId = timelineSpanStart('font.worker.storeFontJson');
    const finishError = (e: unknown) => {
        timelineMark('font.worker.storeFontJson.failed');
        console.error(`[Fontc Worker] Error storing font JSON:`, e);
        const errorText = normalizeWorkerError(e).message;
        postJsonParseDiagnostics('storeFontJson', babelfontJson, errorText);
        postTypedWorkerError(id, 'storeFontJson', e);
    };
    const run = () => {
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

        // Store in cache (both in WASM and compact fingerprint in worker)
        store_font(babelfontJson);
        workerCacheState.cachedBabelfontJsonFingerprint = incomingFingerprint;

        self.postMessage({
            id,
            type: 'storeFontJson',
            success: true,
            cachedSize: babelfontJson.length,
            message: `Font cached: ${babelfontJson.length} bytes`
        });
        timelineMark('font.worker.storeFontJson.success');
    };

    timelineMark('font.worker.storeFontJson.started');
    return runWithWasmInitialized(run, finishError, () => {
        timelineSpanEnd(storeSpanId);
    });
}

function handleSeedYdocMessage(
    ctx: WorkerMessageContext
): Promise<void> | void {
    const { id, state, documents, preserveLocalFont } = ctx.data;
    const onError = (e: unknown) => {
        if (isWasmInitialized()) {
            try {
                reset_ydoc_set();
            } catch {
                // Preserve the primary seed error.
            }
        }
        console.error('[Fontc Worker] seedYdoc error:', e);
        postTypedWorkerError(id, 'seedYdoc', e, { success: false });
    };
    const run = () => {
        // Clear JS-side closure sentinels BEFORE mutating Rust state so
        // a mid-way failure never leaves stale priming keys behind.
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
            if (preserveLocalFont === true) {
                merge_ydoc_set_into_font_cache();
            } else {
                rebuild_caches_from_ydoc_set();
            }
        } else {
            const raw =
                state instanceof Uint8Array ? state : new Uint8Array(state);
            init_ydoc_from_state(ensureCoreUpdateHasGlyphsMap(raw));
        }
        self.postMessage({ id, type: 'seedYdoc', success: true });
    };
    return runWithWasmInitialized(run, onError);
}

function handleReplaceYdocDocumentsMessage(
    ctx: WorkerMessageContext
): Promise<void> | void {
    const { id, documents, preserveLocalFont } = ctx.data;
    const onError = (e: unknown) => {
        resetWorkerClosureSentinels('bump');
        if (isWasmInitialized()) {
            try {
                reset_ydoc_set();
            } catch {
                // Preserve the primary replace error.
            }
        }
        console.error('[Fontc Worker] replaceYdocDocuments error:', e);
        postTypedWorkerError(id, 'replaceYdocDocuments', e, {
            success: false
        });
    };
    const run = () => {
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
        // Clear JS-side closure sentinels BEFORE mutating Rust state so
        // a mid-way failure never leaves stale priming keys behind.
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
        self.postMessage({
            id,
            type: 'replaceYdocDocuments',
            success: true
        });
    };
    return runWithWasmInitialized(run, onError);
}

function handleUnloadYdocDocumentsMessage(ctx: WorkerMessageContext): void {
    const { id, documentIds } = ctx.data;
    try {
        const ids = Array.isArray(documentIds)
            ? documentIds.filter(
                  (docId): docId is string =>
                      typeof docId === 'string' && docId.startsWith('glyph:')
              )
            : [];
        if (!isWasmInitialized() || !ids.length) {
            self.postMessage({
                id,
                type: 'unloadYdocDocuments',
                success: true,
                removedCount: 0
            });
            return;
        }
        const removedCount = unload_ydoc_documents(JSON.stringify(ids));
        if (removedCount > 0) {
            resetWorkerClosureSentinels('bump');
        }
        self.postMessage({
            id,
            type: 'unloadYdocDocuments',
            success: true,
            removedCount
        });
    } catch (e: unknown) {
        console.error('[Fontc Worker] unloadYdocDocuments error:', e);
        postTypedWorkerError(id, 'unloadYdocDocuments', e, {
            success: false
        });
    }
}

function handleApplyYjsUpdateMessage(
    ctx: WorkerMessageContext
): Promise<void> | void {
    const {
        id,
        update,
        changedGlyphs,
        layerTargets: drawingTargets,
        nonGlyphChangeHints,
        glyphRenames,
        invalidateLayoutClosure,
        documentId
    } = ctx.data;
    const onError = (e: unknown) => {
        // Rust's apply_yjs_update calls reset_ydoc_set() on rejection,
        // dropping closure and preview caches; mirror that reset here.
        resetWorkerClosureSentinels('bump');
        console.error('[Fontc Worker] applyYjsUpdate error:', e);
        postTypedWorkerError(id, 'applyYjsUpdate', e, {
            success: false
        });
    };
    const run = () => {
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
            const isCacheNeutral =
                parsedResult?.workerCacheStatus?.cacheNeutral === true;
            if (!isCacheNeutral) {
                resetPreviewOverlaySentinels();
            }
            const rustClearedClosure =
                parsedResult?.workerCacheStatus?.layoutClosureCleared === true;
            if (invalidateLayoutClosure !== false || rustClearedClosure) {
                workerCacheState.mainClosure = null;
                workerCacheState.fontCacheEpoch += 1;
            }
        }
        self.postMessage({
            id,
            type: 'applyYjsUpdate',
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
        });
    };
    return runWithWasmInitialized(run, onError);
}

function handleApplyPreviewDrawingOverlayMessage(
    ctx: WorkerMessageContext
): Promise<void> | void {
    const {
        id,
        layerUpdates: drawingUpdates,
        changedGlyphs,
        layerTargets: drawingTargets,
        nonGlyphChangeHints,
        invalidateLayoutClosure
    } = ctx.data;
    const onError = (e: unknown) => {
        console.error('[Fontc Worker] applyPreviewDrawingOverlay error:', e);
        postTypedWorkerError(id, 'applyPreviewDrawingOverlay', e, {
            success: false
        });
    };
    const run = () => {
        const startTime = performance.now();
        const { resultJson, skipped } = stagePreviewDrawingOverlayInWorker({
            layerUpdates: drawingUpdates,
            changedGlyphs,
            layerTargets: drawingTargets,
            nonGlyphChangeHints,
            invalidateLayoutClosure
        });
        self.postMessage({
            id,
            type: 'applyPreviewDrawingOverlay',
            success: true,
            result: resultJson,
            time_taken: performance.now() - startTime,
            skipped
        });
    };
    return runWithWasmInitialized(run, onError);
}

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

const PRE_INIT_HANDLERS: Record<string, WorkerMessageHandler> = {
    ...COMPILE_AND_DEBUG_HANDLERS,
    storeFontJson: handleStoreFontJsonMessage,
    seedYdoc: handleSeedYdocMessage,
    replaceYdocDocuments: handleReplaceYdocDocumentsMessage,
    unloadYdocDocuments: handleUnloadYdocDocumentsMessage,
    applyYjsUpdate: handleApplyYjsUpdateMessage,
    applyPreviewDrawingOverlay: handleApplyPreviewDrawingOverlayMessage,
    clearPreviewDrawingOverlay: (ctx) => {
        const { id } = ctx.data;
        try {
            if (isWasmInitialized()) {
                clear_preview_layer_overlay();
            }
            resetPreviewOverlaySentinels();
            self.postMessage({
                id,
                type: 'clearPreviewDrawingOverlay',
                success: true
            });
        } catch (e: any) {
            console.error(
                '[Fontc Worker] clearPreviewDrawingOverlay error:',
                e
            );
            postTypedWorkerError(id, 'clearPreviewDrawingOverlay', e, {
                success: false
            });
        }
    },
    clearCache: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.clearCache',
                errorMode: 'typed',
                errorLogLabel: 'Error clearing cache',
                markStarted: true
            },
            () => {
                if (isWasmInitialized()) {
                    reset_ydoc_set();
                }
                resetWorkerClosureSentinels('zero');
                self.postMessage({
                    id: ctx.data.id,
                    type: 'clearCache',
                    success: true
                });
            }
        ),
    getMemoryStats: handleGetMemoryStatsMessage
};

const AUTO_INIT_HANDLERS: Record<string, WorkerMessageHandler> = {
    interpolate: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.interpolate',
                errorMode: 'typed',
                errorExtra: { glyphName: ctx.data.glyphName },
                errorLogLabel: 'Interpolation error',
                markStarted: true
            },
            () => {
                const {
                    id,
                    glyphName,
                    location,
                    extrapolate,
                    rootLayerIds: rootDrawingIds
                } = ctx.data;
                const locationJson = serializeLocationJson(location);
                const drawingJson = interpolate_glyph(
                    glyphName,
                    locationJson,
                    extrapolate === true,
                    JSON.stringify(rootDrawingIds || [])
                );
                self.postMessage({
                    id,
                    type: 'interpolate',
                    result: drawingJson,
                    glyphName
                });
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
    getGlyphsJsonBatch: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.getGlyphsJsonBatch',
                errorMode: 'typed',
                errorLogLabel: 'Error hydrating glyph batch'
            },
            () => {
                const { id, glyphNames } = ctx.data as {
                    id: number;
                    glyphNames: string[];
                };
                const glyphsJson = get_glyphs_json_batch(
                    JSON.stringify(Array.isArray(glyphNames) ? glyphNames : [])
                );
                self.postMessage({
                    id,
                    type: 'getGlyphsJsonBatch',
                    glyphsJson
                });
            }
        ),
    getGlyphOutlines: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.getGlyphOutlines',
                errorMode: 'typed',
                errorLogLabel: 'Error getting glyph outlines',
                markStarted: true,
                suppressErrorLog: (msg) => msg.includes('No font loaded')
            },
            () => {
                const { id, glyphNames, location, flattenComponents } =
                    ctx.data;
                const locationJson = serializeLocationJson(location);
                const glyphNamesJson = JSON.stringify(glyphNames);
                const outlinesJson = get_glyphs_outlines(
                    glyphNamesJson,
                    locationJson,
                    flattenComponents
                );
                self.postMessage({
                    id,
                    type: 'getGlyphOutlines',
                    outlinesJson
                });
            }
        ),
    getGlyphOutlinesBinary: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.getGlyphOutlinesBinary',
                errorMode: 'typed',
                errorLogLabel: 'Error getting binary glyph outlines',
                suppressErrorLog: (msg) => msg.includes('No font loaded')
            },
            () => {
                const { id, glyphNames, location } = ctx.data;
                const locationJson = serializeLocationJson(location);
                const glyphNamesJson = JSON.stringify(glyphNames);
                const bytes = get_glyphs_overview_binary(
                    glyphNamesJson,
                    locationJson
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
            }
        ),
    dumpDrawingState: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.dumpDrawingState',
                errorMode: 'typed',
                errorLogLabel: 'dumpDrawingState error'
            },
            () => {
                const { id, layerTargets: drawingTargets } = ctx.data;
                const sanitizedDrawingTargets =
                    sanitizeDumpLayerTargets(drawingTargets);
                const dumpJson = dump_layer_state_json(
                    JSON.stringify(sanitizedDrawingTargets)
                );
                self.postMessage({
                    id,
                    type: 'dumpDrawingState',
                    dumpJson
                });
            }
        ),
    dumpWorkerCacheState: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.dumpWorkerCacheState',
                errorMode: 'typed',
                errorLogLabel: 'dumpWorkerCacheState error'
            },
            () => {
                self.postMessage({
                    id: ctx.data.id,
                    type: 'dumpWorkerCacheState',
                    dumpJson: dump_worker_cache_state_json()
                });
            }
        ),
    booleanOpPaths: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.booleanOpPaths',
                errorMode: 'typed',
                errorLogLabel: 'booleanOpPaths error'
            },
            () => {
                const { id, op, pathSets: rawPathSets, pathsJson } = ctx.data;
                const pathSets = Array.isArray(rawPathSets)
                    ? rawPathSets
                    : typeof pathsJson === 'string'
                      ? JSON.parse(pathsJson)
                      : null;
                if (!Array.isArray(pathSets)) {
                    throw new Error(
                        'Boolean operation expected a path-set list'
                    );
                }
                const results = pathSets.map((paths) =>
                    JSON.parse(boolean_op_paths(op, JSON.stringify(paths)))
                );
                self.postMessage({
                    id,
                    type: 'booleanOpPaths',
                    paths: results
                });
            }
        ),
    filteredBooleanFingerprints: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.filteredBooleanFingerprints',
                errorMode: 'typed',
                errorLogLabel: 'filteredBooleanFingerprints error'
            },
            () => {
                const { id, glyphName } = ctx.data;
                const fingerprints = filtered_boolean_fingerprints(glyphName);
                self.postMessage({
                    id,
                    type: 'filteredBooleanFingerprints',
                    fingerprints
                });
            }
        ),
    sourceWasmOp: (ctx) =>
        runWorkerHandler(
            ctx,
            {
                spanName: 'font.worker.sourceWasmOp',
                errorMode: 'typed',
                errorLogLabel: `sourceWasmOp(${String(ctx.data.op)}) error`
            },
            () => {
                const { id, op, args } = ctx.data as {
                    id: number;
                    op: string;
                    args: string[];
                };
                const fn = Object.prototype.hasOwnProperty.call(
                    SOURCE_WASM_OPS,
                    op
                )
                    ? SOURCE_WASM_OPS[op]
                    : undefined;
                if (!fn) {
                    throw new Error(`Unknown sourceWasmOp: ${op}`);
                }
                const result = fn(...(Array.isArray(args) ? args : []));
                self.postMessage({
                    id,
                    type: 'sourceWasmOp',
                    result
                });
            }
        )
};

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
        if (
            messageKey &&
            Object.prototype.hasOwnProperty.call(PRE_INIT_HANDLERS, messageKey)
        ) {
            const result = PRE_INIT_HANDLERS[messageKey](ctx);
            if (
                result &&
                typeof (result as Promise<void>).then === 'function'
            ) {
                await result;
            }
            return;
        }

        // Protocol 2: Direct messages (from font-compilation.js)
        // Auto-initialize if not already done
        if (!isWasmInitialized()) {
            if (!data?.type) {
                try {
                    await initializeWasm();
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

        if (
            messageKey &&
            Object.prototype.hasOwnProperty.call(AUTO_INIT_HANDLERS, messageKey)
        ) {
            const result = AUTO_INIT_HANDLERS[messageKey](ctx);
            if (
                result &&
                typeof (result as Promise<void>).then === 'function'
            ) {
                await result;
            }
            return;
        }

        console.error('[Fontc Worker] Unknown message type:', data);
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

self.onmessage = (event) => {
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
