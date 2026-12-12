const Y = require('yjs');
const {
    deleteYPath,
    ensureGlyphDrawingsMap,
    fillGlyphYMap,
    fromYDrawing,
    fromYType,
    getYPath,
    jsonToYDoc,
    setYPath
} = require('../js/change-bridge-ydoc');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { RestingDrawingWriteError } = require('../js/resting-drawing-json');

function makeDrawing(overrides = {}) {
    return {
        id: 'L1',
        width: 500,
        master: { type: 'DefaultForMaster', master: 'M1' },
        shapes: [
            {
                id: 's1',
                closed: true,
                nodes: [
                    { id: 'n1', x: 0, y: 0, nodetype: 'Line' },
                    { id: 'n2', x: 100, y: 0, nodetype: 'Line' },
                    { id: 'n3', x: 100, y: 100, nodetype: 'Line' }
                ]
            }
        ],
        anchors: [{ id: 'a1', name: 'top', x: 50, y: 700 }],
        ...overrides
    };
}

function makeFontJson(overrides = {}) {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: {},
                kerning_rtl: {}
            }
        ],
        instances: [],
        first_kern_groups: { A: ['A', 'Aacute'] },
        second_kern_groups: { O: ['O', 'Oacute'] },
        features: {
            classes: {},
            prefixes: {},
            features: []
        },
        glyphs: [
            {
                id: 'g-A',
                name: 'A',
                category: 'Base',
                codepoints: [65],
                layers: [makeDrawing()]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 8 sync & Y.Doc hardening fixes', () => {
    test('item 1a: _applyGlyphSnapshot preserves codepoints as a membership Y.Map', () => {
        const engine = new PatchSyncEngine('main');
        engine.initFromJson(makeFontJson());

        const glyphMapBefore = engine.getYValue(['glyphs', 'A']);
        expect(glyphMapBefore.get('codepoints')).toBeInstanceOf(Y.Map);

        const nextGlyph = {
            id: 'g-A',
            name: 'A',
            category: 'Base',
            codepoints: [65, 97],
            layers: [makeDrawing({ width: 520 })]
        };
        engine.applySyntheticChangeSet(
            'Glyph snapshot update',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A'],
                    oldValue: makeFontJson().glyphs[0],
                    newValue: nextGlyph
                }
            ],
            { compileChangeSource: 'model-edit', compileEditType: null }
        );

        const glyphMapAfter = engine.getYValue(['glyphs', 'A']);
        const cpMap = glyphMapAfter.get('codepoints');
        expect(cpMap).toBeInstanceOf(Y.Map);
        expect(cpMap.get('65')).toBe(true);
        expect(cpMap.get('97')).toBe(true);
        expect(fromYType(glyphMapAfter).codepoints).toEqual([65, 97]);
    });

    test('item 1b: _applyFontSnapshot preserves first_kern_groups and second_kern_groups as nested membership Y.Maps', () => {
        const engine = new PatchSyncEngine('main');
        engine.initFromJson(makeFontJson());

        const nextFont = makeFontJson({
            first_kern_groups: { A: ['A', 'Aacute', 'Agrave'] },
            second_kern_groups: { O: ['O', 'Oacute', 'Ograve'] }
        });
        engine._applyFontSnapshot(nextFont);

        const firstGroups = engine.fontMap.get('first_kern_groups');
        const secondGroups = engine.fontMap.get('second_kern_groups');
        expect(firstGroups).toBeInstanceOf(Y.Map);
        expect(secondGroups).toBeInstanceOf(Y.Map);
        expect(firstGroups.get('A')).toBeInstanceOf(Y.Map);
        expect(secondGroups.get('O')).toBeInstanceOf(Y.Map);
        expect(firstGroups.get('A').get('Agrave')).toBe(true);
        expect(secondGroups.get('O').get('Ograve')).toBe(true);
        expect(getYPath(engine.fontMap, ['first_kern_groups'])).toEqual({
            A: ['A', 'Aacute', 'Agrave']
        });
        expect(getYPath(engine.fontMap, ['second_kern_groups'])).toEqual({
            O: ['O', 'Oacute', 'Ograve']
        });
    });

    test('item 2: _reduceToNetChangingOperations preserves both sparse drawing-snapshot deltas and uncoalesced display labels', () => {
        const engine = new PatchSyncEngine('main');
        engine.initFromJson(makeFontJson());

        const op1 = {
            op: 'set',
            path: ['glyphs', 'A', 'layers', 'L1'],
            oldValue: 'Width label',
            newValue: 'Width label',
            applyPath: ['glyphs', 'A', 'layers', 'L1'],
            applyOldValue: makeDrawing({ width: 500 }),
            applyNewValue: { id: 'L1', width: 620 },
            applyMode: 'drawing-snapshot'
        };
        const op2 = {
            op: 'set',
            path: ['glyphs', 'A', 'layers', 'L1'],
            oldValue: 'Anchor label',
            newValue: 'Anchor label',
            applyPath: ['glyphs', 'A', 'layers', 'L1'],
            applyOldValue: makeDrawing({ width: 620 }),
            applyNewValue: {
                id: 'L1',
                anchors: [{ id: 'a1', name: 'top', x: 75, y: 720 }]
            },
            applyMode: 'drawing-snapshot'
        };

        const reduced = engine._reduceToNetChangingOperations([op1, op2]);
        expect(reduced).toHaveLength(2);
        expect(reduced[0].oldValue).toBe('Width label');
        expect(reduced[0].applyNewValue).toEqual({ id: 'L1', width: 620 });
        expect(reduced[1].oldValue).toBe('Anchor label');
        expect(reduced[1].applyNewValue).toEqual({
            id: 'L1',
            anchors: [{ id: 'a1', name: 'top', x: 75, y: 720 }]
        });
    });

    test('item 3: setYPath updates codepoints membership Y.Map on indexed writes without inserting key "0"', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeFontJson(), fontMap);

        setYPath(fontMap, ['glyphs', 'A', 'codepoints', 0], 66);
        setYPath(fontMap, ['glyphs', 'A', 'codepoints', 1], 98);

        const cpMap = fontMap.get('glyphs').get('A').get('codepoints');
        expect(cpMap).toBeInstanceOf(Y.Map);
        expect(cpMap.has('0')).toBe(false);
        expect(cpMap.get('66')).toBe(true);
        expect(cpMap.get('98')).toBe(true);
        expect(getYPath(fontMap, ['glyphs', 'A', 'codepoints'])).toEqual([
            66, 98
        ]);

        // Sharded glyph doc root path: ['codepoints', 0]
        const shardDoc = new Y.Doc();
        const shardGlyph = shardDoc.getMap('glyph');
        fillGlyphYMap(makeFontJson().glyphs[0], shardGlyph);

        setYPath(shardGlyph, ['codepoints', 0], 67);
        const shardCpMap = shardGlyph.get('codepoints');
        expect(shardCpMap.has('0')).toBe(false);
        expect(getYPath(shardGlyph, ['codepoints'])).toEqual([67]);
    });

    test('item 4: setYPath on sharded glyph-doc path ["layers", id] applies a sparse delta without dropping omitted keys', () => {
        const shardDoc = new Y.Doc();
        const glyphMap = shardDoc.getMap('glyph');
        fillGlyphYMap(
            {
                id: 'g-A',
                name: 'A',
                category: 'Base',
                layers: [makeDrawing({ name: 'CustomName', width: 500 })]
            },
            glyphMap
        );

        // Sparse delta that only updates width — must preserve name, shapes, anchors.
        setYPath(glyphMap, ['layers', 'L1'], { id: 'L1', width: 640 });

        const read = fromYDrawing(glyphMap.get('layers').get('L1'));
        expect(read.width).toBe(640);
        expect(read.name).toBe('CustomName');
        expect(read.shapes).toHaveLength(1);
        expect(read.anchors).toHaveLength(1);
    });

    test('item 5: deleteYPath on drawing shapes clears normalized geometry', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeFontJson(), fontMap);

        const drawingBefore = fromYDrawing(
            fontMap.get('glyphs').get('A').get('layers').get('L1')
        );
        expect(drawingBefore.shapes).toHaveLength(1);

        deleteYPath(fontMap, ['glyphs', 'A', 'layers', 'L1', 'shapes']);

        const drawingAfter = fromYDrawing(
            fontMap.get('glyphs').get('A').get('layers').get('L1')
        );
        expect(drawingAfter.shapes).toEqual([]);
    });

    test('item 6: beginTransaction does not wedge _txDepth when assertCompileStamp throws', () => {
        const engine = new PatchSyncEngine('main');
        engine.initFromJson(makeFontJson());

        expect(() =>
            engine.beginTransaction('Bad stamp', null, {
                compileChangeSource: '',
                compileEditType: null
            })
        ).toThrow();
        expect(engine.inTransaction).toBe(false);

        // Subsequent edits still commit immediately.
        engine.recordChange(['glyphs', 'A', 'layers', 'L1'], 'width', 500, 610);
        expect(engine.getChangeLog().length).toBeGreaterThan(0);
    });

    test('item 7: fillGlyphYMap creates empty layers/layerOrder when absent and rejects duplicate drawing IDs', () => {
        const doc1 = new Y.Doc();
        const glyphMap1 = doc1.getMap('glyph');
        fillGlyphYMap(
            { id: 'g-empty', name: 'empty', category: 'Base' },
            glyphMap1
        );
        expect(() => ensureGlyphDrawingsMap(glyphMap1)).not.toThrow();
        expect(glyphMap1.get('layers')).toBeInstanceOf(Y.Map);
        expect(glyphMap1.get('layerOrder')).toBeInstanceOf(Y.Array);

        const doc2 = new Y.Doc();
        const glyphMap2 = doc2.getMap('glyph');
        expect(() =>
            fillGlyphYMap(
                {
                    id: 'g-dup',
                    name: 'dup',
                    category: 'Base',
                    layers: [
                        makeDrawing({ id: 'L1' }),
                        makeDrawing({ id: 'L1' })
                    ]
                },
                glyphMap2
            )
        ).toThrow(RestingDrawingWriteError);
    });

    test('seed 10001: emptied-shard catch-up for deleted oldId does not remove a newly re-added glyph sharing the same name', () => {
        const engine = new PatchSyncEngine('O2');
        engine.initFromJson(
            makeFontJson({
                glyphs: [
                    {
                        id: 'g-old',
                        name: 'fuzz.renamed',
                        category: 'Base',
                        codepoints: [],
                        layers: [makeDrawing()]
                    }
                ]
            })
        );

        // Build a remote deletion update for g-old (empties the glyph map).
        const remoteOldDoc = new Y.Doc({ gc: false });
        Y.applyUpdate(remoteOldDoc, engine.encodeDocumentState('glyph:g-old'));
        const svBeforeDelete = Y.encodeStateVector(remoteOldDoc);
        remoteOldDoc.transact(() => {
            const gMap = remoteOldDoc.getMap('glyph');
            for (const key of [...gMap.keys()]) {
                gMap.delete(key);
            }
        });
        const deleteUpdate = Y.encodeStateAsUpdate(
            remoteOldDoc,
            svBeforeDelete
        );
        remoteOldDoc.destroy();

        // Simulate O2 having re-added fuzz.renamed under a brand-new id before
        // the catalog tombstone or emptied-shard catch-up for g-old arrives.
        const newGlyph = {
            id: 'g-new',
            name: 'fuzz.renamed',
            category: 'Base',
            codepoints: [],
            layers: [makeDrawing({ id: 'L-new', width: 550 })]
        };
        engine.recordAdd(['glyphs', 'fuzz.renamed'], newGlyph);
        engine.getDocView().glyphs = [newGlyph];
        engine._glyphNameById.set('g-old', 'fuzz.renamed');

        engine.applyDocumentCheckpoint('glyph:g-old', deleteUpdate);

        // The newly re-added glyph g-new must NOT be spliced out.
        const surviving = engine
            .getDocView()
            .glyphs.find((g) => g?.name === 'fuzz.renamed');
        expect(surviving).toBeDefined();
        expect(surviving.id).toBe('g-new');
    });

    test('seed 10002: undoing a background drawing add is allowed after a collaborator adds a free drawing on the same glyph, while undoing a free drawing add is still refused', () => {
        const engine = new PatchSyncEngine('O2');
        engine.initFromJson(makeFontJson());

        // 1. O2 adds a background drawing + contour in one transaction
        // (exact shape of `O2 background add p/M1`: drawing add, M1
        // background_layer_id link, and background shape sub-path).
        const bgDrawing = makeDrawing({
            id: 'bg-1',
            is_background: true,
            shapes: [],
            master: { type: 'AssociatedWithMaster', master: 'M1' }
        });
        engine.beginTransaction('Add background contour', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        engine.recordAdd(['glyphs', 'A', 'layers', 'bg-1'], bgDrawing);
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'L1'],
            'background_layer_id',
            undefined,
            'bg-1'
        );
        engine.recordAdd(['glyphs', 'A', 'layers', 'bg-1', 'shapes', 0], {
            id: 'bg-s1',
            closed: true,
            nodes: [
                { id: 'bg-n1', x: 30, y: -120, nodetype: 'Line' },
                { id: 'bg-n2', x: 260, y: -120, nodetype: 'Line' },
                { id: 'bg-n3', x: 260, y: 80, nodetype: 'Line' }
            ]
        });
        engine.endTransaction();

        // 2. Collaborators later remove/add interpolating free drawings on glyph A.
        engine._noteCollaboratorTouches([
            'glyphs.A:layers.free-removed:',
            'glyphs.A:layers.free-added:'
        ]);

        // Undoing O2's untouched background drawing transaction must succeed.
        const undoBg = engine.undo('A', 'L1');
        expect(undoBg).not.toBeNull();
        expect(
            engine.getYValue(['glyphs', 'A']).get('layers').get('bg-1')
        ).toBeUndefined();

        // 3. O2 adds an interpolating free drawing to glyph A.
        const freeDrawing = makeDrawing({
            id: 'free-own',
            is_background: false,
            master: { type: 'FreeFloating' },
            location: { wght: 500 }
        });
        engine.recordAdd(['glyphs', 'A', 'layers', 'free-own'], freeDrawing);

        // 4. A collaborator later touches another drawing on glyph A.
        engine._noteCollaboratorTouches(['glyphs.A:layers.L1:width']);

        // Undoing O2's interpolating free drawing must still be refused.
        const undoFree = engine.undo('A', 'free-own');
        expect(undoFree).toBeNull();
        expect(
            engine.getYValue(['glyphs', 'A']).get('layers').get('free-own')
        ).toBeDefined();
    });
});
