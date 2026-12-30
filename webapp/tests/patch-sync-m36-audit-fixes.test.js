const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');

function makeTwoStationFontJson() {
    return {
        upm: 1000,
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 100,
                default: 100,
                max: 900
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: { wght: 100 },
                kerning: {}
            },
            {
                id: 'M2',
                name: { dflt: 'Bold' },
                location: { wght: 900 },
                kerning: {}
            }
        ],
        glyphs: [
            {
                name: 'a',
                production_name: null,
                category: 'Base',
                codepoints: [97],
                exported: true,
                layers: [
                    {
                        id: 'L1',
                        name: 'Regular',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                closed: true,
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 100, nodetype: 'Line' }
                                ]
                            }
                        ],
                        anchors: []
                    },
                    {
                        id: 'BG1',
                        name: 'Regular.background',
                        width: 500,
                        is_background: true,
                        master: { type: 'FreeFloating' },
                        shapes: [],
                        anchors: []
                    },
                    {
                        id: 'L2',
                        name: 'Bold',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        shapes: [
                            {
                                closed: true,
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 120, y: 0, nodetype: 'Line' },
                                    { x: 120, y: 100, nodetype: 'Line' }
                                ]
                            }
                        ],
                        anchors: []
                    }
                ]
            },
            {
                name: 'b',
                production_name: null,
                category: 'Base',
                codepoints: [98],
                exported: true,
                layers: [
                    {
                        id: 'BL1',
                        name: 'Regular',
                        width: 480,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ],
        features: {
            classes: {
                '@letters': { code: 'a b' }
            },
            features: [['liga', { code: 'sub a b by a;' }]],
            prefixes: {
                pref: { code: 'lookup test { sub a by b; } test;' }
            }
        }
    };
}

const TX_OPTS = { compileChangeSource: 'test', compileEditType: 'outline' };

describe('Mega-Round 36 sync/model audit fixes', () => {
    test('#1616.1a collaborator deleting a background drawing does not falsely block local undo of a structural edit', () => {
        const local = new PatchSyncEngine('local-win');
        const fontJson = makeTwoStationFontJson();
        local.initFromJson(JSON.parse(JSON.stringify(fontJson)));

        // Local user makes a structural edit on glyph 'a' (adding a shape to L1).
        const beforeShapes = [
            {
                closed: true,
                nodes: [
                    { x: 0, y: 0, nodetype: 'Line' },
                    { x: 100, y: 0, nodetype: 'Line' },
                    { x: 100, y: 100, nodetype: 'Line' }
                ]
            }
        ];
        const afterShapes = [
            ...beforeShapes,
            {
                closed: true,
                nodes: [
                    { x: 10, y: 10, nodetype: 'Line' },
                    { x: 20, y: 10, nodetype: 'Line' },
                    { x: 20, y: 20, nodetype: 'Line' }
                ]
            }
        ];
        local.beginTransaction('Add contour', null, TX_OPTS);
        local.recordChange(
            ['glyphs', 'a', 'layers', 'L1'],
            'shapes',
            beforeShapes,
            afterShapes
        );
        local.endTransaction();

        // Collaborator deletes the background drawing BG1 on glyph 'a's shard;
        // the network envelope omits oldValue/newValue.
        const aDocId = local.glyphDocumentIdForName('a');
        const collabDoc = new Y.Doc();
        Y.applyUpdate(collabDoc, local.encodeDocumentState(aDocId));
        const beforeCollabSv = Y.encodeStateVector(collabDoc);
        collabDoc.transact(() => {
            collabDoc.getMap('glyph').get('layers').delete('BG1');
        });
        const remoteUpdate = Y.encodeStateAsUpdate(collabDoc, beforeCollabSv);

        local.applyRemoteUpdate(
            remoteUpdate,
            [
                {
                    id: 'remote-bg-del',
                    timestamp: Date.now(),
                    windowId: 'collab-win',
                    windowRoleLabel: 'Collaborator',
                    historyItemId: 'remote-h1',
                    historyAction: 'change',
                    transactionLabel: 'Delete background',
                    transactionId: 'remote-tx1',
                    transactionDurationMs: 0,
                    op: 'remove',
                    undoScope: {
                        kind: 'drawing',
                        glyphName: 'a',
                        drawingId: 'BG1'
                    },
                    path: 'glyphs.a:layers.BG1'
                }
            ],
            undefined,
            aDocId,
            { fromCollaborator: true, captureInUndo: false }
        );

        expect(local._collaboratorDrawingSetTouches).toEqual([]);
        const undone = local.undo();
        expect(undone).not.toBeNull();
    });

    test('#1616.1b collaborator background edit stays marked isBackground after deletion and log trim', () => {
        const local = new PatchSyncEngine('local-win');
        local.initFromJson(makeTwoStationFontJson());

        // Local user adds a free interpolating drawing to glyph 'a'.
        local.beginTransaction('Add free drawing', null, TX_OPTS);
        local.recordAdd(['glyphs', 'a', 'layers', 'FREE1'], {
            id: 'FREE1',
            name: 'Mid',
            width: 550,
            master: { type: 'FreeFloating' },
            location: { wght: 500 },
            shapes: [],
            anchors: []
        });
        local.endTransaction();

        // Collaborator edits BG1 (still in Y.Doc at touch time), then BG1 is deleted from Y.Doc.
        local._noteCollaboratorTouches(['glyphs.a:layers.BG1.width']);
        expect(local._collaboratorTouches[0].isBackground).toBe(true);

        // Remove BG1 from both Y.Doc and _fontJson so live lookup returns false.
        const glyphMap = local._glyphMapForName('a');
        glyphMap.get('layers').delete('BG1');
        const glyphJson = local.getDocView().glyphs.find((g) => g.name === 'a');
        glyphJson.layers = glyphJson.layers.filter((l) => l.id !== 'BG1');

        // Verify undo of the free-drawing add is NOT falsely blocked by the
        // collaborator's edit to the now-deleted background drawing.
        expect(local.undo()).not.toBeNull();
    });

    test('#1616.1c _historyItemOverlapsLaterCollaboratorEdit checks _collaboratorDrawingSetTouches even when _collaboratorTouches is empty', () => {
        const local = new PatchSyncEngine('local-win');
        local.initFromJson(makeTwoStationFontJson());

        local.beginTransaction('Add contour', null, TX_OPTS);
        local.recordChange(
            ['glyphs', 'a', 'layers', 'L1'],
            'shapes',
            [],
            [{ closed: true, nodes: [] }]
        );
        local.endTransaction();

        const item = {
            transitionSeq: 0,
            entrySeqs: [0],
            replays: new Map(),
            entries: [local._changeLog[local._changeLog.length - 1]]
        };
        local._collaboratorTouches = [];
        local._collaboratorDrawingSetTouches = [
            { seq: local._changeLog.length, glyphName: 'a' }
        ];
        expect(local._historyItemOverlapsLaterCollaboratorEdit(item)).toBe(
            true
        );

        // Fail closed when drawing-set touch seq exceeds changeLog.length.
        local._collaboratorDrawingSetTouches = [
            { seq: local._changeLog.length + 5, glyphName: 'b' }
        ];
        const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});
        try {
            expect(local._historyItemOverlapsLaterCollaboratorEdit(item)).toBe(
                true
            );
            expect(warnSpy).toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('#1616.2 _commitOperationsInner reuses oldValue/newValue for replay values when apply overrides are absent', () => {
        const engine = new PatchSyncEngine('win-1');
        engine.initFromJson(makeTwoStationFontJson());

        const nextShapes = [
            { closed: true, nodes: [{ x: 1, y: 2, nodetype: 'Line' }] }
        ];
        engine.beginTransaction('Edit shapes', null, TX_OPTS);
        engine.recordChange(
            ['glyphs', 'a', 'layers', 'L1'],
            'shapes',
            [],
            nextShapes
        );
        engine.endTransaction();

        const entry = engine._changeLog[engine._changeLog.length - 1];
        expect(entry.replayOldValue).toBe(entry.oldValue);
        expect(entry.replayNewValue).toBe(entry.newValue);
        // Caller mutation must still not affect the stored snapshot.
        nextShapes[0].nodes[0].x = 999;
        expect(entry.replayNewValue[0].nodes[0].x).toBe(1);
    });

    test('#1616.3 encodeDocumentState, getFullState, and encodeStateDiff reuse _encodedDocCache with isolated copies', () => {
        const engine = new PatchSyncEngine('win-cache');
        engine.initFromJson(makeTwoStationFontJson());

        const cacheSpy = jest.spyOn(engine, '_encodeDocCached');
        try {
            const s1 = engine.getFullState();
            const cached1 = engine._encodedDocCache.get(engine.yDoc);
            expect(cached1).toBeInstanceOf(Uint8Array);
            expect(s1).not.toBe(cached1);

            const s2 = engine.encodeDocumentState();
            expect(cacheSpy).toHaveBeenCalledTimes(2);
            expect(engine._encodedDocCache.get(engine.yDoc)).toBe(cached1);
            expect(Array.from(s2)).toEqual(Array.from(s1));

            // Mutating a returned copy must not corrupt the cached bytes.
            const originalFirstByte = s1[0];
            s1[0] = (s1[0] + 1) & 0xff;
            expect(engine.getFullState()[0]).toBe(originalFirstByte);
            expect(engine._encodedDocCache.get(engine.yDoc)).toBe(cached1);

            // Any Y.Doc update invalidates the cache.
            engine.beginTransaction('Width edit', null, TX_OPTS);
            engine.recordChange([], 'upm', 1000, 1024);
            engine.endTransaction();
            expect(engine._encodedDocCache.get(engine.yDoc)).toBeUndefined();

            const s4 = engine.getFullState();
            const cached2 = engine._encodedDocCache.get(engine.yDoc);
            expect(cached2).toBeInstanceOf(Uint8Array);
            expect(cached2).not.toBe(cached1);
            expect(Array.from(s4)).not.toEqual(Array.from(s2));
        } finally {
            cacheSpy.mockRestore();
        }
    });

    test('#1616.4 & #1616.8d Font.renameGlyphs omits glyph clone, rewrites features, and Station.kerning notifies only changed pairs', () => {
        const fontData = makeTwoStationFontJson();
        fontData.masters[0].kerning = {
            'a:b': -20,
            'b:a': 10
        };
        const font = new Font(fontData);

        // Station.kerning setter notifies added, changed, and removed pairs only.
        const notified = [];
        const spy = jest
            .spyOn(font, 'rebuildAutomaticCompositesForKerningPair')
            .mockImplementation((first, second) => {
                notified.push(`${first}:${second}`);
                return new Set();
            });
        try {
            font.stations[0].kerning = {
                'a:b': -20, // unchanged
                'a:a': -15 // added; 'b:a' removed
            };
            expect(notified.sort()).toEqual(['a:a', 'b:a']);
        } finally {
            spy.mockRestore();
        }

        // Font.renameGlyphs passes { oldName, newName } (no glyph clone) and rewrites features.
        const renameGlyphs = jest.fn();
        const prevEngine = window.patchSyncEngine;
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn(),
            withTransaction: (_label, fn) => fn(),
            renameGlyphs,
            recordChange: jest.fn(),
            runAfterOutermostCommit: (fn) => fn()
        };
        try {
            font.renameGlyphs(new Map([['a', 'a.alt']]));
            expect(renameGlyphs).toHaveBeenCalledTimes(1);
            expect(renameGlyphs.mock.calls[0][0]).toEqual([
                { oldName: 'a', newName: 'a.alt' }
            ]);
            expect(
                font.getRustDocView().features.classes['@letters'].code
            ).toBe('a.alt b');
            expect(font.getRustDocView().features.features[0][1].code).toBe(
                'sub a.alt b by a.alt;'
            );
            expect(font.getRustDocView().features.prefixes.pref.code).toBe(
                'lookup test { sub a.alt by b; } test;'
            );
        } finally {
            window.patchSyncEngine = prevEngine;
        }
    });

    test('#1716 undo of a leftMetricsKey source edit resettles dependent drawing AND its paired materialized background drawing in Y.Doc, and _buildMetricsKeyDependencyEntries skips background drawings', () => {
        const fontData = makeTwoStationFontJson();
        const glyphB = fontData.glyphs.find((g) => g.name === 'b');
        glyphB.layers[0].id = 'L1';
        glyphB.layers[0].background_layer_id = 'BBG1';
        glyphB.layers[0].shapes = [
            {
                closed: true,
                nodes: [
                    { x: 0, y: 0, nodetype: 'Line' },
                    { x: 100, y: 0, nodetype: 'Line' },
                    { x: 100, y: 100, nodetype: 'Line' }
                ]
            }
        ];
        glyphB.layers.push({
            id: 'BBG1',
            name: 'Regular.background',
            width: 480,
            is_background: true,
            master: { type: 'AssociatedWithMaster', master: 'M1' },
            shapes: [
                {
                    closed: true,
                    nodes: [
                        { x: 10, y: 0, nodetype: 'Line' },
                        { x: 90, y: 0, nodetype: 'Line' },
                        { x: 90, y: 80, nodetype: 'Line' }
                    ]
                }
            ],
            anchors: []
        });
        const tmpFont = new Font(fontData);
        tmpFont.findGlyph('b').leftMetricsKey = '=a';

        const engine = new PatchSyncEngine('win-bg-metrics');
        engine.initFromJson(tmpFont.getRustDocView());
        const font = new Font(engine.getDocView());

        // Background drawing must not appear in metrics-key dependency entries.
        const depEntries = font.collectMetricsKeyDependencyEntries();
        expect(depEntries.some((entry) => entry.drawingId === 'BBG1')).toBe(
            false
        );
        expect(depEntries.some((entry) => entry.drawingId === 'L1')).toBe(true);

        const prevEngine = window.patchSyncEngine;
        const prevFontManager = window.fontManager;
        window.patchSyncEngine = engine;
        window.fontManager = { currentFont: { fontModel: font } };
        try {
            // Forward edit: shift glyph 'a' L1 right by +30 so its LSB changes 0 -> 30.
            engine.beginTransaction('Shift a', null, TX_OPTS);
            const aDrawing = font.findGlyph('a').findDrawingById('L1');
            const oldAShapes = JSON.parse(
                JSON.stringify(aDrawing.toJSON().shapes)
            );
            aDrawing.toJSON().shapes[0].nodes.forEach((n) => {
                n.x += 30;
            });
            engine.recordChange(
                ['glyphs', 'a', 'layers', 'L1'],
                'shapes',
                oldAShapes,
                aDrawing.toJSON().shapes
            );
            font.recomputeMetricsKeys(new Set(['a']));
            engine.endTransaction();

            // Both b/L1 and its paired background b/BBG1 shifted by +30 in display space.
            const bFgAfterEdit = engine._getFontJsonDrawing('b', 'L1');
            const bBgAfterEdit = engine._getFontJsonDrawing('b', 'BBG1');
            expect(
                (bFgAfterEdit.offset ?? 0) + bFgAfterEdit.shapes[0].nodes[0].x
            ).toBe(30);
            expect(
                (bBgAfterEdit.offset ?? 0) + bBgAfterEdit.shapes[0].nodes[0].x
            ).toBe(40);

            // Undo must resettle BOTH b/L1 and b/BBG1 back to their pre-edit display X coordinates in Y.Doc.
            const undone = engine.undo();
            expect(undone).not.toBeNull();
            const bFgAfterUndo = engine._getFontJsonDrawing('b', 'L1');
            const bBgAfterUndo = engine._getFontJsonDrawing('b', 'BBG1');
            expect(
                (bFgAfterUndo.offset ?? 0) + bFgAfterUndo.shapes[0].nodes[0].x
            ).toBe(0);
            expect(
                (bBgAfterUndo.offset ?? 0) + bBgAfterUndo.shapes[0].nodes[0].x
            ).toBe(10);
        } finally {
            window.patchSyncEngine = prevEngine;
            window.fontManager = prevFontManager;
        }
    });

    test('PM-21: estimateValueApproxBytes extrapolates large nested structures without undercounting and tracks _changeLogApproxBytes accurately', () => {
        const { estimateValueApproxBytes } = require('../js/patch-sync-engine');

        // Build a masters-like object with 1,500 kerning pairs and nested layers
        // that exceeds the 256-node traversal budget.
        const kerning = {};
        for (let i = 0; i < 1500; i += 1) {
            kerning[`@kern1.g${i}`] = {
                [`@kern2.g${i}`]: -25,
                [`@kern2.h${i}`]: 15
            };
        }
        const mastersPayload = [
            { id: 'M1', name: 'Regular', kerning },
            { id: 'M2', name: 'Bold', kerning }
        ];
        const estimated = estimateValueApproxBytes(mastersPayload);
        // 2 masters * 1,500 kerning entries * ~150+ bytes each must be >> 100 KB,
        // not undercounted to a few KB by flat-64 node-budget exhaustion.
        expect(estimated).toBeGreaterThan(200_000);

        // Deeply nested array at depth >= 8 still scales with element count.
        const deepArray = Array.from({ length: 500 }, (_, i) => ({
            x: i,
            y: i
        }));
        expect(estimateValueApproxBytes(deepArray, 8)).toBeGreaterThan(20_000);

        // Verify _changeLogApproxBytes stays accurate and trims at the 6 MiB budget.
        const engine = new PatchSyncEngine('win-pm21');
        engine.initFromJson(makeTwoStationFontJson());
        const bigPayload = 'x'.repeat(500_000); // ~1 MiB in UTF-16
        for (let step = 0; step < 16; step += 1) {
            engine.beginTransaction(`Big ${step}`, null, TX_OPTS);
            engine.recordChange(
                ['note'],
                'text',
                step === 0 ? '' : bigPayload,
                bigPayload + step
            );
            engine.endTransaction();
            // Mark entries emitted so _trimChangeLogIfNeeded can trim old items.
            engine._lastLocalUpdateLogIndex = engine._changeLog.length;
            engine._trimChangeLogIfNeeded();
        }
        expect(engine._changeLogApproxBytes).toBeLessThanOrEqual(
            12 * 1024 * 1024
        );
        expect(engine._changeLog.length).toBeLessThan(16);
        expect(engine._changeLog.length).toBeGreaterThanOrEqual(1);
    });

    test('seed 5000 Phase 4e-catalog: glyph.codepoints always reads authoritative RustDoc value even after glyphCatalog tombstone/stale overwrite and read-window eviction', () => {
        const {
            applyCloudOwnedData,
            tombstoneCloudOwnedGlyphs,
            patchCloudOwnedGlyphs
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');

        // Build a 24-glyph font (> MAX_GLYPH_READ_WINDOW=16) so full-glyph scans
        // evict fuzz.cat_upd from win.glyphs.
        const glyphs = [
            {
                name: 'fuzz.cat_upd',
                id: 'id-cat-upd',
                codepoints: [57746],
                category: 'Base',
                exported: true,
                layers: []
            },
            {
                name: 'fuzz.cat_del',
                id: 'id-cat-del',
                codepoints: [57747],
                category: 'Base',
                exported: true,
                layers: []
            }
        ];
        for (let i = 0; i < 22; i += 1) {
            glyphs.push({
                name: `g${i}`,
                id: `id-g-${i}`,
                codepoints: [0xe200 + i],
                category: 'Base',
                exported: true,
                layers: []
            });
        }

        const font = new Font({
            upm: 1000,
            names: { familyName: 'CatTest' },
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    metrics: {},
                    kerning: {}
                }
            ],
            glyphs
        });
        const fontJson = font.getRustDocView();
        applyCloudOwnedData(fontJson);

        // 1. Update fuzz.cat_upd codepoints to [57748].
        font.findGlyph('fuzz.cat_upd').codepoints = [57748];

        // 2. Delete fuzz.cat_del and run tombstoneCloudOwnedGlyphs (writes fontJson.glyphCatalog
        //    while fuzz.cat_upd's catalog entry still holds stale [57746]).
        fontJson.glyphs.splice(1, 1);
        tombstoneCloudOwnedGlyphs(fontJson, ['id-cat-del']);

        // 3. Scan all 23 remaining glyphs so fuzz.cat_upd (index 0) is evicted from the
        //    16-entry win.glyphs LRU.
        for (let i = 0; i < fontJson.glyphs.length; i += 1) {
            void fontJson.glyphs[i].name;
            void fontJson.glyphs[i].id;
        }

        // 4. patchCloudOwnedGlyphs must read authoritative [57748], NOT stale catalog [57746].
        const owned = patchCloudOwnedGlyphs(fontJson, [
            { glyphName: 'fuzz.cat_upd' }
        ]);
        expect(owned.glyphCatalog['id-cat-upd'].codepoints).toEqual([57748]);
        expect([...font.findGlyph('fuzz.cat_upd').codepoints]).toEqual([57748]);

        // 5. Even if a stale remote catalog catch-up overwrites fontJson.glyphCatalog with [57746],
        //    glyph.codepoints must still read authoritative [57748] from RustDoc.
        fontJson.glyphCatalog = {
            ...fontJson.glyphCatalog,
            'id-cat-upd': {
                ...fontJson.glyphCatalog['id-cat-upd'],
                codepoints: [57746]
            }
        };
        expect([...font.findGlyph('fuzz.cat_upd').codepoints]).toEqual([57748]);
    });
});
