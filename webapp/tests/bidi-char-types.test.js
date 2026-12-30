/**
 * The compact table of character types (js/glyph-canvas/bidi-char-types.ts)
 * against the one bidi-js ships, and the library with one and the other.
 */
const bidi = require('bidi-js/src/index.js');
const original = require('bidi-js')();

test('every character has the type bidi-js gives it', () => {
    const wrong = [];
    for (let code = 0; code <= 0x10ffff; code++) {
        const char = String.fromCodePoint(code);
        if (bidi.getBidiCharType(char) !== original.getBidiCharType(char))
            wrong.push(code.toString(16));
    }
    expect(wrong).toEqual([]);
    expect(bidi.getBidiCharTypeName('ب')).toBe('AL');
    expect(bidi.getBidiCharTypeName('a')).toBe('L');
});

test('the library reads its types from the compact table', () => {
    expect(bidi.getBidiCharType).toBe(
        require('../js/glyph-canvas/bidi-char-types').getBidiCharType
    );
});

test('mixed lines get the same levels and order', () => {
    const parts = [
        ...'abc 12,.()[]-\u200f\u2067\u2069\u202b\u202cאבجبا٣٤ً%$\t𞤀𐤀'
    ];
    let state = 7;
    const next = (count) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor((state / 2147483648) * count);
    };
    for (let i = 0; i < 3000; i++) {
        const text = Array.from(
            { length: 1 + next(24) },
            () => parts[next(parts.length)]
        ).join('');
        const [ours, theirs] = [bidi, original].map((library) => {
            const levels = library.getEmbeddingLevels(text);
            return {
                levels,
                order: library.getReorderedIndices(text, levels)
            };
        });
        expect(ours).toEqual(theirs);
    }
});
