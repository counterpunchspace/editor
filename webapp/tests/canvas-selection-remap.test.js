/** Where a selection goes when a drawing is reloaded with other contents. */
const {
    mapDrawingIndices,
    mapItemIndices
} = require('../js/glyph-canvas/canvas-selection-remap');

const path = (...ids) => ({
    nodes: ids.map((id, x) => ({ id, x, y: 0, nodetype: 'Line' }))
});
const component = (reference, x = 0) => ({
    reference,
    transform: [1, 0, 0, 1, x, 0]
});
const all = (before, after) => {
    const map = mapItemIndices(before, after);
    return before.map((_, index) => map(index));
};

describe('canvas selection remap', () => {
    test('items with ids are followed wherever they go', () => {
        const [a, b, c] = ['a', 'b', 'c'].map((id) => ({ id, x: 0 }));
        expect(all([a, b, c], [c, { id: 'new' }, a])).toEqual([2, null, 0]);
        expect(all([a, b], [{ ...b, x: 9 }])).toEqual([null, 0]);
    });

    test('a contour is followed by its nodes', () => {
        const before = [path('a', 'b'), path('c', 'd')];
        expect(all(before, [path('d'), path('a', 'x', 'b')])).toEqual([1, 0]);
        expect(all(before, [path('c', 'd')])).toEqual([null, 0]);
    });

    test('a component without an id is followed by content, then by name', () => {
        const before = [component('n'), component('dot', 5), path('a')];
        expect(
            all(before, [path('a'), component('dot', 5), component('n', 3)])
        ).toEqual([2, 1, 0]);
        expect(all(before, [component('dot', 7), path('a')])).toEqual([
            null,
            0,
            1
        ]);
    });

    test('one of several same-named items may be the removed one', () => {
        const before = [component('n', 1), component('n', 2)];
        expect(all(before, [component('n', 3)])).toEqual([null, null]);
        expect(all(before, [component('n', 2)])).toEqual([null, 0]);
        expect(all(before, [component('n', 3), component('n', 2)])).toEqual([
            0, 1
        ]);
    });

    test('ids that were all replaced do not empty the selection', () => {
        const items = (prefix) =>
            [1, 2].map((n) => ({ id: prefix + n, name: `a${n}` }));
        expect(all(items('old'), items('new'))).toEqual([0, 1]);
    });

    test('a new item is not one that is gone, whatever its name', () => {
        const items = (...ids) => ids.map((id, x) => ({ id, x, name: 'top' }));
        const [a, b] = items('a', 'b');
        expect(all([a, b], [a, { id: 'c', x: 9, name: 'top' }])).toEqual([
            0,
            null
        ]);
    });

    describe('a structural edit gives everything new ids', () => {
        const outline = (prefix, ...xs) => ({
            nodes: xs.map((x) => ({
                id: prefix + x,
                x,
                y: 0,
                nodetype: 'Line'
            }))
        });

        test('a contour is followed by most of its nodes', () => {
            const before = [outline('a', 1, 2, 3, 4), outline('a', 6, 7, 8)];
            expect(
                all(before, [outline('b', 6, 8), outline('b', 1, 2, 9, 4)])
            ).toEqual([1, 0]);
            expect(all(before, [outline('b', 21, 22, 23, 24)])).toEqual([
                null,
                null
            ]);
        });

        test('a moved node is followed by its neighbours', () => {
            const nodes = (...xs) => outline('a', ...xs).nodes;
            const others = (...xs) => outline('b', ...xs).nodes;
            expect(all(nodes(1, 2, 3, 4), others(2, 9, 4))).toEqual([
                null,
                0,
                1,
                2
            ]);
            expect(all(nodes(1, 2, 3, 4), others(1, 2, 8, 9, 4))).toEqual([
                0,
                1,
                null,
                4
            ]);
        });
    });

    test('an index beyond the old list stays', () => {
        expect(mapItemIndices([], [{ id: 'a' }])(0)).toBe(0);
    });

    test('nodes follow their contour', () => {
        const map = mapDrawingIndices(
            { shapes: [path('a'), path('b', 'c', 'd')] },
            { shapes: [path('b', 'd')] }
        );
        const at = (contourIndex, nodeIndex) =>
            map.node({ contourIndex, nodeIndex, t: 1 });
        expect(at(0, 0)).toBeNull();
        expect(at(1, 1)).toBeNull();
        expect(at(1, 2)).toEqual({ contourIndex: 0, nodeIndex: 1, t: 1 });
    });
});
