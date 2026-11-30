jest.mock('../wasm-dist/babelfont_fontc_web.js', () => {
    const base = require('./__mocks__/babelfontWasmMock');
    base.seed_ydoc_document = base.seed_ydoc_document || jest.fn();
    base.patch_seeded_glyph_shards_into_font_cache =
        base.patch_seeded_glyph_shards_into_font_cache || jest.fn();
    base.rebuild_caches_from_ydoc_set =
        base.rebuild_caches_from_ydoc_set || jest.fn();
    base.merge_ydoc_set_into_font_cache =
        base.merge_ydoc_set_into_font_cache || jest.fn();
    base.reset_ydoc_set = base.reset_ydoc_set || jest.fn();
    return base;
});

const {
    compileFromLastLayoutClosureWithReprime,
    isMissingPrimedLayoutClosureError,
    sanitizeDumpLayerTargets,
    shouldReprimeMissingLayoutClosure
} = require('../js/fontc-worker');

describe('fontc-worker layout closure retry predicates', () => {
    test('detects Rust missing-primed-layout-closure errors', () => {
        expect(
            isMissingPrimedLayoutClosureError(
                new Error(
                    'No primed layout closure. Call prime_layout_closure_cache() first.'
                )
            )
        ).toBe(true);
        expect(
            isMissingPrimedLayoutClosureError({
                message:
                    'No primed layout closure. Call prime_layout_closure_cache() first.'
            })
        ).toBe(true);
        expect(
            isMissingPrimedLayoutClosureError('No primed layout closure')
        ).toBe(true);
        expect(
            isMissingPrimedLayoutClosureError(
                new Error(
                    'No primed preview layout closure. Call prime_preview_layout_closure_cache() first.'
                )
            )
        ).toBe(true);
        expect(
            isMissingPrimedLayoutClosureError(
                new Error(
                    'No primed debug layout closure. Call prime_debug_layout_closure_cache() first.'
                )
            )
        ).toBe(true);
        expect(
            isMissingPrimedLayoutClosureError(
                'Primed layout closure key not found in cache.'
            )
        ).toBe(true);
        expect(
            isMissingPrimedLayoutClosureError(
                'Primed preview layout closure key not found in cache.'
            )
        ).toBe(true);
        expect(
            isMissingPrimedLayoutClosureError(
                'Primed debug layout closure key not found in cache.'
            )
        ).toBe(true);
    });

    test('does not classify unrelated compile errors as stale closure metadata', () => {
        expect(
            isMissingPrimedLayoutClosureError(new Error('bad feature'))
        ).toBe(false);
        expect(isMissingPrimedLayoutClosureError(null)).toBe(false);
    });

    test('only re-primes missing closure errors when subset glyphs are available', () => {
        const error = new Error('No primed layout closure');

        expect(shouldReprimeMissingLayoutClosure(error, ['o'])).toBe(true);
        expect(shouldReprimeMissingLayoutClosure(error, [])).toBe(true);
        expect(shouldReprimeMissingLayoutClosure(error, null)).toBe(false);
        expect(
            shouldReprimeMissingLayoutClosure(new Error('bad feature'), ['o'])
        ).toBe(false);
    });

    test('re-primes and retries cached compile when closure metadata is stale', () => {
        const compiledBytes = new Uint8Array([1, 2, 3]);
        const compileFromLastClosure = jest
            .fn()
            .mockImplementationOnce(() => {
                throw new Error(
                    'No primed layout closure. Call prime_layout_closure_cache() first.'
                );
            })
            .mockReturnValueOnce(compiledBytes);
        const primeLayoutClosure = jest.fn().mockReturnValue(2);
        const onReprime = jest.fn();

        const result = compileFromLastLayoutClosureWithReprime(
            { skip_features: true },
            'epoch:subset',
            ['o', 'odieresis'],
            compileFromLastClosure,
            primeLayoutClosure,
            onReprime
        );

        expect(result).toBe(compiledBytes);
        expect(compileFromLastClosure).toHaveBeenCalledTimes(2);
        expect(primeLayoutClosure).toHaveBeenCalledWith(
            'epoch:subset',
            JSON.stringify(['o', 'odieresis'])
        );
        expect(onReprime).toHaveBeenCalledWith(2);
    });

    test('does not re-prime unrelated cached compile errors', () => {
        const compileError = new Error('bad feature syntax');
        const compileFromLastClosure = jest.fn(() => {
            throw compileError;
        });
        const primeLayoutClosure = jest.fn();

        expect(() =>
            compileFromLastLayoutClosureWithReprime(
                {},
                'epoch:subset',
                ['o'],
                compileFromLastClosure,
                primeLayoutClosure
            )
        ).toThrow(compileError);
        expect(compileFromLastClosure).toHaveBeenCalledTimes(1);
        expect(primeLayoutClosure).not.toHaveBeenCalled();
    });

    test('sanitizes valid dump layer targets', () => {
        expect(
            sanitizeDumpLayerTargets([
                { glyphName: ' a ', layerId: ' regular ' },
                { glyphName: 'adieresis', layerId: 'regular' }
            ])
        ).toEqual([
            { glyphName: 'a', layerId: 'regular' },
            { glyphName: 'adieresis', layerId: 'regular' }
        ]);
    });

    test('rejects invalid dump layer target payloads', () => {
        expect(() => sanitizeDumpLayerTargets(null)).toThrow(
            'dumpDrawingState requires an array of drawing targets'
        );
        expect(() =>
            sanitizeDumpLayerTargets([{ glyphName: '', layerId: 'regular' }])
        ).toThrow(
            'dumpDrawingState target 0 must include a non-empty glyphName'
        );
        expect(() =>
            sanitizeDumpLayerTargets([{ glyphName: 'a', layerId: '' }])
        ).toThrow('dumpDrawingState target 0 must include a non-empty layerId');
    });

    test('rejects oversized dump layer target batches', () => {
        const targets = Array.from({ length: 3 }, (_, index) => ({
            glyphName: `g${index}`,
            layerId: 'regular'
        }));

        expect(() => sanitizeDumpLayerTargets(targets, 2)).toThrow(
            'dumpDrawingState received 3 targets; max 2'
        );
    });

    test('failed previewOverlayAndCompile clears preview layer and kerning overlays', async () => {
        const wasmMock = require('../wasm-dist/babelfont_fontc_web.js');
        const originalPostMessage = global.self.postMessage;
        const posted = [];
        global.self.postMessage = jest.fn((msg) => posted.push(msg));

        wasmMock.apply_preview_layer_overlay.mockClear();
        wasmMock.clear_preview_layer_overlay.mockClear();
        wasmMock.clear_preview_kerning_overlay.mockClear();
        wasmMock.prime_preview_layout_closure_cache.mockReturnValue(2);
        wasmMock.compile_preview_cached_font_from_last_layout_closure.mockImplementationOnce(
            () => {
                throw new Error(
                    'BadGlyph { name: o, kind: Anchor(BadAnchor { name: "ogonek", kind: NoDefault }) }'
                );
            }
        );

        try {
            await global.self.onmessage({
                data: { type: 'init', id: 1 }
            });
            posted.length = 0;

            await global.self.onmessage({
                data: {
                    type: 'previewOverlayAndCompile',
                    id: 2,
                    overlayLayers: {
                        layerUpdates: [
                            {
                                glyphName: 'o',
                                layerId: 'M1',
                                layerData: { id: 'M1', width: 500 }
                            }
                        ],
                        changedGlyphs: ['o'],
                        layerTargets: [{ glyphName: 'o', layerId: 'M1' }]
                    },
                    compileRequest: {
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetGlyphs: ['o', 'a'],
                        subsetKey: 'a\u001fo',
                        layoutClosureKey: 'a\u001fo\u001e',
                        fontRevisionKey: '133',
                        _compileSource: 'keyboard-outline'
                    }
                }
            });

            expect(wasmMock.apply_preview_layer_overlay).toHaveBeenCalledTimes(
                1
            );
            // `clear_preview_layer_overlay` clears both PREVIEW_OVERLAY and
            // PREVIEW_KERNING_OVERLAY in Rust; `clear_preview_kerning_overlay`
            // is skipped when no kerning overlay was staged.
            expect(wasmMock.clear_preview_layer_overlay).toHaveBeenCalledTimes(
                1
            );
            expect(
                wasmMock.clear_preview_kerning_overlay
            ).not.toHaveBeenCalled();
            expect(posted).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        type: 'error',
                        id: 2,
                        error: expect.stringContaining('NoDefault')
                    })
                ])
            );

            // A subsequent preview compile for the same subset key must
            // re-prime the preview closure because the failure cleared JS
            // preview sentinels alongside Rust's preview overlay.
            wasmMock.prime_preview_layout_closure_cache.mockClear();
            wasmMock.compile_preview_cached_font_from_last_layout_closure.mockReturnValueOnce(
                new Uint8Array([0, 1, 0, 0])
            );
            await global.self.onmessage({
                data: {
                    type: 'previewOverlayAndCompile',
                    id: 3,
                    overlayLayers: {
                        layerUpdates: [
                            {
                                glyphName: 'o',
                                layerId: 'M1',
                                layerData: { id: 'M1', width: 510 }
                            }
                        ],
                        changedGlyphs: ['o'],
                        layerTargets: [{ glyphName: 'o', layerId: 'M1' }],
                        invalidateLayoutClosure: false
                    },
                    compileRequest: {
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetGlyphs: ['o', 'a'],
                        subsetKey: 'a\u001fo',
                        layoutClosureKey: 'a\u001fo\u001e',
                        fontRevisionKey: '134',
                        _compileSource: 'keyboard-outline'
                    }
                }
            });
            expect(
                wasmMock.prime_preview_layout_closure_cache
            ).toHaveBeenCalledTimes(1);
        } finally {
            global.self.postMessage = originalPostMessage;
        }
    });

    test('storeFontJson honors forceStore and unknown message types with id reply with error', async () => {
        const wasmMock = require('../wasm-dist/babelfont_fontc_web.js');
        const originalPostMessage = global.self.postMessage;
        const posted = [];
        global.self.postMessage = jest.fn((msg) => posted.push(msg));
        const errorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);

        try {
            await global.self.onmessage({ data: { type: 'init', id: 10 } });
            wasmMock.store_font.mockClear();
            posted.length = 0;

            await global.self.onmessage({
                data: {
                    type: 'storeFontJson',
                    id: 11,
                    babelfontJson: '{"glyphs":[]}'
                }
            });
            await global.self.onmessage({
                data: {
                    type: 'storeFontJson',
                    id: 12,
                    babelfontJson: '{"glyphs":[]}'
                }
            });
            expect(wasmMock.store_font).toHaveBeenCalledTimes(1);
            expect(posted[1]).toEqual(
                expect.objectContaining({ id: 12, skipped: 'cached' })
            );

            await global.self.onmessage({
                data: {
                    type: 'storeFontJson',
                    id: 13,
                    babelfontJson: '{"glyphs":[]}',
                    forceStore: true
                }
            });
            expect(wasmMock.store_font).toHaveBeenCalledTimes(2);
            expect(posted[2].skipped).toBeUndefined();

            await global.self.onmessage({
                data: { type: 'noSuchMessageType', id: 14 }
            });
            expect(posted[3]).toEqual(
                expect.objectContaining({
                    id: 14,
                    type: 'error',
                    error: expect.stringContaining('noSuchMessageType')
                })
            );
        } finally {
            errorSpy.mockRestore();
            global.self.postMessage = originalPostMessage;
        }
    });

    test('handleRustYjsBatchMessage transfers unique update and shard ArrayBuffers', async () => {
        const wasmMock = require('../wasm-dist/babelfont_fontc_web.js');
        const originalPostMessage = global.self.postMessage;
        const calls = [];
        global.self.postMessage = jest.fn((msg, transfer) =>
            calls.push({ msg, transfer })
        );

        const sharedBuf = new ArrayBuffer(12);
        const coreUpdate = new Uint8Array(sharedBuf, 0, 6);
        coreUpdate.set([1, 2, 3, 4, 5, 6]);
        const shard1Update = new Uint8Array(sharedBuf, 6, 6);
        shard1Update.set([7, 8, 9, 10, 11, 12]);
        const shard2Update = new Uint8Array([21, 22, 23, 24]);

        wasmMock.reinterpolate_layer_yjs.mockImplementationOnce(() => ({
            update: coreUpdate,
            updates: [
                { documentId: 'glyph:a', update: shard1Update },
                { documentId: 'glyph:b', update: shard2Update }
            ],
            metadataJson: '{"changedGlyphs":["a","b"]}'
        }));

        try {
            await global.self.onmessage({ data: { type: 'init', id: 20 } });
            calls.length = 0;

            await global.self.onmessage({
                data: {
                    type: 'reinterpolateDrawingYjs',
                    id: 21,
                    glyphName: 'a',
                    layerId: 'm0'
                }
            });

            expect(calls).toHaveLength(1);
            const { msg, transfer } = calls[0];
            expect(msg.success).toBe(true);
            expect(Array.from(msg.update)).toEqual([1, 2, 3, 4, 5, 6]);
            expect(Array.from(msg.updates[0].update)).toEqual([
                7, 8, 9, 10, 11, 12
            ]);
            expect(Array.from(msg.updates[1].update)).toEqual([21, 22, 23, 24]);
            expect(Array.isArray(transfer)).toBe(true);
            expect(transfer).toHaveLength(3);
            expect(new Set(transfer).size).toBe(3);
            expect(transfer).toContain(msg.update.buffer);
            expect(transfer).toContain(msg.updates[0].update.buffer);
            expect(transfer).toContain(msg.updates[1].update.buffer);
        } finally {
            global.self.postMessage = originalPostMessage;
        }
    });

    test('applyYjsUpdate clears JS closure sentinels when Rust reports layoutClosureCleared=true despite invalidateLayoutClosure=false', async () => {
        const wasmMock = require('../wasm-dist/babelfont_fontc_web.js');
        const originalPostMessage = global.self.postMessage;
        global.self.postMessage = jest.fn();

        wasmMock.prime_layout_closure_cache.mockClear();
        wasmMock.prime_layout_closure_cache.mockReturnValue(2);
        wasmMock.compile_cached_font_from_last_layout_closure.mockClear();
        wasmMock.compile_cached_font_from_last_layout_closure.mockReturnValue(
            new Uint8Array([0, 1, 0, 0])
        );
        wasmMock.apply_yjs_update.mockImplementationOnce(() =>
            JSON.stringify({
                changedGlyphs: ['a'],
                changedLayerIds: ['m1'],
                workerCacheStatus: {
                    coherent: true,
                    documentEpoch: 2,
                    fontCacheEpoch: 1,
                    filterEpoch: 2,
                    subsetCacheEpoch: null,
                    layoutClosureCleared: true
                }
            })
        );

        try {
            await global.self.onmessage({ data: { type: 'init', id: 30 } });

            // 1. Prime and compile for subset ['a', 'b'].
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 31,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['a', 'b'],
                    subsetKey: 'a\u001fb',
                    layoutClosureKey: 'a\u001fb\u001e',
                    fontRevisionKey: '1'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );

            // 2. Apply a Yjs update with invalidateLayoutClosure: false, where
            // Rust internally cleared LAST_LAYOUT_CLOSURE_CACHE_KEY.
            await global.self.onmessage({
                data: {
                    type: 'applyYjsUpdate',
                    id: 32,
                    update: new Uint8Array([1, 2, 3]),
                    changedGlyphs: ['a'],
                    layerTargets: [{ glyphName: 'a', layerId: 'm1' }],
                    invalidateLayoutClosure: false
                }
            });

            // 3. Next compile for the same subsetKey must proactively re-prime
            // without throwing/catching inside compile_cached_font_from_last_layout_closure.
            wasmMock.prime_layout_closure_cache.mockClear();
            wasmMock.compile_cached_font_from_last_layout_closure.mockClear();
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 33,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['a', 'b'],
                    subsetKey: 'a\u001fb',
                    layoutClosureKey: 'a\u001fb\u001e',
                    fontRevisionKey: '2'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );
            expect(
                wasmMock.compile_cached_font_from_last_layout_closure
            ).toHaveBeenCalledTimes(1);
        } finally {
            global.self.postMessage = originalPostMessage;
        }
    });

    test('glyph-only replaceYdocDocuments keeps main layout closure sentinel warm and auto-reprimes only if Rust cleared it', async () => {
        const wasmMock = require('../wasm-dist/babelfont_fontc_web.js');
        const originalPostMessage = global.self.postMessage;
        global.self.postMessage = jest.fn();
        wasmMock.prime_layout_closure_cache.mockClear();
        wasmMock.prime_layout_closure_cache.mockReturnValue(2);
        wasmMock.compile_cached_font_from_last_layout_closure.mockClear();
        wasmMock.compile_cached_font_from_last_layout_closure.mockReturnValue(
            new Uint8Array([0, 1, 0, 0])
        );
        wasmMock.seed_ydoc_document.mockClear();
        wasmMock.patch_seeded_glyph_shards_into_font_cache.mockClear();
        wasmMock.rebuild_caches_from_ydoc_set.mockClear();

        try {
            await global.self.onmessage({ data: { type: 'init', id: 40 } });

            // 1. Prime and compile for subset ['x', 'y'].
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 41,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['x', 'y'],
                    subsetKey: 'x\u001fy',
                    layoutClosureKey: 'x\u001fy\u001e',
                    fontRevisionKey: '1'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );

            // 2. Glyph-only replaceYdocDocuments (Rust keeps closure warm).
            await global.self.onmessage({
                data: {
                    type: 'replaceYdocDocuments',
                    id: 42,
                    documents: [
                        {
                            documentId: 'glyph:id-x',
                            state: new Uint8Array([1, 2, 3])
                        }
                    ]
                }
            });
            expect(
                wasmMock.patch_seeded_glyph_shards_into_font_cache
            ).toHaveBeenCalledTimes(1);

            // 3. Next compile for same subset hits warm closure without re-priming.
            wasmMock.prime_layout_closure_cache.mockClear();
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 43,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['x', 'y'],
                    subsetKey: 'x\u001fy',
                    layoutClosureKey: 'x\u001fy\u001e',
                    fontRevisionKey: '2'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).not.toHaveBeenCalled();

            // 4. If Rust did clear LAST_LAYOUT_CLOSURE_CACHE_KEY (e.g. component
            // change), compileFromLastLayoutClosureWithReprime recovers cleanly.
            wasmMock.compile_cached_font_from_last_layout_closure
                .mockImplementationOnce(() => {
                    throw new Error(
                        'No primed layout closure. Call prime_layout_closure_cache() first.'
                    );
                })
                .mockReturnValueOnce(new Uint8Array([0, 1, 0, 0]));
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 44,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['x', 'y'],
                    subsetKey: 'x\u001fy',
                    layoutClosureKey: 'x\u001fy\u001e',
                    fontRevisionKey: '3'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );

            // 5. Non-glyph shard replace bumps epoch and forces proactive re-prime.
            wasmMock.prime_layout_closure_cache.mockClear();
            await global.self.onmessage({
                data: {
                    type: 'replaceYdocDocuments',
                    id: 45,
                    documents: [
                        {
                            documentId: 'features',
                            state: new Uint8Array([4, 5, 6])
                        }
                    ]
                }
            });
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 46,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['x', 'y'],
                    subsetKey: 'x\u001fy',
                    layoutClosureKey: 'x\u001fy\u001e',
                    fontRevisionKey: '4'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );
        } finally {
            global.self.postMessage = originalPostMessage;
        }
    });
});
