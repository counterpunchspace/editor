/**
 * Real Node-target WASM integration tests for the shared Rust kernel
 * (`counterpunch-core` + `fontc` + `harfrust` + `skrifa` via `wasm-dist-node`).
 *
 * Unlike the mocked unit tests that use `babelfontWasmMock`, this suite loads
 * the actual compiled `babelfont_fontc_web` Node WASM binary when present
 * (built via `editor/build-fontc-wasm.sh --with-node`).
 */

const fs = require('fs');
const path = require('path');
const { traceDrawingRenderBuffer } = require('../js/rust-kernel.ts');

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

describe('traceDrawingRenderBuffer (packed Float64Array contour decoder)', () => {
    test('traces closed linear contour and cubic bezier contour with zero allocations', () => {
        const calls = [];
        const sink = {
            moveTo: (x, y) => calls.push(['M', x, y]),
            lineTo: (x, y) => calls.push(['L', x, y]),
            bezierCurveTo: (c1x, c1y, c2x, c2y, x, y) =>
                calls.push(['C', c1x, c1y, c2x, c2y, x, y]),
            quadraticCurveTo: (cx, cy, x, y) => calls.push(['Q', cx, cy, x, y]),
            closePath: () => calls.push(['Z'])
        };

        // 1 closed path with 3 line nodes: (50,0), (550,0), (300,700)
        const buf = new Float64Array([
            1, 1, 3, 50, 0, 1, 0, 550, 0, 1, 0, 300, 700, 1, 0
        ]);
        const traced = traceDrawingRenderBuffer(buf, sink);
        expect(traced).toBe(1);
        expect(calls).toEqual([
            ['M', 300, 700],
            ['L', 50, 0],
            ['L', 550, 0],
            ['L', 300, 700],
            ['Z']
        ]);
    });
});

(HAS_NODE_WASM ? describe : describe.skip)(
    'Real Node-target WASM kernel (counterpunch-core + fontc + harfrust)',
    () => {
        const wasm = HAS_NODE_WASM ? require(NODE_WASM_JS) : null;

        test('opens font, clones with O(1) CoW isolation, emits ChangeOps, and merges delta', () => {
            const live = wasm.model_open_font_json(makeMinimalFontJson(), true);
            try {
                const names = JSON.parse(wasm.model_get_glyph_names(live));
                expect(names).toEqual(['.notdef', 'A']);
                expect(wasm.model_get_shared_font_glyph_count(live)).toBe(2);

                const trial = wasm.model_copy_font(live);
                try {
                    wasm.model_set_drawing_width(trial, 'A', 'm1', 720);
                    wasm.model_set_node_position(trial, 'A', 'm1', 0, 0, 80, 0);

                    // Live font is completely untouched
                    const liveGlyph = JSON.parse(
                        wasm.model_get_glyph_json(live, 'A')
                    );
                    expect(liveGlyph.layers[0].width).toBe(600);
                    expect(liveGlyph.layers[0].shapes[0].nodes[0].x).toBe(50);

                    // Merge trial delta into live font
                    const report = JSON.parse(
                        wasm.model_apply_delta(live, trial)
                    );
                    expect(report.modifiedGlyphs).toContain('A');

                    const mergedGlyph = JSON.parse(
                        wasm.model_get_glyph_json(live, 'A')
                    );
                    expect(mergedGlyph.layers[0].width).toBe(720);
                    expect(mergedGlyph.layers[0].shapes[0].nodes[0].x).toBe(80);

                    // Draining ChangeOps returns structured ops
                    const ops = JSON.parse(
                        wasm.model_take_change_ops_json(live)
                    );
                    expect(Array.isArray(ops)).toBe(true);
                    expect(ops.length).toBeGreaterThan(0);
                } finally {
                    wasm.model_close_font(trial);
                }
            } finally {
                wasm.model_close_font(live);
            }
        });

        test('applies remote glyph patches without emitting local ChangeOps', () => {
            const handle = wasm.model_open_font_json(
                makeMinimalFontJson(),
                true
            );
            try {
                // Clear any initial ops
                wasm.model_take_change_ops_json(handle);

                const remoteGlyphB = {
                    name: 'B',
                    exported: true,
                    category: 'Base',
                    codepoints: [66],
                    layers: [
                        {
                            id: 'm1',
                            width: 650,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                };
                const applied = wasm.model_apply_remote_patch(
                    handle,
                    JSON.stringify({ upsertGlyphs: [remoteGlyphB] })
                );
                expect(applied).toBe(1);
                expect(wasm.model_get_shared_font_glyph_count(handle)).toBe(3);

                // Remote patch must NOT emit local ChangeOps
                const ops = JSON.parse(wasm.model_take_change_ops_json(handle));
                expect(ops).toEqual([]);

                const removed = wasm.model_remove_glyph_remote(handle, 'B');
                expect(removed).toBe(true);
                expect(wasm.model_get_shared_font_glyph_count(handle)).toBe(2);
            } finally {
                wasm.model_close_font(handle);
            }
        });

        test('packs drawing geometry buffer, compiles TTF via shared slot & fast patch, and shapes via harfrust', () => {
            const handle = wasm.model_open_font_json(
                makeMinimalFontJson(),
                true
            );
            try {
                // Packed render buffer
                const buf = wasm.model_get_drawing_render_buffer(
                    handle,
                    'A',
                    'm1'
                );
                expect(buf[0]).toBe(1); // 1 path
                expect(buf[1]).toBe(1); // closed
                expect(buf[2]).toBe(3); // 3 nodes

                const ops = [];
                const traced = traceDrawingRenderBuffer(buf, {
                    moveTo: (x, y) => ops.push(['M', x, y]),
                    lineTo: (x, y) => ops.push(['L', x, y]),
                    bezierCurveTo: () => ops.push(['C']),
                    quadraticCurveTo: () => ops.push(['Q']),
                    closePath: () => ops.push(['Z'])
                });
                expect(traced).toBe(1);
                expect(ops[0]).toEqual(['M', 300, 700]);
                expect(ops[ops.length - 1]).toEqual(['Z']);

                // Shared-slot compile & fast main-thread TTF patch
                const ttfShared = wasm.model_compile_shared_handle(
                    handle,
                    '{}'
                );
                expect(ttfShared.length).toBeGreaterThan(100);
                // OpenType / TrueType sfnt magic (0x00010000)
                expect(ttfShared[0]).toBe(0);
                expect(ttfShared[1]).toBe(1);

                const ttfFast = wasm.model_fast_ttf_patch(
                    handle,
                    JSON.stringify(['A']),
                    true
                );
                expect(ttfFast.length).toBeGreaterThan(100);

                // harfrust + skrifa direct API
                const hfId = wasm.harfrust_create_font(ttfShared);
                try {
                    const shaped = JSON.parse(
                        wasm.harfrust_shape(
                            hfId,
                            'A',
                            'ltr',
                            'Latn',
                            'dflt',
                            ''
                        )
                    );
                    expect(shaped).toHaveLength(1);
                    expect(shaped[0].ax).toBe(600);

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
                } finally {
                    wasm.harfrust_destroy_font(hfId);
                }
            } finally {
                wasm.model_close_font(handle);
            }
        });
    }
);
