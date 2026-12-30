/** The parts of bidi-js the editor uses, from its sources (see bidi-char-types.ts). */
declare module 'bidi-js/src/index.js' {
    type EmbeddingLevels = {
        paragraphs: { start: number; end: number; level: number }[];
        levels: Uint8Array;
    };
    export function getEmbeddingLevels(
        text: string,
        baseDirection?: 'ltr' | 'rtl' | 'auto'
    ): EmbeddingLevels;
    export function getReorderedIndices(
        text: string,
        levels: EmbeddingLevels,
        start?: number,
        end?: number
    ): number[];
}

declare module 'bidi-js/src/charTypes.js' {
    export const TYPES: Record<string, number>;
    export const TYPES_TO_NAMES: Record<number, string>;
}

declare module 'bidi-js/src/data/bidiCharTypes.data.js' {
    const DATA: Record<string, string>;
    export default DATA;
}
