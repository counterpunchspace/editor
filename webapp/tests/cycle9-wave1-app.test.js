jest.mock('../js/rust-kernel', () => ({
    isWasmSharedMemoryUnifiedMode: jest.fn(() => true),
    getWasmSharedMemory: jest.fn(() => null)
}));

jest.mock('../js/rust-doc-store', () => ({
    ...jest.requireActual('../js/rust-doc-store'),
    publishRustDocToSharedActiveFont: jest.fn()
}));

const fontManagerModule = require('../js/font-manager');
const { fontCompilation } = require('../js/font-compilation');
const { handleCommittedChangeRefresh } = require('../js/change-bridge-init');
const { Font } = require('../js/babelfont-model');

describe('Cycle 9 Wave 1 App Fixes', () => {
    describe('PM-70: lazy worker document replace skips encodeDocumentState in unified mode', () => {
        test('scheduleReplaceWorkerDocument accepts empty bytes with readCurrent and unified flush skips readCurrent', async () => {
            const handleSpy = jest
                .spyOn(fontCompilation, 'getActiveRustDocHandle')
                .mockReturnValue(7);
            const unifiedSpy = jest
                .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
                .mockReturnValue(true);
            const syncSpy = jest
                .spyOn(fontCompilation, 'syncSharedFont')
                .mockResolvedValue(true);
            const readCurrent = jest.fn(() => new Uint8Array([1, 2, 3]));
            try {
                expect(() =>
                    fontCompilation.scheduleReplaceWorkerDocument(
                        'glyph:g-1',
                        new Uint8Array(0),
                        readCurrent
                    )
                ).not.toThrow();
                await fontCompilation.awaitWorkerDocumentReadyForCompile();
                expect(syncSpy).toHaveBeenCalledTimes(1);
                expect(readCurrent).not.toHaveBeenCalled();
            } finally {
                handleSpy.mockRestore();
                unifiedSpy.mockRestore();
                syncSpy.mockRestore();
            }
        });

        test('flushQueuedWorkerDocumentReplace short-circuits to syncSharedFont without calling readCurrent in unified mode', async () => {
            const handleSpy = jest
                .spyOn(fontCompilation, 'getActiveRustDocHandle')
                .mockReturnValue(9);
            const unifiedSpy = jest
                .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
                .mockReturnValue(true);
            const syncSpy = jest
                .spyOn(fontCompilation, 'syncSharedFont')
                .mockResolvedValue(true);
            const readCurrent = jest.fn(() => new Uint8Array([4, 5, 6]));
            try {
                fontCompilation.scheduleReplaceWorkerDocument(
                    'glyph:g-2',
                    new Uint8Array(0),
                    readCurrent
                );
                const flushed =
                    await fontCompilation.flushQueuedWorkerDocumentReplace(
                        'glyph:g-2'
                    );
                expect(flushed).toBe(true);
                expect(syncSpy).toHaveBeenCalledTimes(1);
                expect(readCurrent).not.toHaveBeenCalled();
            } finally {
                handleSpy.mockRestore();
                unifiedSpy.mockRestore();
                syncSpy.mockRestore();
            }
        });
    });

    describe('PM-71: cache-neutral glyphRevisions & catalog updates skip syncSharedFont and preserve fused preview', () => {
        test('sendWorkerYjsUpdate returns early without syncSharedFont for cache-neutral-only hints in unified mode', async () => {
            const fm = fontManagerModule.default || window.fontManager;
            const unifiedSpy = jest
                .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
                .mockReturnValue(true);
            const syncSpy = jest
                .spyOn(fontCompilation, 'syncSharedFont')
                .mockResolvedValue(true);
            const hasDocSpy = jest
                .spyOn(fontCompilation, 'hasWorkerCacheDocument')
                .mockReturnValue(true);
            const currentFontSpy = jest
                .spyOn(fm, 'currentFont', 'get')
                .mockReturnValue({ path: 'test.babelfont' });
            const prevMirror = fm._workerMirrorState;
            const prevInitialized = fontCompilation.isInitialized;
            try {
                fontCompilation.isInitialized = true;
                fm._workerMirrorState = { kind: 'synced' };
                const sent = await fm.sendWorkerYjsUpdate(
                    new Uint8Array([1, 2]),
                    [],
                    false,
                    ['cache-neutral'],
                    [],
                    [],
                    'font-core',
                    true
                );
                expect(sent).toBe(true);
                expect(syncSpy).not.toHaveBeenCalled();
            } finally {
                fontCompilation.isInitialized = prevInitialized;
                fm._workerMirrorState = prevMirror;
                currentFontSpy.mockRestore();
                unifiedSpy.mockRestore();
                syncSpy.mockRestore();
                hasDocSpy.mockRestore();
            }
        });

        test('forwardWorkerYjsUpdate preserves _fusedPreviewOverlay for catalog bucket and cache-neutral-only updates', async () => {
            const fm = fontManagerModule.default || window.fontManager;
            const internalSpy = jest
                .spyOn(fm, 'forwardWorkerYjsUpdateInternal')
                .mockResolvedValue(true);
            const trackSpy = jest
                .spyOn(fm, 'trackWorkerCacheUpdate')
                .mockImplementation((p) => p);
            const prevOverlayState = fm._previewOverlayState;
            try {
                const sentinelOverlay = {
                    layerUpdates: [
                        { glyphName: 'a', layerId: 'M1', layerData: {} }
                    ]
                };
                fm._previewOverlayState = {
                    kind: 'fused',
                    generation: 1,
                    fused: sentinelOverlay
                };
                await fm.forwardWorkerYjsUpdate(new Uint8Array([1]), [], {
                    documentId: 'catalog:0',
                    nonGlyphChangeHints: []
                });
                expect(fm.previewOverlayState.kind).toBe('fused');
                expect(fm.previewOverlayState.fused).toBe(sentinelOverlay);

                await fm.forwardWorkerYjsUpdate(new Uint8Array([2]), [], {
                    documentId: 'font-core',
                    nonGlyphChangeHints: ['cache-neutral']
                });
                expect(fm.previewOverlayState.kind).toBe('fused');
                expect(fm.previewOverlayState.fused).toBe(sentinelOverlay);
            } finally {
                fm._previewOverlayState = prevOverlayState;
                internalSpy.mockRestore();
                trackSpy.mockRestore();
            }
        });
    });

    describe('PM-72 & PM-73: skipLayerDataFetch skips redundant exact refresh & committedPacketLocksKerningPair uses isStationKerningPath', () => {
        test('PM-72: exact local non-outline commit with skipLayerDataFetch skips redundant refreshSelectedDrawingFromModel', async () => {
            const prevGc = window.glyphCanvas;
            const prevOverview = window.glyphOverview;
            const prevFm = window.fontManager;
            const refreshFromModel = jest.fn(() => true);
            const fetchDrawingData = jest.fn(async () => {});
            const captureIdleViewLock = jest.fn(() => false);
            try {
                window.glyphOverview = {
                    isVisible: () => false,
                    refreshTiles: jest.fn()
                };
                window.fontManager = {
                    currentFont: { fontModel: null },
                    expandComponentDependents: () => []
                };
                window.glyphCanvas = {
                    currentGlyphName: 'a',
                    captureIdleViewLock,
                    reapplyIdleViewLock: jest.fn(),
                    render: jest.fn(),
                    textRunEditor: {
                        getGlyphNames: () => ['a'],
                        shapedGlyphs: []
                    },
                    outlineEditor: {
                        active: true,
                        selectedDrawingId: 'M1',
                        parseGlyphStack: () => [{ glyphName: 'a' }],
                        reconcileSelectionAfterModelSync: jest.fn(
                            async () => false
                        ),
                        canRefreshSelectedDrawingFromModelExactly: jest.fn(
                            () => true
                        ),
                        refreshSelectedDrawingFromModel: refreshFromModel,
                        fetchDrawingData
                    }
                };
                await handleCommittedChangeRefresh(
                    [
                        {
                            path: 'glyphs.b.layers.M1.width',
                            compileChangeSource: 'property-panel',
                            compileEditType: 'glyph-width'
                        }
                    ],
                    'local',
                    {
                        requestCompile: jest.fn(async () => {}),
                        awaitWorkerSync: async () => {},
                        canPipelineWorkerSync: true
                    }
                );
                expect(refreshFromModel).not.toHaveBeenCalled();
                expect(fetchDrawingData).not.toHaveBeenCalled();
            } finally {
                window.glyphCanvas = prevGc;
                window.glyphOverview = prevOverview;
                window.fontManager = prevFm;
            }
        });

        test('PM-73: committedPacketLocksKerningPair recognizes string station kerning paths via isStationKerningPath', async () => {
            const prevGc = window.glyphCanvas;
            const prevOverview = window.glyphOverview;
            const prevFm = window.fontManager;
            const captureIdleViewLock = jest.fn(() => false);
            try {
                window.glyphOverview = {
                    isVisible: () => false,
                    refreshTiles: jest.fn()
                };
                window.fontManager = {
                    currentFont: { fontModel: null },
                    expandComponentDependents: () => []
                };
                window.glyphCanvas = {
                    currentGlyphName: null,
                    captureIdleViewLock,
                    reapplyIdleViewLock: jest.fn(),
                    render: jest.fn(),
                    textRunEditor: {
                        getGlyphNames: () => [],
                        shapedGlyphs: []
                    },
                    outlineEditor: { active: false }
                };
                await handleCommittedChangeRefresh(
                    [
                        {
                            path: 'masters.M1.kerning.a:b',
                            compileChangeSource: 'remote',
                            compileEditType: null
                        }
                    ],
                    'remote',
                    {
                        requestCompile: jest.fn(async () => {}),
                        awaitWorkerSync: async () => {}
                    }
                );
                expect(captureIdleViewLock).toHaveBeenCalledWith(
                    expect.objectContaining({ kerningPair: true })
                );
            } finally {
                window.glyphCanvas = prevGc;
                window.glyphOverview = prevOverview;
                window.fontManager = prevFm;
            }
        });
    });

    describe('PM-74: deriveSubsetGlyphsFromText ignores changeVersion and invalidates on topologyVersion bumps', () => {
        test('caches derived subset across changeVersion bumps and invalidates on codepoints/exported/features writes', () => {
            const fm = fontManagerModule.default || window.fontManager;
            const prevBridge = window.patchSyncEngine;
            const font = new Font({
                upm: 1000,
                masters: [
                    { id: 'M1', name: { dflt: 'Regular' }, location: {} }
                ],
                glyphs: [
                    {
                        name: '.notdef',
                        codepoints: [],
                        layers: [{ id: 'M1', width: 500, shapes: [] }]
                    },
                    {
                        name: 'a',
                        codepoints: [97],
                        exported: true,
                        layers: [{ id: 'M1', width: 500, shapes: [] }]
                    }
                ],
                features: { features: [], prefixes: [] }
            });
            const fakeCurrentFont = {
                documentState: { changeVersion: 1 },
                fontModel: font,
                babelfontData: null
            };
            const currentFontSpy = jest
                .spyOn(fm, 'currentFont', 'get')
                .mockReturnValue(fakeCurrentFont);
            const hydratedSpy = jest.spyOn(fm, 'getHydratedGlyphNames');
            const findByCpSpy = jest.spyOn(font, 'findGlyphByCodepoint');
            try {
                window.patchSyncEngine = {
                    listGlyphRevisionTokens: () => [],
                    fontMap: { get: () => undefined }
                };
                fm.bumpSparseTopologyVersion();
                fm.getGlyphResidency();
                hydratedSpy.mockClear();

                const first = fm.deriveSubsetGlyphsFromText('a');
                expect(first).toEqual(['a']);
                expect(hydratedSpy).not.toHaveBeenCalled();
                expect(findByCpSpy).toHaveBeenCalledTimes(1);

                // Visual edit bumps changeVersion only — must still hit cache!
                fakeCurrentFont.documentState.changeVersion = 2;
                const second = fm.deriveSubsetGlyphsFromText('a');
                expect(second).toEqual(['a']);
                expect(findByCpSpy).toHaveBeenCalledTimes(1);

                // Mutating Glyph.exported bumps topologyVersion -> cache miss.
                const tvBeforeExported = font.topologyVersion;
                font.findGlyph('a').exported = false;
                expect(font.topologyVersion).toBe(tvBeforeExported + 1);
                const third = fm.deriveSubsetGlyphsFromText('a');
                expect(third).toEqual(['a', '.notdef']);
                expect(findByCpSpy).toHaveBeenCalledTimes(2);

                // Mutating Glyph.codepoints bumps topologyVersion.
                const tvBeforeCp = font.topologyVersion;
                font.findGlyph('a').codepoints = [98];
                expect(font.topologyVersion).toBe(tvBeforeCp + 1);

                // Mutating Font.features bumps topologyVersion.
                const tvBeforeFeat = font.topologyVersion;
                font.features = { features: [], prefixes: [] };
                expect(font.topologyVersion).toBe(tvBeforeFeat + 1);
            } finally {
                findByCpSpy.mockRestore();
                hydratedSpy.mockRestore();
                currentFontSpy.mockRestore();
                window.patchSyncEngine = prevBridge;
                fm.bumpSparseTopologyVersion();
            }
        });
    });
});
