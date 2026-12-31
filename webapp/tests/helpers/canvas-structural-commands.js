/**
 * Every canvas command that changes a drawing’s structure, in one table: how
 * to run it on `openStructuralCanvas()`, and which stored shapes and nodes it
 * removes. Everything not named there still exists afterwards.
 */
const clipboard = require('../../js/clipboard');
const undoRedoContext = require('../../js/undo-redo-context');
const { glyph, openCanvasWithPeer, transform } = require('./canvas-with-peer');

const path = (id, closed, nodes) => ({
    id,
    closed,
    nodes: nodes.map(([x, y, nodetype = 'Line', smooth = false], index) => ({
        id: `${id}${index}`,
        x,
        y,
        nodetype,
        smooth
    }))
});

/** Shape indexes in glyph “n”. */
const AT = { box: 0, open: 1, dot: 2, round: 3, tail: 4, square: 5, dot2: 6 };

const outline = (prefix, shift) =>
    [
        path('box', true, [
            [100, 0],
            [400, 0],
            [400, 200, 'OffCurve'],
            [300, 500, 'OffCurve'],
            [100, 500, 'Curve']
        ]),
        path('open', false, [
            [600, 0, 'Move'],
            [700, 20],
            [740, 90],
            [800, 200]
        ]),
        { id: 'dot', reference: 'dot', transform: transform(20, 30) },
        path('round', true, [
            [600, 400, 'Curve', true],
            [600, 455, 'OffCurve'],
            [645, 500, 'OffCurve'],
            [700, 500, 'Curve', true],
            [755, 500, 'OffCurve'],
            [800, 455, 'OffCurve'],
            [800, 400, 'Curve', true],
            [800, 345, 'OffCurve'],
            [755, 300, 'OffCurve'],
            [700, 300, 'Curve', true],
            [645, 300, 'OffCurve'],
            [600, 345, 'OffCurve']
        ]),
        path('tail', false, [
            [900, 300, 'Move'],
            [950, 350],
            [1000, 480]
        ]),
        path('square', true, [
            [300, 100],
            [500, 100],
            [500, 300],
            [300, 300]
        ]),
        { id: 'dot2', reference: 'dot', transform: transform(220, 630) }
    ].map((shape) => ({
        ...shape,
        id: prefix + shape.id,
        ...(shape.nodes
            ? {
                  nodes: shape.nodes.map((node) => ({
                      ...node,
                      id: prefix + node.id,
                      x: node.x + shift
                  }))
              }
            : {})
    }));

const drawing = (id, prefix, shift) => ({
    id,
    width: 1100,
    master: { type: 'DefaultForMaster', master: id },
    shapes: outline(prefix, shift),
    anchors: [
        { id: `${prefix}top`, name: 'top', x: 250 + shift, y: 500 },
        { id: `${prefix}bottom`, name: 'bottom', x: 250 + shift, y: 0 }
    ],
    guides: []
});

const glyphs = () => {
    const n = glyph('n', 110, {});
    // Two compatible drawings, so commands reach the linked one too.
    n.layers = [drawing('M1', '', 0), drawing('M2', 'bold-', 7)];
    const dot = glyph('dot', 46, {
        shapes: [
            path('d', true, [
                [0, 0],
                [90, 0],
                [90, 90]
            ])
        ]
    });
    dot.layers.push({
        ...dot.layers[0],
        id: 'M2',
        master: { type: 'DefaultForMaster', master: 'M2' }
    });
    return [n, dot];
};

/** `decorate` may add to the glyphs before they are opened. */
function openStructuralCanvas({ decorate, ...options } = {}) {
    const list = glyphs();
    decorate?.(list);
    const c = openCanvasWithPeer(list, {
        stations: ['M1', 'M2'],
        ...options
    });
    c.edit('n');
    return c;
}

/** The stored outline as the document holds it, without any reader. */
function storedOutline(engine, drawingId = 'M1', name = 'n') {
    const map = engine._glyphMapForName(name).get('layers').get(drawingId);
    const topology = JSON.parse(map.get('geometryTopology'));
    const entries = (key) => {
        const found = {};
        map.get(key).forEach((value, id) => {
            found[id] = value?.toJSON ? value.toJSON() : value;
        });
        return found;
    };
    return {
        topology,
        shapes: topology.shapes.map(({ id }) => id),
        nodes: topology.shapes.flatMap((shape) => shape.n ?? []),
        positions: entries('nodePositionsById'),
        shapeData: entries('shapeDataById')
    };
}

const all = (id, count) => Array.from({ length: count }, (_, i) => id + i);
const points = (contourIndex, ...nodes) =>
    nodes.map((nodeIndex) => ({ contourIndex, nodeIndex }));
const pathIndexOf = (c, shapeIndex) =>
    c.editor.getPathIndexForShapeIndex(shapeIndex);

function select(c, { nodes = [], components = [], anchors = [] }) {
    c.editor.selectedPoints = nodes;
    c.editor.selectedComponents = components;
    c.editor.selectedAnchors = anchors;
}
async function remove(c, selection) {
    select(c, selection);
    await c.press('Delete');
}
async function onSegment(c, shapeIndex, segment, run) {
    const { Drawing } = require('../../js/babelfont-model');
    // Brings a canvas that is behind in step; a real pointer hovers again.
    const edit = c.editor.beginCanvasEdit();
    const shape = c.editor.getCurrentDrawingDataFromStack().shapes[shapeIndex];
    const descriptor = Drawing.getPathSegmentDescriptors(shape)[segment];
    c.editor.hoveredAddPointPreview = {
        shapeIndex,
        pathIndex: pathIndexOf(c, shapeIndex),
        segmentId: descriptor.segmentId,
        t: 0.5
    };
    await run(edit, {
        shapeIndex,
        pathIndex: pathIndexOf(c, shapeIndex),
        descriptor
    });
}
function menu(c, action, shapeIndex, nodeIndex = null) {
    c.editor.canvasContextMenuTarget = c.editor.describeContextMenuPath(
        shapeIndex,
        pathIndexOf(c, shapeIndex),
        nodeIndex
    );
    return c.editor.handleCanvasContextMenuAction(action);
}
const insertPoint = (c, shapeIndex, segment) =>
    onSegment(c, shapeIndex, segment, (edit) =>
        c.editor.commitHoveredAddPointPreview(edit)
    );
const decompose = (c, shapeIndex) => {
    c.editor.canvasContextMenuTarget = {
        shapeIndex,
        nodeIndex: null,
        isComponent: true
    };
    return c.editor.handleCanvasContextMenuAction('decompose-component');
};
const connect = (c, [fromShape, fromEdge], [toShape, toEdge]) => {
    const ref = (shapeIndex, edge) => ({
        shapeIndex,
        pathIndex: pathIndexOf(c, shapeIndex),
        nodeIndex:
            edge === 'start'
                ? 0
                : c.editor.getCurrentDrawingDataFromStack().shapes[shapeIndex]
                      .nodes.length - 1,
        edge
    });
    c.editor.completeOpenPathEndpointConnection(
        ref(fromShape, fromEdge),
        ref(toShape, toEdge),
        { edit: c.editor.beginCanvasEdit(), compileReason: 'test' }
    );
};
const pen = (c, clicks, { from = null, close = false } = {}) => {
    const { editor, canvas } = c;
    select(c, { nodes: from ? [from] : [] });
    clicks.forEach(([x, y], index) => {
        canvas.mouseX = x;
        canvas.mouseY = y;
        editor.hoveredPointIndex = null;
        const edit = editor.beginCanvasEdit();
        if (index === 0) editor.beginCommandPathDrawing(edit);
        else editor.tryHandleActivePathDrawingSessionClick(edit);
    });
    if (close) {
        const shapeIndex = editor.getActivePathDrawingSession().shapeIndex;
        editor.hoveredPointIndex = { contourIndex: shapeIndex, nodeIndex: 0 };
        editor.tryHandleActivePathDrawingSessionClick(editor.beginCanvasEdit());
        editor.hoveredPointIndex = null;
    }
    editor.abortActivePathDrawingSession();
};
const clipboardOf = (...shapeIndexes) => {
    const shapes = outline('', 0);
    return {
        kind: 'selection',
        fragment: {
            format: 'counterpunch-json',
            paths: shapeIndexes
                .filter((index) => shapes[index].nodes)
                .map((index) => shapes[index]),
            components: shapeIndexes
                .filter((index) => shapes[index].reference)
                .map((index) => ({
                    reference: shapes[index].reference,
                    transform: [1, 0, 0, 1, 20, 30]
                })),
            anchors: [],
            guides: [],
            keepAbsoluteCoords: true
        }
    };
};
const replacementPayloads = () => [
    {
        type: clipboard.COUNTERPUNCH_CLIPBOARD_MIME,
        data: clipboard.stringifyClipboardDocument(
            clipboard.buildSelectionClipboardDocument({
                paths: [
                    {
                        closed: true,
                        nodes: [
                            [310, 110],
                            [520, 110],
                            [520, 330],
                            [310, 330]
                        ].map(([x, y]) => ({ x, y, nodetype: 'Line' }))
                    }
                ]
            })
        )
    }
];
async function altDrag(c, selection, from) {
    select(c, selection);
    await c.drag(from, [40, 60], {
        altKey: true,
        hover: () => {
            if (selection.nodes?.length)
                [c.editor.hoveredPointIndex] = selection.nodes;
            else [c.editor.hoveredComponentIndex] = selection.components;
        }
    });
}

/**
 * `gone`: ids of the stored shapes and nodes the command removes.
 * `moved`: ids of nodes whose place it changes.
 * `goneAnchors`: ids of the anchors it removes.
 * `onlyCurrent`: it leaves the linked drawing alone.
 */
const COMMANDS = [
    {
        name: 'insert a point on a line',
        run: (c) => insertPoint(c, AT.box, 0)
    },
    {
        name: 'insert a point on a curve',
        gone: ['box2', 'box3'],
        run: (c) => insertPoint(c, AT.box, 1)
    },
    {
        name: 'delete a point between lines',
        gone: ['square1'],
        run: (c) => remove(c, { nodes: points(AT.square, 1) })
    },
    {
        name: 'delete a point between curves',
        gone: ['round3', 'round1', 'round2', 'round4', 'round5'],
        run: (c) => remove(c, { nodes: points(AT.round, 3) })
    },
    {
        name: 'delete the start point',
        gone: ['square0'],
        run: (c) => remove(c, { nodes: points(AT.square, 0) })
    },
    {
        name: 'delete a point before the closing curve',
        gone: ['round7', 'round8', 'round9', 'round10', 'round11'],
        run: (c) => remove(c, { nodes: points(AT.round, 9) })
    },
    {
        name: 'delete a curve’s start point',
        gone: ['round0', 'round1', 'round2', 'round10', 'round11'],
        run: (c) => remove(c, { nodes: points(AT.round, 0) })
    },
    {
        name: 'insert a point on the closing curve',
        gone: ['round10', 'round11'],
        run: (c) => insertPoint(c, AT.round, 3)
    },
    {
        name: 'delete a handle',
        gone: ['box2', 'box3'],
        run: (c) => remove(c, { nodes: points(AT.box, 2) })
    },
    {
        name: 'delete an open path’s end',
        gone: ['open3'],
        run: (c) => remove(c, { nodes: points(AT.open, 3) })
    },
    {
        name: 'delete a contour',
        gone: ['square', ...all('square', 4)],
        run: (c) => remove(c, { nodes: points(AT.square, 0, 1, 2, 3) })
    },
    {
        name: 'delete a component',
        gone: ['dot'],
        run: (c) => remove(c, { components: [AT.dot] })
    },
    {
        name: 'delete a point, a component and an anchor',
        gone: ['square1', 'dot'],
        goneAnchors: ['top'],
        run: (c) =>
            remove(c, {
                nodes: points(AT.square, 1),
                components: [AT.dot],
                anchors: [0]
            })
    },
    {
        name: 'cut the selection',
        gone: ['square', ...all('square', 4), 'dot'],
        run: (c) =>
            remove(c, {
                nodes: points(AT.square, 0, 1, 2, 3),
                components: [AT.dot]
            })
    },
    {
        name: 'reverse a closed path',
        run: (c) => menu(c, 'reverse-path-direction', AT.box)
    },
    {
        name: 'reverse an open path',
        run: (c) => menu(c, 'reverse-path-direction', AT.open)
    },
    {
        name: 'set the start point',
        run: (c) => menu(c, 'set-start-node', AT.box, 1)
    },
    {
        name: 'set the start point after a curve',
        run: (c) => menu(c, 'set-start-node', AT.round, 6)
    },
    ...['front', 'back', 'forward', 'backward'].map((to) => ({
        name: `move a contour ${to}`,
        run: (c) => {
            select(c, { nodes: points(AT.dot + 1, 0) });
            c.editor.moveSelectedShapes(to);
        }
    })),
    {
        name: 'open a closed path',
        run: (c) => {
            c.editor.cutPathAtNode(
                points(AT.square, 2)[0],
                c.editor.beginCanvasEdit()
            );
        }
    },
    {
        name: 'cut a closed path on a segment',
        run: (c) =>
            onSegment(c, AT.square, 1, (edit) =>
                c.editor.commitCutAtHoveredAddPointPreview(edit)
            )
    },
    {
        name: 'split an open path',
        run: (c) => {
            c.editor.cutPathAtNode(
                points(AT.open, 2)[0],
                c.editor.beginCanvasEdit()
            );
        }
    },
    {
        name: 'connect two open paths',
        gone: ['tail', 'open3'],
        run: (c) => connect(c, [AT.open, 'end'], [AT.tail, 'start'])
    },
    {
        name: 'connect two open paths, both turned round',
        gone: ['tail', 'open0'],
        run: (c) => connect(c, [AT.open, 'start'], [AT.tail, 'end'])
    },
    {
        name: 'close an open path',
        run: (c) => connect(c, [AT.open, 'end'], [AT.open, 'start'])
    },
    {
        name: 'close an open path by dragging its end onto its start',
        gone: ['open3'],
        run: (c) => {
            select(c, {});
            return c.drag([800, 200], [-200, -200], {
                hover: () => {
                    [c.editor.hoveredPointIndex] = points(AT.open, 3);
                }
            });
        }
    },
    {
        name: 'slide a smooth point along its curve',
        moved: ['round7', 'round8', 'round9', 'round10', 'round11'],
        run: (c) =>
            c.drag([700, 300], [40, 5], {
                altKey: true,
                shiftKey: true,
                hover: () => {
                    [c.editor.hoveredPointIndex] = points(AT.round, 9);
                }
            })
    },
    {
        name: 'make a smooth point a corner',
        onlyCurrent: true,
        run: (c) => c.editor.togglePointSmooth(points(AT.round, 3)[0])
    },
    {
        name: 'subtract a contour',
        run: (c) => {
            select(c, { nodes: points(AT.square, 0) });
            c.editor.setSelectedPathsSubtraction(true);
        }
    },
    {
        name: 'replace a contour in place',
        onlyCurrent: true,
        moved: all('square', 4),
        run: async (c) => {
            const spies = [
                jest
                    .spyOn(undoRedoContext, 'isViewFocused')
                    .mockReturnValue(true),
                jest
                    .spyOn(clipboard, 'readClipboardPayloadsAsync')
                    .mockResolvedValue(replacementPayloads())
            ];
            select(c, { nodes: points(AT.square, 0, 1, 2, 3) });
            await c.editor.replaceSelectedPathsInPlace();
            spies.forEach((spy) => spy.mockRestore());
        }
    },
    {
        name: 'expand a stroke',
        // The stroke is one, expanding it another.
        undoSteps: 2,
        gone: ['tail', ...all('tail', 3)],
        run: (c) => {
            select(c, { nodes: points(AT.tail, 0) });
            c.editor.setSelectedPathsStroke({
                strokeWidth: 20,
                strokeHeight: 20
            });
            c.editor.expandSelectedPathsStroke();
        }
    },
    {
        name: 'draw an open path',
        run: (c) =>
            pen(c, [
                [20, 700],
                [60, 720],
                [90, 790]
            ])
    },
    {
        name: 'draw a closed path',
        run: (c) =>
            pen(
                c,
                [
                    [20, 700],
                    [60, 720],
                    [90, 790]
                ],
                { close: true }
            )
    },
    {
        name: 'draw on from an open path’s end',
        run: (c) => pen(c, [[850, 260]], { from: points(AT.open, 3)[0] })
    },
    {
        name: 'draw on from an open path’s start',
        run: (c) => pen(c, [[560, 10]], { from: points(AT.open, 0)[0] })
    },
    {
        name: 'turn a line into a curve',
        run: (c) =>
            onSegment(c, AT.square, 0, (edit, hit) => {
                c.editor.convertLineSegmentToCurve(hit, edit);
                c.editor.finalizePendingCommandPathEdit();
            })
    },
    {
        name: 'paste a contour and a component',
        run: (c) => {
            c.editor.pasteFromParsedClipboard(clipboardOf(AT.square, AT.dot));
        }
    },
    {
        name: 'Alt-drag a copy of a contour',
        run: (c) =>
            altDrag(c, { nodes: points(AT.square, 0, 1, 2, 3) }, [300, 100])
    },
    {
        name: 'Alt-drag a copy of a component',
        run: (c) => altDrag(c, { components: [AT.dot] }, [40, 40])
    },
    {
        name: 'unite two contours',
        gone: ['box', ...all('box', 5), 'square', ...all('square', 4)],
        run: async (c) => {
            // As many nodes as the contour it replaces.
            const result = [
                {
                    closed: true,
                    nodes: outline('', 0)[AT.box].nodes.map(
                        ({ x, y, nodetype }) => ({ x: x + 1, y, nodetype })
                    )
                }
            ];
            const saved = window.fontCompilation;
            window.fontCompilation = {
                ...saved,
                requestBooleanOpPaths: async (_op, sets) =>
                    sets.map(() => result)
            };
            select(c, {
                nodes: [
                    ...points(AT.box, 0, 1, 2, 3, 4),
                    ...points(AT.square, 0, 1, 2, 3)
                ]
            });
            try {
                await c.editor.applySelectedPathBoolean('union');
            } finally {
                window.fontCompilation = saved;
            }
        }
    },
    {
        name: 'decompose a component',
        gone: ['dot'],
        run: (c) => decompose(c, AT.dot)
    },
    {
        name: 'decompose the second of two components',
        gone: ['dot2'],
        run: (c) => decompose(c, AT.dot2)
    }
];

const moveNodes = (...ids) => ({
    ids,
    change: (d) => {
        for (const { nodes = [] } of d.shapes)
            for (const node of nodes)
                if (ids.includes(node.id.replace('bold-', ''))) {
                    node.x += 13;
                    node.y += 17;
                }
    }
});
/** What a collaborator may move meanwhile, by stored id. */
const MOVES = [
    { name: 'a point', ...moveNodes('square2') },
    { name: 'a handle', ...moveNodes('box2') },
    { name: 'a smooth point', ...moveNodes('round6', 'round5', 'round7') },
    { name: 'an open path’s end', ...moveNodes('open3') },
    { name: 'a whole contour', ...moveNodes(...all('box', 5)) },
    {
        name: 'a component',
        ids: ['dot'],
        change: (d) => {
            d.shapes.find(({ id }) => /^(bold-)?dot$/.test(id)).transform =
                transform(33, 47);
        }
    },
    {
        name: 'an anchor',
        ids: ['top'],
        change: (d) => {
            d.anchors[0].x += 13;
        }
    }
];

module.exports = {
    MOVES,
    AT,
    COMMANDS,
    connect,
    insertPoint,
    menu,
    remove,
    openStructuralCanvas,
    points,
    select,
    storedOutline
};
