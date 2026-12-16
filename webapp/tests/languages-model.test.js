const fs = require('node:fs');
const path = require('node:path');
const {
    LANGUAGES_PLUGIN_ID,
    LANGUAGES_TARGETS_SETTING,
    CCMP_PLUGIN_ID,
    COMPOSITION_OUTPUT_SETTING,
    PAIR_QUESTIONS,
    SHIPPED_SKILLS,
    computeLanguagesPlan,
    computeMissingLanguageChars,
    isPairQuestionRelevant,
    readBackLanguagesState,
    resolvePairedFigureSets
} = require('../js/skills/languages-model.ts');
const {
    parseFontFeatures,
    planFeatureAwareSuffixRenames
} = require('../js/skills/feature-code-reader.ts');

const catalog = JSON.parse(
    fs.readFileSync(
        path.resolve(__dirname, '../data/languages-catalog.json'),
        'utf8'
    )
);

function makeFont({
    glyphs = [],
    settings = {},
    italicAngle = 0,
    features = undefined,
    counterpunchManagesFeatures = undefined
} = {}) {
    return {
        names: { familyName: { dflt: 'TestFont' } },
        italicAngle,
        glyphs,
        features,
        counterpunchManagesFeatures,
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

    test('tnum alone leaves lining vs oldstyle unresolved until user confirms 0–9', () => {
        const digits = [
            'zero',
            'one',
            'two',
            'three',
            'four',
            'five',
            'six',
            'seven',
            'eight',
            'nine'
        ];
        const glyphs = [
            ...digits.map((d, i) => ({
                name: d,
                codepoints: [0x30 + i],
                drawings: [
                    {
                        width: 500 + i * 10,
                        paths: [{ nodes: [{ x: 0, y: 700 }] }]
                    }
                ]
            })),
            ...digits.map((d) => ({
                name: `${d}.tf`,
                codepoints: [],
                drawings: [
                    { width: 600, paths: [{ nodes: [{ x: 0, y: 700 }] }] }
                ]
            }))
        ];
        const font = makeFont({
            glyphs,
            features: {
                features: [
                    [
                        'tnum',
                        {
                            code: digits
                                .map((d) => `sub ${d} by ${d}.tf;`)
                                .join('\n')
                        }
                    ]
                ]
            },
            settings: {
                [`${LANGUAGES_PLUGIN_ID}:${LANGUAGES_TARGETS_SETTING}`]: {
                    level: 'letters',
                    targets: {
                        latin: ['eng_Latn'],
                        cyrillic: [],
                        greek: [],
                        arabic: []
                    }
                }
            }
        });

        const state = readBackLanguagesState(font, catalog);
        // Must NOT stamp Tabular lining as already in font before lining/oldstyle is confirmed!
        expect(state.onboard.figures).toBe(true);
        expect(state.lcg.sets.tf).toBe(false);
        expect(state.lcg.sets.tosf).toBe(false);

        // If user confirms default 0–9 is proportional oldstyle, paired `.tf` resolves to `tosf`
        // and plans a rename `.tf` -> `.tosf`.
        const pairedOsf = resolvePairedFigureSets(
            'osf',
            state.inspection.parsedFeatures.figures
        );
        expect(pairedOsf.tosf).toBe('.tf');
        state.lcg.def = 'osf';
        state.lcg.sets.tosf = true;
        delete state.onboard.figures;
        const plan = computeLanguagesPlan(state, catalog);
        expect(plan.renames.get('zero.tf')).toBe('zero.tosf');
        expect(plan.renames.get('nine.tf')).toBe('nine.tosf');
    });

    test('reads unconventional locl and feature suffixes and plans safe Convert to Counterpunch renames', () => {
        const font = makeFont({
            glyphs: [
                {
                    name: 'Eng',
                    codepoints: [0x014a],
                    drawings: [{ paths: [{ nodes: [{ x: 0, y: 0 }] }] }]
                },
                { name: 'Eng.sami', codepoints: [], drawings: [] },
                {
                    name: 'fourFarsi-ar',
                    codepoints: [0x06f4],
                    drawings: [{ paths: [{ nodes: [{ x: 0, y: 0 }] }] }]
                },
                { name: 'fourFarsi-ar.locl', codepoints: [], drawings: [] },
                { name: 'be-cy', codepoints: [0x0431], drawings: [] },
                { name: 'be-cy.loclSRBMKD', codepoints: [], drawings: [] },
                { name: 'zero', codepoints: [0x30], drawings: [] },
                { name: 'zero.tnum', codepoints: [], drawings: [] },
                { name: 'zero.posf', codepoints: [], drawings: [] },
                { name: 'zero.alt02', codepoints: [], drawings: [] },
                { name: 'zero.numerator', codepoints: [], drawings: [] },
                { name: 'zerosuperior', codepoints: [0x2070], drawings: [] },
                { name: 'a', codepoints: [0x61], drawings: [] },
                { name: 'a.smcp', codepoints: [], drawings: [] }
            ],
            features: {
                features: [
                    [
                        'locl',
                        {
                            code: [
                                'script latn;',
                                'language NSM;',
                                'sub Eng by Eng.sami;',
                                'script arab;',
                                'language URD;',
                                'sub fourFarsi-ar by fourFarsi-ar.locl;',
                                'script cyrl;',
                                'language SRB;',
                                'sub be-cy by be-cy.loclSRBMKD;',
                                'language MKD;',
                                'sub be-cy by be-cy.loclSRBMKD;'
                            ].join('\n')
                        }
                    ],
                    ['tnum', { code: 'sub zero by zero.tnum;' }],
                    ['onum', { code: 'sub zero by zero.posf;' }],
                    ['zero', { code: 'sub zero by zero.alt02;' }],
                    ['numr', { code: 'sub zero by zero.numerator;' }],
                    ['sups', { code: 'sub zero by zerosuperior;' }],
                    ['smcp', { code: 'sub a by a.smcp;' }]
                ]
            },
            counterpunchManagesFeatures: false,
            settings: {
                [`${LANGUAGES_PLUGIN_ID}:${LANGUAGES_TARGETS_SETTING}`]: {
                    level: 'letters',
                    targets: {
                        latin: ['eng_Latn'],
                        cyrillic: [],
                        greek: [],
                        arabic: ['urd_Arab']
                    }
                }
            }
        });

        const parsed = parseFontFeatures(font.features);
        expect(parsed.figures.resolvedByKey.lf).toBe('');
        expect(parsed.figures.resolvedByKey.tf).toBe('.tnum');
        expect(parsed.figures.resolvedByKey.osf).toBe('.posf');

        const state = readBackLanguagesState(font, catalog);
        expect(state.choices.eng.main).toBe('african');
        expect(state.choices.eng.alt).toBe(true);
        expect(state.choices.ar_num.main).toBe('persian');
        expect(state.choices.ar_num.alt).toBe(true);
        expect(state.lcg.def).toBe('lf');
        expect(state.lcg.sets.tf).toBe(true);
        expect(state.lcg.sets.osf).toBe(true);
        expect(state.lcg.zero).toBe(true);
        expect(state.lcg.fractions).toBe(true);
        expect(state.lcg.smallcaps).toBe(true);
        expect(state.inspection.needsConvertToCounterpunch).toBe(true);

        const glyphNames = new Set(font.glyphs.map((g) => g.name));
        const encoded = new Set(
            font.glyphs
                .filter((g) => g.codepoints.length > 0)
                .map((g) => g.name)
        );
        const renames = planFeatureAwareSuffixRenames(
            font.features,
            glyphNames,
            encoded
        );
        expect(renames.get('Eng.sami')).toBe('Eng.loclNSM');
        expect(renames.get('fourFarsi-ar.locl')).toBe('fourFarsi-ar.loclURD');
        expect(renames.get('zero.tnum')).toBe('zero.tf');
        expect(renames.get('zero.posf')).toBe('zero.osf');
        expect(renames.get('zero.alt02')).toBe('zero.zero');
        expect(renames.get('zero.numerator')).toBe('zero.numr');
        expect(renames.get('a.smcp')).toBe('a.sc');
        // Shared across SRB + MKD -> NOT blindly renamed.
        expect(renames.has('be-cy.loclSRBMKD')).toBe(false);
        // Encoded glyph -> NEVER renamed by feature suffix.
        expect(renames.has('zerosuperior')).toBe(false);
    });

    test('catalog includes essential Arabic marks/letters and has no case or NFD-mark gaps', () => {
        const byId = new Map();
        for (const sc of ['Arab', 'Latn', 'Cyrl', 'Grek']) {
            for (const l of catalog.langs[sc]) byId.set(l.id, l);
        }

        const arb = byId.get('arb_Arab');
        const arbAll = arb.base + ' ' + arb.m;
        for (const ch of [
            'آ',
            'أ',
            'ؤ',
            'إ',
            'ئ',
            'ى',
            '\u064b',
            '\u064c',
            '\u064d',
            '\u064e',
            '\u064f',
            '\u0650',
            '\u0651',
            '\u0652',
            '\u0653',
            '\u0654',
            '\u0655',
            '\u0670'
        ]) {
            expect(arbAll).toContain(ch);
        }

        expect(byId.get('urd_Arab').base).toContain('ے');
        expect(byId.get('pes_Arab').base).toContain('آ');
        expect(byId.get('ukr_Cyrl').base).toContain('\u02bc');
        expect(byId.get('uzn_Latn').base).toContain('\u02bb');
        expect(byId.get('fin_Latn').base).toContain('š');

        // Zero NFD combining-mark gaps across all 4 scripts.
        for (const sc of ['Arab', 'Latn', 'Cyrl', 'Grek']) {
            for (const l of catalog.langs[sc]) {
                const mSet = new Set(l.m.replace(/[\s\u25cc]/g, ''));
                for (const ch of l.base.replace(/\s+/g, '')) {
                    const nfd = ch.normalize('NFD');
                    for (const mark of nfd.slice(1)) {
                        if (/\p{M}/u.test(mark)) {
                            expect(mSet.has(mark)).toBe(true);
                        }
                    }
                }
            }
        }
    });

    test('only shows regional letter-shape questions relevant to selected languages or existing glyphs', () => {
        const font = makeFont({
            glyphs: [
                { name: '.notdef', codepoints: [], drawings: [] },
                { name: 'space', codepoints: [0x20], drawings: [] }
            ]
        });
        const state = readBackLanguagesState(font, catalog);
        expect(state.level).toBe('everyday');

        state.picks.latin = ['eng_Latn'];
        for (const q of PAIR_QUESTIONS.latin) {
            expect(isPairQuestionRelevant(state, 'latin', q, catalog)).toBe(
                false
            );
        }

        // Adding Northern Sami brings in Capital Eng (Ŋ) only.
        state.picks.latin = ['eng_Latn', 'sme_Latn'];
        expect(
            isPairQuestionRelevant(
                state,
                'latin',
                PAIR_QUESTIONS.latin.find((q) => q.id === 'eng'),
                catalog
            )
        ).toBe(true);
        expect(
            isPairQuestionRelevant(
                state,
                'latin',
                PAIR_QUESTIONS.latin.find((q) => q.id === 'ogonek'),
                catalog
            )
        ).toBe(false);

        // Arabic alone does not need Persian/Urdu 4/6/7; Urdu does.
        state.picks.arabic = ['arb_Arab'];
        expect(
            isPairQuestionRelevant(
                state,
                'arabic',
                PAIR_QUESTIONS.arabic[0],
                catalog
            )
        ).toBe(false);
        state.picks.arabic = ['arb_Arab', 'urd_Arab'];
        expect(
            isPairQuestionRelevant(
                state,
                'arabic',
                PAIR_QUESTIONS.arabic[0],
                catalog
            )
        ).toBe(true);

        // Deduplicated counters: English + Arabic at everyday level must not double-count shared punctuation/digits
        // or multiply Arabic punctuation/digits as joining forms.
        state.picks.latin = ['eng_Latn'];
        state.picks.arabic = ['arb_Arab'];
        const plan = computeLanguagesPlan(state, catalog);
        expect(plan.drawCount).toBeLessThanOrEqual(
            plan.newCodepointCount + plan.newExtraGlyphCount
        );
        expect(plan.builtCount).toBeLessThan(120);
    });
});
