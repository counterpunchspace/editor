const {
    amountsAt,
    collectGlyphRuns,
    hitsInText,
    kerningAmounts,
    shiftsFor
} = require('../js/glyph-canvas/positioning-hits');

const glyph = (cl, extra = {}) => ({ g: 1, cl, dx: 0, dy: 0, ax: 0, ...extra });

describe('glyph runs', () => {
    test('right-to-left runs come in logical order', () => {
        const runs = collectGlyphRuns(
            [glyph(5), glyph(4), glyph(0), glyph(1)],
            (cluster) => cluster > 3
        );
        expect(runs).toEqual([
            { isRTL: true, indices: [1, 0] },
            { isRTL: false, indices: [2, 3] }
        ]);
        expect(
            hitsInText(runs, [{ ruleId: 'a', run: 0, glyphs: [0, 1] }])
        ).toEqual([{ ruleId: 'a', isRTL: true, glyphs: [1, 0] }]);
    });

    test('lines and glyph name tokens end a run', () => {
        const runs = collectGlyphRuns(
            [
                glyph(0),
                glyph(1, { explicitGlyphName: 'a.alt' }),
                glyph(2),
                glyph(3, { lineIndex: 1 })
            ],
            () => false
        );
        expect(runs.map((run) => run.indices)).toEqual([[0], [2], [3]]);
    });
});

describe('what moves along', () => {
    const anchors = {
        beh: ['bottom', 'top'],
        dot: ['_bottom', 'bottom'],
        kasra: ['_bottom'],
        fatha: ['_top'],
        dal: []
    };
    const marks = {
        isMark: (name) => ['dot', 'kasra', 'fatha'].includes(name),
        anchors: (name) => anchors[name]
    };
    const names = ['beh', 'dot', 'kasra', 'fatha', 'dal'];
    const ltr = { isRTL: false, indices: [0, 1, 2, 3, 4] };
    const rtl = { ...ltr, isRTL: true };

    test('a moved mark carries only the marks attached to it', () => {
        expect(shiftsFor(rtl, 1, [-10, 5, 0, 0], names, marks)).toEqual([
            { index: 1, dx: -10, dy: 5, ax: 0 },
            { index: 2, dx: -10, dy: 5, ax: 0 }
        ]);
    });

    test('kerning a base keeps its marks on it in both directions', () => {
        const kern = (run) =>
            shiftsFor(run, 0, kerningAmounts(-40, run.isRTL), names, marks);
        expect(kern(rtl)).toEqual([
            { index: 0, dx: -40, dy: 0, ax: -40 },
            ...[1, 2, 3].map((index) => ({ index, dx: -40, dy: 0, ax: 0 }))
        ]);
        expect(kern(ltr)).toEqual([
            { index: 0, dx: 0, dy: 0, ax: -40 },
            ...[1, 2, 3].map((index) => ({ index, dx: 40, dy: 0, ax: 0 }))
        ]);
    });
});

test('amounts come from literals and number values; expressions have none', () => {
    const rule = (first) => ({
        slots: [
            {
                value: {
                    amounts: [
                        first,
                        { kind: 'literal', value: 3 },
                        { kind: 'literal', value: 0 },
                        { kind: 'literal', value: 0 }
                    ]
                }
            }
        ]
    });
    const numbers = { shift: { m1: -87 } };
    const number = rule({ kind: 'number', name: 'shift' });
    expect(amountsAt(number, 0, numbers, 'm1')).toEqual([-87, 3, 0, 0]);
    expect(amountsAt(number, 0, numbers, 'm2')).toEqual([0, 3, 0, 0]);
    expect(
        amountsAt(rule({ kind: 'other', code: '$a*2' }), 0, numbers, 'm1')
    ).toBeNull();
});
