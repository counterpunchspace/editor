/**
 * Main-thread shared-memory Rust WASM kernel (`counterpunch-core` + `harfrust`).
 *
 * Initializes a single `SharedArrayBuffer`-backed `WebAssembly.Memory` shared
 * between the main thread (`RustDocStore` + `harfrust`/`skrifa` shaping) and
 * `fontc-worker.ts` (off-thread `fontc` compilation with zero font duplication).
 */

import { Logger } from './logger';
import { registerRustDocBackend, type RustDocBackend } from './rust-doc-store';
import {
    compileWasmModule,
    getPreloadedWasmModulePromise,
    getWasmPreloadStartMs
} from './wasm-early-preload';
import { getBabelfontWasmUrl } from './wasm-url';
import init, * as wasmBindings from '../wasm-dist/babelfont_fontc_web';
const {
    harfrust_create_font,
    harfrust_destroy_font,
    harfrust_set_variations,
    harfrust_shape,
    harfrust_glyph_h_advance,
    harfrust_glyph_to_path,
    harfrust_glyph_name
} = wasmBindings;

const console = new Logger('RustKernel');

export interface RustCompileOptions {
    subsetGlyphs?: string[];
    skipFeatures?: boolean;
    produceVarcTable?: boolean;
    featureOverlay?: string;
}

export interface HarfrustShapedGlyph {
    g: number;
    cl: number;
    ax: number;
    ay: number;
    dx: number;
    dy: number;
}

export interface HarfrustCompatBlob {
    readonly bytes: Uint8Array;
    destroy(): void;
}

export interface HarfrustCompatFace {
    readonly blob: HarfrustCompatBlob;
    reference_table(tag: string): Uint8Array | null;
    collectUnicodes(): Set<number>;
    getTableFeatureTags(tableTag: string): string[];
    getTableScriptTags(tableTag: string): string[];
    listNames(): Array<{ nameId: number; language: string }>;
    getName(nameId: number, language?: string): string;
    destroy(): void;
}

export interface HarfrustCompatFont {
    readonly id: number;
    readonly variationEpoch?: number;
    setVariations(variations: Record<string, number>): void;
    glyphToPath(glyphId: number): string;
    glyphHAdvance(glyphId: number): number;
    glyphName(glyphId: number): string;
    glyphOrder?(): string[] | null;
    destroy(): void;
}

export interface HarfrustGlyphInfo {
    codepoint: number;
    cluster: number;
}

export interface HarfrustGlyphPosition {
    x_advance: number;
    y_advance: number;
    x_offset: number;
    y_offset: number;
}

export interface HarfrustCompatBuffer {
    text: string;
    direction: string;
    script: string;
    language: string;
    result: HarfrustShapedGlyph[];
    clearContents(): void;
    addText(text: string): void;
    guessSegmentProperties(): void;
    setDirection(dir: string): void;
    setScript(script: string): void;
    setLanguage(lang: string): void;
    json(): HarfrustShapedGlyph[];
    getGlyphInfos(): HarfrustGlyphInfo[];
    getGlyphPositions(): HarfrustGlyphPosition[];
    destroy(): void;
}

export interface HarfrustHbCompatApi {
    createBlob(fontBytes: Uint8Array): HarfrustCompatBlob;
    createFace(blob: HarfrustCompatBlob, index?: number): HarfrustCompatFace;
    createFont(face: HarfrustCompatFace): HarfrustCompatFont;
    createBuffer(): HarfrustCompatBuffer;
    shape(
        font: HarfrustCompatFont,
        buffer: HarfrustCompatBuffer,
        features?: string
    ): void;
}

export interface RustKernelInstance {
    readonly module: WebAssembly.Module | null;
    readonly memory: WebAssembly.Memory | null;
    readonly isSharedMemory: boolean;
    createHarfrustHbCompat(): HarfrustHbCompatApi;
}

export type RustKernelState =
    | { kind: 'uninitialized' }
    | { kind: 'loading'; promise: Promise<RustKernelInstance> }
    | { kind: 'ready'; instance: RustKernelInstance }
    | { kind: 'failed'; error: string };

let kernelState: RustKernelState = { kind: 'uninitialized' };

function parseSfntTables(bytes: Uint8Array): Map<string, Uint8Array> {
    const tables = new Map<string, Uint8Array>();
    if (bytes.byteLength < 12) return tables;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const numTables = view.getUint16(4, false);
    for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        if (rec + 16 > bytes.byteLength) break;
        const tag = String.fromCharCode(
            bytes[rec],
            bytes[rec + 1],
            bytes[rec + 2],
            bytes[rec + 3]
        );
        const offset = view.getUint32(rec + 8, false);
        const length = view.getUint32(rec + 12, false);
        if (offset + length <= bytes.byteLength) {
            tables.set(tag, bytes.subarray(offset, offset + length));
        }
    }
    return tables;
}

interface RustSfntSummary {
    unicodes: number[];
    names: Array<{ nameId: number; language: string; text: string }>;
    gsubScripts: string[];
    gsubFeatures: string[];
    gposScripts: string[];
    gposFeatures: string[];
}

function inspectSfntSummaryRust(bytes: Uint8Array): RustSfntSummary {
    const fn = (
        wasmBindings as {
            core_inspect_sfnt_summary?: (bytes: Uint8Array) => string;
        } | null
    )?.core_inspect_sfnt_summary;
    if (typeof fn === 'function') {
        try {
            const raw = fn(bytes);
            if (raw) return JSON.parse(raw) as RustSfntSummary;
        } catch {
            // Fall through to empty summary on invalid/truncated SFNT bytes.
        }
    }
    return {
        unicodes: [],
        names: [],
        gsubScripts: [],
        gsubFeatures: [],
        gposScripts: [],
        gposFeatures: []
    };
}

const fnv1aHashByBytes = new WeakMap<Uint8Array, number>();

function buildHarfrustHbCompat(): HarfrustHbCompatApi {
    return {
        createBlob(fontBytes: Uint8Array): HarfrustCompatBlob {
            return {
                bytes: fontBytes,
                destroy() {
                    // No-op: bytes are owned by JS Uint8Array until createFont registers them in Rust.
                }
            };
        },
        createFace(blob: HarfrustCompatBlob): HarfrustCompatFace {
            let tablesCache: Map<string, Uint8Array> | null = null;
            let summaryCache: RustSfntSummary | null = null;
            const getTables = (): Map<string, Uint8Array> => {
                if (!tablesCache) {
                    tablesCache = parseSfntTables(blob.bytes);
                }
                return tablesCache;
            };
            const getSummary = (): RustSfntSummary => {
                if (!summaryCache) {
                    summaryCache = inspectSfntSummaryRust(blob.bytes);
                }
                return summaryCache;
            };
            return {
                blob,
                reference_table(tag: string): Uint8Array | null {
                    return getTables().get(tag) ?? null;
                },
                collectUnicodes(): Set<number> {
                    return new Set(getSummary().unicodes);
                },
                getTableScriptTags(tableTag: string): string[] {
                    if (tableTag === 'GSUB') return getSummary().gsubScripts;
                    if (tableTag === 'GPOS') return getSummary().gposScripts;
                    return [];
                },
                getTableFeatureTags(tableTag: string): string[] {
                    if (tableTag === 'GSUB') return getSummary().gsubFeatures;
                    if (tableTag === 'GPOS') return getSummary().gposFeatures;
                    return [];
                },
                listNames(): Array<{ nameId: number; language: string }> {
                    return getSummary().names.map(({ nameId, language }) => ({
                        nameId,
                        language
                    }));
                },
                getName(nameId: number, language?: string): string {
                    const all = getSummary().names;
                    if (language) {
                        const exact = all.find(
                            (e) =>
                                e.nameId === nameId && e.language === language
                        );
                        if (exact) return exact.text;
                    }
                    const fallback = all.find((e) => e.nameId === nameId);
                    return fallback ? fallback.text : '';
                },
                destroy() {
                    tablesCache = null;
                    summaryCache = null;
                }
            };
        },
        createFont(face: HarfrustCompatFace): HarfrustCompatFont {
            const fromLastCompiled = (
                wasmBindings as {
                    harfrust_create_font_from_last_compiled?: (
                        expectedLen: number,
                        expectedFnv1a: number
                    ) => number | null | undefined;
                }
            ).harfrust_create_font_from_last_compiled;
            let fastId: number | null | undefined;
            if (typeof fromLastCompiled === 'function') {
                const bytes = face.blob.bytes;
                let cachedHash = fnv1aHashByBytes.get(bytes);
                if (cachedHash === undefined) {
                    let h = 0x811c9dc5;
                    for (let i = 0; i < bytes.length; i += 1) {
                        h ^= bytes[i];
                        h = Math.imul(h, 0x01000193);
                    }
                    cachedHash = h >>> 0;
                    fnv1aHashByBytes.set(bytes, cachedHash);
                }
                fastId = fromLastCompiled(bytes.length, cachedHash);
            }
            const id =
                typeof fastId === 'number'
                    ? fastId
                    : harfrust_create_font(face.blob.bytes);
            let destroyed = false;
            let lastVariationsJson: string | null = null;
            let variationEpoch = 0;
            const MAX_HARFRUST_PATH_CACHE = 64;
            const pathCache = new Map<number, string>();
            return {
                id,
                get variationEpoch(): number {
                    return variationEpoch;
                },
                setVariations(variations: Record<string, number>) {
                    if (destroyed) return;
                    const normalized = variations || {};
                    const typedFn = (
                        wasmBindings as {
                            harfrust_set_variations_typed?: (
                                fontId: number,
                                tagsPacked: Uint32Array,
                                values: Float32Array
                            ) => void;
                        }
                    ).harfrust_set_variations_typed;
                    if (typeof typedFn === 'function') {
                        const entries = Object.entries(normalized);
                        let validCount = 0;
                        for (let i = 0; i < entries.length; i += 1) {
                            const [tag, value] = entries[i];
                            if (
                                tag.length === 4 &&
                                typeof value === 'number' &&
                                Number.isFinite(value)
                            ) {
                                validCount += 1;
                            }
                        }
                        const tagsPacked = new Uint32Array(validCount);
                        const values = new Float32Array(validCount);
                        let key = '';
                        let idx = 0;
                        for (let i = 0; i < entries.length; i += 1) {
                            const [tag, value] = entries[i];
                            if (
                                tag.length !== 4 ||
                                typeof value !== 'number' ||
                                !Number.isFinite(value)
                            ) {
                                continue;
                            }
                            tagsPacked[idx] =
                                ((tag.charCodeAt(0) & 0xff) << 24) |
                                ((tag.charCodeAt(1) & 0xff) << 16) |
                                ((tag.charCodeAt(2) & 0xff) << 8) |
                                (tag.charCodeAt(3) & 0xff);
                            values[idx] = value;
                            key += `${idx ? ',' : ''}${tag}=${value}`;
                            idx += 1;
                        }
                        if (key === lastVariationsJson) return;
                        lastVariationsJson = key;
                        variationEpoch += 1;
                        pathCache.clear();
                        typedFn(id, tagsPacked, values);
                        return;
                    }
                    const nextJson = JSON.stringify(normalized);
                    if (nextJson === lastVariationsJson) return;
                    lastVariationsJson = nextJson;
                    variationEpoch += 1;
                    pathCache.clear();
                    harfrust_set_variations(id, nextJson);
                },
                glyphToPath(glyphId: number): string {
                    if (destroyed) return '';
                    const cached = pathCache.get(glyphId);
                    if (cached !== undefined) {
                        pathCache.delete(glyphId);
                        pathCache.set(glyphId, cached);
                        return cached;
                    }
                    const path = harfrust_glyph_to_path(id, glyphId);
                    if (pathCache.size >= MAX_HARFRUST_PATH_CACHE) {
                        const oldestKey = pathCache.keys().next().value;
                        if (oldestKey !== undefined)
                            pathCache.delete(oldestKey);
                    }
                    pathCache.set(glyphId, path);
                    return path;
                },
                glyphHAdvance(glyphId: number): number {
                    if (destroyed) return 0;
                    return harfrust_glyph_h_advance(id, glyphId);
                },
                glyphName(glyphId: number): string {
                    if (destroyed) return '';
                    return harfrust_glyph_name(id, glyphId);
                },
                glyphOrder(): string[] | null {
                    if (destroyed) return null;
                    const fn = (
                        wasmBindings as {
                            harfrust_glyph_order?: (
                                fontId: number
                            ) => string[] | null | undefined;
                        }
                    ).harfrust_glyph_order;
                    if (typeof fn !== 'function') return null;
                    try {
                        const order = fn(id);
                        return Array.isArray(order) ? order : null;
                    } catch {
                        return null;
                    }
                },
                destroy() {
                    if (destroyed) return;
                    destroyed = true;
                    pathCache.clear();
                    harfrust_destroy_font(id);
                }
            };
        },
        createBuffer(): HarfrustCompatBuffer {
            return {
                text: '',
                direction: '',
                script: '',
                language: '',
                result: [],
                clearContents() {
                    this.text = '';
                    this.direction = '';
                    this.script = '';
                    this.language = '';
                    this.result = [];
                },
                addText(text: string) {
                    this.text += text;
                },
                guessSegmentProperties() {
                    // harfrust calls buffer.guess_segment_properties() automatically in Rust
                },
                setDirection(dir: string) {
                    this.direction = dir || '';
                },
                setScript(script: string) {
                    this.script = script || '';
                },
                setLanguage(lang: string) {
                    this.language = lang || '';
                },
                json(): HarfrustShapedGlyph[] {
                    return this.result;
                },
                getGlyphInfos(): HarfrustGlyphInfo[] {
                    return this.result.map((g) => ({
                        codepoint: g.g,
                        cluster: g.cl
                    }));
                },
                getGlyphPositions(): HarfrustGlyphPosition[] {
                    return this.result.map((g) => ({
                        x_advance: g.ax,
                        y_advance: g.ay,
                        x_offset: g.dx,
                        y_offset: g.dy
                    }));
                },
                destroy() {
                    this.result = [];
                }
            };
        },
        shape(
            font: HarfrustCompatFont,
            buffer: HarfrustCompatBuffer,
            features?: string
        ): void {
            const packed = harfrust_shape(
                font.id,
                buffer.text,
                features || '',
                buffer.direction || '',
                buffer.script || '',
                buffer.language || ''
            );
            const count = (packed.length / 6) | 0;
            const result: HarfrustShapedGlyph[] = new Array(count);
            for (let i = 0, o = 0; i < count; i++, o += 6) {
                result[i] = {
                    g: packed[o],
                    cl: packed[o + 1],
                    ax: packed[o + 2],
                    ay: packed[o + 3],
                    dx: packed[o + 4],
                    dy: packed[o + 5]
                };
            }
            buffer.result = result;
        }
    };
}

function buildKernelInstance(
    module: WebAssembly.Module | null,
    memory: WebAssembly.Memory | null
): RustKernelInstance {
    const isSharedMemory =
        memory !== null &&
        typeof SharedArrayBuffer !== 'undefined' &&
        memory.buffer instanceof SharedArrayBuffer;
    if (memory !== null && typeof globalThis !== 'undefined') {
        (globalThis as Record<string, unknown>).__wasmMemory = memory;
    }

    return {
        module,
        memory,
        isSharedMemory,
        createHarfrustHbCompat: buildHarfrustHbCompat
    };
}

export function getRustKernelState(): Readonly<RustKernelState> {
    return kernelState;
}

export function getRustKernelIfReady(): RustKernelInstance | null {
    return kernelState.kind === 'ready' ? kernelState.instance : null;
}

/**
 * Lazily initialize the browser shared-memory Rust WASM kernel once per window.
 */
export async function ensureRustKernelReady(
    wasmUrl?: string | URL
): Promise<RustKernelInstance> {
    if (kernelState.kind === 'ready') {
        return kernelState.instance;
    }
    if (kernelState.kind === 'loading') {
        return kernelState.promise;
    }
    const promise = (async () => {
        try {
            const t0 = performance.now();
            let compiledModule: WebAssembly.Module | null = null;
            let usedPreload = false;
            const resolvedUrl = wasmUrl ?? getBabelfontWasmUrl();
            if (!wasmUrl) {
                const preloaded = getPreloadedWasmModulePromise();
                if (preloaded) {
                    try {
                        compiledModule = await preloaded;
                        usedPreload = true;
                    } catch {
                        compiledModule = null;
                    }
                }
            }
            if (
                !compiledModule &&
                resolvedUrl &&
                typeof fetch === 'function' &&
                typeof WebAssembly !== 'undefined' &&
                typeof WebAssembly.compile === 'function'
            ) {
                try {
                    compiledModule = await compileWasmModule(resolvedUrl);
                } catch {
                    compiledModule = null;
                }
            }
            const exports = compiledModule
                ? await init({ module_or_path: compiledModule })
                : wasmUrl
                  ? await init({ module_or_path: wasmUrl })
                  : await init();
            registerRustDocBackend(wasmBindings as unknown as RustDocBackend);
            const memory =
                exports && typeof exports === 'object' && 'memory' in exports
                    ? exports.memory
                    : null;
            const instance = buildKernelInstance(compiledModule, memory);
            kernelState = { kind: 'ready', instance };
            const preloadStart = getWasmPreloadStartMs();
            const preloadInfo =
                usedPreload && preloadStart !== null
                    ? `, preloaded=true, sincePreload=${(performance.now() - preloadStart).toFixed(1)}ms`
                    : ', preloaded=false';
            const readyMsg = `[WASM] Rust kernel ready in ${(performance.now() - t0).toFixed(1)}ms (sharedMemory=${instance.isSharedMemory}, sharedModule=${instance.module !== null}${preloadInfo})`;
            console.log(readyMsg);
            if (instance.isSharedMemory || instance.module !== null) {
                globalThis.console.log(readyMsg);
            }
            return instance;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            kernelState = { kind: 'failed', error: msg };
            console.error('Failed to initialize Rust kernel:', err);
            throw err;
        }
    })();
    kernelState = { kind: 'loading', promise };
    return promise;
}
