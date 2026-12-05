/**
 * Cycle 58 Compile Pipeline Audit Fixes (CM-2):
 * - CM-2: Local sparse Save As to `.glyphs` (`saveCurrentFontAs` →
 *   `saveCurrentFontAsIn`) must forward `currentFont.glyphsSaveVersion` to
 *   `serializeCachedLocalFontForSourceSave(path, currentFont.glyphsSaveVersion)`
 *   so Glyphs 3/4 format version selection is honored instead of dropped.
 */

const { OpenedFont } = require('../js/font-manager');
const { saveCurrentFontAs } = require('../js/font-files');
const { FontCompilation, fontCompilation } = require('../js/font-compilation');
const { seedCompilerFromCommittedFont } = require('../js/committed-font-seed');

function makeSourcePluginStub(id = 'memory') {
    const writes = [];
    return {
        writes,
        getId: () => id,
        getAdapter: () => ({
            writeFile: jest.fn(async (path, content) => {
                writes.push({ path, content });
            })
        }),
        afterSave: jest.fn(async () => undefined)
    };
}

describe('Cycle 58 Compile Pipeline Audit Fixes (CM-2)', () => {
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

    test('CM-2: saveCurrentFontAs forwards glyphsVersion on local sparse .glyphs Save As', async () => {
        fontCompilation.worker = {};
        fontCompilation.awaitWorkerDocumentReadyForCompile = jest.fn(
            async () => undefined
        );
        fontCompilation.sendMessage = jest.fn(async () => ({
            result: '{\n.formatVersion = 4;\n}\n'
        }));

        const sourcePlugin = makeSourcePluginStub('memory');
        const targetPlugin = makeSourcePluginStub('memory');
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            '/original.glyphs',
            sourcePlugin
        );

        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => true,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await saveCurrentFontAs(targetPlugin, '/out.glyphs', {
            exists: false,
            glyphsVersion: 4
        });

        expect(fontCompilation.sendMessage).toHaveBeenCalledWith({
            type: 'sourceWasmOp',
            op: 'save_cached_font_as_glyphs_with_version',
            args: ['4']
        });
        expect(targetPlugin.writes).toEqual([
            {
                path: '/out.glyphs',
                content: '{\n.formatVersion = 4;\n}\n'
            }
        ]);
    });

    test('ClockGapError fix: seedCompilerFromCommittedFont initializes worker before snapshotting bridge and queues synchronous mirrorYjsUpdate behind seedYdoc', async () => {
        const events = [];
        const compiler = new FontCompilation();
        const posted = [];
        let resolveInit;
        const fakeWorker = {
            postMessage: jest.fn((msg) => {
                posted.push(msg);
                const { id, type } = msg;
                // Resolve worker replies asynchronously so we can assert
                // synchronous queueing during seeding.
                setTimeout(() => {
                    compiler.handleWorkerMessage({
                        data: { id, type, success: true }
                    });
                }, 0);
            }),
            terminate: jest.fn()
        };

        compiler.initialize = jest.fn(async () => {
            events.push('initialize:start');
            await new Promise((resolve) => {
                resolveInit = resolve;
            });
            compiler.worker = fakeWorker;
            compiler.isInitialized = true;
            events.push('initialize:done');
            return true;
        });

        const seedDocs = [
            { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
        ];
        const source = {
            buildWorkerSeedDocumentSet: jest.fn(() => {
                events.push('buildWorkerSeedDocumentSet');
                return seedDocs;
            })
        };

        const seedPromise = seedCompilerFromCommittedFont(source, compiler, {
            unavailable: 'Worker unavailable',
            noSnapshot: 'No snapshot'
        });

        // Flush microtasks: initialize() must have started, and the bridge
        // must NOT have been snapshotted yet while the worker is still booting.
        await Promise.resolve();
        expect(events).toEqual(['initialize:start']);
        expect(source.buildWorkerSeedDocumentSet).not.toHaveBeenCalled();

        // Finish worker initialization.
        resolveInit();
        await seedPromise;

        expect(events).toEqual([
            'initialize:start',
            'initialize:done',
            'buildWorkerSeedDocumentSet'
        ]);

        // Now verify the zero-microtask gap when already initialized:
        // a mirrorYjsUpdate called synchronously right after seedWorkerDocumentSet
        // starts must queue behind seedYdoc rather than being silently dropped.
        const freshCompiler = new FontCompilation();
        const freshPosted = [];
        const freshResolvers = [];
        freshCompiler.worker = {
            postMessage: jest.fn((msg) => {
                freshPosted.push(msg);
                freshResolvers.push(() => {
                    freshCompiler.handleWorkerMessage({
                        data: {
                            id: msg.id,
                            type: msg.type,
                            success: true
                        }
                    });
                });
            }),
            terminate: jest.fn()
        };
        freshCompiler.isInitialized = true;

        const seed2 = freshCompiler.seedWorkerDocumentSet(seedDocs, {
            skipInitAwait: true
        });
        const mirror2 = freshCompiler.mirrorYjsUpdate({
            type: 'applyYjsUpdate',
            documentId: 'font-core',
            update: new Uint8Array([9, 8, 7])
        });

        // seedYdoc must be posted synchronously (zero microtask gap), while
        // mirrorYjsUpdate queues behind seedYdoc rather than dropping the update.
        expect(freshPosted.map((m) => m.type)).toEqual(['seedYdoc']);

        // Resolve seedYdoc -> queued applyYjsUpdate must now post to the worker.
        freshResolvers.shift()();
        await seed2;
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(freshPosted.map((m) => m.type)).toEqual([
            'seedYdoc',
            'applyYjsUpdate'
        ]);

        freshResolvers.shift()();
        await mirror2;
    });
});
