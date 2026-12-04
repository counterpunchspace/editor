/**
 * Cycle 46 sync audit regression tests:
 *  - SY-1: Unified `_glyphShards` discriminated union + bounded `_liveGlyphLruOrder`;
 *          dormant glyphs survive failed `_applyGlyphSnapshot` without rollback destruction;
 *          no-op `_applyDocumentCheckpoint` skips rebuild on dormant modeled glyphs;
 *          checkpointSha256 & residency tokens survive park/wake.
 *  - SY-2: LinkedLivePreviewReceiver decouples drain-loop ownership (`idle-draining` + `drainToken`)
 *          from revertable preview payload so `revert()` never permits concurrent `drain()` loops.
 *  - FG-2: WindowSync MissingGlyphHydrationState (`idle` | `scheduled` | `in-flight` | `retry-waiting`)
 *          with bounded exponential backoff and `online` / main-reconnect wake.
 *  - SY-3: WindowSync `_glyphNameForId` / `_glyphIdForName` cache catalog index by `fontJson` identity.
 *  - SY-5: FontManager removes dead drag flags, uses `clearWorkerBrokenDocuments()` + shared empty maps;
 *          GlyphOverview uses explicit `fontModelSyncScheduleState` and `highlightScrollSyncState` unions.
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { LinkedLivePreviewReceiver } from '../js/linked-live-preview';
import { WindowSync } from '../js/window-sync';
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
        const name = `g${i}`;
        glyphs.push({
            name,
            category: 'Base',
            codepoints: [0x61 + (i % 26)],
            exported: true,
            layers: [
                {
                    id: `L-${name}`,
                    width: 600 + i,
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
        names: { family_name: { dflt: 'M46Audit' } },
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
        glyphOrder: glyphs.map((g) => g.name),
        glyphs
    };
}

describe('Cycle 46 sync audit fixes', () => {
    describe('SY-1: Unified _glyphShards discriminated union & dormant glyph safety', () => {
        test('failed _applyGlyphSnapshot on a dormant glyph does not destroy or roll back the shard', () => {
            const engine = new PatchSyncEngine();
            try {
                const fontJson = makeFontWithGlyphs(24);
                engine.initFromJson(fontJson);

                // Find a glyph that was parked into dormant state by INITIAL_LIVE_GLYPH_DOCS (16).
                const dormantGlyphId = [...engine._glyphShards.entries()].find(
                    ([, shard]) => shard.kind === 'dormant'
                )?.[0];
                expect(dormantGlyphId).toBeTruthy();
                const dormantGlyphName = engine.glyphNameForId(dormantGlyphId);
                expect(dormantGlyphName).toBeTruthy();
                expect(engine.getGlyphShardState(dormantGlyphId)?.kind).toBe(
                    'dormant'
                );

                const tokenBefore = engine.getDocumentResidencyToken(
                    `glyph:${dormantGlyphId}`
                );
                expect(tokenBefore).toBeTruthy();

                // Attempt a malformed snapshot update (missing category) on the dormant glyph.
                expect(() => {
                    engine._applyGlyphSnapshot(dormantGlyphName, {
                        id: dormantGlyphId,
                        name: dormantGlyphName,
                        category: ''
                    });
                }).toThrow(/has no category/);

                // The pre-existing glyph shard, residency token, and name index must remain intact.
                expect(
                    engine.hasDocumentInstance(`glyph:${dormantGlyphId}`)
                ).toBe(true);
                expect(engine.getGlyphShardState(dormantGlyphId)?.kind).toBe(
                    'live'
                );
                expect(
                    engine.getDocumentResidencyToken(`glyph:${dormantGlyphId}`)
                ).toBe(tokenBefore);
                expect(engine.glyphNameForId(dormantGlyphId)).toBe(
                    dormantGlyphName
                );
            } finally {
                engine.destroy();
            }
        });

        test('no-op _applyDocumentCheckpoint on an already-modeled dormant glyph skips rebuild', () => {
            const engine = new PatchSyncEngine();
            try {
                const fontJson = makeFontWithGlyphs(24);
                engine.initFromJson(fontJson);

                const dormantGlyphId = [...engine._glyphShards.entries()].find(
                    ([, shard]) => shard.kind === 'dormant'
                )?.[0];
                expect(dormantGlyphId).toBeTruthy();
                const docId = `glyph:${dormantGlyphId}`;
                const existingState = engine.encodeDocumentState(docId);
                expect(engine.getGlyphShardState(dormantGlyphId)?.kind).toBe(
                    'dormant'
                );

                let afterSyncCalls = 0;
                engine.onAfterSync(() => {
                    afterSyncCalls += 1;
                });

                const result = engine._applyDocumentCheckpoint(
                    docId,
                    existingState,
                    { skipRebuildIfUnchanged: true }
                );
                expect(result.didChange).toBe(false);
                expect(afterSyncCalls).toBe(0);
            } finally {
                engine.destroy();
            }
        });

        test('checkpointSha256 and residency token survive park -> wake transitions in _glyphShards', () => {
            const engine = new PatchSyncEngine();
            try {
                const fontJson = makeFontWithGlyphs(4);
                engine.initFromJson(fontJson);
                const glyphId = engine
                    .glyphDocumentIdForName('g0')
                    .slice('glyph:'.length);
                const docId = `glyph:${glyphId}`;
                const sha = 'a'.repeat(64);
                const stateBytes = engine.encodeDocumentState(docId);

                engine.applyDocumentSetState([
                    {
                        documentId: docId,
                        bytes: stateBytes,
                        checkpointSha256: sha
                    }
                ]);
                expect(engine.documentCheckpointSha256(docId)).toBe(sha);
                const tokenBefore = engine.getDocumentResidencyToken(docId);

                // Park to dormant -> checkpoint stays readable without waking.
                expect(engine._parkGlyphDoc(glyphId)).toBe(true);
                expect(engine.getGlyphShardState(glyphId)?.kind).toBe(
                    'dormant'
                );
                expect(engine.documentCheckpointSha256(docId)).toBe(sha);
                expect(engine.getGlyphShardState(glyphId)?.kind).toBe(
                    'dormant'
                );
                expect(engine.getDocumentResidencyToken(docId)).toBe(
                    tokenBefore
                );

                // Wake back to live -> checkpoint and token still match.
                expect(engine._wakeGlyphDoc(glyphId)).toBeTruthy();
                expect(engine.getGlyphShardState(glyphId)?.kind).toBe('live');
                expect(engine.documentCheckpointSha256(docId)).toBe(sha);
                expect(engine.getDocumentResidencyToken(docId)).toBe(
                    tokenBefore
                );
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-2: LinkedLivePreviewReceiver single-drain invariant across revert()', () => {
        test('revert() during in-flight stageOverlay prevents overlapping drain() loops', async () => {
            const resolvers = [];
            let inFlightCount = 0;
            let maxConcurrentStages = 0;
            const stagedGlyphs = [];
            const host = {
                isBusyLocally: () => false,
                applyModelDrawings: jest.fn(),
                revertModelDrawings: jest.fn(),
                stageOverlay: jest.fn((records) => {
                    inFlightCount += 1;
                    maxConcurrentStages = Math.max(
                        maxConcurrentStages,
                        inFlightCount
                    );
                    stagedGlyphs.push(records.map((r) => r.glyphName));
                    return new Promise((resolve) => {
                        resolvers.push(() => {
                            inFlightCount -= 1;
                            resolve(true);
                        });
                    });
                }),
                requestCompile: jest.fn(),
                repaint: jest.fn(),
                clearOverlay: jest.fn(),
                recompile: jest.fn()
            };

            const receiver = new LinkedLivePreviewReceiver(host);
            const makePayload = (glyphName) => ({
                model: [],
                overlay: [
                    {
                        glyphName,
                        layerId: `L-${glyphName}`,
                        layerData: { width: 500, shapes: [] }
                    }
                ],
                compile: { changeSource: 'drag', editType: 'outline' }
            });

            // 1. Start preview 1 -> suspended inside stageOverlay.
            receiver.receive('w1:1', makePayload('a'));
            expect(resolvers).toHaveLength(1);
            expect(receiver.lifecycleState.kind).toBe('active');

            // 2. End preview 1 while stageOverlay is still in flight -> idle-draining.
            receiver.end('w1:1');
            expect(receiver.lifecycleState.kind).toBe('idle-draining');

            // 3. Preview 2 arrives before preview 1's stageOverlay resolves.
            //    Must NOT launch a concurrent stageOverlay / drain loop.
            receiver.receive('w1:2', makePayload('b'));
            expect(resolvers).toHaveLength(1);
            expect(maxConcurrentStages).toBe(1);

            // 4. Resolve preview 1's stageOverlay -> single drain loop clears stranded
            //    overlay and then stages preview 2 sequentially.
            resolvers[0]();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(host.clearOverlay).toHaveBeenCalled();
            expect(resolvers).toHaveLength(2);
            expect(maxConcurrentStages).toBe(1);
            expect(stagedGlyphs).toEqual([['a'], ['b']]);

            // 5. Resolve preview 2's stageOverlay -> compiles preview 2 cleanly.
            resolvers[1]();
            await Promise.resolve();
            await Promise.resolve();
            expect(host.requestCompile).toHaveBeenCalledTimes(1);
            expect(receiver.lifecycleState.kind).toBe('active');
            expect(receiver.lifecycleState.drainToken).toBeNull();

            receiver.destroy();
            expect(receiver.lifecycleState.kind).toBe('destroyed');
        });
    });

    describe('FG-2 & SY-3: WindowSync hydration retry state machine & catalog index cache', () => {
        const originalRole = window.windowRole;
        const originalCloudPlugin = window.cloudPlugin;
        const originalFontManager = window.fontManager;

        afterEach(() => {
            jest.useRealTimers();
            window.windowRole = originalRole;
            window.cloudPlugin = originalCloudPlugin;
            window.fontManager = originalFontManager;
        });

        test('FG-2: bounded exponential backoff on failed hydration and immediate wake on online / reconnect', async () => {
            jest.useFakeTimers();
            window.windowRole = {
                sessionId: 'sess-fg2',
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };
            let loaded = false;
            const ensureSparseHydration = jest.fn(async () => []);
            window.fontManager = undefined;
            window.cloudPlugin = { ensureSparseHydration };

            const bridge = {
                windowId: 'linked-fg2',
                onLocalUpdate: () => {},
                hasResidentGlyphDocument: (docId) =>
                    loaded && docId === 'glyph:id-b',
                hasDocumentInstance: (docId) =>
                    loaded && docId === 'glyph:id-b',
                getFontJsonSnapshot: () => ({
                    glyphOrder: ['a', 'b'],
                    glyphs: [{ name: 'a', id: 'id-a' }],
                    glyphCatalog: {
                        'id-a': { glyphId: 'id-a', name: 'a' },
                        'id-b': { glyphId: 'id-b', name: 'b' }
                    }
                })
            };

            const sync = new WindowSync(bridge, 'test-fg2-retry');
            try {
                expect(sync.missingGlyphHydrationState.kind).toBe('idle');

                // Schedule missing working glyph -> scheduled state.
                sync._scheduleMissingWorkingGlyphHydration(['id-b']);
                expect(sync.missingGlyphHydrationState.kind).toBe('scheduled');

                // Fire initial 200ms debounce -> in-flight -> settles without loading -> retry-waiting (500ms).
                jest.advanceTimersByTime(200);
                expect(sync.missingGlyphHydrationState.kind).toBe('in-flight');
                expect(ensureSparseHydration).toHaveBeenCalledTimes(1);
                await Promise.resolve();
                await Promise.resolve();
                expect(sync.missingGlyphHydrationState.kind).toBe(
                    'retry-waiting'
                );
                expect(sync.missingGlyphHydrationState.attempt).toBe(1);
                expect(sync.missingGlyphHydrationState.delayMs).toBe(500);

                // Fire first backoff (500ms) -> fails again -> attempt 2, delay 1000ms.
                jest.advanceTimersByTime(500);
                expect(ensureSparseHydration).toHaveBeenCalledTimes(2);
                await Promise.resolve();
                await Promise.resolve();
                expect(sync.missingGlyphHydrationState.kind).toBe(
                    'retry-waiting'
                );
                expect(sync.missingGlyphHydrationState.attempt).toBe(2);
                expect(sync.missingGlyphHydrationState.delayMs).toBe(1000);

                // Online event wakes retry immediately (resets attempt to 0) and glyph loads -> idle.
                loaded = false;
                window.dispatchEvent(new Event('online'));
                expect(ensureSparseHydration).toHaveBeenCalledTimes(3);
                loaded = true;
                await Promise.resolve();
                await Promise.resolve();
                expect(sync.missingGlyphHydrationState.kind).toBe('idle');
            } finally {
                sync.destroy();
            }
        });

        test('SY-3: _glyphNameForId and _glyphIdForName cache catalog index per fontJson identity', () => {
            window.windowRole = {
                sessionId: 'sess-sy3',
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            const catalog = {};
            for (let i = 0; i < 50; i += 1) {
                catalog[`key-${i}`] = {
                    glyphId: `gid-${i}`,
                    name: `glyph_${i}`
                };
            }
            let currentSnapshot = {
                glyphOrder: [],
                glyphs: [],
                glyphCatalog: catalog
            };
            const bridge = {
                windowId: 'main-sy3',
                onLocalUpdate: () => {},
                getFontJsonSnapshot: () => currentSnapshot
            };

            const sync = new WindowSync(bridge, 'test-sy3-cache');
            try {
                const valuesSpy = jest.spyOn(Object, 'values');
                // First reverse lookup populates the cached catalog index once.
                expect(sync._glyphIdForName('glyph_42')).toBe('gid-42');
                const callsAfterFirst = valuesSpy.mock.calls.length;
                expect(callsAfterFirst).toBeGreaterThan(0);

                // Subsequent lookups on the same snapshot hit the cache (no Object.values scan).
                expect(sync._glyphIdForName('glyph_17')).toBe('gid-17');
                expect(sync._glyphIdForName('glyph_0')).toBe('gid-0');
                expect(sync._glyphNameForId('gid-17')).toBe('glyph_17');
                expect(valuesSpy.mock.calls.length).toBe(callsAfterFirst);

                // Replacing the snapshot invalidates the cache.
                currentSnapshot = {
                    glyphOrder: [],
                    glyphs: [],
                    glyphCatalog: {
                        'k-new': { glyphId: 'gid-new', name: 'freshGlyph' }
                    }
                };
                expect(sync._glyphIdForName('freshGlyph')).toBe('gid-new');
                expect(sync._glyphNameForId('gid-new')).toBe('freshGlyph');
                valuesSpy.mockRestore();
            } finally {
                sync.destroy();
            }
        });
    });

    describe('SY-5: FontManager worker mirror cleanup & shared empty maps', () => {
        test('clearWorkerBrokenDocuments resets broken state and detached projections ignore writes', () => {
            expect(
                'pendingCommittedKeyboardDriftCheckAfterDrag' in fontManager
            ).toBe(false);
            expect('pendingDebugEditingFontSaveAfterDrag' in fontManager).toBe(
                false
            );

            fontManager.workerMirrorQuarantined = true;
            const detachedA = fontManager.workerDrawingFingerprintCache;
            const detachedB = fontManager.workerDrawingFingerprintCache;
            expect(detachedA).toBe(detachedB);
            detachedA.set('a::L1', 'ignored');
            expect(detachedA.size).toBe(0);

            fontManager.markWorkerDocumentBroken(
                'glyph:test-sy5',
                new Error('ClockGapError')
            );
            expect(fontManager.workerMirrorState.kind).toBe('broken');
            expect(
                fontManager.workerBrokenDocumentErrors.has('glyph:test-sy5')
            ).toBe(true);

            fontManager.clearWorkerBrokenDocuments();
            expect(fontManager.workerMirrorState.kind).toBe('synced');
            expect(fontManager.workerBrokenDocumentErrors.size).toBe(0);
        });
    });
});
