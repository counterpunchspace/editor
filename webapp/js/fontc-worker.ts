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

let initialized = false;
let initializationPromise: Promise<string> | null = null;
let cachedBabelfontJsonFingerprint: string | null = null; // Compact fingerprint for storeFontJson dedup
let cachedBaseSubsetKey: string | null = null;
let cachedClosureGlyphCount: number | null = null;
let cachedPreviewBaseSubsetKey: string | null = null;
let cachedPreviewClosureGlyphCount: number | null = null;
let hasStagedPreviewDrawingOverlay = false;
let hasStagedPreviewKerningOverlay = false;
let fontCacheEpoch = 0;
let lastAppliedCompileFeatureOverlay: string | null = null;
const PERF_TRACE_CONTEXT_GLOBAL_KEY = '__cpPerfTraceContext';
const PERF_TRACE_SUFFIX_GLOBAL_KEY = '__cpPerfTraceSuffix';
const MAX_DUMP_DRAWING_TARGETS = 256;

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

function fingerprintFontJson(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < input.length; i += 1) {
        const code = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193);
        h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
        h2 = (h2 << 13) | (h2 >>> 19);
    }
    h2 ^= h2 >>> 16;
    h2 = Math.imul(h2, 0xc2b2ae35);
    h2 ^= h2 >>> 16;
    return `fp:${input.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function resetWorkerClosureSentinels(
    epochAction: 'bump' | 'zero' | 'keep'
): void {
    cachedBabelfontJsonFingerprint = null;
    cachedBaseSubsetKey = null;
    cachedClosureGlyphCount = null;
    cachedPreviewBaseSubsetKey = null;
    cachedPreviewClosureGlyphCount = null;
    hasStagedPreviewDrawingOverlay = false;
    hasStagedPreviewKerningOverlay = false;
    // Force the next compile to resynchronize Rust's COMPILE_FEATURE_OVERLAY,
    // because some reset paths (storeFontJson, seedYdoc with preserveLocalFont,
    // replaceYdocDocuments) do not call clear_font_cache() in Rust.
    lastAppliedCompileFeatureOverlay = null;
    if (epochAction === 'bump') {
        fontCacheEpoch += 1;
    } else if (epochAction === 'zero') {
        fontCacheEpoch = 0;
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
    if (text === lastAppliedCompileFeatureOverlay) {
        return;
    }
    set_compile_feature_overlay(text);
    lastAppliedCompileFeatureOverlay = text;
}

function stagePreviewKerningOverlayInWorker(kerningOverlay: unknown): string {
    const entries = Array.isArray(kerningOverlay) ? kerningOverlay : [];
    const resultJson = set_preview_kerning_overlay(JSON.stringify(entries));
    parseRustResultJson<{ count?: number } | null>(
        resultJson,
        'set_preview_kerning_overlay'
    );
    hasStagedPreviewKerningOverlay = entries.length > 0;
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
        hasStagedPreviewDrawingOverlay = layerUpdates.length > 0;
        if (overlay.invalidateLayoutClosure !== false) {
            cachedPreviewBaseSubsetKey = null;
            cachedPreviewClosureGlyphCount = null;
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
    if (initialized) {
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
    if (initialized) {
        return version();
    }
    if (initializationPromise) {
        return initializationPromise;
    }

    const run = (async () => {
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

            initialized = true;
            const ver = version();
            timelineMark(
                'font.worker.initializeWasm.ready',
                withProcess(traceContext || {}, 'worker', initSpanId)
            );

            return ver;
        } catch (error: any) {
            initializationPromise = null;
            timelineMark(
                'font.worker.initializeWasm.failed',
                withProcess(traceContext || {}, 'worker', initSpanId)
            );
            console.error('[Fontc Worker] Initialization error:', error);
            throw error;
        } finally {
            timelineSpanEnd(initSpanId);
        }
    })();

    initializationPromise = run;
    return run;
}

let workerMessageQueue: Promise<void> | null = null;
let workerMessageActive = false;

async function handleWorkerMessage(event: MessageEvent): Promise<void> {
    workerMessageActive = true;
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

    try {
        // Protocol 1: Type-based messages
        if (data.type === 'init') {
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
            return;
        }

        if (data.type === 'compile') {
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
                    ttfBytes = compile_babelfont(
                        cleanedJson,
                        data.options || {}
                    );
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
            return;
        }

        if (
            data.type === 'compileEditingCached' ||
            data.type === 'previewOverlayAndCompile'
        ) {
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

            try {
                const kerningOverlay = Array.isArray(data.kerningOverlay)
                    ? data.kerningOverlay
                    : Array.isArray(data.overlayLayers?.kerningUpdates)
                      ? data.overlayLayers.kerningUpdates
                      : null;
                if (isFusedPreview) {
                    if (kerningOverlay) {
                        stagePreviewKerningOverlayInWorker(kerningOverlay);
                    } else if (hasStagedPreviewKerningOverlay) {
                        clear_preview_kerning_overlay();
                        hasStagedPreviewKerningOverlay = false;
                    }

                    if (
                        data.overlayLayers &&
                        Array.isArray(data.overlayLayers.layerUpdates) &&
                        data.overlayLayers.layerUpdates.length > 0
                    ) {
                        stagePreviewDrawingOverlayInWorker(data.overlayLayers);
                    } else if (hasStagedPreviewDrawingOverlay) {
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
                }

                timelineMark(
                    'font.worker.compileEditingCached.started',
                    withProcess(
                        messageTraceContext,
                        'worker',
                        compileEditingSpanId
                    )
                );
                const startTime = performance.now();
                const {
                    id,
                    options,
                    subsetGlyphs,
                    subsetKey,
                    layoutClosureKey,
                    fontRevisionKey,
                    _dragActive,
                    _compileSource
                } = compilePayload;
                const _usePreviewDrawingOverlay = Boolean(
                    compilePayload._usePreviewDrawingOverlay ??
                    compilePayload._usePreviewLayerOverlay
                );

                if (
                    compilePayload.babelfontJson !== '__incremental_drawing__'
                ) {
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
                const effectiveSubsetKey = `${fontCacheEpoch}:${incomingLayoutClosureKey}`;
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
                    const currentCachedBaseSubsetKey = _usePreviewDrawingOverlay
                        ? cachedPreviewBaseSubsetKey
                        : cachedBaseSubsetKey;
                    const currentCachedClosureGlyphCount =
                        _usePreviewDrawingOverlay
                            ? cachedPreviewClosureGlyphCount
                            : cachedClosureGlyphCount;
                    let needsPrimeClosure =
                        currentCachedBaseSubsetKey !== effectiveSubsetKey ||
                        currentCachedClosureGlyphCount === null;
                    const isOutlineIncrementalCompile =
                        String(_compileSource || '').startsWith('mouse-drag') ||
                        String(_compileSource || '').startsWith('keyboard');

                    if (
                        needsPrimeClosure &&
                        _usePreviewDrawingOverlay &&
                        isOutlineIncrementalCompile &&
                        cachedBaseSubsetKey === effectiveSubsetKey &&
                        cachedClosureGlyphCount !== null &&
                        adopt_preview_layout_closure_from_last()
                    ) {
                        cachedPreviewBaseSubsetKey = cachedBaseSubsetKey;
                        cachedPreviewClosureGlyphCount =
                            cachedClosureGlyphCount;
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

                        const primedClosureGlyphCount =
                            _usePreviewDrawingOverlay
                                ? prime_preview_layout_closure_cache(
                                      effectiveSubsetKey,
                                      JSON.stringify(baseSubsetGlyphs)
                                  )
                                : prime_layout_closure_cache(
                                      effectiveSubsetKey,
                                      JSON.stringify(baseSubsetGlyphs)
                                  );
                        if (_usePreviewDrawingOverlay) {
                            cachedPreviewClosureGlyphCount =
                                primedClosureGlyphCount;
                            cachedPreviewBaseSubsetKey = effectiveSubsetKey;
                        } else {
                            cachedClosureGlyphCount = primedClosureGlyphCount;
                            cachedBaseSubsetKey = effectiveSubsetKey;
                        }
                        timelineMark(
                            'font.worker.compileEditingCached.primeLayoutClosure.primed'
                        );
                        // Phase A1+A2+A3 benchmark point: layout closure (FEA parse,
                        // glyph-class expansion, multi-round loop) just ran inside WASM.
                        // Phase A5 benchmark point: component-deps expansion also ran.
                        timelineMark(
                            'font.worker.compileEditingCached.primeLayoutClosure.phaseA.computed',
                            { parentSpanId: primeClosureSpanId }
                        );
                    } else {
                        timelineMark(
                            'font.worker.compileEditingCached.primeLayoutClosure.reused'
                        );
                        // Phase A1+A2+A3+A5 were served from cache — useful for
                        // verifying caching effectiveness before/after optimizations.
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
                            if (_usePreviewDrawingOverlay) {
                                cachedPreviewClosureGlyphCount =
                                    closureGlyphCount;
                                cachedPreviewBaseSubsetKey = effectiveSubsetKey;
                            } else {
                                cachedClosureGlyphCount = closureGlyphCount;
                                cachedBaseSubsetKey = effectiveSubsetKey;
                            }
                        }
                    );
                    timelineMark(
                        'font.worker.compileEditingCached.compileCachedFont.resultReady',
                        {
                            parentSpanId: compileCachedSpanId
                        }
                    );
                    // Phase A4 benchmark point: filter-pipeline FEA parses (SubsetLayout +
                    // GlyphsNumberValue) ran on a cache miss inside WASM.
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
                            (_usePreviewDrawingOverlay
                                ? cachedPreviewClosureGlyphCount
                                : cachedClosureGlyphCount) || 0,
                        compileSource: _compileSource
                    },
                    compiledBytes
                );
                timelineMark(
                    'font.worker.compileEditingCached.success',
                    withProcess(
                        messageTraceContext,
                        'worker',
                        compileEditingSpanId
                    )
                );
            } catch (error: unknown) {
                if (isFusedPreview) {
                    // A failed fused preview already mutated PREVIEW_OVERLAY /
                    // PREVIEW_KERNING_OVERLAY before compilation threw; drop
                    // both so subsequent committed compileEditingCached calls
                    // at the same FONT_CACHE_EPOCH never inherit the failed
                    // overlay.
                    cachedPreviewBaseSubsetKey = null;
                    cachedPreviewClosureGlyphCount = null;
                    hasStagedPreviewDrawingOverlay = false;
                    hasStagedPreviewKerningOverlay = false;
                    try {
                        // Clears both PREVIEW_OVERLAY and PREVIEW_KERNING_OVERLAY in Rust.
                        clear_preview_layer_overlay();
                    } catch {
                        // Preserve the primary compile error.
                    }
                }
                timelineMark(
                    'font.worker.compileEditingCached.failed',
                    withProcess(
                        messageTraceContext,
                        'worker',
                        compileEditingSpanId
                    )
                );
                postWorkerError(data.id, error);
            } finally {
                timelineSpanEnd(compileEditingSpanId);
            }
            return;
        }

        if (data.type === 'compileDebugCached') {
            if (!requireInitialized(data.id)) {
                return;
            }

            const compileDebugSpanId = timelineSpanStart(
                'font.worker.compileDebugCached'
            );

            try {
                const startTime = performance.now();
                applyCompileFeatureOverlay(data);
                const {
                    id,
                    options,
                    subsetGlyphs,
                    filename,
                    memoryBudgetBytes
                } = data;
                const baseSubsetGlyphs = Array.isArray(subsetGlyphs)
                    ? subsetGlyphs
                    : null;

                if (!baseSubsetGlyphs) {
                    throw new Error(
                        'compileDebugCached requires subsetGlyphs.'
                    );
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
                timelineMark('font.worker.compileDebugCached.success');
            } catch (error: unknown) {
                timelineMark('font.worker.compileDebugCached.failed');
                postWorkerError(data.id, error);
            } finally {
                timelineSpanEnd(compileDebugSpanId);
            }
            return;
        }

        if (data.type === 'compileCached') {
            if (!requireInitialized(data.id)) {
                return;
            }

            const compileCachedSpanId = timelineSpanStart(
                'font.worker.compileCached'
            );

            try {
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
                timelineMark('font.worker.compileCached.success');
            } catch (error: unknown) {
                timelineMark('font.worker.compileCached.failed');
                postWorkerError(data.id, error);
            } finally {
                timelineSpanEnd(compileCachedSpanId);
            }
            return;
        }

        if (data.type === 'compileBinaryFont') {
            if (!requireInitialized(data.id)) {
                return;
            }

            const compileBinarySpanId = timelineSpanStart(
                'font.worker.compileBinaryFont'
            );

            try {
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
                timelineMark('font.worker.compileBinaryFont.success');
            } catch (error: unknown) {
                timelineMark('font.worker.compileBinaryFont.failed');
                postWorkerError(data.id, error);
            } finally {
                timelineSpanEnd(compileBinarySpanId);
            }
            return;
        }

        if (data.type === 'getDebugCachedFont') {
            if (!requireInitialized(data.id)) {
                return;
            }

            const getDebugFontSpanId = timelineSpanStart(
                'font.worker.getDebugCachedFont'
            );

            try {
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
                timelineMark('font.worker.getDebugCachedFont.success');
            } catch (error: unknown) {
                timelineMark('font.worker.getDebugCachedFont.failed');
                postWorkerError(data.id, error);
            } finally {
                timelineSpanEnd(getDebugFontSpanId);
            }
            return;
        }

        if (data.type === 'inspectDebugCachedFont') {
            handleDebugFontQuery(
                data,
                'inspectDebugCachedFont',
                'inspected',
                inspect_debug_cached_font
            );
            return;
        }

        if (data.type === 'listDebugCachedFontChildren') {
            handleDebugFontQuery(
                data,
                'listDebugCachedFontChildren',
                'listed',
                list_debug_cached_font_children
            );
            return;
        }

        // Bootstrap/rebaseline compatibility path. Steady-state editor commits
        // must use applyYjsUpdate rather than sending a full JSON document.
        if (data.type === 'storeFontJson') {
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

            try {
                timelineMark('font.worker.storeFontJson.started');
                // Ensure WASM is initialized before calling store_font
                if (!initialized) {
                    await initializeWasm();
                }

                const incomingFingerprint = fingerprintFontJson(babelfontJson);
                if (
                    !data.forceStore &&
                    cachedBabelfontJsonFingerprint === incomingFingerprint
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
                cachedBabelfontJsonFingerprint = incomingFingerprint;

                self.postMessage({
                    id,
                    type: 'storeFontJson',
                    success: true,
                    cachedSize: babelfontJson.length,
                    message: `Font cached: ${babelfontJson.length} bytes`
                });
                timelineMark('font.worker.storeFontJson.success');
            } catch (e: any) {
                timelineMark('font.worker.storeFontJson.failed');
                console.error(`[Fontc Worker] Error storing font JSON:`, e);
                const errorText = e?.message || e?.toString?.() || '';
                postJsonParseDiagnostics(
                    'storeFontJson',
                    babelfontJson,
                    errorText
                );

                postTypedWorkerError(id, 'storeFontJson', e);
            } finally {
                timelineSpanEnd(storeSpanId);
            }
            return;
        }

        // ── Yjs-based cache initialisation ──────────────────────────────────
        // seedYdoc: initialise the Rust Y.Doc from a full binary Yjs state
        // and rebuild all caches (CANONICAL_JSON_CACHE, FONT_CACHE, etc.)
        // from the Y.Doc data. Called immediately after openFont (bootstrap).
        // YJS_ONLY: Binary Yjs state sent once as CRDT baseline (N3).
        // No JSON crossing — the Yjs binary update is ~20-40% smaller than
        // the equivalent babelfont JSON and avoids a full JSON roundtrip.
        // Uses init_ydoc_from_state (not seed_ydoc) so canonical caches are
        // populated at seed time, making the worker compile-ready without a
        // separate storeFontJson call.
        if (data.type === 'seedYdoc') {
            const { id, state, documents, preserveLocalFont } = data;
            try {
                if (!initialized) {
                    await initializeWasm();
                }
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
                        state instanceof Uint8Array
                            ? state
                            : new Uint8Array(state);
                    init_ydoc_from_state(ensureCoreUpdateHasGlyphsMap(raw));
                }
                self.postMessage({ id, type: 'seedYdoc', success: true });
            } catch (e: any) {
                if (initialized) {
                    try {
                        reset_ydoc_set();
                    } catch {
                        // Preserve the primary seed error.
                    }
                }
                console.error('[Fontc Worker] seedYdoc error:', e);
                postTypedWorkerError(id, 'seedYdoc', e, { success: false });
            }
            return;
        }

        if (data.type === 'replaceYdocDocuments') {
            const { id, documents, preserveLocalFont } = data;
            try {
                if (!initialized) {
                    await initializeWasm();
                }
                if (!Array.isArray(documents) || !documents.length) {
                    throw new Error(
                        'replaceYdocDocuments requires at least one shard'
                    );
                }
                const seededGlyphIds: string[] = [];
                let hasNonGlyphShard = false;
                for (const document of documents) {
                    if (
                        typeof document.documentId === 'string' &&
                        document.documentId.startsWith('glyph:')
                    ) {
                        seededGlyphIds.push(
                            document.documentId.slice('glyph:'.length)
                        );
                    } else {
                        hasNonGlyphShard = true;
                    }
                }
                // Clear JS-side closure sentinels BEFORE mutating Rust state so
                // a mid-way failure never leaves stale priming keys behind.
                // For glyph-only shard replaces, Rust's
                // `patch_seeded_glyph_shards_into_font_cache` preserves
                // `LAYOUT_CLOSURE_CACHE` / `LAST_LAYOUT_CLOSURE_CACHE_KEY` when
                // membership and components did not change; keep the main
                // subset sentinel warm and rely on
                // `compileFromLastLayoutClosureWithReprime` when Rust did clear
                // it (glyph add/delete/rename or component change).
                if (hasNonGlyphShard) {
                    resetWorkerClosureSentinels('bump');
                } else {
                    cachedBabelfontJsonFingerprint = null;
                    cachedPreviewBaseSubsetKey = null;
                    cachedPreviewClosureGlyphCount = null;
                    hasStagedPreviewDrawingOverlay = false;
                    hasStagedPreviewKerningOverlay = false;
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
            } catch (e: any) {
                resetWorkerClosureSentinels('bump');
                if (initialized) {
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
            }
            return;
        }

        if (data.type === 'unloadYdocDocuments') {
            const { id, documentIds } = data;
            try {
                const ids = Array.isArray(documentIds)
                    ? documentIds.filter(
                          (docId): docId is string =>
                              typeof docId === 'string' &&
                              docId.startsWith('glyph:')
                      )
                    : [];
                if (!initialized || !ids.length) {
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
            return;
        }

        // applyYjsUpdate: apply an incremental binary Yjs update to the Rust Y.Doc
        // and update CANONICAL_JSON_CACHE (partial or full rebuild depending on
        // whether changedGlyphs were supplied).
        // YJS_ONLY (incremental): Only binary Yjs data crosses the
        // boundary. When changedGlyphs is empty, Rust falls back to a full
        // internal Y.Doc→JSON rebuild (FULLJSON_INTERNAL_RUST — candidate for targeted patching).
        if (data.type === 'applyYjsUpdate') {
            const {
                id,
                update,
                changedGlyphs,
                layerTargets: drawingTargets,
                nonGlyphChangeHints,
                glyphRenames,
                invalidateLayoutClosure,
                documentId
            } = data;
            try {
                if (!initialized) {
                    await initializeWasm();
                }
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
                    update instanceof Uint8Array
                        ? update
                        : new Uint8Array(update),
                    updateMetadataJson
                );
                // Parse the result to check whether the update was skipped
                // (e.g. Y.Doc not yet seeded). Avoid mutating JS-side caches
                // when Rust did not actually apply the update — keeping the JS
                // fontCacheEpoch in sync with Rust's FONT_CACHE_EPOCH prevents
                // the next compile from forcing a layout-closure re-prime with
                // stale CANONICAL_JSON_CACHE.
                const parsedResult = parseRustResultJson<{
                    skipped?: string;
                    changedGlyphs?: unknown;
                    workerCacheStatus?: {
                        layoutClosureCleared?: boolean;
                        [key: string]: unknown;
                    };
                } | null>(resultJson, 'apply_yjs_update');
                const wasSkipped = parsedResult?.skipped != null;
                if (!wasSkipped) {
                    cachedBabelfontJsonFingerprint = null;
                    cachedPreviewBaseSubsetKey = null;
                    cachedPreviewClosureGlyphCount = null;
                    hasStagedPreviewDrawingOverlay = false;
                    hasStagedPreviewKerningOverlay = false;
                    // Rust clears the primed layout-closure cache for any
                    // successful no-glyph update because it rebuilds top-level
                    // feature caches from the Y.Doc, and may also clear it
                    // internally (e.g. station pruned from subset, cold sparse
                    // rebuild, or feature refresh). Mirror that invalidation in
                    // the worker-side subset sentinel so the next compile always
                    // re-primes closure state instead of reusing a stale key.
                    const rustClearedClosure =
                        parsedResult?.workerCacheStatus
                            ?.layoutClosureCleared === true;
                    if (
                        invalidateLayoutClosure !== false ||
                        rustClearedClosure
                    ) {
                        cachedBaseSubsetKey = null;
                        cachedClosureGlyphCount = null;
                        fontCacheEpoch += 1;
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
            } catch (e: any) {
                // Rust's apply_yjs_update calls reset_ydoc_set() on rejection,
                // dropping closure and preview caches; mirror that reset here.
                resetWorkerClosureSentinels('bump');
                console.error('[Fontc Worker] applyYjsUpdate error:', e);
                postTypedWorkerError(id, 'applyYjsUpdate', e, {
                    success: false
                });
            }
            return;
        }

        if (data.type === 'applyPreviewDrawingOverlay') {
            const {
                id,
                layerUpdates: drawingUpdates,
                changedGlyphs,
                layerTargets: drawingTargets,
                nonGlyphChangeHints,
                invalidateLayoutClosure
            } = data;
            try {
                if (!initialized) {
                    await initializeWasm();
                }
                const startTime = performance.now();
                const { resultJson, skipped } =
                    stagePreviewDrawingOverlayInWorker({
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
            } catch (e: any) {
                console.error(
                    '[Fontc Worker] applyPreviewDrawingOverlay error:',
                    e
                );
                postTypedWorkerError(id, 'applyPreviewDrawingOverlay', e, {
                    success: false
                });
            }
            return;
        }

        if (data.type === 'clearPreviewDrawingOverlay') {
            const { id } = data;
            try {
                if (!initialized) {
                    await initializeWasm();
                }
                clear_preview_layer_overlay();
                cachedPreviewBaseSubsetKey = null;
                cachedPreviewClosureGlyphCount = null;
                hasStagedPreviewDrawingOverlay = false;
                hasStagedPreviewKerningOverlay = false;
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
            return;
        }

        // Handle cache clear and memory stats BEFORE Protocol 2 auto-init so
        // calling either on a cold worker (e.g. fullFontCompilation before
        // first export) never boots the 20 MB WASM binary needlessly.
        if (data.type === 'clearCache') {
            const { id } = data;
            const clearCacheSpanId = timelineSpanStart(
                'font.worker.clearCache'
            );
            try {
                timelineMark('font.worker.clearCache.started');
                if (initialized) {
                    reset_ydoc_set();
                }
                resetWorkerClosureSentinels('zero');
                self.postMessage({
                    id,
                    type: 'clearCache',
                    success: true
                });
                timelineMark('font.worker.clearCache.success');
            } catch (e: any) {
                timelineMark('font.worker.clearCache.failed');
                console.error('[Fontc Worker] Error clearing cache:', e);
                postTypedWorkerError(id, 'clearCache', e);
            } finally {
                timelineSpanEnd(clearCacheSpanId);
            }
            return;
        }

        if (data.type === 'getMemoryStats') {
            const statsSpanId = timelineSpanStart('font.worker.getMemoryStats');
            const { id } = data;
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
                if (initialized) {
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
            return;
        }

        // Protocol 2: Direct messages (from font-compilation.js)
        // Auto-initialize if not already done
        if (!initialized) {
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

        // Handle interpolation request (check BEFORE compilation)
        if (data.type === 'interpolate') {
            const interpolateSpanId = timelineSpanStart(
                'font.worker.interpolate'
            );
            const {
                id,
                glyphName,
                location,
                extrapolate,
                rootLayerIds: rootDrawingIds
            } = data;

            try {
                timelineMark('font.worker.interpolate.started');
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
                timelineMark('font.worker.interpolate.success');
            } catch (e: unknown) {
                timelineMark('font.worker.interpolate.failed');
                console.error('[Fontc Worker] Interpolation error:', e);
                postTypedWorkerError(id, 'interpolate', e, { glyphName });
            } finally {
                timelineSpanEnd(interpolateSpanId);
            }
            return;
        }

        if (data.type === 'reinterpolateDrawingYjs') {
            const { id, glyphName, layerId: drawingId } = data;
            handleRustYjsBatchMessage(
                'reinterpolateDrawingYjs',
                id,
                () =>
                    reinterpolate_layer_yjs(
                        glyphName,
                        drawingId
                    ) as RustYjsBatchResult
            );
            return;
        }

        if (data.type === 'reinterpolateStationDrawingsYjs') {
            const { id, masterId: stationId } = data;
            handleRustYjsBatchMessage(
                'reinterpolateStationDrawingsYjs',
                id,
                () =>
                    reinterpolate_master_layers_yjs(
                        stationId
                    ) as RustYjsBatchResult
            );
            return;
        }

        if (data.type === 'addStationWithInterpolatedDrawingsYjs') {
            const { id, master: station, interpolationLocations, axes } = data;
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
                                      interpolationLocations.map(
                                          (location) => ({
                                              glyphName: location.glyphName,
                                              designLocation: Object.entries(
                                                  (location.designLocation ??
                                                      {}) as Record<
                                                      string,
                                                      number
                                                  >
                                              )
                                          })
                                      )
                              }
                            : {})
                    });
                    return add_master_with_interpolated_layers_yjs(
                        payload
                    ) as RustYjsBatchResult;
                }
            );
            return;
        }

        if (data.type === 'addAxisWithStationCopiesYjs') {
            const { id, plan } = data;
            handleRustYjsBatchMessage(
                'addAxisWithStationCopiesYjs',
                id,
                () =>
                    add_axis_with_master_copies_yjs(
                        JSON.stringify(plan)
                    ) as RustYjsBatchResult
            );
            return;
        }

        if (data.type === 'refineDrawingSnapshotsYjs') {
            const { id, baseUpdate, overrides, baseUpdates } = data;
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
                // Per-document base packets are passed as they came: a list
                // of {documentId, update} or undefined. Rust refuses others.
                return refine_layer_snapshots_yjs(
                    baseUpdate,
                    JSON.stringify(overrides),
                    baseUpdates
                ) as RustYjsBatchResult;
            });
            return;
        }

        if (data.type === 'removeStationsYjs') {
            const { id, masterIds: stationIds } = data;
            handleRustYjsBatchMessage(
                'removeStationsYjs',
                id,
                () =>
                    remove_masters_yjs(
                        JSON.stringify(stationIds ?? [])
                    ) as RustYjsBatchResult
            );
            return;
        }

        // Handle open font file request
        if (data.type === 'openFont') {
            const { id, filename, contents, packageEntries, projectEntries } =
                data;
            const entryMap = packageEntries || projectEntries;
            let payloadForDebug: string | null = null;

            if (!filename || (!contents && !entryMap)) {
                self.postMessage({
                    id,
                    type: 'openFont',
                    error: 'Missing filename or input contents'
                });
                return;
            }

            const openFontSpanId = timelineSpanStart('font.worker.openFont');

            try {
                timelineMark('font.worker.openFont.started');
                // Opening a new font starts a fresh worker document. Drop any
                // cached subset/layout-closure and Y.Doc state from the previous
                // font so the first editing compile cannot reuse stale priming keys
                // or hold old shards in WASM memory during open.
                reset_ydoc_set();
                resetWorkerClosureSentinels('bump');

                let payload: string | Uint8Array;

                if (entryMap && typeof entryMap === 'object') {
                    payload = prepareOpenFontWasmInput(undefined, entryMap);
                } else {
                    payload = prepareOpenFontWasmInput(contents);
                }

                payloadForDebug =
                    typeof payload === 'string'
                        ? payload
                        : Array.from(payload.subarray(0, 32), (byte) =>
                              String.fromCharCode(byte)
                          ).join('');

                // FULLJSON_NECESSARY (A1/N1): Rust converts .glyphs/.ufo/etc. to
                // babelfont JSON and returns it to JS. There is no incremental CRDT
                // source to read from at font open — the one unavoidable full JSON crossing.
                // Do not store_font here: seedYdoc / init_ydoc_from_state rebuilds
                // worker caches from the JS Y.Doc snapshot so CRDT identities match.
                const babelfontJson = open_font_file(filename, payload);

                self.postMessage({
                    id,
                    type: 'openFont',
                    babelfontJson,
                    filename
                });
                timelineMark('font.worker.openFont.success');
            } catch (e: any) {
                timelineMark('font.worker.openFont.failed');
                console.error(`[Fontc Worker] Error opening font:`, e, {
                    filename,
                    hasContents: contents !== undefined,
                    hasEntryMap: !!entryMap,
                    payloadDebug: payloadForDebug
                        ? payloadDebugPrefix(payloadForDebug)
                        : 'payload-unavailable'
                });
                postTypedWorkerError(id, 'openFont', e);
            } finally {
                timelineSpanEnd(openFontSpanId);
            }
            return;
        }

        // Handle local sparse open (zero monolithic JSON crossing)
        if (data.type === 'openFontSparse') {
            const { id, filename, contents, packageEntries, projectEntries } =
                data;
            const entryMap = packageEntries || projectEntries;

            if (!filename || (!contents && !entryMap)) {
                self.postMessage({
                    id,
                    type: 'openFontSparse',
                    error: 'Missing filename or input contents'
                });
                return;
            }

            const openFontSpanId = timelineSpanStart(
                'font.worker.openFontSparse'
            );

            try {
                timelineMark('font.worker.openFontSparse.started');
                // Mirror openFont (CW-53): clear Rust Y.Doc/caches before
                // input conversion so a malformed entry map cannot leave the
                // worker holding the previous font after main-thread reset.
                reset_ydoc_set();
                resetWorkerClosureSentinels('bump');

                const payload =
                    entryMap && typeof entryMap === 'object'
                        ? prepareOpenFontWasmInput(undefined, entryMap)
                        : prepareOpenFontWasmInput(contents);

                const envelopeJson = open_font_file_sparse(filename, payload);

                // Transfer the raw JSON string directly across postMessage so
                // the main thread parses it once instead of parsing in the
                // worker and structured-cloning thousands of catalog objects.
                self.postMessage({
                    id,
                    type: 'openFontSparse',
                    filename,
                    envelopeJson
                });
                timelineMark('font.worker.openFontSparse.success');
            } catch (e: unknown) {
                timelineMark('font.worker.openFontSparse.failed');
                console.error('[Fontc Worker] Error opening font (sparse):', e);
                postTypedWorkerError(id, 'openFontSparse', e);
            } finally {
                timelineSpanEnd(openFontSpanId);
            }
            return;
        }

        // Handle on-demand batch glyph hydration from FONT_CACHE
        if (data.type === 'getGlyphsJsonBatch') {
            const batchSpanId = timelineSpanStart(
                'font.worker.getGlyphsJsonBatch'
            );
            const { id, glyphNames } = data as {
                id: number;
                glyphNames: string[];
            };
            try {
                const glyphsJson = get_glyphs_json_batch(
                    JSON.stringify(Array.isArray(glyphNames) ? glyphNames : [])
                );
                self.postMessage({
                    id,
                    type: 'getGlyphsJsonBatch',
                    glyphsJson
                });
            } catch (e: unknown) {
                console.error('[Fontc Worker] Error hydrating glyph batch:', e);
                postTypedWorkerError(id, 'getGlyphsJsonBatch', e);
            } finally {
                timelineSpanEnd(batchSpanId);
            }
            return;
        }

        // Handle get glyph outlines request
        if (data.type === 'getGlyphOutlines') {
            const outlinesSpanId = timelineSpanStart(
                'font.worker.getGlyphOutlines'
            );
            const { id, glyphNames, location, flattenComponents } = data;

            try {
                timelineMark('font.worker.getGlyphOutlines.started');
                // Outline fetches now rebuild from Rust's canonical JSON/font cache.
                // Do not gate them on the legacy JS-side cachedBabelfontJson
                // sentinel: incremental Yjs updates keep the Rust cache hot even
                // when no full JSON round-trip has happened in this worker.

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
                timelineMark('font.worker.getGlyphOutlines.success');
            } catch (e: unknown) {
                timelineMark('font.worker.getGlyphOutlines.failed');
                const error = normalizeWorkerError(e).message;
                // Opening a font drops the previous one before the new one is
                // stored; a request in between is expected, not an error.
                if (!error.includes('No font loaded')) {
                    console.error(
                        `[Fontc Worker] Error getting glyph outlines:`,
                        e
                    );
                }
                self.postMessage({
                    id,
                    type: 'getGlyphOutlines',
                    error
                });
            } finally {
                timelineSpanEnd(outlinesSpanId);
            }
            return;
        }

        // Handle compact binary overview outlines request (zero-copy Transferable)
        if (data.type === 'getGlyphOutlinesBinary') {
            const outlinesSpanId = timelineSpanStart(
                'font.worker.getGlyphOutlinesBinary'
            );
            const { id, glyphNames, location } = data;

            try {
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
            } catch (e: unknown) {
                const error = normalizeWorkerError(e).message;
                if (!error.includes('No font loaded')) {
                    console.error(
                        `[Fontc Worker] Error getting binary glyph outlines:`,
                        e
                    );
                }
                self.postMessage({
                    id,
                    type: 'getGlyphOutlinesBinary',
                    error
                });
            } finally {
                timelineSpanEnd(outlinesSpanId);
            }
            return;
        }

        if (data.type === 'dumpDrawingState') {
            const dumpSpanId = timelineSpanStart(
                'font.worker.dumpDrawingState'
            );
            const { id, layerTargets: drawingTargets } = data;

            try {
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
            } catch (e: any) {
                console.error('[Fontc Worker] dumpDrawingState error:', e);
                postTypedWorkerError(id, 'dumpDrawingState', e);
            } finally {
                timelineSpanEnd(dumpSpanId);
            }
            return;
        }

        if (data.type === 'dumpWorkerCacheState') {
            const dumpSpanId = timelineSpanStart(
                'font.worker.dumpWorkerCacheState'
            );
            const { id } = data;

            try {
                self.postMessage({
                    id,
                    type: 'dumpWorkerCacheState',
                    dumpJson: dump_worker_cache_state_json()
                });
            } catch (e: any) {
                console.error('[Fontc Worker] dumpWorkerCacheState error:', e);
                postTypedWorkerError(id, 'dumpWorkerCacheState', e);
            } finally {
                timelineSpanEnd(dumpSpanId);
            }
            return;
        }

        if (data.type === 'booleanOpPaths') {
            const { id, op, pathSets: rawPathSets, pathsJson } = data;
            try {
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
            } catch (e: any) {
                console.error('[Fontc Worker] booleanOpPaths error:', e);
                postTypedWorkerError(id, 'booleanOpPaths', e);
            }
            return;
        }

        if (data.type === 'filteredBooleanFingerprints') {
            const { id, glyphName } = data;
            try {
                const fingerprints = filtered_boolean_fingerprints(glyphName);
                self.postMessage({
                    id,
                    type: 'filteredBooleanFingerprints',
                    fingerprints
                });
            } catch (e: any) {
                console.error(
                    '[Fontc Worker] filteredBooleanFingerprints error:',
                    e
                );
                postTypedWorkerError(id, 'filteredBooleanFingerprints', e);
            }
            return;
        }

        if (data.type === 'sourceWasmOp') {
            const { id, op, args } = data as {
                id: number;
                op: string;
                args: string[];
            };
            try {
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
            } catch (e: unknown) {
                console.error(`[Fontc Worker] sourceWasmOp(${op}) error:`, e);
                postTypedWorkerError(id, 'sourceWasmOp', e);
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
        workerMessageActive = false;
        setWasmPerfTraceContext(null);
        timelineSpanEnd(messageSpanId);
    }
}

// Handle compilation requests - supports both message protocols.
// Serialize messages in strict FIFO order whenever an async handler (such as
// `await initializeWasm()`) is suspended, so subsequent messages cannot race
// `requireInitialized` or clobber `__cpPerfTraceContext`. Synchronous post-init
// messages complete immediately with zero microtask queueing overhead.
self.onmessage = (event) => {
    const run = () => handleWorkerMessage(event);
    if (!workerMessageQueue && !workerMessageActive) {
        const next = run();
        if (!workerMessageActive) {
            return next;
        }
        const tail = next.catch(() => undefined);
        workerMessageQueue = tail;
        void tail.finally(() => {
            if (workerMessageQueue === tail) {
                workerMessageQueue = null;
            }
        });
        return next;
    }
    const next = (workerMessageQueue ?? Promise.resolve()).then(run, run);
    const tail = next.catch(() => undefined);
    workerMessageQueue = tail;
    void tail.finally(() => {
        if (workerMessageQueue === tail) {
            workerMessageQueue = null;
        }
    });
    return next;
};
