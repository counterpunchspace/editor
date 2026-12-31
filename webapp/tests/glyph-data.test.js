const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { GlyphDataIndex, glyphDataIndex } = require('../js/glyph-data.ts');

describe('GlyphDataIndex', () => {
    const sample = [
        {
            codepoint: 0x0041,
            glyph_name: 'A-lat',
            name: 'LATIN CAPITAL LETTER A',
            general_category: 'Lu',
            script: 'Latn'
        },
        {
            codepoint: 0x0061,
            glyph_name: 'a-lat',
            name: 'LATIN SMALL LETTER A',
            general_category: 'Ll',
            script: 'Latn'
        },
        {
            codepoint: 0x0627,
            glyph_name: 'alef-ar',
            name: 'ARABIC LETTER ALEF',
            general_category: 'Lo',
            script: 'Arab',
            joining_type: 'U'
        }
    ];

    beforeEach(() => {
        glyphDataIndex.resetForTests();
        glyphDataIndex.loadRecordsForTests(sample);
    });

    afterEach(() => {
        glyphDataIndex.resetForTests();
    });

    test('looks up by unicode and glyph name', () => {
        expect(glyphDataIndex.getGlyphDataForUnicode([0x62a7])).toBeUndefined();
        expect(
            glyphDataIndex.getGlyphDataForUnicode([0x0627])?.glyph_name
        ).toBe('alef-ar');
        expect(glyphDataIndex.getGlyphDataForName('A-lat')?.codepoint).toBe(
            0x0041
        );
        expect(
            glyphDataIndex.getGlyphDataForUnicode([0x41, 0x61])
        ).toBeUndefined();
    });

    test('finds every record of the real catalog, and nothing else', () => {
        const records = JSON.parse(
            zlib.gunzipSync(
                fs.readFileSync(
                    path.join(__dirname, '../data/glyph-data.json.gz')
                )
            )
        );
        // Of records with the same name or code point the last one counts.
        records.push({ ...records[7], codepoint: 0x10fffe, name: 'AGAIN' });
        const index = new GlyphDataIndex();
        index.loadRecordsForTests(records);
        const byName = new Map(records.map((r) => [r.glyph_name, r]));
        const byCodepoint = new Map(records.map((r) => [r.codepoint, r]));
        const wrong = records.filter(
            ({ glyph_name, codepoint }) =>
                index.getGlyphDataForName(glyph_name)?.codepoint !==
                    byName.get(glyph_name).codepoint ||
                index.getGlyphDataForUnicode([codepoint])?.glyph_name !==
                    byCodepoint.get(codepoint).glyph_name
        );
        expect(wrong).toEqual([]);
        for (const name of ['', 'nope', 'A.nope', 'toString'])
            if (!byName.has(name))
                expect(index.getGlyphDataForName(name)).toBeUndefined();
        for (const codepoint of [-1, 0x110000, 0xd800, NaN])
            if (!byCodepoint.has(codepoint))
                expect(
                    index.getGlyphDataForUnicode([codepoint])
                ).toBeUndefined();
    });

    test('search ranks exact glyph names and returns unicode catalog by default', () => {
        const empty = glyphDataIndex.search('');
        expect(empty).toHaveLength(3);
        expect(empty[0].glyph_name).toBe('A-lat');

        const matches = glyphDataIndex.search('alef');
        expect(matches.map((record) => record.glyph_name)).toEqual(['alef-ar']);

        // Search is case-insensitive; both A-lat and a-lat score as exact.
        const exact = glyphDataIndex.search('A-lat');
        expect(exact.map((record) => record.glyph_name).sort()).toEqual([
            'A-lat',
            'a-lat'
        ]);
    });

    test('search matches unicode names and codepoints', () => {
        expect(
            glyphDataIndex.search('latin capital').map((r) => r.glyph_name)
        ).toEqual(['A-lat']);
        expect(glyphDataIndex.search('u+61')[0].glyph_name).toBe('a-lat');
        expect(glyphDataIndex.search('a')[0].character).toBe('a');
        glyphDataIndex.loadRecordsForTests([
            ...sample,
            {
                codepoint: 0x08a8,
                glyph_name: 'yehTwoDotsBelowAndHamzaAbove-ar',
                name: 'ARABIC LETTER YEH WITH TWO DOTS BELOW AND HAMZA ABOVE',
                general_category: 'Lo',
                script: 'Arabic'
            }
        ]);
        expect(glyphDataIndex.search('U+08A8')[0].glyph_name).toBe(
            'yehTwoDotsBelowAndHamzaAbove-ar'
        );
    });

    test('GlyphDataIndex can be constructed independently for isolation', () => {
        const index = new GlyphDataIndex();
        index.loadRecordsForTests([sample[2]]);
        expect(index.search('').map((r) => r.glyph_name)).toEqual(['alef-ar']);
        expect(index.getGlyphDataForName('A-lat')).toBeUndefined();
    });

    describe('in a window opened by another one', () => {
        const loadWithOpener = async (opener) => {
            const { opener: before } = window;
            window.opener = opener;
            const { fetch: fetchBefore } = globalThis;
            globalThis.fetch = jest.fn(async () => ({ ok: false, status: 1 }));
            const index = new GlyphDataIndex();
            try {
                await index.ensureReady().catch(() => {});
                return { index, fetched: globalThis.fetch.mock.calls.length };
            } finally {
                window.opener = before;
                globalThis.fetch = fetchBefore;
            }
        };

        test('takes the opener’s catalog instead of loading its own', async () => {
            const records = JSON.parse(
                zlib.gunzipSync(
                    fs.readFileSync(
                        path.join(__dirname, '../data/glyph-data.json.gz')
                    )
                )
            );
            const other = new GlyphDataIndex();
            other.loadRecordsForTests(records);
            const { index, fetched } = await loadWithOpener({
                glyphDataIndex: other
            });
            expect(fetched).toBe(0);
            const all = index.search('', Infinity);
            expect(all).toHaveLength(records.length);
            expect(all).toEqual(other.search('', Infinity));
            expect(
                records.filter(
                    ({ glyph_name }) =>
                        index.getGlyphDataForName(glyph_name)?.glyph_name !==
                        glyph_name
                )
            ).toEqual([]);
            expect(index.scriptForNameSuffix('ar')).toBe('Arabic');

            // Only strings and numbers are shared, never an object: one would
            // keep the opener in memory after it has closed.
            const objectsIn = (value, found = new Set()) => {
                if (value && typeof value === 'object' && !found.has(value)) {
                    found.add(value);
                    if (!ArrayBuffer.isView(value))
                        Object.values(value).forEach((v) =>
                            objectsIn(v, found)
                        );
                    else found.add(value.buffer);
                }
                return found;
            };
            const others = objectsIn(other);
            expect([...objectsIn(index)].filter((o) => others.has(o))).toEqual(
                []
            );

            other.resetForTests();
            expect(index.getGlyphDataForName('alef-ar')?.codepoint).toBe(0x627);
        });

        test('loads its own when the opener has none it can use', async () => {
            const newer = new GlyphDataIndex();
            newer.loadRecordsForTests(sample);
            newer.format += 1;
            const foreign = {
                get glyphDataIndex() {
                    throw new Error('SecurityError');
                }
            };
            for (const opener of [
                null,
                {},
                { glyphDataIndex: new GlyphDataIndex() },
                { glyphDataIndex: newer },
                foreign
            ]) {
                const { index, fetched } = await loadWithOpener(opener);
                expect(fetched).toBe(1);
                expect(index.isReady()).toBe(false);
            }
        });
    });

    test('learns the writing script of glyph name suffixes', () => {
        const index = new GlyphDataIndex();
        const record = (glyph_name, script) => ({
            codepoint: 0,
            glyph_name,
            name: glyph_name,
            general_category: 'Lo',
            script
        });
        index.loadRecordsForTests([
            record('alef-ar', 'Arabic'),
            record('beh-ar.fina', 'Arabic'),
            record('comma-ar', 'Common'),
            record('a-lin', 'Linear_A'),
            record('b-lin', 'Linear_B')
        ]);
        expect(index.scriptForNameSuffix('ar')).toBe('Arabic');
        expect(index.scriptForNameSuffix('lin')).toBeUndefined();
        expect(index.scriptForNameSuffix('xx')).toBeUndefined();
    });

    test('Glyph.glyphData uses the first of several code points', () => {
        const { Font } = require('../js/babelfont-model');
        glyphDataIndex.loadRecordsForTests(sample);
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [],
            glyphs: [
                { name: 'Alef', codepoints: [0x0627, 0x0041], layers: [] },
                { name: 'Alef.alt', layers: [] }
            ]
        });
        expect(font.findGlyph('Alef').glyphData?.glyph_name).toBe('alef-ar');
        expect(font.findGlyph('Alef.alt').glyphData?.glyph_name).toBe(
            'alef-ar'
        );
    });
});
