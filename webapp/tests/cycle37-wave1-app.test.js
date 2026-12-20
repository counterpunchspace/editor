/**
 * Cycle 37 Wave 1 unit tests (CT-152, PM-313, PM-314, PM-315, PM-318).
 */

require('../js/glyph-overview');
const GlyphOverview = window.GlyphOverview;
const { GlyphOverviewView } = require('../js/glyph-overview-view');
const fontManager = require('../js/font-manager').default;
const { fontCompilation } = require('../js/font-compilation');
const { Font } = require('../js/babelfont-model');
const rustDocStore = require('../js/rust-doc-store');
require('../js/glyph-overview-filters');

describe('Cycle 37 Wave 1 — App, Speed & Memory fixes', () => {
    describe('CT-152: recoverWorkerCacheFromAuthoritativeState shared-memory fast path', () => {
        const origBridge = window.patchSyncEngine;

        afterEach(() => {
            window.patchSyncEngine = origBridge;
            jest.restoreAllMocks();
        });

        test('uses seedWorkerFromSharedMemory without calling encodeDocumentSet or encodeBridgeState in unified mode', async () => {
            const fm = Object.create(Object.getPrototypeOf(fontManager));
            fm._workerMirrorState = { kind: 'synced' };
            fm._activeSessionToken = 1;
            fm.acknowledgeWorkerBridgeReseed = jest.fn();
            fm.quarantineWorkerMirror = jest.fn();

            const encodeDocumentSet = jest.fn();
            const encodeBridgeState = jest.fn();
            window.patchSyncEngine = {
                encodeDocumentSet,
                encodeBridgeState
            };

            const isUnifiedSpy = jest
                .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
                .mockReturnValue(true);
            const seedSharedSpy = jest
                .spyOn(fontCompilation, 'seedWorkerFromSharedMemory')
                .mockResolvedValue(undefined);
            const seedSetSpy = jest.spyOn(
                fontCompilation,
                'seedWorkerDocumentSet'
            );
            const seedYDocSpy = jest.spyOn(
                fontCompilation,
                'seedWorkerYDocFromState'
            );
            const trackSpy = jest
                .spyOn(fontCompilation, 'trackWorkerDocumentSync')
                .mockImplementation(async (p) => p);

            const ok = await fm.recoverWorkerCacheFromAuthoritativeState(
                'test-recovery',
                { quiet: true }
            );

            expect(ok).toBe(true);
            expect(isUnifiedSpy).toHaveBeenCalled();
            expect(seedSharedSpy).toHaveBeenCalledTimes(1);
            expect(trackSpy).toHaveBeenCalledTimes(1);
            expect(encodeDocumentSet).not.toHaveBeenCalled();
            expect(encodeBridgeState).not.toHaveBeenCalled();
            expect(seedSetSpy).not.toHaveBeenCalled();
            expect(seedYDocSpy).not.toHaveBeenCalled();
            expect(fm.acknowledgeWorkerBridgeReseed).toHaveBeenCalledTimes(1);
        });
    });

    describe('PM-313: GlyphOverview.setOutlinePaintAllowed flushes hidden sync & property panel', () => {
        test('flushes hidden glyph sync, property panel update, and pending changed glyphs when becoming paintable', () => {
            const parent = document.createElement('div');
            document.body.appendChild(parent);
            const ov = new GlyphOverview(parent);
            try {
                ov.isOverviewHidden = jest.fn(() => false);
                ov.flushPendingHiddenGlyphSync = jest.fn();
                ov.updatePropertyPanel = jest.fn();
                ov.flushPendingHiddenFullOutlineRender = jest.fn();
                ov.schedulePendingChangedGlyphRefresh = jest.fn();
                ov.pendingHiddenPropertyPanelUpdate = true;
                ov.pendingChangedGlyphs.add('a');

                ov.setOutlinePaintAllowed(true);

                expect(ov.flushPendingHiddenGlyphSync).toHaveBeenCalledTimes(1);
                expect(ov.pendingHiddenPropertyPanelUpdate).toBe(false);
                expect(ov.updatePropertyPanel).toHaveBeenCalledTimes(1);
                expect(
                    ov.schedulePendingChangedGlyphRefresh
                ).toHaveBeenCalledWith(true);
            } finally {
                ov.destroy?.();
                parent.remove();
            }
        });
    });

    describe('PM-314: GlyphOverviewView.renderLinesMode reconciles mid-list insertions in place', () => {
        test('inserts mid-list tile with insertBefore without clearing existing DOM siblings', () => {
            const container = document.createElement('div');
            const view = Object.create(GlyphOverviewView.prototype);
            view.container = container;
            view.detachLinesVirtualization = jest.fn();
            view.applyOverviewTileLayout = jest.fn();
            view.shouldVirtualizeLines = () => false;

            const makeTile = (id) => {
                const el = document.createElement('div');
                el.dataset.glyphId = id;
                return { glyphId: id, glyphName: id, element: el };
            };
            const tileA = makeTile('a');
            const tileB = makeTile('b');
            const tileC = makeTile('c');
            container.appendChild(tileA.element);
            container.appendChild(tileC.element);

            view.tiles = new Map([
                ['a', tileA],
                ['b', tileB],
                ['c', tileC]
            ]);
            view.visibleGlyphIds = ['a', 'b', 'c'];

            const insertBeforeSpy = jest.spyOn(container, 'insertBefore');
            view.renderLinesMode();

            expect(
                Array.from(container.children).map((el) => el.dataset.glyphId)
            ).toEqual(['a', 'b', 'c']);
            // Only tileB should have been inserted before tileC; tileA and tileC stay mounted.
            expect(insertBeforeSpy).toHaveBeenCalledTimes(1);
            expect(insertBeforeSpy).toHaveBeenCalledWith(
                tileB.element,
                tileC.element
            );
        });
    });

    describe('PM-315: Babelfont Font deleteGlyphs/renameGlyphs kerning fast path & O(|renames|) lookup', () => {
        test('renameGlyphs handles cyclic rename without full scan and skips unchanged kerning', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: {},
                        kerning: { 'c:d': -20 }
                    }
                ],
                instances: [],
                glyphs: [
                    {
                        name: 'a',
                        category: 'Base',
                        codepoints: [97],
                        layers: [{ id: 'M1', width: 500, shapes: [] }]
                    },
                    {
                        name: 'b',
                        category: 'Base',
                        codepoints: [98],
                        layers: [{ id: 'M1', width: 600, shapes: [] }]
                    },
                    {
                        name: 'c',
                        category: 'Base',
                        codepoints: [99],
                        layers: [{ id: 'M1', width: 500, shapes: [] }]
                    },
                    {
                        name: 'd',
                        category: 'Base',
                        codepoints: [100],
                        layers: [{ id: 'M1', width: 500, shapes: [] }]
                    }
                ]
            });

            font.renameGlyphs(
                new Map([
                    ['a', 'b'],
                    ['b', 'a']
                ])
            );
            expect(font.glyphs.map((g) => g.name)).toEqual([
                'b',
                'a',
                'c',
                'd'
            ]);
            expect(font.findGlyph('a')?.findDrawingById('M1')?.width).toBe(600);
            expect(font.findGlyph('b')?.findDrawingById('M1')?.width).toBe(500);
            expect(font.stations[0].kerning).toEqual({ 'c:d': -20 });

            font.deleteGlyphs(['a']);
            expect(font.glyphs.map((g) => g.name)).toEqual(['b', 'c', 'd']);
            expect(font.stations[0].kerning).toEqual({ 'c:d': -20 });
        });
    });

    describe('PM-318: bounded glyphCodepoints LRU & stale filter state pruning', () => {
        test('readCachedGlyphCodepoints bounds cache to 256 entries via LRU', () => {
            const totalGlyphs = 270;
            const glyphs = Array.from({ length: totalGlyphs }, (_, i) => ({
                name: `g${i}`,
                codepoints: [0xe000 + i],
                layers: []
            }));
            const handle = rustDocStore.openRustDoc({
                upm: 1000,
                axes: [],
                masters: [],
                instances: [],
                glyphs
            });
            try {
                const backend = rustDocStore.getRustDocBackend();
                const spy = jest.spyOn(backend, 'doc_get_path_json');
                const root = rustDocStore.createRustDocRootView(handle);
                for (let i = 0; i < totalGlyphs; i += 1) {
                    expect(root.glyphs[i].codepoints).toEqual([0xe000 + i]);
                }
                spy.mockClear();
                // Most recent entry (269) must be a cache hit (0 backend reads).
                expect(root.glyphs[totalGlyphs - 1].codepoints).toEqual([
                    0xe000 + totalGlyphs - 1
                ]);
                expect(spy).not.toHaveBeenCalled();
                // Oldest entry (0) was evicted beyond 256 and must re-read from backend.
                expect(root.glyphs[0].codepoints).toEqual([0xe000]);
                expect(spy).toHaveBeenCalled();
                spy.mockRestore();
            } finally {
                rustDocStore.closeRustDoc(handle);
            }
        });

        test('GlyphOverviewFilterManager prunes deleted glyph entries when refreshing all glyphs', () => {
            const origFont = window.currentFontModel;
            const mgr = window.glyphOverviewFilterManager;
            try {
                window.currentFontModel = {
                    glyphs: [{ name: 'a', isCompatible: true }],
                    findGlyph: (name) =>
                        name === 'a'
                            ? { name: 'a', isCompatible: true }
                            : undefined
                };
                mgr.glyphCompatibilityByName.clear();
                mgr.glyphCompatibilityByName.set('a', true);
                mgr.glyphCompatibilityByName.set('deleted_glyph', false);

                mgr.collectGlyphBooleanToggles(
                    'all',
                    mgr.glyphCompatibilityByName,
                    (g) => Boolean(g.isCompatible),
                    () => ({
                        type: 'glyph.compatibility.changed',
                        metadata: {}
                    })
                );

                expect(mgr.glyphCompatibilityByName.has('a')).toBe(true);
                expect(mgr.glyphCompatibilityByName.has('deleted_glyph')).toBe(
                    false
                );
            } finally {
                window.currentFontModel = origFont;
            }
        });
    });
});
