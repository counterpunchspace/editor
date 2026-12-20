/**
 * Cycle 40 Wave 1 unit tests (PM-332 + CW-302, PM-334, PM-337, PM-338).
 */

const {
    shouldInvalidateLayoutClosureForCommittedEntries
} = require('../js/committed-change-policy');
const { fontCompilation } = require('../js/font-compilation');
const { Font } = require('../js/babelfont-model');
const rustDocStore = require('../js/rust-doc-store');
const {
    buildCascadingRecompositionOperations
} = require('../js/change-bridge-init');

describe('Cycle 40 Wave 1 — Peak Commit/Undo/Redo Optimizations', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('PM-332 + CW-302: pure glyph-root add & cache-neutral mirrorYjsUpdate', () => {
        test('shouldInvalidateLayoutClosureForCommittedEntries returns false for pure empty glyph-root add, true for component add or remove', () => {
            expect(
                shouldInvalidateLayoutClosureForCommittedEntries([
                    {
                        path: 'glyphs.newGlyph',
                        op: 'add',
                        oldValue: undefined,
                        newValue: {
                            name: 'newGlyph',
                            layers: [{ id: 'M1', width: 500, shapes: [] }]
                        }
                    }
                ])
            ).toBe(false);

            // Adding a glyph with a component reference must still invalidate closure.
            expect(
                shouldInvalidateLayoutClosureForCommittedEntries([
                    {
                        path: 'glyphs.newComp',
                        op: 'add',
                        oldValue: undefined,
                        newValue: {
                            name: 'newComp',
                            layers: [
                                {
                                    id: 'M1',
                                    width: 500,
                                    shapes: [{ Component: { reference: 'a' } }]
                                }
                            ]
                        }
                    }
                ])
            ).toBe(true);

            // PM-343: pure glyph-root removal lets Rust check subset/FEA/topology
            // instead of eagerly invalidating layout closure.
            expect(
                shouldInvalidateLayoutClosureForCommittedEntries([
                    {
                        path: 'glyphs.oldGlyph',
                        op: 'remove',
                        oldValue: { name: 'oldGlyph', layers: [] },
                        newValue: undefined
                    }
                ])
            ).toBe(false);
        });

        test('fontCompilation.mirrorYjsUpdate skips pure cache-neutral hints and forwards invalidateLayoutClosure', async () => {
            jest.spyOn(
                fontCompilation,
                'hasSeededWorkerDocuments'
            ).mockReturnValue(true);
            jest.spyOn(
                fontCompilation,
                'isSharedMemoryUnifiedMode'
            ).mockReturnValue(true);
            const syncSpy = jest
                .spyOn(fontCompilation, 'syncSharedFont')
                .mockResolvedValue(true);

            await fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([1]),
                documentId: 'font-core',
                changedGlyphs: [],
                nonGlyphChangeHints: ['cache-neutral'],
                glyphRenames: [],
                invalidateLayoutClosure: false
            });
            expect(syncSpy).not.toHaveBeenCalled();

            await fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([2]),
                documentId: 'glyph:abc',
                changedGlyphs: ['a'],
                nonGlyphChangeHints: [],
                glyphRenames: [],
                invalidateLayoutClosure: true,
                skipPublish: true
            });
            expect(syncSpy).toHaveBeenCalledWith({
                changedGlyphs: ['a'],
                metaChanged: false,
                invalidateLayoutClosure: true,
                skipPublish: true
            });
        });
    });

    describe('PM-334: consumeLastFlushedMetricsKeyTargets skips duplicate finalizer cascade', () => {
        const origFontManager = window.fontManager;

        afterEach(() => {
            window.fontManager = origFontManager;
        });

        test('Font records flushed targets once and buildCascadingRecompositionOperations skips runRustRecomposeCascadeWithDiff for already-flushed targets', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    { id: 'M1', name: { dflt: 'Regular' }, location: {} }
                ],
                instances: [],
                glyphs: [
                    {
                        name: 'a',
                        category: 'Base',
                        codepoints: [97],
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
                ]
            });

            font.deferMetricsKeyRecompute('a', 'M1');
            font.flushDeferredMetricsKeyRecomputes();

            // Set up fontManager so buildCascadingRecompositionOperations inspects `font`.
            window.fontManager = {
                currentFont: { fontModel: font }
            };
            const cascadeSpy = jest.spyOn(
                rustDocStore,
                'runRustRecomposeCascadeWithDiff'
            );

            const ops = buildCascadingRecompositionOperations({}, [
                {
                    op: 'set',
                    path: ['glyphs', 'a', 'layers', 'M1', 'width'],
                    applyPath: ['glyphs', 'a', 'layers', 'M1', 'width'],
                    oldValue: 500,
                    newValue: 520,
                    applyOldValue: 500,
                    applyNewValue: 520
                }
            ]);

            expect(ops).toEqual([]);
            expect(cascadeSpy).not.toHaveBeenCalled();
            // Flushed targets were consumed and cleared on first read.
            expect(font.consumeLastFlushedMetricsKeyTargets()).toBeNull();
        });

        test('clearDeferredMetricsKeyRecomputes clears last flushed targets', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    { id: 'M1', name: { dflt: 'Regular' }, location: {} }
                ],
                instances: [],
                glyphs: [
                    {
                        name: 'a',
                        category: 'Base',
                        codepoints: [97],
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
                ]
            });
            font.deferMetricsKeyRecompute('a', 'M1');
            font.flushDeferredMetricsKeyRecomputes();
            font.clearDeferredMetricsKeyRecomputes();
            expect(font.consumeLastFlushedMetricsKeyTargets()).toBeNull();
        });
    });
});
