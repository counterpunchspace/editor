/**
 * Cycle 39 Wave 1 unit tests (PM-325, PM-326, PM-327, CW-298).
 */

const {
    CascadePreviewGate
} = require('../js/glyph-canvas/cascade-preview-gate');
const { Font } = require('../js/babelfont-model');
const rustDocStore = require('../js/rust-doc-store');
const { fontInterpolation } = require('../js/font-interpolation');

describe('Cycle 39 Wave 1 — App, Speed & Concurrency fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('PM-325: CascadePreviewGate expectedRevision & timeout tracking', () => {
        test('does not prematurely release when a stale revision N < expectedRevision N+1 arrives', () => {
            jest.useFakeTimers();
            const gate = new CascadePreviewGate();
            const onTimeout = jest.fn();

            gate.arm(200, onTimeout, 5);
            expect(gate.isPending).toBe(true);
            expect(gate.hasInFlightPreview).toBe(true);
            expect(gate.timedOut).toBe(false);

            gate.markDirty('sample-N+2');
            // Late preview rev 4 must NOT release the gate armed for rev 5.
            expect(gate.releaseIfRevisionAtLeast(4)).toBe(false);
            expect(gate.isPending).toBe(true);
            expect(gate.isDirty).toBe(true);

            // Matching revision 5 releases cleanly and returns coalesced event.
            const released = gate.consumeReleaseIfRevisionAtLeast(5);
            expect(released).toEqual({
                wasDirty: true,
                latestEvent: 'sample-N+2'
            });
            expect(gate.isPending).toBe(false);
            expect(gate.hasInFlightPreview).toBe(false);
            expect(onTimeout).not.toHaveBeenCalled();
        });

        test('tracks timedOut when fallback timer fires and resets on re-arm/reset', () => {
            jest.useFakeTimers();
            const gate = new CascadePreviewGate();
            const onTimeout = jest.fn();

            gate.arm(100, onTimeout, 2);
            jest.advanceTimersByTime(100);
            expect(onTimeout).toHaveBeenCalledTimes(1);
            expect(gate.isPending).toBe(false);
            expect(gate.timedOut).toBe(true);

            gate.reset();
            expect(gate.timedOut).toBe(false);
        });
    });

    describe('PM-326: deferred metrics-key recomputation inside transactions', () => {
        const origBridge = window.patchSyncEngine;

        afterEach(() => {
            window.patchSyncEngine = origBridge;
        });

        test('defers recomputeMetricsKeys during inTransaction appendNode calls and batches on flushDeferredMetricsKeyRecomputes', () => {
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

            window.patchSyncEngine = {
                inTransaction: true,
                recordAdd: jest.fn(),
                recordRemove: jest.fn(),
                recordSet: jest.fn(),
                beginTransaction: jest.fn(),
                endTransaction: jest.fn()
            };

            const recomputeSpy = jest.spyOn(font, 'recomputeMetricsKeys');
            const drawing = font.findGlyph('a').findDrawingById('M1');
            const path = drawing.addPath(true);
            path.appendNode(0, 0, 'Line', false);
            path.appendNode(100, 0, 'Line', false);
            path.appendNode(100, 100, 'Line', false);
            path.appendNode(0, 100, 'Line', false);

            // Must have deferred instead of running 4 synchronous recomputes.
            expect(recomputeSpy).not.toHaveBeenCalled();

            font.flushDeferredMetricsKeyRecomputes();
            expect(recomputeSpy).toHaveBeenCalledTimes(1);
            expect(recomputeSpy).toHaveBeenCalledWith(new Set(['a']), {
                stationId: 'M1'
            });

            // Second flush is a no-op because the deferred map was cleared.
            recomputeSpy.mockClear();
            font.flushDeferredMetricsKeyRecomputes();
            expect(recomputeSpy).not.toHaveBeenCalled();
        });
    });

    describe('PM-327: getRustMetaDeleteGlyphHits & per-pair kerning removal on deleteGlyphs', () => {
        const origBridge = window.patchSyncEngine;

        afterEach(() => {
            window.patchSyncEngine = origBridge;
        });

        test('uses per-pair recordRemove for matching flat kerning pairs and skips untouched metadata via doc_meta_delete_glyph_hits', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: {},
                        kerning: { 'a:b': -25, 'c:d': -10 }
                    },
                    {
                        id: 'M2',
                        name: { dflt: 'Bold' },
                        location: {},
                        kerning: { 'c:d': -15 }
                    }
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
                    },
                    {
                        name: 'b',
                        category: 'Base',
                        codepoints: [98],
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
                    },
                    {
                        name: 'c',
                        category: 'Base',
                        codepoints: [99],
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
                    },
                    {
                        name: 'd',
                        category: 'Base',
                        codepoints: [100],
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

            const backend = rustDocStore.getRustDocBackend();
            const origHitsFn = backend.doc_meta_delete_glyph_hits;
            backend.doc_meta_delete_glyph_hits = jest.fn(() =>
                JSON.stringify({
                    kerningStations: [0],
                    rtlKerningStations: [],
                    firstKernGroupsHit: false,
                    secondKernGroupsHit: false,
                    featuresHit: false
                })
            );

            const recordRemove = jest.fn();
            const recordSet = jest.fn();
            window.patchSyncEngine = {
                inTransaction: false,
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                abortTransaction: jest.fn(),
                recordRemove,
                recordSet,
                recordAdd: jest.fn()
            };

            try {
                font.deleteGlyphs(['a']);
                expect(
                    backend.doc_meta_delete_glyph_hits
                ).toHaveBeenCalledTimes(1);
                // Per-pair remove recorded on ['masters', 'M1', 'kerning', 'a:b']
                // instead of whole-map set on ['masters', 'M1', 'kerning'].
                expect(recordRemove).toHaveBeenCalledWith(
                    ['masters', 0, 'kerning', 'a:b'],
                    -25
                );
                const wholeKerningSets = recordSet.mock.calls.filter(
                    ([path]) =>
                        Array.isArray(path) &&
                        path[0] === 'masters' &&
                        path[2] === 'kerning' &&
                        path.length === 3
                );
                expect(wholeKerningSets).toEqual([]);
                expect(font.stations[0].kerning).toEqual({ 'c:d': -10 });
                expect(font.stations[1].kerning).toEqual({ 'c:d': -15 });
            } finally {
                backend.doc_meta_delete_glyph_hits = origHitsFn;
            }
        });

        test('deletes matching flat kerning_rtl pairs when RTL group is emptied', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'm01',
                        name: { dflt: 'Regular' },
                        location: {},
                        kerning: {},
                        kerning_rtl: { '@rtlFirst:@rtlSecond': -30 }
                    }
                ],
                first_kern_groups: { rtlSecond: ['alef-ar'] },
                second_kern_groups: { rtlFirst: ['reh-ar'] },
                instances: [],
                glyphs: [
                    {
                        name: 'reh-ar',
                        category: 'Base',
                        codepoints: [0x0631],
                        layers: [
                            {
                                id: 'm01',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'm01'
                                },
                                width: 400,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'alef-ar',
                        category: 'Base',
                        codepoints: [0x0627],
                        layers: [
                            {
                                id: 'm01',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'm01'
                                },
                                width: 300,
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            font.deleteGlyphs(['reh-ar']);
            expect(font.stations[0].kerning_rtl).toEqual({});
            expect(font.second_kern_groups.rtlFirst).toBeUndefined();
        });
    });

    describe('CW-298: per-glyph currentRequestByGlyph in FontInterpolationManager', () => {
        afterEach(() => {
            fontInterpolation.resetRequestTracking();
            fontInterpolation.worker = null;
        });

        test('cancels superseded requests per glyph even when interleaved with another glyph', async () => {
            const posted = [];
            fontInterpolation.setWorker({
                postMessage: (msg) => posted.push(msg)
            });

            const pA1 = fontInterpolation.interpolateGlyph('a', { wght: 450 });
            const pB1 = fontInterpolation.interpolateGlyph('b', { wght: 450 });
            // Interleaved second request for 'a' must supersede pA1 without affecting pB1.
            const pA2 = fontInterpolation.interpolateGlyph('a', { wght: 500 });

            await expect(pA1).rejects.toThrow(/cancelled/i);

            const idB1 = posted[1].id;
            const idA2 = posted[2].id;
            fontInterpolation.handleWorkerMessage({
                data: {
                    type: 'interpolate',
                    id: idB1,
                    result: JSON.stringify({ width: 600, shapes: [] })
                }
            });
            fontInterpolation.handleWorkerMessage({
                data: {
                    type: 'interpolate',
                    id: idA2,
                    result: JSON.stringify({ width: 520, shapes: [] })
                }
            });

            const [resB1, resA2] = await Promise.all([pB1, pA2]);
            expect(resB1.width).toBe(600);
            expect(resA2.width).toBe(520);
            expect(fontInterpolation.currentRequestByGlyph.size).toBe(0);
        });
    });
});
