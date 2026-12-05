/**
 * @jest-environment jsdom
 *
 * Cycle 59 Sync, Model & UI Audit Fixes:
 *  - SY-2: Atomic rollback-on-throw for all 14 remaining collection mutators in
 *          babelfont-model.ts (addGuideToOwner, removeGuideFromOwner,
 *          Drawing.addShape, Drawing.insertShapeAt, Drawing.splitOpenPathAtNode,
 *          Drawing.connectOpenPathEndpoints, Drawing.removeShape,
 *          Drawing.addAnchor, Drawing.removeAnchor, Glyph.appendRawDrawing,
 *          Glyph.removeDrawing, Glyph._replaceDrawingRecord,
 *          Font.deleteGlyphs, Font.removeGlyph).
 */

const { Font } = require('../js/babelfont-model');

function makeTwoGlyphFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'm1',
                name: { en: 'Regular' },
                location: {},
                guides: [
                    {
                        id: 'mg-1',
                        pos: { x: 0, y: 500, angle: 0 },
                        name: 'mguide'
                    }
                ]
            },
            {
                id: 'm2',
                name: { en: 'Bold' },
                location: {}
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
                        shapes: [
                            {
                                id: 's-open-1',
                                closed: false,
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Move' },
                                    { x: 100, y: 0, nodetype: 'Line' },
                                    { x: 200, y: 0, nodetype: 'Line' }
                                ]
                            },
                            {
                                id: 's-open-2',
                                closed: false,
                                nodes: [
                                    { x: 300, y: 0, nodetype: 'Move' },
                                    { x: 400, y: 0, nodetype: 'Line' }
                                ]
                            }
                        ],
                        anchors: [{ id: 'anc-1', x: 250, y: 700, name: 'top' }],
                        guides: [
                            {
                                id: 'dg-1',
                                pos: { x: 0, y: 200, angle: 0 },
                                name: 'dguide'
                            }
                        ]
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
                        width: 520
                    }
                ]
            }
        ]
    };
}

function installThrowingBridge({
    throwOnAdd = false,
    throwOnRemove = false,
    throwOnChange = false
} = {}) {
    window.patchSyncEngine = {
        recordAdd: jest.fn(() => {
            if (throwOnAdd) {
                throw new Error('SparseWriteBlockedError: add refused');
            }
        }),
        recordRemove: jest.fn(() => {
            if (throwOnRemove) {
                throw new Error('SparseWriteBlockedError: remove refused');
            }
        }),
        recordChange: jest.fn(() => {
            if (throwOnChange) {
                throw new Error('SparseWriteBlockedError: change refused');
            }
        }),
        beginTransaction: jest.fn(),
        endTransaction: jest.fn()
    };
}

afterEach(() => {
    delete window.patchSyncEngine;
    delete window.currentFontModel;
    jest.restoreAllMocks();
});

describe('SY-2: babelfont-model.ts collection mutator atomic rollback-on-throw', () => {
    test('addGuideToOwner and removeGuideFromOwner roll back on Drawing and Station', () => {
        const font = new Font(makeTwoGlyphFontData());
        const drawingA = font.findGlyph('a').drawings[0];
        const drawingB = font.findGlyph('b').drawings[0];
        const station1 = font.stations[0];
        const station2 = font.stations[1];

        installThrowingBridge({ throwOnAdd: true });

        expect(() =>
            drawingA.addGuide({ x: 10, y: 20, angle: 0 }, 'new')
        ).toThrow(/add refused/);
        expect(drawingA.data.guides).toHaveLength(1);
        expect(drawingA.guides).toHaveLength(1);

        // When guides array was previously absent, rollback restores absence.
        expect(drawingB.data.guides).toBeUndefined();
        expect(() =>
            drawingB.addGuide({ x: 10, y: 20, angle: 0 }, 'new')
        ).toThrow(/add refused/);
        expect(drawingB.data.guides).toBeUndefined();

        expect(() =>
            station1.addGuide({ x: 10, y: 20, angle: 0 }, 'new')
        ).toThrow(/add refused/);
        expect(station1.data.guides).toHaveLength(1);

        expect(station2.data.guides).toBeUndefined();
        expect(() =>
            station2.addGuide({ x: 10, y: 20, angle: 0 }, 'new')
        ).toThrow(/add refused/);
        expect(station2.data.guides).toBeUndefined();

        installThrowingBridge({ throwOnRemove: true });

        expect(() => drawingA.removeGuide(0)).toThrow(/remove refused/);
        expect(drawingA.data.guides).toHaveLength(1);
        expect(drawingA.data.guides[0].id).toBe('dg-1');

        expect(() => station1.removeGuide(0)).toThrow(/remove refused/);
        expect(station1.data.guides).toHaveLength(1);
        expect(station1.data.guides[0].id).toBe('mg-1');
    });

    test('Drawing.addShape, insertShapeAt, and removeShape roll back on throw', () => {
        const font = new Font(makeTwoGlyphFontData());
        const drawingA = font.findGlyph('a').drawings[0];
        const drawingB = font.findGlyph('b').drawings[0];

        installThrowingBridge({ throwOnAdd: true });

        expect(() =>
            drawingA.addShape({
                id: 's-new',
                closed: true,
                nodes: []
            })
        ).toThrow(/add refused/);
        expect(drawingA.data.shapes).toHaveLength(2);
        expect(drawingA.shapes).toHaveLength(2);

        expect(drawingB.data.shapes).toBeUndefined();
        expect(() =>
            drawingB.addShape({
                id: 's-new-b',
                closed: true,
                nodes: []
            })
        ).toThrow(/add refused/);
        expect(drawingB.data.shapes).toBeUndefined();

        expect(() =>
            drawingA.insertShapeAt(0, {
                id: 's-ins',
                closed: true,
                nodes: []
            })
        ).toThrow(/add refused/);
        expect(drawingA.data.shapes.map((s) => s.id)).toEqual([
            's-open-1',
            's-open-2'
        ]);

        installThrowingBridge({ throwOnRemove: true });

        expect(() => drawingA.removeShape(0)).toThrow(/remove refused/);
        expect(drawingA.data.shapes.map((s) => s.id)).toEqual([
            's-open-1',
            's-open-2'
        ]);
        expect(drawingA.shapes).toHaveLength(2);
    });

    test('Drawing.splitOpenPathAtNode and connectOpenPathEndpoints roll back on throw', () => {
        const font = new Font(makeTwoGlyphFontData());
        const drawingA = font.findGlyph('a').drawings[0];

        // splitOpenPathAtNode: recordChange succeeds for trimming source path,
        // then recordAdd throws for inserting the split tail.
        installThrowingBridge({ throwOnAdd: true });
        expect(() => drawingA.splitOpenPathAtNode(0, 1)).toThrow(/add refused/);
        expect(drawingA.data.shapes).toHaveLength(2);
        expect(drawingA.data.shapes[0].nodes).toHaveLength(3);

        // connectOpenPathEndpoints: throws on recordRemove
        installThrowingBridge({ throwOnRemove: true });
        expect(() =>
            drawingA.connectOpenPathEndpoints(0, 'end', 1, 'start')
        ).toThrow(/remove refused/);
        expect(drawingA.data.shapes.map((s) => s.id)).toEqual([
            's-open-1',
            's-open-2'
        ]);

        // connectOpenPathEndpoints: throws on recordAdd after removals
        installThrowingBridge({ throwOnAdd: true });
        expect(() =>
            drawingA.connectOpenPathEndpoints(0, 'end', 1, 'start')
        ).toThrow(/add refused/);
        expect(drawingA.data.shapes.map((s) => s.id)).toEqual([
            's-open-1',
            's-open-2'
        ]);
    });

    test('Drawing.addAnchor and removeAnchor roll back on throw', () => {
        const font = new Font(makeTwoGlyphFontData());
        const drawingA = font.findGlyph('a').drawings[0];
        const drawingB = font.findGlyph('b').drawings[0];

        installThrowingBridge({ throwOnAdd: true });

        expect(() => drawingA.addAnchor(100, 200, 'bottom')).toThrow(
            /add refused/
        );
        expect(drawingA.data.anchors).toHaveLength(1);
        expect(drawingA.anchors).toHaveLength(1);

        expect(drawingB.data.anchors).toBeUndefined();
        expect(() => drawingB.addAnchor(100, 200, 'top')).toThrow(
            /add refused/
        );
        expect(drawingB.data.anchors).toBeUndefined();

        installThrowingBridge({ throwOnRemove: true });

        expect(() => drawingA.removeAnchor(0)).toThrow(/remove refused/);
        expect(drawingA.data.anchors).toHaveLength(1);
        expect(drawingA.data.anchors[0].id).toBe('anc-1');
    });

    test('Glyph.appendRawDrawing, removeDrawing, and _replaceDrawingRecord roll back on throw', () => {
        const font = new Font(makeTwoGlyphFontData());
        const glyphA = font.findGlyph('a');

        installThrowingBridge({ throwOnAdd: true });

        expect(() =>
            glyphA.addDrawing(600, { type: 'DefaultForMaster', master: 'm2' })
        ).toThrow(/add refused/);
        expect(glyphA.data.layers).toHaveLength(1);
        expect(glyphA.drawings).toHaveLength(1);

        installThrowingBridge({ throwOnRemove: true });

        expect(() => glyphA.removeDrawing(0)).toThrow(/remove refused/);
        expect(glyphA.data.layers).toHaveLength(1);
        expect(glyphA.data.layers[0].id).toBe('l-a-1');

        const replacement = {
            id: 'l-a-1',
            master: { type: 'DefaultForMaster', master: 'm1' },
            width: 999,
            shapes: []
        };

        // _replaceDrawingRecord throws on recordRemove
        expect(() =>
            glyphA._replaceDrawingRecord('l-a-1', replacement)
        ).toThrow(/remove refused/);
        expect(glyphA.data.layers).toHaveLength(1);
        expect(glyphA.data.layers[0].width).toBe(500);

        // _replaceDrawingRecord throws on recordAdd
        installThrowingBridge({ throwOnAdd: true });
        expect(() =>
            glyphA._replaceDrawingRecord('l-a-1', replacement)
        ).toThrow(/add refused/);
        expect(glyphA.data.layers).toHaveLength(1);
        expect(glyphA.data.layers[0].width).toBe(500);
    });

    test('Font.removeGlyph and Font.deleteGlyphs roll back on throw', () => {
        const font = new Font(makeTwoGlyphFontData());

        installThrowingBridge({ throwOnRemove: true });

        expect(() => font.removeGlyph('a')).toThrow(/remove refused/);
        expect(font.glyphs.map((g) => g.name)).toEqual(['a', 'b']);
        expect(font.findGlyph('a')).toBeDefined();

        // Multi-glyph deleteGlyphs throws on 2nd glyph
        let calls = 0;
        window.patchSyncEngine.recordRemove = jest.fn(() => {
            calls += 1;
            if (calls === 2) {
                throw new Error(
                    'SparseWriteBlockedError: second remove refused'
                );
            }
        });
        expect(() => font.deleteGlyphs(['a', 'b'])).toThrow(
            /second remove refused/
        );
        expect(font.glyphs.map((g) => g.name)).toEqual(['a', 'b']);
        expect(font.findGlyph('a')).toBeDefined();
        expect(font.findGlyph('b')).toBeDefined();
    });
});
