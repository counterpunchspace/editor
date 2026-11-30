import * as Y from 'yjs';
import {
    drawingToYMap,
    fromYDrawing,
    jsonToYDoc,
    replaceYMapContents,
    setYPath,
    toYType,
    MissingDrawingError
} from '../js/change-bridge-ydoc';
import {
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_SHAPE_DATA_KEY,
    writeDrawingGeometry
} from '../js/drawing-geometry-ydoc';
import {
    assertUpdateIntegrates,
    ClockGapError
} from '../js/yjs-update-integrity';
import { createLogEntry, getActiveHistoryItemsAfter } from '../js/change-log';
import {
    matchGlyphNamePrefix,
    parseMetricsKeyText
} from '../js/metrics-key-parser';
import {
    closeReverseComponentNamesFromDeps,
    computeSparseHydrationPartition
} from '../js/filesystem-plugins/cloud-font-deps';
import { diffFontDataToPatchPairs } from '../js/font-data-diff';
import { WindowSync } from '../js/window-sync';

function makeComponentDrawing() {
    return {
        id: 'm1',
        width: 600,
        master: { type: 'DefaultForMaster', master: 'm1' },
        shapes: [
            {
                id: 'comp-1',
                reference: 'a',
                transform: {
                    translation: [10, 20],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0]
                },
                format_specific: {
                    'com.schriftgestalt.Glyphs.alignment': 1
                }
            }
        ],
        anchors: [],
        guides: []
    };
}

describe('Mega-Round 25 sync / model / deps audit fixes', () => {
    test('#1296.1: writeDrawingGeometry mutates existing shapeDataById Y.Maps in place so concurrent component field edits merge', () => {
        const docA = new Y.Doc();
        const docB = new Y.Doc();
        docA.transact(() => {
            docA.getMap('glyph').set('layers', new Y.Map());
            docA.getMap('glyph')
                .get('layers')
                .set('m1', drawingToYMap(makeComponentDrawing()));
        });
        Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

        const drawingA = docA.getMap('glyph').get('layers').get('m1');
        const drawingB = docB.getMap('glyph').get('layers').get('m1');

        // Collaborator A updates transform via writeDrawingGeometry.
        const shapesA = [
            {
                ...makeComponentDrawing().shapes[0],
                transform: {
                    translation: [50, 60],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0]
                }
            }
        ];
        writeDrawingGeometry(drawingA, shapesA, toYType, replaceYMapContents);

        // Collaborator B concurrently updates format_specific alignment.
        const shapesB = [
            {
                ...makeComponentDrawing().shapes[0],
                format_specific: {
                    'com.schriftgestalt.Glyphs.alignment': -1
                }
            }
        ];
        writeDrawingGeometry(drawingB, shapesB, toYType, replaceYMapContents);

        const updateA = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
        const updateB = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));
        Y.applyUpdate(docA, updateB);
        Y.applyUpdate(docB, updateA);

        const mergedA = fromYDrawing(drawingA);
        const mergedB = fromYDrawing(drawingB);
        expect(mergedA.shapes[0].transform.translation).toEqual([50, 60]);
        expect(
            mergedA.shapes[0].format_specific[
                'com.schriftgestalt.Glyphs.alignment'
            ]
        ).toBe(-1);
        expect(mergedB).toEqual(mergedA);
    });

    test('#1296.1: setYPath component leaf fast path updates shapeDataById in place, normalizes transform/tcenter, and rejects invalid index', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(
            {
                upm: 1000,
                masters: [{ id: 'm1', name: { dflt: 'Regular' } }],
                glyphs: [
                    {
                        id: 'g-comp',
                        name: 'adieresis',
                        layers: [makeComponentDrawing()]
                    }
                ]
            },
            fontMap
        );
        const drawingMap = fontMap
            .get('glyphs')
            .get('adieresis')
            .get('layers')
            .get('m1');
        const topologyBefore = drawingMap.get(DRAWING_GEOMETRY_TOPOLOGY_KEY);
        const shapeDataEntryBefore = drawingMap
            .get(DRAWING_SHAPE_DATA_KEY)
            .get('comp-1');

        doc.transact(() => {
            setYPath(
                fontMap,
                [
                    'glyphs',
                    'adieresis',
                    'layers',
                    'm1',
                    'shapes',
                    0,
                    'transform'
                ],
                {
                    translation: [75, 85],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0]
                }
            );
            setYPath(
                fontMap,
                ['glyphs', 'adieresis', 'layers', 'm1', 'shapes', 0, 'tcenter'],
                [10, 10]
            );
        });

        // Topology string and shapeData Y.Map identity stay unchanged.
        expect(drawingMap.get(DRAWING_GEOMETRY_TOPOLOGY_KEY)).toBe(
            topologyBefore
        );
        expect(drawingMap.get(DRAWING_SHAPE_DATA_KEY).get('comp-1')).toBe(
            shapeDataEntryBefore
        );

        const after = fromYDrawing(drawingMap);
        expect(after.shapes[0].transform.translation).toEqual([75, 85]);
        expect(after.shapes[0].tcenter).toBeUndefined();

        expect(() =>
            setYPath(
                fontMap,
                [
                    'glyphs',
                    'adieresis',
                    'layers',
                    'm1',
                    'shapes',
                    9,
                    'reference'
                ],
                'b'
            )
        ).toThrow(MissingDrawingError);
    });

    test('#1296.3: WindowSync._stopDocument clears _heldUntilLoaded and _packetsReadyToApply skips stopped docs', () => {
        const markDocumentBroken = jest.fn();
        const sync = new WindowSync(
            {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                markDocumentBroken,
                getDocumentInstance: () => null,
                isReadOnly: () => false
            },
            'test-channel-m25'
        );
        try {
            const packet = {
                documentId: 'glyph:g-1',
                update: new Uint8Array([1, 2, 3])
            };
            expect(sync._packetsReadyToApply(packet)).toEqual([]);
            expect(sync.heldUntilLoadedCount('glyph:g-1')).toBe(1);

            sync._stopDocument('glyph:g-1', new Error('boom'));
            expect(sync.heldUntilLoadedCount('glyph:g-1')).toBe(0);
            expect(markDocumentBroken).toHaveBeenCalledWith(
                'glyph:g-1',
                expect.any(Error)
            );

            // Subsequent packets for the stopped doc are dropped, not held.
            expect(sync._packetsReadyToApply(packet)).toEqual([]);
            expect(sync.heldUntilLoadedCount('glyph:g-1')).toBe(0);
        } finally {
            sync.destroy();
        }
    });

    test('#1296.4: assertUpdateIntegrates lazily queries Y.getState and still rejects gaps', () => {
        const source = new Y.Doc();
        const target = new Y.Doc();
        source.getMap('m').set('a', 1);
        const u1 = Y.encodeStateAsUpdate(source);
        const sv1 = Y.encodeStateVector(source);
        source.getMap('m').set('b', 2);
        const u2 = Y.encodeStateAsUpdate(source, sv1);

        expect(() => assertUpdateIntegrates(target, u2, 'font-core')).toThrow(
            ClockGapError
        );
        expect(() =>
            assertUpdateIntegrates(target, u1, 'font-core')
        ).not.toThrow();
        Y.applyUpdate(target, u1);
        expect(() =>
            assertUpdateIntegrates(target, u2, 'font-core')
        ).not.toThrow();
    });

    test('#1296.5: getActiveHistoryItemsAfter returns only active later items excluding self', () => {
        const log = [
            createLogEntry({
                historyItemId: 'item-1',
                path: 'glyphs.A:layers.m1.width',
                op: 'set',
                oldValue: 500,
                newValue: 600
            }),
            createLogEntry({
                historyItemId: 'item-2',
                path: 'glyphs.B:layers.m1.width',
                op: 'set',
                oldValue: 500,
                newValue: 650
            }),
            createLogEntry({
                historyItemId: 'item-3',
                path: 'glyphs.C:layers.m1.width',
                op: 'set',
                oldValue: 500,
                newValue: 700
            })
        ];
        const afterFirst = getActiveHistoryItemsAfter(
            log,
            0,
            'transitionSeq',
            'item-1'
        );
        expect(afterFirst.map((item) => item.id)).toEqual(['item-2', 'item-3']);
        const afterSecond = getActiveHistoryItemsAfter(
            log,
            1,
            'transitionSeq',
            'item-2'
        );
        expect(afterSecond.map((item) => item.id)).toEqual(['item-3']);
    });

    test('#1296.6: matchGlyphNamePrefix and parseMetricsKeyText with Set/Map match array longest-prefix semantics', () => {
        const names = ['a-alt', 'a', 'H.sc', 'H', 'bar+1'];
        const namesDesc = [...names].sort((l, r) => r.length - l.length);
        const nameSet = new Set(names);
        const nameMap = new Map(names.map((n, i) => [n, `g-${i}`]));

        for (const key of [
            '=a',
            '=a-alt',
            '=a-alt+10',
            '=a-10',
            '=H.sc@200+5',
            '=|bar+1-2',
            '=missing+5'
        ]) {
            expect(parseMetricsKeyText(key, nameSet)).toEqual(
                parseMetricsKeyText(key, namesDesc)
            );
            expect(parseMetricsKeyText(key, nameMap)).toEqual(
                parseMetricsKeyText(key, namesDesc)
            );
        }
        expect(matchGlyphNamePrefix(nameSet, 'a-alt+10')).toEqual({
            glyphName: 'a-alt',
            rest: '+10'
        });
    });

    test('#1294.7: computeSparseHydrationPartition & closeReverseComponentNamesFromDeps preserve closure semantics', () => {
        const edges = {
            compA: { baseA: 'component' },
            keyedB: { stemB: 'metrics-key' },
            compC: { compA: 'component' }
        };
        const catalog = [
            { glyphId: 'baseA', name: 'a', codepoints: [97] },
            { glyphId: 'compA', name: 'aacute', codepoints: [225] },
            { glyphId: 'compC', name: 'compC', codepoints: [] },
            { glyphId: 'keyedB', name: 'n', codepoints: [110] },
            { glyphId: 'stemB', name: 'l', codepoints: [108] }
        ];
        const partition = computeSparseHydrationPartition({
            seedIds: ['baseA', 'keyedB'],
            edges,
            catalog
        });
        expect(new Set(partition.workingIds)).toEqual(
            new Set(['baseA', 'compA', 'compC', 'keyedB'])
        );
        expect(new Set(partition.hiddenIds)).toEqual(new Set(['stemB']));

        const rev = closeReverseComponentNamesFromDeps({
            seedNames: ['a'],
            edges,
            catalog
        });
        expect(new Set(rev)).toEqual(new Set(['aacute', 'compC']));
    });

    test('#1296.7: diffFontDataToPatchPairs short-circuits equal refs, ignores key order, and detects glyphOrder changes', () => {
        const shared = { upm: 1000, glyphs: [{ name: 'a', layers: [] }] };
        expect(diffFontDataToPatchPairs(shared, shared)).toEqual([]);

        const a = { upm: 1000, meta: { x: 1, y: 2 } };
        const b = { meta: { y: 2, x: 1 }, upm: 1000 };
        expect(diffFontDataToPatchPairs(a, b)).toEqual([]);

        const before = {
            glyphs: [
                { name: 'a', layers: [] },
                { name: 'b', layers: [] }
            ]
        };
        const after = {
            glyphs: [
                { name: 'b', layers: [] },
                { name: 'a', layers: [] }
            ]
        };
        const pairs = diffFontDataToPatchPairs(before, after);
        expect(pairs).toHaveLength(1);
        expect(pairs[0].forward).toEqual({
            op: 'replace',
            path: ['glyphOrder'],
            value: ['b', 'a']
        });
    });
});
