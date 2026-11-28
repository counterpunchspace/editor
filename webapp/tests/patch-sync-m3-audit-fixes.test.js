/**
 * Regression tests for Mega-Round 3 Y.Doc ↔ model sync, undo/redo, and
 * Babelfont model mutation fixes.
 */

const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    buildHistoryStackItems,
    deriveDrawingIdFromPath,
    deriveGlyphNameFromPath
} = require('../js/change-log');
const { Font } = require('../js/babelfont-model');

function makeFontWithDottedGlyph() {
    return {
        upm: 1000,
        version: [1, 0],
        axes: [],
        masters: [
            {
                name: { dflt: 'Regular' },
                id: 'm1',
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'a.ss01',
                id: 'gid-a-ss01',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'layer.regular.1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: []
                    }
                ]
            }
        ],
        names: {},
        features: {
            classes: {},
            prefixes: {},
            features: [['liga', { code: 'sub f i by f_i;' }]]
        }
    };
}

describe('Mega-Round 3 sync & model audit fixes', () => {
    test('Item 1: historyStateCache invalidates on _trimChangeLogIfNeeded and _removeChangeLogEntriesAt', () => {
        const engine = new PatchSyncEngine('m3-trim-cache');
        engine.initFromJson(makeFontWithDottedGlyph());

        // Fill _changeLog to 2000 entries and prime historyStateCache.
        for (let i = 0; i < 2000; i++) {
            engine.beginTransaction(`Width ${i}`, null, {
                compileChangeSource: 'test-sync',
                compileEditType: null
            });
            engine.recordChange(
                ['glyphs', 'a.ss01', 'layers', 'layer.regular.1'],
                'width',
                500 + i,
                501 + i
            );
            engine.endTransaction();
            engine.advanceBroadcastLogCursor(engine.getChangeLog().length);
        }
        expect(engine.getChangeLog()).toHaveLength(2000);
        const beforeItems = buildHistoryStackItems(engine.getChangeLog(), {
            glyphName: 'a.ss01',
            layerId: 'layer.regular.1',
            surface: 'canvas'
        });
        expect(beforeItems[beforeItems.length - 1].transactionLabel).toBe(
            'Width 1999'
        );

        // Appending one more entry triggers _trimChangeLogIfNeeded (2001 -> 2000).
        // Without cache invalidation, length stays 2000 and the new entry is invisible.
        engine.beginTransaction('Width 2000', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'a.ss01', 'layers', 'layer.regular.1'],
            'width',
            2500,
            2501
        );
        engine.endTransaction();
        engine.advanceBroadcastLogCursor(engine.getChangeLog().length);

        expect(engine.getChangeLog()).toHaveLength(2000);
        const afterItems = buildHistoryStackItems(engine.getChangeLog(), {
            glyphName: 'a.ss01',
            layerId: 'layer.regular.1',
            surface: 'canvas'
        });
        expect(afterItems[afterItems.length - 1].transactionLabel).toBe(
            'Width 2000'
        );

        // Undo must revert Width 2000 -> 2500, not stale Width 1999.
        const undone = engine.undo('a.ss01', 'layer.regular.1', null, 'canvas');
        expect(undone).not.toBeNull();
        expect(undone.historyItem.transactionLabel).toBe('Width 2000');
        expect(
            engine.readStoredDrawing('a.ss01', 'layer.regular.1').width
        ).toBe(2500);
    });

    test('Item 2: applySidebearingInput with == local key records dependent metrics-key and automatic-composite updates into Y.Doc', () => {
        const fontJson = {
            upm: 1000,
            version: [1, 0],
            axes: [],
            masters: [
                {
                    name: { dflt: 'Regular' },
                    id: 'm1',
                    location: {},
                    metrics: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    name: 'a',
                    id: 'gid-a',
                    category: 'Base',
                    exported: true,
                    codepoints: [97],
                    layers: [
                        {
                            id: 'm1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    id: 'p-a',
                                    closed: true,
                                    nodes: [
                                        {
                                            id: 'n1',
                                            x: 50,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'n2',
                                            x: 450,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'n3',
                                            x: 450,
                                            y: 500,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'n4',
                                            x: 50,
                                            y: 500,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ],
                            anchors: [
                                { id: 'anc-a', name: 'top', x: 250, y: 500 }
                            ]
                        }
                    ]
                },
                {
                    name: 'n',
                    id: 'gid-n',
                    category: 'Base',
                    exported: true,
                    codepoints: [110],
                    format_specific: { metric_left: '=a' },
                    layers: [
                        {
                            id: 'm1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    id: 'p-n',
                                    closed: true,
                                    nodes: [
                                        {
                                            id: 'nn1',
                                            x: 50,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'nn2',
                                            x: 450,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'nn3',
                                            x: 450,
                                            y: 500,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'nn4',
                                            x: 50,
                                            y: 500,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ],
                            anchors: []
                        }
                    ]
                },
                {
                    name: 'acutecomb',
                    id: 'gid-acutecomb',
                    category: 'Mark',
                    exported: true,
                    codepoints: [769],
                    layers: [
                        {
                            id: 'm1',
                            width: 0,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    id: 'p-acute',
                                    closed: true,
                                    nodes: [
                                        {
                                            id: 'na1',
                                            x: -50,
                                            y: 550,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'na2',
                                            x: 50,
                                            y: 550,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'na3',
                                            x: 50,
                                            y: 650,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'na4',
                                            x: -50,
                                            y: 650,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ],
                            anchors: [
                                { id: 'anc-ac', name: '_top', x: 0, y: 500 }
                            ]
                        }
                    ]
                },
                {
                    name: 'aacute',
                    id: 'gid-aacute',
                    category: 'Base',
                    exported: true,
                    codepoints: [225],
                    layers: [
                        {
                            id: 'm1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    id: 'c-a',
                                    reference: 'a',
                                    transform: {
                                        translation: [0, 0],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0]
                                    },
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                },
                                {
                                    id: 'c-acute',
                                    reference: 'acutecomb',
                                    transform: {
                                        translation: [250, 0],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0]
                                    },
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            ],
                            anchors: []
                        }
                    ]
                }
            ],
            names: {},
            features: { classes: {}, prefixes: {}, features: [] }
        };

        const engine = new PatchSyncEngine('m3-local-key-dependents');
        engine.initFromJson(fontJson);
        const prevEngine = window.patchSyncEngine;
        window.patchSyncEngine = engine;
        try {
            const font = new Font(fontJson);
            const aDrawing = font.findGlyph('a').findDrawingById('m1');

            // Local metrics key `==80` shifts `a` LSB from 50 -> 80 (width 500 -> 530).
            // Dependent `n` (`=a`) and automatic composite `aacute` must BOTH be recorded in Y.Doc.
            const res = aDrawing.applySidebearingInput('left', '==80');
            expect(res.error).toBeNull();

            expect(engine.readStoredDrawing('a', 'm1').width).toBe(530);
            expect(engine.readStoredDrawing('n', 'm1').width).toBe(530);
            expect(engine.readStoredDrawing('aacute', 'm1').width).toBe(530);
        } finally {
            window.patchSyncEngine = prevEngine;
        }
    });

    test('Item 4: undo/redo control entry path uses colon-separated format for dotted glyph names and layer IDs', () => {
        const engine = new PatchSyncEngine('m3-dotted-undo-path');
        engine.initFromJson(makeFontWithDottedGlyph());

        engine.beginTransaction('Edit width', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'a.ss01', 'layers', 'layer.regular.1'],
            'width',
            500,
            620
        );
        engine.endTransaction();

        const undone = engine.undo('a.ss01', 'layer.regular.1', null, 'canvas');
        expect(undone).not.toBeNull();
        const controlEntry =
            engine.getChangeLog()[engine.getChangeLog().length - 1];
        expect(controlEntry.historyAction).toBe('undo');
        expect(controlEntry.path).toBe('glyphs.a.ss01:layers.layer.regular.1:');
        expect(deriveGlyphNameFromPath(controlEntry.path)).toBe('a.ss01');
        expect(deriveDrawingIdFromPath(controlEntry.path)).toBe(
            'layer.regular.1'
        );
    });

    test('Item 5: out-of-order cross-surface redo is blocked when a newer overlapping edit is active, while LIFO redo succeeds', () => {
        const engine = new PatchSyncEngine('m3-cross-surface-redo');
        engine.initFromJson(makeFontWithDottedGlyph());

        // E1 on 'feature' surface
        engine.beginTransaction(
            'Edit liga code',
            { type: 'feature', key: 'feature:liga', label: 'liga' },
            { compileChangeSource: 'test-sync', compileEditType: null }
        );
        engine.recordChange(
            ['features', 'features', 0, 1],
            'code',
            'sub f i by f_i;',
            'sub f i by f_i; # E1'
        );
        engine.endTransaction();

        // E2 on 'font' surface overlapping `features`
        engine.beginTransaction('Replace features', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(
            [],
            'features',
            {
                classes: {},
                prefixes: {},
                features: [['liga', { code: 'sub f i by f_i; # E1' }]]
            },
            {
                classes: {},
                prefixes: {},
                features: [['liga', { code: 'sub f i by f_i; # E2' }]]
            }
        );
        engine.endTransaction();

        // Undo E2 (font), then undo E1 (feature).
        expect(engine.undo(undefined, null, null, 'font')).not.toBeNull();
        expect(
            engine.undo(undefined, null, 'feature:liga', 'feature')
        ).not.toBeNull();

        // Redo E2 out of order (font) -> now E2 is active.
        expect(engine.redo(undefined, null, null, 'font')).not.toBeNull();
        expect(engine.getFontJsonSnapshot().features.features[0][1].code).toBe(
            'sub f i by f_i; # E2'
        );

        // Attempting to redo older E1 on top of active newer E2 must be blocked!
        expect(
            engine.redo(undefined, null, 'feature:liga', 'feature')
        ).toBeNull();
        expect(engine.getFontJsonSnapshot().features.features[0][1].code).toBe(
            'sub f i by f_i; # E2'
        );

        // Now undo E2 and redo in proper LIFO order: E1 then E2 must both succeed.
        expect(engine.undo(undefined, null, null, 'font')).not.toBeNull();
        expect(
            engine.redo(undefined, null, 'feature:liga', 'feature')
        ).not.toBeNull();
        expect(engine.redo(undefined, null, null, 'font')).not.toBeNull();
        expect(engine.getFontJsonSnapshot().features.features[0][1].code).toBe(
            'sub f i by f_i; # E2'
        );
    });
});
