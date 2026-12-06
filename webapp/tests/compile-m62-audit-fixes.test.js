/**
 * Cycle 62 Compile Pipeline Audit Fixes (CM-1):
 * - CM-1a: `FontManager.findCatalogGlyphByCodepoint` must skip tombstoned and
 *   already-resident glyphs when falling back to `LocalSparseHydrator`'s
 *   immutable bootstrap snapshot. Otherwise deleting a glyph or removing its
 *   codepoint leaves `findCatalogGlyphByCodepoint` returning the stale entry,
 *   keeping `needsEditingCompileForText` permanently `true` and stalling
 *   `hasTypedCharacterAwaitingCompile`.
 * - CM-1b: `FontManager.findCatalogGlyphByCodepoint` read `babelfontData.glyph_catalog`
 *   (snake_case, never populated on `babelfontData`) instead of camelCase
 *   `glyphCatalog` / `codepointIndex`, so cloud sparse fonts always returned
 *   `null` for unhydrated glyphs instead of deferring `.notdef` shaping.
 */

const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default;
const { LocalSparseHydrator } = require('../js/local-sparse-hydrator');

function makeLocalSparseBootstrap() {
    const glyphIdByName = new Map([
        ['.notdef', 'id-notdef'],
        ['A', 'id-A'],
        ['B', 'id-B'],
        ['C', 'id-C']
    ]);
    const glyphNameById = new Map([
        ['id-notdef', '.notdef'],
        ['id-A', 'A'],
        ['id-B', 'B'],
        ['id-C', 'C']
    ]);
    const glyphCatalog = {
        'id-notdef': {
            glyphId: 'id-notdef',
            name: '.notdef',
            codepoints: [],
            latestGlyphRevision: '',
            exported: true,
            generation: 0
        },
        'id-A': {
            glyphId: 'id-A',
            name: 'A',
            codepoints: [0x0041],
            latestGlyphRevision: '',
            exported: true,
            generation: 0
        },
        'id-B': {
            glyphId: 'id-B',
            name: 'B',
            codepoints: [0x0042],
            latestGlyphRevision: '',
            exported: true,
            generation: 0
        },
        'id-C': {
            glyphId: 'id-C',
            name: 'C',
            codepoints: [0x0043],
            latestGlyphRevision: '',
            exported: true,
            generation: 0
        }
    };
    const codepointIndex = {
        [String(0x0041)]: ['id-A'],
        [String(0x0042)]: ['id-B'],
        [String(0x0043)]: ['id-C']
    };
    return {
        coreData: {
            glyphs: [],
            glyphOrder: ['.notdef', 'A', 'B', 'C'],
            glyphCatalog,
            codepointIndex
        },
        glyphOrder: ['.notdef', 'A', 'B', 'C'],
        glyphCatalog,
        codepointIndex,
        glyphIdByName,
        glyphNameById,
        fontDeps: { edges: {}, sourceRevision: {} },
        forwardDepsByName: new Map(),
        reverseDepsByName: new Map(),
        isSparse: true
    };
}

function makeFontModelStub(glyphs) {
    const byName = new Map(glyphs.map((g) => [g.name, g]));
    return {
        glyphs,
        findGlyph: (name) => byName.get(name) ?? null,
        findGlyphByCodepoint: (cp) =>
            glyphs.find(
                (g) => Array.isArray(g.codepoints) && g.codepoints.includes(cp)
            ) ?? null,
        _hasKnownGlyphName: (name) => byName.has(name)
    };
}

describe('Cycle 62 Compile Pipeline Audit Fixes (CM-1)', () => {
    let currentFontSpy;
    let currentFontMock;
    let origLocalSparseHydrator;
    let origPatchSyncEngine;
    let origEditingSubsetSnapshot;

    beforeEach(() => {
        currentFontMock = null;
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => currentFontMock);
        origLocalSparseHydrator = fontManager.localSparseHydrator;
        origPatchSyncEngine = window.patchSyncEngine;
        origEditingSubsetSnapshot = fontManager.getEditingSubsetSnapshot();
    });

    afterEach(() => {
        currentFontSpy.mockRestore();
        fontManager.localSparseHydrator = origLocalSparseHydrator;
        window.patchSyncEngine = origPatchSyncEngine;
        fontManager.updateEditingSubsetSnapshot(origEditingSubsetSnapshot);
    });

    test('CM-1a: local sparse skips tombstoned and already-resident glyphs whose codepoint was removed', () => {
        const bootstrap = makeLocalSparseBootstrap();
        fontManager.localSparseHydrator = new LocalSparseHydrator(bootstrap);

        // Resident model has `.notdef` and `B` (0x0042). `A` was deleted (tombstoned).
        const residentGlyphs = [
            { name: '.notdef', codepoints: [], exported: true, drawings: [] },
            { name: 'B', codepoints: [0x0042], exported: true, drawings: [] }
        ];
        currentFontMock = {
            fontModel: makeFontModelStub(residentGlyphs),
            babelfontData: bootstrap.coreData
        };
        fontManager.updateEditingSubsetSnapshot(['.notdef', 'B']);

        const tombstoned = new Set(['glyph:id-A']);
        const resident = new Set(['glyph:id-notdef', 'glyph:id-B']);
        window.patchSyncEngine = {
            isTombstonedGlyphDocument: (docId) => tombstoned.has(docId),
            hasResidentGlyphDocument: (docId) => resident.has(docId)
        };

        // Deleted glyph `A` must not be returned from stale bootstrap snapshot,
        // and must not keep `needsEditingCompileForText('A')` permanently true.
        expect(fontManager.findCatalogGlyphByCodepoint(0x0041)).toBeNull();
        expect(fontManager.needsEditingCompileForText('A')).toBe(false);

        // Unhydrated, non-tombstoned glyph `C` still resolves from bootstrap.
        expect(fontManager.findCatalogGlyphByCodepoint(0x0043)).toEqual({
            name: 'C',
            exported: true
        });

        // Now simulate `A` still resident (not tombstoned), but its codepoint
        // 0x0041 was removed by the user.
        tombstoned.delete('glyph:id-A');
        resident.add('glyph:id-A');
        residentGlyphs.push({
            name: 'A',
            codepoints: [],
            exported: true,
            drawings: []
        });
        currentFontMock.fontModel = makeFontModelStub(residentGlyphs);

        expect(fontManager.findCatalogGlyphByCodepoint(0x0041)).toBeNull();
        expect(fontManager.needsEditingCompileForText('A')).toBe(false);
    });

    test('CM-1b: cloud sparse resolves unhydrated glyphs from babelfontData.glyphCatalog/codepointIndex and skips deleted/resident/tombstoned entries', () => {
        fontManager.localSparseHydrator = null;

        const glyphCatalog = {
            g1: { name: 'beh-ar', codepoints: [0x0628], exported: true },
            g2: {
                name: 'tehMarbuta-ar',
                codepoints: [0x0629],
                exported: true,
                deleted: true
            },
            g3: { name: 'teh-ar', codepoints: [0x062a], exported: true },
            g4: { name: 'theh-ar', codepoints: [0x062b], exported: true },
            g5: { name: 'jeem-ar', codepoints: [0x062c], exported: false }
        };
        const codepointIndex = {
            [String(0x0628)]: ['g1'],
            [String(0x0629)]: ['g2'],
            [String(0x062a)]: ['g3'],
            [String(0x062b)]: ['g4'],
            [String(0x062c)]: ['g5']
        };

        currentFontMock = {
            fontModel: makeFontModelStub([
                // `teh-ar` is resident, but its codepoint 0x062a was cleared.
                { name: 'teh-ar', codepoints: [], exported: true, drawings: [] }
            ]),
            babelfontData: { glyphCatalog, codepointIndex }
        };

        window.patchSyncEngine = {
            hasResidentGlyphDocument: (docId) => docId === 'glyph:g3',
            isTombstonedGlyphDocument: (docId) => docId === 'glyph:g4'
        };

        // Indexed O(1) path via `codepointIndex` + `glyphCatalog`.
        expect(fontManager.findCatalogGlyphByCodepoint(0x0628)).toEqual({
            name: 'beh-ar',
            exported: true
        });
        expect(fontManager.findCatalogGlyphByCodepoint(0x062c)).toEqual({
            name: 'jeem-ar',
            exported: false
        });
        expect(fontManager.findCatalogGlyphByCodepoint(0x0629)).toBeNull();
        expect(fontManager.findCatalogGlyphByCodepoint(0x062a)).toBeNull();
        expect(fontManager.findCatalogGlyphByCodepoint(0x062b)).toBeNull();

        // Fallback scan path when `codepointIndex` is absent.
        currentFontMock.babelfontData = { glyphCatalog };
        expect(fontManager.findCatalogGlyphByCodepoint(0x0628)).toEqual({
            name: 'beh-ar',
            exported: true
        });
        expect(fontManager.findCatalogGlyphByCodepoint(0x0629)).toBeNull();
        expect(fontManager.findCatalogGlyphByCodepoint(0x062a)).toBeNull();
        expect(fontManager.findCatalogGlyphByCodepoint(0x062b)).toBeNull();
    });
});
