/**
 * Cycle 47 sync audit regression tests:
 *  - SY-1: Explicit RetiredLayoutForwardState (`idle` | `holding` | `forwarding`)
 *          with generation-guarded microtask and read-only-lift trigger.
 *  - SY-2: PatchSyncEngine.encodeVerifiedDocumentState (O(1) live check,
 *          WeakSet-cached dormant verification, default buffer isolation) and
 *          WindowSync._encodeWholeDocument zero-copy delegation.
 *  - SY-3: Non-waking `_isBackgroundDrawing` on dormant glyph shards.
 *  - SY-4: Explicit RecordListDragState and FeatureCodeEditState unions in font-info.ts.
 *  - SY-5: Deduplicated residency/dependency helpers and fused single-pass DFS
 *          in `recomposeStaleComposites`.
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';
import {
    assertEncodableLiveDoc,
    assertDocumentNotBroken
} from '../js/cloud-document-encode-gate';
import { BrokenDocumentError, ClockGapError } from '../js/yjs-update-integrity';
import { RecordListDragController, fontInfoManager } from '../js/font-info';
import { recomposeStaleComposites } from '../js/change-bridge-init';
import { OutlineEditor } from '../js/glyph-canvas/outline-editor';
import {
    LAYOUT_MAP_KEY,
    LAYOUT_MOVED_FROM_KEY
} from '../js/filesystem-plugins/cloud-room-layout';

function makeFontJson() {
    return {
        upm: 1000,
        names: { family_name: { dflt: 'M47Audit' } },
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
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                codepoints: [0x41],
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
                    },
                    {
                        id: 'BG-A',
                        width: 600,
                        is_background: true,
                        master: {
                            type: 'AssociatedWithMaster',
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

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Cycle 47 sync audit fixes', () => {
    describe('SY-1: RetiredLayoutForwardState explicit state machine', () => {
        test('transitions idle -> holding -> forwarding -> idle and blocks stale microtask after rebase', async () => {
            const engine = new PatchSyncEngine('win-sy1');
            try {
                engine.initFromJson(makeFontJson());
                expect(engine.retiredLayoutForwardState.kind).toBe('idle');

                // Install a minimal v2 room layout and a moved-from catalog room.
                engine.yDoc.transact(() => {
                    const layoutMap = engine.yDoc.getMap(LAYOUT_MAP_KEY);
                    layoutMap.set('version', 2);
                    layoutMap.set('catalogShards', 2);
                    layoutMap.set('kerningShards', 1);
                    const movedFrom = engine.yDoc.getMap(LAYOUT_MOVED_FROM_KEY);
                    movedFrom.set('catalog:0', { snapshot: '' });
                });

                // Simulate retiring an old catalog room into `holding`.
                const oldDoc = new Y.Doc({ gc: false });
                engine._holdRetiredLayoutDoc('catalog:99', oldDoc);
                expect(engine.retiredLayoutForwardState.kind).toBe('holding');
                expect(engine.retiredLayoutDocumentIds()).toEqual([
                    'catalog:99'
                ]);

                // Enabling forwarding transitions `holding` -> `forwarding`.
                engine.forwardRetiredLayoutEdits();
                expect(engine.retiredLayoutForwardState.kind).toBe(
                    'forwarding'
                );

                // Queue a microtask while `forwarding`, then immediately start a new
                // rebase (`holding`) before the microtask fires.
                const forwardSpy = jest.spyOn(
                    engine,
                    'forwardRetiredLayoutEdits'
                );
                engine._scheduleRetiredForward();
                expect(engine.retiredLayoutForwardState.scheduled).toBe(true);

                const secondOldDoc = new Y.Doc({ gc: false });
                engine._holdRetiredLayoutDoc('catalog:100', secondOldDoc);
                expect(engine.retiredLayoutForwardState.kind).toBe('holding');

                await flushMicrotasks();

                // Stale microtask must NOT have fired or flipped `holding` -> `forwarding`.
                expect(forwardSpy).not.toHaveBeenCalled();
                expect(engine.retiredLayoutForwardState.kind).toBe('holding');

                engine.dropRetiredLayoutDocs();
                expect(engine.retiredLayoutForwardState.kind).toBe('idle');
                expect(engine.retiredLayoutDocumentIds()).toEqual([]);
                forwardSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });

        test('lifting read-only re-schedules retired-layout forwarding when in forwarding state', async () => {
            const engine = new PatchSyncEngine('win-sy1-ro');
            try {
                engine.initFromJson(makeFontJson());
                const oldDoc = new Y.Doc({ gc: false });
                engine._holdRetiredLayoutDoc('catalog:99', oldDoc);
                engine.forwardRetiredLayoutEdits();
                expect(engine.retiredLayoutForwardState.kind).toBe(
                    'forwarding'
                );

                const forwardSpy = jest.spyOn(
                    engine,
                    'forwardRetiredLayoutEdits'
                );
                engine.setReadOnly('Viewer only');
                // While read-only, scheduling is skipped.
                engine._scheduleRetiredForward();
                await flushMicrotasks();
                expect(forwardSpy).not.toHaveBeenCalled();

                // Lifting read-only re-schedules forwarding automatically.
                engine.setReadOnly(null);
                await flushMicrotasks();
                expect(forwardSpy).toHaveBeenCalledTimes(1);
                forwardSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-2: encodeVerifiedDocumentState & WindowSync zero-copy delegation', () => {
        test('verifies live docs in O(1), caches verified dormant shards, and preserves copyBytes isolation', () => {
            const engine = new PatchSyncEngine('win-sy2');
            try {
                engine.initFromJson(makeFontJson());
                const docId = engine.glyphDocumentIdForName('A');
                const glyphId = docId.slice('glyph:'.length);

                // Live doc: default copyBytes=true returns isolated copy; copyBytes=false returns cached buffer.
                const copy1 = engine.encodeVerifiedDocumentState(docId);
                const copy2 = engine.encodeVerifiedDocumentState(docId);
                expect(copy1.byteLength).toBeGreaterThan(0);
                expect(copy1).not.toBe(copy2);

                const shared1 = engine.encodeVerifiedDocumentState(docId, {
                    copyBytes: false
                });
                const shared2 = engine.encodeVerifiedDocumentState(docId, {
                    copyBytes: false
                });
                expect(shared1).toBe(shared2);

                // Park glyph shard to dormant: verified buffer stays dormant on encodeVerifiedDocumentState.
                expect(engine._parkGlyphDoc(glyphId)).toBe(true);
                expect(engine.getGlyphShardState(glyphId)?.kind).toBe(
                    'dormant'
                );
                const dormantShared = engine.encodeVerifiedDocumentState(
                    docId,
                    { copyBytes: false }
                );
                expect(dormantShared.byteLength).toBeGreaterThan(0);
                expect(engine.getGlyphShardState(glyphId)?.kind).toBe(
                    'dormant'
                );
                const dormantCopy = engine.encodeVerifiedDocumentState(docId);
                expect(dormantCopy).not.toBe(dormantShared);

                // Broken document still throws BrokenDocumentError.
                engine.markDocumentBroken(docId, new Error('corrupted'));
                expect(() => engine.encodeVerifiedDocumentState(docId)).toThrow(
                    BrokenDocumentError
                );
                expect(() => assertDocumentNotBroken(docId)).toThrow(
                    BrokenDocumentError
                );
            } finally {
                engine.destroy();
            }
        });

        test('assertEncodableLiveDoc throws ClockGapError when live Y.Doc has pendingStructs', () => {
            const doc = new Y.Doc();
            doc.store.pendingStructs = {
                missing: new Map([[42, 7]]),
                update: new Uint8Array()
            };
            expect(() => assertEncodableLiveDoc(doc, 'glyph:gap')).toThrow(
                ClockGapError
            );
            doc.destroy();
        });

        test('WindowSync._encodeWholeDocument delegates to encodeVerifiedDocumentState with copyBytes: false', () => {
            const engine = new PatchSyncEngine('win-sy2-ws');
            const ws = new WindowSync(engine, 'test-channel-sy2');
            try {
                engine.initFromJson(makeFontJson());
                const spy = jest.spyOn(engine, 'encodeVerifiedDocumentState');
                const bytes = ws._encodeWholeDocument('font-core');
                expect(bytes).toBeInstanceOf(Uint8Array);
                expect(spy).toHaveBeenCalledWith('font-core', {
                    copyBytes: false
                });
                spy.mockRestore();
            } finally {
                ws.destroy();
                engine.destroy();
            }
        });
    });

    describe('SY-3: non-waking _isBackgroundDrawing on dormant glyph shards', () => {
        test('reads background status from _fontJson without waking dormant shard', () => {
            const engine = new PatchSyncEngine('win-sy3');
            try {
                engine.initFromJson(makeFontJson());
                const glyphId = engine
                    .glyphDocumentIdForName('A')
                    .slice('glyph:'.length);
                expect(engine._parkGlyphDoc(glyphId)).toBe(true);
                expect(engine.getGlyphShardState(glyphId)?.kind).toBe(
                    'dormant'
                );

                expect(engine._isBackgroundDrawing('A', 'BG-A')).toBe(true);
                expect(engine._isBackgroundDrawing('A', 'L-A')).toBe(false);
                // Shard must remain dormant (never woken).
                expect(engine.getGlyphShardState(glyphId)?.kind).toBe(
                    'dormant'
                );
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-4: RecordListDragState & FeatureCodeEditState explicit unions', () => {
        test('RecordListDragController transitions idle -> dragging -> committed -> idle', () => {
            const items = [
                document.createElement('div'),
                document.createElement('div')
            ];
            items.forEach((el) => {
                el.getBoundingClientRect = () => ({
                    top: 0,
                    height: 20,
                    bottom: 20,
                    left: 0,
                    right: 100,
                    width: 100,
                    x: 0,
                    y: 0,
                    toJSON: () => ({})
                });
            });
            const container = document.createElement('div');
            items.forEach((el) => container.appendChild(el));
            const reordered = [];
            const ctrl = new RecordListDragController({
                getItems: () => items,
                getContainer: () => container,
                onReorder: (from, to) => reordered.push([from, to])
            });

            expect(ctrl.dragState).toEqual({ kind: 'idle' });

            ctrl.onDragStart({ currentTarget: items[0] }, 0);
            expect(ctrl.dragState).toEqual({
                kind: 'dragging',
                fromIndex: 0,
                dropTarget: null
            });

            ctrl.onDragOver(
                {
                    preventDefault: () => {},
                    currentTarget: items[1],
                    clientY: 15
                },
                1
            );
            expect(ctrl.dragState).toEqual({
                kind: 'dragging',
                fromIndex: 0,
                dropTarget: { index: 1, placement: 'after' }
            });

            ctrl.onDrop({ preventDefault: () => {} }, 1);
            expect(ctrl.dragState).toEqual({ kind: 'committed' });
            expect(reordered).toEqual([[0, 2]]);

            ctrl.onDragEnd();
            expect(ctrl.dragState).toEqual({ kind: 'idle' });
        });

        test('FontInfoManager featureCodeEditState clears debounce timer on unselected transition', () => {
            jest.useFakeTimers();
            try {
                fontInfoManager.transitionFeatureCodeEdit({
                    kind: 'clean',
                    item: { type: 'feature', key: 0 },
                    featureTag: 'liga'
                });
                expect(fontInfoManager.featureCodeEditState).toEqual({
                    kind: 'clean',
                    item: { type: 'feature', key: 0 },
                    featureTag: 'liga'
                });

                fontInfoManager.onFeatureCodeChanged();
                expect(fontInfoManager.featureCodeEditState.kind).toBe(
                    'dirty-debouncing'
                );
                expect(
                    fontInfoManager.featureCodeEditState.timer
                ).not.toBeNull();

                // Clearing selection transitions to `unselected` and cancels timer.
                fontInfoManager.transitionFeatureCodeEdit({
                    kind: 'unselected'
                });
                expect(fontInfoManager.featureCodeEditState).toEqual({
                    kind: 'unselected'
                });
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('SY-5: fused single-pass DFS in recomposeStaleComposites', () => {
        test('rebuilds nested resident composites in dependency order and skips non-resident closures', () => {
            const rebuildOrder = [];
            const makeDrawing = (glyphName, layerId, refs) => ({
                id: layerId,
                components: refs.map((reference) => ({ reference })),
                getMatchingDrawingOnGlyph: (ref) =>
                    glyphs.get(ref)?.drawings?.[0],
                isAutomaticAlignedDrawing: () => refs.length > 0,
                invalidateContentCaches: () => {},
                invalidateLayoutCache: () => {},
                rebuildAutomaticComposition: () => {
                    rebuildOrder.push(glyphName);
                    return true;
                }
            });

            const glyphs = new Map();
            glyphs.set('base', {
                drawings: [makeDrawing('base', 'L1', [])]
            });
            glyphs.set('mid', {
                drawings: [makeDrawing('mid', 'L1', ['base'])]
            });
            glyphs.set('top', {
                drawings: [makeDrawing('top', 'L1', ['mid'])]
            });
            glyphs.set('unloadedBase', {
                drawings: [makeDrawing('unloadedBase', 'L1', [])]
            });
            glyphs.set('blocked', {
                drawings: [makeDrawing('blocked', 'L1', ['unloadedBase'])]
            });

            const residentNames = new Set(['base', 'mid', 'top', 'blocked']);
            const prevFontManager = window.fontManager;
            window.fontManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: (name) => glyphs.get(name),
                        collectComponentDependentGlyphs: () => []
                    }
                }
            };
            const bridge = {
                glyphDocumentIdForName: (name) => `glyph:${name}`,
                hasResidentGlyphDocument: (docId) =>
                    residentNames.has(docId.slice('glyph:'.length)),
                livePreviewDrawingDiffers: () => true,
                revertLivePreviewDrawings: () => {}
            };

            try {
                const stale = recomposeStaleComposites(bridge, [
                    'top',
                    'mid',
                    'blocked'
                ]);
                // `mid` (depth 1) must rebuild before `top` (depth 2);
                // `blocked` must be skipped because `unloadedBase` is not resident.
                expect(rebuildOrder).toEqual(['mid', 'top']);
                expect(stale).toEqual([
                    { glyphName: 'mid', layerId: 'L1' },
                    { glyphName: 'top', layerId: 'L1' }
                ]);
            } finally {
                window.fontManager = prevFontManager;
            }
        });
    });

    describe('Seed 50001 regression: keyboard nudge livePreviewSender cleanup', () => {
        test('finishKeyboardPreviewCommit ends live preview and transitions sender to idle', () => {
            const engine = new PatchSyncEngine('win-nudge-commit');
            const ws = new WindowSync(engine, 'test-channel-nudge-commit');
            const sent = [];
            ws._send = (msg) => {
                sent.push(msg);
                return true;
            };
            const prevWindowSync = window.windowSync;
            window.windowSync = ws;
            try {
                engine.initFromJson(makeFontJson());
                ws.queueLivePreview({
                    overlay: [],
                    model: [],
                    compile: null
                });
                expect(ws.livePreviewSenderState.kind).toBe('active');
                const previewId = ws.livePreviewSenderState.previewId;

                // Simulate commit marking sender committed before finishKeyboardPreviewCommit.
                ws._dropPendingLivePreview();
                expect(ws.livePreviewSenderState.kind).toBe('active');
                expect(ws.livePreviewSenderState.committed).toBe(true);

                const fakeEditor = {
                    _keyboardPreviewCommitState: {
                        kind: 'pending',
                        commit: {},
                        guard: {},
                        sidebearingActive: false,
                        refreshAfterCommit: false
                    },
                    _metricsKeyEditedSide: null,
                    _metricsKeyInteractionSide: null,
                    _pendingSidebearingBboxCenterAnchorScreen: null,
                    activeSidebearingDragLayout: null
                };
                OutlineEditor.prototype.finishKeyboardPreviewCommit.call(
                    fakeEditor
                );

                expect(ws.livePreviewSenderState).toEqual({ kind: 'idle' });
                expect(
                    sent.filter((m) => m.type === 'live-preview-end')
                ).toEqual([
                    expect.objectContaining({
                        type: 'live-preview-end',
                        previewId
                    })
                ]);
            } finally {
                window.windowSync = prevWindowSync;
                ws.destroy();
                engine.destroy();
            }
        });

        test('abandonPendingKeyboardPreviewCommit discards pending throttled frame without flushing before live-preview-end', () => {
            const engine = new PatchSyncEngine('win-nudge-abort');
            const ws = new WindowSync(engine, 'test-channel-nudge-abort');
            const sent = [];
            ws._send = (msg) => {
                sent.push(msg);
                return true;
            };
            const prevWindowSync = window.windowSync;
            window.windowSync = ws;
            try {
                engine.initFromJson(makeFontJson());
                // First tick emits immediately; second tick is queued in throttle.
                ws.queueLivePreview({
                    overlay: [],
                    model: [],
                    compile: {
                        changeSource: 'keyboard-anchor',
                        editType: 'anchor'
                    }
                });
                ws.queueLivePreview({
                    overlay: [],
                    model: [],
                    compile: {
                        changeSource: 'keyboard-anchor',
                        editType: 'anchor'
                    }
                });
                const previewCountBeforeAbort = sent.filter(
                    (m) => m.type === 'live-preview'
                ).length;
                expect(previewCountBeforeAbort).toBe(1);
                expect(ws.livePreviewSenderState.kind).toBe('active');
                const previewId = ws.livePreviewSenderState.previewId;

                const fakeEditor = {
                    keyboardPreviewEditFunnel: {
                        cancelPendingCommit: jest.fn()
                    },
                    finishKeyboardPreviewCommit:
                        OutlineEditor.prototype.finishKeyboardPreviewCommit,
                    _keyboardPreviewCommitState: {
                        kind: 'pending',
                        commit: {},
                        guard: {},
                        sidebearingActive: false,
                        refreshAfterCommit: false
                    },
                    _metricsKeyEditedSide: null,
                    _metricsKeyInteractionSide: null,
                    _pendingSidebearingBboxCenterAnchorScreen: null,
                    activeSidebearingDragLayout: null
                };
                OutlineEditor.prototype.abandonPendingKeyboardPreviewCommit.call(
                    fakeEditor
                );

                expect(
                    fakeEditor.keyboardPreviewEditFunnel.cancelPendingCommit
                ).toHaveBeenCalledTimes(1);
                expect(ws.livePreviewSenderState).toEqual({ kind: 'idle' });
                // Trailing throttled preview must NOT have been flushed on abort.
                expect(
                    sent.filter((m) => m.type === 'live-preview').length
                ).toBe(previewCountBeforeAbort);
                expect(
                    sent.filter((m) => m.type === 'live-preview-end')
                ).toEqual([
                    expect.objectContaining({
                        type: 'live-preview-end',
                        previewId
                    })
                ]);
            } finally {
                window.windowSync = prevWindowSync;
                ws.destroy();
                engine.destroy();
            }
        });
    });
});
