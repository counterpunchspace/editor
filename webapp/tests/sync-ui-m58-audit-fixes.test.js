/**
 * @jest-environment jsdom
 *
 * Cycle 58 Sync, Model & UI Audit Fixes:
 *  - SY-1: Sparse cloud glyph overview preserves unhydrated catalog tiles on
 *          glyph add/delete/rename/paste via listOverviewGlyphRecords, and
 *          appends newly added hydrated glyphs not yet in owned.glyphCatalog.
 *  - SY-2: Chained explicit glyph tokens (/a.ss01/b.ss01) stay intact in
 *          FontManager.deriveSubsetGlyphsFromText, and unhydrated sparse
 *          catalog tokens resolve via _hasKnownGlyphName in FontManager and
 *          TextRunEditor.
 *  - SY-3: Font.addGlyph rejects duplicate names (resident or unhydrated sparse
 *          catalog) with typographic quotes, and both addGlyph & duplicateGlyph
 *          roll back model state when recordAdd throws.
 *  - SY-4: Clipboard paste rolls back partial model mutations on error/throw
 *          and uses _hasKnownGlyphName for component glyphExists; overview
 *          inline rename preflight uses _allKnownGlyphNames().
 *  - SY-5: Convert to Counterpunch awaits hydrateAllLocalGlyphs() (when local
 *          sparse) and featureGeneratorEngine.ensureReady() before opening the
 *          Yjs transaction.
 *  - SY-6: Read-only Python revert invalidates Font reverse-component and
 *          metrics-key caches via invalidateReverseComponentIndex().
 */

const { freshState } = require('./helpers/document-state');
const fs = require('fs');
const path = require('path');
const { Font } = require('../js/babelfont-model');
const {
    listOverviewGlyphRecords
} = require('../js/filesystem-plugins/cloud-glyph-catalog');
const fontManager = require('../js/font-manager').default;
const { TextRunEditor } = require('../js/glyph-canvas/textrun');
const { applyPasteGlyphsDocument } = require('../js/clipboard');
const {
    commitPythonExecutionSyntheticChanges
} = require('../js/python-post-execution');

function makeSparseCloudBabelfontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
        glyphOrder: ['a', 'b', 'c', 'a.ss01', 'b.ss01'],
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'l-a',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'b',
                codepoints: [98],
                layers: [
                    {
                        id: 'l-b',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ],
        glyphCatalog: {
            'g-a': { glyphId: 'g-a', name: 'a', codepoints: [97] },
            'g-b': { glyphId: 'g-b', name: 'b', codepoints: [98] },
            'g-c': { glyphId: 'g-c', name: 'c', codepoints: [99] },
            'g-ass01': {
                glyphId: 'g-ass01',
                name: 'a.ss01',
                codepoints: []
            },
            'g-bss01': {
                glyphId: 'g-bss01',
                name: 'b.ss01',
                codepoints: []
            }
        },
        codepointIndex: {
            97: ['g-a'],
            98: ['g-b'],
            99: ['g-c']
        }
    };
}

function installSparseBridgeStub(catalogNames) {
    window.patchSyncEngine = {
        getCatalogGlyphNames: () => [...catalogNames],
        recordAdd: jest.fn(),
        recordChange: jest.fn(),
        recordRemove: jest.fn(),
        beginTransaction: jest.fn(),
        endTransaction: jest.fn()
    };
}

afterEach(() => {
    delete window.patchSyncEngine;
    delete window.currentFontModel;
    delete window.fontManager;
    delete window.cloudPlugin;
    delete window.glyphOverviewInstance;
    jest.restoreAllMocks();
});

describe('SY-1: Sparse cloud overview preserves unhydrated catalog tiles', () => {
    test('listOverviewGlyphRecords keeps unhydrated catalog entries and appends newly added hydrated glyphs', () => {
        const fontJson = makeSparseCloudBabelfontData();
        const hydratedGlyphs = [
            { name: 'a', codepoints: [97] },
            { name: 'b', codepoints: [98] },
            // Newly added locally before deferred catalog projection stamps glyphCatalog
            { name: 'a.001', codepoints: [] }
        ];

        const records = listOverviewGlyphRecords({ fontJson, hydratedGlyphs });
        expect(records.map((r) => r.name)).toEqual([
            'a',
            'b',
            'c',
            'a.ss01',
            'b.ss01',
            'a.001'
        ]);
        expect(records.find((r) => r.name === 'c').hydrated).toBe(false);
        expect(records.find((r) => r.name === 'a.001').hydrated).toBe(true);
    });

    test('change-bridge-init and glyph-canvas build syncGlyphs payloads from listOverviewGlyphRecords', () => {
        const bridgeInitSrc = fs.readFileSync(
            path.join(__dirname, '../js/change-bridge-init.ts'),
            'utf8'
        );
        const glyphCanvasSrc = fs.readFileSync(
            path.join(__dirname, '../js/glyph-canvas.ts'),
            'utf8'
        );

        const refreshMatch = bridgeInitSrc.match(
            /async function refreshGlyphOverviewFromCommittedEntries[\s\S]*?^}/m
        );
        expect(refreshMatch).not.toBeNull();
        expect(refreshMatch[0]).toContain('listOverviewGlyphRecords(');
        expect(refreshMatch[0]).not.toContain(
            '(window.currentFontModel?.glyphs || []).map'
        );

        const pasteMatch = glyphCanvasSrc.match(
            /private pasteWholeGlyphsDocument[\s\S]*?console\.log\(describePasteResult\(result\)\);/
        );
        expect(pasteMatch).not.toBeNull();
        expect(pasteMatch[0]).toContain('listOverviewGlyphRecords(');
        expect(pasteMatch[0]).not.toContain('fontModel.glyphs.map(');
    });
});

describe('SY-2: Chained explicit glyph tokens & unhydrated sparse catalog tokens', () => {
    test('FontManager.deriveSubsetGlyphsFromText preserves chained /a.ss01/b.ss01 and unhydrated sparse tokens', () => {
        const fontJson = makeSparseCloudBabelfontData();
        installSparseBridgeStub(['a', 'b', 'c', 'a.ss01', 'b.ss01']);
        const fontModel = Font.fromData(fontJson);

        const manager = Object.create(Object.getPrototypeOf(fontManager));
        Object.defineProperty(manager, 'currentFont', {
            value: {
                documentState: freshState(),
                fontModel,
                babelfontData: fontJson
            },
            configurable: true
        });
        manager.isLocalSparseFont = () => true;

        const subset = manager.deriveSubsetGlyphsFromText('/a.ss01/b.ss01');
        expect(subset).toContain('a.ss01');
        expect(subset).toContain('b.ss01');
        expect(subset).not.toContain('b');
    });

    test('TextRunEditor parses and preserves explicit tokens for unhydrated sparse catalog glyphs', () => {
        const fontJson = makeSparseCloudBabelfontData();
        installSparseBridgeStub(['a', 'b', 'c', 'a.ss01', 'b.ss01']);
        const fontModel = Font.fromData(fontJson);
        window.currentFontModel = fontModel;
        // Confirm a.ss01 and b.ss01 are not resident in fontModel.glyphs
        expect(fontModel.findGlyph('a.ss01')).toBeUndefined();
        expect(fontModel.findGlyph('b.ss01')).toBeUndefined();

        const editor = Object.create(TextRunEditor.prototype);
        editor.textBuffer = '/a.ss01/b.ss01';
        editor.displayTextBuffer = '/a.ss01/b.ss01';
        editor.explicitGlyphTokens = [];
        editor.isEscapedDisplaySlashAt = () => false;
        editor.mapDisplayStartToRaw = (i) => i;
        editor.mapDisplayEndToRaw = (i) => i + 1;
        editor.isWhitespaceCharacter = (ch) => /\s/.test(ch);

        const tokens = editor.parseExplicitGlyphTokens();
        expect(tokens.map((t) => t.name)).toEqual(['a.ss01', 'b.ss01']);

        editor.textBuffer = '/a.ss01x';
        expect(
            editor.shouldPreserveAppendedTokenBoundary(
                { name: 'a.ss01', start: 0, end: 7 },
                fontModel
            )
        ).toBe(true);
    });
});

describe('SY-3: Font.addGlyph duplicate guard & addGlyph/duplicateGlyph rollback on throw', () => {
    test('Font.addGlyph throws on resident and unhydrated sparse-catalog duplicates without mutating font.glyphs', () => {
        const fontJson = makeSparseCloudBabelfontData();
        installSparseBridgeStub(['a', 'b', 'c', 'a.ss01', 'b.ss01']);
        const font = Font.fromData(fontJson);

        expect(() => font.addGlyph('a')).toThrow(
            'Glyph “a” already exists in the font'
        );
        expect(() => font.addGlyph('c')).toThrow(
            'Glyph “c” already exists in the font'
        );
        expect(font.glyphs.map((g) => g.name)).toEqual(['a', 'b']);
    });

    test('Font.addGlyph and Font.duplicateGlyph roll back model state if bridge.recordAdd throws', () => {
        const fontJson = makeSparseCloudBabelfontData();
        const font = Font.fromData(fontJson);
        window.patchSyncEngine = {
            getCatalogGlyphNames: () => ['a', 'b'],
            recordAdd: jest.fn(() => {
                throw new Error('Read-only font');
            }),
            recordChange: jest.fn(),
            recordRemove: jest.fn()
        };

        expect(() => font.addGlyph('newGlyph')).toThrow('Read-only font');
        expect(font.glyphs.map((g) => g.name)).toEqual(['a', 'b']);
        expect(font.findGlyph('newGlyph')).toBeUndefined();

        const glyphA = font.findGlyph('a');
        expect(() => font.duplicateGlyph(glyphA, 'a.dup')).toThrow(
            'Read-only font'
        );
        expect(font.glyphs.map((g) => g.name)).toEqual(['a', 'b']);
        expect(font.findGlyph('a.dup')).toBeUndefined();
    });
});

describe('SY-4: Clipboard paste rollback & sparse catalog awareness + overview inline rename preflight', () => {
    test('applyPasteGlyphsDocument keeps components referencing unhydrated sparse-catalog glyphs when using _hasKnownGlyphName', () => {
        const fontJson = makeSparseCloudBabelfontData();
        installSparseBridgeStub(['a', 'b', 'c', 'a.ss01', 'b.ss01']);
        const font = Font.fromData(fontJson);

        const pasteDoc = {
            format: 'counterpunch-glyphs',
            version: 1,
            masters: [{ name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'c.alt',
                    layers: [
                        {
                            master: {
                                type: 'DefaultForMaster',
                                masterIndex: 0
                            },
                            width: 500,
                            paths: [],
                            components: [
                                {
                                    reference: 'c',
                                    transform: [1, 0, 0, 1, 0, 0]
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };

        const result = applyPasteGlyphsDocument(pasteDoc, {
            font,
            glyphExists: (name) => font._hasKnownGlyphName(name)
        });
        expect(result.error).toBeUndefined();
        expect(result.skippedComponents).toEqual([]);
        expect(result.addedComponentCount).toBe(1);
    });

    test('glyph-canvas pasteWholeGlyphsDocument rolls back added glyphs on error/throw and checks _hasKnownGlyphName', () => {
        const glyphCanvasSrc = fs.readFileSync(
            path.join(__dirname, '../js/glyph-canvas.ts'),
            'utf8'
        );
        const outlineEditorSrc = fs.readFileSync(
            path.join(__dirname, '../js/glyph-canvas/outline-editor.ts'),
            'utf8'
        );
        const overviewSrc = fs.readFileSync(
            path.join(__dirname, '../js/glyph-overview.ts'),
            'utf8'
        );

        const pasteMatch = glyphCanvasSrc.match(
            /private pasteWholeGlyphsDocument[\s\S]*?console\.log\(describePasteResult\(result\)\);/
        );
        expect(pasteMatch).not.toBeNull();
        expect(pasteMatch[0]).toContain('rollbackAddedGlyphs()');
        expect(pasteMatch[0]).toContain('_hasKnownGlyphName');

        const outlinePasteMatch = outlineEditorSrc.match(
            /const glyphExists =[\s\S]*?;\n/
        );
        expect(outlinePasteMatch).not.toBeNull();
        expect(outlinePasteMatch[0]).toContain('_hasKnownGlyphName');

        const renameMatch = overviewSrc.match(
            /private commitOverviewGlyphName[\s\S]*?const errors = getGlyphRenamePreflightErrors/
        );
        expect(renameMatch).not.toBeNull();
        expect(renameMatch[0]).toContain('_allKnownGlyphNames');
    });
});

describe('SY-5: Convert to Counterpunch awaits async readiness/hydration before beginTransaction', () => {
    test('commitPreviewToLiveFont awaits ensureConvertibleFontReady (hydrateAllLocalGlyphs) and prepareSessionSkillCache awaits featureGeneratorEngine.ensureReady before beginTransaction', () => {
        const src = fs.readFileSync(
            path.join(__dirname, '../js/convert-to-counterpunch-dialog.ts'),
            'utf8'
        );
        const readyMatch = src.match(
            /async function ensureConvertibleFontReady[\s\S]*?\n\}/
        );
        expect(readyMatch).not.toBeNull();
        expect(readyMatch[0]).toContain('hydrateAllLocalGlyphs');

        const skillCacheMatch = src.match(
            /async function prepareSessionSkillCache[\s\S]*?\n\}/
        );
        expect(skillCacheMatch).not.toBeNull();
        expect(skillCacheMatch[0]).toContain(
            'featureGeneratorEngine.ensureReady()'
        );

        const fnMatch = src.match(
            /export async function commitPreviewToLiveFont[\s\S]*?runBridgeTransaction\([\s\S]*?\n            \);/
        );
        expect(fnMatch).not.toBeNull();
        const body = fnMatch[0];
        const beginIdx = body.indexOf('runBridgeTransaction(');
        const readyIdx = body.indexOf('await ensureConvertibleFontReady(');
        expect(beginIdx).toBeGreaterThan(-1);
        expect(readyIdx).toBeGreaterThan(-1);
        expect(readyIdx).toBeLessThan(beginIdx);
        // No await inside the open transaction block
        const insideTxn = body.slice(beginIdx);
        expect(insideTxn).not.toMatch(/\bawait\b/);
    });
});

describe('SY-6: Read-only Python revert invalidates Font reverse-component & glyph-name caches', () => {
    test('commitPythonExecutionSyntheticChanges invalidates Font reverse-component and name caches on read-only revert', () => {
        const baseData = {
            upm: 1000,
            axes: [],
            masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
            glyphs: [
                {
                    id: 'g-a',
                    name: 'a',
                    codepoints: [97],
                    layers: [
                        {
                            id: 'l-a',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: [],
                            anchors: []
                        }
                    ]
                },
                {
                    id: 'g-comp',
                    name: 'comp',
                    codepoints: [],
                    layers: [
                        {
                            id: 'l-comp',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: [],
                            anchors: []
                        }
                    ]
                }
            ]
        };
        const beforeSnapshot = JSON.stringify(baseData);
        const fontModel = Font.fromData(baseData);
        const liveData = fontModel.getRustDocView();
        // Prime reverse-component and name-set caches before script mutation
        expect(fontModel.findDirectGlyphsUsingComponent('a')).toEqual([]);
        expect(fontModel._getGlyphNameSet().has('ghost')).toBe(false);

        // Simulate Python script mutating babelfontData directly (adding component + glyph)
        liveData.glyphs[1].layers[0].shapes.push({
            reference: 'a',
            transform: { translation: [0, 0] }
        });
        liveData.glyphs.push({
            id: 'g-ghost',
            name: 'ghost',
            codepoints: [],
            layers: [
                {
                    id: 'l-ghost',
                    master: { type: 'DefaultForMaster', master: 'm1' },
                    width: 500,
                    shapes: [],
                    anchors: []
                }
            ]
        });
        fontModel.invalidateReverseComponentIndex();
        // Caches now reflect the mutated (soon-to-be-reverted) state
        expect(fontModel.findDirectGlyphsUsingComponent('a')).toEqual(['comp']);
        expect(fontModel._getGlyphNameSet().has('ghost')).toBe(true);

        window.cloudPlugin = {
            canMutateCurrentAsset: () => false
        };
        const alertSpy = jest
            .spyOn(window, 'alert')
            .mockImplementation(() => {});

        const currentFont = {
            babelfontData: liveData,
            get babelfontJson() {
                return JSON.stringify(this.babelfontData);
            },
            fontModel,
            syncJsonFromModel: jest.fn()
        };
        const bridge = {
            captureYDocFontJson: () => JSON.parse(beforeSnapshot),
            applySyntheticChangeSet: jest.fn(),
            endTransaction: jest.fn(() => null)
        };

        commitPythonExecutionSyntheticChanges(
            currentFont,
            {
                beforeFontDataJson: beforeSnapshot,
                code: 'font.addGlyph("ghost")',
                label: 'Python script',
                transactionStarted: true
            },
            bridge,
            { succeeded: true }
        );

        expect(alertSpy).toHaveBeenCalled();
        expect(bridge.applySyntheticChangeSet).not.toHaveBeenCalled();
        // Caches must reflect the reverted pre-script state, not stale mutated state
        expect(fontModel.findDirectGlyphsUsingComponent('a')).toEqual([]);
        expect(fontModel._getGlyphNameSet().has('ghost')).toBe(false);
    });
});
