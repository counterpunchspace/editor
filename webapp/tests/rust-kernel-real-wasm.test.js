/**
 * Real Node-target WASM integration tests for the shared Rust kernel
 * (`RustDocStore` + `fontc` + `harfrust` + `skrifa` via `wasm-dist-node`).
 *
 * Unlike the mocked unit tests that use `babelfontWasmMock`, this suite loads
 * the actual compiled `babelfont_fontc_web` Node WASM binary when present
 * (built via `editor/build-fontc-wasm.sh --with-node`).
 */

const fs = require('fs');
const path = require('path');

const NODE_WASM_JS = path.join(
    __dirname,
    '../wasm-dist-node/babelfont_fontc_web.js'
);
const HAS_NODE_WASM = fs.existsSync(NODE_WASM_JS);

function makeMinimalFontJson() {
    return JSON.stringify({
        upm: 1000,
        version: [1, 0],
        date: '2026-01-01T00:00:00Z',
        axes: [],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: { Ascender: 800, Descender: -200, XHeight: 500 },
                kerning: {},
                guides: []
            }
        ],
        instances: [],
        glyphOrder: ['.notdef', 'A'],
        glyphs: [
            {
                name: '.notdef',
                exported: true,
                category: 'Base',
                codepoints: [],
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
            },
            {
                name: 'A',
                exported: true,
                category: 'Base',
                codepoints: [65],
                layers: [
                    {
                        id: 'm1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                closed: true,
                                nodes: [
                                    {
                                        x: 50,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        x: 550,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        x: 300,
                                        y: 700,
                                        nodetype: 'Line',
                                        smooth: false
                                    }
                                ]
                            }
                        ],
                        anchors: [{ name: 'top', x: 300, y: 720 }],
                        guides: []
                    }
                ]
            }
        ],
        features: { classes: {}, prefixes: {}, features: [] },
        names: { family_name: { dflt: 'TestRustKernel' } }
    });
}

function decodePackedShape(packed) {
    const count = (packed.length / 6) | 0;
    const out = [];
    for (let i = 0, o = 0; i < count; i++, o += 6) {
        out.push({
            g: packed[o],
            cl: packed[o + 1],
            ax: packed[o + 2],
            ay: packed[o + 3],
            dx: packed[o + 4],
            dy: packed[o + 5]
        });
    }
    return out;
}

(HAS_NODE_WASM ? describe : describe.skip)(
    'Real Node-target WASM kernel (RustDocStore + fontc + harfrust)',
    () => {
        const wasm = HAS_NODE_WASM ? require(NODE_WASM_JS) : null;

        test('compiles via doc_compile and shapes via cached harfrust packed Int32Array + glyphName', () => {
            const docHandle = wasm.doc_open_json(makeMinimalFontJson());
            try {
                const ttf = wasm.doc_compile(docHandle, '{}');
                expect(ttf.length).toBeGreaterThan(100);
                // OpenType / TrueType sfnt magic (0x00010000)
                expect(ttf[0]).toBe(0);
                expect(ttf[1]).toBe(1);

                const hfId = wasm.harfrust_create_font(ttf);
                try {
                    const packed = wasm.harfrust_shape(
                        hfId,
                        'A',
                        '',
                        'ltr',
                        'Latn',
                        'dflt'
                    );
                    expect(packed).toBeInstanceOf(Int32Array);
                    const shaped = decodePackedShape(packed);
                    expect(shaped).toHaveLength(1);
                    expect(shaped[0].ax).toBe(600);
                    expect(shaped[0].cl).toBe(0);

                    const adv = wasm.harfrust_glyph_h_advance(
                        hfId,
                        shaped[0].g
                    );
                    expect(adv).toBe(600);

                    const svgPath = wasm.harfrust_glyph_to_path(
                        hfId,
                        shaped[0].g
                    );
                    expect(svgPath).toContain('M');
                    expect(svgPath).toContain('Z');

                    // FH-1: glyphName(gid) compat
                    expect(wasm.harfrust_glyph_name(hfId, 0)).toBe('.notdef');
                    expect(wasm.harfrust_glyph_name(hfId, shaped[0].g)).toBe(
                        'A'
                    );
                    expect(wasm.harfrust_glyph_name(hfId, 9999)).toBe('');
                } finally {
                    wasm.harfrust_destroy_font(hfId);
                }
            } finally {
                wasm.doc_close(docHandle);
            }
        });

        test('CW-1/PM-1: supports >32 concurrent harfrust handles without ring-buffer clobbering', () => {
            const docHandle = wasm.doc_open_json(makeMinimalFontJson());
            const ids = [];
            try {
                const ttf = wasm.doc_compile(docHandle, '{}');
                for (let i = 0; i < 40; i++) {
                    ids.push(wasm.harfrust_create_font(ttf));
                }
                const firstId = ids[0];
                const wrappedId = ids[32];

                // Destroying handle #33 (same mod-32 slot as #1) must NOT destroy handle #1
                wasm.harfrust_destroy_font(wrappedId);

                const packed = wasm.harfrust_shape(
                    firstId,
                    'A',
                    '',
                    'ltr',
                    'Latn',
                    'dflt'
                );
                const shaped = decodePackedShape(packed);
                expect(shaped).toHaveLength(1);
                expect(shaped[0].ax).toBe(600);
                expect(wasm.harfrust_glyph_name(firstId, shaped[0].g)).toBe(
                    'A'
                );
            } finally {
                for (const id of ids) {
                    wasm.harfrust_destroy_font(id);
                }
                wasm.doc_close(docHandle);
            }
        });

        test('CW-3: doc_publish_shared_active_font(merge=true) prunes deleted glyphs instead of resurrecting them', () => {
            const docHandle = wasm.doc_open_json(makeMinimalFontJson());
            try {
                wasm.doc_publish_shared_active_font(docHandle, false);
                let diag = JSON.parse(wasm.doc_memory_diagnostics(docHandle));
                expect(diag.sharedActiveFontGlyphCount).toBe(2);

                // Delete glyph 'A' from both `glyphs` and `glyphOrder`
                wasm.doc_array_splice_json(
                    docHandle,
                    JSON.stringify(['glyphs']),
                    1,
                    1,
                    '[]'
                );
                wasm.doc_set_path_json(
                    docHandle,
                    JSON.stringify(['glyphOrder']),
                    JSON.stringify(['.notdef'])
                );

                // Merge-publish must NOT resurrect 'A' from previous SHARED_ACTIVE_FONT
                wasm.doc_publish_shared_active_font(docHandle, true);
                diag = JSON.parse(wasm.doc_memory_diagnostics(docHandle));
                expect(diag.sharedActiveFontGlyphCount).toBe(1);
            } finally {
                wasm.doc_close(docHandle);
            }
        });

        test('PM-19: setting leftMetricsKey/rightMetricsKey on a typed RustDoc drawing with empty format_specific succeeds', () => {
            const {
                openRustDoc,
                createRustDocRootView,
                closeRustDoc
            } = require('../js/rust-doc-store');
            const { Font } = require('../js/babelfont-model');

            const docHandle = openRustDoc(makeMinimalFontJson());
            try {
                const proxy = createRustDocRootView(docHandle);
                const font = new Font(proxy);
                const glyph = font.findGlyph('A');
                const drawing = glyph.drawings[0];
                expect(drawing).toBeDefined();
                expect(drawing.leftMetricsKey).toBeUndefined();

                drawing.leftMetricsKey = '=+15';
                drawing.rightMetricsKey = '=-10';

                expect(drawing.leftMetricsKey).toBe('==+15');
                expect(drawing.rightMetricsKey).toBe('==-10');
            } finally {
                closeRustDoc(docHandle);
            }
        });

        test('CT-18: deleteGlyphs removes deleted glyph from RustDoc glyphOrder', () => {
            const {
                openRustDoc,
                createRustDocRootView,
                closeRustDoc
            } = require('../js/rust-doc-store');
            const { Font } = require('../js/babelfont-model');

            const raw = JSON.parse(makeMinimalFontJson());
            raw.glyphOrder = ['.notdef', 'A'];
            const docHandle = openRustDoc(JSON.stringify(raw));
            try {
                const proxy = createRustDocRootView(docHandle);
                const font = new Font(proxy);
                font.addGlyph('fuzz.compact_sparse', 'Base');
                expect(JSON.parse(font.toJSONString()).glyphOrder).toEqual([
                    '.notdef',
                    'A',
                    'fuzz.compact_sparse'
                ]);
                font.deleteGlyphs(['fuzz.compact_sparse']);
                expect(JSON.parse(font.toJSONString()).glyphOrder).toEqual([
                    '.notdef',
                    'A'
                ]);
            } finally {
                closeRustDoc(docHandle);
            }
        });
    }
);
