import type { Babelfont } from './babelfont';
import {
    normalizeWorkerReplayTargets,
    type WorkerReplayTarget
} from './change-log';
import type { CompileEditStamp, EditingDataFreshnessMode } from './edit-intent';

export type FusedPreviewLayerUpdate = {
    glyphName: string;
    layerId: string;
    layerData: Babelfont.Layer;
};

export type FusedPreviewKerningUpdate = {
    masterId: string;
    isRtl: boolean;
    firstKey: string;
    secondKey: string;
    value: number | null;
};

export type FusedPreviewOverlay = {
    layerUpdates: FusedPreviewLayerUpdate[];
    sharedPreviewTargets?: WorkerReplayTarget[];
    changedGlyphs: string[];
    nonGlyphChangeHints: string[];
    layerTargets: WorkerReplayTarget[];
    invalidateLayoutClosure: boolean;
    kerningUpdates?: FusedPreviewKerningUpdate[];
};

export type CompileFilterOverlay = {
    layerUpdates: FusedPreviewLayerUpdate[];
    changedGlyphs: string[];
    nonGlyphChangeHints: string[];
    layerTargets: Array<{
        glyphName: string;
        layerId: string;
    }>;
    invalidateLayoutClosure: boolean;
};

export type EditingCompileFreshnessMode = EditingDataFreshnessMode | null;

export type EditingCompileRequestClassification = {
    changeSource: string | null;
    editType: CompileEditStamp;
    dataFreshnessMode: EditingDataFreshnessMode;
    compileSource: string;
    isMouseDragSource: boolean;
    isKeyboardSource: boolean;
    isIncrementalEditingCompile: boolean;
    hasExplicitWorkerFreshness: boolean;
};

export type CanonicalJsonSyncDecision = {
    shouldSync: boolean;
    canSkip: boolean;
    canKeepStaleJsonDuringActiveMouseDrag: boolean;
    canSkipForStartupCompile: boolean;
    canSkipForTextInput: boolean;
};

export type ResolvedCompileOverlays = {
    shouldClearStagedOverlays: boolean;
    clearPendingFusedPreviewOverlay: boolean;
    fusedPreviewOverlay: FusedPreviewOverlay | null;
    compileFilterOverlay: CompileFilterOverlay | undefined;
    livePreviewForFilterMerge: FusedPreviewOverlay | null;
};

export type EditingCompileResultStaleness = {
    isStale: boolean;
    isLivePreviewCompile: boolean;
    previewRevision: number;
    mayApplyLivePreview: boolean;
    mayApplyKerningProgress: boolean;
};

export function mergeFusedPreviewOverlay(
    base: FusedPreviewOverlay | null,
    incoming: {
        layerUpdates?: FusedPreviewLayerUpdate[];
        sharedPreviewTargets?: WorkerReplayTarget[];
        kerningUpdates?: FusedPreviewKerningUpdate[];
        nonGlyphChangeHints?: string[];
        invalidateLayoutClosure?: boolean;
    }
): FusedPreviewOverlay {
    const layersByKey = new Map<string, FusedPreviewLayerUpdate>();
    for (const u of base?.layerUpdates ?? [])
        layersByKey.set(`${u.glyphName}\0${u.layerId}`, u);
    for (const u of incoming.layerUpdates ?? [])
        layersByKey.set(`${u.glyphName}\0${u.layerId}`, u);
    const layerUpdates = Array.from(layersByKey.values());
    // PM-25: Preserve non-overlapping sharedPreviewTargets when layerUpdates
    // is non-empty, filtering out any target already covered by layerUpdates.
    const sharedPreviewTargets = normalizeWorkerReplayTargets([
        ...(base?.sharedPreviewTargets ?? []),
        ...(incoming.sharedPreviewTargets ?? [])
    ]).filter((t) => !layersByKey.has(`${t.glyphName}\0${t.layerId}`));
    const kerningByKey = new Map<string, FusedPreviewKerningUpdate>();
    for (const k of base?.kerningUpdates ?? []) {
        kerningByKey.set(
            `${k.masterId}\0${k.isRtl ? 1 : 0}\0${k.firstKey}\0${k.secondKey}`,
            k
        );
    }
    for (const k of incoming.kerningUpdates ?? []) {
        kerningByKey.set(
            `${k.masterId}\0${k.isRtl ? 1 : 0}\0${k.firstKey}\0${k.secondKey}`,
            k
        );
    }
    const kerningUpdates = Array.from(kerningByKey.values());
    const nonGlyphChangeHints = Array.from(
        new Set([
            ...(base?.nonGlyphChangeHints ?? []),
            ...(incoming.nonGlyphChangeHints ?? [])
        ])
    );
    const effectiveTargets = normalizeWorkerReplayTargets([
        ...layerUpdates.map((u) => ({
            glyphName: u.glyphName,
            layerId: u.layerId
        })),
        ...sharedPreviewTargets
    ]);
    return {
        layerUpdates,
        ...(sharedPreviewTargets.length > 0 ? { sharedPreviewTargets } : {}),
        changedGlyphs: Array.from(
            new Set(effectiveTargets.map((u) => u.glyphName))
        ),
        nonGlyphChangeHints,
        layerTargets: effectiveTargets,
        invalidateLayoutClosure:
            incoming.invalidateLayoutClosure ??
            base?.invalidateLayoutClosure ??
            false,
        ...(kerningUpdates.length > 0 ? { kerningUpdates } : undefined)
    };
}

/**
 * CW-3: When a fused preview overlay carries both explicit `layerUpdates` and
 * `sharedPreviewTargets`, materialize any non-overlapping `sharedPreviewTargets`
 * into `layerUpdates` and clear `sharedPreviewTargets` so the worker's single
 * `PREVIEW_OVERLAY` slot (`stagePreviewDrawingOverlayInWorker`) never drops
 * shared targets.
 */
export function materializeMixedFusedPreviewOverlay(
    overlay: FusedPreviewOverlay,
    collectTargets: (targets: WorkerReplayTarget[]) => Array<{
        glyphName: string;
        layerId: string;
        layerData: Babelfont.Layer;
    }> | null,
    normalizeDrawing: (layerData: Babelfont.Layer) => Babelfont.Layer,
    forceMaterialize: boolean = false
): FusedPreviewOverlay {
    const sharedTargets = overlay.sharedPreviewTargets ?? [];
    if (
        sharedTargets.length === 0 ||
        (!forceMaterialize && overlay.layerUpdates.length === 0)
    ) {
        return overlay;
    }
    const existingKeys = new Set(
        overlay.layerUpdates.map((u) => `${u.glyphName}\0${u.layerId}`)
    );
    const nonOverlapping = sharedTargets.filter(
        (t) => !existingKeys.has(`${t.glyphName}\0${t.layerId}`)
    );
    const materializedShared: FusedPreviewLayerUpdate[] =
        nonOverlapping.length > 0
            ? (collectTargets(nonOverlapping) ?? []).map((u) => ({
                  glyphName: u.glyphName,
                  layerId: u.layerId,
                  layerData: normalizeDrawing(u.layerData)
              }))
            : [];
    return mergeFusedPreviewOverlay(null, {
        ...overlay,
        layerUpdates: [...overlay.layerUpdates, ...materializedShared],
        sharedPreviewTargets: []
    });
}

export function classifyEditingCompileRequest(context: {
    changeSource: string | null;
    editType: CompileEditStamp;
    dataFreshnessMode: EditingDataFreshnessMode;
}): EditingCompileRequestClassification {
    const changeSource = context.changeSource;
    const compileSource = changeSource || 'unknown';
    const isMouseDragSource = compileSource.startsWith('mouse-drag');
    const isKeyboardSource = compileSource.startsWith('keyboard');
    const isIncrementalEditingCompile =
        isMouseDragSource ||
        isKeyboardSource ||
        compileSource.startsWith('remote-') ||
        compileSource === 'station-reinterpolate-batch';
    const hasExplicitWorkerFreshness =
        context.dataFreshnessMode === 'authoritative-worker-yjs' ||
        context.dataFreshnessMode === 'live-drag-worker-preview';
    return {
        changeSource,
        editType: context.editType,
        dataFreshnessMode: context.dataFreshnessMode,
        compileSource,
        isMouseDragSource,
        isKeyboardSource,
        isIncrementalEditingCompile,
        hasExplicitWorkerFreshness
    };
}

export function shouldSyncCanonicalJsonBeforeEditingCompile(input: {
    isIncrementalEditingCompile: boolean;
    wasJsonStale: boolean;
    hasExplicitWorkerFreshness: boolean;
    canUseIncrementalDirtyDrawingPatch: boolean;
    isMouseDragSource: boolean;
    isOpenSessionActive: boolean;
    hasWorkerCacheDocument: boolean;
    hasPendingWorkerDocumentSync: boolean;
    lastChangeSource: string | null;
    incrementalChangeSource: string | null;
}): CanonicalJsonSyncDecision {
    const canKeepStaleJsonDuringActiveMouseDrag =
        input.wasJsonStale &&
        input.canUseIncrementalDirtyDrawingPatch &&
        input.isMouseDragSource;
    const canSkipForStartupCompile =
        input.isOpenSessionActive &&
        (input.hasWorkerCacheDocument || input.hasPendingWorkerDocumentSync);
    const canSkipForTextInput =
        input.lastChangeSource === 'text-input' &&
        !input.incrementalChangeSource &&
        input.hasWorkerCacheDocument;
    const canSkip =
        input.hasExplicitWorkerFreshness ||
        canKeepStaleJsonDuringActiveMouseDrag ||
        canSkipForStartupCompile ||
        canSkipForTextInput;
    const shouldSync =
        (!input.isIncrementalEditingCompile || input.wasJsonStale) && !canSkip;
    return {
        shouldSync,
        canSkip,
        canKeepStaleJsonDuringActiveMouseDrag,
        canSkipForStartupCompile,
        canSkipForTextInput
    };
}

export function resolveCompileFilterAndPreviewOverlays(input: {
    dataFreshnessModeAtRequest: EditingCompileFreshnessMode;
    latestFreshnessMode: EditingCompileFreshnessMode;
    pendingFusedPreviewOverlay: FusedPreviewOverlay | null;
    stagedNonFusedPreviewOverlay: FusedPreviewOverlay | null;
    filterDrawingUpdates: ReadonlyArray<{
        glyphName: string;
        layerId: string;
        layerData: unknown;
    }>;
    collectTargets: (targets: WorkerReplayTarget[]) => Array<{
        glyphName: string;
        layerId: string;
        layerData: Babelfont.Layer;
    }> | null;
    normalizeDrawing: (layerData: Babelfont.Layer) => Babelfont.Layer;
}): ResolvedCompileOverlays {
    const shouldClearStagedOverlays =
        input.dataFreshnessModeAtRequest === 'authoritative-worker-yjs' &&
        input.latestFreshnessMode !== 'live-drag-worker-preview';
    const effectivePending = shouldClearStagedOverlays
        ? null
        : input.pendingFusedPreviewOverlay;
    const effectiveStaged = shouldClearStagedOverlays
        ? null
        : input.stagedNonFusedPreviewOverlay;

    const isLivePreview =
        input.dataFreshnessModeAtRequest === 'live-drag-worker-preview';
    let fusedPreviewOverlay: FusedPreviewOverlay | null = isLivePreview
        ? effectivePending
        : null;
    const clearPendingFusedPreviewOverlay = Boolean(fusedPreviewOverlay);
    const livePreviewForFilterMerge: FusedPreviewOverlay | null =
        fusedPreviewOverlay ?? (isLivePreview ? effectiveStaged : null);

    const hasFilterDrawingUpdates = input.filterDrawingUpdates.length > 0;
    let compileFilterOverlay: CompileFilterOverlay | undefined;

    if (hasFilterDrawingUpdates && livePreviewForFilterMerge) {
        // Merge compile-filter drawing updates underneath the live preview
        // overlay (fused or non-fused) so Rust's single PREVIEW_OVERLAY slot
        // holds both (live preview wins per glyphName/layerId) without
        // compileFilterOverlay wiping the staged live preview (CW-263).
        const materializedLive = materializeMixedFusedPreviewOverlay(
            livePreviewForFilterMerge,
            input.collectTargets,
            input.normalizeDrawing,
            true
        );
        const filterBase = mergeFusedPreviewOverlay(null, {
            layerUpdates: input.filterDrawingUpdates.map((update) => ({
                glyphName: update.glyphName,
                layerId: update.layerId,
                layerData: update.layerData as Babelfont.Layer
            })),
            nonGlyphChangeHints: ['compile-filter']
        });
        fusedPreviewOverlay = mergeFusedPreviewOverlay(
            filterBase,
            materializedLive
        );
    } else if (hasFilterDrawingUpdates) {
        // Fuse compile-filter drawing updates directly into the single
        // compileEditingCached worker turn so staging + cleanup run
        // synchronously without extra round-trips or clobbering a concurrent
        // live drag preview.
        const layerUpdates =
            input.filterDrawingUpdates as FusedPreviewLayerUpdate[];
        compileFilterOverlay = {
            layerUpdates,
            changedGlyphs: layerUpdates.map((u) => u.glyphName),
            nonGlyphChangeHints: ['compile-filter'],
            layerTargets: layerUpdates.map((u) => ({
                glyphName: u.glyphName,
                layerId: u.layerId
            })),
            invalidateLayoutClosure: true
        };
    }

    if (
        fusedPreviewOverlay &&
        fusedPreviewOverlay.layerUpdates.length > 0 &&
        (fusedPreviewOverlay.sharedPreviewTargets?.length ?? 0) > 0
    ) {
        fusedPreviewOverlay = materializeMixedFusedPreviewOverlay(
            fusedPreviewOverlay,
            input.collectTargets,
            input.normalizeDrawing
        );
    }

    return {
        shouldClearStagedOverlays,
        clearPendingFusedPreviewOverlay,
        fusedPreviewOverlay,
        compileFilterOverlay,
        livePreviewForFilterMerge
    };
}

export function canSkipAnchorGposForLiveDrag(input: {
    dataFreshnessModeAtRequest: EditingCompileFreshnessMode;
    editTypeAtRequest: string | null;
    hasKerningUpdates: boolean;
    sourceGlyphName: string | null;
    shapedGlyphNames: readonly string[] | null | undefined;
    overlayChangedGlyphs: readonly string[];
    isMarkGlyph: (name: string) => boolean;
}): boolean {
    if (
        input.dataFreshnessModeAtRequest !== 'live-drag-worker-preview' ||
        input.editTypeAtRequest !== 'anchor' ||
        input.hasKerningUpdates
    )
        return false;
    if (!input.sourceGlyphName) return false;
    if (
        !Array.isArray(input.shapedGlyphNames) ||
        input.shapedGlyphNames.length === 0
    )
        return false;
    if (input.shapedGlyphNames.includes(input.sourceGlyphName)) return false;
    if (input.isMarkGlyph(input.sourceGlyphName)) return false;
    // CW-30: If any changed/composite-dependent glyph in the overlay appears in
    // the shaped run alongside a mark, anchor GPOS positioning on that glyph
    // can move the mark.
    if (input.overlayChangedGlyphs.length > 0) {
        const shapedSet = new Set(input.shapedGlyphNames);
        const hasMarkInShaped = input.shapedGlyphNames.some((name) =>
            input.isMarkGlyph(name)
        );
        if (
            hasMarkInShaped &&
            input.overlayChangedGlyphs.some((name) => shapedSet.has(name))
        )
            return false;
    }
    return true;
}

export function evaluateEditingCompileResultStaleness(input: {
    responseRevisionKey: string;
    currentRevisionKey: string;
    dataFreshnessModeAtRequest: EditingCompileFreshnessMode;
    compilationMode:
        'full' | 'outline-only' | 'anchor-only' | 'kerning-only' | 'text-input';
    lastAppliedLivePreviewRevision: number;
    lastAppliedEditingRevision: number;
}): EditingCompileResultStaleness {
    const isLivePreviewCompile =
        input.dataFreshnessModeAtRequest === 'live-drag-worker-preview';
    const previewRevision = Number(input.responseRevisionKey);
    const mayApplyLivePreview =
        isLivePreviewCompile &&
        Number.isFinite(previewRevision) &&
        previewRevision > input.lastAppliedLivePreviewRevision;
    const mayApplyKerningProgress =
        input.compilationMode === 'kerning-only' &&
        Number.isFinite(previewRevision) &&
        previewRevision > input.lastAppliedEditingRevision;
    const isStale =
        input.responseRevisionKey !== input.currentRevisionKey &&
        !mayApplyLivePreview &&
        !mayApplyKerningProgress;
    return {
        isStale,
        isLivePreviewCompile,
        previewRevision,
        mayApplyLivePreview,
        mayApplyKerningProgress
    };
}
