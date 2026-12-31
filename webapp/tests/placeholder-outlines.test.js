const fs = require('fs');
const path = require('path');
const { Font } = require('../js/babelfont-model');
const { open_font_file } = require('../wasm-dist/babelfont_fontc_web');
import {
    buildPlaceholderPath,
    glyphMayNeedPlaceholder,
    paintPlaceholderGlyph,
    placeholderCcmpParts,
    placeholderContoursForReference,
    rememberPlaceholderDrawing
} from '../js/skills/placeholder-outlines';

const IDENTITY = [1, 0, 0, 1, 0, 0];

function drawing(type, station, shapes) {
    return {
        station: { type, master: station },
        paths: shapes.paths || [],
        components: shapes.components || [],
        anchors: shapes.anchors || []
    };
}

function component(name) {
    return { reference: name, transform: IDENTITY };
}

function pathInk() {
    return {
        nodes: [
            { x: 0, y: 0 },
            { x: 100, y: 0 },
            { x: 100, y: 100 }
        ]
    };
}

function installFont() {
    const glyphs = {
        edieresis: {
            codepoints: [0x00eb],
            findDrawingByStationId() {
                return this.drawings[0];
            },
            drawings: [
                drawing('AssociatedWithMaster', 'light', {}),
                drawing('DefaultForMaster', 'light', {
                    components: [component('e'), component('dieresiscomb')]
                })
            ]
        },
        e: {
            codepoints: [0x0065],
            drawings: [
                drawing('DefaultForMaster', 'light', { paths: [pathInk()] })
            ]
        },
        dieresiscomb: {
            codepoints: [0x0308],
            findDrawingByStationId() {
                return this.drawings[0];
            },
            drawings: [
                drawing('AssociatedWithMaster', 'light', {
                    anchors: [{ name: '_top', x: 147, y: 492 }]
                }),
                drawing('DefaultForMaster', 'light', {
                    components: [
                        component('dotaccentcomb'),
                        component('dotaccentcomb')
                    ]
                })
            ]
        },
        dotaccentcomb: {
            codepoints: [0x0307],
            drawings: [
                drawing('DefaultForMaster', 'light', { paths: [pathInk()] })
            ]
        },
        aring: {
            codepoints: [0x00e5],
            drawings: [drawing('DefaultForMaster', 'light', {})]
        },
        skeleton: {
            drawings: [drawing('DefaultForMaster', 'light', {})]
        }
    };
    window.glyphCanvas = {
        textRunEditor: { selectedStationId: 'light' }
    };
    window.currentFontModel = {
        upm: 1000,
        features: {
            features: [
                [
                    'ccmp',
                    {
                        code: 'sub edieresis by e dieresiscomb;',
                        automatic: true,
                        format_specific: {
                            'com.counterpunch.generator': {
                                generator: 'space.counterpunch.ccmp',
                                version: '1',
                                block: 'decomposition',
                                capability: 'ccmp'
                            }
                        }
                    }
                ]
            ]
        },
        findGlyph(name) {
            return glyphs[name] || null;
        }
    };
}

function paintEvents(name) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    paintPlaceholderGlyph(ctx, name, { appearance: 'text' });
    return ctx
        .__getEvents()
        .filter((event) =>
            ['fill', 'stroke', 'fillText', 'strokeText'].includes(event.type)
        );
}

describe('placeholder hints on composed glyphs', () => {
    beforeEach(() => {
        installFont();
        rememberPlaceholderDrawing('dieresiscomb', {
            upm: 1000,
            width: 294,
            paths: [
                {
                    closed: true,
                    nodes: [
                        { x: 0, y: 600, nodetype: 'Line' },
                        { x: 80, y: 600, nodetype: 'Line' },
                        { x: 80, y: 680, nodetype: 'Line' }
                    ]
                }
            ],
            anchors: []
        });
        rememberPlaceholderDrawing('aring', {
            upm: 1000,
            width: 500,
            paths: [],
            anchors: []
        });
        rememberPlaceholderDrawing('skeleton', {
            upm: 1000,
            width: 400,
            paths: [
                {
                    closed: true,
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line' },
                        { x: 200, y: 0, nodetype: 'Line' },
                        { x: 200, y: 400, nodetype: 'Line' }
                    ]
                }
            ],
            anchors: []
        });
    });

    afterEach(() => {
        delete window.currentFontModel;
        delete window.glyphCanvas;
    });

    test('a composed mark does not get a stand-in over its real components', () => {
        expect(placeholderContoursForReference('dieresiscomb')).toEqual([]);
        expect(buildPlaceholderPath('dieresiscomb')).toBeNull();
        expect(placeholderCcmpParts('edieresis')).toEqual([]);
        expect(paintEvents('edieresis')).toEqual([]);
        expect(paintEvents('dieresiscomb')).toEqual([]);
    });

    test('an empty encoded glyph still gets the fallback character', () => {
        const painted = paintEvents('aring');
        expect(painted.map((event) => event.props.text)).toEqual([
            String.fromCodePoint(0x00e5),
            String.fromCodePoint(0x00e5)
        ]);
    });

    test('an empty component glyph still gets its sample outline', () => {
        const contours = placeholderContoursForReference('skeleton');
        expect(contours).toHaveLength(1);
        expect(contours[0].nodes[1]).toMatchObject({ x: 200, y: 0 });
    });
});

describe('Fustat edieresis placeholder', () => {
    test('does not paint a dieresiscomb stand-in over the real component', () => {
        const fixturePath = path.join(
            __dirname,
            '..',
            'examples',
            'Fustat.glyphs'
        );
        const font = Font.fromData(
            JSON.parse(
                open_font_file(
                    'Fustat.glyphs',
                    fs.readFileSync(fixturePath, 'utf-8')
                )
            )
        );
        const stationId = font.stations[0].id;
        window.glyphCanvas = {
            textRunEditor: { selectedStationId: stationId }
        };
        window.currentFontModel = font;
        rememberPlaceholderDrawing('dieresiscomb', {
            upm: 1000,
            width: 294,
            paths: [
                {
                    closed: true,
                    nodes: [
                        { x: 0, y: 600, nodetype: 'Line' },
                        { x: 80, y: 600, nodetype: 'Line' },
                        { x: 80, y: 680, nodetype: 'Line' }
                    ]
                }
            ],
            anchors: []
        });

        const mark = font.findGlyph('dieresiscomb');
        expect(
            mark.drawings.some((drawing) => drawing.components.length > 0)
        ).toBe(true);
        expect(paintEvents('edieresis')).toEqual([]);
        expect(paintEvents('dieresiscomb')).toEqual([]);
        expect(placeholderContoursForReference('dieresiscomb')).toEqual([]);

        delete window.currentFontModel;
        delete window.glyphCanvas;
    });

    test('an edit reads only the edited glyph’s placeholder status again', () => {
        const node = (x, y) => ({ x, y, nodetype: 'Line' });
        const layer = (shapes) => ({
            id: 'light',
            width: 500,
            master: { type: 'DefaultForMaster', master: 'light' },
            shapes
        });
        const square = {
            nodes: [node(0, 0), node(100, 0), node(100, 100)],
            closed: true
        };
        const font = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [{ id: 'light', name: { dflt: 'Light' }, location: {} }],
            glyphs: [
                {
                    name: 'a',
                    codepoints: [97],
                    category: 'Base',
                    exported: true,
                    layers: [layer([square])]
                },
                {
                    name: 'b',
                    codepoints: [98],
                    category: 'Base',
                    exported: true,
                    layers: [layer([])]
                }
            ],
            features: { classes: {}, prefixes: {}, features: [] }
        });
        window.currentFontModel = font;
        window.glyphCanvas = { textRunEditor: { selectedStationId: 'light' } };
        expect(glyphMayNeedPlaceholder('a')).toBe(false);
        expect(glyphMayNeedPlaceholder('b')).toBe(true);

        const read = jest.spyOn(font, 'findGlyph');
        const drawing = font.findGlyph('b').drawings[0];
        drawing.width = 510;
        read.mockClear();
        expect(glyphMayNeedPlaceholder('a')).toBe(false);
        expect(read).not.toHaveBeenCalled();
        expect(glyphMayNeedPlaceholder('b')).toBe(true);
        expect(read).toHaveBeenCalledTimes(1);

        // Ink drawn or removed shows at once, also without a selected glyph.
        drawing.addPath(true).appendNode(0, 0, 'Line');
        expect(glyphMayNeedPlaceholder('b')).toBe(false);
        drawing.removeShape(0);
        expect(glyphMayNeedPlaceholder('b')).toBe(true);
        read.mockRestore();
    });

    test('a glyph composed by ccmp follows the feature code', () => {
        const glyph = (name, codepoints) => ({
            name,
            codepoints,
            category: 'Base',
            exported: true,
            layers: [
                {
                    id: 'light',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'light' },
                    shapes: []
                }
            ]
        });
        const font = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [{ id: 'light', name: { dflt: 'Light' }, location: {} }],
            glyphs: [glyph('shell', []), glyph('one', []), glyph('two', [])],
            features: { classes: {}, prefixes: {}, features: [] }
        });
        window.currentFontModel = font;
        window.glyphCanvas = { textRunEditor: { selectedStationId: 'light' } };
        expect(glyphMayNeedPlaceholder('shell')).toBe(false);
        font.features = {
            classes: {},
            prefixes: {},
            features: [
                [
                    'ccmp',
                    {
                        code: 'sub shell by one two;',
                        automatic: true,
                        format_specific: {
                            'com.counterpunch.generator': {
                                generator: 'space.counterpunch.ccmp',
                                block: 'decomposition'
                            }
                        }
                    }
                ]
            ]
        };
        expect(glyphMayNeedPlaceholder('shell')).toBe(true);
    });
});
