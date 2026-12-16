// The fuzz's reading of compiled fonts: contour geometry from model nodes and
// from HarfBuzz paths, and the rules the comparison with the model applies.

const {
    affineTransformDeterminant,
    collectBinaryFacts,
    modelContours,
    svgContours,
    compareContours,
    compareBinaryWithModel,
    confirmEditChanged,
    locationKey,
    parseFvar,
    parseAvar,
    parseOs2,
    parseHeadUnitsPerEm,
    serializeDrawableOutline,
    sfntHasGsubFeatureVariations,
    hashDocumentSetWithCache,
    createTrueTypeGlyphDigestReader
} = require('./helpers/fuzz-binary-checks');

const rect = (x0, y0, x1, y1) => ({
    closed: true,
    nodes: [
        { x: x0, y: y0, nodetype: 'Line' },
        { x: x1, y: y0, nodetype: 'Line' },
        { x: x1, y: y1, nodetype: 'Line' },
        { x: x0, y: y1, nodetype: 'Line' }
    ]
});

describe('contours', () => {
    it('reads model and compiled contours, the compiled one reversed', () => {
        const model = modelContours([rect(80, 0, 140, 700)]);
        const compiled = svgContours('M80,700L140,700L140,0L80,0L80,700Z');
        expect(model).toEqual([
            { area: 42000, minX: 80, minY: 0, maxX: 140, maxY: 700 }
        ]);
        expect(compiled[0].area).toBe(-42000);
        expect(compareContours(model, compiled)).toEqual([]);
    });

    it('matches a cubic model curve to its quadratic compile', () => {
        // A quarter circle of radius 100, cubic, against two quadratics.
        const k = 55.228;
        const model = modelContours([
            {
                closed: true,
                nodes: [
                    { x: 0, y: 0, nodetype: 'Line' },
                    { x: 100, y: 0, nodetype: 'Line' },
                    { x: 100, y: k, nodetype: 'OffCurve' },
                    { x: k, y: 100, nodetype: 'OffCurve' },
                    { x: 0, y: 100, nodetype: 'Curve' }
                ]
            }
        ]);
        const compiled = svgContours('M0,100Q41,100 71,71Q100,41 100,0L0,0Z');
        // The cubic circle approximation is a hair larger than π/4 · 100².
        expect(Math.abs(model[0].area - 7854)).toBeLessThan(5);
        expect(compareContours(model, compiled)).toEqual([]);
    });

    it('notices a moved point, a missing contour and a wrong direction', () => {
        const model = modelContours([
            rect(80, 0, 140, 700),
            rect(200, 0, 260, 500)
        ]);
        expect(
            compareContours(model, svgContours('M80,700L150,700L150,0L80,0Z'))
        ).toEqual(
            expect.arrayContaining([
                '1 contours, model has 2',
                expect.stringMatching(/^no contour like model \[80 0 140 700\]/)
            ])
        );
        // Same box, drawn the model's way round: not what a compile makes.
        expect(
            compareContours(
                modelContours([rect(80, 0, 140, 700)]),
                svgContours('M80,0L140,0L140,700L80,700Z')
            )
        ).toHaveLength(2);
    });

    it('ignores gvar-jittered zero-area degenerate lines from a collapsed point (FH-167)', () => {
        const collapsedPoint = {
            closed: false,
            nodes: [
                { x: 198, y: 617, nodetype: 'Move' },
                { x: 198, y: 617, nodetype: 'OffCurve' },
                { x: 198, y: 617, nodetype: 'OffCurve' },
                { x: 198, y: 617, nodetype: 'Curve' },
                { x: 198, y: 617, nodetype: 'Line' },
                { x: 198, y: 617, nodetype: 'Line' }
            ]
        };
        const model = modelContours([collapsedPoint, rect(80, 0, 140, 700)]);
        const compiled = svgContours(
            'M197.6666717529297,617L198.2569257374767,617Z M80,700L140,700L140,0L80,0Z'
        );
        expect(compareContours(model, compiled)).toEqual([]);

        // Real extra/missing contours must still fail.
        expect(
            compareContours(
                model,
                svgContours(
                    'M197.6666717529297,617L198.2569257374767,617Z M80,700L140,700L140,0L80,0Z M200,500L260,500L260,0L200,0Z'
                )
            )
        ).toEqual(
            expect.arrayContaining([
                '2 contours, model has 1',
                expect.stringMatching(/^extra contour \[200 0 260 500\]/)
            ])
        );
    });

    it('matches a gvar-jittered thin sliver back to its dropped degenerate model line (FH-167b)', () => {
        const collinearLine = {
            closed: false,
            nodes: [
                { x: 269, y: 582, nodetype: 'Move' },
                { x: 277.667, y: 582, nodetype: 'OffCurve' },
                { x: 286.333, y: 582, nodetype: 'OffCurve' },
                { x: 295, y: 582, nodetype: 'Curve' },
                { x: 308, y: 582, nodetype: 'Line' },
                { x: 320, y: 582, nodetype: 'Line' }
            ]
        };
        // Thin horizontal sliver matching seed 69004 wght=700 ([269.33..319.67, 581.5..582.17], area 1).
        const sliverSvg =
            'M269.3333435058594,581.5L272.3333435058594,581.5L272.3333435058594,582.1666870117188L319.66668701171875,582.1666870117188L272.3333435058594,582.1666870117188Z';
        expect(Math.round(Math.abs(svgContours(sliverSvg)[0].area))).toBe(1);

        const modelWithLine = modelContours([
            collinearLine,
            rect(80, 0, 140, 700)
        ]);
        const compiled = svgContours(
            `${sliverSvg} M80,700L140,700L140,0L80,0Z`
        );
        expect(compareContours(modelWithLine, compiled)).toEqual([]);

        // Without a matching degenerate model contour at those bounds, the
        // exact same sliver MUST still fail as an extra contour.
        const modelWithoutLine = modelContours([rect(80, 0, 140, 700)]);
        expect(compareContours(modelWithoutLine, compiled)).toEqual(
            expect.arrayContaining([
                '2 contours, model has 1',
                expect.stringMatching(
                    /^extra contour \[269\.3333435058594 581\.5 319\.66668701171875 582\.1666870117188\]/
                )
            ])
        );
    });
});

function rawFacts(overrides = {}) {
    const stations = [
        { id: 'M1', location: { wght: 100 }, metrics: {}, kerning: {} },
        { id: 'M2', location: { wght: 900 }, metrics: {}, kerning: {} }
    ];
    const glyph = (name, codepoint, category = 'Base', anchors = []) => ({
        name,
        productionName: null,
        category,
        codepoints: [codepoint],
        hasComponents: false,
        stations: Object.fromEntries(
            stations.map((station) => [
                station.id,
                {
                    location: station.location,
                    width: category === 'Mark' ? 0 : 500,
                    paths: [],
                    anchors
                }
            ])
        ),
        free: [],
        variations: []
    });
    const glyphs = [
        glyph('a', 0x61, 'Base', [{ name: 'top', x: 250, y: 500 }]),
        glyph('l', 0x6c),
        glyph('dotaccentcomb', 0x307, 'Mark', [{ name: '_top', x: 50, y: 500 }])
    ];
    const row = [
        ['', 500],
        ['', 500],
        ['', 500],
        ['', 0]
    ];
    const outlines = Object.fromEntries(
        stations.map((station) => [locationKey(station.location), row])
    );
    return {
        model: {
            axes: [{ tag: 'wght', min: 100, default: 100, max: 900 }],
            stations,
            firstGroups: { L: ['l'] },
            secondGroups: { A: ['a'] },
            glyphs,
            features: [],
            languageSystems: '',
            designer: null,
            version: [1, 0],
            vendor: null,
            instances: [],
            ...overrides.model
        },
        binary: {
            glyphNames: ['.notdef', 'a', 'l', 'uni0307'],
            outlines,
            unicodes: [0x61, 0x6c, 0x307],
            cmap: { [0x61]: 1, [0x6c]: 2, [0x307]: 3 },
            gsubFeatures: [],
            gsubScripts: [],
            substitutions: {},
            variationSamples: {},
            marks: {},
            kerning: {},
            names: { 5: 'Version 1.000;fontc' },
            tables: {},
            ...overrides.binary
        }
    };
}

const defaults = { a: 'a', l: 'l', dotaccentcomb: 'uni0307' };
const kerningProblems = (stations, kerning) =>
    compareBinaryWithModel(
        rawFacts({
            model: {
                stations: stations.map((kerningMap, index) => ({
                    id: `M${index + 1}`,
                    location: { wght: index ? 900 : 100 },
                    metrics: {},
                    kerning: kerningMap
                }))
            },
            binary: { kerning }
        }),
        defaults
    ).problems.filter((problem) => problem.startsWith('kern'));

describe('compareBinaryWithModel', () => {
    it('resolves a glyph pair before group pairs', () => {
        expect(
            kerningProblems(
                [{ 'l:a': -30, '@L:a': -10, 'l:@A': -20 }, { 'l:a': 0 }],
                {
                    'l:a@wght=100': [2, -30],
                    'l:a@wght=900': [2, 0]
                }
            )
        ).toEqual([]);
        expect(
            kerningProblems([{ '@L:@A': -15, 'l:@A': -20 }, { 'a:a': 1 }], {
                'l:a@wght=100': [2, -15]
            })
        ).toEqual([
            expect.stringMatching(/^kern l a at M1: -15, model -20 \(l:@A\);/)
        ]);
    });

    it('resolves each station alone: a pair it lacks falls back to its group pairs', () => {
        // fontmake and fontc: an explicit 0 holds where it is defined only.
        expect(
            kerningProblems([{ 'l:a': 0, 'l:@A': -40 }, { 'l:@A': -50 }], {
                'l:a@wght=100': [2, 0],
                'l:a@wght=900': [2, -50]
            })
        ).toEqual([]);
    });

    it('swaps group sides for Arabic glyphs in right-to-left kerning', () => {
        // beh-ar is in an RTL pair: read from the right it kerns first with
        // its left group (BEH), not its right group (BEH_RIGHT).
        const arabic = (name, codepoint) => ({
            ...rawFacts().model.glyphs[1],
            name,
            codepoints: [codepoint]
        });
        const problems = (kerning) => {
            const raw = rawFacts({
                model: {
                    firstGroups: { BEH_RIGHT: ['beh-ar'], ALEF: ['alef-ar'] },
                    secondGroups: { BEH: ['beh-ar'] },
                    stations: [
                        {
                            id: 'M1',
                            location: { wght: 100 },
                            metrics: {},
                            kerning: {
                                'beh-ar:reh-ar': -5,
                                '@BEH:@ALEF': -30,
                                '@BEH_RIGHT:@ALEF': -20
                            },
                            rtlPairs: [
                                'beh-ar:reh-ar',
                                '@BEH:@ALEF',
                                '@BEH_RIGHT:@ALEF'
                            ]
                        },
                        {
                            id: 'M2',
                            location: { wght: 900 },
                            metrics: {},
                            kerning: {}
                        }
                    ]
                },
                binary: { kerning }
            });
            raw.model.glyphs.push(
                arabic('beh-ar', 0x628),
                arabic('alef-ar', 0x627)
            );
            raw.binary.glyphNames.push('uni0628', 'uni0627');
            return compareBinaryWithModel(raw, {
                ...defaults,
                'beh-ar': 'uni0628',
                'alef-ar': 'uni0627'
            }).problems.filter((problem) => problem.startsWith('kern'));
        };
        expect(problems({ 'beh-ar:alef-ar@wght=100': [4, -30] })).toEqual([]);
        expect(problems({ 'beh-ar:alef-ar@wght=100': [4, -20] })).toHaveLength(
            1
        );
    });

    it('leaves a station without any pair to the compiler', () => {
        expect(
            kerningProblems([{ 'l:a': -40 }, {}], {
                'l:a@wght=100': [2, -40],
                'l:a@wght=900': [2, -40]
            })
        ).toEqual([]);
    });

    it('wants a nonspacing mark without advance, whatever width its drawing has', () => {
        const check = (nonspacing, advance) => {
            const raw = rawFacts();
            const mark = raw.model.glyphs[2];
            mark.nonspacing = nonspacing;
            for (const drawing of Object.values(mark.stations))
                drawing.width = 300;
            for (const row of Object.values(raw.binary.outlines))
                row[3] = ['', advance];
            return compareBinaryWithModel(raw, defaults).problems.filter(
                (problem) =>
                    problem.startsWith('dotaccentcomb') &&
                    problem.includes('advance')
            );
        };
        expect(check(true, 0)).toEqual([]);
        expect(check(false, 300)).toEqual([]);
        expect(check(true, 300)).toHaveLength(2);
    });

    it('puts a mark at base anchor minus mark anchor, after the base', () => {
        const check = (dx, dy) =>
            compareBinaryWithModel(
                rawFacts({
                    binary: {
                        marks: { 'a+dotaccentcomb@wght=100': [1, 3, dx, dy] }
                    }
                }),
                defaults
            ).problems.filter((problem) => problem.includes('mark'));
        expect(check(250 - 50 - 500, 0)).toEqual([]);
        expect(check(0, 0)).toEqual([
            'a+dotaccentcomb@wght=100: mark at (0, 0), anchors put it at (-300, 0)'
        ]);
    });

    it('expects no mark positioning in Latin text when kerning brings latn and the font does not declare it', () => {
        const check = (languageSystems, dx, kerning = { 'a:l': -5 }) =>
            compareBinaryWithModel(
                rawFacts({
                    model: {
                        languageSystems,
                        stations: [
                            {
                                id: 'M1',
                                location: { wght: 100 },
                                metrics: {},
                                kerning
                            },
                            {
                                id: 'M2',
                                location: { wght: 900 },
                                metrics: {},
                                kerning: {}
                            }
                        ]
                    },
                    binary: {
                        marks: { 'a+dotaccentcomb@wght=100': [1, 3, dx, 0] }
                    }
                }),
                defaults
            ).problems.filter((problem) => problem.includes('mark'));
        expect(check('languagesystem DFLT dflt;', 0)).toEqual([]);
        expect(
            check('languagesystem DFLT dflt;\nlanguagesystem latn dflt;', -300)
        ).toEqual([]);
        expect(
            check('languagesystem DFLT dflt;\nlanguagesystem latn dflt;', 0)
        ).toHaveLength(1);
        // Kerning of Arabic glyphs only adds an `arab` record: Latin text
        // keeps the DFLT mark positioning.
        expect(
            check('languagesystem DFLT dflt;', -300, { 'beh-ar:alef-ar': -20 })
        ).toEqual([]);
        // Kerning pairs referencing an unexported glyph (absent from exported
        // model.glyphs) are pruned before GPOS compilation and do not add a
        // `latn` record either.
        expect(
            check('languagesystem DFLT dflt;', -300, { 'unexported:a': -20 })
        ).toEqual([]);
        expect(
            check('languagesystem DFLT dflt;', 0, { 'unexported:a': -20 })
        ).toHaveLength(1);
        expect(
            check('languagesystem DFLT dflt;', 0, { 'beh-ar:alef-ar': -20 })
        ).toHaveLength(1);
        // A group pair at 0 everywhere is dropped: no `latn` record.
        expect(
            check('languagesystem DFLT dflt;', -300, { '@L:@A': 0 })
        ).toEqual([]);
        // A glyph pair at 0 is kept.
        expect(check('languagesystem DFLT dflt;', 0, { 'l:a': 0 })).toEqual([]);
    });

    it('names a glyph the compiled font lacks, and a stray codepoint', () => {
        const { problems } = compareBinaryWithModel(
            rawFacts({
                binary: {
                    glyphNames: ['.notdef', 'a', 'uni0307'],
                    unicodes: [0x61, 0x307, 0xe001]
                }
            }),
            defaults
        );
        expect(problems).toEqual(
            expect.arrayContaining([
                'glyph count 3, model exports 4',
                'l: not in the compiled font as “l”',
                'U+E001: in the compiled cmap, on no exported glyph'
            ])
        );
    });
});

describe('confirmEditChanged', () => {
    const digest = (glyphs) => ({
        glyphSet: 'a l',
        glyphs,
        marks: '',
        kerning: '',
        cmap: '',
        gdef: '',
        gsub: '',
        metrics: '',
        names: '',
        instances: '',
        variations: {}
    });
    const snapshot = { props: {}, kerning: {}, kerningRtl: {}, font: {} };

    it('wants an outline edit in the compiled outline', () => {
        const edit = {
            kind: 'outline',
            glyph: 'a',
            master: 'M1',
            shape: 0,
            node: 0,
            dx: 3,
            dy: 0
        };
        expect(
            confirmEditChanged(
                edit,
                digest({ a: '1' }),
                digest({ a: '2' }),
                snapshot,
                snapshot
            )
        ).toBeNull();
        expect(
            confirmEditChanged(
                edit,
                digest({ a: '1' }),
                digest({ a: '1' }),
                snapshot,
                snapshot
            )
        ).toBe(
            'the compiled font did not change: a’s outline or advance (a: 1)'
        );
    });

    it('wants a background drawing to change nothing', () => {
        const edit = {
            kind: 'background',
            glyph: 'a',
            master: 'M1',
            op: 'add',
            dx: 1,
            dy: 1
        };
        expect(
            confirmEditChanged(
                edit,
                digest({ a: '1' }),
                digest({ a: '1' }),
                snapshot,
                snapshot
            )
        ).toBeNull();
        expect(
            confirmEditChanged(
                edit,
                digest({ a: '1' }),
                digest({ a: '2' }),
                snapshot,
                snapshot
            )
        ).toBe('a background drawing changed the compiled font');
    });

    it('accepts no binary kerning change when an explicit pair matches its inherited group kern', () => {
        const groups = { first: { L: ['q'] }, second: {} };
        const beforeSnap = {
            ...snapshot,
            groups,
            kerning: { M1: { '@L:m': -40 } }
        };
        const afterSnap = {
            ...snapshot,
            groups,
            kerning: { M1: { '@L:m': -40, 'q:m': -40 } }
        };
        const kernDigest = {
            ...digest({ q: '1', m: '1' }),
            glyphSet: 'q m',
            kerning: 'same'
        };

        // Setting explicit q:m = -40 when @L:m = -40 leaves resolved kerning at -40.
        expect(
            confirmEditChanged(
                { kind: 'kern', master: 'M1', pair: 'q:m', value: -40 },
                kernDigest,
                kernDigest,
                beforeSnap,
                afterSnap
            )
        ).toBeNull();

        // Deleting explicit q:m = -40 when @L:m = -40 also leaves resolved kerning at -40.
        expect(
            confirmEditChanged(
                { kind: 'kern-delete', master: 'M1', pair: 'q:m' },
                kernDigest,
                kernDigest,
                afterSnap,
                beforeSnap
            )
        ).toBeNull();

        // Setting explicit q:m = -60 when @L:m = -40 changes resolved kerning, so binary must change.
        const changedSnap = {
            ...snapshot,
            groups,
            kerning: { M1: { '@L:m': -40, 'q:m': -60 } }
        };
        expect(
            confirmEditChanged(
                { kind: 'kern', master: 'M1', pair: 'q:m', value: -60 },
                kernDigest,
                kernDigest,
                beforeSnap,
                changedSnap
            )
        ).toBe('the compiled font did not change: kerning q:m');
    });

    it('detects vertex moves that preserve bounding box and signed area', () => {
        // Seed 3005 step 168: moving a quad vertex parallel to the opposite
        // diagonal (and Seed 3004 step 230: nudging a right-triangle vertex
        // parallel to the opposite leg) preserves bbox and signed area.
        const digestForPath = (path) => {
            const raw = rawFacts();
            raw.binary.outlines[locationKey({ wght: 900 })] = [
                ['', 500],
                ['', 500],
                ['', 500],
                [path, 0]
            ];
            return compareBinaryWithModel(raw, defaults).digest;
        };

        const beforeDigest = digestForPath('M-40,560L-25,690L80,720L80,560Z');
        const afterDigest = digestForPath('M-40,560L-37,674L80,720L80,560Z');
        expect(beforeDigest.glyphs.dotaccentcomb).not.toBe(
            afterDigest.glyphs.dotaccentcomb
        );
        expect(
            confirmEditChanged(
                {
                    kind: 'outline',
                    glyph: 'dotaccentcomb',
                    master: 'M2',
                    shape: 0,
                    node: 3,
                    dx: -12,
                    dy: -16
                },
                beforeDigest,
                afterDigest,
                snapshot,
                snapshot
            )
        ).toBeNull();
    });
});

describe('sfntHasGsubFeatureVariations', () => {
    const makeSfntWithGsub = (gsubBytes) => {
        const hasGsub = gsubBytes !== null;
        const numTables = hasGsub ? 1 : 0;
        const tableOffset = 12 + numTables * 16;
        const buf = new Uint8Array(tableOffset + (gsubBytes?.length ?? 0));
        const view = new DataView(buf.buffer);
        view.setUint32(0, 0x00010000, false); // TrueType sfntVersion
        view.setUint16(4, numTables, false);
        if (hasGsub) {
            view.setUint32(12, 0x47535542, false); // 'GSUB'
            view.setUint32(12 + 8, tableOffset, false);
            view.setUint32(12 + 12, gsubBytes.length, false);
            buf.set(gsubBytes, tableOffset);
        }
        return buf;
    };

    it('returns false when SFNT has no GSUB table', () => {
        expect(sfntHasGsubFeatureVariations(makeSfntWithGsub(null))).toBe(
            false
        );
    });

    it('returns false for GSUB v1.0', () => {
        const gsub = new Uint8Array(10);
        const v = new DataView(gsub.buffer);
        v.setUint16(0, 1, false);
        v.setUint16(2, 0, false);
        expect(sfntHasGsubFeatureVariations(makeSfntWithGsub(gsub))).toBe(
            false
        );
    });

    it('returns false for GSUB v1.1 with zero featureVariationsOffset', () => {
        const gsub = new Uint8Array(14);
        const v = new DataView(gsub.buffer);
        v.setUint16(0, 1, false);
        v.setUint16(2, 1, false);
        v.setUint32(10, 0, false);
        expect(sfntHasGsubFeatureVariations(makeSfntWithGsub(gsub))).toBe(
            false
        );
    });

    it('returns true for GSUB v1.1 with non-zero featureVariationsOffset', () => {
        const gsub = new Uint8Array(14);
        const v = new DataView(gsub.buffer);
        v.setUint16(0, 1, false);
        v.setUint16(2, 1, false);
        v.setUint32(10, 42, false);
        expect(sfntHasGsubFeatureVariations(makeSfntWithGsub(gsub))).toBe(true);
    });

    it('fails safe (returns true) on non-SFNT or truncated bytes', () => {
        expect(sfntHasGsubFeatureVariations(new Uint8Array([1, 2, 3]))).toBe(
            true
        );
        const badMagic = new Uint8Array(16);
        expect(sfntHasGsubFeatureVariations(badMagic)).toBe(true);
    });
});

describe('serializeDrawableOutline', () => {
    it('produces identical output when nested component layerData.anchors are in different orders', () => {
        const makeOutline = (outerAnchors, innerAnchors) => ({
            width: 560,
            shapes: [
                {
                    reference: 'o',
                    transform: { translation: [0, 0] },
                    layerData: {
                        width: 560,
                        anchors: outerAnchors,
                        shapes: [
                            {
                                reference: 'dot',
                                transform: { translation: [10, 20] },
                                layerData: {
                                    width: 100,
                                    anchors: innerAnchors,
                                    shapes: [
                                        { nodes: [[0, 0, 'l']], closed: true }
                                    ]
                                }
                            }
                        ]
                    }
                }
            ]
        });

        const a = makeOutline(
            [
                { name: 'bottom', x: 119, y: -11 },
                { name: 'top', x: 283, y: 499.5 }
            ],
            [
                { name: '_top', x: 50, y: 0 },
                { name: '_bottom', x: 50, y: -10 }
            ]
        );
        const b = makeOutline(
            [
                { name: 'top', x: 283, y: 499.5 },
                { name: 'bottom', x: 119, y: -11 }
            ],
            [
                { name: '_bottom', x: 50, y: -10 },
                { name: '_top', x: 50, y: 0 }
            ]
        );

        expect(serializeDrawableOutline(a)).toBe(serializeDrawableOutline(b));
        expect(serializeDrawableOutline(a)).toContain(
            '"anchors":[{"name":"bottom","x":119,"y":-11},{"name":"top","x":283,"y":499.5}]'
        );
        expect(serializeDrawableOutline(a)).toContain(
            '"anchors":[{"name":"_bottom","x":50,"y":-10},{"name":"_top","x":50,"y":0}]'
        );
    });

    it('returns null for missing outline and preserves plain path shapes without mutation', () => {
        expect(serializeDrawableOutline(undefined)).toBeNull();
        const plain = {
            width: 500,
            shapes: [{ nodes: [[0, 0, 'l']], closed: true }]
        };
        expect(serializeDrawableOutline(plain)).toBe(
            '{"shapes":[{"nodes":[[0,0,"l"]],"closed":true}],"width":500}'
        );
    });
});

describe('confirmEditChanged RTL kerning and guides', () => {
    const baseDigest = (kerning = 'beh-ar:alef-ar@wght=100:-20') => ({
        glyphSet: '.notdef beh-ar alef-ar',
        glyphs: { 'beh-ar': 'g1', 'alef-ar': 'g2' },
        variations: {},
        cmap: '',
        gdef: '',
        marks: '',
        kerning,
        gsub: '',
        metrics: '',
        names: '',
        instances: ''
    });
    const baseSnap = (kerningRtlM1) => ({
        glyphs: {},
        props: {},
        kerning: { M1: {} },
        kerningRtl: { M1: kerningRtlM1 },
        features: null,
        featureSet: {},
        groups: {
            first: { ALEF: ['alef-ar'] },
            second: { BEH: ['beh-ar'] }
        },
        catalog: {},
        font: {},
        deps: {}
    });

    it('flags unchanged binary for RTL kerning even when LTR kerning is empty', () => {
        const edit = {
            kind: 'kern',
            master: 'M1',
            pair: 'beh-ar:alef-ar',
            value: -40,
            rtl: true
        };
        const msg = confirmEditChanged(
            edit,
            baseDigest(),
            baseDigest(),
            baseSnap({ 'beh-ar:alef-ar': -20, '@BEH:@ALEF': -30 }),
            baseSnap({ 'beh-ar:alef-ar': -40, '@BEH:@ALEF': -30 })
        );
        expect(msg).toContain('kerning beh-ar:alef-ar');
    });

    it('resolves swapped RTL kerning groups when exception matches inherited group value', () => {
        const edit = {
            kind: 'kern-delete',
            master: 'M1',
            pair: 'beh-ar:alef-ar',
            rtl: true
        };
        // Deleting beh-ar:alef-ar = -30 falls back to @BEH:@ALEF = -30 (second/first swapped).
        const msg = confirmEditChanged(
            edit,
            baseDigest('beh-ar:alef-ar@wght=100:-30'),
            baseDigest('beh-ar:alef-ar@wght=100:-30'),
            baseSnap({ 'beh-ar:alef-ar': -30, '@BEH:@ALEF': -30 }),
            baseSnap({ '@BEH:@ALEF': -30 })
        );
        expect(msg).toBeNull();
    });

    it('requires guide edits to leave the compiled binary unchanged', () => {
        const edit = {
            kind: 'guide',
            scope: 'drawing',
            glyph: 'p',
            master: 'M1',
            op: 'add',
            index: 0,
            name: 'g1',
            x: 100,
            y: 200,
            angle: 0
        };
        expect(
            confirmEditChanged(
                edit,
                baseDigest(),
                baseDigest(),
                baseSnap({}),
                baseSnap({})
            )
        ).toBeNull();
        expect(
            confirmEditChanged(
                edit,
                baseDigest(),
                baseDigest('changed'),
                baseSnap({}),
                baseSnap({})
            )
        ).toBe('a guide changed the compiled font');
    });

    it('requires segment-curve edits to change the compiled glyph outline', () => {
        const edit = {
            kind: 'segment-curve',
            glyph: 'p',
            master: 'M1',
            shape: 0,
            segment: 0,
            bow: 20
        };
        const before = { ...baseDigest(), glyphs: { p: 'M1:480:line' } };
        const afterSame = { ...baseDigest(), glyphs: { p: 'M1:480:line' } };
        const afterCurve = { ...baseDigest(), glyphs: { p: 'M1:480:curve' } };
        expect(
            confirmEditChanged(
                edit,
                before,
                afterCurve,
                baseSnap({}),
                baseSnap({})
            )
        ).toBeNull();
        expect(
            confirmEditChanged(
                edit,
                before,
                afterSame,
                baseSnap({}),
                baseSnap({})
            )
        ).toContain('the compiled font did not change');
    });
});

describe('fvar axes and avar checks', () => {
    const buildFvar = (axes) => {
        const axisSize = 20;
        const headerSize = 16;
        const buf = Buffer.alloc(headerSize + axes.length * axisSize);
        buf.writeUInt16BE(1, 0);
        buf.writeUInt16BE(0, 2);
        buf.writeUInt16BE(headerSize, 4);
        buf.writeUInt16BE(2, 6);
        buf.writeUInt16BE(axes.length, 8);
        buf.writeUInt16BE(axisSize, 10);
        buf.writeUInt16BE(0, 12);
        buf.writeUInt16BE(0, 14);
        axes.forEach((axis, i) => {
            const at = headerSize + i * axisSize;
            buf.write(axis.tag, at, 4, 'ascii');
            buf.writeInt32BE(Math.round(axis.min * 65536), at + 4);
            buf.writeInt32BE(Math.round(axis.default * 65536), at + 8);
            buf.writeInt32BE(Math.round(axis.max * 65536), at + 12);
            buf.writeUInt16BE(axis.hidden ? 1 : 0, at + 16);
            buf.writeUInt16BE(256 + i, at + 18);
        });
        return buf.toString('base64');
    };

    const buildAvar = (maps) => {
        const pairBytes = maps.reduce((sum, m) => sum + 2 + m.length * 4, 0);
        const buf = Buffer.alloc(8 + pairBytes);
        buf.writeUInt16BE(1, 0);
        buf.writeUInt16BE(0, 2);
        buf.writeUInt16BE(0, 4);
        buf.writeUInt16BE(maps.length, 6);
        let offset = 8;
        for (const pairs of maps) {
            buf.writeUInt16BE(pairs.length, offset);
            offset += 2;
            for (const [from, to] of pairs) {
                buf.writeInt16BE(Math.round(from * 16384), offset);
                buf.writeInt16BE(Math.round(to * 16384), offset + 2);
                offset += 4;
            }
        }
        return buf.toString('base64');
    };

    it('parses fvar hidden flag and checks axis order, range, hidden, and avar', () => {
        const fvarB64 = buildFvar([
            { tag: 'wght', min: 100, default: 100, max: 900, hidden: false },
            { tag: 'wdth', min: 75, default: 100, max: 150, hidden: true }
        ]);
        const parsedFvar = parseFvar(fvarB64);
        expect(parsedFvar.axes).toEqual([
            { tag: 'wght', min: 100, default: 100, max: 900, hidden: false },
            { tag: 'wdth', min: 75, default: 100, max: 150, hidden: true }
        ]);

        const avarB64 = buildAvar([
            [
                [-1, -1],
                [0, 0],
                [1, 1]
            ],
            [
                [-1, -1],
                [0, 0],
                [0.5, 0.2],
                [1, 1]
            ]
        ]);
        const parsedAvar = parseAvar(avarB64);
        expect(parsedAvar[1][2][0]).toBeCloseTo(0.5, 3);
        expect(parsedAvar[1][2][1]).toBeCloseTo(0.2, 3);

        const matching = rawFacts({
            model: {
                axes: [
                    {
                        tag: 'wght',
                        min: 100,
                        default: 100,
                        max: 900,
                        hidden: false,
                        map: null
                    },
                    {
                        tag: 'wdth',
                        min: 75,
                        default: 100,
                        max: 150,
                        hidden: true,
                        map: [
                            [75, 75],
                            [100, 100],
                            [125, 110],
                            [150, 150]
                        ]
                    }
                ]
            },
            binary: { tables: { fvar: fvarB64, avar: avarB64 } }
        });
        expect(
            compareBinaryWithModel(matching, defaults).problems.filter(
                (p) => p.startsWith('fvar') || p.startsWith('avar')
            )
        ).toEqual([]);

        const mismatched = rawFacts({
            model: {
                axes: [
                    {
                        tag: 'wght',
                        min: 100,
                        default: 100,
                        max: 900,
                        hidden: false,
                        map: null
                    },
                    {
                        tag: 'wdth',
                        min: 75,
                        default: 100,
                        max: 125,
                        hidden: false,
                        map: [
                            [75, 75],
                            [100, 100],
                            [125, 110],
                            [150, 150]
                        ]
                    }
                ]
            },
            binary: { tables: { fvar: fvarB64 } }
        });
        const axisProblems = compareBinaryWithModel(
            mismatched,
            defaults
        ).problems.filter((p) => p.startsWith('fvar') || p.startsWith('avar'));
        expect(axisProblems).toEqual(
            expect.arrayContaining([
                expect.stringContaining('fvar axis wdth range'),
                expect.stringContaining(
                    'fvar axis wdth hidden=true, model false'
                ),
                expect.stringContaining(
                    'avar missing segment map for axis wdth'
                )
            ])
        );
    });
});

describe('decomposed negative-determinant component winding (seed 43003)', () => {
    it('computes affineTransformDeterminant for DecomposedAffine and 2x2 matrices', () => {
        expect(
            affineTransformDeterminant({
                scale: [1, -0.075],
                rotation: -9.71238898,
                skew: [0, 0]
            })
        ).toBeLessThan(0);
        expect(
            affineTransformDeterminant({
                scale: [-1, -1],
                rotation: 9.42477796,
                skew: [0, 0]
            })
        ).toBeGreaterThan(0);
        expect(affineTransformDeterminant([1, 0, 0, -1, 10, 20])).toBe(-1);
        expect(affineTransformDeterminant([1, 0, 0, 1, 10, 20])).toBe(1);
    });

    it('matches fontir reverse_subpaths winding on decomposed negative-det component without weakening normal winding checks', () => {
        // Exact seed 43003 mixed-glyph component polygon (CW because det < 0):
        // fontir calls reverse_subpaths() on det < 0 (CW -> CCW), then fontbe
        // flips CCW -> CW for glyf, so compiled SVG is CW (-467).
        const cwNodes = [
            { x: 300.48, y: -15.66, nodetype: 'Line' },
            { x: 235.95, y: 2.41, nodetype: 'Line' },
            { x: 237.55, y: 7.81, nodetype: 'Line' },
            { x: 324.01, y: -17.18, nodetype: 'Line' }
        ];
        const compiled = svgContours('M300,-16L236,2L238,8L324,-17Z');
        expect(compiled[0].area).toBeLessThan(0);

        const decomposed = modelContours([
            { closed: true, nodes: cwNodes, decomposedNegativeDet: true }
        ]);
        expect(decomposed[0].area).toBeGreaterThan(0);
        expect(compareContours(decomposed, compiled)).toEqual([]);

        // Normal (non-decomposed) CW contour must STILL be flagged as wrong direction.
        const normalCw = modelContours([{ closed: true, nodes: cwNodes }]);
        expect(normalCw[0].area).toBeLessThan(0);
        expect(compareContours(normalCw, compiled).length).toBeGreaterThan(0);
    });
});

describe('hashDocumentSetWithCache (SY-6)', () => {
    const fakeHash = (calls) => async (bytes) => {
        calls.push(bytes.byteLength);
        let h = 2166136261;
        for (let i = 0; i < bytes.length; i += 1) {
            h ^= bytes[i];
            h = Math.imul(h, 16777619);
        }
        return `${bytes.byteLength}:${(h >>> 0).toString(16).padStart(8, '0')}`;
    };

    it('reuses cached per-shard digests for unchanged Uint8Array references and re-hashes only mutated shards', async () => {
        const cache = new WeakMap();
        const core = new Uint8Array([1, 2, 3, 4]);
        const glyphA = new Uint8Array([10, 20, 30]);
        const glyphB = new Uint8Array([40, 50, 60, 70, 80]);

        const calls1 = [];
        const digest1 = await hashDocumentSetWithCache(
            [
                { documentId: 'glyph:b', bytes: glyphB },
                { documentId: 'font-core', bytes: core },
                { documentId: 'glyph:a', bytes: glyphA }
            ],
            fakeHash(calls1),
            cache
        );
        // 3 shards + 1 manifest hash.
        expect(calls1).toHaveLength(4);

        // Same references in different order: 0 shard re-hashes, only 1 manifest hash, identical digest.
        const calls2 = [];
        const digest2 = await hashDocumentSetWithCache(
            [
                { documentId: 'font-core', bytes: core },
                { documentId: 'glyph:a', bytes: glyphA },
                { documentId: 'glyph:b', bytes: glyphB }
            ],
            fakeHash(calls2),
            cache
        );
        expect(calls2).toHaveLength(1);
        expect(digest2).toBe(digest1);

        // Replacing one shard with a new Uint8Array re-hashes only that shard + manifest.
        const glyphAUpdated = new Uint8Array([10, 20, 99]);
        const calls3 = [];
        const digest3 = await hashDocumentSetWithCache(
            [
                { documentId: 'font-core', bytes: core },
                { documentId: 'glyph:a', bytes: glyphAUpdated },
                { documentId: 'glyph:b', bytes: glyphB }
            ],
            fakeHash(calls3),
            cache
        );
        expect(calls3).toHaveLength(2);
        expect(digest3).not.toBe(digest1);

        // FH-60 isolation: slicing a shard for transfer never detaches/invalidates the cached original.
        const transferCopy = core.slice();
        transferCopy[0] = 255;
        const calls4 = [];
        const digest4 = await hashDocumentSetWithCache(
            [
                { documentId: 'font-core', bytes: core },
                { documentId: 'glyph:a', bytes: glyphAUpdated },
                { documentId: 'glyph:b', bytes: glyphB }
            ],
            fakeHash(calls4),
            cache
        );
        expect(calls4).toHaveLength(1);
        expect(digest4).toBe(digest3);
    });

    it('returns null for empty or null document sets', async () => {
        const calls = [];
        expect(
            await hashDocumentSetWithCache(null, fakeHash(calls))
        ).toBeNull();
        expect(await hashDocumentSetWithCache([], fakeHash(calls))).toBeNull();
        expect(calls).toHaveLength(0);
    });
});

describe('negative default-station width OpenType hmtx clamp (seed 47001)', () => {
    it('accepts hmtx uint16 clamp to 0 and shifted HVAR non-default advances, and still flags wrong advances', () => {
        const base = rawFacts();
        base.model.glyphs[0].stations.M1.width = -7;
        base.model.glyphs[0].stations.M2.width = 391;
        base.binary.outlines['wght=100'] = [
            ...base.binary.outlines['wght=100']
        ];
        base.binary.outlines['wght=900'] = [
            ...base.binary.outlines['wght=900']
        ];
        base.binary.outlines['wght=100'][1] = ['', 0];
        base.binary.outlines['wght=900'][1] = ['', 398];
        expect(
            compareBinaryWithModel(base, {}).problems.filter((p) =>
                p.startsWith('a M')
            )
        ).toEqual([]);

        // Unshifted M2 advance (391 instead of 398) must still fail.
        const unshifted = JSON.parse(JSON.stringify(base));
        unshifted.binary.outlines['wght=900'][1] = ['', 391];
        expect(compareBinaryWithModel(unshifted, {}).problems).toContain(
            'a M2: advance 391, model width 391'
        );

        // Wrong default advance (5 instead of 0) must still fail.
        const wrongDefault = JSON.parse(JSON.stringify(base));
        wrongDefault.binary.outlines['wght=100'][1] = ['', 5];
        expect(compareBinaryWithModel(wrongDefault, {}).problems).toContain(
            'a M1: advance 5, model width -7'
        );
    });
});

describe('OpenType ot_round source width + HVAR quantization bound (seed 76004)', () => {
    it('compares advances against otRound(width) with exact default and ±1 non-default HVAR tolerance', () => {
        const base = rawFacts();
        base.model.axes.push({
            tag: 'slnt',
            min: -12,
            default: 0,
            max: 0
        });
        base.model.stations[0].location = { wght: 100, slnt: 0 };
        base.model.stations[1].location = { wght: 900, slnt: 0 };
        const aGlyph = base.model.glyphs[0];
        aGlyph.stations.M1.location = { wght: 100, slnt: 0 };
        aGlyph.stations.M1.width = 352;
        aGlyph.stations.M2.location = { wght: 900, slnt: 0 };
        aGlyph.stations.M2.width = 515;
        aGlyph.free = [
            {
                location: { wght: 500, slnt: -6 },
                width: 448.75,
                paths: null,
                anchors: []
            }
        ];
        base.binary.outlines = {
            'slnt=0,wght=100': [
                ['', 500],
                ['', 352]
            ],
            'slnt=0,wght=900': [
                ['', 500],
                ['', 515]
            ],
            // fontbe ot_round(448.75)=449, residual delta 449-(352+81.5)=15.5 -> 16,
            // HarfBuzz 352 + round(81.5+16) = 450 (|450 - 449| = 1).
            'slnt=-6,wght=500': {
                1: ['', 450]
            }
        };
        expect(
            compareBinaryWithModel(base, {}).problems.filter((p) =>
                p.startsWith('a ')
            )
        ).toEqual([]);

        // Real 2-unit error above otRound(448.75)=449 must still fail.
        const tooHigh = JSON.parse(JSON.stringify(base));
        tooHigh.binary.outlines['slnt=-6,wght=500'][1] = ['', 451];
        expect(compareBinaryWithModel(tooHigh, {}).problems).toContain(
            'a free slnt=-6,wght=500: advance 451, model width 448.75'
        );

        // Real 2-unit error below otRound(448.75)=449 must still fail.
        const tooLow = JSON.parse(JSON.stringify(base));
        tooLow.binary.outlines['slnt=-6,wght=500'][1] = ['', 447];
        expect(compareBinaryWithModel(tooLow, {}).problems).toContain(
            'a free slnt=-6,wght=500: advance 447, model width 448.75'
        );

        // When model width rounds DOWN (448.25 -> otRound=448), 450 is 2 units off and must fail.
        const roundDown = JSON.parse(JSON.stringify(base));
        roundDown.model.glyphs[0].free[0].width = 448.25;
        expect(compareBinaryWithModel(roundDown, {}).problems).toContain(
            'a free slnt=-6,wght=500: advance 450, model width 448.25'
        );

        // At default location, half-integer width uses exact otRound (floor(x + 0.5)).
        const defaultHalf = JSON.parse(JSON.stringify(base));
        defaultHalf.model.glyphs[0].stations.M1.width = 352.5;
        defaultHalf.binary.outlines['slnt=0,wght=100'][1] = ['', 353];
        expect(
            compareBinaryWithModel(defaultHalf, {}).problems.filter((p) =>
                p.startsWith('a M1')
            )
        ).toEqual([]);
        defaultHalf.binary.outlines['slnt=0,wght=100'][1] = ['', 352];
        expect(compareBinaryWithModel(defaultHalf, {}).problems).toContain(
            'a M1: advance 352, model width 352.5'
        );
    });
});

describe('state machine oracle: transport draining & HTTP outbox phase (FG-4)', () => {
    const runStateMachineCheck = async (transportStates) => {
        const prevCloudPlugin = global.window?.cloudPlugin;
        const prevFontCompilation = global.window?.fontCompilation;
        if (!global.window) {
            global.window = {};
        }
        global.window.fontCompilation = {
            workerDocCacheState: { kind: 'ready' }
        };
        global.window.cloudPlugin = {
            _liveSession: {
                sessionLifecycleState: {
                    kind: 'active',
                    writeAccess: 'writable'
                },
                readyBarrierState: { kind: 'idle' },
                _transportStates: transportStates,
                _desiredDocumentIds: new Set(['font-core']),
                _adapters: new Map(),
                _wal: {
                    health: 'ready',
                    _unpersisted: new Set(),
                    _pendingDeletes: new Set(),
                    _heldStaged: new Set(),
                    pendingCount: 0
                }
            },
            _glyphCatchUpStates: new Map()
        };
        try {
            const fakePage = {
                evaluate: (fn, arg) => fn(arg)
            };
            const res = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            });
            return res.stateMachineIssues ?? [];
        } finally {
            global.window.cloudPlugin = prevCloudPlugin;
            global.window.fontCompilation = prevFontCompilation;
        }
    };

    it('passes when transport outboxes are idle with zero packets', async () => {
        const states = new Map([
            [
                'glyph:a',
                {
                    kind: 'http',
                    outbox: { phase: { kind: 'idle' }, packets: [] }
                }
            ],
            [
                'glyph:b',
                {
                    kind: 'socket',
                    adapter: {},
                    pendingOutbox: { phase: { kind: 'idle' }, packets: [] }
                }
            ]
        ]);
        expect(await runStateMachineCheck(states)).toEqual([]);
    });

    it('flags draining transport and non-idle outbox phases/packets', async () => {
        const states = new Map([
            ['glyph:drain', { kind: 'draining', adapter: {} }],
            [
                'glyph:send',
                {
                    kind: 'http',
                    outbox: {
                        phase: { kind: 'sending', attempts: 0 },
                        packets: [{}]
                    }
                }
            ],
            [
                'glyph:retry',
                {
                    kind: 'http',
                    outbox: {
                        phase: { kind: 'retry-waiting', attempts: 1, timer: 1 },
                        packets: [{}]
                    }
                }
            ],
            [
                'glyph:halt',
                {
                    kind: 'socket',
                    adapter: {},
                    pendingOutbox: {
                        phase: {
                            kind: 'halted',
                            error: new Error('refused')
                        },
                        packets: [{}, {}]
                    }
                }
            ]
        ]);
        expect(await runStateMachineCheck(states)).toEqual([
            'transport[glyph:drain]=draining',
            'transport[glyph:send].outbox=sending',
            'transport[glyph:send].outboxPackets=1',
            'transport[glyph:retry].outbox=retry-waiting',
            'transport[glyph:retry].outboxPackets=1',
            'transport[glyph:halt].outbox=halted(refused)',
            'transport[glyph:halt].outboxPackets=2'
        ]);
    });

    it('supports legacy outbox fields without phase union', async () => {
        const states = new Map([
            [
                'glyph:legacy',
                {
                    kind: 'http',
                    outbox: {
                        sending: false,
                        halted: new Error('legacy-halt'),
                        retryTimer: null,
                        packets: [{}]
                    }
                }
            ]
        ]);
        expect(await runStateMachineCheck(states)).toEqual([
            'transport[glyph:legacy].outbox=halted(legacy-halt)',
            'transport[glyph:legacy].outboxPackets=1'
        ]);
    });

    it('flags non-empty windowSync _heldUntilLoaded, _refusedWhileReadOnly, and _stoppedDocuments (FG-2)', async () => {
        const prevWindowSync = global.window.windowSync;
        const prevFontCompilation = global.window.fontCompilation;
        const prevCloudPlugin = global.window.cloudPlugin;
        global.window.fontCompilation = {
            workerDocCacheState: { kind: 'ready' }
        };
        global.window.cloudPlugin = null;
        try {
            const fakePage = {
                evaluate: (fn, arg) => fn(arg)
            };
            global.window.windowSync = {
                fullStateBootstrapState: { kind: 'applied' },
                mainLivenessState: { kind: 'main' },
                cloudBootstrapGateState: { kind: 'ready' },
                _heldUntilLoaded: { documentIds: () => [] },
                _refusedWhileReadOnly: new Map(),
                _stoppedDocuments: new Set()
            };
            const clean = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            });
            expect(clean.stateMachineIssues).toEqual([]);

            global.window.windowSync = {
                fullStateBootstrapState: { kind: 'applied' },
                mainLivenessState: { kind: 'linked-alive' },
                cloudBootstrapGateState: { kind: 'ready' },
                _heldUntilLoaded: {
                    documentIds: () => ['glyph:g1', 'glyph:g2']
                },
                _refusedWhileReadOnly: new Map([['glyph:g3', [{}]]]),
                _stoppedDocuments: new Set(['glyph:g4'])
            };
            const dirty = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: true }
            });
            expect(dirty.stateMachineIssues).toEqual([
                'windowSync.heldUntilLoaded=2(glyph:g1,glyph:g2)',
                'windowSync.refusedWhileReadOnly=1(glyph:g3)',
                'windowSync.stoppedDocuments=1(glyph:g4)'
            ]);
        } finally {
            global.window.windowSync = prevWindowSync;
            global.window.fontCompilation = prevFontCompilation;
            global.window.cloudPlugin = prevCloudPlugin;
        }
    });

    it('flags unsettled missingGlyphHydration, livePreviewSender, openAsset, overviewHydration, and remoteCascadePreview states (FG-4)', async () => {
        const prevWindowSync = global.window.windowSync;
        const prevFontCompilation = global.window.fontCompilation;
        const prevCloudPlugin = global.window.cloudPlugin;
        const prevCascade = global.window.remoteCascadePreview;
        global.window.fontCompilation = {
            workerDocCacheState: { kind: 'ready' }
        };
        try {
            const fakePage = {
                evaluate: (fn, arg) => fn(arg)
            };
            global.window.windowSync = {
                fullStateBootstrapState: { kind: 'applied' },
                mainLivenessState: { kind: 'main' },
                cloudBootstrapGateState: { kind: 'ready' },
                missingGlyphHydrationState: { kind: 'idle' },
                livePreviewSenderState: { kind: 'idle' },
                _heldUntilLoaded: { documentIds: () => [] },
                _refusedWhileReadOnly: new Map(),
                _stoppedDocuments: new Set()
            };
            global.window.cloudPlugin = {
                _openAssetState: { kind: 'idle', generation: 1 },
                overviewHydrationState: { kind: 'idle' }
            };
            global.window.remoteCascadePreview = {
                lifecycleState: {
                    kind: 'active',
                    timer: { kind: 'idle' },
                    pending: new Map(),
                    toCheck: new Set()
                }
            };
            const clean = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            });
            expect(clean.stateMachineIssues).toEqual([]);

            global.window.windowSync.missingGlyphHydrationState = {
                kind: 'retry-waiting',
                attempt: 1
            };
            global.window.windowSync.livePreviewSenderState = {
                kind: 'active',
                previewId: 'p1',
                lastAt: 1,
                committed: false
            };
            global.window.cloudPlugin._openAssetState = {
                kind: 'retrying',
                assetId: 'a1'
            };
            global.window.cloudPlugin.overviewHydrationState = {
                kind: 'hydrating',
                generation: 1
            };
            global.window.remoteCascadePreview = {
                lifecycleState: {
                    kind: 'active',
                    timer: { kind: 'armed' },
                    pending: new Map([['a/M1', {}]]),
                    toCheck: new Set(['a', 'b'])
                }
            };
            const dirty = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            });
            expect(dirty.stateMachineIssues).toEqual([
                'windowSync.missingGlyphHydration=retry-waiting',
                'windowSync.livePreviewSender=active',
                'remoteCascadePreview.timer=armed',
                'remoteCascadePreview.pending=1',
                'remoteCascadePreview.toCheck=2',
                'cloudPlugin.openAsset=retrying',
                'cloudPlugin.overviewHydration=hydrating'
            ]);
        } finally {
            global.window.windowSync = prevWindowSync;
            global.window.fontCompilation = prevFontCompilation;
            global.window.cloudPlugin = prevCloudPlugin;
            global.window.remoteCascadePreview = prevCascade;
        }
    });

    it('flags unsettled Cycle 49 FG-3 explicit state machines (credentialRefresh, wal.dbState, catalogSync, residentClosure, initialSync, glyphRevisionFeed, storeFontJson, replaceFlush, workerRuntime, windowSync flushes)', async () => {
        const prevWindowSync = global.window.windowSync;
        const prevFontCompilation = global.window.fontCompilation;
        const prevCloudPlugin = global.window.cloudPlugin;
        try {
            const fakePage = {
                evaluate: (fn, arg) => fn(arg)
            };
            global.window.fontCompilation = {
                workerDocCacheState: { kind: 'ready' },
                docSyncChainState: { kind: 'idle' },
                storeFontJsonState: { kind: 'stored', fingerprint: 'abc' },
                replaceFlushState: { kind: 'idle' },
                workerRuntimeState: { kind: 'ready' }
            };
            global.window.windowSync = {
                fullStateBootstrapState: { kind: 'applied' },
                mainLivenessState: { kind: 'main' },
                cloudBootstrapGateState: { kind: 'ready' },
                _outboundFlush: { kind: 'idle', queue: [] },
                _inboundFlush: { kind: 'idle', queue: [] }
            };
            global.window.cloudPlugin = {
                _openAssetState: { kind: 'idle', generation: 1 },
                overviewHydrationState: { kind: 'idle' },
                catalogSyncState: { kind: 'idle', queuedTarget: null },
                residentClosureState: { kind: 'idle' },
                _liveSession: {
                    sessionLifecycleState: {
                        kind: 'active',
                        writeAccess: 'writable'
                    },
                    readyBarrierState: { kind: 'idle' },
                    credentialRefreshState: { kind: 'idle', fetchedAt: 1 },
                    walLoadState: { kind: 'loaded' },
                    _adapters: new Map([
                        [
                            'font-core',
                            {
                                connectionLifecycleState: { kind: 'live' },
                                outboundQueueState: { kind: 'idle' },
                                initialSyncState: { kind: 'synced' },
                                glyphRevisionFeedState: {
                                    kind: 'live',
                                    seq: 5,
                                    requestInFlight: false
                                }
                            }
                        ],
                        [
                            'glyph:g1',
                            {
                                connectionLifecycleState: { kind: 'live' },
                                outboundQueueState: { kind: 'idle' },
                                initialSyncState: { kind: 'synced' },
                                // Non-core adapters stay collecting-snapshot; must not be flagged.
                                glyphRevisionFeedState: {
                                    kind: 'collecting-snapshot',
                                    seq: 0,
                                    requestInFlight: false
                                }
                            }
                        ]
                    ]),
                    _wal: {
                        health: 'ready',
                        dbState: { kind: 'open', generation: 1 },
                        lifecycleState: { kind: 'ready', loaded: true },
                        pendingCount: 0
                    }
                }
            };
            const clean = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            });
            expect(clean.stateMachineIssues).toEqual([]);

            // Dirty every newly added state machine.
            global.window.fontCompilation.storeFontJsonState = {
                kind: 'storing'
            };
            global.window.fontCompilation.replaceFlushState = {
                kind: 'flushing'
            };
            global.window.fontCompilation.workerRuntimeState = {
                kind: 'failed'
            };
            global.window.windowSync._outboundFlush = {
                kind: 'scheduled',
                queue: [{}]
            };
            global.window.windowSync._inboundFlush = {
                kind: 'idle',
                queue: [{}, {}]
            };
            global.window.cloudPlugin.catalogSyncState = {
                kind: 'draining',
                queuedTarget: { assetId: 'a1' }
            };
            global.window.cloudPlugin.residentClosureState = {
                kind: 'exhausted-offline',
                attempts: 4
            };
            global.window.cloudPlugin._liveSession.credentialRefreshState = {
                kind: 'refreshing'
            };
            global.window.cloudPlugin._liveSession._adapters.get(
                'font-core'
            ).initialSyncState = { kind: 'halted' };
            global.window.cloudPlugin._liveSession._adapters.get(
                'font-core'
            ).glyphRevisionFeedState = {
                kind: 'live',
                seq: 5,
                requestInFlight: true
            };
            global.window.cloudPlugin._liveSession._wal.dbState = {
                kind: 'opening',
                generation: 2
            };

            const dirty = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            });
            expect(dirty.stateMachineIssues).toEqual([
                'storeFontJsonState=storing',
                'replaceFlushState=flushing',
                'workerRuntimeState=failed',
                'windowSync.outboundFlush=scheduled(1)',
                'windowSync.inboundFlush=idle(2)',
                'cloudPlugin.catalogSync=draining(queued)',
                'cloudPlugin.residentClosure=exhausted-offline',
                'credentialRefresh=refreshing',
                'adapter[font-core].initialSync=halted',
                'adapter[font-core].glyphRevisionFeed=in-flight',
                'wal.dbState=opening'
            ]);
        } finally {
            global.window.windowSync = prevWindowSync;
            global.window.fontCompilation = prevFontCompilation;
            global.window.cloudPlugin = prevCloudPlugin;
        }
    });
});

describe('SY-6 TrueType composite per-glyph outline digest cache', () => {
    function makeSimpleGlyph(tagByte) {
        // 12-byte simple glyph header (numberOfContours = 1) + 2 body bytes.
        const buf = new Uint8Array(12);
        const view = new DataView(buf.buffer);
        view.setInt16(0, 1, false);
        buf[10] = tagByte;
        buf[11] = tagByte ^ 0x55;
        return buf;
    }

    function makeCompositeGlyph(components) {
        // Each component: { gid, flags, extraBytes }
        let size = 10;
        for (const c of components) {
            size += 4 + (c.extraBytes ?? 2);
        }
        const buf = new Uint8Array(size);
        const view = new DataView(buf.buffer);
        view.setInt16(0, -1, false); // numberOfContours < 0 => composite
        let pos = 10;
        for (let i = 0; i < components.length; i += 1) {
            const c = components[i];
            const more = i < components.length - 1 ? 0x0020 : 0;
            view.setUint16(pos, (c.flags ?? 0) | more, false);
            view.setUint16(pos + 2, c.gid, false);
            pos += 4 + (c.extraBytes ?? 2);
        }
        return buf;
    }

    function buildTables({
        glyphs,
        advances,
        gvarGlyphBytes,
        cff = null,
        cff2 = null
    }) {
        const numGlyphs = glyphs.length;
        const offsets = [0];
        let totalGlyf = 0;
        for (const g of glyphs) {
            totalGlyf += g.byteLength;
            offsets.push(totalGlyf);
        }
        const glyf = new Uint8Array(totalGlyf);
        for (let i = 0; i < numGlyphs; i += 1) {
            glyf.set(glyphs[i], offsets[i]);
        }
        const loca = new Uint8Array((numGlyphs + 1) * 4);
        const locaView = new DataView(loca.buffer);
        for (let i = 0; i <= numGlyphs; i += 1) {
            locaView.setUint32(i * 4, offsets[i], false);
        }
        const hhea = new Uint8Array(36);
        new DataView(hhea.buffer).setUint16(34, numGlyphs, false);
        const hmtx = new Uint8Array(numGlyphs * 4);
        const hmtxView = new DataView(hmtx.buffer);
        for (let i = 0; i < numGlyphs; i += 1) {
            hmtxView.setUint16(i * 4, advances[i] ?? 500, false);
            hmtxView.setInt16(i * 4 + 2, 10, false);
        }
        let gvar = null;
        if (gvarGlyphBytes) {
            const offsetsBytes = (numGlyphs + 1) * 4;
            const dataArrayOffset = 20 + offsetsBytes;
            let totalGvar = 0;
            const gOffsets = [0];
            for (const b of gvarGlyphBytes) {
                totalGvar += b.byteLength;
                gOffsets.push(totalGvar);
            }
            gvar = new Uint8Array(dataArrayOffset + totalGvar);
            const gView = new DataView(gvar.buffer);
            gView.setUint16(0, 1, false); // major
            gView.setUint16(2, 0, false); // minor
            gView.setUint16(4, 1, false); // axisCount
            gView.setUint16(6, 0, false); // sharedTupleCount
            gView.setUint32(8, dataArrayOffset, false); // sharedTuplesOffset
            gView.setUint16(12, numGlyphs, false);
            gView.setUint16(14, 1, false); // flags: long offsets
            gView.setUint32(16, dataArrayOffset, false);
            for (let i = 0; i <= numGlyphs; i += 1) {
                gView.setUint32(20 + i * 4, gOffsets[i], false);
            }
            for (let i = 0; i < numGlyphs; i += 1) {
                gvar.set(gvarGlyphBytes[i], dataArrayOffset + gOffsets[i]);
            }
        }
        return {
            glyf,
            loca,
            hmtx,
            hhea,
            gvar,
            cff,
            cff2,
            numGlyphs,
            indexToLocFormat: 1
        };
    }

    it('caches direct and nested composites and invalidates on transitive component glyf/gvar/hmtx edits', () => {
        // gid 0 = simple base, gid 1 = simple mark, gid 2 = composite(0, 1), gid 3 = nested composite(2)
        const baseTables = buildTables({
            glyphs: [
                makeSimpleGlyph(1),
                makeSimpleGlyph(2),
                makeCompositeGlyph([
                    { gid: 0, flags: 0x0001, extraBytes: 4 },
                    { gid: 1, flags: 0x0008, extraBytes: 4 }
                ]),
                makeCompositeGlyph([{ gid: 2, flags: 0x0000, extraBytes: 2 }])
            ],
            advances: [500, 0, 500, 500],
            gvarGlyphBytes: [
                new Uint8Array([1, 2]),
                new Uint8Array([3, 4]),
                new Uint8Array([5]),
                new Uint8Array([6])
            ]
        });
        const readerA = createTrueTypeGlyphDigestReader(baseTables);
        expect(readerA).not.toBeNull();
        const d2Before = readerA(2);
        const d3Before = readerA(3);
        expect(d2Before).toContain('|c:');
        expect(d3Before).toContain('|c:');
        // Unchanged re-read matches identically.
        expect(createTrueTypeGlyphDigestReader(baseTables)(3)).toBe(d3Before);

        // Mutating leaf component gid 0's glyf invalidates both gid 2 and nested gid 3.
        const editedGlyf = buildTables({
            glyphs: [
                makeSimpleGlyph(99),
                makeSimpleGlyph(2),
                makeCompositeGlyph([
                    { gid: 0, flags: 0x0001, extraBytes: 4 },
                    { gid: 1, flags: 0x0008, extraBytes: 4 }
                ]),
                makeCompositeGlyph([{ gid: 2, flags: 0x0000, extraBytes: 2 }])
            ],
            advances: [500, 0, 500, 500],
            gvarGlyphBytes: [
                new Uint8Array([1, 2]),
                new Uint8Array([3, 4]),
                new Uint8Array([5]),
                new Uint8Array([6])
            ]
        });
        const readerGlyf = createTrueTypeGlyphDigestReader(editedGlyf);
        expect(readerGlyf(2)).not.toBe(d2Before);
        expect(readerGlyf(3)).not.toBe(d3Before);

        // Mutating leaf component gid 1's gvar invalidates nested gid 3.
        const editedGvar = buildTables({
            glyphs: [
                makeSimpleGlyph(1),
                makeSimpleGlyph(2),
                makeCompositeGlyph([
                    { gid: 0, flags: 0x0001, extraBytes: 4 },
                    { gid: 1, flags: 0x0008, extraBytes: 4 }
                ]),
                makeCompositeGlyph([{ gid: 2, flags: 0x0000, extraBytes: 2 }])
            ],
            advances: [500, 0, 500, 500],
            gvarGlyphBytes: [
                new Uint8Array([1, 2]),
                new Uint8Array([3, 99]),
                new Uint8Array([5]),
                new Uint8Array([6])
            ]
        });
        expect(createTrueTypeGlyphDigestReader(editedGvar)(3)).not.toBe(
            d3Before
        );

        // Mutating leaf component gid 0's hmtx advance invalidates nested gid 3.
        const editedHmtx = buildTables({
            glyphs: [
                makeSimpleGlyph(1),
                makeSimpleGlyph(2),
                makeCompositeGlyph([
                    { gid: 0, flags: 0x0001, extraBytes: 4 },
                    { gid: 1, flags: 0x0008, extraBytes: 4 }
                ]),
                makeCompositeGlyph([{ gid: 2, flags: 0x0000, extraBytes: 2 }])
            ],
            advances: [620, 0, 500, 500],
            gvarGlyphBytes: [
                new Uint8Array([1, 2]),
                new Uint8Array([3, 4]),
                new Uint8Array([5]),
                new Uint8Array([6])
            ]
        });
        expect(createTrueTypeGlyphDigestReader(editedHmtx)(3)).not.toBe(
            d3Before
        );
    });

    it('fails safe to null on cyclic composites, malformed records, and CFF/CFF2 fonts', () => {
        // 2-node cycle: gid 0 -> gid 1 -> gid 0; self-cycle: gid 2 -> gid 2.
        const cyclicTables = buildTables({
            glyphs: [
                makeCompositeGlyph([{ gid: 1, flags: 0, extraBytes: 2 }]),
                makeCompositeGlyph([{ gid: 0, flags: 0, extraBytes: 2 }]),
                makeCompositeGlyph([{ gid: 2, flags: 0, extraBytes: 2 }])
            ],
            advances: [500, 500, 500]
        });
        const cyclicReader = createTrueTypeGlyphDigestReader(cyclicTables);
        expect(cyclicReader(0)).toBeNull();
        expect(cyclicReader(1)).toBeNull();
        expect(cyclicReader(2)).toBeNull();

        // Malformed: truncated composite header (< 10 bytes), out-of-range component GID,
        // and conflicting transform flags (WE_HAVE_A_SCALE | WE_HAVE_AN_X_AND_Y_SCALE).
        const truncatedComposite = new Uint8Array(6);
        new DataView(truncatedComposite.buffer).setInt16(0, -1, false);
        const malformedTables = buildTables({
            glyphs: [
                makeSimpleGlyph(1),
                truncatedComposite,
                makeCompositeGlyph([{ gid: 99, flags: 0, extraBytes: 2 }]),
                makeCompositeGlyph([
                    { gid: 0, flags: 0x0008 | 0x0040, extraBytes: 6 }
                ])
            ],
            advances: [500, 500, 500, 500]
        });
        const malformedReader =
            createTrueTypeGlyphDigestReader(malformedTables);
        expect(malformedReader(0)).not.toBeNull();
        expect(malformedReader(1)).toBeNull();
        expect(malformedReader(2)).toBeNull();
        expect(malformedReader(3)).toBeNull();

        // CFF / CFF2 fonts always fail safe to null.
        expect(
            createTrueTypeGlyphDigestReader(
                buildTables({
                    glyphs: [makeSimpleGlyph(1)],
                    advances: [500],
                    cff: new Uint8Array([1])
                })
            )
        ).toBeNull();
        expect(
            createTrueTypeGlyphDigestReader(
                buildTables({
                    glyphs: [makeSimpleGlyph(1)],
                    advances: [500],
                    cff2: new Uint8Array([1])
                })
            )
        ).toBeNull();
    });
});

describe('Cycle 48 state machine oracle expansion (SY-6 / FG-3)', () => {
    const withWindowState = async (overrides, fn) => {
        const keys = [
            'fontCompilation',
            'patchSyncEngine',
            'windowSync',
            'cloudPlugin',
            'getUndoRedoLifecycleState',
            'getCatchUpRefreshState'
        ];
        if (!global.window) {
            global.window = {};
        }
        const prev = Object.fromEntries(keys.map((k) => [k, global.window[k]]));
        global.window.fontCompilation = {
            workerDocCacheState: { kind: 'ready' },
            docSyncChainState: { kind: 'idle', epoch: 1 },
            ...(overrides.fontCompilation ?? {})
        };
        global.window.patchSyncEngine = {
            transactionState: { kind: 'idle' },
            retiredLayoutForwardState: { kind: 'idle' },
            historyReplaySessionState: { kind: 'idle' },
            _heldGlyphRevisions: new Map(),
            _glyphRevisionsAwaitingFetch: new Map(),
            _lateGlyphRevisionsAwaitingFetch: new Map(),
            hasResidentGlyphDocument: () => true,
            glyphCatchUpGuardCount: 0,
            _cloudDeliveryGates: new Map(),
            _heldStageChains: new Map(),
            _cloudEmitPersistsInFlight: 0,
            _glyphEvictionSuspendDepth: 0,
            _afterSyncDeferDepth: 0,
            _catalogDeferDepth: 0,
            _commitDepth: 0,
            _liveGlyphLruOrder: new Set(['g1', 'g2']),
            ...(overrides.patchSyncEngine ?? {})
        };
        global.window.windowSync = {
            mainLivenessState: { kind: 'main' },
            cloudBootstrapGateState: { kind: 'ready' },
            _pendingHistoryTakeBacks: [],
            _hydrationRequests: new Map(),
            snapshotSendState: { kind: 'idle' },
            ...(overrides.windowSync ?? {})
        };
        global.window.cloudPlugin = {
            _liveSession: {
                sessionLifecycleState: {
                    kind: 'active',
                    writeAccess: 'writable'
                },
                readyBarrierState: { kind: 'idle' },
                walLoadState: { kind: 'loaded' },
                _sessionErrors: new Map(),
                _transportStates: new Map(),
                _desiredDocumentIds: new Set(['font-core']),
                _adapters: new Map(),
                _wal: {
                    health: 'ready',
                    lifecycleState: { kind: 'ready', loaded: true },
                    _unpersisted: new Set(),
                    _pendingDeletes: new Set(),
                    _heldStaged: new Set(),
                    pendingCount: 0
                },
                ...(overrides.liveSession ?? {})
            },
            _glyphCatchUpStates: new Map()
        };
        global.window.getUndoRedoLifecycleState =
            overrides.getUndoRedoLifecycleState;
        global.window.getCatchUpRefreshState = overrides.getCatchUpRefreshState;
        try {
            const fakePage = {
                evaluate: (evalFn, arg) => evalFn(arg)
            };
            const res = await collectBinaryFacts(fakePage, {
                skipBinary: true,
                onlyStateMachines: {
                    expectLinked: overrides.expectLinked === true
                }
            });
            return fn(res.stateMachineIssues ?? []);
        } finally {
            for (const k of keys) {
                global.window[k] = prev[k];
            }
        }
    };

    it('passes when all expanded state machines are quiescent and ignores sparse non-resident awaiting revisions', async () => {
        await withWindowState(
            {
                patchSyncEngine: {
                    _glyphRevisionsAwaitingFetch: new Map([
                        ['evicted-1', 'rev-1']
                    ]),
                    _lateGlyphRevisionsAwaitingFetch: new Map([
                        ['evicted-2', 'rev-2']
                    ]),
                    hasResidentGlyphDocument: () => false
                },
                getUndoRedoLifecycleState: () => ({ kind: 'idle' }),
                getCatchUpRefreshState: () => ({ kind: 'idle' })
            },
            (issues) => {
                expect(issues).toEqual([]);
            }
        );
    });

    it('flags leaked or terminal state machine conditions across sync, compile, windowSync, and WAL', async () => {
        const oversizeLru = new Set(
            Array.from({ length: 65 }, (_, i) => `g${i}`)
        );
        await withWindowState(
            {
                fontCompilation: {
                    docSyncChainState: { kind: 'failed', epoch: 1 }
                },
                patchSyncEngine: {
                    transactionState: { kind: 'local' },
                    retiredLayoutForwardState: { kind: 'holding' },
                    historyReplaySessionState: { kind: 'replaying' },
                    _heldGlyphRevisions: new Map([['k1', {}]]),
                    _glyphRevisionsAwaitingFetch: new Map([
                        ['res-1', new Set(['rev-1'])],
                        ['res-2', new Set(['rev-3'])],
                        ['sparse-1', new Set(['rev-2'])]
                    ]),
                    hasResidentGlyphDocument: (docId) =>
                        docId === 'glyph:res-1' || docId === 'glyph:res-2',
                    glyphCatchUpGuardCount: 2,
                    _cloudDeliveryGates: new Map([['glyph:a', {}]]),
                    _heldStageChains: new Map([['glyph:a', {}]]),
                    _cloudEmitPersistsInFlight: 2,
                    _glyphEvictionSuspendDepth: 1,
                    _afterSyncDeferDepth: 1,
                    _catalogDeferDepth: 2,
                    _commitDepth: 1,
                    _liveGlyphLruOrder: oversizeLru
                },
                windowSync: {
                    _pendingHistoryTakeBacks: [{ id: 'tb-1' }],
                    _hydrationRequests: new Map([['req-1', {}]]),
                    snapshotSendState: { kind: 'sending' }
                },
                liveSession: {
                    walLoadState: { kind: 'retry-scheduled' },
                    _sessionErrors: new Map([['http:glyph:a', 'err']]),
                    _wal: {
                        health: 'ready',
                        lifecycleState: { kind: 'ready', loaded: false },
                        _unpersisted: new Set(),
                        _pendingDeletes: new Set(),
                        _heldStaged: new Set(),
                        pendingCount: 0
                    }
                },
                getUndoRedoLifecycleState: () => ({ kind: 'running' }),
                getCatchUpRefreshState: () => ({ kind: 'coalescing' })
            },
            (issues) => {
                expect(issues).toEqual(
                    expect.arrayContaining([
                        'docSyncChainState=failed',
                        'patchSync.tx=local',
                        'patchSync.retiredLayoutForward=holding',
                        'patchSync.historyReplay=replaying',
                        'patchSync.heldGlyphRevisions=1',
                        'patchSync.revisionsAwaitingFetch=2(res-1,res-2)',
                        'patchSync.catchUpGuards=2',
                        'patchSync.cloudDeliveryGates=1',
                        'patchSync.heldStageChains=1',
                        'patchSync.cloudEmitPersistsInFlight=2',
                        'patchSync._glyphEvictionSuspendDepth=1',
                        'patchSync._afterSyncDeferDepth=1',
                        'patchSync._catalogDeferDepth=2',
                        'patchSync._commitDepth=1',
                        'patchSync.liveGlyphLru=65',
                        'windowSync.pendingHistoryTakeBacks=1',
                        'windowSync.hydrationRequests=1',
                        'windowSync.snapshotSend=sending',
                        'walLoadState=retry-scheduled',
                        'sessionErrors=1(http:glyph:a)',
                        'wal.loaded=false',
                        'undoRedoLifecycle=running',
                        'catchUpRefresh=coalescing'
                    ])
                );
            }
        );
    });
});

describe('Cycle 48 overview tile binary digest mode (FG-5)', () => {
    const encodeBinaryOutlines = (glyphs) => {
        const encoder = new TextEncoder();
        const parts = [];
        let total = 4;
        for (const g of glyphs) {
            const nameBytes = encoder.encode(g.name);
            const cmdBytes = new Uint8Array(g.cmds);
            const size =
                2 + nameBytes.length + 21 + 2 + (1 + 4 + cmdBytes.length);
            parts.push({ nameBytes, width: g.width, cmdBytes, size });
            total += size;
        }
        const buf = new ArrayBuffer(total);
        const view = new DataView(buf);
        const out = new Uint8Array(buf);
        view.setUint32(0, glyphs.length, true);
        let pos = 4;
        for (const part of parts) {
            view.setUint16(pos, part.nameBytes.length, true);
            pos += 2;
            out.set(part.nameBytes, pos);
            pos += part.nameBytes.length;
            view.setFloat32(pos, part.width, true);
            pos += 21;
            view.setUint16(pos, 1, true);
            pos += 2;
            out[pos] = 1;
            pos += 1;
            view.setUint32(pos, part.cmdBytes.length, true);
            pos += 4;
            out.set(part.cmdBytes, pos);
            pos += part.cmdBytes.length;
        }
        return buf;
    };

    it('uses getGlyphOutlinesBinary in digest mode, reuses atTileBinaryDigests on same location, and keeps JSON in state mode', async () => {
        if (!global.window) {
            global.window = {};
        }
        const prevFontCompilation = global.window.fontCompilation;
        const prevOverview = global.window.glyphOverviewInstance;
        const prevCache = global.window.__fuzzLastFixedOutlinesHash;
        delete global.window.__fuzzLastFixedOutlinesHash;

        const calls = [];
        const binaryBuf = encodeBinaryOutlines([
            { name: 'a', width: 500, cmds: [1, 2, 3, 4] }
        ]);
        global.window.fontCompilation = {
            sendMessage: async (msg) => {
                calls.push(msg.type);
                if (msg.type === 'getGlyphOutlinesBinary') {
                    return {
                        buffer: binaryBuf.slice(0),
                        byteOffset: 0,
                        byteLength: binaryBuf.byteLength
                    };
                }
                if (msg.type === 'getGlyphOutlines') {
                    return {
                        outlinesJson: JSON.stringify([
                            { name: 'a', width: 500, shapes: [] }
                        ])
                    };
                }
                throw new Error(`unexpected ${msg.type}`);
            }
        };
        global.window.glyphOverviewInstance = {
            currentLocation: { wght: 550 },
            tiles: new Map([
                [
                    'a',
                    {
                        glyphName: 'a',
                        cachedData: {
                            __compiledTileGlyph: true,
                            geometryDigest: 'bin:500:1:00000000'
                        }
                    }
                ]
            ])
        };
        try {
            const fakePage = { evaluate: (fn, arg) => fn(arg) };
            // 1. Same location in digest mode: only 1 binary RPC, 0 JSON RPCs.
            const first = await collectBinaryFacts(fakePage, {
                onlyTiles: true,
                readTiles: {
                    glyphNames: ['a'],
                    fixedLocation: { wght: 550 },
                    mode: 'digest'
                }
            });
            expect(calls).toEqual(['getGlyphOutlinesBinary']);
            expect(first.tiles?.staleNames).toEqual(['a']);

            // Set matching geometryDigest so tile is clean and produces outlinesHash.
            calls.length = 0;
            global.window.glyphOverviewInstance.tiles.get(
                'a'
            ).cachedData.geometryDigest = undefined;
            const clean = await collectBinaryFacts(fakePage, {
                onlyTiles: true,
                readTiles: {
                    glyphNames: ['a'],
                    fixedLocation: { wght: 550 },
                    mode: 'digest'
                }
            });
            expect(calls).toEqual(['getGlyphOutlinesBinary']);
            expect(clean.tiles?.staleNames).toEqual([]);
            expect(typeof clean.tiles?.outlinesHash).toBe('string');

            // 2. onlyFixedOutlines in digest mode also uses binary and matches hash.
            calls.length = 0;
            const fixedOnly = await collectBinaryFacts(fakePage, {
                onlyTiles: true,
                readTiles: {
                    glyphNames: ['a'],
                    fixedLocation: { wght: 550 },
                    onlyFixedOutlines: true,
                    mode: 'digest'
                }
            });
            expect(calls).toEqual(['getGlyphOutlinesBinary']);
            expect(fixedOnly.tiles?.outlinesHash).toBe(
                clean.tiles?.outlinesHash
            );

            // 3. state mode still uses JSON getGlyphOutlines for diff reporting.
            calls.length = 0;
            const stateMode = await collectBinaryFacts(fakePage, {
                onlyTiles: true,
                readTiles: {
                    glyphNames: ['a'],
                    fixedLocation: { wght: 550 },
                    onlyFixedOutlines: true,
                    mode: 'state'
                }
            });
            expect(calls).toEqual(['getGlyphOutlines']);
            expect(stateMode.tiles?.state).toEqual([
                {
                    name: 'a',
                    tileStale: false,
                    outline: JSON.stringify({ shapes: [], width: 500 })
                }
            ]);
        } finally {
            global.window.fontCompilation = prevFontCompilation;
            global.window.glyphOverviewInstance = prevOverview;
            global.window.__fuzzLastFixedOutlinesHash = prevCache;
        }
    });
});

describe('Cycle 50 M49 state-machine oracle & compile-readiness checks (FG-3 / FG-5)', () => {
    const withWindowState = async (overrides, fn) => {
        if (!global.window) {
            global.window = {};
        }
        const keys = [
            'cloudPlugin',
            'fontManager',
            'fontCompilation',
            'autoCompileManager',
            'glyphCanvas',
            'glyphOverviewInstance',
            'patchSyncEngine',
            'windowSync',
            'remoteCascadePreview',
            'currentFontModel',
            'fontInfoManager',
            'compiledEditFunnel',
            'getDeferredFullCompileState',
            'getFontOpenSessionState'
        ];
        const prev = Object.fromEntries(keys.map((k) => [k, global.window[k]]));
        for (const k of keys) {
            if (k in overrides) {
                global.window[k] = overrides[k];
            } else {
                delete global.window[k];
            }
        }
        try {
            const fakePage = { evaluate: (evalFn, arg) => evalFn(arg) };
            return await fn(fakePage);
        } finally {
            for (const k of keys) {
                if (prev[k] === undefined) {
                    delete global.window[k];
                } else {
                    global.window[k] = prev[k];
                }
            }
        }
    };

    it('reports all 9 M49 explicit state machines via _transportStates (without _adapters shim) and passes when settled', async () => {
        const cleanResult = await withWindowState(
            {
                cloudPlugin: {
                    _liveSession: {
                        sessionLifecycleState: {
                            kind: 'active',
                            writeAccess: 'writable'
                        },
                        _transportStates: new Map([
                            [
                                'font-core',
                                {
                                    kind: 'socket',
                                    adapter: {
                                        connectionLifecycleState: {
                                            kind: 'live'
                                        },
                                        outboundQueueState: { kind: 'idle' },
                                        initialSyncState: { kind: 'synced' },
                                        transferActivityState: { kind: 'idle' },
                                        workerRebaselineState: {
                                            kind: 'idle',
                                            syncGeneration: 1,
                                            needsVisibleRebaseline: false
                                        },
                                        glyphRevisionFeedState: {
                                            kind: 'live',
                                            requestInFlight: false
                                        }
                                    }
                                }
                            ]
                        ])
                    }
                },
                fontManager: {
                    workerMirrorState: { kind: 'synced' },
                    cloudPersistFailureState: { kind: 'ok' },
                    cloudBadgeDelayState: { kind: 'idle' },
                    fusedPreviewOverlayState: { kind: 'empty' },
                    editingCompileRunnerState: {
                        kind: 'idle',
                        lastSkippedNotReady: false
                    }
                },
                autoCompileManager: {
                    getStatus: () => ({
                        isCompiling: false,
                        loopRunning: false,
                        isCurrentRequestFailureLatched: false
                    })
                },
                glyphCanvas: {
                    outlineEditor: {
                        keyboardPreviewCommitState: {
                            kind: 'idle',
                            guard: null,
                            sidebearingActive: false
                        },
                        _sidebearingPreviewGate: { state: { kind: 'idle' } },
                        _anchorPreviewGate: { state: { kind: 'idle' } },
                        _outlinePreviewGate: { state: { kind: 'idle' } }
                    }
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(cleanResult.stateMachineIssues).toEqual([]);

        const dirtyResult = await withWindowState(
            {
                cloudPlugin: {
                    _liveSession: {
                        sessionLifecycleState: {
                            kind: 'active',
                            writeAccess: 'writable'
                        },
                        _transportStates: new Map([
                            [
                                'font-core',
                                {
                                    kind: 'socket',
                                    adapter: {
                                        connectionLifecycleState: {
                                            kind: 'live'
                                        },
                                        outboundQueueState: { kind: 'idle' },
                                        initialSyncState: { kind: 'synced' },
                                        transferActivityState: {
                                            kind: 'active'
                                        },
                                        workerRebaselineState: {
                                            kind: 'idle',
                                            syncGeneration: 2,
                                            needsVisibleRebaseline: true
                                        },
                                        glyphRevisionFeedState: {
                                            kind: 'live',
                                            requestInFlight: false
                                        }
                                    }
                                }
                            ],
                            [
                                'glyph:g1',
                                {
                                    kind: 'socket',
                                    adapter: {
                                        connectionLifecycleState: {
                                            kind: 'live'
                                        },
                                        outboundQueueState: { kind: 'idle' },
                                        initialSyncState: { kind: 'synced' },
                                        workerRebaselineState: {
                                            kind: 'seeding-worker'
                                        }
                                    }
                                }
                            ]
                        ])
                    }
                },
                fontManager: {
                    workerMirrorState: { kind: 'quarantined', reason: 'test' },
                    cloudPersistFailureState: { kind: 'failed' },
                    cloudBadgeDelayState: { kind: 'armed' },
                    fusedPreviewOverlayState: { kind: 'staged' },
                    editingCompileRunnerState: {
                        kind: 'running',
                        lastSkippedNotReady: true
                    }
                },
                autoCompileManager: {
                    getStatus: () => ({
                        isCompiling: false,
                        loopRunning: false,
                        isCurrentRequestFailureLatched: true
                    })
                },
                glyphCanvas: {
                    outlineEditor: {
                        keyboardPreviewCommitState: {
                            kind: 'idle',
                            guard: { glyphName: 'a' },
                            sidebearingActive: false
                        },
                        _sidebearingPreviewGate: { state: { kind: 'pending' } },
                        _anchorPreviewGate: { state: { kind: 'idle' } },
                        _outlinePreviewGate: { state: { kind: 'pending' } }
                    }
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(dirtyResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'adapter[font-core].transferActivity=active',
                'adapter[font-core].workerRebaseline=needs-visible-rebaseline',
                'adapter[glyph:g1].workerRebaseline=seeding-worker',
                'fontManager.workerMirror=quarantined',
                'fontManager.cloudPersistFailure=failed',
                'fontManager.cloudBadgeDelay=armed',
                'fontManager.fusedPreviewOverlay=staged',
                'fontManager.editingCompileRunner=running',
                'fontManager.editingCompileRunner.lastSkippedNotReady=true',
                'CompileRunnerState=failed-latched',
                'outlineEditor.keyboardPreviewCommit=idle(dirty)',
                'outlineEditor.sidebearingPreviewGate=pending',
                'outlineEditor.outlinePreviewGate=pending'
            ])
        );
    });

    it('treats scheduled autoCompileManager (loopRunning) and running editingCompileRunnerState as not compileReady (FG-5)', async () => {
        const makeState = (status, runnerKind) => ({
            currentFontModel: { findGlyph: () => null },
            fontManager: {
                currentFont: { needsRecompile: true },
                editingFont: new Uint8Array([1, 2, 3]),
                editingCompileRunnerState: { kind: runnerKind }
            },
            autoCompileManager: {
                getStatus: () => status
            }
        });

        const scheduled = await withWindowState(
            makeState({ isCompiling: false, loopRunning: true }, 'idle'),
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyComposites: true,
                    checkComposites: []
                })
        );
        expect(scheduled.composites?.compileReady).toBe(false);

        const runnerBusy = await withWindowState(
            makeState({ isCompiling: false, loopRunning: false }, 'running'),
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyComposites: true,
                    checkComposites: []
                })
        );
        expect(runnerBusy.composites?.compileReady).toBe(false);

        const ready = await withWindowState(
            makeState({ isCompiling: false, loopRunning: false }, 'idle'),
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyComposites: true,
                    checkComposites: []
                })
        );
        expect(ready.composites?.compileReady).toBe(true);
    });

    it('verifies +6 explicit state machines in readStateMachineIssuesNow (FG-4)', async () => {
        const cleanResult = await withWindowState(
            {
                windowSync: {
                    _livePreviewReceiver: { lifecycleState: { kind: 'idle' } }
                },
                cloudPlugin: {
                    activeAssetId: 'asset-1',
                    catalogSyncState: {
                        kind: 'idle',
                        queuedTarget: null,
                        orphanState: {
                            assetId: 'asset-1',
                            known: new Set(),
                            reconciled: true,
                            forbidden: false
                        }
                    }
                },
                fontManager: {
                    sparseHydrationState: {
                        kind: 'covered',
                        covered: { version: 1, text: 'a', glyphs: new Set() }
                    },
                    externalReloadState: { kind: 'idle' }
                },
                fontInfoManager: {
                    featureCodeEditState: { kind: 'clean' },
                    tabRefreshScheduleState: { kind: 'idle' }
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(cleanResult.stateMachineIssues).toEqual([]);

        const dirtyResult = await withWindowState(
            {
                windowSync: {
                    _livePreviewReceiver: {
                        lifecycleState: { kind: 'active' }
                    }
                },
                cloudPlugin: {
                    activeAssetId: 'asset-1',
                    catalogSyncState: {
                        kind: 'idle',
                        queuedTarget: null,
                        orphanState: {
                            assetId: 'asset-other',
                            known: new Set(),
                            reconciled: false,
                            forbidden: false
                        }
                    }
                },
                fontManager: {
                    sparseHydrationState: { kind: 'hydrating' },
                    externalReloadState: { kind: 'reloading' }
                },
                fontInfoManager: {
                    featureCodeEditState: { kind: 'dirty-debouncing' },
                    tabRefreshScheduleState: { kind: 'scheduled' }
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(dirtyResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'windowSync.livePreviewReceiver=active',
                'cloudPlugin.catalogSync.orphan=asset-mismatch',
                'fontManager.sparseHydration=hydrating',
                'fontManager.externalReload=reloading',
                'fontInfoManager.featureCodeEdit=dirty-debouncing',
                'fontInfoManager.tabRefreshSchedule=scheduled'
            ])
        );

        const unreconciledResult = await withWindowState(
            {
                cloudPlugin: {
                    activeAssetId: 'asset-1',
                    catalogSyncState: {
                        kind: 'idle',
                        queuedTarget: null,
                        orphanState: {
                            assetId: 'asset-1',
                            known: new Set(),
                            reconciled: false,
                            forbidden: false
                        }
                    }
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(unreconciledResult.stateMachineIssues).toEqual([
            'cloudPlugin.catalogSync.orphan=unreconciled'
        ]);
    });

    it('awaits editingFontCompiled in-page for awaitEditingOutlinesMatch (FG-5)', async () => {
        const listeners = new Map();
        const bytesOld = new Uint8Array([1]);
        const bytesNew = new Uint8Array([2]);
        const hb = {
            createBlob: (bytes) => ({
                val: bytes[0],
                destroy() {}
            }),
            createFace: (blob) => ({
                val: blob.val,
                destroy() {}
            }),
            createFont: (face) => ({
                setVariations() {},
                glyphToPath: () => (face.val === 2 ? 'M0,0L10,0Z' : 'M0,0Z'),
                destroy() {}
            }),
            createBuffer: () => ({
                addText() {},
                guessSegmentProperties() {},
                json: () => [{ g: 1, ax: 500 }],
                destroy() {}
            }),
            shape() {}
        };
        const expectedJson = JSON.stringify([
            { path: 'M0,0L10,0Z', advance: 500 }
        ]);
        const fakeWindow = {
            glyphCanvas: { textRunEditor: { hb } },
            fontManager: { editingFont: bytesOld },
            addEventListener(type, fn) {
                listeners.set(type, fn);
            },
            removeEventListener(type, fn) {
                if (listeners.get(type) === fn) {
                    listeners.delete(type);
                }
            }
        };
        const result = await withWindowState(fakeWindow, async (page) => {
            const pending = collectBinaryFacts(page, {
                skipBinary: true,
                skipFreshCompile: true,
                skipSeedHash: true,
                readOutlines: { text: 'a', location: { wght: 400 } },
                awaitEditingOutlinesMatch: { expectedJson, timeoutMs: 2000 }
            });
            await new Promise((resolve) => setTimeout(resolve, 10));
            fakeWindow.fontManager.editingFont = bytesNew;
            listeners.get('editingFontCompiled')?.();
            return pending;
        });
        expect(JSON.stringify(result.compiledOutlines?.editing)).toBe(
            expectedJson
        );
    });

    it('reports CloudAdapter buffers, AutoCompileManager runner, DeferredFullCompileState, and FontOpenSessionState in readStateMachineIssuesNow (FG-4)', async () => {
        const fakeWindow = {
            autoCompileManager: {
                getStatus: () => ({
                    isCurrentRequestFailureLatched: true,
                    isCompiling: true,
                    loopRunning: true
                })
            },
            getDeferredFullCompileState: () => ({ kind: 'armed' }),
            getFontOpenSessionState: () => ({ kind: 'opening' }),
            fontManager: {},
            cloudPlugin: {
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:g1',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _partedInbound: { size: 2 },
                                    _unsentRowsAwaitingRoomState: [{}, {}],
                                    _heldUntilLoaded: [{}],
                                    _pendingOutboundPackets: [{}],
                                    _outboundAckSentAtBySeq: new Map([[1, 100]])
                                }
                            }
                        ],
                        [
                            'glyph:g2',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _partedInbound: { size: 0 },
                                    _partedHeldFromLogId: 42
                                }
                            }
                        ]
                    ])
                }
            }
        };
        const result = await withWindowState(fakeWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        const issues = result.stateMachineIssues ?? [];
        // Deduplicated: CompileRunnerState=failed-latched reported once, not duplicated.
        expect(
            issues.filter(
                (s) =>
                    s.includes('failed-latched') || s.includes('failureLatched')
            )
        ).toEqual(['CompileRunnerState=failed-latched']);
        expect(issues).toEqual(
            expect.arrayContaining([
                'autoCompile.isCompiling=true',
                'autoCompile.loopRunning=true',
                'deferredFullCompile=armed',
                'fontManager.openSession=opening',
                'adapter[glyph:g1].partedInbound=2',
                'adapter[glyph:g1].unsentRowsAwaitingRoomState=2',
                'adapter[glyph:g1].heldUntilLoaded=1',
                'adapter[glyph:g1].pendingOutboundPackets=1',
                'adapter[glyph:g1].outboundAckPending=1',
                'adapter[glyph:g2].partedHeldFromLogId=42'
            ])
        );
    });

    it('reports FG-3 state machines (workerCacheSync, liveKerningPreview, glyphOverview) and CO-2 adapter state in readStateMachineIssuesNow', async () => {
        const dirtyWindow = {
            fontManager: {
                workerCacheSyncState: { kind: 'syncing' }
            },
            glyphCanvas: {
                liveKerningPreviewState: { kind: 'awaiting-commit' }
            },
            glyphOverviewInstance: {
                fontModelSyncScheduleState: { kind: 'raf', id: 1 },
                changedGlyphRefreshState: { kind: 'scheduled', timerId: 2 },
                highlightScrollSyncState: { kind: 'retrying', rafId: 3 }
            },
            cloudPlugin: {
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:co2',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    heldUntilLoadedState: {
                                        kind: 'holding',
                                        messages: [{}, {}, {}]
                                    },
                                    _outboundInFlightAcks: new Map([
                                        [10, {}],
                                        [11, {}]
                                    ])
                                }
                            }
                        ]
                    ])
                }
            }
        };
        const dirtyResult = await withWindowState(dirtyWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        expect(dirtyResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'fontManager.workerCacheSync=syncing',
                'glyphCanvas.liveKerningPreview=awaiting-commit',
                'glyphOverview.fontModelSyncSchedule=raf',
                'glyphOverview.changedGlyphRefresh=scheduled',
                'glyphOverview.highlightScrollSync=retrying',
                'adapter[glyph:co2].heldUntilLoaded=3',
                'adapter[glyph:co2].outboundAckPending=2'
            ])
        );

        const cleanWindow = {
            fontManager: {
                workerCacheSyncState: { kind: 'idle' }
            },
            glyphCanvas: {
                liveKerningPreviewState: { kind: 'idle' }
            },
            glyphOverviewInstance: {
                fontModelSyncScheduleState: { kind: 'idle' },
                changedGlyphRefreshState: { kind: 'idle' },
                highlightScrollSyncState: { kind: 'idle' }
            },
            cloudPlugin: {
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:co2',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    heldUntilLoadedState: { kind: 'idle' },
                                    _outboundInFlightAcks: new Map()
                                }
                            }
                        ]
                    ])
                }
            }
        };
        const cleanResult = await withWindowState(cleanWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        expect(cleanResult.stateMachineIssues).toEqual([]);
    });

    it('reports FG-4 state machines (stagedLinkedPreview, newFontCreation, interpolationRequest, relayedCloud, offlineEditLimit) and CO-2 outboundFlushState', async () => {
        const dirtyMainWindow = {
            fontManager: {
                stagedLinkedPreviewState: { kind: 'staged' },
                newFontCreationState: { kind: 'creating' }
            },
            glyphCanvas: {
                outlineEditor: {
                    interpolationRequestState: {
                        kind: 'in-flight',
                        generation: 1,
                        bboxCenterAnchorScreen: null,
                        queued: null
                    }
                }
            },
            cloudPlugin: {
                openAssetState: { kind: 'idle', generation: 1 },
                relayedCloudState: {
                    kind: 'active',
                    assetId: 'a1',
                    status: 'connected',
                    pendingSyncCount: 0,
                    transferActivity: 'idle',
                    walHealth: 'ready',
                    canMutate: true,
                    offlineLevel: 'none'
                },
                _offlineEditLimit: { level: 'paused' },
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:flush',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _outboundFlushScheduled: true,
                                    _pendingOutboundPackets: [{}, {}]
                                }
                            }
                        ]
                    ])
                }
            }
        };
        const dirtyMainResult = await withWindowState(dirtyMainWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        expect(dirtyMainResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'fontManager.stagedLinkedPreview=staged',
                'fontManager.newFontCreation=creating',
                'outlineEditor.interpolationRequest=in-flight',
                'cloudPlugin.relayedCloud=active',
                'cloudPlugin.offlineEditLimit=paused',
                'adapter[glyph:flush].pendingOutboundPackets=2'
            ])
        );

        const dirtyLinkedWindow = {
            cloudPlugin: {
                relayedCloudState: {
                    kind: 'active',
                    assetId: 'a1',
                    status: 'reconnecting',
                    pendingSyncCount: 0,
                    transferActivity: 'idle',
                    walHealth: 'ready',
                    canMutate: false,
                    offlineLevel: 'paused'
                }
            }
        };
        const dirtyLinkedResult = await withWindowState(
            dirtyLinkedWindow,
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: true }
                })
        );
        expect(dirtyLinkedResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'cloudPlugin.relayedCloud=active(reconnecting)',
                'cloudPlugin.relayedCloud.canMutate=false',
                'cloudPlugin.relayedCloud.offlineLevel=paused'
            ])
        );

        const cleanLinkedWindow = {
            fontManager: {
                stagedLinkedPreviewState: { kind: 'empty' },
                newFontCreationState: { kind: 'idle' }
            },
            glyphCanvas: {
                outlineEditor: {
                    interpolationRequestState: {
                        kind: 'idle',
                        generation: 0,
                        bboxCenterAnchorScreen: null
                    }
                }
            },
            cloudPlugin: {
                relayedCloudState: {
                    kind: 'active',
                    assetId: 'a1',
                    status: 'connected',
                    pendingSyncCount: 0,
                    transferActivity: 'idle',
                    walHealth: 'ready',
                    canMutate: true,
                    offlineLevel: 'none'
                }
            }
        };
        const cleanLinkedResult = await withWindowState(
            cleanLinkedWindow,
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: true }
                })
        );
        expect(cleanLinkedResult.stateMachineIssues).toEqual([]);
    });

    it('checks OS/2 typoDescender (Descender) and head.unitsPerEm (upm) in compareBinaryWithModel (FG-4)', () => {
        const os2Buf = Buffer.alloc(96);
        os2Buf.write('FZ01', 58, 4, 'ascii');
        os2Buf.writeInt16BE(750, 68); // sTypoAscender
        os2Buf.writeInt16BE(-250, 70); // sTypoDescender
        os2Buf.writeInt16BE(500, 86); // sxHeight
        os2Buf.writeInt16BE(700, 88); // sCapHeight
        const os2B64 = os2Buf.toString('base64');

        const headBuf = Buffer.alloc(54);
        headBuf.writeInt32BE(Math.round(1.0 * 65536), 4); // fontRevision = 1.000
        headBuf.writeUInt16BE(1000, 18); // unitsPerEm = 1000
        const headB64 = headBuf.toString('base64');

        const parsedOs2 = parseOs2(os2B64);
        expect(parsedOs2?.typoDescender).toBe(-250);
        expect(parseHeadUnitsPerEm(headB64)).toBe(1000);

        const makeFacts = (descender, upm) =>
            rawFacts({
                model: {
                    glyphs: [],
                    stations: [
                        {
                            id: 'M1',
                            location: { wght: 100 },
                            metrics: {
                                XHeight: 500,
                                CapHeight: 700,
                                Ascender: 750,
                                Descender: descender
                            },
                            kerning: {}
                        }
                    ],
                    vendor: 'FZ01',
                    upm
                },
                binary: {
                    glyphNames: ['.notdef'],
                    unicodes: [],
                    cmap: {},
                    tables: {
                        'OS/2': os2B64,
                        'head': headB64
                    }
                }
            });

        expect(
            compareBinaryWithModel(makeFacts(-250, 1000), {}).problems
        ).toEqual([]);
        const mismatchProblems = compareBinaryWithModel(
            makeFacts(-220, 2048),
            {}
        ).problems;
        expect(mismatchProblems).toEqual(
            expect.arrayContaining([
                'Descender at M1: -250 in the compiled font, model -220',
                'head unitsPerEm 1000, model 2048'
            ])
        );
    });

    it('reads collapsed plain fields and new FG-4 leak checks (adapter flushes, earliestHeldLogId, partedOutboundProgress, catalogProjection, textRunEditor, fontManager)', async () => {
        const dirtyWindow = {
            fontManager: {
                _stagedLinkedPreview: { glyph: 'a' },
                _newFontInProgress: true,
                workerCacheUpdatePromise: Promise.resolve(),
                _cloudBadgeDelayTimer: 123,
                _externalReloadInProgress: true
            },
            glyphCanvas: {
                textRunEditor: {
                    _shapingDeferral: { kind: 'deferred', since: 1, timer: 2 },
                    _spaceKeyPreview: { kind: 'preview-active' }
                }
            },
            cloudPlugin: {
                catalogProjectionState: { kind: 'flushing', pending: null },
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:plain-1',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _outboundFlushScheduled: true,
                                    _pendingOutboundPackets: [{}, {}],
                                    _inboundFlushScheduled: true,
                                    _pendingInboundUpdates: [{}],
                                    _partedInbound: {
                                        size: 0,
                                        earliestHeldLogId: () => 77
                                    },
                                    _partedOutboundProgress: new Map([
                                        ['tx-parted', 1]
                                    ])
                                }
                            }
                        ],
                        [
                            'glyph:plain-2',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _outboundFlushScheduled: true,
                                    _pendingOutboundPackets: [],
                                    _inboundFlushScheduled: false,
                                    _pendingInboundUpdates: [{}, {}],
                                    _partedInbound: {
                                        size: 0,
                                        earliestHeldLogId: () => null
                                    },
                                    _partedOutboundProgress: new Map()
                                }
                            }
                        ]
                    ])
                }
            }
        };

        const dirtyResult = await withWindowState(dirtyWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        expect(dirtyResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'fontManager.stagedLinkedPreview=staged',
                'fontManager.newFontCreation=creating',
                'fontManager.workerCacheSync=syncing',
                'fontManager.cloudBadgeDelay=armed',
                'fontManager.externalReload=reloading',
                'textRunEditor.shapingDeferral=deferred',
                'textRunEditor.spaceKeyPreview=preview-active',
                'cloudPlugin.catalogProjection=flushing',
                'adapter[glyph:plain-1].pendingOutboundPackets=2',
                'adapter[glyph:plain-1].outboundFlush=scheduled(2)',
                'adapter[glyph:plain-1].inboundFlush=scheduled(1)',
                'adapter[glyph:plain-1].partedHeldFromLogId=77',
                'adapter[glyph:plain-1].partedOutboundProgress=1',
                'adapter[glyph:plain-2].outboundFlush=scheduled(0)',
                'adapter[glyph:plain-2].inboundFlush=idle(2)'
            ])
        );

        const queuedProjectionResult = await withWindowState(
            {
                cloudPlugin: {
                    catalogProjectionState: { kind: 'queued', pending: {} }
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(queuedProjectionResult.stateMachineIssues).toEqual([
            'cloudPlugin.catalogProjection=queued'
        ]);

        const cleanWindow = {
            fontManager: {
                _stagedLinkedPreview: null,
                _newFontInProgress: false,
                workerCacheUpdatePromise: null,
                _cloudBadgeDelayTimer: null,
                _externalReloadInProgress: false
            },
            glyphCanvas: {
                textRunEditor: {
                    _shapingDeferral: { kind: 'idle' },
                    _spaceKeyPreview: { kind: 'idle' }
                }
            },
            cloudPlugin: {
                catalogProjectionState: { kind: 'idle' },
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:plain-clean',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _outboundFlushScheduled: false,
                                    _pendingOutboundPackets: [],
                                    _inboundFlushScheduled: false,
                                    _pendingInboundUpdates: [],
                                    _partedInbound: {
                                        size: 0,
                                        earliestHeldLogId: () => null
                                    },
                                    _partedOutboundProgress: new Map()
                                }
                            }
                        ]
                    ])
                }
            }
        };

        const cleanResult = await withWindowState(cleanWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        expect(cleanResult.stateMachineIssues).toEqual([]);
    });

    it('reads Cycle 56 collapsed plain fields and unified _glyphRevisionsAwaitingFetch (CO-3, SY-3/7/8/9, CM-2)', async () => {
        const dirtyWindow = {
            fontCompilation: {
                _docSyncPendingCount: 1,
                _docSyncTail: Promise.resolve(),
                _storeFontJsonInFlight: Promise.resolve(),
                _replaceFlush: Promise.resolve()
            },
            compiledEditFunnel: {
                deferredTimerId: 42
            },
            fontManager: {
                _cloudPersistFailure: { reason: 'quota' },
                _fusedPreviewOverlay: { glyph: 'a' }
            },
            patchSyncEngine: {
                _retiredLayoutForwarding: true,
                _glyphRevisionsAwaitingFetch: new Map([
                    ['res-1', new Set(['rev-1', 'rev-2'])],
                    ['res-empty', new Set()],
                    ['sparse-1', new Set(['rev-3'])]
                ]),
                hasResidentGlyphDocument: (docId) =>
                    docId === 'glyph:res-1' || docId === 'glyph:res-empty',
                _glyphCatchUpInFlight: new Set(['g1']),
                _glyphCatchUpPending: new Set(['g2', 'g3'])
            },
            windowSync: {
                _cloudBootstrapPendingRequests: [{ id: 1 }],
                _snapshotSendTail: Promise.resolve(),
                _outboundQueue: [{ a: 1 }, { a: 2 }],
                _outboundFlushScheduled: true,
                _inboundQueue: [{ b: 1 }],
                _inboundFlushScheduled: false
            },
            glyphCanvas: {
                textRunEditor: {
                    _shapingDeferredSince: 1234,
                    _shapingDeferralTimer: null
                }
            },
            glyphOverviewInstance: {
                fontModelSyncRafId: 7,
                changedGlyphRefreshTimer: 8,
                pendingChangedGlyphs: new Set(['a']),
                highlightScrollRafId: 9
            },
            cloudPlugin: {
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:c56',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _heldUntilLoaded: [{ seq: 1 }, { seq: 2 }]
                                }
                            }
                        ]
                    ])
                }
            }
        };

        const dirtyResult = await withWindowState(dirtyWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        expect(dirtyResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'docSyncChainState=syncing',
                'storeFontJsonState=storing',
                'replaceFlushState=flushing',
                'deferredFullCompile=armed',
                'fontManager.cloudPersistFailure=failed',
                'fontManager.fusedPreviewOverlay=staged',
                'patchSync.retiredLayoutForward=forwarding',
                'patchSync.revisionsAwaitingFetch=1(res-1)',
                'patchSync.catchUpsInFlight=1',
                'patchSync.catchUpsPending=2',
                'cloudBootstrapGate=buffering',
                'windowSync.snapshotSend=sending',
                'windowSync.outboundFlush=scheduled(2)',
                'windowSync.inboundFlush=idle(1)',
                'textRunEditor.shapingDeferral=deferred',
                'glyphOverview.fontModelSyncSchedule=raf',
                'glyphOverview.changedGlyphRefresh=scheduled',
                'glyphOverview.highlightScrollSync=retrying',
                'adapter[glyph:c56].heldUntilLoaded=2'
            ])
        );

        const secondaryDirtyResult = await withWindowState(
            {
                fontCompilation: {
                    _docSyncFailedReason: 'worker-crashed'
                },
                patchSyncEngine: {
                    _retiredLayoutForwardScheduled: true
                },
                glyphCanvas: {
                    textRunEditor: {
                        _shapingDeferredSince: null,
                        _shapingDeferralTimer: 99
                    }
                },
                glyphOverviewInstance: {
                    fontModelSyncRafId: null,
                    fontModelSyncTimeoutId: 12,
                    changedGlyphRefreshTimer: null,
                    pendingChangedGlyphs: new Set(['b'])
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(secondaryDirtyResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'docSyncChainState=failed',
                'patchSync.retiredLayoutForward=scheduled',
                'textRunEditor.shapingDeferral=deferred',
                'glyphOverview.fontModelSyncSchedule=timeout',
                'glyphOverview.changedGlyphRefresh=scheduled'
            ])
        );

        const cleanWindow = {
            fontCompilation: {
                _docSyncPendingCount: 0,
                _docSyncTail: null,
                _docSyncFailedReason: undefined,
                _storeFontJsonInFlight: null,
                _replaceFlush: null
            },
            compiledEditFunnel: {
                deferredTimerId: null
            },
            fontManager: {
                _cloudPersistFailure: null,
                _fusedPreviewOverlay: null
            },
            patchSyncEngine: {
                _retiredLayoutForwarding: false,
                _retiredLayoutForwardScheduled: false,
                _glyphRevisionsAwaitingFetch: new Map([
                    ['res-empty', new Set()],
                    ['sparse-1', new Set(['rev-3'])]
                ]),
                hasResidentGlyphDocument: (docId) =>
                    docId === 'glyph:res-empty',
                _glyphCatchUpInFlight: new Set(),
                _glyphCatchUpPending: new Set()
            },
            windowSync: {
                _cloudBootstrapPendingRequests: null,
                _snapshotSendTail: null,
                _outboundQueue: [],
                _outboundFlushScheduled: false,
                _inboundQueue: [],
                _inboundFlushScheduled: false
            },
            glyphCanvas: {
                textRunEditor: {
                    _shapingDeferredSince: null,
                    _shapingDeferralTimer: null
                }
            },
            glyphOverviewInstance: {
                fontModelSyncRafId: null,
                fontModelSyncTimeoutId: null,
                changedGlyphRefreshTimer: null,
                pendingChangedGlyphs: new Set(),
                highlightScrollRafId: null
            },
            cloudPlugin: {
                _liveSession: {
                    _transportStates: new Map([
                        [
                            'glyph:c56-clean',
                            {
                                kind: 'socket',
                                adapter: {
                                    connectionLifecycleState: { kind: 'live' },
                                    outboundQueueState: { kind: 'idle' },
                                    initialSyncState: { kind: 'synced' },
                                    transferActivityState: { kind: 'idle' },
                                    workerRebaselineState: {
                                        kind: 'idle',
                                        needsVisibleRebaseline: false
                                    },
                                    _heldUntilLoaded: []
                                }
                            }
                        ]
                    ])
                }
            }
        };

        const cleanResult = await withWindowState(cleanWindow, (page) =>
            collectBinaryFacts(page, {
                skipBinary: true,
                onlyStateMachines: { expectLinked: false }
            })
        );
        expect(cleanResult.stateMachineIssues).toEqual([]);
    });

    test('readStateMachineIssuesNow flags leaked _cloudHold, _heldCloudDocumentCounts, and _ambientBursts (FG-1)', async () => {
        const dirtyBurstResult = await withWindowState(
            {
                patchSyncEngine: {
                    _cloudHold: { hasPending: () => true },
                    _heldCloudDocumentCounts: new Map([['font-core', 2]]),
                    _ambientBursts: [{ key: 'fuzz:width:beh-ar:M1' }]
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(dirtyBurstResult.stateMachineIssues).toEqual(
            expect.arrayContaining([
                'patchSync.cloudHold=pending',
                'patchSync.heldCloudDocs=1',
                'patchSync.ambientBursts=1'
            ])
        );

        const cleanBurstResult = await withWindowState(
            {
                patchSyncEngine: {
                    _cloudHold: { hasPending: () => false },
                    _heldCloudDocumentCounts: new Map(),
                    _ambientBursts: []
                }
            },
            (page) =>
                collectBinaryFacts(page, {
                    skipBinary: true,
                    onlyStateMachines: { expectLinked: false }
                })
        );
        expect(cleanBurstResult.stateMachineIssues).toEqual([]);
    });

    test('collectBinaryFacts marks decomposedNegativeDet on pure-component glyphs whose 2x2 transforms vary across stations (FH-154)', async () => {
        const makePath = () => ({
            closed: true,
            nodes: [
                { x: 1067, y: 39, nodetype: 'Line' },
                { x: 1067, y: 77, nodetype: 'Line' },
                { x: 1082, y: 77, nodetype: 'Line' },
                { x: 1082, y: 39, nodetype: 'Line' }
            ]
        });
        const makeDrawing = (masterId, transform) => {
            const comp = {
                reference: 'n',
                transform,
                getTransformedPaths: () => [makePath()]
            };
            return {
                is_background: false,
                station: { type: 'DefaultForMaster', master: masterId },
                width: 500,
                paths: [],
                components: [comp],
                anchors: [],
                getAllPaths: () => [makePath()]
            };
        };
        const mockHb = {
            createBlob: () => ({ destroy: () => {} }),
            createFace: () => ({
                destroy: () => {},
                referenceTable: () => null,
                upem: 1000
            }),
            createFont: () => ({
                destroy: () => {},
                setVariations: () => {},
                glyphName: () => '',
                glyphToPath: () => '',
                glyphExtents: () => null
            }),
            createBuffer: () => ({
                destroy: () => {},
                addText: () => {},
                guessSegmentProperties: () => {},
                setDirection: () => {},
                setLanguage: () => {},
                setScript: () => {},
                json: () => []
            }),
            shape: () => {}
        };
        const mockWindow = {
            __fuzzLastFreshCompiled: {
                bySeedHash: new Map(),
                last: {
                    bytes: new Uint8Array(12),
                    hash: 'stub',
                    binary: {
                        glyphNames: [],
                        outlines: {},
                        advances: {},
                        kerning: {},
                        marks: {},
                        tables: {},
                        names: {},
                        metrics: {}
                    }
                }
            },
            glyphCanvas: { textRunEditor: { hb: mockHb } },
            currentFontModel: {
                upm: 1000,
                axes: [
                    {
                        tag: 'wght',
                        min: 100,
                        default: 100,
                        max: 900,
                        hidden: false,
                        map: []
                    }
                ],
                stations: [
                    { id: 'M1', location: { wght: 100 }, metrics: {} },
                    { id: 'M2', location: { wght: 900 }, metrics: {} },
                    { id: 'Mmid', location: { wght: 500 }, metrics: {} }
                ],
                instances: [],
                glyphs: [
                    {
                        name: 'q',
                        exported: true,
                        codepoints: [],
                        drawings: [
                            makeDrawing('M1', {
                                translation: [984, 82],
                                rotation: -10,
                                scale: [0.9, 1.15],
                                skew: [0, 0],
                                order: 'RestOfTheWorld'
                            }),
                            makeDrawing('M2', {
                                translation: [1164, 73],
                                rotation: 0,
                                scale: [1, 1],
                                skew: [0, 0],
                                order: 'RestOfTheWorld'
                            }),
                            makeDrawing('Mmid', {
                                translation: [1074, 77.5],
                                rotation: -9.71238898038469,
                                scale: [-0.05, 0.075],
                                skew: [0, 0],
                                order: 'RestOfTheWorld'
                            })
                        ],
                        featureVariations: [],
                        data: { layers: [] }
                    },
                    {
                        name: 'q_translate_only',
                        exported: true,
                        codepoints: [],
                        drawings: [
                            makeDrawing('M1', {
                                translation: [100, 0],
                                rotation: 0,
                                scale: [-1, 1],
                                skew: [0, 0],
                                order: 'RestOfTheWorld'
                            }),
                            makeDrawing('M2', {
                                translation: [200, 0],
                                rotation: 0,
                                scale: [-1, 1],
                                skew: [0, 0],
                                order: 'RestOfTheWorld'
                            }),
                            makeDrawing('Mmid', {
                                translation: [150, 0],
                                rotation: 0,
                                scale: [-1, 1],
                                skew: [0, 0],
                                order: 'RestOfTheWorld'
                            })
                        ],
                        featureVariations: [],
                        data: { layers: [] }
                    }
                ]
            }
        };

        const prevFreshCache = global.window?.__fuzzLastFreshCompiled;
        if (!global.window) {
            global.window = {};
        }
        global.window.__fuzzLastFreshCompiled = {
            bySeedHash: new Map(),
            last: {
                bytes: new Uint8Array(12),
                hash: 'stub',
                binary: {
                    glyphNames: [],
                    outlines: {},
                    advances: {},
                    kerning: {},
                    marks: {},
                    tables: {},
                    names: {},
                    metrics: {}
                }
            }
        };
        let res;
        try {
            res = await withWindowState(mockWindow, (page) =>
                collectBinaryFacts(page, { reuseFreshCompile: true })
            );
        } finally {
            if (prevFreshCache === undefined) {
                delete global.window.__fuzzLastFreshCompiled;
            } else {
                global.window.__fuzzLastFreshCompiled = prevFreshCache;
            }
        }
        const qGlyph = res.model.glyphs.find((g) => g.name === 'q');
        expect(
            qGlyph.stations.M1.paths[0].decomposedNegativeDet
        ).toBeUndefined();
        expect(
            qGlyph.stations.M2.paths[0].decomposedNegativeDet
        ).toBeUndefined();
        expect(qGlyph.stations.Mmid.paths[0].decomposedNegativeDet).toBe(true);

        // Translation-only pure-component glyph stays a TrueType composite in
        // fontir and must NOT set decomposedNegativeDet (zero weakening).
        const staticGlyph = res.model.glyphs.find(
            (g) => g.name === 'q_translate_only'
        );
        expect(
            staticGlyph.stations.M1.paths[0].decomposedNegativeDet
        ).toBeUndefined();
        expect(
            staticGlyph.stations.Mmid.paths[0].decomposedNegativeDet
        ).toBeUndefined();
    });

    it('FH-47: modelContours forwards node.format_specific pen points into expand_stroked_paths_json', () => {
        const penPointsFs = {
            'com.schriftgestalt.Glyphs.userData': {
                penPoints: [
                    {
                        t: 0.5,
                        width: 110,
                        height: 40,
                        angle: 20,
                        strokePos: 0.5,
                        progIn: 0.6,
                        progOut: 1.4
                    },
                    { t: 1, width: 85 }
                ]
            }
        };
        const baseNodes = [
            { x: 100, y: 100, nodetype: 'Move' },
            { x: 160, y: 360, nodetype: 'OffCurve' },
            { x: 340, y: 360, nodetype: 'OffCurve' },
            { x: 400, y: 100, nodetype: 'Curve', format_specific: penPointsFs }
        ];
        const strokeFs = {
            'com.schriftgestalt.Glyphs.attr': {
                strokeWidth: 30,
                strokeCapStart: 2,
                strokeCapEnd: 2,
                strokeJoin: 2
            }
        };
        let capturedPathsJson = null;
        jest.isolateModules(() => {
            jest.doMock('../wasm-dist-node/babelfont_fontc_web', () => ({
                expand_stroked_paths_json: jest.fn((pathsJson) => {
                    capturedPathsJson = pathsJson;
                    return JSON.stringify([
                        {
                            closed: true,
                            nodes: [
                                { x: 0, y: 0, nodetype: 'Line' },
                                { x: 200, y: 0, nodetype: 'Line' },
                                { x: 200, y: 100, nodetype: 'Line' },
                                { x: 0, y: 100, nodetype: 'Line' }
                            ]
                        }
                    ]);
                })
            }));
            const isolated = require('./helpers/fuzz-binary-checks');
            const contours = isolated.modelContours([
                { closed: false, nodes: baseNodes, format_specific: strokeFs }
            ]);
            expect(contours).toHaveLength(1);
            expect(Math.abs(contours[0].area)).toBeCloseTo(20000, 1);
        });
        expect(capturedPathsJson).not.toBeNull();
        const forwarded = JSON.parse(capturedPathsJson);
        expect(forwarded[0].nodes[0].format_specific).toBeUndefined();
        expect(forwarded[0].nodes[3].format_specific).toEqual(penPointsFs);
    });
});
