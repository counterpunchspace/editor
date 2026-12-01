import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { applyIndexedMapArray } from '../js/change-bridge-ydoc';
import {
    DRAWING_SHAPE_DATA_KEY,
    readDrawingGeometry,
    writeDrawingGeometry
} from '../js/drawing-geometry-ydoc';
import { setKerningPairValueOnStation } from '../js/kerning-utils';
import {
    matchGlyphNamePrefix,
    parseMetricsKeyText
} from '../js/metrics-key-parser';
import { computeDrawingRecompositionClosure } from '../js/recomposition-closure';
import { yMapGet } from '../js/yjs-prelim';

function makeMinimalFontJson() {
    return {
        axes: [{ tag: 'wght', min: 400, default: 400, max: 700 }],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {},
                kerning: {}
            }
        ],
        glyphOrder: ['a', 'b'],
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'l-a-1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [],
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
                        id: 'l-b-1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 520,
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 31 sync/model audit fixes', () => {
    describe('.1 PatchSyncEngine cached encoded shard bytes', () => {
        test('caches encoded bytes, returns isolated .slice() copies, invalidates on local and remote updates, and honors excludeGlyphIds', () => {
            const engine = new PatchSyncEngine('win-m31-a');
            const peer = new PatchSyncEngine('win-m31-b');
            try {
                const fontJson = makeMinimalFontJson();
                engine.initFromJson(fontJson);
                peer.initFromJson(makeMinimalFontJson());

                const first = engine.encodeDocumentSet();
                const shardA1 = first.find((s) => s.documentId === 'glyph:g-a');
                expect(shardA1).toBeDefined();

                // Mutating returned bytes must not corrupt the engine cache.
                const snapshotBeforeMutation = shardA1.bytes.slice();
                shardA1.bytes.fill(0);
                const second = engine.encodeDocumentSet();
                const shardA2 = second.find(
                    (s) => s.documentId === 'glyph:g-a'
                );
                expect(Array.from(shardA2.bytes)).toEqual(
                    Array.from(snapshotBeforeMutation)
                );

                // Local update invalidates cache for the edited shard.
                engine.recordChange(
                    ['glyphs', 'a', 'layers', 'l-a-1'],
                    'width',
                    500,
                    610
                );
                const third = engine.encodeDocumentSet();
                const shardA3 = third.find((s) => s.documentId === 'glyph:g-a');
                expect(Array.from(shardA3.bytes)).not.toEqual(
                    Array.from(snapshotBeforeMutation)
                );

                // Remote update (NETWORK_ORIGINS) must also invalidate cache.
                const peerGlyphDoc = peer.getDocumentInstance('glyph:g-b');
                const beforeRemote = peer.encodeDocumentSet();
                const peerShardB1 = beforeRemote.find(
                    (s) => s.documentId === 'glyph:g-b'
                );
                expect(peerShardB1).toBeDefined();

                const remoteSource = new Y.Doc({ gc: true });
                Y.applyUpdate(remoteSource, peerShardB1.bytes);
                remoteSource.transact(() => {
                    const layers = remoteSource.getMap('glyph').get('layers');
                    layers.get('l-b-1').set('width', 777);
                });
                const remoteDelta = Y.encodeStateAsUpdate(
                    remoteSource,
                    Y.encodeStateVector(peerGlyphDoc)
                );
                remoteSource.destroy();

                Y.applyUpdate(peerGlyphDoc, remoteDelta, 'cloud-remote');
                const afterRemote = peer.encodeDocumentSet();
                const peerShardB2 = afterRemote.find(
                    (s) => s.documentId === 'glyph:g-b'
                );
                expect(Array.from(peerShardB2.bytes)).not.toEqual(
                    Array.from(peerShardB1.bytes)
                );
                const probe = new Y.Doc({ gc: true });
                Y.applyUpdate(probe, peerShardB2.bytes);
                expect(
                    probe
                        .getMap('glyph')
                        .get('layers')
                        .get('l-b-1')
                        .get('width')
                ).toBe(777);
                probe.destroy();

                // excludeGlyphIds skips excluded glyph shards.
                const filtered = engine.encodeDocumentSet({
                    excludeGlyphIds: new Set(['g-b'])
                });
                expect(filtered.some((s) => s.documentId === 'glyph:g-b')).toBe(
                    false
                );
                expect(filtered.some((s) => s.documentId === 'glyph:g-a')).toBe(
                    true
                );
            } finally {
                engine.destroy();
                peer.destroy();
            }
        });
    });

    describe('.2 setKerningPairValueOnStation', () => {
        test('does not rebuild automatic ligatures when kerning write throws', () => {
            const rebuildSpy = jest.fn();
            const throwingKerning = new Proxy(
                {},
                {
                    set() {
                        throw new Error('Read-only asset');
                    },
                    deleteProperty() {
                        throw new Error('Read-only asset');
                    }
                }
            );
            const station = {
                id: 'm1',
                kerning: throwingKerning,
                kerning_rtl: {},
                parent: () => ({
                    rebuildAutomaticCompositesForKerningPair: rebuildSpy
                })
            };

            expect(() =>
                setKerningPairValueOnStation(station, 'A', 'V', -40, false)
            ).toThrow('Read-only asset');
            expect(rebuildSpy).not.toHaveBeenCalled();

            expect(() =>
                setKerningPairValueOnStation(station, 'A', 'V', null, false)
            ).toThrow('Read-only asset');
            expect(rebuildSpy).not.toHaveBeenCalled();
        });

        test('rebuilds automatic ligatures after a successful LTR kerning write', () => {
            const rebuildSpy = jest.fn();
            const station = {
                id: 'm1',
                kerning: {},
                kerning_rtl: {},
                parent: () => ({
                    rebuildAutomaticCompositesForKerningPair: rebuildSpy
                })
            };

            setKerningPairValueOnStation(station, 'f', 'i', -20, false);
            expect(station.kerning['f:i']).toBe(-20);
            expect(rebuildSpy).toHaveBeenCalledTimes(1);
            expect(rebuildSpy).toHaveBeenCalledWith('f', 'i');
        });
    });

    describe('.3 matchGlyphNamePrefix array longest-match parity', () => {
        test('matches longest glyph-name prefix in unsorted arrays just like Set', () => {
            const unsorted = ['a', 'a-b', 'a-b-c'];
            const asSet = new Set(unsorted);

            expect(matchGlyphNamePrefix(unsorted, 'a-b+10')).toEqual(
                matchGlyphNamePrefix(asSet, 'a-b+10')
            );
            expect(matchGlyphNamePrefix(unsorted, 'a-b-c-5')).toEqual({
                glyphName: 'a-b-c',
                rest: '-5'
            });
            expect(parseMetricsKeyText('=a-b+10', unsorted)).toEqual(
                parseMetricsKeyText('=a-b+10', asSet)
            );
        });
    });

    describe('.4 applyIndexedMapArray feature tag index', () => {
        test('reuses existing feature ids in order without O(F^2) scans', () => {
            const doc = new Y.Doc();
            const featuresContainer = doc.getMap('features');

            doc.transact(() => {
                applyIndexedMapArray(featuresContainer, 'features', [
                    ['liga', { code: 'sub f i by fi;' }],
                    ['ss01', { code: 'sub a by a.ss01;' }],
                    ['liga', { code: 'sub f l by fl;' }]
                ]);
            });

            const orderBefore = featuresContainer.get('featureOrder').toArray();
            expect(orderBefore).toHaveLength(3);

            doc.transact(() => {
                applyIndexedMapArray(featuresContainer, 'features', [
                    ['liga', { code: 'sub f i by fi;' }],
                    ['ss01', { code: 'sub a by a.alt;' }],
                    ['liga', { code: 'sub f l by fl;' }],
                    ['kern', { code: 'pos A V -40;' }]
                ]);
            });

            const orderAfter = featuresContainer.get('featureOrder').toArray();
            expect(orderAfter.slice(0, 3)).toEqual(orderBefore);
            expect(orderAfter).toHaveLength(4);
            expect(
                featuresContainer
                    .get('featuresById')
                    .get(orderAfter[1])
                    .get('code')
                    .get('code')
            ).toBe('sub a by a.alt;');
            doc.destroy();
        });
    });

    describe('.5 hasGlyphInYDoc fast existence check', () => {
        test('checks Y.Map presence without deserializing full glyph snapshot', () => {
            const engine = new PatchSyncEngine('win-m31-has');
            try {
                engine.initFromJson(makeMinimalFontJson());
                const readSpy = jest.spyOn(
                    engine,
                    '_readNormalizedGlyphSnapshotFromYDoc'
                );

                expect(engine.hasGlyphInYDoc('a')).toBe(true);
                expect(engine.hasGlyphInYDoc('nonexistent')).toBe(false);
                expect(readSpy).not.toHaveBeenCalled();
            } finally {
                engine.destroy();
            }
        });
    });

    describe('.6 computeDrawingRecompositionClosure skips redundant second component BFS', () => {
        test('calls collectComponentDependentGlyphs once when no new metrics-key seeds appear', () => {
            const collectSpy = jest.fn(() => new Set(['adieresis']));
            const drawing = {
                id: 'l1',
                isAutomaticAlignedDrawing: () => true,
                getMatchingDrawingOnGlyph: () => ({
                    id: 'l2',
                    isAutomaticAlignedDrawing: () => true
                })
            };
            const fontModel = {
                findGlyph: () => ({
                    findDrawingById: () => drawing
                }),
                collectComponentDependentGlyphs: collectSpy,
                rebuildAutomaticCompositesForGlyphs: () =>
                    new Set(['adieresis']),
                recomputeMetricsKeys: () => new Set(),
                collectMetricsKeyDependentGlyphs: () => new Set()
            };

            computeDrawingRecompositionClosure({
                sourceTargets: [{ glyphName: 'a', layerId: 'l1' }],
                editKinds: new Set(['outline']),
                scope: 'all',
                fontModel
            });

            expect(collectSpy).toHaveBeenCalledTimes(1);
        });

        test('calls collectComponentDependentGlyphs a second time only for newly discovered metrics-key seeds', () => {
            const collectSpy = jest
                .fn()
                .mockImplementationOnce(() => new Set(['adieresis']))
                .mockImplementationOnce(() => new Set(['ntilde']));
            const drawing = {
                id: 'l1',
                isAutomaticAlignedDrawing: () => true,
                getMatchingDrawingOnGlyph: () => ({
                    id: 'l2',
                    isAutomaticAlignedDrawing: () => true
                })
            };
            const fontModel = {
                findGlyph: () => ({
                    findDrawingById: () => drawing
                }),
                collectComponentDependentGlyphs: collectSpy,
                rebuildAutomaticCompositesForGlyphs: () => new Set(),
                recomputeMetricsKeys: () => new Set(['n']),
                collectMetricsKeyDependentGlyphs: () => new Set(['n'])
            };

            const closure = computeDrawingRecompositionClosure({
                sourceTargets: [{ glyphName: 'a', layerId: 'l1' }],
                editKinds: new Set(['sidebearing']),
                scope: 'all',
                fontModel
            });

            expect(collectSpy).toHaveBeenCalledTimes(2);
            expect(Array.from(collectSpy.mock.calls[1][0])).toEqual(['n']);
            expect(closure.recomposeGlyphNames.has('ntilde')).toBe(true);
        });
    });

    describe('.7 drawing-geometry-ydoc prelim-safe direct Y-value comparison', () => {
        test('skips no-op updateYMap on both prelim and attached Y.Maps and updates on real diff', () => {
            const toY = (v) => {
                if (Array.isArray(v)) {
                    const arr = new Y.Array();
                    arr.push(v.map(toY));
                    return arr;
                }
                if (v && typeof v === 'object') {
                    const map = new Y.Map();
                    for (const [k, val] of Object.entries(v)) {
                        map.set(k, toY(val));
                    }
                    return map;
                }
                return v;
            };
            const comp = {
                id: 'c1',
                reference: 'a',
                transform: {
                    translation: [10, 20],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0],
                    order: 'Glyphs'
                }
            };

            // 1. Unintegrated / prelim Y.Map (no doc attached)
            const prelimDrawing = new Y.Map();
            writeDrawingGeometry(prelimDrawing, [comp], toY);
            const prelimUpdateSpy = jest.fn();
            writeDrawingGeometry(prelimDrawing, [comp], toY, prelimUpdateSpy);
            expect(prelimUpdateSpy).not.toHaveBeenCalled();

            // 2. Attached Y.Map
            const doc = new Y.Doc();
            const attachedDrawing = doc.getMap('drawing');
            writeDrawingGeometry(attachedDrawing, [comp], toY);
            const attachedUpdateSpy = jest.fn((existing, next) => {
                for (const [k, val] of Object.entries(next)) {
                    existing.set(k, toY(val));
                }
            });
            writeDrawingGeometry(
                attachedDrawing,
                [comp],
                toY,
                attachedUpdateSpy
            );
            expect(attachedUpdateSpy).not.toHaveBeenCalled();

            // Mutating a nested field must trigger updateYMap.
            const movedComp = {
                ...comp,
                transform: { ...comp.transform, translation: [30, 20] }
            };
            writeDrawingGeometry(
                attachedDrawing,
                [movedComp],
                toY,
                attachedUpdateSpy
            );
            expect(attachedUpdateSpy).toHaveBeenCalledTimes(1);
            const shapeDataMap = yMapGet(
                attachedDrawing,
                DRAWING_SHAPE_DATA_KEY
            );
            expect(shapeDataMap).toBeInstanceOf(Y.Map);
            expect(
                readDrawingGeometry(attachedDrawing)[0].transform.translation
            ).toEqual([30, 20]);
            doc.destroy();
        });
    });
});
