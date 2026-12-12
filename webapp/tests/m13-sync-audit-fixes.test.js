const Y = require('yjs');
const { createRemoteCascadePreviewHost } = require('../js/change-bridge-init');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { diffYArray } = require('../js/change-bridge-ydoc');
const { Font, cloneJsonValue } = require('../js/babelfont-model');

describe('Mega-Round 13 sync, model & Y.Doc audit fixes', () => {
    test('#958.1: RemoteCascadePreview host reverts cleanly without throwing when bridge.isReadOnly() is true', () => {
        const revertLivePreviewDrawings = jest.fn();
        const writeLivePreviewDrawings = jest.fn(() => {
            throw new Error('should not be called when read-only');
        });
        const bridge = {
            isReadOnly: () => true,
            revertLivePreviewDrawings,
            writeLivePreviewDrawings
        };

        const prevCloudPlugin = window.cloudPlugin;
        window.cloudPlugin = { canMutateCurrentAsset: () => true };
        try {
            const host = createRemoteCascadePreviewHost(bridge);
            const target = { glyphName: 'adieresis', layerId: 'm0' };
            const settled = host.settle([target], [], []);
            expect(settled).toEqual([]);
            expect(revertLivePreviewDrawings).toHaveBeenCalledWith([target]);
            expect(writeLivePreviewDrawings).not.toHaveBeenCalled();

            const repaired = host.repairComposites(['adieresis'], []);
            expect(repaired).toEqual([]);
            expect(writeLivePreviewDrawings).not.toHaveBeenCalled();
        } finally {
            window.cloudPlugin = prevCloudPlugin;
        }
    });

    test('#958.2: collectAutomaticNewDrawingOverrides recomposes multiple drawings of the same composite glyph', () => {
        const fontData = {
            upm: 1000,
            axes: [
                {
                    name: { en: 'Weight' },
                    tag: 'wght',
                    id: 'axis-wght',
                    min: 100,
                    default: 400,
                    max: 900
                }
            ],
            masters: [
                {
                    id: 'm1',
                    name: { en: 'Regular' },
                    location: { wght: 400 },
                    metrics: {}
                },
                {
                    id: 'm2',
                    name: { en: 'Bold' },
                    location: { wght: 700 },
                    metrics: {}
                }
            ],
            glyphs: [
                {
                    name: 'a',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: [],
                            anchors: [{ name: 'top', x: 250, y: 500 }]
                        },
                        {
                            id: 'm2',
                            master: { type: 'DefaultForMaster', master: 'm2' },
                            width: 600,
                            shapes: [],
                            anchors: [{ name: 'top', x: 300, y: 520 }]
                        }
                    ]
                },
                {
                    name: 'dieresiscomb',
                    category: 'Mark',
                    exported: true,
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 0,
                            shapes: [],
                            anchors: [{ name: '_top', x: 100, y: 500 }]
                        },
                        {
                            id: 'm2',
                            master: { type: 'DefaultForMaster', master: 'm2' },
                            width: 0,
                            shapes: [],
                            anchors: [{ name: '_top', x: 120, y: 520 }]
                        }
                    ]
                },
                {
                    name: 'adieresis',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: [
                                {
                                    Component: {
                                        reference: 'a',
                                        transform: { translation: [0, 0] },
                                        format_specific: {
                                            'com.schriftgestalt.Glyphs.alignment': 1
                                        }
                                    }
                                },
                                {
                                    Component: {
                                        reference: 'dieresiscomb',
                                        transform: { translation: [150, 0] },
                                        format_specific: {
                                            'com.schriftgestalt.Glyphs.alignment': 1
                                        }
                                    }
                                }
                            ],
                            anchors: []
                        },
                        {
                            id: 'm2',
                            master: { type: 'DefaultForMaster', master: 'm2' },
                            width: 600,
                            shapes: [
                                {
                                    Component: {
                                        reference: 'a',
                                        transform: { translation: [0, 0] },
                                        format_specific: {
                                            'com.schriftgestalt.Glyphs.alignment': 1
                                        }
                                    }
                                },
                                {
                                    Component: {
                                        reference: 'dieresiscomb',
                                        transform: { translation: [180, 0] },
                                        format_specific: {
                                            'com.schriftgestalt.Glyphs.alignment': 1
                                        }
                                    }
                                }
                            ],
                            anchors: []
                        }
                    ]
                }
            ]
        };
        const font = Font.fromData(fontData);
        // Simulate a batch that writes TWO drawings of `adieresis` with stale
        // component translations (both should be recomposed, not just the last).
        const overrides = font.collectAutomaticNewDrawingOverrides({
            mastersOperation: { newValue: fontData.masters },
            layerOperations: [
                {
                    glyphName: 'adieresis',
                    layerId: 'm1',
                    newValue: {
                        id: 'm1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [
                            {
                                Component: {
                                    reference: 'a',
                                    transform: { translation: [0, 0] },
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            },
                            {
                                Component: {
                                    reference: 'dieresiscomb',
                                    transform: { translation: [0, 0] },
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            }
                        ],
                        anchors: []
                    }
                },
                {
                    glyphName: 'adieresis',
                    layerId: 'm2',
                    newValue: {
                        id: 'm2',
                        master: { type: 'DefaultForMaster', master: 'm2' },
                        width: 600,
                        shapes: [
                            {
                                Component: {
                                    reference: 'a',
                                    transform: { translation: [0, 0] },
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            },
                            {
                                Component: {
                                    reference: 'dieresiscomb',
                                    transform: { translation: [0, 0] },
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            }
                        ],
                        anchors: []
                    }
                }
            ]
        });

        const layerIds = overrides
            .filter((o) => o.glyphName === 'adieresis')
            .map((o) => o.layerId)
            .sort();
        expect(layerIds).toEqual(['m1', 'm2']);
    });

    test('#958.3: diffYArray handles >65535-element arrays via prefix/suffix trimming and coalesced edits', () => {
        const doc = new Y.Doc();
        const arr = doc.getArray('glyphOrder');
        const size = 70_000;
        const initial = Array.from({ length: size }, (_, i) => `g${i}`);
        arr.insert(0, initial);

        // Single insert in the middle of a 70k-element array (> Uint16 max 65,535)
        const withInsert = [
            ...initial.slice(0, 35_000),
            'g.inserted',
            ...initial.slice(35_000)
        ];
        diffYArray(arr, withInsert);
        expect(arr.length).toBe(size + 1);
        expect(arr.get(35_000)).toBe('g.inserted');
        expect(arr.get(35_001)).toBe('g35000');

        // Contiguous delete in the middle
        const afterDelete = [
            ...initial.slice(0, 35_000),
            ...initial.slice(35_003)
        ];
        diffYArray(arr, afterDelete);
        expect(arr.length).toBe(size - 3);
        expect(arr.get(35_000)).toBe('g35003');

        // Reorder + mixed insert/delete in small array
        const small = doc.getArray('small');
        small.insert(0, ['a', 'b', 'c', 'd', 'e']);
        diffYArray(small, ['a', 'x', 'y', 'd', 'b', 'e']);
        expect(small.toArray()).toEqual(['a', 'x', 'y', 'd', 'b', 'e']);
    });

    test('#958.4: hydrateLocalGlyphsFromWorker does not rebuild already-held glyphs', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
            glyphs: [
                {
                    id: 'gid-a',
                    name: 'a',
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                }
            ]
        };
        const engine = new PatchSyncEngine();
        engine.initFromJson(fontJson);
        const patchSpy = jest.spyOn(engine, '_patchGlyphFromYDoc');

        const shards = engine.hydrateLocalGlyphsFromWorker([
            {
                glyphId: 'gid-a',
                glyphName: 'a',
                glyphJson: {
                    id: 'gid-a',
                    name: 'a',
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 999,
                            shapes: []
                        }
                    ]
                }
            },
            {
                glyphId: 'gid-b',
                glyphName: 'b',
                glyphJson: {
                    id: 'gid-b',
                    name: 'b',
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 600,
                            shapes: []
                        }
                    ]
                }
            }
        ]);

        expect(shards.map((s) => s.documentId)).toEqual(['glyph:gid-b']);
        expect(patchSpy).not.toHaveBeenCalledWith('a');
        const hydratedB = engine
            .getFontJsonSnapshot()
            .glyphs.find((g) => g.name === 'b');
        expect(hydratedB?.layers?.[0]?.width).toBe(600);
        engine.destroy();
    });

    test('#958.5 & #958.6: incremental glyph-name index preserves PM-51 tombstone guard and glyphOrder insertion', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
            glyphs: [
                {
                    id: 'gid-a',
                    name: 'a',
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'gid-c',
                    name: 'c',
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 520,
                            shapes: []
                        }
                    ]
                }
            ]
        };
        const engine = new PatchSyncEngine();
        engine.initFromJson(fontJson);

        // Put glyphOrder = ['a', 'b', 'c'] and catalog with tombstoned old 'b'
        engine.yDoc.transact(() => {
            const order = engine.fontMap.get('glyphOrder');
            order.delete(0, order.length);
            order.insert(0, ['a', 'b', 'c']);
        });
        engine.getDocView().format_specific = {
            'com.counterpunch.cloud': {
                glyphCatalog: {
                    'gid-a': { glyphId: 'gid-a', name: 'a', deleted: false },
                    'gid-b-old': {
                        glyphId: 'gid-b-old',
                        name: 'b',
                        deleted: true
                    },
                    'gid-b-new': {
                        glyphId: 'gid-b-new',
                        name: 'b',
                        deleted: false
                    },
                    'gid-c': { glyphId: 'gid-c', name: 'c', deleted: false }
                }
            }
        };

        // Load live 'gid-b-new' shard via applyDocumentState
        const liveDoc = new Y.Doc();
        liveDoc.transact(() => {
            const g = liveDoc.getMap('glyph');
            g.set('id', 'gid-b-new');
            g.set('name', 'b');
            const layers = new Y.Map();
            const l = new Y.Map();
            l.set('id', 'm1');
            l.set('width', 510);
            layers.set('m1', l);
            g.set('layers', layers);
            const lo = new Y.Array();
            lo.insert(0, ['m1']);
            g.set('layerOrder', lo);
        });
        engine.applyDocumentCheckpoint(
            'glyph:gid-b-new',
            Y.encodeStateAsUpdate(liveDoc)
        );
        expect(engine._glyphIdByName.get('b')).toBe('gid-b-new');
        // Inserted between 'a' and 'c' according to glyphOrder
        expect(engine.getDocView().glyphs.map((g) => g.name)).toEqual([
            'a',
            'b',
            'c'
        ]);

        // Now a late tombstoned shard ('gid-b-old') arrives: must NOT hijack 'b'
        const deadDoc = new Y.Doc();
        deadDoc.transact(() => {
            const g = deadDoc.getMap('glyph');
            g.set('id', 'gid-b-old');
            g.set('name', 'b');
            const layers = new Y.Map();
            const l = new Y.Map();
            l.set('id', 'm1');
            l.set('width', 111);
            layers.set('m1', l);
            g.set('layers', layers);
        });
        engine.applyDocumentCheckpoint(
            'glyph:gid-b-old',
            Y.encodeStateAsUpdate(deadDoc)
        );
        expect(engine._glyphIdByName.get('b')).toBe('gid-b-new');
        expect(engine.getDocView().glyphs.find((g) => g.name === 'b').id).toBe(
            'gid-b-new'
        );

        // #958.5: _normalizeGlyphSnapshot({ cloneIncoming: false }) never aliases existingGlyph
        const existing = {
            name: 'a',
            extra: { nested: [1, 2, 3] },
            layers: []
        };
        const normalized = engine._normalizeGlyphSnapshot(
            { name: 'a', layers: [] },
            existing,
            { cloneIncoming: false, ignoreExisting: false }
        );
        normalized.extra.nested.push(4);
        expect(existing.extra.nested).toEqual([1, 2, 3]);

        engine.destroy();
    });

    test('#958.9: cloneJsonValue fast-paths primitives and deep-clones objects', () => {
        expect(cloneJsonValue(undefined)).toBeUndefined();
        expect(cloneJsonValue(null)).toBeNull();
        expect(cloneJsonValue(true)).toBe(true);
        expect(cloneJsonValue('abc')).toBe('abc');
        expect(cloneJsonValue(42)).toBe(42);
        expect(cloneJsonValue(Number.NaN)).toBeNull();
        expect(cloneJsonValue(Number.POSITIVE_INFINITY)).toBeNull();

        const obj = { a: 1, b: { c: [2, 3] }, d: undefined };
        const cloned = cloneJsonValue(obj);
        expect(cloned).toEqual({ a: 1, b: { c: [2, 3] } });
        expect('d' in cloned).toBe(false);
        cloned.b.c.push(99);
        expect(obj.b.c).toEqual([2, 3]);
    });
});
