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

const FIXTURES = path.join(__dirname, 'fixtures', 'legacy-rooms');
// Jest cannot load the compiler WASM: the real worker runs in a child.
const COMPILE_RUNNER = path.join(__dirname, 'helpers/compile-worker-seed.mjs');
const WRITERS = fs
    .readdirSync(FIXTURES)
    .filter((name) => name.endsWith('.documentset.json'))
    .map((name) => name.replace('.documentset.json', ''));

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
            engine._readReplaySnapshot('glyphs.space.layers.space-free')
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
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-room-'));
        try {
            const documents = readDocumentSet(writer).map((document, index) => {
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
            expect(fs.statSync(output).size).toBeGreaterThan(0);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
