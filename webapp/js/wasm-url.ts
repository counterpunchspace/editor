/**
 * Resolves the bundled `babelfont_fontc_web_bg.wasm` asset URL using the same
 * `new URL(..., import.meta.url)` pattern as `wasm-dist/babelfont_fontc_web.js`
 * so webpack deduplicates both references to a single emitted `.wasm` file.
 *
 * Isolated in its own zero-dependency module so Jest (CommonJS) can map it via
 * `moduleNameMapper` without executing `import.meta.url`.
 */
export function getBabelfontWasmUrl(): URL | null {
    try {
        return new URL(
            '../wasm-dist/babelfont_fontc_web_bg.wasm',
            import.meta.url
        );
    } catch {
        return null;
    }
}
