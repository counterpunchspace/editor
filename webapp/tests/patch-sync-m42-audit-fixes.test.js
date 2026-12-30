const Y = require('yjs');
const { WindowSync } = require('../js/window-sync');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');

class MockBroadcastChannel {
    constructor(name) {
        this.name = name;
        this.onmessage = null;
        this.posted = [];
        MockBroadcastChannel.channels.push(this);
    }

    postMessage(msg) {
        this.posted.push(msg);
    }

    close() {
        this.onmessage = null;
    }
}
MockBroadcastChannel.channels = [];

function makeSimpleFontJson(glyphName = 'fuzz.g23480', glyphId = 'gid-1') {
    return {
        upm: 1000,
        axes: [
            {
                id: 'axis-wght',
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {}
            },
            {
                id: 'M2',
                name: { dflt: 'Bold' },
                location: { wght: 700 },
                metrics: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                id: glyphId,
                name: glyphName,
                category: 'Base',
                exported: true,
                codepoints: [],
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    },
                    {
                        id: 'M2',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 42 sync/model/overview/font-info audit fixes', () => {
    describe('WindowSync bootstrap & liveness hardening (#2101.1, #2103.5)', () => {
        const previousBroadcastChannel = global.BroadcastChannel;
        const previousWindowRole = window.windowRole;
        const previousFontCompilation = window.fontCompilation;
        const previousLocks = navigator.locks;

        beforeEach(() => {
            MockBroadcastChannel.channels = [];
            global.BroadcastChannel = MockBroadcastChannel;
            window.windowRole = {
                sessionId: 'm42-session',
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };
            delete window.fontCompilation;
            delete navigator.locks;
        });

        afterEach(() => {
            jest.useRealTimers();
            global.BroadcastChannel = previousBroadcastChannel;
            window.windowRole = previousWindowRole;
            window.fontCompilation = previousFontCompilation;
            if (previousLocks === undefined) {
                delete navigator.locks;
            } else {
                navigator.locks = previousLocks;
            }
            document.getElementById('linked-make-main-banner')?.remove();
        });

        function makeBridge(windowId = 'linked-1') {
            return {
                windowId,
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                importChangeLog: jest.fn(),
                importCollaborationMessages: jest.fn(),
                applySnapshotBytes: jest.fn(),
                applyDocumentSetState: jest.fn(),
                applyRemoteUpdate: jest.fn(),
                takeBackHistoryEntry: jest.fn(() => true),
                materializeSnapshotFont: jest.fn(() => ({}))
            };
        }

        test('#2103.5 mid-stream full-state-glyphs and foreign full-state-abort do not hijack a requested linked window', () => {
            const bridge = makeBridge('linked-2');
            const sync = new WindowSync(bridge, 'm42-overlap');
            try {
                sync.requestFullState();
                expect(sync.fullStateBootstrapState.kind).toBe('requested');

                // Mid-stream glyph batch for another peer's transfer T1 is ignored.
                sync._handleMessage({
                    type: 'full-state-glyphs',
                    transferId: 'T1',
                    documents: [
                        {
                            documentId: 'glyph:g1',
                            state: new Uint8Array([1, 2])
                        }
                    ],
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                expect(sync.fullStateBootstrapState.kind).toBe('requested');
                expect(bridge.applySnapshotBytes).not.toHaveBeenCalled();

                // Foreign abort for T1 while still requested is also ignored.
                sync._handleMessage({
                    type: 'full-state-abort',
                    transferId: 'T1',
                    error: 'T1 aborted',
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                expect(sync.fullStateBootstrapState.kind).toBe('requested');

                // T2's full-state-begin -> glyphs -> end succeeds cleanly.
                sync._handleMessage({
                    type: 'full-state-begin',
                    transferId: 'T2',
                    documents: [
                        { documentId: 'font-core', state: new Uint8Array([1]) }
                    ],
                    changeLog: [],
                    collaborationLog: [],
                    residency: {
                        sparse: false,
                        workingGlyphIds: [],
                        residentGlyphIds: ['g1'],
                        previewOnly: false
                    },
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                expect(sync.fullStateBootstrapState.kind).toBe('receiving');
                sync._handleMessage({
                    type: 'full-state-glyphs',
                    transferId: 'T2',
                    documents: [
                        { documentId: 'glyph:g1', state: new Uint8Array([2]) }
                    ],
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                sync._handleMessage({
                    type: 'full-state-end',
                    transferId: 'T2',
                    glyphCount: 1,
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                expect(sync.fullStateBootstrapState.kind).toBe('applied');
            } finally {
                sync.destroy();
            }
        });

        test('#2101.1 inbound yjs-update waits during requested bootstrap even without window.fontCompilation', async () => {
            const bridge = makeBridge('linked-no-fc');
            const sync = new WindowSync(bridge, 'm42-no-fc');
            try {
                sync.requestFullState();
                expect(sync.fullStateBootstrapState.kind).toBe('requested');

                sync._handleMessage({
                    type: 'yjs-update',
                    updates: [
                        {
                            documentId: 'font-core',
                            update: new Uint8Array([1, 2, 3])
                        }
                    ],
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                await Promise.resolve();
                // Must still be queued, not applied before snapshot lands.
                expect(bridge.applyRemoteUpdate).not.toHaveBeenCalled();

                sync._handleMessage({
                    type: 'full-state-begin',
                    transferId: 'T3',
                    documents: [
                        { documentId: 'font-core', state: new Uint8Array([1]) }
                    ],
                    changeLog: [],
                    collaborationLog: [],
                    residency: {
                        sparse: false,
                        workingGlyphIds: [],
                        residentGlyphIds: [],
                        previewOnly: false
                    },
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                sync._handleMessage({
                    type: 'full-state-end',
                    transferId: 'T3',
                    glyphCount: 0,
                    windowId: 'main',
                    sessionId: 'm42-session'
                });
                await Promise.resolve();
                expect(bridge.applyRemoteUpdate).toHaveBeenCalledTimes(1);
            } finally {
                sync.destroy();
            }
        });

        test('#2101.1 claimMainWindow stays read-only during claiming-main and guards destroyed Web Lock callback', async () => {
            jest.useFakeTimers();
            let releaseLockCallback = null;
            Object.defineProperty(navigator, 'locks', {
                configurable: true,
                value: {
                    request: jest.fn((_name, _opts, cb) => {
                        return new Promise((resolve) => {
                            releaseLockCallback = () =>
                                resolve(cb({ name: _name }));
                        });
                    })
                }
            });

            const bridge = makeBridge('linked-claim');
            const sync = new WindowSync(bridge, 'm42-claim');
            const becomeMainSpy = jest
                .spyOn(sync, '_becomeMainWindow')
                .mockImplementation(() => {});
            try {
                sync._latchMainMissing();
                expect(sync.mainMissingLatched).toBe(true);
                expect(sync.linkedReadOnly).toBe(true);

                sync.claimMainWindow();
                expect(sync.mainLivenessState.kind).toBe('claiming-main');
                expect(sync.mainMissingLatched).toBe(true);
                expect(sync.linkedReadOnly).toBe(true);

                // Duplicate call while claiming-main is a no-op.
                sync.claimMainWindow();
                // For main’s lock: constructor once (_watchMainLock) + claimMainWindow once.
                const requested = navigator.locks.request.mock.calls;
                expect(
                    requested.filter(([name]) =>
                        name.startsWith('counterpunch-main:')
                    )
                ).toHaveLength(2);

                // Destroying before lock grant prevents navigation.
                sync.destroy();
                releaseLockCallback();
                await Promise.resolve();
                expect(becomeMainSpy).not.toHaveBeenCalled();
            } finally {
                becomeMainSpy.mockRestore();
                sync.destroy();
            }
        });
    });

    describe('PatchSyncEngine 3-packet linked-window glyph-rename drift (#2115) & O(N) index (#2101.4)', () => {
        test('#2115 3-packet linked-window rename (font-core glyphOrder -> glyph doc name -> catalog) keeps model aligned with Y.Doc', () => {
            const fontJsonM = makeSimpleFontJson(
                'fuzz.g23480',
                'e0065088-1c5b-4904-b44c-e732d7b37bfc'
            );
            const mainEngine = new PatchSyncEngine('main-win');
            mainEngine.initFromJson(fontJsonM);

            // Seed a linked engine from main's full document set.
            const linkedFontJson = JSON.parse(JSON.stringify(fontJsonM));
            const linkedEngine = new PatchSyncEngine('linked-win');
            linkedEngine.initFromJson(linkedFontJson);

            // Set up a catalog entry on linkedEngine with the pre-rename name,
            // matching layout-2 rooms where `catalog:2` lags behind `font-core`.
            const glyphId = mainEngine
                .glyphDocumentIdForName('fuzz.g23480')
                .slice('glyph:'.length);
            const linkedGlyphId = linkedEngine
                .glyphDocumentIdForName('fuzz.g23480')
                .slice('glyph:'.length);
            // Align linked engine's glyph id with main's via snapshot bootstrap.
            const coreBytes = mainEngine.encodeDocumentState('font-core');
            const glyphBytes = mainEngine.encodeDocumentState(
                `glyph:${glyphId}`
            );
            const linkedClean = new PatchSyncEngine('linked-clean');
            linkedClean.applyDocumentSetState([
                { documentId: 'font-core', bytes: coreBytes },
                { documentId: `glyph:${glyphId}`, bytes: glyphBytes }
            ]);
            const materialized = linkedClean.materializeSnapshotFont();
            linkedClean.attachDocView(materialized);
            linkedClean.getDocView().glyphCatalog = {
                [glyphId]: {
                    glyphId,
                    name: 'fuzz.g23480',
                    codepoints: [],
                    deleted: false
                }
            };

            // Capture main's local updates when renaming fuzz.g23480 -> fuzz.g779252.
            const packets = [];
            mainEngine.onLocalUpdate(
                (update, envelope, _entries, documentId) => {
                    packets.push({ update, envelope, documentId });
                }
            );

            mainEngine.beginTransaction('Rename glyphs', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            mainEngine.renameGlyphs(
                [{ oldName: 'fuzz.g23480', newName: 'fuzz.g779252' }],
                'Rename glyphs'
            );
            mainEngine.endTransaction();

            // Apply packet 1 (font-core glyphOrder) BEFORE catalog updates.
            const corePacket = packets.find(
                (p) => p.documentId === 'font-core'
            );
            const glyphPacket = packets.find(
                (p) => p.documentId === `glyph:${glyphId}`
            );
            expect(corePacket).toBeDefined();
            expect(glyphPacket).toBeDefined();

            linkedClean.applyRemoteUpdate(
                corePacket.update,
                undefined,
                [corePacket.envelope],
                'font-core'
            );
            expect(linkedClean.getDocView().glyphs.map((g) => g.name)).toEqual([
                'fuzz.g779252'
            ]);

            // Apply packet 2 (glyph:<id> name) BEFORE catalog updates.
            linkedClean.applyRemoteUpdate(
                glyphPacket.update,
                undefined,
                [glyphPacket.envelope],
                `glyph:${glyphId}`
            );
            expect(linkedClean.getDocView().glyphs.map((g) => g.name)).toEqual([
                'fuzz.g779252'
            ]);

            // Simulate packet 3 updating catalog afterwards.
            linkedClean.getDocView().glyphCatalog[glyphId].name =
                'fuzz.g779252';
            expect(linkedClean.getDocView().glyphs.map((g) => g.name)).toEqual([
                'fuzz.g779252'
            ]);
            expect(linkedGlyphId).toBeTruthy();

            mainEngine.destroy();
            linkedEngine.destroy();
            linkedClean.destroy();
        });

        test('#2101.4 _syncGlyphNameIndexToOrder re-indexes live and dormant glyphs cleanly', () => {
            const fontJson = makeSimpleFontJson('a', 'gid-a');
            fontJson.glyphs.push({
                id: 'gid-b',
                name: 'b',
                category: 'Base',
                exported: true,
                codepoints: [],
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            });
            const engine = new PatchSyncEngine('idx-win');
            engine.initFromJson(fontJson);
            const idA = engine
                .glyphDocumentIdForName('a')
                .slice('glyph:'.length);
            const idB = engine
                .glyphDocumentIdForName('b')
                .slice('glyph:'.length);

            // Clear forward map and re-sync from glyphOrder.
            engine._glyphIdByName.clear();
            engine._syncGlyphNameIndexToOrder();
            expect(engine._glyphIdByName.get('a')).toBe(idA);
            expect(engine._glyphIdByName.get('b')).toBe(idB);
            engine.destroy();
        });
    });

    describe('BabelfontModel post-await topology guards (#2101.3)', () => {
        const prevModel = window.currentFontModel;
        const prevBridge = window.patchSyncEngine;
        const prevFm = window.fontManager;

        afterEach(() => {
            window.currentFontModel = prevModel;
            window.patchSyncEngine = prevBridge;
            window.fontManager = prevFm;
        });

        test('addStation restores extended axes and skips applyLocalGeneratedYjsUpdate if font switches mid-await', async () => {
            const font = new Font(makeSimpleFontJson());
            const bridge = {
                applyLocalGeneratedYjsUpdate: jest.fn(),
                listSparseWriteBlockers: () => []
            };
            let resolveBatch;
            let batchRequested;
            const batchRequestedPromise = new Promise((resolve) => {
                batchRequested = resolve;
            });
            window.currentFontModel = font;
            window.patchSyncEngine = bridge;
            window.fontManager = {
                buildWorkerAddStationWithInterpolatedDrawingsBatch: jest.fn(
                    () => {
                        batchRequested();
                        return new Promise((resolve) => {
                            resolveBatch = resolve;
                        });
                    }
                )
            };

            const promise = font.addStation(undefined, {
                location: { wght: 900 }
            });
            await batchRequestedPromise;
            // Axis was tentatively extended to 900 before worker await.
            expect(font.getRustDocView().axes[0].max).toBe(900);

            // Simulate switching to another font while worker batch is in flight.
            window.currentFontModel = new Font(makeSimpleFontJson());
            resolveBatch({
                update: new Uint8Array([1]),
                metadata: {
                    mastersOperation: { oldValue: [], newValue: [] },
                    layerOperations: []
                }
            });

            const result = await promise;
            expect(result).toBeNull();
            expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
            expect(font.getRustDocView().axes[0].max).toBe(700);
        });

        test('addAxisWithStationCopies and removeStationsByIds skip applyLocalGeneratedYjsUpdate if bridge changes mid-await', async () => {
            const font = new Font(makeSimpleFontJson());
            const bridge = {
                applyLocalGeneratedYjsUpdate: jest.fn(),
                listSparseWriteBlockers: () => []
            };
            window.currentFontModel = font;
            window.patchSyncEngine = bridge;
            window.fontManager = {
                buildWorkerAddAxisWithStationCopiesBatch: jest.fn(async () => {
                    window.patchSyncEngine = {
                        applyLocalGeneratedYjsUpdate: jest.fn()
                    };
                    return { update: new Uint8Array([1]), metadata: {} };
                }),
                buildWorkerRemoveStationsBatch: jest.fn(async () => {
                    window.patchSyncEngine = {
                        applyLocalGeneratedYjsUpdate: jest.fn()
                    };
                    return {
                        update: new Uint8Array([1]),
                        metadata: {
                            mastersOperation: { oldValue: [], newValue: [] }
                        }
                    };
                })
            };

            await font.addAxisWithStationCopies({
                axis: {
                    id: 'axis-wdth',
                    name: { dflt: 'Width' },
                    tag: 'wdth',
                    min: 75,
                    default: 100,
                    max: 125
                },
                existingAt: 100,
                copies: []
            });
            expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();

            window.patchSyncEngine = bridge;
            const removed = await font.removeStationsByIds(['M2']);
            expect(removed).toBe(false);
            expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        });
    });

    describe('FontManager epoch-gated sparse hydration (#2101.2)', () => {
        test('font switch mid-hydration prevents old run from stamping coverage onto the new font', async () => {
            const fontManagerSingleton = require('../js/font-manager').default;
            const fm = new fontManagerSingleton.constructor();
            const fontA = {
                documentState: { changeVersion: 0 },
                isCloudBacked: () => true,
                fontModel: null
            };
            const fontB = {
                documentState: { changeVersion: 0 },
                isCloudBacked: () => true,
                fontModel: null
            };
            fm.openedFonts.set('a', fontA);
            fm.currentFontId = 'a';

            let resolveHydration;
            fm.isHydrationSparse = () => true;
            const prevCloudPlugin = window.cloudPlugin;
            window.cloudPlugin = {
                activeAssetId: 'asset-a',
                ensureSparseHydration: jest.fn(
                    () =>
                        new Promise((resolve) => {
                            resolveHydration = resolve;
                        })
                )
            };
            fm.ensureSparseHydration = window.cloudPlugin.ensureSparseHydration;
            fm.resolveEditingTextForCompile = () => 'a';
            fm.getLiveVisibleGlyphNames = () => ['a'];
            fm.deriveSubsetGlyphsFromText = () => ['a'];

            try {
                const p = fm.ensureSparseHydrationForCompile('a');
                // Switch to fontB before hydration finishes.
                fm.resetStateForNewFont();
                fm.openedFonts.set('b', fontB);
                fm.currentFontId = 'b';

                resolveHydration(['a']);
                await p;

                expect(fm._sparseHydrationState).toEqual({ kind: 'idle' });
            } finally {
                window.cloudPlugin = prevCloudPlugin;
            }
        });
    });
});
