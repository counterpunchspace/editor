/**
 * Rooms keep the documents an earlier release wrote. Each fixture in
 * tests/fixtures/legacy-rooms is the document set a released version wrote
 * for font.babelfont.json; the current build must load it, read every
 * drawing, accept edits to it and hand it on. When the stored format
 * changes, add a fixture written by the last release; never delete one.
 * To write one, check the release tag out in a worktree and, there, save
 * `encodeDocumentSet()` of a `PatchSyncEngine` after `initFromJson` of
 * `canonicalizeImportedFontData(font.babelfont.json)`, as base64 shards.
 *
 * v0.4.4 stored a drawing without shapes (a space, an empty background
 * drawing, an empty free drawing) as its plain keys alone.
 *
 * v0.5.0’s canvas gave a whole drawing new ids with every change to its
 * structure and left the old ids’ places behind. `v0.5.0-canvas-edits` is the
 * same font after its canvas inserted two points in “A”, deleted one and moved
 * one. `v0.5.0-mixed-session.json` has a room with the glyphs of
 * helpers/canvas-structural-commands.js, and the packets v0.5.0’s canvas sent
 * from it for moving square2 by 1 (`edits.move`) and, separately, for
 * inserting a point after square1 (`edits.structure`).
 *
 * v0.5.0 kept a contour’s pen points as it found them in a font, and had none
 * on nodes: it dropped a node’s `format_specific`. `v0.5.0-pen-points` is the
 * same font after two whole-drawing commits to “A” in each station: the
 * contour got two pen points, then the second one’s `leftWidth` went from 30
 * to 35. `edits.width` is v0.5.0’s packet that sets its `rightWidth` to 45.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    canonicalizeImportedFontData
} = require('../js/font-import-canonicalization');
const {
    ensureCoreUpdateHasGlyphsMap,
    fromYType
} = require('../js/change-bridge-ydoc');
const { openCanvasWithPeer } = require('./helpers/canvas-with-peer');
const {
    installStructuralEditNotices
} = require('../js/structural-edit-notices');
const {
    COMMANDS,
    insertPoint,
    menu,
    openStructuralCanvas,
    remove
} = require('./helpers/canvas-structural-commands');

const { clone, notStored, runScript } = require('./helpers/applied-changes');

const FIXTURES = path.join(__dirname, 'fixtures', 'legacy-rooms');
// Jest cannot load the compiler WASM: the real worker runs in a child.
const COMPILE_RUNNER = path.join(__dirname, 'helpers/compile-worker-seed.mjs');
const WRITERS = fs
    .readdirSync(FIXTURES)
    .filter((name) => name.endsWith('.documentset.json'))
    .map((name) => name.replace('.documentset.json', ''));

beforeAll(() => installStructuralEditNotices());
const dismissNotices = () => {
    for (const button of document.querySelectorAll('[aria-label="Dismiss"]'))
        button.click();
};

function readDocumentSet(writer) {
    const file = JSON.parse(
        fs.readFileSync(
            path.join(FIXTURES, `${writer}.documentset.json`),
            'utf8'
        )
    );
    return file.documents.map((document) => ({
        documentId: document.documentId,
        bytes: new Uint8Array(Buffer.from(document.bytes, 'base64'))
    }));
}

/** The font the real compile worker makes of a document set. */
function compile(documentSet) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-room-'));
    try {
        const documents = documentSet.map((document, index) => {
            const file = `shard-${index}.bin`;
            fs.writeFileSync(
                path.join(dir, file),
                document.documentId === 'font-core'
                    ? ensureCoreUpdateHasGlyphsMap(document.bytes)
                    : document.bytes
            );
            return { documentId: document.documentId, file };
        });
        fs.writeFileSync(
            path.join(dir, 'seed.json'),
            JSON.stringify({ documents, options: {} })
        );
        const output = path.join(dir, 'font.ttf');
        try {
            execFileSync(process.execPath, [COMPILE_RUNNER, dir, output], {
                stdio: 'pipe'
            });
        } catch (error) {
            throw new Error(String(error.stderr || error.message).trim());
        }
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function sourceFont() {
    const source = JSON.parse(
        fs.readFileSync(path.join(FIXTURES, 'font.babelfont.json'), 'utf8')
    );
    return canonicalizeImportedFontData(source).fontData;
}

function openRoom(writer, label) {
    const engine = new PatchSyncEngine(label);
    engine.setFontJson(sourceFont());
    engine.applyDocumentSetState(readDocumentSet(writer));
    return engine;
}

function glyph(engine, name) {
    return engine
        .getFontJsonSnapshot()
        .glyphs.find((entry) => entry.name === name);
}

function drawing(engine, glyphName, drawingId) {
    return glyph(engine, glyphName).layers.find(
        (entry) => entry.id === drawingId
    );
}

test('there is a fixture written by v0.4.4', () => {
    expect(WRITERS).toContain('v0.4.4');
});

test('the v0.4.4 fixture stores the space drawing as its plain keys', () => {
    // Keeps the fixture honest: it must exercise the legacy encoding.
    const space = readDocumentSet('v0.4.4').find((document) => {
        const doc = new Y.Doc({ gc: false });
        Y.applyUpdate(doc, document.bytes);
        const isSpace = doc.getMap('glyph').get('name') === 'space';
        doc.destroy();
        return isSpace;
    });
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(doc, space.bytes);
    const stored = doc.getMap('glyph').get('layers').get('m-thin');
    expect([...stored.keys()].sort()).not.toContain('geometryTopology');
    expect([...stored.keys()]).not.toContain('shapes');
    doc.destroy();
});

describe.each(WRITERS)('a room written by %s', (writer) => {
    test('loads and reads every drawing', () => {
        const engine = openRoom(writer, `backcompat-load-${writer}`);

        expect(
            engine
                .getFontJsonSnapshot()
                .glyphs.map((entry) => entry.name)
                .sort()
        ).toEqual(['A', 'B', 'space']);
        expect(drawing(engine, 'space', 'm-thin')).toMatchObject({
            width: 220,
            shapes: []
        });
        expect(drawing(engine, 'space', 'm-black')).toMatchObject({
            width: 260,
            shapes: []
        });
        expect(drawing(engine, 'A', 'm-thin').shapes).toHaveLength(1);
        expect(drawing(engine, 'A', 'm-thin').anchors).toEqual([
            expect.objectContaining({ name: 'top', x: 300, y: 700 })
        ]);
        expect(drawing(engine, 'space', 'space-free')).toMatchObject({
            width: 240,
            shapes: []
        });
        expect(drawing(engine, 'B', 'B-thin-bg')).toMatchObject({
            is_background: true,
            shapes: []
        });
    });

    test('takes an edit to a drawing without shapes', () => {
        const engine = openRoom(writer, `backcompat-edit-${writer}`);

        engine.beginTransaction('Change width', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'space', 'layers', 'm-thin'],
            'width',
            220,
            230
        );
        engine.endTransaction();

        expect(drawing(engine, 'space', 'm-thin')).toMatchObject({
            width: 230,
            shapes: []
        });
    });

    test('lazily upgrades a legacy glyph to formatVersion 2 on first offset edit', () => {
        const engine = openRoom(writer, `backcompat-offset-${writer}`);

        engine.beginTransaction('Shift LSB', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'm-thin'],
            'offset',
            0,
            25
        );
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'm-thin'],
            'width',
            600,
            625
        );
        engine.endTransaction();

        expect(drawing(engine, 'A', 'm-thin')).toMatchObject({
            offset: 25,
            width: 625
        });

        const peer = new PatchSyncEngine(`backcompat-offset-peer-${writer}`);
        peer.setFontJson(sourceFont());
        peer.applyDocumentSetState(engine.encodeDocumentSet());
        expect(drawing(peer, 'A', 'm-thin')).toMatchObject({
            offset: 25,
            width: 625
        });
    });

    test('takes what a script changes, and hands it on', () => {
        const engine = openRoom(writer, `backcompat-script-${writer}`);
        const before = clone(engine.getFontJsonSnapshot());
        const next = clone(engine._docView());
        next.masters[0].kerning = { ...next.masters[0].kerning, 'A:C': -42 };
        next.masters[1].metrics.XHeight = 512;
        next.glyphs.find(({ name }) => name === 'B').name = 'C';
        next.glyphs.find(({ name }) => name === 'A').layers[0].width = 611;
        runScript(engine, next);
        expect(notStored).toEqual([]);

        const peer = new PatchSyncEngine(`backcompat-script-peer-${writer}`);
        peer.applyDocumentSetState(engine.encodeDocumentSet());
        for (const reader of [engine, peer]) {
            const font = reader.getFontJsonSnapshot();
            expect(font.masters[0].kerning['A:C']).toBe(-42);
            expect(font.masters[1].metrics.XHeight).toBe(512);
            expect(font.glyphs.map(({ name }) => name).sort()).toEqual([
                'A',
                'C',
                'space'
            ]);
            expect(glyph(reader, 'A').layers[0].width).toBe(611);
            expect(clone(glyph(reader, 'C').layers)).toEqual(
                before.glyphs.find(({ name }) => name === 'B').layers
            );
        }
        expect(compile(engine.encodeDocumentSet()).length).toBeGreaterThan(500);
        engine.undo();
        expect(clone(engine.getFontJsonSnapshot())).toEqual(before);
    });

    test('reads its free drawing without shapes wherever it is read by path', () => {
        const engine = openRoom(writer, `backcompat-free-${writer}`);

        engine.beginTransaction('Change width', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'space', 'layers', 'space-free'],
            'width',
            240,
            245
        );
        engine.endTransaction();

        expect(
            engine._readEntrySnapshot({
                path: 'glyphs.space.layers.space-free'
            })
        ).toMatchObject({
            width: 245,
            master: { type: 'FreeFloating' },
            shapes: []
        });
        expect(
            fromYType(
                engine.getYValue(['glyphs', 'space', 'layers', 'space-free'])
            )
        ).toMatchObject({ shapes: [] });
    });

    test('reads legacy-only shapes and never resurrects stale legacy shapes over empty normalized geometry', () => {
        const doc = new Y.Doc({ gc: false });
        const layers = doc.getMap('glyph').set('layers', new Y.Map());

        // Legacy-only drawing: no geometryTopology, only flat legacy shapes Y.Array.
        const legacyOnly = new Y.Map();
        legacyOnly.set('id', 'legacy-l1');
        legacyOnly.set('width', 500);
        legacyOnly.set('master', {
            type: 'DefaultForMaster',
            master: 'm-thin'
        });
        const legacyShapes = new Y.Array();
        legacyShapes.push([
            { reference: 'A', transform: { translation: [0, 0] } }
        ]);
        legacyOnly.set('shapes', legacyShapes);
        layers.set('legacy-l1', legacyOnly);

        expect(fromYType(legacyOnly).shapes).toHaveLength(1);
        expect(fromYType(legacyOnly).shapes[0].reference).toBe('A');

        // Empty normalized geometry coexisting with a stale legacy shapes array:
        // normalized geometry is authoritative and must read back as empty.
        const emptied = new Y.Map();
        emptied.set('id', 'emptied-l1');
        emptied.set('width', 500);
        emptied.set('master', { type: 'DefaultForMaster', master: 'm-thin' });
        emptied.set(
            'geometryTopology',
            JSON.stringify({ v: 1, g: 2, shapes: [] })
        );
        emptied.set('nodePositionsById', new Y.Map());
        emptied.set('shapeDataById', new Y.Map());
        const staleShapes = new Y.Array();
        staleShapes.push([
            { reference: 'A', transform: { translation: [0, 0] } }
        ]);
        emptied.set('shapes', staleShapes);
        layers.set('emptied-l1', emptied);

        expect(fromYType(emptied).shapes).toEqual([]);
        doc.destroy();
    });

    test('hands its documents on to another window', () => {
        const engine = openRoom(writer, `backcompat-source-${writer}`);
        const next = new PatchSyncEngine(`backcompat-next-${writer}`);
        next.setFontJson(sourceFont());

        expect(() =>
            next.applyDocumentSetState(engine.encodeDocumentSet())
        ).not.toThrow();
        expect(next.getFontJsonSnapshot()).toEqual(
            engine.getFontJsonSnapshot()
        );
    });

    test('keeps station guides flat and preserves legacy undefined keys', () => {
        const engine = openRoom(writer, `backcompat-guides-undef-${writer}`);

        // Adding a guide to a station without an existing guides array keeps
        // Master.guides as a flat Y.Array (never creating guidesById).
        engine.beginTransaction('Add station guide', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordAdd(['masters', 0, 'guides', 0], {
            id: 'station-g1',
            pos: { x: 0, y: 500, angle: 0 }
        });
        engine.endTransaction();

        const masterYMap = engine.fontMap.get('masters').get(0);
        expect(masterYMap.has('guidesById')).toBe(false);
        expect(masterYMap.get('guides')).toBeInstanceOf(Y.Array);
        const masterJson = fromYType(masterYMap);
        expect(masterJson.shapes).toBeUndefined();
        expect(masterJson.master).toBeUndefined();
        expect(masterJson.guides).toHaveLength(1);

        // Legacy rooms that stored `undefined` directly in a Y.Map key remain
        // readable, while new clears via recordChange(..., undefined) delete
        // the key and support both undo and redo.
        engine.yDoc.transact(() => {
            engine.fontMap.set('note', undefined);
        });
        expect(fromYType(engine.fontMap).note).toBeUndefined();

        engine.beginTransaction('Set note', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange([], 'note', undefined, 'hello');
        engine.endTransaction();
        expect(engine.fontMap.get('note')).toBe('hello');

        engine.beginTransaction('Clear note', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange([], 'note', 'hello', undefined);
        engine.endTransaction();
        expect(engine.fontMap.has('note')).toBe(false);

        expect(engine.undo(undefined, null, null, 'font')).not.toBeNull();
        expect(engine.fontMap.get('note')).toBe('hello');

        expect(engine.redo(undefined, null, null, 'font')).not.toBeNull();
        expect(engine.fontMap.has('note')).toBe(false);
    });

    test('seeds the real compile worker, which compiles it', () => {
        expect(compile(readDocumentSet(writer)).length).toBeGreaterThan(0);
    });

    describe('edited on the canvas', () => {
        let c;
        beforeEach(() => {
            c = openCanvasWithPeer([], {
                state: readDocumentSet(writer),
                font: sourceFont()
            });
            c.edit('A', 'm-thin');
        });
        afterEach(() => {
            dismissNotices();
            c.close();
        });

        const nodeIds = () =>
            c.mine('A', 'm-thin').shapes[0].nodes.map(({ id }) => id);
        const expectSameRooms = () => {
            for (const id of ['m-thin', 'm-black'])
                expect(c.theirs('A', id)).toEqual(c.mine('A', id));
        };

        test('keeps its ids, and hands the edits on', async () => {
            const before = nodeIds();
            const original = c.mine('A', 'm-thin');

            await insertPoint(c, 0, 0);
            const inserted = nodeIds();
            expect(inserted).toHaveLength(before.length + 1);
            expect(inserted.filter((id) => before.includes(id))).toEqual(
                before
            );
            expectSameRooms();

            await menu(c, 'reverse-path-direction', 0);
            expect([...nodeIds()].sort()).toEqual([...inserted].sort());
            await remove(c, { nodes: [{ contourIndex: 0, nodeIndex: 2 }] });
            expect(nodeIds()).toHaveLength(before.length);
            expectSameRooms();

            const next = openRoom(writer, `backcompat-canvas-${writer}`);
            next.applyDocumentSetState(c.engine.encodeDocumentSet());
            expect(drawing(next, 'A', 'm-thin').shapes).toEqual(
                c.mine('A', 'm-thin').shapes
            );
            next.destroy();

            for (let step = 0; step < 3; step++) await c.engine.undo();
            expect(c.mine('A', 'm-thin')).toEqual(original);
            expectSameRooms();
        });

        test('takes a collaborator’s move at the same time', async () => {
            const [moved] = nodeIds();
            c.part();
            c.collaborator(
                'A',
                (d) => {
                    d.shapes[0].nodes[0].y -= 40;
                },
                'm-thin'
            );
            await insertPoint(c, 0, 1);
            await c.meet();

            expect(
                c
                    .mine('A', 'm-thin')
                    .shapes[0].nodes.find(({ id }) => id === moved).y
            ).toBe(-40);
            expectSameRooms();
        });

        test('combines two simultaneous edits, and compiles', async () => {
            const documentId = c.engine.documentIdForPath(['glyphs', 'A']);
            c.engine._docForId(documentId).clientID = 1;
            c.peer._docForId(documentId).clientID = 2 ** 32 - 1;
            const before = nodeIds();
            c.part();
            for (const id of ['m-thin', 'm-black'])
                c.collaborator(
                    'A',
                    (d) =>
                        d.shapes.push({
                            closed: true,
                            nodes: [
                                [10, 10],
                                [90, 10],
                                [90, 90]
                            ].map(([x, y]) => ({ x, y, nodetype: 'Line' }))
                        }),
                    id
                );
            await insertPoint(c, 0, 0);
            await c.meet();
            expect(nodeIds()).toEqual(before);
            const [combine] = [...document.querySelectorAll('button')].filter(
                ({ textContent }) => textContent === 'Combine'
            );
            expect(combine.style.display).not.toBe('none');
            combine.click();
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(nodeIds()).toHaveLength(before.length + 1);
            for (const id of ['m-thin', 'm-black'])
                expect(c.mine('A', id).shapes.at(-1).nodes).toHaveLength(3);
            expectSameRooms();
            compile(c.engine.encodeDocumentSet());
            compile(c.peer.encodeDocumentSet());
        });

        test('compiles', async () => {
            await insertPoint(c, 0, 0);
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 1 }];
            await c.press('ArrowUp', { shiftKey: true });
            await c.editor.flushPendingKeyboardPreviewCommit();
            const edited = compile(c.engine.encodeDocumentSet());
            expect(edited.equals(compile(readDocumentSet(writer)))).toBe(false);
        });
    });
});

describe('the pen points v0.5.0 wrote', () => {
    const file = JSON.parse(
        fs.readFileSync(
            path.join(FIXTURES, 'v0.5.0-pen-points.documentset.json'),
            'utf8'
        )
    );
    const penPoints = (json) =>
        json.shapes[0].format_specific['com.counterpunch.pen'].penPoints;
    const widths = (json) =>
        penPoints(json).map(({ id, leftWidth, rightWidth }) => [
            id,
            leftWidth,
            rightWidth
        ]);
    let c;
    beforeEach(() => {
        c = openCanvasWithPeer([], {
            state: readDocumentSet('v0.5.0-pen-points'),
            font: sourceFont()
        });
        c.edit('A', 'm-thin');
    });
    afterEach(() => c.close());
    const setWidth = (value) =>
        c.collaborator(
            'A',
            (json) => (penPoints(json)[1].leftWidth = value),
            'm-thin'
        );

    test('are read, edited in place, undone and compiled', () => {
        const before = c.mine('A', 'm-thin');
        expect(widths(before)).toEqual([
            ['pp_0', 20, 20],
            ['pp_1', 35, 30]
        ]);
        setWidth(50);
        expect(widths(c.mine('A', 'm-thin'))[1]).toEqual(['pp_1', 50, 30]);
        compile(c.engine.encodeDocumentSet());
        expect(c.peer.undo('A', 'm-thin')).not.toBeNull();
        expect(c.mine('A', 'm-thin')).toEqual(before);
    });

    // v0.5.0 replaces a pen point it changes, and this version’s edit of the
    // one it replaced goes with it.
    test('stay one each when v0.5.0 edits one at the same time', () => {
        const takeOldEdit = (engine) => {
            for (const { documentId, bytes, message } of file.edits.width)
                engine.applyRemoteUpdate(
                    new Uint8Array(Buffer.from(bytes, 'base64')),
                    undefined,
                    [message],
                    documentId,
                    { captureInUndo: false, fromCollaborator: true }
                );
        };
        takeOldEdit(c.engine);
        setWidth(50);
        takeOldEdit(c.peer);
        expect(c.theirs('A', 'm-thin')).toEqual(c.mine('A', 'm-thin'));
        expect(widths(c.mine('A', 'm-thin'))).toEqual([
            ['pp_0', 20, 20],
            ['pp_1', 35, 45]
        ]);
    });
});

describe('v0.5.0 and this version edit one drawing at once', () => {
    const session = JSON.parse(
        fs.readFileSync(
            path.join(FIXTURES, 'v0.5.0-mixed-session.json'),
            'utf8'
        )
    );
    const decode = ({ documentId, bytes, message }) => ({
        documentId,
        message,
        bytes: new Uint8Array(Buffer.from(bytes, 'base64'))
    });
    let c;
    afterEach(() => {
        dismissNotices();
        c.close();
    });

    async function editAtOnce(command, kind, canvasWins) {
        // Of two simultaneous writes the higher client id wins.
        const canvas = canvasWins ? 2 ** 32 - 1 : 1;
        c = openStructuralCanvas({
            state: session.documents.map(decode),
            clientIds: { canvas, peer: 2 }
        });
        const takeOldEdit = (engine) => {
            for (const edit of session.edits[kind].map(decode))
                engine.applyRemoteUpdate(
                    edit.bytes,
                    undefined,
                    [edit.message],
                    edit.documentId,
                    { captureInUndo: false, fromCollaborator: true }
                );
        };
        c.part();
        await command.run(c);
        await c.editor.flushPendingKeyboardPreviewCommit();
        // One has the old version’s edit first, the other has it last.
        takeOldEdit(c.peer);
        await c.meet();
        takeOldEdit(c.engine);
        for (const id of ['M1', 'M2'])
            expect(c.theirs('n', id)).toEqual(c.mine('n', id));
    }
    const nodesOf = (drawing) =>
        drawing.shapes.flatMap(({ nodes = [] }) => nodes);

    test.each(COMMANDS.map((command) => [command.name, command]))(
        '%s, while v0.5.0 moves a point',
        async (_name, command) => {
            for (const canvasWins of [true, false]) {
                await editAtOnce(command, 'move', canvasWins);
                const moved = nodesOf(c.mine('n')).find(
                    ({ id }) => id === 'square2'
                );
                if (command.gone?.includes('square2'))
                    expect(moved).toBeUndefined();
                else if (!command.moved?.includes('square2'))
                    expect([moved.x, moved.y]).toEqual([501, 300]);
                dismissNotices();
                if (canvasWins) c.close();
            }
        }
    );

    test.each(COMMANDS.map((command) => [command.name, command]))(
        '%s, while v0.5.0 inserts a point',
        async (_name, command) => {
            for (const canvasWins of [true, false]) {
                await editAtOnce(command, 'structure', canvasWins);
                // One of the two outlines is there, whole, and takes more
                // edits from this version.
                c.letRefreshRun();
                c.edit('n');
                const before = c.mine('n');
                const shapeIndex = before.shapes.findIndex(
                    ({ nodes, closed }) => nodes && closed
                );
                await insertPoint(c, shapeIndex, 0);
                const after = nodesOf(c.mine('n')).map(({ id }) => id);
                for (const { id } of nodesOf(before).filter(
                    ({ nodetype }) => nodetype !== 'OffCurve'
                ))
                    expect(after).toContain(id);
                expect(after.length).toBeGreaterThan(nodesOf(before).length);
                expect(c.theirs('n')).toEqual(c.mine('n'));
                dismissNotices();
                if (canvasWins) c.close();
            }
        }
    );

    // v0.5.0 gives every shape a new id when it inserts a point, so what it
    // edited can’t be told.
    test('they aren’t combined', async () => {
        let lost = 0;
        for (const command of COMMANDS) {
            await editAtOnce(command, 'structure', false);
            const buttons = [...document.querySelectorAll('button')].filter(
                ({ textContent }) => textContent === 'Combine'
            );
            lost += buttons.length;
            for (const { style } of buttons) expect(style.display).toBe('none');
            dismissNotices();
            c.close();
        }
        // All but one rewrite the structure or move points, which are gone.
        expect(lost).toBe(COMMANDS.length - 1);
    });
});
