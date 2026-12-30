/**
 * The character types of bidi-js, as sorted ranges. Its own table has an entry
 * for each of 20,000 characters and takes 450 KB in every window; this takes
 * 7 KB. Webpack and Jest put this file in the place of the library’s
 * `charTypes.js`.
 */
import DATA from 'bidi-js/src/data/bidiCharTypes.data.js';
import { TYPES, TYPES_TO_NAMES } from 'bidi-js/src/charTypes.js';

export * from 'bidi-js/src/charTypes.js';

type Ranges = { starts: Uint32Array; ends: Uint32Array; types: Uint32Array };
let ranges: Ranges | null = null;

function readRanges(): Ranges {
    const found: Array<[start: number, end: number, type: number]> = [];
    for (const [type, encoded] of Object.entries(DATA)) {
        // Each range is “how far after the last one + how many more”.
        let last = 0;
        for (const range of encoded.split(',')) {
            const [skip, more = '0'] = range.split('+');
            const start = last + parseInt(skip, 36);
            last = start + parseInt(more, 36);
            found.push([start, last, TYPES[type]]);
        }
    }
    found.sort(([a], [b]) => a - b);
    return {
        starts: Uint32Array.from(found, ([start]) => start),
        ends: Uint32Array.from(found, ([, end]) => end),
        types: Uint32Array.from(found, ([, , type]) => type)
    };
}

export function getBidiCharType(char: string): number {
    const { starts, ends, types } = (ranges ??= readRanges());
    const code = char.codePointAt(0)!;
    let low = 0;
    let high = starts.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (starts[middle] <= code) low = middle + 1;
        else high = middle;
    }
    return low > 0 && code <= ends[low - 1] ? types[low - 1] : TYPES.L;
}

export function getBidiCharTypeName(char: string): string {
    return TYPES_TO_NAMES[getBidiCharType(char)];
}
