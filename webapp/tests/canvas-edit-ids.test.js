/**
 * Every shape, node, anchor and guide has its own stored id, also in rooms an
 * earlier release wrote, and the canvas’s copy of shapes and nodes has it too:
 * an edit can name what it changes. The copy has no ids of anchors and guides.
 */
const fs = require('fs');
const path = require('path');
const {
    canonicalizeImportedFontData
} = require('../js/font-import-canonicalization');
const { openCanvasWithPeer } = require('./helpers/canvas-with-peer');
const { itemsOf } = require('./helpers/canvas-edit-routes');

const FIXTURES = path.join(__dirname, 'fixtures', 'legacy-rooms');
const read = (name) =>
    JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const font = () =>
    canonicalizeImportedFontData(read('font.babelfont.json')).fontData;
const rooms = fs
    .readdirSync(FIXTURES)
    .filter((name) => name.endsWith('.documentset.json'));

const idsOf = ({ shapes = [], anchors = [], guides = [] }) =>
    itemsOf({ shapes, anchors, guides }).map(({ id }) => id);

test.each(rooms)('%s', (room) => {
    const c = openCanvasWithPeer([], {
        font: font(),
        state: read(room).documents.map(({ documentId, bytes }) => ({
            documentId,
            bytes: new Uint8Array(Buffer.from(bytes, 'base64'))
        }))
    });
    try {
        let items = 0;
        for (const { name, layers } of c.engine.captureYDocFontJson().glyphs)
            for (const { id: drawingId } of layers) {
                c.edit(name, drawingId);
                const stored = c.mine(name, drawingId);
                const ids = idsOf(stored);
                expect(ids.every((id) => typeof id === 'string' && id)).toBe(
                    true
                );
                expect(new Set(ids).size).toBe(ids.length);
                const { shapes } = c.editor.getCurrentDrawingDataFromStack();
                expect(idsOf({ shapes })).toEqual(
                    idsOf({ shapes: stored.shapes })
                );
                items += ids.length;
            }
        expect(items).toBeGreaterThan(0);
    } finally {
        c.close();
    }
});
