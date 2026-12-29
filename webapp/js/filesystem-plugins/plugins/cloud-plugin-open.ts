/** CloudPlugin openAsset / hydrate pipeline. */
import {
    abortSignalWithTimeout,
    canReuseRoomToken,
    CLOUD_GLYPH_CATCH_UP_CONCURRENCY,
    rememberLoadedDocumentLogCursors,
    sha256Hex,
    type CloudRoomTokenResult,
    type CloudShardIoOptions
} from '../../cloud-adapter-support';
import {
    clearPendingCloudBridgeBootstrap,
    getPendingCloudBridgeBootstrap,
    setPendingCloudBridgeBootstrap,
    type CloudBridgeBootstrapPayload,
    type PredecodedEncodedShard
} from '../../cloud-bridge-bootstrap';
import type { PatchSyncEngine } from '../../patch-sync-engine';
import { mapPool } from '../cloud-bounded-io';
import { fetchCloudDocumentStateWithLogId } from '../../cloud-adapter-bootstrap';
import { beginLoadingCursor, endLoadingCursor } from '../../loading-cursor';
import { readUrlState } from '../../url-state';
import { ensureRustKernelReady } from '../../rust-kernel';
import {
    alignRustDocGlyphsToGlyphOrder,
    closeRustDoc,
    createRustDocRootView,
    getRustDocHandle,
    hydrateCloudGlyphsBatchInRust,
    isRustDocReady,
    openRustDoc,
    retainRustDocToken,
    type HydratedCloudGlyphBatchEntry
} from '../../rust-doc-store';
import type * as Y from '../../rust-yrs';
import { CloudAdapter } from '../../cloud-adapter';
import type { FontModelReadyDetail } from '../../change-bridge-init';
import {
    CloudDocumentSet,
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    hydrateSparseGlyphsToFixedPoint,
    glyphDocumentId
} from '../cloud-document-set';
import {
    loadDocumentSetWithProgress,
    shardIoOptionsFromSession
} from '../cancellable-shard-transfer';
import { resolveHydrationSeeds } from '../cloud-font-deps';
import { shouldAutoSparseHydrate } from '../cloud-shard-limits';
import {
    catalogFromCoreJson,
    type GlyphCatalogEntry
} from '../cloud-glyph-catalog';
import {
    INITIAL_STRUCTURAL_DOCUMENT_IDS,
    consumeSpeculativeCloudOpenPrefetch
} from './cloud-open-prefetch';
import {
    catalogEntriesFromCoreJson,
    glyphIdsFromCoreJson,
    validateCloudExportForFontOpen
} from './cloud-plugin-support';

const OPEN_RETRY_BASE_MS = 1000;
const OPEN_RETRY_MAX_MS = 15000;
const OPEN_RETRY_DEADLINE_MS = 10 * 60 * 1000;

function nowMs(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function isCloudNetworkFailure(error: unknown): boolean {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return true;
    }
    if (error instanceof TypeError) {
        return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    return /failed to fetch|networkerror|network request failed|ERR_INTERNET|ERR_CONNECTION|ERR_NETWORK|signal timed out/i.test(
        message
    );
}

/**
 * Explicit lifecycle state for opening a cloud asset (including offline retry).
 */
export type OpenAssetState =
    | { kind: 'idle'; generation: number }
    | {
          kind: 'opening';
          assetId: string;
          generation: number;
          sparseHydration: boolean;
          promise: Promise<void>;
      }
    | {
          kind: 'retry-scheduled';
          assetId: string;
          generation: number;
          sparseHydration: boolean;
          attempt: number;
          deadline: number;
          timer: ReturnType<typeof setTimeout> | null;
          cancel: () => void;
      }
    | {
          kind: 'retrying';
          assetId: string;
          generation: number;
          sparseHydration: boolean;
          attempt: number;
          deadline: number;
          promise: Promise<void> | null;
          probing?: boolean;
          cancel: () => void;
      };

function destroyPredecodedShardDocs(
    shards: Iterable<PredecodedEncodedShard> | null | undefined
): void {
    if (!shards) {
        return;
    }
    for (const shard of shards) {
        if (shard.predecodedDoc) {
            try {
                shard.predecodedDoc.destroy();
            } catch {
                // Best-effort cleanup
            }
            shard.predecodedDoc = undefined;
        }
    }
}

type CloudBootstrapWindow = Window & {
    __cloudOpenError?: string;
};

function resetOpenStateToIdle(
    host: CloudPluginOpenHost,
    generation = host._openAssetState?.generation ?? 0
): void {
    host._openAssetState = { kind: 'idle', generation };
}

export interface CloudPluginOpenHost {
    _websiteBaseUrl: string;
    _activeAssetId: string | null;
    _openAssetState: OpenAssetState;
    _openRetryCount?: number;
    _cancelPendingBootstrap?: (() => void) | null;
    _pendingSparseHydration: boolean;
    _sparsePreviewOnly: boolean;
    _readOnlyEngine: PatchSyncEngine | null;
    _scheduleOpenRetry(
        assetId: string,
        options?: { sparseHydration?: boolean }
    ): void;
    _authFailureIsUnreachableBackend(error: unknown): Promise<boolean>;
    _cancelOpenRetry(): void;
    openAsset(assetId: string): Promise<void>;
    _openAssetInternal(
        assetId: string,
        options?: {
            awaitLiveBridge?: boolean;
            sparseHydration?: boolean;
            deferGlyphHydration?: boolean;
            openGeneration?: number;
            openGenerationRef?: { current: number };
        }
    ): Promise<void>;
    _ensureCloudUser(options: { allowSignInPrompt: boolean }): Promise<unknown>;
    _ensureCloudSizePolicy(): Promise<unknown>;
    _disconnectCurrent(options?: { preserveOpeningState?: boolean }): void;
    _fetchAssetLimits(assetId: string): Promise<unknown>;
    _fetchRoomToken(
        assetId: string
    ): Promise<{ token: string; roomUrl: string }>;
    _applyRoomTokenResult?(
        assetId: string,
        data: CloudRoomTokenResult
    ): { token: string; roomUrl: string };
    _hydrateCoreDepsConsistent(
        hydrator: CloudAdapter,
        token: string,
        roomUrl: string,
        assetId: string,
        io?: CloudShardIoOptions
    ): Promise<Map<string, Uint8Array>>;
    _syncEngineReadOnly(): void;
    _attachLiveSession(options: {
        assetId: string;
        token: string;
        roomUrl: string;
        bridge: PatchSyncEngine;
        bootstrapMode: 'required' | 'if-present' | 'skip';
        hydratedUrlText?: string;
    }): Promise<void>;
    syncCatalogGlyphCount(): void;
    _handleBackgroundBridgeBootstrapFailure(
        assetId: string,
        error: unknown
    ): void;
}

export const cloudPluginOpenMethods = {
    /**
     * The backend was unreachable at open time (typically a reload while
     * offline with edits waiting in the durable outbox). Retry with backoff, or
     * immediately when the browser reports it is online, until the asset opens,
     * the user opens something else, or the deadline passes.
     */
    _scheduleOpenRetry(
        this: CloudPluginOpenHost,
        assetId: string,
        options?: { sparseHydration?: boolean }
    ): void {
        this._openRetryCount = (this._openRetryCount ?? 0) + 1;
        this._cancelOpenRetry();
        const sparseHydration = options?.sparseHydration === true;
        const deadline = Date.now() + OPEN_RETRY_DEADLINE_MS;
        const onOnline = (): void => {
            void run();
        };
        const isOwnedRetryState = (): boolean => {
            const state = this._openAssetState;
            return (
                (state?.kind === 'retry-scheduled' ||
                    state?.kind === 'retrying') &&
                state.cancel === cleanup
            );
        };
        const clearScheduledTimer = (): void => {
            const state = this._openAssetState;
            if (
                state?.kind === 'retry-scheduled' &&
                state.cancel === cleanup &&
                state.timer !== null
            ) {
                clearTimeout(state.timer);
                state.timer = null;
            }
        };
        const cleanup = (): void => {
            clearScheduledTimer();
            window.removeEventListener('online', onOnline);
            if (isOwnedRetryState()) {
                resetOpenStateToIdle(this);
            }
        };
        const schedule = (attempt: number): void => {
            clearScheduledTimer();
            if (Date.now() > deadline) {
                cleanup();
                return;
            }
            const delay = Math.min(
                OPEN_RETRY_BASE_MS * 2 ** attempt,
                OPEN_RETRY_MAX_MS
            );
            const scheduled: Extract<
                OpenAssetState,
                { kind: 'retry-scheduled' }
            > = {
                kind: 'retry-scheduled',
                assetId,
                generation: this._openAssetState?.generation ?? 0,
                sparseHydration,
                attempt: attempt + 1,
                deadline,
                timer: null,
                cancel: cleanup
            };
            scheduled.timer = setTimeout(() => {
                if (this._openAssetState === scheduled) {
                    scheduled.timer = null;
                }
                void run();
            }, delay);
            this._openAssetState = scheduled;
        };
        const run = async (): Promise<void> => {
            const state = this._openAssetState;
            if (state?.kind !== 'retry-scheduled' || state.cancel !== cleanup) {
                return;
            }
            clearScheduledTimer();
            const attempt = state.attempt;
            this._openAssetState = {
                kind: 'retrying',
                assetId,
                generation: this._openAssetState?.generation ?? 0,
                sparseHydration,
                attempt,
                deadline,
                promise: null,
                cancel: cleanup
            };
            if (sparseHydration) {
                this._pendingSparseHydration = true;
            }
            try {
                await this.openAsset(assetId);
                cleanup();
            } catch (error) {
                const ownsIdleRetrying = (): boolean => {
                    const current = this._openAssetState;
                    return (
                        current?.kind === 'retrying' &&
                        current.cancel === cleanup &&
                        current.promise === null
                    );
                };
                if (!ownsIdleRetrying()) {
                    return;
                }
                if (isCloudNetworkFailure(error)) {
                    schedule(attempt);
                    return;
                }
                if (this._openAssetState.kind === 'retrying') {
                    this._openAssetState.probing = true;
                }
                const unreachable =
                    await this._authFailureIsUnreachableBackend(error);
                if (!ownsIdleRetrying()) {
                    return;
                }
                if (unreachable) {
                    schedule(attempt);
                } else {
                    cleanup();
                }
            }
        };
        window.addEventListener('online', onOnline);
        schedule(0);
    },
    /**
     * "Authentication required" is also what an unreachable website looks like
     * (the session check cannot complete). Probe before deciding it is final.
     */
    async _authFailureIsUnreachableBackend(
        this: CloudPluginOpenHost,
        error: unknown
    ): Promise<boolean> {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== 'Authentication required') {
            return false;
        }
        try {
            await fetch(`${this._websiteBaseUrl}/api/auth/me`, {
                method: 'GET',
                credentials: 'include',
                cache: 'no-store',
                signal: abortSignalWithTimeout(undefined, 10_000)
            });
            return false;
        } catch {
            return true;
        }
    },
    _cancelOpenRetry(this: CloudPluginOpenHost): void {
        const state = this._openAssetState;
        if (
            state &&
            (state.kind === 'retry-scheduled' || state.kind === 'retrying')
        ) {
            state.cancel();
            if (this._openAssetState === state) {
                resetOpenStateToIdle(this);
            }
        }
    },
    async openAsset(this: CloudPluginOpenHost, assetId: string): Promise<void> {
        const existingState = this._openAssetState;
        if (
            existingState &&
            (existingState.kind === 'opening' ||
                existingState.kind === 'retrying') &&
            existingState.assetId === assetId &&
            existingState.promise
        ) {
            return existingState.promise;
        }
        const retryingState =
            existingState?.kind === 'retrying' &&
            existingState.assetId === assetId &&
            existingState.probing !== true
                ? existingState
                : null;
        if (!retryingState) {
            this._cancelOpenRetry();
        }

        beginLoadingCursor();
        const nextGeneration = (this._openAssetState?.generation ?? 0) + 1;
        if (this._openAssetState) {
            this._openAssetState.generation = nextGeneration;
        } else {
            resetOpenStateToIdle(this, nextGeneration);
        }
        const openGenerationRef = { current: nextGeneration };
        const urlSparse = readUrlState().sparse === true;
        const requestedSparseHydration =
            this._pendingSparseHydration || urlSparse;
        const deferGlyphHydration =
            window.windowRole?.isLinkedWindow?.() === true ||
            (typeof location !== 'undefined' &&
                new URLSearchParams(location.search).has('sync'));
        const openPromise = this._openAssetInternal(assetId, {
            awaitLiveBridge: true,
            sparseHydration: requestedSparseHydration,
            deferGlyphHydration,
            openGeneration: openGenerationRef.current,
            openGenerationRef
        });
        this._pendingSparseHydration = false;
        this._openAssetState = retryingState
            ? {
                  kind: 'retrying',
                  assetId,
                  generation: openGenerationRef.current,
                  sparseHydration: requestedSparseHydration,
                  attempt: retryingState.attempt,
                  deadline: retryingState.deadline,
                  promise: openPromise,
                  cancel: retryingState.cancel
              }
            : {
                  kind: 'opening',
                  assetId,
                  generation: openGenerationRef.current,
                  sparseHydration: requestedSparseHydration,
                  promise: openPromise
              };

        try {
            await openPromise;
        } catch (error) {
            if (
                this._openAssetState?.kind === 'opening' &&
                this._openAssetState.promise === openPromise
            ) {
                resetOpenStateToIdle(this);
            }
            (window as CloudBootstrapWindow).__cloudOpenError =
                error instanceof Error ? error.message : String(error);
            if (this._openAssetState.generation === openGenerationRef.current) {
                window.windowSync?.notifyCloudBootstrapReady?.();
            }
            if (
                this._openAssetState.generation === openGenerationRef.current &&
                !retryingState &&
                (isCloudNetworkFailure(error) ||
                    (await this._authFailureIsUnreachableBackend(error))) &&
                this._openAssetState.generation === openGenerationRef.current
            ) {
                if (requestedSparseHydration) {
                    this._scheduleOpenRetry(assetId, {
                        sparseHydration: true
                    });
                } else {
                    this._scheduleOpenRetry(assetId);
                }
            }
            throw error;
        } finally {
            if (
                this._openAssetState?.kind === 'opening' &&
                this._openAssetState.promise === openPromise
            ) {
                resetOpenStateToIdle(this);
            } else if (
                this._openAssetState?.kind === 'retrying' &&
                this._openAssetState.promise === openPromise
            ) {
                this._openAssetState.promise = null;
            }
            endLoadingCursor();
        }
    },
    async _openAssetInternal(
        this: CloudPluginOpenHost,
        assetId: string,
        options?: {
            awaitLiveBridge?: boolean;
            sparseHydration?: boolean;
            deferGlyphHydration?: boolean;
            openGeneration?: number;
            openGenerationRef?: { current: number };
        }
    ): Promise<void> {
        let expectedGeneration =
            options?.openGenerationRef?.current ??
            options?.openGeneration ??
            this._openAssetState?.generation ??
            0;
        const isSuperseded = (): boolean =>
            (this._openAssetState?.generation ?? 0) !== expectedGeneration;
        const syncGenerationRef = (): void => {
            expectedGeneration = this._openAssetState?.generation ?? 0;
            if (options?.openGenerationRef) {
                options.openGenerationRef.current = expectedGeneration;
            }
        };

        // Consume any speculative early prefetch started by bootstrap.ts so
        // room-token and structural /pack overlap with auth and WASM compile.
        const speculativePrefetch =
            consumeSpeculativeCloudOpenPrefetch(assetId);
        let prefetchedHit = false;
        let glyphPrefetchedHit = false;
        const phaseTimings = {
            authMs: 0,
            roomTokenMs: 0,
            structuralPackMs: 0,
            structuralPrefetchMs: null as number | null,
            coreDecodeMs: 0,
            glyphPackWallMs: 0,
            rustStreamCpuMs: 0,
            validateMs: 0,
            bridgeMs: 0
        };

        // Start loading the Rust WASM kernel before auth, room-token, and
        // structural /pack fetches so WASM download+compile overlaps with
        // network round-trips and `new CloudDocumentSet()` never stalls.
        const rustKernelReady = isRustDocReady()
            ? null
            : ensureRustKernelReady().catch(() => undefined);

        const authT0 = nowMs();
        const hasMatchingPrefetch =
            Boolean(speculativePrefetch) &&
            speculativePrefetch!.websiteBaseUrl === this._websiteBaseUrl;
        let userPromise: Promise<unknown> | null = null;
        let authVerified = false;
        let sizePolicyStarted = false;
        const startSizePolicyPrefetch = (): void => {
            if (sizePolicyStarted) return;
            sizePolicyStarted = true;
            void this._ensureCloudSizePolicy().then(() => {
                void window.fontManager?.updateFontDisplay?.();
            });
        };
        const ensureAuthenticatedUser = async (): Promise<boolean> => {
            if (authVerified) return true;
            let resolvedUser = userPromise ? await userPromise : null;
            if (!resolvedUser) {
                resolvedUser = await this._ensureCloudUser({
                    allowSignInPrompt: true
                });
            }
            phaseTimings.authMs = nowMs() - authT0;
            if (!resolvedUser) {
                speculativePrefetch?.abort();
                throw new Error('Authentication required');
            }
            authVerified = true;
            startSizePolicyPrefetch();
            return !isSuperseded();
        };

        const tokenT0 = nowMs();
        let token = '';
        let roomUrl = '';
        let usedPrefetchedToken = false;
        if (hasMatchingPrefetch && speculativePrefetch) {
            userPromise = this._ensureCloudUser({
                allowSignInPrompt: false
            })
                .then((resolvedUser) => {
                    if (resolvedUser) {
                        phaseTimings.authMs = nowMs() - authT0;
                        authVerified = true;
                        startSizePolicyPrefetch();
                    }
                    return resolvedUser;
                })
                .catch(() => null);
            try {
                const prefetchedToken =
                    await speculativePrefetch.roomTokenPromise;
                if (canReuseRoomToken(prefetchedToken.result.token)) {
                    const applied = this._applyRoomTokenResult
                        ? this._applyRoomTokenResult(
                              assetId,
                              prefetchedToken.result
                          )
                        : {
                              token: prefetchedToken.result.token,
                              roomUrl: prefetchedToken.result.roomUrl
                          };
                    token = applied.token;
                    roomUrl = applied.roomUrl;
                    usedPrefetchedToken = true;
                } else {
                    speculativePrefetch.abort();
                }
            } catch {
                // Fall back cleanly to interactive auth + normal room-token fetch on 401/error.
                speculativePrefetch.abort();
            }
        } else {
            speculativePrefetch?.abort();
        }
        if (!usedPrefetchedToken) {
            if (!(await ensureAuthenticatedUser())) {
                speculativePrefetch?.abort();
                return;
            }
            const fetched = await this._fetchRoomToken(assetId);
            token = fetched.token;
            roomUrl = fetched.roomUrl;
        }
        phaseTimings.roomTokenMs = nowMs() - tokenT0;
        if (isSuperseded()) {
            speculativePrefetch?.abort();
            return;
        }

        const hydrator = new CloudAdapter({
            assetId,
            websiteBaseUrl: this._websiteBaseUrl
        });
        let hydratedShards: PredecodedEncodedShard[] | null = null;
        let hydratedFontJson: Record<string, unknown> | null = null;
        let coreCatalog: Record<string, GlyphCatalogEntry> | undefined;
        let prehydratedRustDocHandle: number | null = null;
        let prehydratedRustDocToken: object | null = null;
        let prehydratedBatchResults: Map<
            string,
            HydratedCloudGlyphBatchEntry
        > | null = null;
        let prehydratedHandleHandedOff = false;
        const disposePrehydratedRustDoc = (): void => {
            if (
                prehydratedRustDocHandle !== null &&
                !prehydratedHandleHandedOff
            ) {
                const handleToClose = prehydratedRustDocHandle;
                prehydratedRustDocHandle = null;
                prehydratedRustDocToken = null;
                prehydratedBatchResults = null;
                try {
                    closeRustDoc(handleToClose);
                } catch {
                    // Best-effort cleanup
                }
            }
        };
        let openedFromShards = false;
        let sparseWorkingGlyphIds: string[] = [];
        let usedSparseHydration = options?.sparseHydration === true;
        let hydratedSparsePreviewOnly = false;
        let hydratedUrlText: string | null = null;
        // The log id each loaded room state holds every row through (null
        // when its load path named none), recorded as the document's
        // catch-up cursor once the bridge holds the state.
        const loadedLogIds = new Map<string, number | null>();
        const noteHydratedLogIds = (
            loaded: Map<string, Uint8Array>
        ): Map<string, Uint8Array> => {
            for (const documentId of loaded.keys()) {
                loadedLogIds.set(
                    documentId,
                    hydrator.hydratedLogId(documentId)
                );
            }
            return loaded;
        };
        const hasOwnCoreDepsOverride = Object.prototype.hasOwnProperty.call(
            this,
            '_hydrateCoreDepsConsistent'
        );
        const initialDocumentIds: string[] = hasOwnCoreDepsOverride
            ? [FONT_CORE_DOCUMENT_ID, FONT_DEPS_DOCUMENT_ID]
            : [...INITIAL_STRUCTURAL_DOCUMENT_IDS];
        const initialRequestedIds = new Set<string>(initialDocumentIds);
        try {
            await loadDocumentSetWithProgress({
                total: initialDocumentIds.length,
                work: async (session) => {
                    const io = shardIoOptionsFromSession(session, {
                        progressTotal: initialDocumentIds.length
                    });
                    const structuralT0 = nowMs();
                    let initialShards: Map<string, Uint8Array> | null = null;
                    if (
                        !hasOwnCoreDepsOverride &&
                        usedPrefetchedToken &&
                        speculativePrefetch
                    ) {
                        try {
                            const prefetchedPack =
                                await speculativePrefetch.structuralPackPromise;
                            if (
                                !session.signal.aborted &&
                                prefetchedPack.shards.get(FONT_CORE_DOCUMENT_ID)
                                    ?.byteLength
                            ) {
                                initialShards = prefetchedPack.shards;
                                for (const [
                                    docId,
                                    logId
                                ] of prefetchedPack.logIds) {
                                    loadedLogIds.set(docId, logId);
                                }
                                prefetchedHit = true;
                                phaseTimings.structuralPrefetchMs =
                                    prefetchedPack.durationMs;
                                session.update({
                                    completed: initialDocumentIds.length,
                                    total: initialDocumentIds.length
                                });
                            }
                        } catch {
                            // Fall back cleanly to a fresh structural /pack fetch.
                            speculativePrefetch?.abort();
                        }
                    }
                    if (!initialShards) {
                        initialShards = noteHydratedLogIds(
                            hasOwnCoreDepsOverride
                                ? await this._hydrateCoreDepsConsistent(
                                      hydrator,
                                      token,
                                      roomUrl,
                                      assetId,
                                      io
                                  )
                                : await hydrator.hydrateDocumentSet(
                                      token,
                                      roomUrl,
                                      initialDocumentIds,
                                      io
                                  )
                        );
                    }
                    phaseTimings.structuralPackMs = nowMs() - structuralT0;
                    const coreBytes = initialShards.get(FONT_CORE_DOCUMENT_ID);
                    if (!coreBytes?.byteLength) {
                        speculativePrefetch?.abort();
                        return;
                    }
                    if (rustKernelReady) {
                        await rustKernelReady;
                    }
                    const coreDecodeT0 = nowMs();
                    const documentSet = new CloudDocumentSet();
                    const applyUpdates = (
                        entries: Iterable<readonly [string, Uint8Array]>
                    ): void => {
                        for (const [documentId, bytes] of entries) {
                            documentSet.applyRemoteUpdate(documentId, bytes);
                        }
                    };
                    let transferredNonGlyphDocs = false;
                    let transferredDepsDoc = false;
                    try {
                        const depsBytes = initialShards.get(
                            FONT_DEPS_DOCUMENT_ID
                        );
                        const coreEntries: Array<
                            readonly [string, Uint8Array]
                        > = [[FONT_CORE_DOCUMENT_ID, coreBytes]];
                        if (depsBytes?.byteLength) {
                            coreEntries.push([
                                FONT_DEPS_DOCUMENT_ID,
                                depsBytes
                            ]);
                        }
                        applyUpdates(coreEntries);
                        // Room layout 2 keeps features, the catalog and kerning
                        // in their own rooms; the font is not whole without them.
                        const layoutDocumentIds =
                            documentSet.layoutDocumentIds();
                        const layoutBytes = new Map<string, Uint8Array>();
                        const unfetchedLayoutIds: string[] = [];
                        for (const documentId of layoutDocumentIds) {
                            const prefetched = initialShards.get(documentId);
                            if (prefetched?.byteLength) {
                                layoutBytes.set(documentId, prefetched);
                            } else if (!initialRequestedIds.has(documentId)) {
                                unfetchedLayoutIds.push(documentId);
                            }
                        }
                        const structuralTotal =
                            initialDocumentIds.length +
                            unfetchedLayoutIds.length;
                        if (layoutDocumentIds.length) {
                            if (unfetchedLayoutIds.length) {
                                session.update({
                                    total: structuralTotal,
                                    message: 'Loading font…'
                                });
                                const extraLayoutBytes = noteHydratedLogIds(
                                    await hydrator.hydrateDocumentSet(
                                        token,
                                        roomUrl,
                                        unfetchedLayoutIds,
                                        shardIoOptionsFromSession(session, {
                                            progressOffset: session.completed,
                                            progressTotal: session.total
                                        })
                                    )
                                );
                                for (const [
                                    documentId,
                                    bytes
                                ] of extraLayoutBytes) {
                                    if (bytes?.byteLength) {
                                        layoutBytes.set(documentId, bytes);
                                    }
                                }
                            }
                            const missingLayoutIds = layoutDocumentIds.filter(
                                (documentId) =>
                                    !layoutBytes.get(documentId)?.byteLength
                            );
                            if (missingLayoutIds.length) {
                                const fallbackStates = await mapPool(
                                    missingLayoutIds,
                                    CLOUD_GLYPH_CATCH_UP_CONCURRENCY,
                                    async (documentId) => ({
                                        documentId,
                                        state: await fetchCloudDocumentStateWithLogId(
                                            {
                                                token,
                                                roomUrl,
                                                websiteBaseUrl:
                                                    this._websiteBaseUrl,
                                                assetId,
                                                documentId,
                                                signal: session.signal
                                            }
                                        )
                                    })
                                );
                                for (const {
                                    documentId,
                                    state
                                } of fallbackStates) {
                                    if (state) {
                                        console.warn(
                                            `Cloud: the pack left out layout room ${documentId}; loaded it from its state`
                                        );
                                        layoutBytes.set(
                                            documentId,
                                            state.bytes
                                        );
                                        loadedLogIds.set(
                                            documentId,
                                            state.logId
                                        );
                                    }
                                }
                            }
                            applyUpdates(layoutBytes);
                        }
                        const coreJson = documentSet.assembleFontJson();
                        phaseTimings.coreDecodeMs = nowMs() - coreDecodeT0;
                        coreCatalog =
                            catalogFromCoreJson(coreJson)?.glyphCatalog;
                        const catalogIds = glyphIdsFromCoreJson(coreJson);
                        const urlText = readUrlState().text || '';
                        const useSparse =
                            usedSparseHydration ||
                            shouldAutoSparseHydrate(catalogIds.length);
                        usedSparseHydration = useSparse;
                        // Start hashing the structural shards (core, deps, layout)
                        // concurrently with glyph /pack fetches so checkpointSha256
                        // is already ready when glyphs land.
                        const structuralSha256Promise = Promise.all(
                            [...coreEntries, ...layoutBytes].map(
                                async ([documentId, bytes]) =>
                                    [
                                        documentId,
                                        bytes?.byteLength
                                            ? await sha256Hex(bytes)
                                            : undefined
                                    ] as const
                            )
                        );
                        // Prevent unhandled rejection if glyph fetching throws before
                        // `await structuralSha256Promise` is reached (await still rejects).
                        structuralSha256Promise.catch(() => {});
                        let glyphBytes = new Map<string, Uint8Array>();
                        const preassembledGlyphShards: PredecodedEncodedShard[] =
                            [];
                        const fetchGlyphs = async (
                            documentIds: string[],
                            onBatchReady?: (
                                batchResult: Map<string, Uint8Array>,
                                batchIds: string[],
                                index: number
                            ) => void
                        ) =>
                            noteHydratedLogIds(
                                await hydrator.hydrateDocumentSet(
                                    token,
                                    roomUrl,
                                    documentIds,
                                    {
                                        ...shardIoOptionsFromSession(session, {
                                            progressOffset: session.completed,
                                            progressTotal: session.total
                                        }),
                                        ...(onBatchReady
                                            ? { onBatchReady }
                                            : {})
                                    }
                                )
                            );
                        if (options?.deferGlyphHydration) {
                            // Linked windows take glyph residency from the main
                            // window snapshot. Core still carries the catalog.
                            speculativePrefetch?.abort();
                            usedSparseHydration = false;
                        } else if (!useSparse) {
                            session.update({
                                total: structuralTotal + catalogIds.length,
                                message: 'Loading font…'
                            });
                            const documentIds = catalogIds.map(glyphDocumentId);
                            const catalogDocIdSet = new Set<string>(
                                documentIds
                            );
                            const ingestedDocIds = new Set<string>();
                            let prehydratedLanes = 0;
                            let prehydratedGlyphCount = 0;
                            let prehydrateTotalMs = 0;
                            let prehydrationFailed = false;
                            if (catalogIds.length >= 8 && isRustDocReady()) {
                                try {
                                    prehydratedRustDocHandle =
                                        openRustDoc(coreJson);
                                    prehydratedRustDocToken =
                                        retainRustDocToken(
                                            prehydratedRustDocHandle
                                        );
                                    prehydratedBatchResults = new Map();
                                } catch {
                                    disposePrehydratedRustDoc();
                                    prehydrationFailed = true;
                                }
                            }
                            const ingestGlyphBatch = (
                                batchResult: Map<string, Uint8Array>,
                                explicitLogIds?: Map<string, number | null>
                            ): void => {
                                if (explicitLogIds) {
                                    for (const documentId of batchResult.keys()) {
                                        if (!catalogDocIdSet.has(documentId)) {
                                            continue;
                                        }
                                        if (explicitLogIds.has(documentId)) {
                                            loadedLogIds.set(
                                                documentId,
                                                explicitLogIds.get(
                                                    documentId
                                                ) ?? null
                                            );
                                        }
                                    }
                                } else {
                                    noteHydratedLogIds(batchResult);
                                }
                                const laneGlyphs: Array<{
                                    glyphId: string;
                                    bytes: Uint8Array;
                                }> = [];
                                for (const [documentId, bytes] of batchResult) {
                                    if (
                                        !bytes?.byteLength ||
                                        !catalogDocIdSet.has(documentId) ||
                                        ingestedDocIds.has(documentId)
                                    ) {
                                        continue;
                                    }
                                    ingestedDocIds.add(documentId);
                                    glyphBytes.set(documentId, bytes);
                                    preassembledGlyphShards.push({
                                        documentId,
                                        bytes
                                    });
                                    if (
                                        prehydratedRustDocHandle !== null &&
                                        !prehydrationFailed &&
                                        documentId.startsWith('glyph:')
                                    ) {
                                        laneGlyphs.push({
                                            glyphId: documentId.slice(
                                                'glyph:'.length
                                            ),
                                            bytes
                                        });
                                    }
                                }
                                if (
                                    prehydratedRustDocHandle !== null &&
                                    !prehydrationFailed &&
                                    laneGlyphs.length > 0
                                ) {
                                    try {
                                        const laneT0 =
                                            typeof performance !== 'undefined'
                                                ? performance.now()
                                                : 0;
                                        const results =
                                            hydrateCloudGlyphsBatchInRust(
                                                prehydratedRustDocHandle,
                                                laneGlyphs,
                                                { deferAlign: true }
                                            );
                                        if (
                                            results &&
                                            results.length === laneGlyphs.length
                                        ) {
                                            for (const entry of results) {
                                                prehydratedBatchResults!.set(
                                                    entry.glyphId,
                                                    entry
                                                );
                                            }
                                            prehydratedLanes++;
                                            prehydratedGlyphCount +=
                                                results.length;
                                            if (
                                                typeof performance !==
                                                'undefined'
                                            ) {
                                                prehydrateTotalMs +=
                                                    performance.now() - laneT0;
                                            }
                                        } else {
                                            prehydrationFailed = true;
                                            disposePrehydratedRustDoc();
                                        }
                                    } catch {
                                        prehydrationFailed = true;
                                        disposePrehydratedRustDoc();
                                    }
                                }
                            };
                            const glyphPackT0 = nowMs();
                            let missingIds = documentIds;
                            if (
                                usedPrefetchedToken &&
                                speculativePrefetch?.glyphPackPromise &&
                                !session.signal.aborted
                            ) {
                                const unsubscribeGlyphBatches =
                                    speculativePrefetch.subscribeGlyphBatches?.(
                                        ({ shards, logIds }) => {
                                            if (session.signal.aborted) return;
                                            ingestGlyphBatch(shards, logIds);
                                            if (glyphBytes.size > 0) {
                                                glyphPrefetchedHit = true;
                                            }
                                            session.update({
                                                completed:
                                                    structuralTotal +
                                                    glyphBytes.size,
                                                total:
                                                    structuralTotal +
                                                    documentIds.length
                                            });
                                        }
                                    );
                                try {
                                    const prefetchedGlyphPack =
                                        await speculativePrefetch.glyphPackPromise;
                                    if (
                                        !session.signal.aborted &&
                                        prefetchedGlyphPack &&
                                        prefetchedGlyphPack.shards.size > 0
                                    ) {
                                        ingestGlyphBatch(
                                            prefetchedGlyphPack.shards,
                                            prefetchedGlyphPack.logIds
                                        );
                                        if (glyphBytes.size > 0) {
                                            glyphPrefetchedHit = true;
                                        }
                                        missingIds = documentIds.filter(
                                            (documentId) =>
                                                !glyphBytes.get(documentId)
                                                    ?.byteLength
                                        );
                                        session.update({
                                            completed:
                                                structuralTotal +
                                                (documentIds.length -
                                                    missingIds.length),
                                            total:
                                                structuralTotal +
                                                documentIds.length
                                        });
                                    } else if (
                                        glyphBytes.size > 0 &&
                                        !session.signal.aborted
                                    ) {
                                        missingIds = documentIds.filter(
                                            (documentId) =>
                                                !glyphBytes.get(documentId)
                                                    ?.byteLength
                                        );
                                    }
                                } catch {
                                    // Fall back cleanly to a fresh glyph /pack fetch.
                                    if (
                                        glyphBytes.size > 0 &&
                                        !session.signal.aborted
                                    ) {
                                        missingIds = documentIds.filter(
                                            (documentId) =>
                                                !glyphBytes.get(documentId)
                                                    ?.byteLength
                                        );
                                    }
                                } finally {
                                    unsubscribeGlyphBatches?.();
                                }
                            }
                            if (missingIds.length > 0) {
                                // Overlap per-lane log-id recording, shard-entry
                                // assembly, and RustDoc glyph hydration with
                                // remaining in-flight `/pack` lanes.
                                const fetchedDelta = await fetchGlyphs(
                                    missingIds,
                                    (batchResult) => {
                                        ingestGlyphBatch(batchResult);
                                    }
                                );
                                const uningestedDelta = new Map<
                                    string,
                                    Uint8Array
                                >();
                                for (const [
                                    documentId,
                                    bytes
                                ] of fetchedDelta) {
                                    if (
                                        bytes?.byteLength &&
                                        catalogDocIdSet.has(documentId) &&
                                        !ingestedDocIds.has(documentId)
                                    ) {
                                        uningestedDelta.set(documentId, bytes);
                                    }
                                }
                                if (uningestedDelta.size > 0) {
                                    ingestGlyphBatch(uningestedDelta);
                                }
                            }
                            phaseTimings.glyphPackWallMs =
                                nowMs() - glyphPackT0;
                            phaseTimings.rustStreamCpuMs = prehydrateTotalMs;
                            const missingPublished = documentIds.filter(
                                (documentId) =>
                                    !glyphBytes.get(documentId)?.byteLength
                            );
                            if (missingPublished.length) {
                                throw new Error(
                                    `Published glyph shards not found: ${missingPublished.join(', ')}`
                                );
                            }
                            if (
                                prehydratedRustDocHandle !== null &&
                                prehydratedGlyphCount > 0
                            ) {
                                alignRustDocGlyphsToGlyphOrder(
                                    prehydratedRustDocHandle
                                );
                            }
                            if (
                                prehydratedRustDocHandle !== null &&
                                prehydratedGlyphCount > 0 &&
                                typeof window !== 'undefined'
                            ) {
                                globalThis.console.log(
                                    `[WASM] streamed ${prehydratedGlyphCount} glyphs across ${prehydratedLanes} /pack chunks into RustDoc in ${prehydrateTotalMs.toFixed(1)}ms`
                                );
                            }
                            // Full open skips decoding all glyph shards into
                            // the throwaway CloudDocumentSet: bridge.applyDocumentSetState
                            // adopts the pre-hydrated RustDoc (or decodes once if fallback).
                        } else {
                            speculativePrefetch?.abort();
                            const glyphPackT0 = nowMs();
                            const { seedIds, layoutIds } =
                                resolveHydrationSeeds({
                                    fontJson: coreJson,
                                    text: urlText || 'Hamburgevons'
                                });
                            session.update({
                                total: structuralTotal + seedIds.length,
                                message: 'Loading font…'
                            });
                            if (seedIds.length) {
                                const hydrateResult =
                                    await hydrateSparseGlyphsToFixedPoint({
                                        documentSet,
                                        coreJson,
                                        catalogIds,
                                        seedIds,
                                        layoutIds,
                                        previousWorkingIds: [],
                                        catalog:
                                            catalogEntriesFromCoreJson(
                                                coreJson
                                            ),
                                        requireFetchedGlyphs: true,
                                        fetchGlyphs
                                    });
                                glyphBytes = hydrateResult.glyphBytes;
                                sparseWorkingGlyphIds =
                                    hydrateResult.workingIds;
                                hydratedSparsePreviewOnly =
                                    hydrateResult.previewOnly === true;
                                if (urlText) {
                                    hydratedUrlText = urlText;
                                }
                                if (glyphBytes.size >= 8 && isRustDocReady()) {
                                    try {
                                        const sparseEntries: Array<{
                                            glyphId: string;
                                            bytes: Uint8Array;
                                        }> = [];
                                        for (const [
                                            documentId,
                                            bytes
                                        ] of glyphBytes) {
                                            if (
                                                bytes?.byteLength &&
                                                documentId.startsWith('glyph:')
                                            ) {
                                                sparseEntries.push({
                                                    glyphId: documentId.slice(
                                                        'glyph:'.length
                                                    ),
                                                    bytes
                                                });
                                            }
                                        }
                                        if (sparseEntries.length >= 8) {
                                            prehydratedRustDocHandle =
                                                openRustDoc(coreJson);
                                            prehydratedRustDocToken =
                                                retainRustDocToken(
                                                    prehydratedRustDocHandle
                                                );
                                            const results =
                                                hydrateCloudGlyphsBatchInRust(
                                                    prehydratedRustDocHandle,
                                                    sparseEntries
                                                );
                                            if (
                                                results &&
                                                results.length ===
                                                    sparseEntries.length
                                            ) {
                                                prehydratedBatchResults =
                                                    new Map();
                                                for (const entry of results) {
                                                    prehydratedBatchResults.set(
                                                        entry.glyphId,
                                                        entry
                                                    );
                                                }
                                            } else {
                                                disposePrehydratedRustDoc();
                                            }
                                        }
                                    } catch {
                                        disposePrehydratedRustDoc();
                                    }
                                }
                            }
                            phaseTimings.glyphPackWallMs =
                                nowMs() - glyphPackT0;
                        }
                        // Full opens that streamed `/pack` lanes directly into
                        // RustDoc hand over its root view; sparse/fallback opens
                        // pass `coreJson` so `bridge.applyDocumentSetState`
                        // decodes once directly into RustDoc.
                        hydratedFontJson =
                            prehydratedRustDocHandle !== null
                                ? createRustDocRootView<
                                      Record<string, unknown>
                                  >(prehydratedRustDocHandle)
                                : coreJson;
                        const structuralSha256ById = new Map<
                            string,
                            string | undefined
                        >(await structuralSha256Promise);
                        const toShards = (
                            entries: Iterable<readonly [string, Uint8Array]>,
                            requireNonEmpty = false,
                            docForId?: (id: string) => Y.Doc | undefined
                        ): PredecodedEncodedShard[] =>
                            [...entries]
                                .filter(
                                    ([, bytes]) =>
                                        !requireNonEmpty || bytes?.byteLength
                                )
                                .map(([documentId, bytes]) => {
                                    const predecodedDoc =
                                        docForId?.(documentId);
                                    const checkpointSha256 =
                                        structuralSha256ById.get(documentId);
                                    return {
                                        documentId,
                                        bytes,
                                        ...(predecodedDoc
                                            ? { predecodedDoc }
                                            : {}),
                                        ...(checkpointSha256
                                            ? { checkpointSha256 }
                                            : {})
                                    };
                                });
                        transferredDepsDoc = Boolean(depsBytes?.byteLength);
                        hydratedShards = [
                            ...toShards(coreEntries, false, (id) =>
                                id === FONT_CORE_DOCUMENT_ID
                                    ? documentSet.coreDoc
                                    : id === FONT_DEPS_DOCUMENT_ID &&
                                        transferredDepsDoc
                                      ? documentSet.depsDoc
                                      : undefined
                            ),
                            ...toShards(layoutBytes, true, (id) =>
                                documentSet.layoutDocs.get(id)
                            ),
                            ...(preassembledGlyphShards.length ===
                                glyphBytes.size &&
                            preassembledGlyphShards.length > 0
                                ? preassembledGlyphShards
                                : toShards(glyphBytes))
                        ];
                        transferredNonGlyphDocs = true;
                    } finally {
                        if (transferredNonGlyphDocs) {
                            if (!transferredDepsDoc) {
                                documentSet.depsDoc.destroy();
                            }
                            for (const doc of documentSet.glyphDocs.values()) {
                                doc.destroy();
                            }
                            documentSet.glyphDocs.clear();
                            documentSet.layoutDocs.clear();
                        } else {
                            documentSet.destroy();
                            disposePrehydratedRustDoc();
                        }
                        hydrator.disconnect();
                    }
                    if (isSuperseded()) {
                        disposePrehydratedRustDoc();
                        destroyPredecodedShardDocs(hydratedShards);
                        return;
                    }

                    // Fail closed: HTTP hydrate either produced shards or threw. Never
                    // fall back to an unbounded full-room WebSocket bootstrap.
                    const openedShards = (hydratedShards ||
                        []) as PredecodedEncodedShard[];
                    // Fill in any remaining non-glyph shard hashes (already
                    // computed concurrently with glyph /pack fetches above).
                    await Promise.all(
                        openedShards.map(async (shard) => {
                            if (
                                !shard.checkpointSha256 &&
                                shard.bytes?.byteLength &&
                                !shard.documentId.startsWith('glyph:')
                            ) {
                                shard.checkpointSha256 = await sha256Hex(
                                    shard.bytes
                                );
                            }
                        })
                    );
                    if (isSuperseded()) {
                        disposePrehydratedRustDoc();
                        destroyPredecodedShardDocs(openedShards);
                        return;
                    }
                    try {
                        if (!(await ensureAuthenticatedUser())) {
                            disposePrehydratedRustDoc();
                            destroyPredecodedShardDocs(openedShards);
                            return;
                        }
                    } catch (error) {
                        disposePrehydratedRustDoc();
                        destroyPredecodedShardDocs(openedShards);
                        throw error;
                    }
                    if (openedShards.length > 0 && hydratedFontJson) {
                        session.update({
                            message: 'Opening font…',
                            completed: session.total,
                            total: session.total
                        });
                        const validateT0 = nowMs();
                        try {
                            validateCloudExportForFontOpen(hydratedFontJson);
                            // The font on screen is replaced from here on:
                            // Cancel can’t bring it back (CT-48).
                            session.commit();
                        } catch (error) {
                            disposePrehydratedRustDoc();
                            destroyPredecodedShardDocs(openedShards);
                            throw error;
                        }
                        phaseTimings.validateMs = nowMs() - validateT0;

                        this._disconnectCurrent({ preserveOpeningState: true });
                        syncGenerationRef();
                        void this._fetchAssetLimits(assetId);
                        if (hydratedSparsePreviewOnly) {
                            this._sparsePreviewOnly = true;
                        }

                        const pendingPrehydratedGlyphs =
                            prehydratedRustDocHandle !== null &&
                            prehydratedBatchResults
                                ? {
                                      docHandle: prehydratedRustDocHandle,
                                      resultsByGlyphId: prehydratedBatchResults,
                                      ...(coreCatalog
                                          ? { catalog: coreCatalog }
                                          : {})
                                  }
                                : undefined;
                        const bootstrapPayload: CloudBridgeBootstrapPayload = {
                            documents: openedShards,
                            ...(pendingPrehydratedGlyphs
                                ? {
                                      prehydratedGlyphs:
                                          pendingPrehydratedGlyphs
                                  }
                                : {}),
                            skipRebindMerge: true,
                            ...(usedSparseHydration
                                ? {
                                      sparseSession: {
                                          workingGlyphIds: sparseWorkingGlyphIds
                                      }
                                  }
                                : {})
                        };
                        setPendingCloudBridgeBootstrap(bootstrapPayload);

                        this._activeAssetId = assetId;
                        const clearPendingBootstrapGlobals = (): void => {
                            destroyPredecodedShardDocs(openedShards);
                            const currentPending =
                                getPendingCloudBridgeBootstrap();
                            if (
                                pendingPrehydratedGlyphs &&
                                currentPending?.prehydratedGlyphs ===
                                    pendingPrehydratedGlyphs
                            ) {
                                const liveFontHandle =
                                    window.fontManager?.currentFont?.fontModel
                                        ?.docHandle;
                                if (
                                    liveFontHandle !==
                                    pendingPrehydratedGlyphs.docHandle
                                ) {
                                    disposePrehydratedRustDoc();
                                }
                            }
                            clearPendingCloudBridgeBootstrap(bootstrapPayload);
                        };
                        const bridgeReadyPromise = new Promise<void>(
                            (resolve, reject) => {
                                let modelReadySeen = false;
                                let cancelledByDisconnect = false;
                                const clearCancelHook = (): void => {
                                    if (
                                        this._cancelPendingBootstrap ===
                                        cancelBootstrap
                                    ) {
                                        this._cancelPendingBootstrap = null;
                                    }
                                };
                                const detachBootstrapListener = (): void => {
                                    window.clearTimeout(timeoutId);
                                    window.removeEventListener(
                                        'fontModelReady',
                                        onFontModelReady
                                    );
                                    clearCancelHook();
                                };
                                const cancelBootstrap = (): void => {
                                    if (
                                        cancelledByDisconnect ||
                                        modelReadySeen
                                    ) {
                                        return;
                                    }
                                    cancelledByDisconnect = true;
                                    detachBootstrapListener();
                                    clearPendingBootstrapGlobals();
                                    resolve();
                                };
                                const disconnectOnBootstrapFailure =
                                    (): void => {
                                        if (
                                            options?.awaitLiveBridge !== false
                                        ) {
                                            this._disconnectCurrent({
                                                preserveOpeningState: true
                                            });
                                            syncGenerationRef();
                                        } else {
                                            this._disconnectCurrent();
                                        }
                                    };
                                const timeoutId = window.setTimeout(() => {
                                    if (cancelledByDisconnect) {
                                        return;
                                    }
                                    detachBootstrapListener();
                                    if (
                                        !modelReadySeen &&
                                        this._activeAssetId === assetId &&
                                        !isSuperseded()
                                    ) {
                                        clearPendingBootstrapGlobals();
                                        disconnectOnBootstrapFailure();
                                    }
                                    reject(
                                        new Error(
                                            'cloud bridge bootstrap timed out'
                                        )
                                    );
                                }, 30_000);

                                const onFontModelReady = async (
                                    event: Event
                                ) => {
                                    if (cancelledByDisconnect) {
                                        return;
                                    }
                                    modelReadySeen = true;
                                    prehydratedHandleHandedOff = true;
                                    prehydratedRustDocToken = null;
                                    detachBootstrapListener();
                                    if (
                                        this._activeAssetId !== assetId ||
                                        isSuperseded()
                                    ) {
                                        clearPendingBootstrapGlobals();
                                        resolve();
                                        return;
                                    }
                                    // The bridge could not load the room's documents; it
                                    // is gone, and so is this open's session state. The
                                    // open fails with why.
                                    const bridgeError = (
                                        event as CustomEvent<
                                            FontModelReadyDetail | undefined
                                        >
                                    ).detail?.bridgeError;
                                    if (bridgeError) {
                                        clearPendingBootstrapGlobals();
                                        disconnectOnBootstrapFailure();
                                        reject(bridgeError);
                                        return;
                                    }
                                    try {
                                        const liveBridge =
                                            window.patchSyncEngine;
                                        if (!liveBridge) {
                                            throw new Error(
                                                'cloud bridge bootstrap missing live bridge'
                                            );
                                        }
                                        if (!options?.deferGlyphHydration) {
                                            const hydratedLiveJson =
                                                window.fontManager?.currentFont
                                                    ?.babelfontData;
                                            const alreadyValidatedPrehydrated =
                                                Boolean(
                                                    pendingPrehydratedGlyphs &&
                                                    hydratedLiveJson &&
                                                    getRustDocHandle(
                                                        hydratedLiveJson
                                                    ) ===
                                                        pendingPrehydratedGlyphs.docHandle
                                                );
                                            if (
                                                hydratedLiveJson &&
                                                !alreadyValidatedPrehydrated
                                            ) {
                                                const vT0 = nowMs();
                                                validateCloudExportForFontOpen(
                                                    hydratedLiveJson
                                                );
                                                phaseTimings.validateMs +=
                                                    nowMs() - vT0;
                                            }
                                        }
                                        if (
                                            window.windowRole?.isLinkedWindow()
                                        ) {
                                            clearPendingBootstrapGlobals();
                                            resolve();
                                            return;
                                        }
                                        // A viewer's new font refuses local edits from
                                        // now on, not only once the session attaches after
                                        // the token fetch below (the open's token cached
                                        // the role).
                                        this._readOnlyEngine = liveBridge;
                                        this._syncEngineReadOnly();
                                        // The bridge was built from these states: later
                                        // catch-ups (each reconnect) ask only for rows after
                                        // them instead of every room's whole log.
                                        rememberLoadedDocumentLogCursors(
                                            liveBridge,
                                            openedShards.map(
                                                (shard) =>
                                                    [
                                                        shard.documentId,
                                                        loadedLogIds.get(
                                                            shard.documentId
                                                        ) ?? null
                                                    ] as const
                                            ),
                                            'open-hydrate'
                                        );
                                        session.update({
                                            message: 'Connecting…',
                                            completed: session.total,
                                            total: session.total
                                        });
                                        const liveTokenResponse =
                                            canReuseRoomToken(token)
                                                ? { token, roomUrl }
                                                : await this._fetchRoomToken(
                                                      assetId
                                                  );
                                        if (
                                            this._activeAssetId !== assetId ||
                                            isSuperseded()
                                        ) {
                                            clearPendingBootstrapGlobals();
                                            resolve();
                                            return;
                                        }
                                        await this._attachLiveSession({
                                            assetId,
                                            token: liveTokenResponse.token,
                                            roomUrl: liveTokenResponse.roomUrl,
                                            bridge: liveBridge,
                                            bootstrapMode: 'skip',
                                            ...(hydratedUrlText
                                                ? { hydratedUrlText }
                                                : {})
                                        });
                                        // Reconcile glyph rooms deleted in an earlier session.
                                        this.syncCatalogGlyphCount();
                                        resolve();
                                    } catch (error) {
                                        if (
                                            this._activeAssetId === assetId &&
                                            !isSuperseded()
                                        ) {
                                            clearPendingBootstrapGlobals();
                                            disconnectOnBootstrapFailure();
                                        }
                                        reject(
                                            error instanceof Error
                                                ? error
                                                : new Error(String(error))
                                        );
                                    }
                                };

                                this._cancelPendingBootstrap = cancelBootstrap;
                                window.addEventListener(
                                    'fontModelReady',
                                    onFontModelReady
                                );
                            }
                        );

                        if (typeof window !== 'undefined') {
                            globalThis.console.log(
                                `[CloudOpenPhases] ${JSON.stringify({
                                    authMs: Math.round(phaseTimings.authMs),
                                    roomTokenMs: Math.round(
                                        phaseTimings.roomTokenMs
                                    ),
                                    structuralPackMs: Math.round(
                                        phaseTimings.structuralPackMs
                                    ),
                                    structuralPrefetchMs:
                                        phaseTimings.structuralPrefetchMs !==
                                        null
                                            ? Math.round(
                                                  phaseTimings.structuralPrefetchMs
                                              )
                                            : null,
                                    coreDecodeMs: Math.round(
                                        phaseTimings.coreDecodeMs
                                    ),
                                    glyphPackWallMs: Math.round(
                                        phaseTimings.glyphPackWallMs
                                    ),
                                    rustStreamCpuMs: Math.round(
                                        phaseTimings.rustStreamCpuMs
                                    ),
                                    validateMs: Math.round(
                                        phaseTimings.validateMs
                                    ),
                                    prefetched: prefetchedHit,
                                    glyphPrefetched: glyphPrefetchedHit
                                })}`
                            );
                        }
                        const bridgeT0 = nowMs();
                        window.dispatchEvent(
                            new CustomEvent('fontLoaded', {
                                detail: {
                                    path: `cloud://${assetId}`,
                                    babelfontData: hydratedFontJson,
                                    sourcePlugin: this,
                                    fileHandle: undefined,
                                    directoryHandle: undefined
                                }
                            })
                        );

                        if (options?.awaitLiveBridge === false) {
                            void bridgeReadyPromise.catch((error) => {
                                this._handleBackgroundBridgeBootstrapFailure(
                                    assetId,
                                    error
                                );
                            });
                            openedFromShards = true;
                            return;
                        }

                        await bridgeReadyPromise;
                        phaseTimings.bridgeMs = nowMs() - bridgeT0;
                        openedFromShards = true;
                        return;
                    }
                }
            });
        } catch (error) {
            speculativePrefetch?.abort();
            disposePrehydratedRustDoc();
            throw error instanceof Error ? error : new Error(String(error));
        } finally {
            hydrator.disconnect();
        }
        if (isSuperseded() || openedFromShards) {
            return;
        }

        throw new Error(
            `Cloud asset ${assetId} has no published core/deps snapshot`
        );
    },

    // ── Saving a font to the cloud ───────────────────────────────

    /**
     * Mark the currently open local font as the just-created cloud asset.
     * Save As now seeds the room with the live bridge directly, so this runs
     * only after the owner is already attached to the new room.
     */
    _finalizeCurrentFontAsSavedCloudAsset(
        this: CloudPluginOpenHost,
        assetId: string
    ): void {
        const currentFont = window.fontManager?.currentFont;
        if (!currentFont) {
            return;
        }

        // Use the bare assetId as the path so createFileUri produces
        // cloud:///assetId (no double-slash from a leading slash).
        currentFont.path = assetId;
        currentFont.sourcePlugin =
            this as unknown as typeof currentFont.sourcePlugin;
        currentFont.fileHandle = undefined;
        currentFont.directoryHandle = undefined;
        currentFont.needsRecompile = false;
        // The rooms hold the font, and edits made since the upload are sent.
        currentFont.documentState.matchSource();

        const fileUri = `cloud://${assetId}`;
        if (window.stateManager) {
            window.stateManager.editor_file = fileUri;
        }

        void window.fontManager?.updateFontDisplay?.();
        void window.fontManager?.updateDirtyIndicator?.();
        window.saveButton?.updateButtonState?.();
    }
};
