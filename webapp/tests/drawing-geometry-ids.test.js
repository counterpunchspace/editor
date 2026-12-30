const {
    geometryIdsMoved,
    settleGeometryIds
} = require('../js/drawing-geometry-ids');
const { deleteNodeFromNodeArray } = require('../js/glyph-path-geometry');

const path = (id, ...nodeIds) => ({
    ...(id ? { id } : {}),
    closed: true,
    nodes: nodeIds.map((nodeId, index) => ({
        ...(nodeId ? { id: nodeId } : {}),
        x: index,
        y: 0,
        nodetype: 'Line'
    }))
});
const component = (id) => ({ ...(id ? { id } : {}), reference: 'dot' });
const ids = (shapes) =>
    shapes.map((shape) => [
        shape.id,
        ...(shape.nodes ?? []).map((node) => node.id)
    ]);
const settle = (shapes, stored = []) => {
    settleGeometryIds(shapes, stored);
    return ids(shapes);
};

describe('settleGeometryIds', () => {
    const stored = () => [path('p', 'a', 'b', 'c'), component('k')];

    test('leaves ids alone, wherever the item went', () => {
        expect(settle([component('k'), path('p', 'c', 'a')], stored())).toEqual(
            [['k'], ['p', 'c', 'a']]
        );
    });

    test('gives a copy ids of its own', () => {
        const [first, second] = settle(
            [path('p', 'a', 'b', 'c'), path('p', 'a', 'b', 'c')],
            stored()
        );
        expect(first).toEqual(['p', 'a', 'b', 'c']);
        expect(new Set([...first, ...second]).size).toBe(8);
    });

    test('a node without an id between nodes with ids is new', () => {
        const [[shape, a, inserted, c]] = settle(
            [path('p', 'a', null, 'c')],
            stored()
        );
        expect([shape, a, c]).toEqual(['p', 'a', 'c']);
        expect(inserted).toEqual(expect.any(String));
        expect(['b', 'a', 'c', 'p']).not.toContain(inserted);
    });

    test('a shape without an id between shapes with ids is new', () => {
        const [[added], kept] = settle(
            [path(null, null, null, null), component('k')],
            stored()
        );
        expect(added).not.toBe('p');
        expect(kept).toEqual(['k']);
    });

    test('an outline without ids is the stored one where it is alike', () => {
        const alike = [path(null, null, null, null), component()];
        expect(settle(alike, stored())).toEqual([['p', 'a', 'b', 'c'], ['k']]);

        for (const other of [
            path(null, null, null),
            { ...path(null, null, null, null), closed: false },
            {
                closed: true,
                nodes: path(null, null, null, null).nodes.map((node) => ({
                    ...node,
                    nodetype: 'Curve'
                }))
            },
            component()
        ])
            expect(settle([other], stored()).flat()).not.toEqual(
                expect.arrayContaining(['p'])
            );
    });
});

test('geometryIdsMoved sees another item in a place', () => {
    const before = [path('p', 'a', 'b'), component('k')];
    expect(geometryIdsMoved(before, before)).toBe(false);
    expect(geometryIdsMoved(before, [path('p', 'b', 'a')])).toBe(true);
    expect(geometryIdsMoved(before, [path('q', 'a', 'b')])).toBe(true);
    // Without ids nothing says so.
    expect(geometryIdsMoved(before, [path(null, null, null)])).toBe(false);
});

describe('deleting an on-curve node, wherever the path starts', () => {
    const NODES = {
        'curves':
            'C600,400 O600,455 O645,500 C700,500 O755,500 O800,455 C800,400 O800,345 O755,300 C700,300 O645,300 O600,345',
        'lines and curves':
            'L0,0 L100,0 O150,0 O200,50 C200,100 L200,200 O150,250 O50,250 C0,200',
        'two curves': 'C0,0 O0,50 O100,50 C100,0 O100,-50 O0,-50',
        'a line and a curve': 'C0,0 L100,0 O100,-50 O0,-50',
        'quadratic curves': 'Q0,0 O50,50 Q100,0 O150,-50 O50,-90 O10,-50'
    };
    const KINDS = { C: 'Curve', L: 'Line', O: 'OffCurve', Q: 'QCurve' };
    const parse = (text) =>
        text.split(' ').map((entry, index) => {
            const [x, y] = entry.slice(1).split(',').map(Number);
            return { id: `n${index}`, x, y, nodetype: KINDS[entry[0]] };
        });
    const turn = (nodes, by) => [...nodes.slice(by), ...nodes.slice(0, by)];
    /** The path from a node that is the same in every turn. */
    const fromLowestId = (nodes) => {
        const texts = nodes.map(
            ({ id = 'new', x, y, nodetype }) =>
                `${id} ${nodetype} ${x.toFixed(3)} ${y.toFixed(3)}`
        );
        const named = texts.filter((text) => !text.startsWith('new')).sort();
        return turn(texts, texts.indexOf(named[0]));
    };

    test.each(Object.entries(NODES))('%s', (_name, text) => {
        const nodes = parse(text);
        for (const node of nodes) {
            if (node.nodetype === 'OffCurve') continue;
            // The path that has the node well inside it is the plain case.
            const results = nodes.map((_, by) => {
                const turned = turn(nodes, by);
                const left = deleteNodeFromNodeArray(
                    turned,
                    turned.indexOf(node),
                    true
                );
                expect(left.length).toBeLessThan(nodes.length);
                return fromLowestId(left);
            });
            for (const result of results) expect(result).toEqual(results[0]);
        }
    });

    test('the path still starts where it did', () => {
        const nodes = parse(NODES.curves);
        const left = deleteNodeFromNodeArray(nodes, 9, true);
        expect(left[0].id).toBe('n0');
        // Its start was removed: the next node is the start.
        expect(deleteNodeFromNodeArray(nodes, 0, true)[0].id).toBe('n3');
    });
});
