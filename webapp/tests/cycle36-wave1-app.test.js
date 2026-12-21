/**
 * Cycle 36 Wave 1 unit tests (PM-306, PM-308).
 */

require('../js/glyph-overview');
const GlyphOverview = window.GlyphOverview;
const { GlyphOverviewView } = require('../js/glyph-overview-view');
const {
    openRustDoc,
    closeRustDoc,
    createRustDocRootView
} = require('../js/rust-doc-store');

describe('Cycle 36 Wave 1 — App & Memory fixes', () => {
    describe('PM-306: GlyphOverview.onFontModelSyncBound drawingContentOnly fast path', () => {
        const origRaf = global.requestAnimationFrame;
        let rafCallbacks = [];

        beforeEach(() => {
            rafCallbacks = [];
            global.requestAnimationFrame = (cb) => {
                rafCallbacks.push(cb);
                return rafCallbacks.length;
            };
        });

        afterEach(() => {
            global.requestAnimationFrame = origRaf;
        });

        function flushRaf() {
            const pending = rafCallbacks.splice(0, rafCallbacks.length);
            for (const cb of pending) cb(0);
        }

        function createOverviewStub(selectedNames) {
            const parent = document.createElement('div');
            document.body.appendChild(parent);
            const stub = new GlyphOverview(parent);
            stub.isOverviewHidden = jest.fn(() => false);
            stub.getSelectedGlyphNames = jest.fn(() => selectedNames);
            stub.reconcileTileHydration = jest.fn();
            stub.refreshCcmpTiles = jest.fn();
            stub.updatePropertyPanel = jest.fn();
            return {
                stub,
                cleanup: () => {
                    stub.destroy?.();
                    parent.remove();
                }
            };
        }

        test('skips reconcileTileHydration and refreshCcmpTiles on drawingContentOnly when no glyph is selected', () => {
            const { stub, cleanup } = createOverviewStub([]);
            try {
                stub.onFontModelSyncBound(
                    new CustomEvent('fontModelSync', {
                        detail: { drawingContentOnly: true }
                    })
                );
                flushRaf();

                expect(stub.reconcileTileHydration).not.toHaveBeenCalled();
                expect(stub.refreshCcmpTiles).not.toHaveBeenCalled();
                expect(stub.updatePropertyPanel).not.toHaveBeenCalled();
            } finally {
                cleanup();
            }
        });

        test('updates property panel only (skipping reconcileTileHydration and refreshCcmpTiles) on drawingContentOnly when a glyph is selected', () => {
            const { stub, cleanup } = createOverviewStub(['a']);
            try {
                stub.onFontModelSyncBound(
                    new CustomEvent('fontModelSync', {
                        detail: { drawingContentOnly: true }
                    })
                );
                flushRaf();

                expect(stub.reconcileTileHydration).not.toHaveBeenCalled();
                expect(stub.refreshCcmpTiles).not.toHaveBeenCalled();
                expect(stub.updatePropertyPanel).toHaveBeenCalledTimes(1);
            } finally {
                cleanup();
            }
        });

        test('upgrades to full sync if a non-drawingContentOnly fontModelSync arrives in the same frame', () => {
            const { stub, cleanup } = createOverviewStub(['a']);
            try {
                stub.onFontModelSyncBound(
                    new CustomEvent('fontModelSync', {
                        detail: { drawingContentOnly: true }
                    })
                );
                stub.onFontModelSyncBound(new CustomEvent('fontModelSync'));
                flushRaf();

                expect(stub.reconcileTileHydration).toHaveBeenCalledTimes(1);
                expect(stub.refreshCcmpTiles).toHaveBeenCalledTimes(1);
                expect(stub.updatePropertyPanel).toHaveBeenCalledTimes(1);
            } finally {
                cleanup();
            }
        });

        test('PM-311: runs full reconcileTileHydration on drawingContentOnly when any tile is unhydrated', () => {
            const { stub, cleanup } = createOverviewStub([]);
            try {
                stub.unhydratedTileIds.add('idotless');
                stub.onFontModelSyncBound(
                    new CustomEvent('fontModelSync', {
                        detail: { drawingContentOnly: true }
                    })
                );
                flushRaf();

                expect(stub.reconcileTileHydration).toHaveBeenCalledTimes(1);
                expect(stub.refreshCcmpTiles).toHaveBeenCalledTimes(1);
            } finally {
                cleanup();
            }
        });
    });

    describe('PM-306: GlyphOverviewView.syncGlyphs cleans up latestGlyphRefreshGeneration', () => {
        test('deletes removed glyph IDs from latestGlyphRefreshGeneration', () => {
            const container = document.createElement('div');
            const view = Object.create(GlyphOverviewView.prototype);
            view.container = container;
            view.tiles = new Map();
            view.tilesByGlyphName = new Map();
            view.glyphOrderIds = ['a', 'b'];
            view.glyphDataById = new Map([
                ['a', { id: 'a', name: 'a' }],
                ['b', { id: 'b', name: 'b' }]
            ]);
            view.pendingGlyphIds = new Set(['a', 'b']);
            view.latestGlyphRefreshGeneration = new Map([
                ['a', 4],
                ['b', 9]
            ]);
            view.intersectionObserver = null;
            view.selectedGlyphIds = new Set();
            view.totalGlyphDatasetCount = 2;
            view.searchTerms = [];
            view.activeFilterResults = null;
            view.renderByViewMode = jest.fn();
            view.isOverviewHidden = () => false;
            view.isGlyphHydrated = () => true;
            view.createGlyphTile = (id, name) => ({
                glyphId: id,
                glyphName: name,
                element: document.createElement('div')
            });
            view.registerTile = (id, tile) => {
                view.tiles.set(id, tile);
            };
            view.unregisterTile = (id) => {
                view.tiles.delete(id);
            };
            view.applyTileOrder = jest.fn();
            view.updateVisibleRange = jest.fn();
            view.scheduleViewportPaint = jest.fn();
            view.observeVisibleTiles = jest.fn();
            view.scheduleOutlineRender = jest.fn();
            view.updateSelectionUI = jest.fn();

            // Populate initial tiles so syncGlyphs takes the incremental path.
            const tileA = view.createGlyphTile('a', 'a');
            const tileB = view.createGlyphTile('b', 'b');
            view.tiles.set('a', tileA);
            view.tiles.set('b', tileB);
            container.appendChild(tileA.element);
            container.appendChild(tileB.element);

            view.syncGlyphs([{ id: 'a', name: 'a' }]);

            expect(view.latestGlyphRefreshGeneration.has('a')).toBe(true);
            expect(view.latestGlyphRefreshGeneration.has('b')).toBe(false);
        });
    });

    describe('PM-308: MAX_DOC_PROXY_CACHE_ENTRIES bounded at 4096 with amortized eviction', () => {
        test('evicts oldest live proxies beyond 4096 entries while keeping MRU proxy interned', () => {
            const totalGlyphs = 4150;
            const glyphs = Array.from({ length: totalGlyphs }, (_, i) => ({
                name: `g${i}`,
                layers: []
            }));
            const handle = openRustDoc({
                upm: 1000,
                axes: [],
                masters: [],
                instances: [],
                glyphs
            });
            try {
                const root = createRustDocRootView(handle);
                const retained = [];
                for (let i = 0; i < totalGlyphs; i += 1) {
                    retained.push(root.glyphs[i]);
                }
                // Proxy 0 was evicted once cache exceeded 4096 entries.
                expect(root.glyphs[0]).not.toBe(retained[0]);
                // Recent proxy remains interned in the MRU cache.
                expect(root.glyphs[totalGlyphs - 1]).toBe(
                    retained[totalGlyphs - 1]
                );
                // Keep retained strongly reachable across assertions.
                expect(retained.length).toBe(totalGlyphs);
            } finally {
                closeRustDoc(handle);
            }
        });
    });
});
