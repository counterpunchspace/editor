/**
 * Cycle 49 sync & UI state-machine audit regression tests:
 *  - SY-1: Explicit `KeyboardPreviewCommitState` (`idle` | `pending` |
 *          `committing` | `writing`) in `OutlineEditor` prevents synchronous
 *          conflict return or throw from permanently wedging keyboard preview
 *          commits after `finally`.
 *  - SY-2: Non-waking `_hasDocForId()` in `_announceLoadedDocuments()` and
 *          `_noteHistoryReplayDocument()` prevents post-microtask wake/eviction
 *          thrashing of parked dormant glyph shards.
 *  - SY-3: `HeldDocumentDeltas.prepend()` preserves packet order when
 *          `_replayRefusedLinkedPackets()` hands unloaded packets to
 *          `_heldUntilLoaded`, and `_applyHistoryTakeBacks()` keeps multi-doc
 *          take-backs armed while sibling shards remain held/refused.
 *  - SY-4: Reusable `CascadePreviewGate<TEvent>` state machine replaces the
 *          three duplicated loose-flag/timer cascade preview gates in
 *          `OutlineEditor`.
 */

import { PatchSyncEngine, ReadOnlyFontError } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';
import { HeldDocumentDeltas } from '../js/cloud-adapter-held-deltas';
import { OutlineEditor } from '../js/glyph-canvas/outline-editor';
import { CascadePreviewGate } from '../js/glyph-canvas/cascade-preview-gate';

function makeFontJson(glyphNames = ['A', 'B']) {
    return {
        upm: 1000,
        names: { family_name: { dflt: 'M49Audit' } },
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
        glyphs: glyphNames.map((name, idx) => ({
            name,
            category: 'Base',
            codepoints: [0x41 + idx],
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
        }))
    };
}

function makeFakeOutlineEditorForKeyboardCommit(overrides = {}) {
    const editor = Object.create(OutlineEditor.prototype);
    editor._keyboardPreviewCommitState = {
        kind: 'pending',
        commit: { preMoveDesc: 'Node' },
        guard: {
            glyphName: 'A',
            drawingId: 'L-A',
            modelDrawing: null,
            modelBaseline: 'before',
            editorBaseline: 'before',
            editorExpected: 'after'
        },
        sidebearingActive: false,
        refreshAfterCommit: false
    };
    editor._metricsKeyEditedSide = null;
    editor._metricsKeyInteractionSide = null;
    editor._pendingSidebearingBboxCenterAnchorScreen = null;
    editor.activeSidebearingDragLayout = null;
    editor.getCommittedKeyboardSelectionChangeSource = () => 'keyboard-outline';
    editor.isPreviewEditTargetCurrent = () => true;
    editor.previewEditConflicts = () => false;
    editor.reportPreviewEditLost = jest.fn();
    editor.saveDrawingData = jest.fn(() => Promise.resolve());
    editor.writeKeyboardPreviewCommit = jest.fn();
    editor.verifyPreviewEditCommitted = jest.fn();
    editor.requestEditedDrawingReload = jest.fn();
    editor.syncCurrentExactDrawingDataFromModel = jest.fn();
    Object.assign(editor, overrides);
    return editor;
}

describe('Cycle 49 sync & UI state-machine audit fixes', () => {
    afterEach(() => {
        delete window.__collabTrace;
    });

    describe('SY-1: KeyboardPreviewCommitState prevents synchronous conflict/throw wedge', () => {
        test('synchronous preview conflict transitions back to idle and allows subsequent commits', async () => {
            const endLivePreview = jest.fn();
            const prevWindowSync = window.windowSync;
            window.windowSync = { endLivePreview };
            try {
                const editor = makeFakeOutlineEditorForKeyboardCommit({
                    previewEditConflicts: () => true
                });

                await editor.commitPendingKeyboardPreviewCommit();

                expect(editor.keyboardPreviewCommitState).toEqual({
                    kind: 'idle',
                    guard: null,
                    sidebearingActive: false
                });
                expect(editor.reportPreviewEditLost).toHaveBeenCalledWith(
                    expect.objectContaining({
                        glyphName: 'A',
                        drawingId: 'L-A'
                    }),
                    'conflict',
                    'debounced-commit',
                    expect.any(Object)
                );
                expect(endLivePreview).toHaveBeenCalledWith({
                    discardPending: true
                });

                // A subsequent arrow-key commit must not be wedged.
                editor.previewEditConflicts = () => false;
                editor._keyboardPreviewCommitState = {
                    kind: 'pending',
                    commit: { preMoveDesc: 'Node 2' },
                    guard: null,
                    sidebearingActive: false,
                    refreshAfterCommit: false
                };
                await editor.commitPendingKeyboardPreviewCommit();

                expect(editor.writeKeyboardPreviewCommit).toHaveBeenCalledTimes(
                    1
                );
                expect(editor.keyboardPreviewCommitState.kind).toBe('idle');
            } finally {
                window.windowSync = prevWindowSync;
            }
        });

        test('synchronous ReadOnlyFontError throw clears committing state and does not wedge subsequent commits', async () => {
            const endLivePreview = jest.fn();
            const prevWindowSync = window.windowSync;
            window.windowSync = { endLivePreview };
            try {
                const readOnlyErr = new ReadOnlyFontError(
                    'viewer role',
                    'arrow-key edit'
                );
                const editor = makeFakeOutlineEditorForKeyboardCommit({
                    writeKeyboardPreviewCommit: jest.fn(() => {
                        throw readOnlyErr;
                    })
                });

                await expect(
                    editor.commitPendingKeyboardPreviewCommit()
                ).resolves.toBeUndefined();

                expect(editor.keyboardPreviewCommitState).toEqual({
                    kind: 'idle',
                    guard: null,
                    sidebearingActive: false
                });
                expect(endLivePreview).toHaveBeenCalledWith({
                    discardPending: true
                });

                // Next commit succeeds after write access is restored.
                editor.writeKeyboardPreviewCommit = jest.fn();
                editor._keyboardPreviewCommitState = {
                    kind: 'pending',
                    commit: { preMoveDesc: 'Node 3' },
                    guard: null,
                    sidebearingActive: false,
                    refreshAfterCommit: false
                };
                await editor.commitPendingKeyboardPreviewCommit();

                expect(editor.writeKeyboardPreviewCommit).toHaveBeenCalledTimes(
                    1
                );
                expect(editor.keyboardPreviewCommitState.kind).toBe('idle');
            } finally {
                window.windowSync = prevWindowSync;
            }
        });
    });

    describe('SY-2: Non-waking _announceLoadedDocuments and _noteHistoryReplayDocument', () => {
        test('initFromJson keeps live glyph Y.Doc count bounded after microtasks settle with zero spurious wakes', async () => {
            const glyphCount = PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS + 40;
            const names = Array.from(
                { length: glyphCount },
                (_, i) => `g${String(i).padStart(3, '0')}`
            );
            const engine = new PatchSyncEngine('win-sy2-init');
            try {
                engine.initFromJson(makeFontJson(names));
                expect(engine._liveGlyphLruOrder.size).toBeLessThanOrEqual(
                    PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
                );
                expect(
                    engine._glyphShards.size - engine._liveGlyphLruOrder.size
                ).toBeGreaterThanOrEqual(40);

                const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
                // Flush the microtask queued by `_noteDocumentLoaded`.
                await Promise.resolve();
                await Promise.resolve();

                expect(wakeSpy).not.toHaveBeenCalled();
                expect(engine._liveGlyphLruOrder.size).toBeLessThanOrEqual(
                    PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
                );
                wakeSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });

        test('applySnapshotBytes + materializeSnapshotFont keeps live glyph Y.Doc count bounded after microtasks settle', async () => {
            const glyphCount = PatchSyncEngine.MAX_LIVE_GLYPH_DOCS + 25;
            const names = Array.from(
                { length: glyphCount },
                (_, i) => `s${String(i).padStart(3, '0')}`
            );
            const source = new PatchSyncEngine('win-sy2-src');
            const target = new PatchSyncEngine('win-sy2-dst');
            try {
                source.initFromJson(makeFontJson(names));
                const shards = source.encodeDocumentSet();

                target.applySnapshotBytes(shards);
                target.materializeSnapshotFont();
                expect(target._liveGlyphLruOrder.size).toBeLessThanOrEqual(
                    PatchSyncEngine.MAX_LIVE_GLYPH_DOCS
                );

                const wakeSpy = jest.spyOn(target, '_wakeGlyphDoc');
                await Promise.resolve();
                await Promise.resolve();

                expect(wakeSpy).not.toHaveBeenCalled();
                expect(target._liveGlyphLruOrder.size).toBeLessThanOrEqual(
                    PatchSyncEngine.MAX_LIVE_GLYPH_DOCS
                );
                wakeSpy.mockRestore();
            } finally {
                source.destroy();
                target.destroy();
            }
        });

        test('_noteHistoryReplayDocument checks residency without waking a dormant glyph shard', () => {
            const glyphCount = PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS + 5;
            const names = Array.from(
                { length: glyphCount },
                (_, i) => `r${String(i).padStart(3, '0')}`
            );
            const engine = new PatchSyncEngine('win-sy2-replay');
            try {
                engine.initFromJson(makeFontJson(names));
                const dormantGlyphId = [...engine._glyphShards.entries()].find(
                    ([, shard]) => shard.kind === 'dormant'
                )?.[0];
                expect(dormantGlyphId).toBeTruthy();

                const baselines = new Set();
                engine._historyReplaySession = {
                    kind: 'replaying',
                    baselines
                };
                const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
                const added = engine._noteHistoryReplayDocument(
                    `glyph:${dormantGlyphId}`
                );

                expect(added).toBe(true);
                expect(baselines.has(`glyph:${dormantGlyphId}`)).toBe(true);
                expect(wakeSpy).not.toHaveBeenCalled();
                expect(engine.getGlyphShardState(dormantGlyphId)?.kind).toBe(
                    'dormant'
                );
                wakeSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-3: HeldDocumentDeltas.prepend and multi-document history take-back retention', () => {
        test('HeldDocumentDeltas.prepend places older packets ahead of existing queued packets', () => {
            const held = new HeldDocumentDeltas();
            held.hold('glyph:g1', 'P3');
            held.hold('glyph:g1', 'P4');
            held.prepend('glyph:g1', ['P1', 'P2']);

            expect(held.take('glyph:g1')).toEqual(['P1', 'P2', 'P3', 'P4']);
        });

        test('WindowSync._replayRefusedLinkedPackets prepends refused packets ahead of newer held deltas when document was unloaded', () => {
            const engine = new PatchSyncEngine('win-sy3a');
            const ws = new WindowSync(engine, 'test-channel-sy3a');
            try {
                engine.initFromJson(makeFontJson(['A', 'B']));
                const docId = engine.glyphDocumentIdForName('B');
                // Unload B so documentInstanceOf returns null.
                engine._teardownGlyphShard(docId.slice('glyph:'.length));

                const p1 = {
                    documentId: docId,
                    update: new Uint8Array([1])
                };
                const p2 = {
                    documentId: docId,
                    update: new Uint8Array([2])
                };
                const p3 = {
                    documentId: docId,
                    update: new Uint8Array([3])
                };

                ws._refusedWhileReadOnly.set(docId, [p1, p2]);
                ws._heldUntilLoaded.hold(docId, p3);

                ws._replayRefusedLinkedPackets(docId);

                expect(ws._refusedWhileReadOnly.has(docId)).toBe(false);
                expect(ws._heldUntilLoaded.take(docId)).toEqual([p1, p2, p3]);
            } finally {
                ws.destroy();
                engine.destroy();
            }
        });

        test('WindowSync._applyHistoryTakeBacks keeps multi-doc take-back armed until held sibling shards drain', () => {
            window.__collabTrace = { enabled: true, entries: [] };

            const engine = new PatchSyncEngine('win-sy3b');
            const ws = new WindowSync(engine, 'test-channel-sy3b');
            try {
                engine.initFromJson(makeFontJson(['A', 'B']));
                const glyphBDocId = engine.glyphDocumentIdForName('B');
                const takeBack = {
                    historyAction: 'undo',
                    targetHistoryItemId: 'item-1',
                    entryHistoryItemId: 'undo-1',
                    windowId: 'win-author'
                };

                // First call removes the font-core entry while glyph:B is still held.
                // Second call (after glyph:B drains) removes glyph:B's entry.
                const takeBackSpy = jest
                    .spyOn(engine, 'takeBackHistoryEntry')
                    .mockReturnValueOnce(true)
                    .mockReturnValueOnce(true);

                ws._heldUntilLoaded.hold(glyphBDocId, {
                    documentId: glyphBDocId,
                    update: new Uint8Array([0, 0])
                });
                ws._receiveHistoryTakeBack(takeBack);

                expect(takeBackSpy).toHaveBeenCalledTimes(1);
                // Must remain pending while glyph:B is still held.
                expect(ws._pendingHistoryTakeBacks).toEqual([takeBack]);

                // Drain held packet and apply take-backs again.
                ws._heldUntilLoaded.take(glyphBDocId);
                ws._applyHistoryTakeBacks();

                expect(takeBackSpy).toHaveBeenCalledTimes(2);
                expect(ws._pendingHistoryTakeBacks).toHaveLength(0);

                const traces = window.__collabTrace.entries;
                expect(
                    traces.filter((t) => t.kind === 'history-entry-taken-back')
                ).toHaveLength(2);
                expect(
                    traces.filter(
                        (t) => t.kind === 'history-take-back-unmatched'
                    )
                ).toHaveLength(0);
                takeBackSpy.mockRestore();
            } finally {
                ws.destroy();
                engine.destroy();
            }
        });
    });

    describe('SY-4: CascadePreviewGate state machine', () => {
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test('arms, coalesces dirty events, releases with latest event, and cancels timer', () => {
            const gate = new CascadePreviewGate();
            const onTimeout = jest.fn();

            expect(gate.state).toEqual({ kind: 'idle' });
            expect(gate.isPending).toBe(false);
            expect(gate.markDirty({ id: 0 })).toBe(false);

            gate.arm(150, onTimeout);
            expect(gate.isPending).toBe(true);
            expect(gate.isDirty).toBe(false);

            expect(gate.markDirty({ id: 1 })).toBe(true);
            expect(gate.markDirty({ id: 2 })).toBe(true);
            expect(gate.isDirty).toBe(true);

            const released = gate.release();
            expect(released).toEqual({
                wasDirty: true,
                latestEvent: { id: 2 }
            });
            expect(gate.state).toEqual({ kind: 'idle' });

            jest.advanceTimersByTime(300);
            expect(onTimeout).not.toHaveBeenCalled();
        });

        test('fallback timeout transitions to idle and delivers coalesced event', () => {
            const gate = new CascadePreviewGate();
            const onTimeout = jest.fn();

            gate.arm(150, onTimeout);
            gate.markDirty({ id: 7 });

            jest.advanceTimersByTime(150);

            expect(gate.state).toEqual({ kind: 'idle' });
            expect(onTimeout).toHaveBeenCalledWith({
                wasDirty: true,
                latestEvent: { id: 7 }
            });
        });

        test('reset cancels pending timer and discards dirty state', () => {
            const gate = new CascadePreviewGate();
            const onTimeout = jest.fn();

            gate.arm(150, onTimeout);
            gate.markDirty({ id: 9 });
            gate.reset();

            expect(gate.state).toEqual({ kind: 'idle' });
            expect(gate.isPending).toBe(false);
            expect(gate.isDirty).toBe(false);

            jest.advanceTimersByTime(300);
            expect(onTimeout).not.toHaveBeenCalled();
        });
    });
});
