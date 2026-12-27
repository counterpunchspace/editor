import { MAX_YJS_PACKET_BYTES } from './generated/collab-protocol-limits';
import { isRecord as isPlainRecord } from './type-guards';
import {
    collaboratorTouchPathForEntry,
    conflictTouchPathsForEntry,
    createHistoryPathOverlapMatcher,
    drawingSetChangeGlyphName,
    entryChangesDrawingSet,
    historyEntryChangesInterpolationStructure,
    historyPathSegments,
    historyPathSegmentsOverlap,
    isBackgroundDrawingEntry,
    isDrawingPathInGlyphSet
} from './history-conflict-policy';
export { historyEntryChangesInterpolationStructure };
import {
    changeLogEntryApproxBytesCache,
    cloneChangeLogEntryForHistoryAction,
    compactChangeLogEntryForStorage,
    computeChangeLogTrimCutoff,
    estimateValueApproxBytes,
    getChangeLogEntryApproxBytes,
    getEffectiveEmissionEntries,
    getSemanticEntriesForHistoryItem,
    shiftCollaboratorDrawingSetTouchesAfterTrim,
    shiftCollaboratorTouchesAfterTrim,
    shiftDroppedCollaboratorTouchSeqAfterTrim,
    summarizeCollaborationLogValue
} from './change-log-storage-policy';
export { estimateValueApproxBytes };
import {
    assertDrawingInvariants,
    coerceFontGlyphSnapshots,
    coerceGlyphDrawingSnapshots,
    DrawingInvariantError,
    indexSnapshotsByKey,
    normalizeDrawingStationSnapshot,
    normalizeFontSnapshot,
    normalizeGlyphSnapshot,
    prepareNormalizedDrawingSnapshot,
    type StationNameRecord
} from './snapshot-normalization-policy';
export { DrawingInvariantError };
import { fromYDrawingWithoutFormatSpecific } from './yjs-prelim';
import { parseFeatureVariationGlyphName } from './babelfont-model';
import * as Y from './rust-yrs';
import {
    extractRootMapStringValuesV1,
    getCollectedEncodedByteLength,
    inspectYjsUpdateV1
} from './rust-yrs';
import { assertCompileStamp } from './edit-intent';
import {
    rebasePythonExecutionBaseline,
    rebasePythonExecutionBaselineInPlace
} from './python-execution-baseline';
import {
    jsonToCoreFontMap,
    fillGlyphYMap,
    fillGlyphYMapFromRustDoc,
    fromYDrawing,
    fromYType,
    toYType,
    setYPath,
    setYDrawingNodePositionsBatch,
    deleteYPath,
    getYPath,
    DRAWING_NODE_POSITIONS_KEY,
    normalizeValueForYDocWrite,
    INDEXED_MAP_KEYS,
    readLiveIndexedPairIds,
    stabilizeIndexedMapPath,
    diffYArray,
    applyIndexedMapArray as applyIndexedMapArrayToYMap,
    ensureGlyphDrawingsMap,
    createGlyphDrawingsMap,
    drawingToYMap,
    replaceYMapContents,
    YMAP_INFRASTRUCTURE_KEYS,
    DRAWING_FORMAT_SPECIFIC_KEY,
    DRAWING_OFFSET_KEY,
    GLYPH_FORMAT_VERSION_KEY,
    writeDrawingFormatSpecific,
    buildDrawingDiffDelta,
    buildDrawingDiffDeltaWithOldValues,
    computeYDrawingFingerprint,
    mergeDrawingDeltaIntoYMap,
    settleYDrawingFromRustDoc
} from './change-bridge-ydoc';
import {
    assertDrawingGeometryComplete,
    DrawingGeometryIntegrityError,
    readDrawingGeometry,
    writeDrawingGeometry
} from './change-bridge-ydoc';
import {
    describeDrawingStationViolation,
    omitRestingDrawingRuntimeKeys,
    RESTING_DRAWING_IDENTITY_KEYS,
    RESTING_DRAWING_RUNTIME_KEYS,
    toRestingDrawingJson
} from './resting-drawing-json';
import {
    NON_UNDO_COMPILE_CHANGE_SOURCES,
    type ChangeLogEntry,
    type ChangeOp,
    type HistoryStackItem,
    type HistoryUndoSurface,
    type UndoScope,
    type UndoSurfaceAffinity,
    type WorkerReplayTarget,
    type GlyphRename,
    getActiveHistoryItemsAfterReadOnly,
    getEarlierHistoryItemsWithChangedStateSinceReadOnly,
    createLogEntry,
    deriveGlyphName,
    deriveDrawingId,
    deriveGlyphNameFromPath,
    deriveGlyphNamesFromPaths,
    deriveDrawingIdFromPath,
    deriveDrawingIdsFromPaths,
    deriveObjectInfoFromPath,
    COMPACT_REPLAY_JSON_THRESHOLD_BYTES,
    compactReplayValueIfLarge,
    getDrawingTouchKey,
    historyReplayValue,
    isCompactReplayJsonValue,
    isSnapshotRootPath,
    unpackReplayValue,
    getPathSegments,
    invalidateHistoryStateCache,
    isReplayableHistoryEntry,
    joinPathWithGlyphSeparator,
    normalizeWorkerReplayTargets,
    normalizeGlyphRenames,
    glyphRenamesForHistoryAction,
    normalizeChangeLogEntry,
    resolveCollaborationOriginatingDrawing,
    resolveCommitOriginatingDrawing,
    resolveHistoryTargetItem,
    resolveUndoSurfaceAffinity,
    resetLogCounter,
    isDerivedDrawingChangePath,
    isKerningGroupPath,
    isSidebearingKeyMetadataPath,
    isStationKerningPath
} from './change-log';
import type { Babelfont } from './babelfont';
import { Logger } from './logger';
import {
    clearRustGlyphFormatSpecific,
    closeRustDoc,
    computeRustDocDrawingFingerprint,
    copyRustDoc,
    createRustDocRootView,
    encodeJsonMapUpdateV1InRust,
    getRustDocBackend,
    getRustDocHandle,
    getRustDocMetaRevision,
    getRustDocPath,
    getRustDocRevision,
    getRustGlyphLayerCount,
    hydrateCloudGlyphsBatchInRust,
    type HydratedCloudGlyphBatchEntry,
    hydrateLocalGlyphsBatchInRust,
    hydrateLocalGlyphsFromSharedWorkerInRust,
    invalidateGlyphReadWindowEntry,
    openRustDoc,
    reorderRustGlyphs,
    spliceArrayDiscard,
    syncReadWindowAfterDirectGlyphWrite,
    yrsDrawingToRustDoc
} from './rust-doc-store';
import {
    canonicalDrawing,
    describeDrawingDifference,
    drawingFingerprint,
    isCollabTraceOn,
    recordCollabTrace
} from './collab-trace';
enum ApplyKind {
    Local = 'local',
    Remote = 'remote',
    Silent = 'silent',
    UndoRedo = 'undo-redo',
    CatchUp = 'catch-up',
    ManualEmit = 'manual-emit'
}
import APP_SETTINGS from './settings';
import {
    CloudSendHold,
    EditBurstTracker,
    type EditBurst,
    type HeldCloudPacket
} from './edit-burst';
import {
    EnvelopeTooLargeError,
    mergeEnvelopesForWire
} from './cloud-envelope-budget';
import { pushCollabIntegrityEvent } from './cloud-collab-integrity-debug';
import {
    base64ToBytes,
    bytesToBase64,
    CloudWalPersistError
} from './cloud-durable-wal';
import {
    collaborationEnvelopeToLogItem,
    collaborationMessageKey,
    createChangeLogEntriesFromCollaborationMessageEnvelope,
    createCollaborationMessageEnvelopeFromChangeLogEntries,
    resolveNamespacedHistoryItemId,
    type CollaborationMessageEnvelope,
    type DerivedForwardChange
} from './collaboration-message';
import { windowRole } from './window-role';
import {
    cloneJsonValue,
    computeDrawingFingerprintFromJson,
    isDeepEqual,
    isEmptyYjsUpdate,
    withSuppressedModelRecording,
    pathHasSubtractionFlag
} from './babelfont-model';
import { diffFontDataToPatchPairs } from './font-data-diff';
import { getUndoRedoContext } from './undo-redo-context';
import {
    stampImmutableGlyphIds,
    applyCloudOwnedData,
    ensureImmutableGlyphId,
    listGlyphRecords,
    catalogFromCoreJson,
    isCatalogTombstone,
    CLOUD_PLUGIN_OWNED_KEY,
    CORE_CODEPOINT_INDEX_KEY,
    CORE_GLYPH_CATALOG_KEY,
    type CloudOwnedFontData,
    type GlyphCatalogEntry
} from './filesystem-plugins/cloud-glyph-catalog';
import {
    buildFontDepsForGlyphWithIndex,
    buildFontDepsIndex,
    catalogNameIndexFromEntries,
    catalogEntriesForDepsParse,
    parseMetricsKeyReferencedNames,
    patchSourceEdges,
    readFontDepsIndex,
    sparseReverseDependentIds,
    sparseWriteClosureIds,
    writeCompleteFontDepsIfLoaded,
    writeFontDepsYMap,
    type FontDepsIndex
} from './filesystem-plugins/cloud-font-deps';
import { sanitizeGlyphEmptyReferenceComponents } from './local-sparse-hydrator';
import {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    GLYPH_REVISIONS_KEY,
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY,
    glyphDocumentId,
    glyphIdFromDocumentId,
    type EncodedShard
} from './filesystem-plugins/cloud-document-set';
import {
    CATALOG_ROOT_KEY,
    FEATURES_ROOT_KEY,
    FONT_FEATURES_DOCUMENT_ID,
    FORWARDED_ROOT_KEY,
    KERNING_ROOT_KEY,
    LAYOUT_MAP_KEY,
    LAYOUT_MOVED_FROM_KEY,
    LAYOUT_SEEDS_KEY,
    catalogRoomFor,
    catalogRoomIds,
    codepointIndexFromCatalog,
    isLayoutDocumentId,
    kerningRoomFor,
    kerningRoomIds,
    kerningFieldDirection,
    kerningFieldForDirection,
    kerningKey,
    layoutDocumentIds,
    layoutDocumentKind,
    layoutTopLevelKey,
    parseKerningKey,
    parseRoomLayout,
    type KerningDirection,
    catalogBucketOfDocument,
    type RoomLayout
} from './filesystem-plugins/cloud-room-layout';
import {
    forwardedValueMatches,
    forwardedValueOf,
    isUntouchedSeedEntry,
    keysChangedSinceSnapshot,
    stableJson,
    yValueJson,
    type MovedRoomRecord,
    type SeededRoomRecord
} from './filesystem-plugins/cloud-room-move';
import { flattenKerningMap } from './delete-glyphs-preflight';
import {
    DocumentStateNotLoadedError,
    applyUpdateWithIntegrity,
    applyUpdatesWithIntegrity,
    assertCompleteGlyphState,
    assertDocumentWritable,
    clearBrokenDocumentScope,
    createBrokenDocumentScope,
    isDocumentBroken,
    isDocumentIdBroken,
    markDocumentBroken
} from './yjs-update-integrity';
import {
    assertDocumentNotBroken,
    assertEncodableDocumentState,
    assertEncodableLiveDoc
} from './cloud-document-encode-gate';
import {
    estimatePendingShardBytes,
    measureShardBytesForSubmit,
    evaluateCollabSubmit,
    type CollabSubmitDecision,
    type CollabSubmitRequest
} from './filesystem-plugins/cloud-shard-limits';
import {
    computeDrawingRecompositionClosure,
    deriveEditKindsFromChangeLogEntries,
    listAutomaticLigatureGlyphNames,
    shouldResettleDerivedDrawingsOnHistoryReplay,
    type FontModelLike
} from './recomposition-closure';

const console = new Logger('PatchSyncEngine');

function collectKerningPairsByBucket(
    layout: RoomLayout,
    stations: unknown,
    includeEmptyRooms = false
): Map<string, Map<string, unknown>> {
    const byBucket = new Map<string, Map<string, unknown>>();
    if (includeEmptyRooms) {
        for (const documentId of kerningRoomIds(layout))
            byBucket.set(documentId, new Map());
    }
    for (const station of Array.isArray(stations) ? stations : []) {
        const record = (station ?? {}) as Record<string, unknown>;
        const stationId = typeof record.id === 'string' ? record.id : '';
        if (!stationId) continue;
        for (const direction of ['l', 'r'] as const) {
            const pairs = flattenKerningMap(
                record[kerningFieldForDirection(direction)]
            );
            for (const [pair, value] of Object.entries(pairs)) {
                const documentId = kerningRoomFor(layout, pair);
                let bucket = byBucket.get(documentId);
                if (!bucket) {
                    if (includeEmptyRooms) continue;
                    bucket = new Map();
                    byBucket.set(documentId, bucket);
                }
                bucket.set(kerningKey(stationId, direction, pair), value);
            }
        }
    }
    return byBucket;
}

function mergeBurstEnvelopes(
    envelopes: CollaborationMessageEnvelope[],
    documentId: string,
    isBurst: boolean
): CollaborationMessageEnvelope {
    const requireMerged = (
        merged: CollaborationMessageEnvelope | null
    ): CollaborationMessageEnvelope => {
        if (!merged) {
            throw new Error(
                `[PatchSyncEngine] Held packets for “${documentId}” have no envelope to merge.`
            );
        }
        return merged;
    };
    if (!isBurst)
        return requireMerged(mergeEnvelopesForWire(envelopes, { documentId }));
    const collapsed: CollaborationMessageEnvelope['changes'] = [];
    for (const change of envelopes.flatMap((envelope) => envelope.changes)) {
        const previous = collapsed[collapsed.length - 1];
        if (
            previous &&
            previous.op === 'set' &&
            change.op === 'set' &&
            previous.path === change.path &&
            !previous.glyphRenames &&
            !change.glyphRenames
        ) {
            collapsed[collapsed.length - 1] = {
                ...previous,
                replayNewValue: change.replayNewValue
            };
            continue;
        }
        collapsed.push(change);
    }
    const [first, ...rest] = envelopes;
    const merged = requireMerged(
        mergeEnvelopesForWire(
            [
                { ...first, changes: collapsed },
                ...rest.map((envelope) => ({ ...envelope, changes: [] }))
            ],
            { documentId }
        )
    );
    return { ...merged, summary: first.summary, label: first.label };
}

type Unsafe = ReturnType<typeof JSON.parse>;
type YjsUpdate = Uint8Array<ArrayBufferLike>;

/** An undo or redo resolved and checked before it writes anything. */
type PreparedHistoryReplay = {
    /** Entries in replay order. */
    replayEntries: ChangeLogEntry[];
    resettleDerivedDrawings: boolean;
    itemRenames: GlyphRename[];
    /** Entries per document, font-core first; every document is held here. */
    buckets: Array<[string, ChangeLogEntry[]]>;
};

/** A copy of the engine's glyph name index (see `_snapshotGlyphNameMaps`). */
type GlyphNameMapsSnapshot = {
    idByName: Map<string, string>;
    nameById: Map<string, string>;
    retiredIdByName: Map<string, string>;
    removedNameById: Map<string, string>;
    pendingDestroyedIds: Set<string>;
};
type OptionalDrawingField = 'anchors' | 'guides' | 'format_specific';

type DrawingSnapshotSyncTarget = WorkerReplayTarget & {
    drawingJson: unknown;
    authoritativeOptionalDrawingFields?: readonly OptionalDrawingField[];
};

export type { ChangeLogEntry } from './change-log';

/** Hears of a glyph or layout document that is now held in this window. */
export type DocumentLoadedListener = (documentId: string) => void;
/**
 * Hears that a font became read-only (the reason shown with refused edits)
 * or writable again (null), from setReadOnly or destroy.
 */
export type ReadOnlyChangedListener = (reason: string | null) => void;

/** What a listener may need to know about the commit behind a packet. */
export type LocalUpdateMeta = {
    /** The edit burst the packet belongs to; null for a one-off edit. */
    burstKey: string | null;
    /** Glyph rows a glyph-revision stamp announces (main holds it for them). */
    dependsOn?: string[];
};

export type LocalUpdateListener = (
    update: YjsUpdate,
    collaborationMessage?: CollaborationMessageEnvelope | null,
    changeLogEntries?: ChangeLogEntry[],
    documentId?: string,
    meta?: LocalUpdateMeta
) => void;

/**
 * Listeners flagged `cloud` send packets to the room. The engine hands them
 * a burst’s packets once, merged, after the burst ends; every other
 * listener sees each packet at once.
 */
export type LocalUpdateListenerOptions = { cloud?: boolean };

/** Compile source stamped on changes that reload a font's own files. */
export const EXTERNAL_SOURCE_RELOAD_SOURCE = 'external-source-reload';

/** Compile source stamped on what a collaborator catch-up changed here. */
export const CATCH_UP_COMPILE_SOURCE = 'remote-catch-up';

/** A resident document as it was before a catch-up applied. */
type CatchUpDescription =
    | { kind: 'glyph'; glyphId: string; snapshot: Record<string, unknown> }
    | { kind: 'core'; snapshot: Record<string, unknown> }
    | { kind: 'layout'; keys: string[]; snapshot: Record<string, unknown> };

export type CommittedChangeOrigin = 'local' | 'remote';

/** Several documents emitted by one commit, so UI can refresh once. */
export type CommittedUiBatch = {
    id: string;
    index: number;
    count: number;
    /** True when every packet in the batch carries the exact same entries array. */
    sharedEntries?: boolean;
};

/**
 * Position of a packet inside a commit that renames glyphs across several
 * documents. The worker cannot validate such a rename one shard at a time.
 */
export type WorkerRenameBatchPart = 'partial' | 'last';

/** Per-commit work shared by the packets of one multi-document emit. */
type SharedLocalEmission = {
    /** First packet's envelope; later packets copy it with their sequence. */
    envelope?: CollaborationMessageEnvelope | null;
    forwardChanges?: DerivedForwardChange[];
    /** Unwrapped emission entries shared across all packets in the batch. */
    effectiveEntries?: ChangeLogEntry[];
    /** Entries that describe each packet; null keeps the full commit. */
    entriesByDocument: Map<string, ChangeLogEntry[]> | null;
};

interface LocalUpdateEmissionOptions {
    dependsOn?: string[];
    skipCollaborationLog?: boolean;
    uiBatch?: CommittedUiBatch;
    renameBatch?: WorkerRenameBatchPart;
    sharedEmission?: SharedLocalEmission;
    /**
     * Entries that describe the packet on the wire only. This
     * window's worker and committed-change listeners still see
     * `changeLogEntries` (derived data such as font-deps).
     */
    envelopeEntries?: ChangeLogEntry[];
}

export type YjsWorkerCallback = (
    update: YjsUpdate,
    changeLogEntries: ChangeLogEntry[],
    documentId?: string,
    options?: {
        renameBatch?: WorkerRenameBatchPart;
        origin?: 'local' | 'remote';
        uiBatch?: CommittedUiBatch;
    }
) => void;

export type CatchUpReconciliationTopology = {
    glyphAdded: string[];
    glyphRemoved: string[];
    glyphOrderChanged: boolean;
    layoutKeysChanged: string[];
};

export type CatchUpReconciliationEvent = {
    documentId: string;
    kind: 'core' | 'layout' | 'glyph';
    update: YjsUpdate;
    firstTimeHydration: boolean;
    topology: CatchUpReconciliationTopology;
    affectedGlyphNames: string[];
    pythonRebasePaths: string[];
    committedEntries: ChangeLogEntry[];
    fromCollaborator: boolean;
};

export type CatchUpReconciliationCallback = (
    event: CatchUpReconciliationEvent
) => void;

export type CommittedChangeListener = (
    entries: ChangeLogEntry[],
    context: {
        origin: CommittedChangeOrigin;
        update: YjsUpdate;
        documentId?: string;
        uiBatch?: CommittedUiBatch;
        /** A collaborator’s live packet, not a catch-up or a linked window’s own edit. */
        fromCollaborator?: boolean;
        /** This user's edit relayed from a linked window (main window only). */
        fromLinkedWindow?: boolean;
        /** True when a catalog sync dropped, aliased, or materialized glyphs in fontRecord.glyphs (PM-304). */
        catalogMutatedGlyphs?: boolean;
        /**
         * Nothing was written and no packet went anywhere: an edit whose
         * drawings already matched their documents. Listeners refresh
         * compile and caches for the entries' replay targets only.
         */
        localOnly?: boolean;
    }
) => void;

/**
 * Why the engine replaced model glyph or drawing data with what the
 * documents hold.
 */
export type GlyphModelRebuildCause =
    | 'remote-update'
    | 'catch-up'
    | 'checkpoint'
    | 'snapshot'
    | 'rebaseline'
    | 'hydrate'
    | 'unload'
    | 'submit-refused'
    | 'read-only-refused'
    | 'null-commit-read-back'
    | 'history-replay'
    | 'external-reload'
    | 'deferred-after-sync'
    | 'read-back';

export type GlyphModelRebuildEvent = {
    /** Glyphs whose model data is replaced; null when any glyph may be. */
    glyphs: string[] | null;
    cause: GlyphModelRebuildCause;
};

/**
 * Runs synchronously before the engine replaces model data, so an editor
 * can commit an edit it still holds (a debounced keyboard preview) first.
 */
export type BeforeGlyphModelRebuildListener = (
    event: GlyphModelRebuildEvent
) => void;

/** Runs after the engine replaced model glyph or drawing data. */
export type GlyphModelRebuiltListener = (event: GlyphModelRebuildEvent) => void;

/** An undo or redo that did not happen, or failed part way. */
export type HistoryReplayProblem =
    | {
          kind: 'blocked';
          reason: 'collaborator-edit' | 'document-not-loaded';
          historyAction: string;
          historyItemId: string;
          documentIds?: string[];
      }
    | {
          kind: 'failed';
          historyAction: string;
          historyItemId: string;
          reason: string;
          documentIdsNotRolledBack: string[];
          /**
           * The own history item id of the undo or redo entry this window
           * took out of its change log; absent when nothing was taken out.
           * Linked windows take the same entry back (`takeBackHistoryEntry`).
           */
          takenBackHistoryItemId?: string;
      };

/**
 * A failed undo or redo another window took back (see window-sync): this
 * window removes the same relayed control entry from its change log.
 */
export type HistoryEntryTakeBack = {
    historyAction: 'undo' | 'redo';
    /** The history item the failed undo or redo was for. */
    targetHistoryItemId: string;
    /** The taken-back entry's own history item id, when it is known. */
    entryHistoryItemId: string | null;
    /** The window whose replay failed: the entry's author. */
    windowId: string;
};

export type HistoryReplayProblemListener = (
    problem: HistoryReplayProblem
) => void;

/** A model-rebuild scope: what it replaced, and whether it is reported. */
type GlyphModelRebuildScope = {
    cause: GlyphModelRebuildCause;
    silent: boolean;
    glyphs: Set<string>;
    all: boolean;
};

/** Own glyph revisions remembered to ignore their echo from the feed. */
const MAX_OWN_GLYPH_REVISIONS = 20_000;

/**
 * How long a feed revision waits for the rest of its commit. Each glyph room
 * reports its own write, so a composite's revision can arrive before its
 * base glyph's; it matches the longest time a remote cascade preview waits.
 */
export const GLYPH_REVISION_COMMIT_HOLD_MS = 10_000;

/**
 * The commit a revision token belongs to. A commit that writes several
 * glyphs gives them consecutive clocks and names the range in each token:
 * `<windowId>:<clock>/<first>-<last>`. Null for a single-glyph commit.
 */
function glyphRevisionCommit(revision: string): {
    key: string;
    author: string;
    first: number;
    last: number;
    size: number;
} | null {
    const match = /^(.+):(\d+)\/(\d+)-(\d+)$/.exec(revision);
    if (!match) return null;
    const first = Number(match[3]);
    const last = Number(match[4]);
    const size = last - first + 1;
    if (!(size > 1) || size > 100_000) return null;
    return {
        key: `${match[1]}:${first}-${last}`,
        author: match[1],
        first,
        last,
        size
    };
}

function glyphRevisionSingleClock(
    revision: string
): { author: string; clock: number } | null {
    const match = /^(.+):(\d+)$/.exec(revision);
    if (!match) return null;
    const clock = Number(match[2]);
    if (!Number.isSafeInteger(clock)) return null;
    return { author: match[1], clock };
}

/** A feed revision and when it arrived, for ordering late releases. */
type HeldGlyphRevision = { glyphId: string; revision: string; arrival: number };

/**
 * Glyph revisions from the room's revision feed. `initial` marks the first
 * page after opening: a snapshot to compare against, not a list of changes.
 */
export type GlyphRevisionFeedListener = (
    glyphIds: string[],
    options: { initial: boolean }
) => void;

export class MetadataFreeRemoteUpdateError extends Error {
    constructor() {
        super(
            'Refusing metadata-free non-noop remote Yjs update; semantic metadata is required for scoped model and compile convergence'
        );
        this.name = 'MetadataFreeRemoteUpdateError';
    }
}

/**
 * A local edit was refused because the font is read-only in this window:
 * the user lost write access (or only ever had read access). Separate from
 * a broken document: nothing is damaged, and edits from collaborators keep
 * arriving. Nothing is written or sent.
 */
export class ReadOnlyFontError extends Error {
    readonly reason: string;
    constructor(reason: string, context: string) {
        super(
            `This font is read-only: ${reason} Your ${context} was not made.`
        );
        this.name = 'ReadOnlyFontError';
        this.reason = reason;
    }
}

export type CollaborationLogItem = {
    id: string;
    direction: 'local' | 'remote';
    timestamp: number;
    transactionDurationMs: number | null;
    summary: string;
    label: string | null;
    source: string;
    editSource: string | null;
    windowId: string | null;
    windowRoleLabel: string;
    historyItemId: string;
    promptGroupId: string | null;
    groupedMessageCount?: number;
    historyAction: 'change' | 'undo' | 'redo';
    targetHistoryItemId: string | null;
    undoScope: UndoScope;
    undoSurfaceAffinity: UndoSurfaceAffinity | null;
    historyTargetKey: string | null;
    historyTargetLabel: string | null;
    originatingGlyphName: string | null;
    originatingLayerId: string | null;
    updateByteLength: number;
    updateBase64Preview: string;
    changedGlyphNames: string[];
    changedLayerIds: string[];
    workerReplayTargets: WorkerReplayTarget[];
    /** The envelope named every glyph of its document (see the envelope). */
    allGlyphsChanged?: true;
    changes: CollaborationMessageEnvelope['changes'];
    derivedForwardChanges: DerivedForwardChange[];
};

type SyntheticChangeOperation = {
    op: ChangeOp;
    path: (string | number)[];
    oldValue: unknown;
    newValue: unknown;
    editSource?: string | null;
    compileChangeSource?: string | null;
    compileEditType?: string | null;
    visualAnchorSide?: 'left' | 'right' | null;
    workerReplayTargets?: WorkerReplayTarget[];
    glyphRenames?: GlyphRename[];
};

export type BatchApplyMode =
    'default' | 'font-snapshot' | 'glyph-snapshot' | 'drawing-snapshot';

export type TransactionBufferedOperation = SyntheticChangeOperation & {
    applyPath?: (string | number)[];
    applyOldValue?: unknown;
    applyNewValue?: unknown;
    applyMode?: BatchApplyMode;
    originatingGlyphName?: string | null;
    originatingLayerId?: string | null;
};

export type TransactionCommitResult = {
    changeLogEntries: ChangeLogEntry[];
    workerReplayTargets: WorkerReplayTarget[];
    changedGlyphNames: string[];
    changedLayerIds: string[];
};

export type ExternalSourceReloadResult = {
    status: 'committed' | 'noop' | 'stale';
    commit: TransactionCommitResult | null;
};

type TransactionFinalizer = (
    operations: TransactionBufferedOperation[],
    context: {
        label: string | null;
        transactionId: number | null;
        historyItemId: string | null;
        historyTarget: TransactionHistoryTarget | null;
        intents: Record<string, unknown>;
    }
) => TransactionBufferedOperation[] | null | undefined;

/**
 * Origin token used by Yjs transactions that represent same-user edits.
 * Linked windows should all be able to undo these changes.
 */
const USER_EDIT_ORIGIN = 'user-edit';
/** Change-log path describing a font-deps packet on the wire. */
export const FONT_DEPS_ENTRY_PATH = 'fontDeps';
const SYSTEM_REMOTE_ORIGIN = 'system-remote';
/** A peer’s or linked window’s update applied by applyRemoteUpdate. */
const PEER_REMOTE_ORIGIN = 'peer-remote';
const HISTORY_REPLAY_ORIGIN = 'history-replay';
const FONT_EDIT_ORIGIN = 'font-edit';

/**
 * True when `transaction` changed `doc`: a new struct or a deletion. Read
 * after a throw inside it, to tell a refusal before any write (the document
 * is whole) from one after a partial write.
 */
function transactionWroteSomething(
    doc: Y.Doc,
    transaction: Y.Transaction
): boolean {
    if (transaction.deleteSet.clients.size > 0) return true;
    for (const [client, clock] of Y.decodeStateVector(
        Y.encodeStateVector(doc)
    )) {
        if (clock > (transaction.beforeState.get(client) ?? 0)) return true;
    }
    return false;
}

const GLYPH_EDIT_ORIGIN = 'glyph-edit';
/** Remote cloud applies; never treated as a local edit origin. */
const CLOUD_REMOTE_ORIGIN = 'cloud-remote';
/** Edits carried over from a rebase's old rooms; sent explicitly. */
const LAYOUT_FORWARD_ORIGIN = 'layout-forward';

/**
 * Origins of updates that came from somewhere else: the room, a peer, a
 * catch-up, a checkpoint or a linked window. Every other update a document
 * emits is this window’s own and goes to its outbox, whatever
 * `transaction.local` says (Yjs sets it false for every applied update,
 * worker edits included).
 */
const NETWORK_ORIGINS: ReadonlySet<unknown> = new Set<unknown>([
    SYSTEM_REMOTE_ORIGIN,
    PEER_REMOTE_ORIGIN,
    CLOUD_REMOTE_ORIGIN
]);

/** An empty Yjs v1 update: no structs, no deletions. */
const EMPTY_YJS_UPDATE: YjsUpdate = new Uint8Array([0, 0]);

function assertCloudAssetMutable(): void {
    if (window.cloudPlugin?.canMutateCurrentAsset?.() === false)
        throw new Error('Cloud asset is read-only');
}

export type ApplyRemoteUpdateOptions = {
    captureInUndo?: boolean;
    /**
     * The update is another person’s edit (from the cloud room), not one
     * relayed from this user’s own linked window. Undo must not overwrite it.
     */
    fromCollaborator?: boolean;
    /**
     * The update is this user's edit made in a linked window, which this
     * main window relays to the cloud: its catalog and deps projections are
     * this window's to write, as for its own edits.
     */
    fromLinkedWindow?: boolean;
    /**
     * The update is one of this user's unsent edits, restored from the
     * write-ahead log. It applies only to a document whose state from the
     * room is loaded here; otherwise a `DocumentStateNotLoadedError` is
     * thrown before anything is applied, and nothing is marked broken.
     */
    restoredUnsentEdit?: boolean;
};

/** Most recent collaborator-touched paths kept for the undo guard. */
const MAX_COLLABORATOR_TOUCHES = 2000;

type KerningPairTarget = {
    stationIndex: number;
    kerningField: 'kerning' | 'kerning_rtl';
    pair: string;
};

function parseKerningPairTarget(
    pathSegments: ReadonlyArray<string | number>
): KerningPairTarget | null {
    if (pathSegments.length !== 4 || pathSegments[0] !== 'masters') return null;
    const stationIndex = Number(pathSegments[1]);
    const field = pathSegments[2];
    if (
        !Number.isInteger(stationIndex) ||
        stationIndex < 0 ||
        String(stationIndex) !== String(pathSegments[1]) ||
        (field !== 'kerning' && field !== 'kerning_rtl') ||
        typeof pathSegments[3] !== 'string' ||
        pathSegments[3].length === 0
    )
        return null;
    return {
        stationIndex,
        kerningField: field,
        pair: pathSegments[3]
    };
}

function collectSidebearingKeyMetadataGlyphNames(
    entries: ReadonlyArray<ChangeLogEntry>
): Set<string> {
    const glyphNames = new Set<string>();
    for (const entry of entries) {
        if (isSidebearingKeyMetadataPath(entry.path)) {
            const glyphName = deriveGlyphNameFromPath(entry.path);
            if (glyphName) glyphNames.add(glyphName);
        }
    }
    return glyphNames;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
    return isPlainRecord(value) ? value : {};
}

const GLYPH_REVISION_ORIGIN = 'glyph-revision-signal';
const DRAWING_EDIT_ORIGIN_PREFIX = 'drawing-edit:';

function stateVectorsEqual(left: Uint8Array, right: Uint8Array): boolean {
    return (
        left.length === right.length &&
        left.every((value, index) => value === right[index])
    );
}

/** Whether a history item's own entries already write this glyph drawing. */
function historyItemWritesDrawing(
    item: HistoryStackItem,
    target: WorkerReplayTarget
): boolean {
    return item.entries.some(
        (entry) =>
            deriveGlyphNameFromPath(entry.path) === target.glyphName &&
            (deriveDrawingIdFromPath(entry.path) ?? target.layerId) ===
                target.layerId
    );
}

type UndoTarget = {
    glyphName: string | null;
    layerId: string | null;
};

export type TransactionHistoryTarget = {
    type: 'feature' | 'class' | 'prefix';
    key: string;
    label: string;
};

export type UndoRedoResult = {
    scope: UndoScope;
    glyphName: string | null;
    layerId: string | null;
    historyItem: HistoryStackItem | null;
};

type DrawingFingerprintTarget = {
    glyphName: string;
    layerId: string;
};

type DrawingFingerprintSnapshotEntry = DrawingFingerprintTarget & {
    fingerprint: string | null;
};

type DrawingSyncMetadata = {
    editSource?: string | null;
    compileChangeSource?: string | null;
    compileEditType?: string | null;
    visualAnchorSide?: 'left' | 'right' | null;
    workerReplayTargets?: WorkerReplayTarget[];
    preserveOmittedFields?: boolean;
};

const GRANULAR_DRAWING_ARRAY_KEYS = new Set(['anchors', 'guides']);

function getDrawingManagerKey(glyphName: string, drawingId: string): string {
    return (
        getDrawingTouchKey(glyphName, drawingId) ?? `${glyphName}@@${drawingId}`
    );
}

function getDrawingEditOrigin(glyphName: string, drawingId: string): string {
    return `${DRAWING_EDIT_ORIGIN_PREFIX}${getDrawingManagerKey(glyphName, drawingId)}`;
}

function getDrawingFingerprintTargetKey(
    glyphName: string,
    drawingId: string
): string {
    return getDrawingManagerKey(glyphName, drawingId);
}

function getComponentReferenceFromShape(shape: Unsafe): string {
    if (!shape || typeof shape !== 'object') return '';
    if (
        'Component' in shape &&
        shape.Component &&
        typeof shape.Component === 'object'
    )
        return String((shape.Component as Unsafe).reference || '');
    return String(shape.reference || '');
}

/** Yjs stores glyph codepoints as a membership map (`{ "65": true }`). */
function codepointsAsSortedNumbers(value: unknown): number[] {
    if (Array.isArray(value)) {
        return value
            .map((item) => Number(item))
            .filter((item) => Number.isFinite(item))
            .sort((left, right) => left - right);
    }
    if (value && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>)
            .filter(([, member]) => member === true)
            .map(([key]) => Number(key))
            .filter((item) => Number.isFinite(item))
            .sort((left, right) => left - right);
    }
    return [];
}

function isOmittedCloudOwnedProperty(value: unknown): boolean {
    return (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol'
    );
}

function normalizeCloudOwnedScalar(value: unknown): unknown {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    return value;
}

/**
 * Key-order independent structural equality for catalog and cmap projections.
 * Omits undefined/function/symbol-valued object keys (which Yjs omits),
 * normalizes non-finite numbers and nullish values to null, and compares
 * `codepoints` arrays as sorted numbers — with zero JSON.stringify allocations.
 */
function areCloudOwnedValuesEqual(left: unknown, right: unknown): boolean {
    const a = normalizeCloudOwnedScalar(left);
    const b = normalizeCloudOwnedScalar(right);
    if (a === b) return true;
    if (
        a === null ||
        b === null ||
        typeof a !== 'object' ||
        typeof b !== 'object'
    )
        return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i += 1) {
            if (!areCloudOwnedValuesEqual(a[i], b[i])) return false;
        }
        return true;
    }
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    let aDefinedCount = 0;
    for (const key of Object.keys(aObj)) {
        const rawA = aObj[key];
        if (isOmittedCloudOwnedProperty(rawA)) continue;
        aDefinedCount += 1;
        const rawB = bObj[key];
        if (isOmittedCloudOwnedProperty(rawB)) return false;
        if (key === 'codepoints') {
            if (
                !areCloudOwnedValuesEqual(
                    codepointsAsSortedNumbers(rawA),
                    codepointsAsSortedNumbers(rawB)
                )
            )
                return false;
        } else if (!areCloudOwnedValuesEqual(rawA, rawB)) return false;
    }
    let bDefinedCount = 0;
    for (const key of Object.keys(bObj)) {
        if (!isOmittedCloudOwnedProperty(bObj[key])) bDefinedCount += 1;
    }
    return aDefinedCount === bDefinedCount;
}

/**
 * Central patch processor that keeps Yjs Y.Doc in sync with the
 * babelfont JSON object model.
 */
/**
 * A room's encoded size as the cloud stores and compacts it: deleted content
 * collected. Local documents keep it (gc off), so content deleted in this
 * session, such as a large value replaced by a small one, would otherwise
 * count against the room limit until the window reloads.
 */
function collectedEncodedByteLength(doc: Y.Doc): number {
    if (doc.gc) return Y.encodeStateAsUpdate(doc).byteLength;
    const rustBytes = getCollectedEncodedByteLength(doc);
    if (rustBytes !== null) return rustBytes;
    const collected = new Y.Doc({ gc: true });
    try {
        Y.applyUpdate(collected, Y.encodeStateAsUpdate(doc));
        return Y.encodeStateAsUpdate(collected).byteLength;
    } finally {
        collected.destroy();
    }
}

type PatchSyncTransactionPayload = {
    aborted: boolean;
    restoreModelOnAbort: boolean;
    restoreModelGlyphNames: Set<string>;
    label: string;
    compileChangeSource: string | null;
    compileEditType: string | null;
    id: number;
    startTimeMs: number;
    burst: EditBurst | null;
    historyItemId: string;
    promptGroupId: string | null;
    historySummary: string | null;
    historyTarget: TransactionHistoryTarget | null;
    intents: Record<string, unknown>;
    bufferedOperations: TransactionBufferedOperation[];
    afterOutermostCommit: Array<() => void>;
};

export interface GlyphRevisionSyncWatermark {
    readonly awaiting: readonly string[];
    readonly held: readonly string[];
}
export type ApplyDocumentCatchUpOptions = {
    /**
     * When true, a `DrawingGeometryIntegrityError` raised by post-catch-up
     * geometry validation is rethrown raw without poisoning the document via
     * `markDocumentBroken` or wrapping in `DrawingInvariantError`, allowing
     * callers to retry or wait for missing sibling rows without advancing the
     * catch-up log cursor.
     */
    deferGeometryIntegrityPoison?: boolean;
};

export type PatchSyncTransactionState =
    | { kind: 'idle' }
    | ({ kind: 'open'; depth: number } & PatchSyncTransactionPayload)
    | ({ kind: 'committing' } & PatchSyncTransactionPayload);

/**
 * Serialized author-only undo collaborator-touch state transferred during
 * linked-window full-state bootstrap so newly opened or reloaded linked
 * windows block Undo over collaborator edits identically to main.
 */
export type CollaboratorTouchSnapshot = {
    touches: Array<{
        seq: number;
        path: string;
        isBackground?: boolean;
    }>;
    drawingSetTouches: Array<{
        seq: number;
        glyphName: string;
    }>;
    droppedMaxSeq: number | null;
    stationIdByHistoryEntryId?: Array<[number, string]>;
};

function jsonStringByteLength(str: string): number {
    let bytes = 2; // opening and closing quotes
    const len = str.length;
    for (let i = 0; i < len; i += 1) {
        const code = str.charCodeAt(i);
        if (code === 0x22 || code === 0x5c) {
            bytes += 2;
        } else if (code < 0x20) {
            bytes +=
                code === 0x08 ||
                code === 0x09 ||
                code === 0x0a ||
                code === 0x0c ||
                code === 0x0d
                    ? 2
                    : 6;
        } else if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff) {
            if (i + 1 < len) {
                const next = str.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    bytes += 4;
                    i += 1;
                    continue;
                }
            }
            bytes += 6;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            bytes += 6;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/** Zero-allocation UTF-8 size of a value's JSON (CT-156). */
export function jsonByteLength(value: unknown): number {
    if (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol'
    )
        return 0;
    if (value === null) return 4;
    const kind = typeof value;
    if (kind === 'boolean') return value ? 4 : 5;
    if (kind === 'number') {
        if (!Number.isFinite(value as number)) return 4;
        return String(value).length;
    }
    if (kind === 'string') return jsonStringByteLength(value as string);
    if (kind === 'object') {
        const obj = value as { toJSON?: () => unknown };
        if (typeof obj.toJSON === 'function')
            return jsonByteLength(obj.toJSON());
        if (Array.isArray(value)) {
            let bytes = 2;
            for (let i = 0; i < value.length; i += 1) {
                if (i > 0) bytes += 1;
                const itemBytes = jsonByteLength(value[i]);
                bytes += itemBytes === 0 ? 4 : itemBytes;
            }
            return bytes;
        }
        let bytes = 2;
        let first = true;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (
                v === undefined ||
                typeof v === 'function' ||
                typeof v === 'symbol'
            )
                continue;
            const vBytes = jsonByteLength(v);
            if (vBytes === 0) continue;
            if (!first) bytes += 1;
            first = false;
            bytes += jsonStringByteLength(k) + 1 + vBytes;
        }
        return bytes;
    }
    return 0;
}

/** Size of the largest single string or number in a value: what Yjs cannot split. */
function largestLeafByteLength(value: unknown): number {
    if (Array.isArray(value)) {
        return value.reduce<number>(
            (max, item) => Math.max(max, largestLeafByteLength(item)),
            0
        );
    }
    if (value && typeof value === 'object') {
        return Object.values(value as Record<string, unknown>).reduce<number>(
            (max, item) => Math.max(max, largestLeafByteLength(item)),
            0
        );
    }
    return jsonByteLength(value);
}

export type GlyphShardState =
    | { kind: 'live'; doc: Y.Doc; checkpointSha256: string | null }
    | {
          kind: 'dormant';
          bytes: Uint8Array;
          checkpointSha256: string | null;
          /** Last-known `__sync.revision` cached at park time (`undefined` = unknown). */
          syncRevision?: string | null;
          /** Last-known `glyph.name` cached at park time (`undefined` = unknown). */
          storedName?: string | null;
          /** True when `glyph` Y.Map was empty at park time (deletion integrated). */
          isEmpty?: boolean;
      };

export type HistoryReplayDependentRollback = {
    documentId: string;
    glyphName: string;
    drawingId: string;
    beforeJson: Record<string, unknown>;
};

export type HistoryReplaySessionState =
    | { kind: 'idle' }
    | {
          kind: 'replaying';
          baselines: Set<string>;
          dependentTargets: WorkerReplayTarget[];
          dependentRollbacks: HistoryReplayDependentRollback[];
          preStampedByGlyphId?: Map<string, string>;
      };

export class PatchSyncEngine {
    /** Font-core Yjs document (non-glyph fields + glyphOrder). */
    yDoc: Y.Doc;
    depsDoc: Y.Doc;
    /** Root font map inside the core Y.Doc */
    fontMap: Y.Map<unknown>;
    /**
     * Unified glyph shard residency map: each resident glyph shard is either
     * `live` (decoded Y.Doc) or `dormant` (compact encoded Uint8Array), never
     * both. Paired with `_liveGlyphLruOrder` (bounded to ≤ MAX_LIVE_GLYPH_DOCS)
     * for O(1) LRU touch and eviction.
     */
    private _glyphShards = new Map<string, GlyphShardState>();
    private _liveGlyphLruOrder = new Set<string>();
    /**
     * Dormant shard buffers already verified to have no pending structs or
     * deletions when parked or checked, so `encodeVerifiedDocumentState` skips
     * allocating a probe `Y.Doc` to re-decode them.
     */
    private readonly _verifiedDormantStates = new WeakSet<Uint8Array>();
    /** Public read-only query over a glyph shard's residency state. */
    getGlyphShardState(glyphId: string): GlyphShardState | undefined {
        return this._glyphShards.get(glyphId);
    }
    private _liveGlyphDoc(glyphId: string): Y.Doc | undefined {
        const entry = this._glyphShards.get(glyphId);
        return entry?.kind === 'live' ? entry.doc : undefined;
    }
    private _setLiveGlyphShard(glyphId: string, doc: Y.Doc): void {
        const existing = this._glyphShards.get(glyphId);
        this._glyphShards.set(glyphId, {
            kind: 'live',
            doc,
            checkpointSha256: existing?.checkpointSha256 ?? null
        });
        this._touchLiveGlyphDoc(glyphId);
    }
    /**
     * Stable residency token per loaded document id. Allocated on load/creation
     * or replacement, preserved across `_parkGlyphDoc`/`_wakeGlyphDoc`, and
     * deleted on true unload/destroy so catch-up cursors keyed by residency
     * survive LRU parking.
     */
    private _documentResidencyTokens = new Map<string, object>();
    private _glyphEvictionSuspendDepth = 0;
    private static readonly MAX_LIVE_GLYPH_DOCS = 64;
    private static readonly INITIAL_LIVE_GLYPH_DOCS = 16;
    /** The name each deleted glyph had, to describe its document's last packet. */
    private static readonly MAX_REMOVED_GLYPH_NAMES = 256;
    private static readonly MAX_RETIRED_OR_RENAMED_GLYPHS = 1024;
    private _removedGlyphNameById = new Map<string, string>();
    private _setBoundedMapEntry<K, V>(
        map: Map<K, V>,
        key: K,
        value: V,
        limit: number
    ): void {
        map.delete(key);
        map.set(key, value);
        while (map.size > limit) {
            const oldest = map.keys().next().value as K | undefined;
            if (oldest === undefined) break;
            map.delete(oldest);
        }
    }
    private _rememberRemovedGlyphName(
        glyphId: string,
        glyphName: string
    ): void {
        this._setBoundedMapEntry(
            this._removedGlyphNameById,
            glyphId,
            glyphName,
            PatchSyncEngine.MAX_REMOVED_GLYPH_NAMES
        );
    }
    private _recentShardRenames = new Map<string, string>();
    private _blockedShardPreviousName = new Map<string, string>();
    private _glyphIdByName = new Map<string, string>();
    private _glyphNameById = new Map<string, string>();
    private _docGlyphIndexSource: Unsafe[] | null = null;
    private _docGlyphIndexLength = -1;
    private _docGlyphIndexByName: Map<string, number> | null = null;
    private _docGlyphIndexById: Map<string, number> | null = null;
    private _docGlyphDuplicateIds: Set<string> | null = null;
    /**
     * This window’s updates of each document that no packet has carried yet,
     * in the order Yjs made them. Every outgoing packet is the merge of a
     * document’s queue, so it carries exactly this window’s own structs and
     * deletions, never a diff against a remembered state vector.
     */
    private _outbox = new Map<string, YjsUpdate[]>();
    /**
     * Font-core updates of a room-layout move (adopt, rebase, prune), kept
     * apart until publishAdoptedRoomLayout sends them. Null when no move is
     * in progress.
     */
    private _layoutCoreOutbox: YjsUpdate[] | null = null;
    /** Local font-core updates made while a layout move is pending publish (CT-75). */
    private _deferredCoreAfterLayoutOutbox: YjsUpdate[] = [];
    /** Scoped change-log entries for `_deferredCoreAfterLayoutOutbox` (CT-78). */
    private _deferredCoreEntriesAfterLayout: ChangeLogEntry[] = [];
    /** True while a room-layout move writes font-core. */
    private _capturingLayoutCore = false;
    private _lastEncodedShardBytes = new Map<string, number>();
    private _encodedDocCache = new Map<Y.Doc, Uint8Array>();
    private _encodedDocCacheBytes = 0;
    private static readonly MAX_ENCODED_DOC_CACHE_BYTES = 512 * 1024;
    private _docUpdateUnsubById = new Map<string, () => void>();
    /** Glyph names touched by forward change-log entries (unload guard). */
    private _historyGlyphNames: {
        log: ChangeLogEntry[];
        length: number;
        names: Set<string>;
    } | null = null;
    /** Change log of all recorded changes */
    /**
     * Paths a collaborator changed, with the change-log length at that time.
     * Undo replays stored values, so replaying an item over a later
     * collaborator edit of the same path would silently revert their work.
     */
    private _collaboratorTouches: Array<{
        seq: number;
        path: string;
        segments?: string[];
        isBackground?: boolean;
    }> = [];
    /**
     * Glyphs in which a collaborator added, removed or replaced a drawing,
     * by change-log index. Undoing a structural edit of the glyph’s other
     * drawings after that would leave the new drawing incompatible.
     */
    private _collaboratorDrawingSetTouches: Array<{
        seq: number;
        glyphName: string;
    }> = [];
    /**
     * Highest change-log sequence number of any collaborator touch evicted by
     * `MAX_COLLABORATOR_TOUCHES` capping. Any history item at or before this
     * watermark fails closed on undo/redo overlap checks so cap eviction can
     * never silently bypass author-only undo.
     */
    private _droppedCollaboratorTouchMaxSeq: number | null = null;
    /**
     * Active undo/redo history-replay session: holds room baselines,
     * recomposed dependent targets, and rollback snapshots while replaying.
     */
    private _historyReplaySession: HistoryReplaySessionState = { kind: 'idle' };
    /** Current undo/redo history-replay session state. */
    get historyReplaySessionState(): HistoryReplaySessionState {
        return this._historyReplaySession;
    }
    private _changeLog: ChangeLogEntry[] = [];
    private _changeLogApproxBytes = 0;
    /**
     * In-memory station id recorded for each `masters.<idx>.*` change-log entry
     * so history replay resolves the station by id even if stations were
     * reordered after the edit (never mutating the wrong station).
     */
    private readonly _stationIdByHistoryEntryId = new Map<number, string>();
    /** Unique window identifier */
    readonly windowId: string;
    /** Reference to the raw babelfont JSON (the one babelfont-model.ts wraps) */
    private _docHandle: number | null = null;
    private _ownsDocHandle = false;
    private _docRootView: Record<string, Unsafe> | null = null;
    private _releaseOwnedDocHandle(): void {
        const handle = this._docHandle;
        const owned = this._ownsDocHandle;
        this._docHandle = null;
        this._ownsDocHandle = false;
        this._docRootView = null;
        if (owned && handle !== null && handle > 0) {
            try {
                closeRustDoc(handle);
            } catch {
                // Best-effort cleanup
            }
        }
    }
    /**
     * Stateless Rust-backed Proxy view over the live font document (no JS `_fontJson` copy).
     */
    getDocView(): Record<string, Unsafe> | null {
        return this._docView();
    }
    attachDocView(fontJson: Record<string, Unsafe> | null | undefined): void {
        this._attachDoc(fontJson);
    }
    private _docView(): Record<string, Unsafe> | null {
        if (this._docHandle === null) return null;
        if (!this._docRootView) {
            this._docRootView = createRustDocRootView<Record<string, Unsafe>>(
                this._docHandle
            );
        }
        return this._docRootView;
    }
    private _attachDoc(
        fontJson: Record<string, Unsafe> | null | undefined
    ): void {
        if (!fontJson) {
            this._releaseOwnedDocHandle();
            return;
        }
        const existingHandle = getRustDocHandle(fontJson);
        if (existingHandle !== null && existingHandle === this._docHandle) {
            // Re-attaching the same RustDoc handle (e.g. shared with Font on a
            // linked window): never close it, just drop sole ownership.
            this._ownsDocHandle = false;
            if (!this._docRootView) {
                this._docRootView = createRustDocRootView<
                    Record<string, Unsafe>
                >(this._docHandle);
            }
            return;
        }
        this._releaseOwnedDocHandle();
        if (existingHandle !== null) {
            this._docHandle = existingHandle;
            this._ownsDocHandle = false;
        } else {
            this._docHandle = openRustDoc(fontJson);
            this._ownsDocHandle = true;
        }
        this._docRootView = createRustDocRootView<Record<string, Unsafe>>(
            this._docHandle
        );
    }
    private _ensureDoc(): Record<string, Unsafe> {
        if (this._docHandle === null) {
            this._docHandle = openRustDoc({});
            this._ownsDocHandle = true;
            this._docRootView = createRustDocRootView<Record<string, Unsafe>>(
                this._docHandle
            );
        }
        return this._docView()!;
    }
    /** Explicit transaction lifecycle state (replaces loose `_tx*` fields). */
    private _tx: PatchSyncTransactionState = { kind: 'idle' };
    /** Next transaction ID counter */
    private _nextTxId = 1;
    /** Identifies multi-document emits that belong to one UI refresh. */
    private _nextUiBatchSerial = 1;
    /** Serializes persist-then-deliver of local cloud emits after apply. */
    private _cloudEmitPersistChain: Promise<void> = Promise.resolve();
    /** Local cloud emits whose outbox write has not finished yet. */
    private _cloudEmitPersistsInFlight = 0;
    /** Continuous gestures: one history item and one cloud send per burst. */
    private _editBursts = new EditBurstTracker({
        idleMs: APP_SETTINGS.KEYBOARD_PREVIEW_COMMIT_DEBOUNCE,
        maxMs: APP_SETTINGS.EDIT_BURST_MAX_MS,
        createHistoryItemId: () => this._createHistoryItemId()
    });
    /** Holds the cloud-bound copy of a burst; see `CloudSendHold`. */
    // Broken documents by id: a document marked while not resident, or
    // unloaded and loaded again, stays refused until the font is reloaded.
    private readonly _brokenScope = createBrokenDocumentScope();
    // Why local writes to this font are refused, or null while they are
    // allowed (setReadOnly).
    private _readOnlyReason: string | null = null;
    private readonly _readOnlyChangedListeners =
        new Set<ReadOnlyChangedListener>();
    /**
     * Documents whose whole state is held here: loaded from the room (a
     * shard, checkpoint or full state), built here from the font, or a glyph
     * made from its complete state. A document made empty on demand is not
     * in it until its state arrives. Restored unsent edits wait for it.
     */
    private readonly _stateLoadedDocumentIds = new Set<string>();
    /**
     * Glyph documents (by document id) with a catch-up running, queued to run
     * after it, or both. Their catch-up rows apply to the instance the cursor
     * was read from, so they are never unloaded meanwhile.
     */
    private readonly _glyphCatchUpInFlight = new Set<string>();
    private readonly _glyphCatchUpPending = new Set<string>();
    private _cloudHold = new CloudSendHold({
        minGapMs: APP_SETTINGS.CLOUD_SEND_MIN_GAP_MS,
        trailingMs: APP_SETTINGS.CLOUD_SEND_TRAILING_MS,
        flush: (packets) => this._flushHeldCloudPackets(packets),
        onHeld: (packet) => this._stageHeldCloudPacket(packet)
    });
    /** Count of packets currently held in `_cloudHold` per documentId (unload guard). */
    private _heldCloudDocumentCounts = new Map<string, number>();
    /**
     * Per document, the cloud delivery still waiting for an earlier one to
     * take its queue place (a held linked-window run waits for its device
     * row). Every later delivery of that document, own or relayed, and its
     * outbox write go behind it, so the room gets one document's packets in
     * the order this window received or made them.
     */
    private _cloudDeliveryGates = new Map<string, Promise<void>>();
    /** Bursts opened by `runInEditBurst` that have not returned yet. */
    private _ambientBursts: EditBurst[] = [];
    /** Drawings each live-preview burst stages; its commit closes it. */
    private _liveBurstDrawings = new Map<string, Set<string>>();
    /** Listeners that send to the room (see `LocalUpdateListenerOptions`). */
    private _cloudLocalListeners = new Set<LocalUpdateListener>();
    /** Packets emitted in one synchronous task are one commit for the rate limit. */
    private _cloudCommitSerial = 0;
    private _cloudCommitOpen = false;
    private _unbindBurstFinalize: (() => void) | null = null;
    private _pageHideHandler: (() => void) | null = null;
    /**
     * While a multi-document commit is emitting, catalog projection waits
     * and lands as one core write after every glyph packet has been delivered.
     */
    private _catalogDeferDepth = 0;
    private _deferredCatalogOwners = new Set<{
        flushDeferredCatalogProjection?: () => void;
    }>();
    /** Collects glyph WAL clientTransactionIds for the next core revision row. */
    /**
     * Revision tokens of the glyph writes being emitted; each glyph's
     * envelope carries its token to the room (see `_withGlyphRevisionCatchUp`).
     */
    private _pendingGlyphRevisions: Map<string, string> | null = null;
    /** Next logical history item counter */
    private _nextHistoryItemId = 1;
    /** Apply-path classification (replaces suppress-flag cluster). */
    private _applyKind: ApplyKind = ApplyKind.Local;
    private _applyKindStack: ApplyKind[] = [];
    /**
     * Optional callback that receives every Yjs binary update (local and
     * remote) together with the ChangeLogEntry list so the compilation worker
     * can maintain its own Y.Doc without receiving the full font JSON on every
     * edit. Set via `setYjsWorkerCallback`.
     */
    private _yjsWorkerCallback: YjsWorkerCallback | null = null;
    /**
     * Catch-up snapshots replace a worker shard instead of applying as a
     * delta. Incremental `applyYjsUpdate` needs cache metadata that a full
     * document state does not carry.
     */
    private _workerDocumentReplaceCallback:
        | ((
              documentId: string,
              state: YjsUpdate,
              options?: {
                  firstTimeHydration?: boolean;
                  deletedGlyphCatchUp?: boolean;
              }
          ) => void)
        | null = null;
    private _workerDocumentReplaceLazyState = false;
    private _catchUpReconciliationCallback: CatchUpReconciliationCallback | null =
        null;
    private _workerDocumentUnloadCallback:
        ((documentIds: string[]) => void) | null = null;
    /** Flag: suppress Y.Doc sync (during initFromJson) */
    private _isSyncing = false;
    /** Callback when a remote change arrives (for UI refresh) */
    private _onRemoteChange: ((entries: ChangeLogEntry[]) => void) | null =
        null;
    /** Flat log of local and remote collaboration messages */
    private _collaborationLog: CollaborationLogItem[] = [];
    /** Callback when the Y.Doc is updated locally (for broadcasting) */
    private _localUpdateListeners: Set<LocalUpdateListener> = new Set();
    /** Callbacks for committed local/remote changes after Yjs apply */
    private _committedChangeListeners: Set<CommittedChangeListener> = new Set();
    private _beforeGlyphModelRebuildListeners =
        new Set<BeforeGlyphModelRebuildListener>();
    private _glyphModelRebuiltListeners = new Set<GlyphModelRebuiltListener>();
    private _historyReplayProblemListeners =
        new Set<HistoryReplayProblemListener>();
    /** Open model-rebuild scopes, innermost last. */
    private _glyphModelRebuildScopes: GlyphModelRebuildScope[] = [];
    private _runningBeforeGlyphModelRebuild = false;
    /** Depth of `_commitOperations` calls in progress. */
    private _commitDepth = 0;
    private _documentLoadedListeners = new Set<DocumentLoadedListener>();
    /** Documents created since the last load notification, in order. */
    private _documentsLoadedPendingNotice = new Set<string>();
    private _documentLoadedNoticeScheduled = false;
    private _destroyed = false;
    /** Latest revision token per glyph, from the font-core room's feed. */
    private _glyphRevisionFeed = new Map<string, string>();
    private _glyphRevisionFeedListeners = new Set<GlyphRevisionFeedListener>();
    /**
     * Revisions written by this window or relayed from its linked windows.
     * The feed can echo an older one after a newer local edit; such an echo
     * names content this window already has.
     */
    private _ownGlyphRevisions = new Set<string>();
    /**
     * Feed revisions waiting for the rest of their commit, by commit. A
     * composite fetched before its base would be recomposed here from the
     * old base, and the next edit would write that back over the sender's.
     */
    private _heldGlyphRevisions = new Map<
        string,
        {
            author: string;
            first: number;
            last: number;
            size: number;
            arrived: Set<string>;
            entries: Map<string, HeldGlyphRevision>;
            timer: ReturnType<typeof setTimeout>;
        }
    >();
    /** Feed revisions counted as they arrive, and the count of each glyph's. */
    private _glyphRevisionArrivals = 0;
    private _glyphRevisionFeedArrival = new Map<string, number>();
    private _coreHydratedListeners: Set<() => void> = new Set();
    /** Sparse residency: in-memory only. Never written to font-deps. */
    private _sparseSession = false;
    private _sparseWorkingGlyphIds: Set<string> = new Set();
    private _depsVersion = 0;
    private _sparseWriteDepsCache: {
        version: number;
        edges: ReturnType<typeof readFontDepsIndex>['edges'];
        closures: Map<string, string[]>;
        reverseDependents: Map<string, string[]>;
    } | null = null;
    /** Callback to trigger dirty marking on the font manager side */
    private _onDirty: (() => void) | null = null;
    /** Callback after _syncJsonFromYDoc (undo/redo/remote) for external resync */
    private _onAfterSync:
        | ((options?: {
              drawingScoped?: boolean;
              syncedEntries?: ChangeLogEntry[];
              catalogMutatedGlyphs?: boolean;
              skipFontModelRebuild?: boolean;
          }) => void)
        | null = null;
    /** Nested HTTP hydrate applies one Font.fromData at the end, not per shard. */
    private _afterSyncDeferDepth = 0;
    private _afterSyncSkipped = false;
    /** Index into _changeLog marking the last entry emitted to local-update listeners */
    private _lastLocalUpdateLogIndex = 0;
    private _glyphRevisionClock = 0;
    /** Monotonic local sequence for emitted collaboration messages */
    private _nextCollaborationMessageSequence = 1;
    /** Subscribers for the flat collaboration message inspector */
    private _collaborationLogListeners = new Set<
        (items: CollaborationLogItem[]) => void
    >();
    /** Optional callback that can append derived operations before commit */
    private _transactionFinalizer: TransactionFinalizer | null = null;
    /**
     * Fast deep equality that is deterministic about object key order
     * (same semantics as the old _stableStringify comparison) but avoids
     * building intermediate normalized objects and stringifying.
     * Short-circuits on the first difference.
     */
    private _isDeepEqual(a: unknown, b: unknown): boolean {
        return isDeepEqual(a, b);
    }
    private _getWindowRoleLabel(): string {
        return window.windowRole?.getRoleLabel() ?? windowRole.getRoleLabel();
    }
    private _createHistoryItemId(): string {
        return `history-item-${this._nextHistoryItemId++}`;
    }
    /** Current transaction lifecycle state. */
    get transactionState(): PatchSyncTransactionState {
        return this._tx;
    }
    /** Current nesting depth of open transactions (`0` when idle or committing). */
    get txDepth(): number {
        return this._tx.kind === 'open' ? this._tx.depth : 0;
    }
    /** @internal Buffered operations of the active transaction (empty when idle). */
    private get _txBufferedOperations(): TransactionBufferedOperation[] {
        return this._tx.kind !== 'idle' ? this._tx.bufferedOperations : [];
    }
    private _getCurrentHistoryItemId(): string {
        return (
            (this._tx.kind !== 'idle' ? this._tx.historyItemId : null) ??
            this._currentBurst()?.historyItemId ??
            this._createHistoryItemId()
        );
    }
    private _collectDrawingFingerprintSnapshot(
        targets?: DrawingFingerprintTarget[] | null
    ): Map<string, DrawingFingerprintSnapshotEntry> {
        const snapshot = new Map<string, DrawingFingerprintSnapshotEntry>();
        const glyphs = (this._docView() as Unsafe)?.glyphs;
        if (!Array.isArray(glyphs)) return snapshot;
        // Targeted fast path: when the caller scoped this to a small set of
        // (glyph, drawing) pairs, do an indexed lookup instead of iterating
        // every glyph and every drawing in the font. For 1058 glyphs with
        // ~5 drawings each, this is the difference between 5000+ iterations
        // and N (typically 1-20) per call. _syncJsonFromYDoc fires this
        // twice (before/after) on every Yjs sync (undo, remote, scoped).
        if (targets?.length) {
            const dedupe = new Set<string>();
            for (const target of targets) {
                const glyphName = target?.glyphName;
                const drawingId = target?.layerId;
                if (!glyphName || !drawingId) continue;
                const targetKey = getDrawingFingerprintTargetKey(
                    glyphName,
                    drawingId
                );
                if (dedupe.has(targetKey)) continue;
                dedupe.add(targetKey);
                const directFp = computeRustDocDrawingFingerprint(
                    glyphs,
                    glyphName,
                    drawingId
                );
                if (directFp !== null) {
                    snapshot.set(targetKey, {
                        glyphName,
                        layerId: drawingId,
                        fingerprint: directFp
                    });
                    continue;
                }
                const glyph = this._findFontJsonGlyphByName(glyphs, glyphName);
                if (!glyph) continue;
                const drawings = Array.isArray(glyph.layers)
                    ? glyph.layers
                    : [];
                // Drawing counts per glyph are tiny (typically 1-10). A linear
                // find here is faster than building a per-glyph index.
                const drawing = drawings.find(
                    (l: Unsafe) =>
                        typeof l?.id === 'string' && l.id === drawingId
                );
                if (!drawing) continue;
                snapshot.set(targetKey, {
                    glyphName,
                    layerId: drawingId,
                    fingerprint: computeDrawingFingerprintFromJson(drawing)
                });
            }
            return snapshot;
        }
        // Untargeted path: full font scan. Used for full Yjs rebuilds.
        const isRustBacked = getRustDocHandle(glyphs) !== null;
        for (const glyph of glyphs) {
            const glyphName =
                typeof glyph?.name === 'string' ? glyph.name : null;
            if (!glyphName) continue;
            const drawings = Array.isArray(glyph.layers) ? glyph.layers : [];
            for (const drawing of drawings) {
                const drawingId =
                    typeof drawing?.id === 'string' ? drawing.id : null;
                if (!drawingId) continue;
                const targetKey = getDrawingFingerprintTargetKey(
                    glyphName,
                    drawingId
                );
                const directFp = isRustBacked
                    ? computeRustDocDrawingFingerprint(
                          glyphs,
                          glyphName,
                          drawingId
                      )
                    : null;
                snapshot.set(targetKey, {
                    glyphName,
                    layerId: drawingId,
                    fingerprint:
                        directFp ?? computeDrawingFingerprintFromJson(drawing)
                });
            }
        }
        return snapshot;
    }
    private _emitDrawingFingerprintChangedEvents(
        previousSnapshot: Map<string, DrawingFingerprintSnapshotEntry>,
        nextSnapshot: Map<string, DrawingFingerprintSnapshotEntry>
    ): void {
        if (typeof window === 'undefined') return;
        const targetKeys = new Set<string>([
            ...previousSnapshot.keys(),
            ...nextSnapshot.keys()
        ]);
        for (const targetKey of targetKeys) {
            const previous = previousSnapshot.get(targetKey) ?? null;
            const next = nextSnapshot.get(targetKey) ?? null;
            const previousFingerprint = previous?.fingerprint ?? null;
            const nextFingerprint = next?.fingerprint ?? null;
            if (previousFingerprint === nextFingerprint) continue;
            const glyphName = next?.glyphName ?? previous?.glyphName;
            const drawingId = next?.layerId ?? previous?.layerId;
            if (!glyphName || !drawingId) continue;
            window.dispatchEvent(
                new CustomEvent('drawingFingerprintChanged', {
                    detail: {
                        glyphName,
                        layerId: drawingId
                    }
                })
            );
        }
    }
    constructor(windowId?: string) {
        this.windowId = windowId ?? windowRole.instanceId;
        this.yDoc = new Y.Doc({ gc: true });
        this.depsDoc = new Y.Doc({ gc: true });
        this.depsDoc.on('update', () => {
            this._depsVersion += 1;
        });
        this.fontMap = this.yDoc.getMap('font');
        const LOCAL_EDIT_ORIGINS: Set<string> = new Set([
            USER_EDIT_ORIGIN,
            FONT_EDIT_ORIGIN,
            GLYPH_EDIT_ORIGIN,
            HISTORY_REPLAY_ORIGIN
        ]);
        this._isLocalEditOrigin = (origin: unknown): boolean => {
            if (typeof origin !== 'string') return false;
            if (LOCAL_EDIT_ORIGINS.has(origin)) return true;
            if (origin.startsWith(DRAWING_EDIT_ORIGIN_PREFIX)) return true;
            return false;
        };
        this._bindDocUpdates(this.yDoc, FONT_CORE_DOCUMENT_ID);
        this._bindDocUpdates(this.depsDoc, FONT_DEPS_DOCUMENT_ID);
        this._bindCoreLayoutWatcher(this.yDoc);
        this._unbindBurstFinalize = this._editBursts.onFinalize((burst) => {
            this._liveBurstDrawings.delete(burst.key);
            this._cloudHold.flushBurst(burst.key);
            return this.waitForPendingCloudCommits();
        });
        if (typeof window !== 'undefined' && window.addEventListener) {
            // A tab that closes must not take a held burst with it.
            this._pageHideHandler = () => {
                void this._editBursts.finalizeAll();
                this._cloudHold.flushAll();
            };
            window.addEventListener('pagehide', this._pageHideHandler);
        }
    }
    private _isLocalEditOrigin: (origin: unknown) => boolean = () => false;
    private _bindCoreLayoutWatcher(coreDoc: Y.Doc): void {
        // CT-138 / PM-300: Hoist both YrsMap wrappers once and fast-guard on
        // their live scalar contents so steady-state font-core updates do not
        // allocate fresh YrsMap wrappers or JSON.stringify unchanged layout metadata.
        const layoutMap = coreDoc.getMap(LAYOUT_MAP_KEY);
        const movedFromMap = coreDoc.getMap(LAYOUT_MOVED_FROM_KEY);
        let lastLayoutSize = -1;
        let lastLayoutVersion: unknown;
        let lastCatalogBuckets: unknown;
        let lastKerningBuckets: unknown;
        let lastCatalogBase: unknown;
        let lastKerningBase: unknown;
        let lastMovedFromSize = -1;
        let lastMovedFromKey = '';
        coreDoc.on('update', () => {
            const nextLayoutSize = layoutMap.size;
            const nextMovedFromSize = movedFromMap.size;
            if (
                nextLayoutSize === 0 &&
                nextMovedFromSize === 0 &&
                this._roomLayoutCache === null &&
                lastMovedFromKey === ''
            ) {
                return;
            }
            const nextVersion =
                nextLayoutSize > 0 ? layoutMap.get('version') : undefined;
            const nextCatalogBuckets =
                nextLayoutSize > 0
                    ? layoutMap.get('catalogBuckets')
                    : undefined;
            const nextKerningBuckets =
                nextLayoutSize > 0
                    ? layoutMap.get('kerningBuckets')
                    : undefined;
            const nextCatalogBase =
                nextLayoutSize > 0 ? layoutMap.get('catalogBase') : undefined;
            const nextKerningBase =
                nextLayoutSize > 0 ? layoutMap.get('kerningBase') : undefined;
            const layoutFieldsUnchanged =
                nextLayoutSize === lastLayoutSize &&
                nextVersion === lastLayoutVersion &&
                nextCatalogBuckets === lastCatalogBuckets &&
                nextKerningBuckets === lastKerningBuckets &&
                nextCatalogBase === lastCatalogBase &&
                nextKerningBase === lastKerningBase &&
                this._roomLayoutCache !== undefined;
            if (
                layoutFieldsUnchanged &&
                nextMovedFromSize === 0 &&
                lastMovedFromSize === 0
            ) {
                return;
            }
            lastLayoutSize = nextLayoutSize;
            lastLayoutVersion = nextVersion;
            lastCatalogBuckets = nextCatalogBuckets;
            lastKerningBuckets = nextKerningBuckets;
            lastCatalogBase = nextCatalogBase;
            lastKerningBase = nextKerningBase;
            lastMovedFromSize = nextMovedFromSize;
            const nextMovedFromKey =
                nextMovedFromSize === 0
                    ? ''
                    : JSON.stringify(movedFromMap.toJSON());
            const movedFromChanged = nextMovedFromKey !== lastMovedFromKey;
            lastMovedFromKey = nextMovedFromKey;
            if (!layoutFieldsUnchanged) {
                this._roomLayoutCache = undefined;
            }
            const after = this.roomLayout;
            // Compare with what listeners last heard, not with the cache:
            // code running in the same remote apply may already have read
            // the new layout.
            const key = layoutFieldsUnchanged
                ? this._notifiedRoomLayoutKey
                : JSON.stringify(after);
            const layoutChanged = key !== this._notifiedRoomLayoutKey;
            if (after && (layoutChanged || movedFromChanged)) {
                this._dropLayoutDocsOutside(after);
            }
            if (layoutChanged) {
                this._notifiedRoomLayoutKey = key;
                for (const listener of [...this._roomLayoutListeners])
                    listener(after);
            }
        });
    }
    private _tryAdoptPredecodedShardDoc(
        shard: EncodedShard & { predecodedDoc?: Y.Doc }
    ): Y.Doc | null {
        const predecoded = shard.predecodedDoc;
        if (!predecoded) return null;
        shard.predecodedDoc = undefined;
        if (
            shard.documentId === FONT_CORE_DOCUMENT_ID &&
            !this._stateLoadedDocumentIds.has(FONT_CORE_DOCUMENT_ID) &&
            this.fontMap.size === 0
        ) {
            this._docUpdateUnsubById.get(FONT_CORE_DOCUMENT_ID)?.();
            this._docUpdateUnsubById.delete(FONT_CORE_DOCUMENT_ID);
            this._deleteEncodedDocCache(this.yDoc);
            this.yDoc.destroy();
            this.yDoc = predecoded;
            this.fontMap = predecoded.getMap('font');
            this._roomLayoutCache = undefined;
            this._bindDocUpdates(this.yDoc, FONT_CORE_DOCUMENT_ID);
            this._bindCoreLayoutWatcher(this.yDoc);
            const after = this.roomLayout;
            const key = JSON.stringify(after);
            if (key !== this._notifiedRoomLayoutKey) {
                this._notifiedRoomLayoutKey = key;
                for (const listener of [...this._roomLayoutListeners])
                    listener(after);
            }
            return this.yDoc;
        }
        if (
            shard.documentId === FONT_DEPS_DOCUMENT_ID &&
            !this._stateLoadedDocumentIds.has(FONT_DEPS_DOCUMENT_ID) &&
            this.depsDoc.getMap('deps').size === 0
        ) {
            this._docUpdateUnsubById.get(FONT_DEPS_DOCUMENT_ID)?.();
            this._docUpdateUnsubById.delete(FONT_DEPS_DOCUMENT_ID);
            this._deleteEncodedDocCache(this.depsDoc);
            this.depsDoc.destroy();
            this.depsDoc = predecoded;
            this.depsDoc.on('update', () => {
                this._depsVersion += 1;
            });
            this._bindDocUpdates(this.depsDoc, FONT_DEPS_DOCUMENT_ID);
            this._depsVersion += 1;
            return this.depsDoc;
        }
        if (
            isLayoutDocumentId(shard.documentId) &&
            !this._layoutDocs.has(shard.documentId)
        ) {
            this._assertDocumentIdWritable(shard.documentId);
            this._layoutDocs.set(shard.documentId, predecoded);
            this._allocateResidencyToken(shard.documentId);
            this._bindDocUpdates(predecoded, shard.documentId);
            this._noteDocumentLoaded(shard.documentId);
            return predecoded;
        }
        predecoded.destroy();
        return null;
    }
    private _deleteEncodedDocCache(doc: Y.Doc): void {
        const existing = this._encodedDocCache.get(doc);
        if (existing) {
            this._encodedDocCacheBytes = Math.max(
                0,
                this._encodedDocCacheBytes - existing.byteLength
            );
            this._encodedDocCache.delete(doc);
        }
    }
    private _clearEncodedDocCache(): void {
        this._encodedDocCache.clear();
        this._encodedDocCacheBytes = 0;
    }
    private _setEncodedDocCache(doc: Y.Doc, bytes: Uint8Array): void {
        this._deleteEncodedDocCache(doc);
        if (bytes.byteLength <= PatchSyncEngine.MAX_ENCODED_DOC_CACHE_BYTES) {
            while (
                this._encodedDocCache.size > 0 &&
                this._encodedDocCacheBytes + bytes.byteLength >
                    PatchSyncEngine.MAX_ENCODED_DOC_CACHE_BYTES
            ) {
                const oldestKey = this._encodedDocCache.keys().next().value;
                if (!oldestKey) break;
                this._deleteEncodedDocCache(oldestKey);
            }
            this._encodedDocCache.set(doc, bytes);
            this._encodedDocCacheBytes += bytes.byteLength;
        }
    }
    private _encodeDocCached(doc: Y.Doc): Uint8Array {
        const hit = this._encodedDocCache.get(doc);
        if (hit) {
            this._encodedDocCache.delete(doc);
            this._encodedDocCache.set(doc, hit);
            return hit;
        }
        const bytes = Y.encodeStateAsUpdate(doc);
        this._setEncodedDocCache(doc, bytes);
        return bytes;
    }
    private _bindDocUpdates(doc: Y.Doc, documentId: string): void {
        this._deleteEncodedDocCache(doc);
        const handler = (update: YjsUpdate, origin: unknown) => {
            // Invalidate before the NETWORK_ORIGINS early return so both local
            // and remote updates always drop stale cached shard bytes.
            this._deleteEncodedDocCache(doc);
            if (NETWORK_ORIGINS.has(origin)) return;
            this._queueLocalUpdate(documentId, update);
            if (
                this._isLocalEditOrigin(origin) &&
                !this._isApplyingRemote &&
                !this._suppressAutomaticLocalUpdateEmission
            )
                this._emitRawLocalUpdate(documentId);
        };
        this._docUpdateUnsubById.get(documentId)?.();
        const glyphId = glyphIdFromDocumentId(documentId);
        const wrappedHandler = (update: Uint8Array, origin: unknown) => {
            if (glyphId && update?.byteLength) {
                try {
                    if (!NETWORK_ORIGINS.has(origin)) {
                        const revisions = extractRootMapStringValuesV1(
                            update,
                            GLYPH_SYNC_MAP_KEY,
                            GLYPH_SYNC_REVISION_KEY
                        );
                        for (const value of revisions)
                            this._recordAppliedGlyphRevision(glyphId, value);
                    }
                    for (const value of doc.takeLastSyncRevisions())
                        this._recordAppliedGlyphRevision(glyphId, value);
                } catch {
                    // Ignore non-decodable synthetic updates in tests.
                }
            }
            handler(update, origin);
        };
        doc.on('update', wrappedHandler);
        this._docUpdateUnsubById.set(documentId, () => {
            doc.off('update', wrappedHandler);
            this._deleteEncodedDocCache(doc);
        });
    }
    private _queueLocalUpdate(documentId: string, update: YjsUpdate): void {
        if (
            documentId === FONT_CORE_DOCUMENT_ID &&
            this._layoutCoreOutbox !== null
        ) {
            if (this._capturingLayoutCore) {
                this._layoutCoreOutbox.push(update);
            } else {
                this._deferredCoreAfterLayoutOutbox.push(update);
            }
            return;
        }
        const queue = this._outbox.get(documentId);
        if (queue) queue.push(update);
        else this._outbox.set(documentId, [update]);
    }
    /**
     * Take every queued local update of `documentId`, merged in order. The
     * caller sends it; an empty update when nothing is queued.
     */
    private _takeOutbox(documentId: string): YjsUpdate {
        const queue = this._outbox.get(documentId);
        this._outbox.delete(documentId);
        if (!queue?.length) return EMPTY_YJS_UPDATE;
        return queue.length === 1 ? queue[0] : Y.mergeUpdates(queue);
    }
    /**
     * Put an update taken from the outbox back at its front: its packet
     * could not be made, and it stays queued ahead of later updates.
     */
    private _requeueUnsent(documentId: string, update: YjsUpdate): void {
        if (isEmptyYjsUpdate(update)) return;
        const queue = this._outbox.get(documentId);
        if (queue) queue.unshift(update);
        else this._outbox.set(documentId, [update]);
    }
    /** True while this window holds updates of `documentId` no packet carried. */
    hasUnsentLocalUpdates(documentId: string): boolean {
        if (
            documentId === FONT_CORE_DOCUMENT_ID &&
            (this._layoutCoreOutbox?.length ||
                this._deferredCoreAfterLayoutOutbox.length)
        )
            return true;
        return (this._outbox.get(documentId)?.length ?? 0) > 0;
    }
    /**
     * The document’s whole state reaches its room as a snapshot (a load, or a
     * seed of a new room), so its queued updates travel in that snapshot and
     * are not sent again as a packet.
     */
    private _noteWholeStateDelivered(documentId: string): void {
        this._outbox.delete(documentId);
        if (documentId === FONT_CORE_DOCUMENT_ID) {
            this._deferredCoreAfterLayoutOutbox = [];
            this._deferredCoreEntriesAfterLayout = [];
        }
    }
    /**
     * Send what a remote apply, catch-up or checkpoint left queued: local
     * writes observers made while it ran. Each goes out described as its
     * whole document, so no local transaction stays behind unsent.
     */
    private _flushStrandedOutboxes(): void {
        if (
            this._tx.kind === 'open' ||
            this._isApplyingRemote ||
            this._suppressAutomaticLocalUpdateEmission ||
            !this._outbox.size
        )
            return;
        const packets: Array<{
            update: YjsUpdate;
            entries: ChangeLogEntry[];
            documentId: string;
        }> = [];
        for (const documentId of [...this._outbox.keys()]) {
            const update = this._takeOutbox(documentId);
            if (isEmptyYjsUpdate(update)) continue;
            packets.push({
                update,
                entries: [
                    this._wholeDocumentEntry(documentId, 'Document update')
                ],
                documentId
            });
        }
        if (packets.length) this._emitLocalUpdateBatch(packets);
    }
    /**
     * Describes a packet whose document changed without entries of its own
     * (an undo stamp, an observer write): receivers re-read the whole glyph,
     * or the whole document.
     */
    /**
     * Drop a glyph id from the name index, keeping the name it had: a
     * packet for that glyph's document (an undo that removes or brings back
     * the glyph, a stamp) is still described by that name.
     */
    private _forgetGlyphNameForId(glyphId: string): void {
        const glyphName = this._glyphNameById.get(glyphId);
        if (glyphName) this._rememberRemovedGlyphName(glyphId, glyphName);
        this._glyphNameById.delete(glyphId);
    }
    /**
     * Remove `glyphName` from `_glyphIdByName` only when it still points to
     * `glyphId`, so unloading or flushing a retired/renamed glyph never wipes
     * a live glyph that has since taken over the same name.
     */
    private _deleteGlyphNameIfOwned(
        glyphName: string | undefined,
        glyphId: string
    ): void {
        if (glyphName && this._glyphIdByName.get(glyphName) === glyphId)
            this._glyphIdByName.delete(glyphName);
    }
    private _createSyntheticLogEntry(
        overrides: Partial<Parameters<typeof createLogEntry>[0]> & {
            path: string;
            transactionLabel: string;
        }
    ): ChangeLogEntry {
        return createLogEntry({
            timestamp: Date.now(),
            windowId: this.windowId,
            windowRoleLabel: this._getWindowRoleLabel(),
            historyItemId:
                'historyItemId' in overrides
                    ? overrides.historyItemId
                    : this._createHistoryItemId(),
            historyAction: 'change',
            transactionId: null,
            op: 'set',
            oldValue: undefined,
            newValue: undefined,
            replayOldValue: undefined,
            replayNewValue: undefined,
            compileChangeSource: null,
            compileEditType: null,
            ...overrides
        });
    }
    private _wholeDocumentEntry(
        documentId: string,
        label: string,
        abandonedReplay?: {
            historyAction: 'undo' | 'redo';
            targetHistoryItemId: string;
            historyItemId?: string;
        }
    ): ChangeLogEntry {
        const glyphId = glyphIdFromDocumentId(documentId);
        // A deleted glyph is described by the name it had when deleted.
        const glyphName = glyphId
            ? (this._glyphNameById.get(glyphId) ??
              this._removedGlyphNameById.get(glyphId))
            : null;
        if (glyphId && !glyphName) {
            throw new Error(
                `[PatchSyncEngine] ${documentId} changed but has no glyph name; its packet cannot be described`
            );
        }
        const path = glyphName
            ? joinPathWithGlyphSeparator(['glyphs', glyphName])
            : documentId === FONT_DEPS_DOCUMENT_ID
              ? FONT_DEPS_ENTRY_PATH
              : isLayoutDocumentId(documentId)
                ? layoutTopLevelKey(documentId)
                : 'font';
        return this._createSyntheticLogEntry({
            historyItemId:
                abandonedReplay?.historyItemId ?? this._createHistoryItemId(),
            historyAction: abandonedReplay?.historyAction ?? 'change',
            ...(abandonedReplay
                ? { targetHistoryItemId: abandonedReplay.targetHistoryItemId }
                : {}),
            transactionLabel: label,
            path,
            ...(glyphName ? { undoScope: 'glyph' as const } : {})
        });
    }
    // ── Room layout 2 (cloud-room-layout.ts) ─────────────────────
    private _roomLayoutCache: RoomLayout | null | undefined = undefined;
    private _roomLayoutListeners = new Set<
        (layout: RoomLayout | null) => void
    >();
    private _notifiedRoomLayoutKey = 'null';
    /** Called when font-core's layout changes (a peer upgraded the font). */
    onRoomLayoutChange(
        listener: (layout: RoomLayout | null) => void
    ): () => void {
        this._roomLayoutListeners.add(listener);
        return () => this._roomLayoutListeners.delete(listener);
    }
    private _layoutDocs = new Map<string, Y.Doc>();
    private _routingLayout(): RoomLayout | null {
        return this.roomLayout;
    }
    /**
     * Rooms besides its own that one write reaches: a whole catalog, station
     * list, station or kerning map spreads over the buckets.
     */
    private _extraLayoutDocumentIds(path: Array<string | number>): string[] {
        const layout = this._routingLayout();
        if (!layout) return [];
        if (path[0] === CORE_GLYPH_CATALOG_KEY && path.length === 1)
            return catalogRoomIds(layout);
        if (
            path[0] === 'masters' &&
            (path.length <= 2 ||
                (path.length === 3 && kerningFieldDirection(String(path[2]))))
        )
            return kerningRoomIds(layout);
        return [];
    }
    /** The asset's room layout, or null while it keeps everything in core. */
    get roomLayout(): RoomLayout | null {
        if (this._roomLayoutCache === undefined) {
            this._roomLayoutCache = parseRoomLayout(
                this.yDoc.getMap(LAYOUT_MAP_KEY).toJSON()
            );
        }
        return this._roomLayoutCache;
    }
    /** Document ids of the features, catalog and kerning rooms. */
    layoutDocumentIds(): string[] {
        const layout = this.roomLayout;
        return layout ? layoutDocumentIds(layout) : [];
    }
    /**
     * After a rebase, rooms the layout no longer names are not read. A room
     * the rebase moved away from is kept aside (retired) while font-core
     * lists it, so edits that reach it late can be carried over.
     */
    private _dropLayoutDocsOutside(layout: RoomLayout): void {
        const keep = new Set(layoutDocumentIds(layout));
        const moved = new Set(this.layoutMovedFromRoomIds());
        for (const [documentId, doc] of [...this._layoutDocs]) {
            if (keep.has(documentId)) continue;
            this._layoutDocs.delete(documentId);
            this._stateLoadedDocumentIds.delete(documentId);
            if (moved.has(documentId)) {
                this._holdRetiredLayoutDoc(documentId, doc);
                continue;
            }
            this._docUpdateUnsubById.get(documentId)?.();
            this._docUpdateUnsubById.delete(documentId);
            this._outbox.delete(documentId);
            this._deleteResidencyToken(documentId);
            this._deleteEncodedDocCache(doc);
            doc.destroy();
        }
        const retiredDocs = this._getRetiredLayoutDocs();
        if (retiredDocs) {
            for (const documentId of [...retiredDocs.keys()]) {
                if (!moved.has(documentId) || keep.has(documentId))
                    this._dropRetiredLayoutDoc(documentId);
            }
        }
    }
    // ── Rebase hand-over: old rooms' late edits ──────────────────
    /**
     * Explicit lifecycle for retired layout rooms after a rebase:
     * - `idle`: no retired rooms are held.
     * - `holding`: retired rooms are held while the new rooms are still
     *   catching up; late edits accumulate but are not forwarded yet.
     * - `forwarding`: the new rooms hold the rebase copy; late edits are
     *   carried over on arrival (coalesced via `scheduled` and guarded by
     *   `generation` so a concurrent rebase never flips `holding` back to
     *   `forwarding`).
     */
    private _retiredLayoutDocs: Map<string, Y.Doc> | null = null;
    private _retiredLayoutForwarding = false;
    private _retiredLayoutForwardGeneration = 0;
    private _retiredLayoutForwardScheduled = false;
    private _getRetiredLayoutDocs(): Map<string, Y.Doc> | null {
        return this._retiredLayoutDocs;
    }
    private _holdRetiredLayoutDoc(documentId: string, doc: Y.Doc): void {
        if (!this._retiredLayoutDocs)
            this._retiredLayoutDocs = new Map<string, Y.Doc>();
        this._retiredLayoutDocs.set(documentId, doc);
        this._retiredLayoutForwarding = false;
        this._retiredLayoutForwardScheduled = false;
        this._retiredLayoutForwardGeneration += 1;
    }
    private _dropRetiredLayoutDoc(documentId: string): void {
        const docs = this._retiredLayoutDocs;
        const doc = docs?.get(documentId);
        if (!docs || !doc) return;
        this._docUpdateUnsubById.get(documentId)?.();
        this._docUpdateUnsubById.delete(documentId);
        docs.delete(documentId);
        this._deleteResidencyToken(documentId);
        this._deleteEncodedDocCache(doc);
        doc.destroy();
        if (docs.size === 0) {
            this._retiredLayoutDocs = null;
            this._retiredLayoutForwarding = false;
            this._retiredLayoutForwardScheduled = false;
            this._retiredLayoutForwardGeneration += 1;
        }
    }
    /** Room ids font-core lists as moved away from by a rebase. */
    layoutMovedFromRoomIds(): string[] {
        return [...this.yDoc.getMap(LAYOUT_MOVED_FROM_KEY).keys()];
    }
    /** Old rooms this window still holds after a rebase. */
    retiredLayoutDocumentIds(): string[] {
        const docs = this._getRetiredLayoutDocs();
        return docs ? [...docs.keys()] : [];
    }
    /**
     * Hold every room font-core lists as moved away from (empty until
     * caught up), so the owner can carry over edits that reached them after
     * the windows that made them closed. Returns the held room ids.
     */
    retireMovedLayoutRooms(): string[] {
        const layout = this.roomLayout;
        if (!layout) return [];
        const current = new Set(layoutDocumentIds(layout));
        for (const documentId of this.layoutMovedFromRoomIds()) {
            if (
                current.has(documentId) ||
                this._getRetiredLayoutDocs()?.has(documentId) ||
                !isLayoutDocumentId(documentId)
            )
                continue;
            const doc = new Y.Doc({ gc: true });
            this._holdRetiredLayoutDoc(documentId, doc);
            this._allocateResidencyToken(documentId);
            this._bindDocUpdates(doc, documentId);
        }
        return this.retiredLayoutDocumentIds();
    }
    /** Stop holding the old rooms (their late edits were carried over). */
    dropRetiredLayoutDocs(): void {
        const docs = this._retiredLayoutDocs;
        if (docs) {
            for (const documentId of [...docs.keys()])
                this._dropRetiredLayoutDoc(documentId);
        }
        this._retiredLayoutDocs = null;
        this._retiredLayoutForwarding = false;
        this._retiredLayoutForwardScheduled = false;
        this._retiredLayoutForwardGeneration += 1;
    }
    /** A room update for an old room: kept there, carried over later. */
    private _applyRetiredLayoutUpdate(
        documentId: string,
        update: Uint8Array | readonly Uint8Array[]
    ): boolean {
        const doc = this._getRetiredLayoutDocs()?.get(documentId);
        const parts = Array.isArray(update)
            ? update.filter((u) => u?.byteLength > 0)
            : update?.length
              ? [update]
              : [];
        if (!doc || !parts.length) return false;
        applyUpdatesWithIntegrity(
            doc,
            parts,
            documentId,
            CLOUD_REMOTE_ORIGIN,
            this._brokenScope
        );
        this._scheduleRetiredForward();
        return true;
    }
    /**
     * A catalog or kerning room the layout does not name and this window
     * does not hold: an old room. Its updates are not read (they would
     * otherwise recreate it as a current room).
     */
    private _isReleasedLayoutRoom(documentId: string | undefined): boolean {
        if (!documentId || this._getRetiredLayoutDocs()?.has(documentId))
            return false;
        const kind = layoutDocumentKind(documentId);
        if (kind !== 'catalog' && kind !== 'kerning') return false;
        const layout = this.roomLayout;
        return !!layout && !layoutDocumentIds(layout).includes(documentId);
    }
    private _scheduleRetiredForward(): void {
        if (
            this._destroyed ||
            this._readOnlyReason !== null ||
            !this._retiredLayoutForwarding ||
            this._retiredLayoutForwardScheduled
        )
            return;
        const capturedGen = this._retiredLayoutForwardGeneration;
        this._retiredLayoutForwardScheduled = true;
        queueMicrotask(() => {
            if (
                !this._retiredLayoutForwarding ||
                this._retiredLayoutForwardGeneration !== capturedGen
            )
                return;
            this._retiredLayoutForwardScheduled = false;
            if (this._destroyed || this._readOnlyReason !== null) return;
            this.forwardRetiredLayoutEdits();
        });
    }
    /**
     * Carry edits that reached the old rooms after a rebase copied them into
     * the new rooms. Call once the new rooms hold the copy here; from then on
     * edits arriving in the old rooms are carried over as they arrive.
     *
     * A key is written when its new room value is still the copy, or still
     * the value last carried over. A value edited in the new room since is
     * newer than anything left in an old room, and stays. Several windows
     * may carry the same edit; they write the same value. Returns the number
     * of keys written.
     */
    forwardRetiredLayoutEdits(): number {
        if (this._destroyed) return 0;
        const retiredDocs = this._retiredLayoutDocs;
        if (!retiredDocs) return 0;
        if (!this._retiredLayoutForwarding) {
            this._retiredLayoutForwarding = true;
            this._retiredLayoutForwardScheduled = false;
            this._retiredLayoutForwardGeneration += 1;
        }
        if (this._readOnlyReason !== null) return 0;
        const layout = this.roomLayout;
        if (!layout || !retiredDocs.size) return 0;
        const movedFrom = this.yDoc.getMap(LAYOUT_MOVED_FROM_KEY);
        const seeds = this.yDoc.getMap(LAYOUT_SEEDS_KEY);
        const current = new Set(layoutDocumentIds(layout));
        const byTarget = new Map<string, Map<string, unknown>>();
        for (const [documentId, doc] of retiredDocs) {
            const kind = layoutDocumentKind(documentId);
            if (kind !== 'catalog' && kind !== 'kerning') continue;
            const record = movedFrom.get(documentId) as
                MovedRoomRecord | undefined;
            if (!record?.snapshot) continue;
            let snapshot: Y.Snapshot;
            try {
                snapshot = Y.decodeSnapshot(base64ToBytes(record.snapshot));
            } catch {
                continue;
            }
            const root = doc.getMap(
                kind === 'catalog' ? CATALOG_ROOT_KEY : KERNING_ROOT_KEY
            );
            for (const key of keysChangedSinceSnapshot(doc, root, snapshot)) {
                let target: string | null = null;
                if (kind === 'catalog') target = catalogRoomFor(layout, key);
                else {
                    const parsed = parseKerningKey(key);
                    target = parsed
                        ? kerningRoomFor(layout, parsed.pair)
                        : null;
                }
                if (!target || !current.has(target)) continue;
                if (!byTarget.has(target)) byTarget.set(target, new Map());
                byTarget.get(target)!.set(key, yValueJson(root.get(key)));
            }
        }
        let written = 0;
        const touchedKeys = new Set<string>();
        for (const [target, entries] of byTarget) {
            const doc = this._ensureLayoutDoc(target);
            const rootName =
                layoutDocumentKind(target) === 'catalog'
                    ? CATALOG_ROOT_KEY
                    : KERNING_ROOT_KEY;
            const map = doc.getMap(rootName);
            const forwarded = doc.getMap(FORWARDED_ROOT_KEY);
            const seed = seeds.get(target) as SeededRoomRecord | undefined;
            const writes: Array<[string, unknown]> = [];
            for (const [key, value] of entries) {
                const now = yValueJson(map.get(key));
                if (stableJson(now) === stableJson(value)) continue;
                const untouched =
                    (!map.has(key) &&
                        !forwarded.has(key) &&
                        !doc.hasDeletedMapKey(rootName, key)) ||
                    (seed ? isUntouchedSeedEntry(doc, map, key, seed) : false);
                if (untouched || forwardedValueMatches(forwarded.get(key), now))
                    writes.push([key, value]);
            }
            if (!writes.length) continue;
            assertDocumentWritable(doc, target, this._brokenScope);
            this._transactOrMarkBroken(
                doc,
                target,
                () => {
                    for (const [key, value] of writes) {
                        if (value === undefined) map.delete(key);
                        else map.set(key, toYType(value));
                        forwarded.set(key, forwardedValueOf(value));
                    }
                },
                LAYOUT_FORWARD_ORIGIN
            );
            written += writes.length;
            const topKey = layoutTopLevelKey(target);
            touchedKeys.add(topKey);
            const entry = this._createSyntheticLogEntry({
                transactionLabel: 'Room layout',
                path: topKey,
                compileChangeSource: 'cloud-room-layout'
            });
            this._emitLocalUpdate(this._takeOutbox(target), [entry], target, {
                skipCollaborationLog: true
            });
            if (layoutDocumentKind(target) === 'kerning') {
                this._workerDocumentReplaceCallback?.(
                    target,
                    this._workerDocumentReplaceLazyState
                        ? new Uint8Array(0)
                        : Y.encodeStateAsUpdate(doc)
                );
            }
        }
        if (written) {
            for (const key of touchedKeys)
                this._syncTopLevelFontKeyFromYDoc(key);
            this._emitAfterSync();
            this._onDirty?.();
        }
        return written;
    }
    /**
     * Forget moves older than `cutoff`: their old rooms are no longer read
     * and get purged. The core change is sent with publishAdoptedRoomLayout.
     */
    pruneLayoutMoves(cutoff: number): boolean {
        if (this._layoutCoreOutbox) return false;
        const maps = [
            this.yDoc.getMap(LAYOUT_MOVED_FROM_KEY),
            this.yDoc.getMap(LAYOUT_SEEDS_KEY)
        ];
        const stale = maps.map((map) =>
            [...map.entries()]
                .filter(([, record]) => {
                    const at = Number((record as { at?: unknown })?.at);
                    return !Number.isFinite(at) || at < cutoff;
                })
                .map(([key]) => key)
        );
        if (!stale.some((keys) => keys.length)) return false;
        this._layoutCoreOutbox = [];
        this._pushApplyKind(ApplyKind.ManualEmit);
        this._capturingLayoutCore = true;
        try {
            this.yDoc.transact(() => {
                maps.forEach((map, index) => {
                    for (const key of stale[index]) map.delete(key);
                });
            }, FONT_EDIT_ORIGIN);
        } catch (error) {
            this._layoutCoreOutbox = null;
            throw error;
        } finally {
            this._capturingLayoutCore = false;
            this._popApplyKind();
        }
        return true;
    }
    /** How full the current layout's buckets are, for rebasedRoomLayout. */
    roomLayoutFill(): {
        largestCatalogBucket: number;
        largestKerningBucket: number;
        glyphs: number;
        kerningPairs: number;
    } | null {
        if (!this.roomLayout) return null;
        const catalogSizes = this._catalogBucketMaps().map((map) => map.size);
        const kerningSizes = this._kerningBucketMaps().map((map) => map.size);
        return {
            largestCatalogBucket: Math.max(0, ...catalogSizes),
            largestKerningBucket: Math.max(0, ...kerningSizes),
            glyphs: catalogSizes.reduce((a, b) => a + b, 0),
            kerningPairs: kerningSizes.reduce((a, b) => a + b, 0)
        };
    }
    /**
     * Move to a layout with more buckets (fresh room ids): write the catalog
     * and kerning into the new rooms and point font-core's layout at them.
     * Nothing is sent; like adoptRoomLayout, the owner's adapters seed the
     * new rooms and publishAdoptedRoomLayout sends the core change.
     */
    rebaseRoomLayout(next: RoomLayout): boolean {
        const current = this.roomLayout;
        if (!current || this._layoutCoreOutbox) return false;
        const catalogMoves =
            next.catalogBuckets !== current.catalogBuckets ||
            (next.catalogBase ?? 0) !== (current.catalogBase ?? 0);
        const kerningMoves =
            next.kerningBuckets !== current.kerningBuckets ||
            (next.kerningBase ?? 0) !== (current.kerningBase ?? 0);
        if (!catalogMoves && !kerningMoves) return false;
        const catalog = catalogMoves ? (this._readCatalogJson() ?? {}) : {};
        const stations = kerningMoves
            ? ((this._readTopLevelJsonFromY('masters') as unknown[]) ?? [])
            : [];
        this._layoutCoreOutbox = [];
        // What the copy holds of each old room: later edits there are
        // carried over (forwardRetiredLayoutEdits).
        const at = Date.now();
        const nextIds = new Set(layoutDocumentIds(next));
        const movedFrom = layoutDocumentIds(current)
            .filter((documentId) => !nextIds.has(documentId))
            .map((documentId): [string, MovedRoomRecord] => {
                const doc = this._layoutDocs.get(documentId);
                return [
                    documentId,
                    {
                        at,
                        snapshot: bytesToBase64(
                            Y.encodeSnapshot(
                                doc ? Y.snapshot(doc) : Y.emptySnapshot
                            )
                        )
                    }
                ];
            });
        this._pushApplyKind(ApplyKind.ManualEmit);
        this._capturingLayoutCore = true;
        try {
            this.yDoc.transact(() => {
                const map = this.yDoc.getMap(LAYOUT_MAP_KEY);
                map.set('catalogBuckets', next.catalogBuckets);
                map.set('kerningBuckets', next.kerningBuckets);
                map.set('catalogBase', next.catalogBase ?? 0);
                map.set('kerningBase', next.kerningBase ?? 0);
                const moved = this.yDoc.getMap(LAYOUT_MOVED_FROM_KEY);
                for (const [documentId, record] of movedFrom)
                    moved.set(documentId, record);
            }, FONT_EDIT_ORIGIN);
            this._roomLayoutCache = next;
            this._notifiedRoomLayoutKey = JSON.stringify(this.roomLayout);
            const byRoom = new Map<string, Array<[string, unknown]>>();
            const add = (documentId: string, key: string, value: unknown) => {
                if (!byRoom.has(documentId)) byRoom.set(documentId, []);
                byRoom.get(documentId)!.push([key, value]);
            };
            for (const [glyphId, entry] of Object.entries(catalog))
                add(catalogRoomFor(next, glyphId), glyphId, toYType(entry));
            for (const station of Array.isArray(stations) ? stations : []) {
                const record = (station ?? {}) as Record<string, unknown>;
                const stationId =
                    typeof record.id === 'string' ? record.id : '';
                if (!stationId) continue;
                for (const direction of ['l', 'r'] as const) {
                    for (const [pair, value] of Object.entries(
                        flattenKerningMap(
                            record[kerningFieldForDirection(direction)]
                        )
                    )) {
                        add(
                            kerningRoomFor(next, pair),
                            kerningKey(stationId, direction, pair),
                            value
                        );
                    }
                }
            }
            for (const [documentId, entries] of byRoom) {
                const doc = this._ensureLayoutDoc(documentId);
                const root =
                    layoutDocumentKind(documentId) === 'catalog'
                        ? CATALOG_ROOT_KEY
                        : KERNING_ROOT_KEY;
                doc.transact(() => {
                    const map = doc.getMap(root);
                    for (const [key, value] of entries) map.set(key, value);
                }, FONT_EDIT_ORIGIN);
            }
            // Which items of the new rooms are the copy: a value made only
            // of them was not edited since the move.
            this.yDoc.transact(() => {
                const seeds = this.yDoc.getMap(LAYOUT_SEEDS_KEY);
                for (const documentId of nextIds) {
                    if (layoutDocumentIds(current).includes(documentId))
                        continue;
                    const doc = this._ensureLayoutDoc(documentId);
                    seeds.set(documentId, {
                        at,
                        client: doc.clientID,
                        clock: doc.getStateClock(doc.clientID)
                    } satisfies SeededRoomRecord);
                }
            }, FONT_EDIT_ORIGIN);
        } catch (error) {
            this._layoutCoreOutbox = null;
            throw error;
        } finally {
            this._capturingLayoutCore = false;
            this._popApplyKind();
        }
        this._dropLayoutDocsOutside(next);
        // The new rooms are seeded from these states (see above); rooms the
        // layout keeps send their queued edits as usual.
        const keptRoomIds = new Set(layoutDocumentIds(current));
        for (const documentId of layoutDocumentIds(next)) {
            this._ensureLayoutDoc(documentId);
            if (!keptRoomIds.has(documentId)) {
                this._noteWholeStateDelivered(documentId);
                // Built here: this window holds the new room's whole state.
                this._stateLoadedDocumentIds.add(documentId);
            }
        }
        this._notifyWorkerDocumentReplace([
            FONT_CORE_DOCUMENT_ID,
            ...kerningRoomIds(next)
        ]);
        return true;
    }
    private _notifyWorkerDocumentReplace(documentIds: string[]): void {
        if (!this._workerDocumentReplaceCallback) return;
        for (const documentId of documentIds) {
            const doc = this._docForId(documentId);
            if (doc) {
                this._workerDocumentReplaceCallback(
                    documentId,
                    this._workerDocumentReplaceLazyState
                        ? new Uint8Array(0)
                        : Y.encodeStateAsUpdate(doc)
                );
            }
        }
    }
    private _destroyLayoutDocs(): void {
        for (const [documentId, doc] of this._layoutDocs) {
            this._docUpdateUnsubById.get(documentId)?.();
            this._docUpdateUnsubById.delete(documentId);
            this._outbox.delete(documentId);
            this._stateLoadedDocumentIds.delete(documentId);
            this._deleteResidencyToken(documentId);
            this._deleteEncodedDocCache(doc);
            doc.destroy();
        }
        this._layoutDocs.clear();
        this.dropRetiredLayoutDocs();
        this._layoutCoreOutbox = null;
        this._deferredCoreAfterLayoutOutbox = [];
        this._deferredCoreEntriesAfterLayout = [];
    }
    private _ensureLayoutDoc(documentId: string): Y.Doc {
        let doc = this._layoutDocs.get(documentId);
        if (!doc) {
            this._assertDocumentIdWritable(documentId);
            doc = new Y.Doc({ gc: true });
            this._layoutDocs.set(documentId, doc);
            this._allocateResidencyToken(documentId);
            this._bindDocUpdates(doc, documentId);
            this._noteDocumentLoaded(documentId);
        }
        return doc;
    }
    /**
     * The features room stores `features` exactly as font-core did: root map
     * `font`, key `features`, so paths and the indexed feature list match.
     */
    private _featuresRoot(): Y.Map<unknown> {
        return this._ensureLayoutDoc(FONT_FEATURES_DOCUMENT_ID).getMap(
            FEATURES_ROOT_KEY
        );
    }
    private _featuresYMap(): Y.Map<unknown> | null {
        const value = this.roomLayout
            ? this._featuresRoot().get('features')
            : this.fontMap.get('features');
        return value instanceof Y.Map ? value : null;
    }
    private _catalogBucketMap(glyphId: string): Y.Map<unknown> {
        const layout = this.roomLayout as RoomLayout;
        return this._ensureLayoutDoc(catalogRoomFor(layout, glyphId)).getMap(
            CATALOG_ROOT_KEY
        );
    }
    private _catalogBucketMaps(): Array<Y.Map<unknown>> {
        const layout = this.roomLayout;
        if (!layout) return [];
        return catalogRoomIds(layout).map((documentId) =>
            this._ensureLayoutDoc(documentId).getMap(CATALOG_ROOT_KEY)
        );
    }
    private _kerningBucketMaps(): Array<Y.Map<unknown>> {
        const layout = this.roomLayout;
        if (!layout) return [];
        return kerningRoomIds(layout).map((documentId) =>
            this._ensureLayoutDoc(documentId).getMap(KERNING_ROOT_KEY)
        );
    }
    private _kerningBucketMap(pair: string): Y.Map<unknown> {
        const layout = this.roomLayout as RoomLayout;
        return this._ensureLayoutDoc(kerningRoomFor(layout, pair)).getMap(
            KERNING_ROOT_KEY
        );
    }
    /** Catalog entry from whichever store this asset uses. */
    private _catalogYEntry(glyphId: string): unknown {
        if (this.roomLayout)
            return this._catalogBucketMap(glyphId).get(glyphId);
        const yCatalog = this.fontMap.get(CORE_GLYPH_CATALOG_KEY);
        return yCatalog instanceof Y.Map ? yCatalog.get(glyphId) : undefined;
    }
    /** O(1) lookup of a glyph’s catalog generation without serializing the full catalog (PM-333). */
    private _catalogGenerationForGlyphId(glyphId: string): number | undefined {
        const entry = this._catalogYEntry(glyphId);
        const generation =
            entry instanceof Y.Map
                ? entry.get('generation')
                : entry && typeof entry === 'object'
                  ? (entry as { generation?: unknown }).generation
                  : undefined;
        return typeof generation === 'number' ? generation : undefined;
    }
    /** True when no catalog entries exist in whichever store this asset uses. */
    private _isCatalogEmpty(): boolean {
        if (!this.roomLayout) {
            const yCatalog = this.fontMap.get(CORE_GLYPH_CATALOG_KEY);
            return !(yCatalog instanceof Y.Map) || yCatalog.size === 0;
        }
        for (const map of this._catalogBucketMaps()) {
            if (map.size > 0) return false;
        }
        return true;
    }
    /** Every catalog entry, as JSON, from whichever store this asset uses. */
    private _readCatalogJson(): Record<string, unknown> | undefined {
        if (!this.roomLayout) {
            const yCatalog = this.fontMap.get(CORE_GLYPH_CATALOG_KEY);
            return yCatalog instanceof Y.Map
                ? (fromYType(yCatalog) as Record<string, unknown>)
                : undefined;
        }
        const catalog: Record<string, unknown> = {};
        for (const map of this._catalogBucketMaps())
            Object.assign(catalog, fromYType(map) as Record<string, unknown>);
        return catalog;
    }
    private _stationIdAt(index: number): string | null {
        const stations = this.fontMap.get('masters');
        if (!(stations instanceof Y.Array)) return null;
        const station = stations.get(index);
        const id =
            station instanceof Y.Map
                ? station.get('id')
                : (station as { id?: unknown } | undefined)?.id;
        return typeof id === 'string' && id ? id : null;
    }
    private _stationIds(): string[] {
        const stations = this.fontMap.get('masters');
        if (!(stations instanceof Y.Array)) return [];
        return stations
            .toArray()
            .map((station) =>
                station instanceof Y.Map
                    ? station.get('id')
                    : (station as { id?: unknown } | undefined)?.id
            )
            .filter((id): id is string => typeof id === 'string' && !!id);
    }
    /** All kerning pairs grouped by station id and direction in a single bucket pass. */
    private _readAllKerningPairsByStation(): Map<
        string,
        { l: Record<string, unknown>; r: Record<string, unknown> }
    > {
        const byStation = new Map<
            string,
            { l: Record<string, unknown>; r: Record<string, unknown> }
        >();
        for (const map of this._kerningBucketMaps()) {
            map.forEach((value, key) => {
                const parsed = parseKerningKey(key);
                if (!parsed) return;
                let entry = byStation.get(parsed.masterId);
                if (!entry) {
                    entry = { l: {}, r: {} };
                    byStation.set(parsed.masterId, entry);
                }
                entry[parsed.direction][parsed.pair] = value;
            });
        }
        return byStation;
    }
    /** Flat pairs of one station and direction from the kerning rooms. */
    private _readKerningPairs(
        stationId: string,
        direction: KerningDirection
    ): Record<string, unknown> {
        const pairs: Record<string, unknown> = {};
        for (const map of this._kerningBucketMaps()) {
            map.forEach((value, key) => {
                const parsed = parseKerningKey(key);
                if (
                    parsed &&
                    parsed.masterId === stationId &&
                    parsed.direction === direction
                )
                    pairs[parsed.pair] = value;
            });
        }
        return pairs;
    }
    private _deleteLayoutBucketKey(bucket: Y.Map<unknown>, key: string): void {
        if (!bucket.has(key)) return;
        bucket.delete(key);
        const doc = bucket.doc;
        if (doc && this.yDoc.getMap(LAYOUT_MOVED_FROM_KEY).size > 0) {
            // Preserve the deletion across Y.Doc GC / `/state` snapshots while
            // retired layout rooms are still forwarding late edits (CT-6 / FH-20).
            // `false` is a live non-object entry in `forwarded`, so
            // `forwarded.has(key)` is true and `forwardedValueMatches(false, ...)`
            // is false even after compaction or on older clients.
            doc.getMap(FORWARDED_ROOT_KEY).set(key, false);
        }
    }
    /** Make one station's pairs in one direction equal `next`. */
    private _writeKerningPairs(
        stationId: string,
        direction: KerningDirection,
        next: Record<string, number> | null
    ): void {
        const wanted = next ?? {};
        const current = this._readKerningPairs(stationId, direction);
        type BucketOp =
            | { op: 'delete'; key: string }
            | { op: 'set'; key: string; value: number };
        const opsByBucket = new Map<Y.Map<unknown>, BucketOp[]>();
        const queueOp = (pair: string, op: BucketOp) => {
            const bucket = this._kerningBucketMap(pair);
            let list = opsByBucket.get(bucket);
            if (!list) {
                list = [];
                opsByBucket.set(bucket, list);
            }
            list.push(op);
        };
        for (const pair of Object.keys(current)) {
            if (!(pair in wanted)) {
                queueOp(pair, {
                    op: 'delete',
                    key: kerningKey(stationId, direction, pair)
                });
            }
        }
        for (const [pair, value] of Object.entries(wanted)) {
            if (current[pair] !== value) {
                queueOp(pair, {
                    op: 'set',
                    key: kerningKey(stationId, direction, pair),
                    value
                });
            }
        }
        for (const [bucket, ops] of opsByBucket) {
            const apply = () => {
                for (const op of ops) {
                    if (op.op === 'delete')
                        this._deleteLayoutBucketKey(bucket, op.key);
                    else bucket.set(op.key, op.value);
                }
            };
            if (bucket.doc) bucket.doc.transact(apply);
            else apply();
        }
    }
    private _deleteStationKerning(stationId: string): void {
        for (const map of this._kerningBucketMaps()) {
            const keysToDelete: string[] = [];
            map.forEach((_value, key) => {
                const parsed = parseKerningKey(key);
                if (parsed && parsed.masterId === stationId)
                    keysToDelete.push(key);
            });
            if (!keysToDelete.length) continue;
            const apply = () => {
                for (const key of keysToDelete)
                    this._deleteLayoutBucketKey(map, key);
            };
            if (map.doc) map.doc.transact(apply);
            else apply();
        }
    }
    /** A station as stored in core under layout 2: without its kerning. */
    private _withoutKerning(station: unknown): unknown {
        if (!isPlainRecord(station)) return station;
        const { kerning, kerning_rtl, ...rest } = station;
        void kerning;
        void kerning_rtl;
        return rest;
    }
    /** Move a station value's kerning fields into the kerning rooms. */
    private _writeStationKerningFromValue(station: unknown): void {
        if (!isPlainRecord(station)) return;
        const stationId = typeof station.id === 'string' ? station.id : null;
        if (!stationId) return;
        for (const direction of ['l', 'r'] as const) {
            const field = kerningFieldForDirection(direction);
            if (field in station) {
                this._writeKerningPairs(
                    stationId,
                    direction,
                    flattenKerningMap(station[field])
                );
            }
        }
    }
    /**
     * Layout 2 writes that no single Y path can express. Returns true when
     * the write was handled here.
     */
    private _layoutSetPath(
        path: Array<string | number>,
        value: unknown,
        options?: { insert?: boolean }
    ): boolean {
        if (path[0] === LAYOUT_MAP_KEY) {
            // Only adoptRoomLayout (and a later rebase) writes the layout.
            return true;
        }
        const layout = this.roomLayout;
        if (!layout) return false;
        const root = path[0];
        if (root === 'features' && path.length === 1) {
            setYPath(this._featuresRoot(), ['features'], value);
            return true;
        }
        if (root === CORE_CODEPOINT_INDEX_KEY) {
            // Derived from the catalog in memory; never stored in layout 2.
            return true;
        }
        if (root === CORE_GLYPH_CATALOG_KEY && path.length === 1) {
            const next = asPlainRecord(value);
            for (const map of this._catalogBucketMaps()) {
                for (const glyphId of [...map.keys()]) {
                    if (!(glyphId in next))
                        this._deleteLayoutBucketKey(map, glyphId);
                }
            }
            for (const [glyphId, entry] of Object.entries(next)) {
                this._replaceYMapEntry(
                    this._catalogBucketMap(glyphId),
                    glyphId,
                    entry
                );
            }
            return true;
        }
        if (root !== 'masters') return false;
        if (path.length === 1) {
            const next = Array.isArray(value) ? value : [];
            const keep = new Set(
                next
                    .map((station) => (station as { id?: unknown })?.id)
                    .filter((id): id is string => typeof id === 'string')
            );
            for (const stationId of this._stationIds()) {
                if (!keep.has(stationId)) this._deleteStationKerning(stationId);
            }
            const existing = new Set(this._stationIds());
            this._replaceYMapEntry(
                this.fontMap,
                'masters',
                next.map((station) => this._withoutKerning(station))
            );
            // Kerning edits arrive on kerning paths. A whole station list only
            // brings the kerning of stations that are new here: a copy read
            // before the kerning rooms loaded would otherwise wipe them.
            for (const station of next) {
                const id = (station as { id?: unknown } | null)?.id;
                if (typeof id === 'string' && !existing.has(id))
                    this._writeStationKerningFromValue(station);
            }
            return true;
        }
        if (path.length === 2) {
            const id = (value as { id?: unknown } | null)?.id;
            const isNew =
                typeof id === 'string' && !this._stationIds().includes(id);
            setYPath(this.fontMap, path, this._withoutKerning(value), options);
            if (isNew) this._writeStationKerningFromValue(value);
            return true;
        }
        const direction = kerningFieldDirection(String(path[2]));
        if (!direction) return false;
        const stationId = this._stationIdAt(Number(path[1]));
        if (!stationId) return true;
        if (path.length === 3) {
            this._writeKerningPairs(
                stationId,
                direction,
                flattenKerningMap(value)
            );
            return true;
        }
        const pair = String(path[3]);
        const bucket = this._kerningBucketMap(pair);
        const key = kerningKey(stationId, direction, pair);
        if (value === undefined || value === null) {
            this._deleteLayoutBucketKey(bucket, key);
        } else if (bucket.get(key) !== value) bucket.set(key, value);
        return true;
    }
    private _layoutDeletePath(path: Array<string | number>): boolean {
        if (path[0] === LAYOUT_MAP_KEY) {
            // A layout is never taken back; a rebase replaces it.
            return true;
        }
        const layout = this.roomLayout;
        if (!layout) return false;
        const root = path[0];
        if (root === 'features' && path.length === 1) {
            this._featuresRoot().delete('features');
            return true;
        }
        if (root === CORE_CODEPOINT_INDEX_KEY) return true;
        if (root === CORE_GLYPH_CATALOG_KEY && path.length === 1) {
            for (const map of this._catalogBucketMaps()) {
                for (const glyphId of [...map.keys()])
                    this._deleteLayoutBucketKey(map, glyphId);
            }
            return true;
        }
        if (root !== 'masters') return false;
        if (path.length === 1) {
            for (const stationId of this._stationIds())
                this._deleteStationKerning(stationId);
            this.fontMap.delete('masters');
            return true;
        }
        if (path.length === 2) {
            const stationId = this._stationIdAt(Number(path[1]));
            if (stationId) this._deleteStationKerning(stationId);
            deleteYPath(this.fontMap, path);
            return true;
        }
        const direction = kerningFieldDirection(String(path[2]));
        if (!direction) return false;
        const stationId = this._stationIdAt(Number(path[1]));
        if (!stationId) return true;
        if (path.length === 3) {
            this._writeKerningPairs(stationId, direction, null);
            return true;
        }
        const pair = String(path[3]);
        this._deleteLayoutBucketKey(
            this._kerningBucketMap(pair),
            kerningKey(stationId, direction, pair)
        );
        return true;
    }
    /** Layout 2 reads that no single Y path can express; undefined if not. */
    private _layoutGetPath(path: Array<string | number>): {
        handled: boolean;
        value?: unknown;
    } {
        if (path[0] === LAYOUT_MAP_KEY) {
            return {
                handled: true,
                value:
                    path.length === 1
                        ? this.yDoc.getMap(LAYOUT_MAP_KEY)
                        : getYPath(
                              this.yDoc.getMap(LAYOUT_MAP_KEY),
                              path.slice(1)
                          )
            };
        }
        if (!this.roomLayout) return { handled: false };
        const root = path[0];
        if (root === CORE_CODEPOINT_INDEX_KEY)
            return { handled: true, value: undefined };
        if (root === CORE_GLYPH_CATALOG_KEY && path.length === 1)
            return { handled: true, value: this._readCatalogJson() };
        if (root === 'masters' && path.length >= 3) {
            const direction = kerningFieldDirection(String(path[2]));
            if (!direction) return { handled: false };
            const stationId = this._stationIdAt(Number(path[1]));
            if (!stationId) return { handled: true, value: undefined };
            if (path.length === 3) {
                return {
                    handled: true,
                    value: this._readKerningPairs(stationId, direction)
                };
            }
            const pair = String(path[3]);
            return {
                handled: true,
                value: this._kerningBucketMap(pair).get(
                    kerningKey(stationId, direction, pair)
                )
            };
        }
        return { handled: false };
    }
    /**
     * Logical top-level font value as JSON: layout 2 assembles features,
     * the catalog and station kerning from their rooms.
     */
    private _readTopLevelJsonFromY(key: string): unknown {
        if (this.roomLayout) {
            if (key === 'features') {
                const features = this._featuresRoot().get('features');
                // Empty until the features room loads; its catch-up re-reads.
                return features === undefined
                    ? { classes: {}, prefixes: {}, features: [] }
                    : fromYType(features);
            }
            if (key === CORE_GLYPH_CATALOG_KEY) return this._readCatalogJson();
            if (key === CORE_CODEPOINT_INDEX_KEY)
                return codepointIndexFromCatalog(this._readCatalogJson());
            if (key === 'masters') {
                const stations = this.fontMap.get('masters');
                if (stations === undefined) return undefined;
                const json = fromYType(stations);
                if (Array.isArray(json)) {
                    const kerningByStation =
                        this._readAllKerningPairsByStation();
                    for (const station of json) {
                        if (!station || typeof station !== 'object') continue;
                        const record = station as Record<string, unknown>;
                        const id =
                            typeof record.id === 'string' ? record.id : '';
                        const entry = kerningByStation.get(id);
                        record.kerning = entry ? entry.l : {};
                        record.kerning_rtl = entry ? entry.r : {};
                    }
                }
                return json;
            }
        }
        const value = this.fontMap.get(key);
        return value === undefined ? undefined : fromYType(value);
    }
    /** Top-level keys of the logical font, across core and layout rooms. */
    private _logicalTopLevelKeys(): Set<string> {
        const keys = new Set<string>();
        this.fontMap.forEach((_value: unknown, key: string) => {
            keys.add(key);
        });
        if (this.roomLayout) {
            keys.add('features');
            keys.add(CORE_GLYPH_CATALOG_KEY);
            keys.add(CORE_CODEPOINT_INDEX_KEY);
        }
        return keys;
    }
    /**
     * Writing the layout map. The first layout moves this asset's features,
     * catalog and station kerning out of core in the same core transaction;
     * the caller writes their values to the rooms right after (see
     * adoptRoomLayout).
     */
    private _setRoomLayoutValue(value: unknown): void {
        const layout = parseRoomLayout(value);
        if (!layout) return;
        const previous = this.roomLayout;
        if (
            previous &&
            (previous.catalogBuckets !== layout.catalogBuckets ||
                previous.kerningBuckets !== layout.kerningBuckets)
        ) {
            throw new Error(
                'A room layout cannot change bucket counts in place; rebase the asset.'
            );
        }
        const map = this.yDoc.getMap(LAYOUT_MAP_KEY);
        map.set('version', layout.version);
        map.set('catalogBuckets', layout.catalogBuckets);
        map.set('kerningBuckets', layout.kerningBuckets);
        this._roomLayoutCache = layout;
        if (previous) return;
        this.fontMap.delete('features');
        this.fontMap.delete(CORE_GLYPH_CATALOG_KEY);
        this.fontMap.delete(CORE_CODEPOINT_INDEX_KEY);
        const stations = this.fontMap.get('masters');
        if (stations instanceof Y.Array) {
            for (const station of stations.toArray()) {
                if (station instanceof Y.Map) {
                    station.delete('kerning');
                    station.delete('kerning_rtl');
                }
            }
        }
    }
    /**
     * True between adoptRoomLayout and publishAdoptedRoomLayout: this window
     * is the one moving the asset to layout 2 and may seed its empty rooms.
     */
    isAdoptingRoomLayout(): boolean {
        return this._layoutCoreOutbox !== null;
    }
    /**
     * Move a layout 1 asset to room layout 2 in this window: core gets the
     * layout and loses its features, catalog and station kerning; the rooms
     * get them. Nothing is sent. A new asset then seeds the whole document
     * set. An asset that already has rooms seeds the layout rooms (they can
     * be far larger than one live write) and then calls
     * publishAdoptedRoomLayout, which sends the core change to peers.
     */
    adoptRoomLayout(
        layout: RoomLayout,
        options: { seedsWholeAsset?: boolean } = {}
    ): boolean {
        if (this.roomLayout) return false;
        const features = this._readTopLevelJsonFromY('features');
        const catalog = this._readTopLevelJsonFromY(CORE_GLYPH_CATALOG_KEY);
        const stations = this._readTopLevelJsonFromY('masters');
        this._layoutCoreOutbox = [];
        this._pushApplyKind(ApplyKind.ManualEmit);
        this._capturingLayoutCore = true;
        try {
            this.yDoc.transact(
                () => this._setRoomLayoutValue(layout),
                FONT_EDIT_ORIGIN
            );
            if (features !== undefined) {
                this._ensureLayoutDoc(FONT_FEATURES_DOCUMENT_ID).transact(
                    () =>
                        setYPath(this._featuresRoot(), ['features'], features),
                    FONT_EDIT_ORIGIN
                );
            }
            const byCatalogBucket = new Map<string, Array<[string, unknown]>>();
            for (const [glyphId, entry] of Object.entries(
                (catalog as Record<string, unknown> | undefined) ?? {}
            )) {
                const documentId = catalogRoomFor(layout, glyphId);
                if (!byCatalogBucket.has(documentId))
                    byCatalogBucket.set(documentId, []);
                byCatalogBucket.get(documentId)!.push([glyphId, entry]);
            }
            for (const [documentId, entries] of byCatalogBucket) {
                const doc = this._ensureLayoutDoc(documentId);
                doc.transact(() => {
                    const map = doc.getMap(CATALOG_ROOT_KEY);
                    for (const [glyphId, entry] of entries)
                        map.set(glyphId, toYType(entry));
                }, FONT_EDIT_ORIGIN);
            }
            const byKerningBucket = collectKerningPairsByBucket(
                layout,
                stations
            );
            for (const [documentId, entries] of byKerningBucket) {
                const doc = this._ensureLayoutDoc(documentId);
                doc.transact(() => {
                    const map = doc.getMap(KERNING_ROOT_KEY);
                    for (const [key, value] of entries) map.set(key, value);
                }, FONT_EDIT_ORIGIN);
            }
            for (const documentId of layoutDocumentIds(layout))
                this._ensureLayoutDoc(documentId);
        } finally {
            this._capturingLayoutCore = false;
            this._popApplyKind();
        }
        // The rooms are seeded from these states; nothing of them is a
        // pending live delta. A new asset seeds core too.
        for (const documentId of layoutDocumentIds(layout)) {
            this._noteWholeStateDelivered(documentId);
            // Built here: this window holds each seeded room's whole state.
            this._stateLoadedDocumentIds.add(documentId);
        }
        if (options.seedsWholeAsset) {
            this._noteWholeStateDelivered(FONT_CORE_DOCUMENT_ID);
            this._layoutCoreOutbox = null;
        }
        this._notifyWorkerDocumentReplace([
            FONT_CORE_DOCUMENT_ID,
            FONT_FEATURES_DOCUMENT_ID,
            ...kerningRoomIds(layout)
        ]);
        return true;
    }
    /**
     * Build normalized Room Layout 2 seed shards on a detached clone so
     * `saveAs()` from a live cloud session never mutates the live bridge
     * (catalog, deps, or room layout) before Cloud Font A disconnects.
     */
    prepareDetachedSeedShards(options: {
        owned: CloudOwnedFontData;
        fontJson: Record<string, unknown>;
        layout: RoomLayout;
        alreadyDetached?: boolean;
        prebuiltDeps?: FontDepsIndex | null;
    }): { shards: EncodedShard[]; wroteDeps: boolean } {
        const allShards = this.encodeDocumentSet({ copyBytes: false });
        const nonGlyphShards: EncodedShard[] = [];
        const glyphShards: EncodedShard[] = [];
        for (const shard of allShards) {
            if (shard.documentId.startsWith('glyph:')) {
                glyphShards.push({
                    documentId: shard.documentId,
                    bytes: shard.bytes.slice()
                });
            } else {
                nonGlyphShards.push(shard);
            }
        }
        const clone = new PatchSyncEngine('save-as-seed-clone');
        try {
            clone.applySnapshotBytes(nonGlyphShards);
            clone._roomLayoutCache = undefined;
            const existingOptHandle = getRustDocHandle(options.fontJson);
            if (existingOptHandle !== null) {
                clone._releaseOwnedDocHandle();
                if (options.alreadyDetached) {
                    clone._docHandle = existingOptHandle;
                    clone._ownsDocHandle = false;
                    clone._docRootView = options.fontJson as Record<
                        string,
                        Unsafe
                    >;
                } else {
                    clone._docHandle = copyRustDoc(existingOptHandle);
                    clone._ownsDocHandle = true;
                    clone._docRootView = createRustDocRootView<
                        Record<string, Unsafe>
                    >(clone._docHandle);
                }
            } else {
                clone._attachDoc(
                    options.alreadyDetached
                        ? options.fontJson
                        : cloneJsonValue(options.fontJson)
                );
            }
            clone.syncCloudOwnedProjection(options.owned);
            const wroteDeps = clone.syncCompleteFontDepsFromLoadedGlyphs(
                options.fontJson,
                options.prebuiltDeps
            );
            if (!wroteDeps) return { shards: [], wroteDeps: false };
            clone.adoptRoomLayout(options.layout, { seedsWholeAsset: true });
            return {
                shards: [...clone.encodeDocumentSetForSeed(), ...glyphShards],
                wroteDeps: true
            };
        } finally {
            clone.destroy();
        }
    }
    /**
     * After disconnecting Cloud Font A during `saveAs()`, merge Pass 1's
     * detached non-glyph shards (core layout, deps, and layout docs) into the
     * live bridge so it shares Pass 1's exact Yjs state vectors, then carry
     * over any mutations that landed on Cloud Font A during Pass 1.
     */
    adoptPreparedSeedShards(options: {
        shards: ReadonlyArray<EncodedShard>;
        owned: CloudOwnedFontData;
        fontJson: Record<string, unknown>;
        prebuiltDeps?: FontDepsIndex | null;
    }): void {
        const wasLayout1 = !this.roomLayout;
        const preApplyFeatures = wasLayout1
            ? this._readTopLevelJsonFromY('features')
            : undefined;
        const preApplyStations = wasLayout1
            ? this._readTopLevelJsonFromY('masters')
            : undefined;
        const nonGlyphShards = options.shards.filter(
            (shard) =>
                shard.documentId === FONT_CORE_DOCUMENT_ID ||
                shard.documentId === FONT_DEPS_DOCUMENT_ID ||
                isLayoutDocumentId(shard.documentId)
        );
        if (nonGlyphShards.length > 0) {
            this.applySnapshotBytes(nonGlyphShards);
            this._roomLayoutCache = undefined;
        }
        const layout = this.roomLayout;
        if (wasLayout1 && layout) {
            // Remove any Layout 1 keys resurrected by concurrent edits during Pass 1.
            this._pushApplyKind(ApplyKind.ManualEmit);
            try {
                const hasResidualCoreKeys =
                    this.fontMap.has('features') ||
                    this.fontMap.has(CORE_GLYPH_CATALOG_KEY) ||
                    this.fontMap.has(CORE_CODEPOINT_INDEX_KEY);
                const stationsY = this.fontMap.get('masters');
                let hasResidualStationKerning = false;
                if (stationsY instanceof Y.Array) {
                    for (const station of stationsY.toArray()) {
                        if (
                            station instanceof Y.Map &&
                            (station.has('kerning') ||
                                station.has('kerning_rtl'))
                        ) {
                            hasResidualStationKerning = true;
                            break;
                        }
                    }
                }
                if (hasResidualCoreKeys || hasResidualStationKerning) {
                    this.yDoc.transact(() => {
                        this.fontMap.delete('features');
                        this.fontMap.delete(CORE_GLYPH_CATALOG_KEY);
                        this.fontMap.delete(CORE_CODEPOINT_INDEX_KEY);
                        if (stationsY instanceof Y.Array) {
                            for (const station of stationsY.toArray()) {
                                if (station instanceof Y.Map) {
                                    station.delete('kerning');
                                    station.delete('kerning_rtl');
                                }
                            }
                        }
                    }, FONT_EDIT_ORIGIN);
                }
                // Carry over any features edit that happened in Layout 1 during Pass 1.
                const existingFeatures = fromYType(
                    this._featuresRoot().get('features')
                );
                if (!this._isDeepEqual(preApplyFeatures, existingFeatures)) {
                    this._ensureLayoutDoc(FONT_FEATURES_DOCUMENT_ID).transact(
                        () => {
                            if (preApplyFeatures !== undefined) {
                                setYPath(
                                    this._featuresRoot(),
                                    ['features'],
                                    preApplyFeatures
                                );
                            } else this._featuresRoot().delete('features');
                        },
                        FONT_EDIT_ORIGIN
                    );
                }
                // Carry over any kerning edits that happened in Layout 1 during Pass 1.
                const desiredKerningByDoc = collectKerningPairsByBucket(
                    layout,
                    preApplyStations,
                    true
                );
                for (const [documentId, desired] of desiredKerningByDoc) {
                    const doc = this._ensureLayoutDoc(documentId);
                    const map = doc.getMap(KERNING_ROOT_KEY);
                    let dirty = false;
                    for (const [key, value] of desired) {
                        if (map.get(key) !== value) {
                            dirty = true;
                            break;
                        }
                    }
                    if (!dirty) {
                        for (const key of map.keys()) {
                            if (!desired.has(key)) {
                                dirty = true;
                                break;
                            }
                        }
                    }
                    if (dirty) {
                        doc.transact(() => {
                            for (const [key, value] of desired) {
                                if (map.get(key) !== value) map.set(key, value);
                            }
                            for (const key of [...map.keys()]) {
                                if (!desired.has(key)) map.delete(key);
                            }
                        }, FONT_EDIT_ORIGIN);
                    }
                }
            } finally {
                this._popApplyKind();
            }
            this._notifyWorkerDocumentReplace([
                FONT_CORE_DOCUMENT_ID,
                FONT_FEATURES_DOCUMENT_ID,
                ...kerningRoomIds(layout)
            ]);
        }
        if (layout) {
            for (const documentId of layoutDocumentIds(layout)) {
                this._ensureLayoutDoc(documentId);
                this._noteWholeStateDelivered(documentId);
                this._stateLoadedDocumentIds.add(documentId);
            }
            this._noteWholeStateDelivered(FONT_CORE_DOCUMENT_ID);
            this._noteWholeStateDelivered(FONT_DEPS_DOCUMENT_ID);
            this._layoutCoreOutbox = null;
        }
        this.syncCloudOwnedProjection(options.owned);
        const existingDeps = readFontDepsIndex(this.depsDoc.getMap('deps'));
        const desiredDeps =
            options.prebuiltDeps ?? buildFontDepsIndex(options.fontJson);
        if (!this._isDeepEqual(existingDeps, desiredDeps))
            this.syncCompleteFontDepsFromLoadedGlyphs(
                options.fontJson,
                options.prebuiltDeps
            );
    }
    /**
     * Send the core half of adoptRoomLayout once the layout rooms are seeded:
     * peers read the layout and stop reading features, the catalog and
     * kerning from core.
     */
    publishAdoptedRoomLayout(): boolean {
        const queued = this._layoutCoreOutbox;
        if (!queued || !this.roomLayout) return false;
        const deferred = this._deferredCoreAfterLayoutOutbox;
        const deferredEntries = this._deferredCoreEntriesAfterLayout;
        this._layoutCoreOutbox = null;
        this._deferredCoreAfterLayoutOutbox = [];
        this._deferredCoreEntriesAfterLayout = [];
        if (queued.length) {
            const update =
                queued.length === 1 ? queued[0] : Y.mergeUpdates(queued);
            const historyItemId = this._createHistoryItemId();
            const entries = [
                LAYOUT_MAP_KEY,
                'features',
                CORE_GLYPH_CATALOG_KEY,
                'masters'
            ].map((path) =>
                this._createSyntheticLogEntry({
                    historyItemId,
                    transactionLabel: 'Room layout',
                    path,
                    compileChangeSource: 'cloud-room-layout'
                })
            );
            this._emitLocalUpdate(update, entries, FONT_CORE_DOCUMENT_ID, {
                skipCollaborationLog: true
            });
        }
        if (deferred.length) {
            const deferredUpdate =
                deferred.length === 1 ? deferred[0] : Y.mergeUpdates(deferred);
            if (!isEmptyYjsUpdate(deferredUpdate)) {
                let entriesToEmit = deferredEntries;
                if (!entriesToEmit.length) {
                    const fontMap = this.yDoc.getMap('font');
                    const scopedTopKeys = [...fontMap.keys()].filter(
                        (k) => k !== 'glyphs'
                    );
                    const historyItemId = this._createHistoryItemId();
                    entriesToEmit = (
                        scopedTopKeys.length ? scopedTopKeys : ['note']
                    ).map((path) =>
                        this._createSyntheticLogEntry({
                            historyItemId,
                            transactionLabel: 'Document update',
                            path
                        })
                    );
                }
                this._emitLocalUpdate(
                    deferredUpdate,
                    entriesToEmit,
                    FONT_CORE_DOCUMENT_ID,
                    { skipCollaborationLog: true }
                );
            }
        }
        return queued.length > 0;
    }
    documentIdForPath(path: Array<string | number>): string {
        const layout = this._routingLayout();
        if (layout) {
            if (path[0] === 'features') return FONT_FEATURES_DOCUMENT_ID;
            if (path[0] === CORE_GLYPH_CATALOG_KEY && path.length >= 2)
                return catalogRoomFor(layout, String(path[1]));
            if (
                path[0] === 'masters' &&
                path.length >= 3 &&
                kerningFieldDirection(String(path[2]))
            ) {
                // A whole kerning map spreads over every bucket (see
                // _extraLayoutDocumentIds); it does not touch core.
                return path.length === 3
                    ? kerningRoomIds(layout)[0]
                    : kerningRoomFor(layout, String(path[3]));
            }
        }
        if (path[0] === 'glyphs' && path.length >= 2) {
            const key = String(path[1]);
            const glyphId =
                this._glyphIdByName.get(key) ||
                this._retiredGlyphIdByName.get(key) ||
                key;
            return glyphDocumentId(glyphId);
        }
        if (path[0] === 'fontDeps' || path[0] === 'deps')
            return FONT_DEPS_DOCUMENT_ID;
        return FONT_CORE_DOCUMENT_ID;
    }
    private _collectGlyphRenamesFromEntries(
        entries: ChangeLogEntry[]
    ): GlyphRename[] {
        return entries.flatMap((entry) =>
            normalizeGlyphRenames(entry.glyphRenames)
        );
    }
    private _liveGlyphName(
        pathName: string,
        renames: GlyphRename[] = []
    ): string {
        if (this._glyphIdByName.has(pathName)) return pathName;
        for (const rename of renames) {
            if (
                rename.oldName === pathName &&
                this._glyphIdByName.has(rename.newName)
            )
                return rename.newName;
            if (
                rename.newName === pathName &&
                this._glyphIdByName.has(rename.oldName)
            )
                return rename.oldName;
        }
        return pathName;
    }
    private _recordStationIdForHistoryEntry(entry: ChangeLogEntry): void {
        if (entry.historyAction !== 'change' || !entry.path || !entry.id)
            return;
        const segments = this._parseEntryPath(entry.path);
        if (
            segments[0] !== 'masters' ||
            segments.length < 3 ||
            !/^\d+$/.test(String(segments[1]))
        )
            return;
        const stationId = this._stationIdAt(Number(segments[1]));
        if (stationId) this._stationIdByHistoryEntryId.set(entry.id, stationId);
    }
    private _resolveStationPathForHistoryEntry(
        entry: ChangeLogEntry,
        path: Array<string | number>
    ): Array<string | number> {
        if (
            path[0] === 'masters' &&
            path.length >= 3 &&
            typeof path[1] === 'number'
        ) {
            const recordedStationId = this._stationIdByHistoryEntryId.get(
                entry.id
            );
            if (recordedStationId) {
                const currentIndex =
                    this._stationIds().indexOf(recordedStationId);
                if (currentIndex < 0) {
                    throw new Error(
                        `Cannot replay ${entry.path}: station “${recordedStationId}” no longer exists`
                    );
                }
                if (currentIndex !== path[1]) {
                    const remapped = [...path];
                    remapped[1] = currentIndex;
                    return remapped;
                }
            }
        }
        return path;
    }
    private _documentIdForHistoryEntry(
        entry: ChangeLogEntry,
        extraRenames: GlyphRename[] = []
    ): string {
        if (!entry.path || entry.path === 'font') return FONT_CORE_DOCUMENT_ID;
        const segments = this._resolveStationPathForHistoryEntry(
            entry,
            this._toYDocPath(this._parseEntryPath(entry.path))
        );
        if (segments[0] === 'glyphs' && segments.length >= 2) {
            const liveName = this._liveGlyphName(String(segments[1]), [
                ...normalizeGlyphRenames(entry.glyphRenames),
                ...extraRenames
            ]);
            return this.documentIdForPath([
                'glyphs',
                liveName,
                ...segments.slice(2)
            ]);
        }
        return this.documentIdForPath(segments);
    }
    /**
     * The Y.Doc object that holds a document here, or null when it is not
     * loaded. Its identity changes when the document is unloaded or
     * replaced, so state keyed by it (catch-up cursors) goes with it.
     */
    getDocumentInstance(documentId: string): Y.Doc | null {
        return this._docForId(documentId);
    }
    /**
     * Non-waking residency check: true when `documentId` is held in this
     * window (live or dormant), without waking dormant glyph shards.
     */
    hasDocumentInstance(documentId: string): boolean {
        return this._hasDocForId(documentId);
    }
    /**
     * Stable residency token for `documentId`, or null when not loaded.
     * Preserved across `_parkGlyphDoc`/`_wakeGlyphDoc` and replaced only when
     * the document is truly unloaded, replaced, or reinitialized.
     */
    getDocumentResidencyToken(documentId: string): object | null {
        if (!this._hasDocForId(documentId)) return null;
        const canonicalId = this._canonicalDocumentId(documentId);
        let token = this._documentResidencyTokens.get(canonicalId);
        if (!token) {
            token = {};
            this._documentResidencyTokens.set(canonicalId, token);
        }
        return token;
    }
    private _canonicalDocumentId(documentId: string): string {
        if (
            documentId === FONT_CORE_DOCUMENT_ID ||
            documentId === FONT_DEPS_DOCUMENT_ID ||
            isLayoutDocumentId(documentId) ||
            documentId.startsWith('glyph:')
        )
            return documentId;
        return glyphDocumentId(documentId);
    }
    private _allocateResidencyToken(documentId: string): object {
        const canonicalId = this._canonicalDocumentId(documentId);
        const token = {};
        this._documentResidencyTokens.set(canonicalId, token);
        return token;
    }
    private _deleteResidencyToken(documentId: string): void {
        this._documentResidencyTokens.delete(
            this._canonicalDocumentId(documentId)
        );
    }
    private _docForId(documentId: string): Y.Doc | null {
        if (documentId === FONT_CORE_DOCUMENT_ID) return this.yDoc;
        if (documentId === FONT_DEPS_DOCUMENT_ID) return this.depsDoc;
        if (isLayoutDocumentId(documentId)) {
            return (
                this._layoutDocs.get(documentId) ||
                this._getRetiredLayoutDocs()?.get(documentId) ||
                null
            );
        }
        if (documentId.startsWith('glyph:')) {
            return (
                this._wakeGlyphDoc(documentId.slice('glyph:'.length)) || null
            );
        }
        return this._wakeGlyphDoc(documentId) || null;
    }
    /**
     * Non-waking residency check matching `_docForId(documentId) !== null`,
     * without waking dormant glyph shards from `_dormantGlyphStates`.
     */
    private _hasDocForId(documentId: string): boolean {
        if (
            documentId === FONT_CORE_DOCUMENT_ID ||
            documentId === FONT_DEPS_DOCUMENT_ID
        )
            return true;
        if (isLayoutDocumentId(documentId)) {
            return (
                this._layoutDocs.has(documentId) ||
                this._getRetiredLayoutDocs()?.has(documentId) === true
            );
        }
        if (documentId.startsWith('glyph:'))
            return this._hasHeldGlyphDoc(documentId.slice('glyph:'.length));
        return this._hasHeldGlyphDoc(documentId);
    }
    /** True when this window holds the glyph shard (either live or dormant). */
    private _hasHeldGlyphDoc(glyphId: string): boolean {
        return this._glyphShards.has(glyphId);
    }
    private _heldGlyphDocCount(): number {
        return this._glyphShards.size;
    }
    private _touchLiveGlyphDoc(glyphId: string): void {
        // Refresh Set insertion order for O(1) LRU tracking.
        this._liveGlyphLruOrder.delete(glyphId);
        this._liveGlyphLruOrder.add(glyphId);
    }
    /**
     * Return the live Y.Doc for `glyphId`, rehydrating a dormant shard on
     * demand while preserving exact CRDT item IDs, clientIDs, clocks, and
     * state vectors.
     */
    private _wakeGlyphDoc(glyphId: string): Y.Doc | null {
        const entry = this._glyphShards.get(glyphId);
        if (!entry) return null;
        if (entry.kind === 'live') {
            this._touchLiveGlyphDoc(glyphId);
            return entry.doc;
        }
        const documentId = glyphDocumentId(glyphId);
        const doc = new Y.Doc({ gc: true });
        Y.applyUpdate(doc, entry.bytes, SYSTEM_REMOTE_ORIGIN);
        if (entry.checkpointSha256)
            this._documentCheckpoints.set(doc, entry.checkpointSha256);
        this._glyphShards.set(glyphId, {
            kind: 'live',
            doc,
            checkpointSha256: entry.checkpointSha256
        });
        this._touchLiveGlyphDoc(glyphId);
        this._bindDocUpdates(doc, documentId);
        if (
            this._glyphEvictionSuspendDepth === 0 &&
            this._liveGlyphLruOrder.size > PatchSyncEngine.MAX_LIVE_GLYPH_DOCS
        ) {
            this._evictIdleLiveGlyphDocs(
                PatchSyncEngine.MAX_LIVE_GLYPH_DOCS,
                glyphId
            );
        }
        return doc;
    }
    /**
     * Compact a live glyph Y.Doc back into a dormant shard and destroy its
     * decoded CRDT tree when it has no pending/unsent/in-flight state.
     */
    private _parkGlyphDoc(glyphId: string, protectGlyphId?: string): boolean {
        if (glyphId === protectGlyphId) return false;
        const entry = this._glyphShards.get(glyphId);
        if (!entry || entry.kind !== 'live') return false;
        const doc = entry.doc;
        const documentId = glyphDocumentId(glyphId);
        if (
            this._pendingDestroyedGlyphIds.has(glyphId) ||
            this._outbox.get(documentId)?.length ||
            this.hasGlyphCatchUp(documentId) ||
            isDocumentBroken(doc) ||
            this.isDocumentIdBroken(documentId)
        )
            return false;
        // CW-107 / CT-99 / CT-109 / PM-236: Tombstoned glyphs with no retained
        // local state and no remaining live model entry can be torn down directly
        // instead of encoding into dormant bytes.
        const mappedName = this._glyphNameById.get(glyphId);
        const glyphMap = doc.getMap('glyph');
        const isEmpty = glyphMap.size === 0;
        if (
            this._isTombstonedGlyphDocument(documentId) &&
            !this._isGlyphStillModeledUnderId(glyphId, mappedName) &&
            !this._glyphHasRetainedLocalState(glyphId, mappedName)
        ) {
            const evictedDocId = this._evictGlyphShard(glyphId, mappedName);
            this._workerDocumentUnloadCallback?.([evictedDocId]);
            return true;
        }
        const bytes =
            this._encodedDocCache.get(doc) ?? Y.encodeStateAsUpdate(doc);
        if (doc.hasNoPendingState()) this._verifiedDormantStates.add(bytes);
        const checkpoint =
            this._documentCheckpoints.get(doc) ?? entry.checkpointSha256;
        const rawRevision = doc
            .getMap(GLYPH_SYNC_MAP_KEY)
            .get(GLYPH_SYNC_REVISION_KEY);
        const syncRevision =
            typeof rawRevision === 'string' && rawRevision ? rawRevision : null;
        const rawName = !isEmpty ? glyphMap.get('name') : null;
        const storedName =
            typeof rawName === 'string' && rawName ? rawName : null;
        this._glyphShards.set(glyphId, {
            kind: 'dormant',
            bytes,
            checkpointSha256: checkpoint,
            syncRevision,
            storedName,
            isEmpty
        });
        this._liveGlyphLruOrder.delete(glyphId);
        this._lastEncodedShardBytes.set(documentId, bytes.byteLength);
        this._docUpdateUnsubById.get(documentId)?.();
        this._docUpdateUnsubById.delete(documentId);
        this._deleteEncodedDocCache(doc);
        doc.destroy();
        return true;
    }
    /**
     * Run `fn` with LRU glyph-doc eviction suspended so multi-glyph batches do
     * not destroy earlier woken docs mid-operation, then evict back to
     * `maxLive` once the outermost suspension ends.
     */
    private _withGlyphEvictionSuspended<T>(
        fn: () => T,
        maxLive: number = PatchSyncEngine.MAX_LIVE_GLYPH_DOCS
    ): T {
        this._glyphEvictionSuspendDepth += 1;
        try {
            return fn();
        } finally {
            this._glyphEvictionSuspendDepth -= 1;
            if (this._glyphEvictionSuspendDepth === 0)
                this._evictIdleLiveGlyphDocs(maxLive);
        }
    }
    /**
     * Read a resident glyph shard's `__sync.revision` token without waking
     * dormant shards whose revision was cached at park time.
     */
    private _readGlyphSyncRevision(glyphId: string): string | null {
        const entry = this._glyphShards.get(glyphId);
        if (!entry) return null;
        if (entry.kind === 'live') {
            const raw = entry.doc
                .getMap(GLYPH_SYNC_MAP_KEY)
                .get(GLYPH_SYNC_REVISION_KEY);
            return typeof raw === 'string' && raw ? raw : null;
        }
        if (entry.syncRevision !== undefined) return entry.syncRevision;
        const doc = this._wakeGlyphDoc(glyphId);
        const raw = doc
            ?.getMap(GLYPH_SYNC_MAP_KEY)
            .get(GLYPH_SYNC_REVISION_KEY);
        return typeof raw === 'string' && raw ? raw : null;
    }
    /**
     * Read a resident glyph shard's `glyph.name` without waking dormant shards
     * whose stored name was cached at park time.
     */
    private _readGlyphStoredName(glyphId: string): string | null {
        const entry = this._glyphShards.get(glyphId);
        if (!entry) return null;
        if (entry.kind === 'live') {
            const glyphMap = entry.doc.getMap('glyph');
            const raw = glyphMap.size > 0 ? glyphMap.get('name') : null;
            return typeof raw === 'string' && raw ? raw : null;
        }
        if (entry.storedName !== undefined) return entry.storedName;
        const glyphMap = this._wakeGlyphDoc(glyphId)?.getMap('glyph');
        const raw =
            glyphMap instanceof Y.Map && glyphMap.size > 0
                ? glyphMap.get('name')
                : null;
        return typeof raw === 'string' && raw ? raw : null;
    }
    /**
     * Authoritative per-shard teardown: unsubscribes update listeners, destroys
     * any live `Y.Doc`, and drops all residency, byte-size, and revision state
     * for `glyphId`.
     */
    private _teardownGlyphShard(glyphId: string): void {
        const documentId = glyphDocumentId(glyphId);
        this._docUpdateUnsubById.get(documentId)?.();
        this._docUpdateUnsubById.delete(documentId);
        const shard = this._glyphShards.get(glyphId);
        if (shard?.kind === 'live') {
            this._deleteEncodedDocCache(shard.doc);
            const mappedName = this._glyphNameById.get(glyphId);
            const skipMaterialize =
                this._isTombstonedGlyphDocument(documentId) &&
                !this._isGlyphStillModeledUnderId(glyphId, mappedName);
            shard.doc.destroy(
                skipMaterialize ? { skipMaterialize: true } : undefined
            );
        }
        this._glyphShards.delete(glyphId);
        this._liveGlyphLruOrder.delete(glyphId);
        this._deleteResidencyToken(documentId);
        this._appliedGlyphRevisions.delete(glyphId);
        this._glyphRevisionsAwaitingFetch.delete(glyphId);
        this._lastEncodedShardBytes.delete(documentId);
        this._stateLoadedDocumentIds.delete(documentId);
        this._documentsLoadedPendingNotice.delete(documentId);
        this._blockedShardPreviousName.delete(glyphId);
    }
    /**
     * Evict least-recently-used live glyph Y.Docs back to dormant bytes until
     * at most `maxLive` remain decoded.
     */
    private _evictIdleLiveGlyphDocs(
        maxLive: number = PatchSyncEngine.MAX_LIVE_GLYPH_DOCS,
        protectGlyphId?: string
    ): number {
        if (this._deferEvictSweepDepth > 0) return 0;
        if (this._liveGlyphLruOrder.size <= maxLive) return 0;
        const rawActiveGlyphName =
            typeof window !== 'undefined'
                ? (
                      window as Window & {
                          glyphCanvas?: {
                              getCurrentGlyphName?: () => string | null;
                          };
                      }
                  ).glyphCanvas?.getCurrentGlyphName?.() || null
                : null;
        const activeGlyphName = rawActiveGlyphName
            ? (parseFeatureVariationGlyphName(rawActiveGlyphName)?.baseName ??
              rawActiveGlyphName)
            : null;
        const activeGlyphId = activeGlyphName
            ? this._glyphIdByName.get(activeGlyphName)
            : undefined;
        let parked = 0;
        for (const glyphId of [...this._liveGlyphLruOrder]) {
            if (this._liveGlyphLruOrder.size <= maxLive) break;
            if (glyphId === activeGlyphId) continue;
            if (this._parkGlyphDoc(glyphId, protectGlyphId)) parked += 1;
        }
        if (this._deferEvictSweepDepth === 0) {
            this._sweepTombstonedDormantShards();
        }
        return parked;
    }
    private _deferEvictSweepDepth = 0;
    /**
     * True when `mappedName` is still modeled in `font.glyphs` under `glyphId`
     * (CT-107 / CT-109: catalog tombstone arrived before the glyph:* delete).
     */
    private _isGlyphStillModeledUnderId(
        glyphId: string,
        mappedName: string | undefined
    ): boolean {
        return (
            !!mappedName &&
            this._glyphIdByName.get(mappedName) === glyphId &&
            (this._docView()?.glyphs ?? []).some(
                (g: { name?: string } | null | undefined) =>
                    g?.name === mappedName
            )
        );
    }
    private static readonly LARGE_GLYPH_APPLY_CLEAR_FS_BYTES = 256 * 1024;
    /**
     * CW-106 / PM-238: On large glyph applies (>= 256 KiB) for a resident glyph,
     * release heavy `format_specific` payloads in RustDocStore before
     * `applyUpdatesWithIntegrity` so old and new payloads don't coexist.
     */
    private _maybeClearResidentGlyphFormatSpecificBeforeLargeApply(
        glyphName: string | null,
        parts: readonly Uint8Array[]
    ): boolean {
        if (!glyphName) return false;
        let totalPartBytes = 0;
        for (const part of parts) totalPartBytes += part.byteLength;
        if (totalPartBytes < PatchSyncEngine.LARGE_GLYPH_APPLY_CLEAR_FS_BYTES)
            return false;
        const fontRec = this._docView() as Record<string, unknown> | null;
        const glyphsArr = Array.isArray(fontRec?.glyphs)
            ? (fontRec.glyphs as Unsafe[])
            : null;
        if (!glyphsArr) return false;
        const gIdx = this._findFontJsonGlyphIndexByName(glyphsArr, glyphName);
        if (gIdx < 0) return false;
        return clearRustGlyphFormatSpecific(glyphsArr, gIdx);
    }
    /**
     * Consolidated tombstoned glyph shard eviction (PM-227).
     * Returns `glyphDocumentId(glyphId)` so callers can batch unload notices.
     */
    private _evictGlyphShard(
        glyphId: string,
        mappedName: string | undefined
    ): string {
        this._teardownGlyphShard(glyphId);
        this._forgetGlyphNameForId(glyphId);
        this._deleteGlyphNameIfOwned(mappedName, glyphId);
        this._sparseWorkingGlyphIds.delete(glyphId);
        return glyphDocumentId(glyphId);
    }
    /** Tear down dormant tombstoned glyph shards that no longer have local state or catch-up (PM-190 / CT-109 / PM-236). */
    private _sweepTombstonedDormantShards(): void {
        const unloadedDocIds: string[] = [];
        for (const [glyphId, shard] of [...this._glyphShards.entries()]) {
            if (shard.kind !== 'dormant') continue;
            const docId = glyphDocumentId(glyphId);
            const mappedName = this._glyphNameById.get(glyphId);
            if (
                this._isTombstonedGlyphDocument(docId) &&
                !this._isGlyphStillModeledUnderId(glyphId, mappedName) &&
                !this._glyphHasRetainedLocalState(glyphId, mappedName) &&
                !this.hasUnsentLocalUpdates(docId) &&
                !this.hasGlyphCatchUp(docId) &&
                !this.isDocumentIdBroken(docId)
            ) {
                unloadedDocIds.push(this._evictGlyphShard(glyphId, mappedName));
            }
        }
        if (unloadedDocIds.length > 0) {
            this._workerDocumentUnloadCallback?.(unloadedDocIds);
        }
    }
    /**
     * The document `documentId` names. One this window does not hold is an
     * error: its bytes or writes never go into another document instead.
     */
    private _requireDocForId(documentId: string): Y.Doc {
        const doc = this._docForId(documentId);
        if (!doc) {
            throw new Error(
                `[PatchSyncEngine] “${documentId}” is not loaded in this window`
            );
        }
        return doc;
    }
    /**
     * A glyph this window does not hold is made only from its complete
     * state. A delta names only what changed, and a glyph made from it would
     * lack everything else (its name, its drawings’ widths), so it is
     * refused before the document exists. A state that integrates into an
     * empty document can still be a delta: a client’s first edit to a root
     * map starts at clock 0. A complete glyph state carries the glyph’s name.
     */
    private _assertCompleteGlyphState(
        update: Uint8Array,
        documentId: string
    ): void {
        assertCompleteGlyphState(update, documentId);
    }
    private _glyphMapForName(glyphName: string): Y.Map<unknown> | null {
        const glyphId = this._glyphIdByName.get(glyphName);
        if (glyphId) {
            const doc = this._wakeGlyphDoc(glyphId);
            const glyphMap = doc?.getMap('glyph');
            if (glyphMap instanceof Y.Map) return glyphMap;
        }
        return null;
    }
    /**
     * A remote glyphOrder update drops a name whose map is still empty.
     * The body arrives in a later packet, after that index pass, so bind the
     * document that this update just wrote before JSON is read from it.
     */
    private _bindAppliedGlyphDocument(documentId: string): void {
        if (!documentId.startsWith('glyph:')) return;
        const glyphId = documentId.slice('glyph:'.length);
        const doc = this._liveGlyphDoc(glyphId);
        const glyphMap = doc?.getMap('glyph');
        if (!(glyphMap instanceof Y.Map) || glyphMap.size === 0) return;
        const glyphName = glyphMap.get('name');
        if (typeof glyphName !== 'string' || !glyphName) return;
        const previousName = this._glyphNameById.get(glyphId);
        this._retiredGlyphIdByName.delete(glyphName);
        this._pendingDestroyedGlyphIds.delete(glyphId);
        const unblockedNames = this._syncSingleGlyphNameIndexFromDoc(
            glyphId,
            doc!,
            { ignoreCatalogTombstone: true }
        );
        const boundName = this._glyphNameById.get(glyphId);
        const glyphs = Array.isArray(this._docView()?.glyphs)
            ? (this._docView()!.glyphs as Unsafe[])
            : null;
        const existingBoundIdx =
            glyphs && boundName
                ? this._findFontJsonGlyphIndexByName(glyphs, boundName)
                : -1;
        const needsBoundPatch =
            Boolean(boundName) &&
            this._glyphIdByName.get(boundName!) === glyphId &&
            (Boolean(previousName && boundName !== previousName) ||
                (glyphs !== null &&
                    (existingBoundIdx < 0 ||
                        (typeof glyphs[existingBoundIdx]?.id === 'string' &&
                            glyphs[existingBoundIdx].id !== glyphId))));
        if (needsBoundPatch) this._patchGlyphFromYDoc(boundName!);
        for (const unblockedName of unblockedNames) {
            if (
                unblockedName !== boundName &&
                this._glyphIdByName.has(unblockedName)
            )
                this._patchGlyphFromYDoc(unblockedName);
        }
    }
    private _wakeOrCreateGlyphDoc(
        glyphId: string,
        markStateLoaded = false
    ): Y.Doc {
        let doc = this._wakeGlyphDoc(glyphId);
        if (!doc) {
            const docId = glyphDocumentId(glyphId);
            this._assertDocumentIdWritable(docId);
            doc = new Y.Doc({ gc: true });
            this._setLiveGlyphShard(glyphId, doc);
            this._allocateResidencyToken(docId);
            this._bindDocUpdates(doc, docId);
            this._noteDocumentLoaded(docId);
            if (markStateLoaded) this._stateLoadedDocumentIds.add(docId);
            // PM-160: Creating a brand-new glyph shard can push live glyph docs
            // past MAX_LIVE_GLYPH_DOCS (64); mirror _wakeGlyphDoc and evict idle
            // shards when eviction is not suspended, protecting the new glyph.
            if (
                this._glyphEvictionSuspendDepth === 0 &&
                this._liveGlyphLruOrder.size >
                    PatchSyncEngine.MAX_LIVE_GLYPH_DOCS
            ) {
                this._evictIdleLiveGlyphDocs(
                    PatchSyncEngine.MAX_LIVE_GLYPH_DOCS,
                    glyphId
                );
            }
        }
        return doc;
    }
    private _ensureGlyphDoc(
        glyphId: string,
        glyphName: string,
        glyphJson?: Record<string, unknown>
    ): Y.Doc {
        // Every caller fills it with the glyph's whole state: the font,
        // a new glyph, or a complete state checked before this.
        const doc = this._wakeOrCreateGlyphDoc(glyphId, true);
        this._glyphIdByName.set(glyphName, glyphId);
        this._glyphNameById.set(glyphId, glyphName);
        this._retiredGlyphIdByName.delete(glyphName);
        this._pendingDestroyedGlyphIds.delete(glyphId);
        if (glyphJson) {
            doc.transact(() => {
                const glyphMap = doc.getMap('glyph');
                glyphMap.forEach((_value, key) => glyphMap.delete(key));
                fillGlyphYMap(glyphJson, glyphMap);
                // A glyph's drawings map exists from its creation on, even
                // when it has no drawings yet.
                if (glyphMap.get('layers') === undefined)
                    createGlyphDrawingsMap(glyphMap);
            }, USER_EDIT_ORIGIN);
        }
        return doc;
    }
    private _destroyGlyphDocs(): void {
        for (const glyphId of [...this._glyphShards.keys()])
            this._teardownGlyphShard(glyphId);
        this._glyphShards.clear();
        this._liveGlyphLruOrder.clear();
        this._appliedGlyphRevisions.clear();
        this._glyphIdByName.clear();
        this._glyphNameById.clear();
        this._removedGlyphNameById.clear();
        this._recentShardRenames.clear();
        this._blockedShardPreviousName.clear();
    }
    /** The name the index gives a glyph id, or null. */
    glyphNameForId(glyphId: string): string | null {
        return this._glyphNameById.get(glyphId) ?? null;
    }
    glyphDocumentIdForName(glyphName: string): string | null {
        const glyphId = this._glyphIdByName.get(glyphName);
        return glyphId ? glyphDocumentId(glyphId) : null;
    }
    /** Playwright/debug: first path node x from the glyph Y.Doc, or null. */
    private debugGlyphFirstNodeX(glyphName: string): number | null {
        const glyphMap = this._glyphMapForName(glyphName);
        if (!glyphMap) return null;
        const drawings = glyphMap.get('layers');
        if (!(drawings instanceof Y.Map) || drawings.size === 0) return null;
        const firstDrawing = drawings.values().next().value;
        if (!(firstDrawing instanceof Y.Map)) return null;
        try {
            const shapes = readDrawingGeometry(firstDrawing);
            const nodes = Array.isArray(shapes?.[0]?.nodes)
                ? (shapes[0].nodes as Array<{ x?: unknown }>)
                : [];
            const x = nodes[0]?.x;
            return typeof x === 'number' && Number.isFinite(x) ? x : null;
        } catch {
            return null;
        }
    }
    debugCollabGlyphSnapshot(glyphName: string): Record<string, unknown> {
        const modelGlyph = (
            window as Window & {
                currentFontModel?: {
                    findGlyph?: (name: string) => {
                        layers?: Array<{
                            paths?: Array<{ nodes?: Array<{ x?: unknown }> }>;
                        }>;
                    };
                };
            }
        ).currentFontModel?.findGlyph?.(glyphName);
        const modelX = modelGlyph?.drawings?.[0]?.paths?.[0]?.nodes?.[0]?.x;
        const jsonGlyphs = (this._docView() as { glyphs?: unknown } | null)
            ?.glyphs;
        const jsonGlyph = Array.isArray(jsonGlyphs)
            ? jsonGlyphs.find(
                  (glyph) =>
                      glyph &&
                      typeof glyph === 'object' &&
                      (glyph as { name?: unknown }).name === glyphName
              )
            : null;
        const jsonDrawing =
            jsonGlyph && typeof jsonGlyph === 'object'
                ? (jsonGlyph as { layers?: Array<Record<string, unknown>> })
                      .layers?.[0]
                : null;
        const jsonShapes = jsonDrawing?.shapes as
            Array<{ nodes?: Array<{ x?: unknown }> }> | undefined;
        const jsonPaths = jsonDrawing?.paths as
            Array<{ nodes?: Array<{ x?: unknown }> }> | undefined;
        const jsonX =
            jsonShapes?.[0]?.nodes?.[0]?.x ?? jsonPaths?.[0]?.nodes?.[0]?.x;
        return {
            glyphName,
            glyphDocumentId: this.glyphDocumentIdForName(glyphName),
            modelX: typeof modelX === 'number' ? modelX : null,
            jsonX: typeof jsonX === 'number' ? jsonX : null,
            yDocX: this.debugGlyphFirstNodeX(glyphName)
        };
    }
    listLiveGlyphDocumentIds(): string[] {
        return [...this._glyphShards.keys()]
            .filter((glyphId) => this._glyphNameById.has(glyphId))
            .map((glyphId) => glyphDocumentId(glyphId));
    }
    /**
     * Cached Yjs encode sizes for the live tooltip. Encodes a shard when the
     * cache has never seen it so hover stays accurate after sparse hydrate.
     */
    getLiveShardSizeSnapshot(): {
        fontCoreBytes: number;
        fontDepsBytes: number;
        largestGlyphBytes: number;
        largestGlyphName: string | null;
    } {
        const encodedLength = (
            documentId: string,
            doc: Y.Doc | null | undefined
        ): number => {
            const cached = this._lastEncodedShardBytes.get(documentId);
            if (typeof cached === 'number' && Number.isFinite(cached))
                return cached;
            if (!doc) return 0;
            const byteLength = this._encodeDocCached(doc).byteLength;
            this._lastEncodedShardBytes.set(documentId, byteLength);
            return byteLength;
        };
        let largestGlyphBytes = 0;
        let largestGlyphName: string | null = null;
        for (const [glyphId, shard] of this._glyphShards) {
            if (!this._glyphNameById.has(glyphId)) continue;
            const byteLength =
                shard.kind === 'live'
                    ? encodedLength(glyphDocumentId(glyphId), shard.doc)
                    : shard.bytes.byteLength;
            if (byteLength > largestGlyphBytes) {
                largestGlyphBytes = byteLength;
                largestGlyphName = this._glyphNameById.get(glyphId) ?? null;
            }
        }
        return {
            fontCoreBytes: encodedLength(FONT_CORE_DOCUMENT_ID, this.yDoc),
            fontDepsBytes: encodedLength(FONT_DEPS_DOCUMENT_ID, this.depsDoc),
            largestGlyphBytes,
            largestGlyphName
        };
    }
    beginSparseWorkingSet(glyphIds: string[] = []): void {
        this._sparseSession = true;
        this._sparseWorkingGlyphIds = new Set(glyphIds.filter(Boolean));
    }
    hasSparseWorkingSet(): boolean {
        return this._sparseSession;
    }
    listSparseWorkingGlyphIds(): string[] {
        return [...this._sparseWorkingGlyphIds];
    }
    isSparseWorkingGlyphName(glyphName: string): boolean {
        const glyphId = this._glyphIdByName.get(glyphName);
        if (!glyphId) return false;
        return this._sparseWorkingGlyphIds.has(glyphId);
    }
    isSparseGlyphUnloaded(glyphName: string): boolean {
        if (!this._sparseSession || !glyphName) return false;
        const knownId = this._glyphIdByName.get(glyphName);
        if (knownId && this._hasHeldGlyphDoc(knownId)) return false;
        for (const glyphId of this.listLiveCatalogGlyphIds()) {
            if (this._catalogGlyphName(glyphId) === glyphName)
                return !this._hasHeldGlyphDoc(glyphId);
        }
        return false;
    }
    private _getSparseWriteDepsCache() {
        // The closure depends only on font-deps; residency is checked live.
        // Cache both the parsed font-deps edge map and per-source closures for
        // the current `_depsVersion` so multi-glyph cascades do not thrash a
        // single-entry cache and re-read the entire Y.Doc deps map per glyph.
        if (this._sparseWriteDepsCache?.version !== this._depsVersion) {
            this._sparseWriteDepsCache = {
                version: this._depsVersion,
                edges: readFontDepsIndex(this.depsDoc.getMap('deps')).edges,
                closures: new Map(),
                reverseDependents: new Map()
            };
        }
        return this._sparseWriteDepsCache;
    }
    private _resolveCachedSparseDeps(
        sourceIds: Iterable<string>,
        bucket: 'closures' | 'reverseDependents',
        compute: (args: {
            sourceIds: string[];
            edges: ReturnType<
                PatchSyncEngine['_getSparseWriteDepsCache']
            >['edges'];
        }) => string[]
    ): string[] {
        if (!this._sparseSession) return [];
        const sortedSourceIds = [...new Set(sourceIds)].filter(Boolean).sort();
        if (!sortedSourceIds.length) return [];
        const cache = this._getSparseWriteDepsCache();
        const sourceKey = sortedSourceIds.join('\0');
        const map = cache[bucket];
        let ids = map.get(sourceKey);
        if (!ids) {
            ids = compute({
                sourceIds: sortedSourceIds,
                edges: cache.edges
            });
            map.set(sourceKey, ids);
        }
        return ids;
    }
    private _sparseWriteClosureGlyphIdsForSourceIds(
        sourceIds: Iterable<string>
    ): string[] {
        return this._resolveCachedSparseDeps(
            sourceIds,
            'closures',
            sparseWriteClosureIds
        );
    }
    private _sparseReverseDependentGlyphIdsForSourceIds(
        sourceIds: Iterable<string>
    ): string[] {
        return this._resolveCachedSparseDeps(
            sourceIds,
            'reverseDependents',
            sparseReverseDependentIds
        );
    }
    private _listSparseWriteBlockerGlyphIdsForSourceIds(
        sourceIds: Iterable<string>,
        liveCatalogIds?: Set<string>
    ): string[] {
        const closureIds =
            this._sparseWriteClosureGlyphIdsForSourceIds(sourceIds);
        if (!closureIds.length) return [];
        const missing = closureIds.filter((id) => !this._hasHeldGlyphDoc(id));
        if (!missing.length) return [];
        const live = liveCatalogIds ?? new Set(this.listLiveCatalogGlyphIds());
        return missing.filter((id) => live.has(id));
    }
    private _resolveSparseSourceGlyphIds(glyphNames: Iterable<string>): {
        sourceIds: Set<string>;
        liveCatalogIds?: Set<string>;
    } {
        const uniqueNames = [...new Set(glyphNames)];
        const sourceIds = new Set<string>();
        if (!uniqueNames.length) return { sourceIds };
        let liveCatalogIds: Set<string> | undefined;
        let catalogIdByName: Map<string, string> | null = null;
        for (const name of uniqueNames) {
            let id = this._glyphIdByName.get(name);
            if (!id) {
                if (!catalogIdByName) {
                    const liveIds = this.listLiveCatalogGlyphIds();
                    liveCatalogIds = new Set(liveIds);
                    catalogIdByName = new Map<string, string>();
                    for (const glyphId of liveIds) {
                        const catalogName = this._catalogGlyphName(glyphId);
                        if (catalogName && !catalogIdByName.has(catalogName))
                            catalogIdByName.set(catalogName, glyphId);
                    }
                }
                id = catalogIdByName.get(name);
            }
            if (id) sourceIds.add(id);
        }
        return { sourceIds, liveCatalogIds };
    }
    private _listSparseWriteBlockerGlyphIds(
        glyphNames: Iterable<string>
    ): string[] {
        if (!this._sparseSession) return [];
        const { sourceIds, liveCatalogIds } =
            this._resolveSparseSourceGlyphIds(glyphNames);
        if (!sourceIds.size) return [];
        return this._listSparseWriteBlockerGlyphIdsForSourceIds(
            sourceIds,
            liveCatalogIds
        );
    }
    /**
     * Catalog glyphs that an edit of `glyphNames` would rewrite (composites,
     * metrics-key inheritors, transitively, from live font-deps) but that are
     * not resident in this sparse session. Editing those sources must wait
     * until these are hydrated: the cascade only reaches resident glyphs.
     */
    listSparseWriteBlockers(glyphNames: Iterable<string>): string[] {
        return this._listSparseWriteBlockerGlyphIds(glyphNames).map(
            (id) => this._catalogGlyphName(id) || id
        );
    }
    private _listNonResidentMetricsKeyReferences(
        rawKey: string
    ): Array<{ name: string; glyphId: string }> {
        if (!this._sparseSession) return [];
        const idByName = new Map<string, string>();
        for (const glyphId of this.listLiveCatalogGlyphIds()) {
            const name = this._catalogGlyphName(glyphId);
            if (name) idByName.set(name, glyphId);
        }
        const namesByLength = [...idByName.keys()].sort(
            (left, right) => right.length - left.length
        );
        const refs: Array<{ name: string; glyphId: string }> = [];
        for (const name of parseMetricsKeyReferencedNames(
            rawKey,
            namesByLength
        )) {
            const glyphId = idByName.get(name);
            if (glyphId && !this._hasHeldGlyphDoc(glyphId))
                refs.push({ name, glyphId });
        }
        return refs;
    }
    /**
     * Catalog glyphs a metrics-key string names that are not resident here.
     * Applying such a key would store it without resolving its value.
     */
    listNonResidentMetricsKeyReferences(rawKey: string): string[] {
        return this._listNonResidentMetricsKeyReferences(rawKey).map(
            (ref) => ref.name
        );
    }
    /**
     * Expand a kerning operand (`glyphName` or `@groupName`) to concrete glyph
     * names using the current `_fontJson` kerning groups.
     */
    private _expandKerningOperandGlyphNames(
        operand: string,
        side: 'first' | 'second'
    ): string[] {
        if (!operand) return [];
        if (operand.startsWith('@')) {
            const groupKey = operand.slice(1);
            const groups = (
                side === 'first'
                    ? this._docView()?.first_kern_groups
                    : this._docView()?.second_kern_groups
            ) as Record<string, unknown> | undefined;
            const members = groups?.[groupKey];
            if (!Array.isArray(members)) return [];
            return members.filter(
                (member): member is string =>
                    typeof member === 'string' && member.length > 0
            );
        }
        return [operand];
    }
    /**
     * Resolve non-resident live blocker glyph IDs for kerning (`masters.<idx>.kerning*`)
     * and kerning-group (`first_kern_groups`, `second_kern_groups`) mutations.
     */
    private _listSparseKerningWriteBlockerGlyphIds(
        path: Array<string | number>,
        oldVal?: unknown,
        newVal?: unknown
    ): {
        kind: 'kerning' | 'kern-groups' | null;
        blockerGlyphIds: string[];
    } {
        if (!this._sparseSession || path.length === 0)
            return { kind: null, blockerGlyphIds: [] };
        if (
            path[0] === 'masters' &&
            (path[2] === 'kerning' || path[2] === 'kerning_rtl')
        ) {
            const changedPairs: string[] = [];
            if (path.length >= 4 && typeof path[3] === 'string')
                changedPairs.push(path[3]);
            else {
                const prevMap = asPlainRecord(oldVal);
                const nextMap = asPlainRecord(newVal);
                const pairKeys = new Set([
                    ...Object.keys(prevMap),
                    ...Object.keys(nextMap)
                ]);
                for (const key of pairKeys) {
                    if (prevMap[key] !== nextMap[key]) changedPairs.push(key);
                }
            }
            const blockers = new Set<string>();
            let liveCatalogIds: Set<string> | undefined;
            const isRtl = path[2] === 'kerning_rtl';
            for (const pairKey of changedPairs) {
                const sep = pairKey.indexOf(':');
                if (sep <= 0 || sep >= pairKey.length - 1) continue;
                const firstGlyphs = this._expandKerningOperandGlyphNames(
                    pairKey.slice(0, sep),
                    isRtl ? 'second' : 'first'
                );
                const secondGlyphs = this._expandKerningOperandGlyphNames(
                    pairKey.slice(sep + 1),
                    isRtl ? 'first' : 'second'
                );
                if (!firstGlyphs.length || !secondGlyphs.length) continue;
                const firstResolved =
                    this._resolveSparseSourceGlyphIds(firstGlyphs);
                if (firstResolved.liveCatalogIds)
                    liveCatalogIds = firstResolved.liveCatalogIds;
                if (!firstResolved.sourceIds.size) continue;
                const secondResolved =
                    this._resolveSparseSourceGlyphIds(secondGlyphs);
                if (secondResolved.liveCatalogIds)
                    liveCatalogIds = secondResolved.liveCatalogIds;
                if (!secondResolved.sourceIds.size) continue;
                const firstDependents =
                    this._sparseReverseDependentGlyphIdsForSourceIds(
                        firstResolved.sourceIds
                    );
                if (!firstDependents.length) continue;
                const secondDependentSet = new Set(
                    this._sparseReverseDependentGlyphIdsForSourceIds(
                        secondResolved.sourceIds
                    )
                );
                const affectedLigatureIds = firstDependents.filter((id) =>
                    secondDependentSet.has(id)
                );
                if (!affectedLigatureIds.length) continue;
                const requiredIds = new Set<string>([
                    ...affectedLigatureIds,
                    ...this._sparseWriteClosureGlyphIdsForSourceIds(
                        affectedLigatureIds
                    )
                ]);
                const missingIds = [...requiredIds].filter(
                    (id) => !this._hasHeldGlyphDoc(id)
                );
                if (!missingIds.length) continue;
                if (!liveCatalogIds)
                    liveCatalogIds = new Set(this.listLiveCatalogGlyphIds());
                for (const id of missingIds) {
                    if (liveCatalogIds.has(id)) blockers.add(id);
                }
            }
            return { kind: 'kerning', blockerGlyphIds: [...blockers] };
        }
        if (
            path[0] === 'first_kern_groups' ||
            path[0] === 'second_kern_groups'
        ) {
            const changedMembers = new Set<string>();
            const diffMembers = (prevList: unknown, nextList: unknown) => {
                const prev = new Set(
                    Array.isArray(prevList)
                        ? prevList.filter(
                              (m): m is string =>
                                  typeof m === 'string' && m.length > 0
                          )
                        : []
                );
                const next = new Set(
                    Array.isArray(nextList)
                        ? nextList.filter(
                              (m): m is string =>
                                  typeof m === 'string' && m.length > 0
                          )
                        : []
                );
                for (const m of prev) {
                    if (!next.has(m)) changedMembers.add(m);
                }
                for (const m of next) {
                    if (!prev.has(m)) changedMembers.add(m);
                }
            };
            if (path.length >= 2) diffMembers(oldVal, newVal);
            else {
                const prevMap = asPlainRecord(oldVal);
                const nextMap = asPlainRecord(newVal);
                for (const key of new Set([
                    ...Object.keys(prevMap),
                    ...Object.keys(nextMap)
                ]))
                    diffMembers(prevMap[key], nextMap[key]);
            }
            const { sourceIds, liveCatalogIds } =
                this._resolveSparseSourceGlyphIds(changedMembers);
            if (!sourceIds.size)
                return { kind: 'kern-groups', blockerGlyphIds: [] };
            const affectedDependentIds =
                this._sparseReverseDependentGlyphIdsForSourceIds(sourceIds);
            if (!affectedDependentIds.length)
                return { kind: 'kern-groups', blockerGlyphIds: [] };
            const requiredIds = new Set<string>([
                ...affectedDependentIds,
                ...this._sparseWriteClosureGlyphIdsForSourceIds(
                    affectedDependentIds
                )
            ]);
            const missingIds = [...requiredIds].filter(
                (id) => !this._hasHeldGlyphDoc(id)
            );
            if (!missingIds.length)
                return { kind: 'kern-groups', blockerGlyphIds: [] };
            const live =
                liveCatalogIds ?? new Set(this.listLiveCatalogGlyphIds());
            return {
                kind: 'kern-groups',
                blockerGlyphIds: missingIds.filter((id) => live.has(id))
            };
        }
        return { kind: null, blockerGlyphIds: [] };
    }
    /** Refuse a write whose dependent glyphs (composites/ligatures/metrics-key followers) are not resident. */
    private _assertSparseWriteClosureResident(
        path: Array<string | number>,
        oldVal?: unknown,
        newVal?: unknown
    ): void {
        if (!this._sparseSession || path.length === 0) return;
        const fm =
            typeof window !== 'undefined' ? window.fontManager : undefined;
        const isCloud = fm?.currentFont?.isCloudBacked?.() === true;
        const unavailableSuffix = isCloud
            ? 'are still on the server'
            : 'are still loading';
        if (path[0] === 'glyphs' && path[1]) {
            const glyphName = String(path[1]);
            let blockers = this.listSparseWriteBlockers([glyphName]);
            if (blockers.length && fm?.isLocalSparseFont?.() === true) {
                fm.hydrateLocalGlyphsSyncForWrite?.([glyphName, ...blockers]);
                blockers = this.listSparseWriteBlockers([glyphName]);
            }
            if (blockers.length) {
                if (
                    fm?.usesLocalSparseHydration?.() ??
                    fm?.isLocalSparseFont?.()
                ) {
                    void fm?.ensureLocalGlyphsHydrated?.([
                        glyphName,
                        ...blockers
                    ]);
                }
                throw new Error(
                    `“${glyphName}” cannot be edited yet: glyphs that depend on it ${unavailableSuffix} (${blockers.slice(0, 5).join(', ')}${blockers.length > 5 ? ', …' : ''}).`
                );
            }
            return;
        }
        let { kind, blockerGlyphIds } =
            this._listSparseKerningWriteBlockerGlyphIds(path, oldVal, newVal);
        if (blockerGlyphIds.length && fm?.isLocalSparseFont?.() === true) {
            const names = blockerGlyphIds.map(
                (id) => this._catalogGlyphName(id) || id
            );
            fm.hydrateLocalGlyphsSyncForWrite?.(names);
            ({ kind, blockerGlyphIds } =
                this._listSparseKerningWriteBlockerGlyphIds(
                    path,
                    oldVal,
                    newVal
                ));
        }
        if (!blockerGlyphIds.length) return;
        const list = blockerGlyphIds.map(
            (id) => this._catalogGlyphName(id) || id
        );
        if (fm?.usesLocalSparseHydration?.() ?? fm?.isLocalSparseFont?.()) {
            void fm?.ensureLocalGlyphsHydrated?.(list);
        }
        if (kind === 'kerning') {
            throw new Error(
                `Kerning cannot be edited yet: ligature glyphs that depend on this pair ${unavailableSuffix} (${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}).`
            );
        }
        if (kind === 'kern-groups') {
            throw new Error(
                `Kerning groups cannot be edited yet: glyphs that depend on them ${unavailableSuffix} (${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}).`
            );
        }
    }
    /**
     * Return catalog glyph names for any non-resident ligature write blockers
     * that must be hydrated before editing a kerning pair in a sparse session.
     */
    listSparseKerningWriteBlockers(
        stationId: string,
        firstKey: string,
        secondKey: string,
        isRtl: boolean = false
    ): string[] {
        if (!this._sparseSession || !firstKey || !secondKey) return [];
        const pairKey = `${firstKey}:${secondKey}`;
        const prop = isRtl ? 'kerning_rtl' : 'kerning';
        const { blockerGlyphIds } = this._listSparseKerningWriteBlockerGlyphIds(
            ['masters', stationId || '0', prop, pairKey]
        );
        return blockerGlyphIds.map((id) => this._catalogGlyphName(id) || id);
    }
    replaceSparseWorkingGlyphIds(glyphIds: string[]): void {
        this.beginSparseWorkingSet(glyphIds);
    }
    /** Install or clear the sparse working set relayed from the main window. */
    setSparseResidency(active: boolean, workingGlyphIds: string[] = []): void {
        if (!active) {
            this._clearSparseWorkingSet();
            return;
        }
        this.beginSparseWorkingSet(workingGlyphIds);
    }
    private _clearSparseWorkingSet(): void {
        this._sparseSession = false;
        this._sparseWorkingGlyphIds.clear();
    }
    encodeDocumentState(documentId: string = FONT_CORE_DOCUMENT_ID): YjsUpdate {
        if (documentId.startsWith('glyph:')) {
            const shard = this._glyphShards.get(
                documentId.slice('glyph:'.length)
            );
            if (shard?.kind === 'dormant') return shard.bytes.slice();
        }
        const doc = this._docForId(documentId);
        return doc ? this._encodeDocCached(doc).slice() : new Uint8Array();
    }
    /**
     * Encode `documentId` after verifying it is not broken and holds no
     * unplaced Yjs structs or deletions. Uses O(1) `assertEncodableLiveDoc`
     * for live docs and `_verifiedDormantStates` for verified dormant shards,
     * falling back to `assertEncodableDocumentState` only for unverified
     * dormant bytes. Defaults to `copyBytes: true` for buffer isolation;
     * callers that immediately structured-clone (e.g. BroadcastChannel) may
     * pass `copyBytes: false`.
     */
    encodeVerifiedDocumentState(
        documentId: string = FONT_CORE_DOCUMENT_ID,
        options?: { copyBytes?: boolean }
    ): YjsUpdate {
        const copyBytes = options?.copyBytes !== false;
        assertDocumentNotBroken(documentId);
        if (documentId.startsWith('glyph:')) {
            const glyphId = documentId.slice('glyph:'.length);
            const shard = this._glyphShards.get(glyphId);
            if (shard?.kind === 'dormant') {
                if (!this._verifiedDormantStates.has(shard.bytes)) {
                    assertEncodableDocumentState(shard.bytes, documentId);
                    this._verifiedDormantStates.add(shard.bytes);
                }
                return copyBytes ? shard.bytes.slice() : shard.bytes;
            }
        }
        const doc = this._docForId(documentId);
        if (!doc) return new Uint8Array();
        assertEncodableLiveDoc(doc, documentId);
        const cached = this._encodeDocCached(doc);
        return copyBytes ? cached.slice() : cached;
    }
    encodeDocumentStateVector(
        documentId: string = FONT_CORE_DOCUMENT_ID
    ): YjsUpdate {
        if (documentId.startsWith('glyph:')) {
            const shard = this._glyphShards.get(
                documentId.slice('glyph:'.length)
            );
            if (shard?.kind === 'dormant')
                return Y.encodeStateVectorFromUpdate(shard.bytes);
        }
        const doc = this._docForId(documentId);
        return doc ? Y.encodeStateVector(doc) : new Uint8Array();
    }
    applyDocumentCheckpoint(
        documentId: string,
        state: YjsUpdate | readonly YjsUpdate[]
    ): void {
        if (!state?.length) return;
        this._withGlyphModelRebuild(
            'checkpoint',
            this._glyphNamesForRebuildHint(documentId, undefined),
            () => this._applyDocumentCheckpoint(documentId, state)
        );
    }
    private _rollbackCreatedGlyphDoc(
        glyphId: string,
        glyphName: string | null,
        previousOwnerId?: string
    ): void {
        this._teardownGlyphShard(glyphId);
        if (glyphName !== null) {
            if (this._glyphNameById.get(glyphId) === glyphName)
                this._glyphNameById.delete(glyphId);
            this._deleteGlyphNameIfOwned(glyphName, glyphId);
            if (previousOwnerId && previousOwnerId !== glyphId)
                this._glyphIdByName.set(glyphName, previousOwnerId);
        }
    }
    private _rollbackCreatedLayoutDoc(documentId: string): void {
        this._docUpdateUnsubById.get(documentId)?.();
        this._docUpdateUnsubById.delete(documentId);
        const doc = this._layoutDocs.get(documentId);
        this._layoutDocs.delete(documentId);
        this._deleteResidencyToken(documentId);
        if (doc) {
            this._deleteEncodedDocCache(doc);
            doc.destroy();
        }
        this._stateLoadedDocumentIds.delete(documentId);
        this._documentsLoadedPendingNotice.delete(documentId);
    }
    private _removeEmptiedGlyphFromFontJson(
        glyphId: string,
        glyphNameBefore: string | null
    ): void {
        const fontRecord = this._docView() as Record<string, unknown> | null;
        if (!fontRecord || !Array.isArray(fontRecord.glyphs)) return;
        const glyphs = fontRecord.glyphs as Unsafe[];
        // Match strictly by glyphId (or legacy id-less entry by name)
        // so a newly re-added glyph sharing the same name is never spliced.
        let idx = this._findFontJsonGlyphIndexById(glyphs, glyphId);
        if (idx < 0 && glyphNameBefore) {
            const byNameIdx = this._findFontJsonGlyphIndexByName(
                glyphs,
                glyphNameBefore
            );
            if (byNameIdx >= 0 && !glyphs[byNameIdx]?.id) idx = byNameIdx;
        }
        if (idx >= 0) {
            spliceArrayDiscard(glyphs, idx, 1);
            this._invalidateFontJsonGlyphIndex();
            this._noteGlyphModelRebuilt(
                glyphNameBefore ? [glyphNameBefore] : []
            );
        }
        // If a newly re-added glyph shares `glyphNameBefore` and was displaced
        // before this deletion landed, make sure the surviving glyph is
        // materialized in the model.
        const replacementId = glyphNameBefore
            ? this._glyphIdByName.get(glyphNameBefore)
            : undefined;
        if (
            glyphNameBefore &&
            replacementId &&
            replacementId !== glyphId &&
            !glyphs.some((g) => g?.id === replacementId)
        )
            this._patchGlyphFromYDoc(glyphNameBefore);
    }
    private _applyDocumentCheckpoint(
        documentId: string,
        state: YjsUpdate | readonly YjsUpdate[],
        options?: {
            skipRebuildIfUnchanged?: boolean;
            deferGeometryIntegrityPoison?: boolean;
        }
    ): { didChange: boolean } {
        const parts = Array.isArray(state)
            ? state.filter((u) => u?.byteLength > 0)
            : state?.length
              ? [state]
              : [];
        if (!parts.length) return { didChange: false };
        if (this._getRetiredLayoutDocs()?.has(documentId)) {
            const applied = this._applyRetiredLayoutUpdate(documentId, parts);
            return { didChange: applied };
        }
        if (this._isReleasedLayoutRoom(documentId)) return { didChange: false };
        if (this._isTombstonedGlyphDocument(documentId))
            return { didChange: false };
        let repairedGlyphName: string | null = null;
        let didChange = false;
        const hadFontJsonBefore = this._docView() !== null;
        const wasStateLoadedBefore =
            this._stateLoadedDocumentIds.has(documentId);
        const isGlyphDoc = documentId.startsWith('glyph:');
        const isLayoutDoc = isLayoutDocumentId(documentId);
        const glyphIdBefore = isGlyphDoc
            ? documentId.slice('glyph:'.length)
            : null;
        const wasResidentGlyphBefore = !!(
            glyphIdBefore && this._glyphShards.has(glyphIdBefore)
        );
        const glyphNameHintBefore = glyphIdBefore
            ? (this._glyphNameById.get(glyphIdBefore) ?? null)
            : null;
        const glyphModeledBefore =
            wasResidentGlyphBefore &&
            hadFontJsonBefore &&
            this._isGlyphModeledInFontJson(glyphIdBefore!, glyphNameHintBefore);
        const layoutModeledBefore =
            isLayoutDoc &&
            wasStateLoadedBefore &&
            hadFontJsonBefore &&
            this._isLayoutDocumentModeledInFontJson(documentId);
        this._pushApplyKind(ApplyKind.Remote);
        try {
            this._ensureDoc();
            let doc = this._docForId(documentId);
            let createdGlyphId: string | null = null;
            let createdLayoutDocId: string | null = null;
            let postApplyCompleteCheckError: unknown = null;
            if (!doc && isLayoutDocumentId(documentId)) {
                doc = this._ensureLayoutDoc(documentId);
                createdLayoutDocId = documentId;
            }
            if (!doc && isGlyphDoc) {
                if (parts.length === 1) {
                    this._assertCompleteGlyphState(parts[0], documentId);
                    doc = this._ensureGlyphDocFromShard({
                        documentId,
                        bytes: parts[0]
                    });
                } else {
                    try {
                        this._assertCompleteGlyphState(parts[0], documentId);
                    } catch (err) {
                        postApplyCompleteCheckError = err;
                    }
                    doc = this._ensureGlyphDoc(
                        glyphIdBefore!,
                        glyphNameHintBefore || glyphIdBefore!
                    );
                }
                createdGlyphId = glyphIdBefore;
            }
            if (!doc) doc = this._requireDocForId(documentId);
            const glyphNameBefore = glyphIdBefore
                ? (this._glyphNameById.get(glyphIdBefore) ??
                  (typeof doc.getMap('glyph').get('name') === 'string'
                      ? (doc.getMap('glyph').get('name') as string)
                      : null))
                : null;
            const clearedFormatSpecific =
                isGlyphDoc && wasResidentGlyphBefore
                    ? this._maybeClearResidentGlyphFormatSpecificBeforeLargeApply(
                          glyphNameBefore,
                          parts
                      )
                    : false;
            try {
                didChange = applyUpdatesWithIntegrity(
                    doc,
                    parts,
                    documentId,
                    SYSTEM_REMOTE_ORIGIN,
                    this._brokenScope
                );
                if (postApplyCompleteCheckError !== null) {
                    const gMap = doc.getMap('glyph');
                    const isComplete =
                        gMap.size === 0 || typeof gMap.get('name') === 'string';
                    if (!isComplete) throw postApplyCompleteCheckError;
                }
            } catch (error) {
                if (clearedFormatSpecific && glyphNameBefore) {
                    try {
                        this._patchGlyphFromYDoc(glyphNameBefore);
                    } catch {
                        // best-effort restore on failed catch-up
                    }
                }
                if (createdGlyphId)
                    this._rollbackCreatedGlyphDoc(createdGlyphId, null);
                if (createdLayoutDocId)
                    this._rollbackCreatedLayoutDoc(createdLayoutDocId);
                throw error;
            }
            if (clearedFormatSpecific && !didChange && glyphNameBefore) {
                this._patchGlyphFromYDoc(glyphNameBefore);
            }
            this._stateLoadedDocumentIds.add(documentId);
            if (documentId === FONT_CORE_DOCUMENT_ID) {
                this._recentShardRenames.clear();
                this._blockedShardPreviousName.clear();
            }
            const canSkipNoOpRebuild =
                options?.skipRebuildIfUnchanged === true &&
                !didChange &&
                wasStateLoadedBefore &&
                hadFontJsonBefore &&
                (!isGlyphDoc ||
                    (wasResidentGlyphBefore && glyphModeledBefore)) &&
                (!isLayoutDoc || layoutModeledBefore);
            if (!canSkipNoOpRebuild) {
                if (documentId === FONT_CORE_DOCUMENT_ID) {
                    this._rehydrateEntireFontJsonFromYDoc({
                        preserveDormantExisting: true
                    });
                } else if (isLayoutDocumentId(documentId)) {
                    this._syncTopLevelFontKeyFromYDoc(
                        layoutTopLevelKey(documentId)
                    );
                } else if (isGlyphDoc) {
                    const glyphId = glyphIdBefore!;
                    const glyphMap = doc.getMap('glyph');
                    let unblockedNames: string[] = [];
                    if (glyphMap.size === 0)
                        this._rebuildGlyphNameIndexFromDocs();
                    else {
                        unblockedNames = this._syncSingleGlyphNameIndexFromDoc(
                            glyphId,
                            doc
                        );
                    }
                    const glyphName = this._glyphNameById.get(glyphId);
                    if (glyphMap.size === 0) {
                        // An emptied shard is a remote deletion arriving before
                        // font-core's glyphOrder or the catalog tombstone: drop
                        // any matching entry from `_fontJson.glyphs` by id/name.
                        this._removeEmptiedGlyphFromFontJson(
                            glyphId,
                            glyphNameBefore
                        );
                    } else if (
                        glyphName &&
                        this._glyphIdByName.get(glyphName) === glyphId
                    ) {
                        this._patchGlyphFromYDoc(glyphName);
                        repairedGlyphName = glyphName;
                    }
                    for (const unblockedName of unblockedNames) {
                        if (
                            unblockedName !== glyphName &&
                            this._glyphIdByName.has(unblockedName)
                        )
                            this._patchGlyphFromYDoc(unblockedName);
                    }
                }
                this._emitAfterSync();
            }
        } finally {
            this._popApplyKind();
        }
        // Glyph shards are authoritative. Once a full checkpoint has been
        // merged, repair only that source's denormalized edge map against its
        // authoritative revision; the local deps update is then broadcast as
        // an ordinary CRDT delta. Skip during sparse HTTP hydrate: each
        // shard would otherwise POST/WS font-deps and trip rate limits.
        if (
            repairedGlyphName &&
            this._docView() &&
            this._afterSyncDeferDepth === 0
        ) {
            const glyphId = this._glyphIdByName.get(repairedGlyphName);
            const glyphRevision = glyphId
                ? this._wakeGlyphDoc(glyphId)
                      ?.getMap(GLYPH_SYNC_MAP_KEY)
                      .get(GLYPH_SYNC_REVISION_KEY)
                : null;
            const depsRevision =
                glyphId &&
                this.depsDoc.getMap('deps').get('sourceRevision') instanceof
                    Y.Map
                    ? (
                          this.depsDoc
                              .getMap('deps')
                              .get('sourceRevision') as Y.Map<unknown>
                      ).get(glyphId)
                    : null;
            if (glyphRevision !== depsRevision) {
                this.syncFontDepsFromFontJson(this._docView()!, [
                    repairedGlyphName
                ]);
            }
        }
        this._assertGeometryCompleteAfterConvergedState(documentId, {
            deferGeometryIntegrityPoison:
                options?.deferGeometryIntegrityPoison === true
        });
        this._flushStrandedOutboxes();
        return { didChange };
    }
    applyDocumentCatchUp(
        documentId: string,
        update: YjsUpdate | readonly YjsUpdate[],
        options: ApplyDocumentCatchUpOptions
    ): boolean;
    applyDocumentCatchUp(
        documentId: string,
        update: YjsUpdate | readonly YjsUpdate[],
        _collaborationMessages?: CollaborationMessageEnvelope[],
        _remoteEntries?: ChangeLogEntry[],
        expectedRevision?: string,
        options?: ApplyDocumentCatchUpOptions
    ): boolean;
    applyDocumentCatchUp(
        documentId: string,
        update: YjsUpdate | readonly YjsUpdate[],
        _collaborationMessagesOrOptions?:
            CollaborationMessageEnvelope[] | ApplyDocumentCatchUpOptions,
        _remoteEntries?: ChangeLogEntry[],
        expectedRevision?: string,
        options?: ApplyDocumentCatchUpOptions
    ): boolean {
        if (!update?.length) return false;
        const isOptionsArg =
            !!_collaborationMessagesOrOptions &&
            !Array.isArray(_collaborationMessagesOrOptions);
        const collaborationMessages = isOptionsArg
            ? undefined
            : _collaborationMessagesOrOptions;
        const resolvedOptions = isOptionsArg
            ? _collaborationMessagesOrOptions
            : options;
        return this._withGlyphModelRebuild(
            'catch-up',
            this._glyphNamesForRebuildHint(documentId, _remoteEntries),
            () =>
                this._applyDocumentCatchUp(
                    documentId,
                    update,
                    collaborationMessages,
                    _remoteEntries,
                    expectedRevision,
                    resolvedOptions
                )
        );
    }
    private _applyDocumentCatchUp(
        documentId: string,
        update: YjsUpdate | readonly YjsUpdate[],
        _collaborationMessages?: CollaborationMessageEnvelope[],
        _remoteEntries?: ChangeLogEntry[],
        expectedRevision?: string,
        options?: ApplyDocumentCatchUpOptions
    ): boolean {
        const parts = Array.isArray(update)
            ? update.filter((u) => u?.byteLength > 0)
            : update?.length
              ? [update]
              : [];
        if (!parts.length) return false;
        if (this._getRetiredLayoutDocs()?.has(documentId))
            return this._applyRetiredLayoutUpdate(documentId, parts);
        if (this._isReleasedLayoutRoom(documentId)) return false;
        // A catch-up started before the glyph was deleted (a rename's, say)
        // can land after the deletion; it must not bring the glyph back.
        // If this window already holds the pre-deletion shard, still apply an
        // incoming deletion so the local Y.Doc and the compile worker drop it
        // from GLYPH_ID_BY_NAME and recompile without the stale glyph.
        if (this._isTombstonedGlyphDocument(documentId)) {
            if (!this.hasResidentGlyphDocument(documentId)) return false;
            const glyphId = glyphIdFromDocumentId(documentId);
            const doc = glyphId ? this._wakeGlyphDoc(glyphId) : null;
            if (!glyphId || !doc) return false;
            const glyphMapBefore = doc.getMap('glyph');
            const hadGlyphDataBefore =
                glyphMapBefore instanceof Y.Map && glyphMapBefore.size > 0;
            const describedBefore = hadGlyphDataBefore
                ? this._readCatchUpDescription(documentId)
                : null;
            const modeledBefore = this._readModeledGlyphNamesAndOrder();
            const glyphNameBefore =
                this._glyphNameById.get(glyphId) ??
                (typeof glyphMapBefore.get('name') === 'string'
                    ? (glyphMapBefore.get('name') as string)
                    : null);
            let hasGlyphDataAfter = false;
            let didMutateModel = false;
            this._pushApplyKind(ApplyKind.Remote);
            try {
                applyUpdatesWithIntegrity(
                    doc,
                    parts,
                    documentId,
                    SYSTEM_REMOTE_ORIGIN,
                    this._brokenScope
                );
                const glyphMapAfter = doc.getMap('glyph');
                hasGlyphDataAfter =
                    glyphMapAfter instanceof Y.Map && glyphMapAfter.size > 0;
                const stillModeled = this._isGlyphModeledInFontJson(
                    glyphId,
                    glyphNameBefore
                );
                if (
                    !hasGlyphDataAfter &&
                    (hadGlyphDataBefore || stillModeled)
                ) {
                    this._rebuildGlyphNameIndexFromDocs();
                    this._removeEmptiedGlyphFromFontJson(
                        glyphId,
                        glyphNameBefore
                    );
                    this._emitAfterSync();
                    didMutateModel = true;
                }
            } finally {
                this._popApplyKind();
            }
            if ((hadGlyphDataBefore || didMutateModel) && !hasGlyphDataAfter) {
                this._reconcileCatchUpDocument({
                    documentId,
                    update: parts[0],
                    describedBefore,
                    fallbackGlyphName: glyphNameBefore,
                    fallbackWhenEmptyDescribed: true,
                    glyphOrderBefore: modeledBefore.glyphOrder,
                    glyphNamesBefore: modeledBefore.glyphNames
                });
            }
            return !hasGlyphDataAfter;
        }
        // Only a glyph already held here counts: hydrating a glyph for the
        // first time is not anyone’s edit.
        const isGlyphDoc = documentId.startsWith('glyph:');
        const isLayoutDoc = isLayoutDocumentId(documentId);
        const glyphIdBefore = isGlyphDoc
            ? documentId.slice('glyph:'.length)
            : null;
        const wasResidentBefore = isGlyphDoc
            ? this.hasResidentGlyphDocument(documentId)
            : this._stateLoadedDocumentIds.has(documentId) &&
              this._hasDocForId(documentId);
        const glyphNameBefore = glyphIdBefore
            ? (this._glyphNameById.get(glyphIdBefore) ?? null)
            : null;
        const glyphModeledBefore =
            isGlyphDoc &&
            wasResidentBefore &&
            this._isGlyphModeledInFontJson(glyphIdBefore!, glyphNameBefore);
        const layoutModeledBefore =
            isLayoutDoc &&
            wasResidentBefore &&
            this._isLayoutDocumentModeledInFontJson(documentId);
        const liveDoc = wasResidentBefore ? this._docForId(documentId) : null;
        // Skip cloning the pre-catch-up snapshot when the incoming update
        // carries neither new structs nor deletes relative to `liveDoc` (PM-67).
        let updateAddsState = true;
        if (
            wasResidentBefore &&
            liveDoc &&
            (!isGlyphDoc || glyphModeledBefore) &&
            (!isLayoutDoc || layoutModeledBefore)
        ) {
            try {
                updateAddsState = parts.some(
                    (part) => !liveDoc.isUpdateNoop(part)
                );
            } catch {
                updateAddsState = true;
            }
        }
        const describedBefore = updateAddsState
            ? this._readCatchUpDescription(documentId)
            : null;
        const modeledBefore = updateAddsState
            ? this._readModeledGlyphNamesAndOrder()
            : null;
        this.beginDeferredAfterSync();
        let checkpointResult: { didChange: boolean };
        try {
            checkpointResult = this._applyDocumentCheckpoint(
                documentId,
                parts,
                {
                    skipRebuildIfUnchanged: true,
                    deferGeometryIntegrityPoison:
                        options?.deferGeometryIntegrityPoison === true
                }
            );
        } finally {
            this.endDeferredAfterSync();
        }
        if (isGlyphDoc) {
            this._recordAppliedGlyphRevisionsFromMessages(
                documentId,
                _collaborationMessages,
                this._liveGlyphDoc(glyphIdBefore!)
            );
            // First-time hydration of a previously non-resident glyph always
            // delivers a full-state snapshot; if its synced revision matches
            // the current feed head, clear any superseded pre-hydration feed
            // entries that would otherwise stay stranded in
            // `_glyphRevisionsAwaitingFetch` (CT-329).
            if (!wasResidentBefore) {
                const syncedRevision = this._readGlyphSyncRevision(
                    glyphIdBefore!
                );
                if (
                    syncedRevision &&
                    this._glyphRevisionFeed.get(glyphIdBefore!) ===
                        syncedRevision
                ) {
                    this.noteGlyphRevisionFetched(
                        glyphIdBefore!,
                        syncedRevision
                    );
                }
            }
        }
        // Rely on `_applyDocumentCheckpoint`'s `afterTransaction` observer
        // (which checks `changed`, `deleteSet`, and `afterState`) rather than
        // comparing state vectors: Yjs delete-only updates do not advance the
        // state vector, so comparing state vectors alone would silently skip
        // worker sync, UI refresh, and undo conflict guards on deletions.
        const stateUnchanged = wasResidentBefore && !checkpointResult.didChange;
        // When an already-resident (and, for glyphs, already-modeled) document
        // had no Yjs transaction changes (neither structs nor deletes), the
        // catch-up was a no-op: skip redundant full-document worker replacement
        // and snapshot diffing while still running the expectedRevision check.
        const canSkipNoOpCatchUp =
            stateUnchanged &&
            (!isGlyphDoc || glyphModeledBefore) &&
            (!isLayoutDoc || layoutModeledBefore);
        if (!canSkipNoOpCatchUp) {
            // Catch-up brings in other people’s edits of a glyph that has no live
            // socket here; undo must not overwrite them.
            const touchedGlyphName =
                isGlyphDoc && wasResidentBefore && checkpointResult.didChange
                    ? (this._glyphNameById.get(
                          documentId.slice('glyph:'.length)
                      ) ?? glyphNameBefore)
                    : glyphNameBefore;
            this._reconcileCatchUpDocument({
                documentId,
                update: parts[0],
                describedBefore,
                fallbackGlyphName: touchedGlyphName,
                fallbackWhenEmptyDescribed: false,
                glyphOrderBefore: modeledBefore?.glyphOrder ?? null,
                glyphNamesBefore: modeledBefore?.glyphNames ?? null
            });
        }
        if (
            expectedRevision &&
            !this.glyphHasCatchUpRevision(documentId, expectedRevision)
        )
            return false;
        return true;
    }
    private _readModeledGlyphNamesAndOrder(): {
        glyphOrder: string[] | null;
        glyphNames: Set<string>;
    } {
        const fontRecord = this._docView() as Record<string, unknown> | null;
        const glyphOrder = Array.isArray(fontRecord?.glyphOrder)
            ? fontRecord.glyphOrder.map(String)
            : null;
        const glyphNames = new Set<string>();
        const glyphs = Array.isArray(fontRecord?.glyphs)
            ? (fontRecord.glyphs as Array<{ name?: unknown }>)
            : null;
        if (glyphs) {
            for (const g of glyphs) {
                if (typeof g?.name === 'string' && g.name) {
                    glyphNames.add(g.name);
                }
            }
        }
        return { glyphOrder, glyphNames };
    }
    private _notifyCatchUpDocumentApplied(
        documentId: string,
        update: YjsUpdate,
        describedBefore: CatchUpDescription | null,
        fallbackGlyphName: string | null,
        fallbackWhenEmptyDescribed: boolean
    ): void {
        this._reconcileCatchUpDocument({
            documentId,
            update,
            describedBefore,
            fallbackGlyphName,
            fallbackWhenEmptyDescribed
        });
    }
    private _reconcileCatchUpDocument(params: {
        documentId: string;
        update: YjsUpdate;
        describedBefore: CatchUpDescription | null;
        fallbackGlyphName: string | null;
        fallbackWhenEmptyDescribed: boolean;
        glyphOrderBefore?: string[] | null;
        glyphNamesBefore?: ReadonlySet<string> | null;
    }): CatchUpReconciliationEvent {
        const {
            documentId,
            update,
            describedBefore,
            fallbackGlyphName,
            fallbackWhenEmptyDescribed,
            glyphOrderBefore,
            glyphNamesBefore
        } = params;
        const kind: 'core' | 'layout' | 'glyph' =
            documentId === FONT_CORE_DOCUMENT_ID
                ? 'core'
                : isLayoutDocumentId(documentId)
                  ? 'layout'
                  : 'glyph';
        const firstTimeHydration = describedBefore === null;

        // (a) Reconcile RustDoc + glyphOrder via the canonical projection helper.
        const fontRecord = this._docView() as Record<string, unknown> | null;
        if (fontRecord) {
            if (
                kind === 'layout' &&
                this.roomLayout &&
                !this._isLayoutDocumentModeledInFontJson(documentId)
            ) {
                const topKey = layoutTopLevelKey(documentId);
                if (topKey) {
                    this._syncTopLevelFontKeyFromYDoc(topKey);
                }
            }
            const projectedOrder = this._projectLogicalTopLevelFromYDoc({
                keys: [],
                includeGlyphOrder: true
            });
            if (
                projectedOrder.materializeGlyphOrder &&
                projectedOrder.orderedGlyphNames &&
                !isDeepEqual(
                    fontRecord.glyphOrder,
                    projectedOrder.orderedGlyphNames
                )
            ) {
                fontRecord.glyphOrder = [...projectedOrder.orderedGlyphNames];
            }
            if (
                projectedOrder.orderedGlyphNames &&
                Array.isArray(fontRecord.glyphs) &&
                fontRecord.glyphs.length > 1
            ) {
                const orderIdx = new Map<string, number>();
                for (
                    let i = 0;
                    i < projectedOrder.orderedGlyphNames.length;
                    i += 1
                ) {
                    orderIdx.set(projectedOrder.orderedGlyphNames[i]!, i);
                }
                let lastIdx = -1;
                let outOfOrder = false;
                for (const g of fontRecord.glyphs as Array<{
                    name?: unknown;
                }>) {
                    const name = typeof g?.name === 'string' ? g.name : '';
                    const idx = orderIdx.get(name);
                    if (idx === undefined || idx <= lastIdx) {
                        outOfOrder = true;
                        break;
                    }
                    lastIdx = idx;
                }
                if (outOfOrder) {
                    this._syncAllGlyphsFromYDoc(false, {
                        preserveDormantExisting: true,
                        preserveLiveExisting: true
                    });
                }
            }
        }

        const committedEntries = describedBefore
            ? this._diffCatchUpCommittedEntries(documentId, describedBefore)
            : [];
        if (committedEntries.length > 0) {
            // Guard exactly what changed (glyph, core, or layout rooms).
            this._noteCollaboratorTouches(
                committedEntries.flatMap(conflictTouchPathsForEntry),
                committedEntries
            );
        } else if (
            fallbackGlyphName &&
            (describedBefore === null || fallbackWhenEmptyDescribed)
        ) {
            // Whole-glyph fallback only when the change could not be described.
            this._noteCollaboratorTouches([
                joinPathWithGlyphSeparator(['glyphs', fallbackGlyphName])
            ]);
        }

        const modeledAfter = this._readModeledGlyphNamesAndOrder();
        const glyphAddedSet = new Set<string>();
        const glyphRemovedSet = new Set<string>();
        const layoutKeysChangedSet = new Set<string>();
        const affectedGlyphNamesSet = new Set<string>();
        const pythonRebasePathsSet = new Set<string>();

        let glyphOrderChanged = false;
        if (
            glyphOrderBefore !== undefined &&
            glyphOrderBefore !== null &&
            modeledAfter.glyphOrder !== null &&
            !isDeepEqual(glyphOrderBefore, modeledAfter.glyphOrder)
        ) {
            glyphOrderChanged = true;
            pythonRebasePathsSet.add('glyphOrder');
        }

        if (kind === 'glyph') {
            const glyphId = glyphIdFromDocumentId(documentId);
            const currentGlyphName = glyphId
                ? (this._glyphNameById.get(glyphId) ?? null)
                : null;
            const beforeGlyphName =
                describedBefore?.kind === 'glyph' &&
                typeof describedBefore.snapshot.name === 'string' &&
                describedBefore.snapshot.name
                    ? describedBefore.snapshot.name
                    : fallbackGlyphName;
            if (!currentGlyphName) {
                const removedName = beforeGlyphName ?? glyphId ?? documentId;
                glyphRemovedSet.add(removedName);
                if (beforeGlyphName) {
                    affectedGlyphNamesSet.add(beforeGlyphName);
                    pythonRebasePathsSet.add(
                        joinPathWithGlyphSeparator(['glyphs', beforeGlyphName])
                    );
                }
            } else {
                affectedGlyphNamesSet.add(currentGlyphName);
                pythonRebasePathsSet.add(
                    joinPathWithGlyphSeparator(['glyphs', currentGlyphName])
                );
                if (firstTimeHydration) {
                    glyphAddedSet.add(currentGlyphName);
                }
                if (beforeGlyphName && beforeGlyphName !== currentGlyphName) {
                    glyphRemovedSet.add(beforeGlyphName);
                    glyphAddedSet.add(currentGlyphName);
                    affectedGlyphNamesSet.add(beforeGlyphName);
                    pythonRebasePathsSet.add(
                        joinPathWithGlyphSeparator(['glyphs', beforeGlyphName])
                    );
                }
            }
        } else if (kind === 'layout') {
            const topKey = layoutTopLevelKey(documentId);
            if (topKey) {
                layoutKeysChangedSet.add(topKey);
                pythonRebasePathsSet.add(topKey);
                if (topKey === CORE_GLYPH_CATALOG_KEY) {
                    pythonRebasePathsSet.add(CORE_CODEPOINT_INDEX_KEY);
                }
            }
            if (glyphNamesBefore) {
                for (const name of glyphNamesBefore) {
                    if (!modeledAfter.glyphNames.has(name)) {
                        glyphRemovedSet.add(name);
                        affectedGlyphNamesSet.add(name);
                        pythonRebasePathsSet.add(
                            joinPathWithGlyphSeparator(['glyphs', name])
                        );
                    }
                }
                for (const name of modeledAfter.glyphNames) {
                    if (!glyphNamesBefore.has(name)) {
                        glyphAddedSet.add(name);
                        affectedGlyphNamesSet.add(name);
                        pythonRebasePathsSet.add(
                            joinPathWithGlyphSeparator(['glyphs', name])
                        );
                    }
                }
            }
        } else {
            pythonRebasePathsSet.add('');
            if (glyphNamesBefore) {
                for (const name of glyphNamesBefore) {
                    if (!modeledAfter.glyphNames.has(name)) {
                        glyphRemovedSet.add(name);
                        affectedGlyphNamesSet.add(name);
                    }
                }
                for (const name of modeledAfter.glyphNames) {
                    if (!glyphNamesBefore.has(name)) {
                        glyphAddedSet.add(name);
                        affectedGlyphNamesSet.add(name);
                    }
                }
            }
            for (const entry of committedEntries) {
                const seg0 = getPathSegments(String(entry.path || ''))[0];
                if (
                    seg0 === 'features' ||
                    seg0 === 'masters' ||
                    seg0 === CORE_GLYPH_CATALOG_KEY
                ) {
                    layoutKeysChangedSet.add(seg0);
                } else if (seg0 === 'glyphOrder') {
                    glyphOrderChanged = true;
                }
            }
        }

        for (const entry of committedEntries) {
            const path = String(entry.path || '');
            if (path) pythonRebasePathsSet.add(path);
        }

        const pythonRebasePaths = [...pythonRebasePathsSet];
        // (b) Unconditionally rebase any active Python execution baseline.
        if (pythonRebasePaths.length > 0) {
            this._rebaseActivePythonBaseline(pythonRebasePaths);
        }

        const fromCollaborator =
            kind === 'glyph' &&
            !window.windowRole?.isLinkedWindow?.() &&
            committedEntries.length > 0;
        const event: CatchUpReconciliationEvent = {
            documentId,
            kind,
            update,
            firstTimeHydration,
            topology: {
                glyphAdded: [...glyphAddedSet],
                glyphRemoved: [...glyphRemovedSet],
                glyphOrderChanged,
                layoutKeysChanged: [...layoutKeysChangedSet]
            },
            affectedGlyphNames: [...affectedGlyphNamesSet],
            pythonRebasePaths,
            committedEntries,
            fromCollaborator
        };

        // (c) Emit one CatchUpReconciliationEvent before notifying committed
        // listeners so worker shard replacement is scheduled before refresh.
        if (documentId !== FONT_DEPS_DOCUMENT_ID) {
            if (this._catchUpReconciliationCallback) {
                this._catchUpReconciliationCallback(event);
            } else if (this._workerDocumentReplaceCallback) {
                const deletedGlyphCatchUp =
                    kind === 'glyph' &&
                    !this._glyphNameById.has(documentId.slice('glyph:'.length));
                const replaceOpts = deletedGlyphCatchUp
                    ? { firstTimeHydration, deletedGlyphCatchUp: true }
                    : { firstTimeHydration };
                if (this._workerDocumentReplaceLazyState) {
                    this._workerDocumentReplaceCallback(
                        documentId,
                        new Uint8Array(0),
                        replaceOpts
                    );
                } else {
                    // Live WS catch-up is often a delta vs the HTTP-hydrated SV.
                    // Worker replace seeds an empty Yrs doc, so it must receive a
                    // full encodeStateAsUpdate of the merged JS shard.
                    const workerState = this.encodeDocumentState(documentId);
                    if (workerState.length) {
                        this._workerDocumentReplaceCallback(
                            documentId,
                            workerState,
                            replaceOpts
                        );
                    }
                }
            }
        }

        if (committedEntries.length > 0) {
            for (const cb of this._committedChangeListeners) {
                cb(committedEntries, {
                    origin: 'remote',
                    update,
                    documentId,
                    ...(fromCollaborator ? { fromCollaborator } : {})
                });
            }
        }

        return event;
    }
    /**
     * What a catch-up may change, read before it applies: the glyph of a
     * resident glyph shard, or the core keys of a hydrated font. Null for a
     * document hydrated here for the first time, which is nobody’s edit.
     */
    private _readCatchUpDescription(
        documentId: string
    ): CatchUpDescription | null {
        if (documentId === FONT_CORE_DOCUMENT_ID) {
            const snapshot = this._readCoreCatchUpSnapshot();
            return snapshot ? { kind: 'core', snapshot } : null;
        }
        if (isLayoutDocumentId(documentId)) {
            // Layout 2 rooms hold a single core key (features, catalog, or
            // station kerning); snapshot only that key (plus derived
            // codepointIndex for catalog) instead of cloning the whole core.
            const topKey = layoutTopLevelKey(documentId);
            if (!topKey) {
                const snapshot = this._readCoreCatchUpSnapshot();
                return snapshot ? { kind: 'core', snapshot } : null;
            }
            const keys =
                topKey === CORE_GLYPH_CATALOG_KEY
                    ? [CORE_GLYPH_CATALOG_KEY, CORE_CODEPOINT_INDEX_KEY]
                    : [topKey];
            const snapshot = this._readCoreKeysCatchUpSnapshot(keys);
            return snapshot ? { kind: 'layout', keys, snapshot } : null;
        }
        const glyphId = glyphIdFromDocumentId(documentId);
        if (!glyphId || !this.hasResidentGlyphDocument(documentId)) return null;
        const glyphName = this._glyphNameById.get(glyphId);
        let snapshot = glyphName
            ? this._readNormalizedGlyphSnapshotFromYDoc(glyphName, {
                  ignoreExisting: true
              })
            : null;
        if (!snapshot) {
            const doc = this._wakeGlyphDoc(glyphId);
            const glyphMap = doc?.getMap('glyph');
            const storedName =
                glyphMap instanceof Y.Map ? glyphMap.get('name') : undefined;
            if (
                glyphMap instanceof Y.Map &&
                glyphMap.size > 0 &&
                typeof storedName === 'string' &&
                storedName
            ) {
                snapshot = cloneHistoryValue(
                    this._normalizeGlyphSnapshot(
                        fromYType(glyphMap),
                        undefined,
                        {
                            strictDrawings: true,
                            ignoreExisting: true
                        }
                    )
                ) as Unsafe;
            }
        }
        return snapshot ? { kind: 'glyph', glyphId, snapshot } : null;
    }
    private _readCoreSnapshot(
        keys: string[] | null,
        clone: boolean
    ): Record<string, unknown> | null {
        const fontRecord = this._docView() as Record<string, unknown> | null;
        if (!fontRecord) return null;
        const snapshot: Record<string, unknown> = {};
        if (keys) {
            for (const key of keys) {
                if (key in fontRecord && fontRecord[key] !== undefined)
                    snapshot[key] = fontRecord[key];
            }
        } else {
            for (const [key, value] of Object.entries(fontRecord)) {
                if (key !== 'glyphs' && key !== GLYPH_REVISIONS_KEY)
                    snapshot[key] = value;
            }
        }
        if (!Object.keys(snapshot).length) return keys ? {} : null;
        return clone
            ? (cloneHistoryValue(snapshot) as Record<string, unknown>)
            : snapshot;
    }
    /** Specific core keys of the font JSON, for scoped layout-room catch-ups. */
    private _readCoreKeysCatchUpSnapshot(
        keys: string[],
        clone = true
    ): Record<string, unknown> | null {
        return this._readCoreSnapshot(keys, clone);
    }
    /** Core keys of the font JSON; glyphs live in their own shards. */
    private _readCoreCatchUpSnapshot(
        clone = true
    ): Record<string, unknown> | null {
        return this._readCoreSnapshot(null, clone);
    }
    /**
     * Diff a catch-up against its pre-apply snapshot to produce the synthetic
     * committed-change entries describing what changed in this window.
     */
    private _diffCatchUpCommittedEntries(
        documentId: string,
        before: CatchUpDescription
    ): ChangeLogEntry[] {
        let beforeRoot: Record<string, unknown>;
        let afterRoot: Record<string, unknown>;
        if (before.kind === 'glyph') {
            const glyphName = this._glyphNameById.get(before.glyphId);
            const after = glyphName
                ? this._readNormalizedGlyphSnapshotFromYDoc(glyphName, {
                      ignoreExisting: true
                  })
                : null;
            beforeRoot = { glyphs: [before.snapshot] };
            afterRoot = { glyphs: after ? [after] : [] };
        } else if (before.kind === 'layout') {
            beforeRoot = before.snapshot;
            afterRoot =
                this._readCoreKeysCatchUpSnapshot(before.keys, false) ?? {};
        } else {
            beforeRoot = before.snapshot;
            afterRoot = this._readCoreCatchUpSnapshot(false) ?? {};
        }
        const timestamp = Date.now();
        const historyItemId = `catch-up-${documentId}-${timestamp}`;
        return diffFontDataToPatchPairs(beforeRoot, afterRoot).flatMap(
            ({ forward, inverse }) => {
                const path = forward.path;
                if (
                    path[0] === GLYPH_REVISIONS_KEY ||
                    path[0] === FONT_DEPS_ENTRY_PATH ||
                    (before.kind === 'glyph' && path[0] === 'glyphOrder')
                )
                    return [];
                const glyphName =
                    path[0] === 'glyphs' && path.length >= 2
                        ? String(path[1])
                        : null;
                const drawingId =
                    glyphName && path[2] === 'layers' && path.length >= 4
                        ? String(path[3])
                        : null;
                return [
                    this._createSyntheticLogEntry({
                        timestamp,
                        windowId: 'remote',
                        transactionLabel: 'Collaborator edit',
                        historyItemId,
                        op: forward.op === 'replace' ? 'set' : forward.op,
                        undoScope: drawingId
                            ? 'layer'
                            : glyphName
                              ? 'glyph'
                              : 'font',
                        path: joinPathWithGlyphSeparator(path),
                        oldValue:
                            inverse.op === 'remove' ? undefined : inverse.value,
                        newValue:
                            forward.op === 'remove' ? undefined : forward.value,
                        compileChangeSource: CATCH_UP_COMPILE_SOURCE,
                        ...(glyphName && drawingId
                            ? {
                                  workerReplayTargets: [
                                      { glyphName, layerId: drawingId }
                                  ]
                              }
                            : {})
                    })
                ];
            }
        );
    }
    /** True when the catalog says the glyph was deleted. */
    isDeletedGlyphDocument(documentId: string): boolean {
        return this._isTombstonedGlyphDocument(documentId);
    }
    /** True when a resident glyph shard holds an empty glyph map (deleted). */
    isEmptyGlyphDocument(documentId: string): boolean {
        const glyphId = glyphIdFromDocumentId(documentId);
        if (!glyphId || !this._hasHeldGlyphDoc(glyphId)) return false;
        return this._readGlyphStoredName(glyphId) === null;
    }
    /** A glyph shard whose catalog entry is a tombstone (the glyph was deleted). */
    private _isTombstonedGlyphDocument(documentId: string): boolean {
        if (!documentId.startsWith('glyph:') || !this._docView()) return false;
        const glyphId = documentId.slice('glyph:'.length);
        const docView = this._docView() as Record<string, unknown>;
        const topCatalog = docView[CORE_GLYPH_CATALOG_KEY] as
            Record<string, { deleted?: unknown }> | undefined;
        if (topCatalog && typeof topCatalog === 'object')
            return topCatalog[glyphId]?.deleted === true;
        const formatSpecific = docView.format_specific as
            Record<string, unknown> | undefined;
        const nestedOwned = formatSpecific?.[CLOUD_PLUGIN_OWNED_KEY] as
            | { glyphCatalog?: Record<string, { deleted?: unknown }> }
            | undefined;
        return nestedOwned?.glyphCatalog?.[glyphId]?.deleted === true;
    }
    isTombstonedGlyphDocument(documentId: string): boolean {
        return this._isTombstonedGlyphDocument(documentId);
    }
    private _hasAppliedGlyphRevision(
        glyphId: string,
        revision: string
    ): boolean {
        if (this._appliedGlyphRevisions.get(glyphId)?.has(revision) === true)
            return true;
        return this._readGlyphSyncRevision(glyphId) === revision;
    }
    private _addAwaitingGlyphRevision(glyphId: string, revision: string): void {
        let awaiting = this._glyphRevisionsAwaitingFetch.get(glyphId);
        if (!awaiting) {
            awaiting = new Set<string>();
            this._glyphRevisionsAwaitingFetch.set(glyphId, awaiting);
        }
        awaiting.add(revision);
    }
    private _deleteAwaitingGlyphRevision(
        glyphId: string,
        revision?: string
    ): void {
        if (!revision) {
            this._glyphRevisionsAwaitingFetch.delete(glyphId);
            return;
        }
        const awaiting = this._glyphRevisionsAwaitingFetch.get(glyphId);
        if (!awaiting) return;
        awaiting.delete(revision);
        if (awaiting.size === 0)
            this._glyphRevisionsAwaitingFetch.delete(glyphId);
    }
    private _trackGlyphRevisionAwaitingFetch(
        glyphId: string,
        revision: string,
        skipDeletedFetch: boolean
    ): void {
        if (
            skipDeletedFetch ||
            (this._hasHeldGlyphDoc(glyphId) &&
                this._hasAppliedGlyphRevision(glyphId, revision))
        )
            this._deleteAwaitingGlyphRevision(glyphId, revision);
        else this._addAwaitingGlyphRevision(glyphId, revision);
    }
    glyphHasCatchUpRevision(documentId: string, revision: string): boolean {
        const glyphId = glyphIdFromDocumentId(documentId);
        if (!glyphId) return false;
        // Any collaborator revision still awaiting fetch (including a late
        // write released after a newer one or an in-flight multi-part HTTP
        // publish) is not here until catch-up or live socket delivers it.
        if (this._glyphRevisionsAwaitingFetch.has(glyphId)) return false;
        return this._hasAppliedGlyphRevision(glyphId, revision);
    }
    /** True when this window already has the glyph shard, even if it is not on screen. */
    hasResidentGlyphDocument(documentId: string): boolean {
        const glyphId = glyphIdFromDocumentId(documentId);
        return !!glyphId && this._hasHeldGlyphDoc(glyphId);
    }
    /** True when the font model lists the catalog name for this shard. */
    catalogGlyphIsInModel(documentId: string): boolean {
        const glyphId = glyphIdFromDocumentId(documentId);
        if (!glyphId || !this._docView()) return false;
        const owned = catalogFromCoreJson(
            this._docView() as Record<string, unknown>
        );
        const name =
            owned?.glyphCatalog[glyphId]?.name ||
            this._glyphNameById.get(glyphId);
        if (!name || name === glyphId) return false;
        const glyphs = (this._docView() as Record<string, unknown>).glyphs;
        return (
            Array.isArray(glyphs) &&
            glyphs.some(
                (glyph) =>
                    !!glyph &&
                    typeof glyph === 'object' &&
                    ((glyph as { name?: string }).name === name ||
                        (glyph as { id?: string }).id === glyphId)
            )
        );
    }
    /** Copy a resident shard into the font model under its catalog name. */
    materializeResidentCatalogGlyph(documentId: string): void {
        this._withGlyphModelRebuild(
            'hydrate',
            this._glyphNamesForRebuildHint(documentId, undefined),
            () => this._materializeResidentCatalogGlyph(documentId)
        );
    }
    private _materializeResidentCatalogGlyph(documentId: string): void {
        // A catch-up can finish after the glyph's deletion arrived; the
        // glyph room and font-core are not ordered with each other.
        if (
            !documentId.startsWith('glyph:') ||
            this._isTombstonedGlyphDocument(documentId)
        )
            return;
        const glyphId = documentId.slice('glyph:'.length);
        // A delete empties the glyph's map. Its catalog tombstone can still
        // be on its way, and the name its index entry keeps may already
        // belong to a glyph added again under it.
        const storedName = this._readGlyphStoredName(glyphId);
        if (!storedName) return;
        this._aliasSingleResidentGlyphNameFromCatalog(glyphId);
        const name = this._glyphNameById.get(glyphId);
        if (!name || name === glyphId) return;
        this._patchGlyphFromYDoc(name);
    }
    /** Glyph name from the core catalog, also for glyphs that are not resident. */
    private _catalogGlyphName(glyphId: string): string | null {
        const known = this._glyphNameById.get(glyphId);
        if (known) return known;
        const entry = this._catalogYEntry(glyphId) ?? null;
        const name =
            entry instanceof Y.Map
                ? entry.get('name')
                : (entry as { name?: unknown } | null)?.name;
        return typeof name === 'string' && name ? name : null;
    }
    /** Non-deleted catalog glyph ids, read from font-core without building font JSON. */
    listLiveCatalogGlyphIds(): string[] {
        const maps = this.roomLayout
            ? this._catalogBucketMaps()
            : [this.fontMap.get(CORE_GLYPH_CATALOG_KEY)].filter(
                  (map): map is Y.Map<unknown> => map instanceof Y.Map
              );
        const ids: string[] = [];
        for (const yCatalog of maps) {
            yCatalog.forEach((entry, glyphId) => {
                const deleted =
                    entry instanceof Y.Map
                        ? entry.get('deleted')
                        : (entry as { deleted?: unknown } | null)?.deleted;
                if (glyphId && deleted !== true) ids.push(glyphId);
            });
        }
        return ids;
    }
    /** Non-deleted catalog glyph names, read from font-core without building font JSON. */
    listLiveCatalogGlyphNames(): string[] {
        const maps = this.roomLayout
            ? this._catalogBucketMaps()
            : [this.fontMap.get(CORE_GLYPH_CATALOG_KEY)].filter(
                  (map): map is Y.Map<unknown> => map instanceof Y.Map
              );
        const yOrder = this.fontMap.get('glyphOrder');
        const glyphOrderSet =
            yOrder instanceof Y.Array && yOrder.length > 0
                ? new Set<string>(
                      yOrder
                          .toArray()
                          .filter(
                              (entry): entry is string =>
                                  typeof entry === 'string' && entry.length > 0
                          )
                  )
                : null;
        const names: string[] = [];
        const seen = new Set<string>();
        for (const yCatalog of maps) {
            yCatalog.forEach((entry, glyphId) => {
                if (!glyphId) return;
                const deleted =
                    entry instanceof Y.Map
                        ? entry.get('deleted')
                        : (entry as { deleted?: unknown } | null)?.deleted;
                if (deleted === true) return;
                // A resident shard whose `glyph` map is already cleared has
                // been deleted even if its separate `catalog:*` tombstone
                // packet is still in flight.
                const residentShard = this._glyphShards.get(glyphId);
                if (
                    residentShard?.kind === 'live' &&
                    residentShard.doc.getMap('glyph').size === 0
                )
                    return;
                const rawName =
                    entry instanceof Y.Map
                        ? entry.get('name')
                        : (entry as { name?: unknown } | null)?.name;
                const name =
                    typeof rawName === 'string' && rawName.length > 0
                        ? rawName
                        : this._glyphNameById.get(glyphId) || '';
                // When `font-core` holds a non-empty `glyphOrder` (which keeps
                // both resident and evicted live glyphs), a catalog name absent
                // from `glyphOrder` is a stale pre-projection entry for a glyph
                // already deleted or renamed away (even if `_glyphIdByName` has
                // not yet been pruned by the async catalog projection).
                if (glyphOrderSet && name && !glyphOrderSet.has(name)) return;
                if (name && !seen.has(name)) {
                    seen.add(name);
                    names.push(name);
                }
            });
        }
        if (names.length === 0) {
            for (const [name, glyphId] of this._glyphIdByName) {
                const residentShard = this._glyphShards.get(glyphId);
                if (
                    residentShard?.kind === 'live' &&
                    residentShard.doc.getMap('glyph').size === 0
                )
                    continue;
                if (name && !seen.has(name)) {
                    seen.add(name);
                    names.push(name);
                }
            }
        }
        return names;
    }
    /** True when any non-deleted catalog glyph currently holds `name`. */
    hasLiveCatalogGlyphName(name: string): boolean {
        if (!name) return false;
        return this.listLiveCatalogGlyphNames().includes(name);
    }
    listGlyphRevisionTokens(): Array<{ glyphId: string; revision: string }> {
        return [...this._glyphRevisionFeed].map(([glyphId, revision]) => ({
            glyphId,
            revision
        }));
    }
    getGlyphRevisionToken(glyphId: string): string | undefined {
        return this._glyphRevisionFeed.get(glyphId);
    }
    /**
     * Apply revision tokens from the room's feed (main window) or from the
     * main window's relay (linked windows). Returns the glyphs whose token
     * changed. A revision from a commit that wrote several glyphs waits until
     * the feed has named all of them (see `GLYPH_REVISION_COMMIT_HOLD_MS`),
     * unless `hold` is false: the initial snapshot, this window's own
     * revisions, and what the main window relays, which it held already.
     */
    applyGlyphRevisionFeed(
        revisions: Array<{ glyphId: string; revision: string }>,
        options: {
            initial?: boolean;
            hold?: boolean;
            own?: boolean;
            trackAwaitingFetch?: boolean;
        } = {}
    ): string[] {
        const hold = options.hold !== false && options.initial !== true;
        const ready: HeldGlyphRevision[] = [];
        const traced: string[] = [];
        for (const entry of revisions) {
            if (
                !entry ||
                typeof entry.glyphId !== 'string' ||
                typeof entry.revision !== 'string' ||
                !entry.glyphId ||
                !entry.revision
            )
                continue;
            if (this._ownGlyphRevisions.has(entry.revision)) {
                traced.push(`${entry.glyphId} ${entry.revision} own`);
                continue;
            }
            const arrived = {
                glyphId: entry.glyphId,
                revision: entry.revision,
                arrival: ++this._glyphRevisionArrivals
            };
            const released = hold
                ? this._takeGlyphRevisionCommit(arrived)
                : [arrived];
            traced.push(
                `${entry.glyphId} ${entry.revision}${released.length ? '' : ' held'}`
            );
            ready.push(...released);
        }
        if (traced.length && !options.initial) {
            recordCollabTrace(
                'revision-feed',
                revisions
                    .map((entry) => this._glyphNameById.get(entry?.glyphId))
                    .filter((name): name is string => !!name),
                { revisions: traced }
            );
        }
        return this._applyReadyGlyphRevisions(
            ready,
            options.initial === true,
            options.own === true,
            options.trackAwaitingFetch !== false
        );
    }
    /**
     * Snapshot the collaborator revisions currently awaiting fetch or held
     * for `glyphId` before a live glyph socket sends `sync-request`, so
     * initial sync completion only settles revisions known pre-sync (CT-141).
     */
    captureGlyphRevisionSyncWatermark(
        glyphId: string
    ): GlyphRevisionSyncWatermark {
        const awaitingSet = this._glyphRevisionsAwaitingFetch.get(glyphId);
        const awaiting = awaitingSet ? [...awaitingSet] : [];
        const held: string[] = [];
        for (const group of this._heldGlyphRevisions.values()) {
            const entry = group.entries.get(glyphId);
            if (entry?.revision) held.push(entry.revision);
        }
        return { awaiting, held };
    }
    /**
     * A catch-up brought this collaborator revision, or the glyph's live
     * socket delivers it: this window's own writes may name the glyph's
     * revision again.
     */
    noteGlyphRevisionFetched(
        glyphId: string,
        revision?: string,
        options?: {
            applied?: boolean;
            watermark?: GlyphRevisionSyncWatermark | null;
        }
    ): void {
        if (revision && options?.applied !== false)
            this._recordAppliedGlyphRevision(glyphId, revision);
        // CT-141: When a live glyph socket finishes initial sync with a
        // pre-sync watermark, only settle revisions already known before
        // `sync-request` was sent so concurrently arrived collaborator
        // revisions are never wiped or falsely marked applied.
        if (!revision && options?.watermark) {
            for (const rev of options.watermark.awaiting) {
                if (options.applied !== false)
                    this._recordAppliedGlyphRevision(glyphId, rev);
                this._deleteAwaitingGlyphRevision(glyphId, rev);
            }
            if (options.applied !== false) {
                for (const rev of options.watermark.held) {
                    this._recordAppliedGlyphRevision(glyphId, rev);
                }
            }
            return;
        }
        // A catch-up to the room's tail (current feed head or full socket
        // sync) brings every row after the cursor, late older writes included.
        if (!revision || this._glyphRevisionFeed.get(glyphId) === revision) {
            this._glyphRevisionsAwaitingFetch.delete(glyphId);
            // CT-127: When a live glyph socket finishes initial sync to the
            // room tail (`!revision`), any revision for `glyphId` already held
            // in `_heldGlyphRevisions` waiting on a superseded sibling was
            // stamped in `font-core` before the socket synced. Record it as
            // applied so its eventual hold-timeout release does not re-add it
            // to `_glyphRevisionsAwaitingFetch` while catch-up skips the live
            // socket.
            if (!revision && options?.applied !== false) {
                for (const held of this._heldGlyphRevisions.values()) {
                    const entry = held.entries.get(glyphId);
                    if (entry?.revision) {
                        this._recordAppliedGlyphRevision(
                            glyphId,
                            entry.revision
                        );
                    }
                }
            }
        } else {
            this._deleteAwaitingGlyphRevision(glyphId, revision);
        }
    }
    private _applyReadyGlyphRevisions(
        ready: HeldGlyphRevision[],
        initial: boolean,
        own = false,
        trackAwaitingFetch = true
    ): string[] {
        const changed: string[] = [];
        for (const item of ready) {
            // A collaborator's revision this window has not fetched stays the
            // one to catch up to. This window's own write to the glyph would
            // otherwise replace it, and the catch-up, finding its own stamp,
            // would never fetch the collaborator's write.
            if (own && this._glyphRevisionsAwaitingFetch.has(item.glyphId))
                continue;
            const documentId = glyphDocumentId(item.glyphId);
            const skipDeletedFetch =
                this._isTombstonedGlyphDocument(documentId) &&
                (!this._hasHeldGlyphDoc(item.glyphId) ||
                    this.isEmptyGlyphDocument(documentId));
            // The feed names a glyph's revisions oldest first. One released
            // late must not replace a revision that arrived after it. This
            // window's own revisions are not feed arrivals: a collaborator
            // revision held for its commit's siblings still applies after
            // this window wrote the glyph.
            if (!own) {
                if (
                    (this._glyphRevisionFeedArrival.get(item.glyphId) ?? 0) >
                    item.arrival
                ) {
                    // The feed keeps its newest revision, but the late write
                    // is still one this window has to fetch: the glyph waits
                    // for a catch-up of the log rows after its cursor.
                    if (
                        !initial &&
                        this._glyphRevisionFeed.get(item.glyphId) !==
                            item.revision
                    ) {
                        if (trackAwaitingFetch) {
                            this._trackGlyphRevisionAwaitingFetch(
                                item.glyphId,
                                item.revision,
                                skipDeletedFetch
                            );
                        }
                        if (!changed.includes(item.glyphId))
                            changed.push(item.glyphId);
                    }
                    continue;
                }
                this._glyphRevisionFeedArrival.set(item.glyphId, item.arrival);
            }
            const previousFeedRevision = this._glyphRevisionFeed.get(
                item.glyphId
            );
            if (previousFeedRevision !== item.revision) {
                this._glyphRevisionFeed.set(item.glyphId, item.revision);
                if (!changed.includes(item.glyphId)) changed.push(item.glyphId);
                if (
                    !own &&
                    (!initial || this._hasHeldGlyphDoc(item.glyphId)) &&
                    trackAwaitingFetch
                ) {
                    if (
                        skipDeletedFetch ||
                        (this._hasHeldGlyphDoc(item.glyphId) &&
                            this._hasAppliedGlyphRevision(
                                item.glyphId,
                                item.revision
                            ))
                    ) {
                        if (previousFeedRevision) {
                            this._deleteAwaitingGlyphRevision(
                                item.glyphId,
                                previousFeedRevision
                            );
                        }
                        this._deleteAwaitingGlyphRevision(
                            item.glyphId,
                            item.revision
                        );
                    } else {
                        this._addAwaitingGlyphRevision(
                            item.glyphId,
                            item.revision
                        );
                    }
                }
            } else if (
                !own &&
                (!initial || this._hasHeldGlyphDoc(item.glyphId)) &&
                trackAwaitingFetch &&
                !skipDeletedFetch &&
                this._hasHeldGlyphDoc(item.glyphId) &&
                !this._hasAppliedGlyphRevision(item.glyphId, item.revision)
            ) {
                // Multi-part HTTP publishes emit the same revision per part;
                // if an earlier catch-up only saw leading parts before the
                // final part stamped the revision in the glyph Y.Doc, keep
                // re-triggering catch-up so trailing parts are fetched.
                if (!changed.includes(item.glyphId)) changed.push(item.glyphId);
                this._addAwaitingGlyphRevision(item.glyphId, item.revision);
            }
        }
        if (changed.length || initial) {
            for (const cb of [...this._glyphRevisionFeedListeners])
                cb(changed, { initial });
        }
        return changed;
    }
    /**
     * The revisions to apply now for this one: none while its commit is
     * incomplete, all of the commit's once the last arrives.
     */
    private _flushOlderHeldGlyphRevisions(
        author: string,
        beforeClock: number
    ): HeldGlyphRevision[] {
        // CT-7 / CT-10: When a newer commit (multi-glyph or single-glyph) from
        // the same author arrives/completes, any earlier held commit from that
        // author whose missing sibling was overwritten by a newer write can
        // never complete on its own. Release those earlier held entries
        // immediately in causal order so renames/cascades don’t sit torn for
        // GLYPH_REVISION_COMMIT_HOLD_MS.
        const olderKeys: Array<{ key: string; first: number }> = [];
        for (const [olderKey, olderHeld] of this._heldGlyphRevisions) {
            if (olderHeld.author === author && olderHeld.last < beforeClock) {
                olderKeys.push({ key: olderKey, first: olderHeld.first });
            }
        }
        if (olderKeys.length === 0) return [];
        olderKeys.sort((a, b) => a.first - b.first);
        const flushed: HeldGlyphRevision[] = [];
        for (const { key } of olderKeys) {
            flushed.push(...this._takeHeldGlyphRevisions(key));
        }
        return flushed;
    }
    private _takeGlyphRevisionCommit(
        entry: HeldGlyphRevision
    ): HeldGlyphRevision[] {
        const commit = glyphRevisionCommit(entry.revision);
        if (!commit) {
            const single = glyphRevisionSingleClock(entry.revision);
            if (!single) return [entry];
            const older = this._flushOlderHeldGlyphRevisions(
                single.author,
                single.clock
            );
            return older.length > 0 ? [...older, entry] : [entry];
        }
        let held = this._heldGlyphRevisions.get(commit.key);
        if (!held) {
            const key = commit.key;
            held = {
                author: commit.author,
                first: commit.first,
                last: commit.last,
                size: commit.size,
                arrived: new Set(),
                entries: new Map(),
                // A sibling may never come: a newer write replaced it first.
                timer: setTimeout(() => {
                    this._applyReadyGlyphRevisions(
                        this._takeHeldGlyphRevisions(key),
                        false
                    );
                }, GLYPH_REVISION_COMMIT_HOLD_MS)
            };
            this._heldGlyphRevisions.set(commit.key, held);
        }
        held.arrived.add(entry.revision);
        held.entries.set(entry.glyphId, entry);
        if (held.arrived.size < held.size) return [];
        const released = this._takeHeldGlyphRevisions(commit.key);
        const older = this._flushOlderHeldGlyphRevisions(
            commit.author,
            commit.first
        );
        return older.length > 0 ? [...older, ...released] : released;
    }
    private _takeHeldGlyphRevisions(key: string): HeldGlyphRevision[] {
        const held = this._heldGlyphRevisions.get(key);
        if (!held) return [];
        clearTimeout(held.timer);
        this._heldGlyphRevisions.delete(key);
        return [...held.entries.values()];
    }
    private _clearHeldGlyphRevisions(): void {
        for (const held of this._heldGlyphRevisions.values())
            clearTimeout(held.timer);
        this._heldGlyphRevisions.clear();
    }
    /** Clear all per-glyph revision feed, awaiting-fetch, and commit-hold state. */
    private _resetGlyphRevisionTracking(): void {
        this._glyphRevisionFeed.clear();
        this._glyphRevisionFeedArrival.clear();
        this._glyphRevisionsAwaitingFetch.clear();
        this._appliedGlyphRevisions.clear();
        this._ownGlyphRevisions.clear();
        this._clearHeldGlyphRevisions();
    }
    private _noteOwnGlyphRevision(revision: unknown): void {
        if (typeof revision !== 'string' || !revision) return;
        this._ownGlyphRevisions.add(revision);
        if (this._ownGlyphRevisions.size > MAX_OWN_GLYPH_REVISIONS) {
            const oldest = this._ownGlyphRevisions.values().next().value;
            if (oldest !== undefined) this._ownGlyphRevisions.delete(oldest);
        }
    }
    onGlyphRevisionFeed(cb: GlyphRevisionFeedListener): () => void {
        this._glyphRevisionFeedListeners.add(cb);
        return () => this._glyphRevisionFeedListeners.delete(cb);
    }
    onCoreHydrated(cb: () => void): void {
        this._coreHydratedListeners.add(cb);
    }
    offCoreHydrated(cb: () => void): void {
        this._coreHydratedListeners.delete(cb);
    }
    /**
     * Copy the Y.Doc catalog onto the live font JSON before a sparse fetch.
     * A font-core update can be encoded and relayed before the model key is
     * refreshed, so seed lookup would miss a glyph the catalog already names.
     */
    refreshOwnedCatalogFromYDoc(): void {
        const projected = this._projectLogicalTopLevelFromYDoc({
            keys: this.roomLayout
                ? [CORE_GLYPH_CATALOG_KEY]
                : [CORE_GLYPH_CATALOG_KEY, CORE_CODEPOINT_INDEX_KEY],
            includeGlyphOrder: false
        });
        if (!projected.presentKeys.has(CORE_GLYPH_CATALOG_KEY)) return;
        this._syncTopLevelFontKeyFromYDoc(CORE_GLYPH_CATALOG_KEY);
        if (
            !this.roomLayout &&
            projected.presentKeys.has(CORE_CODEPOINT_INDEX_KEY)
        ) {
            this._syncTopLevelFontKeyFromYDoc(CORE_CODEPOINT_INDEX_KEY);
        }
    }
    syncCloudOwnedProjection(
        owned: CloudOwnedFontData,
        options?: { touchedGlyphIds?: Iterable<string> }
    ): void {
        if (!this._docView()) this._ensureDoc();
        const fontRecord = this._docView() as Record<string, unknown>;
        const existingFormat =
            fontRecord.format_specific &&
            typeof fontRecord.format_specific === 'object' &&
            !Array.isArray(fontRecord.format_specific)
                ? (fontRecord.format_specific as Record<string, unknown>)
                : {};
        const catalogOp = {
            compileChangeSource: 'cloud-catalog',
            compileEditType: null
        } as const;
        const layoutActive = !!this.roomLayout;
        const catalogChanged = (previous: unknown, next: unknown): boolean =>
            !areCloudOwnedValuesEqual(previous, next);
        const operations: TransactionBufferedOperation[] = [];
        const touchedIds =
            layoutActive && options?.touchedGlyphIds
                ? [...new Set(options.touchedGlyphIds)].filter(Boolean)
                : null;
        if (touchedIds && touchedIds.length > 0) {
            // PM-284: Incremental Layout 2 catalog sync — read and diff only
            // the touched glyphIds in their target `catalog:<bucket>` Y.Map
            // instead of deserializing every catalog bucket via `_readCatalogJson()`.
            for (const glyphId of touchedIds) {
                const rawPrev = this._catalogYEntry(glyphId);
                const prev =
                    rawPrev instanceof Y.Map ? fromYType(rawPrev) : rawPrev;
                const next = owned.glyphCatalog[glyphId];
                if (next) {
                    if (!catalogChanged(prev, next)) continue;
                    operations.push({
                        op: 'set',
                        path: [CORE_GLYPH_CATALOG_KEY, glyphId],
                        oldValue: prev,
                        newValue: next,
                        ...catalogOp
                    });
                } else if (prev !== undefined) {
                    operations.push({
                        op: 'remove',
                        path: [CORE_GLYPH_CATALOG_KEY, glyphId],
                        oldValue: prev,
                        newValue: undefined,
                        ...catalogOp
                    });
                }
            }
        } else {
            const yIndex = layoutActive
                ? undefined
                : this.fontMap.get(CORE_CODEPOINT_INDEX_KEY);
            if (this._isCatalogEmpty()) {
                // Fast path when seeding a fresh empty catalog (e.g. initial
                // Layout 2 Save As): skip `_readCatalogJson()` and per-entry
                // deep equality checks. In Layout 2 outside an open
                // transaction, bulk-populate each `catalog:<bucket>` Y.Doc
                // directly in a single Y.Doc transaction instead of building
                // N individual `TransactionBufferedOperation` diff objects.
                if (layoutActive && this._tx.kind !== 'open') {
                    const layout = this.roomLayout!;
                    const byCatalogBucket = new Map<
                        string,
                        Array<[string, unknown]>
                    >();
                    for (const [glyphId, entry] of Object.entries(
                        owned.glyphCatalog
                    )) {
                        const documentId = catalogRoomFor(layout, glyphId);
                        let bucket = byCatalogBucket.get(documentId);
                        if (!bucket) {
                            bucket = [];
                            byCatalogBucket.set(documentId, bucket);
                        }
                        bucket.push([glyphId, entry]);
                    }
                    for (const [documentId, entries] of byCatalogBucket) {
                        const doc = this._ensureLayoutDoc(documentId);
                        const bucketObj: Record<string, unknown> = {};
                        for (const [glyphId, entry] of entries) {
                            bucketObj[glyphId] = entry;
                        }
                        const rustUpdate = encodeJsonMapUpdateV1InRust(
                            CATALOG_ROOT_KEY,
                            bucketObj
                        );
                        if (rustUpdate) {
                            Y.applyUpdate(doc, rustUpdate, FONT_EDIT_ORIGIN);
                        } else {
                            doc.transact(() => {
                                const map = doc.getMap(CATALOG_ROOT_KEY);
                                for (const [glyphId, entry] of entries) {
                                    map.set(glyphId, toYType(entry));
                                }
                            }, FONT_EDIT_ORIGIN);
                        }
                    }
                } else {
                    for (const [glyphId, entry] of Object.entries(
                        owned.glyphCatalog
                    )) {
                        operations.push({
                            op: 'set',
                            path: [CORE_GLYPH_CATALOG_KEY, glyphId],
                            oldValue: undefined,
                            newValue: entry,
                            ...catalogOp
                        });
                    }
                }
            } else {
                const previousCatalog = (this._readCatalogJson() ??
                    {}) as CloudOwnedFontData['glyphCatalog'];
                for (const [glyphId, entry] of Object.entries(
                    owned.glyphCatalog
                )) {
                    if (!catalogChanged(previousCatalog[glyphId], entry))
                        continue;
                    operations.push({
                        op: 'set',
                        path: [CORE_GLYPH_CATALOG_KEY, glyphId],
                        oldValue: previousCatalog[glyphId],
                        newValue: entry,
                        ...catalogOp
                    });
                }
                for (const glyphId of Object.keys(previousCatalog)) {
                    if (owned.glyphCatalog[glyphId]) continue;
                    operations.push({
                        op: 'remove',
                        path: [CORE_GLYPH_CATALOG_KEY, glyphId],
                        oldValue: previousCatalog[glyphId],
                        newValue: undefined,
                        ...catalogOp
                    });
                }
            }
            const previousIndex =
                yIndex instanceof Y.Map
                    ? (fromYType(
                          yIndex
                      ) as CloudOwnedFontData['codepointIndex'])
                    : {};
            for (const [codepoint, glyphIds] of Object.entries(
                layoutActive ? {} : owned.codepointIndex
            )) {
                if (!catalogChanged(previousIndex[codepoint], glyphIds))
                    continue;
                operations.push({
                    op: 'set',
                    path: [CORE_CODEPOINT_INDEX_KEY, codepoint],
                    oldValue: previousIndex[codepoint],
                    newValue: glyphIds,
                    ...catalogOp
                });
            }
            for (const codepoint of Object.keys(previousIndex)) {
                if (owned.codepointIndex[codepoint] && !layoutActive) continue;
                operations.push({
                    op: 'remove',
                    path: [CORE_CODEPOINT_INDEX_KEY, codepoint],
                    oldValue: previousIndex[codepoint],
                    newValue: undefined,
                    ...catalogOp
                });
            }
        }
        if (CLOUD_PLUGIN_OWNED_KEY in existingFormat) {
            operations.push({
                op: 'remove',
                path: ['format_specific', CLOUD_PLUGIN_OWNED_KEY],
                oldValue: existingFormat[CLOUD_PLUGIN_OWNED_KEY],
                newValue: undefined,
                compileChangeSource: 'cloud-catalog',
                compileEditType: null
            });
        }
        if (operations.length)
            this._queueOrCommitOperations(operations, 'Update cloud catalog');
        fontRecord[CORE_GLYPH_CATALOG_KEY] = owned.glyphCatalog;
        fontRecord[CORE_CODEPOINT_INDEX_KEY] = owned.codepointIndex;
        if (this._shouldMaterializeGlyphOrder(fontRecord)) {
            const orderedNames = this._orderedGlyphNamesFromYDoc(
                owned.glyphCatalog
            );
            if (!isDeepEqual(fontRecord.glyphOrder, orderedNames)) {
                fontRecord.glyphOrder = [...orderedNames];
            }
        }
        if (CLOUD_PLUGIN_OWNED_KEY in existingFormat) {
            const nextFormat = { ...existingFormat };
            delete nextFormat[CLOUD_PLUGIN_OWNED_KEY];
            if (Object.keys(nextFormat).length)
                fontRecord.format_specific = nextFormat;
            else delete fontRecord.format_specific;
        }
    }
    /**
     * Persist editor tabs (`com.counterpunch.tabs`) and lean Glyphs
     * `DisplayStrings` (`com.schriftgestalt.Glyphs.displayStrings`) into
     * `font-core` `format_specific` without polluting undo history or
     * invalidating compile caches.
     */
    syncEditorTabsFormatSpecific(
        tabsDoc: Record<string, unknown>,
        displayStrings: string[],
        options?: { markDirty?: boolean }
    ): boolean {
        if (
            this._tx.kind === 'open' ||
            this._suppressRecording ||
            this._isSyncing
        ) {
            return false;
        }
        if (!this._docView()) this._ensureDoc();
        const fontRecord = this._docView() as Record<string, unknown>;
        const existingFormat =
            fontRecord.format_specific &&
            typeof fontRecord.format_specific === 'object' &&
            !Array.isArray(fontRecord.format_specific)
                ? (fontRecord.format_specific as Record<string, unknown>)
                : {};
        const tabsKey = 'com.counterpunch.tabs';
        const displayStringsKey = 'com.schriftgestalt.Glyphs.displayStrings';
        const compileChangeSource =
            options?.markDirty === true ? 'editor-tabs' : 'editor-tabs-passive';
        const operations: TransactionBufferedOperation[] = [];
        if (!this._isDeepEqual(existingFormat[tabsKey], tabsDoc)) {
            operations.push({
                op: 'set',
                path: ['format_specific', tabsKey],
                oldValue: existingFormat[tabsKey],
                newValue: cloneHistoryValue(tabsDoc),
                compileChangeSource,
                compileEditType: null
            });
        }
        if (
            !this._isDeepEqual(
                existingFormat[displayStringsKey],
                displayStrings
            )
        ) {
            operations.push({
                op: 'set',
                path: ['format_specific', displayStringsKey],
                oldValue: existingFormat[displayStringsKey],
                newValue: cloneHistoryValue(displayStrings),
                compileChangeSource,
                compileEditType: null
            });
        }
        if (!operations.length) return true;
        this._queueOrCommitOperations(operations, 'Update editor tabs');
        return true;
    }
    /**
     * Write font-deps and send the delta with collaboration metadata. Peers
     * refuse an undescribed packet, and a plain local-edit transaction here
     * went out undescribed: it runs after the commit that caused it, so it
     * had no change-log entries of its own.
     */
    private _writeFontDeps(sourceIds: string[], write: () => void): void {
        assertDocumentWritable(
            this.depsDoc,
            FONT_DEPS_DOCUMENT_ID,
            this._brokenScope
        );
        this._pushApplyKind(ApplyKind.ManualEmit);
        try {
            this.depsDoc.transact(write, FONT_EDIT_ORIGIN);
        } finally {
            this._popApplyKind();
        }
        const update = this._takeOutbox(FONT_DEPS_DOCUMENT_ID);
        if (isEmptyYjsUpdate(update)) return;
        const entry = this._createSyntheticLogEntry({
            transactionLabel: 'Font dependencies',
            path: FONT_DEPS_ENTRY_PATH,
            newValue: sourceIds,
            compileChangeSource: 'cloud-font-deps'
        });
        this._emitLocalUpdate(update, [], FONT_DEPS_DOCUMENT_ID, {
            skipCollaborationLog: true,
            envelopeEntries: [entry]
        });
    }
    syncFontDepsFromFontJson(
        fontJson: Record<string, unknown>,
        glyphNames?: string[],
        deletedGlyphIds?: Iterable<string>
    ): void {
        const depsMap = this.depsDoc.getMap('deps');
        const deletedIds = deletedGlyphIds
            ? [...new Set(deletedGlyphIds)].filter(Boolean)
            : [];
        const isFullEmptyDepsSeed =
            depsMap.size === 0 &&
            deletedIds.length === 0 &&
            (glyphNames === undefined || glyphNames.length === 0);
        if (isFullEmptyDepsSeed) {
            const owned = catalogFromCoreJson(fontJson);
            if (owned) {
                const liveIds = Object.entries(owned.glyphCatalog)
                    .filter(([, entry]) => !entry.deleted)
                    .map(([glyphId]) => glyphId);
                const glyphs = listGlyphRecords(fontJson);
                const loadedIds = new Set(
                    glyphs
                        .map((glyph) => ensureImmutableGlyphId(glyph))
                        .filter(Boolean)
                );
                if (!liveIds.some((glyphId) => !loadedIds.has(glyphId))) {
                    const depsIndex = buildFontDepsIndex(fontJson);
                    const rustUpdate = encodeJsonMapUpdateV1InRust('deps', {
                        edges: depsIndex.edges,
                        sourceRevision: depsIndex.sourceRevision
                    });
                    if (rustUpdate) {
                        assertDocumentWritable(
                            this.depsDoc,
                            FONT_DEPS_DOCUMENT_ID,
                            this._brokenScope
                        );
                        this._pushApplyKind(ApplyKind.ManualEmit);
                        try {
                            Y.applyUpdate(
                                this.depsDoc,
                                rustUpdate,
                                FONT_EDIT_ORIGIN
                            );
                        } finally {
                            this._popApplyKind();
                        }
                        const update = this._takeOutbox(FONT_DEPS_DOCUMENT_ID);
                        if (!isEmptyYjsUpdate(update)) {
                            const entry = this._createSyntheticLogEntry({
                                transactionLabel: 'Font dependencies',
                                path: FONT_DEPS_ENTRY_PATH,
                                newValue: glyphNames ?? [],
                                compileChangeSource: 'cloud-font-deps'
                            });
                            this._emitLocalUpdate(
                                update,
                                [],
                                FONT_DEPS_DOCUMENT_ID,
                                {
                                    skipCollaborationLog: true,
                                    envelopeEntries: [entry]
                                }
                            );
                        }
                        return;
                    }
                }
            }
        }
        this._writeFontDeps(
            deletedIds.length > 0
                ? [...(glyphNames ?? []), ...deletedIds]
                : (glyphNames ?? []),
            () => {
                if (deletedIds.length > 0) {
                    const edges = depsMap.get('edges');
                    const sourceRevision = depsMap.get('sourceRevision');
                    for (const glyphId of deletedIds) {
                        if (edges instanceof Y.Map && edges.has(glyphId))
                            edges.delete(glyphId);
                        if (
                            sourceRevision instanceof Y.Map &&
                            sourceRevision.has(glyphId)
                        )
                            sourceRevision.delete(glyphId);
                    }
                }
                if (glyphNames === undefined) {
                    writeCompleteFontDepsIfLoaded(depsMap, fontJson);
                    return;
                }
                if (glyphNames.length === 0) {
                    if (deletedIds.length === 0)
                        writeCompleteFontDepsIfLoaded(depsMap, fontJson);
                    return;
                }
                const glyphs = listGlyphRecords(fontJson);
                const catalog = catalogEntriesForDepsParse(fontJson);
                let nameIndex: ReturnType<typeof catalogNameIndexFromEntries>;
                const resolveGlyphAndId = (
                    name: string
                ): {
                    sourceId: string;
                    glyph: Record<string, unknown>;
                } | null => {
                    if (fontJson === this._docView()) {
                        const idx = this._findFontJsonGlyphIndexByName(
                            glyphs,
                            name
                        );
                        if (idx < 0) return null;
                        const glyph = glyphs[idx];
                        const sourceId =
                            this._glyphIdByName.get(name) ||
                            ensureImmutableGlyphId(glyph);
                        return { sourceId, glyph };
                    }
                    const glyph = glyphs.find(
                        (g) => String(g.name || '') === name
                    );
                    if (!glyph) return null;
                    return { sourceId: ensureImmutableGlyphId(glyph), glyph };
                };
                if (catalog.length > 0 && fontJson === this._docView()) {
                    const cachedIndex = catalogNameIndexFromEntries(catalog);
                    let needsLiveOverlay = false;
                    // Overlay live resident glyphs whenever any glyph is missing
                    // from `glyphCatalog` or its name->id mapping has drifted
                    // (e.g. a newly added glyph or a cyclic rename caught up
                    // before its deferred `catalog:*` write).
                    for (const [name, glyphId] of this._glyphIdByName) {
                        if (
                            name &&
                            glyphId &&
                            cachedIndex.idByName.get(name) !== glyphId &&
                            !this.isDeletedGlyphDocument(
                                glyphDocumentId(glyphId)
                            )
                        ) {
                            needsLiveOverlay = true;
                            break;
                        }
                    }
                    if (!needsLiveOverlay) {
                        for (const name of glyphNames) {
                            const resolved = resolveGlyphAndId(name);
                            if (
                                resolved &&
                                cachedIndex.idByName.get(name) !==
                                    resolved.sourceId
                            ) {
                                needsLiveOverlay = true;
                                break;
                            }
                        }
                    }
                    if (needsLiveOverlay) {
                        const overlaid: Array<{
                            glyphId: string;
                            name: string;
                        }> = [];
                        const seenIds = new Set<string>();
                        const seenNames = new Set<string>();
                        for (const [name, glyphId] of this._glyphIdByName) {
                            if (
                                name &&
                                glyphId &&
                                !this.isDeletedGlyphDocument(
                                    glyphDocumentId(glyphId)
                                ) &&
                                !seenIds.has(glyphId) &&
                                !seenNames.has(name)
                            ) {
                                overlaid.push({ glyphId, name });
                                seenIds.add(glyphId);
                                seenNames.add(name);
                            }
                        }
                        for (const name of glyphNames) {
                            if (seenNames.has(name)) continue;
                            const resolved = resolveGlyphAndId(name);
                            if (resolved && !seenIds.has(resolved.sourceId)) {
                                overlaid.push({
                                    glyphId: resolved.sourceId,
                                    name
                                });
                                seenIds.add(resolved.sourceId);
                                seenNames.add(name);
                            }
                        }
                        for (const entry of catalog) {
                            if (
                                !seenIds.has(entry.glyphId) &&
                                !seenNames.has(entry.name) &&
                                !this.isDeletedGlyphDocument(
                                    glyphDocumentId(entry.glyphId)
                                )
                            ) {
                                overlaid.push(entry);
                                seenIds.add(entry.glyphId);
                                seenNames.add(entry.name);
                            }
                        }
                        nameIndex = catalogNameIndexFromEntries(overlaid);
                    } else nameIndex = cachedIndex;
                } else {
                    const catalogIds = new Set<string>();
                    const catalogNames = new Set<string>();
                    for (const entry of catalog) {
                        catalogIds.add(entry.glyphId);
                        catalogNames.add(entry.name);
                    }
                    for (const glyph of glyphs) {
                        const name = String(glyph.name || '');
                        if (name) {
                            const glyphId = ensureImmutableGlyphId(glyph);
                            if (
                                !catalogIds.has(glyphId) &&
                                !catalogNames.has(name)
                            ) {
                                catalog.push({ glyphId, name });
                                catalogIds.add(glyphId);
                                catalogNames.add(name);
                            }
                        }
                    }
                    nameIndex = catalogNameIndexFromEntries(catalog);
                }
                for (const name of glyphNames) {
                    const resolved = resolveGlyphAndId(name);
                    if (!resolved) continue;
                    const { sourceId, glyph } = resolved;
                    const sourceRevision =
                        this._readGlyphSyncRevision(sourceId);
                    patchSourceEdges(
                        depsMap,
                        sourceId,
                        buildFontDepsForGlyphWithIndex(glyph, nameIndex),
                        sourceRevision ?? '0'
                    );
                }
            }
        );
    }
    syncCompleteFontDepsFromLoadedGlyphs(
        fontJson: Record<string, unknown>,
        prebuiltDeps?: FontDepsIndex | null
    ): boolean {
        let wrote = false;
        this._writeFontDeps([], () => {
            if (prebuiltDeps) {
                writeFontDepsYMap(this.depsDoc.getMap('deps'), prebuiltDeps);
                wrote = true;
            } else {
                wrote = writeCompleteFontDepsIfLoaded(
                    this.depsDoc.getMap('deps'),
                    fontJson
                );
            }
        });
        return wrote;
    }
    encodeDocumentSet(options?: {
        excludeGlyphIds?: ReadonlySet<string>;
        copyBytes?: boolean;
    }): EncodedShard[] {
        const excludeGlyphIds = options?.excludeGlyphIds;
        const copyBytes = options?.copyBytes !== false;
        const maybeCopy = (bytes: Uint8Array): Uint8Array =>
            copyBytes ? bytes.slice() : bytes;
        const shards: EncodedShard[] = [
            {
                documentId: FONT_CORE_DOCUMENT_ID,
                bytes: maybeCopy(this._encodeDocCached(this.yDoc))
            },
            {
                documentId: FONT_DEPS_DOCUMENT_ID,
                bytes: maybeCopy(this._encodeDocCached(this.depsDoc))
            }
        ];
        for (const documentId of this.layoutDocumentIds()) {
            shards.push({
                documentId,
                bytes: maybeCopy(
                    this._encodeDocCached(this._ensureLayoutDoc(documentId))
                )
            });
        }
        for (const [glyphId, shard] of this._glyphShards) {
            if (excludeGlyphIds?.has(glyphId)) continue;
            shards.push({
                documentId: glyphDocumentId(glyphId),
                bytes: maybeCopy(
                    shard.kind === 'live'
                        ? this._encodeDocCached(shard.doc)
                        : shard.bytes
                )
            });
        }
        for (const shard of shards) {
            this._lastEncodedShardBytes.set(
                shard.documentId,
                shard.bytes.byteLength
            );
        }
        return shards;
    }
    /**
     * The document set as a new cloud asset stores it: each document passed
     * through a garbage-collected copy, so content this window deleted (the
     * catalog, features and kerning adoptRoomLayout moved out of core, earlier
     * edits) is not uploaded. State vectors stay the same.
     */
    encodeDocumentSetForSeed(options?: {
        copyBytes?: boolean;
    }): EncodedShard[] {
        // `yDoc`, `depsDoc`, layout docs, and all live/dormant glyph shards
        // already run with `gc: true`. Default to fresh buffer copies so
        // callers never alias `_encodedDocCache` or `_dormantGlyphStates`;
        // read-only seed callers can pass `{ copyBytes: false }` to avoid a
        // redundant copy.
        return this.encodeDocumentSet({
            copyBytes: options?.copyBytes !== false
        });
    }
    /**
     * Encode only the non-glyph shards (`font-core`, `font-deps`, and room
     * layout documents) without touching glyph shards. Used after deferred
     * Save As normalization when no edits occurred during Pass 1 so we never
     * re-encode 1,000+ untouched glyph shards.
     */
    encodeNonGlyphShardsForSeed(options?: {
        copyBytes?: boolean;
    }): EncodedShard[] {
        const copyBytes = options?.copyBytes !== false;
        const maybeCopy = (bytes: Uint8Array): Uint8Array =>
            copyBytes ? bytes.slice() : bytes;
        const shards: EncodedShard[] = [
            {
                documentId: FONT_CORE_DOCUMENT_ID,
                bytes: maybeCopy(this._encodeDocCached(this.yDoc))
            },
            {
                documentId: FONT_DEPS_DOCUMENT_ID,
                bytes: maybeCopy(this._encodeDocCached(this.depsDoc))
            }
        ];
        for (const documentId of this.layoutDocumentIds()) {
            shards.push({
                documentId,
                bytes: maybeCopy(
                    this._encodeDocCached(this._ensureLayoutDoc(documentId))
                )
            });
        }
        for (const shard of shards) {
            this._lastEncodedShardBytes.set(
                shard.documentId,
                shard.bytes.byteLength
            );
        }
        return shards;
    }
    getEstimatedLiveEncodedBytes(): number {
        let total = 0;
        for (const byteLength of this._lastEncodedShardBytes.values()) {
            if (Number.isFinite(byteLength) && byteLength > 0)
                total += byteLength;
        }
        return total;
    }
    private _glyphHasRetainedLocalState(
        glyphId: string,
        glyphName: string | undefined
    ): boolean {
        if (this._tx.kind !== 'idle') return true;
        const documentId = glyphDocumentId(glyphId);
        if (
            this.hasUnsentLocalUpdates(documentId) ||
            (this._heldCloudDocumentCounts.get(documentId) ?? 0) > 0 ||
            this._cloudDeliveryGates.has(documentId) ||
            this._heldStageChains.has(documentId)
        )
            return true;
        // A deleted glyph's name is forgotten for its id, but history may
        // still name it: undoing the delete writes into this document.
        const name = glyphName ?? this._removedGlyphNameById.get(glyphId);
        if (!name) return false;
        return this._glyphNamesWithHistory().has(name);
    }
    /**
     * Undo replays into glyph documents, so glyphs with history stay
     * resident. A rename's entry names the old name in its path; the glyph
     * goes by the new one now, so both count.
     */
    private _glyphNamesWithHistory(): Set<string> {
        const cached = this._historyGlyphNames;
        const reusable =
            cached &&
            cached.log === this._changeLog &&
            cached.length <= this._changeLog.length;
        const state = reusable
            ? cached
            : { log: this._changeLog, length: 0, names: new Set<string>() };
        for (
            let index = state.length;
            index < this._changeLog.length;
            index++
        ) {
            const entry = this._changeLog[index];
            if (entry.historyAction !== 'change') continue;
            const glyphName = deriveGlyphNameFromPath(entry.path);
            if (glyphName) state.names.add(glyphName);
            for (const rename of normalizeGlyphRenames(entry.glyphRenames)) {
                state.names.add(rename.oldName);
                state.names.add(rename.newName);
            }
        }
        state.length = this._changeLog.length;
        this._historyGlyphNames = state;
        return state.names;
    }
    /**
     * The cloud plugin reports a glyph document's catch-up running
     * (`active`) and finished. While it runs, the glyph is never unloaded,
     * whoever asks: its rows apply to the instance the cursor came from.
     */
    noteGlyphCatchUpInFlight(documentId: string, active: boolean): void {
        if (active) this._glyphCatchUpInFlight.add(documentId);
        else this._glyphCatchUpInFlight.delete(documentId);
    }
    /**
     * The cloud plugin reports a glyph document's catch-up queued to run
     * again (`pending`) and taken off that queue. A queued glyph is not
     * unloaded either.
     */
    noteGlyphCatchUpPending(documentId: string, pending: boolean): void {
        if (pending) this._glyphCatchUpPending.add(documentId);
        else this._glyphCatchUpPending.delete(documentId);
    }
    /** Number of glyph documents currently guarded from unload by catch-ups. */
    get glyphCatchUpGuardCount(): number {
        let count = this._glyphCatchUpInFlight.size;
        for (const id of this._glyphCatchUpPending) {
            if (!this._glyphCatchUpInFlight.has(id)) count += 1;
        }
        return count;
    }
    /** True while the glyph document has a catch-up running or queued. */
    hasGlyphCatchUp(documentId: string): boolean {
        return (
            this._glyphCatchUpInFlight.has(documentId) ||
            this._glyphCatchUpPending.has(documentId)
        );
    }
    /** The cloud session ended: no catch-up runs or waits any more. */
    clearGlyphCatchUps(): void {
        this._glyphCatchUpInFlight.clear();
        this._glyphCatchUpPending.clear();
    }
    /**
     * True when this window holds `documentId`'s whole state: loaded from
     * the room, built here from the font, or a glyph made from its complete
     * state. An unsent edit restored from the write-ahead log waits until
     * this is true (see `ApplyRemoteUpdateOptions.restoredUnsentEdit`).
     */
    hasLoadedDocumentState(documentId: string): boolean {
        return (
            this._stateLoadedDocumentIds.has(documentId) &&
            this._hasDocForId(documentId)
        );
    }
    unloadCleanGlyphDocuments(
        keepIds: Iterable<string>,
        options?: { ignorePeers?: boolean }
    ): string[] {
        return this._withGlyphModelRebuild('unload', null, () =>
            this._unloadCleanGlyphDocuments(keepIds, options)
        );
    }
    /**
     * True when a resident glyph shard has an empty `glyph` map AND carries
     * Yjs deletion tombstones (`DeleteSet` non-empty) — i.e., a collaborator
     * cleared the glyph in its shard before the separate `catalog:*` tombstone
     * update arrived. Returns false for never-deleted/corrupt empty shards.
     */
    isDeletedEmptyGlyphShard(documentId: string): boolean {
        const glyphId = glyphIdFromDocumentId(documentId);
        if (
            !glyphId ||
            !this._hasHeldGlyphDoc(glyphId) ||
            !this.isEmptyGlyphDocument(documentId)
        )
            return false;
        const doc = this._wakeGlyphDoc(glyphId);
        if (!doc) return false;
        const glyphMap = doc.getMap('glyph');
        if (!(glyphMap instanceof Y.Map) || glyphMap.size > 0) return false;
        return doc.hasDeletions();
    }
    /**
     * Drop a resident glyph shard that is already tombstoned in the catalog
     * (or cleared by Yjs deletion tombstones in its own shard) and holds no
     * glyph data so it does not linger after a hydrate-vs-delete race.
     */
    unloadDeletedEmptyGlyphDocument(documentId: string): boolean {
        const glyphId = glyphIdFromDocumentId(documentId);
        if (
            !glyphId ||
            !this._hasHeldGlyphDoc(glyphId) ||
            !this.isEmptyGlyphDocument(documentId) ||
            (!this._isTombstonedGlyphDocument(documentId) &&
                !this.isDeletedEmptyGlyphShard(documentId))
        )
            return false;
        const name = this._glyphNameById.get(glyphId);
        if (
            this._glyphHasRetainedLocalState(glyphId, name) ||
            this.hasGlyphCatchUp(documentId) ||
            this.isDocumentIdBroken(documentId)
        )
            return false;
        const shard = this._glyphShards.get(glyphId);
        if (shard?.kind === 'live' && isDocumentBroken(shard.doc)) return false;
        this._teardownGlyphShard(glyphId);
        this._forgetGlyphNameForId(glyphId);
        this._deleteGlyphNameIfOwned(name, glyphId);
        this._sparseWorkingGlyphIds.delete(glyphId);
        this._workerDocumentUnloadCallback?.([documentId]);
        return true;
    }
    private _hasConnectedLinkedPeers(): boolean {
        if (typeof window === 'undefined') return false;
        const peers = (
            window as Window & {
                windowSync?: { peers?: { size?: number } };
            }
        ).windowSync?.peers;
        return Boolean(peers && Number(peers.size) > 0);
    }
    private _mustRetainShardsForLinkedPeers(): boolean {
        if (
            typeof window !== 'undefined' &&
            window.windowRole?.isLinkedWindow?.() === true
        ) {
            return false;
        }
        return this._hasConnectedLinkedPeers();
    }
    private _unloadCleanGlyphDocuments(
        keepIds: Iterable<string>,
        options?: { ignorePeers?: boolean }
    ): string[] {
        const keep = new Set([...keepIds].filter(Boolean));
        if (!options?.ignorePeers && this._mustRetainShardsForLinkedPeers())
            return [];
        const rawLiveName =
            (
                window as Window & {
                    glyphCanvas?: {
                        outlineEditor?: { currentGlyphName?: string };
                        getCurrentGlyphName?: () => string | null;
                    };
                }
            ).glyphCanvas?.outlineEditor?.currentGlyphName ||
            (
                window as Window & {
                    glyphCanvas?: { getCurrentGlyphName?: () => string | null };
                }
            ).glyphCanvas?.getCurrentGlyphName?.() ||
            null;
        const liveName = rawLiveName
            ? (parseFeatureVariationGlyphName(rawLiveName)?.baseName ??
              rawLiveName)
            : null;
        if (liveName) {
            const liveId = this._glyphIdByName.get(liveName);
            if (liveId) keep.add(liveId);
        }
        const unloaded: string[] = [];
        const keptForCatchUp: string[] = [];
        for (const glyphId of [...this._glyphShards.keys()]) {
            if (keep.has(glyphId) || this._sparseWorkingGlyphIds.has(glyphId))
                continue;
            const name = this._glyphNameById.get(glyphId);
            // `.notdef` has no Unicode codepoint so text-based hydration seeds
            // omit it, yet every compiled font requires it for unmapped glyphs.
            if (
                name === '.notdef' ||
                this._glyphHasRetainedLocalState(glyphId, name)
            )
                continue;
            const documentId = glyphDocumentId(glyphId);
            // A catch-up running or queued for this glyph applies its rows
            // to this instance; unloaded, they would land in nothing (or a
            // later instance whose cursor they don't continue).
            if (this.hasGlyphCatchUp(documentId)) {
                keptForCatchUp.push(documentId);
                continue;
            }
            // A broken document stays resident: loading it again from the
            // room would fill the refused gap by asking for it.
            const shard = this._glyphShards.get(glyphId);
            const residentDoc = shard?.kind === 'live' ? shard.doc : undefined;
            if (
                (residentDoc && isDocumentBroken(residentDoc)) ||
                this.isDocumentIdBroken(documentId)
            )
                continue;
            this._teardownGlyphShard(glyphId);
            this._forgetGlyphNameForId(glyphId);
            this._deleteGlyphNameIfOwned(name, glyphId);
            unloaded.push(glyphId);
        }
        if (keptForCatchUp.length) {
            recordCollabTrace(
                'glyph-unload-kept-catch-up',
                keptForCatchUp
                    .map((documentId) =>
                        this._glyphNameById.get(
                            documentId.slice('glyph:'.length)
                        )
                    )
                    .filter((name): name is string => !!name),
                { documents: keptForCatchUp }
            );
        }
        if (unloaded.length) {
            if (isCollabTraceOn()) {
                recordCollabTrace(
                    'glyph-unloaded',
                    unloaded
                        .map((glyphId) =>
                            this._removedGlyphNameById.get(glyphId)
                        )
                        .filter((name): name is string => !!name),
                    {
                        documents: unloaded.map(glyphDocumentId),
                        kept: keep.size,
                        working: this._sparseWorkingGlyphIds.size,
                        caller: new Error().stack?.split('\n').slice(2, 6) ?? []
                    }
                );
            }
            this._syncAllGlyphsFromYDoc(false, {
                dropGlyphIds: unloaded,
                preserveDormantExisting: true,
                preserveLiveExisting: true
            });
            this._emitAfterSync();
            this._workerDocumentUnloadCallback?.(unloaded.map(glyphDocumentId));
        }
        return unloaded;
    }
    /**
     * Room checkpoints a document was loaded from, by sha256. Kept on the
     * document object itself, so a document that is dropped and made again
     * never claims a checkpoint it does not hold.
     */
    private _documentCheckpoints = new WeakMap<Y.Doc, string>();
    private _noteShardCheckpoint(doc: Y.Doc, shard: EncodedShard): void {
        const sha256 = String(shard.checkpointSha256 || '').toLowerCase();
        if (/^[0-9a-f]{64}$/.test(sha256)) {
            this._documentCheckpoints.set(doc, sha256);
            if (shard.documentId.startsWith('glyph:')) {
                const entry = this._glyphShards.get(
                    shard.documentId.slice('glyph:'.length)
                );
                if (entry) entry.checkpointSha256 = sha256;
            }
        }
    }
    /** The checkpoint (sha256) this document was loaded from, if known. */
    documentCheckpointSha256(documentId: string): string | null {
        if (documentId.startsWith('glyph:')) {
            const entry = this._glyphShards.get(
                documentId.slice('glyph:'.length)
            );
            if (entry) {
                return entry.kind === 'live'
                    ? (this._documentCheckpoints.get(entry.doc) ??
                          entry.checkpointSha256)
                    : entry.checkpointSha256;
            }
            return null;
        }
        const doc = this._docForId(documentId);
        return doc ? (this._documentCheckpoints.get(doc) ?? null) : null;
    }
    applyDocumentSetState(
        shards: EncodedShard[],
        options?: {
            prehydratedGlyphs?: {
                docHandle: number;
                resultsByGlyphId: ReadonlyMap<
                    string,
                    HydratedCloudGlyphBatchEntry
                >;
                catalog?: Record<string, GlyphCatalogEntry>;
            };
        }
    ): void {
        this._withGlyphModelRebuild('snapshot', null, () =>
            this._applyDocumentSetState(shards, options)
        );
    }
    private _applyEncodedShards(
        shards: EncodedShard[],
        options?: { cacheFreshGlyphBytes?: boolean }
    ): void {
        const cacheFresh = options?.cacheFreshGlyphBytes === true;
        for (const shard of shards) {
            const isGlyph = shard.documentId.startsWith('glyph:');
            const glyphId = isGlyph
                ? shard.documentId.slice('glyph:'.length)
                : '';
            const wasAbsent = isGlyph && !this._glyphShards.has(glyphId);
            const adopted = !isGlyph
                ? this._tryAdoptPredecodedShardDoc(
                      shard as EncodedShard & { predecodedDoc?: Y.Doc }
                  )
                : null;
            const doc = adopted ?? this._docForShard(shard);
            if (!adopted) {
                applyUpdateWithIntegrity(
                    doc,
                    shard.bytes,
                    shard.documentId,
                    SYSTEM_REMOTE_ORIGIN,
                    this._brokenScope
                );
            }
            if (cacheFresh && wasAbsent && shard.bytes.byteLength > 0) {
                this._setEncodedDocCache(doc, shard.bytes);
            }
            this._noteShardCheckpoint(doc, shard);
            this._stateLoadedDocumentIds.add(shard.documentId);
            this._lastEncodedShardBytes.set(
                shard.documentId,
                shard.bytes.byteLength
            );
        }
    }
    private _applyDocumentSetState(
        shards: EncodedShard[],
        options?: {
            prehydratedGlyphs?: {
                docHandle: number;
                resultsByGlyphId: ReadonlyMap<
                    string,
                    HydratedCloudGlyphBatchEntry
                >;
                catalog?: Record<string, GlyphCatalogEntry>;
            };
        }
    ): void {
        this._pushApplyKind(ApplyKind.Remote);
        try {
            this._ensureDoc();
            const glyphShardCounts = new Map<string, number>();
            for (const shard of shards) {
                if (shard.documentId.startsWith('glyph:')) {
                    const glyphId = shard.documentId.slice('glyph:'.length);
                    glyphShardCounts.set(
                        glyphId,
                        (glyphShardCounts.get(glyphId) ?? 0) + 1
                    );
                }
            }
            const nonGlyphShards: EncodedShard[] = [];
            const freshGlyphShards: Array<{
                shard: EncodedShard;
                glyphId: string;
            }> = [];
            const otherGlyphShards: EncodedShard[] = [];
            for (const shard of shards) {
                if (shard.documentId.startsWith('glyph:')) {
                    const glyphId = shard.documentId.slice('glyph:'.length);
                    if (
                        !this._glyphShards.has(glyphId) &&
                        shard.bytes.byteLength > 0 &&
                        (glyphShardCounts.get(glyphId) ?? 0) === 1
                    ) {
                        freshGlyphShards.push({ shard, glyphId });
                    } else {
                        otherGlyphShards.push(shard);
                    }
                } else {
                    nonGlyphShards.push(shard);
                }
            }

            const prehydrated =
                options?.prehydratedGlyphs &&
                options.prehydratedGlyphs.docHandle === this._docHandle &&
                otherGlyphShards.length === 0
                    ? options.prehydratedGlyphs
                    : null;

            let usedRustBatch = false;
            let skipFontModelRebuild = false;
            let rehydratedDriftedLayout = false;
            if (
                freshGlyphShards.length >= 8 &&
                this._docHandle !== null &&
                this._docHandle > 0
            ) {
                this._withGlyphEvictionSuspended(
                    () => {
                        if (
                            nonGlyphShards.length > 0 ||
                            otherGlyphShards.length > 0
                        ) {
                            this._applyEncodedShards(
                                [...nonGlyphShards, ...otherGlyphShards],
                                { cacheFreshGlyphBytes: true }
                            );
                            if (this._glyphShards.size > 0) {
                                this._rebuildGlyphNameIndexFromDocs(true);
                            } else {
                                this._glyphIdByName.clear();
                                this._glyphNameById.clear();
                            }
                            // When `prehydrated` is active (which requires
                            // `otherGlyphShards.length === 0`), the prehydrated
                            // RustDoc was built from the exact adopted coreDoc +
                            // layoutDocs, so rehydrating all non-glyph top-level
                            // keys again is redundant; still verify every loaded
                            // layout room (`features`, `catalog:*`, `kerning:*`)
                            // is materialized in RustDoc so prehydrated state can
                            // never drift from adopted layout Y.Docs.
                            if (!prehydrated) {
                                this._rehydrateEntireFontJsonFromYDoc();
                            } else if (
                                this._ensureLayoutDocsModeledInFontJson()
                            ) {
                                rehydratedDriftedLayout = true;
                            }
                        }
                        let catalog:
                            Record<string, GlyphCatalogEntry> | undefined =
                            prehydrated?.catalog;
                        if (catalog === undefined) {
                            const liveCatalogRaw = this._readTopLevelJsonFromY(
                                CORE_GLYPH_CATALOG_KEY
                            );
                            const liveCatalog = isPlainRecord(liveCatalogRaw)
                                ? catalogFromCoreJson({
                                      [CORE_GLYPH_CATALOG_KEY]: liveCatalogRaw
                                  })?.glyphCatalog
                                : undefined;
                            catalog =
                                liveCatalog ??
                                (this._docView()
                                    ? catalogFromCoreJson(
                                          this._docView() as Record<
                                              string,
                                              unknown
                                          >
                                      )?.glyphCatalog
                                    : undefined);
                        }
                        const liveBatchShards: Array<{
                            shard: EncodedShard;
                            glyphId: string;
                        }> = [];
                        for (const item of freshGlyphShards) {
                            if (
                                isCatalogTombstone(catalog, item.glyphId) ||
                                this._pendingDestroyedGlyphIds.has(item.glyphId)
                            ) {
                                this._stateLoadedDocumentIds.add(
                                    item.shard.documentId
                                );
                                this._lastEncodedShardBytes.set(
                                    item.shard.documentId,
                                    item.shard.bytes.byteLength
                                );
                                continue;
                            }
                            liveBatchShards.push(item);
                        }
                        let batchResults:
                            HydratedCloudGlyphBatchEntry[] | null = null;
                        let prehydratedHadMissingShards = false;
                        if (liveBatchShards.length === 0) {
                            batchResults = [];
                        } else if (prehydrated) {
                            const missingShards: Array<{
                                index: number;
                                glyphId: string;
                                bytes: Uint8Array;
                            }> = [];
                            const merged: Array<
                                HydratedCloudGlyphBatchEntry | undefined
                            > = new Array(liveBatchShards.length);
                            for (let i = 0; i < liveBatchShards.length; i++) {
                                const item = liveBatchShards[i]!;
                                const cached = prehydrated.resultsByGlyphId.get(
                                    item.glyphId
                                );
                                if (cached) {
                                    merged[i] = cached;
                                } else {
                                    missingShards.push({
                                        index: i,
                                        glyphId: item.glyphId,
                                        bytes: item.shard.bytes
                                    });
                                }
                            }
                            if (missingShards.length === 0) {
                                batchResults =
                                    merged as HydratedCloudGlyphBatchEntry[];
                            } else {
                                prehydratedHadMissingShards = true;
                                const missingResults =
                                    hydrateCloudGlyphsBatchInRust(
                                        this._docHandle!,
                                        missingShards.map(
                                            ({ glyphId, bytes }) => ({
                                                glyphId,
                                                bytes
                                            })
                                        )
                                    );
                                if (
                                    missingResults &&
                                    missingResults.length ===
                                        missingShards.length
                                ) {
                                    for (
                                        let j = 0;
                                        j < missingShards.length;
                                        j++
                                    ) {
                                        merged[missingShards[j]!.index] =
                                            missingResults[j]!;
                                    }
                                    batchResults =
                                        merged as HydratedCloudGlyphBatchEntry[];
                                }
                            }
                        } else {
                            batchResults = hydrateCloudGlyphsBatchInRust(
                                this._docHandle!,
                                liveBatchShards.map(({ glyphId, shard }) => ({
                                    glyphId,
                                    bytes: shard.bytes
                                }))
                            );
                        }
                        if (
                            batchResults &&
                            batchResults.length === liveBatchShards.length
                        ) {
                            usedRustBatch = true;
                            const previousGlyphIdByName = new Map(
                                this._glyphIdByName
                            );
                            const batchShardByGlyphId = new Map<
                                string,
                                EncodedShard
                            >();
                            for (const { shard, glyphId } of liveBatchShards) {
                                batchShardByGlyphId.set(glyphId, shard);
                            }
                            const fallbackShards: EncodedShard[] = [];
                            const fallbackShardDocIds = new Set<string>();
                            const pushFallbackShard = (
                                shard: EncodedShard
                            ): void => {
                                if (fallbackShardDocIds.has(shard.documentId))
                                    return;
                                fallbackShardDocIds.add(shard.documentId);
                                fallbackShards.push(shard);
                            };
                            let hadExternalHolderCollision = false;
                            const claimGlyphName = (
                                glyphId: string,
                                name: string
                            ): void => {
                                const holder = this._glyphIdByName.get(name);
                                if (holder && holder !== glyphId) {
                                    const keepHolder =
                                        catalog?.[glyphId]?.name !== name ||
                                        (catalog?.[holder]?.name === name &&
                                            previousGlyphIdByName.get(name) ===
                                                holder);
                                    if (keepHolder) {
                                        const winnerShard =
                                            batchShardByGlyphId.get(holder);
                                        if (winnerShard) {
                                            pushFallbackShard(winnerShard);
                                        } else {
                                            hadExternalHolderCollision = true;
                                        }
                                        return;
                                    }
                                    this._forgetGlyphNameForId(holder);
                                }
                                this._glyphIdByName.set(name, glyphId);
                                this._glyphNameById.set(glyphId, name);
                            };
                            for (let i = 0; i < batchResults.length; i++) {
                                const entry = batchResults[i]!;
                                const { shard, glyphId } = liveBatchShards[i]!;
                                if (!entry.ok) {
                                    pushFallbackShard(shard);
                                    continue;
                                }
                                this._glyphShards.set(glyphId, {
                                    kind: 'dormant',
                                    bytes: shard.bytes,
                                    checkpointSha256:
                                        shard.checkpointSha256 ?? null,
                                    syncRevision: entry.syncRevision,
                                    storedName: entry.storedName,
                                    isEmpty: entry.isEmpty
                                });
                                this._verifiedDormantStates.add(shard.bytes);
                                this._stateLoadedDocumentIds.add(
                                    shard.documentId
                                );
                                this._lastEncodedShardBytes.set(
                                    shard.documentId,
                                    shard.bytes.byteLength
                                );
                                if (
                                    entry.storedName &&
                                    !isCatalogTombstone(catalog, glyphId) &&
                                    !this._pendingDestroyedGlyphIds.has(glyphId)
                                ) {
                                    claimGlyphName(glyphId, entry.storedName);
                                }
                            }
                            if (
                                fallbackShards.length > 0 ||
                                hadExternalHolderCollision
                            ) {
                                if (fallbackShards.length > 0) {
                                    this._applyEncodedShards(fallbackShards, {
                                        cacheFreshGlyphBytes: true
                                    });
                                }
                                this._rebuildGlyphNameIndexFromDocs(true);
                                this._rehydrateEntireFontJsonFromYDoc();
                            } else {
                                if (prehydrated) {
                                    this._syncTopLevelFontKeyFromYDoc(
                                        'glyphOrder'
                                    );
                                    if (
                                        !prehydratedHadMissingShards &&
                                        !rehydratedDriftedLayout
                                    ) {
                                        skipFontModelRebuild = true;
                                    }
                                }
                                this._invalidateFontJsonGlyphIndex();
                                this._noteGlyphModelRebuilt(null);
                            }
                            if (
                                otherGlyphShards.length > 0 ||
                                fallbackShards.length > 0 ||
                                hadExternalHolderCollision
                            ) {
                                this._canonicalizeFullStateRawFontJson();
                            }
                            if (
                                otherGlyphShards.length > 0 ||
                                fallbackShards.length > 0
                            ) {
                                this._assertGeometryCompleteAfterConvergedState();
                            }
                        }
                    },
                    Math.max(
                        PatchSyncEngine.MAX_LIVE_GLYPH_DOCS,
                        nonGlyphShards.length + otherGlyphShards.length + 16
                    )
                );
            }

            if (!usedRustBatch) {
                this._withGlyphEvictionSuspended(
                    () => {
                        this._applyEncodedShards(shards, {
                            cacheFreshGlyphBytes: true
                        });
                        this._rebuildGlyphNameIndexFromDocs(true);
                        this._rehydrateEntireFontJsonFromYDoc();
                        this._canonicalizeFullStateRawFontJson();
                        this._assertGeometryCompleteAfterConvergedState();
                    },
                    Math.max(PatchSyncEngine.MAX_LIVE_GLYPH_DOCS, shards.length)
                );
            }
            this._evictIdleLiveGlyphDocs(
                PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
            );
            this._onAfterSync?.(
                skipFontModelRebuild
                    ? { skipFontModelRebuild: true }
                    : undefined
            );
            this._onRemoteChange?.([]);
        } finally {
            this._popApplyKind();
        }
        this._flushStrandedOutboxes();
    }
    /**
     * Install snapshot shard bytes without rebuilding the font model.
     * Linked-window batches use this so a full resident set does not
     * rehydrate once per batch.
     */
    applySnapshotBytes(shards: EncodedShard[]): void {
        if (!shards.length) return;
        this._pushApplyKind(ApplyKind.Remote);
        try {
            this._ensureDoc();
            this._withGlyphEvictionSuspended(
                () => this._applyEncodedShards(shards),
                PatchSyncEngine.MAX_LIVE_GLYPH_DOCS
            );
        } finally {
            this._popApplyKind();
        }
    }
    /**
     * Build the font JSON once after every resident snapshot shard is in.
     */
    materializeSnapshotFont(): Record<string, Unsafe> {
        return this._withGlyphModelRebuild('snapshot', null, () =>
            this._materializeSnapshotFont()
        );
    }
    private _materializeSnapshotFont(): Record<string, Unsafe> {
        if (!this._docView()) this._ensureDoc();
        this._rebuildGlyphNameIndexFromDocs(true);
        this._rehydrateEntireFontJsonFromYDoc();
        this._canonicalizeFullStateRawFontJson();
        this._evictIdleLiveGlyphDocs(PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS);
        this._emitAfterSync();
        // Handing out `_docView()` shares `_docHandle` with callers (such as
        // `Font.fromData` in `adoptResidentFont`), so this engine is no longer
        // its sole owner.
        this._ownsDocHandle = false;
        return this._docView()!;
    }
    private _docForShard(shard: EncodedShard): Y.Doc {
        if (shard.documentId === FONT_CORE_DOCUMENT_ID) return this.yDoc;
        if (shard.documentId === FONT_DEPS_DOCUMENT_ID) return this.depsDoc;
        if (isLayoutDocumentId(shard.documentId))
            return this._ensureLayoutDoc(shard.documentId);
        return this._ensureGlyphDocFromShard(shard);
    }
    private _ensureGlyphDocFromShard(shard: EncodedShard): Y.Doc {
        const glyphId = shard.documentId.startsWith('glyph:')
            ? shard.documentId.slice('glyph:'.length)
            : shard.documentId;
        return this._wakeOrCreateGlyphDoc(glyphId);
    }
    private _rebuildGlyphNameIndexFromDocs(
        preferLiveYDocCatalog = false
    ): void {
        if (this._glyphShards.size === 0) {
            this._glyphIdByName.clear();
            this._glyphNameById.clear();
            return;
        }
        // A deleted glyph's document can stay resident a while, still named.
        // It must not take the name back: a glyph added again under that
        // name would then write into the deleted glyph's room, which never
        // sends. During snapshot hydration (`_applyDocumentSetState` /
        // `_materializeSnapshotFont`), read from the live Y.Doc first because
        // `_rehydrateEntireFontJsonFromYDoc` has not copied the catalog into
        // `_fontJson` yet.
        const readLiveCatalog = () => {
            const liveCatalog = this._readTopLevelJsonFromY(
                CORE_GLYPH_CATALOG_KEY
            );
            return isPlainRecord(liveCatalog)
                ? catalogFromCoreJson({
                      [CORE_GLYPH_CATALOG_KEY]: liveCatalog
                  })?.glyphCatalog
                : undefined;
        };
        const readFontJsonCatalog = () =>
            this._docView()
                ? catalogFromCoreJson(
                      this._docView() as Record<string, unknown>
                  )?.glyphCatalog
                : undefined;
        const catalog = preferLiveYDocCatalog
            ? (readLiveCatalog() ?? readFontJsonCatalog())
            : (readFontJsonCatalog() ?? readLiveCatalog());
        const previousDormantNames = new Map<string, string>();
        for (const [glyphId, shard] of this._glyphShards) {
            if (shard.kind !== 'dormant') continue;
            const catalogEntry = catalog?.[glyphId];
            const catalogName =
                catalogEntry &&
                catalogEntry.deleted !== true &&
                typeof catalogEntry.name === 'string' &&
                catalogEntry.name
                    ? catalogEntry.name
                    : undefined;
            // Linked-window batched snapshots (`applySnapshotBytes`) can park
            // shards past `MAX_LIVE_GLYPH_DOCS` before `_glyphNameById` is
            // populated; read `shard.storedName` (and live catalog fallback) so
            // those dormant shards stay indexed.
            const existing =
                shard.storedName ||
                this._glyphNameById.get(glyphId) ||
                catalogName;
            if (existing) previousDormantNames.set(glyphId, existing);
        }
        const previousGlyphIdByName = new Map(this._glyphIdByName);
        this._glyphIdByName.clear();
        this._glyphNameById.clear();
        const claimGlyphName = (glyphId: string, name: string): void => {
            const holder = this._glyphIdByName.get(name);
            if (holder && holder !== glyphId) {
                // Two documents with one name: the catalog's glyph keeps it.
                // When both are non-tombstoned in the catalog (e.g. an old
                // deleted shard woken up by an in-flight catch-up before its
                // catalog tombstone arrives vs a newly re-added glyph), keep
                // whichever id already owned the name before this rebuild.
                if (catalog?.[glyphId]?.name !== name) return;
                if (
                    catalog?.[holder]?.name === name &&
                    previousGlyphIdByName.get(name) === holder
                )
                    return;
                this._forgetGlyphNameForId(holder);
            }
            this._glyphIdByName.set(name, glyphId);
            this._glyphNameById.set(glyphId, name);
        };
        for (const [glyphId, name] of previousDormantNames) {
            if (
                isCatalogTombstone(catalog, glyphId) ||
                this._pendingDestroyedGlyphIds.has(glyphId)
            )
                continue;
            claimGlyphName(glyphId, name);
        }
        for (const [glyphId, shard] of this._glyphShards) {
            if (
                shard.kind !== 'live' ||
                isCatalogTombstone(catalog, glyphId) ||
                this._pendingDestroyedGlyphIds.has(glyphId)
            )
                continue;
            const glyphMap = shard.doc.getMap('glyph');
            const nameValue = glyphMap.get('name');
            const name =
                typeof nameValue === 'string' && nameValue
                    ? nameValue
                    : glyphId;
            claimGlyphName(glyphId, name);
        }
        this._aliasResidentGlyphNamesFromCatalog();
    }
    /**
     * O(1) incremental glyph-name index update for a single loaded glyph shard,
     * preserving catalog tombstone guards (PM-51), stale-name cleanup on
     * rename/empty (PM-47), and existing-holder precedence (PM-75).
     */
    private _syncSingleGlyphNameIndexFromDoc(
        glyphId: string,
        doc: Y.Doc,
        options?: { ignoreCatalogTombstone?: boolean }
    ): string[] {
        const readCatalogEntry = (
            id: string
        ): { name?: string; deleted?: boolean } | null => {
            const docView = this._docView() as Record<string, unknown> | null;
            if (docView) {
                const topCatalog = docView[CORE_GLYPH_CATALOG_KEY] as
                    | Record<string, { name?: unknown; deleted?: unknown }>
                    | undefined;
                const raw =
                    topCatalog && typeof topCatalog === 'object'
                        ? topCatalog[id]
                        : (
                              (
                                  docView.format_specific as
                                      Record<string, unknown> | undefined
                              )?.[CLOUD_PLUGIN_OWNED_KEY] as
                                  | {
                                        glyphCatalog?: Record<
                                            string,
                                            {
                                                name?: unknown;
                                                deleted?: unknown;
                                            }
                                        >;
                                    }
                                  | undefined
                          )?.glyphCatalog?.[id];
                if (raw && typeof raw === 'object') {
                    return {
                        name:
                            typeof raw.name === 'string' ? raw.name : undefined,
                        deleted: raw.deleted === true
                    };
                }
            }
            const yEntry = this._catalogYEntry(id);
            if (!yEntry) return null;
            if (yEntry instanceof Y.Map) {
                const rawName = yEntry.get('name');
                return {
                    name: typeof rawName === 'string' ? rawName : undefined,
                    deleted: yEntry.get('deleted') === true
                };
            }
            if (typeof yEntry === 'object') {
                const rec = yEntry as { name?: unknown; deleted?: unknown };
                return {
                    name: typeof rec.name === 'string' ? rec.name : undefined,
                    deleted: rec.deleted === true
                };
            }
            return null;
        };
        const catalogEntry = readCatalogEntry(glyphId);
        const unblockFreedNames = (namesToUnblock: Set<string>): string[] => {
            const unblockedNames: string[] = [];
            for (const freedName of namesToUnblock) {
                if (this._glyphIdByName.has(freedName)) continue;
                for (const [candidateId, shard] of this._glyphShards) {
                    if (
                        candidateId === glyphId ||
                        readCatalogEntry(candidateId)?.deleted === true ||
                        this._pendingDestroyedGlyphIds.has(candidateId)
                    )
                        continue;
                    const candidateName =
                        shard.kind === 'live'
                            ? shard.doc.getMap('glyph').size > 0
                                ? shard.doc.getMap('glyph').get('name')
                                : null
                            : shard.storedName;
                    if (candidateName === freedName) {
                        const candidatePrev =
                            this._blockedShardPreviousName.get(candidateId);
                        this._blockedShardPreviousName.delete(candidateId);
                        this._glyphIdByName.set(freedName, candidateId);
                        this._glyphNameById.set(candidateId, freedName);
                        if (
                            candidatePrev &&
                            candidatePrev !== freedName &&
                            candidatePrev !== candidateId
                        )
                            this._setBoundedMapEntry(
                                this._recentShardRenames,
                                candidatePrev,
                                freedName,
                                PatchSyncEngine.MAX_RETIRED_OR_RENAMED_GLYPHS
                            );
                        unblockedNames.push(freedName);
                        break;
                    }
                }
            }
            return unblockedNames;
        };
        const releaseAllOwnedNames = (): string[] => {
            const freed = new Set<string>();
            const prev = this._glyphNameById.get(glyphId);
            if (prev && this._glyphIdByName.get(prev) === glyphId) {
                this._glyphIdByName.delete(prev);
                freed.add(prev);
            }
            for (const [mappedName, mappedId] of [...this._glyphIdByName]) {
                if (mappedId === glyphId) {
                    this._glyphIdByName.delete(mappedName);
                    freed.add(mappedName);
                }
            }
            this._forgetGlyphNameForId(glyphId);
            return unblockFreedNames(freed);
        };
        if (
            (!options?.ignoreCatalogTombstone &&
                catalogEntry?.deleted === true) ||
            this._pendingDestroyedGlyphIds.has(glyphId)
        ) {
            return releaseAllOwnedNames();
        }
        const glyphMap = doc.getMap('glyph');
        if (glyphMap.size === 0) {
            return releaseAllOwnedNames();
        }
        const nameValue = glyphMap.get('name');
        const docName =
            typeof nameValue === 'string' && nameValue ? nameValue : null;
        const catalogName =
            catalogEntry &&
            catalogEntry.deleted !== true &&
            typeof catalogEntry.name === 'string' &&
            catalogEntry.name
                ? catalogEntry.name
                : null;
        // A real glyph name from the shard always wins; the catalog only fills
        // the fallback when a shard arrives before its name field (matching
        // `_rebuildGlyphNameIndexFromDocs` + `_aliasResidentGlyphNamesFromCatalog`).
        const name = docName ?? catalogName ?? glyphId;
        const freedNames = new Set<string>();
        const previousName = this._glyphNameById.get(glyphId);
        if (previousName && previousName !== name) {
            this._deleteGlyphNameIfOwned(previousName, glyphId);
            this._glyphNameById.delete(glyphId);
            freedNames.add(previousName);
        }
        // Also purge any stale `_glyphIdByName` alias pointing to `glyphId`
        // under a different name (e.g. if `_glyphNameById` was forgotten
        // earlier during an out-of-order cyclic rename).
        for (const [mappedName, mappedId] of [...this._glyphIdByName]) {
            if (mappedId === glyphId && mappedName !== name) {
                this._glyphIdByName.delete(mappedName);
                freedNames.add(mappedName);
            }
        }
        const holder = this._glyphIdByName.get(name);
        let blocked = false;
        if (holder && holder !== glyphId) {
            const holderDocName = this._readGlyphStoredName(holder);
            const holderMovedAway =
                typeof holderDocName === 'string' &&
                holderDocName.length > 0 &&
                holderDocName !== name;
            const holderCatalogEntry = readCatalogEntry(holder);
            const holderRetired =
                holderCatalogEntry?.deleted === true ||
                this._pendingDestroyedGlyphIds.has(holder);
            const catalogPrefersIncoming =
                catalogEntry?.deleted !== true &&
                catalogEntry?.name === name &&
                (holderRetired || holderCatalogEntry?.name !== name);
            if (!holderMovedAway && !holderRetired && !catalogPrefersIncoming)
                blocked = true;
            else {
                this._deleteGlyphNameIfOwned(name, holder);
                this._forgetGlyphNameForId(holder);
                if (name !== holder && !holderRetired)
                    this._blockedShardPreviousName.set(holder, name);
            }
        }
        if (!blocked) {
            const effectivePrev =
                previousName ?? this._blockedShardPreviousName.get(glyphId);
            this._blockedShardPreviousName.delete(glyphId);
            this._glyphIdByName.set(name, glyphId);
            this._glyphNameById.set(glyphId, name);
            if (
                effectivePrev &&
                effectivePrev !== name &&
                effectivePrev !== glyphId
            )
                this._setBoundedMapEntry(
                    this._recentShardRenames,
                    effectivePrev,
                    name,
                    PatchSyncEngine.MAX_RETIRED_OR_RENAMED_GLYPHS
                );
        } else if (
            previousName &&
            previousName !== name &&
            previousName !== glyphId
        )
            this._blockedShardPreviousName.set(glyphId, previousName);
        // If `glyphId` just released one or more names (e.g. the second half
        // of a cyclic rename `A <-> B` arriving after the first half was
        // temporarily blocked), immediately re-index any live resident shard
        // whose `docName` matches a newly freed name so it can be materialized.
        return unblockFreedNames(freedNames);
    }
    /**
     * A name the index gave a glyph the catalog has since deleted is free: a
     * catalog tombstone can arrive after the glyph's last catch-up indexed
     * it, and a glyph added again under that name must not resolve to the
     * deleted glyph.
     */
    /**
     * A window that is not subscribed to a glyph's room hears its delete only
     * as a glyphOrder change. A catch-up of that room fetched before the
     * delete can land after it and put the glyph back, and only the catalog
     * tombstone, written later, says it is gone. Drop a tombstoned glyph
     * glyphOrder no longer lists; one an undo restored is back in the order.
     */
    private _dropTombstonedGlyphsMissingFromOrder(
        preParsedCatalog?: Record<string, GlyphCatalogEntry> | null
    ): boolean {
        const fontRecord = this._docView() as Record<string, unknown> | null;
        if (!fontRecord || !Array.isArray(fontRecord.glyphs)) return false;
        const catalog =
            preParsedCatalog ?? catalogFromCoreJson(fontRecord)?.glyphCatalog;
        if (!catalog) return false;
        const glyphs = fontRecord.glyphs as Unsafe[];
        const droppedNames: string[] = [];
        for (let index = glyphs.length - 1; index >= 0; index -= 1) {
            const name =
                typeof glyphs[index]?.name === 'string'
                    ? String(glyphs[index].name)
                    : '';
            const glyphId =
                (typeof glyphs[index]?.id === 'string' && glyphs[index].id) ||
                this._glyphIdByName.get(name);
            if (glyphId && isCatalogTombstone(catalog, String(glyphId))) {
                spliceArrayDiscard(glyphs, index, 1);
                this._invalidateFontJsonGlyphIndex();
                if (name) droppedNames.push(name);
            }
        }
        if (droppedNames.length > 0) {
            this._noteGlyphModelRebuilt(droppedNames);
            return true;
        }
        return false;
    }
    private _dropDeletedGlyphNamesFromIndex(
        preParsedCatalog?: Record<string, GlyphCatalogEntry> | null
    ): void {
        if (!this._docView()) return;
        const catalog =
            preParsedCatalog ??
            catalogFromCoreJson(this._docView() as Record<string, unknown>)
                ?.glyphCatalog;
        if (!catalog) return;
        for (const [glyphName, glyphId] of [...this._glyphIdByName]) {
            if (isCatalogTombstone(catalog, glyphId)) {
                this._glyphIdByName.delete(glyphName);
                this._forgetGlyphNameForId(glyphId);
            }
        }
    }
    /**
     * Single-glyph O(1) counterpart of `_aliasResidentGlyphNamesFromCatalog`,
     * used when materializing one resident glyph shard. Prefers the shard’s
     * own `docName` over a stale catalog name, honors catalog tombstones, and
     * never steals a name already owned by another glyph id.
     */
    private _aliasSingleResidentGlyphNameFromCatalog(glyphId: string): void {
        if (!this._docView() || !glyphId || !this._hasHeldGlyphDoc(glyphId))
            return;
        const liveDoc = this._liveGlyphDoc(glyphId);
        if (liveDoc && liveDoc.getMap('glyph').size === 0) return;
        const indexedName = this._glyphNameById.get(glyphId);
        if (indexedName && indexedName !== glyphId) return;
        const owned = catalogFromCoreJson(
            this._docView() as Record<string, unknown>
        );
        const entry = owned?.glyphCatalog?.[glyphId];
        if (!entry?.glyphId || entry.deleted === true) return;
        const docName = liveDoc?.getMap('glyph').get('name');
        const targetName =
            typeof docName === 'string' && docName && docName !== glyphId
                ? docName
                : entry.name;
        if (!targetName) return;
        const previousId = this._glyphIdByName.get(targetName);
        if (previousId && previousId !== glyphId) return;
        this._glyphIdByName.set(targetName, glyphId);
        this._glyphNameById.set(glyphId, targetName);
    }
    /**
     * A caught-up shard can be resident before its Y.Map has a name, so the
     * index falls back to the glyph id. The catalog already knows the name.
     */
    private _aliasResidentGlyphNamesFromCatalog(
        preParsedCatalog?: Record<string, GlyphCatalogEntry> | null
    ): string[] {
        const aliased: string[] = [];
        if (!this._docView()) return aliased;
        const catalog =
            preParsedCatalog ??
            catalogFromCoreJson(this._docView() as Record<string, unknown>)
                ?.glyphCatalog;
        if (!catalog) return aliased;
        const queue = Object.values(catalog);
        for (let i = 0; i < queue.length; i += 1) {
            const entry = queue[i];
            if (!entry?.glyphId || !entry.name || entry.deleted === true)
                continue;
            if (!this._hasHeldGlyphDoc(entry.glyphId)) continue;
            const liveDoc = this._liveGlyphDoc(entry.glyphId);
            if (liveDoc && liveDoc.getMap('glyph').size === 0) {
                // A deleted shard has an empty glyph map; never alias it back
                // to a stale catalog name before the tombstone arrives.
                continue;
            }
            const indexedName = this._glyphNameById.get(entry.glyphId);
            // A real glyph name wins. The catalog only fills the id fallback
            // used when a shard arrives before its name field or was orphaned
            // by an out-of-order cyclic rename.
            if (indexedName && indexedName !== entry.glyphId) continue;
            const previousId = this._glyphIdByName.get(entry.name);
            if (previousId && previousId !== entry.glyphId) {
                const prevCatalogEntry = catalog[previousId];
                const prevDocName = this._liveGlyphDoc(previousId)
                    ?.getMap('glyph')
                    .get('name');
                const prevStillOwnsName =
                    (prevCatalogEntry &&
                        prevCatalogEntry.deleted !== true &&
                        prevCatalogEntry.name === entry.name) ||
                    prevDocName === entry.name;
                if (prevStillOwnsName) continue;
                this._deleteGlyphNameIfOwned(entry.name, previousId);
                if (this._glyphNameById.get(previousId) === entry.name) {
                    this._forgetGlyphNameForId(previousId);
                    if (prevCatalogEntry && prevCatalogEntry.deleted !== true)
                        queue.push(prevCatalogEntry);
                }
            }
            this._glyphIdByName.set(entry.name, entry.glyphId);
            this._glyphNameById.set(entry.glyphId, entry.name);
            aliased.push(entry.name);
        }
        return aliased;
    }
    private _routedYPath(
        path: Array<string | number>,
        options?: { forWrite?: boolean }
    ): {
        map: Y.Map<unknown>;
        path: Array<string | number>;
        doc: Y.Doc;
        documentId: string;
    } {
        const documentId = this.documentIdForPath(path);
        if (path[0] === 'glyphs' && path.length >= 2) {
            const glyphName = String(path[1]);
            const glyphMap = this._glyphMapForName(glyphName);
            if (!glyphMap && options?.forWrite) {
                // Glyphs are created whole (_applyGlyphSnapshot, or before a
                // commit by _ensureDocumentsForOperations), never by a write
                // into one of their paths.
                throw new Error(
                    `[PatchSyncEngine] Refusing to write ${path.join('.')}: glyph ${glyphName} has no document`
                );
            }
            if (!glyphMap) {
                return {
                    map: this.fontMap,
                    path,
                    doc: this.yDoc,
                    documentId
                };
            }
            return {
                map: glyphMap,
                path: path.slice(2),
                doc: glyphMap.doc as Y.Doc,
                documentId
            };
        }
        if (documentId === FONT_DEPS_DOCUMENT_ID) {
            const depsMap = this.depsDoc.getMap('deps');
            return {
                map: depsMap,
                path: path[0] === 'deps' ? path.slice(1) : path.slice(1),
                doc: this.depsDoc,
                documentId
            };
        }
        if (this.roomLayout && documentId === FONT_FEATURES_DOCUMENT_ID) {
            const doc = this._ensureLayoutDoc(documentId);
            return {
                map: doc.getMap(FEATURES_ROOT_KEY),
                path,
                doc,
                documentId
            };
        }
        if (this.roomLayout && layoutDocumentKind(documentId) === 'catalog') {
            const doc = this._ensureLayoutDoc(documentId);
            return {
                map: doc.getMap(CATALOG_ROOT_KEY),
                path: path.slice(1),
                doc,
                documentId
            };
        }
        if (path[0] === GLYPH_REVISIONS_KEY) {
            return {
                map: this.yDoc.getMap(GLYPH_REVISIONS_KEY),
                path: path.slice(1),
                doc: this.yDoc,
                documentId: FONT_CORE_DOCUMENT_ID
            };
        }
        return {
            map: this.fontMap,
            path,
            doc: this.yDoc,
            documentId
        };
    }
    private _setRoutedYPath(
        path: Array<string | number>,
        value: unknown,
        options?: { insert?: boolean }
    ): void {
        if (
            path[0] === 'glyphs' &&
            path.length === 2 &&
            value &&
            typeof value === 'object'
        ) {
            this._applyGlyphSnapshot(String(path[1]), value);
            return;
        }
        if (path[0] === 'glyphs' && path.length === 2 && value == null) {
            this._removeGlyphDoc(String(path[1]));
            return;
        }
        if (this._layoutSetPath(path, value, options)) return;
        const routed = this._routedYPath(path, { forWrite: true });
        setYPath(routed.map, routed.path, value, options);
    }
    private _deleteRoutedYPath(path: Array<string | number>): void {
        if (path[0] === 'glyphs' && path.length === 2) {
            this._removeGlyphDoc(String(path[1]));
            return;
        }
        if (this._layoutDeletePath(path)) return;
        const routed = this._routedYPath(path);
        if (
            routed.path.length === 1 &&
            layoutDocumentKind(routed.documentId) === 'catalog'
        ) {
            this._deleteLayoutBucketKey(routed.map, String(routed.path[0]));
            return;
        }
        deleteYPath(routed.map, routed.path);
    }
    private _getRoutedYPath(path: Array<string | number>): unknown {
        if (path[0] === 'glyphs' && path.length === 2)
            return this._glyphMapForName(String(path[1])) || undefined;
        const layoutRead = this._layoutGetPath(path);
        if (layoutRead.handled) return layoutRead.value;
        const routed = this._routedYPath(path);
        if (path[0] === 'glyphs' && path.length >= 2 && routed.path === path)
            return undefined;
        return getYPath(routed.map, routed.path);
    }
    getYValue(path: Array<string | number>): unknown {
        return this._getRoutedYPath(path);
    }
    /**
     * Read a drawing Y.Map only when its glyph shard is already awake in
     * `_glyphShards`, so preflight checks never wake dormant glyph shards.
     */
    getAwakeDrawingYValue(glyphName: string, drawingId: string): unknown {
        const glyphId = this._glyphIdByName.get(glyphName);
        if (!glyphId) return undefined;
        const doc = this._liveGlyphDoc(glyphId);
        if (!doc) return undefined;
        return getYPath(doc.getMap('glyph'), ['layers', drawingId]);
    }
    private _pendingDestroyedGlyphIds = new Set<string>();
    /** Collaborator revisions per glyph id (latest or late) awaiting fetch. */
    private _glyphRevisionsAwaitingFetch = new Map<string, Set<string>>();
    /**
     * Bounded per-glyph set of revision tokens already applied to this
     * window's glyph Y.Doc (via live socket or catch-up envelopes).
     * When two collaborators concurrently edit a live-socket glyph, Y.Map LWW
     * on `__sync.revision` keeps only one token; tracking applied revisions
     * here ensures `glyphHasCatchUpRevision` recognizes the losing LWW
     * revision too instead of pinning it in `_glyphRevisionsAwaitingFetch`.
     */
    private static readonly MAX_APPLIED_GLYPH_REVISIONS_PER_GLYPH = 32;
    private _appliedGlyphRevisions = new Map<string, Set<string>>();
    private _recordAppliedGlyphRevision(
        glyphId: string,
        revision: unknown
    ): void {
        if (typeof revision !== 'string' || !revision) return;
        let applied = this._appliedGlyphRevisions.get(glyphId);
        if (!applied) {
            applied = new Set<string>();
            this._appliedGlyphRevisions.set(glyphId, applied);
        }
        if (applied.has(revision)) applied.delete(revision);
        applied.add(revision);
        if (
            applied.size > PatchSyncEngine.MAX_APPLIED_GLYPH_REVISIONS_PER_GLYPH
        ) {
            const oldest = applied.values().next().value;
            if (oldest !== undefined) applied.delete(oldest);
        }
        this._deleteAwaitingGlyphRevision(glyphId, revision);
    }
    private _recordAppliedGlyphRevisionsFromMessages(
        documentId: string,
        collaborationMessages?: CollaborationMessageEnvelope[] | null,
        doc?: Y.Doc | null
    ): void {
        const glyphId = glyphIdFromDocumentId(documentId);
        if (!glyphId) return;
        const recordToken = (token: unknown): void => {
            if (typeof token === 'string' && token)
                this._recordAppliedGlyphRevision(glyphId, token);
        };
        if (collaborationMessages?.length) {
            for (const message of collaborationMessages)
                recordToken(message?.glyphRevision);
        }
        recordToken(
            doc?.getMap(GLYPH_SYNC_MAP_KEY).get(GLYPH_SYNC_REVISION_KEY)
        );
    }
    private _retiredGlyphIdByName = new Map<string, string>();
    private _removeGlyphDoc(glyphName: string): void {
        const glyphId = this._glyphIdByName.get(glyphName);
        if (glyphId) this._rememberRemovedGlyphName(glyphId, glyphName);
        const glyphMap = this._glyphMapForName(glyphName);
        if (glyphMap instanceof Y.Map) {
            for (const key of [...glyphMap.keys()]) glyphMap.delete(key);
        }
        const glyphsMap = this.fontMap.get('glyphs');
        if (glyphsMap instanceof Y.Map && glyphsMap.has(glyphName))
            glyphsMap.delete(glyphName);
        if (!glyphId) return;
        this._setBoundedMapEntry(
            this._retiredGlyphIdByName,
            glyphName,
            glyphId,
            PatchSyncEngine.MAX_RETIRED_OR_RENAMED_GLYPHS
        );
        this._pendingDestroyedGlyphIds.add(glyphId);
        this._glyphRevisionsAwaitingFetch.delete(glyphId);
    }
    private _flushDestroyedGlyphDocs(): void {
        for (const glyphId of this._pendingDestroyedGlyphIds) {
            const glyphName = this._glyphNameById.get(glyphId);
            this._deleteGlyphNameIfOwned(glyphName, glyphId);
            this._forgetGlyphNameForId(glyphId);
        }
        this._pendingDestroyedGlyphIds.clear();
    }
    private _syncGlyphNameIndexToOrder(options?: {
        pairSingleRename?: boolean;
    }): void {
        const remaining = new Set(this._readYGlyphOrderNames());
        const displaced = new Set<string>();
        for (const [glyphName, glyphId] of [...this._glyphIdByName]) {
            if (remaining.has(glyphName)) continue;
            this._glyphIdByName.delete(glyphName);
            if (this._hasHeldGlyphDoc(glyphId)) displaced.add(glyphId);
            else this._forgetGlyphNameForId(glyphId);
        }
        let liveIdByName: Map<string, string> | null = null;
        let dormantIdByName: Map<string, string> | null = null;
        for (const glyphName of remaining) {
            if (this._glyphIdByName.has(glyphName)) continue;
            if (!liveIdByName || !dormantIdByName) {
                liveIdByName = new Map<string, string>();
                dormantIdByName = new Map<string, string>();
                for (const [glyphId, shard] of this._glyphShards) {
                    if (shard.kind === 'live') {
                        const nameValue = shard.doc.getMap('glyph').get('name');
                        if (
                            typeof nameValue === 'string' &&
                            nameValue &&
                            !liveIdByName.has(nameValue)
                        )
                            liveIdByName.set(nameValue, glyphId);
                    } else {
                        const dormantName = this._glyphNameById.get(glyphId);
                        if (dormantName && !dormantIdByName.has(dormantName))
                            dormantIdByName.set(dormantName, glyphId);
                    }
                }
            }
            const liveGlyphId = liveIdByName.get(glyphName);
            if (liveGlyphId !== undefined) {
                this._glyphIdByName.set(glyphName, liveGlyphId);
                this._glyphNameById.set(liveGlyphId, glyphName);
                displaced.delete(liveGlyphId);
                continue;
            }
            const dormantGlyphId = dormantIdByName.get(glyphName);
            if (dormantGlyphId !== undefined) {
                this._glyphIdByName.set(glyphName, dormantGlyphId);
                displaced.delete(dormantGlyphId);
            }
        }
        const openNames = [...remaining].filter(
            (glyphName) => !this._glyphIdByName.has(glyphName)
        );
        if (
            options?.pairSingleRename &&
            displaced.size === 1 &&
            openNames.length === 1
        ) {
            const [displacedId] = displaced;
            this._glyphIdByName.set(openNames[0], displacedId);
            this._glyphNameById.set(displacedId, openNames[0]);
            return;
        }
        for (const glyphId of displaced) {
            const mapped = this._glyphNameById.get(glyphId);
            const activeId = mapped
                ? this._glyphIdByName.get(mapped)
                : undefined;
            if (!mapped || !remaining.has(mapped) || activeId !== glyphId) {
                const docId = glyphDocumentId(glyphId);
                if (!this._hasHeldGlyphDoc(glyphId)) {
                    this._forgetGlyphNameForId(glyphId);
                } else if (
                    this._isTombstonedGlyphDocument(docId) &&
                    !this._isGlyphStillModeledUnderId(glyphId, mapped) &&
                    !this._glyphHasRetainedLocalState(glyphId, mapped) &&
                    !this.hasGlyphCatchUp(docId) &&
                    !this.isDocumentIdBroken(docId)
                ) {
                    const evictedDocId = this._evictGlyphShard(glyphId, mapped);
                    this._workerDocumentUnloadCallback?.([evictedDocId]);
                }
            }
        }
    }
    private _applyGlyphNameRemapsFromEntries(
        entries: ChangeLogEntry[],
        direction: 'undo' | 'redo',
        options?: { skipLandedShardRenames?: boolean }
    ): void {
        const remaps: Array<{ oldName: string; newName: string }> = [];
        for (const entry of entries) {
            for (const rename of normalizeGlyphRenames(entry.glyphRenames)) {
                remaps.push(
                    direction === 'undo'
                        ? {
                              oldName: rename.newName,
                              newName: rename.oldName
                          }
                        : {
                              oldName: rename.oldName,
                              newName: rename.newName
                          }
                );
            }
        }
        if (!remaps.length) return;
        const batchOldNames = new Set(remaps.map((remap) => remap.oldName));
        const pendingRemaps: Array<{ oldName: string; newName: string }> = [];
        const landedGlyphIds = new Set<string>();
        for (const remap of remaps) {
            const alreadyLanded =
                Boolean(options?.skipLandedShardRenames) &&
                this._recentShardRenames.get(remap.oldName) === remap.newName;
            this._recentShardRenames.delete(remap.oldName);
            if (alreadyLanded) {
                const landedId = this._glyphIdByName.get(remap.newName);
                if (landedId) landedGlyphIds.add(landedId);
            } else pendingRemaps.push(remap);
        }
        if (!pendingRemaps.length) return;
        const resolved = pendingRemaps.flatMap((remap) => {
            let glyphId: string | undefined;
            if (options?.skipLandedShardRenames) {
                for (const [id, prevName] of this._blockedShardPreviousName) {
                    if (prevName === remap.oldName && !landedGlyphIds.has(id)) {
                        glyphId = id;
                        this._blockedShardPreviousName.delete(id);
                        break;
                    }
                }
            }
            if (!glyphId) {
                const candidate = this._glyphIdByName.get(remap.oldName);
                if (candidate && !landedGlyphIds.has(candidate))
                    glyphId = candidate;
            }
            if (!glyphId && !batchOldNames.has(remap.newName)) {
                const candidate = this._glyphIdByName.get(remap.newName);
                if (candidate && !landedGlyphIds.has(candidate))
                    glyphId = candidate;
            }
            if (!glyphId) {
                for (const [id, glyphName] of this._glyphNameById) {
                    if (
                        glyphName === remap.oldName &&
                        !landedGlyphIds.has(id)
                    ) {
                        glyphId = id;
                        break;
                    }
                }
            }
            if (!glyphId) return [];
            return [{ ...remap, glyphId }];
        });
        for (const remap of resolved)
            this._deleteGlyphNameIfOwned(remap.oldName, remap.glyphId);
        for (const remap of resolved) {
            this._glyphIdByName.set(remap.newName, remap.glyphId);
            this._glyphNameById.set(remap.glyphId, remap.newName);
        }
    }
    private _emitRawLocalUpdate(
        documentId: string = FONT_CORE_DOCUMENT_ID
    ): void {
        const update = this._takeOutbox(documentId);
        if (isEmptyYjsUpdate(update)) {
            this._lastLocalUpdateLogIndex = this._changeLog.length;
            return;
        }
        this._emitLocalUpdate(
            update,
            this._getNewChangeLogEntriesForLocalUpdate(),
            documentId
        );
    }
    /**
     * Emit one Yjs packet per document, tagged so a multi-glyph commit
     * refreshes the overview once instead of once per glyph.
     */
    private _emitLocalUpdateBatch(
        packets: Array<{
            update: YjsUpdate;
            entries: ChangeLogEntry[];
            documentId: string;
            options?: {
                dependsOn?: string[];
                skipCollaborationLog?: boolean;
            };
        }>
    ): void {
        const count = packets.length;
        const id =
            count > 1 ? `ui-batch:${this._nextUiBatchSerial++}` : undefined;
        const isRenameBatch =
            count > 1 &&
            packets.some((packet) =>
                packet.entries.some(
                    (entry) => normalizeGlyphRenames(entry.glyphRenames).length
                )
            );
        // A multi-document commit hands every packet the same entries. Each
        // packet is described by its own document's entries only: the room
        // caps every description at 64 KiB, and one packet per glyph that
        // each listed the whole commit (add station) could not fit, so the
        // room refused those writes. It also kept every receiver re-reading
        // every glyph once per packet. Rename batches keep the full list:
        // the worker validates those against every renamed shard at once.
        const sharedEntries =
            count > 1 &&
            packets.every((packet) => packet.entries === packets[0].entries)
                ? packets[0].entries
                : null;
        const sharedEmission: SharedLocalEmission | undefined = sharedEntries
            ? (() => {
                  const effective = getEffectiveEmissionEntries(sharedEntries);
                  return {
                      effectiveEntries: effective,
                      entriesByDocument: isRenameBatch
                          ? null
                          : this._splitCommitEntriesByPacket(
                                effective,
                                packets.map((packet) => packet.documentId)
                            )
                  };
              })()
            : undefined;
        let index = 0;
        try {
            for (; index < packets.length; index += 1) {
                const packet = packets[index];
                const renameBatch: WorkerRenameBatchPart | undefined =
                    isRenameBatch
                        ? index === count - 1
                            ? 'last'
                            : 'partial'
                        : undefined;
                this._emitLocalUpdate(
                    packet.update,
                    packet.entries,
                    packet.documentId,
                    {
                        ...packet.options,
                        ...(id
                            ? {
                                  uiBatch: {
                                      id,
                                      index,
                                      count,
                                      ...(sharedEntries
                                          ? { sharedEntries: true }
                                          : {})
                                  }
                              }
                            : {}),
                        ...(renameBatch ? { renameBatch } : {}),
                        ...(sharedEmission ? { sharedEmission } : {})
                    }
                );
            }
        } finally {
            // The packet that threw put itself back; the ones after it were
            // taken from the outbox too and stay queued, in order.
            for (let rest = packets.length - 1; rest > index; rest -= 1) {
                this._requeueUnsent(
                    packets[rest].documentId,
                    packets[rest].update
                );
            }
        }
    }
    /**
     * Splits one commit's entries across its packets by the document each
     * entry lives in. Entries whose document has no packet go with the font
     * core packet (or the first packet), except a glyph's drawing entries:
     * that glyph did not change. Receivers re-read only the paths a packet
     * lists after applying it, so a packet left without entries lists its
     * whole document instead.
     */
    private _splitCommitEntriesByPacket(
        entries: ChangeLogEntry[],
        documentIds: string[]
    ): Map<string, ChangeLogEntry[]> {
        const byDocument = new Map<string, ChangeLogEntry[]>(
            documentIds.map((documentId) => [documentId, []])
        );
        if (!entries.length) return byDocument;
        const fallbackDocumentId = byDocument.has(FONT_CORE_DOCUMENT_ID)
            ? FONT_CORE_DOCUMENT_ID
            : documentIds[0];
        const renames = this._collectGlyphRenamesFromEntries(entries);
        for (const entry of entries) {
            const targetDocIds = this._documentIdsForHistoryEntry(
                entry,
                renames
            );
            let matchedAny = false;
            for (const targetDocId of targetDocIds) {
                const own = byDocument.get(targetDocId);
                if (own) {
                    own.push(entry);
                    matchedAny = true;
                }
            }
            if (matchedAny) continue;
            const documentId = targetDocIds[0] ?? FONT_CORE_DOCUMENT_ID;
            // A glyph document that sent no packet did not change: its
            // drawing entries describe no packet, least of all another
            // document's.
            if (
                documentId.startsWith('glyph:') &&
                this._isGlyphDrawingPath(entry.path)
            )
                continue;
            byDocument.get(fallbackDocumentId)?.push(entry);
        }
        for (const [documentId, own] of byDocument) {
            if (own.length) continue;
            const glyphName = documentId.startsWith('glyph:')
                ? this._glyphNameById.get(documentId.slice('glyph:'.length))
                : undefined;
            byDocument.set(
                documentId,
                glyphName
                    ? [
                          {
                              ...entries[0],
                              path: joinPathWithGlyphSeparator([
                                  'glyphs',
                                  glyphName
                              ]),
                              op: 'set',
                              oldValue: undefined,
                              newValue: undefined,
                              replayOldValue: undefined,
                              replayNewValue: undefined,
                              workerReplayTargets: [],
                              glyphRenames: [],
                              // A whole-glyph re-read, not a drawing edit.
                              undoScope: 'glyph'
                          }
                      ]
                    : // Described whole, never by other documents' paths.
                      [this._wholeDocumentEntry(documentId, 'Document update')]
            );
        }
        return byDocument;
    }
    private _emitLocalUpdate(
        update: YjsUpdate,
        changeLogEntries: ChangeLogEntry[],
        documentId: string = FONT_CORE_DOCUMENT_ID,
        options?: LocalUpdateEmissionOptions
    ): void {
        let handedOff = false;
        try {
            this._describeAndDeliverLocalUpdate(
                update,
                changeLogEntries,
                documentId,
                options,
                () => {
                    handedOff = true;
                }
            );
        } catch (error) {
            // A packet that could not be made leaves its updates queued.
            if (!handedOff) this._requeueUnsent(documentId, update);
            throw error;
        }
    }
    private _describeAndDeliverLocalUpdate(
        update: YjsUpdate,
        changeLogEntries: ChangeLogEntry[],
        documentId: string,
        options: LocalUpdateEmissionOptions | undefined,
        onHandedOff: () => void
    ): void {
        const shared = options?.sharedEmission;
        // Every packet carries an envelope: one without entries would skip
        // the device outbox and the room’s description checks. A document
        // that changed with no entries of its own is described whole.
        const cachedEffective = shared?.effectiveEntries;
        if (
            !(cachedEffective ?? getEffectiveEmissionEntries(changeLogEntries))
                .length &&
            !options?.envelopeEntries?.length &&
            !shared?.entriesByDocument?.get(documentId)?.length
        ) {
            changeLogEntries = [
                this._wholeDocumentEntry(documentId, 'Document update')
            ];
        }
        // Undo/redo may append a coarse control entry for history-stack state,
        // but every emitted Yjs packet must still be observed through the same
        // semantic metadata shape as the original forward edit. Unwrap control
        // rows here so worker/cache/compile/broadcast consumers never need an
        // undo-specific path.
        const emissionEntries =
            cachedEffective ?? getEffectiveEmissionEntries(changeLogEntries);
        // Entries describing this packet alone (multi-document commits);
        // otherwise every packet carries the commit's entries.
        const packetEntries =
            shared?.entriesByDocument?.get(documentId) ?? null;
        // Body reused across packets only when they all carry the same list.
        const reuseBody = shared && !packetEntries ? shared : null;
        const describedEntries = packetEntries ?? emissionEntries;
        const localSequence = this._nextCollaborationMessageSequence++;
        let collaborationMessage: CollaborationMessageEnvelope | null;
        if (reuseBody && reuseBody.envelope !== undefined) {
            collaborationMessage = reuseBody.envelope
                ? { ...reuseBody.envelope, localSequence }
                : null;
        } else {
            collaborationMessage =
                createCollaborationMessageEnvelopeFromChangeLogEntries(
                    options?.envelopeEntries?.length
                        ? options.envelopeEntries
                        : describedEntries,
                    {
                        localSequence,
                        source: 'change-bridge',
                        windowId: this.windowId
                    }
                );
            if (reuseBody) reuseBody.envelope = collaborationMessage;
        }
        if (!collaborationMessage) {
            throw new Error(
                `[PatchSyncEngine] Refusing to send a packet for ${documentId} without a collaboration envelope`
            );
        }
        // Glyph drawings live in their glyph's document. A font-core packet
        // described as a drawing edit carries an edit that went nowhere (or
        // font-core writes described as one); a rename batch alone lists
        // the whole commit on every packet.
        if (
            documentId === FONT_CORE_DOCUMENT_ID &&
            !options?.renameBatch &&
            this._fontHasGlyphDocuments()
        ) {
            const wireEntries = options?.envelopeEntries?.length
                ? options.envelopeEntries
                : describedEntries;
            const drawingEntry = wireEntries.find((entry) =>
                this._isGlyphDrawingPath(entry.path)
            );
            if (drawingEntry) {
                throw new Error(
                    `[PatchSyncEngine] Refusing to send a font-core packet described as the glyph drawing edit ${drawingEntry.path}`
                );
            }
        }
        if (!options?.skipCollaborationLog) {
            let forwardChanges = reuseBody?.forwardChanges;
            if (!forwardChanges) {
                forwardChanges =
                    this._deriveForwardChangesFromChangeLogEntries(
                        describedEntries
                    );
                if (reuseBody) reuseBody.forwardChanges = forwardChanges;
            }
            this._appendCollaborationLogItems([
                this._createCollaborationLogItem(
                    collaborationMessage,
                    update,
                    'local',
                    forwardChanges
                )
            ]);
        }
        const emittedGlyphId = glyphIdFromDocumentId(documentId);
        const glyphRevision = emittedGlyphId
            ? this._pendingGlyphRevisions?.get(emittedGlyphId)
            : undefined;
        if (collaborationMessage && glyphRevision) {
            // The room passes it on to font-core's revision feed once the
            // write is durable.
            collaborationMessage = { ...collaborationMessage, glyphRevision };
        }
        onHandedOff();
        const burstKey = this._currentBurstKey();
        const meta: LocalUpdateMeta = { burstKey };
        const deliver = (includeCloudListeners = true): void => {
            pushCollabIntegrityEvent('emit-local', {
                documentId,
                bytes: update.length,
                hasCollaborationMessage: Boolean(collaborationMessage),
                entries: emissionEntries.length
            });
            for (const cb of this._localUpdateListeners) {
                if (!includeCloudListeners && this._cloudLocalListeners.has(cb))
                    continue;
                cb(
                    update,
                    collaborationMessage,
                    describedEntries,
                    documentId,
                    meta
                );
            }
            if (options?.renameBatch) {
                this._yjsWorkerCallback?.(update, emissionEntries, documentId, {
                    renameBatch: options.renameBatch,
                    origin: 'local'
                });
            } else {
                // Every packet goes to the worker as it comes, in order, so
                // the worker's document history stays complete.
                this._yjsWorkerCallback?.(
                    update,
                    describedEntries,
                    documentId,
                    {
                        origin: 'local',
                        ...(options?.uiBatch
                            ? { uiBatch: options.uiBatch }
                            : {})
                    }
                );
            }
            // This window's UI listeners coalesce a uiBatch; shared-entry bulk
            // batches carry the full commit on every packet, while per-document
            // batches carry each packet's own entries.
            for (const cb of this._committedChangeListeners) {
                cb(emissionEntries, {
                    origin: 'local',
                    update,
                    documentId,
                    ...(options?.uiBatch ? { uiBatch: options.uiBatch } : {})
                });
            }
        };
        const plugin = window.cloudPlugin;
        if (
            typeof plugin?.persistOutgoingCloudUpdate === 'function' &&
            collaborationMessage &&
            // Linked windows have no cloud session; the main window writes
            // the durable row when it relays the edit.
            !window.windowRole?.isLinkedWindow?.() &&
            window.fontManager?.currentFont?.isCloudBacked?.() === true
        ) {
            const holdDecision = this._cloudHold.submit(
                {
                    kind: 'local',
                    burstKey,
                    documentId,
                    update,
                    envelope: collaborationMessage,
                    entries: describedEntries,
                    ...(options?.dependsOn?.length
                        ? { dependsOn: options.dependsOn }
                        : {})
                },
                this._currentCloudCommitId()
            );
            if (holdDecision === 'held') {
                // Every local consumer sees the edit now; the room gets the
                // burst once, merged, when it ends. The device outbox got it
                // when the hold took it (`onHeld`), so a tab closed
                // mid-burst does not lose it.
                deliver(false);
                return;
            }
            // Every listener, the cloud one included, gets the packet now,
            // in commit order: the adapter holds it until its outbox row
            // exists, so the row write never reorders packets. A held
            // linked-window run of this document still taking its queue
            // place goes first, row and packet.
            const envelope = collaborationMessage;
            const gate = this._cloudDeliveryGates.get(documentId);
            this._persistOutgoingInOrder(
                () =>
                    plugin.persistOutgoingCloudUpdate(
                        update,
                        envelope,
                        documentId,
                        options?.dependsOn
                    ),
                update,
                documentId,
                false,
                gate
            );
            if (!gate) {
                deliver();
                return;
            }
            deliver(false);
            const cloudListeners = [...this._cloudLocalListeners];
            this._deliverToCloudInOrder(documentId, () => {
                for (const cb of cloudListeners) {
                    cb(
                        update,
                        collaborationMessage,
                        describedEntries,
                        documentId,
                        meta
                    );
                }
            });
            return;
        }
        deliver();
    }
    /**
     * Write a packet's device outbox row after the rows before it. A storage
     * failure (`CloudWalPersistError`) keeps the row in memory and is only
     * reported; any other failure, or a refusal, stops the document: it is
     * marked broken, so no later edit to it is made or sent.
     */
    private _persistOutgoingInOrder(
        persist: () => Promise<boolean> | boolean,
        update: YjsUpdate,
        documentId: string,
        held: boolean,
        after?: Promise<unknown>,
        onWritten?: () => void
    ): void {
        this._cloudEmitPersistsInFlight += 1;
        this._cloudEmitPersistChain = this._cloudEmitPersistChain
            .then(() => after)
            .then(() => Promise.resolve(persist()))
            .then(
                (ok) => {
                    pushCollabIntegrityEvent('emit-persist', {
                        documentId,
                        bytes: update.length,
                        ok: ok !== false,
                        ...(held ? { held: true } : {})
                    });
                    if (ok === false) {
                        const error = new Error(
                            `The edit to ${documentId} was not written to this device’s outbox`
                        );
                        this._reportCloudPersistFailure(documentId, error);
                        this.markDocumentBroken(documentId, error);
                        return;
                    }
                    onWritten?.();
                },
                (error) => {
                    pushCollabIntegrityEvent('emit-persist', {
                        documentId,
                        bytes: update.length,
                        ok: false,
                        ...(held ? { held: true } : {}),
                        error: String(error)
                    });
                    const failure =
                        error instanceof Error
                            ? error
                            : new Error(String(error));
                    this._reportCloudPersistFailure(documentId, failure);
                    if (failure instanceof CloudWalPersistError) {
                        // CloudLiveSession kept the merged row in WAL memory;
                        // drop any superseded staged burst row now.
                        onWritten?.();
                    } else this.markDocumentBroken(documentId, failure);
                }
            )
            .then(
                () => undefined,
                () => undefined
            )
            .then(() => {
                this._cloudEmitPersistsInFlight -= 1;
            });
    }
    /** True while a local edit is still on its way into the cloud outbox. */
    get hasCloudPersistInFlight(): boolean {
        // A burst the room has not been sent yet is still on its way too.
        return (
            this._cloudEmitPersistsInFlight > 0 ||
            this._cloudHold.hasPending() ||
            this._cloudDeliveryGates.size > 0
        );
    }
    private _reportCloudPersistFailure(
        documentId: string,
        failure: string | Error
    ): void {
        const reason = typeof failure === 'string' ? failure : failure.message;
        console.error(
            `Cloud durability persist failed for ${documentId}: ${reason}; edit is not yet durable`
        );
        const storageFull =
            failure instanceof CloudWalPersistError && failure.quotaExceeded;
        window.dispatchEvent(
            new CustomEvent('cloud-persist-failed', {
                detail: { documentId, reason, storageFull }
            })
        );
    }
    private _documentIdsForHistoryItem(
        item: HistoryStackItem | null | undefined,
        fallbackDocumentId: string
    ): string[] {
        const documentIds = new Set<string>([fallbackDocumentId]);
        const itemRenames = this._collectGlyphRenamesFromEntries(
            item?.entries ?? []
        );
        for (const entry of item?.entries ?? []) {
            if (!entry.path || entry.path === 'font') {
                documentIds.add(FONT_CORE_DOCUMENT_ID);
                continue;
            }
            for (const documentId of this._documentIdsForHistoryEntry(
                entry,
                itemRenames
            ))
                documentIds.add(documentId);
        }
        return [...documentIds];
    }
    /**
     * Every room one history entry writes: its own, plus the buckets a whole
     * kerning map or catalog spreads over (see _extraLayoutDocumentIds), so
     * an undo reaches the same rooms as the edit did.
     */
    private _documentIdsForHistoryEntry(
        entry: ChangeLogEntry,
        renames: GlyphRename[] = []
    ): string[] {
        const primary = this._documentIdForHistoryEntry(entry, renames);
        if (!entry.path || entry.path === 'font') return [primary];
        const extra = this._extraLayoutDocumentIds(
            this._resolveStationPathForHistoryEntry(
                entry,
                this._toYDocPath(this._parseEntryPath(entry.path))
            )
        );
        return extra.length ? [...new Set([primary, ...extra])] : [primary];
    }
    private _captureDocumentBaselines(documentIds: string[]): Set<string> {
        const baselines = new Set<string>();
        for (const documentId of documentIds) {
            if (this._hasDocForId(documentId)) baselines.add(documentId);
        }
        return baselines;
    }
    /**
     * Send what an undo or redo queued: the rooms it was expected to write
     * first, then any other room it reached. A room that changed without an
     * entry of its own (a revision stamp) is described whole, never skipped.
     */
    /**
     * Return true when a `font-core` incremental update only wrote string
     * entries into `glyphRevisions` (cache-neutral for `SHARED_ACTIVE_FONT`, PM-339).
     */
    private _isFontCoreGlyphRevisionsOnlyUpdate(update: YjsUpdate): boolean {
        if (!update || update.byteLength === 0) return false;
        try {
            const inspected = inspectYjsUpdateV1(update);
            if (
                inspected.structCount <= 0 ||
                inspected.deleteRanges.length > 0 ||
                inspected.parentSubs.length === 0
            )
                return false;
            if (
                inspected.parentSubs.length === 1 &&
                inspected.parentSubs[0] === GLYPH_REVISIONS_KEY
            )
                return true;
            let extractedCount = 0;
            for (const sub of inspected.parentSubs) {
                const values = extractRootMapStringValuesV1(
                    update,
                    GLYPH_REVISIONS_KEY,
                    sub
                );
                if (values.length === 0) return false;
                extractedCount += values.length;
            }
            return extractedCount === inspected.structCount;
        } catch {
            return false;
        }
    }
    private _emitCanonicalLocalUpdatesSince(
        baselines: Set<string>,
        abandonedReplay?: {
            historyAction: 'undo' | 'redo';
            targetHistoryItemId: string;
            historyItemId?: string;
        }
    ): void {
        const allEntries = getEffectiveEmissionEntries(
            this._getNewChangeLogEntriesForLocalUpdate()
        );
        const packets: Array<{
            update: YjsUpdate;
            entries: ChangeLogEntry[];
            documentId: string;
        }> = [];
        const historyRenames = this._collectGlyphRenamesFromEntries(allEntries);
        const documentIds = [
            ...new Set([...baselines, ...this._outbox.keys()])
        ];
        for (const documentId of documentIds) {
            const incrementalUpdate = this._takeOutbox(documentId);
            if (isEmptyYjsUpdate(incrementalUpdate)) continue;
            const ownEntries = allEntries.filter((entry) => {
                if (!entry.path || entry.path === 'font')
                    return documentId === FONT_CORE_DOCUMENT_ID;
                return this._documentIdsForHistoryEntry(
                    entry,
                    historyRenames
                ).includes(documentId);
            });
            // An undo that removed or brought back a glyph names it in its
            // own entries even when the name index no longer points at this
            // document: those entries describe the packet.
            const glyphId = glyphIdFromDocumentId(documentId);
            const removedGlyphEntries =
                !ownEntries.length && glyphId
                    ? allEntries.filter((entry) => {
                          const name = this._deriveGlyphNameFromPath(
                              entry.path || ''
                          );
                          return (
                              !!name &&
                              (this._retiredGlyphIdByName.get(name) ===
                                  glyphId ||
                                  this._removedGlyphNameById.get(glyphId) ===
                                      name)
                          );
                      })
                    : [];
            const docEntries = ownEntries.length
                ? ownEntries
                : removedGlyphEntries.length
                  ? removedGlyphEntries
                  : [
                        documentId === FONT_CORE_DOCUMENT_ID &&
                        this._isFontCoreGlyphRevisionsOnlyUpdate(
                            incrementalUpdate
                        )
                            ? this._createSyntheticLogEntry({
                                  historyItemId:
                                      abandonedReplay?.historyItemId ??
                                      this._createHistoryItemId(),
                                  historyAction:
                                      abandonedReplay?.historyAction ??
                                      'change',
                                  targetHistoryItemId:
                                      abandonedReplay?.targetHistoryItemId,
                                  transactionLabel: 'Undo or redo',
                                  path: GLYPH_REVISIONS_KEY
                              })
                            : this._wholeDocumentEntry(
                                  documentId,
                                  'Undo or redo',
                                  abandonedReplay
                              )
                    ];
            packets.push({
                update: incrementalUpdate,
                entries: docEntries,
                documentId
            });
        }
        if (!packets.length) {
            this._lastLocalUpdateLogIndex = this._changeLog.length;
            return;
        }
        this._emitLocalUpdateBatch(packets);
    }
    private _documentIdForUndoTarget(target: {
        glyphName: string | null;
        layerId?: string | null;
    }): string {
        if (target.glyphName)
            return this.documentIdForPath(['glyphs', target.glyphName]);
        return FONT_CORE_DOCUMENT_ID;
    }
    getFontJsonSnapshot(): Record<string, Unsafe> | null {
        return this._docView()!;
    }
    /**
     * Read-only sizes for the Preferences memory breakdown.
     * Does not encode the Y.Doc (that would allocate and move Used).
     */
    getMemoryInspectionSnapshot(): {
        fontJson: Record<string, Unsafe> | null;
        yDocStore: unknown;
        decodedStructs: number;
        dormantGlyphCount: number;
        dormantGlyphBytes: number;
        liveGlyphCount: number;
        changeLog: ChangeLogEntry[];
        collaborationLog: CollaborationLogItem[];
    } {
        let decodedStructs = 0;
        const countDoc = (doc: Y.Doc) => {
            decodedStructs += doc.structCount();
        };
        countDoc(this.yDoc);
        countDoc(this.depsDoc);
        for (const doc of this._layoutDocs.values()) countDoc(doc);
        let dormantGlyphBytes = 0;
        let liveGlyphCount = 0;
        let dormantGlyphCount = 0;
        for (const shard of this._glyphShards.values()) {
            if (shard.kind === 'live') {
                countDoc(shard.doc);
                liveGlyphCount += 1;
            } else {
                dormantGlyphBytes += shard.bytes.byteLength;
                dormantGlyphCount += 1;
            }
        }
        return {
            fontJson: this._docView(),
            yDocStore: null,
            decodedStructs,
            dormantGlyphCount,
            dormantGlyphBytes,
            liveGlyphCount,
            changeLog: this._changeLog,
            collaborationLog: this._collaborationLog
        };
    }
    // ── Lifecycle ────────────────────────────────────────────────
    /**
     * Initialize the Y.Doc from the current babelfont JSON.
     * Call this once after a font is loaded, before steady-state incremental
     * Yjs updates begin.
     */
    initFromJson(fontJson: Record<string, Unsafe>): void {
        this._clearSparseWorkingSet();
        // font-core and deps keep their document objects with new content.
        this._documentCheckpoints = new WeakMap();
        this._documentResidencyTokens.clear();
        this._resetGlyphRevisionTracking();
        this._attachDoc(fontJson);
        this._isSyncing = true;
        // PM-273: When `fontJson` is backed by RustDocStore, avoid materializing
        // the entire font via `doc_to_json` + `JSON.parse`: read only non-glyph
        // top-level keys into `fontMap`, stream glyphs one-by-one via
        // `doc_get_path_json`, and incrementally park excess glyph Y.Docs so M
        // WASM never holds all N live `yrs::Doc`s simultaneously.
        const initDocHandle = getRustDocHandle(fontJson);
        const isRustBackedInit =
            typeof initDocHandle === 'number' && initDocHandle > 0;
        let coreSource: Record<string, Unsafe>;
        let rustGlyphCount = 0;
        if (isRustBackedInit) {
            const backend = getRustDocBackend();
            coreSource = {};
            for (const key of Object.keys(fontJson)) {
                if (key === 'glyphs') continue;
                const raw = backend.doc_get_path_json(
                    initDocHandle,
                    JSON.stringify([key])
                );
                if (raw) coreSource[key] = JSON.parse(raw);
            }
            rustGlyphCount = backend.doc_glyph_count(initDocHandle);
            if (!Array.isArray(coreSource.glyphOrder)) {
                try {
                    const namesJson =
                        backend.doc_glyph_names_json(initDocHandle);
                    coreSource.glyphOrder = namesJson
                        ? (JSON.parse(namesJson) as string[])
                        : [];
                } catch {
                    coreSource.glyphOrder = [];
                }
            }
        } else {
            coreSource = fontJson;
            stampImmutableGlyphIds(coreSource);
            if (catalogFromCoreJson(coreSource))
                applyCloudOwnedData(coreSource);
        }
        this._destroyGlyphDocs();
        this._destroyLayoutDocs();
        this._pushApplyKind(ApplyKind.ManualEmit);
        try {
            this.yDoc.transact(() => {
                this.fontMap.forEach((_v: unknown, k: string) => {
                    this.fontMap.delete(k);
                });
                const layoutMap = this.yDoc.getMap(LAYOUT_MAP_KEY);
                for (const key of [...layoutMap.keys()]) layoutMap.delete(key);
                jsonToCoreFontMap(coreSource, this.fontMap);
            }, USER_EDIT_ORIGIN);
            this._roomLayoutCache = undefined;
            if (isRustBackedInit) {
                const backend = getRustDocBackend();
                const hasDirectRustGlyphFill =
                    typeof backend.yrs_map_fill_glyph_from_doc_store ===
                    'function';
                const glyphsProxy = Array.isArray(fontJson.glyphs)
                    ? (fontJson.glyphs as Array<Record<string, Unsafe>>)
                    : null;
                for (let i = 0; i < rustGlyphCount; i += 1) {
                    let filledDirect = false;
                    if (hasDirectRustGlyphFill) {
                        const doc = new Y.Doc({ gc: true });
                        let filled: { id: string; name: string } | null = null;
                        doc.transact(() => {
                            const glyphMap = doc.getMap('glyph');
                            filled = fillGlyphYMapFromRustDoc(
                                initDocHandle,
                                i,
                                glyphMap
                            );
                            if (
                                filled &&
                                glyphMap.get('layers') === undefined
                            ) {
                                createGlyphDrawingsMap(glyphMap);
                            }
                        }, USER_EDIT_ORIGIN);
                        if (filled) {
                            const { id: glyphId, name } = filled as {
                                id: string;
                                name: string;
                            };
                            const docId = glyphDocumentId(glyphId);
                            this._assertDocumentIdWritable(docId);
                            const existingShard =
                                this._glyphShards.get(glyphId);
                            if (existingShard?.kind === 'live') {
                                existingShard.doc.destroy();
                            }
                            this._setLiveGlyphShard(glyphId, doc);
                            this._allocateResidencyToken(docId);
                            this._bindDocUpdates(doc, docId);
                            this._noteDocumentLoaded(docId);
                            this._stateLoadedDocumentIds.add(docId);
                            this._glyphIdByName.set(name, glyphId);
                            this._glyphNameById.set(glyphId, name);
                            this._retiredGlyphIdByName.delete(name);
                            this._pendingDestroyedGlyphIds.delete(glyphId);
                            filledDirect = true;
                        } else {
                            doc.destroy();
                        }
                    }
                    if (!filledDirect) {
                        const rawGlyph = backend.doc_get_path_json(
                            initDocHandle,
                            `["glyphs",${i}]`
                        );
                        if (!rawGlyph) continue;
                        const glyph = JSON.parse(rawGlyph) as Record<
                            string,
                            Unsafe
                        >;
                        sanitizeGlyphEmptyReferenceComponents(glyph);
                        const hadId = typeof glyph.id === 'string' && glyph.id;
                        const glyphId = ensureImmutableGlyphId(glyph);
                        if (!hadId && glyphsProxy?.[i]) {
                            glyphsProxy[i].id = glyphId;
                        }
                        const name = String(glyph.name || glyphId);
                        this._ensureGlyphDoc(glyphId, name, glyph);
                    }
                    if (
                        this._liveGlyphLruOrder.size >
                        PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
                    ) {
                        this._evictIdleLiveGlyphDocs(
                            PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
                        );
                    }
                }
            } else {
                for (const glyph of listGlyphRecords(coreSource)) {
                    sanitizeGlyphEmptyReferenceComponents(glyph);
                    const glyphId = ensureImmutableGlyphId(glyph);
                    const name = String(glyph.name || glyphId);
                    this._ensureGlyphDoc(glyphId, name, glyph);
                    if (
                        this._liveGlyphLruOrder.size >
                        PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
                    ) {
                        this._evictIdleLiveGlyphDocs(
                            PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
                        );
                    }
                }
            }
        } finally {
            this._popApplyKind();
            this._isSyncing = false;
        }
        // A newly loaded font: no model object of the old one survives it.
        this._withGlyphModelRebuild(
            'rebaseline',
            null,
            () =>
                this._rehydrateEntireFontJsonFromYDoc(
                    isRustBackedInit
                        ? { preserveDormantExisting: true }
                        : undefined
                ),
            { silent: true }
        );
        // The loaded font is the documents’ starting state, not an edit: a
        // cloud asset gets it as the seed of its rooms.
        this._noteWholeStateDelivered(FONT_CORE_DOCUMENT_ID);
        this._noteWholeStateDelivered(FONT_DEPS_DOCUMENT_ID);
        this._stateLoadedDocumentIds.add(FONT_CORE_DOCUMENT_ID);
        this._stateLoadedDocumentIds.add(FONT_DEPS_DOCUMENT_ID);
        for (const glyphId of this._glyphShards.keys())
            this._noteWholeStateDelivered(glyphDocumentId(glyphId));
        // Park excess initial glyph Y.Docs into compact encoded bytes so large
        // fonts do not retain hundreds/thousands of decoded CRDT trees in heap.
        this._evictIdleLiveGlyphDocs(PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS);
    }
    /**
     * Populate `depsDoc` directly from precomputed dependency edges during
     * local sparse open without emitting a user edit packet.
     */
    seedFontDepsFromIndex(deps: FontDepsIndex): void {
        this._pushApplyKind(ApplyKind.ManualEmit);
        this._isSyncing = true;
        try {
            this.depsDoc.transact(() => {
                writeFontDepsYMap(this.depsDoc.getMap('deps'), deps);
            }, SYSTEM_REMOTE_ORIGIN);
        } finally {
            this._isSyncing = false;
            this._popApplyKind();
        }
        this._noteWholeStateDelivered(FONT_DEPS_DOCUMENT_ID);
        this._stateLoadedDocumentIds.add(FONT_DEPS_DOCUMENT_ID);
    }
    /**
     * Hydrate one or more local sparse glyphs fetched from `fontc-worker`'s
     * complete `FONT_CACHE` into `PatchSyncEngine` + `_fontJson`, returning
     * their encoded Yjs shards so the worker binds identical CRDT item IDs.
     */
    /**
     * Lock-free shared-memory hydration: reads local sparse glyphs directly from
     * `SHARED_WORKER_FONT` in shared WASM memory with zero `requestGlyphsJsonBatch`
     * RPCs or JS JSON round-trips. Returns `null` when unavailable (caller falls
     * back to `requestGlyphsJsonBatch` + `hydrateLocalGlyphsFromWorker`).
     */
    private _runLocalGlyphHydration(
        populate: (
            encodedShards: EncodedShard[],
            hydratedNames: string[]
        ) => void,
        patchFromYDocOnFallback = false
    ): EncodedShard[] {
        const encodedShards: EncodedShard[] = [];
        const hydratedNames: string[] = [];
        return this._withGlyphEvictionSuspended(() => {
            this._pushApplyKind(ApplyKind.ManualEmit);
            this._isSyncing = true;
            try {
                populate(encodedShards, hydratedNames);
            } finally {
                this._isSyncing = false;
                this._popApplyKind();
            }
            if (encodedShards.length) {
                this._withGlyphModelRebuild(
                    'hydrate',
                    hydratedNames,
                    patchFromYDocOnFallback && this._docHandle === null
                        ? () => {
                              for (const glyphName of hydratedNames)
                                  this._patchGlyphFromYDoc(glyphName);
                          }
                        : () => {},
                    { silent: true }
                );
            }
            return encodedShards;
        });
    }
    hydrateLocalGlyphsFromSharedWorker(
        pairs: Array<{ glyphId: string; glyphName: string }>
    ): EncodedShard[] | null {
        if (!pairs.length || this._docHandle === null) return null;
        const pending: Array<{ glyphId: string; glyphName: string }> = [];
        for (const { glyphId, glyphName } of pairs) {
            const documentId = glyphDocumentId(glyphId);
            if (
                this._hasHeldGlyphDoc(glyphId) ||
                this._isTombstonedGlyphDocument(documentId)
            )
                continue;
            pending.push({ glyphId, glyphName });
        }
        if (!pending.length) return [];
        const clientIdBase = Math.floor(Math.random() * 0x7fff_0000) + 1;
        const batchResults = hydrateLocalGlyphsFromSharedWorkerInRust(
            this._docHandle,
            pending,
            clientIdBase
        );
        if (batchResults === null) return null;
        return this._runLocalGlyphHydration((encodedShards, hydratedNames) => {
            this._commitRustHydratedGlyphShards(
                pending,
                batchResults,
                encodedShards,
                hydratedNames
            );
        });
    }
    private _commitRustHydratedGlyphShards(
        pending: ReadonlyArray<{ glyphId: string; glyphName: string }>,
        batchResults: ReadonlyArray<{ glyphId: string; bytes: Uint8Array }>,
        encodedShards: EncodedShard[],
        hydratedNames: string[]
    ): void {
        this._docGlyphIndexSource = null;
        const nameById = new Map<string, string>();
        for (const item of pending) nameById.set(item.glyphId, item.glyphName);
        for (const { glyphId, bytes } of batchResults) {
            const glyphName = nameById.get(glyphId) ?? '';
            const documentId = glyphDocumentId(glyphId);
            this._assertDocumentIdWritable(documentId);
            this._glyphShards.set(glyphId, {
                kind: 'dormant',
                bytes,
                checkpointSha256: null,
                syncRevision: null,
                storedName: glyphName || null
            });
            this._verifiedDormantStates.add(bytes);
            this._allocateResidencyToken(documentId);
            this._noteDocumentLoaded(documentId);
            this._glyphIdByName.set(glyphName, glyphId);
            this._glyphNameById.set(glyphId, glyphName);
            this._retiredGlyphIdByName.delete(glyphName);
            this._pendingDestroyedGlyphIds.delete(glyphId);
            this._sparseWorkingGlyphIds.add(glyphId);
            this._noteWholeStateDelivered(documentId);
            this._stateLoadedDocumentIds.add(documentId);
            this._lastEncodedShardBytes.set(documentId, bytes.byteLength);
            encodedShards.push({
                documentId,
                bytes
            });
            hydratedNames.push(glyphName);
        }
    }
    hydrateLocalGlyphsFromWorker(
        items: Array<{
            glyphId: string;
            glyphName: string;
            glyphJson: Record<string, unknown>;
        }>
    ): EncodedShard[] {
        if (!items.length) return [];
        return this._runLocalGlyphHydration((encodedShards, hydratedNames) => {
            const pending: Array<{
                glyphId: string;
                glyphName: string;
                glyphJson: Record<string, unknown>;
            }> = [];
            for (const { glyphId, glyphName, glyphJson } of items) {
                const documentId = glyphDocumentId(glyphId);
                if (
                    this._hasHeldGlyphDoc(glyphId) ||
                    this._isTombstonedGlyphDocument(documentId)
                )
                    continue;
                sanitizeGlyphEmptyReferenceComponents(glyphJson);
                glyphJson.id = glyphId;
                pending.push({ glyphId, glyphName, glyphJson });
            }
            if (pending.length && this._docHandle !== null) {
                const clientIdBase =
                    Math.floor(Math.random() * 0x7fff_0000) + 1;
                const batchResults = hydrateLocalGlyphsBatchInRust(
                    this._docHandle,
                    pending,
                    clientIdBase
                );
                this._commitRustHydratedGlyphShards(
                    pending,
                    batchResults,
                    encodedShards,
                    hydratedNames
                );
            } else {
                for (const { glyphId, glyphName, glyphJson } of pending) {
                    const documentId = glyphDocumentId(glyphId);
                    const doc = this._ensureGlyphDoc(
                        glyphId,
                        glyphName,
                        glyphJson
                    );
                    this._sparseWorkingGlyphIds.add(glyphId);
                    this._noteWholeStateDelivered(documentId);
                    this._stateLoadedDocumentIds.add(documentId);
                    const bytes = Y.encodeStateAsUpdate(doc);
                    this._lastEncodedShardBytes.set(
                        documentId,
                        bytes.byteLength
                    );
                    encodedShards.push({
                        documentId,
                        bytes: bytes.slice()
                    });
                    hydratedNames.push(glyphName);
                }
            }
        }, true);
    }
    /**
     * Set the font JSON reference without populating the Y.Doc.
     * Used by sync (secondary) windows that will receive the Y.Doc
     * state from a peer via applyFullState().
     */
    setFontJson(fontJson: Record<string, Unsafe>): void {
        this._attachDoc(fontJson);
    }
    /** Register a callback for when a remote change modifies local JSON. */
    onRemoteChange(cb: (entries: ChangeLogEntry[]) => void): void {
        this._onRemoteChange = cb;
    }
    onCollaborationLogUpdate(
        cb: (items: CollaborationLogItem[]) => void
    ): () => void {
        this._collaborationLogListeners.add(cb);
        cb(this.getCollaborationLog());
        return () => {
            this._collaborationLogListeners.delete(cb);
        };
    }
    /** Register a callback for local Y.Doc updates (for broadcasting). */
    onLocalUpdate(
        cb: LocalUpdateListener,
        options?: LocalUpdateListenerOptions
    ): void {
        this._localUpdateListeners.add(cb);
        if (options?.cloud) this._cloudLocalListeners.add(cb);
    }
    /** Unregister a callback previously passed to onLocalUpdate. */
    offLocalUpdate(cb: LocalUpdateListener): void {
        this._localUpdateListeners.delete(cb);
        this._cloudLocalListeners.delete(cb);
    }
    // ── Edit bursts ──────────────────────────────────────────────
    /**
     * Run a gesture tick (one key repeat, one arrow-adjusted field step) as
     * part of burst `key`. Transactions that `fn` begins before it returns
     * (its synchronous part) share the burst's history item, and the room
     * gets the burst once, merged, after the gesture pauses. Local consumers
     * (worker, UI, linked windows) still see every tick at once. Work that
     * `fn` awaits afterwards is not part of the burst, so an unrelated edit
     * made meanwhile never joins it.
     *
     * `shareHistory: false` keeps the commits' own history items and holds
     * only the cloud send.
     */
    runInEditBurst<T>(
        key: string,
        fn: () => T,
        options?: { shareHistory?: boolean }
    ): T {
        const burst = this._editBursts.tick(key, options);
        this._ambientBursts.push(burst);
        try {
            return fn();
        } finally {
            const index = this._ambientBursts.lastIndexOf(burst);
            if (index >= 0) this._ambientBursts.splice(index, 1);
        }
    }
    /**
     * A drag or key nudge stages its drawings without committing. Each stage
     * is a tick of a burst that the commit ends: the commit becomes the
     * burst's history item.
     */
    noteLivePreviewTick(drawingIds: string[]): void {
        const ids = [...new Set(drawingIds)].sort();
        if (!ids.length) return;
        const key = `live:${ids.join(',')}`;
        this._editBursts.tick(key, {
            shareHistory: false,
            // A drag may pause; the commit ends the burst, not the idle timer.
            idleMs: APP_SETTINGS.EDIT_BURST_MAX_MS
        });
        this._liveBurstDrawings.set(key, new Set(ids));
    }
    private _finalizeLiveBursts(
        committedDrawingIds: string[],
        historyItemId: string
    ): void {
        const committed = new Set(committedDrawingIds);
        for (const [key, drawingIds] of [...this._liveBurstDrawings]) {
            if (![...drawingIds].some((drawingId) => committed.has(drawingId)))
                continue;
            this._liveBurstDrawings.delete(key);
            const burst = this._editBursts.get(key);
            if (burst) burst.historyItemId = historyItemId;
            void this._editBursts.finalize(key);
        }
    }
    /** The burst a commit made now belongs to, if any. */
    private _currentBurst(): EditBurst | null {
        return (
            (this._tx.kind !== 'idle' ? this._tx.burst : null) ??
            this._ambientBursts[this._ambientBursts.length - 1] ??
            null
        );
    }
    private _currentBurstKey(): string | null {
        return this._currentBurst()?.key ?? null;
    }
    /**
     * Packets of one commit share an id for the cloud rate limit: a commit
     * starts here, and packets emitted without one (font-deps writes)
     * follow the commit before them in the same task.
     */
    private _beginCloudCommit(): void {
        this._cloudCommitSerial += 1;
        this._openCloudCommitWindow();
    }
    private _openCloudCommitWindow(): void {
        if (this._cloudCommitOpen) return;
        this._cloudCommitOpen = true;
        queueMicrotask(() => {
            this._cloudCommitOpen = false;
        });
    }
    private _currentCloudCommitId(): number {
        if (!this._cloudCommitOpen) {
            this._cloudCommitSerial += 1;
            this._openCloudCommitWindow();
        }
        return this._cloudCommitSerial;
    }
    /**
     * A packet another window of this font made, relayed by main to the
     * room. Burst packets and quick series are held and merged exactly like
     * this window's own.
     */
    relayPeerPacketToCloud(
        update: Uint8Array,
        collaborationMessage: CollaborationMessageEnvelope | null | undefined,
        documentId: string | undefined,
        burstKey: string | null | undefined,
        dependsOn?: string[]
    ): void {
        const relayedRevision = collaborationMessage?.glyphRevision;
        const relayedGlyphId = documentId
            ? glyphIdFromDocumentId(documentId)
            : null;
        if (relayedGlyphId && typeof relayedRevision === 'string') {
            // The linked window's edit is in this window's glyph now, with
            // its stamp; record it as the glyph's current revision.
            this.applyGlyphRevisionFeed(
                [{ glyphId: relayedGlyphId, revision: relayedRevision }],
                { hold: false, own: true }
            );
        }
        this._noteOwnGlyphRevision(relayedRevision);
        const relay = (
            relayUpdate: Uint8Array,
            envelope: CollaborationMessageEnvelope | null | undefined,
            relayDocumentId: string | undefined
        ): void => {
            window.cloudPlugin?.relayPeerWindowUpdateToCloud?.(
                relayUpdate,
                envelope ?? null,
                relayDocumentId,
                // Only the packet this call relays carries them; a merged
                // burst gets new ids and is not held.
                relayUpdate === update ? dependsOn : undefined
            );
        };
        const key = burstKey || null;
        if (key) {
            this._editBursts.tick(key, {
                shareHistory: false,
                origin: 'remote',
                historyItemId: collaborationMessage?.metadata?.historyItemId
            });
        }
        if (
            !collaborationMessage ||
            window.fontManager?.currentFont?.isCloudBacked?.() !== true
        ) {
            relay(update, collaborationMessage, documentId);
            return;
        }
        recordCollabTrace('relay-in', [], {
            document: documentId,
            burstKey: key
        });
        const decision = this._cloudHold.submit(
            {
                kind: 'relay',
                burstKey: key,
                documentId: documentId || FONT_CORE_DOCUMENT_ID,
                update,
                envelope: collaborationMessage,
                entries: [],
                ...(dependsOn?.length ? { dependsOn } : {})
            },
            this._currentCloudCommitId()
        );
        recordCollabTrace('relay-hold', [], {
            document: documentId,
            decision
        });
        if (decision === 'passthrough') {
            // Behind a held run of this document still taking its place.
            this._deliverToCloudInOrder(
                documentId || FONT_CORE_DOCUMENT_ID,
                () => relay(update, collaborationMessage, documentId)
            );
        }
        // A held packet was staged in the device outbox by `onHeld`.
    }
    /** Send everything held back to the room now (save, close, undo). */
    async flushPendingCloudSends(): Promise<void> {
        await this._editBursts.finalizeAll();
        this._cloudHold.flushAll();
        await this.waitForPendingCloudCommits();
    }
    /** True while a burst's cloud send is still held. */
    get hasHeldCloudSends(): boolean {
        return this._cloudHold.hasPending();
    }
    /**
     * Held packets already in the device outbox, per run: one row per run
     * of one document's packets of one kind (see `_heldRunKey`), replaced
     * by the merged run so far. A tab that closes (or crashes) mid-burst
     * leaves it there, and the next open sends it like any unsent edit.
     */
    private _stagedHeld = new Map<
        string,
        {
            documentId: string;
            update: Uint8Array;
            envelope: CollaborationMessageEnvelope;
            /** The run's first packet; it names the run with the last one. */
            first: CollaborationMessageEnvelope;
            stagedId: string | null;
            dependsOn?: string[];
            packetCount: number;
            written: Promise<unknown>;
        }
    >();
    /**
     * One envelope for the held packets `first` to `last` of a document.
     * Its id names exactly that stretch: another tab can send the shorter
     * run it found in the device outbox, and the acknowledgement of that
     * must not pass for one of the longer run. An envelope no lossless
     * step fits (EnvelopeTooLargeError) is never dropped or cut down: the
     * document is marked broken and the error is thrown.
     */
    private _mergeHeldEnvelopes(
        envelopes: CollaborationMessageEnvelope[],
        documentId: string,
        isBurst: boolean,
        first = envelopes[0]
    ): CollaborationMessageEnvelope {
        try {
            const last = envelopes[envelopes.length - 1];
            return {
                ...mergeBurstEnvelopes(envelopes, documentId, isBurst),
                transactionId:
                    last.windowId === first.windowId
                        ? first.transactionId
                        : `${first.transactionId}+${last.windowId}`,
                localSequence: last.localSequence
            };
        } catch (error) {
            if (error instanceof EnvelopeTooLargeError)
                this.markDocumentBroken(documentId, error);
            throw error;
        }
    }
    /**
     * The last run of held packets of each document since the last flush.
     * A run is a stretch of one document's held packets of one kind (this
     * window's own, or relayed from a linked window) that no packet of the
     * other kind interrupts. Runs keep one document's packets in arrival
     * order across kinds: a main-window edit made on top of a linked
     * window's held tick must never reach the room before that tick.
     */
    private _heldRunCursor = new Map<
        string,
        { kind: HeldCloudPacket['kind']; index: number }
    >();
    /** Device outbox writes of held packets, chained per document. */
    private _heldStageChains = new Map<string, Promise<unknown>>();
    /** The run key a held packet joins, advancing the document's cursor. */
    private _heldRunKey(
        cursor: Map<string, { kind: HeldCloudPacket['kind']; index: number }>,
        packet: HeldCloudPacket
    ): string {
        const last = cursor.get(packet.documentId);
        const index =
            last && last.kind === packet.kind
                ? last.index
                : last
                  ? last.index + 1
                  : 0;
        cursor.set(packet.documentId, { kind: packet.kind, index });
        return `${packet.kind}\u0000${packet.documentId}\u0000${index}`;
    }
    private _stageHeldCloudPacket(packet: HeldCloudPacket): void {
        this._heldCloudDocumentCounts.set(
            packet.documentId,
            (this._heldCloudDocumentCounts.get(packet.documentId) ?? 0) + 1
        );
        // Every held packet advances the cursor, staged or not, so the runs
        // match the ones the flush finds.
        const groupKey = this._heldRunKey(this._heldRunCursor, packet);
        const plugin = window.cloudPlugin;
        if (
            !packet.envelope ||
            typeof plugin?.stageHeldCloudUpdate !== 'function'
        )
            return;
        const previous = this._stagedHeld.get(groupKey);
        const update = previous
            ? Y.mergeUpdates([previous.update, packet.update])
            : packet.update;
        const envelope = previous
            ? this._mergeHeldEnvelopes(
                  [previous.envelope, packet.envelope],
                  packet.documentId,
                  true,
                  previous.first
              )
            : packet.envelope;
        const stagedId = collaborationMessageKey(envelope);
        const mergedDependsOn = [
            ...new Set([
                ...(previous?.dependsOn ?? []),
                ...(packet.dependsOn ?? [])
            ])
        ];
        const stagedDependsOn = mergedDependsOn.length
            ? mergedDependsOn
            : undefined;
        const replaced =
            previous?.stagedId && previous.stagedId !== stagedId
                ? previous.stagedId
                : null;
        // One chain per document, across kinds: the rows land (and get
        // their creation time) in arrival order. Also wait on any earlier
        // passthrough persist (`_cloudEmitPersistChain`) or delivery gate so
        // a held packet can never overtake an earlier passthrough packet into
        // `wal.append()` and invert WAL `seq` order on reload (CT-28).
        const priorStage =
            this._heldStageChains.get(packet.documentId) ?? previous?.written;
        const priorGate = this._cloudDeliveryGates.get(packet.documentId);
        const predecessors = [
            this._cloudEmitPersistChain,
            priorStage,
            priorGate
        ].filter((p): p is Promise<unknown> => Boolean(p));
        const chained =
            predecessors.length === 1
                ? predecessors[0]
                : Promise.all(predecessors);
        const written = chained
            .then(() =>
                plugin.stageHeldCloudUpdate?.(
                    update,
                    envelope,
                    packet.documentId,
                    replaced,
                    stagedDependsOn
                )
            )
            .catch((error: unknown) => {
                // Storage trouble keeps the row in memory and is only
                // reported; any other failure means the held edit can't be
                // kept, so the document stops rather than losing it.
                if (error instanceof CloudWalPersistError) {
                    console.warn(
                        'Could not keep a held edit on this device',
                        error
                    );
                    return;
                }
                this.markDocumentBroken(
                    packet.documentId,
                    error instanceof Error ? error : new Error(String(error))
                );
            });
        this._stagedHeld.set(groupKey, {
            documentId: packet.documentId,
            update,
            envelope,
            first: previous?.first ?? packet.envelope,
            stagedId,
            ...(stagedDependsOn ? { dependsOn: stagedDependsOn } : {}),
            packetCount: (previous?.packetCount ?? 0) + 1,
            written
        });
        this._heldStageChains.set(packet.documentId, written);
        void written.then(() => {
            if (this._heldStageChains.get(packet.documentId) === written)
                this._heldStageChains.delete(packet.documentId);
        });
    }
    /**
     * The staged row of a held group being flushed: `written` settles once
     * its outbox writes are done; `release` drops the row after the merged
     * row is written, unless the merged row replaced it (same id).
     */
    private _takeStagedHeldGroup(
        groupKey: string,
        finalEnvelope: CollaborationMessageEnvelope | null
    ): {
        written: Promise<unknown>;
        release: () => void;
        update?: Uint8Array;
        packetCount?: number;
    } {
        const staged = this._stagedHeld.get(groupKey);
        this._stagedHeld.delete(groupKey);
        if (!staged) return { written: Promise.resolve(), release: () => {} };
        const finalId = finalEnvelope
            ? collaborationMessageKey(finalEnvelope)
            : null;
        return {
            written: staged.written,
            update: staged.update,
            packetCount: staged.packetCount,
            release: () => {
                if (staged.stagedId && staged.stagedId !== finalId) {
                    void Promise.resolve(
                        window.cloudPlugin?.dropStagedCloudUpdate?.(
                            staged.documentId,
                            staged.stagedId
                        )
                    ).catch(() => {});
                }
            }
        };
    }
    private _flushHeldCloudPackets(packets: HeldCloudPacket[]): void {
        for (const packet of packets) {
            const count =
                (this._heldCloudDocumentCounts.get(packet.documentId) ?? 0) - 1;
            if (count > 0)
                this._heldCloudDocumentCounts.set(packet.documentId, count);
            else this._heldCloudDocumentCounts.delete(packet.documentId);
        }
        // Staging starts over with the next held packet.
        this._heldRunCursor.clear();
        // Runs, not kinds: one document's relayed and own packets keep
        // their arrival order (see `_heldRunCursor`).
        const cursor = new Map<
            string,
            { kind: HeldCloudPacket['kind']; index: number }
        >();
        const groups = new Map<string, HeldCloudPacket[]>();
        for (const packet of packets) {
            const groupKey = this._heldRunKey(cursor, packet);
            const group = groups.get(groupKey);
            if (group) group.push(packet);
            else groups.set(groupKey, [packet]);
        }
        // Glyph rows first: the core revision row depends on them. The sort
        // is stable, so each document's runs stay in arrival order.
        const ordered = [...groups.entries()].sort(
            ([, left], [, right]) =>
                Number(!left[0].documentId.startsWith('glyph:')) -
                Number(!right[0].documentId.startsWith('glyph:'))
        );
        const dependsOn: string[] = [];
        for (const [groupKey, group] of ordered) {
            const documentId = group[0].documentId;
            const envelopes = group
                .map((packet) => packet.envelope)
                .filter(
                    (envelope): envelope is CollaborationMessageEnvelope =>
                        !!envelope
                );
            const envelope =
                envelopes.length > 1
                    ? this._mergeHeldEnvelopes(
                          envelopes,
                          documentId,
                          group.every((packet) => packet.burstKey)
                      )
                    : (envelopes[0] ?? null);
            const staged = this._takeStagedHeldGroup(groupKey, envelope);
            const update =
                group.length === 1
                    ? group[0].update
                    : staged.update && staged.packetCount === group.length
                      ? staged.update
                      : Y.mergeUpdates(group.map((packet) => packet.update));
            const isGlyphDocument = documentId.startsWith('glyph:');
            const explicitDependsOn = group.flatMap(
                (packet) => packet.dependsOn ?? []
            );
            const packetDependsOn = isGlyphDocument
                ? explicitDependsOn.length > 0
                    ? [...new Set(explicitDependsOn)]
                    : undefined
                : [...new Set([...dependsOn, ...explicitDependsOn])];
            if (group[0].kind === 'relay') {
                recordCollabTrace('relay-flush', [], {
                    document: documentId,
                    packets: group.length
                });
                // The relay takes its queue place once its staged row is
                // written; the document's later packets wait for that. The
                // staged row is dropped only once the relayed row is durable
                // on this device; otherwise it stays and is sent again.
                this._deliverToCloudInOrder(
                    documentId,
                    () => {
                        this._releaseStagedAfterRelay(
                            window.cloudPlugin?.relayPeerWindowUpdateToCloud?.(
                                update,
                                envelope,
                                documentId,
                                packetDependsOn
                            ),
                            staged,
                            documentId
                        );
                    },
                    staged.written
                );
                if (envelope && isGlyphDocument)
                    dependsOn.push(collaborationMessageKey(envelope));
                continue;
            }
            const entries = group.flatMap((packet) => packet.entries);
            this._persistAndDeliverToCloud(
                update,
                envelope,
                documentId,
                entries,
                packetDependsOn,
                staged
            );
            if (envelope && isGlyphDocument)
                dependsOn.push(collaborationMessageKey(envelope));
        }
    }
    /**
     * Drop a held run's staged row once its relayed row is durable. A relay
     * that settles false (or no relay at all) keeps the staged row, so the
     * edit is still on this device and goes out again on the next open.
     */
    private _releaseStagedAfterRelay(
        durable: Promise<boolean> | boolean | undefined,
        staged: { release: () => void },
        documentId: string
    ): void {
        void Promise.resolve(durable).then(
            (ok) => {
                if (ok === true) {
                    staged.release();
                    return;
                }
                recordCollabTrace('relay-staged-kept', [], {
                    document: documentId,
                    reason: ok === false ? 'not-durable' : 'no-relay'
                });
            },
            (error: unknown) => {
                recordCollabTrace('relay-staged-kept', [], {
                    document: documentId,
                    reason: 'relay-rejected',
                    error:
                        error instanceof Error ? error.message : String(error)
                });
            }
        );
    }
    /**
     * Deliver one of `documentId`'s cloud packets in order: now when nothing
     * of that document waits, otherwise behind what waits. `waitFor` holds
     * this delivery (and everything of the document behind it) until it
     * settles.
     */
    private _deliverToCloudInOrder(
        documentId: string,
        deliver: () => void,
        waitFor?: Promise<unknown>
    ): void {
        const gate = this._cloudDeliveryGates.get(documentId);
        if (!gate && !waitFor) {
            deliver();
            return;
        }
        const next: Promise<void> = (gate ?? Promise.resolve())
            .then(() => waitFor)
            .then(() => deliver())
            .catch((error: unknown) => {
                console.error(
                    `Cloud delivery of a held packet of ${documentId} failed:`,
                    error
                );
            })
            .then(() => {
                if (this._cloudDeliveryGates.get(documentId) === next)
                    this._cloudDeliveryGates.delete(documentId);
            });
        this._cloudDeliveryGates.set(documentId, next);
    }
    /** Hand the packet to the cloud listeners and queue its outbox row. */
    private _persistAndDeliverToCloud(
        update: YjsUpdate,
        envelope: CollaborationMessageEnvelope | null,
        documentId: string,
        entries: ChangeLogEntry[],
        dependsOn?: string[],
        staged?: { written: Promise<unknown>; release: () => void }
    ): void {
        const plugin = window.cloudPlugin;
        const meta: LocalUpdateMeta = { burstKey: null };
        // Taken now: a bridge replaced before the outbox write finishes has
        // already dropped its listeners, and the packet must still go out.
        const cloudListeners = [...this._cloudLocalListeners];
        const deliverToCloud = (): void => {
            // Revision rows travel the same way: the core socket takes them
            // from this hook, as it does every other core packet.
            for (const cb of cloudListeners)
                cb(update, envelope, entries, documentId, meta);
        };
        if (typeof plugin?.persistOutgoingCloudUpdate !== 'function') {
            deliverToCloud();
            return;
        }
        // The burst's outbox row is written first, so the merged row is the
        // one that stays. The cloud listeners get the packet now, in order;
        // the adapter holds it until its row exists. A relayed run of this
        // document ahead of it takes its place (and starts its row) first.
        const gate = this._cloudDeliveryGates.get(documentId);
        this._persistOutgoingInOrder(
            () =>
                plugin.persistOutgoingCloudUpdate(
                    update,
                    envelope,
                    documentId,
                    dependsOn
                ),
            update,
            documentId,
            true,
            gate ? Promise.all([gate, staged?.written]) : staged?.written,
            () => staged?.release()
        );
        this._deliverToCloudInOrder(documentId, deliverToCloud);
    }
    /**
     * Wait until pending cloud outbox persists and ordered cloud delivery gates
     * queued by this engine have settled.
     */
    async waitForPendingCloudCommits(): Promise<void> {
        for (let pass = 0; pass < 16; pass += 1) {
            const persistChain = this._cloudEmitPersistChain;
            const gates = [...this._cloudDeliveryGates.values()];
            await Promise.all(gates);
            await persistChain;
            if (
                this._cloudEmitPersistChain === persistChain &&
                this._cloudDeliveryGates.size === 0
            )
                return;
        }
    }
    /** Register a callback for committed local and remote changes. */
    onCommittedChange(cb: CommittedChangeListener): () => void {
        this._committedChangeListeners.add(cb);
        return () => {
            this._committedChangeListeners.delete(cb);
        };
    }
    /**
     * Register a callback that runs synchronously before the engine
     * replaces model glyph or drawing data with the documents' state (a
     * remote update, catch-up, checkpoint, snapshot, rebaseline, hydrate,
     * unload, or a read-back after a refused or empty commit). An editor
     * commits an edit it still holds here, so the replacement does not
     * leave it on a detached object. It does not run inside a commit or a
     * remote apply, where a commit cannot be made; the rebuilt event still
     * fires. A listener that throws stops the replacement. Returns the
     * unsubscribe function.
     */
    onBeforeGlyphModelRebuild(
        listener: BeforeGlyphModelRebuildListener
    ): () => void {
        this._beforeGlyphModelRebuildListeners.add(listener);
        return () => {
            this._beforeGlyphModelRebuildListeners.delete(listener);
        };
    }
    /**
     * Register a callback for model glyph or drawing data the engine
     * replaced with the documents' state. An editor re-resolves the
     * drawings it holds. Returns the unsubscribe function.
     */
    onGlyphModelRebuilt(listener: GlyphModelRebuiltListener): () => void {
        this._glyphModelRebuiltListeners.add(listener);
        return () => {
            this._glyphModelRebuiltListeners.delete(listener);
        };
    }
    /**
     * Register a callback for an undo or redo that was refused before any
     * write, or failed and was rolled back. Linked windows learn of it
     * through this. Returns the unsubscribe function.
     */
    onHistoryReplayProblem(listener: HistoryReplayProblemListener): () => void {
        this._historyReplayProblemListeners.add(listener);
        return () => {
            this._historyReplayProblemListeners.delete(listener);
        };
    }
    private _announceHistoryReplayProblem(problem: HistoryReplayProblem): void {
        const { kind, ...detail } = problem;
        window.dispatchEvent(
            new CustomEvent(
                kind === 'blocked'
                    ? 'history-replay-blocked'
                    : 'history-replay-failed',
                { detail }
            )
        );
        for (const listener of [...this._historyReplayProblemListeners]) {
            try {
                listener(problem);
            } catch (error) {
                console.error(
                    'A history replay problem listener failed',
                    error
                );
            }
        }
    }
    /**
     * Run `replace`, which overwrites model glyph or drawing data with the
     * documents' state, inside a rebuild scope. The outermost reported
     * scope runs the before-rebuild listeners first (when a commit can be
     * made) and reports every glyph it replaced once it ends. A silent
     * scope (a commit reading back what it just wrote) reports nothing.
     */
    private _withGlyphModelRebuild<T>(
        cause: GlyphModelRebuildCause,
        glyphsHint: string[] | null,
        replace: () => T,
        options?: { silent?: boolean; runBeforeListeners?: boolean }
    ): T {
        const silent = options?.silent === true;
        const outer = this._glyphModelRebuildScopes.length === 0;
        if (
            outer &&
            !silent &&
            options?.runBeforeListeners !== false &&
            (glyphsHint === null || glyphsHint.length > 0)
        ) {
            this._runBeforeGlyphModelRebuild({
                glyphs: glyphsHint ? [...new Set(glyphsHint)] : null,
                cause
            });
        }
        const scope: GlyphModelRebuildScope = {
            cause,
            silent,
            glyphs: new Set(),
            all: false
        };
        this._glyphModelRebuildScopes.push(scope);
        let result: T;
        try {
            result = replace();
        } catch (error) {
            this._glyphModelRebuildScopes.pop();
            // Still report what was replaced before it failed, but never
            // let a listener's error take the place of this one.
            try {
                this._closeGlyphModelRebuildScope(scope);
            } catch (listenerError) {
                console.error(
                    'A model rebuild listener failed after a failed rebuild',
                    listenerError
                );
            }
            throw error;
        }
        this._glyphModelRebuildScopes.pop();
        this._closeGlyphModelRebuildScope(scope);
        return result;
    }
    private _runBeforeGlyphModelRebuild(event: GlyphModelRebuildEvent): void {
        if (
            !this._beforeGlyphModelRebuildListeners.size ||
            this._runningBeforeGlyphModelRebuild ||
            this._isApplyingRemote ||
            this._tx.kind === 'open' ||
            this._commitDepth > 0 ||
            this._suppressRecording ||
            this._isSyncing
        )
            return;
        this._runningBeforeGlyphModelRebuild = true;
        try {
            for (const listener of [...this._beforeGlyphModelRebuildListeners])
                listener(event);
        } finally {
            this._runningBeforeGlyphModelRebuild = false;
        }
    }
    /** Drop or incrementally update cached component & metrics-key dependency graphs on the active Font model. */
    private _invalidateFontModelCaches(
        glyphNames?: readonly string[] | null
    ): void {
        if (Array.isArray(glyphNames) && glyphNames.length === 0) return;
        const globalObj = globalThis as {
            fontManager?: {
                currentFont?: {
                    fontModel?: {
                        invalidateReverseComponentIndex?: () => void;
                        invalidateReverseComponentIndexForGlyphs?: (
                            glyphNames: readonly string[]
                        ) => void;
                    };
                };
            };
            currentFontModel?: {
                invalidateReverseComponentIndex?: () => void;
                invalidateReverseComponentIndexForGlyphs?: (
                    glyphNames: readonly string[]
                ) => void;
            };
        };
        const fontModel =
            globalObj.fontManager?.currentFont?.fontModel ??
            globalObj.currentFontModel;
        if (
            glyphNames &&
            glyphNames.length > 0 &&
            typeof fontModel?.invalidateReverseComponentIndexForGlyphs ===
                'function'
        )
            fontModel.invalidateReverseComponentIndexForGlyphs(glyphNames);
        else fontModel?.invalidateReverseComponentIndex?.();
    }
    /** Hand a finished scope's glyphs to its parent, or report them. */
    private _closeGlyphModelRebuildScope(scope: GlyphModelRebuildScope): void {
        if (scope.silent) {
            if (
                this._glyphModelRebuildScopes.length === 0 &&
                (scope.all || scope.glyphs.size > 0)
            ) {
                // Silent scopes (sparse hydration, read-back) still mutate
                // the Rust doc in place and must update derived model caches.
                this._invalidateFontModelCaches(
                    scope.all ? null : [...scope.glyphs]
                );
            }
            return;
        }
        if (!scope.all && !scope.glyphs.size) return;
        const parent =
            this._glyphModelRebuildScopes[
                this._glyphModelRebuildScopes.length - 1
            ];
        if (parent) {
            if (!parent.silent) {
                parent.all ||= scope.all;
                for (const glyphName of scope.glyphs)
                    parent.glyphs.add(glyphName);
            }
            return;
        }
        this._reportGlyphModelRebuilt({
            glyphs: scope.all ? null : [...scope.glyphs],
            cause: scope.cause
        });
    }
    /**
     * Note model data replaced from the documents: `null` for every glyph.
     * Outside any scope it is reported at once as a read-back.
     */
    private _noteGlyphModelRebuilt(glyphNames: string[] | null): void {
        const scope =
            this._glyphModelRebuildScopes[
                this._glyphModelRebuildScopes.length - 1
            ];
        if (!scope) {
            if (glyphNames === null || glyphNames.length) {
                this._reportGlyphModelRebuilt({
                    glyphs: glyphNames ? [...new Set(glyphNames)] : null,
                    cause: 'read-back'
                });
            }
            return;
        }
        if (scope.silent) return;
        if (glyphNames === null) {
            scope.all = true;
            return;
        }
        for (const glyphName of glyphNames) scope.glyphs.add(glyphName);
    }
    private _reportGlyphModelRebuilt(event: GlyphModelRebuildEvent): void {
        // Granular Y.Doc rebuilds (_patchGlyphFromYDoc, _patchDrawingFromYDoc,
        // _syncAllGlyphsFromYDoc) mutate `_fontJson` in place without going
        // through Font's mutator methods. Drop cached component and metrics-key
        // dependency graphs so subsequent local/cascade recompositions see
        // remote metrics-key, component, or glyph-set changes.
        this._invalidateFontModelCaches(event.glyphs);
        recordCollabTrace('model-glyph-rebuilt', event.glyphs ?? [], {
            glyphs: event.glyphs ?? 'all',
            cause: event.cause
        });
        const errors: unknown[] = [];
        for (const listener of [...this._glyphModelRebuiltListeners]) {
            try {
                listener(event);
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length) {
            for (const error of errors.slice(1))
                console.error('A model rebuild listener failed', error);
            throw errors[0];
        }
    }
    /** Glyph names a remote packet or catch-up for `documentId` may replace. */
    private _glyphNamesForRebuildHint(
        documentId: string | undefined,
        entries: ChangeLogEntry[] | undefined
    ): string[] | null {
        const names = new Set<string>();
        const glyphId = documentId ? glyphIdFromDocumentId(documentId) : null;
        if (glyphId) {
            const name = this._glyphNameById.get(glyphId);
            if (name) names.add(name);
        }
        for (const entry of entries ?? []) {
            // A rename or a new glyph order re-reads every glyph
            // (_reconcileGlyphDocsAfterRemoteEntries), not only the named.
            if (
                normalizeGlyphRenames(entry.glyphRenames).length ||
                getPathSegments(String(entry.path || ''))[0] === 'glyphOrder'
            )
                return null;
            const name = this._deriveGlyphNameFromPath(entry.path || '');
            if (name) names.add(name);
            for (const target of entry.workerReplayTargets ?? [])
                names.add(target.glyphName);
        }
        // Font-core may rename or reorder any glyph; a glyph document named
        // nothing yet may become any name.
        if (!names.size) return null;
        return [...names];
    }
    /**
     * Register a callback for glyph and layout documents that become loaded
     * here (created from a complete state, a snapshot, a hydrate or a
     * residency change). It runs once the operation that created the
     * document has finished filling it. Returns the unsubscribe function.
     */
    onDocumentLoaded(listener: DocumentLoadedListener): () => void {
        this._documentLoadedListeners.add(listener);
        return () => {
            this._documentLoadedListeners.delete(listener);
        };
    }
    /**
     * Record that `documentId` is now held here. Listeners and the
     * linked-window relay hear of it after the current operation, so held
     * deltas never apply into a document that is still being filled, nor
     * re-enter an apply.
     */
    private _noteDocumentLoaded(documentId: string): void {
        this._documentsLoadedPendingNotice.add(documentId);
        if (this._documentLoadedNoticeScheduled) return;
        this._documentLoadedNoticeScheduled = true;
        queueMicrotask(() => this._announceLoadedDocuments());
    }
    private _announceLoadedDocuments(): void {
        this._documentLoadedNoticeScheduled = false;
        const documentIds = [...this._documentsLoadedPendingNotice].filter(
            (documentId) => this._hasDocForId(documentId)
        );
        this._documentsLoadedPendingNotice.clear();
        if (this._destroyed || !documentIds.length) return;
        const errors: unknown[] = [];
        for (const documentId of documentIds) {
            for (const listener of [...this._documentLoadedListeners]) {
                try {
                    listener(documentId);
                } catch (error) {
                    errors.push(error);
                }
            }
        }
        try {
            window.windowSync?.drainDeltasHeldUntilLoaded?.();
        } catch (error) {
            errors.push(error);
        }
        if (errors.length) {
            for (const error of errors.slice(1)) {
                console.error(
                    'A listener failed after a document was loaded',
                    error
                );
            }
            throw errors[0];
        }
    }
    /** Unregister a callback previously passed to onCommittedChange. */
    offCommittedChange(cb: CommittedChangeListener): void {
        this._committedChangeListeners.delete(cb);
    }
    /** Register a callback to mark the font as dirty. */
    onDirty(cb: () => void): void {
        this._onDirty = cb;
    }
    /** Register a callback for after _syncJsonFromYDoc (undo/redo/remote). */
    onAfterSync(
        cb: (options?: {
            drawingScoped?: boolean;
            syncedEntries?: ChangeLogEntry[];
            catalogMutatedGlyphs?: boolean;
            skipFontModelRebuild?: boolean;
        }) => void
    ): void {
        this._onAfterSync = cb;
    }
    /**
     * Coalesce Font.fromData / compile-context resets across a burst of
     * glyph-shard catch-ups (sparse typing hydrate).
     */
    beginDeferredAfterSync(): void {
        this._afterSyncDeferDepth += 1;
    }
    endDeferredAfterSync(): void {
        this._afterSyncDeferDepth = Math.max(0, this._afterSyncDeferDepth - 1);
        if (this._afterSyncDeferDepth === 0 && this._afterSyncSkipped) {
            this._afterSyncSkipped = false;
            try {
                this._runAfterSyncRebuild('deferred-after-sync');
            } catch (error) {
                // A before-listener could not write the editor's pending
                // edit, so the model was not rebuilt over it. It stays due
                // (the next deferred run does it); this runs in a catch-up's
                // `finally`, where a throw would hide the catch-up's result.
                this._afterSyncSkipped = true;
                recordCollabTrace('model-rebuild-deferred-kept', [], {
                    cause: 'deferred-after-sync',
                    error:
                        error instanceof Error ? error.message : String(error)
                });
                console.error(
                    'The font model was not rebuilt after a catch-up: a pending edit could not be written first',
                    error
                );
            }
        }
    }
    /**
     * Run the after-sync hook, which rebuilds the whole font model from the
     * patched font data, as a model rebuild of every glyph. A deferred one
     * runs after an async catch-up or hydrate (a reconnect), when the editor
     * may hold an edit made while it ran: the before-listeners let it write
     * that edit first, and the rebuild is reported and traced.
     */
    private _runAfterSyncRebuild(
        cause: GlyphModelRebuildCause,
        syncedEntries?: ChangeLogEntry[],
        catalogMutatedGlyphs?: boolean
    ): void {
        if (!this._onAfterSync) return;
        this._withGlyphModelRebuild(cause, null, () => {
            this._onAfterSync?.(
                syncedEntries
                    ? {
                          syncedEntries,
                          ...(catalogMutatedGlyphs
                              ? { catalogMutatedGlyphs: true }
                              : undefined)
                      }
                    : undefined
            );
            this._noteGlyphModelRebuilt(null);
        });
    }
    private _remoteWorkerBatchSeq = 0;
    private _remoteAfterSyncBatch: {
        pending: boolean;
        entries: ChangeLogEntry[];
        catalogMutatedGlyphs: boolean;
        workerCallbacks: Array<{
            update: YjsUpdate;
            entries: ChangeLogEntry[];
            documentId: string | undefined;
        }>;
    } | null = null;
    /**
     * Apply several remote updates in one synchronous batch (a linked-window
     * BroadcastChannel flush) with one after-sync model rebuild at the end.
     * Unlike `beginDeferredAfterSync` / `endDeferredAfterSync`, this never
     * spans an await, so it cannot hold back a cloud packet that lands during
     * an async catch-up.
     */
    runWithBatchedRemoteAfterSync(fn: () => void): void {
        if (this._remoteAfterSyncBatch) {
            fn();
            return;
        }
        const batch: {
            pending: boolean;
            entries: ChangeLogEntry[];
            catalogMutatedGlyphs: boolean;
            workerCallbacks: Array<{
                update: YjsUpdate;
                entries: ChangeLogEntry[];
                documentId: string | undefined;
            }>;
        } = {
            pending: false,
            entries: [],
            catalogMutatedGlyphs: false,
            workerCallbacks: []
        };
        this._remoteAfterSyncBatch = batch;
        // A linked window's commit arrives here as one packet per document;
        // main projects the catalog and font-deps for it once, not per packet.
        // Also defer `_emitAfterSync` across the whole batch so catch-up
        // batches rebuild the Font model once instead of once per glyph.
        const skippedBefore = this._afterSyncSkipped;
        this._catalogDeferDepth += 1;
        this.beginDeferredAfterSync();
        this._afterSyncSkipped = false;
        try {
            fn();
        } finally {
            this._releaseCatalogDefer();
            this._remoteAfterSyncBatch = null;
            // CT-154: Flush queued remote worker callbacks in exact order,
            // attaching a synthetic `uiBatch` when multiple callbacks were
            // queued so shared-memory unified mode coalesces them into one
            // worker sync while non-unified mode delivers each shard intact.
            if (batch.workerCallbacks.length > 0 && this._yjsWorkerCallback) {
                const count = batch.workerCallbacks.length;
                const batchId =
                    count > 1
                        ? `remote-batch-${++this._remoteWorkerBatchSeq}`
                        : null;
                for (let idx = 0; idx < count; idx += 1) {
                    const item = batch.workerCallbacks[idx];
                    this._yjsWorkerCallback(
                        item.update,
                        item.entries,
                        item.documentId,
                        batchId
                            ? {
                                  origin: 'remote',
                                  uiBatch: { id: batchId, index: idx, count }
                              }
                            : { origin: 'remote' }
                    );
                }
            }
            if (batch.pending) {
                const skippedDuringBatch = this._afterSyncSkipped;
                this._afterSyncDeferDepth = Math.max(
                    0,
                    this._afterSyncDeferDepth - 1
                );
                this._afterSyncSkipped =
                    this._afterSyncDeferDepth > 0 ? skippedBefore : false;
                if (skippedDuringBatch) {
                    this._runAfterSyncRebuild('remote-update');
                } else if (batch.catalogMutatedGlyphs) {
                    this._runAfterSyncRebuild(
                        'remote-update',
                        batch.entries,
                        true
                    );
                } else {
                    this._runAfterSyncRebuild('remote-update', batch.entries);
                }
            } else {
                this._afterSyncSkipped =
                    skippedBefore || this._afterSyncSkipped;
                this.endDeferredAfterSync();
            }
        }
    }
    /** End one catalog-defer window; the last one writes what was queued. */
    private _releaseCatalogDefer(): void {
        this._catalogDeferDepth = Math.max(0, this._catalogDeferDepth - 1);
        if (this._catalogDeferDepth !== 0) return;
        const owners = [...this._deferredCatalogOwners];
        this._deferredCatalogOwners.clear();
        for (const owner of owners) owner.flushDeferredCatalogProjection?.();
    }
    private _emitAfterSync(): void {
        if (this._afterSyncDeferDepth > 0) {
            this._afterSyncSkipped = true;
            return;
        }
        this._onAfterSync?.();
    }
    setTransactionFinalizer(cb: TransactionFinalizer | null): void {
        this._transactionFinalizer = cb;
    }
    /** Attach a value the feature-generator finalizer can read for this transaction. */
    setTransactionIntent(key: string, value: unknown): void {
        if (this._tx.kind === 'open') this._tx.intents[key] = value;
    }
    /** Clean up resources. */
    destroy(): void {
        this._cloudHold.flushAll();
        this._cloudHold.destroy();
        this._heldCloudDocumentCounts.clear();
        this._editBursts.destroy();
        this._unbindBurstFinalize?.();
        this._unbindBurstFinalize = null;
        if (this._pageHideHandler && typeof window !== 'undefined') {
            window.removeEventListener('pagehide', this._pageHideHandler);
            this._pageHideHandler = null;
        }
        this._cloudLocalListeners.clear();
        this._liveBurstDrawings.clear();
        for (const unsub of this._docUpdateUnsubById.values()) unsub();
        this._docUpdateUnsubById.clear();
        this._destroyGlyphDocs();
        this._destroyLayoutDocs();
        this.dropRetiredLayoutDocs();
        this.depsDoc.destroy();
        this.yDoc.destroy();
        this._releaseOwnedDocHandle();
        clearBrokenDocumentScope(this._brokenScope);
        // A destroyed font is no longer read-only: listeners hear it end, so
        // a later read-only period (another font, a reload) is shown again.
        // Teardown goes on even if a listener throws.
        for (const error of this._changeReadOnlyReason(null)) {
            console.error(
                'A listener failed when a destroyed font stopped being read-only',
                error
            );
        }
        this._readOnlyChangedListeners.clear();
        this._stateLoadedDocumentIds.clear();
        this._documentResidencyTokens.clear();
        this._glyphCatchUpInFlight.clear();
        this._glyphCatchUpPending.clear();
        this._attachDoc(null);
        this._clearHistoryAndTouchState();
        this._onRemoteChange = null;
        this._localUpdateListeners.clear();
        this._committedChangeListeners.clear();
        this._beforeGlyphModelRebuildListeners.clear();
        this._glyphModelRebuiltListeners.clear();
        this._historyReplayProblemListeners.clear();
        this._destroyed = true;
        this._documentLoadedListeners.clear();
        this._documentsLoadedPendingNotice.clear();
        this._glyphRevisionFeedListeners.clear();
        this._resetGlyphRevisionTracking();
        this._coreHydratedListeners.clear();
        this._clearSparseWorkingSet();
        this._onDirty = null;
        this._onAfterSync = null;
        this._collaborationLogListeners.clear();
        this._transactionFinalizer = null;
        this._tx = { kind: 'idle' };
        this._outbox.clear();
        this._layoutCoreOutbox = null;
        this._deferredCoreAfterLayoutOutbox = [];
        this._deferredCoreEntriesAfterLayout = [];
    }
    private _stabilizeRecordedPath(
        path: (string | number)[]
    ): (string | number)[] {
        if (path[0] === 'glyphs' && path.length >= 2) {
            const glyphMap = this.getYValue(['glyphs', path[1]]);
            if (glyphMap instanceof Y.Map) {
                return [
                    path[0],
                    path[1],
                    ...stabilizeIndexedMapPath(glyphMap, path.slice(2))
                ];
            }
            return path;
        }
        if (path[0] === 'features' && this.roomLayout)
            return stabilizeIndexedMapPath(this._featuresRoot(), path);
        return stabilizeIndexedMapPath(this.fontMap, path);
    }
    // ── Change recording ─────────────────────────────────────────
    /**
     * Record a property change. Called by model setters.
     *
     * @param path   Array path from font root, e.g. ["glyphs","A","layers","uuid","width"]
     * @param prop   Terminal property name, e.g. "width"
     * @param oldVal Previous value
     * @param newVal New value
     */
    recordChange(
        path: (string | number)[],
        prop: string | number,
        oldVal: unknown,
        newVal: unknown
    ): void {
        if (this._suppressRecording || this._isSyncing) return;
        if (this._tx.kind !== 'open') this._assertLocalWriteAllowed('edit');
        assertCloudAssetMutable();
        this._assertSparseWriteClosureResident([...path, prop], oldVal, newVal);
        const fullPath = this._stabilizeRecordedPath([...path, prop]);
        this._queueOrCommitOperations(
            [
                {
                    op: 'set',
                    path: fullPath,
                    oldValue: cloneHistoryValue(oldVal),
                    newValue: cloneHistoryValue(newVal)
                }
            ],
            undefined,
            false,
            false,
            true
        );
    }
    private _recordSinglePathOp(
        op: 'add' | 'remove',
        path: (string | number)[],
        oldValue: unknown,
        newValue: unknown
    ): void {
        if (this._suppressRecording || this._isSyncing) return;
        if (this._tx.kind !== 'open') this._assertLocalWriteAllowed('edit');
        assertCloudAssetMutable();
        this._assertSparseWriteClosureResident(path, oldValue, newValue);
        const primaryOp: TransactionBufferedOperation =
            op === 'add'
                ? (() => {
                      const isObjectValue =
                          !!newValue &&
                          typeof newValue === 'object' &&
                          !Array.isArray(newValue);
                      const isDrawingRoot =
                          path.length === 4 &&
                          path[0] === 'glyphs' &&
                          path[2] === 'layers';
                      return {
                          op: 'add',
                          path,
                          oldValue: undefined,
                          newValue: cloneHistoryValue(newValue),
                          applyMode:
                              isObjectValue && this._isGlyphRootPath(path)
                                  ? 'glyph-snapshot'
                                  : isObjectValue && isDrawingRoot
                                    ? 'drawing-snapshot'
                                    : 'default'
                      };
                  })()
                : {
                      op: 'remove',
                      path,
                      oldValue: cloneHistoryValue(oldValue),
                      newValue: undefined
                  };
        const operations: TransactionBufferedOperation[] = [primaryOp];
        if (this._isGlyphRootPath(path)) {
            const glyphName = String(path[1]);
            const glyphOrderOp =
                this._createModelGlyphOrderSyncOperation(glyphName, op) ||
                (op === 'remove'
                    ? this._createGlyphOrderRemoveOperation(glyphName)
                    : null);
            if (glyphOrderOp) operations.push(glyphOrderOp);
        }
        this._queueOrCommitOperations(
            operations,
            undefined,
            false,
            false,
            true
        );
    }
    /**
     * Record an add operation (new glyph, drawing, shape, etc.).
     * Glyph-root adds also sync `glyphOrder` from the model array when the
     * glyph is already spliced there (addGlyph / duplicate / paste), so
     * `_syncAllGlyphsFromYDoc` does not append the new name at the end.
     */
    recordAdd(path: (string | number)[], value: unknown): void {
        this._recordSinglePathOp('add', path, undefined, value);
    }
    /**
     * Record a remove operation.
     */
    recordRemove(path: (string | number)[], oldValue: unknown): void {
        this._recordSinglePathOp('remove', path, oldValue, undefined);
    }
    /**
     * True when the Y.Doc glyph map still holds `glyphName`.
     * Used to preflight renames before model mutation.
     */
    hasGlyphInYDoc(glyphName: string): boolean {
        const glyphMap = this._glyphMapForName(glyphName);
        return glyphMap instanceof Y.Map && glyphMap.size > 0;
    }
    /**
     * Rename glyph-map keys while preserving their order and storage encoding.
     * Removes every old key before inserting new keys so swaps stay collision-free.
     */
    renameGlyphs(
        renames: Array<{
            oldName: string;
            newName: string;
            glyph?: Record<string, unknown>;
        }>,
        label: string
    ): void {
        if (!renames.length || this._suppressRecording || this._isSyncing)
            return;
        this._assertLocalWriteAllowed(label ? `edit “${label}”` : 'edit');
        assertCloudAssetMutable();
        const prepared = renames.map(({ oldName, newName }) => {
            this._assertSparseWriteClosureResident(['glyphs', oldName]);
            if (!this.hasGlyphInYDoc(oldName)) {
                throw new Error(
                    `Cannot rename glyph “${oldName}”: absent from Y.Doc`
                );
            }
            return { oldName, newName };
        });
        const oldNamesBeingRenamed = new Set(
            prepared.map(({ oldName }) => oldName)
        );
        const oldGlyphIdsBeingRenamed = new Set<string>();
        for (const { oldName } of prepared) {
            const glyphId = this._glyphIdByName.get(oldName);
            if (glyphId) oldGlyphIdsBeingRenamed.add(glyphId);
        }
        const occupiedCatalogNames = new Set<string>();
        for (const glyphId of this.listLiveCatalogGlyphIds()) {
            if (oldGlyphIdsBeingRenamed.has(glyphId)) continue;
            const catalogName = this._catalogGlyphName(glyphId);
            if (catalogName && !oldNamesBeingRenamed.has(catalogName))
                occupiedCatalogNames.add(catalogName);
        }
        for (const [existingName, existingId] of this._glyphIdByName) {
            if (
                existingName &&
                !oldGlyphIdsBeingRenamed.has(existingId) &&
                !oldNamesBeingRenamed.has(existingName)
            )
                occupiedCatalogNames.add(existingName);
        }
        for (const { oldName, newName } of prepared) {
            if (occupiedCatalogNames.has(newName)) {
                throw new Error(
                    `Cannot rename glyph “${oldName}” to “${newName}”: another glyph already has that name.`
                );
            }
        }
        const fontJson = this._docView() as {
            glyphs?: Array<{ name?: string }>;
        } | null;
        const yOrder = this._readYGlyphOrderNames();
        const oldOrder = yOrder.length
            ? yOrder
            : Array.isArray(fontJson?.glyphs)
              ? fontJson.glyphs.map((glyph) => glyph.name || '')
              : [];
        const renameMap = new Map(
            prepared.map(({ oldName, newName }) => [oldName, newName])
        );
        const nextOrder = oldOrder.map((name) => renameMap.get(name) || name);
        const operations: TransactionBufferedOperation[] = [];
        for (const { oldName, newName } of prepared) {
            operations.push({
                op: 'set',
                path: ['glyphs', oldName, 'name'],
                oldValue: oldName,
                newValue: newName,
                glyphRenames: [{ oldName, newName }]
            });
        }
        operations.push({
            op: 'set',
            path: ['glyphOrder'],
            oldValue: oldOrder,
            newValue: nextOrder,
            glyphRenames: prepared.map(({ oldName, newName }) => ({
                oldName,
                newName
            }))
        });
        this._queueOrCommitOperations(operations, label);
    }
    applySyntheticChangeSet(
        label: string,
        operations: SyntheticChangeOperation[],
        options?: {
            ignoreRecordingSuppression?: boolean;
            compileChangeSource?: string | null;
            compileEditType?: string | null;
        }
    ): void {
        if (!operations.length || !this._docView() || this._isSyncing) return;
        if (this._suppressRecording && !options?.ignoreRecordingSuppression)
            return;
        const stamped = assertCompileStamp(
            options?.compileChangeSource ??
                operations.find((operation) => operation.compileChangeSource)
                    ?.compileChangeSource,
            options?.compileEditType !== undefined
                ? options.compileEditType
                : operations.find(
                      (operation) => operation.compileEditType !== undefined
                  )?.compileEditType
        );
        this._assertLocalWriteAllowed(label ? `edit “${label}”` : 'edit');
        assertCloudAssetMutable();
        if (!operations.some((operation) => operation.path.length > 0)) return;
        const preparedOperations = operations.map((operation) => {
            const path =
                operation.op === 'set'
                    ? this._stabilizeRecordedPath(operation.path)
                    : operation.path;
            this._assertSparseWriteClosureResident(
                path,
                operation.oldValue,
                operation.newValue
            );
            const isObjectValue = isPlainRecord(operation.newValue);
            const isGlyphRoot = this._isGlyphRootPath(path);
            const isDrawingRoot =
                path.length === 4 &&
                path[0] === 'glyphs' &&
                path[2] === 'layers';
            return {
                op: operation.op,
                path,
                oldValue: cloneHistoryValue(operation.oldValue),
                newValue: cloneHistoryValue(operation.newValue),
                editSource: operation.editSource ?? null,
                compileChangeSource:
                    operation.compileChangeSource ??
                    stamped.compileChangeSource,
                compileEditType:
                    operation.compileEditType !== undefined
                        ? operation.compileEditType
                        : stamped.compileEditType,
                visualAnchorSide: operation.visualAnchorSide ?? null,
                workerReplayTargets: normalizeWorkerReplayTargets(
                    operation.workerReplayTargets
                ),
                applyMode:
                    isObjectValue && isGlyphRoot
                        ? ('glyph-snapshot' as BatchApplyMode)
                        : isObjectValue && isDrawingRoot
                          ? ('drawing-snapshot' as BatchApplyMode)
                          : ('default' as BatchApplyMode)
            };
        });
        this._queueOrCommitOperations(
            preparedOperations,
            label,
            false,
            false,
            true
        );
    }
    /**
     * Commit an externally edited source snapshot through the regular Yjs
     * change path. The caller supplies the state vector captured before the
     * asynchronous source read so a concurrent local or remote edit cannot be
     * overwritten by the disk snapshot.
     */
    applyExternalSourceReload(
        fontSnapshot: unknown,
        expectedStateVector: Uint8Array
    ): ExternalSourceReloadResult {
        if (
            !this._canApplyExternalReload() ||
            !stateVectorsEqual(
                expectedStateVector,
                Y.encodeStateVector(this.yDoc)
            )
        )
            return { status: 'stale', commit: null };
        return this._commitExternalReload(
            this._captureYDocFontJson(),
            fontSnapshot,
            this._docView()
        );
    }
    /**
     * Commit glyphs re-read from their own files in a folder source, like
     * applyExternalSourceReload for those glyphs alone: no whole-font capture
     * or diff. Every glyph must already exist in the font; the caller reads
     * the files before calling, so no state vector check is needed.
     */
    applyExternalGlyphReload(
        glyphSnapshots: Array<Record<string, unknown>>
    ): ExternalSourceReloadResult {
        if (!this._canApplyExternalReload())
            return { status: 'stale', commit: null };
        const liveGlyphs = (this._docView()?.glyphs || []) as Array<
            Record<string, unknown>
        >;
        const previousGlyphs: Unsafe[] = [];
        const liveGlyphsByName: Array<Record<string, unknown>> = [];
        for (const glyph of glyphSnapshots) {
            const name = String(glyph.name || '');
            const previous = this._readNormalizedGlyphSnapshotFromYDoc(name);
            const live = liveGlyphs.find(
                (candidate) => candidate.name === name
            );
            if (!previous || !live) return { status: 'stale', commit: null };
            previousGlyphs.push(previous);
            liveGlyphsByName.push(live);
        }
        return this._commitExternalReload(
            { glyphs: previousGlyphs },
            { glyphs: glyphSnapshots },
            { glyphs: liveGlyphsByName }
        );
    }
    private _canApplyExternalReload(): boolean {
        return (
            !!this._docView() &&
            !this._suppressRecording &&
            !this._isSyncing &&
            !this._isApplyingRemote &&
            this._tx.kind !== 'open'
        );
    }
    /** Diff a reloaded snapshot against the live one and commit the difference. */
    private _commitExternalReload(
        liveYDocSnapshot: unknown,
        fontSnapshot: unknown,
        liveJsonSnapshot: unknown
    ): ExternalSourceReloadResult {
        const previousSnapshot =
            this._normalizeExternalSourceReloadSnapshot(liveYDocSnapshot);
        const normalizedPreviousSnapshot = this._normalizeFontSnapshot(
            previousSnapshot,
            previousSnapshot
        );
        const storageFontSnapshot =
            this._normalizeExternalSourceReloadSnapshot(fontSnapshot);
        const nextSnapshot = this._normalizeFontSnapshot(
            storageFontSnapshot,
            previousSnapshot
        );
        this._adoptIndexedFontDrawingIds(
            normalizedPreviousSnapshot,
            nextSnapshot
        );
        this._stampLiveShapeIdsOnReloadSnapshots(
            liveJsonSnapshot,
            normalizedPreviousSnapshot,
            nextSnapshot
        );
        this._adoptGlyphIds(normalizedPreviousSnapshot, nextSnapshot);
        this._preserveLiveCoreKeysAbsentFromSource(
            storageFontSnapshot,
            normalizedPreviousSnapshot,
            nextSnapshot
        );
        this._omitLiveOnlyModelKeys(
            nextSnapshot,
            normalizedPreviousSnapshot,
            liveJsonSnapshot
        );
        if (this._isDeepEqual(normalizedPreviousSnapshot, nextSnapshot))
            return { status: 'noop', commit: null };
        const commit = this._queueOrCommitOperations(
            diffFontDataToPatchPairs(
                normalizedPreviousSnapshot,
                nextSnapshot
            ).map(({ forward, inverse }) => {
                const path = forward.path;
                const newValue =
                    forward.op === 'remove' ? undefined : forward.value;
                const oldValue =
                    inverse.op === 'remove' ? undefined : inverse.value;
                const isObjectValue = isPlainRecord(newValue);
                const isGlyphRoot = this._isGlyphRootPath(path);
                const isDrawingRoot =
                    path.length === 4 &&
                    path[0] === 'glyphs' &&
                    path[2] === 'layers';
                return {
                    op:
                        forward.op === 'replace'
                            ? ('set' as ChangeOp)
                            : forward.op,
                    path,
                    oldValue,
                    newValue,
                    compileChangeSource: EXTERNAL_SOURCE_RELOAD_SOURCE,
                    compileEditType: null,
                    applyMode:
                        isObjectValue && isGlyphRoot
                            ? ('glyph-snapshot' as BatchApplyMode)
                            : isObjectValue && isDrawingRoot
                              ? ('drawing-snapshot' as BatchApplyMode)
                              : 'default'
                };
            }),
            'Reload external source',
            true
        );
        if (commit) {
            this._withGlyphModelRebuild(
                'external-reload',
                normalizeWorkerReplayTargets(
                    commit.changeLogEntries.flatMap(
                        (entry) => entry.workerReplayTargets
                    )
                ).map((target) => target.glyphName),
                () => this._syncRemoteJsonFromYDoc(commit.changeLogEntries),
                { runBeforeListeners: false }
            );
            this._onAfterSync?.({ syncedEntries: commit.changeLogEntries });
        }
        return {
            status: commit ? 'committed' : 'noop',
            commit
        };
    }
    private _normalizeExternalSourceReloadSnapshot(value: unknown): unknown {
        const normalizeShapes = (
            candidate: unknown,
            isShapeEntry = false
        ): unknown => {
            if (Array.isArray(candidate)) {
                return candidate.map((item) =>
                    normalizeShapes(item, isShapeEntry)
                );
            }
            if (!candidate || typeof candidate !== 'object') return candidate;
            const record = candidate as Record<string, unknown>;
            const normalizedRecord = isShapeEntry
                ? normalizeValueForYDocWrite(record)
                : { ...record };
            if (!isPlainRecord(normalizedRecord)) {
                throw new TypeError(
                    'Expected a normalized shape record for external reload.'
                );
            }
            // Source converters leave out `smooth: false`; the live document
            // spells it out, and an unchanged node must compare equal.
            if (isShapeEntry && Array.isArray(normalizedRecord.nodes)) {
                normalizedRecord.nodes = normalizedRecord.nodes.map(
                    (node: unknown) =>
                        isPlainRecord(node) && !('smooth' in node)
                            ? { ...node, smooth: false }
                            : node
                );
            }
            return Object.fromEntries(
                Object.entries(normalizedRecord).map(([key, item]) => [
                    key,
                    normalizeShapes(item, key === 'shapes')
                ])
            );
        };
        return this._prepareStorageValue(normalizeShapes(value));
    }
    // ── Transactions ─────────────────────────────────────────────
    /**
     * Start a named batch transaction.
     * Nested calls increment a depth counter; only the outermost commits.
     */
    beginTransaction(
        label: string,
        historyTarget?: TransactionHistoryTarget | null,
        historyMetadata?: {
            historyItemId?: string | null;
            promptGroupId?: string | null;
            historySummary?: string | null;
            compileChangeSource?: string | null;
            compileEditType?: string | null;
        }
    ): void {
        if (this._tx.kind === 'open') {
            this._tx.depth += 1;
            return;
        }
        const stamp = assertCompileStamp(
            historyMetadata?.compileChangeSource,
            historyMetadata?.compileEditType
        );
        const burst =
            this._ambientBursts[this._ambientBursts.length - 1] ?? null;
        this._tx = {
            kind: 'open',
            depth: 1,
            aborted: false,
            restoreModelOnAbort: false,
            restoreModelGlyphNames: new Set(),
            label,
            compileChangeSource: stamp.compileChangeSource,
            compileEditType: stamp.compileEditType,
            id: this._nextTxId++,
            startTimeMs: performance.now(),
            burst,
            historyItemId:
                historyMetadata?.historyItemId ??
                burst?.historyItemId ??
                this._createHistoryItemId(),
            promptGroupId: historyMetadata?.promptGroupId ?? null,
            historySummary: historyMetadata?.historySummary ?? null,
            historyTarget: historyTarget ?? null,
            intents: {},
            bufferedOperations: [],
            afterOutermostCommit: []
        };
    }
    /**
     * End the current batch transaction.
     */
    endTransaction(): TransactionCommitResult | null {
        if (this._tx.kind !== 'open') return null;
        if (this._tx.depth > 1) {
            this._tx.depth -= 1;
            return null;
        }
        const closing = this._tx;
        // An inner or outermost transaction aborted: discard buffered ops
        // and after-commit callbacks so partial mutations never commit.
        if (closing.aborted) {
            this._resetOutermostTransactionState();
            if (typeof window !== 'undefined') {
                (
                    window as Unsafe
                ).fontManager?.currentFont?.fontModel?.clearDeferredMetricsKeyRecomputes?.();
            }
            if (closing.restoreModelOnAbort)
                this._restoreFontJsonFromCommittedYDoc(closing);
            return null;
        }
        // Flush deferred metrics-key recomputes while the outermost transaction
        // is still open so any derived sidebearing/shape edits buffer into the
        // same transaction before `_transactionFinalizer` runs (PM-326).
        if (typeof window !== 'undefined') {
            (
                window as Unsafe
            ).fontManager?.currentFont?.fontModel?.flushDeferredMetricsKeyRecomputes?.();
        }
        if (closing.aborted) {
            this._resetOutermostTransactionState();
            if (typeof window !== 'undefined') {
                (
                    window as Unsafe
                ).fontManager?.currentFont?.fontModel?.consumeLastFlushedMetricsKeyTargets?.();
            }
            if (closing.restoreModelOnAbort)
                this._restoreFontJsonFromCommittedYDoc(closing);
            return null;
        }
        // Transition to 'committing' so `inTransaction` / `txDepth` report 0
        // during commit while `_commitOperationsInner` still reads this
        // transaction's metadata and intents.
        this._tx = { ...closing, kind: 'committing' };
        let commitResult: TransactionCommitResult | null = null;
        // A composition rebuild can carry a ccmp intent and no model
        // edits, when the shells are already empty. That intent still
        // has to reach the feature-generator finalizer.
        // A refused commit (a read-only font, a broken document) still
        // ends the transaction: its operations must not ride along with
        // the next one.
        try {
            if (
                closing.bufferedOperations.length ||
                Object.keys(closing.intents).length
            ) {
                commitResult = this._commitOperations(
                    closing.bufferedOperations,
                    closing.label,
                    closing.id,
                    closing.historyItemId,
                    closing.historyTarget,
                    closing.promptGroupId,
                    closing.historySummary
                );
            }
        } catch (error) {
            this._resetOutermostTransactionState();
            // Nothing committed, so nothing runs "after the commit": a
            // callback kept here would run after the next, unrelated one.
            throw error;
        } finally {
            if (typeof window !== 'undefined') {
                (
                    window as Unsafe
                ).fontManager?.currentFont?.fontModel?.consumeLastFlushedMetricsKeyTargets?.();
            }
        }
        this._resetOutermostTransactionState();
        for (const callback of closing.afterOutermostCommit) callback();
        return commitResult;
    }
    /**
     * Abort the current batch transaction without committing buffered ops.
     * For nested transactions, marks the enclosing transaction aborted so an
     * outer `endTransaction()` cannot commit partial inner operations.
     * When `options?.restoreModel` is true, re-projects committed Y.Doc state
     * back into `_fontJson` when the outermost transaction closes without
     * writing to Y.Doc or pushing an undo record.
     */
    abortTransaction(options?: {
        restoreModel?: boolean;
        glyphNames?: Iterable<string>;
    }): void {
        if (this._tx.kind !== 'open') return;
        this._tx.aborted = true;
        if (options?.restoreModel) this._tx.restoreModelOnAbort = true;
        if (options?.glyphNames) {
            for (const glyphName of options.glyphNames) {
                if (typeof glyphName === 'string' && glyphName.length > 0)
                    this._tx.restoreModelGlyphNames.add(glyphName);
            }
        }
        if (this._tx.depth > 1) {
            this._tx.depth -= 1;
            return;
        }
        const closing = this._tx;
        this._resetOutermostTransactionState();
        if (typeof window !== 'undefined') {
            (
                window as Unsafe
            ).fontManager?.currentFont?.fontModel?.clearDeferredMetricsKeyRecomputes?.();
        }
        if (closing.restoreModelOnAbort)
            this._restoreFontJsonFromCommittedYDoc(closing);
    }
    /** Re-project committed Y.Doc state for `glyphNames` (and their resident dependents) back into the live model (CT-85, CT-88, CT-97). */
    restoreGlyphsFromYDoc(glyphNames: Iterable<string>): void {
        if (!this._docView() || this.yDoc.getMap('font').size === 0) return;
        const targets = new Set<string>();
        const seedIds: string[] = [];
        for (const glyphName of glyphNames) {
            if (typeof glyphName !== 'string' || glyphName.length === 0)
                continue;
            targets.add(glyphName);
            const docId = this.glyphDocumentIdForName(glyphName);
            if (docId && docId.startsWith('glyph:'))
                seedIds.push(docId.slice(6));
        }
        if (targets.size === 0) return;
        // CT-97: Live model mutations (e.g. cancelled preview drags) cascade-
        // recompose automatic composites & metrics-key dependents on the live
        // model. Restore any resident reverse dependents from Y.Doc too without
        // waking evicted glyph documents.
        if (seedIds.length > 0) {
            for (const depId of this._sparseReverseDependentGlyphIdsForSourceIds(
                seedIds
            )) {
                if (!this._hasHeldGlyphDoc(depId)) continue;
                const depName = this._catalogGlyphName(depId);
                if (depName) targets.add(depName);
            }
        }
        const liveFont =
            typeof window !== 'undefined'
                ? (window as Unsafe).currentFontModel
                : undefined;
        if (typeof liveFont?.collectComponentDependentGlyphs === 'function') {
            for (const depName of liveFont.collectComponentDependentGlyphs(
                targets,
                { includeSourceGlyphNames: true }
            )) {
                if (
                    typeof depName !== 'string' ||
                    depName.length === 0 ||
                    targets.has(depName)
                )
                    continue;
                const depDocId = this.glyphDocumentIdForName(depName);
                if (
                    depDocId &&
                    depDocId.startsWith('glyph:') &&
                    !this._hasHeldGlyphDoc(depDocId.slice(6))
                )
                    continue;
                targets.add(depName);
            }
        }
        const patched: string[] = [];
        this._isSyncing = true;
        try {
            this._withGlyphEvictionSuspended(() => {
                for (const glyphName of targets) {
                    this._patchGlyphFromYDoc(glyphName);
                    patched.push(glyphName);
                }
            });
        } finally {
            this._isSyncing = false;
        }
        this._evictIdleLiveGlyphDocs();
        if (patched.length === 0) return;
        this._onAfterSync?.();
        const fm =
            typeof window !== 'undefined'
                ? (window as Unsafe).fontManager
                : undefined;
        const fc =
            typeof window !== 'undefined'
                ? (window as Unsafe).fontCompilation
                : undefined;
        if (typeof fm?.syncSharedFontCacheForGlyphs === 'function') {
            void fm
                .syncSharedFontCacheForGlyphs(patched, {
                    metaChanged: false,
                    dispatchGlyphChanged: true,
                    requestRecompile: true
                })
                .catch((err: unknown) => {
                    console.warn(
                        '[PatchSyncEngine] syncSharedFontCacheForGlyphs after restoreGlyphsFromYDoc failed:',
                        err
                    );
                });
        } else if (fc?.isSharedMemoryUnifiedMode?.() === true) {
            void fc
                .syncSharedFont({
                    changedGlyphs: patched,
                    metaChanged: false,
                    mergeIntoExisting: fm?.isLocalSparseFont?.() === true
                })
                .catch((err: unknown) => {
                    console.warn(
                        '[PatchSyncEngine] syncSharedFont after restoreGlyphsFromYDoc failed:',
                        err
                    );
                });
        }
    }
    private _restoreFontJsonFromCommittedYDoc(
        closing: PatchSyncTransactionPayload
    ): void {
        if (!this._docView() || this.yDoc.getMap('font').size === 0) return;
        this._isSyncing = true;
        try {
            const glyphNamesToWake = new Set<string>(
                closing.restoreModelGlyphNames
            );
            for (const operation of closing.bufferedOperations) {
                if (
                    operation.path[0] === 'glyphs' &&
                    typeof operation.path[1] === 'string' &&
                    operation.path[1].length > 0
                )
                    glyphNamesToWake.add(operation.path[1]);
            }
            this._withGlyphEvictionSuspended(() => {
                for (const glyphName of glyphNamesToWake)
                    this._glyphMapForName(glyphName);
                this._withGlyphModelRebuild(
                    'read-back',
                    null,
                    () =>
                        this._rehydrateEntireFontJsonFromYDoc({
                            preserveDormantExisting: true
                        }),
                    { runBeforeListeners: false }
                );
            });
            this._evictIdleLiveGlyphDocs();
            this._onAfterSync?.();
        } finally {
            this._isSyncing = false;
        }
    }
    private _resetOutermostTransactionState(): void {
        this._tx = { kind: 'idle' };
    }
    /**
     * Run `callback` once the outermost transaction has committed, or now
     * when no transaction is open.
     */
    runAfterOutermostCommit(callback: () => void): void {
        if (this._tx.kind === 'open') {
            this._tx.afterOutermostCommit.push(callback);
            return;
        }
        callback();
    }
    /** Whether a transaction is currently open. */
    get inTransaction(): boolean {
        return this._tx.kind === 'open';
    }
    /** Catalog projection should queue until the current commit finishes emitting. */
    get deferCatalogProjection(): boolean {
        return this._catalogDeferDepth > 0;
    }
    /** Remember which plugin queued catalog work for this commit. */
    noteDeferredCatalogOwner(owner: {
        flushDeferredCatalogProjection?: () => void;
    }): void {
        this._deferredCatalogOwners.add(owner);
    }
    private _pushApplyKind(kind: ApplyKind): void {
        this._applyKindStack.push(this._applyKind);
        this._applyKind = kind;
    }
    private _popApplyKind(): void {
        this._applyKind = this._applyKindStack.pop() ?? ApplyKind.Local;
    }
    private _runWithApplyKind<T>(kind: ApplyKind, fn: () => T): T {
        this._pushApplyKind(kind);
        try {
            return fn();
        } finally {
            this._popApplyKind();
        }
    }
    /** Remote or catch-up apply — suppress outbound local broadcast semantics. */
    private get _isApplyingRemote(): boolean {
        return (
            this._applyKind === ApplyKind.Remote ||
            this._applyKind === ApplyKind.CatchUp
        );
    }
    /** Local and ManualEmit still record (or already recorded). */
    private get _suppressRecording(): boolean {
        return (
            this._applyKind !== ApplyKind.Local &&
            this._applyKind !== ApplyKind.ManualEmit
        );
    }
    /**
     * Local and Silent still allow automatic yDoc update emission.
     * Remote / CatchUp / UndoRedo / ManualEmit suppress it.
     */
    private get _suppressAutomaticLocalUpdateEmission(): boolean {
        return (
            this._applyKind !== ApplyKind.Local &&
            this._applyKind !== ApplyKind.Silent
        );
    }
    setRecordingSuppressed(suppressed: boolean): void {
        if (suppressed) {
            if (this._applyKind === ApplyKind.Local)
                this._pushApplyKind(ApplyKind.Silent);
            return;
        }
        while (this._applyKindStack.length > 0) this._popApplyKind();
        this._applyKind = ApplyKind.Local;
    }
    /**
     * Suppress model recording until the returned release function is called.
     * Each release is idempotent so overlapping lifecycle cleanup is safe.
     */
    beginRecordingSuppression(): () => void {
        this._pushApplyKind(ApplyKind.Silent);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this._popApplyKind();
        };
    }
    runWithoutRecording<T>(fn: () => T): T {
        return withSuppressedModelRecording(() =>
            this._runWithApplyKind(ApplyKind.Silent, fn)
        );
    }
    // ── Bulk sync (after drag / external mutation) ───────────────
    /**
     * Sync a glyph's current JSON data into the Y.Doc.
     *
     * Call this after operations that mutate `babelfontData` directly
     * (e.g. outline-editor drag) instead of going through model setters.
     * Updates the existing Y.Map in-place.
     */
    syncGlyphFromJson(
        glyphName: string,
        label: string,
        oldValue?: string,
        newValue?: string,
        drawingId?: string | null,
        visualAnchorSide?: 'left' | 'right' | null,
        workerReplayTargets?: WorkerReplayTarget[],
        editSource?: string | null,
        compileChangeSource?: string | null,
        compileEditType?: string | null,
        previousGlyphSnapshot?: Record<string, unknown>
    ): void {
        this.syncGlyphsFromJson(
            [glyphName],
            label,
            oldValue,
            newValue,
            drawingId,
            visualAnchorSide,
            workerReplayTargets,
            editSource,
            compileChangeSource,
            compileEditType,
            previousGlyphSnapshot
                ? { [glyphName]: previousGlyphSnapshot }
                : undefined
        );
    }
    /**
     * Sync multiple changed drawings into Y.Doc in one transaction.
     * Each target stays on the drawing fast path so linked windows only
     * receive the minimum changed drawing snapshots.
     */
    private _collectDrawingSyncOperations(
        glyphName: string,
        drawingId: string,
        drawingJson: Record<string, unknown>,
        label: string,
        oldValue: string | undefined,
        newValue: string | undefined,
        options: {
            editSource?: string | null;
            compileChangeSource?: string | null;
            compileEditType?: string | null;
            visualAnchorSide?: 'left' | 'right' | null;
            workerReplayTargets?: WorkerReplayTarget[];
            preserveOmittedFields?: boolean;
            authoritativeOptionalDrawingFields?: readonly OptionalDrawingField[];
            throwOnMissingShard?: boolean;
        }
    ): TransactionBufferedOperation[] | null {
        const shardedFont =
            options.throwOnMissingShard === true &&
            this._fontHasGlyphDocuments();
        const glyphMap = this._glyphMapForName(glyphName);
        if (!glyphMap) {
            if (shardedFont) {
                // The edit would go nowhere: refuse it loudly before
                // anything is recorded, instead of dropping it.
                throw new Error(
                    `[PatchSyncEngine] Cannot save the edit “${label}” to ${glyphName}/${drawingId}: the glyph’s document is not loaded in this window`
                );
            }
            return null;
        }
        const drawingsMap = glyphMap.get('layers') as
            Y.Map<unknown> | undefined;
        if (!drawingsMap) {
            if (shardedFont) {
                throw new Error(
                    `[PatchSyncEngine] Cannot save the edit “${label}” to ${glyphName}/${drawingId}: the glyph’s document holds no drawings`
                );
            }
            return null;
        }
        const yDrawingMap = drawingsMap.get(drawingId);
        const yDrawingJson =
            yDrawingMap instanceof Y.Map ? fromYDrawing(yDrawingMap) : null;
        const storageDrawingJson = this._prepareDrawingSnapshotForHistory(
            drawingId,
            drawingJson,
            yDrawingJson,
            yDrawingMap instanceof Y.Map ? yDrawingMap : null
        );
        if (
            options.authoritativeOptionalDrawingFields !== undefined &&
            yDrawingJson &&
            typeof yDrawingJson === 'object' &&
            !Array.isArray(yDrawingJson)
        ) {
            const existingDrawing = yDrawingJson as Record<string, unknown>;
            const authoritativeFields = new Set(
                options.authoritativeOptionalDrawingFields
            );
            for (const key of [
                'anchors',
                'guides',
                'format_specific'
            ] as OptionalDrawingField[]) {
                if (authoritativeFields.has(key)) {
                    if (!Object.prototype.hasOwnProperty.call(drawingJson, key))
                        delete storageDrawingJson[key];
                    continue;
                }
                if (
                    Object.prototype.hasOwnProperty.call(existingDrawing, key)
                ) {
                    storageDrawingJson[key] = cloneHistoryValue(
                        existingDrawing[key]
                    );
                } else delete storageDrawingJson[key];
            }
        }
        return this._buildDrawingSyncOperations(
            glyphName,
            drawingId,
            drawingsMap,
            storageDrawingJson,
            label,
            oldValue,
            newValue,
            {
                editSource:
                    options.editSource ?? options.compileChangeSource ?? null,
                compileChangeSource: options.compileChangeSource,
                compileEditType: options.compileEditType,
                visualAnchorSide: options.visualAnchorSide,
                workerReplayTargets: options.workerReplayTargets,
                preserveOmittedFields: options.preserveOmittedFields
            },
            yDrawingJson
        );
    }
    private _commitDrawingSyncTargets(
        resolvedTargets: DrawingSnapshotSyncTarget[],
        label: string,
        options: {
            oldValue?: string;
            newValue?: string;
            visualAnchorSide?: 'left' | 'right' | null;
            workerReplayTargets?: WorkerReplayTarget[];
            editSource?: string | null;
            compileChangeSource?: string | null;
            compileEditType?: string | null;
            preserveOmittedFields?: boolean;
            notifyOnNoop?: boolean;
            logPrefix: string;
        }
    ): void {
        if (!resolvedTargets.length) return;
        if (this._sparseSession) {
            const checkedGlyphs = new Set<string>();
            for (const { glyphName } of resolvedTargets) {
                if (!checkedGlyphs.has(glyphName)) {
                    checkedGlyphs.add(glyphName);
                    this._assertSparseWriteClosureResident([
                        'glyphs',
                        glyphName
                    ]);
                }
            }
        }
        const hasFullReplayTargets = Boolean(
            options.workerReplayTargets?.length
        );
        let attachedFullReplayTargets = false;
        const operations: TransactionBufferedOperation[] = [];
        for (const {
            glyphName,
            layerId: drawingId,
            drawingJson,
            authoritativeOptionalDrawingFields
        } of resolvedTargets) {
            const targetReplayTargets = hasFullReplayTargets
                ? attachedFullReplayTargets
                    ? [{ glyphName, layerId: drawingId }]
                    : options.workerReplayTargets
                : options.workerReplayTargets;
            const collected = this._collectDrawingSyncOperations(
                glyphName,
                drawingId,
                drawingJson as Record<string, unknown>,
                label,
                options.oldValue,
                options.newValue,
                {
                    editSource: options.editSource,
                    compileChangeSource: options.compileChangeSource,
                    compileEditType: options.compileEditType,
                    visualAnchorSide: options.visualAnchorSide,
                    workerReplayTargets: targetReplayTargets,
                    ...(options.preserveOmittedFields
                        ? { preserveOmittedFields: true }
                        : { authoritativeOptionalDrawingFields }),
                    throwOnMissingShard: true
                }
            );
            if (collected?.length) {
                if (hasFullReplayTargets && !attachedFullReplayTargets) {
                    attachedFullReplayTargets = true;
                    for (let i = 1; i < collected.length; i += 1) {
                        collected[i].workerReplayTargets = [
                            { glyphName, layerId: drawingId }
                        ];
                    }
                }
                operations.push(...collected);
            }
        }
        const notifyNoop = () => {
            this._notifyLocalDrawingSnapshotNoop(
                resolvedTargets,
                label,
                options.oldValue,
                options.newValue,
                options.visualAnchorSide,
                options.workerReplayTargets,
                options.editSource,
                options.compileChangeSource,
                options.compileEditType
            );
        };
        if (!operations.length) {
            if (options.notifyOnNoop) {
                // Nothing to write: no packet goes to any room.
                notifyNoop();
            }
            return;
        }
        const wasInTransaction = this._tx.kind === 'open';
        const commitResult = this._queueOrCommitOperations(operations, label);
        if (options.notifyOnNoop) {
            // When the commit was reduced away or refused, read the written
            // drawings back from Yjs so the model matches the documents. Successful
            // commits already read back inside `_commitOperationsInner`.
            if (!wasInTransaction && !commitResult && operations.length) {
                const writtenDrawingTargets = normalizeWorkerReplayTargets(
                    operations.map((operation) => {
                        const applyPath = operation.applyPath ?? operation.path;
                        return {
                            glyphName: deriveGlyphName(applyPath) || '',
                            layerId: deriveDrawingId(applyPath) || ''
                        };
                    })
                );
                if (writtenDrawingTargets.length) {
                    this._withGlyphModelRebuild(
                        'null-commit-read-back',
                        writtenDrawingTargets.map((target) => target.glyphName),
                        () =>
                            this._syncPatchedDrawingTargetsFromYDoc(
                                writtenDrawingTargets
                            ),
                        { silent: false, runBeforeListeners: false }
                    );
                }
            }
            if (!wasInTransaction && !commitResult) {
                notifyNoop();
                return;
            }
        }
        console.log(
            `${options.logPrefix} for ${resolvedTargets
                .map((target) => `${target.glyphName}/${target.layerId}`)
                .join(', ')} (${label}) [batched fast path]`
        );
    }
    private _assertEditableSyncWrite(
        label: string,
        compileChangeSource?: string | null,
        compileEditType?: string | null
    ): void {
        assertCompileStamp(compileChangeSource, compileEditType);
        this._assertLocalWriteAllowed(label ? `edit “${label}”` : 'edit');
        assertCloudAssetMutable();
    }
    private _resolveDrawingJson(
        glyphs: unknown[],
        glyphName: string,
        drawingId: string
    ): Record<string, unknown> | undefined {
        const glyphJson = this._findFontJsonGlyphByName(glyphs, glyphName) as
            Record<string, unknown> | undefined;
        if (!glyphJson) return undefined;
        const glyphDrawings = (glyphJson.layers ?? []) as Array<
            Record<string, unknown>
        >;
        return glyphDrawings.find(
            (drawing: Record<string, unknown>) => drawing.id === drawingId
        );
    }
    syncDrawingsFromJson(
        drawingTargets: WorkerReplayTarget[],
        label: string,
        oldValue?: string,
        newValue?: string,
        visualAnchorSide?: 'left' | 'right' | null,
        workerReplayTargets?: WorkerReplayTarget[],
        editSource?: string | null,
        compileChangeSource?: string | null,
        compileEditType?: string | null
    ): void {
        if (!this._docView() || this._suppressRecording || this._isSyncing)
            return;
        this._assertEditableSyncWrite(
            label,
            compileChangeSource,
            compileEditType
        );
        const uniqueTargets = normalizeWorkerReplayTargets(drawingTargets);
        if (!uniqueTargets.length) return;
        const glyphs = (this._docView() as Unsafe).glyphs;
        if (!Array.isArray(glyphs)) return;
        const resolvedTargets: DrawingSnapshotSyncTarget[] = [];
        for (const { glyphName, layerId: drawingId } of uniqueTargets) {
            const drawingJson = this._resolveDrawingJson(
                glyphs,
                glyphName,
                drawingId
            );
            if (!drawingJson) continue;
            resolvedTargets.push({
                glyphName,
                layerId: drawingId,
                drawingJson
            });
        }
        this._commitDrawingSyncTargets(resolvedTargets, label, {
            oldValue,
            newValue,
            visualAnchorSide,
            workerReplayTargets,
            editSource,
            compileChangeSource,
            compileEditType,
            preserveOmittedFields: true,
            notifyOnNoop: false,
            logPrefix: 'Drawing sync committed'
        });
    }
    /**
     * Sync explicit changed-drawing snapshots into Y.Doc in one transaction.
     * Use this when the caller already has committed next-drawing JSON and the
     * bridge's shared `_fontJson` reference may alias mutable editor storage.
     */
    private _inSnapshotSyncDepth = 0;
    syncDrawingSnapshotsFromJson(
        drawingTargets: DrawingSnapshotSyncTarget[],
        label: string,
        oldValue?: string,
        newValue?: string,
        visualAnchorSide?: 'left' | 'right' | null,
        workerReplayTargets?: WorkerReplayTarget[],
        editSource?: string | null,
        compileChangeSource?: string | null,
        compileEditType?: string | null
    ): void {
        if (this._suppressRecording || this._isSyncing) return;
        this._assertEditableSyncWrite(
            label,
            compileChangeSource,
            compileEditType
        );
        const uniqueTargets: DrawingSnapshotSyncTarget[] = [];
        const seenTargets = new Set<string>();
        for (const target of drawingTargets) {
            if (!target.glyphName || !target.layerId || !target.drawingJson)
                continue;
            const key =
                getDrawingTouchKey(target.glyphName, target.layerId) ??
                `${target.glyphName}@@${target.layerId}`;
            if (seenTargets.has(key)) continue;
            seenTargets.add(key);
            uniqueTargets.push(target);
        }
        this._inSnapshotSyncDepth += 1;
        try {
            this._commitDrawingSyncTargets(uniqueTargets, label, {
                oldValue,
                newValue,
                visualAnchorSide,
                workerReplayTargets,
                editSource,
                compileChangeSource,
                compileEditType,
                preserveOmittedFields: false,
                notifyOnNoop: true,
                logPrefix: 'Drawing snapshot sync committed'
            });
        } finally {
            this._inSnapshotSyncDepth -= 1;
        }
    }
    /**
     * A drawing-snapshot sync that wrote nothing still refreshes compile
     * and caches for its replay targets, in this window only: committed-
     * change listeners and the compile worker hear of it, marked
     * `localOnly`, one notice per glyph document. No packet is made, so no
     * room, outbox or linked window sees it.
     */
    private _notifyLocalDrawingSnapshotNoop(
        uniqueTargets: DrawingSnapshotSyncTarget[],
        label: string,
        oldValue: string | undefined,
        newValue: string | undefined,
        visualAnchorSide: 'left' | 'right' | null | undefined,
        workerReplayTargets: WorkerReplayTarget[] | undefined,
        editSource: string | null | undefined,
        compileChangeSource: string | null | undefined,
        compileEditType: string | null | undefined
    ): void {
        const normalizedReplayTargets =
            normalizeWorkerReplayTargets(workerReplayTargets);
        if (!normalizedReplayTargets.length) return;
        const timestamp = Date.now();
        const historyItemId = this._createHistoryItemId();
        const changeLogEntries = uniqueTargets.map((target) =>
            this._createSyntheticLogEntry({
                timestamp,
                historyItemId,
                transactionLabel: label,
                path: `glyphs.${target.glyphName}:layers.${target.layerId}`,
                oldValue: oldValue ?? target.glyphName,
                newValue: newValue ?? label,
                editSource: editSource ?? compileChangeSource ?? null,
                compileChangeSource: compileChangeSource ?? null,
                compileEditType: compileEditType ?? null,
                visualAnchorSide: visualAnchorSide ?? null,
                workerReplayTargets: normalizedReplayTargets
            })
        );
        this._lastLocalUpdateLogIndex = this._changeLog.length;
        const entriesByDocument = new Map<string, ChangeLogEntry[]>();
        uniqueTargets.forEach((target, index) => {
            const documentId = this.documentIdForPath([
                'glyphs',
                target.glyphName
            ]);
            const list = entriesByDocument.get(documentId) ?? [];
            list.push(changeLogEntries[index]);
            entriesByDocument.set(documentId, list);
        });
        for (const [documentId, entries] of entriesByDocument) {
            this._yjsWorkerCallback?.(EMPTY_YJS_UPDATE, entries, documentId);
            for (const cb of this._committedChangeListeners) {
                cb(entries, {
                    origin: 'local',
                    update: EMPTY_YJS_UPDATE,
                    documentId,
                    localOnly: true
                });
            }
        }
    }
    /**
     * True when glyphs live in documents of their own (every current font),
     * so a glyph path never belongs in font-core.
     */
    private _fontHasGlyphDocuments(): boolean {
        return this._heldGlyphDocCount() > 0 || this._glyphIdByName.size > 0;
    }
    /** True for a path inside a glyph's drawings (`glyphs.<name>:layers…`). */
    private _isGlyphDrawingPath(path: string | null | undefined): boolean {
        if (!path) return false;
        const segments = this._getPathSegments(String(path));
        return segments[0] === 'glyphs' && segments[2] === 'layers';
    }
    private _buildDrawingSyncOperations(
        glyphName: string,
        drawingId: string,
        drawingsMap: Y.Map<unknown>,
        storageDrawingJson: Record<string, unknown>,
        label: string,
        oldValue: string | undefined,
        newValue: string | undefined,
        metadata: DrawingSyncMetadata,
        predecodedYDrawingJson?: unknown
    ): TransactionBufferedOperation[] {
        const buildDrawingSnapshotOp = (
            entryOldValue: unknown,
            entryNewValue: unknown,
            applyNewValue: Record<string, unknown>,
            applyOldValue?: Record<string, unknown>
        ): TransactionBufferedOperation => ({
            op: 'set' as ChangeOp,
            path: ['glyphs', glyphName, 'layers', drawingId],
            oldValue: entryOldValue,
            newValue: entryNewValue,
            editSource: metadata.editSource,
            compileChangeSource: metadata.compileChangeSource,
            compileEditType: metadata.compileEditType,
            visualAnchorSide: metadata.visualAnchorSide,
            workerReplayTargets: metadata.workerReplayTargets,
            originatingGlyphName: glyphName,
            originatingLayerId: drawingId,
            applyPath: ['glyphs', glyphName, 'layers', drawingId],
            ...(applyOldValue !== undefined ? { applyOldValue } : {}),
            applyNewValue,
            applyMode: 'drawing-snapshot' as BatchApplyMode
        });
        const yDrawingJson =
            predecodedYDrawingJson !== undefined
                ? predecodedYDrawingJson
                : (() => {
                      const yDrawingMap = drawingsMap.get(drawingId);
                      return yDrawingMap ? fromYDrawing(yDrawingMap) : null;
                  })();
        if (!yDrawingJson) {
            return [
                buildDrawingSnapshotOp(
                    null,
                    cloneHistoryValue(storageDrawingJson),
                    storageDrawingJson
                )
            ];
        }
        const previousDrawing = yDrawingJson as Record<string, unknown>;
        if (
            !Object.prototype.hasOwnProperty.call(storageDrawingJson, 'name') &&
            Object.prototype.hasOwnProperty.call(previousDrawing, 'name')
        )
            storageDrawingJson.name = cloneHistoryValue(previousDrawing.name);
        if (
            this._shouldUseGranularSingleDrawingSync(
                glyphName,
                drawingId,
                previousDrawing,
                storageDrawingJson
            )
        ) {
            this._adoptIndexedDrawingIds(previousDrawing, storageDrawingJson);
            return this._buildGranularDrawingSyncOperations(
                glyphName,
                drawingId,
                previousDrawing,
                storageDrawingJson,
                metadata
            );
        }
        const sparseDrawingDelta = this._buildSparseDrawingDelta(
            previousDrawing,
            storageDrawingJson,
            drawingId,
            metadata.preserveOmittedFields
        );
        if (!sparseDrawingDelta) return [];
        return [
            buildDrawingSnapshotOp(
                oldValue ?? glyphName,
                newValue ?? label,
                sparseDrawingDelta.delta,
                sparseDrawingDelta.oldValues
            )
        ];
    }
    private _buildGranularDrawingSyncOperations(
        glyphName: string,
        drawingId: string,
        previousDrawing: Record<string, unknown>,
        nextDrawing: Record<string, unknown>,
        metadata: DrawingSyncMetadata
    ): TransactionBufferedOperation[] {
        const basePath: (string | number)[] = [
            'glyphs',
            glyphName,
            'layers',
            drawingId
        ];
        return this._buildGranularValueSyncOperations(
            basePath,
            previousDrawing,
            nextDrawing,
            metadata
        );
    }
    private _buildGranularValueSyncOperations(
        path: (string | number)[],
        previousValue: unknown,
        nextValue: unknown,
        metadata: DrawingSyncMetadata
    ): TransactionBufferedOperation[] {
        if (this._isDeepEqual(previousValue, nextValue)) return [];
        const lastSegment = path[path.length - 1];
        if (
            typeof lastSegment === 'string' &&
            GRANULAR_DRAWING_ARRAY_KEYS.has(lastSegment) &&
            Array.isArray(previousValue) &&
            Array.isArray(nextValue)
        ) {
            return this._buildGranularIndexedArraySyncOperations(
                path,
                lastSegment,
                previousValue,
                nextValue,
                metadata
            );
        }
        if (isPlainRecord(previousValue) && isPlainRecord(nextValue)) {
            const keys = new Set([
                ...Object.keys(previousValue),
                ...Object.keys(nextValue)
            ]);
            const operations: TransactionBufferedOperation[] = [];
            for (const key of keys) {
                if (key === 'id') continue;
                if (
                    metadata.preserveOmittedFields &&
                    !Object.prototype.hasOwnProperty.call(nextValue, key)
                )
                    continue;
                operations.push(
                    ...this._buildGranularValueSyncOperations(
                        [...path, key],
                        previousValue[key],
                        nextValue[key],
                        metadata
                    )
                );
            }
            return operations;
        }
        // Paths have no persisted IDs, so numeric child paths cannot safely
        // replay a contour insertion, deletion, or structural replacement.
        // Keep coordinate-only node edits granular. Unkeyed arrays also have
        // no stable member identity, so a cardinality change replays as one
        // array value.
        if (
            Array.isArray(previousValue) &&
            Array.isArray(nextValue) &&
            previousValue.length === nextValue.length &&
            !(
                lastSegment === 'shapes' &&
                this._haveShapeStructuresChanged(previousValue, nextValue)
            )
        ) {
            const operations: TransactionBufferedOperation[] = [];
            for (let index = 0; index < previousValue.length; index++) {
                operations.push(
                    ...this._buildGranularValueSyncOperations(
                        [...path, index],
                        previousValue[index],
                        nextValue[index],
                        metadata
                    )
                );
            }
            return operations;
        }
        if (previousValue === undefined) {
            return [
                this._createGranularDrawingOperation(
                    'add',
                    path,
                    undefined,
                    nextValue,
                    metadata
                )
            ];
        }
        if (nextValue === undefined) {
            return [
                this._createGranularDrawingOperation(
                    'remove',
                    path,
                    previousValue,
                    undefined,
                    metadata
                )
            ];
        }
        return [
            this._createGranularDrawingOperation(
                'set',
                path,
                previousValue,
                nextValue,
                metadata
            )
        ];
    }
    private _haveShapeStructuresChanged(
        previousShapes: unknown[],
        nextShapes: unknown[]
    ): boolean {
        if (previousShapes.length !== nextShapes.length) return true;
        const shapeSignature = (shape: unknown): string => {
            if (!isPlainRecord(shape)) return typeof shape;
            const record = shape;
            if (Array.isArray(record.nodes)) {
                const booleanFlag = pathHasSubtractionFlag(
                    record.format_specific as
                        | Record<string, ReturnType<typeof JSON.parse>>
                        | undefined
                )
                    ? ':subtraction'
                    : '';
                return `path:${record.nodes.length}:${String(record.closed)}${booleanFlag}`;
            }
            if (typeof record.reference === 'string') return 'component';
            return 'shape';
        };
        return previousShapes.some(
            (shape, index) =>
                shapeSignature(shape) !== shapeSignature(nextShapes[index])
        );
    }
    private _buildGranularIndexedArraySyncOperations(
        path: (string | number)[],
        arrayKey: string,
        previousArray: unknown[],
        nextArray: unknown[],
        metadata: DrawingSyncMetadata
    ): TransactionBufferedOperation[] {
        const replaceWholeArray = (): TransactionBufferedOperation[] => [
            this._createGranularDrawingOperation(
                'set',
                path,
                previousArray,
                nextArray,
                metadata
            )
        ];
        const previousById = this._mapArrayItemsById(previousArray);
        const nextById = this._mapArrayItemsById(nextArray);
        if (!previousById || !nextById) return replaceWholeArray();
        const operations: TransactionBufferedOperation[] = [];
        const previousIds = previousArray.map((item) =>
            String((item as Record<string, unknown>).id)
        );
        const nextIds = nextArray.map((item) =>
            String((item as Record<string, unknown>).id)
        );
        // Indexed positions are not stable when membership or order changes.
        // Replace the collection as one ordered Yjs value so undo and redo
        // restore the same IDs and order rather than replaying shifted indices.
        if (!this._isDeepEqual(previousIds, nextIds))
            return replaceWholeArray();
        nextIds.forEach((id) => {
            const nextItem = nextById.get(id);
            operations.push(
                ...this._buildGranularValueSyncOperations(
                    [...path, id],
                    previousById.get(id),
                    nextItem,
                    metadata
                )
            );
        });
        return operations;
    }
    private _createGranularDrawingOperation(
        op: ChangeOp,
        path: (string | number)[],
        oldValue: unknown,
        newValue: unknown,
        metadata: DrawingSyncMetadata
    ): TransactionBufferedOperation {
        const originatingGlyphName =
            path[0] === 'glyphs' && typeof path[1] === 'string'
                ? path[1]
                : null;
        const originatingDrawingId =
            path[2] === 'layers' && typeof path[3] === 'string'
                ? path[3]
                : null;
        return {
            op,
            path,
            oldValue: cloneHistoryValue(oldValue),
            newValue: cloneHistoryValue(newValue),
            editSource: metadata.editSource ?? null,
            compileChangeSource: metadata.compileChangeSource ?? null,
            compileEditType: metadata.compileEditType ?? null,
            visualAnchorSide: metadata.visualAnchorSide ?? null,
            workerReplayTargets: metadata.workerReplayTargets,
            originatingGlyphName,
            originatingLayerId: originatingDrawingId
        };
    }
    private _mapArrayItemsById(
        items: unknown[]
    ): Map<string, Record<string, unknown>> | null {
        const map = new Map<string, Record<string, unknown>>();
        for (const item of items) {
            if (!isPlainRecord(item)) return null;
            const id = item.id;
            if (typeof id !== 'string' || !id) return null;
            map.set(id, item);
        }
        return map;
    }
    private _adoptIndexedDrawingIds(
        previousDrawing: Record<string, unknown>,
        nextDrawing: Record<string, unknown>,
        replaceExistingIds = false
    ): void {
        this._adoptIndexedArrayIds(
            previousDrawing.anchors,
            nextDrawing.anchors,
            replaceExistingIds
        );
        this._adoptIndexedArrayIds(
            previousDrawing.guides,
            nextDrawing.guides,
            replaceExistingIds
        );
    }
    private _alignReloadShapeIdentities(
        previousShapes: unknown,
        nextShapes: unknown
    ): void {
        if (!Array.isArray(previousShapes) || !Array.isArray(nextShapes))
            return;
        if (previousShapes.length !== nextShapes.length) {
            this._adoptIndexedArrayIds(previousShapes, nextShapes, true);
            return;
        }
        for (let index = 0; index < nextShapes.length; index += 1) {
            const previousShape = previousShapes[index];
            const nextShape = nextShapes[index];
            if (!isPlainRecord(previousShape) || !isPlainRecord(nextShape))
                continue;
            const previousId = previousShape.id;
            if (typeof previousId === 'string' && previousId)
                nextShape.id = previousId;
            else delete nextShape.id;
        }
    }
    private _indexSnapshotGlyphsByName(
        snapshot: unknown
    ): Map<string, Record<string, unknown>> {
        return this._indexSnapshotsByKey(
            this._coerceFontGlyphSnapshots(
                (snapshot as Record<string, unknown> | null)?.glyphs
            ),
            'name'
        );
    }
    private _indexSnapshotDrawingsById(
        layers: unknown
    ): Map<string, Record<string, unknown>> {
        return this._indexSnapshotsByKey(
            this._coerceGlyphDrawingSnapshots(layers),
            'id'
        );
    }
    private _stampLiveShapeIdsOnReloadSnapshots(
        liveSnapshot: unknown,
        previousSnapshot: unknown,
        nextSnapshot: unknown
    ): void {
        const nextGlyphs = this._coerceFontGlyphSnapshots(
            (nextSnapshot as Record<string, unknown> | null)?.glyphs
        );
        const liveByName = this._indexSnapshotGlyphsByName(liveSnapshot);
        const previousByName =
            this._indexSnapshotGlyphsByName(previousSnapshot);
        for (const nextGlyph of nextGlyphs) {
            const name = String(nextGlyph.name || '');
            const liveGlyph = liveByName.get(name);
            const previousGlyph = previousByName.get(name);
            if (!liveGlyph && !previousGlyph) continue;
            const liveDrawings = this._indexSnapshotDrawingsById(
                liveGlyph?.layers
            );
            const previousDrawings = this._indexSnapshotDrawingsById(
                previousGlyph?.layers
            );
            for (const nextDrawing of this._coerceGlyphDrawingSnapshots(
                nextGlyph.layers
            )) {
                const drawingId = String(nextDrawing.id || '');
                const identityShapes =
                    liveDrawings.get(drawingId)?.shapes ??
                    previousDrawings.get(drawingId)?.shapes;
                this._alignReloadShapeIdentities(
                    identityShapes,
                    nextDrawing.shapes
                );
                this._alignReloadShapeIdentities(
                    identityShapes,
                    previousDrawings.get(drawingId)?.shapes
                );
            }
        }
    }
    private _adoptIndexedFontDrawingIds(
        previousSnapshot: unknown,
        nextSnapshot: unknown
    ): void {
        const asRecords = (value: unknown): Array<Record<string, unknown>> =>
            Array.isArray(value) ? value.filter(isPlainRecord) : [];
        const previousStationsById = this._indexSnapshotsByKey(
            asRecords((previousSnapshot as Record<string, unknown>)?.masters),
            'id'
        );
        for (const nextStation of asRecords(
            (nextSnapshot as Record<string, unknown>)?.masters
        )) {
            const previousStation = previousStationsById.get(
                String(nextStation.id || '')
            );
            if (!previousStation) continue;
            if (
                !Object.prototype.hasOwnProperty.call(
                    previousStation,
                    'kerning_rtl'
                ) &&
                isPlainRecord(nextStation.kerning_rtl) &&
                Object.keys(nextStation.kerning_rtl).length === 0
            )
                delete nextStation.kerning_rtl;
            this._adoptIndexedArrayIds(
                previousStation.guides,
                nextStation.guides,
                true
            );
        }
        const previousGlyphsByName =
            this._indexSnapshotGlyphsByName(previousSnapshot);
        for (const nextGlyph of this._coerceFontGlyphSnapshots(
            (nextSnapshot as Record<string, unknown>)?.glyphs
        )) {
            const previousGlyph = previousGlyphsByName.get(
                String(nextGlyph.name || '')
            );
            if (!previousGlyph) continue;
            const previousDrawingsById = this._indexSnapshotDrawingsById(
                previousGlyph.layers
            );
            for (const nextDrawing of this._coerceGlyphDrawingSnapshots(
                nextGlyph.layers
            )) {
                const previousDrawing = previousDrawingsById.get(
                    String(nextDrawing.id || '')
                );
                if (!previousDrawing) continue;
                this._adoptIndexedDrawingIds(
                    previousDrawing,
                    nextDrawing,
                    true
                );
                this._alignReloadShapeIdentities(
                    previousDrawing.shapes,
                    nextDrawing.shapes
                );
            }
        }
    }
    private _adoptGlyphIds(
        previousSnapshot: unknown,
        nextSnapshot: unknown
    ): void {
        const previousByName =
            this._indexSnapshotGlyphsByName(previousSnapshot);
        const usedIds = new Set<string>();
        for (const glyph of previousByName.values()) {
            if (typeof glyph.id === 'string' && glyph.id.length > 0)
                usedIds.add(glyph.id);
        }
        for (const nextGlyph of this._coerceFontGlyphSnapshots(
            (nextSnapshot as Record<string, unknown>)?.glyphs
        )) {
            const previousGlyph = previousByName.get(
                String(nextGlyph.name || '')
            );
            if (previousGlyph && typeof previousGlyph.id === 'string') {
                nextGlyph.id = previousGlyph.id;
                usedIds.add(previousGlyph.id);
                continue;
            }
            const incomingId =
                typeof nextGlyph.id === 'string' ? nextGlyph.id : '';
            if (!incomingId || usedIds.has(incomingId)) {
                delete nextGlyph.id;
                usedIds.add(ensureImmutableGlyphId(nextGlyph));
                continue;
            }
            usedIds.add(incomingId);
        }
    }
    private _preserveLiveCoreKeysAbsentFromSource(
        incomingSnapshot: unknown,
        previousSnapshot: unknown,
        nextSnapshot: unknown
    ): void {
        const incoming = isPlainRecord(incomingSnapshot)
            ? incomingSnapshot
            : null;
        const previous = isPlainRecord(previousSnapshot)
            ? previousSnapshot
            : null;
        const next = isPlainRecord(nextSnapshot) ? nextSnapshot : null;
        if (!previous || !next) return;
        for (const key of [CORE_GLYPH_CATALOG_KEY, CORE_CODEPOINT_INDEX_KEY]) {
            if (incoming && Object.prototype.hasOwnProperty.call(incoming, key))
                continue;
            if (Object.prototype.hasOwnProperty.call(previous, key))
                next[key] = previous[key];
            else delete next[key];
        }
    }
    private _omitLiveOnlyModelKeys(
        nextSnapshot: unknown,
        previousSnapshot: unknown,
        liveSnapshot: unknown
    ): void {
        const omitFromRecord = (
            nextRecord: Record<string, unknown>,
            previousRecord: Record<string, unknown> | null,
            liveRecord: Record<string, unknown> | null
        ): void => {
            if (!liveRecord) return;
            for (const key of Object.keys(nextRecord)) {
                const previousHasKey =
                    !!previousRecord &&
                    Object.prototype.hasOwnProperty.call(previousRecord, key);
                const liveHasKey = Object.prototype.hasOwnProperty.call(
                    liveRecord,
                    key
                );
                if (!previousHasKey && liveHasKey) {
                    delete nextRecord[key];
                    continue;
                }
                const nextValue = nextRecord[key];
                if (isPlainRecord(nextValue)) {
                    const prevChild = previousRecord?.[key];
                    const liveChild = liveRecord[key];
                    omitFromRecord(
                        nextValue,
                        isPlainRecord(prevChild) ? prevChild : null,
                        isPlainRecord(liveChild) ? liveChild : null
                    );
                }
            }
        };
        const nextFont = nextSnapshot as Record<string, unknown> | null;
        if (!nextFont || !previousSnapshot || !liveSnapshot) return;
        const previousByName =
            this._indexSnapshotGlyphsByName(previousSnapshot);
        const liveByName = this._indexSnapshotGlyphsByName(liveSnapshot);
        for (const nextGlyph of this._coerceFontGlyphSnapshots(
            nextFont.glyphs
        )) {
            const name = String(nextGlyph.name || '');
            const prevGlyph = previousByName.get(name) ?? null;
            const liveGlyph = liveByName.get(name) ?? null;
            omitFromRecord(nextGlyph, prevGlyph, liveGlyph);
            const previousDrawingsById = this._indexSnapshotDrawingsById(
                prevGlyph?.layers
            );
            const liveDrawingsById = this._indexSnapshotDrawingsById(
                liveGlyph?.layers
            );
            for (const nextDrawing of this._coerceGlyphDrawingSnapshots(
                nextGlyph.layers
            )) {
                const id = String(nextDrawing.id || '');
                omitFromRecord(
                    nextDrawing,
                    previousDrawingsById.get(id) ?? null,
                    liveDrawingsById.get(id) ?? null
                );
            }
        }
    }
    private _adoptIndexedArrayIds(
        previousValue: unknown,
        nextValue: unknown,
        replaceExistingIds = false
    ): void {
        if (!Array.isArray(previousValue) || !Array.isArray(nextValue)) return;
        nextValue.forEach((nextItem, index) => {
            const previousItem = previousValue[index];
            if (!isPlainRecord(nextItem) || !isPlainRecord(previousItem))
                return;
            if (
                (replaceExistingIds || !nextItem.id) &&
                typeof previousItem.id === 'string'
            )
                nextItem.id = previousItem.id;
        });
    }
    private _isCompleteDrawingSnapshot(
        nextDrawing: Record<string, unknown>
    ): boolean {
        return (
            Object.prototype.hasOwnProperty.call(nextDrawing, 'width') &&
            Object.prototype.hasOwnProperty.call(nextDrawing, 'master') &&
            Object.prototype.hasOwnProperty.call(nextDrawing, 'shapes')
        );
    }
    private _shouldUseGranularSingleDrawingSync(
        glyphName: string,
        drawingId: string,
        previousDrawing: Record<string, unknown>,
        nextDrawing: Record<string, unknown>
    ): boolean {
        if (this._hasBufferedDrawingRootOperation(glyphName, drawingId))
            return false;
        // Partial drawing fragments must stay on the sparse drawing-delta path so
        // omitted fields remain untouched. Granular sync is only safe for
        // complete drawing snapshots that carry the drawing's core fields.
        if (!this._isCompleteDrawingSnapshot(nextDrawing)) return false;
        return true;
    }
    private _hasBufferedDrawingRootOperation(
        glyphName: string,
        drawingId: string
    ): boolean {
        return this._txBufferedOperations.some((operation) => {
            if (operation.path.length !== 4) return false;
            return (
                operation.path[0] === 'glyphs' &&
                operation.path[1] === glyphName &&
                operation.path[2] === 'layers' &&
                operation.path[3] === drawingId
            );
        });
    }
    private _buildSparseDrawingDelta(
        previousDrawing: Record<string, unknown> | null,
        nextDrawing: Record<string, unknown>,
        drawingId: string,
        preserveOmittedFields = false
    ): {
        delta: Record<string, unknown>;
        oldValues: Record<string, unknown>;
    } | null {
        return buildDrawingDiffDeltaWithOldValues(
            nextDrawing,
            previousDrawing,
            drawingId,
            cloneHistoryValue,
            {
                preserveOmittedFields,
                isEqual: (left, right) => this._isDeepEqual(left, right)
            }
        );
    }
    /**
     * Sync multiple glyph JSON payloads into Y.Doc in one transaction.
     * This keeps paired root/component edits aligned as a single undo step.
     */
    syncGlyphsFromJson(
        glyphNames: string[],
        label: string,
        oldValue?: string,
        newValue?: string,
        drawingId?: string | null,
        visualAnchorSide?: 'left' | 'right' | null,
        workerReplayTargets?: WorkerReplayTarget[],
        editSource?: string | null,
        compileChangeSource?: string | null,
        compileEditType?: string | null,
        previousGlyphSnapshots?: Record<string, Record<string, unknown>>
    ): void {
        if (!this._docView() || this._suppressRecording || this._isSyncing)
            return;
        assertCompileStamp(compileChangeSource, compileEditType);
        this._assertLocalWriteAllowed(label ? `edit “${label}”` : 'edit');
        assertCloudAssetMutable();
        const uniqueGlyphNames = Array.from(
            new Set(glyphNames.filter((name) => typeof name === 'string'))
        );
        if (!uniqueGlyphNames.length) return;
        if (this._sparseSession) {
            for (const glyphName of uniqueGlyphNames)
                this._assertSparseWriteClosureResident(['glyphs', glyphName]);
        }
        // Fast path: single glyph + known drawing → compare and sync only
        // the affected drawing, avoiding full-glyph JSON reconstruction,
        // deep-equality checks, and cloning.
        if (uniqueGlyphNames.length === 1 && drawingId) {
            if (
                this._trySyncSingleDrawing(
                    uniqueGlyphNames[0],
                    drawingId,
                    label,
                    oldValue!,
                    newValue!,
                    visualAnchorSide,
                    workerReplayTargets,
                    editSource,
                    compileChangeSource,
                    compileEditType
                )
            )
                return;
        }
        const glyphs = (this._docView() as Unsafe).glyphs;
        if (!Array.isArray(glyphs)) return;
        const targets: Array<{
            glyphName: string;
            previousGlyphJson: Record<string, unknown>;
            glyphJson: Record<string, unknown>;
        }> = [];
        for (const glyphName of uniqueGlyphNames) {
            const glyphJson = this._findFontJsonGlyphByName(
                glyphs,
                glyphName
            ) as Record<string, unknown> | undefined;
            if (!glyphJson) continue;
            const glyphMap = this._glyphMapForName(glyphName);
            if (!glyphMap) continue;
            const yGlyphJson = this._readNormalizedGlyphSnapshotFromYDoc(
                glyphName,
                { existingGlyph: glyphJson }
            );
            if (!yGlyphJson) continue;
            const storageGlyphJson = this._prepareStorageValue(
                glyphJson
            ) as Record<string, unknown>;
            if (this._isDeepEqual(yGlyphJson, storageGlyphJson)) continue;
            const previousGlyphJson = previousGlyphSnapshots?.[glyphName]
                ? cloneHistoryValue(previousGlyphSnapshots[glyphName])
                : cloneHistoryValue(yGlyphJson);
            targets.push({
                glyphName,
                previousGlyphJson,
                glyphJson: storageGlyphJson
            });
        }
        if (!targets.length) return;
        const undoScope = this._deriveBulkUndoScope(targets, drawingId ?? null);
        this._queueOrCommitOperations(
            targets.map((target) => {
                const glyphDrawings = (target.glyphJson.layers ?? []) as Array<
                    Record<string, unknown>
                >;
                const previousGlyphDrawings = Array.isArray(
                    target.previousGlyphJson.layers
                )
                    ? (target.previousGlyphJson.layers as Array<
                          Record<string, unknown>
                      >)
                    : [];
                // A drawing id whose JSON is already gone is a structural
                // delete. Drawing scope would apply the transaction label as
                // a delta and leave the Y drawing in place.
                const syncDrawingId =
                    drawingId &&
                    glyphDrawings.some(
                        (drawing: Record<string, unknown>) =>
                            drawing.id === drawingId
                    )
                        ? drawingId
                        : null;
                const glyphSnapshot = this._normalizeGlyphSnapshot(
                    target.glyphJson,
                    target.previousGlyphJson
                );
                const previousGlyphSnapshot = this._normalizeGlyphSnapshot(
                    target.previousGlyphJson
                );
                const drawingSnapshot = syncDrawingId
                    ? this._normalizeDrawingSnapshot(
                          syncDrawingId,
                          glyphDrawings.find(
                              (drawing: Record<string, unknown>) =>
                                  drawing.id === syncDrawingId
                          ),
                          previousGlyphDrawings.find(
                              (drawing: Record<string, unknown>) =>
                                  drawing.id === syncDrawingId
                          )
                      )
                    : undefined;
                const previousDrawingSnapshot = syncDrawingId
                    ? previousGlyphDrawings.find(
                          (drawing: Record<string, unknown>) =>
                              drawing.id === syncDrawingId
                      )
                    : undefined;
                const isDrawingScope = undoScope === 'layer' && !!syncDrawingId;
                const originatingDrawingId =
                    syncDrawingId ??
                    (Array.isArray(target.glyphJson.layers)
                        ? String(
                              (
                                  target.glyphJson.layers as Array<
                                      Record<string, unknown>
                                  >
                              ).find((drawing) => drawing?.id)?.id ?? ''
                          ) || null
                        : null);
                const drawingPathId = syncDrawingId ?? drawingId ?? '';
                return {
                    op: 'set' as ChangeOp,
                    path: isDrawingScope
                        ? ['glyphs', target.glyphName, 'layers', drawingPathId]
                        : ['glyphs', target.glyphName],
                    oldValue:
                        undoScope === 'font'
                            ? target.previousGlyphJson
                            : cloneHistoryValue(oldValue ?? target.glyphName),
                    newValue:
                        undoScope === 'font'
                            ? cloneHistoryValue(target.glyphJson)
                            : cloneHistoryValue(newValue ?? label),
                    editSource: editSource ?? compileChangeSource ?? null,
                    compileChangeSource,
                    compileEditType,
                    visualAnchorSide,
                    workerReplayTargets,
                    originatingGlyphName: target.glyphName,
                    originatingLayerId: originatingDrawingId,
                    applyPath: isDrawingScope
                        ? ['glyphs', target.glyphName, 'layers', drawingPathId]
                        : ['glyphs', target.glyphName],
                    applyOldValue: isDrawingScope
                        ? previousDrawingSnapshot
                        : previousGlyphSnapshot,
                    applyNewValue: isDrawingScope
                        ? drawingSnapshot
                        : glyphSnapshot,
                    applyMode: isDrawingScope
                        ? 'drawing-snapshot'
                        : 'glyph-snapshot'
                };
            }),
            label
        );
        console.log(
            `Glyph sync committed for ${targets.map((target) => target.glyphName).join(', ')} (${label})`
        );
    }
    /**
     * Instead of reconstructing the entire glyph from the Y.Doc,
     * deep-comparing the whole glyph, and cloning it multiple times,
     * this only touches the one affected drawing — dramatically reducing
     * JSON serialization overhead for point-move operations.
     *
     * Returns true if the fast path handled the sync (even if no
     * changes were found), false if the caller should fall back to
     * the full glyph path.
     */
    private _trySyncSingleDrawing(
        glyphName: string,
        drawingId: string,
        label: string,
        oldValue?: string,
        newValue?: string,
        visualAnchorSide?: 'left' | 'right' | null,
        workerReplayTargets?: WorkerReplayTarget[],
        editSource?: string | null,
        compileChangeSource?: string | null,
        compileEditType?: string | null,
        preserveOmittedFields = false
    ): boolean {
        const glyphs = (this._docView() as Unsafe).glyphs;
        if (!Array.isArray(glyphs)) return false;
        const drawingJson = this._resolveDrawingJson(
            glyphs,
            glyphName,
            drawingId
        );
        if (!drawingJson) return false;
        const operations = this._collectDrawingSyncOperations(
            glyphName,
            drawingId,
            drawingJson,
            label,
            oldValue,
            newValue,
            {
                editSource,
                compileChangeSource,
                compileEditType,
                visualAnchorSide,
                workerReplayTargets,
                preserveOmittedFields,
                throwOnMissingShard: false
            }
        );
        if (!operations) return false;
        if (!operations.length) return true;
        this._queueOrCommitOperations(operations, label);
        console.log(
            `Glyph sync committed for ${glyphName} drawing ${drawingId} (${label}) [fast path]`
        );
        return true;
    }
    // ── Undo / Redo ──────────────────────────────────────────────
    /**
     * Undo the most recently applied history item on the given surface.
     *
     * YJS_ONLY: History replay is the only undo engine; it emits a canonical
     * binary Yjs update into the standard post-commit funnel.
     */
    undo(
        glyphName?: string,
        drawingId?: string | null,
        historyTargetKey?: string | null,
        surface?: HistoryUndoSurface | null
    ): UndoRedoResult | null {
        return this._replayHistoryAction(
            'undo',
            glyphName,
            drawingId,
            historyTargetKey,
            surface
        );
    }
    /** Redo the most recently undone history item on the given surface. */
    redo(
        glyphName?: string,
        drawingId?: string | null,
        historyTargetKey?: string | null,
        surface?: HistoryUndoSurface | null
    ): UndoRedoResult | null {
        return this._replayHistoryAction(
            'redo',
            glyphName,
            drawingId,
            historyTargetKey,
            surface
        );
    }
    /** Check if undo is available. */
    canUndo(
        glyphName?: string,
        drawingId?: string | null,
        historyTargetKey?: string | null,
        surface?: HistoryUndoSurface | null
    ): boolean {
        return this._canReplayHistoryAction(
            'undo',
            glyphName,
            drawingId,
            historyTargetKey,
            surface
        );
    }
    /** Check if redo is available. */
    canRedo(
        glyphName?: string,
        drawingId?: string | null,
        historyTargetKey?: string | null,
        surface?: HistoryUndoSurface | null
    ): boolean {
        return this._canReplayHistoryAction(
            'redo',
            glyphName,
            drawingId,
            historyTargetKey,
            surface
        );
    }
    private _getReplayEligibility(
        historyItem: HistoryStackItem,
        historyAction: 'undo' | 'redo'
    ): 'ok' | 'collaborator-edit' | 'own-overlap' | 'not-replayable' {
        if (this._historyItemOverlapsLaterCollaboratorEdit(historyItem))
            return 'collaborator-edit';
        if (
            this._historyItemOverlapsLaterActiveOwnItem(
                historyItem,
                historyAction
            )
        )
            return 'own-overlap';
        if (!this._canReplayHistoryItem(historyItem, historyAction))
            return 'not-replayable';
        return 'ok';
    }
    private _canReplayHistoryAction(
        historyAction: 'undo' | 'redo',
        glyphName?: string,
        drawingId?: string | null,
        historyTargetKey?: string | null,
        surface?: HistoryUndoSurface | null
    ): boolean {
        const historyItem = this._resolveUndoHistoryItem(
            glyphName,
            drawingId,
            historyAction,
            historyTargetKey,
            surface
        );
        if (!historyItem) return false;
        const eligibility = this._getReplayEligibility(
            historyItem,
            historyAction
        );
        // Collaborator-edit-blocked items stay enabled so invoking undo/redo
        // announces HistoryReplayProblem (author-only undo).
        return eligibility === 'ok' || eligibility === 'collaborator-edit';
    }
    private _replayHistoryAction(
        historyAction: 'undo' | 'redo',
        glyphName: string | undefined,
        drawingId: string | null | undefined,
        historyTargetKey: string | null | undefined,
        surface: HistoryUndoSurface | null | undefined
    ): UndoRedoResult | null {
        // The editor commits what it holds before it asks for an undo; a
        // commit made here, after the replay wrote, would undo the undo.
        return this._withGlyphModelRebuild(
            'history-replay',
            null,
            () =>
                this._replayHistoryActionInScope(
                    historyAction,
                    glyphName,
                    drawingId,
                    historyTargetKey,
                    surface
                ),
            { runBeforeListeners: false }
        );
    }
    private _replayHistoryActionInScope(
        historyAction: 'undo' | 'redo',
        glyphName: string | undefined,
        drawingId: string | null | undefined,
        historyTargetKey: string | null | undefined,
        surface: HistoryUndoSurface | null | undefined
    ): UndoRedoResult | null {
        // Refused before the history moves: nothing is undone or redone.
        this._assertLocalWriteAllowed(historyAction);
        // A tick after undo must start a new history item, not extend the
        // one just undone; the held cloud send also goes out first.
        void this._editBursts.finalizeAll();
        const historyItem = this._resolveUndoHistoryItem(
            glyphName,
            drawingId,
            historyAction,
            historyTargetKey,
            surface
        );
        if (!historyItem) return null;
        const eligibility = this._getReplayEligibility(
            historyItem,
            historyAction
        );
        if (eligibility === 'collaborator-edit') {
            console.warn(
                `Skipping ${historyAction}: a collaborator changed the same data after history item ${historyItem.id}`
            );
            this._announceHistoryReplayProblem({
                kind: 'blocked',
                reason: 'collaborator-edit',
                historyAction,
                historyItemId: historyItem.id
            });
            return null;
        }
        if (eligibility === 'own-overlap') {
            console.warn(
                `Skipping ${historyAction}: a newer active edit on another surface overlaps history item ${historyItem.id}`
            );
            return null;
        }
        if (eligibility === 'not-replayable') {
            console.warn(
                `Skipping ${historyAction}: history item ${historyItem.id} has no replayable values`
            );
            return null;
        }
        // Every document the replay writes is resolved and checked before
        // the history moves or anything is written; a refusal leaves both
        // as they are. Suspend eviction across preparation and replay so
        // multi-glyph items do not thrash dormant glyph Y.Docs.
        return this._withGlyphEvictionSuspended(() => {
            let pushedApplyKind = false;
            try {
                const prepared = this._prepareHistoryReplay(
                    historyItem,
                    historyAction
                );
                if (!prepared) return null;
                const target = this._targetFromHistoryItem(
                    historyItem,
                    glyphName ?? null,
                    drawingId ?? null
                );
                const scope = this._scopeForTarget(target);
                const documentIds = this._documentIdsForHistoryItem(
                    historyItem,
                    this._documentIdForUndoTarget(target)
                );
                const localUpdateBaselines =
                    this._captureDocumentBaselines(documentIds);
                this._pushApplyKind(ApplyKind.UndoRedo);
                pushedApplyKind = true;
                const timestamp = Date.now();
                const metadataEntries = getSemanticEntriesForHistoryItem(
                    historyItem,
                    historyAction,
                    historyItem.id,
                    timestamp,
                    this.windowId,
                    this._getWindowRoleLabel()
                );
                if (!metadataEntries?.length && !target.glyphName) return null;
                const workerReplayTargets = normalizeWorkerReplayTargets([
                    ...historyItem.workerReplayTargets,
                    ...(target.glyphName && target.layerId
                        ? [
                              {
                                  glyphName: target.glyphName,
                                  layerId: target.layerId
                              }
                          ]
                        : [])
                ]);
                // Log entry before replay so it's available when the Y.Doc
                // update event fires and WindowSync broadcasts it.
                const entry = this._createSyntheticLogEntry({
                    timestamp,
                    historyItemId: undefined,
                    historyAction,
                    targetHistoryItemId: historyItem.id,
                    transactionLabel:
                        historyAction === 'undo' ? 'Undo' : 'Redo',
                    undoScope: scope,
                    path:
                        scope === 'layer' && target.glyphName && target.layerId
                            ? joinPathWithGlyphSeparator([
                                  'glyphs',
                                  target.glyphName,
                                  'layers',
                                  target.layerId
                              ])
                            : scope === 'glyph' && target.glyphName
                              ? joinPathWithGlyphSeparator([
                                    'glyphs',
                                    target.glyphName
                                ])
                              : 'font',
                    newValue: historyAction,
                    workerReplayTargets,
                    semanticChangeLogEntries: metadataEntries ?? undefined
                });
                this._appendChangeLogEntry(entry);
                const loggedEntryIndex = this._changeLog.length - 1;
                const loggedEntry = this._changeLog[loggedEntryIndex];
                const nameMaps = this._replayMayMutateGlyphNameMaps(prepared)
                    ? this._snapshotGlyphNameMaps()
                    : null;
                const committed: Array<[string, ChangeLogEntry[]]> = [];
                const replayBucketGlyphIds = this._isApplyingRemote
                    ? []
                    : prepared.buckets
                          .map(([documentId]) =>
                              glyphIdFromDocumentId(documentId)
                          )
                          .filter((id): id is string => Boolean(id));
                const preStampedTokens =
                    this._allocateGlyphRevisionTokens(replayBucketGlyphIds);
                const preStampedByGlyphId = new Map(
                    preStampedTokens.map((token) => [
                        token.glyphId,
                        token.revision
                    ])
                );
                const replaySession: Extract<
                    HistoryReplaySessionState,
                    { kind: 'replaying' }
                > = {
                    kind: 'replaying',
                    baselines: localUpdateBaselines,
                    dependentTargets: [],
                    dependentRollbacks: [],
                    preStampedByGlyphId
                };
                this._historyReplaySession = replaySession;
                let writtenTargets: WorkerReplayTarget[] = [];
                let dependentTargets: WorkerReplayTarget[];
                let dependentRollbacks: HistoryReplayDependentRollback[];
                let failure: { error: unknown } | null = null;
                const syncedTargets = new Set<string>();
                try {
                    writtenTargets = this._applyHistoryItem(
                        historyItem,
                        historyAction,
                        prepared,
                        committed,
                        syncedTargets,
                        preStampedByGlyphId
                    );
                } catch (error) {
                    failure = { error };
                } finally {
                    dependentTargets = replaySession.dependentTargets;
                    dependentRollbacks = replaySession.dependentRollbacks;
                    this._historyReplaySession = { kind: 'idle' };
                }
                if (failure) {
                    this._abandonHistoryReplay(
                        {
                            historyAction,
                            historyItemId: historyItem.id,
                            prepared,
                            committed,
                            nameMaps,
                            loggedEntry,
                            loggedEntryIndex,
                            baselines: localUpdateBaselines,
                            dependentTargets,
                            dependentRollbacks
                        },
                        failure.error
                    );
                    throw failure.error;
                }
                this._noteDependentTargetsOnHistoryEntry(
                    loggedEntryIndex,
                    dependentTargets
                );
                const combinedReplayTargets = writtenTargets.length
                    ? normalizeWorkerReplayTargets([
                          ...(workerReplayTargets ?? []),
                          ...writtenTargets
                      ])
                    : workerReplayTargets;
                const drawingSyncTargets =
                    this._historyReplayDrawingSyncTargets(
                        historyItem,
                        scope,
                        combinedReplayTargets,
                        prepared.resettleDerivedDrawings,
                        prepared.replayEntries,
                        syncedTargets
                    );
                if (drawingSyncTargets) {
                    // CT-30: Skip re-syncing targets already synced from Y.Doc
                    // during _applyHistoryItem and not subsequently mutated.
                    const unsyncedDrawingTargets = drawingSyncTargets.filter(
                        (t) =>
                            !syncedTargets.has(`${t.glyphName}\0${t.layerId}`)
                    );
                    if (unsyncedDrawingTargets.length > 0)
                        this._syncJsonFromYDoc(unsyncedDrawingTargets);
                } else {
                    if (metadataEntries?.length)
                        this._syncRemoteJsonFromYDoc(
                            metadataEntries,
                            syncedTargets
                        );
                    else this._syncRemoteJsonFromYDoc([entry], syncedTargets);
                    if (dependentTargets.length) {
                        const patchableDependents = dependentTargets.filter(
                            (target) =>
                                !syncedTargets.has(
                                    `${target.glyphName}\0${target.layerId}`
                                ) && this._canPatchDrawingFromYDoc(target)
                        );
                        if (patchableDependents.length)
                            this._syncJsonFromYDoc(patchableDependents);
                    }
                }
                const syncedEntries = metadataEntries?.length
                    ? metadataEntries
                    : [entry];
                this._onAfterSync?.(
                    drawingSyncTargets
                        ? { drawingScoped: true, syncedEntries }
                        : { syncedEntries }
                );
                this._onDirty?.();
                if (!this._isApplyingRemote) {
                    const sentGlyphIds = this._glyphIdsFromDocumentIds(
                        localUpdateBaselines
                    ).filter((glyphId) =>
                        this.hasUnsentLocalUpdates(`glyph:${glyphId}`)
                    );
                    const sentGlyphIdSet = new Set(sentGlyphIds);
                    const allPreStampedTokens = [
                        ...preStampedByGlyphId.entries()
                    ].map(([glyphId, revision]) => ({ glyphId, revision }));
                    // Reuse pre-stamped tokens whenever every token stamped
                    // during replay (including any multi-glyph commit range)
                    // belongs to a glyph actually being sent; any remaining
                    // glyphs are lazily stamped by `_withGlyphRevisionCatchUp`.
                    const reusePreStampedTokens =
                        allPreStampedTokens.length > 0 &&
                        allPreStampedTokens.every((token) =>
                            sentGlyphIdSet.has(token.glyphId)
                        );
                    this._withGlyphRevisionCatchUp(
                        sentGlyphIds,
                        () =>
                            this._emitCanonicalLocalUpdatesSince(
                                localUpdateBaselines
                            ),
                        reusePreStampedTokens ? allPreStampedTokens : undefined
                    );
                }
                this._flushDestroyedGlyphDocs();
                return {
                    scope,
                    glyphName: target.glyphName,
                    layerId: target.layerId,
                    historyItem
                };
            } finally {
                if (pushedApplyKind) this._popApplyKind();
            }
        });
    }
    /**
     * Drawing-patch the JSON shadow when every path the item touched lives
     * under a patchable drawing covered by the replay targets; otherwise the
     * caller falls back to semantic-entry sync.
     */
    private _historyReplayDrawingSyncTargets(
        historyItem: HistoryStackItem,
        scope: UndoScope,
        workerReplayTargets: WorkerReplayTarget[],
        resettleDerivedDrawings = false,
        originEntries?: ChangeLogEntry[],
        alreadySyncedTargets?: ReadonlySet<string>
    ): WorkerReplayTarget[] | null {
        if (scope !== 'layer' || !workerReplayTargets.length) return null;
        if (
            !workerReplayTargets.every(
                (replayTarget) =>
                    alreadySyncedTargets?.has(
                        `${replayTarget.glyphName}\0${replayTarget.layerId}`
                    ) || this._canPatchDrawingFromYDoc(replayTarget)
            )
        )
            return null;
        const coveredDrawingKeys = new Set(
            workerReplayTargets.map((replayTarget) =>
                getDrawingTouchKey(replayTarget.glyphName, replayTarget.layerId)
            )
        );
        const pathsToCheck = resettleDerivedDrawings
            ? (originEntries ?? this._getOriginHistoryEntries(historyItem)).map(
                  (entry) => entry.path
              )
            : historyItem.touchedPaths;
        const everyPathCovered =
            pathsToCheck.length > 0 &&
            pathsToCheck.every((path) =>
                coveredDrawingKeys.has(
                    getDrawingTouchKey(
                        deriveGlyphNameFromPath(path),
                        deriveDrawingIdFromPath(path)
                    )
                )
            );
        return everyPathCovered ? workerReplayTargets : null;
    }
    /** Public JSON of a glyph or drawing root, or null when absent. */
    private _readReplaySnapshot(entryPath: string): unknown {
        const path = this._toYDocPath(this._parseEntryPath(entryPath));
        if (this._isGlyphRootPath(path)) {
            return this._readNormalizedGlyphSnapshotFromYDoc(String(path[1]), {
                ignoreExisting: true
            });
        }
        const value = this.getYValue(path);
        return value instanceof Y.Map ? fromYType(value) : null;
    }
    /**
     * Envelopes may omit glyph/drawing snapshot bodies to stay under the
     * packet limit. The receiver reads them from its own Y.Doc around the
     * apply so the history item stays replayable.
     */
    private _withRemoteReplaySnapshots(
        entries: ChangeLogEntry[],
        snapshotFillEntries: ChangeLogEntry[],
        snapshotsBefore: unknown[]
    ): ChangeLogEntry[] {
        if (!snapshotFillEntries.length) return entries;
        const fillIndexByEntry = new Map<ChangeLogEntry, number>();
        for (let i = 0; i < snapshotFillEntries.length; i += 1)
            fillIndexByEntry.set(snapshotFillEntries[i], i);
        return entries.map((entry) => {
            const index = fillIndexByEntry.get(entry);
            if (index === undefined) return entry;
            const before = snapshotsBefore[index];
            const after = this._readReplaySnapshot(entry.path);
            if (this._isDeepEqual(before, after)) return entry;
            return { ...entry, replayOldValue: before, replayNewValue: after };
        });
    }
    // ── Cross-window ─────────────────────────────────────────────
    /**
     * Apply a remote Y.Doc update from another window.
     * Optionally import accompanying change log entries.
     *
     * YJS_ONLY (binary): The remote binary Yjs update is applied and
     * the worker also receives it via _yjsWorkerCallback.
     * Remote JSON/model sync must stay branch-scoped: top-level keys, glyphs,
     * and drawings are patched from the authoritative Y.Doc without any full
     * yDocToJson rebuild on the receiving window hot path.
     */
    /**
     * Make this font read-only (`reason`, a sentence saying why, carried by
     * every refused edit’s error and shown to the user once per read-only
     * period) or writable again (null). While it
     * is read-only every local write is refused with `ReadOnlyFontError`
     * before anything changes: commits (editor edits and Python scripts),
     * undo and redo, live preview writes and the font worker’s packets.
     * Updates from collaborators still apply. This is not the broken mark:
     * no document is damaged.
     *
     * Each change (read-only to writable, writable to read-only, or a new
     * reason) is told to `onReadOnlyChanged` listeners after it takes
     * effect; setting the current state again tells no one. Writable again
     * (null), and destroy, end the read-only period: the UI forgets that it
     * showed the reason, so the next read-only period shows it again. A
     * listener that throws does not undo the change; every listener still
     * runs and the first error is rethrown.
     */
    setReadOnly(reason: string | null): void {
        if (reason !== null && (typeof reason !== 'string' || !reason.trim())) {
            throw new TypeError(
                'A read-only font needs a reason to show with refused edits.'
            );
        }
        const errors = this._changeReadOnlyReason(reason);
        if (errors.length) {
            for (const error of errors.slice(1)) {
                console.error(
                    'A listener failed when the font’s read-only state changed',
                    error
                );
            }
            throw errors[0];
        }
    }
    /**
     * Register a callback for each change of this font’s read-only state
     * (setReadOnly, destroy): the new reason, or null once it is writable
     * again. Returns the unsubscribe function.
     */
    onReadOnlyChanged(listener: ReadOnlyChangedListener): () => void {
        this._readOnlyChangedListeners.add(listener);
        return () => {
            this._readOnlyChangedListeners.delete(listener);
        };
    }
    /** Set the read-only reason and tell listeners; returns their errors. */
    private _changeReadOnlyReason(reason: string | null): unknown[] {
        if (this._readOnlyReason === reason) return [];
        this._readOnlyReason = reason;
        const errors: unknown[] = [];
        for (const listener of [...this._readOnlyChangedListeners]) {
            // A listener changed the state again: that nested change has
            // already told every listener the newer state, so the rest must
            // not hear this stale one after it.
            if (this._readOnlyReason !== reason) break;
            try {
                listener(reason);
            } catch (error) {
                errors.push(error);
            }
        }
        if (
            this._readOnlyReason === null &&
            !this._destroyed &&
            this._retiredLayoutForwarding
        )
            this._scheduleRetiredForward();
        return errors;
    }
    /** True while local writes to this font are refused (setReadOnly). */
    isReadOnly(): boolean {
        return this._readOnlyReason !== null;
    }
    /** Throws `ReadOnlyFontError` while this font is read-only. */
    assertLocalWriteAllowed(context: string): void {
        this._assertLocalWriteAllowed(context);
    }
    /** Throws `ReadOnlyFontError` while this font is read-only. */
    private _assertLocalWriteAllowed(context: string): void {
        if (this._readOnlyReason !== null)
            throw new ReadOnlyFontError(this._readOnlyReason, context);
    }
    /** Record that `documentId` lost an update; it refuses edits from now on. */
    markDocumentBroken(documentId: string, error: Error): void {
        // Kept by id too: a document this window does not hold yet is
        // refused when it loads, never recorded against font-core.
        markDocumentBroken(
            this._docForId(documentId),
            documentId,
            error,
            this._brokenScope
        );
    }
    /** True when `documentId` tripped a gate in this font session. */
    isDocumentIdBroken(documentId: string): boolean {
        return isDocumentIdBroken(this._brokenScope, documentId);
    }
    /** Throws when `documentId` is broken: nothing may load or write it. */
    private _assertDocumentIdWritable(documentId: string): void {
        assertDocumentWritable(null, documentId, this._brokenScope);
    }
    applyRemoteUpdate(
        update: Uint8Array | readonly Uint8Array[],
        remoteEntries?: ChangeLogEntry[],
        remoteCollaborationMessages?: CollaborationMessageEnvelope[],
        documentId?: string,
        options?: ApplyRemoteUpdateOptions
    ): boolean {
        // A linked window's edit is this user's own, made before the
        // read-only state reached that window: refused here like an edit
        // made in this window, before anything changes. A collaborator's
        // update still applies.
        if (options?.fromLinkedWindow)
            this._assertLocalWriteAllowed('edit in another window');
        const changed = this._withGlyphModelRebuild(
            'remote-update',
            this._glyphNamesForRebuildHint(documentId, remoteEntries),
            () =>
                this._applyRemoteUpdate(
                    update,
                    remoteEntries,
                    remoteCollaborationMessages,
                    documentId,
                    options
                )
        );
        this._flushStrandedOutboxes();
        return changed;
    }
    private _applyRemoteUpdate(
        update: Uint8Array | readonly Uint8Array[],
        remoteEntries?: ChangeLogEntry[],
        remoteCollaborationMessages?: CollaborationMessageEnvelope[],
        documentId?: string,
        options?: ApplyRemoteUpdateOptions
    ): boolean {
        const parts = Array.isArray(update)
            ? update.filter((u) => u?.byteLength > 0)
            : update?.length
              ? [update]
              : [];
        if (!parts.length) return false;
        const captureInUndo = options?.captureInUndo !== false;
        if (documentId && this._getRetiredLayoutDocs()?.has(documentId))
            return this._applyRetiredLayoutUpdate(documentId, parts);
        if (this._isReleasedLayoutRoom(documentId)) return false;
        this._pushApplyKind(ApplyKind.Remote);
        try {
            this._ensureDoc();
            const describedEntries = remoteEntries?.length
                ? remoteEntries
                : (remoteCollaborationMessages?.flatMap((message) =>
                      createChangeLogEntriesFromCollaborationMessageEnvelope(
                          message,
                          {
                              windowRoleLabel: this._getWindowRoleLabel(),
                              localWindowId: this.windowId
                          }
                      )
                  ) ?? []);
            // Envelope fitting replaced the glyph lists of these with
            // “every glyph of the packet’s document changed”.
            const wholeDocumentMessages = (
                remoteCollaborationMessages ?? []
            ).filter((message) => message.metadata.allGlyphsChanged === true);
            if (wholeDocumentMessages.length && !documentId) {
                throw new Error(
                    '[PatchSyncEngine] An envelope that names every glyph of its document arrived without the document’s id.'
                );
            }
            if (!describedEntries.length && !wholeDocumentMessages.length) {
                const checkParts =
                    update instanceof Uint8Array ? [update] : update;
                if (
                    checkParts.every((part) =>
                        this._isRemoteUpdateNoopOnAnyDoc(part, documentId)
                    )
                )
                    return false;
                throw new MetadataFreeRemoteUpdateError();
            }
            const resolvedDocumentId =
                documentId ||
                (describedEntries[0]
                    ? this.documentIdForPath(
                          getPathSegments(describedEntries[0].path)
                      )
                    : FONT_CORE_DOCUMENT_ID);
            if (
                options?.restoredUnsentEdit &&
                !this.hasLoadedDocumentState(resolvedDocumentId)
            ) {
                // Applied now, the edit would make or fill the document
                // ahead of its room state: the window would then count it
                // as held and never load the rest. It waits, unbroken.
                recordCollabTrace('wal-restore-waits', [], {
                    document: resolvedDocumentId,
                    resident: this._hasDocForId(resolvedDocumentId)
                });
                throw new DocumentStateNotLoadedError(resolvedDocumentId);
            }
            let targetDoc = this._docForId(resolvedDocumentId);
            let createdGlyphRollback: {
                glyphId: string;
                glyphName: string;
                previousOwnerId: string | undefined;
            } | null = null;
            let createdLayoutDocId: string | null = null;
            if (!targetDoc && isLayoutDocumentId(resolvedDocumentId)) {
                targetDoc = this._ensureLayoutDoc(resolvedDocumentId);
                createdLayoutDocId = resolvedDocumentId;
            }
            let postApplyCompleteCheckError: unknown = null;
            if (!targetDoc && resolvedDocumentId.startsWith('glyph:')) {
                const glyphId = resolvedDocumentId.slice('glyph:'.length);
                const catalog = catalogFromCoreJson(
                    this._docView() as Record<string, unknown>
                )?.glyphCatalog;
                if (isCatalogTombstone(catalog, glyphId)) return false;
                // Only a complete state makes a glyph here: a new glyph's
                // first packet (ClockGapError otherwise).
                if (parts.length === 1) {
                    this._assertCompleteGlyphState(
                        parts[0],
                        resolvedDocumentId
                    );
                } else {
                    try {
                        this._assertCompleteGlyphState(
                            parts[0],
                            resolvedDocumentId
                        );
                    } catch (err) {
                        postApplyCompleteCheckError = err;
                    }
                }
                const glyphName =
                    this._glyphNameById.get(glyphId) ||
                    this._deriveGlyphNameFromPath(
                        describedEntries[0]?.path || ''
                    ) ||
                    glyphId;
                const previousOwnerId = this._glyphIdByName.get(glyphName);
                this._ensureGlyphDoc(glyphId, glyphName);
                createdGlyphRollback = { glyphId, glyphName, previousOwnerId };
                targetDoc = this._docForId(resolvedDocumentId);
            }
            targetDoc = targetDoc || this._requireDocForId(resolvedDocumentId);
            const wholeDocumentGlyphEntries = wholeDocumentMessages.length
                ? this._wholeDocumentGlyphEntries(
                      resolvedDocumentId,
                      wholeDocumentMessages
                  )
                : [];
            const effectiveRemoteEntries = wholeDocumentGlyphEntries.length
                ? [
                      ...describedEntries,
                      ...wholeDocumentGlyphEntries.map(({ entry }) => entry)
                  ]
                : describedEntries;
            const undoableRemoteEntries = captureInUndo
                ? effectiveRemoteEntries.filter(
                      (entry) =>
                          !entry.compileChangeSource ||
                          !NON_UNDO_COMPILE_CHANGE_SOURCES.has(
                              entry.compileChangeSource
                          )
                  )
                : [];
            const snapshotFillEntries = undoableRemoteEntries.filter(
                (entry) =>
                    entry.op === 'set' &&
                    isSnapshotRootPath(entry.path) &&
                    !isReplayableHistoryEntry(entry)
            );
            const snapshotsBefore = snapshotFillEntries.map((entry) =>
                this._readReplaySnapshot(entry.path)
            );
            let didChange = false;
            const rollbackCreatedDocs = () => {
                if (createdGlyphRollback) {
                    this._rollbackCreatedGlyphDoc(
                        createdGlyphRollback.glyphId,
                        createdGlyphRollback.glyphName,
                        createdGlyphRollback.previousOwnerId
                    );
                }
                if (createdLayoutDocId)
                    this._rollbackCreatedLayoutDoc(createdLayoutDocId);
            };
            // PM-148: Mirror applyDocumentCatchUp (CW-106) — release heavy
            // `format_specific` payloads in RustDocStore before large (>= 256 KiB)
            // remote updates on resident glyphs so old and new payloads don't coexist.
            let clearedFormatSpecific = false;
            let remoteGlyphNameBefore: string | null = null;
            if (
                resolvedDocumentId.startsWith('glyph:') &&
                !createdGlyphRollback
            ) {
                const glyphIdBefore = resolvedDocumentId.slice('glyph:'.length);
                remoteGlyphNameBefore =
                    this._glyphNameById.get(glyphIdBefore) ??
                    (typeof targetDoc.getMap('glyph').get('name') === 'string'
                        ? (targetDoc.getMap('glyph').get('name') as string)
                        : null);
                clearedFormatSpecific =
                    this._maybeClearResidentGlyphFormatSpecificBeforeLargeApply(
                        remoteGlyphNameBefore,
                        parts
                    );
            }
            const wholeDocumentTouchBefore =
                options?.fromCollaborator &&
                wholeDocumentGlyphEntries.length > 0 &&
                resolvedDocumentId.startsWith('glyph:') &&
                !createdGlyphRollback
                    ? this._readCatchUpDescription(resolvedDocumentId)
                    : null;
            try {
                didChange = applyUpdatesWithIntegrity(
                    targetDoc,
                    parts,
                    resolvedDocumentId,
                    captureInUndo ? PEER_REMOTE_ORIGIN : CLOUD_REMOTE_ORIGIN,
                    this._brokenScope
                );
                if (postApplyCompleteCheckError !== null) {
                    const gMap = targetDoc.getMap('glyph');
                    const isComplete =
                        gMap.size === 0 || typeof gMap.get('name') === 'string';
                    if (!isComplete) throw postApplyCompleteCheckError;
                }
            } catch (error) {
                if (clearedFormatSpecific && remoteGlyphNameBefore) {
                    try {
                        this._patchGlyphFromYDoc(remoteGlyphNameBefore);
                    } catch {
                        // best-effort restore on failed remote apply
                    }
                }
                rollbackCreatedDocs();
                throw error;
            }
            if (didChange || !createdGlyphRollback) {
                this._recordAppliedGlyphRevisionsFromMessages(
                    resolvedDocumentId,
                    remoteCollaborationMessages,
                    targetDoc
                );
            }
            if (!didChange) {
                if (clearedFormatSpecific && remoteGlyphNameBefore) {
                    try {
                        this._patchGlyphFromYDoc(remoteGlyphNameBefore);
                    } catch {
                        // best-effort restore on noop remote apply
                    }
                }
                // This document already had every byte (the integrity gate
                // refuses an update that would wait for an earlier one).
                // If we created a fresh placeholder glyph or layout doc for
                // this update, roll it back so we never leave a ghost empty
                // doc or clobber `_glyphIdByName`.
                rollbackCreatedDocs();
                if (isCollabTraceOn()) {
                    this._traceRemoteUpdate(
                        'remote-noop',
                        resolvedDocumentId,
                        effectiveRemoteEntries,
                        options
                    );
                }
                return false;
            }
            this._reconcileGlyphDocsAfterRemoteEntries(
                effectiveRemoteEntries,
                resolvedDocumentId
            );
            this._bindAppliedGlyphDocument(resolvedDocumentId);
            this._renameWholeDocumentGlyphEntries(wholeDocumentGlyphEntries);
            if (options?.fromCollaborator) {
                let narrowedWholeDocEntries: ChangeLogEntry[] | null = null;
                if (wholeDocumentTouchBefore?.kind === 'glyph') {
                    const afterDesc =
                        this._readCatchUpDescription(resolvedDocumentId);
                    const beforeRoot = {
                        glyphs: [wholeDocumentTouchBefore.snapshot]
                    };
                    const afterRoot = {
                        glyphs:
                            afterDesc?.kind === 'glyph'
                                ? [afterDesc.snapshot]
                                : []
                    };
                    const timestamp = Date.now();
                    const historyItemId = `whole-doc-touch-${resolvedDocumentId}-${timestamp}`;
                    const diffedEntries = diffFontDataToPatchPairs(
                        beforeRoot,
                        afterRoot
                    ).flatMap(({ forward, inverse }) => {
                        const path = forward.path;
                        if (
                            path[0] === GLYPH_REVISIONS_KEY ||
                            path[0] === FONT_DEPS_ENTRY_PATH ||
                            path[0] === 'glyphOrder'
                        )
                            return [];
                        const glyphName =
                            path[0] === 'glyphs' && path.length >= 2
                                ? String(path[1])
                                : null;
                        const drawingId =
                            glyphName &&
                            path[2] === 'layers' &&
                            path.length >= 4
                                ? String(path[3])
                                : null;
                        return [
                            this._createSyntheticLogEntry({
                                timestamp,
                                windowId: 'remote',
                                transactionLabel: 'Collaborator edit',
                                historyItemId,
                                op:
                                    forward.op === 'replace'
                                        ? 'set'
                                        : forward.op,
                                undoScope: drawingId
                                    ? 'layer'
                                    : glyphName
                                      ? 'glyph'
                                      : 'font',
                                path: joinPathWithGlyphSeparator(path),
                                oldValue:
                                    inverse.op === 'remove'
                                        ? undefined
                                        : inverse.value,
                                newValue:
                                    forward.op === 'remove'
                                        ? undefined
                                        : forward.value
                            })
                        ];
                    });
                    const allDrawingScoped =
                        diffedEntries.length > 0 &&
                        diffedEntries.every((entry) => {
                            const segs = historyPathSegments(
                                String(entry.path || '')
                            );
                            return (
                                segs.length >= 4 &&
                                segs[0] === 'glyphs' &&
                                segs[2] === 'layers' &&
                                Boolean(segs[3])
                            );
                        });
                    if (allDrawingScoped) {
                        narrowedWholeDocEntries = diffedEntries;
                    }
                }
                const isUndoRelevant = (entry: ChangeLogEntry) =>
                    !entry.compileChangeSource ||
                    !NON_UNDO_COMPILE_CHANGE_SOURCES.has(
                        entry.compileChangeSource
                    );
                const eligibleDescribedEntries =
                    describedEntries.filter(isUndoRelevant);
                const eligibleWholeDocEntries = wholeDocumentGlyphEntries
                    .map(({ entry }) => entry)
                    .filter(isUndoRelevant);
                const collabTouchEntries =
                    narrowedWholeDocEntries &&
                    eligibleWholeDocEntries.length > 0
                        ? [
                              ...eligibleDescribedEntries,
                              ...narrowedWholeDocEntries
                          ]
                        : [
                              ...eligibleDescribedEntries,
                              ...eligibleWholeDocEntries
                          ];
                if (collabTouchEntries.length > 0) {
                    this._noteCollaboratorTouches(
                        collabTouchEntries.flatMap(conflictTouchPathsForEntry),
                        collabTouchEntries
                    );
                }
            }
            const syncResult = effectiveRemoteEntries.length
                ? this._syncRemoteJsonFromYDoc(effectiveRemoteEntries)
                : null;
            if (
                clearedFormatSpecific &&
                resolvedDocumentId.startsWith('glyph:')
            ) {
                const glyphId = resolvedDocumentId.slice('glyph:'.length);
                const postApplyGlyphName =
                    this._glyphNameById.get(glyphId) ?? remoteGlyphNameBefore;
                if (
                    postApplyGlyphName &&
                    !syncResult?.wholeGlyphs.has(postApplyGlyphName) &&
                    !this._isTombstonedGlyphDocument(resolvedDocumentId) &&
                    this._hasUnpatchedFormatSpecificInYDoc(
                        targetDoc,
                        syncResult?.drawingsByGlyph.get(postApplyGlyphName)
                    )
                ) {
                    this._patchGlyphFromYDoc(postApplyGlyphName);
                }
            }
            // A document-wide envelope on a document that holds no glyph
            // data (font-core in a sharded font, a layout room) has nothing
            // to re-read: its kept paths describe the rest.
            this._fillWholeDocumentReplayTargets(wholeDocumentGlyphEntries);
            if (isCollabTraceOn()) {
                this._traceRemoteUpdate(
                    'remote',
                    resolvedDocumentId,
                    effectiveRemoteEntries,
                    options
                );
            }
            this._rebaseActivePythonBaseline(
                effectiveRemoteEntries.map((entry) => String(entry.path || ''))
            );
            // CW-100: Compute replay snapshots BEFORE firing `_yjsWorkerCallback`
            // so main-thread snapshot serialization never overlaps with compile-worker
            // allocations in shared `__wasmMemory`.
            const replayEntriesToAppend =
                undoableRemoteEntries.length > 0
                    ? this._withRemoteReplaySnapshots(
                          undoableRemoteEntries,
                          snapshotFillEntries,
                          snapshotsBefore
                      )
                    : null;
            if (this._yjsWorkerCallback) {
                if (this._remoteAfterSyncBatch) {
                    for (let i = 0; i < parts.length; i += 1) {
                        this._remoteAfterSyncBatch.workerCallbacks.push({
                            update: parts[i],
                            entries:
                                i === parts.length - 1
                                    ? effectiveRemoteEntries
                                    : [],
                            documentId: resolvedDocumentId
                        });
                    }
                } else {
                    for (let i = 0; i < parts.length; i += 1) {
                        this._yjsWorkerCallback(
                            parts[i],
                            i === parts.length - 1
                                ? effectiveRemoteEntries
                                : [],
                            resolvedDocumentId,
                            { origin: 'remote' }
                        );
                    }
                }
            }
            const catalogMutatedGlyphs =
                syncResult?.catalogMutatedGlyphs === true;
            if (this._remoteAfterSyncBatch) {
                this._remoteAfterSyncBatch.pending = true;
                if (catalogMutatedGlyphs)
                    this._remoteAfterSyncBatch.catalogMutatedGlyphs = true;
                this._remoteAfterSyncBatch.entries.push(
                    ...effectiveRemoteEntries
                );
            } else
                this._onAfterSync?.({
                    syncedEntries: effectiveRemoteEntries,
                    ...(catalogMutatedGlyphs
                        ? { catalogMutatedGlyphs: true }
                        : undefined)
                });
            const isCatalogOrDepsDoc =
                typeof resolvedDocumentId === 'string' &&
                (resolvedDocumentId === FONT_DEPS_DOCUMENT_ID ||
                    catalogBucketOfDocument(resolvedDocumentId) !== null);
            const isPassiveMetadataUpdate =
                effectiveRemoteEntries.length > 0 &&
                effectiveRemoteEntries.every(
                    (entry) =>
                        entry.compileChangeSource === 'editor-tabs-passive' ||
                        (!catalogMutatedGlyphs &&
                            (entry.compileChangeSource === 'cloud-catalog' ||
                                isCatalogOrDepsDoc ||
                                entry.path === FONT_DEPS_ENTRY_PATH ||
                                entry.path === CORE_GLYPH_CATALOG_KEY ||
                                entry.path === CORE_CODEPOINT_INDEX_KEY ||
                                (typeof entry.path === 'string' &&
                                    (entry.path.startsWith(
                                        `${CORE_GLYPH_CATALOG_KEY}.`
                                    ) ||
                                        entry.path.startsWith(
                                            `${CORE_CODEPOINT_INDEX_KEY}.`
                                        )))))
                );
            if (!isPassiveMetadataUpdate) this._onDirty?.();
            if (replayEntriesToAppend) {
                this._appendChangeLogEntries(replayEntriesToAppend);
                this._lastLocalUpdateLogIndex = this._changeLog.length;
                this._trimChangeLogIfNeeded();
            }
            const firstPart = parts[0];
            if (remoteCollaborationMessages?.length) {
                this._appendCollaborationLogItems(
                    remoteCollaborationMessages.map((message) =>
                        this._createCollaborationLogItem(
                            message,
                            firstPart,
                            'remote',
                            this._deriveForwardChangesFromCollaborationMessage(
                                message
                            )
                        )
                    )
                );
            }
            this._onRemoteChange?.(effectiveRemoteEntries ?? []);
            for (const cb of this._committedChangeListeners) {
                cb(effectiveRemoteEntries ?? [], {
                    origin: 'remote',
                    update: firstPart,
                    documentId: resolvedDocumentId,
                    ...(catalogMutatedGlyphs
                        ? { catalogMutatedGlyphs: true }
                        : undefined),
                    ...(options?.fromCollaborator
                        ? { fromCollaborator: true }
                        : undefined),
                    ...(options?.fromLinkedWindow
                        ? { fromLinkedWindow: true }
                        : undefined)
                });
            }
            if (resolvedDocumentId.startsWith('glyph:')) {
                const glyphId = resolvedDocumentId.slice('glyph:'.length);
                const mappedName = this._glyphNameById.get(glyphId);
                const activeIdForMappedName = mappedName
                    ? this._glyphIdByName.get(mappedName)
                    : undefined;
                if (
                    this._hasHeldGlyphDoc(glyphId) &&
                    this._isTombstonedGlyphDocument(resolvedDocumentId) &&
                    activeIdForMappedName !== glyphId &&
                    !this._glyphHasRetainedLocalState(glyphId, mappedName) &&
                    !this.hasGlyphCatchUp(resolvedDocumentId) &&
                    !this.isDocumentIdBroken(resolvedDocumentId)
                ) {
                    const evictedDocId = this._evictGlyphShard(
                        glyphId,
                        mappedName
                    );
                    this._workerDocumentUnloadCallback?.([evictedDocId]);
                }
            } else if (
                resolvedDocumentId.startsWith('catalog:') ||
                (resolvedDocumentId === FONT_CORE_DOCUMENT_ID &&
                    effectiveRemoteEntries.some((entry) =>
                        String(entry.path || '').startsWith(
                            CORE_GLYPH_CATALOG_KEY
                        )
                    ))
            ) {
                // PM-153: When catalog:0 marks a resident glyph shard deleted
                // (including delete+recreate under the same name, where glyphOrder
                // still contains the name), tear down the tombstoned shard so it
                // does not leak until an explicit unloadCleanGlyphDocuments call.
                const unloadedDocIds: string[] = [];
                for (const glyphId of [...this._glyphShards.keys()]) {
                    const docId = glyphDocumentId(glyphId);
                    const mappedName = this._glyphNameById.get(glyphId);
                    if (
                        !this._isGlyphStillModeledUnderId(
                            glyphId,
                            mappedName
                        ) &&
                        this._isTombstonedGlyphDocument(docId) &&
                        !this._glyphHasRetainedLocalState(
                            glyphId,
                            mappedName
                        ) &&
                        !this.hasGlyphCatchUp(docId) &&
                        !this.isDocumentIdBroken(docId)
                    ) {
                        unloadedDocIds.push(
                            this._evictGlyphShard(glyphId, mappedName)
                        );
                    }
                }
                if (unloadedDocIds.length > 0) {
                    this._workerDocumentUnloadCallback?.(unloadedDocIds);
                }
            }
            return didChange;
        } finally {
            this._popApplyKind();
        }
    }
    /**
     * The glyphs a document-wide envelope (`metadata.allGlyphsChanged`)
     * stands for: the glyph of a glyph document, the glyphs font-core
     * itself stores, none in a layout room. Each becomes a `glyphs.<name>:`
     * set, so the receiver re-reads it whole from its own Y.Doc. Replay
     * targets are worked out after the apply.
     */
    private _wholeDocumentGlyphEntries(
        documentId: string,
        messages: CollaborationMessageEnvelope[]
    ): Array<{ entry: ChangeLogEntry; glyphId: string | null }> {
        let glyphs: Array<{ name: string; glyphId: string | null }> = [];
        if (documentId.startsWith('glyph:')) {
            const glyphId = documentId.slice('glyph:'.length);
            const indexedName = this._glyphNameById.get(glyphId);
            const storedName =
                indexedName || this._readGlyphStoredName(glyphId);
            const name = storedName || glyphId;
            glyphs = [{ name, glyphId }];
        } else if (documentId === FONT_CORE_DOCUMENT_ID) {
            const coreGlyphs = this.fontMap.get('glyphs');
            if (coreGlyphs instanceof Y.Map) {
                glyphs = [...coreGlyphs.keys()].map((name) => ({
                    name: String(name),
                    glyphId: null
                }));
            }
        }
        if (!glyphs.length) return [];
        return messages.flatMap((message) => {
            const entries =
                createChangeLogEntriesFromCollaborationMessageEnvelope(
                    {
                        ...message,
                        changes: glyphs.map(({ name }) => ({
                            path: `glyphs.${name}:`,
                            op: 'set' as const
                        })),
                        metadata: {
                            ...message.metadata,
                            workerReplayTargets: []
                        }
                    },
                    {
                        windowRoleLabel: this._getWindowRoleLabel(),
                        localWindowId: this.windowId
                    }
                );
            return entries.map((entry, index) => ({
                entry,
                glyphId: glyphs[index].glyphId
            }));
        });
    }
    /** A glyph document renamed by the packet re-reads its new name. */
    private _renameWholeDocumentGlyphEntries(
        wholeDocumentEntries: Array<{
            entry: ChangeLogEntry;
            glyphId: string | null;
        }>
    ): void {
        for (const { entry, glyphId } of wholeDocumentEntries) {
            const name = glyphId ? this._glyphNameById.get(glyphId) : null;
            if (name && entry.path !== `glyphs.${name}:`)
                entry.path = `glyphs.${name}:`;
        }
    }
    /**
     * Replay targets of a document-wide envelope, from this window’s own
     * font: every drawing of each re-read glyph, plus every drawing of the
     * composites that use it (directly or through other composites).
     */
    private _fillWholeDocumentReplayTargets(
        wholeDocumentEntries: Array<{
            entry: ChangeLogEntry;
            glyphId: string | null;
        }>
    ): void {
        if (!wholeDocumentEntries.length) return;
        const glyphs = Array.isArray(this._docView()?.glyphs)
            ? (this._docView()!.glyphs as Unsafe[])
            : [];
        const drawingIdsByGlyph = new Map<string, string[]>();
        const usersByReference = new Map<string, Set<string>>();
        for (const glyph of glyphs) {
            const glyphName =
                glyph && typeof glyph.name === 'string' ? glyph.name : '';
            if (!glyphName) continue;
            const drawings: Unsafe[] = Array.isArray(glyph.layers)
                ? glyph.layers
                : [];
            drawingIdsByGlyph.set(
                glyphName,
                drawings
                    .map((drawing) =>
                        drawing && typeof drawing.id === 'string'
                            ? drawing.id
                            : ''
                    )
                    .filter((drawingId) => !!drawingId)
            );
            for (const drawing of drawings) {
                const shapes: unknown[] = Array.isArray(drawing?.shapes)
                    ? drawing.shapes
                    : [];
                for (const shape of shapes) {
                    const reference = getComponentReferenceFromShape(
                        shape as Unsafe
                    );
                    if (!reference) continue;
                    const users = usersByReference.get(reference) ?? new Set();
                    users.add(glyphName);
                    usersByReference.set(reference, users);
                }
            }
        }
        for (const { entry } of wholeDocumentEntries) {
            const glyphName = this._deriveGlyphNameFromPath(entry.path);
            if (!glyphName) continue;
            const affected = new Set<string>([glyphName]);
            const queue = [glyphName];
            while (queue.length) {
                const reference = queue.shift() as string;
                for (const user of usersByReference.get(reference) ?? []) {
                    if (!affected.has(user)) {
                        affected.add(user);
                        queue.push(user);
                    }
                }
            }
            entry.workerReplayTargets = normalizeWorkerReplayTargets(
                [...affected].flatMap((name) =>
                    (drawingIdsByGlyph.get(name) ?? []).map((layerId) => ({
                        glyphName: name,
                        layerId
                    }))
                )
            );
        }
    }
    private _reconcileGlyphDocsAfterRemoteEntries(
        remoteEntries: ChangeLogEntry[],
        resolvedDocumentId: string = FONT_CORE_DOCUMENT_ID
    ): void {
        if (resolvedDocumentId !== FONT_CORE_DOCUMENT_ID) return;
        const glyphOrderTouched = remoteEntries.some((entry) => {
            const segments = getPathSegments(String(entry.path || ''));
            return segments[0] === 'glyphOrder';
        });
        const glyphRootRemoved = remoteEntries.some((entry) => {
            const segments = getPathSegments(String(entry.path || ''));
            return this._isGlyphRootPath(segments) && entry.op === 'remove';
        });
        const hadGlyphRenames = remoteEntries.some(
            (entry) => normalizeGlyphRenames(entry.glyphRenames).length > 0
        );
        if (hadGlyphRenames) {
            this._applyGlyphNameRemapsFromEntries(remoteEntries, 'redo', {
                skipLandedShardRenames: true
            });
        }
        if (glyphOrderTouched || glyphRootRemoved) {
            if (glyphOrderTouched)
                this._remapGlyphIndexFromOrderEntries(remoteEntries);
            this._syncGlyphNameIndexToOrder({
                pairSingleRename: remoteEntries.some(
                    (entry) =>
                        normalizeGlyphRenames(entry.glyphRenames).length > 0
                )
            });
        }
        if (hadGlyphRenames && !glyphOrderTouched) {
            this._syncAllGlyphsFromYDoc(false, {
                preserveDormantExisting: true,
                preserveLiveExisting: true
            });
        }
    }
    private _remapGlyphIndexFromOrderEntries(
        remoteEntries: ChangeLogEntry[]
    ): void {
        for (const entry of remoteEntries) {
            const segments = getPathSegments(String(entry.path || ''));
            const rawOld = unpackReplayValue(entry.oldValue);
            const rawReplayOld = unpackReplayValue(entry.replayOldValue);
            const previousNames = Array.isArray(rawOld)
                ? rawOld
                : Array.isArray(rawReplayOld)
                  ? rawReplayOld
                  : null;
            if (segments[0] !== 'glyphOrder' || !previousNames) continue;
            const oldNames = previousNames.map((name) => String(name));
            const rawNew = unpackReplayValue(entry.newValue);
            const rawReplayNew = unpackReplayValue(entry.replayNewValue);
            const nextNames = Array.isArray(rawNew)
                ? rawNew
                : Array.isArray(rawReplayNew)
                  ? rawReplayNew
                  : null;
            const newNames = nextNames
                ? nextNames.map((name) => String(name))
                : this._readYGlyphOrderNames();
            if (!oldNames.length || oldNames.length !== newNames.length)
                continue;
            const changes: Array<{ oldName: string; newName: string }> = [];
            for (let index = 0; index < oldNames.length; index += 1) {
                const oldName = oldNames[index];
                const newName = newNames[index];
                if (!oldName || !newName || oldName === newName) continue;
                changes.push({ oldName, newName });
            }
            if (changes.length !== 1) continue;
            const { oldName, newName } = changes[0];
            const glyphId = this._glyphIdByName.get(oldName);
            if (!glyphId) continue;
            const owner = this._glyphIdByName.get(newName);
            if (owner && owner !== glyphId) continue;
            this._glyphIdByName.delete(oldName);
            this._glyphIdByName.set(newName, glyphId);
            this._glyphNameById.set(glyphId, newName);
        }
    }
    private _isRemoteUpdateNoopOnAnyDoc(
        update: Uint8Array,
        documentId?: string
    ): boolean {
        const inspected = inspectYjsUpdateV1(update);
        const hasDeletes = inspected.deleteRanges.length > 0;
        const isDormantGlyphNoop = (
            glyphId: string,
            bytes: Uint8Array
        ): boolean => {
            const sv = Y.decodeStateVector(
                Y.encodeStateVectorFromUpdate(bytes)
            );
            for (const [clientKey, neededClock] of Object.entries(
                inspected.maxClocks
            )) {
                const knownClock = sv.get(Number(clientKey)) ?? 0;
                if (neededClock > knownClock) return false;
            }
            if (!hasDeletes) return true;
            const woken = this._wakeGlyphDoc(glyphId);
            return !!woken && this._isRemoteUpdateNoop(update, woken);
        };
        if (documentId) {
            if (documentId.startsWith('glyph:')) {
                const glyphId = documentId.slice('glyph:'.length);
                const shard = this._glyphShards.get(glyphId);
                if (!shard) return false;
                return shard.kind === 'live'
                    ? this._isRemoteUpdateNoop(update, shard.doc)
                    : isDormantGlyphNoop(glyphId, shard.bytes);
            }
            const targetDoc = this._docForId(documentId);
            if (targetDoc) return this._isRemoteUpdateNoop(update, targetDoc);
            return false;
        }
        const docs: Y.Doc[] = [
            this.yDoc,
            this.depsDoc,
            ...this._layoutDocs.values(),
            ...(this._getRetiredLayoutDocs()?.values() ?? [])
        ];
        if (docs.some((doc) => this._isRemoteUpdateNoop(update, doc)))
            return true;
        for (const [glyphId, shard] of this._glyphShards) {
            const noop =
                shard.kind === 'live'
                    ? this._isRemoteUpdateNoop(update, shard.doc)
                    : isDormantGlyphNoop(glyphId, shard.bytes);
            if (noop) return true;
        }
        return false;
    }
    private _isRemoteUpdateNoop(
        update: Uint8Array,
        doc: Y.Doc = this.yDoc
    ): boolean {
        return doc.isUpdateNoop(update);
    }
    /**
     * Patch live babelfont JSON for a remote Yjs update using only the
     * touched branches identified by change-log metadata.
     */
    /**
     * True when `glyphDoc` has glyph-level `format_specific` or any layer
     * outside `patchedDrawingIds` with non-empty `format_specific` (PM-224).
     */
    private _hasUnpatchedFormatSpecificInYDoc(
        glyphDoc: Y.Doc,
        patchedDrawingIds: Set<string> | undefined
    ): boolean {
        const glyphMap = glyphDoc.getMap('glyph');
        if (glyphMap.size === 0) return false;
        const hasNonEmptyFs = (raw: unknown): boolean => {
            if (raw instanceof Y.Map) return raw.size > 0;
            if (raw && typeof raw === 'object')
                return Object.keys(raw as Record<string, unknown>).length > 0;
            return false;
        };
        if (hasNonEmptyFs(glyphMap.get('format_specific'))) return true;
        const yLayers = glyphMap.get('layers');
        if (!(yLayers instanceof Y.Array)) return false;
        for (let i = 0; i < yLayers.length; i += 1) {
            const layerMap = yLayers.get(i);
            if (!(layerMap instanceof Y.Map)) continue;
            const layerId = layerMap.get('id');
            if (typeof layerId === 'string' && patchedDrawingIds?.has(layerId))
                continue;
            if (hasNonEmptyFs(layerMap.get('format_specific'))) return true;
        }
        return false;
    }
    private _syncRemoteJsonFromYDoc(
        remoteEntries?: ChangeLogEntry[],
        syncedTargets?: ReadonlySet<string>
    ): {
        wholeGlyphs: Set<string>;
        drawingsByGlyph: Map<string, Set<string>>;
        catalogMutatedGlyphs?: boolean;
    } {
        if (!this._docView()) {
            return {
                wholeGlyphs: new Set(),
                drawingsByGlyph: new Map()
            };
        }
        const entries = remoteEntries ?? [];
        const drawingTargets = new Map<
            string,
            { glyphName: string; layerId: string }
        >();
        const glyphNames = new Set<string>();
        const topLevelKeys = new Set<string>();
        let allMastersEntriesAreKerningPairs = true;
        const kerningPairTargets: KerningPairTarget[] = [];
        let syncEntireFont = entries.length === 0;
        const parsedEntries: Array<{
            glyphName: string | null;
            drawingId: string | null;
            explicitDrawingTargets: WorkerReplayTarget[];
        }> = [];
        for (const entry of entries) {
            const pathSegments = this._getPathSegments(
                String(entry.path || '')
            );
            const explicitDrawingTargets = normalizeWorkerReplayTargets(
                entry.workerReplayTargets
            );
            const glyphName = deriveGlyphName(pathSegments);
            const drawingId = deriveDrawingId(pathSegments);
            parsedEntries.push({
                glyphName,
                drawingId,
                explicitDrawingTargets
            });
            if (!pathSegments.length) {
                syncEntireFont = true;
                continue;
            }
            const topLevelKey = pathSegments[0];
            if (topLevelKey === 'font') {
                syncEntireFont = true;
                continue;
            }
            if (
                topLevelKey === GLYPH_REVISIONS_KEY ||
                topLevelKey === FONT_DEPS_ENTRY_PATH
            )
                continue;
            if (topLevelKey !== 'glyphs') {
                topLevelKeys.add(topLevelKey);
                if (topLevelKey === 'masters') {
                    const target = parseKerningPairTarget(pathSegments);
                    if (target) kerningPairTargets.push(target);
                    else allMastersEntriesAreKerningPairs = false;
                }
                continue;
            }
            const hasExplicitDrawingTargets = explicitDrawingTargets.length > 0;
            if (!glyphName) {
                syncEntireFont = true;
                continue;
            }
            // A bare `glyphs.X:` set means "re-read this glyph": envelope
            // fitting collapses changes to it, whatever the history scope.
            const isGlyphRootSet =
                pathSegments.length === 2 && entry.op === 'set';
            const isWholeGlyphChange =
                !drawingId &&
                (pathSegments.length >= 3 ||
                    entry.undoScope !== 'layer' ||
                    isGlyphRootSet ||
                    entry.op === 'remove' ||
                    !hasExplicitDrawingTargets);
            const isWholeDrawingChange =
                drawingId !== null &&
                pathSegments.length === 4 &&
                pathSegments[2] === 'layers' &&
                !hasExplicitDrawingTargets;
            if (isWholeGlyphChange || isWholeDrawingChange) {
                glyphNames.add(glyphName);
                continue;
            }
        }
        if (!syncEntireFont) {
            for (const {
                glyphName,
                drawingId,
                explicitDrawingTargets
            } of parsedEntries) {
                for (const target of explicitDrawingTargets) {
                    if (glyphNames.has(target.glyphName)) continue;
                    drawingTargets.set(
                        getDrawingFingerprintTargetKey(
                            target.glyphName,
                            target.layerId
                        ),
                        target
                    );
                }
                // Always include the entry's own path drawing too: cascade
                // producers can stamp `workerReplayTargets` keyed on the
                // source station while also mutating a sibling/variation
                // drawing in the same transaction.
                if (!glyphName || !drawingId || glyphNames.has(glyphName))
                    continue;
                drawingTargets.set(
                    getDrawingFingerprintTargetKey(glyphName, drawingId),
                    { glyphName, layerId: drawingId }
                );
            }
        }
        if (syncEntireFont) {
            throw new Error(
                'Remote Yjs updates require scoped change metadata.'
            );
        }
        const fingerprintDrawingTargets = syncedTargets?.size
            ? Array.from(drawingTargets.values()).filter(
                  (target) =>
                      glyphNames.has(target.glyphName) ||
                      !syncedTargets.has(
                          `${target.glyphName}\0${target.layerId}`
                      )
              )
            : Array.from(drawingTargets.values());
        const fingerprintTargets = this._collectRemoteFingerprintTargets(
            glyphNames,
            fingerprintDrawingTargets
        );
        const previousFingerprintSnapshot =
            fingerprintTargets !== undefined
                ? this._collectDrawingFingerprintSnapshot(fingerprintTargets)
                : null;
        for (const glyphName of glyphNames) this._patchGlyphFromYDoc(glyphName);
        const fallbackGlyphNames = new Set<string>();
        const drawingsByGlyph = new Map<string, Set<string>>();
        for (const target of drawingTargets.values()) {
            if (glyphNames.has(target.glyphName)) continue;
            if (syncedTargets?.has(`${target.glyphName}\0${target.layerId}`)) {
                let ids = drawingsByGlyph.get(target.glyphName);
                if (!ids) {
                    ids = new Set<string>();
                    drawingsByGlyph.set(target.glyphName, ids);
                }
                ids.add(target.layerId);
                continue;
            }
            if (!this._patchDrawingFromYDoc(target)) {
                fallbackGlyphNames.add(target.glyphName);
            } else {
                let ids = drawingsByGlyph.get(target.glyphName);
                if (!ids) {
                    ids = new Set<string>();
                    drawingsByGlyph.set(target.glyphName, ids);
                }
                ids.add(target.layerId);
            }
        }
        for (const glyphName of fallbackGlyphNames)
            this._patchGlyphFromYDoc(glyphName);
        const patchedWholeGlyphs = new Set<string>(glyphNames);
        for (const glyphName of fallbackGlyphNames)
            patchedWholeGlyphs.add(glyphName);
        let catalogMutatedGlyphs = false;
        for (const key of topLevelKeys) {
            if (
                key === 'masters' &&
                allMastersEntriesAreKerningPairs &&
                kerningPairTargets.length > 0 &&
                this._patchKerningPairsFromYDoc(kerningPairTargets)
            )
                continue;
            if (this._syncTopLevelFontKeyFromYDoc(key))
                catalogMutatedGlyphs = true;
        }
        if (previousFingerprintSnapshot) {
            this._emitDrawingFingerprintChangedEvents(
                previousFingerprintSnapshot,
                this._collectDrawingFingerprintSnapshot(fingerprintTargets)
            );
        }
        return {
            wholeGlyphs: patchedWholeGlyphs,
            drawingsByGlyph,
            catalogMutatedGlyphs
        };
    }
    /**
     * Rehydrate every top-level font key and glyph snapshot from the current
     * Y.Doc after an explicit full-state bootstrap or rebaseline.
     */
    private _rehydrateNonGlyphTopLevelFromYDoc(): void {
        if (!this._docView()) return;
        this._invalidateFontJsonGlyphIndex();
        const fontRecord = this._docView() as Record<string, unknown>;
        const projected = this._projectLogicalTopLevelFromYDoc({
            includeGlyphOrder: false
        });
        for (const key of projected.presentKeys) {
            if (key === 'glyphs' || key === 'glyphOrder') continue;
            if (key === CORE_CODEPOINT_INDEX_KEY && this.roomLayout) continue;
            this._syncTopLevelFontKeyFromYDoc(key, {
                skipGlyphMaterialization: true
            });
        }
        for (const key of Object.keys(fontRecord)) {
            if (key === 'glyphs' || key === 'glyphOrder') continue;
            if (key === CORE_CODEPOINT_INDEX_KEY && this.roomLayout) continue;
            if (!projected.presentKeys.has(key)) {
                if (key === 'features' && isCollabTraceOn()) {
                    recordCollabTrace('features-sync-op', [], {
                        op: 'rehydrate-delete-features',
                        handle: this._docHandle,
                        roomLayout: Boolean(this.roomLayout)
                    });
                }
                delete fontRecord[key];
            }
        }
        const rebasedKeys = [...projected.presentKeys].filter(
            (key) => key !== 'glyphs' && key !== 'glyphOrder'
        );
        if (rebasedKeys.length > 0) {
            this._rebaseActivePythonBaseline(rebasedKeys);
        }
    }
    private _rebaseActivePythonBaseline(paths: string[]): void {
        if (!paths.length) return;
        const pythonBaseline = window.pythonExecutionHistoryContext;
        const docView = this._docView();
        if (
            !pythonBaseline ||
            !docView ||
            (pythonBaseline.bridge && pythonBaseline.bridge !== this)
        ) {
            return;
        }
        if (pythonBaseline.beforeFontDataJson) {
            pythonBaseline.beforeFontDataJson = rebasePythonExecutionBaseline(
                pythonBaseline.beforeFontDataJson,
                docView,
                paths
            );
        }
        if (pythonBaseline.beforeRustDocHandle != null) {
            const beforeRoot = createRustDocRootView(
                pythonBaseline.beforeRustDocHandle
            );
            if (!beforeRoot) return;
            const mode = rebasePythonExecutionBaselineInPlace(
                beforeRoot,
                docView,
                paths
            );
            if (mode === 'replace-all') {
                const liveHandle = getRustDocHandle(docView);
                if (liveHandle !== null) {
                    closeRustDoc(pythonBaseline.beforeRustDocHandle);
                    pythonBaseline.beforeRustDocHandle =
                        copyRustDoc(liveHandle);
                    pythonBaseline.beforeRustDocRevision =
                        getRustDocRevision(liveHandle);
                    pythonBaseline.beforeRustDocMetaRevision =
                        getRustDocMetaRevision(liveHandle);
                }
            }
        }
    }
    private _rehydrateEntireFontJsonFromYDoc(options?: {
        mergeExistingGlyphs?: boolean;
        preserveDormantExisting?: boolean;
    }): void {
        if (!this._docView()) return;
        this._rehydrateNonGlyphTopLevelFromYDoc();
        const preserveDormantExisting =
            options?.preserveDormantExisting === true;
        if (!preserveDormantExisting) {
            this._withGlyphEvictionSuspended(() =>
                this._syncAllGlyphsFromYDoc(
                    options?.mergeExistingGlyphs === true,
                    { preserveDormantExisting }
                )
            );
        } else {
            this._syncAllGlyphsFromYDoc(options?.mergeExistingGlyphs === true, {
                preserveDormantExisting
            });
        }
        this._rebaseActivePythonBaseline(['']);
    }
    private _collectRemoteFingerprintTargets(
        glyphNames: Set<string>,
        drawingTargets: Array<{ glyphName: string; layerId: string }>
    ): DrawingFingerprintTarget[] | undefined {
        const targets = normalizeWorkerReplayTargets(drawingTargets);
        if (glyphNames.size > 0) {
            const seen = new Set(
                targets.map((target) =>
                    getDrawingFingerprintTargetKey(
                        target.glyphName,
                        target.layerId
                    )
                )
            );
            for (const glyphName of glyphNames) {
                this._appendGlyphDrawingFingerprintTargets(
                    glyphName,
                    targets,
                    seen
                );
            }
        }
        return targets.length > 0 ? targets : undefined;
    }
    private _appendGlyphDrawingFingerprintTargets(
        glyphName: string,
        targets: DrawingFingerprintTarget[],
        seen?: Set<string>
    ): void {
        const seenKeys =
            seen ??
            new Set(
                targets.map((target) =>
                    getDrawingFingerprintTargetKey(
                        target.glyphName,
                        target.layerId
                    )
                )
            );
        const pushTarget = (drawingId: string | null) => {
            if (!drawingId) return;
            const targetKey = getDrawingFingerprintTargetKey(
                glyphName,
                drawingId
            );
            if (seenKeys.has(targetKey)) return;
            seenKeys.add(targetKey);
            targets.push({ glyphName, layerId: drawingId });
        };
        const glyphsList = Array.isArray((this._docView() as Unsafe)?.glyphs)
            ? ((this._docView() as Unsafe).glyphs as Unsafe[])
            : null;
        const glyphIndex = glyphsList
            ? this._findFontJsonGlyphIndexByName(glyphsList, glyphName)
            : -1;
        const glyphs =
            glyphsList && glyphIndex >= 0
                ? (glyphsList[glyphIndex] as Unsafe | undefined)
                : undefined;
        const existingDrawings = Array.isArray(glyphs?.layers)
            ? (glyphs.layers as Unsafe[])
            : [];
        for (const drawing of existingDrawings)
            pushTarget(typeof drawing?.id === 'string' ? drawing.id : null);
        const glyphMap = this._glyphMapForName(glyphName);
        if (!(glyphMap instanceof Y.Map)) return;
        const drawingsMap = glyphMap.get('layers');
        if (!(drawingsMap instanceof Y.Map)) return;
        drawingsMap.forEach((_value: unknown, drawingId: string) => {
            pushTarget(drawingId);
        });
    }
    private _orderedGlyphNamesFromYDoc(
        liveCatalog?: Parameters<typeof isCatalogTombstone>[0],
        dropGlyphIds?: ReadonlySet<string>
    ): string[] {
        const glyphOrder = this.fontMap.get('glyphOrder');
        const fromOrder =
            glyphOrder instanceof Y.Array
                ? glyphOrder.toArray().map(String)
                : [];
        const orderedGlyphNames = fromOrder.length
            ? [...new Set(fromOrder)]
            : [...this._glyphIdByName.keys()];
        if (fromOrder.length) {
            const orderedSet = new Set(orderedGlyphNames);
            const missingLiveNames = new Set<string>();
            if (liveCatalog) {
                for (const [glyphId, entry] of Object.entries(liveCatalog)) {
                    if (
                        !entry ||
                        entry.deleted === true ||
                        dropGlyphIds?.has(glyphId)
                    )
                        continue;
                    // A resident shard whose `glyph` map is already cleared has
                    // been deleted even if its separate `catalog:*` tombstone
                    // packet is still in flight.
                    const residentShard = this._glyphShards.get(glyphId);
                    if (
                        residentShard?.kind === 'live' &&
                        residentShard.doc.getMap('glyph').size === 0
                    )
                        continue;
                    // When a rename's `glyphOrder` packet lands before its
                    // `catalog` packet, `liveCatalog` still carries the old
                    // name for this `glyphId`; skip it once the glyph's new
                    // indexed name is already in `orderedSet`.
                    const currentName = this._glyphNameById.get(glyphId);
                    if (currentName && orderedSet.has(currentName)) continue;
                    const name =
                        typeof entry.name === 'string' ? entry.name : '';
                    if (name && !orderedSet.has(name))
                        missingLiveNames.add(name);
                }
            }
            for (const [name, glyphId] of this._glyphIdByName) {
                if (
                    !name ||
                    orderedSet.has(name) ||
                    dropGlyphIds?.has(glyphId) ||
                    isCatalogTombstone(liveCatalog, glyphId)
                )
                    continue;
                const shard = this._glyphShards.get(glyphId);
                if (
                    shard &&
                    (shard.kind === 'dormant' ||
                        shard.doc.getMap('glyph').size > 0)
                )
                    missingLiveNames.add(name);
            }
            if (missingLiveNames.size > 0)
                orderedGlyphNames.push(...[...missingLiveNames].sort());
        }
        return orderedGlyphNames;
    }
    private _shouldMaterializeGlyphOrder(
        projected?: Record<string, unknown> | null
    ): boolean {
        const liveFontRecord = this._docView() as Record<
            string,
            unknown
        > | null;
        return (
            (projected != null && CORE_GLYPH_CATALOG_KEY in projected) ||
            (liveFontRecord !== null &&
                (CORE_GLYPH_CATALOG_KEY in liveFontRecord ||
                    Array.isArray(liveFontRecord.glyphOrder))) ||
            this.hasSparseWorkingSet()
        );
    }
    /**
     * Single canonical projection of logical top-level font keys from Y.Doc
     * (assembling Room Layout 2 `features`, `glyphCatalog`, derived
     * `codepointIndex`, `masters` + `kerning`/`kerning_rtl`, and canonical
     * `glyphOrder`).
     */
    private _projectLogicalTopLevelFromYDoc(options?: {
        keys?: Iterable<string>;
        includeGlyphOrder?: boolean;
        dropGlyphIds?: ReadonlySet<string>;
    }): {
        values: Record<string, unknown>;
        presentKeys: Set<string>;
        orderedGlyphNames?: string[];
        materializeGlyphOrder: boolean;
    } {
        const requestedKeys = new Set<string>();
        if (options?.keys !== undefined) {
            for (const key of options.keys) {
                if (key === 'glyphs' || key === 'glyphOrder') continue;
                requestedKeys.add(key);
            }
            if (this.roomLayout && requestedKeys.has(CORE_GLYPH_CATALOG_KEY)) {
                requestedKeys.add(CORE_CODEPOINT_INDEX_KEY);
            }
        } else {
            for (const key of this._logicalTopLevelKeys()) {
                if (key === 'glyphs' || key === 'glyphOrder') continue;
                requestedKeys.add(key);
            }
        }
        const values: Record<string, unknown> = {};
        const presentKeys = new Set<string>();
        if (requestedKeys.has(CORE_GLYPH_CATALOG_KEY)) {
            const catalogValue = this._readTopLevelJsonFromY(
                CORE_GLYPH_CATALOG_KEY
            );
            if (catalogValue !== undefined) {
                values[CORE_GLYPH_CATALOG_KEY] = catalogValue;
                presentKeys.add(CORE_GLYPH_CATALOG_KEY);
            }
        }
        for (const key of requestedKeys) {
            if (key === CORE_GLYPH_CATALOG_KEY) continue;
            if (key === CORE_CODEPOINT_INDEX_KEY && this.roomLayout) {
                const catalog = presentKeys.has(CORE_GLYPH_CATALOG_KEY)
                    ? values[CORE_GLYPH_CATALOG_KEY]
                    : this._readCatalogJson();
                values[CORE_CODEPOINT_INDEX_KEY] = codepointIndexFromCatalog(
                    catalog as Record<string, unknown>
                );
                presentKeys.add(CORE_CODEPOINT_INDEX_KEY);
                continue;
            }
            const value = this._readTopLevelJsonFromY(key);
            if (value !== undefined) {
                values[key] = value;
                presentKeys.add(key);
            }
        }
        const materializeGlyphOrder = this._shouldMaterializeGlyphOrder(values);
        let orderedGlyphNames: string[] | undefined;
        if (options?.includeGlyphOrder) {
            const liveFontRecord = this._docView() as Record<
                string,
                unknown
            > | null;
            const liveCatalog =
                (presentKeys.has(CORE_GLYPH_CATALOG_KEY)
                    ? catalogFromCoreJson(values)?.glyphCatalog
                    : undefined) ??
                (liveFontRecord
                    ? catalogFromCoreJson(liveFontRecord)?.glyphCatalog
                    : undefined);
            orderedGlyphNames = this._orderedGlyphNamesFromYDoc(
                liveCatalog,
                options.dropGlyphIds
            );
            if (materializeGlyphOrder) {
                values.glyphOrder = [...orderedGlyphNames];
                presentKeys.add('glyphOrder');
            }
        }
        return {
            values,
            presentKeys,
            orderedGlyphNames,
            materializeGlyphOrder
        };
    }
    private _readCanonicalYDocFontSnapshot(options?: {
        includeGlyphs?: boolean;
        keys?: Iterable<string>;
    }): Record<string, unknown> {
        const includeGlyphs = options?.includeGlyphs !== false;
        const explicitKeys =
            options?.keys !== undefined ? [...options.keys] : undefined;
        const includeGlyphOrder =
            includeGlyphs ||
            !explicitKeys ||
            explicitKeys.includes('glyphOrder');
        const projected = this._projectLogicalTopLevelFromYDoc({
            keys: explicitKeys,
            includeGlyphOrder
        });
        const snapshot: Record<string, unknown> = { ...projected.values };
        if (includeGlyphs) {
            const orderedGlyphNames =
                projected.orderedGlyphNames ??
                this._orderedGlyphNamesFromYDoc(
                    catalogFromCoreJson(snapshot)?.glyphCatalog
                );
            const glyphs: Unsafe[] = [];
            for (const glyphName of orderedGlyphNames) {
                const glyphSnapshot =
                    this._readNormalizedGlyphSnapshotFromYDoc(glyphName);
                if (glyphSnapshot) glyphs.push(glyphSnapshot);
            }
            snapshot.glyphs = glyphs;
        }
        return snapshot;
    }
    /** Build a canonical font JSON snapshot from the current Y.Doc state. */
    captureYDocFontJson(): Record<string, unknown> {
        return this._captureYDocFontJson();
    }
    private _captureYDocFontJson(): Record<string, unknown> {
        return this._readCanonicalYDocFontSnapshot({ includeGlyphs: true });
    }
    private _assignJsonObjectInPlace(
        target: Record<string, unknown>,
        source: Record<string, unknown>
    ): void {
        for (const key of Object.keys(target)) {
            if (!Object.prototype.hasOwnProperty.call(source, key))
                delete target[key];
        }
        for (const [key, value] of Object.entries(source)) {
            if (
                (value === null || typeof value !== 'object') &&
                target[key] === value &&
                (value !== undefined ||
                    Object.prototype.hasOwnProperty.call(target, key))
            )
                continue;
            target[key] = value;
        }
    }
    private _assignGlyphSnapshotInPlace(
        existing: Unsafe,
        snapshot: Unsafe
    ): void {
        const existingDrawings = Array.isArray(existing.layers)
            ? (existing.layers as Unsafe[])
            : [];
        const snapshotDrawings = Array.isArray(snapshot.layers)
            ? (snapshot.layers as Unsafe[])
            : [];
        const drawingsById = new Map<string, Unsafe>();
        for (const drawing of existingDrawings) {
            if (typeof drawing?.id === 'string' && drawing.id)
                drawingsById.set(drawing.id, drawing);
        }
        const nextDrawings: Unsafe[] = [];
        for (const drawingSnapshot of snapshotDrawings) {
            const drawingId =
                typeof drawingSnapshot?.id === 'string'
                    ? drawingSnapshot.id
                    : '';
            if (!drawingId)
                throw new Error('malformed glyph snapshot: drawing missing id');
            const existingDrawing = drawingsById.get(drawingId);
            if (
                existingDrawing &&
                typeof existingDrawing === 'object' &&
                !Array.isArray(existingDrawing)
            ) {
                this._assignJsonObjectInPlace(
                    existingDrawing as Record<string, unknown>,
                    drawingSnapshot as Record<string, unknown>
                );
                nextDrawings.push(existingDrawing);
            } else nextDrawings.push(drawingSnapshot);
        }
        this._assignJsonObjectInPlace(existing as Record<string, unknown>, {
            ...(snapshot as Record<string, unknown>),
            layers: nextDrawings
        });
    }
    private _stampOrderedGlyphName(glyph: Unsafe, glyphName: string): void {
        if (
            !glyph ||
            typeof glyph !== 'object' ||
            Array.isArray(glyph) ||
            typeof (glyph as { name?: unknown }).name !== 'string' ||
            (glyph as { name?: string }).name === glyphName
        )
            return;
        withSuppressedModelRecording(() => {
            (glyph as { name: string }).name = glyphName;
        });
    }
    /**
     * Glyph-root adds still sitting in an open transaction are not in the
     * Yjs glyph order yet. A rebuild must keep them until that transaction
     * commits or the add is removed from the buffer.
     */
    private _uncommittedLocalGlyphAdds(): string[] {
        const names: string[] = [];
        const seen = new Set<string>();
        for (const operation of this._txBufferedOperations) {
            if (!this._isGlyphRootPath(operation.path)) continue;
            const glyphName = String(operation.path[1] || '');
            if (!glyphName) continue;
            if (operation.op === 'remove') {
                const index = names.indexOf(glyphName);
                if (index >= 0) names.splice(index, 1);
                seen.delete(glyphName);
                continue;
            }
            if (operation.op === 'add' && !seen.has(glyphName)) {
                names.push(glyphName);
                seen.add(glyphName);
            }
        }
        return names;
    }
    private _syncAllGlyphsFromYDoc(
        mergeExistingGlyphs = false,
        options?: {
            dropGlyphIds?: Iterable<string>;
            preserveDormantExisting?: boolean;
            preserveLiveExisting?: boolean;
        }
    ): void {
        if (!this._docView()) return;
        this._syncAllGlyphsFromYDocInner(mergeExistingGlyphs, options);
        this._noteGlyphModelRebuilt(null);
    }
    private _syncAllGlyphsFromYDocInner(
        mergeExistingGlyphs: boolean,
        options?: {
            dropGlyphIds?: Iterable<string>;
            preserveDormantExisting?: boolean;
            preserveLiveExisting?: boolean;
        }
    ): void {
        if (!this._docView()) return;
        this._aliasResidentGlyphNamesFromCatalog();
        const dropGlyphIds = new Set(options?.dropGlyphIds || []);
        const preserveDormantExisting =
            options?.preserveDormantExisting === true;
        const preserveLiveExisting = options?.preserveLiveExisting === true;
        const fontRecord = this._docView() as Record<string, unknown>;
        const liveCatalog = catalogFromCoreJson(fontRecord)?.glyphCatalog;
        const catalog =
            preserveDormantExisting || preserveLiveExisting
                ? liveCatalog
                : undefined;
        const needsExistingScan =
            mergeExistingGlyphs ||
            preserveDormantExisting ||
            preserveLiveExisting;
        let existingGlyphsByName: Map<string, Unsafe> | null = null;
        let existingGlyphsById: Map<string, Unsafe> | null = null;
        const ensureExistingGlyphMaps = (): {
            byName: Map<string, Unsafe>;
            byId: Map<string, Unsafe>;
        } => {
            if (existingGlyphsByName && existingGlyphsById) {
                return {
                    byName: existingGlyphsByName,
                    byId: existingGlyphsById
                };
            }
            const existingGlyphs = Array.isArray(fontRecord.glyphs)
                ? (fontRecord.glyphs as Unsafe[])
                : [];
            existingGlyphsByName = new Map<string, Unsafe>();
            existingGlyphsById = new Map<string, Unsafe>();
            for (const glyph of existingGlyphs) {
                if (!glyph) continue;
                if (typeof glyph.name === 'string')
                    existingGlyphsByName.set(String(glyph.name), glyph);
                if (typeof glyph.id === 'string' && glyph.id)
                    existingGlyphsById.set(String(glyph.id), glyph);
            }
            return {
                byName: existingGlyphsByName,
                byId: existingGlyphsById
            };
        };
        if (needsExistingScan) ensureExistingGlyphMaps();
        const nextGlyphs: Unsafe[] = [];
        const orderedGlyphNames = this._orderedGlyphNamesFromYDoc(
            liveCatalog,
            dropGlyphIds
        );
        if (this._shouldMaterializeGlyphOrder(fontRecord)) {
            fontRecord.glyphOrder = [...orderedGlyphNames];
        }
        const reconstructed: Array<{
            glyphName: string;
            glyphId?: string;
            glyphSnapshot: Unsafe;
            preserveExisting?: boolean;
        }> = [];
        const reconstructedNames = new Set<string>();
        const reconstructedIds = new Set<string>();
        const findExistingGlyph = (
            glyphName: string,
            glyphId?: string
        ): Unsafe => {
            const maps = ensureExistingGlyphMaps();
            const existingById = glyphId
                ? maps.byId.get(String(glyphId))
                : undefined;
            const existingByName = maps.byName.get(glyphName);
            return (
                existingById ??
                (existingByName &&
                (!glyphId ||
                    !existingByName.id ||
                    String(existingByName.id) === String(glyphId))
                    ? existingByName
                    : undefined)
            );
        };
        for (const glyphName of orderedGlyphNames) {
            const glyphId = this._glyphIdByName.get(glyphName);
            if (
                this._isApplyingRemote &&
                glyphId &&
                isCatalogTombstone(liveCatalog, glyphId)
            )
                continue;
            const existingGlyph = needsExistingScan
                ? findExistingGlyph(glyphName, glyphId)
                : undefined;
            const shard = glyphId ? this._glyphShards.get(glyphId) : undefined;
            const liveDoc = shard?.kind === 'live' ? shard.doc : undefined;
            const liveLayers = liveDoc?.getMap('glyph')?.get('layers');
            const existingIsStubForLiveDoc =
                !!liveDoc &&
                (!Array.isArray(existingGlyph?.layers) ||
                    (existingGlyph.layers.length === 0 &&
                        liveLayers instanceof Y.Map &&
                        liveLayers.size > 0));
            if (
                glyphId &&
                existingGlyph &&
                !existingIsStubForLiveDoc &&
                !dropGlyphIds.has(glyphId) &&
                !isCatalogTombstone(catalog, glyphId) &&
                ((preserveDormantExisting && shard?.kind === 'dormant') ||
                    (preserveLiveExisting &&
                        !!liveDoc &&
                        String(existingGlyph.id ?? '') === String(glyphId)))
            ) {
                reconstructed.push({
                    glyphName,
                    glyphId,
                    glyphSnapshot: existingGlyph,
                    preserveExisting: true
                });
                reconstructedNames.add(glyphName);
                reconstructedIds.add(glyphId);
                continue;
            }
            const glyphSnapshot = this._readNormalizedGlyphSnapshotFromYDoc(
                glyphName,
                {
                    ignoreExisting: !mergeExistingGlyphs,
                    existingGlyph: mergeExistingGlyphs
                        ? existingGlyph
                        : undefined
                }
            );
            if (!glyphSnapshot) {
                const fallbackExisting =
                    existingGlyph ?? findExistingGlyph(glyphName, glyphId);
                const existingId =
                    glyphId ||
                    (typeof fallbackExisting?.id === 'string'
                        ? fallbackExisting.id
                        : '');
                if (
                    fallbackExisting &&
                    (!existingId ||
                        (!dropGlyphIds.has(existingId) &&
                            !isCatalogTombstone(liveCatalog, existingId) &&
                            !reconstructedIds.has(existingId)))
                ) {
                    reconstructed.push({
                        glyphName,
                        glyphId,
                        glyphSnapshot: fallbackExisting,
                        preserveExisting: true
                    });
                    reconstructedNames.add(glyphName);
                    if (existingId) reconstructedIds.add(existingId);
                }
                continue;
            }
            reconstructed.push({
                glyphName,
                glyphId,
                glyphSnapshot
            });
            reconstructedNames.add(glyphName);
            if (glyphId) reconstructedIds.add(glyphId);
        }
        for (const glyphName of this._uncommittedLocalGlyphAdds()) {
            if (reconstructedNames.has(glyphName)) continue;
            const existingGlyph =
                ensureExistingGlyphMaps().byName.get(glyphName);
            const existingId =
                typeof existingGlyph?.id === 'string' ? existingGlyph.id : '';
            if (!existingGlyph || (existingId && dropGlyphIds.has(existingId)))
                continue;
            reconstructed.push({
                glyphName,
                glyphId:
                    this._glyphIdByName.get(glyphName) ||
                    existingId ||
                    undefined,
                glyphSnapshot: existingGlyph,
                preserveExisting: true
            });
        }
        for (const {
            glyphName,
            glyphId,
            glyphSnapshot,
            preserveExisting
        } of reconstructed) {
            const existingGlyph =
                needsExistingScan || preserveExisting
                    ? findExistingGlyph(glyphName, glyphId)
                    : undefined;
            if (preserveExisting && existingGlyph) {
                this._stampOrderedGlyphName(existingGlyph, glyphName);
                nextGlyphs.push(existingGlyph);
                continue;
            }
            if (
                existingGlyph &&
                typeof existingGlyph === 'object' &&
                !Array.isArray(existingGlyph)
            ) {
                this._assignGlyphSnapshotInPlace(existingGlyph, glyphSnapshot);
                this._stampOrderedGlyphName(existingGlyph, glyphName);
                nextGlyphs.push(existingGlyph);
            } else {
                this._stampOrderedGlyphName(glyphSnapshot, glyphName);
                nextGlyphs.push(glyphSnapshot);
            }
        }
        if (nextGlyphs.length > 0 || Array.isArray(fontRecord.glyphs)) {
            const glyphsDocHandle = getRustDocHandle(fontRecord.glyphs);
            let reorderedInRust = false;
            if (glyphsDocHandle !== null && Array.isArray(fontRecord.glyphs)) {
                const keepIndices: number[] = [];
                const seenKeepIndices = new Set<number>();
                const inserts: Array<{ targetIndex: number; glyph: Unsafe }> =
                    [];
                let canPatchInPlace = true;
                for (
                    let targetIndex = 0;
                    targetIndex < nextGlyphs.length;
                    targetIndex += 1
                ) {
                    const g = nextGlyphs[targetIndex];
                    const h = getRustDocHandle(g);
                    const p = getRustDocPath(g);
                    if (
                        h === glyphsDocHandle &&
                        p &&
                        p.length === 2 &&
                        p[0] === 'glyphs' &&
                        typeof p[1] === 'number'
                    ) {
                        if (seenKeepIndices.has(p[1])) {
                            canPatchInPlace = false;
                            break;
                        }
                        seenKeepIndices.add(p[1]);
                        keepIndices.push(p[1]);
                    } else {
                        inserts.push({ targetIndex, glyph: g });
                    }
                }
                if (canPatchInPlace && keepIndices.length > 0) {
                    const currentLen = fontRecord.glyphs.length;
                    const alreadyOrdered =
                        keepIndices.length === currentLen &&
                        keepIndices.every((idx, i) => idx === i);
                    const reorderedOk = alreadyOrdered
                        ? true
                        : reorderRustGlyphs(fontRecord.glyphs, keepIndices);
                    if (reorderedOk) {
                        for (const { targetIndex, glyph } of inserts) {
                            spliceArrayDiscard(
                                fontRecord.glyphs,
                                targetIndex,
                                0,
                                glyph
                            );
                        }
                        reorderedInRust = true;
                    }
                }
            }
            if (!reorderedInRust) fontRecord.glyphs = nextGlyphs;
        }
    }
    /**
     * Patch individual kerning pair entries on `fontRecord.masters[idx]`
     * directly from the kerning shard (layout 2) or station Y.Map (legacy),
     * avoiding `_readAllKerningPairsByStation()` and a full `masters` rewrite.
     */
    private _patchKerningPairsFromYDoc(targets: KerningPairTarget[]): boolean {
        const fontRecord = this._docView() as Record<string, unknown> | null;
        if (!fontRecord || !Array.isArray(fontRecord.masters)) return false;
        const masters = fontRecord.masters as unknown[];
        const layout = this.roomLayout;
        for (const { stationIndex, kerningField, pair } of targets) {
            if (stationIndex < 0 || stationIndex >= masters.length)
                return false;
            const station = masters[stationIndex];
            if (
                !station ||
                typeof station !== 'object' ||
                Array.isArray(station)
            )
                return false;
            const stationRecord = station as Record<string, unknown>;
            let nextValue: unknown;
            if (layout) {
                const direction = kerningFieldDirection(kerningField);
                if (!direction) return false;
                const stationId = this._stationIdAt(stationIndex);
                if (!stationId) return false;
                nextValue = this._kerningBucketMap(pair).get(
                    kerningKey(stationId, direction, pair)
                );
            } else {
                const yVal = getYPath(this.fontMap, [
                    'masters',
                    stationIndex,
                    kerningField,
                    pair
                ]);
                nextValue = yVal === undefined ? undefined : fromYType(yVal);
            }
            const existingMap = stationRecord[kerningField];
            if (nextValue === undefined || nextValue === null) {
                if (
                    existingMap &&
                    typeof existingMap === 'object' &&
                    !Array.isArray(existingMap)
                )
                    delete (existingMap as Record<string, unknown>)[pair];
            } else {
                if (
                    !existingMap ||
                    typeof existingMap !== 'object' ||
                    Array.isArray(existingMap)
                )
                    stationRecord[kerningField] = { [pair]: nextValue };
                else (existingMap as Record<string, unknown>)[pair] = nextValue;
            }
        }
        return true;
    }
    private _syncTopLevelFontKeyFromYDoc(
        key: string,
        options?: { skipGlyphMaterialization?: boolean }
    ): boolean {
        if (!this._docView()) return false;
        if (key === 'glyphOrder') {
            const fontRecord = this._docView() as Record<string, unknown>;
            const glyphsProxy = fontRecord.glyphs;
            if (
                Array.isArray(glyphsProxy) &&
                getRustDocHandle(glyphsProxy) !== null
            ) {
                const liveCatalog =
                    catalogFromCoreJson(fontRecord)?.glyphCatalog;
                const orderedGlyphNames =
                    this._orderedGlyphNamesFromYDoc(liveCatalog);
                if (
                    glyphsProxy.length === orderedGlyphNames.length ||
                    (this.hasSparseWorkingSet() &&
                        glyphsProxy.length <= orderedGlyphNames.length &&
                        glyphsProxy.length === this._glyphShards.size)
                ) {
                    let matches = true;
                    const orderIndexByName =
                        glyphsProxy.length === orderedGlyphNames.length
                            ? null
                            : new Map(
                                  orderedGlyphNames.map((name, idx) => [
                                      name,
                                      idx
                                  ])
                              );
                    let lastOrderIdx = -1;
                    for (let i = 0; i < glyphsProxy.length; i += 1) {
                        const g = glyphsProxy[i] as
                            | {
                                  name?: unknown;
                                  id?: unknown;
                                  layers?: unknown;
                              }
                            | undefined;
                        const name =
                            orderIndexByName === null
                                ? orderedGlyphNames[i]!
                                : typeof g?.name === 'string'
                                  ? g.name
                                  : '';
                        if (orderIndexByName === null) {
                            if (g?.name !== name) {
                                matches = false;
                                break;
                            }
                        } else {
                            const ordIdx = orderIndexByName.get(name);
                            if (
                                ordIdx === undefined ||
                                ordIdx <= lastOrderIdx
                            ) {
                                matches = false;
                                break;
                            }
                            lastOrderIdx = ordIdx;
                        }
                        const expectedId = this._glyphIdByName.get(name);
                        if (
                            this._isApplyingRemote &&
                            expectedId &&
                            isCatalogTombstone(liveCatalog, expectedId)
                        ) {
                            matches = false;
                            break;
                        }
                        if (expectedId) {
                            if (g?.id !== expectedId) {
                                matches = false;
                                break;
                            }
                            if (
                                this._glyphShards.get(expectedId)?.kind ===
                                'live'
                            ) {
                                const rustLayerCount = getRustGlyphLayerCount(
                                    glyphsProxy,
                                    i
                                );
                                const hasLayers =
                                    rustLayerCount !== null
                                        ? rustLayerCount > 0
                                        : Array.isArray(g?.layers) &&
                                          g.layers.length > 0;
                                if (!hasLayers) {
                                    matches = false;
                                    break;
                                }
                            }
                        }
                    }
                    if (matches) {
                        if (this._shouldMaterializeGlyphOrder(fontRecord)) {
                            fontRecord.glyphOrder = [...orderedGlyphNames];
                        }
                        return false;
                    }
                }
            }
            this._syncAllGlyphsFromYDoc(false, {
                preserveDormantExisting: true,
                preserveLiveExisting: true
            });
            return false;
        }
        if (key === 'glyphs') {
            this._syncAllGlyphsFromYDoc();
            return false;
        }
        const fontRecord = this._docView() as Record<string, unknown>;
        const projected = this._projectLogicalTopLevelFromYDoc({
            keys: [key],
            includeGlyphOrder: false
        });
        const value = projected.presentKeys.has(key)
            ? projected.values[key]
            : undefined;
        if (key === 'features' && isCollabTraceOn()) {
            recordCollabTrace('features-sync-op', [], {
                op: 'sync-top-level-features',
                handle: this._docHandle,
                roomLayout: Boolean(this.roomLayout),
                valueKind:
                    value === undefined
                        ? 'undefined'
                        : value === null
                          ? 'null'
                          : typeof value
            });
        }
        if (value === undefined) {
            if (key === CORE_CODEPOINT_INDEX_KEY && this.roomLayout) {
                // Derived in memory from the catalog under layout 2.
                return false;
            }
            delete fontRecord[key];
            return false;
        }
        fontRecord[key] = value;
        if (
            key === CORE_GLYPH_CATALOG_KEY &&
            this.roomLayout &&
            projected.presentKeys.has(CORE_CODEPOINT_INDEX_KEY)
        ) {
            // The index is derived from the catalog under layout 2.
            fontRecord[CORE_CODEPOINT_INDEX_KEY] =
                projected.values[CORE_CODEPOINT_INDEX_KEY];
        }
        let catalogMutatedGlyphs = false;
        if (key === CORE_GLYPH_CATALOG_KEY) {
            const liveCatalog = catalogFromCoreJson({
                [CORE_GLYPH_CATALOG_KEY]: value
            })?.glyphCatalog;
            if (this._dropTombstonedGlyphsMissingFromOrder(liveCatalog))
                catalogMutatedGlyphs = true;
            this._dropDeletedGlyphNamesFromIndex(liveCatalog);
            const aliasedNames =
                this._aliasResidentGlyphNamesFromCatalog(liveCatalog);
            if (aliasedNames.length > 0) catalogMutatedGlyphs = true;
            if (options?.skipGlyphMaterialization !== true) {
                const namesToMaterialize = new Set<string>(aliasedNames);
                const glyphs = Array.isArray(fontRecord.glyphs)
                    ? (fontRecord.glyphs as Unsafe[])
                    : null;
                if (liveCatalog && glyphs) {
                    this._ensureFontJsonGlyphIndex(glyphs);
                    const modeledIds = this._docGlyphIndexById!;
                    for (const [name, id] of this._glyphIdByName) {
                        if (
                            !modeledIds.has(id) &&
                            !isCatalogTombstone(liveCatalog, id)
                        ) {
                            const shard = this._glyphShards.get(id);
                            if (
                                shard &&
                                (shard.kind === 'dormant' ||
                                    shard.doc.getMap('glyph').size > 0)
                            ) {
                                namesToMaterialize.add(name);
                            }
                        }
                    }
                }
                for (const materializeName of namesToMaterialize) {
                    const materializeId =
                        this._glyphIdByName.get(materializeName);
                    if (!materializeId) continue;
                    const existingIdx = glyphs
                        ? this._findFontJsonGlyphIndexByName(
                              glyphs,
                              materializeName
                          )
                        : -1;
                    const existingGlyph =
                        existingIdx >= 0
                            ? (glyphs![existingIdx] as Record<string, unknown>)
                            : undefined;
                    if (!existingGlyph || existingGlyph.id !== materializeId) {
                        this._patchGlyphFromYDoc(materializeName);
                        catalogMutatedGlyphs = true;
                    }
                }
            }
            // Checkpoint and live font-core applies both land here. The
            // committed-change listener misses a catalog that arrived as a
            // document snapshot, so sparse windows replan from this copy.
            if (
                this._isApplyingRemote &&
                this._sparseSession &&
                typeof window !== 'undefined'
            ) {
                window.dispatchEvent(
                    new CustomEvent('cloud-catalog-resident-closure')
                );
            }
        }
        return catalogMutatedGlyphs;
    }
    private _readNormalizedGlyphSnapshotFromYDoc(
        glyphName: string,
        readOptions?: { ignoreExisting?: boolean; existingGlyph?: unknown }
    ): Unsafe | null {
        const glyphMap = this._glyphMapForName(glyphName);
        if (!(glyphMap instanceof Y.Map) || glyphMap.size === 0) return null;
        const glyphSnapshot = this._normalizeGlyphSnapshot(
            fromYType(glyphMap),
            readOptions?.existingGlyph,
            {
                strictDrawings: true,
                ignoreExisting: readOptions?.ignoreExisting === true,
                cloneIncoming: false
            }
        ) as Unsafe;
        return glyphSnapshot;
    }
    private _invalidateFontJsonGlyphIndex(): void {
        this._docGlyphIndexSource = null;
        this._docGlyphIndexLength = -1;
        this._docGlyphIndexByName = null;
        this._docGlyphIndexById = null;
        this._docGlyphDuplicateIds = null;
    }
    private _noteFontJsonGlyphInserted(
        glyphs: Unsafe[],
        insertIndex: number,
        glyphSnapshot: Record<string, unknown>
    ): void {
        if (
            !this._docGlyphIndexByName ||
            !this._docGlyphIndexById ||
            !this._docGlyphDuplicateIds
        )
            return;
        if (insertIndex < this._docGlyphIndexLength) {
            for (const [k, idx] of this._docGlyphIndexByName) {
                if (idx >= insertIndex)
                    this._docGlyphIndexByName.set(k, idx + 1);
            }
            for (const [k, idx] of this._docGlyphIndexById) {
                if (idx >= insertIndex) this._docGlyphIndexById.set(k, idx + 1);
            }
        }
        const name = glyphSnapshot.name;
        if (typeof name === 'string' && !this._docGlyphIndexByName.has(name))
            this._docGlyphIndexByName.set(name, insertIndex);
        const id = glyphSnapshot.id;
        if (typeof id === 'string' && id) {
            if (this._docGlyphIndexById.has(id))
                this._docGlyphDuplicateIds.add(id);
            else this._docGlyphIndexById.set(id, insertIndex);
        }
        this._docGlyphIndexSource = glyphs;
        this._docGlyphIndexLength = glyphs.length;
    }
    private _ensureFontJsonGlyphIndex(glyphs: Unsafe[]): void {
        const sameGlyphSource =
            this._docGlyphIndexSource === glyphs ||
            (this._docHandle !== null &&
                getRustDocHandle(this._docGlyphIndexSource) ===
                    this._docHandle);
        if (
            sameGlyphSource &&
            this._docGlyphIndexLength === glyphs.length &&
            this._docGlyphIndexByName &&
            this._docGlyphIndexById &&
            this._docGlyphDuplicateIds
        )
            return;
        const byName = new Map<string, number>();
        const byId = new Map<string, number>();
        const duplicateIds = new Set<string>();
        for (let i = 0; i < glyphs.length; i += 1) {
            const g = glyphs[i];
            const name = g?.name;
            if (typeof name === 'string' && !byName.has(name))
                byName.set(name, i);
            const id = g?.id;
            if (typeof id === 'string' && id) {
                if (byId.has(id)) duplicateIds.add(id);
                else byId.set(id, i);
            }
        }
        this._docGlyphIndexSource = glyphs;
        this._docGlyphIndexLength = glyphs.length;
        this._docGlyphIndexByName = byName;
        this._docGlyphIndexById = byId;
        this._docGlyphDuplicateIds = duplicateIds;
    }
    private _isGlyphModeledInFontJson(
        glyphId: string,
        glyphName: string | null
    ): boolean {
        const glyphs = Array.isArray(this._docView()?.glyphs)
            ? (this._docView()!.glyphs as Unsafe[])
            : null;
        if (!glyphs) return false;
        if (this._findFontJsonGlyphIndexById(glyphs, glyphId) >= 0) return true;
        if (glyphName) {
            const byNameIndex = this._findFontJsonGlyphIndexByName(
                glyphs,
                glyphName
            );
            if (byNameIndex >= 0 && !glyphs[byNameIndex]?.id) return true;
        }
        return false;
    }
    /**
     * Check whether a loaded Room Layout 2 document (`features`, `catalog:*`,
     * `kerning:*`) matches the canonical Y.Doc projection in `_docView()`.
     */
    private _isLayoutDocumentModeledInFontJson(documentId: string): boolean {
        const fontRecord = this._docView() as Record<string, unknown> | null;
        if (!fontRecord || !this.roomLayout) return false;
        const topKey = layoutTopLevelKey(documentId);
        if (!topKey) return true;
        const projected = this._projectLogicalTopLevelFromYDoc({
            keys: [topKey],
            includeGlyphOrder: false
        });
        for (const key of projected.presentKeys) {
            if (!isDeepEqual(fontRecord[key], projected.values[key])) {
                return false;
            }
        }
        return true;
    }
    /**
     * Verify every loaded Room Layout 2 document (`features`, `catalog:*`,
     * `kerning:*`) matches the canonical Y.Doc projection in `_docView()`,
     * re-syncing only drifted top-level keys.
     */
    private _ensureLayoutDocsModeledInFontJson(): boolean {
        const fontRecord = this._docView() as Record<string, unknown> | null;
        if (!fontRecord || !this.roomLayout) return false;
        const topKeys = new Set<string>();
        for (const documentId of this._layoutDocs.keys()) {
            if (!isLayoutDocumentId(documentId)) continue;
            const topKey = layoutTopLevelKey(documentId);
            if (topKey) topKeys.add(topKey);
        }
        if (topKeys.size === 0) return false;
        const projected = this._projectLogicalTopLevelFromYDoc({
            keys: topKeys,
            includeGlyphOrder: false
        });
        const driftedKeys = new Set<string>();
        for (const key of projected.presentKeys) {
            if (!isDeepEqual(fontRecord[key], projected.values[key])) {
                driftedKeys.add(
                    key === CORE_CODEPOINT_INDEX_KEY
                        ? CORE_GLYPH_CATALOG_KEY
                        : key
                );
            }
        }
        if (driftedKeys.size === 0) return false;
        for (const key of driftedKeys) {
            this._syncTopLevelFontKeyFromYDoc(key, {
                skipGlyphMaterialization: true
            });
        }
        return true;
    }
    private _findFontJsonGlyphByName(
        glyphs: Unsafe[],
        glyphName: string
    ): Unsafe | undefined {
        const index = this._findFontJsonGlyphIndexByName(glyphs, glyphName);
        return index >= 0 ? glyphs[index] : undefined;
    }
    private _findFontJsonGlyphIndex(
        glyphs: Unsafe[],
        key: string,
        by: 'name' | 'id'
    ): number {
        this._ensureFontJsonGlyphIndex(glyphs);
        const indexMap =
            by === 'name'
                ? this._docGlyphIndexByName!
                : this._docGlyphIndexById!;
        const cached = indexMap.get(key);
        if (cached !== undefined && glyphs[cached]?.[by] === key) return cached;
        // A glyph name can be mutated in place on `_fontJson.glyphs` without
        // changing the array reference or length, so confirm misses against
        // the live array and rebuild the index only when it turns out stale.
        const liveIndex = glyphs.findIndex((g) => g?.[by] === key);
        if (cached !== undefined || liveIndex >= 0) {
            this._invalidateFontJsonGlyphIndex();
            this._ensureFontJsonGlyphIndex(glyphs);
        }
        return liveIndex;
    }
    private _findFontJsonGlyphIndexByName(
        glyphs: Unsafe[],
        glyphName: string
    ): number {
        return this._findFontJsonGlyphIndex(glyphs, glyphName, 'name');
    }
    private _findFontJsonGlyphIndexById(
        glyphs: Unsafe[],
        glyphId: string
    ): number {
        return this._findFontJsonGlyphIndex(glyphs, glyphId, 'id');
    }
    private _patchGlyphFromYDoc(glyphName: string): boolean {
        const patched = this._patchGlyphFromYDocInner(glyphName);
        if (patched) this._noteGlyphModelRebuilt([glyphName]);
        return patched;
    }
    private _patchGlyphFromYDocInner(glyphName: string): boolean {
        if (!this._docView()) return false;
        const fontRecord = this._docView() as Record<string, unknown>;
        const glyphs = Array.isArray(fontRecord.glyphs)
            ? (fontRecord.glyphs as Unsafe[])
            : [];
        if (!Array.isArray(fontRecord.glyphs)) {
            fontRecord.glyphs = glyphs;
            this._invalidateFontJsonGlyphIndex();
        }
        let glyphIndex = this._findFontJsonGlyphIndexByName(glyphs, glyphName);
        // CW-51: Direct Rust YrsDoc -> RustDocStore glyph sync (avoids JS
        // fromYType -> JSON.stringify -> doc_set_path double roundtrip).
        const directDocHandle =
            glyphIndex >= 0 ? getRustDocHandle(glyphs) : null;
        if (directDocHandle !== null && glyphIndex >= 0) {
            const directGlyphId = this._glyphIdByName.get(glyphName);
            const liveGlyphDoc = directGlyphId
                ? this._liveGlyphDoc(directGlyphId)
                : null;
            const directBackend = getRustDocBackend() as unknown as {
                yrs_glyph_doc_to_rust_doc?: (
                    yrsHandle: number,
                    docHandle: number,
                    glyphIdx: number
                ) => boolean;
                doc_revision(handle: number): number;
            };
            if (
                directGlyphId &&
                liveGlyphDoc &&
                !liveGlyphDoc._isDestroyed &&
                glyphs[glyphIndex]?.id === directGlyphId &&
                !this._docGlyphDuplicateIds?.has(directGlyphId) &&
                typeof directBackend.yrs_glyph_doc_to_rust_doc === 'function'
            ) {
                const prevRev = directBackend.doc_revision(directDocHandle);
                let directApplied = false;
                try {
                    directApplied = directBackend.yrs_glyph_doc_to_rust_doc(
                        liveGlyphDoc.handle,
                        directDocHandle,
                        glyphIndex
                    );
                } catch (err) {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    if (
                        msg.startsWith('GeometryIntegrity(') ||
                        msg.startsWith('INTEGRITY:')
                    ) {
                        throw new DrawingGeometryIntegrityError(msg);
                    }
                    throw err;
                }
                if (directApplied) {
                    syncReadWindowAfterDirectGlyphWrite(
                        directDocHandle,
                        glyphIndex,
                        prevRev
                    );
                    if (
                        glyphs[glyphIndex]?.name !== glyphName ||
                        glyphs[glyphIndex]?.id !== directGlyphId
                    ) {
                        this._invalidateFontJsonGlyphIndex();
                    }
                    return true;
                }
            }
        }
        const glyphSnapshot = this._readNormalizedGlyphSnapshotFromYDoc(
            glyphName,
            { ignoreExisting: true }
        );
        if (!glyphSnapshot) {
            const glyphId = this._glyphIdByName.get(glyphName) ?? null;
            if (glyphId) {
                const byId = this._findFontJsonGlyphIndexById(glyphs, glyphId);
                if (byId >= 0) glyphIndex = byId;
                else if (glyphIndex >= 0 && glyphs[glyphIndex]?.id) {
                    glyphIndex = glyphs.findIndex(
                        (glyph) =>
                            glyph?.id === glyphId ||
                            (!glyph?.id && glyph?.name === glyphName)
                    );
                }
            }
            if (glyphIndex >= 0) {
                spliceArrayDiscard(glyphs, glyphIndex, 1);
                this._invalidateFontJsonGlyphIndex();
            }
            return true;
        }
        // One entry per glyph: a glyph's room can name it by a name core has
        // already renamed (a catch-up older than the rename). Find the entry
        // by its immutable id too, and drop any second entry with that id,
        // or the window shows the glyph twice, under both names.
        const glyphId =
            this._glyphIdByName.get(glyphName) ||
            (typeof (glyphSnapshot as { id?: unknown }).id === 'string'
                ? ((glyphSnapshot as { id?: string }).id as string)
                : null);
        if (glyphIndex < 0 && glyphId)
            glyphIndex = this._findFontJsonGlyphIndexById(glyphs, glyphId);
        if (
            glyphId &&
            (this._docGlyphDuplicateIds?.has(glyphId) ||
                (glyphIndex >= 0 && glyphs[glyphIndex]?.id !== glyphId))
        ) {
            let spliced = false;
            for (let index = glyphs.length - 1; index >= 0; index -= 1) {
                if (index !== glyphIndex && glyphs[index]?.id === glyphId) {
                    spliceArrayDiscard(glyphs, index, 1);
                    spliced = true;
                    if (index < glyphIndex) glyphIndex -= 1;
                }
            }
            if (spliced) this._invalidateFontJsonGlyphIndex();
        }
        if (glyphIndex >= 0) {
            const existingGlyph = glyphs[glyphIndex];
            const prevName = existingGlyph?.name;
            const prevId = existingGlyph?.id;
            if (
                existingGlyph &&
                typeof existingGlyph === 'object' &&
                !Array.isArray(existingGlyph)
            ) {
                if (getRustDocHandle(existingGlyph) !== null) {
                    const snapshotDrawings = Array.isArray(
                        (glyphSnapshot as Unsafe).layers
                    )
                        ? ((glyphSnapshot as Unsafe).layers as Unsafe[])
                        : [];
                    for (const drawingSnapshot of snapshotDrawings) {
                        if (
                            typeof drawingSnapshot?.id !== 'string' ||
                            !drawingSnapshot.id
                        ) {
                            throw new Error(
                                'malformed glyph snapshot: drawing missing id'
                            );
                        }
                    }
                    glyphs[glyphIndex] = glyphSnapshot;
                } else {
                    this._assignGlyphSnapshotInPlace(
                        existingGlyph,
                        glyphSnapshot
                    );
                }
            } else glyphs[glyphIndex] = glyphSnapshot;
            if (
                glyphs[glyphIndex]?.name !== prevName ||
                glyphs[glyphIndex]?.id !== prevId
            )
                this._invalidateFontJsonGlyphIndex();
            return true;
        }
        const yGlyphsMap = this.fontMap.get('glyphs');
        if (!(yGlyphsMap instanceof Y.Map) && !this._heldGlyphDocCount()) {
            glyphs.push(glyphSnapshot);
            this._invalidateFontJsonGlyphIndex();
            return true;
        }
        // Prefer glyphOrder over Y.Map insertion order so newly added glyphs
        // land next to their namesake instead of at the end of the array.
        // Read `fontRecord.glyphOrder` when already synced to avoid marshaling
        // the entire `Y.Array` across WASM on every newly hydrated glyph.
        let orderedGlyphNames: string[];
        if (
            Array.isArray(fontRecord.glyphOrder) &&
            fontRecord.glyphOrder.length > 0
        ) {
            orderedGlyphNames = fontRecord.glyphOrder as string[];
        } else {
            const glyphOrder = this.fontMap.get('glyphOrder');
            orderedGlyphNames =
                glyphOrder instanceof Y.Array
                    ? glyphOrder.toArray().map(String)
                    : [];
        }
        if (orderedGlyphNames.length === 0)
            orderedGlyphNames = [...this._glyphIdByName.keys()];
        const glyphOrderIndex = orderedGlyphNames.indexOf(glyphName);
        if (glyphOrderIndex < 0) {
            glyphs.push(glyphSnapshot);
            this._invalidateFontJsonGlyphIndex();
            return true;
        }
        this._ensureFontJsonGlyphIndex(glyphs);
        let indexByGlyphName = this._docGlyphIndexByName!;
        let insertIndex = -1;
        for (let i = glyphOrderIndex + 1; i < orderedGlyphNames.length; i++) {
            const candidateName = orderedGlyphNames[i];
            let candidateIndex = indexByGlyphName.get(candidateName);
            if (
                candidateIndex !== undefined &&
                glyphs[candidateIndex]?.name !== candidateName
            ) {
                this._invalidateFontJsonGlyphIndex();
                this._ensureFontJsonGlyphIndex(glyphs);
                indexByGlyphName = this._docGlyphIndexByName!;
                candidateIndex = indexByGlyphName.get(candidateName);
            }
            if (
                candidateIndex !== undefined &&
                glyphs[candidateIndex]?.name === candidateName
            ) {
                insertIndex = candidateIndex;
                break;
            }
        }
        if (insertIndex < 0) {
            const newIdx = glyphs.length;
            glyphs.push(glyphSnapshot);
            this._noteFontJsonGlyphInserted(glyphs, newIdx, glyphSnapshot);
            return true;
        }
        glyphs.splice(insertIndex, 0, glyphSnapshot);
        this._noteFontJsonGlyphInserted(glyphs, insertIndex, glyphSnapshot);
        return true;
    }
    /**
     * Export the full Y.Doc state for bootstrapping a new window.
     */
    getFullState(): YjsUpdate {
        return this._encodeDocCached(this.yDoc).slice();
    }
    /**
     * Apply a full state snapshot (for new window bootstrap).
     * The receiving window should NOT call initFromJson() before this —
     * independently initialised Y.Docs have conflicting CRDT state.
     *
     * YJS_ONLY (N2): Binary Yjs state — no JSON crossing.
     * The explicit rehydrate below is reserved for bootstrap and rebaseline,
     * never for an ordinary committed update.
     */
    applyFullState(state: YjsUpdate | readonly YjsUpdate[]): void {
        this._withGlyphModelRebuild('rebaseline', null, () =>
            this._applyFullState(state)
        );
    }
    private _applyFullState(state: YjsUpdate | readonly YjsUpdate[]): void {
        let applied = false;
        this._pushApplyKind(ApplyKind.Remote);
        try {
            this._ensureDoc();
            if (state instanceof Uint8Array) {
                applyUpdateWithIntegrity(
                    this.yDoc,
                    state,
                    FONT_CORE_DOCUMENT_ID,
                    SYSTEM_REMOTE_ORIGIN,
                    this._brokenScope
                );
            } else if (state.length > 0) {
                applyUpdatesWithIntegrity(
                    this.yDoc,
                    state,
                    FONT_CORE_DOCUMENT_ID,
                    SYSTEM_REMOTE_ORIGIN,
                    this._brokenScope
                );
            }
            this._stateLoadedDocumentIds.add(FONT_CORE_DOCUMENT_ID);
            this._rehydrateEntireFontJsonFromYDoc({
                mergeExistingGlyphs: true
            });
            this._canonicalizeFullStateRawFontJson();
            this._onAfterSync?.();
            this._onRemoteChange?.([]);
            applied = true;
        } finally {
            this._popApplyKind();
        }
        if (applied) {
            this._notifyCoreHydrated();
            this._flushStrandedOutboxes();
        }
    }
    /** Encode the full Y.Doc state as a Yjs update binary. */
    encodeBridgeState(): YjsUpdate {
        return this.encodeDocumentState(FONT_CORE_DOCUMENT_ID);
    }
    /** Encode the Y.Doc state vector (compact — one entry per known client). */
    encodeBridgeStateVector(): YjsUpdate {
        return this.encodeDocumentStateVector(FONT_CORE_DOCUMENT_ID);
    }
    /**
     * Register a callback that will be called with every binary Yjs update
     * (both local edits and remote/undo changes) and the accompanying
     * ChangeLogEntry list. Pass `null` to unregister.
     *
     * The callback is intended to forward updates to the WASM compilation
     * worker so it can maintain its own Rust Y.Doc without receiving the full
     * font JSON on every edit.
     */
    setYjsWorkerCallback(cb: YjsWorkerCallback | null): void {
        this._yjsWorkerCallback = cb;
    }
    setWorkerDocumentReplaceCallback(
        cb:
            | ((
                  documentId: string,
                  state: YjsUpdate,
                  options?: {
                      firstTimeHydration?: boolean;
                      deletedGlyphCatchUp?: boolean;
                  }
              ) => void)
            | null,
        options?: { lazyState?: boolean }
    ): void {
        this._workerDocumentReplaceCallback = cb;
        this._workerDocumentReplaceLazyState = Boolean(
            cb && options?.lazyState
        );
    }
    setCatchUpReconciliationCallback(
        cb: CatchUpReconciliationCallback | null
    ): void {
        this._catchUpReconciliationCallback = cb;
    }
    setWorkerDocumentUnloadCallback(
        cb: ((documentIds: string[]) => void) | null
    ): void {
        this._workerDocumentUnloadCallback = cb;
    }
    /**
     * Apply a Yjs update directly to the Y.Doc without triggering compilation
     * or JSON synchronisation.  Used by CloudAdapter to re-seed the Y.Doc
     * after a bridge replacement (fontModelReady) so that subsequent
     * incremental updates from remote peers can be applied (their left-sibling
     * references will be resolvable).
     */
    applyYDocUpdateSilent(
        update: YjsUpdate,
        documentId: string = FONT_CORE_DOCUMENT_ID
    ): void {
        if (!update || update.length === 0) return;
        const doc = this._requireDocForId(documentId);
        applyUpdateWithIntegrity(
            doc,
            update,
            documentId,
            SYSTEM_REMOTE_ORIGIN,
            this._brokenScope
        );
        // The whole state of the replaced engine's document.
        this._stateLoadedDocumentIds.add(documentId);
    }
    private _createOperationChangeLogEntry(
        operation: TransactionBufferedOperation,
        ctx: {
            timestamp: number;
            historyItemId: string;
            label: string | null;
            transactionId: number | null;
            historyTarget?: TransactionHistoryTarget | null;
            undoScope?: UndoScope;
            undoSurfaceAffinity: UndoSurfaceAffinity | null;
            originatingDrawing: {
                glyphName: string | null;
                layerId: string | null;
            };
            promptGroupId?: string | null;
            historySummary?: string | null;
            transactionDurationMs?: number | null;
            includeEditSource?: boolean;
            fallbackCompileChangeSource?: string | null;
            fallbackCompileEditType?: string | null;
            replaySetOnly?: boolean;
        }
    ): ChangeLogEntry {
        const operationHistoryTarget =
            ctx.historyTarget ?? this._deriveHistoryTarget(operation.path);
        const workerReplayTargets = this._deriveWorkerReplayTargets(operation);
        const detachedOldValue = detachRustDocProxy(operation.oldValue);
        const detachedNewValue = detachRustDocProxy(operation.newValue);
        const replayOldValue = ctx.replaySetOnly
            ? operation.op !== 'set'
                ? undefined
                : operation.applyOldValue === undefined
                  ? detachedOldValue
                  : cloneHistoryValue(operation.applyOldValue)
            : operation.applyOldValue === undefined
              ? detachedOldValue
              : cloneHistoryValue(operation.applyOldValue);
        const replayNewValue = ctx.replaySetOnly
            ? operation.op !== 'set'
                ? undefined
                : operation.applyNewValue === undefined
                  ? detachedNewValue
                  : cloneHistoryValue(operation.applyNewValue)
            : operation.applyNewValue === undefined
              ? detachedNewValue
              : cloneHistoryValue(operation.applyNewValue);
        return createLogEntry({
            timestamp: ctx.timestamp,
            windowId: this.windowId,
            windowRoleLabel: this._getWindowRoleLabel(),
            historyItemId: ctx.historyItemId,
            ...(ctx.promptGroupId !== undefined
                ? { promptGroupId: ctx.promptGroupId }
                : {}),
            ...(ctx.historySummary !== undefined
                ? { historySummary: ctx.historySummary }
                : {}),
            historyAction: 'change',
            transactionLabel: ctx.label,
            transactionId: ctx.transactionId,
            ...(ctx.transactionDurationMs !== undefined
                ? { transactionDurationMs: ctx.transactionDurationMs }
                : {}),
            op: operation.op,
            undoScope:
                ctx.undoScope ??
                this._deriveUndoScope(
                    deriveGlyphName(operation.path),
                    deriveDrawingId(operation.path)
                ),
            undoSurfaceAffinity: ctx.undoSurfaceAffinity,
            path: joinPathWithGlyphSeparator(operation.path),
            oldValue: detachedOldValue,
            newValue: detachedNewValue,
            ...(ctx.includeEditSource
                ? { editSource: operation.editSource ?? null }
                : {}),
            compileChangeSource:
                operation.compileChangeSource ??
                ctx.fallbackCompileChangeSource ??
                null,
            compileEditType:
                operation.compileEditType !== undefined
                    ? operation.compileEditType
                    : (ctx.fallbackCompileEditType ?? null),
            replayOldValue,
            replayNewValue,
            visualAnchorSide: operation.visualAnchorSide ?? null,
            workerReplayTargets,
            glyphRenames: operation.glyphRenames,
            historyTargetType: operationHistoryTarget?.type ?? null,
            historyTargetKey: operationHistoryTarget?.key ?? null,
            historyTargetLabel: operationHistoryTarget?.label ?? null,
            originatingGlyphName: ctx.originatingDrawing.glyphName,
            originatingLayerId: ctx.originatingDrawing.layerId
        });
    }
    applyLocalGeneratedYjsUpdate(
        update: YjsUpdate,
        operations: TransactionBufferedOperation[],
        label: string | null,
        historyTarget?: TransactionHistoryTarget | null,
        documentUpdates?: Array<{ documentId: string; update: YjsUpdate }>,
        postApplyOperations?: TransactionBufferedOperation[]
    ): TransactionCommitResult | null {
        this._assertLocalWriteAllowed(label ? `edit “${label}”` : 'edit');
        const packets = (documentUpdates || []).filter(
            (packet) => packet.update?.length
        );
        const normalizedPostApplyOperations = (postApplyOperations || [])
            .filter((operation) => operation.path.length > 0)
            .map((operation) => this._normalizeBufferedOperation(operation));
        const normalizedOperations = [
            ...operations
                .filter((operation) => operation.path.length > 0)
                .map((operation) =>
                    this._normalizeBufferedOperation(operation)
                ),
            ...normalizedPostApplyOperations
        ];
        if (
            (!update?.length && !packets.length) ||
            !normalizedOperations.length
        )
            return null;
        if (this._tx.kind === 'open') {
            throw new Error(
                'applyLocalGeneratedYjsUpdate does not support open transactions'
            );
        }
        // Undivided worker bytes belong to exactly one document; they never
        // go into font-core in place of the documents they were made for.
        if (
            !packets.length &&
            new Set(
                normalizedOperations.map((operation) =>
                    this.documentIdForPath(operation.path)
                )
            ).size !== 1
        ) {
            throw new Error(
                '[PatchSyncEngine] Refusing a worker update that spans several documents without one packet per document'
            );
        }
        const scopeInfo = this._deriveBufferedScope(normalizedOperations);
        const nextHistoryItemId = this._createHistoryItemId();
        const timestamp = Date.now();
        const undoSurfaceAffinity = this._resolveCommitUndoSurfaceAffinity({
            label,
            historyTarget,
            operations: normalizedOperations
        });
        const originatingDrawing =
            this._resolveCommitOriginatingDrawing(normalizedOperations);
        const changeLogEntries: ChangeLogEntry[] = normalizedOperations.map(
            (operation) =>
                this._createOperationChangeLogEntry(operation, {
                    timestamp,
                    historyItemId: nextHistoryItemId,
                    label,
                    transactionId: null,
                    historyTarget,
                    undoScope: scopeInfo.scope,
                    undoSurfaceAffinity,
                    originatingDrawing,
                    replaySetOnly: true
                })
        );
        const uniqueDocumentIds = [
            ...new Set(
                normalizedOperations.map((operation) =>
                    this.documentIdForPath(operation.path)
                )
            )
        ];
        const packetsToApply =
            packets.length > 0
                ? packets
                : [
                      {
                          documentId: uniqueDocumentIds[0],
                          update
                      }
                  ];
        const postApplyDocIds = [
            ...new Set(
                normalizedPostApplyOperations.map((operation) =>
                    this.documentIdForPath(
                        this._toYDocPath(operation.applyPath ?? operation.path)
                    )
                )
            )
        ];
        const layout = this.roomLayout;
        const mastersOperation =
            layout !== null
                ? normalizedOperations.find(
                      (operation) =>
                          operation.path.length === 1 &&
                          operation.path[0] === 'masters'
                  )
                : undefined;
        const prevStationIds = mastersOperation
            ? new Set(this._stationIds())
            : null;
        const nextStationsList =
            mastersOperation && Array.isArray(mastersOperation.newValue)
                ? (mastersOperation.newValue as unknown[])
                : null;
        const nextStationIds = nextStationsList
            ? new Set(
                  nextStationsList
                      .map((station) => (station as { id?: unknown })?.id)
                      .filter((id): id is string => typeof id === 'string')
              )
            : null;
        const removedStationIds =
            prevStationIds && nextStationIds
                ? [...prevStationIds].filter((id) => !nextStationIds.has(id))
                : [];
        if (
            mastersOperation &&
            removedStationIds.length > 0 &&
            Array.isArray(mastersOperation.oldValue)
        ) {
            // Hydrate removed stations' kerning from Layout 2 kerning shards
            // into the history entry's oldValue/replayOldValue so Undo restores
            // their kerning via _layoutSetPath (Rust remove_masters_yjs reads
            // old_masters from font-core, which omits kerning in Layout 2).
            const kerningByStation = this._readAllKerningPairsByStation();
            const removedSet = new Set(removedStationIds);
            const enrichedOldMasters = (
                mastersOperation.oldValue as unknown[]
            ).map((station) => {
                if (
                    !station ||
                    typeof station !== 'object' ||
                    Array.isArray(station)
                )
                    return station;
                const record = station as Record<string, unknown>;
                const id = typeof record.id === 'string' ? record.id : '';
                if (!id || !removedSet.has(id)) return station;
                const entry = kerningByStation.get(id);
                return {
                    ...record,
                    kerning: entry?.l ?? {},
                    kerning_rtl: entry?.r ?? {}
                };
            });
            mastersOperation.oldValue = enrichedOldMasters;
            const mastersEntry = changeLogEntries.find(
                (entry) => entry.path === 'masters'
            );
            if (mastersEntry) {
                mastersEntry.oldValue = enrichedOldMasters;
                if (mastersEntry.op === 'set') {
                    mastersEntry.replayOldValue = enrichedOldMasters;
                }
                changeLogEntryApproxBytesCache.delete(mastersEntry);
            }
        }
        const layoutKerningDocIds =
            layout && mastersOperation ? kerningRoomIds(layout) : [];
        const allTouchedDocIds = [
            ...new Set([
                ...packetsToApply.map((packet) => packet.documentId),
                ...postApplyDocIds,
                ...layoutKerningDocIds
            ])
        ];
        for (const documentId of allTouchedDocIds) {
            const glyphId = glyphIdFromDocumentId(documentId);
            if (glyphId) {
                const entry = this._glyphShards.get(glyphId);
                if (!entry) {
                    throw new Error(
                        `[PatchSyncEngine] “${documentId}” is not loaded in this window`
                    );
                }
                assertDocumentWritable(
                    entry.kind === 'live' ? entry.doc : null,
                    documentId,
                    this._brokenScope
                );
            } else {
                assertDocumentWritable(
                    this._requireDocForId(documentId),
                    documentId,
                    this._brokenScope
                );
            }
        }
        this._pushApplyKind(ApplyKind.ManualEmit);
        this._deferEvictSweepDepth += 1;
        try {
            // The worker's bytes never go out themselves: applying them here
            // queues exactly what they changed in this window's documents,
            // and that is what is sent, with the revision stamp added below.
            for (const packet of packetsToApply) {
                const targetDoc = this._requireDocForId(packet.documentId);
                applyUpdateWithIntegrity(
                    targetDoc,
                    packet.update,
                    packet.documentId,
                    this._originForDocument(
                        packet.documentId,
                        scopeInfo.origin
                    ),
                    this._brokenScope
                );
            }
            if (
                layout &&
                mastersOperation &&
                prevStationIds &&
                nextStationsList
            ) {
                // Mirror _layoutSetPath's Layout 2 station-list kerning sync:
                // write copied/new station kerning into kerning:* shards and
                // delete removed stations' kerning so shards stay coherent.
                for (const stationId of removedStationIds)
                    this._deleteStationKerning(stationId);
                for (const station of nextStationsList) {
                    const id = (station as { id?: unknown } | null)?.id;
                    if (typeof id === 'string' && !prevStationIds.has(id))
                        this._writeStationKerningFromValue(station);
                }
            }
            for (const documentId of postApplyDocIds) {
                const targetDoc = this._requireDocForId(documentId);
                const opsForDoc = normalizedPostApplyOperations.filter(
                    (operation) =>
                        this.documentIdForPath(
                            this._toYDocPath(
                                operation.applyPath ?? operation.path
                            )
                        ) === documentId
                );
                this._transactOrMarkBroken(
                    targetDoc,
                    documentId,
                    () => {
                        for (const operation of opsForDoc)
                            this._applyBufferedOperation(operation);
                    },
                    this._originForDocument(documentId, scopeInfo.origin)
                );
            }
            // Append to history only after every document update succeeded so
            // a pre-apply refusal (e.g. ClockGapError) or write error never
            // leaves phantom uncommitted entries in _changeLog.
            this._appendChangeLogEntries(changeLogEntries);
            const localUpdateLogIndexBeforeCommit =
                this._lastLocalUpdateLogIndex;
            // Reads back what this window generated and just wrote.
            this._withGlyphModelRebuild(
                'read-back',
                null,
                () => this._syncRemoteJsonFromYDoc(changeLogEntries),
                { silent: true }
            );
            this._onAfterSync?.({ syncedEntries: changeLogEntries });
            this._onDirty?.();
            if (
                this._lastLocalUpdateLogIndex ===
                localUpdateLogIndexBeforeCommit
            ) {
                this._lastLocalUpdateLogIndex = this._changeLog.length;
                this._trimChangeLogIfNeeded();
                // Peers fetch glyph shards outside their live set only when
                // the shard's revision changes, like for any other edit.
                // Stamp every touched glyph so the stamp travels in its
                // packet, and publish the revisions on font-core after the
                // glyph packets.
                const glyphIds = [
                    ...new Set(
                        allTouchedDocIds
                            .filter((documentId) =>
                                documentId.startsWith('glyph:')
                            )
                            .map((documentId) =>
                                documentId.slice('glyph:'.length)
                            )
                    )
                ];
                this._withGlyphRevisionCatchUp(glyphIds, () => {
                    this._emitLocalUpdateBatch(
                        allTouchedDocIds
                            .map((documentId) => ({
                                update: this._takeOutbox(documentId),
                                entries: changeLogEntries,
                                documentId
                            }))
                            .filter(
                                (packet) => !isEmptyYjsUpdate(packet.update)
                            )
                    );
                });
            }
        } finally {
            this._deferEvictSweepDepth = Math.max(
                0,
                this._deferEvictSweepDepth - 1
            );
            if (this._deferEvictSweepDepth === 0) {
                this._evictIdleLiveGlyphDocs();
            }
            this._popApplyKind();
        }
        this._flushStrandedOutboxes();
        return this._buildCommitResult(changeLogEntries);
    }
    private _buildCommitResult(
        changeLogEntries: ChangeLogEntry[]
    ): TransactionCommitResult {
        return {
            changeLogEntries,
            workerReplayTargets: normalizeWorkerReplayTargets(
                changeLogEntries.flatMap((entry) => entry.workerReplayTargets)
            ),
            changedGlyphNames: [
                ...new Set(
                    changeLogEntries
                        .map((entry) => deriveGlyphNameFromPath(entry.path))
                        .filter((glyphName): glyphName is string =>
                            Boolean(glyphName)
                        )
                )
            ],
            changedLayerIds: [
                ...new Set(
                    changeLogEntries
                        .map((entry) => deriveDrawingIdFromPath(entry.path))
                        .filter((drawingId): drawingId is string =>
                            Boolean(drawingId)
                        )
                )
            ]
        };
    }
    // ── Change log ───────────────────────────────────────────────
    /** Get the full change log. */
    getChangeLog(): ChangeLogEntry[] {
        return this._changeLog;
    }
    getCollaborationLog(): CollaborationLogItem[] {
        return this._collaborationLog;
    }
    /** Import change log entries (e.g. from another window). */
    importChangeLog(
        entries: ChangeLogEntry[],
        collaboratorTouchState?: CollaboratorTouchSnapshot | null
    ): void {
        this._changeLog = entries.map((entry) =>
            normalizeChangeLogEntry(entry)
        );
        this._changeLogApproxBytes = this._changeLog.reduce(
            (sum, entry) => sum + getChangeLogEntryApproxBytes(entry),
            0
        );
        this._lastLocalUpdateLogIndex = this._changeLog.length;
        this._collaboratorTouches = [];
        this._collaboratorDrawingSetTouches = [];
        this._droppedCollaboratorTouchMaxSeq = null;
        this._stationIdByHistoryEntryId.clear();
        if (collaboratorTouchState) {
            this.importCollaboratorTouchState(collaboratorTouchState);
        }
        invalidateHistoryStateCache(this._changeLog);
        this._historyGlyphNames = null;
        this._trimChangeLogIfNeeded();
    }
    /**
     * Export collaborator-touch and station-id history metadata shifted to a
     * linked-window bootstrap change-log slice starting at `sliceStartIndex`.
     */
    exportCollaboratorTouchState(
        sliceStartIndex: number = 0
    ): CollaboratorTouchSnapshot {
        const offset = Math.max(0, Math.floor(sliceStartIndex));
        let shiftedDroppedMaxSeq: number | null =
            this._droppedCollaboratorTouchMaxSeq !== null &&
            this._droppedCollaboratorTouchMaxSeq > offset
                ? this._droppedCollaboratorTouchMaxSeq - offset
                : null;
        const touches: CollaboratorTouchSnapshot['touches'] = [];
        for (const touch of this._collaboratorTouches) {
            if (touch.seq > offset) {
                touches.push({
                    seq: touch.seq - offset,
                    path: touch.path,
                    ...(touch.isBackground ? { isBackground: true } : undefined)
                });
            }
        }
        const drawingSetTouches: CollaboratorTouchSnapshot['drawingSetTouches'] =
            [];
        for (const touch of this._collaboratorDrawingSetTouches) {
            if (touch.seq > offset) {
                drawingSetTouches.push({
                    seq: touch.seq - offset,
                    glyphName: touch.glyphName
                });
            }
        }
        const stationIdByHistoryEntryId: Array<[number, string]> = [];
        if (this._stationIdByHistoryEntryId.size > 0) {
            for (let i = offset; i < this._changeLog.length; i += 1) {
                const entryId = this._changeLog[i]?.id;
                if (typeof entryId !== 'number') continue;
                const stationId = this._stationIdByHistoryEntryId.get(entryId);
                if (stationId)
                    stationIdByHistoryEntryId.push([entryId, stationId]);
            }
        }
        return {
            touches,
            drawingSetTouches,
            droppedMaxSeq: shiftedDroppedMaxSeq,
            ...(stationIdByHistoryEntryId.length > 0
                ? { stationIdByHistoryEntryId }
                : undefined)
        };
    }
    /**
     * Install collaborator-touch and station-id history metadata received
     * alongside `importChangeLog` during linked-window bootstrap.
     */
    importCollaboratorTouchState(
        snapshot: CollaboratorTouchSnapshot | null | undefined
    ): void {
        if (!snapshot || typeof snapshot !== 'object') return;
        const maxSeq = this._changeLog.length;
        this._collaboratorTouches = Array.isArray(snapshot.touches)
            ? snapshot.touches
                  .filter(
                      (touch) =>
                          touch &&
                          typeof touch.path === 'string' &&
                          touch.path.length > 0 &&
                          Number.isFinite(touch.seq) &&
                          touch.seq >= 0
                  )
                  .map((touch) => ({
                      seq: Math.min(maxSeq, Math.floor(touch.seq)),
                      path: touch.path,
                      ...(touch.isBackground
                          ? { isBackground: true }
                          : undefined)
                  }))
            : [];
        this._collaboratorDrawingSetTouches = Array.isArray(
            snapshot.drawingSetTouches
        )
            ? snapshot.drawingSetTouches
                  .filter(
                      (touch) =>
                          touch &&
                          typeof touch.glyphName === 'string' &&
                          touch.glyphName.length > 0 &&
                          Number.isFinite(touch.seq) &&
                          touch.seq >= 0
                  )
                  .map((touch) => ({
                      seq: Math.min(maxSeq, Math.floor(touch.seq)),
                      glyphName: touch.glyphName
                  }))
            : [];
        this._droppedCollaboratorTouchMaxSeq =
            typeof snapshot.droppedMaxSeq === 'number' &&
            Number.isFinite(snapshot.droppedMaxSeq) &&
            snapshot.droppedMaxSeq >= 0
                ? Math.min(maxSeq, Math.floor(snapshot.droppedMaxSeq))
                : null;
        this._stationIdByHistoryEntryId.clear();
        if (Array.isArray(snapshot.stationIdByHistoryEntryId)) {
            for (const pair of snapshot.stationIdByHistoryEntryId) {
                if (
                    Array.isArray(pair) &&
                    typeof pair[0] === 'number' &&
                    typeof pair[1] === 'string' &&
                    pair[1].length > 0
                )
                    this._stationIdByHistoryEntryId.set(pair[0], pair[1]);
            }
        }
    }
    private _capCollaborationLog(): void {
        const MAX_COLLABORATION_LOG_ITEMS = 200;
        const MAX_COLLABORATION_LOG_BYTES = 512 * 1024;
        if (this._collaborationLog.length > MAX_COLLABORATION_LOG_ITEMS) {
            this._collaborationLog.splice(
                0,
                this._collaborationLog.length - MAX_COLLABORATION_LOG_ITEMS
            );
        }
        if (this._collaborationLog.length <= 1) return;
        let retainedBytes = 0;
        let cutoff = 0;
        for (let i = this._collaborationLog.length - 1; i >= 0; i -= 1) {
            retainedBytes += estimateValueApproxBytes(
                this._collaborationLog[i]
            );
            if (
                retainedBytes > MAX_COLLABORATION_LOG_BYTES &&
                i < this._collaborationLog.length - 1
            ) {
                cutoff = i + 1;
                break;
            }
        }
        if (cutoff > 0) this._collaborationLog.splice(0, cutoff);
    }
    importCollaborationMessages(messages: CollaborationLogItem[]): void {
        this._collaborationLog = [...messages];
        this._capCollaborationLog();
        this._notifyCollaborationLogListeners();
    }
    mergeImportedCollaborationMessages(messages: CollaborationLogItem[]): void {
        const existing = new Map<string, CollaborationLogItem>();
        for (const item of [...messages, ...this._collaborationLog])
            existing.set(item.id, item);
        this._collaborationLog = [...existing.values()].sort(
            (left, right) => left.timestamp - right.timestamp
        );
        this._capCollaborationLog();
        this._notifyCollaborationLogListeners();
    }
    private _getNewChangeLogEntriesForLocalUpdate(): ChangeLogEntry[] {
        const entries = this._changeLog.slice(this._lastLocalUpdateLogIndex);
        this._lastLocalUpdateLogIndex = this._changeLog.length;
        return entries;
    }
    private _clearHistoryAndTouchState(): void {
        this._clearEncodedDocCache();
        this._changeLog = [];
        this._changeLogApproxBytes = 0;
        this._stationIdByHistoryEntryId.clear();
        this._collaboratorTouches = [];
        this._collaboratorDrawingSetTouches = [];
        this._droppedCollaboratorTouchMaxSeq = null;
        this._collaborationLog = [];
    }
    /** Reset state (for tests). */
    reset(): void {
        this._clearHistoryAndTouchState();
        this._lastLocalUpdateLogIndex = 0;
        this._glyphRevisionClock = 0;
        this._resetGlyphRevisionTracking();
        this._historyReplaySession = { kind: 'idle' };
        this._tx = { kind: 'idle' };
        this._nextTxId = 1;
        this._nextHistoryItemId = 1;
        this._nextCollaborationMessageSequence = 1;
        resetLogCounter();
        this._notifyCollaborationLogListeners();
    }
    // ── Internal ─────────────────────────────────────────────────
    /**
     * Convert a babelfont JSON path to a Y.Doc path.
     *
     * Glyphs and drawings in Y.Doc are keyed by name/ID (Y.Map) rather than
     * array index. So ["glyphs", 0, "layers", 2, "width"] becomes
     * ["glyphs", "A", "layers", "drawing-uuid", "width"] etc.
     *
     * Since the model already passes human-readable keys (glyph names,
     * drawing IDs) for these segments, this function only needs to ensure
     * numeric array indices remain numbers for Y.Array segments.
     */
    private _toYDocPath(path: (string | number)[]): (string | number)[] {
        if (
            path[0] === 'features' &&
            path[1] === 'features' &&
            typeof path[2] === 'string'
        ) {
            const match = String(path[2]).match(/^feature-index:(\d+)$/);
            if (match) {
                return [
                    path[0],
                    path[1],
                    Number.parseInt(match[1], 10),
                    ...path.slice(3)
                ];
            }
        }
        return path;
    }
    /**
     * Sync the local babelfont JSON from the current Y.Doc state.
     * Called after remote updates or undo/redo.
     *
     * YJS_ONLY when fast path succeeds: _patchDrawingFromYDoc applies
     * only the touched drawings — no full JSON rebuild.
     * When scope hints are unavailable, the live JSON/model is rebuilt from
     * branch-scoped reads of top-level keys and glyph snapshots, not from a
     * monolithic yDocToJson conversion.
     */
    /**
     * Patch the live babelfontData object from the current Y.Doc state.
     *
     * When `scopeHint` is provided (drawing-scoped undo/redo), only that one
     * drawing is reconstructed from Y.Doc — ~100-1000× faster than a full
     * font rebuild for large fonts. Falls through to the full sync if any
     * Y.Doc path lookup fails.
     *
     * YJS_ONLY when _patchDrawingFromYDoc succeeds for all scopeHints
     * (per-drawing Y.Doc→JSON, no full rebuild).
     */
    private _syncJsonFromYDoc(
        scopeHints?:
            | { glyphName: string; layerId: string }
            | Array<{ glyphName: string; layerId: string }>
            | null
    ): void {
        const normalizedScopeHints = Array.isArray(scopeHints)
            ? normalizeWorkerReplayTargets(scopeHints)
            : scopeHints
              ? normalizeWorkerReplayTargets([scopeHints])
              : [];
        if (!this._docView()) return;
        const fingerprintTargets =
            normalizedScopeHints.length > 0 ? normalizedScopeHints : null;
        const previousFingerprintSnapshot =
            this._collectDrawingFingerprintSnapshot(fingerprintTargets);
        // Fast path: only reconstruct the touched drawings from Y.Doc.
        if (
            normalizedScopeHints.length > 0 &&
            normalizedScopeHints.every((scopeHint) =>
                this._patchDrawingFromYDoc(scopeHint)
            )
        ) {
            this._syncPatchedDrawingsIntoObjectModel(normalizedScopeHints);
            this._emitDrawingFingerprintChangedEvents(
                previousFingerprintSnapshot,
                this._collectDrawingFingerprintSnapshot(fingerprintTargets)
            );
            return;
        }
        throw new Error(
            'Steady-state Yjs synchronization requires valid drawing scope hints.'
        );
    }
    private _canPatchDrawingFromYDoc(scopeHint: {
        glyphName: string;
        layerId: string;
    }): boolean {
        const glyphMap = this._glyphMapForName(scopeHint.glyphName);
        const drawingsMap =
            glyphMap instanceof Y.Map ? glyphMap.get('layers') : null;
        const glyphs = (this._docView() as Unsafe)?.glyphs;
        const glyph = Array.isArray(glyphs)
            ? this._findFontJsonGlyphByName(glyphs, scopeHint.glyphName)
            : undefined;
        return (
            drawingsMap instanceof Y.Map &&
            drawingsMap.get(scopeHint.layerId) instanceof Y.Map &&
            glyph?.layers?.some(
                (drawing: Unsafe) => drawing?.id === scopeHint.layerId
            )
        );
    }
    private _patchDrawingFromYDoc(scopeHint: {
        glyphName: string;
        layerId: string;
    }): boolean {
        const patched = this._patchDrawingFromYDocInner(scopeHint);
        if (patched) this._noteGlyphModelRebuilt([scopeHint.glyphName]);
        return patched;
    }
    private _patchDrawingFromYDocInner(scopeHint: {
        glyphName: string;
        layerId: string;
    }): boolean {
        const glyphMap = this._glyphMapForName(scopeHint.glyphName);
        if (!(glyphMap instanceof Y.Map)) return false;
        const drawingsMap = glyphMap.get('layers');
        if (!(drawingsMap instanceof Y.Map)) return false;
        const drawingMap = drawingsMap.get(scopeHint.layerId);
        if (!(drawingMap instanceof Y.Map)) return false;
        const glyphs = (this._docView() as Unsafe).glyphs as
            Unsafe[] | undefined;
        const glyphIdx = glyphs
            ? this._findFontJsonGlyphIndexByName(glyphs, scopeHint.glyphName)
            : -1;
        if (glyphIdx < 0 || !glyphs) return false;
        // CW-87: Direct Rust YrsDoc -> RustDocStore single-drawing sync before
        // touching `glyphs[glyphIdx].layers` (avoids readCachedGlyphObject + JS JSON).
        const directDocHandle = getRustDocHandle(glyphs);
        if (directDocHandle !== null) {
            const directGlyphId = this._glyphIdByName.get(scopeHint.glyphName);
            const liveGlyphDoc = directGlyphId
                ? this._liveGlyphDoc(directGlyphId)
                : null;
            if (
                directGlyphId &&
                liveGlyphDoc &&
                !liveGlyphDoc._isDestroyed &&
                !this._docGlyphDuplicateIds?.has(directGlyphId)
            ) {
                const prevRev =
                    getRustDocBackend().doc_revision(directDocHandle);
                const applied = yrsDrawingToRustDoc(
                    liveGlyphDoc.handle,
                    directDocHandle,
                    glyphIdx,
                    scopeHint.layerId
                );
                if (applied === true) {
                    invalidateGlyphReadWindowEntry(
                        directDocHandle,
                        glyphIdx,
                        prevRev
                    );
                    return true;
                }
            }
        }
        const drawings = glyphs[glyphIdx].layers as Unsafe[] | undefined;
        const drawingIdx =
            drawings?.findIndex((l: Unsafe) => l.id === scopeHint.layerId) ??
            -1;
        if (drawingIdx < 0 || !drawings) return false;
        const patchedDrawing = this._normalizeDrawingSnapshot(
            scopeHint.layerId,
            fromYDrawing(drawingMap),
            undefined,
            false,
            undefined,
            true,
            true
        ) as Unsafe;
        if (
            getRustDocHandle(drawings) === null &&
            drawings[drawingIdx] &&
            typeof drawings[drawingIdx] === 'object' &&
            !Array.isArray(drawings[drawingIdx]) &&
            patchedDrawing &&
            typeof patchedDrawing === 'object' &&
            !Array.isArray(patchedDrawing)
        ) {
            this._assignJsonObjectInPlace(
                drawings[drawingIdx] as Record<string, unknown>,
                patchedDrawing as Record<string, unknown>
            );
        } else drawings[drawingIdx] = patchedDrawing;
        return true;
    }
    /**
     * Show another window's uncommitted drawings in this window's model
     * without recording a change or touching the documents. The commit that
     * follows replaces them; `revertLivePreviewDrawings` undoes them.
     */
    private _applyDrawingDataToModelDrawing(
        modelDrawing: Unsafe,
        data: Unsafe
    ): void {
        const backing = modelDrawing._getBackingRecord?.() as
            Record<string, unknown> | undefined;
        const hasOffset =
            data !== null &&
            data !== undefined &&
            typeof data === 'object' &&
            Object.prototype.hasOwnProperty.call(data, 'offset') &&
            data.offset !== undefined;
        const hadBackingOffset =
            backing !== undefined &&
            Object.prototype.hasOwnProperty.call(backing, 'offset') &&
            backing.offset !== undefined &&
            backing.offset !== 0;
        const normalizedOffset =
            typeof data?.offset === 'number' &&
            Number.isFinite(data.offset) &&
            data.offset !== 0
                ? data.offset
                : 0;
        modelDrawing.syncFromEditorDrawingData({
            width: data.width,
            ...(hasOffset || hadBackingOffset
                ? { offset: normalizedOffset }
                : {}),
            ...(data.height !== undefined ? { height: data.height } : {}),
            ...(data.vertWidth !== undefined
                ? { vertWidth: data.vertWidth }
                : {}),
            ...(data.shapes !== undefined ? { shapes: data.shapes } : {}),
            ...(data.anchors !== undefined ? { anchors: data.anchors } : {}),
            ...(data.guides !== undefined ? { guides: data.guides } : {}),
            ...(data.format_specific !== undefined
                ? { format_specific: data.format_specific }
                : {})
        });
        if (backing) {
            if (normalizedOffset !== 0) {
                backing.offset = normalizedOffset;
            } else {
                delete backing.offset;
            }
        }
        modelDrawing.invalidateContentCaches?.();
    }
    applyLivePreviewDrawings(
        records: Array<{
            glyphName: string;
            layerId: string;
            layerData: Babelfont.Layer;
        }>
    ): void {
        const fontModel = (window as Unsafe).fontManager?.currentFont
            ?.fontModel;
        if (!fontModel) return;
        withSuppressedModelRecording(() => {
            for (const record of records) {
                const modelDrawing = fontModel
                    .findGlyph?.(record.glyphName)
                    ?.findDrawingById?.(record.layerId);
                const data = record.layerData as Unsafe;
                if (
                    !modelDrawing ||
                    typeof modelDrawing.syncFromEditorDrawingData !== 'function'
                )
                    continue;
                this._applyDrawingDataToModelDrawing(modelDrawing, data);
            }
        });
    }
    /** The model drawings go back to what the documents hold. */
    /**
     * A drawing as its document holds it, decoded to drawing JSON, or null
     * when the document holds no such drawing. For diagnostics: it leaves the stored JSON and the model alone.
     */
    readStoredDrawing(
        glyphName: string,
        drawingId: string
    ): Record<string, unknown> | null {
        const drawingsMap = this._glyphMapForName(glyphName)?.get('layers');
        const drawingMap =
            drawingsMap instanceof Y.Map ? drawingsMap.get(drawingId) : null;
        if (!(drawingMap instanceof Y.Map)) return null;
        // A drawing that breaks an invariant throws here too: diagnostics
        // must show the damage, not hide it.
        return this._normalizeDrawingSnapshot(
            drawingId,
            fromYDrawing(drawingMap),
            undefined,
            false,
            undefined,
            true
        ) as Record<string, unknown>;
    }
    /**
     * Where a model drawing departs from what its document holds, in words,
     * or null when they match (fuzz and e2e diagnostics).
     */
    describeStoredDrawingDrift(
        glyphName: string,
        drawingId: string,
        modelDrawing: unknown
    ): { stored: string; model: string; difference: string | null } {
        const stored = this.readStoredDrawing(glyphName, drawingId);
        return {
            stored: drawingFingerprint(stored),
            model: drawingFingerprint(modelDrawing),
            difference: describeDrawingDifference(
                canonicalDrawing(modelDrawing),
                canonicalDrawing(stored)
            )
        };
    }
    /** The touched drawings of a remote update, as stored after it (collab-trace.ts). */
    private _traceRemoteUpdate(
        kind: string,
        documentId: string,
        entries: ChangeLogEntry[],
        options?: ApplyRemoteUpdateOptions
    ): void {
        const drawings = new Map<string, string>();
        const glyphNames = new Set<string>();
        for (const entry of entries) {
            const path = String(entry.path || '');
            const glyphName = this._deriveGlyphNameFromPath(path);
            if (!glyphName) continue;
            glyphNames.add(glyphName);
            const drawingId = this._deriveDrawingIdFromPath(path);
            if (drawingId) drawings.set(`${glyphName}/${drawingId}`, '');
        }
        const glyphs = Array.isArray((this._docView() as Unsafe)?.glyphs)
            ? ((this._docView() as Unsafe).glyphs as Unsafe[])
            : [];
        for (const key of drawings.keys()) {
            const [glyphName, drawingId] = key.split('/');
            drawings.set(
                key,
                drawingFingerprint(
                    glyphs
                        .find((glyph) => glyph?.name === glyphName)
                        ?.layers?.find(
                            (drawing: Unsafe) => drawing?.id === drawingId
                        )
                )
            );
        }
        recordCollabTrace(kind, glyphNames, {
            document: documentId,
            fromCollaborator: !!options?.fromCollaborator,
            fromLinkedWindow: !!options?.fromLinkedWindow,
            paths: [
                ...new Set(
                    entries.map((entry) =>
                        String(entry.path || '')
                            .split(':')
                            .slice(0, 2)
                            .join(':')
                    )
                )
            ],
            stored: Object.fromEntries(drawings)
        });
    }
    private _hasPendingCollaboratorGlyphRevision(glyphId: string): boolean {
        if (this._glyphRevisionsAwaitingFetch.has(glyphId)) return true;
        for (const held of this._heldGlyphRevisions.values()) {
            if (held.entries.has(glyphId)) return true;
        }
        return false;
    }
    /**
     * True when `glyphName` has an unfetched/held collaborator revision or an
     * active catch-up in flight (CT-143), so composites/dependents must not
     * recompose from its stale pre-catch-up outline or metrics.
     */
    hasPendingCollaboratorGlyphRevisionOrCatchUp(glyphName: string): boolean {
        const glyphId = this._glyphIdByName.get(glyphName);
        if (!glyphId) return false;
        return (
            this._hasPendingCollaboratorGlyphRevision(glyphId) ||
            this.hasGlyphCatchUp(glyphDocumentId(glyphId))
        );
    }
    /**
     * Write drawings the model shows ahead of the documents into them, and
     * send them. For a collaborator cascade whose stored result never caught
     * up with its sources: two windows recomposed one composite at once,
     * each from a view missing the other's source edit, and the stale write
     * won. Every window that saw both edits writes the same drawing.
     *
     * Outside the undo history: nobody here made this edit. Returns the
     * drawings written; one the documents already match is skipped.
     */
    writeLivePreviewDrawings(
        targets: Array<{ glyphName: string; layerId: string }>,
        options?: { knownDiffering?: boolean }
    ): Array<{ glyphName: string; layerId: string }> {
        this._assertLocalWriteAllowed('edit');
        const fontModel = (window as Unsafe).fontManager?.currentFont
            ?.fontModel;
        if (!fontModel || !this._docView()) return [];
        const knownDiffering = options?.knownDiffering === true;
        // Suspend LRU glyph-doc eviction for the batch so waking >64 target
        // glyphs cannot destroy earlier woken docs before their writes land.
        return this._withGlyphEvictionSuspended(() => {
            // What differs from the documents, by glyph document.
            const pendingWrites = new Map<
                string,
                Array<{
                    target: { glyphName: string; layerId: string };
                    drawingMap: Y.Map<unknown>;
                    record: Record<string, unknown>;
                }>
            >();
            for (const target of targets) {
                const glyphId = this._glyphIdByName.get(target.glyphName);
                // CT-132 / CT-137: Never write a duplicate `Settle collaborator cascade`
                // commit for a glyph whose collaborator revision is already
                // announced in the revision feed and awaiting fetch/relay or held.
                if (
                    glyphId &&
                    this._hasPendingCollaboratorGlyphRevision(glyphId)
                )
                    continue;
                const doc = glyphId ? this._wakeGlyphDoc(glyphId) : undefined;
                const drawingMap = (
                    doc?.getMap('glyph').get('layers') as
                        Y.Map<unknown> | undefined
                )?.get(target.layerId);
                const modelDrawing = fontModel
                    .findGlyph?.(target.glyphName)
                    ?.findDrawingById?.(target.layerId);
                if (
                    !glyphId ||
                    !doc ||
                    !(drawingMap instanceof Y.Map) ||
                    !modelDrawing
                )
                    continue;
                if (!knownDiffering) {
                    // Topology-only Rust fingerprint: a mismatch proves the
                    // drawing differs without calling `toJSON()`, but a match
                    // only proves equal topology (coordinates, transforms, and
                    // width can still differ) so fall through to the canonical
                    // content fingerprint.
                    const directModelFp = computeRustDocDrawingFingerprint(
                        (fontModel as Unsafe).docHandle ??
                            (modelDrawing as Unsafe)._data ??
                            (fontModel as Unsafe)._data,
                        target.glyphName,
                        target.layerId
                    );
                    const directYFp =
                        directModelFp !== null
                            ? computeYDrawingFingerprint(drawingMap)
                            : null;
                    const topologyDiffers =
                        directModelFp !== null &&
                        directYFp !== null &&
                        directModelFp !== directYFp;
                    if (!topologyDiffers) {
                        const recordForFp = (
                            typeof modelDrawing.toJSON === 'function'
                                ? modelDrawing.toJSON()
                                : modelDrawing
                        ) as Record<string, unknown>;
                        if (
                            drawingFingerprint(recordForFp) ===
                            drawingFingerprint(
                                fromYDrawingWithoutFormatSpecific(
                                    drawingMap,
                                    fromYDrawing
                                )
                            )
                        )
                            continue;
                    }
                }
                const record = (
                    typeof modelDrawing.toJSON === 'function'
                        ? modelDrawing.toJSON()
                        : modelDrawing
                ) as Record<string, unknown>;
                const writes = pendingWrites.get(glyphId) ?? [];
                writes.push({ target, drawingMap, record });
                pendingWrites.set(glyphId, writes);
            }
            const written: Array<{ glyphName: string; layerId: string }> = [];
            if (!pendingWrites.size) return written;
            for (const glyphId of pendingWrites.keys()) {
                assertDocumentWritable(
                    this._liveGlyphDoc(glyphId)!,
                    glyphDocumentId(glyphId),
                    this._brokenScope
                );
            }
            // One commit, stamped with glyph revisions like any commit: windows
            // that keep no socket for these glyphs learn of the writes from the
            // revision feed, and fetch them. One packet per glyph document.
            this._withGlyphRevisionCatchUp([...pendingWrites.keys()], () => {
                for (const [glyphId, writes] of pendingWrites) {
                    const doc = this._liveGlyphDoc(glyphId)!;
                    this._transactOrMarkBroken(
                        doc,
                        glyphDocumentId(glyphId),
                        () => {
                            for (const { drawingMap, record } of writes) {
                                this._replaceDrawingMapContents(
                                    drawingMap,
                                    record
                                );
                            }
                        },
                        LAYOUT_FORWARD_ORIGIN
                    );
                    const entries = writes.map(({ target, record }) =>
                        this._createSyntheticLogEntry({
                            transactionLabel: 'Settle collaborator cascade',
                            undoScope: 'layer',
                            path: joinPathWithGlyphSeparator([
                                'glyphs',
                                target.glyphName,
                                'layers',
                                target.layerId
                            ]),
                            newValue: cloneHistoryValue(record),
                            compileChangeSource: 'remote-cascade-preview',
                            compileEditType: 'anchor'
                        })
                    );
                    // Emitted, not committed: the change log, and so undo, never
                    // holds it.
                    this._emitLocalUpdate(
                        this._takeOutbox(glyphDocumentId(glyphId)),
                        entries,
                        glyphDocumentId(glyphId)
                    );
                }
            });
            // Reads back what the model just wrote.
            this._withGlyphModelRebuild(
                'read-back',
                null,
                () => {
                    for (const writes of pendingWrites.values()) {
                        for (const { target } of writes) {
                            this._patchDrawingFromYDoc(target);
                            written.push(target);
                        }
                    }
                },
                { silent: true }
            );
            return written;
        });
    }
    /**
     * True when the model shows this drawing other than its document.
     * Inspects dormant shards via a short-lived temporary Y.Doc so checking
     * unchanged composites never wakes or promotes them in the live LRU pool.
     */
    livePreviewDrawingDiffers(target: {
        glyphName: string;
        layerId: string;
    }): boolean {
        const fontModel = (window as Unsafe).fontManager?.currentFont
            ?.fontModel;
        const modelDrawing = fontModel
            ?.findGlyph?.(target.glyphName)
            ?.findDrawingById?.(target.layerId);
        const glyphId = this._glyphIdByName.get(target.glyphName);
        const shard = glyphId ? this._glyphShards.get(glyphId) : undefined;
        if (!shard || !modelDrawing) return false;
        const directModelFp = computeRustDocDrawingFingerprint(
            (fontModel as Unsafe).docHandle ??
                (modelDrawing as Unsafe)._data ??
                (fontModel as Unsafe)._data,
            target.glyphName,
            target.layerId
        );
        let cachedModelFp: string | null = null;
        const getModelFp = (): string => {
            if (cachedModelFp === null) {
                const record =
                    typeof modelDrawing.toJSON === 'function'
                        ? modelDrawing.toJSON()
                        : modelDrawing;
                cachedModelFp = drawingFingerprint(record);
            }
            return cachedModelFp;
        };
        const differsFromDoc = (doc: Y.Doc): boolean => {
            const drawingMap = (
                doc.getMap('glyph').get('layers') as Y.Map<unknown> | undefined
            )?.get(target.layerId);
            if (!(drawingMap instanceof Y.Map)) return false;
            if (directModelFp !== null) {
                const directYFp = computeYDrawingFingerprint(drawingMap);
                if (directYFp !== null && directModelFp !== directYFp) {
                    return true;
                }
            }
            return (
                getModelFp() !==
                drawingFingerprint(
                    fromYDrawingWithoutFormatSpecific(drawingMap, fromYDrawing)
                )
            );
        };
        if (shard.kind === 'live') return differsFromDoc(shard.doc);
        const tempDoc = new Y.Doc();
        try {
            Y.applyUpdate(tempDoc, shard.bytes);
            return differsFromDoc(tempDoc);
        } finally {
            tempDoc.destroy();
        }
    }
    revertLivePreviewDrawings(
        targets: Array<{ glyphName: string; layerId: string }>
    ): void {
        // The Yjs documents are the authority; the stored JSON may share
        // objects with the model drawings the preview just replaced.
        for (const target of targets) this._patchDrawingFromYDoc(target);
        this._syncPatchedDrawingsIntoObjectModel(targets);
        // CW-13: In shared-memory unified mode, an interleaved remote commit
        // during a live preview can publish the previewed DOC_STORE into
        // SHARED_ACTIVE_FONT. Re-sync the reverted glyphs so SHARED_ACTIVE_FONT
        // and the worker's derived caches drop the cancelled preview.
        const changedGlyphs = [
            ...new Set(
                targets
                    .map((target) => target.glyphName)
                    .filter(
                        (name): name is string =>
                            typeof name === 'string' && name.length > 0
                    )
            )
        ];
        const fm =
            typeof window !== 'undefined'
                ? (window as Unsafe).fontManager
                : undefined;
        const fc =
            typeof window !== 'undefined'
                ? (window as Unsafe).fontCompilation
                : undefined;
        if (changedGlyphs.length > 0) {
            if (typeof fm?.syncSharedFontCacheForGlyphs === 'function') {
                void fm
                    .syncSharedFontCacheForGlyphs(changedGlyphs, {
                        metaChanged: false,
                        dispatchGlyphChanged: true,
                        requestRecompile: true
                    })
                    .catch((err: unknown) => {
                        console.warn(
                            '[PatchSyncEngine] syncSharedFontCacheForGlyphs after revertLivePreviewDrawings failed:',
                            err
                        );
                    });
            } else if (fc?.isSharedMemoryUnifiedMode?.() === true) {
                void fc
                    .syncSharedFont({
                        changedGlyphs,
                        metaChanged: false
                    })
                    .then(() => {
                        if (typeof window !== 'undefined') {
                            window.dispatchEvent(
                                new CustomEvent('glyphChanged', {
                                    detail:
                                        changedGlyphs.length === 1
                                            ? { glyphName: changedGlyphs[0] }
                                            : {
                                                  glyphName: changedGlyphs[0],
                                                  glyphNames: changedGlyphs
                                              }
                                })
                            );
                        }
                    })
                    .catch((err: unknown) => {
                        console.warn(
                            '[PatchSyncEngine] syncSharedFont after revertLivePreviewDrawings failed:',
                            err
                        );
                    });
            }
        }
    }
    private _syncPatchedDrawingsIntoObjectModel(
        scopeHints: Array<{ glyphName: string; layerId: string }>
    ): void {
        const fontModel = (window as Unsafe).fontManager?.currentFont
            ?.fontModel;
        const glyphs = Array.isArray((this._docView() as Unsafe)?.glyphs)
            ? ((this._docView() as Unsafe).glyphs as Unsafe[])
            : [];
        if (!fontModel || glyphs.length === 0) return;
        const sharesBackingDrawing = (a: unknown, b: unknown): boolean => {
            if (a === b) return true;
            const handleA = getRustDocHandle(a);
            if (handleA === null || handleA !== getRustDocHandle(b))
                return false;
            const pathA = getRustDocPath(a);
            const pathB = getRustDocPath(b);
            if (!pathA || !pathB || pathA.length !== pathB.length) return false;
            for (let i = 0; i < pathA.length; i++) {
                if (pathA[i] !== pathB[i]) return false;
            }
            return true;
        };
        withSuppressedModelRecording(() => {
            for (const scopeHint of scopeHints) {
                const modelDrawing = fontModel
                    .findGlyph?.(scopeHint.glyphName)
                    ?.findDrawingById?.(scopeHint.layerId);
                const storedGlyph = this._findFontJsonGlyphByName(
                    glyphs,
                    scopeHint.glyphName
                );
                const storedDrawing = storedGlyph?.layers?.find(
                    (drawing: Unsafe) => drawing?.id === scopeHint.layerId
                );
                if (!modelDrawing || !storedDrawing) continue;
                if (sharesBackingDrawing(modelDrawing.data, storedDrawing)) {
                    modelDrawing.invalidateContentCaches?.();
                    continue;
                }
                if (
                    typeof modelDrawing.syncFromEditorDrawingData === 'function'
                ) {
                    this._applyDrawingDataToModelDrawing(
                        modelDrawing,
                        storedDrawing
                    );
                    continue;
                }
                const rawDrawingData = modelDrawing.toJSON?.();
                if (rawDrawingData && typeof rawDrawingData === 'object')
                    Object.assign(rawDrawingData, storedDrawing);
                modelDrawing.invalidateContentCaches?.();
            }
        });
    }
    private _syncPatchedDrawingTargetsFromYDoc(
        scopeHints: Array<{ glyphName: string; layerId: string }>
    ): Array<{ glyphName: string; layerId: string }> {
        const normalizedScopeHints = normalizeWorkerReplayTargets(scopeHints);
        if (!normalizedScopeHints.length || !this._docView()) return [];
        const previousFingerprintSnapshot =
            this._collectDrawingFingerprintSnapshot(normalizedScopeHints);
        const patchedScopeHints = normalizedScopeHints.filter((scopeHint) =>
            this._patchDrawingFromYDoc(scopeHint)
        );
        if (!patchedScopeHints.length) return [];
        this._syncPatchedDrawingsIntoObjectModel(patchedScopeHints);
        this._emitDrawingFingerprintChangedEvents(
            previousFingerprintSnapshot,
            this._collectDrawingFingerprintSnapshot(normalizedScopeHints)
        );
        return patchedScopeHints;
    }
    private _syncPatchedDrawingTargetsOnce(
        targets: Array<{ glyphName: string; layerId: string }>,
        syncedTargets?: Set<string>
    ): void {
        if (!targets.length) return;
        const unsynced = syncedTargets
            ? targets.filter(
                  (t) => !syncedTargets.has(`${t.glyphName}\0${t.layerId}`)
              )
            : targets;
        if (!unsynced.length) return;
        const patched = this._syncPatchedDrawingTargetsFromYDoc(unsynced);
        if (syncedTargets) {
            for (const t of patched)
                syncedTargets.add(`${t.glyphName}\0${t.layerId}`);
        }
    }
    /** Explicit history wipe: drops every undo and redo target. Rebaseline must not call this implicitly. */
    truncateUndoHistory(): void {
        this._changeLog = [];
        this._changeLogApproxBytes = 0;
        this._stationIdByHistoryEntryId.clear();
        this._collaboratorTouches = [];
        this._collaboratorDrawingSetTouches = [];
        this._droppedCollaboratorTouchMaxSeq = null;
        this._historyGlyphNames = null;
        this._lastLocalUpdateLogIndex = 0;
    }
    mergeRemoteUpdates(updates: Uint8Array[]): void {
        if (!updates.length) return;
        this._withGlyphModelRebuild('remote-update', null, () =>
            this._mergeRemoteUpdates(updates)
        );
    }
    private _mergeRemoteUpdates(updates: Uint8Array[]): void {
        if (!updates.length) return;
        this._pushApplyKind(ApplyKind.Remote);
        try {
            for (const update of updates) {
                if (update?.byteLength) {
                    applyUpdateWithIntegrity(
                        this.yDoc,
                        update,
                        FONT_CORE_DOCUMENT_ID,
                        SYSTEM_REMOTE_ORIGIN,
                        this._brokenScope
                    );
                }
            }
            this._rehydrateEntireFontJsonFromYDoc({
                preserveDormantExisting: true
            });
        } finally {
            this._popApplyKind();
        }
    }
    private _deriveUndoScope(
        glyphName: string | null,
        drawingId: string | null
    ): UndoScope {
        if (!glyphName) return 'font';
        if (drawingId) return 'layer';
        return 'glyph';
    }
    private _resolveCommitUndoSurfaceAffinity(options: {
        label?: string | null;
        historyTarget?: TransactionHistoryTarget | null;
        compileChangeSource?: string | null;
        operations: Array<{
            path: (string | number)[];
            editSource?: string | null;
            compileChangeSource?: string | null;
        }>;
    }): UndoSurfaceAffinity | null {
        let contextSurface: HistoryUndoSurface | null = null;
        try {
            contextSurface = getUndoRedoContext().surface;
        } catch {
            contextSurface = null;
        }
        const primary = options.operations[0];
        return resolveUndoSurfaceAffinity({
            contextSurface,
            editSource: primary?.editSource ?? null,
            compileChangeSource:
                primary?.compileChangeSource ??
                options.compileChangeSource ??
                null,
            historyTargetKey: options.historyTarget?.key ?? null,
            transactionLabel: options.label ?? null,
            paths: options.operations.map((operation) =>
                joinPathWithGlyphSeparator(operation.path)
            )
        });
    }
    private _resolveCommitOriginatingDrawing(
        operations: TransactionBufferedOperation[]
    ): { glyphName: string | null; layerId: string | null } {
        let contextSurface: HistoryUndoSurface | null = null;
        let contextGlyphName: string | null = null;
        let contextDrawingId: string | null = null;
        try {
            const context = getUndoRedoContext();
            contextSurface = context.surface;
            contextGlyphName = context.undoGlyphName ?? null;
            contextDrawingId = context.undoDrawingId ?? null;
        } catch {
            contextSurface = null;
        }
        return resolveCommitOriginatingDrawing({
            contextSurface,
            contextGlyphName,
            contextDrawingId,
            operations
        });
    }
    private _hasCollabSubmitGate(): boolean {
        return (
            typeof this._collabSubmitPlugin()?.canSubmitCollabUpdate ===
            'function'
        );
    }
    private _collabSubmitPlugin(): {
        getId?: () => string;
        canSubmitCollabUpdate?: (
            requests: CollabSubmitRequest[]
        ) => CollabSubmitDecision;
        notifyCollabSubmitRejected?: (decision: CollabSubmitDecision) => void;
    } | null {
        const plugin = window.fontManager?.currentFont?.sourcePlugin as
            | {
                  getId?: () => string;
                  canSubmitCollabUpdate?: (
                      requests: CollabSubmitRequest[]
                  ) => CollabSubmitDecision;
                  notifyCollabSubmitRejected?: (
                      decision: CollabSubmitDecision
                  ) => void;
              }
            | undefined;
        return plugin ?? null;
    }
    private _askCollabSubmitPermission(
        requests: CollabSubmitRequest[]
    ): CollabSubmitDecision {
        if (!requests.length) return { allowed: true };
        const plugin = this._collabSubmitPlugin();
        if (typeof plugin?.canSubmitCollabUpdate !== 'function')
            return { allowed: true };
        if (plugin.getId?.() === 'cloud') {
            const settingsDecision = evaluateCollabSubmit(requests);
            if (!settingsDecision.allowed) return settingsDecision;
        }
        return plugin.canSubmitCollabUpdate(requests);
    }
    /**
     * A refused commit wrote nothing to any document; only the model still
     * shows it. Read the model back from the documents and tell the plugin.
     */
    private _rejectLocalCollabSubmit(decision: CollabSubmitDecision): void {
        this._withGlyphModelRebuild('submit-refused', null, () =>
            this._rehydrateEntireFontJsonFromYDoc({
                preserveDormantExisting: true
            })
        );
        this._onAfterSync?.();
        const plugin = this._collabSubmitPlugin();
        if (typeof plugin?.notifyCollabSubmitRejected === 'function')
            plugin.notifyCollabSubmitRejected(decision);
    }
    /** Every room a commit's operations write, in first-write order. */
    private _documentIdsTouchedByOperations(
        operations: TransactionBufferedOperation[]
    ): Set<string> {
        const docsTouched = new Set<string>();
        for (const operation of operations) {
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            const documentId = this.documentIdForPath(applyPath);
            docsTouched.add(documentId);
            for (const extraId of this._extraLayoutDocumentIds(applyPath)) {
                this._ensureLayoutDoc(extraId);
                docsTouched.add(extraId);
            }
            if (isLayoutDocumentId(documentId))
                this._ensureLayoutDoc(documentId);
            if (operation.op === 'remove' && this._isGlyphRootPath(applyPath))
                docsTouched.add(FONT_CORE_DOCUMENT_ID);
        }
        return docsTouched;
    }
    /**
     * The submit limits judged before a commit writes anything: per room,
     * the JSON size of the values it writes, and when that is past the
     * packet limit, the largest single value (an update that large travels
     * as several room transactions, split between values). The room's size
     * counts the values it replaces as gone: the cloud collects them.
     */
    private _measureShardEncodedBytes(doc: Y.Doc): number {
        return doc.gc
            ? this._encodeDocCached(doc).byteLength
            : collectedEncodedByteLength(doc);
    }
    private _estimateCommitSubmitRequests(
        operations: TransactionBufferedOperation[],
        preWriteMeasuredBytes?: Map<string, number>
    ): CollabSubmitRequest[] {
        const byDocument = new Map<
            string,
            {
                total: number;
                operations: Array<{
                    value: unknown;
                    oldValue: unknown;
                }>;
            }
        >();
        for (const operation of operations) {
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            const value =
                operation.applyNewValue === undefined
                    ? operation.newValue
                    : operation.applyNewValue;
            const oldValue =
                operation.applyOldValue === undefined
                    ? operation.oldValue
                    : operation.applyOldValue;
            const docId = this.documentIdForPath(applyPath);
            const size = byDocument.get(docId) ?? {
                total: 0,
                operations: []
            };
            size.total += jsonByteLength(value) + jsonByteLength(applyPath);
            size.operations.push({ value, oldValue });
            byDocument.set(docId, size);
        }
        return [...byDocument].map(([documentId, size]) => {
            const doc = this._docForId(documentId);
            let packetBytes = size.total;
            if (size.total >= MAX_YJS_PACKET_BYTES) {
                let largestLeaf = 0;
                for (const item of size.operations) {
                    largestLeaf = Math.max(
                        largestLeaf,
                        largestLeafByteLength(item.value)
                    );
                }
                packetBytes = largestLeaf;
            }
            const measured = measureShardBytesForSubmit({
                lastEncodedBytes:
                    this._lastEncodedShardBytes.get(documentId) || 0,
                packetBytes: size.total,
                encodeFullShard: () => {
                    if (!doc) return size.total;
                    let replaced = 0;
                    for (const item of size.operations)
                        replaced += jsonByteLength(item.oldValue);
                    const preWriteBytes = this._measureShardEncodedBytes(doc);
                    this._lastEncodedShardBytes.set(documentId, preWriteBytes);
                    preWriteMeasuredBytes?.set(documentId, preWriteBytes);
                    return Math.max(0, preWriteBytes + size.total - replaced);
                }
            });
            return {
                documentId,
                packetBytes,
                shardBytes: measured.shardBytes
            };
        });
    }
    /**
     * A throw inside a local write that already wrote leaves its document
     * part written and unsendable: the document is marked broken and the
     * error rethrown. A refusal before anything was written leaves the
     * document whole; it is only rethrown.
     */
    private _transactOrMarkBroken(
        doc: Y.Doc,
        documentId: string,
        write: () => void,
        origin: unknown
    ): void {
        const seen: { transaction: Y.Transaction | null } = {
            transaction: null
        };
        try {
            doc.transact((transaction) => {
                seen.transaction = transaction;
                write();
            }, origin);
        } catch (error) {
            if (
                seen.transaction &&
                transactionWroteSomething(doc, seen.transaction)
            ) {
                this.markDocumentBroken(
                    documentId,
                    error instanceof Error ? error : new Error(String(error))
                );
            }
            throw error;
        }
    }
    private _queueOrCommitOperations(
        operations: TransactionBufferedOperation[],
        label?: string | null,
        skipTransactionFinalizer = false,
        commitImmediately = false,
        alreadyCloned = false
    ): TransactionCommitResult | null {
        const normalizedOperations = operations
            .filter((operation) => operation.path.length > 0)
            .map((operation) => this._normalizeBufferedOperation(operation));
        if (!normalizedOperations.length) return null;
        if (this._tx.kind === 'open' && !commitImmediately) {
            // Clone values before buffering — the model may mutate while the
            // transaction is still open. Callers that already deep-cloned
            // oldValue/newValue skip the redundant second clone.
            this._tx.bufferedOperations.push(
                ...(alreadyCloned
                    ? normalizedOperations.map((op) =>
                          op.applyOldValue === undefined &&
                          op.applyNewValue === undefined
                              ? op
                              : {
                                    ...op,
                                    applyOldValue:
                                        op.applyOldValue === undefined
                                            ? undefined
                                            : cloneHistoryValue(
                                                  op.applyOldValue
                                              ),
                                    applyNewValue:
                                        op.applyNewValue === undefined
                                            ? undefined
                                            : cloneHistoryValue(
                                                  op.applyNewValue
                                              )
                                }
                      )
                    : normalizedOperations.map((op) =>
                          this._cloneBufferedOperation(op)
                      ))
            );
            return null;
        }
        const openTx = this._tx.kind === 'open' ? this._tx : null;
        return this._commitOperations(
            normalizedOperations,
            label ?? openTx?.label ?? null,
            openTx ? openTx.id : null,
            openTx ? openTx.historyItemId : null,
            openTx ? openTx.historyTarget : undefined,
            openTx ? openTx.promptGroupId : undefined,
            openTx ? openTx.historySummary : undefined,
            skipTransactionFinalizer
        );
    }
    private _normalizeBufferedOperation(
        operation: TransactionBufferedOperation
    ): TransactionBufferedOperation {
        return {
            op: operation.op,
            path: [...operation.path],
            oldValue: operation.oldValue,
            newValue: operation.newValue,
            editSource: operation.editSource ?? null,
            compileChangeSource: operation.compileChangeSource,
            compileEditType: operation.compileEditType,
            visualAnchorSide: operation.visualAnchorSide ?? null,
            workerReplayTargets: normalizeWorkerReplayTargets(
                operation.workerReplayTargets
            ),
            glyphRenames: normalizeGlyphRenames(operation.glyphRenames),
            applyPath: operation.applyPath
                ? [...operation.applyPath]
                : undefined,
            applyOldValue: operation.applyOldValue,
            applyNewValue: operation.applyNewValue,
            applyMode: operation.applyMode ?? 'default',
            originatingGlyphName: operation.originatingGlyphName ?? null,
            originatingLayerId: operation.originatingLayerId ?? null
        };
    }
    private _cloneBufferedOperation(
        operation: TransactionBufferedOperation
    ): TransactionBufferedOperation {
        const normalized = this._normalizeBufferedOperation(operation);
        return {
            ...operation,
            ...normalized,
            oldValue: cloneHistoryValue(operation.oldValue),
            newValue: cloneHistoryValue(operation.newValue),
            applyOldValue:
                operation.applyOldValue === undefined
                    ? undefined
                    : cloneHistoryValue(operation.applyOldValue),
            applyNewValue:
                operation.applyNewValue === undefined
                    ? undefined
                    : cloneHistoryValue(operation.applyNewValue)
        };
    }
    /**
     * One history row for every document this commit touches. Shard packets
     * still go out separately; they are not additional collaboration commits.
     */
    private _appendCommitCollaborationItem(
        entries: ChangeLogEntry[],
        packets: Array<{ documentId: string; update: YjsUpdate }>
    ): void {
        if (!packets.length) return;
        const collaborationMessage =
            createCollaborationMessageEnvelopeFromChangeLogEntries(entries, {
                localSequence: this._nextCollaborationMessageSequence++,
                source: 'change-bridge',
                windowId: this.windowId
            });
        const representative =
            packets.find(
                (packet) => packet.documentId === FONT_CORE_DOCUMENT_ID
            ) ?? packets[0];
        this._appendCollaborationLogItems([
            this._createCollaborationLogItem(
                collaborationMessage,
                representative.update,
                'local',
                this._deriveForwardChangesFromChangeLogEntries(entries)
            )
        ]);
    }
    private _commitOperations(
        operations: TransactionBufferedOperation[],
        label: string | null,
        transactionId: number | null,
        historyItemId?: string | null,
        historyTarget?: TransactionHistoryTarget | null,
        promptGroupId?: string | null,
        historySummary?: string | null,
        skipTransactionFinalizer = false
    ): TransactionCommitResult | null {
        this._commitDepth += 1;
        try {
            return this._withGlyphEvictionSuspended(() =>
                this._commitOperationsInner(
                    operations,
                    label,
                    transactionId,
                    historyItemId,
                    historyTarget,
                    promptGroupId,
                    historySummary,
                    skipTransactionFinalizer
                )
            );
        } finally {
            this._commitDepth -= 1;
        }
    }
    private _commitOperationsInner(
        operations: TransactionBufferedOperation[],
        label: string | null,
        transactionId: number | null,
        historyItemId: string | null | undefined,
        historyTarget: TransactionHistoryTarget | null | undefined,
        promptGroupId: string | null | undefined,
        historySummary: string | null | undefined,
        skipTransactionFinalizer: boolean
    ): TransactionCommitResult | null {
        const normalizedOperations = operations.filter(
            (operation) => operation.path.length > 0
        );
        const activeTx = this._tx.kind !== 'idle' ? this._tx : null;
        const txIntents = activeTx ? activeTx.intents : {};
        const hasIntents = Object.keys(txIntents).length > 0;
        if (!normalizedOperations.length && !hasIntents) return null;
        if (!this._isApplyingRemote && this._readOnlyReason !== null) {
            // Refused before anything is written. The model already shows
            // the edit, so it is read back from the documents first, as a
            // refused collaboration submit is (_rejectLocalCollabSubmit).
            this._withGlyphModelRebuild('read-only-refused', null, () =>
                this._rehydrateEntireFontJsonFromYDoc({
                    preserveDormantExisting: true
                })
            );
            this._onAfterSync?.();
            this._assertLocalWriteAllowed(label ? `edit “${label}”` : 'edit');
        }
        let finalizedOperations = normalizedOperations;
        if (this._transactionFinalizer && !skipTransactionFinalizer) {
            const derivedOperations = this._transactionFinalizer(
                normalizedOperations.map((operation) => ({
                    ...operation,
                    path: [...operation.path],
                    applyPath: operation.applyPath
                        ? [...operation.applyPath]
                        : undefined
                })),
                {
                    label,
                    transactionId,
                    historyItemId:
                        historyItemId ?? activeTx?.historyItemId ?? null,
                    historyTarget:
                        historyTarget ?? activeTx?.historyTarget ?? null,
                    intents: txIntents
                }
            );
            if (derivedOperations?.length) {
                finalizedOperations = [
                    ...normalizedOperations,
                    ...derivedOperations.map((operation) =>
                        this._normalizeBufferedOperation(operation)
                    )
                ];
            }
        }
        // Snapshot-mode operations carry a full drawing/glyph object and are
        // always material changes, so skip the no-op reduction. Default-mode
        // property changes (e.g. feature code edits) may be no-ops and still
        // need the reduction to filter them out.
        const skipNoOpReduction =
            finalizedOperations.length === 1 &&
            (finalizedOperations[0].applyMode === 'font-snapshot' ||
                finalizedOperations[0].applyMode === 'drawing-snapshot' ||
                finalizedOperations[0].applyMode === 'glyph-snapshot');
        const hasPythonSyntheticOps = finalizedOperations.some(
            (operation) =>
                operation.editSource === 'python' ||
                operation.editSource === 'assistant'
        );
        const effectiveOperations =
            skipNoOpReduction || hasPythonSyntheticOps
                ? finalizedOperations
                : this._reduceToNetChangingOperations(finalizedOperations);
        if (!effectiveOperations.length) return null;
        const routedOperations =
            this._routeOperationsThroughPendingRenames(effectiveOperations);
        // Permission is decided before anything is written: a refused commit
        // never reaches a document, so it leaves no clock behind unsent.
        const preWriteMeasuredBytes = new Map<string, number>();
        if (!this._isApplyingRemote && this._hasCollabSubmitGate()) {
            const decision = this._askCollabSubmitPermission(
                this._estimateCommitSubmitRequests(
                    routedOperations,
                    preWriteMeasuredBytes
                )
            );
            if (!decision.allowed) {
                this._rejectLocalCollabSubmit(decision);
                return null;
            }
        }
        // A write into a glyph without a document or into a broken document
        // throws here, before cloning history entries or recording an
        // uncommitted edit.
        this._ensureDocumentsForOperations(routedOperations);
        const docsTouched =
            this._documentIdsTouchedByOperations(routedOperations);
        for (const documentId of docsTouched) {
            assertDocumentWritable(
                this._requireDocForId(documentId),
                documentId,
                this._brokenScope
            );
        }
        const scopeInfo = this._deriveBufferedScope(effectiveOperations);
        const nextHistoryItemId =
            historyItemId ?? this._getCurrentHistoryItemId();
        const timestamp = Date.now();
        const transactionDurationMs =
            transactionId !== null && activeTx !== null
                ? Math.max(0, performance.now() - activeTx.startTimeMs)
                : null;
        const primaryHistoryTarget =
            historyTarget ??
            this._deriveHistoryTarget(effectiveOperations[0]?.path ?? []);
        const undoSurfaceAffinity = this._resolveCommitUndoSurfaceAffinity({
            label,
            historyTarget: primaryHistoryTarget,
            compileChangeSource: activeTx?.compileChangeSource ?? null,
            operations: effectiveOperations
        });
        const originatingDrawing =
            this._resolveCommitOriginatingDrawing(effectiveOperations);
        const changeLogEntries: ChangeLogEntry[] = effectiveOperations.map(
            (operation) =>
                this._createOperationChangeLogEntry(operation, {
                    timestamp,
                    historyItemId: nextHistoryItemId,
                    label,
                    transactionId,
                    historyTarget,
                    undoSurfaceAffinity,
                    originatingDrawing,
                    promptGroupId,
                    historySummary,
                    transactionDurationMs,
                    includeEditSource: true,
                    fallbackCompileChangeSource:
                        activeTx?.compileChangeSource ?? null,
                    fallbackCompileEditType: activeTx?.compileEditType ?? null
                })
        );
        if (changeLogEntries.length > 1) {
            const allReplayTargets = normalizeWorkerReplayTargets(
                changeLogEntries.flatMap((entry) => entry.workerReplayTargets)
            );
            if (allReplayTargets.length > 1) {
                changeLogEntries[0].workerReplayTargets = allReplayTargets;
                for (
                    let index = 1;
                    index < changeLogEntries.length;
                    index += 1
                ) {
                    const op = effectiveOperations[index];
                    const applyPath = op.applyPath ?? op.path;
                    const glyphName = deriveGlyphName(applyPath);
                    const drawingId = deriveDrawingId(applyPath);
                    changeLogEntries[index].workerReplayTargets =
                        glyphName && drawingId
                            ? [{ glyphName, layerId: drawingId }]
                            : [];
                }
            }
        }
        const glyphNameRemaps = routedOperations.flatMap((operation) => {
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            if (
                applyPath.length !== 3 ||
                applyPath[0] !== 'glyphs' ||
                applyPath[2] !== 'name'
            )
                return [];
            const oldName = String(applyPath[1]);
            const glyphId = this._glyphIdByName.get(oldName);
            if (!glyphId) return [];
            return [
                {
                    glyphId,
                    oldName,
                    newName: String(operation.newValue ?? '')
                }
            ];
        });
        const revisionTokensForCommit = this._isApplyingRemote
            ? []
            : this._allocateGlyphRevisionTokens(
                  this._glyphIdsTouchedByOperations(routedOperations)
              );
        const revisionByGlyphId = new Map(
            revisionTokensForCommit.map((token) => [
                token.glyphId,
                token.revision
            ])
        );
        const opsByDocumentId = new Map<
            string,
            TransactionBufferedOperation[]
        >();
        const entriesByDocumentId = new Map<string, ChangeLogEntry[]>();
        for (let index = 0; index < routedOperations.length; index += 1) {
            const operation = routedOperations[index];
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            const primaryDocId = this.documentIdForPath(applyPath);
            let docOps = opsByDocumentId.get(primaryDocId);
            if (!docOps) {
                docOps = [];
                opsByDocumentId.set(primaryDocId, docOps);
            }
            docOps.push(operation);
            const entry = changeLogEntries[index];
            if (entry) {
                let docEntries = entriesByDocumentId.get(primaryDocId);
                if (!docEntries) {
                    docEntries = [];
                    entriesByDocumentId.set(primaryDocId, docEntries);
                }
                docEntries.push(entry);
                for (const extraDocId of this._extraLayoutDocumentIds(
                    applyPath
                )) {
                    if (extraDocId === primaryDocId) continue;
                    let extraEntries = entriesByDocumentId.get(extraDocId);
                    if (!extraEntries) {
                        extraEntries = [];
                        entriesByDocumentId.set(extraDocId, extraEntries);
                    }
                    extraEntries.push(entry);
                }
            }
        }
        let renewedGlyphOrder = false;
        const commitTouchesCatalog =
            revisionByGlyphId.size > 0 &&
            [...docsTouched].some(
                (id) =>
                    id === FONT_CORE_DOCUMENT_ID || id.startsWith('catalog:')
            );
        let commitGlyphCatalog:
            Record<string, { generation?: number }> | undefined;
        let commitGlyphCatalogLoaded = false;
        this._pushApplyKind(ApplyKind.ManualEmit);
        const writtenDocIds: string[] = [];
        try {
            for (const documentId of [...docsTouched]) {
                const doc = this._requireDocForId(documentId);
                const opsForDoc = opsByDocumentId.get(documentId) ?? [];
                const geometryOps = this._dropObsoletePositionWrites(opsForDoc);
                const glyphIdForDoc = glyphIdFromDocumentId(documentId);
                const stampRevision = glyphIdForDoc
                    ? revisionByGlyphId.get(glyphIdForDoc)
                    : undefined;
                this._transactOrMarkBroken(
                    doc,
                    documentId,
                    () => {
                        const glyphRootMap = glyphIdForDoc
                            ? doc.getMap('glyph')
                            : null;
                        for (let opIdx = 0; opIdx < geometryOps.length;) {
                            if (glyphRootMap && glyphIdForDoc) {
                                const first =
                                    this._extractGlyphNodePositionSetOp(
                                        geometryOps[opIdx],
                                        glyphIdForDoc
                                    );
                                if (first) {
                                    let runEnd = opIdx + 1;
                                    const pairs: Array<[string, unknown]> = [
                                        [first.nodeId, first.value]
                                    ];
                                    while (runEnd < geometryOps.length) {
                                        const next =
                                            this._extractGlyphNodePositionSetOp(
                                                geometryOps[runEnd],
                                                glyphIdForDoc
                                            );
                                        if (
                                            !next ||
                                            next.drawingId !== first.drawingId
                                        )
                                            break;
                                        pairs.push([next.nodeId, next.value]);
                                        runEnd += 1;
                                    }
                                    if (pairs.length >= 2) {
                                        let batched = false;
                                        try {
                                            batched =
                                                setYDrawingNodePositionsBatch(
                                                    glyphRootMap,
                                                    first.drawingId,
                                                    pairs
                                                );
                                        } catch {
                                            batched = false;
                                        }
                                        if (batched) {
                                            opIdx = runEnd;
                                            continue;
                                        }
                                    }
                                    for (let k = opIdx; k < runEnd; k++) {
                                        if (
                                            this._applyBufferedOperation(
                                                geometryOps[k]
                                            )
                                        )
                                            renewedGlyphOrder = true;
                                    }
                                    opIdx = runEnd;
                                    continue;
                                }
                            }
                            if (
                                this._applyBufferedOperation(geometryOps[opIdx])
                            )
                                renewedGlyphOrder = true;
                            opIdx += 1;
                        }
                        if (stampRevision && glyphIdForDoc) {
                            const sync = doc.getMap(GLYPH_SYNC_MAP_KEY);
                            sync.set(GLYPH_SYNC_REVISION_KEY, stampRevision);
                            let generation: number | undefined;
                            if (commitTouchesCatalog) {
                                if (!commitGlyphCatalogLoaded) {
                                    commitGlyphCatalogLoaded = true;
                                    commitGlyphCatalog = catalogFromCoreJson(
                                        this._docView() as Record<
                                            string,
                                            unknown
                                        >
                                    )?.glyphCatalog;
                                }
                                generation =
                                    commitGlyphCatalog?.[glyphIdForDoc]
                                        ?.generation;
                            }
                            if (generation == null) {
                                generation =
                                    this._catalogGenerationForGlyphId(
                                        glyphIdForDoc
                                    );
                            }
                            if (
                                generation != null &&
                                sync.get('generation') !== generation
                            )
                                sync.set('generation', generation);
                        }
                    },
                    this._originForDocument(documentId, scopeInfo.origin)
                );
                writtenDocIds.push(documentId);
            }
        } catch (error) {
            // CT-129: If a later document in a multi-document commit throws,
            // drain stranded outboxes on earlier written documents and mark
            // them broken so partial commits never leak into later emits.
            const err =
                error instanceof Error ? error : new Error(String(error));
            for (const writtenId of writtenDocIds) {
                if (this.hasUnsentLocalUpdates(writtenId)) {
                    this._takeOutbox(writtenId);
                    this.markDocumentBroken(writtenId, err);
                }
            }
            throw error;
        } finally {
            this._popApplyKind();
        }
        if (renewedGlyphOrder) docsTouched.add(FONT_CORE_DOCUMENT_ID);
        // Append to history only after every document transaction succeeded so
        // a write error never leaves phantom uncommitted entries in _changeLog,
        // and exclude non-undo housekeeping commits (e.g. editor-tabs, catalog).
        const undoableChangeLogEntries = changeLogEntries.filter(
            (entry) =>
                !entry.compileChangeSource ||
                !NON_UNDO_COMPILE_CHANGE_SOURCES.has(entry.compileChangeSource)
        );
        if (undoableChangeLogEntries.length) {
            this._appendChangeLogEntries(undoableChangeLogEntries);
        }
        // Every commit is sent, a commit made while a remote update applies
        // included: each touched room's packet is its queued updates.
        this._lastLocalUpdateLogIndex = this._changeLog.length;
        this._trimChangeLogIfNeeded();
        this._catalogDeferDepth += 1;
        const persistChainBeforeEmit = this._cloudEmitPersistChain;
        try {
            // Only glyphs that send a packet: a token that never reaches
            // the feed would hold its commit's others back at peers.
            const sentDocumentIds = new Set(
                [...docsTouched].filter((documentId) =>
                    this.hasUnsentLocalUpdates(documentId)
                )
            );
            const sentGlyphIds = this._glyphIdsTouchedByOperations(
                routedOperations
            ).filter((glyphId) => sentDocumentIds.has(`glyph:${glyphId}`));
            const reusePreStampedTokens =
                revisionTokensForCommit.length > 0 &&
                sentGlyphIds.length === revisionTokensForCommit.length &&
                sentGlyphIds.every((glyphId) => revisionByGlyphId.has(glyphId));
            this._withGlyphRevisionCatchUp(
                sentGlyphIds,
                () => {
                    const uiPackets: Array<{
                        update: YjsUpdate;
                        entries: ChangeLogEntry[];
                        documentId: string;
                        options: { skipCollaborationLog: true };
                    }> = [];
                    for (const documentId of docsTouched) {
                        const update = this._takeOutbox(documentId);
                        if (isEmptyYjsUpdate(update)) {
                            if (
                                documentId === FONT_CORE_DOCUMENT_ID &&
                                this._layoutCoreOutbox !== null &&
                                this._deferredCoreAfterLayoutOutbox.length > 0
                            ) {
                                const coreEntries =
                                    entriesByDocumentId.get(documentId) ?? [];
                                if (coreEntries.length) {
                                    this._deferredCoreEntriesAfterLayout.push(
                                        ...coreEntries
                                    );
                                }
                            }
                            // A room a whole-value write could reach but
                            // did not.
                            continue;
                        }
                        // A glyph the commit deleted may have left; its
                        // queued updates are sent all the same.
                        const doc = this._docForId(documentId);
                        if (doc && this._hasCollabSubmitGate()) {
                            const preWriteBytes =
                                preWriteMeasuredBytes.get(documentId);
                            if (preWriteBytes !== undefined) {
                                // PM-9: `_estimateCommitSubmitRequests` already
                                // measured this shard synchronously before
                                // writing. `preWriteBytes + update.byteLength`
                                // is a safe upper bound on the post-write
                                // collected size, avoiding a second synchronous
                                // full-shard encode/collect in the same commit.
                                // If the upper bound reaches `MAX_SHARD_BYTES`,
                                // the next commit's pre-write check re-measures
                                // before allowing any write.
                                this._lastEncodedShardBytes.set(
                                    documentId,
                                    estimatePendingShardBytes(
                                        preWriteBytes,
                                        update.byteLength
                                    )
                                );
                            } else {
                                const measured = measureShardBytesForSubmit({
                                    lastEncodedBytes:
                                        this._lastEncodedShardBytes.get(
                                            documentId
                                        ) || 0,
                                    packetBytes: update.byteLength,
                                    encodeFullShard: () =>
                                        this._measureShardEncodedBytes(doc)
                                });
                                this._lastEncodedShardBytes.set(
                                    documentId,
                                    measured.shardBytes
                                );
                            }
                        }
                        const docEntries =
                            entriesByDocumentId.get(documentId) ?? [];
                        const fallbackEntries =
                            documentId === FONT_CORE_DOCUMENT_ID &&
                            renewedGlyphOrder
                                ? [
                                      this._createSyntheticLogEntry({
                                          transactionLabel:
                                              label ?? 'Document update',
                                          path: 'glyphOrder'
                                      })
                                  ]
                                : [
                                      this._wholeDocumentEntry(
                                          documentId,
                                          label ?? 'Document update'
                                      )
                                  ];
                        uiPackets.push({
                            update,
                            // A document that changed with no entries of
                            // its own (an observer or stamp write) is
                            // described whole, never by another
                            // document's paths.
                            entries: docEntries.length
                                ? docEntries
                                : fallbackEntries,
                            documentId,
                            options: { skipCollaborationLog: true }
                        });
                    }
                    this._appendCommitCollaborationItem(
                        changeLogEntries,
                        uiPackets
                    );
                    this._emitLocalUpdateBatch(uiPackets);
                },
                reusePreStampedTokens ? revisionTokensForCommit : undefined
            );
        } finally {
            for (const remap of glyphNameRemaps)
                this._deleteGlyphNameIfOwned(remap.oldName, remap.glyphId);
            for (const remap of glyphNameRemaps) {
                if (!remap.newName) continue;
                this._glyphIdByName.set(remap.newName, remap.glyphId);
                this._glyphNameById.set(remap.glyphId, remap.newName);
            }
            const persistChainAfterEmit = this._cloudEmitPersistChain;
            const releaseCatalogDefer = (): void => this._releaseCatalogDefer();
            if (persistChainAfterEmit !== persistChainBeforeEmit) {
                persistChainAfterEmit.then(
                    releaseCatalogDefer,
                    releaseCatalogDefer
                );
            } else releaseCatalogDefer();
        }
        if (!this._isApplyingRemote) {
            // PM-14: Pure local leaf coordinate/anchor/width commits have
            // already mutated the live RustDoc/babelfontData in place before
            // recording the ops, so reading the entire drawing back out of
            // Y.Doc -> JSON -> RustDoc is redundant (and caused 20-35ms
            // commitSync spikes on large drawings like multi-contour transforms).
            const isPureLocalLeafReadBack =
                this._inSnapshotSyncDepth === 0 &&
                glyphNameRemaps.length === 0 &&
                effectiveOperations.length > 0 &&
                effectiveOperations.every((op) => {
                    const p = op.path;
                    if (
                        op.op === 'set' &&
                        (p[0] === GLYPH_REVISIONS_KEY ||
                            p[0] === FONT_DEPS_ENTRY_PATH)
                    )
                        return true;
                    if (
                        p[0] === 'masters' &&
                        p.length === 4 &&
                        (p[2] === 'kerning' || p[2] === 'kerning_rtl') &&
                        (op.op === 'set' ||
                            op.op === 'add' ||
                            op.op === 'remove')
                    )
                        return true;
                    if (op.op !== 'set') return false;
                    if (p[0] !== 'glyphs' || p[2] !== 'layers') return false;
                    if (p.length === 6 && p[4] === 'nodePositionsById')
                        return true;
                    if (
                        p.length === 5 &&
                        p[4] === 'width' &&
                        typeof op.newValue === 'number'
                    )
                        return true;
                    if (
                        p.length === 7 &&
                        p[4] === 'anchors' &&
                        (p[6] === 'x' || p[6] === 'y')
                    )
                        return true;
                    return false;
                }) &&
                changeLogEntries.every((entry) => {
                    const p = this._getPathSegments(String(entry.path || ''));
                    if (
                        entry.op === 'set' &&
                        (p[0] === GLYPH_REVISIONS_KEY ||
                            p[0] === FONT_DEPS_ENTRY_PATH)
                    )
                        return true;
                    if (
                        p[0] === 'masters' &&
                        p.length === 4 &&
                        (p[2] === 'kerning' || p[2] === 'kerning_rtl') &&
                        (entry.op === 'set' ||
                            entry.op === 'add' ||
                            entry.op === 'remove')
                    )
                        return true;
                    if (entry.op !== 'set') return false;
                    if (p[0] !== 'glyphs' || p[2] !== 'layers') return false;
                    if (p.length === 6 && p[4] === 'nodePositionsById')
                        return true;
                    if (
                        p.length === 5 &&
                        p[4] === 'width' &&
                        typeof entry.newValue === 'number'
                    )
                        return true;
                    if (
                        p.length === 7 &&
                        p[4] === 'anchors' &&
                        (p[6] === 'x' || p[6] === 'y')
                    )
                        return true;
                    return false;
                });
            if (!isPureLocalLeafReadBack) {
                // The commit reads back what it just wrote.
                this._withGlyphModelRebuild(
                    'read-back',
                    null,
                    () => this._syncRemoteJsonFromYDoc(changeLogEntries),
                    { silent: true }
                );
            }
        }
        this._flushDestroyedGlyphDocs();
        const isPassiveMetadataCommit =
            effectiveOperations.length > 0 &&
            effectiveOperations.every(
                (op) => op.compileChangeSource === 'editor-tabs-passive'
            );
        if (!isPassiveMetadataCommit) {
            this._onDirty?.();
        }
        if (this._liveBurstDrawings.size > 0 && !this._isApplyingRemote) {
            this._finalizeLiveBursts(
                changeLogEntries
                    .map((entry) => deriveDrawingIdFromPath(entry.path))
                    .filter((drawingId): drawingId is string =>
                        Boolean(drawingId)
                    ),
                nextHistoryItemId
            );
        }
        if (effectiveOperations.length === 1) {
            console.log(
                `[PatchSyncEngine] Change recorded: ${joinPathWithGlyphSeparator(effectiveOperations[0].path)}`
            );
        }
        return this._buildCommitResult(changeLogEntries);
    }
    private _deriveWorkerReplayTargets(
        operation: TransactionBufferedOperation
    ): WorkerReplayTarget[] {
        const explicitTargets = normalizeWorkerReplayTargets(
            operation.workerReplayTargets
        );
        if (explicitTargets.length) return explicitTargets;
        const applyPath = operation.applyPath ?? operation.path;
        const glyphName = deriveGlyphName(applyPath);
        const drawingId = deriveDrawingId(applyPath);
        if (glyphName && drawingId) return [{ glyphName, layerId: drawingId }];
        if (
            operation.applyMode !== 'glyph-snapshot' ||
            operation.op !== 'set' ||
            !glyphName
        )
            return [];
        const glyphSnapshot =
            operation.applyNewValue === undefined
                ? operation.newValue
                : operation.applyNewValue;
        if (!glyphSnapshot || typeof glyphSnapshot !== 'object') return [];
        const drawings = Array.isArray((glyphSnapshot as Unsafe).layers)
            ? ((glyphSnapshot as Unsafe).layers as Unsafe[])
            : [];
        return normalizeWorkerReplayTargets(
            drawings.map((drawing) => {
                const snapshotDrawingId =
                    drawing && typeof drawing === 'object'
                        ? String(drawing.id || '')
                        : '';
                return snapshotDrawingId
                    ? {
                          glyphName,
                          layerId: snapshotDrawingId
                      }
                    : null;
            })
        );
    }
    private _reduceToNetChangingOperations(
        operations: TransactionBufferedOperation[]
    ): TransactionBufferedOperation[] {
        type Slot = {
            pathKey: string;
            applyPath: (string | number)[];
            first: TransactionBufferedOperation;
            last: TransactionBufferedOperation;
            originalValue: unknown;
            finalValue: unknown;
            coalesceable: boolean;
        };
        const slots: Slot[] = [];
        const lastSlotIndexByPathKey = new Map<string, number>();
        // Track the latest slot index touching each stringified path (for
        // ancestor/same-path overlap checks) and each strict prefix (for
        // descendant overlap checks) so overlap detection stays O(path depth)
        // instead of scanning all prior slots in O(N^2).
        const lastExactSlotByOverlapKey = new Map<string, number>();
        const lastDescendantSlotByPrefixKey = new Map<string, number>();
        const buildOverlapPrefixes = (
            applyPath: (string | number)[]
        ): string[] => {
            const prefixes: string[] = [''];
            let acc = '';
            for (let i = 0; i < applyPath.length; i += 1) {
                const segStr = String(applyPath[i]);
                acc =
                    i === 0
                        ? `${segStr.length}:${segStr}`
                        : `${acc},${segStr.length}:${segStr}`;
                prefixes.push(acc);
            }
            return prefixes;
        };
        const recordSlotOverlap = (
            prefixes: string[],
            slotIdx: number
        ): void => {
            const fullKey = prefixes[prefixes.length - 1];
            lastExactSlotByOverlapKey.set(fullKey, slotIdx);
            for (let i = 0; i < prefixes.length - 1; i += 1) {
                lastDescendantSlotByPrefixKey.set(prefixes[i], slotIdx);
            }
        };
        for (const operation of operations) {
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            let pathKey = '';
            for (let i = 0; i < applyPath.length; i += 1) {
                const seg = applyPath[i];
                if (i > 0) pathKey += '\u0000';
                pathKey += typeof seg === 'number' ? `#${seg}` : `$${seg}`;
            }
            const overlapPrefixes = buildOverlapPrefixes(applyPath);
            const finalValue =
                operation.op === 'remove'
                    ? undefined
                    : operation.applyNewValue === undefined
                      ? operation.newValue
                      : operation.applyNewValue;
            const originalValue =
                operation.applyOldValue === undefined
                    ? operation.oldValue
                    : operation.applyOldValue;
            // Never coalesce add/remove or snapshot-mode operations: removing
            // two elements at index 0 must stay two removes, and two sparse
            // drawing-snapshot deltas on the same drawing carry different
            // changed keys that would be lost if the second overwrote the first.
            const isSnapshotOp =
                operation.applyMode === 'drawing-snapshot' ||
                operation.applyMode === 'glyph-snapshot' ||
                operation.applyMode === 'font-snapshot';
            if (
                operation.op === 'add' ||
                operation.op === 'remove' ||
                isSnapshotOp
            ) {
                const slotIdx = slots.length;
                lastSlotIndexByPathKey.set(pathKey, slotIdx);
                recordSlotOverlap(overlapPrefixes, slotIdx);
                slots.push({
                    pathKey,
                    applyPath,
                    first: operation,
                    last: operation,
                    originalValue,
                    finalValue,
                    coalesceable: false
                });
                continue;
            }
            // Coalesce `set` only with a prior `set` on the exact same path
            // when no intervening op touches an ancestor/descendant path.
            const priorIndex = lastSlotIndexByPathKey.get(pathKey);
            let mergeIndex = -1;
            if (priorIndex !== undefined && slots[priorIndex].coalesceable) {
                let blocked = false;
                const fullOverlapKey =
                    overlapPrefixes[overlapPrefixes.length - 1];
                const lastDescendant =
                    lastDescendantSlotByPrefixKey.get(fullOverlapKey);
                if (lastDescendant !== undefined && lastDescendant > priorIndex)
                    blocked = true;
                if (!blocked) {
                    for (let i = 0; i < overlapPrefixes.length; i += 1) {
                        const lastExact = lastExactSlotByOverlapKey.get(
                            overlapPrefixes[i]
                        );
                        if (lastExact !== undefined && lastExact > priorIndex) {
                            blocked = true;
                            break;
                        }
                    }
                }
                if (!blocked) mergeIndex = priorIndex;
            }
            if (mergeIndex >= 0) {
                slots[mergeIndex].last = operation;
                slots[mergeIndex].finalValue = finalValue;
            } else {
                const slotIdx = slots.length;
                lastSlotIndexByPathKey.set(pathKey, slotIdx);
                recordSlotOverlap(overlapPrefixes, slotIdx);
                slots.push({
                    pathKey,
                    applyPath,
                    first: operation,
                    last: operation,
                    originalValue,
                    finalValue,
                    coalesceable: true
                });
            }
        }
        const collapsed: TransactionBufferedOperation[] = [];
        for (const entry of slots) {
            if (
                entry.coalesceable &&
                this._isDeepEqual(entry.originalValue, entry.finalValue)
            )
                continue;
            const last = entry.last;
            const first = entry.first;
            if (first === last) {
                collapsed.push(last);
                continue;
            }
            const collapsedOp =
                last.op === 'remove'
                    ? ('remove' as const)
                    : first.op === 'add'
                      ? ('add' as const)
                      : last.op;
            // Buffered operations are already deep-cloned when pushed into
            // `_tx.bufferedOperations`; reuse `entry.originalValue` and
            // `entry.finalValue` directly instead of cloning a second time.
            const originalValue = entry.originalValue;
            const finalValue =
                last.op === 'remove' ? undefined : entry.finalValue;
            collapsed.push({
                ...last,
                op: collapsedOp,
                oldValue: originalValue,
                newValue: last.op === 'remove' ? last.newValue : finalValue,
                applyOldValue: originalValue,
                applyNewValue: finalValue
            });
        }
        return collapsed;
    }
    private _collectRemovedNodeIds(
        operations: TransactionBufferedOperation[]
    ): Set<string> {
        const removed = new Set<string>();
        const collectFromShapes = (oldShapes: unknown, newShapes: unknown) => {
            if (!Array.isArray(oldShapes) || !Array.isArray(newShapes)) return;
            const nextIds = new Set<string>();
            for (const shape of newShapes) {
                const nodes = (shape as { nodes?: { id?: string }[] })?.nodes;
                if (!Array.isArray(nodes)) continue;
                for (const node of nodes) {
                    if (node?.id) nextIds.add(node.id);
                }
            }
            for (const shape of oldShapes) {
                const nodes = (shape as { nodes?: { id?: string }[] })?.nodes;
                if (!Array.isArray(nodes)) continue;
                for (const node of nodes) {
                    if (node?.id && !nextIds.has(node.id)) removed.add(node.id);
                }
            }
        };
        for (const operation of operations) {
            const path = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            if (path[path.length - 1] === 'nodes') {
                collectFromShapes(
                    [{ nodes: operation.oldValue }],
                    [{ nodes: operation.newValue }]
                );
            } else if (path[path.length - 1] === 'shapes')
                collectFromShapes(operation.oldValue, operation.newValue);
        }
        return removed;
    }
    private _dropObsoletePositionWrites(
        operations: TransactionBufferedOperation[]
    ): TransactionBufferedOperation[] {
        const removedNodeIds = this._collectRemovedNodeIds(operations);
        if (!removedNodeIds.size) return operations;
        return operations.filter((operation) => {
            const path = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            const positionIndex = path.indexOf('nodePositionsById');
            if (positionIndex < 0) return true;
            const nodeId = path[positionIndex + 1];
            return !removedNodeIds.has(String(nodeId));
        });
    }
    /**
     * A complete document-set state is a convergence boundary: every node a
     * drawing's topology names must have its position there. A missing one
     * means an update never arrived; nothing fills it in or deletes around
     * it, the document is refused.
     */
    private _assertGeometryCompleteAfterConvergedState(
        documentId?: string,
        options?: ApplyDocumentCatchUpOptions
    ): void {
        let glyphNamesToCheck: Iterable<string>;
        if (documentId !== undefined) {
            if (!documentId.startsWith('glyph:')) return;
            const glyphId = documentId.slice('glyph:'.length);
            const glyphName = this._glyphNameById.get(glyphId);
            if (!glyphName) return;
            glyphNamesToCheck = [glyphName];
        } else glyphNamesToCheck = new Set(this._glyphNameById.values());
        const targetDoc = documentId ? this._docForId(documentId) : undefined;
        for (const glyphName of glyphNamesToCheck) {
            const glyphMap = this._glyphMapForName(glyphName);
            if (!(glyphMap instanceof Y.Map)) continue;
            if (targetDoc && glyphMap.doc !== targetDoc) continue;
            const drawingsMap = glyphMap.get('layers');
            if (!(drawingsMap instanceof Y.Map)) continue;
            drawingsMap.forEach((drawing, drawingId) => {
                if (!(drawing instanceof Y.Map)) return;
                try {
                    assertDrawingGeometryComplete(drawing);
                } catch (cause) {
                    if (
                        options?.deferGeometryIntegrityPoison === true &&
                        cause instanceof DrawingGeometryIntegrityError
                    )
                        throw cause;
                    const error = new DrawingInvariantError(
                        drawingId,
                        cause instanceof Error ? cause.message : String(cause),
                        `glyph ${glyphName}`
                    );
                    const glyphDocumentId =
                        this.glyphDocumentIdForName(glyphName);
                    if (glyphDocumentId)
                        this.markDocumentBroken(glyphDocumentId, error);
                    throw error;
                }
            });
        }
    }
    private _extractGlyphNodePositionSetOp(
        operation: TransactionBufferedOperation,
        expectedGlyphId: string
    ): { drawingId: string; nodeId: string; value: unknown } | null {
        if (
            operation.op !== 'set' ||
            (operation.applyMode && operation.applyMode !== 'default')
        )
            return null;
        const applyPath = this._toYDocPath(
            operation.applyPath ?? operation.path
        );
        let drawingId: string | null = null;
        let nodeId: string | null = null;
        if (
            applyPath.length === 6 &&
            applyPath[0] === 'glyphs' &&
            applyPath[2] === 'layers' &&
            applyPath[4] === DRAWING_NODE_POSITIONS_KEY
        ) {
            if (
                this._glyphIdByName.get(String(applyPath[1])) !==
                expectedGlyphId
            )
                return null;
            drawingId = String(applyPath[3]);
            nodeId = String(applyPath[5]);
        } else if (
            applyPath.length === 4 &&
            applyPath[0] === 'layers' &&
            applyPath[2] === DRAWING_NODE_POSITIONS_KEY
        ) {
            drawingId = String(applyPath[1]);
            nodeId = String(applyPath[3]);
        } else {
            return null;
        }
        const value =
            operation.applyNewValue === undefined
                ? operation.newValue
                : operation.applyNewValue;
        return { drawingId, nodeId, value };
    }
    private _applyBufferedOperation(
        operation: TransactionBufferedOperation
    ): boolean {
        if (operation.applyMode === 'font-snapshot') {
            this._applyFontSnapshot(
                operation.applyNewValue === undefined
                    ? operation.newValue
                    : operation.applyNewValue
            );
            return false;
        }
        const applyPath = this._toYDocPath(
            operation.applyPath ?? operation.path
        );
        const applyValue =
            operation.applyNewValue === undefined
                ? operation.newValue
                : operation.applyNewValue;
        if (operation.op === 'remove') {
            this._deleteRoutedYPath(applyPath);
            return false;
        }
        if (
            operation.applyMode === 'glyph-snapshot' &&
            this._isGlyphRootPath(applyPath)
        ) {
            this._applyGlyphSnapshot(String(applyPath[1]), applyValue);
            if (operation.op === 'add')
                return this._renewGlyphOrderEntry(String(applyPath[1]));
            return false;
        }
        if (
            operation.applyMode === 'drawing-snapshot' &&
            applyPath.length === 4 &&
            applyPath[0] === 'glyphs' &&
            applyPath[2] === 'layers'
        ) {
            this._applyDrawingDelta(
                String(applyPath[1]),
                String(applyPath[3]),
                applyValue
            );
            return false;
        }
        this._setRoutedYPath(
            applyPath,
            applyValue,
            operation.op === 'add' ? { insert: true } : undefined
        );
        return false;
    }
    private _deriveBufferedScope(operations: TransactionBufferedOperation[]): {
        scope: UndoScope;
        origin: string;
        glyphName: string | null;
        layerId: string | null;
    } {
        const touchedGlyphNames = new Set<string>();
        const touchedDrawingKeys = new Set<string>();
        let hasFontScopedChange = false;
        let hasGlyphScopedChange = false;
        for (const operation of operations) {
            const glyphName = deriveGlyphName(operation.path);
            const drawingId = deriveDrawingId(operation.path);
            if (!glyphName) hasFontScopedChange = true;
            if (glyphName) touchedGlyphNames.add(glyphName);
            if (glyphName && drawingId) {
                touchedDrawingKeys.add(
                    getDrawingManagerKey(glyphName, drawingId)
                );
            } else if (glyphName) hasGlyphScopedChange = true;
        }
        if (!hasFontScopedChange && touchedGlyphNames.size === 1) {
            const glyphName = [...touchedGlyphNames][0];
            if (!hasGlyphScopedChange && touchedDrawingKeys.size === 1) {
                const [managerKey] = [...touchedDrawingKeys];
                const [, drawingId] = managerKey.split('@@');
                return {
                    scope: 'layer',
                    origin: this._getEditOrigin(glyphName, drawingId, 'layer'),
                    glyphName,
                    layerId: drawingId
                };
            }
            return {
                scope: 'glyph',
                origin: this._getEditOrigin(glyphName, null, 'glyph'),
                glyphName,
                layerId: null
            };
        }
        return {
            scope: 'font',
            origin: FONT_EDIT_ORIGIN,
            glyphName: null,
            layerId: null
        };
    }
    private _ensureDocumentsForOperations(
        operations: TransactionBufferedOperation[]
    ): void {
        for (const operation of operations) {
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            if (applyPath[0] !== 'glyphs' || applyPath.length < 2) continue;
            const glyphName = String(applyPath[1]);
            if (applyPath.length > 2) {
                // Only a whole-glyph write creates a glyph; an edit inside
                // one that has no document here is refused.
                if (!this._glyphMapForName(glyphName)) {
                    throw new Error(
                        `[PatchSyncEngine] Refusing to write ${applyPath.join('.')}: glyph ${glyphName} has no document`
                    );
                }
                continue;
            }
            if (operation.op === 'remove') {
                // Never invent a fresh glyph document for a remove operation.
                continue;
            }
            const addedId =
                applyPath.length === 2 &&
                operation.newValue &&
                typeof operation.newValue === 'object'
                    ? (operation.newValue as { id?: unknown }).id
                    : undefined;
            // A glyph added again under a deleted glyph's name brings its own
            // id. Until the deletion's catalog change arrives the name still
            // points at the deleted glyph, whose room peers ignore.
            if (
                this._glyphMapForName(glyphName) &&
                (typeof addedId !== 'string' ||
                    this._glyphIdByName.get(glyphName) === addedId)
            )
                continue;
            const snapshot =
                applyPath.length === 2 &&
                operation.newValue &&
                typeof operation.newValue === 'object'
                    ? (operation.newValue as Record<string, unknown>)
                    : { name: glyphName };
            const glyphId = ensureImmutableGlyphId(snapshot);
            this._ensureGlyphDoc(glyphId, glyphName);
        }
    }
    /**
     * Address operations recorded after an in-transaction rename by the
     * glyph's pre-commit name. The name index only moves to the new names
     * once the commit has been applied, so `glyphs.<newName>…` would
     * otherwise route to a fresh, empty glyph doc. Name sets in one run are
     * simultaneous (swaps record both against the original names).
     */
    private _routeOperationsThroughPendingRenames(
        operations: TransactionBufferedOperation[]
    ): TransactionBufferedOperation[] {
        const liveNameByPendingName = new Map<string, string>();
        let pendingRun: Array<{ liveName: string; newName: string }> = [];
        const flushRun = (): void => {
            for (const { liveName } of pendingRun) {
                for (const [pending, live] of liveNameByPendingName) {
                    if (live === liveName)
                        liveNameByPendingName.delete(pending);
                }
            }
            for (const { liveName, newName } of pendingRun) {
                if (newName !== liveName)
                    liveNameByPendingName.set(newName, liveName);
            }
            pendingRun = [];
        };
        return operations.map((operation) => {
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            const isNameSet =
                applyPath.length === 3 &&
                applyPath[0] === 'glyphs' &&
                applyPath[2] === 'name' &&
                operation.op === 'set' &&
                typeof operation.newValue === 'string';
            if (!isNameSet) flushRun();
            if (applyPath[0] !== 'glyphs' || applyPath.length < 2)
                return operation;
            const pathName = String(applyPath[1]);
            const liveName = liveNameByPendingName.get(pathName) ?? pathName;
            if (isNameSet) {
                pendingRun.push({
                    liveName,
                    newName: String(operation.newValue)
                });
            }
            if (liveName === pathName) return operation;
            return {
                ...operation,
                applyPath: ['glyphs', liveName, ...applyPath.slice(2)]
            };
        });
    }
    private _originForDocument(
        documentId: string,
        fallbackOrigin: string
    ): string {
        if (!documentId.startsWith('glyph:')) return FONT_EDIT_ORIGIN;
        if (fallbackOrigin === FONT_EDIT_ORIGIN) return GLYPH_EDIT_ORIGIN;
        return fallbackOrigin;
    }
    private _glyphIdsTouchedByOperations(
        operations: Array<{
            path: Array<string | number>;
            applyPath?: Array<string | number>;
        }>
    ): string[] {
        const ids = new Set<string>();
        for (const operation of operations) {
            const applyPath = this._toYDocPath(
                operation.applyPath ?? operation.path
            );
            const glyphId = glyphIdFromDocumentId(
                this.documentIdForPath(applyPath)
            );
            if (glyphId) ids.add(glyphId);
        }
        return [...ids];
    }
    private _glyphIdsFromDocumentIds(documentIds: Iterable<string>): string[] {
        const ids = new Set<string>();
        for (const documentId of documentIds) {
            const glyphId = glyphIdFromDocumentId(documentId);
            if (glyphId) ids.add(glyphId);
        }
        return [...ids];
    }
    private _allocateGlyphRevisionTokens(glyphIds: string[]): Array<{
        glyphId: string;
        revision: string;
    }> {
        const uniqueIds = [...new Set(glyphIds.filter(Boolean))];
        if (!uniqueIds.length || this._isApplyingRemote) return [];
        // One commit's tokens name its clock range, so peers can wait until
        // the feed has brought all of its glyphs.
        const first = this._glyphRevisionClock + 1;
        const last = this._glyphRevisionClock + uniqueIds.length;
        const range = uniqueIds.length > 1 ? `/${first}-${last}` : '';
        return uniqueIds.map((glyphId) => ({
            glyphId,
            revision: `${this.windowId}:${++this._glyphRevisionClock}${range}`
        }));
    }
    private _stampGlyphRevisionInTxn(
        doc: Y.Doc,
        glyphId: string,
        revision: string,
        generation?: number | null
    ): void {
        const sync = doc.getMap(GLYPH_SYNC_MAP_KEY);
        sync.set(GLYPH_SYNC_REVISION_KEY, revision);
        const resolvedGeneration =
            generation !== undefined
                ? generation
                : this._catalogGenerationForGlyphId(glyphId);
        // An unchanged value is not written again (no new item).
        if (
            resolvedGeneration != null &&
            sync.get('generation') !== resolvedGeneration
        )
            sync.set('generation', resolvedGeneration);
    }
    private _stampGlyphCatchUpRevisions(
        tokens: Array<{ glyphId: string; revision: string }>
    ): void {
        if (!tokens.length) return;
        for (const { glyphId, revision } of tokens) {
            const doc = this._wakeGlyphDoc(glyphId);
            if (!doc) continue;
            doc.transact(() => {
                this._stampGlyphRevisionInTxn(doc, glyphId, revision);
            }, GLYPH_REVISION_ORIGIN);
        }
    }
    private _withGlyphRevisionCatchUp(
        glyphIds: string[],
        emitLocalGlyphUpdates: () => void,
        preStampedTokens?: Array<{ glyphId: string; revision: string }>
    ): void {
        this._beginCloudCommit();
        const uniqueGlyphIds = [...new Set(glyphIds.filter(Boolean))];
        const preStampedByGlyphId = new Map(
            (preStampedTokens ?? []).map((token) => [token.glyphId, token])
        );
        const missingGlyphIds = uniqueGlyphIds.filter(
            (glyphId) => !preStampedByGlyphId.has(glyphId)
        );
        // Revision stamps are applied in the same glyph transactions as outline
        // writes when possible; lazily allocate+stamp any glyph not already
        // stamped (e.g. undo/redo or live-preview settle paths).
        const newlyAllocatedTokens =
            this._allocateGlyphRevisionTokens(missingGlyphIds);
        this._stampGlyphCatchUpRevisions(newlyAllocatedTokens);
        const newlyAllocatedByGlyphId = new Map(
            newlyAllocatedTokens.map((token) => [token.glyphId, token])
        );
        const tokens: Array<{ glyphId: string; revision: string }> = [];
        for (const glyphId of uniqueGlyphIds) {
            const token =
                preStampedByGlyphId.get(glyphId) ??
                newlyAllocatedByGlyphId.get(glyphId);
            if (token) tokens.push(token);
        }
        // Each glyph's envelope carries its token. The glyph room tells
        // font-core once the write is durable, and font-core pushes it to
        // every window, so peers never fetch a glyph before its bytes land.
        const previous = this._pendingGlyphRevisions;
        this._pendingGlyphRevisions = new Map(
            tokens.map((token) => [token.glyphId, token.revision])
        );
        try {
            emitLocalGlyphUpdates();
        } finally {
            this._pendingGlyphRevisions = previous;
        }
        // This window holds these revisions already; linked windows learn
        // them from the feed listeners.
        if (tokens.length) {
            this.applyGlyphRevisionFeed(tokens, { hold: false, own: true });
            for (const { revision } of tokens)
                this._noteOwnGlyphRevision(revision);
        }
    }
    private _notifyCoreHydrated(): void {
        for (const cb of this._coreHydratedListeners) {
            try {
                cb();
            } catch (error) {
                console.warn('PatchSyncEngine: onCoreHydrated failed', error);
            }
        }
    }
    private _getEditOrigin(
        glyphName: string | null,
        drawingId: string | null,
        scope: UndoScope
    ): string {
        if (scope === 'layer' && glyphName && drawingId)
            return getDrawingEditOrigin(glyphName, drawingId);
        if (scope === 'glyph') return GLYPH_EDIT_ORIGIN;
        return FONT_EDIT_ORIGIN;
    }
    private _deriveBulkUndoScope(
        targets: Array<{ glyphName: string }>,
        drawingId: string | null
    ): UndoScope {
        const glyphNames = new Set(targets.map((target) => target.glyphName));
        if (glyphNames.size !== 1) return 'font';
        if (drawingId) return 'layer';
        return 'glyph';
    }
    private _resolveUndoHistoryItem(
        glyphName: string | undefined,
        drawingId: string | null | undefined,
        historyAction: 'undo' | 'redo',
        historyTargetKey?: string | null,
        surface?: HistoryUndoSurface | null
    ): HistoryStackItem | null {
        return resolveHistoryTargetItem(this._changeLog, {
            glyphName: glyphName ?? null,
            layerId: drawingId ?? null,
            historyAction,
            historyTargetKey: historyTargetKey ?? null,
            surface: surface ?? null
        });
    }
    private _deriveHistoryTarget(
        path: (string | number)[]
    ): TransactionHistoryTarget | null {
        if (!this._docView() || path[0] !== 'features' || path.length < 3)
            return null;
        const fontFeatures = (this._docView() as Unsafe).features;
        const features =
            fontFeatures &&
            typeof fontFeatures === 'object' &&
            Array.isArray((fontFeatures as Unsafe).features)
                ? ((fontFeatures as Unsafe).features as unknown[])
                : [];
        if (path[1] === 'prefixes' && typeof path[2] === 'string') {
            return {
                type: 'prefix',
                key: `prefix:${path[2]}`,
                label: String(path[2])
            };
        }
        if (path[1] === 'classes' && typeof path[2] === 'string') {
            return {
                type: 'class',
                key: `class:${path[2]}`,
                label: String(path[2])
            };
        }
        if (path[1] !== 'features') return null;
        let featureIndex = -1;
        if (typeof path[2] === 'number') featureIndex = path[2];
        else if (typeof path[2] === 'string') {
            const featuresMap = this._featuresYMap();
            if (featuresMap instanceof Y.Map) {
                const byId = featuresMap.get('featuresById');
                const order = featuresMap.get('featureOrder');
                if (byId instanceof Y.Map && order instanceof Y.Array) {
                    featureIndex = readLiveIndexedPairIds(
                        byId,
                        order,
                        'features'
                    ).indexOf(path[2]);
                } else if (order instanceof Y.Array) {
                    featureIndex = (order.toArray() as string[]).indexOf(
                        path[2]
                    );
                }
            }
        }
        if (featureIndex < 0) return null;
        const featureEntry = features[featureIndex];
        if (!Array.isArray(featureEntry)) return null;
        const tag = String(featureEntry[0] ?? '');
        if (!tag) {
            return {
                type: 'feature',
                key: `feature-index:${featureIndex}`,
                label: `#${featureIndex + 1}`
            };
        }
        let occurrence = 0;
        for (let index = 0; index <= featureIndex; index++) {
            if (
                String(
                    (features[index] as unknown[] | undefined)?.[0] ?? ''
                ) === tag
            )
                occurrence += 1;
        }
        return {
            type: 'feature',
            key: `feature:${tag}:${occurrence}`,
            label: occurrence > 1 ? `${tag} #${occurrence}` : tag
        };
    }
    private _getPathSegments(path: string): string[] {
        return getPathSegments(path);
    }
    private _deriveGlyphNameFromPath(path: string): string | null {
        return deriveGlyphNameFromPath(path);
    }
    private _deriveDrawingIdFromPath(path: string): string | null {
        return deriveDrawingIdFromPath(path);
    }
    private _parseEntryPath(path: string): (string | number)[] {
        return this._getPathSegments(path).map((segment) =>
            /^\d+$/.test(segment) ? Number.parseInt(segment, 10) : segment
        );
    }
    private _applyHistoryItem(
        item: HistoryStackItem,
        direction: 'undo' | 'redo',
        prepared: PreparedHistoryReplay,
        committed: Array<[string, ChangeLogEntry[]]>,
        syncedTargets?: Set<string>,
        revisionByGlyphId?: Map<string, string>
    ): WorkerReplayTarget[] {
        const { resettleDerivedDrawings } = prepared;
        this._replayHistoryEntries(
            prepared,
            direction,
            committed,
            false,
            revisionByGlyphId
        );
        if (
            prepared.itemRenames.length > 0 ||
            this._collectGlyphRenamesFromEntries(item.entries).length > 0
        )
            return [];
        // When derived drawings were replayed directly into Y.Doc (e.g.
        // multi-glyph assistant or Python batches that both move a base anchor
        // and toggle a composite's automatic alignment), sync every replayed
        // target from Y.Doc into RustDoc before post-replay recomposition or
        // reflow runs, so RustDoc never sees stale pre-undo alignment flags
        // and overwrites the replayed Y.Doc state.
        if (!resettleDerivedDrawings) {
            const replayedDrawingTargets = normalizeWorkerReplayTargets(
                prepared.replayEntries.map((entry) => ({
                    glyphName: deriveGlyphNameFromPath(entry.path) || '',
                    layerId: deriveDrawingIdFromPath(entry.path) || ''
                }))
            );
            if (replayedDrawingTargets.length) {
                this._syncPatchedDrawingTargetsOnce(
                    replayedDrawingTargets,
                    syncedTargets
                );
            }
            const replayedGlyphRoots = new Set<string>();
            for (const entry of prepared.replayEntries) {
                const glyphName = deriveGlyphNameFromPath(entry.path);
                if (glyphName && !deriveDrawingIdFromPath(entry.path)) {
                    replayedGlyphRoots.add(glyphName);
                }
            }
            for (const glyphName of replayedGlyphRoots) {
                this._patchGlyphFromYDoc(glyphName);
            }
        }
        // Recompose stale automatic origin drawings and origin metrics keys
        // first so dependent composites and metrics-key followers settle
        // against the updated origin outline/width rather than the
        // pre-recompose snapshot.
        const patchedGlyphs = new Set<string>();
        const recomposed = this._recomposeStaleAutomaticDrawingsAfterReplay(
            item,
            syncedTargets
        );
        const originMetricsRecomputed =
            this._recomputeOriginMetricsKeysAfterReplay(
                item,
                syncedTargets,
                patchedGlyphs
            );
        const settled = resettleDerivedDrawings
            ? this._resettleDerivedDrawingsAfterOriginReplay(
                  item,
                  syncedTargets
              )
            : this._reflowDependentsAfterReplay(item, syncedTargets);
        const touchesKerning = item.entries.some(
            (entry) =>
                isStationKerningPath(entry.path) ||
                isKerningGroupPath(entry.path)
        );
        const kerningRecomposed = touchesKerning
            ? this._recomposeAutomaticLigaturesAfterKerningReplay(
                  item,
                  syncedTargets
              )
            : [];
        for (const t of [
            ...originMetricsRecomputed,
            ...settled,
            ...kerningRecomposed
        ]) {
            if (t?.glyphName) patchedGlyphs.delete(t.glyphName);
        }
        const metricsRecomputed =
            collectSidebearingKeyMetadataGlyphNames(item.entries).size > 0
                ? this._recomputeMetricsKeysAfterReplay(
                      item,
                      syncedTargets,
                      patchedGlyphs
                  )
                : [];
        return recomposed.length ||
            originMetricsRecomputed.length ||
            kerningRecomposed.length ||
            metricsRecomputed.length
            ? normalizeWorkerReplayTargets([
                  ...recomposed,
                  ...originMetricsRecomputed,
                  ...settled,
                  ...kerningRecomposed,
                  ...metricsRecomputed
              ])
            : settled;
    }
    /**
     * When undo or redo changes station kerning (`masters.<idx>.kerning*`) or
     * kerning groups (`first_kern_groups` / `second_kern_groups`), multi-base
     * automatic ligatures whose adjacent bases resolve through that pair must
     * recompose in the same replay transaction so they never go stale and
     * trigger collaborator cascade-repair storms.
     */
    private _recomposeAutomaticLigaturesAfterKerningReplay(
        item: HistoryStackItem,
        syncedTargets?: Set<string>
    ): WorkerReplayTarget[] {
        const fontModel = this._getResettleFontModel() as Unsafe;
        if (
            !fontModel ||
            typeof fontModel.rebuildAutomaticCompositesForGlyphs !== 'function'
        )
            return [];
        let touchesStationKerning = false;
        let touchesKerningGroups = false;
        for (const entry of item.entries) {
            if (isStationKerningPath(entry.path)) touchesStationKerning = true;
            if (isKerningGroupPath(entry.path)) touchesKerningGroups = true;
        }
        if (!touchesStationKerning && !touchesKerningGroups) return [];
        const ligatureSeeds = new Set<string>(
            listAutomaticLigatureGlyphNames(fontModel)
        );
        if (!ligatureSeeds.size) return [];
        if (touchesStationKerning) {
            let allMastersEntriesAreKerningPairs = true;
            const kerningPairTargets: KerningPairTarget[] = [];
            for (const entry of item.entries) {
                const pathSegments = this._getPathSegments(
                    String(entry.path || '')
                );
                if (pathSegments[0] !== 'masters') continue;
                const target = parseKerningPairTarget(pathSegments);
                if (target) kerningPairTargets.push(target);
                else {
                    allMastersEntriesAreKerningPairs = false;
                    break;
                }
            }
            if (
                !allMastersEntriesAreKerningPairs ||
                kerningPairTargets.length === 0 ||
                !this._patchKerningPairsFromYDoc(kerningPairTargets)
            )
                this._syncTopLevelFontKeyFromYDoc('masters');
        }
        if (touchesKerningGroups) {
            this._syncTopLevelFontKeyFromYDoc('first_kern_groups');
            this._syncTopLevelFontKeyFromYDoc('second_kern_groups');
        }
        const rebuiltGlyphNames: Set<string> = this.runWithoutRecording(
            () =>
                fontModel.rebuildAutomaticCompositesForGlyphs(ligatureSeeds) ??
                new Set<string>()
        );
        if (!rebuiltGlyphNames.size) return [];
        const metricsDeps: Set<string> =
            typeof fontModel.recomputeMetricsKeys === 'function'
                ? this.runWithoutRecording(
                      () =>
                          fontModel.recomputeMetricsKeys(rebuiltGlyphNames, {
                              skipInitialAutomaticCompositeRebuild: true
                          }) ?? new Set<string>()
                  )
                : new Set<string>();
        const touchedGlyphNames = new Set<string>([
            ...rebuiltGlyphNames,
            ...metricsDeps
        ]);
        return this._persistSettledReplayDrawingsForGlyphs(
            fontModel,
            touchedGlyphNames,
            syncedTargets,
            (target) => !historyItemWritesDrawing(item, target)
        );
    }
    private _persistSettledReplayDrawingsForGlyphs(
        fontModel: Unsafe,
        glyphNames: Iterable<string>,
        syncedTargets: Set<string> | undefined,
        recordDependent: (
            target: WorkerReplayTarget,
            isBackground: boolean
        ) => boolean
    ): WorkerReplayTarget[] {
        const written: WorkerReplayTarget[] = [];
        const seen = new Set<string>();
        for (const glyphName of glyphNames) {
            const glyph = fontModel.findGlyph?.(glyphName);
            for (const drawing of glyph?.drawings ?? []) {
                const drawingId = drawing?.id;
                if (!drawingId) continue;
                this._persistSettledReplayDrawingWithBackground(
                    { glyphName, layerId: drawingId },
                    seen,
                    written,
                    syncedTargets,
                    recordDependent
                );
            }
        }
        return written;
    }
    private _persistSettledReplayTarget(
        target: WorkerReplayTarget,
        seen: Set<string>,
        written: WorkerReplayTarget[],
        syncedTargets: Set<string> | undefined,
        shouldRecordDependent: boolean
    ): void {
        const key = `${target.glyphName}\0${target.layerId}`;
        if (seen.has(key)) return;
        seen.add(key);
        if (
            !this._applySettledDrawingFromFontJson(
                target.glyphName,
                target.layerId
            )
        )
            return;
        written.push(target);
        syncedTargets?.add(key);
        if (
            shouldRecordDependent &&
            this._historyReplaySession.kind === 'replaying'
        )
            this._historyReplaySession.dependentTargets.push(target);
    }
    private _persistSettledReplayDrawingWithBackground(
        target: WorkerReplayTarget,
        seen: Set<string>,
        written: WorkerReplayTarget[],
        syncedTargets: Set<string> | undefined,
        recordDependent: (
            target: WorkerReplayTarget,
            isBackground: boolean
        ) => boolean
    ): void {
        this._persistSettledReplayTarget(
            target,
            seen,
            written,
            syncedTargets,
            recordDependent(target, false)
        );
        const canDirectSettle =
            getRustDocHandle(this._docView()) !== null &&
            typeof getRustDocBackend().rust_doc_drawing_merge_to_yrs ===
                'function';
        let bgId: string | null = null;
        let hasBgDrawing = false;
        const fontModel = canDirectSettle ? this._getResettleFontModel() : null;
        if (canDirectSettle && fontModel) {
            const glyph = fontModel.findGlyph?.(target.glyphName) as
                | {
                      findDrawingById?: (id: string) => {
                          background_drawing_id?: unknown;
                          background_layer_id?: unknown;
                      } | null;
                  }
                | null
                | undefined;
            if (!glyph) {
                hasBgDrawing = false;
            } else if (typeof glyph.findDrawingById === 'function') {
                const fgModel = glyph.findDrawingById(target.layerId);
                const rawBgId =
                    fgModel?.background_drawing_id ??
                    fgModel?.background_layer_id;
                bgId = typeof rawBgId === 'string' ? rawBgId : null;
                hasBgDrawing = Boolean(bgId && glyph.findDrawingById(bgId));
            } else {
                const fgDrawing = this._getFontJsonDrawing(
                    target.glyphName,
                    target.layerId
                );
                bgId =
                    typeof fgDrawing?.background_layer_id === 'string'
                        ? fgDrawing.background_layer_id
                        : null;
                hasBgDrawing = Boolean(
                    bgId && this._getFontJsonDrawing(target.glyphName, bgId)
                );
            }
        } else {
            const fgDrawing = this._getFontJsonDrawing(
                target.glyphName,
                target.layerId
            );
            bgId =
                typeof fgDrawing?.background_layer_id === 'string'
                    ? fgDrawing.background_layer_id
                    : null;
            hasBgDrawing = Boolean(
                bgId && this._getFontJsonDrawing(target.glyphName, bgId)
            );
        }
        if (bgId && hasBgDrawing) {
            const bgTarget = { glyphName: target.glyphName, layerId: bgId };
            this._persistSettledReplayTarget(
                bgTarget,
                seen,
                written,
                syncedTargets,
                recordDependent(bgTarget, true)
            );
        }
    }
    private _getOriginHistoryEntries(
        item: HistoryStackItem,
        entries: ChangeLogEntry[] = item.entries
    ): ChangeLogEntry[] {
        return entries.filter(
            (entry) =>
                !isDerivedDrawingChangePath(
                    entry.path,
                    item.originatingGlyphName
                )
        );
    }
    /**
     * The item recorded no dependent composites (none followed the edit then,
     * for example because their automatic alignment was off), but some may
     * follow the replayed glyph now. Recompose them within the replay, so an
     * undo leaves every automatic composite matching its bases, here and for
     * collaborators. Returns nothing when no dependent changed.
     */
    private _reflowDependentsAfterReplay(
        item: HistoryStackItem,
        syncedTargets?: Set<string>
    ): WorkerReplayTarget[] {
        if (!this._getResettleFontModel()) return [];
        const originEntries = this._getOriginHistoryEntries(item);
        if (deriveEditKindsFromChangeLogEntries(originEntries).size === 0)
            return [];
        const before =
            this._historyReplaySession.kind === 'replaying'
                ? this._historyReplaySession.dependentTargets.length
                : 0;
        const targets = this._resettleDerivedDrawingsAfterOriginReplay(
            item,
            syncedTargets
        );
        return this._historyReplaySession.kind === 'replaying' &&
            this._historyReplaySession.dependentTargets.length > before
            ? targets
            : [];
    }
    /**
     * A replay restores stored component positions. When it switches
     * automatic alignment back on (or restores a composite whose base
     * anchors moved since), those positions are stale: recompose the
     * replayed automatic drawings, unrecorded, within the same replay.
     */
    private _recomposeStaleAutomaticDrawingsAfterReplay(
        item: HistoryStackItem,
        syncedTargets?: Set<string>
    ): WorkerReplayTarget[] {
        const fontModel = this._getResettleFontModel() as Unsafe;
        if (!fontModel) return [];
        const targets = this._collectOriginDrawingTargets(
            item,
            this._getOriginHistoryEntries(item)
        ).filter((target) => target.glyphName && target.layerId);
        if (!targets.length) return [];
        this._syncPatchedDrawingTargetsOnce(targets, syncedTargets);
        const recomposed: WorkerReplayTarget[] = [];
        for (const target of targets) {
            const drawing = fontModel
                .findGlyph?.(target.glyphName)
                ?.findDrawingById?.(target.layerId);
            if (!drawing?.isAutomaticAlignedDrawing?.()) continue;
            drawing.invalidateContentCaches?.();
            const changed = this.runWithoutRecording(
                () => drawing.rebuildAutomaticComposition?.() === true
            );
            if (!changed) continue;
            this._applySettledDrawingFromFontJson(
                target.glyphName,
                target.layerId
            );
            syncedTargets?.add(`${target.glyphName}\0${target.layerId}`);
            recomposed.push(target);
        }
        return recomposed;
    }
    /**
     * When undo or redo changes an origin drawing's outline, components, or
     * sidebearing (e.g. undoing an earlier transform after a collaborator added
     * a drawing- or glyph-level metrics key on the same drawing), recompute
     * the origin drawing's own metrics keys before settling downstream
     * dependents so both the origin drawing and its followers stay consistent.
     */
    private _prepareMetricsKeyReplay(
        item: HistoryStackItem
    ): { fontModel: Unsafe; metadataGlyphNames: Set<string> } | null {
        if (this._collectGlyphRenamesFromEntries(item.entries).length > 0)
            return null;
        const fontModel = this._getResettleFontModel() as Unsafe;
        if (!fontModel || typeof fontModel.recomputeMetricsKeys !== 'function')
            return null;
        return {
            fontModel,
            metadataGlyphNames: collectSidebearingKeyMetadataGlyphNames(
                item.entries
            )
        };
    }
    private _recomputeOriginMetricsKeysAfterReplay(
        item: HistoryStackItem,
        syncedTargets?: Set<string>,
        patchedGlyphs?: Set<string>
    ): WorkerReplayTarget[] {
        const prepared = this._prepareMetricsKeyReplay(item);
        if (!prepared) return [];
        const { fontModel, metadataGlyphNames } = prepared;
        const originEntries = this._getOriginHistoryEntries(item);
        const editKinds = deriveEditKindsFromChangeLogEntries(originEntries);
        if (
            !editKinds.has('outline') &&
            !editKinds.has('component') &&
            !editKinds.has('sidebearing')
        )
            return [];
        const originTargets = this._collectOriginDrawingTargets(
            item,
            originEntries
        ).filter((target) => target.glyphName && target.layerId);
        if (!originTargets.length) return [];
        if (metadataGlyphNames.size > 0) {
            for (const glyphName of metadataGlyphNames) {
                if (!patchedGlyphs?.has(glyphName)) {
                    this._patchGlyphFromYDoc(glyphName);
                    patchedGlyphs?.add(glyphName);
                }
            }
            fontModel.invalidateMetricsKeyDependencyEntries?.();
            if (syncedTargets) {
                for (const target of originTargets) {
                    if (metadataGlyphNames.has(target.glyphName)) {
                        syncedTargets.add(
                            `${target.glyphName}\0${target.layerId}`
                        );
                    }
                }
            }
        }
        const unpatchedTargets = metadataGlyphNames.size
            ? originTargets.filter(
                  (target) => !metadataGlyphNames.has(target.glyphName)
              )
            : originTargets;
        if (unpatchedTargets.length) {
            this._syncPatchedDrawingTargetsOnce(
                unpatchedTargets,
                syncedTargets
            );
        }
        const eligibleTargets: WorkerReplayTarget[] = [];
        const originGlyphNames = new Set<string>();
        let anyHasMetricsKey = false;
        const eligibleDrawings: Unsafe[] = [];
        for (const target of originTargets) {
            const glyph = fontModel.findGlyph?.(target.glyphName);
            const drawing = glyph?.findDrawingById?.(target.layerId);
            if (
                !drawing ||
                drawing.is_background ||
                drawing.isAutomaticAlignedDrawing?.()
            )
                continue;
            eligibleTargets.push(target);
            eligibleDrawings.push(drawing);
            originGlyphNames.add(target.glyphName);
            if (
                drawing.leftMetricsKey ||
                drawing.rightMetricsKey ||
                drawing.widthMetricsKey ||
                glyph?.leftMetricsKey ||
                glyph?.rightMetricsKey ||
                glyph?.widthMetricsKey
            )
                anyHasMetricsKey = true;
        }
        if (!originGlyphNames.size || !anyHasMetricsKey) return [];
        for (const drawing of eligibleDrawings)
            drawing.invalidateContentCaches?.();
        const recomputedGlyphNames: Set<string> = this.runWithoutRecording(
            () =>
                fontModel.recomputeMetricsKeys(originGlyphNames, {
                    allowedGlyphNames: originGlyphNames,
                    skipAutomaticCompositeRebuild: true,
                    skipInitialAutomaticCompositeRebuild: true
                }) ?? new Set<string>()
        );
        if (!recomputedGlyphNames.size) return [];
        const written: WorkerReplayTarget[] = [];
        const seen = new Set<string>();
        const recordDependent = (
            target: WorkerReplayTarget,
            isBackground: boolean
        ): boolean => isBackground && !historyItemWritesDrawing(item, target);
        for (const target of eligibleTargets) {
            if (!recomputedGlyphNames.has(target.glyphName)) continue;
            this._persistSettledReplayDrawingWithBackground(
                target,
                seen,
                written,
                syncedTargets,
                recordDependent
            );
        }
        return written;
    }
    /**
     * When undo or redo changes a glyph- or drawing-level metrics key
     * (`metric_left`, `metric_right`, `Glyphs.metricLeft`, `Glyphs.metricRight`),
     * the referenced glyph may have changed while the key was absent or pointed
     * elsewhere. Recompute metrics keys on the affected glyphs and write any
     * updated drawings back into Y.Doc within the same replay packet.
     */
    private _recomputeMetricsKeysAfterReplay(
        item: HistoryStackItem,
        syncedTargets?: Set<string>,
        patchedGlyphs?: Set<string>
    ): WorkerReplayTarget[] {
        const prepared = this._prepareMetricsKeyReplay(item);
        if (!prepared || !prepared.metadataGlyphNames.size) return [];
        const { fontModel, metadataGlyphNames: metricsKeyGlyphNames } =
            prepared;
        for (const glyphName of metricsKeyGlyphNames) {
            if (!patchedGlyphs?.has(glyphName)) {
                this._patchGlyphFromYDoc(glyphName);
                patchedGlyphs?.add(glyphName);
            }
        }
        fontModel.invalidateMetricsKeyDependencyEntries?.();
        const recomputedGlyphNames: Set<string> = this.runWithoutRecording(
            () =>
                fontModel.recomputeMetricsKeys(metricsKeyGlyphNames) ??
                new Set<string>()
        );
        const touchedGlyphNames = new Set<string>([
            ...metricsKeyGlyphNames,
            ...recomputedGlyphNames
        ]);
        return this._persistSettledReplayDrawingsForGlyphs(
            fontModel,
            touchedGlyphNames,
            syncedTargets,
            () => true
        );
    }
    /**
     * Resolve and check everything an undo or redo of `item` writes, before
     * the history moves: the entries it replays, one bucket per document
     * (font-core first), every document resident and writable, and every
     * value one a drawing may hold. Returns null when a document is not
     * held here (the replay is refused, nothing written); throws when one
     * is broken or a value is invalid.
     */
    private _prepareHistoryReplay(
        item: HistoryStackItem,
        direction: 'undo' | 'redo'
    ): PreparedHistoryReplay | null {
        const resettleDerivedDrawings =
            shouldResettleDerivedDrawingsOnHistoryReplay(
                item,
                !!this._getResettleFontModel()
            );
        const orderedEntries = (
            direction === 'undo' ? [...item.entries].reverse() : item.entries
        ).filter(isReplayableHistoryEntry);
        const replayEntries = resettleDerivedDrawings
            ? this._getOriginHistoryEntries(item, orderedEntries)
            : orderedEntries;
        const itemRenames = this._collectGlyphRenamesFromEntries(replayEntries);
        // An undo with glyph renames maps names back before it resolves
        // documents; done here on a copy of the index, which is then restored
        // untouched. Skip full-font map cloning/restoring when no undo renames
        // are present.
        const needsTempUndoNameRemap =
            direction === 'undo' && itemRenames.length > 0;
        const nameMaps = needsTempUndoNameRemap
            ? this._snapshotGlyphNameMaps()
            : null;
        const entriesByDocument = new Map<string, ChangeLogEntry[]>();
        const reached = new Set<string>();
        try {
            if (needsTempUndoNameRemap)
                this._applyGlyphNameRemapsFromEntries(replayEntries, direction);
            for (const entry of replayEntries) {
                const documentId = this._documentIdForHistoryEntry(
                    entry,
                    itemRenames
                );
                const bucket = entriesByDocument.get(documentId) || [];
                bucket.push(entry);
                entriesByDocument.set(documentId, bucket);
                for (const reachedId of this._documentIdsForHistoryEntry(
                    entry,
                    itemRenames
                ))
                    reached.add(reachedId);
            }
        } finally {
            if (nameMaps) this._restoreGlyphNameMaps(nameMaps);
        }
        // Font-core goes first: a drawing restored by undo (say of “Remove
        // station”) must find its station back in font-core.
        const buckets = [...entriesByDocument].sort(
            ([a], [b]) =>
                Number(b === FONT_CORE_DOCUMENT_ID) -
                Number(a === FONT_CORE_DOCUMENT_ID)
        );
        const documentIds = [
            ...new Set([...entriesByDocument.keys(), ...reached])
        ];
        const missingSet = new Set(
            documentIds.filter((documentId) => !this._hasDocForId(documentId))
        );
        if (this._sparseSession) {
            const sourceGlyphIds: string[] = [];
            for (const documentId of documentIds) {
                const glyphId = glyphIdFromDocumentId(documentId);
                if (glyphId) sourceGlyphIds.push(glyphId);
            }
            for (const blockerId of this._listSparseWriteBlockerGlyphIdsForSourceIds(
                sourceGlyphIds
            ))
                missingSet.add(glyphDocumentId(blockerId));
            for (const entry of replayEntries) {
                if (entry.path) {
                    const entryPath = this._toYDocPath(
                        this._parseEntryPath(entry.path)
                    );
                    const { blockerGlyphIds } =
                        this._listSparseKerningWriteBlockerGlyphIds(
                            entryPath,
                            this._getHistoryReplayValue(entry, 'undo'),
                            this._getHistoryReplayValue(entry, 'redo')
                        );
                    for (const blockerId of blockerGlyphIds)
                        missingSet.add(glyphDocumentId(blockerId));
                }
                if (isSidebearingKeyMetadataPath(entry.path)) {
                    const replayValue = this._getHistoryReplayValue(
                        entry,
                        direction
                    );
                    if (typeof replayValue === 'string' && replayValue.trim()) {
                        for (const ref of this._listNonResidentMetricsKeyReferences(
                            replayValue
                        ))
                            missingSet.add(glyphDocumentId(ref.glyphId));
                    }
                }
            }
        }
        const missing = [...missingSet];
        if (missing.length) {
            console.warn(
                `Skipping ${direction}: history item ${item.id} writes ${missing.join(', ')}, which this window does not hold`
            );
            this._announceHistoryReplayProblem({
                kind: 'blocked',
                reason: 'document-not-loaded',
                historyAction: direction,
                historyItemId: item.id,
                documentIds: missing
            });
            return null;
        }
        for (const documentId of documentIds) {
            assertDocumentWritable(
                this._docForId(documentId),
                documentId,
                this._brokenScope
            );
        }
        for (const entry of replayEntries)
            this._assertHistoryReplayValue(entry, direction);
        return { replayEntries, resettleDerivedDrawings, itemRenames, buckets };
    }
    /**
     * A drawing never loses its id, width or station: a replay value that
     * would delete one is a broken history entry, refused before anything
     * is written.
     */
    private _assertHistoryReplayValue(
        entry: ChangeLogEntry,
        direction: 'undo' | 'redo'
    ): void {
        if (!entry.path || entry.path === 'font') return;
        const path = this._toYDocPath(this._parseEntryPath(entry.path));
        if (
            path.length === 5 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            (RESTING_DRAWING_IDENTITY_KEYS as readonly string[]).includes(
                String(path[4])
            )
        ) {
            const replayValue = this._getHistoryReplayValue(entry, direction);
            if (replayValue === null || replayValue === undefined) {
                throw new DrawingInvariantError(
                    String(path[3]),
                    `would lose ${String(path[4])} in ${direction}`,
                    `glyph ${String(path[1])}`
                );
            }
        }
    }
    private _replayMayMutateGlyphNameMaps(
        prepared: PreparedHistoryReplay
    ): boolean {
        if (prepared.itemRenames.length > 0) return true;
        return prepared.replayEntries.some((entry) => {
            const path = entry.path;
            if (path === 'glyphs') return true;
            if (!path.startsWith('glyphs.')) return false;
            const segments = this._getPathSegments(path);
            return (
                segments.length === 2 ||
                (segments.length === 3 && segments[2] === 'name')
            );
        });
    }
    /** The glyph name index, copied, so a replay can put it back. */
    private _snapshotGlyphNameMaps(): GlyphNameMapsSnapshot {
        return {
            idByName: new Map(this._glyphIdByName),
            nameById: new Map(this._glyphNameById),
            retiredIdByName: new Map(this._retiredGlyphIdByName),
            removedNameById: new Map(this._removedGlyphNameById),
            pendingDestroyedIds: new Set(this._pendingDestroyedGlyphIds)
        };
    }
    private _restoreGlyphNameMaps(snapshot: GlyphNameMapsSnapshot): void {
        const refill = <K, V>(target: Map<K, V>, source: Map<K, V>): void => {
            target.clear();
            for (const [key, value] of source) target.set(key, value);
        };
        refill(this._glyphIdByName, snapshot.idByName);
        refill(this._glyphNameById, snapshot.nameById);
        refill(this._retiredGlyphIdByName, snapshot.retiredIdByName);
        refill(this._removedGlyphNameById, snapshot.removedNameById);
        this._pendingDestroyedGlyphIds.clear();
        for (const glyphId of snapshot.pendingDestroyedIds)
            this._pendingDestroyedGlyphIds.add(glyphId);
    }
    /**
     * An undo or redo threw after its checks, part way through its writes.
     * The history does not move: its entry is taken out. The documents it
     * already wrote get the opposite replay, so they hold what they held
     * before; the name index is put back. Everything both wrote is sent now
     * (Yjs keeps every operation, and later edits build on them), described
     * as whole documents since no history entry names it. A document whose
     * own write threw part way was marked broken by `_transactOrMarkBroken`.
     */
    private _abandonHistoryReplay(
        replay: {
            historyAction: 'undo' | 'redo';
            historyItemId: string;
            prepared: PreparedHistoryReplay;
            committed: Array<[string, ChangeLogEntry[]]>;
            nameMaps: GlyphNameMapsSnapshot | null;
            loggedEntry: ChangeLogEntry | undefined;
            loggedEntryIndex: number;
            baselines: Set<string>;
            dependentTargets: WorkerReplayTarget[];
            dependentRollbacks: Array<{
                documentId: string;
                glyphName: string;
                drawingId: string;
                beforeJson: Record<string, unknown>;
            }>;
        },
        failure: unknown
    ): void {
        const reverse = replay.historyAction === 'undo' ? 'redo' : 'undo';
        const notRolledBack: string[] = [];
        for (const rollback of [...replay.dependentRollbacks].reverse()) {
            const doc = this._docForId(rollback.documentId);
            if (
                !doc ||
                isDocumentBroken(doc) ||
                this.isDocumentIdBroken(rollback.documentId)
            ) {
                notRolledBack.push(rollback.documentId);
                continue;
            }
            try {
                this._transactOrMarkBroken(
                    doc,
                    rollback.documentId,
                    () => {
                        const glyphMap = this._glyphMapForName(
                            rollback.glyphName
                        );
                        const drawingsMap =
                            glyphMap instanceof Y.Map
                                ? glyphMap.get('layers')
                                : null;
                        const drawingMap =
                            drawingsMap instanceof Y.Map
                                ? drawingsMap.get(rollback.drawingId)
                                : null;
                        if (drawingMap instanceof Y.Map) {
                            this._replaceDrawingMapContents(
                                drawingMap,
                                rollback.beforeJson
                            );
                        } else {
                            this._applyDrawingDelta(
                                rollback.glyphName,
                                rollback.drawingId,
                                rollback.beforeJson
                            );
                        }
                    },
                    HISTORY_REPLAY_ORIGIN
                );
            } catch (error) {
                notRolledBack.push(rollback.documentId);
                console.error(
                    `Could not take back the derived drawing ${rollback.glyphName}/${rollback.drawingId} after failed ${replay.historyAction}:`,
                    error
                );
            }
        }
        for (const [documentId, entries] of [...replay.committed].reverse()) {
            const doc = this._docForId(documentId);
            if (
                !doc ||
                isDocumentBroken(doc) ||
                this.isDocumentIdBroken(documentId)
            ) {
                notRolledBack.push(documentId);
                continue;
            }
            try {
                this._transactOrMarkBroken(
                    doc,
                    documentId,
                    () => {
                        for (const entry of [...entries].reverse()) {
                            this._applyHistoryReplayEntry(
                                entry,
                                reverse,
                                replay.prepared.itemRenames
                            );
                        }
                    },
                    HISTORY_REPLAY_ORIGIN
                );
            } catch (error) {
                notRolledBack.push(documentId);
                console.error(
                    `Could not take back the ${replay.historyAction} of ${documentId}:`,
                    error
                );
            }
        }
        if (replay.nameMaps) this._restoreGlyphNameMaps(replay.nameMaps);
        let takenBackHistoryItemId: string | undefined;
        if (replay.loggedEntry) {
            const entryIndex =
                this._changeLog[replay.loggedEntryIndex] === replay.loggedEntry
                    ? replay.loggedEntryIndex
                    : this._changeLog.lastIndexOf(replay.loggedEntry);
            if (entryIndex >= 0) {
                this._removeChangeLogEntriesAt([entryIndex]);
                takenBackHistoryItemId = replay.loggedEntry.historyItemId;
            }
        }
        try {
            this._syncRemoteJsonFromYDoc(replay.prepared.replayEntries);
            // Derived drawings the replay already rewrote keep that write
            // (it is sent below); the font shows what the documents hold.
            if (replay.dependentTargets.length)
                this._syncJsonFromYDoc(replay.dependentTargets);
        } catch (error) {
            console.error(
                `Could not refresh the font after a failed ${replay.historyAction}:`,
                error
            );
        }
        if (!this._isApplyingRemote) {
            try {
                // Tag any rolled-back document packets with the abandoned
                // replay's identity so linked windows' `takeBackHistoryEntry`
                // removes them cleanly instead of leaving a non-replayable
                // synthetic `'change'` entry shadowing shared undo (CT-286).
                this._emitCanonicalLocalUpdatesSince(replay.baselines, {
                    historyAction: replay.historyAction,
                    targetHistoryItemId: replay.historyItemId,
                    ...(takenBackHistoryItemId
                        ? { historyItemId: takenBackHistoryItemId }
                        : {})
                });
            } catch (error) {
                console.error(
                    `Could not send what a failed ${replay.historyAction} wrote:`,
                    error
                );
            }
        }
        console.error(
            `${replay.historyAction} of history item ${replay.historyItemId} failed; the history did not move`,
            failure
        );
        this._announceHistoryReplayProblem({
            kind: 'failed',
            historyAction: replay.historyAction,
            historyItemId: replay.historyItemId,
            reason:
                failure instanceof Error ? failure.message : String(failure),
            documentIdsNotRolledBack: notRolledBack,
            ...(takenBackHistoryItemId ? { takenBackHistoryItemId } : {})
        });
    }
    /**
     * Take out change-log entries at `indices`. A cursor past a removed
     * entry steps back over it, so the next entry is neither skipped nor
     * sent twice. Listeners hear of it once.
     */
    private _removeChangeLogEntriesAt(indices: number[]): void {
        const sorted = [...new Set(indices)]
            .filter((index) => index >= 0 && index < this._changeLog.length)
            .sort((left, right) => right - left);
        if (!sorted.length) return;
        for (const index of sorted) {
            const [removed] = this._changeLog.splice(index, 1);
            if (removed) {
                this._changeLogApproxBytes = Math.max(
                    0,
                    this._changeLogApproxBytes -
                        getChangeLogEntryApproxBytes(removed)
                );
            }
            if (removed?.id) this._stationIdByHistoryEntryId.delete(removed.id);
            if (this._lastLocalUpdateLogIndex > index)
                this._lastLocalUpdateLogIndex -= 1;
            for (const touch of this._collaboratorTouches) {
                if (touch.seq > index) touch.seq -= 1;
            }
            for (const touch of this._collaboratorDrawingSetTouches) {
                if (touch.seq > index) touch.seq -= 1;
            }
            if (
                this._droppedCollaboratorTouchMaxSeq !== null &&
                this._droppedCollaboratorTouchMaxSeq > index
            ) {
                this._droppedCollaboratorTouchMaxSeq = Math.max(
                    0,
                    this._droppedCollaboratorTouchMaxSeq - 1
                );
            }
        }
        invalidateHistoryStateCache(this._changeLog);
        this._historyGlyphNames = null;
    }
    /**
     * Another window's undo or redo failed and was taken back there; take
     * the entries it relayed for it out of this window's change log too, so
     * every window's history matches. The author holds one control entry
     * with its own history item id (`entryHistoryItemId`); the replay's
     * packets reach this window as entries that carry the replayed item's
     * id instead (the target), one per change and document. Either id
     * matches, with the same action, target and author window; without an
     * entry id, any id does. The newest match is taken with the entries of
     * the same id and author before it, up to the author's previous other
     * entry (another undo or redo of the same target always has a redo or
     * undo between). Returns false when this window holds no such entry
     * (nothing is inferred or removed then).
     */
    takeBackHistoryEntry(takeBack: HistoryEntryTakeBack): boolean {
        // The author names ids as it holds them; this window logged the
        // relayed entries with them namespaced like every relayed entry
        // (`createChangeLogEntriesFromCollaborationMessageEnvelope`): the
        // author's own ids get its window prefix, and an id this window
        // created comes back without its prefix.
        const asLogged = (id: string): string =>
            resolveNamespacedHistoryItemId(
                id,
                takeBack.windowId,
                this.windowId
            );
        const targetHistoryItemId = asLogged(takeBack.targetHistoryItemId);
        const acceptedIds = takeBack.entryHistoryItemId
            ? new Set([
                  asLogged(takeBack.entryHistoryItemId),
                  targetHistoryItemId
              ])
            : null;
        const matches = (entry: ChangeLogEntry): boolean =>
            entry.historyAction === takeBack.historyAction &&
            entry.targetHistoryItemId === targetHistoryItemId &&
            entry.windowId === takeBack.windowId &&
            (!acceptedIds || acceptedIds.has(entry.historyItemId));
        let newest = -1;
        for (let index = this._changeLog.length - 1; index >= 0; index--) {
            if (matches(this._changeLog[index])) {
                newest = index;
                break;
            }
        }
        if (newest < 0) return false;
        const runId = this._changeLog[newest].historyItemId;
        const indices: number[] = [newest];
        for (let index = newest - 1; index >= 0; index--) {
            const entry = this._changeLog[index];
            if (entry.windowId !== takeBack.windowId) continue;
            if (
                !matches(entry) ||
                (!acceptedIds && entry.historyItemId !== runId)
            )
                break;
            indices.push(index);
        }
        this._removeChangeLogEntriesAt(indices);
        return true;
    }
    /** Apply a prepared replay in the given direction, one Yjs transaction per document. */
    private _replayHistoryEntries(
        prepared: PreparedHistoryReplay,
        direction: 'undo' | 'redo',
        committed: Array<[string, ChangeLogEntry[]]>,
        collectDeletedContent = false,
        revisionByGlyphId?: Map<string, string>
    ): void {
        const { replayEntries, itemRenames } = prepared;
        const replayTouchesCatalog =
            Boolean(revisionByGlyphId && revisionByGlyphId.size > 0) &&
            prepared.buckets.some(
                ([id]) =>
                    id === FONT_CORE_DOCUMENT_ID || id.startsWith('catalog:')
            );
        let replayGlyphCatalog:
            Record<string, { generation?: number }> | undefined;
        let replayGlyphCatalogLoaded = false;
        if (direction === 'undo')
            this._applyGlyphNameRemapsFromEntries(replayEntries, direction);
        for (const [documentId, entries] of prepared.buckets) {
            const doc = this._requireDocForId(documentId);
            assertDocumentWritable(doc, documentId, this._brokenScope);
            const keepGc = doc.gc;
            const glyphIdForDoc = glyphIdFromDocumentId(documentId);
            const stampRevision = glyphIdForDoc
                ? revisionByGlyphId?.get(glyphIdForDoc)
                : undefined;
            // Yjs GCs a transaction's deletions at cleanup when doc.gc is set.
            doc.gc = keepGc || collectDeletedContent;
            try {
                this._transactOrMarkBroken(
                    doc,
                    documentId,
                    () => {
                        const glyphRootMap = glyphIdForDoc
                            ? doc.getMap('glyph')
                            : null;
                        for (let entryIdx = 0; entryIdx < entries.length;) {
                            if (glyphRootMap && glyphIdForDoc) {
                                const first =
                                    this._extractHistoryReplayNodePositionSetOp(
                                        entries[entryIdx],
                                        direction,
                                        itemRenames,
                                        glyphIdForDoc
                                    );
                                if (first) {
                                    let runEnd = entryIdx + 1;
                                    const pairs: Array<[string, unknown]> = [
                                        [first.nodeId, first.value]
                                    ];
                                    while (runEnd < entries.length) {
                                        const next =
                                            this._extractHistoryReplayNodePositionSetOp(
                                                entries[runEnd],
                                                direction,
                                                itemRenames,
                                                glyphIdForDoc
                                            );
                                        if (
                                            !next ||
                                            next.drawingId !== first.drawingId
                                        )
                                            break;
                                        pairs.push([next.nodeId, next.value]);
                                        runEnd += 1;
                                    }
                                    if (pairs.length >= 2) {
                                        let batched = false;
                                        try {
                                            batched =
                                                setYDrawingNodePositionsBatch(
                                                    glyphRootMap,
                                                    first.drawingId,
                                                    pairs
                                                );
                                        } catch {
                                            batched = false;
                                        }
                                        if (batched) {
                                            entryIdx = runEnd;
                                            continue;
                                        }
                                    }
                                    for (let k = entryIdx; k < runEnd; k++) {
                                        this._applyHistoryReplayEntry(
                                            entries[k],
                                            direction,
                                            itemRenames
                                        );
                                    }
                                    entryIdx = runEnd;
                                    continue;
                                }
                            }
                            this._applyHistoryReplayEntry(
                                entries[entryIdx],
                                direction,
                                itemRenames
                            );
                            entryIdx += 1;
                        }
                        if (stampRevision && glyphIdForDoc) {
                            let generation =
                                this._catalogGenerationForGlyphId(
                                    glyphIdForDoc
                                );
                            if (generation == null && replayTouchesCatalog) {
                                if (!replayGlyphCatalogLoaded) {
                                    replayGlyphCatalogLoaded = true;
                                    replayGlyphCatalog = catalogFromCoreJson(
                                        this._docView() as Record<
                                            string,
                                            unknown
                                        >
                                    )?.glyphCatalog;
                                }
                                generation =
                                    replayGlyphCatalog?.[glyphIdForDoc]
                                        ?.generation;
                            }
                            this._stampGlyphRevisionInTxn(
                                doc,
                                glyphIdForDoc,
                                stampRevision,
                                generation ?? null
                            );
                        }
                    },
                    HISTORY_REPLAY_ORIGIN
                );
            } finally {
                doc.gc = keepGc;
            }
            committed.push([documentId, entries]);
        }
        if (direction === 'redo')
            this._applyGlyphNameRemapsFromEntries(replayEntries, direction);
    }
    private _extractHistoryReplayNodePositionSetOp(
        entry: ChangeLogEntry,
        direction: 'undo' | 'redo',
        itemRenames: GlyphRename[],
        expectedGlyphId: string
    ): { drawingId: string; nodeId: string; value: unknown } | null {
        if (entry.op !== 'set' || entry.path === 'font') return null;
        const replayValue = this._getHistoryReplayValue(entry, direction);
        if (replayValue === undefined) return null;
        const path = this._resolveStationPathForHistoryEntry(
            entry,
            this._toYDocPath(this._parseEntryPath(entry.path))
        );
        if (path[0] === 'glyphs' && path.length >= 2) {
            path[1] = this._liveGlyphName(String(path[1]), [
                ...normalizeGlyphRenames(entry.glyphRenames),
                ...itemRenames
            ]);
        }
        if (
            path.length === 6 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            path[4] === DRAWING_NODE_POSITIONS_KEY
        ) {
            if (this._glyphIdByName.get(String(path[1])) !== expectedGlyphId)
                return null;
            return {
                drawingId: String(path[3]),
                nodeId: String(path[5]),
                value: replayValue
            };
        }
        if (
            path.length === 4 &&
            path[0] === 'layers' &&
            path[2] === DRAWING_NODE_POSITIONS_KEY
        ) {
            return {
                drawingId: String(path[1]),
                nodeId: String(path[3]),
                value: replayValue
            };
        }
        return null;
    }
    private _applyHistoryReplayEntry(
        entry: ChangeLogEntry,
        direction: 'undo' | 'redo',
        itemRenames: GlyphRename[] = []
    ): void {
        const replayValue = this._getHistoryReplayValue(entry, direction);
        if (entry.path === 'font') {
            this._applyFontSnapshot(replayValue);
            return;
        }
        const path = this._resolveStationPathForHistoryEntry(
            entry,
            this._toYDocPath(this._parseEntryPath(entry.path))
        );
        if (path[0] === 'glyphs' && path.length >= 2) {
            path[1] = this._liveGlyphName(String(path[1]), [
                ...normalizeGlyphRenames(entry.glyphRenames),
                ...itemRenames
            ]);
        }
        if (
            path.length === 3 &&
            path[0] === 'glyphs' &&
            path[2] === 'name' &&
            typeof replayValue === 'string'
        ) {
            const glyphMap = this._glyphMapForName(String(path[1]));
            if (glyphMap instanceof Y.Map) glyphMap.set('name', replayValue);
            return;
        }
        if (this._isGlyphRootPath(path) && replayValue) {
            this._applyGlyphSnapshot(String(path[1]), replayValue);
            return;
        }
        if (
            path.length === 5 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            (RESTING_DRAWING_IDENTITY_KEYS as readonly string[]).includes(
                String(path[4])
            )
        ) {
            // A drawing never loses its id, width or station: undo and redo
            // write the value the entry recorded for that side, whatever the
            // entry's op. A replay value that would delete one is a broken
            // history entry.
            if (replayValue === null || replayValue === undefined) {
                throw new DrawingInvariantError(
                    String(path[3]),
                    `would lose ${String(path[4])} in ${direction}`,
                    `glyph ${String(path[1])}`
                );
            }
            this._setRoutedYPath(path, replayValue);
            return;
        }
        if (this._isDrawingRootPath(path)) {
            if (replayValue === null || replayValue === undefined)
                this._deleteRoutedYPath(path);
            else {
                this._applyDrawingDelta(
                    String(path[1]),
                    String(path[3]),
                    replayValue
                );
            }
            return;
        }
        const isDelete =
            (direction === 'undo' && entry.op === 'add') ||
            (direction === 'redo' && entry.op === 'remove') ||
            (entry.op === 'set' && replayValue === undefined);
        const isDrawingOffsetPath =
            path.length === 5 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            String(path[4]) === DRAWING_OFFSET_KEY;
        if (
            isDrawingOffsetPath &&
            (isDelete || replayValue === null || replayValue === undefined)
        ) {
            this._setRoutedYPath(path, 0);
            return;
        }
        if (isDelete) {
            this._deleteRoutedYPath(path);
            return;
        }
        const isInsert =
            (direction === 'undo' && entry.op === 'remove') ||
            (direction === 'redo' && entry.op === 'add');
        this._setRoutedYPath(
            path,
            replayValue,
            isInsert ? { insert: true } : undefined
        );
    }
    private _getResettleFontModel(): FontModelLike | null {
        const fontModel = window.fontManager?.currentFont?.fontModel as
            FontModelLike | undefined;
        if (!fontModel || typeof fontModel.findGlyph !== 'function')
            return null;
        if (
            typeof fontModel.rebuildAutomaticCompositesForGlyphs !==
                'function' &&
            typeof fontModel.recomputeMetricsKeys !== 'function'
        )
            return null;
        return fontModel;
    }
    private _collectOriginDrawingTargets(
        item: HistoryStackItem,
        entries: ChangeLogEntry[]
    ): WorkerReplayTarget[] {
        return normalizeWorkerReplayTargets([
            item.originatingGlyphName && item.originatingLayerId
                ? {
                      glyphName: item.originatingGlyphName,
                      layerId: item.originatingLayerId
                  }
                : null,
            ...entries.map((entry) => ({
                glyphName: deriveGlyphNameFromPath(entry.path) || '',
                layerId: deriveDrawingIdFromPath(entry.path) || ''
            }))
        ]);
    }
    private _getFontJsonDrawing(
        glyphName: string,
        drawingId: string
    ): Record<string, unknown> | null {
        const glyphs = Array.isArray(this._docView()?.glyphs)
            ? (this._docView()!.glyphs as Unsafe[])
            : [];
        const glyphJson = this._findFontJsonGlyphByName(glyphs, glyphName);
        const drawingJson = Array.isArray(glyphJson?.layers)
            ? (glyphJson.layers as Unsafe[]).find(
                  (drawing) => drawing?.id === drawingId
              )
            : null;
        if (!drawingJson || typeof drawingJson !== 'object') return null;
        return drawingJson as Record<string, unknown>;
    }
    private _resettleDerivedDrawingsAfterOriginReplay(
        item: HistoryStackItem,
        syncedTargets?: Set<string>
    ): WorkerReplayTarget[] {
        const fontModel = this._getResettleFontModel();
        const originEntries = this._getOriginHistoryEntries(item);
        const originTargets = this._collectOriginDrawingTargets(
            item,
            originEntries
        );
        if (!fontModel) return originTargets;
        if (originTargets.length)
            this._syncPatchedDrawingTargetsOnce(originTargets, syncedTargets);
        const editKinds = deriveEditKindsFromChangeLogEntries(originEntries);
        if (editKinds.size === 0 || !originTargets.length) return originTargets;
        const srcGlyphNames = new Set(
            originTargets.map((t) => t.glyphName).filter(Boolean)
        );
        if (
            srcGlyphNames.size > 0 &&
            typeof (fontModel as Unsafe).collectComponentDependentGlyphs ===
                'function' &&
            typeof (fontModel as Unsafe).collectMetricsKeyDependentGlyphs ===
                'function'
        ) {
            const compDeps: Set<string> =
                (fontModel as Unsafe).collectComponentDependentGlyphs(
                    srcGlyphNames
                ) ?? new Set<string>();
            const metricsDeps: Set<string> =
                (fontModel as Unsafe).collectMetricsKeyDependentGlyphs(
                    srcGlyphNames
                ) ?? new Set<string>();
            let hasDependent = false;
            for (const dep of compDeps) {
                if (srcGlyphNames.size > 1 || !srcGlyphNames.has(dep)) {
                    hasDependent = true;
                    break;
                }
            }
            if (!hasDependent) {
                for (const dep of metricsDeps) {
                    if (srcGlyphNames.size > 1 || !srcGlyphNames.has(dep)) {
                        hasDependent = true;
                        break;
                    }
                }
            }
            if (!hasDependent) {
                return originTargets;
            }
        }
        const sourceTarget = originTargets[0];
        const closure = computeDrawingRecompositionClosure({
            sourceTargets: originTargets,
            editKinds,
            scope: 'all',
            fontModel,
            activeDrawingId: sourceTarget?.layerId ?? item.originatingLayerId,
            sourceGlyphName:
                sourceTarget?.glyphName ?? item.originatingGlyphName,
            suppressor: this,
            onlyMutatedDependents: true
        });
        const originatingGlyphName = item.originatingGlyphName ?? null;
        const derivedTargets: WorkerReplayTarget[] = [];
        const derivedDrawingByKey = new Map<string, Record<string, unknown>>();
        const seenDerived = new Set<string>();
        const pushDerivedTarget = (
            target: WorkerReplayTarget,
            drawingJson: Record<string, unknown> | undefined
        ): void => {
            const key = `${target.glyphName}\0${target.layerId}`;
            if (seenDerived.has(key)) return;
            seenDerived.add(key);
            derivedTargets.push(target);
            if (drawingJson !== undefined)
                derivedDrawingByKey.set(key, drawingJson);
        };
        const canDirectSettle =
            getRustDocHandle(this._docView()) !== null &&
            typeof getRustDocBackend().rust_doc_drawing_merge_to_yrs ===
                'function';
        for (const target of closure.recomposeTargets) {
            if (
                originatingGlyphName &&
                target.glyphName === originatingGlyphName
            )
                continue;
            if (
                closure.mutatedGlyphNames &&
                !closure.mutatedGlyphNames.has(target.glyphName)
            )
                continue;
            if (canDirectSettle) {
                const glyph = fontModel.findGlyph?.(target.glyphName) as
                    | {
                          findDrawingById?: (id: string) => {
                              background_drawing_id?: unknown;
                              background_layer_id?: unknown;
                          } | null;
                      }
                    | null
                    | undefined;
                if (!glyph) continue;
                if (typeof glyph.findDrawingById === 'function') {
                    const fgModel = glyph.findDrawingById(target.layerId);
                    if (!fgModel) continue;
                    pushDerivedTarget(target, undefined);
                    const rawBgId =
                        fgModel.background_drawing_id ??
                        fgModel.background_layer_id;
                    const bgId = typeof rawBgId === 'string' ? rawBgId : null;
                    if (bgId && glyph.findDrawingById(bgId)) {
                        pushDerivedTarget(
                            {
                                glyphName: target.glyphName,
                                layerId: bgId
                            },
                            undefined
                        );
                    }
                    continue;
                }
            }
            const fgDrawing = this._getFontJsonDrawing(
                target.glyphName,
                target.layerId
            );
            if (!fgDrawing) continue;
            pushDerivedTarget(target, canDirectSettle ? undefined : fgDrawing);
            // Left-sidebearing metrics-key recomposition shifts a foreground
            // drawing’s paired materialized background drawing in lockstep
            // (`translateMaterializedBackgroundDrawingContentsX`), so persist
            // the paired background drawing alongside it.
            const bgId =
                typeof fgDrawing.background_layer_id === 'string'
                    ? fgDrawing.background_layer_id
                    : null;
            const bgDrawing = bgId
                ? this._getFontJsonDrawing(target.glyphName, bgId)
                : null;
            if (bgId && bgDrawing) {
                pushDerivedTarget(
                    {
                        glyphName: target.glyphName,
                        layerId: bgId
                    },
                    canDirectSettle ? undefined : bgDrawing
                );
            }
        }
        const targetsByDocumentId = new Map<
            string,
            Array<{
                target: WorkerReplayTarget;
                key: string;
                drawingJson: Record<string, unknown> | undefined;
            }>
        >();
        for (const target of derivedTargets) {
            const key = `${target.glyphName}\0${target.layerId}`;
            const documentId = this.documentIdForPath([
                'glyphs',
                target.glyphName
            ]);
            let bucket = targetsByDocumentId.get(documentId);
            if (!bucket) {
                bucket = [];
                targetsByDocumentId.set(documentId, bucket);
            }
            bucket.push({
                target,
                key,
                drawingJson: derivedDrawingByKey.get(key)
            });
        }
        for (const [documentId, bucket] of targetsByDocumentId) {
            const changedTargets = this._applySettledDrawingsForDocument(
                documentId,
                bucket.map((entry) => ({
                    glyphName: entry.target.glyphName,
                    drawingId: entry.target.layerId,
                    prefetchedDrawingJson: entry.drawingJson
                }))
            );
            for (const entry of bucket) syncedTargets?.add(entry.key);
            if (
                changedTargets.length &&
                this._historyReplaySession.kind === 'replaying'
            ) {
                for (const target of changedTargets) {
                    if (!historyItemWritesDrawing(item, target))
                        this._historyReplaySession.dependentTargets.push(
                            target
                        );
                }
            }
        }
        return normalizeWorkerReplayTargets([
            ...originTargets,
            ...derivedTargets
        ]);
    }
    private _applySettledDrawingsForDocument(
        documentId: string,
        items: Array<{
            glyphName: string;
            drawingId: string;
            prefetchedDrawingJson?: Record<string, unknown> | null;
        }>
    ): WorkerReplayTarget[] {
        const docHandle = getRustDocHandle(this._docView());
        const canDirectSettle =
            docHandle !== null &&
            typeof getRustDocBackend().rust_doc_drawing_merge_to_yrs ===
                'function';
        const directItems: Array<{
            glyphName: string;
            drawingId: string;
            yDrawingMap: Y.Map<unknown>;
        }> = [];
        const pendingDraws: Array<{
            glyphName: string;
            drawingId: string;
            delta: Record<string, unknown>;
            yDrawingJson: Record<string, unknown>;
        }> = [];
        const buildSlowPendingDraw = (
            item: {
                glyphName: string;
                drawingId: string;
                prefetchedDrawingJson?: Record<string, unknown> | null;
            },
            yDrawingMap: Y.Map<unknown>
        ): {
            glyphName: string;
            drawingId: string;
            delta: Record<string, unknown>;
            yDrawingJson: Record<string, unknown>;
        } | null => {
            const drawingJson =
                item.prefetchedDrawingJson ??
                this._getFontJsonDrawing(item.glyphName, item.drawingId);
            if (!drawingJson) return null;
            const yDrawingJson = fromYDrawing(yDrawingMap) as Record<
                string,
                unknown
            >;
            const delta = buildDrawingDiffDelta(
                drawingJson,
                yDrawingJson,
                item.drawingId,
                cloneHistoryValue
            );
            if (!delta) return null;
            return {
                glyphName: item.glyphName,
                drawingId: item.drawingId,
                delta,
                yDrawingJson
            };
        };
        for (const item of items) {
            const glyphMap = this._glyphMapForName(item.glyphName);
            const drawingsMap =
                glyphMap instanceof Y.Map ? glyphMap.get('layers') : null;
            const yDrawingMap =
                drawingsMap instanceof Y.Map
                    ? drawingsMap.get(item.drawingId)
                    : null;
            if (!(yDrawingMap instanceof Y.Map)) continue;
            if (canDirectSettle && item.prefetchedDrawingJson == null) {
                directItems.push({
                    glyphName: item.glyphName,
                    drawingId: item.drawingId,
                    yDrawingMap
                });
                continue;
            }
            const slow = buildSlowPendingDraw(item, yDrawingMap);
            if (slow) pendingDraws.push(slow);
        }
        if (!directItems.length && !pendingDraws.length) return [];
        // The JSON can differ from the stored drawing in form only; then the
        // write changes nothing, and the room must not be baselined (a
        // baselined glyph gets a revision stamp, which would go unsent).
        const doc = this._docForId(documentId);
        if (doc) assertDocumentWritable(doc, documentId, this._brokenScope);
        const baselined = this._noteHistoryReplayDocument(documentId);
        const replaySession =
            this._historyReplaySession.kind === 'replaying'
                ? this._historyReplaySession
                : null;
        const glyphIdForDoc = glyphIdFromDocumentId(documentId);
        const canStampRevision =
            !this._isApplyingRemote &&
            Boolean(glyphIdForDoc) &&
            Boolean(replaySession?.preStampedByGlyphId) &&
            !replaySession!.preStampedByGlyphId!.has(glyphIdForDoc!);
        const changedEntries: Array<{
            glyphName: string;
            drawingId: string;
            yDrawingJson?: Record<string, unknown>;
        }> = [];
        let stampedToken: { glyphId: string; revision: string } | null = null;
        const snapshotsEqual = (a: Uint8Array, b: Uint8Array): boolean => {
            if (a.byteLength !== b.byteLength) return false;
            for (let i = 0; i < a.byteLength; i++) {
                if (a[i] !== b[i]) return false;
            }
            return true;
        };
        if (doc) {
            this._transactOrMarkBroken(
                doc,
                documentId,
                () => {
                    for (const item of directItems) {
                        const directRes = settleYDrawingFromRustDoc(
                            docHandle!,
                            item.yDrawingMap,
                            item.glyphName,
                            item.drawingId,
                            Boolean(replaySession)
                        );
                        if (directRes !== null) {
                            if (directRes.changed) {
                                changedEntries.push({
                                    glyphName: item.glyphName,
                                    drawingId: item.drawingId,
                                    yDrawingJson: directRes.beforeJson
                                });
                            }
                            continue;
                        }
                        const slow = buildSlowPendingDraw(
                            item,
                            item.yDrawingMap
                        );
                        if (!slow) continue;
                        const snapBefore = doc.encodeSnapshot();
                        this._applyDrawingDelta(
                            slow.glyphName,
                            slow.drawingId,
                            slow.delta
                        );
                        const snapAfter = doc.encodeSnapshot();
                        if (!snapshotsEqual(snapBefore, snapAfter))
                            changedEntries.push(slow);
                    }
                    for (const entry of pendingDraws) {
                        const snapBefore = doc.encodeSnapshot();
                        this._applyDrawingDelta(
                            entry.glyphName,
                            entry.drawingId,
                            entry.delta
                        );
                        const snapAfter = doc.encodeSnapshot();
                        if (!snapshotsEqual(snapBefore, snapAfter))
                            changedEntries.push(entry);
                    }
                    if (
                        changedEntries.length > 0 &&
                        canStampRevision &&
                        glyphIdForDoc
                    ) {
                        const [token] = this._allocateGlyphRevisionTokens([
                            glyphIdForDoc
                        ]);
                        if (token) {
                            this._stampGlyphRevisionInTxn(
                                doc,
                                glyphIdForDoc,
                                token.revision
                            );
                            stampedToken = token;
                        }
                    }
                },
                HISTORY_REPLAY_ORIGIN
            );
        } else {
            for (const item of directItems) {
                const slow = buildSlowPendingDraw(item, item.yDrawingMap);
                if (!slow) continue;
                this._applyDrawingDelta(
                    slow.glyphName,
                    slow.drawingId,
                    slow.delta
                );
                changedEntries.push(slow);
            }
            for (const entry of pendingDraws) {
                this._applyDrawingDelta(
                    entry.glyphName,
                    entry.drawingId,
                    entry.delta
                );
                changedEntries.push(entry);
            }
        }
        if (stampedToken && replaySession?.preStampedByGlyphId) {
            replaySession.preStampedByGlyphId.set(
                (stampedToken as { glyphId: string; revision: string }).glyphId,
                (stampedToken as { glyphId: string; revision: string }).revision
            );
        }
        if (doc && changedEntries.length === 0) {
            if (baselined && replaySession)
                replaySession.baselines.delete(documentId);
            return [];
        }
        if (replaySession) {
            for (const entry of changedEntries) {
                if (entry.yDrawingJson) {
                    replaySession.dependentRollbacks.push({
                        documentId,
                        glyphName: entry.glyphName,
                        drawingId: entry.drawingId,
                        beforeJson: entry.yDrawingJson
                    });
                }
            }
        }
        return changedEntries.map((entry) => ({
            glyphName: entry.glyphName,
            layerId: entry.drawingId
        }));
    }
    private _applySettledDrawingFromFontJson(
        glyphName: string,
        drawingId: string,
        prefetchedDrawingJson?: Record<string, unknown> | null
    ): boolean {
        if (!this._glyphMapForName(glyphName)) return false;
        const documentId = this.documentIdForPath(['glyphs', glyphName]);
        return (
            this._applySettledDrawingsForDocument(documentId, [
                { glyphName, drawingId, prefetchedDrawingJson }
            ]).length > 0
        );
    }
    /**
     * Baseline a room the replay is about to write for the first time, so
     * its update is sent. True when this call added the baseline.
     */
    private _noteHistoryReplayDocument(documentId: string): boolean {
        if (this._historyReplaySession.kind !== 'replaying') return false;
        const baselines = this._historyReplaySession.baselines;
        if (baselines.has(documentId)) return false;
        if (!this._hasDocForId(documentId)) return false;
        baselines.add(documentId);
        return true;
    }
    /**
     * Name the dependent drawings an undo or redo recomposed on its log entry,
     * so their rooms carry entries (and are sent) and collaborators note the
     * change for their own undo guards.
     */
    private _noteDependentTargetsOnHistoryEntry(
        loggedEntryIndex: number,
        dependentTargets: WorkerReplayTarget[]
    ): void {
        const logged = this._changeLog[loggedEntryIndex];
        if (!logged || !dependentTargets.length) return;
        const { semanticChangeLogEntries, ...fields } = logged;
        const firstSemantic = semanticChangeLogEntries?.[0];
        const dependentCompileChangeSource =
            fields.compileChangeSource ??
            firstSemantic?.compileChangeSource ??
            null;
        const dependentCompileEditType =
            fields.compileEditType ?? firstSemantic?.compileEditType ?? null;
        const dependentEntries = normalizeWorkerReplayTargets(
            dependentTargets
        ).map((target) =>
            normalizeChangeLogEntry({
                ...fields,
                compileChangeSource: dependentCompileChangeSource,
                compileEditType: dependentCompileEditType,
                op: 'set' as ChangeOp,
                // Colon form: a glyph name may contain dots (`a.ss01`).
                path: joinPathWithGlyphSeparator([
                    'glyphs',
                    target.glyphName,
                    'layers',
                    target.layerId
                ]),
                oldValue: undefined,
                newValue: undefined,
                workerReplayTargets: [target]
            })
        );
        const prevLoggedBytes = getChangeLogEntryApproxBytes(logged);
        logged.semanticChangeLogEntries = [
            ...(semanticChangeLogEntries?.length
                ? semanticChangeLogEntries
                : [normalizeChangeLogEntry(fields)]),
            ...dependentEntries
        ].map((sub) => compactChangeLogEntryForStorage(sub));
        logged.workerReplayTargets = normalizeWorkerReplayTargets([
            ...(logged.workerReplayTargets ?? []),
            ...dependentTargets
        ]);
        changeLogEntryApproxBytesCache.delete(logged);
        const nextLoggedBytes = getChangeLogEntryApproxBytes(logged);
        this._changeLogApproxBytes = Math.max(
            0,
            this._changeLogApproxBytes - prevLoggedBytes + nextLoggedBytes
        );
        this._trimChangeLogIfNeeded();
    }
    private _getHistoryReplayValue(
        entry: ChangeLogEntry,
        direction: 'undo' | 'redo'
    ): unknown {
        return historyReplayValue(entry, direction);
    }
    private _prepareDrawingSnapshotForHistory(
        drawingId: string,
        drawingJson: unknown,
        existingDrawingJson: unknown,
        existingDrawingMap?: Y.Map<unknown> | null
    ): Record<string, unknown> {
        let prepared = this._prepareStorageValue(drawingJson) as Record<
            string,
            unknown
        >;
        if (
            existingDrawingMap instanceof Y.Map &&
            !Object.prototype.hasOwnProperty.call(prepared, 'shapes')
        ) {
            const yShapes = readDrawingGeometry(existingDrawingMap);
            if (yShapes && yShapes.length > 0)
                prepared = { ...prepared, shapes: yShapes };
        }
        return this._normalizeDrawingSnapshot(
            drawingId,
            prepared,
            existingDrawingJson
        ) as Record<string, unknown>;
    }
    private _prepareStorageValue(value: unknown): unknown {
        const stripEditorIds = (
            candidate: unknown,
            isShapeEntry = false,
            isNodeEntry = false
        ): unknown => {
            if (Array.isArray(candidate)) {
                return candidate.map((item) =>
                    stripEditorIds(item, isShapeEntry, isNodeEntry)
                );
            }
            if (!candidate || typeof candidate !== 'object') return candidate;
            const record = omitRestingDrawingRuntimeKeys(
                candidate as Record<string, unknown>
            );
            const isPathOrComponent =
                isShapeEntry &&
                (Object.prototype.hasOwnProperty.call(record, 'nodes') ||
                    Object.prototype.hasOwnProperty.call(record, 'reference'));
            const storageRecord =
                isPathOrComponent || isNodeEntry
                    ? (() => {
                          const { id: _id, ...withoutId } = record;
                          return withoutId;
                      })()
                    : { ...record };
            const comparableRecord =
                isPathOrComponent && 'nodes' in storageRecord
                    ? (normalizeValueForYDocWrite(storageRecord) as Record<
                          string,
                          unknown
                      >)
                    : storageRecord;
            return Object.fromEntries(
                Object.entries(comparableRecord).map(([key, item]) => [
                    key,
                    stripEditorIds(item, key === 'shapes', key === 'nodes')
                ])
            );
        };
        return stripEditorIds(value);
    }
    private _noteCollaboratorTouches(
        paths: string[],
        entries?: ChangeLogEntry[]
    ): void {
        const seq = this._changeLog.length;
        const drawingSetGlyphs = new Set<string>();
        const backgroundDrawingKeys = new Set<string>();
        if (entries) {
            for (const entry of entries) {
                if (!isBackgroundDrawingEntry(entry)) continue;
                const segs = historyPathSegments(String(entry.path || ''));
                if (
                    segs.length >= 4 &&
                    segs[0] === 'glyphs' &&
                    segs[2] === 'layers' &&
                    segs[3]
                )
                    backgroundDrawingKeys.add(`${segs[1]}\0${segs[3]}`);
            }
        }
        for (const path of new Set(paths)) {
            if (path) {
                const segs = historyPathSegments(path);
                const isBackground =
                    segs.length >= 4 &&
                    segs[0] === 'glyphs' &&
                    segs[2] === 'layers' &&
                    Boolean(segs[3]) &&
                    (backgroundDrawingKeys.has(`${segs[1]}\0${segs[3]}`) ||
                        this._isBackgroundDrawing(segs[1], segs[3]));
                this._collaboratorTouches.push({
                    seq,
                    path,
                    segments: segs,
                    ...(isBackground ? { isBackground: true } : undefined)
                });
                if (!entries) {
                    const glyphName = drawingSetChangeGlyphName(path);
                    if (glyphName && !(segs.length === 4 && isBackground))
                        drawingSetGlyphs.add(glyphName);
                }
            }
        }
        if (entries) {
            for (const entry of entries) {
                if (isBackgroundDrawingEntry(entry)) continue;
                const glyphName = entryChangesDrawingSet(entry);
                if (!glyphName) continue;
                const segs = historyPathSegments(String(entry.path || ''));
                if (
                    segs.length === 4 &&
                    segs[3] &&
                    (backgroundDrawingKeys.has(`${segs[1]}\0${segs[3]}`) ||
                        this._isBackgroundDrawing(segs[1], segs[3]))
                )
                    continue;
                drawingSetGlyphs.add(glyphName);
            }
        }
        for (const glyphName of drawingSetGlyphs) {
            this._collaboratorDrawingSetTouches.push({
                seq,
                glyphName
            });
        }
        const trimTouchLog = (list: Array<{ seq: number }>) => {
            if (list.length <= MAX_COLLABORATOR_TOUCHES) return;
            const dropped = list.splice(
                0,
                list.length - MAX_COLLABORATOR_TOUCHES
            );
            for (const touch of dropped) {
                this._droppedCollaboratorTouchMaxSeq =
                    this._droppedCollaboratorTouchMaxSeq === null
                        ? touch.seq
                        : Math.max(
                              this._droppedCollaboratorTouchMaxSeq,
                              touch.seq
                          );
            }
        };
        trimTouchLog(this._collaboratorTouches);
        trimTouchLog(this._collaboratorDrawingSetTouches);
    }
    private _isBackgroundDrawing(
        glyphName: string,
        drawingId: string,
        item?: HistoryStackItem
    ): boolean {
        if (item) {
            for (const entry of item.entries) {
                const segs = historyPathSegments(String(entry.path || ''));
                if (
                    segs.length === 4 &&
                    segs[0] === 'glyphs' &&
                    segs[1] === glyphName &&
                    segs[2] === 'layers' &&
                    segs[3] === drawingId &&
                    isBackgroundDrawingEntry(entry)
                )
                    return true;
            }
        }
        const glyphId = this._glyphIdByName.get(glyphName);
        const shard = glyphId ? this._glyphShards.get(glyphId) : undefined;
        if (shard?.kind === 'live') {
            const glyphMap = shard.doc.getMap('glyph');
            const drawingsMap =
                glyphMap instanceof Y.Map ? glyphMap.get('layers') : null;
            const drawingMap =
                drawingsMap instanceof Y.Map
                    ? drawingsMap.get(drawingId)
                    : null;
            if (drawingMap instanceof Y.Map)
                return drawingMap.get('is_background') === true;
        }
        // For dormant shards (avoid waking LRU-parked Y.Docs on canUndo/canRedo
        // or touch checks) or a background drawing a collaborator deleted,
        // `_fontJson` still holds the drawing snapshot with `is_background`.
        const preSyncDrawing = this._getFontJsonDrawing(glyphName, drawingId);
        return preSyncDrawing?.is_background === true;
    }
    private _isEntryOnBackgroundDrawing(
        entry: ChangeLogEntry,
        item: HistoryStackItem
    ): boolean {
        if (isBackgroundDrawingEntry(entry)) return true;
        const segs = historyPathSegments(String(entry.path || ''));
        if (
            segs.length >= 4 &&
            segs[0] === 'glyphs' &&
            segs[2] === 'layers' &&
            segs[1] &&
            segs[3]
        )
            return this._isBackgroundDrawing(segs[1], segs[3], item);
        return false;
    }
    private _interpolatingConflictGlyphSets(
        item: HistoryStackItem,
        entries: ChangeLogEntry[] = item.entries
    ): {
        structurallyChangedGlyphs: Set<string>;
        drawingSetChangedGlyphs: Set<string>;
    } {
        const interpolatingEntries = entries.filter(
            (entry) => !this._isEntryOnBackgroundDrawing(entry, item)
        );
        const structurallyChangedGlyphs = new Set(
            interpolatingEntries
                .filter(historyEntryChangesInterpolationStructure)
                .map((entry) => historyPathSegments(String(entry.path))[1])
        );
        const drawingSetChangedGlyphs = new Set(
            interpolatingEntries
                .map((entry) => entryChangesDrawingSet(entry))
                .filter((name): name is string => Boolean(name))
        );
        return { structurallyChangedGlyphs, drawingSetChangedGlyphs };
    }
    private _historyItemOverlapsLaterCollaboratorEdit(
        item: HistoryStackItem
    ): boolean {
        if (
            this._droppedCollaboratorTouchMaxSeq !== null &&
            this._droppedCollaboratorTouchMaxSeq > item.transitionSeq
        )
            return true;
        if (
            !this._collaboratorTouches.length &&
            !this._collaboratorDrawingSetTouches.length
        )
            return false;
        const maxTouchSeq = Math.max(
            this._collaboratorTouches.length
                ? this._collaboratorTouches[
                      this._collaboratorTouches.length - 1
                  ].seq
                : -1,
            this._collaboratorDrawingSetTouches.length
                ? this._collaboratorDrawingSetTouches[
                      this._collaboratorDrawingSetTouches.length - 1
                  ].seq
                : -1
        );
        if (maxTouchSeq > this._changeLog.length) {
            console.warn(
                'Collaborator touch sequence exceeded change-log length; refusing undo/redo overlap check fail-closed'
            );
            return true;
        }
        const eligibleEntries = this._eligibleHistoryEntriesForReplay(item);
        const matchesPath = createHistoryPathOverlapMatcher(
            eligibleEntries.flatMap(conflictTouchPathsForEntry)
        );
        for (let i = this._collaboratorTouches.length - 1; i >= 0; i -= 1) {
            const touch = this._collaboratorTouches[i];
            if (touch.seq <= item.transitionSeq) break;
            const touchSegs = (touch.segments ??= historyPathSegments(
                touch.path
            ));
            if (matchesPath(touch.path, touchSegs)) return true;
        }
        // A drawing a collaborator added, removed or replaced later was made
        // to match this glyph’s drawings as they were then. Replaying a
        // structural edit of the other drawings would change them but not
        // it, and the glyph would no longer interpolate. Background drawings
        // never interpolate, so entries on a background drawing (including
        // contour/shape sub-paths like `layers.<bgId>.shapes.0`) are excluded.
        const { structurallyChangedGlyphs, drawingSetChangedGlyphs } =
            this._interpolatingConflictGlyphSets(item, eligibleEntries);
        if (structurallyChangedGlyphs.size > 0) {
            for (
                let i = this._collaboratorDrawingSetTouches.length - 1;
                i >= 0;
                i -= 1
            ) {
                const touch = this._collaboratorDrawingSetTouches[i];
                if (touch.seq <= item.transitionSeq) break;
                if (structurallyChangedGlyphs.has(touch.glyphName)) return true;
            }
        }
        // Symmetric guard: if this item added or removed an interpolating
        // drawing of a glyph (e.g. a free or variation drawing) and a
        // collaborator later edited drawings of that same glyph, replaying the
        // drawing-set change would resurrect a stale pre-edit topology and
        // break interpolation. Background drawings do not interpolate, so they
        // are excluded here (direct edits to the same background drawing or
        // `background_layer_id` are already guarded by `historyPathsOverlap`).
        if (drawingSetChangedGlyphs.size > 0) {
            for (let i = this._collaboratorTouches.length - 1; i >= 0; i -= 1) {
                const touch = this._collaboratorTouches[i];
                if (touch.seq <= item.transitionSeq) break;
                const segs = (touch.segments ??= historyPathSegments(
                    touch.path
                ));
                if (!isDrawingPathInGlyphSet(segs, drawingSetChangedGlyphs))
                    continue;
                if (
                    touch.isBackground ||
                    (segs.length >= 4 &&
                        segs[3] &&
                        this._isBackgroundDrawing(segs[1], segs[3]))
                )
                    continue;
                return true;
            }
        }
        return false;
    }
    /**
     * Multi-surface undo/redo may skip disjoint edits on other surfaces, but
     * must never jump over a newer active own edit whose touched paths overlap
     * `item` (e.g. a `'feature'`-surface edit to `features.features.0.1.code`
     * sitting above a `'canvas'`-surface whole-`features` edit) or whose
     * interpolating drawing-set / structural edits conflict on the same glyph.
     */
    /** Entries of `item` that participate in replay / overlap checks (PM-256). */
    private _eligibleHistoryEntriesForReplay(
        item: HistoryStackItem
    ): ChangeLogEntry[] {
        const resettleDerivedDrawings =
            shouldResettleDerivedDrawingsOnHistoryReplay(
                item,
                !!this._getResettleFontModel()
            );
        if (!resettleDerivedDrawings) return item.entries;
        return item.entries.filter(
            (entry) =>
                !isDerivedDrawingChangePath(
                    entry.path,
                    item.originatingGlyphName
                )
        );
    }
    private _historyItemOverlapsLaterActiveOwnItem(
        item: HistoryStackItem,
        direction: 'undo' | 'redo'
    ): boolean {
        const eligibleEntries = this._eligibleHistoryEntriesForReplay(item);
        const paths = eligibleEntries.flatMap(conflictTouchPathsForEntry);
        if (!paths.length) return false;
        const { structurallyChangedGlyphs, drawingSetChangedGlyphs } =
            this._interpolatingConflictGlyphSets(item, eligibleEntries);
        // On undo, any active edit applied/redone after `item` sits above
        // it. On redo, any active edit created after `item` (whether brand
        // new or redone out of order) sits above it — AND any earlier edit
        // whose active state flipped since `item` was created (e.g. an earlier
        // `#feature` edit that was undone after a canvas-surface `Edit features`
        // snapshot was undone) invalidates `item`’s captured `replayNewValue`.
        const laterActiveItems = getActiveHistoryItemsAfterReadOnly(
            this._changeLog,
            direction === 'undo' ? item.transitionSeq : item.createdSeq,
            direction === 'undo' ? 'transitionSeq' : 'createdSeq',
            item.id
        );
        const changedEarlierItems =
            direction === 'redo'
                ? getEarlierHistoryItemsWithChangedStateSinceReadOnly(
                      this._changeLog,
                      item.createdSeq,
                      item.id
                  )
                : [];
        const conflictingCandidates = changedEarlierItems.length
            ? [...laterActiveItems, ...changedEarlierItems]
            : laterActiveItems;
        if (!conflictingCandidates.length) return false;
        const matchesPath = createHistoryPathOverlapMatcher(paths);
        for (const other of conflictingCandidates) {
            if (other.touchedPaths?.length) {
                for (const touchedPath of other.touchedPaths) {
                    if (touchedPath && matchesPath(touchedPath)) return true;
                }
                for (const otherEntry of other.entries) {
                    const needsExpansion =
                        otherEntry.op === 'add' ||
                        otherEntry.op === 'remove' ||
                        Boolean(otherEntry.glyphRenames?.length) ||
                        (typeof otherEntry.path === 'string' &&
                            (otherEntry.path.endsWith(':name') ||
                                otherEntry.path.endsWith('.name')));
                    if (!needsExpansion) continue;
                    for (const otherPath of conflictTouchPathsForEntry(
                        otherEntry
                    )) {
                        if (matchesPath(otherPath)) return true;
                    }
                }
            } else {
                for (const otherEntry of other.entries) {
                    for (const otherPath of conflictTouchPathsForEntry(
                        otherEntry
                    )) {
                        if (matchesPath(otherPath)) return true;
                    }
                }
            }
            if (
                structurallyChangedGlyphs.size > 0 &&
                other.entries.some((otherEntry) => {
                    if (this._isEntryOnBackgroundDrawing(otherEntry, other))
                        return false;
                    const glyphName = entryChangesDrawingSet(otherEntry);
                    return Boolean(
                        glyphName && structurallyChangedGlyphs.has(glyphName)
                    );
                })
            )
                return true;
            if (
                drawingSetChangedGlyphs.size > 0 &&
                other.entries.some((otherEntry) => {
                    if (this._isEntryOnBackgroundDrawing(otherEntry, other))
                        return false;
                    return isDrawingPathInGlyphSet(
                        historyPathSegments(String(otherEntry.path || '')),
                        drawingSetChangedGlyphs
                    );
                })
            )
                return true;
        }
        return false;
    }
    private _canReplayHistoryItem(
        item: HistoryStackItem,
        direction: 'undo' | 'redo'
    ): boolean {
        const entries = this._eligibleHistoryEntriesForReplay(item).filter(
            isReplayableHistoryEntry
        );
        if (!entries.length) return false;
        return entries.every((entry) => {
            const replayValue = this._getHistoryReplayValue(entry, direction);
            // 'add' on undo and 'remove' on redo delete the path; undo of a
            // newly created property (no old value) deletes it too.
            const deletesPath =
                (entry.op === 'add' && direction === 'undo') ||
                (entry.op === 'remove' && direction === 'redo') ||
                (entry.op === 'set' && replayValue === undefined);
            if (deletesPath) return true;
            const path = this._toYDocPath(this._parseEntryPath(entry.path));
            if (this._isDrawingRootPath(path) && replayValue == null)
                return true;
            if (replayValue === undefined) return false;
            if (this._isGlyphRootPath(path) || this._isDrawingRootPath(path))
                return !!replayValue && typeof replayValue === 'object';
            return true;
        });
    }
    private _isGlyphRootPath(path: (string | number)[]): boolean {
        return path.length === 2 && path[0] === 'glyphs' && !!path[1];
    }
    private _isDrawingRootPath(path: (string | number)[]): boolean {
        return (
            path.length === 4 &&
            path[0] === 'glyphs' &&
            path[2] === 'layers' &&
            typeof path[1] === 'string' &&
            typeof path[3] === 'string'
        );
    }
    /** Glyph names in current font JSON array order (model / `_fontJson`). */
    private _glyphNamesFromFontJson(): string[] {
        const docView = this._docView();
        if (!docView) return [];
        const handle = getRustDocHandle(docView);
        if (handle !== null) {
            const backend = getRustDocBackend();
            if (typeof backend.doc_glyph_names_json === 'function') {
                const raw = backend.doc_glyph_names_json(handle);
                if (typeof raw === 'string') {
                    const parsed = JSON.parse(raw);
                    if (Array.isArray(parsed)) {
                        return parsed
                            .map((name) =>
                                typeof name === 'string' ? name.trim() : ''
                            )
                            .filter((name) => name.length > 0);
                    }
                }
            }
        }
        const glyphs = (docView as Record<string, unknown>).glyphs;
        if (!Array.isArray(glyphs)) return [];
        return glyphs
            .map((glyph) =>
                glyph && typeof glyph === 'object'
                    ? String(
                          (glyph as Record<string, unknown>).name || ''
                      ).trim()
                    : ''
            )
            .filter((name) => name.length > 0);
    }
    /**
     * Give an added glyph its own glyphOrder entry. Its name can still be
     * listed for a glyph deleted elsewhere, whose delete has not reached
     * this window's order yet; when that delete's removal of the old entry
     * arrives, it must not take the new glyph's name with it. That removal
     * can also land between recording the add and applying it (a cloud
     * commit waits for its WAL write), after the add found the name listed
     * and queued no glyphOrder change; then the name goes back in at the
     * glyph's place in the model.
     */
    private _renewGlyphOrderEntry(glyphName: string): boolean {
        const glyphOrder = this.fontMap.get('glyphOrder');
        if (!(glyphOrder instanceof Y.Array)) return false;
        const names = glyphOrder.toArray().map(String);
        const index = names.indexOf(glyphName);
        if (index >= 0) {
            glyphOrder.delete(index, 1);
            glyphOrder.insert(index, [glyphName]);
            return true;
        }
        const modelOrder = this._glyphNamesFromFontJson();
        const modelIndex = modelOrder.indexOf(glyphName);
        if (modelIndex < 0) return false;
        let insertAt = names.length;
        for (let before = modelIndex - 1; before >= 0; before -= 1) {
            const at = names.indexOf(modelOrder[before]);
            if (at >= 0) {
                insertAt = at + 1;
                break;
            }
        }
        glyphOrder.insert(insertAt, [glyphName]);
        return true;
    }
    private _readYGlyphOrderNames(): string[] {
        const glyphOrder = this.fontMap.get('glyphOrder');
        if (glyphOrder instanceof Y.Array)
            return glyphOrder.toArray().map(String);
        return [];
    }
    /**
     * When the model array already reflects an add/remove, emit a `glyphOrder`
     * set so Yjs order matches insert position (not map-append order).
     */
    private _createModelGlyphOrderSyncOperation(
        glyphName: string,
        mode: 'add' | 'remove'
    ): TransactionBufferedOperation | null {
        const modelOrder = this._glyphNamesFromFontJson();
        const nameInModel = modelOrder.includes(glyphName);
        if (mode === 'add' && !nameInModel) return null;
        if (mode === 'remove' && nameInModel) return null;
        const oldOrder = this._readYGlyphOrderNames();
        let nextOrder: string[];
        if (this._sparseSession && oldOrder.length > 0) {
            if (mode === 'remove')
                nextOrder = oldOrder.filter((name) => name !== glyphName);
            else if (oldOrder.includes(glyphName)) return null;
            else {
                nextOrder = [...oldOrder];
                const modelIndex = modelOrder.indexOf(glyphName);
                const prevName =
                    modelIndex > 0 ? modelOrder[modelIndex - 1] : null;
                const prevIndex = prevName ? nextOrder.indexOf(prevName) : -1;
                if (prevIndex >= 0)
                    nextOrder.splice(prevIndex + 1, 0, glyphName);
                else nextOrder.push(glyphName);
            }
        } else nextOrder = modelOrder;
        if (
            oldOrder.length === nextOrder.length &&
            oldOrder.every((name, index) => name === nextOrder[index])
        )
            return null;
        return {
            op: 'set',
            path: ['glyphOrder'],
            oldValue: oldOrder,
            newValue: [...nextOrder]
        };
    }
    private _createGlyphOrderRemoveOperation(
        glyphName: string
    ): TransactionBufferedOperation | null {
        const oldOrder = this._readYGlyphOrderNames();
        const nextOrder = oldOrder.filter((name) => name !== glyphName);
        if (nextOrder.length === oldOrder.length) return null;
        return {
            op: 'set',
            path: ['glyphOrder'],
            oldValue: oldOrder,
            newValue: nextOrder
        };
    }
    /**
     * Replace a Y.Array's contents without replacing the array object itself.
     * This keeps the shared container identity stable across windows.
     *
     * Uses LCS-based minimal diff (diffYArray) instead of full teardown
     * to produce smaller Yjs deltas for length-changing edits to
     * features.features, kern-group lists, and codepoints.
     */
    /**
     * Replace one Y.Map entry while preserving nested Y.Map/YArray objects
     * when the incoming value has the same container shape.
     */
    private _replaceYMapEntry(
        targetMap: Y.Map<unknown>,
        key: string,
        nextValue: unknown
    ): void {
        const currentValue = targetMap.get(key);
        const currentJsonValue =
            currentValue instanceof Y.Map || currentValue instanceof Y.Array
                ? fromYType(currentValue)
                : currentValue;
        if (this._isDeepEqual(currentJsonValue, nextValue)) return;
        if (Array.isArray(nextValue)) {
            if (currentValue instanceof Y.Array)
                diffYArray(currentValue, nextValue);
            else targetMap.set(key, toYType(nextValue));
            return;
        }
        if (
            nextValue &&
            typeof nextValue === 'object' &&
            !Array.isArray(nextValue)
        ) {
            const nextRecord = nextValue as Record<string, unknown>;
            if (currentValue instanceof Y.Map)
                replaceYMapContents(currentValue, nextRecord);
            else {
                const nestedMap = new Y.Map<unknown>();
                targetMap.set(key, nestedMap);
                replaceYMapContents(nestedMap, nextRecord);
            }
            return;
        }
        targetMap.set(key, nextValue);
    }
    private _replaceDrawingMapContents(
        drawingMap: Y.Map<unknown>,
        nextRecord: Record<string, unknown>
    ): void {
        const existingRecord = {
            is_background: drawingMap.get('is_background') === true
        };
        const sanitizedRecord = toRestingDrawingJson(nextRecord, {
            existing: existingRecord,
            mode: 'replace',
            context: 'Y.Doc write'
        });
        this._assertDrawingInvariants(
            typeof sanitizedRecord.id === 'string' ? sanitizedRecord.id : '',
            sanitizedRecord,
            'Y.Doc write'
        );
        const nextKeys = new Set(Object.keys(sanitizedRecord));
        const indexedStorageKeysToKeep = new Set<string>();
        for (const key of nextKeys) {
            const mapping = INDEXED_MAP_KEYS[key];
            if (mapping) {
                indexedStorageKeysToKeep.add(mapping.byId);
                indexedStorageKeysToKeep.add(mapping.order);
            }
        }
        drawingMap.forEach((_value: unknown, key: string) => {
            if (
                nextKeys.has(key) ||
                indexedStorageKeysToKeep.has(key) ||
                YMAP_INFRASTRUCTURE_KEYS.has(key) ||
                key === 'shapes' ||
                (RESTING_DRAWING_IDENTITY_KEYS as readonly string[]).includes(
                    key
                )
            )
                return;
            if (key === DRAWING_FORMAT_SPECIFIC_KEY) {
                // Emptied, never deleted: the map is created with the
                // drawing so collaborators share it.
                writeDrawingFormatSpecific(drawingMap, undefined);
                return;
            }
            if (key === DRAWING_OFFSET_KEY) {
                const currentOffset = drawingMap.get(DRAWING_OFFSET_KEY);
                if (currentOffset !== 0 || Object.is(currentOffset, -0)) {
                    drawingMap.set(DRAWING_OFFSET_KEY, 0);
                }
                return;
            }
            drawingMap.delete(key);
        });
        for (const runtimeKey of RESTING_DRAWING_RUNTIME_KEYS)
            drawingMap.delete(runtimeKey);
        for (const [key, value] of Object.entries(sanitizedRecord)) {
            if (key === DRAWING_OFFSET_KEY) {
                const offsetValue =
                    typeof value === 'number' && Number.isFinite(value)
                        ? value === 0
                            ? 0
                            : value
                        : 0;
                this._replaceYMapEntry(drawingMap, key, offsetValue);
                continue;
            }
            if (key === 'shapes' && Array.isArray(value)) {
                writeDrawingGeometry(
                    drawingMap,
                    value,
                    toYType,
                    replaceYMapContents
                );
                continue;
            }
            if (key === DRAWING_FORMAT_SPECIFIC_KEY) {
                writeDrawingFormatSpecific(drawingMap, value);
                continue;
            }
            const mapping = INDEXED_MAP_KEYS[key];
            if (mapping) {
                drawingMap.delete(key);
                if (Array.isArray(value)) {
                    applyIndexedMapArrayToYMap(drawingMap, key, value);
                    continue;
                }
                if (
                    (key === 'anchors' || key === 'guides') &&
                    (value === null || value === undefined)
                ) {
                    // The keyed maps are created with the drawing and never
                    // deleted: a map created again later races a
                    // collaborator's. Only the entries go.
                    applyIndexedMapArrayToYMap(drawingMap, key, []);
                    continue;
                }
                throw new DrawingInvariantError(
                    typeof sanitizedRecord.id === 'string'
                        ? sanitizedRecord.id
                        : '',
                    `has ${key} that are not a list`,
                    'Y.Doc write'
                );
            }
            this._replaceYMapEntry(drawingMap, key, value);
        }
        // Both callers write a whole drawing (the model's drawing, or a
        // snapshot normalized over the stored one), and Babelfont leaves an
        // empty list out: a drawing without anchors or guides has none. The
        // keyed maps stay, emptied, like an explicit empty list.
        for (const key of ['anchors', 'guides'] as const) {
            if (!Object.prototype.hasOwnProperty.call(sanitizedRecord, key))
                applyIndexedMapArrayToYMap(drawingMap, key, []);
        }
        const storedOffset = drawingMap.get(DRAWING_OFFSET_KEY);
        if (storedOffset === undefined || Object.is(storedOffset, -0)) {
            drawingMap.set(DRAWING_OFFSET_KEY, 0);
        }
    }
    private _applyGlyphSnapshot(
        glyphName: string,
        glyphSnapshot: unknown
    ): void {
        if (!glyphSnapshot || typeof glyphSnapshot !== 'object') {
            this._removeGlyphDoc(glyphName);
            return;
        }
        const glyphRecord = glyphSnapshot as Record<string, unknown>;
        const glyphId = ensureImmutableGlyphId(glyphRecord);
        const existedBefore = this._glyphShards.has(glyphId);
        const previousOwnerId = this._glyphIdByName.get(glyphName);
        this._ensureGlyphDoc(glyphId, glyphName);
        const createdGlyphDoc =
            !existedBefore && this._glyphShards.has(glyphId);
        try {
            const glyphMap = this._glyphMapForName(glyphName);
            if (!(glyphMap instanceof Y.Map)) {
                throw new Error(
                    `[PatchSyncEngine] Refusing the snapshot of glyph ${glyphName}: its document has no glyph map`
                );
            }
            const existingFromYDoc =
                glyphMap.size > 0 ? fromYType(glyphMap) : undefined;
            const glyphJson = this._normalizeGlyphSnapshot(
                glyphSnapshot,
                existingFromYDoc,
                { cloneExisting: false }
            ) as Record<string, unknown>;
            // Every glyph writer stores a category (Rust always serializes it,
            // and glyphs created in the editor get one). A snapshot is merged
            // over the stored glyph above, so a glyph that still has none lost
            // it; it is refused, never filled in.
            if (typeof glyphJson.category !== 'string' || !glyphJson.category) {
                throw new Error(
                    `[PatchSyncEngine] Refusing the snapshot of glyph ${glyphName}: it has no category`
                );
            }
            // A glyph this snapshot creates — or resurrects after a concurrent
            // delete + remote metadata write (e.g. rename) left scalar keys
            // without a drawings map — gets its drawings map now, in the same
            // transaction as its fields, so its first packet is whole.
            if (glyphMap.size === 0 || glyphMap.get('layers') === undefined)
                createGlyphDrawingsMap(glyphMap);
            const layersAlreadyNormalized =
                Object.prototype.hasOwnProperty.call(glyphRecord, 'layers');
            for (const [gk, gv] of Object.entries(glyphJson)) {
                if (gk === 'layers' && Array.isArray(gv)) {
                    // Created with the glyph; any other state is refused.
                    const drawingsMap = ensureGlyphDrawingsMap(glyphMap);
                    const nextDrawingIds = new Set<string>();
                    // Every drawing is normalized and checked before any map is
                    // written, so a bad one leaves the glyph as it was.
                    const normalizedDrawings = (
                        gv as Record<string, unknown>[]
                    ).map((drawingJson) => {
                        const drawingId =
                            typeof drawingJson.id === 'string'
                                ? drawingJson.id
                                : '';
                        if (!drawingId) {
                            throw new DrawingInvariantError(
                                '',
                                'has no id',
                                `glyph snapshot ${glyphName}`
                            );
                        }
                        const existing = drawingsMap.get(drawingId);
                        const existingYMap =
                            existing instanceof Y.Map ? existing : undefined;
                        return {
                            drawingId,
                            existing: existingYMap,
                            json: (layersAlreadyNormalized
                                ? drawingJson
                                : this._normalizeDrawingSnapshot(
                                      drawingId,
                                      drawingJson,
                                      existingYMap
                                          ? fromYType(existingYMap)
                                          : undefined,
                                      true,
                                      true,
                                      false,
                                      true
                                  )) as Record<string, unknown>
                        };
                    });
                    for (const {
                        drawingId,
                        existing,
                        json
                    } of normalizedDrawings) {
                        nextDrawingIds.add(drawingId);
                        if (existing) {
                            // Patch the existing drawing in place so the
                            // snapshot produces minimal Yjs deltas.
                            this._replaceDrawingMapContents(existing, json);
                            continue;
                        }
                        // A new drawing is built whole while detached, then
                        // inserted, so it never exists half-written.
                        drawingsMap.set(drawingId, drawingToYMap(json));
                    }
                    // Remove drawings that are no longer in the snapshot
                    drawingsMap.forEach((_value: unknown, key: string) => {
                        if (!nextDrawingIds.has(key)) drawingsMap.delete(key);
                    });
                    setYPath(
                        glyphMap,
                        ['layerOrder'],
                        Array.from(nextDrawingIds)
                    );
                    continue;
                }
                if (gk === 'codepoints' && Array.isArray(gv)) {
                    // Keep codepoints stored as a CRDT membership Y.Map rather
                    // than replacing it with a Y.Array via _replaceYMapEntry.
                    setYPath(glyphMap, ['codepoints'], gv);
                    continue;
                }
                this._replaceYMapEntry(glyphMap, gk, gv);
            }
            // Remove glyph-level keys no longer in the snapshot. The drawings
            // map and its order are created once, with the glyph, and never
            // deleted: a snapshot without `layers` leaves the drawings alone.
            const glyphKeys = new Set(Object.keys(glyphJson));
            glyphKeys.add('layers');
            glyphKeys.add('layerOrder');
            glyphKeys.add(GLYPH_FORMAT_VERSION_KEY);
            glyphMap.forEach((_value: unknown, key: string) => {
                if (!glyphKeys.has(key)) glyphMap.delete(key);
            });
        } catch (error) {
            if (createdGlyphDoc) {
                this._rollbackCreatedGlyphDoc(
                    glyphId,
                    glyphName,
                    previousOwnerId
                );
            }
            throw error;
        }
    }
    private _applyFontSnapshot(fontSnapshot: unknown): void {
        if (!isPlainRecord(fontSnapshot)) return;
        const normalizedSnapshot = this._normalizeFontSnapshot(
            fontSnapshot,
            this._docView()
        ) as Record<string, unknown>;
        const nextGlyphs = this._coerceFontGlyphSnapshots(
            normalizedSnapshot.glyphs
        );
        const nextGlyphNames = new Set<string>();
        for (const glyph of nextGlyphs) {
            const glyphName =
                glyph && typeof glyph === 'object'
                    ? String((glyph as Record<string, unknown>).name || '')
                    : '';
            if (!glyphName) continue;
            nextGlyphNames.add(glyphName);
            this._applyGlyphSnapshot(glyphName, glyph);
        }
        const knownNames = new Set(this._glyphIdByName.keys());
        for (const glyphName of knownNames) {
            if (!nextGlyphNames.has(glyphName)) this._removeGlyphDoc(glyphName);
        }
        setYPath(this.fontMap, ['glyphOrder'], [...nextGlyphNames]);
        const nextKeys = new Set(Object.keys(normalizedSnapshot));
        for (const [key, value] of Object.entries(normalizedSnapshot)) {
            if (key === 'glyphs' || key === 'glyphOrder') continue;
            if (this._layoutSetPath([key], value)) continue;
            if (
                (key === 'first_kern_groups' || key === 'second_kern_groups') &&
                isPlainRecord(value)
            ) {
                // Keep kerning groups stored as nested CRDT membership Y.Maps.
                setYPath(this.fontMap, [key], value);
                continue;
            }
            this._replaceYMapEntry(this.fontMap, key, value);
        }
        this.fontMap.forEach((_value: unknown, key: string) => {
            if (
                key !== 'glyphs' &&
                key !== 'glyphOrder' &&
                key !== GLYPH_REVISIONS_KEY &&
                key !== CORE_GLYPH_CATALOG_KEY &&
                key !== CORE_CODEPOINT_INDEX_KEY &&
                key !== LAYOUT_MAP_KEY &&
                key !== FONT_DEPS_ENTRY_PATH &&
                !nextKeys.has(key)
            )
                this.fontMap.delete(key);
        });
        if (this.roomLayout && !nextKeys.has('features'))
            this._layoutDeletePath(['features']);
    }
    private _snapshotStations(): ReadonlyArray<StationNameRecord> | undefined {
        const masters = (this._docView() as Unsafe)?.masters;
        return Array.isArray(masters)
            ? (masters as ReadonlyArray<StationNameRecord>)
            : undefined;
    }
    private _normalizeFontSnapshot(
        fontSnapshot: unknown,
        existingFontSnapshot?: unknown
    ): unknown {
        return normalizeFontSnapshot(
            fontSnapshot,
            existingFontSnapshot,
            this._snapshotStations()
        );
    }
    private _indexSnapshotsByKey(
        items: Array<Record<string, unknown>>,
        keyField: string
    ): Map<string, Record<string, unknown>> {
        return indexSnapshotsByKey(items, keyField);
    }
    private _coerceFontGlyphSnapshots(
        glyphsSnapshot: unknown
    ): Array<Record<string, unknown>> {
        return coerceFontGlyphSnapshots(glyphsSnapshot);
    }
    private _normalizeGlyphSnapshot(
        glyphSnapshot: unknown,
        existingGlyphSnapshot?: unknown,
        options?: {
            strictDrawings?: boolean;
            ignoreExisting?: boolean;
            cloneIncoming?: boolean;
            cloneExisting?: boolean;
        }
    ): unknown {
        return normalizeGlyphSnapshot(glyphSnapshot, existingGlyphSnapshot, {
            ...options,
            stations: this._snapshotStations()
        });
    }
    private _coerceGlyphDrawingSnapshots(
        drawingsSnapshot: unknown
    ): Array<Record<string, unknown>> {
        return coerceGlyphDrawingSnapshots(drawingsSnapshot);
    }
    private _canonicalizeFullStateRawFontJson(): void {
        const fontJson = this._docView() as Unsafe;
        if (!isPlainRecord(fontJson)) return;
        const rustDocHandle = getRustDocHandle(fontJson);
        const isRustDoc = rustDocHandle !== null;
        if (isRustDoc) {
            const backend = getRustDocBackend();
            if (typeof backend.doc_canonicalize_drawings === 'function') {
                backend.doc_canonicalize_drawings(rustDocHandle);
                return;
            }
        }
        const stationNameById = new Map<string, string>();
        const stations = Array.isArray(fontJson.masters)
            ? (fontJson.masters as Unsafe[])
            : [];
        for (const station of stations) {
            if (!isPlainRecord(station)) continue;
            const stationId =
                typeof station.id === 'string' && station.id.length
                    ? station.id
                    : '';
            const stationName =
                typeof station.name === 'string'
                    ? station.name
                    : station.name &&
                        typeof station.name === 'object' &&
                        typeof (station.name as Record<string, unknown>)
                            .dflt === 'string'
                      ? String(
                            (station.name as Record<string, unknown>).dflt || ''
                        )
                      : '';
            if (stationId && stationName)
                stationNameById.set(stationId, stationName);
        }
        const glyphs = Array.isArray(fontJson.glyphs)
            ? (fontJson.glyphs as Unsafe[])
            : [];
        for (const glyph of glyphs) {
            if (!isPlainRecord(glyph)) continue;
            const drawings = Array.isArray(glyph.layers)
                ? (glyph.layers as Unsafe[])
                : [];
            for (const drawing of drawings) {
                if (!isPlainRecord(drawing)) continue;
                if (!isRustDoc) {
                    if ('height' in drawing && drawing.height === undefined)
                        delete drawing.height;
                    if (
                        'vertWidth' in drawing &&
                        drawing.vertWidth === undefined
                    )
                        delete drawing.vertWidth;
                    if ('name' in drawing && drawing.name === undefined)
                        delete drawing.name;
                }
                if (drawing.isInterpolated === false)
                    delete drawing.isInterpolated;
                const station = drawing.master;
                if (
                    !isPlainRecord(station) ||
                    station.type !== 'DefaultForMaster' ||
                    typeof station.master !== 'string' ||
                    !station.master.length
                )
                    continue;
                const stationName = stationNameById.get(station.master);
                if (
                    typeof drawing.name === 'string' &&
                    (!drawing.name.length ||
                        (stationName && drawing.name === stationName))
                )
                    delete drawing.name;
            }
        }
    }
    private _normalizeDrawingStationSnapshot(
        drawingRecord: Record<string, unknown>
    ): void {
        normalizeDrawingStationSnapshot(drawingRecord);
    }
    private _assertDrawingInvariants(
        drawingId: string,
        record: Record<string, unknown>,
        context: string
    ): void {
        assertDrawingInvariants(drawingId, record, context);
    }
    private _normalizeDrawingSnapshot(
        drawingId: string,
        drawingSnapshot: unknown,
        existingDrawingSnapshot?: unknown,
        preserveMissingKeys = true,
        isExistingFresh?: boolean,
        fromStore = false,
        isIncomingFresh = false
    ): unknown {
        const prepared = prepareNormalizedDrawingSnapshot(
            drawingId,
            drawingSnapshot,
            existingDrawingSnapshot,
            preserveMissingKeys,
            isExistingFresh,
            fromStore,
            isIncomingFresh,
            this._snapshotStations()
        );
        if (!prepared) return drawingSnapshot;
        return toRestingDrawingJson(prepared.record, {
            existing: prepared.existing,
            mode: 'replace',
            context: 'history snapshot'
        });
    }
    /**
     * Apply a sparse drawing delta to the Y.Doc.
     *
     * The delta contains ONLY the fields that changed.  Fields absent
     * from the delta are left untouched in the Y.Doc — this is the
     * fundamental contract that prevents key loss during cross-window
     * and cloud sync.
     *
     * Scalar/object fields in the delta replace the existing value.
     * Array fields (shapes, anchors, guides) in the delta replace the
     * entire array.  Fields with value `null` are deleted from the
     * Y.Map.
     */
    private _applyDrawingDelta(
        glyphName: string,
        drawingId: string,
        delta: unknown
    ): void {
        const context = `drawing delta for glyph ${glyphName}`;
        const glyphMap = this._glyphMapForName(glyphName);
        if (!(glyphMap instanceof Y.Map)) {
            throw new Error(
                `[PatchSyncEngine] Refusing a ${context}: the glyph has no document`
            );
        }
        if (!isPlainRecord(delta)) {
            throw new DrawingInvariantError(
                drawingId,
                'got a delta that is not an object',
                context
            );
        }
        const deltaRecord = delta;
        // Empty delta → nothing to apply.
        const deltaKeys = Object.keys(deltaRecord);
        if (deltaKeys.length === 0) return;
        // The drawings map is created with the glyph; a glyph without one
        // is refused.
        const drawingsMap = ensureGlyphDrawingsMap(glyphMap);
        const existingDrawingValue = drawingsMap.get(drawingId);
        const existingDrawingMap =
            existingDrawingValue instanceof Y.Map
                ? existingDrawingValue
                : undefined;
        // Read only identity/background header fields from existing Y.Doc state
        // for invariant & station normalization (avoids deserializing full
        // shapes/anchors/guides on every undo/redo drawing delta).
        const existingYDocHeader = existingDrawingMap
            ? (() => {
                  const header: Record<string, unknown> = {};
                  for (const k of [
                      'id',
                      'width',
                      'master',
                      'is_background'
                  ] as const) {
                      const v = existingDrawingMap.get(k);
                      if (v !== undefined)
                          header[k] =
                              v instanceof Y.Map || v instanceof Y.Array
                                  ? fromYType(v)
                                  : v;
                  }
                  return header;
              })()
            : null;
        // Shallow-copy delta (only cloning `master` which
        // `_normalizeDrawingStationSnapshot` mutates); `toRestingDrawingJson`
        // already builds a fresh shallow object and sanitized shapes array.
        const workingInput: Record<string, unknown> =
            'master' in deltaRecord
                ? {
                      ...deltaRecord,
                      master: cloneHistoryValue(deltaRecord.master)
                  }
                : deltaRecord;
        const workingRecord = toRestingDrawingJson(workingInput, {
            existing: existingYDocHeader,
            mode: 'delta',
            context: 'Y.Doc write'
        }) as Record<string, unknown>;
        // Normalize station if it changed.
        if ('master' in workingRecord)
            this._normalizeDrawingStationSnapshot(workingRecord);
        // An identity key in a delta is a value to write, never a deletion.
        for (const key of RESTING_DRAWING_IDENTITY_KEYS as readonly string[]) {
            if (!(key in workingRecord)) continue;
            const value = workingRecord[key];
            if (value === null || value === undefined) {
                throw new DrawingInvariantError(
                    drawingId,
                    `would lose ${key}`,
                    context
                );
            }
        }
        if (
            'width' in workingRecord &&
            (typeof workingRecord.width !== 'number' ||
                !Number.isFinite(workingRecord.width))
        ) {
            throw new DrawingInvariantError(
                drawingId,
                'got a width that is not a finite number',
                context
            );
        }
        if ('id' in workingRecord && workingRecord.id !== drawingId) {
            throw new DrawingInvariantError(
                drawingId,
                `got the id ${String(workingRecord.id)}`,
                context
            );
        }
        // The drawing after this delta must hold every identity key: a new
        // drawing is checked whole before its map exists.
        const resultingRecord: Record<string, unknown> = {
            ...(existingYDocHeader ?? {}),
            ...workingRecord
        };
        this._assertDrawingInvariants(drawingId, resultingRecord, context);
        if (!existingDrawingMap) {
            // A new drawing is built whole while detached, then inserted,
            // so it never exists half-written. A null key is simply absent.
            drawingsMap.set(
                drawingId,
                drawingToYMap(
                    Object.fromEntries(
                        Object.entries(workingRecord).filter(
                            ([, value]) => value !== null && value !== undefined
                        )
                    )
                )
            );
            // CT-6: Record newly added drawing IDs in `layerOrder` so `yrs`
            // (unordered HashMap iteration) preserves exact insertion order and
            // OpenType FeatureVariations rule precedence across peers and undo.
            const existingOrder = glyphMap.get('layerOrder');
            if (existingOrder instanceof Y.Array) {
                if (!existingOrder.toArray().includes(drawingId)) {
                    existingOrder.push([drawingId]);
                }
            } else {
                const orderArr = new Y.Array<string>();
                const seedIds: string[] = [];
                drawingsMap.forEach((_v: unknown, key: string) => {
                    if (key !== drawingId) seedIds.push(key);
                });
                seedIds.push(drawingId);
                orderArr.push(seedIds);
                glyphMap.set('layerOrder', orderArr);
            }
            return;
        }
        const drawingMap = existingDrawingMap;
        mergeDrawingDeltaIntoYMap(
            drawingMap,
            workingRecord,
            (targetMap, key, value) =>
                this._replaceYMapEntry(targetMap, key, value)
        );
    }
    private _targetFromHistoryItem(
        item: HistoryStackItem,
        fallbackGlyphName: string | null,
        fallbackDrawingId: string | null
    ): UndoTarget {
        const glyphNames = deriveGlyphNamesFromPaths(item.touchedPaths);
        const drawingIds = deriveDrawingIdsFromPaths(item.touchedPaths);
        if (item.undoScope === 'layer') {
            return {
                glyphName:
                    item.originatingGlyphName ??
                    glyphNames[0] ??
                    fallbackGlyphName,
                layerId:
                    item.originatingLayerId ??
                    drawingIds[0] ??
                    fallbackDrawingId
            };
        }
        if (item.undoScope === 'glyph') {
            return {
                glyphName: glyphNames[0] ?? fallbackGlyphName,
                layerId: null
            };
        }
        return {
            glyphName: null,
            layerId: null
        };
    }
    private _scopeForTarget(target: UndoTarget): UndoScope {
        if (target.glyphName && target.layerId) return 'layer';
        if (target.glyphName) return 'glyph';
        return 'font';
    }
    private _trimChangeLogIfNeeded(): void {
        const MAX_CHANGE_LOG_ITEMS = 2000;
        const MAX_CHANGE_LOG_ENTRIES = 20000;
        const MAX_CHANGE_LOG_BYTES =
            typeof window !== 'undefined' &&
            window.windowRole?.isLinkedWindow?.() === true
                ? 768 * 1024
                : 12 * 1024 * 1024;
        const cut = computeChangeLogTrimCutoff(
            this._changeLog,
            this._changeLogApproxBytes,
            this._lastLocalUpdateLogIndex,
            {
                maxItems: MAX_CHANGE_LOG_ITEMS,
                maxEntries: MAX_CHANGE_LOG_ENTRIES,
                maxBytes: MAX_CHANGE_LOG_BYTES
            }
        );
        if (cut <= 0) return;
        const trimmed = this._changeLog.splice(0, cut);
        for (const removed of trimmed) {
            if (removed) {
                this._changeLogApproxBytes = Math.max(
                    0,
                    this._changeLogApproxBytes -
                        getChangeLogEntryApproxBytes(removed)
                );
            }
            if (removed?.id) this._stationIdByHistoryEntryId.delete(removed.id);
        }
        invalidateHistoryStateCache(this._changeLog);
        this._lastLocalUpdateLogIndex = Math.max(
            0,
            this._lastLocalUpdateLogIndex - cut
        );
        this._historyGlyphNames = null;
        if (this._collaboratorTouches.length) {
            this._collaboratorTouches = shiftCollaboratorTouchesAfterTrim(
                this._collaboratorTouches,
                cut
            );
        }
        if (this._collaboratorDrawingSetTouches.length) {
            this._collaboratorDrawingSetTouches =
                shiftCollaboratorDrawingSetTouchesAfterTrim(
                    this._collaboratorDrawingSetTouches,
                    cut
                );
        }
        this._sweepTombstonedDormantShards();
        this._droppedCollaboratorTouchMaxSeq =
            shiftDroppedCollaboratorTouchSeqAfterTrim(
                this._droppedCollaboratorTouchMaxSeq,
                cut
            );
    }
    private _appendChangeLogEntry(entry: ChangeLogEntry): void {
        const normalized = compactChangeLogEntryForStorage(
            normalizeChangeLogEntry(entry)
        );
        this._recordStationIdForHistoryEntry(normalized);
        this._changeLog.push(normalized);
        this._changeLogApproxBytes += getChangeLogEntryApproxBytes(normalized);
        this._trimChangeLogIfNeeded();
    }
    private _appendChangeLogEntries(entries: ChangeLogEntry[]): void {
        if (!entries.length) return;
        const normalizedEntries = entries.map((entry) => {
            const normalized = compactChangeLogEntryForStorage(
                normalizeChangeLogEntry(entry)
            );
            this._recordStationIdForHistoryEntry(normalized);
            this._changeLogApproxBytes +=
                getChangeLogEntryApproxBytes(normalized);
            return normalized;
        });
        this._changeLog.push(...normalizedEntries);
        this._trimChangeLogIfNeeded();
    }
    private _deriveForwardChangesFromChangeLogEntries(
        entries: ChangeLogEntry[]
    ): DerivedForwardChange[] {
        return entries.map((entry) => ({
            path: entry.path,
            op: entry.op,
            oldValue: summarizeCollaborationLogValue(
                entry.replayOldValue === undefined
                    ? entry.oldValue
                    : entry.replayOldValue
            ),
            newValue: summarizeCollaborationLogValue(
                entry.replayNewValue === undefined
                    ? entry.newValue
                    : entry.replayNewValue
            ),
            objectType: deriveObjectInfoFromPath(entry.path).objectType
        }));
    }
    private _deriveForwardChangesFromCollaborationMessage(
        message: CollaborationMessageEnvelope
    ): DerivedForwardChange[] {
        return message.changes.map((change) => ({
            path: change.path,
            op: change.op,
            oldValue: summarizeCollaborationLogValue(change.replayOldValue),
            newValue: summarizeCollaborationLogValue(change.replayNewValue),
            objectType: deriveObjectInfoFromPath(change.path).objectType
        }));
    }
    private _createCollaborationLogItem(
        message: CollaborationMessageEnvelope,
        update: Uint8Array,
        direction: 'local' | 'remote',
        derivedForwardChanges: DerivedForwardChange[]
    ): CollaborationLogItem {
        const originating = resolveCollaborationOriginatingDrawing(
            message.metadata.undoScope,
            message.changes.length
                ? message.changes.map((change, index) => ({
                      path: change.path,
                      originatingGlyphName:
                          index === 0
                              ? (message.metadata.originatingGlyphName ?? null)
                              : null,
                      originatingLayerId:
                          index === 0
                              ? (message.metadata.originatingLayerId ?? null)
                              : null
                  }))
                : [
                      {
                          path: '',
                          originatingGlyphName:
                              message.metadata.originatingGlyphName ?? null,
                          originatingLayerId:
                              message.metadata.originatingLayerId ?? null
                      }
                  ]
        );
        return collaborationEnvelopeToLogItem(message, {
            direction,
            fallbackWindowRoleLabel: this._getWindowRoleLabel(),
            originatingGlyphName: originating.glyphName,
            originatingLayerId: originating.layerId,
            updateByteLength: update.byteLength,
            updateBase64Preview: this._toUpdateBase64Preview(update),
            cloneChanges: true,
            derivedForwardChanges
        });
    }
    private _appendCollaborationLogItems(items: CollaborationLogItem[]): void {
        if (!items.length) return;
        const existingIds = new Set(
            this._collaborationLog.map((item) => item.id)
        );
        let didAddItem = false;
        let lastTimestamp =
            this._collaborationLog.length > 0
                ? this._collaborationLog[this._collaborationLog.length - 1]
                      .timestamp
                : Number.NEGATIVE_INFINITY;
        let requiresSort = false;
        for (const item of items) {
            if (existingIds.has(item.id)) continue;
            if (item.timestamp < lastTimestamp) requiresSort = true;
            this._collaborationLog.push(item);
            existingIds.add(item.id);
            lastTimestamp = item.timestamp;
            didAddItem = true;
        }
        if (!didAddItem) return;
        if (requiresSort) {
            this._collaborationLog.sort(
                (left, right) => left.timestamp - right.timestamp
            );
        }
        this._capCollaborationLog();
        this._notifyCollaborationLogListeners();
    }
    private _notifyCollaborationLogListeners(): void {
        const items = this.getCollaborationLog();
        for (const listener of this._collaborationLogListeners) listener(items);
    }
    private _toUpdateBase64Preview(update: Uint8Array): string {
        let binary = '';
        const previewLength = Math.min(update.length, 96);
        for (let index = 0; index < previewLength; index++)
            binary += String.fromCharCode(update[index]);
        const base64 = btoa(binary);
        return update.length > previewLength ? `${base64}...` : base64;
    }
}

function detachRustDocProxy<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object')
        return value;
    if (getRustDocHandle(value) !== null) return cloneHistoryValue(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
            if (getRustDocHandle(value[i]) !== null)
                return cloneHistoryValue(value);
        }
    }
    return value;
}

function cloneHistoryValue<T>(value: T): T {
    return cloneJsonValue(value);
}
