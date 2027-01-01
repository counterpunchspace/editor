// Font Manager
// Keeps track of all open fonts, and access to font data.
// Also maintains the opened font dropdown UI.
// Implements editing-font compilation architecture:
// "editing" font: Recompiled on demand with subset of glyphs for display in canvas

import { isOutlineEditorInteractiveEditActive } from './glyph-canvas/interactive-edit-state';
import APP_SETTINGS from './settings';
import { ensureRustKernelReady } from './rust-kernel';
import * as Y from './rust-yrs';
import {
    fontCompilation,
    fullFontCompilation,
    requestOpenFontConversion,
    adoptTransferredUint8Array,
    isTerminalWorkerDocumentError,
    markTerminalWorkerDocumentError,
    terminalWorkerErrorDocumentId
} from './font-compilation';
import { bakeFontDrawingOffsetsForExport } from './x-translation-utils';
import {
    assertRustDocDrawingWidths,
    getRustDocBackend,
    getRustDocHandle,
    getRustDocMetaRevision,
    getRustDocTopologyRevision,
    writeStoredDrawing,
    isSandboxWriteGuardActive,
    publishSharedPreviewGlyphs,
    snapshotRustDocProxy,
    unwrapRustDocProxiesForStructuredClone
} from './rust-doc-store';
import { get_glyph_order } from './opentype-table-reader';
import {
    canSkipAnchorGposForLiveDrag,
    classifyEditingCompileRequest,
    evaluateEditingCompileResultStaleness,
    materializeMixedFusedPreviewOverlay,
    mergeFusedPreviewOverlay,
    resolveCompileFilterAndPreviewOverlays,
    shouldSyncCanonicalJsonBeforeEditingCompile,
    type FusedPreviewKerningUpdate,
    type FusedPreviewLayerUpdate,
    type FusedPreviewOverlay
} from './editing-compile-policy';
export {
    materializeMixedFusedPreviewOverlay,
    mergeFusedPreviewOverlay,
    type FusedPreviewKerningUpdate,
    type FusedPreviewLayerUpdate,
    type FusedPreviewOverlay
};
export type SparseResidencyMode =
    'full' | 'local-owner' | 'local-linked' | 'cloud';
import {
    prepareCompileFilters,
    type PreparedCompileFiltersResult
} from './compile-filter-host';
import { callSourceWasmOp } from './source-wasm-ops';
import type { Babelfont } from './babelfont';
import { stripOffsetAppliedForCompile } from './glyph-canvas/working-drawing-codec';
import { designspaceToUserspace } from './locations';
import type { DesignspaceLocation, UserspaceLocation } from './locations';
import {
    Font,
    cloneJsonValue,
    DecomposedAffineTransform,
    FIP001_BOOLEAN_KEY,
    FIP001_BOOLEAN_SUBTRACTION,
    parseFeatureVariationGlyphName,
    GLYPHS_ATTR_KEY,
    pathHasSubtractionFlag,
    withSuppressedModelRecording,
    jsonPartsToChunks,
    jsonPartsToData,
    type AxisStationCopyPlan,
    type BabelfontJsonParts
} from './babelfont-model';
import {
    canonicalizeImportedFontJson,
    canonicalizeImportedGlyphs
} from './font-import-canonicalization';
import { catalogFromCoreJson } from './filesystem-plugins/cloud-glyph-catalog';
import {
    designspaceUfoDirs,
    describeOwnFeatures,
    FolderSourceState,
    folderSourceFormatForPath,
    folderSourceRoot,
    hashBytes,
    isFolderSourceFile,
    isGlyphFile,
    joinSourcePath,
    readFolderSource,
    type FolderSourceFormat,
    folderWritePhase,
    FOLDER_WRITE_PHASES
} from './folder-source';
import type { ChangeLogEntry } from './change-log';
import { FontDocumentState, type SaveTicket } from './font-document-state';
import { compilationPlan, type CompileEditStamp } from './edit-intent';
import { jsonToYDoc, fromYDrawing, getYPath } from './change-bridge-ydoc';
import { fromYDrawingWithoutFormatSpecific } from './yjs-prelim';
import {
    describeRestingDrawingViolation,
    omitRestingDrawingRuntimeKeys,
    toRestingDrawingJson,
    toRestingShapeJson,
    withStoredIdentity
} from './resting-drawing-json';
import { sidebarErrorDisplay } from './sidebar-error-display';
import type { FilesystemPlugin } from './filesystem-plugins';
import type { FontModelReadyDetail } from './change-bridge-init';
import { mapPool } from './filesystem-plugins/cloud-bounded-io';
import {
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId
} from './filesystem-plugins/cloud-document-set';
import { catalogBucketOfDocument } from './filesystem-plugins/cloud-room-layout';
import { normalizeCloudComponentTransform } from './filesystem-plugins/plugins/cloud-plugin-support';
import {
    LocalSparseHydrator,
    sanitizeGlyphEmptyReferenceComponents,
    type LocalSparseBootstrapPayload
} from './local-sparse-hydrator';
import { clearPathStrokeCaches } from './path-stroke';
import { invalidateInktrapEvalCache } from './inktrap-engine';
import { Logger } from './logger';
import type {
    LivePreviewCompile,
    LivePreviewDrawingRecord
} from './linked-live-preview';
import { showNotice } from './font-windows/dialogs';
import { showProceedDialog } from './ui/confirm-dialog';
import { flushPendingEdits, mayReplaceCurrentFont } from './pending-edits';
import {
    timelineMark,
    timelineSpanEnd,
    timelineSpanStart
} from './perf-timeline';

const NO_OP_YJS_UPDATE = new Uint8Array([0, 0]);

const ARABIC_CORE_TYPING_CODEPOINTS: readonly number[] = [
    0x0621, 0x0622, 0x0623, 0x0624, 0x0625, 0x0626, 0x0627, 0x0628, 0x0629,
    0x062a, 0x062b, 0x062c, 0x062d, 0x062e, 0x062f, 0x0630, 0x0631, 0x0632,
    0x0633, 0x0634, 0x0635, 0x0636, 0x0637, 0x0638, 0x0639, 0x063a, 0x0641,
    0x0642, 0x0643, 0x0644, 0x0645, 0x0646, 0x0647, 0x0648, 0x0649, 0x064a,
    0x064b, 0x064c, 0x064d, 0x064e, 0x064f, 0x0650, 0x0651, 0x0652
];
const MAX_STICKY_TYPING_GLYPHS = 120;
import {
    beginLoadingCursor,
    endLoadingCursor,
    withLoadingCursor
} from './loading-cursor';
import {
    ensureStartupStateReady,
    isStartupStateReady,
    resetStartupStateReady
} from './state-restore';
import { readTabsFromFontFormatSpecific } from './glyph-canvas/editor-tabs';
import {
    decodeFeatureOverrides,
    formatUrl,
    readUrlState,
    updateUrlState
} from './url-state';
import {
    catalogEntriesForDepsParse,
    closeComponentNamesFromFontJson,
    layoutSubstitutionNamesFromSeeds,
    seedGlyphIdsFromText
} from './filesystem-plugins/cloud-font-deps';
import {
    normalizeWorkerReplayTargets,
    type WorkerReplayTarget
} from './change-log';
import {
    beginStartupInteractionLock,
    endStartupInteractionLock
} from './startup-interaction-lock';
import {
    cancelManagedFileInternalWrite,
    markManagedFileInternalWrite,
    normalizeManagedPath
} from './managed-file-events';
import { recordCollabTrace } from './collab-trace';
import { finishFontHandover, HANDOVER_QUERY_PARAM } from './main-takeover';
import tippy, { Instance as TippyInstance } from 'tippy.js';
import 'tippy.js/dist/tippy.css';
import { getTheme } from './tippy-utils';

/** Files written for a folder source, by path relative to its folder. */
type FolderSourceEntries = {
    files: Record<string, string>;
    removed: string[];
    /**
     * Files a full save leaves as they are: the glyphs that only a UFO's
     * extra layers have, which the font doesn't hold, and its features unless
     * they were edited.
     */
    kept?: string[];
    /** UFOs that keep other features than those that were edited. */
    own_features?: string[];
};

const FOLDER_WRITE_CONCURRENCY = 8;

const console = new Logger('FontManager');

/** A live stage older than this is not posted to linked windows. */
const LINKED_PREVIEW_STAGE_MAX_AGE_MS = 1000;

export type FontOpenSessionState =
    | { kind: 'idle' }
    | {
          kind: 'loading';
          openSessionId: string;
          path: string;
          openedAt: number;
          editingCompileCount: number;
          compiledSubsetKey: string;
          canvasReady: boolean;
          modelLoaded: boolean;
          interactivityReleased: boolean;
      }
    | {
          kind: 'finalizing';
          openSessionId: string;
          path: string;
          openedAt: number;
          editingCompileCount: number;
          compiledSubsetKey: string;
          interactivityReleased: boolean;
      };

type InternalFontOpenSessionState =
    | { kind: 'idle' }
    | (Exclude<FontOpenSessionState, { kind: 'idle' }> & {
          spanId: string | null;
          canvasListener: ((event: Event) => void) | null;
          timeoutId: number | null;
      });

let fontOpenSessionState: InternalFontOpenSessionState = { kind: 'idle' };
let pendingOverviewRenderWaiter: {
    openSessionId: string;
    cancel: () => void;
} | null = null;

function cancelPendingOverviewRenderWait(): void {
    const pending = pendingOverviewRenderWaiter;
    if (!pending) return;
    pendingOverviewRenderWaiter = null;
    pending.cancel();
}

/** Read-only snapshot of the active `fontLoaded` startup session (for tests). */
export function getFontOpenSessionState(): Readonly<FontOpenSessionState> {
    if (fontOpenSessionState.kind === 'idle')
        return Object.freeze({ kind: 'idle' as const });
    const {
        spanId: _spanId,
        canvasListener: _canvasListener,
        timeoutId: _timeoutId,
        ...snapshot
    } = fontOpenSessionState;
    return Object.freeze(snapshot);
}

function clearActiveOpenSessionResources(
    session: Exclude<InternalFontOpenSessionState, { kind: 'idle' }>
): void {
    if (session.canvasListener) {
        window.removeEventListener(
            'canvasInitialReady',
            session.canvasListener
        );
        session.canvasListener = null;
    }
    if (session.timeoutId !== null) {
        clearTimeout(session.timeoutId);
        session.timeoutId = null;
    }
}

export function cancelActiveOpenSession(): void {
    cancelPendingOverviewRenderWait();
    if (fontOpenSessionState.kind === 'idle') return;
    const prior = fontOpenSessionState;
    fontOpenSessionState = { kind: 'idle' };
    clearActiveOpenSessionResources(prior);
    if (!prior.interactivityReleased) {
        window.autoCompileManager?.setStartupBlocked?.(false);
        endStartupInteractionLock();
    }
    if (prior.spanId) timelineSpanEnd(prior.spanId);
}

export function setStartupEditingCompileGateForTests(options: {
    active: boolean;
    compileCount?: number;
    compiledSubsetKey?: string;
}): void {
    cancelActiveOpenSession();
    if (!options.active) return;
    fontOpenSessionState = {
        kind: 'loading',
        openSessionId: 'test-session',
        path: '',
        openedAt: 0,
        editingCompileCount: options.compileCount ?? 0,
        compiledSubsetKey: options.compiledSubsetKey ?? '',
        canvasReady: false,
        modelLoaded: false,
        interactivityReleased: true,
        spanId: null,
        canvasListener: null,
        timeoutId: null
    };
}

/** A Glyphs file format version Counterpunch can save in. */
export type GlyphsFormatVersion = 3 | 4;

const GLYPHS_FORMAT_VERSION_KEY = 'com.schriftgestalt.Glyphs.formatVersion';
const GLYPHS_SAVE_FORMAT_VERSION_KEY =
    'com.schriftgestalt.Glyphs.saveFormatVersion';

export function glyphsFormatVersionOf(
    data: unknown
): GlyphsFormatVersion | null {
    const formatSpecific = (
        data as { format_specific?: Record<string, unknown> } | null
    )?.format_specific;
    const version = Number(formatSpecific?.[GLYPHS_FORMAT_VERSION_KEY]);
    if (!Number.isFinite(version) || version <= 0) return null;
    return version >= 4 ? 4 : 3;
}

/** Asks the Glyphs writer for `version`, when one was chosen. */
function withGlyphsSaveVersion(
    data: unknown,
    version: GlyphsFormatVersion | null
): unknown {
    if (!version || !data || typeof data !== 'object' || Array.isArray(data))
        return data;
    const font = data as { format_specific?: Record<string, unknown> };
    font.format_specific = {
        ...(font.format_specific ?? {}),
        [GLYPHS_SAVE_FORMAT_VERSION_KEY]: version
    };
    return data;
}

/** V8's string length limit; other engines allow longer strings. */
const MAX_JS_STRING_LENGTH = 2 ** 29 - 24;
let maxJsStringLength = MAX_JS_STRING_LENGTH;

/** Lower the string length limit so tests can save a "too large" font. */
export function setMaxJsStringLengthForTests(length: number | null): void {
    maxJsStringLength = length ?? MAX_JS_STRING_LENGTH;
}

export type BabelfontJsonSource = string | BabelfontJsonParts;

/** The parsed value of `source`. */
function babelfontSourceData(source: BabelfontJsonSource): unknown {
    return typeof source === 'string'
        ? JSON.parse(source)
        : jsonPartsToData(source);
}

/** The text of `source` as one string, or null when it is too long for one. */
function joinedBabelfontSource(source: BabelfontJsonSource): string | null {
    if (typeof source === 'string') return source;
    const chunks = jsonPartsToChunks(source);
    let length = 0;
    for (const chunk of chunks) length += chunk.length;
    return length <= maxJsStringLength ? chunks.join('') : null;
}

function babelfontFileContents(
    source: BabelfontJsonSource
): string | Uint8Array<ArrayBuffer> {
    const joined = joinedBabelfontSource(source);
    if (joined !== null) return joined;
    const encoder = new TextEncoder();
    const encoded = jsonPartsToChunks(source as BabelfontJsonParts).map(
        (chunk) => encoder.encode(chunk)
    );
    let length = 0;
    for (const bytes of encoded) length += bytes.length;
    const contents = new Uint8Array(length);
    let offset = 0;
    for (const bytes of encoded) {
        contents.set(bytes, offset);
        offset += bytes.length;
    }
    return contents;
}

function rustBabelfontInput(source: BabelfontJsonSource): string {
    return (
        joinedBabelfontSource(source) ??
        JSON.stringify(babelfontSourceData(source))
    );
}

/** The UTF-8 bytes of saved file contents. */
export function fileContentsBytes(contents: string | Uint8Array): Uint8Array {
    return typeof contents === 'string'
        ? new TextEncoder().encode(contents)
        : contents;
}

function unsupportedSourceSaveError(path: string): Error {
    return new Error(
        `Cannot save ${path} in its original format: source saving supports .babelfont, .glyphs, .glyphspackage, .ufo and .designspace sources. Use Save As to save it in one of those.`
    );
}

function normalizeComponentTransformForRust(
    transform: unknown
): Babelfont.DecomposedAffine {
    if (Array.isArray(transform))
        return DecomposedAffineTransform.fromAffine(transform);
    return normalizeCloudComponentTransform(
        transform
    ) as Babelfont.DecomposedAffine;
}

/**
 * Serialize a local sparse font directly from `fontc-worker`'s complete
 * resident `FONT_CACHE`, avoiding any main-thread full-font JSON build.
 */
export async function serializeCachedLocalFontForSourceSave(
    path: string,
    glyphsVersion: GlyphsFormatVersion | null = null
): Promise<string> {
    const extension = path.split('.').pop()?.toLowerCase();
    await fontCompilation.requireWorkerDocumentReadyForCompile(
        'Cannot save font: the compile worker document cache is not ready.'
    );
    if (extension === 'babelfont')
        return callSourceWasmOp('export_cached_font_as_babelfont_json', []);
    if (extension === 'glyphs') {
        return glyphsVersion != null
            ? callSourceWasmOp('save_cached_font_as_glyphs_with_version', [
                  String(glyphsVersion)
              ])
            : callSourceWasmOp('save_cached_font_as_glyphs', []);
    }
    throw unsupportedSourceSaveError(path);
}

export async function serializeFontForSourceSave(
    path: string,
    source: BabelfontJsonSource,
    glyphsVersion: GlyphsFormatVersion | null = null
): Promise<string | Uint8Array<ArrayBuffer>> {
    const extension = path.split('.').pop()?.toLowerCase();
    if (extension === 'babelfont') {
        const data = babelfontSourceData(source) as {
            glyphs?: Array<{
                layers?: Array<{
                    offset?: number;
                    shapes?: unknown[];
                    anchors?: Array<{ x: number; y: number }>;
                }>;
            }>;
        };
        const baked = bakeFontDrawingOffsetsForExport(data);
        if (baked !== data) {
            return JSON.stringify(baked, null, 2);
        }
        return babelfontFileContents(source);
    }
    if (extension === 'glyphs') {
        const glyphsSerializationInput = JSON.stringify(
            withGlyphsSaveVersion(
                stampPathBooleanFlagsForGlyphsSave(babelfontSourceData(source)),
                glyphsVersion
            )
        );
        return callSourceWasmOp('save_font_as_glyphs', [
            glyphsSerializationInput
        ]);
    }
    throw unsupportedSourceSaveError(path);
}

/**
 * Serialize a font as the files of a folder source: with `glyphs`, only those
 * glyphs' files (plus font-level files with `fontLevel`). Returns null when a
 * partial save cannot express the change and the whole source must be saved.
 */
export async function serializeFolderSourceEntries(
    format: FolderSourceFormat,
    source: BabelfontJsonSource,
    request: {
        glyphs: string[] | null;
        fontLevel: boolean;
        layoutEntries: Record<string, string>;
        /** The font was read from there, see `FolderSourceState.isOrigin`. */
        isOrigin: boolean;
        /** See `FolderSourceState.isChangedElsewhere`. */
        isChangedElsewhere?: boolean;
        /** Designspace: the document's file name. */
        document?: string;
        /** Designspace: its text on disk, if there is one. */
        documentText?: string;
        /** Designspace: see `FolderSourceState.foreignNames`. */
        namesOnDisk?: string[];
    },
    glyphsVersion: GlyphsFormatVersion | null = null
): Promise<FolderSourceEntries | null> {
    const input =
        format === 'glyphspackage'
            ? JSON.stringify(
                  withGlyphsSaveVersion(
                      stampPathBooleanFlagsForGlyphsSave(
                          babelfontSourceData(source)
                      ),
                      glyphsVersion
                  )
              )
            : rustBabelfontInput(source);
    const result = JSON.parse(
        await callSourceWasmOp('save_font_source_entries', [
            format,
            input,
            JSON.stringify(request)
        ])
    ) as FolderSourceEntries | { needsFullSave: string };
    if ('needsFullSave' in result) {
        console.log(`Saving the whole source: ${result.needsFullSave}`);
        return null;
    }
    return result;
}

/** Whether the browser or the OPFS worker says a file does not exist. */
function isFileNotFoundError(error: unknown): boolean {
    return (
        (error instanceof Error || error instanceof DOMException) &&
        (error.name === 'NotFoundError' || error.name === 'ENOENT')
    );
}

async function readFileHandleOrNull(
    fileHandle: FileSystemFileHandle
): Promise<Uint8Array | null> {
    try {
        return new Uint8Array(await (await fileHandle.getFile()).arrayBuffer());
    } catch {
        return null;
    }
}

/** The file's bytes, or null when it no longer exists or is a directory. */
async function readSourceFileOrNull(
    sourcePlugin: FilesystemPlugin,
    path: string
): Promise<Uint8Array | null> {
    try {
        const content = await sourcePlugin.getAdapter().readFile(path);
        return typeof content === 'string'
            ? new TextEncoder().encode(content)
            : content;
    } catch {
        return null;
    }
}

function stampPathBooleanFlagsForGlyphsSave(data: unknown): unknown {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    const font = data as { glyphs?: unknown };
    if (!Array.isArray(font.glyphs)) return data;
    const stampShape = (shape: unknown): void => {
        if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return;
        const record = shape as Record<string, unknown>;
        const pathPayload =
            record.Path && typeof record.Path === 'object'
                ? (record.Path as Record<string, unknown>)
                : 'nodes' in record
                  ? record
                  : null;
        if (!pathPayload) return;
        const formatSpecific = (pathPayload.format_specific || {}) as Record<
            string,
            unknown
        >;
        if (!pathHasSubtractionFlag(formatSpecific)) return;
        const attr = {
            ...((formatSpecific[GLYPHS_ATTR_KEY] as
                Record<string, unknown> | undefined) || {})
        };
        attr[FIP001_BOOLEAN_KEY] = FIP001_BOOLEAN_SUBTRACTION;
        pathPayload.format_specific = {
            ...formatSpecific,
            [FIP001_BOOLEAN_KEY]: FIP001_BOOLEAN_SUBTRACTION,
            [GLYPHS_ATTR_KEY]: attr
        };
    };
    for (const glyph of font.glyphs) {
        if (!glyph || typeof glyph !== 'object') continue;
        const drawings = (glyph as { layers?: unknown }).layers;
        if (!Array.isArray(drawings)) continue;
        for (const drawing of drawings) {
            if (!drawing || typeof drawing !== 'object') continue;
            const shapes = (drawing as { shapes?: unknown }).shapes;
            if (!Array.isArray(shapes)) continue;
            for (const shape of shapes) stampShape(shape);
        }
    }
    return data;
}

export type GlyphData = {
    glyphName: string;
    layers: {
        id: string;
        name: string;
        _station: string;
        location?: DesignspaceLocation;
    }[];
    masters: {
        id: string;
        name: string;
        location: UserspaceLocation;
    }[];
    axesOrder: string[];
};

export type RustBatchDrawingTarget = {
    glyphName: string;
    layerId: string;
};

export type RustBatchMetadata = {
    changedGlyphs: string[];
    layerTargets: RustBatchDrawingTarget[];
    layerOperations: Array<{
        glyphName: string;
        layerId: string;
        oldValue?: unknown;
        newValue?: unknown;
    }>;
    mastersOperation?: {
        oldValue?: unknown;
        newValue: unknown;
    } | null;
    axesOperation?: {
        oldValue?: unknown;
        newValue: unknown;
    } | null;
    instancesOperation?: {
        oldValue?: unknown;
        newValue: unknown;
    } | null;
    rustComplete?: boolean;
};

export type RustBatchDocumentUpdate = {
    documentId: string;
    update: Uint8Array;
};

export type RustBatchResult = {
    update: Uint8Array;
    updates?: RustBatchDocumentUpdate[];
    metadata: RustBatchMetadata;
};

export type AddStationInterpolationLocation = {
    glyphName: string;
    designLocation: DesignspaceLocation;
};

type SubsetCacheEntry = {
    fontRef: WeakRef<object>;
    topologyVersion: number;
    changeVersion: number;
    sparseTopologyVersion: number;
    sparseHydrationSetVersion: number;
    isHydrationSparse: boolean;
    hydratedCount: number;
    key: string;
    result: string[];
};

type GlyphResidencyCacheEntry = {
    fontRef: WeakRef<object>;
    topologyVersion: number;
    sparseTopologyVersion: number;
    sparseHydrationSetVersion: number;
    glyphCount: number;
    resident: number;
    total: number;
};

type DrawingCacheUpdate = {
    glyphName: string;
    layerId: string;
    layerData: Babelfont.Layer;
};

type ExplicitDrawingCacheInput = DrawingCacheUpdate;

/**
 * Counters that record traffic across the JS ↔ Rust/worker boundary.
 *
 * These are the numbers the Counterpunch compilation policy locks down:
 * during interactive editing every commit MUST flow through the authoritative
 * Yjs update path (`forwardWorkerYjsUpdate` → `applyYjsUpdate` worker
 * message). Full-font
 * crossings (`storeFontJson`) MUST stay at zero outside of font open,
 * external reload, and explicit force-full sync. Tests assert the
 * deltas of these counters per edit/cascade/undo/remote operation.
 */
export type BoundaryCrossingStats = {
    /** Number of `forwardWorkerYjsUpdate` batches (1 per batch). */
    submitBatchCalls: number;
    /** Total number of drawing entries crossed in batches. */
    drawingsTransmitted: number;
    /** Number of distinct glyphs crossed in batches (running count). */
    glyphsTransmitted: number;
    /**
     * Number of full-font `storeFontJson` crossings since the last
     * reset. Should stay 0 during normal interactive editing.
     */
    fullFontCrossings: number;
};

class FontDataIntegrityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'FontDataIntegrityError';
    }
}

type SerializableDrawingRecord = {
    id?: string;
    width?: number | null;
};

type ForwardWorkerYjsUpdateOptions = {
    invalidateLayoutClosure?: boolean;
    layerTargets?: WorkerReplayTarget[];
    nonGlyphChangeHints?: string[];
    glyphRenames?: Array<{ oldName: string; newName: string }>;
    documentId?: string;
    skipRestingCheck?: boolean;
    glyphTopologyOnly?: boolean;
};

type SerializableGlyphRecord = {
    name?: string;
    layers?: SerializableDrawingRecord[];
};

type SerializableFontRecord = {
    glyphs?: SerializableGlyphRecord[];
};

function assertFiniteDrawingWidth(
    width: number | null | undefined,
    context: {
        glyphName?: string | null;
        layerId?: string | null;
        operation: string;
    }
): asserts width is number {
    if (typeof width === 'number' && Number.isFinite(width)) return;
    const glyphName = context.glyphName || '[unknown glyph]';
    const drawingId = context.layerId || '[unknown drawing]';
    throw new FontDataIntegrityError(
        `Drawing ${glyphName}/${drawingId} has invalid width during ${context.operation}; refusing to serialize malformed drawing data.`
    );
}

function assertBabelfontDrawingWidths(
    data: SerializableFontRecord,
    operation: string
): void {
    const handle = getRustDocHandle(data);
    if (handle !== null) {
        try {
            if (assertRustDocDrawingWidths(handle, operation)) return;
        } catch (error) {
            if (error instanceof FontDataIntegrityError) throw error;
            throw new FontDataIntegrityError(
                error instanceof Error ? error.message : String(error)
            );
        }
    }
    if (!Array.isArray(data?.glyphs)) return;
    for (const glyph of data.glyphs) {
        if (!Array.isArray(glyph?.layers)) continue;
        for (const drawing of glyph.layers) {
            assertFiniteDrawingWidth(drawing?.width, {
                glyphName: glyph?.name,
                layerId: drawing?.id,
                operation
            });
        }
    }
}

type ReloadCurrentFontOptions = {
    preserveUiState?: boolean;
};

type CapturedGlyphCanvasState = {
    wasEditMode: boolean;
    selectedGlyphIndex: number;
    selectedDrawingId: string | null;
    cursorPosition: number;
    textBuffer: string;
    variationSettings: UserspaceLocation | null;
    viewport: {
        scale: number;
        panX: number;
        panY: number;
    } | null;
};

export type EditingCompileContext = {
    changeSource: string | null;
    editType: CompileEditStamp;
    dataFreshnessMode:
        'authoritative-worker-yjs' | 'live-drag-worker-preview' | null;
};

type EditingCompileRequestOptions = {
    compileContext?: EditingCompileContext | null;
};

function normalizeEditingCompileContext(
    context?: EditingCompileContext | null
): EditingCompileContext {
    return {
        changeSource: context?.changeSource ?? null,
        editType: context?.editType ?? null,
        dataFreshnessMode: context?.dataFreshnessMode ?? null
    };
}

/** What a font's source held when read; see OpenedFont.folderSource. */
export type SourceSnapshot = {
    folderSource?: FolderSourceState;
    sourceFileHash?: string;
};

/** Remember what `font`'s source held when last read. */
function applySourceSnapshot(font: OpenedFont, snapshot: SourceSnapshot): void {
    if (snapshot.folderSource) font.folderSource = snapshot.folderSource;
    if (snapshot.sourceFileHash) font.sourceFileHash = snapshot.sourceFileHash;
}

export class OpenedFont {
    /** Serialized model; null until read after import or a sync. */
    private _babelfontJson: string | null = null;
    /** Goes up whenever the serialization may have changed. */
    serializationEpoch = 0;
    babelfontData: any;
    fontModel: Font; // Object model facade
    name: string;
    path: string;
    needsRecompile: boolean;
    sourcePlugin: FilesystemPlugin;
    fileHandle?: FileSystemFileHandle;
    directoryHandle?: FileSystemDirectoryHandle;
    /** The version of the font’s data and what of it is saved. */
    documentState = new FontDocumentState(() => this.isCloudBacked());
    compileRequestVersion: number; // Counter incremented on every editing-font compile request
    /** A folder source's (.ufo, .glyphspackage) files as last read or written. */
    folderSource?: FolderSourceState;
    /** A single-file source's content hash as last read or written. */
    sourceFileHash?: string;
    /**
     * The Glyphs file format version to save in, as chosen in Save As; null
     * saves in the version the font was read in.
     */
    glyphsSaveVersion: GlyphsFormatVersion | null = null;
    constructor(
        babelfontJson: string,
        path: string,
        sourcePlugin: FilesystemPlugin,
        fileHandle?: FileSystemFileHandle,
        directoryHandle?: FileSystemDirectoryHandle
    ) {
        const canonicalImport = canonicalizeImportedFontJson(babelfontJson);
        this.fontModel = canonicalImport.fontModel;
        this.babelfontData = this.fontModel.getRustDocView();
        this.sourcePlugin = sourcePlugin;
        this.fileHandle = fileHandle;
        this.directoryHandle = directoryHandle;
        assertBabelfontDrawingWidths(
            canonicalImport.fontData,
            'OpenedFont.constructor'
        );
        this.path = path;
        this.name =
            this.babelfontData?.names?.family_name?.dflt || 'Untitled Font';
        this.needsRecompile = false;
        this.compileRequestVersion = 0;
    }
    /**
     * The font as `.babelfont` JSON. Import and sync do not build it: for a
     * large font (17,000 CJK glyphs) the string goes over the engine's
     * string length limit. A read serializes the model. Code that must work
     * for any font uses `babelfontJsonSource` or `serializedFontData`.
     */
    get babelfontJson(): string {
        if (this._babelfontJson !== null) return this._babelfontJson;
        return this.fontModel.toJSONString({
            compileFacing: false
        });
    }
    set babelfontJson(json: string) {
        this._babelfontJson = json;
        this.serializationEpoch++;
    }
    /** The serialized font if built, without serializing it. */
    get builtBabelfontJson(): string {
        return this._babelfontJson ?? '';
    }
    /** The `.babelfont` JSON as one string if built, otherwise glyph by glyph. */
    babelfontJsonSource(): string | BabelfontJsonParts {
        return (
            this._babelfontJson ??
            this.fontModel.toJSONParts({ compileFacing: false })
        );
    }
    /** The parsed `.babelfont` JSON, built without one whole-font string. */
    serializedFontData(): Record<string, unknown> {
        const source = this.babelfontJsonSource();
        return typeof source === 'string'
            ? (JSON.parse(source) as Record<string, unknown>)
            : jsonPartsToData(source);
    }
    /** Install a font object already built from a linked-window snapshot. */
    static fromResidentData(
        fontData: Record<string, unknown>,
        fontModel: Font,
        path: string,
        sourcePlugin: FilesystemPlugin,
        fileHandle?: FileSystemFileHandle,
        directoryHandle?: FileSystemDirectoryHandle
    ): OpenedFont {
        const opened = Object.create(OpenedFont.prototype) as OpenedFont;
        opened.fontModel = fontModel;
        opened.babelfontData = fontModel?.getRustDocView?.() ?? fontData;
        opened._babelfontJson = null;
        opened.serializationEpoch = 0;
        opened.sourcePlugin = sourcePlugin;
        opened.fileHandle = fileHandle;
        opened.directoryHandle = directoryHandle;
        opened.path = path;
        opened.name =
            (fontData as { names?: { family_name?: { dflt?: string } } })?.names
                ?.family_name?.dflt || 'Untitled Font';
        opened.needsRecompile = false;
        opened.compileRequestVersion = 0;
        opened.documentState = new FontDocumentState(() =>
            opened.isCloudBacked()
        );
        return opened;
    }
    /**
     * Mark font as changed:
     * - needsRecompile: auto-compile pipeline should rebuild editing font
     * - documentState: save indicator and unload warnings
     * This allows tracking whether data changed during compilation
     */
    markDirty(
        changeSource?: string,
        options?: {
            requestEditingCompile?: boolean;
            keepPendingCompile?: boolean;
            compileContext?: EditingCompileContext | null;
            /** What changed, see `FontDocumentState.noteChange`. */
            change?: ChangeLogEntry[] | string[];
        }
    ): void {
        const requestEditingCompile = options?.requestEditingCompile !== false;
        const hadPendingCompile = this.needsRecompile;
        this.needsRecompile =
            requestEditingCompile ||
            (options?.keepPendingCompile === true && this.needsRecompile);
        if (hadPendingCompile && !this.needsRecompile)
            recordCollabTrace('editing-compile-dropped', [], {
                revision: this.compileRequestVersion,
                by: changeSource ?? null
            });
        this.documentState.noteChange(options?.change);
        if (requestEditingCompile) {
            this.compileRequestVersion++;
            (window as any).fontManager?.recordEditingCompileRequestContext?.(
                this.compileRequestVersion,
                options?.compileContext
            );
        }
    }
    /**
     * Request editing-font recompilation without marking font data as changed.
     * Use this when switching compilation mode (e.g. outline-only -> full)
     * without any new source data edits.
     */
    requestRecompileWithoutDataChange(
        options?: EditingCompileRequestOptions
    ): void {
        this.needsRecompile = true;
        this.compileRequestVersion++;
        (window as any).fontManager?.recordEditingCompileRequestContext?.(
            this.compileRequestVersion,
            options?.compileContext
        );
    }
    isCloudBacked(): boolean {
        return this.sourcePlugin?.getId?.() === 'cloud';
    }
    /**
     * Sync the serialized font from the object model data.
     * Call this after making changes through the object model.
     * Path nodes are arrays in both runtime and serialized storage JSON.
     * The next read of `babelfontJson` serializes the model again.
     */
    syncJsonFromModel(): void {
        // PM-28: RustDoc already enforces finite widths and normalized
        // component transforms in Rust at write time; skip the O(N) JS Proxy
        // scan/writeback over every glyph and drawing.
        if (getRustDocHandle(this.babelfontData) === null) {
            assertBabelfontDrawingWidths(
                this.babelfontData,
                'syncJsonFromModel'
            );
            this.normalizeComponentTransformsForRust(this.babelfontData.glyphs);
        }
        // `babelfontJson` backs bridge/worker seeding and must retain logical
        // automatic component placement. Rust owns physicalization at
        // compile-read; only explicit export asks for compile-facing JSON.
        this._babelfontJson = null;
        this.serializationEpoch++;
    }
    /** Prepare the glyphs' components for the Rust serializers. */
    private normalizeComponentTransformsForRust(
        glyphs: Babelfont.Glyph[] | undefined
    ): void {
        for (const glyph of glyphs || []) {
            for (const drawing of glyph.layers || []) {
                if (!drawing?.shapes) continue;
                for (let i = 0; i < drawing.shapes.length; i++) {
                    const shape = drawing.shapes[i];
                    if (
                        shape &&
                        typeof shape === 'object' &&
                        ('Path' in shape || 'Component' in shape)
                    ) {
                        throw new TypeError(
                            'Wrapped shapes are not allowed in syncJsonFromModel.'
                        );
                    }
                    const componentCandidate =
                        'reference' in shape ? shape : null;
                    if (componentCandidate) {
                        componentCandidate.transform =
                            normalizeComponentTransformForRust(
                                componentCandidate.transform
                            );
                    }
                }
            }
        }
    }
    /** Every save after an edit of the features would say it again. */
    private isToldOwnFeatures = false;
    /** The last save asked for, settled once it has ended. */
    private lastSave?: Promise<void>;
    /** Resolves once the saves asked for so far have ended. */
    async savesSettled(): Promise<void> {
        await this.lastSave;
    }
    /** Run saves one at a time, so that an older one never lands last. */
    runExclusiveSave(save: () => Promise<void>): Promise<void> {
        const result = this.savesSettled().then(save);
        this.lastSave = result.catch(() => undefined);
        return result;
    }
    /**
     * Save font using the source plugin's adapter. Every save, from any
     * backend, shows the busy cursor while it runs. `exclusive`: the caller
     * is already in `runExclusiveSave`.
     */
    save(options?: {
        stripOwned?: (fontJson: unknown) => unknown;
        exclusive?: boolean;
        /** Write the whole font: `path` was just set to a new place. */
        isFull?: boolean;
    }): Promise<void> {
        if (isSandboxWriteGuardActive()) {
            return Promise.reject(
                new Error('Font saving is locked by the sandbox write guard.')
            );
        }
        const save = () => withLoadingCursor(() => this.saveToSource(options));
        return options?.exclusive ? save() : this.runExclusiveSave(save);
    }
    private async saveToSource(options?: {
        stripOwned?: (fontJson: unknown) => unknown;
        isFull?: boolean;
    }): Promise<void> {
        if (window.fontManager?.currentFont === this) await flushPendingEdits();
        const folderFormat = folderSourceFormatForPath(this.path);
        await this.documentState.runSave(async (ticket) => {
            if (folderFormat)
                await this.saveFolderSource(folderFormat, ticket, options);
            else await this.saveSingleFileSource(ticket);
            return true;
        }, options);
        window.windowSync?.announceFontHome();
    }
    /** The compile worker's font was read for this save: is it still this one? */
    private assertStillCurrent(): void {
        if (window.fontManager?.currentFont !== this) {
            throw new Error(
                `${this.name} was closed before it was saved. Nothing was written.`
            );
        }
    }
    /**
     * Ask before writing over files somebody else changed since Counterpunch
     * last read or wrote them. Throws an AbortError when the user declines.
     */
    private async confirmOverwrite(changedElsewhere: string[]): Promise<void> {
        if (changedElsewhere.length === 0) return;
        const shown = changedElsewhere.slice(0, 5).join(', ');
        const more = changedElsewhere.length - 5;
        const overwrite = await showProceedDialog(
            'Font changed on disk',
            `${more > 0 ? `${shown} and ${more} more` : shown} changed on disk since Counterpunch last read or saved the font. Saving replaces those changes with yours.`,
            { proceedLabel: 'Overwrite', danger: true }
        );
        if (!overwrite)
            throw new DOMException('Overwriting declined', 'AbortError');
    }
    private async saveSingleFileSource(ticket: SaveTicket): Promise<void> {
        const pluginId = this.sourcePlugin.getId();
        let serializedFont: string | Uint8Array<ArrayBuffer>;
        if (window.fontManager?.isLocalSparseFont?.()) {
            serializedFont = await serializeCachedLocalFontForSourceSave(
                this.path,
                this.glyphsSaveVersion
            );
            this.assertStillCurrent();
        } else {
            if (window.fontManager?.isLinkedLocalSparseFont?.()) {
                await window.fontManager.hydrateAllLocalGlyphs();
            }
            this.syncJsonFromModel();
            serializedFont = await serializeFontForSourceSave(
                this.path,
                this.babelfontJsonSource(),
                this.glyphsSaveVersion
            );
        }
        // For disk plugin, need file handle and permission check
        if (pluginId === 'disk') {
            if (!this.fileHandle)
                throw new Error('No file handle available for disk save');
            // Check permission
            const permission = await (this.fileHandle as any).queryPermission({
                mode: 'readwrite'
            });
            if (permission !== 'granted') {
                const requestedPermission = await (
                    this.fileHandle as any
                ).requestPermission({ mode: 'readwrite' });
                if (requestedPermission !== 'granted')
                    throw new Error('Write permission not granted');
            }
            if (this.sourceFileHash) {
                const onDisk = await readFileHandleOrNull(this.fileHandle);
                if (onDisk && hashBytes(onDisk) !== this.sourceFileHash)
                    await this.confirmOverwrite([
                        this.path.split('/').pop() || this.path
                    ]);
            }
            // Write to file
            markManagedFileInternalWrite(pluginId, this.path);
            try {
                const writable = await this.fileHandle.createWritable();
                try {
                    await writable.write(serializedFont);
                    await writable.close();
                } catch (writeError) {
                    await writable.abort?.().catch(() => undefined);
                    throw writeError;
                }
            } catch (error) {
                cancelManagedFileInternalWrite(pluginId, this.path);
                if (error instanceof Error && error.name === 'SecurityError') {
                    throw new Error(
                        'Permission denied. Please re-enable disk access and try again.'
                    );
                }
                throw error;
            }
        } else {
            // For other plugins, use adapter's writeFile method
            const adapter = this.sourcePlugin.getAdapter();
            await adapter.writeFile(this.path, serializedFont);
        }
        this.sourceFileHash = hashBytes(fileContentsBytes(serializedFont));
        await this.sourcePlugin.afterSave({
            fontName: this.name,
            ...ticket.changes.summary(ticket.wasUnsaved)
        });
    }
    /**
     * Stops a save that would replace a glyph file that opening the package
     * left out. The glyph's name decides its file's name in a .glyphspackage,
     * so a new glyph can't get another file, as it does in a UFO.
     */
    private async assertNoUnreadGlyphFileIsReplaced(
        state: FolderSourceState,
        root: string,
        entries: FolderSourceEntries
    ): Promise<void> {
        if (state.format !== 'glyphspackage') return;
        const replaced: string[] = [];
        for (const path of state.unread.files) {
            const text = entries.files[path];
            if (text === undefined) continue;
            // Someone may have moved it away in the meantime.
            const bytes = await readSourceFileOrNull(
                this.sourcePlugin,
                joinSourcePath(root, path)
            );
            if (!bytes) continue;
            // A save that was interrupted has written the same file already.
            if (new TextDecoder().decode(bytes) === text)
                state.record(path, text);
            else replaced.push(path);
        }
        if (replaced.length === 0) return;
        const isOne = replaced.length === 1;
        const shown = replaced.slice(0, 5).join(', ');
        const more = replaced.length - 5;
        throw new Error(
            `Nothing was saved, as that would replace ${isOne ? 'a glyph file' : 'glyph files'} that the font’s glyph list doesn’t name: ${more > 0 ? `${shown} and ${more} more` : shown}. Rename the ${isOne ? 'glyph' : 'glyphs'} in Counterpunch, or move the ${isOne ? 'file' : 'files'} out of the package, then save again.`
        );
    }
    /**
     * Save a folder source, writing only the files whose content changed:
     * a glyph edit rewrites that glyph's file. Files a save makes obsolete
     * (a deleted or renamed glyph's) are removed.
     */
    private async saveFolderSource(
        format: FolderSourceFormat,
        ticket: SaveTicket,
        options?: { stripOwned?: (fontJson: unknown) => unknown }
    ): Promise<void> {
        const state = this.folderSource;
        if (!state) {
            throw new Error(
                `Cannot save ${this.path}: open it from its folder to save it.`
            );
        }
        const adapter = this.sourcePlugin.getAdapter();
        if (adapter.checkPermission && adapter.requestPermission) {
            if (
                (await adapter.checkPermission()) !== 'granted' &&
                (await adapter.requestPermission()) !== 'granted'
            )
                throw new Error('Write permission not granted');
        }
        const plan = ticket.changes.plan(format, ticket.wasUnsaved);
        const root = folderSourceRoot(this.path, format);
        const layoutEntries = state.layoutEntries();
        const { isOrigin, isChangedElsewhere } = state;
        const document = state.layout.document;
        const documentText = state.documentText();
        const namesOnDisk =
            format === 'designspace'
                ? await state.foreignNames(adapter, root)
                : undefined;
        let entries: FolderSourceEntries | null = null;
        if (window.fontManager?.isLinkedLocalSparseFont?.()) {
            await window.fontManager.hydrateAllLocalGlyphs();
        }
        const useCachedLocalSparse =
            !options?.stripOwned &&
            window.fontManager?.isLocalSparseFont?.() === true;
        const glyphsSaveVersionField =
            format === 'glyphspackage' && this.glyphsSaveVersion != null
                ? { glyphsSaveVersion: this.glyphsSaveVersion }
                : {};
        if (useCachedLocalSparse) {
            await fontCompilation.requireWorkerDocumentReadyForCompile(
                'Cannot save font: the compile worker document cache is not ready.'
            );
        }
        if (!plan.full) {
            if (useCachedLocalSparse) {
                const parsed = JSON.parse(
                    await callSourceWasmOp('save_cached_font_source_entries', [
                        format,
                        JSON.stringify({
                            glyphs: plan.glyphs,
                            fontLevel: plan.fontLevel,
                            layoutEntries,
                            isOrigin,
                            isChangedElsewhere,
                            document,
                            documentText,
                            namesOnDisk,
                            ...glyphsSaveVersionField
                        })
                    ])
                ) as FolderSourceEntries | { needsFullSave: string };
                entries = 'needsFullSave' in parsed ? null : parsed;
            } else {
                entries = await serializeFolderSourceEntries(
                    format,
                    this.folderSourceJson(
                        new Set(plan.glyphs),
                        options?.stripOwned
                    ),
                    {
                        glyphs: plan.glyphs,
                        fontLevel: plan.fontLevel,
                        layoutEntries,
                        isOrigin,
                        isChangedElsewhere,
                        document,
                        documentText,
                        namesOnDisk
                    },
                    this.glyphsSaveVersion
                );
            }
        }
        const isWhole = !entries;
        let stale: string[];
        if (entries) {
            stale = entries.removed.filter((path) => state.has(path));
            if (format === 'glyphspackage' && plan.fontLevel) {
                // The font-level files of a package are all written, so one
                // not written any more (a removed feature's) is stale.
                const written = new Set(Object.keys(entries.files));
                stale.push(
                    ...state
                        .managedPaths()
                        .filter(
                            (path) =>
                                !isGlyphFile(state.layout, path) &&
                                !written.has(path) &&
                                !stale.includes(path)
                        )
                );
            }
        } else {
            if (useCachedLocalSparse) {
                entries = JSON.parse(
                    await callSourceWasmOp('save_cached_font_source_entries', [
                        format,
                        JSON.stringify({
                            glyphs: null,
                            fontLevel: true,
                            layoutEntries,
                            isOrigin,
                            isChangedElsewhere,
                            document,
                            documentText,
                            namesOnDisk,
                            ...glyphsSaveVersionField
                        })
                    ])
                ) as FolderSourceEntries;
            } else {
                entries = (await serializeFolderSourceEntries(
                    format,
                    this.folderSourceJson(null, options?.stripOwned),
                    {
                        glyphs: null,
                        fontLevel: true,
                        layoutEntries,
                        isOrigin,
                        isChangedElsewhere,
                        document,
                        documentText,
                        namesOnDisk
                    },
                    this.glyphsSaveVersion
                )) as FolderSourceEntries;
            }
            const current = new Set([
                ...Object.keys(entries.files),
                ...(entries.kept ?? [])
            ]);
            stale = state.managedPaths().filter((path) => !current.has(path));
        }
        if (useCachedLocalSparse) this.assertStillCurrent();
        await this.assertNoUnreadGlyphFileIsReplaced(state, root, entries);
        // A designspace may have gained or lost UFOs; their files belong to
        // the project from this save on.
        if (document && entries.files[document] !== undefined)
            state.setUfoDirs(await designspaceUfoDirs(entries.files[document]));
        const pluginId = this.sourcePlugin.getId();
        const changed = Object.entries(entries.files).filter(
            ([path, text]) => !state.isUnchanged(path, text)
        );
        if (pluginId === 'disk') {
            const replaced = [...changed.map(([path]) => path), ...stale];
            const changedElsewhere: string[] = [];
            await mapPool(
                replaced.filter((path) => state.has(path)),
                FOLDER_WRITE_CONCURRENCY,
                async (path) => {
                    const bytes = await readSourceFileOrNull(
                        this.sourcePlugin,
                        joinSourcePath(root, path)
                    );
                    if (bytes && !state.isUnchanged(path, bytes))
                        changedElsewhere.push(path);
                }
            );
            await this.confirmOverwrite(changedElsewhere.sort());
        }
        // What is done is remembered file by file, so that a save that stops
        // half way can be repeated. Staged writes are done once committed.
        const staged = typeof adapter.discardPending === 'function';
        try {
            for (const phase of FOLDER_WRITE_PHASES)
                await mapPool(
                    changed.filter(
                        ([path]) => folderWritePhase(path) === phase
                    ),
                    FOLDER_WRITE_CONCURRENCY,
                    async ([relativePath, text]) => {
                        const path = joinSourcePath(root, relativePath);
                        markManagedFileInternalWrite(pluginId, path);
                        try {
                            await adapter.writeFile(path, text);
                        } catch (error) {
                            cancelManagedFileInternalWrite(pluginId, path);
                            throw error;
                        }
                        if (!staged) state.record(relativePath, text);
                    }
                );
            for (const relativePath of stale) {
                try {
                    await adapter.deleteItem(
                        joinSourcePath(root, relativePath),
                        false
                    );
                } catch (error) {
                    if (!isFileNotFoundError(error)) throw error;
                }
                if (!staged) state.forget(relativePath);
            }
            await this.sourcePlugin.afterSave({
                fontName: this.name,
                glyphs: plan.full ? null : plan.glyphs,
                fontLevel: plan.full || plan.fontLevel
            });
        } catch (error) {
            adapter.discardPending?.();
            // The files may be of two saves now, so the next one has to write
            // everything again.
            if (isWhole && !staged)
                this.documentState.changes.requireFullSave();
            throw error;
        }
        if (staged) {
            for (const [relativePath, text] of changed)
                state.record(relativePath, text);
            for (const relativePath of stale) state.forget(relativePath);
        }
        if (entries.own_features?.length && !this.isToldOwnFeatures) {
            this.isToldOwnFeatures = true;
            showNotice(describeOwnFeatures(entries.own_features));
        }
        console.log(
            `Saved ${this.path}: ${changed.length} file(s) written, ${stale.length} removed`
        );
    }
    /** The font as JSON for a folder save, with outlines only for `glyphs`. */
    private folderSourceJson(
        glyphs: ReadonlySet<string> | null,
        stripOwned?: (fontJson: unknown) => unknown
    ): BabelfontJsonSource {
        assertBabelfontDrawingWidths(this.babelfontData, 'folderSourceJson');
        const allGlyphs: Babelfont.Glyph[] = this.babelfontData.glyphs || [];
        this.normalizeComponentTransformsForRust(
            glyphs ? allGlyphs.filter((g) => glyphs.has(g.name)) : allGlyphs
        );
        const parts = this.fontModel.toJSONParts({
            compileFacing: false,
            glyphBodies: glyphs ?? undefined
        });
        if (!stripOwned) return parts;
        return JSON.stringify(stripOwned(jsonPartsToData(parts)));
    }
}

export type WorkerMirrorState =
    | {
          kind: 'synced';
          documentEpoch: number;
          filterEpoch: number;
          fontCacheEpoch: number;
      }
    | { kind: 'quarantined'; reason: string }
    | { kind: 'broken'; errors: Map<string, Error> };

export type SparseHydrationCoverage = {
    version: number;
    text: string;
    glyphs: Set<string>;
};

export type SparseHydrationState =
    | { kind: 'idle' }
    | {
          kind: 'hydrating';
          sessionEpoch: number;
          key: string;
          promise: Promise<void>;
          covered: SparseHydrationCoverage | null;
      }
    | { kind: 'covered'; covered: SparseHydrationCoverage };

type QueuedEditingCompile = {
    text: string;
    features: string[];
    subsetGlyphs?: string[];
    promise: Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
};

export type EditingCompileRunnerState =
    | { kind: 'idle'; lastSkippedNotReady: boolean }
    | {
          kind: 'running';
          sessionEpoch: number;
          run: Promise<unknown>;
          next: QueuedEditingCompile | null;
          lastSkippedNotReady: boolean;
      };

export type ExternalReloadState =
    | {
          kind: 'idle';
          generation: number;
          retryTimer: ReturnType<typeof setTimeout> | null;
      }
    | {
          kind: 'processing-changes';
          generation: number;
          queueTail: Promise<void>;
          pendingPaths: Set<string>;
          retryTimer: ReturnType<typeof setTimeout> | null;
      }
    | {
          kind: 'reloading-whole-source';
          generation: number;
          queueTail: Promise<void>;
          pendingPaths: Set<string>;
          retryTimer: ReturnType<typeof setTimeout> | null;
      };

export type PreviewOverlayState =
    | {
          kind: 'none';
          generation: number;
      }
    | {
          kind: 'fused';
          generation: number;
          fused: FusedPreviewOverlay;
      }
    | {
          kind: 'staged-non-fused';
          generation: number;
          staged: FusedPreviewOverlay;
      }
    | {
          kind: 'fused-with-staged';
          generation: number;
          fused: FusedPreviewOverlay;
          staged: FusedPreviewOverlay;
      };

function expandComponentReferences(
    fontModel:
        | {
              getForwardComponentIndex?: () => Map<string, Set<string>>;
              findGlyph?: (name: string) =>
                  | {
                        drawings?: Array<{
                            shapes?: Array<unknown>;
                        }>;
                    }
                  | null
                  | undefined;
          }
        | null
        | undefined,
    included: Set<string>,
    allowReference: (reference: string) => boolean,
    onAdd?: (reference: string) => void,
    initialQueue?: string[]
): void {
    const queue = initialQueue ? [...initialQueue] : [...included];
    const forwardIndex =
        typeof fontModel?.getForwardComponentIndex === 'function'
            ? fontModel.getForwardComponentIndex()
            : null;
    if (forwardIndex) {
        for (let index = 0; index < queue.length; index += 1) {
            const current = queue[index];
            if (!current) continue;
            const refs = forwardIndex.get(current);
            if (!refs) continue;
            for (const reference of refs) {
                if (allowReference(reference) && !included.has(reference)) {
                    if (onAdd) onAdd(reference);
                    else included.add(reference);
                    queue.push(reference);
                }
            }
        }
        return;
    }
    for (let index = 0; index < queue.length; index += 1) {
        const current = queue[index];
        if (!current) continue;
        const glyph = fontModel?.findGlyph?.(current);
        const drawings = Array.isArray(glyph?.drawings) ? glyph.drawings : [];
        for (const drawing of drawings) {
            const shapes = Array.isArray(drawing?.shapes) ? drawing.shapes : [];
            for (const shape of shapes) {
                const shapeRecord = shape as unknown as {
                    reference?: unknown;
                    data?: { reference?: unknown };
                };
                const reference =
                    (typeof shapeRecord.reference === 'string' &&
                        shapeRecord.reference) ||
                    (typeof shapeRecord.data?.reference === 'string' &&
                        shapeRecord.data.reference);
                if (
                    typeof reference === 'string' &&
                    allowReference(reference) &&
                    !included.has(reference)
                ) {
                    if (onAdd) onAdd(reference);
                    else included.add(reference);
                    queue.push(reference);
                }
            }
        }
    }
}
class FontManager {
    fontDisplay: HTMLElement | null;
    fontIconElement: HTMLElement | null;
    fontNameElement: HTMLElement | null;
    fontRoleBadgeElement: HTMLElement | null;
    dirtyIndicator: HTMLElement | null;
    openedFonts: Map<string, OpenedFont>; // Record of fontId to OpenedFont
    currentFontId: string | null = null;
    editingFont: Uint8Array | null;
    currentText: string;
    selectedFeatures: string[];
    glyphOrderCache: string[] | null;
    lastChangeSource: string | null = null; // Track what triggered the last change (keyboard, mouse-drag, etc.)
    lastEditType: CompileEditStamp = null;
    lastCompilationMode:
        | 'full'
        | 'outline-only'
        | 'anchor-only'
        | 'kerning-only'
        | 'text-input' = 'full'; // Track last compilation mode
    /**
     * Highest preview revision that has been applied. Live preview revisions
     * are deliberately allowed to lag queued pointer ticks: rejecting every
     * result until input becomes idle starves the visible drag path.
     */
    private lastAppliedLivePreviewRevision: number = -1;
    /**
     * Highest revision of any applied editing compile. A kerning-only result
     * newer than this is shown even when a later request is queued: during a
     * held key or a handle drag every request is soon superseded, and
     * dropping them all would freeze the text until the gesture ends.
     */
    private lastAppliedEditingRevision: number = -1;
    editingSubsetSnapshotGlyphs: string[];
    editingSubsetSnapshotKey: string;
    private _sparseHydrationState: SparseHydrationState = { kind: 'idle' };
    private _sparseTopologyVersion = 0;
    private _lastRecompileSparseHydration: {
        topologyVersion: number;
        text: string;
        subsetKey: string;
    } | null = null;
    private _lastLiveDragSubsetCache: {
        fontModel: unknown;
        topologyVersion: number;
        modelTopologyVersion: number;
        text: string;
        editingSubsetSnapshotKey: string;
        liveVisibleKey: string;
        subset: string[];
    } | null = null;
    private localSparseHydrator: LocalSparseHydrator | null = null;
    private fontSessionEpoch = 0;
    private _editingCompileRunnerState: EditingCompileRunnerState = {
        kind: 'idle',
        lastSkippedNotReady: false
    };
    private _externalReloadState: ExternalReloadState = {
        kind: 'idle',
        generation: 0,
        retryTimer: null
    };
    /** Changed files whose reload met an edit; `retryTimer` tries them again. */
    private _retryPaths = new Set<string>();
    pendingBabelfontJsonSyncAfterDrag: boolean;
    workerCacheUpdatePromise: Promise<void> | null = null;
    /**
     * Drawings the last live stage sent to the worker, for the live compile
     * request that follows it; linked windows get the same.
     */
    private _stagedLinkedPreview: {
        updates?: DrawingCacheUpdate[];
        targets?: WorkerReplayTarget[];
        stagedAt: number;
    } | null = null;
    forceFullEditingCacheRefresh: boolean;
    /**
     * Explicit worker Y.Doc mirror health state machine:
     * - `synced`: mirror is coherent with the bridge and holds live epochs
     * - `quarantined`: mirror needs a bridge reseed before incremental updates resume
     * - `broken`: terminal document integrity failure (`ClockGapError` / `BrokenDocumentError`);
     *   never reseeded or marked ready until a new font session resets the state.
     */
    private _workerMirrorState: WorkerMirrorState = {
        kind: 'synced',
        documentEpoch: 0,
        filterEpoch: 0,
        fontCacheEpoch: 0
    };
    /** Current explicit sparse-hydration state. */
    get sparseHydrationState(): SparseHydrationState {
        return this._sparseHydrationState;
    }
    get externalReloadState(): ExternalReloadState {
        return this._externalReloadState;
    }
    get isExternalReloading(): boolean {
        return this._externalReloadState.kind === 'reloading-whole-source';
    }
    private resetExternalReloadState(): void {
        this._retryPaths.clear();
        if (this._externalReloadState.retryTimer !== null) {
            clearTimeout(this._externalReloadState.retryTimer);
        }
        if (this._externalReloadState.kind !== 'idle') {
            this._externalReloadState.pendingPaths.clear();
        }
        this._externalReloadState = {
            kind: 'idle',
            generation: this._externalReloadState.generation + 1,
            retryTimer: null
        };
    }
    private _lastDerivedTextSubset: {
        fontModel: unknown;
        topologyVersion: number;
        modelTopologyVersion: number;
        text: string;
        glyphs: string[];
    } | null = null;
    private deriveCachedSubsetGlyphsFromText(text: string): string[] {
        const fontModel = this.currentFont?.fontModel ?? null;
        const modelTopologyVersion = fontModel?.topologyVersion ?? -1;
        const cached = this._lastDerivedTextSubset;
        if (
            cached &&
            cached.fontModel === fontModel &&
            cached.topologyVersion === this._sparseTopologyVersion &&
            cached.modelTopologyVersion === modelTopologyVersion &&
            cached.text === text
        ) {
            return [...cached.glyphs];
        }
        const glyphs = this.deriveSubsetGlyphsFromText(text);
        this._lastDerivedTextSubset = {
            fontModel,
            topologyVersion: this._sparseTopologyVersion,
            modelTopologyVersion,
            text,
            glyphs: [...glyphs]
        };
        return glyphs;
    }
    private resetSparseHydrationState(): void {
        this._sparseHydrationState = { kind: 'idle' };
        this._sparseHydrationSetVersion += 1;
        this._sparseTopologyVersion += 1;
        this._lastRecompileSparseHydration = null;
        this._lastLiveDragSubsetCache = null;
        this._lastDerivedTextSubset = null;
        this._glyphResidencyCache = null;
    }
    /** Bump topology version on glyph/component/feature/catalog/closure changes (not visual edits). */
    bumpSparseTopologyVersion(): void {
        this._sparseTopologyVersion += 1;
        this._lastRecompileSparseHydration = null;
        this._lastLiveDragSubsetCache = null;
        this._lastDerivedTextSubset = null;
        this._glyphResidencyCache = null;
    }
    /** Invalidate cached sparse-hydration coverage after glyphs are unloaded. */
    invalidateSparseHydrationCoverage(): void {
        this.resetSparseHydrationState();
    }
    /** Current worker mirror health state. */
    get workerMirrorState(): WorkerMirrorState {
        return this._workerMirrorState;
    }
    /** Reset a broken worker mirror back to clean synced state (tests/session reset). */
    clearWorkerBrokenDocuments(): void {
        if (this._workerMirrorState.kind === 'broken')
            this.resetWorkerMirrorState();
    }
    private resetWorkerMirrorState(): void {
        this._workerMirrorState = {
            kind: 'synced',
            documentEpoch: 0,
            filterEpoch: 0,
            fontCacheEpoch: 0
        };
    }
    private quarantineWorkerMirror(reason: string): void {
        if (this._workerMirrorState.kind !== 'broken')
            this._workerMirrorState = { kind: 'quarantined', reason };
        fontCompilation?.setWorkerCacheDocumentReady(false);
    }
    private markWorkerDocumentBroken(documentId: string, error: Error): void {
        if (this._workerMirrorState.kind === 'broken')
            this._workerMirrorState.errors.set(documentId, error);
        else {
            this._workerMirrorState = {
                kind: 'broken',
                errors: new Map<string, Error>([[documentId, error]])
            };
        }
        fontCompilation?.setWorkerCacheDocumentReady(false);
    }
    private editingCompileContextsByRevision: Map<
        string,
        EditingCompileContext
    >;
    private stickyTypingSubsetGlyphs: Set<string> = new Set();
    private _previewOverlayState: PreviewOverlayState = {
        kind: 'none',
        generation: 0
    };
    /** Current explicit preview-overlay state. */
    get previewOverlayState(): PreviewOverlayState {
        return this._previewOverlayState;
    }
    private getPendingFusedPreviewOverlay(): FusedPreviewOverlay | null {
        const state = this._previewOverlayState;
        return state.kind === 'fused' || state.kind === 'fused-with-staged'
            ? state.fused
            : null;
    }
    private getStagedNonFusedPreviewOverlay(): FusedPreviewOverlay | null {
        const state = this._previewOverlayState;
        return state.kind === 'staged-non-fused' ||
            state.kind === 'fused-with-staged'
            ? state.staged
            : null;
    }
    private clearPreviewOverlays(): void {
        this._previewOverlayState = {
            kind: 'none',
            generation: this._previewOverlayState.generation + 1
        };
    }
    private clearPendingFusedPreviewOverlayOnly(): void {
        const state = this._previewOverlayState;
        if (state.kind === 'fused-with-staged') {
            this._previewOverlayState = {
                kind: 'staged-non-fused',
                generation: state.generation,
                staged: state.staged
            };
        } else if (state.kind === 'fused') {
            this._previewOverlayState = {
                kind: 'none',
                generation: state.generation
            };
        }
    }
    private stageFusedPreviewOverlay(
        patch: Parameters<typeof mergeFusedPreviewOverlay>[1]
    ): void {
        const currentFused = this.getPendingFusedPreviewOverlay();
        const nextGeneration = this._previewOverlayState.generation + 1;
        const merged = mergeFusedPreviewOverlay(currentFused, patch);
        this._previewOverlayState = merged
            ? {
                  kind: 'fused',
                  generation: nextGeneration,
                  fused: merged
              }
            : {
                  kind: 'none',
                  generation: nextGeneration
              };
    }
    private workerYjsSendQueue: Promise<unknown>;
    private workerPreviewSendQueue: Promise<unknown>;
    private _workerYjsSendInFlight = 0;
    private _workerPreviewSendInFlight = 0;
    private _nonPipelineableWorkerCacheUpdates = 0;
    private pendingCloudBadgeVisibleAtByAssetId: Map<string, number>;
    private _cloudPersistFailure: {
        assetId: string | null;
        storageFullMessage: string | null;
    } | null = null;
    private _cloudBadgeDelayTimer: number | null = null;
    private _cloudBadgeDelayAssetId: string | null = null;
    private cloudStatusTippy: TippyInstance | null;
    /** Whether a cloud persist failure is currently latched. */
    get hasCloudPersistFailure(): boolean {
        return this._cloudPersistFailure !== null;
    }
    /**
     * Running counters for traffic across the JS \u2194 Rust/worker boundary.
     * See {@link BoundaryCrossingStats} and {@link getBoundaryCrossingStats}.
     */
    private _boundaryCrossingStats: {
        submitBatchCalls: number;
        drawingsTransmitted: number;
        fullFontCrossings: number;
        transmittedGlyphs: Set<string>;
    } = {
        submitBatchCalls: 0,
        drawingsTransmitted: 0,
        fullFontCrossings: 0,
        transmittedGlyphs: new Set<string>()
    };
    constructor() {
        this.fontDisplay = null;
        this.fontIconElement = null;
        this.fontNameElement = null;
        this.fontRoleBadgeElement = null;
        this.dirtyIndicator = null;
        this.openedFonts = new Map<string, OpenedFont>();
        this.editingFont = null; // Uint8Array of compiled editing font
        this.currentText = '';
        this.selectedFeatures = [];
        this.glyphOrderCache = null; // Cache for glyph order to avoid re-parsing
        this.clearEditingCompileContext();
        this.lastCompilationMode = 'full';
        this.lastAppliedLivePreviewRevision = -1;
        this.lastAppliedEditingRevision = -1;
        this.editingSubsetSnapshotGlyphs = [];
        this.editingSubsetSnapshotKey = '';
        this.stickyTypingSubsetGlyphs.clear();
        this.resetSparseHydrationState();
        this.localSparseHydrator?.dispose();
        this.localSparseHydrator = null;
        this._externalReloadState = {
            kind: 'idle',
            generation: 0,
            retryTimer: null
        };
        this._previewOverlayState = {
            kind: 'none',
            generation: 0
        };
        this.pendingBabelfontJsonSyncAfterDrag = false;
        this.workerCacheUpdatePromise = null;
        this.forceFullEditingCacheRefresh = false;
        this.resetWorkerMirrorState();
        this.editingCompileContextsByRevision = new Map();
        this.workerYjsSendQueue = Promise.resolve();
        this.workerPreviewSendQueue = Promise.resolve();
        this.pendingCloudBadgeVisibleAtByAssetId = new Map();
        this._cloudPersistFailure = null;
        this._cloudBadgeDelayTimer = null;
        this._cloudBadgeDelayAssetId = null;
        this.cloudStatusTippy = null;
        window.addEventListener('cloudAssetRoleChanged', () => {
            this.updateFontDisplay();
        });
    }
    init() {
        this.fontDisplay = document.getElementById('current-font-display');
        this.fontIconElement =
            this.fontDisplay?.querySelector('.font-icon') || null;
        this.fontNameElement =
            this.fontDisplay?.querySelector('.font-name') || null;
        this.fontRoleBadgeElement =
            this.fontDisplay?.querySelector('.font-window-role-badge') || null;
        this.dirtyIndicator = document.getElementById('file-dirty-indicator');
        window.addEventListener('cloudAssetNoticeChanged', () => {
            this.updateFontDisplay();
        });
        window.addEventListener('history-replay-blocked', (event) => {
            this.showHistoryReplayBlockedNotice(
                (
                    event as CustomEvent<{
                        historyAction?: string;
                        reason?: string;
                        isPassed?: boolean;
                    } | null>
                ).detail ?? null
            );
        });
        window.addEventListener('cloud-persist-failed', (event) => {
            const detail = (
                event as CustomEvent<{
                    assetId?: string;
                    storageFull?: boolean;
                    reason?: string;
                }>
            ).detail;
            const font = this.currentFontId
                ? (this.openedFonts.get(this.currentFontId) ?? null)
                : null;
            const assetId =
                typeof detail?.assetId === 'string' && detail.assetId
                    ? detail.assetId
                    : this.normalizeCloudAssetId(font);
            this._cloudPersistFailure = {
                assetId,
                storageFullMessage:
                    detail?.storageFull === true &&
                    typeof detail.reason === 'string'
                        ? detail.reason
                        : null
            };
            this.updateFontDisplay();
        });
        window.addEventListener('cloudConnectionStatusChanged', () => {
            const font = this.currentFontId
                ? (this.openedFonts.get(this.currentFontId) ?? null)
                : null;
            const assetId = this.normalizeCloudAssetId(font);
            if (
                this._cloudPersistFailure !== null &&
                assetId &&
                (this._cloudPersistFailure.assetId === null ||
                    this._cloudPersistFailure.assetId === assetId) &&
                (window.cloudPlugin?.getAssetPendingSyncCount?.(assetId) ??
                    -1) === 0 &&
                window.cloudPlugin?.getAssetConnectionStatus?.(assetId) ===
                    'connected' &&
                window.cloudPlugin?.getAssetWalHealth?.(assetId) !==
                    'unavailable'
            )
                this._cloudPersistFailure = null;
            if (this.dirtyIndicator || this.fontDisplay) {
                this.updateFontDisplay();
                void this.updateDirtyIndicator();
            } else void this.updateDirtyIndicator();
        });
    }
    private ensureCloudConnectionWarningBadge(): HTMLElement | null {
        const container = this.fontDisplay?.parentElement;
        if (!container) return null;
        let badge =
            (document.getElementById(
                'cloud-status-chip'
            ) as HTMLElement | null) ??
            (container.querySelector(
                '.cloud-status-chip'
            ) as HTMLElement | null);
        if (badge) return badge;
        badge = document.createElement('span');
        badge.id = 'cloud-status-chip';
        badge.className = 'cloud-status-chip';
        badge.setAttribute('role', 'status');
        badge.setAttribute('aria-live', 'polite');
        badge.hidden = true;
        badge.innerHTML =
            '<span class="material-symbols-outlined">cloud_done</span>';
        const shareButton = document.getElementById('share-btn');
        const cloudAccessRoleBadge = document.getElementById(
            'cloud-access-role-badge'
        );
        if (shareButton) container.insertBefore(badge, shareButton);
        else if (cloudAccessRoleBadge)
            container.insertBefore(badge, cloudAccessRoleBadge);
        else container.appendChild(badge);
        return badge;
    }
    private destroyCloudStatusTooltip(): void {
        this.cloudStatusTippy?.destroy();
        this.cloudStatusTippy = null;
    }
    private ensureCloudStatusTooltip(badge: HTMLElement): void {
        if (this.cloudStatusTippy && this.cloudStatusTippy.reference !== badge)
            this.destroyCloudStatusTooltip();
        if (this.cloudStatusTippy) return;
        this.cloudStatusTippy = tippy(badge, {
            content: '',
            allowHTML: true,
            interactive: false,
            trigger: 'mouseenter focus',
            appendTo: () => document.body,
            placement: 'bottom',
            theme: getTheme(),
            maxWidth: 360,
            onShow: (instance) => {
                instance.setProps({ theme: getTheme() });
                instance.setContent(this.buildCloudStatusTooltipContent());
            }
        });
    }
    private buildCloudStatusTooltipContent(): string {
        const currentFont = this.currentFontId
            ? (this.openedFonts.get(this.currentFontId) ?? null)
            : null;
        const warningState = this.getCloudConnectionWarningState(currentFont);
        const assetId = this.normalizeCloudAssetId(currentFont);
        const html = assetId
            ? window.cloudPlugin?.getCloudStatusTooltipHtml?.(
                  assetId,
                  warningState.title
              )
            : null;
        return html || warningState.title || '';
    }
    private syncCloudStatusTooltip(
        badge: HTMLElement,
        warningState: { visible: boolean; title: string }
    ): void {
        if (!warningState.visible) {
            this.cloudStatusTippy?.hide();
            return;
        }
        this.ensureCloudStatusTooltip(badge);
        if (this.cloudStatusTippy?.state.isVisible) {
            this.cloudStatusTippy.setContent(
                this.buildCloudStatusTooltipContent()
            );
        }
    }
    /**
     * Delay the connected pending-sync warning so brief durable-ack latency
     * does not flash the titlebar chip during normal cloud transmissions.
     */
    private shouldShowDelayedPendingCloudBadge(
        assetId: string,
        pendingSyncCount: number,
        status: string | undefined,
        hasConnectionProblem: boolean
    ): boolean {
        if (
            pendingSyncCount < 1 ||
            status !== 'connected' ||
            hasConnectionProblem
        ) {
            this.pendingCloudBadgeVisibleAtByAssetId.delete(assetId);
            if (
                this._cloudBadgeDelayTimer !== null &&
                this._cloudBadgeDelayAssetId === assetId
            )
                this.clearPendingCloudBadgeDelayTimer();
            return false;
        }
        const delayMs = 1000;
        const now = Date.now();
        let visibleAt = this.pendingCloudBadgeVisibleAtByAssetId.get(assetId);
        if (visibleAt === undefined) {
            visibleAt = now + delayMs;
            this.pendingCloudBadgeVisibleAtByAssetId.set(assetId, visibleAt);
        }
        if (now >= visibleAt) {
            if (
                this._cloudBadgeDelayTimer !== null &&
                this._cloudBadgeDelayAssetId === assetId
            )
                this.clearPendingCloudBadgeDelayTimer();
            return true;
        }
        this.armPendingCloudBadgeDelayTimer(assetId, visibleAt - now);
        return false;
    }
    private armPendingCloudBadgeDelayTimer(
        assetId: string,
        delayMs: number
    ): void {
        if (
            this._cloudBadgeDelayTimer !== null &&
            this._cloudBadgeDelayAssetId === assetId
        )
            return;
        this.clearPendingCloudBadgeDelayTimer();
        const timer = window.setTimeout(
            () => {
                if (this._cloudBadgeDelayTimer === timer) {
                    this._cloudBadgeDelayTimer = null;
                    this._cloudBadgeDelayAssetId = null;
                }
                this.updateFontDisplay();
            },
            Math.max(0, delayMs)
        );
        this._cloudBadgeDelayTimer = timer;
        this._cloudBadgeDelayAssetId = assetId;
    }
    private clearPendingCloudBadgeDelayTimer(): void {
        if (this._cloudBadgeDelayTimer !== null) {
            window.clearTimeout(this._cloudBadgeDelayTimer);
            this._cloudBadgeDelayTimer = null;
            this._cloudBadgeDelayAssetId = null;
        }
    }
    private getCloudConnectionWarningState(font: OpenedFont | null): {
        visible: boolean;
        title: string;
        icon: string;
        tone: 'idle' | 'warning' | 'error';
    } {
        const hiddenState = {
            visible: false,
            title: '',
            icon: 'cloud_done',
            tone: 'idle' as const
        };
        if (!font?.isCloudBacked()) return hiddenState;
        const assetId = this.normalizeCloudAssetId(font);
        if (!assetId) return hiddenState;
        const sizeWarningState =
            window.cloudPlugin?.getAssetSizeWarningState?.(assetId);
        if (sizeWarningState?.visible) {
            return {
                visible: true,
                title: sizeWarningState.title,
                icon: sizeWarningState.icon,
                tone: sizeWarningState.tone
            };
        }
        const notice = window.cloudPlugin?.getAssetNotice?.(assetId);
        if (notice) {
            return {
                visible: true,
                title: `Cloud status: ${notice.title}`,
                icon: notice.tone === 'error' ? 'cloud_off' : 'info',
                tone: notice.tone
            };
        }
        if (
            this._cloudPersistFailure !== null &&
            (this._cloudPersistFailure.assetId === null ||
                this._cloudPersistFailure.assetId === assetId)
        ) {
            return {
                visible: true,
                title: `Cloud status: Not saving — ${
                    this._cloudPersistFailure.storageFullMessage ??
                    'local durability persist failed'
                }`,
                icon: 'cloud_off',
                tone: 'error' as const
            };
        }
        const pendingSyncCount =
            window.cloudPlugin?.getAssetPendingSyncCount?.(assetId) ?? 0;
        const hasConnectionProblem =
            window.cloudPlugin?.hasConnectionProblem?.(assetId) ?? false;
        const status = window.cloudPlugin?.getAssetConnectionStatus?.(assetId);
        const detail = window.cloudPlugin?.getAssetConnectionDetail?.(assetId);
        const transferActivity =
            window.cloudPlugin?.getAssetTransferActivity?.(assetId) ?? 'idle';
        const transferPresentation =
            transferActivity === 'sending'
                ? {
                      icon: 'cloud_upload',
                      tone: 'idle' as const,
                      fallbackReason: 'Sending changes to the cloud'
                  }
                : transferActivity === 'receiving'
                  ? {
                        icon: 'cloud_download',
                        tone: 'idle' as const,
                        fallbackReason: 'Receiving cloud updates'
                    }
                  : null;
        const connectedPendingPresentation =
            this.shouldShowDelayedPendingCloudBadge(
                assetId,
                pendingSyncCount,
                status,
                hasConnectionProblem
            )
                ? {
                      icon: 'cloud_upload',
                      tone: 'warning' as const,
                      fallbackReason: `${pendingSyncCount} cloud edit${pendingSyncCount === 1 ? '' : 's'} waiting for durable sync`
                  }
                : null;
        type CloudBadgePresentation = {
            icon: string;
            tone: 'idle' | 'warning' | 'error';
            fallbackReason: string;
        };
        const statusTone: 'warning' | 'idle' = hasConnectionProblem
            ? 'warning'
            : 'idle';
        const statusPresentations: Record<string, CloudBadgePresentation> = {
            connecting: {
                icon: 'cloud_sync',
                tone: statusTone,
                fallbackReason: hasConnectionProblem
                    ? 'Reconnecting to the cloud room'
                    : 'Connecting to the cloud room'
            },
            authenticating: {
                icon: 'cloud_sync',
                tone: statusTone,
                fallbackReason: 'Authenticating cloud room access'
            },
            syncing: {
                icon: 'sync',
                tone: statusTone,
                fallbackReason: 'Syncing cloud room state'
            },
            ...(hasConnectionProblem
                ? {
                      disconnected: {
                          icon: 'cloud_off',
                          tone: 'warning' as const,
                          fallbackReason: 'Cloud room is disconnected'
                      }
                  }
                : {})
        };
        const fallbackPresentation: CloudBadgePresentation =
            hasConnectionProblem
                ? {
                      icon: 'cloud_alert',
                      tone: 'error',
                      fallbackReason: 'Cloud connection error'
                  }
                : {
                      icon: 'cloud_done',
                      tone: 'idle',
                      fallbackReason: 'Connected. Changes sync continuously.'
                  };
        const presentation =
            (!hasConnectionProblem &&
                (transferPresentation ?? connectedPendingPresentation)) ||
            (status ? statusPresentations[status] : undefined) ||
            fallbackPresentation;
        return {
            visible: true,
            title: `Cloud status: ${detail || presentation.fallbackReason}`,
            icon: presentation.icon,
            tone: presentation.tone
        };
    }
    setEditingCompileContext(
        changeSource: string | null,
        editType: typeof this.lastEditType
    ): void {
        this.lastChangeSource = changeSource;
        this.lastEditType = editType;
    }
    clearEditingCompileContext(): void {
        this.setEditingCompileContext(null, null);
    }
    recordEditingCompileRequestContext(
        compileRequestVersion: number,
        compileContext?: EditingCompileContext | null
    ): void {
        const revisionKey = String(compileRequestVersion);
        this.editingCompileContextsByRevision.set(revisionKey, {
            ...(compileContext === undefined
                ? {
                      changeSource: this.lastChangeSource,
                      editType: this.lastEditType,
                      dataFreshnessMode: null
                  }
                : normalizeEditingCompileContext(compileContext))
        });
        this.pruneEditingCompileRequestContexts(compileRequestVersion);
    }
    private getEditingCompileContextForRequest(
        revisionKey: string
    ): EditingCompileContext {
        return (
            this.editingCompileContextsByRevision.get(revisionKey) ??
            normalizeEditingCompileContext(null)
        );
    }
    private clearEditingCompileRequestContext(revisionKey: string): void {
        this.editingCompileContextsByRevision.delete(revisionKey);
    }
    private pruneEditingCompileRequestContexts(
        currentCompileRequestVersion: number
    ): void {
        for (const revisionKey of this.editingCompileContextsByRevision.keys()) {
            const revision = Number(revisionKey);
            if (
                Number.isFinite(revision) &&
                revision < currentCompileRequestVersion - 20
            )
                this.editingCompileContextsByRevision.delete(revisionKey);
        }
    }
    private clearEditingCompileContextIfCurrentRequest(
        changeSource: string | null,
        editType: typeof this.lastEditType,
        revisionKey: string
    ): void {
        this.clearEditingCompileRequestContext(revisionKey);
        if (!this.currentFont) return;
        if (String(this.currentFont.compileRequestVersion) !== revisionKey)
            return;
        if (
            this.lastChangeSource === changeSource &&
            this.lastEditType === editType
        )
            this.clearEditingCompileContext();
    }
    private normalizeWorkerBatchUpdate(value: unknown): Uint8Array {
        if (value instanceof Uint8Array) return value;
        if (value instanceof ArrayBuffer) return new Uint8Array(value);
        // A batch without its packet is refused, never read as no edit.
        throw new TypeError('The worker batch returned no Yjs update.');
    }
    /**
     * The batch's per-document packets exactly as the worker returned them.
     * A malformed entry is refused: dropping it would lose that document's
     * edits while the rest of the batch applies.
     */
    private normalizeWorkerBatchUpdates(
        value: unknown
    ): RustBatchDocumentUpdate[] | undefined {
        if (value === undefined || value === null) return undefined;
        if (!Array.isArray(value)) {
            throw new TypeError(
                'The worker batch returned per-document packets that are not a list.'
            );
        }
        if (value.length === 0) return undefined;
        return value.map((entry) => {
            const record =
                entry && typeof entry === 'object'
                    ? (entry as Record<string, unknown>)
                    : null;
            if (
                !record ||
                typeof record.documentId !== 'string' ||
                !record.documentId
            ) {
                throw new TypeError(
                    'The worker batch returned a packet without its document id.'
                );
            }
            return {
                documentId: record.documentId,
                update: this.normalizeWorkerBatchUpdate(record.update)
            };
        });
    }
    private parseWorkerBatchMetadata(value: unknown): RustBatchMetadata {
        if (typeof value !== 'string' || !value.length)
            throw new TypeError('The worker batch returned no metadata.');
        const rawMetadata = JSON.parse(value) as Record<string, unknown>;
        const changedGlyphs = Array.isArray(rawMetadata.changedGlyphs)
            ? rawMetadata.changedGlyphs.filter(
                  (glyphName): glyphName is string =>
                      typeof glyphName === 'string' && glyphName.length > 0
              )
            : [];
        const parseDrawingEntry = (
            raw: unknown,
            missingMessage: string
        ): {
            glyphName: string;
            layerId: string;
            record: Record<string, unknown>;
        } => {
            const record =
                raw && typeof raw === 'object'
                    ? (raw as Record<string, unknown>)
                    : {};
            const glyphName = record.glyphName;
            const drawingId = record.layerId;
            if (typeof glyphName !== 'string' || typeof drawingId !== 'string')
                throw new TypeError(missingMessage);
            return { glyphName, layerId: drawingId, record };
        };
        const drawingTargets = Array.isArray(rawMetadata.layerTargets)
            ? rawMetadata.layerTargets.map((target) => {
                  const { glyphName, layerId } = parseDrawingEntry(
                      target,
                      'The worker batch named a drawing target without its glyph or drawing.'
                  );
                  return { glyphName, layerId };
              })
            : [];
        const drawingOperations = Array.isArray(rawMetadata.layerOperations)
            ? rawMetadata.layerOperations.map((operation) => {
                  // Dropping it would apply the packet without the
                  // drawing's model update.
                  const { glyphName, layerId, record } = parseDrawingEntry(
                      operation,
                      'The worker batch returned a drawing operation without its glyph or drawing.'
                  );
                  return {
                      glyphName,
                      layerId,
                      oldValue: record.oldValue,
                      newValue: record.newValue
                  };
              })
            : [];
        // Rust's BatchValueOperation serializes Option::None as JSON null when
        // a top-level list key (axes, masters, instances) was absent from
        // font-core; normalize to undefined so undo deletes the key instead of
        // writing null.
        const parseValueOperation = (
            raw: unknown
        ): { oldValue?: unknown; newValue: unknown } | null => {
            if (!raw || typeof raw !== 'object') return null;
            const record = raw as { oldValue?: unknown; newValue: unknown };
            return {
                oldValue: record.oldValue ?? undefined,
                newValue: record.newValue
            };
        };
        const stationsOperation = parseValueOperation(
            rawMetadata.mastersOperation
        );
        const axesOperation = parseValueOperation(rawMetadata.axesOperation);
        const instancesOperation = parseValueOperation(
            rawMetadata.instancesOperation
        );
        return {
            changedGlyphs,
            layerTargets: drawingTargets,
            layerOperations: drawingOperations,
            mastersOperation: stationsOperation,
            axesOperation,
            instancesOperation,
            ...(rawMetadata.rustComplete === true ? { rustComplete: true } : {})
        };
    }
    private async requestRustBatchFromWorker(
        message: Record<string, unknown>
    ): Promise<RustBatchResult> {
        const initialized = await fontCompilation.initialize();
        if (!initialized)
            throw new Error('Font compilation worker is not initialized');
        await this.awaitWorkerCacheUpdate();
        await fontCompilation.awaitWorkerDocumentReadyForCompile();
        const response = (await fontCompilation.sendMessage(message)) as {
            update?: unknown;
            updates?: unknown;
            metadataJson?: unknown;
        };
        return {
            update: this.normalizeWorkerBatchUpdate(response.update),
            updates: this.normalizeWorkerBatchUpdates(response.updates),
            metadata: this.parseWorkerBatchMetadata(response.metadataJson)
        };
    }
    async buildWorkerReinterpolateDrawingBatch(
        glyphName: string,
        drawingId: string
    ): Promise<RustBatchResult> {
        return this.requestRustBatchFromWorker({
            type: 'reinterpolateDrawingYjs',
            glyphName,
            layerId: drawingId
        });
    }
    async buildWorkerReinterpolateStationDrawingsBatch(
        stationId: string
    ): Promise<RustBatchResult> {
        return this.requestRustBatchFromWorker({
            type: 'reinterpolateStationDrawingsYjs',
            masterId: stationId
        });
    }
    async buildWorkerAddStationWithInterpolatedDrawingsBatch(
        station: Babelfont.Master,
        interpolationLocations?: AddStationInterpolationLocation[],
        axes?: Babelfont.Axis[]
    ): Promise<RustBatchResult> {
        return this.requestRustBatchFromWorker({
            type: 'addStationWithInterpolatedDrawingsYjs',
            master: station,
            interpolationLocations: interpolationLocations ?? [],
            ...(axes ? { axes } : {})
        });
    }
    async buildWorkerAddAxisWithStationCopiesBatch(
        plan: AxisStationCopyPlan
    ): Promise<RustBatchResult> {
        return this.requestRustBatchFromWorker({
            type: 'addAxisWithStationCopiesYjs',
            plan
        });
    }
    async buildWorkerRefineDrawingSnapshotsBatch(
        baseUpdate: Uint8Array,
        overrides: Array<{
            glyphName: string;
            layerId: string;
            layer: unknown;
        }>,
        /**
         * The base batch's packets per document, glyph packets included, or
         * undefined when it had none.
         */
        baseUpdates?: Array<{ documentId: string; update: Uint8Array }>
    ): Promise<RustBatchResult> {
        if (!(baseUpdate instanceof Uint8Array)) {
            throw new TypeError(
                'Refining drawing snapshots needs the base batch’s Yjs update.'
            );
        }
        if (baseUpdates !== undefined) {
            if (!Array.isArray(baseUpdates)) {
                throw new TypeError(
                    'Base packets for a refine must be a list of {documentId, update}.'
                );
            }
            for (const packet of baseUpdates) {
                if (
                    !packet ||
                    typeof packet.documentId !== 'string' ||
                    !packet.documentId ||
                    !(packet.update instanceof Uint8Array)
                ) {
                    throw new TypeError(
                        'Each base packet for a refine needs a document id and a Yjs update.'
                    );
                }
            }
        }
        return this.requestRustBatchFromWorker({
            type: 'refineDrawingSnapshotsYjs',
            baseUpdate,
            overrides,
            baseUpdates
        });
    }
    async buildWorkerRemoveStationsBatch(
        stationIds: string[]
    ): Promise<RustBatchResult> {
        return this.requestRustBatchFromWorker({
            type: 'removeStationsYjs',
            masterIds: stationIds
        });
    }
    private ensureWindowRoleBadge(): HTMLElement | null {
        if (!this.fontDisplay) return null;
        if (!this.fontRoleBadgeElement) {
            const badge = document.createElement('span');
            badge.className = 'font-window-role-badge';
            this.fontDisplay.appendChild(badge);
            this.fontRoleBadgeElement = badge;
        }
        return this.fontRoleBadgeElement;
    }
    private updateWindowTitle() {
        const worktreeName = window.WORKTREE_NAME || '';
        const baseTitle = worktreeName
            ? `Counterpunch Editor [${worktreeName}]`
            : 'Counterpunch Editor';
        const roleSuffix = window.windowRole?.getTitleSuffix() ?? '(Main)';
        const dirtyPrefix =
            window.windowRole?.isMainWindow() &&
            this.shouldShowDirtyState(this.currentFont)
                ? '● '
                : '';
        if (this.currentFont?.name) {
            document.title = `${dirtyPrefix}${this.currentFont.name} ${roleSuffix} - ${baseTitle}`;
            return;
        }
        document.title = `${baseTitle} ${roleSuffix}`;
    }
    get currentFont(): OpenedFont | null {
        if (this.currentFontId && this.openedFonts.has(this.currentFontId)) {
            const font = this.openedFonts.get(this.currentFontId) || null;
            // Update global reference for Python/script access
            if (font) window.currentFontModel = font.fontModel;
            else window.currentFontModel = null;
            return font;
        }
        window.currentFontModel = null;
        return null;
    }
    /**
     * Show the cloud asset notice for an undo or redo the engine refused
     * because a collaborator changed the same thing since, or for a cancelled
     * edit of which a part had to stay for that reason. Other reasons
     * (document-not-loaded) have their own notice (font-windows/dialogs.ts),
     * so this shows nothing for them.
     */
    showHistoryReplayBlockedNotice(
        detail: {
            historyAction?: string;
            reason?: string;
            isPassed?: boolean;
        } | null
    ): void {
        const isEditPart = detail?.reason === 'edit-partly-kept';
        if (!isEditPart && detail?.reason !== 'collaborator-edit') return;
        const font = this.currentFontId
            ? (this.openedFonts.get(this.currentFontId) ?? null)
            : null;
        const assetId = this.normalizeCloudAssetId(font);
        const plugin = window.cloudPlugin;
        if (!assetId || !plugin?.setAssetNotice) return;
        const action = detail.historyAction === 'redo' ? 'Redo' : 'Undo';
        let title = `${action} skipped: a collaborator changed this since, and their edit was kept.`;
        if (isEditPart)
            title =
                'Not all of the edit was taken back: a collaborator changed some of it meanwhile, and that part was kept.';
        else if (detail.isPassed)
            title = `${action} passed over an edit of yours: a collaborator’s change had already replaced it.`;
        plugin.setAssetNotice(assetId, {
            kind: 'history-blocked',
            tone: 'warning',
            title
        });
        setTimeout(() => {
            plugin.clearAssetNotice?.(assetId, 'history-blocked');
        }, 8000);
    }
    private normalizeCloudAssetId(font: OpenedFont | null): string | null {
        if (!font?.isCloudBacked()) return null;
        return font.path.replace(/^cloud:\/\//, '').replace(/^\/+/, '') || null;
    }
    shouldShowDirtyState(font: OpenedFont | null): boolean {
        if (!font) return false;
        return this.hasUnsyncedChanges(font);
    }
    /**
     * Check whether a font has unsynced changes.
     *
     * A cloud font has them while edits are on their way to the cloud, any
     * other font while it differs from its file.
     */
    hasUnsyncedChanges(font: OpenedFont | null): boolean {
        if (!font) return false;
        if (!font.isCloudBacked()) return font.documentState.isUnsaved;
        const assetId = font.path.replace(/^cloud:\/\//, '');
        if (
            font === this.currentFont &&
            window.patchSyncEngine?.hasCloudPersistInFlight === true
        ) {
            // The edit is not in the outbox yet, so it is not counted below.
            return true;
        }
        return (
            (window.cloudPlugin?.getAssetPendingSyncCount?.(assetId) ?? 0) > 0
        );
    }
    hasAnyDirtyState(): boolean {
        for (const openedFont of this.openedFonts.values()) {
            if (this.shouldShowDirtyState(openedFont)) return true;
        }
        return false;
    }
    updateFontDisplay() {
        if (
            this.cloudStatusTippy &&
            !this.cloudStatusTippy.reference.isConnected
        )
            this.destroyCloudStatusTooltip();
        if (!this.fontIconElement || !this.fontNameElement) return;
        const shareButton = document.getElementById('share-btn');
        const cloudAccessRoleBadge = document.getElementById(
            'cloud-access-role-badge'
        );
        const cloudConnectionWarningBadge =
            this.ensureCloudConnectionWarningBadge();
        const isCloudPluginVisibleInUI =
            window.cloudPlugin?.isVisibleInUI?.() !== false;
        const roleLabel = window.windowRole?.getRoleLabel() ?? 'Main';
        const roleBadge = this.ensureWindowRoleBadge();
        if (roleBadge) {
            roleBadge.textContent = roleLabel;
            roleBadge.setAttribute('title', `Window role: ${roleLabel}`);
        }
        if (this.openedFonts.size === 0 || !this.currentFontId) {
            // No fonts open
            this.fontIconElement.innerHTML = '';
            this.fontNameElement.textContent = 'No fonts open';
            if (this.fontDisplay) this.fontDisplay.title = roleLabel;
            if (shareButton) {
                shareButton.classList.remove('visible');
                shareButton.hidden = !isCloudPluginVisibleInUI;
                shareButton.setAttribute('title', 'Invite people');
            }
            if (cloudConnectionWarningBadge) {
                cloudConnectionWarningBadge.classList.remove(
                    'visible',
                    'tone-error',
                    'tone-warning'
                );
                cloudConnectionWarningBadge.hidden = true;
                cloudConnectionWarningBadge.removeAttribute('title');
                cloudConnectionWarningBadge.removeAttribute('aria-label');
                this.destroyCloudStatusTooltip();
            }
            if (cloudAccessRoleBadge) {
                cloudAccessRoleBadge.classList.remove(
                    'visible',
                    'role-editor',
                    'role-viewer'
                );
                cloudAccessRoleBadge.innerHTML = '';
                cloudAccessRoleBadge.removeAttribute('title');
            }
        } else {
            // Display current font
            const currentFont = this.openedFonts.get(this.currentFontId);
            if (currentFont) {
                const sourceIcon = currentFont.sourcePlugin.getIcon();
                const sourceName = currentFont.sourcePlugin.getName();
                this.fontIconElement.innerHTML = sourceIcon;
                this.fontNameElement.textContent = currentFont.name;
                if (this.fontDisplay) {
                    this.fontDisplay.title = `${currentFont.path} (${sourceName}) — ${roleLabel}`;
                }
                if (cloudConnectionWarningBadge) {
                    const warningState = isCloudPluginVisibleInUI
                        ? this.getCloudConnectionWarningState(currentFont)
                        : {
                              visible: false,
                              title: '',
                              icon: 'cloud_done',
                              tone: 'idle' as const
                          };
                    cloudConnectionWarningBadge.classList.toggle(
                        'visible',
                        warningState.visible
                    );
                    cloudConnectionWarningBadge.classList.toggle(
                        'tone-error',
                        warningState.visible && warningState.tone === 'error'
                    );
                    cloudConnectionWarningBadge.classList.toggle(
                        'tone-warning',
                        warningState.visible && warningState.tone === 'warning'
                    );
                    if (warningState.visible) {
                        cloudConnectionWarningBadge.hidden = false;
                        cloudConnectionWarningBadge.removeAttribute('title');
                        cloudConnectionWarningBadge.setAttribute(
                            'aria-label',
                            warningState.title
                        );
                        const iconElement =
                            cloudConnectionWarningBadge.querySelector(
                                '.material-symbols-outlined'
                            );
                        if (iconElement)
                            iconElement.textContent = warningState.icon;
                        this.syncCloudStatusTooltip(
                            cloudConnectionWarningBadge,
                            warningState
                        );
                    } else {
                        cloudConnectionWarningBadge.hidden = true;
                        cloudConnectionWarningBadge.removeAttribute('title');
                        cloudConnectionWarningBadge.removeAttribute(
                            'aria-label'
                        );
                        this.destroyCloudStatusTooltip();
                    }
                }
                if (cloudAccessRoleBadge) {
                    const cloudRole = currentFont.isCloudBacked()
                        ? isCloudPluginVisibleInUI
                            ? (window.cloudPlugin?.getCurrentAssetRole?.() ??
                              null)
                            : null
                        : null;
                    const isAuthenticated =
                        window.authManager?.isAuthenticated?.() !== false;
                    if (shareButton) {
                        const shouldShowShareButton =
                            isAuthenticated &&
                            isCloudPluginVisibleInUI &&
                            currentFont.isCloudBacked() &&
                            cloudRole === 'owner';
                        shareButton.classList.toggle(
                            'visible',
                            shouldShowShareButton
                        );
                        shareButton.hidden = !isCloudPluginVisibleInUI;
                        shareButton.setAttribute(
                            'title',
                            currentFont.isCloudBacked()
                                ? 'Invite people'
                                : 'Manage access'
                        );
                    }
                    if (cloudRole === 'editor' || cloudRole === 'viewer') {
                        cloudAccessRoleBadge.classList.add('visible');
                        cloudAccessRoleBadge.classList.remove(
                            cloudRole === 'editor'
                                ? 'role-viewer'
                                : 'role-editor'
                        );
                        cloudAccessRoleBadge.classList.add(`role-${cloudRole}`);
                        cloudAccessRoleBadge.innerHTML = `<span class="material-symbols-outlined">${cloudRole === 'editor' ? 'edit' : 'visibility'}</span>`;
                        cloudAccessRoleBadge.setAttribute(
                            'title',
                            cloudRole === 'editor'
                                ? 'Editor access. You can modify this shared font.'
                                : 'Viewer access. You can inspect but not change this shared font.'
                        );
                    } else {
                        cloudAccessRoleBadge.classList.remove(
                            'visible',
                            'role-editor',
                            'role-viewer'
                        );
                        cloudAccessRoleBadge.hidden = !isCloudPluginVisibleInUI;
                        cloudAccessRoleBadge.innerHTML = '';
                        cloudAccessRoleBadge.removeAttribute('title');
                    }
                }
            }
        }
        this.updateWindowTitle();
    }
    async updateDirtyIndicator() {
        if (!this.dirtyIndicator) return;
        const shouldShowIndicator =
            window.windowRole?.isMainWindow() &&
            this.shouldShowDirtyState(this.currentFont);
        if (this.currentFont?.isCloudBacked()) {
            const assetId = this.currentFont.path.replace(/^cloud:\/\//, '');
            const pendingCount =
                window.cloudPlugin?.getAssetPendingSyncCount?.(assetId) ?? 0;
            this.dirtyIndicator!.title =
                pendingCount > 0
                    ? `Syncing ${pendingCount} change${pendingCount !== 1 ? 's' : ''}…`
                    : this.hasUnsyncedChanges(this.currentFont)
                      ? 'Syncing changes…'
                      : 'Cloud font — changes sync continuously';
        } else this.dirtyIndicator!.title = 'File has unsaved changes';
        // Update visual indicator
        if (shouldShowIndicator) this.dirtyIndicator!.classList.add('visible');
        else this.dirtyIndicator!.classList.remove('visible');
        this.updateWindowTitle();
    }
    async onOpened() {
        await this.updateFontDisplay();
        // Update save button state
        if (window.saveButton) window.saveButton.updateButtonState();
    }
    async onClosed() {
        await this.onOpened();
    }
    private resetStateForNewFont(): void {
        this.fontSessionEpoch += 1;
        this.resetExternalReloadState();
        this.openedFonts.clear();
        this.currentFontId = null;
        this.editingFont = null;
        this.glyphOrderCache = null;
        this.editingSubsetSnapshotGlyphs = [];
        this.editingSubsetSnapshotKey = '';
        this.stickyTypingSubsetGlyphs.clear();
        this.resetSparseHydrationState();
        if (
            this._editingCompileRunnerState.kind === 'running' &&
            this._editingCompileRunnerState.next
        )
            this._editingCompileRunnerState.next.resolve(this.editingFont);
        this._editingCompileRunnerState = {
            kind: 'idle',
            lastSkippedNotReady: false
        };
        this.localSparseHydrator?.dispose();
        this.localSparseHydrator = null;
        this.clearEditingCompileContext();
        this.lastCompilationMode = 'full';
        this.lastAppliedLivePreviewRevision = -1;
        this.lastAppliedEditingRevision = -1;
        this.clearPreviewOverlays();
        this._stagedLinkedPreview = null;
        this.pendingBabelfontJsonSyncAfterDrag = false;
        this.forceFullEditingCacheRefresh = false;
        this.editingCompileContextsByRevision.clear();
        this._boundaryCrossingStats.transmittedGlyphs.clear();
        clearPathStrokeCaches();
        invalidateInktrapEvalCache();
        fontCompilation.resetStoreFontJsonState();
        this.resetWorkerMirrorState();
        window.currentFontModel = null;
        (window.fontInterpolation as any)?.resetRequestTracking?.();
        if (window.glyphCanvas)
            window.glyphCanvas.resetForOpenedFontReplacement();
    }
    private async readFromFileHandle(
        fileHandle: FileSystemFileHandle,
        extension: string
    ): Promise<string | Uint8Array> {
        const file = await fileHandle.getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (extension === 'babelfont')
            return new TextDecoder('utf-8').decode(bytes);
        return bytes;
    }
    /**
     * Read and convert the font's source again. `snapshot` receives what was
     * read, for telling later external changes from Counterpunch's own.
     */
    private async loadBabelfontJsonFromSource(
        font: OpenedFont,
        snapshot: SourceSnapshot = {}
    ): Promise<string> {
        const extension = font.path.split('.').pop()?.toLowerCase() || '';
        const isGlyphsPackage =
            extension === 'glyphspackage' || extension === 'glyphpackage';
        const isUfoDirectory = extension === 'ufo';
        const isDesignspace = extension === 'designspace';
        const isDetachedDiskSource =
            font.sourcePlugin.getId() === 'disk' &&
            !font.directoryHandle &&
            !!font.fileHandle;
        let contents: string | Uint8Array | undefined;
        let packageEntries: Record<string, Uint8Array> | undefined;
        let projectEntries: Record<string, Uint8Array> | undefined;
        if (isDetachedDiskSource) {
            if (isGlyphsPackage || isUfoDirectory || isDesignspace) {
                throw new Error(
                    'This source format requires folder context. Attach the containing folder in Disk context and reopen the source from there.'
                );
            }
            contents = await this.readFromFileHandle(
                font.fileHandle!,
                extension
            );
        } else if (isGlyphsPackage || isUfoDirectory || isDesignspace) {
            const format = isGlyphsPackage
                ? 'glyphspackage'
                : isUfoDirectory
                  ? 'ufo'
                  : 'designspace';
            const { entries, state } = await readFolderSource(
                font.sourcePlugin.getAdapter(),
                font.path,
                format
            );
            if (
                isGlyphsPackage &&
                (!entries['fontinfo.plist'] || !entries['order.plist'])
            ) {
                throw new Error(
                    'Invalid .glyphspackage: missing fontinfo.plist or order.plist'
                );
            }
            if (isGlyphsPackage) packageEntries = entries;
            else projectEntries = entries;
            snapshot.folderSource = state;
        } else {
            contents = await font.sourcePlugin.getAdapter().readFile(font.path);
            if (extension === 'babelfont' && contents instanceof Uint8Array)
                contents = new TextDecoder('utf-8').decode(contents);
        }
        if (contents !== undefined) {
            snapshot.sourceFileHash = hashBytes(
                typeof contents === 'string'
                    ? new TextEncoder().encode(contents)
                    : contents
            );
        }
        if (extension === 'babelfont') return contents as string;
        return await requestOpenFontConversion({
            filename: font.path.split('/').pop() || font.path,
            contents,
            packageEntries,
            projectEntries,
            preserveWorkerCache: true
        });
    }
    private captureGlyphCanvasState(): CapturedGlyphCanvasState | null {
        const glyphCanvas = window.glyphCanvas as any;
        if (!glyphCanvas || !glyphCanvas.textRunEditor) return null;
        return {
            wasEditMode: !!glyphCanvas.outlineEditor?.active,
            selectedGlyphIndex:
                typeof glyphCanvas.textRunEditor.selectedGlyphIndex === 'number'
                    ? glyphCanvas.textRunEditor.selectedGlyphIndex
                    : -1,
            selectedDrawingId:
                glyphCanvas.outlineEditor?.selectedDrawingId || null,
            cursorPosition:
                typeof glyphCanvas.textRunEditor.cursorPosition === 'number'
                    ? glyphCanvas.textRunEditor.cursorPosition
                    : 0,
            textBuffer: glyphCanvas.textRunEditor.textBuffer || '',
            variationSettings: glyphCanvas.axesManager?.variationSettings
                ? { ...glyphCanvas.axesManager.variationSettings }
                : null,
            viewport: glyphCanvas.viewportManager
                ? {
                      scale: glyphCanvas.viewportManager.scale,
                      panX: glyphCanvas.viewportManager.panX,
                      panY: glyphCanvas.viewportManager.panY
                  }
                : null
        };
    }
    private async restoreGlyphCanvasState(
        state: CapturedGlyphCanvasState
    ): Promise<void> {
        const glyphCanvas = window.glyphCanvas as any;
        if (!glyphCanvas || !glyphCanvas.textRunEditor) return;
        if (state.variationSettings && glyphCanvas.axesManager) {
            glyphCanvas.axesManager.variationSettings = {
                ...state.variationSettings
            };
        }
        // Font compile/reload captures are often older than live typing
        // (constructor default "Hamburgevons" vs setTextBuffer). Never
        // replace the live buffer from that snapshot.
        glyphCanvas.textRunEditor.shapeText();
        const maxCursorPosition = glyphCanvas.textRunEditor.textBuffer.length;
        glyphCanvas.textRunEditor.cursorPosition = Math.max(
            0,
            Math.min(state.cursorPosition, maxCursorPosition)
        );
        glyphCanvas.textRunEditor.updateCursorVisualPosition();
        if (state.wasEditMode && state.selectedGlyphIndex >= 0) {
            await glyphCanvas.textRunEditor.selectGlyphByIndex(
                state.selectedGlyphIndex
            );
            if (state.selectedDrawingId) {
                glyphCanvas.outlineEditor.selectedDrawingId =
                    state.selectedDrawingId;
            }
        } else if (glyphCanvas.outlineEditor?.active)
            glyphCanvas.exitGlyphEditMode();
        if (state.viewport && glyphCanvas.viewportManager) {
            glyphCanvas.viewportManager.scale = state.viewport.scale;
            glyphCanvas.viewportManager.panX = state.viewport.panX;
            glyphCanvas.viewportManager.panY = state.viewport.panY;
        }
        glyphCanvas.render();
    }
    /**
     * React to files of the current font's source changing on disk. Files
     * that still hold what Counterpunch read or wrote (its own saves) are
     * ignored. In a folder source, changed glyph files update just those
     * glyphs; anything else reloads the whole source. Changes arriving while
     * one is handled are handled after it.
     */
    handleExternalSourceChanges(changedPaths: string[]): Promise<void> {
        const generation = this._externalReloadState.generation;
        const pendingPaths =
            this._externalReloadState.kind === 'idle'
                ? new Set<string>()
                : this._externalReloadState.pendingPaths;
        for (const path of changedPaths) pendingPaths.add(path);
        const prevTail =
            this._externalReloadState.kind === 'idle'
                ? Promise.resolve()
                : this._externalReloadState.queueTail;
        const retryTimer = this._externalReloadState.retryTimer;
        const nextQueue = prevTail
            .then(() => {
                if (this._externalReloadState.generation !== generation) return;
                return this.processExternalSourceChanges(
                    pendingPaths,
                    generation
                );
            })
            .then(() => window.windowSync?.announceFontHome())
            .catch((error) => {
                if (this._externalReloadState.generation !== generation) return;
                console.error('External source change failed:', error);
                alert(
                    `Failed to reload externally changed font: ${error instanceof Error ? error.message : String(error)}`
                );
            })
            .finally(() => {
                if (
                    this._externalReloadState.kind === 'processing-changes' &&
                    this._externalReloadState.generation === generation &&
                    this._externalReloadState.queueTail === nextQueue &&
                    this._externalReloadState.pendingPaths.size === 0
                ) {
                    this._externalReloadState = {
                        kind: 'idle',
                        generation,
                        retryTimer: this._externalReloadState.retryTimer
                    };
                }
            });
        if (this._externalReloadState.kind === 'reloading-whole-source') {
            this._externalReloadState = {
                ...this._externalReloadState,
                queueTail: nextQueue,
                pendingPaths
            };
        } else {
            this._externalReloadState = {
                kind: 'processing-changes',
                generation,
                queueTail: nextQueue,
                pendingPaths,
                retryTimer
            };
        }
        return nextQueue;
    }
    private async processExternalSourceChanges(
        pendingPaths: Set<string>,
        reloadGeneration: number = this._externalReloadState.generation
    ): Promise<void> {
        const changedPaths = [...pendingPaths];
        pendingPaths.clear();
        const font = this.currentFont;
        if (!font || changedPaths.length === 0) return;
        // A running save still has to note what it wrote.
        await font.savesSettled();
        if (this.currentFont !== font) return;
        const sessionFence = this.createSessionFence();
        const isSupersededSession = () =>
            sessionFence() ||
            this._externalReloadState.generation !== reloadGeneration;
        const format = folderSourceFormatForPath(font.path);
        if (format && font.folderSource) {
            await this.applyFolderSourceChanges(
                font,
                format,
                changedPaths,
                isSupersededSession
            );
            return;
        }
        let diskHash: string | undefined;
        if (font.sourceFileHash) {
            // A file launched on its own is read through its handle.
            const bytes =
                font.fileHandle && !font.directoryHandle
                    ? await readFileHandleOrNull(font.fileHandle)
                    : await readSourceFileOrNull(font.sourcePlugin, font.path);
            if (isSupersededSession()) return;
            if (bytes) diskHash = hashBytes(bytes);
            if (diskHash === font.sourceFileHash) return;
        }
        const kept = await this.reloadWholeSourceUnlessKeepingLocal(
            font,
            changedPaths,
            isSupersededSession
        );
        // The next save replaces the file without asking again.
        if (kept && diskHash) font.sourceFileHash = diskHash;
    }
    /**
     * Whether an edit is open or still on its way into the font: a drag or
     * held arrow key shows on the canvas before its transaction begins.
     */
    private isEditInProgress(): boolean {
        return (
            Boolean(window.patchSyncEngine?.txDepth) ||
            isOutlineEditorInteractiveEditActive(
                window.glyphCanvas?.outlineEditor
            )
        );
    }
    /**
     * Handle `paths` again once no edit is open: their reload met an edit, and
     * the font now may have unsaved changes to ask about.
     */
    private retryExternalSourceChanges(
        paths: string[],
        isSupersededSession: () => boolean
    ): void {
        for (const path of paths) this._retryPaths.add(path);
        if (this._externalReloadState.retryTimer !== null)
            clearTimeout(this._externalReloadState.retryTimer);
        const retryTimer = setTimeout(() => {
            this._externalReloadState = {
                ...this._externalReloadState,
                retryTimer: null
            };
            if (!isSupersededSession() && this.isEditInProgress()) {
                this.retryExternalSourceChanges([], isSupersededSession);
                return;
            }
            const waiting = [...this._retryPaths];
            this._retryPaths.clear();
            if (isSupersededSession()) return;
            void this.handleExternalSourceChanges(waiting);
        }, 250);
        this._externalReloadState = {
            ...this._externalReloadState,
            retryTimer
        };
    }
    /** Resolves true when the user keeps their changes over the source's. */
    private async reloadWholeSourceUnlessKeepingLocal(
        font: OpenedFont,
        changedPaths: string[],
        isSupersededSession: () => boolean = this.createSessionFence()
    ): Promise<boolean> {
        if (isSupersededSession()) return false;
        if (font.documentState.isUnsaved) {
            const shouldReload = await showProceedDialog(
                'Font changed on disk',
                `${font.path.split('/').pop()} changed on disk, and you have unsaved changes. Reload it from disk and discard them, or keep your changes?`,
                {
                    proceedLabel: 'Reload from disk',
                    cancelLabel: 'Keep my changes',
                    danger: true
                }
            );
            if (isSupersededSession()) return false;
            if (!shouldReload) return true;
        }
        const reloaded = await this.reloadCurrentFontFromSource({
            preserveUiState: true
        });
        if (!reloaded && !isSupersededSession())
            this.retryExternalSourceChanges(changedPaths, isSupersededSession);
        return false;
    }
    private async applyFolderSourceChanges(
        font: OpenedFont,
        format: FolderSourceFormat,
        changedPaths: string[],
        isSupersededSession: () => boolean = this.createSessionFence()
    ): Promise<void> {
        const state = font.folderSource!;
        const sourceRoot = folderSourceRoot(font.path, format);
        const root = `${normalizeManagedPath(sourceRoot).replace(/\/+$/, '')}/`;
        const relativePaths = [
            ...new Set(
                changedPaths
                    .map(normalizeManagedPath)
                    .filter((path) => path.startsWith(root))
                    .map((path) => path.slice(root.length))
                    .filter((path) => isFolderSourceFile(state.layout, path))
            )
        ];
        const changed: Array<{ path: string; bytes: Uint8Array | null }> = [];
        for (const relativePath of relativePaths) {
            const bytes = await readSourceFileOrNull(
                font.sourcePlugin,
                joinSourcePath(sourceRoot, relativePath)
            );
            if (isSupersededSession()) return;
            const unchanged =
                bytes === null
                    ? !state.has(relativePath)
                    : state.isUnchanged(relativePath, bytes);
            if (!unchanged) changed.push({ path: relativePath, bytes });
        }
        if (changed.length === 0) return;
        const onlyGlyphFiles = changed.every(
            ({ path, bytes }) =>
                bytes !== null &&
                state.has(path) &&
                isGlyphFile(state.layout, path)
        );
        if (
            onlyGlyphFiles &&
            (await this.reloadGlyphFiles(
                font,
                format,
                changed as Array<{ path: string; bytes: Uint8Array }>,
                isSupersededSession
            ))
        )
            return;
        if (isSupersededSession()) return;
        const kept = await this.reloadWholeSourceUnlessKeepingLocal(
            font,
            changedPaths,
            isSupersededSession
        );
        if (!kept) return;
        // Keeping the local font: the next save writes it over these files, but
        // leaves glyph files alone that the font on disk doesn't list either.
        const { state: onDisk } = await readFolderSource(
            font.sourcePlugin.getAdapter(),
            font.path,
            format
        );
        if (isSupersededSession()) return;
        for (const { path, bytes } of changed) {
            if (bytes) state.record(path, bytes);
            else state.forget(path);
        }
        font.documentState.noteChange();
        state.unread = onDisk.unread;
        state.isChangedElsewhere = true;
        await this.updateDirtyIndicator();
    }
    /**
     * Update the glyphs whose files changed, from those files alone. Returns
     * false when the change needs a whole reload: a glyph is new, its kerning
     * groups changed (in a .glyphspackage), or the source calls the stations
     * something else than the font does, so that the drawings read from it
     * would be at none of the font’s or at the wrong one.
     */
    private async reloadGlyphFiles(
        font: OpenedFont,
        format: FolderSourceFormat,
        changed: Array<{ path: string; bytes: Uint8Array }>,
        isSupersededSession: () => boolean = this.createSessionFence()
    ): Promise<boolean> {
        const state = font.folderSource!;
        const sourceRoot = folderSourceRoot(font.path, format);
        const bridge = window.patchSyncEngine;
        if (!bridge) return false;
        const decoder = new TextDecoder();
        const liveData = font.babelfontData as Babelfont.Font;
        const liveGlyph = (name: string) => this.getGlyph(name);
        const stations = liveData.masters || [];
        let glyphs: Babelfont.Glyph[];
        if (format === 'ufo' || format === 'designspace') {
            const layoutJson = JSON.stringify(state.layoutEntries());
            const document = state.documentText();
            const stationId =
                stations.length === 1 ? stations[0].id : undefined;
            if (format === 'designspace' ? !document : !stationId) return false;
            const changedPaths = JSON.stringify(
                changed.map(({ path }) => path)
            );
            const located = JSON.parse(
                format === 'designspace'
                    ? await callSourceWasmOp(
                          'designspace_glyph_files_for_paths',
                          [document!, layoutJson, changedPaths]
                      )
                    : await callSourceWasmOp('ufo_glyph_files_for_paths', [
                          layoutJson,
                          changedPaths
                      ])
            ) as {
                glyphs: Record<string, string[]>;
                unknown: string[];
                stations?: Array<[string, string, string | null]>;
            };
            if (isSupersededSession()) return true;
            // A designspace knows a station by its name; the font keeps the id
            // it had when it was opened.
            const own = stations.map(({ id, format_specific: specific }) => [
                id,
                specific?.['norad.designspace.filename'] ?? null,
                specific?.['norad.designspace.layer'] ?? null
            ]);
            if (
                format === 'designspace' &&
                JSON.stringify(located.stations) !== JSON.stringify(own)
            )
                return false;
            if (located.unknown.length > 0) return false;
            const changedText = new Map(
                changed.map(({ path, bytes }) => [path, decoder.decode(bytes)])
            );
            const glifs: Record<string, string> = {};
            for (const path of Object.values(located.glyphs).flat()) {
                const text =
                    changedText.get(path) ??
                    (await readSourceFileOrNull(
                        font.sourcePlugin,
                        joinSourcePath(sourceRoot, path)
                    ).then((bytes) => (bytes ? decoder.decode(bytes) : null)));
                if (isSupersededSession()) return true;
                if (text === null || text === undefined) return false;
                glifs[path] = text;
            }
            const names = JSON.stringify(Object.keys(located.glyphs));
            const fromDisk = JSON.parse(
                format === 'designspace'
                    ? await callSourceWasmOp('load_designspace_glyphs', [
                          document!,
                          layoutJson,
                          JSON.stringify(glifs),
                          names
                      ])
                    : await callSourceWasmOp('load_ufo_glyphs', [
                          layoutJson,
                          JSON.stringify(glifs),
                          names,
                          stationId!
                      ])
            ) as Babelfont.Glyph[];
            if (isSupersededSession()) return true;
            glyphs = [];
            for (const diskGlyph of fromDisk) {
                const live = liveGlyph(diskGlyph.name);
                if (!live) return false;
                // A .glif holds a glyph's drawings and codepoints; the rest is
                // in lib.plist, which did not change.
                glyphs.push({
                    ...live,
                    layers: diskGlyph.layers,
                    codepoints: diskGlyph.codepoints
                });
            }
        } else {
            const fontinfo = state.fontinfoText();
            if (!fontinfo) return false;
            const loaded = JSON.parse(
                await callSourceWasmOp('load_glyphspackage_glyphs', [
                    fontinfo,
                    JSON.stringify(
                        Object.fromEntries(
                            changed.map(({ path, bytes }) => [
                                path,
                                decoder.decode(bytes)
                            ])
                        )
                    )
                ])
            ) as {
                glyphs: Babelfont.Glyph[];
                kernGroups: Record<string, [string | null, string | null]>;
                stations: string[];
            };
            if (isSupersededSession()) return true;
            const own = stations.map((station) => station.id);
            if (loaded.stations.sort().join() !== own.sort().join())
                return false;
            const groupOf = (
                groups: Record<string, string[]> | undefined,
                name: string
            ) =>
                Object.entries(groups || {}).find(([, members]) =>
                    members.includes(name)
                )?.[0] ?? null;
            for (const glyph of loaded.glyphs) {
                const [first, second] = loaded.kernGroups[glyph.name] || [];
                if (
                    !liveGlyph(glyph.name) ||
                    groupOf(liveData.first_kern_groups, glyph.name) !== first ||
                    groupOf(liveData.second_kern_groups, glyph.name) !== second
                )
                    return false;
            }
            glyphs = loaded.glyphs;
        }
        // An edit from here on is not covered by the question below.
        const { documentState } = font;
        const { changeVersion } = documentState;
        const locallyEdited = glyphs
            .map((glyph) => glyph.name)
            .filter((name) => documentState.changes.isGlyphDirty(name));
        let kept: string[] = [];
        if (locallyEdited.length > 0) {
            const takeDisk = await showProceedDialog(
                'Glyphs changed on disk',
                `${locallyEdited.join(', ')} changed on disk, and you have unsaved changes to ${locallyEdited.length === 1 ? 'it' : 'them'}. Take the version on disk, or keep yours?`,
                {
                    proceedLabel: 'Take the disk version',
                    cancelLabel: 'Keep mine',
                    danger: true
                }
            );
            if (isSupersededSession()) return true;
            // Keeping the local glyphs: the next save writes them over their
            // files. The other glyphs still follow the disk.
            if (!takeDisk) {
                kept = locallyEdited;
                glyphs = glyphs.filter((glyph) => !kept.includes(glyph.name));
            }
        }
        await this.ensureLocalGlyphsHydrated(glyphs.map((g) => g.name));
        if (isSupersededSession()) return true;
        const isReloaded =
            glyphs.length === 0 ||
            (documentState.changeVersion === changeVersion &&
                !this.isEditInProgress() &&
                documentState.reloadGlyphs(
                    glyphs.map((glyph) => glyph.name),
                    () =>
                        bridge.applyExternalGlyphReload(
                            canonicalizeImportedGlyphs(
                                glyphs,
                                stations
                            ) as unknown as Array<Record<string, unknown>>
                        ).status !== 'stale'
                ));
        if (!isReloaded) {
            this.retryExternalSourceChanges(
                changed.map(({ path }) => joinSourcePath(sourceRoot, path)),
                isSupersededSession
            );
            return true;
        }
        if (kept.length > 0) documentState.noteChange(kept);
        for (const { path, bytes } of changed) state.record(path, bytes);
        await this.updateDirtyIndicator();
        if (isSupersededSession()) return true;
        window.saveButton?.updateButtonState();
        console.log(`Reloaded ${glyphs.length} glyph(s) from ${font.path}`);
        return true;
    }
    async reloadCurrentFontFromSource(
        options: ReloadCurrentFontOptions = {}
    ): Promise<boolean> {
        if (!this.currentFont || !this.currentFontId) return false;
        if (this.isExternalReloading) return false;
        let isSupersededSession = this.createSessionFence();
        const preserveUiState = options.preserveUiState !== false;
        const capturedUiState = preserveUiState
            ? this.captureGlyphCanvasState()
            : null;
        const previousFontId = this.currentFontId;
        const previousOpenedFont = this.currentFont;
        const previousEditingFont = this.editingFont;
        const previousGlyphOrderCache = this.glyphOrderCache;
        const bridge = window.patchSyncEngine;
        const reloadGeneration = this._externalReloadState.generation;
        const prevReloadState = this._externalReloadState;
        const { changeVersion } = previousOpenedFont.documentState;
        const enteredFromProcessing =
            prevReloadState.kind === 'processing-changes';
        this._externalReloadState = {
            kind: 'reloading-whole-source',
            generation: reloadGeneration,
            queueTail:
                prevReloadState.kind === 'idle'
                    ? Promise.resolve()
                    : prevReloadState.queueTail,
            pendingPaths:
                prevReloadState.kind === 'idle'
                    ? new Set<string>()
                    : prevReloadState.pendingPaths,
            retryTimer: prevReloadState.retryTimer
        };
        beginLoadingCursor();
        try {
            if (this.usesLocalSparseHydration()) {
                await this.hydrateAllLocalGlyphs();
                if (isSupersededSession()) return false;
            }
            const bridgeStateVector = bridge?.encodeBridgeStateVector();
            const snapshot: SourceSnapshot = {};
            const babelfontJson = await this.loadBabelfontJsonFromSource(
                previousOpenedFont,
                snapshot
            );
            if (isSupersededSession()) return false;
            // An edit made while the source was read must not be replaced.
            if (
                previousOpenedFont.documentState.changeVersion !==
                    changeVersion ||
                this.isEditInProgress()
            )
                return false;
            const canonicalImport = canonicalizeImportedFontJson(babelfontJson);
            this.recordFullFontCrossing();
            let reloadedFont = previousOpenedFont;
            // The font holds what the source holds; later edits are unsaved.
            const sourceMatched = () => {
                applySourceSnapshot(reloadedFont, snapshot);
                if (reloadedFont.folderSource)
                    reloadedFont.folderSource.isChangedElsewhere = true;
                reloadedFont.documentState.matchSource();
            };
            if (bridge && bridgeStateVector) {
                const reloadResult = bridge.applyExternalSourceReload(
                    canonicalImport.fontData,
                    bridgeStateVector
                );
                if (reloadResult.status === 'stale') return false;
                sourceMatched();
                if (reloadResult.status === 'committed') {
                    await this.awaitWorkerCacheUpdate();
                    if (isSupersededSession()) return false;
                }
            } else {
                const storeResult = await fontCompilation.sendMessage({
                    type: 'storeFontJson',
                    babelfontJson: rustBabelfontInput(
                        canonicalImport.fontModel.toJSONParts({
                            compileFacing: false
                        })
                    )
                });
                if (isSupersededSession()) return false;
                if (storeResult?.error) {
                    throw new Error(
                        `Failed to cache externally reloaded font: ${storeResult.error}`
                    );
                }
                reloadedFont = new OpenedFont(
                    babelfontJson,
                    previousOpenedFont.path,
                    previousOpenedFont.sourcePlugin,
                    previousOpenedFont.fileHandle,
                    previousOpenedFont.directoryHandle
                );
                this.openedFonts.set(previousFontId, reloadedFont);
                this.currentFontId = previousFontId;
                isSupersededSession = this.createSessionFence();
                sourceMatched();
            }
            this.editingFont = null;
            this.glyphOrderCache = null;
            this.editingSubsetSnapshotGlyphs = [];
            this.editingSubsetSnapshotKey = '';
            this.resetSparseHydrationState();
            this.localSparseHydrator?.dispose();
            this.localSparseHydrator = null;
            this.setEditingCompileContext('external-reload', null);
            const subsetGlyphs =
                window.glyphCanvas?.textRunEditor?.glyphNameBuffer;
            const textBuffer =
                window.glyphCanvas?.textRunEditor?.textBuffer ||
                this.currentText ||
                '';
            await this.compileEditingFont(
                textBuffer,
                this.selectedFeatures,
                subsetGlyphs && subsetGlyphs.length > 0
                    ? subsetGlyphs
                    : undefined
            );
            if (isSupersededSession()) return false;
            if (capturedUiState) {
                await this.restoreGlyphCanvasState(capturedUiState);
                if (isSupersededSession()) return false;
            }
            await this.updateFontDisplay();
            if (isSupersededSession()) return false;
            await this.updateDirtyIndicator();
            if (isSupersededSession()) return false;
            if (window.saveButton) window.saveButton.updateButtonState();
            window.dispatchEvent(
                new CustomEvent('fontReady', {
                    detail: { path: reloadedFont.path, reloaded: true }
                })
            );
            return true;
        } catch (error) {
            if (!isSupersededSession()) {
                this.openedFonts.set(previousFontId, previousOpenedFont);
                this.currentFontId = previousFontId;
                this.editingFont = previousEditingFont;
                this.glyphOrderCache = previousGlyphOrderCache;
            }
            throw error;
        } finally {
            if (
                this._externalReloadState.kind === 'reloading-whole-source' &&
                this._externalReloadState.generation === reloadGeneration
            ) {
                const currentReload = this._externalReloadState;
                this._externalReloadState =
                    enteredFromProcessing || currentReload.pendingPaths.size > 0
                        ? {
                              kind: 'processing-changes',
                              generation: reloadGeneration,
                              queueTail: currentReload.queueTail,
                              pendingPaths: currentReload.pendingPaths,
                              retryTimer: currentReload.retryTimer
                          }
                        : {
                              kind: 'idle',
                              generation: reloadGeneration,
                              retryTimer: currentReload.retryTimer
                          };
            }
            endLoadingCursor();
        }
    }
    private installOpenedFont(
        newFont: OpenedFont,
        path: string,
        extraReadyDetail?: Record<string, unknown>,
        beforeTitleUpdate?: () => void
    ): void {
        const newid = `font-${Date.now()}`;
        this.openedFonts.set(newid, newFont);
        this.currentFontId = newid;
        window.currentFontModel = newFont.fontModel;
        beforeTitleUpdate?.();
        // Reset initialFontLoaded flag in glyphCanvas when new font is loaded
        if (window.glyphCanvas) window.glyphCanvas.initialFontLoaded = false;
        this.updateWindowTitle();
        // Notify the patch sync engine bootstrap pipeline that the font model is ready
        const readyDetail: FontModelReadyDetail = {
            path,
            babelfontData: newFont.babelfontData,
            ...extraReadyDetail
        };
        window.dispatchEvent(
            new CustomEvent('fontModelReady', { detail: readyDetail })
        );
        // The bridge could not load the font: the open stops here.
        this.abandonOpenWithoutBridge(readyDetail);
    }
    /**
     * Initialize the font manager when a font is loaded.
     *
     * @param {string} babelfontJson - The .babelfont JSON string
     * @param {string} path - File path
     * @param {FilesystemPlugin} sourcePlugin - The filesystem plugin used to load this font
     * @param {FileSystemFileHandle} fileHandle - Optional file handle (for disk plugin)
     * @param {FileSystemDirectoryHandle} directoryHandle - Optional directory handle (for disk plugin)
     */
    async loadFont(
        babelfontJson: string,
        path: string,
        sourcePlugin: FilesystemPlugin,
        fileHandle?: FileSystemFileHandle,
        directoryHandle?: FileSystemDirectoryHandle
    ) {
        this.resetStateForNewFont();
        const canonicalizeSpanId = timelineSpanStart(
            'font.loadFont.canonicalize'
        );
        const newFont = new OpenedFont(
            babelfontJson,
            path,
            sourcePlugin,
            fileHandle,
            directoryHandle
        );
        timelineSpanEnd(canonicalizeSpanId);
        this.installOpenedFont(newFont, path);
    }
    /**
     * Install a resident snapshot without parsing source JSON again.
     * babelfontJson stays empty until a later compile or save rebuilds it.
     */
    adoptResidentFont(
        fontData: Record<string, unknown>,
        path: string,
        sourcePlugin: FilesystemPlugin,
        fileHandle?: FileSystemFileHandle,
        directoryHandle?: FileSystemDirectoryHandle
    ) {
        this.resetStateForNewFont();
        assertBabelfontDrawingWidths(fontData, 'adoptResidentFont');
        const fontModel = Font.fromData(fontData as never);
        const newFont = OpenedFont.fromResidentData(
            fontData,
            fontModel,
            path,
            sourcePlugin,
            fileHandle,
            directoryHandle
        );
        this.installOpenedFont(newFont, path, { linkedSnapshot: true }, () => {
            this.pendingBabelfontJsonSyncAfterDrag = true;
        });
    }
    /**
     * Install a locally opened font from `openFontSparse`'s compact core +
     * catalog + initial working-set glyphs without serializing or parsing a
     * monolithic full-font JSON string.
     */
    async loadFontSparse(
        bootstrap: LocalSparseBootstrapPayload,
        initialGlyphs: Array<Record<string, unknown>>,
        path: string,
        sourcePlugin: FilesystemPlugin,
        fileHandle?: FileSystemFileHandle,
        directoryHandle?: FileSystemDirectoryHandle
    ): Promise<void> {
        this.resetStateForNewFont();
        const canonicalizeSpanId = timelineSpanStart(
            'font.loadFont.canonicalize'
        );
        const coreData = bootstrap.coreData;
        const preparedGlyphs: Array<Record<string, unknown>> = [];
        for (const glyph of initialGlyphs) {
            const name = typeof glyph.name === 'string' ? glyph.name : '';
            const glyphId = bootstrap.glyphIdByName.get(name);
            if (!name || !glyphId) continue;
            sanitizeGlyphEmptyReferenceComponents(glyph);
            glyph.id = glyphId;
            preparedGlyphs.push(glyph);
        }
        coreData.glyphs = preparedGlyphs;
        const fontModel = new Font(coreData as unknown as Babelfont.Font);
        const newFont = OpenedFont.fromResidentData(
            fontModel.getRustDocView() as unknown as Record<string, unknown>,
            fontModel,
            path,
            sourcePlugin,
            fileHandle,
            directoryHandle
        );
        timelineSpanEnd(canonicalizeSpanId);
        const workingGlyphIds = preparedGlyphs
            .map((g) => (typeof g.id === 'string' ? g.id : ''))
            .filter(Boolean);
        this.installOpenedFont(
            newFont,
            path,
            bootstrap.isSparse
                ? {
                      localSparseBootstrap: {
                          workingGlyphIds,
                          fontDeps: bootstrap.fontDeps
                      }
                  }
                : undefined,
            () => {
                this.localSparseHydrator?.dispose();
                this.localSparseHydrator = bootstrap.isSparse
                    ? new LocalSparseHydrator(bootstrap)
                    : null;
            }
        );
    }
    /**
     * A font whose bridge could not be built is not left open: nothing
     * would record or compile its edits. The previous font's bridge is
     * already gone, so the editor holds no font, and the open fails with
     * why.
     */
    private abandonOpenWithoutBridge(readyDetail: FontModelReadyDetail): void {
        if (!readyDetail.bridgeError) return;
        this.resetStateForNewFont();
        this.updateWindowTitle();
        throw readyDetail.bridgeError;
    }
    /**
     * Generate a minimal empty babelfont JSON string.
     * One station with design/export vertical metrics, hollow rectangular
     * .notdef, space glyph, Regular style name, no axes or instances.
     */
    private generateEmptyFontJson(): string {
        // Build a minimal font from scratch.
        // Rust babelfont::Font requires: upm, version, date, names, features, glyphs.
        // Station requires: name, id, location, metrics, kerning.
        // All other fields have #[serde(default)] so they are optional.
        const stationId = crypto.randomUUID();
        const notdefDrawingId = crypto.randomUUID();
        const spaceDrawingId = crypto.randomUUID();
        // Standard UPM-1000 vertical metrics so guides, overview framing,
        // and binary export have usable values from the first open.
        const metrics = {
            Ascender: 800,
            Descender: -200,
            CapHeight: 700,
            XHeight: 500,
            TypoAscender: 800,
            TypoDescender: -200,
            TypoLineGap: 0,
            HheaAscender: 800,
            HheaDescender: -200,
            HheaLineGap: 0,
            WinAscent: 800,
            WinDescent: 200
        };
        // Classic hollow .notdef: outer rectangle + counter, width 600.
        const notdefWidth = 600;
        const notdefShapes = [
            {
                closed: true,
                nodes: [
                    { x: 80, y: 0, nodetype: 'Line' },
                    { x: 520, y: 0, nodetype: 'Line' },
                    { x: 520, y: 700, nodetype: 'Line' },
                    { x: 80, y: 700, nodetype: 'Line' }
                ]
            },
            {
                closed: true,
                nodes: [
                    { x: 140, y: 60, nodetype: 'Line' },
                    { x: 140, y: 640, nodetype: 'Line' },
                    { x: 460, y: 640, nodetype: 'Line' },
                    { x: 460, y: 60, nodetype: 'Line' }
                ]
            }
        ];
        const fontData: any = {
            upm: 1000,
            version: [1, 0],
            date: new Date().toISOString(),
            names: {
                family_name: { dflt: 'Untitled' },
                preferred_subfamily_name: { dflt: 'Regular' },
                full_name: { dflt: 'Untitled Regular' }
            },
            features: {
                classes: {},
                prefixes: {},
                features: []
            },
            format_specific: {
                'com.counterpunch.automatic-kerning-groups': true
            },
            // No axes — a static font with no axes and one station means the
            // glyph rendering path uses the single station directly instead
            // of trying to interpolate between nonexistent stations.
            masters: [
                {
                    id: stationId,
                    name: { dflt: 'Regular' },
                    location: {},
                    metrics,
                    kerning: {}
                }
            ],
            glyphs: [
                {
                    name: '.notdef',
                    category: 'Unknown',
                    exported: true,
                    layers: [
                        {
                            id: notdefDrawingId,
                            width: notdefWidth,
                            master: {
                                type: 'DefaultForMaster',
                                master: stationId
                            },
                            shapes: notdefShapes
                        }
                    ]
                },
                {
                    name: 'space',
                    category: 'Base',
                    codepoints: [32],
                    exported: true,
                    layers: [
                        {
                            id: spaceDrawingId,
                            width: 250,
                            master: {
                                type: 'DefaultForMaster',
                                master: stationId
                            },
                            shapes: []
                        }
                    ]
                }
            ]
        };
        return JSON.stringify(fontData);
    }
    private _newFontInProgress = false;
    /**
     * Handle the "New" file action.
     *
     * 1. Prompts to save/discard/cancel if the current font has unsynced changes.
     * 2. Generates a minimal empty font and dispatches `fontLoaded`.
     *
     * Uses the same `fontLoaded` event the file browser dispatches when a user
     * opens a font file, so the existing open-font pipeline handles all state
     * reset, worker caching, compilation, canvas setup, and event dispatch.
     *
     * Uses a concurrency guard to prevent stacked invocations (e.g. rapid
     * clicks on the menu item while a dialog is still open).
     */
    async handleNewFont(): Promise<void> {
        console.log('[FontManager] handleNewFont ENTER', {
            newFontInProgress: this._newFontInProgress
        });
        if (this._newFontInProgress) return;
        this._newFontInProgress = true;
        try {
            if (!(await mayReplaceCurrentFont())) return;
            console.log('[FontManager] handleNewFont: clearing caches');
            fontCompilation.setCompileFeatureOverlay('');
            fullFontCompilation.setCompileFeatureOverlay('');
            // A compile worker that has not finished initializing holds no cache.
            if (fontCompilation.worker && fontCompilation.isInitialized) {
                try {
                    await fontCompilation.sendMessage({ type: 'clearCache' });
                    console.log('[FontManager] handleNewFont: clearCache done');
                } catch (e) {
                    console.warn(
                        '[FontManager] handleNewFont: clearCache failed',
                        e
                    );
                }
            }
            // Reset all JS-side caches. Linked windows show this document
            // and the new font has none, so they close.
            if (window.windowSync) {
                if (window.windowRole?.isMainWindow())
                    window.windowSync.announceMainWindowClosing();
                window.windowSync.destroy();
                window.windowSync = undefined;
            }
            if (window.patchSyncEngine) {
                window.patchSyncEngine.destroy();
                window.patchSyncEngine = undefined;
                window.changeBridge = undefined;
            }
            this.currentText = '';
            try {
                localStorage.removeItem('glyphCanvasTextBuffer');
            } catch {
                // localStorage may not be available
            }
            // Clear stale URL params
            if (window.history?.replaceState) {
                const url = new URL(window.location.href);
                url.searchParams.delete('text');
                url.searchParams.delete('cursor');
                url.searchParams.delete('mode');
                url.searchParams.delete('location');
                url.searchParams.delete('features');
                url.searchParams.delete('glyph_stack');
                url.searchParams.delete('isInterpolating');
                url.searchParams.delete('isAnimating');
                url.searchParams.delete(HANDOVER_QUERY_PARAM);
                window.history.replaceState(null, '', formatUrl(url));
            }
            // Reset the state manager's cached location so the startup
            // state restore doesn't re-apply the previous font's axis
            // values to the new empty font (which has no axes).
            if (window.stateManager)
                window.stateManager.editor_variation_location = {};
            // Use disk plugin (no file handle → Save redirects to Save As)
            const plugin =
                window.pluginRegistry?.get('disk') ??
                window.pluginRegistry?.get('memory');
            // Dispatch fontLoaded — the existing open-font pipeline handles
            // compilation singletons, loadFont, fontModelReady, bridge init,
            // worker Yjs seed, compile editing font, etc.
            const emptyFontJson = this.generateEmptyFontJson();
            window.dispatchEvent(
                new CustomEvent('fontLoaded', {
                    detail: {
                        path: 'untitled.babelfont',
                        babelfontJson: emptyFontJson,
                        sourcePlugin: plugin
                    }
                })
            );
        } finally {
            this._newFontInProgress = false;
        }
    }
    /**
     * Get glyph names for the given text using the editing font
     *
     * @param {string} text - Text to get glyph names for
     * @returns {Promise<Array<string>>} - Array of glyph names
     */
    async getGlyphNamesForText(text: string): Promise<string[]> {
        if (!this.editingFont) throw new Error('Editing font not compiled yet');
        return await window.shapeTextWithFont(this.editingFont, text);
    }
    private createSubsetKey(glyphNames: string[]): string {
        return [...new Set(glyphNames)].sort().join('\u0000');
    }
    private normalizeSubsetGlyphs(glyphNames: string[]): string[] {
        const normalized: string[] = [];
        const seen = new Set<string>();
        for (const glyphName of glyphNames) {
            if (
                typeof glyphName !== 'string' ||
                !glyphName.length ||
                seen.has(glyphName)
            )
                continue;
            normalized.push(glyphName);
            seen.add(glyphName);
        }
        return normalized;
    }
    updateEditingSubsetSnapshot(subsetGlyphs: string[]): boolean {
        const normalized = this.normalizeSubsetGlyphs(subsetGlyphs || []);
        const subsetKey = this.createSubsetKey(normalized);
        if (subsetKey === this.editingSubsetSnapshotKey) return false;
        this.editingSubsetSnapshotGlyphs = normalized;
        this.editingSubsetSnapshotKey = subsetKey;
        if (typeof window !== 'undefined' && window.dispatchEvent) {
            window.dispatchEvent(
                new CustomEvent('editingSubsetChanged', {
                    detail: { glyphs: normalized }
                })
            );
        }
        return true;
    }
    getEditingSubsetSnapshot(): string[] {
        return [...this.editingSubsetSnapshotGlyphs];
    }
    resolveEditingTextForCompile(explicitText: string = ''): string {
        if (explicitText) return explicitText;
        // The one-shot startup compile runs before URL/state restore applies
        // `?text=` to the live buffer. Prefer that URL/state text over the
        // constructor default ("Hamburgevons") so glyphs like adieresis are
        // in the first editing subset.
        if (!isStartupStateReady()) {
            const urlText = readUrlState().text;
            if (urlText) return urlText;
            if (readUrlState().sparse === true) return '';
            const loadedTabs = readTabsFromFontFormatSpecific(
                this.currentFont?.babelfontData?.format_specific as
                    Record<string, unknown> | undefined,
                ''
            );
            if (loadedTabs.source !== 'default') {
                const activeTab =
                    loadedTabs.doc.tabs.find(
                        (t) => t.id === loadedTabs.doc.activeTabId
                    ) ?? loadedTabs.doc.tabs[0];
                if (activeTab?.text) return activeTab.text;
            }
            const stateText = window.stateManager?.editor_text_buffer;
            if (stateText) return stateText;
        }
        return (
            window.glyphCanvas?.textRunEditor?.textBuffer ||
            this.currentText ||
            localStorage.getItem('glyphCanvasTextBuffer') ||
            'Hamburgevons'
        );
    }
    resolveEditingFeaturesForCompile(
        explicitFeatures: string[] = []
    ): string[] {
        if (explicitFeatures.length > 0) return explicitFeatures;
        // Startup compile runs before URL restore applies `?features=` to
        // FeaturesManager. Use the URL/state tags so layout closure and the
        // first shaping pass include those discretionary features.
        if (!isStartupStateReady()) {
            const urlFeatures = readUrlState().features;
            if (urlFeatures) {
                const decoded = decodeFeatureOverrides(urlFeatures);
                if (decoded) {
                    const enabled = Object.entries(decoded)
                        .filter(([, on]) => on)
                        .map(([tag]) => tag);
                    if (enabled.length > 0) return enabled;
                }
            }
            const stateFeatures = Object.entries(
                window.stateManager?.editor_opentype_feature_overrides || {}
            )
                .filter(([, enabled]) => enabled)
                .map(([tag]) => tag);
            if (stateFeatures.length > 0) return stateFeatures;
        }
        return explicitFeatures;
    }
    getLiveVisibleGlyphNames(options?: {
        includeSnapshot?: boolean;
    }): string[] {
        const glyphNameBuffer =
            window.glyphCanvas?.textRunEditor?.glyphNameBuffer || [];
        const activeGlyphName = this.getActiveEditorGlyphName();
        const snapshot =
            options?.includeSnapshot === false
                ? []
                : this.getEditingSubsetSnapshot();
        return this.normalizeSubsetGlyphs([
            ...snapshot,
            ...glyphNameBuffer,
            ...(activeGlyphName ? [activeGlyphName] : [])
        ]);
    }
    private unwrapAuthoringGlyphName(
        name: string | null | undefined
    ): string | null {
        if (!name || name === 'undefined') return null;
        return parseFeatureVariationGlyphName(name)?.baseName ?? name;
    }
    getActiveEditorGlyphName(): string | null {
        const outlineEditor = window.glyphCanvas?.outlineEditor;
        if (!outlineEditor?.active) return null;
        return this.unwrapAuthoringGlyphName(
            outlineEditor.currentGlyphName ||
                window.glyphCanvas?.getCurrentGlyphName?.() ||
                null
        );
    }
    notifyActiveEditorGlyphRoom(): void {
        if (typeof window === 'undefined' || !window.dispatchEvent) return;
        window.dispatchEvent(
            new CustomEvent('activeEditorGlyphChanged', {
                detail: { glyphName: this.getActiveEditorGlyphName() }
            })
        );
    }
    private _hydratedGlyphNamesCache: {
        fontRef: WeakRef<object>;
        docHandle: number;
        topologyVersion: number;
        rustTopologyRevision: number;
        sparseHydrationSetVersion: number;
        names: string[];
    } | null = null;
    private _catalogCountCache: {
        docHandle: number;
        metaRevision: number;
        hydratedCount: number;
        count: number;
    } | null = null;
    getHydratedGlyphNames(): string[] {
        const fontModel = this.currentFont?.fontModel;
        if (!fontModel) return [];
        const docHandle = getRustDocHandle(this.currentFont?.babelfontData);
        const tv = (fontModel as { topologyVersion?: unknown })
            ?.topologyVersion;
        if (
            docHandle !== null &&
            docHandle > 0 &&
            typeof tv === 'number' &&
            tv >= 0
        ) {
            const rustTopologyRevision = getRustDocTopologyRevision(docHandle);
            const cached = this._hydratedGlyphNamesCache;
            if (
                cached &&
                cached.fontRef.deref() === fontModel &&
                cached.docHandle === docHandle &&
                cached.topologyVersion === tv &&
                cached.rustTopologyRevision === rustTopologyRevision &&
                cached.sparseHydrationSetVersion ===
                    this._sparseHydrationSetVersion
            ) {
                return [...cached.names];
            }
            const glyphs = fontModel.glyphs;
            if (!Array.isArray(glyphs)) return [];
            const names = this.normalizeSubsetGlyphs(
                glyphs
                    .map((glyph) => glyph?.name)
                    .filter((name): name is string => !!name)
            );
            this._hydratedGlyphNamesCache = {
                fontRef: new WeakRef(fontModel),
                docHandle,
                topologyVersion: tv,
                rustTopologyRevision,
                sparseHydrationSetVersion: this._sparseHydrationSetVersion,
                names
            };
            return [...names];
        }
        const glyphs = fontModel.glyphs;
        if (!Array.isArray(glyphs)) return [];
        return this.normalizeSubsetGlyphs(
            glyphs
                .map((glyph) => glyph?.name)
                .filter((name): name is string => !!name)
        );
    }
    isHydrationSparse(): boolean {
        const { resident, total } = this.getGlyphResidency();
        return total > resident;
    }
    /**
     * Glyphs whose bodies are loaded versus every glyph the font defines.
     * Locally opened fonts load every glyph; sparse cloud sessions only hold
     * the working set, and the catalog, revision tokens and core glyph order
     * name the rest.
     */
    getGlyphResidency(): { resident: number; total: number } {
        const fontModel = this.currentFont?.fontModel;
        const tv = (fontModel as { topologyVersion?: unknown })
            ?.topologyVersion;
        const glyphCount = Array.isArray(fontModel?.glyphs)
            ? fontModel.glyphs.length
            : 0;
        const cached = this._glyphResidencyCache;
        if (
            fontModel &&
            typeof tv === 'number' &&
            tv >= 0 &&
            cached &&
            cached.fontRef.deref() === fontModel &&
            cached.topologyVersion === tv &&
            cached.sparseTopologyVersion === this._sparseTopologyVersion &&
            cached.sparseHydrationSetVersion ===
                this._sparseHydrationSetVersion &&
            cached.glyphCount === glyphCount
        ) {
            return { resident: cached.resident, total: cached.total };
        }
        const hydratedCount = this.getHydratedGlyphNames().length;
        const fontJson = this.currentFont?.babelfontData as
            Record<string, unknown> | undefined;
        const docHandle = getRustDocHandle(fontJson);
        const bridge = window.patchSyncEngine;
        const catalogObject =
            fontJson?.glyphCatalog &&
            typeof fontJson.glyphCatalog === 'object' &&
            !Array.isArray(fontJson.glyphCatalog)
                ? (fontJson.glyphCatalog as Record<string, unknown>)
                : null;
        // PM-353: Skip tombstoned or locally emptied glyph shards so a local
        // glyph-delete does not briefly make total > resident and trigger a
        // phantom sparse-hydration storm before catalog projection finishes.
        // Unloaded glyphs in genuine sparse rooms have _hasHeldGlyphDoc === false
        // (so both checks return false) and remain counted in total.
        const isGlyphIdDeletedOrEmptied = (glyphId: string): boolean => {
            if (!glyphId) return false;
            const docId = `glyph:${glyphId}`;
            if (bridge?.isDeletedGlyphDocument?.(docId) === true) return true;
            if (bridge?.isEmptyGlyphDocument?.(docId) === true) return true;
            const catEntry = catalogObject?.[glyphId];
            return (
                !!catEntry &&
                typeof catEntry === 'object' &&
                (catEntry as { deleted?: unknown }).deleted === true
            );
        };
        let catalogCount = 0;
        const countActiveCatalogGlyphs = (): number => {
            if (!catalogObject) return 0;
            let count = 0;
            for (const [glyphId, entry] of Object.entries(catalogObject)) {
                if (
                    entry &&
                    typeof entry === 'object' &&
                    (entry as { deleted?: unknown }).deleted !== true &&
                    !isGlyphIdDeletedOrEmptied(glyphId)
                ) {
                    count += 1;
                }
            }
            return count;
        };
        if (docHandle !== null && docHandle > 0) {
            const metaRevision = getRustDocMetaRevision(docHandle);
            if (
                this._catalogCountCache &&
                this._catalogCountCache.docHandle === docHandle &&
                this._catalogCountCache.metaRevision === metaRevision &&
                this._catalogCountCache.hydratedCount === hydratedCount
            ) {
                catalogCount = this._catalogCountCache.count;
            } else {
                catalogCount = countActiveCatalogGlyphs();
                this._catalogCountCache = {
                    docHandle,
                    metaRevision,
                    hydratedCount,
                    count: catalogCount
                };
            }
        } else {
            catalogCount = countActiveCatalogGlyphs();
        }
        const rawTokens = bridge?.listGlyphRevisionTokens?.();
        let tokenCount = 0;
        if (Array.isArray(rawTokens)) {
            for (const token of rawTokens) {
                if (
                    token &&
                    typeof token.glyphId === 'string' &&
                    !isGlyphIdDeletedOrEmptied(token.glyphId)
                ) {
                    tokenCount += 1;
                }
            }
        }
        const yGlyphOrder =
            window.patchSyncEngine?.fontMap?.get?.('glyphOrder');
        const coreOrderCount = Array.isArray(yGlyphOrder)
            ? yGlyphOrder.length
            : yGlyphOrder &&
                typeof (yGlyphOrder as { length?: unknown }).length === 'number'
              ? (yGlyphOrder as { length: number }).length
              : yGlyphOrder &&
                  typeof (yGlyphOrder as { toArray?: () => unknown[] })
                      .toArray === 'function'
                ? (yGlyphOrder as { toArray: () => unknown[] }).toArray().length
                : 0;
        const universe = Math.max(catalogCount, tokenCount, coreOrderCount);
        const result = {
            resident: hydratedCount,
            total: Math.max(universe, hydratedCount)
        };
        if (fontModel && typeof tv === 'number' && tv >= 0) {
            this._glyphResidencyCache = {
                fontRef: new WeakRef(fontModel),
                topologyVersion: tv,
                sparseTopologyVersion: this._sparseTopologyVersion,
                sparseHydrationSetVersion: this._sparseHydrationSetVersion,
                glyphCount,
                resident: result.resident,
                total: result.total
            };
        }
        return result;
    }
    private _sparseHydrationSetVersion = 0;
    private _glyphResidencyCache: GlyphResidencyCacheEntry | null = null;
    private _derivedSubsetCache: SubsetCacheEntry | null = null;
    private _constrainedSubsetCache: SubsetCacheEntry | null = null;
    private readSubsetCache(
        cache: SubsetCacheEntry | null,
        fontModel: object | undefined,
        isSparse: boolean,
        hydratedCount: number,
        key: string
    ): string[] | null {
        const tv = (fontModel as { topologyVersion?: unknown })
            ?.topologyVersion;
        if (
            !fontModel ||
            typeof tv !== 'number' ||
            tv < 0 ||
            !cache ||
            cache.fontRef.deref() !== fontModel ||
            cache.topologyVersion !== tv ||
            cache.sparseTopologyVersion !== this._sparseTopologyVersion ||
            cache.sparseHydrationSetVersion !==
                this._sparseHydrationSetVersion ||
            cache.isHydrationSparse !== isSparse ||
            cache.hydratedCount !== hydratedCount ||
            cache.key !== key
        )
            return null;
        return [...cache.result];
    }
    private buildSubsetCacheEntry(
        fontModel: object | undefined,
        isSparse: boolean,
        hydratedCount: number,
        key: string,
        result: string[]
    ): SubsetCacheEntry | null {
        const tv = (fontModel as { topologyVersion?: unknown })
            ?.topologyVersion;
        if (!fontModel || typeof tv !== 'number' || tv < 0) return null;
        return {
            fontRef: new WeakRef(fontModel),
            topologyVersion: tv,
            changeVersion: this.currentFont?.documentState.changeVersion ?? 0,
            sparseTopologyVersion: this._sparseTopologyVersion,
            sparseHydrationSetVersion: this._sparseHydrationSetVersion,
            isHydrationSparse: isSparse,
            hydratedCount,
            key,
            result
        };
    }
    constrainSubsetToHydratedGlyphs(glyphNames: string[]): string[] {
        const fontModel = this.currentFont?.fontModel;
        const isSparse = this.isHydrationSparse?.() ?? false;
        const inputKey = glyphNames.join('\0');
        const glyphCount = Array.isArray(fontModel?.glyphs)
            ? fontModel.glyphs.length
            : 0;
        const cached = this.readSubsetCache(
            this._constrainedSubsetCache,
            fontModel,
            isSparse,
            glyphCount,
            inputKey
        );
        if (cached) return cached;
        const hydratedList = this.getHydratedGlyphNames();
        const hydrated = new Set(hydratedList);
        if (!hydrated.size) return this.normalizeSubsetGlyphs(glyphNames);
        const included = new Set(
            this.normalizeSubsetGlyphs(glyphNames).filter((name) =>
                hydrated.has(name)
            )
        );
        expandComponentReferences(fontModel, included, (reference) =>
            hydrated.has(reference)
        );
        let result: string[];
        if (included.size > 0) result = [...included];
        else if (hydrated.has('.notdef')) result = ['.notdef'];
        else {
            const firstHydrated = [...hydrated][0];
            result = firstHydrated ? [firstHydrated] : [];
        }
        const entry = this.buildSubsetCacheEntry?.(
            fontModel,
            isSparse,
            glyphCount,
            inputKey,
            result
        );
        if (entry) this._constrainedSubsetCache = entry;
        return [...result];
    }
    /**
     * True when the live text maps to hydrated glyphs that are not in the
     * last compiled editing subset, or to catalog glyphs still waiting to
     * land in the model. Used to avoid a skip loop where unconstrained
     * subset names match a previous attempt that compiled without those
     * glyphs (cmap missing → .notdef).
     */
    needsEditingCompileForText(text: string): boolean {
        if (!text) return false;
        const derived = this.deriveSubsetGlyphsFromText(text);
        const constrained = this.constrainSubsetToHydratedGlyphs(derived);
        const compiled = new Set(this.getEditingSubsetSnapshot());
        const constrainedSet = new Set(constrained);
        if (!compiled.size && constrained.length > 0) return true;
        for (const name of constrained) {
            if (!compiled.has(name)) return true;
        }
        for (const name of derived) {
            if (!name || name === '.notdef') continue;
            if (!constrainedSet.has(name)) return true;
        }
        const compiledNameMap =
            window.glyphCanvas?.textRunEditor?.editingFontNameToGid;
        if (compiledNameMap instanceof Map && compiledNameMap.size > 0) {
            const fontModel = this.currentFont?.fontModel;
            for (const name of constrained) {
                if (name && name !== '.notdef' && !compiledNameMap.has(name)) {
                    // Editing compiles drop unexported glyphs (RetainGlyphs),
                    // so they never appear in `editingFontNameToGid`; treating
                    // them as missing triggers an infinite sparse-compile loop.
                    const glyph = fontModel?.findGlyph?.(name) as
                        | {
                              exported?: boolean;
                              production_name?: string | null;
                          }
                        | null
                        | undefined;
                    if (glyph?.exported === false) continue;
                    if (
                        typeof glyph?.production_name === 'string' &&
                        compiledNameMap.has(glyph.production_name)
                    )
                        continue;
                    return true;
                }
            }
        }
        return false;
    }
    /**
     * Authoritative sparse residency mode for the open font.
     * - `'full'`: every glyph is resident (or no sparse session is active).
     * - `'local-owner'`: main window of a local/memory/disk/GitHub font whose
     *   full source lives in `fontc-worker` (`LocalSparseHydrator`).
     * - `'local-linked'`: linked window of a local sparse font whose full
     *   source lives on the main window.
     * - `'cloud'`: cloud font opened with “Load outlines later” (unloaded
     *   glyphs exist only on the server).
     */
    private _peekActiveFont(): OpenedFont | null {
        if (this.currentFontId && this.openedFonts?.get) {
            return this.openedFonts.get(this.currentFontId) ?? null;
        }
        if (Object.prototype.hasOwnProperty.call(this, 'currentFont')) {
            return (
                (this as unknown as { currentFont?: OpenedFont | null })
                    .currentFont ?? null
            );
        }
        return null;
    }
    getSparseResidencyMode(): SparseResidencyMode {
        const activeFont = this._peekActiveFont();
        if (activeFont?.isCloudBacked?.() === true) {
            return window.patchSyncEngine?.hasSparseWorkingSet?.() === true
                ? 'cloud'
                : 'full';
        }
        if (this.localSparseHydrator?.isActive()) {
            return 'local-owner';
        }
        if (
            window.windowRole?.isLinkedWindow?.() === true &&
            window.patchSyncEngine?.hasSparseWorkingSet?.() === true &&
            this.isHydrationSparse()
        ) {
            return 'local-linked';
        }
        return 'full';
    }
    isCloudSparseFont(): boolean {
        return this.getSparseResidencyMode() === 'cloud';
    }
    isLocalSparseFont(): boolean {
        return this.getSparseResidencyMode() === 'local-owner';
    }
    /**
     * True on a linked window viewing a local sparse font whose full glyph
     * source lives in the main window's `LocalSparseHydrator`.
     */
    isLinkedLocalSparseFont(): boolean {
        return this.getSparseResidencyMode() === 'local-linked';
    }
    /**
     * True whenever local sparse hydration applies — either on the main window
     * (`localSparseHydrator`) or on a linked window (relayed via `windowSync`).
     */
    usesLocalSparseHydration(): boolean {
        const mode = this.getSparseResidencyMode();
        return mode === 'local-owner' || mode === 'local-linked';
    }
    /**
     * During interactive keystroke typing, keep the typing subset sticky across
     * consecutive keystrokes (capped at MAX_STICKY_TYPING_GLYPHS) and pre-warm
     * core Arabic joining letters + harakat on the first Arabic keystroke so
     * typing a sentence triggers 1–2 WASM compiles instead of one per character.
     * Programmatic `setTextBuffer` calls clear the sticky set so snapshots and
     * explicit subset compiles remain deterministic.
     */
    private expandStickyTypingSubset(
        resolvedText: string,
        baseGlyphs: string[]
    ): string[] {
        const isInteractiveKeystroke =
            window.glyphCanvas?.textRunEditor?.lastTextChangeWasKeystroke ===
            true;
        if (!isInteractiveKeystroke) {
            this.stickyTypingSubsetGlyphs.clear();
            return baseGlyphs;
        }
        const addSticky = (name?: string | null) => {
            if (!name || this.stickyTypingSubsetGlyphs.has(name)) return;
            this.stickyTypingSubsetGlyphs.add(name);
            if (this.stickyTypingSubsetGlyphs.size > MAX_STICKY_TYPING_GLYPHS) {
                const oldest = this.stickyTypingSubsetGlyphs
                    .values()
                    .next().value;
                if (oldest) this.stickyTypingSubsetGlyphs.delete(oldest);
            }
        };
        if (/[\u0600-\u06FF]/.test(resolvedText)) {
            const fontModel = this.currentFont?.fontModel;
            for (const cp of ARABIC_CORE_TYPING_CODEPOINTS) {
                const glyph =
                    fontModel?.findGlyphByCodepoint?.(cp) ??
                    (typeof this.findCatalogGlyphByCodepoint === 'function'
                        ? this.findCatalogGlyphByCodepoint(cp)
                        : null);
                if (glyph?.name) addSticky(glyph.name);
            }
        }
        for (const name of baseGlyphs) addSticky(name);
        return this.normalizeSubsetGlyphs([
            ...baseGlyphs,
            ...this.stickyTypingSubsetGlyphs
        ]);
    }
    /**
     * Look up a glyph by Unicode codepoint across both resident glyphs and
     * the sparse glyph catalog (local or cloud), so typing an unhydrated
     * character waits for hydration + compile rather than flashing `.notdef`.
     */
    findCatalogGlyphByCodepoint(
        codepoint: number
    ): { name: string; exported: boolean } | null {
        const resident =
            this.currentFont?.fontModel?.findGlyphByCodepoint?.(codepoint);
        if (resident) {
            return {
                name: resident.name,
                exported: resident.exported !== false
            };
        }
        const bridge = window.patchSyncEngine;
        // `findGlyphByCodepoint` above already checked every resident glyph's
        // live codepoints, so any catalog entry whose shard is tombstoned or
        // already resident is stale (deleted or re-encoded).
        const isStaleCatalogGlyphId = (glyphId: string): boolean => {
            const docId = glyphDocumentId(glyphId);
            return Boolean(
                bridge?.isTombstonedGlyphDocument?.(docId) ||
                bridge?.hasResidentGlyphDocument?.(docId)
            );
        };
        if (this.localSparseHydrator?.isActive()) {
            const bootstrap = this.localSparseHydrator.getBootstrap();
            const ids = bootstrap.codepointIndex[String(codepoint)];
            if (ids && ids.length > 0) {
                for (const id of ids) {
                    if (isStaleCatalogGlyphId(id)) continue;
                    const entry = bootstrap.glyphCatalog[id];
                    if (entry?.name) {
                        return {
                            name: entry.name,
                            exported: entry.exported !== false
                        };
                    }
                }
            }
            return null;
        }
        const rawData = this.currentFont?.babelfontData as
            | {
                  glyphCatalog?: Record<
                      string,
                      {
                          name?: string;
                          codepoints?: number[];
                          exported?: boolean;
                          deleted?: boolean;
                      }
                  >;
                  codepointIndex?: Record<string, string[]>;
              }
            | undefined;
        const rawCatalog = rawData?.glyphCatalog;
        if (!rawCatalog || typeof rawCatalog !== 'object') return null;
        const indexedIds = rawData?.codepointIndex?.[String(codepoint)];
        if (Array.isArray(indexedIds)) {
            for (const id of indexedIds) {
                if (isStaleCatalogGlyphId(id)) continue;
                const entry = rawCatalog[id];
                if (entry?.name && entry.deleted !== true) {
                    return {
                        name: entry.name,
                        exported: entry.exported !== false
                    };
                }
            }
            return null;
        }
        for (const id of this.catalogGlyphIdsByCodepoint(
            rawData,
            rawCatalog
        )(codepoint)) {
            if (isStaleCatalogGlyphId(id)) continue;
            const entry = rawCatalog[id];
            if (entry?.name) {
                return {
                    name: entry.name,
                    exported: entry.exported !== false
                };
            }
        }
        return null;
    }
    private _catalogCodepoints: {
        docHandle: number;
        metaRevision: number;
        idsByCodepoint: Map<number, string[]>;
    } | null = null;
    /**
     * Finds the undeleted catalog entries with a codepoint. The catalog of a
     * stored font is read once per change of it: a text with a character the
     * font lacks asks at every compile and at every shaping.
     */
    private catalogGlyphIdsByCodepoint(
        fontJson: unknown,
        catalog: Record<string, { codepoints?: number[]; deleted?: boolean }>
    ): (codepoint: number) => string[] {
        const docHandle = getRustDocHandle(fontJson);
        const metaRevision =
            docHandle === null ? 0 : getRustDocMetaRevision(docHandle);
        const known = this._catalogCodepoints;
        if (
            known &&
            known.docHandle === docHandle &&
            known.metaRevision === metaRevision
        )
            return (codepoint) => known.idsByCodepoint.get(codepoint) ?? [];
        const idsByCodepoint = new Map<number, string[]>();
        // Read whole: a stored catalog read entry by entry is much slower.
        const { toJSON } = catalog as { toJSON?: unknown };
        const entries = (
            typeof toJSON === 'function' ? toJSON.call(catalog) : catalog
        ) as typeof catalog;
        for (const [id, entry] of Object.entries(entries)) {
            if (!entry || entry.deleted === true) continue;
            const { codepoints } = entry;
            if (!Array.isArray(codepoints)) continue;
            for (const codepoint of codepoints) {
                const ids = idsByCodepoint.get(codepoint);
                if (ids) ids.push(id);
                else idsByCodepoint.set(codepoint, [id]);
            }
        }
        this._catalogCodepoints =
            docHandle !== null && docHandle > 0 && metaRevision > 0
                ? { docHandle, metaRevision, idsByCodepoint }
                : null;
        return (codepoint) => idsByCodepoint.get(codepoint) ?? [];
    }
    hydrateLocalGlyphsSyncForWrite(names: string[]): string[] {
        if (!this.localSparseHydrator?.isActive() || !names.length) return [];
        const hydrated = this.localSparseHydrator.ensureHydratedSync(names);
        if (hydrated.length) this._sparseHydrationSetVersion += 1;
        return hydrated;
    }
    async ensureLocalGlyphsHydrated(names: string[]): Promise<void> {
        if (!names.length) return;
        if (this.localSparseHydrator?.isActive()) {
            await this.localSparseHydrator.ensureHydrated({
                glyphNames: names,
                purpose: 'ui'
            });
            this._sparseHydrationSetVersion += 1;
            return;
        }
        if (this.isLinkedLocalSparseFont()) {
            await this.ensureSparseHydration({
                glyphNames: names,
                purpose: 'ui'
            });
        }
    }
    async hydrateAllLocalGlyphs(): Promise<void> {
        if (this.localSparseHydrator?.isActive()) {
            await this.localSparseHydrator.hydrateAll();
            this._sparseHydrationSetVersion += 1;
            return;
        }
        if (!this.isLinkedLocalSparseFont()) return;
        const activeFont = this._peekActiveFont();
        const fontModel = activeFont?.fontModel ?? window.currentFontModel;
        const catalogNames =
            window.patchSyncEngine?.listLiveCatalogGlyphNames?.() ?? [];
        const missing = catalogNames.filter(
            (name) => name && !fontModel?.findGlyph?.(name)
        );
        const batchSize = 256;
        for (let offset = 0; offset < missing.length; offset += batchSize) {
            await this.ensureSparseHydration({
                glyphNames: missing.slice(offset, offset + batchSize),
                purpose: 'ui'
            });
        }
        const postFont = this._peekActiveFont();
        if (!postFont?.isCloudBacked?.() && !this.isHydrationSparse()) {
            window.patchSyncEngine?.setSparseResidency?.(false);
            window.saveButton?.updateButtonState?.();
        }
    }
    async ensureSparseHydration(input: {
        text?: string;
        glyphNames?: string[];
        purpose?: 'ui' | 'compile';
    }): Promise<string[]> {
        if (this.localSparseHydrator?.isActive()) {
            const hydrated =
                await this.localSparseHydrator.ensureHydrated(input);
            this._sparseHydrationSetVersion += 1;
            return hydrated;
        }
        const plugin = window.cloudPlugin as
            | {
                  activeAssetId?: string | null;
                  ensureSparseHydration?: (req: {
                      text?: string;
                      glyphNames?: string[];
                      purpose?: 'ui' | 'compile';
                  }) => Promise<string[]>;
              }
            | undefined;
        if (
            typeof plugin?.ensureSparseHydration === 'function' &&
            plugin.activeAssetId
        ) {
            const hydrated = await plugin.ensureSparseHydration(input);
            this._sparseHydrationSetVersion += 1;
            return hydrated;
        }
        if (
            window.windowRole?.isLinkedWindow?.() === true &&
            typeof window.windowSync?.requestHydration === 'function' &&
            this.isHydrationSparse()
        ) {
            const hydrated = await window.windowSync.requestHydration(input);
            this._sparseHydrationSetVersion += 1;
            return hydrated;
        }
        return [];
    }
    ensureSparseHydrationForCompile(
        textOverride?: string,
        explicitGlyphNames?: string[]
    ): Promise<void> {
        const work = this._ensureSparseHydrationForCompileFast(
            textOverride,
            explicitGlyphNames
        );
        return work ?? Promise.resolve();
    }
    private _ensureSparseHydrationForCompileFast(
        textOverride?: string,
        explicitGlyphNames?: string[]
    ): void | Promise<void> {
        if (!this.isHydrationSparse()) return;
        const isLocal = this.localSparseHydrator?.isActive() === true;
        const isLinkedSparse =
            window.windowRole?.isLinkedWindow?.() === true &&
            typeof window.windowSync?.requestHydration === 'function';
        const plugin = window.cloudPlugin as
            | {
                  activeAssetId?: string | null;
                  ensureSparseHydration?: (input: {
                      text?: string;
                      glyphNames?: string[];
                      purpose?: 'ui' | 'compile';
                  }) => Promise<string[]>;
              }
            | undefined;
        if (
            !isLocal &&
            !isLinkedSparse &&
            (typeof plugin?.ensureSparseHydration !== 'function' ||
                !plugin.activeAssetId)
        )
            return;
        const currentGlyphName = this.unwrapAuthoringGlyphName(
            window.glyphCanvas?.outlineEditor?.currentGlyphName ||
                window.glyphCanvas?.getCurrentGlyphName?.() ||
                null
        );
        const text =
            typeof textOverride === 'string' && textOverride.length > 0
                ? textOverride
                : this.resolveEditingTextForCompile();
        const explicitList = Array.isArray(explicitGlyphNames)
            ? explicitGlyphNames.filter(Boolean)
            : [];
        const liveVisibleGlyphNames =
            this.getLiveVisibleGlyphNames({ includeSnapshot: false }) || [];
        const liveRequestGlyphNames = [
            ...new Set([
                ...explicitList,
                ...(currentGlyphName ? [currentGlyphName] : []),
                ...liveVisibleGlyphNames
            ])
        ];
        const requestGlyphNames =
            text.length === 0 && liveRequestGlyphNames.length === 0
                ? [
                      ...new Set(
                          (this.getEditingSubsetSnapshot?.() ?? []).filter(
                              Boolean
                          )
                      )
                  ]
                : liveRequestGlyphNames;
        const sortedGlyphNames = [...requestGlyphNames].sort();
        const topologyVersion = this._sparseTopologyVersion;
        const coverageKey = `${topologyVersion}\0${text}\0${sortedGlyphNames.join(',')}`;
        const currentHydrationState =
            this._sparseHydrationState ?? ({ kind: 'idle' } as const);
        const existingCoverage =
            currentHydrationState.kind === 'covered'
                ? currentHydrationState.covered
                : currentHydrationState.kind === 'hydrating'
                  ? currentHydrationState.covered
                  : null;
        const sparseBridge = window.patchSyncEngine as
            | {
                  hasSparseWorkingSet?: () => boolean;
                  isSparseWorkingGlyphName?: (name: string) => boolean;
              }
            | undefined;
        const allCoveredGlyphsResident =
            !sparseBridge?.hasSparseWorkingSet?.() ||
            typeof sparseBridge.isSparseWorkingGlyphName !== 'function' ||
            sortedGlyphNames.every((name) =>
                sparseBridge.isSparseWorkingGlyphName!(name)
            );
        if (
            existingCoverage &&
            existingCoverage.version === topologyVersion &&
            existingCoverage.text === text &&
            sortedGlyphNames.every((name) =>
                existingCoverage.glyphs.has(name)
            ) &&
            allCoveredGlyphsResident
        )
            return;
        if (
            currentHydrationState.kind === 'hydrating' &&
            currentHydrationState.key === coverageKey
        ) {
            return currentHydrationState.promise;
        }
        const request = {
            text,
            glyphNames: requestGlyphNames,
            // Local sparse fonts only need forward prerequisites to compile and
            // render the active text; composites hydrate on demand in <3 ms when
            // edited. Cloud sparse rooms keep `ui` to match sparse open.
            purpose: (isLocal ? 'compile' : 'ui') as 'compile' | 'ui'
        };
        const isSupersededSession = this.createSessionFence();
        let completedCoverage: SparseHydrationCoverage | null = null;
        const run = (async () => {
            if (typeof this.ensureSparseHydration === 'function')
                await this.ensureSparseHydration(request);
            else if (isLocal && this.localSparseHydrator)
                await this.localSparseHydrator.ensureHydrated(request);
            else if (typeof plugin?.ensureSparseHydration === 'function')
                await plugin.ensureSparseHydration(request);
            this._sparseHydrationSetVersion += 1;
            // A font switch while hydration was in flight invalidates this run;
            // never stamp the old font's coverage onto the newly opened font.
            if (isSupersededSession()) return;
            const prior =
                this._sparseHydrationState.kind === 'covered'
                    ? this._sparseHydrationState.covered
                    : this._sparseHydrationState.kind === 'hydrating'
                      ? this._sparseHydrationState.covered
                      : null;
            if (
                prior &&
                prior.version === topologyVersion &&
                prior.text === text
            ) {
                for (const name of sortedGlyphNames) prior.glyphs.add(name);
                completedCoverage = prior;
            } else {
                completedCoverage = {
                    version: topologyVersion,
                    text,
                    glyphs: new Set(sortedGlyphNames)
                };
            }
        })();
        this._sparseHydrationState = {
            kind: 'hydrating',
            sessionEpoch: this.fontSessionEpoch,
            key: coverageKey,
            promise: run,
            covered: existingCoverage
        };
        return run.finally(() => {
            if (
                this._sparseHydrationState.kind === 'hydrating' &&
                this._sparseHydrationState.promise === run
            ) {
                const nextCoverage =
                    completedCoverage ?? this._sparseHydrationState.covered;
                this._sparseHydrationState = nextCoverage
                    ? { kind: 'covered', covered: nextCoverage }
                    : { kind: 'idle' };
            }
        });
    }
    getAutomaticCompositionDragScopeGlyphNames(
        sourceGlyphName: string,
        fontModel:
            | Pick<Font, 'collectComponentDependentGlyphs'>
            | null
            | undefined = this.currentFont?.fontModel
    ): Set<string> {
        const scopedGlyphNames = new Set<string>();
        if (!sourceGlyphName || !fontModel) return scopedGlyphNames;
        const visibleGlyphNames = new Set(this.getLiveVisibleGlyphNames());
        visibleGlyphNames.add(sourceGlyphName);
        return fontModel.collectComponentDependentGlyphs([sourceGlyphName], {
            includeSourceGlyphNames: true,
            retainGlyphNames: visibleGlyphNames
        });
    }
    syncSerializedDrawingIntoObjectModel(
        glyphName: string,
        drawingId: string,
        drawingData: Babelfont.Layer
    ): Babelfont.Layer | null {
        const currentFont = this.currentFont;
        const modelDrawing = currentFont?.fontModel
            ?.findGlyph(glyphName)
            ?.findDrawingById(drawingId);
        if (!modelDrawing) return null;
        const normalizedOffset =
            typeof drawingData.offset === 'number' &&
            Number.isFinite(drawingData.offset) &&
            drawingData.offset !== 0
                ? drawingData.offset
                : 0;
        if (typeof modelDrawing.syncFromEditorDrawingData === 'function') {
            withSuppressedModelRecording(() => {
                modelDrawing.syncFromEditorDrawingData({
                    width: drawingData.width,
                    offset: normalizedOffset,
                    ...(drawingData.height !== undefined
                        ? { height: drawingData.height }
                        : {}),
                    ...(drawingData.vertWidth !== undefined
                        ? { vertWidth: drawingData.vertWidth }
                        : {}),
                    ...(drawingData.shapes !== undefined
                        ? { shapes: drawingData.shapes }
                        : {}),
                    ...(drawingData.anchors !== undefined
                        ? { anchors: drawingData.anchors }
                        : {}),
                    ...(drawingData.guides !== undefined
                        ? { guides: drawingData.guides }
                        : {}),
                    ...(drawingData.format_specific !== undefined
                        ? { format_specific: drawingData.format_specific }
                        : {})
                });
            });
            const syncedDrawingData = (modelDrawing._getBackingRecord?.() ??
                modelDrawing.toJSON()) as Babelfont.Layer &
                Record<string, unknown>;
            Object.assign(syncedDrawingData, {
                ...(drawingData.name !== undefined
                    ? { name: drawingData.name }
                    : {}),
                ...(drawingData.location !== undefined
                    ? { location: drawingData.location }
                    : {}),
                ...(drawingData.color !== undefined
                    ? { color: drawingData.color }
                    : {}),
                ...(drawingData.background_layer_id !== undefined
                    ? {
                          background_layer_id: drawingData.background_layer_id
                      }
                    : {}),
                ...(drawingData.layer_index !== undefined
                    ? { layer_index: drawingData.layer_index }
                    : {}),
                ...(drawingData.is_background !== undefined
                    ? { is_background: drawingData.is_background }
                    : {}),
                ...(drawingData.master !== undefined
                    ? { master: drawingData.master }
                    : {}),
                id: drawingId
            });
            if (normalizedOffset !== 0) {
                syncedDrawingData.offset = normalizedOffset;
            } else {
                delete syncedDrawingData.offset;
            }
            modelDrawing.invalidateContentCaches();
            return syncedDrawingData;
        }
        const rawDrawingData = (modelDrawing._getBackingRecord?.() ??
            modelDrawing.toJSON()) as Babelfont.Layer & Record<string, unknown>;
        Object.assign(rawDrawingData, drawingData);
        if (normalizedOffset !== 0) {
            rawDrawingData.offset = normalizedOffset;
        } else {
            delete rawDrawingData.offset;
        }
        modelDrawing.invalidateContentCaches();
        return rawDrawingData;
    }
    private syncSerializedDrawingIntoStoredFontData(
        glyphName: string,
        drawingId: string,
        drawingData: Babelfont.Layer
    ): Babelfont.Layer | null {
        const glyph = this.getGlyph(glyphName);
        if (!glyph?.layers) return null;
        const storedDrawing = glyph.layers.find(
            (drawing) => drawing.id === drawingId
        );
        if (!storedDrawing) return null;
        const mutableStoredDrawing = storedDrawing as unknown as Record<
            string,
            unknown
        >;
        for (const key of Object.keys(storedDrawing)) {
            if (!Object.prototype.hasOwnProperty.call(drawingData, key))
                delete mutableStoredDrawing[key];
        }
        Object.assign(storedDrawing, drawingData);
        return storedDrawing;
    }
    private normalizeShapeForRust(shape: any): any {
        if (!shape || typeof shape !== 'object' || Array.isArray(shape))
            return shape;
        const hasPathWrapper =
            'Path' in shape && shape.Path && typeof shape.Path === 'object';
        const hasComponentWrapper =
            'Component' in shape &&
            shape.Component &&
            typeof shape.Component === 'object';
        const hasFlatPathFields = 'nodes' in shape;
        const hasFlatComponentFields = 'reference' in shape;
        if ((hasPathWrapper || hasFlatPathFields) && hasFlatComponentFields) {
            console.warn(
                '[FontManager] Normalizing invalid hybrid shape to path payload during Rust normalization',
                Object.keys(shape).join(', ')
            );
        }
        const pathCandidate = hasPathWrapper ? shape.Path : shape;
        if ('nodes' in pathCandidate) {
            if (!Array.isArray(pathCandidate.nodes)) {
                throw new TypeError(
                    'Path shape nodes must be an array before Rust normalization.'
                );
            }
            return {
                ...(pathCandidate.id && { id: pathCandidate.id }),
                nodes: pathCandidate.nodes,
                closed: pathCandidate.closed,
                ...(pathCandidate.format_specific && {
                    format_specific: pathCandidate.format_specific
                })
            };
        }
        const componentCandidate = hasComponentWrapper
            ? shape.Component
            : shape;
        if ('reference' in componentCandidate && !hasFlatPathFields) {
            const normalizedLocation = this.normalizeLocationForRust(
                componentCandidate.location
            );
            return {
                ...(componentCandidate.id && { id: componentCandidate.id }),
                reference: componentCandidate.reference,
                transform: normalizeComponentTransformForRust(
                    componentCandidate.transform
                ),
                ...(normalizedLocation && {
                    location: normalizedLocation
                }),
                ...(componentCandidate.format_specific && {
                    format_specific: componentCandidate.format_specific
                })
            };
        }
        return { ...shape };
    }
    private normalizeOptionalFiniteNumber(value: any): number | undefined {
        return typeof value === 'number' && Number.isFinite(value)
            ? value
            : undefined;
    }
    private normalizeLocationForRust(
        location: any
    ): Record<string, number> | undefined {
        if (
            !location ||
            typeof location !== 'object' ||
            Array.isArray(location)
        )
            return undefined;
        const normalizedEntries = Object.entries(location).filter(
            ([, value]) => typeof value === 'number' && Number.isFinite(value)
        ) as Array<[string, number]>;
        return normalizedEntries.length
            ? Object.fromEntries(normalizedEntries)
            : undefined;
    }
    private normalizeDrawingForRust(drawingData: any): any {
        if (!drawingData || typeof drawingData !== 'object') return drawingData;
        // CW-11: Eagerly materialize any live RustDocStore Proxy so nested
        // objects (`master`, `format_specific`, `color`) never collapse to `{}`
        // if the backing layer is deleted before an async worker send.
        drawingData = unwrapRustDocProxiesForStructuredClone(drawingData);
        assertFiniteDrawingWidth(drawingData.width, {
            layerId:
                typeof drawingData.id === 'string' ? drawingData.id : undefined,
            operation: 'normalizeDrawingForRust'
        });
        const shapes = Array.isArray(drawingData.shapes)
            ? drawingData.shapes.map((shape: any) =>
                  this.normalizeShapeForRust(shape)
              )
            : [];
        const normalizedDrawing = {
            ...drawingData,
            shapes,
            ...(Array.isArray(drawingData.anchors)
                ? {
                      anchors: drawingData.anchors.map((anchor: any) => ({
                          ...(typeof anchor?.id === 'string'
                              ? { id: anchor.id }
                              : {}),
                          name: anchor?.name,
                          x: anchor?.x,
                          y: anchor?.y,
                          ...(anchor?.format_specific !== undefined
                              ? { format_specific: anchor.format_specific }
                              : {})
                      }))
                  }
                : {}),
            ...(Array.isArray(drawingData.guides)
                ? {
                      guides: drawingData.guides.map((guide: any) => ({
                          ...(typeof guide?.id === 'string'
                              ? { id: guide.id }
                              : {}),
                          pos: {
                              x: guide?.pos?.x,
                              y: guide?.pos?.y,
                              ...(this.normalizeOptionalFiniteNumber(
                                  guide?.pos?.angle
                              ) !== undefined
                                  ? { angle: guide.pos.angle }
                                  : {})
                          },
                          name: guide?.name,
                          ...(guide?.color && { color: guide.color }),
                          ...(guide?.format_specific !== undefined
                              ? { format_specific: guide.format_specific }
                              : {})
                      }))
                  }
                : {})
        };
        const normalizedHeight = this.normalizeOptionalFiniteNumber(
            drawingData.height
        );
        if (normalizedHeight === undefined) delete normalizedDrawing.height;
        else normalizedDrawing.height = normalizedHeight;
        const normalizedVertWidth = this.normalizeOptionalFiniteNumber(
            drawingData.vertWidth
        );
        if (normalizedVertWidth === undefined)
            delete normalizedDrawing.vertWidth;
        else normalizedDrawing.vertWidth = normalizedVertWidth;
        const normalizedLocation = this.normalizeLocationForRust(
            drawingData.location
        );
        if (normalizedLocation) normalizedDrawing.location = normalizedLocation;
        else delete normalizedDrawing.location;
        stripOffsetAppliedForCompile(
            normalizedDrawing as Babelfont.Layer & { _offsetApplied?: unknown },
            { mutateInPlace: true }
        );
        return normalizedDrawing;
    }
    /**
     * Compile the editing font for display in canvas.
     * Subset to the provided glyph names for faster compilation.
     *
     * @param {string} text - Text being edited (stored for recompilation)
     * @param {Array<string>} features - Selected OpenType features (stored for recompilation)
     * @param {Array<string>} subsetGlyphs - Glyph names to include in the subset
     */
    /** Current explicit editing-compile runner state. */
    get editingCompileRunnerState(): Readonly<EditingCompileRunnerState> {
        return Object.freeze({ ...this._editingCompileRunnerState });
    }
    /** Whether a fused live-preview overlay is currently staged. */
    get hasFusedPreviewOverlay(): boolean {
        return this.getPendingFusedPreviewOverlay() !== null;
    }
    async compileEditingFont(
        text: string = '',
        features: string[] = [],
        subsetGlyphs?: string[]
    ): Promise<unknown> {
        if (!this.currentFont) throw new Error('No font loaded');
        if (!fontCompilation || !fontCompilation.isInitialized) {
            this._editingCompileRunnerState = {
                ...this._editingCompileRunnerState,
                lastSkippedNotReady: true
            };
            return this.editingFont;
        }
        if (this._editingCompileRunnerState.kind === 'running') {
            if (
                typeof this.currentFont.requestRecompileWithoutDataChange ===
                'function'
            ) {
                const preservedContext =
                    this.getEditingCompileContextForRequest(
                        String(this.currentFont.compileRequestVersion)
                    );
                this.currentFont.requestRecompileWithoutDataChange({
                    compileContext: preservedContext
                });
            } else {
                this.currentFont.compileRequestVersion =
                    Number(this.currentFont.compileRequestVersion || 0) + 1;
            }
            const existingNext = this._editingCompileRunnerState.next;
            if (existingNext) {
                existingNext.text = text;
                existingNext.features = features;
                existingNext.subsetGlyphs = subsetGlyphs;
                return existingNext.promise;
            }
            let resolveNext!: (value: unknown) => void;
            let rejectNext!: (reason?: unknown) => void;
            const nextPromise = new Promise<unknown>((resolve, reject) => {
                resolveNext = resolve;
                rejectNext = reject;
            });
            this._editingCompileRunnerState = {
                ...this._editingCompileRunnerState,
                next: {
                    text,
                    features,
                    subsetGlyphs,
                    promise: nextPromise,
                    resolve: resolveNext,
                    reject: rejectNext
                }
            };
            return nextPromise;
        }
        return this.launchEditingCompileRun(text, features, subsetGlyphs);
    }
    private launchEditingCompileRun(
        text: string,
        features: string[],
        subsetGlyphs?: string[]
    ): Promise<unknown> {
        if (!fontCompilation || !fontCompilation.isInitialized) {
            this._editingCompileRunnerState = {
                kind: 'idle',
                lastSkippedNotReady: true
            };
            return Promise.resolve(this.editingFont);
        }
        const isSupersededSession = this.createSessionFence();
        const run = this.compileEditingFontUnqueued(
            text,
            features,
            subsetGlyphs
        );
        this._editingCompileRunnerState = {
            kind: 'running',
            sessionEpoch: this.fontSessionEpoch,
            run,
            next: null,
            lastSkippedNotReady: false
        };
        const finalize = () => {
            const state = this._editingCompileRunnerState;
            if (state.kind !== 'running' || state.run !== run) return;
            const queued = state.next;
            if (queued && !isSupersededSession()) {
                const nextRun = this.launchEditingCompileRun(
                    queued.text,
                    queued.features,
                    queued.subsetGlyphs
                );
                nextRun.then(queued.resolve, queued.reject);
                return;
            }
            if (queued) queued.resolve(this.editingFont);
            this._editingCompileRunnerState = {
                kind: 'idle',
                lastSkippedNotReady: state.lastSkippedNotReady
            };
        };
        return run.then(
            (value) => {
                finalize();
                return value;
            },
            (error) => {
                finalize();
                throw error;
            }
        );
    }
    private async compileEditingFontUnqueued(
        text: string = '',
        features: string[] = [],
        subsetGlyphs?: string[]
    ) {
        if (!this.currentFont) throw new Error('No font loaded');
        if (!fontCompilation || !fontCompilation.isInitialized) {
            this._editingCompileRunnerState = {
                ...this._editingCompileRunnerState,
                lastSkippedNotReady: true
            };
            return this.editingFont;
        }
        const isSupersededSession = this.createSessionFence();
        this._editingCompileRunnerState = {
            ...this._editingCompileRunnerState,
            lastSkippedNotReady: false
        };
        // Store current text and features for future use
        const resolvedText = this.resolveEditingTextForCompile(text);
        this.currentText = resolvedText;
        const resolvedFeatures =
            this.resolveEditingFeaturesForCompile(features);
        this.selectedFeatures = resolvedFeatures;
        const readCompileRequestContext = (revisionKey: string) => {
            const context =
                this.getEditingCompileContextForRequest(revisionKey);
            return {
                context,
                ...classifyEditingCompileRequest(context)
            };
        };
        let responseRevisionKey = String(
            this.currentFont.compileRequestVersion
        );
        let requestedRevisionKey = responseRevisionKey;
        let {
            changeSource: incrementalChangeSource,
            editType: editTypeAtRequest,
            dataFreshnessMode: dataFreshnessModeAtRequest,
            isIncrementalEditingCompile,
            isMouseDragSource,
            isKeyboardSource,
            hasExplicitWorkerFreshness
        } = readCompileRequestContext(requestedRevisionKey);
        const forceFullWorkerCompileAtStart = this.forceFullEditingCacheRefresh;
        const shouldPrepareIncrementalDrawingUpdate =
            (isMouseDragSource || isKeyboardSource) &&
            !forceFullWorkerCompileAtStart;
        const activeDirtyGlyphName = shouldPrepareIncrementalDrawingUpdate
            ? this.unwrapAuthoringGlyphName(
                  window.glyphCanvas?.outlineEditor?.currentGlyphName ||
                      window.glyphCanvas?.getCurrentGlyphName?.() ||
                      null
              )
            : null;
        const activeDirtyDrawingId = shouldPrepareIncrementalDrawingUpdate
            ? window.glyphCanvas?.outlineEditor?.selectedDrawingId || null
            : null;
        const canUseIncrementalDirtyDrawingPatch = (() => {
            if (!activeDirtyGlyphName || !activeDirtyDrawingId) return false;
            const dirtyGlyph =
                this.currentFont.fontModel?.findGlyph?.(activeDirtyGlyphName) ??
                this.currentFont.fontModel?.glyphs?.find(
                    (glyph: any) => glyph?.name === activeDirtyGlyphName
                );
            if (!dirtyGlyph) return false;
            return Boolean(
                dirtyGlyph.drawings?.some(
                    (drawing: any) => drawing?.id === activeDirtyDrawingId
                )
            );
        })();
        // Capture whether JSON was stale before sync clears the flag,
        // so validateFontDataForRust knows to run.
        const wasJsonStale = this.pendingBabelfontJsonSyncAfterDrag;
        const canonicalJsonSyncDecision =
            shouldSyncCanonicalJsonBeforeEditingCompile({
                isIncrementalEditingCompile,
                wasJsonStale,
                hasExplicitWorkerFreshness,
                canUseIncrementalDirtyDrawingPatch,
                isMouseDragSource,
                isOpenSessionActive: fontOpenSessionState.kind !== 'idle',
                hasWorkerCacheDocument:
                    fontCompilation.hasWorkerCacheDocument(),
                hasPendingWorkerDocumentSync:
                    fontCompilation.hasPendingWorkerDocumentSync(),
                lastChangeSource: this.lastChangeSource,
                incrementalChangeSource
            });
        if (canonicalJsonSyncDecision.shouldSync) {
            try {
                if (!this.syncBabelfontJsonFromCurrentModel()) {
                    throw new Error(
                        'Failed to sync font model before editing compile'
                    );
                }
            } catch (error) {
                this.clearEditingCompileContextIfCurrentRequest(
                    incrementalChangeSource,
                    editTypeAtRequest,
                    requestedRevisionKey
                );
                throw error;
            }
            this.pendingBabelfontJsonSyncAfterDrag = false;
        }
        const startTime = performance.now();
        const compileEditingSpanId = timelineSpanStart('font.compileEditing', {
            textBuffer: text,
            features: resolvedFeatures,
            subsetGlyphs: subsetGlyphs || []
        });
        let consumedStartupCompileSlot = false;
        const skipEditingCompile = (reason: string): Uint8Array | null => {
            console.log(`[FontManager] ${reason}`);
            this.clearEditingCompileContextIfCurrentRequest(
                incrementalChangeSource,
                editTypeAtRequest,
                requestedRevisionKey
            );
            window.glyphCanvas?.releaseDeferredPaintAfterFailedCompile?.();
            return this.editingFont;
        };
        try {
            const preCompileContext = this.getEditingCompileContextForRequest(
                String(this.currentFont.compileRequestVersion)
            );
            const isTextInputRequest =
                preCompileContext.changeSource === 'text-input' ||
                this.lastChangeSource === 'text-input';
            const isLocalSparseTextInput =
                isTextInputRequest &&
                this.isLocalSparseFont() &&
                window.glyphCanvas?.textRunEditor
                    ?.lastTextChangeWasKeystroke === true;
            const isLiveDragPreviewRequest =
                dataFreshnessModeAtRequest === 'live-drag-worker-preview';
            const subsetKeyForSparseCheck =
                this._lastRecompileSparseHydration !== null &&
                Array.isArray(subsetGlyphs)
                    ? subsetGlyphs.join('\u001f')
                    : '';
            const alreadyCheckedSparseInRecompile =
                this._lastRecompileSparseHydration !== null &&
                this._lastRecompileSparseHydration.topologyVersion ===
                    this._sparseTopologyVersion &&
                this._lastRecompileSparseHydration.text === resolvedText &&
                this._lastRecompileSparseHydration.subsetKey ===
                    subsetKeyForSparseCheck;
            const recompileSubsetKey = alreadyCheckedSparseInRecompile
                ? this._lastRecompileSparseHydration!.subsetKey
                : null;
            this._lastRecompileSparseHydration = null;
            if (
                !isLocalSparseTextInput &&
                !isLiveDragPreviewRequest &&
                !alreadyCheckedSparseInRecompile
            ) {
                const sparseWork = this._ensureSparseHydrationForCompileFast(
                    resolvedText,
                    subsetGlyphs
                );
                if (sparseWork) await sparseWork;
                if (isSupersededSession()) return this.editingFont;
            }
            // Compute layout closure subset
            let glyphsToInclude = subsetGlyphs;
            let subsetAlreadyConstrained =
                alreadyCheckedSparseInRecompile &&
                Array.isArray(glyphsToInclude) &&
                glyphsToInclude.length > 0;
            if (!subsetAlreadyConstrained) {
                if (this.isLocalSparseFont()) {
                    glyphsToInclude = this.normalizeSubsetGlyphs([
                        ...(glyphsToInclude || []),
                        ...this.deriveCachedSubsetGlyphsFromText(resolvedText)
                    ]);
                } else if (this.isHydrationSparse()) {
                    glyphsToInclude = this.normalizeSubsetGlyphs([
                        ...(glyphsToInclude || []),
                        ...this.deriveCachedSubsetGlyphsFromText(resolvedText),
                        ...this.getLiveVisibleGlyphNames()
                    ]);
                }
            }
            if (!glyphsToInclude || glyphsToInclude.length === 0) {
                subsetAlreadyConstrained = false;
                const fallbackText =
                    this.resolveEditingTextForCompile(resolvedText);
                glyphsToInclude =
                    this.deriveCachedSubsetGlyphsFromText(fallbackText);
                if (!glyphsToInclude.length) {
                    const snapshotSubsetGlyphs =
                        this.getEditingSubsetSnapshot();
                    if (snapshotSubsetGlyphs.length > 0)
                        glyphsToInclude = snapshotSubsetGlyphs;
                    else {
                        const fallbackSubsetGlyphs =
                            window.glyphCanvas?.textRunEditor
                                ?.glyphNameBuffer || [];
                        if (fallbackSubsetGlyphs.length > 0)
                            glyphsToInclude = fallbackSubsetGlyphs;
                        else {
                            const defaultStartupGlyphs =
                                this.deriveCachedSubsetGlyphsFromText(
                                    'Hamburgevons'
                                );
                            if (defaultStartupGlyphs.length > 0)
                                glyphsToInclude = defaultStartupGlyphs;
                            else
                                return skipEditingCompile(
                                    'Skipping editing font compile without subset glyphs'
                                );
                        }
                    }
                }
            }
            if (isTextInputRequest) {
                subsetAlreadyConstrained = false;
                glyphsToInclude = this.expandStickyTypingSubset(
                    resolvedText,
                    glyphsToInclude
                );
            }
            const activeEditedGlyphName = this.unwrapAuthoringGlyphName(
                window.glyphCanvas?.outlineEditor?.currentGlyphName ||
                    window.glyphCanvas?.getCurrentGlyphName?.()
            );
            if (
                activeEditedGlyphName &&
                !glyphsToInclude.includes(activeEditedGlyphName)
            ) {
                subsetAlreadyConstrained = false;
                glyphsToInclude = [...glyphsToInclude, activeEditedGlyphName];
            }
            if (isLocalSparseTextInput) {
                // `fontc-worker`'s FONT_CACHE already holds the complete local
                // font, so compile immediately in 1 worker hop and hydrate
                // main-thread JS shards asynchronously after compile returns.
                const catalogByName =
                    this.localSparseHydrator?.getBootstrap().glyphIdByName;
                if (catalogByName && catalogByName.size > 0) {
                    const filtered = glyphsToInclude.filter((name) =>
                        catalogByName.has(name)
                    );
                    if (filtered.length > 0) glyphsToInclude = filtered;
                }
            } else if (!subsetAlreadyConstrained) {
                glyphsToInclude =
                    this.constrainSubsetToHydratedGlyphs(glyphsToInclude);
            }
            if (!(
                subsetAlreadyConstrained &&
                recompileSubsetKey !== null &&
                recompileSubsetKey === this.editingSubsetSnapshotKey
            )) {
                this.updateEditingSubsetSnapshot(glyphsToInclude);
            }
            this.notifyActiveEditorGlyphRoom();
            if (fontOpenSessionState.kind !== 'idle') {
                const incomingSubsetKey = `${this.currentFont.compileRequestVersion}\0${this.createSubsetKey(glyphsToInclude)}`;
                if (
                    fontOpenSessionState.editingCompileCount >= 1 &&
                    incomingSubsetKey === fontOpenSessionState.compiledSubsetKey
                ) {
                    return skipEditingCompile(
                        'Skipping extra editing compile during font.openSession'
                    );
                }
                fontOpenSessionState.editingCompileCount += 1;
                fontOpenSessionState.compiledSubsetKey = incomingSubsetKey;
                consumedStartupCompileSlot = true;
            }
            const baseSubsetGlyphs = glyphsToInclude;
            const closureToCompileBridgeSpanId = timelineSpanStart(
                'font.compileEditing.closureToCompileBridge',
                {
                    subsetGlyphCount: glyphsToInclude?.length || 0
                }
            );
            // Compile editing font with layout closure subset
            console.log(
                `🔨 Compiling editing font, subset_glyphs: ${glyphsToInclude ? glyphsToInclude.length + ' glyphs' : 'none (full font)'}`
            );
            let result;
            let isStaleCompileResult = false;
            let dragActiveAtRequest = false;
            let compilationMode:
                | 'full'
                | 'outline-only'
                | 'anchor-only'
                | 'kerning-only'
                | 'text-input' = 'full';
            try {
                timelineMark(
                    'font.compileEditing.closureToCompileBridge.beforeCompileFromJson'
                );
                const normalizeSubsetSpanId = timelineSpanStart(
                    'font.compileEditing.normalizeSubsetForCompile',
                    {
                        subsetGlyphCount: baseSubsetGlyphs?.length || 0
                    }
                );
                const subsetForCompile = baseSubsetGlyphs
                    ? [...baseSubsetGlyphs]
                    : baseSubsetGlyphs;
                timelineSpanEnd(normalizeSubsetSpanId);
                requestedRevisionKey = String(
                    this.currentFont.compileRequestVersion
                );
                ({
                    changeSource: incrementalChangeSource,
                    editType: editTypeAtRequest,
                    dataFreshnessMode: dataFreshnessModeAtRequest,
                    isIncrementalEditingCompile,
                    isMouseDragSource,
                    isKeyboardSource
                } = readCompileRequestContext(requestedRevisionKey));
                dragActiveAtRequest =
                    (isMouseDragSource &&
                        dataFreshnessModeAtRequest !==
                            'authoritative-worker-yjs') ||
                    !!window.glyphCanvas?.outlineEditor?.draggingSomething;
                const forceFullWorkerCompile = forceFullWorkerCompileAtStart;
                if (forceFullWorkerCompile)
                    this.forceFullEditingCacheRefresh = false;
                const plan = compilationPlan({
                    changeSource: incrementalChangeSource,
                    editType: editTypeAtRequest,
                    dataFreshnessMode: dataFreshnessModeAtRequest,
                    forceFull: forceFullWorkerCompile
                });
                compilationMode = plan.skipCompile
                    ? 'full'
                    : plan.compilationMode;
                const optionOverrides = plan.optionOverrides;
                const compileFiltersWork:
                    | PreparedCompileFiltersResult
                    | Promise<PreparedCompileFiltersResult> =
                    optionOverrides?.skip_features
                        ? { drawingUpdates: [], features: '' }
                        : prepareCompileFilters(subsetForCompile ?? null, {
                              bypassChangeVersionCache:
                                  dragActiveAtRequest ||
                                  dataFreshnessModeAtRequest ===
                                      'live-drag-worker-preview'
                          });
                const compileFilters: PreparedCompileFiltersResult =
                    typeof (compileFiltersWork as PromiseLike<unknown>)
                        ?.then === 'function'
                        ? await compileFiltersWork
                        : (compileFiltersWork as PreparedCompileFiltersResult);
                if (isSupersededSession()) return this.editingFont;
                if (!optionOverrides?.skip_features) {
                    fontCompilation.setCompileFeatureOverlay(
                        compileFilters.features || ''
                    );
                }
                const latestFreshnessMode =
                    this.editingCompileContextsByRevision.get(
                        String(this.currentFont?.compileRequestVersion ?? '')
                    )?.dataFreshnessMode ?? null;
                const resolvedOverlays = resolveCompileFilterAndPreviewOverlays(
                    {
                        dataFreshnessModeAtRequest,
                        latestFreshnessMode,
                        pendingFusedPreviewOverlay:
                            this.getPendingFusedPreviewOverlay(),
                        stagedNonFusedPreviewOverlay:
                            this.getStagedNonFusedPreviewOverlay(),
                        filterDrawingUpdates: compileFilters.drawingUpdates,
                        collectTargets: (targets) =>
                            this.collectChangedDrawingUpdatesFromTargets(
                                targets
                            ),
                        normalizeDrawing: (layerData) =>
                            this.normalizeDrawingForRust(layerData)
                    }
                );
                if (resolvedOverlays.shouldClearStagedOverlays) {
                    this.clearPreviewOverlays();
                } else if (resolvedOverlays.clearPendingFusedPreviewOverlay) {
                    this.clearPendingFusedPreviewOverlayOnly();
                }
                const {
                    fusedPreviewOverlay,
                    compileFilterOverlay,
                    livePreviewForFilterMerge
                } = resolvedOverlays;
                const skipAnchorGposForLiveDrag = canSkipAnchorGposForLiveDrag({
                    dataFreshnessModeAtRequest,
                    editTypeAtRequest,
                    hasKerningUpdates: Boolean(
                        fusedPreviewOverlay?.kerningUpdates?.length
                    ),
                    sourceGlyphName: activeEditedGlyphName ?? null,
                    shapedGlyphNames:
                        window.glyphCanvas?.textRunEditor?.glyphNameBuffer,
                    overlayChangedGlyphs:
                        fusedPreviewOverlay?.changedGlyphs ??
                        livePreviewForFilterMerge?.changedGlyphs ??
                        [],
                    isMarkGlyph: (name) =>
                        this.currentFont?.fontModel?.findGlyph?.(name)
                            ?.category === 'Mark'
                });
                const effectiveOptionOverrides = skipAnchorGposForLiveDrag
                    ? {
                          ...(optionOverrides || {}),
                          skip_anchor_gpos_splice: true
                      }
                    : optionOverrides;
                result = await fontCompilation.compileEditingFromJsonCached(
                    requestedRevisionKey,
                    subsetForCompile ?? [],
                    {
                        dragActive: dragActiveAtRequest,
                        compileSource: incrementalChangeSource || undefined,
                        selectedFeatures: resolvedFeatures,
                        optionOverrides: effectiveOptionOverrides,
                        usePatchedWorkerCache:
                            dataFreshnessModeAtRequest ===
                                'authoritative-worker-yjs' ||
                            (isIncrementalEditingCompile &&
                                wasJsonStale &&
                                !forceFullWorkerCompile),
                        usePreviewDrawingOverlay:
                            dataFreshnessModeAtRequest ===
                            'live-drag-worker-preview',
                        ...(fusedPreviewOverlay
                            ? { previewOverlay: fusedPreviewOverlay }
                            : undefined),
                        ...(compileFilterOverlay
                            ? { compileFilterOverlay }
                            : undefined),
                        subsetAlreadyNormalized: true,
                        ...(subsetForCompile
                            ? {
                                  memoizedSubsetKey:
                                      subsetAlreadyConstrained &&
                                      recompileSubsetKey !== null &&
                                      recompileSubsetKey ===
                                          this.editingSubsetSnapshotKey
                                          ? this.editingSubsetSnapshotKey
                                          : subsetForCompile.join('\u001f')
                              }
                            : undefined)
                    }
                );
                if (isSupersededSession()) return this.editingFont;
                timelineMark(
                    'font.compileEditing.closureToCompileBridge.compileResultReceived'
                );
                const currentRevisionKey = String(
                    this.currentFont.compileRequestVersion
                );
                responseRevisionKey = String(
                    result.fontRevisionKey || requestedRevisionKey
                );
                isStaleCompileResult = evaluateEditingCompileResultStaleness({
                    responseRevisionKey,
                    currentRevisionKey,
                    dataFreshnessModeAtRequest,
                    compilationMode,
                    lastAppliedLivePreviewRevision:
                        this.lastAppliedLivePreviewRevision,
                    lastAppliedEditingRevision: this.lastAppliedEditingRevision
                }).isStale;
                if (isStaleCompileResult)
                    timelineMark('font.compileEditing.staleResultObserved');
                timelineMark(
                    'font.compileEditing.closureToCompileBridge.afterCompileFromJson'
                );
            } finally {
                timelineSpanEnd(closureToCompileBridgeSpanId);
            }
            if (isStaleCompileResult) {
                console.log(
                    `[FontManager] Ignoring stale editing compile result (response v${responseRevisionKey}, current v${this.currentFont.compileRequestVersion})`
                );
                this.clearEditingCompileRequestContext(responseRevisionKey);
                return this.editingFont;
            }
            const applyCompiledResultSpanId = timelineSpanStart(
                'font.compileEditing.applyCompiledResult',
                { byteLength: result.result.byteLength }
            );
            this.editingFont = adoptTransferredUint8Array(result.result);
            if (
                dataFreshnessModeAtRequest === 'live-drag-worker-preview' &&
                Number.isFinite(Number(responseRevisionKey))
            ) {
                this.lastAppliedLivePreviewRevision =
                    Number(responseRevisionKey);
            }
            if (Number.isFinite(Number(responseRevisionKey))) {
                this.lastAppliedEditingRevision = Math.max(
                    this.lastAppliedEditingRevision,
                    Number(responseRevisionKey)
                );
            }
            timelineSpanEnd(applyCompiledResultSpanId);
            if (isLocalSparseTextInput && glyphsToInclude.length > 0) {
                const bgText = resolvedText;
                const bgGlyphs = glyphsToInclude;
                window.setTimeout(() => {
                    void Promise.resolve(
                        this.ensureSparseHydrationForCompile(bgText, bgGlyphs)
                    ).catch(() => undefined);
                }, 0);
            }
            const duration = (performance.now() - startTime).toFixed(2);
            const sourceInfo = incrementalChangeSource
                ? ` [triggered by: ${incrementalChangeSource}]`
                : '';
            console.log(
                `✅ Editing font compiled in ${duration}ms (${this.editingFont.length} bytes)${sourceInfo}`
            );
            // A successful compile resolves both ordinary and sticky edit errors.
            sidebarErrorDisplay.hideError(true);
            // Live drag previews are not commit-safe debug artifacts. Persist
            // only the authoritative Yjs compile that follows the drag.
            const isOutlineDragActive = dragActiveAtRequest;
            const isAuthoritativeCommittedCompile =
                dataFreshnessModeAtRequest === 'authoritative-worker-yjs';
            const debugSaveSpanId = timelineSpanStart(
                'font.compileEditing.debugFontSaveCheck',
                {
                    saveDebugFonts:
                        APP_SETTINGS.FONT_MANAGER?.SAVE_DEBUG_FONTS === true,
                    isOutlineDragActive
                }
            );
            if (!isOutlineDragActive || isAuthoritativeCommittedCompile)
                this.saveEditingFontToFileSystem();
            timelineSpanEnd(debugSaveSpanId);
            // Track compilation mode for axis/drawing switch gating
            this.lastCompilationMode = compilationMode;
            // Dispatch event to notify canvas that new font is ready
            timelineMark(
                'font.compileEditing.dispatchEvent.editingFontCompiled'
            );
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontBytes: this.editingFont,
                        fontPath: this.currentFont.path,
                        duration: duration,
                        fontRevisionKey: responseRevisionKey,
                        dragActive: dragActiveAtRequest,
                        changeSource: incrementalChangeSource,
                        editType: editTypeAtRequest,
                        dataFreshnessMode: dataFreshnessModeAtRequest,
                        compilationMode,
                        subsetKey: this.editingSubsetSnapshotKey,
                        sparseTopologyVersion: this._sparseTopologyVersion
                    }
                })
            );
            timelineMark(
                'font.compileEditing.dispatchEvent.editingFontCompiled.done'
            );
            if (compilationMode === 'full') {
                // Unconditional clear prevents a late-arriving
                // handleCommittedChangeRefresh from re-arming lastChangeSource
                // after the debounce full compile already cleared it.
                this.clearEditingCompileRequestContext(responseRevisionKey);
                this.clearEditingCompileContext();
            } else {
                this.clearEditingCompileContextIfCurrentRequest(
                    incrementalChangeSource,
                    editTypeAtRequest,
                    responseRevisionKey
                );
            }
            return this.editingFont;
        } catch (error) {
            if (isSupersededSession()) return this.editingFont;
            this.clearEditingCompileContextIfCurrentRequest(
                incrementalChangeSource,
                editTypeAtRequest,
                requestedRevisionKey
            );
            if (
                consumedStartupCompileSlot &&
                fontOpenSessionState.kind !== 'idle' &&
                fontOpenSessionState.editingCompileCount > 0
            )
                fontOpenSessionState.editingCompileCount -= 1;
            const errorMsg = (error as Error)?.message || String(error);
            if (
                errorMsg.includes(
                    'Editing compile requires a ready worker Yjs document'
                )
            ) {
                this._editingCompileRunnerState = {
                    ...this._editingCompileRunnerState,
                    lastSkippedNotReady: true
                };
                window.glyphCanvas?.releaseDeferredPaintAfterFailedCompile?.();
                return this.editingFont;
            }
            console.error('❌ Failed to compile editing font:', error);
            window.glyphCanvas?.releaseDeferredPaintAfterFailedCompile?.();
            sidebarErrorDisplay.showError(error, 'editing');
            throw error;
        } finally {
            timelineSpanEnd(compileEditingSpanId);
        }
    }
    deriveSubsetGlyphsFromText(text: string): string[] {
        const fontModel = this.currentFont?.fontModel;
        if (!fontModel || !text) return [];
        const isSparse = this.isHydrationSparse?.() ?? false;
        const glyphCount = fontModel.glyphs?.length ?? 0;
        const cached = this.readSubsetCache?.(
            this._derivedSubsetCache,
            fontModel,
            isSparse,
            glyphCount,
            text
        );
        if (cached) return cached;
        const subset: string[] = [];
        const seen = new Set<string>();
        const notdefName = fontModel.findGlyph('.notdef')?.name || null;
        const pushGlyph = (name?: string | null) => {
            if (!name || seen.has(name)) return;
            subset.push(name);
            seen.add(name);
        };
        const pushMappedGlyph = (
            glyph?: { name?: string | null; exported?: boolean } | null
        ) => {
            // Missing or non-exported codepoints fall back to .notdef when
            // shaped. Pull .notdef into the editing subset so fontc compiles
            // the font's real .notdef instead of synthesizing a default box
            // (and so empty/new fonts still compile fallback text).
            if (!glyph?.name) {
                pushGlyph(notdefName);
                return;
            }
            pushGlyph(glyph.name);
            if (glyph.exported === false) pushGlyph(notdefName);
        };
        const seenCodepoints = new Set<number>();
        let index = 0;
        while (index < text.length) {
            const char = text[index];
            if (
                char === '/' &&
                index + 1 < text.length &&
                text[index + 1] === '/'
            ) {
                const slashCodepoint = '/'.codePointAt(0)!;
                if (!seenCodepoints.has(slashCodepoint)) {
                    seenCodepoints.add(slashCodepoint);
                    const slashGlyph =
                        fontModel.findGlyphByCodepoint(slashCodepoint);
                    pushMappedGlyph(slashGlyph);
                }
                index += 2;
                continue;
            }
            if (char === '/') {
                let cursor = index + 1;
                while (
                    cursor < text.length &&
                    text[cursor] !== '/' &&
                    !/\s/.test(text[cursor])
                )
                    cursor++;
                const tokenName = text.slice(index + 1, cursor);
                const terminator = cursor < text.length ? text[cursor] : '';
                const validTerminator =
                    terminator === '/' ||
                    terminator === '' ||
                    /\s/.test(terminator);
                if (tokenName && validTerminator) {
                    const tokenKnown =
                        typeof fontModel._hasKnownGlyphName === 'function'
                            ? fontModel._hasKnownGlyphName(tokenName)
                            : Boolean(fontModel.findGlyph(tokenName));
                    if (tokenKnown) {
                        pushGlyph(tokenName);
                        index = cursor;
                        if (terminator && /\s/.test(terminator)) index += 1;
                        continue;
                    }
                }
            }
            const codepoint = text.codePointAt(index);
            if (codepoint !== undefined) {
                if (!seenCodepoints.has(codepoint)) {
                    seenCodepoints.add(codepoint);
                    const glyph =
                        fontModel.findGlyphByCodepoint(codepoint) ??
                        (typeof this.findCatalogGlyphByCodepoint === 'function'
                            ? this.findCatalogGlyphByCodepoint(codepoint)
                            : null);
                    pushMappedGlyph(glyph);
                }
                index += codepoint > 0xffff ? 2 : 1;
            } else index += 1;
        }
        const fontJson = this.currentFont?.babelfontData as
            Record<string, unknown> | undefined;
        const isLocalSparse =
            typeof this.isLocalSparseFont === 'function' &&
            this.isLocalSparseFont();
        if (fontJson && !isLocalSparse) {
            const hasSparseCatalog =
                isSparse ||
                Boolean(fontJson.glyphCatalog) ||
                Boolean(fontJson.codepointIndex);
            if (hasSparseCatalog) {
                const catalog = catalogEntriesForDepsParse(fontJson);
                const idToName = new Map(
                    catalog.map((entry) => [entry.glyphId, entry.name])
                );
                for (const glyphId of seedGlyphIdsFromText(fontJson, text))
                    pushGlyph(idToName.get(glyphId));
            }
            for (const name of layoutSubstitutionNamesFromSeeds({
                fontJson,
                seedNames: subset.filter((name) => name !== notdefName)
            }))
                pushGlyph(name);
            if (
                hasSparseCatalog &&
                typeof (fontModel as { getForwardComponentIndex?: unknown })
                    .getForwardComponentIndex !== 'function'
            ) {
                for (const name of closeComponentNamesFromFontJson({
                    fontJson,
                    seedNames: subset.filter((name) => name !== notdefName)
                }))
                    pushGlyph(name);
            }
        }
        expandComponentReferences(
            fontModel,
            seen,
            (reference) => Boolean(reference),
            (reference) => pushGlyph(reference),
            subset.filter((name) => name !== notdefName)
        );
        const entry = this.buildSubsetCacheEntry?.(
            fontModel,
            isSparse,
            glyphCount,
            text,
            subset
        );
        if (entry) this._derivedSubsetCache = entry;
        return [...subset];
    }
    /**
     * Recompile editing font after font data changes
     * Implements continuous fresh-start compilation: if data changes during
     * compilation, marks dirty again so the auto-compile loop will trigger
     * a fresh compilation with the latest data.
     * Returns true if data changed during compilation and needs another compile.
     */
    async recompileEditingFont(): Promise<boolean> {
        if (!this.currentFont) return false;
        const isSupersededSession = this.createSessionFence();
        // Multi-drawing structural edits can enqueue an explicit worker cache
        // refresh before requesting recompilation. Wait for that refresh so the
        // editing-font compile never races against stale Rust cache contents,
        // unless the only in-flight update is an already-posted syncSharedFont
        // (PM-53: strictly FIFO on the worker message queue).
        if (!this.canPipelineBehindSyncSharedFont()) {
            await this.awaitWorkerCacheUpdate();
        }
        if (isSupersededSession())
            return Boolean(this.currentFont?.needsRecompile);
        // Capture change version at start of compilation
        const startChangeVersion = this.currentFont.documentState.changeVersion;
        const startCompileRequestVersion =
            this.currentFont.compileRequestVersion;
        const startCompileContext = this.getEditingCompileContextForRequest(
            String(startCompileRequestVersion)
        );
        const changeSource = startCompileContext.changeSource || 'unknown';
        const isOutlineIncrementalChange =
            changeSource.startsWith('mouse-drag') ||
            changeSource.startsWith('keyboard') ||
            changeSource === 'station-reinterpolate-batch';
        // A stale narrow snapshot (e.g. a one-glyph forced compile while the
        // text run still shows more glyphs) must not win over the current
        // editing text / visible run. Merge text-derived and live-visible
        // glyphs so dependents like adieresis stay in the editing subset.
        const textBuffer = this.resolveEditingTextForCompile(
            this.currentText || ''
        );
        const fontModel = this.currentFont?.fontModel ?? null;
        const modelTopologyVersion = fontModel?.topologyVersion ?? -1;
        const liveVisibleGlyphs =
            this.getLiveVisibleGlyphNames({ includeSnapshot: false }) || [];
        const liveVisibleKey = liveVisibleGlyphs.join('\u001f');
        const cachedSubset = this._lastLiveDragSubsetCache;
        const canReuseCachedSubset =
            cachedSubset !== null &&
            cachedSubset.fontModel === fontModel &&
            cachedSubset.topologyVersion === this._sparseTopologyVersion &&
            cachedSubset.modelTopologyVersion === modelTopologyVersion &&
            cachedSubset.text === textBuffer &&
            cachedSubset.editingSubsetSnapshotKey ===
                this.editingSubsetSnapshotKey &&
            cachedSubset.liveVisibleKey === liveVisibleKey &&
            cachedSubset.subset.length > 0 &&
            fontModel !== null &&
            liveVisibleGlyphs.every((name) =>
                Boolean(fontModel.findGlyph(name))
            );
        let finalSubsetForCompile: string[] | undefined;
        if (canReuseCachedSubset) {
            finalSubsetForCompile = cachedSubset!.subset;
            this._lastRecompileSparseHydration = {
                topologyVersion: this._sparseTopologyVersion,
                text: textBuffer,
                subsetKey: finalSubsetForCompile.join('\u001f')
            };
        } else {
            let subsetGlyphs = this.getEditingSubsetSnapshot();
            const sparseHydrationWork =
                this._ensureSparseHydrationForCompileFast();
            if (sparseHydrationWork) await sparseHydrationWork;
            if (isSupersededSession())
                return Boolean(this.currentFont?.needsRecompile);
            const rawSubsetCandidates: string[] = [
                ...subsetGlyphs,
                ...this.getLiveVisibleGlyphNames()
            ];
            if (textBuffer.length > 0) {
                rawSubsetCandidates.push(
                    ...this.deriveCachedSubsetGlyphsFromText(textBuffer)
                );
            } else if (rawSubsetCandidates.length === 0) {
                rawSubsetCandidates.push(
                    ...this.deriveCachedSubsetGlyphsFromText('Hamburgevons')
                );
            }
            subsetGlyphs = this.normalizeSubsetGlyphs(rawSubsetCandidates);
            if (subsetGlyphs.length > 0) {
                subsetGlyphs =
                    this.constrainSubsetToHydratedGlyphs(subsetGlyphs);
            } else if (!isOutlineIncrementalChange) {
                subsetGlyphs = this.constrainSubsetToHydratedGlyphs(
                    window.glyphCanvas?.textRunEditor?.glyphNameBuffer || []
                );
            }
            finalSubsetForCompile =
                subsetGlyphs.length > 0 ? subsetGlyphs : undefined;
            this._lastRecompileSparseHydration = {
                topologyVersion: this._sparseTopologyVersion,
                text: textBuffer,
                subsetKey: finalSubsetForCompile
                    ? finalSubsetForCompile.join('\u001f')
                    : ''
            };
            if (finalSubsetForCompile && finalSubsetForCompile.length > 0) {
                this._lastLiveDragSubsetCache = {
                    fontModel,
                    topologyVersion: this._sparseTopologyVersion,
                    modelTopologyVersion,
                    text: textBuffer,
                    editingSubsetSnapshotKey: this.editingSubsetSnapshotKey,
                    liveVisibleKey,
                    subset: finalSubsetForCompile
                };
            } else {
                this._lastLiveDragSubsetCache = null;
            }
        }
        await this.compileEditingFont(
            this.currentText,
            this.selectedFeatures,
            finalSubsetForCompile
        );
        if (isSupersededSession())
            return Boolean(this.currentFont?.needsRecompile);
        if (this._editingCompileRunnerState.lastSkippedNotReady) {
            // Worker was not ready for this compile; keep needsRecompile set
            // so the auto-compile loop retries once the worker becomes ready
            // instead of leaving a stale font on screen.
            return false;
        }
        // After compilation, check if data changed during the compilation
        if (
            this.currentFont.compileRequestVersion !==
            startCompileRequestVersion
        ) {
            // Another compile request arrived while this compile was in flight.
            // Keep the compile flag enabled so the auto-compile loop produces
            // a fresh result, even when the new request did not mutate font data.
            console.log(
                `[FontManager] Compile request changed during compilation (data v${startChangeVersion} → v${this.currentFont.documentState.changeVersion}, compile v${startCompileRequestVersion} → v${this.currentFont.compileRequestVersion}), marking for recompile...`
            );
            return true; // Indicates recompilation needed
        } else {
            // No changes occurred during compilation, safe to clear compile flag
            this.currentFont.needsRecompile = false;
            if (this.lastAppliedEditingRevision < startCompileRequestVersion)
                recordCollabTrace('editing-compile-without-result', [], {
                    revision: startCompileRequestVersion,
                    applied: this.lastAppliedEditingRevision,
                    source: changeSource
                });
            window.autoCompileManager?.notifyCompileSucceeded?.();
            return false; // No recompilation needed
        }
    }
    /**
     * Save editing font to file system
     */
    saveEditingFontToFileSystem() {
        if (!APP_SETTINGS.FONT_MANAGER?.SAVE_DEBUG_FONTS) {
            return; // Feature disabled in settings
        }
        if (!this.editingFont) return;
        window.uploadFiles(
            [
                new File(
                    [this.editingFont as Uint8Array<ArrayBuffer>],
                    '_debug_editing_font.ttf',
                    { type: 'font/ttf' }
                )
            ],
            {
                directory: '/user',
                pluginId: 'memory'
            }
        );
    }
    /**
     * Ensure a full editing font (with features/kerning) has been compiled.
     * Call this before axis slider changes or drawing switches that depend
     * on correct HarfBuzz positioning.
     * Returns a promise that resolves when the full compile is ready.
     */
    async ensureFullEditingCompile(timeoutMs: number = 4000): Promise<void> {
        if (this.lastCompilationMode === 'full' || !this.currentFont) {
            return; // Already have a full compile, or no font is loaded
        }
        console.log(
            '[FontManager] Forcing full compile before axis/drawing change'
        );
        const compileContext = {
            changeSource: this.lastChangeSource,
            editType: null,
            dataFreshnessMode: null
        };
        this.setEditingCompileContext(
            compileContext.changeSource,
            compileContext.editType
        );
        this.currentFont.requestRecompileWithoutDataChange({
            compileContext
        });
        const targetRevision = Number(this.currentFont.compileRequestVersion);
        // Attach the listener before scheduling so a synchronous/microtask
        // compile completion cannot be missed.
        const waitForFullCompile = new Promise<void>((resolve) => {
            let settled = false;
            let timeoutId: number | null = null;
            const finish = () => {
                if (settled) return;
                settled = true;
                if (timeoutId !== null) {
                    window.clearTimeout(timeoutId);
                    timeoutId = null;
                }
                window.removeEventListener('editingFontCompiled', handler);
                resolve();
            };
            const handler = (event: Event) => {
                const detail = (event as CustomEvent).detail;
                const fontRevision = Number(detail?.fontRevisionKey);
                if (
                    detail?.compilationMode === 'full' &&
                    (!Number.isFinite(targetRevision) ||
                        (Number.isFinite(fontRevision) &&
                            fontRevision >= targetRevision))
                )
                    finish();
            };
            window.addEventListener('editingFontCompiled', handler);
            timeoutId = window.setTimeout(() => {
                console.warn(
                    `[FontManager] Timed out waiting for full editing compile (target revision ${targetRevision})`
                );
                finish();
            }, timeoutMs);
        });
        window.autoCompileManager?.checkAndSchedule?.();
        await waitForFullCompile;
    }
    private syncBabelfontJsonFromCurrentModel(): boolean {
        const currentFont = this.currentFont;
        if (!currentFont) return false;
        try {
            currentFont.syncJsonFromModel();
            window.currentFontModel = currentFont.fontModel;
            return true;
        } catch (error) {
            console.error(
                '[FontManager] Error syncing babelfont JSON from model:',
                error
            );
            throw error;
        }
    }
    /**
     * Get the glyph order (array of glyph names) from the source font
     */
    getGlyphOrder() {
        // Return cached glyph order if available
        if (this.glyphOrderCache) return this.glyphOrderCache;
        // Extract from compiled editing font using WASM
        if (this.editingFont) {
            try {
                const tr = window.glyphCanvas?.textRunEditor;
                const fastOrder =
                    tr && tr.fontBlob === this.editingFont
                        ? tr.hbFont?.glyphOrder?.()
                        : null;
                const glyphOrder =
                    fastOrder ?? get_glyph_order(this.editingFont);
                // Cache the result
                this.glyphOrderCache = glyphOrder;
                return glyphOrder;
            } catch (error) {
                console.error(
                    '[FontManager]',
                    'Failed to extract glyph order from editing font:',
                    error
                );
            }
        }
        const modelGlyphOrder =
            this.currentFont?.fontModel?.glyphs
                ?.map((glyph) => glyph?.name)
                .filter((name): name is string => !!name) || [];
        if (modelGlyphOrder.length > 0) {
            this.glyphOrderCache = modelGlyphOrder;
            return modelGlyphOrder;
        }
        return [];
    }
    /**
     * Get glyph name by GID from source font
     */
    getGlyphName(gid: number): string {
        const glyphOrder = this.getGlyphOrder();
        if (gid >= 0 && gid < glyphOrder.length) return glyphOrder[gid];
        return `GID${gid}`;
    }
    /**
     * Check if fonts are ready
     */
    isReady() {
        return this.editingFont !== null;
    }
    private _glyphByNameCache: {
        glyphsRef: Babelfont.Glyph[];
        length: number;
        byName: Map<string, Babelfont.Glyph>;
    } | null = null;
    getGlyph(glyphName: string): Babelfont.Glyph | null {
        // Get glyph data for a specific glyph name in O(1) via RustDoc index or a self-validating JS index.
        if (typeof glyphName !== 'string' || !glyphName || !this.currentFont)
            return null;
        const glyphs: Babelfont.Glyph[] | undefined =
            this.currentFont.babelfontData?.glyphs;
        if (!glyphs) return null;
        const docHandle = getRustDocHandle(glyphs);
        if (docHandle !== null) {
            const idx = getRustDocBackend().doc_glyph_index_by_name(
                docHandle,
                glyphName
            );
            return idx >= 0 ? (glyphs[idx] ?? null) : null;
        }
        let cache = this._glyphByNameCache;
        if (
            !cache ||
            cache.glyphsRef !== glyphs ||
            cache.length !== glyphs.length
        ) {
            const byName = new Map<string, Babelfont.Glyph>();
            for (let i = 0; i < glyphs.length; i += 1) {
                const entry = glyphs[i];
                if (entry?.name && !byName.has(entry.name))
                    byName.set(entry.name, entry);
            }
            cache = { glyphsRef: glyphs, length: glyphs.length, byName };
            this._glyphByNameCache = cache;
        }
        const cached = cache.byName.get(glyphName);
        if (cached && cached.name === glyphName) return cached;
        // In-place rename can mutate `glyph.name` without changing array ref/length.
        const live = glyphs.find((g) => g?.name === glyphName) ?? null;
        if (cached !== undefined || live !== null)
            this._glyphByNameCache = null;
        return live;
    }
    private serializeDrawingForStorage(
        glyphName: string,
        drawingId: string,
        drawingData: Babelfont.Layer,
        options?: {
            authoritativeOptionalDrawingFields?: Array<
                'anchors' | 'guides' | 'format_specific'
            >;
        }
    ): Babelfont.Layer | null {
        const hasOwnKeys = (value: unknown): value is Record<string, unknown> =>
            !!value &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            Object.keys(value).length > 0;
        const copyPersistedDrawingFields = (value: Record<string, unknown>) => {
            const {
                anchors: _anchors,
                guides: _guides,
                format_specific: _formatSpecific,
                offset: _offset,
                ...persistedFields
            } = omitRestingDrawingRuntimeKeys(value);
            return persistedFields;
        };
        const cleanShapeForSaving = (shape: Babelfont.Shape): any => {
            return toRestingShapeJson(shape, {
                allowWrapped: true,
                strict: true,
                context: 'drawing storage serialization'
            });
        };
        const originalDrawing = this.getGlyph(glyphName)?.layers?.find(
            (entry: any) => entry.id === drawingId
        );
        if (!originalDrawing && !drawingData) return null;
        const authoritativeOptionalDrawingFields = new Set(
            options?.authoritativeOptionalDrawingFields
        );
        // This writes a whole drawing: its width and shapes come from the
        // drawing being written, never from the stored copy. A drawing
        // without them is refused rather than completed from storage.
        if (!drawingData) {
            throw new Error(
                `Couldn’t store drawing ${glyphName}/${drawingId}: no drawing was given.`
            );
        }
        const resolvedWidth = drawingData.width;
        assertFiniteDrawingWidth(resolvedWidth, {
            glyphName,
            layerId: drawingId,
            operation: 'serializeDrawingForStorage'
        });
        const rawOffset = drawingData.offset;
        if (
            rawOffset !== undefined &&
            (typeof rawOffset !== 'number' || !Number.isFinite(rawOffset))
        ) {
            throw new Error(
                `Couldn’t store drawing ${glyphName}/${drawingId}: offset must be a finite number.`
            );
        }
        const resolvedOffset =
            typeof rawOffset === 'number' && rawOffset !== 0 ? rawOffset : 0;
        if (!Array.isArray(drawingData.shapes)) {
            throw new Error(
                `Couldn’t store drawing ${glyphName}/${drawingId}: it has no shapes list, and a whole drawing must carry its shapes.`
            );
        }
        const storedShapes = drawingData.shapes.map(cleanShapeForSaving);
        const cleanAnchors =
            Array.isArray(drawingData.anchors) &&
            (drawingData.anchors.length > 0 ||
                Array.isArray(originalDrawing?.anchors) ||
                authoritativeOptionalDrawingFields.has('anchors'))
                ? withStoredIdentity(
                      drawingData.anchors,
                      originalDrawing?.anchors
                  ).map((anchor) => {
                      const { format_specific, ...persistedAnchor } = anchor;
                      return {
                          ...persistedAnchor,
                          name: anchor.name,
                          x: anchor.x,
                          y: anchor.y,
                          ...(hasOwnKeys(format_specific) && {
                              format_specific
                          })
                      };
                  })
                : originalDrawing?.anchors;
        const cleanGuides =
            Array.isArray(drawingData.guides) &&
            (drawingData.guides.length > 0 ||
                Array.isArray(originalDrawing?.guides) ||
                authoritativeOptionalDrawingFields.has('guides'))
                ? withStoredIdentity(
                      drawingData.guides,
                      originalDrawing?.guides
                  ).map((guide) => {
                      const { format_specific, ...persistedGuide } = guide;
                      return {
                          ...persistedGuide,
                          pos: {
                              ...guide.pos,
                              x: guide.pos.x,
                              y: guide.pos.y,
                              angle: guide.pos.angle
                          },
                          name: guide.name,
                          ...(hasOwnKeys(format_specific) && {
                              format_specific
                          })
                      };
                  })
                : originalDrawing?.guides;
        const formatSpecific =
            hasOwnKeys(drawingData.format_specific) ||
            authoritativeOptionalDrawingFields.has('format_specific')
                ? drawingData.format_specific
                : hasOwnKeys(originalDrawing?.format_specific)
                  ? originalDrawing?.format_specific
                  : undefined;
        const drawingName = drawingData.name ?? originalDrawing?.name;
        return toRestingDrawingJson(
            {
                ...(originalDrawing
                    ? copyPersistedDrawingFields(originalDrawing as any)
                    : {}),
                ...copyPersistedDrawingFields(drawingData as any),
                width: resolvedWidth,
                ...(resolvedOffset !== 0 && { offset: resolvedOffset }),
                ...(drawingData.height !== undefined && {
                    height: drawingData.height
                }),
                ...(drawingData.vertWidth !== undefined && {
                    vertWidth: drawingData.vertWidth
                }),
                ...(drawingName !== undefined && { name: drawingName }),
                id: drawingId,
                master: originalDrawing?.master ?? drawingData.master,
                shapes: storedShapes,
                ...(cleanAnchors && { anchors: cleanAnchors }),
                ...(cleanGuides && { guides: cleanGuides }),
                ...((drawingData.color ?? originalDrawing?.color) && {
                    color: drawingData.color ?? originalDrawing?.color
                }),
                ...(drawingData.layer_index !== undefined && {
                    layer_index: drawingData.layer_index
                }),
                ...(drawingData.is_background !== undefined
                    ? { is_background: drawingData.is_background }
                    : originalDrawing?.is_background === true
                      ? { is_background: true }
                      : {}),
                ...((drawingData.background_layer_id ??
                    originalDrawing?.background_layer_id) && {
                    background_layer_id:
                        drawingData.background_layer_id ??
                        originalDrawing?.background_layer_id
                }),
                ...((drawingData.location ?? originalDrawing?.location) && {
                    location: {
                        ...(drawingData.location ?? originalDrawing?.location)
                    }
                }),
                ...(formatSpecific && {
                    format_specific: formatSpecific
                }),
                ...((drawingData as any).master && {
                    master: (drawingData as any).master
                })
            },
            {
                existing: originalDrawing ?? undefined,
                mode: 'replace',
                allowWrapped: true,
                context: 'drawing storage serialization'
            }
        ) as unknown as Babelfont.Layer;
    }
    private findStoredDrawingSlot(
        glyphName: string,
        drawingId: string
    ): { layers: Babelfont.Layer[]; index: number } | null {
        const layers = this.getGlyph(glyphName)?.layers;
        if (!layers) return null;
        const index = layers.findIndex((drawing) => drawing.id === drawingId);
        return index === -1 ? null : { layers, index };
    }
    private updateStoredDrawingData(
        glyphName: string,
        drawingId: string,
        drawingData: Babelfont.Layer
    ): boolean {
        const slot = this.findStoredDrawingSlot(glyphName, drawingId);
        if (!slot) return false;
        slot.layers[slot.index] = drawingData;
        return true;
    }
    syncDrawingFromModelToStorage(
        glyphName: string,
        drawingId: string
    ): boolean {
        const glyph = this.currentFont?.fontModel?.findGlyph(glyphName);
        const drawing = glyph?.findDrawingById(drawingId);
        if (!drawing) return false;
        const serializedDrawing = this.serializeDrawingForStorage(
            glyphName,
            drawingId,
            drawing.toJSON(),
            undefined
        );
        return (
            !!serializedDrawing &&
            this.updateStoredDrawingData(
                glyphName,
                drawingId,
                serializedDrawing
            )
        );
    }
    removeStoredDrawingData(glyphName: string, drawingId: string): boolean {
        const slot = this.findStoredDrawingSlot(glyphName, drawingId);
        if (!slot) return false;
        slot.layers.splice(slot.index, 1);
        return true;
    }
    private getWorkerDrawingFingerprintKey(
        glyphName: string,
        drawingId: string
    ): string {
        return `${glyphName}::${drawingId}`;
    }
    /** Build a full binary Yjs snapshot from the current in-memory font data for worker refreshes. */
    private buildWorkerYjsStateFromCurrentFont(): Uint8Array | null {
        const bridge = window.patchSyncEngine;
        if (bridge?.fontMap && typeof bridge.encodeBridgeState === 'function')
            return bridge.encodeBridgeState();
        const currentFont = this.currentFont;
        const currentFontData = currentFont?.babelfontData;
        if (
            (!currentFontData || typeof currentFontData !== 'object') &&
            !currentFont?.babelfontJson
        )
            return null;
        const parsed = currentFontData
            ? (snapshotRustDocProxy(currentFontData) as Record<string, unknown>)
            : (JSON.parse(currentFont.babelfontJson) as Record<
                  string,
                  unknown
              >);
        const yDoc = new Y.Doc();
        try {
            jsonToYDoc(parsed, yDoc.getMap('font'));
            return Y.encodeStateAsUpdate(yDoc);
        } finally {
            yDoc.destroy();
        }
    }
    /** Public accessor so window-sync can build a Rust-compatible seed state. */
    buildWorkerSeedYjsState(): Uint8Array | null {
        return this.buildWorkerYjsStateFromCurrentFont();
    }
    buildWorkerSeedDocumentSet(options?: { copyBytes?: boolean }): Array<{
        documentId: string;
        bytes: Uint8Array;
    }> | null {
        const bridge = window.patchSyncEngine as
            | (typeof window.patchSyncEngine & {
                  encodeDocumentSet?: (options?: {
                      excludeGlyphIds?: ReadonlySet<string>;
                      copyBytes?: boolean;
                  }) => Array<{
                      documentId: string;
                      bytes: Uint8Array;
                  }>;
                  getFontJsonSnapshot?: () => Record<string, unknown> | null;
              })
            | undefined;
        const fontJson = bridge?.getFontJsonSnapshot?.() ?? null;
        const catalog = fontJson ? catalogFromCoreJson(fontJson) : null;
        let excludeGlyphIds: Set<string> | undefined;
        if (catalog?.glyphCatalog) {
            for (const [glyphId, entry] of Object.entries(
                catalog.glyphCatalog
            )) {
                if (entry?.deleted === true)
                    (excludeGlyphIds ??= new Set()).add(glyphId);
            }
        }
        const encodeOptions: {
            excludeGlyphIds?: ReadonlySet<string>;
            copyBytes?: boolean;
        } = {};
        if (excludeGlyphIds) encodeOptions.excludeGlyphIds = excludeGlyphIds;
        if (options?.copyBytes === false) encodeOptions.copyBytes = false;
        const shards = bridge?.encodeDocumentSet?.(
            Object.keys(encodeOptions).length > 0 ? encodeOptions : undefined
        );
        if (!shards?.length) return null;
        if (!fontJson) return shards;
        const glyphs = Array.isArray(fontJson.glyphs) ? fontJson.glyphs : null;
        let liveGlyphIds: Set<string> | null = null;
        if (glyphs && glyphs.length > 0) {
            const ids = new Set<string>();
            let allHaveIds = true;
            for (const entry of glyphs) {
                const id =
                    entry &&
                    typeof entry === 'object' &&
                    typeof (entry as { id?: unknown }).id === 'string'
                        ? (entry as { id: string }).id
                        : '';
                if (!id) {
                    allHaveIds = false;
                    break;
                }
                ids.add(id);
            }
            if (allHaveIds) liveGlyphIds = ids;
        }
        if (!catalog && !liveGlyphIds) return shards;
        // Omit glyph shards that are already tombstoned in the catalog or
        // absent from the live font snapshot (e.g. a remote glyph delete whose
        // font-core/catalog update landed ahead of the glyph shard's catch-up).
        return shards.filter((shard) => {
            if (!shard.documentId.startsWith('glyph:')) return true;
            const glyphId = shard.documentId.slice('glyph:'.length);
            if (catalog?.glyphCatalog?.[glyphId]?.deleted === true)
                return false;
            if (liveGlyphIds && !liveGlyphIds.has(glyphId)) return false;
            return true;
        });
    }
    /**
     * Build a Yjs binary state from a raw babelfont JSON string, without
     * touching the current font or any bridge. Used to seed the worker's
     * Y.Doc with the empty font before the normal pipeline runs.
     */
    /** Discard JS fingerprint/epoch state that must stay coherent with the worker document. */
    private invalidateWorkerCacheMirror(reason = 'invalidated'): void {
        this.quarantineWorkerMirror(reason);
    }
    private readBridgeDrawingYValue(
        glyphName: string,
        drawingId: string
    ): unknown {
        const bridge = window.patchSyncEngine as
            | (typeof window.patchSyncEngine & {
                  getAwakeDrawingYValue?: (
                      glyphName: string,
                      drawingId: string
                  ) => unknown;
                  getYValue?: (path: Array<string | number>) => unknown;
                  isGlyphDocAwake?: (glyphName: string) => boolean;
              })
            | undefined;
        if (!bridge?.fontMap) return undefined;
        if (typeof bridge.getAwakeDrawingYValue === 'function')
            return bridge.getAwakeDrawingYValue(glyphName, drawingId);
        if (typeof bridge.getYValue === 'function') {
            if (
                typeof bridge.isGlyphDocAwake === 'function' &&
                !bridge.isGlyphDocAwake(glyphName)
            )
                return undefined;
            return bridge.getYValue(['glyphs', glyphName, 'layers', drawingId]);
        }
        return getYPath(bridge.fontMap, [
            'glyphs',
            glyphName,
            'layers',
            drawingId
        ]);
    }
    private workerDrawingTargetsAreResting(
        drawingTargets: WorkerReplayTarget[]
    ): boolean {
        if (!drawingTargets.length) return true;
        if (!window.patchSyncEngine?.fontMap) return true;
        for (const target of drawingTargets) {
            if (!target?.glyphName || !target?.layerId) continue;
            const drawingValue = this.readBridgeDrawingYValue(
                target.glyphName,
                target.layerId
            );
            if (drawingValue === undefined || drawingValue === null) continue;
            // The check doesn’t look at `format_specific`, which can be megabytes.
            const drawingJson =
                drawingValue instanceof Y.Map
                    ? fromYDrawingWithoutFormatSpecific(
                          drawingValue,
                          fromYDrawing
                      )
                    : fromYDrawing(drawingValue);
            if (
                !drawingJson ||
                typeof drawingJson !== 'object' ||
                Array.isArray(drawingJson)
            )
                continue;
            const violation = describeRestingDrawingViolation(
                omitRestingDrawingRuntimeKeys(
                    drawingJson as Record<string, unknown>
                )
            );
            if (violation) {
                console.error(
                    `[FontManager] Resting-drawing preflight failed for ${target.glyphName}/${target.layerId}: ${violation}`
                );
                return false;
            }
        }
        return true;
    }
    private async sendWorkerYjsUpdate(
        update: Uint8Array,
        changedGlyphs: string[],
        invalidateLayoutClosure: boolean,
        nonGlyphChangeHints: string[] = [],
        drawingTargets: WorkerReplayTarget[] = [],
        glyphRenames: Array<{ oldName: string; newName: string }> = [],
        documentId?: string,
        skipRestingCheck: boolean = false,
        glyphTopologyOnly: boolean = false
    ): Promise<boolean> {
        const isSupersededSession = this.createSessionFence();
        const canRunSynchronously =
            this._nonPipelineableWorkerCacheUpdates === 0 &&
            this._workerPreviewSendInFlight === 0 &&
            this._workerMirrorState.kind === 'synced' &&
            fontCompilation?.isSharedMemoryUnifiedMode?.() === true &&
            (fontCompilation?.isWorkerDocReadySynchronously?.() === true ||
                fontCompilation?.canPipelineBehindPostedSyncSharedFont?.() ===
                    true);
        const runSend = async (): Promise<boolean> => {
            if (isSupersededSession() || !fontCompilation) return false;
            // Bridge initialization starts the authoritative worker seed
            // asynchronously. A commit can arrive while that seed is in
            // flight; queue its incremental delta behind the seed rather than
            // dropping it before Rust has a compatible Y.Doc. Skip awaiting
            // on the PM-53 shared-memory synchronous fast path so publish +
            // postMessage('syncSharedFont') fire synchronously.
            if (!canRunSynchronously) {
                await fontCompilation.awaitWorkerDocumentSync();
            }
            if (isSupersededSession() || !fontCompilation?.isInitialized)
                return false;
            // A document the worker lost an update for stays refused: its
            // later updates would build on the gap.
            const workerDocumentId = documentId ?? 'font-core';
            if (this._workerMirrorState.kind === 'broken') {
                const brokenError =
                    this._workerMirrorState.errors.get(workerDocumentId);
                if (brokenError) throw brokenError;
            }
            // Quarantine is an exceptional failure state (e.g. a prior
            // applyYjsUpdate throw). Re-seed from the authoritative bridge
            // once so later incremental edits are not stuck forever; this is
            // the same recovery class as cloud reconnect rebaseline. A
            // terminal document error is never reseeded (see
            // recoverWorkerCacheFromAuthoritativeState).
            if (this._workerMirrorState.kind === 'quarantined') {
                const recovered =
                    await this.recoverWorkerCacheFromAuthoritativeState(
                        'sendWorkerYjsUpdate while quarantined'
                    );
                if (
                    isSupersededSession() ||
                    !recovered ||
                    this.workerMirrorState.kind !== 'synced'
                )
                    return false;
            }
            const hasRefreshMetadata =
                changedGlyphs.length > 0 ||
                nonGlyphChangeHints.length > 0 ||
                drawingTargets.length > 0 ||
                glyphRenames.length > 0;
            if (
                documentId === FONT_DEPS_DOCUMENT_ID ||
                (documentId && catalogBucketOfDocument(documentId) !== null)
            ) {
                // The worker keeps no copy of these documents, so there is
                // nothing to keep in step and no gap to leave.
                return true;
            }
            if (!hasRefreshMetadata && update.length > 0) {
                // Skipping it would leave a gap in the worker's copy that
                // every later update of this document trips on. Keys no
                // compile cache reads arrive marked `cache-neutral`.
                throw new Error(
                    `Refusing to send an undescribed update for ${documentId ?? 'font-core'} to the compile worker.`
                );
            }
            const updateToSend =
                update.length > 0
                    ? update
                    : hasRefreshMetadata
                      ? NO_OP_YJS_UPDATE
                      : update;
            if (!updateToSend.length) return true;
            const normalizedDrawingTargets =
                normalizeWorkerReplayTargets(drawingTargets);
            // CT-31: In shared-memory unified mode, local commits were just
            // validated by _assertDrawingInvariants; skip the redundant
            // fromYDrawing resting-JSON re-read. Keep it for remote updates.
            const skipRestingValidation =
                skipRestingCheck &&
                fontCompilation.isSharedMemoryUnifiedMode?.() === true;
            if (
                !skipRestingValidation &&
                !this.workerDrawingTargetsAreResting(normalizedDrawingTargets)
            ) {
                console.error(
                    '[FontManager] Refusing applyYjsUpdate; JS Y.Doc drawing is not resting JSON',
                    { changedGlyphs, layerTargets: normalizedDrawingTargets }
                );
                return false;
            }
            // In shared-memory unified 1-copy mode, main thread DOC_STORE and
            // fontc-worker share the exact same Arc<babelfont::Glyph> instances
            // via SHARED_ACTIVE_FONT. Publish the updated Arc pointer (~2 µs)
            // and notify the worker to invalidate derived caches — zero Yjs
            // decoding and zero duplicate FONT_CACHE/Y_DOC on the worker.
            if (fontCompilation.isSharedMemoryUnifiedMode?.()) {
                if (
                    (typeof documentId === 'string' &&
                        documentId.startsWith('catalog:')) ||
                    (changedGlyphs.length === 0 &&
                        glyphRenames.length === 0 &&
                        !invalidateLayoutClosure &&
                        nonGlyphChangeHints.length > 0 &&
                        nonGlyphChangeHints.every((h) => h === 'cache-neutral'))
                )
                    return !isSupersededSession();
                const isGlyphOrderOnlyBatch =
                    changedGlyphs.length > 0 &&
                    glyphRenames.length === 0 &&
                    !invalidateLayoutClosure &&
                    (glyphTopologyOnly || nonGlyphChangeHints.length > 0) &&
                    nonGlyphChangeHints.every(
                        (h) =>
                            h === 'top-level:glyphOrder' ||
                            h === 'top-level:glyphCatalog' ||
                            h === 'cache-neutral'
                    );
                // PM-346: Decouple `invalidateLayoutClosure` from `metaChanged`
                // on pure glyph-only batches (e.g. component-swap) so we still
                // forward `invalidateLayoutClosure` to `syncSharedFont` without
                // nuking GSUB_CLOSURE_GRAPH_CACHE or doing a full meta publish.
                const isPureGlyphOnlyBatch =
                    changedGlyphs.length > 0 &&
                    glyphRenames.length === 0 &&
                    nonGlyphChangeHints.every((h) => h === 'cache-neutral') &&
                    typeof documentId === 'string' &&
                    documentId.startsWith('glyph:');
                const metaChanged =
                    !isGlyphOrderOnlyBatch &&
                    !isPureGlyphOnlyBatch &&
                    (invalidateLayoutClosure ||
                        nonGlyphChangeHints.some(
                            (h) => h !== 'cache-neutral'
                        ) ||
                        glyphRenames.length > 0 ||
                        !documentId ||
                        !documentId.startsWith('glyph:'));
                // CW-163 / PM-159: Kerning & kerning-group edits can shift
                // auto-aligned ligature widths/positions (e.g. a_o), so evict
                // only ligature outlines while keeping simple glyph outlines
                // warm. Feature-code / cache-neutral meta edits preserve all
                // compiled outlines.
                const isKerningHint = (h: string): boolean =>
                    h === 'kerning' ||
                    h === 'kerning-value' ||
                    h === 'kerning-groups';
                const isOutlinePreservingHint = (h: string): boolean =>
                    isKerningHint(h) ||
                    h === 'feature-code' ||
                    h === 'cache-neutral' ||
                    h === 'top-level:names' ||
                    h === 'top-level:instances' ||
                    h === 'top-level:version' ||
                    h === 'top-level:date' ||
                    h === 'top-level:note' ||
                    h === 'top-level:custom_ot_values' ||
                    h === 'top-level:glyphOrder';
                const allHintsOutlinePreserving =
                    metaChanged &&
                    glyphRenames.length === 0 &&
                    nonGlyphChangeHints.length > 0 &&
                    nonGlyphChangeHints.every(isOutlinePreservingHint);
                const clearLigatureOutlinesOnly =
                    allHintsOutlinePreserving &&
                    nonGlyphChangeHints.some(isKerningHint);
                const preserveSimpleOutlines =
                    allHintsOutlinePreserving ||
                    (metaChanged &&
                        glyphRenames.length === 0 &&
                        nonGlyphChangeHints.length === 0 &&
                        changedGlyphs.length > 0);
                const synced = await fontCompilation.syncSharedFont({
                    changedGlyphs,
                    metaChanged,
                    invalidateLayoutClosure,
                    clearOutlines: !preserveSimpleOutlines,
                    ...(clearLigatureOutlinesOnly
                        ? { clearLigatureOutlinesOnly: true }
                        : undefined),
                    ...(glyphTopologyOnly
                        ? { glyphTopologyOnly: true }
                        : undefined),
                    mergeIntoExisting: this.isLocalSparseFont?.() === true
                });
                if (synced) return !isSupersededSession();
            }
            // A glyph delete empties the glyph's map. The worker must still
            // see that packet: it drops the emptied glyph, and a later packet
            // of the same document (an undo of the delete) builds on it.
            try {
                // A glyph document the worker does not hold yet (a new
                // glyph, or one loaded since the seed) gets its whole state
                // first; the worker refuses an update for it otherwise.
                await fontCompilation.ensureWorkerHoldsDocument(documentId);
                if (isSupersededSession()) return false;
                const response = await fontCompilation.sendMessage({
                    type: 'applyYjsUpdate',
                    update: updateToSend,
                    changedGlyphs,
                    nonGlyphChangeHints,
                    ...(normalizedDrawingTargets.length
                        ? { layerTargets: normalizedDrawingTargets }
                        : undefined),
                    ...(glyphRenames.length ? { glyphRenames } : undefined),
                    invalidateLayoutClosure,
                    documentId
                });
                if (isSupersededSession()) return false;
                // Keep incremental worker updates strictly serialized.
                // Overlapping applyYjsUpdate calls can otherwise race the
                // worker-side Y.Doc/cache state during rapid GUI edits.
                if (response?.skipped === 'ydoc_not_initialized') {
                    this.invalidateWorkerCacheMirror();
                    console.warn(
                        '[FontManager] Worker Y.Doc was not initialized for incremental Yjs update',
                        {
                            changedGlyphs,
                            invalidateLayoutClosure
                        }
                    );
                    return this.recoverWorkerCacheFromAuthoritativeState(
                        'applyYjsUpdate skipped; worker Y.Doc missing'
                    );
                }
                if (response?.skipped === 'catalog_document') {
                    // The worker compiles nothing from the catalog rooms
                    // (glyph names come from glyph documents), so skipping
                    // one leaves its cache as coherent as it was.
                    return true;
                }
                const workerCacheStatus = response?.workerCacheStatus;
                if (
                    !workerCacheStatus ||
                    workerCacheStatus.coherent !== true ||
                    !Number.isFinite(workerCacheStatus.documentEpoch)
                ) {
                    this.invalidateWorkerCacheMirror();
                    console.warn(
                        '[FontManager] Worker Yjs update completed without a coherent cache acknowledgement',
                        {
                            changedGlyphs,
                            invalidateLayoutClosure,
                            workerCacheStatus
                        }
                    );
                    return false;
                }
                if (this._workerMirrorState.kind === 'synced') {
                    this._workerMirrorState.documentEpoch =
                        workerCacheStatus.documentEpoch;
                    if (Number.isFinite(workerCacheStatus.filterEpoch)) {
                        this._workerMirrorState.filterEpoch =
                            workerCacheStatus.filterEpoch;
                    }
                    if (Number.isFinite(workerCacheStatus.fontCacheEpoch)) {
                        this._workerMirrorState.fontCacheEpoch =
                            workerCacheStatus.fontCacheEpoch;
                    }
                }
                return true;
            } catch (error) {
                if (isSupersededSession()) return false;
                if (isTerminalWorkerDocumentError(error)) {
                    // The worker's copy lost an update or is broken. Mark the
                    // document broken and surface the error; nothing retries
                    // or reseeds it.
                    const failure = markTerminalWorkerDocumentError(
                        error,
                        workerDocumentId
                    );
                    this.markWorkerDocumentBroken(
                        terminalWorkerErrorDocumentId(
                            failure,
                            workerDocumentId
                        ),
                        failure
                    );
                    console.error(
                        '[FontManager] The compile worker refused a Yjs update; the document is broken:',
                        { documentId: workerDocumentId, changedGlyphs },
                        failure
                    );
                    throw failure;
                }
                this.invalidateWorkerCacheMirror(
                    'sendWorkerYjsUpdate threw error'
                );
                console.error(
                    '[FontManager] Failed to send worker Yjs update:',
                    {
                        changedGlyphs,
                        invalidateLayoutClosure
                    },
                    error
                );
                throw error;
            }
        };
        this._workerYjsSendInFlight += 1;
        const queuedSend = (
            canRunSynchronously
                ? runSend()
                : this.workerYjsSendQueue
                      .catch(() => undefined)
                      .then(async () => {
                          await this.workerPreviewSendQueue.catch(
                              () => undefined
                          );
                          return runSend();
                      })
        ).finally(() => {
            this._workerYjsSendInFlight = Math.max(
                0,
                this._workerYjsSendInFlight - 1
            );
        });
        this.workerYjsSendQueue = canRunSynchronously
            ? Promise.all([
                  this.workerYjsSendQueue.catch(() => undefined),
                  queuedSend.catch(() => undefined)
              ]).then(() => undefined)
            : queuedSend.catch(() => undefined);
        return queuedSend;
    }
    /**
     * Replace the editing worker's Y.Doc set with the bridge's, in order
     * after any incremental packets already queued.
     */
    reseedWorkerFromBridge(reason: string): Promise<boolean> {
        const isSupersededSession = this.createSessionFence();
        this.clearPreviewOverlays();
        window.fullFontCompilation?.resetWorkerDocumentTracking?.();
        this._workerYjsSendInFlight += 1;
        const queuedReseed = this.workerYjsSendQueue
            .catch(() => undefined)
            .then(async () => {
                await this.workerPreviewSendQueue.catch(() => undefined);
                if (isSupersededSession()) return false;
                // A failed sync is what a reseed repairs: wait for it to
                // settle, not to succeed.
                await fontCompilation
                    ?.awaitWorkerDocumentSync()
                    .catch(() => undefined);
                if (isSupersededSession()) return false;
                this.clearPreviewOverlays();
                return this.recoverWorkerCacheFromAuthoritativeState(reason, {
                    quiet: true
                });
            })
            .finally(() => {
                this._workerYjsSendInFlight = Math.max(
                    0,
                    this._workerYjsSendInFlight - 1
                );
            });
        this.workerYjsSendQueue = queuedReseed.catch(() => undefined);
        this.trackWorkerCacheUpdate(queuedReseed);
        return queuedReseed;
    }
    canPipelineBehindSyncSharedFont(): boolean {
        return (
            this._nonPipelineableWorkerCacheUpdates === 0 &&
            this._workerPreviewSendInFlight === 0 &&
            (fontCompilation?.canPipelineBehindPostedSyncSharedFont?.() ===
                true ||
                fontCompilation?.isWorkerDocReadySynchronously?.() === true)
        );
    }
    private trackWorkerCacheUpdate(
        work: Promise<unknown>,
        options?: { isPostedSyncSharedFont?: boolean }
    ): Promise<void> {
        const isPipelineable = options?.isPostedSyncSharedFont === true;
        if (!isPipelineable) this._nonPipelineableWorkerCacheUpdates += 1;
        const previous = this.workerCacheUpdatePromise;
        const tracked = (
            previous ? previous.catch(() => undefined).then(() => work) : work
        ).then(() => undefined);
        this.workerCacheUpdatePromise = tracked;
        // The failure reaches the caller through `work`; this bookkeeping chain
        // only clears the tail slot when no newer update has chained behind it.
        void tracked
            .finally(() => {
                if (!isPipelineable) {
                    this._nonPipelineableWorkerCacheUpdates = Math.max(
                        0,
                        this._nonPipelineableWorkerCacheUpdates - 1
                    );
                }
                if (this.workerCacheUpdatePromise === tracked)
                    this.workerCacheUpdatePromise = null;
            })
            .catch(() => undefined);
        return tracked;
    }
    private createSessionFence(): () => boolean {
        const startSessionEpoch = this.fontSessionEpoch;
        const startedFont = this.currentFont;
        return () =>
            this.fontSessionEpoch !== startSessionEpoch ||
            this.currentFont !== startedFont;
    }
    private enqueueWorkerPreviewSend<T>(
        runSend: (isSupersededSession: () => boolean) => Promise<T>,
        supersededValue: T
    ): Promise<T> {
        const isSupersededSession = this.createSessionFence();
        this._workerPreviewSendInFlight += 1;
        const queuedSend = this.workerPreviewSendQueue
            .catch(() => undefined)
            .then(() =>
                isSupersededSession()
                    ? supersededValue
                    : runSend(isSupersededSession)
            )
            .finally(() => {
                this._workerPreviewSendInFlight = Math.max(
                    0,
                    this._workerPreviewSendInFlight - 1
                );
            });
        this.workerPreviewSendQueue = queuedSend.catch(() => undefined);
        return queuedSend;
    }
    private async sendWorkerPreviewDrawingOverlay(
        drawingUpdates: Array<{
            glyphName: string;
            layerId: string;
            layerData: Babelfont.Layer;
        }>,
        changedGlyphs: string[],
        invalidateLayoutClosure: boolean,
        nonGlyphChangeHints: string[] = [],
        drawingTargets: WorkerReplayTarget[] = [],
        shouldContinue?: () => boolean
    ): Promise<boolean> {
        const runSend = async (
            isSupersededSession: () => boolean
        ): Promise<boolean> => {
            if (
                !fontCompilation?.isInitialized ||
                (shouldContinue && !shouldContinue())
            )
                return false;
            if (!drawingUpdates.length) return true;
            try {
                const normalizedDrawingTargets =
                    normalizeWorkerReplayTargets(drawingTargets);
                const response = await fontCompilation.sendMessage({
                    type: 'applyPreviewDrawingOverlay',
                    layerUpdates: drawingUpdates,
                    changedGlyphs,
                    nonGlyphChangeHints,
                    ...(normalizedDrawingTargets.length
                        ? { layerTargets: normalizedDrawingTargets }
                        : undefined),
                    invalidateLayoutClosure
                });
                if (
                    isSupersededSession() ||
                    response?.success === false ||
                    response?.error
                )
                    return false;
                return true;
            } catch (error) {
                console.warn(
                    '[FontManager] Failed to send worker preview drawing overlay:',
                    {
                        changedGlyphs,
                        invalidateLayoutClosure
                    },
                    error
                );
                return false;
            }
        };
        return this.enqueueWorkerPreviewSend(runSend, false);
    }
    private async recoverWorkerCacheFromAuthoritativeState(
        reason: string,
        options?: { quiet?: boolean }
    ): Promise<boolean> {
        const isSupersededSession = this.createSessionFence();
        // A reseed would clear the worker's record of a document that lost
        // an update; that document stays broken until the font is opened
        // again.
        if (this._workerMirrorState.kind === 'broken') {
            for (const [documentId, error] of this._workerMirrorState.errors) {
                throw new Error(
                    `The compile worker is not reseeded (${reason}): document ${documentId} is broken. ${error.message}`
                );
            }
        }
        if (!fontCompilation) {
            this.quarantineWorkerMirror(reason);
            throw new Error(
                `Cannot rebuild the compile worker’s documents without the editor’s documents (${reason}).`
            );
        }
        const useSharedMemoryRecovery =
            fontCompilation.isSharedMemoryUnifiedMode?.() === true;
        const documentSet = useSharedMemoryRecovery
            ? null
            : window.patchSyncEngine?.encodeDocumentSet?.();
        const bridgeState =
            useSharedMemoryRecovery || documentSet?.length
                ? null
                : window.patchSyncEngine?.encodeBridgeState?.();
        if (
            !useSharedMemoryRecovery &&
            !documentSet?.length &&
            !bridgeState?.length
        ) {
            this.quarantineWorkerMirror(reason);
            throw new Error(
                `Cannot rebuild the compile worker’s documents without the editor’s documents (${reason}).`
            );
        }
        try {
            const recovery = useSharedMemoryRecovery
                ? fontCompilation.seedWorkerFromSharedMemory()
                : documentSet?.length
                  ? fontCompilation.seedWorkerDocumentSet(documentSet)
                  : fontCompilation.seedWorkerYDocFromState(
                        bridgeState as Uint8Array
                    );
            const { epoch: seedEpoch, replaceEpoch: seedReplaceEpoch } =
                fontCompilation.workerDocCacheState;
            await fontCompilation.trackWorkerDocumentSync(recovery);
            if (
                isSupersededSession() ||
                fontCompilation.workerDocCacheState.epoch !== seedEpoch ||
                fontCompilation.workerDocCacheState.replaceEpoch !==
                    seedReplaceEpoch
            )
                return false;
            this.acknowledgeWorkerBridgeReseed();
            if (!options?.quiet) {
                console.warn(
                    '[FontManager] Re-seeded worker cache from authoritative bridge state:',
                    reason
                );
            }
            return true;
        } catch (error) {
            if (isSupersededSession()) return false;
            console.error(
                '[FontManager] Failed to recover worker cache from bridge state:',
                reason,
                error
            );
            if (isTerminalWorkerDocumentError(error)) {
                const failure = markTerminalWorkerDocumentError(
                    error,
                    'font-core'
                );
                this.markWorkerDocumentBroken(
                    terminalWorkerErrorDocumentId(failure, 'font-core'),
                    failure
                );
                throw failure;
            }
            this.quarantineWorkerMirror(reason);
            throw error;
        }
    }
    /**
     * Mark the editing worker as aligned with the bridge after an explicit
     * bootstrap/rebaseline `seedYdoc`. Clears quarantine so later incremental
     * packets are not forced through a redundant recover. Refuses to clear a
     * terminal `broken` state (only opening a new font session resets it).
     */
    acknowledgeWorkerBridgeReseed(): void {
        if (this._workerMirrorState.kind === 'broken') {
            fontCompilation?.setWorkerCacheDocumentReady(false);
            return;
        }
        this.resetWorkerMirrorState();
        const cacheKind = fontCompilation?.workerDocCacheState?.kind;
        if (
            cacheKind !== 'unseeded' &&
            cacheKind !== 'seeding' &&
            cacheKind !== 'mutating'
        )
            fontCompilation?.setWorkerCacheDocumentReady(true);
    }
    async forwardWorkerYjsUpdate(
        update: Uint8Array,
        changedGlyphs: string[],
        options?: ForwardWorkerYjsUpdateOptions
    ): Promise<boolean> {
        // Keep JS-side fused preview staging in lockstep with Rust's
        // apply_yjs_update, which preserves preview overlays on cache-neutral
        // docs (`font-deps`, `glyph-catalog`) and preserves kerning previews
        // across non-kerning background updates (e.g. sparse glyph hydration).
        const isCacheNeutralDoc =
            options?.documentId === FONT_DEPS_DOCUMENT_ID ||
            options?.documentId === 'glyph-catalog' ||
            (typeof options?.documentId === 'string' &&
                catalogBucketOfDocument(options.documentId) !== null) ||
            (changedGlyphs.length === 0 &&
                !!options?.nonGlyphChangeHints?.length &&
                options.nonGlyphChangeHints.every(
                    (h) => h === 'cache-neutral'
                ));
        if (
            isCacheNeutralDoc &&
            fontCompilation?.isSharedMemoryUnifiedMode?.() === true &&
            this._workerMirrorState.kind === 'synced' &&
            !options?.glyphRenames?.length &&
            !options?.invalidateLayoutClosure
        )
            return true;
        if (!isCacheNeutralDoc) {
            const isKerningDoc =
                !options?.documentId ||
                options.documentId === 'font-core' ||
                options.documentId.startsWith('kerning:');
            const currentFused = this.getPendingFusedPreviewOverlay();
            const hasOnlyKerningPreview =
                !!currentFused?.kerningUpdates?.length &&
                !currentFused?.layerUpdates?.length &&
                !currentFused?.sharedPreviewTargets?.length;
            if (!hasOnlyKerningPreview || isKerningDoc) {
                this.clearPreviewOverlays();
            } else {
                this.clearStagedNonFusedPreviewOverlay();
            }
        }
        const postedSeqBefore =
            fontCompilation?.getSyncSharedFontPostedSeq?.() ?? 0;
        const forwardedUpdatePromise = this.forwardWorkerYjsUpdateInternal(
            update,
            changedGlyphs,
            options
        );
        const postedSeqAfter =
            fontCompilation?.getSyncSharedFontPostedSeq?.() ?? 0;
        const isPostedSyncSharedFont =
            postedSeqAfter > postedSeqBefore &&
            fontCompilation?.canPipelineBehindPostedSyncSharedFont?.() === true;
        this.trackWorkerCacheUpdate(forwardedUpdatePromise, {
            isPostedSyncSharedFont
        });
        return await forwardedUpdatePromise;
    }
    private async forwardWorkerYjsUpdateInternal(
        update: Uint8Array,
        changedGlyphs: string[],
        options?: ForwardWorkerYjsUpdateOptions
    ): Promise<boolean> {
        const normalizedChangedGlyphs = Array.from(
            new Set(changedGlyphs.filter((glyphName) => !!glyphName))
        );
        const normalizedNonGlyphChangeHints = Array.from(
            new Set((options?.nonGlyphChangeHints || []).filter(Boolean))
        );
        const normalizedDrawingTargets = normalizeWorkerReplayTargets(
            options?.layerTargets || []
        );
        const sent = await this.sendWorkerYjsUpdate(
            update,
            normalizedChangedGlyphs,
            options?.invalidateLayoutClosure !== false,
            normalizedNonGlyphChangeHints,
            normalizedDrawingTargets,
            options?.glyphRenames || [],
            options?.documentId,
            options?.skipRestingCheck === true,
            options?.glyphTopologyOnly === true
        );
        if (!sent) return false;
        const transmittedDrawingCount =
            normalizedDrawingTargets.length || normalizedChangedGlyphs.length;
        if (transmittedDrawingCount > 0) {
            this._boundaryCrossingStats.submitBatchCalls++;
            this._boundaryCrossingStats.drawingsTransmitted +=
                transmittedDrawingCount;
            for (const glyphName of normalizedChangedGlyphs)
                this._boundaryCrossingStats.transmittedGlyphs.add(glyphName);
            for (const target of normalizedDrawingTargets) {
                this._boundaryCrossingStats.transmittedGlyphs.add(
                    target.glyphName
                );
            }
        }
        return true;
    }
    private prepareCompileFacingDrawingUpdate(
        glyphName: string,
        drawingId: string,
        rawDrawingData: Babelfont.Layer
    ): DrawingCacheUpdate {
        const hasFiniteRawWidth =
            typeof rawDrawingData?.width === 'number' &&
            Number.isFinite(rawDrawingData.width);
        const resolvedWidth = hasFiniteRawWidth
            ? rawDrawingData.width
            : this.getGlyph(glyphName)?.layers?.find(
                  (entry: { id?: string }) => entry?.id === drawingId
              )?.width;
        assertFiniteDrawingWidth(resolvedWidth, {
            glyphName,
            layerId: drawingId,
            operation: 'prepareCompileFacingDrawingUpdate'
        });
        const layerData: Babelfont.Layer = stripOffsetAppliedForCompile(
            rawDrawingData as Babelfont.Layer & { _offsetApplied?: unknown },
            { resolvedWidth }
        );
        return {
            glyphName,
            layerId: drawingId,
            layerData
        };
    }
    private indexExplicitDrawingData(
        inputs?: Iterable<ExplicitDrawingCacheInput>
    ): Map<string, Babelfont.Layer> {
        const explicitDrawingData = new Map<string, Babelfont.Layer>();
        for (const input of inputs || []) {
            if (input?.glyphName && input?.layerId && input?.layerData) {
                explicitDrawingData.set(
                    this.getWorkerDrawingFingerprintKey(
                        input.glyphName,
                        input.layerId
                    ),
                    input.layerData
                );
            }
        }
        return explicitDrawingData;
    }
    private serializeCompileFacingDrawingUpdate(
        glyphName: string,
        drawingId: string,
        modelDrawing: {
            toCompileJSON?: () => unknown;
            toJSON?: () => unknown;
        },
        explicitDrawingData: Map<string, Babelfont.Layer>
    ): DrawingCacheUpdate {
        const fingerprintKey = this.getWorkerDrawingFingerprintKey(
            glyphName,
            drawingId
        );
        const rawDrawingData =
            explicitDrawingData.get(fingerprintKey) ??
            (typeof modelDrawing.toCompileJSON === 'function'
                ? (modelDrawing.toCompileJSON() as Babelfont.Layer)
                : typeof modelDrawing.toJSON === 'function'
                  ? (modelDrawing.toJSON() as Babelfont.Layer)
                  : (modelDrawing as Babelfont.Layer));
        return this.prepareCompileFacingDrawingUpdate(
            glyphName,
            drawingId,
            rawDrawingData
        );
    }
    private collectChangedDrawingUpdatesFromTargets(
        targets: Iterable<WorkerReplayTarget>,
        options?: {
            explicitDrawingData?: Iterable<ExplicitDrawingCacheInput>;
        }
    ): DrawingCacheUpdate[] | null {
        const normalizedTargets = normalizeWorkerReplayTargets(targets);
        if (normalizedTargets.length === 0) return [];
        const currentFont = this.currentFont;
        if (!currentFont) return null;
        const updates: DrawingCacheUpdate[] = [];
        const explicitDrawingData = this.indexExplicitDrawingData(
            options?.explicitDrawingData
        );
        for (const target of normalizedTargets) {
            const modelGlyph = currentFont.fontModel?.findGlyph?.(
                target.glyphName
            );
            const modelDrawing = modelGlyph?.findDrawingById?.(target.layerId);
            if (!modelDrawing) {
                console.warn(
                    '[FontManager] Missing matched drawing for preview/sync target',
                    target
                );
                continue;
            }
            updates.push(
                this.serializeCompileFacingDrawingUpdate(
                    target.glyphName,
                    target.layerId,
                    modelDrawing,
                    explicitDrawingData
                )
            );
        }
        return updates;
    }
    private collectChangedDrawingUpdatesFromModel(
        glyphNames: Iterable<string>,
        preferredDrawingId?: string | null,
        options?: {
            explicitDrawingData?: Iterable<ExplicitDrawingCacheInput>;
        }
    ): DrawingCacheUpdate[] | null {
        const currentFont = this.currentFont;
        if (!currentFont) return null;
        const updates: DrawingCacheUpdate[] = [];
        const explicitDrawingData = this.indexExplicitDrawingData(
            options?.explicitDrawingData
        );
        const glyphNameList = Array.from(glyphNames);
        const sourceGlyphName = this.unwrapAuthoringGlyphName(
            window.glyphCanvas?.outlineEditor?.currentGlyphName ||
                window.glyphCanvas?.getCurrentGlyphName?.() ||
                glyphNameList[0] ||
                null
        );
        const sourceDrawing =
            preferredDrawingId && sourceGlyphName
                ? currentFont.fontModel
                      ?.findGlyph(sourceGlyphName)
                      ?.drawings?.find(
                          (drawing: any) => drawing?.id === preferredDrawingId
                      )
                : null;
        for (const glyphName of glyphNameList) {
            const modelGlyph = currentFont.fontModel?.findGlyph(glyphName);
            const storedGlyph = this.getGlyph(glyphName);
            if (!modelGlyph || !storedGlyph?.layers) return null;
            const modelDrawings = preferredDrawingId
                ? [
                      glyphName === sourceGlyphName
                          ? sourceDrawing
                          : sourceDrawing?.getMatchingDrawingOnGlyph?.(
                                glyphName
                            ) ||
                            modelGlyph.drawings?.find(
                                (drawing: any) =>
                                    drawing?.id === preferredDrawingId
                            )
                  ].filter(Boolean)
                : modelGlyph.drawings || [];
            if (preferredDrawingId && modelDrawings.length === 0) {
                console.warn(
                    '[FontManager] Failed to resolve matching drawing for dependent glyph',
                    {
                        glyphName,
                        preferredLayerId: preferredDrawingId,
                        sourceGlyphName
                    }
                );
            }
            for (const modelDrawing of modelDrawings) {
                const drawingId = modelDrawing?.id;
                if (typeof drawingId !== 'string' || !drawingId) return null;
                updates.push(
                    this.serializeCompileFacingDrawingUpdate(
                        glyphName,
                        drawingId,
                        modelDrawing,
                        explicitDrawingData
                    )
                );
            }
        }
        return updates;
    }
    private async submitDrawingUpdatesToWorkerPreview(
        updates: DrawingCacheUpdate[],
        options?: {
            invalidateLayoutClosure?: boolean;
            shouldContinue?: () => boolean;
        }
    ): Promise<boolean> {
        if (!this.currentFont || !fontCompilation?.isInitialized) return false;
        if (!updates.length) return true;
        try {
            const normalizedUpdates = updates.map((update) => ({
                glyphName: update.glyphName,
                layerId: update.layerId,
                layerData: this.normalizeDrawingForRust(update.layerData)
            }));
            const generation = this._previewOverlayState.generation + 1;
            this._previewOverlayState = {
                ...this._previewOverlayState,
                generation
            };
            const applied = await this.sendWorkerPreviewDrawingOverlay(
                normalizedUpdates,
                Array.from(
                    new Set(normalizedUpdates.map((update) => update.glyphName))
                ),
                options?.invalidateLayoutClosure ?? false,
                [],
                normalizedUpdates.map(({ glyphName, layerId: drawingId }) => ({
                    glyphName,
                    layerId: drawingId
                })),
                options?.shouldContinue
            );
            if (
                applied &&
                this._previewOverlayState.generation === generation
            ) {
                const staged = mergeFusedPreviewOverlay(null, {
                    layerUpdates: normalizedUpdates.map((update) => ({
                        glyphName: update.glyphName,
                        layerId: update.layerId,
                        layerData: update.layerData as Babelfont.Layer
                    })),
                    invalidateLayoutClosure:
                        options?.invalidateLayoutClosure ?? false
                });
                if (staged) {
                    const currentFused = this.getPendingFusedPreviewOverlay();
                    this._previewOverlayState = currentFused
                        ? {
                              kind: 'fused-with-staged',
                              generation,
                              fused: currentFused,
                              staged
                          }
                        : {
                              kind: 'staged-non-fused',
                              generation,
                              staged
                          };
                }
            }
            return applied;
        } catch (error) {
            console.warn(
                '[FontManager] Failed to submit live-drag drawing overlay to worker preview cache:',
                updates.map(({ glyphName, layerId: drawingId }) => ({
                    glyphName,
                    layerId: drawingId
                })),
                error
            );
            return false;
        }
    }
    /**
     * Snapshot the running JS ↔ Rust/worker boundary-crossing counters.
     * Call {@link resetBoundaryCrossingStats} at the start of an edit
     * and read the snapshot at the end to assert that exactly the
     * expected number of batched drawing updates / full-font crossings
     * occurred.
     */
    getBoundaryCrossingStats(): BoundaryCrossingStats {
        return {
            submitBatchCalls: this._boundaryCrossingStats.submitBatchCalls,
            drawingsTransmitted:
                this._boundaryCrossingStats.drawingsTransmitted,
            glyphsTransmitted:
                this._boundaryCrossingStats.transmittedGlyphs.size,
            fullFontCrossings: this._boundaryCrossingStats.fullFontCrossings
        };
    }
    /**
     * Read-only sizes for the Preferences memory breakdown. Does not
     * serialize the font or walk model wrappers.
     */
    getMemoryInspectionSnapshot(): {
        fonts: Array<{
            id: string;
            name: string;
            babelfontJson: string;
            babelfontData: unknown;
        }>;
        editingFontBytes: number;
        glyphOrderCache: string[] | null;
    } {
        const fonts = Array.from(this.openedFonts.entries()).map(
            ([id, font]) => ({
                id,
                name: font.name,
                babelfontJson: font.builtBabelfontJson,
                babelfontData: font.babelfontData
            })
        );
        return {
            fonts,
            editingFontBytes: this.editingFont?.byteLength ?? 0,
            glyphOrderCache: this.glyphOrderCache
        };
    }
    /**
     * Reset the running boundary-crossing counters. Tests and the AI
     * profiling harness call this between edits to measure per-edit
     * costs in isolation.
     */
    resetBoundaryCrossingStats(): void {
        this._boundaryCrossingStats.submitBatchCalls = 0;
        this._boundaryCrossingStats.drawingsTransmitted = 0;
        this._boundaryCrossingStats.fullFontCrossings = 0;
        this._boundaryCrossingStats.transmittedGlyphs.clear();
    }
    /**
     * Record a full-font crossing (`storeFontJson`). Centralised so the
     * boundary-crossing counters cover every full-font path.
     */
    recordFullFontCrossing(): void {
        this._boundaryCrossingStats.fullFontCrossings++;
    }
    async refreshWorkerCacheForReplayTargets(
        targets: Iterable<WorkerReplayTarget>
    ): Promise<boolean> {
        const refreshPromise = (async () => {
            const currentFont = this.currentFont;
            if (!currentFont || !fontCompilation?.isInitialized) return false;
            const normalizedTargets = normalizeWorkerReplayTargets(targets);
            if (!normalizedTargets.length) return false;
            // Worker mutation arrives via forwarded bridge Yjs updates; await
            // that sync here so a failed worker sync is surfaced as an error.
            await fontCompilation.awaitWorkerDocumentSync();
            return true;
        })();
        this.trackWorkerCacheUpdate(refreshPromise);
        return await refreshPromise;
    }
    /**
     * Looks for a font-level format_specific key in the current font
     *
     * @param {string} key
     * @returns {any}
     */
    getFormatSpecific(key: string): any {
        return this.currentFont?.babelfontData?.format_specific?.[key];
    }
    /**
     * Sets a font-level format_specific key in the current font
     *
     * @param {string} key
     * @param {any} value
     */
    setFormatSpecific(key: string, value: any) {
        if (this.currentFont?.babelfontData) {
            if (!this.currentFont.babelfontData.format_specific)
                this.currentFont.babelfontData.format_specific = {};
            this.currentFont.babelfontData.format_specific[key] = value;
        }
    }
    fetchGlyphData(glyphName: string): GlyphData | null {
        let glyph = this.getGlyph(glyphName);
        if (!glyph) return null;
        let stationIds = new Set<string>();
        for (let station of this.currentFont!.babelfontData.masters)
            stationIds.add(station.id);
        let drawingsData: any[] = [];
        for (let drawing of glyph.layers || []) {
            // Include non-background drawings that are either:
            // - default drawings for their station, or
            // - free drawings (AssociatedWithMaster + non-empty location)
            if (!drawing.is_background) {
                const drawingAny = drawing as any;
                const hasTaggedStation =
                    drawingAny.master &&
                    typeof drawingAny.master === 'object' &&
                    'type' in drawingAny.master;
                const isDefaultDrawing =
                    hasTaggedStation &&
                    drawingAny.master.type === 'DefaultForMaster';
                const isAssociatedDrawing =
                    hasTaggedStation &&
                    drawingAny.master.type === 'AssociatedWithMaster';
                const hasBraceLocation =
                    !!drawing.location &&
                    Object.keys(drawing.location).length > 0;
                if (
                    isDefaultDrawing ||
                    (isAssociatedDrawing && hasBraceLocation)
                ) {
                    const stationIdStr =
                        drawingAny.master?.master || drawing.id;
                    if (stationIds.has(stationIdStr)) {
                        drawingsData.push({
                            id: drawing.id as string,
                            name: drawing.name || 'Default',
                            _station: stationIdStr,
                            location: drawing.location
                        });
                    }
                }
            }
        }
        const axes = this.currentFont!.babelfontData.axes || [];
        let axes_order = axes.map((axis: Babelfont.Axis) => axis.tag);
        let stationsData: any[] = [];
        for (let station of this.currentFont!.babelfontData
            .masters as Babelfont.Master[]) {
            let userspaceLocation = designspaceToUserspace(
                station.location || {},
                axes
            );
            // Extract station name from I18NDictionary (use 'en' or first available)
            let stationName =
                typeof station.name === 'string'
                    ? station.name
                    : station.name?.en ||
                      Object.values(station.name || {})[0] ||
                      'Unknown';
            stationsData.push({
                id: station.id,
                name: stationName,
                location: userspaceLocation
            });
        }
        return {
            glyphName: glyph.name,
            layers: drawingsData,
            masters: stationsData,
            axesOrder: axes_order
        };
    }
    serializeDrawingForCommittedSync(
        glyphName: string,
        drawingId: string,
        drawingData: Babelfont.Layer,
        options?: {
            authoritativeOptionalDrawingFields?: Array<
                'anchors' | 'guides' | 'format_specific'
            >;
        }
    ): Babelfont.Layer | null {
        return this.serializeDrawingForStorage(
            glyphName,
            drawingId,
            drawingData,
            options
        );
    }
    async saveDrawingData(
        glyphName: string,
        drawingId: string,
        drawingData: Babelfont.Layer,
        changeSource: string = 'unknown',
        options?: { suppressCompile?: boolean; skipDirtyIndicator?: boolean }
    ): Promise<Babelfont.Layer | null> {
        const drawingDataCopy = this.serializeDrawingForStorage(
            glyphName,
            drawingId,
            drawingData
        );
        if (!drawingDataCopy) {
            console.error(
                '[FontManager]',
                `Failed to serialize drawing ${drawingId} in glyph ${glyphName}`
            );
            return null;
        }
        const isInteractiveEdit =
            changeSource.startsWith('mouse-drag') ||
            changeSource.startsWith('keyboard');
        let glyph = this.getGlyph(glyphName);
        if (!glyph) {
            console.error(
                `[FontManager]`,
                `Glyph ${glyphName} not found - cannot save drawing data`
            );
            return null;
        }
        if (!glyph.layers) {
            console.error(
                `[FontManager]`,
                `Glyph ${glyphName} has no drawings - cannot save drawing data`
            );
            return null;
        }
        const rustDocHandle = getRustDocHandle(this.currentFont?.babelfontData);
        const modelDocHandle = getRustDocHandle(
            this.currentFont?.fontModel?.toJSON?.()
        );
        if (
            rustDocHandle !== null &&
            (modelDocHandle === null || modelDocHandle === rustDocHandle)
        ) {
            const layerIdx = glyph.layers.findIndex(
                (drawing) => drawing.id === drawingId
            );
            if (layerIdx < 0) {
                console.error(
                    '[FontManager]',
                    `Failed to commit stored drawing ${drawingId} in glyph ${glyphName}`
                );
                return null;
            }
            writeStoredDrawing(glyph.layers, layerIdx, drawingDataCopy);
            const modelDrawing = this.currentFont?.fontModel
                ?.findGlyph(glyphName)
                ?.findDrawingById(drawingId);
            modelDrawing?.invalidateContentCaches();
        } else {
            const storedDrawing = this.syncSerializedDrawingIntoStoredFontData(
                glyphName,
                drawingId,
                drawingDataCopy
            );
            if (!storedDrawing) {
                console.error(
                    '[FontManager]',
                    `Failed to commit stored drawing ${drawingId} in glyph ${glyphName}`
                );
                return null;
            }
            this.syncSerializedDrawingIntoObjectModel(
                glyphName,
                drawingId,
                storedDrawing
            );
        }
        // Local drawing saves mutate the authoritative font object in place.
        // Re-point the bridge snapshot immediately so the subsequent Yjs sync
        // diffs against the just-saved drawing instead of a stale detached JSON.
        window.patchSyncEngine?.setFontJson?.(this.currentFont!.babelfontData);
        if (isInteractiveEdit) this.pendingBabelfontJsonSyncAfterDrag = true;
        else {
            if (!this.syncBabelfontJsonFromCurrentModel()) return null;
            this.pendingBabelfontJsonSyncAfterDrag = false;
        }
        const suppressCompile = Boolean(options?.suppressCompile);
        if (isInteractiveEdit || suppressCompile) {
            this.clearEditingCompileContext();
            this.currentFont!.markDirty(changeSource, {
                requestEditingCompile: false,
                // A collaborator’s refresh may be waiting for one.
                keepPendingCompile: true,
                change: [glyphName]
            });
        } else {
            this.setEditingCompileContext(changeSource, null);
            this.currentFont!.markDirty(changeSource, { change: [glyphName] });
        }
        if (!options?.skipDirtyIndicator) {
            await this.updateDirtyIndicator();
        }
        return drawingDataCopy;
    }
    /**
     * Re-seed the Rust worker document from the authoritative bridge state.
     * Kept for API compatibility; does not encode whole drawings into Yjs.
     */
    async forceFullWorkerCacheUpdate(): Promise<void> {
        if (!this.currentFont || !fontCompilation?.isInitialized) return;
        const cacheUpdatePromise = (async () => {
            this.pendingBabelfontJsonSyncAfterDrag = false;
            await this.recoverWorkerCacheFromAuthoritativeState(
                'forceFullWorkerCacheUpdate'
            );
        })();
        this.trackWorkerCacheUpdate(cacheUpdatePromise);
        await cacheUpdatePromise;
    }
    async awaitWorkerCacheUpdate(): Promise<void> {
        while (this.workerCacheUpdatePromise) {
            const current = this.workerCacheUpdatePromise;
            // A failed worker update is surfaced to the caller.
            await current;
            if (this.workerCacheUpdatePromise === current) return;
        }
    }
    /**
     * CW-11: Synchronize SHARED_ACTIVE_FONT + worker derived caches for a set
     * of glyphs while tracking the in-flight promise on
     * `workerCacheUpdatePromise` (so `awaitWorkerCacheUpdate()` waits for
     * `OVERVIEW_BINARY_CACHE` invalidation) and optionally dispatching
     * `glyphChanged` once the sync completes.
     */
    syncSharedFontCacheForGlyphs(
        changedGlyphs: string[],
        options?: {
            metaChanged?: boolean;
            dispatchGlyphChanged?: boolean;
            requestRecompile?: boolean;
        }
    ): Promise<void> {
        const uniqueGlyphNames = this.normalizeGlyphNames(changedGlyphs);
        if (uniqueGlyphNames.length === 0) return Promise.resolve();
        const isSupersededSession = this.createSessionFence();
        const metaChanged = options?.metaChanged === true;
        const dispatchGlyphChanged = options?.dispatchGlyphChanged === true;
        const requestRecompile = options?.requestRecompile === true;
        const fc =
            (typeof window !== 'undefined'
                ? (window as any).fontCompilation
                : undefined) ?? fontCompilation;
        const work = (async () => {
            if (fc?.isSharedMemoryUnifiedMode?.() === true) {
                await fc.syncSharedFont({
                    changedGlyphs: uniqueGlyphNames,
                    metaChanged
                });
            }
            if (!isSupersededSession() && typeof window !== 'undefined') {
                if (dispatchGlyphChanged) {
                    this.dispatchGlyphChangedEvent(uniqueGlyphNames);
                }
                if (requestRecompile) {
                    this.currentFont?.requestRecompileWithoutDataChange?.();
                    (window as any).autoCompileManager?.checkAndSchedule?.();
                }
            }
        })();
        return this.trackWorkerCacheUpdate(work);
    }
    private normalizeGlyphNames(glyphNames?: Iterable<unknown>): string[] {
        return Array.from(
            new Set(
                Array.from(glyphNames || []).filter(
                    (glyphName): glyphName is string =>
                        typeof glyphName === 'string' && glyphName.length > 0
                )
            )
        );
    }
    private dispatchGlyphChangedEvent(
        uniqueGlyphNames: string[],
        drawingId?: string | null,
        explicitTargets: WorkerReplayTarget[] = []
    ): void {
        const detail =
            explicitTargets.length === 1
                ? {
                      glyphName: explicitTargets[0].glyphName,
                      layerId: explicitTargets[0].layerId
                  }
                : explicitTargets.length > 1
                  ? {
                        glyphName: explicitTargets[0].glyphName,
                        glyphNames: uniqueGlyphNames,
                        layerTargets: explicitTargets
                    }
                  : uniqueGlyphNames.length === 1
                    ? {
                          glyphName: uniqueGlyphNames[0],
                          layerId: drawingId ?? undefined
                      }
                    : {
                          glyphName: uniqueGlyphNames[0],
                          glyphNames: uniqueGlyphNames,
                          layerId: drawingId ?? undefined
                      };
        window.dispatchEvent(new CustomEvent('glyphChanged', { detail }));
    }
    async refreshGlyphsAfterModelBatch(
        glyphNames: Iterable<string>,
        drawingId?: string | null,
        options?: {
            dispatchGlyphChanged?: boolean;
            skipFingerprintBaseline?: boolean;
            explicitDrawingData?: Iterable<ExplicitDrawingCacheInput>;
        }
    ): Promise<void> {
        const refreshPromise = (async () => {
            const currentFont = this.currentFont;
            const uniqueGlyphNames = this.normalizeGlyphNames(glyphNames);
            if (!currentFont || !uniqueGlyphNames.length) return;
            // With PatchSyncEngine, worker mutation already flows through
            // forwardWorkerYjsUpdate; do not whole-drawing encode.
            // Without a bridge, still avoid deleted submit paths — dispatch only.
            if (options?.dispatchGlyphChanged === false) return;
            this.dispatchGlyphChangedEvent(uniqueGlyphNames, drawingId);
        })();
        this.trackWorkerCacheUpdate(refreshPromise);
        await refreshPromise;
    }
    async stageLiveDragPreviewFromModel(
        glyphNamesOrTargets: Iterable<string> | Iterable<WorkerReplayTarget>,
        drawingId?: string | null,
        options?: {
            dispatchGlyphChanged?: boolean;
            fuseWithNextCompile?: boolean;
            explicitDrawingData?: Iterable<ExplicitDrawingCacheInput>;
            /** When set, use these explicit per-glyph drawing targets instead of
             *  glyph-names + a shared source layerId. */
            layerTargets?: Iterable<WorkerReplayTarget>;
        }
    ): Promise<void> {
        const explicitTargets = normalizeWorkerReplayTargets(
            options?.layerTargets ??
                (Array.from(glyphNamesOrTargets as Iterable<unknown>).every(
                    (entry) =>
                        entry &&
                        typeof entry === 'object' &&
                        typeof (entry as WorkerReplayTarget).glyphName ===
                            'string' &&
                        typeof (entry as WorkerReplayTarget).layerId ===
                            'string'
                )
                    ? (glyphNamesOrTargets as Iterable<WorkerReplayTarget>)
                    : null)
        );
        const uniqueGlyphNames =
            explicitTargets.length > 0
                ? this.normalizeGlyphNames(
                      explicitTargets.map((target) => target.glyphName)
                  )
                : this.normalizeGlyphNames(glyphNamesOrTargets);
        if (!this.currentFont || uniqueGlyphNames.length === 0) return;
        const previewPromise = (async () => {
            const canUseSharedPreview =
                (options?.fuseWithNextCompile ||
                    options?.dispatchGlyphChanged === false) &&
                fontCompilation.supportsFusedPreviewCompile?.() &&
                fontCompilation.isSharedMemoryUnifiedMode?.() &&
                !options?.explicitDrawingData &&
                explicitTargets.length > 0;
            const docHandle = canUseSharedPreview
                ? getRustDocHandle(this.currentFont?.fontModel?.toJSON?.())
                : null;
            if (
                canUseSharedPreview &&
                typeof docHandle === 'number' &&
                docHandle > 0 &&
                publishSharedPreviewGlyphs(docHandle, uniqueGlyphNames) ===
                    uniqueGlyphNames.length
            ) {
                this.stageFusedPreviewOverlay({
                    sharedPreviewTargets: explicitTargets,
                    invalidateLayoutClosure: false
                });
                // Only materialize JS drawing updates for linked windows if
                // any linked windows are actually listening.
                this._stagedLinkedPreview = {
                    targets: explicitTargets,
                    stagedAt: performance.now()
                };
                return;
            }
            const collectOptions = options?.explicitDrawingData
                ? { explicitDrawingData: options.explicitDrawingData }
                : undefined;
            const pendingDrawingUpdates =
                explicitTargets.length > 0
                    ? this.collectChangedDrawingUpdatesFromTargets(
                          explicitTargets,
                          collectOptions
                      )
                    : this.collectChangedDrawingUpdatesFromModel(
                          uniqueGlyphNames,
                          drawingId,
                          collectOptions
                      );
            if (
                (options?.fuseWithNextCompile ||
                    options?.dispatchGlyphChanged === false) &&
                fontCompilation.supportsFusedPreviewCompile?.() &&
                pendingDrawingUpdates &&
                pendingDrawingUpdates.length > 0
            ) {
                const normalizedUpdates = pendingDrawingUpdates.map(
                    (update) => ({
                        glyphName: update.glyphName,
                        layerId: update.layerId,
                        layerData: this.normalizeDrawingForRust(
                            update.layerData
                        )
                    })
                );
                this.stageFusedPreviewOverlay({
                    layerUpdates: normalizedUpdates,
                    invalidateLayoutClosure: false
                });
            } else {
                this.clearPreviewOverlays();
                const updatedIncrementally =
                    !!pendingDrawingUpdates &&
                    pendingDrawingUpdates.length > 0 &&
                    (await this.submitDrawingUpdatesToWorkerPreview(
                        pendingDrawingUpdates
                    ));
                if (!updatedIncrementally) {
                    throw new Error(
                        'Incremental worker preview overlay failed during live drag refresh'
                    );
                }
            }
            this._stagedLinkedPreview = {
                updates: pendingDrawingUpdates,
                stagedAt: performance.now()
            };
        })();
        this.trackWorkerCacheUpdate(previewPromise);
        await previewPromise;
        if (options?.dispatchGlyphChanged === false) return;
        this.dispatchGlyphChangedEvent(
            uniqueGlyphNames,
            drawingId,
            explicitTargets
        );
    }
    private _consumeStagedLinkedPreviewEntry(maxAgeMs: number): {
        updates?: DrawingCacheUpdate[];
        targets?: WorkerReplayTarget[];
    } | null {
        const current = this._stagedLinkedPreview;
        this._stagedLinkedPreview = null;
        if (!current || performance.now() - current.stagedAt >= maxAgeMs)
            return null;
        return current;
    }
    /**
     * Post the drawings staged last to the linked windows, so they follow the
     * gesture before it commits (see linked-live-preview.ts).
     */
    broadcastLinkedLivePreview(compile: LivePreviewCompile | null): void {
        const sync = window.windowSync;
        // Each stage is posted once, by the compile request right after it;
        // a stage left over from an earlier gesture is never posted.
        const stagedEntry = this._consumeStagedLinkedPreviewEntry(
            LINKED_PREVIEW_STAGE_MAX_AGE_MS
        );
        if (!stagedEntry) return;
        const layerIds = stagedEntry.updates
            ? stagedEntry.updates.map((update) => update.layerId)
            : (stagedEntry.targets ?? []).map((target) => target.layerId);
        if (layerIds.length === 0) return;
        window.patchSyncEngine?.noteLivePreviewTick?.(layerIds);
        if (!sync?.hasLinkedPeers?.()) return;
        const staged =
            stagedEntry.updates ??
            this.collectChangedDrawingUpdatesFromTargets(
                stagedEntry.targets ?? []
            );
        if (!staged?.length) return;
        const model: LivePreviewDrawingRecord[] = [];
        for (const update of staged) {
            const drawing = this.currentFont?.fontModel
                ?.findGlyph?.(update.glyphName)
                ?.findDrawingById?.(update.layerId);
            // Automatic drawings recompose in the receiving window.
            if (!drawing || drawing.isAutomaticAlignedDrawing?.()) continue;
            const drawingData = drawing.toJSON?.();
            if (drawingData && typeof drawingData === 'object') {
                model.push({
                    glyphName: update.glyphName,
                    layerId: update.layerId,
                    layerData: drawingData
                });
            }
        }
        // The window message must be plain data: drawings recomposed during
        // the drag (an automatically aligned Ä, say) can hold live model
        // arrays that cannot be copied to another window. postMessage then
        // fails, and linked windows would never see the drag.
        // PM-25: Deduplicate snapshots by reference so `overlay` and `model`
        // share one plain clone when referencing the same RustDoc Proxy.
        const clonedByRef = new Map<object, unknown>();
        const cloneShared = <T>(value: T): T => {
            if (value !== null && typeof value === 'object') {
                if (clonedByRef.has(value)) {
                    return clonedByRef.get(value) as T;
                }
                const cloned = cloneJsonValue(value);
                clonedByRef.set(value, cloned);
                return cloned;
            }
            return cloneJsonValue(value);
        };
        sync.queueLivePreview({
            overlay: staged.map((update) => ({
                glyphName: update.glyphName,
                layerId: update.layerId,
                layerData: cloneShared(update.layerData)
            })),
            model: model.map((record) => ({
                ...record,
                layerData: cloneShared(record.layerData)
            })),
            compile
        });
    }
    private async drainPendingWorkerCacheUpdates(
        shouldContinue?: () => boolean
    ): Promise<boolean> {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const pending = this.workerCacheUpdatePromise;
            if (!pending) break;
            await pending.catch(() => undefined);
            if (shouldContinue && !shouldContinue()) return false;
        }
        return !shouldContinue || shouldContinue();
    }
    /**
     * Stage a collaborator’s cascade, recomposed here ahead of its documents
     * (see remote-cascade-preview.ts), as the worker’s preview overlay. It
     * waits for document updates already on their way to the worker: each
     * one drops the overlay.
     */
    async stageRemoteCascadePreview(
        targets: WorkerReplayTarget[],
        options?: { shouldCommit?: () => boolean }
    ): Promise<boolean> {
        if (!this.currentFont || !fontCompilation?.isInitialized) return false;
        const isSupersededSession = this.createSessionFence();
        // A remote cascade preview uses applyPreviewDrawingOverlay directly
        // and triggers a live-drag-worker-preview compile; never let it sweep
        // up a stale local fused preview overlay.
        this.clearPreviewOverlays();
        const shouldContinue = () =>
            !isSupersededSession() &&
            (!options?.shouldCommit || options.shouldCommit());
        if (!(await this.drainPendingWorkerCacheUpdates(shouldContinue)))
            return false;
        const updates = this.collectChangedDrawingUpdatesFromTargets(targets);
        if (!updates?.length || !shouldContinue()) return false;
        return this.submitDrawingUpdatesToWorkerPreview(updates, {
            shouldContinue
        });
    }
    /** A linked window stages what the editing window posted. */
    async stageLinkedLivePreviewOverlay(
        records: LivePreviewDrawingRecord[]
    ): Promise<boolean> {
        const isSupersededSession = this.createSessionFence();
        this.clearPreviewOverlays();
        if (
            !(await this.drainPendingWorkerCacheUpdates(
                () => !isSupersededSession()
            ))
        )
            return false;
        return this.submitDrawingUpdatesToWorkerPreview(records);
    }
    /**
     * Stage a transient kerning preview overlay (LTR or RTL, glyph or group keys)
     * to be fused into the next `previewOverlayAndCompile` worker RPC.
     */
    stageLiveKerningPreview(
        updates: Array<{
            masterId: string;
            isRtl: boolean;
            firstKey: string;
            secondKey: string;
            value: number | null;
        }>
    ): boolean {
        if (
            !this.currentFont ||
            !updates.length ||
            !fontCompilation.supportsFusedPreviewCompile?.()
        )
            return false;
        this.stageFusedPreviewOverlay({
            kerningUpdates: updates,
            nonGlyphChangeHints: ['kerning'],
            invalidateLayoutClosure: false
        });
        return true;
    }
    private clearStagedNonFusedPreviewOverlay(): void {
        const state = this._previewOverlayState;
        const nextGeneration = state.generation + 1;
        if (state.kind === 'fused' || state.kind === 'fused-with-staged') {
            this._previewOverlayState = {
                kind: 'fused',
                generation: nextGeneration,
                fused: state.fused
            };
        } else {
            this._previewOverlayState = {
                kind: 'none',
                generation: nextGeneration
            };
        }
    }
    /**
     * Drop any staged JS-side fused preview overlay without touching the
     * worker (used when authoritative document replaces/reseeds already clear
     * Rust's PREVIEW_OVERLAY).
     */
    clearPendingFusedPreviewOverlay(): void {
        this.clearPreviewOverlays();
    }
    private enqueueClearPreviewOverlay(warnMessage: string): Promise<void> {
        this.clearStagedNonFusedPreviewOverlay();
        if (!fontCompilation?.isInitialized) return Promise.resolve();
        return this.enqueueWorkerPreviewSend(async () => {
            try {
                await fontCompilation.sendMessage({
                    type: 'clearPreviewDrawingOverlay'
                });
            } catch (error) {
                console.warn(warnMessage, error);
            }
        }, undefined);
    }
    clearStagedLinkedPreview(): void {
        this._stagedLinkedPreview = null;
    }
    clearLiveDragPreview(options?: {
        notifyPeers?: boolean;
        recompile?: boolean;
        changeSource?: string;
        skipWorkerClear?: boolean;
    }): void {
        this._stagedLinkedPreview = null;
        this.clearPreviewOverlays();
        if (options?.notifyPeers !== false)
            window.windowSync?.endLivePreview?.(
                options?.recompile ? { discardPending: true } : undefined
            );
        if (options?.skipWorkerClear !== true) {
            void this.enqueueClearPreviewOverlay(
                '[FontManager] Failed to clear worker preview drawing overlay:'
            );
        }
        if (options?.recompile === true && this.currentFont) {
            this.currentFont.requestRecompileWithoutDataChange?.({
                compileContext: {
                    changeSource: options.changeSource ?? 'live-preview-revert',
                    editType: null,
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            });
            window.autoCompileManager?.checkAndSchedule?.();
        }
    }
    /**
     * Drop a collaborator cascade's preview overlay. Only an update the
     * worker takes drops it otherwise, and a preview reverted to drawings
     * the documents already hold sends none.
     */
    clearRemoteCascadePreviewOverlay(): Promise<void> {
        return this.enqueueClearPreviewOverlay(
            '[FontManager] Failed to clear the cascade preview overlay:'
        );
    }
}

// Create singleton instance when page loads
let fontManager: FontManager = new FontManager();

// Expose to window for global access (needed by object model dirty flag tracking)
(window as any).fontManager = fontManager;

// Initialize global font model reference
window.currentFontModel = null;

document.addEventListener('DOMContentLoaded', () => {
    fontManager.init();
});
export default fontManager;

// Wait for font compilation system to be ready
async function fontCompilationReady(): Promise<boolean> {
    if (fontCompilation?.isInitialized) return true;
    const initialized = await fontCompilation.initialize();
    if (!initialized) {
        console.error(
            '[FontManager]',
            '❌ Font compilation system not ready after initialization'
        );
        return false;
    }
    return true;
}

/** Drop the previous font's edit-mode cursor from the URL and state. */
function clearEditCursorForReplacedFont(): void {
    updateUrlState({ mode: null, cursor: null });
    if (window.stateManager) {
        window.stateManager.editor_mode = 'text';
        window.stateManager.editor_cursor_position = 0;
    }
}

function createOpenSessionId(): string {
    return `open-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function emitOpenLifecycle(
    openSessionId: string,
    phase: string,
    extra: Record<string, unknown> = {}
): void {
    timelineMark(`font.lifecycle.${phase}`);
    window.dispatchEvent(
        new CustomEvent('fontOpenLifecycle', {
            detail: {
                openSessionId,
                phase,
                timestamp: performance.now(),
                ...extra
            }
        })
    );
}

function getActiveOpenSession(
    openSessionId: string
): Exclude<InternalFontOpenSessionState, { kind: 'idle' }> | null {
    return fontOpenSessionState.kind !== 'idle' &&
        fontOpenSessionState.openSessionId === openSessionId
        ? fontOpenSessionState
        : null;
}

function isActiveOpenSession(openSessionId: string): boolean {
    return getActiveOpenSession(openSessionId) !== null;
}

export function waitForInitialOverviewRender(
    openSessionId: string
): Promise<void> {
    cancelPendingOverviewRenderWait();
    if (
        !(window as Window & { glyphOverviewInstance?: unknown })
            .glyphOverviewInstance
    )
        return Promise.resolve();
    return new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            window.removeEventListener(
                'overviewInitialRenderComplete',
                onOverviewRendered
            );
            if (pendingOverviewRenderWaiter?.cancel === finish) {
                pendingOverviewRenderWaiter = null;
            }
            resolve();
        };
        const onOverviewRendered = (event: Event) => {
            const detail = (event as CustomEvent<{ openSessionId?: string }>)
                .detail;
            const supersededByNewSession =
                fontOpenSessionState.kind !== 'idle' &&
                fontOpenSessionState.openSessionId !== openSessionId;
            if (
                detail?.openSessionId === openSessionId ||
                supersededByNewSession ||
                (detail?.openSessionId !== undefined &&
                    detail.openSessionId !== openSessionId &&
                    !isActiveOpenSession(openSessionId))
            ) {
                finish();
            }
        };
        pendingOverviewRenderWaiter = { openSessionId, cancel: finish };
        window.addEventListener(
            'overviewInitialRenderComplete',
            onOverviewRendered
        );
    });
}

function releaseStartupInteractivity(
    openSessionId: string,
    reason: string
): void {
    if (
        !isActiveOpenSession(openSessionId) ||
        fontOpenSessionState.kind === 'idle' ||
        fontOpenSessionState.interactivityReleased
    )
        return;
    fontOpenSessionState.interactivityReleased = true;
    window.autoCompileManager?.setStartupBlocked?.(false);
    emitOpenLifecycle(openSessionId, 'startupInteractivityReleased', {
        reason
    });
    endStartupInteractionLock();
    window.dispatchEvent(
        new CustomEvent('fontInteractiveReady', {
            detail: {
                path: fontOpenSessionState.path,
                openSessionId,
                openedAt: fontOpenSessionState.openedAt
            }
        })
    );
}

async function releaseStartupGates(
    openSessionId: string,
    reason: string,
    dispatchReady: boolean = true
): Promise<void> {
    if (
        !isActiveOpenSession(openSessionId) ||
        fontOpenSessionState.kind === 'idle'
    )
        return;
    const session = fontOpenSessionState;
    fontOpenSessionState = { kind: 'idle' };
    clearActiveOpenSessionResources(session);
    if (!session.interactivityReleased) {
        window.autoCompileManager?.setStartupBlocked?.(false);
        endStartupInteractionLock();
    }
    emitOpenLifecycle(openSessionId, 'startupReleased', { reason });
    if (dispatchReady) {
        const overviewRender = waitForInitialOverviewRender(openSessionId);
        window.dispatchEvent(
            new CustomEvent('fontReady', {
                detail: {
                    path: session.path,
                    openSessionId: session.openSessionId,
                    openedAt: session.openedAt
                }
            })
        );
        emitOpenLifecycle(openSessionId, 'fontReadyDispatched');
        await overviewRender;
    }
    endLoadingCursor();
    if (typeof window !== 'undefined') {
        const openedFontModel = fontManager.currentFont?.fontModel;
        if (openedFontModel) {
            const warmCaches = () => {
                if (fontManager.currentFont?.fontModel === openedFontModel) {
                    openedFontModel.warmDependencyCaches?.();
                }
            };
            if (typeof window.requestIdleCallback === 'function') {
                window.requestIdleCallback(warmCaches, { timeout: 1500 });
            } else {
                window.setTimeout(warmCaches, 200);
            }
        }
    }
    if (session.spanId) timelineSpanEnd(session.spanId);
}

async function finalizeStartupReadiness(openSessionId: string): Promise<void> {
    if (
        fontOpenSessionState.kind !== 'loading' ||
        fontOpenSessionState.openSessionId !== openSessionId ||
        !fontOpenSessionState.canvasReady ||
        !fontOpenSessionState.modelLoaded
    )
        return;
    fontOpenSessionState = {
        kind: 'finalizing',
        openSessionId: fontOpenSessionState.openSessionId,
        path: fontOpenSessionState.path,
        openedAt: fontOpenSessionState.openedAt,
        editingCompileCount: fontOpenSessionState.editingCompileCount,
        compiledSubsetKey: fontOpenSessionState.compiledSubsetKey,
        interactivityReleased: fontOpenSessionState.interactivityReleased,
        spanId: fontOpenSessionState.spanId,
        canvasListener: fontOpenSessionState.canvasListener,
        timeoutId: fontOpenSessionState.timeoutId
    };
    try {
        if (window.glyphCanvas)
            await ensureStartupStateReady(window.glyphCanvas);
        emitOpenLifecycle(openSessionId, 'startupStateReady');
        await releaseStartupGates(openSessionId, 'canvas+state-ready');
    } catch (error) {
        console.warn(
            '[FontManager]',
            'Startup state restore failed before fontReady; continuing:',
            error
        );
        await releaseStartupGates(openSessionId, 'canvas+state-error');
    }
}

// Listen for font loaded events from file browser
window.addEventListener('fontLoaded', async (event: Event) => {
    const incomingDetail = (event as CustomEvent).detail;
    const incomingPath = String(incomingDetail?.path || '');
    const incomingCloudAssetId = incomingPath.startsWith('cloud://')
        ? incomingPath.slice('cloud://'.length).replace(/^\/+/, '')
        : '';
    const currentCloudAssetId = window.cloudPlugin?.activeAssetId;
    // Cloud open sets activeAssetId before dispatching fontLoaded. Tearing
    // that session down here left URL/invitee opens with no font installed.
    if (!incomingCloudAssetId || currentCloudAssetId !== incomingCloudAssetId)
        window.cloudPlugin?.disconnectFromRoom?.();
    // CW-211b: Clear stale worker cache readiness synchronously BEFORE
    // `await fontCompilationReady()`. For a linked-window snapshot open,
    // `WindowSync` dispatches `fontLoaded` and immediately calls
    // `_seedLinkedWorker()` -> `seedWorkerDocumentSet()` in the same turn;
    // poisoning readiness after an `await` clobbers the new linked seed's
    // in-flight `'seeding'` state and leaves the worker permanently poisoned.
    fontCompilation.setWorkerCacheDocumentReady(false);
    fontCompilation.setCompileFeatureOverlay('');
    fontCompilation.resetStoreFontJsonState();
    fontCompilation.lastEditingSubsetKey = null;
    fullFontCompilation.setWorkerCacheDocumentReady(false);
    fullFontCompilation.setCompileFeatureOverlay('');
    fullFontCompilation.resetStoreFontJsonState();
    fullFontCompilation.lastEditingSubsetKey = null;
    // Wait for the main-thread Rust WASM kernel (not the compiler worker)
    // before adopting or loading the font: `OpenedFont` and bridge startup
    // touch WASM bindings immediately, while compiler-worker startup overlaps
    // asynchronously with `onOpened()` below.
    if (!(await ensureRustKernelReady().catch(() => null))) return;
    cancelActiveOpenSession();
    const openSessionSpanId = timelineSpanStart('font.openSession');
    const detail = (event as CustomEvent).detail;
    const openSessionId = createOpenSessionId();
    const openedAt = performance.now();
    try {
        // Each open must re-run URL/state restore; otherwise a concurrent setFont
        // can keep stomping axes to the font default after the first session.
        resetStartupStateReady();
        // A replaced font opens in text mode. The URL and state manager still
        // hold the previous font's edit-mode cursor, which the restore above
        // must not apply to a different font.
        if (fontManager?.currentFont) clearEditCursorForReplacedFont();
        // Listen before loading: a compile still landing from an earlier open
        // in this window can shape and signal this session while its font
        // loads, and the canvas sends that signal once per session.
        const canvasListener = (canvasEvent: Event) => {
            const canvasDetail = (canvasEvent as CustomEvent).detail;
            if (
                canvasDetail?.openSessionId &&
                canvasDetail.openSessionId !== openSessionId
            )
                return;
            if (
                fontOpenSessionState.kind !== 'loading' ||
                fontOpenSessionState.openSessionId !== openSessionId
            )
                return;
            fontOpenSessionState.canvasReady = true;
            emitOpenLifecycle(openSessionId, 'canvasInitialReady');
            void finalizeStartupReadiness(openSessionId);
        };
        fontOpenSessionState = {
            kind: 'loading',
            openSessionId,
            path: detail.path,
            openedAt,
            editingCompileCount: 0,
            compiledSubsetKey: '',
            canvasReady: false,
            modelLoaded: false,
            interactivityReleased: false,
            spanId: openSessionSpanId,
            canvasListener,
            timeoutId: null
        };
        beginStartupInteractionLock();
        window.addEventListener('canvasInitialReady', canvasListener);
        emitOpenLifecycle(openSessionId, 'fontLoaded', {
            path: detail.path,
            sourcePluginId: detail.sourcePlugin?.id || null
        });
        window.autoCompileManager?.setStartupBlocked?.(true);
        // Load font into font manager. A linked snapshot already built the
        // object from the main window's resident shards.
        const residentFontData =
            (detail as { residentFontData?: Record<string, unknown> })
                .residentFontData ??
            (detail as { babelfontData?: Record<string, unknown> })
                .babelfontData;
        const localSparse = (
            detail as {
                localSparse?: {
                    bootstrap: LocalSparseBootstrapPayload;
                    initialGlyphs: Array<Record<string, unknown>>;
                };
            }
        ).localSparse;
        if (residentFontData) {
            fontManager!.adoptResidentFont(
                residentFontData,
                detail.path,
                detail.sourcePlugin,
                detail.fileHandle,
                detail.directoryHandle
            );
        } else {
            if (localSparse) {
                await fontManager!.loadFontSparse(
                    localSparse.bootstrap,
                    localSparse.initialGlyphs,
                    detail.path,
                    detail.sourcePlugin,
                    detail.fileHandle,
                    detail.directoryHandle
                );
            } else {
                await fontManager!.loadFont(
                    detail.babelfontJson,
                    detail.path,
                    detail.sourcePlugin,
                    detail.fileHandle,
                    detail.directoryHandle
                );
            }
        }
        const { sourceSnapshot, handoverId } = detail as {
            sourceSnapshot?: SourceSnapshot;
            handoverId?: string;
        };
        if (sourceSnapshot && fontManager!.currentFont)
            applySourceSnapshot(fontManager!.currentFont, sourceSnapshot);
        window.windowSync?.announceFontHome();
        if (handoverId && fontManager!.currentFont) {
            // Its file lacks at least one change, and nobody knows which.
            fontManager!.currentFont.documentState.noteChange();
            void finishFontHandover(handoverId).catch((error: unknown) => {
                console.warn(
                    '[FontManager]',
                    'Removing the handed-over font from storage failed:',
                    error
                );
            });
        }
        if (!isActiveOpenSession(openSessionId)) return;
        emitOpenLifecycle(openSessionId, 'loadFontComplete', {
            openedAt
        });
        releaseStartupInteractivity(openSessionId, 'font-model-ready');
        if (
            fontOpenSessionState.kind === 'loading' &&
            fontOpenSessionState.openSessionId === openSessionId
        ) {
            fontOpenSessionState.modelLoaded = true;
            void finalizeStartupReadiness(openSessionId);
        }
        // Trigger initial editing compile asynchronously (overlapped with
        // `onOpened()` UI chrome refresh) without blocking font adoption,
        // bridge initialization, or live-session attachment on compiler worker
        // WASM readiness.
        emitOpenLifecycle(openSessionId, 'editingCompileStart');
        void (async () => {
            if (!(await fontCompilationReady())) return;
            if (!isActiveOpenSession(openSessionId)) return;
            window.addEventListener(
                'editingFontCompiled',
                () => {
                    const editingCompileElapsedMs =
                        performance.now() - openedAt;
                    emitOpenLifecycle(openSessionId, 'editingCompileComplete', {
                        elapsedMs: editingCompileElapsedMs
                    });
                },
                { once: true }
            );
            await fontManager!.compileEditingFont();
        })().catch((error) => {
            console.error(
                '[FontManager]',
                'Initial editing compile failed:',
                error
            );
        });
        // Update display concurrently while the worker compiles the editing font
        await fontManager!.onOpened();
        if (!isActiveOpenSession(openSessionId)) return;
        emitOpenLifecycle(openSessionId, 'onOpenedComplete');
        const activeSessionForTimer = getActiveOpenSession(openSessionId);
        if (activeSessionForTimer) {
            activeSessionForTimer.timeoutId = window.setTimeout(() => {
                const currentSession = getActiveOpenSession(openSessionId);
                if (!currentSession) return;
                const startupFinalizeStarted =
                    currentSession.kind === 'finalizing';
                const canvasReady =
                    currentSession.kind === 'loading'
                        ? currentSession.canvasReady
                        : true;
                emitOpenLifecycle(
                    openSessionId,
                    'startup-ready-timeout-waiting',
                    {
                        canvasReady,
                        startupFinalizeStarted
                    }
                );
                // The deadline releases without waiting for the restore: parts
                // of it wait for animation frames, which a background tab or
                // hidden pane never runs, so waiting here held `fontReady` back
                // for good.
                if (window.glyphCanvas && !startupFinalizeStarted) {
                    void ensureStartupStateReady(window.glyphCanvas).catch(
                        (error) => {
                            console.warn(
                                '[FontManager]',
                                'Startup state restore failed after the startup deadline:',
                                error
                            );
                        }
                    );
                }
                void releaseStartupGates(
                    openSessionId,
                    'startup-ready-timeout'
                );
            }, 8000);
        }
    } catch (error) {
        void releaseStartupGates(openSessionId, 'error', false);
        timelineMark('font.openSession.error');
        console.error('[FontManager]', 'Failed to initialize font manager:');
        console.error(
            '[FontManager]',
            'Error message:',
            error instanceof Error ? error.message : String(error)
        );
        console.error(
            '[FontManager]',
            'Error stack:',
            error instanceof Error ? error.stack : 'No stack'
        );
        console.error('[FontManager]', 'Raw error object:', error);
        // A failed open stays visible, not only in the console.
        sidebarErrorDisplay.showError(error, 'editing', { sticky: true });
    }
});
