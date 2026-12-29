jest.mock('../wasm-dist/babelfont_fontc_web.js', () =>
    require('./__mocks__/babelfontWasmMock')
);

const { FontCompilation } = require('../js/font-compilation');
const { serializeLocationJson } = require('../js/fontc-worker');
const {
    processCommittedEdit,
    reset: resetFunnel
} = require('../js/compiled-edit-funnel');

describe('Mega-Round 31 compile-pipeline audit fixes', () => {
    afterEach(() => {
        resetFunnel();
        jest.restoreAllMocks();
    });

    test('M31.1: mirrorYjsUpdate is fenced when seedWorkerDocumentSet bumps replaceFlushEpoch mid-flight', async () => {
        const fc = new FontCompilation({ connectInterpolation: false });
        const postedMessages = [];

        fc.isInitialized = true;
        fc._workerDocCacheState = {
            kind:
                fc.workerDocCacheState.kind === 'ready' ? 'ready' : 'mutating',
            epoch: fc.workerDocCacheState.epoch,
            replaceEpoch: fc.workerDocCacheState.replaceEpoch,
            seeded: true,
            inFlight: 0,
            queuedMirrors: 0,
            loadedIds: fc.workerDocCacheState.loadedIds ?? new Set()
        };
        if (fc._workerDocCacheState.loadedIds) {
            fc._workerDocCacheState = {
                ...fc._workerDocCacheState,
                loadedIds: new Set(['font-core', 'glyph:a'])
            };
        }
        fc.worker = {
            postMessage(msg) {
                postedMessages.push(msg);
            }
        };

        let releaseFirst;
        const firstSync = new Promise((resolve) => {
            releaseFirst = resolve;
        });
        fc.trackWorkerDocumentSync(firstSync);

        const staleMirror = fc.mirrorYjsUpdate({
            documentId: 'glyph:a',
            update: new Uint8Array([1, 2, 3])
        });

        const seedPromise = fc.seedWorkerDocumentSet([
            { documentId: 'font-core', bytes: new Uint8Array([10, 20, 30]) }
        ]);
        await Promise.resolve();

        const seedMsg = postedMessages.find((m) => m.type === 'seedYdoc');
        expect(seedMsg).toBeDefined();
        fc.handleWorkerMessage({
            data: { id: seedMsg.id, type: 'seedYdoc', success: true }
        });
        await seedPromise;

        releaseFirst();
        await staleMirror;

        const applyMsgs = postedMessages.filter(
            (m) => m.type === 'applyYjsUpdate'
        );
        expect(applyMsgs).toHaveLength(0);
    });

    test('M31.2: serializeLocationJson sorts axis keys canonically and handles empty/nullish inputs', () => {
        expect(serializeLocationJson(null)).toBe('{}');
        expect(serializeLocationJson(undefined)).toBe('{}');
        expect(serializeLocationJson([])).toBe('{}');
        expect(serializeLocationJson({})).toBe('{}');

        const a = serializeLocationJson({ wght: 400, wdth: 100, opsz: 14 });
        const b = serializeLocationJson({ opsz: 14, wght: 400, wdth: 100 });
        expect(a).toBe(b);
        expect(a).toBe('{"opsz":14,"wdth":100,"wght":400}');
    });

    test('M31.4: processCommittedEdit does not hang when autoCompileManager is disabled or latches a failure', async () => {
        const origFontManager = window.fontManager;
        const origAutoCompile = window.autoCompileManager;
        try {
            const currentFont = {
                documentState: { changeVersion: 1 },
                compileRequestVersion: 1,
                requestRecompileWithoutDataChange() {
                    this.compileRequestVersion += 1;
                }
            };
            window.fontManager = {
                currentFont,
                editingFont: {},
                clearEditingCompileContext: jest.fn(),
                forceFullEditingCacheRefresh: false
            };

            window.autoCompileManager = {
                checkAndSchedule: jest.fn(),
                forceTrigger: jest.fn().mockResolvedValue(undefined),
                getStatus: () => ({
                    isEnabled: false,
                    isCompiling: false,
                    loopRunning: false,
                    isStartupBlocked: false,
                    isCurrentRequestFailureLatched: false
                })
            };
            await expect(
                processCommittedEdit('undo', null, {
                    forceTrigger: true,
                    waitForCompletion: true
                })
            ).resolves.toBeUndefined();

            window.autoCompileManager = {
                checkAndSchedule: jest.fn(),
                forceTrigger: jest.fn().mockResolvedValue(undefined),
                getStatus: () => ({
                    isEnabled: true,
                    isCompiling: false,
                    loopRunning: false,
                    isStartupBlocked: false,
                    isCurrentRequestFailureLatched: true
                })
            };
            await expect(
                processCommittedEdit('undo', null, {
                    forceTrigger: true,
                    waitForCompletion: true
                })
            ).resolves.toBeUndefined();
            expect(
                window.autoCompileManager.forceTrigger
            ).toHaveBeenCalledTimes(1);
        } finally {
            window.fontManager = origFontManager;
            window.autoCompileManager = origAutoCompile;
        }
    });
});
