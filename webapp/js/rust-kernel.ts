/**
 * Main-thread shared-memory Rust WASM kernel (`counterpunch-core` + `harfrust`).
 *
 * Initializes a single `SharedArrayBuffer`-backed `WebAssembly.Memory` shared
 * between the main thread (object model handles, `FontDelta` clones, packed
 * canvas geometry buffers, `harfrust` + `skrifa` shaping) and `fontc-worker.ts`
 * (off-thread `fontc` compilation with zero font duplication).
 */

import { Logger } from './logger';
import init, {
    initSync,
    model_open_font_json,
    model_copy_font,
    model_close_font,
    model_publish_shared,
    model_get_shared_font_glyph_count,
    model_compile_handle,
    model_to_json,
    model_take_change_ops_json,
    model_apply_delta,
    model_get_glyph_names,
    model_get_glyph_json,
    model_get_font_meta_json,
    model_get_drawing_render_buffer,
    model_set_node_position,
    model_insert_node,
    model_remove_node,
    model_set_drawing_width,
    model_set_drawing_lsb,
    model_set_drawing_rsb,
    model_get_drawing_lsb,
    model_get_drawing_rsb,
    model_add_anchor,
    model_update_anchor,
    model_remove_anchor,
    model_set_kerning_pair,
    model_get_plugin_setting,
    model_set_plugin_setting,
    model_shape_font,
    model_upsert_glyph_json,
    model_remove_glyph_remote,
    model_apply_remote_patch,
    model_fast_ttf_patch,
    harfrust_create_font,
    harfrust_destroy_font,
    harfrust_set_variations,
    harfrust_shape,
    harfrust_glyph_h_advance,
    harfrust_glyph_to_path
} from '../wasm-dist/babelfont_fontc_web';

const console = new Logger('RustKernel');

export interface RustCompileOptions {
    subsetGlyphs?: string[];
    skipFeatures?: boolean;
    produceVarcTable?: boolean;
    featureOverlay?: string;
}

export interface RustDeltaReport {
    modifiedGlyphs: string[];
    deletedGlyphs: string[];
    glyphOrderDirty: boolean;
    stationsDirty: boolean;
    axesDirty: boolean;
    featuresDirty: boolean;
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

    openFontJson(json: string, automatics?: boolean): number;
    copyFont(handle: number): number;
    closeFont(handle: number): boolean;
    publishShared(handle: number): void;
    getSharedFontGlyphCount(handle: number): number;
    compileHandle(handle: number, options?: RustCompileOptions): Uint8Array;
    toJson(handle: number): string;
    takeChangeOps(handle: number): unknown[];
    applyDelta(targetHandle: number, sourceHandle: number): RustDeltaReport;
    getGlyphNames(handle: number): string[];
    getGlyphJson(handle: number, glyphName: string): string;
    getFontMetaJson(handle: number): string;
    getDrawingRenderBuffer(
        handle: number,
        glyphName: string,
        drawingId: string
    ): Float64Array;
    setNodePosition(
        handle: number,
        glyphName: string,
        drawingId: string,
        shapeIndex: number,
        nodeIndex: number,
        x: number,
        y: number
    ): void;
    insertNode(
        handle: number,
        glyphName: string,
        drawingId: string,
        shapeIndex: number,
        nodeIndex: number,
        x: number,
        y: number,
        nodetype: string,
        smooth: boolean
    ): string;
    removeNode(
        handle: number,
        glyphName: string,
        drawingId: string,
        shapeIndex: number,
        nodeIndex: number
    ): void;
    setDrawingWidth(
        handle: number,
        glyphName: string,
        drawingId: string,
        width: number
    ): void;
    setDrawingLsb(
        handle: number,
        glyphName: string,
        drawingId: string,
        lsb: number
    ): void;
    setDrawingRsb(
        handle: number,
        glyphName: string,
        drawingId: string,
        rsb: number
    ): void;
    getDrawingLsb(handle: number, glyphName: string, drawingId: string): number;
    getDrawingRsb(handle: number, glyphName: string, drawingId: string): number;
    addAnchor(
        handle: number,
        glyphName: string,
        drawingId: string,
        name: string,
        x: number,
        y: number
    ): string;
    updateAnchor(
        handle: number,
        glyphName: string,
        drawingId: string,
        anchorIndex: number,
        name: string | null,
        x: number | null,
        y: number | null
    ): void;
    removeAnchor(
        handle: number,
        glyphName: string,
        drawingId: string,
        anchorIndex: number
    ): void;
    setKerningPair(
        handle: number,
        stationId: string,
        pairKey: string,
        value: number | null
    ): void;
    getPluginSetting(
        handle: number,
        pluginId: string,
        settingId: string
    ): unknown;
    setPluginSetting(
        handle: number,
        pluginId: string,
        settingId: string,
        value: unknown
    ): void;
    shapeFont(
        handle: number,
        text: string,
        location?: Record<string, number>,
        features?: string[]
    ): unknown[];
    upsertGlyphJson(handle: number, glyphJson: string): void;
    removeGlyphRemote(handle: number, glyphName: string): boolean;
    applyRemotePatch(
        handle: number,
        patch: { upsertGlyphs?: unknown[]; removeGlyphs?: string[] }
    ): number;
    fastTtfPatch(
        handle: number,
        subsetGlyphs?: string[],
        skipFeatures?: boolean
    ): Uint8Array;
    createHarfrustHbCompat(): HarfrustHbCompatApi;
}

export type RustKernelState =
    | { kind: 'uninitialized' }
    | { kind: 'loading'; promise: Promise<RustKernelInstance> }
    | { kind: 'ready'; instance: RustKernelInstance }
    | { kind: 'failed'; error: string };

let kernelState: RustKernelState = { kind: 'uninitialized' };

const handleCleanupRegistry: FinalizationRegistry<number> | null =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<number>((handle) => {
              if (kernelState.kind === 'ready') {
                  try {
                      model_close_font(handle);
                  } catch {
                      // Best-effort GC cleanup
                  }
              }
          })
        : null;

export function registerRustHandleForGC(owner: object, handle: number): void {
    handleCleanupRegistry?.register(owner, handle, owner);
}

export function unregisterRustHandleForGC(owner: object): void {
    handleCleanupRegistry?.unregister(owner);
}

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
            const raw = harfrust_shape(
                font.id,
                buffer.text,
                features || '',
                buffer.direction || '',
                buffer.script || '',
                buffer.language || ''
            );
            buffer.result = JSON.parse(raw) as HarfrustShapedGlyph[];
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
        openFontJson(json: string, automatics = true): number {
            return model_open_font_json(json, automatics);
        },
        copyFont(handle: number): number {
            return model_copy_font(handle);
        },
        closeFont(handle: number): boolean {
            return model_close_font(handle);
        },
        publishShared(handle: number): void {
            model_publish_shared(handle);
        },
        getSharedFontGlyphCount(handle: number): number {
            return model_get_shared_font_glyph_count(handle);
        },
        compileHandle(
            handle: number,
            options?: RustCompileOptions
        ): Uint8Array {
            return model_compile_handle(handle, JSON.stringify(options || {}));
        },
        toJson(handle: number): string {
            return model_to_json(handle);
        },
        takeChangeOps(handle: number): unknown[] {
            return JSON.parse(model_take_change_ops_json(handle)) as unknown[];
        },
        applyDelta(
            targetHandle: number,
            sourceHandle: number
        ): RustDeltaReport {
            return JSON.parse(
                model_apply_delta(targetHandle, sourceHandle)
            ) as RustDeltaReport;
        },
        getGlyphNames(handle: number): string[] {
            return JSON.parse(model_get_glyph_names(handle)) as string[];
        },
        getGlyphJson(handle: number, glyphName: string): string {
            return model_get_glyph_json(handle, glyphName);
        },
        getFontMetaJson(handle: number): string {
            return model_get_font_meta_json(handle);
        },
        getDrawingRenderBuffer(
            handle: number,
            glyphName: string,
            drawingId: string
        ): Float64Array {
            return model_get_drawing_render_buffer(
                handle,
                glyphName,
                drawingId
            );
        },
        setNodePosition(
            handle,
            glyphName,
            drawingId,
            shapeIndex,
            nodeIndex,
            x,
            y
        ) {
            model_set_node_position(
                handle,
                glyphName,
                drawingId,
                shapeIndex,
                nodeIndex,
                x,
                y
            );
        },
        insertNode(
            handle,
            glyphName,
            drawingId,
            shapeIndex,
            nodeIndex,
            x,
            y,
            nodetype,
            smooth
        ) {
            return model_insert_node(
                handle,
                glyphName,
                drawingId,
                shapeIndex,
                nodeIndex,
                x,
                y,
                nodetype,
                smooth
            );
        },
        removeNode(handle, glyphName, drawingId, shapeIndex, nodeIndex) {
            model_remove_node(
                handle,
                glyphName,
                drawingId,
                shapeIndex,
                nodeIndex
            );
        },
        setDrawingWidth(handle, glyphName, drawingId, width) {
            model_set_drawing_width(handle, glyphName, drawingId, width);
        },
        setDrawingLsb(handle, glyphName, drawingId, lsb) {
            model_set_drawing_lsb(handle, glyphName, drawingId, lsb);
        },
        setDrawingRsb(handle, glyphName, drawingId, rsb) {
            model_set_drawing_rsb(handle, glyphName, drawingId, rsb);
        },
        getDrawingLsb(handle, glyphName, drawingId) {
            return model_get_drawing_lsb(handle, glyphName, drawingId);
        },
        getDrawingRsb(handle, glyphName, drawingId) {
            return model_get_drawing_rsb(handle, glyphName, drawingId);
        },
        addAnchor(handle, glyphName, drawingId, name, x, y) {
            return model_add_anchor(handle, glyphName, drawingId, name, x, y);
        },
        updateAnchor(handle, glyphName, drawingId, anchorIndex, name, x, y) {
            model_update_anchor(
                handle,
                glyphName,
                drawingId,
                anchorIndex,
                name,
                x,
                y
            );
        },
        removeAnchor(handle, glyphName, drawingId, anchorIndex) {
            model_remove_anchor(handle, glyphName, drawingId, anchorIndex);
        },
        setKerningPair(handle, stationId, pairKey, value) {
            model_set_kerning_pair(handle, stationId, pairKey, value);
        },
        getPluginSetting(handle, pluginId, settingId) {
            return JSON.parse(
                model_get_plugin_setting(handle, pluginId, settingId)
            );
        },
        setPluginSetting(handle, pluginId, settingId, value) {
            model_set_plugin_setting(
                handle,
                pluginId,
                settingId,
                JSON.stringify(value)
            );
        },
        shapeFont(handle, text, location, features) {
            const raw = model_shape_font(
                handle,
                text,
                JSON.stringify(location || {}),
                JSON.stringify(features || [])
            );
            return JSON.parse(raw) as unknown[];
        },
        upsertGlyphJson(handle, glyphJson) {
            model_upsert_glyph_json(handle, glyphJson);
        },
        removeGlyphRemote(handle, glyphName) {
            return model_remove_glyph_remote(handle, glyphName);
        },
        applyRemotePatch(handle, patch) {
            return model_apply_remote_patch(
                handle,
                JSON.stringify({
                    upsertGlyphs: patch.upsertGlyphs || [],
                    removeGlyphs: patch.removeGlyphs || []
                })
            );
        },
        fastTtfPatch(handle, subsetGlyphs, skipFeatures = false) {
            return model_fast_ttf_patch(
                handle,
                subsetGlyphs ? JSON.stringify(subsetGlyphs) : '',
                skipFeatures
            );
        },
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
 * Synchronously initialize the Rust kernel from raw WASM bytes (for Node.js / Jest tests).
 */
export function initRustKernelSync(
    wasmBytes: BufferSource
): RustKernelInstance {
    if (kernelState.kind === 'ready') {
        return kernelState.instance;
    }
    const module = new WebAssembly.Module(wasmBytes);
    const exports = initSync({ module });
    const instance = buildKernelInstance(module, exports.memory);
    kernelState = { kind: 'ready', instance };
    return instance;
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

export interface CanvasPathSink {
    moveTo(x: number, y: number): void;
    lineTo(x: number, y: number): void;
    bezierCurveTo(
        cp1x: number,
        cp1y: number,
        cp2x: number,
        cp2y: number,
        x: number,
        y: number
    ): void;
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
    closePath(): void;
}

/**
 * Trace a packed `Float64Array` render buffer produced by
 * `model_get_drawing_render_buffer` directly into a `Path2D` or
 * `CanvasRenderingContext2D` with zero intermediate JS node allocations.
 *
 * Buffer layout:
 * `[pathCount, (closed, nodeCount, (x, y, typeCode, smooth)...), ...]`
 * `typeCode`: 0 = Move, 1 = Line, 2 = OffCurve, 3 = Curve, 4 = QCurve.
 */
export function traceDrawingRenderBuffer(
    buf: ArrayLike<number>,
    sink: CanvasPathSink
): number {
    if (!buf || buf.length === 0) return 0;
    const pathCount = buf[0] | 0;
    let cursor = 1;
    let tracedPaths = 0;

    for (let p = 0; p < pathCount && cursor + 1 < buf.length; p++) {
        const closed = buf[cursor++] !== 0;
        const nodeCount = buf[cursor++] | 0;
        const base = cursor;
        cursor += nodeCount * 4;
        if (nodeCount === 0 || cursor > buf.length) continue;

        // Find first on-curve node (typeCode !== 2)
        let firstOn = -1;
        for (let i = 0; i < nodeCount; i++) {
            const tc = buf[base + i * 4 + 2] | 0;
            if (tc !== 2) {
                firstOn = i;
                break;
            }
        }
        if (firstOn < 0) continue;

        const startIdx = closed ? (firstOn + nodeCount - 1) % nodeCount : 0;
        let startOn = firstOn;
        if (closed) {
            // Standard Babelfont/UFO closed contour starts at the last on-curve
            // node before wrapping through nodes 0..nodeCount-1.
            for (let i = nodeCount - 1; i >= 0; i--) {
                if ((buf[base + i * 4 + 2] | 0) !== 2) {
                    startOn = i;
                    break;
                }
            }
        }
        void startIdx;

        const sx = buf[base + startOn * 4];
        const sy = buf[base + startOn * 4 + 1];
        sink.moveTo(sx, sy);

        const totalSteps = closed ? nodeCount : nodeCount - 1;
        let off1x = 0;
        let off1y = 0;
        let off2x = 0;
        let off2y = 0;
        let offCount = 0;

        for (let step = 1; step <= totalSteps; step++) {
            const idx = closed ? (startOn + step) % nodeCount : step;
            const x = buf[base + idx * 4];
            const y = buf[base + idx * 4 + 1];
            const tc = buf[base + idx * 4 + 2] | 0;

            if (tc === 2) {
                if (offCount === 0) {
                    off1x = x;
                    off1y = y;
                    offCount = 1;
                } else if (offCount === 1) {
                    off2x = x;
                    off2y = y;
                    offCount = 2;
                } else {
                    // Quadratic implied on-curve midpoint for TrueType chains
                    const midX = (off2x + x) * 0.5;
                    const midY = (off2y + y) * 0.5;
                    sink.quadraticCurveTo(off2x, off2y, midX, midY);
                    off1x = off2x;
                    off1y = off2y;
                    off2x = x;
                    off2y = y;
                }
            } else if (offCount === 0) {
                if (tc === 0) {
                    sink.moveTo(x, y);
                } else {
                    sink.lineTo(x, y);
                }
            } else if (offCount === 1) {
                sink.quadraticCurveTo(off1x, off1y, x, y);
                offCount = 0;
            } else {
                sink.bezierCurveTo(off1x, off1y, off2x, off2y, x, y);
                offCount = 0;
            }
        }

        if (closed) {
            sink.closePath();
        }
        tracedPaths++;
    }
    return tracedPaths;
}
