/**
 * Which points of a grid an outline fills (non-zero winding; a subtraction
 * path cuts what is below it). Components count by their place.
 */
const GRID = Array.from({ length: 41 }, (_, index) => index * 21 + 3.3);

function flatten({ nodes, closed }) {
    const points = [];
    const count = nodes.length;
    const isHandle = ({ nodetype }) => /offcurve/i.test(nodetype);
    const first = nodes.findIndex((node) => !isHandle(node));
    let last = nodes[first];
    points.push(last);
    let handles = [];
    for (
        let step = 1;
        step <= (closed ? count : count - 1 - first);
        step += 1
    ) {
        const node = nodes[(first + step) % count];
        if (isHandle(node)) {
            handles.push(node);
            continue;
        }
        const [p, q] = handles;
        for (let part = 1; part <= 16; part += 1) {
            const t = part / 16;
            const s = 1 - t;
            const at = (axis) =>
                handles.length === 2
                    ? s ** 3 * last[axis] +
                      3 * s * s * t * p[axis] +
                      3 * s * t * t * q[axis] +
                      t ** 3 * node[axis]
                    : s * last[axis] + t * node[axis];
            points.push({ x: at('x'), y: at('y') });
        }
        last = node;
        handles = [];
    }
    return points;
}

function windingAt(x, y, points) {
    let winding = 0;
    for (let index = 0; index < points.length; index += 1) {
        const from = points[index];
        const to = points[(index + 1) % points.length];
        if (from.y <= y === to.y <= y) continue;
        const crossing =
            from.x + ((y - from.y) / (to.y - from.y)) * (to.x - from.x);
        if (crossing > x) winding += to.y > from.y ? 1 : -1;
    }
    return winding;
}

/** One row of the grid per line. */
function fillOf(shapes) {
    const paths = shapes
        .filter(({ nodes }) => nodes?.length)
        .map((shape) => ({
            points: flatten(shape),
            isCutter:
                shape.format_specific?.['fip001-boolean'] === 'subtraction'
        }));
    const rows = GRID.map((y) =>
        GRID.map((x) => {
            let filled = false;
            let winding = 0;
            for (const { points, isCutter } of paths) {
                const own = windingAt(x, y, points);
                if (isCutter) {
                    if (own) [filled, winding] = [false, 0];
                } else {
                    winding += own;
                    filled = winding !== 0;
                }
            }
            return filled ? '#' : '.';
        }).join('')
    );
    const placed = shapes
        .filter(({ reference }) => reference)
        .map(({ reference, transform }) => [reference, transform.translation]);
    return { rows, placed };
}

module.exports = { fillOf };
