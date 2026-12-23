const { Font } = require('../js/babelfont-model');

function makeCompositeFont() {
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'AutoAlignTest' },
        axes: [],
        masters: [{ id: 'M1', name: 'Regular', location: {} }],
        glyphs: [
            {
                name: 'A',
                id: 'id-A',
                category: 'Base',
                codepoints: [65],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                name: 'Aacute',
                id: 'id-Aacute',
                category: 'Base',
                codepoints: [193],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [
                            {
                                reference: 'A',
                                transform: {
                                    translation: [10, 20],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                }
                            }
                        ],
                        anchors: []
                    }
                ]
            }
        ]
    });
}

describe('PM-5 & PM-6: automaticAlignment component transform guards', () => {
    test('PM-5: translation guard error names the parent glyph instead of “parent”', () => {
        const font = makeCompositeFont();
        const drawing = font.findGlyph('Aacute').drawings[0];
        const comp = drawing.shapes[0].asComponent();
        comp.automaticAlignment = true;
        expect(comp.automaticAlignment).toBe(true);

        // Setter guard (line 5743)
        expect(() => {
            comp.transform = {
                translation: [50, 20],
                scale: [1, 1],
                rotation: 0,
                skew: [0, 0]
            };
        }).toThrow(/in “Aacute”/);

        // Proxy property guard (line 5691)
        expect(() => {
            comp.transform.translation = [50, 20];
        }).toThrow(/in “Aacute”/);

        // Proxy array element guard (line 5691)
        expect(() => {
            comp.transform.translation[0] = 50;
        }).toThrow(/in “Aacute”/);
    });

    test('PM-6: _setTransformInternal allows pivot-shifted scale transform on auto-aligned component', () => {
        const font = makeCompositeFont();
        const drawing = font.findGlyph('Aacute').drawings[0];
        const comp = drawing.shapes[0].asComponent();
        comp.automaticAlignment = true;
        expect(comp.automaticAlignment).toBe(true);

        const scaled = {
            translation: [120, -40],
            scale: [1.5, 1.5],
            rotation: 0,
            skew: [0, 0]
        };
        expect(() => comp._setTransformInternal(scaled)).not.toThrow();
        expect(comp.transform.scale).toEqual([1.5, 1.5]);
        expect(comp.transform.translation).toEqual([120, -40]);
    });
});
