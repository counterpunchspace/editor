import * as Y from 'yjs';
import {
    patchSourceEdges,
    readFontDepsIndex
} from '../js/filesystem-plugins/cloud-font-deps';

/**
 * A glyph without a revision (written by Python or an older version) has its
 * dependency row checked again whenever its document loads. An unchanged row
 * must not be written, or every load sends font-deps for nothing.
 */
describe('font-deps rows', () => {
    let doc;
    let updates;
    const patch = (id, edges, revision) =>
        doc.transact(() =>
            patchSourceEdges(doc.getMap('deps'), id, edges, revision)
        );

    beforeEach(() => {
        doc = new Y.Doc();
        patch('i', { idotless: 'component' }, '0');
        patch('idotless', {}, '0');
        updates = 0;
        doc.on('update', () => (updates += 1));
    });
    afterEach(() => doc.destroy());

    test('an unchanged row writes nothing', () => {
        patch('i', { idotless: 'component' }, '0');
        patch('idotless', {}, '0');
        expect(updates).toBe(0);
    });

    test('changed edges and a new revision are written', () => {
        patch('i', { dotlessi: 'component' }, '0');
        patch('idotless', {}, 'r1');
        expect(updates).toBe(2);
        patch('i', {}, '0');
        expect(updates).toBe(3);
        expect(readFontDepsIndex(doc.getMap('deps'))).toEqual({
            edges: {},
            sourceRevision: { i: '0', idotless: 'r1' }
        });
    });
});
