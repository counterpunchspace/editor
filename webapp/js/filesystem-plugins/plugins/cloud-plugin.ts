import {
    findRoomsThatDoNotFit,
    roomFitRefusalMessage
} from '../cloud-room-fit';
import {
    LAYOUT_MOVE_KEEP_MS,
    catalogRoomIds,
    chooseRoomLayout,
    kerningRoomIds,
    layoutDocumentIds,
    layoutDocumentKind,
    rebasedRoomLayout,
    roomLayoutCounts
} from '../cloud-room-layout';
import { CloudWalPersistError } from '../../cloud-durable-wal';
import {
    cloneJsonValue,
    parseFeatureVariationGlyphName
} from '../../babelfont-model';
import { broadcastBridgeSparseResidency } from '../../local-sparse-hydrator';
import {
    keepRowUntilSession,
    keptSessionRowCount,
    writeKeptRowsIntoSession
} from './cloud-plugin-session-rows';
import { showNotice } from '../../font-windows/dialogs';
import { flushPendingEdits } from '../../pending-edits';
import type { FileSystemAdapter } from '../../file-system-adapter';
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
import type { HydratedShard } from '../../cloud-adapter-shard-io';
import {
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
    type OpenAssetState
} from './cloud-plugin-open';
import { cloudPluginSaveAsMethods } from './cloud-plugin-save-as';
import { cloudPluginLiveMethods } from './cloud-plugin-live';
import { cloudPluginSharingMethods } from './cloud-plugin-sharing';
import { cloudPluginMeasureMethods } from './cloud-plugin-measure';
import {
    cloudPluginCatchUpMethods,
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
import { unpackReplayValue } from '../../change-log';
import {
    buildCloudOwnedAndDepsInRust,
    closeRustDoc,
    copyRustDoc,
    createRustDocRootView,
    getRustDocHandle
} from '../../rust-doc-store';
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
    stripOwnedFontData,
    type CloudOwnedFontData
} from '../cloud-glyph-catalog';
import { missingRequiredCloudCapabilities } from '../cloud-collab-capabilities';
import {
    readFontDepsIndex,
    resolveHydrationSeeds,
    type FontDepsIndex
} from '../cloud-font-deps';
import {
    CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT,
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId,
    glyphIdFromDocumentId,
    hydrateSparseGlyphsToFixedPoint,
    type EncodedShard
} from '../cloud-document-set';
import {
    evaluateShardSizes,
    evaluateCollabSubmit,
    formatCollabSubmitRejection,
    MAX_SHARD_BYTES,
    MAX_YJS_PACKET_BYTES,
    SPARSE_RESIDENT_GLYPH_BUDGET,
    shouldAutoSparseHydrate,
    shouldExactEncodeAssetSize,
    type ShardSizeGate,
    type CollabSubmitDecision,
    type CollabSubmitRequest
} from '../cloud-shard-limits';
import type { CollaborationMessageEnvelope } from '../../collaboration-message';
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
    encodeCoreDocStateVector,
    sameOptionalBytes,
    extractRoleFromRoomToken,
    fetchCloudWebsite,
    formatCloudDebugTimestamp,
    formatCloudByteCount,
    worstCloudPieceSizeReport,
    cloudPieceSizeWarningState,
    glyphNameForCloudDocument,
    formatCloudStatusTooltipHtml,
    getCloudFontJsonFromBridge,
    captureCloudSaveSeedState,
    waitForCloudSaveReady,
    type CloudPreparedSeedShards,
    type CloudSaveSeedCapture,
    type CloudAssetSizeWarningState,
    type CloudSaveSizeWarningState,
    type CloudAssetRole,
    type CloudLiveShardStats,
    type CloudEligibility,
    type CloudSaveAsBlocker,
    type CloudAssetLimits
} from './cloud-plugin-support';

export {
    committedEntryAsApplied,
    deletedGlyphIdsFromCommittedEntries,
    catalogGlyphNameFromCommittedEntry,
    depsGlyphNamesFromCommittedEntries,
    pathFromCommittedEntry,
    committedChangeAffectsResidentClosure,
    decodeBase64UrlJson,
    encodeCoreDocStateVector,
    sameOptionalBytes,
    extractRoleFromRoomToken,
    normalizeCloudComponentTransform,
    formatCloudByteCount,
    describeCloudStoredPiece,
    formatCloudStatusTooltipHtml,
    validateCloudExportForFontOpen,
    glyphIdsFromCoreJson,
    catalogEntriesFromCoreJson,
    estimateCloudTransferTimeoutMs,
    captureCloudSaveSeedState,
    recaptureCloudSaveSeedIfBridgeChanged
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

export type CloudRelayConnectionState = {
    assetId: string | null;
    status: CloudConnectionStatus;
    detail?: string;
    pendingSyncCount?: number;
    transferActivity?: CloudTransferActivity;
    walHealth?: 'ready' | 'unavailable' | null;
    canMutate?: boolean;
    notice?: CloudAssetNotice;
    offlineLevel?: OfflineLevel;
    readOnlyReason?: string | null;
    roomHasAllEdits?: boolean;
    userId?: string;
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
    walHealth?: 'ready' | 'unavailable' | null;
    trace: CloudAssetConnectionTraceEntry[];
    everConnected: boolean;
    lastAlertedError?: string;
};

const WRITE_ACCESS_LOST_NOTICE = 'write-access-lost';
/** Shown with every edit the engine refuses while this user may only view. */
export const WRITE_ACCESS_READ_ONLY_REASON =
    'You no longer have write access to this font.';
/** Shown with every edit the engine refuses while editing is paused offline. */
export const OFFLINE_PAUSED_READ_ONLY_REASON =
    'Editing is paused while offline. Reconnect to keep editing.';
const SUBSCRIPTION_LAPSE_NOTICE = 'subscription-lapse';

const console = new Logger('CloudPlugin');
const CLOUD_PLUGIN_UI_ENABLED = true;
const CLOUD_ASSET_DELETED_MESSAGE = 'Cloud asset was deleted';
const CLOUD_ASSET_LOCALIZED_EVENT = 'cloudAssetLocalizedToMemory';
export { CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT };

const GLYPH_ORPHAN_LIVE_LIST_LIMIT = 20000;
/** Tries per glyph orphan post before waiting for the next catalog change. */
const GLYPH_ORPHAN_SYNC_ATTEMPTS = 4;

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
          abortController: AbortController;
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

export type PendingCatalogProjection = {
    catalogDirty: boolean;
    catalogFullRebuild: boolean;
    deletedGlyphIds: Set<string>;
    catalogGlyphs: Set<string>;
    addedGlyphIds: Record<string, string>;
    addedGlyphRecords: Record<string, Record<string, unknown>>;
    depsGlyphs: Set<string>;
};

export type CatalogProjectionState =
    | { kind: 'idle' }
    | { kind: 'queued'; pending: PendingCatalogProjection }
    | { kind: 'flushing'; pending: PendingCatalogProjection | null };

export type RelayedCloudState =
    | { kind: 'none' }
    | {
          kind: 'active';
          assetId: string;
          status: CloudConnectionStatus;
          detail?: string;
          pendingSyncCount: number;
          transferActivity: CloudTransferActivity;
          walHealth: 'ready' | 'unavailable' | null;
          canMutate: boolean | null;
          offlineLevel: OfflineLevel;
      };

type CloudAssetSizePolicy = {
    maxCloudAssetBytes: number;
    warningCloudAssetBytes: number;
};

function preferSizeWarningState<T extends { tone: 'warning' | 'error' }>(
    piece: T | null,
    total: T | null
): T | null {
    if (piece?.tone === 'error') return piece;
    if (total?.tone === 'error') return total;
    return piece ?? total;
}

export type CloudSessionSlotState =
    | { kind: 'disconnected' }
    | { kind: 'attaching'; session: CloudLiveSession }
    | {
          kind: 'live';
          session: CloudLiveSession;
          coreAdapter: CloudAdapter | null;
      };

export class CloudPlugin extends FilesystemPlugin {
    private _sessionSlot: CloudSessionSlotState = { kind: 'disconnected' };
    /** Compatibility-only fallback when unit tests assign `_cloudAdapter` without a live session. */
    private _legacyStandaloneAdapter: CloudAdapter | null = null;
    /** Read-only view of the active cloud session slot lifecycle. */
    get sessionSlotState(): CloudSessionSlotState {
        return this._sessionSlot ?? { kind: 'disconnected' };
    }
    private get _activeSession(): CloudLiveSession | null {
        return this._sessionSlot?.kind === 'live' ||
            this._sessionSlot?.kind === 'attaching'
            ? this._sessionSlot.session
            : null;
    }
    private get _liveSession(): CloudLiveSession | null {
        return this._sessionSlot?.kind === 'live'
            ? this._sessionSlot.session
            : null;
    }
    private set _liveSession(session: CloudLiveSession | null) {
        this._legacyStandaloneAdapter = null;
        if (session) {
            this._sessionSlot = {
                kind: 'live',
                session,
                coreAdapter:
                    session.coreAdapter ??
                    (this._sessionSlot?.kind === 'live'
                        ? this._sessionSlot.coreAdapter
                        : null)
            };
        } else if (this._sessionSlot?.kind === 'live') {
            this._sessionSlot = { kind: 'disconnected' };
        }
    }
    private get _attachingSession(): CloudLiveSession | null {
        return this._sessionSlot?.kind === 'attaching'
            ? this._sessionSlot.session
            : null;
    }
    private set _attachingSession(session: CloudLiveSession | null) {
        if (session) {
            this._legacyStandaloneAdapter = null;
            this._sessionSlot = { kind: 'attaching', session };
        } else if (this._sessionSlot?.kind === 'attaching') {
            this._sessionSlot = { kind: 'disconnected' };
        }
    }
    private get _cloudAdapter(): CloudAdapter | null {
        return this._sessionSlot?.kind === 'live'
            ? this._sessionSlot.coreAdapter
            : (this._legacyStandaloneAdapter ?? null);
    }
    private set _cloudAdapter(adapter: CloudAdapter | null) {
        if (this._sessionSlot?.kind === 'live') {
            this._legacyStandaloneAdapter = null;
            this._sessionSlot = {
                kind: 'live',
                session: this._sessionSlot.session,
                coreAdapter: adapter
            };
        } else {
            this._legacyStandaloneAdapter = adapter;
        }
    }
    /** The font of the last session, for rows kept while there is none. */
    private _lastSessionAssetId: string | null = null;
    private _roomLayoutUnsubscribe: (() => void) | null = null;
    /** Lets go of a rebase's old rooms once their late edits are in. */
    private _retiredRoomsTimer: ReturnType<typeof setTimeout> | null = null;
    /** How long a window keeps a rebase's old rooms live after the move. */
    _retiredRoomsGraceMs = 10 * 60 * 1000;
    /**
     * The engine of the font this window's cloud session edits: the one
     * `setReadOnly` goes to. Null while no cloud font is connected.
     */
    private _readOnlyEngine: PatchSyncEngine | null = null;
    private _editingSubsetListener: (() => void) | null = null;
    private _catalogProjection: CatalogProjectionState = { kind: 'idle' };
    /** Read-only view of the local catalog/deps projection lifecycle. */
    get catalogProjectionState(): CatalogProjectionState {
        return this._catalogProjection;
    }
    private _activeAssetId: string | null = null;
    private _openAssetState: OpenAssetState = { kind: 'idle', generation: 0 };
    private _cancelPendingBootstrap: (() => void) | null = null;
    /** Read-only view of the cloud asset open / offline-retry lifecycle. */
    get openAssetState(): OpenAssetState {
        return this._openAssetState;
    }
    private _relayedState: RelayedCloudState = { kind: 'none' };
    /** Edits of linked windows on their way into the write-ahead log. */
    private _relaysUnderway = 0;
    /** Read-only view of main’s relayed cloud state in a linked window. */
    get relayedCloudState(): RelayedCloudState {
        return this._relayedState;
    }
    /** Pauses editing after a long disconnect; see offline-edit-limit.ts. */
    _offlineEditLimit = new OfflineEditLimit({
        limitMs: OFFLINE_EDIT_LIMIT_MS,
        onReconnectAfterPause: () => this._reloadAfterOfflinePause(),
        onLevelChange: (level) => this._onOfflineLevelChange(level)
    });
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
    /** Read-only view of the server-side catalog/glyph-count/orphan sync lifecycle. */
    get catalogSyncState(): CatalogSyncState {
        return this._catalogSyncState;
    }
    private _transitionCatalogSync(
        next: CatalogSyncState,
        abortReason?: string
    ): void {
        const prev = this._catalogSyncState;
        if (prev === next) return;
        if (prev.controller && prev.controller !== next.controller)
            prev.controller.abort(abortReason ?? 'transition');
        this._catalogSyncState = next;
    }
    private _activeAssetDisposers: Array<() => void> = [];
    private _residentClosureState: ResidentClosureState = { kind: 'idle' };
    /** Read-only view of the sparse resident-closure hydration lifecycle. */
    get residentClosureState(): ResidentClosureState {
        return this._residentClosureState;
    }
    private _transitionResidentClosure(next: ResidentClosureState): void {
        const prev = this._residentClosureState;
        if (prev === next) return;
        if (prev.kind === 'scheduled') {
            const keptTimer =
                next.kind === 'scheduled' && next.timer === prev.timer;
            if (!keptTimer) window.clearTimeout(prev.timer);
        }
        this._residentClosureState = next;
    }
    private _writeClosureHydrations = new Set<string>();
    /** Last write-closure hydration attempt per glyph, so canMutate does not refetch in a loop. */
    private _writeClosureAttemptAt = new Map<string, number>();
    private _seenGlyphRevisions = new Map<string, string>();
    private _glyphRevisionSnapshotReady = false;
    private readonly _glyphCatchUpStates = new Map<string, GlyphCatchUpState>();
    private _glyphCatchUpRetryTimer: number | null = null;
    /** Read-only view of a glyph document's catch-up lifecycle state. */
    getGlyphCatchUpState(documentId: string): GlyphCatchUpState | undefined {
        return this._glyphCatchUpStates.get(documentId);
    }
    /** Delete settled/idle entries from `_glyphCatchUpStates` (PM-318). */
    private _pruneSettledGlyphCatchUpStates(): void {
        for (const [docId, state] of this._glyphCatchUpStates) {
            if (
                state.kind === 'pending-retry' &&
                state.attempts === 0 &&
                !state.forceBody &&
                !state.queuedForRetry
            ) {
                this._glyphCatchUpStates.delete(docId);
            }
        }
    }
    /** Force the next HTTP catch-up for `glyphId` to download the full body. */
    markGlyphCatchUpForceBody(glyphId: string): void {
        this._pruneSettledGlyphCatchUpStates();
        const docId = glyphDocumentId(glyphId);
        const existing = this._glyphCatchUpStates.get(docId);
        if (existing?.kind === 'terminal') return;
        if (existing) {
            existing.forceBody = true;
            return;
        }
        this._glyphCatchUpStates.set(docId, {
            kind: 'pending-retry',
            attempts: 0,
            forceBody: true,
            queuedForRetry: false
        });
    }
    /** Glyph ids (not document ids) whose catch-up is in flight or pending retry. */
    private _glyphIdsWithCatchUpInFlight(): string[] {
        const ids: string[] = [];
        for (const [documentId, state] of this._glyphCatchUpStates) {
            if (
                (state.kind === 'in-flight' ||
                    (state.kind === 'pending-retry' && state.queuedForRetry)) &&
                documentId.startsWith('glyph:')
            )
                ids.push(documentId.slice('glyph:'.length));
        }
        return ids;
    }
    /** True while an HTTP catch-up for `glyphName` is in flight or queued for retry. */
    isGlyphCatchUpInFlight(glyphName: string): boolean {
        if (!glyphName || this._glyphCatchUpStates.size === 0) return false;
        const bridge = this._activeAssetSizeBridge ?? window.patchSyncEngine;
        let documentId = bridge?.glyphDocumentIdForName?.(glyphName) ?? null;
        if (!documentId) {
            const glyph =
                window.currentFontModel?.resolveGlyphView?.(glyphName);
            const fallbackId =
                glyph && 'id' in glyph && typeof glyph.id === 'string'
                    ? glyph.id
                    : '';
            if (fallbackId) documentId = glyphDocumentId(fallbackId);
        }
        if (!documentId) return false;
        const state = this._glyphCatchUpStates.get(documentId);
        return (
            !!state &&
            (state.kind === 'in-flight' ||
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
    private _assetEstimatedBytesByAssetId = new Map<string, number>();
    private _activeAssetSizeBridge: PatchSyncEngine | null = null;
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
        )
            return;
        const recoveryPath = this._getDeletedAssetRecoveryPath();
        currentFont.sourcePlugin = memoryPlugin;
        currentFont.path = recoveryPath;
        currentFont.fileHandle = undefined;
        currentFont.directoryHandle = undefined;
        currentFont.documentState.loseSource();
        window.windowSync?.announceFontHome();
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
        super(stubAdapter as unknown as FileSystemAdapter);
        // The browser knows the network is gone before the socket does.
        window.addEventListener('offline', () => {
            if (
                this._activeAssetId &&
                this._liveSession &&
                !window.windowRole?.isLinkedWindow?.()
            )
                this._offlineEditLimit.noteBrowserOffline();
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
            const session = this._liveSession ?? this._attachingSession;
            if (detail?.isAuthenticated) {
                // A session that expired mid-edit stopped the sync; resume it.
                session?.resumeAfterSignIn();
            } else if (detail?.isAuthenticated === false)
                session?.markSignedOut?.();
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
        return this.getAdapter() as unknown as CloudAdapter;
    }
    /**
     * Why local edits to the connected cloud font are refused, or null when
     * they are not: this user is a viewer, or the room refused an edit for
     * lack of write access in this session.
     */
    private _engineReadOnlyReason(): string | null {
        if (this._offlineEditLimit.paused)
            return OFFLINE_PAUSED_READ_ONLY_REASON;
        const session = this._liveSession ?? this._attachingSession;
        if (session?.readOnly === true) return WRITE_ACCESS_READ_ONLY_REASON;
        const assetId = this._activeAssetId;
        if (assetId && this.getCachedAssetRole(assetId) === 'viewer')
            return WRITE_ACCESS_READ_ONLY_REASON;
        return null;
    }
    /**
     * Make the connected font's engine refuse local edits while this user
     * may not write, and accept them again when write access is back. A
     * linked window has no session of its own: it follows main's relayed
     * verdict (applyRelayedConnectionState).
     */
    private _syncEngineReadOnly(): void {
        if (window.windowRole?.isLinkedWindow?.() === true) return;
        this._readOnlyEngine?.setReadOnly?.(this._engineReadOnlyReason());
    }
    /** The session stopped sending edits: lock the font now, here and in linked windows. */
    private _noteSessionReadOnly(assetId: string): void {
        if (assetId !== this._activeAssetId) return;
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
        if (assetId === this._activeAssetId) this._syncEngineReadOnly();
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
        )
            return;
        if (notice) this._assetNoticeByAssetId.set(assetId, notice);
        else this._assetNoticeByAssetId.delete(assetId);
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
    /** Tell the user which offline edits the font’s new rooms can’t take. */
    reportEditsNotCarriedOver(names: string[]): void {
        showNotice(
            `This font moved to new cloud storage before your offline edits were sent. Not everything could be transferred: ${names.join(', ')}. Please check these and make the edits again. A copy of the unsent edits stays on this device.`,
            { label: 'OK', run: () => undefined }
        );
    }
    /** Clears a notice only if it is still the one of this kind. */
    clearAssetNotice(assetId: string, kind: string): void {
        if (this._assetNoticeByAssetId.get(assetId)?.kind === kind)
            this.setAssetNotice(assetId, null);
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
                      policy,
                      'status'
                  )
                : null;
        return preferSizeWarningState(piece, total);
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
        if (!shards.some((shard) => shard.byteLength > 0)) return null;
        const worst = worstCloudPieceSizeReport(evaluateShardSizes(shards));
        if (!worst) return null;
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
                (this._relayedState.kind === 'active' &&
                    this._relayedState.assetId === assetId));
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
        const total = policy
            ? this._getAssetSizeWarningStateForByteLength(
                  byteLength,
                  policy,
                  'save'
              )
            : null;
        return preferSizeWarningState(piece, total);
    }
    private _getAssetSizeWarningStateForByteLength(
        byteLength: number,
        policy: CloudAssetSizePolicy,
        kind: 'status'
    ): CloudAssetSizeWarningState | null;
    private _getAssetSizeWarningStateForByteLength(
        byteLength: number,
        policy: CloudAssetSizePolicy,
        kind: 'save'
    ): CloudSaveSizeWarningState | null;
    private _getAssetSizeWarningStateForByteLength(
        byteLength: number,
        policy: CloudAssetSizePolicy,
        kind: 'status' | 'save' = 'status'
    ): CloudAssetSizeWarningState | CloudSaveSizeWarningState | null {
        const current = formatCloudByteCount(byteLength);
        const limit = formatCloudByteCount(policy.maxCloudAssetBytes);
        const isSave = kind === 'save';
        if (byteLength > policy.maxCloudAssetBytes) {
            return {
                visible: true,
                title: isSave
                    ? `Cloud save blocked: Font exceeds the current cloud size limit (${current} of ${limit}). A larger compaction tier is required before saving to cloud.`
                    : `Cloud status: Font exceeds the current cloud size limit (${current} of ${limit}). Cloud editing will stop working until a larger compaction tier exists.`,
                label: 'Too large',
                icon: isSave ? 'sync_problem' : 'cloud_alert',
                tone: 'error',
                ...(isSave ? { canSave: false } : {})
            };
        }
        if (byteLength >= policy.warningCloudAssetBytes) {
            return {
                visible: true,
                title: isSave
                    ? `Cloud save warning: Font is near the current cloud size limit (${current} of ${limit}). Saving may still work now, but cloud editing can stop working if the font grows further.`
                    : `Cloud status: Font is near the current cloud size limit (${current} of ${limit}).`,
                label: 'Near limit',
                icon: 'warning',
                tone: 'warning',
                ...(isSave ? { canSave: true } : {})
            };
        }
        return null;
    }
    private _resolveAssetMetric<T>(
        assetId: string,
        relayed: T,
        fromLive: (source: CloudLiveSession | CloudAdapter) => T,
        fromState: (record: CloudAssetConnectionRecord | undefined) => T
    ): T {
        if (
            window.windowRole?.isLinkedWindow() &&
            this._relayedState.kind === 'active' &&
            assetId === this._relayedState.assetId
        )
            return relayed;
        if (this._activeAssetId === assetId) {
            const source = this._liveSession ?? this._cloudAdapter;
            if (source) return fromLive(source);
        }
        return fromState(this._assetConnectionState.get(assetId));
    }
    /**
     * Edits of `assetId` that have not reached the cloud. Rows kept in memory
     * because no session is there count too: a cloud font without its session
     * never looks saved while it holds an edit (CT-47).
     */
    getAssetPendingSyncCount(assetId: string): number {
        return (
            this._sessionPendingSyncCount(assetId) +
            keptSessionRowCount(this, assetId)
        );
    }
    private _sessionPendingSyncCount(assetId: string): number {
        return this._resolveAssetMetric(
            assetId,
            this._relayedState.kind === 'active'
                ? this._relayedState.pendingSyncCount
                : 0,
            (source) => source.pendingSyncCount,
            (record) => record?.pendingSyncCount ?? 0
        );
    }
    getAssetWalHealth(assetId: string): 'ready' | 'unavailable' | null {
        return this._resolveAssetMetric(
            assetId,
            this._relayedState.kind === 'active'
                ? this._relayedState.walHealth
                : null,
            (source) =>
                source.walHealth === 'ready' ||
                source.walHealth === 'unavailable'
                    ? source.walHealth
                    : null,
            (record) => record?.walHealth ?? null
        );
    }
    getAssetTransferActivity(assetId: string): CloudTransferActivity {
        return this._resolveAssetMetric(
            assetId,
            this._relayedState.kind === 'active'
                ? this._relayedState.transferActivity
                : 'idle',
            (source) => source.transferActivity,
            (record) => record?.transferActivity ?? 'idle'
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
        if (!assetId) return null;
        return this.getCachedAssetRole(assetId);
    }
    canMutateCurrentAsset(): boolean {
        const currentFont = window.fontManager?.currentFont;
        if (!currentFont?.isCloudBacked?.()) return true;
        const linked = window.windowRole?.isLinkedWindow?.() === true;
        const relayedCanMutate =
            this._relayedState.kind === 'active'
                ? this._relayedState.canMutate
                : null;
        if (linked) {
            // Main owns the cloud session: its role, access, sign-in and
            // outbox health decide, and an edit made while main is gone
            // would never reach the cloud.
            if (
                relayedCanMutate === false ||
                window.windowSync?.linkedReadOnly === true
            )
                return false;
        }
        // A linked window has no session of its own: its connection status is
        // main's, relayed, and main keeps editing through a reconnect (a room
        // token renews every 15 minutes) while its outbox holds the edits.
        const sessionAllows =
            linked && relayedCanMutate !== null
                ? relayedCanMutate
                : this._sessionAllowsMutation();
        if (!sessionAllows) return false;
        const outlineEditor = window.glyphCanvas?.outlineEditor as
            { active?: boolean; currentGlyphName?: string | null } | undefined;
        const rawOutlineGlyphName =
            outlineEditor?.active &&
            typeof outlineEditor.currentGlyphName === 'string' &&
            outlineEditor.currentGlyphName &&
            outlineEditor.currentGlyphName !== 'undefined'
                ? outlineEditor.currentGlyphName
                : null;
        const outlineGlyphName = rawOutlineGlyphName
            ? (parseFeatureVariationGlyphName(rawOutlineGlyphName)?.baseName ??
              rawOutlineGlyphName)
            : null;
        const rawGlyphName =
            outlineGlyphName || window.glyphCanvas?.getCurrentGlyphName?.();
        const glyphName =
            typeof rawGlyphName === 'string' &&
            rawGlyphName &&
            rawGlyphName !== 'undefined'
                ? (parseFeatureVariationGlyphName(rawGlyphName)?.baseName ??
                  rawGlyphName)
                : rawGlyphName;
        // Text mode reports the sentinel string "undefined" from
        // getCurrentGlyphName, and a sparse recompile can reshape the text run
        // so `getCurrentGlyphName()` drifts away from `outlineEditor.currentGlyphName`.
        // Prefer the outline editor’s active glyph when editing outlines.
        const editingSparseHiddenGlyph =
            !!outlineEditor?.active &&
            !!glyphName &&
            glyphName !== 'undefined' &&
            window.patchSyncEngine?.hasSparseWorkingSet?.() &&
            window.patchSyncEngine.isSparseWorkingGlyphName?.(glyphName) ===
                false;
        if (editingSparseHiddenGlyph) return false;
        if (
            outlineEditor?.active &&
            glyphName &&
            glyphName !== 'undefined' &&
            this._sparseWriteBlocked(glyphName)
        )
            return false;
        return true;
    }
    /** The offline strip’s level in this window. */
    getOfflineLevel(): OfflineLevel {
        return window.windowRole?.isLinkedWindow?.()
            ? this._relayedState.kind === 'active'
                ? this._relayedState.offlineLevel
                : 'none'
            : this._offlineEditLimit.level;
    }
    private _onOfflineLevelChange(level: OfflineLevel): void {
        const assetId = this._activeAssetId;
        window.dispatchEvent(
            new CustomEvent(OFFLINE_LEVEL_EVENT, { detail: { assetId, level } })
        );
        this._syncEngineReadOnly();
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
        if (this._offlineEditLimit.paused) return false;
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
            if (accessRevoked || reconnectForbidden) return false;
        }
        const connectionDetail = this._activeAssetId
            ? this.getAssetConnectionDetail(this._activeAssetId)
            : undefined;
        if (connectionDetail === 'tail_full') return false;
        const role = this.getCurrentAssetRole();
        if (role === 'viewer') return false;
        const walHealth = this._liveSession?.walHealth;
        if (this._liveSession) {
            if (walHealth !== 'ready') return false;
        } else if (this.connectionStatus !== 'connected') return false;
        if (
            this._eligibility &&
            missingRequiredCloudCapabilities(this._eligibility.capabilities)
                .length
        )
            return false;
        return true;
    }
    private _sparseWriteBlocked(glyphName: string): boolean {
        const blockers =
            window.patchSyncEngine?.listSparseWriteBlockers?.([glyphName]) ??
            [];
        if (!blockers.length) return false;
        const now = Date.now();
        if (
            !this._writeClosureHydrations.has(glyphName) &&
            now - (this._writeClosureAttemptAt.get(glyphName) ?? 0) > 10000
        ) {
            // PM-318: Prune expired entries (>10s) and bound map size at 256.
            for (const [key, ts] of this._writeClosureAttemptAt) {
                if (now - ts > 10000) this._writeClosureAttemptAt.delete(key);
            }
            while (this._writeClosureAttemptAt.size >= 256) {
                const oldest = this._writeClosureAttemptAt.keys().next().value;
                if (oldest === undefined) break;
                this._writeClosureAttemptAt.delete(oldest);
            }
            this._pruneSettledGlyphCatchUpStates();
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
    async prepareMetricsKeyInput(rawKey: string): Promise<boolean> {
        const bridge = window.patchSyncEngine;
        const missing =
            bridge?.listNonResidentMetricsKeyReferences?.(rawKey) ?? [];
        if (!missing.length) return true;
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
        if (!session) return { kind: 'no-session' };
        if (keptSessionRowCount(this, this._outboxAssetId()) > 0)
            return { kind: 'behind-kept', session };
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
        if (assetId) this._emitConnectionStatus(assetId);
        if (route.kind === 'no-session')
            return Promise.reject(new CloudSessionMissingError(documentId));
        if (assetId) this._writeKeptRows(route.session, assetId);
        return written;
    }
    private _outboxAssetId(): string | null {
        return this._activeAssetId ?? this._lastSessionAssetId ?? null;
    }
    /** Write the rows kept while there was no session into `session`. */
    private _writeKeptRows(session: CloudLiveSession, assetId: string): void {
        if (!keptSessionRowCount(this, assetId)) return;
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
        ).then(() => this._emitConnectionStatus(assetId));
    }
    private _routeOutboxWrite<T>(
        documentId: string,
        write: (session: CloudLiveSession) => Promise<T>
    ): Promise<T> {
        const route = this._outboxRowRoute();
        return route.kind !== 'direct'
            ? this._keepOutboxRow(route, documentId, write)
            : write(route.session);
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
        return this._routeOutboxWrite(documentId, (session) =>
            session.persistOutgoingUpdate(
                update,
                collaborationMessage,
                documentId,
                dependsOn
            )
        );
    }
    /** Keep a held (not yet sent) burst in the device outbox. */
    async stageHeldCloudUpdate(
        update: Uint8Array,
        collaborationMessage: CollaborationMessageEnvelope,
        documentId: string,
        replaceId?: string | null,
        dependsOn?: string[]
    ): Promise<boolean> {
        return this._routeOutboxWrite(documentId, (session) =>
            session.stageHeldUpdate(
                update,
                collaborationMessage,
                documentId,
                replaceId,
                dependsOn
            )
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
        if (route.kind === 'behind-kept') await dropped;
        else {
            // Not durable yet is not an error for a drop.
            dropped.catch(() => undefined);
        }
    }
    async replayPendingOfflinePublishes(): Promise<void> {
        await this._liveSession?.replayPendingOfflinePublishes();
    }
    async waitForCloudGlyphDurability(): Promise<{
        durable: boolean;
        reason?: string;
        pendingCount?: number;
    }> {
        if (!this._liveSession)
            return { durable: false, reason: 'no-live-session' };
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
        if (status === 'error') return true;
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
        if (detail) record.detail = detail;
        else delete record.detail;
        record.trace.push({
            timestamp: Date.now(),
            status,
            ...(detail ? { detail } : {})
        });
        if (record.trace.length > 50)
            record.trace.splice(0, record.trace.length - 50);
        if (status === 'connected') record.everConnected = true;
        if (
            assetId === this._activeAssetId &&
            this._liveSession &&
            !window.windowRole?.isLinkedWindow?.() &&
            (status === 'disconnected' ||
                (status === 'connected' &&
                    (!this._liveSession.coreAdapter ||
                        this._liveSession.coreAdapter.status === 'connected')))
        )
            this._offlineEditLimit.noteStatus(status);
        if (status !== 'error') delete record.lastAlertedError;
        else if (detail === CLOUD_ASSET_DELETED_MESSAGE)
            this.handleDeletedAsset(assetId, detail);
        this._emitConnectionStatus(assetId, {
            notifyBootstrapReady: status === 'connected'
        });
    }
    private _updatePendingSyncCount(assetId: string, count: number): void {
        const normalized = Math.max(0, count);
        const walHealth = this.getAssetWalHealth(assetId);
        const existing = this._assetConnectionState.get(assetId);
        if (
            existing &&
            existing.pendingSyncCount === normalized &&
            existing.walHealth === walHealth
        )
            return;
        const record = this._getOrCreateAssetConnectionRecord(assetId);
        record.pendingSyncCount = normalized;
        record.walHealth = walHealth;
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
        const walHealth = this.getAssetWalHealth(assetId);
        if (window.windowRole?.isMainWindow()) {
            window.windowSync?.broadcastCloudConnectionStatus?.(
                this._buildRelayConnectionState(assetId)
            );
            if (options?.notifyBootstrapReady)
                window.windowSync?.notifyCloudBootstrapReady?.();
        }
        window.dispatchEvent(
            new CustomEvent('cloudConnectionStatusChanged', {
                detail: {
                    assetId,
                    status,
                    detail,
                    pendingSyncCount,
                    transferActivity,
                    walHealth
                }
            })
        );
    }
    private _updateTransferActivity(
        assetId: string,
        activity: CloudTransferActivity
    ): void {
        const existing = this._assetConnectionState.get(assetId);
        if (existing && existing.transferActivity === activity) return;
        this._getOrCreateAssetConnectionRecord(assetId).transferActivity =
            activity;
        this._emitConnectionStatus(assetId);
    }
    private _getCloudAssetSizePolicy(): CloudAssetSizePolicy | null {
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
        )
            return null;
        return {
            maxCloudAssetBytes,
            warningCloudAssetBytes: Math.min(
                maxCloudAssetBytes,
                warningCloudAssetBytes
            )
        };
    }
    private _setAssetEstimatedBytes(assetId: string, byteLength: number): void {
        if (!Number.isFinite(byteLength) || byteLength <= 0)
            this._assetEstimatedBytesByAssetId.delete(assetId);
        else this._assetEstimatedBytesByAssetId.set(assetId, byteLength);
        if (this._activeAssetId === assetId)
            void window.fontManager?.updateFontDisplay?.();
    }
    private _stopTrackingActiveAssetSize(): void {
        if (this._activeAssetSizeRecomputeTimer !== null) {
            window.clearTimeout(this._activeAssetSizeRecomputeTimer);
            this._activeAssetSizeRecomputeTimer = null;
        }
        const previousBridge = this._activeAssetSizeBridge;
        const disposers = this._activeAssetDisposers.splice(0);
        for (const dispose of disposers) dispose();
        this._seenGlyphRevisions.clear();
        this._glyphRevisionSnapshotReady = false;
        this._activeAssetSizeBridge = null;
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
        this._catalogProjection = { kind: 'idle' };
    }
    private _recomputeActiveAssetSize(): void {
        this._activeAssetSizeRecomputeTimer = null;
        if (!this._activeAssetId || !this._activeAssetSizeBridge) return;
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
        if (estimated > 0)
            this._setAssetEstimatedBytes(this._activeAssetId, estimated);
    }
    private _scheduleActiveAssetSizeRecompute(): void {
        if (this._activeAssetSizeRecomputeTimer !== null) return;
        this._activeAssetSizeRecomputeTimer = window.setTimeout(() => {
            this._recomputeActiveAssetSize();
        }, 100);
    }
    private _startTrackingActiveAssetSize(
        assetId: string,
        bridge: PatchSyncEngine
    ): void {
        this._stopTrackingActiveAssetSize();
        if (this._activeAssetId !== assetId) this._offlineEditLimit.reset();
        this._activeAssetId = assetId;
        this._activeAssetSizeBridge = bridge;
        const committedBridge = bridge as PatchSyncEngine & {
            onCommittedChange?: (cb: CommittedChangeListener) => void;
            offCommittedChange?: (cb: CommittedChangeListener) => void;
        };
        const onCommitted = (cb: CommittedChangeListener): void => {
            committedBridge.onCommittedChange?.(cb);
            this._activeAssetDisposers.push(() => {
                committedBridge.offCommittedChange?.(cb);
            });
        };
        const onWindow = (event: string, cb: () => void): void => {
            window.addEventListener(event, cb);
            this._activeAssetDisposers.push(() => {
                window.removeEventListener(event, cb);
            });
        };
        onCommitted(() => {
            this._scheduleActiveAssetSizeRecompute();
        });
        onCommitted(this._syncCatalogFromCommittedChange);
        onCommitted((entries, context) =>
            this._syncGlyphCatchUpFromCommittedChange(entries, context)
        );
        onCommitted((entries, context) => {
            if (
                context.origin === 'remote' &&
                committedChangeAffectsResidentClosure(
                    entries,
                    context.documentId
                )
            )
                this._scheduleResidentClosureHydration(0);
        });
        const onCoreHydrated = (): void => {
            if (!bridge.hasSparseWorkingSet?.())
                this._catchUpFromCoreRevisionMap();
        };
        bridge.onCoreHydrated?.(onCoreHydrated);
        this._activeAssetDisposers.push(() => {
            bridge.offCoreHydrated?.(onCoreHydrated);
        });
        // Glyph revisions come from font-core's feed. The first page is a
        // snapshot: only glyphs this window holds or edits and that are out
        // of date are fetched. Later pages name glyphs that changed.
        const lookupRevision = createMicrotaskRevisionLookup(bridge);
        const unsubRevisionFeed = bridge.onGlyphRevisionFeed?.(
            (glyphIds, { initial }) => {
                if (initial) {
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
                    const tokenMap = new Map<string, string>();
                    const changed: string[] = [];
                    const seenChanged = new Set<string>();
                    for (const glyphId of glyphIds) {
                        if (!glyphId || seenChanged.has(glyphId)) continue;
                        const revision = lookupRevision(glyphId);
                        if (revision) {
                            tokenMap.set(glyphId, revision);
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
                            this._seenGlyphRevisions.delete(glyphId);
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
            }
        );
        if (unsubRevisionFeed)
            this._activeAssetDisposers.push(unsubRevisionFeed);
        onWindow('cloud-catalog-resident-closure', () => {
            this._scheduleResidentClosureHydration(0);
        });
        onWindow('online', () => {
            this._resumeResidentClosureIfRecoverable();
        });
        this._recomputeActiveAssetSize();
        this._catchUpMissingCatalogGlyphs();
    }
    private async _ensureCloudSizePolicy(): Promise<CloudAssetSizePolicy | null> {
        if (!this._getCloudAssetSizePolicy()) await this.checkEligibility();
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
        if (!policy || seed.byteLength < policy.warningCloudAssetBytes) return;
        if (seed.byteLength > policy.maxCloudAssetBytes) return;
        const proceed = window.confirm(
            `This font is near the current cloud size limit (${formatCloudByteCount(seed.byteLength)} of ${formatCloudByteCount(policy.maxCloudAssetBytes)}). Cloud editing may stop working if it grows further. Continue saving to cloud?`
        );
        if (!proceed)
            throw new Error('Cloud save cancelled near the current size limit');
    }
    private _buildRelayConnectionState(
        assetId: string | null
    ): CloudRelayConnectionState {
        const status = assetId
            ? this.getAssetConnectionStatus(assetId)
            : this.connectionStatus;
        const detail = assetId
            ? this.getAssetConnectionDetail(assetId)
            : undefined;
        const notice = assetId
            ? this._assetNoticeByAssetId.get(assetId)
            : undefined;
        const pendingSyncCount = assetId
            ? this.getAssetPendingSyncCount(assetId)
            : 0;
        const userId = this._liveSession?.userId;
        return {
            assetId,
            status,
            ...(assetId
                ? {
                      pendingSyncCount,
                      roomHasAllEdits:
                          !pendingSyncCount && !this._relaysUnderway,
                      transferActivity: this.getAssetTransferActivity(assetId),
                      walHealth: this.getAssetWalHealth(assetId),
                      ...(userId ? { userId } : {})
                  }
                : {}),
            ...(assetId && assetId === this._activeAssetId
                ? {
                      canMutate: this._sessionAllowsMutation(),
                      offlineLevel: this._offlineEditLimit.level,
                      readOnlyReason: this._engineReadOnlyReason()
                  }
                : !assetId
                  ? {
                        offlineLevel: 'none' as OfflineLevel,
                        readOnlyReason: null
                    }
                  : {}),
            ...(notice ? { notice } : {}),
            ...(detail ? { detail } : {})
        };
    }
    getRelayConnectionState(): CloudRelayConnectionState {
        return this._buildRelayConnectionState(this._activeAssetId);
    }
    applyRelayedConnectionState(
        state: Omit<CloudRelayConnectionState, 'status'> & { status: string }
    ): void {
        if (window.windowRole?.isMainWindow()) return;
        // Main decides whether this user may write; this window's engine
        // refuses local edits exactly while main's does. A message without
        // the field carries no verdict (a status for another font).
        if (!state.assetId) window.patchSyncEngine?.setReadOnly?.(null);
        else if (state.readOnlyReason !== undefined)
            window.patchSyncEngine?.setReadOnly?.(state.readOnlyReason);
        const prev = this._relayedState;
        const prevOfflineLevel: OfflineLevel =
            prev.kind === 'active' ? prev.offlineLevel : 'none';
        const sameAsset =
            prev.kind === 'active' && prev.assetId === state.assetId;
        const nextStatus = state.status as CloudConnectionStatus;
        const nextPendingSyncCount = Math.max(
            0,
            Number(state.pendingSyncCount ?? 0)
        );
        const nextTransferActivity: CloudTransferActivity =
            state.transferActivity === 'sending' ||
            state.transferActivity === 'receiving'
                ? state.transferActivity
                : 'idle';
        const nextOfflineLevel: OfflineLevel = !state.assetId
            ? 'none'
            : state.offlineLevel !== undefined
              ? state.offlineLevel === 'offline' ||
                state.offlineLevel === 'paused'
                  ? state.offlineLevel
                  : 'none'
              : prevOfflineLevel;
        const nextWalHealth: 'ready' | 'unavailable' | null = !state.assetId
            ? null
            : state.walHealth !== undefined
              ? state.walHealth === 'ready' || state.walHealth === 'unavailable'
                  ? state.walHealth
                  : null
              : sameAsset
                ? prev.walHealth
                : null;
        if (!state.assetId) this._relayedState = { kind: 'none' };
        else {
            this.setAssetNotice(state.assetId, state.notice ?? null);
            this._relayedState = {
                kind: 'active',
                assetId: state.assetId,
                status: nextStatus,
                ...(state.detail !== undefined ? { detail: state.detail } : {}),
                pendingSyncCount: nextPendingSyncCount,
                transferActivity: nextTransferActivity,
                walHealth: nextWalHealth,
                canMutate:
                    typeof state.canMutate === 'boolean'
                        ? state.canMutate
                        : null,
                offlineLevel: nextOfflineLevel
            };
            const record = this._getOrCreateAssetConnectionRecord(
                state.assetId
            );
            record.status = nextStatus;
            if (state.detail) record.detail = state.detail;
            else delete record.detail;
            record.pendingSyncCount = nextPendingSyncCount;
            record.transferActivity = nextTransferActivity;
            if (state.walHealth !== undefined) record.walHealth = nextWalHealth;
            if (
                nextStatus === 'error' &&
                state.detail === CLOUD_ASSET_DELETED_MESSAGE
            )
                this.handleDeletedAsset(state.assetId, state.detail);
        }
        if (nextOfflineLevel !== prevOfflineLevel) {
            window.dispatchEvent(
                new CustomEvent(OFFLINE_LEVEL_EVENT, {
                    detail: {
                        assetId: state.assetId,
                        level: nextOfflineLevel
                    }
                })
            );
        }
        window.dispatchEvent(
            new CustomEvent('cloudConnectionStatusChanged', {
                detail: {
                    assetId: state.assetId,
                    status: nextStatus,
                    detail: state.detail,
                    pendingSyncCount: nextPendingSyncCount,
                    transferActivity: nextTransferActivity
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
        this._relaysUnderway += 1;
        const relayed = this._relayPeerWindowUpdate(
            update,
            collaborationMessage,
            documentId,
            dependsOn
        );
        const done = () => {
            this._relaysUnderway -= 1;
        };
        relayed.then(done, done);
        return relayed;
    }
    private _relayPeerWindowUpdate(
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
        if (!window.windowRole?.isMainWindow()) return Promise.resolve(false);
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
                        storageFull:
                            error instanceof CloudWalPersistError &&
                            error.quotaExceeded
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
            if (assetId) this._emitConnectionStatus(assetId);
            if (session) {
                // The connection is back: it waits only behind the rows
                // kept before it, written by the same flush. Not a failure.
                if (assetId) this._writeKeptRows(session, assetId);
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
    private _applyDeferredSeedNormalizationAfterDisconnect(
        seed: CloudSaveSeedCapture
    ): void {
        if (!seed.deferredNormalization) return;
        const liveBridge = window.patchSyncEngine ?? seed.bridge;
        if (typeof liveBridge?.adoptPreparedSeedShards !== 'function') return;
        const preNormChangeVersion =
            window.fontManager?.currentFont?.documentState.changeVersion;
        const preNormCoreStateVector = encodeCoreDocStateVector(liveBridge);
        const wasUnchangedBeforeNormalization =
            liveBridge === seed.bridge &&
            typeof seed.changeVersion === 'number' &&
            preNormChangeVersion === seed.changeVersion &&
            sameOptionalBytes(seed.coreStateVector, preNormCoreStateVector);
        const fontJson = this._currentFontJson() ?? seed.fontJson;
        const { owned, prebuiltDeps } =
            this._buildCloudOwnedAndDepsForSeed(fontJson);
        liveBridge.adoptPreparedSeedShards({
            shards: seed.shards,
            owned,
            fontJson,
            prebuiltDeps
        });
        if (wasUnchangedBeforeNormalization) {
            seed.normalizedNonGlyphOnly = true;
            const postNormChangeVersion =
                window.fontManager?.currentFont?.documentState.changeVersion;
            if (typeof postNormChangeVersion === 'number') {
                seed.postNormalizationChangeVersion = postNormChangeVersion;
            }
            seed.postNormalizationCoreStateVector =
                encodeCoreDocStateVector(liveBridge);
        }
    }
    private _buildCloudOwnedAndDepsForSeed(fontJson: Record<string, unknown>): {
        owned: CloudOwnedFontData;
        prebuiltDeps: FontDepsIndex | null;
    } {
        const rustHandle = getRustDocHandle(fontJson);
        if (rustHandle !== null) {
            const rustResult = buildCloudOwnedAndDepsInRust(rustHandle);
            if (rustResult) {
                const owned: CloudOwnedFontData = {
                    glyphCatalog: rustResult.glyphCatalog,
                    codepointIndex: rustResult.codepointIndex
                };
                const prebuiltDeps =
                    rustResult.fontDeps &&
                    typeof rustResult.fontDeps === 'object' &&
                    'edges' in rustResult.fontDeps &&
                    'sourceRevision' in rustResult.fontDeps
                        ? rustResult.fontDeps
                        : null;
                return { owned, prebuiltDeps };
            }
        }
        return {
            owned: applyCloudOwnedData(fontJson),
            prebuiltDeps: null
        };
    }
    async prepareToSeed(): Promise<void> {
        this._lastPreparedSeed = null;
        const needsLocalSparseHydrate = Boolean(
            window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.()
        );
        // Overlap local mutation flush + sparse glyph hydration with cloud
        // eligibility & size-policy preflight so network RTT doesn't serialize
        // behind local WASM hydration.
        const localPrepPromise = flushPendingEdits().then(async () => {
            if (needsLocalSparseHydrate) {
                await window.fontManager?.hydrateAllLocalGlyphs?.();
            }
        });
        const policyPreflightPromise =
            typeof this._ensureCloudSizePolicy === 'function'
                ? this._ensureCloudSizePolicy().catch(() => null)
                : Promise.resolve(null);
        await Promise.all([localPrepPromise, policyPreflightPromise]);
        const rawFontJson = this._currentFontJson();
        if (!rawFontJson) return;
        const blockerPromise = this.getSaveAsBlocker();
        const gatePromise =
            typeof this.canAddGlyphs === 'function'
                ? this.canAddGlyphs(0)
                : Promise.resolve<{ allowed: boolean; reason?: string }>({
                      allowed: true
                  });
        // Prevent unhandled rejection if an earlier check throws before
        // `await gatePromise` is reached (await still propagates rejections).
        gatePromise.catch(() => {});
        const blocker = await blockerPromise;
        if (blocker) throw new Error(blocker.title);
        let clonedRustHandle: number | null = null;
        let fontJson: Record<string, unknown>;
        const rawRustHandle = getRustDocHandle(rawFontJson);
        if (rawRustHandle !== null) {
            clonedRustHandle = copyRustDoc(rawRustHandle);
            fontJson = createRustDocRootView(clonedRustHandle) as Record<
                string,
                unknown
            >;
        } else {
            try {
                fontJson = (
                    typeof structuredClone === 'function'
                        ? structuredClone(rawFontJson)
                        : cloneJsonValue(rawFontJson)
                ) as Record<string, unknown>;
            } catch {
                fontJson = cloneJsonValue(rawFontJson) as Record<
                    string,
                    unknown
                >;
            }
        }
        try {
            const { owned, prebuiltDeps } =
                this._buildCloudOwnedAndDepsForSeed(fontJson);
            const incomplete = incompleteCloudSeedReason(fontJson);
            if (incomplete) throw new Error(incomplete);
            const gate = await gatePromise;
            if (!gate.allowed) {
                throw new Error(
                    gate.reason || 'Cloud seed blocked: glyph quota exceeded.'
                );
            }
            const layoutCounts = roomLayoutCounts(fontJson);
            const targetLayout = chooseRoomLayout(layoutCounts);
            const bridge = window.patchSyncEngine;
            // Build Room Layout 2 / normalized seed shards on a detached clone:
            // cancelling or failing Save As must change nothing in the open
            // font, whether it lives in the cloud (CT-361), on disk or in the
            // browser (CT-47). The live engine takes the layout over once the
            // new asset is finalized.
            let shards: EncodedShard[];
            if (typeof bridge?.prepareDetachedSeedShards === 'function') {
                const detached = bridge.prepareDetachedSeedShards({
                    owned,
                    fontJson,
                    layout: targetLayout,
                    alreadyDetached: true,
                    prebuiltDeps
                });
                if (!detached.wroteDeps) {
                    throw new Error(
                        'Cloud seed blocked: font-deps could not be rebuilt from loaded glyphs.'
                    );
                }
                shards = detached.shards;
            } else {
                shards =
                    typeof bridge?.encodeDocumentSetForSeed === 'function'
                        ? (bridge.encodeDocumentSetForSeed({
                              copyBytes: false
                          }) ?? [])
                        : (bridge?.encodeDocumentSet?.() ?? []);
            }
            // Every part must fit what the cloud can store and compact.
            const problems = findRoomsThatDoNotFit(shards, {
                glyphName: (documentId) =>
                    glyphNameForCloudDocument(fontJson, documentId)
            });
            if (problems.length)
                throw new Error(roomFitRefusalMessage(problems));
            if (bridge && shards.length) {
                this._lastPreparedSeed = {
                    bridge,
                    shards,
                    glyphCount: layoutCounts.glyphs,
                    changeVersion:
                        window.fontManager?.currentFont?.documentState
                            .changeVersion,
                    coreStateVector: encodeCoreDocStateVector(bridge),
                    deferredNormalization: true
                };
            }
        } finally {
            if (clonedRustHandle !== null) closeRustDoc(clonedRustHandle);
        }
    }
    async canAddGlyphs(
        additionalGlyphCount: number
    ): Promise<CanAddGlyphsResult> {
        const additional = Math.max(0, Math.floor(additionalGlyphCount) || 0);
        const assetId = this.getCurrentAssetIdForSharing();
        if (assetId) {
            const limits = await this._fetchAssetLimits(assetId);
            if (!limits)
                return { allowed: false, reason: 'Cloud limits unavailable' };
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
        if (!message) return;
        window.dispatchEvent(
            new CustomEvent('collab-capacity-rejected', { detail: decision })
        );
        alert(message);
    }
    private _liveGlyphCount(): number {
        const bridge = window.patchSyncEngine;
        if (bridge?.hasSparseWorkingSet?.()) {
            bridge.refreshOwnedCatalogFromYDoc?.();
            if (typeof bridge.listLiveCatalogGlyphIds === 'function')
                return bridge.listLiveCatalogGlyphIds().length;
            const owned = catalogFromCoreJson(
                this._currentFontJson() ||
                    getCloudFontJsonFromBridge(bridge) ||
                    {}
            );
            if (owned) return liveCatalogGlyphIds(owned.glyphCatalog).length;
        }
        const model = window.currentFontModel;
        if (model && Array.isArray(model.glyphs)) return model.glyphs.length;
        return listGlyphRecords(this._currentFontJson() || {}).length;
    }
    private _resolveMaxGlyphsPerFont(
        limits?: CloudAssetLimits | null
    ): number | null {
        if (
            limits &&
            Object.prototype.hasOwnProperty.call(limits, 'maxGlyphsPerFont')
        )
            return limits.maxGlyphsPerFont;
        if (
            this._assetLimits &&
            Object.prototype.hasOwnProperty.call(
                this._assetLimits,
                'maxGlyphsPerFont'
            )
        )
            return this._assetLimits.maxGlyphsPerFont;
        if (
            this._eligibility &&
            Object.prototype.hasOwnProperty.call(
                this._eligibility,
                'maxGlyphsPerFont'
            )
        )
            return this._eligibility.maxGlyphsPerFont ?? null;
        return null;
    }
    private _glyphAddGate(
        additionalGlyphCount: number,
        limits?: CloudAssetLimits | null
    ): CanAddGlyphsResult {
        const max = this._resolveMaxGlyphsPerFont(limits);
        if (max === null) return { allowed: true, remaining: null };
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
    private async _runCancellableCloudIo(
        op: 'save' | 'open',
        work: () => Promise<unknown>
    ): Promise<boolean> {
        try {
            await this._runExclusiveCloudIo(op, work);
            return true;
        } catch (error) {
            if (isTransferCancelled(error)) return false;
            throw error;
        }
    }
    async handleSaveAs(name: string): Promise<boolean> {
        return this._runCancellableCloudIo('save', () => this.saveAs(name));
    }
    async handleOpenPath(path: string): Promise<boolean> {
        if (!path.startsWith('cloud://')) return false;
        const assetId = path.slice('cloud://'.length).replace(/^\/+/, '');
        if (!assetId) throw new Error('Missing cloud asset id');
        return this._runCancellableCloudIo('open', () =>
            this.openAsset(assetId)
        );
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
            if (liveIds.length > 0) catalogIds = liveIds;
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
        if (!catalogIds || this.isHydratingOverviewGlyphs()) return blocked;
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
        if (!assetId || window.windowRole?.isLinkedWindow?.()) return false;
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
    private _scheduleResidentClosureHydration(attemptOverride?: number): void {
        if (window.windowRole?.isLinkedWindow?.()) return;
        const bridge = window.patchSyncEngine;
        if (!bridge?.hasSparseWorkingSet?.()) return;
        const attempt =
            attemptOverride ??
            (this._residentClosureState.kind === 'scheduled' ||
            this._residentClosureState.kind === 'running'
                ? this._residentClosureState.attempt
                : this._residentClosureState.kind === 'exhausted-offline'
                  ? this._residentClosureState.attempts
                  : 0);
        const delay = Math.min(2000, 250 * 2 ** attempt);
        let scheduled: Extract<ResidentClosureState, { kind: 'scheduled' }>;
        const timer = window.setTimeout(() => {
            if (this._residentClosureState !== scheduled) return;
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
                if (name) names.add(name);
                else unresolvedIds.push(glyphId);
            }
        } else unresolvedIds.push(...workingIds);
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
                if (name) names.add(name);
            }
        }
        for (const name of activeEditorGlyphNames()) {
            if (name) names.add(name);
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
            )
                this._transitionResidentClosure({ kind: 'idle' });
        } catch (error) {
            if (
                !this._activeAssetId ||
                window.patchSyncEngine !== bridge ||
                this._residentClosureState !== running
            )
                return;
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
        const abortController = new AbortController();
        const hydratingState: Extract<
            OverviewHydrationState,
            { kind: 'hydrating' }
        > = {
            kind: 'hydrating',
            generation,
            promise: null as unknown as Promise<string[]>,
            queued,
            abortController
        };
        this._overviewHydrationState = hydratingState;
        let residencyChanged = false;
        const editGlyphNames = new Set<string>();
        this._glyphNamesAwaitingEdit.add(editGlyphNames);
        const hydrate = (async (): Promise<string[]> => {
            const loaded: string[] = [];
            // Protect UI-hydrated working glyphs (and their reverse dependents)
            // from being evicted by a trailing `purpose: 'compile'` batch that
            // queued into the same drain loop before the UI caller resolves.
            const protectedUiIds = new Set<string>();
            try {
                while (queued.length) {
                    const purpose = queued[0].purpose || 'ui';
                    const batch: OverviewHydrationRequest[] = [];
                    while (
                        queued.length &&
                        (queued[0].purpose || 'ui') === purpose
                    )
                        batch.push(queued.shift()!);
                    const glyphNames = [
                        ...new Set(
                            batch.flatMap((entry) => entry.glyphNames || [])
                        )
                    ];
                    const text = batch
                        .map((entry) => entry.text || '')
                        .join('');
                    if (purpose === 'ui')
                        for (const name of glyphNames) editGlyphNames.add(name);
                    this._lastOverviewHydrationChangedResidency = null;
                    const batchLoaded = await this._hydrateOverviewGlyphs({
                        text,
                        glyphNames,
                        purpose,
                        protectedCompileIds:
                            purpose === 'compile' && protectedUiIds.size > 0
                                ? protectedUiIds
                                : undefined
                    });
                    if (purpose === 'ui') {
                        const workingAfterUi =
                            window.patchSyncEngine?.listSparseWorkingGlyphIds?.() ??
                            [];
                        for (const id of workingAfterUi) {
                            if (!id) continue;
                            // Refresh insertion order so the newest UI working
                            // glyphs sit at the tail of `protectedUiIds`.
                            protectedUiIds.delete(id);
                            protectedUiIds.add(id);
                        }
                    }
                    if (
                        this._lastOverviewHydrationChangedResidency === true ||
                        (this._lastOverviewHydrationChangedResidency === null &&
                            batchLoaded.length > 0)
                    ) {
                        residencyChanged = true;
                    }
                    loaded.push(...batchLoaded);
                }
                return [...new Set(loaded)];
            } finally {
                // Reset synchronously before `hydrate` settles so a caller
                // arriving in the next microtask cannot push into a drained
                // or failed `queued` array and inherit the already-settled
                // promise.
                if (this._overviewHydrationState === hydratingState) {
                    hydratingState.queued.length = 0;
                    this._overviewHydrationState = { kind: 'idle' };
                }
            }
        })();
        hydratingState.promise = hydrate;
        try {
            return await hydrate;
        } finally {
            // The callers go on in this task, after the listeners below, which
            // may start a compile pass.
            setTimeout(() =>
                this._glyphNamesAwaitingEdit.delete(editGlyphNames)
            );
            if (residencyChanged) {
                if (generation === this._hydrationGeneration)
                    window.dispatchEvent(new CustomEvent('fontModelSync'));
                window.dispatchEvent(
                    new CustomEvent(CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT)
                );
            }
        }
    }
    private _lastOverviewHydrationChangedResidency: boolean | null = null;
    /**
     * What `ui` hydrations asked for, one set for each loop that callers wait
     * for: a caller may edit these glyphs as soon as its wait ends.
     */
    private readonly _glyphNamesAwaitingEdit = new Set<ReadonlySet<string>>();
    private async _hydrateOverviewGlyphs(input: {
        text?: string;
        glyphNames?: string[];
        purpose?: 'ui' | 'compile';
        protectedCompileIds?: ReadonlySet<string>;
    }): Promise<string[]> {
        this._lastOverviewHydrationChangedResidency = false;
        const assetId = this.activeAssetId;
        const bridge = window.patchSyncEngine;
        const hydrationGeneration = this._hydrationGeneration;
        if (!assetId || !bridge) return [];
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
        if (!owned) return [];
        // The glyph open in the outline editor stays a seed, so a new
        // working family that keys its sidebearings to it cannot demote it
        // to hidden (read-only) mid-edit.
        const editorGlyphNames =
            input.purpose === 'compile'
                ? []
                : activeEditorGlyphNames().filter(
                      (name) => !!name && name !== 'undefined'
                  );
        const isDeletedGlyph = (documentId: string): boolean =>
            bridge.isDeletedGlyphDocument?.(documentId) === true ||
            bridge.isTombstonedGlyphDocument?.(documentId) === true;
        const isDeletedOrEmptied = (documentId: string): boolean =>
            isDeletedGlyph(documentId) ||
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
        if (!seedIds.length) return [];
        const catalogEntries: Array<{
            glyphId: string;
            name: string;
            componentIds?: string[];
        }> = [];
        const catalogIds: string[] = [];
        const idToName = new Map<string, string>();
        const nameToId = new Map<string, string>();
        for (const entry of Object.values(owned.glyphCatalog)) {
            if (!entry.glyphId || entry.deleted === true) continue;
            if (isDeletedOrEmptied(glyphDocumentId(entry.glyphId))) continue;
            catalogIds.push(entry.glyphId);
            if (!entry.name) continue;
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
        // Forward-only `purpose: 'compile'` passes intentionally omit
        // `activeEditorGlyphNames()` from the compile plan so unrelated editor
        // glyphs are not reverse-closed, but they must never demote a glyph
        // that is already open in the outline editor and already in the
        // working set — doing so makes `canMutateCurrentAsset()` treat the
        // active outline editor as a sparse-hidden glyph ("Cloud asset is
        // read-only").
        const preservedCompileEditorIds = (
            workingSource: string[]
        ): string[] => {
            if (
                input.purpose !== 'compile' ||
                !window.glyphCanvas?.outlineEditor?.active
            )
                return [];
            const candidates = [
                (
                    window.glyphCanvas.outlineEditor as {
                        currentGlyphName?: string | null;
                    }
                ).currentGlyphName,
                window.glyphCanvas.getCurrentGlyphName?.()
            ];
            const preserved: string[] = [];
            for (const rawName of candidates) {
                if (
                    typeof rawName !== 'string' ||
                    !rawName ||
                    rawName === 'undefined'
                )
                    continue;
                const name =
                    parseFeatureVariationGlyphName(rawName)?.baseName ??
                    rawName;
                const id = nameToId.get(name);
                if (
                    id &&
                    workingSource.includes(id) &&
                    !isDeletedOrEmptied(glyphDocumentId(id)) &&
                    !preserved.includes(id)
                )
                    preserved.push(id);
            }
            return preserved;
        };
        // Forward-only `purpose: 'compile'` passes intentionally omit
        // `previousWorkingIds` from `planCompileHydration` so unrelated UI
        // glyphs are not reverse-closed, but they must never wipe or evict
        // previously UI-hydrated working glyphs (and their reverse dependents)
        // when updating working residency or unloading clean documents.
        const preservedCompileWorkingIds = (
            workingSource: string[],
            requiredIds: Iterable<string>
        ): string[] => {
            if (input.purpose !== 'compile') return [];
            const required = new Set<string>(requiredIds);
            const preserved: string[] = [];
            const seen = new Set<string>();
            const pushPreserved = (id: string) => {
                if (
                    !id ||
                    seen.has(id) ||
                    required.has(id) ||
                    isDeletedOrEmptied(glyphDocumentId(id))
                )
                    return;
                seen.add(id);
                preserved.push(id);
            };
            // Always preserve the active outline editor glyph even if over budget.
            for (const id of preservedCompileEditorIds(workingSource)) {
                pushPreserved(id);
            }
            // Only preserve UI-hydrated working glyphs (and their reverse
            // dependents) when this compile pass ran queued behind a `ui` pass
            // in the same `ensureSparseHydration` drain loop; standalone
            // `purpose: 'compile'` passes must still be able to evict unrelated
            // clean glyphs (e.g. FH-113 kerning-blocker residency checks).
            if (
                input.protectedCompileIds &&
                input.protectedCompileIds.size > 0
            ) {
                const remainingBudget = Math.max(
                    0,
                    SPARSE_RESIDENT_GLYPH_BUDGET -
                        (required.size + preserved.length)
                );
                // `protectedCompileIds` is ordered oldest-to-newest (matching
                // `listSparseWorkingGlyphIds()`). Walk newest-first so a
                // trailing `purpose: 'compile'` pass trims stale working glyphs
                // and preserves the most recently requested UI glyphs and their
                // write-closure dependents, then restore oldest-to-newest order.
                const newestFirst = [...input.protectedCompileIds].reverse();
                const keptFromProtected: string[] = [];
                for (const id of newestFirst) {
                    if (keptFromProtected.length >= remainingBudget) break;
                    if (
                        !id ||
                        seen.has(id) ||
                        required.has(id) ||
                        isDeletedOrEmptied(glyphDocumentId(id))
                    )
                        continue;
                    seen.add(id);
                    keptFromProtected.push(id);
                }
                for (let i = keptFromProtected.length - 1; i >= 0; i--) {
                    preserved.push(keptFromProtected[i]!);
                }
            }
            return preserved;
        };
        // What a waiting edit needs stays, whatever the budget says: without
        // one of these glyphs the edit is refused. Read again each time,
        // because a glyph that was just loaded can name more of them.
        const idsForEdits = (): string[] => {
            const names = new Set(
                [...this._glyphNamesAwaitingEdit].flatMap((set) => [...set])
            );
            if (!names.size) return [];
            return (bridge.listSparseEditGlyphIds?.(names) ?? []).filter(
                (id) => !isDeletedOrEmptied(glyphDocumentId(id))
            );
        };
        const rememberWorkingIds = (workingIds: string[]): boolean => {
            if (!isCurrent() || !isSparseSession) return false;
            const previousList = bridge.listSparseWorkingGlyphIds?.() ?? [];
            const wasWorking = new Set(previousList);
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
            const baseWorkingIds = [
                ...new Set([...workingIds, ...unplannedWorkingIds])
            ];
            const mergedWorkingIds = [
                ...new Set([
                    ...baseWorkingIds,
                    ...preservedCompileWorkingIds(previousList, baseWorkingIds),
                    ...idsForEdits().filter((id) => wasWorking.has(id))
                ])
            ];
            if (
                mergedWorkingIds.length === wasWorking.size &&
                mergedWorkingIds.every((id) => wasWorking.has(id))
            )
                return false;
            bridge.replaceSparseWorkingGlyphIds?.(mergedWorkingIds);
            this._lastOverviewHydrationChangedResidency = true;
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
        const newlyHydratedIds = new Set<string>();
        // Glyphs whose hydrate named no log id; one trace after the run.
        const loadedWithoutLogId: string[] = [];
        // Glyphs deleted while the hydrate ran; nothing was made for them.
        const deletedDuringHydrate = new Set<string>();
        const resolveHydrateGlyphRevision =
            createMicrotaskRevisionLookup(bridge);
        const glyphRecordCache = new Map<
            string,
            Record<string, unknown> | null
        >();
        bridge.beginDeferredAfterSync?.();
        try {
            const result = await hydrateSparseGlyphsToFixedPoint({
                session: {
                    assembleFontJson: () => fontJson,
                    getGlyphRecord:
                        typeof bridge.getDocumentInstance === 'function'
                            ? (glyphId) => {
                                  if (glyphRecordCache.has(glyphId)) {
                                      return (
                                          glyphRecordCache.get(glyphId) ?? null
                                      );
                                  }
                                  const glyphDoc = bridge.getDocumentInstance?.(
                                      glyphDocumentId(glyphId)
                                  );
                                  if (!glyphDoc) {
                                      glyphRecordCache.set(glyphId, null);
                                      return null;
                                  }
                                  const glyphJson = fromYType(
                                      glyphDoc.getMap('glyph')
                                  ) as Record<string, unknown>;
                                  if (typeof glyphJson.id !== 'string')
                                      glyphJson.id = glyphId;
                                  glyphRecordCache.set(glyphId, glyphJson);
                                  return glyphJson;
                              }
                            : undefined,
                    loadedGlyphIds: () =>
                        (bridge.listLiveGlyphDocumentIds?.() ?? []).map(
                            (documentId) => documentId.slice('glyph:'.length)
                        ),
                    applyGlyphUpdate: (documentId, { bytes, logId }) => {
                        glyphRecordCache.delete(
                            documentId.slice('glyph:'.length)
                        );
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
                        if (logId === null) loadedWithoutLogId.push(documentId);
                        else {
                            rememberLoadedDocumentLogCursor(
                                bridge,
                                documentId,
                                logId,
                                'sparse-hydrate'
                            );
                        }
                    },
                    isDeletedGlyphDocument: (documentId) =>
                        deletedDuringHydrate.has(documentId) ||
                        isDeletedOrEmptied(documentId),
                    depsMap: () => bridge.depsDoc.getMap('deps'),
                    isCurrent,
                    glyphRevision: (glyphId) =>
                        resolveHydrateGlyphRevision(glyphId),
                    persistWorkingIds: rememberWorkingIds,
                    afterFetchedGlyphs: (glyphIds) => {
                        if (!isCurrent()) return;
                        const skipLinkedRelay =
                            typeof window.windowSync?.hasLinkedPeers ===
                                'function' &&
                            !window.windowSync.hasLinkedPeers();
                        const relayBatch: Array<{
                            documentId: string;
                            update: Uint8Array;
                        }> = [];
                        let refreshedCatalog = false;
                        const isDeletedAfterRefresh = (
                            documentId: string
                        ): boolean => {
                            if (
                                isDeletedGlyph(documentId) ||
                                bridge.isDeletedEmptyGlyphShard?.(
                                    documentId
                                ) === true
                            )
                                return true;
                            if (!refreshedCatalog) {
                                refreshedCatalog = true;
                                bridge.refreshOwnedCatalogFromYDoc?.();
                                return isDeletedGlyph(documentId);
                            }
                            return false;
                        };
                        const skipDeleted = (
                            glyphId: string,
                            documentId: string
                        ): void => {
                            if (!deletedDuringHydrate.has(documentId)) {
                                deletedDuringHydrate.add(documentId);
                                recordCollabTrace(
                                    'hydrate-skip',
                                    [idToName.get(glyphId) ?? documentId],
                                    { documentId, reason: 'deleted-in-flight' }
                                );
                            }
                            bridge.unloadDeletedEmptyGlyphDocument?.(
                                documentId
                            );
                        };
                        for (const glyphId of glyphIds) {
                            const documentId = glyphDocumentId(glyphId);
                            if (
                                deletedDuringHydrate.has(documentId) ||
                                isDeletedGlyph(documentId)
                            ) {
                                skipDeleted(glyphId, documentId);
                                continue;
                            }
                            const bytes = skipLinkedRelay
                                ? null
                                : bridge.encodeDocumentState?.(documentId);
                            const isMissingOrEmpty =
                                (skipLinkedRelay
                                    ? bridge.hasResidentGlyphDocument?.(
                                          documentId
                                      ) === false
                                    : !bytes?.byteLength) ||
                                bridge.isEmptyGlyphDocument?.(documentId) ===
                                    true;
                            if (isMissingOrEmpty) {
                                if (isDeletedAfterRefresh(documentId)) {
                                    skipDeleted(glyphId, documentId);
                                    continue;
                                }
                                throw new Error(
                                    `Hydrated shard is empty: ${documentId}`
                                );
                            }
                            if (bytes)
                                relayBatch.push({ documentId, update: bytes });
                            newlyHydratedIds.add(glyphId);
                            const name = idToName.get(glyphId);
                            if (name) loadedNames.push(name);
                        }
                        if (relayBatch.length) {
                            const sync = window.windowSync;
                            if (
                                typeof sync?.broadcastDocumentCatchUpBatch ===
                                'function'
                            )
                                sync.broadcastDocumentCatchUpBatch(relayBatch);
                            else {
                                for (const {
                                    documentId,
                                    update
                                } of relayBatch) {
                                    sync?.broadcastDocumentCatchUp?.(
                                        documentId,
                                        update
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
                            this._activeSession?.getReusableCredentials?.();
                        if (reusable) {
                            reusedSessionCredentials = true;
                            credentials = Promise.resolve(reusable);
                        } else {
                            reusedSessionCredentials = false;
                            credentials = this._fetchRoomToken(assetId);
                        }
                    }
                    const { token, roomUrl } = await credentials;
                    if (!isCurrent())
                        throw new Error('Sparse hydration session changed');
                    try {
                        return await hydrator.hydrateDocumentSet(
                            token,
                            roomUrl,
                            documentIds,
                            { signal: hydrationSignal }
                        );
                    } catch (error) {
                        if (hydrationSignal.aborted) throw error;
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
                        if (!reusedSessionCredentials || !isAuthFailure)
                            throw error;
                        reusedSessionCredentials = false;
                        const session = this._activeSession;
                        if (
                            typeof session?.refreshReusableCredentials ===
                            'function'
                        ) {
                            const refreshed =
                                await session.refreshReusableCredentials(token);
                            if (!refreshed) throw error;
                            credentials = Promise.resolve(refreshed);
                        } else credentials = this._fetchRoomToken(assetId);
                        const fresh = await credentials;
                        if (!isCurrent())
                            throw new Error('Sparse hydration session changed');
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
                    if (!plannedIds.has(glyphId)) arrivedIds.push(glyphId);
                }
                // A glyph with a catch-up in flight or queued for retry, or
                // retained by the live session (pending WAL, HTTP outbox,
                // awaiting room state, or live/draining/connecting socket)
                // stays: its rows apply to the instance its cursor was read
                // from.
                const catchUpInFlightIds = this._glyphIdsWithCatchUpInFlight();
                const sessionRetainedIds =
                    this._liveSession?.getRetainedGlyphIds?.() ?? [];
                const compileRequiredIds = [
                    ...new Set([...result.workingIds, ...result.hiddenIds])
                ];
                const alreadyKept = new Set<string>([
                    ...result.workingIds,
                    ...result.hiddenIds,
                    ...arrivedIds,
                    ...catchUpInFlightIds,
                    ...sessionRetainedIds,
                    ...preservedCompileWorkingIds(
                        previousWorkingIds,
                        compileRequiredIds
                    ),
                    ...idsForEdits()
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
                        if (!alreadyKept.has(glyphId))
                            evictableIds.push(glyphId);
                    }
                    if (evictableIds.length > 0) {
                        for (const glyphId of evictableIds) {
                            const revision =
                                resolveHydrateGlyphRevision(glyphId);
                            if (
                                revision &&
                                !bridge.glyphHasCatchUpRevision(
                                    `glyph:${glyphId}`,
                                    revision
                                )
                            )
                                unfetchedRevisionIds.push(glyphId);
                        }
                    }
                }
                const unloaded = bridge.unloadCleanGlyphDocuments([
                    ...alreadyKept,
                    ...unfetchedRevisionIds
                ]);
                if (Array.isArray(unloaded) && unloaded.length > 0) {
                    this._lastOverviewHydrationChangedResidency = true;
                }
            }
            // Catch up any newly hydrated or resident glyph whose revision on
            // font-core advanced while POST /pack was in flight (CT-15).
            if (
                isCurrent() &&
                typeof bridge.glyphHasCatchUpRevision === 'function' &&
                typeof bridge.hasResidentGlyphDocument === 'function' &&
                (newlyHydratedIds.size > 0 || this._seenGlyphRevisions.size > 0)
            ) {
                const candidateIds = [
                    ...new Set([
                        ...result.workingIds,
                        ...result.hiddenIds,
                        ...seedIds
                    ])
                ];
                const staleHydratedIds: string[] = [];
                const staleTokenMap = new Map<string, string>();
                for (const glyphId of candidateIds) {
                    const documentId = glyphDocumentId(glyphId);
                    if (!bridge.hasResidentGlyphDocument(documentId)) continue;
                    const rev = newlyHydratedIds.has(glyphId)
                        ? (resolveHydrateGlyphRevision(glyphId) ??
                          this._seenGlyphRevisions.get(glyphId))
                        : this._seenGlyphRevisions.get(glyphId);
                    if (!rev) continue;
                    if (
                        bridge.glyphHasCatchUpRevision(documentId, rev) !== true
                    ) {
                        staleHydratedIds.push(glyphId);
                        staleTokenMap.set(glyphId, rev);
                    }
                }
                if (staleHydratedIds.length > 0) {
                    this._enqueueGlyphCatchUp(
                        staleHydratedIds,
                        { includeUnloaded: false },
                        staleTokenMap
                    );
                }
            }
            if (isCurrent()) {
                const nextPreviewOnly =
                    isSparseSession && result.previewOnly === true;
                if (this._sparsePreviewOnly !== nextPreviewOnly) {
                    this._lastOverviewHydrationChangedResidency = true;
                }
                this._sparsePreviewOnly = nextPreviewOnly;
                broadcastBridgeSparseResidency(bridge, this._sparsePreviewOnly);
            }
            const changedNames = [...new Set(loadedNames)];
            if (changedNames.length > 0) {
                this._lastOverviewHydrationChangedResidency = true;
            }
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
    private _eligibilityInFlight: Promise<CloudEligibility | null> | null =
        null;
    /**
     * Fetch (and cache) cloud eligibility for the current user.
     * Returns null if the user is not authenticated or an error occurs.
     */
    async checkEligibility(
        options: { fresh?: boolean } = {}
    ): Promise<CloudEligibility | null> {
        if (options.fresh) {
            this._eligibility = null;
            this._eligibilityInFlight = null;
        }
        if (this._eligibility) return this._eligibility;
        if (this._eligibilityInFlight) return await this._eligibilityInFlight;
        const inflight = (async (): Promise<CloudEligibility | null> => {
            const user = await this._ensureCloudUser({
                allowSignInPrompt: true
            });
            if (!user) return null;
            try {
                const resp = await fetchCloudWebsite(
                    this._websiteBaseUrl,
                    '/api/cloud/eligibility'
                );
                if (!resp.ok) return null;
                const data = (await resp.json()) as CloudEligibility;
                this._eligibility = data;
                return data;
            } catch {
                return null;
            }
        })();
        this._eligibilityInFlight = inflight;
        try {
            return await inflight;
        } finally {
            if (this._eligibilityInFlight === inflight) {
                this._eligibilityInFlight = null;
            }
        }
    }
    private _buildMinimalCatalogFontJson(
        base: Record<string, unknown>,
        model:
            | {
                  format_specific?: Record<string, unknown>;
              }
            | null
            | undefined,
        glyphs: Array<Record<string, unknown>>
    ): Record<string, unknown> {
        const formatSpecific =
            model?.format_specific && typeof model.format_specific === 'object'
                ? model.format_specific
                : (base.format_specific as Record<string, unknown> | undefined);
        const result: Record<string, unknown> = { glyphs };
        if (base.glyphCatalog !== undefined)
            result.glyphCatalog = base.glyphCatalog;
        if (base.codepointIndex !== undefined)
            result.codepointIndex = base.codepointIndex;
        if (base.glyphOrder !== undefined) result.glyphOrder = base.glyphOrder;
        if (formatSpecific) result.format_specific = formatSpecific;
        return result;
    }
    private _shallowMetadataFontJson(): Record<string, unknown> | null {
        const currentFont = (
            window as Window & {
                fontManager?: {
                    currentFont?: {
                        fontModel?: {
                            format_specific?: Record<string, unknown>;
                        };
                        babelfontData?: Record<string, unknown>;
                    };
                };
            }
        ).fontManager?.currentFont;
        const base =
            currentFont?.babelfontData &&
            typeof currentFont.babelfontData === 'object'
                ? currentFont.babelfontData
                : null;
        if (!base) return null;
        return this._buildMinimalCatalogFontJson(
            base,
            currentFont?.fontModel,
            []
        );
    }
    private _shallowFontJsonForGlyphs(
        glyphNames: Iterable<string>,
        options?: { allowMissing?: boolean }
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
        if (!model || typeof model.resolveGlyphView !== 'function' || !base)
            return null;
        const allowMissing = options?.allowMissing === true;
        const names = [...new Set(glyphNames)].filter(Boolean);
        const glyphs: Array<Record<string, unknown>> = [];
        for (const name of names) {
            const view = model.resolveGlyphView(name);
            if (!view || typeof view.toJSON !== 'function') {
                if (allowMissing) continue;
                return null;
            }
            const raw = view.toJSON();
            if (!raw || typeof raw !== 'object') {
                if (allowMissing) continue;
                return null;
            }
            glyphs.push(raw as Record<string, unknown>);
        }
        return this._buildMinimalCatalogFontJson(base, model, glyphs);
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
        )
            return currentFont.babelfontData as Record<string, unknown>;
        return null;
    }
    private async _fetchAssetLimits(
        assetId: string
    ): Promise<CloudAssetLimits | null> {
        const epoch = ++this._assetLimitsEpoch;
        try {
            const resp = await fetchCloudWebsite(
                this._websiteBaseUrl,
                `/api/cloud/assets/${encodeURIComponent(assetId)}/limits`
            );
            if (!resp.ok) return null;
            const data = (await resp.json()) as CloudAssetLimits;
            if (epoch === this._assetLimitsEpoch) this._assetLimits = data;
            return data;
        } catch {
            return null;
        }
    }
    private async _refreshOwnedCatalogAndSizes(): Promise<ShardSizeGate | null> {
        const encoded = window.patchSyncEngine?.encodeDocumentSet?.();
        if (!encoded?.length) return null;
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
        if (context.origin === 'remote' && !context.fromLinkedWindow) return;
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
            )
                hasGlyphRemove = true;
            else if (
                entry.op === 'add' &&
                path[0] === 'glyphs' &&
                path.length === 2
            ) {
                const rawValue = unpackReplayValue(
                    entry.newValue ?? entry.replayNewValue
                );
                const record =
                    rawValue !== null &&
                    typeof rawValue === 'object' &&
                    !Array.isArray(rawValue)
                        ? (rawValue as Record<string, unknown>)
                        : null;
                const id =
                    (typeof record?.id === 'string' && record.id) ||
                    (context.documentId
                        ? glyphIdFromDocumentId(context.documentId)
                        : null);
                if (typeof id === 'string' && id) {
                    addedGlyphIds[String(path[1])] = id;
                    if (record) addedGlyphRecords[id] = record;
                }
            }
            if (!catalogNeedsUpdate(path)) continue;
            catalogDirty = true;
            const glyphName = catalogGlyphNameFromCommittedEntry(entry, path);
            if (glyphName) catalogGlyphSet.add(glyphName);
            else if (path[0] === 'glyphs') catalogFullRebuild = true;
        }
        const depsGlyphs = new Set(
            depsGlyphNamesFromCommittedEntries(entries, parsedPaths)
        );
        // Every packet of a multi-document commit carries the whole commit,
        // and rebuilding the projection reads the whole font. Queue until the
        // commit's last packet instead of rebuilding once per glyph shard.
        const batch = context.uiBatch;
        const holdForBatch = !!batch && batch.index < batch.count - 1;
        const isFinalBatchPacket = !!batch && !holdForBatch;
        if (!catalogDirty && depsGlyphs.size === 0) {
            // An earlier packet in this batch may have queued a catalog/deps
            // projection with `holdForBatch: true`; flush it on the final
            // packet even when the final packet itself needs no catalog update.
            if (isFinalBatchPacket) this.flushDeferredCatalogProjection();
            return;
        }
        let deletedGlyphIds: string[] = [];
        let initialFontJson: Record<string, unknown> | undefined;
        if (hasGlyphRemove) {
            const shallowMeta = this._shallowMetadataFontJson();
            const hasShallowCatalog = Boolean(
                shallowMeta && catalogFromCoreJson(shallowMeta)
            );
            const fontJson = hasShallowCatalog
                ? shallowMeta!
                : this._currentFontJson();
            if (!fontJson) {
                if (isFinalBatchPacket) this.flushDeferredCatalogProjection();
                return;
            }
            if (!hasShallowCatalog) {
                initialFontJson = fontJson;
            }
            deletedGlyphIds = deletedGlyphIdsFromCommittedEntries(
                entries,
                fontJson,
                context.documentId,
                parsedPaths
            );
        }
        const catalogGlyphs = [...catalogGlyphSet];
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
                holdForBatch,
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
        const existing =
            this._catalogProjection.kind === 'idle'
                ? null
                : this._catalogProjection.pending;
        if (existing) {
            const pending = existing;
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
                for (const id of newlyAddedIds)
                    pending.deletedGlyphIds.delete(id);
            }
            for (const id of update.deletedGlyphIds)
                pending.deletedGlyphIds.add(id);
            for (const name of update.catalogGlyphs)
                pending.catalogGlyphs.add(name);
            Object.assign(pending.addedGlyphIds, update.addedGlyphIds);
            Object.assign(pending.addedGlyphRecords, update.addedGlyphRecords);
            for (const glyph of update.depsGlyphs)
                pending.depsGlyphs.add(glyph);
        } else {
            const pending: PendingCatalogProjection = {
                catalogDirty: update.catalogDirty,
                catalogFullRebuild: update.catalogFullRebuild,
                deletedGlyphIds: new Set(update.deletedGlyphIds),
                catalogGlyphs: new Set(update.catalogGlyphs),
                addedGlyphIds: { ...update.addedGlyphIds },
                addedGlyphRecords: { ...update.addedGlyphRecords },
                depsGlyphs: new Set(update.depsGlyphs)
            };
            this._catalogProjection =
                this._catalogProjection.kind === 'flushing'
                    ? { kind: 'flushing', pending }
                    : { kind: 'queued', pending };
        }
        if (this._catalogProjection.kind === 'flushing') return;
        if (window.patchSyncEngine?.deferCatalogProjection) {
            window.patchSyncEngine.noteDeferredCatalogOwner?.(this);
            return;
        }
        if (options?.holdForBatch) return;
        this._flushCatalogProjection(options?.initialFontJson);
    }
    /** Writes the catalog queued while a multi-glyph commit was emitting. */
    flushDeferredCatalogProjection(): void {
        if (
            this._catalogProjection.kind === 'flushing' ||
            window.patchSyncEngine?.deferCatalogProjection
        )
            return;
        this._flushCatalogProjection();
    }
    private _flushCatalogProjection(
        initialFontJson?: Record<string, unknown>
    ): void {
        if (this._catalogProjection.kind !== 'queued') return;
        let cachedFontJson = initialFontJson;
        let nextPending: PendingCatalogProjection | null =
            this._catalogProjection.pending;
        this._catalogProjection = { kind: 'flushing', pending: null };
        try {
            while (nextPending) {
                const pending = nextPending;
                nextPending = null;
                const added = Object.keys(pending.addedGlyphIds);
                const isAddOrDelete =
                    pending.deletedGlyphIds.size > 0 || added.length > 0;
                const shallowMeta =
                    !cachedFontJson && isAddOrDelete
                        ? this._shallowMetadataFontJson()
                        : null;
                const canUseShallowFontJson =
                    !cachedFontJson &&
                    !pending.catalogFullRebuild &&
                    (!isAddOrDelete ||
                        Boolean(
                            shallowMeta && catalogFromCoreJson(shallowMeta)
                        )) &&
                    (!pending.catalogDirty ||
                        pending.catalogGlyphs.size > 0 ||
                        isAddOrDelete);
                const fontJson =
                    cachedFontJson ??
                    (canUseShallowFontJson
                        ? this._shallowFontJsonForGlyphs(
                              [
                                  ...pending.catalogGlyphs,
                                  ...pending.depsGlyphs,
                                  ...added
                              ],
                              { allowMissing: true }
                          )
                        : null) ??
                    this._currentFontJson();
                cachedFontJson = undefined;
                if (!fontJson) break;
                const currentModel = (
                    window as Window & {
                        fontManager?: {
                            currentFont?: {
                                fontModel?: {
                                    findGlyph?: (
                                        name: string
                                    ) => { id?: unknown } | null | undefined;
                                    resolveGlyphView?: (
                                        name: string
                                    ) => { id?: unknown } | null | undefined;
                                };
                            };
                        };
                    }
                ).fontManager?.currentFont?.fontModel;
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
                    const toPatchEntry = (name: string) => {
                        const addedId = pending.addedGlyphIds[name];
                        return {
                            glyphName: name,
                            addedGlyphId: addedId,
                            fallbackAddedGlyph: addedId
                                ? pending.addedGlyphRecords[addedId]
                                : undefined
                        };
                    };
                    if (!owned) {
                        if (
                            pending.catalogFullRebuild ||
                            catalogGlyphs.length === 0
                        ) {
                            owned = applyCloudOwnedData(fontJson, {
                                deletedGlyphIds
                            });
                            const missingAdded = added
                                .filter((name) => {
                                    const addedId = pending.addedGlyphIds[name];
                                    return (
                                        Boolean(addedId) &&
                                        !owned!.glyphCatalog[addedId]
                                    );
                                })
                                .map(toPatchEntry);
                            if (missingAdded.length) {
                                owned = patchCloudOwnedGlyphs(
                                    fontJson,
                                    missingAdded
                                );
                            }
                        } else if (catalogGlyphs.length === 1) {
                            const entry = toPatchEntry(catalogGlyphs[0]);
                            owned = patchCloudOwnedGlyph(
                                fontJson,
                                entry.glyphName,
                                entry.addedGlyphId,
                                entry.fallbackAddedGlyph
                            );
                        } else {
                            owned = patchCloudOwnedGlyphs(
                                fontJson,
                                catalogGlyphs.map(toPatchEntry)
                            );
                        }
                    } else {
                        const liveGlyphNames =
                            typeof currentModel?.findGlyph === 'function'
                                ? null
                                : new Set(
                                      listGlyphRecords(fontJson)
                                          .map((glyph) =>
                                              String(glyph.name || '')
                                          )
                                          .filter(Boolean)
                                  );
                        const toPatch = new Set<string>(added);
                        for (const name of catalogGlyphs) {
                            const isLive = liveGlyphNames
                                ? liveGlyphNames.has(name)
                                : Boolean(currentModel?.findGlyph?.(name));
                            if (isLive) toPatch.add(name);
                        }
                        if (toPatch.size) {
                            owned = patchCloudOwnedGlyphs(
                                fontJson,
                                [...toPatch].map(toPatchEntry)
                            );
                        }
                    }
                    let touchedGlyphIds: Set<string> | undefined;
                    if (!pending.catalogFullRebuild) {
                        const resolved = new Set<string>(deletedGlyphIds);
                        for (const addedId of Object.values(
                            pending.addedGlyphIds
                        )) {
                            if (addedId) resolved.add(addedId);
                        }
                        let allResolved = true;
                        for (const name of catalogGlyphs) {
                            const docIdForName =
                                window.patchSyncEngine?.documentIdForPath?.([
                                    'glyphs',
                                    name
                                ]);
                            const id =
                                pending.addedGlyphIds[name] ??
                                (docIdForName
                                    ? glyphIdFromDocumentId(docIdForName)
                                    : null) ??
                                (typeof currentModel?.resolveGlyphView?.(name)
                                    ?.id === 'string'
                                    ? String(
                                          currentModel.resolveGlyphView(name)!
                                              .id
                                      )
                                    : typeof currentModel?.findGlyph?.(name)
                                            ?.id === 'string'
                                      ? String(currentModel.findGlyph(name)!.id)
                                      : null);
                            if (id) {
                                resolved.add(id);
                            } else if (!deletedGlyphIds.length) {
                                allResolved = false;
                                break;
                            }
                        }
                        if (allResolved && resolved.size > 0) {
                            touchedGlyphIds = resolved;
                        }
                    }
                    if (deletedGlyphIds.length) {
                        for (const deletedId of deletedGlyphIds) {
                            this._seenGlyphRevisions.delete(deletedId);
                            this._glyphCatchUpStates.delete(
                                glyphDocumentId(deletedId)
                            );
                        }
                    }
                    this._pruneSettledGlyphCatchUpStates();
                    window.patchSyncEngine?.syncCloudOwnedProjection?.(
                        owned,
                        touchedGlyphIds ? { touchedGlyphIds } : undefined
                    );
                    // If an in-flight catch-up for a previously deleted glyph
                    // with the same name clobbered the body while catalog
                    // projection was deferred, re-materialize the newly added
                    // resident shard now that its catalog entry is live.
                    if (added.length) {
                        const hasModelLookup =
                            typeof currentModel?.resolveGlyphView ===
                                'function' ||
                            typeof currentModel?.findGlyph === 'function';
                        const bodyIds = hasModelLookup
                            ? null
                            : new Set(
                                  listGlyphRecords(fontJson)
                                      .map((glyph) => String(glyph.id || ''))
                                      .filter(Boolean)
                              );
                        for (const name of added) {
                            const addedId = pending.addedGlyphIds[name];
                            if (!addedId) continue;
                            const presentInBody = bodyIds
                                ? bodyIds.has(addedId)
                                : currentModel?.resolveGlyphView?.(name)?.id ===
                                      addedId ||
                                  currentModel?.findGlyph?.(name)?.id ===
                                      addedId;
                            if (presentInBody) continue;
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
                    this.syncCatalogGlyphCount();
                }
                if (this._catalogProjection.kind !== 'flushing') {
                    // `_stopTrackingActiveAssetSize()` reset state mid-flush.
                    return;
                }
                nextPending = this._catalogProjection.pending;
                this._catalogProjection.pending = null;
            }
        } finally {
            if (this._catalogProjection.kind === 'flushing') {
                this._catalogProjection = this._catalogProjection.pending
                    ? {
                          kind: 'queued',
                          pending: this._catalogProjection.pending
                      }
                    : { kind: 'idle' };
            }
        }
    }
    private _refreshAssetLimitsAfterCatalogChange(): void {
        const assetId = this.getCurrentAssetIdForSharing();
        if (!assetId) return;
        if (this._assetLimitsRefreshTimer !== null)
            window.clearTimeout(this._assetLimitsRefreshTimer);
        this._assetLimitsRefreshTimer = window.setTimeout(() => {
            this._assetLimitsRefreshTimer = null;
            const currentAssetId = this.getCurrentAssetIdForSharing();
            if (currentAssetId === assetId)
                void this._fetchAssetLimits(assetId);
        }, 500);
    }
    // ── Asset listing ────────────────────────────────────────────
    getCurrentAssetIdForSharing(): string | null {
        const currentFont = (window as any).fontManager?.currentFont;
        const currentPlugin = currentFont?.sourcePlugin;
        const currentPluginId = currentPlugin?.getId?.();
        if (currentPlugin !== this && currentPluginId !== this.getId())
            return null;
        const rawPath = String(currentFont?.path || '').trim();
        if (!rawPath) return this.activeAssetId;
        if (rawPath.startsWith('cloud://')) {
            return rawPath.slice('cloud://'.length).replace(/^\/+/, '') || null;
        }
        return rawPath.replace(/^\/+/, '') || this.activeAssetId;
    }
    syncCatalogGlyphCount(): void {
        const assetId = this.getCurrentAssetIdForSharing();
        if (
            !assetId ||
            this.getCachedAssetRole(assetId) === 'viewer' ||
            this._liveSession?.readOnly === true
        )
            return;
        this._postCatalogGlyphCount(assetId);
    }
    async deleteAsset(assetId?: string): Promise<void> {
        const user = await this._ensureCloudUser({
            allowSignInPrompt: true
        });
        if (!user) throw new Error('Authentication required');
        const resolvedAssetId = this._resolveShareAssetId(assetId);
        // A live session would keep reconnecting to rooms that are being
        // purged, and each reconnect can recreate an empty room.
        if (
            this.getCurrentAssetIdForSharing() === resolvedAssetId ||
            this._activeAssetId === resolvedAssetId
        )
            this.disconnectFromRoom();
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
            if (this._catalogSyncState !== drainingState) return;
            const nextTarget = drainingState.queuedTarget;
            this._transitionCatalogSync({
                kind: 'idle',
                epoch: drainingState.epoch,
                controller: drainingState.controller,
                queuedTarget: nextTarget,
                orphanState: drainingState.orphanState
            });
            if (nextTarget) this._postCatalogGlyphCount(nextTarget.assetId);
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
        if (currentAssetId !== null) return currentAssetId === assetId;
        if (this._activeAssetId !== null)
            return this._activeAssetId === assetId;
        // Switched to a non-cloud font (Memory/Disk): never report its glyphs
        // against a previously open cloud asset.
        if (window.fontManager?.currentFont) return false;
        return true;
    }
    private async _syncGlyphOrphans(assetId: string): Promise<void> {
        if (!this._isAssetStillActiveForCatalogSync(assetId)) return;
        const syncEpoch = this._catalogSyncState.epoch;
        let state = this._catalogSyncState.orphanState;
        if (!state || state.assetId !== assetId) {
            state = {
                assetId,
                known: new Set(),
                reconciled: false,
                forbidden: false
            };
            this._catalogSyncState.orphanState = state;
        }
        if (state.forbidden) return;
        const live = this._liveCatalogGlyphIds();
        if (!live) return;
        const body: { mark?: string[]; clear?: string[]; live?: string[] } = {};
        if (!state.reconciled) {
            if (live.size > GLYPH_ORPHAN_LIVE_LIST_LIMIT) {
                console.warn(
                    'Font too large to reconcile deleted glyphs; skipping'
                );
                state.reconciled = true;
            } else if (live.size > 0) body.live = [...live];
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
                    this._catalogSyncState.epoch === syncEpoch &&
                    this._isAssetStillActiveForCatalogSync(assetId),
                onResponse: (resp) => {
                    if (resp.status === 401) return 'done';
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
            this._catalogSyncState.epoch === syncEpoch &&
            this._catalogSyncState.orphanState === state
        ) {
            if (body.live) state.reconciled = true;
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
        if (window.windowRole?.isLinkedWindow?.()) return null;
        const bridge = window.patchSyncEngine;
        bridge?.refreshOwnedCatalogFromYDoc?.();
        if (typeof bridge?.listLiveCatalogGlyphIds === 'function') {
            const liveIds = bridge.listLiveCatalogGlyphIds();
            if (liveIds.length > 0) return new Set(liveIds);
        }
        const fontJson = this._currentFontJson();
        const owned = catalogFromCoreJson(
            fontJson ||
                (bridge ? getCloudFontJsonFromBridge(bridge) : null) ||
                {}
        );
        if (owned) return new Set(liveCatalogGlyphIds(owned.glyphCatalog));
        if (bridge?.hasSparseWorkingSet?.()) return null;
        const ids = listGlyphRecords(fontJson || {}).map((glyph) =>
            typeof glyph.id === 'string' ? glyph.id : ''
        );
        return ids.every(Boolean) ? new Set(ids) : null;
    }
    private _getCatalogSyncAbortSignal(): AbortSignal {
        if (
            !this._catalogSyncState.controller ||
            this._catalogSyncState.controller.signal.aborted
        )
            this._catalogSyncState.controller = new AbortController();
        return this._catalogSyncState.controller.signal;
    }
    private _getHydrationAbortSignal(): AbortSignal {
        if (this._overviewHydrationState.kind === 'hydrating')
            return this._overviewHydrationState.abortController.signal;
        return new AbortController().signal;
    }
    private async _drainCatalogGlyphCount(): Promise<void> {
        while (this._catalogSyncState.queuedTarget) {
            const { assetId } = this._catalogSyncState.queuedTarget;
            const syncEpoch = this._catalogSyncState.epoch;
            const syncSignal = this._getCatalogSyncAbortSignal();
            this._catalogSyncState.queuedTarget = null;
            const isStillActive = (): boolean =>
                this._catalogSyncState.epoch === syncEpoch &&
                this._isAssetStillActiveForCatalogSync(assetId) &&
                this.getCachedAssetRole(assetId) !== 'viewer' &&
                this._liveSession?.readOnly !== true;
            let aborted = false;
            let offline = false;
            for (let wait = 0; isStillActive() && wait < 120; wait += 1) {
                // An edit held back to be sent with the next ones, or on its
                // way to the session, isn’t counted as pending; the report
                // must not overtake it.
                const engine = window.patchSyncEngine;
                const isHeld = engine?.hasHeldCloudSends === true;
                if (engine?.waitForPendingCloudCommits)
                    await engine.waitForPendingCloudCommits();
                const durability = await this.waitForCloudGlyphDurability();
                if (!isStillActive() || (durability.durable && !isHeld)) break;
                if (durability.reason === 'offline') {
                    offline = true;
                    break;
                }
                try {
                    await waitForRetry(250, syncSignal);
                } catch {
                    aborted = true;
                    break;
                }
            }
            if (aborted || !isStillActive() || offline) continue;
            await this._syncGlyphOrphans(assetId);
            let glyphCount = 0;
            await this._postAssetJsonWithRetry(
                assetId,
                '/glyph-count',
                () => {
                    glyphCount = this._liveGlyphCount();
                    return { glyphCount };
                },
                {
                    attempts: 8,
                    retryDelayMs: 250,
                    retryDelayForAttempt: (attempt) =>
                        Math.min(1000, 250 * attempt),
                    abortFetchWithSignal: false,
                    maxTransportFailures: 2,
                    logLabel: 'Catalog glyph count update',
                    shouldContinue: () =>
                        !this._catalogSyncState.queuedTarget &&
                        this._catalogSyncState.epoch === syncEpoch &&
                        this._isAssetStillActiveForCatalogSync(assetId),
                    onResponse: async (resp) => {
                        if (!resp.ok) {
                            const data = (await resp
                                .json()
                                .catch(() => ({}))) as { error?: string };
                            console.warn(
                                data.error ||
                                    `Catalog glyph count update failed (${resp.status})`
                            );
                            return resp.status === 429 || resp.status >= 500
                                ? 'retry'
                                : 'done';
                        }
                        const data = (await resp.json().catch(() => ({}))) as {
                            glyphCount?: number;
                        };
                        return Number(data.glyphCount) >= glyphCount
                            ? 'done'
                            : 'retry';
                    }
                }
            );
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
        )
            this._cancelOpenRetry();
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
                ? this._sessionPendingSyncCount(this._activeAssetId)
                : 0);
        const prevSlot = this._sessionSlot;
        this._sessionSlot = { kind: 'disconnected' };
        if (prevSlot.kind === 'attaching') {
            prevSlot.session.destroy?.();
        } else if (prevSlot.kind === 'live') {
            prevSlot.session.destroy?.();
            prevSlot.coreAdapter?.disconnect();
        }
        this._legacyStandaloneAdapter?.disconnect?.();
        this._legacyStandaloneAdapter = null;
        const disconnectedAssetId = this._activeAssetId;
        if (disconnectedAssetId) {
            this._updatePendingSyncCount(disconnectedAssetId, pending);
            this._updateTransferActivity(disconnectedAssetId, 'idle');
            this._updateConnectionStatus(disconnectedAssetId, 'disconnected');
        }
        this._activeAssetId = null;
        // The font closed, another one opens, or the session is replaced:
        // the next session decides again.
        if (window.windowRole?.isLinkedWindow?.() !== true) {
            this._readOnlyEngine?.setReadOnly?.(null);
            this._sparsePreviewOnly = false;
        }
        this._readOnlyEngine = null;
        this._offlineEditLimit.reset();
        if (
            !preserveOpeningState &&
            disconnectedAssetId &&
            window.windowRole?.isMainWindow?.()
        ) {
            window.windowSync?.broadcastCloudConnectionStatus?.(
                this.getRelayConnectionState()
            );
        }
        const nextGeneration = this._openAssetState.generation + 1;
        if (!preserveOpeningState && this._openAssetState.kind === 'opening') {
            this._openAssetState = {
                kind: 'idle',
                generation: nextGeneration
            };
        } else this._openAssetState.generation = nextGeneration;
        this._hydrationGeneration += 1;
        if (this._overviewHydrationState.kind === 'hydrating') {
            this._overviewHydrationState.abortController.abort('disconnect');
            this._overviewHydrationState.queued.length = 0;
        }
        this._overviewHydrationState = { kind: 'idle' };
        if (preserveOpeningState)
            window.windowSync?.notifyCloudBootstrapPending?.();
        else window.windowSync?.notifyCloudBootstrapReady?.();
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
        let session: CloudLiveSession;
        const isCurrentSession = (): boolean =>
            this._sessionSlot.kind !== 'disconnected' &&
            this._sessionSlot.session === session;
        session = new CloudLiveSession({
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
                if (!isCurrentSession()) return;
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
                    isCurrentSession() &&
                    !window.windowRole?.isLinkedWindow?.()
                ) {
                    this._offlineEditLimit.noteStatus(status);
                    if (status === 'connected')
                        this._resumeResidentClosureIfRecoverable();
                }
            },
            onPendingSyncCountChange: (count) => {
                if (!isCurrentSession()) return;
                this._updatePendingSyncCount(options.assetId, count);
            },
            onTransferActivityChange: (activity) => {
                if (!isCurrentSession()) return;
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
                if (!isCurrentSession()) return;
                this._noteSessionReadOnly(options.assetId);
            },
            onWriteAccessLost: (kept) => {
                if (!isCurrentSession()) return;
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
            onWriteAccessRestored: () => {
                if (!isCurrentSession()) return;
                this.clearAssetNotice(
                    options.assetId,
                    WRITE_ACCESS_LOST_NOTICE
                );
                this._syncEngineReadOnly();
                if (window.windowRole?.isMainWindow?.()) {
                    window.windowSync?.broadcastCloudConnectionStatus?.(
                        this.getRelayConnectionState()
                    );
                }
            },
            onSocketsReady: () => {
                if (
                    this._sessionSlot.kind !== 'attaching' ||
                    this._sessionSlot.session !== session
                )
                    return;
                // Publish before the ready barrier. A slow font-core catch-up
                // must not hide a glyph socket that is already open.
                this._sessionSlot = {
                    kind: 'live',
                    session,
                    coreAdapter: session.coreAdapter
                };
            },
            onDroppedLiveGlyphsStale: (glyphIds) => {
                if (!isCurrentSession() || !glyphIds.length) return;
                this._enqueueGlyphCatchUp(glyphIds, {
                    includeUnloaded: false
                });
            }
        });
        this._legacyStandaloneAdapter = null;
        this._sessionSlot = { kind: 'attaching', session };
        this._lastSessionAssetId = options.assetId;
        // A viewer's font refuses local edits from the moment its session
        // opens (the room token fetched for it cached the role).
        this._readOnlyEngine = options.bridge;
        this._syncEngineReadOnly();
        // Rows made while a reconnect left no session go into this one
        // first, in order, before any later row.
        this._writeKeptRows(session, options.assetId);
        const clearAttachedSession = (): void => {
            if (
                this._sessionSlot.kind !== 'disconnected' &&
                this._sessionSlot.session === session
            ) {
                this._sessionSlot = { kind: 'disconnected' };
            }
            if (this._sessionSlot.kind === 'disconnected')
                window.windowSync?.notifyCloudBootstrapReady?.();
        };
        try {
            await this._syncLiveEditorDocuments(options.bridge, session);
        } catch (error) {
            session.disconnect();
            clearAttachedSession();
            throw error;
        }
        if (!isCurrentSession()) {
            clearAttachedSession();
            session.disconnect();
            return;
        }
        this._sessionSlot = {
            kind: 'live',
            session,
            coreAdapter: session.coreAdapter
        };
        this._startTrackingActiveAssetSize(options.assetId, options.bridge);
        if (
            !window.windowRole?.isLinkedWindow?.() &&
            (session.coreAdapter?.status === 'connected' ||
                session.status === 'connected')
        )
            this._offlineEditLimit.noteStatus('connected');
        this._startEditingSubsetSync(options.bridge);
        if (options.bridge.hasSparseWorkingSet?.()) {
            const text = readUrlState().text || '';
            if (text && text !== options.hydratedUrlText) {
                await this.ensureSparseHydration({ text });
                if (this._liveSession !== session) return;
            }
        }
        await this._upgradeRoomLayoutOnOpen(
            options.bridge,
            session,
            options.assetId
        );
        if (this._liveSession !== session) return;
        // A peer that upgrades the font to room layout 2 points core at the
        // new rooms; join them.
        this._roomLayoutUnsubscribe?.();
        const handleRoomLayoutChange = (): void => {
            if (this._liveSession !== session) return;
            const warn = (error: unknown) => {
                console.warn(
                    'Cloud: joining the room layout 2 rooms failed:',
                    error
                );
            };
            // Joining the new layout rooms bootstraps each room's /state
            // once before opening its socket (`loadRoomState: true`).
            const joined = this._syncLiveEditorDocuments(
                options.bridge,
                session
            );
            // A rebase: once the new rooms hold the copy here, carry
            // over edits that reached the old rooms after it (this
            // window's own included).
            void (async () => {
                await joined;
                if (this._liveSession !== session) return;
                await session.waitForLiveRoomsSynced(60_000);
                if (this._liveSession !== session) return;
                await this._forwardRetiredLayoutAndScheduleRelease(
                    options.bridge,
                    session,
                    { catchUp: true }
                );
            })().catch(warn);
        };
        this._roomLayoutUnsubscribe =
            options.bridge.onRoomLayoutChange?.(handleRoomLayoutChange) ?? null;
        // A remote layout upgrade or rebase can arrive in font-core during
        // initial sync or sparse hydration, before the listener above is
        // attached; reconcile immediately if any layout room is not yet live.
        const layoutDocIds = [
            ...(options.bridge.layoutDocumentIds?.() ?? []),
            ...(options.bridge.retiredLayoutDocumentIds?.() ?? [])
        ];
        if (
            layoutDocIds.some(
                (documentId) => !session.hasLiveDocument(documentId)
            )
        )
            handleRoomLayoutChange();
        // Do not HTTP-catch-up the core revision map on attach. After save or
        // R2 hydrate the in-memory glyph docs are already the published
        // snapshots; a dirty revision map would fan GET /live across the
        // catalog. Later remote core commits still enqueue via
        // `_coreHydratedListener`.
    }
    private async _upgradeRoomLayoutOnOpen(
        bridge: PatchSyncEngine,
        session: CloudLiveSession,
        assetId: string
    ): Promise<void> {
        if (
            this.getCurrentAssetRole() !== 'owner' ||
            !this._sessionAllowsMutation()
        )
            return;
        const expectedSession = this._liveSession;
        const isStale = () => this._liveSession !== expectedSession;
        let previousLayoutIds = new Set<string>();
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
                await this._syncLiveEditorDocuments(bridge, session);
                await session.waitForLiveRoomsSynced(60_000);
                if (isStale()) return;
                await this._forwardRetiredLayoutAndScheduleRelease(
                    bridge,
                    session,
                    { catchUp: true }
                );
                if (isStale()) return;
            } catch {
                return;
            }
            // A day after a move its old rooms are let go (and purged).
            if (bridge.pruneLayoutMoves?.(Date.now() - LAYOUT_MOVE_KEEP_MS))
                bridge.publishAdoptedRoomLayout();
            const fill = bridge.roomLayoutFill?.();
            const next = fill
                ? rebasedRoomLayout(bridge.roomLayout, fill)
                : null;
            previousLayoutIds = new Set(layoutDocumentIds(bridge.roomLayout));
            if (!next || !bridge.rebaseRoomLayout(next)) {
                void this._reportLayoutRooms(assetId, bridge);
                return;
            }
        } else {
            const fontJson = this._currentFontJson();
            if (!fontJson) return;
            const catalog = catalogFromCoreJson(fontJson)?.glyphCatalog;
            const counts = roomLayoutCounts(fontJson);
            const layout = chooseRoomLayout({
                glyphs: catalog ? Object.keys(catalog).length : counts.glyphs,
                kerningPairs: counts.kerningPairs
            });
            if (!bridge.adoptRoomLayout(layout)) return;
        }
        const newLayoutIds = (bridge.layoutDocumentIds?.() ?? []).filter(
            (documentId) => !previousLayoutIds.has(documentId)
        );
        try {
            await this._syncLiveEditorDocuments(bridge, session);
            await session.waitForLiveRoomsSynced(60_000);
            await session.waitForLayoutRoomsStored(60_000, newLayoutIds);
        } catch (error) {
            if (isStale()) return;
            // CT-120: Never publish the adopted room layout switch until all
            // new layout rooms are confirmed stored; keep `_layoutCoreOutbox`
            // held rather than pointing peers at unseeded rooms.
            console.warn(
                '[CloudPlugin] Waiting for adopted room layout failed; keeping core layout switch held until layout rooms are stored:',
                error
            );
            return;
        }
        if (isStale()) return;
        if (bridge.publishAdoptedRoomLayout() && bridge.roomLayout) {
            const layoutBatch: Array<{
                documentId: string;
                update: Uint8Array;
            }> = [];
            for (const documentId of layoutDocumentIds(bridge.roomLayout)) {
                const update = bridge.encodeDocumentState?.(documentId);
                if (update?.byteLength)
                    layoutBatch.push({ documentId, update });
            }
            if (layoutBatch.length > 0)
                window.windowSync?.broadcastDocumentCatchUpBatch?.(layoutBatch);
            void this._reportLayoutRooms(assetId, bridge);
            // Edits that reached the old rooms while the copy was stored,
            // and any that still arrive, go to the new rooms.
            void this._forwardRetiredLayoutAndScheduleRelease(bridge, session);
        }
    }
    private _syncLiveEditorDocuments(
        bridge: PatchSyncEngine,
        session: CloudLiveSession
    ): Promise<void> {
        return session.syncLiveDocumentIds(
            liveGlyphDocumentIdsFromSubset(bridge, activeEditorGlyphNames())
        );
    }
    private async _forwardRetiredLayoutAndScheduleRelease(
        bridge: PatchSyncEngine,
        session: CloudLiveSession,
        options?: { catchUp?: boolean }
    ): Promise<void> {
        if (!bridge.retiredLayoutDocumentIds?.().length) return;
        const expectedSession = this._liveSession;
        if (options?.catchUp) {
            await session.catchUpRetiredLayoutRooms();
            if (this._liveSession !== expectedSession) return;
        }
        bridge.forwardRetiredLayoutEdits?.();
        this._scheduleRetiredRoomsRelease(bridge, session);
    }
    private _scheduleRetiredRoomsRelease(
        bridge: PatchSyncEngine,
        session: CloudLiveSession
    ): void {
        if (this._retiredRoomsTimer) clearTimeout(this._retiredRoomsTimer);
        this._retiredRoomsTimer = setTimeout(() => {
            this._retiredRoomsTimer = null;
            if (this._liveSession !== session) return;
            bridge.forwardRetiredLayoutEdits?.();
            bridge.dropRetiredLayoutDocs?.();
            void this._syncLiveEditorDocuments(bridge, session).catch(() => {});
        }, this._retiredRoomsGraceMs);
    }
    private async _postAssetJsonWithRetry(
        assetId: string,
        pathSuffix: string,
        body: unknown | (() => unknown),
        options: {
            attempts: number;
            retryDelayMs: number;
            retryDelayForAttempt?: (attempt: number) => number;
            abortFetchWithSignal?: boolean;
            maxTransportFailures?: number;
            logLabel: string;
            shouldContinue?: () => boolean;
            onResponse?: (
                resp: Response
            ) => 'done' | 'retry' | Promise<'done' | 'retry'>;
        }
    ): Promise<boolean> {
        const syncSignal = this._getCatalogSyncAbortSignal();
        let transportFailures = 0;
        for (let attempt = 0; attempt < options.attempts; attempt += 1) {
            if (options.shouldContinue && !options.shouldContinue())
                return false;
            if (attempt > 0) {
                const delayMs = options.retryDelayForAttempt
                    ? options.retryDelayForAttempt(attempt)
                    : options.retryDelayMs * 2 ** (attempt - 1);
                try {
                    await waitForRetry(delayMs, syncSignal);
                } catch {
                    return false;
                }
                if (options.shouldContinue && !options.shouldContinue())
                    return false;
            }
            try {
                const payload =
                    typeof body === 'function'
                        ? (body as () => unknown)()
                        : body;
                const resp = await fetchCloudWebsite(
                    this._websiteBaseUrl,
                    `/api/cloud/assets/${encodeURIComponent(assetId)}${pathSuffix}`,
                    {
                        method: 'POST',
                        body: payload,
                        ...(options.abortFetchWithSignal === false
                            ? {}
                            : { signal: syncSignal })
                    }
                );
                if (options.onResponse) {
                    const decision = await options.onResponse(resp);
                    if (decision === 'done') return resp.ok;
                    continue;
                }
                if (resp.ok || (resp.status >= 400 && resp.status < 500))
                    return resp.ok;
                console.warn(`${options.logLabel} failed (${resp.status})`);
            } catch (error) {
                transportFailures += 1;
                if (
                    options.maxTransportFailures !== undefined &&
                    transportFailures >= options.maxTransportFailures
                ) {
                    console.warn(`${options.logLabel} failed:`, error);
                    return false;
                }
                if (options.maxTransportFailures === undefined)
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
        if (!layout) return;
        const live = [
            ...new Set([
                ...catalogRoomIds(layout),
                ...kerningRoomIds(layout),
                ...(bridge.layoutMovedFromRoomIds?.() ?? [])
            ])
        ];
        const syncEpoch = this._catalogSyncState.epoch;
        await this._postAssetJsonWithRetry(
            assetId,
            '/layout-rooms',
            { live },
            {
                attempts: 3,
                retryDelayMs: this._layoutRoomsRetryDelayMs,
                logLabel: 'Layout room report',
                shouldContinue: () =>
                    this._catalogSyncState.epoch === syncEpoch &&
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
            if (!this._liveSession) return;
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
            `fontChangeVersion: ${currentFont?.documentState.changeVersion ?? 'none'}`,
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
        if (!authMgr) return null;
        if (typeof authMgr.ensureCloudSession === 'function') {
            return await authMgr.ensureCloudSession({
                localEmail: this._cloudSessionBootstrapEmail,
                allowSignInPrompt: options?.allowSignInPrompt
            });
        }
        const user = await authMgr.checkAuthStatus().catch(() => null);
        if (user) return user;
        if (options?.allowSignInPrompt !== false) return await authMgr.signIn();
        return null;
    }
    private _normalizeRoomTokenErrorMessage(
        assetId: string,
        message: string
    ): string {
        if (
            this._isCurrentFontOpenForAsset(assetId) &&
            /room-token request failed: 404/i.test(message)
        )
            return CLOUD_ASSET_DELETED_MESSAGE;
        return message;
    }
    private async _hydrateCoreDepsConsistent(
        hydrator: CloudAdapter,
        token: string,
        roomUrl: string,
        _assetId: string,
        ioOptions?: CloudShardIoOptions
    ): Promise<Map<string, HydratedShard>> {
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
                const normalized = this._normalizeRoomTokenErrorMessage(
                    assetId,
                    error.message
                );
                if (normalized === error.message) throw error;
                throw new CloudRoomTokenError(normalized, {
                    status: error.status,
                    body: error.body,
                    code: error.code,
                    subscriptionLapse: error.subscriptionLapse,
                    parsedError: error.parsedError
                });
            }
            throw error;
        }
        return this._applyRoomTokenResult(assetId, data);
    }
    _applyRoomTokenResult(
        assetId: string,
        data: CloudRoomTokenResult
    ): { token: string; roomUrl: string } {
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
        } else this.clearAssetNotice(assetId, SUBSCRIPTION_LAPSE_NOTICE);
        this._cacheAssetRole(assetId, extractRoleFromRoomToken(data.token));
        return {
            token: data.token,
            roomUrl: data.roomUrl
        };
    }
    /** Waits before asking again when finalizing gets no clear answer. */
    private _finalizeRetryDelaysMs = [1_000, 3_000, 8_000];
    /**
     * Finalize the new asset. When the answer is lost, unclear, or says it is
     * no longer pending, the website may have finalized it all the same: its
     * state decides, and while it is still pending, finalize is sent again.
     * The website finalizes an asset once, however often it is asked.
     */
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
        const body = {
            glyphCount:
                seed?.glyphCount ??
                listGlyphRecords(this._currentFontJson() || {}).length,
            coreRevision: coreReceipt.checkpointSha256,
            depsRevision: depsReceipt.checkpointSha256,
            shardIds: shards.length
                ? shards.map((shard) => shard.documentId)
                : receipts.map((receipt) => receipt.shardId),
            receipts
        };
        for (let attempt = 0; ; attempt += 1) {
            let failure: Error;
            let refused = false;
            try {
                const resp = await fetchCloudWebsite(
                    this._websiteBaseUrl,
                    `/api/cloud/assets/${encodeURIComponent(assetId)}/finalize`,
                    {
                        method: 'POST',
                        cache: 'no-store',
                        timeoutMs: 30_000,
                        body
                    }
                );
                if (resp.ok) return;
                const failBody = await resp.text().catch(() => '');
                failure = new Error(
                    `finalize request failed: ${resp.status} ${failBody}`
                );
                refused =
                    resp.status < 500 &&
                    resp.status !== 408 &&
                    resp.status !== 429;
            } catch (error) {
                failure =
                    error instanceof Error ? error : new Error(String(error));
            }
            const active = await this._isAssetActive(assetId);
            recordCollabTrace('save-as-finalize-unclear', [], {
                assetId,
                attempt,
                active,
                refused,
                detail: failure.message
            });
            if (active) return;
            if (refused && active === false) throw failure;
            if (attempt >= this._finalizeRetryDelaysMs.length) {
                throw active === false
                    ? failure
                    : new Error(
                          'Counterpunch couldn’t find out whether the save finished, because the server can’t be reached. This font is unchanged. If the new font shows up in your cloud fonts, it is complete.'
                      );
            }
            await new Promise((resolve) =>
                setTimeout(resolve, this._finalizeRetryDelaysMs[attempt])
            );
        }
    }
    /** Whether an asset is finalized; null when the website can’t say. */
    private async _isAssetActive(assetId: string): Promise<boolean | null> {
        try {
            const resp = await fetchCloudWebsite(
                this._websiteBaseUrl,
                `/api/cloud/assets/${encodeURIComponent(assetId)}`,
                { cache: 'no-store', timeoutMs: 15_000 }
            );
            return resp.ok ? true : resp.status === 404 ? false : null;
        } catch {
            return null;
        }
    }
    /**
     * Roll a pending asset back. The website leaves a finalized one alone
     * and says so: then the result is `active`.
     */
    private async _abortPendingAsset(
        assetId: string
    ): Promise<'active' | 'aborted'> {
        const resp = await fetchCloudWebsite(
            this._websiteBaseUrl,
            `/api/cloud/assets/${encodeURIComponent(assetId)}/abort`,
            {
                method: 'POST',
                cache: 'no-store',
                body: { reason: 'bootstrap_failed' }
            }
        );
        if (resp.status === 404) return 'aborted';
        if (resp.ok) {
            // One attempt. A partial purge finishes via resumeAbandonedCloudPurges.
            const data: { lifecycleState?: string } = await resp
                .json()
                .catch(() => ({}));
            return data.lifecycleState === 'active' ? 'active' : 'aborted';
        }
        const body = await resp.text().catch(() => '');
        throw new Error(`abort request failed: ${resp.status} ${body}`);
    }
    get connectionStatus(): CloudConnectionStatus {
        if (window.windowRole?.isLinkedWindow()) {
            return this._relayedState.kind === 'active'
                ? this._relayedState.status
                : 'disconnected';
        }
        if (this._activeAssetId)
            return this.getAssetConnectionStatus(this._activeAssetId);
        return this._liveSession?.status ?? 'disconnected';
    }
    get activeAssetId(): string | null {
        if (window.windowRole?.isLinkedWindow()) {
            return this._relayedState.kind === 'active'
                ? this._relayedState.assetId
                : null;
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
            if (this._cloudIoInFlight === run) this._cloudIoInFlight = null;
        }
    }
}

type OmitThisFromMethods<T> = {
    [K in keyof T]: T[K] extends (...args: infer A) => infer R
        ? (...args: A) => R
        : T[K];
};

type CloudPluginMixinMethods = OmitThisFromMethods<
    typeof cloudPluginCatchUpMethods &
        typeof cloudPluginSharingMethods &
        typeof cloudPluginOpenMethods &
        typeof cloudPluginSaveAsMethods &
        typeof cloudPluginLiveMethods &
        typeof cloudPluginMeasureMethods
>;

export interface CloudPlugin extends CloudPluginMixinMethods {}

Object.assign(
    CloudPlugin.prototype,
    cloudPluginCatchUpMethods,
    cloudPluginSharingMethods,
    cloudPluginOpenMethods,
    cloudPluginSaveAsMethods,
    cloudPluginLiveMethods,
    cloudPluginMeasureMethods
);
