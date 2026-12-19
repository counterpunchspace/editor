/**
 * @jest-environment jsdom
 */
const { webcrypto } = require('crypto');
const { TextDecoder, TextEncoder } = require('util');

Object.defineProperty(global, 'crypto', {
    value: webcrypto,
    configurable: true,
    writable: true
});
global.TextDecoder = TextDecoder;
global.TextEncoder = TextEncoder;

const { LinkedLivePreviewReceiver } = require('../js/linked-live-preview');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    createRemoteCascadePreviewHost,
    runBridgeUndoRedo
} = require('../js/change-bridge-init');
const { RecordListDragController } = require('../js/font-info');

function makeClock() {
    let now = 0;
    const timers = new Map();
    let nextHandle = 1;
    return {
        clock: {
            now: () => now,
            setTimer: (cb, ms) => {
                const handle = nextHandle++;
                timers.set(handle, { cb, at: now + ms });
                return handle;
            },
            clearTimer: (handle) => timers.delete(handle)
        }
    };
}

function makePreviewHost(overrides = {}) {
    const events = [];
    const host = {
        isBusyLocally: () => false,
        applyModelDrawings: (records) => events.push(['apply', records]),
        revertModelDrawings: (targets) => events.push(['revert', targets]),
        stageOverlay: async (records) => {
            events.push(['stage', records]);
            return true;
        },
        requestCompile: (compile) => events.push(['compile', compile]),
        repaint: (glyphNames) => events.push(['repaint', glyphNames]),
        clearOverlay: () => events.push(['clearOverlay']),
        recompile: () => events.push(['recompile']),
        ...overrides
    };
    return { host, events };
}

describe('M41 #1933.2: LinkedLivePreviewReceiver hardening', () => {
    it('reverts the previous preview when a different previewId arrives before the old one ends', async () => {
        const { clock } = makeClock();
        const { host, events } = makePreviewHost();
        const receiver = new LinkedLivePreviewReceiver(host, clock);

        receiver.receive('winA:1', {
            model: [
                { glyphName: 'A', layerId: 'm1', layerData: { width: 510 } }
            ],
            overlay: [
                { glyphName: 'A', layerId: 'm1', layerData: { width: 510 } }
            ],
            compile: { changeSource: 'drag', editType: 'outline' }
        });
        await Promise.resolve();
        await Promise.resolve();

        events.length = 0;
        receiver.receive('winB:1', {
            model: [
                { glyphName: 'B', layerId: 'm1', layerData: { width: 620 } }
            ],
            overlay: [
                { glyphName: 'B', layerId: 'm1', layerData: { width: 620 } }
            ],
            compile: { changeSource: 'drag', editType: 'outline' }
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(events[0]).toEqual([
            'revert',
            [{ glyphName: 'A', layerId: 'm1' }]
        ]);
        expect(events[1]).toEqual(['clearOverlay']);
        expect(
            events.some(
                ([kind, arg]) => kind === 'apply' && arg[0].glyphName === 'B'
            )
        ).toBe(true);

        events.length = 0;
        receiver.end('winB:1');
        expect(events[0]).toEqual([
            'revert',
            [{ glyphName: 'B', layerId: 'm1' }]
        ]);
    });

    it('prunes matching queued targets on partial settle while keeping unrelated queued targets (PM-176)', async () => {
        const { clock } = makeClock();
        let releaseStage;
        let stageCalls = 0;
        const { host, events } = makePreviewHost({
            stageOverlay: (records) => {
                events.push(['stage', records]);
                stageCalls += 1;
                if (stageCalls === 1) {
                    return new Promise((resolve) => {
                        releaseStage = () => resolve(true);
                    });
                }
                return Promise.resolve(true);
            }
        });
        const receiver = new LinkedLivePreviewReceiver(host, clock);

        // First frame covers A/m1 and B/m1; stalls on stageOverlay.
        receiver.receive('winA:1', {
            model: [
                { glyphName: 'A', layerId: 'm1', layerData: { width: 510 } },
                { glyphName: 'B', layerId: 'm1', layerData: { width: 610 } }
            ],
            overlay: [
                { glyphName: 'A', layerId: 'm1', layerData: { width: 510 } },
                { glyphName: 'B', layerId: 'm1', layerData: { width: 610 } }
            ],
            compile: { changeSource: 'drag', editType: 'outline' }
        });
        await Promise.resolve();

        // Queue a second frame covering both A/m1 (about to commit) and B/m1 (still previewing).
        receiver.receive('winA:1', {
            model: [
                { glyphName: 'A', layerId: 'm1', layerData: { width: 520 } },
                { glyphName: 'B', layerId: 'm1', layerData: { width: 620 } }
            ],
            overlay: [
                { glyphName: 'A', layerId: 'm1', layerData: { width: 520 } },
                { glyphName: 'B', layerId: 'm1', layerData: { width: 620 } }
            ],
            compile: { changeSource: 'drag', editType: 'outline' }
        });

        // Commit lands for A/m1 only while frame 1 is still staging.
        receiver.settle(new Set(['A\u0000m1']));
        events.length = 0;

        releaseStage();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Queued frame 2 must apply ONLY B/m1, never regressing committed A/m1.
        const appliedGlyphs = events
            .filter(([kind]) => kind === 'apply')
            .flatMap(([, records]) => records.map((r) => r.glyphName));
        expect(appliedGlyphs).toEqual(['B']);
    });

    it('drops matching queued frame even when active is null (busy locally)', async () => {
        const { clock } = makeClock();
        let busy = true;
        const { host, events } = makePreviewHost({
            isBusyLocally: () => busy
        });
        const receiver = new LinkedLivePreviewReceiver(host, clock);

        // Directly place a queued frame (e.g. arrived before drain ran) and settle it.
        receiver.state = {
            kind: 'active',
            applied: null,
            staleTimer: null,
            drainToken: null,
            queued: {
                previewId: 'winA:1',
                payload: {
                    model: [
                        {
                            glyphName: 'A',
                            layerId: 'm1',
                            layerData: { width: 505 }
                        }
                    ],
                    overlay: [],
                    compile: null
                }
            }
        };
        receiver.settle(new Set(['A\u0000m1']));
        busy = false;
        expect(receiver.lifecycleState).toEqual({ kind: 'idle' });
        expect(events).toEqual([]);
    });
});

describe('M41 #1933.4: PatchSyncEngine eviction suspension & baseline check', () => {
    function makeManyGlyphFont(count) {
        const glyphs = [];
        for (let i = 0; i < count; i += 1) {
            glyphs.push({
                id: `gid-${i}`,
                name: `g${i}`,
                category: 'Base',
                codepoints: [],
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        shapes: [],
                        anchors: [],
                        guides: [],
                        master: { type: 'DefaultForMaster', master: 'm1' }
                    }
                ]
            });
        }
        return {
            upm: 1000,
            axes: [],
            masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
            glyphs
        };
    }

    it('suspends LRU eviction during >64-glyph _commitOperations and evicts once in finally', () => {
        const engine = new PatchSyncEngine('w-evict');
        engine.initFromJson(makeManyGlyphFont(72));

        const parkSpy = jest.spyOn(engine, '_parkGlyphDoc');
        engine.beginTransaction('Batch edit 70 glyphs', null, {
            compileChangeSource: 'test',
            compileEditType: null
        });
        for (let i = 0; i < 70; i += 1) {
            engine.recordChange(
                'set',
                ['glyphs', `g${i}`, 'layers', 'm1', 'width'],
                500,
                600
            );
        }
        // Before endTransaction commits, no thrashing has happened.
        parkSpy.mockClear();
        engine.endTransaction();

        // After commit finishes, live glyph docs are back within MAX_LIVE_GLYPH_DOCS (64).
        expect(engine._liveGlyphLruOrder.size).toBeLessThanOrEqual(64);
        // Eviction ran only once in finally (at most 70 - 64 = 6 parks), not 2x thrashing mid-commit.
        expect(parkSpy.mock.calls.length).toBeLessThanOrEqual(12);
        engine.destroy();
    });

    it('_captureDocumentBaselines checks existence without waking dormant glyph shards', () => {
        const engine = new PatchSyncEngine('w-base');
        engine.initFromJson(makeManyGlyphFont(70));

        const dormantId = [...engine._glyphShards.entries()].find(
            ([, shard]) => shard.kind === 'dormant'
        )?.[0];
        expect(dormantId).toBeTruthy();
        const docId = `glyph:${dormantId}`;

        const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
        const baselines = engine._captureDocumentBaselines([
            docId,
            'glyph:nonexistent'
        ]);
        expect(baselines.has(docId)).toBe(true);
        expect(baselines.has('glyph:nonexistent')).toBe(false);
        expect(wakeSpy).not.toHaveBeenCalled();
        engine.destroy();
    });
});

describe('M41 #1933.3: runBridgeUndoRedo stale bridge & refused-edit handling', () => {
    const savedBridge = window.patchSyncEngine;
    const savedFontManager = window.fontManager;

    afterEach(() => {
        window.patchSyncEngine = savedBridge;
        window.fontManager = savedFontManager;
    });

    it('aborts without calling undo on a stale bridge replaced during awaitWorkerCacheUpdate', async () => {
        let resolveWait;
        const staleBridge = {
            undo: jest.fn(),
            redo: jest.fn()
        };
        const freshBridge = {
            undo: jest.fn(),
            redo: jest.fn()
        };
        window.patchSyncEngine = staleBridge;
        window.fontManager = {
            workerCacheUpdatePromise: Promise.resolve(),
            awaitWorkerCacheUpdate: () =>
                new Promise((resolve) => {
                    resolveWait = resolve;
                })
        };

        const runPromise = runBridgeUndoRedo(
            'undo',
            'a',
            'a',
            'm1',
            null,
            'canvas'
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Switch font/bridge while worker wait is in flight.
        window.patchSyncEngine = freshBridge;
        resolveWait();
        await runPromise;

        expect(staleBridge.undo).not.toHaveBeenCalled();
        expect(freshBridge.undo).not.toHaveBeenCalled();
    });

    it('catches refused undo errors instead of producing an unhandled rejection', async () => {
        const bridge = {
            undo: jest.fn(() => {
                throw new Error('Read-only room');
            })
        };
        window.patchSyncEngine = bridge;
        window.fontManager = {
            awaitWorkerCacheUpdate: () => Promise.resolve()
        };

        await expect(
            runBridgeUndoRedo('undo', 'a', 'a', 'm1', null, 'canvas')
        ).resolves.toBeUndefined();
        expect(bridge.undo).toHaveBeenCalledTimes(1);
    });
});

describe('M41 #1933.5: listAutomaticLigatureGlyphNames caching', () => {
    const savedFontModel = window.currentFontModel;

    afterEach(() => {
        window.currentFontModel = savedFontModel;
    });

    it('caches automatic ligature glyph names across kerning packets and invalidates on glyph edits', () => {
        let rebuildCb = null;
        let committedCb = null;
        const mockBridge = {
            onGlyphModelRebuilt: (cb) => {
                rebuildCb = cb;
                return () => {};
            },
            onCommittedChange: (cb) => {
                committedCb = cb;
            }
        };
        const isAutoSpy = jest.fn(() => true);
        window.currentFontModel = {
            glyphs: [
                {
                    name: 'f_i',
                    drawings: [
                        {
                            is_background: false,
                            isAutomaticAlignedDrawing: isAutoSpy,
                            components: [{ reference: 'f' }, { reference: 'i' }]
                        }
                    ]
                }
            ]
        };

        const host = createRemoteCascadePreviewHost(mockBridge);
        expect(host.listAutomaticLigatureGlyphNames()).toEqual(['f_i']);
        expect(isAutoSpy).toHaveBeenCalledTimes(1);

        // Kerning-only committed packet must NOT invalidate cache.
        committedCb?.([{ path: 'masters.0.kerning.A:V' }]);
        expect(host.listAutomaticLigatureGlyphNames()).toEqual(['f_i']);
        expect(isAutoSpy).toHaveBeenCalledTimes(1);

        // Non-kerning glyph rebuild invalidates cache.
        rebuildCb?.({ glyphs: ['f_i'], cause: 'remote' });
        expect(host.listAutomaticLigatureGlyphNames()).toEqual(['f_i']);
        expect(isAutoSpy).toHaveBeenCalledTimes(2);
    });
});

describe('M41 #1933.7: RecordListDragController', () => {
    it('tracks drop placement, clears indicators, and invokes onReorder on drop', () => {
        const container = document.createElement('div');
        const items = [0, 1, 2].map(() => {
            const el = document.createElement('div');
            el.className = 'fontinfo-record-item';
            el.getBoundingClientRect = () => ({ top: 0, height: 20 });
            container.appendChild(el);
            return el;
        });
        const reorders = [];
        const refreshes = [];
        const controller = new RecordListDragController({
            getItems: () => items,
            getContainer: () => container,
            onReorder: (from, to) => reorders.push([from, to]),
            onRefresh: () => refreshes.push(true)
        });

        controller.onDragStart(
            {
                currentTarget: items[0],
                dataTransfer: { effectAllowed: '', setData: jest.fn() }
            },
            0
        );
        expect(items[0].classList.contains('dragging')).toBe(true);

        controller.onDragOver(
            {
                preventDefault: jest.fn(),
                currentTarget: items[2],
                clientY: 15,
                dataTransfer: { dropEffect: '' }
            },
            2
        );
        expect(items[2].classList.contains('feature-drop-target-after')).toBe(
            true
        );

        controller.onDrop({ preventDefault: jest.fn() }, 2);
        expect(items[2].classList.contains('feature-drop-target-after')).toBe(
            false
        );
        expect(reorders).toEqual([[0, 3]]);

        controller.onDragEnd();
        expect(items[0].classList.contains('dragging')).toBe(false);
    });
});
