const {
    GlyphOverviewView,
    clearSharedGlyphOutlines
} = require('../js/glyph-overview-view.ts');

describe('PM-13: GlyphOverviewView stale batch & fallback generation guards', () => {
    afterEach(() => {
        clearSharedGlyphOutlines();
        delete window.fontCompilation;
    });

    test('drops stale sharedHits & fetched outlines, excludes stale-dropped glyphs from omitted fallback, and guards fallback after await', async () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const view = new GlyphOverviewView(container, { mainWindow: false });
        try {
            view.outlinePaintAllowed = true;
            view.overviewFontIdentityKey = () => 'font-A';
            view.isGlyphHydrated = () => true;
            view.getTileDimensions = () => ({ width: 80, height: 80 });
            view.enforceTileCacheBudget = jest.fn();
            view.paintViewportCanvas = jest.fn();

            const renderedCalls = [];
            view.renderTileCanvas = jest.fn((tile, glyphData) => {
                renderedCalls.push({
                    name: tile.glyphName,
                    width: glyphData.width
                });
                return true;
            });

            const tileA = {
                glyphId: 'id-a',
                glyphName: 'a',
                element: document.createElement('div'),
                selected: false,
                lastViewedAt: 0
            };
            const tileB = {
                glyphId: 'id-b',
                glyphName: 'b',
                element: document.createElement('div'),
                selected: false,
                lastViewedAt: 0
            };
            view.registerTile('id-a', tileA);
            view.registerTile('id-b', tileB);

            let resolveBatch;
            const batchPromise = new Promise((resolve) => {
                resolveBatch = resolve;
            });
            const sendMessage = jest.fn((msg) => {
                if (msg.glyphNames.length === 2) {
                    return batchPromise;
                }
                // Fallback single-glyph call should NOT be invoked for stale-dropped 'a'
                return Promise.resolve({
                    outlinesJson: JSON.stringify([
                        { name: msg.glyphNames[0], width: 999, shapes: [] }
                    ])
                });
            });
            window.fontCompilation = { sendMessage };

            view.pendingGlyphIds.add('id-a');
            view.pendingGlyphIds.add('id-b');
            const run = view.processBatchRender();

            // Wait until the batch request has been issued.
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            // Simulate a `glyphChanged` invalidation on 'a' while the batch is in flight.
            view.bumpGlyphRefreshGeneration(['a']);

            resolveBatch({
                outlinesJson: JSON.stringify([
                    { name: 'a', width: 400, shapes: [] },
                    { name: 'b', width: 500, shapes: [] }
                ])
            });
            await run;

            // Only 'b' should be rendered; 'a' was stale-dropped and must NOT
            // trigger a single-glyph fallback request.
            expect(renderedCalls).toEqual([{ name: 'b', width: 500 }]);
            expect(sendMessage).toHaveBeenCalledTimes(1);

            // Now test renderFallbackSingleGlyphTiles re-verifying guards after await.
            let resolveSingle;
            const singlePromise = new Promise((resolve) => {
                resolveSingle = resolve;
            });
            const fallbackSend = jest.fn(() => singlePromise);
            const fallbackGlyphGenerations = new Map([['a', 1]]);
            const tileMap = new Map([['a', tileA]]);
            const fallbackRun = view.renderFallbackSingleGlyphTiles(
                { sendMessage: fallbackSend },
                ['a'],
                tileMap,
                {},
                view.outlineRenderGeneration,
                'font-A',
                view.tileCacheReleaseGeneration,
                fallbackGlyphGenerations
            );
            await Promise.resolve();
            // Bump generation while fallback sendMessage is in flight.
            view.bumpGlyphRefreshGeneration(['a']);
            resolveSingle({
                outlinesJson: JSON.stringify([
                    { name: 'a', width: 410, shapes: [] }
                ])
            });
            await fallbackRun;

            // Stale fallback response must NOT have been painted.
            expect(renderedCalls).toEqual([{ name: 'b', width: 500 }]);
        } finally {
            view.destroy();
            container.remove();
        }
    });
});
