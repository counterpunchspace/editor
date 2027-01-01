/**
 * Cycle 59 Compile Pipeline Audit Fixes (CM-1):
 * - CM-1: Local sparse saves (`serializeCachedLocalFontForSourceSave` and
 *   `OpenedFont.saveFolderSource`) must require the worker document cache to
 *   be in `'ready'` state via `requireWorkerDocumentReadyForCompile`, not just
 *   drain pending syncs via `awaitWorkerDocumentReadyForCompile`. Otherwise a
 *   poisoned worker cache whose `_docSyncTail` was cleared (e.g. a queued
 *   `mirrorYjsUpdate` short-circuiting after an earlier failure, or
 *   `setWorkerCacheDocumentReady(false)`) silently writes stale `FONT_CACHE`
 *   to disk and marks the font as saved.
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

describe('Cycle 59 Compile Pipeline Audit Fixes (CM-1)', () => {
    let origFontManager;
    let origFontCompilation;
    let origWorker;
    let origIsInitialized;
    let origSendMessage;

    beforeEach(() => {
        origFontManager = window.fontManager;
        origFontCompilation = window.fontCompilation;
        origWorker = fontCompilation.worker;
        origIsInitialized = fontCompilation.isInitialized;
        origSendMessage = fontCompilation.sendMessage;
        window.fontCompilation = fontCompilation;
        fontCompilation.resetWorkerDocumentTracking();
    });

    afterEach(() => {
        window.fontManager = origFontManager;
        window.fontCompilation = origFontCompilation;
        fontCompilation.worker = origWorker;
        fontCompilation.isInitialized = origIsInitialized;
        fontCompilation.sendMessage = origSendMessage;
        fontCompilation.resetWorkerDocumentTracking();
    });

    /**
     * Put `fontCompilation` into the exact poisoned-with-cleared-tail state:
     * 1. Seed worker to `'ready'`.
     * 2. Queue two `mirrorYjsUpdate` calls while seeded.
     * 3. Fail the first (`poisoned`), letting the second short-circuit on
     *    `!hasSeededWorkerDocuments()` and clear `_docSyncTail` to `null`.
     */
    async function poisonViaQueuedMirrorAfterFailure() {
        const posted = [];
        const resolvers = [];
        fontCompilation.worker = {
            postMessage: jest.fn((msg) => {
                posted.push(msg);
                if (msg.type === 'sourceWasmOp') {
                    fontCompilation.handleWorkerMessage({
                        data: {
                            id: msg.id,
                            type: 'sourceWasmOp',
                            result:
                                msg.op === 'save_cached_font_source_entries'
                                    ? JSON.stringify({
                                          files: {
                                              'fontinfo.plist':
                                                  '{\n.formatVersion = 3;\n}\n'
                                          },
                                          removed: []
                                      })
                                    : '{\n.formatVersion = 3;\n}\n'
                        }
                    });
                    return;
                }
                resolvers.push(msg);
            }),
            terminate: jest.fn()
        };
        fontCompilation.isInitialized = true;

        const seedPromise = fontCompilation.seedWorkerDocumentSet(
            [{ documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }],
            { skipInitAwait: true }
        );
        const seedMsg = resolvers.shift();
        fontCompilation.handleWorkerMessage({
            data: { id: seedMsg.id, type: 'seedYdoc', success: true }
        });
        await seedPromise;
        expect(fontCompilation.workerDocCacheState.kind).toBe('ready');

        const mirror1 = fontCompilation.mirrorYjsUpdate({
            type: 'applyYjsUpdate',
            documentId: 'font-core',
            update: new Uint8Array([4, 5])
        });
        const mirror2 = fontCompilation.mirrorYjsUpdate({
            type: 'applyYjsUpdate',
            documentId: 'font-core',
            update: new Uint8Array([6, 7])
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        const mirror1Msg = resolvers.shift();
        expect(mirror1Msg?.type).toBe('applyYjsUpdate');
        fontCompilation.handleWorkerMessage({
            data: {
                id: mirror1Msg.id,
                type: 'applyYjsUpdate',
                error: 'ClockGapError: missing earlier clock'
            }
        });

        await expect(mirror1).rejects.toThrow(/ClockGapError/);
        await mirror2;

        // State is poisoned while `_docSyncTail` has drained to null.
        expect(fontCompilation.workerDocCacheState.kind).toBe('poisoned');
        await fontCompilation.awaitWorkerDocumentReadyForCompile();
        return posted;
    }

    test('CM-1: queued-mirror-after-failure poisoned cache rejects serializeCachedLocalFontForSourceSave without calling save_cached_font_*', async () => {
        const posted = await poisonViaQueuedMirrorAfterFailure();
        const postCountBeforeSave = posted.length;

        await expect(
            serializeCachedLocalFontForSourceSave('Test.glyphs')
        ).rejects.toThrow(/worker document cache is not ready/i);

        expect(posted.length).toBe(postCountBeforeSave);
    });

    test('CM-1: queued-mirror-after-failure poisoned cache rejects OpenedFont.saveFolderSource and keeps the font unsaved', async () => {
        const posted = await poisonViaQueuedMirrorAfterFailure();
        const postCountBeforeSave = posted.length;

        window.fontManager = { isLocalSparseFont: () => true };
        const plugin = makeSourcePluginStub();
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'Test.glyphspackage',
            plugin
        );
        font.folderSource = makeFolderSourceStub();
        font.documentState.noteChange();

        await expect(font.save()).rejects.toThrow(
            /worker document cache is not ready/i
        );

        expect(posted.length).toBe(postCountBeforeSave);
        expect(plugin.writes).toEqual([]);
        expect(font.documentState.isUnsaved).toBe(true);
    });

    test('CM-1: setWorkerCacheDocumentReady(false) rejects serializeCachedLocalFontForSourceSave and OpenedFont.saveFolderSource', async () => {
        fontCompilation.worker = {};
        fontCompilation.sendMessage = jest.fn(async () => ({
            result: '{}'
        }));
        fontCompilation.setWorkerCacheDocumentReady(true);
        fontCompilation.setWorkerCacheDocumentReady(false);
        expect(fontCompilation.workerDocCacheState.kind).toBe('poisoned');

        await expect(
            serializeCachedLocalFontForSourceSave('Test.babelfont')
        ).rejects.toThrow(/worker document cache is not ready/i);
        expect(fontCompilation.sendMessage).not.toHaveBeenCalled();

        window.fontManager = { isLocalSparseFont: () => true };
        const plugin = makeSourcePluginStub();
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'Test.glyphspackage',
            plugin
        );
        font.folderSource = makeFolderSourceStub();
        font.documentState.noteChange();

        await expect(font.save()).rejects.toThrow(
            /worker document cache is not ready/i
        );
        expect(fontCompilation.sendMessage).not.toHaveBeenCalled();
        expect(plugin.writes).toEqual([]);
        expect(font.documentState.isUnsaved).toBe(true);
    });
});
