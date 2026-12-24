/**
 * Cycle 41 Wave 1 unit tests (PM-346, PM-347).
 */

const fontManager = require('../js/font-manager').default;
const { fontCompilation } = require('../js/font-compilation');
const { Font } = require('../js/babelfont-model');
require('../js/change-bridge-init');

describe('Cycle 41 Wave 1 — < 100ms Peak Commit/Undo/Redo Pass', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('PM-346: decouple invalidateLayoutClosure from metaChanged on pure glyph-only & glyphOrder batches', () => {
        test('fontCompilation.mirrorYjsUpdate keeps metaChanged: false on glyphOrder-only batch and on pure glyph:* component-swap with invalidateLayoutClosure: true', async () => {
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

            // Pure glyph-add + top-level:glyphOrder keeps metaChanged: false.
            await fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([1]),
                documentId: 'font-core',
                changedGlyphs: ['newGlyph'],
                nonGlyphChangeHints: ['top-level:glyphOrder'],
                glyphRenames: [],
                invalidateLayoutClosure: false,
                skipPublish: true
            });
            expect(syncSpy).toHaveBeenLastCalledWith({
                changedGlyphs: ['newGlyph'],
                metaChanged: false,
                invalidateLayoutClosure: false,
                glyphTopologyOnly: true,
                skipPublish: true
            });

            // Pure glyph:* component-swap with invalidateLayoutClosure: true
            // keeps metaChanged: false while still forwarding invalidateLayoutClosure: true.
            await fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([2]),
                documentId: 'glyph:abc',
                changedGlyphs: ['a'],
                nonGlyphChangeHints: [],
                glyphRenames: [],
                invalidateLayoutClosure: true,
                skipPublish: true
            });
            expect(syncSpy).toHaveBeenLastCalledWith({
                changedGlyphs: ['a'],
                metaChanged: false,
                invalidateLayoutClosure: true,
                skipPublish: true
            });

            // Non-glyph meta change (e.g. features) still sets metaChanged: true.
            await fontCompilation.mirrorYjsUpdate({
                update: new Uint8Array([3]),
                documentId: 'font-core',
                changedGlyphs: [],
                nonGlyphChangeHints: ['feature-code'],
                glyphRenames: [],
                invalidateLayoutClosure: true
            });
            expect(syncSpy).toHaveBeenLastCalledWith({
                changedGlyphs: [],
                metaChanged: true,
                invalidateLayoutClosure: true,
                skipPublish: false
            });
        });

        test('fontManager.sendWorkerYjsUpdate keeps metaChanged: false on pure glyph:* component-swap while forwarding invalidateLayoutClosure: true', async () => {
            const origInitialized = fontCompilation.isInitialized;
            fontCompilation.isInitialized = true;
            jest.spyOn(
                fontCompilation,
                'isSharedMemoryUnifiedMode'
            ).mockReturnValue(true);
            jest.spyOn(
                fontCompilation,
                'isWorkerDocReadySynchronously'
            ).mockReturnValue(true);
            const syncSpy = jest
                .spyOn(fontCompilation, 'syncSharedFont')
                .mockResolvedValue(true);

            const fm = Object.create(Object.getPrototypeOf(fontManager));
            fm._workerMirrorState = { kind: 'synced' };
            fm._activeSessionToken = 1;
            fm._nonPipelineableWorkerCacheUpdates = 0;
            fm._workerPreviewSendInFlight = 0;
            fm.workerYjsSendQueue = Promise.resolve();
            fm.workerPreviewSendQueue = Promise.resolve();
            fm.isLocalSparseFont = () => false;
            Object.defineProperty(fm, 'currentFont', {
                value: null,
                configurable: true
            });

            try {
                const ok = await fm.sendWorkerYjsUpdate(
                    new Uint8Array([1, 2, 3]),
                    ['a'],
                    true,
                    [],
                    [],
                    [],
                    'glyph:abc',
                    true
                );

                expect(ok).toBe(true);
                expect(syncSpy).toHaveBeenCalledWith(
                    expect.objectContaining({
                        changedGlyphs: ['a'],
                        metaChanged: false,
                        invalidateLayoutClosure: true
                    })
                );
            } finally {
                fontCompilation.isInitialized = origInitialized;
            }
        });
    });

    describe('PM-347: onAfterSync in-place fast path for drawing add/remove on existing glyphs', () => {
        const origFontManager = window.fontManager;
        const origCurrentFontModel = window.currentFontModel;
        const origBridge = window.patchSyncEngine;

        afterEach(() => {
            window.fontManager = origFontManager;
            window.currentFontModel = origCurrentFontModel;
            window.patchSyncEngine = origBridge;
        });

        test('keeps Font model alive (no Font.fromData rebuild), evicts drawing wrappers, and dispatches drawingSetChanged: true', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    { id: 'M1', name: { dflt: 'Regular' }, location: {} }
                ],
                instances: [],
                glyphs: [
                    {
                        name: 'p',
                        category: 'Base',
                        codepoints: [112],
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

            const rawData = font._doc();
            window.fontManager = {
                currentFont: {
                    babelfontData: rawData,
                    fontModel: font,
                    markDirty: jest.fn()
                },
                clearEditingCompileContext: jest.fn()
            };
            window.currentFontModel = font;

            window.dispatchEvent(
                new CustomEvent('fontModelReady', {
                    detail: { babelfontData: rawData }
                })
            );
            const bridge = window.patchSyncEngine;
            expect(bridge).toBeTruthy();
            expect(typeof bridge._onAfterSync).toBe('function');

            const glyphP = font.findGlyph('p');
            const evictSpy = jest.spyOn(glyphP, '_evictDrawingWrappersCache');
            const fromDataSpy = jest.spyOn(Font, 'fromData');

            const syncEvents = [];
            const onSync = (ev) => syncEvents.push(ev.detail);
            window.addEventListener('fontModelSync', onSync);
            try {
                bridge._onAfterSync({
                    syncedEntries: [
                        {
                            path: 'glyphs.p.layers.F1',
                            op: 'add',
                            oldValue: undefined,
                            newValue: {
                                id: 'F1',
                                width: 500,
                                shapes: []
                            }
                        }
                    ]
                });
            } finally {
                window.removeEventListener('fontModelSync', onSync);
                bridge?.destroy?.();
            }

            expect(fromDataSpy).not.toHaveBeenCalled();
            expect(window.fontManager.currentFont.fontModel).toBe(font);
            expect(evictSpy).toHaveBeenCalledTimes(1);
            expect(syncEvents).toEqual([
                { drawingContentOnly: true, drawingSetChanged: true }
            ]);
        });
    });
});
