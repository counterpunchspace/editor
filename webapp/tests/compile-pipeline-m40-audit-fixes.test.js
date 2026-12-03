const fs = require('fs');
const path = require('path');

const {
    discoverCompileFilters,
    invalidateCompileFilterCache,
    prepareCompileFilters
} = require('../js/compile-filter-host.ts');
const {
    FONT_JSON_FINGERPRINT_PREFIX,
    fingerprintFontJson: sharedFingerprintFontJson
} = require('../js/font-json-fingerprint.ts');
const {
    fingerprintFontJson: reexportedFingerprintFontJson
} = require('../js/font-compilation.ts');

describe('Mega-Round 40 compile pipeline audit fixes', () => {
    afterEach(() => {
        invalidateCompileFilterCache();
        delete window.pyodide;
        delete window.currentFontModel;
    });

    test('#1876.5: prepareCompileFilters merges anchorShifts into matching parsed.drawings without overwriting drawing-filter output', async () => {
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filters_run', () => '{}']
        ]);
        const runPythonAsync = jest.fn((code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return Promise.resolve(
                    JSON.stringify([
                        {
                            id: 'test.drawing-filter',
                            name: 'Drawing Filter',
                            description: 'Modifies outlines',
                            hasDrawing: true,
                            hasPropagated: false,
                            hasFont: true,
                            hasSetup: false,
                            hasTakedown: false,
                            hasGuide: false
                        }
                    ])
                );
            }
            return Promise.resolve(
                JSON.stringify({
                    drawings: {
                        'beh-ar\u001fm1': {
                            id: 'm1',
                            shapes: [{ id: 'filtered-path', nodes: [] }],
                            anchors: [{ name: 'top', x: 200, y: 500 }]
                        }
                    },
                    anchorShifts: [
                        { glyph: 'beh-ar', drawingId: 'm1', dx: 35 },
                        { glyph: 'teh-ar', drawingId: 'm1', dx: -15 }
                    ],
                    features: 'pos beh-ar <0 0 0 0>;'
                })
            );
        });

        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        window.currentFontModel = {
            upm: 1000,
            format_specific: {
                'com.counterpunch.compile-filters': [
                    { id: 'test.drawing-filter', active: true }
                ]
            },
            stations: [{ id: 'm1', name: { en: 'Regular' } }],
            axes: [],
            features: {
                features: [['init', { code: 'sub beh-ar by beh-ar.init;' }]]
            },
            glyphs: [
                {
                    name: 'beh-ar',
                    exported: true,
                    drawings: [
                        {
                            id: 'm1',
                            is_background: false,
                            station: { type: 'DefaultForMaster', master: 'm1' },
                            anchors: [{ name: 'top', x: 200, y: 500 }],
                            toJSON: () => ({
                                id: 'm1',
                                shapes: [{ id: 'unfiltered-path', nodes: [] }],
                                anchors: [{ name: 'top', x: 200, y: 500 }]
                            })
                        }
                    ]
                },
                {
                    name: 'beh-ar.init',
                    exported: true,
                    drawings: [
                        {
                            id: 'm1',
                            is_background: false,
                            station: { type: 'DefaultForMaster', master: 'm1' },
                            anchors: [],
                            toJSON: () => ({
                                id: 'm1',
                                shapes: [],
                                anchors: []
                            })
                        }
                    ]
                },
                {
                    name: 'teh-ar',
                    exported: true,
                    drawings: [
                        {
                            id: 'm1',
                            is_background: false,
                            station: { type: 'DefaultForMaster', master: 'm1' },
                            anchors: [{ name: 'top', x: 300, y: 500 }],
                            toJSON: () => ({
                                id: 'm1',
                                shapes: [],
                                anchors: [{ name: 'top', x: 300, y: 500 }]
                            })
                        }
                    ]
                }
            ]
        };

        await discoverCompileFilters();
        const prepared = await prepareCompileFilters(['beh-ar']);

        expect(prepared.features).toBe('pos beh-ar <0 0 0 0>;');
        // Overlapping (beh-ar, m1) must be merged in place (single entry), not duplicated.
        const behUpdates = prepared.drawingUpdates.filter(
            (u) => u.glyphName === 'beh-ar' && u.layerId === 'm1'
        );
        expect(behUpdates).toHaveLength(1);
        expect(behUpdates[0].layerData).toEqual({
            id: 'm1',
            shapes: [{ id: 'filtered-path', nodes: [] }],
            anchors: [{ name: 'top', x: 235, y: 500 }]
        });

        // Non-overlapping shift (teh-ar, m1) still produces its own shifted entry.
        const tehUpdates = prepared.drawingUpdates.filter(
            (u) => u.glyphName === 'teh-ar' && u.layerId === 'm1'
        );
        expect(tehUpdates).toHaveLength(1);
        expect(tehUpdates[0].layerData.anchors).toEqual([
            { name: 'top', x: 285, y: 500 }
        ]);
    });

    test('#1876.7: fingerprintFontJson is shared via font-json-fingerprint.ts and re-exported from font-compilation.ts', () => {
        expect(reexportedFingerprintFontJson).toBe(sharedFingerprintFontJson);
        const fp = reexportedFingerprintFontJson('{"upm":1000,"glyphs":[]}');
        expect(fp.startsWith(FONT_JSON_FINGERPRINT_PREFIX)).toBe(true);
        expect(fp).toBe(sharedFingerprintFontJson('{"upm":1000,"glyphs":[]}'));

        const workerSource = fs.readFileSync(
            path.join(__dirname, '../js/fontc-worker.ts'),
            'utf8'
        );
        expect(workerSource).toMatch(
            /import\s*\{\s*fingerprintFontJson\s*\}\s*from\s*'\.\/font-json-fingerprint'/
        );
        expect(workerSource).not.toMatch(/function\s+fingerprintFontJson\s*\(/);
    });
});
