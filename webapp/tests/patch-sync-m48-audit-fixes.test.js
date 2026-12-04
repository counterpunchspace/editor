/**
 * Cycle 48 sync audit regression tests:
 *  - SY-1: Clear stale `_glyphRevisionsAwaitingFetch` /
 *          `_lateGlyphRevisionsAwaitingFetch` and cancel `_heldGlyphRevisions`
 *          timers on unload, live-socket revision apply, `initFromJson()`, and
 *          `reset()`.
 *  - SY-2: Cache `syncRevision` on dormant `GlyphShardState` in `_parkGlyphDoc`
 *          and use non-waking `_readGlyphSyncRevision` in
 *          `glyphHasCatchUpRevision` (checking `_appliedGlyphRevisions` first)
 *          and `syncFontDepsForGlyphs`.
 *  - SY-3: Explicit `HistoryReplaySessionState` (`idle` | `replaying`) and
 *          unified `GlyphCatchUpGuardState` map in `PatchSyncEngine`.
 *  - SY-4: Explicit `SnapshotSendState` and `MicrotaskFlushQueueState` unions
 *          in `WindowSync`, plus `_stopDocument` draining pending history
 *          take-backs.
 *  - SY-5: Shared `_teardownGlyphShard` and `_withGlyphEvictionSuspended`
 *          helpers in `PatchSyncEngine`.
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';
import {
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY
} from '../js/filesystem-plugins/cloud-document-set';

function makeFontJson(glyphNames = ['A', 'B']) {
    return {
        upm: 1000,
        names: { family_name: { dflt: 'M48Audit' } },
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

function makeEngine(glyphNames = ['A', 'B']) {
    const engine = new PatchSyncEngine();
    engine.initFromJson(makeFontJson(glyphNames));
    return engine;
}

describe('Cycle 48 sync audit fixes (SY-1..SY-5)', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    describe('SY-1: revision awaiting-fetch cleanup & held-revision timer cancellation', () => {
        test('unloading a clean glyph clears awaiting-fetch and late-awaiting-fetch maps', () => {
            const engine = makeEngine(['A', 'B']);
            try {
                const glyphIdB = engine._glyphIdByName.get('B');
                expect(glyphIdB).toBeTruthy();

                engine._glyphRevisionsAwaitingFetch.set(glyphIdB, 'rev-2');
                engine._lateGlyphRevisionsAwaitingFetch.set(glyphIdB, 'rev-1');
                engine._documentsLoadedPendingNotice.add(`glyph:${glyphIdB}`);

                const unloaded = engine.unloadCleanGlyphDocuments(
                    [engine._glyphIdByName.get('A')],
                    { ignorePeers: true }
                );
                expect(unloaded).toContain(glyphIdB);
                expect(engine._glyphRevisionsAwaitingFetch.has(glyphIdB)).toBe(
                    false
                );
                expect(
                    engine._lateGlyphRevisionsAwaitingFetch.has(glyphIdB)
                ).toBe(false);
                expect(
                    engine._documentsLoadedPendingNotice.has(
                        `glyph:${glyphIdB}`
                    )
                ).toBe(false);
            } finally {
                engine.destroy();
            }
        });

        test('_recordAppliedGlyphRevision clears matching late-awaiting-fetch revision', () => {
            const engine = makeEngine(['A']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const docIdA = `glyph:${glyphIdA}`;
                engine._lateGlyphRevisionsAwaitingFetch.set(
                    glyphIdA,
                    'rev-late'
                );
                expect(engine.glyphHasCatchUpRevision(docIdA, 'rev-late')).toBe(
                    false
                );

                engine._recordAppliedGlyphRevision(glyphIdA, 'rev-late');
                expect(
                    engine._lateGlyphRevisionsAwaitingFetch.has(glyphIdA)
                ).toBe(false);
                expect(engine.glyphHasCatchUpRevision(docIdA, 'rev-late')).toBe(
                    true
                );
            } finally {
                engine.destroy();
            }
        });

        test('initFromJson and reset clear awaiting-fetch maps and cancel held revision timers', () => {
            jest.useFakeTimers();
            const engine = makeEngine(['A', 'B']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                engine._glyphRevisionsAwaitingFetch.set(glyphIdA, 'rev-1');
                engine._lateGlyphRevisionsAwaitingFetch.set(glyphIdA, 'rev-0');
                // Enqueue part 1 of a 2-glyph commit so a hold timer is armed.
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: glyphIdA, revision: 'win1:1/1-2' }],
                    { initial: false }
                );
                expect(engine._heldGlyphRevisions.size).toBe(1);

                engine.initFromJson(makeFontJson(['A']));
                expect(engine._glyphRevisionsAwaitingFetch.size).toBe(0);
                expect(engine._lateGlyphRevisionsAwaitingFetch.size).toBe(0);
                expect(engine._heldGlyphRevisions.size).toBe(0);

                // Advancing timers must not replay the cancelled commit hold.
                jest.advanceTimersByTime(5000);
                expect(engine._glyphRevisionFeed.size).toBe(0);

                // Repeat check for reset().
                const nextIdA = engine._glyphIdByName.get('A');
                engine._glyphRevisionsAwaitingFetch.set(nextIdA, 'rev-9');
                engine._lateGlyphRevisionsAwaitingFetch.set(nextIdA, 'rev-8');
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: nextIdA, revision: 'win2:1/1-2' }],
                    { initial: false }
                );
                expect(engine._heldGlyphRevisions.size).toBe(1);

                engine.reset();
                expect(engine._glyphRevisionsAwaitingFetch.size).toBe(0);
                expect(engine._lateGlyphRevisionsAwaitingFetch.size).toBe(0);
                expect(engine._heldGlyphRevisions.size).toBe(0);
                jest.advanceTimersByTime(5000);
                expect(engine._glyphRevisionFeed.size).toBe(0);
            } finally {
                engine.destroy();
            }
        });

        test('newer feed revision already present in glyph Y.Doc clears superseded awaiting-fetch entry unless late revision is pending', () => {
            const engine = makeEngine(['A']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const docA = engine._wakeGlyphDoc(glyphIdA);

                // 1. Linked window sees R1 in the revision feed before catch-up arrives.
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: glyphIdA, revision: 'collab:1' }],
                    { initial: false, hold: false }
                );
                expect(engine._glyphRevisionsAwaitingFetch.get(glyphIdA)).toBe(
                    'collab:1'
                );

                // 2. Relayed catch-up advances the glyph Y.Doc straight to R2.
                docA.transact(() => {
                    docA.getMap(GLYPH_SYNC_MAP_KEY).set(
                        GLYPH_SYNC_REVISION_KEY,
                        'collab:2'
                    );
                }, 'system-remote');
                engine._recordAppliedGlyphRevision(glyphIdA, 'collab:2');
                // R1 is still pinned because liveToken is R2 !== R1.
                expect(engine._glyphRevisionsAwaitingFetch.get(glyphIdA)).toBe(
                    'collab:1'
                );

                // 3. When R2 arrives in the revision feed and is already in the doc,
                //    the superseded R1 entry is cleared.
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: glyphIdA, revision: 'collab:2' }],
                    { initial: false, hold: false }
                );
                expect(engine._glyphRevisionsAwaitingFetch.has(glyphIdA)).toBe(
                    false
                );

                // 4. If a late older revision is still pending fetch, a newer feed
                //    revision must NOT clear awaiting-fetch prematurely.
                engine._lateGlyphRevisionsAwaitingFetch.set(
                    glyphIdA,
                    'collab:0'
                );
                docA.transact(() => {
                    docA.getMap(GLYPH_SYNC_MAP_KEY).set(
                        GLYPH_SYNC_REVISION_KEY,
                        'collab:3'
                    );
                }, 'system-remote');
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: glyphIdA, revision: 'collab:3' }],
                    { initial: false, hold: false }
                );
                expect(engine._glyphRevisionsAwaitingFetch.get(glyphIdA)).toBe(
                    'collab:3'
                );
            } finally {
                engine.destroy();
            }
        });

        test('linked-window glyph-revisions relay updates feed without populating awaiting-fetch maps on LWW-losing revisions', () => {
            const engine = makeEngine(['A']);
            const ws = new WindowSync(engine, 'test-m48-linked-rev-relay');
            const prevWindowRole = window.windowRole;
            window.windowRole = {
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const docA = engine._wakeGlyphDoc(glyphIdA);
                // Main's own revision won LWW in the glyph Y.Doc.
                docA.transact(() => {
                    docA.getMap(GLYPH_SYNC_MAP_KEY).set(
                        GLYPH_SYNC_REVISION_KEY,
                        'main:41/39-41'
                    );
                }, 'system-remote');

                const observed = [];
                const unsub = engine.onGlyphRevisionFeed((ids) => {
                    observed.push(...ids);
                });
                // Linked window receives Main's relayed glyph-revisions with LWW-losing revision.
                ws._handleMessage({
                    type: 'glyph-revisions',
                    windowId: 'main-window',
                    sessionId: ws._sessionId,
                    revisions: [
                        { glyphId: glyphIdA, revision: 'collab:21/19-21' }
                    ]
                });
                unsub();

                expect(engine.getGlyphRevisionToken(glyphIdA)).toBe(
                    'collab:21/19-21'
                );
                expect(observed).toContain(glyphIdA);
                expect(engine._glyphRevisionsAwaitingFetch.size).toBe(0);
                expect(engine._lateGlyphRevisionsAwaitingFetch.size).toBe(0);

                // Main window default (`trackAwaitingFetch: true`) still tracks it.
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: glyphIdA, revision: 'collab:22/22-24' }],
                    { initial: false, hold: false }
                );
                expect(engine._glyphRevisionsAwaitingFetch.get(glyphIdA)).toBe(
                    'collab:22/22-24'
                );
            } finally {
                window.windowRole = prevWindowRole;
                ws.destroy();
                engine.destroy();
            }
        });

        test('tombstoned + empty glyph clears awaiting-fetch on revision feed, while tombstoned + non-empty retains it', () => {
            const engine = makeEngine(['A', 'B']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const glyphIdB = engine._glyphIdByName.get('B');
                // Mark both A and B as deleted (tombstoned) in fontJson catalog.
                engine._fontJson.glyphCatalog = {
                    [glyphIdA]: { name: 'A', deleted: true },
                    [glyphIdB]: { name: 'B', deleted: true }
                };

                // Empty A's glyph map (simulating local deletion on M) via _removeGlyphDoc.
                engine._glyphRevisionsAwaitingFetch.set(glyphIdA, 'old:1');
                engine._removeGlyphDoc('A');
                expect(engine._glyphRevisionsAwaitingFetch.has(glyphIdA)).toBe(
                    false
                );

                // Collaborator's offline edit revision arrives for tombstoned + empty A:
                // catch-up skips it as 'deleted', so awaiting-fetch must stay empty.
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: glyphIdA, revision: 'o2-offline:1' }],
                    { initial: false, hold: false }
                );
                expect(engine._glyphRevisionsAwaitingFetch.has(glyphIdA)).toBe(
                    false
                );

                // Tombstoned B still holds a non-empty resident shard: catch-up must
                // still fetch the deletion so the compile worker drops it too.
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: glyphIdB, revision: 'collab-del:2' }],
                    { initial: false, hold: false }
                );
                expect(engine._glyphRevisionsAwaitingFetch.get(glyphIdB)).toBe(
                    'collab-del:2'
                );
            } finally {
                engine.destroy();
            }
        });

        test('noteGlyphRevisionFetched(..., { applied: false }) clears awaiting-fetch without poisoning _appliedGlyphRevisions before resurrection', () => {
            const engine = makeEngine(['A']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const docIdA = `glyph:${glyphIdA}`;
                engine._glyphRevisionsAwaitingFetch.set(
                    glyphIdA,
                    'resurrect:60'
                );
                engine._lateGlyphRevisionsAwaitingFetch.set(
                    glyphIdA,
                    'resurrect:59'
                );

                // Skipped as 'deleted' before catalog gen 2 clears tombstone:
                // must clear awaiting-fetch WITHOUT marking 'resurrect:60' applied.
                engine.noteGlyphRevisionFetched(glyphIdA, 'resurrect:60', {
                    applied: false
                });
                expect(engine._glyphRevisionsAwaitingFetch.has(glyphIdA)).toBe(
                    false
                );
                expect(
                    engine._lateGlyphRevisionsAwaitingFetch.has(glyphIdA)
                ).toBe(false);
                expect(
                    engine.glyphHasCatchUpRevision(docIdA, 'resurrect:60')
                ).toBe(false);

                // Default (`applied: true`) still records in _appliedGlyphRevisions.
                engine.noteGlyphRevisionFetched(glyphIdA, 'resurrect:60');
                expect(
                    engine.glyphHasCatchUpRevision(docIdA, 'resurrect:60')
                ).toBe(true);
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-2: non-waking dormant syncRevision checks', () => {
        test('_parkGlyphDoc caches syncRevision and glyphHasCatchUpRevision checks it without waking', () => {
            const engine = makeEngine(['A', 'B']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const docIdA = `glyph:${glyphIdA}`;
                const docA = engine._wakeGlyphDoc(glyphIdA);
                docA.transact(() => {
                    docA.getMap(GLYPH_SYNC_MAP_KEY).set(
                        GLYPH_SYNC_REVISION_KEY,
                        'rev-42'
                    );
                }, 'system-remote');

                expect(engine._parkGlyphDoc(glyphIdA)).toBe(true);
                const shard = engine.getGlyphShardState(glyphIdA);
                expect(shard?.kind).toBe('dormant');
                expect(shard?.syncRevision).toBe('rev-42');

                const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
                expect(engine.glyphHasCatchUpRevision(docIdA, 'rev-42')).toBe(
                    true
                );
                expect(engine.glyphHasCatchUpRevision(docIdA, 'rev-99')).toBe(
                    false
                );
                expect(wakeSpy).not.toHaveBeenCalled();
                expect(engine.getGlyphShardState(glyphIdA)?.kind).toBe(
                    'dormant'
                );
                wakeSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });

        test('glyphHasCatchUpRevision checks _appliedGlyphRevisions before waking unknown dormant shard', () => {
            const engine = makeEngine(['A']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const docIdA = `glyph:${glyphIdA}`;
                expect(engine._parkGlyphDoc(glyphIdA)).toBe(true);
                // Simulate a dormant shard created without cached syncRevision.
                const shard = engine.getGlyphShardState(glyphIdA);
                delete shard.syncRevision;

                engine._recordAppliedGlyphRevision(glyphIdA, 'rev-applied');
                const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
                expect(
                    engine.glyphHasCatchUpRevision(docIdA, 'rev-applied')
                ).toBe(true);
                expect(wakeSpy).not.toHaveBeenCalled();
                expect(engine.getGlyphShardState(glyphIdA)?.kind).toBe(
                    'dormant'
                );
                wakeSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });

        test('syncFontDepsFromFontJson reads cached syncRevision without waking dormant shard', () => {
            const engine = makeEngine(['A', 'B']);
            try {
                const glyphIdA = engine._glyphIdByName.get('A');
                const docA = engine._wakeGlyphDoc(glyphIdA);
                docA.transact(() => {
                    docA.getMap(GLYPH_SYNC_MAP_KEY).set(
                        GLYPH_SYNC_REVISION_KEY,
                        'rev-deps-7'
                    );
                }, 'system-remote');
                expect(engine._parkGlyphDoc(glyphIdA)).toBe(true);

                const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
                engine.syncFontDepsFromFontJson(engine.getFontJsonSnapshot(), [
                    'A'
                ]);
                expect(wakeSpy).not.toHaveBeenCalled();
                expect(engine.getGlyphShardState(glyphIdA)?.kind).toBe(
                    'dormant'
                );
                wakeSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-3: explicit HistoryReplaySessionState & GlyphCatchUpGuardState', () => {
        test('historyReplaySessionState and transactionState are exposed read-only and return to idle', () => {
            const engine = makeEngine(['A']);
            try {
                expect(engine.transactionState.kind).toBe('idle');
                expect(engine.historyReplaySessionState.kind).toBe('idle');

                engine.recordChange(
                    'set',
                    ['glyphs', 'A', 'layers', 'L-A', 'width'],
                    600,
                    700
                );
                expect(engine.transactionState.kind).toBe('idle');
                expect(engine.historyReplaySessionState.kind).toBe('idle');

                engine.undo();
                expect(engine.historyReplaySessionState.kind).toBe('idle');
                engine.redo();
                expect(engine.historyReplaySessionState.kind).toBe('idle');
            } finally {
                engine.destroy();
            }
        });

        test('unified GlyphCatchUpGuardState transitions cleanly across in-flight and pending', () => {
            const engine = makeEngine(['A']);
            try {
                const docId = 'glyph:g1';
                expect(engine.hasGlyphCatchUp(docId)).toBe(false);
                expect(engine.getGlyphCatchUpGuardState(docId)).toBeUndefined();
                expect(engine.glyphCatchUpGuardCount).toBe(0);

                engine.noteGlyphCatchUpInFlight(docId, true);
                expect(engine.getGlyphCatchUpGuardState(docId)).toEqual({
                    kind: 'in-flight'
                });
                expect(engine.hasGlyphCatchUp(docId)).toBe(true);
                expect(engine.glyphCatchUpGuardCount).toBe(1);

                engine.noteGlyphCatchUpPending(docId, true);
                expect(engine.getGlyphCatchUpGuardState(docId)).toEqual({
                    kind: 'in-flight-and-pending'
                });

                engine.noteGlyphCatchUpInFlight(docId, false);
                expect(engine.getGlyphCatchUpGuardState(docId)).toEqual({
                    kind: 'pending'
                });
                expect(engine.hasGlyphCatchUp(docId)).toBe(true);

                engine.noteGlyphCatchUpPending(docId, false);
                expect(engine.getGlyphCatchUpGuardState(docId)).toBeUndefined();
                expect(engine.hasGlyphCatchUp(docId)).toBe(false);
                expect(engine.glyphCatchUpGuardCount).toBe(0);

                engine.noteGlyphCatchUpPending(docId, true);
                engine.clearGlyphCatchUps();
                expect(engine.glyphCatchUpGuardCount).toBe(0);
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-4: WindowSync explicit snapshot-send & flush states + _stopDocument take-back drain', () => {
        test('snapshotSendState transitions idle -> sending -> idle across serialized sends', async () => {
            const engine = makeEngine(['A']);
            const ws = new WindowSync(engine, 'test-m48-channel');
            let releaseFirst;
            const firstGate = new Promise((resolve) => {
                releaseFirst = resolve;
            });
            const emitSpy = jest
                .spyOn(ws, '_emitFullStateSnapshot')
                .mockImplementationOnce(() => firstGate)
                .mockImplementationOnce(() => Promise.resolve());
            try {
                expect(ws.snapshotSendState.kind).toBe('idle');
                const p1 = ws.sendFullStateSnapshot();
                expect(ws.snapshotSendState.kind).toBe('sending');

                const p2 = ws.sendFullStateSnapshot();
                expect(ws.snapshotSendState.kind).toBe('sending');

                releaseFirst();
                await Promise.all([p1, p2]);
                // Allow trailing `.then` microtask to transition to idle.
                await Promise.resolve();
                expect(ws.snapshotSendState.kind).toBe('idle');
                expect(emitSpy).toHaveBeenCalledTimes(2);
            } finally {
                emitSpy.mockRestore();
                ws.destroy();
                engine.destroy();
            }
        });

        test('outboundFlushState and inboundFlushState expose explicit unions and compatibility projections', () => {
            const engine = makeEngine(['A']);
            const ws = new WindowSync(engine, 'test-m48-flush');
            try {
                expect(ws.outboundFlushState).toEqual({
                    kind: 'idle',
                    queue: []
                });
                expect(ws.inboundFlushState).toEqual({
                    kind: 'idle',
                    queue: []
                });

                ws._outboundFlush = {
                    kind: 'scheduled',
                    queue: [
                        { update: new Uint8Array([1]), documentId: 'font-core' }
                    ]
                };
                expect(ws.outboundFlushState.kind).toBe('scheduled');
                expect(ws.outboundFlushState.queue).toHaveLength(1);

                ws._inboundFlush = {
                    kind: 'scheduled',
                    queue: [
                        {
                            type: 'yjs-update',
                            updates: [],
                            windowId: 'other',
                            sessionId: 's1'
                        }
                    ]
                };
                expect(ws.inboundFlushState.kind).toBe('scheduled');
                expect(ws.inboundFlushState.queue).toHaveLength(1);
            } finally {
                ws.destroy();
                engine.destroy();
            }
        });

        test('_stopDocument drains _pendingHistoryTakeBacks so take-backs do not strand', () => {
            const engine = makeEngine(['A']);
            const ws = new WindowSync(engine, 'test-m48-stop-doc');
            try {
                const docId = `glyph:${engine._glyphIdByName.get('A')}`;
                ws._refusedWhileReadOnly.set(docId, [
                    { update: new Uint8Array([1]), documentId: docId }
                ]);
                ws._receiveHistoryTakeBack({
                    historyAction: 'undo',
                    targetHistoryItemId: 'missing-item',
                    entryHistoryItemId: null,
                    windowId: 'linked-1'
                });
                // Kept pending while a refused packet is still queued.
                expect(ws._pendingHistoryTakeBacks).toHaveLength(1);

                ws._stopDocument(docId, new Error('broken doc'));
                expect(ws._refusedWhileReadOnly.size).toBe(0);
                expect(ws._pendingHistoryTakeBacks).toHaveLength(0);
            } finally {
                ws.destroy();
                engine.destroy();
            }
        });
    });

    describe('SY-5: shared _teardownGlyphShard and _withGlyphEvictionSuspended', () => {
        test('_rollbackCreatedGlyphDoc clears byte-size and awaiting-fetch state via _teardownGlyphShard', () => {
            const engine = makeEngine(['A', 'B']);
            try {
                const glyphIdB = engine._glyphIdByName.get('B');
                const docIdB = `glyph:${glyphIdB}`;
                engine._lastEncodedShardBytes.set(docIdB, 123);
                engine._glyphRevisionsAwaitingFetch.set(glyphIdB, 'rev-1');
                engine._lateGlyphRevisionsAwaitingFetch.set(glyphIdB, 'rev-0');

                engine._rollbackCreatedGlyphDoc(glyphIdB, 'B');
                expect(engine.getGlyphShardState(glyphIdB)).toBeUndefined();
                expect(engine._lastEncodedShardBytes.has(docIdB)).toBe(false);
                expect(engine._glyphRevisionsAwaitingFetch.has(glyphIdB)).toBe(
                    false
                );
                expect(
                    engine._lateGlyphRevisionsAwaitingFetch.has(glyphIdB)
                ).toBe(false);
            } finally {
                engine.destroy();
            }
        });

        test('_withGlyphEvictionSuspended nests and evicts only when outermost depth exits', () => {
            const names = Array.from({ length: 70 }, (_, i) => `g${i}`);
            const engine = makeEngine(names);
            try {
                const evictSpy = jest.spyOn(engine, '_evictIdleLiveGlyphDocs');
                const result = engine._withGlyphEvictionSuspended(() => {
                    expect(engine._glyphEvictionSuspendDepth).toBe(1);
                    return engine._withGlyphEvictionSuspended(() => {
                        expect(engine._glyphEvictionSuspendDepth).toBe(2);
                        return 'ok';
                    });
                });
                expect(result).toBe('ok');
                expect(engine._glyphEvictionSuspendDepth).toBe(0);
                expect(evictSpy).toHaveBeenCalledTimes(1);
                evictSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });
    });
});
