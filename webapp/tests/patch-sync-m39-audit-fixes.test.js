/**
 * Mega-Round 39 audit regression tests:
 *  - #1816.1: PatchSyncEngine.renameGlyphs + Font.renameGlyphs sparse & read-only guards
 *  - #1816.2: GlyphOverviewFilterManager font-switch openGeneration guard + timer cleanup
 *  - #1816.3: GlyphOverviewView tilesByGlyphName O(1) index across add/remove/rename
 *  - #1816.4: PatchSyncEngine.encodeDocumentSetForSeed({ copyBytes: false })
 *  - #1816.8: FontInfoManager.captureScrollPosition overlapping timer cancellation
 *  - #1817.1: FontInfoManager axis delete/reorder/tag-rename station-topology gate
 *  - #1817.2: Font.deleteGlyphs + DeleteGlyphsDialog sparse write-closure preflight
 *  - #1817.3: FontInfoManager.renameNamedItem post-dialog planClassReferenceRename recompute
 */

jest.mock('../js/ui/confirm-dialog', () => ({
    showChoiceDialog: jest.fn(),
    showConfirmDialog: jest.fn(),
    mountModalOverlay: jest.fn(() => () => {})
}));

jest.mock('../js/glyph-canvas/edit-refusal-notice', () => ({
    reportRefusedEdit: jest.fn()
}));

const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');
const { DeleteGlyphsDialog } = require('../js/delete-glyphs-dialog');
const { showChoiceDialog } = require('../js/ui/confirm-dialog');
const { reportRefusedEdit } = require('../js/glyph-canvas/edit-refusal-notice');

function makeTwoGlyphFontJson() {
    return {
        upm: 1000,
        axes: [
            {
                id: 'axis-wght',
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 400,
                default: 400,
                max: 700
            },
            {
                id: 'axis-wdth',
                tag: 'wdth',
                name: { dflt: 'Width' },
                min: 75,
                default: 100,
                max: 125
            }
        ],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400, wdth: 100 },
                metrics: {},
                kerning: {},
                kerning_rtl: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                id: 'gid-a',
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'm1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: []
                    }
                ]
            },
            {
                id: 'gid-aacute',
                name: 'aacute',
                category: 'Base',
                codepoints: [225],
                layers: [
                    {
                        id: 'm1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [
                            { reference: 'a', transform: [1, 0, 0, 1, 0, 0] }
                        ]
                    }
                ]
            }
        ],
        features: {
            prefixes: {},
            classes: {
                vowels: { code: 'a e i', automatic: false }
            },
            features: [
                ['ss01', { code: 'sub @vowels by @vowels;', automatic: false }]
            ]
        },
        format_specific: {
            'com.counterpunch.cloud': {
                glyphCatalog: {
                    'gid-a': { glyphId: 'gid-a', name: 'a', generation: 1 },
                    'gid-aacute': {
                        glyphId: 'gid-aacute',
                        name: 'aacute',
                        generation: 1
                    }
                }
            }
        }
    };
}

describe('Mega-Round 39 audit fixes', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.changeBridge;
        delete window.currentFontModel;
        delete window.cloudPlugin;
        delete window.fontManager;
        jest.clearAllMocks();
        jest.useRealTimers();
    });

    test('#1816.1: PatchSyncEngine.renameGlyphs enforces read-only and sparse write-closure guards', () => {
        const engine = new PatchSyncEngine('w-m39-1');
        const fontJson = makeTwoGlyphFontJson();
        engine.initFromJson(fontJson);
        window.patchSyncEngine = engine;

        // Read-only cloud asset must be refused before any mutation.
        window.cloudPlugin = {
            canMutateCurrentAsset: () => false
        };
        expect(() =>
            engine.renameGlyphs([{ oldName: 'a', newName: 'a.alt' }], 'Rename')
        ).toThrow();
        expect(engine.hasGlyphInYDoc('a')).toBe(true);
        delete window.cloudPlugin;

        // Sparse session with non-resident dependent `aacute` must be refused.
        engine.setSparseResidency(true, ['gid-a']);
        jest.spyOn(engine, 'listSparseWriteBlockers').mockReturnValue([
            'aacute'
        ]);
        expect(() =>
            engine.renameGlyphs([{ oldName: 'a', newName: 'a.alt' }], 'Rename')
        ).toThrow(/aacute/);
        expect(engine.hasGlyphInYDoc('a')).toBe(true);
        engine.destroy();
    });

    test('#1816.4: PatchSyncEngine.encodeDocumentSetForSeed returns fresh buffers isolated from _encodedDocCache', () => {
        const engine = new PatchSyncEngine('w-m39-seed');
        engine.initFromJson(makeTwoGlyphFontJson());
        const cachedShards = engine.encodeDocumentSet({ copyBytes: false });
        const cachedBuffers = new Set(cachedShards.map((s) => s.bytes.buffer));
        const shards = engine.encodeDocumentSetForSeed();
        expect(shards.length).toBeGreaterThan(0);
        for (const shard of shards) {
            expect(shard.bytes).toBeInstanceOf(Uint8Array);
            expect(cachedBuffers.has(shard.bytes.buffer)).toBe(false);
            const doc = new Y.Doc();
            expect(() => Y.applyUpdate(doc, shard.bytes)).not.toThrow();
            doc.destroy();
        }
        engine.destroy();
    });

    test('#1817.2: Font.deleteGlyphs enforces sparse write blockers and DeleteGlyphsDialog hydrates dependents first', async () => {
        const fontJson = makeTwoGlyphFontJson();
        const font = new Font(fontJson);
        window.currentFontModel = font;

        let blockers = ['aacute'];
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            listSparseWriteBlockers: jest.fn(() => blockers)
        };

        expect(() => font.deleteGlyphs(['a'])).toThrow(/aacute/);
        expect(font.findGlyph('a')).toBeTruthy();

        // DeleteGlyphsDialog.open hydrates dependents via fontManager.ensureSparseHydration
        // and reports refusal when blockers remain.
        const ensureSparseHydration = jest.fn(async () => {});
        window.fontManager = { ensureSparseHydration };

        const dialog = new DeleteGlyphsDialog();
        const showConfirmSpy = jest
            .spyOn(dialog, 'showConfirm')
            .mockResolvedValue(true);

        dialog.open(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(ensureSparseHydration).toHaveBeenCalledWith({
            glyphNames: ['a'],
            purpose: 'ui'
        });
        expect(showConfirmSpy).not.toHaveBeenCalled();
        expect(reportRefusedEdit).toHaveBeenCalledTimes(1);

        // Once dependents hydrate (no blockers), preflight + confirm runs.
        blockers = [];
        dialog.open(['a']);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(showConfirmSpy).toHaveBeenCalledTimes(1);
    });

    test('#1816.2: GlyphOverviewFilterManager aborts stale refresh on font switch and clears count timeouts', async () => {
        const {
            glyphOverviewFilterManager
        } = require('../js/glyph-overview-filters');

        const manager = glyphOverviewFilterManager;
        const clearTimeoutSpy = jest.spyOn(window, 'clearTimeout');
        window.currentFontModel = { glyphs: [{ name: 'a' }] };

        let resolveFilter;
        const filterPromise = new Promise((resolve) => {
            resolveFilter = resolve;
        });

        const fakePlugin = {
            path: 'builtin/test',
            keyword: 'test',
            display_name: 'Test',
            classifications: new Map([['a', 'match']]),
            glyphCount: undefined,
            hasError: false,
            cachedDataVersion: undefined,
            cachedContextVersion: undefined
        };

        const origPlugins = manager.plugins;
        const origUserFilters = manager.userFilters;
        const origActiveFilters = manager.activeFilters;
        manager.plugins = [fakePlugin];
        manager.userFilters = [];
        manager.activeFilters = [];
        manager.openRecountPending = true;

        const snapSpy = jest
            .spyOn(manager, 'getCurrentFontSnapshotJson')
            .mockReturnValue('{"glyphs":[{"name":"a"}]}');
        const verSpy = jest
            .spyOn(manager, 'getCurrentDataVersion')
            .mockReturnValue(42);
        const execSpy = jest
            .spyOn(manager, 'executeFilter')
            .mockImplementation(() => filterPromise);
        const updateSpy = jest
            .spyOn(manager, 'updatePluginCount')
            .mockImplementation(() => {});

        const refreshPromise = manager.refreshPlugins();
        // Yield until executeFilter is invoked
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Simulate a new font opening mid-refresh
        window.dispatchEvent(new CustomEvent('fontLoaded'));
        resolveFilter({ status: 'full', results: [], groups: {} });
        await refreshPromise;

        // Stale result must NOT poison cachedDataVersion or clear openRecountPending
        expect(fakePlugin.cachedDataVersion).toBeUndefined();
        expect(manager.openRecountPending).toBe(true);
        // Count timeout timer must have been cleared in finally
        expect(clearTimeoutSpy).toHaveBeenCalled();

        snapSpy.mockRestore();
        verSpy.mockRestore();
        execSpy.mockRestore();
        updateSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        manager.plugins = origPlugins;
        manager.userFilters = origUserFilters;
        manager.activeFilters = origActiveFilters;
    });

    test('#1816.3: GlyphOverviewView tilesByGlyphName stays synced across set, delete, clear, and fallback', () => {
        const { GlyphOverviewView } = require('../js/glyph-overview-view');
        const view = Object.create(GlyphOverviewView.prototype);
        view.tiles = new Map();
        view.tilesByGlyphName = new Map();

        const tileA = { glyphId: 'id-1', glyphName: 'a' };
        const tileB = { glyphId: 'id-2', glyphName: 'b' };
        view.registerTile('id-1', tileA);
        view.registerTile('id-2', tileB);
        expect(view.getTileByGlyphName('a')).toBe(tileA);
        expect(view.getTileByGlyphName('b')).toBe(tileB);

        // Unregister removes from both maps
        view.unregisterTile('id-1', tileA);
        expect(view.getTileByGlyphName('a')).toBeUndefined();
        expect(view.tilesByGlyphName.has('a')).toBe(false);

        // Direct insertion into `this.tiles` (as in legacy tests) still resolves via fallback
        const tileC = { glyphId: 'id-3', glyphName: 'c' };
        view.tiles.set('id-3', tileC);
        expect(view.getTileByGlyphName('c')).toBe(tileC);

        // Clear empties both maps
        view.clearTiles();
        expect(view.tiles.size).toBe(0);
        expect(view.tilesByGlyphName.size).toBe(0);
    });

    test('#1816.8: FontInfoManager.captureScrollPosition cancels overlapping restore timers', () => {
        jest.useFakeTimers();
        const { fontInfoManager } = require('../js/font-info');

        const root = document.createElement('div');
        root.scrollTop = 120;
        const restore1 = fontInfoManager.captureScrollPosition(root);
        restore1();

        // User scrolls to 300 and a second refresh captures & restores 300
        root.scrollTop = 300;
        const restore2 = fontInfoManager.captureScrollPosition(root);
        restore2();

        // Advance past 150ms — first restore's timers must be cancelled so scrollTop stays 300
        jest.advanceTimersByTime(200);
        expect(root.scrollTop).toBe(300);
    });

    test('#1817.1: FontInfoManager blocks axis delete, reorder, and tag rename when station topology gate is closed', () => {
        const { fontInfoManager } = require('../js/font-info');
        const font = new Font(makeTwoGlyphFontJson());
        font.getStationTopologyGate = () => ({
            allowed: false,
            reason: 'Sparse glyphs must be loaded first.',
            canReopenWithAllGlyphs: true
        });
        window.currentFontModel = font;

        const forceRefreshSpy = jest
            .spyOn(fontInfoManager, 'forceRefreshVisibleAxesContent')
            .mockImplementation(() => {});

        fontInfoManager.selectedAxisIndices = new Set([0]);
        fontInfoManager.removeSelectedAxisRecord();
        expect(font.axes.length).toBe(2);
        expect(reportRefusedEdit).toHaveBeenCalledTimes(1);

        fontInfoManager.reorderAxesList(0, 2);
        expect(font.axes.map((a) => a.tag)).toEqual(['wght', 'wdth']);
        expect(reportRefusedEdit).toHaveBeenCalledTimes(2);

        fontInfoManager.commitAxisTagFieldValue(0, 'opsz');
        expect(font.axes[0].tag).toBe('wght');
        expect(reportRefusedEdit).toHaveBeenCalledTimes(3);

        forceRefreshSpy.mockRestore();
    });

    test('#1817.3: FontInfoManager.renameNamedItem recomputes class references post-dialog and preserves collaborator edits', async () => {
        const { fontInfoManager } = require('../js/font-info');
        const font = new Font(makeTwoGlyphFontJson());
        window.currentFontModel = font;

        let resolveChoice;
        showChoiceDialog.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveChoice = resolve;
                })
        );

        const loadSpy = jest
            .spyOn(fontInfoManager, 'loadAllLists')
            .mockImplementation(() => {});
        const selectSpy = jest
            .spyOn(fontInfoManager, 'selectItem')
            .mockImplementation(() => {});
        const closeSettingsSpy = jest
            .spyOn(fontInfoManager, 'closePluginSettingsForm')
            .mockImplementation(() => {});

        const renamePromise = fontInfoManager.renameNamedItem(
            'class',
            'vowels',
            'latinVowels'
        );

        // Collaborator inserts a new feature at index 0 and edits ss01 while dialog is open
        font.features.features.unshift([
            'liga',
            { code: 'sub f i by f_i;', automatic: false }
        ]);
        font.features.features[1][1].code =
            'sub @vowels by @vowels; # collab comment';

        resolveChoice('update');
        await renamePromise;

        // Collaborator's new feature at index 0 is untouched, and ss01 at its new index 1
        // has both the renamed class reference AND the collaborator's comment preserved.
        expect(font.features.features[0][0]).toBe('liga');
        expect(font.features.features[0][1].code).toBe('sub f i by f_i;');
        expect(font.features.features[1][0]).toBe('ss01');
        expect(font.features.features[1][1].code).toBe(
            'sub @latinVowels by @latinVowels; # collab comment'
        );
        expect(font.features.classes.latinVowels).toBeTruthy();
        expect(font.features.classes.vowels).toBeUndefined();

        loadSpy.mockRestore();
        selectSpy.mockRestore();
        closeSettingsSpy.mockRestore();
    });

    test('#1889: _syncAllGlyphsFromYDoc preserves live non-tombstoned catalog/resident glyphs absent from glyphOrder while omitting deleted ones', () => {
        const engine = new PatchSyncEngine('w-m39-order-gap');
        const fontJson = makeTwoGlyphFontJson();
        // Add a third tombstoned glyph in catalog to prove deleted entries stay omitted.
        fontJson.format_specific['com.counterpunch.cloud'].glyphCatalog[
            'gid-deleted'
        ] = {
            glyphId: 'gid-deleted',
            name: 'deletedGlyph',
            deleted: true,
            generation: 2
        };
        engine.initFromJson(fontJson);

        // Remove `aacute` from font-core `glyphOrder` while keeping it live in
        // `glyphCatalog` and resident in `_glyphDocs` (reproducing 41003 pass #3).
        engine.yDoc.transact(() => {
            const order = engine.fontMap.get('glyphOrder');
            const idx = order.toArray().indexOf('aacute');
            if (idx >= 0) {
                order.delete(idx, 1);
            }
        });
        expect(engine.fontMap.get('glyphOrder').toArray()).not.toContain(
            'aacute'
        );

        // Trigger a full model glyph sync (as font-deps / unload does).
        engine._syncAllGlyphsFromYDoc();

        const syncedNames = engine
            .getFontJsonSnapshot()
            .glyphs.map((g) => g.name);
        expect(syncedNames).toContain('a');
        expect(syncedNames).toContain('aacute');
        expect(syncedNames).not.toContain('deletedGlyph');
        engine.destroy();
    });

    test('#1900: undo/redo of glyph delete flushes _pendingDestroyedGlyphIds so subsequent delete targets the real glyphId', () => {
        const engine = new PatchSyncEngine('w-m39-destroy-flush');
        const fontJson = makeTwoGlyphFontJson();
        engine.initFromJson(fontJson);

        const originalDocId = engine.glyphDocumentIdForName('aacute');
        expect(originalDocId).toBe('glyph:gid-aacute');

        // Delete `aacute`, undo, redo, undo (exact step 55 -> 89 -> 90 -> 91 sequence).
        const snapshotAacute = JSON.parse(
            JSON.stringify(
                engine
                    .getFontJsonSnapshot()
                    .glyphs.find((g) => g.name === 'aacute')
            )
        );
        engine.beginTransaction('Delete glyph aacute', null, {
            compileChangeSource: 'model-edit',
            compileEditType: null
        });
        engine.recordRemove(['glyphs', 'aacute'], snapshotAacute);
        engine.endTransaction();
        expect(engine.glyphDocumentIdForName('aacute')).toBeNull();

        // Undo delete -> restores gid-aacute
        expect(engine.undo('aacute')).toBeTruthy();
        expect(engine.glyphDocumentIdForName('aacute')).toBe(originalDocId);

        // Redo delete -> removes gid-aacute AND flushes _pendingDestroyedGlyphIds
        expect(engine.redo('aacute')).toBeTruthy();
        expect(engine.glyphDocumentIdForName('aacute')).toBeNull();

        // Undo delete again -> restores gid-aacute cleanly without armed pending destroy
        expect(engine.undo('aacute')).toBeTruthy();
        expect(engine.glyphDocumentIdForName('aacute')).toBe(originalDocId);

        // Unrelated local commit must NOT evict `aacute` from `_glyphIdByName`
        engine.recordChange(['glyphs', 'a', 'layers', 'm1'], 'width', 500, 520);
        expect(engine.glyphDocumentIdForName('aacute')).toBe(originalDocId);

        // Subsequent delete of `aacute` must remove the original `gid-aacute`, never inventing a random UUID
        const emittedDocIds = [];
        const listener = (_update, _origin, _meta, docId) => {
            if (typeof docId === 'string') {
                emittedDocIds.push(docId);
            }
        };
        engine.onLocalUpdate(listener);
        engine.beginTransaction('Delete glyph aacute again', null, {
            compileChangeSource: 'model-edit',
            compileEditType: null
        });
        engine.recordRemove(['glyphs', 'aacute'], snapshotAacute);
        engine.endTransaction();
        engine.offLocalUpdate(listener);

        expect(emittedDocIds).toContain('glyph:gid-aacute');
        expect(
            emittedDocIds.filter(
                (id) => id.startsWith('glyph:') && id !== 'glyph:gid-aacute'
            )
        ).toEqual([]);
        expect(engine.glyphDocumentIdForName('aacute')).toBeNull();
        expect(engine.hasGlyphInYDoc('aacute')).toBe(false);
        engine.destroy();
    });
});
