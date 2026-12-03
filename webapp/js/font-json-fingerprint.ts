export const FONT_JSON_FINGERPRINT_PREFIX = 'fp:';

/**
 * Compute a compact 64-bit dual-hash + length fingerprint for a font JSON string
 * so dedup caches never retain multi-MB raw JSON strings on the JS heap.
 */
export function fingerprintFontJson(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < input.length; i += 1) {
        const code = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193);
        h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
        h2 = (h2 << 13) | (h2 >>> 19);
    }
    h2 ^= h2 >>> 16;
    h2 = Math.imul(h2, 0xc2b2ae35);
    h2 ^= h2 >>> 16;
    return `${FONT_JSON_FINGERPRINT_PREFIX}${input.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}
