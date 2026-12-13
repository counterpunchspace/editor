const { Font } = require('../js/babelfont-model.ts');
const { getRustDocBackend } = require('../js/rust-doc-store.ts');

function makeFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                id: 'g-a',
                name: 'A',
                codepoints: [65],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-A',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'B',
                codepoints: [66],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-B',
                        width: 620,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                id: 'g-c',
                name: 'C',
                codepoints: [67],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-C',
                        width: 640,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 4 Webapp Fixes', () => {
    describe('PM-20: Font.copy() mutations do not leak into live patchSyncEngine', () => {
        let prevBridge;
        let mockBridge;

        beforeEach(() => {
            prevBridge = window.patchSyncEngine;
            mockBridge = {
                inTransaction: false,
                _suppressRecording: false,
                _isSyncing: false,
                beginTransaction: jest.fn(() => {
                    mockBridge.inTransaction = true;
                }),
                endTransaction: jest.fn(() => {
                    mockBridge.inTransaction = false;
                }),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = mockBridge;
        });

        afterEach(() => {
            window.patchSyncEngine = prevBridge;
        });

        test('isolated copy mutations produce 0 bridge calls while live font still records', () => {
            const font = new Font(makeFontData());
            const copy = font.copy();
            try {
                const added = copy.addGlyph('Z');
                expect(added.name).toBe('Z');
                expect(copy.removeGlyph('C')).toBe(true);

                const copyDrawing = copy.findGlyph('A').drawings[0];
                const path = copyDrawing.addPath();
                path.appendNode(10, 20, 'Line');
                path.appendNode(110, 20, 'Line');
                copyDrawing.addAnchor(100, 200, 'top');
                copyDrawing.addGuide({ x: 0, y: 500, angle: 0 }, 'cap');
                copyDrawing.leftMetricsKey = '=+15';
                copyDrawing.leftMetricsKey = undefined;
                copyDrawing.lsb = 50;

                expect(mockBridge.recordChange).toHaveBeenCalledTimes(0);
                expect(mockBridge.recordAdd).toHaveBeenCalledTimes(0);
                expect(mockBridge.recordRemove).toHaveBeenCalledTimes(0);
                expect(mockBridge.beginTransaction).toHaveBeenCalledTimes(0);

                // Live font remains untouched
                expect(font.findGlyph('Z')).toBeUndefined();
                expect(font.findGlyph('C')).toBeDefined();
                expect(font.findGlyph('A').drawings[0].shapes).toHaveLength(0);

                // Live font mutations still record through patchSyncEngine
                font.addGlyph('LiveGlyph');
                expect(mockBridge.recordAdd).toHaveBeenCalledTimes(1);
            } finally {
                copy.close();
                font.close();
            }
        });
    });

    describe('PM-21: Revision-keyed O(1) Font.findGlyphByCodepoint on RustDoc', () => {
        test('serves hits and misses in O(1) without scanning or materializing all wrappers, and invalidates on revision bump', () => {
            const font = new Font(makeFontData());
            const backend = getRustDocBackend();
            try {
                // Warm cache
                const glyphA = font.findGlyphByCodepoint(65);
                expect(glyphA?.name).toBe('A');
                // Must not have materialized the full `_glyphWrappers` array
                expect(font._glyphWrappers).toBeNull();

                const findIndexSpy = jest.spyOn(Array.prototype, 'findIndex');
                const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');
                try {
                    // Cache hit: O(1) without findIndex or full wrapper allocation
                    const glyphB = font.findGlyphByCodepoint(66);
                    expect(glyphB?.name).toBe('B');
                    expect(font._glyphWrappers).toBeNull();

                    // Cache miss: O(1) without scanning glyphsData
                    const missing = font.findGlyphByCodepoint(0x9999);
                    expect(missing).toBeUndefined();

                    expect(findIndexSpy).not.toHaveBeenCalled();
                    expect(getPathSpy).not.toHaveBeenCalled();
                } finally {
                    findIndexSpy.mockRestore();
                    getPathSpy.mockRestore();
                }

                // Mutate glyph B's codepoints (bumps doc_revision) -> cache must invalidate
                const glyphB = font.findGlyph('B');
                glyphB.codepoints = [0x0301];

                expect(font.findGlyphByCodepoint(66)).toBeUndefined();
                expect(font.findGlyphByCodepoint(0x0301)?.name).toBe('B');
            } finally {
                font.close();
            }
        });
    });

    describe('PM-22: O(1) Font.removeGlyph and Font.glyphCount', () => {
        test('Font.removeGlyph uses O(1) doc_glyph_index_by_name instead of glyphs.findIndex', () => {
            const font = new Font(makeFontData());
            const backend = getRustDocBackend();
            try {
                expect(font.glyphCount).toBe(3);
                expect(font._glyphWrappers).toBeNull();

                const indexByNameSpy = jest.spyOn(
                    backend,
                    'doc_glyph_index_by_name'
                );
                const findIndexSpy = jest.spyOn(Array.prototype, 'findIndex');
                try {
                    expect(font.removeGlyph('B')).toBe(true);
                    expect(font.removeGlyph('NonExistent')).toBe(false);

                    expect(indexByNameSpy).toHaveBeenCalledWith(
                        font.docHandle,
                        'B'
                    );
                    expect(indexByNameSpy).toHaveBeenCalledWith(
                        font.docHandle,
                        'NonExistent'
                    );
                    expect(findIndexSpy).not.toHaveBeenCalled();
                } finally {
                    indexByNameSpy.mockRestore();
                    findIndexSpy.mockRestore();
                }

                expect(font.glyphCount).toBe(2);
                expect(font.findGlyph('B')).toBeUndefined();
                expect(font.findGlyph('A')).toBeDefined();
                expect(font.findGlyph('C')).toBeDefined();
            } finally {
                font.close();
            }
        });
    });

    describe('CT-28: _stageHeldCloudPacket waits on _cloudEmitPersistChain', () => {
        test('held font-core packet does not overtake an earlier passthrough persist on _cloudEmitPersistChain', async () => {
            const { PatchSyncEngine } = require('../js/patch-sync-engine');
            const engine = Object.create(PatchSyncEngine.prototype);
            const events = [];
            let resolvePassthrough;
            const passthroughPromise = new Promise((resolve) => {
                resolvePassthrough = resolve;
            });

            engine._cloudEmitPersistChain = passthroughPromise.then(() => {
                events.push('passthrough:font-core');
            });
            engine._heldCloudDocumentCounts = new Map();
            engine._heldRunCursor = {};
            engine._heldRunKey = () => 'group:font-core';
            engine._heldStageChains = new Map();
            engine._cloudDeliveryGates = new Map();
            engine._stagedHeld = new Map();
            engine._cloudPlugin = {
                stageHeldCloudUpdate: async (_u, _e, docId) => {
                    events.push(`stageHeld:${docId}`);
                }
            };
            engine.markDocumentBroken = jest.fn();

            const prevCloudPlugin = global.window.cloudPlugin;
            global.window.cloudPlugin = engine._cloudPlugin;
            try {
                engine._stageHeldCloudPacket({
                    documentId: 'font-core',
                    update: new Uint8Array([1, 2]),
                    envelope: {
                        clientTransactionId: 'tx-held-1',
                        clientId: 1,
                        timestamp: 1,
                        localSequence: 1,
                        metadata: {
                            historyAction: 'commit',
                            historyItemId: 'h1'
                        }
                    }
                });

                // Flush microtasks while passthrough persist is still pending
                await Promise.resolve();
                await Promise.resolve();
                expect(events).toEqual([]);

                resolvePassthrough();
                await engine._stagedHeld.get('group:font-core').written;

                expect(events).toEqual([
                    'passthrough:font-core',
                    'stageHeld:font-core'
                ]);
                expect(engine.markDocumentBroken).not.toHaveBeenCalled();
            } finally {
                global.window.cloudPlugin = prevCloudPlugin;
            }
        });
    });
});
