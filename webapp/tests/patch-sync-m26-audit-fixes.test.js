import * as Y from 'yjs';
import {
    ensureCoreUpdateHasGlyphsMap,
    jsonToCoreFontMap,
    jsonToYDoc,
    MissingDrawingError,
    setYPath
} from '../js/change-bridge-ydoc';
import {
    DRAWING_NODE_POSITIONS_KEY,
    DrawingGeometryIntegrityError,
    readDrawingGeometry,
    reconstructShapesFromGeometry
} from '../js/change-bridge-ydoc';
import { PatchSyncEngine } from '../js/patch-sync-engine';

function makeMinimalFontJson() {
    return {
        upm: 1000,
        axes: [{ tag: 'wght', min: 100, default: 400, max: 900 }],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {},
                kerning: { 'a:o': -20 },
                kerning_rtl: {}
            }
        ],
        first_kern_groups: { A: ['a'] },
        second_kern_groups: { O: ['o'] },
        glyphs: [
            {
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                id: 'p1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 10,
                                        y: 20,
                                        nodetype: 'line',
                                        smooth: false
                                    },
                                    {
                                        id: 'n2',
                                        x: 110,
                                        y: 20,
                                        nodetype: 'line',
                                        smooth: false
                                    }
                                ]
                            }
                        ],
                        anchors: [{ id: 'anc1', name: 'top', x: 50, y: 500 }],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 26 sync / bridge / geometry audit fixes', () => {
    test('#1318.3: ensureCoreUpdateHasGlyphsMap returns original bytes without re-encoding when glyphs map already exists', () => {
        const withGlyphs = new Y.Doc();
        jsonToYDoc(makeMinimalFontJson(), withGlyphs.getMap('font'));
        const existingBytes = Y.encodeStateAsUpdate(withGlyphs);
        expect(ensureCoreUpdateHasGlyphsMap(existingBytes)).toBe(existingBytes);

        const withoutGlyphs = new Y.Doc();
        jsonToCoreFontMap(makeMinimalFontJson(), withoutGlyphs.getMap('font'));
        const coreOnlyBytes = Y.encodeStateAsUpdate(withoutGlyphs);
        const patched = ensureCoreUpdateHasGlyphsMap(coreOnlyBytes);
        expect(patched).not.toBe(coreOnlyBytes);
        const verify = new Y.Doc();
        Y.applyUpdate(verify, patched);
        expect(verify.getMap('font').get('glyphs')).toBeInstanceOf(Y.Map);
    });

    test('#1318.5: historyEntryChangesInterpolationStructure guards anchorsById add/remove/rename and shapeDataById reference swap while keeping x/y moves non-structural (PM-67)', () => {
        const engine = new PatchSyncEngine('main');
        engine.initFromJson(makeMinimalFontJson());
        const recordDrawingSetTouch = () => {
            engine._changeLog.push({
                id: 1,
                timestamp: Date.now(),
                windowId: 'collab',
                windowRoleLabel: 'Collab',
                historyItemId: 'collab-1',
                historyAction: 'change',
                transactionLabel: 'Add drawing',
                op: 'add',
                path: 'glyphs.a:layers.free-1',
                oldValue: undefined,
                newValue: { id: 'free-1', width: 500 }
            });
            engine._collaboratorDrawingSetTouches.push({
                seq: engine._changeLog.length,
                glyphName: 'a'
            });
            engine._collaboratorTouches.push({
                seq: engine._changeLog.length,
                path: 'glyphs.a:layers.free-1'
            });
        };
        recordDrawingSetTouch();

        const makeItem = (entry) => ({
            id: 'local-1',
            transitionSeq: 0,
            entrySeqs: [0],
            replays: new Map(),
            createdSeq: 0,
            isActive: true,
            replayable: true,
            originatingGlyphName: 'a',
            originatingLayerId: 'm1',
            entries: [entry]
        });

        // Anchor rename via anchorsById is structural -> blocked after collaborator drawing-set change
        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem({
                    op: 'replace',
                    path: 'glyphs.a:layers.m1.anchorsById.anc1.name',
                    oldValue: 'top',
                    newValue: 'bottom'
                })
            )
        ).toBe(true);

        // Anchor x/y move via anchorsById stays non-structural (PM-67) -> allowed
        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem({
                    op: 'replace',
                    path: 'glyphs.a:layers.m1.anchorsById.anc1.x',
                    oldValue: 50,
                    newValue: 80
                })
            )
        ).toBe(false);

        // Component reference swap via shapeDataById is structural -> blocked
        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem({
                    op: 'replace',
                    path: 'glyphs.a:layers.m1.shapeDataById.comp1.reference',
                    oldValue: 'a',
                    newValue: 'o'
                })
            )
        ).toBe(true);

        // Component transform move via shapeDataById is non-structural -> allowed
        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem({
                    op: 'replace',
                    path: 'glyphs.a:layers.m1.shapeDataById.comp1.transform',
                    oldValue: { translation: [0, 0] },
                    newValue: { translation: [10, 0] }
                })
            )
        ).toBe(false);
    });

    test('#1318.6: direct nodePositionsById writes validate packed coordinates before mutating Y.Doc', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFontJson(), fontMap);

        expect(() =>
            setYPath(
                fontMap,
                [
                    'glyphs',
                    'a',
                    'layers',
                    'm1',
                    DRAWING_NODE_POSITIONS_KEY,
                    'n1'
                ],
                undefined
            )
        ).toThrow(TypeError);
        expect(() =>
            setYPath(
                fontMap,
                [
                    'glyphs',
                    'a',
                    'layers',
                    'm1',
                    DRAWING_NODE_POSITIONS_KEY,
                    'n1'
                ],
                'NaN 20'
            )
        ).toThrow(TypeError);

        // Valid coordinate still succeeds and original value was not corrupted
        setYPath(
            fontMap,
            ['glyphs', 'a', 'layers', 'm1', DRAWING_NODE_POSITIONS_KEY, 'n1'],
            '42 84'
        );
        const drawingMap = fontMap
            .get('glyphs')
            .get('a')
            .get('layers')
            .get('m1');
        expect(drawingMap.get(DRAWING_NODE_POSITIONS_KEY).get('n1')).toBe(
            '42 84'
        );
    });

    test('#1318.7: missing node positions and missing component references throw DrawingGeometryIntegrityError', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFontJson(), fontMap);
        const drawingMap = fontMap
            .get('glyphs')
            .get('a')
            .get('layers')
            .get('m1');
        drawingMap.get(DRAWING_NODE_POSITIONS_KEY).delete('n1');

        expect(() => readDrawingGeometry(drawingMap)).toThrow(
            DrawingGeometryIntegrityError
        );
        expect(() =>
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'm1', 'shapes', 0, 'nodes', 0, 'x'],
                99
            )
        ).toThrow(DrawingGeometryIntegrityError);

        expect(() =>
            reconstructShapesFromGeometry(
                { v: 1, g: 1, shapes: [{ id: 'c1', k: 'C' }] },
                {},
                { c1: {} }
            )
        ).toThrow(DrawingGeometryIntegrityError);
    });

    test('#1318.8a: setYPath rejects negative nodeIndex on legacy nodes path with MissingDrawingError', () => {
        const doc = new Y.Doc();
        const root = doc.getMap('root');
        const nodes = new Y.Array();
        const node = new Y.Map();
        node.set('x', 10);
        nodes.push([node]);
        root.set('nodes', nodes);

        expect(() => setYPath(root, ['nodes', -1, 'x'], 20)).toThrow(
            MissingDrawingError
        );
    });

    test('#1318.9a: jsonToCoreFontMap and jsonToYDoc share masters kerning and kern-group serialization', () => {
        const coreDoc = new Y.Doc();
        const fullDoc = new Y.Doc();
        jsonToCoreFontMap(makeMinimalFontJson(), coreDoc.getMap('font'));
        jsonToYDoc(makeMinimalFontJson(), fullDoc.getMap('font'));

        expect(
            coreDoc.getMap('font').get('first_kern_groups').toJSON()
        ).toEqual(fullDoc.getMap('font').get('first_kern_groups').toJSON());
        expect(coreDoc.getMap('font').get('masters').toJSON()).toEqual(
            fullDoc.getMap('font').get('masters').toJSON()
        );
    });
});
