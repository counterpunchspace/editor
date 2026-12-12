/**
 * Main-thread shared-memory Rust WASM kernel (`counterpunch-core` + `harfrust`).
 *
 * Initializes a single `SharedArrayBuffer`-backed `WebAssembly.Memory` shared
 * between the main thread (`RustDocStore` + `harfrust`/`skrifa` shaping) and
 * `fontc-worker.ts` (off-thread `fontc` compilation with zero font duplication).
 */

import { Logger } from './logger';
import init, {
    harfrust_create_font,
    harfrust_destroy_font,
    harfrust_set_variations,
    harfrust_shape,
    harfrust_glyph_h_advance,
    harfrust_glyph_to_path,
    harfrust_glyph_name
} from '../wasm-dist/babelfont_fontc_web';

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
    destroy(): void;
}

export interface HarfrustCompatFont {
    readonly id: number;
    setVariations(variations: Record<string, number>): void;
    glyphToPath(glyphId: number): string;
    glyphHAdvance(glyphId: number): number;
    glyphName(glyphId: number): string;
    destroy(): void;
}

export interface HarfrustCompatBuffer {
    text: string;
    direction: string;
    script: string;
    language: string;
    result: HarfrustShapedGlyph[];
    addText(text: string): void;
    guessSegmentProperties(): void;
    setDirection(dir: string): void;
    setScript(script: string): void;
    setLanguage(lang: string): void;
    json(): HarfrustShapedGlyph[];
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
            return {
                blob,
                destroy() {
                    // No-op
                }
            };
        },
        createFont(face: HarfrustCompatFace): HarfrustCompatFont {
            const id = harfrust_create_font(face.blob.bytes);
            let destroyed = false;
            return {
                id,
                setVariations(variations: Record<string, number>) {
                    if (destroyed) return;
                    harfrust_set_variations(
                        id,
                        JSON.stringify(variations || {})
                    );
                },
                glyphToPath(glyphId: number): string {
                    if (destroyed) return '';
                    return harfrust_glyph_to_path(id, glyphId);
                },
                glyphHAdvance(glyphId: number): number {
                    if (destroyed) return 0;
                    return harfrust_glyph_h_advance(id, glyphId);
                },
                glyphName(glyphId: number): string {
                    if (destroyed) return '';
                    return harfrust_glyph_name(id, glyphId);
                },
                destroy() {
                    if (destroyed) return;
                    destroyed = true;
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
