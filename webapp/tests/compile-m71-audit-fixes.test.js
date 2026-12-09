const {
    commitTransientAnchor,
    onCompileFilterGuideChange,
    retireLegacyCompileFilterGuides
} = require('../js/compile-filter-host.ts');

const COMPILE_FILTERS_KEY = 'com.counterpunch.compile-filters';

describe('Cycle 71 CC-2: compile-filter-host transaction abort and font-switch guards', () => {
    afterEach(() => {
        delete window.currentFontModel;
        delete window.patchSyncEngine;
        delete window.pyodide;
        delete window.cloudPlugin;
        jest.restoreAllMocks();
    });

    test('retireLegacyCompileFilterGuides aborts transaction on mid-transaction throw instead of committing partial removals', async () => {
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };

        const station1Remove = jest.fn();
        const station2Remove = jest.fn(() => {
            throw new Error('Write refused');
        });
        window.currentFontModel = {
            stations: [
                {
                    id: 'M1',
                    guides: [{ name: 'min_top_harakat' }],
                    removeGuide: station1Remove
                },
                {
                    id: 'M2',
                    guides: [{ name: 'min_top_harakat' }],
                    removeGuide: station2Remove
                }
            ]
        };

        await expect(retireLegacyCompileFilterGuides()).rejects.toThrow(
            'Write refused'
        );

        expect(beginTransaction).toHaveBeenCalledTimes(1);
        expect(station1Remove).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledWith({ restoreModel: true });
        expect(endTransaction).not.toHaveBeenCalled();
    });

    test('commitTransientAnchor aborts transaction when Python hook throws', async () => {
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };
        window.currentFontModel = { glyphs: [], format_specific: {} };
        const globals = new Map([
            ['_cp_compile_filter_transient_anchor', () => '{}']
        ]);
        window.pyodide = {
            runPythonAsync: jest
                .fn()
                .mockRejectedValue(new Error('Py failure')),
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };

        await expect(
            commitTransientAnchor({
                pluginId: 'de.yanone.harakat',
                name: 'top',
                glyphName: 'beh-ar',
                drawingId: 'M1',
                stationId: 'M1',
                x: 100,
                y: 200,
                defaultX: 100
            })
        ).rejects.toThrow('Py failure');

        expect(beginTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledWith({ restoreModel: true });
        expect(endTransaction).not.toHaveBeenCalled();
    });

    test('onCompileFilterGuideChange bails without mutating or opening a transaction if font switches during discovery', async () => {
        const fontA = {
            format_specific: {
                [COMPILE_FILTERS_KEY]: [{ id: 'filter.one', active: true }]
            }
        };
        const fontB = {
            format_specific: {
                [COMPILE_FILTERS_KEY]: [{ id: 'filter.one', active: true }]
            }
        };
        window.currentFontModel = fontA;

        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };

        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                // Simulate user switching fonts while discovery awaits.
                window.currentFontModel = fontB;
                return JSON.stringify([
                    {
                        id: 'filter.one',
                        name: 'Filter One',
                        description: '',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: true
                    }
                ]);
            }
            return 'True';
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filter_guide', () => 'True']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };

        // Use a fresh isolated module so discoveredFilters starts null.
        let result;
        await jest.isolateModulesAsync(async () => {
            const freshHost = require('../js/compile-filter-host.ts');
            result = await freshHost.onCompileFilterGuideChange({
                kind: 'position',
                scope: 'station',
                stationId: 'M1',
                name: 'g1',
                pos: { y: 500 }
            });
        });

        expect(result).toBe(false);
        expect(beginTransaction).not.toHaveBeenCalled();
        expect(
            runPythonAsync.mock.calls.some(([code]) =>
                String(code).startsWith('_cp_compile_filter_guide')
            )
        ).toBe(false);
    });

    test('onCompileFilterGuideChange aborts transaction and skips remaining filters if font switches mid-loop', async () => {
        const fontA = {
            format_specific: {
                [COMPILE_FILTERS_KEY]: [
                    { id: 'filter.one', active: true },
                    { id: 'filter.two', active: true }
                ]
            }
        };
        const fontB = { format_specific: {} };
        window.currentFontModel = fontA;

        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };

        const guideCalls = [];
        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'filter.one',
                        name: 'Filter One',
                        description: '',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: true
                    },
                    {
                        id: 'filter.two',
                        name: 'Filter Two',
                        description: '',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: true
                    }
                ]);
            }
            guideCalls.push(code);
            // Switch active font while filter.one is running.
            window.currentFontModel = fontB;
            return 'True';
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filter_guide', () => 'True']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };

        let result;
        await jest.isolateModulesAsync(async () => {
            const freshHost = require('../js/compile-filter-host.ts');
            result = await freshHost.onCompileFilterGuideChange({
                kind: 'position',
                scope: 'station',
                stationId: 'M1',
                name: 'g1',
                pos: { y: 500 }
            });
        });

        expect(result).toBe(false);
        expect(guideCalls).toHaveLength(1);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledWith({ restoreModel: true });
        expect(endTransaction).not.toHaveBeenCalled();
    });
});

describe('Cycle 112 CT-346: withPatchSyncTransaction restores model on abort', () => {
    afterEach(() => {
        delete window.currentFontModel;
        delete window.patchSyncEngine;
        delete window.pyodide;
        delete window.cloudPlugin;
        jest.restoreAllMocks();
    });

    test('calls abortTransaction({ restoreModel: true }) when callback throws', async () => {
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };
        window.currentFontModel = {
            stations: [
                {
                    id: 'M1',
                    guides: [{ name: 'min_top_harakat' }],
                    removeGuide: () => {
                        throw new Error('boom');
                    }
                }
            ]
        };

        await expect(retireLegacyCompileFilterGuides()).rejects.toThrow('boom');

        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledWith({ restoreModel: true });
        expect(endTransaction).not.toHaveBeenCalled();
    });

    test('calls abortTransaction({ restoreModel: true }) on explicit tx.abort()', async () => {
        const fontA = {
            format_specific: {
                [COMPILE_FILTERS_KEY]: [{ id: 'filter.one', active: true }]
            }
        };
        const fontB = { format_specific: {} };
        window.currentFontModel = fontA;

        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            endTransaction,
            abortTransaction
        };

        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'filter.one',
                        name: 'Filter One',
                        description: '',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: true
                    }
                ]);
            }
            // Trigger tx.abort() in onCompileFilterGuideChange by switching fonts mid-loop.
            window.currentFontModel = fontB;
            return 'True';
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filter_guide', () => 'True']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };

        let result;
        await jest.isolateModulesAsync(async () => {
            const freshHost = require('../js/compile-filter-host.ts');
            result = await freshHost.onCompileFilterGuideChange({
                kind: 'position',
                scope: 'station',
                stationId: 'M1',
                name: 'g1',
                pos: { y: 500 }
            });
        });

        expect(result).toBe(false);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledWith({ restoreModel: true });
        expect(endTransaction).not.toHaveBeenCalled();
    });
});
