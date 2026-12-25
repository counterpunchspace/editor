/**
 * Zero-heavy-dependency early WASM preload.
 *
 * Imported as line 1 of `bootstrap.ts` so the ~20 MiB `babelfont_fontc_web_bg.wasm`
 * fetch and streaming compilation start BEFORE all other static ESM modules
 * evaluate, overlapping with JS module evaluation, DOM parse, auth, and `/pack`.
 */

import { getBabelfontWasmUrl } from './wasm-url';

let preloadedModulePromise: Promise<WebAssembly.Module> | null = null;
let preloadStartMs: number | null = null;

/**
 * Fetch and compile a WebAssembly.Module once using `WebAssembly.compileStreaming`
 * when available and served with `application/wasm`, falling back to
 * `arrayBuffer()` + `WebAssembly.compile()`.
 */
export async function compileWasmModule(
    wasmSrc: string | URL
): Promise<WebAssembly.Module> {
    const response = await fetch(wasmSrc);
    if (!response.ok) {
        throw new Error(
            `Failed to fetch WASM module (${response.status} ${response.statusText})`
        );
    }
    if (typeof WebAssembly.compileStreaming === 'function') {
        const contentType = response.headers?.get?.('Content-Type') || '';
        if (contentType.includes('application/wasm')) {
            try {
                return await WebAssembly.compileStreaming(response);
            } catch {
                // Fall back to arrayBuffer + WebAssembly.compile if streaming
                // compilation fails (e.g. non-standard Response or MIME quirk).
                const retryResponse = await fetch(wasmSrc);
                if (!retryResponse.ok) {
                    throw new Error(
                        `Failed to fetch WASM module (${retryResponse.status} ${retryResponse.statusText})`
                    );
                }
                const bytes = await retryResponse.arrayBuffer();
                return await WebAssembly.compile(bytes);
            }
        }
    }
    const bytes = await response.arrayBuffer();
    return await WebAssembly.compile(bytes);
}

function startEarlyWasmPreload(): void {
    if (
        typeof window === 'undefined' ||
        typeof fetch !== 'function' ||
        typeof WebAssembly === 'undefined' ||
        typeof WebAssembly.compile !== 'function'
    ) {
        return;
    }
    const wasmUrl = getBabelfontWasmUrl();
    if (!wasmUrl) {
        return;
    }
    preloadStartMs =
        typeof performance !== 'undefined' ? performance.now() : null;
    preloadedModulePromise = compileWasmModule(wasmUrl);
    // Avoid unhandled rejection if preload fails before rust-kernel consumes it;
    // rust-kernel observes the rejection and falls back cleanly.
    preloadedModulePromise.catch(() => undefined);
}

startEarlyWasmPreload();

export function getPreloadedWasmModulePromise(): Promise<WebAssembly.Module> | null {
    return preloadedModulePromise;
}

export function getWasmPreloadStartMs(): number | null {
    return preloadStartMs;
}
