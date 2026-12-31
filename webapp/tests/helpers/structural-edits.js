/**
 * Two or more real engines on one glyph, for tests of simultaneous
 * structural edits: glyph “A” has two contours and a component, and is drawn
 * at two stations.
 */
const { Font } = require('../../js/babelfont-model');
const { PatchSyncEngine } = require('../../js/patch-sync-engine');
const { withFullReplayValues } = require('../../js/collaboration-message');
const Y = require('../../js/rust-yrs');

const GLYPH = 'glyph:id-A';

const clone = (value) => JSON.parse(JSON.stringify(value));

const at = (x, y) => ({
    translation: [x, y],
    scale: [1, 1],
    rotation: 0,
    skew: [0, 0],
    order: 'RestOfTheWorld'
});

const contour = (id, points) => ({
    id,
    closed: true,
    nodes: points.map(([x, y, nodetype = 'Line'], index) => ({
        id: `${id}${index}`,
        x,
        y,
        nodetype,
        smooth: false
    }))
});

const drawing = (station, shapes) => ({
    id: station,
    width: 500,
    master: { type: 'DefaultForMaster', master: station },
    shapes: clone(shapes),
    anchors: [{ id: `anchor-${station}`, name: 'top', x: 100, y: 700 }],
    guides: []
});

const station = (id, name) => ({
    id,
    name: { dflt: name },
    location: {},
    guides: [],
    metrics: {},
    kerning: {}
});

function fontJson() {
    const outline = [
        contour('p', [
            [0, 0],
            [300, 0],
            [300, 100, 'OffCurve'],
            [200, 300, 'OffCurve'],
            [0, 300, 'Curve']
        ]),
        contour('q', [
            [400, 0],
            [450, 0],
            [450, 50],
            [400, 50]
        ]),
        { id: 'c1', reference: 'b', transform: at(5, 5) }
    ];
    const triangle = [
        contour('z', [
            [0, 0],
            [10, 0],
            [10, 10]
        ])
    ];
    const glyph = (name, codepoint, shapes) => ({
        name,
        id: `id-${name}`,
        category: 'Base',
        codepoints: [codepoint],
        exported: true,
        layers: [drawing('M1', shapes), drawing('M2', shapes)]
    });
    return {
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [station('M1', 'Regular'), station('M2', 'Bold')],
        features: { classes: {}, prefixes: {}, features: [] },
        glyphs: [glyph('b', 98, triangle), glyph('A', 65, outline)]
    };
}

const windows = [];

function use(win) {
    window.patchSyncEngine = win.engine;
    window.changeBridge = win.engine;
    window.currentFontModel = win.model;
    if (win.fontManager) window.fontManager = win.fontManager;
}

/** Opens a window on `state` (a document set), or on the font itself. */
function openWindow(name, state = null, clientId = null, font = fontJson()) {
    const engine = new PatchSyncEngine(name);
    const win = {
        name,
        engine,
        out: [],
        problems: [],
        refusedItems: [],
        corrections: []
    };
    engine.onHistoryCorrected((correction) =>
        win.corrections.push(clone(correction))
    );
    engine.onHistoryReplayProblem((problem) => {
        win.problems.push(`${problem.kind}:${problem.reason}`);
        win.refusedItems.push(problem.historyItemId);
    });
    if (state) {
        engine.setFontJson(clone(font));
        engine.applyDocumentSetState(state);
    } else engine.initFromJson(clone(font));
    if (clientId !== null) engine._docForId(GLYPH).clientID = clientId;
    use(win);
    win.model = Font.fromData(engine.getDocView());
    use(win);
    engine.onLocalUpdate((update, message, entries, documentId, meta) =>
        win.out.push({
            update: update.slice(),
            message,
            // What window sync gives the user’s other windows.
            shared: withFullReplayValues(message, entries, meta.stepDocuments),
            documentId
        })
    );
    windows.push(win);
    return win;
}

/** Two collaborators on the same font. The higher client id wins. */
function openPair(firstWins, font) {
    const a = openWindow('A', null, firstWins ? 900 : 100, font);
    const b = openWindow(
        'B',
        a.engine.encodeDocumentSet(),
        firstWins ? 100 : 900,
        font
    );
    return [a, b];
}

function closeWindows() {
    for (const win of windows.splice(0)) win.engine.destroy();
}

function edit(win, change, stationId = 'M1') {
    use(win);
    win.engine.beginTransaction('edit', null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    change(drawingOf(win, stationId));
    win.engine.endTransaction();
}

/** What the canvas does: commits the whole drawing with the edit in it. */
function commitDrawing(win, change, stationId = 'M1', label = 'edit') {
    const drawingJson = stored(win, stationId);
    change(drawingJson);
    commitDrawings(win, { A: drawingJson }, stationId, label);
}

/** Commits whole drawings of one station, by glyph name. */
function commitDrawings(win, drawings, stationId, label) {
    use(win);
    win.engine.beginTransaction(label, null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    win.engine.syncDrawingSnapshotsFromJson(
        Object.entries(drawings).map(([glyphName, drawingJson]) => ({
            glyphName,
            layerId: stationId,
            drawingJson
        })),
        label,
        undefined,
        undefined,
        null,
        Object.keys(drawings).map((glyphName) => ({
            glyphName,
            layerId: stationId
        })),
        null,
        'keyboard-outline',
        null
    );
    win.engine.endTransaction();
}

const FROM_COLLABORATOR = { captureInUndo: false, fromCollaborator: true };
/** Between windows of one user, who share a history. */
const FROM_LINKED = { fromLinkedWindow: true };
const FROM_MAIN = {};

const messageFor = ({ message, shared }, options) =>
    clone(options.fromCollaborator ? message : shared);

function receive(win, packets, options = FROM_COLLABORATOR) {
    use(win);
    for (const packet of packets)
        win.engine.applyRemoteUpdate(
            packet.update,
            undefined,
            [messageFor(packet, options)],
            packet.documentId,
            options
        );
}

/** Delivers what `from` sent since the last call; returns it. */
function deliver(from, to, options) {
    const packets = from.out.splice(0);
    receive(to, packets, options);
    if (options === FROM_MAIN) correct(from, to);
    return packets;
}

/** Main’s history entries take the place of the linked window’s. */
function correct(main, linked) {
    for (const correction of main.corrections.splice(0))
        linked.engine.correctHistoryEntries(correction);
}

const drawingOf = (win, stationId = 'M1', glyphName = 'A') =>
    win.model.findGlyph(glyphName).drawings.find(({ id }) => id === stationId);

const stored = (win, stationId = 'M1', glyphName = 'A') =>
    win.engine
        .captureYDocFontJson()
        .glyphs.find(({ name }) => name === glyphName)
        ?.layers.find(({ id }) => id === stationId);

const glyphState = (win) => Y.encodeStateAsUpdate(win.engine._docForId(GLYPH));

/** What the room keeps after compaction: overwritten content is gone. */
function compacted(state) {
    let bytes = state;
    for (let pass = 0; pass < 2; pass += 1) {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, bytes);
        bytes = Y.encodeStateAsUpdate(doc);
        doc.destroy();
    }
    return bytes;
}

const shapeIndex = (target, id) =>
    target.data.shapes.findIndex((shape) => shape.id === id);
const path = (target, id) => target.shapes[shapeIndex(target, id)].asPath();
const node = (target, id, nodeId) =>
    path(target, id).data.nodes.findIndex((entry) => entry.id === nodeId);
const findShape = (json, id) => json.shapes.find((shape) => shape.id === id);
const order = (json, id) => json.shapes.findIndex((shape) => shape.id === id);

/**
 * Edits by name: `apply` makes one on a drawing, `present` tells from the
 * stored drawing whether it is still there. `structural` edits rewrite the
 * structure entry; the others can’t be lost to a structural edit.
 */
const EDITS = {
    movePoint: {
        structural: false,
        apply: (d) => {
            path(d, 'p').nodes[node(d, 'p', 'p1')].x = 333;
        }
    },
    moveOtherPoint: {
        structural: false,
        apply: (d) => {
            path(d, 'q').nodes[node(d, 'q', 'q1')].x = 477;
        }
    },
    moveComponent: {
        structural: false,
        apply: (d) => {
            d.shapes[shapeIndex(d, 'c1')].asComponent().transform = at(55, 66);
        }
    },
    addAnchor: {
        structural: false,
        apply: (d) => {
            d.addAnchor(11, 22, 'bottom');
        }
    },
    moveAnchor: {
        structural: false,
        apply: (d) => {
            d.anchors[0].x = 123;
        }
    },
    splitCurve: {
        structural: true,
        apply: (d) => {
            path(d, 'p')._addPoint(1, 0.5, true);
        },
        present: (json) => findShape(json, 'p').nodes.length === 8
    },
    insertNode: {
        structural: true,
        apply: (d) => {
            path(d, 'q').insertNode(2, 460, 25, 'Line');
        },
        present: (json) =>
            !!findShape(json, 'q')?.nodes.some(
                ({ x, y }) => x === 460 && y === 25
            )
    },
    deleteNode: {
        structural: true,
        apply: (d) => {
            path(d, 'q').removeNode(node(d, 'q', 'q3'));
        },
        present: (json) =>
            !!findShape(json, 'q') &&
            !findShape(json, 'q').nodes.some(({ id }) => id === 'q3')
    },
    deleteOtherNode: {
        structural: true,
        apply: (d) => {
            path(d, 'q').removeNode(node(d, 'q', 'q1'));
        },
        present: (json) =>
            !!findShape(json, 'q') &&
            !findShape(json, 'q').nodes.some(({ id }) => id === 'q1')
    },
    smooth: {
        structural: true,
        apply: (d) => {
            path(d, 'p').nodes[node(d, 'p', 'p4')].smooth = true;
        },
        present: (json) =>
            findShape(json, 'p').nodes.find(({ id }) => id === 'p4').smooth ===
            true
    },
    startNode: {
        structural: true,
        apply: (d) => {
            path(d, 'q')._setStartNode(2);
        },
        present: (json) =>
            !!findShape(json, 'q') && findShape(json, 'q').nodes[0].id !== 'q0'
    },
    reverse: {
        structural: true,
        apply: (d) => {
            path(d, 'p')._reverseDirection();
        },
        present: (json) => {
            const ids = findShape(json, 'p').nodes.map(({ id }) => id);
            const index = ids.indexOf('p2');
            return ids[(index + ids.length - 1) % ids.length] === 'p3';
        }
    },
    deleteContour: {
        structural: true,
        apply: (d) => {
            d.removeShape(shapeIndex(d, 'q'));
        },
        present: (json) => !findShape(json, 'q')
    },
    addContour: {
        structural: true,
        apply: (d) => {
            const added = d.addPath(true);
            added.appendNode(700, 700);
            added.appendNode(800, 700);
            added.appendNode(800, 800);
        },
        present: (json) =>
            json.shapes.some((shape) => shape.nodes?.[0]?.x === 700)
    },
    addComponent: {
        structural: true,
        apply: (d) => {
            d.addComponent('b', at(91, 92));
        },
        present: (json) =>
            json.shapes.some(
                (shape) =>
                    shape.reference === 'b' &&
                    shape.transform.translation[0] === 91
            )
    },
    reorder: {
        structural: true,
        apply: (d) => {
            d.moveShapes([0], 'forward');
        },
        // Lost too when the other contour is gone: the author put one
        // contour over another that is no longer there.
        present: (json) =>
            !!findShape(json, 'q') && order(json, 'q') < order(json, 'p')
    }
};

const NEEDS_CONTOUR_Q = [
    'insertNode',
    'deleteNode',
    'deleteOtherNode',
    'startNode',
    'deleteContour'
];
/** Every two structural edits one person can make in a row. */
const SUCCESSIVE_PAIRS = Object.keys(EDITS)
    .filter((name) => EDITS[name].structural)
    .flatMap((first, _index, names) =>
        names
            .filter(
                (second) =>
                    first !== 'deleteContour' ||
                    !NEEDS_CONTOUR_Q.includes(second)
            )
            .map((second) => [first, second])
    );

module.exports = {
    GLYPH,
    EDITS,
    FROM_COLLABORATOR,
    FROM_LINKED,
    FROM_MAIN,
    SUCCESSIVE_PAIRS,
    clone,
    closeWindows,
    commitDrawing,
    commitDrawings,
    correct,
    compacted,
    correct,
    deliver,
    drawingOf,
    edit,
    fontJson,
    glyphState,
    messageFor,
    openPair,
    openWindow,
    path,
    receive,
    stored,
    use
};
