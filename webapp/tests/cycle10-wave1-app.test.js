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
const { GlyphOverviewView } = require('../js/glyph-overview-view');

describe('Cycle 10 Wave 1 App Fixes', () => {
    describe('PM-75: sendWorkerYjsUpdate ignores cache-neutral hints when computing metaChanged', () => {
        test('multi-shard glyph commit with cache-neutral hint calls syncSharedFont with metaChanged: false', async () => {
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
                    ['a'],
                    false,
                    ['cache-neutral'],
                    [],
                    [],
                    'glyph:g-1',
                    true
                );
                expect(sent).toBe(true);
                expect(syncSpy).toHaveBeenCalledWith(
                    expect.objectContaining({
                        changedGlyphs: ['a'],
                        metaChanged: false
                    })
                );

                syncSpy.mockClear();
                const sentMeta = await fm.sendWorkerYjsUpdate(
                    new Uint8Array([3, 4]),
                    ['a'],
                    false,
                    ['cache-neutral', 'kerning-value'],
                    [],
                    [],
                    'glyph:g-1',
                    true
                );
                expect(sentMeta).toBe(true);
                expect(syncSpy).toHaveBeenCalledWith(
                    expect.objectContaining({
                        changedGlyphs: ['a'],
                        metaChanged: true
                    })
                );
            } finally {
                fontCompilation.isInitialized = prevInitialized;
                fm._workerMirrorState = prevMirror;
                currentFontSpy.mockRestore();
                unifiedSpy.mockRestore();
                syncSpy.mockRestore();
                hasDocSpy.mockRestore();
            }
        });
    });

    describe('PM-76: forwardWorkerYjsUpdate short-circuits cache-neutral docs in unified synced mode', () => {
        test('returns true immediately without calling forwardWorkerYjsUpdateInternal or trackWorkerCacheUpdate', async () => {
            const fm = fontManagerModule.default || window.fontManager;
            const unifiedSpy = jest
                .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
                .mockReturnValue(true);
            const internalSpy = jest
                .spyOn(fm, 'forwardWorkerYjsUpdateInternal')
                .mockResolvedValue(true);
            const trackSpy = jest
                .spyOn(fm, 'trackWorkerCacheUpdate')
                .mockImplementation((p) => p);
            const prevMirror = fm._workerMirrorState;
            const prevNonPipe = fm._nonPipelineableWorkerCacheUpdates;
            try {
                fm._workerMirrorState = { kind: 'synced' };
                fm._nonPipelineableWorkerCacheUpdates = 0;

                const catalogRes = await fm.forwardWorkerYjsUpdate(
                    new Uint8Array([1]),
                    [],
                    {
                        documentId: 'catalog:0',
                        nonGlyphChangeHints: []
                    }
                );
                expect(catalogRes).toBe(true);
                expect(internalSpy).not.toHaveBeenCalled();
                expect(trackSpy).not.toHaveBeenCalled();
                expect(fm._nonPipelineableWorkerCacheUpdates).toBe(0);

                const revRes = await fm.forwardWorkerYjsUpdate(
                    new Uint8Array([2]),
                    [],
                    {
                        documentId: 'font-core',
                        nonGlyphChangeHints: ['cache-neutral']
                    }
                );
                expect(revRes).toBe(true);
                expect(internalSpy).not.toHaveBeenCalled();
                expect(trackSpy).not.toHaveBeenCalled();
                expect(fm._nonPipelineableWorkerCacheUpdates).toBe(0);
            } finally {
                fm._workerMirrorState = prevMirror;
                fm._nonPipelineableWorkerCacheUpdates = prevNonPipe;
                unifiedSpy.mockRestore();
                internalSpy.mockRestore();
                trackSpy.mockRestore();
            }
        });
    });

    describe('PM-77: refreshChangedGlyphTiles fences on outlineRenderGeneration across awaits', () => {
        test('bails out without rendering tiles when outlineRenderGeneration changes during worker wait or outline fetch', async () => {
            const prevFc = window.fontCompilation;
            const prevFm = window.fontManager;
            const sendMessage = jest.fn(async () => ({
                outlines: [{ name: 'a', width: 500, shapes: [] }]
            }));
            try {
                const view = Object.create(GlyphOverviewView.prototype);
                view.tileCacheReleaseGeneration = 1;
                view.outlineRenderGeneration = 10;
                view.tileRefreshGeneration = 0;
                view.latestGlyphRefreshGeneration = new Map();
                view.currentLocation = { wght: 400 };
                view.overviewFontIdentityKey = () => 'font-key-1';
                view.getTileByGlyphName = (name) =>
                    name === 'a' ? { glyphName: 'a' } : null;
                view.getTileDimensions = () => ({ width: 100, height: 100 });
                view.renderTile = jest.fn();

                // Case 1: outlineRenderGeneration bumps during awaitWorkerCacheUpdate.
                window.fontManager = {
                    awaitWorkerCacheUpdate: async () => {
                        view.outlineRenderGeneration += 1;
                    }
                };
                window.fontCompilation = {
                    awaitWorkerDocumentReadyForCompile: async () => {},
                    sendMessage
                };
                await view.refreshChangedGlyphTiles(['a']);
                expect(sendMessage).not.toHaveBeenCalled();
                expect(view.renderTile).not.toHaveBeenCalled();

                // Case 2: outlineRenderGeneration bumps during requestWorkerOutlines.
                window.fontManager = {
                    awaitWorkerCacheUpdate: async () => {}
                };
                sendMessage.mockImplementationOnce(async () => {
                    view.outlineRenderGeneration += 1;
                    return {
                        outlines: [{ name: 'a', width: 500, shapes: [] }]
                    };
                });
                await view.refreshChangedGlyphTiles(['a']);
                expect(sendMessage).toHaveBeenCalledTimes(1);
                expect(view.renderTile).not.toHaveBeenCalled();
            } finally {
                window.fontCompilation = prevFc;
                window.fontManager = prevFm;
            }
        });
    });
});
