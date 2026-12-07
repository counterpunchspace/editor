const {
    planCounterpunchGlyphRenames,
    planGlyphRenamesForFont
} = require('../js/counterpunch-glyph-renames.ts');
const {
    assertGlyphRenamePreflight
} = require('../js/rename-glyphs-preflight.ts');
const { glyphDataIndex } = require('../js/glyph-data.ts');
const { skillManager } = require('../js/skills/skill-manager.ts');

const NAMES = {
    0x0628: 'beh-ar',
    0x064b: 'fathaTanween-ar',
    0x064d: 'kasraTanween-ar',
    0x0651: 'shadda-ar'
};
const nameFor = (codepoint) => NAMES[codepoint];
const glyph = (name, codepoints) => ({
    name,
    codepoints,
    components: []
});

describe('planCounterpunchGlyphRenames', () => {
    test('renames encoded glyphs and follows suffixed variants', () => {
        const plan = planCounterpunchGlyphRenames(
            [glyph('uni0628', [0x0628]), glyph('uni0628.init', undefined)],
            nameFor
        );
        expect(Object.fromEntries(plan.renames)).toEqual({
            'uni0628': 'beh-ar',
            'uni0628.init': 'beh-ar.init'
        });
    });

    test('maps ligature tokens when parts are renamed', () => {
        const plan = planCounterpunchGlyphRenames(
            [
                glyph('shadda', [0x0651]),
                glyph('uni064D', [0x064d]),
                glyph('shadda_uni064D-ar', undefined)
            ],
            nameFor
        );
        expect(plan.renames.get('shadda_uni064D-ar')).toBe(
            'shadda_kasraTanween-ar'
        );
    });

    test('skips renames whose target exists', () => {
        const plan = planCounterpunchGlyphRenames(
            [glyph('uni0628', [0x0628]), glyph('beh-ar', undefined)],
            nameFor
        );
        expect(plan.renames.size).toBe(0);
        expect(plan.skipped[0]).toMatchObject({
            name: 'uni0628',
            target: 'beh-ar'
        });
    });

    test('applies skill suggestions', () => {
        const plan = planCounterpunchGlyphRenames(
            [
                glyph('fathatan-ar', undefined),
                glyph('fathatan-ar.alt', undefined)
            ],
            nameFor,
            new Map([['fathatan-ar', 'fathaTanween-ar']])
        );
        expect(plan.renames.get('fathatan-ar.alt')).toBe('fathaTanween-ar.alt');
    });

    test('prunes chained renames to a fixed point when a downstream target is skipped', () => {
        const latinNames = {
            0x0041: 'A',
            0x00c1: 'Aacute'
        };
        const glyphs = [
            glyph('uni0041', [0x0041]),
            glyph('A', [0x00c1]),
            glyph('Aacute', undefined)
        ];
        const existing = glyphs.map((item) => item.name);

        const plan = planCounterpunchGlyphRenames(
            glyphs,
            (cp) => latinNames[cp]
        );

        expect(() =>
            assertGlyphRenamePreflight(plan.renames, existing)
        ).not.toThrow();
        expect(plan.renames.size).toBe(0);
        expect(plan.skipped).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    name: 'A',
                    target: 'Aacute',
                    reason: 'already exists'
                }),
                expect.objectContaining({
                    name: 'uni0041',
                    target: 'A',
                    reason: 'already exists'
                })
            ])
        );
    });

    test('checks collisions against non-resident existingNames on sparse fonts', () => {
        const plan = planCounterpunchGlyphRenames(
            [glyph('uni0628', [0x0628])],
            nameFor,
            new Map(),
            ['uni0628', 'beh-ar']
        );

        expect(plan.renames.size).toBe(0);
        expect(plan.skipped).toEqual([
            {
                name: 'uni0628',
                target: 'beh-ar',
                reason: 'already exists'
            }
        ]);
    });

    test('planGlyphRenamesForFont uses _allKnownGlyphNames so evicted glyphs block colliding renames', async () => {
        const readySpy = jest
            .spyOn(glyphDataIndex, 'ensureReady')
            .mockResolvedValue(undefined);
        const lookupSpy = jest
            .spyOn(glyphDataIndex, 'getGlyphDataForUnicode')
            .mockImplementation(([cp]) =>
                cp === 0x0628 ? { glyph_name: 'beh-ar' } : undefined
            );
        const skillSpy = jest
            .spyOn(skillManager, 'renameSuggestions')
            .mockResolvedValue({});
        try {
            const sparseFont = {
                glyphs: [
                    { name: 'uni0628', codepoints: [0x0628], drawings: [] }
                ],
                _allKnownGlyphNames: () => new Set(['uni0628', 'beh-ar'])
            };

            const plan = await planGlyphRenamesForFont(sparseFont);

            expect(plan.renames.size).toBe(0);
            expect(plan.skipped).toEqual([
                {
                    name: 'uni0628',
                    target: 'beh-ar',
                    reason: 'already exists'
                }
            ]);
        } finally {
            readySpy.mockRestore();
            lookupSpy.mockRestore();
            skillSpy.mockRestore();
        }
    });
});
