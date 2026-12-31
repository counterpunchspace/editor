// Copyright (C) 2025 Yanone
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

// Font Compilation Integration
// Direct .babelfont JSON → TTF compilation (zero file system)
// Based on: DIRECT_PYTHON_RUST_INTEGRATION.md

import { fontInterpolation } from './font-interpolation';
import { editorHealth } from './editor-health-monitor';
import { Logger } from './logger';
import {
    getRustDocHandle,
    isSharedMemoryUnifiedMode as isWasmSharedMemoryUnifiedMode,
    publishRustDocToSharedActiveFont,
    unwrapRustDocProxiesForStructuredClone
} from './rust-doc-store';
import {
    timelineMark,
    timelineSpanEnd,
    timelineSpanStart
} from './perf-timeline';
import { mergeYjsUpdates } from './rust-yrs';
import { fingerprintFontJson } from './font-json-fingerprint';
import {
    adoptUniqueTransferableBytes,
    toTransferableArrayBuffer
} from './transferable-bytes';
import { ensureRustKernelReady, getRustKernelIfReady } from './rust-kernel';
import * as babelfontWasm from '../wasm-dist/babelfont_fontc_web';

export { fingerprintFontJson };

const console = new Logger('FontCompilation');

function normalizeSubsetGlyphs(
    subsetGlyphs: Array<string> | undefined
): string[] {
    return Array.from(
        new Set((subsetGlyphs || []).filter((glyph) => !!glyph))
    ).sort();
}

/** Own a Uint8Array without copying when it already covers a standalone ArrayBuffer. */
export function adoptTransferredUint8Array(bytes: Uint8Array): Uint8Array {
    if (
        bytes.buffer instanceof ArrayBuffer &&
        bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength
    )
        return bytes;
    return bytes.slice();
}

function normalizeCompiledResult(value: unknown): Uint8Array | undefined {
    if (value === undefined || value === null) return undefined;
    if (value instanceof Uint8Array) return adoptTransferredUint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (Array.isArray(value)) return new Uint8Array(value);
    return undefined;
}

interface CompilationOptions {
    skip_kerning: boolean;
    skip_features: boolean;
    skip_metrics: boolean;
    skip_outlines: boolean;
    dont_use_production_names: boolean;
    subset_glyphs?: Array<string>;
    drop_incompatible_paths?: boolean;
    produce_varc_table?: boolean;
    apply_preview_overlay?: boolean;
}

export type StableWorkerStateDependencies = {
    awaitWorkerDocumentSync: () => Promise<void>;
    hasWorkerCacheDocument: () => boolean;
    getWorkerCacheUpdatePromise: () => Promise<void> | null | undefined;
    getFontRevisionKey: () => string;
};

export type StableWorkerStateMessages = {
    unavailable: string;
    notReady: string;
    unstable: string;
};

export type BinaryFontInspectionValue =
    | null
    | string
    | number
    | {
          tag: string;
          minValue: number;
          defaultValue: number;
          maxValue: number;
          flags: number;
      }
    | {
          kind: 'simple';
          contours: number[];
          points: Array<{
              x: number;
              y: number;
              onCurve: boolean;
          }>;
      }
    | {
          kind: 'composite';
          components: Array<{
              gid: number;
              flags: number;
          }>;
      };

export type BinaryFontInspectionResult = {
    values: BinaryFontInspectionValue[];
};

/** Wait until the committed worker state and visible font revision settle. */
export async function awaitStableWorkerState(
    dependencies: StableWorkerStateDependencies,
    messages: StableWorkerStateMessages
): Promise<void> {
    let lastAwaitedCacheUpdate: Promise<void> | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
        const revisionBeforeSync = dependencies.getFontRevisionKey();
        await dependencies.awaitWorkerDocumentSync();
        const pendingCacheUpdate =
            dependencies.getWorkerCacheUpdatePromise() ?? null;
        if (
            pendingCacheUpdate &&
            pendingCacheUpdate !== lastAwaitedCacheUpdate
        ) {
            lastAwaitedCacheUpdate = pendingCacheUpdate;
            await pendingCacheUpdate;
            continue;
        }
        await dependencies.awaitWorkerDocumentSync();
        const cacheUpdateChanged =
            dependencies.getWorkerCacheUpdatePromise() !== pendingCacheUpdate;
        if (
            cacheUpdateChanged ||
            revisionBeforeSync !== dependencies.getFontRevisionKey()
        )
            continue;
        if (!dependencies.hasWorkerCacheDocument())
            throw new Error(messages.notReady);
        return;
    }
    throw new Error(messages.unstable);
}

type ShapeTextWithFontOptions = {
    features?: string[] | string | Record<string, boolean | number | string>;
    variationLocation?: Record<string, number>;
};

type DetailedShapingResult = {
    glyphs: string[];
    gids: number[];
    advances: number[];
    advancesY: number[];
    offsetsX: number[];
    offsetsY: number[];
    clusters: number[];
};

type DestroyableHarfBuzzObject = {
    destroy: () => void;
};

type HarfBuzzBuffer = DestroyableHarfBuzzObject & {
    addText: (text: string) => void;
    guessSegmentProperties: () => void;
    json: () => Array<Record<string, number>>;
};

type HarfBuzzFont = DestroyableHarfBuzzObject & {
    setVariations: (location: Record<string, number>) => void;
};

type HarfBuzzShapingApi = {
    createBlob: (fontBytes: Uint8Array) => DestroyableHarfBuzzObject;
    createFace: (
        blob: DestroyableHarfBuzzObject,
        index: number
    ) => DestroyableHarfBuzzObject;
    createFont: (face: DestroyableHarfBuzzObject) => HarfBuzzFont;
    createBuffer: () => HarfBuzzBuffer;
    shape: (
        font: HarfBuzzFont,
        buffer: HarfBuzzBuffer,
        features?: string
    ) => void;
};

type TimelineTraceContext = {
    process?: string;
    traceId?: string;
    parentSpanId?: string;
    requestId?: string;
    fontRevisionKey?: string;
};

type WorkerLayerOverlayBase = {
    layerUpdates: Array<{
        glyphName: string;
        layerId: string;
        layerData: unknown;
    }>;
    changedGlyphs: string[];
    nonGlyphChangeHints?: string[];
    layerTargets?: Array<{ glyphName: string; layerId: string }>;
    invalidateLayoutClosure?: boolean;
};

type BooleanOpPathSet = Array<{
    closed: boolean;
    nodes: Array<{ x: number; y: number; nodetype: string }>;
}>;

const CANVAS_SUBSET_COMPILATION_OPTIONS: CompilationOptions = {
    skip_kerning: false,
    skip_features: false,
    skip_metrics: false,
    skip_outlines: false,
    dont_use_production_names: true,
    drop_incompatible_paths: true,
    produce_varc_table: true
};

// Compilation target definitions
// All targets use production glyph names by default
const COMPILATION_TARGETS: Record<string, CompilationOptions> = {
    // Default target for user-initiated compilations (Compile button)
    user: {
        skip_kerning: false,
        skip_features: false,
        skip_metrics: false,
        skip_outlines: false,
        dont_use_production_names: false
    },
    // Subset font for canvas display with layout closure.
    // GSUB features included (via layout closure), GPOS retained for mark positioning.
    editing: { ...CANVAS_SUBSET_COMPILATION_OPTIONS },
    full: { ...CANVAS_SUBSET_COMPILATION_OPTIONS }
};

function resolveCompilationOptions(
    target: string | CompilationOptions
): CompilationOptions {
    if (typeof target === 'string') {
        const preset = COMPILATION_TARGETS[target];
        if (!preset) {
            throw new Error(
                `Unknown compilation target: ${target}. Available: ${Object.keys(COMPILATION_TARGETS).join(', ')}`
            );
        }
        return { ...preset };
    }
    return { ...target };
}

const DEFAULT_DEBUG_FONT_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_DEBUG_FONT_CACHE_BYTES = 8 * 1024 * 1024;

function normalizeHarfBuzzFeatures(
    features?: string[] | string | Record<string, boolean | number | string>
): string | undefined {
    if (typeof features === 'string') {
        const trimmed = features.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    if (!Array.isArray(features)) {
        if (!features || typeof features !== 'object') return undefined;
        const normalized = Object.entries(features)
            .map(([tag, value]) => {
                const normalizedTag = tag.trim();
                if (!normalizedTag) return '';
                if (typeof value === 'boolean')
                    return `${normalizedTag}=${value ? 1 : 0}`;
                if (typeof value === 'number' && Number.isFinite(value))
                    return `${normalizedTag}=${value}`;
                if (typeof value === 'string') {
                    const trimmedValue = value.trim();
                    return trimmedValue
                        ? `${normalizedTag}=${trimmedValue}`
                        : '';
                }
                return '';
            })
            .filter((feature) => feature.length > 0);
        return normalized.length > 0 ? normalized.join(',') : undefined;
    }
    const normalized = Array.from(
        new Set(
            features
                .map((feature) =>
                    typeof feature === 'string' ? feature.trim() : ''
                )
                .filter((feature) => feature.length > 0)
        )
    );
    return normalized.length > 0
        ? normalized.map((feature) => `${feature}=1`).join(',')
        : undefined;
}

function hasHarfBuzzShapingApi(
    candidate: unknown
): candidate is HarfBuzzShapingApi {
    if (!candidate || typeof candidate !== 'object') return false;
    const api = candidate as Partial<HarfBuzzShapingApi>;
    return (
        typeof api.createBlob === 'function' &&
        typeof api.createFace === 'function' &&
        typeof api.createFont === 'function' &&
        typeof api.createBuffer === 'function' &&
        typeof api.shape === 'function'
    );
}

export type HarfBuzzLoaderState =
    | { kind: 'idle' }
    | {
          kind: 'loading';
          provider: unknown;
          promise: Promise<HarfBuzzShapingApi>;
      }
    | {
          kind: 'ready';
          provider: unknown;
          api: HarfBuzzShapingApi;
          rawModule: unknown;
      };

let harfBuzzLoaderState: HarfBuzzLoaderState = { kind: 'idle' };

export function getHarfBuzzLoaderState(): Readonly<HarfBuzzLoaderState> {
    return Object.freeze({ ...harfBuzzLoaderState });
}

export function getHarfBuzzRawModule(): unknown {
    return harfBuzzLoaderState.kind === 'ready'
        ? harfBuzzLoaderState.rawModule
        : null;
}

async function createHarfBuzzShapingApi(): Promise<{
    api: HarfBuzzShapingApi;
    rawModule: unknown;
}> {
    // Primary path: pure-Rust harfrust + skrifa inside the shared WASM kernel.
    // Explicit window.createHarfBuzz / window.hbInit overrides are only present
    // in mocked Jest unit tests (hb.js is removed from the browser runtime).
    if (
        typeof window.createHarfBuzz !== 'function' &&
        typeof window.hbInit === 'undefined'
    ) {
        const kernel = await ensureRustKernelReady();
        const compat =
            kernel.createHarfrustHbCompat() as unknown as HarfBuzzShapingApi;
        return { api: compat, rawModule: kernel };
    }
    let rawModule: unknown;
    if (typeof window.createHarfBuzz === 'function')
        rawModule = await window.createHarfBuzz();
    else if (typeof window.hbInit !== 'undefined') {
        rawModule =
            typeof window.hbInit === 'function'
                ? await window.hbInit()
                : await window.hbInit;
    } else throw new Error('HarfRust/HarfBuzz shaping is unavailable.');
    let wrappedApi: unknown;
    if (typeof window.hbjs === 'function') {
        try {
            wrappedApi = window.hbjs(rawModule);
        } catch (error) {
            console.warn(
                '[FontCompilation] Failed to construct hbjs wrapper, trying raw HarfBuzz module fallback',
                error
            );
        }
    }
    if (hasHarfBuzzShapingApi(wrappedApi))
        return { api: wrappedApi, rawModule };
    if (hasHarfBuzzShapingApi(rawModule)) return { api: rawModule, rawModule };
    throw new Error(
        'HarfBuzz shaping API is unavailable (missing createBlob/createFace/createFont/createBuffer/shape).'
    );
}

async function getHarfBuzzShapingApi(): Promise<HarfBuzzShapingApi> {
    const provider =
        typeof window.createHarfBuzz === 'function'
            ? window.createHarfBuzz
            : window.hbInit !== undefined
              ? window.hbInit
              : (getRustKernelIfReady() ?? 'harfrust');
    if (
        harfBuzzLoaderState.kind === 'ready' &&
        harfBuzzLoaderState.provider === provider
    )
        return harfBuzzLoaderState.api;
    if (
        harfBuzzLoaderState.kind === 'loading' &&
        harfBuzzLoaderState.provider === provider
    )
        return harfBuzzLoaderState.promise;
    let loadingState!: Extract<HarfBuzzLoaderState, { kind: 'loading' }>;
    const promise = createHarfBuzzShapingApi().then(
        ({ api, rawModule }) => {
            if (harfBuzzLoaderState === loadingState) {
                harfBuzzLoaderState = {
                    kind: 'ready',
                    provider,
                    api,
                    rawModule
                };
            }
            return api;
        },
        (error) => {
            if (harfBuzzLoaderState === loadingState)
                harfBuzzLoaderState = { kind: 'idle' };
            throw error;
        }
    );
    loadingState = { kind: 'loading', provider, promise };
    harfBuzzLoaderState = loadingState;
    return promise;
}

function getDebugFontCacheBudgetBytes(): number {
    const perfWithMemory = performance as Performance & {
        memory?: {
            jsHeapSizeLimit?: number;
        };
    };
    const heapLimit = perfWithMemory.memory?.jsHeapSizeLimit;
    if (typeof heapLimit === 'number' && Number.isFinite(heapLimit)) {
        return Math.min(
            MAX_DEBUG_FONT_CACHE_BYTES,
            Math.max(1, Math.floor(heapLimit / 8))
        );
    }
    const navWithMemory = navigator as Navigator & {
        deviceMemory?: number;
    };
    if (
        typeof navWithMemory.deviceMemory === 'number' &&
        Number.isFinite(navWithMemory.deviceMemory) &&
        navWithMemory.deviceMemory > 0
    ) {
        return Math.min(
            MAX_DEBUG_FONT_CACHE_BYTES,
            Math.max(
                1,
                Math.floor(
                    (navWithMemory.deviceMemory * 1024 * 1024 * 1024) / 8
                )
            )
        );
    }
    return DEFAULT_DEBUG_FONT_CACHE_BYTES;
}

import { get_glyph_name, get_glyph_order } from './opentype-table-reader';

async function shapeTextWithFontDetailed(
    fontBytes: Uint8Array,
    inputString: string,
    options: ShapeTextWithFontOptions = {}
): Promise<DetailedShapingResult> {
    const hb = await getHarfBuzzShapingApi();
    const blob = hb.createBlob(fontBytes);
    let face: DestroyableHarfBuzzObject | null = null;
    let hbFont: HarfBuzzFont | null = null;
    let buffer: HarfBuzzBuffer | null = null;
    try {
        face = hb.createFace(blob, 0);
        hbFont = hb.createFont(face);
        if (
            options.variationLocation &&
            Object.keys(options.variationLocation).length > 0 &&
            typeof hbFont.setVariations === 'function'
        )
            hbFont.setVariations(options.variationLocation);
        buffer = hb.createBuffer();
        buffer.addText(inputString);
        buffer.guessSegmentProperties();
        const features = normalizeHarfBuzzFeatures(options.features);
        if (features) hb.shape(hbFont, buffer, features);
        else hb.shape(hbFont, buffer);
        const shapedGlyphs = buffer.json();
        const glyphs: string[] = [];
        const gids: number[] = [];
        const advances: number[] = [];
        const advancesY: number[] = [];
        const offsetsX: number[] = [];
        const offsetsY: number[] = [];
        const clusters: number[] = [];
        let glyphOrder: string[] | null = null;
        try {
            glyphOrder = get_glyph_order(fontBytes);
        } catch {
            glyphOrder = null;
        }
        for (const shapedGlyph of shapedGlyphs) {
            const glyphId = Number(shapedGlyph.g || 0);
            let glyphName = '.notdef';
            if (
                glyphOrder &&
                glyphId >= 0 &&
                glyphId < glyphOrder.length &&
                glyphOrder[glyphId]
            )
                glyphName = glyphOrder[glyphId];
            else {
                try {
                    glyphName = get_glyph_name(fontBytes, glyphId) || '.notdef';
                } catch (error) {
                    console.warn(
                        '[FontCompilation] Failed to get name for glyph',
                        glyphId,
                        error
                    );
                }
            }
            glyphs.push(glyphName);
            gids.push(glyphId);
            advances.push(Number(shapedGlyph.ax || 0));
            advancesY.push(Number(shapedGlyph.ay || 0));
            offsetsX.push(Number(shapedGlyph.dx || 0));
            offsetsY.push(Number(shapedGlyph.dy || 0));
            clusters.push(Number(shapedGlyph.cl || 0));
        }
        return {
            glyphs,
            gids,
            advances,
            advancesY,
            offsetsX,
            offsetsY,
            clusters
        };
    } finally {
        buffer?.destroy();
        hbFont?.destroy();
        face?.destroy();
        blob.destroy();
    }
}

/**
 * Shape text with a compiled font buffer and return glyph names
 * This is a lower-level function that works with font bytes directly
 *
 * @param {Uint8Array} fontBytes - Compiled TTF font bytes
 * @param {string} inputString - Text to shape
 * @returns {Promise<Array<string>>} - Array of glyph names
 */
const TERMINAL_WORKER_DOCUMENT_ERROR =
    /(ClockGapError|BrokenDocumentError): document (\S+?)(?::\s|\s+is\s)/;

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a worker error says a document lost an update (`ClockGapError`)
 * or was already broken (`BrokenDocumentError`). Both are terminal: the
 * document is marked broken and nothing retries or reseeds it.
 */
export function isTerminalWorkerDocumentError(error: unknown): boolean {
    const text = errorText(error);
    return (
        text.includes('ClockGapError') || text.includes('BrokenDocumentError')
    );
}

/**
 * The document a terminal worker error names, or `fallbackDocumentId` when
 * the message names none.
 */
export function terminalWorkerErrorDocumentId(
    error: unknown,
    fallbackDocumentId: string
): string {
    const match = TERMINAL_WORKER_DOCUMENT_ERROR.exec(errorText(error));
    return match?.[2] || fallbackDocumentId;
}

/**
 * Mark the document a terminal worker error names as broken in the bridge,
 * so edits to it stop, and return the error to surface. Never retries.
 */
export function markTerminalWorkerDocumentError(
    error: unknown,
    fallbackDocumentId: string
): Error {
    const failure = error instanceof Error ? error : new Error(String(error));
    const documentId = terminalWorkerErrorDocumentId(
        failure,
        fallbackDocumentId
    );
    const bridge =
        typeof window !== 'undefined' ? window.patchSyncEngine : null;
    bridge?.markDocumentBroken(documentId, failure);
    return failure;
}

async function shapeTextWithFont(
    fontBytes: Uint8Array,
    inputString: string
): Promise<Array<string>> {
    const shaped = await shapeTextWithFontDetailed(fontBytes, inputString);
    const glyphNames: Set<string> = new Set();
    for (const glyphName of shaped.glyphs) {
        if (glyphName && glyphName !== '.notdef') glyphNames.add(glyphName);
    }
    return Array.from(glyphNames);
}

export type WorkerDocCacheState =
    | { kind: 'unseeded'; epoch: number; replaceEpoch: number }
    | {
          kind: 'seeding';
          epoch: number;
          replaceEpoch: number;
          inFlight: number;
          queuedMirrors: number;
          loadedIds: Set<string>;
      }
    | {
          kind: 'ready';
          epoch: number;
          replaceEpoch: number;
          seeded: boolean;
          loadedIds: Set<string>;
      }
    | {
          kind: 'mutating';
          epoch: number;
          replaceEpoch: number;
          seeded: boolean;
          inFlight: number;
          queuedMirrors: number;
          loadedIds: Set<string>;
      }
    | {
          kind: 'poisoned';
          epoch: number;
          replaceEpoch: number;
          inFlight: number;
          reason?: unknown;
      };

export type DocSyncQueueState =
    | { kind: 'idle'; epoch: number }
    | {
          kind: 'syncing';
          epoch: number;
          pendingCount: number;
          tail: Promise<void>;
      }
    | { kind: 'failed'; epoch: number; tail: Promise<void>; reason: unknown };

export type WorkerRuntimeState =
    | { kind: 'uninitialized'; worker?: Worker }
    | {
          kind: 'initializing';
          worker: Worker | null;
          promise: Promise<boolean>;
      }
    | { kind: 'ready'; worker: Worker | null }
    | { kind: 'failed'; reason?: unknown };

export type QueuedWorkerDocumentReplace = {
    bytes: Uint8Array;
    reader?: () => Uint8Array | null | undefined;
};

type WorkerDocumentMutationType =
    | 'storeFontJson'
    | 'seedYdoc'
    | 'syncSharedFont'
    | 'replaceYdocDocuments'
    | 'unloadYdocDocuments'
    | 'applyYjsUpdate';

export class FontCompilation {
    private _workerRuntimeState: WorkerRuntimeState;
    connectInterpolation: boolean;
    private _ownsLocalSparseFontCache: boolean;
    pendingCompilations: Map<
        number,
        {
            resolve: (value: any) => void;
            reject: (reason?: any) => void;
            filename: string;
            messageType?: string;
            spanId?: string;
            traceContext?: TimelineTraceContext;
        }
    >;
    compilationId: number;
    private _lastStoredFontFingerprint: string | null;
    private _storeFontJsonInFlight: {
        requestId: number;
        fingerprint: string;
        promise: Promise<unknown>;
    } | null;
    lastEditingSubsetKey: string | null;
    private _workerDocCacheState: WorkerDocCacheState;
    private _docSyncState: DocSyncQueueState;
    private _queuedWorkerDocumentReplaces: Map<
        string,
        QueuedWorkerDocumentReplace
    >;
    private _replaceFlush: {
        epoch: number;
        replaceEpoch: number;
        promise: Promise<unknown>;
    } | null;
    compileFeatureOverlay: string;
    constructor(options?: {
        connectInterpolation?: boolean;
        ownsLocalSparseFontCache?: boolean;
    }) {
        this._workerRuntimeState = { kind: 'uninitialized' };
        this.connectInterpolation = options?.connectInterpolation ?? true;
        this._ownsLocalSparseFontCache =
            options?.ownsLocalSparseFontCache !== false;
        this.pendingCompilations = new Map();
        this.compilationId = 0;
        this._lastStoredFontFingerprint = null;
        this._storeFontJsonInFlight = null;
        this.lastEditingSubsetKey = null;
        this._workerDocCacheState = {
            kind: 'unseeded',
            epoch: 0,
            replaceEpoch: 0
        };
        this._docSyncState = { kind: 'idle', epoch: 0 };
        this._queuedWorkerDocumentReplaces = new Map();
        this._replaceFlush = null;
        this.compileFeatureOverlay = '';
    }
    /** Enqueue or overwrite a pending shard replace with an optional live reader. */
    enqueueWorkerDocumentReplace(
        documentId: string,
        bytes: Uint8Array,
        reader?: () => Uint8Array | null | undefined
    ): void {
        this._queuedWorkerDocumentReplaces.set(
            documentId,
            reader ? { bytes, reader } : { bytes }
        );
    }
    /** Merge a live Yjs delta into any queued shard replace for `documentId`. */
    private mergeUpdateIntoQueuedReplace(
        documentId: string,
        update: Uint8Array
    ): void {
        const queued = this._queuedWorkerDocumentReplaces.get(documentId);
        if (!queued) return;
        this._queuedWorkerDocumentReplaces.set(documentId, {
            ...queued,
            bytes: mergeYjsUpdates([queued.bytes, update])
        });
    }
    /** Drop a single queued shard replace entry. */
    dropQueuedWorkerDocumentReplace(documentId: string): void {
        this._queuedWorkerDocumentReplaces.delete(documentId);
    }
    /** Clear all queued shard replaces and readers atomically. */
    clearQueuedWorkerDocumentReplaces(): void {
        this._queuedWorkerDocumentReplaces.clear();
    }
    /** Whether a shard replace is currently queued for `documentId`. */
    hasQueuedWorkerDocumentReplace(documentId: string): boolean {
        return this._queuedWorkerDocumentReplaces.has(documentId);
    }
    /** Take and clear the current queued shard replace batch atomically. */
    private takeQueuedWorkerDocumentReplaceBatch(): Array<{
        documentId: string;
        bytes: Uint8Array;
        reader?: () => Uint8Array | null | undefined;
    }> {
        const batch = Array.from(
            this._queuedWorkerDocumentReplaces.entries()
        ).map(([documentId, entry]) => ({
            documentId,
            bytes: entry.bytes,
            reader: entry.reader
        }));
        this._queuedWorkerDocumentReplaces.clear();
        return batch;
    }
    /** Current explicit state of the worker runtime lifecycle. */
    get workerRuntimeState(): WorkerRuntimeState {
        return this._workerRuntimeState;
    }
    /** Whether a queued shard-replace flush is currently in flight. */
    get isReplaceFlushing(): boolean {
        return this._replaceFlush !== null;
    }
    /** Thin projection of the active Web Worker instance. */
    get worker(): Worker | null {
        const state = this._workerRuntimeState;
        if (state.kind === 'ready' || state.kind === 'initializing')
            return state.worker;
        if (state.kind === 'uninitialized') return state.worker ?? null;
        return null;
    }
    set worker(nextWorker: Worker | null) {
        const state = this._workerRuntimeState;
        if (nextWorker === null) {
            if (state.kind === 'initializing')
                this._workerRuntimeState = { ...state, worker: null };
            else this._workerRuntimeState = { kind: 'uninitialized' };
            return;
        }
        if (state.kind === 'ready')
            this._workerRuntimeState = { kind: 'ready', worker: nextWorker };
        else if (state.kind === 'initializing')
            this._workerRuntimeState = { ...state, worker: nextWorker };
        else {
            this._workerRuntimeState = {
                kind: 'uninitialized',
                worker: nextWorker
            };
        }
    }
    /** Thin projection for whether the worker is initialized and ready. */
    get isInitialized(): boolean {
        return this._workerRuntimeState.kind === 'ready';
    }
    set isInitialized(ready: boolean) {
        if (ready)
            this._workerRuntimeState = { kind: 'ready', worker: this.worker };
        else if (this._workerRuntimeState.kind === 'ready') {
            this._workerRuntimeState = this._workerRuntimeState.worker
                ? {
                      kind: 'uninitialized',
                      worker: this._workerRuntimeState.worker
                  }
                : { kind: 'uninitialized' };
        }
    }
    /** Current explicit state of the worker document cache and sync gate. */
    get workerDocCacheState(): WorkerDocCacheState {
        return this._workerDocCacheState;
    }
    private getInFlightMutationCount(): number {
        const state = this._workerDocCacheState;
        return state.kind === 'seeding' ||
            state.kind === 'mutating' ||
            state.kind === 'poisoned'
            ? state.inFlight
            : 0;
    }
    private poisonWorkerDocCache(
        reason?: unknown,
        inFlight = this.getInFlightMutationCount()
    ): void {
        const prev = this._workerDocCacheState;
        this._workerDocCacheState = {
            kind: 'poisoned',
            epoch: prev.epoch,
            replaceEpoch: prev.replaceEpoch,
            inFlight,
            reason
        };
    }
    private terminateWorker(worker: Worker | null): void {
        if (!worker) return;
        try {
            worker.onmessage = null;
            worker.onerror = null;
            if (typeof worker.terminate === 'function') worker.terminate();
        } catch {
            // Best-effort worker cleanup
        }
    }
    disposeForUnload(): void {
        const currentWorker = this.worker;
        if (currentWorker) {
            this.terminateWorker(currentWorker);
        }
        this._workerRuntimeState = { kind: 'uninitialized' };
    }
    private incrementQueuedMirrorCount(): void {
        const state = this._workerDocCacheState;
        if (state.kind === 'ready') {
            this._workerDocCacheState = {
                kind: 'mutating',
                epoch: state.epoch,
                replaceEpoch: state.replaceEpoch,
                seeded: state.seeded,
                inFlight: 0,
                queuedMirrors: 1,
                loadedIds: state.loadedIds
            };
            return;
        }
        if (state.kind === 'mutating' || state.kind === 'seeding') {
            this._workerDocCacheState = {
                ...state,
                queuedMirrors: state.queuedMirrors + 1
            };
        }
    }
    private isWorkerDocCacheEpochCurrent(
        epoch: number,
        replaceEpoch: number
    ): boolean {
        return (
            this._workerDocCacheState.epoch === epoch &&
            this._workerDocCacheState.replaceEpoch === replaceEpoch
        );
    }
    private decrementQueuedMirrorCount(
        startEpoch: number,
        startReplaceEpoch: number
    ): void {
        const state = this._workerDocCacheState;
        if (!this.isWorkerDocCacheEpochCurrent(startEpoch, startReplaceEpoch))
            return;
        if (state.kind === 'seeding') {
            this._workerDocCacheState = {
                ...state,
                queuedMirrors: Math.max(0, state.queuedMirrors - 1)
            };
            return;
        }
        if (state.kind === 'mutating') {
            const nextQueued = Math.max(0, state.queuedMirrors - 1);
            if (state.inFlight === 0 && nextQueued === 0) {
                this._workerDocCacheState = {
                    kind: 'ready',
                    epoch: state.epoch,
                    replaceEpoch: state.replaceEpoch,
                    seeded: state.seeded,
                    loadedIds: state.loadedIds
                };
            } else {
                this._workerDocCacheState = {
                    ...state,
                    queuedMirrors: nextQueued
                };
            }
        }
    }
    private deleteWorkerLoadedDocumentId(documentId: string): void {
        const state = this._workerDocCacheState;
        if (
            state.kind === 'seeding' ||
            state.kind === 'ready' ||
            state.kind === 'mutating'
        )
            state.loadedIds.delete(documentId);
    }
    private beginWorkerDocumentMutation(
        messageType: WorkerDocumentMutationType
    ): void {
        const state = this._workerDocCacheState;
        if (messageType === 'seedYdoc' || messageType === 'storeFontJson') {
            // Full seed or JSON store replaces the worker's document set;
            // discard queued shard replaces and bump replaceEpoch so any
            // in-flight pre-replacement sync cannot inject stale shard ids or
            // poison this mutation (CM-2).
            this.clearQueuedWorkerDocumentReplaces();
            this._replaceFlush = null;
            const base = {
                epoch: state.epoch,
                replaceEpoch: state.replaceEpoch + 1,
                inFlight: 1,
                queuedMirrors: 0,
                loadedIds: new Set<string>()
            };
            this._workerDocCacheState =
                messageType === 'seedYdoc'
                    ? { kind: 'seeding', ...base }
                    : { kind: 'mutating', seeded: false, ...base };
            return;
        }
        if (state.kind === 'unseeded' || state.kind === 'ready') {
            this._workerDocCacheState = {
                kind: 'mutating',
                epoch: state.epoch,
                replaceEpoch: state.replaceEpoch,
                seeded: state.kind === 'ready' ? state.seeded : false,
                inFlight: 1,
                queuedMirrors: 0,
                loadedIds: state.kind === 'ready' ? state.loadedIds : new Set()
            };
            return;
        }
        this._workerDocCacheState = {
            ...state,
            inFlight: state.inFlight + 1
        };
    }
    private completeWorkerDocumentMutation(
        messageType: WorkerDocumentMutationType,
        epoch: number,
        replaceEpoch: number,
        data: Record<string, unknown>,
        value: Record<string, unknown> | undefined
    ): void {
        const state = this._workerDocCacheState;
        if (!this.isWorkerDocCacheEpochCurrent(epoch, replaceEpoch)) return;
        const nextInFlight = Math.max(0, this.getInFlightMutationCount() - 1);
        if (messageType === 'applyYjsUpdate') {
            if (value?.skipped === 'ydoc_not_initialized') {
                this.poisonWorkerDocCache('ydoc_not_initialized', nextInFlight);
                return;
            }
            if (!value?.skipped) this.clearLastStoredFontJsonFingerprint();
        } else if (
            messageType === 'seedYdoc' ||
            messageType === 'syncSharedFont' ||
            messageType === 'replaceYdocDocuments'
        )
            this.clearLastStoredFontJsonFingerprint();
        if (state.kind === 'poisoned') {
            this._workerDocCacheState = {
                ...state,
                inFlight: nextInFlight
            };
            return;
        }
        if (state.kind === 'seeding' || state.kind === 'mutating') {
            const updatesLoadedIds =
                messageType === 'replaceYdocDocuments' ||
                (state.kind === 'seeding' && messageType === 'seedYdoc');
            const loadedIds = updatesLoadedIds
                ? this.computeLoadedDocumentIds(
                      messageType,
                      data,
                      state.loadedIds
                  )
                : state.loadedIds;
            const seeded = state.kind === 'seeding' ? true : state.seeded;
            if (nextInFlight === 0 && state.queuedMirrors === 0) {
                this._workerDocCacheState = {
                    kind: 'ready',
                    epoch: state.epoch,
                    replaceEpoch: state.replaceEpoch,
                    seeded,
                    loadedIds
                };
            } else if (state.kind === 'seeding' && nextInFlight === 0) {
                this._workerDocCacheState = {
                    kind: 'mutating',
                    epoch: state.epoch,
                    replaceEpoch: state.replaceEpoch,
                    seeded: true,
                    inFlight: 0,
                    queuedMirrors: state.queuedMirrors,
                    loadedIds
                };
            } else {
                this._workerDocCacheState = {
                    ...state,
                    inFlight: nextInFlight,
                    loadedIds
                };
            }
        }
    }
    private failWorkerDocumentMutation(
        epoch: number,
        replaceEpoch: number,
        reason: unknown
    ): void {
        if (!this.isWorkerDocCacheEpochCurrent(epoch, replaceEpoch)) return;
        const nextInFlight = Math.max(0, this.getInFlightMutationCount() - 1);
        this.poisonWorkerDocCache(reason, nextInFlight);
    }
    /** Whether a `storeFontJson` request is currently in flight. */
    get isStoreFontJsonInFlight(): boolean {
        return this._storeFontJsonInFlight !== null;
    }
    /** Explicitly reset `storeFontJson` dedup and in-flight state. */
    resetStoreFontJsonState(): void {
        this._lastStoredFontFingerprint = null;
        this._storeFontJsonInFlight = null;
    }
    get _docSyncEpoch(): number {
        return this._docSyncState.epoch;
    }
    get _docSyncPendingCount(): number {
        return this._docSyncState.kind === 'syncing'
            ? this._docSyncState.pendingCount
            : 0;
    }
    get _docSyncTail(): Promise<void> | null {
        return this._docSyncState.kind === 'idle'
            ? null
            : this._docSyncState.tail;
    }
    get _docSyncFailedReason(): unknown {
        return this._docSyncState.kind === 'failed'
            ? this._docSyncState.reason
            : undefined;
    }
    /** Whether the tracked worker-document sync chain is latched in failure. */
    hasFailedWorkerDocumentSync(): boolean {
        return this._docSyncState.kind === 'failed';
    }
    private clearLastStoredFontJsonFingerprint(): void {
        this._lastStoredFontFingerprint = null;
    }
    /** Mark whether editing compiles may rely on the worker's current document cache. */
    setWorkerCacheDocumentReady(isReady: boolean): void {
        const state = this._workerDocCacheState;
        if (isReady) {
            const loadedIds =
                state.kind === 'seeding' ||
                state.kind === 'ready' ||
                state.kind === 'mutating'
                    ? state.loadedIds
                    : new Set<string>();
            this._workerDocCacheState = {
                kind: 'ready',
                epoch: state.epoch,
                replaceEpoch: state.replaceEpoch,
                seeded: this.hasSeededWorkerDocuments(),
                loadedIds
            };
        } else {
            // Callers clear readiness when the worker's documents are no
            // longer the bridge's; poison any in-flight document mutation so
            // its resolution cannot reopen readiness before the next seed.
            this.poisonWorkerDocCache();
        }
    }
    /** Whether the bridge's Yjs updates may be applied on this worker's documents. */
    hasSeededWorkerDocuments(): boolean {
        const state = this._workerDocCacheState;
        return (
            state.kind === 'seeding' ||
            ((state.kind === 'ready' || state.kind === 'mutating') &&
                state.seeded)
        );
    }
    /**
     * Run a worker-document mutation strictly after any prior tracked document
     * syncs, with shared epoch fencing, `queuedMirrors` accounting, one-shot
     * handoff release, and synchronous-catch cache poisoning (CM-5).
     */
    private enqueueSerializedWorkerDocumentMutation(
        run: (context: {
            startEpoch: number;
            startReplaceEpoch: number;
            releaseQueuedMirror: () => void;
        }) => Promise<void>
    ): Promise<void> {
        const { epoch, replaceEpoch: rep } = this._workerDocCacheState;
        const previous =
            this._docSyncState.kind === 'idle'
                ? Promise.resolve()
                : this._docSyncState.tail;
        this.incrementQueuedMirrorCount();
        let handedOffToSend = false;
        const releaseQueuedMirror = () => {
            if (!handedOffToSend) {
                handedOffToSend = true;
                this.decrementQueuedMirrorCount(epoch, rep);
            }
        };
        const work = (async () => {
            try {
                await previous.catch(() => undefined);
                if (
                    !this.isWorkerDocCacheEpochCurrent(epoch, rep) ||
                    !this.hasSeededWorkerDocuments()
                )
                    return;
                await run({
                    startEpoch: epoch,
                    startReplaceEpoch: rep,
                    releaseQueuedMirror
                });
            } catch (error) {
                if (this.isWorkerDocCacheEpochCurrent(epoch, rep))
                    this.poisonWorkerDocCache(error);
                throw error;
            } finally {
                releaseQueuedMirror();
            }
        })();
        this.trackWorkerDocumentSync(work);
        return work;
    }
    /**
     * Apply an update the bridge sent, in order behind any seed or sync in
     * flight. Nothing is sent while this worker holds no bridge documents:
     * its next seed reads them whole. A worker that misses one update keeps
     * every later update of that document pending, and a delete applied
     * without its insert leaves records with fields missing.
     */
    mirrorYjsUpdate(message: Record<string, unknown>): Promise<void> {
        if (!this.hasSeededWorkerDocuments()) return Promise.resolve();
        const documentId =
            typeof message.documentId === 'string'
                ? message.documentId
                : undefined;
        if (documentId === 'font-deps' || documentId?.startsWith('catalog:')) {
            // The worker keeps no copy of font-deps or catalog shards, so
            // skip them without flapping worker readiness into 'mutating'.
            return Promise.resolve();
        }
        // CW-12: In shared-memory unified mode, the compile worker holds no
        // Y_DOC; publish the shared Arc pointer via syncSharedFont instead of
        // posting applyYjsUpdate (which throws "holds no font document").
        if (this.isSharedMemoryUnifiedMode()) {
            const changedGlyphs = Array.isArray(message.changedGlyphs)
                ? (message.changedGlyphs.filter(
                      (g): g is string => typeof g === 'string' && g.length > 0
                  ) as string[])
                : [];
            const nonGlyphChangeHints = Array.isArray(
                message.nonGlyphChangeHints
            )
                ? message.nonGlyphChangeHints
                : [];
            const glyphRenames = Array.isArray(message.glyphRenames)
                ? message.glyphRenames
                : [];
            if (
                changedGlyphs.length === 0 &&
                glyphRenames.length === 0 &&
                message.invalidateLayoutClosure !== true &&
                nonGlyphChangeHints.length > 0 &&
                nonGlyphChangeHints.every((h) => h === 'cache-neutral')
            ) {
                return Promise.resolve();
            }
            const touchedGlyphSet = new Set<string>(changedGlyphs);
            for (const rename of glyphRenames) {
                if (
                    rename &&
                    typeof rename === 'object' &&
                    typeof (rename as { oldName?: unknown }).oldName ===
                        'string' &&
                    (rename as { oldName: string }).oldName.length > 0
                ) {
                    touchedGlyphSet.add(
                        (rename as { oldName: string }).oldName
                    );
                }
                if (
                    rename &&
                    typeof rename === 'object' &&
                    typeof (rename as { newName?: unknown }).newName ===
                        'string' &&
                    (rename as { newName: string }).newName.length > 0
                ) {
                    touchedGlyphSet.add(
                        (rename as { newName: string }).newName
                    );
                }
            }
            const touchedGlyphs = [...touchedGlyphSet];
            const isGlyphOrderOnlyBatch =
                changedGlyphs.length > 0 &&
                glyphRenames.length === 0 &&
                message.invalidateLayoutClosure !== true &&
                nonGlyphChangeHints.length > 0 &&
                nonGlyphChangeHints.every(
                    (h) =>
                        h === 'top-level:glyphOrder' ||
                        h === 'top-level:glyphCatalog' ||
                        h === 'cache-neutral'
                );
            const isPureGlyphOnlyBatch =
                changedGlyphs.length > 0 &&
                glyphRenames.length === 0 &&
                nonGlyphChangeHints.every((h) => h === 'cache-neutral') &&
                typeof documentId === 'string' &&
                documentId.startsWith('glyph:');
            const metaChanged =
                !isGlyphOrderOnlyBatch &&
                !isPureGlyphOnlyBatch &&
                (message.invalidateLayoutClosure === true ||
                    nonGlyphChangeHints.some((h) => h !== 'cache-neutral') ||
                    glyphRenames.length > 0 ||
                    !documentId ||
                    !documentId.startsWith('glyph:'));
            const glyphTopologyOnly =
                touchedGlyphs.length > 0 &&
                nonGlyphChangeHints.every(
                    (h) =>
                        h === 'top-level:glyphOrder' ||
                        h === 'top-level:glyphCatalog' ||
                        h === 'cache-neutral'
                ) &&
                (glyphRenames.length > 0 ||
                    isGlyphOrderOnlyBatch ||
                    (metaChanged && !isPureGlyphOnlyBatch));
            return this.syncSharedFont({
                changedGlyphs: glyphTopologyOnly
                    ? touchedGlyphs
                    : changedGlyphs,
                metaChanged,
                invalidateLayoutClosure:
                    message.invalidateLayoutClosure === true,
                ...(glyphTopologyOnly
                    ? { glyphTopologyOnly: true }
                    : undefined),
                skipPublish: message.skipPublish === true
            }).then(() => {});
        }
        return this.enqueueSerializedWorkerDocumentMutation(
            async ({
                startEpoch: epoch,
                startReplaceEpoch: rep,
                releaseQueuedMirror
            }) => {
                // CM-1: If a catch-up whole-document replace is queued for this
                // documentId, flush it BEFORE posting applyYjsUpdate so deltas
                // whose clocks depend on the catch-up checkpoint cannot trigger
                // a terminal ClockGapError in Rust.
                const effectiveDocumentId = documentId ?? 'font-core';
                if (this.hasQueuedWorkerDocumentReplace(effectiveDocumentId)) {
                    await this.flushQueuedWorkerDocumentReplace(
                        effectiveDocumentId,
                        {
                            skipSyncTracking: true,
                            mergeUpdate:
                                message.update instanceof Uint8Array
                                    ? message.update
                                    : undefined
                        }
                    );
                } else {
                    await this.ensureWorkerHoldsDocument(
                        documentId,
                        undefined,
                        { skipSyncTracking: true }
                    );
                }
                if (
                    !this.isWorkerDocCacheEpochCurrent(epoch, rep) ||
                    !this.hasSeededWorkerDocuments()
                )
                    return;
                let result;
                try {
                    const sendPromise = this.sendMessage(
                        {
                            ...message,
                            type: 'applyYjsUpdate'
                        },
                        undefined,
                        { skipSyncTracking: true }
                    );
                    // sendMessage synchronously transitioned state out of ready.
                    releaseQueuedMirror();
                    result = await sendPromise;
                } catch (error) {
                    if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
                    if (isTerminalWorkerDocumentError(error)) {
                        throw markTerminalWorkerDocumentError(
                            error,
                            documentId ?? 'font-core'
                        );
                    }
                    throw error;
                }
                if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
                if (result?.skipped === 'ydoc_not_initialized') {
                    this.setWorkerCacheDocumentReady(false);
                    throw new Error(
                        `The compile worker holds no font document, so it refused the update for ${documentId ?? 'font-core'}.`
                    );
                }
            }
        );
    }
    /** Whether the worker holds `documentId` whole (seeded or replaced). */
    workerHoldsDocument(documentId: string): boolean {
        const state = this._workerDocCacheState;
        return (
            (state.kind === 'seeding' ||
                state.kind === 'ready' ||
                state.kind === 'mutating') &&
            state.loadedIds.has(documentId)
        );
    }
    /**
     * Flush a single queued catch-up replace for `documentId` ahead of an
     * imminent `applyYjsUpdate`, so deltas whose clocks depend on the catch-up
     * checkpoint cannot trigger a terminal `ClockGapError` in Rust (CM-1).
     */
    async flushQueuedWorkerDocumentReplace(
        documentId: string,
        options?: {
            skipSyncTracking?: boolean;
            mergeUpdate?: Uint8Array;
        }
    ): Promise<boolean> {
        const queued = this._queuedWorkerDocumentReplaces.get(documentId);
        if (!queued) return false;
        this._queuedWorkerDocumentReplaces.delete(documentId);
        if (
            this.getActiveRustDocHandle() !== null &&
            this.isSharedMemoryUnifiedMode()
        ) {
            const preserveLocalFont = this.shouldPreserveLocalFont(undefined);
            await this.syncSharedFont({
                changedGlyphs: [],
                metaChanged: !preserveLocalFont,
                mergeIntoExisting: preserveLocalFont,
                skipSyncTracking: options?.skipSyncTracking
            });
            return true;
        }
        const current = queued.reader?.();
        const replaceBytes = current?.length
            ? current
            : options?.mergeUpdate && queued.bytes.length
              ? mergeYjsUpdates([queued.bytes, options.mergeUpdate])
              : queued.bytes;
        if (!replaceBytes.length) {
            this.deleteWorkerLoadedDocumentId(documentId);
            return false;
        }
        await this.replaceWorkerDocuments(
            [{ documentId, bytes: replaceBytes }],
            options?.skipSyncTracking ? { skipSyncTracking: true } : undefined
        );
        return true;
    }
    /**
     * Send a glyph document's whole state before the first Yjs update for
     * it. The worker refuses an update for a glyph document it does not
     * hold; the whole state comes from the bridge, which already contains
     * the update about to be sent, so applying that update after it changes
     * nothing. Throws when the bridge has no state for the document.
     */
    async ensureWorkerHoldsDocument(
        documentId: string | undefined,
        readWholeState: (
            documentId: string
        ) => Uint8Array | null | undefined = (id) =>
            typeof window !== 'undefined'
                ? window.patchSyncEngine?.encodeDocumentState(id)
                : undefined,
        options?: { skipSyncTracking?: boolean }
    ): Promise<void> {
        const effectiveDocumentId = documentId || 'font-core';
        if (this.hasQueuedWorkerDocumentReplace(effectiveDocumentId)) {
            await this.flushQueuedWorkerDocumentReplace(
                effectiveDocumentId,
                options
            );
            return;
        }
        if (
            !documentId ||
            !documentId.startsWith('glyph:') ||
            this.workerHoldsDocument(documentId)
        )
            return;
        const bytes = readWholeState(documentId);
        if (!bytes?.length) {
            throw new Error(
                `Cannot send an update for ${documentId} to the compile worker: it does not hold that document, and the editor has no state to send it first.`
            );
        }
        await this.replaceWorkerDocuments([{ documentId, bytes }], options);
    }
    /** Return whether the worker already holds a document suitable for editing compiles. */
    hasWorkerCacheDocument(): boolean {
        return (
            this._workerDocCacheState.kind === 'ready' &&
            this._queuedWorkerDocumentReplaces.size === 0
        );
    }
    /** Return whether a live Web Worker is attached for fused preview+compile RPCs. */
    supportsFusedPreviewCompile(): boolean {
        return !!this.worker;
    }
    hasPendingWorkerDocumentSync(): boolean {
        return this._docSyncState.kind === 'syncing';
    }
    trackWorkerDocumentSync(syncPromise: Promise<unknown>): Promise<unknown> {
        const { epoch, replaceEpoch: rep } = this._workerDocCacheState;
        const prevState = this._docSyncState;
        const sameEpoch = prevState.epoch === epoch;
        const sameEpochPrev =
            sameEpoch && prevState.kind !== 'idle'
                ? prevState.tail.catch(() => undefined)
                : Promise.resolve();
        const nextCount =
            sameEpoch && prevState.kind === 'syncing'
                ? prevState.pendingCount + 1
                : 1;
        let failureReason: unknown;
        const settledNext = Promise.resolve(syncPromise)
            .then(() => undefined)
            .catch((error) => {
                failureReason = error;
                if (this.isWorkerDocCacheEpochCurrent(epoch, rep))
                    this.poisonWorkerDocCache(error);
                throw error;
            });
        const nextTail = sameEpochPrev.then(() => settledNext);
        // Callers that await the sync still see a failure; the stored chain
        // itself must not surface as an unhandled rejection while nobody
        // waits on it (the failed sender recovers by reseeding).
        nextTail.catch(() => undefined);
        this._docSyncState = {
            kind: 'syncing',
            epoch,
            pendingCount: nextCount,
            tail: nextTail
        };
        const finishSync = (failed: boolean) => {
            const cur = this._docSyncState;
            if (cur.kind !== 'syncing' || cur.epoch !== epoch) return;
            const remaining = Math.max(0, cur.pendingCount - 1);
            if (remaining > 0) {
                this._docSyncState = {
                    kind: 'syncing',
                    epoch,
                    pendingCount: remaining,
                    tail: cur.tail
                };
                return;
            }
            if (cur.tail === nextTail && failed) {
                this._docSyncState = {
                    kind: 'failed',
                    epoch,
                    tail: nextTail,
                    reason:
                        failureReason ??
                        new Error('Worker document sync failed')
                };
            } else {
                this._docSyncState = { kind: 'idle', epoch };
            }
        };
        void nextTail.then(
            () => finishSync(false),
            () => finishSync(true)
        );
        return syncPromise;
    }
    async awaitWorkerDocumentSync(): Promise<void> {
        while (true) {
            const before = this._docSyncState;
            if (before.kind === 'idle') return;
            const tail = before.tail;
            await tail;
            const after = this._docSyncState;
            if (after.kind === 'idle' || after.tail === tail) return;
        }
    }
    /**
     * Wait until queued catch-up replaces have landed in the worker.
     * `scheduleReplaceWorkerDocument` only posts after a microtask, so a
     * compile in the same turn can still see `workerCacheDocumentReady`.
     * Do not call this from the replace flush itself — it awaits the
     * in-flight seed/apply sync, not this loop.
     */
    private getCurrentEpochReplaceFlush(): Promise<unknown> | null {
        const flush = this._replaceFlush;
        if (
            !flush ||
            !this.isWorkerDocCacheEpochCurrent(flush.epoch, flush.replaceEpoch)
        )
            return null;
        return flush.promise;
    }
    async awaitWorkerDocumentReadyForCompile(): Promise<void> {
        while (true) {
            await this.awaitWorkerDocumentSync();
            const flush = this.getCurrentEpochReplaceFlush();
            if (flush) {
                // A replace that failed left the worker without that
                // document's current state; the compile must not run on it.
                await flush;
                continue;
            }
            if (this._queuedWorkerDocumentReplaces.size > 0) {
                await Promise.resolve();
                continue;
            }
            if (this._docSyncState.kind === 'syncing') continue;
            return;
        }
    }
    async requireWorkerDocumentReadyForCompile(
        errorMessage: string
    ): Promise<void> {
        await this.awaitWorkerDocumentReadyForCompile();
        while (
            this._docSyncState.kind === 'syncing' ||
            this._queuedWorkerDocumentReplaces.size > 0 ||
            this.getCurrentEpochReplaceFlush() !== null
        )
            await this.awaitWorkerDocumentReadyForCompile();
        if (this._workerDocCacheState.kind !== 'ready')
            throw new Error(errorMessage);
    }
    private async ensureInitialized(
        errorMessage = 'babelfont-fontc WASM not available. Run ./build-fontc-wasm.sh and serve with CORS headers.'
    ): Promise<void> {
        if (this.isInitialized) return;
        const initialized = await this.initialize();
        if (!initialized) throw new Error(errorMessage);
    }
    private async runSeedWorkerMutation(
        buildPayload: () => Record<string, unknown>
    ): Promise<void> {
        // CW-211: Enter 'seeding' and chain on `_docSyncTail` synchronously
        // BEFORE any `await this.ensureInitialized()`. Otherwise a
        // `mirrorYjsUpdate` arriving while the worker boots (or during the
        // microtask yield) sees an unseeded/pre-seed state and is either
        // dropped or overwritten by the stale snapshot, causing a terminal
        // ClockGapError on the next update.
        this.beginWorkerDocumentMutation('seedYdoc');
        const { epoch, replaceEpoch: rep } = this._workerDocCacheState;
        const seedWork = (async () => {
            let sendStarted = false;
            try {
                if (!this.isInitialized) await this.ensureInitialized();
                if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
                if (!this.worker) throw new Error('Worker not initialized');
                sendStarted = true;
                const seedResult = await this.sendMessage(
                    buildPayload(),
                    undefined,
                    { skipSyncTracking: true, mutationStarted: true }
                );
                if (seedResult?.error) {
                    if (this.isWorkerDocCacheEpochCurrent(epoch, rep))
                        this.setWorkerCacheDocumentReady(false);
                    throw new Error(
                        `Failed to seed worker Yjs document: ${seedResult.error}`
                    );
                }
            } catch (error) {
                if (!sendStarted)
                    this.failWorkerDocumentMutation(epoch, rep, error);
                throw error;
            }
        })();
        this.trackWorkerDocumentSync(seedWork);
        await seedWork;
    }
    /** Return whether main thread and compile worker share 1 unified Rust font in SharedArrayBuffer memory. */
    isWorkerDocReadySynchronously(): boolean {
        return (
            this._workerDocCacheState.kind === 'ready' &&
            this._docSyncState.kind === 'idle' &&
            this._queuedWorkerDocumentReplaces.size === 0 &&
            this.getCurrentEpochReplaceFlush() === null
        );
    }
    canPipelineBehindPostedSyncSharedFont(): boolean {
        return (
            this.isSharedMemoryUnifiedMode() &&
            this.isInitialized &&
            this.worker !== null &&
            this._workerDocCacheState.kind === 'mutating' &&
            this._workerDocCacheState.seeded &&
            this._workerDocCacheState.queuedMirrors === 0 &&
            this._inFlightSyncSharedFontCount > 0 &&
            this._inFlightSyncSharedFontCount ===
                this._workerDocCacheState.inFlight &&
            this._docSyncState.kind === 'syncing' &&
            this._docSyncState.pendingCount ===
                this._inFlightSyncSharedFontCount &&
            this._queuedWorkerDocumentReplaces.size === 0 &&
            this.getCurrentEpochReplaceFlush() === null
        );
    }
    isSharedMemoryUnifiedMode(): boolean {
        return (
            this.connectInterpolation &&
            Boolean(this.worker) &&
            isWasmSharedMemoryUnifiedMode()
        );
    }
    /**
     * True when the worker is already in shared-memory unified mode OR will
     * enter it once `initialize()` completes (main-thread WASM already has
     * shared memory and `Worker`/`SharedArrayBuffer` exist). Lets bridge init
     * skip encoding all Y.Docs to binary while `fontc-worker` is still booting.
     */
    willUseSharedMemoryUnifiedMode(): boolean {
        if (this.isSharedMemoryUnifiedMode()) return true;
        return (
            this.connectInterpolation &&
            typeof Worker !== 'undefined' &&
            typeof SharedArrayBuffer !== 'undefined' &&
            getRustKernelIfReady()?.isSharedMemory === true
        );
    }
    private getActiveRustDocHandle(): number | null {
        if (typeof window === 'undefined') return null;
        const snapshot =
            window.patchSyncEngine?.getFontJsonSnapshot?.() ??
            window.currentFontModel?.getRustDocView?.() ??
            window.fontManager?.currentFont?.fontModel?.getRustDocView?.();
        return getRustDocHandle(snapshot);
    }
    /**
     * Publish the main thread's `DOC_STORE` `Arc<babelfont::Glyph>` pointers into
     * `SHARED_ACTIVE_FONT` (~2 µs for glyph edits) and notify `fontc-worker` to
     * invalidate derived caches — zero Yjs bytes sent, zero worker Y.Doc or
     * `FONT_CACHE` allocation.
     */
    private _inFlightSyncSharedFontCount = 0;
    private _syncSharedFontPostedSeq = 0;
    getSyncSharedFontPostedSeq(): number {
        return this._syncSharedFontPostedSeq;
    }
    async syncSharedFont(options?: {
        changedGlyphs?: string[];
        metaChanged?: boolean;
        invalidateLayoutClosure?: boolean;
        clearOutlines?: boolean;
        clearLigatureOutlinesOnly?: boolean;
        glyphTopologyOnly?: boolean;
        mergeIntoExisting?: boolean;
        skipSyncTracking?: boolean;
        skipPublish?: boolean;
    }): Promise<boolean> {
        const handle = this.getActiveRustDocHandle();
        if (handle === null || !this.isSharedMemoryUnifiedMode()) return false;
        if (!options?.skipPublish) {
            const mergeIntoExisting =
                options?.mergeIntoExisting ??
                (this._ownsLocalSparseFontCache &&
                    window.fontManager?.isLocalSparseFont?.() === true);
            const canUseDeltaPublish =
                !options?.metaChanged ||
                Boolean(options?.glyphTopologyOnly) ||
                Boolean(options?.clearLigatureOutlinesOnly);
            publishRustDocToSharedActiveFont(
                handle,
                mergeIntoExisting,
                canUseDeltaPublish ? options?.changedGlyphs : undefined
            );
        }
        const { epoch, replaceEpoch: rep } = this._workerDocCacheState;
        const syncWork = (async () => {
            if (!this.isInitialized || !this.worker) {
                await this.ensureInitialized();
            }
            if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
            this._inFlightSyncSharedFontCount += 1;
            this._syncSharedFontPostedSeq += 1;
            try {
                const result = await this.sendMessage(
                    {
                        type: 'syncSharedFont',
                        changedGlyphs: options?.changedGlyphs ?? [],
                        metaChanged: options?.metaChanged ?? false,
                        ...(options?.invalidateLayoutClosure !== undefined
                            ? {
                                  invalidateLayoutClosure:
                                      options.invalidateLayoutClosure
                              }
                            : undefined),
                        ...(options?.clearOutlines !== undefined
                            ? { clearOutlines: options.clearOutlines }
                            : undefined),
                        ...(options?.clearLigatureOutlinesOnly !== undefined
                            ? {
                                  clearLigatureOutlinesOnly:
                                      options.clearLigatureOutlinesOnly
                              }
                            : undefined),
                        ...(options?.glyphTopologyOnly !== undefined
                            ? {
                                  glyphTopologyOnly: options.glyphTopologyOnly
                              }
                            : undefined)
                    },
                    undefined,
                    { skipSyncTracking: true }
                );
                if (result?.error) {
                    throw new Error(
                        `Failed to sync shared font on worker: ${result.error}`
                    );
                }
            } finally {
                if (this._workerDocCacheState.epoch === epoch) {
                    this._inFlightSyncSharedFontCount = Math.max(
                        0,
                        this._inFlightSyncSharedFontCount - 1
                    );
                }
            }
        })();
        if (!options?.skipSyncTracking) this.trackWorkerDocumentSync(syncWork);
        await syncWork;
        return true;
    }
    async seedWorkerYDocFromState(
        state: Uint8Array | ArrayBufferLike | null | undefined,
        _options?: { skipInitAwait?: boolean }
    ): Promise<void> {
        if (!state) {
            this.poisonWorkerDocCache(
                new Error('Cannot seed worker Yjs document without state')
            );
            throw new Error('Cannot seed worker Yjs document without state');
        }
        await this.runSeedWorkerMutation(() => {
            const handle = this.getActiveRustDocHandle();
            if (handle !== null && this.isSharedMemoryUnifiedMode()) {
                publishRustDocToSharedActiveFont(handle, false);
                return {
                    type: 'syncSharedFont',
                    changedGlyphs: [],
                    metaChanged: true
                };
            }
            return {
                type: 'seedYdoc',
                state:
                    state instanceof Uint8Array ? state : new Uint8Array(state)
            };
        });
    }
    private shouldPreserveLocalFont(options?: {
        preserveLocalFont?: boolean;
    }): boolean {
        return (
            options?.preserveLocalFont ??
            (this._ownsLocalSparseFontCache &&
                window.fontManager?.isLocalSparseFont?.() === true)
        );
    }
    private publishSharedFontForSeed(
        handle: number,
        options?: { preserveLocalFont?: boolean }
    ): Record<string, unknown> {
        publishRustDocToSharedActiveFont(
            handle,
            this.shouldPreserveLocalFont(options)
        );
        return {
            type: 'syncSharedFont',
            changedGlyphs: [],
            metaChanged: true
        };
    }
    private buildWorkerDocumentPayload(
        type: 'seedYdoc' | 'replaceYdocDocuments',
        documents: Array<{ documentId: string; bytes: Uint8Array }>,
        options?: {
            preserveLocalFont?: boolean;
            skipRebuildFontCache?: boolean;
        }
    ): Record<string, unknown> {
        const preserveLocalFont = this.shouldPreserveLocalFont(options);
        return {
            type,
            ...(preserveLocalFont ? { preserveLocalFont: true } : undefined),
            ...(options?.skipRebuildFontCache
                ? { skipRebuildFontCache: true }
                : undefined),
            documents: documents.map((document) => ({
                documentId: document.documentId,
                state: document.bytes
            }))
        };
    }
    async seedWorkerFromSharedMemory(options?: {
        preserveLocalFont?: boolean;
    }): Promise<void> {
        await this.runSeedWorkerMutation(() => {
            const handle = this.getActiveRustDocHandle();
            if (handle === null || !this.isSharedMemoryUnifiedMode()) {
                throw new Error(
                    'seedWorkerFromSharedMemory requires active shared-memory unified mode'
                );
            }
            return this.publishSharedFontForSeed(handle, options);
        });
    }
    async seedWorkerDocumentSet(
        documents: Array<{ documentId: string; bytes: Uint8Array }>,
        options?: { preserveLocalFont?: boolean; skipInitAwait?: boolean }
    ): Promise<void> {
        if (!documents.length) {
            this.poisonWorkerDocCache(
                new Error('Cannot seed worker document set without shards')
            );
            throw new Error('Cannot seed worker document set without shards');
        }
        await this.runSeedWorkerMutation(() => {
            const handle = this.getActiveRustDocHandle();
            if (handle !== null && this.isSharedMemoryUnifiedMode())
                return this.publishSharedFontForSeed(handle, options);
            return this.buildWorkerDocumentPayload(
                'seedYdoc',
                documents,
                options
            );
        });
    }
    /**
     * Replace one or more worker shards from encoded Yjs snapshots.
     * Used for cloud catch-up and on-demand local sparse glyph hydration.
     */
    async replaceWorkerDocuments(
        documents: Array<{ documentId: string; bytes: Uint8Array }>,
        options?: { preserveLocalFont?: boolean; skipSyncTracking?: boolean }
    ): Promise<void> {
        if (!documents.length) return;
        const handle = this.getActiveRustDocHandle();
        if (handle !== null && this.isSharedMemoryUnifiedMode()) {
            const preserveLocalFont = this.shouldPreserveLocalFont(options);
            const allGlyphOnly = documents.every((doc) =>
                doc.documentId.startsWith('glyph:')
            );
            const changedGlyphs = allGlyphOnly
                ? documents
                      .map((doc) =>
                          window.patchSyncEngine?.glyphNameForId?.(
                              doc.documentId.slice('glyph:'.length)
                          )
                      )
                      .filter(
                          (name): name is string =>
                              typeof name === 'string' && name.length > 0
                      )
                : [];
            const useDeltaSync =
                preserveLocalFont === true &&
                allGlyphOnly &&
                changedGlyphs.length === documents.length;
            await this.syncSharedFont({
                changedGlyphs: useDeltaSync ? changedGlyphs : [],
                metaChanged: useDeltaSync ? false : !preserveLocalFont,
                mergeIntoExisting: preserveLocalFont,
                skipSyncTracking: options?.skipSyncTracking
            });
            return;
        }
        for (const document of documents) {
            if (!document.documentId || !document.bytes?.length) {
                throw new Error(
                    `Cannot replace worker document “${document.documentId || '(no id)'}” without its whole state.`
                );
            }
        }
        const { epoch, replaceEpoch: rep } = this._workerDocCacheState;
        const replaceWork = (async () => {
            await this.ensureInitialized();
            if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
            const result = await this.sendMessage(
                this.buildWorkerDocumentPayload(
                    'replaceYdocDocuments',
                    documents,
                    options
                ),
                undefined,
                { skipSyncTracking: true }
            );
            if (result?.error) {
                if (this.isWorkerDocCacheEpochCurrent(epoch, rep))
                    this.poisonWorkerDocCache(result.error);
                throw new Error(
                    `Failed to replace worker Yjs documents: ${result.error}`
                );
            }
        })();
        if (!options?.skipSyncTracking)
            this.trackWorkerDocumentSync(replaceWork);
        await replaceWork;
    }
    /**
     * Drop unloaded `glyph:<id>` shards from the worker so sparse residency
     * unloads and deleted glyphs cannot be resurrected during compilation.
     */
    async unloadWorkerDocuments(documentIds: string[]): Promise<void> {
        const ids = Array.from(
            new Set(
                (documentIds || []).filter(
                    (id): id is string =>
                        typeof id === 'string' && id.startsWith('glyph:')
                )
            )
        );
        if (!ids.length) return;
        if (this.isSharedMemoryUnifiedMode()) {
            for (const id of ids) {
                this.deleteWorkerLoadedDocumentId(id);
                this.dropQueuedWorkerDocumentReplace(id);
            }
            return;
        }
        if (!this.worker || !this.hasSeededWorkerDocuments()) {
            for (const id of ids) {
                this.deleteWorkerLoadedDocumentId(id);
                this.dropQueuedWorkerDocumentReplace(id);
            }
            return;
        }
        for (const id of ids) this.dropQueuedWorkerDocumentReplace(id);
        await this.enqueueSerializedWorkerDocumentMutation(
            async ({ releaseQueuedMirror }) => {
                if (!this.worker) return;
                // Skip any document re-scheduled for replace while waiting on `previous`.
                const idsToUnload = ids.filter(
                    (id) => !this.hasQueuedWorkerDocumentReplace(id)
                );
                if (!idsToUnload.length) return;
                for (const id of idsToUnload)
                    this.deleteWorkerLoadedDocumentId(id);
                const sendPromise = this.sendMessage(
                    {
                        type: 'unloadYdocDocuments',
                        documentIds: idsToUnload
                    },
                    undefined,
                    { skipSyncTracking: true }
                );
                // sendMessage synchronously transitioned state out of ready.
                releaseQueuedMirror();
                await sendPromise;
            }
        );
    }
    /**
     * Fetch serialized Babelfont glyph JSON objects directly from the worker's
     * complete resident `FONT_CACHE` for on-demand local sparse hydration.
     */
    async requestGlyphsJsonBatch(
        glyphNames: string[]
    ): Promise<Array<Record<string, unknown>>> {
        if (!glyphNames.length) return [];
        await this.ensureInitialized(
            'Font compilation worker is not initialized'
        );
        const result = await this.sendMessage({
            type: 'getGlyphsJsonBatch',
            glyphNames
        });
        if (result?.error) throw new Error(String(result.error));
        if (typeof result?.glyphsJson !== 'string') return [];
        const parsed = JSON.parse(result.glyphsJson) as unknown;
        return Array.isArray(parsed)
            ? (parsed as Array<Record<string, unknown>>)
            : [];
    }
    /** Compute the worker's loaded document id set after a seed or replace. */
    private computeLoadedDocumentIds(
        messageType: 'seedYdoc' | 'replaceYdocDocuments',
        data: Record<string, unknown>,
        currentIds: Set<string>
    ): Set<string> {
        const documents = Array.isArray(data.documents)
            ? (data.documents as Array<{ documentId?: unknown }>)
            : null;
        const ids = documents
            ? documents
                  .map((document) => document?.documentId)
                  .filter((id): id is string => typeof id === 'string')
            : [];
        if (messageType === 'seedYdoc') {
            // A seed replaces the worker's whole document set; one without
            // shards seeds font-core alone.
            return new Set(documents ? ids : ['font-core']);
        }
        const nextIds = new Set(currentIds);
        for (const id of ids) nextIds.add(id);
        return nextIds;
    }
    /**
     * Replace one worker document after the syncs already queued. Pass
     * `readCurrent` to read the document when the replace runs: updates
     * forwarded between scheduling and the flush are already in the worker,
     * and an older snapshot written over them would drop them, leaving every
     * later update of that document pending in the worker.
     */
    scheduleReplaceWorkerDocument(
        documentId: string,
        state: Uint8Array | ArrayBufferLike | null | undefined,
        readCurrent?: () => Uint8Array | null | undefined
    ): void {
        if (!documentId)
            throw new Error('Cannot replace a worker document without its id.');
        const bytes =
            state instanceof Uint8Array
                ? state
                : state
                  ? new Uint8Array(state)
                  : new Uint8Array();
        if (!bytes.length && typeof readCurrent !== 'function') {
            throw new Error(
                `Cannot replace worker document ${documentId} without its whole state.`
            );
        }
        this.enqueueWorkerDocumentReplace(documentId, bytes, readCurrent);
        this._ensureWorkerDocumentReplaceFlush();
    }
    private _ensureWorkerDocumentReplaceFlush(): void {
        if (this.getCurrentEpochReplaceFlush()) return;
        const { epoch, replaceEpoch: rep } = this._workerDocCacheState;
        let flush!: Promise<unknown>;
        flush = (async () => {
            await Promise.resolve();
            try {
                // Earlier syncs go first; their failure is reported where
                // they were sent. A replace builds the worker's copy afresh,
                // so it still goes: waiting on a failed sync would hold every
                // later replace back, and rerunning on it would never end.
                await this.awaitWorkerDocumentSync().catch(() => undefined);
                if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
                while (this._queuedWorkerDocumentReplaces.size > 0) {
                    if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
                    // Take the batch before reading it: an entry left queued
                    // after a failure would make the `finally` below rerun
                    // this flush on it forever.
                    const batch = this.takeQueuedWorkerDocumentReplaceBatch();
                    if (
                        batch.length &&
                        this.getActiveRustDocHandle() !== null &&
                        this.isSharedMemoryUnifiedMode()
                    ) {
                        if (!this.isWorkerDocCacheEpochCurrent(epoch, rep))
                            return;
                        const preserveLocalFont =
                            this.shouldPreserveLocalFont(undefined);
                        const allGlyphOnly = batch.every((entry) =>
                            entry.documentId.startsWith('glyph:')
                        );
                        const changedGlyphs = allGlyphOnly
                            ? batch
                                  .map((entry) =>
                                      window.patchSyncEngine?.glyphNameForId?.(
                                          entry.documentId.slice(
                                              'glyph:'.length
                                          )
                                      )
                                  )
                                  .filter(
                                      (name): name is string =>
                                          typeof name === 'string' &&
                                          name.length > 0
                                  )
                            : [];
                        const useDeltaSync =
                            preserveLocalFont === true &&
                            allGlyphOnly &&
                            changedGlyphs.length === batch.length;
                        await this.syncSharedFont({
                            changedGlyphs: useDeltaSync ? changedGlyphs : [],
                            metaChanged: useDeltaSync
                                ? false
                                : !preserveLocalFont,
                            mergeIntoExisting: preserveLocalFont
                        });
                        continue;
                    }
                    const documents: Array<{
                        documentId: string;
                        bytes: Uint8Array;
                    }> = [];
                    let readFailure: Error | null = null;
                    for (const { documentId, bytes, reader } of batch) {
                        if (!reader) {
                            documents.push({ documentId, bytes });
                            continue;
                        }
                        // The document as it is now: the older snapshot
                        // would drop updates forwarded since it was taken.
                        let current: Uint8Array | null | undefined;
                        try {
                            current = reader();
                        } catch (error) {
                            // The rest of the batch still goes; the failure
                            // surfaces once, after it.
                            readFailure ??=
                                error instanceof Error
                                    ? error
                                    : new Error(String(error));
                            this.deleteWorkerLoadedDocumentId(documentId);
                            continue;
                        }
                        // The editor unloaded the document (sparse
                        // residency) after scheduling: the queued state is
                        // the newest it had, since every update sent for the
                        // document meanwhile was merged into it.
                        const resolvedBytes = current?.length ? current : bytes;
                        if (resolvedBytes.length) {
                            documents.push({
                                documentId,
                                bytes: resolvedBytes
                            });
                        } else {
                            this.deleteWorkerLoadedDocumentId(documentId);
                        }
                    }
                    if (!this.isWorkerDocCacheEpochCurrent(epoch, rep)) return;
                    if (documents.length)
                        await this.replaceWorkerDocuments(documents);
                    if (readFailure) throw readFailure;
                }
            } finally {
                if (this._replaceFlush?.promise === flush)
                    this._replaceFlush = null;
                if (
                    this.isWorkerDocCacheEpochCurrent(epoch, rep) &&
                    this._queuedWorkerDocumentReplaces.size > 0
                )
                    this._ensureWorkerDocumentReplaceFlush();
            }
        })();
        this._replaceFlush = {
            epoch,
            replaceEpoch: rep,
            promise: flush
        };
        void flush.catch((error) => {
            if (this.isWorkerDocCacheEpochCurrent(epoch, rep)) {
                // The worker kept its old documents: compiles stop on them
                // (awaitWorkerDocumentReadyForCompile rethrows this failure, and
                // readiness stays off). Nothing reseeds behind the failure.
                this.setWorkerCacheDocumentReady(false);
                if (isTerminalWorkerDocumentError(error))
                    markTerminalWorkerDocumentError(error, 'font-core');
            }
            console.error(
                'Failed to replace worker Yjs documents after catch-up',
                error
            );
        });
    }
    async bootstrapWorkerCacheFromFontState(
        state: Uint8Array | ArrayBufferLike | null | undefined,
        options?: { skipInitAwait?: boolean }
    ): Promise<void> {
        await this.seedWorkerYDocFromState(state, options);
    }
    async initialize() {
        if (this._workerRuntimeState.kind === 'ready') {
            timelineMark('fontCompilation.initialize.alreadyInitialized');
            return true;
        }
        if (this._workerRuntimeState.kind === 'initializing') {
            timelineMark('fontCompilation.initialize.joinInFlight');
            return await this._workerRuntimeState.promise;
        }
        let resolveInit!: (value: boolean) => void;
        const initPromise = new Promise<boolean>((resolve) => {
            resolveInit = resolve;
        });
        this._workerRuntimeState = {
            kind: 'initializing',
            worker: null,
            promise: initPromise
        };
        const result = await this.performInitialize();
        resolveInit(result);
        return result;
    }
    private async performInitialize(): Promise<boolean> {
        const initializeSpanId = timelineSpanStart(
            'fontCompilation.initialize'
        );
        console.log(
            '[FontCompilation]',
            '🔧 Initializing babelfont-fontc WASM worker...'
        );
        console.log(
            '[FontCompilation]',
            '🚀 Using direct .babelfont JSON → TTF pipeline (no file system)'
        );
        // Wait for service worker to be active only when SharedArrayBuffer is
        // not yet available (needed for GitHub Pages coi-serviceworker; skip
        // on hosts that already serve COOP/COEP headers).
        if (
            typeof SharedArrayBuffer === 'undefined' &&
            'serviceWorker' in navigator
        ) {
            const registrations =
                await navigator.serviceWorker.getRegistrations();
            if (
                registrations.length > 0 ||
                navigator.serviceWorker.controller
            ) {
                const registration = await navigator.serviceWorker.ready;
                if (
                    registration.active &&
                    !navigator.serviceWorker.controller
                ) {
                    console.log(
                        '[FontCompilation]',
                        '⏳ Service worker registered but not controlling page yet. Waiting...'
                    );
                    await new Promise((resolve) => setTimeout(resolve, 500));
                }
            }
        }
        // Check if SharedArrayBuffer is available
        if (typeof SharedArrayBuffer === 'undefined') {
            console.error(
                '[FontCompilation]',
                '❌ SharedArrayBuffer is not available. fontc WASM requires it.\n' +
                    'This should be enabled by the coi-serviceworker.js.\n' +
                    'If you see this error:\n' +
                    '  1. Try a hard refresh (Ctrl+Shift+R or Cmd+Shift+R)\n' +
                    '  2. Check browser console for service worker errors\n' +
                    '  3. Make sure coi-serviceworker.js is loaded in the HTML\n\n' +
                    'For local development, use: cd webapp && npm run dev'
            );
            if (window.term) {
                window.term.echo('');
                window.term.error(
                    '❌ SharedArrayBuffer not available - fontc WASM cannot initialize'
                );
                window.term.echo(
                    '[[;orange;]Try a hard refresh (Ctrl+Shift+R / Cmd+Shift+R) to activate the service worker.]'
                );
                window.term.echo('');
            }
            this._workerRuntimeState = {
                kind: 'failed',
                reason: new Error('SharedArrayBuffer not available')
            };
            return false;
        }
        let activeWorkerRef: Worker | null = null;
        try {
            timelineMark('fontCompilation.initialize.createWorker');
            const prestartedWorker =
                this.connectInterpolation && window.__fontcWorker
                    ? window.__fontcWorker
                    : null;
            const prestartedReadyPromise =
                prestartedWorker && window.__fontcWorkerReadyPromise
                    ? window.__fontcWorkerReadyPromise
                    : null;
            if (prestartedWorker) {
                activeWorkerRef = prestartedWorker;
                window.__fontcWorker = undefined;
                timelineMark(
                    'fontCompilation.initialize.adoptedPrestartedWorker'
                );
            } else activeWorkerRef = new Worker('js/fontc-worker.js');
            if (this._workerRuntimeState.kind === 'initializing') {
                this._workerRuntimeState = {
                    ...this._workerRuntimeState,
                    worker: activeWorkerRef
                };
            }
            this.lastEditingSubsetKey = null;
            activeWorkerRef.onmessage = (e) => this.handleWorkerMessage(e);
            activeWorkerRef.onerror = (e) => this.handleWorkerError(e);
            timelineMark('fontCompilation.initialize.waitWorkerReady');
            const activeWorker = activeWorkerRef;
            const ready = await new Promise<boolean>((resolve, reject) => {
                let checkReady: ((e: MessageEvent) => void) | null = null;
                let checkError: ((e: ErrorEvent) => void) | null = null;
                const cleanup = () => {
                    clearTimeout(timeout);
                    if (checkReady) {
                        activeWorker.removeEventListener('message', checkReady);
                        checkReady = null;
                    }
                    if (checkError) {
                        activeWorker.removeEventListener('error', checkError);
                        checkError = null;
                    }
                };
                const timeout = setTimeout(() => {
                    cleanup();
                    reject(
                        new Error(
                            'Worker initialization timeout after 30 seconds. Check console for worker errors.'
                        )
                    );
                }, 30000);
                checkError = (e: ErrorEvent) => {
                    cleanup();
                    reject(
                        new Error(
                            `Worker initialization failed: ${e.message || 'unknown error'}`
                        )
                    );
                };
                activeWorker.addEventListener('error', checkError);
                if (prestartedReadyPromise) {
                    prestartedReadyPromise.then(
                        (value) => {
                            cleanup();
                            resolve(value);
                        },
                        (error) => {
                            cleanup();
                            reject(error);
                        }
                    );
                    return;
                }
                checkReady = (e: MessageEvent) => {
                    console.log(
                        '[FontCompilation]',
                        `Worker message: type=${e.data.type}, ready=${e.data.ready}, error=${e.data.error}`
                    );
                    if (e.data.ready) {
                        cleanup();
                        resolve(true);
                    } else if (e.data.error) {
                        cleanup();
                        reject(new Error(e.data.error));
                    }
                };
                activeWorker.addEventListener('message', checkReady);
                console.log(
                    '[FontCompilation]',
                    'Sending shared-memory initialization trigger to worker...'
                );
                ensureRustKernelReady()
                    .then((kernel) => {
                        activeWorker.postMessage(
                            this.connectInterpolation
                                ? {
                                      module: kernel.module,
                                      memory: kernel.memory
                                  }
                                : {
                                      module: kernel.module
                                  }
                        );
                    })
                    .catch(() => {
                        activeWorker.postMessage({});
                    });
            });
            if (
                ready &&
                this._workerRuntimeState.kind === 'initializing' &&
                this._workerRuntimeState.worker === activeWorkerRef
            ) {
                this._workerRuntimeState = {
                    kind: 'ready',
                    worker: activeWorkerRef
                };
            } else if (
                this._workerRuntimeState.kind === 'initializing' &&
                this._workerRuntimeState.worker === activeWorkerRef
            ) {
                this._workerRuntimeState = {
                    kind: 'failed',
                    reason: new Error('Worker did not report ready')
                };
                return false;
            } else {
                // Worker crashed or runtime state transitioned while awaiting
                // readiness; preserve the current state (e.g. 'failed') and do
                // not wire interpolation to a terminated worker (CM-3).
                return false;
            }
            timelineMark('fontCompilation.initialize.ready');
            console.log(
                '[FontCompilation]',
                '✅ babelfont-fontc WASM worker initialized'
            );
            console.log(
                '[FontCompilation]',
                '✅ Ready for direct Python → Rust compilation'
            );
            // Connect interpolation manager to this worker (main pipeline only)
            if (this.connectInterpolation && fontInterpolation) {
                fontInterpolation.setWorker(activeWorkerRef);
                console.log(
                    '[FontCompilation]',
                    '✅ Interpolation manager connected to worker'
                );
            }
            return ready;
        } catch (error: any) {
            this.terminateWorker(activeWorkerRef);
            this._workerRuntimeState = { kind: 'failed', reason: error };
            timelineMark('fontCompilation.initialize.failed');
            console.error(
                '[FontCompilation]',
                '❌ Failed to initialize babelfont-fontc WASM:',
                error.message
            );
            if (window.term) {
                window.term.error(
                    `Failed to load babelfont-fontc: ${error.message}`
                );
                window.term.error('');
                window.term.error('Troubleshooting:');
                window.term.error(
                    '1. Make sure you ran: ./build-fontc-wasm.sh'
                );
                window.term.error(
                    '2. Serving with: cd webapp && python3 serve-with-cors.py'
                );
                window.term.error(
                    '3. Open in a regular browser (Chrome/Firefox), not VS Code Simple Browser'
                );
                window.term.error('');
                if (
                    error.message.includes('DataCloneError') ||
                    error.message.includes('Memory')
                ) {
                    window.term.error(
                        "⚠️  This error suggests your browser context doesn't support WASM threading."
                    );
                    window.term.error(
                        '   Try opening http://localhost:8000 in Chrome or Firefox.'
                    );
                }
            }
            return false;
        } finally {
            timelineSpanEnd(initializeSpanId);
        }
    }
    handleWorkerMessage(e: MessageEvent) {
        editorHealth.noteWorkerMessage();
        // Forward interpolation messages to the interpolation manager
        if (e.data.type === 'interpolate' && window.fontInterpolation) {
            window.fontInterpolation.handleWorkerMessage(e);
            return;
        }
        // Handle debug messages
        if (e.data.type === 'debug') {
            console.log('[FontCompilation Worker Debug]', e.data.message);
            return;
        }
        // Handle compilation messages
        const {
            id,
            result,
            error,
            errorPayload,
            time_taken,
            workerPostedAtMs
        } = e.data;
        if (id !== undefined && this.pendingCompilations.has(id)) {
            const {
                resolve,
                reject,
                filename,
                messageType,
                spanId,
                traceContext
            } = this.pendingCompilations.get(id)!;
            this.pendingCompilations.delete(id);
            if (spanId) timelineSpanEnd(spanId);
            timelineMark('fontCompilation.workerResponse.received', {
                ...traceContext,
                process: 'main'
            });
            if (typeof workerPostedAtMs === 'number') {
                const deliveryLatencyMs =
                    performance.timeOrigin +
                    performance.now() -
                    workerPostedAtMs;
                console.log(
                    'Worker response delivery latency',
                    deliveryLatencyMs.toFixed(2),
                    'ms'
                );
                timelineMark(
                    'fontCompilation.workerResponse.deliveryLatencyMeasured',
                    {
                        ...traceContext,
                        process: 'main'
                    }
                );
            }
            if (error !== undefined || errorPayload !== undefined) {
                timelineMark('fontCompilation.workerResponse.error', {
                    ...traceContext,
                    process: 'main'
                });
                const payloadText = (() => {
                    if (errorPayload === undefined) return '';
                    try {
                        return JSON.stringify(errorPayload);
                    } catch {
                        return String(errorPayload);
                    }
                })();
                const message =
                    typeof error === 'string' && error.trim().length > 0
                        ? error
                        : errorPayload !== undefined
                          ? payloadText
                          : 'Compilation failed';
                const compilationError = new Error(
                    messageType ? `${messageType} failed: ${message}` : message
                ) as Error & {
                    compilationErrorPayload?: unknown;
                };
                compilationError.compilationErrorPayload = errorPayload;
                reject(compilationError);
            } else {
                timelineMark('fontCompilation.workerResponse.success', {
                    ...traceContext,
                    process: 'main'
                });
                const isCompiledResponse = e.data?.type === 'compiled';
                // Only compiled font responses carry binary result payloads.
                // Other worker messages may legitimately include a string/JSON
                // `result` field (for example applyYjsUpdate diagnostics).
                if (isCompiledResponse && result !== undefined) {
                    const normalizeResultSpanId = timelineSpanStart(
                        'fontCompilation.workerResponse.normalizeCompiledResult',
                        undefined,
                        {
                            ...traceContext,
                            process: 'main'
                        }
                    );
                    const normalizedResult = normalizeCompiledResult(result);
                    timelineSpanEnd(normalizeResultSpanId);
                    if (!normalizedResult) {
                        reject(
                            new Error(
                                'Worker returned unsupported compiled result type'
                            )
                        );
                        return;
                    }
                    const resolveSpanId = timelineSpanStart(
                        'fontCompilation.workerResponse.resolveCompilation',
                        { byteLength: normalizedResult.byteLength },
                        {
                            ...traceContext,
                            process: 'main'
                        }
                    );
                    resolve({
                        ...e.data,
                        result: normalizedResult,
                        time_taken,
                        filename
                    });
                    timelineSpanEnd(resolveSpanId);
                } else {
                    const resolveSpanId = timelineSpanStart(
                        'fontCompilation.workerResponse.resolveMessage',
                        undefined,
                        {
                            ...traceContext,
                            process: 'main'
                        }
                    );
                    resolve(e.data);
                    timelineSpanEnd(resolveSpanId);
                }
            }
        }
    }
    /**
     * Terminate an isolated non-shared-memory worker (such as
     * `fullFontCompilation` after a binary export) so the OS reclaims its
     * dedicated WebAssembly.Memory. The next call to `ensureInitialized()`
     * re-spawns it from the cached `WebAssembly.Module` in <10 ms.
     */
    releaseIsolatedWorker(): void {
        if (this.connectInterpolation) return;
        if (this.pendingCompilations.size > 0) return;
        if (this.worker) {
            this.terminateWorker(this.worker);
        }
        this._workerRuntimeState = { kind: 'uninitialized' };
        this.resetWorkerDocumentTracking();
        this.resetStoreFontJsonState();
        this.lastEditingSubsetKey = null;
    }
    /** Clear JS-side tracking of worker documents and any queued shard replaces. */
    resetWorkerDocumentTracking(): void {
        const nextEpoch = this._workerDocCacheState.epoch + 1;
        this._workerDocCacheState = {
            kind: 'unseeded',
            epoch: nextEpoch,
            replaceEpoch: this._workerDocCacheState.replaceEpoch + 1
        };
        this._docSyncState = { kind: 'idle', epoch: nextEpoch };
        this._inFlightSyncSharedFontCount = 0;
        this._lastStoredFontFingerprint = null;
        this._storeFontJsonInFlight = null;
        this.lastEditingSubsetKey = null;
        this.clearQueuedWorkerDocumentReplaces();
        this._replaceFlush = null;
    }
    handleWorkerError(e: ErrorEvent) {
        // Not the event itself: the console would keep it, and the worker.
        console.error(
            '[FontCompilation]',
            `Worker error: ${e.message} (${e.filename}:${e.lineno})`
        );
        if (window.term) window.term.error(`Worker error: ${e.message}`);
        const workerError = new Error(
            `Font compilation worker error: ${e.message || 'unknown error'}`
        );
        this.terminateWorker(this.worker);
        this._workerRuntimeState = { kind: 'failed', reason: workerError };
        if (this.connectInterpolation && fontInterpolation)
            fontInterpolation.handleWorkerError(workerError);
        this.resetWorkerDocumentTracking();
        this.poisonWorkerDocCache(workerError);
        const pending = Array.from(this.pendingCompilations.values());
        this.pendingCompilations.clear();
        for (const entry of pending) {
            if (entry.spanId) timelineSpanEnd(entry.spanId);
            entry.reject(workerError);
        }
    }
    /**
     * Transfer a message Uint8Array instead of structured-cloning it.
     * Skip 2-byte no-op updates so a shared constant buffer is never detached.
     */
    private appendBinaryTransfer(
        message: Record<string, unknown>,
        field: string,
        enabled: boolean,
        transferList: Transferable[]
    ): void {
        if (!enabled) return;
        const bytes = message[field];
        if (!(bytes instanceof Uint8Array) || bytes.byteLength <= 2) return;
        const buffer = toTransferableArrayBuffer(bytes);
        message[field] = new Uint8Array(buffer);
        transferList.push(buffer);
    }
    /**
     * Send a generic message to the worker and wait for response
     */
    setCompileFeatureOverlay(text: string): void {
        this.compileFeatureOverlay = text || '';
    }
    async sendMessage(
        data: any,
        transfer?: Transferable[],
        options?: {
            skipSyncTracking?: boolean;
            mutationStarted?: boolean;
            skipStateMachine?: boolean;
            timeoutMs?: number;
            timeoutMessage?: string;
        }
    ): Promise<any> {
        // The worker exists before it has the shared memory. A request sent in
        // between would start it on a memory of its own, and it would then
        // refuse the real start message, so nothing could open any more.
        if (this._workerRuntimeState.kind === 'initializing') {
            await this._workerRuntimeState.promise;
        }
        if (!this.worker) throw new Error('Worker not initialized');
        const messageType = data.type || 'unknown';
        // Rare batch station/axis/reinterpolation Yjs ops read worker Y_DOC.
        // In unified 1-copy mode, worker Y_DOC is kept empty (0 bytes) at rest,
        // so transiently hydrate it for the op and immediately clear it after.
        const needsTransientWorkerYdoc =
            this.isSharedMemoryUnifiedMode() &&
            !options?.skipSyncTracking &&
            (messageType === 'reinterpolateDrawingYjs' ||
                messageType === 'reinterpolateStationDrawingsYjs' ||
                messageType === 'addStationWithInterpolatedDrawingsYjs' ||
                messageType === 'addAxisWithStationCopiesYjs' ||
                messageType === 'refineDrawingSnapshotsYjs' ||
                messageType === 'removeStationsYjs');
        if (needsTransientWorkerYdoc && typeof window !== 'undefined') {
            const bridge = window.patchSyncEngine;
            const docs = bridge?.encodeDocumentSetForSeed?.();
            if (docs?.length) {
                await this.sendMessage(
                    this.buildWorkerDocumentPayload('seedYdoc', docs, {
                        preserveLocalFont: true,
                        skipRebuildFontCache: true
                    }),
                    undefined,
                    { skipSyncTracking: true, skipStateMachine: true }
                );
                try {
                    return await this.sendMessage(data, transfer, {
                        ...options,
                        skipSyncTracking: true
                    });
                } finally {
                    await this.sendMessage(
                        { type: 'clearWorkerYdocTransient' },
                        undefined,
                        { skipSyncTracking: true }
                    ).catch(() => undefined);
                }
            }
        }
        // CW-233: In unified mode, materialize any >32-key Yrs-backed
        // format_specific entries into SHARED_ACTIVE_FONT before the worker
        // serializes the cached font for export/save.
        if (
            messageType === 'sourceWasmOp' &&
            (data.op === 'export_cached_font_as_babelfont_json' ||
                data.op === 'save_cached_font_as_glyphs' ||
                data.op === 'save_cached_font_as_glyphs_with_version' ||
                data.op === 'save_cached_font_source_entries') &&
            this.isSharedMemoryUnifiedMode()
        ) {
            const docHandle = this.getActiveRustDocHandle();
            const wasmAny = babelfontWasm as Record<string, unknown>;
            if (
                docHandle !== null &&
                typeof wasmAny.doc_has_yrs_fs_backing === 'function' &&
                (wasmAny.doc_has_yrs_fs_backing as (h: number) => boolean)(
                    docHandle
                ) === true &&
                typeof wasmAny.doc_materialize_yrs_fs_backing === 'function'
            ) {
                (wasmAny.doc_materialize_yrs_fs_backing as (h: number) => void)(
                    docHandle
                );
                publishRustDocToSharedActiveFont(docHandle, false);
            }
        }
        if (
            messageType === 'applyYjsUpdate' &&
            typeof data.documentId === 'string' &&
            data.update instanceof Uint8Array
        ) {
            // A replace queued for this document is sent after this update
            // and builds the worker's copy afresh from its bytes: they take
            // the update too, so the replace never sets the copy back.
            this.mergeUpdateIntoQueuedReplace(data.documentId, data.update);
        }
        const shouldAttachFeatureOverlay =
            (messageType === 'compileCached' ||
                messageType === 'compileEditingCached' ||
                messageType === 'compileDebugCached' ||
                messageType === 'compileBinaryFont') &&
            typeof data.featureOverlay !== 'string';
        const shouldAttachFusedFeatureOverlay =
            messageType === 'previewOverlayAndCompile' &&
            Boolean(data.compileRequest) &&
            typeof data.compileRequest.featureOverlay !== 'string';
        const requestId = this.compilationId++;
        const traceContext: TimelineTraceContext = {
            process: 'main',
            traceId: `${messageType}-${requestId}`,
            requestId: String(requestId),
            fontRevisionKey:
                data && typeof data.fontRevisionKey === 'string'
                    ? data.fontRevisionKey
                    : undefined
        };
        let storeFontJsonFingerprint: string | null = null;
        if (messageType === 'storeFontJson') {
            const forceStore = data?.forceStore === true;
            const payload =
                typeof data.babelfontJson === 'string'
                    ? data.babelfontJson
                    : '';
            // GUARDRAIL: storeFontJson should only be used for bootstrap (font open).
            // After the worker has a cached document (seedYdoc completed), this
            // indicates a regression — steady-state edits should use applyYjsUpdate
            // or incremental replay-target paths.
            if (this._workerDocCacheState.kind === 'ready') {
                console.warn(
                    '[FontCompilation] GUARDRAIL: storeFontJson called when worker cache is already ready. This should not happen during steady-state editing — use incremental Yjs update paths instead.'
                );
            }
            storeFontJsonFingerprint = payload
                ? fingerprintFontJson(payload)
                : null;
            if (
                !forceStore &&
                storeFontJsonFingerprint &&
                storeFontJsonFingerprint === this._lastStoredFontFingerprint
            ) {
                timelineMark(
                    'fontCompilation.workerMessage.storeFontJson.skippedCached'
                );
                return {
                    type: 'storeFontJson',
                    success: true,
                    skipped: 'cached',
                    cachedSize: payload.length
                };
            }
            if (
                !forceStore &&
                storeFontJsonFingerprint &&
                storeFontJsonFingerprint ===
                    this._storeFontJsonInFlight?.fingerprint
            ) {
                timelineMark(
                    'fontCompilation.workerMessage.storeFontJson.joinedInFlight'
                );
                return this._storeFontJsonInFlight.promise;
            }
        }
        const documentMutationType: WorkerDocumentMutationType | null =
            options?.skipStateMachine === true
                ? null
                : messageType === 'storeFontJson' ||
                    messageType === 'seedYdoc' ||
                    messageType === 'syncSharedFont' ||
                    messageType === 'replaceYdocDocuments' ||
                    messageType === 'unloadYdocDocuments' ||
                    messageType === 'applyYjsUpdate'
                  ? messageType
                  : null;
        const isDocumentMutation = documentMutationType !== null;
        if (documentMutationType) {
            // These messages mutate the Rust worker's document/cache state and
            // may clear the primed layout closure. Close the ready gate before
            // posting so any compile requested in the same turn waits for the
            // tracked document sync instead of racing stale JS readiness.
            if (!options?.mutationStarted)
                this.beginWorkerDocumentMutation(documentMutationType);
        } else if (messageType === 'clearCache') {
            // Reset worker document tracking synchronously before posting so
            // same-turn compiles wait for the cache wipe and any seedYdoc
            // posted while clearCache is in flight captures the post-reset
            // epoch rather than being invalidated when clearCache resolves.
            this.resetWorkerDocumentTracking();
        }
        const spanId = timelineSpanStart(
            `fontCompilation.workerMessage.${messageType}`,
            undefined,
            traceContext
        );
        const { epoch: mutationEpoch, replaceEpoch: mutationRep } =
            this._workerDocCacheState;
        let resolveRequest!: (value: any) => void;
        let rejectRequest!: (reason?: any) => void;
        const requestPromise = new Promise((resolve, reject) => {
            resolveRequest = resolve;
            rejectRequest = reject;
        });
        const id = requestId;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const clearRequestTimeout = () => {
            if (timeoutId !== null) {
                clearTimeout(timeoutId);
                timeoutId = null;
            }
        };
        const settleStoreFontJsonState = (succeeded: boolean) => {
            if (
                this.isWorkerDocCacheEpochCurrent(mutationEpoch, mutationRep) &&
                messageType === 'storeFontJson' &&
                this._storeFontJsonInFlight?.requestId === requestId
            ) {
                if (succeeded && storeFontJsonFingerprint)
                    this._lastStoredFontFingerprint = storeFontJsonFingerprint;
                this._storeFontJsonInFlight = null;
            }
        };
        const wrappedResolve = (value: any) => {
            clearRequestTimeout();
            settleStoreFontJsonState(true);
            if (documentMutationType) {
                this.completeWorkerDocumentMutation(
                    documentMutationType,
                    mutationEpoch,
                    mutationRep,
                    data as Record<string, unknown>,
                    value as Record<string, unknown> | undefined
                );
            } else if (
                messageType === 'clearCache' &&
                this.isWorkerDocCacheEpochCurrent(mutationEpoch, mutationRep) &&
                this._workerDocCacheState.kind === 'poisoned'
            ) {
                this._workerDocCacheState = {
                    kind: 'unseeded',
                    epoch: this._workerDocCacheState.epoch,
                    replaceEpoch: this._workerDocCacheState.replaceEpoch
                };
            }
            resolveRequest(value);
        };
        const wrappedReject = (reason?: any) => {
            clearRequestTimeout();
            settleStoreFontJsonState(false);
            if (documentMutationType) {
                this.failWorkerDocumentMutation(
                    mutationEpoch,
                    mutationRep,
                    reason
                );
            }
            rejectRequest(reason);
        };
        this.pendingCompilations.set(id, {
            resolve: wrappedResolve,
            reject: wrappedReject,
            filename: data.filename || 'unknown',
            messageType,
            spanId,
            traceContext
        });
        if (typeof options?.timeoutMs === 'number' && options.timeoutMs > 0) {
            timeoutId = setTimeout(() => {
                if (this.pendingCompilations.delete(id)) {
                    timelineSpanEnd(spanId);
                    wrappedReject(
                        new Error(
                            options.timeoutMessage ||
                                `${messageType} timeout after ${Math.round(options.timeoutMs! / 1000)} seconds`
                        )
                    );
                }
            }, options.timeoutMs);
        }
        if (messageType === 'storeFontJson' && storeFontJsonFingerprint) {
            this._storeFontJsonInFlight = {
                requestId,
                fingerprint: storeFontJsonFingerprint,
                promise: requestPromise
            };
        }
        timelineMark(`fontCompilation.workerMessage.${messageType}.sent`, {
            ...traceContext,
            process: 'main',
            parentSpanId: spanId
        });
        try {
            const message: Record<string, unknown> = {
                ...data,
                ...(shouldAttachFeatureOverlay
                    ? { featureOverlay: this.compileFeatureOverlay }
                    : undefined),
                ...(shouldAttachFusedFeatureOverlay
                    ? {
                          compileRequest: {
                              ...data.compileRequest,
                              featureOverlay: this.compileFeatureOverlay
                          }
                      }
                    : undefined),
                id,
                traceContext: {
                    ...traceContext,
                    parentSpanId: spanId
                }
            };
            const transferList = [...(transfer || [])];
            this.appendBinaryTransfer(
                message,
                'state',
                messageType === 'seedYdoc',
                transferList
            );
            if (
                (messageType === 'seedYdoc' ||
                    messageType === 'replaceYdocDocuments') &&
                Array.isArray(message.documents)
            ) {
                const seenBuffers = new Set<Transferable>(transferList);
                message.documents = message.documents.map(
                    (doc: { documentId: string; state: unknown }) => {
                        if (
                            !(doc.state instanceof Uint8Array) ||
                            doc.state.byteLength <= 2
                        )
                            return doc;
                        return {
                            ...doc,
                            state: adoptUniqueTransferableBytes(
                                doc.state,
                                seenBuffers,
                                transferList
                            )
                        };
                    }
                );
            }
            // Do not transfer applyYjsUpdate bytes. Yrs/Yjs encode
            // buffers are often reused; detaching them drops later
            // incremental packets (worker Y.Doc then lags the bridge).
            const wireMessage = unwrapRustDocProxiesForStructuredClone(message);
            if (transferList.length > 0)
                this.worker!.postMessage(wireMessage, transferList);
            else this.worker!.postMessage(wireMessage);
        } catch (error) {
            this.pendingCompilations.delete(id);
            timelineMark(
                `fontCompilation.workerMessage.${messageType}.failed`,
                {
                    ...traceContext,
                    process: 'main',
                    parentSpanId: spanId
                }
            );
            timelineSpanEnd(spanId);
            wrappedReject(error);
        }
        if (
            (isDocumentMutation || messageType === 'clearCache') &&
            !options?.skipSyncTracking
        )
            this.trackWorkerDocumentSync(requestPromise);
        return requestPromise;
    }
    /**
     * Run FIP001 boolean subtraction on the worker font (no DropIncompatiblePaths)
     * and return per-drawing outline fingerprints for `glyphName`.
     */
    async requestFilteredBooleanFingerprints(
        glyphName: string
    ): Promise<Record<string, string>> {
        await this.ensureInitialized(
            'Font compilation worker is not initialized'
        );
        const result = await this.sendMessage({
            type: 'filteredBooleanFingerprints',
            glyphName
        });
        const raw = result?.fingerprints;
        if (typeof raw === 'string') {
            const parsed = JSON.parse(raw) as Record<string, string>;
            return parsed && typeof parsed === 'object' ? parsed : {};
        }
        if (raw && typeof raw === 'object')
            return raw as Record<string, string>;
        return {};
    }
    /**
     * Destructive linesweeper boolean on closed path JSON.
     * One worker turn evaluates every drawing. Throws when any set fails.
     */
    async requestBooleanOpPaths(
        op: string,
        pathSets: Array<BooleanOpPathSet>
    ): Promise<Array<BooleanOpPathSet>> {
        await this.ensureInitialized(
            'Font compilation worker is not initialized'
        );
        const result = await this.sendMessage({
            type: 'booleanOpPaths',
            op,
            pathSets
        });
        if (result?.error) throw new Error(String(result.error));
        const raw = result?.paths;
        const parsed = (
            Array.isArray(raw)
                ? raw
                : typeof raw === 'string'
                  ? JSON.parse(raw)
                  : null
        ) as Array<BooleanOpPathSet> | null;
        if (!parsed) throw new Error('Boolean operation returned no paths');
        if (
            !Array.isArray(parsed) ||
            parsed.length !== pathSets.length ||
            parsed.some((paths) => !Array.isArray(paths))
        )
            throw new Error('Boolean operation returned invalid paths');
        return parsed;
    }
    async compileCached(
        target: string | CompilationOptions = 'user',
        filename: string = 'font.ttf',
        extraOptions?: { applyPreviewOverlay?: boolean }
    ): Promise<{ result: Uint8Array; filename: string; time_taken: number }> {
        const compileSpanId = timelineSpanStart(
            'fontCompilation.compileCached'
        );
        try {
            try {
                await this.ensureInitialized();
            } catch (error) {
                timelineMark('fontCompilation.compileCached.notInitialized');
                throw error;
            }
            await this.requireWorkerDocumentReadyForCompile(
                'Cached compile requires a ready worker Yjs document; full babelfont JSON fallback is disabled'
            );
            const options: CompilationOptions =
                resolveCompilationOptions(target);
            if (extraOptions?.applyPreviewOverlay)
                options.apply_preview_overlay = true;
            const result = await this.sendMessage({
                type: 'compileCached',
                options,
                filename
            });
            return {
                result: result.result,
                filename: result.filename || filename,
                time_taken: result.time_taken || 0
            };
        } finally {
            timelineSpanEnd(compileSpanId);
        }
    }
    async compileBinaryFont(
        target: string | CompilationOptions = 'full',
        filename: string = 'analysis-font.ttf',
        workerState?: StableWorkerStateDependencies
    ): Promise<{
        fontHash: string;
        filename: string;
        time_taken: number;
    }> {
        await this.ensureInitialized();
        if (!workerState) {
            throw new Error(
                'Binary-font analysis requires committed worker-state synchronization.'
            );
        }
        await awaitStableWorkerState(
            {
                ...workerState,
                awaitWorkerDocumentSync: () =>
                    this.awaitWorkerDocumentReadyForCompile(),
                hasWorkerCacheDocument: () => this.hasWorkerCacheDocument()
            },
            {
                unavailable:
                    'Binary-font analysis requires committed worker-state synchronization.',
                notReady:
                    'Binary-font analysis requires a ready worker Yjs document.',
                unstable:
                    'Binary-font analysis could not stabilize the current font revision. Retry after editing settles.'
            }
        );
        const options: CompilationOptions = resolveCompilationOptions(target);
        const result = await this.sendMessage({
            type: 'compileBinaryFont',
            options,
            filename,
            memoryBudgetBytes: getDebugFontCacheBudgetBytes()
        });
        return {
            fontHash: String(result.fontHash || ''),
            filename: result.filename || filename,
            time_taken: result.time_taken || 0
        };
    }
    private requireNormalizedFontHash(fontHash: string): string {
        const normalizedHash = String(fontHash || '').trim();
        if (!normalizedHash) throw new Error('fontHash is required.');
        return normalizedHash;
    }
    async getDebugCachedFontBytes(fontHash: string): Promise<Uint8Array> {
        const normalizedHash = this.requireNormalizedFontHash(fontHash);
        await this.ensureInitialized();
        const result = await this.sendMessage({
            type: 'getDebugCachedFont',
            fontHash: normalizedHash
        });
        if (!(result?.result instanceof Uint8Array)) {
            throw new Error(
                `Worker returned no compiled binary for font hash ${normalizedHash}`
            );
        }
        return result.result;
    }
    async inspectDebugCachedFont(
        fontHash: string,
        request: { fontIndex?: number; paths: string[] }
    ): Promise<BinaryFontInspectionResult> {
        const normalizedHash = this.requireNormalizedFontHash(fontHash);
        if (!request || !Array.isArray(request.paths))
            throw new Error('Binary-font inspection requires a paths array.');
        await this.ensureInitialized();
        const result = await this.sendMessage({
            type: 'inspectDebugCachedFont',
            fontHash: normalizedHash,
            requestJson: JSON.stringify({
                fontIndex: request.fontIndex ?? 0,
                paths: request.paths
            })
        });
        if (typeof result?.result !== 'string') {
            throw new Error(
                `Worker returned no inspection result for font hash ${normalizedHash}`
            );
        }
        try {
            return JSON.parse(result.result) as BinaryFontInspectionResult;
        } catch (error) {
            throw new Error(
                `Worker returned invalid inspection JSON: ${String(error)}`
            );
        }
    }
    /**
     * Return a read-only diagnostic dump of the compilation worker's caches.
     */
    async dumpWorkerCacheState(): Promise<string> {
        const result = await this.sendMessage({
            type: 'dumpWorkerCacheState'
        });
        if (typeof result?.dumpJson !== 'string')
            throw new Error('Worker returned no cache diagnostic payload.');
        return result.dumpJson;
    }
    /**
     * Read-only worker JS + Rust cache sizes for the Preferences memory panel.
     */
    async getWorkerMemoryStats(): Promise<{
        workerUsedBytes: number | null;
        cachedBabelfontJsonChars: number;
        rust: {
            linearMemoryBytes: number;
            items: Array<{
                id: string;
                label: string;
                bytes: number;
                method: 'exact' | 'encoded' | 'est.';
                inSum: boolean;
                note?: string;
            }>;
        } | null;
        error?: string;
    }> {
        const result = await this.sendMessage({
            type: 'getMemoryStats'
        });
        return {
            workerUsedBytes:
                typeof result?.workerUsedBytes === 'number'
                    ? result.workerUsedBytes
                    : null,
            cachedBabelfontJsonChars:
                typeof result?.cachedBabelfontJsonChars === 'number'
                    ? result.cachedBabelfontJsonChars
                    : 0,
            rust: result?.rust ?? null,
            error: typeof result?.error === 'string' ? result.error : undefined
        };
    }
    /**
     * Return read-only cross-replica snapshots for the requested glyph drawings.
     */
    async dumpDrawingState(
        drawingTargets: Array<{ glyphName: string; layerId: string }>
    ): Promise<string> {
        const result = await this.sendMessage({
            type: 'dumpDrawingState',
            layerTargets: drawingTargets
        });
        if (typeof result?.dumpJson !== 'string')
            throw new Error('Worker returned no drawing diagnostic payload.');
        return result.dumpJson;
    }
    async compileEditingFromJsonCached(
        fontRevisionKey: string,
        subsetGlyphs: Array<string>,
        requestMeta?: {
            dragActive?: boolean;
            compileSource?: string;
            selectedFeatures?: string[];
            optionOverrides?: {
                skip_features?: boolean;
                skip_kerning?: boolean;
                skip_outlines?: boolean;
                produce_varc_table?: boolean;
                skip_anchor_gpos_splice?: boolean;
            };
            usePatchedWorkerCache?: boolean;
            usePreviewDrawingOverlay?: boolean;
            previewOverlay?: WorkerLayerOverlayBase & {
                sharedPreviewTargets?: Array<{
                    glyphName: string;
                    layerId: string;
                }>;
                kerningUpdates?: Array<{
                    masterId: string;
                    isRtl: boolean;
                    firstKey: string;
                    secondKey: string;
                    value: number | null;
                }>;
            };
            compileFilterOverlay?: WorkerLayerOverlayBase;
            subsetAlreadyNormalized?: boolean;
            memoizedSubsetKey?: string;
        }
    ): Promise<{
        result: Uint8Array;
        filename: string;
        time_taken: number;
        fontRevisionKey?: string;
        closureGlyphCount?: number;
        compileSource?: string;
    }> {
        const spanId = timelineSpanStart(
            'fontCompilation.compileEditingFromJsonCached'
        );
        try {
            if (!this.isInitialized) {
                try {
                    await this.ensureInitialized();
                } catch (error) {
                    timelineMark(
                        'fontCompilation.compileEditingFromJsonCached.notInitialized'
                    );
                    throw error;
                }
            }
            const options: CompilationOptions = {
                ...COMPILATION_TARGETS.editing
            };
            // Apply option overrides for incremental compilation
            // (e.g., skip_features/skip_kerning during interactive editing)
            if (requestMeta?.optionOverrides)
                Object.assign(options, requestMeta.optionOverrides);
            // Cached editing compiles consume the worker's ready Y.Doc and send
            // only the incremental sentinel below. Feature-code commits still
            // validate against the worker's cached full font, but the displayed
            // editing font remains the subsetted incremental compile.
            const normalizedSubsetGlyphs =
                requestMeta?.subsetAlreadyNormalized === true &&
                Array.isArray(subsetGlyphs)
                    ? subsetGlyphs
                    : normalizeSubsetGlyphs(subsetGlyphs);
            const subsetKey =
                requestMeta?.memoizedSubsetKey ??
                normalizedSubsetGlyphs.join('\u001f');
            // Rust GSUB layout closure closes over all GSUB rules independent of
            // UI-toggled `selectedFeatures`; keep the trailing separator format
            // without poisoning the closure key on feature toggles.
            const layoutClosureKey = `${subsetKey}\u001e`;
            // PM-38 / PM-53: Worker.postMessage is strictly FIFO. When the only
            // pending worker mutation is an already-posted `syncSharedFont`
            // (after synchronous `publishRustDocToSharedActiveFont`), we can
            // pipeline `compileEditingCached` directly behind it without
            // waiting for `syncSharedFont`'s reply on the main thread.
            if (
                !this.isWorkerDocReadySynchronously() &&
                !this.canPipelineBehindPostedSyncSharedFont()
            ) {
                await this.requireWorkerDocumentReadyForCompile(
                    'Editing compile requires a ready worker Yjs document; full babelfont JSON fallback is disabled'
                );
            }
            const compilePayload = {
                babelfontJson: '__incremental_drawing__',
                options,
                subsetKey,
                layoutClosureKey,
                subsetGlyphs: normalizedSubsetGlyphs,
                fontRevisionKey,
                filename: 'editing-font.ttf',
                _dragActive: requestMeta?.dragActive === true,
                _compileSource: requestMeta?.compileSource,
                _usePreviewDrawingOverlay:
                    requestMeta?.usePreviewDrawingOverlay === true,
                ...(requestMeta?.compileFilterOverlay
                    ? {
                          compileFilterOverlay: requestMeta.compileFilterOverlay
                      }
                    : undefined)
            };
            const compileResult =
                requestMeta?.previewOverlay && this.worker
                    ? await this.sendMessage({
                          type: 'previewOverlayAndCompile',
                          overlayLayers: requestMeta.previewOverlay,
                          compileRequest: compilePayload
                      })
                    : await this.sendMessage({
                          type: 'compileEditingCached',
                          ...compilePayload
                      });
            this.lastEditingSubsetKey = subsetKey;
            return {
                result: compileResult.result,
                filename: compileResult.filename || 'editing-font.ttf',
                time_taken: compileResult.time_taken || 0,
                fontRevisionKey: compileResult.fontRevisionKey,
                closureGlyphCount: compileResult.closureGlyphCount,
                compileSource: compileResult.compileSource
            };
        } finally {
            timelineSpanEnd(spanId);
        }
    }
    async compileCommittedDebugFont(
        subsetGlyphs: Array<string>,
        filename: string = 'debug-font.ttf',
        target: string | CompilationOptions = 'editing'
    ): Promise<{
        result: Uint8Array;
        filename: string;
        time_taken: number;
        fontHash: string;
        closureGlyphCount: number;
    }> {
        const spanId = timelineSpanStart(
            'fontCompilation.compileCommittedDebugFont'
        );
        try {
            await this.ensureInitialized();
            await this.requireWorkerDocumentReadyForCompile(
                'Debug cached compile requires a ready worker Yjs document.'
            );
            const options: CompilationOptions =
                resolveCompilationOptions(target);
            const normalizedSubsetGlyphs = normalizeSubsetGlyphs(subsetGlyphs);
            const result = await this.sendMessage({
                type: 'compileDebugCached',
                options,
                subsetGlyphs: normalizedSubsetGlyphs,
                filename,
                memoryBudgetBytes: getDebugFontCacheBudgetBytes()
            });
            return {
                result: result.result,
                filename: result.filename || filename,
                time_taken: result.time_taken || 0,
                fontHash: String(result.fontHash || ''),
                closureGlyphCount: Number(result.closureGlyphCount || 0)
            };
        } finally {
            timelineSpanEnd(spanId);
        }
    }
}

// Create global instance
const fontCompilation = new FontCompilation({
    connectInterpolation: true
});

const fullFontCompilation = new FontCompilation({
    connectInterpolation: false,
    ownsLocalSparseFontCache: false
});

// Initialize when DOM is ready
async function initFontCompilation() {
    await fontCompilation.initialize();
}

type OpenFontWorkerRequest = {
    filename: string;
    contents?: string | Uint8Array;
    packageEntries?: Record<string, Uint8Array>;
    projectEntries?: Record<string, Uint8Array>;
    timeoutMs?: number;
    preserveWorkerCache?: boolean;
};

async function getReadyFontCompilationWorker(): Promise<Worker> {
    const initialized = await fontCompilation.initialize();
    if (!initialized || !fontCompilation.worker)
        throw new Error('Font compilation worker not initialized');
    return fontCompilation.worker;
}

async function requestWorkerFontOpen<T>(
    messageType: 'openFont' | 'openFontSparse',
    timeoutLabel: string,
    {
        filename,
        contents,
        packageEntries,
        projectEntries,
        timeoutMs,
        preserveWorkerCache
    }: OpenFontWorkerRequest & { timeoutMs: number },
    parseResponse: (data: Record<string, unknown>) => T
): Promise<T> {
    const worker = await getReadyFontCompilationWorker();
    const shouldPreserveWorkerCache =
        messageType === 'openFont' && preserveWorkerCache === true;
    const transferList: Transferable[] = [];
    const seenBuffers = new Set<Transferable>();
    const adoptBytes = (
        value: Uint8Array | string | undefined
    ): Uint8Array | string | undefined =>
        value instanceof Uint8Array
            ? adoptUniqueTransferableBytes(value, seenBuffers, transferList)
            : value;
    const adoptEntryMap = (
        entries?: Record<string, Uint8Array>
    ): Record<string, Uint8Array> | undefined =>
        entries
            ? Object.fromEntries(
                  Object.entries(entries).map(([key, value]) => [
                      key,
                      adoptBytes(value) as Uint8Array
                  ])
              )
            : entries;
    const useDirectListeners =
        !worker.onmessage && typeof worker.addEventListener === 'function';
    let onDirectMessage: ((e: MessageEvent) => void) | null = null;
    let onDirectError: ((e: ErrorEvent) => void) | null = null;
    let directErrorPromise: Promise<never> | null = null;
    if (useDirectListeners) {
        onDirectMessage = (e: MessageEvent) => {
            fontCompilation.handleWorkerMessage(e);
        };
        worker.addEventListener('message', onDirectMessage);
        directErrorPromise = new Promise<never>((_resolve, reject) => {
            onDirectError = (e: ErrorEvent) => {
                reject(
                    new Error(
                        `${timeoutLabel} worker error: ${e.message || 'unknown error'}`
                    )
                );
            };
            worker.addEventListener('error', onDirectError);
        });
    }
    const sendPromise = fontCompilation.sendMessage(
        {
            type: messageType,
            filename,
            contents: adoptBytes(contents),
            packageEntries: adoptEntryMap(packageEntries),
            projectEntries: adoptEntryMap(projectEntries),
            ...(shouldPreserveWorkerCache ? { preserveWorkerCache: true } : {})
        },
        transferList,
        {
            timeoutMs,
            timeoutMessage: `${timeoutLabel} timeout after ${Math.round(timeoutMs / 1000)} seconds`
        }
    );
    const openPromise = (
        directErrorPromise
            ? Promise.race([sendPromise, directErrorPromise])
            : sendPromise
    )
        .then((data) => {
            if (!shouldPreserveWorkerCache) {
                // CW-255: Only drop JS-side worker document tracking after the
                // worker open succeeds, so a failed open never wipes or poisons
                // the currently open font's live workerDocCacheState.
                fontCompilation.resetWorkerDocumentTracking();
            }
            return parseResponse(data as Record<string, unknown>);
        })
        .finally(() => {
            if (onDirectMessage)
                worker.removeEventListener('message', onDirectMessage);
            if (onDirectError)
                worker.removeEventListener('error', onDirectError);
        });
    // Suppress unhandled rejection on the losing branch of Promise.race.
    sendPromise.catch(() => undefined);
    return await openPromise;
}

async function requestOpenFontConversion({
    filename,
    contents,
    packageEntries,
    projectEntries,
    timeoutMs = 30000,
    preserveWorkerCache
}: OpenFontWorkerRequest): Promise<string> {
    return await requestWorkerFontOpen(
        'openFont',
        'Font conversion',
        {
            filename,
            contents,
            packageEntries,
            projectEntries,
            timeoutMs,
            preserveWorkerCache
        },
        (data) => data.babelfontJson as string
    );
}

export type SparseGlyphCatalogEntry = {
    name: string;
    codepoints: number[];
    category: string;
    production_name?: string | null;
    exported: boolean;
    component_deps?: string[];
    metrics_deps?: string[];
};

export type OpenFontSparseResult = {
    filename: string;
    coreFontJson: string;
    glyphOrder: string[];
    glyphCatalog: SparseGlyphCatalogEntry[];
};

async function requestOpenFontSparse({
    filename,
    contents,
    packageEntries,
    projectEntries,
    timeoutMs = 60000
}: OpenFontWorkerRequest): Promise<OpenFontSparseResult> {
    return await requestWorkerFontOpen(
        'openFontSparse',
        'Sparse font open',
        { filename, contents, packageEntries, projectEntries, timeoutMs },
        (data) => {
            const envelope =
                typeof data.envelopeJson === 'string'
                    ? (JSON.parse(data.envelopeJson) as Record<string, unknown>)
                    : data;
            return {
                filename: String(data.filename || filename),
                coreFontJson: String(envelope.coreFontJson || '{}'),
                glyphOrder: Array.isArray(envelope.glyphOrder)
                    ? (envelope.glyphOrder as string[])
                    : [],
                glyphCatalog: Array.isArray(envelope.glyphCatalog)
                    ? (envelope.glyphCatalog as SparseGlyphCatalogEntry[])
                    : []
            };
        }
    );
}

// Start worker WASM as soon as this module evaluates so conversion does not
// wait for the rest of bootstrap and DOMContentLoaded. Skip in Jest/jsdom
// (no Worker) so import-time init does not spam "Worker is not defined".
if (typeof document !== 'undefined' && typeof Worker !== 'undefined') {
    timelineMark('fontCompilation.autoInit');
    void initFontCompilation().then(() => {
        timelineMark('fontCompilation.domInitComplete');
    });
    if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', () => {
            fontCompilation.disposeForUnload();
            fullFontCompilation.disposeForUnload();
        });
    }
}

// Expose for manual initialization if needed
(window as any).initFontCompilation = initFontCompilation;
(window as any).fontCompilation = fontCompilation;
(window as any).fullFontCompilation = fullFontCompilation;
(window as any).shapeTextWithFont = shapeTextWithFont;
(window as any).shapeTextWithFontDetailed = shapeTextWithFontDetailed;

export type { CompilationOptions };
export {
    fontCompilation,
    fullFontCompilation,
    COMPILATION_TARGETS,
    shapeTextWithFont,
    shapeTextWithFontDetailed,
    requestOpenFontConversion,
    requestOpenFontSparse
};
