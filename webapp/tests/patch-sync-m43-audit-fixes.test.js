/**
 * Cycle 43 sync audit regression tests:
 *  - SY-1: PatchSyncEngine.getAwakeDrawingYValue reads awake sharded glyphs without waking dormant shards
 *  - SY-2: LinkedLivePreviewReceiver & RemoteCascadePreview explicit state machines + stale overlay clear on mid-flight settle/destroy
 *  - SY-3: encodeDocumentSetForSeed skips GC roundtrip on gc:true shards while returning isolated buffer copies (PM-173 / CT-90)
 *  - SY-4: PatchSyncEngine explicit _tx discriminated union + complete reset() cleanup
 *  - SY-5: WindowSync _rememberSnapshotDocuments guards against out-of-phase calls + CloudBootstrapGateState union
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';
import { LinkedLivePreviewReceiver } from '../js/linked-live-preview';
import {
    RemoteCascadePreview,
    REMOTE_CASCADE_PREVIEW_MAX_MS
} from '../js/remote-cascade-preview';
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
                        shapes: [],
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

function makeFakeClock() {
    let now = 1000;
    let nextId = 1;
    const timers = new Map();
    const microtasks = [];
    return {
        clock: {
            now: () => now,
            setTimer: (cb, ms) => {
                const id = nextId++;
                timers.set(id, { cb, dueAt: now + ms });
                return id;
            },
            clearTimer: (id) => {
                timers.delete(id);
            },
            queue: (cb) => {
                microtasks.push(cb);
            }
        },
        flushMicrotasks() {
            while (microtasks.length) {
                microtasks.shift()();
            }
        },
        advance(ms) {
            now += ms;
            for (const [id, entry] of [...timers.entries()]) {
                if (entry.dueAt <= now) {
                    timers.delete(id);
                    entry.cb();
                }
            }
        }
    };
}

describe('Cycle 43 sync audit fixes (SY-1..SY-5)', () => {
    describe('SY-1: getAwakeDrawingYValue reads awake shards without waking dormant ones', () => {
        test('reads awake glyph drawing and skips parked dormant glyph without waking it', () => {
            const engine = new PatchSyncEngine('win-sy1');
            try {
                engine.initFromJson(makeMinimalFont());
                const idA = engine._glyphIdByName.get('A');
                const idB = engine._glyphIdByName.get('B');
                expect(idA).toBeTruthy();
                expect(idB).toBeTruthy();

                // Ensure A is awake and park B into _dormantGlyphStates.
                engine._wakeGlyphDoc(idA);
                engine._parkGlyphDoc(idB);
                expect(engine._glyphDocs.has(idA)).toBe(true);
                expect(engine._glyphDocs.has(idB)).toBe(false);
                expect(engine._dormantGlyphStates.has(idB)).toBe(true);

                const drawingA = engine.getAwakeDrawingYValue('A', 'L-A');
                expect(drawingA).toBeInstanceOf(Y.Map);
                expect(drawingA.get('width')).toBe(600);

                // Dormant B returns undefined and MUST stay dormant.
                const drawingB = engine.getAwakeDrawingYValue('B', 'L-B');
                expect(drawingB).toBeUndefined();
                expect(engine._glyphDocs.has(idB)).toBe(false);
                expect(engine._dormantGlyphStates.has(idB)).toBe(true);
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-2: LinkedLivePreviewReceiver & RemoteCascadePreview state machines and mid-flight overlay clearing', () => {
        test('LinkedLivePreviewReceiver clears overlay if settle() lands while stageOverlay is in flight', async () => {
            let resolveStage;
            const stageOverlay = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveStage = resolve;
                    })
            );
            const host = {
                isBusyLocally: jest.fn(() => false),
                applyModelDrawings: jest.fn(),
                revertModelDrawings: jest.fn(),
                stageOverlay,
                requestCompile: jest.fn(),
                repaint: jest.fn(),
                clearOverlay: jest.fn(),
                recompile: jest.fn()
            };
            const { clock } = makeFakeClock();
            const receiver = new LinkedLivePreviewReceiver(host, clock);

            expect(receiver.lifecycleState.kind).toBe('idle');
            receiver.receive('w2:1', {
                overlay: [{ glyphName: 'A', layerId: 'L-A', layerData: {} }],
                model: [],
                compile: { changeSource: 'mouse-drag', editType: 'outline' }
            });
            expect(receiver.lifecycleState.kind).toBe('active');
            expect(receiver.isPreviewing).toBe(true);
            expect(stageOverlay).toHaveBeenCalledTimes(1);

            // Commit settles the preview while stageOverlay is still pending.
            receiver.settle(new Set(['A\u0000L-A']));
            expect(receiver.isPreviewing).toBe(false);
            expect(host.clearOverlay).not.toHaveBeenCalled();

            // stageOverlay resolves after settle: receiver must clear the stranded overlay.
            resolveStage(true);
            await Promise.resolve();
            await Promise.resolve();

            expect(host.clearOverlay).toHaveBeenCalledTimes(1);
            expect(host.requestCompile).not.toHaveBeenCalled();
            expect(receiver.lifecycleState.kind).toBe('idle');

            receiver.destroy();
            expect(receiver.lifecycleState.kind).toBe('destroyed');
        });

        test('RemoteCascadePreview passes shouldCommit guard and clears overlay if invalidated mid-flight', async () => {
            let resolveStage;
            let capturedShouldCommit = null;
            const stageOverlay = jest.fn((_targets, shouldCommit) => {
                capturedShouldCommit = shouldCommit;
                return new Promise((resolve) => {
                    resolveStage = resolve;
                });
            });
            const host = {
                isBusyLocally: jest.fn(() => false),
                recompose: jest.fn(() => [
                    { glyphName: 'Aacute', layerId: 'L-1' }
                ]),
                stageOverlay,
                clearOverlay: jest.fn(),
                requestCompile: jest.fn(),
                repaint: jest.fn(),
                settle: jest.fn(() => []),
                repairComposites: jest.fn(() => []),
                isCatchUpInFlight: jest.fn(() => false)
            };
            const { clock, flushMicrotasks } = makeFakeClock();
            const preview = new RemoteCascadePreview(host, clock);

            expect(preview.lifecycleState.kind).toBe('active');
            preview.noteCollaboratorEdit([
                {
                    path: joinPathWithGlyphSeparator([
                        'glyphs',
                        'A',
                        'layers',
                        'L-1',
                        'width'
                    ]),
                    oldValue: 600,
                    newValue: 650
                }
            ]);
            flushMicrotasks();

            expect(stageOverlay).toHaveBeenCalledTimes(1);
            expect(typeof capturedShouldCommit).toBe('function');
            expect(capturedShouldCommit()).toBe(true);

            // Stored catch-up lands for the previewed drawing while staging is in flight.
            preview.noteStoredChange([
                {
                    path: joinPathWithGlyphSeparator([
                        'glyphs',
                        'Aacute',
                        'layers',
                        'L-1',
                        'width'
                    ]),
                    oldValue: 600,
                    newValue: 650
                }
            ]);
            expect(capturedShouldCommit()).toBe(false);
            expect(preview.pendingTargets).toEqual([]);

            // Even if stageOverlay already submitted and resolves true, clearOverlay cleans it up.
            resolveStage(true);
            await Promise.resolve();
            await Promise.resolve();

            expect(host.requestCompile).not.toHaveBeenCalled();
            expect(host.clearOverlay).toHaveBeenCalledTimes(1);

            preview.destroy();
            expect(preview.lifecycleState.kind).toBe('destroyed');
        });

        test('RemoteCascadePreview preserves catch-up deferral in expire()', () => {
            let catchUpInFlight = true;
            const host = {
                isBusyLocally: jest.fn(() => false),
                recompose: jest.fn(() => [
                    { glyphName: 'Aacute', layerId: 'L-1' }
                ]),
                stageOverlay: jest.fn(() => Promise.resolve(true)),
                clearOverlay: jest.fn(),
                requestCompile: jest.fn(),
                repaint: jest.fn(),
                settle: jest.fn(() => []),
                repairComposites: jest.fn(() => []),
                isCatchUpInFlight: jest.fn(() => catchUpInFlight)
            };
            const { clock, flushMicrotasks, advance } = makeFakeClock();
            const preview = new RemoteCascadePreview(host, clock);

            preview.noteCollaboratorEdit([
                {
                    path: joinPathWithGlyphSeparator([
                        'glyphs',
                        'A',
                        'layers',
                        'L-1',
                        'width'
                    ]),
                    oldValue: 600,
                    newValue: 650
                }
            ]);
            flushMicrotasks();
            expect(preview.pendingTargets).toHaveLength(1);

            // At max preview time, catch-up is still in flight so settle is deferred.
            advance(REMOTE_CASCADE_PREVIEW_MAX_MS);
            expect(host.settle).not.toHaveBeenCalled();
            expect(preview.pendingTargets).toHaveLength(1);

            // Once catch-up finishes, the next retry settles it.
            catchUpInFlight = false;
            advance(600);
            expect(host.settle).toHaveBeenCalledTimes(1);
            preview.destroy();
        });
    });

    describe('SY-3: encodeDocumentSetForSeed fast-paths gc:true shards with isolated buffer copies', () => {
        test('returns fresh Uint8Array copies isolated from _encodedDocCache and _dormantGlyphStates', () => {
            const engine = new PatchSyncEngine('win-sy3');
            try {
                engine.initFromJson(makeMinimalFont());
                const idB = engine._glyphIdByName.get('B');
                engine._parkGlyphDoc(idB);
                expect(engine._dormantGlyphStates.has(idB)).toBe(true);

                const seedShards = engine.encodeDocumentSetForSeed();
                expect(seedShards.length).toBeGreaterThanOrEqual(3);

                const coreShard = seedShards.find(
                    (s) => s.documentId === 'font-core'
                );
                const dormantShard = seedShards.find(
                    (s) => s.documentId === `glyph:${idB}`
                );
                expect(coreShard).toBeTruthy();
                expect(dormantShard).toBeTruthy();

                const cachedCore = engine._encodedDocCache.get(engine.yDoc);
                const cachedDormant = engine._dormantGlyphStates.get(idB);
                expect(coreShard.bytes).not.toBe(cachedCore);
                expect(dormantShard.bytes).not.toBe(cachedDormant);

                // Mutating returned seed buffers must NOT corrupt internal caches (PM-173 / CT-90).
                const origCore0 = cachedCore[0];
                const origDormant0 = cachedDormant[0];
                coreShard.bytes[0] ^= 0xff;
                dormantShard.bytes[0] ^= 0xff;
                expect(cachedCore[0]).toBe(origCore0);
                expect(cachedDormant[0]).toBe(origDormant0);
                // Dormant glyph was never woken by encodeDocumentSetForSeed.
                expect(engine._glyphDocs.has(idB)).toBe(false);
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-4: PatchSyncEngine explicit transaction state union and complete reset()', () => {
        test('reset() clears aborted flag, intents, and afterOutermostCommit callbacks cleanly', () => {
            const engine = new PatchSyncEngine('win-sy4');
            try {
                engine.initFromJson(makeMinimalFont());
                const staleAfterCommit = jest.fn();

                expect(engine.transactionState.kind).toBe('idle');
                expect(engine.txDepth).toBe(0);

                engine.beginTransaction('Outer', null, {
                    promptGroupId: 'pg-1',
                    historySummary: 'Summary',
                    compileChangeSource: 'model-edit',
                    compileEditType: null
                });
                engine.setTransactionIntent('testIntent', true);
                engine.runAfterOutermostCommit(staleAfterCommit);
                engine.beginTransaction('Inner', null, {
                    compileChangeSource: 'model-edit',
                    compileEditType: null
                });
                expect(engine.transactionState.kind).toBe('open');
                expect(engine.txDepth).toBe(2);

                // Abort inner so outer is marked aborted, then call reset() mid-tx.
                engine.abortTransaction();
                expect(engine.transactionState.kind).toBe('open');
                expect(engine.transactionState.aborted).toBe(true);

                engine.reset();
                expect(engine.transactionState.kind).toBe('idle');
                expect(engine.txDepth).toBe(0);
                expect(engine.inTransaction).toBe(false);

                // Next transaction commits normally and does not invoke stale callbacks.
                const freshAfterCommit = jest.fn();
                engine.beginTransaction('Fresh', null, {
                    compileChangeSource: 'model-edit',
                    compileEditType: null
                });
                engine.runAfterOutermostCommit(freshAfterCommit);
                engine.recordChange(
                    ['glyphs', 'A', 'layers', 'L-A'],
                    'width',
                    600,
                    620
                );
                const result = engine.endTransaction();

                expect(result).not.toBeNull();
                expect(staleAfterCommit).not.toHaveBeenCalled();
                expect(freshAfterCommit).toHaveBeenCalledTimes(1);
                expect(engine.transactionState.kind).toBe('idle');
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-5: WindowSync out-of-phase snapshot guard & CloudBootstrapGateState', () => {
        test('_rememberSnapshotDocuments ignores calls outside receiving state and cloudBootstrapGateState holds/flushes requests', () => {
            const prevRole = window.windowRole;
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false,
                sessionId: 'main'
            };
            const bridge = {
                windowId: 'main-sy5',
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            const sync = new WindowSync(bridge, 'test-sy5-channel');
            try {
                // Out-of-phase _rememberSnapshotDocuments must NOT manufacture a fake receiving state.
                expect(sync.fullStateBootstrapState.kind).toBe('idle');
                sync._rememberSnapshotDocuments([
                    { documentId: 'glyph:g1', state: new Uint8Array([1, 2, 3]) }
                ]);
                expect(sync.fullStateBootstrapState.kind).toBe('idle');

                // CloudBootstrapGateState transitions cleanly: ready -> holding -> ready.
                const sendSpy = jest
                    .spyOn(sync, 'sendFullStateSnapshot')
                    .mockResolvedValue(undefined);
                expect(sync.cloudBootstrapGateState).toEqual({ kind: 'ready' });
                sync.notifyCloudBootstrapPending();
                expect(sync.cloudBootstrapGateState).toEqual({
                    kind: 'holding',
                    pendingRequests: 0
                });

                sync._handleMessage({
                    type: 'full-state-request',
                    windowId: 'linked-1',
                    sessionId: 'main'
                });
                expect(sendSpy).not.toHaveBeenCalled();
                expect(sync.cloudBootstrapGateState).toEqual({
                    kind: 'holding',
                    pendingRequests: 1
                });

                sync.notifyCloudBootstrapReady();
                expect(sync.cloudBootstrapGateState).toEqual({ kind: 'ready' });
                expect(sendSpy).toHaveBeenCalledTimes(1);
            } finally {
                sync.destroy();
                window.windowRole = prevRole;
            }
        });
    });
});
