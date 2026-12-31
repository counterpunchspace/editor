/**
 * `writeStoredDrawing` writes only what differs, and must leave the font data
 * as writing the whole drawing would.
 */
const { Font } = require('../js/babelfont-model');
const {
    getRustDocBackend,
    getRustDocHandle,
    writeStoredDrawing
} = require('../js/rust-doc-store');

const { box, transform } = require('./helpers/canvas-with-peer');

const FIELDS = {
    width: [500, 510.5, 0],
    height: [undefined, 700],
    offset: [undefined, 12],
    name: [undefined, 'Light'],
    color: [undefined, { r: 1, g: 2, b: 3, a: 255 }],
    shapes: [
        [],
        [box(0, 0, 100, 100)],
        [box(0, 0, 100, 101), box(5, 5, 10, 10)],
        [{ reference: 'n', transform: transform(3, 4) }]
    ],
    anchors: [
        undefined,
        [],
        [{ name: 'top', x: 1, y: 2 }],
        [
            { name: 'top', x: 1, y: 3 },
            { name: 'bottom', x: 0, y: 0 }
        ]
    ],
    guides: [undefined, [], [{ pos: { x: 1, y: 2, angle: 0 } }]],
    location: [undefined, { wght: 400 }],
    format_specific: [
        undefined,
        {},
        { a: 'x', b: { deep: [1, 2, { c: null }] } },
        { a: 'y', b: { deep: [1, 2, { c: null }] } },
        { b: { deep: [1, 3] }, d: true }
    ]
};
const master = { type: 'DefaultForMaster', master: 'M1' };
const clone = (value) => JSON.parse(JSON.stringify(value));

function fontWith(drawing) {
    return Font.fromData({
        upm: 1000,
        axes: [],
        masters: [{ id: 'M1', name: { dflt: 'M1' }, location: {} }],
        glyphs: [
            {
                name: 'n',
                category: 'Base',
                codepoints: [110],
                exported: true,
                layers: [clone(drawing)]
            }
        ],
        features: { classes: {}, prefixes: {}, features: [] }
    }).toJSON();
}

/** A whole write leaves an empty part where the new drawing names none. */
function withoutEmptyParts(glyphs) {
    const read = clone(glyphs);
    const drawing = read[0].layers[0];
    for (const part of ['anchors', 'guides', 'format_specific']) {
        if (drawing[part] && !Object.keys(drawing[part]).length)
            delete drawing[part];
    }
    return read;
}

function writesDuring(run) {
    const backend = getRustDocBackend();
    const writes = [];
    const spies = Object.keys(backend)
        .filter((name) => /^doc_.*(set|delete)/.test(name))
        .map((name) => {
            const write = backend[name];
            return jest.spyOn(backend, name).mockImplementation((...args) => {
                writes.push([name, args[1], args[2]]);
                return write(...args);
            });
        });
    run();
    spies.forEach((spy) => spy.mockRestore());
    return writes;
}

test('leaves the drawing as a whole write would, and writes nothing twice', () => {
    let seed = 7;
    const random = (n) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor((seed / 2147483648) * n);
    };
    const drawing = () => {
        const made = { id: 'M1', master };
        for (const [field, values] of Object.entries(FIELDS)) {
            const value = values[random(values.length)];
            if (value !== undefined) made[field] = value;
        }
        return made;
    };
    for (let i = 0; i < 300; i++) {
        const before = drawing();
        const after = drawing();
        const whole = fontWith(before);
        whole.glyphs[0].layers[0] = clone(after);
        const parts = fontWith(before);
        writeStoredDrawing(parts.glyphs[0].layers, 0, clone(after));
        expect(withoutEmptyParts(parts.glyphs)).toEqual(
            withoutEmptyParts(whole.glyphs)
        );
        expect(
            writesDuring(() =>
                writeStoredDrawing(parts.glyphs[0].layers, 0, clone(after))
            )
        ).toEqual([]);
    }
});

test('writes one changed entry of format_specific alone', () => {
    const before = {
        id: 'M1',
        master,
        width: 500,
        shapes: [box(0, 0, 1, 1)],
        format_specific: { a: 'x'.repeat(5000), b: 1 }
    };
    const font = fontWith(before);
    const writes = writesDuring(() =>
        writeStoredDrawing(font.glyphs[0].layers, 0, {
            ...clone(before),
            format_specific: { ...before.format_specific, b: 2 }
        })
    );
    expect(writes.map(([, path]) => path)).toEqual([
        '["glyphs",0,"layers",0,"format_specific","b"]'
    ]);
    expect(font.glyphs[0].layers[0].format_specific.b).toBe(2);
});

test('writes an object that was changed since it was written or read', () => {
    const start = {
        id: 'M1',
        master,
        width: 500,
        shapes: [box(0, 0, 100, 100)],
        anchors: [{ name: 'top', x: 1, y: 0 }],
        format_specific: { a: { deep: [0, 2] } }
    };
    const font = fontWith(start);
    const { layers } = font.glyphs[0];
    // Past the views and what they cache.
    const stored = () => {
        const [drawing] = JSON.parse(
            getRustDocBackend().doc_to_json(getRustDocHandle(font))
        ).glyphs[0].layers;
        return [
            drawing.shapes[0].nodes[0].x,
            drawing.anchors[0].y,
            drawing.format_specific.a.deep[0]
        ];
    };
    const setAll = (drawing, value) => {
        drawing.shapes[0].nodes[0].x = value;
        drawing.anchors[0].y = value;
        drawing.format_specific.a.deep[0] = value;
    };
    const held = clone(start);
    for (const value of [5, 6]) {
        setAll(held, value);
        writeStoredDrawing(layers, 0, held);
        expect(stored()).toEqual([value, value, value]);
    }
    const read = { ...clone(layers[0]) };
    for (const part of ['shapes', 'anchors', 'format_specific'])
        read[part] = layers[0][part].toJSON();
    setAll(read, 7);
    writeStoredDrawing(layers, 0, read);
    expect(stored()).toEqual([7, 7, 7]);
});
