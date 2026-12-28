const {
    amountsAt,
    collectGlyphRuns,
    hitsInText,
    ignoredGlyphs,
    kerningAmounts,
    movedGlyphs,
    shiftsFor,
    findSameRule,
    slotRoles,
    withGroupNames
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

    test('glyphs between those a rule names are ignored ones', () => {
        const run = { isRTL: true, indices: [5, 4, 3, 2, 1] };
        const hit = { ruleId: 'a', isRTL: true, glyphs: [4, 3, 1] };
        expect(ignoredGlyphs(run, hit)).toEqual([2]);
    });

    test('slots before the first moving one come before it', () => {
        const values = [false, true, false, true, false];
        expect(slotRoles(values, false)).toEqual([
            'before',
            'moves',
            'after',
            'moves',
            'after'
        ]);
    });

    test('a new rule is matched with one that does the same here', () => {
        const amount = { kind: 'literal', value: 0 };
        const value = (advanceOnly) => ({
            advanceOnly,
            amounts: [amount, amount, amount, amount]
        });
        const rule = (id, ...values) => ({
            id,
            featureTag: 'kern',
            slots: values.map((v) => ({ value: v, glyphs: ['a'] }))
        });
        const wide = (id, ...values) => {
            const made = rule(id, ...values);
            made.slots[0].glyphs = ['a', 'b'];
            return made;
        };
        const rules = [
            wide('wide', null, value(true), null),
            rule('kerning', null, value(true), null),
            wide('wide placement', null, null, value(false)),
            rule('placement', null, value(false), null),
            rule('shorter', null, value(false))
        ];
        const hits = [
            { ruleId: 'shorter', isRTL: false, glyphs: [0, 1] },
            { ruleId: 'wide', isRTL: false, glyphs: [0, 1, 2] },
            { ruleId: 'kerning', isRTL: false, glyphs: [0, 1, 2] },
            { ruleId: 'wide placement', isRTL: false, glyphs: [0, 1, 2] },
            { ruleId: 'placement', isRTL: false, glyphs: [0, 1, 2] }
        ];
        const find = (glyphs, moves, isKerning) =>
            findSameRule(rules, hits, glyphs, moves, isKerning, isMark)?.hit
                .ruleId;
        const isMark = (index) => index === 1;
        const middle = [false, true, false];
        expect(find([0, 1, 2], middle, true)).toBe('kerning');
        expect(find([0, 1, 2], middle, false)).toBe('placement');
        expect(find([0, 1, 2], [true, false, false], false)).toBeUndefined();
        // A rule that names the mark in between as well is the one that acts.
        expect(find([0, 2], [false, true], false)).toBe('wide placement');
        const last = [false, false, true];
        expect(
            findSameRule(rules, hits, [0, 1, 2], last, false, isMark)
        ).toEqual({
            hit: hits[3],
            isIdentical: false
        });
        expect(find([1, 2, 3], middle, false)).toBeUndefined();
    });

    test('classes made from kerning groups show the group’s name', () => {
        const groups = { kern_second_A: { side: 'second', name: 'A' } };
        expect(
            withGroupNames('[@kern_second_A Lambda] @Uppercase', groups)
        ).toBe('[@A Lambda] @Uppercase');
    });

    test('kerning moves the glyph behind the space', () => {
        expect(slotRoles([false, true, false], true)).toEqual([
            'before',
            'before',
            'moves'
        ]);
        const zero = { kind: 'literal', value: 0 };
        const rule = (advanceOnly, ...withValue) => ({
            featureTag: 'kern',
            slots: withValue.map((has) => ({
                value: has
                    ? { amounts: [zero, zero, zero, zero], advanceOnly }
                    : null
            }))
        });
        const run = { isRTL: false, indices: [0, 1, 2, 3] };
        const hit = { ruleId: 'a', isRTL: false, glyphs: [0, 1] };
        const isMark = (index) => index === 2;
        const moved = (r) => movedGlyphs(r, hit, run, isMark);
        expect(moved(rule(true, true, false))).toEqual([1]);
        // The rule ends before the space.
        expect(moved(rule(true, false, true))).toEqual([3]);
        // A letter that moves by itself.
        expect(moved(rule(false, false, true))).toEqual([1]);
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
