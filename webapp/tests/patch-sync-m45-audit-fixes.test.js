/**
 * Cycle 45 sync audit regression tests:
 *  - SY-1: Linked-window full-state bootstrap transfers collaborator-touch state so newly-opened
 *          or reloaded linked windows block Undo over collaborator edits; importChangeLog clears caches.
 *  - SY-2: PatchSyncEngine.getDocumentResidencyToken stays stable across _parkGlyphDoc/_wakeGlyphDoc
 *          and resets on true unload/reinit; hasDocumentInstance is non-waking.
 *  - SY-3: Read-only refusal / submit refusal / core rollback preserve dormant glyph shards without
 *          waking them; full _rehydrateEntireFontJsonFromYDoc suspends eviction mid-loop.
 *  - SY-4: GlyphOverview DragSelectionState clears click suppression after mouseup (no stale hasDragged);
 *          change-bridge-init UndoRedoLifecycleState & CatchUpRefreshState explicit unions.
 *  - SY-5: WindowSync LivePreviewSenderState retains previewId across commit so endLivePreview still
 *          sends live-preview-end; FontManager CloudPersistFailureState scopes failures by assetId
 *          and clears storageFullMessage on recovery.
 */

import * as Y from 'yjs';
import { PatchSyncEngine, ReadOnlyFontError } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';
import {
    getUndoRedoLifecycleState,
    getCatchUpRefreshState,
    runBridgeUndoRedo
} from '../js/change-bridge-init';
import fontManager from '../js/font-manager';

function makeFontWithGlyphs(glyphCount = 3) {
    const glyphs = [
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
        }
    ];
    for (let i = 0; i < glyphCount; i += 1) {
        const name = i === 0 ? 'A' : i === 1 ? 'B' : `g${i}`;
        glyphs.push({
            name,
            category: 'Base',
            codepoints: i < 26 ? [65 + i] : [],
            exported: true,
            layers: [
                {
                    id: `L-${name}`,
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
        });
    }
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
            features: []
        },
        glyphs
    };
}

class MockBroadcastChannel {
    static channels = new Map();

    constructor(name) {
        this.name = name;
        this.onmessage = null;
        this.closed = false;
        let peers = MockBroadcastChannel.channels.get(name);
        if (!peers) {
            peers = new Set();
            MockBroadcastChannel.channels.set(name, peers);
        }
        peers.add(this);
    }

    postMessage(data) {
        if (this.closed) return;
        const peers = MockBroadcastChannel.channels.get(this.name);
        if (!peers) return;
        for (const peer of peers) {
            if (peer !== this && !peer.closed && peer.onmessage) {
                peer.onmessage({ data });
            }
        }
    }

    close() {
        this.closed = true;
        MockBroadcastChannel.channels.get(this.name)?.delete(this);
    }

    static reset() {
        MockBroadcastChannel.channels.clear();
    }
}

describe('Cycle 45 sync audit fixes', () => {
    const origBroadcastChannel = globalThis.BroadcastChannel;
    const origWindowRole = window.windowRole;

    afterEach(() => {
        globalThis.BroadcastChannel = origBroadcastChannel;
        window.windowRole = origWindowRole;
        MockBroadcastChannel.reset();
        jest.restoreAllMocks();
    });

    describe('SY-1: Linked-window bootstrap transfers collaborator-touch state', () => {
        test('linked window bootstrapped after a collaborator edit blocks Undo on the overwritten entry', async () => {
            globalThis.BroadcastChannel = MockBroadcastChannel;

            const mainEngine = new PatchSyncEngine('win-main');
            const mainFont = makeFontWithGlyphs(2);
            mainEngine.initFromJson(mainFont);

            // Owner Main edits glyph A width 600 -> 650.
            mainEngine.beginTransaction('Widen A', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            mainFont.glyphs[1].layers[0].width = 650;
            mainEngine.recordChange(
                ['glyphs', 'A', 'layers', 'L-A'],
                'width',
                600,
                650
            );
            mainEngine.endTransaction();

            // Collaborator in another browser edits glyph A width 650 -> 700.
            const collabEngine = new PatchSyncEngine('win-collab');
            collabEngine.applyDocumentSetState(mainEngine.encodeDocumentSet());
            const collabUpdates = [];
            collabEngine.onLocalUpdate((update, envelope, _entries, docId) => {
                collabUpdates.push({ update, envelope, docId });
            });
            collabEngine.beginTransaction('Collab widen A', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            const collabGlyphA = collabEngine
                .getFontJsonSnapshot()
                .glyphs.find((g) => g.name === 'A');
            collabGlyphA.layers[0].width = 700;
            collabEngine.recordChange(
                ['glyphs', 'A', 'layers', 'L-A'],
                'width',
                650,
                700
            );
            collabEngine.endTransaction();

            expect(collabUpdates.length).toBeGreaterThan(0);
            for (const { update, envelope, docId } of collabUpdates) {
                mainEngine.applyRemoteUpdate(
                    update,
                    undefined,
                    envelope ? [envelope] : undefined,
                    docId,
                    { fromCollaborator: true, captureInUndo: false }
                );
            }

            // Main itself must refuse to undo over the collaborator's edit.
            expect(mainEngine.undo('A', 'L-A')).toBeNull();
            const mainGlyphA = mainEngine
                .getFontJsonSnapshot()
                .glyphs.find((g) => g.name === 'A');
            expect(mainGlyphA.layers[0].width).toBe(700);

            // Now bootstrap a newly opened Linked Window from Main via WindowSync.
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false,
                sessionId: 'sess-sy1'
            };
            const mainSync = new WindowSync(mainEngine, 'chan-sy1');

            const linkedEngine = new PatchSyncEngine('win-linked');
            const linkedSync = new WindowSync(linkedEngine, 'chan-sy1');
            // Put linkedSync into 'requested' state so it accepts full-state-begin.
            window.windowRole = {
                isMainWindow: () => false,
                isLinkedWindow: () => true,
                sessionId: 'sess-sy1'
            };
            linkedSync.requestFullState();
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false,
                sessionId: 'sess-sy1'
            };
            await mainSync.sendFullStateSnapshot();
            await Promise.resolve();

            // Linked window received Main's changeLog AND collaborator touches,
            // so pressing Undo in Linked MUST also be blocked and preserve 700.
            expect(linkedEngine.getChangeLog().length).toBe(1);
            expect(linkedEngine.undo('A', 'L-A')).toBeNull();
            const linkedFont = linkedEngine.materializeSnapshotFont();
            const linkedGlyphA = linkedFont.glyphs.find((g) => g.name === 'A');
            expect(linkedGlyphA.layers[0].width).toBe(700);

            linkedSync.destroy();
            mainSync.destroy();
            linkedEngine.destroy();
            collabEngine.destroy();
            mainEngine.destroy();
        });

        test('exportCollaboratorTouchState shifts seq by sliceStartIndex and importChangeLog invalidates caches', () => {
            const engine = new PatchSyncEngine('win-shift');
            const font = makeFontWithGlyphs(2);
            engine.initFromJson(font);

            for (let i = 0; i < 3; i += 1) {
                engine.beginTransaction(`Edit ${i}`, null, {
                    compileChangeSource: 'test',
                    compileEditType: null
                });
                font.glyphs[1].layers[0].width = 610 + i * 10;
                engine.recordChange(
                    ['glyphs', 'A', 'layers', 'L-A'],
                    'width',
                    600 + i * 10,
                    610 + i * 10
                );
                engine.endTransaction();
            }

            // Record a collaborator touch at seq = 3 (after all 3 edits) using a real collaborator engine.
            const collab = new PatchSyncEngine('win-other');
            collab.applyDocumentSetState(engine.encodeDocumentSet());
            const updates = [];
            collab.onLocalUpdate((update, envelope, _entries, docId) => {
                updates.push({ update, envelope, docId });
            });
            collab.beginTransaction('Collab', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            collab
                .getFontJsonSnapshot()
                .glyphs.find((g) => g.name === 'A').layers[0].width = 640;
            collab.recordChange(
                ['glyphs', 'A', 'layers', 'L-A'],
                'width',
                630,
                640
            );
            collab.endTransaction();
            for (const { update, envelope, docId } of updates) {
                engine.applyRemoteUpdate(
                    update,
                    undefined,
                    envelope ? [envelope] : undefined,
                    docId,
                    { fromCollaborator: true, captureInUndo: false }
                );
            }
            collab.destroy();

            // Slice starting at index 2 (1 entry in slice): touch seq 3 -> 1.
            const exported = engine.exportCollaboratorTouchState(2);
            expect(exported.touches.length).toBe(1);
            expect(exported.touches[0].seq).toBe(1);

            const target = new PatchSyncEngine('win-target');
            target.initFromJson(makeFontWithGlyphs(2));
            target.importChangeLog(engine.getChangeLog().slice(2));
            target.importCollaboratorTouchState(exported);
            // Undo on the sliced entry (transitionSeq 0) is blocked by touch seq 1 > 0.
            expect(target.undo('A', 'L-A')).toBeNull();

            target.destroy();
            engine.destroy();
        });
    });

    describe('SY-2: Stable document residency token across park/wake & non-waking hasDocumentInstance', () => {
        test('residency token survives _parkGlyphDoc/_wakeGlyphDoc, resets on unload/reinit, and hasDocumentInstance does not wake', () => {
            const engine = new PatchSyncEngine('win-sy2');
            const font = makeFontWithGlyphs(80);
            engine.initFromJson(font);

            const docIdA = engine.glyphDocumentIdForName('A');
            expect(docIdA).toBeTruthy();

            // After initFromJson, INITIAL_LIVE_GLYPH_DOCS = 16, so most glyphs are dormant.
            const snap0 = engine.getMemoryInspectionSnapshot();
            expect(snap0.dormantGlyphCount).toBeGreaterThan(0);

            // Pick a non-.notdef glyph that is currently dormant.
            const dormantGlyphId = [...engine._glyphShards.entries()].find(
                ([id, shard]) =>
                    shard.kind === 'dormant' &&
                    engine.glyphNameForId(id) !== '.notdef'
            )?.[0];
            expect(dormantGlyphId).toBeTruthy();
            const dormantDocId = `glyph:${dormantGlyphId}`;

            // hasDocumentInstance MUST NOT wake the dormant shard.
            expect(engine.hasDocumentInstance(dormantDocId)).toBe(true);
            expect(engine.getGlyphShardState(dormantGlyphId)?.kind).toBe(
                'dormant'
            );

            // Token while dormant.
            const tokenBeforeWake =
                engine.getDocumentResidencyToken(dormantDocId);
            expect(tokenBeforeWake).toBeTruthy();
            // Still dormant after reading token!
            expect(engine.getGlyphShardState(dormantGlyphId)?.kind).toBe(
                'dormant'
            );

            // Wake it -> gets a live Y.Doc.
            const doc1 = engine.getDocumentInstance(dormantDocId);
            expect(doc1).toBeInstanceOf(Y.Doc);
            expect(engine.getDocumentResidencyToken(dormantDocId)).toBe(
                tokenBeforeWake
            );

            // Park it back into dormant state and wake again -> new Y.Doc object, SAME token!
            expect(engine._parkGlyphDoc(dormantGlyphId)).toBe(true);
            expect(engine.getGlyphShardState(dormantGlyphId)?.kind).toBe(
                'dormant'
            );
            expect(engine.getDocumentResidencyToken(dormantDocId)).toBe(
                tokenBeforeWake
            );

            const doc2 = engine.getDocumentInstance(dormantDocId);
            expect(doc2).toBeInstanceOf(Y.Doc);
            expect(doc2).not.toBe(doc1);
            expect(engine.getDocumentResidencyToken(dormantDocId)).toBe(
                tokenBeforeWake
            );

            // True unload invalidates the token.
            const unloaded = engine.unloadCleanGlyphDocuments([], {
                ignorePeers: true
            });
            expect(unloaded).toContain(dormantGlyphId);
            expect(engine.hasDocumentInstance(dormantDocId)).toBe(false);
            expect(engine.getDocumentResidencyToken(dormantDocId)).toBeNull();

            // Reinit clears all residency tokens (even font-core gets a fresh token).
            const coreTokenBefore =
                engine.getDocumentResidencyToken('font-core');
            engine.initFromJson(makeFontWithGlyphs(2));
            const coreTokenAfter =
                engine.getDocumentResidencyToken('font-core');
            expect(coreTokenAfter).toBeTruthy();
            expect(coreTokenAfter).not.toBe(coreTokenBefore);

            engine.destroy();
        });
    });

    describe('SY-3: _rehydrateEntireFontJsonFromYDoc preserves dormant shards & avoids eviction thrash', () => {
        test('read-only edit refusal does not wake dormant glyph shards', () => {
            const engine = new PatchSyncEngine('win-sy3');
            const font = makeFontWithGlyphs(80);
            engine.initFromJson(font);

            const dormantIdsBefore = new Set(
                [...engine._glyphShards.entries()]
                    .filter(([, shard]) => shard.kind === 'dormant')
                    .map(([id]) => id)
            );
            const dormantBefore = dormantIdsBefore.size;
            expect(dormantBefore).toBeGreaterThan(50);

            const liveGlyphId = [...engine._liveGlyphLruOrder][0];
            const liveGlyphName = engine.glyphNameForId(liveGlyphId);
            const liveGlyph = font.glyphs.find((g) => g.name === liveGlyphName);
            const liveLayerId = liveGlyph.layers[0].id;

            const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
            engine.setReadOnly('Viewer access only');

            expect(() => {
                engine.beginTransaction('Blocked edit', null, {
                    compileChangeSource: 'test',
                    compileEditType: null
                });
                liveGlyph.layers[0].width = 777;
                engine.recordChange(
                    ['glyphs', liveGlyphName, 'layers', liveLayerId],
                    'width',
                    600,
                    777
                );
                engine.endTransaction();
            }).toThrow(ReadOnlyFontError);

            const dormantAfter =
                engine.getMemoryInspectionSnapshot().dormantGlyphCount;
            expect(dormantAfter).toBe(dormantBefore);
            const wokenDormantIds = wakeSpy.mock.calls
                .map((args) => args[0])
                .filter((id) => dormantIdsBefore.has(id));
            expect(wokenDormantIds).toEqual([]);

            engine.destroy();
        });

        test('full _rehydrateEntireFontJsonFromYDoc suspends eviction mid-loop and evicts once at end', () => {
            const engine = new PatchSyncEngine('win-sy3-full');
            const font = makeFontWithGlyphs(80);
            engine.initFromJson(font);

            const evictSpy = jest.spyOn(engine, '_evictIdleLiveGlyphDocs');
            engine._rehydrateEntireFontJsonFromYDoc();

            // Eviction ran once after the loop, not once per woken glyph.
            expect(evictSpy).toHaveBeenCalledTimes(1);
            expect(
                engine.getMemoryInspectionSnapshot().liveGlyphCount
            ).toBeLessThanOrEqual(64);

            engine.destroy();
        });
    });

    describe('SY-4: Explicit state machines in change-bridge-init', () => {
        test('UndoRedoLifecycleState and CatchUpRefreshState start idle and return to idle after runBridgeUndoRedo', async () => {
            expect(getUndoRedoLifecycleState()).toEqual({ kind: 'idle' });
            expect(getCatchUpRefreshState()).toEqual({ kind: 'idle' });

            const origEngine = window.patchSyncEngine;
            window.patchSyncEngine = undefined;
            try {
                await runBridgeUndoRedo('undo', 'A', 'A', 'L-A');
            } finally {
                window.patchSyncEngine = origEngine;
            }
            expect(getUndoRedoLifecycleState()).toEqual({ kind: 'idle' });
        });

        test('PM-418: runBridgeUndoRedo cancels active OutlineEditor pointer drag and awaits in-flight drag commit before bridge.undo/redo', async () => {
            const {
                OutlineEditor
            } = require('../js/glyph-canvas/outline-editor');
            const origEngine = window.patchSyncEngine;
            const origGlyphCanvas = window.glyphCanvas;
            const order = [];

            try {
                // Case 1: Active pointer drag -> cancelled before bridge.undo()
                const editor = Object.create(OutlineEditor.prototype);
                editor.active = true;
                editor._interactionState = { kind: 'dragging-points' };
                editor._hasOpenDragTransaction = true;
                editor._activeDragCommitPromise = null;
                editor.cancelActivePointerDrag = jest.fn(() => {
                    order.push('cancelActivePointerDrag');
                    editor._interactionState = { kind: 'idle' };
                    editor._hasOpenDragTransaction = false;
                });
                editor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
                    order.push('flushKeyboard');
                });

                window.glyphCanvas = {
                    flushLiveKerningPreview: jest.fn(() => {
                        order.push('flushKerning');
                    }),
                    outlineEditor: editor
                };
                window.patchSyncEngine = {
                    canUndo: jest.fn(() => true),
                    undo: jest.fn(() => {
                        order.push('bridge.undo');
                        return null;
                    })
                };

                await runBridgeUndoRedo('undo', 'A', 'A', 'L-A');
                expect(editor.cancelActivePointerDrag).toHaveBeenCalledTimes(1);
                expect(order.indexOf('cancelActivePointerDrag')).toBeLessThan(
                    order.indexOf('bridge.undo')
                );

                // Case 2: In-flight drag commit -> awaited to completion before bridge.redo()
                order.length = 0;
                let resolveCommit;
                const commitPromise = new Promise((resolve) => {
                    resolveCommit = () => {
                        order.push('dragCommitResolved');
                        editor._activeDragCommitPromise = null;
                        editor._hasOpenDragTransaction = false;
                        resolve();
                    };
                });
                editor._interactionState = { kind: 'idle' };
                editor._hasOpenDragTransaction = true;
                editor._activeDragCommitPromise = commitPromise;
                editor.cancelActivePointerDrag.mockClear();

                window.patchSyncEngine = {
                    canRedo: jest.fn(() => true),
                    redo: jest.fn(() => {
                        order.push('bridge.redo');
                        return null;
                    })
                };

                const redoPromise = runBridgeUndoRedo('redo', 'A', 'A', 'L-A');
                await Promise.resolve();
                await Promise.resolve();
                expect(window.patchSyncEngine.redo).not.toHaveBeenCalled();

                resolveCommit();
                await redoPromise;

                expect(editor.cancelActivePointerDrag).not.toHaveBeenCalled();
                expect(order.indexOf('dragCommitResolved')).toBeLessThan(
                    order.indexOf('bridge.redo')
                );
            } finally {
                window.patchSyncEngine = origEngine;
                window.glyphCanvas = origGlyphCanvas;
            }
        });

        test('PM-419: cancelActivePointerDrag clears _transientDrag, resets marquee, and triggers property panel + canvas redraw even when bridge.undo returns null', async () => {
            const {
                OutlineEditor
            } = require('../js/glyph-canvas/outline-editor');
            const origEngine = window.patchSyncEngine;
            const origGlyphCanvas = window.glyphCanvas;

            try {
                const updatePropertyPanel = jest.fn();
                const render = jest.fn();
                const editor = Object.create(OutlineEditor.prototype);
                editor.active = true;
                editor._interactionState = {
                    kind: 'dragging-transient-anchor'
                };
                editor._transientDrag = { name: 'top', x: 100, y: 200 };
                editor.isMarqueeSelecting = true;
                editor.marqueeSelectionStart = { x: 10, y: 20 };
                editor.marqueeSelectionCurrent = { x: 80, y: 90 };
                editor._hasOpenDragTransaction = true;
                editor._activeDragCommitPromise = null;
                editor.abortActiveDragTransaction = jest.fn(() => {
                    editor._hasOpenDragTransaction = false;
                });
                editor.resetDragGestureState = jest.fn();
                editor.cancelPendingDragMetricsUpdate = jest.fn();
                editor.resetLiveOutlineRefreshState = jest.fn();
                editor.resetLiveAnchorRefreshState = jest.fn();
                editor.revertLiveSidebearingSessionAdvances = jest.fn();
                editor.resetLiveSidebearingRefreshState = jest.fn();
                editor.syncCurrentExactDrawingDataFromModel = jest.fn();
                editor.flushPendingRemoteRefreshAfterDrag = jest.fn();
                Object.defineProperty(editor, 'liveDragEditFunnel', {
                    value: { clearQueued: jest.fn() },
                    configurable: true
                });
                editor.flushPendingKeyboardPreviewCommit = jest.fn(
                    async () => {}
                );
                const resetMarqueeSpy = jest.spyOn(
                    editor,
                    'resetMarqueeSelection'
                );

                const glyphCanvasStub = {
                    flushLiveKerningPreview: jest.fn(),
                    updatePropertyPanel,
                    render,
                    outlineEditor: editor
                };
                editor.glyphCanvas = glyphCanvasStub;
                window.glyphCanvas = glyphCanvasStub;
                window.patchSyncEngine = {
                    canUndo: jest.fn(() => true),
                    undo: jest.fn(() => null)
                };

                await runBridgeUndoRedo('undo', 'A', 'A', 'L-A');

                expect(editor._transientDrag).toBeNull();
                expect(resetMarqueeSpy).toHaveBeenCalledTimes(1);
                expect(editor.isMarqueeSelecting).toBe(false);
                expect(editor.marqueeSelectionStart).toBeNull();
                expect(editor.marqueeSelectionCurrent).toBeNull();
                expect(updatePropertyPanel).toHaveBeenCalledTimes(1);
                expect(render).toHaveBeenCalledTimes(1);
            } finally {
                window.patchSyncEngine = origEngine;
                window.glyphCanvas = origGlyphCanvas;
            }
        });
    });

    describe('SY-5: WindowSync LivePreviewSenderState & FontManager CloudPersistFailureState', () => {
        test('WindowSync retains previewId across commit so endLivePreview still sends live-preview-end', () => {
            globalThis.BroadcastChannel = MockBroadcastChannel;
            const engine = new PatchSyncEngine('win-preview');
            const font = makeFontWithGlyphs(2);
            engine.initFromJson(font);

            const received = [];
            const observer = new MockBroadcastChannel('chan-sy5-preview');
            observer.onmessage = ({ data }) => received.push(data);

            const sync = new WindowSync(engine, 'chan-sy5-preview');
            expect(sync.livePreviewSenderState).toEqual({ kind: 'idle' });

            const payload = {
                overlay: [],
                model: [],
                compile: null
            };
            sync.queueLivePreview(payload);
            expect(sync.livePreviewSenderState.kind).toBe('active');
            const previewId = sync.livePreviewSenderState.previewId;
            expect(sync.livePreviewSenderState.committed).toBe(false);

            // Commit triggers _queueOutboundBroadcast -> _dropPendingLivePreview().
            engine.beginTransaction('Commit during preview', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            font.glyphs[1].layers[0].width = 640;
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'L-A'],
                'width',
                600,
                640
            );
            engine.endTransaction();

            expect(sync.livePreviewSenderState.kind).toBe('active');
            expect(sync.livePreviewSenderState.previewId).toBe(previewId);
            expect(sync.livePreviewSenderState.committed).toBe(true);

            // endLivePreview() must still broadcast live-preview-end with the same previewId.
            sync.endLivePreview();
            expect(sync.livePreviewSenderState).toEqual({ kind: 'idle' });

            const endMessages = received.filter(
                (msg) => msg.type === 'live-preview-end'
            );
            expect(endMessages).toHaveLength(1);
            expect(endMessages[0].previewId).toBe(previewId);

            observer.close();
            sync.destroy();
            engine.destroy();
        });

        test('FontManager CloudPersistFailureState scopes failure by assetId and clears storageFullMessage on recovery', () => {
            const origPlugin = window.cloudPlugin;
            let pendingCount = 1;
            let connStatus = 'reconnecting';
            window.cloudPlugin = {
                getAssetPendingSyncCount: () => pendingCount,
                getAssetConnectionStatus: () => connStatus,
                getAssetSizeWarningState: () => null,
                getAssetNotice: () => null,
                hasConnectionProblem: () => false,
                getAssetConnectionDetail: () => '',
                getAssetTransferActivity: () => 'idle'
            };

            const makeCloudFont = (assetId) => ({
                isCloudBacked: () => true,
                cloudAssetId: assetId,
                path: `cloud://${assetId}`
            });

            try {
                // Ensure init listeners are bound once.
                if (!fontManager._sy5TestInited) {
                    fontManager.init();
                    fontManager._sy5TestInited = true;
                }

                window.dispatchEvent(
                    new CustomEvent('cloud-persist-failed', {
                        detail: {
                            assetId: 'asset-A',
                            storageFull: true,
                            reason: 'IndexedDB quota exceeded'
                        }
                    })
                );

                expect(fontManager._cloudPersistFailure).toEqual({
                    assetId: 'asset-A',
                    storageFullMessage: 'IndexedDB quota exceeded'
                });

                const stateA = fontManager.getCloudConnectionWarningState(
                    makeCloudFont('asset-A')
                );
                expect(stateA.visible).toBe(true);
                expect(stateA.tone).toBe('error');
                expect(stateA.title).toContain('IndexedDB quota exceeded');

                // Switching to asset-B must NOT inherit asset-A's failure badge.
                const stateB = fontManager.getCloudConnectionWarningState(
                    makeCloudFont('asset-B')
                );
                expect(stateB.tone).not.toBe('error');

                // Recovery for asset-A resets _cloudPersistFailure to null and drops storageFullMessage.
                pendingCount = 0;
                connStatus = 'connected';
                fontManager.openedFonts.set('font-A', makeCloudFont('asset-A'));
                fontManager.currentFontId = 'font-A';
                window.dispatchEvent(
                    new CustomEvent('cloudConnectionStatusChanged')
                );
                expect(fontManager._cloudPersistFailure).toBeNull();
            } finally {
                window.cloudPlugin = origPlugin;
                fontManager.openedFonts.delete('font-A');
                if (fontManager.currentFontId === 'font-A') {
                    fontManager.currentFontId = null;
                }
            }
        });
    });

    describe('Seed 48003 FG-1: concurrent live-socket LWW losing __sync.revision does not stick in _glyphRevisionsAwaitingFetch', () => {
        test('losing LWW revision arriving via applyRemoteUpdate is recognized by glyphHasCatchUpRevision and never sticks in _glyphRevisionsAwaitingFetch', () => {
            const receiver = new PatchSyncEngine('win-recv');
            receiver.initFromJson(makeFontWithGlyphs(2));
            const docId = receiver.glyphDocumentIdForName('A');
            const glyphId = docId.slice('glyph:'.length);
            const seed = receiver.encodeDocumentSet();

            const makeConcurrentEdit = (windowId, newWidth, revToken) => {
                const peer = new PatchSyncEngine(windowId);
                peer.applyDocumentSetState(seed);
                const emitted = [];
                peer.onLocalUpdate((update, envelope, _entries, dId) => {
                    if (dId === docId) {
                        emitted.push({
                            update,
                            envelope: envelope
                                ? { ...envelope, glyphRevision: revToken }
                                : null
                        });
                    }
                });
                // Stamp __sync.revision directly in the glyph doc during the
                // same concurrent edit so both peers race on __sync.revision.
                const peerDoc = peer.getDocumentInstance(docId);
                peer.beginTransaction(`Edit ${windowId}`, null, {
                    compileChangeSource: 'test',
                    compileEditType: null
                });
                peer
                    .getFontJsonSnapshot()
                    .glyphs.find((g) => g.name === 'A').layers[0].width =
                    newWidth;
                peer.recordChange(
                    ['glyphs', 'A', 'layers', 'L-A'],
                    'width',
                    600,
                    newWidth
                );
                peerDoc.transact(() => {
                    peerDoc.getMap('__sync').set('revision', revToken);
                }, 'user-edit');
                peer.endTransaction();
                peer.destroy();
                return emitted;
            };

            const revA = 'win-a:1';
            const revB = 'win-b:1';
            const packetsA = makeConcurrentEdit('win-a', 650, revA);
            const packetsB = makeConcurrentEdit('win-b', 700, revB);
            expect(packetsA.length).toBeGreaterThan(0);
            expect(packetsB.length).toBeGreaterThan(0);

            // Apply both concurrent collaborator updates to receiver.
            for (const { update, envelope } of [...packetsA, ...packetsB]) {
                receiver.applyRemoteUpdate(
                    update,
                    undefined,
                    envelope ? [envelope] : undefined,
                    docId,
                    { fromCollaborator: true, captureInUndo: false }
                );
            }

            // One of revA/revB won Y.Map LWW on __sync.revision; the other lost.
            const liveToken = receiver
                .getDocumentInstance(docId)
                .getMap('__sync')
                .get('revision');
            expect([revA, revB]).toContain(liveToken);
            const losingRevision = liveToken === revA ? revB : revA;
            expect(losingRevision).not.toBe(liveToken);

            // Feed arrives announcing the losing LWW revision: must be
            // recognized as applied and NOT pinned in _glyphRevisionsAwaitingFetch.
            receiver.applyGlyphRevisionFeed(
                [{ glyphId, revision: losingRevision }],
                { hold: false }
            );
            expect(
                receiver.glyphHasCatchUpRevision(docId, losingRevision)
            ).toBe(true);
            expect(receiver._glyphRevisionsAwaitingFetch.has(glyphId)).toBe(
                false
            );

            // Reverse order on a second receiver: feed announces losingRevision
            // before its live-socket packet arrives (after winner already won LWW).
            const receiver2 = new PatchSyncEngine('win-recv-2');
            receiver2.applyDocumentSetState(seed);
            const winningPackets = liveToken === revA ? packetsA : packetsB;
            const losingPackets = liveToken === revA ? packetsB : packetsA;
            for (const { update, envelope } of winningPackets) {
                receiver2.applyRemoteUpdate(
                    update,
                    undefined,
                    envelope ? [envelope] : undefined,
                    docId,
                    { fromCollaborator: true, captureInUndo: false }
                );
            }
            receiver2.applyGlyphRevisionFeed(
                [{ glyphId, revision: losingRevision }],
                { hold: false }
            );
            expect(
                receiver2._glyphRevisionsAwaitingFetch
                    .get(glyphId)
                    ?.has(losingRevision)
            ).toBe(true);
            for (const { update, envelope } of losingPackets) {
                receiver2.applyRemoteUpdate(
                    update,
                    undefined,
                    envelope ? [envelope] : undefined,
                    docId,
                    { fromCollaborator: true, captureInUndo: false }
                );
            }
            expect(
                receiver2.glyphHasCatchUpRevision(docId, losingRevision)
            ).toBe(true);
            expect(receiver2._glyphRevisionsAwaitingFetch.has(glyphId)).toBe(
                false
            );

            receiver2.destroy();
            receiver.destroy();
        });
    });

    describe('CT-34: single kerning-pair remote/undo sync patches masters[idx] in place', () => {
        test('kerning and kerning_rtl undo/redo patch in place without calling _readAllKerningPairsByStation', () => {
            const engine = new PatchSyncEngine('win-ct34');
            const font = makeFontWithGlyphs(2);
            font.masters[0].kerning = { 'g0:g1': -20 };
            font.masters[0].kerning_rtl = { 'g1:g0': -15 };
            engine.initFromJson(font);
            engine.adoptRoomLayout({
                version: 2,
                catalogBuckets: 4,
                kerningBuckets: 4
            });

            engine.beginTransaction('Kern pair', null, {
                compileChangeSource: 'keyboard-kerning-value',
                compileEditType: 'kerning-value'
            });
            font.masters[0].kerning['g0:g1'] = -50;
            engine.recordChange(['masters', 0, 'kerning'], 'g0:g1', -20, -50);
            font.masters[0].kerning_rtl['g1:g0'] = -35;
            engine.recordChange(
                ['masters', 0, 'kerning_rtl'],
                'g1:g0',
                -15,
                -35
            );
            engine.endTransaction();

            const readAllSpy = jest.spyOn(
                engine,
                '_readAllKerningPairsByStation'
            );
            const syncTopLevelSpy = jest.spyOn(
                engine,
                '_syncTopLevelFontKeyFromYDoc'
            );

            expect(engine.undo()).not.toBeNull();
            expect(
                engine.getFontJsonSnapshot().masters[0].kerning['g0:g1']
            ).toBe(-20);
            expect(
                engine.getFontJsonSnapshot().masters[0].kerning_rtl['g1:g0']
            ).toBe(-15);
            expect(readAllSpy).not.toHaveBeenCalled();
            expect(syncTopLevelSpy).not.toHaveBeenCalledWith('masters');

            expect(engine.redo()).not.toBeNull();
            expect(
                engine.getFontJsonSnapshot().masters[0].kerning['g0:g1']
            ).toBe(-50);
            expect(
                engine.getFontJsonSnapshot().masters[0].kerning_rtl['g1:g0']
            ).toBe(-35);
            expect(readAllSpy).not.toHaveBeenCalled();
            expect(syncTopLevelSpy).not.toHaveBeenCalledWith('masters');

            // Deleting a pair (undoing an added pair) also patches in place.
            engine.beginTransaction('Add kern pair', null, {
                compileChangeSource: 'keyboard-kerning-value',
                compileEditType: 'kerning-value'
            });
            font.masters[0].kerning['g0:g0'] = -10;
            engine.recordChange(
                ['masters', 0, 'kerning'],
                'g0:g0',
                undefined,
                -10
            );
            engine.endTransaction();

            expect(engine.undo()).not.toBeNull();
            expect(
                'g0:g0' in engine.getFontJsonSnapshot().masters[0].kerning
            ).toBe(false);
            expect(readAllSpy).not.toHaveBeenCalled();
            expect(syncTopLevelSpy).not.toHaveBeenCalledWith('masters');

            engine.destroy();
        });
    });
});
