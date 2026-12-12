/**
 * Mega-Round 19 sync, font-model & live-drag hardening/efficiency regression tests:
 *  1. #1135.1: `Font.collectMetricsKeyDependencyEntries` caches empty `[]` on
 *     fonts without metrics keys and invalidates cleanly when a key is added.
 *  2. #1135.2: `Font.rebuildAutomaticCompositesForKerningGroupMembership`
 *     handles single-use iterators/generators across multiple glyphs/drawings
 *     and `usesAutomaticLigatureKerningGroupMembership` fast-paths `Set` inputs.
 *  3. #1135.3: `_applyDocumentCheckpoint` skips `_fontJson` rebuild and
 *     `_emitAfterSync` on no-op checkpoints for already-loaded core/live glyphs,
 *     while still materializing dormant/unmodeled glyphs and applying real updates.
 *  4. #1135.4: `encodeDocumentStateVector` and `hasLoadedDocumentState` do not
 *     wake dormant glyph shards from `_dormantGlyphStates`.
 *  5. #1135.5: `LiveDragEditFunnel.queueKeyboardPreview` catches synchronous
 *     throws in `request.prepare()`, calls `onError`, and clears compile context.
 *  6. #1135.6: `collectMetricsKeyDependentGlyphs` and
 *     `collectMetricsKeyPrerequisiteGlyphs` return exact transitive sets via
 *     the cached lookup.
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { Font } from '../js/babelfont-model';
import { LiveDragEditFunnel } from '../js/live-drag-edit-funnel';
import { createLogEntry, resolveHistoryTargetItem } from '../js/change-log';

function makeFontJson(overrides = {}) {
    return {
        upm: 1000,
        axes: [
            {
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 100,
                default: 400,
                max: 900
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Light' },
                location: { wght: 100 },
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        features: {
            prefixes: {},
            classes: {},
            features: []
        },
        first_kern_groups: {},
        second_kern_groups: {},
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'L1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: [
                            {
                                id: 's1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 10,
                                        y: 20,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 100,
                                        y: 20,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 100,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'b',
                codepoints: [98],
                layers: [
                    {
                        id: 'L1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 450,
                        shapes: [
                            {
                                id: 's2',
                                closed: true,
                                nodes: [
                                    { id: 'n4', x: 20, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n5',
                                        x: 120,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n6',
                                        x: 120,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 19 sync, font-model & live-drag fixes (#1135)', () => {
    test('#1135.1: collectMetricsKeyDependencyEntries caches empty [] and invalidates on key add', () => {
        const font = new Font(makeFontJson());
        const buildSpy = jest.spyOn(font, '_buildMetricsKeyDependencyEntries');

        expect(font.collectMetricsKeyDependentGlyphs(['a']).size).toBe(0);
        expect(font.collectMetricsKeyDependentGlyphs(['b']).size).toBe(0);
        expect(font.collectMetricsKeyPrerequisiteGlyphs(['a']).size).toBe(0);
        expect(buildSpy).toHaveBeenCalledTimes(1);

        // Adding a metrics key invalidates the cache and triggers a rebuild.
        font.findGlyph('b').leftMetricsKey = '=a+10';
        const deps = font.collectMetricsKeyDependentGlyphs(['a']);
        expect(deps.has('b')).toBe(true);
        expect(buildSpy).toHaveBeenCalledTimes(2);

        // Subsequent calls reuse the populated cache.
        const prereqs = font.collectMetricsKeyPrerequisiteGlyphs(['b']);
        expect(prereqs.has('a')).toBe(true);
        expect(buildSpy).toHaveBeenCalledTimes(2);
    });

    test('#1135.2: rebuildAutomaticCompositesForKerningGroupMembership handles single-use generator', () => {
        const font = new Font(
            makeFontJson({
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Light' },
                        location: { wght: 100 },
                        metrics: {},
                        kerning: { '@G1:b': -40 }
                    }
                ],
                first_kern_groups: { G1: ['a'] },
                glyphs: [
                    ...makeFontJson().glyphs,
                    {
                        id: 'g-ab',
                        name: 'a_b',
                        codepoints: [],
                        layers: [
                            {
                                id: 'L1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 950,
                                shapes: [
                                    {
                                        id: 'c1',
                                        reference: 'a',
                                        transform: { translation: [0, 0] },
                                        format_specific: {
                                            'com.schriftgestalt.Glyphs.alignment': 1
                                        }
                                    },
                                    {
                                        id: 'c2',
                                        reference: 'b',
                                        transform: { translation: [500, 0] },
                                        format_specific: {
                                            'com.schriftgestalt.Glyphs.alignment': 1
                                        }
                                    }
                                ],
                                anchors: [],
                                guides: []
                            }
                        ]
                    }
                ]
            })
        );

        function* singleUseGlyphNames() {
            yield 'a';
        }

        const rebuilt =
            font.rebuildAutomaticCompositesForKerningGroupMembership(
                'first',
                singleUseGlyphNames()
            );
        expect(rebuilt.has('a_b')).toBe(true);
        const abDrawing = font.findGlyph('a_b').findDrawingById('L1');
        // Second component shifted by kerning -40 (500 - 40 = 460).
        expect(abDrawing.components[1].transform.translation[0]).toBe(460);
    });

    test('#1135.3: applyDocumentCatchUp skips rebuild/afterSync on no-op catch-up while preserving dormant materialization & explicit checkpoints', () => {
        const engine = new PatchSyncEngine();
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);
        engine._stateLoadedDocumentIds.add('font-core');
        const glyphADocId = engine.glyphDocumentIdForName('a');
        engine._stateLoadedDocumentIds.add(glyphADocId);

        let afterSyncCount = 0;
        engine.onAfterSync(() => {
            afterSyncCount += 1;
        });
        const rehydrateSpy = jest.spyOn(
            engine,
            '_rehydrateEntireFontJsonFromYDoc'
        );

        // No-op core catch-up: already loaded, no new Yjs ops.
        const coreState = engine.encodeDocumentState('font-core');
        engine.applyDocumentCatchUp('font-core', coreState);
        expect(rehydrateSpy).not.toHaveBeenCalled();
        expect(afterSyncCount).toBe(0);

        // No-op live glyph catch-up: already loaded and modeled, no new Yjs ops.
        const glyphState = engine.encodeDocumentState(glyphADocId);
        engine.applyDocumentCatchUp(glyphADocId, glyphState);
        expect(afterSyncCount).toBe(0);

        // Unmodeled dormant glyph catch-up: must materialize back into _fontJson & emit afterSync even if Y.Doc bytes match.
        engine._evictIdleLiveGlyphDocs(0);
        expect(
            [...engine._glyphShards.values()].filter(
                (s) => s.kind === 'dormant'
            ).length
        ).toBeGreaterThan(0);
        engine.getDocView().glyphs = engine
            .getDocView()
            .glyphs.filter((g) => g.name !== 'a');
        engine._invalidateFontJsonGlyphIndex();
        engine.applyDocumentCatchUp(glyphADocId, glyphState);
        expect(afterSyncCount).toBe(1);
        expect(engine.getDocView().glyphs.some((g) => g.name === 'a')).toBe(
            true
        );

        // Direct applyDocumentCheckpoint still rehydrates explicitly (e.g. after direct yDoc mutation).
        engine.applyDocumentCheckpoint('font-core', coreState);
        expect(rehydrateSpy).toHaveBeenCalledTimes(1);
        expect(afterSyncCount).toBe(2);
        engine.destroy();
    });

    test('#1135.4: encodeDocumentStateVector and hasLoadedDocumentState do not wake dormant glyph shards', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());
        const glyphADocId = engine.glyphDocumentIdForName('a');
        const glyphAId = glyphADocId.slice('glyph:'.length);
        engine._stateLoadedDocumentIds.add(glyphADocId);

        const expectedSv = engine.encodeDocumentStateVector(glyphADocId);
        expect(expectedSv.length).toBeGreaterThan(0);

        // Compact all live glyph docs into _dormantGlyphStates.
        engine._evictIdleLiveGlyphDocs(0);
        expect(engine.getGlyphShardState(glyphAId)?.kind).toBe('dormant');

        // Both calls must succeed without waking the dormant glyph doc.
        expect(engine.hasLoadedDocumentState(glyphADocId)).toBe(true);
        const dormantSv = engine.encodeDocumentStateVector(glyphADocId);
        expect(Array.from(dormantSv)).toEqual(Array.from(expectedSv));
        expect(engine.getGlyphShardState(glyphAId)?.kind).toBe('dormant');

        // Sanity: matches Y.encodeStateVectorFromUpdate directly.
        expect(Array.from(dormantSv)).toEqual(
            Array.from(
                Y.encodeStateVectorFromUpdate(
                    engine.getGlyphShardState(glyphAId).bytes
                )
            )
        );
    });

    test('#1135.5: LiveDragEditFunnel.queueKeyboardPreview catches synchronous prepare() throws and clears compile context', () => {
        const previousFontManager = window.fontManager;
        const clearEditingCompileContext = jest.fn();
        window.fontManager = {
            lastChangeSource: 'keyboard-nudge',
            lastEditType: 'outline',
            clearEditingCompileContext
        };
        try {
            const funnel = new LiveDragEditFunnel();
            const onError = jest.fn();
            const run = jest.fn();

            expect(() => {
                funnel.queue({
                    kind: 'outline',
                    prepare: () => {
                        throw new Error('sync prepare boom');
                    },
                    run,
                    render: () => {},
                    compile: {
                        changeSource: 'keyboard-nudge',
                        editType: 'outline'
                    },
                    onError
                });
            }).not.toThrow();

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toBe('sync prepare boom');
            expect(clearEditingCompileContext).toHaveBeenCalledTimes(1);
            expect(run).not.toHaveBeenCalled();
        } finally {
            window.fontManager = previousFontManager;
        }
    });

    test('#1156: glyph-scoped canvas edit discards undone redo branch on all stations of that glyph', () => {
        const entries = [
            createLogEntry({
                timestamp: 1,
                windowId: 'w1',
                historyItemId: 'item-1',
                historyAction: 'change',
                transactionLabel: 'Delete point',
                op: 'set',
                undoScope: 'layer',
                undoSurfaceAffinity: 'canvas',
                originatingGlyphName: 'p',
                originatingLayerId: 'M2',
                path: 'glyphs.p:layers.M2:shapes.2.nodes',
                oldValue: [{ x: 0, y: 0 }],
                newValue: []
            }),
            createLogEntry({
                timestamp: 2,
                windowId: 'w1',
                historyItemId: 'item-undo-1',
                targetHistoryItemId: 'item-1',
                historyAction: 'undo',
                transactionLabel: 'Undo',
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.p:',
                oldValue: undefined,
                newValue: 'undo'
            })
        ];

        // Before the glyph-scoped edit, item-1 is redoable on p/M2.
        expect(
            resolveHistoryTargetItem(entries, {
                glyphName: 'p',
                layerId: 'M2',
                historyAction: 'redo',
                surface: 'canvas'
            })?.id
        ).toBe('item-1');

        // Same author makes a glyph-scoped canvas edit (e.g. glyph-property exported=false).
        entries.push(
            createLogEntry({
                timestamp: 3,
                windowId: 'w1',
                historyItemId: 'item-2',
                historyAction: 'change',
                transactionLabel: 'Set glyph property',
                op: 'set',
                undoScope: 'glyph',
                undoSurfaceAffinity: 'canvas',
                path: 'glyphs.p:exported',
                oldValue: true,
                newValue: false
            })
        );

        // The newer glyph-scoped edit belongs to every station of p, so p/M2 redo is discarded.
        expect(
            resolveHistoryTargetItem(entries, {
                glyphName: 'p',
                layerId: 'M2',
                historyAction: 'redo',
                surface: 'canvas'
            })
        ).toBeNull();
    });
});
