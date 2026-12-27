/**
 * PM-C8: every committed edit asks for the missing-language report again. An
 * outline edit must reuse the last one instead of scanning the font and the
 * whole catalog, and everything the report depends on must end the reuse.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { getRustDocBackend, getRustDocHandle } = require('../js/rust-doc-store');
const {
    LANGUAGES_HINTS_SETTING,
    LANGUAGES_PLUGIN_ID,
    LANGUAGES_TARGETS_SETTING,
    computeMissingLanguageChars,
    coversLanguage,
    languageChars,
    levelTokens,
    missingCharsForLanguage
} = require('../js/skills/languages-model');

const catalog = JSON.parse(
    fs.readFileSync(
        path.resolve(__dirname, '../data/languages-catalog.json'),
        'utf8'
    )
);

const TARGETS = {
    level: 'letters',
    targets: { latin: ['deu_Latn'], cyrillic: [], greek: [], arabic: [] }
};
const SQUARE = {
    closed: true,
    nodes: [
        [0, 0],
        [100, 0],
        [100, 100]
    ].map(([x, y]) => ({ x, y, nodetype: 'Line', smooth: false }))
};

function glyph(name, codepoints, shapes = [SQUARE]) {
    return {
        name,
        category: 'Base',
        codepoints,
        exported: true,
        layers: [
            {
                id: 'm1',
                width: 500,
                master: { type: 'DefaultForMaster', master: 'm1' },
                shapes: JSON.parse(JSON.stringify(shapes)),
                anchors: [],
                guides: []
            }
        ]
    };
}

function fontJson(extra = {}) {
    return {
        upm: 1000,
        version: [1, 0],
        date: '2026-01-01T00:00:00Z',
        names: { family_name: { dflt: 'Languages' } },
        axes: [],
        instances: [],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                kerning: {},
                guides: []
            }
        ],
        glyphs: [
            glyph('A', [65]),
            glyph('a', [97]),
            glyph('zero', [48], []),
            glyph('spare', [])
        ],
        features: { classes: {}, prefixes: {}, features: [] },
        ...extra
    };
}

/** The same font without its document handle is always scanned in full. */
function scan(font) {
    return computeMissingLanguageChars(
        Object.create(font, { docHandle: { value: undefined } }),
        catalog
    );
}

const report = (font) => computeMissingLanguageChars(font, catalog);

describe('PM-C8 missing-language report reuse', () => {
    let engine;
    let font;
    const saved = {};

    beforeEach(() => {
        for (const key of [
            'patchSyncEngine',
            'currentFontModel',
            'fontManager'
        ]) {
            saved[key] = window[key];
        }
        engine = new PatchSyncEngine('pmc8-main');
        engine.initFromJson(fontJson());
        font = new Font(getRustDocHandle(engine.getDocView()));
        window.patchSyncEngine = engine;
        window.currentFontModel = font;
        window.fontManager = {
            currentFont: { fontModel: font, markDirty: () => {} }
        };
        font.setPluginSetting(
            LANGUAGES_PLUGIN_ID,
            LANGUAGES_TARGETS_SETTING,
            TARGETS
        );
    });

    afterEach(() => {
        engine.destroy();
        Object.assign(window, saved);
    });

    /** The change shows in the report, which equals a full scan. */
    function expectFollows(change) {
        const before = report(font);
        expect(report(font)).toBe(before);
        change();
        const after = report(font);
        expect(report(font)).toBe(after);
        expect(after).not.toEqual(before);
        expect(after).toEqual(scan(font));
        return after;
    }

    test('outline, width and anchor edits reuse the last report', () => {
        const first = report(font);
        expect(first.totalChars).toBeGreaterThan(0);
        const drawing = font.findGlyph('A').drawings[0];
        drawing.width = 612;
        expect(report(font)).toBe(first);
        drawing.paths[0].nodes[0].x = 7;
        expect(report(font)).toBe(first);
        drawing.addAnchor(10, 20, 'top');
        expect(report(font)).toBe(first);
        expect(first).toEqual(scan(font));
    });

    test('unicode edits', () => {
        expectFollows(() => {
            font.findGlyph('spare').codepoints = [66];
        });
        expectFollows(() => {
            font.findGlyph('A').codepoints = [];
        });
    });

    test('a write straight into the document, as Python and Rust make', () => {
        expectFollows(() => {
            getRustDocBackend().doc_set_path_json(
                font.docHandle,
                JSON.stringify(['glyphs', 3, 'codepoints']),
                '[66]'
            );
        });
    });

    test('adding, renaming and deleting glyphs', () => {
        expectFollows(() => {
            font.addGlyph('B').codepoints = [66];
        });
        // Renaming a drawn glyph to “zero” raises the numbers question.
        font.removeGlyph('zero');
        expectFollows(() => {
            font.renameGlyphs(new Map([['spare', 'zero']]));
        });
        expectFollows(() => {
            font.removeGlyph('B');
        });
    });

    test('drawing a glyph that a setup question asks about', () => {
        const after = expectFollows(() => {
            getRustDocBackend().doc_set_path_json(
                font.docHandle,
                JSON.stringify(['glyphs', 2, 'layers', 0, 'shapes']),
                JSON.stringify([SQUARE])
            );
        });
        expect(after.setupCount).toBe(1);
    });

    test('language settings and features', () => {
        expectFollows(() => {
            font.setPluginSetting(
                LANGUAGES_PLUGIN_ID,
                LANGUAGES_TARGETS_SETTING,
                { ...TARGETS, level: 'complete' }
            );
        });
        getRustDocBackend().doc_set_path_json(
            font.docHandle,
            JSON.stringify(['glyphs', 2, 'layers', 0, 'shapes']),
            JSON.stringify([SQUARE])
        );
        expectFollows(() => {
            font.setPluginSetting(
                LANGUAGES_PLUGIN_ID,
                LANGUAGES_HINTS_SETTING,
                { zero: 'lf' }
            );
        });
        font.setPluginSetting(
            LANGUAGES_PLUGIN_ID,
            LANGUAGES_HINTS_SETTING,
            null
        );
        font.addGlyph('zero.x');
        font.addGlyph('zero.y');
        expectFollows(() => {
            font.features = {
                classes: {},
                prefixes: {},
                features: [
                    ['lnum', { code: 'sub zero.x by zero;' }],
                    ['pnum', { code: 'sub zero.y by zero;' }]
                ]
            };
        });
    });

    test('undo, redo and a collaborator’s edit', () => {
        const peer = new PatchSyncEngine('pmc8-peer');
        peer.setFontJson(fontJson());
        peer.applyDocumentSetState(engine.encodeDocumentSet());
        expectFollows(() => {
            font.findGlyph('spare').codepoints = [66];
        });
        expect(engine.canUndo('spare')).toBe(true);
        expectFollows(() => engine.undo('spare'));
        expectFollows(() => engine.redo('spare'));

        peer.applyDocumentSetState(engine.encodeDocumentSet());
        const packets = [];
        peer.onLocalUpdate((update, message, entries, documentId) =>
            packets.push({ update, message, entries, documentId })
        );
        peer.beginTransaction('Unicode', null, {
            compileChangeSource: 'model-edit',
            compileEditType: null
        });
        peer.recordChange(['glyphs', 'spare'], 'codepoints', [66], [67]);
        peer.endTransaction();
        expect(packets.length).toBeGreaterThan(0);
        expectFollows(() => {
            for (const p of packets) {
                engine.applyRemoteUpdate(
                    p.update,
                    p.entries,
                    p.message ? [p.message] : undefined,
                    p.documentId
                );
            }
        });
        expect(font.findGlyph('spare').codepoints).toEqual([67]);
        peer.destroy();
    });

    test('switching fonts never shows the other font’s report', () => {
        // Same glyphs and same revisions: only the saved language differs.
        const open = (language) => {
            const opened = new Font(fontJson());
            opened.setPluginSetting(
                LANGUAGES_PLUGIN_ID,
                LANGUAGES_TARGETS_SETTING,
                {
                    ...TARGETS,
                    targets: { ...TARGETS.targets, latin: [language] }
                }
            );
            return opened;
        };
        const german = open('deu_Latn');
        const french = open('fra_Latn');
        const germanReport = report(german);
        const frenchReport = report(french);
        expect(frenchReport).not.toEqual(germanReport);
        expect(report(german)).toEqual(germanReport);
        expect(report(french)).toEqual(scan(french));
    });

    test('unloaded glyphs of a sharded font count, and follow the live catalog', () => {
        window.patchSyncEngine = undefined;
        const entry = (name, codepoints) => ({ name, codepoints });
        const sparse = new Font(
            fontJson({
                glyphOrder: ['A', 'B', 'C'],
                glyphs: [glyph('A', [65])],
                glyphCatalog: { b: entry('B', [66]), c: entry('C', [67]) }
            })
        );
        sparse.setPluginSetting(
            LANGUAGES_PLUGIN_ID,
            LANGUAGES_TARGETS_SETTING,
            TARGETS
        );
        window.currentFontModel = sparse;
        font = sparse;
        const first = report(sparse);
        expect(first.allMissingCodepoints).not.toContain(66);
        expectFollows(() => {
            getRustDocBackend().doc_set_path_json(
                sparse.docHandle,
                JSON.stringify(['glyphCatalog', 'b', 'codepoints']),
                '[]'
            );
        });

        // The room's catalog names C later than the document does, without a
        // write to the document: the report made before is not kept.
        const live = ['A', 'B'];
        window.patchSyncEngine = { listLiveCatalogGlyphNames: () => live };
        getRustDocBackend().doc_set_path_json(
            sparse.docHandle,
            JSON.stringify(['note']),
            '"touch"'
        );
        expect(report(sparse).allMissingCodepoints).toContain(67);
        live.push('C');
        expect(report(sparse).allMissingCodepoints).not.toContain(67);
    });

    test('the tokenized catalog gives every language the characters of its tokens', () => {
        const fontChars = new Set('ABCDEabcdeäöüßабвгд');
        for (const lang of Object.values(catalog.langs).flat()) {
            for (const level of ['letters', 'everyday', 'complete']) {
                const chars = [
                    ...new Set(
                        levelTokens(lang, level, catalog)
                            .join('')
                            .replace(/[{}]/g, '')
                    )
                ];
                const missing = chars.filter((ch) => !fontChars.has(ch));
                expect(languageChars(lang, level, catalog)).toEqual(chars);
                expect(
                    missingCharsForLanguage(lang, fontChars, level, catalog)
                ).toEqual(missing);
                expect(coversLanguage(lang, fontChars, level, catalog)).toBe(
                    missing.length === 0
                );
            }
        }
    });
});
