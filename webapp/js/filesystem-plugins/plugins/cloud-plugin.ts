/**
 * CloudPlugin — FilesystemPlugin wrapper for CloudAdapter.
 *
 * Phase 1: eligibility check, openAsset, saveAs (seed DO), getAssets.
 * Exposed as window.cloudPlugin; window.cloudDebug kept for dev testing.
 */

import {
    findRoomsThatDoNotFit,
    roomFitRefusalMessage
} from '../cloud-room-fit';
import {
    LAYOUT_MOVE_KEEP_MS,
    catalogRoomIds,
    chooseRoomLayout,
    kerningRoomIds,
    layoutDocumentKind,
    rebasedRoomLayout,
    roomLayoutCounts
} from '../cloud-room-layout';
import { ROOM_LAYOUT_VERSION } from '../cloud-room-layout';
import { CloudWalPersistError } from '../../cloud-durable-wal';
import {
    keepRowUntilSession,
    keptSessionRowCount,
    writeKeptRowsIntoSession
} from './cloud-plugin-session-rows';
import { showNotice } from '../../font-windows/dialogs';
import {
    FilesystemPlugin,
    type CanAddGlyphsResult,
    type StationTopologyGate
} from '../filesystem-plugin';
import { pluginRegistry } from '../registry';
import {
    CloudAdapter,
    CloudAdapterOptions,
    CloudConnectionStatus,
    type CloudTransferActivity,
    type CloudSeededShardAttestation,
    type CloudShardIoOptions
} from '../../cloud-adapter';
import {
    abortSignalWithTimeout,
    buildGlyphRevisionTokenMap,
    CLOUD_SUBSCRIPTION_LAPSED_CODE,
    CloudRoomTokenError,
    createMicrotaskRevisionLookup,
    fetchCloudRoomToken,
    rememberLoadedDocumentLogCursor,
    rememberLoadedDocumentLogCursors,
    waitForRetry,
    type CloudRoomTokenResult
} from '../../cloud-adapter-support';
import {
    cloudPluginOpenMethods,
    type CloudPluginOpenHost,
    type OpenAssetState
} from './cloud-plugin-open';
import { cloudPluginSaveAsMethods } from './cloud-plugin-save-as';
import { cloudPluginLiveMethods } from './cloud-plugin-live';
import { cloudPluginSharingMethods } from './cloud-plugin-sharing';
import { cloudPluginMeasureMethods } from './cloud-plugin-measure';
import {
    cloudPluginCatchUpMethods,
    createGlyphCatchUpProjections,
    type CloudPluginCatchUpHost,
    type GlyphCatchUpState
} from './cloud-plugin-catch-up';
import { isTransferCancelled } from '../cancellable-shard-transfer';
import {
    CloudLiveSession,
    activeEditorGlyphNames,
    liveGlyphDocumentIdsFromSubset,
    textRunBufferGlyphNames
} from '../../cloud-live-session';
import {
    PatchSyncEngine,
    type CommittedChangeListener
} from '../../patch-sync-engine';
import { fromYType } from '../../change-bridge-ydoc';
import { setCollabIntegritySnapshotProvider } from '../../cloud-collab-integrity-debug';
import { Logger } from '../../logger';
import { recordCollabTrace } from '../../collab-trace';
import { resolveWebsiteURL } from '../../website-url';
import { readUrlState, updateUrlState } from '../../url-state';
import {
    applyCloudOwnedData,
    tombstoneCloudOwnedGlyphs,
    catalogFromCoreJson,
    catalogNeedsUpdate,
    incompleteCloudSeedReason,
    liveCatalogGlyphIds,
    listGlyphRecords,
    patchCloudOwnedGlyph,
    patchCloudOwnedGlyphs,
    stripOwnedFontData
} from '../cloud-glyph-catalog';
import { missingRequiredCloudCapabilities } from '../cloud-collab-capabilities';
import { readFontDepsIndex, resolveHydrationSeeds } from '../cloud-font-deps';
import {
    CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT,
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId,
    hydrateSparseGlyphsToFixedPoint,
    type EncodedShard
} from '../cloud-document-set';
import {
    evaluateShardSizes,
    evaluateCollabSubmit,
    formatCollabSubmitRejection,
    MAX_SHARD_BYTES,
    MAX_YJS_PACKET_BYTES,
    shouldAutoSparseHydrate,
    shouldExactEncodeAssetSize,
    type ShardSizeGate,
    type CollabSubmitDecision,
    type CollabSubmitRequest
} from '../cloud-shard-limits';
import type { CollaborationMessageEnvelope } from '../../collaboration-message';
import { getCloudRequestHeaders } from '../../cloud-website-api';
import { deleteCloudAssetUntilComplete } from '../../cloud-delete-asset';
import {
    OFFLINE_EDIT_LIMIT_MS,
    OfflineEditLimit,
    type OfflineLevel
} from '../offline-edit-limit';
import { OFFLINE_LEVEL_EVENT } from '../../offline-strip';

import {
    committedEntryAsApplied,
    deletedGlyphIdsFromCommittedEntries,
    catalogGlyphNameFromCommittedEntry,
    depsGlyphNamesFromCommittedEntries,
    pathFromCommittedEntry,
    committedChangeAffectsResidentClosure,
    extractRoleFromRoomToken,
    formatCloudDebugTimestamp,
    formatCloudByteCount,
    worstCloudPieceSizeReport,
    cloudPieceSizeWarningState,
    glyphNameForCloudDocument,
    formatCloudStatusTooltipHtml,
    getCloudFontJsonFromBridge,
    captureCloudSaveSeedState,
    flushPendingCloudSaveMutations,
    waitForCloudSaveReady,
    type CloudPreparedSeedShards,
    type CloudAssetSizeWarningState,
    type CloudSaveSizeWarningState,
    type CloudAssetRole,
    type CloudLiveShardStats,
    type CloudAsset,
    type CloudEligibility,
    type CloudSaveAsBlocker,
    type CloudAssetLimits,
    type CloudAssetInvitation,
    type CloudOwnershipTransfer,
    type CloudShareState
} from './cloud-plugin-support';

export {
    committedEntryAsApplied,
    deletedGlyphIdsFromCommittedEntries,
    catalogGlyphNameFromCommittedEntry,
    depsGlyphNamesFromCommittedEntries,
    pathFromCommittedEntry,
    committedChangeAffectsResidentClosure,
    decodeBase64UrlJson,
    extractRoleFromRoomToken,
    normalizeCloudComponentTransform,
    formatCloudDebugTimestamp,
    formatCloudByteCount,
    describeCloudStoredPiece,
    worstCloudPieceSizeReport,
    cloudPieceSizeWarningState,
    glyphNameForCloudDocument,
    escapeCloudTooltipText,
    formatCloudStatusTooltipHtml,
    validateCloudExportForFontOpen,
    glyphIdsFromCoreJson,
    catalogEntriesFromCoreJson,
    getCloudFontJsonFromBridge,
    assertCloudBridgeStateCanBeSaved,
    estimateCloudTransferTimeoutMs,
    cloneEncodedShards,
    encodedShardByteLength,
    flushPendingCloudSaveMutations,
    waitForCloudSaveBridge,
    captureCloudSaveSeedState,
    recaptureCloudSaveSeedIfBridgeChanged,
    waitForCloudSaveReady,
    EMPTY_CLOUD_LIVE_SHARD_STATS
} from './cloud-plugin-support';

export type {
    CloudAssetRole,
    CloudLiveShardStats,
    CloudSaveSeedCapture,
    CloudAsset,
    CloudEligibility,
    CloudAssetLimits,
    CloudAssetMember,
    CloudAssetInvitation,
    CloudOwnershipTransfer,
    CloudShareState
} from './cloud-plugin-support';

export type CloudAssetNotice = {
    kind: string;
    title: string;
    tone: 'warning' | 'error';
};

export type CloudAssetConnectionTraceEntry = {
    timestamp: number;
    status: CloudConnectionStatus;
    detail?: string;
};

export type CloudAssetConnectionRecord = {
    status: CloudConnectionStatus;
    detail?: string;
    pendingSyncCount: number;
    transferActivity: CloudTransferActivity;
    trace: CloudAssetConnectionTraceEntry[];
    everConnected: boolean;
    lastAlertedError?: string;
};

const WRITE_ACCESS_LOST_NOTICE = 'write-access-lost';
/** Shown with every edit the engine refuses while this user may only view. */
export const WRITE_ACCESS_READ_ONLY_REASON =
    'You no longer have write access to this font.';
const SUBSCRIPTION_LAPSE_NOTICE = 'subscription-lapse';

const console = new Logger('CloudPlugin');
const CLOUD_PLUGIN_UI_ENABLED = true;
const CLOUD_ASSET_DELETED_MESSAGE = 'Cloud asset was deleted';
const CLOUD_ASSET_LOCALIZED_EVENT = 'cloudAssetLocalizedToMemory';
export { CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT };

const GLYPH_ORPHAN_LIVE_LIST_LIMIT = 20000;
/** Tries per glyph orphan post before waiting for the next catalog change. */
const GLYPH_ORPHAN_SYNC_ATTEMPTS = 4;

/**
 * A cloud packet arrived while a reconnect left no cloud session to keep its
 * outbox row. The row is kept in memory, in order, and written when the
 * session is back; like a storage failure, the edit is only not durable yet.
 */
export class CloudSessionMissingError extends CloudWalPersistError {
    readonly documentId: string;

    constructor(documentId: string) {
        super(new Error('no cloud session'));
        this.message = `The edit to ${documentId} is kept in this window until the cloud connection is back; it isn’t stored on this device yet.`;
        this.name = 'CloudSessionMissingError';
        this.documentId = documentId;
    }
}

export type ResidentClosureState =
    | { kind: 'idle' }
    | {
          kind: 'scheduled';
          attempt: number;
          timer: number;
      }
    | {
          kind: 'running';
          attempt: number;
      }
    | {
          kind: 'exhausted-offline';
          attempts: number;
      };

export type OverviewHydrationRequest = {
    text?: string;
    glyphNames?: string[];
    purpose?: 'ui' | 'compile';
};

/**
 * Explicit lifecycle state for sparse overview / compile glyph hydration.
 */
export type OverviewHydrationState =
    | { kind: 'idle' }
    | {
          kind: 'hydrating';
          generation: number;
          promise: Promise<string[]>;
          queued: OverviewHydrationRequest[];
      };

export type GlyphOrphanSyncState = {
    assetId: string;
    known: Set<string>;
    reconciled: boolean;
    forbidden: boolean;
};

/**
 * Explicit lifecycle state for server-side catalog/glyph-count/orphan sync.
 * Consolidates epoch, abort controller, drain promise, queued target, and
 * orphan state so disconnect atomically aborts waits and bumps epoch.
 */
export type CatalogSyncState =
    | {
          kind: 'idle';
          epoch: number;
          controller: AbortController | null;
          queuedTarget: { assetId: string } | null;
          orphanState: GlyphOrphanSyncState | null;
      }
    | {
          kind: 'draining';
          epoch: number;
          assetId: string;
          controller: AbortController;
          promise: Promise<void>;
          queuedTarget: { assetId: string } | null;
          orphanState: GlyphOrphanSyncState | null;
      };

export class CloudPlugin extends FilesystemPlugin {
    private _cloudAdapter: CloudAdapter | null = null;
    private _liveSession: CloudLiveSession | null = null;
    /** The font of the last session, for rows kept while there is none. */
    private _lastSessionAssetId: string | null = null;
    private _roomLayoutUnsubscribe: (() => void) | null = null;
    /** Lets go of a rebase's old rooms once their late edits are in. */
    private _retiredRoomsTimer: ReturnType<typeof setTimeout> | null = null;
    /** How long a window keeps a rebase's old rooms live after the move. */
    _retiredRoomsGraceMs = 10 * 60 * 1000;
    private _attachingSession: CloudLiveSession | null = null;
    /**
     * The engine of the font this window's cloud session edits: the one
     * `setReadOnly` goes to. Null while no cloud font is connected.
     */
    private _readOnlyEngine: PatchSyncEngine | null = null;
    private _editingSubsetListener: (() => void) | null = null;
    private _isSyncingCatalog = false;
    private _pendingCatalogProjection: {
        catalogDirty: boolean;
        catalogFullRebuild: boolean;
        deletedGlyphIds: Set<string>;
        catalogGlyphs: Set<string>;
        addedGlyphIds: Record<string, string>;
        addedGlyphRecords: Record<string, Record<string, unknown>>;
        depsGlyphs: Set<string>;
    } | null = null;
    private _activeAssetId: string | null = null;
    private _openGeneration = 0;
    private _openAssetState: OpenAssetState = { kind: 'idle', generation: 0 };
    private _cancelPendingBootstrap: (() => void) | null = null;

    /** Read-only view of the cloud asset open / offline-retry lifecycle. */
    get openAssetState(): OpenAssetState {
        return this._openAssetState;
    }

    /** Thin read-only projections over `_openAssetState` for tests and diagnostics. */
    private get _pendingOpenAsset(): {
        assetId: string;
        promise: Promise<void>;
    } | null {
        const state = this._openAssetState;
        if (
            (state.kind === 'opening' || state.kind === 'retrying') &&
            state.promise
        ) {
            return { assetId: state.assetId, promise: state.promise };
        }
        return null;
    }

    private get _openRetryCancel(): (() => void) | null {
        const state = this._openAssetState;
        return state.kind === 'retry-scheduled' || state.kind === 'retrying'
            ? state.cancel
            : null;
    }

    private get _openRetryAssetId(): string | null {
        const state = this._openAssetState;
        return state.kind === 'retry-scheduled' || state.kind === 'retrying'
            ? state.assetId
            : null;
    }

    private get _openRetryInFlight(): boolean {
        return this._openAssetState.kind === 'retrying';
    }
    private _relayedAssetId: string | null = null;
    private _relayedConnectionStatus: CloudConnectionStatus = 'disconnected';
    private _relayedConnectionDetail: string | undefined;
    private _relayedPendingSyncCount = 0;
    private _relayedTransferActivity: CloudTransferActivity = 'idle';
    /** Main's own verdict; null until main has relayed one. */
    private _relayedCanMutate: boolean | null = null;
    /** Pauses editing after a long disconnect; see offline-edit-limit.ts. */
    _offlineEditLimit = new OfflineEditLimit({
        limitMs: OFFLINE_EDIT_LIMIT_MS,
        onReconnectAfterPause: () => this._reloadAfterOfflinePause(),
        onLevelChange: (level) => this._onOfflineLevelChange(level)
    });
    /** A linked window shows the level its main window relays. */
    private _relayedOfflineLevel: OfflineLevel = 'none';
    _reloadWindow: () => void = () => window.location.reload();
    /**
     * Lasting messages per font, shown in the cloud warning badge until the
     * cause goes away (role change that kept unsent edits, billing lapse).
     */
    private _assetNoticeByAssetId = new Map<string, CloudAssetNotice>();
    private _sparsePreviewOnly = false;
    private _eligibility: CloudEligibility | null = null;
    private _assetLimits: CloudAssetLimits | null = null;
    private _assetLimitsEpoch = 0;
    private _assetLimitsRefreshTimer: number | null = null;
    private _catalogSyncState: CatalogSyncState = {
        kind: 'idle',
        epoch: 0,
        controller: null,
        queuedTarget: null,
        orphanState: null
    };
    private _hydrationAbortController: AbortController | null = null;

    /** Read-only view of the server-side catalog/glyph-count/orphan sync lifecycle. */
    get catalogSyncState(): CatalogSyncState {
        return this._catalogSyncState;
    }

    private _transitionCatalogSync(
        next: CatalogSyncState,
        abortReason?: string
    ): void {
        const prev = this._catalogSyncState;
        if (prev === next) {
            return;
        }
        if (prev.controller && prev.controller !== next.controller) {
            prev.controller.abort(abortReason ?? 'transition');
        }
        this._catalogSyncState = next;
    }

    /** Thin compatibility projections over `_catalogSyncState` for tests/probes. */
    private get _catalogSyncEpoch(): number {
        return this._catalogSyncState.epoch;
    }

    private get _catalogGlyphCountTarget(): { assetId: string } | null {
        return this._catalogSyncState.queuedTarget;
    }

    private set _catalogGlyphCountTarget(target: { assetId: string } | null) {
        this._catalogSyncState.queuedTarget = target;
    }

    private get _catalogGlyphCountDrain(): Promise<void> | null {
        return this._catalogSyncState.kind === 'draining'
            ? this._catalogSyncState.promise
            : null;
    }

    private get _glyphOrphanState(): GlyphOrphanSyncState | null {
        return this._catalogSyncState.orphanState;
    }

    private set _glyphOrphanState(state: GlyphOrphanSyncState | null) {
        this._catalogSyncState.orphanState = state;
    }
    private _catalogListener: CommittedChangeListener | null = null;
    private _glyphCatchUpListener: CommittedChangeListener | null = null;
    private _residentClosureListener: CommittedChangeListener | null = null;
    private _catalogClosureListener: (() => void) | null = null;
    private _residentClosureOnlineListener: (() => void) | null = null;
    private _residentClosureState: ResidentClosureState = { kind: 'idle' };

    /** Read-only view of the sparse resident-closure hydration lifecycle. */
    get residentClosureState(): ResidentClosureState {
        return this._residentClosureState;
    }

    private _transitionResidentClosure(next: ResidentClosureState): void {
        const prev = this._residentClosureState;
        if (prev === next) {
            return;
        }
        if (prev.kind === 'scheduled') {
            const keptTimer =
                next.kind === 'scheduled' && next.timer === prev.timer;
            if (!keptTimer) {
                window.clearTimeout(prev.timer);
            }
        }
        this._residentClosureState = next;
    }

    private get _residentClosureTimer(): number | null {
        return this._residentClosureState.kind === 'scheduled'
            ? this._residentClosureState.timer
            : null;
    }

    private get _residentClosureAttempt(): number {
        const state = this._residentClosureState;
        switch (state.kind) {
            case 'idle':
                return 0;
            case 'scheduled':
            case 'running':
                return state.attempt;
            case 'exhausted-offline':
                return state.attempts;
        }
    }

    private set _residentClosureAttempt(attempt: number) {
        if (attempt <= 0) {
            if (this._residentClosureState.kind === 'exhausted-offline') {
                this._transitionResidentClosure({ kind: 'idle' });
            } else if (
                this._residentClosureState.kind === 'scheduled' ||
                this._residentClosureState.kind === 'running'
            ) {
                this._residentClosureState.attempt = 0;
            }
            return;
        }
        if (
            this._residentClosureState.kind === 'scheduled' ||
            this._residentClosureState.kind === 'running'
        ) {
            this._residentClosureState.attempt = attempt;
        } else if (this._residentClosureState.kind === 'exhausted-offline') {
            this._residentClosureState.attempts = attempt;
        }
    }
    private _writeClosureHydrations = new Set<string>();
    /** Last write-closure hydration attempt per glyph, so canMutate does not refetch in a loop. */
    private _writeClosureAttemptAt = new Map<string, number>();
    private _coreHydratedListener: (() => void) | null = null;
    private _glyphRevisionFeedUnsubscribe: (() => void) | null = null;
    private _seenGlyphRevisions = new Map<string, string>();
    private _glyphRevisionSnapshotReady = false;
    private readonly _glyphCatchUpStates = new Map<string, GlyphCatchUpState>();
    private readonly _glyphCatchUpProjections = createGlyphCatchUpProjections(
        this._glyphCatchUpStates
    );
    private _glyphCatchUpInFlight = this._glyphCatchUpProjections.inFlight;
    private _glyphCatchUpAgain = this._glyphCatchUpProjections.again;
    private _glyphCatchUpAttempts = this._glyphCatchUpProjections.attempts;
    private _glyphCatchUpRetryTimer: number | null = null;
    private _glyphCatchUpRetryIds = this._glyphCatchUpProjections.retryIds;
    private _glyphCatchUpForceBody = this._glyphCatchUpProjections.forceBody;

    /** Read-only view of a glyph document's catch-up lifecycle state. */
    getGlyphCatchUpState(documentId: string): GlyphCatchUpState | undefined {
        return this._glyphCatchUpStates.get(documentId);
    }

    /** Glyph ids (not document ids) whose catch-up is in flight or pending retry. */
    private _glyphIdsWithCatchUpInFlight(): string[] {
        const ids: string[] = [];
        for (const [documentId, state] of this._glyphCatchUpStates) {
            if (
                (state.kind === 'in-flight' ||
                    state.kind === 'rerun-queued' ||
                    (state.kind === 'pending-retry' && state.queuedForRetry)) &&
                documentId.startsWith('glyph:')
            ) {
                ids.push(documentId.slice('glyph:'.length));
            }
        }
        return ids;
    }

    /** True while an HTTP catch-up for `glyphName` is in flight or queued for retry. */
    isGlyphCatchUpInFlight(glyphName: string): boolean {
        if (!glyphName || this._glyphCatchUpStates.size === 0) {
            return false;
        }
        const bridge = this._activeAssetSizeBridge ?? window.patchSyncEngine;
        let documentId = bridge?.glyphDocumentIdForName?.(glyphName) ?? null;
        if (!documentId) {
            const glyph =
                window.currentFontModel?.resolveGlyphView?.(glyphName);
            const fallbackId =
                glyph && 'id' in glyph && typeof glyph.id === 'string'
                    ? glyph.id
                    : '';
            if (fallbackId) {
                documentId = glyphDocumentId(fallbackId);
            }
        }
        if (!documentId) {
            return false;
        }
        const state = this._glyphCatchUpStates.get(documentId);
        return (
            !!state &&
            (state.kind === 'in-flight' ||
                state.kind === 'rerun-queued' ||
                (state.kind === 'pending-retry' && state.queuedForRetry))
        );
    }
    private _pendingSparseHydration = false;
    private _cloudIoInFlight: Promise<unknown> | null = null;
    private _hydrationGeneration = 0;
    private _overviewHydrationState: OverviewHydrationState = { kind: 'idle' };

    /** Read-only view of the sparse overview / compile hydration lifecycle. */
    get overviewHydrationState(): OverviewHydrationState {
        return this._overviewHydrationState;
    }

    /** Thin compatibility projection over `_overviewHydrationState` for tests. */
    private get _overviewHydrateInFlight(): Promise<string[]> | null {
        return this._overviewHydrationState.kind === 'hydrating'
            ? this._overviewHydrationState.promise
            : null;
    }

    private set _overviewHydrateInFlight(promise: Promise<string[]> | null) {
        if (promise === null) {
            this._overviewHydrationState = { kind: 'idle' };
            return;
        }
        this._overviewHydrationState = {
            kind: 'hydrating',
            generation: this._hydrationGeneration,
            promise,
            queued: []
        };
    }
    private _cloudSessionBootstrapEmail = 'local-dev@counterpunch.test';
    private readonly _assetConnectionState = new Map<
        string,
        CloudAssetConnectionRecord
    >();

    private _getOrCreateAssetConnectionRecord(
        assetId: string
    ): CloudAssetConnectionRecord {
        let record = this._assetConnectionState.get(assetId);
        if (!record) {
            record = {
                status: 'disconnected',
                pendingSyncCount: 0,
                transferActivity: 'idle',
                trace: [],
                everConnected: false
            };
            this._assetConnectionState.set(assetId, record);
        }
        return record;
    }

    private _clearAssetConnectionState(assetId: string): void {
        this._assetConnectionState.delete(assetId);
    }

    /** Thin compatibility projections over `_assetConnectionState` for unit tests. */
    private get _connectionStatusByAssetId(): {
        get: (assetId: string) => CloudConnectionStatus | undefined;
        set: (assetId: string, status: CloudConnectionStatus) => void;
        delete: (assetId: string) => boolean;
        has: (assetId: string) => boolean;
    } {
        return {
            get: (assetId) => this._assetConnectionState.get(assetId)?.status,
            set: (assetId, status) => {
                this._getOrCreateAssetConnectionRecord(assetId).status = status;
            },
            delete: (assetId) => this._assetConnectionState.delete(assetId),
            has: (assetId) => this._assetConnectionState.has(assetId)
        };
    }

    private get _connectionDetailByAssetId(): {
        get: (assetId: string) => string | undefined;
        set: (assetId: string, detail: string) => void;
        delete: (assetId: string) => boolean;
    } {
        return {
            get: (assetId) => this._assetConnectionState.get(assetId)?.detail,
            set: (assetId, detail) => {
                this._getOrCreateAssetConnectionRecord(assetId).detail = detail;
            },
            delete: (assetId) => {
                const record = this._assetConnectionState.get(assetId);
                if (!record || record.detail === undefined) {
                    return false;
                }
                delete record.detail;
                return true;
            }
        };
    }

    private get _pendingSyncCountByAssetId(): {
        get: (assetId: string) => number | undefined;
        set: (assetId: string, count: number) => void;
        has: (assetId: string) => boolean;
    } {
        return {
            get: (assetId) =>
                this._assetConnectionState.get(assetId)?.pendingSyncCount,
            set: (assetId, count) => {
                this._getOrCreateAssetConnectionRecord(
                    assetId
                ).pendingSyncCount = count;
            },
            has: (assetId) => this._assetConnectionState.has(assetId)
        };
    }

    private _assetEstimatedBytesByAssetId = new Map<string, number>();
    private _activeAssetSizeBridge: PatchSyncEngine | null = null;
    private _activeAssetSizeListener: CommittedChangeListener | null = null;
    private _activeAssetSizeRecomputeTimer: number | null = null;
    private _lastPreparedSeed: CloudPreparedSeedShards | null = null;

    private _getDeletedAssetRecoveryPath(): string {
        const currentFont = window.fontManager?.currentFont;
        const rawName = String(currentFont?.name || '').trim();
        const sanitizedBaseName = (rawName || 'Recovered Cloud Font')
            .replace(/[\\/:*?"<>|]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const fileName = sanitizedBaseName.endsWith('.babelfont')
            ? sanitizedBaseName
            : `${sanitizedBaseName}.babelfont`;
        return `/user/${fileName}`;
    }

    handleDeletedAsset(
        assetId: string,
        detail?: string,
        options?: {
            suppressAlert?: boolean;
        }
    ): void {
        const currentFont = window.fontManager?.currentFont;
        const memoryPlugin = pluginRegistry.get('memory');
        const currentAssetId = this.getCurrentAssetIdForSharing();
        if (
            !currentFont ||
            currentFont.sourcePlugin?.getId?.() !== 'cloud' ||
            !memoryPlugin ||
            currentAssetId !== assetId
        ) {
            return;
        }

        const recoveryPath = this._getDeletedAssetRecoveryPath();
        currentFont.sourcePlugin = memoryPlugin;
        currentFont.path = recoveryPath;
        currentFont.fileHandle = undefined;
        currentFont.directoryHandle = undefined;
        currentFont.hasUnsavedChanges = true;

        const prevAlertedError =
            this._assetConnectionState.get(assetId)?.lastAlertedError;
        this._disconnectCurrent();
        this._clearAssetConnectionState(assetId);

        void window.fontManager?.updateFontDisplay?.();
        void window.fontManager?.updateDirtyIndicator?.();
        window.saveButton?.updateButtonState?.();
        window.dispatchEvent(
            new CustomEvent(CLOUD_ASSET_LOCALIZED_EVENT, {
                detail: {
                    assetId,
                    path: recoveryPath,
                    message: detail ?? CLOUD_ASSET_DELETED_MESSAGE
                }
            })
        );

        const alertMessage =
            detail === CLOUD_ASSET_DELETED_MESSAGE
                ? 'Cloud asset was deleted. The open font was kept locally in Memory with unsaved changes.'
                : `Cloud connection error: ${detail ?? CLOUD_ASSET_DELETED_MESSAGE}`;
        if (!options?.suppressAlert && prevAlertedError !== alertMessage) {
            this._getOrCreateAssetConnectionRecord(assetId).lastAlertedError =
                alertMessage;
            alert(alertMessage);
        }
    }

    constructor(
        options: Omit<CloudAdapterOptions, 'assetId'> & {
            assetId?: string;
        } = {}
    ) {
        // Pass a stub adapter — real connections are created per-asset.
        const stubAdapter = new CloudAdapter({
            ...options,
            assetId: options.assetId ?? '__none__'
        });
        super(stubAdapter);
        // The browser knows the network is gone before the socket does.
        window.addEventListener('offline', () => {
            if (
                this._activeAssetId &&
                this._liveSession &&
                !window.windowRole?.isLinkedWindow?.()
            ) {
                this._offlineEditLimit.noteBrowserOffline();
            }
        });
        setCollabIntegritySnapshotProvider((glyphName) =>
            this.captureCollabIntegritySnapshot(glyphName)
        );
        // Signing in from anywhere replaces the signed-out cloud panel
        // with the font list, without a page reload.
        window.addEventListener('authStateChanged', (event) => {
            this._eligibility = null;
            const detail = (event as CustomEvent<{ isAuthenticated: boolean }>)
                .detail;
            if (detail?.isAuthenticated) {
                // A session that expired mid-edit stopped the sync; resume it.
                this._liveSession?.resumeAfterSignIn();
            }
        });
    }

    captureCollabIntegritySnapshot(
        glyphName?: string
    ): Record<string, unknown> {
        const bridge =
            this._activeAssetSizeBridge ??
            (
                window as Window & {
                    patchSyncEngine?: PatchSyncEngine;
                }
            ).patchSyncEngine;
        const glyphSnapshot = glyphName
            ? bridge?.debugCollabGlyphSnapshot?.(glyphName)
            : null;
        return {
            connectionStatus: this.connectionStatus,
            activeAssetId: this._activeAssetId,
            pendingSyncCount: this._activeAssetId
                ? this.getAssetPendingSyncCount(this._activeAssetId)
                : null,
            liveAccess: this.getLiveAccessSnapshot(),
            session: this._liveSession?.captureIntegritySnapshot() ?? null,
            glyph: glyphSnapshot ?? null,
            online: typeof navigator !== 'undefined' ? navigator.onLine : null
        };
    }

    private _getCloudAdapter(): CloudAdapter {
        return this.getAdapter() as CloudAdapter;
    }

    /**
     * Why local edits to the connected cloud font are refused, or null when
     * they are not: this user is a viewer, or the room refused an edit for
     * lack of write access in this session.
     */
    private _engineReadOnlyReason(): string | null {
        const session = this._liveSession ?? this._attachingSession;
        if (session?.readOnly === true) {
            return WRITE_ACCESS_READ_ONLY_REASON;
        }
        const assetId = this._activeAssetId;
        if (assetId && this.getCachedAssetRole(assetId) === 'viewer') {
            return WRITE_ACCESS_READ_ONLY_REASON;
        }
        return null;
    }

    /**
     * Make the connected font's engine refuse local edits while this user
     * may not write, and accept them again when write access is back. A
     * linked window has no session of its own: it follows main's relayed
     * verdict (applyRelayedConnectionState).
     */
    private _syncEngineReadOnly(): void {
        if (window.windowRole?.isLinkedWindow?.() === true) {
            return;
        }
        this._readOnlyEngine?.setReadOnly?.(this._engineReadOnlyReason());
    }

    /** The session stopped sending edits: lock the font now, here and in linked windows. */
    private _noteSessionReadOnly(assetId: string): void {
        if (assetId !== this._activeAssetId) {
            return;
        }
        this._syncEngineReadOnly();
        if (window.windowRole?.isMainWindow?.()) {
            window.windowSync?.broadcastCloudConnectionStatus?.(
                this.getRelayConnectionState()
            );
        }
    }

    private _cacheAssetRole(
        assetId: string,
        role: CloudAssetRole | null | undefined
    ): void {
        this._getCloudAdapter().cacheAssetRole(assetId, role);
        if (assetId === this._activeAssetId) {
            this._syncEngineReadOnly();
        }
        if (
            window.windowRole?.isMainWindow?.() &&
            assetId === this._activeAssetId
        ) {
            // Linked windows take their write permission from this window.
            window.windowSync?.broadcastCloudConnectionStatus?.(
                this.getRelayConnectionState()
            );
        }
        window.dispatchEvent(
            new CustomEvent('cloudAssetRoleChanged', {
                detail: { assetId, role: role ?? null }
            })
        );
    }

    private get _websiteBaseUrl(): string {
        return window.authManager?.websiteURL || resolveWebsiteURL();
    }

    getAssetConnectionStatus(assetId: string): CloudConnectionStatus {
        return (
            this._assetConnectionState.get(assetId)?.status ?? 'disconnected'
        );
    }

    getAssetConnectionDetail(assetId: string): string | undefined {
        return this._assetConnectionState.get(assetId)?.detail;
    }

    getAssetNotice(assetId: string): CloudAssetNotice | null {
        return this._assetNoticeByAssetId.get(assetId) ?? null;
    }

    setAssetNotice(assetId: string, notice: CloudAssetNotice | null): void {
        const previous = this._assetNoticeByAssetId.get(assetId) ?? null;
        if (
            previous?.kind === notice?.kind &&
            previous?.title === notice?.title &&
            previous?.tone === notice?.tone
        ) {
            return;
        }
        if (notice) {
            this._assetNoticeByAssetId.set(assetId, notice);
        } else {
            this._assetNoticeByAssetId.delete(assetId);
        }
        if (
            window.windowRole?.isMainWindow() &&
            assetId === this._activeAssetId
        ) {
            window.windowSync?.broadcastCloudConnectionStatus?.(
                this.getRelayConnectionState()
            );
        }
        window.dispatchEvent(
            new CustomEvent('cloudAssetNoticeChanged', {
                detail: { assetId, notice }
            })
        );
    }

    /** Clears a notice only if it is still the one of this kind. */
    clearAssetNotice(assetId: string, kind: string): void {
        if (this._assetNoticeByAssetId.get(assetId)?.kind === kind) {
            this.setAssetNotice(assetId, null);
        }
    }

    getAssetSizeWarningState(
        assetId: string
    ): CloudAssetSizeWarningState | null {
        const piece = this._getAssetPieceSizeWarningState(assetId);
        const policy = this._getCloudAssetSizePolicy();
        const rawByteLength = this._assetEstimatedBytesByAssetId.get(assetId);
        const total =
            policy &&
            typeof rawByteLength === 'number' &&
            Number.isFinite(rawByteLength)
                ? this._getAssetSizeWarningStateForByteLength(
                      rawByteLength,
                      policy
                  )
                : null;
        if (piece?.tone === 'error') {
            return piece;
        }
        if (total?.tone === 'error') {
            return total;
        }
        return piece ?? total;
    }

    private _getAssetPieceSizeWarningState(
        assetId: string
    ): CloudAssetSizeWarningState | null {
        const stats = this.getAssetLiveShardStats(assetId);
        const shards: Array<{ documentId: string; byteLength: number }> = [
            {
                documentId: FONT_CORE_DOCUMENT_ID,
                byteLength: stats.fontCoreBytes
            },
            {
                documentId: FONT_DEPS_DOCUMENT_ID,
                byteLength: stats.fontDepsBytes
            }
        ];
        if (stats.largestGlyphBytes > 0) {
            shards.push({
                documentId: 'glyph:live',
                byteLength: stats.largestGlyphBytes
            });
        }
        if (!shards.some((shard) => shard.byteLength > 0)) {
            return null;
        }
        const worst = worstCloudPieceSizeReport(evaluateShardSizes(shards));
        if (!worst) {
            return null;
        }
        const { canSave: _canSave, ...state } = cloudPieceSizeWarningState(
            worst,
            {
                kind: 'status',
                glyphName: worst.documentId.startsWith('glyph:')
                    ? stats.largestGlyphName
                    : null
            }
        );
        return state;
    }

    getAssetLiveShardStats(assetId: string): CloudLiveShardStats {
        const matchesActiveAsset =
            !!assetId &&
            (this._activeAssetId === assetId ||
                this._relayedAssetId === assetId);
        const bridge = matchesActiveAsset ? this._activeAssetSizeBridge : null;
        const sizeBridge =
            bridge ??
            (typeof window !== 'undefined'
                ? (
                      window as Window & {
                          patchSyncEngine?: PatchSyncEngine;
                      }
                  ).patchSyncEngine
                : null);
        const sizes = sizeBridge?.getLiveShardSizeSnapshot?.() ?? {
            fontCoreBytes: 0,
            fontDepsBytes: 0,
            largestGlyphBytes: 0,
            largestGlyphName: null
        };
        const activeWebSocketCount =
            this._activeAssetId === assetId
                ? (this._liveSession?.activeWebSocketCount() ?? 0)
                : 0;
        return {
            fontCoreBytes: sizes.fontCoreBytes,
            fontDepsBytes: sizes.fontDepsBytes,
            largestGlyphBytes: sizes.largestGlyphBytes,
            largestGlyphName: sizes.largestGlyphName,
            activeWebSocketCount
        };
    }

    getCloudStatusTooltipHtml(assetId: string, statusTitle: string): string {
        return formatCloudStatusTooltipHtml(
            statusTitle,
            this.getAssetLiveShardStats(assetId)
        );
    }

    async waitForSaveReady(): Promise<PatchSyncEngine> {
        return await waitForCloudSaveReady();
    }

    async getCurrentSaveAsWarningState(): Promise<CloudSaveSizeWarningState | null> {
        const seed = await captureCloudSaveSeedState();
        const estimated = seed.bridge.getEstimatedLiveEncodedBytes?.() ?? 0;
        const byteLength = estimated > 0 ? estimated : seed.byteLength;
        const policy = await this._ensureCloudSizePolicy();
        // A font not yet in room layout 2 is measured with font-core still
        // holding its features, catalog and kerning. The upload moves those
        // to rooms of their own, and prepareToSeed checks every room it will
        // use, naming the part that does not fit. Core's size before that
        // move would refuse fonts that fit (a large kerning, say).
        const inLayout2 = !!seed.bridge?.roomLayout;
        const pieceGate = evaluateShardSizes(
            seed.shards
                .filter(
                    (shard) =>
                        inLayout2 ||
                        layoutDocumentKind(shard.documentId) !== 'core'
                )
                .map((shard) => ({
                    documentId: shard.documentId,
                    byteLength: shard.bytes.byteLength
                }))
        );
        const worstPiece = worstCloudPieceSizeReport(pieceGate);
        const piece = worstPiece
            ? cloudPieceSizeWarningState(worstPiece, {
                  kind: 'save',
                  glyphName: glyphNameForCloudDocument(
                      seed.fontJson,
                      worstPiece.documentId
                  )
              })
            : null;
        const total =
            policy && byteLength > policy.maxCloudAssetBytes
                ? {
                      visible: true,
                      title: `Cloud save blocked: Font exceeds the current cloud size limit (${formatCloudByteCount(byteLength)} of ${formatCloudByteCount(policy.maxCloudAssetBytes)}). A larger compaction tier is required before saving to cloud.`,
                      label: 'Too large',
                      icon: 'sync_problem',
                      tone: 'error' as const,
                      canSave: false
                  }
                : policy && byteLength >= policy.warningCloudAssetBytes
                  ? {
                        visible: true,
                        title: `Cloud save warning: Font is near the current cloud size limit (${formatCloudByteCount(byteLength)} of ${formatCloudByteCount(policy.maxCloudAssetBytes)}). Saving may still work now, but cloud editing can stop working if the font grows further.`,
                        label: 'Near limit',
                        icon: 'warning',
                        tone: 'warning' as const,
                        canSave: true
                    }
                  : null;
        if (piece?.tone === 'error') {
            return piece;
        }
        if (total?.tone === 'error') {
            return total;
        }
        return piece ?? total;
    }

    private _getAssetSizeWarningStateForByteLength(
        byteLength: number,
        policy: {
            maxCloudAssetBytes: number;
            warningCloudAssetBytes: number;
        }
    ): CloudAssetSizeWarningState | null {
        if (byteLength > policy.maxCloudAssetBytes) {
            return {
                visible: true,
                title: `Cloud status: Font exceeds the current cloud size limit (${formatCloudByteCount(byteLength)} of ${formatCloudByteCount(policy.maxCloudAssetBytes)}). Cloud editing will stop working until a larger compaction tier exists.`,
                label: 'Too large',
                icon: 'cloud_alert',
                tone: 'error'
            };
        }

        if (byteLength >= policy.warningCloudAssetBytes) {
            return {
                visible: true,
                title: `Cloud status: Font is near the current cloud size limit (${formatCloudByteCount(byteLength)} of ${formatCloudByteCount(policy.maxCloudAssetBytes)}).`,
                label: 'Near limit',
                icon: 'warning',
                tone: 'warning'
            };
        }

        return null;
    }

    getAssetPendingSyncCount(assetId: string): number {
        if (
            window.windowRole?.isLinkedWindow() &&
            assetId === this._relayedAssetId
        ) {
            return this._relayedPendingSyncCount;
        }

        if (this._activeAssetId === assetId && this._liveSession) {
            return this._liveSession.pendingSyncCount;
        }
        if (this._activeAssetId === assetId && this._cloudAdapter) {
            return this._cloudAdapter.pendingSyncCount;
        }

        return this._assetConnectionState.get(assetId)?.pendingSyncCount ?? 0;
    }

    getAssetTransferActivity(assetId: string): CloudTransferActivity {
        if (
            window.windowRole?.isLinkedWindow() &&
            assetId === this._relayedAssetId
        ) {
            return this._relayedTransferActivity;
        }

        if (this._activeAssetId === assetId && this._liveSession) {
            return this._liveSession.transferActivity;
        }
        if (this._activeAssetId === assetId && this._cloudAdapter) {
            return this._cloudAdapter.transferActivity;
        }

        return (
            this._assetConnectionState.get(assetId)?.transferActivity ?? 'idle'
        );
    }

    getConnectionTrace(assetId: string): CloudAssetConnectionTraceEntry[] {
        return [...(this._assetConnectionState.get(assetId)?.trace ?? [])];
    }

    getCloudDebugSnapshot(): string {
        return this._buildCloudDebugSnapshot();
    }

    async copyCloudDebugSnapshot(): Promise<void> {
        try {
            await navigator.clipboard.writeText(this.getCloudDebugSnapshot());
        } catch (error) {
            console.error('Failed to copy cloud debug snapshot:', error);
            alert(
                'Clipboard access failed while copying cloud debug snapshot.'
            );
            throw error;
        }
    }

    /**
     * One-time repair: rewrite the live font-deps shard with the same
     * `buildFontDepsIndex` + `writeFontDepsYMap` path as cloud seed.
     * Requires every catalog glyph body to be loaded (not a sparse open).
     */
    rebuildFontDepsFromLoadedGlyphs(): boolean {
        const currentFont = window.fontManager?.currentFont;
        if (!currentFont?.isCloudBacked?.()) {
            alert('Open a cloud font first.');
            return false;
        }
        if (!this.canMutateCurrentAsset()) {
            alert('You cannot update font-deps on a read-only cloud font.');
            return false;
        }
        const fontJson = this._currentFontJson();
        const bridge = window.patchSyncEngine;
        if (!fontJson || !bridge?.syncCompleteFontDepsFromLoadedGlyphs) {
            alert('The current font is not ready.');
            return false;
        }
        const wrote = bridge.syncCompleteFontDepsFromLoadedGlyphs(fontJson);
        if (!wrote) {
            alert(
                'Cannot rebuild font-deps until every catalog glyph is loaded. Open the font without sparse hydration.'
            );
            return false;
        }
        const sourceCount = Object.keys(
            readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges
        ).length;
        alert(`Rebuilt font-deps from loaded glyphs (${sourceCount} sources).`);
        return true;
    }

    getCachedAssetRole(assetId: string): CloudAssetRole | null {
        return this._getCloudAdapter().getCachedAssetRole(assetId);
    }

    private _isCurrentFontOpenForAsset(assetId: string): boolean {
        const currentPath = String(window.fontManager?.currentFont?.path || '');
        return currentPath === assetId || currentPath === `cloud://${assetId}`;
    }

    private _handleBackgroundBridgeBootstrapFailure(
        assetId: string,
        error: unknown
    ): void {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
            '[CloudPlugin]',
            'Background cloud bridge bootstrap failed:',
            error
        );

        if (
            this._isCurrentFontOpenForAsset(assetId) &&
            (message === 'cloud sync timed out' ||
                message === 'cloud bridge bootstrap timed out')
        ) {
            this._updateConnectionStatus(assetId, 'connecting', message);
            void this.connectToRoom(assetId);
            return;
        }

        this._updateConnectionStatus(assetId, 'error', message);
    }

    getCurrentAssetRole(): CloudAssetRole | null {
        const assetId = this.getCurrentAssetIdForSharing();
        if (!assetId) {
            return null;
        }
        return this.getCachedAssetRole(assetId);
    }

    canMutateCurrentAsset(): boolean {
        const currentFont = window.fontManager?.currentFont;
        if (!currentFont?.isCloudBacked?.()) {
            return true;
        }
        const linked = window.windowRole?.isLinkedWindow?.() === true;
        if (linked) {
            // Main owns the cloud session: its role, access, sign-in and
            // outbox health decide, and an edit made while main is gone
            // would never reach the cloud.
            if (
                this._relayedCanMutate === false ||
                window.windowSync?.linkedReadOnly === true
            ) {
                return false;
            }
        }
        // A linked window has no session of its own: its connection status is
        // main's, relayed, and main keeps editing through a reconnect (a room
        // token renews every 15 minutes) while its outbox holds the edits.
        const sessionAllows =
            linked && this._relayedCanMutate !== null
                ? this._relayedCanMutate
                : this._sessionAllowsMutation();
        if (!sessionAllows) {
            return false;
        }
        const glyphName = window.glyphCanvas?.getCurrentGlyphName?.();
        // Text mode reports the sentinel string "undefined" from
        // getCurrentGlyphName. That must not lock the canvas: it blocked
        // double-click-to-edit while Cmd+Enter still worked. Only refuse
        // writes once a real sparse-hidden glyph is being edited.
        const editingSparseHiddenGlyph =
            !!window.glyphCanvas?.outlineEditor?.active &&
            !!glyphName &&
            glyphName !== 'undefined' &&
            window.patchSyncEngine?.hasSparseWorkingSet?.() &&
            window.patchSyncEngine.isSparseWorkingGlyphName?.(glyphName) ===
                false;
        if (editingSparseHiddenGlyph) {
            return false;
        }
        if (
            window.glyphCanvas?.outlineEditor?.active &&
            glyphName &&
            glyphName !== 'undefined' &&
            this._sparseWriteBlocked(glyphName)
        ) {
            return false;
        }
        return true;
    }

    /** The offline strip’s level in this window. */
    getOfflineLevel(): OfflineLevel {
        return window.windowRole?.isLinkedWindow?.()
            ? this._relayedOfflineLevel
            : this._offlineEditLimit.level;
    }

    private _onOfflineLevelChange(level: OfflineLevel): void {
        const assetId = this._activeAssetId;
        window.dispatchEvent(
            new CustomEvent(OFFLINE_LEVEL_EVENT, { detail: { assetId, level } })
        );
        if (!assetId) return;
        // Editing may have paused or resumed: let the UI check again.
        this._emitConnectionStatus(assetId);
    }

    private _reloadAfterOfflinePause(): void {
        console.log('Back online after editing paused: reloading');
        this._reloadWindow();
    }

    /** Role, access, connection and outbox health; nothing glyph-specific. */
    private _sessionAllowsMutation(): boolean {
        if (this._offlineEditLimit.paused) {
            return false;
        }
        const session = this._liveSession;
        if (session) {
            const accessRevoked =
                typeof session.accessRevoked === 'boolean'
                    ? session.accessRevoked
                    : session.getAccessSnapshot?.()?.accessRevoked === true;
            const reconnectForbidden =
                typeof session.reconnectForbidden === 'boolean'
                    ? session.reconnectForbidden
                    : session.getAccessSnapshot?.()?.reconnectForbidden ===
                      true;
            if (accessRevoked || reconnectForbidden) {
                return false;
            }
        }
        const connectionDetail = this._activeAssetId
            ? this.getAssetConnectionDetail(this._activeAssetId)
            : undefined;
        if (connectionDetail === 'tail_full') {
            return false;
        }
        const role = this.getCurrentAssetRole();
        if (role === 'viewer') {
            return false;
        }
        const walHealth = this._liveSession?.walHealth;
        if (this._liveSession) {
            if (walHealth !== 'ready') {
                return false;
            }
        } else if (this.connectionStatus !== 'connected') {
            return false;
        }
        if (
            this._eligibility &&
            missingRequiredCloudCapabilities(this._eligibility.capabilities)
                .length
        ) {
            return false;
        }
        return true;
    }

    /**
     * A working glyph whose composites or metrics-key inheritors are not
     * resident (a nested part such as `dieresiscomb`) stays read-only while
     * those are hydrated: promote it to a seed so its full family loads.
     */
    private _sparseWriteBlocked(glyphName: string): boolean {
        const blockers =
            window.patchSyncEngine?.listSparseWriteBlockers?.([glyphName]) ??
            [];
        if (!blockers.length) {
            return false;
        }
        const now = Date.now();
        if (
            !this._writeClosureHydrations.has(glyphName) &&
            now - (this._writeClosureAttemptAt.get(glyphName) ?? 0) > 10000
        ) {
            this._writeClosureHydrations.add(glyphName);
            this._writeClosureAttemptAt.set(glyphName, now);
            void this.ensureSparseHydration({
                glyphNames: [glyphName],
                purpose: 'ui'
            })
                .catch((error) => {
                    console.warn(
                        'CloudPlugin: write-closure hydration failed',
                        glyphName,
                        error
                    );
                })
                .finally(() => {
                    this._writeClosureHydrations.delete(glyphName);
                    window.glyphCanvas?.updatePropertyPanel?.();
                    window.glyphCanvas?.render?.();
                });
        }
        return true;
    }

    /**
     * Before a metrics key such as `=Z` is applied in a sparse session, load
     * every glyph it names. Returns false (and says why) when one stays on
     * the server, so the key is never stored without its value.
     */
    async prepareMetricsKeyInput(rawKey: string): Promise<boolean> {
        const bridge = window.patchSyncEngine;
        const missing =
            bridge?.listNonResidentMetricsKeyReferences?.(rawKey) ?? [];
        if (!missing.length) {
            return true;
        }
        try {
            await this.ensureSparseHydration({
                glyphNames: missing,
                purpose: 'ui'
            });
        } catch (error) {
            console.warn('CloudPlugin: metrics-key hydration failed', error);
        }
        const stillMissing =
            window.patchSyncEngine?.listNonResidentMetricsKeyReferences?.(
                rawKey
            ) ?? [];
        if (stillMissing.length) {
            showNotice(
                `“${stillMissing[0]}” could not be downloaded, so the metrics key was not changed.`
            );
            return false;
        }
        return true;
    }

    /**
     * Where an outbox row goes, decided synchronously when the engine
     * hands it over, so rows reach the session's per-document write chain
     * in the order they were made:
     * - `direct`: the session (live or attaching; its write-ahead log
     *   already takes rows) takes it now.
     * - `behind-kept`: a session is there, but rows kept while there was
     *   none are not all written yet; the row is kept behind them and
     *   written by the same flush.
     * - `no-session`: kept until a session is back.
     */
    private _outboxRowRoute():
        | { kind: 'direct' | 'behind-kept'; session: CloudLiveSession }
        | { kind: 'no-session' } {
        const session = this._liveSession ?? this._attachingSession;
        if (!session) {
            return { kind: 'no-session' };
        }
        if (keptSessionRowCount(this, this._outboxAssetId()) > 0) {
            return { kind: 'behind-kept', session };
        }
        return { kind: 'direct', session };
    }

    /**
     * Keep an outbox row behind the rows kept before it. With a session
     * there, the flush writing those rows writes it too, and the result is
     * that write's outcome. Without one, `CloudSessionMissingError` tells
     * the engine it is not durable yet, never that it is broken.
     */
    private _keepOutboxRow<T>(
        route: ReturnType<CloudPlugin['_outboxRowRoute']>,
        documentId: string,
        write: (session: CloudLiveSession) => Promise<T>
    ): Promise<T> {
        const assetId = this._outboxAssetId();
        const written = keepRowUntilSession<CloudLiveSession>(this, {
            assetId,
            documentId,
            write
        }) as Promise<T>;
        if (route.kind === 'no-session') {
            return Promise.reject(new CloudSessionMissingError(documentId));
        }
        if (assetId) {
            this._writeKeptRows(route.session, assetId);
        }
        return written;
    }

    private _outboxAssetId(): string | null {
        return this._activeAssetId ?? this._lastSessionAssetId ?? null;
    }

    /** Write the rows kept while there was no session into `session`. */
    private _writeKeptRows(session: CloudLiveSession, assetId: string): void {
        void writeKeptRowsIntoSession<CloudLiveSession>(
            this,
            session,
            assetId,
            {
                isCurrent: () =>
                    (this._liveSession ?? this._attachingSession) === session,
                refused: (documentId, error) => {
                    // The session refused the row itself (no envelope, too
                    // large): a real refusal, not the missing session.
                    console.error(
                        `CloudPlugin: the kept edit to ${documentId} was refused:`,
                        error
                    );
                    window.patchSyncEngine?.markDocumentBroken?.(
                        documentId,
                        error
                    );
                }
            }
        );
    }

    /**
     * Write a cloud packet's device outbox row. The engine calls this only
     * for a cloud-backed font. While a reconnect leaves no session (live or
     * attaching) the row is kept in memory, in order, and written when the
     * session is back; `CloudSessionMissingError` (a `CloudWalPersistError`)
     * tells the engine it is not durable yet, never that it is broken.
     */
    async persistOutgoingCloudUpdate(
        update: Uint8Array,
        collaborationMessage: CollaborationMessageEnvelope | null | undefined,
        documentId: string,
        dependsOn?: string[]
    ): Promise<boolean> {
        const route = this._outboxRowRoute();
        if (route.kind !== 'direct') {
            return this._keepOutboxRow(route, documentId, (next) =>
                next.persistOutgoingUpdate(
                    update,
                    collaborationMessage,
                    documentId,
                    dependsOn
                )
            );
        }
        return route.session.persistOutgoingUpdate(
            update,
            collaborationMessage,
            documentId,
            dependsOn
        );
    }

    /** Keep a held (not yet sent) burst in the device outbox. */
    async stageHeldCloudUpdate(
        update: Uint8Array,
        collaborationMessage: CollaborationMessageEnvelope,
        documentId: string,
        replaceId?: string | null
    ): Promise<boolean> {
        const route = this._outboxRowRoute();
        if (route.kind !== 'direct') {
            return this._keepOutboxRow(route, documentId, (next) =>
                next.stageHeldUpdate(
                    update,
                    collaborationMessage,
                    documentId,
                    replaceId
                )
            );
        }
        return route.session.stageHeldUpdate(
            update,
            collaborationMessage,
            documentId,
            replaceId
        );
    }

    /** Drop a held burst's outbox row once its merged row is written. */
    async dropStagedCloudUpdate(
        documentId: string,
        clientTransactionId: string
    ): Promise<void> {
        const route = this._outboxRowRoute();
        if (route.kind === 'direct') {
            await route.session.dropStagedUpdate(
                documentId,
                clientTransactionId
            );
            return;
        }
        if (keptSessionRowCount(this, this._outboxAssetId()) === 0) {
            // No session and nothing kept: the staged row is in no outbox.
            return;
        }
        // Its staged row is kept too: drop it after that is written.
        const dropped = this._keepOutboxRow(route, documentId, (next) =>
            next
                .dropStagedUpdate(documentId, clientTransactionId)
                .then(() => true)
        );
        if (route.kind === 'behind-kept') {
            await dropped;
        } else {
            // Not durable yet is not an error for a drop.
            dropped.catch(() => undefined);
        }
    }

    async persistCloudMutationIntent(
        documentIds: string[],
        intentBytes?: Uint8Array | null
    ): Promise<boolean> {
        if (!this._liveSession) {
            return false;
        }
        return this._liveSession.persistMutationIntents(
            documentIds,
            intentBytes
        );
    }

    async replayPendingOfflinePublishes(): Promise<void> {
        await this._liveSession?.replayPendingOfflinePublishes();
    }

    async waitForCloudGlyphDurability(): Promise<{
        durable: boolean;
        reason?: string;
        pendingCount?: number;
    }> {
        if (!this._liveSession) {
            return { durable: false, reason: 'no-live-session' };
        }
        return this._liveSession.waitForGlyphAndDepsDurability();
    }

    getLiveAccessSnapshot(): {
        role: CloudAssetRole | null;
        canMutate: boolean;
        connectionStatus: string;
        connectionDetail?: string;
        accessRevoked: boolean;
        reconnectForbidden: boolean;
        lastClose: { code: number; reason: string } | null;
        lastServerError: { message: string; code?: string } | null;
        openSocketCount: number;
        roomToken?: string | null;
        roomUrl: string | null;
        adapters: Array<{
            documentId: string;
            status: string;
            wsReadyState: number | null;
        }>;
    } {
        const sessionSnapshot = this._liveSession?.getAccessSnapshot();
        const role = this.getCurrentAssetRole();
        const accessRevoked = sessionSnapshot?.accessRevoked === true;
        const reconnectForbidden = sessionSnapshot?.reconnectForbidden === true;
        return {
            role,
            canMutate: this.canMutateCurrentAsset(),
            connectionStatus: this.connectionStatus,
            connectionDetail: this._activeAssetId
                ? this.getAssetConnectionDetail(this._activeAssetId)
                : undefined,
            accessRevoked,
            reconnectForbidden,
            lastClose: sessionSnapshot?.lastClose ?? null,
            lastServerError: sessionSnapshot?.lastServerError ?? null,
            openSocketCount: sessionSnapshot?.openSocketCount ?? 0,
            roomToken: sessionSnapshot?.roomToken ?? null,
            roomUrl: sessionSnapshot?.roomUrl ?? null,
            adapters: (sessionSnapshot?.adapters || []).map((adapter) => ({
                documentId: adapter.documentId,
                status: adapter.status,
                wsReadyState: adapter.wsReadyState
            }))
        };
    }

    probeUnauthorizedLiveWrite(): boolean {
        return this._liveSession?.probeUnauthorizedLiveWrite() === true;
    }

    hasConnectionProblem(assetId: string): boolean {
        const status = this.getAssetConnectionStatus(assetId);
        if (status === 'error') {
            return true;
        }

        if (
            status === 'connecting' ||
            status === 'authenticating' ||
            status === 'syncing' ||
            status === 'disconnected'
        ) {
            return (
                this._assetConnectionState.get(assetId)?.everConnected ===
                    true ||
                this._activeAssetId === assetId ||
                this._isCurrentFontOpenForAsset(assetId)
            );
        }

        return false;
    }

    private _updateConnectionStatus(
        assetId: string,
        status: CloudConnectionStatus,
        detail?: string
    ): void {
        const record = this._getOrCreateAssetConnectionRecord(assetId);
        record.status = status;
        if (detail) {
            record.detail = detail;
        } else {
            delete record.detail;
        }
        record.trace.push({
            timestamp: Date.now(),
            status,
            ...(detail ? { detail } : {})
        });
        if (record.trace.length > 50) {
            record.trace.splice(0, record.trace.length - 50);
        }

        if (status === 'connected') {
            record.everConnected = true;
        }
        if (
            assetId === this._activeAssetId &&
            this._liveSession &&
            !window.windowRole?.isLinkedWindow?.() &&
            (status === 'disconnected' ||
                (status === 'connected' &&
                    (!this._liveSession.coreAdapter ||
                        this._liveSession.coreAdapter.status === 'connected')))
        ) {
            this._offlineEditLimit.noteStatus(status);
        }
        if (status !== 'error') {
            delete record.lastAlertedError;
        } else if (detail === CLOUD_ASSET_DELETED_MESSAGE) {
            this.handleDeletedAsset(assetId, detail);
        }

        this._emitConnectionStatus(assetId, {
            notifyBootstrapReady: status === 'connected'
        });
    }

    private _updatePendingSyncCount(assetId: string, count: number): void {
        const normalized = Math.max(0, count);
        const existing = this._assetConnectionState.get(assetId);
        if (existing && existing.pendingSyncCount === normalized) {
            return;
        }
        this._getOrCreateAssetConnectionRecord(assetId).pendingSyncCount =
            normalized;
        this._emitConnectionStatus(assetId);
    }

    private _emitConnectionStatus(
        assetId: string,
        options?: { notifyBootstrapReady?: boolean }
    ): void {
        const status = this.getAssetConnectionStatus(assetId);
        const detail = this.getAssetConnectionDetail(assetId);
        const pendingSyncCount = this.getAssetPendingSyncCount(assetId);
        const transferActivity = this.getAssetTransferActivity(assetId);

        if (window.windowRole?.isMainWindow()) {
            window.windowSync?.broadcastCloudConnectionStatus?.(
                this._buildRelayConnectionState(assetId)
            );
            if (options?.notifyBootstrapReady) {
                window.windowSync?.notifyCloudBootstrapReady?.();
            }
        }

        window.dispatchEvent(
            new CustomEvent('cloudConnectionStatusChanged', {
                detail: {
                    assetId,
                    status,
                    detail,
                    pendingSyncCount,
                    transferActivity
                }
            })
        );
    }

    private _updateTransferActivity(
        assetId: string,
        activity: CloudTransferActivity
    ): void {
        const existing = this._assetConnectionState.get(assetId);
        if (existing && existing.transferActivity === activity) {
            return;
        }
        this._getOrCreateAssetConnectionRecord(assetId).transferActivity =
            activity;
        this._emitConnectionStatus(assetId);
    }

    private _getCloudAssetSizePolicy(): {
        maxCloudAssetBytes: number;
        warningCloudAssetBytes: number;
    } | null {
        const maxCloudAssetBytes = Number(
            this._eligibility?.maxCloudAssetBytes ?? 0
        );
        const warningCloudAssetBytes = Number(
            this._eligibility?.warningCloudAssetBytes ?? 0
        );
        if (
            !Number.isFinite(maxCloudAssetBytes) ||
            maxCloudAssetBytes <= 0 ||
            !Number.isFinite(warningCloudAssetBytes) ||
            warningCloudAssetBytes <= 0
        ) {
            return null;
        }
        return {
            maxCloudAssetBytes,
            warningCloudAssetBytes: Math.min(
                maxCloudAssetBytes,
                warningCloudAssetBytes
            )
        };
    }

    private _setAssetEstimatedBytes(assetId: string, byteLength: number): void {
        if (!Number.isFinite(byteLength) || byteLength <= 0) {
            this._assetEstimatedBytesByAssetId.delete(assetId);
        } else {
            this._assetEstimatedBytesByAssetId.set(assetId, byteLength);
        }

        if (this._activeAssetId === assetId) {
            void window.fontManager?.updateFontDisplay?.();
        }
    }

    private _stopTrackingActiveAssetSize(): void {
        if (this._activeAssetSizeRecomputeTimer !== null) {
            window.clearTimeout(this._activeAssetSizeRecomputeTimer);
            this._activeAssetSizeRecomputeTimer = null;
        }
        const previousBridge = this._activeAssetSizeBridge;
        if (previousBridge && this._activeAssetSizeListener) {
            const bridge = previousBridge as PatchSyncEngine & {
                offCommittedChange?: (cb: CommittedChangeListener) => void;
            };
            bridge.offCommittedChange?.(this._activeAssetSizeListener);
            if (this._catalogListener) {
                bridge.offCommittedChange?.(this._catalogListener);
            }
            if (this._glyphCatchUpListener) {
                bridge.offCommittedChange?.(this._glyphCatchUpListener);
            }
            if (this._residentClosureListener) {
                bridge.offCommittedChange?.(this._residentClosureListener);
            }
            if (this._coreHydratedListener) {
                previousBridge.offCoreHydrated?.(this._coreHydratedListener);
            }
        }
        this._glyphRevisionFeedUnsubscribe?.();
        this._glyphRevisionFeedUnsubscribe = null;
        this._seenGlyphRevisions.clear();
        this._glyphRevisionSnapshotReady = false;
        this._activeAssetSizeBridge = null;
        this._activeAssetSizeListener = null;
        this._catalogListener = null;
        this._glyphCatchUpListener = null;
        this._residentClosureListener = null;
        if (this._catalogClosureListener) {
            window.removeEventListener(
                'cloud-catalog-resident-closure',
                this._catalogClosureListener
            );
            this._catalogClosureListener = null;
        }
        if (this._residentClosureOnlineListener) {
            window.removeEventListener(
                'online',
                this._residentClosureOnlineListener
            );
            this._residentClosureOnlineListener = null;
        }
        this._transitionResidentClosure({ kind: 'idle' });
        this._glyphCatchUpStates.clear();
        (previousBridge ?? window.patchSyncEngine)?.clearGlyphCatchUps?.();
        if (this._glyphCatchUpRetryTimer !== null) {
            window.clearTimeout(this._glyphCatchUpRetryTimer);
            this._glyphCatchUpRetryTimer = null;
        }
        if (this._assetLimitsRefreshTimer !== null) {
            window.clearTimeout(this._assetLimitsRefreshTimer);
            this._assetLimitsRefreshTimer = null;
        }
        this._pendingCatalogProjection = null;
        this._isSyncingCatalog = false;
        this._coreHydratedListener = null;
    }

    private _recomputeActiveAssetSize(): void {
        this._activeAssetSizeRecomputeTimer = null;
        if (!this._activeAssetId || !this._activeAssetSizeBridge) {
            return;
        }

        const bridge = this._activeAssetSizeBridge as PatchSyncEngine & {
            encodeBridgeState?: () => Uint8Array;
            getEstimatedLiveEncodedBytes?: () => number;
        };
        const estimated = bridge.getEstimatedLiveEncodedBytes?.() ?? 0;
        const policy = this._getCloudAssetSizePolicy();
        if (
            shouldExactEncodeAssetSize(
                estimated,
                policy?.maxCloudAssetBytes,
                policy?.warningCloudAssetBytes
            )
        ) {
            const encodedState = bridge.encodeBridgeState?.();
            if (encodedState) {
                this._setAssetEstimatedBytes(
                    this._activeAssetId,
                    encodedState.length
                );
                return;
            }
        }
        if (estimated > 0) {
            this._setAssetEstimatedBytes(this._activeAssetId, estimated);
        }
    }

    private _scheduleActiveAssetSizeRecompute(): void {
        if (this._activeAssetSizeRecomputeTimer !== null) {
            return;
        }

        this._activeAssetSizeRecomputeTimer = window.setTimeout(() => {
            this._recomputeActiveAssetSize();
        }, 100);
    }

    private _startTrackingActiveAssetSize(
        assetId: string,
        bridge: PatchSyncEngine
    ): void {
        this._stopTrackingActiveAssetSize();
        if (this._activeAssetId !== assetId) {
            this._offlineEditLimit.reset();
        }
        this._activeAssetId = assetId;
        this._activeAssetSizeBridge = bridge;
        this._activeAssetSizeListener = () => {
            this._scheduleActiveAssetSizeRecompute();
        };
        (
            bridge as PatchSyncEngine & {
                onCommittedChange?: (cb: CommittedChangeListener) => void;
            }
        ).onCommittedChange?.(this._activeAssetSizeListener);
        this._catalogListener = this._syncCatalogFromCommittedChange;
        (
            bridge as PatchSyncEngine & {
                onCommittedChange?: (cb: CommittedChangeListener) => void;
            }
        ).onCommittedChange?.(this._catalogListener);
        this._glyphCatchUpListener = this._syncGlyphCatchUpFromCommittedChange;
        (
            bridge as PatchSyncEngine & {
                onCommittedChange?: (cb: CommittedChangeListener) => void;
            }
        ).onCommittedChange?.(this._glyphCatchUpListener);
        this._residentClosureListener = (entries, context) => {
            if (context.origin !== 'remote') {
                return;
            }
            if (
                !committedChangeAffectsResidentClosure(
                    entries,
                    context.documentId
                )
            ) {
                return;
            }
            this._scheduleResidentClosureHydration(0);
        };
        (
            bridge as PatchSyncEngine & {
                onCommittedChange?: (cb: CommittedChangeListener) => void;
            }
        ).onCommittedChange?.(this._residentClosureListener);
        this._coreHydratedListener = () => {
            if (bridge.hasSparseWorkingSet?.()) {
                return;
            }
            this._catchUpFromCoreRevisionMap();
        };
        bridge.onCoreHydrated?.(this._coreHydratedListener);
        // Glyph revisions come from font-core's feed. The first page is a
        // snapshot: only glyphs this window holds or edits and that are out
        // of date are fetched. Later pages name glyphs that changed.
        this._glyphRevisionFeedUnsubscribe =
            bridge.onGlyphRevisionFeed?.((glyphIds, { initial }) => {
                if (initial) {
                    if (bridge.hasSparseWorkingSet?.()) {
                        this._seenGlyphRevisions =
                            buildGlyphRevisionTokenMap(bridge);
                        this._glyphRevisionSnapshotReady = true;
                        return;
                    }
                    // `_catchUpFromCoreRevisionMap` builds `_seenGlyphRevisions`
                    // once and sets `_glyphRevisionSnapshotReady = true`
                    // without treating the initial snapshot as `changed`.
                    this._glyphRevisionSnapshotReady = false;
                    this._catchUpFromCoreRevisionMap();
                    return;
                }
                if (
                    this._glyphRevisionSnapshotReady &&
                    Array.isArray(glyphIds) &&
                    glyphIds.length > 0
                ) {
                    const getRevisionToken = (
                        bridge as PatchSyncEngine & {
                            getGlyphRevisionToken?: (
                                glyphId: string
                            ) => string | undefined;
                        }
                    ).getGlyphRevisionToken;
                    let tokenMap: Map<string, string>;
                    if (typeof getRevisionToken === 'function') {
                        tokenMap = new Map<string, string>();
                        for (const glyphId of glyphIds) {
                            if (!glyphId || tokenMap.has(glyphId)) {
                                continue;
                            }
                            const revision = getRevisionToken.call(
                                bridge,
                                glyphId
                            );
                            if (revision) {
                                tokenMap.set(glyphId, revision);
                            }
                        }
                    } else {
                        tokenMap = buildGlyphRevisionTokenMap(bridge);
                    }
                    const changed: string[] = [];
                    const seenChanged = new Set<string>();
                    for (const glyphId of glyphIds) {
                        if (!glyphId || seenChanged.has(glyphId)) {
                            continue;
                        }
                        const revision = tokenMap.get(glyphId);
                        if (revision) {
                            const prev = this._seenGlyphRevisions.get(glyphId);
                            this._seenGlyphRevisions.set(glyphId, revision);
                            if (
                                prev !== revision ||
                                (typeof bridge.glyphHasCatchUpRevision ===
                                    'function' &&
                                    !bridge.glyphHasCatchUpRevision(
                                        glyphDocumentId(glyphId),
                                        revision
                                    ))
                            ) {
                                seenChanged.add(glyphId);
                                changed.push(glyphId);
                            }
                        } else {
                            seenChanged.add(glyphId);
                            changed.push(glyphId);
                        }
                    }
                    if (changed.length) {
                        this._enqueueGlyphCatchUp(
                            changed,
                            {
                                includeUnloaded:
                                    bridge.hasSparseWorkingSet?.() !== true
                            },
                            tokenMap
                        );
                    }
                    return;
                }
                this._catchUpFromCoreRevisionMap();
            }) ?? null;
        this._catalogClosureListener = () => {
            this._scheduleResidentClosureHydration(0);
        };
        window.addEventListener(
            'cloud-catalog-resident-closure',
            this._catalogClosureListener
        );
        this._residentClosureOnlineListener = () => {
            this._resumeResidentClosureIfRecoverable();
        };
        window.addEventListener('online', this._residentClosureOnlineListener);
        this._recomputeActiveAssetSize();
        this._catchUpMissingCatalogGlyphs();
    }

    private async _ensureCloudSizePolicy(): Promise<{
        maxCloudAssetBytes: number;
        warningCloudAssetBytes: number;
    } | null> {
        if (!this._getCloudAssetSizePolicy()) {
            await this.checkEligibility();
        }
        return this._getCloudAssetSizePolicy();
    }

    private _warnBeforeNearLimitCloudSave(seed: {
        byteLength: number;
        shards?: EncodedShard[];
        fontJson?: Record<string, unknown>;
    }): void {
        const pieceGate = evaluateShardSizes(
            (seed.shards ?? []).map((shard) => ({
                documentId: shard.documentId,
                byteLength: shard.bytes.byteLength
            }))
        );
        const worstPiece = worstCloudPieceSizeReport(pieceGate);
        if (worstPiece?.status === 'warning') {
            const state = cloudPieceSizeWarningState(worstPiece, {
                kind: 'save',
                glyphName: glyphNameForCloudDocument(
                    seed.fontJson,
                    worstPiece.documentId
                )
            });
            const proceed = window.confirm(
                `${state.title} Continue saving to cloud?`
            );
            if (!proceed) {
                throw new Error(
                    'Cloud save cancelled near the current size limit'
                );
            }
            return;
        }

        const policy = this._getCloudAssetSizePolicy();
        if (!policy || seed.byteLength < policy.warningCloudAssetBytes) {
            return;
        }
        if (seed.byteLength > policy.maxCloudAssetBytes) {
            return;
        }

        const proceed = window.confirm(
            `This font is near the current cloud size limit (${formatCloudByteCount(seed.byteLength)} of ${formatCloudByteCount(policy.maxCloudAssetBytes)}). Cloud editing may stop working if it grows further. Continue saving to cloud?`
        );
        if (!proceed) {
            throw new Error('Cloud save cancelled near the current size limit');
        }
    }

    private _buildRelayConnectionState(assetId: string | null): {
        assetId: string | null;
        status: CloudConnectionStatus;
        detail?: string;
        pendingSyncCount?: number;
        transferActivity?: CloudTransferActivity;
        canMutate?: boolean;
        notice?: CloudAssetNotice;
        offlineLevel?: OfflineLevel;
        readOnlyReason?: string | null;
    } {
        const status = assetId
            ? this.getAssetConnectionStatus(assetId)
            : this.connectionStatus;
        const detail = assetId
            ? this.getAssetConnectionDetail(assetId)
            : undefined;
        const notice = assetId
            ? this._assetNoticeByAssetId.get(assetId)
            : undefined;
        return {
            assetId,
            status,
            ...(assetId
                ? {
                      pendingSyncCount: this.getAssetPendingSyncCount(assetId),
                      transferActivity: this.getAssetTransferActivity(assetId)
                  }
                : {}),
            ...(assetId && assetId === this._activeAssetId
                ? {
                      canMutate: this._sessionAllowsMutation(),
                      offlineLevel: this._offlineEditLimit.level,
                      readOnlyReason: this._engineReadOnlyReason()
                  }
                : {}),
            ...(notice ? { notice } : {}),
            ...(detail ? { detail } : {})
        };
    }

    getRelayConnectionState(): {
        assetId: string | null;
        status: CloudConnectionStatus;
        detail?: string;
        pendingSyncCount?: number;
        transferActivity?: CloudTransferActivity;
        canMutate?: boolean;
        notice?: CloudAssetNotice;
        offlineLevel?: OfflineLevel;
        readOnlyReason?: string | null;
    } {
        return this._buildRelayConnectionState(this._activeAssetId);
    }

    applyRelayedConnectionState(state: {
        assetId: string | null;
        status: string;
        detail?: string;
        pendingSyncCount?: number;
        transferActivity?: CloudTransferActivity;
        canMutate?: boolean;
        notice?: CloudAssetNotice;
        offlineLevel?: OfflineLevel;
        readOnlyReason?: string | null;
    }): void {
        if (window.windowRole?.isMainWindow()) {
            return;
        }
        // Main decides whether this user may write; this window's engine
        // refuses local edits exactly while main's does. A message without
        // the field carries no verdict (a status for another font).
        if (state.readOnlyReason !== undefined) {
            window.patchSyncEngine?.setReadOnly?.(state.readOnlyReason);
        }
        if (state.offlineLevel !== undefined) {
            const offlineLevel: OfflineLevel =
                state.offlineLevel === 'offline' ||
                state.offlineLevel === 'paused'
                    ? state.offlineLevel
                    : 'none';
            if (offlineLevel !== this._relayedOfflineLevel) {
                this._relayedOfflineLevel = offlineLevel;
                window.dispatchEvent(
                    new CustomEvent(OFFLINE_LEVEL_EVENT, {
                        detail: { assetId: state.assetId, level: offlineLevel }
                    })
                );
            }
        }
        if (state.assetId) {
            this.setAssetNotice(state.assetId, state.notice ?? null);
        }

        this._relayedAssetId = state.assetId;
        this._relayedCanMutate =
            typeof state.canMutate === 'boolean' ? state.canMutate : null;
        this._relayedConnectionStatus = state.status as CloudConnectionStatus;
        this._relayedConnectionDetail = state.detail;
        this._relayedPendingSyncCount = Math.max(
            0,
            Number(state.pendingSyncCount ?? 0)
        );
        this._relayedTransferActivity =
            state.transferActivity === 'sending' ||
            state.transferActivity === 'receiving'
                ? state.transferActivity
                : 'idle';

        if (state.assetId) {
            const record = this._getOrCreateAssetConnectionRecord(
                state.assetId
            );
            record.status = this._relayedConnectionStatus;
            if (state.detail) {
                record.detail = state.detail;
            } else {
                delete record.detail;
            }
            record.pendingSyncCount = this._relayedPendingSyncCount;
            record.transferActivity = this._relayedTransferActivity;
        }

        if (
            state.assetId &&
            this._relayedConnectionStatus === 'error' &&
            state.detail === CLOUD_ASSET_DELETED_MESSAGE
        ) {
            this.handleDeletedAsset(state.assetId, state.detail);
        }

        window.dispatchEvent(
            new CustomEvent('cloudConnectionStatusChanged', {
                detail: {
                    assetId: state.assetId,
                    status: this._relayedConnectionStatus,
                    detail: state.detail,
                    pendingSyncCount: this._relayedPendingSyncCount,
                    transferActivity: this._relayedTransferActivity
                }
            })
        );
    }

    /**
     * Relay a linked window's edit to the room from main. Its queue place
     * is taken now; its outbox row is written in its document's write
     * chain, in call order with this window's own rows. The result settles
     * true once that row is durable on this device, and false when it is
     * not (kept in the WAL's memory after a storage failure, refused, or
     * there was nothing to relay: not main, or a font not in the cloud).
     * A row kept until a session is back settles when it is written. It
     * never rejects; failures are reported here.
     */
    relayPeerWindowUpdateToCloud(
        update: Uint8Array,
        collaborationMessage: CloudAdapter['sendForwardedUpdate'] extends (
            update: Uint8Array,
            collaborationMessage?: infer T
        ) => void
            ? T
            : never,
        documentId?: string,
        dependsOn?: string[]
    ): Promise<boolean> {
        if (!window.windowRole?.isMainWindow()) {
            return Promise.resolve(false);
        }
        const resolvedDocumentId = documentId || FONT_CORE_DOCUMENT_ID;
        const report = (error: Error, refused: boolean) => {
            console.error(
                `Cloud durability persist failed for a linked-window edit of ${resolvedDocumentId}:`,
                error
            );
            if (refused) {
                // The edit is in no copy but the linked window’s: this
                // document is incomplete from here on, so stop it loudly.
                window.patchSyncEngine?.markDocumentBroken?.(
                    resolvedDocumentId,
                    error
                );
            }
            window.dispatchEvent(
                new CustomEvent('cloud-persist-failed', {
                    detail: {
                        documentId,
                        reason: error.message,
                        storageFull: false
                    }
                })
            );
        };
        // While the session attaches, its queue and write-ahead log already
        // take edits; a relay waits in them like this window’s own edits.
        const session = this._liveSession ?? this._attachingSession;
        const assetId = this._outboxAssetId();
        if (!session || keptSessionRowCount(this, assetId) > 0) {
            if (
                !session &&
                window.fontManager?.currentFont?.isCloudBacked?.() !== true
            ) {
                // A font that is not in the cloud has no room to relay to.
                return Promise.resolve(false);
            }
            // A reconnect left no session (or rows kept meanwhile still
            // wait): the edit is kept here, in order, and relayed when the
            // session is back. Not durable yet; never a broken document.
            // The result settles once the kept relay is written: true when
            // its row is durable on this device.
            const written = keepRowUntilSession<CloudLiveSession>(this, {
                assetId,
                documentId: resolvedDocumentId,
                // `false` is a row kept in the WAL's memory (storage
                // trouble): written, only not durable yet.
                write: (next) =>
                    next.relayForwardedUpdate(
                        update,
                        collaborationMessage,
                        documentId,
                        dependsOn
                    )
            }).then(
                (durable) => durable === true,
                // A refused kept row is reported by `_writeKeptRows`; a
                // storage failure leaves it in the WAL's memory.
                () => false
            );
            if (session) {
                // The connection is back: it waits only behind the rows
                // kept before it, written by the same flush. Not a failure.
                if (assetId) {
                    this._writeKeptRows(session, assetId);
                }
                return written;
            }
            report(
                new Error(
                    `The linked-window edit of ${resolvedDocumentId} is kept in this window until the cloud connection is back; it isn’t stored on this device yet.`
                ),
                false
            );
            return written;
        }
        // The engine releases the relay's staged row once this settles
        // true: only then is the merged row durable in the device outbox.
        return session
            .relayForwardedUpdate(
                update,
                collaborationMessage,
                documentId,
                dependsOn
            )
            .then(
                (durable) => {
                    if (!durable) {
                        // Queued, and kept in memory until storage recovers.
                        report(
                            new Error(
                                `The linked-window edit of ${resolvedDocumentId} is queued but could not be stored on this device yet.`
                            ),
                            false
                        );
                    }
                    return durable;
                },
                (error: unknown) => {
                    report(
                        error instanceof Error
                            ? error
                            : new Error(String(error)),
                        true
                    );
                    return false;
                }
            );
    }

    getId(): string {
        return 'cloud';
    }

    getName(): string {
        return 'Cloud';
    }

    getIcon(): string {
        return '<span class="material-symbols-outlined">cloud</span>';
    }

    isVisibleInUI(): boolean {
        return CLOUD_PLUGIN_UI_ENABLED;
    }

    canSave(): boolean {
        return true;
    }

    async prepareToSave(): Promise<void> {
        await this._refreshOwnedCatalogAndSizes();
    }

    /**
     * What stops the current font from being saved to the cloud as a new
     * font, known before any upload starts. Save As shows it on the Cloud
     * choice; prepareToSeed refuses with the same reasons.
     */
    async getSaveAsBlocker(): Promise<CloudSaveAsBlocker | null> {
        const eligibility = await this.checkEligibility();
        const maxGlyphs = eligibility?.maxGlyphsPerFont ?? null;
        const glyphCount = this._liveGlyphCount();
        if (maxGlyphs !== null && glyphCount > maxGlyphs) {
            const count = glyphCount.toLocaleString('en-US');
            const max = maxGlyphs.toLocaleString('en-US');
            return {
                note: `Too many glyphs for your plan (${count} of ${max})`,
                title: `Cloud save blocked: this font has ${glyphCount} glyphs, and your plan allows ${maxGlyphs} glyphs per cloud font.`
            };
        }
        if (eligibility?.capabilities) {
            const missingCaps = missingRequiredCloudCapabilities(
                eligibility.capabilities
            );
            if (missingCaps.length) {
                return {
                    note: 'The cloud doesn’t support this version of Counterpunch yet',
                    title: `Cloud save blocked: the server is missing capabilities (${missingCaps.join(', ')}).`
                };
            }
        }
        // Only a font opened from the cloud can have glyphs still on the server.
        if (this.getCurrentAssetIdForSharing()) {
            const gate = this.getStationTopologyGate();
            if (!gate.allowed) {
                return {
                    note: 'This font isn’t fully downloaded',
                    title: window.patchSyncEngine?.hasSparseWorkingSet?.()
                        ? 'Cloud save blocked: this font is only partly downloaded. Reopen it with all glyphs to save a copy.'
                        : 'Cloud save blocked: some glyphs are still downloading. Try again once every glyph is loaded.'
                };
            }
        }
        return null;
    }

    private _consumePreparedSeed(): CloudPreparedSeedShards | null {
        const prepared = this._lastPreparedSeed;
        this._lastPreparedSeed = null;
        return prepared;
    }

    async prepareToSeed(): Promise<void> {
        this._lastPreparedSeed = null;
        await flushPendingCloudSaveMutations();
        const fontJson = this._currentFontJson();
        if (!fontJson) {
            return;
        }
        const blocker = await this.getSaveAsBlocker();
        if (blocker) {
            throw new Error(blocker.title);
        }
        const owned = applyCloudOwnedData(fontJson);
        window.patchSyncEngine?.syncCloudOwnedProjection?.(owned);
        const incomplete = incompleteCloudSeedReason(fontJson);
        if (incomplete) {
            throw new Error(incomplete);
        }
        const wroteDeps =
            window.patchSyncEngine?.syncCompleteFontDepsFromLoadedGlyphs?.(
                fontJson
            );
        if (wroteDeps === false) {
            throw new Error(
                'Cloud seed blocked: font-deps could not be rebuilt from loaded glyphs.'
            );
        }
        const gate = await this.canAddGlyphs(0);
        if (!gate.allowed) {
            throw new Error(
                gate.reason || 'Cloud seed blocked: glyph quota exceeded.'
            );
        }
        // New cloud fonts use room layout 2: features, the catalog and
        // kerning in their own rooms, so font-core stays small.
        window.patchSyncEngine?.adoptRoomLayout?.(
            chooseRoomLayout(roomLayoutCounts(fontJson)),
            { seedsWholeAsset: true }
        );
        // Every part must fit what the cloud can store and compact.
        const bridge = window.patchSyncEngine;
        const shards = bridge?.encodeDocumentSetForSeed?.() ?? [];
        const problems = findRoomsThatDoNotFit(shards, {
            glyphName: (documentId) =>
                glyphNameForCloudDocument(fontJson, documentId)
        });
        if (problems.length) {
            throw new Error(roomFitRefusalMessage(problems));
        }
        if (bridge && shards.length) {
            this._lastPreparedSeed = {
                bridge,
                shards,
                changeVersion: window.fontManager?.currentFont?.changeVersion
            };
        }
    }

    async canAddGlyphs(
        additionalGlyphCount: number
    ): Promise<CanAddGlyphsResult> {
        const additional = Math.max(0, Math.floor(additionalGlyphCount) || 0);
        const assetId = this.getCurrentAssetIdForSharing();
        if (assetId) {
            const limits = await this._fetchAssetLimits(assetId);
            if (!limits) {
                return { allowed: false, reason: 'Cloud limits unavailable' };
            }
            return this._glyphAddGate(additional, limits);
        }
        await this.checkEligibility();
        return this._glyphAddGate(additional, this._assetLimits);
    }

    getCachedCanAddGlyphs(additionalGlyphCount: number): CanAddGlyphsResult {
        return this._glyphAddGate(
            Math.max(0, Math.floor(additionalGlyphCount) || 0),
            this._assetLimits
        );
    }

    canSubmitCollabUpdate(
        requests: CollabSubmitRequest[]
    ): CollabSubmitDecision {
        const max = Math.min(
            this._assetLimits?.maxShardBytes ?? MAX_SHARD_BYTES,
            MAX_SHARD_BYTES
        );
        const maxPacket = Math.min(
            this._assetLimits?.maxPacketBytes ?? MAX_YJS_PACKET_BYTES,
            MAX_YJS_PACKET_BYTES
        );
        return evaluateCollabSubmit(requests, {
            maxShardBytes: max,
            maxPacketBytes: maxPacket
        });
    }

    notifyCollabSubmitRejected(decision: CollabSubmitDecision): void {
        const message = formatCollabSubmitRejection(decision);
        if (!message) {
            return;
        }
        window.dispatchEvent(
            new CustomEvent('collab-capacity-rejected', { detail: decision })
        );
        alert(message);
    }

    private _liveGlyphCount(): number {
        const bridge = window.patchSyncEngine;
        if (bridge?.hasSparseWorkingSet?.()) {
            bridge.refreshOwnedCatalogFromYDoc?.();
            if (typeof bridge.listLiveCatalogGlyphIds === 'function') {
                return bridge.listLiveCatalogGlyphIds().length;
            }
            const owned = catalogFromCoreJson(
                this._currentFontJson() ||
                    getCloudFontJsonFromBridge(bridge) ||
                    {}
            );
            if (owned) {
                return liveCatalogGlyphIds(owned.glyphCatalog).length;
            }
        }
        const model = window.currentFontModel;
        if (model && Array.isArray(model.glyphs)) {
            return model.glyphs.length;
        }
        return listGlyphRecords(this._currentFontJson() || {}).length;
    }

    private _resolveMaxGlyphsPerFont(
        limits?: CloudAssetLimits | null
    ): number | null {
        if (
            limits &&
            Object.prototype.hasOwnProperty.call(limits, 'maxGlyphsPerFont')
        ) {
            return limits.maxGlyphsPerFont;
        }
        if (
            this._assetLimits &&
            Object.prototype.hasOwnProperty.call(
                this._assetLimits,
                'maxGlyphsPerFont'
            )
        ) {
            return this._assetLimits.maxGlyphsPerFont;
        }
        if (
            this._eligibility &&
            Object.prototype.hasOwnProperty.call(
                this._eligibility,
                'maxGlyphsPerFont'
            )
        ) {
            return this._eligibility.maxGlyphsPerFont ?? null;
        }
        return null;
    }

    private _glyphAddGate(
        additionalGlyphCount: number,
        limits?: CloudAssetLimits | null
    ): CanAddGlyphsResult {
        const max = this._resolveMaxGlyphsPerFont(limits);
        if (max === null) {
            return { allowed: true, remaining: null };
        }
        const liveCount = this._liveGlyphCount();
        const liveRemaining = Math.max(0, max - liveCount);
        const serverRemaining = limits?.remainingGlyphs;
        const remaining =
            typeof serverRemaining === 'number'
                ? Math.min(liveRemaining, serverRemaining)
                : liveRemaining;
        const allowed = additionalGlyphCount <= remaining;
        return {
            allowed,
            remaining,
            reason: allowed
                ? undefined
                : `Glyph limit reached (${liveCount}/${max})`
        };
    }

    stripOwnedFontData<T>(fontJson: T): T {
        return stripOwnedFontData(fontJson);
    }

    async handleSaveAs(name: string): Promise<boolean> {
        try {
            await this._runExclusiveCloudIo('save', () => this.saveAs(name));
            return true;
        } catch (error) {
            if (isTransferCancelled(error)) {
                return false;
            }
            throw error;
        }
    }

    async handleOpenPath(path: string): Promise<boolean> {
        if (!path.startsWith('cloud://')) {
            return false;
        }

        const assetId = path.slice('cloud://'.length).replace(/^\/+/, '');
        if (!assetId) {
            throw new Error('Missing cloud asset id');
        }

        try {
            await this._runExclusiveCloudIo('open', () =>
                this.openAsset(assetId)
            );
            return true;
        } catch (error) {
            if (isTransferCancelled(error)) {
                return false;
            }
            throw error;
        }
    }

    setPendingSparseHydration(sparse: boolean): void {
        this._pendingSparseHydration = sparse;
    }

    getStationTopologyGate(): StationTopologyGate {
        const bridge = window.patchSyncEngine;
        if (!bridge?.hasSparseWorkingSet?.()) {
            const downloading = (
                bridge?.listLiveCatalogGlyphIds?.() ?? []
            ).some(
                (glyphId) =>
                    bridge?.hasResidentGlyphDocument?.(
                        glyphDocumentId(glyphId)
                    ) === false
            );
            return downloading
                ? {
                      allowed: false,
                      reason: 'Some glyphs are still downloading. Stations can be added, removed, or reinterpolated once every glyph is loaded.'
                  }
                : { allowed: true };
        }
        bridge.refreshOwnedCatalogFromYDoc?.();
        let catalogIds: string[] | null = null;
        if (typeof bridge.listLiveCatalogGlyphIds === 'function') {
            const liveIds = bridge.listLiveCatalogGlyphIds();
            if (liveIds.length > 0) {
                catalogIds = liveIds;
            }
        }
        if (catalogIds === null) {
            const owned = catalogFromCoreJson(
                this._currentFontJson() ||
                    getCloudFontJsonFromBridge(bridge) ||
                    {}
            );
            catalogIds = owned ? liveCatalogGlyphIds(owned.glyphCatalog) : null;
        }
        const canReopenWithAllGlyphs =
            !window.windowRole?.isLinkedWindow?.() &&
            !!catalogIds &&
            !shouldAutoSparseHydrate(catalogIds.length);
        const blocked: StationTopologyGate = {
            allowed: false,
            reason: canReopenWithAllGlyphs
                ? 'This font is only partly downloaded. Reopen it with all glyphs to add, remove, or reinterpolate stations.'
                : 'This font is only partly downloaded. Stations cannot be added, removed, or reinterpolated while some glyphs stay on the server.',
            canReopenWithAllGlyphs
        };
        if (!catalogIds || this.isHydratingOverviewGlyphs()) {
            return blocked;
        }
        const resident = new Set(
            (bridge.listLiveGlyphDocumentIds?.() ?? []).map((documentId) =>
                documentId.startsWith('glyph:')
                    ? documentId.slice('glyph:'.length)
                    : documentId
            )
        );
        return catalogIds.every((glyphId) => resident.has(glyphId))
            ? { allowed: true }
            : blocked;
    }

    /** Reopen the current asset with every glyph resident (sparse off). */
    async reopenWithAllGlyphs(): Promise<boolean> {
        const assetId = this.getCurrentAssetIdForSharing();
        if (!assetId || window.windowRole?.isLinkedWindow?.()) {
            return false;
        }
        const durability = await this.waitForCloudGlyphDurability();
        if (!durability.durable) {
            throw new Error(
                'Cloud changes are still syncing. Try again once they are saved.'
            );
        }
        this.setPendingSparseHydration(false);
        updateUrlState({ sparse: false });
        return this.handleOpenPath(`cloud://${assetId}`);
    }

    /**
     * After a remote edge, feature, or catalog change, close the glyphs this
     * window already has. Seeds are the resident working set, so a new
     * composite, a new base, or a new GSUB alternate of those seeds is fetched.
     * Linked windows leave fetching to the main window.
     */
    private _scheduleResidentClosureHydration(attemptOverride?: number): void {
        if (window.windowRole?.isLinkedWindow?.()) {
            return;
        }
        const bridge = window.patchSyncEngine;
        if (!bridge?.hasSparseWorkingSet?.()) {
            return;
        }
        const attempt = attemptOverride ?? this._residentClosureAttempt;
        const delay = Math.min(2000, 250 * 2 ** attempt);
        let scheduled: Extract<ResidentClosureState, { kind: 'scheduled' }>;
        const timer = window.setTimeout(() => {
            if (this._residentClosureState !== scheduled) {
                return;
            }
            void this._hydrateResidentClosure(attempt);
        }, delay);
        scheduled = {
            kind: 'scheduled',
            attempt,
            timer
        };
        this._transitionResidentClosure(scheduled);
    }

    private _resumeResidentClosureIfRecoverable(): void {
        const state = this._residentClosureState;
        if (
            state.kind === 'exhausted-offline' ||
            (state.kind === 'scheduled' && state.attempt > 0)
        ) {
            this._transitionResidentClosure({ kind: 'idle' });
            this._scheduleResidentClosureHydration(0);
        }
    }

    private _residentWorkingGlyphNames(bridge: PatchSyncEngine): string[] {
        bridge.refreshOwnedCatalogFromYDoc?.();
        const workingIds = bridge.listSparseWorkingGlyphIds?.() ?? [];
        const names = new Set<string>();
        const unresolvedIds: string[] = [];
        if (typeof bridge.glyphNameForId === 'function') {
            for (const glyphId of workingIds) {
                const name = bridge.glyphNameForId(glyphId);
                if (name) {
                    names.add(name);
                } else {
                    unresolvedIds.push(glyphId);
                }
            }
        } else {
            unresolvedIds.push(...workingIds);
        }
        if (unresolvedIds.length) {
            const fontJson = this._currentFontJson() || {};
            const catalog = Object.values(
                catalogFromCoreJson(fontJson)?.glyphCatalog || {}
            );
            const nameById = new Map(
                catalog.map((entry) => [entry.glyphId, entry.name])
            );
            for (const glyphId of unresolvedIds) {
                const name = nameById.get(glyphId);
                if (name) {
                    names.add(name);
                }
            }
        }
        for (const name of activeEditorGlyphNames()) {
            if (name) {
                names.add(name);
            }
        }
        return [...names];
    }

    private async _hydrateResidentClosure(attempt = 0): Promise<void> {
        if (window.windowRole?.isLinkedWindow?.()) {
            this._transitionResidentClosure({ kind: 'idle' });
            return;
        }
        const bridge = window.patchSyncEngine;
        if (!bridge?.hasSparseWorkingSet?.()) {
            this._transitionResidentClosure({ kind: 'idle' });
            return;
        }
        const glyphNames = this._residentWorkingGlyphNames(bridge);
        if (!glyphNames.length) {
            this._transitionResidentClosure({ kind: 'idle' });
            return;
        }
        const running: Extract<ResidentClosureState, { kind: 'running' }> = {
            kind: 'running',
            attempt
        };
        this._transitionResidentClosure(running);
        try {
            await this.ensureSparseHydration({
                glyphNames,
                purpose: 'ui'
            });
            if (
                this._activeAssetId &&
                window.patchSyncEngine === bridge &&
                this._residentClosureState === running
            ) {
                this._transitionResidentClosure({ kind: 'idle' });
            }
        } catch (error) {
            if (
                !this._activeAssetId ||
                window.patchSyncEngine !== bridge ||
                this._residentClosureState !== running
            ) {
                return;
            }
            console.warn(
                'CloudPlugin: resident closure hydration failed',
                error
            );
            if (attempt >= 40) {
                this._transitionResidentClosure({
                    kind: 'exhausted-offline',
                    attempts: attempt
                });
                return;
            }
            this._scheduleResidentClosureHydration(attempt + 1);
        }
    }

    /**
     * Hydrate selected catalog glyphs plus their layout/graph closure.
     * Linked windows receive the shard bytes over WindowSync.
     */
    isHydratingOverviewGlyphs(): boolean {
        return this._overviewHydrationState.kind === 'hydrating';
    }

    /** True when sparse closure exceeded the residency budget and remaining glyphs stay on the server. */
    isSparsePreviewOnly(): boolean {
        return this._sparsePreviewOnly;
    }

    /** Linked windows mirror the main window's preview-only flag. */
    applyRelayedSparseResidency(residency: { previewOnly: boolean }): void {
        this._sparsePreviewOnly = residency.previewOnly === true;
        window.dispatchEvent(
            new CustomEvent(CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT)
        );
    }

    async hydrateOverviewGlyphs(seedNames: string[]): Promise<string[]> {
        return this.ensureSparseHydration({ glyphNames: seedNames });
    }

    async ensureSparseHydration(input: {
        text?: string;
        glyphNames?: string[];
        purpose?: 'ui' | 'compile';
    }): Promise<string[]> {
        if (window.windowRole?.isLinkedWindow?.()) {
            const sync = window.windowSync;
            if (!sync?.requestHydration) {
                throw new Error(
                    'Linked window cannot hydrate glyphs without the main window'
                );
            }
            return sync.requestHydration(input);
        }
        const generation = this._hydrationGeneration;
        const request: OverviewHydrationRequest = {
            text: input.text,
            glyphNames: input.glyphNames,
            purpose: input.purpose
        };
        const current = this._overviewHydrationState;
        if (current.kind === 'hydrating') {
            if (current.generation !== generation) {
                return current.promise
                    .catch(() => [])
                    .then(() => this.ensureSparseHydration(input));
            }
            current.queued.push(request);
            return current.promise;
        }
        const queued: OverviewHydrationRequest[] = [request];
        const hydrate = (async () => {
            const loaded: string[] = [];
            while (queued.length) {
                const purpose = queued[0].purpose || 'ui';
                const batch: OverviewHydrationRequest[] = [];
                while (
                    queued.length &&
                    (queued[0].purpose || 'ui') === purpose
                ) {
                    batch.push(queued.shift()!);
                }
                const glyphNames = [
                    ...new Set(batch.flatMap((entry) => entry.glyphNames || []))
                ];
                const text = batch.map((entry) => entry.text || '').join('');
                loaded.push(
                    ...(await this._hydrateOverviewGlyphs({
                        text,
                        glyphNames,
                        purpose
                    }))
                );
            }
            return [...new Set(loaded)];
        })();
        const hydratingState: Extract<
            OverviewHydrationState,
            { kind: 'hydrating' }
        > = {
            kind: 'hydrating',
            generation,
            promise: hydrate,
            queued
        };
        this._overviewHydrationState = hydratingState;
        window.dispatchEvent(
            new CustomEvent(CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT)
        );
        try {
            return await hydrate;
        } catch (error) {
            // Drop any remaining queued entries that shared this failed batch
            // so they do not silently run on a later unrelated hydration call.
            if (this._overviewHydrationState === hydratingState) {
                hydratingState.queued.length = 0;
            }
            throw error;
        } finally {
            if (this._overviewHydrationState === hydratingState) {
                this._overviewHydrationState = { kind: 'idle' };
            }
            if (generation === this._hydrationGeneration) {
                window.dispatchEvent(new CustomEvent('fontModelSync'));
            }
            window.dispatchEvent(
                new CustomEvent(CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT)
            );
        }
    }

    private async _hydrateOverviewGlyphs(input: {
        text?: string;
        glyphNames?: string[];
        purpose?: 'ui' | 'compile';
    }): Promise<string[]> {
        const assetId = this.activeAssetId;
        const bridge = window.patchSyncEngine;
        const hydrationGeneration = this._hydrationGeneration;
        if (!assetId || !bridge) {
            return [];
        }
        const isCurrent = () =>
            hydrationGeneration === this._hydrationGeneration &&
            this.activeAssetId === assetId &&
            window.patchSyncEngine === bridge;
        bridge.refreshOwnedCatalogFromYDoc?.();
        const shallowCoreJson =
            typeof bridge.getDocumentInstance === 'function'
                ? this._shallowFontJsonForGlyphs([])
                : null;
        const fontJson =
            (shallowCoreJson && catalogFromCoreJson(shallowCoreJson)
                ? shallowCoreJson
                : null) ||
            this._currentFontJson() ||
            getCloudFontJsonFromBridge(bridge) ||
            {};
        const owned = catalogFromCoreJson(fontJson);
        if (!owned) {
            return [];
        }
        // The glyph open in the outline editor stays a seed, so a new
        // working family that keys its sidebearings to it cannot demote it
        // to hidden (read-only) mid-edit.
        const editorGlyphNames =
            input.purpose === 'compile'
                ? []
                : activeEditorGlyphNames().filter(
                      (name) => !!name && name !== 'undefined'
                  );
        const isDeletedOrEmptied = (documentId: string): boolean =>
            bridge.isDeletedGlyphDocument?.(documentId) === true ||
            bridge.isEmptyGlyphDocument?.(documentId) === true;
        const { seedIds: rawSeedIds, layoutIds: rawLayoutIds } =
            resolveHydrationSeeds({
                fontJson,
                text: input.text,
                glyphNames: [...(input.glyphNames || []), ...editorGlyphNames]
            });
        const seedIds = rawSeedIds.filter(
            (glyphId) => !isDeletedOrEmptied(glyphDocumentId(glyphId))
        );
        const layoutIds = rawLayoutIds.filter(
            (glyphId) => !isDeletedOrEmptied(glyphDocumentId(glyphId))
        );
        if (!seedIds.length) {
            return [];
        }
        const catalogEntries: Array<{
            glyphId: string;
            name: string;
            componentIds?: string[];
        }> = [];
        const catalogIds: string[] = [];
        const idToName = new Map<string, string>();
        const nameToId = new Map<string, string>();
        for (const entry of Object.values(owned.glyphCatalog)) {
            if (!entry.glyphId || entry.deleted === true) {
                continue;
            }
            if (isDeletedOrEmptied(glyphDocumentId(entry.glyphId))) {
                continue;
            }
            catalogIds.push(entry.glyphId);
            if (!entry.name) {
                continue;
            }
            catalogEntries.push({
                glyphId: entry.glyphId,
                name: entry.name,
                ...(Array.isArray(entry.componentIds) &&
                entry.componentIds.length
                    ? { componentIds: entry.componentIds }
                    : {})
            });
            idToName.set(entry.glyphId, entry.name);
            nameToId.set(entry.name, entry.glyphId);
        }
        const isSparseSession = bridge.hasSparseWorkingSet?.() !== false;
        const previousWorkingIds = (
            bridge.listSparseWorkingGlyphIds?.() ?? []
        ).filter((glyphId) => !isDeletedOrEmptied(glyphDocumentId(glyphId)));
        const plannedIds = new Set(catalogIds);
        const rememberWorkingIds = (workingIds: string[]): boolean => {
            if (!isCurrent() || !isSparseSession) {
                return false;
            }
            const previousList = bridge.listSparseWorkingGlyphIds?.() ?? [];
            // The plan only decided about glyphs in `plannedIds`. Keep any
            // working glyph outside `plannedIds` (such as a newly added
            // collaborator glyph loaded by catch-up before its catalog entry
            // arrived) so the next closure pass after the catalog lands does
            // not unload it.
            const unplannedWorkingIds = previousList.filter(
                (id) =>
                    !plannedIds.has(id) &&
                    !isDeletedOrEmptied(glyphDocumentId(id))
            );
            const mergedWorkingIds = [
                ...new Set([...workingIds, ...unplannedWorkingIds])
            ];
            const previous = new Set(previousList);
            if (
                mergedWorkingIds.length === previous.size &&
                mergedWorkingIds.every((id) => previous.has(id))
            ) {
                return false;
            }
            bridge.replaceSparseWorkingGlyphIds?.(mergedWorkingIds);
            window.dispatchEvent(new CustomEvent('fontModelSync'));
            return true;
        };
        const hydrationSignal = this._getHydrationAbortSignal();
        const hydrator = new CloudAdapter({
            assetId,
            websiteBaseUrl: this._websiteBaseUrl
        });
        let credentials: Promise<{ token: string; roomUrl: string }> | null =
            null;
        let reusedSessionCredentials = false;
        const loadedNames: string[] = [];
        // Glyphs whose hydrate named no log id; one trace after the run.
        const loadedWithoutLogId: string[] = [];
        // Glyphs deleted while the hydrate ran; nothing was made for them.
        const deletedDuringHydrate = new Set<string>();
        const resolveHydrateGlyphRevision =
            createMicrotaskRevisionLookup(bridge);
        bridge.beginDeferredAfterSync?.();
        try {
            const result = await hydrateSparseGlyphsToFixedPoint({
                session: {
                    assembleFontJson: () => fontJson,
                    getGlyphRecord:
                        typeof bridge.getDocumentInstance === 'function'
                            ? (glyphId) => {
                                  const glyphDoc = bridge.getDocumentInstance?.(
                                      glyphDocumentId(glyphId)
                                  );
                                  if (!glyphDoc) {
                                      return null;
                                  }
                                  const glyphJson = fromYType(
                                      glyphDoc.getMap('glyph')
                                  ) as Record<string, unknown>;
                                  if (typeof glyphJson.id !== 'string') {
                                      glyphJson.id = glyphId;
                                  }
                                  return glyphJson;
                              }
                            : undefined,
                    loadedGlyphIds: () =>
                        (bridge.listLiveGlyphDocumentIds?.() ?? []).map(
                            (documentId) => documentId.slice('glyph:'.length)
                        ),
                    applyGlyphUpdate: (documentId, bytes) => {
                        // Deleted while this hydrate ran (its catalog entry
                        // became a tombstone or its resident shard was emptied):
                        // its document is not made again from what the room still holds.
                        if (isDeletedOrEmptied(documentId)) {
                            deletedDuringHydrate.add(documentId);
                            recordCollabTrace(
                                'hydrate-skip',
                                [
                                    idToName.get(
                                        documentId.slice('glyph:'.length)
                                    ) ?? documentId
                                ],
                                { documentId, reason: 'deleted' }
                            );
                            return;
                        }
                        const applied = bridge.applyDocumentCatchUp?.(
                            documentId,
                            bytes
                        );
                        if (applied === false) {
                            throw new Error(
                                `Failed to apply hydrated shard ${documentId}`
                            );
                        }
                        // The document now holds the state through the
                        // log id its hydrate named; its next catch-up asks
                        // only for rows after it.
                        const logId = hydrator.hydratedLogId(documentId);
                        if (logId === null) {
                            loadedWithoutLogId.push(documentId);
                        } else {
                            rememberLoadedDocumentLogCursor(
                                bridge,
                                documentId,
                                logId,
                                'sparse-hydrate'
                            );
                        }
                    },
                    isDeletedGlyphDocument: (documentId) =>
                        isDeletedOrEmptied(documentId),
                    depsMap: () => bridge.depsDoc.getMap('deps'),
                    isCurrent,
                    glyphRevision: (glyphId) =>
                        resolveHydrateGlyphRevision(glyphId),
                    persistWorkingIds: rememberWorkingIds,
                    afterFetchedGlyphs: (glyphIds) => {
                        if (!isCurrent()) {
                            return;
                        }
                        const skipLinkedRelay =
                            typeof window.windowSync?.hasLinkedPeers ===
                                'function' &&
                            !window.windowSync.hasLinkedPeers();
                        const relayBatch: Array<{
                            documentId: string;
                            update: Uint8Array;
                        }> = [];
                        for (const glyphId of glyphIds) {
                            const documentId = glyphDocumentId(glyphId);
                            if (deletedDuringHydrate.has(documentId)) {
                                continue;
                            }
                            if (skipLinkedRelay) {
                                if (
                                    bridge.hasResidentGlyphDocument?.(
                                        documentId
                                    ) === false ||
                                    bridge.isEmptyGlyphDocument?.(
                                        documentId
                                    ) === true
                                ) {
                                    throw new Error(
                                        `Hydrated shard is empty: ${documentId}`
                                    );
                                }
                            } else {
                                const bytes =
                                    bridge.encodeDocumentState?.(documentId);
                                if (!bytes?.byteLength) {
                                    throw new Error(
                                        `Hydrated shard is empty: ${documentId}`
                                    );
                                }
                                relayBatch.push({ documentId, update: bytes });
                            }
                            const name = idToName.get(glyphId);
                            if (name) {
                                loadedNames.push(name);
                            }
                        }
                        if (relayBatch.length) {
                            if (
                                typeof window.windowSync
                                    ?.broadcastDocumentCatchUpBatch ===
                                'function'
                            ) {
                                window.windowSync.broadcastDocumentCatchUpBatch(
                                    relayBatch
                                );
                            } else {
                                for (const item of relayBatch) {
                                    window.windowSync?.broadcastDocumentCatchUp?.(
                                        item.documentId,
                                        item.update
                                    );
                                }
                            }
                        }
                    }
                },
                catalogIds,
                seedIds,
                layoutIds,
                previousWorkingIds,
                catalog: catalogEntries,
                requireFetchedGlyphs: true,
                planner: input.purpose === 'compile' ? 'compile' : 'ui',
                visibleIds:
                    input.purpose === 'compile'
                        ? [
                              ...new Set(
                                  (input.glyphNames || [])
                                      .map((name) => nameToId.get(name))
                                      .filter((id): id is string => Boolean(id))
                              )
                          ]
                        : undefined,
                fetchGlyphs: async (documentIds) => {
                    if (!credentials) {
                        const reusable =
                            this._liveSession?.getReusableCredentials?.();
                        if (reusable) {
                            reusedSessionCredentials = true;
                            credentials = Promise.resolve(reusable);
                        } else {
                            reusedSessionCredentials = false;
                            credentials = this._fetchRoomToken(assetId);
                        }
                    }
                    const { token, roomUrl } = await credentials;
                    if (!isCurrent()) {
                        throw new Error('Sparse hydration session changed');
                    }
                    try {
                        return await hydrator.hydrateDocumentSet(
                            token,
                            roomUrl,
                            documentIds,
                            { signal: hydrationSignal }
                        );
                    } catch (error) {
                        if (hydrationSignal.aborted) {
                            throw error;
                        }
                        const status = (error as { status?: number } | null)
                            ?.status;
                        const message =
                            error instanceof Error
                                ? error.message
                                : String(error);
                        const isAuthFailure =
                            status === 401 ||
                            status === 403 ||
                            /:\s*40[13]\b/.test(message);
                        if (!reusedSessionCredentials || !isAuthFailure) {
                            throw error;
                        }
                        reusedSessionCredentials = false;
                        const session = this._liveSession;
                        if (
                            typeof session?.refreshReusableCredentials ===
                            'function'
                        ) {
                            const refreshed =
                                await session.refreshReusableCredentials(token);
                            if (!refreshed) {
                                throw error;
                            }
                            credentials = Promise.resolve(refreshed);
                        } else {
                            credentials = this._fetchRoomToken(assetId);
                        }
                        const fresh = await credentials;
                        if (!isCurrent()) {
                            throw new Error('Sparse hydration session changed');
                        }
                        return hydrator.hydrateDocumentSet(
                            fresh.token,
                            fresh.roomUrl,
                            documentIds,
                            { signal: hydrationSignal }
                        );
                    }
                }
            });
            if (
                isCurrent() &&
                isSparseSession &&
                typeof bridge.unloadCleanGlyphDocuments === 'function'
            ) {
                // The plan decided only about the glyphs in the catalog it
                // started from. A glyph that arrived while it ran (a
                // collaborator's new glyph, loaded by catch-up) was never
                // planned, so it stays.
                const liveGlyphIds = new Set(
                    (bridge.listLiveGlyphDocumentIds?.() ?? []).map(
                        (documentId) => documentId.slice('glyph:'.length)
                    )
                );
                const arrivedIds: string[] = [];
                for (const glyphId of liveGlyphIds) {
                    if (!plannedIds.has(glyphId)) {
                        arrivedIds.push(glyphId);
                    }
                }
                // A glyph with a catch-up in flight or queued for retry, or
                // retained by the live session (pending WAL, HTTP outbox,
                // awaiting room state, or live/draining/connecting socket)
                // stays: its rows apply to the instance its cursor was read
                // from.
                const catchUpInFlightIds = this._glyphIdsWithCatchUpInFlight();
                const sessionRetainedIds =
                    this._liveSession?.getRetainedGlyphIds?.() ?? [];
                const alreadyKept = new Set<string>([
                    ...result.workingIds,
                    ...result.hiddenIds,
                    ...arrivedIds,
                    ...catchUpInFlightIds,
                    ...sessionRetainedIds
                ]);
                // Also shield any resident glyph whose revision-feed stamp has
                // arrived ahead of its body catch-up (e.g. a resurrection whose
                // catalog:* patch has not landed yet). Only inspect resident
                // glyphs not already kept so we never wake dormant Y.Docs or
                // carry non-resident catalog tokens into `keepIds`.
                const unfetchedRevisionIds: string[] = [];
                if (typeof bridge.glyphHasCatchUpRevision === 'function') {
                    const evictableIds: string[] = [];
                    for (const glyphId of liveGlyphIds) {
                        if (!alreadyKept.has(glyphId)) {
                            evictableIds.push(glyphId);
                        }
                    }
                    if (evictableIds.length > 0) {
                        const getRevisionToken = (
                            bridge as PatchSyncEngine & {
                                getGlyphRevisionToken?: (
                                    glyphId: string
                                ) => string | undefined;
                            }
                        ).getGlyphRevisionToken;
                        for (const glyphId of evictableIds) {
                            const revision =
                                typeof getRevisionToken === 'function'
                                    ? getRevisionToken.call(bridge, glyphId)
                                    : resolveHydrateGlyphRevision(glyphId);
                            if (
                                revision &&
                                !bridge.glyphHasCatchUpRevision(
                                    `glyph:${glyphId}`,
                                    revision
                                )
                            ) {
                                unfetchedRevisionIds.push(glyphId);
                            }
                        }
                    }
                }
                bridge.unloadCleanGlyphDocuments([
                    ...alreadyKept,
                    ...unfetchedRevisionIds
                ]);
            }
            if (isCurrent()) {
                this._sparsePreviewOnly =
                    isSparseSession && result.previewOnly === true;
                const liveIds = bridge.listLiveGlyphDocumentIds?.() ?? [];
                window.windowSync?.broadcastSparseResidency?.({
                    sparse: bridge.hasSparseWorkingSet?.() === true,
                    workingGlyphIds: bridge.listSparseWorkingGlyphIds?.() ?? [],
                    residentGlyphIds: liveIds.map((documentId) =>
                        documentId.startsWith('glyph:')
                            ? documentId.slice('glyph:'.length)
                            : documentId
                    ),
                    previewOnly: this._sparsePreviewOnly
                });
            }
            const changedNames = [...new Set(loadedNames)];
            if (!changedNames.length) {
                return result.workingIds
                    .map((id) => idToName.get(id))
                    .filter((name): name is string => Boolean(name));
            }
            return changedNames;
        } finally {
            if (loadedWithoutLogId.length) {
                rememberLoadedDocumentLogCursors(
                    bridge,
                    loadedWithoutLogId.map(
                        (documentId) => [documentId, null] as const
                    ),
                    'sparse-hydrate'
                );
            }
            bridge.endDeferredAfterSync?.();
            hydrator.disconnect();
        }
    }

    // ── Eligibility ──────────────────────────────────────────────

    /**
     * Fetch (and cache) cloud eligibility for the current user.
     * Returns null if the user is not authenticated or an error occurs.
     */
    async checkEligibility(
        options: { fresh?: boolean } = {}
    ): Promise<CloudEligibility | null> {
        if (options.fresh) this._eligibility = null;
        if (this._eligibility) return this._eligibility;
        const user = await this._ensureCloudUser({
            allowSignInPrompt: true
        });
        if (!user) {
            return null;
        }
        try {
            const resp = await fetch(
                `${this._websiteBaseUrl}/api/cloud/eligibility`,
                {
                    credentials: 'include',
                    headers: getCloudRequestHeaders(),
                    signal: abortSignalWithTimeout(undefined, 15_000)
                }
            );
            if (!resp.ok) return null;
            const data = (await resp.json()) as CloudEligibility;
            this._eligibility = data;
            return data;
        } catch {
            return null;
        }
    }

    private _shallowFontJsonForGlyphs(
        glyphNames: Iterable<string>
    ): Record<string, unknown> | null {
        const currentFont = (
            window as Window & {
                fontManager?: {
                    currentFont?: {
                        fontModel?: {
                            resolveGlyphView?: (
                                name: string
                            ) => { toJSON?: () => unknown } | undefined;
                            format_specific?: Record<string, unknown>;
                            features?: { toJSON?: () => unknown };
                        };
                        babelfontData?: Record<string, unknown>;
                    };
                };
            }
        ).fontManager?.currentFont;
        const model = currentFont?.fontModel;
        const base =
            currentFont?.babelfontData &&
            typeof currentFont.babelfontData === 'object'
                ? currentFont.babelfontData
                : null;
        if (!model || typeof model.resolveGlyphView !== 'function' || !base) {
            return null;
        }
        const names = [...new Set(glyphNames)].filter(Boolean);
        const glyphs: Array<Record<string, unknown>> = [];
        for (const name of names) {
            const view = model.resolveGlyphView(name);
            if (!view || typeof view.toJSON !== 'function') {
                return null;
            }
            const raw = view.toJSON();
            if (!raw || typeof raw !== 'object') {
                return null;
            }
            glyphs.push(raw as Record<string, unknown>);
        }
        const formatSpecific =
            model.format_specific && typeof model.format_specific === 'object'
                ? model.format_specific
                : (base.format_specific as Record<string, unknown> | undefined);
        const features =
            model.features && typeof model.features.toJSON === 'function'
                ? model.features.toJSON()
                : base.features;
        return {
            ...base,
            ...(formatSpecific ? { format_specific: formatSpecific } : {}),
            ...(features !== undefined ? { features } : {}),
            glyphs
        };
    }

    private _currentFontJson(): Record<string, unknown> | null {
        const currentFont = (window as any).fontManager?.currentFont;
        const model = currentFont?.fontModel;
        if (model && typeof model.toJSON === 'function') {
            try {
                return model.toJSON({ compileFacing: false }) as Record<
                    string,
                    unknown
                >;
            } catch {
                // Fall through to stored JSON
            }
        }
        if (
            currentFont?.babelfontData &&
            typeof currentFont.babelfontData === 'object'
        ) {
            return currentFont.babelfontData as Record<string, unknown>;
        }
        return null;
    }

    private async _fetchAssetLimits(
        assetId: string
    ): Promise<CloudAssetLimits | null> {
        const epoch = ++this._assetLimitsEpoch;
        try {
            const resp = await fetch(
                `${this._websiteBaseUrl}/api/cloud/assets/${encodeURIComponent(assetId)}/limits`,
                {
                    credentials: 'include',
                    headers: getCloudRequestHeaders(),
                    signal: abortSignalWithTimeout(undefined, 15_000)
                }
            );
            if (!resp.ok) {
                return null;
            }
            const data = (await resp.json()) as CloudAssetLimits;
            if (epoch === this._assetLimitsEpoch) {
                this._assetLimits = data;
            }
            return data;
        } catch {
            return null;
        }
    }

    private async _refreshOwnedCatalogAndSizes(): Promise<ShardSizeGate | null> {
        const encoded = window.patchSyncEngine?.encodeDocumentSet?.();
        if (!encoded?.length) {
            return null;
        }
        const gate = evaluateShardSizes(
            encoded.map((shard) => ({
                documentId: shard.documentId,
                byteLength: shard.bytes.byteLength
            }))
        );
        if (!gate.canSave) {
            const blocked = gate.blocking
                .map(
                    (report) =>
                        `${report.documentId} (${report.byteLength} bytes)`
                )
                .join(', ');
            const first = gate.blocking[0];
            this.notifyCollabSubmitRejected({
                allowed: false,
                kind: 'shard',
                documentId: first?.documentId,
                shardBytes: first?.byteLength,
                packetBytes: 0,
                reason: `Cloud save blocked: shard exceeds ${MAX_SHARD_BYTES} bytes (${blocked}).`
            });
            throw new Error(
                `Cloud save blocked: shard exceeds ${MAX_SHARD_BYTES} bytes (${blocked}).`
            );
        }
        return gate;
    }

    private _syncCatalogFromCommittedChange: CommittedChangeListener = (
        committedEntries,
        context
    ) => {
        // A linked window has no cloud session: its deletes, adds and
        // renames reach the catalog through the main window, here. So do
        // its undos and redos.
        if (context.origin === 'remote' && !context.fromLinkedWindow) {
            return;
        }
        // An undo of a glyph add removes the glyph, an undo of a delete
        // brings it back: the catalog follows what the replay did, exactly
        // as it follows a delete or an add.
        const entries = committedEntries.map(committedEntryAsApplied);
        const parsedPaths = entries.map(pathFromCommittedEntry);
        let catalogDirty = false;
        let catalogFullRebuild = false;
        let hasGlyphRemove = false;
        const catalogGlyphSet = new Set<string>();
        // Glyphs this commit added, by name: their catalog entry is keyed by
        // the id the add gave them. Keep the added record as a fallback in case
        // a racing catch-up for an older glyph with the same name clobbers the
        // body before deferred catalog projection flushes.
        const addedGlyphIds: Record<string, string> = {};
        const addedGlyphRecords: Record<string, Record<string, unknown>> = {};
        for (let index = 0; index < entries.length; index += 1) {
            const entry = entries[index];
            const path = parsedPaths[index];
            if (
                entry.op === 'remove' &&
                path[0] === 'glyphs' &&
                path.length === 2 &&
                Boolean(path[1])
            ) {
                hasGlyphRemove = true;
            } else if (
                entry.op === 'add' &&
                path[0] === 'glyphs' &&
                path.length === 2
            ) {
                const value = entry.newValue as Record<string, unknown> | null;
                const id = value?.id;
                if (typeof id === 'string' && id) {
                    addedGlyphIds[String(path[1])] = id;
                    addedGlyphRecords[id] = value;
                }
            }
            if (!catalogNeedsUpdate(path)) {
                continue;
            }
            catalogDirty = true;
            const glyphName = catalogGlyphNameFromCommittedEntry(entry, path);
            if (glyphName) {
                catalogGlyphSet.add(glyphName);
            } else if (path[0] === 'glyphs') {
                catalogFullRebuild = true;
            }
        }
        const depsGlyphs = new Set(
            depsGlyphNamesFromCommittedEntries(entries, parsedPaths)
        );
        if (!catalogDirty && depsGlyphs.size === 0) {
            return;
        }
        let deletedGlyphIds: string[] = [];
        let initialFontJson: Record<string, unknown> | undefined;
        if (hasGlyphRemove) {
            const fontJson = this._currentFontJson();
            if (!fontJson) {
                return;
            }
            initialFontJson = fontJson;
            deletedGlyphIds = deletedGlyphIdsFromCommittedEntries(
                entries,
                fontJson,
                context.documentId,
                parsedPaths
            );
        }
        const catalogGlyphs = [...catalogGlyphSet];
        // Every packet of a multi-document commit carries the whole commit,
        // and rebuilding the projection reads the whole font. Queue until the
        // commit's last packet instead of rebuilding once per glyph shard.
        const batch = context.uiBatch;
        this._enqueueCatalogProjection(
            {
                catalogDirty,
                catalogFullRebuild,
                deletedGlyphIds,
                catalogGlyphs,
                addedGlyphIds,
                addedGlyphRecords,
                depsGlyphs
            },
            {
                holdForBatch: !!batch && batch.index < batch.count - 1,
                initialFontJson
            }
        );
    };

    private _enqueueCatalogProjection(
        update: {
            catalogDirty: boolean;
            catalogFullRebuild: boolean;
            deletedGlyphIds: string[];
            catalogGlyphs: string[];
            addedGlyphIds: Record<string, string>;
            addedGlyphRecords: Record<string, Record<string, unknown>>;
            depsGlyphs: Set<string>;
        },
        options?: {
            holdForBatch?: boolean;
            initialFontJson?: Record<string, unknown>;
        }
    ): void {
        if (this._pendingCatalogProjection) {
            const pending = this._pendingCatalogProjection;
            pending.catalogDirty = pending.catalogDirty || update.catalogDirty;
            pending.catalogFullRebuild =
                pending.catalogFullRebuild || update.catalogFullRebuild;
            const newlyDeleted = new Set(update.deletedGlyphIds);
            const newlyAddedIds = new Set(Object.values(update.addedGlyphIds));
            // Latest operation wins per glyphId: deleting a glyph added earlier
            // in the same deferred batch must not resurrect it via fallback, and
            // re-adding/undoing a delete must clear its pending tombstone.
            if (newlyDeleted.size) {
                for (const [name, id] of Object.entries(
                    pending.addedGlyphIds
                )) {
                    if (newlyDeleted.has(id)) {
                        delete pending.addedGlyphIds[name];
                        delete pending.addedGlyphRecords[id];
                    }
                }
            }
            if (newlyAddedIds.size) {
                for (const id of newlyAddedIds) {
                    pending.deletedGlyphIds.delete(id);
                }
            }
            for (const id of update.deletedGlyphIds) {
                pending.deletedGlyphIds.add(id);
            }
            for (const name of update.catalogGlyphs) {
                pending.catalogGlyphs.add(name);
            }
            Object.assign(pending.addedGlyphIds, update.addedGlyphIds);
            Object.assign(pending.addedGlyphRecords, update.addedGlyphRecords);
            for (const glyph of update.depsGlyphs) {
                pending.depsGlyphs.add(glyph);
            }
        } else {
            this._pendingCatalogProjection = {
                catalogDirty: update.catalogDirty,
                catalogFullRebuild: update.catalogFullRebuild,
                deletedGlyphIds: new Set(update.deletedGlyphIds),
                catalogGlyphs: new Set(update.catalogGlyphs),
                addedGlyphIds: { ...update.addedGlyphIds },
                addedGlyphRecords: { ...update.addedGlyphRecords },
                depsGlyphs: new Set(update.depsGlyphs)
            };
        }
        if (this._isSyncingCatalog) {
            return;
        }
        if (window.patchSyncEngine?.deferCatalogProjection) {
            window.patchSyncEngine.noteDeferredCatalogOwner?.(this);
            return;
        }
        if (options?.holdForBatch) {
            return;
        }
        this._flushCatalogProjection(options?.initialFontJson);
    }

    /** Writes the catalog queued while a multi-glyph commit was emitting. */
    flushDeferredCatalogProjection(): void {
        if (window.patchSyncEngine?.deferCatalogProjection) {
            return;
        }
        this._flushCatalogProjection();
    }

    private _flushCatalogProjection(
        initialFontJson?: Record<string, unknown>
    ): void {
        let cachedFontJson = initialFontJson;
        while (this._pendingCatalogProjection) {
            const pending = this._pendingCatalogProjection;
            this._pendingCatalogProjection = null;
            const canUseShallowFontJson =
                !cachedFontJson &&
                !pending.catalogFullRebuild &&
                pending.deletedGlyphIds.size === 0 &&
                Object.keys(pending.addedGlyphIds).length === 0 &&
                (!pending.catalogDirty || pending.catalogGlyphs.size > 0);
            const fontJson =
                cachedFontJson ??
                (canUseShallowFontJson
                    ? this._shallowFontJsonForGlyphs([
                          ...pending.catalogGlyphs,
                          ...pending.depsGlyphs
                      ])
                    : null) ??
                this._currentFontJson();
            cachedFontJson = undefined;
            if (!fontJson) {
                break;
            }
            this._isSyncingCatalog = true;
            try {
                if (pending.catalogDirty) {
                    const deletedGlyphIds = [...pending.deletedGlyphIds];
                    const catalogGlyphs = [...pending.catalogGlyphs];
                    let owned = deletedGlyphIds.length
                        ? tombstoneCloudOwnedGlyphs(fontJson, deletedGlyphIds)
                        : null;
                    // Adds or edits to other glyphs queued alongside deletes
                    // (a name deleted and added again, or a second glyph
                    // modified in the same deferred batch) still need their
                    // catalog entries updated.
                    const added = Object.keys(pending.addedGlyphIds);
                    if (!owned) {
                        if (
                            pending.catalogFullRebuild ||
                            catalogGlyphs.length === 0
                        ) {
                            owned = applyCloudOwnedData(fontJson, {
                                deletedGlyphIds
                            });
                            const missingAdded = added
                                .map((name) => {
                                    const addedId = pending.addedGlyphIds[name];
                                    return addedId &&
                                        !owned!.glyphCatalog[addedId]
                                        ? {
                                              glyphName: name,
                                              addedGlyphId: addedId,
                                              fallbackAddedGlyph:
                                                  pending.addedGlyphRecords[
                                                      addedId
                                                  ]
                                          }
                                        : null;
                                })
                                .filter(
                                    (
                                        entry
                                    ): entry is NonNullable<typeof entry> =>
                                        Boolean(entry)
                                );
                            if (missingAdded.length) {
                                owned = patchCloudOwnedGlyphs(
                                    fontJson,
                                    missingAdded
                                );
                            }
                        } else if (catalogGlyphs.length === 1) {
                            const [only] = catalogGlyphs;
                            const addedId = pending.addedGlyphIds[only];
                            owned = patchCloudOwnedGlyph(
                                fontJson,
                                only,
                                addedId,
                                addedId
                                    ? pending.addedGlyphRecords[addedId]
                                    : undefined
                            );
                        } else {
                            owned = patchCloudOwnedGlyphs(
                                fontJson,
                                catalogGlyphs.map((name) => {
                                    const addedId = pending.addedGlyphIds[name];
                                    return {
                                        glyphName: name,
                                        addedGlyphId: addedId,
                                        fallbackAddedGlyph: addedId
                                            ? pending.addedGlyphRecords[addedId]
                                            : undefined
                                    };
                                })
                            );
                        }
                    } else {
                        const liveGlyphNames = new Set(
                            listGlyphRecords(fontJson)
                                .map((glyph) => String(glyph.name || ''))
                                .filter(Boolean)
                        );
                        const toPatch = new Set<string>(added);
                        for (const name of catalogGlyphs) {
                            if (liveGlyphNames.has(name)) {
                                toPatch.add(name);
                            }
                        }
                        const patchBatch = [...toPatch].map((name) => {
                            const addedId = pending.addedGlyphIds[name];
                            return {
                                glyphName: name,
                                addedGlyphId: addedId,
                                fallbackAddedGlyph: addedId
                                    ? pending.addedGlyphRecords[addedId]
                                    : undefined
                            };
                        });
                        if (patchBatch.length) {
                            owned = patchCloudOwnedGlyphs(fontJson, patchBatch);
                        }
                    }
                    window.patchSyncEngine?.syncCloudOwnedProjection?.(owned);
                    // If an in-flight catch-up for a previously deleted glyph
                    // with the same name clobbered the body while catalog
                    // projection was deferred, re-materialize the newly added
                    // resident shard now that its catalog entry is live.
                    if (added.length) {
                        const bodyIds = new Set(
                            listGlyphRecords(fontJson)
                                .map((glyph) => String(glyph.id || ''))
                                .filter(Boolean)
                        );
                        for (const name of added) {
                            const addedId = pending.addedGlyphIds[name];
                            if (!addedId || bodyIds.has(addedId)) {
                                continue;
                            }
                            const docId = glyphDocumentId(addedId);
                            if (
                                window.patchSyncEngine?.hasResidentGlyphDocument?.(
                                    docId
                                ) === true
                            ) {
                                window.patchSyncEngine.materializeResidentCatalogGlyph?.(
                                    docId
                                );
                            }
                        }
                    }
                }
                if (
                    pending.depsGlyphs.size > 0 ||
                    pending.deletedGlyphIds.size > 0
                ) {
                    window.patchSyncEngine?.syncFontDepsFromFontJson?.(
                        fontJson,
                        [...pending.depsGlyphs],
                        pending.deletedGlyphIds.size > 0
                            ? [...pending.deletedGlyphIds]
                            : undefined
                    );
                }
                if (
                    pending.catalogDirty &&
                    (pending.deletedGlyphIds.size > 0 ||
                        Object.keys(pending.addedGlyphIds).length > 0)
                ) {
                    void this._refreshAssetLimitsAfterCatalogChange();
                }
            } finally {
                this._isSyncingCatalog = false;
            }
        }
    }

    private _asCatchUpHost(): CloudPluginCatchUpHost {
        return this as unknown as CloudPluginCatchUpHost;
    }

    private _syncGlyphCatchUpFromCommittedChange: CommittedChangeListener = (
        entries,
        context
    ) =>
        cloudPluginCatchUpMethods._syncGlyphCatchUpFromCommittedChange.call(
            this._asCatchUpHost(),
            entries,
            context
        );

    private _catchUpFromCoreRevisionMap(extraUnloadedIds?: string[]): void {
        cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(
            this._asCatchUpHost(),
            extraUnloadedIds
        );
    }

    private _catchUpMissingCatalogGlyphs(): void {
        cloudPluginCatchUpMethods._catchUpMissingCatalogGlyphs.call(
            this._asCatchUpHost()
        );
    }

    private _editingSubsetGlyphIdsForCatchUp(
        bridge: PatchSyncEngine
    ): string[] {
        return cloudPluginCatchUpMethods._editingSubsetGlyphIdsForCatchUp.call(
            this._asCatchUpHost(),
            bridge
        );
    }

    private _staleGlyphIdsForCatchUp(
        bridge: PatchSyncEngine,
        prefetchedTokens?: Array<{ glyphId?: string; revision?: string }>
    ): string[] {
        return cloudPluginCatchUpMethods._staleGlyphIdsForCatchUp.call(
            this._asCatchUpHost(),
            bridge,
            prefetchedTokens
        );
    }

    private _glyphIdEligibleForCatchUp(
        bridge: PatchSyncEngine,
        glyphId: string,
        subsetIds: ReadonlySet<string> | string[]
    ): boolean {
        return cloudPluginCatchUpMethods._glyphIdEligibleForCatchUp.call(
            this._asCatchUpHost(),
            bridge,
            glyphId,
            subsetIds
        );
    }

    private _enqueueGlyphCatchUp(
        glyphIds?: string[],
        options?: { includeUnloaded?: boolean },
        prefetchedTokenByGlyphId?: ReadonlyMap<string, string>
    ): void {
        cloudPluginCatchUpMethods._enqueueGlyphCatchUp.call(
            this._asCatchUpHost(),
            glyphIds,
            options,
            prefetchedTokenByGlyphId
        );
    }

    private _scheduleGlyphCatchUpRetry(glyphIds: string[]): void {
        cloudPluginCatchUpMethods._scheduleGlyphCatchUpRetry.call(
            this._asCatchUpHost(),
            glyphIds
        );
    }

    private _refreshAssetLimitsAfterCatalogChange(): void {
        const assetId = this.getCurrentAssetIdForSharing();
        if (!assetId) {
            return;
        }
        if (this._assetLimitsRefreshTimer !== null) {
            window.clearTimeout(this._assetLimitsRefreshTimer);
        }
        this._assetLimitsRefreshTimer = window.setTimeout(() => {
            this._assetLimitsRefreshTimer = null;
            const currentAssetId = this.getCurrentAssetIdForSharing();
            if (currentAssetId === assetId) {
                void this._fetchAssetLimits(assetId);
            }
        }, 500);
    }

    // ── Asset listing ────────────────────────────────────────────

    /**
     * List all cloud assets accessible to the current user.
     */
    async getAssets(): Promise<CloudAsset[]> {
        const user = await this._ensureCloudUser({
            allowSignInPrompt: true
        });
        if (!user) {
            return [];
        }
        const resp = await fetch(`${this._websiteBaseUrl}/api/cloud/assets`, {
            credentials: 'include',
            headers: getCloudRequestHeaders(),
            signal: abortSignalWithTimeout(undefined, 15_000)
        });
        if (!resp.ok) {
            throw new Error(`Failed to list cloud assets: ${resp.status}`);
        }
        const data = (await resp.json()) as { assets: CloudAsset[] };
        for (const asset of data.assets ?? []) {
            this._cacheAssetRole(asset.id, asset.role);
        }
        return data.assets;
    }

    getCurrentAssetIdForSharing(): string | null {
        const currentFont = (window as any).fontManager?.currentFont;
        const currentPlugin = currentFont?.sourcePlugin;
        const currentPluginId = currentPlugin?.getId?.();
        if (currentPlugin !== this && currentPluginId !== this.getId()) {
            return null;
        }

        const rawPath = String(currentFont?.path || '').trim();
        if (!rawPath) {
            return this.activeAssetId;
        }

        if (rawPath.startsWith('cloud://')) {
            return rawPath.slice('cloud://'.length).replace(/^\/+/, '') || null;
        }

        return rawPath.replace(/^\/+/, '') || this.activeAssetId;
    }

    private _resolveShareAssetId(assetId?: string): string {
        return cloudPluginSharingMethods._resolveShareAssetId.call(
            this,
            assetId
        );
    }

    async getShareState(assetId?: string): Promise<CloudShareState> {
        return cloudPluginSharingMethods.getShareState.call(this, assetId);
    }

    async inviteUser(
        email: string,
        role: 'editor' | 'viewer',
        assetId?: string
    ): Promise<{
        invitation: CloudAssetInvitation;
        inviteUrl?: string;
    }> {
        return cloudPluginSharingMethods.inviteUser.call(
            this,
            email,
            role,
            assetId
        );
    }

    async createOwnershipTransfer(
        email: string,
        previousOwnerRole: 'editor' | 'viewer' | 'remove',
        assetId?: string
    ): Promise<{
        ownershipTransfer: CloudOwnershipTransfer;
        transferUrl?: string;
    }> {
        return cloudPluginSharingMethods.createOwnershipTransfer.call(
            this,
            email,
            previousOwnerRole,
            assetId
        );
    }

    async cancelOwnershipTransfer(assetId?: string): Promise<void> {
        return cloudPluginSharingMethods.cancelOwnershipTransfer.call(
            this,
            assetId
        );
    }

    async revokeInvitation(
        invitationId: string,
        assetId?: string
    ): Promise<void> {
        return cloudPluginSharingMethods.revokeInvitation.call(
            this,
            invitationId,
            assetId
        );
    }

    async updateMemberRole(
        userId: string,
        role: 'editor' | 'viewer',
        assetId?: string
    ): Promise<void> {
        return cloudPluginSharingMethods.updateMemberRole.call(
            this,
            userId,
            role,
            assetId
        );
    }

    async removeMember(userId: string, assetId?: string): Promise<void> {
        return cloudPluginSharingMethods.removeMember.call(
            this,
            userId,
            assetId
        );
    }

    syncCatalogGlyphCount(): void {
        const assetId = this.getCurrentAssetIdForSharing();
        if (
            !assetId ||
            this.getCachedAssetRole(assetId) === 'viewer' ||
            this._liveSession?.readOnly === true
        ) {
            return;
        }
        this._postCatalogGlyphCount(assetId);
    }

    /** A collaborator removes a shared font from their own list. */
    async leaveAsset(assetId: string): Promise<void> {
        const user = await this._ensureCloudUser({
            allowSignInPrompt: true
        });
        const userId = typeof user?.id === 'string' ? user.id : '';
        if (!userId) {
            throw new Error('Authentication required');
        }
        if (
            this.getCurrentAssetIdForSharing() === assetId ||
            this._activeAssetId === assetId
        ) {
            this.disconnectFromRoom();
        }
        await this.removeMember(userId, assetId);
        this._cacheAssetRole(assetId, null);
    }

    async deleteAsset(assetId?: string): Promise<void> {
        const user = await this._ensureCloudUser({
            allowSignInPrompt: true
        });
        if (!user) {
            throw new Error('Authentication required');
        }
        const resolvedAssetId = this._resolveShareAssetId(assetId);
        // A live session would keep reconnecting to rooms that are being
        // purged, and each reconnect can recreate an empty room.
        if (
            this.getCurrentAssetIdForSharing() === resolvedAssetId ||
            this._activeAssetId === resolvedAssetId
        ) {
            this.disconnectFromRoom();
        }
        await deleteCloudAssetUntilComplete({
            websiteBaseUrl: this._websiteBaseUrl,
            assetId: resolvedAssetId
        });
    }

    private _postCatalogGlyphCount(assetId: string): void {
        if (this._catalogSyncState.kind === 'draining') {
            this._catalogSyncState.queuedTarget = { assetId };
            return;
        }
        const controller =
            this._catalogSyncState.controller &&
            !this._catalogSyncState.controller.signal.aborted
                ? this._catalogSyncState.controller
                : new AbortController();
        const drainingState: Extract<CatalogSyncState, { kind: 'draining' }> = {
            kind: 'draining',
            epoch: this._catalogSyncState.epoch,
            assetId,
            controller,
            promise: null as unknown as Promise<void>,
            queuedTarget: { assetId },
            orphanState: this._catalogSyncState.orphanState
        };
        this._transitionCatalogSync(drainingState);
        const promise = this._drainCatalogGlyphCount().finally(() => {
            if (this._catalogSyncState !== drainingState) {
                return;
            }
            const nextTarget = drainingState.queuedTarget;
            this._transitionCatalogSync({
                kind: 'idle',
                epoch: drainingState.epoch,
                controller: drainingState.controller,
                queuedTarget: nextTarget,
                orphanState: drainingState.orphanState
            });
            if (nextTarget) {
                this._postCatalogGlyphCount(nextTarget.assetId);
            }
        });
        drainingState.promise = promise;
    }

    /**
     * Posts go out strictly one at a time and are never aborted: an aborted
     * fetch can still commit on the server, so a stale post must never be
     * able to land after a newer one. Each post waits until the room has
     * confirmed every local change (a new glyph's first write is what reserves
     * its quota), then reads the model's current count.
     */
    /**
     * Tells the website which glyph rooms became orphans (deleted locally) or
     * came back (undo), so the server can purge the room, R2 objects and rows
     * once the 24h undo window has passed. On first sync per asset it also
     * sends the full live list so orphans missed by a crash are reconciled.
     * Only owners and editors may do this; after a 403 we stop trying.
     */
    /** First retry delay of a failed glyph orphan post; doubles after. */
    _glyphOrphanRetryDelayMs = 500;

    private _isAssetStillActiveForCatalogSync(assetId: string): boolean {
        const currentAssetId = this.getCurrentAssetIdForSharing();
        if (currentAssetId !== null) {
            return currentAssetId === assetId;
        }
        if (this._activeAssetId !== null) {
            return this._activeAssetId === assetId;
        }
        // Switched to a non-cloud font (Memory/Disk): never report its glyphs
        // against a previously open cloud asset.
        if (window.fontManager?.currentFont) {
            return false;
        }
        return true;
    }

    private async _syncGlyphOrphans(assetId: string): Promise<void> {
        if (!this._isAssetStillActiveForCatalogSync(assetId)) {
            return;
        }
        const syncEpoch = this._catalogSyncEpoch;
        let state = this._glyphOrphanState;
        if (!state || state.assetId !== assetId) {
            state = {
                assetId,
                known: new Set(),
                reconciled: false,
                forbidden: false
            };
            this._glyphOrphanState = state;
        }
        if (state.forbidden) {
            return;
        }
        const live = this._liveCatalogGlyphIds();
        if (!live) {
            return;
        }
        const body: { mark?: string[]; clear?: string[]; live?: string[] } = {};
        if (!state.reconciled) {
            if (live.size > GLYPH_ORPHAN_LIVE_LIST_LIMIT) {
                console.warn(
                    'Font too large to reconcile deleted glyphs; skipping'
                );
                state.reconciled = true;
            } else if (live.size > 0) {
                body.live = [...live];
            }
        } else {
            const removed = [...state.known].filter((id) => !live.has(id));
            const added = [...live].filter((id) => !state.known.has(id));
            if (removed.length) body.mark = removed;
            if (added.length) body.clear = added;
        }
        if (!body.live && !body.mark && !body.clear) {
            state.known = live;
            return;
        }
        // A failed post leaves the server's glyph count too high until the
        // next catalog change, so retry transient failures a few times.
        const ok = await this._postAssetJsonWithRetry(
            assetId,
            '/glyph-orphans',
            body,
            {
                attempts: GLYPH_ORPHAN_SYNC_ATTEMPTS,
                retryDelayMs: this._glyphOrphanRetryDelayMs,
                logLabel: 'Glyph orphan sync',
                shouldContinue: () =>
                    this._catalogSyncEpoch === syncEpoch &&
                    this._isAssetStillActiveForCatalogSync(assetId),
                onResponse: (resp) => {
                    if (resp.status === 401) {
                        return 'done';
                    }
                    if (resp.status === 403 || resp.status === 404) {
                        state.forbidden = true;
                        return 'done';
                    }
                    if (!resp.ok) {
                        // `known` stays untouched, so a later sync resends the diff.
                        console.warn(
                            `Glyph orphan sync failed (${resp.status})`
                        );
                        return 'retry';
                    }
                    return 'done';
                }
            }
        );
        if (
            ok &&
            this._catalogSyncEpoch === syncEpoch &&
            this._glyphOrphanState === state
        ) {
            if (body.live) {
                state.reconciled = true;
            }
            state.known = live;
        }
    }

    /**
     * Every glyph id in the catalog, or null when this window cannot see the
     * whole catalog. Anything missing from the result is scheduled for purge,
     * so a partial list must never be returned: sparse sessions only hold
     * resident glyphs in the model and read the catalog instead.
     */
    private _liveCatalogGlyphIds(): Set<string> | null {
        if (window.windowRole?.isLinkedWindow?.()) {
            return null;
        }
        const bridge = window.patchSyncEngine;
        bridge?.refreshOwnedCatalogFromYDoc?.();
        if (typeof bridge?.listLiveCatalogGlyphIds === 'function') {
            const liveIds = bridge.listLiveCatalogGlyphIds();
            if (liveIds.length > 0) {
                return new Set(liveIds);
            }
        }
        const fontJson = this._currentFontJson();
        const owned = catalogFromCoreJson(
            fontJson ||
                (bridge ? getCloudFontJsonFromBridge(bridge) : null) ||
                {}
        );
        if (owned) {
            return new Set(liveCatalogGlyphIds(owned.glyphCatalog));
        }
        if (bridge?.hasSparseWorkingSet?.()) {
            return null;
        }
        const ids = listGlyphRecords(fontJson || {}).map((glyph) =>
            typeof glyph.id === 'string' ? glyph.id : ''
        );
        return ids.every(Boolean) ? new Set(ids) : null;
    }

    private _getCatalogSyncAbortSignal(): AbortSignal {
        if (
            !this._catalogSyncState.controller ||
            this._catalogSyncState.controller.signal.aborted
        ) {
            this._catalogSyncState.controller = new AbortController();
        }
        return this._catalogSyncState.controller.signal;
    }

    private _getHydrationAbortSignal(): AbortSignal {
        if (
            !this._hydrationAbortController ||
            this._hydrationAbortController.signal.aborted
        ) {
            this._hydrationAbortController = new AbortController();
        }
        return this._hydrationAbortController.signal;
    }

    private async _drainCatalogGlyphCount(): Promise<void> {
        while (this._catalogGlyphCountTarget) {
            const { assetId } = this._catalogGlyphCountTarget;
            const syncEpoch = this._catalogSyncEpoch;
            const syncSignal = this._getCatalogSyncAbortSignal();
            this._catalogGlyphCountTarget = null;
            let stillActive =
                this._catalogSyncEpoch === syncEpoch &&
                this._isAssetStillActiveForCatalogSync(assetId) &&
                this.getCachedAssetRole(assetId) !== 'viewer' &&
                this._liveSession?.readOnly !== true;
            let offline = false;
            for (let wait = 0; stillActive && wait < 120; wait += 1) {
                const durability = await this.waitForCloudGlyphDurability();
                stillActive =
                    this._catalogSyncEpoch === syncEpoch &&
                    this._isAssetStillActiveForCatalogSync(assetId) &&
                    this.getCachedAssetRole(assetId) !== 'viewer' &&
                    this._liveSession?.readOnly !== true;
                if (!stillActive || durability.durable) {
                    break;
                }
                if (durability.reason === 'offline') {
                    offline = true;
                    break;
                }
                try {
                    await waitForRetry(250, syncSignal);
                } catch {
                    stillActive = false;
                    break;
                }
                stillActive =
                    this._catalogSyncEpoch === syncEpoch &&
                    this._isAssetStillActiveForCatalogSync(assetId) &&
                    this.getCachedAssetRole(assetId) !== 'viewer' &&
                    this._liveSession?.readOnly !== true;
            }
            if (!stillActive || offline) {
                continue;
            }
            await this._syncGlyphOrphans(assetId);
            let transportFailures = 0;
            for (let attempt = 0; attempt < 8; attempt += 1) {
                if (
                    this._catalogGlyphCountTarget ||
                    this._catalogSyncEpoch !== syncEpoch ||
                    !this._isAssetStillActiveForCatalogSync(assetId)
                ) {
                    break;
                }
                const glyphCount = this._liveGlyphCount();
                try {
                    const resp = await fetch(
                        `${this._websiteBaseUrl}/api/cloud/assets/${encodeURIComponent(assetId)}/glyph-count`,
                        {
                            method: 'POST',
                            credentials: 'include',
                            headers: getCloudRequestHeaders({
                                'Content-Type': 'application/json'
                            }),
                            body: JSON.stringify({ glyphCount }),
                            signal: abortSignalWithTimeout(undefined, 15_000)
                        }
                    );
                    if (!resp.ok) {
                        const data = (await resp.json().catch(() => ({}))) as {
                            error?: string;
                        };
                        console.warn(
                            data.error ||
                                `Catalog glyph count update failed (${resp.status})`
                        );
                        if (resp.status === 429 || resp.status >= 500) {
                            // Transient server/rate-limit failure: retry with backoff.
                        } else {
                            break;
                        }
                    } else {
                        const data = (await resp.json().catch(() => ({}))) as {
                            glyphCount?: number;
                        };
                        if (Number(data.glyphCount) >= glyphCount) {
                            break;
                        }
                        // Reservation not visible yet; re-read the model and retry.
                    }
                } catch (error) {
                    transportFailures += 1;
                    if (transportFailures > 1) {
                        console.warn(
                            'Catalog glyph count update failed:',
                            error
                        );
                        break;
                    }
                }
                try {
                    await waitForRetry(
                        Math.min(1000, 250 * (attempt + 1)),
                        syncSignal
                    );
                } catch {
                    break;
                }
            }
        }
    }

    // ── Opening a cloud font ─────────────────────────────────────

    /**
     * Open an existing cloud font by asset ID.
     *
     * Flow:
     *  1. Fetch room token from the website.
     *  2. Connect a temporary PatchSyncEngine to the room WebSocket.
     *  3. Wait for the initial CRDT sync to complete.
     *  4. Extract babelfont JSON from the synced Yjs doc.
     *  5. Dispatch `fontLoaded` to trigger the normal font-loading pipeline.
     *  6. Bootstrap the real bridge from the synced Yjs state after
     *     `fontModelReady`, then rebind the adapter to it.
     */
    async openAsset(assetId: string): Promise<void> {
        return cloudPluginOpenMethods.openAsset.call(
            this as unknown as CloudPluginOpenHost,
            assetId
        );
    }

    async saveAs(name: string): Promise<string> {
        return cloudPluginSaveAsMethods.saveAs.call(this, name);
    }

    async connectToRoom(assetId: string): Promise<void> {
        return cloudPluginLiveMethods.connectToRoom.call(this, assetId);
    }

    async connectToRoomWithToken(
        assetId: string,
        token: string,
        roomUrl: string
    ): Promise<void> {
        return cloudPluginLiveMethods.connectToRoomWithToken.call(
            this,
            assetId,
            token,
            roomUrl
        );
    }

    disconnectFromRoom(): void {
        cloudPluginLiveMethods.disconnectFromRoom.call(this);
    }

    async measureCloudSeedBatch(
        assetName: string,
        concurrency: number,
        options?: { transport?: 'auto' | 'pack' | 'per-shard' }
    ): Promise<{
        assetId: string;
        seedMs: number;
        shardCount: number;
        byteLength: number;
        documentIds: string[];
        glyphCount: number;
    }> {
        return cloudPluginMeasureMethods.measureCloudSeedBatch.call(
            this,
            assetName,
            concurrency,
            options
        );
    }

    async measureCloudHydrateBatch(
        assetId: string,
        documentIds: string[],
        concurrency: number,
        options?: { transport?: 'auto' | 'pack' | 'per-shard' }
    ): Promise<{
        hydrateMs: number;
        loaded: number;
        byteLength: number;
    }> {
        return cloudPluginMeasureMethods.measureCloudHydrateBatch.call(
            this,
            assetId,
            documentIds,
            concurrency,
            options
        );
    }

    private _disconnectCurrent(options?: {
        preserveOpeningState?: boolean;
    }): void {
        const preserveOpeningState = options?.preserveOpeningState === true;
        this._cancelPendingBootstrap?.();
        this._cancelPendingBootstrap = null;
        if (
            !preserveOpeningState &&
            (this._openAssetState.kind === 'retry-scheduled' ||
                this._openAssetState.kind === 'retrying')
        ) {
            cloudPluginOpenMethods._cancelOpenRetry.call(
                this as unknown as CloudPluginOpenHost
            );
        }
        this._lastPreparedSeed = null;
        this._assetLimitsEpoch += 1;
        this._transitionCatalogSync(
            {
                kind: 'idle',
                epoch: this._catalogSyncState.epoch + 1,
                controller: null,
                queuedTarget: null,
                orphanState: null
            },
            'disconnect'
        );
        this._assetLimits = null;
        this._stopTrackingActiveAssetSize();
        this._stopEditingSubsetSync();
        this._roomLayoutUnsubscribe?.();
        this._roomLayoutUnsubscribe = null;
        if (this._retiredRoomsTimer) {
            clearTimeout(this._retiredRoomsTimer);
            this._retiredRoomsTimer = null;
        }
        this._writeClosureHydrations.clear();
        this._writeClosureAttemptAt.clear();
        const pending =
            this._liveSession?.pendingSyncCount ??
            (this._activeAssetId
                ? this.getAssetPendingSyncCount(this._activeAssetId)
                : 0);
        this._attachingSession?.destroy?.();
        this._attachingSession = null;
        this._liveSession?.destroy?.();
        this._liveSession = null;
        this._cloudAdapter?.disconnect();
        this._cloudAdapter = null;
        if (this._activeAssetId) {
            this._updatePendingSyncCount(this._activeAssetId, pending);
            this._updateTransferActivity(this._activeAssetId, 'idle');
            this._updateConnectionStatus(this._activeAssetId, 'disconnected');
        }
        this._activeAssetId = null;
        // The font closed, another one opens, or the session is replaced:
        // the next session decides again.
        if (window.windowRole?.isLinkedWindow?.() !== true) {
            this._readOnlyEngine?.setReadOnly?.(null);
        }
        this._readOnlyEngine = null;
        this._offlineEditLimit.reset();
        this._openGeneration += 1;
        if (preserveOpeningState) {
            if (
                this._openAssetState.kind === 'opening' ||
                this._openAssetState.kind === 'retrying'
            ) {
                this._openAssetState.generation = this._openGeneration;
            }
        } else if (this._openAssetState.kind === 'opening') {
            this._openAssetState = {
                kind: 'idle',
                generation: this._openGeneration
            };
        }
        this._hydrationGeneration += 1;
        this._hydrationAbortController?.abort('disconnect');
        this._hydrationAbortController = null;
        if (this._overviewHydrationState.kind === 'hydrating') {
            this._overviewHydrationState.queued.length = 0;
        }
        this._overviewHydrationState = { kind: 'idle' };
        window.windowSync?.notifyCloudBootstrapPending?.();
        // A linked window keeps the state main relayed: main owns the cloud
        // session and relays every change. A reloaded linked window opens
        // its font after main's relay arrived, and wiping it here left the
        // window read-only until main's state happened to change.
    }

    private async _attachLiveSession(options: {
        assetId: string;
        token: string;
        roomUrl: string;
        bridge: PatchSyncEngine;
        bootstrapMode?: 'required' | 'skip';
        checkpointLogId?: number | null;
        connectedTimeoutMs?: number;
        reportConnectionStatus?: boolean;
        hydratedUrlText?: string;
    }): Promise<void> {
        window.windowSync?.notifyCloudBootstrapPending?.();
        this.clearAssetNotice(options.assetId, WRITE_ACCESS_LOST_NOTICE);
        const session = new CloudLiveSession({
            assetId: options.assetId,
            websiteBaseUrl: this._websiteBaseUrl,
            token: options.token,
            roomUrl: options.roomUrl,
            bridge: options.bridge,
            bootstrapMode: options.bootstrapMode ?? 'skip',
            ...(options.checkpointLogId !== undefined
                ? { checkpointLogId: options.checkpointLogId }
                : {}),
            connectedTimeoutMs: options.connectedTimeoutMs,
            onConnectionStatus: (status, detail) => {
                if (
                    this._liveSession !== session &&
                    this._attachingSession !== session
                ) {
                    return;
                }
                console.log(
                    `[${options.assetId}] ${status}${detail ? ` (${detail})` : ''}`
                );
                if (options.reportConnectionStatus !== false) {
                    this._updateConnectionStatus(
                        options.assetId,
                        status,
                        detail
                    );
                }
            },
            onCoreTransportStatus: (status) => {
                if (
                    options.assetId === this._activeAssetId &&
                    (this._liveSession === session ||
                        this._attachingSession === session) &&
                    !window.windowRole?.isLinkedWindow?.()
                ) {
                    this._offlineEditLimit.noteStatus(status);
                    if (status === 'connected') {
                        this._resumeResidentClosureIfRecoverable();
                    }
                }
            },
            onPendingSyncCountChange: (count) => {
                if (
                    this._liveSession !== session &&
                    this._attachingSession !== session
                ) {
                    return;
                }
                this._updatePendingSyncCount(options.assetId, count);
            },
            onTransferActivityChange: (activity) => {
                if (
                    this._liveSession !== session &&
                    this._attachingSession !== session
                ) {
                    return;
                }
                this._updateTransferActivity(options.assetId, activity);
            },
            refreshCredentials: async () => {
                const next = await this._fetchRoomToken(options.assetId);
                return { token: next.token, roomUrl: next.roomUrl };
            },
            // Viewers hold one glyph socket like editors. Edits to the other
            // glyphs in the text arrive through the revision-signal catch-up;
            // a socket per text glyph kept dozens of rooms awake per viewer.
            keepRequestedGlyphSockets: false,
            onReadOnly: () => {
                if (
                    this._liveSession !== session &&
                    this._attachingSession !== session
                ) {
                    return;
                }
                this._noteSessionReadOnly(options.assetId);
            },
            onWriteAccessLost: (kept) => {
                if (
                    this._liveSession !== session &&
                    this._attachingSession !== session
                ) {
                    return;
                }
                this._cacheAssetRole(options.assetId, 'viewer');
                this.setAssetNotice(options.assetId, {
                    kind: WRITE_ACCESS_LOST_NOTICE,
                    tone: 'warning',
                    title:
                        kept > 0
                            ? `You can only view this font now. ${kept === 1 ? '1 unsent edit is' : `${kept} unsent edits are`} kept because write access was removed.`
                            : 'You can only view this font now.'
                });
            },
            onSocketsReady: () => {
                if (this._attachingSession !== session) {
                    return;
                }
                // Publish before the ready barrier. A slow font-core catch-up
                // must not hide a glyph socket that is already open.
                this._liveSession = session;
                this._cloudAdapter = session.coreAdapter;
            }
        });
        this._attachingSession = session;
        this._lastSessionAssetId = options.assetId;
        // A viewer's font refuses local edits from the moment its session
        // opens (the room token fetched for it cached the role).
        this._readOnlyEngine = options.bridge;
        this._syncEngineReadOnly();
        // Rows made while a reconnect left no session go into this one
        // first, in order, before any later row.
        this._writeKeptRows(session, options.assetId);
        const glyphDocumentIds = liveGlyphDocumentIdsFromSubset(
            options.bridge,
            activeEditorGlyphNames()
        );
        try {
            await session.syncLiveDocumentIds(glyphDocumentIds);
        } catch (error) {
            session.disconnect();
            if (this._liveSession === session) {
                this._liveSession = null;
                this._cloudAdapter = null;
            }
            if (this._attachingSession === session) {
                this._attachingSession = null;
            }
            throw error;
        }
        if (this._attachingSession !== session) {
            if (this._liveSession === session) {
                this._liveSession = null;
                this._cloudAdapter = null;
            }
            session.disconnect();
            return;
        }
        this._attachingSession = null;
        this._liveSession = session;
        this._cloudAdapter = session.coreAdapter;
        this._startTrackingActiveAssetSize(options.assetId, options.bridge);
        if (
            !window.windowRole?.isLinkedWindow?.() &&
            (session.coreAdapter?.status === 'connected' ||
                session.status === 'connected')
        ) {
            this._offlineEditLimit.noteStatus('connected');
        }
        this._startEditingSubsetSync(options.bridge);
        if (options.bridge.hasSparseWorkingSet?.()) {
            const text = readUrlState().text || '';
            if (text && text !== options.hydratedUrlText) {
                await this.ensureSparseHydration({ text });
                if (this._liveSession !== session) {
                    return;
                }
            }
        }
        await this._upgradeRoomLayoutOnOpen(
            options.bridge,
            session,
            options.assetId
        );
        if (this._liveSession !== session) {
            return;
        }
        // A peer that upgrades the font to room layout 2 points core at the
        // new rooms; join them.
        this._roomLayoutUnsubscribe?.();
        this._roomLayoutUnsubscribe =
            options.bridge.onRoomLayoutChange?.(() => {
                if (this._liveSession !== session) {
                    return;
                }
                const warn = (error: unknown) => {
                    console.warn(
                        'Cloud: joining the room layout 2 rooms failed:',
                        error
                    );
                };
                // Joining the new layout rooms bootstraps each room's /state
                // once before opening its socket (`loadRoomState: true`).
                const joined = session.syncLiveDocumentIds(
                    liveGlyphDocumentIdsFromSubset(
                        options.bridge,
                        activeEditorGlyphNames()
                    )
                );
                // A rebase: once the new rooms hold the copy here, carry
                // over edits that reached the old rooms after it (this
                // window's own included).
                void (async () => {
                    await joined;
                    if (this._liveSession !== session) {
                        return;
                    }
                    if (!options.bridge.retiredLayoutDocumentIds?.().length) {
                        return;
                    }
                    await session.catchUpRetiredLayoutRooms();
                    if (this._liveSession !== session) {
                        return;
                    }
                    options.bridge.forwardRetiredLayoutEdits?.();
                    this._scheduleRetiredRoomsRelease(options.bridge, session);
                })().catch(warn);
            }) ?? null;
        // Do not HTTP-catch-up the core revision map on attach. After save or
        // R2 hydrate the in-memory glyph docs are already the published
        // snapshots; a dirty revision map would fan GET /live across the
        // catalog. Later remote core commits still enqueue via
        // `_coreHydratedListener`.
    }

    /**
     * A font saved before room layout 2 keeps features, the catalog and
     * kerning in font-core. Its owner moves them to their own rooms when the
     * font opens: adopt the layout here, open the new rooms' sockets (each
     * empty room is seeded from this window's document), and once they are
     * synced send the core change that points peers at them.
     */
    private async _upgradeRoomLayoutOnOpen(
        bridge: PatchSyncEngine,
        session: CloudLiveSession,
        assetId: string
    ): Promise<void> {
        if (
            this.getCurrentAssetRole() !== 'owner' ||
            !this._sessionAllowsMutation()
        ) {
            return;
        }
        const expectedSession = this._liveSession;
        const isStale = () => this._liveSession !== expectedSession;
        if (bridge.roomLayout) {
            // A bucket that outgrew its budget moves the catalog or kerning
            // to more buckets (a rebase), the same way an upgrade does; a
            // font that shrank to half its buckets moves to fewer. A rebase
            // copies the rooms' content, so it waits until this window has
            // all of it: collaborators' latest edits included.
            try {
                // Rooms an earlier rebase moved away from: carry over edits
                // that reached them after the windows that made them closed.
                bridge.retireMovedLayoutRooms?.();
                await session.syncLiveDocumentIds(
                    liveGlyphDocumentIdsFromSubset(
                        bridge,
                        activeEditorGlyphNames()
                    )
                );
                await session.waitForLiveRoomsSynced(60_000);
                if (isStale()) {
                    return;
                }
                if (bridge.retiredLayoutDocumentIds?.().length) {
                    await session.catchUpRetiredLayoutRooms();
                    if (isStale()) {
                        return;
                    }
                    bridge.forwardRetiredLayoutEdits?.();
                    this._scheduleRetiredRoomsRelease(bridge, session);
                }
            } catch {
                return;
            }
            // A day after a move its old rooms are let go (and purged).
            if (bridge.pruneLayoutMoves?.(Date.now() - LAYOUT_MOVE_KEEP_MS)) {
                bridge.publishAdoptedRoomLayout();
            }
            const fill = bridge.roomLayoutFill?.();
            const next = fill
                ? rebasedRoomLayout(bridge.roomLayout, fill)
                : null;
            if (!next || !bridge.rebaseRoomLayout(next)) {
                void this._reportLayoutRooms(assetId, bridge);
                return;
            }
        } else {
            const fontJson = this._currentFontJson();
            if (!fontJson) {
                return;
            }
            const catalog = catalogFromCoreJson(fontJson)?.glyphCatalog;
            const counts = roomLayoutCounts(fontJson);
            const layout = chooseRoomLayout({
                glyphs: catalog ? Object.keys(catalog).length : counts.glyphs,
                kerningPairs: counts.kerningPairs
            });
            if (!bridge.adoptRoomLayout(layout)) {
                return;
            }
        }
        await session.syncLiveDocumentIds(
            liveGlyphDocumentIdsFromSubset(bridge, activeEditorGlyphNames())
        );
        await session.waitForLiveRoomsSynced(60_000);
        await session.waitForLayoutRoomsStored(60_000);
        if (isStale()) {
            return;
        }
        if (bridge.publishAdoptedRoomLayout() && bridge.roomLayout) {
            void this._reportLayoutRooms(assetId, bridge);
            // Edits that reached the old rooms while the copy was stored,
            // and any that still arrive, go to the new rooms.
            if (bridge.retiredLayoutDocumentIds?.().length) {
                bridge.forwardRetiredLayoutEdits?.();
                this._scheduleRetiredRoomsRelease(bridge, session);
            }
        }
    }

    /**
     * Keep a rebase's old rooms live for a while (late edits keep being
     * carried over), then let go of them. The owner's next open picks up
     * whatever reached them after that.
     */
    private _scheduleRetiredRoomsRelease(
        bridge: PatchSyncEngine,
        session: CloudLiveSession
    ): void {
        if (this._retiredRoomsTimer) {
            clearTimeout(this._retiredRoomsTimer);
        }
        this._retiredRoomsTimer = setTimeout(() => {
            this._retiredRoomsTimer = null;
            if (this._liveSession !== session) {
                return;
            }
            bridge.forwardRetiredLayoutEdits?.();
            bridge.dropRetiredLayoutDocs?.();
            void session
                .syncLiveDocumentIds(
                    liveGlyphDocumentIdsFromSubset(
                        bridge,
                        activeEditorGlyphNames()
                    )
                )
                .catch(() => {});
        }, this._retiredRoomsGraceMs);
    }

    private async _postAssetJsonWithRetry(
        assetId: string,
        pathSuffix: string,
        body: unknown,
        options: {
            attempts: number;
            retryDelayMs: number;
            logLabel: string;
            shouldContinue?: () => boolean;
            onResponse?: (resp: Response) => 'done' | 'retry';
        }
    ): Promise<boolean> {
        const syncSignal = this._getCatalogSyncAbortSignal();
        for (let attempt = 0; attempt < options.attempts; attempt += 1) {
            if (options.shouldContinue && !options.shouldContinue()) {
                return false;
            }
            if (attempt > 0) {
                try {
                    await waitForRetry(
                        options.retryDelayMs * 2 ** (attempt - 1),
                        syncSignal
                    );
                } catch {
                    return false;
                }
                if (options.shouldContinue && !options.shouldContinue()) {
                    return false;
                }
            }
            try {
                const resp = await fetch(
                    `${this._websiteBaseUrl}/api/cloud/assets/${encodeURIComponent(assetId)}${pathSuffix}`,
                    {
                        method: 'POST',
                        credentials: 'include',
                        headers: getCloudRequestHeaders({
                            'Content-Type': 'application/json'
                        }),
                        body: JSON.stringify(body),
                        signal: abortSignalWithTimeout(syncSignal, 15_000)
                    }
                );
                if (options.onResponse) {
                    const decision = options.onResponse(resp);
                    if (decision === 'done') {
                        return resp.ok;
                    }
                    continue;
                }
                if (resp.ok || (resp.status >= 400 && resp.status < 500)) {
                    return resp.ok;
                }
                console.warn(`${options.logLabel} failed (${resp.status})`);
            } catch (error) {
                console.warn(`${options.logLabel} failed:`, error);
            }
        }
        return false;
    }

    /** First retry delay of a failed layout room report; doubles after. */
    _layoutRoomsRetryDelayMs = 1000;

    /**
     * Tell the website which catalog and kerning rooms the font's layout
     * uses, plus the old rooms a recent rebase still reads for late edits.
     * Other rooms of earlier layouts are purged after the same window as
     * deleted glyphs. Sent by the owner on every open, so a missed report
     * after a rebase is made up the next time.
     */
    private async _reportLayoutRooms(
        assetId: string,
        bridge: Pick<PatchSyncEngine, 'roomLayout'> &
            Partial<Pick<PatchSyncEngine, 'layoutMovedFromRoomIds'>>
    ): Promise<void> {
        const layout = bridge.roomLayout;
        if (!layout) {
            return;
        }
        const live = [
            ...new Set([
                ...catalogRoomIds(layout),
                ...kerningRoomIds(layout),
                ...(bridge.layoutMovedFromRoomIds?.() ?? [])
            ])
        ];
        const syncEpoch = this._catalogSyncEpoch;
        await this._postAssetJsonWithRetry(
            assetId,
            '/layout-rooms',
            { live },
            {
                attempts: 3,
                retryDelayMs: this._layoutRoomsRetryDelayMs,
                logLabel: 'Layout room report',
                shouldContinue: () =>
                    this._catalogSyncEpoch === syncEpoch &&
                    this._isAssetStillActiveForCatalogSync(assetId)
            }
        );
    }

    private _liveGlyphNamesForSync(): string[] {
        // Viewers and editors both follow the shaped text run plus the current
        // glyph. getLiveVisibleGlyphNames also includes the compile subset
        // snapshot, which opens a Fustat catalog of empty glyph Durable Objects
        // and races GET /state on the glyph the e2e actually probes.
        // A session that holds one glyph socket keeps the last name, so the
        // glyph open in the editor goes last: collaborators’ edits to it then
        // arrive live instead of by catch-up.
        const names = [
            ...textRunBufferGlyphNames(),
            ...activeEditorGlyphNames()
        ].filter(
            (name): name is string =>
                typeof name === 'string' && !!name && name !== 'undefined'
        );
        return names.filter((name, index) => names.lastIndexOf(name) === index);
    }

    private _startEditingSubsetSync(bridge: PatchSyncEngine): void {
        this._stopEditingSubsetSync();
        this._editingSubsetListener = () => {
            if (!this._liveSession) {
                return;
            }
            const glyphDocumentIds = liveGlyphDocumentIdsFromSubset(
                bridge,
                this._liveGlyphNamesForSync()
            );
            void this._liveSession
                .syncLiveDocumentIds(glyphDocumentIds)
                .catch((error) => {
                    console.warn(
                        '[CloudPlugin] Failed to sync live glyph rooms:',
                        error
                    );
                });
        };
        window.addEventListener(
            'editingSubsetChanged',
            this._editingSubsetListener
        );
        window.addEventListener(
            'activeEditorGlyphChanged',
            this._editingSubsetListener
        );
        this._editingSubsetListener();
    }

    private _stopEditingSubsetSync(): void {
        if (this._editingSubsetListener) {
            window.removeEventListener(
                'editingSubsetChanged',
                this._editingSubsetListener
            );
            window.removeEventListener(
                'activeEditorGlyphChanged',
                this._editingSubsetListener
            );
            this._editingSubsetListener = null;
        }
    }

    private _buildCloudDebugSnapshot(): string {
        const fontManager = window.fontManager as
            | (typeof window.fontManager & {
                  workerCacheUpdatePromise?: Promise<unknown> | null;
                  pendingBabelfontJsonSyncAfterDrag?: boolean;
              })
            | undefined;
        const currentFont = window.fontManager?.currentFont;
        const fontCompilation = window.fontCompilation;
        const activeAssetId = this.activeAssetId;
        const status = activeAssetId
            ? this.getAssetConnectionStatus(activeAssetId)
            : this.connectionStatus;
        const detail = activeAssetId
            ? this.getAssetConnectionDetail(activeAssetId)
            : undefined;
        const pendingSyncCount = activeAssetId
            ? this.getAssetPendingSyncCount(activeAssetId)
            : 0;
        const trace = activeAssetId
            ? this.getConnectionTrace(activeAssetId).slice(-12)
            : [];
        const roleLabel = window.windowRole?.getRoleLabel?.() ?? 'Main';
        const connectedAssetIds = [...this._assetConnectionState.entries()]
            .filter(([, record]) => record.status === 'connected')
            .map(([assetId]) => assetId)
            .sort();
        const workerCacheReady =
            typeof fontCompilation?.hasWorkerCacheDocument === 'function'
                ? fontCompilation.hasWorkerCacheDocument()
                : undefined;
        const connectionHealth =
            activeAssetId && this._cloudAdapter?.assetId === activeAssetId
                ? this._cloudAdapter.getConnectionHealth()
                : null;

        return [
            `capturedAt: ${formatCloudDebugTimestamp(Date.now())}`,
            `windowRole: ${roleLabel}`,
            `activeAssetId: ${activeAssetId ?? 'none'}`,
            `fontPath: ${String(currentFont?.path || 'none')}`,
            `cloudBacked: ${currentFont?.isCloudBacked?.() ? 'yes' : 'no'}`,
            `fontChangeVersion: ${currentFont?.changeVersion ?? 'none'}`,
            `compileRequestVersion: ${currentFont?.compileRequestVersion ?? 'none'}`,
            `workerCacheReady: ${workerCacheReady === undefined ? 'unknown' : workerCacheReady ? 'yes' : 'no'}`,
            `workerCacheUpdatePending: ${fontManager?.workerCacheUpdatePromise ? 'yes' : 'no'}`,
            `pendingBabelfontJsonSyncAfterDrag: ${fontManager?.pendingBabelfontJsonSyncAfterDrag ? 'yes' : 'no'}`,
            `connectionStatus: ${status}`,
            ...(detail ? [`connectionDetail: ${detail}`] : []),
            `pendingSyncCount: ${pendingSyncCount}`,
            `transferActivity: ${
                activeAssetId
                    ? this.getAssetTransferActivity(activeAssetId)
                    : 'idle'
            }`,
            `connectedAssetIds: ${connectedAssetIds.length ? connectedAssetIds.join(', ') : 'none'}`,
            `wsReadyState: ${connectionHealth?.wsReadyState ?? 'none'}`,
            `lastInboundAgeMs: ${connectionHealth?.lastInboundAgeMs ?? 'none'}`,
            `livenessTimeoutCount: ${connectionHealth?.livenessTimeoutCount ?? 'none'}`,
            `lastReconnectReason: ${connectionHealth?.lastReconnectReason ?? 'none'}`,
            'trace:',
            ...(trace.length
                ? trace.map(
                      (entry) =>
                          `- ${formatCloudDebugTimestamp(entry.timestamp)} ${entry.status}${entry.detail ? ` | ${entry.detail}` : ''}`
                  )
                : ['- none'])
        ].join('\n');
    }

    private async _ensureCloudUser(options?: {
        allowSignInPrompt?: boolean;
    }): Promise<Record<string, unknown> | null> {
        const authMgr = window.authManager;
        if (!authMgr) {
            return null;
        }

        if (typeof authMgr.ensureCloudSession === 'function') {
            return await authMgr.ensureCloudSession({
                localEmail: this._cloudSessionBootstrapEmail,
                allowSignInPrompt: options?.allowSignInPrompt
            });
        }

        const user = await authMgr.checkAuthStatus().catch(() => null);
        if (user) {
            return user;
        }

        if (options?.allowSignInPrompt !== false) {
            return await authMgr.signIn();
        }

        return null;
    }

    private _normalizeRoomTokenErrorMessage(
        assetId: string,
        message: string
    ): string {
        if (
            this._isCurrentFontOpenForAsset(assetId) &&
            /room-token request failed: 404/i.test(message)
        ) {
            return CLOUD_ASSET_DELETED_MESSAGE;
        }

        return message;
    }

    private async _hydrateCoreDepsConsistent(
        hydrator: CloudAdapter,
        token: string,
        roomUrl: string,
        _assetId: string,
        ioOptions?: CloudShardIoOptions
    ): Promise<Map<string, Uint8Array>> {
        // Live rooms are the sole content truth — no published-pair alignment.
        return hydrator.hydrateDocumentSet(
            token,
            roomUrl,
            [FONT_CORE_DOCUMENT_ID, FONT_DEPS_DOCUMENT_ID],
            ioOptions
        );
    }

    private async _fetchRoomToken(assetId: string): Promise<{
        token: string;
        roomUrl: string;
    }> {
        let data: CloudRoomTokenResult;
        try {
            data = await fetchCloudRoomToken({
                websiteBaseUrl: this._websiteBaseUrl,
                assetId
            });
        } catch (error) {
            if (
                error instanceof CloudRoomTokenError &&
                error.status === 402 &&
                error.code === CLOUD_SUBSCRIPTION_LAPSED_CODE
            ) {
                this.setAssetNotice(assetId, {
                    kind: SUBSCRIPTION_LAPSE_NOTICE,
                    tone: 'error',
                    title: error.message
                });
                throw error;
            }
            if (error instanceof CloudRoomTokenError) {
                throw new Error(
                    this._normalizeRoomTokenErrorMessage(assetId, error.message)
                );
            }
            throw error;
        }
        // A lapsed owner’s fonts keep working for a grace period; say until when.
        if (
            data.subscriptionLapse?.state === 'grace' &&
            data.subscriptionLapse.message
        ) {
            this.setAssetNotice(assetId, {
                kind: SUBSCRIPTION_LAPSE_NOTICE,
                tone: 'warning',
                title: data.subscriptionLapse.message
            });
        } else {
            this.clearAssetNotice(assetId, SUBSCRIPTION_LAPSE_NOTICE);
        }
        this._cacheAssetRole(assetId, extractRoleFromRoomToken(data.token));
        return {
            token: data.token,
            roomUrl: data.roomUrl
        };
    }

    private async _finalizePendingAsset(
        assetId: string,
        seed?: {
            shards: Array<{ documentId: string; bytes: Uint8Array }>;
            receipts: CloudSeededShardAttestation[];
            glyphCount: number;
        }
    ): Promise<void> {
        const shards = seed?.shards ?? [];
        const receipts = seed?.receipts ?? [];
        const coreReceipt = receipts.find(
            (receipt) => receipt.shardId === FONT_CORE_DOCUMENT_ID
        );
        const depsReceipt = receipts.find(
            (receipt) => receipt.shardId === FONT_DEPS_DOCUMENT_ID
        );
        if (!coreReceipt || !depsReceipt) {
            throw new Error(
                'Cloud seed finalize requires core and deps write receipts'
            );
        }
        const url = `${this._websiteBaseUrl}/api/cloud/assets/${encodeURIComponent(assetId)}/finalize`;
        const resp = await fetch(url, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'include',
            headers: getCloudRequestHeaders({
                'Content-Type': 'application/json'
            }),
            body: JSON.stringify({
                glyphCount:
                    seed?.glyphCount ??
                    listGlyphRecords(this._currentFontJson() || {}).length,
                coreRevision: coreReceipt.checkpointSha256,
                depsRevision: depsReceipt.checkpointSha256,
                shardIds: shards.length
                    ? shards.map((shard) => shard.documentId)
                    : receipts.map((receipt) => receipt.shardId),
                receipts
            }),
            signal: abortSignalWithTimeout(undefined, 30_000)
        });
        if (!resp.ok) {
            const failBody = await resp.text().catch(() => '');
            throw new Error(
                `finalize request failed: ${resp.status} ${failBody}`
            );
        }
    }

    private async _abortPendingAsset(assetId: string): Promise<void> {
        const url = `${this._websiteBaseUrl}/api/cloud/assets/${encodeURIComponent(assetId)}/abort`;
        const resp = await fetch(url, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'include',
            headers: getCloudRequestHeaders({
                'Content-Type': 'application/json'
            }),
            body: JSON.stringify({ reason: 'bootstrap_failed' }),
            signal: abortSignalWithTimeout(undefined, 15_000)
        });
        if (resp.status === 404 || resp.ok) {
            // One attempt. A partial purge finishes via resumeAbandonedCloudPurges.
            return;
        }
        const body = await resp.text().catch(() => '');
        throw new Error(`abort request failed: ${resp.status} ${body}`);
    }

    get connectionStatus(): CloudConnectionStatus {
        if (window.windowRole?.isLinkedWindow()) {
            return this._relayedConnectionStatus;
        }
        if (this._activeAssetId) {
            return this.getAssetConnectionStatus(this._activeAssetId);
        }
        return this._liveSession?.status ?? 'disconnected';
    }

    get activeAssetId(): string | null {
        if (window.windowRole?.isLinkedWindow()) {
            return this._relayedAssetId;
        }
        return this._activeAssetId;
    }

    // ── Private helpers ──────────────────────────────────────────

    private async _runExclusiveCloudIo<T>(
        op: 'save' | 'open',
        work: () => Promise<T>
    ): Promise<T> {
        if (this._cloudIoInFlight) {
            throw new Error(
                `Cannot ${op} while another cloud transfer is in progress`
            );
        }
        const run = work();
        this._cloudIoInFlight = run;
        try {
            return await run;
        } finally {
            if (this._cloudIoInFlight === run) {
                this._cloudIoInFlight = null;
            }
        }
    }
}

Object.assign(CloudPlugin.prototype, {
    _openAssetInternal: cloudPluginOpenMethods._openAssetInternal,
    _scheduleOpenRetry: cloudPluginOpenMethods._scheduleOpenRetry,
    _cancelOpenRetry: cloudPluginOpenMethods._cancelOpenRetry,
    _authFailureIsUnreachableBackend:
        cloudPluginOpenMethods._authFailureIsUnreachableBackend,
    _finalizeCurrentFontAsSavedCloudAsset:
        cloudPluginOpenMethods._finalizeCurrentFontAsSavedCloudAsset
});
