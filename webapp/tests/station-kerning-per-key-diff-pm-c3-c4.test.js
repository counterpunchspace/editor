const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    handleCommittedChangeRefresh,
    resetCommittedUiRefreshCoalescer
} = require('../js/change-bridge-init');

function makeFontWithManyKerningPairs(pairCount = 120) {
    const kerning = {};
    const kerningRtl = {};
    for (let i = 0; i < pairCount; i++) {
        kerning[`g${i}:g${i + 1}`] = -(i + 10);
        kerningRtl[`r${i}:r${i + 1}`] = -(i + 5);
    }
    return {
        upm: 1000,
        version: [1, 0],
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 100,
                default: 400,
                max: 900
            }
        ],
        instances: [],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                guides: [],
                metrics: {},
                kerning,
                kerning_rtl: kerningRtl
            }
        ],
        glyphs: [
            {
                name: 'g0',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        features: { classes: {}, prefixes: {}, features: [] }
    };
}

function attachEngine(rawFontJson) {
    const engine = new PatchSyncEngine('win-test');
    engine.initFromJson(rawFontJson);
    const docView = engine.getDocView();
    const font = Font.fromData(docView);
    const prevFont = window.currentFontModel;
    const prevEngine = window.patchSyncEngine;
    const prevBridge = window.changeBridge;
    window.currentFontModel = font;
    window.patchSyncEngine = engine;
    window.changeBridge = engine;
    return {
        engine,
        font,
        docView,
        cleanup() {
            window.currentFontModel = prevFont;
            window.patchSyncEngine = prevEngine;
            window.changeBridge = prevBridge;
            engine.destroy();
        }
    };
}

describe('PM-C3: Station.kerning and Station.kerning_rtl per-key diff fast path', () => {
    test('updating 1 pair on a 120-pair station mutates only that key, emits a single per-key op, and round-trips undo/redo', () => {
        const rawFontJson = makeFontWithManyKerningPairs(120);
        const { engine, font, docView, cleanup } = attachEngine(rawFontJson);
        try {
            const emitted = [];
            engine.onLocalUpdate((_update, _collabMsg, entries) => {
                emitted.push(...entries);
            });

            const station = font.stations[0];
            const snapshot = { ...station.kerning };
            snapshot['g0:g1'] = -99;
            station.kerning = snapshot;

            // Only the updated key changed; all other 119 pairs remain intact.
            expect(docView.masters[0].kerning['g0:g1']).toBe(-99);
            expect(docView.masters[0].kerning['g1:g2']).toBe(-11);
            expect(Object.keys(docView.masters[0].kerning)).toHaveLength(120);

            // Exactly one per-key change entry, never a whole-map masters.0.kerning entry.
            expect(emitted).toHaveLength(1);
            expect(emitted[0].path).toBe('masters.0.kerning.g0:g1');
            expect(emitted[0].op).toBe('set');
            expect(emitted[0].oldValue).toBe(-10);
            expect(emitted[0].newValue).toBe(-99);

            // Undo/redo round-trip restores original value and re-applies edit.
            const undoRes = engine.undo();
            expect(undoRes).toBeTruthy();
            expect(docView.masters[0].kerning['g0:g1']).toBe(-10);
            expect(Object.keys(docView.masters[0].kerning)).toHaveLength(120);

            const redoRes = engine.redo();
            expect(redoRes).toBeTruthy();
            expect(docView.masters[0].kerning['g0:g1']).toBe(-99);
            expect(Object.keys(docView.masters[0].kerning)).toHaveLength(120);
        } finally {
            cleanup();
        }
    });

    test('adding and removing single pairs on kerning and kerning_rtl emit per-key add/remove ops and round-trip undo/redo', () => {
        const rawFontJson = makeFontWithManyKerningPairs(110);
        const { engine, font, docView, cleanup } = attachEngine(rawFontJson);
        try {
            const emitted = [];
            engine.onLocalUpdate((_update, _collabMsg, entries) => {
                emitted.push(...entries);
            });

            const station = font.stations[0];
            const nextLtr = { ...station.kerning, 'A:V': -75 };
            delete nextLtr['g5:g6'];
            station.kerning = nextLtr;

            expect(emitted).toHaveLength(2);
            expect(emitted.map((e) => [e.op, e.path])).toEqual([
                ['add', 'masters.0.kerning.A:V'],
                ['remove', 'masters.0.kerning.g5:g6']
            ]);

            emitted.length = 0;
            const nextRtl = { ...station.kerning_rtl, 'beh-ar:alef-ar': -42 };
            delete nextRtl['r2:r3'];
            station.kerning_rtl = nextRtl;

            expect(emitted).toHaveLength(2);
            expect(emitted.map((e) => [e.op, e.path])).toEqual([
                ['add', 'masters.0.kerning_rtl.beh-ar:alef-ar'],
                ['remove', 'masters.0.kerning_rtl.r2:r3']
            ]);

            engine.undo();
            expect(
                docView.masters[0].kerning_rtl['beh-ar:alef-ar']
            ).toBeUndefined();
            expect(docView.masters[0].kerning_rtl['r2:r3']).toBe(-7);

            engine.redo();
            expect(docView.masters[0].kerning_rtl['beh-ar:alef-ar']).toBe(-42);
            expect(docView.masters[0].kerning_rtl['r2:r3']).toBeUndefined();
        } finally {
            cleanup();
        }
    });

    test('falls back to whole-map _setDataProp when > 64 keys change, when clearing to empty, when initialized from undefined, or when raw data is non-flat', () => {
        const rawFontJson = makeFontWithManyKerningPairs(100);
        delete rawFontJson.masters[0].kerning_rtl;
        const { engine, font, docView, cleanup } = attachEngine(rawFontJson);
        try {
            const emitted = [];
            engine.onLocalUpdate((_update, _collabMsg, entries) => {
                emitted.push(...entries);
            });

            const station = font.stations[0];

            // 1. No-op assignment emits nothing.
            station.kerning = { ...station.kerning };
            expect(emitted).toHaveLength(0);

            // 2. Initializing kerning_rtl from undefined uses whole-map path.
            delete docView.masters[0].kerning_rtl;
            station.kerning_rtl = { 'beh-ar:alef-ar': -30 };
            expect(emitted).toHaveLength(1);
            expect(emitted[0].path).toBe('masters.0.kerning_rtl');

            // 3. Clearing kerning_rtl to {} uses whole-map path.
            emitted.length = 0;
            station.kerning_rtl = {};
            expect(emitted).toHaveLength(1);
            expect(emitted[0].path).toBe('masters.0.kerning_rtl');

            // 4. Changing > 64 pairs uses whole-map path.
            emitted.length = 0;
            const bulk = { ...station.kerning };
            for (let i = 0; i < 70; i++) {
                bulk[`g${i}:g${i + 1}`] = -500 - i;
            }
            station.kerning = bulk;
            expect(emitted).toHaveLength(1);
            expect(emitted[0].path).toBe('masters.0.kerning');

            // 5. Non-flat raw kerning falls back to whole-map path and flattens.
            emitted.length = 0;
            docView.masters[0].kerning = { A: { V: -40 } };
            station.kerning = { 'A:V': -50 };
            expect(emitted).toHaveLength(1);
            expect(emitted[0].path).toBe('masters.0.kerning');
            expect(docView.masters[0].kerning).toEqual({ 'A:V': -50 });
        } finally {
            cleanup();
        }
    });
});

describe('PM-C4: coalesce glyphOverviewFilterManager.handleCommittedChangeEntries', () => {
    const flushTimersAndMicrotasks = async () => {
        jest.runAllTimers();
        await Promise.resolve();
        await Promise.resolve();
    };

    beforeEach(() => {
        jest.useFakeTimers();
        resetCommittedUiRefreshCoalescer();
    });

    afterEach(() => {
        resetCommittedUiRefreshCoalescer();
        jest.useRealTimers();
        delete window.glyphOverviewFilterManager;
        delete window.autoCompileManager;
        delete window.fontManager;
    });

    test('coalesces rapid committed refreshes into a single handleCommittedChangeEntries batch and schedules one follow-up for entries arriving during await', async () => {
        let resolveFirstBatch;
        const calls = [];
        const handleCommittedChangeEntries = jest.fn((batch) => {
            calls.push(batch.map((e) => e.path));
            if (calls.length === 1) {
                return new Promise((resolve) => {
                    resolveFirstBatch = resolve;
                });
            }
            return Promise.resolve();
        });
        window.glyphOverviewFilterManager = { handleCommittedChangeEntries };
        window.autoCompileManager = {
            getStatus: () => ({ isCompiling: false, isEnabled: false })
        };

        const deps = {
            awaitWorkerSync: jest.fn(async () => {}),
            requestCompile: jest.fn(async () => {})
        };

        await handleCommittedChangeRefresh(
            [
                {
                    op: 'set',
                    path: 'glyphs.A.layers.m1.width',
                    oldValue: 500,
                    newValue: 510,
                    compileChangeSource: 'model-edit'
                }
            ],
            'local',
            deps
        );
        await handleCommittedChangeRefresh(
            [
                {
                    op: 'set',
                    path: 'glyphs.B.layers.m1.width',
                    oldValue: 500,
                    newValue: 520,
                    compileChangeSource: 'model-edit'
                }
            ],
            'local',
            deps
        );
        await handleCommittedChangeRefresh(
            [
                {
                    op: 'set',
                    path: 'glyphs.C.layers.m1.width',
                    oldValue: 500,
                    newValue: 530,
                    compileChangeSource: 'model-edit'
                }
            ],
            'local',
            deps
        );

        // Before idle flush fires, nothing has run yet.
        expect(handleCommittedChangeEntries).toHaveBeenCalledTimes(0);

        // Fire the single coalesced idle flush.
        await flushTimersAndMicrotasks();
        expect(handleCommittedChangeEntries).toHaveBeenCalledTimes(1);
        expect(calls[0]).toEqual([
            'glyphs.A.layers.m1.width',
            'glyphs.B.layers.m1.width',
            'glyphs.C.layers.m1.width'
        ]);

        // While the first batch is still awaiting, two more commits arrive.
        await handleCommittedChangeRefresh(
            [
                {
                    op: 'set',
                    path: 'glyphs.D.layers.m1.width',
                    oldValue: 500,
                    newValue: 540,
                    compileChangeSource: 'model-edit'
                }
            ],
            'local',
            deps
        );
        await handleCommittedChangeRefresh(
            [
                {
                    op: 'set',
                    path: 'glyphs.E.layers.m1.width',
                    oldValue: 500,
                    newValue: 550,
                    compileChangeSource: 'model-edit'
                }
            ],
            'local',
            deps
        );

        // Still only 1 call while first is in flight.
        await flushTimersAndMicrotasks();
        expect(handleCommittedChangeEntries).toHaveBeenCalledTimes(1);

        // Resolve the first batch; one follow-up pass should drain D and E together.
        resolveFirstBatch();
        for (let i = 0; i < 6; i++) {
            await Promise.resolve();
        }
        await flushTimersAndMicrotasks();

        expect(handleCommittedChangeEntries).toHaveBeenCalledTimes(2);
        expect(calls[1]).toEqual([
            'glyphs.D.layers.m1.width',
            'glyphs.E.layers.m1.width'
        ]);
    });

    test('resetCommittedUiRefreshCoalescer clears buffered entries and cancels scheduled flush', async () => {
        const handleCommittedChangeEntries = jest.fn(async () => {});
        window.glyphOverviewFilterManager = { handleCommittedChangeEntries };
        window.autoCompileManager = {
            getStatus: () => ({ isCompiling: false, isEnabled: false })
        };
        const deps = {
            awaitWorkerSync: jest.fn(async () => {}),
            requestCompile: jest.fn(async () => {})
        };

        await handleCommittedChangeRefresh(
            [
                {
                    op: 'set',
                    path: 'glyphs.A.layers.m1.width',
                    oldValue: 500,
                    newValue: 510,
                    compileChangeSource: 'model-edit'
                }
            ],
            'local',
            deps
        );
        resetCommittedUiRefreshCoalescer();
        await flushTimersAndMicrotasks();

        expect(handleCommittedChangeEntries).not.toHaveBeenCalled();
    });
});
