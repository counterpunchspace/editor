/**
 * Cycle 68 Compile & Storage Pipeline Audit Fixes (CM-1 – CM-3):
 * - CM-1 (P0): Cross-plugin single-file Save As of a local sparse font must not
 *   treat inherited `FilesystemPlugin.prototype.stripOwnedFontData` as needing
 *   stripping (which bypassed `serializeCachedLocalFontForSourceSave` and
 *   silently dropped all unhydrated glyphs), and must hydrate all local glyphs
 *   if a custom source plugin actually overrides `stripOwnedFontData`.
 * - CM-2 (P1): `LocalSparseHydrator` must be disposed on font switch and guard
 *   against disposal or `window.patchSyncEngine` replacement before/after every
 *   `await` in `hydrateMissingNames()` so in-flight batches never inject stale
 *   glyph shards into a newly opened font's worker Y.Doc set.
 * - CM-3 (P1): `FontCompilation.handleWorkerError()` must detach and reject
 *   `fontInterpolation` when `connectInterpolation` is enabled so in-flight and
 *   subsequent `interpolateGlyph()` calls fail cleanly instead of hanging forever.
 */

const { OpenedFont } = require('../js/font-manager');
const { saveCurrentFontAs } = require('../js/font-files');
const { FilesystemPlugin } = require('../js/filesystem-plugins');
const {
    LocalSparseHydrator,
    buildLocalSparseBootstrap
} = require('../js/local-sparse-hydrator');
const { FontCompilation, fontCompilation } = require('../js/font-compilation');
const { fontInterpolation } = require('../js/font-interpolation');

class StubFilesystemPlugin extends FilesystemPlugin {
    constructor(id) {
        super();
        this._id = id;
        this.writes = [];
        this.afterSave = jest.fn(async () => undefined);
    }

    getId() {
        return this._id;
    }

    getName() {
        return this._id;
    }

    getAdapter() {
        return {
            writeFile: jest.fn(async (path, content) => {
                this.writes.push({ path, content });
            }),
            getFileHandle: jest.fn(async () => null)
        };
    }
}

class StrippingFilesystemPlugin extends StubFilesystemPlugin {
    stripOwnedFontData(fontJson) {
        const clone = { ...fontJson };
        delete clone.customOwned;
        return clone;
    }
}

function makeSparseBootstrap() {
    const entries = [
        {
            name: '.notdef',
            codepoints: [],
            category: 'Base',
            exported: true,
            component_deps: [],
            metrics_deps: []
        },
        {
            name: 'A',
            codepoints: [65],
            category: 'Base',
            exported: true,
            component_deps: [],
            metrics_deps: []
        },
        {
            name: 'B',
            codepoints: [66],
            category: 'Base',
            exported: true,
            component_deps: [],
            metrics_deps: []
        }
    ];
    const bootstrap = buildLocalSparseBootstrap({
        filename: 'BigFont.glyphs',
        coreFontJson: JSON.stringify({
            upm: 1000,
            version: [1, 0],
            axes: [],
            masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
            glyphs: [],
            glyph_order: entries.map((e) => e.name),
            format_specific: {}
        }),
        glyphOrder: entries.map((e) => e.name),
        glyphCatalog: entries
    });
    bootstrap.isSparse = true;
    return bootstrap;
}

describe('Cycle 68 Compile & Storage Audit Fixes (CM-1 – CM-3)', () => {
    let origFontManager;
    let origFontCompilation;
    let origPatchSyncEngine;
    let origWorker;
    let origSendMessage;
    let origAwaitReady;
    let origRequestGlyphsJsonBatch;
    let origReplaceWorkerDocuments;
    let origInterpWorker;

    beforeEach(() => {
        origFontManager = window.fontManager;
        origFontCompilation = window.fontCompilation;
        origPatchSyncEngine = window.patchSyncEngine;
        origWorker = fontCompilation.worker;
        origSendMessage = fontCompilation.sendMessage;
        origAwaitReady = fontCompilation.awaitWorkerDocumentReadyForCompile;
        origRequestGlyphsJsonBatch = fontCompilation.requestGlyphsJsonBatch;
        origReplaceWorkerDocuments = fontCompilation.replaceWorkerDocuments;
        origInterpWorker = fontInterpolation.worker;

        window.fontCompilation = fontCompilation;
        fontCompilation.setWorkerCacheDocumentReady(true);
    });

    afterEach(() => {
        window.fontManager = origFontManager;
        window.fontCompilation = origFontCompilation;
        window.patchSyncEngine = origPatchSyncEngine;
        fontCompilation.worker = origWorker;
        fontCompilation.sendMessage = origSendMessage;
        fontCompilation.awaitWorkerDocumentReadyForCompile = origAwaitReady;
        fontCompilation.requestGlyphsJsonBatch = origRequestGlyphsJsonBatch;
        fontCompilation.replaceWorkerDocuments = origReplaceWorkerDocuments;
        fontCompilation.resetWorkerDocumentTracking();
        fontInterpolation.resetRequestTracking();
        fontInterpolation.worker = origInterpWorker;
    });

    test('CM-1a: cross-plugin Save As of a local sparse font uses serializeCachedLocalFontForSourceSave when sourcePlugin inherits base stripOwnedFontData', async () => {
        fontCompilation.worker = {};
        fontCompilation.awaitWorkerDocumentReadyForCompile = jest.fn(
            async () => undefined
        );
        fontCompilation.sendMessage = jest.fn(async () => ({
            result: '{\n.formatVersion = 3;\nglyphs = (A, B, C);\n}\n'
        }));

        const sourcePlugin = new StubFilesystemPlugin('memory');
        const targetPlugin = new StubFilesystemPlugin('disk');
        // Model only holds hydrated working set (`A`), while worker holds all glyphs.
        const font = new OpenedFont(
            JSON.stringify({
                glyphs: [{ name: 'A', layers: [] }],
                masters: [],
                axes: []
            }),
            '/BigFont.glyphs',
            sourcePlugin
        );
        const hydrateAllLocalGlyphs = jest.fn(async () => undefined);

        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await saveCurrentFontAs(targetPlugin, '/SavedBigFont.glyphs', {
            exists: false
        });

        expect(fontCompilation.sendMessage).toHaveBeenCalledWith({
            type: 'sourceWasmOp',
            op: 'save_cached_font_as_glyphs',
            args: []
        });
        expect(hydrateAllLocalGlyphs).not.toHaveBeenCalled();
        expect(targetPlugin.writes).toEqual([
            {
                path: '/SavedBigFont.glyphs',
                content: '{\n.formatVersion = 3;\nglyphs = (A, B, C);\n}\n'
            }
        ]);
    });

    test('CM-1b: cross-plugin Save As of a local sparse font hydrates all local glyphs before stripping when sourcePlugin overrides stripOwnedFontData', async () => {
        fontCompilation.worker = {};
        fontCompilation.awaitWorkerDocumentReadyForCompile = jest.fn(
            async () => undefined
        );
        fontCompilation.sendMessage = jest.fn(async () => ({
            result: 'should-not-use-cached-save'
        }));

        const sourcePlugin = new StrippingFilesystemPlugin('custom-src');
        const targetPlugin = new StubFilesystemPlugin('disk');
        const font = new OpenedFont(
            JSON.stringify({
                glyphs: [{ name: 'A', layers: [] }],
                masters: [],
                axes: [],
                customOwned: 'secret'
            }),
            '/Custom.babelfont',
            sourcePlugin
        );
        const events = [];
        const hydrateAllLocalGlyphs = jest.fn(async () => {
            events.push('hydrateAllLocalGlyphs');
            // Simulate hydration adding the previously unloaded glyph `B`.
            font.babelfontData.glyphs.push({ name: 'B', layers: [] });
        });
        const origSyncJsonFromModel = font.syncJsonFromModel.bind(font);
        font.syncJsonFromModel = jest.fn(() => {
            events.push('syncJsonFromModel');
            origSyncJsonFromModel();
        });

        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await saveCurrentFontAs(targetPlugin, '/SavedCustom.babelfont', {
            exists: false
        });

        expect(hydrateAllLocalGlyphs).toHaveBeenCalledTimes(1);
        expect(events).toEqual(['hydrateAllLocalGlyphs', 'syncJsonFromModel']);
        expect(targetPlugin.writes).toHaveLength(1);
        const written = JSON.parse(targetPlugin.writes[0].content);
        expect(written.customOwned).toBeUndefined();
        expect(written.glyphs.map((g) => g.name)).toEqual(['A', 'B']);
    });

    test('CM-2a: LocalSparseHydrator.dispose() aborts an in-flight batch before mutating bridge or worker', async () => {
        const bootstrap = makeSparseBootstrap();
        const hydrator = new LocalSparseHydrator(bootstrap);

        let resolveBatch;
        fontCompilation.requestGlyphsJsonBatch = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveBatch = resolve;
                })
        );
        fontCompilation.replaceWorkerDocuments = jest.fn(async () => undefined);

        const bridge = {
            isTombstonedGlyphDocument: () => false,
            hasResidentGlyphDocument: () => false,
            hydrateLocalGlyphsFromWorker: jest.fn(() => [
                { documentId: 'glyph:1', bytes: new Uint8Array([1, 2, 3]) }
            ])
        };
        window.patchSyncEngine = bridge;

        const hydratePromise = hydrator.ensureHydrated({
            glyphNames: ['A'],
            purpose: 'compile'
        });

        // Wait for requestGlyphsJsonBatch to be in flight.
        await Promise.resolve();
        expect(fontCompilation.requestGlyphsJsonBatch).toHaveBeenCalledTimes(1);

        // Simulate switching fonts while the worker batch is in flight.
        hydrator.dispose();
        expect(hydrator.isActive()).toBe(false);

        resolveBatch([{ name: 'A', layers: [] }]);
        const result = await hydratePromise;

        expect(result).toEqual([]);
        expect(bridge.hydrateLocalGlyphsFromWorker).not.toHaveBeenCalled();
        expect(fontCompilation.replaceWorkerDocuments).not.toHaveBeenCalled();
    });

    test('CM-2b: LocalSparseHydrator aborts mid-batch if window.patchSyncEngine changes during await', async () => {
        const bootstrap = makeSparseBootstrap();
        const hydrator = new LocalSparseHydrator(bootstrap);

        let resolveBatch;
        fontCompilation.requestGlyphsJsonBatch = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveBatch = resolve;
                })
        );
        fontCompilation.replaceWorkerDocuments = jest.fn(async () => undefined);

        const oldBridge = {
            isTombstonedGlyphDocument: () => false,
            hasResidentGlyphDocument: () => false,
            hydrateLocalGlyphsFromWorker: jest.fn(() => [
                { documentId: 'glyph:1', bytes: new Uint8Array([1, 2, 3]) }
            ])
        };
        const newBridge = {
            isTombstonedGlyphDocument: () => false,
            hasResidentGlyphDocument: () => false,
            hydrateLocalGlyphsFromWorker: jest.fn(() => [])
        };
        window.patchSyncEngine = oldBridge;

        const hydratePromise = hydrator.hydrateAll();
        await Promise.resolve();
        expect(fontCompilation.requestGlyphsJsonBatch).toHaveBeenCalledTimes(1);

        // Replace patchSyncEngine (new font opened) before batch resolves.
        window.patchSyncEngine = newBridge;
        resolveBatch([{ name: 'A', layers: [] }]);
        await hydratePromise;

        expect(oldBridge.hydrateLocalGlyphsFromWorker).not.toHaveBeenCalled();
        expect(newBridge.hydrateLocalGlyphsFromWorker).not.toHaveBeenCalled();
        expect(fontCompilation.replaceWorkerDocuments).not.toHaveBeenCalled();
    });

    test('CM-3: FontCompilation.handleWorkerError rejects in-flight fontInterpolation requests and detaches dead worker', async () => {
        const compiler = new FontCompilation({ connectInterpolation: true });
        const fakeWorker = {
            postMessage: jest.fn(),
            terminate: jest.fn()
        };
        compiler.worker = fakeWorker;
        compiler.isInitialized = true;
        fontInterpolation.setWorker(fakeWorker);

        const pendingInterpolation = fontInterpolation.interpolateGlyph('A', {
            wght: 500
        });
        expect(fakeWorker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'interpolate',
                glyphName: 'A'
            })
        );

        compiler.handleWorkerError({ message: 'WASM trap' });

        await expect(pendingInterpolation).rejects.toThrow(
            /Font compilation worker error: WASM trap/
        );
        expect(fontInterpolation.worker).toBeNull();
        await expect(
            fontInterpolation.interpolateGlyph('A', { wght: 500 })
        ).rejects.toThrow(/Worker not initialized/);
    });
});
