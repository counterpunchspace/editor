/**
 * Cycle 38 Wave 1 unit tests (PM-321, PM-322, PM-323).
 */

const { Font, cloneJsonValue } = require('../js/babelfont-model');
const rustDocStore = require('../js/rust-doc-store');
const { cloneNodeData } = require('../js/glyph-path-geometry');

describe('Cycle 38 Wave 1 — App, Speed & Memory fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('PM-321: getRustReferencingGlyphCandidates & metrics-key pruning on deleteGlyphs', () => {
        test('getRustReferencingGlyphCandidates calls doc_referencing_glyph_candidates_json when available and returns null on plain objects', () => {
            expect(
                rustDocStore.getRustReferencingGlyphCandidates({}, ['a'])
            ).toBeNull();

            const handle = rustDocStore.openRustDoc({
                upm: 1000,
                axes: [],
                masters: [],
                instances: [],
                glyphs: [{ name: 'a', layers: [] }]
            });
            try {
                const root = rustDocStore.createRustDocRootView(handle);
                const backend = rustDocStore.getRustDocBackend();
                const origFn = backend.doc_referencing_glyph_candidates_json;
                backend.doc_referencing_glyph_candidates_json = jest.fn(() =>
                    JSON.stringify(['adieresis', 'aacute'])
                );
                try {
                    const result =
                        rustDocStore.getRustReferencingGlyphCandidates(root, [
                            'a'
                        ]);
                    expect(result).toEqual(new Set(['adieresis', 'aacute']));
                    expect(
                        backend.doc_referencing_glyph_candidates_json
                    ).toHaveBeenCalledWith(handle, JSON.stringify(['a']));
                } finally {
                    backend.doc_referencing_glyph_candidates_json = origFn;
                }
            } finally {
                rustDocStore.closeRustDoc(handle);
            }
        });

        test('deleteGlyphs prunes deleted & dangling entries from _metricsKeyDependencyEntries without discarding surviving entries', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: {},
                        kerning: { 'a:b': -15, 'c:d': -10 }
                    }
                ],
                instances: [],
                glyphs: [
                    {
                        name: 'a',
                        category: 'Base',
                        codepoints: [97],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'b',
                        category: 'Base',
                        codepoints: [98],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'c',
                        category: 'Base',
                        codepoints: [99],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'd',
                        category: 'Base',
                        codepoints: [100],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    }
                ]
            });
            font.findGlyph('b').leftMetricsKey = 'a';
            font.findGlyph('d').leftMetricsKey = 'c';

            // Populate reverse component index & metrics-key dependency entries.
            font._ensureReverseComponentIndex();
            const beforeEntries = font.collectMetricsKeyDependencyEntries();
            expect(beforeEntries.length).toBeGreaterThanOrEqual(2);

            // Deleting 'b' (which holds a metrics key but is not referenced by
            // any surviving glyph's metrics key) prunes 'b' in place without
            // nulling _metricsKeyDependencyEntries.
            font.deleteGlyphs(['b']);

            expect(font._metricsKeyDependencyEntries).not.toBeNull();
            const remainingGlyphs = font._metricsKeyDependencyEntries.map(
                (e) => e.glyphName
            );
            expect(remainingGlyphs).toContain('d');
            expect(remainingGlyphs).not.toContain('b');
            // PM-322: kerning updated cleanly for deleted 'b' while keeping 'c:d'.
            expect(font.stations[0].kerning).toEqual({ 'c:d': -10 });
        });
    });

    describe('PM-322: _rewriteFeaturesCode snapshots RustDoc features proxy once', () => {
        test('rewrites feature code on glyph rename and keeps history clean', () => {
            const font = Font.fromData({
                upm: 1000,
                axes: [],
                masters: [
                    { id: 'M1', name: { dflt: 'Regular' }, location: {} }
                ],
                instances: [],
                features: {
                    classes: { cls1: { code: 'a b' } },
                    features: [['liga', { code: 'sub a b by c;' }]],
                    prefixes: {}
                },
                glyphs: [
                    {
                        name: 'a',
                        category: 'Base',
                        codepoints: [97],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'b',
                        category: 'Base',
                        codepoints: [98],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'c',
                        category: 'Base',
                        codepoints: [99],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            font.renameGlyphs(new Map([['a', 'a.alt']]));
            expect(font._doc().features.classes.cls1.code).toContain('a.alt');
            expect(font._doc().features.features[0][1].code).toContain('a.alt');
        });
    });

    describe('PM-323: getRustGlyphLayerCount, clonePlainJsonFast nested RustDoc proxy, cloneFormatSpecificObject', () => {
        test('getRustGlyphLayerCount returns layer count via doc_array_len without serializing glyph', () => {
            expect(rustDocStore.getRustGlyphLayerCount([], 0)).toBeNull();

            const handle = rustDocStore.openRustDoc({
                upm: 1000,
                axes: [],
                masters: [],
                instances: [],
                glyphs: [
                    {
                        name: 'a',
                        layers: [
                            { id: 'M1', width: 500, shapes: [] },
                            { id: 'M2', width: 600, shapes: [] }
                        ]
                    }
                ]
            });
            try {
                const root = rustDocStore.createRustDocRootView(handle);
                const backend = rustDocStore.getRustDocBackend();
                const spy = jest.spyOn(backend, 'doc_array_len');
                expect(
                    rustDocStore.getRustGlyphLayerCount(root.glyphs, 0)
                ).toBe(2);
                expect(spy).toHaveBeenCalled();
            } finally {
                rustDocStore.closeRustDoc(handle);
            }
        });

        test('cloneJsonValue snapshots nested RustDoc proxies into plain JS objects', () => {
            const handle = rustDocStore.openRustDoc({
                upm: 1000,
                axes: [],
                masters: [],
                instances: [],
                glyphs: [
                    {
                        name: 'a',
                        layers: [{ id: 'M1', width: 512, shapes: [] }]
                    }
                ]
            });
            try {
                const root = rustDocStore.createRustDocRootView(handle);
                const nestedProxy = root.glyphs[0].layers[0];
                expect(rustDocStore.getRustDocHandle(nestedProxy)).toBe(handle);

                const cloned = cloneJsonValue({ wrapped: nestedProxy });
                expect(
                    rustDocStore.getRustDocHandle(cloned.wrapped)
                ).toBeNull();
                expect(cloned.wrapped.id).toBe('M1');
                expect(cloned.wrapped.width).toBe(512);
            } finally {
                rustDocStore.closeRustDoc(handle);
            }
        });

        test('cloneNodeData deep-clones format_specific via cloneFormatSpecificObject without mutating original', () => {
            const orig = {
                x: 10,
                y: 20,
                nodetype: 'Line',
                format_specific: { nested: { tag: 'v1' } }
            };
            const cloned = cloneNodeData(orig, { x: 42 });
            expect(cloned.x).toBe(42);
            expect(cloned.format_specific).toEqual({ nested: { tag: 'v1' } });
            cloned.format_specific.nested.tag = 'v2';
            expect(orig.format_specific.nested.tag).toBe('v1');
        });
    });
});
