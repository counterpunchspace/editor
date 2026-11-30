/**
 * Mega-Round 18 sync & font-model hardening/efficiency regression tests:
 *  1. #1114.1: `_findFontJsonGlyphIndexByName`/`ById` confirms cache misses
 *     against the live array after in-place glyph renames without length change.
 *  2. #1114.2: `_trimChangeLogIfNeeded` clamps `_lastLocalUpdateLogIndex` and
 *     `_lastBroadcastLogIndex` to >= 0 so `getNewChangeLogEntries()` never
 *     slices with a negative index.
 *  3. #1114.3 / #1114.10a: `Font.duplicateGlyph` / `duplicateGlyphs` remaps
 *     `background_layer_id` to the new background drawing UUID and preserves
 *     font order.
 *  4. #1114.4: `Node.x` / `Node.y` O(1) setters emit exact `nodePositionsById`
 *     packed-coordinate changes, short-circuit no-ops, and fall back when
 *     `node.id` is missing.
 *  5. #1114.6: `syncCloudOwnedProjection` structural equality ignores
 *     `undefined`-valued keys and codepoint ordering (PM-86) while detecting
 *     real catalog changes.
 */

import { PatchSyncEngine } from '../js/patch-sync-engine';
import { Font } from '../js/babelfont-model';

function makeFontJson(overrides = {}) {
    return {
        upm: 1000,
        axes: [
            {
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 100,
                default: 400,
                max: 900
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Light' },
                location: { wght: 100 },
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        features: {
            prefixes: {},
            classes: {},
            features: []
        },
        first_kern_groups: {},
        second_kern_groups: {},
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'L1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: [
                            {
                                id: 's1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 10,
                                        y: 20,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 100,
                                        y: 20,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 100,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'b',
                codepoints: [98],
                layers: [
                    {
                        id: 'L2',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 520,
                        background_layer_id: 'L2-bg',
                        shapes: [],
                        anchors: [],
                        guides: []
                    },
                    {
                        id: 'L2-bg',
                        is_background: true,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 520,
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 18 sync & model audit fixes', () => {
    test('#1114.1: _findFontJsonGlyphIndexByName recovers after in-place glyph rename', () => {
        const fontJson = makeFontJson();
        const engine = new PatchSyncEngine();
        engine.initFromJson(fontJson);

        // Prime the glyph index cache with the original name.
        expect(engine._findFontJsonGlyphIndexByName(fontJson.glyphs, 'a')).toBe(
            0
        );

        // Simulate an in-place rename on `_fontJson.glyphs` (same array ref & length).
        fontJson.glyphs[0].name = 'a.renamed';

        // Cache miss on the new name must confirm against the live array and rebuild.
        expect(
            engine._findFontJsonGlyphIndexByName(fontJson.glyphs, 'a.renamed')
        ).toBe(0);
        // Old name is no longer found.
        expect(engine._findFontJsonGlyphIndexByName(fontJson.glyphs, 'a')).toBe(
            -1
        );

        engine.destroy();
    });

    test('#1114.2: _trimChangeLogIfNeeded clamps broadcast/local cursors to >= 0', () => {
        const fontJson = makeFontJson();
        const engine = new PatchSyncEngine();
        engine.initFromJson(fontJson);

        // Populate enough entries to exceed MAX_CHANGE_LOG_ENTRIES without draining broadcast cursor.
        const total = 5050;
        engine._lastBroadcastLogIndex = 0;
        engine._lastLocalUpdateLogIndex = 0;
        for (let i = 0; i < total; i += 1) {
            engine._changeLog.push({
                seq: i + 1,
                timestamp: i,
                origin: 'remote',
                path: 'upm',
                op: 'set',
                oldValue: i,
                newValue: i + 1
            });
        }
        engine._trimChangeLogIfNeeded();

        expect(engine._lastBroadcastLogIndex).toBe(0);
        expect(engine._lastLocalUpdateLogIndex).toBe(0);

        // getNewChangeLogEntries() must return ALL remaining entries, not a negative slice tail.
        const remainingLen = engine._changeLog.length;
        const broadcastEntries = engine.getNewChangeLogEntries();
        expect(broadcastEntries.length).toBe(remainingLen);

        engine.destroy();
    });

    test('#1114.3 / #1114.10a: duplicateGlyph and duplicateGlyphs remap background_layer_id', () => {
        const fontJson = makeFontJson();
        const font = new Font(fontJson);
        const sourceB = font.findGlyph('b');
        expect(sourceB).toBeDefined();

        const dup = font.duplicateGlyph(sourceB, 'b.copy');
        const dupRaw = fontJson.glyphs.find((g) => g.name === 'b.copy');
        expect(dupRaw).toBeDefined();
        expect(dupRaw.layers).toHaveLength(2);

        const fgLayer = dupRaw.layers.find((l) => !l.is_background);
        const bgLayer = dupRaw.layers.find((l) => l.is_background === true);
        expect(fgLayer.id).not.toBe('L2');
        expect(bgLayer.id).not.toBe('L2-bg');
        expect(fgLayer.background_layer_id).toBe(bgLayer.id);

        // Original glyph's background_layer_id remains untouched.
        const origRaw = fontJson.glyphs.find((g) => g.name === 'b');
        expect(origRaw.layers[0].background_layer_id).toBe('L2-bg');

        // duplicateGlyphs preserves font order and remaps backgrounds too.
        const created = font.duplicateGlyphs(['b', 'a']);
        expect(created.map((g) => g.name)).toEqual(['a.001', 'b.001']);
        const b001 = fontJson.glyphs.find((g) => g.name === 'b.001');
        const b001Fg = b001.layers.find((l) => !l.is_background);
        const b001Bg = b001.layers.find((l) => l.is_background === true);
        expect(b001Fg.background_layer_id).toBe(b001Bg.id);
        expect(b001Bg.id).not.toBe(bgLayer.id);
    });

    test('#1114.4: Node.x / Node.y O(1) setters emit nodePositionsById and short-circuit no-ops', () => {
        const fontJson = makeFontJson();
        const font = new Font(fontJson);
        const recorded = [];
        const previousEngine = global.window?.patchSyncEngine;
        global.window = global.window || {};
        global.window.patchSyncEngine = {
            recordChange(path, prop, oldValue, newValue) {
                recorded.push({ path: [...path, prop], oldValue, newValue });
            },
            isSyncing: false
        };
        try {
            const node = font.findGlyph('a').drawings[0].shapes[0].asPath()
                .nodes[0];

            // No-op assignment records nothing.
            node.x = 10;
            node.y = 20;
            expect(recorded).toHaveLength(0);

            // Real x and y mutations emit packed nodePositionsById updates directly.
            node.x = 35;
            node.y = 45;
            expect(recorded).toEqual([
                {
                    path: [
                        'glyphs',
                        'a',
                        'layers',
                        'L1',
                        'nodePositionsById',
                        'n1'
                    ],
                    oldValue: '10 20',
                    newValue: '35 20'
                },
                {
                    path: [
                        'glyphs',
                        'a',
                        'layers',
                        'L1',
                        'nodePositionsById',
                        'n1'
                    ],
                    oldValue: '35 20',
                    newValue: '35 45'
                }
            ]);

            // Missing node.id falls back to recordGranularNodesChange cleanly.
            delete node.data.id;
            recorded.length = 0;
            node.x = 50;
            expect(recorded).toHaveLength(1);
            expect(recorded[0].path.slice(0, 5)).toEqual([
                'glyphs',
                'a',
                'layers',
                'L1',
                'nodePositionsById'
            ]);
            expect(recorded[0].oldValue).toBe('35 45');
            expect(recorded[0].newValue).toBe('50 45');
            expect(typeof node.data.id).toBe('string');
        } finally {
            global.window.patchSyncEngine = previousEngine;
        }
    });

    test('#1114.6: syncCloudOwnedProjection ignores undefined keys & codepoint order, detects real changes', () => {
        const fontJson = makeFontJson();
        const engine = new PatchSyncEngine();
        engine.initFromJson(fontJson);

        const initialOwned = {
            glyphCatalog: {
                'g-a': {
                    glyphId: 'g-a',
                    name: 'a',
                    codepoints: [97, 65],
                    deleted: false
                }
            },
            codepointIndex: {
                65: ['g-a'],
                97: ['g-a']
            }
        };
        engine.syncCloudOwnedProjection(initialOwned);
        const logLenAfterInitial = engine.getChangeLog().length;

        // Equivalent catalog with undefined-valued key and differently ordered codepoints -> no-op.
        engine.syncCloudOwnedProjection({
            glyphCatalog: {
                'g-a': {
                    glyphId: 'g-a',
                    name: 'a',
                    codepoints: [65, 97],
                    deleted: false,
                    deletedAt: undefined
                }
            },
            codepointIndex: {
                65: ['g-a'],
                97: ['g-a']
            }
        });
        expect(engine.getChangeLog().length).toBe(logLenAfterInitial);

        // Actual rename -> recorded.
        engine.syncCloudOwnedProjection({
            glyphCatalog: {
                'g-a': {
                    glyphId: 'g-a',
                    name: 'a.alt',
                    codepoints: [65, 97],
                    deleted: false
                }
            },
            codepointIndex: {
                65: ['g-a'],
                97: ['g-a']
            }
        });
        expect(engine.getChangeLog().length).toBeGreaterThan(
            logLenAfterInitial
        );

        engine.destroy();
    });
});
