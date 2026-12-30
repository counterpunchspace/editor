const Y = require('yjs');
const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    fromYType,
    replaceYMapContents,
    setYPath,
    toYType
} = require('../js/change-bridge-ydoc');
const {
    readFontDepsIndex
} = require('../js/filesystem-plugins/cloud-font-deps');

function makeTwoStationFontJson() {
    return {
        upm: 1000,
        axes: [{ tag: 'wght', min: 100, default: 400, max: 900 }],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: { XHeight: 500 },
                kerning: { 'a:b': -20 },
                kerning_rtl: {}
            },
            {
                id: 'M2',
                name: { dflt: 'Bold' },
                location: { wght: 900 },
                metrics: { XHeight: 520 },
                kerning: { 'a:b': -40 },
                kerning_rtl: {}
            }
        ],
        glyphOrder: ['a', 'b', 'ab'],
        glyphs: [
            {
                id: 'glyph-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: []
                    },
                    {
                        id: 'M2',
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        width: 550,
                        shapes: []
                    }
                ]
            },
            {
                id: 'glyph-b',
                name: 'b',
                codepoints: [98],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: []
                    },
                    {
                        id: 'M2',
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        width: 640,
                        shapes: []
                    }
                ]
            },
            {
                id: 'glyph-ab',
                name: 'ab',
                codepoints: [],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 1100,
                        shapes: [
                            {
                                id: 'comp-1',
                                reference: 'a',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'RestOfTheWorld'
                                }
                            },
                            {
                                id: 'comp-2',
                                reference: 'b',
                                transform: {
                                    translation: [500, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'RestOfTheWorld'
                                }
                            }
                        ]
                    },
                    {
                        id: 'M2',
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        width: 1190,
                        shapes: []
                    }
                ]
            }
        ],
        features: {
            features: [['liga', { code: 'sub a b by ab;' }]],
            prefixes: {},
            classes: {}
        }
    };
}

describe('Mega-Round 34 sync / Y.Doc / undo / font-deps / station-reorder fixes', () => {
    test('#1508.1 setYPath skips no-op equal primitive writes on featureField', () => {
        const doc = new Y.Doc();
        const root = doc.getMap('font');
        doc.transact(() => {
            root.set(
                'features',
                toYType({
                    features: [['liga', 'sub a b by ab;']],
                    prefixes: {},
                    classes: {}
                })
            );
        });

        const updates = [];
        doc.on('update', (u) => updates.push(u));

        doc.transact(() => {
            setYPath(root, ['features', 'features', 0, 1], 'sub a b by ab;');
            setYPath(root, ['features', 'features', 0, 'tag'], 'liga');
        });
        expect(updates).toHaveLength(0);

        doc.transact(() => {
            setYPath(root, ['features', 'features', 0, 1], 'sub b a by ab;');
        });
        expect(updates).toHaveLength(1);
        doc.destroy();
    });

    test('#1508.2 _assertHistoryReplayValue allows 6-segment master.master removal while rejecting 5-segment master removal', () => {
        const engine = new PatchSyncEngine();
        const fontJson = makeTwoStationFontJson();
        fontJson.glyphs[0].layers.push({
            id: 'free-1',
            master: { type: 'FreeFloating' },
            location: { wght: 600 },
            width: 520,
            shapes: []
        });
        engine.initFromJson(fontJson);

        // Converting a FreeFloating drawing's `master.master` from undefined -> 'M1'
        // and undoing back to undefined is a valid 6-segment sub-path.
        engine.recordChange(
            ['glyphs', 'a', 'layers', 'free-1', 'master'],
            'master',
            undefined,
            'M1'
        );
        expect(() => engine.undo('a', 'free-1')).not.toThrow();

        // A 5-segment write attempting to clear `layers.<id>.master` itself must still throw.
        expect(() =>
            engine._assertHistoryReplayValue(
                {
                    id: 'bad-5seg',
                    path: 'glyphs.a:layers.M1.master',
                    op: 'set',
                    oldValue: undefined,
                    newValue: { type: 'DefaultForMaster', master: 'M1' }
                },
                'undo'
            )
        ).toThrow(/would lose master in undo/);

        engine.destroy();
    });

    test('#1508.3 _isRemoteUpdateNoopOnAnyDoc checks dormant glyph without waking its Y.Doc', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeTwoStationFontJson());

        const glyphId = engine._glyphIdByName.get('a');
        const docId = `glyph:${glyphId}`;
        const existingState = engine.encodeDocumentState(docId);

        // Park the glyph as dormant.
        const oldDoc = engine.getGlyphShardState(glyphId)?.doc;
        engine._glyphShards.set(glyphId, {
            kind: 'dormant',
            bytes: existingState,
            checkpointSha256: null
        });
        engine._liveGlyphLruOrder.delete(glyphId);
        oldDoc?.destroy();

        expect(engine.getGlyphShardState(glyphId)?.kind).toBe('dormant');

        const isNoop = engine._isRemoteUpdateNoopOnAnyDoc(existingState, docId);
        expect(isNoop).toBe(true);
        // Must remain dormant (not woken by `_docForId`).
        expect(engine.getGlyphShardState(glyphId)?.kind).toBe('dormant');

        engine.destroy();
    });

    test('#1508.4 _prepareHistoryReplay skips full-font glyph name map snapshot/restore when no undo renames exist', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeTwoStationFontJson());

        engine.recordChange(['glyphs', 'a', 'layers', 'M1'], 'width', 500, 540);
        const snapSpy = jest.spyOn(engine, '_snapshotGlyphNameMaps');
        const restoreSpy = jest.spyOn(engine, '_restoreGlyphNameMaps');

        const undoResult = engine.undo('a', 'M1');
        expect(undoResult).not.toBeNull();
        // Neither `_replayHistoryActionInScope` nor `_prepareHistoryReplay`
        // snapshots or restores full-font glyph name maps when no glyph renames exist.
        expect(snapSpy).toHaveBeenCalledTimes(0);
        expect(restoreSpy).toHaveBeenCalledTimes(0);

        snapSpy.mockClear();
        restoreSpy.mockClear();
        const redoResult = engine.redo('a', 'M1');
        expect(redoResult).not.toBeNull();
        expect(snapSpy).toHaveBeenCalledTimes(0);
        expect(restoreSpy).toHaveBeenCalledTimes(0);

        engine.destroy();
    });

    test('#1508.5 renameGlyphs uses O(1) hasGlyphInYDoc instead of decoding full glyph snapshot', () => {
        const engine = new PatchSyncEngine();
        const fontJson = makeTwoStationFontJson();
        engine.initFromJson(fontJson);

        const decodeSpy = jest.spyOn(
            engine,
            '_readNormalizedGlyphSnapshotFromYDoc'
        );
        const hasSpy = jest.spyOn(engine, 'hasGlyphInYDoc');

        engine.renameGlyphs(
            [
                {
                    oldName: 'a',
                    newName: 'a.alt',
                    glyph: fontJson.glyphs[0]
                }
            ],
            'Rename a'
        );

        expect(hasSpy).toHaveBeenCalledWith('a');
        // Preflight must not call bare `_readNormalizedGlyphSnapshotFromYDoc('a')`.
        expect(decodeSpy).not.toHaveBeenCalledWith('a');
        expect(engine._glyphIdByName.get('a.alt')).toBe('glyph-a');

        engine.destroy();
    });

    test('#1508.6 _applyGlyphNameRemapsFromEntries resolves via _glyphIdByName without scanning _glyphNameById on hit', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeTwoStationFontJson());

        const entriesSpy = jest.spyOn(engine._glyphNameById, 'entries');
        const iterSpy = jest.spyOn(engine._glyphNameById, Symbol.iterator);

        engine._applyGlyphNameRemapsFromEntries(
            [{ glyphRenames: [{ oldName: 'a', newName: 'a.new' }] }],
            'redo'
        );

        expect(engine._glyphIdByName.get('a.new')).toBe('glyph-a');
        expect(engine._glyphNameById.get('glyph-a')).toBe('a.new');
        expect(entriesSpy).not.toHaveBeenCalled();
        expect(iterSpy).not.toHaveBeenCalled();

        // Fallback when `_glyphIdByName` lost the entry still resolves via `_glyphNameById`.
        engine._glyphIdByName.delete('a.new');
        engine._applyGlyphNameRemapsFromEntries(
            [{ glyphRenames: [{ oldName: 'a.new', newName: 'a.final' }] }],
            'redo'
        );
        expect(engine._glyphIdByName.get('a.final')).toBe('glyph-a');
        expect(engine._glyphNameById.get('glyph-a')).toBe('a.final');

        engine.destroy();
    });

    test('#1515.1 syncFontDepsFromFontJson prunes deleted glyph IDs from edges and sourceRevision', () => {
        const engine = new PatchSyncEngine();
        const fontJson = makeTwoStationFontJson();
        engine.initFromJson(fontJson);

        // Seed font-deps for `ab`: `glyph-ab` has component edges to `glyph-a` and `glyph-b`.
        engine.syncFontDepsFromFontJson(fontJson, ['ab']);
        const depsMap = engine.depsDoc.getMap('deps');
        const beforeIndex = readFontDepsIndex(depsMap);
        expect(beforeIndex.edges['glyph-ab']).toEqual({
            'glyph-a': 'component',
            'glyph-b': 'component'
        });
        expect(depsMap.get('sourceRevision').has('glyph-ab')).toBe(true);

        // Simulate deleting `ab` from fontJson and pruning via `deletedGlyphIds`.
        fontJson.glyphs = fontJson.glyphs.filter((g) => g.id !== 'glyph-ab');
        fontJson.glyphOrder = fontJson.glyphOrder.filter((n) => n !== 'ab');
        engine.syncFontDepsFromFontJson(fontJson, [], ['glyph-ab']);

        const afterIndex = readFontDepsIndex(depsMap);
        expect(afterIndex.edges['glyph-ab']).toBeUndefined();
        expect(depsMap.get('sourceRevision').has('glyph-ab')).toBe(false);

        engine.destroy();
    });

    test('#1515.6 masters.<idx>.* history replay resolves station by recorded id after station reorder (kerning, metrics, location)', () => {
        const engine = new PatchSyncEngine();
        const fontJson = makeTwoStationFontJson();
        engine.initFromJson(fontJson);

        // Edit M1 (currently index 0): kerning, metrics, and location.
        engine.beginTransaction('Edit M1 kerning', null, {
            compileChangeSource: 'kerning',
            compileEditType: 'kerning-value'
        });
        engine.recordChange(['masters', 0, 'kerning'], 'a:b', -20, -35);
        engine.endTransaction();

        engine.beginTransaction('Edit M1 metrics and location', null, {
            compileChangeSource: 'font-info',
            compileEditType: null
        });
        engine.recordChange(['masters', 0, 'metrics'], 'XHeight', 500, 515);
        engine.recordChange(['masters', 0, 'location'], 'wght', 400, 420);
        engine.endTransaction();

        // Reorder stations directly in Y.Doc so M2 is at index 0 and M1 is at index 1.
        engine.yDoc.transact(() => {
            const masters = engine.fontMap.get('masters');
            const m1 = masters.get(0);
            const m2 = masters.get(1);
            const m1Plain = m1.toJSON();
            const m2Plain = m2.toJSON();
            masters.delete(0, 2);
            masters.insert(0, [toYType(m2Plain), toYType(m1Plain)]);
        });
        expect(engine._stationIds()).toEqual(['M2', 'M1']);

        // Undo metrics+location edit: must revert M1 (now index 1), leaving M2 (index 0) intact!
        const undoMetrics = engine.undo();
        expect(undoMetrics).not.toBeNull();
        const mastersAfterMetrics = engine.fontMap.get('masters').toJSON();
        expect(mastersAfterMetrics[0].id).toBe('M2');
        expect(mastersAfterMetrics[0].metrics.XHeight).toBe(520);
        expect(mastersAfterMetrics[0].location.wght).toBe(900);
        expect(mastersAfterMetrics[1].id).toBe('M1');
        expect(mastersAfterMetrics[1].metrics.XHeight).toBe(500);
        expect(mastersAfterMetrics[1].location.wght).toBe(400);

        // Undo kerning edit: must revert M1 (now index 1), leaving M2 (index 0) intact!
        const undoKerning = engine.undo();
        expect(undoKerning).not.toBeNull();
        const mastersAfterKern = engine.fontMap.get('masters').toJSON();
        expect(mastersAfterKern[0].id).toBe('M2');
        expect(mastersAfterKern[0].kerning['a:b']).toBe(-40);
        expect(mastersAfterKern[1].id).toBe('M1');
        expect(mastersAfterKern[1].kerning['a:b']).toBe(-20);

        // If M1 is deleted, replaying its entry is refused, and M2 stays.
        engine.yDoc.transact(() => {
            engine.fontMap.get('masters').delete(1, 1);
        });
        expect(engine._stationIds()).toEqual(['M2']);
        const problems = [];
        engine.onHistoryReplayProblem((problem) => problems.push(problem));
        expect(engine.redo()).toBeNull();
        expect(problems).toEqual([
            expect.objectContaining({
                kind: 'blocked',
                reason: 'collaborator-edit'
            })
        ]);
        expect(engine.fontMap.get('masters').toJSON()[0].kerning['a:b']).toBe(
            -40
        );

        engine.destroy();
    });

    test('#1536 concurrent updates to fixed-arity tuple arrays (translation, scale, skew, version) stay length 2 via atomic LWW', () => {
        const docA = new Y.Doc();
        const docB = new Y.Doc();
        const fontA = docA.getMap('font');
        const fontB = docB.getMap('font');

        docA.transact(() => {
            fontA.set('version', toYType([1, 0]));
            fontA.set(
                'transform',
                toYType({
                    translation: [0, 0],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0],
                    order: 'RestOfTheWorld'
                })
            );
        });
        Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

        const svA = Y.encodeStateVector(docA);
        const svB = Y.encodeStateVector(docB);

        const nextTransform = {
            translation: [757, 0],
            scale: [1.1, 1],
            rotation: 0,
            skew: [5, 0],
            order: 'RestOfTheWorld'
        };

        // Both peers concurrently write the same new tuple values (e.g. Settle collaborator cascade).
        docA.transact(() => {
            replaceYMapContents(fontA.get('transform'), nextTransform);
            setYPath(fontA, ['version'], [2, 0]);
        });
        docB.transact(() => {
            replaceYMapContents(fontB.get('transform'), nextTransform);
            setYPath(fontB, ['version'], [2, 0]);
        });

        const deltaA = Y.encodeStateAsUpdate(docA, svB);
        const deltaB = Y.encodeStateAsUpdate(docB, svA);
        Y.applyUpdate(docA, deltaB);
        Y.applyUpdate(docB, deltaA);

        for (const fontMap of [fontA, fontB]) {
            const tr = fontMap.get('transform');
            expect(tr.get('translation').toArray()).toEqual([757, 0]);
            expect(tr.get('scale').toArray()).toEqual([1.1, 1]);
            expect(tr.get('skew').toArray()).toEqual([5, 0]);
            expect(fontMap.get('version').toArray()).toEqual([2, 0]);
        }

        // No-op rewrites must emit zero Yjs updates.
        const noopUpdates = [];
        docA.on('update', (u) => noopUpdates.push(u));
        docA.transact(() => {
            replaceYMapContents(fontA.get('transform'), nextTransform);
            setYPath(fontA, ['version'], [2, 0]);
        });
        expect(noopUpdates).toHaveLength(0);

        docA.destroy();
        docB.destroy();
    });

    test('CC-1 concurrent updates to custom_ot_values.os2_panose stay length 10 via atomic LWW', () => {
        const docA = new Y.Doc();
        const docB = new Y.Doc();
        const fontA = docA.getMap('font');
        const fontB = docB.getMap('font');

        const initialPanose = [2, 0, 6, 3, 0, 0, 0, 0, 0, 0];
        docA.transact(() => {
            fontA.set(
                'custom_ot_values',
                toYType({ os2_panose: initialPanose })
            );
        });
        Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

        const svA = Y.encodeStateVector(docA);
        const svB = Y.encodeStateVector(docB);

        const panoseA = [2, 0, 5, 3, 0, 0, 0, 0, 0, 0];
        const panoseB = [2, 0, 7, 3, 0, 0, 0, 0, 0, 0];

        docA.transact(() => {
            setYPath(fontA, ['custom_ot_values', 'os2_panose'], panoseA);
        });
        docB.transact(() => {
            replaceYMapContents(fontB.get('custom_ot_values'), {
                os2_panose: panoseB
            });
        });

        const deltaA = Y.encodeStateAsUpdate(docA, svB);
        const deltaB = Y.encodeStateAsUpdate(docB, svA);
        Y.applyUpdate(docA, deltaB);
        Y.applyUpdate(docB, deltaA);

        const resolvedA = fontA
            .get('custom_ot_values')
            .get('os2_panose')
            .toArray();
        const resolvedB = fontB
            .get('custom_ot_values')
            .get('os2_panose')
            .toArray();
        expect(resolvedA).toEqual(resolvedB);
        expect(resolvedA).toHaveLength(10);
        expect([panoseA, panoseB]).toContainEqual(resolvedA);

        // No-op rewrite must emit zero Yjs updates.
        const noopUpdates = [];
        docA.on('update', (u) => noopUpdates.push(u));
        docA.transact(() => {
            setYPath(fontA, ['custom_ot_values', 'os2_panose'], resolvedA);
        });
        expect(noopUpdates).toHaveLength(0);

        docA.destroy();
        docB.destroy();
    });

    test('CC-1 concurrent updates to Axis.map, indexed axes.0.map.1, and axisRules stay valid via atomic LWW', () => {
        const docA = new Y.Doc();
        const docB = new Y.Doc();
        const fontA = docA.getMap('font');
        const fontB = docB.getMap('font');

        const initialMap = [
            [100, 100],
            [400, 400],
            [900, 900]
        ];
        const initialRules = [{ min: 600 }, {}];
        docA.transact(() => {
            fontA.set(
                'axes',
                toYType([
                    {
                        tag: 'wght',
                        min: 100,
                        default: 400,
                        max: 900,
                        map: initialMap
                    }
                ])
            );
            fontA.set(
                'attrs',
                toYType({
                    axisRules: initialRules
                })
            );
        });
        Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

        const svA = Y.encodeStateVector(docA);
        const svB = Y.encodeStateVector(docB);

        const mapA = [
            [100, 100],
            [400, 420],
            [900, 900]
        ];
        const mapB = [
            [100, 100],
            [400, 450],
            [900, 900]
        ];
        const rulesA = [{ min: 500 }, {}];
        const rulesB = [{ min: 700 }, {}];

        docA.transact(() => {
            setYPath(fontA, ['axes', 0, 'map'], mapA);
            setYPath(fontA, ['attrs', 'axisRules'], rulesA);
        });
        docB.transact(() => {
            replaceYMapContents(fontB.get('axes').get(0), {
                tag: 'wght',
                min: 100,
                default: 400,
                max: 900,
                map: mapB
            });
            replaceYMapContents(fontB.get('attrs'), {
                axisRules: rulesB
            });
        });

        const deltaA = Y.encodeStateAsUpdate(docA, svB);
        const deltaB = Y.encodeStateAsUpdate(docB, svA);
        Y.applyUpdate(docA, deltaB);
        Y.applyUpdate(docB, deltaA);

        const resolvedMapA = fromYType(fontA.get('axes').get(0).get('map'));
        const resolvedMapB = fromYType(fontB.get('axes').get(0).get('map'));
        expect(resolvedMapA).toEqual(resolvedMapB);
        expect(resolvedMapA).toHaveLength(3);
        expect([mapA, mapB]).toContainEqual(resolvedMapA);

        const resolvedRulesA = fromYType(fontA.get('attrs').get('axisRules'));
        const resolvedRulesB = fromYType(fontB.get('attrs').get('axisRules'));
        expect(resolvedRulesA).toEqual(resolvedRulesB);
        expect(resolvedRulesA).toHaveLength(2);
        expect([rulesA, rulesB]).toContainEqual(resolvedRulesA);

        // No-op rewrites of nested atomic arrays must emit zero Yjs updates.
        const noopUpdates = [];
        docA.on('update', (u) => noopUpdates.push(u));
        docA.transact(() => {
            setYPath(fontA, ['axes', 0, 'map'], resolvedMapA);
            setYPath(fontA, ['attrs', 'axisRules'], resolvedRulesA);
        });
        expect(noopUpdates).toHaveLength(0);

        // Concurrent indexed writes to a nested tuple (`axes.0.map.1`) must also
        // resolve via atomic replacement, never merging into a 3-element tuple.
        const svA2 = Y.encodeStateVector(docA);
        const svB2 = Y.encodeStateVector(docB);
        docA.transact(() => {
            setYPath(fontA, ['axes', 0, 'map', 1], [400, 430]);
        });
        docB.transact(() => {
            setYPath(fontB, ['axes', 0, 'map', 1], [400, 460]);
        });
        const deltaA2 = Y.encodeStateAsUpdate(docA, svB2);
        const deltaB2 = Y.encodeStateAsUpdate(docB, svA2);
        Y.applyUpdate(docA, deltaB2);
        Y.applyUpdate(docB, deltaA2);

        const tupleA = fromYType(fontA.get('axes').get(0).get('map').get(1));
        const tupleB = fromYType(fontB.get('axes').get(0).get('map').get(1));
        expect(tupleA).toEqual(tupleB);
        expect(tupleA).toHaveLength(2);
        expect([
            [400, 430],
            [400, 460]
        ]).toContainEqual(tupleA);

        const noopTupleUpdates = [];
        docA.on('update', (u) => noopTupleUpdates.push(u));
        docA.transact(() => {
            setYPath(fontA, ['axes', 0, 'map', 1], tupleA);
        });
        expect(noopTupleUpdates).toHaveLength(0);

        docA.destroy();
        docB.destroy();
    });

    test('#1547 Drawing.moveShapes settles automatic component alignment across all linked drawings in-place', () => {
        const fontJson = makeTwoStationFontJson();
        // Make `ab` an automatic-aligned 2-component composite across both M1 and M2.
        const makeAutoComponents = (secondX) => [
            {
                id: 'comp-a',
                reference: 'a',
                transform: {
                    translation: [0, 0],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0],
                    order: 'RestOfTheWorld'
                },
                format_specific: { 'com.schriftgestalt.Glyphs.alignment': 1 }
            },
            {
                id: 'comp-b',
                reference: 'b',
                transform: {
                    translation: [secondX, 0],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0],
                    order: 'RestOfTheWorld'
                },
                format_specific: { 'com.schriftgestalt.Glyphs.alignment': 1 }
            }
        ];
        fontJson.glyphs[2].layers[0].shapes = makeAutoComponents(500);
        fontJson.glyphs[2].layers[1].shapes = makeAutoComponents(550);

        const font = new Font(fontJson);
        const ab = font.findGlyph('ab');
        const m1 = ab.findDrawingById('M1');
        const m2 = ab.findDrawingById('M2');

        // Reorder component 1 (`b`) backward before component 0 (`a`).
        m1.moveShapes([1], 'backward');

        // Both M1 and M2 must now have `[b, a]` AND settled automatic placements
        // (component 0 preserves its anchor origin; component 1 advances by width(b)).
        for (const [drawing, expectedFirstX, expectedSecondX] of [
            [m1, 500, 1100],
            [m2, 550, 1190]
        ]) {
            expect(drawing.components.map((c) => c.reference)).toEqual([
                'b',
                'a'
            ]);
            expect(drawing.components[0].transform.translation).toEqual([
                expectedFirstX,
                0
            ]);
            expect(drawing.components[1].transform.translation).toEqual([
                expectedSecondX,
                0
            ]);
            const layout = drawing.getAutomaticCompositionLayout();
            expect(layout).not.toBeNull();
            drawing.components.forEach((comp, idx) => {
                expect(comp.transform.translation[0]).toBeCloseTo(
                    layout.placements[idx].translationX,
                    3
                );
                expect(comp.transform.translation[1]).toBeCloseTo(
                    layout.placements[idx].translationY,
                    3
                );
            });
            expect(drawing.width).toBeCloseTo(
                drawing.getAutomaticCompositionDerivedWidth(layout),
                3
            );
        }
    });

    test('#1559 Drawing._getLinkedDrawings includes FreeFloating drawings and sibling variation drawings without crossing cohorts or touching backgrounds', () => {
        const makeTwoPaths = (prefix) => [
            {
                id: `${prefix}-p0`,
                closed: true,
                nodes: [
                    { id: `${prefix}-n0`, x: 0, y: 0, nodetype: 'Line' },
                    { id: `${prefix}-n1`, x: 100, y: 0, nodetype: 'Line' },
                    { id: `${prefix}-n2`, x: 100, y: 100, nodetype: 'Line' },
                    { id: `${prefix}-n3`, x: 0, y: 100, nodetype: 'Line' }
                ]
            },
            {
                id: `${prefix}-p1`,
                closed: true,
                nodes: [
                    { id: `${prefix}-n4`, x: 200, y: 0, nodetype: 'Line' },
                    { id: `${prefix}-n5`, x: 300, y: 0, nodetype: 'Line' },
                    { id: `${prefix}-n6`, x: 300, y: 100, nodetype: 'Line' }
                ]
            }
        ];

        const fontJson = makeTwoStationFontJson();
        fontJson.glyphs[0].layers = [
            {
                id: 'M1',
                master: { type: 'DefaultForMaster', master: 'M1' },
                width: 500,
                shapes: makeTwoPaths('m1')
            },
            {
                id: 'M2',
                master: { type: 'DefaultForMaster', master: 'M2' },
                width: 550,
                shapes: makeTwoPaths('m2')
            },
            {
                id: 'free-1',
                master: { type: 'FreeFloating' },
                location: { wght: 600 },
                width: 525,
                shapes: makeTwoPaths('f1')
            },
            {
                id: 'bg-1',
                master: { type: 'DefaultForMaster', master: 'M1' },
                is_background: true,
                width: 500,
                shapes: makeTwoPaths('bg')
            },
            {
                id: 'var1-m1',
                master: { type: 'AssociatedWithMaster', master: 'M1' },
                width: 500,
                shapes: makeTwoPaths('v1m1'),
                format_specific: {
                    'com.schriftgestalt.Glyphs.attr': {
                        axisRules: [{ min: 600, max: 900 }]
                    }
                }
            },
            {
                id: 'var1-m2',
                master: { type: 'AssociatedWithMaster', master: 'M2' },
                width: 550,
                shapes: makeTwoPaths('v1m2'),
                format_specific: {
                    'com.schriftgestalt.Glyphs.attr': {
                        axisRules: [{ min: 600, max: 900 }]
                    }
                }
            },
            {
                id: 'var2-m1',
                master: { type: 'AssociatedWithMaster', master: 'M1' },
                width: 500,
                shapes: makeTwoPaths('v2m1'),
                format_specific: {
                    'com.schriftgestalt.Glyphs.attr': {
                        axisRules: [{ min: 100, max: 300 }]
                    }
                }
            }
        ];

        const font = new Font(fontJson);
        const glyphA = font.findGlyph('a');
        const m1 = glyphA.findDrawingById('M1');
        const m2 = glyphA.findDrawingById('M2');
        const free1 = glyphA.findDrawingById('free-1');
        const bg1 = glyphA.findDrawingById('bg-1');
        const var1M1 = glyphA.findDrawingById('var1-m1');
        const var1M2 = glyphA.findDrawingById('var1-m2');
        const var2M1 = glyphA.findDrawingById('var2-m1');

        // Base cohort: M1 links to M2 and free-1, NOT bg-1 or any variation.
        expect(m1._getLinkedDrawings().map((d) => d.id)).toEqual([
            'M2',
            'free-1'
        ]);
        expect(free1._getLinkedDrawings().map((d) => d.id)).toEqual([
            'M1',
            'M2'
        ]);
        expect(bg1._getLinkedDrawings()).toEqual([]);

        // Variation 1 cohort: var1-m1 links strictly to var1-m2 (not base, bg, or var2).
        expect(var1M1._getLinkedDrawings().map((d) => d.id)).toEqual([
            'var1-m2'
        ]);
        expect(var2M1._getLinkedDrawings()).toEqual([]);

        // moveShapes on M1 reorders M1, M2, and free-1, leaving bg-1 and variations untouched.
        m1.moveShapes([1], 'backward');
        expect(m1.paths.map((p) => p.nodes.length)).toEqual([3, 4]);
        expect(m2.paths.map((p) => p.nodes.length)).toEqual([3, 4]);
        expect(free1.paths.map((p) => p.nodes.length)).toEqual([3, 4]);
        expect(bg1.paths.map((p) => p.nodes.length)).toEqual([4, 3]);
        expect(var1M1.paths.map((p) => p.nodes.length)).toEqual([4, 3]);
        expect(var1M2.paths.map((p) => p.nodes.length)).toEqual([4, 3]);

        // moveShapes on var1-m1 reorders var1-m1 and var1-m2, leaving var2-m1 untouched.
        var1M1.moveShapes([1], 'backward');
        expect(var1M1.paths.map((p) => p.nodes.length)).toEqual([3, 4]);
        expect(var1M2.paths.map((p) => p.nodes.length)).toEqual([3, 4]);
        expect(var2M1.paths.map((p) => p.nodes.length)).toEqual([4, 3]);
    });
});
