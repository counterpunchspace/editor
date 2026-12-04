export const FONT_JSON_FINGERPRINT_PREFIX = 'fp:';

/**
 * Compute a compact 64-bit dual-hash + length fingerprint across multiple
 * string segments without allocating a concatenated copy on the JS heap.
 */
export function fingerprintFontJsonParts(parts: readonly string[]): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    let totalLength = 0;
    for (let p = 0; p < parts.length; p += 1) {
        const part = parts[p];
        for (let i = 0; i < part.length; i += 1) {
            const code = part.charCodeAt(i);
            h1 = Math.imul(h1 ^ code, 0x01000193);
            h2 = Math.imul(h2 ^ (code + totalLength), 0x85ebca6b);
            h2 = (h2 << 13) | (h2 >>> 19);
            totalLength += 1;
        }
    }
    h2 ^= h2 >>> 16;
    h2 = Math.imul(h2, 0xc2b2ae35);
    h2 ^= h2 >>> 16;
    return `${FONT_JSON_FINGERPRINT_PREFIX}${totalLength}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

/**
 * Compute a compact 64-bit dual-hash + length fingerprint for a font JSON string
 * so dedup caches never retain multi-MB raw JSON strings on the JS heap.
 */
export function fingerprintFontJson(input: string): string {
    return fingerprintFontJsonParts([input]);
}
