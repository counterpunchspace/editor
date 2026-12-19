import { WindowSync } from '../js/window-sync';
import { PatchSyncEngine } from '../js/patch-sync-engine';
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
                shapes: [{ nodes: [{ x: 0, y: 0, nodetype: 'Line' }], closed: true }],
                anchors: [],
                guides: [],
                format_specific: {}
            },
            false
        );
        expect(normalized.width).toBe(500);
        expect(normalized.shapes).toHaveLength(1);
    });
});
