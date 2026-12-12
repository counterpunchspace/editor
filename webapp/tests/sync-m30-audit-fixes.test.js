const Y = require('yjs');
const {
    setYPath,
    replaceYMapContents,
    toYType,
    fillGlyphYMap
} = require('../js/change-bridge-ydoc');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');

function makeMinimalFontJson() {
    return {
        upm: 1000,
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 400,
                max: 700,
                default: 400
            }
        ],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {},
                kerning: {},
                kerning_rtl: {}
            }
        ],
        first_kern_groups: {},
        second_kern_groups: {},
        features: {
            classes: {},
            prefixes: {},
            features: [
                ['liga', { code: 'sub f i by f_i;' }],
                ['kern', { code: '' }]
            ]
        },
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'b',
                category: 'Base',
                codepoints: [98],
                layers: [
                    {
                        id: 'm1',
                        width: 520,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 30 sync/Y.Doc/model audit fixes (#1423)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('#1423.1: concurrent glyphOrder and layerOrder writes via setYPath merge without duplicating surviving entries', () => {
        const docA = new Y.Doc();
        const docB = new Y.Doc();
        const fontA = docA.getMap('font');
        const fontB = docB.getMap('font');

        docA.transact(() => {
            const order = new Y.Array();
            order.push(['a', 'b', 'c']);
            fontA.set('glyphOrder', order);
            const glyph = new Y.Map();
            const layerOrder = new Y.Array();
            layerOrder.push(['l1', 'l2']);
            glyph.set('layerOrder', layerOrder);
            const glyphs = new Y.Map();
            glyphs.set('a', glyph);
            fontA.set('glyphs', glyphs);
        });
        Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

        // Collaborator A appends 'd' / 'l3'; Collaborator B concurrently appends 'e' / 'l4'.
        docA.transact(() => {
            setYPath(fontA, ['glyphOrder'], ['a', 'b', 'c', 'd']);
            setYPath(fontA, ['glyphs', 'a', 'layerOrder'], ['l1', 'l2', 'l3']);
        });
        docB.transact(() => {
            setYPath(fontB, ['glyphOrder'], ['a', 'b', 'c', 'e']);
            setYPath(fontB, ['glyphs', 'a', 'layerOrder'], ['l1', 'l2', 'l4']);
        });

        const updateA = Y.encodeStateAsUpdate(docA);
        const updateB = Y.encodeStateAsUpdate(docB);
        Y.applyUpdate(docA, updateB);
        Y.applyUpdate(docB, updateA);

        const mergedOrderA = fontA.get('glyphOrder').toArray();
        const mergedOrderB = fontB.get('glyphOrder').toArray();
        expect(mergedOrderA).toEqual(mergedOrderB);
        expect(mergedOrderA.length).toBe(5);
        expect(new Set(mergedOrderA)).toEqual(
            new Set(['a', 'b', 'c', 'd', 'e'])
        );

        const mergedLayersA = fontA
            .get('glyphs')
            .get('a')
            .get('layerOrder')
            .toArray();
        const mergedLayersB = fontB
            .get('glyphs')
            .get('a')
            .get('layerOrder')
            .toArray();
        expect(mergedLayersA).toEqual(mergedLayersB);
        expect(mergedLayersA.length).toBe(4);
        expect(new Set(mergedLayersA)).toEqual(
            new Set(['l1', 'l2', 'l3', 'l4'])
        );

        docA.destroy();
        docB.destroy();
    });

    test('#1423.2: _stabilizeRecordedPath resolves feature indices against _featuresRoot() under Room Layout 2', () => {
        const engine = new PatchSyncEngine('test-m30-2');
        try {
            const json = makeMinimalFontJson();
            engine.initFromJson(json);
            engine.adoptRoomLayout({
                version: 2,
                catalogBuckets: 1,
                kerningBuckets: 1
            });

            const featuresRoot = engine._featuresRoot();
            const featureOrder = featuresRoot
                .get('features')
                .get('featureOrder');
            const firstFeatureId = featureOrder.get(0);
            expect(typeof firstFeatureId).toBe('string');
            expect(firstFeatureId.length).toBeGreaterThan(0);

            const stabilized = engine._stabilizeRecordedPath([
                'features',
                'features',
                0,
                1,
                'code'
            ]);
            expect(stabilized).toEqual([
                'features',
                'features',
                firstFeatureId,
                1,
                'code'
            ]);
        } finally {
            engine.destroy();
        }
    });

    test('#1423.3: replaceYMapContents, toYType, and fillGlyphYMap never store undefined in Y.Map', () => {
        const doc = new Y.Doc();
        const root = doc.getMap('root');
        doc.transact(() => {
            const m = toYType({ keep: 'yes', drop: undefined });
            root.set('m', m);
            expect(m.has('keep')).toBe(true);
            expect(m.has('drop')).toBe(false);

            const glyphMap = new Y.Map();
            fillGlyphYMap(
                {
                    id: 'g1',
                    name: 'a',
                    production_name: undefined,
                    layers: [
                        {
                            id: 'l1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [],
                            format_specific: { custom: 1 }
                        }
                    ]
                },
                glyphMap
            );
            root.set('glyph', glyphMap);
            expect(glyphMap.has('production_name')).toBe(false);

            // replaceYMapContents deletes keys set to undefined, empties drawing format_specific,
            // and preserves 'code' when undefined.
            const featureMap = new Y.Map();
            featureMap.set('tag', 'liga');
            featureMap.set('code', 'sub a by b;');
            featureMap.set('extra', 'remove-me');
            root.set('feat', featureMap);
            replaceYMapContents(featureMap, {
                tag: 'liga',
                code: undefined,
                extra: undefined
            });
            expect(featureMap.get('code')).toBe('sub a by b;');
            expect(featureMap.has('extra')).toBe(false);

            const drawingMap = glyphMap.get('layers').get('l1');
            drawingMap.set('background_layer_id', 'bg-1');
            replaceYMapContents(drawingMap, {
                id: 'l1',
                width: 500,
                master: { type: 'DefaultForMaster', master: 'm1' },
                background_layer_id: undefined,
                format_specific: undefined
            });
            expect(drawingMap.has('background_layer_id')).toBe(false);
            expect(drawingMap.get('width')).toBe(500);
            expect(drawingMap.get('format_specific')).toBeInstanceOf(Y.Map);
            expect(drawingMap.get('format_specific').size).toBe(0);
        });
        doc.destroy();
    });

    test('#1423.4: rebuildAutomaticCompositesForKerningPair and GroupMembership only inspect reverse-index candidates', () => {
        const fontData = makeMinimalFontJson();
        fontData.first_kern_groups = { grpA: ['a'] };
        fontData.second_kern_groups = { grpB: ['b'] };
        fontData.masters[0].kerning = { 'a:b': -40 };
        fontData.glyphs.push(
            {
                id: 'g-c',
                name: 'c',
                category: 'Base',
                codepoints: [99],
                layers: [
                    {
                        id: 'm1',
                        width: 480,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: []
                    }
                ]
            },
            {
                id: 'g-ab',
                name: 'a_b',
                category: 'Ligature',
                codepoints: [],
                layers: [
                    {
                        id: 'm1',
                        width: 1020,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                reference: 'a',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'TRS'
                                },
                                format_specific: {
                                    'com.schriftgestalt.Glyphs.alignment': 1
                                }
                            },
                            {
                                reference: 'b',
                                transform: {
                                    translation: [500, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'TRS'
                                },
                                format_specific: {
                                    'com.schriftgestalt.Glyphs.alignment': 1
                                }
                            }
                        ]
                    }
                ]
            }
        );

        const font = new Font(fontData);
        const unrelatedDrawing = font.findGlyph('c').drawings[0];
        const spyPair = jest.spyOn(
            unrelatedDrawing,
            'usesAutomaticLigatureKerningPair'
        );
        const spyGroup = jest.spyOn(
            unrelatedDrawing,
            'usesAutomaticLigatureKerningGroupMembership'
        );

        const rebuilt = font.rebuildAutomaticCompositesForKerningPair('a', 'b');
        expect(rebuilt.has('a_b')).toBe(true);
        expect(spyPair).not.toHaveBeenCalled();
        expect(font.findGlyph('a_b').drawings[0].width).toBe(980);

        // Group key lookup also resolves candidates via reverse index without scanning 'c'
        font.getRustDocView().masters[0].kerning = { '@grpA:@grpB': -60 };
        const rebuiltGroup = font.rebuildAutomaticCompositesForKerningPair(
            '@grpA',
            '@grpB'
        );
        expect(rebuiltGroup.has('a_b')).toBe(true);
        expect(spyPair).not.toHaveBeenCalled();
        expect(font.findGlyph('a_b').drawings[0].width).toBe(960);

        // Group membership rebuild skips unrelated 'c'
        font.getRustDocView().masters[0].kerning = { '@grpA:@grpB': -20 };
        const rebuiltMembership =
            font.rebuildAutomaticCompositesForKerningGroupMembership('first', [
                'a'
            ]);
        expect(rebuiltMembership.has('a_b')).toBe(true);
        expect(spyGroup).not.toHaveBeenCalled();
        expect(font.findGlyph('a_b').drawings[0].width).toBe(1000);
    });

    test('#1423.5: glyphOrder sync preserves dormant & live glyphs by glyphId, never preserves a stub over a live Y.Doc, and updates renamed names', () => {
        const engine = new PatchSyncEngine('test-m30-5');
        try {
            const json = makeMinimalFontJson();
            engine.initFromJson(json);

            // Make glyph 'b' dormant so we can verify glyphOrder sync does NOT wake it.
            const bId = engine._glyphIdByName.get('b');
            const bDoc = engine.getGlyphShardState(bId)?.doc;
            engine._glyphShards.set(bId, {
                kind: 'dormant',
                bytes: Y.encodeStateAsUpdate(bDoc),
                checkpointSha256: null
            });
            engine._liveGlyphLruOrder.delete(bId);
            bDoc.destroy();

            const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
            const readSpy = jest.spyOn(
                engine,
                '_readNormalizedGlyphSnapshotFromYDoc'
            );

            // Reorder glyphOrder via top-level sync: neither dormant 'b' nor live 'a' should be re-decoded.
            engine.yDoc.transact(() => {
                setYPath(engine.fontMap, ['glyphOrder'], ['b', 'a']);
            });
            engine._syncTopLevelFontKeyFromYDoc('glyphOrder');

            expect(wakeSpy).not.toHaveBeenCalled();
            expect(readSpy).not.toHaveBeenCalled();
            expect(
                engine.getFontJsonSnapshot().glyphs.map((g) => g.name)
            ).toEqual(['b', 'a']);

            // Stub protection: if existingGlyph for live 'a' has empty layers while live Y.Doc has layers,
            // it must NOT be preserved as a stub — it must be read from the live Y.Doc.
            const existingA = engine
                .getFontJsonSnapshot()
                .glyphs.find((g) => g.name === 'a');
            existingA.layers = [];
            engine._syncTopLevelFontKeyFromYDoc('glyphOrder');
            const refreshedA = engine
                .getFontJsonSnapshot()
                .glyphs.find((g) => g.name === 'a');
            expect(refreshedA.layers.length).toBe(1);
            expect(refreshedA.layers[0].width).toBe(500);

            // Name-reuse protection: if existingGlyph under name 'a' carries a stale glyphId,
            // it must NOT be preserved for the live glyphId.
            refreshedA.id = 'stale-deleted-id';
            refreshedA.layers = [{ id: 'stale', width: 999 }];
            engine._syncTopLevelFontKeyFromYDoc('glyphOrder');
            const repairedA = engine
                .getFontJsonSnapshot()
                .glyphs.find((g) => g.name === 'a');
            expect(repairedA.id).toBe('g-a');
            expect(repairedA.layers[0].width).toBe(500);
        } finally {
            engine.destroy();
        }
    });

    test('#1423.6: recordChange inside a transaction avoids double-cloning while staying isolated from later mutations', () => {
        const engine = new PatchSyncEngine('test-m30-6');
        try {
            engine.initFromJson(makeMinimalFontJson());
            const cloneSpy = jest.spyOn(engine, '_cloneBufferedOperation');
            const payload = { x: 10, nested: { y: 20 } };

            engine.beginTransaction('Test tx', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            engine.recordChange(['glyphs', 'a'], 'custom', null, payload);
            // Mutate caller object after recordChange to verify isolation.
            payload.x = 999;
            payload.nested.y = 888;
            expect(cloneSpy).not.toHaveBeenCalled();
            expect(engine._txBufferedOperations.length).toBe(1);
            expect(engine._txBufferedOperations[0].newValue).toEqual({
                x: 10,
                nested: { y: 20 }
            });
            engine.endTransaction();
        } finally {
            engine.destroy();
        }
    });
});
