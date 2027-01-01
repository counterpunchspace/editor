describe('Cycle 49 Wave 1 — TS App, Codepoint Peak (< 100ms) & JSON-Purge fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowSync;
        delete window.patchSyncEngine;
        delete window.fontManager;
    });

    describe('PM-23: deriveCachedSubsetGlyphsFromText tracks fontModel.topologyVersion', () => {
        test('invalidates cached editing subset when fontModel.topologyVersion increments without _sparseTopologyVersion bump', () => {
            const fontManager = require('../js/font-manager').default;
            const origLastDerived = fontManager._lastDerivedTextSubset;
            const origSparseTopologyVersion =
                fontManager._sparseTopologyVersion;

            let modelTopologyVersion = 1;
            const fakeFontModel = {
                get topologyVersion() {
                    return modelTopologyVersion;
                }
            };
            jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
                fontModel: fakeFontModel
            });
            const deriveSpy = jest
                .spyOn(fontManager, 'deriveSubsetGlyphsFromText')
                .mockImplementationOnce(() => ['A', 'B'])
                .mockImplementationOnce(() => ['A', 'B', 'C']);

            try {
                fontManager._lastDerivedTextSubset = null;
                fontManager._sparseTopologyVersion = 7;

                // First call populates cache
                expect(
                    fontManager.deriveCachedSubsetGlyphsFromText('AB')
                ).toEqual(['A', 'B']);
                expect(deriveSpy).toHaveBeenCalledTimes(1);

                // Same _sparseTopologyVersion AND same modelTopologyVersion => cache hit
                expect(
                    fontManager.deriveCachedSubsetGlyphsFromText('AB')
                ).toEqual(['A', 'B']);
                expect(deriveSpy).toHaveBeenCalledTimes(1);

                // Local pure glyph add bumps fontModel.topologyVersion without bumping _sparseTopologyVersion
                modelTopologyVersion = 2;
                expect(
                    fontManager.deriveCachedSubsetGlyphsFromText('AB')
                ).toEqual(['A', 'B', 'C']);
                expect(deriveSpy).toHaveBeenCalledTimes(2);
            } finally {
                fontManager._lastDerivedTextSubset = origLastDerived;
                fontManager._sparseTopologyVersion = origSparseTopologyVersion;
            }
        });
    });

    describe('CW-22: < 100ms Codepoint Peak Gate', () => {
        test('shouldInvalidateLayoutClosureForCommittedEntries exempts pure codepoint paths', () => {
            const {
                shouldInvalidateLayoutClosureForCommittedEntries
            } = require('../js/committed-change-policy');

            expect(
                shouldInvalidateLayoutClosureForCommittedEntries([
                    {
                        op: 'set',
                        path: 'glyphs.A.codepoints',
                        oldValue: [0x0041],
                        newValue: [0x0041, 0xe001],
                        workerReplayTargets: []
                    }
                ])
            ).toBe(false);

            expect(
                shouldInvalidateLayoutClosureForCommittedEntries([
                    {
                        op: 'set',
                        path: 'glyphs:A:codepoints',
                        oldValue: [0x0041],
                        newValue: [0x0041, 0xe001],
                        workerReplayTargets: []
                    }
                ])
            ).toBe(false);

            // Other glyph-level metadata paths still invalidate layout closure
            expect(
                shouldInvalidateLayoutClosureForCommittedEntries([
                    {
                        op: 'set',
                        path: 'glyphs.A.export',
                        oldValue: true,
                        newValue: false,
                        workerReplayTargets: []
                    }
                ])
            ).toBe(true);
        });

        test('change-bridge-init skips merging nonGlyphChangeHints from cache-neutral shards into unified batch', async () => {
            const forwardedCalls = [];
            const bumpSparseTopologyVersion = jest.fn();
            const {
                fontCompilation,
                fullFontCompilation
            } = require('../js/font-compilation');
            jest.spyOn(
                fontCompilation,
                'isSharedMemoryUnifiedMode'
            ).mockReturnValue(true);
            jest.spyOn(
                fullFontCompilation,
                'isSharedMemoryUnifiedMode'
            ).mockReturnValue(true);
            jest.spyOn(
                fullFontCompilation,
                'mirrorYjsUpdate'
            ).mockResolvedValue(undefined);
            jest.spyOn(
                fontCompilation,
                'scheduleReplaceWorkerDocument'
            ).mockImplementation(() => {});
            jest.spyOn(
                fontCompilation,
                'seedWorkerFromSharedMemory'
            ).mockResolvedValue(undefined);
            jest.spyOn(
                fullFontCompilation,
                'hasSeededWorkerDocuments'
            ).mockReturnValue(false);

            window.fontManager = {
                forwardWorkerYjsUpdate: jest.fn(
                    async (_update, changedGlyphs, options) => {
                        forwardedCalls.push({ changedGlyphs, ...options });
                    }
                ),
                bumpSparseTopologyVersion,
                clearPendingFusedPreviewOverlay: jest.fn()
            };

            require('../js/change-bridge-init');
            const detail = {
                path: 'cw22-test.babelfont',
                babelfontData: {
                    format_version: 1,
                    upm: 1000,
                    axes: [],
                    masters: [{ id: 'm1', name: 'Regular', location: {} }],
                    glyphs: [
                        {
                            name: 'A',
                            codepoints: [65],
                            layers: [
                                {
                                    id: 'm1',
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'm1'
                                    },
                                    width: 600,
                                    shapes: []
                                }
                            ]
                        }
                    ]
                }
            };
            window.dispatchEvent(new CustomEvent('fontModelReady', { detail }));
            const bridge = window.patchSyncEngine;
            expect(bridge).toBeTruthy();

            const cb = bridge._yjsWorkerCallback;
            expect(typeof cb).toBe('function');

            // 2-shard uiBatch: glyph:A codepoint edit + revision-only cache-neutral shard
            const uiBatch = { id: 'cw22-batch-1', count: 2 };
            cb(
                new Uint8Array([1]),
                [
                    {
                        op: 'set',
                        path: 'glyphs.A.codepoints',
                        oldValue: [65],
                        newValue: [65, 0xe001],
                        glyphRenames: [],
                        workerReplayTargets: []
                    }
                ],
                'glyph:A',
                { origin: 'local', uiBatch }
            );
            cb(
                new Uint8Array([2]),
                [
                    {
                        op: 'set',
                        path: 'glyphRevisions.A',
                        oldValue: 1,
                        newValue: 2,
                        glyphRenames: [],
                        workerReplayTargets: []
                    }
                ],
                'font',
                { origin: 'local', uiBatch }
            );

            await Promise.resolve();
            expect(forwardedCalls.length).toBe(1);
            expect(forwardedCalls[0].documentId).toBe('glyph:A');
            expect(forwardedCalls[0].invalidateLayoutClosure).toBe(false);
            expect(forwardedCalls[0].nonGlyphChangeHints).toEqual([]);
        });
    });

    describe('PM-24: outline-editor JSON purge skips redundant cloning', () => {
        test('recomputeLiveMetricsAndCompositesDuringDrag skips cloneJsonValue when RustDoc revision is unchanged during runRecomposePass', () => {
            const rustDocStore = require('../js/rust-doc-store');
            const restingDrawing = require('../js/resting-drawing-json');
            const babelfontModel = require('../js/babelfont-model');
            const fontManager = require('../js/font-manager').default;
            const {
                OutlineEditor
            } = require('../js/glyph-canvas/outline-editor');

            let mockRevision = 10;
            jest.spyOn(rustDocStore, 'getRustDocHandle').mockImplementation(
                (v) => (v && v.__rustHandle ? v.__rustHandle : null)
            );
            jest.spyOn(rustDocStore, 'getRustDocRevision').mockImplementation(
                () => mockRevision
            );
            const cloneSpy = jest
                .spyOn(babelfontModel, 'cloneJsonValue')
                .mockImplementation((v) => JSON.parse(JSON.stringify(v)));
            const applyRestingSpy = jest
                .spyOn(
                    restingDrawing,
                    'applyRestingShapeGeometryToEditorDrawing'
                )
                .mockImplementation(() => {});

            const rawDrawing = {
                __rustHandle: 42,
                id: 'm1',
                master: { master: 'm1' },
                width: 600,
                shapes: []
            };
            const drawingModel = {
                id: 'm1',
                toJSON: () => rawDrawing,
                invalidateShapeCache: jest.fn()
            };
            const fakeGlyph = {
                findDrawingById: () => drawingModel
            };
            const fakeFontModel = {
                findGlyph: () => fakeGlyph,
                collectMetricsKeyDependentGlyphs: () => [],
                collectComponentDependentGlyphs: () => []
            };
            jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
                fontModel: fakeFontModel
            });

            const editor = Object.create(OutlineEditor.prototype);
            editor.drawingData = {
                id: 'm1',
                width: 600,
                shapes: [],
                isInterpolated: false
            };
            editor.selectedDrawingId = 'm1';
            editor.getCurrentDrawingDataFromStack = () => editor.drawingData;
            editor.getCurrentDrawingId = () => 'm1';
            editor.parseGlyphStack = () => [{ glyphName: 'A' }];
            editor.getAuthoringGlyphName = (n) => n;
            editor.getDirectSidebearingsForDrawingData = () => ({
                lsb: 50,
                rsb: 50
            });
            editor.getEditModeAdvanceRightLockScreenPosition = () => null;
            editor.syncWorkingDrawingDataToModel = jest.fn();
            editor.collectLiveAdvanceWidths = () => new Map([['A', 600]]);
            editor.recomputeMetricsKeysForGlyph = jest.fn(() => []);
            editor.inferEditedSideFromSidebearingDelta = () => null;
            editor.computeLiveAdvanceDeltas = () => new Map();
            editor._getAdjacentSnapCandidateWidthDeltas = () => new Map();
            editor.glyphCanvas = {
                getCurrentGlyphName: () => 'A',
                updateLiveGlyphAdvanceWidths: jest.fn()
            };

            // Case 1: RustDoc revision unchanged during runRecomposePass -> skip cloneJsonValue
            cloneSpy.mockClear();
            applyRestingSpy.mockClear();
            editor.applyMetricsKeysToCurrentEditedDrawing(false);
            expect(cloneSpy).not.toHaveBeenCalled();
            expect(applyRestingSpy).not.toHaveBeenCalled();

            // Case 2: RustDoc revision increments during runRecomposePass -> clone & apply
            editor.recomputeMetricsKeysForGlyph = jest.fn(() => {
                mockRevision += 1;
                return ['A'];
            });
            editor.applyMetricsKeysToCurrentEditedDrawing(false);
            expect(cloneSpy).toHaveBeenCalledWith(rawDrawing);
            expect(applyRestingSpy).toHaveBeenCalledTimes(1);
        });

        test('syncWorkingDrawingDataToModel and _reconcileDrawingBeforeDragSave skip re-cloning anchors/guides when already reconciled', () => {
            const babelfontModel = require('../js/babelfont-model');
            const {
                OutlineEditor
            } = require('../js/glyph-canvas/outline-editor');
            const cloneSpy = jest
                .spyOn(babelfontModel, 'cloneJsonValue')
                .mockImplementation((v) => JSON.parse(JSON.stringify(v)));

            const editor = Object.create(OutlineEditor.prototype);
            const storedJson = {
                width: 600,
                anchors: [{ name: 'top', x: 100, y: 700 }],
                guides: [{ pos: { x: 0, y: 500, angle: 0 } }]
            };
            editor.resolveCurrentWorkingDrawingWritePolicy = () => ({
                effectiveDragType: 'node',
                writeMetrics: true,
                writeShapes: true,
                writeAnchors: false,
                writeGuides: false,
                writeFormatSpecific: false,
                reconcileFromStored: {
                    width: true,
                    anchors: true,
                    shapes: false,
                    guides: true,
                    metadata: false,
                    formatSpecific: false
                }
            });
            editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave = jest.fn(
                (currentDrawingData) => {
                    currentDrawingData.anchors = [
                        { name: 'top', x: 100, y: 700 }
                    ];
                    currentDrawingData.guides = [
                        { pos: { x: 0, y: 500, angle: 0 } }
                    ];
                    return storedJson;
                }
            );

            const drawingModel = {
                toJSON: () => storedJson,
                syncFromEditorDrawingData: jest.fn(),
                invalidateShapeCache: jest.fn()
            };
            const currentDrawingData = { width: 550, shapes: [] };

            cloneSpy.mockClear();
            editor.syncWorkingDrawingDataToModel(
                currentDrawingData,
                drawingModel,
                { reconcilePendingRemote: true }
            );
            expect(cloneSpy).not.toHaveBeenCalled();

            cloneSpy.mockClear();
            editor._reconcileDrawingBeforeDragSave(
                currentDrawingData,
                drawingModel
            );
            expect(cloneSpy).not.toHaveBeenCalled();
        });
    });

    describe('PM-25: broadcastLinkedLivePreview ref dedupe & rust-kernel typed variations', () => {
        test('broadcastLinkedLivePreview clones shared overlay/model layerData once', () => {
            const babelfontModel = require('../js/babelfont-model');
            const fontManager = require('../js/font-manager').default;
            const cloneSpy = jest
                .spyOn(babelfontModel, 'cloneJsonValue')
                .mockImplementation((v) => ({ ...v, __cloned: true }));

            const sharedProxy = { id: 'm1', width: 600, shapes: [] };
            const queuedPayloads = [];
            window.windowSync = {
                hasLinkedPeers: () => true,
                queueLivePreview: (payload) => queuedPayloads.push(payload)
            };
            const origStaged = fontManager._stagedLinkedPreview;
            jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
                fontModel: {
                    findGlyph: () => ({
                        findDrawingById: () => ({
                            isAutomaticAlignedDrawing: () => false,
                            toJSON: () => sharedProxy
                        })
                    })
                }
            });
            fontManager._stagedLinkedPreview = {
                updates: [
                    { glyphName: 'A', layerId: 'm1', layerData: sharedProxy }
                ],
                targets: null,
                stagedAt: Date.now()
            };

            try {
                fontManager.broadcastLinkedLivePreview(null);
                expect(cloneSpy).toHaveBeenCalledTimes(1);
                expect(queuedPayloads.length).toBe(1);
                expect(queuedPayloads[0].overlay[0].layerData).toBe(
                    queuedPayloads[0].model[0].layerData
                );
                expect(queuedPayloads[0].overlay[0].layerData).toEqual({
                    id: 'm1',
                    width: 600,
                    shapes: [],
                    __cloned: true
                });
            } finally {
                fontManager._stagedLinkedPreview = origStaged;
            }
        });

        test('rust-kernel setVariations uses harfrust_set_variations_typed when available and falls back to JSON otherwise', async () => {
            // Case 1: typed export available
            jest.resetModules();
            const typedCalls = [];
            const jsonCalls = [];
            jest.doMock('../wasm-dist/babelfont_fontc_web', () => ({
                __esModule: true,
                default: jest.fn(async () => ({})),
                harfrust_create_font: jest.fn(() => 7),
                harfrust_destroy_font: jest.fn(),
                harfrust_set_variations: jest.fn((id, json) =>
                    jsonCalls.push([id, json])
                ),
                harfrust_set_variations_typed: jest.fn((id, tags, vals) =>
                    typedCalls.push([id, Array.from(tags), Array.from(vals)])
                ),
                harfrust_shape: jest.fn(),
                harfrust_glyph_h_advance: jest.fn(),
                harfrust_glyph_to_path: jest.fn(),
                harfrust_glyph_name: jest.fn()
            }));

            let { ensureRustKernelReady } = require('../js/rust-kernel');
            let kernel = await ensureRustKernelReady();
            let compat = kernel.createHarfrustHbCompat();
            let font = compat.createFont({
                blob: { bytes: new Uint8Array([1, 2, 3]) }
            });

            font.setVariations({ wght: 700, wdth: 100 });
            expect(jsonCalls.length).toBe(0);
            expect(typedCalls.length).toBe(1);
            const expectedWght =
                ('w'.charCodeAt(0) << 24) |
                ('g'.charCodeAt(0) << 16) |
                ('h'.charCodeAt(0) << 8) |
                't'.charCodeAt(0);
            const expectedWdth =
                ('w'.charCodeAt(0) << 24) |
                ('d'.charCodeAt(0) << 16) |
                ('t'.charCodeAt(0) << 8) |
                'h'.charCodeAt(0);
            expect(typedCalls[0][0]).toBe(7);
            expect(typedCalls[0][1]).toEqual([
                expectedWght >>> 0,
                expectedWdth >>> 0
            ]);
            expect(typedCalls[0][2]).toEqual([700, 100]);

            // Identical repeat call is deduplicated
            font.setVariations({ wght: 700, wdth: 100 });
            expect(typedCalls.length).toBe(1);

            // Case 2: typed export absent -> falls back to JSON
            jest.resetModules();
            const fallbackJsonCalls = [];
            jest.doMock('../wasm-dist/babelfont_fontc_web', () => ({
                __esModule: true,
                default: jest.fn(async () => ({})),
                harfrust_create_font: jest.fn(() => 9),
                harfrust_destroy_font: jest.fn(),
                harfrust_set_variations: jest.fn((id, json) =>
                    fallbackJsonCalls.push([id, json])
                ),
                harfrust_shape: jest.fn(),
                harfrust_glyph_h_advance: jest.fn(),
                harfrust_glyph_to_path: jest.fn(),
                harfrust_glyph_name: jest.fn()
            }));

            ({ ensureRustKernelReady } = require('../js/rust-kernel'));
            kernel = await ensureRustKernelReady();
            compat = kernel.createHarfrustHbCompat();
            font = compat.createFont({
                blob: { bytes: new Uint8Array([4, 5]) }
            });
            font.setVariations({ wght: 500 });
            expect(fallbackJsonCalls).toEqual([[9, '{"wght":500}']]);
        });
    });

    describe('PM-26: babelfont-model kerning & features JSON purge', () => {
        test('renameGlyphs and deleteGlyphs skip snapshotting RustDoc kerning maps and features with 0 matching keys', () => {
            const rustDocStore = require('../js/rust-doc-store');
            const { Font } = require('../js/babelfont-model');

            const font = Font.fromData({
                format_version: 1,
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'm1',
                        name: 'Regular',
                        location: {},
                        kerning: {
                            'B:C': -40,
                            'D:E': -20
                        },
                        kerning_rtl: {}
                    }
                ],
                features: {
                    classes: {},
                    features: [['liga', { code: 'sub f i by f_i;' }]],
                    prefixes: {}
                },
                glyphs: [
                    {
                        name: 'A',
                        codepoints: [65],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 600,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'B',
                        codepoints: [66],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 600,
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            const snapshotPaths = [];
            const realSnapshot = rustDocStore.snapshotRustDocProxy;
            jest.spyOn(rustDocStore, 'snapshotRustDocProxy').mockImplementation(
                (proxy) => {
                    snapshotPaths.push(rustDocStore.getRustDocPath(proxy));
                    return realSnapshot(proxy);
                }
            );

            // Rename 'A' -> 'A.alt': neither kerning ('B:C', 'D:E') nor features ('sub f i by f_i;') mentions 'A'
            font.renameGlyphs([['A', 'A.alt']]);
            expect(
                snapshotPaths.some(
                    (p) =>
                        Array.isArray(p) &&
                        (p.includes('kerning') || p.includes('features'))
                )
            ).toBe(false);

            // Delete 'A.alt': still neither kerning nor features mentions 'A.alt'
            snapshotPaths.length = 0;
            font.deleteGlyphs(['A.alt']);
            expect(
                snapshotPaths.some(
                    (p) =>
                        Array.isArray(p) &&
                        (p.includes('kerning') || p.includes('features'))
                )
            ).toBe(false);
        });
    });
});
