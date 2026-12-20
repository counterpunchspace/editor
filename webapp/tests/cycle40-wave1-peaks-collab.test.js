import * as Y from '../js/rust-yrs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { computeDrawingRecompositionClosure } from '../js/recomposition-closure';
import {
    getActiveHistoryItemsAfter,
    getActiveHistoryItemsAfterReadOnly,
    getEarlierHistoryItemsWithChangedStateSince,
    getEarlierHistoryItemsWithChangedStateSinceReadOnly
} from '../js/change-log';
import {
    FONT_CORE_DOCUMENT_ID,
    GLYPH_REVISIONS_KEY
} from '../js/filesystem-plugins/cloud-document-set';

describe('Cycle 40 Wave 1 — Peak Commit/Undo/Redo Optimizations', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('PM-333: _catalogGenerationForGlyphId reads generation from Y.Doc in O(1) without serializing full catalog', () => {
        const engine = new PatchSyncEngine();
        try {
            engine.initFromJson({
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: 'Regular', location: {} }],
                glyphs: [
                    {
                        id: 'g-a',
                        name: 'a',
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    }
                ],
                glyphCatalog: {
                    'g-a': { name: 'a', generation: 7, deleted: false }
                }
            });
            expect(engine._catalogGenerationForGlyphId('g-a')).toBe(7);
            expect(
                engine._catalogGenerationForGlyphId('missing')
            ).toBeUndefined();
        } finally {
            engine.destroy();
        }
    });

    test('PM-336: computeDrawingRecompositionClosure exposes mutatedGlyphNames excluding unmutated dependents', () => {
        const mkDrawing = (id, auto) => ({
            id,
            isAutomaticAlignedDrawing: () => auto,
            getMatchingDrawingOnGlyph: () => null
        });
        const drawings = {
            a: mkDrawing('M1', false),
            agrave: mkDrawing('M1', true),
            aacute: mkDrawing('M1', true),
            b: mkDrawing('M1', false)
        };
        const fontModel = {
            findGlyph: (name) =>
                drawings[name]
                    ? {
                          name,
                          findDrawingById: (id) =>
                              drawings[name].id === id ? drawings[name] : null,
                          layers: [{ id: 'M1' }]
                      }
                    : null,
            // Only `agrave` actually mutated; `aacute` and `b` are transitive dependents that did not mutate.
            rebuildAutomaticCompositesForGlyphs: () => new Set(['agrave']),
            recomputeMetricsKeys: () => new Set(),
            collectComponentDependentGlyphs: () =>
                new Set(['agrave', 'aacute']),
            collectMetricsKeyDependentGlyphs: () => new Set(['b'])
        };
        const closure = computeDrawingRecompositionClosure({
            sourceTargets: [{ glyphName: 'a', layerId: 'M1' }],
            editKinds: new Set(['outline', 'sidebearing']),
            scope: 'all',
            fontModel,
            activeDrawingId: 'M1',
            sourceGlyphName: 'a'
        });
        expect(closure.mutatedGlyphNames).toBeInstanceOf(Set);
        expect([...closure.mutatedGlyphNames]).toEqual(['agrave']);
        expect(closure.recomposeGlyphNames.has('agrave')).toBe(true);
        expect(closure.recomposeGlyphNames.has('b')).toBe(true);
    });

    test('PM-336: _persistSettledReplayTarget marks persisted target in syncedTargets instead of deleting it', () => {
        const engine = Object.create(PatchSyncEngine.prototype);
        engine._applySettledDrawingFromFontJson = jest.fn(() => true);
        engine._historyReplaySession = { kind: 'idle' };
        const seen = new Set();
        const written = [];
        const syncedTargets = new Set();
        engine._persistSettledReplayTarget(
            { glyphName: 'agrave', layerId: 'M1' },
            seen,
            written,
            syncedTargets,
            false
        );
        expect(written).toEqual([{ glyphName: 'agrave', layerId: 'M1' }]);
        expect(syncedTargets.has('agrave\0M1')).toBe(true);
    });

    test('PM-339: _isFontCoreGlyphRevisionsOnlyUpdate distinguishes glyphRevisions-only updates from font metadata updates', () => {
        const engine = new PatchSyncEngine();
        try {
            engine.initFromJson({
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: 'Regular', location: {} }],
                glyphs: []
            });
            const revDoc = new Y.Doc();
            let revUpdate = null;
            revDoc.on('update', (u) => {
                revUpdate = u;
            });
            revDoc.transact(() => {
                revDoc.getMap(GLYPH_REVISIONS_KEY).set('g-1', 'author:1');
            });
            expect(engine._isFontCoreGlyphRevisionsOnlyUpdate(revUpdate)).toBe(
                true
            );

            const metaDoc = new Y.Doc();
            let metaUpdate = null;
            metaDoc.on('update', (u) => {
                metaUpdate = u;
            });
            metaDoc.transact(() => {
                metaDoc.getMap('font').set('upm', 2000);
            });
            expect(engine._isFontCoreGlyphRevisionsOnlyUpdate(metaUpdate)).toBe(
                false
            );
            revDoc.destroy();
            metaDoc.destroy();
        } finally {
            engine.destroy();
        }
    });

    test('PM-339: _noteDependentTargetsOnHistoryEntry propagates compileChangeSource and compileEditType from semanticChangeLogEntries[0]', () => {
        const engine = new PatchSyncEngine();
        try {
            engine.initFromJson({
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: 'Regular', location: {} }],
                glyphs: []
            });
            engine._changeLog.push({
                id: 'e-1',
                historyItemId: 'h-1',
                historyAction: 'undo',
                timestamp: 1,
                windowId: 'main',
                op: 'set',
                path: 'glyphs.a:layers.M1',
                compileChangeSource: null,
                compileEditType: null,
                semanticChangeLogEntries: [
                    {
                        id: 's-1',
                        historyItemId: 'h-1',
                        historyAction: 'undo',
                        timestamp: 1,
                        windowId: 'main',
                        op: 'set',
                        path: 'glyphs.a:layers.M1',
                        compileChangeSource: 'outline-edit',
                        compileEditType: 'outline'
                    }
                ]
            });
            engine._noteDependentTargetsOnHistoryEntry(0, [
                { glyphName: 'agrave', layerId: 'M1' }
            ]);
            const subs = engine._changeLog[0].semanticChangeLogEntries;
            const depSub = subs.find(
                (s) =>
                    Array.isArray(s.workerReplayTargets) &&
                    s.workerReplayTargets.some(
                        (t) => t.glyphName === 'agrave' && t.layerId === 'M1'
                    )
            );
            expect(depSub).toBeDefined();
            expect(depSub.compileChangeSource).toBe('outline-edit');
            expect(depSub.compileEditType).toBe('outline');
        } finally {
            engine.destroy();
        }
    });

    test('PM-339: read-only history item helpers match stripped helpers without cloning', () => {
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
                newValue: 520
            },
            {
                id: 'e2',
                historyItemId: 'h2',
                historyAction: 'change',
                timestamp: 2,
                windowId: 'main',
                op: 'replace',
                path: 'glyphs.b:layers.M1.width',
                oldValue: 600,
                newValue: 610
            },
            {
                id: 'e3',
                historyItemId: 'h3',
                historyAction: 'undo',
                targetHistoryItemId: 'h1',
                timestamp: 3,
                windowId: 'main',
                op: 'replace',
                path: 'glyphs.a:layers.M1.width',
                oldValue: 520,
                newValue: 500
            }
        ];
        const strippedAfter = getActiveHistoryItemsAfter(
            entries,
            0,
            'transitionSeq',
            'none'
        );
        const roAfter = getActiveHistoryItemsAfterReadOnly(
            entries,
            0,
            'transitionSeq',
            'none'
        );
        expect(roAfter.map((i) => i.id)).toEqual(
            strippedAfter.map((i) => i.id)
        );
        const strippedChanged = getEarlierHistoryItemsWithChangedStateSince(
            entries,
            1,
            'h2'
        );
        const roChanged = getEarlierHistoryItemsWithChangedStateSinceReadOnly(
            entries,
            1,
            'h2'
        );
        expect(roChanged.map((i) => i.id)).toEqual(
            strippedChanged.map((i) => i.id)
        );
        expect(roChanged.map((i) => i.id)).toEqual(['h1']);
    });
});
