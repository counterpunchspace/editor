/**
 * What becomes of the data of two paths, or of two nodes, that become one:
 * the first path’s data wins, what only the other has is added, and stroke or
 * pen settings come from one path as a whole. Splitting copies the data.
 */
const { Font } = require('../js/babelfont-model');
const {
    evaluatePenPath,
    readPathPenData,
    seedPenPointsForSkeleton,
    writePathPenDataToFormatSpecific
} = require('../js/pen-engine');

const ATTR = 'com.schriftgestalt.Glyphs.attr';
const USER = 'com.schriftgestalt.Glyphs.userData';

const path = (id, points, format_specific) => ({
    id,
    closed: false,
    nodes: points.map(([x, y], index) => ({
        id: `${id}${index}`,
        x,
        y,
        nodetype: index ? 'Line' : 'Move',
        smooth: false,
        format_specific: { 'app.node': `${id}${index}` }
    })),
    ...(format_specific && { format_specific })
});
const LEFT = [
    [0, 0],
    [100, 0],
    [200, 0]
];
const RIGHT = [
    [300, 0],
    [400, 0],
    [500, 0]
];
/** A pen path whose sides are not the same. */
const pen = (points, width) => {
    const nodes = path('', points).nodes;
    return writePathPenDataToFormatSpecific(undefined, {
        version: 1,
        defaultWidth: width,
        segmentCount: 2,
        penPoints: seedPenPointsForSkeleton(nodes, false, width).map(
            (point) => ({
                ...point,
                leftWidth: width,
                rightWidth: width / 2
            })
        )
    });
};
const drawingOf = (...shapes) =>
    Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [{ id: 'M1', name: { dflt: 'M1' }, location: {} }],
        glyphs: [
            {
                name: 'n',
                category: 'Base',
                codepoints: [],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes,
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        features: { classes: {}, prefixes: {}, features: [] }
    }).glyphs[0].drawings[0];
const join = (left, right, [from, to] = ['end', 'start']) => {
    const drawing = drawingOf(
        path('a', from === 'end' ? LEFT : [...LEFT].reverse(), left),
        path('b', to === 'start' ? RIGHT : [...RIGHT].reverse(), right)
    );
    drawing.connectOpenPathEndpoints(0, from, 1, to);
    const { shapes } = JSON.parse(JSON.stringify(drawing.toJSON()));
    expect(shapes).toHaveLength(1);
    return shapes[0];
};

test('the first path’s data wins and the second’s fills what is missing', () => {
    const joined = join(
        { app: 'a', onlyA: 1, [ATTR]: { mask: 'a', fromA: 1 } },
        { app: 'b', onlyB: 2, [ATTR]: { mask: 'b', fromB: 2 } }
    );
    expect(joined.format_specific).toEqual({
        app: 'a',
        onlyA: 1,
        onlyB: 2,
        [ATTR]: { mask: 'a', fromA: 1, fromB: 2 }
    });
});

test('a stroke is taken as a whole', () => {
    const thin = { [ATTR]: { strokeWidth: 20 } };
    const thick = {
        [ATTR]: { strokeWidth: 90, strokeHeight: 40, lineJoin: 1 }
    };
    expect(join(thin, thick).format_specific).toEqual(thin);
    expect(join(undefined, thick).format_specific).toEqual(thick);
    expect(join({ [ATTR]: { lineJoin: 2 } }, thick).format_specific).toEqual(
        thick
    );
    const penned = join(thin, pen(RIGHT, 80)).format_specific;
    expect(penned).toEqual(thin);
    const strokeGone = join(pen(LEFT, 80), thick).format_specific;
    expect(strokeGone[ATTR].strokeWidth).toBeUndefined();
    expect(readPathPenData(strokeGone).penPoints).toHaveLength(5);
});

test.each([
    [['end', 'start']],
    [['start', 'start']],
    [['end', 'end']],
    [['start', 'end']]
])('two pen paths keep their widths, side by side (%p)', (edges) => {
    const [from, to] = edges;
    const left = from === 'end' ? LEFT : [...LEFT].reverse();
    const right = to === 'start' ? RIGHT : [...RIGHT].reverse();
    const joined = join(pen(left, 40), pen(right, 100), edges);
    const { penPoints, defaultWidth, segmentCount } = readPathPenData(
        joined.format_specific
    );
    expect([defaultWidth, segmentCount]).toEqual([40, 4]);
    expect(new Set(penPoints.map(({ id }) => id)).size).toBe(5);
    const handles = evaluatePenPath(
        joined.nodes,
        false,
        penPoints,
        defaultWidth
    ).handles.sort((a, b) => a.cx - b.cx);
    // Above and below the line, as each path had it before.
    const top = (width, turned) => (turned ? width / 2 : width);
    const above = handles.map(({ ly, ry }) => Math.max(ly, ry));
    const [a, b] = [top(40, from !== 'end'), top(100, to !== 'start')];
    // The endpoint of the first path goes onto the second’s.
    expect(above.map(Math.round)).toEqual([a, a, a, b, b]);
});

test('a node joined of two keeps its own data and the pen points of its segment', () => {
    const drawing = drawingOf(path('a', LEFT), path('b', RIGHT));
    const [a, b] = drawing.shapes.map((shape) => shape.asPath());
    a.nodes[2].addPenPoint({ t: 0.5, width: 33 });
    a.nodes[2].format_specific = {
        ...JSON.parse(JSON.stringify(a.nodes[2].format_specific)),
        onlyA: 1
    };
    expect(b.nodes[0].id).toBe('b0');
    drawing.connectOpenPathEndpoints(0, 'end', 1, 'start');
    const node = JSON.parse(JSON.stringify(drawing.toJSON())).shapes[0]
        .nodes[2];
    expect(node.id).toBe('b0');
    expect(node.format_specific).toMatchObject({
        'app.node': 'b0',
        'onlyA': 1
    });
    expect(node.format_specific[USER].penPoints).toMatchObject([
        { t: 0.5, width: 33 }
    ]);
});

test('closing a path keeps what only its last node has', () => {
    const drawing = drawingOf(path('a', [...LEFT, [100, 90], [0, 0]]));
    const contour = drawing.shapes[0].asPath();
    contour.nodes[4].format_specific = { 'app.node': 'last', 'onlyLast': 1 };
    expect(contour._closeOpenPathByMerge()).toBe(true);
    const [first] = JSON.parse(JSON.stringify(contour.toJSON())).nodes;
    expect(first).toMatchObject({
        id: 'a0',
        nodetype: 'Line',
        format_specific: { 'app.node': 'a0', 'onlyLast': 1 }
    });
});

test('both parts of a split path are drawn as before', () => {
    const data = { ...pen(LEFT, 60), app: { deep: 1 } };
    const drawing = drawingOf(path('a', LEFT, data));
    drawing.splitOpenPathAtNode(0, 1);
    const { shapes } = JSON.parse(JSON.stringify(drawing.toJSON()));
    expect(shapes).toHaveLength(2);
    for (const { format_specific } of shapes) {
        expect(format_specific.app).toEqual({ deep: 1 });
        const { penPoints } = readPathPenData(format_specific);
        expect(penPoints).toHaveLength(2);
        for (const point of penPoints)
            expect(point).toMatchObject({ leftWidth: 60, rightWidth: 30 });
    }
});
