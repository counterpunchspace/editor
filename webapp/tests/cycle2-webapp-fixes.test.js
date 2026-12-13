const { Font } = require('../js/babelfont-model.ts');
const { DrawingDataNormalizer } = require('../js/drawing-data-normalizer.ts');
const {
    createRustDocRootView,
    getRustDocBackend,
    getRustDocHandle,
    openRustDoc,
    closeRustDoc
} = require('../js/rust-doc-store.ts');

function makeFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: { 'A:V': -30 }
            }
        ],
        instances: [],
        glyphOrder: ['A', 'B', 'C'],
        glyphCatalog: {
            'g-a': {
                glyphId: 'g-a',
                name: 'A',
                codepoints: [65],
                generation: 1
            },
            'g-b': {
                glyphId: 'g-b',
                name: 'B',
                codepoints: [66],
                generation: 1
            },
            'g-c': {
                glyphId: 'g-c',
                name: 'C',
                codepoints: [67],
                generation: 1
            },
            'g-deleted': {
                glyphId: 'g-deleted',
                name: 'DeletedGlyph',
                codepoints: [68],
                deleted: true,
                generation: 1
            }
        },
        glyphs: [
            {
                id: 'g-a',
                name: 'A',
                codepoints: [65],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-A',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 0, nodetype: 'Line' }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [{ name: 'top', x: 300, y: 700 }],
                        guides: [],
                        format_specific: { tag: 'orig' }
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'B',
                codepoints: [66],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-B',
                        width: 620,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 2 Webapp Fixes', () => {
    describe('PM-11: DrawingDataNormalizer detaches live RustDoc Proxies', () => {
        test('detaches full RustDoc drawing proxy so mutations never leak back into RustDoc', () => {
            const handle = openRustDoc(makeFontData());
            try {
                const doc = createRustDocRootView(handle);
                const liveDrawingProxy = doc.glyphs[0].layers[0];
                expect(getRustDocHandle(liveDrawingProxy)).toBe(handle);

                const normalized = DrawingDataNormalizer.normalize(
                    liveDrawingProxy,
                    false
                );
                expect(getRustDocHandle(normalized)).toBeNull();
                expect(getRustDocHandle(normalized.shapes)).toBeNull();
                expect(getRustDocHandle(normalized.shapes[0])).toBeNull();
                expect(getRustDocHandle(normalized.shapes[0].nodes)).toBeNull();
                expect(getRustDocHandle(normalized.anchors)).toBeNull();
                expect(getRustDocHandle(normalized.format_specific)).toBeNull();

                normalized.shapes[0].nodes[0].x = 999;
                normalized.format_specific.tag = 'mutated';

                expect(doc.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(0);
                expect(doc.glyphs[0].layers[0].format_specific.tag).toBe(
                    'orig'
                );
            } finally {
                closeRustDoc(handle);
            }
        });

        test('detaches nested RustDoc shapes proxy inside a plain wrapper object', () => {
            const handle = openRustDoc(makeFontData());
            try {
                const doc = createRustDocRootView(handle);
                const liveDrawingProxy = doc.glyphs[0].layers[0];
                const plainWrapper = {
                    id: 'L-A',
                    width: 600,
                    shapes: liveDrawingProxy.shapes,
                    anchors: liveDrawingProxy.anchors
                };
                expect(getRustDocHandle(plainWrapper)).toBeNull();
                expect(getRustDocHandle(plainWrapper.shapes)).toBe(handle);

                const normalized = DrawingDataNormalizer.normalize(
                    plainWrapper,
                    false
                );
                expect(getRustDocHandle(normalized.shapes)).toBeNull();
                expect(getRustDocHandle(normalized.shapes[0])).toBeNull();
                expect(getRustDocHandle(normalized.shapes[0].nodes)).toBeNull();
                expect(getRustDocHandle(normalized.anchors)).toBeNull();

                normalized.shapes[0].nodes[0].x = 777;
                expect(doc.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(0);
            } finally {
                closeRustDoc(handle);
            }
        });
    });

    describe('PM-12: Stale glyph.codepoints reads after mutation + read-window reset', () => {
        test('bypasses glyphCatalog shortcut for mutated glyph codepoints across read-window resets', () => {
            const handle = openRustDoc(makeFontData());
            const backend = getRustDocBackend();
            try {
                const doc = createRustDocRootView(handle);
                // Warm catalog shortcut first
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([65]);
                expect(Array.from(doc.glyphs[1].codepoints)).toEqual([66]);

                // Mutate glyph 0 codepoints directly
                doc.glyphs[0].codepoints = [999];
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([999]);

                // Force a read-window reset by bumping Rust doc revision directly
                backend.doc_set_f64(handle, '["upm"]', 2000);

                // Must still read [999] from Rust, NOT stale [65] from glyphCatalog
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([999]);
                // Unmodified glyph 1 still reads [66]
                expect(Array.from(doc.glyphs[1].codepoints)).toEqual([66]);

                // Also test array push mutation on codepoints + revision bump
                doc.glyphs[1].codepoints.push(1066);
                backend.doc_set_f64(handle, '["upm"]', 2048);
                expect(Array.from(doc.glyphs[1].codepoints)).toEqual([
                    66, 1066
                ]);

                // Also test deleteProperty on codepoints + revision bump
                delete doc.glyphs[0].codepoints;
                backend.doc_set_f64(handle, '["upm"]', 1000);
                expect(doc.glyphs[0].codepoints).toBeUndefined();
            } finally {
                closeRustDoc(handle);
            }
        });
    });

    describe('PM-13: Guarded Font.shape and safeJsonStringify in RustDoc array push', () => {
        test('Font.shape returns [] without calling wasm doc_shape on empty or non-string text', () => {
            const font = new Font(makeFontData());
            const backend = getRustDocBackend();
            const shapeSpy = jest.spyOn(backend, 'doc_shape');
            try {
                expect(font.shape('')).toEqual([]);
                expect(font.shape(null)).toEqual([]);
                expect(font.shape(undefined)).toEqual([]);
                expect(font.shape(12345)).toEqual([]);
                expect(shapeSpy).not.toHaveBeenCalled();
            } finally {
                shapeSpy.mockRestore();
                font.close();
            }
        });

        test('RustDoc array push handles undefined, functions, and cyclic objects safely', () => {
            const handle = openRustDoc(makeFontData());
            try {
                const doc = createRustDocRootView(handle);
                const guides = doc.glyphs[0].layers[0].guides;

                guides.push(undefined);
                guides.push(() => {});
                const cyclic = { name: 'g1' };
                cyclic.self = cyclic;
                guides.push(cyclic);

                expect(guides.length).toBe(3);
                expect(guides[0]).toBeNull();
                expect(guides[1]).toBeNull();
                expect(guides[2].name).toBe('g1');
                expect(guides[2].self).toBeUndefined();
            } finally {
                closeRustDoc(handle);
            }
        });
    });

    describe('PM-14: No duplicate JSON.stringify on RustDocStore object/array writes', () => {
        test('serializes written plain object/array only once when patching warm read window', () => {
            const handle = openRustDoc(makeFontData());
            try {
                const doc = createRustDocRootView(handle);
                // Warm both glyph 0 and masters in read window
                expect(doc.glyphs[0].layers[0].width).toBe(600);
                expect(doc.masters[0].kerning['A:V']).toBe(-30);

                const payload = { customKey: 'unique-pm14-payload', n: 42 };
                const kernPayload = { 'A:V': -55 };

                const stringifySpy = jest.spyOn(JSON, 'stringify');
                try {
                    doc.glyphs[0].layers[0].format_specific = payload;
                    const payloadCalls = stringifySpy.mock.calls.filter(
                        (args) => args[0] === payload
                    );
                    expect(payloadCalls.length).toBe(1);

                    doc.masters[0].kerning = kernPayload;
                    const kernCalls = stringifySpy.mock.calls.filter(
                        (args) => args[0] === kernPayload
                    );
                    expect(kernCalls.length).toBe(1);
                } finally {
                    stringifySpy.mockRestore();
                }

                // Mutating original objects must not mutate warm read window
                payload.customKey = 'mutated';
                kernPayload['A:V'] = 0;
                expect(doc.glyphs[0].layers[0].format_specific.customKey).toBe(
                    'unique-pm14-payload'
                );
                expect(doc.masters[0].kerning['A:V']).toBe(-55);
            } finally {
                closeRustDoc(handle);
            }
        });
    });

    describe('PM-15: Zero-Proxy _allKnownGlyphNames and _listSparseCatalogGlyphs', () => {
        test('uses doc_glyph_names_json and unwrapped glyphCatalog for inventory queries', () => {
            const font = new Font(makeFontData());
            const backend = getRustDocBackend();
            const namesSpy = jest.spyOn(backend, 'doc_glyph_names_json');
            try {
                const allNames = font._allKnownGlyphNames();
                expect(namesSpy).toHaveBeenCalledWith(font._docHandle);
                expect(Array.from(allNames).sort()).toEqual(['A', 'B', 'C']);

                const sparse = font._listSparseCatalogGlyphs();
                expect(sparse).toEqual([{ name: 'C', codepoints: [67] }]);
            } finally {
                namesSpy.mockRestore();
                font.close();
            }
        });
    });

    describe('CW-17: handleSyncSharedFontMessage resets worker sentinels', () => {
        test('always clears fingerprint & preview sentinels on syncSharedFont, and clears mainClosure when layoutClosureCleared is true', async () => {
            const posted = [];
            const origPostMessage = global.self?.postMessage;
            const origOnMessage = global.self?.onmessage;
            const origSAB = global.SharedArrayBuffer;

            if (typeof global.SharedArrayBuffer === 'undefined') {
                global.SharedArrayBuffer = ArrayBuffer;
            }
            global.self.postMessage = (msg) => {
                posted.push(msg);
            };

            const mockStoreFont = jest.fn();
            const mockSyncSharedFont = jest.fn();
            const mockPrimeMain = jest.fn(() => 2);
            const mockCompileMain = jest.fn(() => new Uint8Array([0, 1, 0, 0]));
            const mockApplyPreviewLayerOverlay = jest.fn(() =>
                JSON.stringify({
                    changedGlyphs: ['a'],
                    changedLayerIds: ['l0']
                })
            );
            const mockPrimePreview = jest.fn(() => 2);
            const mockCompilePreview = jest.fn(
                () => new Uint8Array([0, 1, 0, 0])
            );

            try {
                jest.isolateModules(() => {
                    jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                        __esModule: true,
                        default: jest.fn(async () => undefined),
                        version: jest.fn(() => 'test-1.0'),
                        store_font: mockStoreFont,
                        sync_shared_font_on_worker: mockSyncSharedFont,
                        prime_layout_closure_cache: mockPrimeMain,
                        compile_cached_font_from_last_layout_closure:
                            mockCompileMain,
                        apply_preview_layer_overlay:
                            mockApplyPreviewLayerOverlay,
                        clear_preview_layer_overlay: jest.fn(),
                        set_preview_kerning_overlay: jest.fn(() =>
                            JSON.stringify({ count: 0 })
                        ),
                        clear_preview_kerning_overlay: jest.fn(),
                        prime_preview_layout_closure_cache: mockPrimePreview,
                        adopt_preview_layout_closure_from_last: jest.fn(
                            () => false
                        ),
                        compile_preview_cached_font_from_last_layout_closure:
                            mockCompilePreview,
                        set_compile_feature_overlay: jest.fn(),
                        reset_ydoc_set: jest.fn()
                    }));

                    require('../js/fontc-worker.ts');
                });

                // 1. Initialize worker
                await global.self.onmessage({ data: { type: 'init', id: 1 } });

                // 2. Store font JSON (caches fingerprint); second identical call dedups
                await global.self.onmessage({
                    data: {
                        type: 'storeFontJson',
                        id: 2,
                        babelfontJson: '{"upm":1000}'
                    }
                });
                expect(mockStoreFont).toHaveBeenCalledTimes(1);
                await global.self.onmessage({
                    data: {
                        type: 'storeFontJson',
                        id: 21,
                        babelfontJson: '{"upm":1000}'
                    }
                });
                expect(mockStoreFont).toHaveBeenCalledTimes(1);

                // 3. Prime main closure via compile
                await global.self.onmessage({
                    data: {
                        type: 'compileEditingCached',
                        id: 3,
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetKey: 'a',
                        layoutClosureKey: 'a\u001e',
                        subsetGlyphs: ['a']
                    }
                });
                expect(mockPrimeMain).toHaveBeenCalledTimes(1);

                // 4. Prime preview closure via previewOverlayAndCompile
                await global.self.onmessage({
                    data: {
                        type: 'previewOverlayAndCompile',
                        id: 4,
                        overlayLayers: {
                            layerUpdates: [
                                { glyphName: 'a', layerId: 'l0', layerData: {} }
                            ],
                            changedGlyphs: ['a'],
                            layerTargets: [{ glyphName: 'a', layerId: 'l0' }],
                            invalidateLayoutClosure: false
                        },
                        compileRequest: {
                            babelfontJson: '__incremental_drawing__',
                            options: {},
                            subsetKey: 'a',
                            layoutClosureKey: 'a\u001e',
                            subsetGlyphs: ['a'],
                            fontRevisionKey: 'rev-1',
                            _compileSource: 'mouse-drag'
                        }
                    }
                });
                expect(mockPrimePreview).toHaveBeenCalledTimes(1);

                // 5. syncSharedFont with glyph-only delta & layoutClosureCleared=false:
                //    must clear fingerprint & preview sentinels, but keep mainClosure warm
                mockSyncSharedFont.mockReturnValueOnce(
                    JSON.stringify({
                        epoch: 2,
                        changedGlyphs: ['a'],
                        layoutClosureCleared: false
                    })
                );
                await global.self.onmessage({
                    data: {
                        type: 'syncSharedFont',
                        id: 5,
                        changedGlyphs: ['a'],
                        metaChanged: false
                    }
                });

                // Main compile should reuse warm mainClosure (still 1 call)
                await global.self.onmessage({
                    data: {
                        type: 'compileEditingCached',
                        id: 6,
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetKey: 'a',
                        layoutClosureKey: 'a\u001e',
                        subsetGlyphs: ['a']
                    }
                });
                expect(mockPrimeMain).toHaveBeenCalledTimes(1);

                // Preview compile should re-prime because preview sentinels were reset
                await global.self.onmessage({
                    data: {
                        type: 'previewOverlayAndCompile',
                        id: 7,
                        overlayLayers: {
                            layerUpdates: [
                                { glyphName: 'a', layerId: 'l0', layerData: {} }
                            ],
                            changedGlyphs: ['a'],
                            layerTargets: [{ glyphName: 'a', layerId: 'l0' }],
                            invalidateLayoutClosure: false
                        },
                        compileRequest: {
                            babelfontJson: '__incremental_drawing__',
                            options: {},
                            subsetKey: 'a',
                            layoutClosureKey: 'a\u001e',
                            subsetGlyphs: ['a'],
                            fontRevisionKey: 'rev-2',
                            _compileSource: 'mouse-drag'
                        }
                    }
                });
                expect(mockPrimePreview).toHaveBeenCalledTimes(2);

                // 6. syncSharedFont with layoutClosureCleared=true:
                //    must also clear mainClosure and bump fontCacheEpoch
                mockSyncSharedFont.mockReturnValueOnce(
                    JSON.stringify({
                        epoch: 3,
                        changedGlyphs: ['a'],
                        layoutClosureCleared: true
                    })
                );
                await global.self.onmessage({
                    data: {
                        type: 'syncSharedFont',
                        id: 8,
                        changedGlyphs: ['a'],
                        metaChanged: false
                    }
                });

                // Main compile must now re-prime (2nd call)
                await global.self.onmessage({
                    data: {
                        type: 'compileEditingCached',
                        id: 9,
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetKey: 'a',
                        layoutClosureKey: 'a\u001e',
                        subsetGlyphs: ['a']
                    }
                });
                expect(mockPrimeMain).toHaveBeenCalledTimes(2);

                // storeFontJson with same babelfontJson must NOT dedup (fingerprint was cleared)
                await global.self.onmessage({
                    data: {
                        type: 'storeFontJson',
                        id: 10,
                        babelfontJson: '{"upm":1000}'
                    }
                });
                expect(mockStoreFont).toHaveBeenCalledTimes(2);
            } finally {
                global.self.postMessage = origPostMessage;
                global.self.onmessage = origOnMessage;
                global.SharedArrayBuffer = origSAB;
            }
        });
    });
});
