/**
 * Mega-Round 12 sync & model hardening regression tests:
 *  1. PatchSyncEngine.abortTransaction() & nested _txAborted + withBridgeTransaction rollback on throw
 *  2. replaceYMapContents deletes id/width/master on non-drawing Y.Maps while protecting drawing maps
 *  3. LiveDragEditFunnel.flushPendingCommit() acts as a barrier for in-flight commits & clears re-armed timers
 *  4. recordGranularNodesChange uses lastIndexOf('shapes') for a glyph literally named 'shapes'
 *  5. PatchSyncEngine.canUndo()/canRedo() match replay eligibility (false for own-overlap/non-replayable, true for collaborator-edit)
 *  6. flushCommittedUiBatch() flushes partial actionable multi-doc uiBatch and preserves PM-64 skipped semantics
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    drawingToYMap,
    replaceYMapContents,
    fromYType
} from '../js/change-bridge-ydoc';
import {
    takeCommittedUiRefresh,
    flushCommittedUiBatch,
    resetCommittedUiRefreshCoalescer
} from '../js/change-bridge-init';
import { LiveDragEditFunnel } from '../js/live-drag-edit-funnel';
import { Font } from '../js/babelfont-model';

function makeMinimalFont(overrides = {}) {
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
                name: 'A',
                id: 'glyph-A',
                category: 'Base',
                codepoints: [65],
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [
                            {
                                id: 'path-1',
                                closed: true,
                                nodes: [
                                    { id: 'n1', x: 0, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n2',
                                        x: 100,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 100,
                                        y: 100,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 12 sync & model audit fixes', () => {
    afterEach(() => {
        resetCommittedUiRefreshCoalescer();
        delete window.patchSyncEngine;
        delete window.changeBridge;
    });

    describe('#927.1 abortTransaction and nested _txAborted', () => {
        test('abortTransaction discards buffered operations and afterOutermostCommit callbacks', () => {
            const engine = new PatchSyncEngine('win-m12-abort');
            const fontJson = makeMinimalFont();
            engine.initFromJson(fontJson);
            const liveFontJson = engine.getDocView();

            let afterCommitRan = false;
            engine.beginTransaction('Abort me', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange(['upm'], undefined, 1000, 2000);
            engine.runAfterOutermostCommit(() => {
                afterCommitRan = true;
            });
            engine.abortTransaction();

            expect(engine.inTransaction).toBe(false);
            expect(afterCommitRan).toBe(false);
            expect(engine.fontMap.get('upm')).toBe(1000);

            // Subsequent transaction still commits cleanly.
            engine.beginTransaction('After abort', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange([], 'upm', 1000, 1200);
            engine.endTransaction();
            expect(engine.fontMap.get('upm')).toBe(1200);
            engine.destroy();
        });

        test('nested inner abort prevents outer endTransaction from committing partial ops', () => {
            const engine = new PatchSyncEngine('win-m12-nested-abort');
            engine.initFromJson(makeMinimalFont());

            let afterCommitRan = false;
            engine.beginTransaction('Outer', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange([], 'upm', 1000, 1500);

            engine.beginTransaction('Inner', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange([], 'upm', 1500, 1800);
            engine.runAfterOutermostCommit(() => {
                afterCommitRan = true;
            });
            // Inner throws and aborts; outer catches and calls endTransaction().
            engine.abortTransaction();
            const result = engine.endTransaction();

            expect(result).toBeNull();
            expect(engine.inTransaction).toBe(false);
            expect(afterCommitRan).toBe(false);
            expect(engine.fontMap.get('upm')).toBe(1000);

            // Next transaction works normally (_txAborted was reset).
            engine.beginTransaction('Clean follow-up', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange([], 'upm', 1000, 1100);
            engine.endTransaction();
            expect(engine.fontMap.get('upm')).toBe(1100);
            engine.destroy();
        });

        test('CT-323a: abortTransaction({ restoreModel: true }) discards buffered ops and restores _fontJson from committed Y.Doc without writing or pushing undo', () => {
            const engine = new PatchSyncEngine('win-ct323a-abort-restore');
            const fontJson = makeMinimalFont();
            const initialWidth = fontJson.glyphs[0].layers[0].width;
            const layerId = fontJson.glyphs[0].layers[0].id;
            engine.initFromJson(fontJson);
            const liveFontJson = engine.getDocView();

            const localUpdateSpy = jest.fn();
            const afterSyncSpy = jest.fn();
            engine.onLocalUpdate(localUpdateSpy);
            engine.onAfterSync(afterSyncSpy);

            const yDocUpdateSpy = jest.fn();
            engine.yDoc.on('update', yDocUpdateSpy);

            // 1. Outermost abort with { restoreModel: true } after both direct
            //    in-place _fontJson mutation (drag preview) and buffered ops.
            engine.beginTransaction('Drag move', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            liveFontJson.glyphs[0].layers[0].width = 888;
            liveFontJson.upm = 2000;
            engine.recordChange(
                ['glyphs', 'A', 'layers', layerId],
                'width',
                initialWidth,
                888
            );
            engine.recordChange([], 'upm', 1000, 2000);

            engine.abortTransaction({ restoreModel: true });

            expect(engine.inTransaction).toBe(false);
            expect(liveFontJson.glyphs[0].layers[0].width).toBe(initialWidth);
            expect(liveFontJson.upm).toBe(1000);
            expect(engine.fontMap.get('upm')).toBe(1000);
            expect(yDocUpdateSpy).not.toHaveBeenCalled();
            expect(localUpdateSpy).not.toHaveBeenCalled();
            expect(engine.getChangeLog()).toHaveLength(0);
            expect(afterSyncSpy).toHaveBeenCalledTimes(1);

            // 2. Direct in-place _fontJson mutation with zero buffered ops
            //    (drag aborted before recordChange) also restores from Y.Doc.
            engine.beginTransaction('Unrecorded drag preview', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            liveFontJson.glyphs[0].layers[0].width = 777;
            engine.abortTransaction({ restoreModel: true });

            expect(liveFontJson.glyphs[0].layers[0].width).toBe(initialWidth);
            expect(yDocUpdateSpy).not.toHaveBeenCalled();
            expect(localUpdateSpy).not.toHaveBeenCalled();
            expect(engine.getChangeLog()).toHaveLength(0);
            expect(afterSyncSpy).toHaveBeenCalledTimes(2);

            // 3. Nested inner abortTransaction({ restoreModel: true }) restores
            //    when the outer transaction closes.
            engine.beginTransaction('Outer', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.beginTransaction('Inner', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            liveFontJson.glyphs[0].layers[0].width = 733;
            engine.abortTransaction({ restoreModel: true });
            // Still inside outer transaction — restore waits until outermost closes.
            expect(engine.inTransaction).toBe(true);
            expect(engine.endTransaction()).toBeNull();
            expect(engine.inTransaction).toBe(false);
            expect(liveFontJson.glyphs[0].layers[0].width).toBe(initialWidth);
            expect(yDocUpdateSpy).not.toHaveBeenCalled();
            expect(localUpdateSpy).not.toHaveBeenCalled();
            expect(engine.getChangeLog()).toHaveLength(0);
            expect(afterSyncSpy).toHaveBeenCalledTimes(3);

            // 4. Default abortTransaction() without { restoreModel: true }
            //    preserves existing behavior (does not rehydrate _fontJson).
            engine.beginTransaction('Plain abort', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            liveFontJson.glyphs[0].layers[0].width = 666;
            engine.abortTransaction();

            expect(liveFontJson.glyphs[0].layers[0].width).toBe(666);
            expect(afterSyncSpy).toHaveBeenCalledTimes(3);

            engine.destroy();
        });

        test('CT-325a: abortTransaction({ restoreModel: true, glyphNames }) wakes and reverts dormant glyphs mutated without buffered ops', () => {
            const engine = new PatchSyncEngine('win-ct325a-dormant-abort');
            const fontJson = makeMinimalFont({
                glyphs: [
                    ...makeMinimalFont().glyphs,
                    {
                        name: 'B',
                        id: 'glyph-B',
                        category: 'Base',
                        codepoints: [66],
                        layers: [
                            {
                                id: 'layer-B-1',
                                width: 550,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'master-regular'
                                },
                                shapes: []
                            }
                        ]
                    }
                ]
            });
            engine.initFromJson(fontJson);
            const liveFontJson = engine.getDocView();

            const idB = engine._glyphIdByName.get('B');
            expect(idB).toBeTruthy();
            expect(engine._parkGlyphDoc(idB)).toBe(true);
            expect(engine._glyphShards.get(idB)?.kind).toBe('dormant');

            const localUpdateSpy = jest.fn();
            const yDocUpdateSpy = jest.fn();
            engine.onLocalUpdate(localUpdateSpy);
            engine.yDoc.on('update', yDocUpdateSpy);

            // Outermost abort: dormant glyph mutated under suppressRecording
            // (empty bufferedOperations) is woken and restored.
            engine.beginTransaction('Drag with dormant recomposition', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.runWithoutRecording(() => {
                engine.getDocView().glyphs[1].layers[0].width = 999;
            });
            engine.abortTransaction({
                restoreModel: true,
                glyphNames: ['B', '']
            });

            expect(engine.getDocView().glyphs[1].layers[0].width).toBe(550);
            expect(localUpdateSpy).not.toHaveBeenCalled();
            expect(yDocUpdateSpy).not.toHaveBeenCalled();
            expect(engine.getChangeLog()).toHaveLength(0);

            // Nested inner abort accumulates glyphNames until outermost closes.
            expect(engine._parkGlyphDoc(idB)).toBe(true);
            expect(engine._glyphShards.get(idB)?.kind).toBe('dormant');
            engine.beginTransaction('Outer', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.beginTransaction('Inner', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.runWithoutRecording(() => {
                engine.getDocView().glyphs[1].layers[0].width = 888;
            });
            engine.abortTransaction({
                restoreModel: true,
                glyphNames: ['B']
            });
            expect(engine.endTransaction()).toBeNull();
            expect(engine.getDocView().glyphs[1].layers[0].width).toBe(550);

            engine.destroy();
        });

        test('CT-325a: abortTransaction suspends glyph eviction while waking >64 dormant glyphs and evicts back down afterwards', () => {
            const glyphCount = 70;
            const glyphs = Array.from({ length: glyphCount }, (_, index) => ({
                name: `G${index}`,
                id: `glyph-G${index}`,
                category: 'Base',
                codepoints: [],
                layers: [
                    {
                        id: `layer-G${index}`,
                        width: 600 + index,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: []
                    }
                ]
            }));
            const engine = new PatchSyncEngine('win-ct325a-70-glyph-abort');
            const fontJson = makeMinimalFont({ glyphs });
            engine.initFromJson(fontJson);
            const liveFontJson = engine.getDocView();

            const allNames = glyphs.map((glyph) => glyph.name);
            for (const name of allNames) {
                const glyphId = engine._glyphIdByName.get(name);
                expect(glyphId).toBeTruthy();
                if (engine._glyphShards.get(glyphId)?.kind === 'live') {
                    expect(engine._parkGlyphDoc(glyphId)).toBe(true);
                }
                expect(engine._glyphShards.get(glyphId)?.kind).toBe('dormant');
            }
            expect(engine._liveGlyphLruOrder.size).toBe(0);

            engine.beginTransaction('Large recomposition drag', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.runWithoutRecording(() => {
                for (let index = 0; index < glyphCount; index += 1) {
                    engine.getDocView().glyphs[index].layers[0].width = 9999;
                }
            });
            engine.abortTransaction({
                restoreModel: true,
                glyphNames: allNames
            });

            // Every glyph — including the first 6 that would have been
            // prematurely re-parked past the 64-doc LRU cap — must be reverted.
            for (let index = 0; index < glyphCount; index += 1) {
                expect(engine.getDocView().glyphs[index].layers[0].width).toBe(
                    600 + index
                );
            }
            // Eviction runs once rehydration finishes, capping live docs at 64.
            expect(engine._liveGlyphLruOrder.size).toBeLessThanOrEqual(64);

            engine.destroy();
        });

        test('withBridgeTransaction aborts instead of committing partial ops when model edit throws', () => {
            const engine = new PatchSyncEngine('win-m12-model-abort');
            const fontJson = makeMinimalFont();
            engine.initFromJson(fontJson);
            const liveFontJson = engine.getDocView();
            window.patchSyncEngine = engine;
            const font = Font.fromData(fontJson);

            // Force a throw mid-way through addGlyphs (which runs inside
            // withBridgeTransaction) after the first glyph is recorded.
            const origRecordAdd = engine.recordAdd.bind(engine);
            let addCalls = 0;
            jest.spyOn(engine, 'recordAdd').mockImplementation((path, val) => {
                addCalls += 1;
                if (addCalls === 2) {
                    throw new Error('simulated mid-transaction failure');
                }
                return origRecordAdd(path, val);
            });

            expect(() => {
                font.addGlyphs([
                    { name: 'B', category: 'Base' },
                    { name: 'C', category: 'Base' }
                ]);
            }).toThrow('simulated mid-transaction failure');

            expect(engine.inTransaction).toBe(false);
            expect(engine.glyphDocumentIdForName('B')).toBeNull();
            expect(engine.glyphDocumentIdForName('C')).toBeNull();
            engine.destroy();
        });
    });

    describe('#927.2 replaceYMapContents deletes id/width/master on non-drawing Y.Maps', () => {
        test('deletes id, width, and master keys on non-drawing Y.Maps when omitted', () => {
            const doc = new Y.Doc();
            const metaMap = doc.getMap('meta');
            doc.transact(() => {
                metaMap.set('id', 'custom-id');
                metaMap.set('width', 42);
                metaMap.set('master', 'custom-master');
                metaMap.set('keep', true);
            });

            doc.transact(() => {
                replaceYMapContents(metaMap, { keep: true });
            });

            expect(metaMap.has('id')).toBe(false);
            expect(metaMap.has('width')).toBe(false);
            expect(metaMap.has('master')).toBe(false);
            expect(metaMap.get('keep')).toBe(true);
            doc.destroy();
        });

        test('still protects id, width, and master on drawing Y.Maps', () => {
            const doc = new Y.Doc();
            const glyphMap = doc.getMap('glyph');
            let drawingMap;
            doc.transact(() => {
                const layersMap = new Y.Map();
                glyphMap.set('layers', layersMap);
                drawingMap = drawingToYMap({
                    id: 'layer-1',
                    width: 600,
                    master: {
                        type: 'DefaultForMaster',
                        master: 'master-regular'
                    },
                    name: 'Regular',
                    shapes: []
                });
                layersMap.set('layer-1', drawingMap);
            });

            doc.transact(() => {
                replaceYMapContents(drawingMap, { name: 'Updated' });
            });

            const json = fromYType(drawingMap);
            expect(json.id).toBe('layer-1');
            expect(json.width).toBe(600);
            expect(json.master).toEqual({
                type: 'DefaultForMaster',
                master: 'master-regular'
            });
            expect(json.name).toBe('Updated');
            doc.destroy();
        });
    });

    describe('#927.3 LiveDragEditFunnel.flushPendingCommit barrier', () => {
        test('concurrent flushPendingCommit waits for an already in-flight commit', async () => {
            const funnel = new LiveDragEditFunnel();
            let resolveCommit;
            let resolveStarted;
            const commitStarted = new Promise((resolve) => {
                resolveStarted = resolve;
            });
            let commitFinished = false;
            let commitCalls = 0;

            funnel.scheduleCommit(async () => {
                commitCalls += 1;
                resolveStarted();
                await new Promise((resolve) => {
                    resolveCommit = resolve;
                });
                commitFinished = true;
            });

            const firstFlush = funnel.flushPendingCommit();
            await commitStarted;
            expect(commitCalls).toBe(1);
            expect(commitFinished).toBe(false);
            expect(funnel.hasPendingWork()).toBe(true);

            let secondFlushResolved = false;
            const secondFlush = funnel.flushPendingCommit().then(() => {
                secondFlushResolved = true;
            });

            await Promise.resolve();
            await Promise.resolve();
            expect(secondFlushResolved).toBe(false);

            resolveCommit();
            await Promise.all([firstFlush, secondFlush]);
            expect(commitFinished).toBe(true);
            expect(secondFlushResolved).toBe(true);
            expect(commitCalls).toBe(1);
            expect(funnel.hasPendingWork()).toBe(false);
        });
    });

    describe('#927.5 recordGranularNodesChange with glyph named "shapes"', () => {
        test('records nodePositionsById under glyphs.shapes.layers.<id> using lastIndexOf', () => {
            const recorded = [];
            window.patchSyncEngine = {
                recordChange(path, prop, oldVal, newVal) {
                    recorded.push({ path, prop, oldVal, newVal });
                },
                beginTransaction() {},
                endTransaction() {},
                abortTransaction() {}
            };

            const fontJson = makeMinimalFont({
                glyphs: [
                    {
                        name: 'shapes',
                        id: 'glyph-shapes',
                        category: 'Base',
                        codepoints: [],
                        layers: [
                            {
                                id: 'layer-1',
                                width: 600,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'master-regular'
                                },
                                shapes: [
                                    {
                                        id: 'path-1',
                                        closed: true,
                                        nodes: [
                                            {
                                                id: 'n1',
                                                x: 10,
                                                y: 20,
                                                nodetype: 'Line'
                                            },
                                            {
                                                id: 'n2',
                                                x: 100,
                                                y: 20,
                                                nodetype: 'Line'
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    }
                ]
            });

            const font = Font.fromData(fontJson);
            const drawing = font.findGlyph('shapes').findDrawingById('layer-1');
            const node = drawing.paths[0].nodes[0];
            node.x = 50;

            expect(recorded).toContainEqual({
                path: [
                    'glyphs',
                    'shapes',
                    'layers',
                    'layer-1',
                    'nodePositionsById'
                ],
                prop: 'n1',
                oldVal: '10 20',
                newVal: '50 20'
            });
        });
    });

    describe('#927.7 canUndo/canRedo replay eligibility consistency', () => {
        test('canUndo returns false for own-overlap-blocked item, true for collaborator-edit-blocked item', () => {
            const engine = new PatchSyncEngine('win-m12-can-undo');
            engine.initFromJson(makeMinimalFont());

            // 1. Canvas-surface whole-features edit (created first).
            engine.beginTransaction('Whole features', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange(
                [],
                'features',
                {
                    prefixes: {},
                    classes: {},
                    features: [['liga', 'sub f i by fi;']]
                },
                {
                    prefixes: {},
                    classes: {},
                    features: [['liga', 'sub f l by fl;']]
                }
            );
            engine.endTransaction();

            // 2. Feature-surface edit on the same feature sitting above it.
            engine.beginTransaction(
                'Edit liga feature',
                { type: 'feature', key: 'feature:liga:1', label: 'liga' },
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: null
                }
            );
            engine.recordChange(
                ['features', 'features', 0],
                'code',
                'sub f l by fl;',
                'sub f f by ff;'
            );
            engine.endTransaction();

            // Canvas surface's top item is overlapped by the newer active feature edit.
            expect(engine.canUndo(undefined, undefined, null, 'canvas')).toBe(
                false
            );
            expect(
                engine.undo(undefined, undefined, null, 'canvas')
            ).toBeNull();

            // Feature surface's top item is not overlapped and CAN undo.
            expect(
                engine.canUndo(
                    undefined,
                    undefined,
                    'feature:liga:1',
                    'feature'
                )
            ).toBe(true);

            // Simulate a later collaborator touch on features: canUndo must
            // STILL return true so invoking undo announces HistoryReplayProblem.
            const problems = [];
            engine.onHistoryReplayProblem((problem) => problems.push(problem));
            engine._noteCollaboratorTouches(['features.features.0.code']);
            expect(
                engine.canUndo(
                    undefined,
                    undefined,
                    'feature:liga:1',
                    'feature'
                )
            ).toBe(true);
            expect(
                engine.undo(undefined, undefined, 'feature:liga:1', 'feature')
            ).toBeNull();
            expect(problems).toHaveLength(1);
            expect(problems[0].reason).toBe('collaborator-edit');
            engine.destroy();
        });
    });

    describe('#927.8 flushCommittedUiBatch partial batch cleanup', () => {
        test('flushes partial actionable shards and cleans up map, while honoring PM-64 skipped semantics', () => {
            const forward1 = Promise.resolve();
            const entry1 = { path: 'glyphs.A.layers.layer-1.width' };

            const r1 = takeCommittedUiRefresh(
                [entry1],
                'local',
                { id: 'batch-partial', index: 0, count: 3 },
                forward1,
                undefined
            );
            expect(r1).toBeNull();

            const flushed = flushCommittedUiBatch('batch-partial');
            expect(flushed).not.toBeNull();
            expect(flushed.entries).toEqual([entry1]);
            expect(flushed.workerForwards).toEqual([forward1]);
            // Second flush is a no-op (entry deleted).
            expect(flushCommittedUiBatch('batch-partial')).toBeNull();

            // Skipped-only partial batch returns null (PM-64).
            const rSkip = takeCommittedUiRefresh(
                [],
                'local',
                { id: 'batch-skip', index: 0, count: 2 },
                Promise.resolve(),
                undefined,
                { skipped: true }
            );
            expect(rSkip).toBeNull();
            expect(flushCommittedUiBatch('batch-skip')).toBeNull();
        });
    });
});
