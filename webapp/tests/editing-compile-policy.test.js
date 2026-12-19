const {
    canSkipAnchorGposForLiveDrag,
    classifyEditingCompileRequest,
    evaluateEditingCompileResultStaleness,
    materializeMixedFusedPreviewOverlay,
    mergeFusedPreviewOverlay,
    resolveCompileFilterAndPreviewOverlays,
    shouldSyncCanonicalJsonBeforeEditingCompile
} = require('../js/editing-compile-policy');

describe('editing-compile-policy (PM-290)', () => {
    describe('mergeFusedPreviewOverlay & materializeMixedFusedPreviewOverlay', () => {
        test('merges layerUpdates, preserves non-overlapping sharedPreviewTargets, and deduplicates kerningUpdates', () => {
            const base = mergeFusedPreviewOverlay(null, {
                layerUpdates: [
                    { glyphName: 'a', layerId: 'M1', layerData: { width: 500 } }
                ],
                sharedPreviewTargets: [
                    { glyphName: 'adieresis', layerId: 'M1' },
                    { glyphName: 'a', layerId: 'M1' }
                ],
                kerningUpdates: [
                    {
                        masterId: 'M1',
                        isRtl: false,
                        firstKey: 'a',
                        secondKey: 'v',
                        value: -20
                    }
                ],
                nonGlyphChangeHints: ['kerning-value']
            });
            expect(base.layerUpdates).toHaveLength(1);
            expect(base.sharedPreviewTargets).toEqual([
                { glyphName: 'adieresis', layerId: 'M1' }
            ]);
            expect(base.changedGlyphs).toEqual(['a', 'adieresis']);

            const merged = mergeFusedPreviewOverlay(base, {
                layerUpdates: [
                    { glyphName: 'a', layerId: 'M1', layerData: { width: 520 } }
                ],
                kerningUpdates: [
                    {
                        masterId: 'M1',
                        isRtl: false,
                        firstKey: 'a',
                        secondKey: 'v',
                        value: -35
                    }
                ],
                invalidateLayoutClosure: true
            });
            expect(merged.layerUpdates[0].layerData.width).toBe(520);
            expect(merged.kerningUpdates).toHaveLength(1);
            expect(merged.kerningUpdates[0].value).toBe(-35);
            expect(merged.invalidateLayoutClosure).toBe(true);
        });

        test('materializeMixedFusedPreviewOverlay materializes non-overlapping shared targets when layerUpdates exist or forceMaterialize=true', () => {
            const sharedOnly = mergeFusedPreviewOverlay(null, {
                sharedPreviewTargets: [{ glyphName: 'b', layerId: 'M1' }]
            });
            const unchanged = materializeMixedFusedPreviewOverlay(
                sharedOnly,
                () => [
                    { glyphName: 'b', layerId: 'M1', layerData: { width: 400 } }
                ],
                (d) => ({ ...d, normalized: true }),
                false
            );
            expect(unchanged).toBe(sharedOnly);

            const forced = materializeMixedFusedPreviewOverlay(
                sharedOnly,
                () => [
                    { glyphName: 'b', layerId: 'M1', layerData: { width: 400 } }
                ],
                (d) => ({ ...d, normalized: true }),
                true
            );
            expect(forced.sharedPreviewTargets).toBeUndefined();
            expect(forced.layerUpdates).toEqual([
                {
                    glyphName: 'b',
                    layerId: 'M1',
                    layerData: { width: 400, normalized: true }
                }
            ]);
        });
    });

    describe('classifyEditingCompileRequest', () => {
        test('classifies mouse-drag, keyboard, remote, station-reinterpolate-batch, and unknown sources', () => {
            expect(
                classifyEditingCompileRequest({
                    changeSource: 'mouse-drag-outline',
                    editType: 'outline',
                    dataFreshnessMode: 'live-drag-worker-preview'
                })
            ).toEqual({
                changeSource: 'mouse-drag-outline',
                editType: 'outline',
                dataFreshnessMode: 'live-drag-worker-preview',
                compileSource: 'mouse-drag-outline',
                isMouseDragSource: true,
                isKeyboardSource: false,
                isIncrementalEditingCompile: true,
                hasExplicitWorkerFreshness: true
            });

            expect(
                classifyEditingCompileRequest({
                    changeSource: 'keyboard-nudge',
                    editType: 'outline',
                    dataFreshnessMode: null
                })
            ).toMatchObject({
                isMouseDragSource: false,
                isKeyboardSource: true,
                isIncrementalEditingCompile: true,
                hasExplicitWorkerFreshness: false
            });

            expect(
                classifyEditingCompileRequest({
                    changeSource: 'remote-collab',
                    editType: null,
                    dataFreshnessMode: 'authoritative-worker-yjs'
                })
            ).toMatchObject({
                isIncrementalEditingCompile: true,
                hasExplicitWorkerFreshness: true
            });

            expect(
                classifyEditingCompileRequest({
                    changeSource: 'station-reinterpolate-batch',
                    editType: null,
                    dataFreshnessMode: null
                }).isIncrementalEditingCompile
            ).toBe(true);

            expect(
                classifyEditingCompileRequest({
                    changeSource: null,
                    editType: null,
                    dataFreshnessMode: null
                })
            ).toMatchObject({
                compileSource: 'unknown',
                isIncrementalEditingCompile: false,
                hasExplicitWorkerFreshness: false
            });
        });
    });

    describe('shouldSyncCanonicalJsonBeforeEditingCompile', () => {
        const base = {
            isIncrementalEditingCompile: false,
            wasJsonStale: false,
            hasExplicitWorkerFreshness: false,
            canUseIncrementalDirtyDrawingPatch: false,
            isMouseDragSource: false,
            isOpenSessionActive: false,
            hasWorkerCacheDocument: false,
            hasPendingWorkerDocumentSync: false,
            lastChangeSource: null,
            incrementalChangeSource: null
        };

        test('syncs for non-incremental compile without skip conditions', () => {
            expect(
                shouldSyncCanonicalJsonBeforeEditingCompile(base).shouldSync
            ).toBe(true);
        });

        test('skips sync for explicit worker freshness, startup compile with worker doc, text-input typing, and active mouse drag with dirty patch', () => {
            expect(
                shouldSyncCanonicalJsonBeforeEditingCompile({
                    ...base,
                    wasJsonStale: true,
                    hasExplicitWorkerFreshness: true
                }).shouldSync
            ).toBe(false);

            expect(
                shouldSyncCanonicalJsonBeforeEditingCompile({
                    ...base,
                    isIncrementalEditingCompile: true,
                    wasJsonStale: true,
                    canUseIncrementalDirtyDrawingPatch: true,
                    isMouseDragSource: true
                })
            ).toMatchObject({
                shouldSync: false,
                canKeepStaleJsonDuringActiveMouseDrag: true
            });

            expect(
                shouldSyncCanonicalJsonBeforeEditingCompile({
                    ...base,
                    isOpenSessionActive: true,
                    hasPendingWorkerDocumentSync: true
                })
            ).toMatchObject({
                shouldSync: false,
                canSkipForStartupCompile: true
            });

            expect(
                shouldSyncCanonicalJsonBeforeEditingCompile({
                    ...base,
                    lastChangeSource: 'text-input',
                    hasWorkerCacheDocument: true
                })
            ).toMatchObject({
                shouldSync: false,
                canSkipForTextInput: true
            });
        });

        test('syncs when JSON is stale on incremental non-drag compile without explicit worker freshness', () => {
            expect(
                shouldSyncCanonicalJsonBeforeEditingCompile({
                    ...base,
                    isIncrementalEditingCompile: true,
                    wasJsonStale: true
                }).shouldSync
            ).toBe(true);
        });
    });

    describe('resolveCompileFilterAndPreviewOverlays', () => {
        const collectTargets = (targets) =>
            targets.map((t) => ({
                glyphName: t.glyphName,
                layerId: t.layerId,
                layerData: { width: 333 }
            }));
        const normalizeDrawing = (d) => ({ ...d, normalized: true });

        test('clears staged overlays on authoritative compile unless latest revision is live-drag preview', () => {
            const pending = mergeFusedPreviewOverlay(null, {
                layerUpdates: [
                    { glyphName: 'a', layerId: 'M1', layerData: { width: 500 } }
                ]
            });
            const cleared = resolveCompileFilterAndPreviewOverlays({
                dataFreshnessModeAtRequest: 'authoritative-worker-yjs',
                latestFreshnessMode: 'authoritative-worker-yjs',
                pendingFusedPreviewOverlay: pending,
                stagedNonFusedPreviewOverlay: pending,
                filterDrawingUpdates: [],
                collectTargets,
                normalizeDrawing
            });
            expect(cleared.shouldClearStagedOverlays).toBe(true);
            expect(cleared.fusedPreviewOverlay).toBeNull();
            expect(cleared.compileFilterOverlay).toBeUndefined();

            const kept = resolveCompileFilterAndPreviewOverlays({
                dataFreshnessModeAtRequest: 'authoritative-worker-yjs',
                latestFreshnessMode: 'live-drag-worker-preview',
                pendingFusedPreviewOverlay: pending,
                stagedNonFusedPreviewOverlay: pending,
                filterDrawingUpdates: [],
                collectTargets,
                normalizeDrawing
            });
            expect(kept.shouldClearStagedOverlays).toBe(false);
            expect(kept.fusedPreviewOverlay).toBeNull();
        });

        test('emits standalone compileFilterOverlay when no live preview overlay is active', () => {
            const res = resolveCompileFilterAndPreviewOverlays({
                dataFreshnessModeAtRequest: 'authoritative-worker-yjs',
                latestFreshnessMode: 'authoritative-worker-yjs',
                pendingFusedPreviewOverlay: null,
                stagedNonFusedPreviewOverlay: null,
                filterDrawingUpdates: [
                    { glyphName: 'a', layerId: 'M1', layerData: { width: 480 } }
                ],
                collectTargets,
                normalizeDrawing
            });
            expect(res.fusedPreviewOverlay).toBeNull();
            expect(res.compileFilterOverlay).toEqual({
                layerUpdates: [
                    { glyphName: 'a', layerId: 'M1', layerData: { width: 480 } }
                ],
                changedGlyphs: ['a'],
                nonGlyphChangeHints: ['compile-filter'],
                layerTargets: [{ glyphName: 'a', layerId: 'M1' }],
                invalidateLayoutClosure: true
            });
        });

        test('CW-263: merges compileFilter updates underneath live preview so live preview wins per glyph/layer', () => {
            const staged = mergeFusedPreviewOverlay(null, {
                layerUpdates: [
                    { glyphName: 'a', layerId: 'M1', layerData: { width: 555 } }
                ],
                sharedPreviewTargets: [
                    { glyphName: 'adieresis', layerId: 'M1' }
                ]
            });
            const res = resolveCompileFilterAndPreviewOverlays({
                dataFreshnessModeAtRequest: 'live-drag-worker-preview',
                latestFreshnessMode: 'live-drag-worker-preview',
                pendingFusedPreviewOverlay: null,
                stagedNonFusedPreviewOverlay: staged,
                filterDrawingUpdates: [
                    {
                        glyphName: 'a',
                        layerId: 'M1',
                        layerData: { width: 111 }
                    },
                    { glyphName: 'b', layerId: 'M1', layerData: { width: 222 } }
                ],
                collectTargets,
                normalizeDrawing
            });
            expect(res.compileFilterOverlay).toBeUndefined();
            expect(
                res.fusedPreviewOverlay.sharedPreviewTargets
            ).toBeUndefined();
            const byGlyph = Object.fromEntries(
                res.fusedPreviewOverlay.layerUpdates.map((u) => [
                    u.glyphName,
                    u.layerData.width
                ])
            );
            expect(byGlyph).toEqual({
                a: 555,
                b: 222,
                adieresis: 333
            });
        });
    });

    describe('canSkipAnchorGposForLiveDrag', () => {
        test('returns true only when editing a non-mark off-run anchor without kerning updates or shaped mark overlap', () => {
            expect(
                canSkipAnchorGposForLiveDrag({
                    dataFreshnessModeAtRequest: 'live-drag-worker-preview',
                    editTypeAtRequest: 'anchor',
                    hasKerningUpdates: false,
                    sourceGlyphName: 'a',
                    shapedGlyphNames: ['b', 'c'],
                    overlayChangedGlyphs: ['adieresis'],
                    isMarkGlyph: () => false
                })
            ).toBe(true);

            // Shaped run contains the edited glyph
            expect(
                canSkipAnchorGposForLiveDrag({
                    dataFreshnessModeAtRequest: 'live-drag-worker-preview',
                    editTypeAtRequest: 'anchor',
                    hasKerningUpdates: false,
                    sourceGlyphName: 'a',
                    shapedGlyphNames: ['a', 'b'],
                    overlayChangedGlyphs: [],
                    isMarkGlyph: () => false
                })
            ).toBe(false);

            // CW-30: overlay composite appears in shaped run alongside a mark
            expect(
                canSkipAnchorGposForLiveDrag({
                    dataFreshnessModeAtRequest: 'live-drag-worker-preview',
                    editTypeAtRequest: 'anchor',
                    hasKerningUpdates: false,
                    sourceGlyphName: 'a',
                    shapedGlyphNames: ['adieresis', 'acutecomb'],
                    overlayChangedGlyphs: ['adieresis'],
                    isMarkGlyph: (n) => n === 'acutecomb'
                })
            ).toBe(false);

            // Source glyph itself is a mark
            expect(
                canSkipAnchorGposForLiveDrag({
                    dataFreshnessModeAtRequest: 'live-drag-worker-preview',
                    editTypeAtRequest: 'anchor',
                    hasKerningUpdates: false,
                    sourceGlyphName: 'acutecomb',
                    shapedGlyphNames: ['b'],
                    overlayChangedGlyphs: [],
                    isMarkGlyph: (n) => n === 'acutecomb'
                })
            ).toBe(false);
        });
    });

    describe('evaluateEditingCompileResultStaleness', () => {
        test('accepts matching revision, newer live-drag preview, and newer kerning-only progress; rejects older superseded results', () => {
            expect(
                evaluateEditingCompileResultStaleness({
                    responseRevisionKey: '5',
                    currentRevisionKey: '5',
                    dataFreshnessModeAtRequest: 'authoritative-worker-yjs',
                    compilationMode: 'full',
                    lastAppliedLivePreviewRevision: 4,
                    lastAppliedEditingRevision: 4
                }).isStale
            ).toBe(false);

            expect(
                evaluateEditingCompileResultStaleness({
                    responseRevisionKey: '5',
                    currentRevisionKey: '6',
                    dataFreshnessModeAtRequest: 'authoritative-worker-yjs',
                    compilationMode: 'full',
                    lastAppliedLivePreviewRevision: 4,
                    lastAppliedEditingRevision: 4
                }).isStale
            ).toBe(true);

            expect(
                evaluateEditingCompileResultStaleness({
                    responseRevisionKey: '5',
                    currentRevisionKey: '6',
                    dataFreshnessModeAtRequest: 'live-drag-worker-preview',
                    compilationMode: 'outline-only',
                    lastAppliedLivePreviewRevision: 4,
                    lastAppliedEditingRevision: 4
                })
            ).toMatchObject({
                isStale: false,
                mayApplyLivePreview: true
            });

            expect(
                evaluateEditingCompileResultStaleness({
                    responseRevisionKey: '5',
                    currentRevisionKey: '6',
                    dataFreshnessModeAtRequest: 'authoritative-worker-yjs',
                    compilationMode: 'kerning-only',
                    lastAppliedLivePreviewRevision: 4,
                    lastAppliedEditingRevision: 4
                })
            ).toMatchObject({
                isStale: false,
                mayApplyKerningProgress: true
            });
        });
    });
});
