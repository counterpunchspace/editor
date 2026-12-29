jest.mock('../js/glyph-tile-renderer-fast', () => ({
    fastGlyphTileRenderer: {
        renderToCanvas: jest.fn((data, metrics, width, height, canvas) => {
            canvas.width = width;
            canvas.height = height;
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
        }),
        updateThemeColors: jest.fn()
    }
}));
jest.mock('../js/glyph-overview-filters', () => ({}));

describe('GlyphOverviewView second instance', () => {
    let GlyphOverviewView;
    let GlyphOverview;
    let windowUiState;

    beforeEach(() => {
        jest.resetModules();
        global.requestAnimationFrame = (callback) => setTimeout(callback, 0);
        global.cancelAnimationFrame = (id) => clearTimeout(id);
        global.IntersectionObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        window.IntersectionObserver = global.IntersectionObserver;
        window.fontCompilation = {
            sendMessage: jest.fn(async ({ glyphNames }) => ({
                outlinesJson: JSON.stringify(
                    glyphNames.map((name) => ({ name }))
                )
            }))
        };
        window.currentFontModel = {
            glyphs: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
            findGlyph(name) {
                return this.glyphs.find((glyph) => glyph.name === name);
            }
        };

        windowUiState = require('../js/window-ui-state');
        windowUiState.setOverviewDisplayMode('matrix');
        windowUiState.setOverviewSize(3);
        ({ GlyphOverviewView } = require('../js/glyph-overview-view'));
        require('../js/glyph-overview');
        GlyphOverview = window.GlyphOverview;

        document.body.innerHTML = `
            <div id="view-overview">
                <div class="view-title-bar"><div class="view-title-right"></div></div>
                <div id="main-parent"></div>
            </div>
            <div id="dialog"></div>`;
    });

    afterEach(() => {
        delete window.GlyphOverview;
        delete window.fontCompilation;
        delete window.currentFontModel;
        delete global.IntersectionObserver;
        delete window.IntersectionObserver;
    });

    test('text in the search box doesn’t count as an unsaved edit', () => {
        const { commitPendingEditsNow } = require('../js/pending-edits');
        const { searchInput } = new GlyphOverview(
            document.getElementById('main-parent')
        );
        searchInput.focus();
        searchInput.value = 'alef';
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(document.activeElement).toBe(searchInput);
        expect(commitPendingEditsNow()).toBe(false);
    });

    test('mounts read-only beside the main overview with its own settings and controls', async () => {
        const main = new GlyphOverview(document.getElementById('main-parent'));
        const titleBar = document.querySelector('.view-title-right');
        expect(
            [...titleBar.children].map((element) => element.className)
        ).toEqual([
            'overview-mode-toggle',
            'view-title-field overview-search-control',
            'overview-size-control'
        ]);
        expect(document.getElementById('overview-search-input')).toBe(
            main.searchInput
        );
        expect(document.getElementById('glyph-overview-container')).toBe(
            main.getContainer()
        );

        const dialog = document.getElementById('dialog');
        const view = new GlyphOverviewView(dialog, {
            tileCacheBudgetBytes: 1024 * 1024
        });
        dialog.prepend(view.controlsElement);

        // Starts from the main overview's mode and size, without ids.
        expect(view.getDisplayMode()).toBe('matrix');
        expect(view.getSizeStep()).toBe(3);
        expect(view.controlsElement.classList).toContain('glyph-overview-bar');
        expect(view.controlsElement.querySelector('[id]')).toBeNull();
        expect(view.getContainer().id).toBe('');
        expect(view.getContainer().classList).toContain(
            'glyph-overview-container'
        );

        // Its own changes stay its own.
        view.controlsElement.querySelector('.overview-mode-btn').click();
        const slider = view.controlsElement.querySelector(
            '.overview-size-slider'
        );
        slider.value = '7';
        slider.dispatchEvent(new Event('input'));
        expect(view.getDisplayMode()).toBe('normal');
        expect(windowUiState.getOverviewDisplayMode()).toBe('matrix');
        expect(windowUiState.getOverviewSize()).toBe(3);
        expect(main.getDisplayMode()).toBe('matrix');

        await view.setGlyphs([
            { id: 'a', name: 'a' },
            { id: 'b', name: 'b' },
            { id: 'c', name: 'c' }
        ]);
        view.setGroups([
            { glyph_name: 'a', groups: ['Round'], colors: ['red'] },
            {
                glyph_name: 'c',
                groups: ['Round', 'Low'],
                colors: ['red', 'blue']
            }
        ]);
        expect(view.getVisibleGlyphNames()).toEqual(['a', 'c']);
        const tileA = view.tiles.get('a').element;
        expect(tileA.style.getPropertyValue('--filter-color')).not.toBe(
            'transparent'
        );
        expect(view.tiles.get('c').element.style.backgroundImage).toMatch(
            /linear-gradient/
        );

        view.setActiveGroup('Low');
        expect(view.getVisibleGlyphNames()).toEqual(['c']);
        view.setActiveGroup(null);

        const search = view.controlsElement.querySelector(
            '.overview-search-input'
        );
        expect(search.value).toBe('');
        search.value = 'c';
        search.dispatchEvent(new Event('input'));
        expect(view.getVisibleGlyphNames()).toEqual(['c']);

        // Read-only: clicking a tile selects nothing.
        tileA.click();
        expect(tileA.classList).not.toContain('selected');

        // Tiles were painted; releasing drops their bitmaps.
        await view.ensureTilesRendered(1);
        expect(view.getMemoryInspectionSnapshot().canvasBytes).toBeGreaterThan(
            0
        );
        view.releaseTileCaches();
        expect(view.getMemoryInspectionSnapshot().canvasBytes).toBe(0);

        view.destroy();
        expect(view.getContainer().isConnected).toBe(false);
        expect(view.controlsElement.isConnected).toBe(false);
        expect(main.getContainer().isConnected).toBe(true);
        expect(titleBar.children).toHaveLength(3);
    });

    test('a changed-glyph refresh answered after the location moved leaves the tile to the new location', async () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const view = new GlyphOverviewView(host);
        await view.setGlyphs([{ id: 'a', name: 'a' }]);
        await view.ensureTilesRendered(1);

        // The refresh asks at the old location; the sliders move on before
        // the worker answers.
        let answer;
        window.fontCompilation.sendMessage.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    answer = resolve;
                })
        );
        const refresh = view.refreshChangedGlyphTiles(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));
        window.fontCompilation.sendMessage.mockImplementation(
            async ({ glyphNames, location }) => ({
                outlinesJson: JSON.stringify(
                    glyphNames.map((name) => ({ name, at: location }))
                )
            })
        );
        await view.renderGlyphOutlines({ wght: 900 }, { force: true });
        await view.ensureTilesRendered(1);
        const callsBeforeAnswer =
            window.fontCompilation.sendMessage.mock.calls.length;
        answer({
            outlinesJson: JSON.stringify([{ name: 'a', at: 'old location' }])
        });
        await refresh;

        expect(view.tiles.get('a').cachedData.at).toEqual({ wght: 900 });
        // The refresh asked again at the new location: the repaint may have
        // drawn from outlines cached before the change.
        const retries = window.fontCompilation.sendMessage.mock.calls
            .slice(callsBeforeAnswer)
            .map(([message]) => message);
        expect(retries).toContainEqual(
            expect.objectContaining({
                type: 'getGlyphOutlines',
                glyphNames: ['a'],
                location: { wght: 900 }
            })
        );
        view.destroy();
    });

    test('a changed-glyph refresh answered after a repaint at the same location still lands', async () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const view = new GlyphOverviewView(host);
        await view.setGlyphs([{ id: 'a', name: 'a' }]);
        await view.ensureTilesRendered(1);
        const location = { ...view.currentLocation };

        let answer;
        window.fontCompilation.sendMessage.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    answer = resolve;
                })
        );
        const refresh = view.refreshChangedGlyphTiles(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The repaint draws what was cached before the change.
        window.fontCompilation.sendMessage.mockImplementation(
            async ({ glyphNames }) => ({
                outlinesJson: JSON.stringify(
                    glyphNames.map((name) => ({ name, outline: 'before' }))
                )
            })
        );
        await view.renderGlyphOutlines(location, { force: true });
        await view.ensureTilesRendered(1);
        answer({
            outlinesJson: JSON.stringify([{ name: 'a', outline: 'after' }])
        });
        await refresh;

        expect(view.tiles.get('a').cachedData.outline).toBe('after');
        view.destroy();
    });

    test('a second widget paints from outlines another widget already fetched', async () => {
        const {
            invalidateSharedGlyphOutlines
        } = require('../js/glyph-overview-view');
        const glyphs = [
            { id: 'a', name: 'a' },
            { id: 'b', name: 'b' },
            { id: 'c', name: 'c' }
        ];
        const requested = () =>
            window.fontCompilation.sendMessage.mock.calls.flatMap(
                ([message]) => message.glyphNames
            );
        const paint = async () => {
            const host = document.createElement('div');
            document.body.appendChild(host);
            const view = new GlyphOverviewView(host);
            await view.setGlyphs(glyphs);
            await view.ensureTilesRendered(glyphs.length);
            return view;
        };

        const first = await paint();
        expect(requested().sort()).toEqual(['a', 'b', 'c']);

        window.fontCompilation.sendMessage.mockClear();
        const second = await paint();
        expect(requested()).toEqual([]);
        expect(
            second.getMemoryInspectionSnapshot().canvasBytes
        ).toBeGreaterThan(0);

        // An edited glyph is fetched again; the others still come from the cache.
        invalidateSharedGlyphOutlines(['b']);
        const third = await paint();
        expect(requested()).toEqual(['b']);

        first.destroy();
        second.destroy();
        third.destroy();
    });

    test('PM-31: refreshChangedGlyphTiles ignores stale response after font switch or cache release', async () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const view = new GlyphOverviewView(host);
        await view.setGlyphs([{ id: 'a', name: 'a' }]);
        await view.ensureTilesRendered(1);

        let answerFontSwitch;
        window.fontCompilation.sendMessage.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    answerFontSwitch = resolve;
                })
        );
        const fontSwitchRefresh = view.refreshChangedGlyphTiles(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Simulate switching to another font while the outline request is in flight.
        const origKey = view.overviewFontIdentityKey.bind(view);
        let activeFontKey = 'font-B';
        view.overviewFontIdentityKey = () => activeFontKey;

        answerFontSwitch({
            outlinesJson: JSON.stringify([
                { name: 'a', outline: 'stale-font-A' }
            ])
        });
        await fontSwitchRefresh;
        expect(view.tiles.get('a').cachedData?.outline).not.toBe(
            'stale-font-A'
        );

        // Restore key and verify releaseTileCaches() drops in-flight refreshes.
        view.overviewFontIdentityKey = origKey;
        let answerRelease;
        window.fontCompilation.sendMessage.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    answerRelease = resolve;
                })
        );
        const releaseRefresh = view.refreshChangedGlyphTiles(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));
        view.releaseTileCaches();
        answerRelease({
            outlinesJson: JSON.stringify([
                { name: 'a', outline: 'stale-released' }
            ])
        });
        await releaseRefresh;
        expect(view.tiles.get('a').cachedData).toBeUndefined();

        // Out-of-order refreshChangedGlyphTiles: older response must not overwrite newer one.
        let answerFirst;
        let answerSecond;
        window.fontCompilation.sendMessage
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        answerFirst = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        answerSecond = resolve;
                    })
            );
        const firstRefresh = view.refreshChangedGlyphTiles(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const secondRefresh = view.refreshChangedGlyphTiles(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));

        answerSecond({
            outlinesJson: JSON.stringify([{ name: 'a', outline: 'newer-edit' }])
        });
        await secondRefresh;
        expect(view.tiles.get('a').cachedData.outline).toBe('newer-edit');

        answerFirst({
            outlinesJson: JSON.stringify([{ name: 'a', outline: 'older-edit' }])
        });
        await firstRefresh;
        expect(view.tiles.get('a').cachedData.outline).toBe('newer-edit');

        view.destroy();
    });
});
