import { Font } from '../js/babelfont-model';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    getActiveHistoryItemsAfterReadOnly,
    getEarlierHistoryItemsWithChangedStateSinceReadOnly
} from '../js/change-log';
import { shouldInvalidateLayoutClosureForCommittedEntries } from '../js/committed-change-policy';
import { computeDrawingRecompositionClosure } from '../js/recomposition-closure';

describe('Cycle 41 Wave 1 — Peak Commit/Undo/Redo & P1 Bugfixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('PM-341: flushDeferredMetricsKeyRecomputes clears stale _lastFlushedMetricsKeyTargets and endTransaction consumes on abort/finally', () => {
        const font = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: []
        });
        // Simulate stale targets left over from a prior transaction
        font._lastFlushedMetricsKeyTargets = new Set(['a\0M1']);
        // Calling flush with no pending recomputes must clear the stale targets
        font.flushDeferredMetricsKeyRecomputes();
        expect(font.consumeLastFlushedMetricsKeyTargets()).toBeNull();

        // Also verify PatchSyncEngine.endTransaction clears targets in finally even when commit has 0 ops
        const origFM = window.fontManager;
        const consumeSpy = jest.fn(() => null);
        const flushSpy = jest.fn();
        window.fontManager = {
            currentFont: {
                fontModel: {
                    flushDeferredMetricsKeyRecomputes: flushSpy,
                    consumeLastFlushedMetricsKeyTargets: consumeSpy,
                    clearDeferredMetricsKeyRecomputes: jest.fn()
                }
            }
        };
        const engine = new PatchSyncEngine();
        try {
            engine.initFromJson({
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: 'Regular', location: {} }],
                glyphs: []
            });
            engine.beginTransaction('empty-tx', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            engine.endTransaction();
            expect(flushSpy).toHaveBeenCalledTimes(1);
            expect(consumeSpy).toHaveBeenCalledTimes(1);
        } finally {
            engine.destroy();
            window.fontManager = origFM;
        }
    });

    test('PM-342: read-only history helpers materialize fresh touchedPaths after incremental entries grow touchedPathSet', () => {
        const entries = [
            {
                id: 'e1',
                historyItemId: 'h1',
                historyAction: 'change',
                timestamp: 1,
                windowId: 'main',
                op: 'replace',
                path: 'glyphs.a:layers.M1.width',
                oldValue: 500,
                newValue: 510
            }
        ];
        // First query populates cached HistoryState and materializes touchedPaths for h1
        const first = getActiveHistoryItemsAfterReadOnly(
            entries,
            -1,
            'transitionSeq',
            'none'
        );
        expect(first[0].touchedPaths).toEqual(['glyphs.a:layers.M1.width']);

        // Append a second entry belonging to the same historyItemId `h1`
        entries.push({
            id: 'e2',
            historyItemId: 'h1',
            historyAction: 'change',
            timestamp: 2,
            windowId: 'main',
            op: 'replace',
            path: 'glyphs.a:layers.M1.shapes',
            oldValue: [],
            newValue: []
        });
        const second = getActiveHistoryItemsAfterReadOnly(
            entries,
            -1,
            'transitionSeq',
            'none'
        );
        expect(second[0].touchedPaths).toEqual([
            'glyphs.a:layers.M1.width',
            'glyphs.a:layers.M1.shapes'
        ]);

        // Also verify getEarlierHistoryItemsWithChangedStateSinceReadOnly materializes touchedPaths
        entries.push(
            {
                id: 'e3',
                historyItemId: 'h2',
                historyAction: 'change',
                timestamp: 3,
                windowId: 'main',
                op: 'replace',
                path: 'glyphs.b:layers.M1.width',
                oldValue: 400,
                newValue: 420
            },
            {
                id: 'e4',
                historyItemId: 'h3',
                historyAction: 'undo',
                targetHistoryItemId: 'h1',
                timestamp: 4,
                windowId: 'main',
                op: 'replace',
                path: 'glyphs.a:layers.M1.width',
                oldValue: 510,
                newValue: 500
            }
        );
        const changed = getEarlierHistoryItemsWithChangedStateSinceReadOnly(
            entries,
            2,
            'h2'
        );
        expect(changed.length).toBe(1);
        expect(changed[0].touchedPaths).toEqual([
            'glyphs.a:layers.M1.width',
            'glyphs.a:layers.M1.shapes'
        ]);
    });

    test('PM-343: pure glyph-root remove without component additions does not invalidate layout closure', () => {
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([
                {
                    op: 'remove',
                    path: 'glyphs.unusedGlyph',
                    oldValue: { name: 'unusedGlyph', layers: [] }
                }
            ])
        ).toBe(false);
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([
                {
                    op: 'add',
                    path: 'glyphs.newGlyph',
                    newValue: { name: 'newGlyph', layers: [] }
                }
            ])
        ).toBe(false);
        // Features edits still invalidate layout closure
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([
                {
                    op: 'replace',
                    path: 'features',
                    oldValue: '',
                    newValue: 'feature liga { sub f i by fi; } liga;'
                }
            ])
        ).toBe(true);
    });

    test('PM-344: computeDrawingRecompositionClosure skips redundant recomputeMetricsKeys on Rust-backed Font and scopes single-station fallback', () => {
        const mkDrawing = (id, stationId) => ({
            id,
            isAutomaticAlignedDrawing: () => false,
            getMatchingDrawingOnGlyph: () => null,
            getStation: () => (stationId ? { id: stationId } : null)
        });
        const rebuildSpy = jest.fn(() => new Set(['agrave']));
        const metricsSpy = jest.fn(() => new Set(['b']));

        // Rust-backed font where rebuildAutomaticCompositesForGlyphs ran unified Rust cascade
        const rustFontModel = {
            docHandle: 42,
            consumeLastAutomaticCompositeRebuildUsedRustCascade: () => true,
            collectMetricsKeyDependentGlyphs: jest.fn(() => new Set(['z'])),
            findGlyph: (name) => ({
                name,
                findDrawingById: (id) => mkDrawing(id, 'M1'),
                layers: [{ id: 'M1' }]
            }),
            rebuildAutomaticCompositesForGlyphs: rebuildSpy,
            recomputeMetricsKeys: metricsSpy
        };
        const rustClosure = computeDrawingRecompositionClosure({
            sourceTargets: [{ glyphName: 'a', layerId: 'M1' }],
            editKinds: new Set(['outline', 'sidebearing']),
            scope: 'all',
            fontModel: rustFontModel,
            activeDrawingId: 'M1',
            sourceGlyphName: 'a',
            onlyMutatedDependents: true
        });
        expect(rebuildSpy).toHaveBeenCalledTimes(1);
        expect(metricsSpy).not.toHaveBeenCalled();
        expect(
            rustFontModel.collectMetricsKeyDependentGlyphs
        ).not.toHaveBeenCalled();
        expect([...rustClosure.mutatedGlyphNames]).toEqual(['agrave']);

        // Sidebearing-only edit (no geom rebuild): recomputeMetricsKeys runs scoped to stationId
        rebuildSpy.mockClear();
        metricsSpy.mockClear();
        const mockFontModel = {
            findGlyph: (name) => ({
                name,
                findDrawingById: (id) => mkDrawing(id, 'M1'),
                layers: [{ id: 'M1' }]
            }),
            rebuildAutomaticCompositesForGlyphs: rebuildSpy,
            recomputeMetricsKeys: metricsSpy
        };
        computeDrawingRecompositionClosure({
            sourceTargets: [{ glyphName: 'a', layerId: 'M1' }],
            editKinds: new Set(['sidebearing']),
            scope: 'all',
            fontModel: mockFontModel,
            activeDrawingId: 'M1',
            sourceGlyphName: 'a'
        });
        expect(metricsSpy).toHaveBeenCalledTimes(1);
        expect(metricsSpy.mock.calls[0][1]).toMatchObject({
            skipInitialAutomaticCompositeRebuild: true
        });
    });

    test('PM-344 + PM-345: _recomputeMetricsKeysAfterReplay uses invalidateMetricsKeyDependencyEntries and deduplicates _patchGlyphFromYDoc', () => {
        const engine = Object.create(PatchSyncEngine.prototype);
        const invalidateMetricsSpy = jest.fn();
        const invalidateReverseSpy = jest.fn();
        const patchGlyphSpy = jest.fn();
        const fontModel = {
            invalidateMetricsKeyDependencyEntries: invalidateMetricsSpy,
            invalidateReverseComponentIndex: invalidateReverseSpy,
            recomputeMetricsKeys: jest.fn(() => new Set())
        };
        engine._prepareMetricsKeyReplay = () => ({
            fontModel,
            metadataGlyphNames: new Set(['a', 'b'])
        });
        engine._patchGlyphFromYDoc = patchGlyphSpy;
        engine.runWithoutRecording = (fn) => fn();
        engine._persistSettledReplayDrawingsForGlyphs = jest.fn(() => []);

        const patchedGlyphs = new Set(['a']);
        engine._recomputeMetricsKeysAfterReplay({}, new Set(), patchedGlyphs);

        // `a` was already patched, so only `b` is patched
        expect(patchGlyphSpy).toHaveBeenCalledTimes(1);
        expect(patchGlyphSpy).toHaveBeenCalledWith('b');
        expect(patchedGlyphs.has('b')).toBe(true);
        // Uses invalidateMetricsKeyDependencyEntries instead of invalidateReverseComponentIndex
        expect(invalidateMetricsSpy).toHaveBeenCalledTimes(1);
        expect(invalidateReverseSpy).not.toHaveBeenCalled();
    });

    test('PM-345: _applySettledDrawingFromFontJson uses prefetchedDrawingJson without duplicate _getFontJsonDrawing lookup', () => {
        const engine = Object.create(PatchSyncEngine.prototype);
        const getDrawingSpy = jest.fn();
        engine._getFontJsonDrawing = getDrawingSpy;
        engine._glyphMapForName = () => null;
        const result = engine._applySettledDrawingFromFontJson('a', 'M1', {
            id: 'M1',
            width: 500
        });
        expect(result).toBe(false);
        expect(getDrawingSpy).not.toHaveBeenCalled();
    });

    test('CT-163: _seedLinkedWorker seeds from shared memory even when fontCompilation is already initialized and fontManager.currentFont is still null', async () => {
        const { WindowSync } = require('../js/window-sync');
        const ws = Object.create(WindowSync.prototype);
        ws._destroyed = false;
        ws._fullStateBootstrap = {
            kind: 'receiving',
            generation: 1,
            seedDocuments: [],
            promise: Promise.resolve(),
            resolve: jest.fn(),
            reject: jest.fn()
        };
        ws._setFullStateBootstrap = (next) => {
            ws._fullStateBootstrap = next;
        };
        ws._resolveFullStateBootstrap = jest.fn(() => {
            ws._fullStateBootstrap = { kind: 'applied' };
        });

        const seedFromSharedMemory = jest.fn(async () => undefined);
        const prevFontCompilation = window.fontCompilation;
        const prevFontManager = window.fontManager;
        window.fontCompilation = {
            isInitialized: true,
            isSharedMemoryUnifiedMode: () => true,
            seedWorkerFromSharedMemory: seedFromSharedMemory,
            setWorkerCacheDocumentReady: jest.fn()
        };
        window.fontManager = { currentFont: null };

        try {
            ws._seedLinkedWorker();
            await new Promise((r) => setTimeout(r, 0));
            expect(seedFromSharedMemory).toHaveBeenCalledTimes(1);
            expect(ws._resolveFullStateBootstrap).toHaveBeenCalledWith(null);
            expect(ws._fullStateBootstrap.kind).toBe('applied');
        } finally {
            window.fontCompilation = prevFontCompilation;
            window.fontManager = prevFontManager;
        }
    });
});
