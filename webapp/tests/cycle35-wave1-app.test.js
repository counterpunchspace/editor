const { Font } = require('../js/babelfont-model');
const {
    applyInktrapsToContours,
    invalidateInktrapEvalCache,
    setInktrapConfig,
    getInktrapConfig
} = require('../js/inktrap-engine');
const {
    createSyntheticOperationsFromRustDocHandles
} = require('../js/python-post-execution');
const rustDocStore = require('../js/rust-doc-store');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');

describe('Cycle 35 Wave 1 — App, Speed & Memory fixes', () => {
    describe('PM-295: top-level:glyphOrder preserves worker outlines in syncSharedFont', () => {
        test('font-manager.ts includes top-level:glyphOrder in isOutlinePreservingHint', () => {
            const fs = require('node:fs');
            const path = require('node:path');
            const src = fs.readFileSync(
                path.join(__dirname, '../js/font-manager.ts'),
                'utf8'
            );
            const match = src.match(
                /const isOutlinePreservingHint = [\s\S]*?;/
            );
            expect(match).not.toBeNull();
            expect(match[0]).toContain("h === 'top-level:glyphOrder'");
        });
    });

    describe('PM-296 part 2: FontInfoManager Automatic Inktraps reads live config & marks dirty without bridge', () => {
        test('toggle and number handlers read live config instead of stale render-time snapshot', () => {
            const { fontInfoManager } = require('../js/font-info');
            const font = new Font({
                format_version: 3,
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: {},
                        metrics: {}
                    }
                ],
                glyphs: []
            });
            setInktrapConfig(font, {
                enabled: true,
                angleThreshold: 80,
                depth: 36,
                endCapWidth: 14
            });

            const markDirty = jest.fn();
            const setEditingCompileContext = jest.fn();
            const prevFm = window.fontManager;
            const prevBridge = window.patchSyncEngine;
            const prevModel = window.currentFontModel;
            window.patchSyncEngine = undefined;
            window.currentFontModel = font;
            window.fontManager = {
                currentFont: { markDirty, fontModel: font },
                setEditingCompileContext
            };
            try {
                const mgr = Object.create(
                    Object.getPrototypeOf(fontInfoManager)
                );
                mgr.paintCompileFilters = jest.fn();
                const card = mgr.renderBuiltInInktrapFilterCard(font);

                // Mutate angleThreshold externally after the card was rendered
                setInktrapConfig(font, {
                    enabled: true,
                    angleThreshold: 105,
                    depth: 36,
                    endCapWidth: 14
                });

                // Change depth input -> must preserve live angleThreshold (105), NOT stale 80
                const inputs = card.querySelectorAll('input[type="number"]');
                expect(inputs.length).toBeGreaterThanOrEqual(3);
                inputs[1].value = '50';
                inputs[1].dispatchEvent(new Event('change'));

                const updated = getInktrapConfig(font);
                expect(updated.depth).toBe(50);
                expect(updated.angleThreshold).toBe(105);
                expect(markDirty).toHaveBeenCalledWith('compile-filter');
                expect(setEditingCompileContext).toHaveBeenCalledWith(
                    'compile-filter',
                    null
                );
            } finally {
                window.fontManager = prevFm;
                window.patchSyncEngine = prevBridge;
                window.currentFontModel = prevModel;
            }
        });
    });

    describe('PM-297: Path node mutations read pen data once and skip sync on non-pen paths', () => {
        test('non-pen Path skips _syncPenPointsAfterNodeMutation on insertNode and set nodes', () => {
            const font = new Font({
                format_version: 3,
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: {},
                        metrics: {}
                    }
                ],
                glyphs: [
                    {
                        name: 'a',
                        category: 'Base',
                        codepoints: [97],
                        exported: true,
                        layers: [
                            {
                                id: 'M1',
                                width: 500,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                shapes: [
                                    {
                                        nodes: [
                                            { x: 0, y: 0, nodetype: 'Line' },
                                            { x: 200, y: 0, nodetype: 'Line' },
                                            { x: 200, y: 500, nodetype: 'Line' }
                                        ],
                                        closed: true
                                    }
                                ]
                            }
                        ]
                    }
                ]
            });
            const path = font.findGlyph('a').findDrawingById('M1').paths[0];
            const spy = jest.spyOn(path, '_syncPenPointsAfterNodeMutation');
            path.insertNode(1, 100, 0, 'Line', false);
            path.nodes = [
                { x: 0, y: 0, nodetype: 'Line' },
                { x: 100, y: 0, nodetype: 'Line' },
                { x: 200, y: 0, nodetype: 'Line' }
            ];
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
        });
    });

    describe('PM-298 JS side: createSyntheticOperationsFromRustDocHandles uses doc_diff_changed_glyph_names fast path', () => {
        let backendSpy;
        afterEach(() => {
            backendSpy?.mockRestore();
            backendSpy = undefined;
        });

        test('only reads doc_get_path_json for glyphs returned by doc_diff_changed_glyph_names', () => {
            const beforeGlyphs = [
                { name: 'a', layers: [{ id: 'M1', width: 500 }] },
                { name: 'b', layers: [{ id: 'M1', width: 500 }] },
                { name: 'c', layers: [{ id: 'M1', width: 500 }] }
            ];
            const afterGlyphs = [
                { name: 'a', layers: [{ id: 'M1', width: 500 }] },
                { name: 'b', layers: [{ id: 'M1', width: 550 }] },
                { name: 'c', layers: [{ id: 'M1', width: 500 }] }
            ];
            const docGetPathJson = jest.fn((handle, pathJson) => {
                const path = JSON.parse(pathJson);
                if (path[0] === 'glyphs' && typeof path[1] === 'number') {
                    const list = handle === 1 ? beforeGlyphs : afterGlyphs;
                    return JSON.stringify(list[path[1]]);
                }
                return null;
            });
            const docDiffChangedGlyphNames = jest.fn(() =>
                JSON.stringify([{ name: 'b', beforeIndex: 1, afterIndex: 1 }])
            );
            backendSpy = jest
                .spyOn(rustDocStore, 'getRustDocBackend')
                .mockReturnValue({
                    doc_glyph_count: () => 3,
                    doc_meta_revision: () => 1,
                    doc_get_path_json: docGetPathJson,
                    doc_diff_changed_glyph_names: docDiffChangedGlyphNames
                });

            const ops = createSyntheticOperationsFromRustDocHandles(1, 2, 1, {
                glyphs: afterGlyphs
            });
            expect(docDiffChangedGlyphNames).toHaveBeenCalledWith(1, 2);
            // Only glyph index 1 ('b') should be serialized from before & after — NOT index 0 ('a') or 2 ('c')!
            const glyphReads = docGetPathJson.mock.calls
                .map(([, p]) => JSON.parse(p))
                .filter((p) => p[0] === 'glyphs');
            expect(glyphReads).toEqual([
                ['glyphs', 1],
                ['glyphs', 1]
            ]);
            expect(ops.length).toBeGreaterThan(0);
        });
    });

    describe('PM-302: inktrap EVAL_CACHE LRU bound, fontLoaded invalidation, and OutlineEditor unlinkedDrawingIdsByGlyphName clear', () => {
        let backendSpy;
        afterEach(() => {
            backendSpy?.mockRestore();
            backendSpy = undefined;
            invalidateInktrapEvalCache();
        });

        test('caches inktrap evaluation with LRU eviction at 64 and clears on fontLoaded', () => {
            const evalFn = jest.fn((inputJson) => {
                const parsed = JSON.parse(inputJson);
                return JSON.stringify({ contours: parsed.contours });
            });
            backendSpy = jest
                .spyOn(rustDocStore, 'getRustDocBackend')
                .mockReturnValue({ evaluate_inktraps_json: evalFn });
            const font = {
                format_specific: {
                    'com.counterpunch.inktraps': {
                        enabled: true,
                        angleThreshold: 90,
                        depth: 30,
                        endCapWidth: 12
                    }
                }
            };
            const makeContour = (x) => [
                {
                    closed: true,
                    nodes: [
                        { x, y: 0, nodetype: 'Line', smooth: false },
                        { x: x + 100, y: 0, nodetype: 'Line', smooth: false },
                        { x: x + 50, y: 100, nodetype: 'Line', smooth: false }
                    ]
                }
            ];

            // Fill cache with 64 entries and verify hit on entry 0
            for (let i = 0; i < 64; i += 1) {
                applyInktrapsToContours(makeContour(i), font, 'M1');
            }
            expect(evalFn).toHaveBeenCalledTimes(64);
            applyInktrapsToContours(makeContour(0), font, 'M1');
            expect(evalFn).toHaveBeenCalledTimes(64); // LRU hit promotes 0!

            // Adding 65th entry evicts 1 (oldest), keeping 0
            applyInktrapsToContours(makeContour(64), font, 'M1');
            expect(evalFn).toHaveBeenCalledTimes(65);
            applyInktrapsToContours(makeContour(0), font, 'M1');
            expect(evalFn).toHaveBeenCalledTimes(65); // 0 still cached
            applyInktrapsToContours(makeContour(1), font, 'M1');
            expect(evalFn).toHaveBeenCalledTimes(66); // 1 was evicted

            // fontLoaded event clears the cache
            window.dispatchEvent(new Event('fontLoaded'));
            applyInktrapsToContours(makeContour(0), font, 'M1');
            expect(evalFn).toHaveBeenCalledTimes(67);
        });

        test('OutlineEditor.clearDrawingSelectionStateCache clears unlinkedDrawingIdsByGlyphName', () => {
            const editor = Object.create(OutlineEditor.prototype);
            editor.drawingSelectionStateByKey = new Map([['a::M1', {}]]);
            editor.unlinkedDrawingIdsByGlyphName = new Map([
                ['a', new Set(['M2'])]
            ]);
            editor.clearDrawingSelectionStateCache();
            expect(editor.drawingSelectionStateByKey.size).toBe(0);
            expect(editor.unlinkedDrawingIdsByGlyphName.size).toBe(0);
        });
    });
});
