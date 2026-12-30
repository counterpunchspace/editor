import { WindowSync } from '../js/window-sync';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { buildHistoryStackItems } from '../js/change-log';
import { DrawingDataNormalizer } from '../js/drawing-data-normalizer';
import { fontInfoManager } from '../js/font-info';

describe('Cycle 33 Wave 1 — Collab, App, Speed & Memory TS fixes', () => {
    afterEach(() => {
        delete window.windowRole;
        delete window.currentFontModel;
    });

    test('CT-128: _flushPendingYjsUpdates({ force: true }) flushes inbound queue even when _destroyed or !_inboundFlushScheduled', () => {
        const sync = Object.create(WindowSync.prototype);
        sync._destroyed = true;
        sync._inboundFlushScheduled = false;
        sync._hasBootstrapPromise = () => false;
        sync._inboundQueue = [{ type: 'yjs-update', updates: [] }];
        sync._pendingResidency = null;
        sync._hasLoadedHeldDeltas = () => false;
        sync._bridge = {};
        sync._logTiming = () => {};
        sync._applyInboundYjsMessages = jest.fn();
        sync._applyHistoryTakeBacks = jest.fn();
        sync._receiptWaiters = new Map();

        // Without force, returns early without draining queue.
        sync._flushPendingYjsUpdates();
        expect(sync._inboundQueue).toHaveLength(1);
        expect(sync._applyInboundYjsMessages).not.toHaveBeenCalled();

        // With force: true, drains queue and applies inbound messages.
        sync._flushPendingYjsUpdates({ force: true });
        expect(sync._inboundQueue).toHaveLength(0);
        expect(sync._applyInboundYjsMessages).toHaveBeenCalledTimes(1);
    });

    test('CT-129: _commitOperationsInner drains stranded outboxes and marks earlier written docs broken on mid-commit failure', () => {
        const engine = new PatchSyncEngine('win-ct129');
        engine.initFromJson({
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    id: 'g-a',
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-b',
                    name: 'b',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                }
            ],
            glyphOrder: ['a', 'b']
        });

        // Make the second glyph write fail mid-commit.
        const origTransact = engine._transactOrMarkBroken.bind(engine);
        let calls = 0;
        jest.spyOn(engine, '_transactOrMarkBroken').mockImplementation(
            (doc, docId, fn, origin) => {
                calls += 1;
                if (calls === 2) {
                    throw new Error('simulated second-doc write failure');
                }
                return origTransact(doc, docId, fn, origin);
            }
        );

        engine.beginTransaction('Multi-glyph edit', null, {
            compileChangeSource: 'outline-editor',
            compileEditType: 'outline'
        });
        engine.recordChange(['glyphs', 'a', 'layers', 'M1'], 'width', 500, 520);
        engine.recordChange(['glyphs', 'b', 'layers', 'M1'], 'width', 500, 540);

        expect(() => engine.endTransaction()).toThrow(
            'simulated second-doc write failure'
        );
        expect(engine.hasUnsentLocalUpdates('glyph:g-a')).toBe(false);
        expect(engine.isDocumentIdBroken('glyph:g-a')).toBe(true);
        engine.destroy();
    });

    test('PM-269: collectAxisLocationRewrites skips removedLayerKeys and mutates live drawing resolved by glyphName + layerId', () => {
        const liveData = { location: { wght: 500, wdth: 100 } };
        const staleData = {
            id: 'L-keep',
            master: { type: 'FreeFloating' },
            location: { wght: 500, wdth: 100 }
        };
        const removedData = {
            id: 'L-rm',
            master: { type: 'FreeFloating' },
            location: { wght: 500, wdth: 100 }
        };
        const fakeFont = {
            stations: [],
            instances: [],
            glyphs: [
                {
                    name: 'a',
                    data: { layers: [staleData, removedData] },
                    findDrawingById: (id) =>
                        id === 'L-keep' ? { data: liveData } : null
                }
            ],
            findGlyph: (name) => (name === 'a' ? fakeFont.glyphs[0] : null)
        };
        window.currentFontModel = fakeFont;

        const changes = [];
        const mutations = [];
        Object.getPrototypeOf(fontInfoManager).collectAxisLocationRewrites.call(
            fontInfoManager,
            fakeFont,
            (loc) => ({ wght: loc.wght }),
            changes,
            mutations,
            new Set(['a\u0000L-rm'])
        );

        expect(changes).toHaveLength(1);
        expect(changes[0].path).toEqual([
            'glyphs',
            'a',
            'layers',
            'L-keep',
            'location'
        ]);
        for (const m of mutations) m();
        // Live drawing updated; stale layer object untouched.
        expect(liveData.location).toEqual({ wght: 500 });
        expect(staleData.location).toEqual({ wght: 500, wdth: 100 });
    });

    test('PM-273: initFromJson incrementally parks excess glyph shards above INITIAL_LIVE_GLYPH_DOCS and marks all shards delivered', () => {
        const glyphs = Array.from({ length: 80 }, (_, i) => ({
            id: `g-${i}`,
            name: `g${i}`,
            layers: [
                {
                    id: 'M1',
                    master: { type: 'DefaultForMaster', master: 'M1' },
                    width: 500,
                    shapes: []
                }
            ]
        }));
        const engine = new PatchSyncEngine('win-pm273');
        engine.initFromJson({
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs,
            glyphOrder: glyphs.map((g) => g.name)
        });
        expect(engine._glyphShards.size).toBe(80);
        expect(engine._liveGlyphLruOrder.size).toBeLessThanOrEqual(
            PatchSyncEngine.INITIAL_LIVE_GLYPH_DOCS
        );
        // Every glyph (including parked dormant ones) has whole state delivered.
        expect(engine.hasLoadedDocumentState('glyph:g-0')).toBe(true);
        expect(engine.hasLoadedDocumentState('glyph:g-79')).toBe(true);
        engine.destroy();
    });

    test('PM-274: DrawingDataNormalizer normalizes plain drawing data cleanly without JSON round-trip', () => {
        const normalized = DrawingDataNormalizer.normalize(
            {
                id: 'M1',
                width: 500,
                shapes: [
                    { nodes: [{ x: 0, y: 0, nodetype: 'Line' }], closed: true }
                ],
                anchors: [],
                guides: [],
                format_specific: {}
            },
            false
        );
        expect(normalized.width).toBe(500);
        expect(normalized.shapes).toHaveLength(1);
    });

    test('multi-target drawing sync and undo avoid O(N^2) workerReplayTargets bloat in _changeLog', () => {
        const glyphs = Array.from({ length: 30 }, (_, i) => ({
            id: `g-${i}`,
            name: i === 0 ? 'n' : `dep_${i}`,
            layers: [
                {
                    id: 'M1',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'M1' },
                    shapes: [
                        {
                            nodes: [
                                { x: 0, y: 0, nodetype: 'Line' },
                                { x: 100, y: 0, nodetype: 'Line' },
                                { x: 100, y: 500, nodetype: 'Line' }
                            ],
                            closed: true
                        }
                    ]
                },
                {
                    id: 'M2',
                    width: 550,
                    master: { type: 'DefaultForMaster', master: 'M2' },
                    shapes: [
                        {
                            nodes: [
                                { x: 0, y: 0, nodetype: 'Line' },
                                { x: 110, y: 0, nodetype: 'Line' },
                                { x: 110, y: 500, nodetype: 'Line' }
                            ],
                            closed: true
                        }
                    ]
                }
            ]
        }));
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                { id: 'M1', name: { dflt: 'Regular' }, location: {} },
                { id: 'M2', name: { dflt: 'Bold' }, location: {} }
            ],
            glyphs,
            glyphOrder: glyphs.map((g) => g.name)
        };
        const engine = new PatchSyncEngine();
        engine.initFromJson(fontData);
        const drawingTargets = glyphs.flatMap((g) => [
            { glyphName: g.name, layerId: 'M1', drawingJson: g.layers[0] },
            { glyphName: g.name, layerId: 'M2', drawingJson: g.layers[1] }
        ]);
        const workerReplayTargets = Array.from({ length: 220 }, (_, i) => ({
            glyphName: i < glyphs.length ? glyphs[i].name : `extra_${i}`,
            layerId: i % 2 === 0 ? 'M1' : 'M2'
        }));

        // Perform 5 multi-target edits (would be > 1.5 MB each with O(N^2) duplication).
        for (let step = 1; step <= 5; step += 1) {
            for (const g of glyphs) {
                g.layers[0].width = 500 + step * 10;
                g.layers[1].width = 550 + step * 10;
            }
            engine.syncDrawingSnapshotsFromJson(
                drawingTargets,
                `Edit ${step}`,
                undefined,
                undefined,
                null,
                workerReplayTargets,
                'outline-editor',
                'outline-editor',
                'outline'
            );
        }

        // The drawings leave out `smooth: false`, which the documents spell
        // out: only the widths changed, so only they are in the history.
        const paths = engine
            .getChangeLog()
            .filter((entry) => entry.historyAction === 'change')
            .map((entry) => entry.path);
        expect(paths).toHaveLength(5 * drawingTargets.length);
        expect(paths.every((path) => path.endsWith(':width'))).toBe(true);

        // All 5 edits stay well below the 1.5 MB byte cap and remain undoable.
        expect(engine._changeLogApproxBytes).toBeLessThan(1200 * 1024);
        const undoBefore = buildHistoryStackItems(engine.getChangeLog()).filter(
            (item) => !item.isUndone
        );
        expect(undoBefore.length).toBe(5);
        expect(undoBefore[0].workerReplayTargets.length).toBeGreaterThanOrEqual(
            220
        );

        // Undo all 5 edits cleanly; undo control rows must not bloat _changeLog or wipe history.
        for (let step = 0; step < 5; step += 1) {
            expect(engine.canUndo()).toBe(true);
            const result = engine.undo();
            expect(result).not.toBeNull();
        }
        const undoControlRows = engine
            .getChangeLog()
            .filter((e) => e.historyAction === 'undo');
        expect(undoControlRows.length).toBe(5);
        for (const row of undoControlRows) {
            const subs = row.semanticChangeLogEntries ?? [];
            for (let i = 1; i < subs.length; i += 1) {
                expect(subs[i].workerReplayTargets.length).toBeLessThanOrEqual(
                    1
                );
            }
        }
        expect(engine._changeLogApproxBytes).toBeLessThan(800 * 1024);
        engine.destroy();
    });
});
