/**
 * Cycle 57 Compile Pipeline Audit Fixes (CM-1, CM-2):
 * - CM-1: Local sparse folder saves (`saveFolderSource`) must await
 *   `fontCompilation.awaitWorkerDocumentReadyForCompile()` before calling
 *   `save_cached_font_source_entries` so in-flight/queued Yjs updates land in
 *   Rust's `FONT_CACHE` first.
 * - CM-2: Local sparse `.glyphs` and `.glyphspackage` saves must forward
 *   `OpenedFont.glyphsSaveVersion` (`3` or `4`) so Save As format-version
 *   selection is honored instead of silently dropped.
 */

const {
    OpenedFont,
    serializeCachedLocalFontForSourceSave
} = require('../js/font-manager');
const { fontCompilation } = require('../js/font-compilation');

function makeFolderSourceStub() {
    const written = new Map();
    return {
        layout: { format: 'glyphspackage', document: undefined },
        layoutEntries: () => ({}),
        documentText: () => undefined,
        has: (path) => written.has(path),
        managedPaths: () => Array.from(written.keys()),
        isUnchanged: () => false,
        record: (path, text) => written.set(path, text),
        forget: (path) => written.delete(path)
    };
}

function makeSourcePluginStub() {
    const writes = [];
    return {
        writes,
        getId: () => 'memory',
        getAdapter: () => ({
            writeFile: jest.fn(async (path, content) => {
                writes.push({ path, content });
            }),
            deleteItem: jest.fn(async () => undefined)
        }),
        afterSave: jest.fn(async () => undefined)
    };
}

describe('Cycle 57 Compile Pipeline Audit Fixes (CM-1, CM-2)', () => {
    let origFontManager;
    let origFontCompilation;
    let origWorker;
    let origSendMessage;
    let origAwaitReady;

    beforeEach(() => {
        origFontManager = window.fontManager;
        origFontCompilation = window.fontCompilation;
        origWorker = fontCompilation.worker;
        origSendMessage = fontCompilation.sendMessage;
        origAwaitReady = fontCompilation.awaitWorkerDocumentReadyForCompile;
        window.fontCompilation = fontCompilation;
        fontCompilation.setWorkerCacheDocumentReady(true);
    });

    afterEach(() => {
        window.fontManager = origFontManager;
        window.fontCompilation = origFontCompilation;
        fontCompilation.worker = origWorker;
        fontCompilation.sendMessage = origSendMessage;
        fontCompilation.awaitWorkerDocumentReadyForCompile = origAwaitReady;
        fontCompilation.resetWorkerDocumentTracking();
    });

    test('CM-1: local sparse saveFolderSource awaits worker document readiness before save_cached_font_source_entries', async () => {
        const events = [];
        let releaseReady;
        const readyPromise = new Promise((resolve) => {
            releaseReady = () => {
                events.push('worker-ready-resolved');
                resolve();
            };
        });

        fontCompilation.worker = {};
        fontCompilation.awaitWorkerDocumentReadyForCompile = jest.fn(() => {
            events.push('await-ready-called');
            return readyPromise;
        });
        fontCompilation.sendMessage = jest.fn(async (msg) => {
            events.push(`worker-op:${msg.op}`);
            return {
                result: JSON.stringify({
                    files: { 'fontinfo.plist': '{\n.formatVersion = 3;\n}\n' },
                    removed: []
                })
            };
        });

        window.fontManager = { isLocalSparseFont: () => true };

        const plugin = makeSourcePluginStub();
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'Test.glyphspackage',
            plugin
        );
        font.folderSource = makeFolderSourceStub();
        font.documentState.noteChange();

        window.fontManager.currentFont = font;
        const savePromise = font.save();
        // Let saveFolderSource reach the wait for the worker.
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            fontCompilation.awaitWorkerDocumentReadyForCompile
        ).toHaveBeenCalledTimes(1);
        expect(fontCompilation.sendMessage).not.toHaveBeenCalled();

        releaseReady();
        await savePromise;

        expect(events).toEqual([
            'await-ready-called',
            'worker-ready-resolved',
            'worker-op:save_cached_font_source_entries'
        ]);
        expect(font.documentState.isUnsaved).toBe(false);
    });

    test('CM-2: serializeCachedLocalFontForSourceSave forwards glyphsSaveVersion via save_cached_font_as_glyphs_with_version', async () => {
        const sent = [];
        fontCompilation.worker = {};
        fontCompilation.awaitWorkerDocumentReadyForCompile = jest.fn(
            async () => undefined
        );
        fontCompilation.sendMessage = jest.fn(async (msg) => {
            sent.push(msg);
            return { result: '{\n.formatVersion = 4;\n}\n' };
        });

        // Default / null version keeps using the 0-arg save_cached_font_as_glyphs op.
        await serializeCachedLocalFontForSourceSave('Test.glyphs');
        expect(sent[0]).toEqual({
            type: 'sourceWasmOp',
            op: 'save_cached_font_as_glyphs',
            args: []
        });

        // Explicit version routes to save_cached_font_as_glyphs_with_version.
        await serializeCachedLocalFontForSourceSave('Test.glyphs', 4);
        expect(sent[1]).toEqual({
            type: 'sourceWasmOp',
            op: 'save_cached_font_as_glyphs_with_version',
            args: ['4']
        });
    });

    test('CM-2: local sparse saveToSource (.glyphs) and saveFolderSource (.glyphspackage) forward glyphsSaveVersion', async () => {
        const sent = [];
        fontCompilation.worker = {};
        fontCompilation.awaitWorkerDocumentReadyForCompile = jest.fn(
            async () => undefined
        );
        fontCompilation.sendMessage = jest.fn(async (msg) => {
            sent.push(msg);
            if (msg.op === 'save_cached_font_source_entries') {
                return {
                    result: JSON.stringify({
                        files: {
                            'fontinfo.plist': '{\n.formatVersion = 4;\n}\n'
                        },
                        removed: []
                    })
                };
            }
            return { result: '{\n.formatVersion = 4;\n}\n' };
        });
        window.fontManager = { isLocalSparseFont: () => true };

        // 1. Single-file .glyphs save
        const glyphsPlugin = makeSourcePluginStub();
        const glyphsFont = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'Test.glyphs',
            glyphsPlugin
        );
        glyphsFont.glyphsSaveVersion = 4;
        glyphsFont.documentState.noteChange();
        window.fontManager.currentFont = glyphsFont;
        await glyphsFont.save();

        expect(sent[0]).toEqual({
            type: 'sourceWasmOp',
            op: 'save_cached_font_as_glyphs_with_version',
            args: ['4']
        });

        // 2. Folder .glyphspackage save (full-save branch)
        const pkgPlugin = makeSourcePluginStub();
        const pkgFont = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'Test.glyphspackage',
            pkgPlugin
        );
        pkgFont.folderSource = makeFolderSourceStub();
        pkgFont.glyphsSaveVersion = 4;
        pkgFont.documentState.noteChange();
        window.fontManager.currentFont = pkgFont;
        await pkgFont.save();

        expect(sent[1].op).toBe('save_cached_font_source_entries');
        expect(sent[1].args[0]).toBe('glyphspackage');
        expect(JSON.parse(sent[1].args[1]).glyphsSaveVersion).toBe(4);
    });
});
