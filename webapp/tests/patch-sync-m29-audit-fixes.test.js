/**
 * Mega-Round 29 sync / model / Y.Doc / WindowSync audit regression tests.
 */

import * as Y from 'yjs';
import { Font } from '../js/babelfont-model';
import { deriveEditKindsFromOperations } from '../js/recomposition-closure';
import {
    splitShapesForYDoc,
    writeDrawingGeometry
} from '../js/drawing-geometry-ydoc';
import { deleteYPath, drawingToYMap, setYPath } from '../js/change-bridge-ydoc';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';

function makeMinimalFontJson(overrides = {}) {
    return {
        upm: 1000,
        axes: [{ tag: 'wght', min: 100, default: 400, max: 900 }],
        masters: [
            {
                id: 'm01',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {},
                kerning: { 'a:v': -40 },
                kerning_rtl: { '@rtlFirst:@rtlSecond': -30 }
            }
        ],
        first_kern_groups: {
            rtlSecond: ['alef-ar'],
            latinLeft: ['a']
        },
        second_kern_groups: {
            rtlFirst: ['reh-ar'],
            latinRight: ['v']
        },
        features: {
            prefixes: {
                languagesystems: { code: 'languagesystem DFLT dflt;' }
            },
            classes: { cls1: { code: 'a v' } },
            features: [['kern', { code: 'pos a v -40;' }]]
        },
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'm01',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm01' },
                        shapes: []
                    }
                ]
            },
            {
                id: 'g-v',
                name: 'v',
                codepoints: [118],
                layers: [
                    {
                        id: 'm01',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm01' },
                        shapes: []
                    }
                ]
            },
            {
                id: 'g-other',
                name: 'other',
                codepoints: [],
                layers: [
                    {
                        id: 'm01',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm01' },
                        shapes: []
                    }
                ]
            },
            {
                id: 'g-reh',
                name: 'reh-ar',
                codepoints: [0x0631],
                layers: [
                    {
                        id: 'm01',
                        width: 400,
                        master: { type: 'DefaultForMaster', master: 'm01' },
                        shapes: []
                    }
                ]
            },
            {
                id: 'g-alef',
                name: 'alef-ar',
                codepoints: [0x0627],
                layers: [
                    {
                        id: 'm01',
                        width: 300,
                        master: { type: 'DefaultForMaster', master: 'm01' },
                        shapes: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 29 sync/model/undo/window-sync audit fixes', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.currentFontModel;
        delete window.windowRole;
    });

    test('renameGlyphs and deleteGlyphs skip recording unchanged kerning, groups, and features', () => {
        const fontData = makeMinimalFontJson();
        const engine = new PatchSyncEngine('w-main');
        engine.initFromJson(fontData);
        window.patchSyncEngine = engine;
        const font = new Font(engine.getFontJsonSnapshot());
        window.currentFontModel = font;

        // Rename an unrelated glyph: must NOT record kerning, groups, or features.
        font.renameGlyphs(new Map([['other', 'other.alt']]));
        const renamePaths = engine
            .getChangeLog()
            .map((entry) => String(entry.path));
        expect(
            renamePaths.some(
                (p) =>
                    p.includes('kerning') ||
                    p.includes('kern_groups') ||
                    p === 'features'
            )
        ).toBe(false);

        const logLenAfterRename = engine.getChangeLog().length;

        // Delete the unrelated glyph: must NOT record kerning, groups, or features.
        font.deleteGlyphs(['other.alt']);
        const deletePaths = engine
            .getChangeLog()
            .slice(logLenAfterRename)
            .map((entry) => String(entry.path));
        expect(
            deletePaths.some(
                (p) =>
                    p.includes('kerning') ||
                    p.includes('kern_groups') ||
                    p === 'features'
            )
        ).toBe(false);

        engine.destroy();
    });

    test('preflightDeleteGlyphs and deleteGlyphs match inverted RTL kerning group sides', () => {
        const fontData = makeMinimalFontJson();
        const engine = new PatchSyncEngine('w-main');
        engine.initFromJson(fontData);
        window.patchSyncEngine = engine;
        const font = new Font(engine.getFontJsonSnapshot());
        window.currentFontModel = font;

        // reh-ar is the sole member of second_kern_groups.rtlFirst, which sits
        // on the first (left-of-colon) side of kerning_rtl['@rtlFirst:@rtlSecond'].
        const preflight = font.preflightDeleteGlyphs(['reh-ar']);
        expect(preflight.kerningRtlHits).toHaveLength(1);
        expect(preflight.kerningRtlHits[0]).toMatchObject({
            left: '@rtlFirst',
            right: '@rtlSecond',
            willRemove: true
        });

        font.deleteGlyphs(['reh-ar']);
        expect(font.stations[0].kerning_rtl).toEqual({});
        expect(font.second_kern_groups.rtlFirst).toBeUndefined();

        engine.destroy();
    });

    test('deriveEditKindsFromOperations recognizes geometryTopology paths', () => {
        const kinds = deriveEditKindsFromOperations([
            { path: ['glyphs', 'a', 'layers', 'm01', 'geometryTopology'] }
        ]);
        expect(kinds.has('outline')).toBe(true);
        expect(kinds.has('component')).toBe(true);
    });

    test('normalized geometry rejects empty component reference on write', () => {
        expect(() =>
            splitShapesForYDoc([
                {
                    id: 'comp-1',
                    reference: '',
                    transform: {
                        translation: [0, 0],
                        scale: [1, 1],
                        skew: [0, 0],
                        rotation: 0,
                        order: 'RestOfTheWorld'
                    }
                }
            ])
        ).toThrow(TypeError);

        const doc = new Y.Doc();
        const root = doc.getMap('glyph');
        const layers = new Y.Map();
        const drawingMap = drawingToYMap({
            id: 'm01',
            width: 500,
            master: { type: 'DefaultForMaster', master: 'm01' },
            shapes: [
                {
                    id: 'comp-1',
                    reference: 'a',
                    transform: {
                        translation: [0, 0],
                        scale: [1, 1],
                        skew: [0, 0],
                        rotation: 0,
                        order: 'RestOfTheWorld'
                    }
                }
            ]
        });
        layers.set('m01', drawingMap);
        root.set('layers', layers);

        expect(() =>
            setYPath(root, ['layers', 'm01', 'shapes', 0, 'reference'], '')
        ).toThrow(TypeError);
        expect(() =>
            deleteYPath(root, ['layers', 'm01', 'shapes', 0, 'reference'])
        ).toThrow(TypeError);
        expect(() =>
            writeDrawingGeometry(drawingMap, [
                {
                    id: 'comp-1',
                    reference: '',
                    transform: {
                        translation: [0, 0],
                        scale: [1, 1],
                        skew: [0, 0],
                        rotation: 0,
                        order: 'RestOfTheWorld'
                    }
                }
            ])
        ).toThrow(TypeError);

        doc.destroy();
    });

    test('layout-2 kerning bucket writes and deletes batch into one transaction per bucket doc', () => {
        const engine = new PatchSyncEngine('w-main');
        engine.initFromJson(makeMinimalFontJson());
        engine.adoptRoomLayout({
            version: 2,
            catalogBuckets: 1,
            kerningBuckets: 1
        });

        const kerningDoc = engine.getDocumentInstance('kerning:0');
        expect(kerningDoc).toBeTruthy();

        let updateCount = 0;
        const onUpdate = () => {
            updateCount += 1;
        };
        kerningDoc.on('update', onUpdate);

        // Bulk write 5 pairs in one _writeKerningPairs call → 1 Yjs transaction.
        updateCount = 0;
        engine._writeKerningPairs('m01', 'l', {
            'a:b': -10,
            'a:c': -20,
            'a:d': -30,
            'a:e': -40,
            'a:f': -50
        });
        expect(updateCount).toBe(1);

        // Delete all station kerning → 1 Yjs transaction.
        updateCount = 0;
        engine._deleteStationKerning('m01');
        expect(updateCount).toBe(1);

        kerningDoc.off('update', onUpdate);
        engine.destroy();
    });

    test('unloadCleanGlyphDocuments preserves surviving live glyphs without re-reading Y.Doc', () => {
        const engine = new PatchSyncEngine('w-main');
        engine.initFromJson(makeMinimalFontJson());
        engine.beginSparseWorkingSet(['g-a']);

        const readSpy = jest.spyOn(
            engine,
            '_readNormalizedGlyphSnapshotFromYDoc'
        );
        const unloaded = engine.unloadCleanGlyphDocuments(['g-a'], {
            ignorePeers: true
        });
        expect(unloaded).toContain('g-v');
        expect(unloaded).not.toContain('g-a');
        // Surviving live glyph `a` must not be re-deserialized from Y.Doc.
        expect(readSpy).not.toHaveBeenCalledWith('a', expect.anything());
        readSpy.mockRestore();
        engine.destroy();
    });

    test('WindowSync batches _replayAllRefusedLinkedPackets and clears retained collections on destroy', () => {
        const engine = new PatchSyncEngine('w-main');
        engine.initFromJson(makeMinimalFontJson());
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };

        const ws = new WindowSync(engine, `test-m29-${Date.now()}`);
        const batchSpy = jest.spyOn(engine, 'runWithBatchedRemoteAfterSync');
        const afterSyncCalls = [];
        engine.onAfterSync(() => afterSyncCalls.push(1));

        // Seed two refused packets on font-core (already integrated noop updates
        // + real updates) and trigger _replayAllRefusedLinkedPackets.
        const doc = engine.getDocumentInstance('font-core');
        const emptyUpdate = Y.encodeStateAsUpdate(doc);
        ws._refusedWhileReadOnly.set('font-core', [
            { documentId: 'font-core', update: emptyUpdate },
            { documentId: 'font-core', update: emptyUpdate }
        ]);

        ws._replayAllRefusedLinkedPackets();
        expect(batchSpy).toHaveBeenCalledTimes(1);
        expect(ws.refusedWhileReadOnlyCount('font-core')).toBe(0);

        // Seed retained collections and verify destroy() clears them.
        ws._refusedWhileReadOnly.set('font-core', [
            { documentId: 'font-core', update: emptyUpdate }
        ]);
        ws._stoppedDocuments.add('glyph:g-a');
        ws._peers.add('peer-1');
        ws.onMainWindowClosing(() => {});

        ws.destroy();
        expect(ws._refusedWhileReadOnly.size).toBe(0);
        expect(ws._stoppedDocuments.size).toBe(0);
        expect(ws._peers.size).toBe(0);
        expect(ws._mainWindowClosingListeners.size).toBe(0);

        engine.destroy();
    });
});
