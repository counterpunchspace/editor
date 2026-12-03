/**
 * Cycle 44 sync audit regression tests:
 *  - FG-2: PatchSyncEngine.applyDocumentCatchUp deferGeometryIntegrityPoison rethrows raw DrawingGeometryIntegrityError without poisoning
 *  - SY-1: Shared listAutomaticLigatureGlyphNames + createRemoteCascadePreviewHost local-edit invalidation and listener teardown
 *  - SY-2: _glyphHasRetainedLocalState guards committing tx, held cloud packets, delivery gates, and held stage chains
 *  - SY-3: Lazy largestLeafByteLength / replaced-bytes estimation in _estimateCommitSubmitRequests without populating _encodedDocCache
 *  - SY-4: FontManager explicit WorkerMirrorState discriminated union prevents ready-while-broken on acknowledgeWorkerBridgeReseed
 *  - SY-5: RecordListDragController canReorder guard + getItemByIndex / commitOnDragEnd:false for Features list
 */

import * as Y from 'yjs';
import {
    PatchSyncEngine,
    DrawingInvariantError
} from '../js/patch-sync-engine';
import { DrawingGeometryIntegrityError } from '../js/drawing-geometry-ydoc';
import { listAutomaticLigatureGlyphNames } from '../js/recomposition-closure';
import { createRemoteCascadePreviewHost } from '../js/change-bridge-init';
import { RecordListDragController } from '../js/font-info';
import { fontCompilation } from '../js/font-compilation';
import fontManager from '../js/font-manager';
import { joinPathWithGlyphSeparator } from '../js/change-log';

function makeMinimalFont() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'master-regular',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {}
            }
        ],
        instances: [],
        features: {
            prefixes: {},
            classes: {},
            features: [['liga', 'sub f i by fi;']]
        },
        glyphs: [
            {
                name: '.notdef',
                category: 'Base',
                codepoints: [],
                exported: true,
                layers: [
                    {
                        id: 'L-notdef',
                        width: 500,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                name: 'A',
                category: 'Base',
                codepoints: [65],
                exported: true,
                layers: [
                    {
                        id: 'L-A',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [
                            {
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 100, nodetype: 'Line' }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                name: 'B',
                category: 'Base',
                codepoints: [66],
                exported: true,
                layers: [
                    {
                        id: 'L-B',
                        width: 550,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

function createBrokenNodePositionUpdate(engine, glyphName) {
    const docId = engine.glyphDocumentIdForName(glyphName);
    const fullState = engine.encodeDocumentState(docId);
    const clone = new Y.Doc({ gc: true });
    Y.applyUpdate(clone, fullState);
    const glyphMap = clone.getMap('glyph');
    const layers = glyphMap.get('layers');
    const drawing = layers.get('L-A');
    const nodePositions = drawing.get('nodePositionsById');
    const firstKey = [...nodePositions.keys()][0];
    clone.transact(() => {
        nodePositions.delete(firstKey);
    });
    const brokenUpdate = Y.encodeStateAsUpdate(clone);
    clone.destroy();
    return { docId, brokenUpdate };
}

describe('Cycle 44 sync audit fixes', () => {
    describe('FG-2: applyDocumentCatchUp deferGeometryIntegrityPoison', () => {
        test('rethrows raw DrawingGeometryIntegrityError without poisoning when deferGeometryIntegrityPoison is true (3-arg and 6-arg)', () => {
            const engine = new PatchSyncEngine();
            engine.initFromJson(makeMinimalFont());
            const { docId, brokenUpdate } = createBrokenNodePositionUpdate(
                engine,
                'A'
            );

            // Force _patchGlyphFromYDoc to be skipped or let _assertGeometryCompleteAfterConvergedState run:
            // Even if _patchGlyphFromYDoc runs first or _assertGeometryCompleteAfterConvergedState runs,
            // deferGeometryIntegrityPoison: true must surface DrawingGeometryIntegrityError without poisoning.
            expect(() =>
                engine.applyDocumentCatchUp(docId, brokenUpdate, {
                    deferGeometryIntegrityPoison: true
                })
            ).toThrow(DrawingGeometryIntegrityError);
            expect(engine.isDocumentIdBroken(docId)).toBe(false);

            // Also verify 6-arg signature.
            const engine6 = new PatchSyncEngine();
            engine6.initFromJson(makeMinimalFont());
            const { docId: docId6, brokenUpdate: brokenUpdate6 } =
                createBrokenNodePositionUpdate(engine6, 'A');
            expect(() =>
                engine6.applyDocumentCatchUp(
                    docId6,
                    brokenUpdate6,
                    undefined,
                    undefined,
                    undefined,
                    { deferGeometryIntegrityPoison: true }
                )
            ).toThrow(DrawingGeometryIntegrityError);
            expect(engine6.isDocumentIdBroken(docId6)).toBe(false);

            engine.destroy();
            engine6.destroy();
        });

        test('default behavior (deferGeometryIntegrityPoison false/omitted) wraps in DrawingInvariantError and marks document broken', () => {
            const engine = new PatchSyncEngine();
            engine.initFromJson(makeMinimalFont());
            const { docId, brokenUpdate } = createBrokenNodePositionUpdate(
                engine,
                'A'
            );
            // Stub _patchGlyphFromYDoc so the check reaches _assertGeometryCompleteAfterConvergedState
            // where the fail-closed poison path executes.
            jest.spyOn(engine, '_patchGlyphFromYDoc').mockReturnValue(true);

            expect(() =>
                engine.applyDocumentCatchUp(docId, brokenUpdate)
            ).toThrow(DrawingInvariantError);
            expect(engine.isDocumentIdBroken(docId)).toBe(true);

            engine.destroy();
        });
    });

    describe('SY-1: Shared listAutomaticLigatureGlyphNames & local-edit cache invalidation', () => {
        test('listAutomaticLigatureGlyphNames returns only non-background multi-component automatic glyphs', () => {
            const fontModel = {
                glyphs: [
                    {
                        name: 'A',
                        drawings: [
                            {
                                is_background: false,
                                isAutomaticAlignedDrawing: () => true,
                                components: [{}]
                            }
                        ]
                    },
                    {
                        name: 'f_i',
                        drawings: [
                            {
                                is_background: false,
                                isAutomaticAlignedDrawing: () => true,
                                components: [{}, {}]
                            }
                        ]
                    },
                    {
                        name: 'bg_only',
                        drawings: [
                            {
                                is_background: true,
                                isAutomaticAlignedDrawing: () => true,
                                components: [{}, {}]
                            }
                        ]
                    },
                    {
                        name: 'manual_lig',
                        drawings: [
                            {
                                is_background: false,
                                isAutomaticAlignedDrawing: () => false,
                                components: [{}, {}]
                            }
                        ]
                    }
                ]
            };

            expect(listAutomaticLigatureGlyphNames(fontModel)).toEqual(['f_i']);
            expect(listAutomaticLigatureGlyphNames(null)).toEqual([]);
        });

        test('createRemoteCascadePreviewHost invalidates cached ligatures on local component/alignment edits, preserves cache on kerning edits, and unsubscribes on dispose', () => {
            const originalFontModel = window.currentFontModel;
            const rebuiltListeners = new Set();
            const committedListeners = new Set();
            const fakeBridge = {
                onGlyphModelRebuilt: jest.fn((cb) => {
                    rebuiltListeners.add(cb);
                    return () => rebuiltListeners.delete(cb);
                }),
                onCommittedChange: jest.fn((cb) => {
                    committedListeners.add(cb);
                    return () => committedListeners.delete(cb);
                })
            };

            let isAutoLig = false;
            const fakeFontModel = {
                glyphs: [
                    {
                        name: 'f_i',
                        drawings: [
                            {
                                is_background: false,
                                isAutomaticAlignedDrawing: () => isAutoLig,
                                components: [{}, {}]
                            }
                        ]
                    }
                ]
            };
            window.currentFontModel = fakeFontModel;

            try {
                const host = createRemoteCascadePreviewHost(fakeBridge);
                expect(rebuiltListeners.size).toBe(1);
                expect(committedListeners.size).toBe(1);

                expect(host.listAutomaticLigatureGlyphNames()).toEqual([]);

                // Toggle automatic alignment locally (without changing glyphs.length).
                isAutoLig = true;
                // A kerning-only commit must NOT invalidate the cache (PM-186).
                for (const cb of committedListeners) {
                    cb([{ path: 'masters.0.kerning' }], { origin: 'local' });
                }
                expect(host.listAutomaticLigatureGlyphNames()).toEqual([]);

                // A component / format_specific commit MUST invalidate the cache.
                for (const cb of committedListeners) {
                    cb(
                        [
                            {
                                path: joinPathWithGlyphSeparator([
                                    'glyphs',
                                    'f_i',
                                    'layers',
                                    'L-1',
                                    'format_specific'
                                ])
                            }
                        ],
                        { origin: 'local' }
                    );
                }
                expect(host.listAutomaticLigatureGlyphNames()).toEqual(['f_i']);

                // Teardown unsubscribes both bridge listeners.
                host.dispose();
                expect(rebuiltListeners.size).toBe(0);
                expect(committedListeners.size).toBe(0);
            } finally {
                window.currentFontModel = originalFontModel;
            }
        });
    });

    describe('SY-2: _glyphHasRetainedLocalState guards committing tx, held cloud packets, delivery gates, and stage chains', () => {
        test('unloadCleanGlyphDocuments retains glyph while held cloud packet, delivery gate, stage chain, or committing tx is active', () => {
            const engine = new PatchSyncEngine();
            engine.initFromJson(makeMinimalFont());
            const glyphBId = engine
                .glyphDocumentIdForName('B')
                .slice('glyph:'.length);
            const glyphBDocId = `glyph:${glyphBId}`;

            // 1. Active delivery gate prevents unload.
            engine._cloudDeliveryGates.set(glyphBDocId, Promise.resolve());
            expect(
                engine.unloadCleanGlyphDocuments([], { ignorePeers: true })
            ).not.toContain(glyphBId);
            expect(engine.hasResidentGlyphDocument(glyphBDocId)).toBe(true);
            engine._cloudDeliveryGates.delete(glyphBDocId);

            // 2. Active held stage chain prevents unload.
            engine._heldStageChains.set(glyphBDocId, Promise.resolve());
            expect(
                engine.unloadCleanGlyphDocuments([], { ignorePeers: true })
            ).not.toContain(glyphBId);
            expect(engine.hasResidentGlyphDocument(glyphBDocId)).toBe(true);
            engine._heldStageChains.delete(glyphBDocId);

            // 3. Held cloud packet (via _stageHeldCloudPacket) prevents unload until flushed.
            engine._stageHeldCloudPacket({
                kind: 'local',
                documentId: glyphBDocId,
                update: new Uint8Array([0, 0]),
                envelope: null,
                entries: []
            });
            expect(
                engine.unloadCleanGlyphDocuments([], { ignorePeers: true })
            ).not.toContain(glyphBId);
            expect(engine.hasResidentGlyphDocument(glyphBDocId)).toBe(true);

            engine._flushHeldCloudPackets([
                {
                    kind: 'local',
                    documentId: glyphBDocId,
                    update: new Uint8Array([0, 0]),
                    envelope: null,
                    entries: []
                }
            ]);

            // 4. Active committing transaction prevents unload.
            const prevTx = engine._tx;
            engine._tx = {
                kind: 'committing',
                aborted: false,
                label: 'test',
                compileChangeSource: null,
                compileEditType: null,
                id: 1,
                historySummary: null,
                historyTarget: null,
                intents: {},
                bufferedOperations: [],
                afterOutermostCommit: []
            };
            expect(
                engine.unloadCleanGlyphDocuments([], { ignorePeers: true })
            ).not.toContain(glyphBId);
            engine._tx = prevTx;

            // 5. Once clear, clean glyph B unloads while .notdef remains shielded.
            const notdefId = engine
                .glyphDocumentIdForName('.notdef')
                .slice('glyph:'.length);
            const unloaded = engine.unloadCleanGlyphDocuments([], {
                ignorePeers: true
            });
            expect(unloaded).toContain(glyphBId);
            expect(unloaded).not.toContain(notdefId);
            expect(engine.hasResidentGlyphDocument(`glyph:${notdefId}`)).toBe(
                true
            );

            engine.destroy();
        });
    });

    describe('SY-3: Lazy _estimateCommitSubmitRequests without populating _encodedDocCache', () => {
        test('normal commit estimates packetBytes without populating _encodedDocCache', () => {
            const engine = new PatchSyncEngine();
            engine.initFromJson(makeMinimalFont());
            const glyphADocId = engine.glyphDocumentIdForName('A');
            const glyphADoc = engine.getDocumentInstance(glyphADocId);

            engine.beginTransaction('Move width', null, {
                compileChangeSource: 'outline-editor',
                compileEditType: null
            });
            engine.recordChange(
                joinPathWithGlyphSeparator([
                    'glyphs',
                    'A',
                    'layers',
                    'L-A',
                    'width'
                ]),
                600,
                620
            );
            engine.endTransaction();

            expect(engine._encodedDocCache.has(glyphADoc)).toBe(false);
            expect(engine._encodedDocCache.has(engine.yDoc)).toBe(false);

            const requests = engine._estimateCommitSubmitRequests([
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'L-A', 'width'],
                    oldValue: 600,
                    newValue: 620
                }
            ]);
            expect(requests).toHaveLength(1);
            expect(requests[0].documentId).toBe(glyphADocId);
            expect(requests[0].packetBytes).toBeGreaterThan(0);

            engine.destroy();
        });
    });

    describe('SY-4: FontManager explicit WorkerMirrorState prevents ready-while-broken', () => {
        test('acknowledgeWorkerBridgeReseed clears quarantined state but refuses to clear broken state', () => {
            const fm = fontManager;
            expect(fm).toBeDefined();

            const readySpy = jest.spyOn(
                fontCompilation,
                'setWorkerCacheDocumentReady'
            );
            try {
                // Start clean.
                fm.resetWorkerMirrorState();
                expect(fm.workerMirrorState.kind).toBe('synced');

                // Quarantine → acknowledgeWorkerBridgeReseed transitions back to synced.
                fm.quarantineWorkerMirror('test-quarantine');
                expect(fm.workerMirrorState.kind).toBe('quarantined');
                expect(fm.workerMirrorQuarantined).toBe(true);

                fm.acknowledgeWorkerBridgeReseed();
                expect(fm.workerMirrorState.kind).toBe('synced');
                expect(fm.workerMirrorQuarantined).toBe(false);
                expect(readySpy).toHaveBeenLastCalledWith(true);

                // Broken → acknowledgeWorkerBridgeReseed MUST refuse and keep ready=false.
                fm.markWorkerDocumentBroken(
                    'glyph:1',
                    new Error('ClockGapError')
                );
                expect(fm.workerMirrorState.kind).toBe('broken');
                expect(fm.workerMirrorQuarantined).toBe(true);

                readySpy.mockClear();
                fm.acknowledgeWorkerBridgeReseed();
                expect(fm.workerMirrorState.kind).toBe('broken');
                expect(fm.workerMirrorQuarantined).toBe(true);
                expect(readySpy).toHaveBeenCalledWith(false);
                expect(readySpy).not.toHaveBeenCalledWith(true);
            } finally {
                fm.resetWorkerMirrorState();
                readySpy.mockRestore();
            }
        });
    });

    describe('SY-5: RecordListDragController canReorder guard for Features list', () => {
        test('blocks drop when canReorder returns false and commits when allowed', () => {
            const container = document.createElement('div');
            const item0 = document.createElement('div');
            const item1 = document.createElement('div');
            const item2 = document.createElement('div');
            item0.className = 'draggable-feature';
            item1.className = 'draggable-feature';
            item2.className = 'draggable-feature';
            container.append(item0, item1, item2);

            const itemsMap = new Map([
                [0, item0],
                [1, item1],
                [2, item2]
            ]);
            const onReorder = jest.fn();
            const controller = new RecordListDragController({
                getItemByIndex: (index) => itemsMap.get(index),
                getContainer: () => container,
                itemSelector: '.draggable-feature',
                commitOnDragEnd: false,
                canReorder: (from, to) => from !== 0 && to !== 0,
                onReorder
            });

            const makeDragEvent = (el, clientY = 0) => ({
                preventDefault: jest.fn(),
                currentTarget: el,
                target: el,
                clientY,
                dataTransfer: {
                    effectAllowed: '',
                    dropEffect: '',
                    setData: jest.fn()
                }
            });

            // Disallowed target (index 0): onDrop must not call onReorder.
            controller.onDragStart(makeDragEvent(item1), 1);
            controller.onDragOver(makeDragEvent(item0), 0);
            controller.onDrop(makeDragEvent(item0), 0);
            expect(onReorder).not.toHaveBeenCalled();

            // Allowed target (1 -> 2): onDrop calls onReorder.
            controller.onDragStart(makeDragEvent(item1), 1);
            item2.getBoundingClientRect = () => ({ top: 0, height: 20 });
            controller.onDragOver(makeDragEvent(item2, 15), 2);
            controller.onDrop(makeDragEvent(item2, 15), 2);
            expect(onReorder).toHaveBeenCalledWith(1, 3);
        });
    });
});
