/**
 * A canvas on a real PatchSyncEngine with a collaborator’s engine beside it.
 * Updates travel both ways at once, but nothing reloads the canvas: that is
 * the state between a remote edit reaching the model and the queued refresh.
 * After `letRefreshRun()` the refresh runs as it does in the app.
 */
const { freshState } = require('./document-state');
const { Font } = require('../../js/babelfont-model');
const { PatchSyncEngine } = require('../../js/patch-sync-engine');
const fontManager = require('../../js/font-manager').default;
const bridgeInit = require('../../js/change-bridge-init');
const { joinWindows } = require('./linked-window-pair');

const clone = (value) => JSON.parse(JSON.stringify(value));
const transform = (x = 0, y = 0) => ({
    translation: [x, y],
    scale: [1, 1],
    rotation: 0,
    skew: [0, 0],
    order: 'RestOfTheWorld'
});
const box = (left, bottom, right, top) => ({
    nodes: [
        [left, bottom],
        [right, bottom],
        [right, top],
        [left, top]
    ].map(([x, y]) => ({ x, y, nodetype: 'Line' })),
    closed: true
});
const glyph = (name, codepoint, drawing) => ({
    name,
    id: `id-${name}`,
    category: 'Base',
    codepoints: [codepoint],
    exported: true,
    layers: [
        {
            id: 'M1',
            width: 500,
            master: { type: 'DefaultForMaster', master: 'M1' },
            shapes: [],
            anchors: [],
            guides: [],
            ...drawing
        }
    ]
});
const fontJson = (glyphs, stations) => ({
    upm: 1000,
    version: [1, 0],
    axes: [],
    instances: [],
    masters: stations.map((id) => ({
        id,
        name: { dflt: id },
        location: {},
        guides: [],
        metrics: {},
        kerning: {}
    })),
    glyphs,
    features: { classes: {}, prefixes: {}, features: [] }
});

/**
 * `clientIds` sets the Yjs client ids of the canvas’s and the peer’s document
 * of one glyph: of two simultaneous writes the higher one wins. With
 * `linkedWindow` the canvas is in a linked window and the peer is the same
 * person’s main window: WindowSync carries the edits. `state` is a document
 * set to open instead of writing one, `font` a whole font instead of `glyphs`.
 */
function openCanvasWithPeer(
    glyphs,
    {
        stations = ['M1'],
        clientIds = null,
        state = null,
        font = fontJson(glyphs, stations),
        linkedWindow = false
    } = {}
) {
    const saved = {};
    for (const key of [
        'currentFontModel',
        'patchSyncEngine',
        'changeBridge',
        'fontManager',
        'glyphCanvas'
    ])
        saved[key] = window[key];
    const engine = new PatchSyncEngine('win-canvas');
    if (state) {
        engine.setFontJson(clone(font));
        engine.applyDocumentSetState(state);
    } else engine.initFromJson(clone(font));
    const peer = new PatchSyncEngine('peer-canvas');
    peer.setFontJson(clone(font));
    peer.applyDocumentSetState(engine.encodeDocumentSet());
    if (clientIds) {
        const documentId = `glyph:${glyphs[0].id}`;
        engine._docForId(documentId).clientID = clientIds.canvas;
        peer._docForId(documentId).clientID = clientIds.peer;
    }
    // Packets wait here while the two are apart.
    let held = null;
    const post = (sender, deliver) => {
        if (held) held.push({ sender, deliver });
        else deliver();
    };
    // WindowSync sends and takes in tasks of their own.
    const settled = () =>
        linkedWindow
            ? new Promise((resolve) => setTimeout(resolve, 0))
            : undefined;
    // As the cloud adapter does: the other person’s edit is not this
    // window’s to undo. Item ids are per window; the transport prefixes them
    // with the sender.
    const relay = (from, to, sender) =>
        from.onLocalUpdate((update, message, entries, documentId) => {
            const packet = update.slice();
            const deliver = () =>
                to.applyRemoteUpdate(
                    packet,
                    entries?.map((entry) => ({
                        ...entry,
                        historyItemId: `${sender}:${entry.historyItemId}`
                    })),
                    undefined,
                    documentId,
                    { captureInUndo: false, fromCollaborator: true }
                );
            post(sender, deliver);
        });
    let leave = () => {};
    if (linkedWindow) leave = joinWindows(peer, engine, post);
    else {
        relay(engine, peer, 'canvas');
        relay(peer, engine, 'peer');
    }
    const babelfontData = engine.getDocView();
    const fontModel = Font.fromData(babelfontData);
    const opened = {
        babelfontData,
        fontModel,
        documentState: freshState(),
        markDirty: jest.fn(),
        syncJsonFromModel: jest.fn()
    };
    jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue(opened);
    // The queued canvas refresh stays behind until `letRefreshRun()`.
    const queueRefresh = bridgeInit.queueCanvasRefreshFromCommittedModel;
    let refreshRuns = false;
    let lastRefresh = Promise.resolve();
    jest.spyOn(
        bridgeInit,
        'queueCanvasRefreshFromCommittedModel'
    ).mockImplementation(() => {
        if (refreshRuns) lastRefresh = queueRefresh();
        return lastRefresh;
    });
    window.fontManager = fontManager;
    window.currentFontModel = fontModel;
    window.patchSyncEngine = engine;
    window.changeBridge = engine;
    document.body.innerHTML = '<div id="test-container"></div>';
    const canvas = new GlyphCanvas('test-container');
    const editor = canvas.outlineEditor;
    window.glyphCanvas = canvas;
    // One canvas pixel is one font unit.
    canvas.toGlyphLocal = (x, y) => ({ glyphX: x, glyphY: y });

    const drawingIn = (from, name, drawingId = 'M1') =>
        from
            .captureYDocFontJson()
            .glyphs.find((candidate) => candidate.name === name)
            .layers.find((layer) => layer.id === drawingId);
    const edit = (name, drawingId = 'M1') => {
        canvas.getCurrentGlyphName = () => name;
        editor.currentGlyphName = name;
        editor.active = true;
        editor.selectedDrawingId = drawingId;
        editor.ensureGlyphModelRebuildSubscription();
        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
    };
    const moveTo = (x, y) => {
        canvas.mouseX = x;
        canvas.mouseY = y;
    };
    const mouse = (x, y, extra = {}) => ({
        button: 0,
        clientX: x,
        clientY: y,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        preventDefault: jest.fn(),
        stopPropagation: jest.fn(),
        ...extra
    });
    return {
        engine,
        peer,
        canvas,
        editor,
        edit,
        mouse,
        model: (name) => fontModel.findGlyph(name).drawings[0],
        mine: (name, drawingId) => drawingIn(engine, name, drawingId),
        theirs: (name, drawingId) => drawingIn(peer, name, drawingId),
        stationGuides: (from = engine) =>
            from.captureYDocFontJson().masters[0].guides ?? [],
        letRefreshRun() {
            refreshRuns = true;
        },
        refreshed: () => lastRefresh,
        /** Neither hears of the other’s edits until `meet()`. */
        part() {
            held = [];
        },
        /** `first`: whose edits arrive first, “canvas” or “peer”. */
        async meet(first = null) {
            await settled();
            const packets = held;
            held = null;
            const mine = ({ sender }) =>
                (sender === 'canvas' || sender === 'linked') ===
                (first === 'canvas');
            const inOrder = first
                ? [
                      ...packets.filter(mine),
                      ...packets.filter((packet) => !mine(packet))
                  ]
                : packets;
            for (const { deliver } of inOrder) deliver();
            await settled();
        },
        /** The collaborator changes a drawing; it reaches this model only. */
        collaborator(name, change, drawingId = 'M1') {
            const drawingJson = clone(drawingIn(peer, name, drawingId));
            change(drawingJson);
            peer.beginTransaction('Collaborator', null, {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
            peer.syncDrawingSnapshotsFromJson(
                [{ glyphName: name, layerId: drawingId, drawingJson }],
                'Collaborator',
                undefined,
                undefined,
                undefined,
                undefined,
                'keyboard-outline',
                'keyboard-outline',
                null
            );
            peer.endTransaction();
        },
        press: (key, extra = {}) =>
            editor.onKeyDown({
                key,
                code: key,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false,
                preventDefault: jest.fn(),
                stopPropagation: jest.fn(),
                ...extra
            }),
        /**
         * Press at `from`, move by `by`, release. `hover` says what is under
         * the pointer: jsdom cannot hit-test a fill. `during` runs half way,
         * `beforeRelease` after the last move.
         */
        async drag(
            from,
            by,
            { hover, during, beforeRelease, release = true, ...extra } = {}
        ) {
            moveTo(...from);
            const hits = jest
                .spyOn(editor, 'performHitDetection')
                .mockImplementation(hover);
            hover();
            await editor.onSingleClick(mouse(...from, extra));
            const to = [from[0] + by[0], from[1] + by[1]];
            const move = (x, y) => {
                moveTo(x, y);
                editor.onMouseMove(mouse(x, y, extra));
            };
            move(...from);
            if (during) {
                move(from[0] + by[0] / 2, from[1] + by[1] / 2);
                await during();
            }
            move(...to);
            await beforeRelease?.();
            hits.mockRestore();
            if (release) await editor.onMouseUp(mouse(...to, extra));
        },
        close() {
            editor.keyboardPreviewEditFunnel.reset();
            canvas.destroy();
            leave();
            engine.destroy();
            peer.destroy();
            jest.restoreAllMocks();
            Object.assign(window, saved);
            document.body.innerHTML = '';
        }
    };
}

module.exports = { box, clone, glyph, openCanvasWithPeer, transform };
