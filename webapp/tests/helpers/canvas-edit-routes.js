/**
 * Every way the canvas and its property panel change a drawing, in one table:
 * the structural commands of `canvas-structural-commands.js` and the rest. The
 * drawings carry data the editor doesn’t know on every kind of object, and
 * objects nobody touches here, for a collaborator to change (`theirEdits`).
 */
const clipboard = require('../../js/clipboard');
const {
    AT,
    COMMANDS,
    connect,
    openStructuralCanvas,
    points,
    select
} = require('./canvas-structural-commands');
const { clone, transform } = require('./canvas-with-peer');
const {
    bakeFontDrawingOffsetsForExport,
    stripDrawingOffsetFromWorkingCopy
} = require('../../js/x-translation-utils');

const TOOL = 'com.example.tool';
const all = (contourIndex, count) =>
    points(contourIndex, ...Array.from({ length: count }, (_, i) => i));

/** Unknown data on everything, and the objects for the collaborator. */
function addTheRest(layer) {
    const prefix = layer.shapes[0].id.replace(/box$/, '');
    layer.shapes.push(
        {
            id: `${prefix}their-path`,
            closed: true,
            nodes: [
                [1200, 0],
                [1300, 0],
                [1300, 90]
            ].map(([x, y], index) => ({
                id: `${prefix}their-path${index}`,
                x,
                y,
                nodetype: 'Line',
                smooth: false
            }))
        },
        {
            id: `${prefix}their-component`,
            reference: 'dot',
            transform: transform(1210, 300)
        }
    );
    layer.anchors.push({
        id: `${prefix}their-anchor`,
        name: 'theirs',
        x: 1250,
        y: 600
    });
    layer.guides.push(
        {
            id: `${prefix}guide`,
            name: 'mine',
            pos: { x: 0, y: 650, angle: 0 }
        },
        {
            id: `${prefix}their-guide`,
            name: 'theirs',
            pos: { x: 0, y: 800, angle: 0 }
        }
    );
    const mark = (item) => {
        item.format_specific = {
            ...item.format_specific,
            [TOOL]: { note: item.id, list: [1, { deep: item.id }] }
        };
    };
    for (const item of [...layer.shapes, ...layer.anchors, ...layer.guides]) {
        mark(item);
        item.nodes?.forEach(mark);
    }
    Object.assign(layer, {
        color: { r: 10, g: 20, b: 30, a: 255 },
        height: 1200,
        vertWidth: 900,
        format_specific: {
            [TOOL]: { note: 'drawing', list: [1, 2] },
            'com.example.theirs': { value: 1 }
        }
    });
}

/** Glyph “h”: a front drawing, its background and a free one. */
function addOtherDrawings(glyphs) {
    const [n] = glyphs;
    const h = { ...clone(n), name: 'h', id: 'id-h', codepoints: [104] };
    h.layers = h.layers.slice(0, 1);
    const [front] = h.layers;
    const rename = (layer, prefix) => {
        for (const item of [
            ...layer.shapes,
            ...layer.anchors,
            ...layer.shapes.flatMap(({ nodes = [] }) => nodes)
        ])
            item.id = prefix + item.id;
        return layer;
    };
    h.layers.push(
        rename(
            {
                ...clone(front),
                id: 'B1',
                is_background: true,
                master: { type: 'DefaultForMaster', master: '' }
            },
            'back-'
        ),
        rename(
            {
                ...clone(front),
                id: 'F1',
                name: 'free',
                master: { type: 'AssociatedWithMaster', master: 'M1' }
            },
            'free-'
        )
    );
    front.background_layer_id = 'B1';
    glyphs.unshift(h);
}

const itemsOf = (drawing) =>
    [...drawing.shapes, ...drawing.anchors, ...drawing.guides].flatMap(
        (item) => [item, ...(item.nodes ?? [])]
    );

/**
 * What the collaborator changes, all in one edit: objects no route touches,
 * and a note of another app on every object that was there `before`, those the
 * route changes included.
 */
function theirEdits(d, before = d) {
    const known = new Set(itemsOf(before).map(({ id }) => id));
    for (const item of itemsOf(d))
        if (known.has(item.id))
            item.format_specific = {
                ...item.format_specific,
                'com.example.theirs': { note: item.id }
            };
    const find = (list, id) => list.find((item) => item.id?.endsWith(id));
    const path = find(d.shapes, 'their-path');
    // The bounds stay: a typed sidebearing counts from them.
    path.nodes[1].x -= 11;
    path.nodes[1].y += 12;
    const component = find(d.shapes, 'their-component');
    component.transform = {
        ...component.transform,
        translation: [1210, 319]
    };
    find(d.anchors, 'their-anchor').x += 13;
    const guide = find(d.guides, 'their-guide');
    guide.pos = { ...guide.pos, y: 817 };
    d.format_specific = {
        ...d.format_specific,
        'com.example.theirs': { value: 2 }
    };
    d.color = { r: 200, g: 100, b: 50, a: 255 };
}

const hover = (c, key, value) => ({
    hover: () => {
        c.editor[key] = value;
    }
});
const dragPoint = (c, contourIndex, nodeIndex, by, options = {}) => {
    const { x, y } =
        c.editor.getCurrentDrawingDataFromStack().shapes[contourIndex].nodes[
            nodeIndex
        ];
    return c.drag([x, y], by, {
        ...hover(c, 'hoveredPointIndex', { contourIndex, nodeIndex }),
        ...options
    });
};
const dragSide = (c, side, by, options) =>
    c.drag([side === 'left' ? 0 : 1100, 0], [by, 0], {
        ...hover(c, 'hoveredSidebearingHandle', { side, editable: true }),
        ...options
    });
async function nudge(c, selection, options, key = 'ArrowRight', extra = {}) {
    select(c, selection);
    await c.press(key, extra);
    await options?.during?.();
    await c.press(key, extra);
}
const selectGuide = (c) => {
    select(c, {});
    c.editor.selectedGuideHandle = { scope: 'drawing', index: 0 };
};
const panel = async (c, method, ...values) => {
    await c.canvas[method](...values);
    await c.canvas.flushPendingPropertyEdits();
};
const PENNED = AT.tail;
const penPointIds = (c) =>
    c.editor
        .readResolvedPenContour(
            c.editor.getCurrentDrawingDataFromStack().shapes[PENNED]
        )
        .activePoints.map(({ id }) => `${PENNED}:${id}`);
const withPen = async (c) => {
    select(c, { nodes: points(PENNED, 0) });
    await c.editor.setSelectedPathsPen(true);
};
const withStroke = (c) => {
    select(c, { nodes: points(PENNED, 0) });
    c.editor.setSelectedPathsStroke({ strokeWidth: 20, strokeHeight: 20 });
};
const cutCorner = (c) => {
    c.editor.selectedPenPointIds = new Set([penPointIds(c)[1]]);
    return c.editor.setSelectedPenPointCornerCut(true);
};
/** The outer edge of the pen path’s corner. */
const penCorner = (c) => {
    let corner;
    c.editor.forEachEvaluatedPenContour(
        c.editor.getCurrentDrawingDataFromStack().shapes,
        ({ evalRes }) => {
            corner = evalRes.handles.find(({ isCorner }) => isCorner);
        }
    );
    const { lx, ly, rx, ry, outerIsLeft } = corner;
    return outerIsLeft ? [lx, ly] : [rx, ry];
};
const PEN_KEYS = { shiftKey: true, metaKey: true };
const dragPenCorner = (c, options) =>
    c.drag(penCorner(c), [12, -9], {
        ...PEN_KEYS,
        hover: () => {},
        ...options
    });
/** The panel’s own control for the selected pen point. */
const penPanel = (c, find) => {
    c.editor.selectedPenPointIds = new Set([penPointIds(c)[1]]);
    return find(c.canvas.createPathPenPropertyCell([PENNED]));
};
const paste = (c, fragment) =>
    c.editor.pasteFromParsedClipboard({
        kind: 'selection',
        fragment: {
            format: 'counterpunch-json',
            paths: [],
            components: [],
            anchors: [],
            guides: [],
            keepAbsoluteCoords: true,
            ...fragment
        }
    });

/**
 * `prepare` runs before anything is compared. `during` marks a route with a
 * middle: a drag or a held key, that a remote edit can come into. `writes`
 * names the app-specific entries a route changes on purpose.
 */
const EDITS = [
    ...[
        ['a point', 'square', 1, {}],
        ['a smooth point', 'round', 3, {}],
        ['a handle', 'round', 4, {}],
        ['a handle, Alt held', 'round', 4, { altKey: true }],
        ['a point with its curves', 'round', 3, { altKey: true, metaKey: true }]
    ].map(([name, shape, node, keys]) => ({
        name: `drag ${name}`,
        during: true,
        run: (c, options) =>
            dragPoint(c, AT[shape], node, [30, 16], { ...keys, ...options })
    })),
    {
        name: 'drag points, a component and an anchor together',
        during: true,
        run: (c, options) => {
            select(c, {
                nodes: points(AT.square, 1, 2),
                components: [AT.dot],
                anchors: [0]
            });
            return dragPoint(c, AT.square, 1, [30, 16], options);
        }
    },
    {
        name: 'drag a component',
        during: true,
        run: (c, options) =>
            c.drag([40, 40], [30, 16], {
                ...hover(c, 'hoveredComponentIndex', AT.dot),
                ...options
            })
    },
    {
        name: 'drag an anchor',
        during: true,
        run: (c, options) =>
            c.drag([250, 500], [30, 16], {
                ...hover(c, 'hoveredAnchorIndex', 0),
                ...options
            })
    },
    {
        name: 'drag a guide',
        during: true,
        run: (c, options) =>
            c.drag([0, 650], [0, 16], {
                ...hover(c, 'hoveredGuideHandle', {
                    scope: 'drawing',
                    index: 0
                }),
                ...options
            })
    },
    ...['left', 'right'].map((side) => ({
        name: `drag the ${side} sidebearing`,
        during: true,
        shifts: side === 'left',
        run: (c, options) => dragSide(c, side, 30, options)
    })),
    {
        name: 'scale the selection',
        during: true,
        run: (c, options) => {
            select(c, {
                nodes: all(AT.square, 4),
                components: [AT.dot],
                anchors: [0]
            });
            return c.drag([500, 300], [30, 16], {
                ...hover(c, 'hoveredResizeHandle', {
                    key: 'right',
                    x: 500,
                    y: 300,
                    actualX: 500,
                    actualY: 300,
                    xRole: 1,
                    yRole: 0,
                    cursor: 'ew-resize'
                }),
                ...options
            });
        }
    },
    ...[
        ['a point', { nodes: points(AT.square, 1) }],
        ['a component', { components: [AT.dot] }],
        ['an anchor', { anchors: [0] }],
        [
            'points, a component and an anchor',
            {
                nodes: points(AT.square, 1, 2),
                components: [AT.dot],
                anchors: [0]
            }
        ]
    ].map(([name, selection]) => ({
        name: `arrow key on ${name}`,
        during: true,
        run: (c, options) => nudge(c, selection, options)
    })),
    {
        name: 'Alt and arrow key on a point',
        during: true,
        run: (c, options) =>
            nudge(c, { nodes: points(AT.round, 3) }, options, 'ArrowRight', {
                altKey: true
            })
    },
    ...['left', 'right'].map((side) => ({
        name: `arrow key on the ${side} sidebearing`,
        during: true,
        shifts: side === 'left',
        run: (c, options) => {
            c.editor.selectedSidebearingHandle = { side, editable: true };
            return nudge(c, {}, options);
        }
    })),
    ...['left', 'right'].map((side) => ({
        name: `type the ${side} sidebearing`,
        shifts: side === 'left',
        run: (c) => panel(c, 'commitPropertyPanelValue', side, '77')
    })),
    {
        name: 'Enter on a smooth point',
        run: (c) => {
            select(c, { nodes: points(AT.round, 3) });
            return c.press('Enter');
        }
    },
    {
        name: 'delete an anchor',
        gone: ['top'],
        run: (c) => {
            select(c, { anchors: [0] });
            return c.press('Delete');
        }
    },
    {
        name: 'delete a guide',
        gone: ['guide'],
        run: (c) => {
            selectGuide(c);
            return c.press('Delete');
        }
    },
    ...[
        ['name', ['commitAnchorNamePropertyPanelValue', 'mark']],
        ['position', ['commitAnchorPositionPropertyPanelValue', 'x', '333']]
    ].map(([what, call]) => ({
        name: `type an anchor’s ${what}`,
        run: (c) => {
            select(c, { anchors: [0] });
            return panel(c, ...call);
        }
    })),
    ...[
        ['name', ['commitGuideNamePropertyPanelValue', 'other']],
        ['position', ['commitGuidePositionPropertyPanelValue', 'y', '333']],
        ['angle', ['commitGuidePositionPropertyPanelValue', 'angle', '30']]
    ].map(([what, call]) => ({
        name: `type a guide’s ${what}`,
        run: (c) => {
            selectGuide(c);
            return panel(c, ...call);
        }
    })),
    {
        name: 'make a guide global',
        gone: ['guide'],
        run: (c) => {
            selectGuide(c);
            return panel(c, 'commitGuideGlobalPropertyPanelValue', true);
        }
    },
    ...[
        [
            'position',
            ['commitComponentTransformPropertyPanelValue', 'translateX', '55']
        ],
        [
            'scale',
            ['commitComponentTransformPropertyPanelValue', 'scaleX', '1.5']
        ],
        ['anchor', ['commitComponentAnchorPropertyPanelValue', 'bottom']],
        ['alignment', ['commitComponentAutoAlignmentPropertyPanelValue', true]]
    ].map(([what, call]) => ({
        name: `set a component’s ${what}`,
        run: (c) => {
            select(c, { components: [AT.dot] });
            return panel(c, ...call);
        }
    })),
    {
        name: 'replace a component',
        run: (c) => {
            const drawing = c.model('n');
            select(c, { components: [AT.dot] });
            return c.canvas.commitComponentReferenceChange(
                drawing,
                drawing.shapes[AT.dot].asComponent(),
                'space'
            );
        }
    },
    {
        name: 'add a component',
        run: (c) => c.canvas.addComponentToDrawing(c.model('n'), 'dot')
    },
    {
        name: 'add an anchor',
        run: (c) =>
            c.canvas.addAnchorAtPosition(c.model('n'), 'new', {
                x: 40,
                y: 50
            })
    },
    {
        name: 'add a guide',
        run: (c) => c.canvas.addGuideAtPosition({ x: 40, y: 50 })
    },
    {
        name: 'paste an anchor and a guide',
        run: (c) =>
            paste(c, {
                anchors: [{ name: 'pasted', x: 40, y: 50 }],
                guides: [{ name: 'pasted', x: 0, y: 44, angle: 0 }]
            })
    },
    {
        name: 'cut a contour to the clipboard',
        gone: ['square', 'square0', 'square1', 'square2', 'square3'],
        run: async (c) => {
            const spy = jest
                .spyOn(clipboard, 'writeClipboardDocumentAsync')
                .mockResolvedValue(true);
            select(c, { nodes: all(AT.square, 4) });
            await c.editor.cutSelectionToClipboard();
            spy.mockRestore();
        }
    },
    {
        name: 'copy a contour to the background',
        glyph: 'h',
        run: (c) => {
            select(c, { nodes: all(AT.square, 4) });
            return c.editor.copySelectedShapesToPairedDrawing();
        }
    },
    {
        name: 'set a stroke',
        writes: ['tail'],
        run: withStroke
    },
    {
        name: 'clear a stroke',
        prepare: withStroke,
        writes: ['tail'],
        run: (c) => {
            select(c, { nodes: points(PENNED, 0) });
            c.editor.setSelectedPathsStroke(null);
        }
    },
    {
        name: 'add a pen point',
        prepare: withStroke,
        writes: ['tail1'],
        run: (c) => {
            select(c, { nodes: points(PENNED, 1) });
            c.editor.setSelectedNodesPenPoint({ width: 60 });
        }
    },
    {
        name: 'add a pen point between nodes',
        prepare: withStroke,
        writes: ['tail1'],
        run: (c) => {
            c.editor.addPenPointAtSegmentParam(
                PENNED,
                1,
                0.4,
                c.editor.beginCanvasEdit()
            );
        }
    },
    {
        name: 'delete a pen point',
        prepare: (c) => {
            withStroke(c);
            select(c, { nodes: points(PENNED, 1) });
            c.editor.setSelectedNodesPenPoint({ width: 60 });
        },
        writes: ['tail1'],
        run: (c) => {
            c.editor.selectedPenPoint = {
                contourIndex: PENNED,
                nodeIndex: 1,
                t: 1
            };
            return c.press('Delete');
        }
    },
    { name: 'turn a contour into a pen path', writes: ['tail'], run: withPen },
    {
        name: 'turn a pen path back',
        prepare: withPen,
        writes: ['tail'],
        run: (c) => {
            select(c, { nodes: points(PENNED, 0) });
            return c.editor.setSelectedPathsPen(false);
        }
    },
    {
        name: 'cut a pen path’s corner in the panel',
        prepare: withPen,
        writes: ['tail'],
        run: (c) => {
            const boxes = penPanel(c, (cell) =>
                cell.querySelectorAll('input[type=checkbox]')
            );
            // The first one makes it a pen path.
            boxes[1].checked = true;
            boxes[1].dispatchEvent(new Event('change'));
        }
    },
    {
        name: 'cut a pen path’s corner by double-clicking it',
        prepare: withPen,
        writes: ['tail'],
        run: async (c) => {
            const [x, y] = penCorner(c);
            await c.drag([x, y], [0, 0], {
                ...PEN_KEYS,
                detail: 2,
                hover: () => {}
            });
        }
    },
    {
        name: 'take a pen path’s corner cut back',
        prepare: async (c) => {
            await withPen(c);
            await cutCorner(c);
        },
        writes: ['tail'],
        run: (c) => {
            c.editor.selectedPenPointIds = new Set([penPointIds(c)[1]]);
            return c.editor.setSelectedPenPointCornerCut(false);
        }
    },
    {
        name: 'drag a pen path’s corner cut',
        prepare: async (c) => {
            await withPen(c);
            await cutCorner(c);
        },
        writes: ['tail'],
        run: dragPenCorner
    },
    {
        name: 'drag a pen path’s corner',
        prepare: withPen,
        writes: ['tail'],
        run: dragPenCorner
    },
    {
        name: 'type a pen path’s tension in the panel',
        prepare: withPen,
        writes: ['tail'],
        run: (c) => {
            const field = penPanel(c, (cell) =>
                cell.querySelector('[data-property-field=pen-tension-out]')
            );
            field.value = '1.4';
            field.dispatchEvent(new Event('change'));
        }
    },
    {
        name: 'set a pen path’s tension',
        prepare: withPen,
        writes: ['tail'],
        run: (c) => {
            c.editor.selectedPenPointIds = new Set([penPointIds(c)[1]]);
            return c.editor.setSelectedPenPointTension('in', 1.4);
        }
    },
    {
        name: 'delete a point of a pen path',
        prepare: withPen,
        writes: ['tail'],
        run: (c) => {
            c.editor.selectedPenPointIds = new Set([penPointIds(c)[1]]);
            return c.press('Delete');
        }
    },
    {
        name: 'drag a pen path’s thickness',
        prepare: withPen,
        during: true,
        writes: ['tail'],
        run: (c, options) => {
            c.editor.selectedPenPointIds = new Set([penPointIds(c)[1]]);
            return c.drag([20, 900], [30, 16], {
                shiftKey: true,
                metaKey: true,
                hover: () => {},
                ...options
            });
        }
    },
    {
        name: 'connect a path with a pen path',
        prepare: withPen,
        gone: ['tail', 'open3'],
        writes: ['open'],
        run: (c) => connect(c, [AT.open, 'end'], [AT.tail, 'start'])
    },
    {
        name: 'split a pen path',
        prepare: withPen,
        writes: ['tail'],
        run: (c) => {
            c.editor.cutPathAtNode(
                points(PENNED, 1)[0],
                c.editor.beginCanvasEdit()
            );
        }
    },
    // Other kinds of drawings.
    ...[
        ['a background drawing', 'B1'],
        ['a free drawing', 'F1']
    ].flatMap(([kind, drawing]) => [
        {
            name: `drag a point of ${kind}`,
            glyph: 'h',
            drawing,
            during: true,
            run: (c, options) => dragPoint(c, AT.square, 1, [30, 16], options)
        },
        {
            name: `delete a point of ${kind}`,
            glyph: 'h',
            drawing,
            // The free drawing is linked with its front drawing.
            gone:
                drawing === 'B1'
                    ? ['back-square1']
                    : ['free-square1', 'square1'],
            run: (c) => {
                select(c, { nodes: points(AT.square, 1) });
                return c.press('Delete');
            }
        }
    ])
];

const ROUTES = [...COMMANDS, ...EDITS];

/** The drawing with its `offset` in the coordinates, as the canvas shows it. */
const shown = (drawing) =>
    bakeFontDrawingOffsetsForExport({ glyphs: [{ layers: [drawing] }] })
        .glyphs[0].layers[0];
/** The same outline, stored with an `offset`, as a left sidebearing edit does. */
const storeWithOffset = (layer, offset) =>
    Object.assign(
        layer,
        clone(stripDrawingOffsetFromWorkingCopy({ ...layer, offset }))
    );

/**
 * A canvas on a drawing full of data the editor doesn’t know. `offsets` has a
 * stored offset by drawing id.
 */
async function openRoute(route, { offsets, ...options } = {}) {
    const c = openStructuralCanvas({
        ...options,
        decorate(glyphs) {
            if (route.glyph) addOtherDrawings(glyphs);
            glyphs[0].layers.forEach(addTheRest);
            for (const layer of offsets ? glyphs[0].layers : [])
                storeWithOffset(layer, offsets[layer.id]);
        }
    });
    // There is no compile worker: fetching an interpolated drawing fails.
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const name = route.glyph ?? 'n';
    const drawingId = route.drawing ?? 'M1';
    if (route.glyph) c.edit(name, drawingId);
    await route.prepare?.(c);
    await c.editor.flushPendingKeyboardPreviewCommit();
    select(c, {});
    c.editor.selectedPenPointIds.clear();
    return { ...c, name, drawingId };
}

/** Run the route to its end, commit included. */
async function runRoute(c, route, options) {
    await route.run(c, options);
    await c.editor.flushPendingKeyboardPreviewCommit();
    await c.canvas.flushPendingPropertyEdits();
    await c.editor._activeDragCommitPromise;
}

module.exports = {
    ROUTES,
    TOOL,
    itemsOf,
    openRoute,
    runRoute,
    shown,
    storeWithOffset,
    theirEdits
};
