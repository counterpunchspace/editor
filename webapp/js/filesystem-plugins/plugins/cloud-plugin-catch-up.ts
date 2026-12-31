/**
 * CloudPlugin glyph catch-up from core revision map / committed changes.
 */
import type {
    CommittedChangeListener,
    GlyphRevisionSyncWatermark,
    PatchSyncEngine
} from '../../patch-sync-engine';
import { getPathSegments, type ChangeLogEntry } from '../../change-log';
import type { CloudLiveSession } from '../../cloud-live-session';
import type { CloudConnectionStatus } from '../../cloud-adapter-support';

type CommittedChangeContext = Parameters<CommittedChangeListener>[1];
import {
    CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT,
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY,
    glyphDocumentId,
    glyphIdFromDocumentId,
    glyphIdsFromCatalogEntries,
    glyphIdsFromRevisionEntries
} from '../cloud-document-set';
import { layoutDocumentKind } from '../cloud-room-layout';
import {
    activeEditorGlyphNames,
    catchUpBatchOutcome,
    liveGlyphDocumentIdsFromSubset,
    textRunBufferGlyphNames
} from '../../cloud-live-session';
import { isCollabTraceOn, recordCollabTrace } from '../../collab-trace';
import {
    buildGlyphRevisionTokenMap,
    collectStaleResidentGlyphIds,
    createMicrotaskRevisionLookup,
    isTerminalDocumentError,
    loadedDocumentLogCursor
} from '../../cloud-adapter-support';
import { Logger } from '../../logger';

const console = new Logger('CloudPlugin');

const revisionLookupsByBridge = new WeakMap<
    PatchSyncEngine,
    (glyphId: string) => string | undefined
>();

function lookupGlyphRevisionToken(
    bridge: PatchSyncEngine,
    glyphId: string
): string | undefined {
    let lookup = revisionLookupsByBridge.get(bridge);
    if (!lookup) {
        lookup = createMicrotaskRevisionLookup(bridge);
        revisionLookupsByBridge.set(bridge, lookup);
    }
    return lookup(glyphId);
}

function hasCoreGlyphTopologyEntry(entries: unknown): boolean {
    if (!Array.isArray(entries)) {
        return false;
    }
    for (const entry of entries) {
        const raw = (entry as { path?: string | Array<string | number> | null })
            ?.path;
        const head = Array.isArray(raw)
            ? String(raw[0] ?? '')
            : typeof raw === 'string'
              ? (getPathSegments(raw.replace(/^\./, ''))[0] ?? '')
              : '';
        if (
            head === 'glyphCatalog' ||
            head === 'glyphOrder' ||
            head === 'glyphRevisions'
        ) {
            return true;
        }
    }
    return false;
}

const MAX_CATCH_UP_RETRIES = 8;

/**
 * Explicit per-document glyph catch-up lifecycle state (keyed by `documentId`).
 * Terminal documents cannot simultaneously be in-flight or queued for retry.
 */
export type GlyphCatchUpState =
    | {
          kind: 'in-flight';
          session: CloudLiveSession;
          rerunAfter: boolean;
          attempts: number;
          forceBody: boolean;
      }
    | {
          kind: 'pending-retry';
          attempts: number;
          forceBody: boolean;
          queuedForRetry: boolean;
      }
    | {
          kind: 'terminal';
          error: Error;
      };

type ActiveGlyphCatchUpState = Exclude<GlyphCatchUpState, { kind: 'terminal' }>;

function pruneIdleCatchUpState(
    states: Map<string, GlyphCatchUpState>,
    documentId: string,
    state: ActiveGlyphCatchUpState
): void {
    if (
        state.kind === 'pending-retry' &&
        state.attempts === 0 &&
        !state.forceBody &&
        !state.queuedForRetry
    ) {
        states.delete(documentId);
    }
}

function getOrCreateActiveCatchUpState(
    states: Map<string, GlyphCatchUpState>,
    documentId: string
): ActiveGlyphCatchUpState | null {
    const existing = states.get(documentId);
    if (existing?.kind === 'terminal') {
        return null;
    }
    if (existing) {
        return existing;
    }
    const created: ActiveGlyphCatchUpState = {
        kind: 'pending-retry',
        attempts: 0,
        forceBody: false,
        queuedForRetry: false
    };
    states.set(documentId, created);
    return created;
}

function activeCatchUpState(
    states: Map<string, GlyphCatchUpState> | undefined,
    documentId: string
): ActiveGlyphCatchUpState | null {
    const state = states?.get(documentId);
    return state && state.kind !== 'terminal' ? state : null;
}

function finishCatchUpInFlight(
    states: Map<string, GlyphCatchUpState>,
    documentId: string
): boolean {
    const state = states.get(documentId);
    if (state?.kind !== 'in-flight') {
        return false;
    }
    const rerun = state.rerunAfter;
    const next: ActiveGlyphCatchUpState = {
        kind: 'pending-retry',
        attempts: state.attempts,
        forceBody: state.forceBody,
        queuedForRetry: false
    };
    states.set(documentId, next);
    pruneIdleCatchUpState(states, documentId, next);
    return rerun;
}

function clearCatchUpAttemptsAndForceBody(
    states: Map<string, GlyphCatchUpState> | undefined,
    documentId: string
): void {
    const state = activeCatchUpState(states, documentId);
    if (!states || !state) {
        return;
    }
    state.attempts = 0;
    state.forceBody = false;
    pruneIdleCatchUpState(states, documentId, state);
}

type CatchUpTarget = {
    documentId: string;
    expectedRevision?: string;
    forceBody?: boolean;
};

/**
 * The revisions known when a catch-up of a glyph no revision named began.
 * One that arrives while it runs may not be in the room’s answer.
 */
const revisionsKnownAtStart = new WeakMap<
    CatchUpTarget,
    GlyphRevisionSyncWatermark
>();

function settleTarget(
    host: CloudPluginCatchUpHost,
    bridge: PatchSyncEngine,
    target: CatchUpTarget,
    options?: { applied?: boolean }
): void {
    const glyphId = target.documentId.slice('glyph:'.length);
    if (options) {
        bridge.noteGlyphRevisionFetched?.(
            glyphId,
            target.expectedRevision,
            options
        );
    } else if (
        !target.expectedRevision &&
        typeof bridge.captureGlyphRevisionSyncWatermark === 'function'
    ) {
        // Only what was known at the start is noted as fetched. A revision
        // still held for its commit’s other glyphs would never be fetched.
        const watermark = revisionsKnownAtStart.get(target) ?? {
            awaiting: [],
            held: []
        };
        const held = bridge
            .captureGlyphRevisionSyncWatermark(glyphId)
            .held.filter((revision) => !watermark.held.includes(revision));
        if (held.length)
            traceCatchUpGlyphs(
                'catch-up-before-held-revision',
                bridge,
                [glyphId],
                {
                    document: target.documentId,
                    held
                }
            );
        bridge.noteGlyphRevisionFetched?.(glyphId, undefined, { watermark });
    } else {
        bridge.noteGlyphRevisionFetched?.(glyphId, target.expectedRevision);
    }
    const state = host._glyphCatchUpStates?.get(target.documentId);
    if (state?.kind === 'pending-retry' && state.queuedForRetry) {
        state.queuedForRetry = false;
        bridge.noteGlyphCatchUpPending?.(target.documentId, false);
    }
    clearCatchUpAttemptsAndForceBody(
        host._glyphCatchUpStates,
        target.documentId
    );
}

function traceCatchUpGlyphs(
    event: string,
    bridge: PatchSyncEngine,
    glyphIds: string[],
    payload: Record<string, unknown>
): void {
    recordCollabTrace(
        event,
        glyphIds
            .map((id) => bridge.glyphNameForId?.(id))
            .filter((name): name is string => Boolean(name)),
        payload
    );
}

export interface CloudPluginCatchUpHost {
    _liveSession: CloudLiveSession | null;
    _activeAssetId: string | null;
    _activeAssetSizeBridge: PatchSyncEngine | null;
    _seenGlyphRevisions: Map<string, string>;
    _glyphRevisionSnapshotReady: boolean;
    _glyphCatchUpStates: Map<string, GlyphCatchUpState>;
    _glyphCatchUpRetryTimer: number | null;
    _catchUpFromCoreRevisionMap(extraUnloadedIds?: string[]): void;
    _editingSubsetGlyphIdsForCatchUp(bridge: PatchSyncEngine): string[];
    _staleGlyphIdsForCatchUp(
        bridge: PatchSyncEngine,
        prefetchedTokens?: Array<{ glyphId?: string; revision?: string }>
    ): string[];
    _glyphIdEligibleForCatchUp(
        bridge: PatchSyncEngine,
        glyphId: string,
        subsetIds: ReadonlySet<string> | string[]
    ): boolean;
    _enqueueGlyphCatchUp(
        glyphIds?: string[],
        options?: { includeUnloaded?: boolean },
        prefetchedTokenByGlyphId?: ReadonlyMap<string, string>
    ): void;
    _updateConnectionStatus?(
        assetId: string,
        status: CloudConnectionStatus,
        detail?: string
    ): void;
    _scheduleResidentClosureHydration(): void;
    _scheduleGlyphCatchUpRetry(glyphIds: string[]): void;
}

export const cloudPluginCatchUpMethods = {
    _syncGlyphCatchUpFromCommittedChange(
        this: CloudPluginCatchUpHost,
        entries: ChangeLogEntry[],
        context: CommittedChangeContext
    ): void {
        if (context.origin !== 'remote') {
            return;
        }
        const isCatalogDoc =
            typeof context.documentId === 'string' &&
            layoutDocumentKind(context.documentId) === 'catalog';
        if (
            typeof context.documentId === 'string' &&
            context.documentId.startsWith('glyph:')
        ) {
            if (
                this._liveSession?.hasSyncedLiveDocument?.(context.documentId)
            ) {
                const bridge = this._activeAssetSizeBridge;
                const glyphId = glyphIdFromDocumentId(context.documentId);
                if (bridge && glyphId) {
                    const expectedRevision =
                        this._seenGlyphRevisions?.get(glyphId) ||
                        lookupGlyphRevisionToken(bridge, glyphId);
                    if (expectedRevision) {
                        const docRevision = bridge
                            .getDocumentInstance?.(context.documentId)
                            ?.getMap?.(GLYPH_SYNC_MAP_KEY)
                            ?.get?.(GLYPH_SYNC_REVISION_KEY);
                        if (
                            bridge.glyphHasCatchUpRevision?.(
                                context.documentId,
                                expectedRevision
                            ) === true ||
                            docRevision === expectedRevision
                        ) {
                            settleTarget(this, bridge, {
                                documentId: context.documentId,
                                expectedRevision
                            });
                        }
                    }
                }
            }
            return;
        }
        if (
            context.documentId &&
            context.documentId !== FONT_CORE_DOCUMENT_ID &&
            context.documentId !== FONT_DEPS_DOCUMENT_ID &&
            !isCatalogDoc
        ) {
            return;
        }
        let glyphIds = [
            ...new Set([
                ...glyphIdsFromRevisionEntries(entries),
                ...glyphIdsFromCatalogEntries(entries)
            ])
        ];
        let prefetchedTokens: Map<string, string> | undefined;
        if (isCatalogDoc && glyphIds.length) {
            // A layout-2 catalog entry can arrive before its glyph's revision
            // feed on a new add; wait for the revision feed so the glyph is
            // fetched once instead of twice. Only catch up here when a known
            // revision already arrived (e.g. while the glyph was tombstoned).
            const seen = this._seenGlyphRevisions;
            glyphIds = glyphIds.filter((glyphId) => {
                if (seen?.has(glyphId)) {
                    return true;
                }
                if (!prefetchedTokens) {
                    prefetchedTokens = buildGlyphRevisionTokenMap(
                        this._activeAssetSizeBridge
                    );
                }
                return prefetchedTokens.has(glyphId);
            });
        }
        const isCoreChange =
            !context.documentId || context.documentId === FONT_CORE_DOCUMENT_ID;
        if (isCoreChange) {
            if (
                this._glyphRevisionSnapshotReady &&
                Array.isArray(entries) &&
                entries.length > 0 &&
                glyphIds.length === 0 &&
                !hasCoreGlyphTopologyEntry(entries)
            ) {
                return;
            }
            this._catchUpFromCoreRevisionMap(glyphIds);
            return;
        }
        if (!glyphIds.length) {
            return;
        }
        // Full sessions fetch unloaded catalog glyphs and materialize them;
        // sparse sessions leave unhydrated glyphs as catalog tiles until
        // explicitly hydrated (CT-206).
        this._enqueueGlyphCatchUp(
            glyphIds,
            {
                includeUnloaded:
                    this._activeAssetSizeBridge?.hasSparseWorkingSet?.() !==
                    true
            },
            prefetchedTokens
        );
    },

    _catchUpFromCoreRevisionMap(
        this: CloudPluginCatchUpHost,
        extraUnloadedIds: string[] = []
    ): void {
        const bridge = this._activeAssetSizeBridge;
        if (!bridge) {
            return;
        }
        const tokens = bridge.listGlyphRevisionTokens?.() ?? [];
        const next = buildGlyphRevisionTokenMap(bridge, tokens);
        const previous = this._seenGlyphRevisions;
        const snapshotReady = this._glyphRevisionSnapshotReady;
        const changed: string[] = [];
        if (snapshotReady) {
            for (const [glyphId, revision] of next) {
                if (previous.get(glyphId) !== revision) {
                    changed.push(glyphId);
                }
            }
        }
        this._glyphRevisionSnapshotReady = true;
        this._seenGlyphRevisions = next;
        const subsetIds = this._editingSubsetGlyphIdsForCatchUp(bridge);
        const subsetIdSet = new Set(subsetIds);
        const staleIds =
            cloudPluginCatchUpMethods._staleGlyphIdsForCatchUp.call(
                this,
                bridge,
                tokens,
                subsetIdSet,
                next
            );
        const rawMissingCatalogIds =
            cloudPluginCatchUpMethods._missingCatalogGlyphIds.call(
                this,
                bridge
            );
        // Match the layout-2 `isCatalogDoc` guard above: during a live
        // `glyph-add`, `catalog:N` and `font-core` (`glyphOrder`) can both
        // arrive before the glyph's HTTP POST and revision feed land. Wait
        // for the revision feed instead of issuing a premature 404 GET /live.
        const missingCatalogIds =
            snapshotReady && bridge.roomLayout
                ? rawMissingCatalogIds.filter(
                      (glyphId) => next.has(glyphId) || previous.has(glyphId)
                  )
                : rawMissingCatalogIds;
        const toCatchUp = [
            ...new Set([
                ...extraUnloadedIds,
                ...changed,
                ...subsetIds,
                ...staleIds,
                ...missingCatalogIds
            ])
        ];
        if (toCatchUp.length) {
            this._enqueueGlyphCatchUp(
                toCatchUp,
                { includeUnloaded: bridge.hasSparseWorkingSet?.() !== true },
                next
            );
        }
    },

    _missingCatalogGlyphIds(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine | null
    ): string[] {
        if (
            !bridge ||
            bridge.hasSparseWorkingSet?.() ||
            window.windowRole?.isLinkedWindow?.() ||
            typeof bridge.listLiveCatalogGlyphIds !== 'function' ||
            typeof bridge.hasResidentGlyphDocument !== 'function'
        ) {
            return [];
        }
        return bridge
            .listLiveCatalogGlyphIds()
            .filter(
                (glyphId) =>
                    !bridge.hasResidentGlyphDocument(glyphDocumentId(glyphId))
            );
    },

    /**
     * A full (non-sparse) window must hold every live catalog glyph. Glyphs
     * the HTTP hydrate missed arrive only as catalog entries in the live
     * catch-up, which can land before the committed-change listeners exist.
     */
    _catchUpMissingCatalogGlyphs(this: CloudPluginCatchUpHost): void {
        const missing = cloudPluginCatchUpMethods._missingCatalogGlyphIds.call(
            this,
            this._activeAssetSizeBridge
        );
        if (missing.length) {
            this._enqueueGlyphCatchUp(missing, { includeUnloaded: true });
        }
    },

    /**
     * HTTP catch-up is for the live editing glyphs, not overview residency
     * or the compile snapshot. Sparse working-set IDs and
     * deriveSubsetGlyphsFromText(compile text) close layout/components
     * across most of a Fustat catalog and fan GET /live after reconnect.
     */
    _editingSubsetGlyphIdsForCatchUp(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine
    ): string[] {
        const fontManager = window.fontManager;
        const names = [
            ...activeEditorGlyphNames(fontManager),
            ...textRunBufferGlyphNames()
        ];
        return liveGlyphDocumentIdsFromSubset(bridge, names)
            .filter((documentId) => documentId.startsWith('glyph:'))
            .map((documentId) => documentId.slice('glyph:'.length));
    },

    _staleGlyphIdsForCatchUp(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        prefetchedTokens?: Array<{ glyphId?: string; revision?: string }>,
        eligibleSubsetIds?: ReadonlySet<string>,
        prefetchedTokenMap?: ReadonlyMap<string, string>
    ): string[] {
        return collectStaleResidentGlyphIds(bridge, {
            prefetchedTokens,
            prefetchedTokenMap,
            eligibleSubsetIds,
            residentOnly: !!eligibleSubsetIds
        });
    },

    /**
     * Live editing glyphs, plus shards this window already loaded. A core
     * revision can arrive after the editor has moved on; those loaded glyphs
     * still need the offline edit. Unloaded catalog glyphs stay out.
     */
    _glyphIdEligibleForCatchUp(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        glyphId: string,
        subsetIds: ReadonlySet<string> | string[]
    ): boolean {
        if (
            Array.isArray(subsetIds)
                ? subsetIds.includes(glyphId)
                : subsetIds.has(glyphId)
        ) {
            return true;
        }
        return (
            bridge.hasResidentGlyphDocument?.(glyphDocumentId(glyphId)) === true
        );
    },

    _enqueueGlyphCatchUp(
        this: CloudPluginCatchUpHost,
        glyphIds?: string[],
        options?: {
            includeUnloaded?: boolean;
        },
        prefetchedTokenByGlyphId?: ReadonlyMap<string, string>
    ): void {
        const bridge = this._activeAssetSizeBridge;
        if (!this._liveSession || !bridge) {
            return;
        }
        let requestedIds: string[];
        if (glyphIds?.length) {
            if (options?.includeUnloaded === true) {
                requestedIds = glyphIds;
            } else {
                const subsetIdSet = new Set(
                    this._editingSubsetGlyphIdsForCatchUp(bridge)
                );
                requestedIds = glyphIds.filter((glyphId) =>
                    this._glyphIdEligibleForCatchUp(
                        bridge,
                        glyphId,
                        subsetIdSet
                    )
                );
            }
        } else {
            requestedIds = this._editingSubsetGlyphIdsForCatchUp(bridge);
        }
        if (!requestedIds.length) {
            return;
        }
        const selected = requestedIds.map((glyphId) => ({
            glyphId,
            revision: prefetchedTokenByGlyphId
                ? prefetchedTokenByGlyphId.get(glyphId)
                : lookupGlyphRevisionToken(bridge, glyphId),
            forceBody:
                activeCatchUpState(
                    this._glyphCatchUpStates,
                    glyphDocumentId(glyphId)
                )?.forceBody === true
        }));
        // Why each glyph is fetched or not, for the collaboration trace.
        const traceOn = isCollabTraceOn();
        const skipped: Record<string, string> | null = traceOn ? {} : null;
        const skip = (
            target: { documentId: string },
            reason: string
        ): false => {
            if (skipped) {
                skipped[target.documentId] = reason;
            }
            return false;
        };
        const targets = selected
            .map((entry) => ({
                documentId: glyphDocumentId(entry.glyphId),
                expectedRevision: entry.revision,
                ...(entry.forceBody ? { forceBody: true } : {})
            }))
            .filter((target) => {
                if (
                    this._glyphCatchUpStates?.get(target.documentId)?.kind ===
                    'terminal'
                ) {
                    return skip(target, 'terminal');
                }
                // A deleted glyph's last write still reaches the revision
                // feed; there is nothing to fetch unless this window still
                // holds a non-empty resident shard that must receive the
                // deletion so the compile worker drops it too.
                if (
                    bridge.isDeletedGlyphDocument?.(target.documentId) &&
                    (bridge.hasResidentGlyphDocument?.(target.documentId) !==
                        true ||
                        bridge.isEmptyGlyphDocument?.(target.documentId) ===
                            true)
                ) {
                    settleTarget(this, bridge, target, { applied: false });
                    return skip(target, 'deleted');
                }
                // The open glyph’s synced socket already receives every
                // update; fetching it again over HTTP only adds work.
                if (
                    this._liveSession?.hasSyncedLiveDocument?.(
                        target.documentId
                    )
                ) {
                    // Only clear the awaited revision once the glyph shard
                    // actually holds it; font-core's revision stamp can arrive
                    // ahead of the glyph socket's frame.
                    if (
                        !target.expectedRevision ||
                        bridge.glyphHasCatchUpRevision?.(
                            target.documentId,
                            target.expectedRevision
                        ) === true
                    ) {
                        settleTarget(this, bridge, target);
                    }
                    return skip(target, 'live socket');
                }
                // A loaded glyph with no revision stamp has not changed since
                // it was loaded: nobody edited it. Fetching it again on every
                // core change only downloads what this window already has.
                if (
                    !target.forceBody &&
                    !target.expectedRevision &&
                    activeCatchUpState(
                        this._glyphCatchUpStates,
                        target.documentId
                    )?.forceBody !== true &&
                    bridge.hasResidentGlyphDocument?.(target.documentId) ===
                        true
                ) {
                    return skip(target, 'resident, no revision');
                }
                const existingState = this._glyphCatchUpStates.get(
                    target.documentId
                );
                if (existingState?.kind === 'in-flight') {
                    existingState.rerunAfter = true;
                    bridge.noteGlyphCatchUpPending?.(target.documentId, true);
                    return skip(target, 'in flight, again after');
                }
                if (
                    !target.forceBody &&
                    target.expectedRevision &&
                    typeof bridge.glyphHasCatchUpRevision === 'function' &&
                    bridge.glyphHasCatchUpRevision(
                        target.documentId,
                        target.expectedRevision
                    )
                ) {
                    settleTarget(this, bridge, target);
                    return skip(target, 'has revision');
                }
                const loadedLogCursor = loadedDocumentLogCursor(
                    bridge,
                    target.documentId
                );
                if (
                    !target.forceBody &&
                    loadedLogCursor > 0 &&
                    target.expectedRevision &&
                    target.expectedRevision === String(loadedLogCursor) &&
                    bridge.hasResidentGlyphDocument?.(target.documentId) ===
                        true
                ) {
                    settleTarget(this, bridge, target);
                    return skip(target, 'has pack log cursor');
                }
                return true;
            });
        if (traceOn) {
            traceCatchUpGlyphs(
                'catch-up',
                bridge,
                selected.map((entry) => entry.glyphId),
                {
                    fetch: targets.map(
                        (target) =>
                            `${target.documentId} ${target.expectedRevision ?? '-'}`
                    ),
                    skipped: skipped ?? {}
                }
            );
        }
        if (!targets.length) {
            return;
        }
        const session = this._liveSession;
        const assetId = this._activeAssetId;
        for (const target of targets) {
            const existing = this._glyphCatchUpStates.get(target.documentId);
            if (
                existing?.kind !== 'terminal' &&
                existing?.kind !== 'in-flight'
            ) {
                if (
                    existing?.kind === 'pending-retry' &&
                    existing.queuedForRetry
                ) {
                    bridge.noteGlyphCatchUpPending?.(target.documentId, false);
                }
                this._glyphCatchUpStates.set(target.documentId, {
                    kind: 'in-flight',
                    session,
                    rerunAfter: false,
                    attempts: existing?.attempts ?? 0,
                    forceBody: existing?.forceBody ?? false
                });
            }
            bridge.noteGlyphCatchUpInFlight?.(target.documentId, true);
            if (!target.expectedRevision) {
                const watermark = bridge.captureGlyphRevisionSyncWatermark?.(
                    target.documentId.slice('glyph:'.length)
                );
                if (watermark) revisionsKnownAtStart.set(target, watermark);
            }
        }
        // Documents brought to the room's tail: they hold the expected
        // write even when a concurrent writer's stamp won.
        let reachedTail = new Set<string>();
        let failure: unknown = null;
        void session
            .catchUpDocuments(targets, { includeLiveDocuments: true })
            .then((succeeded) => {
                reachedTail = new Set(succeeded ?? []);
            })
            .catch((error) => {
                failure = error;
                const partial = catchUpBatchOutcome(error);
                if (partial) reachedTail = new Set(partial.succeeded);
                console.error(
                    '[CloudPlugin] Failed to catch up glyphs outside the live subset:',
                    error
                );
            })
            .then(() => {
                if (
                    this._liveSession !== session ||
                    this._activeAssetSizeBridge !== bridge ||
                    this._activeAssetId !== assetId
                ) {
                    const sameBridge = this._activeAssetSizeBridge === bridge;
                    const reenqueueIds: string[] = [];
                    const reachedTargets: CatchUpTarget[] = [];
                    for (const target of targets) {
                        const currentState = this._glyphCatchUpStates.get(
                            target.documentId
                        );
                        const ownsInFlight =
                            !sameBridge ||
                            (this._activeAssetId === assetId &&
                                currentState?.kind === 'in-flight' &&
                                currentState.session === session);
                        if (!ownsInFlight) continue;
                        bridge.noteGlyphCatchUpInFlight?.(
                            target.documentId,
                            false
                        );
                        if (sameBridge) {
                            const hadAgain = finishCatchUpInFlight(
                                this._glyphCatchUpStates,
                                target.documentId
                            );
                            if (hadAgain) {
                                bridge.noteGlyphCatchUpPending?.(
                                    target.documentId,
                                    false
                                );
                            }
                            if (reachedTail.has(target.documentId)) {
                                reachedTargets.push(target);
                            }
                            if (
                                hadAgain ||
                                !reachedTail.has(target.documentId)
                            ) {
                                const glyphId = glyphIdFromDocumentId(
                                    target.documentId
                                );
                                if (glyphId) {
                                    reenqueueIds.push(glyphId);
                                }
                            }
                        }
                    }
                    if (
                        sameBridge &&
                        this._activeAssetId === assetId &&
                        reachedTargets.length
                    ) {
                        const retryIds: string[] = [];
                        cloudPluginCatchUpMethods._settleCatchUpBatchTargets.call(
                            this,
                            bridge,
                            reachedTargets,
                            reachedTail,
                            retryIds
                        );
                        for (const retryId of retryIds) {
                            reenqueueIds.push(retryId);
                        }
                    }
                    if (
                        sameBridge &&
                        reenqueueIds.length &&
                        this._liveSession &&
                        this._activeAssetId === assetId
                    ) {
                        this._enqueueGlyphCatchUp([...new Set(reenqueueIds)], {
                            includeUnloaded: true
                        });
                    }
                    return;
                }
                let settleTargets = targets;
                const deferredGeometryRetryIds: string[] = [];
                if (failure) {
                    const outcome = catchUpBatchOutcome(failure);
                    if (outcome) {
                        // The other documents of the batch finished on
                        // their own: they settle (retry, again-list,
                        // revision) like any batch.
                        reachedTail = new Set(outcome.succeeded);
                    }
                    // A gap, a broken document or a drawing that breaks
                    // its invariants is not retried: it is surfaced and
                    // that document stops here. Only that one.
                    // Exception (FG-2): `DrawingGeometryIntegrityError` on a
                    // mid-part catch-up is boundedly retried up to
                    // `MAX_CATCH_UP_RETRIES` (matching `_settleOneGlyphCatchUp`)
                    // before marking the glyph terminally broken.
                    const isCatchUpTerminalCandidate = (
                        error: unknown
                    ): boolean =>
                        isTerminalDocumentError(error) ||
                        (error instanceof Error &&
                            error.name === 'DrawingGeometryIntegrityError');
                    const terminalCandidates = outcome
                        ? outcome.failed.filter((entry) =>
                              isCatchUpTerminalCandidate(entry.error)
                          )
                        : isCatchUpTerminalCandidate(failure)
                          ? targets.map((target) => ({
                                documentId: target.documentId,
                                error:
                                    failure instanceof Error
                                        ? failure
                                        : new Error(String(failure))
                            }))
                          : [];
                    const handledIds = new Set<string>();
                    for (const entry of terminalCandidates) {
                        handledIds.add(entry.documentId);
                        cloudPluginCatchUpMethods._handleCatchUpDocumentError.call(
                            this,
                            bridge,
                            entry.documentId,
                            entry.error,
                            deferredGeometryRetryIds
                        );
                    }
                    if (handledIds.size) {
                        settleTargets = targets.filter(
                            (target) => !handledIds.has(target.documentId)
                        );
                    }
                }
                try {
                    cloudPluginCatchUpMethods._settleGlyphCatchUp.call(
                        this,
                        bridge,
                        settleTargets,
                        reachedTail,
                        deferredGeometryRetryIds
                    );
                } catch (error) {
                    // Settling settles each glyph on its own; what still
                    // fails here is shown on the font's cloud status, not
                    // thrown into a promise nobody awaits.
                    cloudPluginCatchUpMethods._surfaceCatchUpFailure.call(
                        this,
                        error
                    );
                }
            });
    },

    /**
     * Boundedly retry a `DrawingGeometryIntegrityError` (a split geometry edit
     * may still have trailing parts in flight) up to `MAX_CATCH_UP_RETRIES`,
     * and mark any other terminal error (or exhausted retry) terminally broken.
     */
    _handleCatchUpDocumentError(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        documentId: string,
        error: Error,
        retryIds: string[],
        pruneRetryIdsOnTerminal = false
    ): void {
        const nextAttempts =
            (activeCatchUpState(this._glyphCatchUpStates, documentId)
                ?.attempts ?? 0) + 1;
        if (
            error.name === 'DrawingGeometryIntegrityError' &&
            nextAttempts < MAX_CATCH_UP_RETRIES
        ) {
            cloudPluginCatchUpMethods._scheduleCatchUpRetryState.call(
                this,
                bridge,
                documentId,
                nextAttempts,
                { forceBody: true }
            );
            const retryGlyphId = glyphIdFromDocumentId(documentId) ?? '';
            if (retryGlyphId) {
                retryIds.push(retryGlyphId);
            }
            return;
        }
        cloudPluginCatchUpMethods._markCatchUpTerminal.call(
            this,
            bridge,
            documentId,
            error,
            pruneRetryIdsOnTerminal ? retryIds : undefined
        );
    },

    /** Atomically transition a glyph catch-up state into `pending-retry`. */
    _scheduleCatchUpRetryState(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        documentId: string,
        attempts: number,
        options?: { forceBody?: boolean }
    ): void {
        const forceBody = options?.forceBody === true;
        this._glyphCatchUpStates.set(documentId, {
            kind: 'pending-retry',
            attempts,
            forceBody,
            queuedForRetry: false
        });
        bridge.noteGlyphCatchUpInFlight?.(documentId, false);
        bridge.noteGlyphCatchUpPending?.(documentId, false);
    },

    /** Atomically transition a glyph catch-up state into `terminal` and surface the error. */
    _markCatchUpTerminal(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        documentId: string,
        error: Error,
        retryIds?: string[]
    ): void {
        const glyphId = glyphIdFromDocumentId(documentId) ?? '';
        this._glyphCatchUpStates.set(documentId, {
            kind: 'terminal',
            error
        });
        if (glyphId && retryIds) {
            const retryIndex = retryIds.indexOf(glyphId);
            if (retryIndex >= 0) {
                retryIds.splice(retryIndex, 1);
            }
        }
        bridge.noteGlyphCatchUpInFlight?.(documentId, false);
        bridge.noteGlyphCatchUpPending?.(documentId, false);
        // Mark by document id in the engine's broken scope too, so an unloaded
        // glyph that failed terminally stays refused if loaded later.
        bridge.markDocumentBroken?.(documentId, error);
        cloudPluginCatchUpMethods._surfaceCatchUpFailure.call(this, error);
    },

    /** Show a catch-up failure on the font's cloud status; never hide it. */
    _surfaceCatchUpFailure(this: CloudPluginCatchUpHost, error: unknown): void {
        const detail = error instanceof Error ? error.message : String(error);
        console.error('[CloudPlugin] Glyph catch-up stopped:', error);
        const assetId = this._activeAssetId;
        if (assetId) {
            this._updateConnectionStatus?.(assetId, 'error', detail);
        }
    },

    _settleCatchUpBatchTargets(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        targets: CatchUpTarget[],
        reachedTail: Set<string>,
        retryIds: string[]
    ): void {
        const workingSetBatch =
            bridge.hasSparseWorkingSet?.() === true
                ? {
                      ids: new Set<string>(
                          bridge.listSparseWorkingGlyphIds?.() ?? []
                      ),
                      dirty: false
                  }
                : null;
        for (const target of targets) {
            try {
                cloudPluginCatchUpMethods._settleOneGlyphCatchUp.call(
                    this,
                    bridge,
                    target,
                    reachedTail,
                    retryIds,
                    workingSetBatch
                );
            } catch (error) {
                // One glyph’s settle failed: it is shown, and the others,
                // the again-list and the retries still run.
                cloudPluginCatchUpMethods._surfaceCatchUpFailure.call(
                    this,
                    error
                );
            }
        }
        if (workingSetBatch?.dirty) {
            bridge.replaceSparseWorkingGlyphIds?.([...workingSetBatch.ids]);
        }
    },

    _settleGlyphCatchUp(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        targets: CatchUpTarget[],
        reachedTail: Set<string>,
        initialRetryIds: string[] = []
    ): void {
        const retryIds: string[] = [...initialRetryIds];
        const rerunIds = new Set<string>();
        // Every target leaves the in-flight set first, so one that fails
        // below never stays flagged in flight (and never blocks its later
        // revision stamps) while the rest of the batch settles. Capture any
        // `rerunAfter` markers before `inFlight.delete` transitions the state.
        for (const target of targets) {
            if (
                finishCatchUpInFlight(
                    this._glyphCatchUpStates,
                    target.documentId
                )
            ) {
                bridge.noteGlyphCatchUpPending?.(target.documentId, false);
                const rerunGlyphId =
                    glyphIdFromDocumentId(target.documentId) ?? '';
                if (rerunGlyphId) {
                    rerunIds.add(rerunGlyphId);
                }
            }
            bridge.noteGlyphCatchUpInFlight?.(target.documentId, false);
        }
        cloudPluginCatchUpMethods._settleCatchUpBatchTargets.call(
            this,
            bridge,
            targets,
            reachedTail,
            retryIds
        );
        cloudPluginCatchUpMethods._finishGlyphCatchUpSettle.call(
            this,
            bridge,
            retryIds,
            [...rerunIds]
        );
    },

    /** Settle one caught-up glyph: mark it fetched, or retry it. */
    _settleOneGlyphCatchUp(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        target: CatchUpTarget,
        reachedTail: Set<string>,
        retryIds: string[],
        workingSetBatch?: { ids: Set<string>; dirty: boolean } | null
    ): void {
        const glyphId = glyphIdFromDocumentId(target.documentId) ?? '';
        const resident =
            typeof bridge.hasResidentGlyphDocument === 'function' &&
            bridge.hasResidentGlyphDocument(target.documentId) === true;
        let materializeError: Error | null = null;
        if (
            resident &&
            typeof bridge.materializeResidentCatalogGlyph === 'function'
        ) {
            try {
                bridge.materializeResidentCatalogGlyph(target.documentId);
            } catch (error) {
                materializeError =
                    error instanceof Error ? error : new Error(String(error));
            }
        }
        if (materializeError && reachedTail.has(target.documentId)) {
            traceCatchUpGlyphs('catch-up-done', bridge, [glyphId], {
                document: target.documentId,
                expected: target.expectedRevision ?? null,
                resident,
                modeled: false,
                current: true,
                materializeError: materializeError.message
            });
            cloudPluginCatchUpMethods._handleCatchUpDocumentError.call(
                this,
                bridge,
                target.documentId,
                materializeError,
                retryIds,
                true
            );
            return;
        }
        // A glyph the catch-up did not bring to the room's tail may be
        // partly applied: it is not modelled yet and is fetched again.
        const modeled =
            !materializeError &&
            (typeof bridge.catalogGlyphIsInModel !== 'function' ||
                bridge.catalogGlyphIsInModel(target.documentId) === true);
        // Loaded is not caught up: a collaborator’s glyph edit
        // published over HTTP can reach the room after its core
        // revision stamp, so a catch-up may finish without it.
        const current = target.forceBody
            ? reachedTail.has(target.documentId)
            : !target.expectedRevision ||
              reachedTail.has(target.documentId) ||
              typeof bridge.glyphHasCatchUpRevision !== 'function' ||
              bridge.glyphHasCatchUpRevision(
                  target.documentId,
                  target.expectedRevision
              ) === true;
        traceCatchUpGlyphs('catch-up-done', bridge, [glyphId], {
            document: target.documentId,
            expected: target.expectedRevision ?? null,
            resident,
            modeled,
            current,
            materializeError: materializeError?.message ?? null
        });
        const isDeletedGlyph =
            bridge.isDeletedGlyphDocument?.(target.documentId) === true;
        const isEmptyGlyph =
            bridge.isEmptyGlyphDocument?.(target.documentId) === true;
        const settledDeletion =
            (isDeletedGlyph && (!resident || isEmptyGlyph)) ||
            (current &&
                (isDeletedGlyph ||
                    (resident &&
                        !modeled &&
                        reachedTail.has(target.documentId) &&
                        isEmptyGlyph &&
                        !!target.expectedRevision)));
        if (
            resident &&
            !settledDeletion &&
            glyphId &&
            bridge.hasSparseWorkingSet?.() === true
        ) {
            // Catch-up fetched it because this window needs it (editing
            // subset, already loaded, or asked for). Outside the working
            // set the next resident-closure pass would unload it again
            // and the window would lose the glyph until reload.
            let added = false;
            if (workingSetBatch) {
                if (!workingSetBatch.ids.has(glyphId)) {
                    workingSetBatch.ids.add(glyphId);
                    workingSetBatch.dirty = true;
                    added = true;
                }
            } else {
                const currentWorkingIds =
                    bridge.listSparseWorkingGlyphIds?.() ?? [];
                if (!currentWorkingIds.includes(glyphId)) {
                    bridge.replaceSparseWorkingGlyphIds?.([
                        ...currentWorkingIds,
                        glyphId
                    ]);
                    added = true;
                }
            }
            if (added) {
                traceCatchUpGlyphs('working-set-add', bridge, [glyphId], {
                    document: target.documentId,
                    reason: 'catch-up'
                });
            }
        }
        if (resident && modeled && current) {
            settleTarget(this, bridge, target);
        } else if (settledDeletion) {
            settleTarget(this, bridge, target, { applied: false });
        } else if (glyphId) {
            const state = getOrCreateActiveCatchUpState(
                this._glyphCatchUpStates,
                target.documentId
            );
            if (state && resident && !modeled) {
                state.forceBody = true;
            }
            const attempts = (state?.attempts ?? 0) + 1;
            if (state) {
                state.attempts = attempts;
            }
            if (attempts < MAX_CATCH_UP_RETRIES) {
                retryIds.push(glyphId);
            } else {
                clearCatchUpAttemptsAndForceBody(
                    this._glyphCatchUpStates,
                    target.documentId
                );
                if (materializeError) {
                    // Eight catch-ups never reached the room's tail, so the
                    // glyph is not known to be broken: the failure shows,
                    // and its next revision stamp fetches it again.
                    cloudPluginCatchUpMethods._surfaceCatchUpFailure.call(
                        this,
                        materializeError
                    );
                } else if (!target.expectedRevision) {
                    // No revision names a write, so nothing is known to be
                    // missing. Either the glyph’s first rows have not
                    // reached the room yet (its writer may be reconnecting),
                    // or its document is here whole but font-core (glyph
                    // order, catalog) has not caught up to show it. A
                    // revision stamp or the font-core update that follows
                    // starts the catch-up or the projection again.
                    traceCatchUpGlyphs(
                        'catch-up-waits-for-rows',
                        bridge,
                        [glyphId],
                        {
                            document: target.documentId,
                            attempts,
                            resident,
                            modeled
                        }
                    );
                } else {
                    // Never mark it fetched without the write: the
                    // glyph stays outstanding and the failure shows.
                    cloudPluginCatchUpMethods._surfaceCatchUpFailure.call(
                        this,
                        new Error(
                            `Glyph ${bridge.glyphNameForId?.(glyphId) ?? glyphId} did not reach revision ${String(target.expectedRevision)} after ${attempts} catch-ups`
                        )
                    );
                }
            }
        }
    },

    /** After a batch settles: the again-list, residency and the retries. */
    _finishGlyphCatchUpSettle(
        this: CloudPluginCatchUpHost,
        bridge: PatchSyncEngine,
        retryIds: string[],
        rerunIds: string[] = []
    ): void {
        const retrySet = new Set(retryIds);
        const immediateRerunIds = rerunIds.filter((glyphId) => {
            if (!glyphId || retrySet.has(glyphId)) {
                return false;
            }
            const state = this._glyphCatchUpStates?.get(
                glyphDocumentId(glyphId)
            );
            return state?.kind !== 'terminal';
        });
        if (bridge.hasSparseWorkingSet?.()) {
            this._scheduleResidentClosureHydration();
        }
        window.dispatchEvent(
            new CustomEvent(CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT)
        );
        if (immediateRerunIds.length && this._liveSession) {
            const session = this._liveSession;
            queueMicrotask(() => {
                if (this._liveSession !== session) {
                    return;
                }
                this._enqueueGlyphCatchUp(immediateRerunIds, {
                    includeUnloaded: true
                });
            });
        }
        if (retryIds.length) {
            this._scheduleGlyphCatchUpRetry(retryIds);
        }
    },

    _scheduleGlyphCatchUpRetry(
        this: CloudPluginCatchUpHost,
        glyphIds: string[]
    ): void {
        if (!this._liveSession) {
            return;
        }
        const bridge = this._activeAssetSizeBridge ?? window.patchSyncEngine;
        let scheduledAny = false;
        for (const glyphId of glyphIds) {
            if (glyphId) {
                const docId = glyphDocumentId(glyphId);
                const state = getOrCreateActiveCatchUpState(
                    this._glyphCatchUpStates,
                    docId
                );
                if (state) {
                    if (state.kind === 'pending-retry') {
                        state.queuedForRetry = true;
                    } else {
                        state.rerunAfter = true;
                    }
                    bridge?.noteGlyphCatchUpPending?.(docId, true);
                    scheduledAny = true;
                }
            }
        }
        if (!scheduledAny || this._glyphCatchUpRetryTimer !== null) {
            return;
        }
        this._glyphCatchUpRetryTimer = window.setTimeout(() => {
            this._glyphCatchUpRetryTimer = null;
            const ids: string[] = [];
            for (const [docId, state] of [...this._glyphCatchUpStates]) {
                if (state.kind === 'pending-retry' && state.queuedForRetry) {
                    state.queuedForRetry = false;
                    pruneIdleCatchUpState(
                        this._glyphCatchUpStates,
                        docId,
                        state
                    );
                    const glyphId = glyphIdFromDocumentId(docId);
                    if (glyphId) {
                        ids.push(glyphId);
                    }
                }
            }
            const activeBridge =
                this._activeAssetSizeBridge ?? window.patchSyncEngine;
            for (const glyphId of ids) {
                const documentId = glyphDocumentId(glyphId);
                const state = activeCatchUpState(
                    this._glyphCatchUpStates,
                    documentId
                );
                if (!(state?.kind === 'in-flight' && state.rerunAfter)) {
                    activeBridge?.noteGlyphCatchUpPending?.(documentId, false);
                }
            }
            if (!this._liveSession || !ids.length) {
                return;
            }
            this._enqueueGlyphCatchUp(ids, { includeUnloaded: true });
        }, 1500);
    }
};
