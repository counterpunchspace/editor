/**
 * Main-thread shared-memory Rust WASM kernel (`counterpunch-core` + `harfrust`).
 *
 * Initializes a single `SharedArrayBuffer`-backed `WebAssembly.Memory` shared
 * between the main thread (`RustDocStore` + `harfrust`/`skrifa` shaping) and
 * `fontc-worker.ts` (off-thread `fontc` compilation with zero font duplication).
 */

import { Logger } from './logger';
import { registerRustDocBackend, type RustDocBackend } from './rust-doc-store';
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

function collectCmapUnicodes(cmap: Uint8Array | null): Set<number> {
    const unicodes = new Set<number>();
    if (!cmap || cmap.byteLength < 4) return unicodes;
    const view = new DataView(cmap.buffer, cmap.byteOffset, cmap.byteLength);
    const numTables = view.getUint16(2, false);
    for (let i = 0; i < numTables; i++) {
        const rec = 4 + i * 8;
        if (rec + 8 > cmap.byteLength) break;
        const platformId = view.getUint16(rec, false);
        const encodingId = view.getUint16(rec + 2, false);
        const subOffset = view.getUint32(rec + 4, false);
        const isUnicode =
            platformId === 0 ||
            (platformId === 3 && (encodingId === 1 || encodingId === 10));
        if (!isUnicode || subOffset + 4 > cmap.byteLength) continue;
        const format = view.getUint16(subOffset, false);
        if (format === 4 && subOffset + 14 <= cmap.byteLength) {
            const segCount = view.getUint16(subOffset + 6, false) >> 1;
            const endCodesOff = subOffset + 14;
            const startCodesOff = endCodesOff + segCount * 2 + 2;
            const idDeltaOff = startCodesOff + segCount * 2;
            const idRangeOff = idDeltaOff + segCount * 2;
            if (idRangeOff + segCount * 2 > cmap.byteLength) continue;
            for (let s = 0; s < segCount; s++) {
                const endCode = view.getUint16(endCodesOff + s * 2, false);
                const startCode = view.getUint16(startCodesOff + s * 2, false);
                if (startCode === 0xffff && endCode === 0xffff) break;
                const idDelta = view.getInt16(idDeltaOff + s * 2, false);
                const idRangeOffset = view.getUint16(idRangeOff + s * 2, false);
                for (let cp = startCode; cp <= endCode; cp++) {
                    let gid = 0;
                    if (idRangeOffset === 0) {
                        gid = (cp + idDelta) & 0xffff;
                    } else {
                        const ro =
                            idRangeOff +
                            s * 2 +
                            idRangeOffset +
                            (cp - startCode) * 2;
                        if (ro + 2 <= cmap.byteLength) {
                            const glyphIdx = view.getUint16(ro, false);
                            gid =
                                glyphIdx === 0
                                    ? 0
                                    : (glyphIdx + idDelta) & 0xffff;
                        }
                    }
                    if (gid !== 0) unicodes.add(cp);
                }
            }
        } else if (format === 12 && subOffset + 16 <= cmap.byteLength) {
            const numGroups = view.getUint32(subOffset + 12, false);
            for (let g = 0; g < numGroups; g++) {
                const go = subOffset + 16 + g * 12;
                if (go + 12 > cmap.byteLength) break;
                const startChar = view.getUint32(go, false);
                const endChar = view.getUint32(go + 4, false);
                const startGlyph = view.getUint32(go + 8, false);
                for (let cp = startChar; cp <= endChar; cp++) {
                    if (startGlyph + (cp - startChar) !== 0) {
                        unicodes.add(cp);
                    }
                }
            }
        }
    }
    return unicodes;
}

function parseNameTable(
    nameBytes: Uint8Array | null
): Array<{ nameId: number; language: string; text: string }> {
    const entries: Array<{ nameId: number; language: string; text: string }> =
        [];
    if (!nameBytes || nameBytes.byteLength < 6) return entries;
    const view = new DataView(
        nameBytes.buffer,
        nameBytes.byteOffset,
        nameBytes.byteLength
    );
    const count = view.getUint16(2, false);
    const stringOffset = view.getUint16(4, false);
    for (let i = 0; i < count; i++) {
        const rec = 6 + i * 12;
        if (rec + 12 > nameBytes.byteLength) break;
        const platformId = view.getUint16(rec, false);
        const encodingId = view.getUint16(rec + 2, false);
        const languageId = view.getUint16(rec + 4, false);
        const nameId = view.getUint16(rec + 6, false);
        const length = view.getUint16(rec + 8, false);
        const offset = stringOffset + view.getUint16(rec + 10, false);
        if (offset + length > nameBytes.byteLength) continue;
        const slice = nameBytes.subarray(offset, offset + length);
        let text = '';
        if (
            platformId === 0 ||
            (platformId === 3 && (encodingId === 1 || encodingId === 10))
        ) {
            const chars: string[] = [];
            for (let j = 0; j + 1 < slice.byteLength; j += 2) {
                chars.push(String.fromCharCode((slice[j] << 8) | slice[j + 1]));
            }
            text = chars.join('');
        } else if (platformId === 1 && encodingId === 0) {
            const chars: string[] = [];
            for (let j = 0; j < slice.byteLength; j++) {
                chars.push(String.fromCharCode(slice[j]));
            }
            text = chars.join('');
        } else {
            continue;
        }
        const language =
            platformId === 3 && languageId === 0x0409
                ? 'en'
                : platformId === 1 && languageId === 0
                  ? 'en'
                  : String(languageId);
        entries.push({ nameId, language, text });
    }
    return entries;
}

function readOtLayoutTagList(
    tableBytes: Uint8Array | null,
    headerListOffsetPos: number
): string[] {
    if (!tableBytes || tableBytes.byteLength < headerListOffsetPos + 2) {
        return [];
    }
    const view = new DataView(
        tableBytes.buffer,
        tableBytes.byteOffset,
        tableBytes.byteLength
    );
    const listOffset = view.getUint16(headerListOffsetPos, false);
    if (listOffset === 0 || listOffset + 2 > tableBytes.byteLength) {
        return [];
    }
    const count = view.getUint16(listOffset, false);
    const tags: string[] = [];
    for (let i = 0; i < count; i++) {
        const rec = listOffset + 2 + i * 6;
        if (rec + 6 > tableBytes.byteLength) break;
        tags.push(
            String.fromCharCode(
                tableBytes[rec],
                tableBytes[rec + 1],
                tableBytes[rec + 2],
                tableBytes[rec + 3]
            )
        );
    }
    return tags;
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
            let namesCache: Array<{
                nameId: number;
                language: string;
                text: string;
            }> | null = null;
            const getTables = (): Map<string, Uint8Array> => {
                if (!tablesCache) {
                    tablesCache = parseSfntTables(blob.bytes);
                }
                return tablesCache;
            };
            const getNames = () => {
                if (!namesCache) {
                    namesCache = parseNameTable(
                        getTables().get('name') ?? null
                    );
                }
                return namesCache;
            };
            return {
                blob,
                reference_table(tag: string): Uint8Array | null {
                    return getTables().get(tag) ?? null;
                },
                collectUnicodes(): Set<number> {
                    return collectCmapUnicodes(getTables().get('cmap') ?? null);
                },
                getTableScriptTags(tableTag: string): string[] {
                    return readOtLayoutTagList(
                        getTables().get(tableTag) ?? null,
                        4
                    );
                },
                getTableFeatureTags(tableTag: string): string[] {
                    return readOtLayoutTagList(
                        getTables().get(tableTag) ?? null,
                        6
                    );
                },
                listNames(): Array<{ nameId: number; language: string }> {
                    return getNames().map(({ nameId, language }) => ({
                        nameId,
                        language
                    }));
                },
                getName(nameId: number, language?: string): string {
                    const all = getNames();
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
                    namesCache = null;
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
                    const nextJson = JSON.stringify(variations || {});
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
            const exports = wasmUrl
                ? await init({ module_or_path: wasmUrl })
                : await init();
            registerRustDocBackend(wasmBindings as unknown as RustDocBackend);
            const memory =
                exports && typeof exports === 'object' && 'memory' in exports
                    ? exports.memory
                    : null;
            const instance = buildKernelInstance(null, memory);
            kernelState = { kind: 'ready', instance };
            console.log(
                `Rust kernel ready in ${(performance.now() - t0).toFixed(1)}ms (sharedMemory=${instance.isSharedMemory})`
            );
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
