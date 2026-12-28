/**
 * CT-72: a UFO's ordinary groups name glyphs. Renaming or deleting a glyph in
 * the editor has to follow in them, or the saved UFO lists glyphs it no longer
 * has.
 */
const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');

const KEY = 'norad.groups';

function fontData() {
    const station = (id, own) => ({
        name: { dflt: id },
        id,
        location: {},
        guides: [],
        metrics: {},
        kerning: {},
        ...(own && { format_specific: { [KEY]: own } })
    });
    return {
        upm: 1000,
        version: [1, 0],
        axes: [],
        cross_axis_mappings: [],
        instances: [],
        masters: [station('shared'), station('own', { caps: ['C', 'A'] })],
        glyphs: ['A', 'B', 'C'].map((name) => ({
            name,
            category: 'Base',
            exported: true,
            layers: ['shared', 'own'].map((id) => ({
                id: `${name}-${id}`,
                master: { type: 'DefaultForMaster', master: id },
                width: 600,
                shapes: [],
                anchors: []
            }))
        })),
        note: '',
        date: new Date('2020-01-01T00:00:00.000Z'),
        names: {},
        features: { classes: {}, prefixes: {}, features: [] },
        format_specific: { [KEY]: { caps: ['A', 'B'], one: ['A'] } }
    };
}

const groupsOf = (json) =>
    [json, ...json.masters].map((owner) => owner.format_specific?.[KEY]);

describe('ordinary UFO groups', () => {
    let engine;
    let font;

    beforeEach(() => {
        engine = new PatchSyncEngine();
        const data = fontData();
        engine.initFromJson(data);
        font = Font.fromData(data);
        window.patchSyncEngine = engine;
        window.changeBridge = engine;
        window.currentFontModel = font;
        window.fontManager = {
            currentFont: { fontModel: font, babelfontJson: data, dirty: false }
        };
    });

    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.changeBridge;
        delete window.currentFontModel;
        delete window.fontManager;
    });

    const live = () => groupsOf(JSON.parse(font.toJSONString()));
    const stored = () => groupsOf(engine.getFontJsonSnapshot());

    test('swapped names move in every group, and undo restores them', () => {
        const before = live();
        font.renameGlyphs(
            new Map([
                ['A', 'B'],
                ['B', 'A']
            ])
        );
        const expected = [
            { caps: ['B', 'A'], one: ['B'] },
            undefined,
            { caps: ['C', 'B'] }
        ];
        expect(live()).toEqual(expected);
        expect(stored()).toEqual(expected);

        expect(engine.undo()).toBeTruthy();
        expect(stored()).toEqual(before);
    });

    test('a deleted glyph leaves its groups, which stay even when empty', () => {
        font.deleteGlyphs(['A']);
        const expected = [{ caps: ['B'], one: [] }, undefined, { caps: ['C'] }];
        expect(live()).toEqual(expected);
        expect(stored()).toEqual(expected);
    });

    test('groups that don’t name the glyph are left alone', () => {
        const before = live();
        font.format_specific = { [KEY]: { caps: ['B'] } };
        font.renameGlyphs(new Map([['C', 'D']]));
        expect(live()[0]).toEqual({ caps: ['B'] });
        expect(live()[2]).toEqual({ caps: ['D', 'A'] });
        expect(before[1]).toBeUndefined();
    });
});
