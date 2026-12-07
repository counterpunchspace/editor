/**
 * Cycle 82 General App audit regression tests:
 *  - AP-1 (P1): RenameGlyphsDialog.rename() applies post-hydration referenceRewires
 *    for sparse unloaded glyphs and captures search/replace before awaiting.
 */

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('Cycle 82 AP-1: RenameGlyphsDialog sparse post-hydration rewires', () => {
    let originalFontModel;
    let originalGlyphOverview;

    beforeEach(() => {
        originalFontModel = window.currentFontModel;
        originalGlyphOverview = window.glyphOverviewInstance;
        document.body.innerHTML = `
            <div id="rename-glyphs-modal" style="display: none;">
                <button id="rename-glyphs-modal-close-btn"></button>
                <div id="rename-glyphs-modal-content"></div>
            </div>
        `;
    });

    afterEach(() => {
        window.currentFontModel = originalFontModel;
        window.glyphOverviewInstance = originalGlyphOverview;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('applies referenceRewires after loadSparseGlyphsAndDependents hydrates unloaded glyphs', async () => {
        const sparseRename = require('../js/sparse-rename');
        let hydrated = false;
        jest.spyOn(
            sparseRename,
            'loadSparseGlyphsAndDependents'
        ).mockImplementation(async () => {
            hydrated = true;
            return { missingTargets: [], blockers: [] };
        });

        const { RenameGlyphsDialog } = require('../js/rename-glyphs-dialog');
        const dialog = new RenameGlyphsDialog();

        const loadedComposite = {
            name: 'aacute.001',
            _collectRenameReferences: () => ({
                references: ['a'],
                components: ['a']
            })
        };
        const font = {
            glyphs: [{ name: 'a' }, { name: 'a.sc' }],
            _allKnownGlyphNames: () => new Set(['a', 'a.sc', 'aacute.001']),
            findGlyph: (name) =>
                name === 'aacute.001' && hydrated ? loadedComposite : undefined,
            renameGlyphs: jest.fn()
        };
        window.currentFontModel = font;
        window.glyphOverviewInstance = {
            getSelectedGlyphNames: () => ['aacute.001']
        };

        dialog.open();
        const inputs = document.querySelectorAll('.rename-glyphs-input');
        const searchInput = inputs[0];
        const replaceInput = inputs[1];
        const rewireRow = document.querySelector('.rename-glyphs-rewire');

        searchInput.value = '.001';
        replaceInput.value = '.sc';
        replaceInput.dispatchEvent(new Event('input'));

        // Pre-hydration, the unloaded glyph has no visible references yet.
        expect(rewireRow.hidden).toBe(true);

        await dialog.rename();

        expect(font.renameGlyphs).toHaveBeenCalledTimes(1);
        const [renamesArg, optionsArg] = font.renameGlyphs.mock.calls[0];
        expect([...renamesArg.entries()]).toEqual([
            ['aacute.001', 'aacute.sc']
        ]);
        expect(optionsArg).toBeDefined();
        expect([
            ...optionsArg.referenceRewires.get('aacute.001').entries()
        ]).toEqual([['a', 'a.sc']]);
    });

    test('uses search and replace captured before sparse hydration completes', async () => {
        const sparseRename = require('../js/sparse-rename');
        const hydrate = deferred();
        let hydrated = false;
        jest.spyOn(
            sparseRename,
            'loadSparseGlyphsAndDependents'
        ).mockImplementation(async () => {
            const result = await hydrate.promise;
            hydrated = true;
            return result;
        });

        const { RenameGlyphsDialog } = require('../js/rename-glyphs-dialog');
        const dialog = new RenameGlyphsDialog();

        const loadedComposite = {
            name: 'aacute.001',
            _collectRenameReferences: () => ({
                references: ['a'],
                components: ['a']
            })
        };
        const font = {
            glyphs: [{ name: 'a' }, { name: 'a.sc' }],
            _allKnownGlyphNames: () => new Set(['a', 'a.sc', 'aacute.001']),
            findGlyph: (name) =>
                name === 'aacute.001' && hydrated ? loadedComposite : undefined,
            renameGlyphs: jest.fn()
        };
        window.currentFontModel = font;
        window.glyphOverviewInstance = {
            getSelectedGlyphNames: () => ['aacute.001']
        };

        dialog.open();
        const inputs = document.querySelectorAll('.rename-glyphs-input');
        const searchInput = inputs[0];
        const replaceInput = inputs[1];

        searchInput.value = '.001';
        replaceInput.value = '.sc';
        replaceInput.dispatchEvent(new Event('input'));

        const renamePromise = dialog.rename();
        // Mutate inputs while sparse hydration is still in flight.
        searchInput.value = '.other';
        replaceInput.value = '.alt';

        hydrate.resolve({ missingTargets: [], blockers: [] });
        await renamePromise;

        expect(font.renameGlyphs).toHaveBeenCalledTimes(1);
        const [renamesArg, optionsArg] = font.renameGlyphs.mock.calls[0];
        expect([...renamesArg.entries()]).toEqual([
            ['aacute.001', 'aacute.sc']
        ]);
        expect(optionsArg).toBeDefined();
        expect([
            ...optionsArg.referenceRewires.get('aacute.001').entries()
        ]).toEqual([['a', 'a.sc']]);
    });
});
