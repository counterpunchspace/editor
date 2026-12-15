const fs = require('node:fs');
const path = require('node:path');
const {
    LANGUAGES_PLUGIN_ID,
    LANGUAGES_TARGETS_SETTING,
    CCMP_PLUGIN_ID,
    COMPOSITION_OUTPUT_SETTING,
    SHIPPED_SKILLS,
    computeLanguagesPlan,
    computeMissingLanguageChars,
    readBackLanguagesState
} = require('../js/skills/languages-model.ts');

const catalog = JSON.parse(
    fs.readFileSync(
        path.resolve(__dirname, '../data/languages-catalog.json'),
        'utf8'
    )
);

function makeFont({ glyphs = [], settings = {}, italicAngle = 0 } = {}) {
    return {
        names: { familyName: { dflt: 'TestFont' } },
        italicAngle,
        glyphs,
        getPluginSetting(pluginId, settingId) {
            return settings[`${pluginId}:${settingId}`];
        }
    };
}

describe('languages model', () => {
    test('ships only Latin, Cyrillic, Greek, and Arabic skills', () => {
        expect(SHIPPED_SKILLS.map((s) => s.k)).toEqual([
            'latin',
            'cyrillic',
            'greek',
            'arabic'
        ]);
    });

    test('detects missing characters for saved target languages', () => {
        const letters =
            'ABCDEFGHIJKLMNOPQRSTUVWXYZÆŒabcdefghijklmnopqrstuvwxyzæœ\u0300\u0301\u0302\u0303\u0308\u0327';
        const glyphs = [...letters].map((ch) => ({
            name: ch,
            codepoints: [ch.codePointAt(0)],
            drawings: [{ paths: [{ nodes: [{ x: 0, y: 0 }] }] }]
        }));
        const font = makeFont({
            glyphs,
            settings: {
                [`${LANGUAGES_PLUGIN_ID}:${LANGUAGES_TARGETS_SETTING}`]: {
                    level: 'letters',
                    targets: {
                        latin: ['eng_Latn', 'deu_Latn'],
                        cyrillic: [],
                        greek: [],
                        arabic: []
                    }
                }
            }
        });

        const report = computeMissingLanguageChars(font, catalog);
        expect(report.totalLanguages).toBe(1);
        expect(report.bySkill.latin).toHaveLength(1);
        expect(report.bySkill.latin[0].lang.id).toBe('deu_Latn');
        expect(report.bySkill.latin[0].missingChars).toEqual(
            expect.arrayContaining(['ä', 'ö', 'ü', 'ß'])
        );
        expect(report.totalChars).toBeGreaterThanOrEqual(4);
        expect(report.needsAttention).toBe(true);
    });

    test('flags needsAttention when font has unresolved setup items', () => {
        const letters =
            'ABCDEFGHIJKLMNOPQRSTUVWXYZÆŒabcdefghijklmnopqrstuvwxyzæœ\u0300\u0301\u0302\u0303\u0308\u0327';
        const glyphs = [
            ...[...letters].map((ch) => ({
                name: ch,
                codepoints: [ch.codePointAt(0)],
                drawings: [{ paths: [{ nodes: [{ x: 0, y: 0 }] }] }]
            })),
            {
                name: 'Eng',
                codepoints: [0x014a],
                drawings: [{ paths: [{ nodes: [{ x: 0, y: 0 }] }] }]
            }
        ];
        const font = makeFont({ glyphs });
        const report = computeMissingLanguageChars(font, catalog);
        expect(report.totalChars).toBe(0);
        expect(report.setupCount).toBeGreaterThanOrEqual(2);
        expect(report.needsAttention).toBe(true);
    });

    test('reads back shape choices, extras, and composition output from font', () => {
        const font = makeFont({
            glyphs: [
                {
                    name: 'Eng',
                    codepoints: [0x014a],
                    drawings: [{ paths: [{ nodes: [{ x: 0, y: 0 }] }] }]
                },
                { name: 'Eng.loclEWE', codepoints: [], drawings: [] },
                { name: 'zero', codepoints: [0x30], drawings: [] },
                { name: 'zero.osf', codepoints: [], drawings: [] },
                { name: 'zero.zero', codepoints: [], drawings: [] },
                { name: 'hyphen.case', codepoints: [], drawings: [] }
            ],
            settings: {
                [`${LANGUAGES_PLUGIN_ID}:${LANGUAGES_TARGETS_SETTING}`]: {
                    level: 'letters',
                    targets: {
                        latin: ['eng_Latn'],
                        cyrillic: [],
                        greek: [],
                        arabic: []
                    }
                },
                [`${CCMP_PLUGIN_ID}:${COMPOSITION_OUTPUT_SETTING}`]:
                    'materialized'
            }
        });

        const state = readBackLanguagesState(font, catalog);
        expect(state.compositionOutput).toBe('materialized');
        expect(state.choices.eng.main).toBe('sami');
        expect(state.choices.eng.alt).toBe(true);
        expect(state.lcg.sets.osf).toBe(true);
        expect(state.lcg.zero).toBe(true);
        expect(state.lcg.caps).toBe(true);

        const plan = computeLanguagesPlan(state, catalog);
        expect(plan.features).toEqual(
            expect.arrayContaining(['locl', 'onum', 'zero', 'case'])
        );
        expect(plan.pickedCount).toBe(1);
    });
});
