/**
 * Confirm the model through the compiled font: what a window compiled for
 * editing, read with HarfBuzz and a few table parsers, against what its
 * model says the font holds. The fuzz compares compiles with each other
 * elsewhere; this is what proves an edit reached the binary at all.
 *
 * The page only collects: the model's flattened outlines, anchors and
 * font data, and the binary's outlines, advances, shaping results and raw
 * tables. Parsing and comparing happen here, in plain functions.
 *
 * Compiled outlines are quadratic and rounded, so outlines compare as
 * contours (signed area and bounds, within a unit or two), never as nodes.
 */
import type { Page } from '@playwright/test';
import type { FuzzEdit, FuzzSnapshot } from './cloud-collab-fuzz';

let cachedNodeWasmStrokeExpander:
    ((pathsJson: string, removeOverlaps: boolean) => string) | null | undefined;

const NODE_STROKE_EXPAND_LRU_MAX = 256;
const nodeStrokeExpandCache = new Map<string, ModelPath[] | null>();

function expandStrokedModelPathNode(path: ModelPath): ModelPath[] | null {
    const fs = path.format_specific as
        Record<string, Record<string, unknown> | undefined> | undefined;
    const attr = fs?.['com.schriftgestalt.Glyphs.attr'];
    const hasPen = Boolean(
        fs?.['com.counterpunch.pen'] || attr?.['com.counterpunch.pen']
    );
    if (!hasPen && (!attr || !(Number(attr.strokeWidth) > 0))) return null;
    if (cachedNodeWasmStrokeExpander === undefined) {
        try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const mod = require('../../wasm-dist-node/babelfont_fontc_web');
            cachedNodeWasmStrokeExpander =
                typeof mod?.expand_stroked_paths_json === 'function'
                    ? mod.expand_stroked_paths_json
                    : null;
        } catch {
            cachedNodeWasmStrokeExpander = null;
        }
    }
    if (!cachedNodeWasmStrokeExpander) return null;
    const payloadJson = JSON.stringify([
        {
            nodes: (path.nodes ?? []).map((n) => ({
                x: Number(n.x),
                y: Number(n.y),
                nodetype: String(n.nodetype ?? 'Line'),
                ...(n.smooth ? { smooth: true } : {}),
                ...(n.format_specific
                    ? { format_specific: n.format_specific }
                    : {})
            })),
            closed: Boolean(path.closed),
            format_specific: path.format_specific
        }
    ]);
    if (nodeStrokeExpandCache.has(payloadJson)) {
        const hit = nodeStrokeExpandCache.get(payloadJson) ?? null;
        nodeStrokeExpandCache.delete(payloadJson);
        nodeStrokeExpandCache.set(payloadJson, hit);
        return hit;
    }
    try {
        const raw = cachedNodeWasmStrokeExpander(payloadJson, false);
        const parsed = JSON.parse(raw);
        const result =
            Array.isArray(parsed) && parsed.length > 0
                ? (parsed as ModelPath[])
                : null;
        if (nodeStrokeExpandCache.size >= NODE_STROKE_EXPAND_LRU_MAX) {
            const oldestKey = nodeStrokeExpandCache.keys().next().value;
            if (oldestKey !== undefined) {
                nodeStrokeExpandCache.delete(oldestKey);
            }
        }
        nodeStrokeExpandCache.set(payloadJson, result);
        return result;
    } catch {
        return null;
    }
}

export type Point = { x: number; y: number };
export type ModelNode = {
    x: number;
    y: number;
    nodetype?: string;
    smooth?: boolean;
    format_specific?: Record<string, unknown>;
};
export type ModelPath = {
    nodes: ModelNode[];
    closed?: boolean;
    format_specific?: Record<string, unknown>;
    /**
     * True when this path was decomposed by `fontir` from a component under a
     * negative-determinant transform (matching `fontir`'s
     * `if xform.determinant() < 0.0 { contour.reverse_subpaths() }`).
     */
    decomposedNegativeDet?: boolean;
    /**
     * FH-81f: Optional component affine `[a, b, c, d, tx, ty]` deferred until
     * AFTER `expandStrokedModelPathNode` runs on the component's local skeleton,
     * matching Rust `ExpandStrokes` -> `DecomposeComponents` order.
     */
    componentTransform?: [number, number, number, number, number, number];
};
export type Location = Record<string, number>;

export type ModelDrawingFacts = {
    location: Location;
    width: number;
    /** Flattened outline, or null when components could not be resolved. */
    paths: ModelPath[] | null;
    /** FS-21: Optional shard-scoped cache key for non-component drawings. */
    pathsKey?: string;
    anchors: Array<{ name: string; x: number; y: number }>;
};

export type BinarySectionKey =
    | 'outlines'
    | 'cmap'
    | 'substitutions'
    | 'variationSamples'
    | 'marks'
    | 'kerning'
    | 'tables';
export type BinarySectionHashes = Partial<Record<BinarySectionKey, string>>;

export type BinaryOutlinesDelta = {
    baseHash: string;
    removedLocations: string[];
    locations: Record<
        string,
        {
            isArray: boolean;
            length?: number;
            changed: Array<[number, [string, number]]>;
            removedGids?: number[];
        }
    >;
};

export type ModelGlyphFacts = {
    name: string;
    productionName: string | null;
    category: string;
    /** FS-23: Non-component glyph cache key for CDP omission. */
    cacheKey?: string;
    /**
     * A mark of subcategory Nonspacing, stated or (without one) a combining
     * character, as Glyphs' data has it. It compiles without an advance.
     */
    nonspacing: boolean;
    codepoints: number[];
    hasComponents: boolean;
    /** By station id. */
    stations: Record<string, ModelDrawingFacts>;
    free: ModelDrawingFacts[];
    variations: Array<{
        rules: Array<{ axis: string; min?: number; max?: number }>;
        stations: Record<string, ModelDrawingFacts>;
    }>;
};

export type RawFacts = {
    error?: string;
    /** SHA-256 (or FNV fallback) hex hash of the compiled TTF bytes. */
    binaryHash?: string;
    /**
     * When `knownBinaryHashes` matched `binaryHash` on a seed-cache hit (FS-18),
     * `binary` is omitted (`null`) over CDP and Node reattaches it from its LRU.
     */
    cachedBinaryHash?: string;
    /** FS-20: Per-section SFNT cache hashes for the extracted binary. */
    sectionHashes?: BinarySectionHashes;
    /**
     * FS-20: Sections omitted over CDP because `knownSectionHashes` matched;
     * Node reattaches them before `compareBinaryWithModel()`.
     */
    cachedSectionHashes?: BinarySectionHashes;
    /** FS-24: Incremental outlines delta against `knownSectionHashes.outlines`. */
    outlinesDelta?: BinaryOutlinesDelta;
    /** FS-23: Non-component `model.glyphs` entries omitted over CDP. */
    omittedModelGlyphKeys?: Array<{ index: number; cacheKey: string }>;
    /** Lightweight per-window JS heap & WASM linear memory telemetry (MB). */
    memory?: { heapMb: number; wasmMb: number };
    /** FS-33: Cloud plugin pending sync count for the active asset. */
    pendingSyncCount?: number;
    model: {
        axes: Array<{
            tag: string;
            min: number;
            default: number;
            max: number;
            hidden?: boolean;
            map?: Array<[number, number]> | null;
        }>;
        stations: Array<{
            id: string;
            location: Location;
            metrics: Record<string, number>;
            kerning: Record<string, number>;
            /** The pairs that are right-to-left, of `kerning`. */
            rtlPairs?: string[];
        }>;
        firstGroups: Record<string, string[]>;
        secondGroups: Record<string, string[]>;
        glyphs: ModelGlyphFacts[];
        features: Array<{ tag: string; code: string }>;
        languageSystems: string;
        /** Kerning and groups as the window's documents hold them. */
        documents: {
            kerning: Record<string, Record<string, number>>;
            firstGroups: Record<string, string[]>;
            secondGroups: Record<string, string[]>;
        } | null;
        designer: string | null;
        version: [number, number];
        vendor: string | null;
        panose?: number[] | null;
        upm?: number | null;
        instances: Array<{ name: string; location: Location }>;
    };
    binary: {
        glyphNames: string[];
        /** By location key, per glyph id: [svg path, advance]. */
        outlines: Record<
            string,
            Array<[string, number]> | Record<number, [string, number]>
        >;
        unicodes: number[];
        /** Codepoint to glyph id, shaped alone at the default location. */
        cmap: Record<string, number>;
        gsubFeatures: string[];
        gsubScripts: string[];
        /** `tag:codepoint` to glyph id, shaped with that feature on. */
        substitutions: Record<string, number>;
        /** Base glyph name to [location key, glyph id] samples. */
        variationSamples: Record<string, Array<[string, number]>>;
        /** `base+mark@locationKey` to [base gid, mark gid, dx, dy]. */
        marks: Record<string, [number, number, number, number]>;
        /** `left:right@locationKey` to [left gid, kern]. */
        kerning: Record<string, [number, number]>;
        names: Record<string, string>;
        tables: Record<string, string | null>;
    };
    compiledOutlines?: {
        editing: Array<{ path: string; advance: number }> | null;
        fresh: Array<{ path: string; advance: number }> | null;
        freshHash?: string | null;
        seedHash?: string | null;
        unchanged?: boolean;
        error?: string;
    };
    composites?: {
        mismatches: string[];
        compileReady: boolean;
    };
    tiles?: {
        staleNames: string[];
        outlinesHash: string | null;
        state?: Array<{
            name: string;
            tileStale: boolean;
            outline: string | null;
        }>;
        description?: string[];
    };
    stateMachineIssues?: string[];
};

export function locationKey(location: Location): string {
    return Object.keys(location)
        .sort()
        .map((axis) => `${axis}=${location[axis]}`)
        .join(',');
}

/**
 * Linear determinant of a babelfont component transform (2×2 matrix or
 * `DecomposedAffine`). Mirrors `fontir`'s `xform.determinant()` check for
 * negative-determinant component decomposition winding reversal.
 */
export function affineTransformDeterminant(transformRaw: unknown): number {
    if (!transformRaw || typeof transformRaw !== 'object') {
        return 1;
    }
    if (Array.isArray(transformRaw) && transformRaw.length >= 4) {
        const a = Number(transformRaw[0]);
        const b = Number(transformRaw[1]);
        const c = Number(transformRaw[2]);
        const d = Number(transformRaw[3]);
        return Number.isFinite(a * d - b * c) ? a * d - b * c : 1;
    }
    const rec = transformRaw as Record<string, unknown>;
    if (Array.isArray(rec.coeffs) && rec.coeffs.length >= 4) {
        return affineTransformDeterminant(rec.coeffs);
    }
    if ('a' in rec && 'b' in rec && 'c' in rec && 'd' in rec) {
        const det =
            Number(rec.a) * Number(rec.d) - Number(rec.b) * Number(rec.c);
        return Number.isFinite(det) ? det : 1;
    }
    if ('xx' in rec && 'yx' in rec && 'xy' in rec && 'yy' in rec) {
        const det =
            Number(rec.xx) * Number(rec.yy) - Number(rec.yx) * Number(rec.xy);
        return Number.isFinite(det) ? det : 1;
    }
    const scale = Array.isArray(rec.scale) ? rec.scale : [1, 1];
    const skew = Array.isArray(rec.skew) ? rec.skew : [0, 0];
    const sx = Number.isFinite(Number(scale[0])) ? Number(scale[0]) : 1;
    const sy = Number.isFinite(Number(scale[1])) ? Number(scale[1]) : 1;
    const skx = Number.isFinite(Number(skew[0])) ? Number(skew[0]) : 0;
    const sky = Number.isFinite(Number(skew[1])) ? Number(skew[1]) : 0;
    const det = sx * sy * (1 - Math.tan(skx) * Math.tan(sky));
    return Number.isFinite(det) ? det : 1;
}

/**
 * Inspect an SFNT (TTF/OTF) byte buffer's table directory to determine whether
 * its `GSUB` table carries a non-zero `featureVariationsOffset`. Returns `true`
 * (fail-safe: run full HarfBuzz variation sampling) on any unexpected/truncated
 * header, unknown `GSUB` version, or non-zero `featureVariationsOffset`, and
 * `false` only when the SFNT directory is valid and `GSUB` is absent, v1.0, or
 * v1.1 with `featureVariationsOffset === 0`.
 */
/**
 * Canonical JSON serialization for overview tile outline comparisons.
 * Sorts nested component `layerData.anchors` (recursively through nested
 * component `shapes`) so CRDT `anchorsById` iteration order never causes
 * false diffs while keeping `JSON.stringify` on V8's C++ fast path.
 */
export function serializeDrawableOutline(outline?: {
    shapes: unknown;
    width: unknown;
}): string | null {
    if (!outline) {
        return null;
    }
    const normalizeShapes = (shapes: unknown): unknown => {
        if (!Array.isArray(shapes)) {
            return shapes;
        }
        let changed = false;
        const out = shapes.map((shape) => {
            if (
                !shape ||
                typeof shape !== 'object' ||
                !('layerData' in shape)
            ) {
                return shape;
            }
            const layerData = (shape as { layerData?: unknown }).layerData;
            if (!layerData || typeof layerData !== 'object') {
                return shape;
            }
            const rec = layerData as {
                anchors?: unknown;
                shapes?: unknown;
            };
            const nextShapes = normalizeShapes(rec.shapes);
            const hasAnchors =
                Array.isArray(rec.anchors) && rec.anchors.length > 1;
            if (!hasAnchors && nextShapes === rec.shapes) {
                return shape;
            }
            changed = true;
            return {
                ...(shape as Record<string, unknown>),
                layerData: {
                    ...(rec as Record<string, unknown>),
                    ...(hasAnchors
                        ? {
                              anchors: [
                                  ...(rec.anchors as Array<{ name?: unknown }>)
                              ].sort((left, right) =>
                                  String(left?.name).localeCompare(
                                      String(right?.name)
                                  )
                              )
                          }
                        : {}),
                    ...(nextShapes !== rec.shapes ? { shapes: nextShapes } : {})
                }
            };
        });
        return changed ? out : shapes;
    };
    return JSON.stringify({
        shapes: normalizeShapes(outline.shapes),
        width: outline.width
    });
}

/**
 * Parse an SFNT table directory directly from raw TTF/OTF bytes and return a
 * map of 4-byte ASCII tag → table slice (`Uint8Array`). Returns `null` on any
 * malformed or out-of-bounds header so callers fail-safe to uncached shaping.
 */
export function extractSfntTableSlices(
    bytes: Uint8Array
): Map<string, Uint8Array> | null {
    if (bytes.byteLength < 12) {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sfntVersion = view.getUint32(0, false);
    if (
        sfntVersion !== 0x00010000 &&
        sfntVersion !== 0x4f54544f &&
        sfntVersion !== 0x74727565
    ) {
        return null;
    }
    const numTables = view.getUint16(4, false);
    if (12 + numTables * 16 > bytes.byteLength) {
        return null;
    }
    const tables = new Map<string, Uint8Array>();
    for (let i = 0; i < numTables; i += 1) {
        const rec = 12 + i * 16;
        const tag = String.fromCharCode(
            bytes[rec],
            bytes[rec + 1],
            bytes[rec + 2],
            bytes[rec + 3]
        );
        const offset = view.getUint32(rec + 8, false);
        const length = view.getUint32(rec + 12, false);
        if (offset + length > bytes.byteLength) {
            return null;
        }
        tables.set(tag, bytes.subarray(offset, offset + length));
    }
    return tables;
}

export function sfntHasGsubFeatureVariations(bytes: Uint8Array): boolean {
    if (bytes.byteLength < 12) {
        return true;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sfntVersion = view.getUint32(0, false);
    if (
        sfntVersion !== 0x00010000 &&
        sfntVersion !== 0x4f54544f && // 'OTTO'
        sfntVersion !== 0x74727565 // 'true'
    ) {
        return true;
    }
    const numTables = view.getUint16(4, false);
    if (12 + numTables * 16 > bytes.byteLength) {
        return true;
    }
    for (let i = 0; i < numTables; i += 1) {
        const recordOffset = 12 + i * 16;
        if (view.getUint32(recordOffset, false) !== 0x47535542) {
            // 'GSUB'
            continue;
        }
        const tableOffset = view.getUint32(recordOffset + 8, false);
        const tableLength = view.getUint32(recordOffset + 12, false);
        if (tableLength < 10 || tableOffset + tableLength > bytes.byteLength) {
            return true;
        }
        const major = view.getUint16(tableOffset, false);
        const minor = view.getUint16(tableOffset + 2, false);
        if (major !== 1) {
            return true;
        }
        if (minor === 0) {
            return false;
        }
        if (minor === 1) {
            if (tableLength < 14) {
                return true;
            }
            return view.getUint32(tableOffset + 10, false) !== 0;
        }
        return true;
    }
    return false;
}

/**
 * Window property where `readCompiledOutlines` stashes its fresh compiled TTF
 * bytes and hash so `collectBinaryFacts(page, { reuseFreshCompile: true })`
 * can reuse them without a redundant full `fontc` compile.
 */
export const FUZZ_FRESH_COMPILED_CACHE_KEY = '__fuzzLastFreshCompiled';

export type CollectBinaryFactsOptions = {
    /**
     * Reuse the fresh compiled TTF bytes stashed by `readCompiledOutlines`
     * on `window[FUZZ_FRESH_COMPILED_CACHE_KEY]` instead of running a second
     * `fullFontCompilation.seedWorkerDocumentSet` + `compileCached`.
     */
    reuseFreshCompile?: boolean;
    /**
     * When provided, also compute `compiledOutlines` (worker seed hash,
     * fresh compile cached to `window[cacheKey]`, and HarfBuzz-shaped
     * `editing` + `fresh` outlines) in the same Playwright evaluate, saving
     * a separate `readCompiledOutlines` IPC round-trip on the reference window.
     */
    readOutlines?: {
        text: string;
        location: Record<string, number>;
    };
    /**
     * When provided, also check automatic-composite placement/width mismatches
     * for these glyph names and read `compileReady` in the same Playwright
     * evaluate, saving a serial `readCompositesAndCompileReady` IPC round-trip.
     */
    checkComposites?: string[];
    /**
     * Skip model + HarfBuzz binary table extraction (used by
     * `readCompiledOutlines` so both paths share one CSP-safe evaluator).
     */
    skipBinary?: boolean;
    /** Skip fresh WASM compile (peers only need `editing` + `seedHash`). */
    skipFreshCompile?: boolean;
    /** Skip computing `seedHash` (used during editing-outline polling). */
    skipSeedHash?: boolean;
    /**
     * During editing-outline retry polls (`skipBinary: true`), short-circuit
     * with `{ unchanged: true }` when `window.fontManager.editingFont` is
     * still the exact same `Uint8Array` reference that was already shaped on
     * the preceding full check, avoiding redundant HarfBuzz shaping and
     * worker seed-set hashing until a new compile lands.
     */
    skipIfEditingFontUnchanged?: boolean;
    /** Only compute and return `seedHash`. */
    onlySeedHash?: boolean;
    /** Only compute and return `composites` + `compileReady`. */
    onlyComposites?: boolean;
    /** Return early without shaping/hashing when `!compileReady`. */
    skipReadIfNotCompileReady?: boolean;
    /**
     * Await editing-compile readiness in-browser (bounded 5s timeout matching
     * `waitForEditingCompile`) before reading `composites` and `editingFont`.
     */
    awaitCompileReady?: boolean;
    /**
     * FS-32: On peers whose `editingFont` still equals the previously shaped
     * buffer while `needsRecompile` is set (or not compile-ready), wait up to
     * 500ms on `editingFontCompiled` concurrently with M's fresh compile.
     */
    awaitEditingFontChangeFromPrev?: boolean;
    /** Only compute and return `tiles` (`staleNames` + `outlinesHash`). */
    onlyTiles?: boolean;
    /**
     * When provided, also compute the initial overview tile digest
     * (`staleNames` + `outlinesHash`) in the same Playwright evaluate.
     */
    readTiles?: {
        glyphNames: string[];
        fixedLocation: Record<string, number>;
        skipFixedOutlines?: boolean;
        deferFixedOutlinesUntilClean?: boolean;
        onlyFixedOutlines?: boolean;
        awaitCleanMs?: number;
        mode?: 'digest' | 'state' | 'describe';
    };
    /**
     * When provided, also check all explicit state machines inside the same
     * Playwright evaluate (FG-4), eliminating a separate 5-window IPC pass.
     */
    checkStateMachines?: { expectLinked: boolean };
    /** Only evaluate and return `stateMachineIssues` (used by transient-reconnect poll). */
    onlyStateMachines?: { expectLinked: boolean; awaitCleanMs?: number };
    /**
     * When set on `skipBinary && skipFreshCompile`, wait in-page on
     * `editingFontCompiled` (with a 25ms fallback check) until the shaped
     * editing outlines match `expectedJson` or `timeoutMs` elapses (FG-5),
     * eliminating Node-side `expect.poll` CDP round-trips.
     */
    awaitEditingOutlinesMatch?: {
        expectedJson: string;
        timeoutMs: number;
    };
    /**
     * Binary hashes whose `RawFacts['binary']` payload Node already holds in
     * its LRU (FS-18); when a `reusedBinaryFromSeedCache` hit matches one,
     * the page omits `binary` over CDP and returns `{ binary: null, cachedBinaryHash }`.
     */
    knownBinaryHashes?: string[];
    /**
     * FS-20: Last-seen per-section cache hashes held by Node so unchanged
     * sections (`outlines`, `cmap`, `substitutions`, `variationSamples`,
     * `marks`, `kerning`, `tables`) are omitted over CDP.
     */
    knownSectionHashes?: BinarySectionHashes;
    /**
     * FS-23: Cache keys of non-component `ModelGlyphFacts` already cached in
     * Node's 64-entry LRU so unchanged glyphs are omitted over CDP.
     */
    knownModelGlyphKeys?: string[];
};

/**
 * Two-level Merkle hash over an encoded document set using a caller-supplied
 * `WeakMap<Uint8Array, string>` shard cache (SY-6). Unchanged shards retain
 * their immutable `Uint8Array` reference across steps (preserved by FH-60
 * `.slice()` before worker transfer), so only mutated shards are re-hashed.
 */
export async function hashDocumentSetWithCache(
    docs: Array<{ documentId: string; bytes: Uint8Array }> | null,
    hashBytesFn: (inputBytes: Uint8Array) => Promise<string>,
    shardCache?: WeakMap<Uint8Array, string>
): Promise<string | null> {
    if (!Array.isArray(docs) || docs.length === 0) {
        return null;
    }
    const sorted = [...docs].sort((a, b) =>
        a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0
    );
    const shardHashes = await Promise.all(
        sorted.map(async (doc) => {
            let digest = shardCache?.get(doc.bytes);
            if (digest === undefined) {
                digest = await hashBytesFn(doc.bytes);
                shardCache?.set(doc.bytes, digest);
            }
            return `${doc.documentId}\0${doc.bytes.byteLength}:${digest}\n`;
        })
    );
    return hashBytesFn(new TextEncoder().encode(shardHashes.join('')));
}

/**
 * Everything the comparison needs, from one window. The binary is a full
 * compile of the window's current data, as the deferred catch-up compile
 * makes it: interactive and collaborators' edits first compile a minimal
 * font for the editing view (kerning only, outlines only…), and windows
 * that only receive an edit never run the catch-up pass.
 */
export async function collectBinaryFacts(
    page: Page,
    options?: CollectBinaryFactsOptions
): Promise<RawFacts> {
    return page.evaluate(
        async ({
            reuseFreshCompile,
            cacheKey,
            readOutlines,
            checkComposites,
            skipBinary,
            skipFreshCompile,
            skipSeedHash,
            skipIfEditingFontUnchanged,
            onlySeedHash,
            onlyComposites,
            onlyTiles,
            skipReadIfNotCompileReady,
            awaitCompileReady,
            awaitEditingFontChangeFromPrev,
            readTiles,
            checkStateMachines,
            onlyStateMachines,
            awaitEditingOutlinesMatch,
            knownBinaryHashes,
            knownSectionHashes,
            knownModelGlyphKeys
        }) => {
            const w = window as any;
            const readWindowMemoryNow = (): {
                heapMb: number;
                wasmMb: number;
            } => {
                const perf = performance as unknown as {
                    memory?: { usedJSHeapSize?: number };
                };
                const heapBytes = perf?.memory?.usedJSHeapSize ?? 0;
                const wasmBytes = w.__wasmMemory?.buffer?.byteLength ?? 0;
                return {
                    heapMb: heapBytes / (1024 * 1024),
                    wasmMb: wasmBytes / (1024 * 1024)
                };
            };
            const readStateMachineIssuesNow = (
                spec: { expectLinked: boolean } | null | undefined
            ): string[] | undefined => {
                if (!spec) {
                    return undefined;
                }
                const { expectLinked } = spec;
                const problems: string[] = [];
                const fc = w.fontCompilation;
                const cacheState = fc?.workerDocCacheState;
                if (cacheState && cacheState.kind !== 'ready') {
                    problems.push(`workerDocCacheState=${cacheState.kind}`);
                }
                if (fc?._docSyncFailedReason !== undefined) {
                    problems.push('docSyncChainState=failed');
                } else if (
                    (fc?._docSyncPendingCount ?? 0) > 0 ||
                    fc?._docSyncTail != null
                ) {
                    problems.push('docSyncChainState=syncing');
                } else {
                    const docSyncChain = fc?.docSyncChainState;
                    if (docSyncChain && docSyncChain.kind !== 'idle') {
                        problems.push(`docSyncChainState=${docSyncChain.kind}`);
                    }
                }
                if (fc?._storeFontJsonInFlight != null) {
                    problems.push('storeFontJsonState=storing');
                } else {
                    const storeFontJson =
                        fc?.storeFontJsonState ?? fc?._storeFontJsonState;
                    if (storeFontJson && storeFontJson.kind === 'storing') {
                        problems.push(
                            `storeFontJsonState=${storeFontJson.kind}`
                        );
                    }
                }
                if (fc?._replaceFlush != null) {
                    problems.push('replaceFlushState=flushing');
                } else {
                    const replaceFlush =
                        fc?.replaceFlushState ?? fc?._replaceFlushState;
                    if (replaceFlush && replaceFlush.kind !== 'idle') {
                        problems.push(`replaceFlushState=${replaceFlush.kind}`);
                    }
                }
                const workerRuntime =
                    fc?.workerRuntimeState ?? fc?._workerRuntimeState;
                if (workerRuntime && workerRuntime.kind === 'failed') {
                    problems.push(`workerRuntimeState=${workerRuntime.kind}`);
                }
                const autoStatus = w.autoCompileManager?.getStatus?.();
                if (autoStatus?.isCurrentRequestFailureLatched === true) {
                    problems.push('CompileRunnerState=failed-latched');
                }
                if (autoStatus?.isCompiling === true) {
                    problems.push('autoCompile.isCompiling=true');
                }
                if (autoStatus?.loopRunning === true) {
                    problems.push('autoCompile.loopRunning=true');
                }
                const deferredFull =
                    typeof w.getDeferredFullCompileState === 'function'
                        ? w.getDeferredFullCompileState()
                        : typeof w.compiledEditFunnel
                                ?.getDeferredFullCompileState === 'function'
                          ? w.compiledEditFunnel.getDeferredFullCompileState()
                          : null;
                if (
                    w.isDeferredFullCompileArmed?.() === true ||
                    w.compiledEditFunnel?.isDeferredFullCompileArmed?.() ===
                        true ||
                    w.compiledEditFunnel?.deferredTimerId != null
                ) {
                    problems.push('deferredFullCompile=armed');
                } else if (deferredFull && deferredFull.kind !== 'idle') {
                    problems.push(`deferredFullCompile=${deferredFull.kind}`);
                }
                const bridge = w.patchSyncEngine;
                if (bridge) {
                    const tx = bridge.transactionState ?? bridge._tx;
                    if (tx && tx.kind !== 'idle') {
                        problems.push(`patchSync.tx=${tx.kind}`);
                    }
                    if (bridge._retiredLayoutForwarding === true) {
                        problems.push(
                            'patchSync.retiredLayoutForward=forwarding'
                        );
                    } else if (bridge._retiredLayoutForwardScheduled === true) {
                        problems.push(
                            'patchSync.retiredLayoutForward=scheduled'
                        );
                    } else {
                        const retired = bridge.retiredLayoutForwardState;
                        if (retired && retired.kind !== 'idle') {
                            problems.push(
                                `patchSync.retiredLayoutForward=${retired.kind}`
                            );
                        }
                    }
                    const historyReplay = bridge.historyReplaySessionState;
                    if (historyReplay && historyReplay.kind !== 'idle') {
                        problems.push(
                            `patchSync.historyReplay=${historyReplay.kind}`
                        );
                    }
                    const heldRevSize: number =
                        bridge._heldGlyphRevisions?.size ?? 0;
                    if (heldRevSize > 0) {
                        problems.push(
                            `patchSync.heldGlyphRevisions=${heldRevSize}`
                        );
                    }
                    const isResidentGlyph = (glyphId: string): boolean =>
                        typeof bridge.hasResidentGlyphDocument === 'function'
                            ? bridge.hasResidentGlyphDocument(
                                  `glyph:${glyphId}`
                              )
                            : true;
                    const awaitingMap: Map<string, unknown> | undefined =
                        bridge._glyphRevisionsAwaitingFetch;
                    if (awaitingMap && awaitingMap.size > 0) {
                        const residentAwaiting = [...awaitingMap.entries()]
                            .filter(([glyphId, revs]) => {
                                if (!isResidentGlyph(glyphId)) return false;
                                if (revs instanceof Set) return revs.size > 0;
                                return true;
                            })
                            .map(([glyphId]) => glyphId);
                        if (residentAwaiting.length > 0) {
                            problems.push(
                                `patchSync.revisionsAwaitingFetch=${residentAwaiting.length}(${residentAwaiting.slice(0, 3).join(',')})`
                            );
                        }
                    }
                    if (typeof bridge.glyphCatchUpGuardCount === 'number') {
                        if (bridge.glyphCatchUpGuardCount > 0) {
                            problems.push(
                                `patchSync.catchUpGuards=${bridge.glyphCatchUpGuardCount}`
                            );
                        }
                    } else {
                        const catchUpsInFlight: number =
                            bridge._glyphCatchUpInFlight?.size ??
                            bridge._glyphCatchUpsInFlight?.size ??
                            0;
                        if (catchUpsInFlight > 0) {
                            problems.push(
                                `patchSync.catchUpsInFlight=${catchUpsInFlight}`
                            );
                        }
                        const catchUpsPending: number =
                            bridge._glyphCatchUpPending?.size ??
                            bridge._glyphCatchUpsPending?.size ??
                            0;
                        if (catchUpsPending > 0) {
                            problems.push(
                                `patchSync.catchUpsPending=${catchUpsPending}`
                            );
                        }
                    }
                    const deliveryGates: number =
                        bridge._cloudDeliveryGates?.size ?? 0;
                    if (deliveryGates > 0) {
                        problems.push(
                            `patchSync.cloudDeliveryGates=${deliveryGates}`
                        );
                    }
                    const heldStages: number =
                        bridge._heldStageChains?.size ?? 0;
                    if (heldStages > 0) {
                        problems.push(
                            `patchSync.heldStageChains=${heldStages}`
                        );
                    }
                    const emitPersists: number =
                        bridge._cloudEmitPersistsInFlight ?? 0;
                    if (emitPersists > 0) {
                        problems.push(
                            `patchSync.cloudEmitPersistsInFlight=${emitPersists}`
                        );
                    }
                    for (const depthField of [
                        '_glyphEvictionSuspendDepth',
                        '_afterSyncDeferDepth',
                        '_catalogDeferDepth',
                        '_commitDepth'
                    ] as const) {
                        const depthVal = bridge[depthField];
                        if (typeof depthVal === 'number' && depthVal !== 0) {
                            problems.push(
                                `patchSync.${depthField}=${depthVal}`
                            );
                        }
                    }
                    const lruSize: number =
                        bridge._liveGlyphLruOrder?.size ?? 0;
                    if (lruSize > 64) {
                        problems.push(`patchSync.liveGlyphLru=${lruSize}`);
                    }
                    if (bridge._cloudHold?.hasPending?.() === true) {
                        problems.push('patchSync.cloudHold=pending');
                    }
                    const heldCloudDocs: number =
                        bridge._heldCloudDocumentCounts?.size ?? 0;
                    if (heldCloudDocs > 0) {
                        problems.push(
                            `patchSync.heldCloudDocs=${heldCloudDocs}`
                        );
                    }
                    const ambientBursts: number = Array.isArray(
                        bridge._ambientBursts
                    )
                        ? bridge._ambientBursts.length
                        : 0;
                    if (ambientBursts > 0) {
                        problems.push(
                            `patchSync.ambientBursts=${ambientBursts}`
                        );
                    }
                }
                if (typeof w.getUndoRedoLifecycleState === 'function') {
                    const undoRedoLc = w.getUndoRedoLifecycleState();
                    if (undoRedoLc && undoRedoLc.kind !== 'idle') {
                        problems.push(`undoRedoLifecycle=${undoRedoLc.kind}`);
                    }
                }
                if (typeof w.getCatchUpRefreshState === 'function') {
                    const catchUpRefresh = w.getCatchUpRefreshState();
                    if (catchUpRefresh && catchUpRefresh.kind !== 'idle') {
                        problems.push(`catchUpRefresh=${catchUpRefresh.kind}`);
                    }
                }
                const ws = w.windowSync;
                if (ws) {
                    const boot = ws.fullStateBootstrapState;
                    if (expectLinked && boot && boot.kind !== 'applied') {
                        problems.push(`fullStateBootstrapState=${boot.kind}`);
                    }
                    const liveness = ws.mainLivenessState;
                    const expectedLiveness = expectLinked
                        ? 'linked-alive'
                        : 'main';
                    if (liveness && liveness.kind !== expectedLiveness) {
                        problems.push(
                            `mainLivenessState=${liveness.kind} (expected ${expectedLiveness})`
                        );
                    }
                    if (!expectLinked) {
                        if (ws._cloudBootstrapPendingRequests != null) {
                            problems.push('cloudBootstrapGate=buffering');
                        } else {
                            const gate = ws.cloudBootstrapGateState;
                            if (gate && gate.kind !== 'ready') {
                                problems.push(
                                    `cloudBootstrapGate=${gate.kind}`
                                );
                            }
                        }
                    }
                    const heldDocIds: string[] =
                        ws._heldUntilLoaded?.documentIds?.() ?? [];
                    if (heldDocIds.length > 0) {
                        problems.push(
                            `windowSync.heldUntilLoaded=${heldDocIds.length}(${heldDocIds.slice(0, 3).join(',')})`
                        );
                    }
                    const refusedCount: number =
                        ws._refusedWhileReadOnly?.size ?? 0;
                    if (refusedCount > 0) {
                        const refusedDocs = [
                            ...(ws._refusedWhileReadOnly?.keys?.() ?? [])
                        ];
                        problems.push(
                            `windowSync.refusedWhileReadOnly=${refusedCount}(${refusedDocs.slice(0, 3).join(',')})`
                        );
                    }
                    const stoppedCount: number =
                        ws._stoppedDocuments?.size ?? 0;
                    if (stoppedCount > 0) {
                        const stoppedDocs = [
                            ...(ws._stoppedDocuments?.values?.() ?? [])
                        ];
                        problems.push(
                            `windowSync.stoppedDocuments=${stoppedCount}(${stoppedDocs.slice(0, 3).join(',')})`
                        );
                    }
                    const missingHydration = ws.missingGlyphHydrationState;
                    if (missingHydration && missingHydration.kind !== 'idle') {
                        problems.push(
                            `windowSync.missingGlyphHydration=${missingHydration.kind}`
                        );
                    }
                    const livePreviewSender = ws.livePreviewSenderState;
                    if (
                        livePreviewSender &&
                        livePreviewSender.kind !== 'idle'
                    ) {
                        problems.push(
                            `windowSync.livePreviewSender=${livePreviewSender.kind}`
                        );
                    }
                    const livePreviewReceiver =
                        ws._livePreviewReceiver?.lifecycleState;
                    if (
                        livePreviewReceiver &&
                        livePreviewReceiver.kind !== 'idle'
                    ) {
                        problems.push(
                            `windowSync.livePreviewReceiver=${livePreviewReceiver.kind}`
                        );
                    }
                    const pendingTakeBacks: number =
                        ws._pendingHistoryTakeBacks?.length ?? 0;
                    if (pendingTakeBacks > 0) {
                        problems.push(
                            `windowSync.pendingHistoryTakeBacks=${pendingTakeBacks}`
                        );
                    }
                    const hydrationReqs: number =
                        ws._hydrationRequests?.size ?? 0;
                    if (hydrationReqs > 0) {
                        problems.push(
                            `windowSync.hydrationRequests=${hydrationReqs}`
                        );
                    }
                    if (ws._snapshotSendTail != null) {
                        problems.push('windowSync.snapshotSend=sending');
                    } else {
                        const snapshotSend = ws.snapshotSendState;
                        if (snapshotSend && snapshotSend.kind !== 'idle') {
                            problems.push(
                                `windowSync.snapshotSend=${snapshotSend.kind}`
                            );
                        }
                    }
                    const wsOutboundQueueLen: number = Array.isArray(
                        ws._outboundQueue
                    )
                        ? ws._outboundQueue.length
                        : Array.isArray(ws._outboundFlush?.queue)
                          ? ws._outboundFlush.queue.length
                          : 0;
                    const wsOutboundScheduled =
                        ws._outboundFlushScheduled === true ||
                        (ws._outboundFlush &&
                            ws._outboundFlush.kind !== 'idle');
                    if (wsOutboundScheduled || wsOutboundQueueLen > 0) {
                        const kind =
                            ws._outboundFlushScheduled === true
                                ? 'scheduled'
                                : (ws._outboundFlush?.kind ?? 'idle');
                        problems.push(
                            `windowSync.outboundFlush=${kind}(${wsOutboundQueueLen})`
                        );
                    }
                    const wsInboundQueueLen: number = Array.isArray(
                        ws._inboundQueue
                    )
                        ? ws._inboundQueue.length
                        : Array.isArray(ws._inboundFlush?.queue)
                          ? ws._inboundFlush.queue.length
                          : 0;
                    const wsInboundScheduled =
                        ws._inboundFlushScheduled === true ||
                        (ws._inboundFlush && ws._inboundFlush.kind !== 'idle');
                    if (wsInboundScheduled || wsInboundQueueLen > 0) {
                        const kind =
                            ws._inboundFlushScheduled === true
                                ? 'scheduled'
                                : (ws._inboundFlush?.kind ?? 'idle');
                        problems.push(
                            `windowSync.inboundFlush=${kind}(${wsInboundQueueLen})`
                        );
                    }
                }
                const cascade = w.remoteCascadePreview?.lifecycleState;
                if (cascade) {
                    if (cascade.kind !== 'active') {
                        problems.push(
                            `remoteCascadePreview.lifecycle=${cascade.kind}`
                        );
                    } else {
                        if (cascade.timer && cascade.timer.kind !== 'idle') {
                            problems.push(
                                `remoteCascadePreview.timer=${cascade.timer.kind}`
                            );
                        }
                        if (cascade.pending?.size > 0) {
                            problems.push(
                                `remoteCascadePreview.pending=${cascade.pending.size}`
                            );
                        }
                        if (cascade.toCheck?.size > 0) {
                            problems.push(
                                `remoteCascadePreview.toCheck=${cascade.toCheck.size}`
                            );
                        }
                    }
                }
                if (!expectLinked && w.cloudPlugin) {
                    const openState =
                        w.cloudPlugin.openAssetState ??
                        w.cloudPlugin._openAssetState;
                    if (openState && openState.kind !== 'idle') {
                        problems.push(
                            `cloudPlugin.openAsset=${openState.kind}`
                        );
                    }
                    const overviewState = w.cloudPlugin.overviewHydrationState;
                    if (overviewState && overviewState.kind !== 'idle') {
                        problems.push(
                            `cloudPlugin.overviewHydration=${overviewState.kind}`
                        );
                    }
                    const catalogSync =
                        w.cloudPlugin.catalogSyncState ??
                        w.cloudPlugin._catalogSyncState;
                    if (
                        catalogSync &&
                        (catalogSync.kind !== 'idle' ||
                            catalogSync.queuedTarget !== null)
                    ) {
                        problems.push(
                            `cloudPlugin.catalogSync=${catalogSync.kind}${catalogSync.queuedTarget ? '(queued)' : ''}`
                        );
                    }
                    const orphanState = catalogSync?.orphanState;
                    if (orphanState) {
                        if (
                            w.cloudPlugin.activeAssetId &&
                            orphanState.assetId &&
                            orphanState.assetId !== w.cloudPlugin.activeAssetId
                        ) {
                            problems.push(
                                'cloudPlugin.catalogSync.orphan=asset-mismatch'
                            );
                        } else if (orphanState.inFlight) {
                            problems.push(
                                'cloudPlugin.catalogSync.orphan=in-flight'
                            );
                        } else if (
                            catalogSync.kind === 'idle' &&
                            !orphanState.forbidden &&
                            orphanState.reconciled === false
                        ) {
                            problems.push(
                                'cloudPlugin.catalogSync.orphan=unreconciled'
                            );
                        }
                    }
                    const catalogProjection =
                        w.cloudPlugin.catalogProjectionState ??
                        w.cloudPlugin._catalogProjection;
                    if (
                        catalogProjection &&
                        (catalogProjection.kind === 'queued' ||
                            catalogProjection.kind === 'flushing')
                    ) {
                        problems.push(
                            `cloudPlugin.catalogProjection=${catalogProjection.kind}`
                        );
                    }
                    const residentClosure =
                        w.cloudPlugin.residentClosureState ??
                        w.cloudPlugin._residentClosureState;
                    if (residentClosure && residentClosure.kind !== 'idle') {
                        problems.push(
                            `cloudPlugin.residentClosure=${residentClosure.kind}`
                        );
                    }
                    const relayed =
                        w.cloudPlugin.relayedCloudState ??
                        w.cloudPlugin._relayedState;
                    if (relayed && relayed.kind !== 'none') {
                        problems.push(
                            `cloudPlugin.relayedCloud=${relayed.kind}`
                        );
                    }
                    const offlineLevel = w.cloudPlugin._offlineEditLimit?.level;
                    if (offlineLevel && offlineLevel !== 'none') {
                        problems.push(
                            `cloudPlugin.offlineEditLimit=${offlineLevel}`
                        );
                    }
                } else if (expectLinked && w.cloudPlugin) {
                    const relayed =
                        w.cloudPlugin.relayedCloudState ??
                        w.cloudPlugin._relayedState;
                    if (relayed) {
                        if (relayed.kind !== 'active') {
                            problems.push(
                                `cloudPlugin.relayedCloud=${relayed.kind}`
                            );
                        } else {
                            if (relayed.status !== 'connected') {
                                problems.push(
                                    `cloudPlugin.relayedCloud=active(${relayed.status})`
                                );
                            }
                            if (relayed.canMutate === false) {
                                problems.push(
                                    'cloudPlugin.relayedCloud.canMutate=false'
                                );
                            }
                            if (
                                relayed.offlineLevel &&
                                relayed.offlineLevel !== 'none'
                            ) {
                                problems.push(
                                    `cloudPlugin.relayedCloud.offlineLevel=${relayed.offlineLevel}`
                                );
                            }
                        }
                    }
                }
                const session = w.cloudPlugin?._liveSession;
                if (!expectLinked && session) {
                    const sessionLc = session.sessionLifecycleState;
                    if (
                        sessionLc &&
                        (sessionLc.kind !== 'active' ||
                            sessionLc.writeAccess !== 'writable')
                    ) {
                        problems.push(
                            `sessionLifecycle=${sessionLc.kind}${sessionLc.kind === 'active' ? `(${sessionLc.writeAccess})` : ''}`
                        );
                    }
                    const barrier = session.readyBarrierState;
                    if (barrier && barrier.kind !== 'idle') {
                        problems.push(`readyBarrier=${barrier.kind}`);
                    }
                    const credRefresh =
                        session.credentialRefreshState ??
                        session._credentialRefreshState;
                    if (credRefresh && credRefresh.kind !== 'idle') {
                        problems.push(`credentialRefresh=${credRefresh.kind}`);
                    }
                    const walLoad =
                        session.walLoadState ?? session._walLoadState;
                    if (walLoad && walLoad.kind !== 'loaded') {
                        problems.push(`walLoadState=${walLoad.kind}`);
                    }
                    const sessionErrors: Map<string, string> | undefined =
                        session._sessionErrors;
                    if (sessionErrors && sessionErrors.size > 0) {
                        const keys = [...sessionErrors.keys()];
                        problems.push(
                            `sessionErrors=${sessionErrors.size}(${keys.slice(0, 3).join(',')})`
                        );
                    }
                    const states: Map<string, any> | undefined =
                        session._transportStates;
                    const desired: Set<string> | undefined =
                        session._desiredDocumentIds;
                    if (states) {
                        for (const [docId, st] of states) {
                            if (st?.kind === 'errored') {
                                problems.push(
                                    `transport[${docId}]=errored(${st.detail ?? ''})`
                                );
                            } else if (st?.kind === 'draining') {
                                problems.push(`transport[${docId}]=draining`);
                            } else if (
                                st?.kind === 'connecting' &&
                                st.retryTimer !== null &&
                                desired &&
                                !desired.has(docId)
                            ) {
                                problems.push(
                                    `transport[${docId}]=orphaned-connecting-retry`
                                );
                            }
                            const outbox =
                                st?.kind === 'http'
                                    ? st.outbox
                                    : st?.pendingOutbox;
                            if (outbox) {
                                const phaseKind: string =
                                    outbox.phase?.kind ??
                                    (outbox.halted
                                        ? 'halted'
                                        : outbox.retryTimer
                                          ? 'retry-waiting'
                                          : outbox.sending
                                            ? 'sending'
                                            : 'idle');
                                if (phaseKind !== 'idle') {
                                    const detail =
                                        phaseKind === 'halted'
                                            ? `(${outbox.phase?.error?.message ?? outbox.halted?.message ?? ''})`
                                            : '';
                                    problems.push(
                                        `transport[${docId}].outbox=${phaseKind}${detail}`
                                    );
                                }
                                const packetCount = Array.isArray(
                                    outbox.packets
                                )
                                    ? outbox.packets.length
                                    : 0;
                                if (packetCount > 0) {
                                    problems.push(
                                        `transport[${docId}].outboxPackets=${packetCount}`
                                    );
                                }
                            }
                        }
                    }
                    const adapterEntries: Array<[string, any]> = [];
                    if (states) {
                        for (const [docId, st] of states) {
                            if (
                                (st?.kind === 'socket' ||
                                    st?.kind === 'draining' ||
                                    st?.kind === 'connecting') &&
                                st.adapter
                            ) {
                                adapterEntries.push([docId, st.adapter]);
                            }
                        }
                    } else if (session._adapters) {
                        for (const [docId, adapter] of session._adapters) {
                            adapterEntries.push([docId, adapter]);
                        }
                    }
                    if (adapterEntries.length > 0) {
                        for (const [docId, adapter] of adapterEntries) {
                            const lc = adapter?.connectionLifecycleState;
                            if (lc && lc.kind !== 'live') {
                                problems.push(
                                    `adapter[${docId}].lifecycle=${lc.kind}`
                                );
                            }
                            const oq = adapter?.outboundQueueState;
                            if (
                                oq &&
                                (oq.kind === 'halted' ||
                                    oq.kind === 'transient-hold' ||
                                    oq.kind === 'sending-parted' ||
                                    oq.kind === 'read-only-kept')
                            ) {
                                problems.push(
                                    `adapter[${docId}].outbound=${oq.kind}`
                                );
                            }
                            const initSync =
                                adapter?.initialSyncState ??
                                adapter?._initialSyncState;
                            if (initSync && initSync.kind !== 'synced') {
                                problems.push(
                                    `adapter[${docId}].initialSync=${initSync.kind}`
                                );
                            }
                            const transferActivity =
                                adapter?.transferActivityState ??
                                adapter?._transferActivityState;
                            if (
                                transferActivity &&
                                transferActivity.kind !== 'idle'
                            ) {
                                problems.push(
                                    `adapter[${docId}].transferActivity=${transferActivity.kind}`
                                );
                            }
                            const workerRebaseline =
                                adapter?.workerRebaselineState ??
                                adapter?._workerRebaselineState;
                            if (workerRebaseline) {
                                if (workerRebaseline.kind !== 'idle') {
                                    problems.push(
                                        `adapter[${docId}].workerRebaseline=${workerRebaseline.kind}`
                                    );
                                } else if (
                                    workerRebaseline.needsVisibleRebaseline ===
                                    true
                                ) {
                                    problems.push(
                                        `adapter[${docId}].workerRebaseline=needs-visible-rebaseline`
                                    );
                                }
                            }
                            const partedInboundSize: number =
                                adapter?._partedInbound?.size ?? 0;
                            const partedHeldFromLogId =
                                typeof adapter?._partedInbound
                                    ?.earliestHeldLogId === 'function'
                                    ? adapter._partedInbound.earliestHeldLogId()
                                    : adapter?._partedHeldFromLogId;
                            if (partedInboundSize > 0) {
                                problems.push(
                                    `adapter[${docId}].partedInbound=${partedInboundSize}`
                                );
                            } else if (partedHeldFromLogId != null) {
                                problems.push(
                                    `adapter[${docId}].partedHeldFromLogId=${String(partedHeldFromLogId)}`
                                );
                            }
                            const partedOutboundProgressSize: number =
                                adapter?._partedOutboundProgress?.size ?? 0;
                            if (partedOutboundProgressSize > 0) {
                                problems.push(
                                    `adapter[${docId}].partedOutboundProgress=${partedOutboundProgressSize}`
                                );
                            }
                            const unsentAwaiting: number =
                                adapter?._unsentRowsAwaitingRoomState?.length ??
                                0;
                            if (unsentAwaiting > 0) {
                                problems.push(
                                    `adapter[${docId}].unsentRowsAwaitingRoomState=${unsentAwaiting}`
                                );
                            }
                            const heldState =
                                adapter?.heldUntilLoadedState ??
                                adapter?._heldUntilLoadedState;
                            const adapterHeldUntilLoaded: number =
                                Array.isArray(adapter?._heldUntilLoaded)
                                    ? adapter._heldUntilLoaded.length
                                    : heldState?.kind === 'holding'
                                      ? (heldState.messages?.length ?? 1)
                                      : 0;
                            if (adapterHeldUntilLoaded > 0) {
                                problems.push(
                                    `adapter[${docId}].heldUntilLoaded=${adapterHeldUntilLoaded}`
                                );
                            }
                            const pendingOutbound: number =
                                adapter?._pendingOutboundPackets?.length ?? 0;
                            const outboundFlushScheduled: boolean =
                                adapter?._outboundFlushScheduled === true;
                            if (pendingOutbound > 0) {
                                problems.push(
                                    `adapter[${docId}].pendingOutboundPackets=${pendingOutbound}`
                                );
                            }
                            if (outboundFlushScheduled) {
                                problems.push(
                                    `adapter[${docId}].outboundFlush=scheduled(${pendingOutbound})`
                                );
                            }
                            const pendingInbound: number =
                                adapter?._pendingInboundUpdates?.length ?? 0;
                            const inboundFlushScheduled: boolean =
                                adapter?._inboundFlushScheduled === true;
                            if (pendingInbound > 0 || inboundFlushScheduled) {
                                problems.push(
                                    `adapter[${docId}].inboundFlush=${inboundFlushScheduled ? 'scheduled' : 'idle'}(${pendingInbound})`
                                );
                            }
                            const outboundAckPending: number =
                                adapter?._outboundInFlightAcks?.size ??
                                adapter?._outboundAckSentAtBySeq?.size ??
                                0;
                            if (outboundAckPending > 0) {
                                problems.push(
                                    `adapter[${docId}].outboundAckPending=${outboundAckPending}`
                                );
                            }
                            if (docId === 'font-core') {
                                const revFeed =
                                    adapter?.glyphRevisionFeedState ??
                                    adapter?._glyphRevisionFeedState;
                                if (revFeed) {
                                    if (revFeed.kind !== 'live') {
                                        problems.push(
                                            `adapter[${docId}].glyphRevisionFeed=${revFeed.kind}`
                                        );
                                    } else if (revFeed.requestInFlight) {
                                        problems.push(
                                            `adapter[${docId}].glyphRevisionFeed=in-flight`
                                        );
                                    }
                                }
                            }
                        }
                    }
                    const catchUpStates: Map<string, any> | undefined =
                        w.cloudPlugin?._glyphCatchUpStates;
                    if (catchUpStates) {
                        for (const [docId, st] of catchUpStates) {
                            if (st?.kind === 'terminal') {
                                problems.push(
                                    `catchUp[${docId}]=terminal(${st.error?.message ?? ''})`
                                );
                            } else if (
                                st?.kind === 'in-flight' ||
                                st?.kind === 'rerun-queued' ||
                                (st?.kind === 'pending-retry' &&
                                    (st.queuedForRetry || st.attempts > 0))
                            ) {
                                problems.push(`catchUp[${docId}]=${st.kind}`);
                            }
                        }
                    }
                    const wal = session._wal;
                    if (wal) {
                        if (wal.health && wal.health !== 'ready') {
                            problems.push(`wal.health=${wal.health}`);
                        }
                        const walDb = wal.dbState ?? wal._dbState;
                        if (walDb && walDb.kind === 'opening') {
                            problems.push(`wal.dbState=${walDb.kind}`);
                        }
                        if (
                            wal.lifecycleState &&
                            wal.lifecycleState.loaded !== true
                        ) {
                            problems.push(
                                `wal.loaded=${String(wal.lifecycleState.loaded)}`
                            );
                        }
                        const unpersisted = wal._unpersisted?.size ?? 0;
                        if (unpersisted > 0) {
                            problems.push(`wal.unpersisted=${unpersisted}`);
                        }
                        const pendingDeletes = wal._pendingDeletes?.size ?? 0;
                        if (pendingDeletes > 0) {
                            problems.push(
                                `wal.pendingDeletes=${pendingDeletes}`
                            );
                        }
                        const heldStaged = wal._heldStaged?.size ?? 0;
                        if (heldStaged > 0) {
                            problems.push(`wal.heldStaged=${heldStaged}`);
                        }
                        const pendingCount = wal.pendingCount ?? 0;
                        if (pendingCount > 0) {
                            problems.push(`wal.pendingCount=${pendingCount}`);
                        }
                    }
                }
                const fm = w.fontManager;
                if (fm) {
                    const workerMirror =
                        fm.workerMirrorState ?? fm._workerMirrorState;
                    if (workerMirror && workerMirror.kind !== 'synced') {
                        problems.push(
                            `fontManager.workerMirror=${workerMirror.kind}`
                        );
                    }
                    if (fm._cloudPersistFailure != null) {
                        problems.push('fontManager.cloudPersistFailure=failed');
                    } else {
                        const persistFailure =
                            fm.cloudPersistFailureState ??
                            fm._cloudPersistFailureState;
                        if (persistFailure && persistFailure.kind !== 'ok') {
                            problems.push(
                                `fontManager.cloudPersistFailure=${persistFailure.kind}`
                            );
                        }
                    }
                    const badgeDelay =
                        fm.cloudBadgeDelayState ?? fm._cloudBadgeDelayState;
                    if (fm._cloudBadgeDelayTimer != null) {
                        problems.push('fontManager.cloudBadgeDelay=armed');
                    } else if (badgeDelay && badgeDelay.kind !== 'idle') {
                        problems.push(
                            `fontManager.cloudBadgeDelay=${badgeDelay.kind}`
                        );
                    }
                    if (fm._fusedPreviewOverlay != null) {
                        problems.push('fontManager.fusedPreviewOverlay=staged');
                    } else {
                        const previewOverlay =
                            fm.previewOverlayState ?? fm._previewOverlayState;
                        const fusedPreview =
                            fm.fusedPreviewOverlayState ??
                            fm._fusedPreviewOverlayState;
                        if (previewOverlay && previewOverlay.kind !== 'none') {
                            problems.push(
                                `fontManager.previewOverlay=${previewOverlay.kind}`
                            );
                        } else if (
                            fusedPreview &&
                            fusedPreview.kind !== 'empty'
                        ) {
                            problems.push(
                                `fontManager.fusedPreviewOverlay=${fusedPreview.kind}`
                            );
                        }
                    }
                    const compileRunner =
                        fm.editingCompileRunnerState ??
                        fm._editingCompileRunnerState;
                    if (compileRunner) {
                        if (compileRunner.kind !== 'idle') {
                            problems.push(
                                `fontManager.editingCompileRunner=${compileRunner.kind}`
                            );
                        }
                        if (compileRunner.lastSkippedNotReady === true) {
                            problems.push(
                                'fontManager.editingCompileRunner.lastSkippedNotReady=true'
                            );
                        }
                    }
                    const sparseHydration =
                        fm.sparseHydrationState ?? fm._sparseHydrationState;
                    if (
                        sparseHydration &&
                        sparseHydration.kind === 'hydrating'
                    ) {
                        problems.push(
                            `fontManager.sparseHydration=${sparseHydration.kind}`
                        );
                    }
                    const externalReload =
                        fm.externalReloadState ?? fm._externalReloadState;
                    if (fm._externalReloadInProgress === true) {
                        problems.push('fontManager.externalReload=reloading');
                    } else if (
                        externalReload &&
                        externalReload.kind !== 'idle'
                    ) {
                        problems.push(
                            `fontManager.externalReload=${externalReload.kind}`
                        );
                    }
                    const openSession =
                        (typeof w.getFontOpenSessionState === 'function'
                            ? w.getFontOpenSessionState()
                            : null) ??
                        fm.openSessionState ??
                        fm._openSessionState ??
                        null;
                    if (openSession && openSession.kind !== 'idle') {
                        problems.push(
                            `fontManager.openSession=${openSession.kind}`
                        );
                    }
                    const workerCacheSync =
                        fm.workerCacheSyncState ?? fm._workerCacheSyncState;
                    if (fm.workerCacheUpdatePromise != null) {
                        problems.push('fontManager.workerCacheSync=syncing');
                    } else if (
                        workerCacheSync &&
                        workerCacheSync.kind !== 'idle'
                    ) {
                        problems.push(
                            `fontManager.workerCacheSync=${workerCacheSync.kind}`
                        );
                    }
                    const stagedLinkedPreview =
                        fm.stagedLinkedPreviewState ??
                        fm._stagedLinkedPreviewState;
                    if (fm._stagedLinkedPreview != null) {
                        problems.push('fontManager.stagedLinkedPreview=staged');
                    } else if (
                        stagedLinkedPreview &&
                        stagedLinkedPreview.kind !== 'empty'
                    ) {
                        problems.push(
                            `fontManager.stagedLinkedPreview=${stagedLinkedPreview.kind}`
                        );
                    }
                    const newFontCreation =
                        fm.newFontCreationState ?? fm._newFontCreationState;
                    if (fm._newFontInProgress === true) {
                        problems.push('fontManager.newFontCreation=creating');
                    } else if (
                        newFontCreation &&
                        newFontCreation.kind !== 'idle'
                    ) {
                        problems.push(
                            `fontManager.newFontCreation=${newFontCreation.kind}`
                        );
                    }
                }
                const tre = w.glyphCanvas?.textRunEditor;
                if (tre) {
                    if (
                        tre._shapingDeferredSince != null ||
                        tre._shapingDeferralTimer != null
                    ) {
                        problems.push('textRunEditor.shapingDeferral=deferred');
                    } else {
                        const shapingDeferral =
                            tre.shapingDeferralState ?? tre._shapingDeferral;
                        if (
                            shapingDeferral &&
                            shapingDeferral.kind !== 'idle'
                        ) {
                            problems.push(
                                `textRunEditor.shapingDeferral=${shapingDeferral.kind}`
                            );
                        }
                    }
                    const spaceKeyPreview =
                        tre.spaceKeyPreviewState ?? tre._spaceKeyPreview;
                    if (spaceKeyPreview && spaceKeyPreview.kind !== 'idle') {
                        problems.push(
                            `textRunEditor.spaceKeyPreview=${spaceKeyPreview.kind}`
                        );
                    }
                }
                const liveKernPreview =
                    w.glyphCanvas?.liveKerningPreviewState ??
                    w.glyphCanvas?._liveKerningPreview;
                if (liveKernPreview && liveKernPreview.kind !== 'idle') {
                    problems.push(
                        `glyphCanvas.liveKerningPreview=${liveKernPreview.kind}`
                    );
                }
                const oe = w.glyphCanvas?.outlineEditor;
                if (oe) {
                    const kpc =
                        oe.keyboardPreviewCommitState ??
                        oe._keyboardPreviewCommitState;
                    if (kpc) {
                        if (kpc.kind !== 'idle') {
                            problems.push(
                                `outlineEditor.keyboardPreviewCommit=${kpc.kind}`
                            );
                        } else if (
                            kpc.guard != null ||
                            kpc.sidebearingActive === true
                        ) {
                            problems.push(
                                'outlineEditor.keyboardPreviewCommit=idle(dirty)'
                            );
                        }
                    }
                    for (const [gateName, gate] of [
                        ['sidebearingPreviewGate', oe._sidebearingPreviewGate],
                        ['anchorPreviewGate', oe._anchorPreviewGate],
                        ['outlinePreviewGate', oe._outlinePreviewGate]
                    ] as const) {
                        if (gate?.state && gate.state.kind !== 'idle') {
                            problems.push(
                                `outlineEditor.${gateName}=${gate.state.kind}`
                            );
                        }
                    }
                    const interpReq =
                        oe.interpolationRequestState ??
                        oe._interpolationRequestState;
                    if (interpReq && interpReq.kind !== 'idle') {
                        problems.push(
                            `outlineEditor.interpolationRequest=${interpReq.kind}`
                        );
                    }
                }
                const fim = w.fontInfoManager;
                if (fim) {
                    const featureCodeEdit =
                        fim.featureCodeEditState ?? fim._featureCodeEdit;
                    if (
                        featureCodeEdit &&
                        featureCodeEdit.kind === 'dirty-debouncing'
                    ) {
                        problems.push(
                            `fontInfoManager.featureCodeEdit=${featureCodeEdit.kind}`
                        );
                    }
                    const tabRefresh =
                        fim.tabRefreshScheduleState ?? fim.tabRefreshSchedule;
                    if (tabRefresh && tabRefresh.kind !== 'idle') {
                        problems.push(
                            `fontInfoManager.tabRefreshSchedule=${tabRefresh.kind}`
                        );
                    }
                }
                const ov = w.glyphOverviewInstance;
                if (ov) {
                    if (ov.fontModelSyncRafId != null) {
                        problems.push(
                            'glyphOverview.fontModelSyncSchedule=raf'
                        );
                    } else if (ov.fontModelSyncTimeoutId != null) {
                        problems.push(
                            'glyphOverview.fontModelSyncSchedule=timeout'
                        );
                    } else {
                        const fontModelSync =
                            ov.fontModelSyncScheduleState ??
                            ov.fontModelSyncSchedule;
                        if (fontModelSync && fontModelSync.kind !== 'idle') {
                            problems.push(
                                `glyphOverview.fontModelSyncSchedule=${fontModelSync.kind}`
                            );
                        }
                    }
                    if (
                        ov.changedGlyphRefreshTimer != null ||
                        (ov.pendingChangedGlyphs?.size ?? 0) > 0
                    ) {
                        problems.push(
                            'glyphOverview.changedGlyphRefresh=scheduled'
                        );
                    } else {
                        const changedGlyphRefresh =
                            ov.changedGlyphRefreshState ??
                            ov.changedGlyphRefresh;
                        if (
                            changedGlyphRefresh &&
                            changedGlyphRefresh.kind !== 'idle'
                        ) {
                            problems.push(
                                `glyphOverview.changedGlyphRefresh=${changedGlyphRefresh.kind}`
                            );
                        }
                    }
                    if (ov.highlightScrollRafId != null) {
                        problems.push(
                            'glyphOverview.highlightScrollSync=retrying'
                        );
                    } else {
                        const highlightScrollSync =
                            ov.highlightScrollSyncState ??
                            ov.highlightScrollSync;
                        if (
                            highlightScrollSync &&
                            highlightScrollSync.kind !== 'idle'
                        ) {
                            problems.push(
                                `glyphOverview.highlightScrollSync=${highlightScrollSync.kind}`
                            );
                        }
                    }
                }
                return problems;
            };
            if (onlyStateMachines) {
                let issues = readStateMachineIssuesNow(onlyStateMachines);
                const awaitMs = onlyStateMachines.awaitCleanMs ?? 0;
                if (issues.length > 0 && awaitMs > 0) {
                    // FS-51: Event-driven in-page wait for transient state
                    // machines to settle before returning over CDP.
                    issues = await new Promise<string[]>((resolve) => {
                        let done = false;
                        const events = [
                            'cloudConnectionStatusChanged',
                            'editingFontCompiled',
                            'fontModelSync'
                        ] as const;
                        const finish = (current: string[]) => {
                            if (done) return;
                            done = true;
                            for (const ev of events) {
                                window.removeEventListener(ev, check);
                            }
                            clearInterval(pollTimer);
                            clearTimeout(timeoutTimer);
                            resolve(current);
                        };
                        const check = () => {
                            const current =
                                readStateMachineIssuesNow(onlyStateMachines);
                            if (current.length === 0) finish(current);
                        };
                        for (const ev of events) {
                            window.addEventListener(ev, check);
                        }
                        const pollTimer = setInterval(check, 15);
                        const timeoutTimer = setTimeout(
                            () =>
                                finish(
                                    readStateMachineIssuesNow(onlyStateMachines)
                                ),
                            Math.max(50, awaitMs)
                        );
                        check();
                    });
                }
                return {
                    model: null,
                    binary: null,
                    stateMachineIssues: issues
                } as any;
            }
            const hb = w.glyphCanvas?.textRunEditor?.hb;
            const font = w.currentFontModel;
            const readPendingSyncCountNow = (): number => {
                const plugin = w.cloudPlugin;
                const assetId = plugin?.activeAssetId;
                return assetId
                    ? (plugin.getAssetPendingSyncCount?.(assetId) ?? 0)
                    : 0;
            };
            const isCompileReady = (): boolean => {
                const fm = w.fontManager;
                const autoCompileStatus =
                    w.autoCompileManager?.getStatus?.() || null;
                if (!fm?.currentFont) return false;
                const deferredFull =
                    typeof w.getDeferredFullCompileState === 'function'
                        ? w.getDeferredFullCompileState()
                        : typeof w.compiledEditFunnel
                                ?.getDeferredFullCompileState === 'function'
                          ? w.compiledEditFunnel.getDeferredFullCompileState()
                          : null;
                if (
                    w.isDeferredFullCompileArmed?.() === true ||
                    w.compiledEditFunnel?.isDeferredFullCompileArmed?.() ===
                        true ||
                    deferredFull?.kind === 'armed'
                ) {
                    return false;
                }
                if (!fm.currentFont.needsRecompile) {
                    return true;
                }
                return (
                    !!fm.editingFont &&
                    !autoCompileStatus?.isCompiling &&
                    !autoCompileStatus?.loopRunning &&
                    fm.editingCompileRunnerState?.kind !== 'running'
                );
            };
            const awaitCompileReadyIfNeeded = async (): Promise<void> => {
                if (!awaitCompileReady) {
                    return;
                }
                const committedRefresh =
                    w.getCommittedChangeRefreshPromise?.() ?? null;
                if (committedRefresh) {
                    await Promise.race([
                        committedRefresh.catch(() => undefined),
                        new Promise<void>((resolve) =>
                            setTimeout(resolve, 2500)
                        )
                    ]);
                }
                if (!isCompileReady()) {
                    await new Promise<void>((resolve) => {
                        let settled = false;
                        const finish = () => {
                            if (settled) return;
                            settled = true;
                            window.removeEventListener(
                                'editingFontCompiled',
                                onCompiled
                            );
                            clearInterval(pollTimer);
                            clearTimeout(timeoutTimer);
                            resolve();
                        };
                        const onCompiled = () => {
                            if (isCompileReady()) {
                                finish();
                            }
                        };
                        window.addEventListener(
                            'editingFontCompiled',
                            onCompiled
                        );
                        const pollTimer = setInterval(() => {
                            if (isCompileReady()) {
                                finish();
                            }
                        }, 25);
                        // Match waitForEditingCompile's bounded 5s timeout + fallback
                        // so coalesced remote anchor flows never hang.
                        const timeoutTimer = setTimeout(finish, 5000);
                    });
                }
                // FS-32 / FS-35: When `editingFont` still equals the previous
                // check's buffer while `needsRecompile` or worker doc sync is
                // pending, wait up to 1500ms on `editingFontCompiled`
                // concurrently with M's fresh compile so we catch the in-flight
                // compile in one IPC.
                if (
                    awaitEditingFontChangeFromPrev &&
                    w.__fuzzLastShapedEditingFont &&
                    w.fontManager?.editingFont ===
                        w.__fuzzLastShapedEditingFont &&
                    (w.fontManager?.currentFont?.needsRecompile ||
                        (w.fontCompilation?._docSyncPendingCount ?? 0) > 0 ||
                        w.fontCompilation?._docSyncTail != null)
                ) {
                    const prevBytes = w.__fuzzLastShapedEditingFont;
                    await new Promise<void>((resolve) => {
                        let settled = false;
                        let idleStreak = 0;
                        const finish = () => {
                            if (settled) return;
                            settled = true;
                            window.removeEventListener(
                                'editingFontCompiled',
                                onCompiled
                            );
                            clearInterval(pollTimer);
                            clearTimeout(timeoutTimer);
                            resolve();
                        };
                        const isChanged = () =>
                            w.fontManager?.editingFont !== prevBytes &&
                            isCompileReady();
                        const onCompiled = () => {
                            if (isChanged()) finish();
                        };
                        window.addEventListener(
                            'editingFontCompiled',
                            onCompiled
                        );
                        const pollTimer = setInterval(() => {
                            if (isChanged()) {
                                finish();
                                return;
                            }
                            const idleNow =
                                !w.fontManager?.currentFont?.needsRecompile &&
                                (w.fontCompilation?._docSyncPendingCount ??
                                    0) === 0 &&
                                w.fontCompilation?._docSyncTail == null &&
                                isCompileReady();
                            if (idleNow) {
                                idleStreak += 1;
                                if (idleStreak >= 2) finish();
                            } else {
                                idleStreak = 0;
                            }
                        }, 25);
                        const timeoutTimer = setTimeout(finish, 1500);
                    });
                }
            };
            const hashBytes = async (
                inputBytes: Uint8Array
            ): Promise<string> => {
                if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
                    const input =
                        inputBytes.buffer instanceof ArrayBuffer
                            ? inputBytes
                            : (() => {
                                  const copy = new Uint8Array(
                                      inputBytes.byteLength
                                  );
                                  copy.set(inputBytes);
                                  return copy;
                              })();
                    const digest = await crypto.subtle.digest(
                        'SHA-256',
                        input as BufferSource
                    );
                    return Array.from(new Uint8Array(digest))
                        .map((b) => b.toString(16).padStart(2, '0'))
                        .join('');
                }
                let hash = 2166136261;
                for (let i = 0; i < inputBytes.length; i++) {
                    hash ^= inputBytes[i];
                    hash = Math.imul(hash, 16777619);
                }
                return `fnv32:${inputBytes.length}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
            };
            // FG-6 / FS-19: synchronous 64-bit dual-FNV-1a hashing for
            // internal per-page SFNT LRU cache keys and `seedHash`
            // (eliminating serial SubtleCrypto crypto-thread round-trips;
            // `binaryHash` still uses SHA-256 via `hashBytes`).
            const fnvSlice = (slice: Uint8Array | null): string => {
                if (!slice || slice.byteLength === 0) {
                    return '0:0';
                }
                let h1 = 2166136261;
                let h2 = 0x811c9dc5 ^ slice.byteLength;
                for (let i = 0; i < slice.byteLength; i += 1) {
                    const b = slice[i];
                    h1 ^= b;
                    h1 = Math.imul(h1, 16777619);
                    h2 ^= b + (i & 0xff);
                    h2 = Math.imul(h2, 16777619);
                }
                return `${slice.byteLength}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
            };
            const fnvString = (text: string): string => {
                let h1 = 2166136261;
                let h2 = 0x811c9dc5 ^ text.length;
                for (let i = 0; i < text.length; i += 1) {
                    const c = text.charCodeAt(i);
                    h1 ^= c;
                    h1 = Math.imul(h1, 16777619);
                    h2 ^= c + (i & 0xff);
                    h2 = Math.imul(h2, 16777619);
                }
                return `${text.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
            };
            const hashDocumentSet = (
                docs: Array<{ documentId: string; bytes: Uint8Array }> | null
            ): string | null => {
                if (!Array.isArray(docs) || docs.length === 0) {
                    return null;
                }
                const shardCache: WeakMap<Uint8Array, string> =
                    (w.__fuzzShardHashCache ??= new WeakMap<
                        Uint8Array,
                        string
                    >());
                const sorted = [...docs].sort((a, b) =>
                    a.documentId < b.documentId
                        ? -1
                        : a.documentId > b.documentId
                          ? 1
                          : 0
                );
                let combined = '';
                for (const doc of sorted) {
                    let digest = shardCache.get(doc.bytes);
                    if (digest === undefined) {
                        digest = fnvSlice(doc.bytes);
                        shardCache.set(doc.bytes, digest);
                    }
                    combined += `${doc.documentId}\0${doc.bytes.byteLength}:${digest}\n`;
                }
                return `fnv64:${fnvString(combined)}`;
            };
            const readOverviewTiles = async (
                seedHashPromise?: Promise<string | null>
            ): Promise<
                | {
                      staleNames: string[];
                      outlinesHash: string | null;
                      state?: Array<{
                          name: string;
                          tileStale: boolean;
                          outline: string | null;
                      }>;
                      description?: string[];
                  }
                | undefined
            > => {
                if (!readTiles) {
                    return undefined;
                }
                const {
                    glyphNames: names,
                    fixedLocation,
                    skipFixedOutlines,
                    deferFixedOutlinesUntilClean,
                    onlyFixedOutlines,
                    awaitCleanMs = 0,
                    mode = 'digest'
                } = readTiles;
                const overview = w.glyphOverviewInstance;
                const outlinesRawAt = async (
                    at: Record<string, number>
                ): Promise<string> => {
                    const response = await w.fontCompilation.sendMessage({
                        type: 'getGlyphOutlines',
                        glyphNames: names,
                        location: at,
                        flattenComponents: false
                    });
                    return String(response.outlinesJson || '[]');
                };
                const outlinesAt = async (at: Record<string, number>) => {
                    const raw = await outlinesRawAt(at);
                    return JSON.parse(raw) as Array<{
                        name: string;
                        shapes: unknown;
                        width: unknown;
                    }>;
                };
                const digestNamesKey = names.join('\u001f');
                const binaryDigestsAt = async (at: Record<string, number>) => {
                    const seedHash = seedHashPromise
                        ? await seedHashPromise
                        : null;
                    const locKey = Object.keys(at)
                        .sort()
                        .map((k) => `${k}=${at[k]}`)
                        .join(',');
                    const cacheKey =
                        seedHash !== null
                            ? `${seedHash}\0${locKey}\0${digestNamesKey}`
                            : null;
                    const digestLru: Map<
                        string,
                        Map<string, string>
                    > = (w.__fuzzBinaryDigestsCache ??= new Map<
                        string,
                        Map<string, string>
                    >());
                    if (cacheKey !== null) {
                        const hit = digestLru.get(cacheKey);
                        if (hit) {
                            digestLru.delete(cacheKey);
                            digestLru.set(cacheKey, hit);
                            return hit;
                        }
                    }
                    const digests = new Map<string, string>();
                    const response = await w.fontCompilation.sendMessage({
                        type: 'getGlyphOutlinesBinary',
                        glyphNames: names,
                        location: at
                    });
                    const buffer = response?.buffer;
                    if (!(buffer instanceof ArrayBuffer)) {
                        return digests;
                    }
                    const byteOffset = response.byteOffset ?? 0;
                    const byteLength =
                        response.byteLength ?? buffer.byteLength - byteOffset;
                    if (byteLength < 4) {
                        return digests;
                    }
                    const view = new DataView(buffer, byteOffset, byteLength);
                    const binBytes = new Uint8Array(
                        buffer,
                        byteOffset,
                        byteLength
                    );
                    const decoder = new TextDecoder('utf-8');
                    const glyphCount = view.getUint32(0, true);
                    let pos = 4;
                    for (let g = 0; g < glyphCount; g++) {
                        const nameLen = view.getUint16(pos, true);
                        pos += 2;
                        const name = decoder.decode(
                            binBytes.subarray(pos, pos + nameLen)
                        );
                        pos += nameLen;
                        const payloadStart = pos;
                        const width = view.getFloat32(pos, true);
                        pos += 21;
                        const runCount = view.getUint16(pos, true);
                        pos += 2;
                        for (let r = 0; r < runCount; r++) {
                            pos += 1;
                            const cmdLen = view.getUint32(pos, true);
                            pos += 4 + cmdLen;
                        }
                        let hash = 2166136261;
                        for (let i = payloadStart; i < pos; i++) {
                            hash ^= binBytes[i];
                            hash = Math.imul(hash, 16777619);
                        }
                        digests.set(
                            name,
                            `bin:${width}:${runCount}:${(hash >>> 0)
                                .toString(16)
                                .padStart(8, '0')}`
                        );
                    }
                    if (cacheKey !== null && digests.size > 0) {
                        digestLru.delete(cacheKey);
                        if (digestLru.size >= 8) {
                            const oldest = digestLru.keys().next().value;
                            if (oldest !== undefined) {
                                digestLru.delete(oldest);
                            }
                        }
                        digestLru.set(cacheKey, digests);
                    }
                    return digests;
                };
                const normalizeShapes = (shapes: unknown): unknown => {
                    if (!Array.isArray(shapes)) {
                        return shapes;
                    }
                    let changed = false;
                    const out = shapes.map((shape) => {
                        if (
                            !shape ||
                            typeof shape !== 'object' ||
                            !('layerData' in shape)
                        ) {
                            return shape;
                        }
                        const layerData = (shape as { layerData?: unknown })
                            .layerData;
                        if (!layerData || typeof layerData !== 'object') {
                            return shape;
                        }
                        const rec = layerData as {
                            anchors?: unknown;
                            shapes?: unknown;
                        };
                        const nextShapes = normalizeShapes(rec.shapes);
                        const hasAnchors =
                            Array.isArray(rec.anchors) &&
                            rec.anchors.length > 1;
                        if (!hasAnchors && nextShapes === rec.shapes) {
                            return shape;
                        }
                        changed = true;
                        return {
                            ...(shape as Record<string, unknown>),
                            layerData: {
                                ...(rec as Record<string, unknown>),
                                ...(hasAnchors
                                    ? {
                                          anchors: [
                                              ...(rec.anchors as Array<{
                                                  name?: unknown;
                                              }>)
                                          ].sort((left, right) =>
                                              String(left?.name).localeCompare(
                                                  String(right?.name)
                                              )
                                          )
                                      }
                                    : {}),
                                ...(nextShapes !== rec.shapes
                                    ? { shapes: nextShapes }
                                    : {})
                            }
                        };
                    });
                    return changed ? out : shapes;
                };
                const drawable = (outline?: {
                    shapes: unknown;
                    width: unknown;
                }) =>
                    outline
                        ? JSON.stringify({
                              shapes: normalizeShapes(outline.shapes),
                              width: outline.width
                          })
                        : null;
                if (mode === 'describe') {
                    const tileLocation = overview?.currentLocation ?? {};
                    const tilesList = Array.from(
                        overview?.tiles?.values?.() ?? []
                    ) as Array<{
                        glyphName: string;
                        cachedData?: {
                            __compiledTileGlyph?: boolean;
                            geometryDigest?: string;
                            contours?: unknown[];
                            shapes?: unknown;
                            width?: unknown;
                        };
                    }>;
                    const [worker, workerBinaryDigests] = await Promise.all([
                        outlinesAt(tileLocation),
                        binaryDigestsAt(tileLocation)
                    ]);
                    const describe = (
                        tile?: {
                            __compiledTileGlyph?: boolean;
                            geometryDigest?: string;
                            contours?: unknown[];
                            shapes?: unknown;
                            width?: unknown;
                        },
                        held?: { shapes: unknown; width: unknown },
                        workerDigest?: string
                    ) => {
                        if (!tile || !held) {
                            return `tile ${tile ? 'present' : 'none'} | worker ${held ? 'present' : 'none'}`;
                        }
                        if (tile.__compiledTileGlyph) {
                            const match =
                                typeof tile.geometryDigest === 'string' &&
                                tile.geometryDigest === workerDigest;
                            return `width ${String(tile.width)} vs ${String(held.width)}; ${match ? 'digest matches' : `digest ${String(tile.geometryDigest ?? 'none')} vs ${String(workerDigest ?? 'none')}`} (${Array.isArray(tile.contours) ? tile.contours.length : 0} contours)`;
                        }
                        const tileShapes = Array.isArray(tile.shapes)
                            ? tile.shapes
                            : [];
                        const heldShapes = Array.isArray(held.shapes)
                            ? held.shapes
                            : [];
                        const count = Math.max(
                            tileShapes.length,
                            heldShapes.length
                        );
                        for (let index = 0; index < count; index += 1) {
                            const a = JSON.stringify(tileShapes[index] ?? null);
                            const b = JSON.stringify(heldShapes[index] ?? null);
                            if (a !== b) {
                                return `width ${String(tile.width)} vs ${String(held.width)}; shape ${index} of ${tileShapes.length} vs ${heldShapes.length}: tile ${a} | worker ${b}`;
                            }
                        }
                        return `width ${String(tile.width)} vs ${String(held.width)}; shapes match`;
                    };
                    const changedLog = (w.__glyphChangedLog ?? []) as Array<{
                        at: number;
                        glyphs: string[];
                    }>;
                    const now = Math.round(performance.now());
                    const lines = names.map((name) => {
                        const tile = tilesList.find(
                            (entry) => entry.glyphName === name
                        );
                        const told = changedLog
                            .filter((entry) => entry.glyphs.includes(name))
                            .slice(-3)
                            .map((entry) => `${now - entry.at} ms ago`);
                        return `${name}: ${describe(
                            tile?.cachedData,
                            worker.find((outline) => outline.name === name),
                            workerBinaryDigests.get(name)
                        )}; glyphChanged ${told.length ? told.join(', ') : 'never recorded'}`;
                    });
                    const pending = (
                        w.remoteCascadePreview?.pendingTargets ?? []
                    ).map(
                        (target: { glyphName: string; layerId: string }) =>
                            `${target.glyphName}/${target.layerId}`
                    );
                    lines.push(
                        `cascade previews: ${pending.join(', ') || 'none'}`
                    );
                    const fontModel = w.currentFontModel;
                    lines.push(
                        `overview location ${JSON.stringify(overview?.currentLocation ?? {})}; stations ${JSON.stringify(
                            (fontModel?.stations ?? []).map(
                                (station: {
                                    name?: unknown;
                                    location?: unknown;
                                }) => [
                                    String(station?.name ?? ''),
                                    station?.location ?? null
                                ]
                            )
                        )}; axes ${JSON.stringify(
                            (fontModel?.axes ?? []).map(
                                (axis: {
                                    tag?: unknown;
                                    min?: unknown;
                                    default?: unknown;
                                    max?: unknown;
                                }) => [
                                    axis?.tag,
                                    axis?.min,
                                    axis?.default,
                                    axis?.max
                                ]
                            )
                        )}`
                    );
                    lines.push(
                        `overview state: hidden=${String(overview?.isOverviewHidden?.())} paintAllowed=${String(overview?.outlinePaintAllowed)} drag=${String(w.glyphCanvas?.outlineEditor?.draggingSomething)} compiling=${String(w.autoCompileManager?.getStatus?.()?.isCompiling)} pendingChanged=${JSON.stringify([...(overview?.pendingChangedGlyphs ?? [])])} pendingTimer=${String(overview?.changedGlyphRefreshTimer ?? null)} outGen=${String(overview?.outlineRenderGeneration)} tileRefGen=${String(overview?.tileRefreshGeneration)} tileGens=${JSON.stringify(
                            names.map((name) => [
                                name,
                                tilesList.find((e) => e.glyphName === name)
                                    ?.outlineGeneration ?? null,
                                overview?.latestGlyphRefreshGeneration?.get?.(
                                    name
                                ) ?? null
                            ])
                        )}`
                    );
                    return {
                        staleNames: [],
                        outlinesHash: null,
                        description: lines
                    };
                }
                const namesKey = names.join('\0');
                const hashFixedBinaryDigests = (
                    digests: Map<string, string>
                ): string => {
                    const canonical = names
                        .map((name) => `${name}\0${digests.get(name) ?? ''}`)
                        .join('\n');
                    const cachedFixedHash = w.__fuzzLastFixedOutlinesHash as
                        | {
                              rawFixed: string;
                              namesKey: string;
                              outlinesHash: string;
                              binary?: boolean;
                          }
                        | undefined;
                    if (
                        cachedFixedHash &&
                        cachedFixedHash.binary === true &&
                        cachedFixedHash.rawFixed === canonical &&
                        cachedFixedHash.namesKey === namesKey
                    ) {
                        return cachedFixedHash.outlinesHash;
                    }
                    const outlinesHash = `fnv64:${fnvString(canonical)}`;
                    w.__fuzzLastFixedOutlinesHash = {
                        rawFixed: canonical,
                        namesKey,
                        outlinesHash,
                        binary: true
                    };
                    return outlinesHash;
                };
                if (onlyFixedOutlines) {
                    if (mode === 'state') {
                        const atFixed = await outlinesAt(fixedLocation);
                        const atFixedByName = new Map(
                            atFixed.map(
                                (outline) => [outline.name, outline] as const
                            )
                        );
                        return {
                            staleNames: [],
                            outlinesHash: null,
                            state: names.map((name) => ({
                                name,
                                tileStale: false,
                                outline: drawable(atFixedByName.get(name))
                            }))
                        };
                    }
                    const fixedDigests = await binaryDigestsAt(fixedLocation);
                    if (fixedDigests.size > 0 || names.length === 0) {
                        return {
                            staleNames: [],
                            outlinesHash: hashFixedBinaryDigests(fixedDigests)
                        };
                    }
                    const atFixed = await outlinesAt(fixedLocation);
                    const atFixedByName = new Map(
                        atFixed.map(
                            (outline) => [outline.name, outline] as const
                        )
                    );
                    const canonical = JSON.stringify(
                        names.map((name) => ({
                            name,
                            outline: drawable(atFixedByName.get(name))
                        }))
                    );
                    return {
                        staleNames: [],
                        outlinesHash: `fnv64:${fnvString(canonical)}`
                    };
                }
                let initialTileSnapRef: {
                    tileLocationKey: string;
                    atTileBinaryDigests: Map<string, string>;
                } | null = null;
                const initialEditingFontRef = w.fontManager?.editingFont;
                const readTileSnapshot = async (
                    allowPipelineFixed: boolean
                ) => {
                    const currentTileLocation = overview?.currentLocation ?? {};
                    const currentTilesList = Array.from(
                        overview?.tiles?.values?.() ?? []
                    ) as Array<{
                        glyphName: string;
                        cachedData?: {
                            __compiledTileGlyph?: boolean;
                            geometryDigest?: string;
                            shapes?: unknown;
                            width?: unknown;
                        };
                    }>;
                    const currentTileLocationKey =
                        JSON.stringify(currentTileLocation);
                    const currentSameLocation =
                        currentTileLocationKey ===
                        JSON.stringify(fixedLocation);
                    const currentTileByName = new Map(
                        currentTilesList.map((entry) => [
                            entry.glyphName,
                            entry
                        ])
                    );
                    const currentHasLegacyTiles = names.some((name) => {
                        const cached = currentTileByName.get(name)?.cachedData;
                        return !!cached && !cached.__compiledTileGlyph;
                    });
                    const wantPipelinedFixed =
                        allowPipelineFixed &&
                        !skipFixedOutlines &&
                        !deferFixedOutlinesUntilClean;
                    const currentNeedsLegacyTileOutlines =
                        (mode === 'state' &&
                            wantPipelinedFixed &&
                            currentSameLocation) ||
                        currentHasLegacyTiles;
                    const currentNeedsBinaryTileDigests =
                        names.some(
                            (name) =>
                                !!currentTileByName.get(name)?.cachedData
                                    ?.__compiledTileGlyph
                        ) ||
                        (mode === 'digest' &&
                            wantPipelinedFixed &&
                            currentSameLocation);
                    const currentPipelineFixedJson =
                        mode === 'state' &&
                        wantPipelinedFixed &&
                        !(
                            currentSameLocation &&
                            currentNeedsLegacyTileOutlines
                        );
                    const currentPipelineFixedBinary =
                        mode === 'digest' &&
                        wantPipelinedFixed &&
                        !currentSameLocation;
                    const canReuseInitialTileDigests =
                        !allowPipelineFixed &&
                        initialTileSnapRef !== null &&
                        currentTileLocationKey ===
                            initialTileSnapRef.tileLocationKey &&
                        w.fontManager?.editingFont === initialEditingFontRef &&
                        initialTileSnapRef.atTileBinaryDigests.size > 0;
                    const [
                        atTileRawOrNull,
                        atTileBinaryDigests,
                        atFixedRawOrNull,
                        atFixedBinaryDigests
                    ] = await Promise.all([
                        currentNeedsLegacyTileOutlines
                            ? outlinesRawAt(currentTileLocation)
                            : Promise.resolve(null),
                        currentNeedsBinaryTileDigests
                            ? canReuseInitialTileDigests
                                ? Promise.resolve(
                                      initialTileSnapRef!.atTileBinaryDigests
                                  )
                                : binaryDigestsAt(currentTileLocation)
                            : Promise.resolve(new Map<string, string>()),
                        currentPipelineFixedJson
                            ? outlinesRawAt(fixedLocation)
                            : Promise.resolve(null),
                        currentPipelineFixedBinary
                            ? binaryDigestsAt(fixedLocation)
                            : Promise.resolve(null)
                    ]);
                    const atTile =
                        currentHasLegacyTiles && atTileRawOrNull !== null
                            ? (JSON.parse(atTileRawOrNull) as Array<{
                                  name: string;
                                  shapes: unknown;
                                  width: unknown;
                              }>)
                            : [];
                    const atTileByName = new Map(
                        atTile.map(
                            (outline) => [outline.name, outline] as const
                        )
                    );
                    const stale: string[] = [];
                    for (const name of names) {
                        const cached = currentTileByName.get(name)?.cachedData;
                        const tileStale = cached?.__compiledTileGlyph
                            ? typeof cached.geometryDigest === 'string' &&
                              atTileBinaryDigests.has(name)
                                ? cached.geometryDigest !==
                                  atTileBinaryDigests.get(name)
                                : false
                            : !!cached &&
                              drawable({
                                  shapes: cached.shapes,
                                  width: cached.width
                              }) !== drawable(atTileByName.get(name));
                        if (tileStale) {
                            stale.push(name);
                        }
                    }
                    return {
                        sameLocation: currentSameLocation,
                        tileLocationKey: currentTileLocationKey,
                        editingFontRef: w.fontManager?.editingFont ?? null,
                        atTileBinaryDigests,
                        atTileRawOrNull,
                        atFixedRawOrNull,
                        atFixedBinaryDigests,
                        staleNames: stale
                    };
                };
                let tileSnap = await readTileSnapshot(true);
                const initialTileSnap = tileSnap;
                initialTileSnapRef = tileSnap;
                if (
                    mode === 'digest' &&
                    awaitCleanMs > 0 &&
                    tileSnap.staleNames.length > 0
                ) {
                    const cleanDeadline = performance.now() + awaitCleanMs;
                    let cleanAttempt = 0;
                    const compiledStaleStillMismatch = (
                        expectedDigests: Map<string, string>,
                        staleList: string[]
                    ): boolean => {
                        const tileByName = new Map<
                            string,
                            {
                                cachedData?: {
                                    __compiledTileGlyph?: boolean;
                                    geometryDigest?: string;
                                };
                            }
                        >();
                        for (const tile of (overview?.tiles?.values?.() ??
                            []) as Array<{
                            glyphName: string;
                            cachedData?: {
                                __compiledTileGlyph?: boolean;
                                geometryDigest?: string;
                            };
                        }>) {
                            tileByName.set(tile.glyphName, tile);
                        }
                        for (const name of staleList) {
                            const cached = tileByName.get(name)?.cachedData;
                            if (
                                !cached?.__compiledTileGlyph ||
                                typeof cached.geometryDigest !== 'string' ||
                                !expectedDigests.has(name) ||
                                cached.geometryDigest !==
                                    expectedDigests.get(name)
                            ) {
                                return true;
                            }
                        }
                        return false;
                    };
                    while (
                        tileSnap.staleNames.length > 0 &&
                        performance.now() < cleanDeadline
                    ) {
                        if (
                            cleanAttempt < 2 &&
                            typeof requestAnimationFrame === 'function'
                        ) {
                            const fallbackMs = Math.min(
                                25,
                                Math.max(1, cleanDeadline - performance.now())
                            );
                            cleanAttempt += 1;
                            await new Promise<void>((resolve) => {
                                let settled = false;
                                const finish = () => {
                                    if (settled) return;
                                    settled = true;
                                    clearTimeout(timer);
                                    resolve();
                                };
                                const timer = setTimeout(finish, fallbackMs);
                                requestAnimationFrame(finish);
                            });
                        } else {
                            const waitMs = Math.min(
                                [15, 25, 50][
                                    Math.min(Math.max(0, cleanAttempt - 2), 2)
                                ],
                                Math.max(1, cleanDeadline - performance.now())
                            );
                            cleanAttempt += 1;
                            await new Promise<void>((resolve) => {
                                let settled = false;
                                let rafId: number | null = null;
                                const finish = () => {
                                    if (settled) return;
                                    settled = true;
                                    clearTimeout(timer);
                                    if (
                                        rafId !== null &&
                                        typeof cancelAnimationFrame ===
                                            'function'
                                    ) {
                                        cancelAnimationFrame(rafId);
                                    }
                                    window.removeEventListener(
                                        'editingFontCompiled',
                                        onEvent
                                    );
                                    window.removeEventListener(
                                        'glyphChanged',
                                        onEvent
                                    );
                                    resolve();
                                };
                                const onEvent = () => {
                                    if (
                                        typeof requestAnimationFrame ===
                                        'function'
                                    ) {
                                        if (rafId === null) {
                                            rafId =
                                                requestAnimationFrame(finish);
                                        }
                                    } else {
                                        finish();
                                    }
                                };
                                window.addEventListener(
                                    'editingFontCompiled',
                                    onEvent
                                );
                                window.addEventListener(
                                    'glyphChanged',
                                    onEvent
                                );
                                const timer = setTimeout(finish, waitMs);
                            });
                        }
                        if (
                            tileSnap.atTileBinaryDigests.size > 0 &&
                            performance.now() < cleanDeadline &&
                            (w.fontManager?.editingFont ?? null) ===
                                tileSnap.editingFontRef &&
                            compiledStaleStillMismatch(
                                tileSnap.atTileBinaryDigests,
                                tileSnap.staleNames
                            )
                        ) {
                            continue;
                        }
                        tileSnap = await readTileSnapshot(false);
                    }
                }
                const {
                    sameLocation,
                    atTileRawOrNull,
                    atFixedRawOrNull,
                    atTileBinaryDigests,
                    atFixedBinaryDigests,
                    staleNames
                } = tileSnap;
                const staleSet = new Set(staleNames);
                if (mode === 'state') {
                    const rawFixed =
                        atFixedRawOrNull ??
                        (sameLocation && atTileRawOrNull !== null
                            ? atTileRawOrNull
                            : skipFixedOutlines
                              ? '[]'
                              : await outlinesRawAt(fixedLocation));
                    const atFixed = JSON.parse(rawFixed) as Array<{
                        name: string;
                        shapes: unknown;
                        width: unknown;
                    }>;
                    const atFixedByName = new Map(
                        atFixed.map(
                            (outline) => [outline.name, outline] as const
                        )
                    );
                    return {
                        staleNames,
                        outlinesHash: null,
                        state: names.map((name) => ({
                            name,
                            tileStale: staleSet.has(name),
                            outline: drawable(atFixedByName.get(name))
                        }))
                    };
                }
                if (staleNames.length > 0 || skipFixedOutlines) {
                    return { staleNames, outlinesHash: null };
                }
                const canReuseInitialFixed =
                    atFixedBinaryDigests === null &&
                    initialTileSnap.atFixedBinaryDigests !== null &&
                    tileSnap.tileLocationKey ===
                        initialTileSnap.tileLocationKey &&
                    initialTileSnap.atTileBinaryDigests.size > 0 &&
                    tileSnap.atTileBinaryDigests.size ===
                        initialTileSnap.atTileBinaryDigests.size &&
                    [...tileSnap.atTileBinaryDigests.entries()].every(
                        ([name, digest]) =>
                            initialTileSnap.atTileBinaryDigests.get(name) ===
                            digest
                    );
                const fixedBinaryDigests =
                    atFixedBinaryDigests ??
                    (sameLocation && atTileBinaryDigests.size > 0
                        ? atTileBinaryDigests
                        : canReuseInitialFixed
                          ? initialTileSnap.atFixedBinaryDigests!
                          : await binaryDigestsAt(fixedLocation));
                if (fixedBinaryDigests.size > 0 || names.length === 0) {
                    return {
                        staleNames,
                        outlinesHash:
                            await hashFixedBinaryDigests(fixedBinaryDigests)
                    };
                }
                const rawFixed =
                    atFixedRawOrNull ??
                    (sameLocation && atTileRawOrNull !== null
                        ? atTileRawOrNull
                        : await outlinesRawAt(fixedLocation));
                const cachedFixedHash = w.__fuzzLastFixedOutlinesHash as
                    | {
                          rawFixed: string;
                          namesKey: string;
                          outlinesHash: string;
                          binary?: boolean;
                      }
                    | undefined;
                if (
                    cachedFixedHash &&
                    cachedFixedHash.binary !== true &&
                    cachedFixedHash.rawFixed === rawFixed &&
                    cachedFixedHash.namesKey === namesKey
                ) {
                    return {
                        staleNames,
                        outlinesHash: cachedFixedHash.outlinesHash
                    };
                }
                const atFixed = JSON.parse(rawFixed) as Array<{
                    name: string;
                    shapes: unknown;
                    width: unknown;
                }>;
                const atFixedByName = new Map(
                    atFixed.map((outline) => [outline.name, outline] as const)
                );
                const canonical = JSON.stringify(
                    names.map((name) => ({
                        name,
                        outline: drawable(atFixedByName.get(name))
                    }))
                );
                const outlinesHash = `fnv64:${fnvString(canonical)}`;
                w.__fuzzLastFixedOutlinesHash = {
                    rawFixed,
                    namesKey,
                    outlinesHash,
                    binary: false
                };
                return {
                    staleNames,
                    outlinesHash
                };
            };
            const checkCompositesNow = ():
                { mismatches: string[]; compileReady: boolean } | undefined => {
                if (!Array.isArray(checkComposites)) {
                    return undefined;
                }
                const mismatches: string[] = [];
                for (const name of checkComposites) {
                    for (const drawing of font?.findGlyph?.(name)?.drawings ??
                        []) {
                        if (!drawing.isAutomaticAlignedDrawing?.()) {
                            continue;
                        }
                        drawing.invalidateLayoutCache?.();
                        const layout =
                            drawing.getAutomaticCompositionLayout?.();
                        if (!layout) {
                            continue;
                        }
                        drawing.components.forEach(
                            (component: any, index: number) => {
                                const placement = layout.placements?.[index];
                                if (!placement) {
                                    return;
                                }
                                const [x, y] = component.transform
                                    ?.translation ?? [0, 0];
                                if (
                                    Math.abs(x - placement.translationX) >
                                        0.5 ||
                                    Math.abs(y - placement.translationY) > 0.5
                                ) {
                                    mismatches.push(
                                        `${name}/${drawing.id} component ${index} at (${x}, ${y}), recomposes to (${placement.translationX}, ${placement.translationY})`
                                    );
                                }
                            }
                        );
                        const width =
                            drawing.getAutomaticCompositionDerivedWidth?.(
                                layout
                            );
                        if (
                            typeof width === 'number' &&
                            Math.abs(drawing.width - width) > 0.5
                        ) {
                            mismatches.push(
                                `${name}/${drawing.id} width ${drawing.width}, recomposes to ${width}`
                            );
                        }
                    }
                }
                return { mismatches, compileReady: isCompileReady() };
            };
            const shapeBytes = (
                targetBytes: Uint8Array,
                targetOutlines: {
                    text: string;
                    location: Record<string, number>;
                }
            ) => {
                const targetBlob = hb.createBlob(new Uint8Array(targetBytes));
                const targetFace = hb.createFace(targetBlob, 0);
                const targetFont = hb.createFont(targetFace);
                targetFont.setVariations?.(targetOutlines.location);
                const buf = hb.createBuffer();
                buf.addText(targetOutlines.text);
                buf.guessSegmentProperties();
                hb.shape(targetFont, buf);
                const shaped = buf.json().map((g: any) => ({
                    path: String(targetFont.glyphToPath(g.g)),
                    advance: Math.round(Number(g.ax))
                }));
                buf.destroy();
                targetFont.destroy();
                targetFace.destroy();
                targetBlob.destroy();
                return shaped;
            };
            const shapeEditingBytesCached = (
                editingBytes: Uint8Array,
                targetOutlines: {
                    text: string;
                    location: Record<string, number>;
                },
                shapeFn?: () => Array<{ path: string; advance: number }>
            ): Array<{ path: string; advance: number }> => {
                const targetKey = JSON.stringify([
                    targetOutlines.text,
                    targetOutlines.location
                ]);
                const cached = w.__fuzzLastShapedEditing as
                    | {
                          bytesRef: Uint8Array;
                          outlinesKey: string;
                          outlines: Array<{ path: string; advance: number }>;
                      }
                    | undefined;
                if (
                    cached &&
                    cached.bytesRef === editingBytes &&
                    cached.outlinesKey === targetKey
                ) {
                    w.__fuzzLastShapedEditingFont = editingBytes;
                    return cached.outlines;
                }
                const outlines = shapeFn
                    ? shapeFn()
                    : shapeBytes(editingBytes, targetOutlines);
                w.__fuzzLastShapedEditing = {
                    bytesRef: editingBytes,
                    outlinesKey: targetKey,
                    outlines
                };
                w.__fuzzLastShapedEditingFont = editingBytes;
                return outlines;
            };
            const empty = {
                model: {
                    axes: [],
                    stations: [],
                    firstGroups: {},
                    secondGroups: {},
                    glyphs: [],
                    features: [],
                    languageSystems: '',
                    documents: null,
                    designer: null,
                    version: [0, 0] as [number, number],
                    vendor: null,
                    panose: null,
                    upm: null,
                    instances: []
                },
                binary: {
                    glyphNames: [],
                    outlines: {},
                    unicodes: [],
                    cmap: {},
                    gsubFeatures: [],
                    gsubScripts: [],
                    substitutions: {},
                    variationSamples: {},
                    marks: {},
                    kerning: {},
                    names: {},
                    tables: {}
                }
            };
            if (onlyTiles) {
                const tiles = await readOverviewTiles();
                return {
                    ...empty,
                    ...(tiles ? { tiles } : {}),
                    ...(checkStateMachines
                        ? {
                              stateMachineIssues:
                                  readStateMachineIssuesNow(checkStateMachines)
                          }
                        : {})
                };
            }
            if (onlySeedHash) {
                const documents =
                    w.fontManager?.buildWorkerSeedDocumentSet?.({
                        copyBytes: false
                    }) ?? null;
                const seedHash = hashDocumentSet(documents);
                return {
                    ...empty,
                    compiledOutlines: {
                        editing: null,
                        fresh: null,
                        freshHash: null,
                        seedHash
                    }
                };
            }
            const FRESH_COMPILE_LRU_MAX = 12;
            const getFreshCacheStore = (): {
                last: any;
                bySeedHash: Map<string, any>;
            } => {
                const existing = w[cacheKey];
                if (
                    existing &&
                    typeof existing === 'object' &&
                    existing.bySeedHash instanceof Map
                ) {
                    return existing;
                }
                const store = {
                    last:
                        existing && existing.bytes instanceof Uint8Array
                            ? existing
                            : null,
                    bySeedHash: new Map<string, any>()
                };
                if (store.last?.seedHash) {
                    store.bySeedHash.set(store.last.seedHash, store.last);
                }
                w[cacheKey] = store;
                return store;
            };
            const lookupFreshBySeedHash = (hash: string | null) => {
                if (!hash) {
                    return null;
                }
                const store = getFreshCacheStore();
                const hit = store.bySeedHash.get(hash);
                if (!hit) {
                    return null;
                }
                store.bySeedHash.delete(hash);
                store.bySeedHash.set(hash, hit);
                return hit;
            };
            const storeFreshEntry = (entry: any) => {
                const store = getFreshCacheStore();
                store.last = entry;
                if (typeof entry?.seedHash === 'string' && entry.seedHash) {
                    store.bySeedHash.delete(entry.seedHash);
                    store.bySeedHash.set(entry.seedHash, entry);
                    while (store.bySeedHash.size > FRESH_COMPILE_LRU_MAX) {
                        const oldestKey = store.bySeedHash.keys().next().value;
                        if (oldestKey === undefined) {
                            break;
                        }
                        store.bySeedHash.delete(oldestKey);
                    }
                }
            };
            const clearLastFreshEntry = () => {
                const store = getFreshCacheStore();
                store.last = null;
            };
            const compileReadyPromise = awaitCompileReadyIfNeeded();
            const compileFreshFromDocuments = async (
                documents: unknown,
                filename: string
            ): Promise<Uint8Array> => {
                // Boot the isolated worker before seeding so WASM startup
                // doesn't widen the window for a concurrent CT-186 reset.
                await w.fullFontCompilation.initialize?.();
                for (let attempt = 0; attempt < 6; attempt++) {
                    // `seedWorkerDocumentSet` transfers and detaches `bytes.buffer`
                    // via postMessage transferList; slice on every attempt so
                    // `_encodedDocCache` is never detached (FH-60).
                    const seedDocs = Array.isArray(documents)
                        ? documents.map(
                              (doc: {
                                  documentId: string;
                                  bytes: Uint8Array;
                              }) => ({
                                  documentId: doc.documentId,
                                  bytes: doc.bytes.slice()
                              })
                          )
                        : documents;
                    await w.fullFontCompilation.seedWorkerDocumentSet(seedDocs);
                    if (
                        w.fullFontCompilation.workerDocCacheState?.kind ===
                            'unseeded' &&
                        attempt < 5
                    ) {
                        // CW-230: Clean CT-186 reset superseded this seed;
                        // re-seed (never retry `'poisoned'`).
                        await new Promise((r) => setTimeout(r, 50));
                        continue;
                    }
                    w.fullFontCompilation.setCompileFeatureOverlay('');
                    try {
                        const compiled =
                            await w.fullFontCompilation.compileCached(
                                'user',
                                filename
                            );
                        return new Uint8Array(compiled.result);
                    } catch (error) {
                        if (
                            w.fullFontCompilation.workerDocCacheState?.kind ===
                                'unseeded' &&
                            attempt < 5
                        ) {
                            await new Promise((r) => setTimeout(r, 50));
                            continue;
                        }
                        throw error;
                    }
                }
                throw new Error(
                    'Fresh compile could not keep fullFontCompilation seeded across concurrent resets'
                );
            };
            const wasCompileReadyInitially = isCompileReady();
            let memoizedSeedDocuments: Array<{
                documentId: string;
                bytes: Uint8Array;
            }> | null = null;
            let memoizedSeedHash: string | null = null;
            let hasMemoizedSeed = false;
            const getOrComputeSeedDocsAndHash = (): {
                documents: Array<{
                    documentId: string;
                    bytes: Uint8Array;
                }> | null;
                seedHash: string | null;
            } => {
                if (hasMemoizedSeed) {
                    return {
                        documents: memoizedSeedDocuments,
                        seedHash: memoizedSeedHash
                    };
                }
                const docs =
                    w.fontManager?.buildWorkerSeedDocumentSet?.({
                        copyBytes: false
                    }) ?? null;
                memoizedSeedDocuments = docs;
                memoizedSeedHash = hashDocumentSet(docs);
                hasMemoizedSeed = true;
                return {
                    documents: memoizedSeedDocuments,
                    seedHash: memoizedSeedHash
                };
            };
            const seedHashForTilesPromise: Promise<string | null> | undefined =
                readTiles && !onlyTiles
                    ? compileReadyPromise.then(() => {
                          if (awaitCompileReady && !isCompileReady()) {
                              return null;
                          }
                          try {
                              return getOrComputeSeedDocsAndHash().seedHash;
                          } catch {
                              return null;
                          }
                      })
                    : undefined;
            const startTilesPromise = () =>
                compileReadyPromise.then(() =>
                    awaitCompileReady && !isCompileReady()
                        ? undefined
                        : readOverviewTiles(seedHashForTilesPromise)
                );
            const tilesPromise = awaitEditingOutlinesMatch
                ? null
                : startTilesPromise();
            if (skipBinary) {
                await compileReadyPromise;
                const composites = checkCompositesNow();
                if (
                    onlyComposites ||
                    (skipReadIfNotCompileReady &&
                        composites &&
                        !composites.compileReady)
                ) {
                    const tiles = await (tilesPromise ?? startTilesPromise());
                    return {
                        ...empty,
                        compiledOutlines: {
                            editing: null,
                            fresh: null,
                            freshHash: null,
                            seedHash: null
                        },
                        ...(composites ? { composites } : {}),
                        ...(tiles ? { tiles } : {}),
                        ...(checkStateMachines
                            ? {
                                  stateMachineIssues:
                                      readStateMachineIssuesNow(
                                          checkStateMachines
                                      )
                              }
                            : {})
                    };
                }
                const resolveEditingOutlines = async (
                    initialBytes: Uint8Array | null,
                    outlinesSpec: {
                        text: string;
                        location: Record<string, number>;
                    }
                ): Promise<Array<{ path: string; advance: number }> | null> => {
                    let latestBytes: Uint8Array | null = initialBytes;
                    let latestOutlines = latestBytes
                        ? shapeEditingBytesCached(latestBytes, outlinesSpec)
                        : null;
                    if (!awaitEditingOutlinesMatch) {
                        return latestOutlines;
                    }
                    const { expectedJson, timeoutMs } =
                        awaitEditingOutlinesMatch;
                    if (
                        latestOutlines &&
                        JSON.stringify(latestOutlines) === expectedJson
                    ) {
                        return latestOutlines;
                    }
                    await new Promise<void>((resolve) => {
                        let settled = false;
                        const finish = () => {
                            if (settled) return;
                            settled = true;
                            window.removeEventListener(
                                'editingFontCompiled',
                                check
                            );
                            clearInterval(pollTimer);
                            clearTimeout(timeoutTimer);
                            resolve();
                        };
                        const check = () => {
                            const currentBytes: Uint8Array | null =
                                w.fontManager?.editingFont ?? null;
                            if (!currentBytes || currentBytes === latestBytes) {
                                return;
                            }
                            latestBytes = currentBytes;
                            latestOutlines = shapeEditingBytesCached(
                                latestBytes,
                                outlinesSpec
                            );
                            if (
                                JSON.stringify(latestOutlines) === expectedJson
                            ) {
                                finish();
                            }
                        };
                        window.addEventListener('editingFontCompiled', check);
                        const pollTimer = setInterval(check, 25);
                        const timeoutTimer = setTimeout(
                            finish,
                            Math.max(50, timeoutMs)
                        );
                        check();
                    });
                    return latestOutlines;
                };
                const editingBytes: Uint8Array | null =
                    w.fontManager?.editingFont ?? null;
                if (
                    !hb ||
                    !readOutlines ||
                    (!editingBytes && !awaitEditingOutlinesMatch)
                ) {
                    w.__fuzzLastShapedEditingFont = null;
                    const tiles = await tilesPromise;
                    return {
                        ...empty,
                        error: 'not compiled',
                        compiledOutlines: {
                            editing: null,
                            fresh: null,
                            freshHash: null,
                            seedHash: null,
                            error: 'not compiled'
                        },
                        ...(composites ? { composites } : {}),
                        ...(tiles ? { tiles } : {}),
                        ...(checkStateMachines
                            ? {
                                  stateMachineIssues:
                                      readStateMachineIssuesNow(
                                          checkStateMachines
                                      )
                              }
                            : {})
                    };
                }
                if (
                    skipIfEditingFontUnchanged &&
                    !awaitEditingOutlinesMatch &&
                    w.__fuzzLastShapedEditingFont === editingBytes
                ) {
                    const tiles = await tilesPromise;
                    return {
                        ...empty,
                        compiledOutlines: {
                            editing: null,
                            fresh: null,
                            freshHash: null,
                            seedHash: null,
                            unchanged: true
                        },
                        ...(composites ? { composites } : {}),
                        ...(tiles ? { tiles } : {}),
                        ...(checkStateMachines
                            ? {
                                  stateMachineIssues:
                                      readStateMachineIssuesNow(
                                          checkStateMachines
                                      )
                              }
                            : {})
                    };
                }
                try {
                    if (skipFreshCompile && skipSeedHash) {
                        const editingOutlines = await resolveEditingOutlines(
                            editingBytes,
                            readOutlines
                        );
                        const tiles = await (tilesPromise ??
                            startTilesPromise());
                        if (!editingOutlines) {
                            w.__fuzzLastShapedEditingFont = null;
                            return {
                                ...empty,
                                error: 'not compiled',
                                compiledOutlines: {
                                    editing: null,
                                    fresh: null,
                                    freshHash: null,
                                    seedHash: null,
                                    error: 'not compiled'
                                },
                                ...(composites ? { composites } : {}),
                                ...(tiles ? { tiles } : {}),
                                ...(checkStateMachines
                                    ? {
                                          stateMachineIssues:
                                              readStateMachineIssuesNow(
                                                  checkStateMachines
                                              )
                                      }
                                    : {})
                            };
                        }
                        return {
                            ...empty,
                            pendingSyncCount: readPendingSyncCountNow(),
                            compiledOutlines: {
                                editing: editingOutlines,
                                fresh: null,
                                freshHash: null,
                                seedHash: null
                            },
                            ...(composites ? { composites } : {}),
                            ...(tiles ? { tiles } : {}),
                            ...(checkStateMachines
                                ? {
                                      stateMachineIssues:
                                          readStateMachineIssuesNow(
                                              checkStateMachines
                                          )
                                  }
                                : {})
                        };
                    }
                    if (skipFreshCompile) {
                        const editingOutlines = await resolveEditingOutlines(
                            editingBytes,
                            readOutlines
                        );
                        const { seedHash } = getOrComputeSeedDocsAndHash();
                        const tiles = await (tilesPromise ??
                            startTilesPromise());
                        if (!editingOutlines) {
                            w.__fuzzLastShapedEditingFont = null;
                            return {
                                ...empty,
                                error: 'not compiled',
                                compiledOutlines: {
                                    editing: null,
                                    fresh: null,
                                    freshHash: null,
                                    seedHash,
                                    error: 'not compiled'
                                },
                                ...(composites ? { composites } : {}),
                                ...(tiles ? { tiles } : {}),
                                ...(checkStateMachines
                                    ? {
                                          stateMachineIssues:
                                              readStateMachineIssuesNow(
                                                  checkStateMachines
                                              )
                                      }
                                    : {})
                            };
                        }
                        return {
                            ...empty,
                            pendingSyncCount: readPendingSyncCountNow(),
                            compiledOutlines: {
                                editing: editingOutlines,
                                fresh: null,
                                freshHash: null,
                                seedHash
                            },
                            ...(composites ? { composites } : {}),
                            ...(tiles ? { tiles } : {}),
                            ...(checkStateMachines
                                ? {
                                      stateMachineIssues:
                                          readStateMachineIssuesNow(
                                              checkStateMachines
                                          )
                                  }
                                : {})
                        };
                    }
                    if (!editingBytes) {
                        w.__fuzzLastShapedEditingFont = null;
                        const tiles = await (tilesPromise ??
                            startTilesPromise());
                        return {
                            ...empty,
                            error: 'not compiled',
                            compiledOutlines: {
                                editing: null,
                                fresh: null,
                                freshHash: null,
                                seedHash: null,
                                error: 'not compiled'
                            },
                            ...(composites ? { composites } : {}),
                            ...(tiles ? { tiles } : {}),
                            ...(checkStateMachines
                                ? {
                                      stateMachineIssues:
                                          readStateMachineIssuesNow(
                                              checkStateMachines
                                          )
                                  }
                                : {})
                        };
                    }
                    const { documents, seedHash } =
                        getOrComputeSeedDocsAndHash();
                    const freshOutlinesKey = JSON.stringify([
                        readOutlines.text,
                        readOutlines.location
                    ]);
                    const seedHit = lookupFreshBySeedHash(seedHash);
                    let freshBytes: Uint8Array;
                    let freshHash: string;
                    let freshOutlines: Array<{ path: string; advance: number }>;
                    let editingOutlines: Array<{
                        path: string;
                        advance: number;
                    }>;
                    if (seedHit?.bytes instanceof Uint8Array) {
                        freshBytes = seedHit.bytes;
                        freshHash =
                            typeof seedHit.hash === 'string'
                                ? seedHit.hash
                                : `fnv64:${fnvSlice(freshBytes)}`;
                        freshOutlines =
                            seedHit.freshOutlinesKey === freshOutlinesKey &&
                            Array.isArray(seedHit.freshOutlines)
                                ? seedHit.freshOutlines
                                : shapeBytes(freshBytes, readOutlines);
                        editingOutlines = shapeEditingBytesCached(
                            editingBytes,
                            readOutlines
                        );
                        storeFreshEntry({
                            ...seedHit,
                            seedHash,
                            bytes: freshBytes,
                            hash: freshHash,
                            freshOutlinesKey,
                            freshOutlines
                        });
                    } else {
                        const freshCompilePromise = compileFreshFromDocuments(
                            documents,
                            'fuzz-fresh.ttf'
                        );
                        editingOutlines = shapeEditingBytesCached(
                            editingBytes,
                            readOutlines
                        );
                        freshBytes = await freshCompilePromise;
                        freshHash = `fnv64:${fnvSlice(freshBytes)}`;
                        freshOutlines = shapeBytes(freshBytes, readOutlines);
                        storeFreshEntry({
                            seedHash,
                            bytes: freshBytes,
                            hash: freshHash,
                            freshOutlinesKey,
                            freshOutlines
                        });
                    }
                    w.__fuzzLastShapedEditingFont = editingBytes;
                    const tiles = await tilesPromise;
                    return {
                        ...empty,
                        compiledOutlines: {
                            editing: editingOutlines,
                            fresh: freshOutlines,
                            freshHash,
                            seedHash
                        },
                        ...(composites ? { composites } : {}),
                        ...(tiles ? { tiles } : {}),
                        ...(checkStateMachines
                            ? {
                                  stateMachineIssues:
                                      readStateMachineIssuesNow(
                                          checkStateMachines
                                      )
                              }
                            : {})
                    };
                } catch (error) {
                    clearLastFreshEntry();
                    const errMsg =
                        error instanceof Error ? error.message : String(error);
                    const tiles = await tilesPromise;
                    return {
                        ...empty,
                        error: errMsg,
                        compiledOutlines: {
                            editing: null,
                            fresh: null,
                            freshHash: null,
                            seedHash: null,
                            error: errMsg
                        },
                        ...(composites ? { composites } : {}),
                        ...(tiles ? { tiles } : {}),
                        ...(checkStateMachines
                            ? {
                                  stateMachineIssues:
                                      readStateMachineIssuesNow(
                                          checkStateMachines
                                      )
                              }
                            : {})
                    };
                }
            }
            let bytes: Uint8Array | null = null;
            let binaryHash: string | undefined;
            let binaryHashPromise: Promise<string | undefined> | null = null;
            let seedHash: string | null = null;
            let compileError: string | null = null;
            let reusedBinaryFromSeedCache: any = null;
            let reusedFreshOutlines: Array<{
                path: string;
                advance: number;
            }> | null = null;
            const outlinesKey = readOutlines
                ? JSON.stringify([readOutlines.text, readOutlines.location])
                : null;
            const cacheStore = getFreshCacheStore();
            const cachedFresh =
                reuseFreshCompile && !readOutlines ? cacheStore.last : null;
            let matchedSeedCacheEntry: any = null;
            if (cachedFresh?.bytes instanceof Uint8Array) {
                bytes = cachedFresh.bytes;
                if (typeof cachedFresh.hash === 'string') {
                    binaryHash = cachedFresh.hash;
                }
                if (typeof cachedFresh.seedHash === 'string') {
                    seedHash = cachedFresh.seedHash;
                }
                if (cachedFresh.binary) {
                    reusedBinaryFromSeedCache = cachedFresh.binary;
                }
                matchedSeedCacheEntry = cachedFresh;
            }
            let seedDocumentsRef: Array<{
                documentId: string;
                bytes: Uint8Array;
            }> | null = null;
            const compileBytesPromise = (async () => {
                if (!matchedSeedCacheEntry) {
                    try {
                        const { documents, seedHash: computedSeedHash } =
                            getOrComputeSeedDocsAndHash();
                        seedDocumentsRef = documents;
                        seedHash = computedSeedHash;
                        const seedHit = lookupFreshBySeedHash(seedHash);
                        if (seedHit?.bytes instanceof Uint8Array) {
                            bytes = seedHit.bytes;
                            if (typeof seedHit.hash === 'string') {
                                binaryHash = seedHit.hash;
                            }
                            if (seedHit.binary) {
                                reusedBinaryFromSeedCache = seedHit.binary;
                            }
                            if (
                                outlinesKey &&
                                seedHit.freshOutlinesKey === outlinesKey &&
                                Array.isArray(seedHit.freshOutlines)
                            ) {
                                reusedFreshOutlines = seedHit.freshOutlines;
                            }
                            cacheStore.last = seedHit;
                            matchedSeedCacheEntry = seedHit;
                        } else {
                            bytes = await compileFreshFromDocuments(
                                documents,
                                readOutlines
                                    ? 'fuzz-fresh.ttf'
                                    : 'fuzz-binary-check.ttf'
                            );
                        }
                    } catch (error) {
                        if (readOutlines) {
                            clearLastFreshEntry();
                        }
                        compileError =
                            error instanceof Error
                                ? error.message
                                : String(error);
                    }
                }
                if (bytes && !binaryHash) {
                    binaryHash = `fnv64:${fnvSlice(bytes)}`;
                }
            })();
            const plain = (value: unknown): any => {
                if (value === undefined || value === null) {
                    return value;
                }
                const valueType = typeof value;
                if (valueType === 'number') {
                    return Number.isFinite(value) ? value : null;
                }
                if (valueType !== 'object') {
                    return value;
                }
                if (
                    typeof (value as { toJSON?: unknown }).toJSON === 'function'
                ) {
                    return plain((value as { toJSON: () => unknown }).toJSON());
                }
                if (Array.isArray(value)) {
                    const len = value.length;
                    const out = new Array(len);
                    for (let i = 0; i < len; i += 1) {
                        const item = value[i];
                        out[i] = item === undefined ? null : plain(item);
                    }
                    return out;
                }
                const out: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(
                    value as Record<string, unknown>
                )) {
                    if (v !== undefined) {
                        out[k] = plain(v);
                    }
                }
                return out;
            };
            const key = (location: Record<string, number>) =>
                Object.keys(location)
                    .sort()
                    .map((axis) => `${axis}=${location[axis]}`)
                    .join(',');

            if (!hb || !font) {
                await compileBytesPromise;
                await compileReadyPromise;
                const composites = checkCompositesNow();
                const tiles = await tilesPromise;
                return {
                    ...empty,
                    error: compileError ?? 'no compiled font or model',
                    ...(readOutlines
                        ? {
                              compiledOutlines: {
                                  editing: null,
                                  fresh: null,
                                  freshHash: null,
                                  seedHash,
                                  error: compileError ?? 'not compiled'
                              }
                          }
                        : {}),
                    ...(composites ? { composites } : {}),
                    ...(tiles ? { tiles } : {}),
                    ...(checkStateMachines
                        ? {
                              stateMachineIssues:
                                  readStateMachineIssuesNow(checkStateMachines)
                          }
                        : {})
                };
            }

            // ── Model ────────────────────────────────────────────────────
            const axes = (font.axes ?? []).map((axis: any) => ({
                tag: String(axis.tag),
                min: Number(axis.min),
                default: Number(axis.default),
                max: Number(axis.max),
                hidden: Boolean(axis.hidden),
                map:
                    Array.isArray(axis.map) && axis.map.length > 0
                        ? axis.map.map((pair: any) => [
                              Number(pair[0]),
                              Number(pair[1])
                          ])
                        : null
            }));
            const full = (location: Record<string, number> | undefined) => {
                const result: Record<string, number> = {};
                for (const axis of axes) {
                    result[axis.tag] = Number(
                        location?.[axis.tag] ?? axis.default
                    );
                }
                return result;
            };
            const stations = (font.stations ?? []).map((station: any) => {
                const kerningRtl = plain(station.kerning_rtl) ?? {};
                return {
                    id: String(station.id),
                    location: full(plain(station.location)),
                    metrics: plain(station.metrics) ?? {},
                    // babelfont merges RTL pairs into the same set, RTL winning.
                    kerning: {
                        ...(plain(station.kerning) ?? {}),
                        ...kerningRtl
                    },
                    rtlPairs: Object.keys(kerningRtl)
                };
            });
            const mul2x2 = (
                m1: [number, number, number, number],
                m2: [number, number, number, number]
            ): [number, number, number, number] => [
                m1[0] * m2[0] + m1[2] * m2[1],
                m1[1] * m2[0] + m1[3] * m2[1],
                m1[0] * m2[2] + m1[2] * m2[3],
                m1[1] * m2[2] + m1[3] * m2[3]
            ];
            const linear2x2 = (
                transformRaw: unknown
            ): [number, number, number, number] => {
                if (!transformRaw || typeof transformRaw !== 'object') {
                    return [1, 0, 0, 1];
                }
                if (Array.isArray(transformRaw) && transformRaw.length >= 4) {
                    const a = Number(transformRaw[0]);
                    const b = Number(transformRaw[1]);
                    const c = Number(transformRaw[2]);
                    const d = Number(transformRaw[3]);
                    return [a, b, c, d].every(Number.isFinite)
                        ? [a, b, c, d]
                        : [1, 0, 0, 1];
                }
                const rec = transformRaw as Record<string, unknown>;
                if (Array.isArray(rec.coeffs) && rec.coeffs.length >= 4) {
                    return linear2x2(rec.coeffs);
                }
                if ('a' in rec && 'b' in rec && 'c' in rec && 'd' in rec) {
                    const a = Number(rec.a);
                    const b = Number(rec.b);
                    const c = Number(rec.c);
                    const d = Number(rec.d);
                    return [a, b, c, d].every(Number.isFinite)
                        ? [a, b, c, d]
                        : [1, 0, 0, 1];
                }
                if ('xx' in rec && 'yx' in rec && 'xy' in rec && 'yy' in rec) {
                    const a = Number(rec.xx);
                    const b = Number(rec.yx);
                    const c = Number(rec.xy);
                    const d = Number(rec.yy);
                    return [a, b, c, d].every(Number.isFinite)
                        ? [a, b, c, d]
                        : [1, 0, 0, 1];
                }
                const scale = Array.isArray(rec.scale) ? rec.scale : [1, 1];
                const skew = Array.isArray(rec.skew) ? rec.skew : [0, 0];
                const sx = Number.isFinite(Number(scale[0]))
                    ? Number(scale[0])
                    : 1;
                const sy = Number.isFinite(Number(scale[1]))
                    ? Number(scale[1])
                    : 1;
                const rot = Number.isFinite(Number(rec.rotation))
                    ? Number(rec.rotation)
                    : 0;
                const skx = Number.isFinite(Number(skew[0]))
                    ? Number(skew[0])
                    : 0;
                const sky = Number.isFinite(Number(skew[1]))
                    ? Number(skew[1])
                    : 0;
                const cos = Math.cos(rot);
                const sin = Math.sin(rot);
                const R: [number, number, number, number] = [
                    cos,
                    sin,
                    -sin,
                    cos
                ];
                const S: [number, number, number, number] = [sx, 0, 0, sy];
                const K: [number, number, number, number] = [
                    1,
                    Math.tan(sky),
                    Math.tan(skx),
                    1
                ];
                const out =
                    rec.order === 'Glyphs'
                        ? mul2x2(mul2x2(K, R), S)
                        : mul2x2(mul2x2(R, S), K);
                return out.every(Number.isFinite) ? out : [1, 0, 0, 1];
            };
            const transformDet = (transformRaw: unknown): number => {
                const [a, b, c, d] = linear2x2(transformRaw);
                const det = a * d - b * c;
                return Number.isFinite(det) ? det : 1;
            };
            const willDecomposeComponents = (
                drawingsList: Array<{ drawing: any }>,
                hasDirect: boolean,
                hasComps: boolean
            ): boolean => {
                if (!hasComps) {
                    return false;
                }
                if (hasDirect) {
                    return true;
                }
                if (drawingsList.length <= 1) {
                    return false;
                }
                let baselineSig: string | null = null;
                for (const entry of drawingsList) {
                    const comps: any[] = entry.drawing?.components ?? [];
                    const sig = comps
                        .map((comp) => {
                            const ref = String(comp?.reference ?? '');
                            const [a, b, c, d] = linear2x2(
                                plain(comp?.transform)
                            );
                            return `${ref}:${Math.round(a * 1e5)},${Math.round(b * 1e5)},${Math.round(c * 1e5)},${Math.round(d * 1e5)}`;
                        })
                        .join('|');
                    if (baselineSig === null) {
                        baselineSig = sig;
                    } else if (sig !== baselineSig) {
                        return true;
                    }
                }
                return false;
            };
            const drawingFacts = (
                drawing: any,
                location: any,
                decomposeComponents = false
            ) => {
                let paths: any[] | null = null;
                const hasStrokeOrPenPath = (p: any): boolean => {
                    const fs = p?.format_specific;
                    if (!fs || typeof fs !== 'object') return false;
                    const attr = fs['com.schriftgestalt.Glyphs.attr'];
                    return Boolean(
                        fs['com.counterpunch.pen'] ||
                        attr?.['com.counterpunch.pen'] ||
                        (attr && Number(attr.strokeWidth) > 0)
                    );
                };
                const compAffine6 = (
                    transformRaw: unknown
                ): [number, number, number, number, number, number] => {
                    const [a, b, c, d] = linear2x2(transformRaw);
                    let tx = 0;
                    let ty = 0;
                    if (
                        Array.isArray(transformRaw) &&
                        transformRaw.length >= 6
                    ) {
                        tx = Number(transformRaw[4]) || 0;
                        ty = Number(transformRaw[5]) || 0;
                    } else if (
                        transformRaw &&
                        typeof transformRaw === 'object' &&
                        Array.isArray((transformRaw as any).translation)
                    ) {
                        tx = Number((transformRaw as any).translation[0]) || 0;
                        ty = Number((transformRaw as any).translation[1]) || 0;
                    }
                    return [a, b, c, d, tx, ty];
                };
                const resolveCompDrawingForStroke = (
                    parentDrawing: any,
                    refName: string
                ): any => {
                    const refGlyph = font.findGlyph?.(refName);
                    if (!refGlyph) return null;
                    const stationId =
                        parentDrawing?.station?.master ??
                        parentDrawing?.master?.master ??
                        null;
                    if (stationId) {
                        const byStation =
                            refGlyph.findDrawingByStationId?.(stationId);
                        if (byStation) return byStation;
                    }
                    if (parentDrawing?.id) {
                        const byId = refGlyph.findDrawingById?.(
                            parentDrawing.id
                        );
                        if (byId) return byId;
                    }
                    return refGlyph.drawings?.[0] ?? null;
                };
                const shiftPathNodesX = (
                    pathsList: any[],
                    dx: number
                ): any[] => {
                    if (!dx || !Number.isFinite(dx)) return pathsList;
                    return pathsList.map((p: any) =>
                        p && Array.isArray(p.nodes)
                            ? {
                                  ...p,
                                  nodes: p.nodes.map((node: any) =>
                                      node && typeof node.x === 'number'
                                          ? { ...node, x: node.x + dx }
                                          : node
                                  )
                              }
                            : p
                    );
                };
                const getCompPathsForModel = (
                    comp: any,
                    markNegativeDet: boolean
                ): any[] => {
                    const rawTransform = plain(comp?.transform);
                    const det = transformDet(rawTransform);
                    const refDrawing = resolveCompDrawingForStroke(
                        drawing,
                        String(comp?.reference ?? '')
                    );
                    const refOffset =
                        typeof refDrawing?.offset === 'number' &&
                        Number.isFinite(refDrawing.offset)
                            ? refDrawing.offset
                            : 0;
                    const refDirectPaths: any[] = refDrawing
                        ? shiftPathNodesX(
                              plain(refDrawing.paths ?? []),
                              refOffset
                          )
                        : [];
                    if (
                        refDrawing &&
                        (refDrawing.components ?? []).length === 0 &&
                        refDirectPaths.some(hasStrokeOrPenPath)
                    ) {
                        const affine = compAffine6(rawTransform);
                        return refDirectPaths.map((refPath) => ({
                            ...refPath,
                            componentTransform: affine,
                            ...(markNegativeDet && det < 0
                                ? { decomposedNegativeDet: true }
                                : {})
                        }));
                    }
                    const compPaths: any[] = plain(
                        comp?.getTransformedPaths?.() ?? []
                    );
                    if (markNegativeDet && det < 0) {
                        for (const compPath of compPaths) {
                            if (compPath && typeof compPath === 'object') {
                                compPath.decomposedNegativeDet = true;
                            }
                        }
                    }
                    return compPaths;
                };
                try {
                    const components: any[] = drawing.components ?? [];
                    if (components.length > 0) {
                        // In mixed glyphs, `fontir` decomposes components and
                        // reverses contours whenever `xform.determinant() < 0`
                        // (`fontir/src/glyph.rs`) before `fontbe` flips CCW→CW.
                        // FH-81f: Also defer component affine transforms on
                        // stroked/Pen component paths until after Node stroke
                        // expansion (matching Rust ExpandStrokes -> Decompose).
                        const drawingOffset =
                            typeof drawing?.offset === 'number' &&
                            Number.isFinite(drawing.offset)
                                ? drawing.offset
                                : 0;
                        const directPaths: any[] = shiftPathNodesX(
                            plain(drawing.paths ?? []),
                            drawingOffset
                        );
                        const combined: any[] = [...directPaths];
                        for (const comp of components) {
                            combined.push(
                                ...getCompPathsForModel(
                                    comp,
                                    decomposeComponents
                                )
                            );
                        }
                        paths = combined;
                    } else {
                        paths = plain(drawing.getAllPaths?.() ?? []);
                    }
                    // FH-11: Match compile-time automatic left sidebearing
                    // offset baking (`compile.rs:bake_automatic_sidebearing_offsets_in_font`
                    // & `Drawing.toCompileJSON()`), including nested composites
                    // (e.g. `adieresis.ss01` referencing `adieresis` with `==+15`).
                    const ownAutoLeftDelta = (target: any): number => {
                        if (!target?.isAutomaticAlignedDrawing?.()) return 0;
                        const d = Number(
                            target.getAutomaticSidebearingAdjustment?.(
                                'left'
                            ) ?? 0
                        );
                        return Number.isFinite(d) ? d : 0;
                    };
                    const resolveCompDrawing = (
                        parentDrawing: any,
                        refName: string
                    ): any => {
                        const refGlyph = font.findGlyph?.(refName);
                        if (!refGlyph) return null;
                        const stationId =
                            parentDrawing?.station?.master ??
                            parentDrawing?.master?.master ??
                            null;
                        if (stationId) {
                            const byStation =
                                refGlyph.findDrawingByStationId?.(stationId);
                            if (byStation) return byStation;
                        }
                        if (parentDrawing?.id) {
                            const byId = refGlyph.findDrawingById?.(
                                parentDrawing.id
                            );
                            if (byId) return byId;
                        }
                        return refGlyph.drawings?.[0] ?? null;
                    };
                    const collectDeltaShift = (
                        target: any,
                        visited: Set<string>
                    ): number => {
                        let total = ownAutoLeftDelta(target);
                        for (const comp of target?.components ?? []) {
                            const ref = String(comp?.reference ?? '');
                            if (!ref || visited.has(ref)) continue;
                            const child = resolveCompDrawing(target, ref);
                            if (!child) continue;
                            visited.add(ref);
                            total += collectDeltaShift(child, visited);
                            visited.delete(ref);
                        }
                        return total;
                    };
                    const hasNestedAutoDelta =
                        components.length > 0 &&
                        collectDeltaShift(drawing, new Set()) !== 0;
                    if (Array.isArray(paths) && hasNestedAutoDelta) {
                        const shiftPaths = (
                            list: any[],
                            dx: number,
                            dy: number
                        ) => {
                            if (dx === 0 && dy === 0) return;
                            for (const p of list) {
                                if (Array.isArray(p?.componentTransform)) {
                                    p.componentTransform = [
                                        p.componentTransform[0],
                                        p.componentTransform[1],
                                        p.componentTransform[2],
                                        p.componentTransform[3],
                                        p.componentTransform[4] + dx,
                                        p.componentTransform[5] + dy
                                    ];
                                    continue;
                                }
                                if (!Array.isArray(p?.nodes)) continue;
                                for (const node of p.nodes) {
                                    if (node && typeof node.x === 'number') {
                                        node.x += dx;
                                        node.y += dy;
                                    }
                                }
                            }
                        };
                        const drawingOffset =
                            typeof drawing?.offset === 'number' &&
                            Number.isFinite(drawing.offset)
                                ? drawing.offset
                                : 0;
                        const directPaths: any[] = shiftPathNodesX(
                            plain(drawing.paths ?? []),
                            drawingOffset
                        );
                        const rebuilt: any[] = [...directPaths];
                        const ownDelta = ownAutoLeftDelta(drawing);
                        for (const comp of components) {
                            const compPaths: any[] = getCompPathsForModel(
                                comp,
                                decomposeComponents
                            );
                            const ref = String(comp?.reference ?? '');
                            const child = ref
                                ? resolveCompDrawing(drawing, ref)
                                : null;
                            const childDelta = child
                                ? collectDeltaShift(child, new Set([ref]))
                                : 0;
                            if (childDelta !== 0) {
                                const [a, b] = linear2x2(
                                    plain(comp?.transform)
                                );
                                shiftPaths(
                                    compPaths,
                                    childDelta * a,
                                    childDelta * b
                                );
                            }
                            if (ownDelta !== 0) {
                                shiftPaths(compPaths, ownDelta, 0);
                            }
                            rebuilt.push(...compPaths);
                        }
                        paths = rebuilt;
                    }
                } catch {
                    paths = null;
                }
                return {
                    location: full(plain(location)),
                    width: Number(drawing.width ?? 0),
                    paths,
                    anchors: (drawing.anchors ?? []).map((anchor: any) => ({
                        name: String(anchor.name),
                        x: Number(anchor.x),
                        y: Number(anchor.y)
                    }))
                };
            };
            const stationById = new Map(
                stations.map((station: any) => [station.id, station])
            );
            const categoryName = (category: unknown) =>
                typeof category === 'string'
                    ? category
                    : category && typeof category === 'object'
                      ? `Custom:${(category as any).Custom ?? ''}`
                      : 'Unknown';
            // FS-21 / FS-26: Composite-aware ModelGlyphFacts cache (LRU 64)
            // + w.__fuzzCompositeDepsCache folding transitive component target
            // shard hashes into effectiveGlyphCacheKey.
            const MODEL_GLYPH_CACHE_MAX = 256;
            const modelGlyphCache: Map<string, any> =
                w.__fuzzModelGlyphCache instanceof Map
                    ? w.__fuzzModelGlyphCache
                    : (w.__fuzzModelGlyphCache = new Map());
            const compositeDepsCache: Map<string, string[]> =
                w.__fuzzCompositeDepsCache instanceof Map
                    ? w.__fuzzCompositeDepsCache
                    : (w.__fuzzCompositeDepsCache = new Map());
            const shardHashByDocId = new Map<string, string>();
            const modelDocs =
                seedDocumentsRef ??
                getOrComputeSeedDocsAndHash().documents ??
                null;
            if (Array.isArray(modelDocs)) {
                const shardCache: WeakMap<Uint8Array, string> =
                    (w.__fuzzShardHashCache ??= new WeakMap<
                        Uint8Array,
                        string
                    >());
                for (const doc of modelDocs) {
                    let digest = shardCache.get(doc.bytes);
                    if (digest === undefined) {
                        digest = fnvSlice(doc.bytes);
                        shardCache.set(doc.bytes, digest);
                    }
                    shardHashByDocId.set(doc.documentId, digest);
                }
            }
            // FS-44: Key ModelGlyphFacts on axes+stations topology signature
            // instead of fontCoreHash so font-core kerning/feature/info edits
            // don't invalidate cached per-glyph model facts.
            const axesStationsSig = JSON.stringify({
                axes: (font.axes ?? []).map((a: any) => ({
                    tag: a.tag,
                    min: a.min,
                    default: a.default,
                    max: a.max,
                    map: a.map ?? null
                })),
                stations: (font.stations ?? []).map((s: any) => ({
                    id: s.id,
                    location: s.location ?? null
                }))
            });
            const glyphModelByName = new Map<string, any>();
            for (const g of font.glyphs ?? []) {
                glyphModelByName.set(String(g.name), g);
            }
            const getDirectComponentRefs = (
                g: any,
                gShardHash: string | null
            ): string[] => {
                const depKey = gShardHash ? `${g.name}\0${gShardHash}` : null;
                if (depKey && compositeDepsCache.has(depKey)) {
                    return compositeDepsCache.get(depKey)!;
                }
                const refs = new Set<string>();
                for (const drawing of g.drawings ?? []) {
                    if (drawing.is_background) continue;
                    for (const comp of drawing.components ?? []) {
                        if (comp?.reference) refs.add(String(comp.reference));
                    }
                }
                const rawLayers: any[] = Array.isArray(g.data?.layers)
                    ? g.data.layers
                    : [];
                for (const layer of rawLayers) {
                    if (layer?.is_background) continue;
                    for (const shape of layer?.shapes ?? []) {
                        if (shape?.reference) refs.add(String(shape.reference));
                    }
                }
                for (const variation of g.featureVariations ?? []) {
                    for (const station of stations) {
                        const vd = variation.findDrawingByStationId?.(
                            station.id
                        );
                        for (const comp of vd?.components ?? []) {
                            if (comp?.reference) {
                                refs.add(String(comp.reference));
                            }
                        }
                    }
                }
                const sortedRefs = Array.from(refs).sort();
                if (depKey) {
                    if (compositeDepsCache.size >= 256) {
                        const oldest = compositeDepsCache.keys().next().value;
                        if (oldest !== undefined) {
                            compositeDepsCache.delete(oldest);
                        }
                    }
                    compositeDepsCache.set(depKey, sortedRefs);
                }
                return sortedRefs;
            };
            const resolveTransitiveComponentDepsHash = (
                rootGlyph: any,
                rootShardHash: string
            ): string | null => {
                const initialRefs = getDirectComponentRefs(
                    rootGlyph,
                    rootShardHash
                );
                if (initialRefs.length === 0) return '';
                const visited = new Set<string>([String(rootGlyph.name)]);
                const queue = [...initialRefs];
                const depEntries: string[] = [];
                while (queue.length > 0) {
                    const refName = queue.shift()!;
                    if (visited.has(refName)) continue;
                    visited.add(refName);
                    const refDocId =
                        w.patchSyncEngine?.glyphDocumentIdForName?.(refName) ??
                        null;
                    const refShardHash = refDocId
                        ? (shardHashByDocId.get(refDocId) ?? null)
                        : null;
                    const refGlyph = glyphModelByName.get(refName);
                    if (!refGlyph) {
                        depEntries.push(`${refName}:missing`);
                        continue;
                    }
                    if (!refShardHash) return null;
                    depEntries.push(
                        `${refName}:${refShardHash}:${refGlyph.exported !== false}`
                    );
                    for (const nextRef of getDirectComponentRefs(
                        refGlyph,
                        refShardHash
                    )) {
                        if (!visited.has(nextRef)) queue.push(nextRef);
                    }
                }
                depEntries.sort();
                return fnvString(depEntries.join('\0'));
            };
            const glyphs = (font.glyphs ?? [])
                .filter((glyph: any) => glyph.exported !== false)
                .map((glyph: any) => {
                    const category = categoryName(plain(glyph.category));
                    const glyphDocId =
                        w.patchSyncEngine?.glyphDocumentIdForName?.(
                            glyph.name
                        ) ?? null;
                    const glyphShardHash = glyphDocId
                        ? (shardHashByDocId.get(glyphDocId) ?? null)
                        : null;
                    const depsHash =
                        axesStationsSig && glyphShardHash
                            ? resolveTransitiveComponentDepsHash(
                                  glyph,
                                  glyphShardHash
                              )
                            : null;
                    const effectiveGlyphCacheKey =
                        axesStationsSig && glyphShardHash && depsHash !== null
                            ? `${axesStationsSig}\0${glyphShardHash}\0${glyph.exported !== false}\0${category}\0${glyph.production_name ?? ''}\0${(glyph.codepoints ?? []).join(',')}${depsHash ? `\0deps:${depsHash}` : ''}`
                            : null;
                    if (
                        effectiveGlyphCacheKey &&
                        modelGlyphCache.has(effectiveGlyphCacheKey)
                    ) {
                        const cachedGlyph = modelGlyphCache.get(
                            effectiveGlyphCacheKey
                        );
                        modelGlyphCache.delete(effectiveGlyphCacheKey);
                        modelGlyphCache.set(
                            effectiveGlyphCacheKey,
                            cachedGlyph
                        );
                        return cachedGlyph;
                    }
                    const stationDrawings: Record<string, any> = {};
                    const free: any[] = [];
                    let hasComponents = false;
                    let hasDirectPaths = false;
                    const activeStationDrawings: Array<{
                        master: string;
                        drawing: any;
                        location: any;
                    }> = [];
                    for (const drawing of glyph.drawings ?? []) {
                        if (drawing.is_background) {
                            continue;
                        }
                        if (drawing.isVariationDrawing?.()) {
                            continue;
                        }
                        const station = drawing.station;
                        if ((drawing.components ?? []).length) {
                            hasComponents = true;
                        }
                        if ((drawing.paths ?? []).length) {
                            hasDirectPaths = true;
                        }
                        if (station?.type === 'DefaultForMaster') {
                            const at = stationById.get(station.master) as any;
                            if (at) {
                                activeStationDrawings.push({
                                    master: station.master,
                                    drawing,
                                    location: at.location
                                });
                            }
                        }
                    }
                    const willDecomposeInFontir = willDecomposeComponents(
                        activeStationDrawings,
                        hasDirectPaths,
                        hasComponents
                    );
                    for (const entry of activeStationDrawings) {
                        const facts = drawingFacts(
                            entry.drawing,
                            entry.location,
                            willDecomposeInFontir
                        );
                        if (effectiveGlyphCacheKey && facts.paths) {
                            (facts as any).pathsKey =
                                `${effectiveGlyphCacheKey}\0st:${entry.master}`;
                        }
                        stationDrawings[entry.master] = facts;
                    }
                    // Free drawings from the stored layers: glyph.drawings lists
                    // only those tied to a station, not free-floating ones.
                    const layers: any[] = Array.isArray(glyph.data?.layers)
                        ? glyph.data.layers
                        : (glyph.toJSON?.()?.layers ?? []);
                    for (const layer of layers) {
                        const type = layer?.master?.type;
                        const located =
                            layer?.location &&
                            Object.keys(layer.location).length;
                        if (
                            layer?.is_background ||
                            layer?.format_specific?.[
                                'com.schriftgestalt.Glyphs.attr'
                            ]?.axisRules ||
                            !(
                                type === 'FreeFloating' ||
                                (type === 'AssociatedWithMaster' && located)
                            )
                        ) {
                            continue;
                        }
                        const shapes: any[] = layer.shapes ?? [];
                        const freeHasComp = shapes.some(
                            (shape) => shape?.reference
                        );
                        if (freeHasComp) {
                            hasComponents = true;
                        }
                        const freeOffset =
                            typeof layer.offset === 'number' &&
                            Number.isFinite(layer.offset)
                                ? layer.offset
                                : 0;
                        free.push({
                            location: full(layer.location),
                            width: Number(layer.width ?? 0),
                            paths: freeHasComp
                                ? null
                                : shapes.map((shape) => ({
                                      nodes: plain(shape.nodes ?? []).map(
                                          (node: any) =>
                                              freeOffset !== 0 &&
                                              node &&
                                              typeof node.x === 'number'
                                                  ? {
                                                        ...node,
                                                        x: node.x + freeOffset
                                                    }
                                                  : node
                                      ),
                                      closed: shape.closed
                                  })),
                            ...(glyphShardHash && !freeHasComp
                                ? {
                                      pathsKey: `${glyphShardHash}\0free:${free.length}`
                                  }
                                : {}),
                            anchors: (layer.anchors ?? []).map(
                                (anchor: any) => ({
                                    name: String(anchor.name),
                                    x: Number(anchor.x) + freeOffset,
                                    y: Number(anchor.y)
                                })
                            )
                        });
                    }
                    const variations = (glyph.featureVariations ?? [])
                        .map((variation: any, varIdx: number) => {
                            const byStation: Record<string, any> = {};
                            const varDrawings: Array<{
                                id: string;
                                drawing: any;
                                location: any;
                            }> = [];
                            let varHasPaths = false;
                            let varHasComponents = false;
                            for (const station of stations) {
                                const drawing =
                                    variation.findDrawingByStationId(
                                        station.id
                                    );
                                if (drawing) {
                                    if ((drawing.paths ?? []).length) {
                                        varHasPaths = true;
                                    }
                                    if ((drawing.components ?? []).length) {
                                        varHasComponents = true;
                                    }
                                    varDrawings.push({
                                        id: station.id,
                                        drawing,
                                        location: station.location
                                    });
                                }
                            }
                            if (varHasComponents) {
                                hasComponents = true;
                            }
                            const varWillDecompose = willDecomposeComponents(
                                varDrawings,
                                varHasPaths,
                                varHasComponents
                            );
                            for (const entry of varDrawings) {
                                const vFacts = drawingFacts(
                                    entry.drawing,
                                    entry.location,
                                    varWillDecompose
                                );
                                if (effectiveGlyphCacheKey && vFacts.paths) {
                                    (vFacts as any).pathsKey =
                                        `${effectiveGlyphCacheKey}\0var:${varIdx}:${entry.id}`;
                                }
                                byStation[entry.id] = vFacts;
                            }
                            // Match Rust `sanitize_dangling_axis_references`
                            // (CW-256): ignore positional `axisRules` slots
                            // beyond live `axes.length` (e.g. after concurrent
                            // offline edit vs remote axis removal).
                            const liveRules = (variation.axisRules ?? [])
                                .slice(0, axes.length)
                                .map((rule: any, index: number) => ({
                                    axis: axes[index]?.tag ?? '',
                                    ...(rule?.min !== undefined
                                        ? { min: Number(rule.min) }
                                        : {}),
                                    ...(rule?.max !== undefined
                                        ? { max: Number(rule.max) }
                                        : {})
                                }));
                            while (
                                liveRules.length > 0 &&
                                liveRules[liveRules.length - 1].min ===
                                    undefined &&
                                liveRules[liveRules.length - 1].max ===
                                    undefined
                            ) {
                                liveRules.pop();
                            }
                            return {
                                rules: liveRules,
                                stations: byStation
                            };
                        })
                        .filter((v: any) => v.rules.length > 0);
                    const glyphFacts = {
                        name: String(glyph.name),
                        productionName: glyph.production_name ?? null,
                        category,
                        ...(effectiveGlyphCacheKey
                            ? { cacheKey: effectiveGlyphCacheKey }
                            : {}),
                        nonspacing:
                            category === 'Mark' &&
                            (typeof glyph.format_specific?.subcategory ===
                            'string'
                                ? glyph.format_specific.subcategory ===
                                  'Nonspacing'
                                : [...(glyph.codepoints ?? [])].some(
                                      (codepoint: unknown) =>
                                          /\p{Mn}/u.test(
                                              String.fromCodePoint(
                                                  Number(codepoint)
                                              )
                                          )
                                  )),
                        codepoints: [...(glyph.codepoints ?? [])].map(Number),
                        hasComponents,
                        stations: stationDrawings,
                        free,
                        variations
                    };
                    if (effectiveGlyphCacheKey) {
                        if (modelGlyphCache.size >= MODEL_GLYPH_CACHE_MAX) {
                            const oldest = modelGlyphCache.keys().next().value;
                            if (oldest !== undefined) {
                                modelGlyphCache.delete(oldest);
                            }
                        }
                        modelGlyphCache.set(effectiveGlyphCacheKey, glyphFacts);
                    }
                    return glyphFacts;
                });
            const features = (font.features?.features ?? []).map(
                (entry: any) => ({
                    tag: String(entry?.[0] ?? ''),
                    code: String(entry?.[1]?.code ?? '')
                })
            );
            const model = {
                axes,
                stations,
                firstGroups: plain(font.first_kern_groups) ?? {},
                secondGroups: plain(font.second_kern_groups) ?? {},
                glyphs,
                features,
                languageSystems: String(
                    font.features?.prefixes?.languagesystems?.code ?? ''
                ),
                // Populated lazily by callers on kerning failure to avoid
                // full-font Y.Doc snapshot reconstruction on every step.
                documents: null,
                designer: font.names?.designer?.dflt ?? null,
                version: (plain(font.version) ?? [0, 0]) as [number, number],
                vendor: font.custom_ot_values?.os2_vendor_id ?? null,
                panose: Array.isArray(font.custom_ot_values?.os2_panose)
                    ? font.custom_ot_values.os2_panose.map((n: unknown) =>
                          Number(n)
                      )
                    : null,
                upm:
                    typeof font.upm === 'number' && Number.isFinite(font.upm)
                        ? font.upm
                        : null,
                instances: (font.instances ?? []).map((instance: any) => ({
                    name: String(instance.name?.dflt ?? ''),
                    location: full(plain(instance.location))
                }))
            };
            const knownModelGlyphKeySet =
                Array.isArray(knownModelGlyphKeys) &&
                knownModelGlyphKeys.length > 0
                    ? new Set(knownModelGlyphKeys)
                    : null;
            const buildWireModel = () => {
                if (!knownModelGlyphKeySet) {
                    return {
                        wireModel: model,
                        omittedModelGlyphKeys: undefined
                    };
                }
                const omitted: Array<{ index: number; cacheKey: string }> = [];
                const wireGlyphs = model.glyphs.map((g: any, index: number) => {
                    if (
                        typeof g.cacheKey === 'string' &&
                        knownModelGlyphKeySet.has(g.cacheKey)
                    ) {
                        omitted.push({ index, cacheKey: g.cacheKey });
                        return null;
                    }
                    return g;
                });
                return omitted.length > 0
                    ? {
                          wireModel: { ...model, glyphs: wireGlyphs },
                          omittedModelGlyphKeys: omitted
                      }
                    : {
                          wireModel: model,
                          omittedModelGlyphKeys: undefined
                      };
            };

            // ── Binary ───────────────────────────────────────────────────
            // SY-6: if the editing font is already ready, warm main-thread
            // HarfBuzz shaping while the off-thread worker compile finishes.
            if (
                readOutlines &&
                isCompileReady() &&
                w.fontManager?.editingFont instanceof Uint8Array
            ) {
                shapeEditingBytesCached(
                    w.fontManager.editingFont,
                    readOutlines
                );
            }
            await compileBytesPromise;
            if (!bytes) {
                await compileReadyPromise;
                const composites = checkCompositesNow();
                const tiles = await tilesPromise;
                return {
                    ...empty,
                    error: compileError ?? 'no compiled font or model',
                    ...(readOutlines
                        ? {
                              compiledOutlines: {
                                  editing: null,
                                  fresh: null,
                                  freshHash: null,
                                  seedHash,
                                  error: compileError ?? 'not compiled'
                              }
                          }
                        : {}),
                    ...(composites ? { composites } : {}),
                    ...(tiles ? { tiles } : {}),
                    ...(checkStateMachines
                        ? {
                              stateMachineIssues:
                                  readStateMachineIssuesNow(checkStateMachines)
                          }
                        : {})
                };
            }
            const awaitEditingOutlinesMatchFresh = async (
                initialEditingBytes: Uint8Array,
                initialEditingOutlines: Array<{
                    path: string;
                    advance: number;
                }>,
                freshOutlines: Array<{ path: string; advance: number }>,
                outlineOpts: { text: string; location: Record<string, number> }
            ): Promise<Array<{ path: string; advance: number }>> => {
                let editingOutlines = initialEditingOutlines;
                const freshOutlinesJson = JSON.stringify(freshOutlines);
                if (JSON.stringify(editingOutlines) === freshOutlinesJson) {
                    return editingOutlines;
                }
                let lastSeenBytes: Uint8Array | null = initialEditingBytes;
                await new Promise<void>((resolve) => {
                    let settled = false;
                    const finish = () => {
                        if (settled) return;
                        settled = true;
                        window.removeEventListener(
                            'editingFontCompiled',
                            onCompiled
                        );
                        clearInterval(pollTimer);
                        clearTimeout(timeoutTimer);
                        resolve();
                    };
                    const checkNow = () => {
                        const nextBytes: Uint8Array | null =
                            w.fontManager?.editingFont ?? null;
                        if (!nextBytes || nextBytes === lastSeenBytes) {
                            return;
                        }
                        lastSeenBytes = nextBytes;
                        editingOutlines = shapeEditingBytesCached(
                            nextBytes,
                            outlineOpts
                        );
                        if (
                            JSON.stringify(editingOutlines) ===
                            freshOutlinesJson
                        ) {
                            finish();
                        }
                    };
                    const onCompiled = () => checkNow();
                    window.addEventListener('editingFontCompiled', onCompiled);
                    const pollTimer = setInterval(checkNow, 25);
                    const timeoutTimer = setTimeout(finish, 2000);
                    checkNow();
                });
                return editingOutlines;
            };
            if (reusedBinaryFromSeedCache) {
                await compileReadyPromise;
                const composites = checkCompositesNow();
                let compiledOutlines: RawFacts['compiledOutlines'];
                if (readOutlines) {
                    const editingBytes: Uint8Array | null =
                        w.fontManager?.editingFont ?? null;
                    if (!editingBytes) {
                        w.__fuzzLastShapedEditingFont = null;
                        w.__fuzzLastShapedEditing = undefined;
                        compiledOutlines = {
                            editing: null,
                            fresh: null,
                            freshHash: null,
                            seedHash: null,
                            error: 'not compiled'
                        };
                    } else {
                        const initialEditingOutlines = shapeEditingBytesCached(
                            editingBytes,
                            readOutlines
                        );
                        const freshOutlines =
                            reusedFreshOutlines ??
                            shapeBytes(bytes, readOutlines);
                        if (matchedSeedCacheEntry && !reusedFreshOutlines) {
                            matchedSeedCacheEntry.freshOutlinesKey =
                                outlinesKey;
                            matchedSeedCacheEntry.freshOutlines = freshOutlines;
                        }
                        const editingOutlines =
                            await awaitEditingOutlinesMatchFresh(
                                editingBytes,
                                initialEditingOutlines,
                                freshOutlines,
                                readOutlines
                            );
                        if (binaryHashPromise) {
                            await binaryHashPromise;
                        }
                        compiledOutlines = {
                            editing: editingOutlines,
                            fresh: freshOutlines,
                            freshHash: binaryHash ?? null,
                            seedHash
                        };
                    }
                }
                if (binaryHashPromise) {
                    await binaryHashPromise;
                }
                const tiles = await tilesPromise;
                const nodeKnowsBinary =
                    typeof binaryHash === 'string' &&
                    Array.isArray(knownBinaryHashes) &&
                    knownBinaryHashes.includes(binaryHash);
                const { wireModel, omittedModelGlyphKeys } = buildWireModel();
                return {
                    binaryHash,
                    pendingSyncCount: readPendingSyncCountNow(),
                    model: wireModel,
                    ...(omittedModelGlyphKeys ? { omittedModelGlyphKeys } : {}),
                    binary: nodeKnowsBinary ? null : reusedBinaryFromSeedCache,
                    ...(nodeKnowsBinary
                        ? { cachedBinaryHash: binaryHash }
                        : {}),
                    ...(compiledOutlines ? { compiledOutlines } : {}),
                    ...(composites ? { composites } : {}),
                    ...(tiles ? { tiles } : {}),
                    ...(checkStateMachines
                        ? {
                              stateMachineIssues:
                                  readStateMachineIssuesNow(checkStateMachines)
                          }
                        : {})
                };
            }
            const blob = hb.createBlob(new Uint8Array(bytes));
            const face = hb.createFace(blob, 0);
            const fonts: any[] = [];
            const fontCache = new Map<string, any>();
            const sharedBuffer = hb.createBuffer();
            const canReuseSharedBuffer =
                typeof sharedBuffer?.clearContents === 'function';
            const fontAt = (
                location: Record<string, number>,
                precomputedKey?: string
            ) => {
                const locKey = precomputedKey ?? key(location);
                const cached = fontCache.get(locKey);
                if (cached) {
                    return cached;
                }
                const instance = hb.createFont(face);
                instance.setVariations(location);
                fontCache.set(locKey, instance);
                fonts.push(instance);
                return instance;
            };
            // Slice SFNT tables directly from `bytes` (fail-safe to null on
            // any unexpected header) so `table(tag)`, `hasGsubFeatureVariations`,
            // and the per-page SFNT-table-bytes LRU caches all share one parse.
            const sfntTableSlices = ((): Map<string, Uint8Array> | null => {
                if (bytes.byteLength < 12) return null;
                const view = new DataView(
                    bytes.buffer,
                    bytes.byteOffset,
                    bytes.byteLength
                );
                const sfntVersion = view.getUint32(0, false);
                if (
                    sfntVersion !== 0x00010000 &&
                    sfntVersion !== 0x4f54544f &&
                    sfntVersion !== 0x74727565
                ) {
                    return null;
                }
                const numTables = view.getUint16(4, false);
                if (12 + numTables * 16 > bytes.byteLength) return null;
                const map = new Map<string, Uint8Array>();
                for (let i = 0; i < numTables; i += 1) {
                    const rec = 12 + i * 16;
                    const tag = String.fromCharCode(
                        bytes[rec],
                        bytes[rec + 1],
                        bytes[rec + 2],
                        bytes[rec + 3]
                    );
                    const offset = view.getUint32(rec + 8, false);
                    const length = view.getUint32(rec + 12, false);
                    if (offset + length > bytes.byteLength) return null;
                    map.set(tag, bytes.subarray(offset, offset + length));
                }
                return map;
            })();
            const tableSliceHashByTag = new Map<string, string>();
            const getTableSliceHash = (tag: string): string | null => {
                if (!sfntTableSlices) {
                    return null;
                }
                const cached = tableSliceHashByTag.get(tag);
                if (cached !== undefined) {
                    return cached;
                }
                const data = sfntTableSlices.get(tag) ?? null;
                const digest = data ? fnvSlice(data) : '';
                tableSliceHashByTag.set(tag, digest);
                return digest;
            };
            const hashSfntInputs = (
                tags: string[],
                metaJson: string
            ): string | null => {
                if (!sfntTableSlices) {
                    return null;
                }
                const parts: string[] = [metaJson];
                for (let i = 0; i < tags.length; i += 1) {
                    parts.push(
                        `${tags[i]}:${getTableSliceHash(tags[i]) ?? ''}`
                    );
                }
                return fnvString(parts.join('\u0000'));
            };
            const TABLE_CACHE_LRU_MAX = 16;
            const GLYPH_OUTLINE_CACHE_MAX = 2048;
            const tableCache: {
                outlines: Map<
                    string,
                    Record<
                        string,
                        | Array<[string, number]>
                        | Record<number, [string, number]>
                    >
                >;
                glyphOutlines: Map<
                    string,
                    { path: string; hvarKey: string; advance: number }
                >;
                cmap: Map<string, Record<string, number>>;
                substitutions: Map<string, Record<string, number>>;
                variationSamples: Map<
                    string,
                    Record<string, Array<[string, number]>>
                >;
                marks: Map<
                    string,
                    Record<string, [number, number, number, number]>
                >;
                kerning: Map<string, Record<string, [number, number]>>;
                tables: Map<string, Record<string, string | null>>;
            } =
                w.__fuzzBinaryTableCache &&
                w.__fuzzBinaryTableCache.outlines instanceof Map &&
                w.__fuzzBinaryTableCache.glyphOutlines instanceof Map &&
                w.__fuzzBinaryTableCache.cmap instanceof Map &&
                w.__fuzzBinaryTableCache.substitutions instanceof Map &&
                w.__fuzzBinaryTableCache.variationSamples instanceof Map &&
                w.__fuzzBinaryTableCache.marks instanceof Map &&
                w.__fuzzBinaryTableCache.kerning instanceof Map &&
                w.__fuzzBinaryTableCache.tables instanceof Map
                    ? w.__fuzzBinaryTableCache
                    : (w.__fuzzBinaryTableCache = {
                          outlines: new Map(),
                          glyphOutlines: new Map(),
                          cmap: new Map(),
                          substitutions: new Map(),
                          variationSamples: new Map(),
                          marks: new Map(),
                          kerning: new Map(),
                          tables: new Map()
                      });
            const lookupTableCache = <T>(
                map: Map<string, T>,
                cacheHash: string | null
            ): T | undefined => {
                if (!cacheHash) return undefined;
                const hit = map.get(cacheHash);
                if (hit === undefined) return undefined;
                map.delete(cacheHash);
                map.set(cacheHash, hit);
                return hit;
            };
            const storeTableCache = <T>(
                map: Map<string, T>,
                cacheHash: string | null,
                value: T
            ): void => {
                if (!cacheHash) return;
                map.delete(cacheHash);
                map.set(cacheHash, value);
                while (map.size > TABLE_CACHE_LRU_MAX) {
                    const oldest = map.keys().next().value;
                    if (oldest === undefined) break;
                    map.delete(oldest);
                }
            };
            const table = (tag: string): string | null => {
                const data: Uint8Array | undefined =
                    sfntTableSlices?.get(tag) ?? face.reference_table(tag);
                if (!data?.length) {
                    return null;
                }
                const chunks: string[] = [];
                const CHUNK = 8192;
                for (let i = 0; i < data.length; i += CHUNK) {
                    chunks.push(
                        String.fromCharCode(
                            ...data.subarray(
                                i,
                                Math.min(i + CHUNK, data.length)
                            )
                        )
                    );
                }
                return btoa(chunks.join(''));
            };
            try {
                const reference = fontAt(full({}));
                const maxp =
                    sfntTableSlices?.get('maxp') ??
                    face.reference_table('maxp');
                const numGlyphs =
                    maxp?.length >= 6 ? (maxp[4] << 8) | maxp[5] : 0;
                const glyphNames: string[] = [];
                const gidByBinaryName = new Map<string, number>();
                for (let gid = 0; gid < numGlyphs; gid += 1) {
                    const binaryGlyphName = String(
                        reference.glyphName(gid) ?? ''
                    );
                    glyphNames.push(binaryGlyphName);
                    if (
                        binaryGlyphName &&
                        !gidByBinaryName.has(binaryGlyphName)
                    ) {
                        gidByBinaryName.set(binaryGlyphName, gid);
                    }
                }
                // Where outlines are read: every station (full row), plus every
                // non-station free drawing (only the referenced glyph GIDs,
                // falling back to a full row if a glyph's binary name differs).
                const stationLocations = new Map<
                    string,
                    Record<string, number>
                >();
                for (const station of stations) {
                    stationLocations.set(
                        key(station.location),
                        station.location
                    );
                }
                const freeOnlyLocations = new Map<
                    string,
                    {
                        location: Record<string, number>;
                        gids: Set<number> | null;
                    }
                >();
                for (const glyph of glyphs) {
                    if (!glyph.free.length) {
                        continue;
                    }
                    const resolvedGid =
                        (glyph.productionName
                            ? gidByBinaryName.get(glyph.productionName)
                            : undefined) ?? gidByBinaryName.get(glyph.name);
                    for (const drawing of glyph.free) {
                        const locKey = key(drawing.location);
                        if (stationLocations.has(locKey)) {
                            continue;
                        }
                        let entry = freeOnlyLocations.get(locKey);
                        if (!entry) {
                            entry = {
                                location: drawing.location,
                                gids: new Set<number>()
                            };
                            freeOnlyLocations.set(locKey, entry);
                        }
                        if (resolvedGid === undefined) {
                            entry.gids = null;
                        } else if (entry.gids !== null) {
                            entry.gids.add(resolvedGid);
                        }
                    }
                }
                const headSlice = sfntTableSlices?.get('head') ?? null;
                let headOutlineFields: number[] | null = null;
                if (headSlice && headSlice.byteLength >= 52) {
                    const hv = new DataView(
                        headSlice.buffer,
                        headSlice.byteOffset,
                        headSlice.byteLength
                    );
                    headOutlineFields = [
                        hv.getUint16(16, false), // flags
                        hv.getUint16(18, false), // unitsPerEm
                        hv.getInt16(36, false), // xMin
                        hv.getInt16(38, false), // yMin
                        hv.getInt16(40, false), // xMax
                        hv.getInt16(42, false), // yMax
                        hv.getInt16(50, false) // indexToLocFormat
                    ];
                }
                const outlinesCacheKey = hashSfntInputs(
                    headOutlineFields
                        ? [
                              'glyf',
                              'loca',
                              'gvar',
                              'CFF ',
                              'CFF2',
                              'hmtx',
                              'HVAR',
                              'fvar',
                              'avar',
                              'maxp',
                              'post'
                          ]
                        : [
                              'glyf',
                              'loca',
                              'gvar',
                              'CFF ',
                              'CFF2',
                              'hmtx',
                              'HVAR',
                              'fvar',
                              'avar',
                              'head',
                              'maxp',
                              'post'
                          ],
                    JSON.stringify({
                        numGlyphs,
                        headOutlineFields,
                        stations: [...stationLocations.entries()],
                        free: [...freeOnlyLocations.entries()].map(
                            ([locKey, entry]) => [
                                locKey,
                                entry.location,
                                entry.gids
                                    ? [...entry.gids].sort((a, b) => a - b)
                                    : null
                            ]
                        )
                    })
                );
                let outlines: Record<
                    string,
                    Array<[string, number]> | Record<number, [string, number]>
                >;
                const cachedOutlines = lookupTableCache(
                    tableCache.outlines,
                    outlinesCacheKey
                );
                if (cachedOutlines) {
                    outlines = cachedOutlines;
                } else {
                    // Per-glyph TrueType outline cache: skips re-running
                    // HarfBuzz glyphToPath/glyphHAdvance for unchanged simple
                    // and composite glyphs across single-glyph edits while
                    // producing bit-identical results. Composite keys fold all
                    // transitive component glyf/loca/gvar/hmtx slices; fails
                    // safe to full extraction on CFF/CFF2, cyclic, or
                    // malformed tables.
                    const perGlyphCache = (() => {
                        if (
                            !sfntTableSlices ||
                            !headOutlineFields ||
                            sfntTableSlices.has('CFF ') ||
                            sfntTableSlices.has('CFF2')
                        ) {
                            return null;
                        }
                        const glyf = sfntTableSlices.get('glyf') ?? null;
                        const loca = sfntTableSlices.get('loca') ?? null;
                        const hmtx = sfntTableSlices.get('hmtx') ?? null;
                        const hhea = sfntTableSlices.get('hhea') ?? null;
                        if (
                            !glyf ||
                            !loca ||
                            !hmtx ||
                            !hhea ||
                            hhea.byteLength < 36
                        ) {
                            return null;
                        }
                        const indexToLocFormat = headOutlineFields[6];
                        if (indexToLocFormat !== 0 && indexToLocFormat !== 1) {
                            return null;
                        }
                        const locaStride = indexToLocFormat === 0 ? 2 : 4;
                        if (loca.byteLength < (numGlyphs + 1) * locaStride) {
                            return null;
                        }
                        const hheaView = new DataView(
                            hhea.buffer,
                            hhea.byteOffset,
                            hhea.byteLength
                        );
                        const numberOfHMetrics = hheaView.getUint16(34, false);
                        if (
                            numberOfHMetrics === 0 ||
                            hmtx.byteLength < numberOfHMetrics * 4
                        ) {
                            return null;
                        }
                        const locaView = new DataView(
                            loca.buffer,
                            loca.byteOffset,
                            loca.byteLength
                        );
                        const glyfView = new DataView(
                            glyf.buffer,
                            glyf.byteOffset,
                            glyf.byteLength
                        );
                        const hmtxView = new DataView(
                            hmtx.buffer,
                            hmtx.byteOffset,
                            hmtx.byteLength
                        );
                        const gvar = sfntTableSlices.get('gvar') ?? null;
                        let gvarInfo: {
                            data: Uint8Array;
                            view: DataView;
                            isLong: boolean;
                            dataArrayOffset: number;
                        } | null = null;
                        let gvarSharedDigest = '';
                        if (gvar) {
                            if (gvar.byteLength < 20) {
                                return null;
                            }
                            const gvarView = new DataView(
                                gvar.buffer,
                                gvar.byteOffset,
                                gvar.byteLength
                            );
                            const major = gvarView.getUint16(0, false);
                            const minor = gvarView.getUint16(2, false);
                            const axisCount = gvarView.getUint16(4, false);
                            const sharedTupleCount = gvarView.getUint16(
                                6,
                                false
                            );
                            const sharedTuplesOffset = gvarView.getUint32(
                                8,
                                false
                            );
                            const gvarGlyphCount = gvarView.getUint16(
                                12,
                                false
                            );
                            const flags = gvarView.getUint16(14, false);
                            const dataArrayOffset = gvarView.getUint32(
                                16,
                                false
                            );
                            const isLong = (flags & 1) !== 0;
                            const offsetsLen =
                                (gvarGlyphCount + 1) * (isLong ? 4 : 2);
                            const sharedLen = sharedTupleCount * axisCount * 2;
                            if (
                                major !== 1 ||
                                minor !== 0 ||
                                gvarGlyphCount !== numGlyphs ||
                                20 + offsetsLen > gvar.byteLength ||
                                sharedTuplesOffset + sharedLen >
                                    gvar.byteLength ||
                                dataArrayOffset > gvar.byteLength
                            ) {
                                return null;
                            }
                            gvarSharedDigest = `${axisCount}:${sharedTupleCount}:${fnvSlice(
                                gvar.subarray(
                                    sharedTuplesOffset,
                                    sharedTuplesOffset + sharedLen
                                )
                            )}`;
                            gvarInfo = {
                                data: gvar,
                                view: gvarView,
                                isLong,
                                dataArrayOffset
                            };
                        }
                        const pathBaseKey = hashSfntInputs(
                            ['fvar', 'avar'],
                            JSON.stringify({
                                headOutlineFields,
                                numGlyphs,
                                gvarSharedDigest
                            })
                        );
                        const hvarKey = hashSfntInputs(['HVAR', 'hhea'], '');
                        if (!pathBaseKey || !hvarKey) {
                            return null;
                        }
                        const glyphInputDigest = new Map<
                            number,
                            string | null
                        >();
                        const parseCompositeComponents = (
                            start: number,
                            end: number
                        ): number[] | null => {
                            if (end - start < 10) {
                                return null;
                            }
                            const componentGids: number[] = [];
                            let pos = start + 10;
                            while (true) {
                                if (pos + 4 > end) {
                                    return null;
                                }
                                const flags = glyfView.getUint16(pos, false);
                                const compGid = glyfView.getUint16(
                                    pos + 2,
                                    false
                                );
                                pos += 4;
                                if (compGid >= numGlyphs) {
                                    return null;
                                }
                                pos += (flags & 0x0001) !== 0 ? 4 : 2;
                                const hasScale = (flags & 0x0008) !== 0;
                                const hasXYScale = (flags & 0x0040) !== 0;
                                const has2x2 = (flags & 0x0080) !== 0;
                                const transformBits =
                                    (hasScale ? 1 : 0) +
                                    (hasXYScale ? 1 : 0) +
                                    (has2x2 ? 1 : 0);
                                if (transformBits > 1) {
                                    return null;
                                }
                                if (hasScale) {
                                    pos += 2;
                                } else if (hasXYScale) {
                                    pos += 4;
                                } else if (has2x2) {
                                    pos += 8;
                                }
                                if (pos > end) {
                                    return null;
                                }
                                componentGids.push(compGid);
                                if ((flags & 0x0020) === 0) {
                                    break;
                                }
                            }
                            return componentGids.length > 0
                                ? componentGids
                                : null;
                        };
                        const digestForGid = (
                            gid: number,
                            visiting?: Set<number>
                        ): string | null => {
                            if (gid < 0 || gid >= numGlyphs) {
                                return null;
                            }
                            if (glyphInputDigest.has(gid)) {
                                return glyphInputDigest.get(gid) ?? null;
                            }
                            if (visiting?.has(gid)) {
                                return null;
                            }
                            const start =
                                indexToLocFormat === 0
                                    ? locaView.getUint16(gid * 2, false) * 2
                                    : locaView.getUint32(gid * 4, false);
                            const end =
                                indexToLocFormat === 0
                                    ? locaView.getUint16((gid + 1) * 2, false) *
                                      2
                                    : locaView.getUint32((gid + 1) * 4, false);
                            if (start > end || end > glyf.byteLength) {
                                glyphInputDigest.set(gid, null);
                                return null;
                            }
                            let componentSuffix = '';
                            if (
                                end - start >= 2 &&
                                glyfView.getInt16(start, false) < 0
                            ) {
                                const componentGids = parseCompositeComponents(
                                    start,
                                    end
                                );
                                if (!componentGids) {
                                    glyphInputDigest.set(gid, null);
                                    return null;
                                }
                                const stack = visiting ?? new Set<number>();
                                stack.add(gid);
                                const compDigests: string[] = [];
                                let failed = false;
                                for (const compGid of componentGids) {
                                    const compDigest = digestForGid(
                                        compGid,
                                        stack
                                    );
                                    if (compDigest === null) {
                                        failed = true;
                                        break;
                                    }
                                    compDigests.push(compDigest);
                                }
                                stack.delete(gid);
                                if (failed) {
                                    glyphInputDigest.set(gid, null);
                                    return null;
                                }
                                componentSuffix = `|c:${fnvString(compDigests.join(';'))}`;
                            }
                            const glyfDigest = fnvSlice(
                                glyf.subarray(start, end)
                            );
                            let gvarDigest = '';
                            if (gvarInfo) {
                                const off0 = gvarInfo.isLong
                                    ? gvarInfo.view.getUint32(
                                          20 + gid * 4,
                                          false
                                      )
                                    : gvarInfo.view.getUint16(
                                          20 + gid * 2,
                                          false
                                      ) * 2;
                                const off1 = gvarInfo.isLong
                                    ? gvarInfo.view.getUint32(
                                          20 + (gid + 1) * 4,
                                          false
                                      )
                                    : gvarInfo.view.getUint16(
                                          20 + (gid + 1) * 2,
                                          false
                                      ) * 2;
                                const gs = gvarInfo.dataArrayOffset + off0;
                                const ge = gvarInfo.dataArrayOffset + off1;
                                if (gs > ge || ge > gvarInfo.data.byteLength) {
                                    glyphInputDigest.set(gid, null);
                                    return null;
                                }
                                gvarDigest = fnvSlice(
                                    gvarInfo.data.subarray(gs, ge)
                                );
                            }
                            let adv = 0;
                            let lsb = 0;
                            if (gid < numberOfHMetrics) {
                                adv = hmtxView.getUint16(gid * 4, false);
                                lsb = hmtxView.getInt16(gid * 4 + 2, false);
                            } else {
                                const lsbOff =
                                    numberOfHMetrics * 4 +
                                    (gid - numberOfHMetrics) * 2;
                                if (lsbOff + 2 > hmtx.byteLength) {
                                    glyphInputDigest.set(gid, null);
                                    return null;
                                }
                                adv = hmtxView.getUint16(
                                    (numberOfHMetrics - 1) * 4,
                                    false
                                );
                                lsb = hmtxView.getInt16(lsbOff, false);
                            }
                            const digest = `${gid}|${glyfDigest}|${gvarDigest}|${adv}:${lsb}${componentSuffix}`;
                            glyphInputDigest.set(gid, digest);
                            return digest;
                        };
                        return { pathBaseKey, hvarKey, digestForGid };
                    })();
                    const extractGlyphOutline = (
                        instance: any,
                        locationKey: string,
                        gid: number
                    ): [string, number] => {
                        const gidDigest = perGlyphCache
                            ? perGlyphCache.digestForGid(gid)
                            : null;
                        const cacheKey =
                            perGlyphCache && gidDigest
                                ? `${perGlyphCache.pathBaseKey}|${locationKey}|${gidDigest}`
                                : null;
                        if (cacheKey && perGlyphCache) {
                            const hit = tableCache.glyphOutlines.get(cacheKey);
                            if (hit !== undefined) {
                                tableCache.glyphOutlines.delete(cacheKey);
                                if (hit.hvarKey === perGlyphCache.hvarKey) {
                                    tableCache.glyphOutlines.set(cacheKey, hit);
                                    return [hit.path, hit.advance];
                                }
                                const nextAdvance = Number(
                                    instance.glyphHAdvance(gid)
                                );
                                const updated = {
                                    path: hit.path,
                                    hvarKey: perGlyphCache.hvarKey,
                                    advance: nextAdvance
                                };
                                tableCache.glyphOutlines.set(cacheKey, updated);
                                return [updated.path, updated.advance];
                            }
                        }
                        const path = String(instance.glyphToPath(gid) ?? '');
                        const advance = Number(instance.glyphHAdvance(gid));
                        if (cacheKey && perGlyphCache) {
                            if (
                                tableCache.glyphOutlines.size >=
                                GLYPH_OUTLINE_CACHE_MAX
                            ) {
                                const oldest = tableCache.glyphOutlines
                                    .keys()
                                    .next().value;
                                if (oldest !== undefined) {
                                    tableCache.glyphOutlines.delete(oldest);
                                }
                            }
                            tableCache.glyphOutlines.set(cacheKey, {
                                path,
                                hvarKey: perGlyphCache.hvarKey,
                                advance
                            });
                        }
                        return [path, advance];
                    };
                    outlines = {};
                    for (const [locationKey, location] of stationLocations) {
                        const instance = fontAt(location, locationKey);
                        const row: Array<[string, number]> = [];
                        for (let gid = 0; gid < numGlyphs; gid += 1) {
                            row.push(
                                extractGlyphOutline(instance, locationKey, gid)
                            );
                        }
                        outlines[locationKey] = row;
                    }
                    for (const [locationKey, entry] of freeOnlyLocations) {
                        const instance = fontAt(entry.location, locationKey);
                        if (entry.gids === null) {
                            const row: Array<[string, number]> = [];
                            for (let gid = 0; gid < numGlyphs; gid += 1) {
                                row.push(
                                    extractGlyphOutline(
                                        instance,
                                        locationKey,
                                        gid
                                    )
                                );
                            }
                            outlines[locationKey] = row;
                        } else {
                            const sparseRow: Record<number, [string, number]> =
                                {};
                            for (const gid of entry.gids) {
                                sparseRow[gid] = extractGlyphOutline(
                                    instance,
                                    locationKey,
                                    gid
                                );
                            }
                            outlines[locationKey] = sparseRow;
                        }
                    }
                    storeTableCache(
                        tableCache.outlines,
                        outlinesCacheKey,
                        outlines
                    );
                }
                const shapeWithInstance = (
                    instance: any,
                    text: string,
                    features?: string,
                    includeAdvance = false,
                    outlineRow?: Array<[string, number]>
                ) => {
                    const buffer = canReuseSharedBuffer
                        ? sharedBuffer
                        : hb.createBuffer();
                    if (canReuseSharedBuffer) {
                        buffer.clearContents();
                    }
                    buffer.addText(text);
                    buffer.guessSegmentProperties();
                    hb.shape(instance, buffer, features);
                    let result: Array<{
                        gid: number;
                        cluster: number;
                        ax: number;
                        dx: number;
                        dy: number;
                        advance: number;
                    }>;
                    if (
                        typeof buffer.getGlyphInfos === 'function' &&
                        typeof buffer.getGlyphPositions === 'function'
                    ) {
                        const infos = buffer.getGlyphInfos();
                        const positions = buffer.getGlyphPositions();
                        const len = infos.length;
                        result = new Array(len);
                        for (let i = 0; i < len; i += 1) {
                            const gid = Number(infos[i].codepoint);
                            const pos = positions[i];
                            result[i] = {
                                gid,
                                cluster: Number(infos[i].cluster),
                                ax: Number(pos?.x_advance ?? 0),
                                dx: Number(pos?.x_offset ?? 0),
                                dy: Number(pos?.y_offset ?? 0),
                                advance: includeAdvance
                                    ? outlineRow && outlineRow[gid]
                                        ? outlineRow[gid][1]
                                        : Number(instance.glyphHAdvance(gid))
                                    : 0
                            };
                        }
                    } else {
                        result = buffer.json().map((glyph: any) => ({
                            gid: Number(glyph.g),
                            cluster: Number(glyph.cl),
                            ax: Number(glyph.ax),
                            dx: Number(glyph.dx),
                            dy: Number(glyph.dy),
                            advance: includeAdvance
                                ? outlineRow && outlineRow[glyph.g]
                                    ? outlineRow[glyph.g][1]
                                    : Number(instance.glyphHAdvance(glyph.g))
                                : 0
                        }));
                    }
                    if (!canReuseSharedBuffer) {
                        buffer.destroy();
                    }
                    return result;
                };
                const shapeSingleGid = (
                    instance: any,
                    text: string,
                    features?: string
                ): number => {
                    const buffer = canReuseSharedBuffer
                        ? sharedBuffer
                        : hb.createBuffer();
                    if (canReuseSharedBuffer) {
                        buffer.clearContents();
                    }
                    buffer.addText(text);
                    buffer.guessSegmentProperties();
                    hb.shape(instance, buffer, features);
                    let gid = -1;
                    if (typeof buffer.getGlyphInfos === 'function') {
                        const infos = buffer.getGlyphInfos();
                        if (infos.length) {
                            gid = Number(infos[0].codepoint);
                        }
                    } else {
                        const json = buffer.json();
                        if (json.length) {
                            gid = Number(json[0].g);
                        }
                    }
                    if (!canReuseSharedBuffer) {
                        buffer.destroy();
                    }
                    return gid;
                };

                const unicodes = [...face.collectUnicodes()].map(Number);
                const unicodeSet = new Set<number>(unicodes);
                const defaults = full({});
                const stationContexts = stations.map((station: any) => {
                    const locKey = key(station.location);
                    return {
                        station,
                        locKey,
                        instance: fontAt(station.location, locKey),
                        outlineRow: outlines[locKey]
                    };
                });
                const allCodepoints = new Set<number>(unicodes);
                for (const glyph of glyphs) {
                    for (const codepoint of glyph.codepoints) {
                        allCodepoints.add(codepoint);
                    }
                }
                const sortedCodepoints = [...allCodepoints].sort(
                    (a, b) => a - b
                );
                const cmapCacheKey = hashSfntInputs(
                    ['cmap', 'GSUB', 'fvar', 'avar', 'maxp'],
                    JSON.stringify({ defaults, codepoints: sortedCodepoints })
                );
                let cmap: Record<string, number>;
                const cachedCmap = lookupTableCache(
                    tableCache.cmap,
                    cmapCacheKey
                );
                if (cachedCmap) {
                    cmap = cachedCmap;
                } else {
                    cmap = {};
                    for (const codepoint of sortedCodepoints) {
                        cmap[String(codepoint)] = shapeSingleGid(
                            reference,
                            String.fromCodePoint(codepoint)
                        );
                    }
                    storeTableCache(tableCache.cmap, cmapCacheKey, cmap);
                }

                const unique = (values: string[]) =>
                    [...new Set(values)].sort();
                const gsubFeatures = unique(
                    face.getTableFeatureTags?.('GSUB') ?? []
                );
                const gsubScripts = unique(
                    face.getTableScriptTags?.('GSUB') ?? []
                );
                const codepointOf = new Map<string, number>();
                for (const glyph of glyphs) {
                    if (glyph.codepoints.length) {
                        codepointOf.set(glyph.name, glyph.codepoints[0]);
                    }
                }
                const subQueries: Array<[string, number]> = [];
                for (const feature of features) {
                    for (const match of feature.code.matchAll(
                        /^\s*sub\s+(\S+)\s+by\s+(\S+)\s*;/gm
                    )) {
                        const codepoint = codepointOf.get(match[1]);
                        if (codepoint === undefined) {
                            continue;
                        }
                        subQueries.push([feature.tag, codepoint]);
                    }
                }
                const substitutionsCacheKey = subQueries.length
                    ? hashSfntInputs(
                          ['cmap', 'GSUB', 'fvar', 'avar', 'maxp'],
                          JSON.stringify({ defaults, queries: subQueries })
                      )
                    : null;
                let substitutions: Record<string, number>;
                const cachedSubstitutions = lookupTableCache(
                    tableCache.substitutions,
                    substitutionsCacheKey
                );
                if (cachedSubstitutions) {
                    substitutions = cachedSubstitutions;
                } else {
                    substitutions = {};
                    for (const [tag, codepoint] of subQueries) {
                        substitutions[`${tag}:${codepoint}`] = shapeSingleGid(
                            reference,
                            String.fromCodePoint(codepoint),
                            tag
                        );
                    }
                    storeTableCache(
                        tableCache.substitutions,
                        substitutionsCacheKey,
                        substitutions
                    );
                }

                // Variations swap a glyph inside an axis range: sample each axis
                // between its ends, off the range edges. Reuse one hb_font_t
                // across all sample points and invert the loop so setVariations
                // runs once per coordinate instead of allocating 15-30 fonts.
                const variationSamplePoints: Array<{
                    value: number;
                    locKey: string;
                    location: Record<string, number>;
                }> = [];
                for (const axis of axes) {
                    const span = axis.max - axis.min;
                    for (let step = 1; step < 16; step += 1) {
                        const value = axis.min + (span * step) / 16;
                        const location = { ...defaults, [axis.tag]: value };
                        variationSamplePoints.push({
                            value,
                            locKey: key(location),
                            location
                        });
                    }
                }
                let variationSamples: Record<
                    string,
                    Array<[string, number]>
                > = {};
                const sampleGlyphs: Array<{
                    name: string;
                    codepointKey: string;
                    char: string;
                    edges: Set<number>;
                    samples: Array<[string, number]>;
                }> = [];
                for (const glyph of glyphs) {
                    const codepoint = glyph.codepoints[0];
                    if (codepoint === undefined) {
                        continue;
                    }
                    const edges = new Set<number>();
                    for (const variation of glyph.variations) {
                        for (const rule of variation.rules) {
                            if (rule.min !== undefined) edges.add(rule.min);
                            if (rule.max !== undefined) edges.add(rule.max);
                        }
                    }
                    const samples: Array<[string, number]> = [];
                    variationSamples[glyph.name] = samples;
                    sampleGlyphs.push({
                        name: glyph.name,
                        codepointKey: String(codepoint),
                        char: String.fromCodePoint(codepoint),
                        edges,
                        samples
                    });
                }
                let variationSamplesCacheKey: string | null = null;
                if (
                    variationSamplePoints.length > 0 &&
                    sampleGlyphs.length > 0
                ) {
                    // Reuse `sfntTableSlices` to check whether GSUB carries a
                    // non-zero featureVariationsOffset; fail-safe to full
                    // HarfBuzz sampling on any unexpected header.
                    const hasGsubFeatureVariations = (() => {
                        if (!sfntTableSlices) return true;
                        const gsub = sfntTableSlices.get('GSUB');
                        if (!gsub) return false;
                        if (gsub.byteLength < 10) return true;
                        const view = new DataView(
                            gsub.buffer,
                            gsub.byteOffset,
                            gsub.byteLength
                        );
                        const major = view.getUint16(0, false);
                        const minor = view.getUint16(2, false);
                        if (major !== 1) return true;
                        if (minor === 0) return false;
                        if (minor === 1) {
                            if (gsub.byteLength < 14) return true;
                            return view.getUint32(10, false) !== 0;
                        }
                        return true;
                    })();
                    if (!hasGsubFeatureVariations) {
                        for (const point of variationSamplePoints) {
                            for (const entry of sampleGlyphs) {
                                if (entry.edges.has(point.value)) {
                                    continue;
                                }
                                entry.samples.push([
                                    point.locKey,
                                    cmap[entry.codepointKey] ?? -1
                                ]);
                            }
                        }
                    } else {
                        const variationCacheKey = hashSfntInputs(
                            ['cmap', 'GSUB', 'fvar', 'avar', 'maxp'],
                            JSON.stringify({
                                points: variationSamplePoints.map((point) => [
                                    point.locKey,
                                    point.value,
                                    point.location
                                ]),
                                glyphs: sampleGlyphs.map((entry) => [
                                    entry.name,
                                    entry.codepointKey,
                                    [...entry.edges].sort((a, b) => a - b)
                                ])
                            })
                        );
                        variationSamplesCacheKey = variationCacheKey;
                        const cachedVariations = lookupTableCache(
                            tableCache.variationSamples,
                            variationCacheKey
                        );
                        if (cachedVariations) {
                            variationSamples = cachedVariations;
                        } else {
                            const varFont = hb.createFont(face);
                            fonts.push(varFont);
                            for (const point of variationSamplePoints) {
                                varFont.setVariations(point.location);
                                for (const entry of sampleGlyphs) {
                                    if (entry.edges.has(point.value)) {
                                        continue;
                                    }
                                    entry.samples.push([
                                        point.locKey,
                                        shapeSingleGid(varFont, entry.char)
                                    ]);
                                }
                            }
                            storeTableCache(
                                tableCache.variationSamples,
                                variationCacheKey,
                                variationSamples
                            );
                        }
                    }
                }

                // Arabic text shapes right to left; it is not mixed with Latin
                // in a pair, and Latin marks are not put on it.
                const isArabic = (codepoint: number) =>
                    codepoint >= 0x0600 && codepoint <= 0x06ff;
                const stationLocKeys = stationContexts.map((ctx) => ctx.locKey);

                // Marks: base + mark pairs that stay two glyphs (no precomposed
                // character in the font), on bases with outlines of their own.
                const marksByName = glyphs.filter(
                    (glyph: any) =>
                        glyph.category === 'Mark' && glyph.codepoints.length
                );
                const bases = glyphs.filter(
                    (glyph: any) =>
                        glyph.category !== 'Mark' &&
                        glyph.codepoints.length &&
                        !glyph.hasComponents &&
                        !isArabic(glyph.codepoints[0])
                );
                const marksCacheKey = hashSfntInputs(
                    [
                        'GPOS',
                        'GSUB',
                        'GDEF',
                        'cmap',
                        'fvar',
                        'avar',
                        'maxp',
                        'hmtx',
                        'HVAR'
                    ],
                    JSON.stringify({
                        stations: stationLocKeys,
                        unicodes,
                        bases: bases.map((b: any) => [b.name, b.codepoints[0]]),
                        marks: marksByName.map((m: any) => [
                            m.name,
                            m.codepoints[0]
                        ])
                    })
                );
                const cachedMarks = lookupTableCache(
                    tableCache.marks,
                    marksCacheKey
                );
                const marks: Record<string, [number, number, number, number]> =
                    cachedMarks ?? {};
                const canFastShape =
                    typeof sharedBuffer?.getGlyphInfos === 'function' &&
                    typeof sharedBuffer?.getGlyphPositions === 'function';
                if (!cachedMarks) {
                    for (const base of bases) {
                        const baseChar = String.fromCodePoint(
                            base.codepoints[0]
                        );
                        for (const mark of marksByName) {
                            const text =
                                baseChar +
                                String.fromCodePoint(mark.codepoints[0]);
                            const composed = text.normalize('NFC');
                            if (
                                [...composed].length === 1 &&
                                unicodeSet.has(composed.codePointAt(0)!)
                            ) {
                                continue;
                            }
                            for (const ctx of stationContexts) {
                                if (canFastShape) {
                                    const buffer = canReuseSharedBuffer
                                        ? sharedBuffer
                                        : hb.createBuffer();
                                    if (canReuseSharedBuffer) {
                                        buffer.clearContents();
                                    }
                                    buffer.addText(text);
                                    buffer.guessSegmentProperties();
                                    hb.shape(ctx.instance, buffer);
                                    const infos = buffer.getGlyphInfos();
                                    if (infos.length === 2) {
                                        const positions =
                                            buffer.getGlyphPositions();
                                        marks[
                                            `${base.name}+${mark.name}@${ctx.locKey}`
                                        ] = [
                                            Number(infos[0].codepoint),
                                            Number(infos[1].codepoint),
                                            Math.round(
                                                Number(
                                                    positions[1]?.x_offset ?? 0
                                                )
                                            ),
                                            Math.round(
                                                Number(
                                                    positions[1]?.y_offset ?? 0
                                                )
                                            )
                                        ];
                                    }
                                    if (!canReuseSharedBuffer) {
                                        buffer.destroy();
                                    }
                                    continue;
                                }
                                const shaped = shapeWithInstance(
                                    ctx.instance,
                                    text
                                );
                                if (shaped.length !== 2) {
                                    continue;
                                }
                                marks[
                                    `${base.name}+${mark.name}@${ctx.locKey}`
                                ] = [
                                    shaped[0].gid,
                                    shaped[1].gid,
                                    shaped[1].dx,
                                    shaped[1].dy
                                ];
                            }
                        }
                    }
                    storeTableCache(tableCache.marks, marksCacheKey, marks);
                }

                // Kerning: every pair of glyphs that have a codepoint, in
                // logical order (an Arabic pair's first glyph is on the right),
                // as the shaped advances minus the glyphs' own.
                const kernGlyphEntries = glyphs
                    .filter(
                        (glyph: any) =>
                            glyph.category !== 'Mark' && glyph.codepoints.length
                    )
                    .map((glyph: any) => ({
                        name: glyph.name as string,
                        char: String.fromCodePoint(glyph.codepoints[0]),
                        arabic: isArabic(glyph.codepoints[0])
                    }));
                const kerningCacheKey = hashSfntInputs(
                    ['GPOS', 'GSUB', 'GDEF', 'cmap', 'fvar', 'avar', 'maxp'],
                    JSON.stringify({
                        stations: stationLocKeys,
                        entries: kernGlyphEntries
                    })
                );
                const cachedKerning = lookupTableCache(
                    tableCache.kerning,
                    kerningCacheKey
                );
                const kerning: Record<string, [number, number]> =
                    cachedKerning ?? {};
                if (!cachedKerning) {
                    const canFastShapeKern = canFastShape;
                    for (const ctx of stationContexts) {
                        const { locKey, instance, outlineRow } = ctx;
                        for (const left of kernGlyphEntries) {
                            for (const right of kernGlyphEntries) {
                                if (left.arabic !== right.arabic) {
                                    continue;
                                }
                                if (canFastShapeKern) {
                                    const buffer = canReuseSharedBuffer
                                        ? sharedBuffer
                                        : hb.createBuffer();
                                    if (canReuseSharedBuffer) {
                                        buffer.clearContents();
                                    }
                                    buffer.addText(left.char + right.char);
                                    buffer.guessSegmentProperties();
                                    hb.shape(instance, buffer);
                                    const infos = buffer.getGlyphInfos();
                                    if (infos.length === 2) {
                                        const positions =
                                            buffer.getGlyphPositions();
                                        const gid0 = Number(infos[0].codepoint);
                                        const gid1 = Number(infos[1].codepoint);
                                        const firstGid =
                                            Number(infos[0].cluster) === 0
                                                ? gid0
                                                : Number(infos[1].cluster) === 0
                                                  ? gid1
                                                  : -1;
                                        const adv0 = outlineRow?.[gid0]
                                            ? outlineRow[gid0][1]
                                            : Number(
                                                  instance.glyphHAdvance(gid0)
                                              );
                                        const adv1 = outlineRow?.[gid1]
                                            ? outlineRow[gid1][1]
                                            : Number(
                                                  instance.glyphHAdvance(gid1)
                                              );
                                        const kern =
                                            Number(
                                                positions[0]?.x_advance ?? 0
                                            ) -
                                            adv0 +
                                            (Number(
                                                positions[1]?.x_advance ?? 0
                                            ) -
                                                adv1);
                                        kerning[
                                            `${left.name}:${right.name}@${locKey}`
                                        ] = [firstGid, kern];
                                    }
                                    if (!canReuseSharedBuffer) {
                                        buffer.destroy();
                                    }
                                    continue;
                                }
                                const shaped = shapeWithInstance(
                                    instance,
                                    left.char + right.char,
                                    undefined,
                                    true,
                                    outlineRow
                                );
                                if (shaped.length !== 2) {
                                    continue;
                                }
                                const first = shaped.find(
                                    (glyph: { cluster: number }) =>
                                        glyph.cluster === 0
                                );
                                const kern = shaped.reduce(
                                    (
                                        sum: number,
                                        glyph: { ax: number; advance: number }
                                    ) => sum + glyph.ax - glyph.advance,
                                    0
                                );
                                kerning[
                                    `${left.name}:${right.name}@${locKey}`
                                ] = [first ? first.gid : -1, kern];
                            }
                        }
                    }
                    storeTableCache(
                        tableCache.kerning,
                        kerningCacheKey,
                        kerning
                    );
                }

                const names: Record<string, string> = {};
                for (const entry of face.listNames?.() ?? []) {
                    const text = face.getName(entry.nameId, entry.language);
                    if (text && names[String(entry.nameId)] === undefined) {
                        names[String(entry.nameId)] = String(text);
                    }
                }
                const tablesCacheKey = hashSfntInputs(
                    ['OS/2', 'MVAR', 'fvar', 'avar', 'head', 'GDEF'],
                    ''
                );
                let tables = lookupTableCache(
                    tableCache.tables,
                    tablesCacheKey
                );
                if (!tables) {
                    tables = {};
                    for (const tag of [
                        'OS/2',
                        'MVAR',
                        'fvar',
                        'avar',
                        'head',
                        'GDEF'
                    ]) {
                        tables[tag] = table(tag);
                    }
                    storeTableCache(tableCache.tables, tablesCacheKey, tables);
                }
                await compileReadyPromise;
                const composites = checkCompositesNow();
                let compiledOutlines: RawFacts['compiledOutlines'];
                if (readOutlines) {
                    const editingBytes: Uint8Array | null =
                        w.fontManager?.editingFont ?? null;
                    if (!editingBytes) {
                        w.__fuzzLastShapedEditingFont = null;
                        w.__fuzzLastShapedEditing = undefined;
                        compiledOutlines = {
                            editing: null,
                            fresh: null,
                            freshHash: null,
                            seedHash: null,
                            error: 'not compiled'
                        };
                    } else {
                        const shapeOutlinesWithFont = (f: any) => {
                            const buf = canReuseSharedBuffer
                                ? sharedBuffer
                                : hb.createBuffer();
                            if (canReuseSharedBuffer) {
                                buf.clearContents();
                            }
                            buf.addText(readOutlines.text);
                            buf.guessSegmentProperties();
                            hb.shape(f, buf);
                            const shaped = buf.json().map((g: any) => ({
                                path: String(f.glyphToPath(g.g)),
                                advance: Math.round(Number(g.ax))
                            }));
                            if (!canReuseSharedBuffer) {
                                buf.destroy();
                            }
                            return shaped;
                        };
                        let editingOutlines = shapeEditingBytesCached(
                            editingBytes,
                            readOutlines,
                            () => {
                                const editingBlob = hb.createBlob(
                                    new Uint8Array(editingBytes)
                                );
                                const editingFace = hb.createFace(
                                    editingBlob,
                                    0
                                );
                                const editingFont = hb.createFont(editingFace);
                                try {
                                    editingFont.setVariations?.(
                                        readOutlines.location
                                    );
                                    return shapeOutlinesWithFont(editingFont);
                                } finally {
                                    editingFont.destroy();
                                    editingFace.destroy();
                                    editingBlob.destroy();
                                }
                            }
                        );
                        const freshOutlines = shapeOutlinesWithFont(
                            fontAt(full(readOutlines.location))
                        );
                        editingOutlines = await awaitEditingOutlinesMatchFresh(
                            editingBytes,
                            editingOutlines,
                            freshOutlines,
                            readOutlines
                        );
                        if (binaryHashPromise) {
                            await binaryHashPromise;
                        }
                        compiledOutlines = {
                            editing: editingOutlines,
                            fresh: freshOutlines,
                            freshHash: binaryHash ?? null,
                            seedHash
                        };
                    }
                }
                if (binaryHashPromise) {
                    await binaryHashPromise;
                }
                const extractedBinary = {
                    glyphNames,
                    outlines,
                    unicodes,
                    cmap,
                    gsubFeatures,
                    gsubScripts,
                    substitutions,
                    variationSamples,
                    marks,
                    kerning,
                    names,
                    tables
                };
                const sectionHashes: BinarySectionHashes = {
                    ...(outlinesCacheKey ? { outlines: outlinesCacheKey } : {}),
                    ...(cmapCacheKey ? { cmap: cmapCacheKey } : {}),
                    ...(substitutionsCacheKey
                        ? { substitutions: substitutionsCacheKey }
                        : {}),
                    ...(variationSamplesCacheKey
                        ? { variationSamples: variationSamplesCacheKey }
                        : {}),
                    ...(marksCacheKey ? { marks: marksCacheKey } : {}),
                    ...(kerningCacheKey ? { kerning: kerningCacheKey } : {}),
                    ...(tablesCacheKey ? { tables: tablesCacheKey } : {})
                };
                if (bytes && binaryHash) {
                    storeFreshEntry({
                        ...(matchedSeedCacheEntry ?? {}),
                        seedHash,
                        bytes,
                        hash: binaryHash,
                        binary: extractedBinary,
                        sectionHashes,
                        ...(readOutlines
                            ? {
                                  freshOutlinesKey: outlinesKey,
                                  freshOutlines: compiledOutlines?.fresh ?? null
                              }
                            : {})
                    });
                }
                const cachedSectionHashes: BinarySectionHashes = {};
                let hasCachedSections = false;
                const wireBinary: Record<string, unknown> = {
                    ...extractedBinary
                };
                if (knownSectionHashes) {
                    for (const key of [
                        'outlines',
                        'cmap',
                        'substitutions',
                        'variationSamples',
                        'marks',
                        'kerning',
                        'tables'
                    ] as const) {
                        const secHash = sectionHashes[key];
                        if (secHash && knownSectionHashes[key] === secHash) {
                            delete wireBinary[key];
                            cachedSectionHashes[key] = secHash;
                            hasCachedSections = true;
                        }
                    }
                }
                let outlinesDelta: BinaryOutlinesDelta | undefined;
                const prevSentOutlines = w.__fuzzLastSentBinaryOutlines as
                    | {
                          hash: string;
                          outlines: Record<
                              string,
                              | Array<[string, number]>
                              | Record<number, [string, number]>
                          >;
                      }
                    | undefined;
                if (
                    !cachedSectionHashes.outlines &&
                    outlinesCacheKey &&
                    prevSentOutlines &&
                    knownSectionHashes?.outlines === prevSentOutlines.hash &&
                    prevSentOutlines.hash !== outlinesCacheKey
                ) {
                    const prevOutlines = prevSentOutlines.outlines;
                    const removedLocations: string[] = [];
                    for (const locKey of Object.keys(prevOutlines)) {
                        if (!(locKey in outlines)) {
                            removedLocations.push(locKey);
                        }
                    }
                    const deltaLocations: BinaryOutlinesDelta['locations'] = {};
                    for (const [locKey, curRow] of Object.entries(outlines)) {
                        const prevRow = prevOutlines[locKey];
                        if (Array.isArray(curRow)) {
                            const prevArr = Array.isArray(prevRow)
                                ? prevRow
                                : null;
                            const changed: Array<[number, [string, number]]> =
                                [];
                            for (let gid = 0; gid < curRow.length; gid++) {
                                const curEntry = curRow[gid];
                                const prevEntry = prevArr?.[gid];
                                if (
                                    !prevEntry ||
                                    prevEntry[0] !== curEntry[0] ||
                                    prevEntry[1] !== curEntry[1]
                                ) {
                                    changed.push([gid, curEntry]);
                                }
                            }
                            if (
                                !prevArr ||
                                prevArr.length !== curRow.length ||
                                changed.length > 0
                            ) {
                                deltaLocations[locKey] = {
                                    isArray: true,
                                    length: curRow.length,
                                    changed
                                };
                            }
                        } else {
                            const prevRec =
                                prevRow && !Array.isArray(prevRow)
                                    ? prevRow
                                    : null;
                            const changed: Array<[number, [string, number]]> =
                                [];
                            const removedGids: number[] = [];
                            for (const [gidStr, curEntry] of Object.entries(
                                curRow
                            )) {
                                const gid = Number(gidStr);
                                const prevEntry = prevRec?.[gid];
                                if (
                                    !prevEntry ||
                                    prevEntry[0] !== curEntry[0] ||
                                    prevEntry[1] !== curEntry[1]
                                ) {
                                    changed.push([gid, curEntry]);
                                }
                            }
                            if (prevRec) {
                                for (const gidStr of Object.keys(prevRec)) {
                                    if (!(gidStr in curRow)) {
                                        removedGids.push(Number(gidStr));
                                    }
                                }
                            }
                            if (
                                !prevRec ||
                                changed.length > 0 ||
                                removedGids.length > 0
                            ) {
                                deltaLocations[locKey] = {
                                    isArray: false,
                                    changed,
                                    ...(removedGids.length > 0
                                        ? { removedGids }
                                        : {})
                                };
                            }
                        }
                    }
                    delete wireBinary.outlines;
                    outlinesDelta = {
                        baseHash: prevSentOutlines.hash,
                        removedLocations,
                        locations: deltaLocations
                    };
                }
                if (outlinesCacheKey) {
                    w.__fuzzLastSentBinaryOutlines = {
                        hash: outlinesCacheKey,
                        outlines
                    };
                }
                const { wireModel, omittedModelGlyphKeys } = buildWireModel();
                const tiles = await tilesPromise;
                return {
                    binaryHash,
                    sectionHashes,
                    pendingSyncCount: readPendingSyncCountNow(),
                    ...(hasCachedSections ? { cachedSectionHashes } : {}),
                    ...(outlinesDelta ? { outlinesDelta } : {}),
                    ...(omittedModelGlyphKeys ? { omittedModelGlyphKeys } : {}),
                    memory: readWindowMemoryNow(),
                    model: wireModel,
                    binary: wireBinary as typeof extractedBinary,
                    ...(compiledOutlines ? { compiledOutlines } : {}),
                    ...(composites ? { composites } : {}),
                    ...(tiles ? { tiles } : {}),
                    ...(checkStateMachines
                        ? {
                              stateMachineIssues:
                                  readStateMachineIssuesNow(checkStateMachines)
                          }
                        : {})
                };
            } catch (error) {
                await compileReadyPromise.catch(() => {});
                const composites = checkCompositesNow();
                const tiles = await tilesPromise;
                return {
                    ...empty,
                    binaryHash,
                    memory: readWindowMemoryNow(),
                    model,
                    error:
                        error instanceof Error ? error.message : String(error),
                    ...(readOutlines
                        ? {
                              compiledOutlines: {
                                  editing: null,
                                  fresh: null,
                                  freshHash: null,
                                  seedHash,
                                  error:
                                      error instanceof Error
                                          ? error.message
                                          : String(error)
                              }
                          }
                        : {}),
                    ...(composites ? { composites } : {}),
                    ...(tiles ? { tiles } : {}),
                    ...(checkStateMachines
                        ? {
                              stateMachineIssues:
                                  readStateMachineIssuesNow(checkStateMachines)
                          }
                        : {})
                };
            } finally {
                sharedBuffer?.destroy?.();
                for (const instance of fonts) {
                    instance.destroy();
                }
                face.destroy();
                blob.destroy();
            }
        },
        {
            reuseFreshCompile: options?.reuseFreshCompile === true,
            cacheKey: FUZZ_FRESH_COMPILED_CACHE_KEY,
            readOutlines: options?.readOutlines ?? null,
            checkComposites: options?.checkComposites ?? null,
            skipBinary: options?.skipBinary === true,
            skipFreshCompile: options?.skipFreshCompile === true,
            skipSeedHash: options?.skipSeedHash === true,
            skipIfEditingFontUnchanged:
                options?.skipIfEditingFontUnchanged === true,
            onlySeedHash: options?.onlySeedHash === true,
            onlyComposites: options?.onlyComposites === true,
            onlyTiles: options?.onlyTiles === true,
            skipReadIfNotCompileReady:
                options?.skipReadIfNotCompileReady === true,
            awaitCompileReady: options?.awaitCompileReady === true,
            awaitEditingFontChangeFromPrev:
                options?.awaitEditingFontChangeFromPrev === true,
            readTiles: options?.readTiles ?? null,
            checkStateMachines: options?.checkStateMachines ?? null,
            onlyStateMachines: options?.onlyStateMachines ?? null,
            awaitEditingOutlinesMatch:
                options?.awaitEditingOutlinesMatch ?? null,
            knownBinaryHashes: options?.knownBinaryHashes ?? null,
            knownSectionHashes: options?.knownSectionHashes ?? null,
            knownModelGlyphKeys: options?.knownModelGlyphKeys ?? null
        }
    ) as Promise<RawFacts>;
}

// ── Outline geometry ─────────────────────────────────────────────────

export type ContourSummary = {
    area: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
};

type Segment =
    | { kind: 'line'; p0: Point; p1: Point }
    | { kind: 'quad'; p0: Point; c: Point; p1: Point }
    | { kind: 'cubic'; p0: Point; c0: Point; c1: Point; p1: Point };

function segmentArea(segment: Segment): number {
    // Twice the signed area contribution (shoelace, exact for curves).
    const { p0, p1 } = segment;
    if (segment.kind === 'line') {
        return p0.x * p1.y - p1.x * p0.y;
    }
    if (segment.kind === 'quad') {
        const { c } = segment;
        return (
            (2 / 3) * (p0.x * c.y - c.x * p0.y) +
            (2 / 3) * (c.x * p1.y - p1.x * c.y) +
            (1 / 3) * (p0.x * p1.y - p1.x * p0.y)
        );
    }
    const { c0, c1 } = segment;
    const cross = (a: Point, b: Point) => a.x * b.y - b.x * a.y;
    return (
        (6 * cross(p0, c0) +
            3 * cross(p0, c1) +
            1 * cross(p0, p1) +
            3 * cross(c0, c1) +
            3 * cross(c0, p1) +
            6 * cross(c1, p1)) /
        10
    );
}

function extend(box: ContourSummary, point: Point) {
    box.minX = Math.min(box.minX, point.x);
    box.minY = Math.min(box.minY, point.y);
    box.maxX = Math.max(box.maxX, point.x);
    box.maxY = Math.max(box.maxY, point.y);
}

function segmentBounds(segment: Segment, box: ContourSummary) {
    extend(box, segment.p0);
    extend(box, segment.p1);
    const at = (t: number): Point => {
        const u = 1 - t;
        if (segment.kind === 'quad') {
            return {
                x:
                    u * u * segment.p0.x +
                    2 * u * t * segment.c.x +
                    t * t * segment.p1.x,
                y:
                    u * u * segment.p0.y +
                    2 * u * t * segment.c.y +
                    t * t * segment.p1.y
            };
        }
        if (segment.kind === 'cubic') {
            const { p0, c0, c1, p1 } = segment;
            return {
                x:
                    u * u * u * p0.x +
                    3 * u * u * t * c0.x +
                    3 * u * t * t * c1.x +
                    t * t * t * p1.x,
                y:
                    u * u * u * p0.y +
                    3 * u * u * t * c0.y +
                    3 * u * t * t * c1.y +
                    t * t * t * p1.y
            };
        }
        return segment.p0;
    };
    const roots = (a: number, b: number, c: number): number[] => {
        // Roots of a t² + b t + c in (0, 1).
        if (Math.abs(a) < 1e-12) {
            return Math.abs(b) < 1e-12 ? [] : [-c / b];
        }
        const disc = b * b - 4 * a * c;
        if (disc < 0) return [];
        const sq = Math.sqrt(disc);
        return [(-b + sq) / (2 * a), (-b - sq) / (2 * a)];
    };
    let ts: number[] = [];
    if (segment.kind === 'quad') {
        const { p0, c, p1 } = segment;
        for (const axis of ['x', 'y'] as const) {
            const denominator = p0[axis] - 2 * c[axis] + p1[axis];
            if (Math.abs(denominator) > 1e-12) {
                ts.push((p0[axis] - c[axis]) / denominator);
            }
        }
    } else if (segment.kind === 'cubic') {
        const { p0, c0, c1, p1 } = segment;
        for (const axis of ['x', 'y'] as const) {
            const a = -p0[axis] + 3 * c0[axis] - 3 * c1[axis] + p1[axis];
            const b = 2 * (p0[axis] - 2 * c0[axis] + c1[axis]);
            const c = c0[axis] - p0[axis];
            ts = ts.concat(roots(a, b, c));
        }
    }
    for (const t of ts) {
        if (t > 0 && t < 1) {
            extend(box, at(t));
        }
    }
}

function summarize(segments: Segment[]): ContourSummary | null {
    if (!segments.length) {
        return null;
    }
    const box: ContourSummary = {
        area: 0,
        minX: Infinity,
        minY: Infinity,
        maxX: -Infinity,
        maxY: -Infinity
    };
    let twice = 0;
    for (const segment of segments) {
        twice += segmentArea(segment);
        segmentBounds(segment, box);
    }
    box.area = twice / 2;
    return box;
}

/**
 * Contours of a model path list (babelfont nodes: Move, Line, OffCurve,
 * Curve, QCurve). Open paths count as closed, as the compiler closes them.
 */
export function modelContours(paths: ModelPath[]): ContourSummary[] {
    const applyCompTransform = (
        nodes: ModelNode[],
        affine?: [number, number, number, number, number, number]
    ): ModelNode[] => {
        if (!affine) return nodes;
        const [a, b, c, d, tx, ty] = affine;
        return nodes.map((n) => {
            const x = Number(n.x);
            const y = Number(n.y);
            return {
                ...n,
                x: a * x + c * y + tx,
                y: b * x + d * y + ty
            };
        });
    };
    const expandedPaths: ModelPath[] = [];
    for (const path of paths) {
        const rawNodes = path.nodes ?? [];
        const stroked =
            path.format_specific && rawNodes.length >= 2
                ? expandStrokedModelPathNode(path)
                : null;
        if (stroked && stroked.length > 0) {
            for (const contour of stroked) {
                expandedPaths.push({
                    nodes: applyCompTransform(
                        contour.nodes,
                        path.componentTransform
                    ),
                    closed: contour.closed,
                    ...(path.decomposedNegativeDet
                        ? { decomposedNegativeDet: true }
                        : {})
                });
            }
        } else if (path.componentTransform) {
            expandedPaths.push({
                ...path,
                nodes: applyCompTransform(rawNodes, path.componentTransform)
            });
        } else {
            expandedPaths.push(path);
        }
    }
    const result: ContourSummary[] = [];
    for (const path of expandedPaths) {
        const nodes = (path.nodes ?? []).map((node) => ({
            x: Number(node.x),
            y: Number(node.y),
            type: String(node.nodetype ?? 'Line').toLowerCase()
        }));
        if (!nodes.length) continue;
        const start = nodes.findIndex((node) => node.type !== 'offcurve');
        if (start < 0) continue;
        const ordered = [...nodes.slice(start), ...nodes.slice(0, start)];
        const segments: Segment[] = [];
        let current: Point = ordered[0];
        let offs: Point[] = [];
        const visit = [...ordered.slice(1), ordered[0]];
        for (const node of visit) {
            if (node.type === 'offcurve') {
                offs.push(node);
                continue;
            }
            if (node.type === 'curve' && offs.length === 2) {
                segments.push({
                    kind: 'cubic',
                    p0: current,
                    c0: offs[0],
                    c1: offs[1],
                    p1: node
                });
            } else if (offs.length) {
                // Quadratic spline: implied on-curve points between offs.
                let p0 = current;
                for (let index = 0; index < offs.length; index += 1) {
                    const c = offs[index];
                    const p1 =
                        index === offs.length - 1
                            ? node
                            : {
                                  x: (c.x + offs[index + 1].x) / 2,
                                  y: (c.y + offs[index + 1].y) / 2
                              };
                    segments.push({ kind: 'quad', p0, c, p1 });
                    p0 = p1;
                }
            } else if (node.x !== current.x || node.y !== current.y) {
                segments.push({ kind: 'line', p0: current, p1: node });
            }
            current = node;
            offs = [];
        }
        const summary = summarize(segments);
        if (summary) {
            if (path.decomposedNegativeDet) {
                summary.area = -summary.area;
            }
            result.push(summary);
        }
    }
    return result;
}

const SVG_CONTOURS_LRU_MAX = 4096;
const svgContoursCache = new Map<string, ContourSummary[]>();

/** Contours of an SVG path from HarfBuzz (M, L, Q, C, Z). */
export function svgContours(path: string): ContourSummary[] {
    const cached = svgContoursCache.get(path);
    if (cached !== undefined) {
        svgContoursCache.delete(path);
        svgContoursCache.set(path, cached);
        return cached.slice();
    }
    const result: ContourSummary[] = [];
    const tokens = path.match(/[MLQCZ]|-?\d*\.?\d+(?:e-?\d+)?/gi) ?? [];
    let index = 0;
    const number = () => Number(tokens[index++]);
    let segments: Segment[] = [];
    let start: Point | null = null;
    let current: Point = { x: 0, y: 0 };
    const close = () => {
        if (start && (current.x !== start.x || current.y !== start.y)) {
            segments.push({ kind: 'line', p0: current, p1: start });
        }
        const summary = summarize(segments);
        if (summary) result.push(summary);
        segments = [];
        start = null;
    };
    while (index < tokens.length) {
        const command = tokens[index++].toUpperCase();
        if (command === 'M') {
            if (segments.length) close();
            current = { x: number(), y: number() };
            start = current;
        } else if (command === 'L') {
            const p1 = { x: number(), y: number() };
            segments.push({ kind: 'line', p0: current, p1 });
            current = p1;
        } else if (command === 'Q') {
            const c = { x: number(), y: number() };
            const p1 = { x: number(), y: number() };
            segments.push({ kind: 'quad', p0: current, c, p1 });
            current = p1;
        } else if (command === 'C') {
            const c0 = { x: number(), y: number() };
            const c1 = { x: number(), y: number() };
            const p1 = { x: number(), y: number() };
            segments.push({ kind: 'cubic', p0: current, c0, c1, p1 });
            current = p1;
        } else if (command === 'Z') {
            close();
        }
    }
    if (segments.length) close();
    if (svgContoursCache.size >= SVG_CONTOURS_LRU_MAX) {
        const oldestKey = svgContoursCache.keys().next().value;
        if (oldestKey !== undefined) {
            svgContoursCache.delete(oldestKey);
        }
    }
    svgContoursCache.set(path, result);
    return result.slice();
}

const BOUNDS_TOLERANCE = 2;

function contourTolerance(contour: ContourSummary): number {
    // Rounding to whole units moves each edge by up to half a unit, and the
    // quadratic approximation by up to one: about the perimeter times that.
    const perimeter =
        2 * (contour.maxX - contour.minX + (contour.maxY - contour.minY));
    return perimeter * 1.5 + Math.abs(contour.area) * 0.01 + 4;
}

/**
 * Match model contours to binary contours. The compiler reverses contour
 * direction for TrueType, so a binary area is the negated model area.
 * Returns what does not match, empty when all do.
 */
export function compareContours(
    expected: ContourSummary[],
    actual: ContourSummary[]
): string[] {
    const problems: string[] = [];
    // Degenerate contours (no area, a point or a line) draw nothing.
    // Keep self-intersecting zero-area figures (e.g. a bowtie) only when they
    // span more than BOUNDS_TOLERANCE on both axes, so a collapsed point
    // jittered by gvar/quadratic rounding (area 0, ≤ BOUNDS_TOLERANCE) or an
    // axis-aligned collinear line is never misclassified as drawn (FH-167).
    const drawn = (contour: ContourSummary) =>
        Math.abs(contour.area) > 0.5 ||
        (contour.maxX - contour.minX > BOUNDS_TOLERANCE &&
            contour.maxY - contour.minY > BOUNDS_TOLERANCE);
    const wanted: ContourSummary[] = [];
    const droppedModel: ContourSummary[] = [];
    for (const contour of expected) {
        if (drawn(contour)) {
            wanted.push(contour);
        } else {
            droppedModel.push(contour);
        }
    }
    const left: ContourSummary[] = [];
    const droppedActual: ContourSummary[] = [];
    for (const contour of actual) {
        if (drawn(contour)) {
            left.push(contour);
        } else {
            droppedActual.push(contour);
        }
    }
    const matches = (contour: ContourSummary, candidate: ContourSummary) =>
        Math.abs(candidate.minX - contour.minX) <= BOUNDS_TOLERANCE &&
        Math.abs(candidate.minY - contour.minY) <= BOUNDS_TOLERANCE &&
        Math.abs(candidate.maxX - contour.maxX) <= BOUNDS_TOLERANCE &&
        Math.abs(candidate.maxY - contour.maxY) <= BOUNDS_TOLERANCE &&
        Math.abs(candidate.area - -contour.area) <= contourTolerance(contour);
    const unmatched = [...left];
    const missingProblems: string[] = [];
    let matchedDroppedActual = 0;
    for (const contour of wanted) {
        const index = unmatched.findIndex((candidate) =>
            matches(contour, candidate)
        );
        if (index < 0) {
            // Mirror of FH-167b: a sub-unit thin model sliver (e.g. an
            // interpolated station contour with min(dx, dy) <= BOUNDS_TOLERANCE
            // and small non-zero float area) can round to zero-area collinear
            // integer FUnits in glyf/gvar. Match it back to the corresponding
            // dropped binary contour so truly missing contours still fail (FH-190b).
            const dx = contour.maxX - contour.minX;
            const dy = contour.maxY - contour.minY;
            const droppedIdx =
                Math.min(dx, dy) <= BOUNDS_TOLERANCE
                    ? droppedActual.findIndex((dropped) =>
                          matches(contour, dropped)
                      )
                    : -1;
            if (droppedIdx >= 0) {
                droppedActual.splice(droppedIdx, 1);
                matchedDroppedActual += 1;
            } else {
                missingProblems.push(
                    `no contour like model [${Math.round(contour.minX)} ${Math.round(contour.minY)} ${Math.round(contour.maxX)} ${Math.round(contour.maxY)}] area ${Math.round(contour.area)}`
                );
            }
        } else {
            unmatched.splice(index, 1);
        }
    }
    // A degenerate model contour (e.g. a collinear line with area 0) can jitter
    // by sub-unit gvar/quadratic rounding into a thin sliver (area > 0.5, min
    // extent <= BOUNDS_TOLERANCE). Match such unmatched binary slivers back to
    // their corresponding dropped model contour so real extra contours still
    // fail (FH-167b).
    let matchedDropped = 0;
    if (unmatched.length > 0 && droppedModel.length > 0) {
        for (let i = unmatched.length - 1; i >= 0; i -= 1) {
            const candidate = unmatched[i];
            const dx = candidate.maxX - candidate.minX;
            const dy = candidate.maxY - candidate.minY;
            if (Math.min(dx, dy) > BOUNDS_TOLERANCE) continue;
            const droppedIndex = droppedModel.findIndex((dropped) =>
                matches(dropped, candidate)
            );
            if (droppedIndex >= 0) {
                droppedModel.splice(droppedIndex, 1);
                unmatched.splice(i, 1);
                matchedDropped += 1;
            }
        }
    }
    const effectiveWantedCount = wanted.length - matchedDroppedActual;
    const effectiveLeftCount = left.length - matchedDropped;
    if (effectiveWantedCount !== effectiveLeftCount) {
        problems.push(
            `${effectiveLeftCount} contours, model has ${effectiveWantedCount}`
        );
    }
    problems.push(...missingProblems);
    for (const contour of unmatched) {
        problems.push(
            `extra contour [${contour.minX} ${contour.minY} ${contour.maxX} ${contour.maxY}] area ${Math.round(contour.area)}`
        );
    }
    return problems;
}

/** A compact, comparable form of contours, for the per-edit change check. */
export function contourSignature(contours: ContourSummary[]): string {
    return contours
        .map(
            (contour) =>
                `${Math.round(contour.minX)},${Math.round(contour.minY)},${Math.round(contour.maxX)},${Math.round(contour.maxY)},${Math.round(contour.area)}`
        )
        .sort()
        .join(';');
}

// ── Table parsers ────────────────────────────────────────────────────

function bytesOf(base64: string | null | undefined): DataView | null {
    if (!base64) return null;
    const binary = Buffer.from(base64, 'base64');
    return new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
}

/** GDEF glyph classes by glyph id (1 base, 2 ligature, 3 mark, 4 component). */
export function parseGdefClasses(base64: string | null): Map<number, number> {
    const classes = new Map<number, number>();
    const view = bytesOf(base64);
    if (!view || view.byteLength < 6) return classes;
    const offset = view.getUint16(4);
    if (!offset) return classes;
    const format = view.getUint16(offset);
    if (format === 1) {
        const startGlyph = view.getUint16(offset + 2);
        const count = view.getUint16(offset + 4);
        for (let index = 0; index < count; index += 1) {
            classes.set(
                startGlyph + index,
                view.getUint16(offset + 6 + index * 2)
            );
        }
    } else if (format === 2) {
        const count = view.getUint16(offset + 2);
        for (let index = 0; index < count; index += 1) {
            const record = offset + 4 + index * 6;
            const start = view.getUint16(record);
            const end = view.getUint16(record + 2);
            const value = view.getUint16(record + 4);
            for (let gid = start; gid <= end; gid += 1) classes.set(gid, value);
        }
    }
    return classes;
}

export type FvarFacts = {
    axes: Array<{
        tag: string;
        min: number;
        default: number;
        max: number;
        hidden: boolean;
    }>;
    instances: Array<{ nameId: number; coordinates: Location }>;
};

export function parseFvar(base64: string | null): FvarFacts {
    const view = bytesOf(base64);
    const result: FvarFacts = { axes: [], instances: [] };
    if (!view || view.byteLength < 16) return result;
    const axesOffset = view.getUint16(4);
    const axisCount = view.getUint16(8);
    const axisSize = view.getUint16(10);
    const instanceCount = view.getUint16(12);
    const instanceSize = view.getUint16(14);
    const fixed = (at: number) => view.getInt32(at) / 65536;
    for (let index = 0; index < axisCount; index += 1) {
        const at = axesOffset + index * axisSize;
        const flags = axisSize >= 18 ? view.getUint16(at + 16) : 0;
        result.axes.push({
            tag: String.fromCharCode(
                view.getUint8(at),
                view.getUint8(at + 1),
                view.getUint8(at + 2),
                view.getUint8(at + 3)
            ),
            min: fixed(at + 4),
            default: fixed(at + 8),
            max: fixed(at + 12),
            hidden: (flags & 0x0001) !== 0
        });
    }
    const instancesOffset = axesOffset + axisCount * axisSize;
    for (let index = 0; index < instanceCount; index += 1) {
        const at = instancesOffset + index * instanceSize;
        const coordinates: Location = {};
        result.axes.forEach((axis, axisIndex) => {
            coordinates[axis.tag] = fixed(at + 4 + axisIndex * 4);
        });
        result.instances.push({ nameId: view.getUint16(at), coordinates });
    }
    return result;
}

/**
 * Parse OpenType `avar` v1.0 segment maps: one array of `[from, to]` F2DOT14
 * normalized coordinate pairs per axis, or `null` if absent/unreadable.
 */
export function parseAvar(
    base64: string | null | undefined
): Array<Array<[number, number]>> | null {
    const view = bytesOf(base64);
    if (!view || view.byteLength < 8) return null;
    const axisCount = view.getUint16(6);
    let offset = 8;
    const maps: Array<Array<[number, number]>> = [];
    for (let axis = 0; axis < axisCount; axis += 1) {
        if (offset + 2 > view.byteLength) return null;
        const pairCount = view.getUint16(offset);
        offset += 2;
        if (offset + pairCount * 4 > view.byteLength) return null;
        const pairs: Array<[number, number]> = [];
        for (let i = 0; i < pairCount; i += 1) {
            const from = view.getInt16(offset) / 16384;
            const to = view.getInt16(offset + 2) / 16384;
            offset += 4;
            pairs.push([from, to]);
        }
        maps.push(pairs);
    }
    return maps;
}

export function normalize(
    location: Location,
    axes: Array<{ tag: string; min: number; default: number; max: number }>
): number[] {
    return axes.map((axis) => {
        const value = location[axis.tag] ?? axis.default;
        if (value === axis.default) return 0;
        if (value < axis.default) {
            return axis.default === axis.min
                ? 0
                : Math.max(
                      -1,
                      (value - axis.default) / (axis.default - axis.min)
                  );
        }
        return axis.max === axis.default
            ? 0
            : Math.min(1, (value - axis.default) / (axis.max - axis.default));
    });
}

/**
 * MVAR deltas at a normalized location, by value tag: what the variable
 * font adds to its default metrics there.
 */
export function mvarDeltas(
    base64: string | null,
    coords: number[]
): Record<string, number> {
    const view = bytesOf(base64);
    const deltas: Record<string, number> = {};
    if (!view || view.byteLength < 12) return deltas;
    const recordSize = view.getUint16(6);
    const recordCount = view.getUint16(8);
    const storeOffset = view.getUint16(10);
    if (!storeOffset) return deltas;
    const regionListOffset = storeOffset + view.getUint32(storeOffset + 2);
    const dataCount = view.getUint16(storeOffset + 6);
    const axisCount = view.getUint16(regionListOffset);
    const regionCount = view.getUint16(regionListOffset + 2);
    const f2dot14 = (at: number) => view.getInt16(at) / 16384;
    const scalars: number[] = [];
    for (let region = 0; region < regionCount; region += 1) {
        let scalar = 1;
        for (let axis = 0; axis < axisCount; axis += 1) {
            const at = regionListOffset + 4 + (region * axisCount + axis) * 6;
            const start = f2dot14(at);
            const peak = f2dot14(at + 2);
            const end = f2dot14(at + 4);
            const coord = coords[axis] ?? 0;
            if (peak === 0 || coord === peak) continue;
            if (
                coord <= Math.min(start, peak) ||
                coord >= Math.max(end, peak) ||
                (start < 0 && end > 0)
            ) {
                scalar = 0;
                break;
            }
            scalar *=
                coord < peak
                    ? (coord - start) / (peak - start)
                    : (end - coord) / (end - peak);
        }
        scalars.push(scalar);
    }
    const dataOffsets: number[] = [];
    for (let index = 0; index < dataCount; index += 1) {
        dataOffsets.push(
            storeOffset + view.getUint32(storeOffset + 8 + index * 4)
        );
    }
    const deltaFor = (outer: number, inner: number): number => {
        const at = dataOffsets[outer];
        if (at === undefined) return 0;
        const itemCount = view.getUint16(at);
        const wordDeltaCount = view.getUint16(at + 2);
        const regionIndexCount = view.getUint16(at + 4);
        if (inner >= itemCount) return 0;
        const regions: number[] = [];
        for (let index = 0; index < regionIndexCount; index += 1) {
            regions.push(view.getUint16(at + 6 + index * 2));
        }
        const longWords = (wordDeltaCount & 0x8000) !== 0;
        const wordCount = wordDeltaCount & 0x7fff;
        const wordSize = longWords ? 4 : 2;
        const smallSize = longWords ? 2 : 1;
        const rowSize =
            wordCount * wordSize + (regionIndexCount - wordCount) * smallSize;
        let cursor = at + 6 + regionIndexCount * 2 + inner * rowSize;
        let total = 0;
        for (let index = 0; index < regionIndexCount; index += 1) {
            let delta: number;
            if (index < wordCount) {
                delta = longWords
                    ? view.getInt32(cursor)
                    : view.getInt16(cursor);
                cursor += wordSize;
            } else {
                delta = longWords
                    ? view.getInt16(cursor)
                    : view.getInt8(cursor);
                cursor += smallSize;
            }
            total += delta * (scalars[regions[index]] ?? 0);
        }
        return total;
    };
    for (let index = 0; index < recordCount; index += 1) {
        const at = 12 + index * recordSize;
        const tag = String.fromCharCode(
            view.getUint8(at),
            view.getUint8(at + 1),
            view.getUint8(at + 2),
            view.getUint8(at + 3)
        );
        deltas[tag] = deltaFor(view.getUint16(at + 4), view.getUint16(at + 6));
    }
    return deltas;
}

export type Os2Facts = {
    typoAscender: number;
    typoDescender: number;
    xHeight: number;
    capHeight: number;
    vendor: string;
    panose: number[];
};

export function parseOs2(base64: string | null): Os2Facts | null {
    const view = bytesOf(base64);
    if (!view || view.byteLength < 90) return null;
    return {
        typoAscender: view.getInt16(68),
        typoDescender: view.getInt16(70),
        xHeight: view.getInt16(86),
        capHeight: view.getInt16(88),
        vendor: String.fromCharCode(
            view.getUint8(58),
            view.getUint8(59),
            view.getUint8(60),
            view.getUint8(61)
        ),
        panose: Array.from({ length: 10 }, (_, i) => view.getUint8(32 + i))
    };
}

export function parseHeadRevision(base64: string | null): number | null {
    const view = bytesOf(base64);
    return view && view.byteLength >= 8 ? view.getInt32(4) / 65536 : null;
}

export function parseHeadUnitsPerEm(base64: string | null): number | null {
    const view = bytesOf(base64);
    return view && view.byteLength >= 20 ? view.getUint16(18) : null;
}

// ── The comparison ───────────────────────────────────────────────────

/** Binary names the compiler gives glyphs without a production name. */
export function defaultBinaryNames(raw: RawFacts): Record<string, string> {
    // The binary keeps the model's glyph order after .notdef.
    const names: Record<string, string> = {};
    const exported = raw.model.glyphs.map((glyph) => glyph.name);
    const order =
        exported[0] === '.notdef' ? exported : ['.notdef', ...exported];
    order.forEach((name, gid) => {
        const glyph = raw.model.glyphs.find((entry) => entry.name === name);
        if (glyph?.productionName) return;
        const binaryName = raw.binary.glyphNames[gid];
        if (binaryName) names[name] = binaryName;
    });
    return names;
}

/**
 * Category facts: what the compiled font says, per area, so a step can
 * check that its edit changed the part it should (see confirmEditChanged).
 */
export type BinaryDigest = {
    glyphSet: string;
    glyphs: Record<string, string>;
    marks: string;
    kerning: string;
    cmap: string;
    gdef: string;
    gsub: string;
    metrics: string;
    names: string;
    instances: string;
    variations: Record<string, string>;
};

function hashSvgPath(path: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < path.length; i++) {
        hash ^= path.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

const SVG_PATH_ANALYSIS_CACHE_MAX = 512;
const svgPathAnalysisCache = new Map<
    string,
    { contours: ContourSummary[]; sig: string; hash: string }
>();

function analyzeSvgPath(path: string): {
    contours: ContourSummary[];
    sig: string;
    hash: string;
} {
    const hit = svgPathAnalysisCache.get(path);
    if (hit) {
        svgPathAnalysisCache.delete(path);
        svgPathAnalysisCache.set(path, hit);
        return hit;
    }
    const contours = svgContours(path);
    const entry = {
        contours,
        sig: contourSignature(contours),
        hash: hashSvgPath(path)
    };
    svgPathAnalysisCache.set(path, entry);
    if (svgPathAnalysisCache.size > SVG_PATH_ANALYSIS_CACHE_MAX) {
        const oldest = svgPathAnalysisCache.keys().next().value;
        if (oldest !== undefined) {
            svgPathAnalysisCache.delete(oldest);
        }
    }
    return entry;
}

const MODEL_CONTOURS_CACHE_MAX = 512;
const modelContoursCache = new Map<string, ContourSummary[]>();

// FS-27: 2048-entry Node LRU caching only zero-problem (pathsKey, svgPath) pairs.
const PASSED_CONTOUR_PAIRS_MAX = 2048;
const passedContourPairs = new Map<string, true>();

function compareContoursCached(
    drawing: ModelDrawingFacts,
    svgPath: string,
    actual: ContourSummary[]
): string[] {
    if (!drawing.paths) return [];
    const pairKey = drawing.pathsKey ? `${drawing.pathsKey}\0${svgPath}` : null;
    if (pairKey && passedContourPairs.has(pairKey)) {
        passedContourPairs.delete(pairKey);
        passedContourPairs.set(pairKey, true);
        return [];
    }
    const probs = compareContours(
        cachedModelContours(drawing.paths, drawing.pathsKey),
        actual
    );
    if (probs.length === 0 && pairKey) {
        if (passedContourPairs.size >= PASSED_CONTOUR_PAIRS_MAX) {
            const oldest = passedContourPairs.keys().next().value;
            if (oldest !== undefined) {
                passedContourPairs.delete(oldest);
            }
        }
        passedContourPairs.set(pairKey, true);
    }
    return probs;
}

function cachedModelContours(
    paths: ModelPath[],
    pathsKey?: string
): ContourSummary[] {
    const key = pathsKey ?? JSON.stringify(paths);
    const hit = modelContoursCache.get(key);
    if (hit) {
        modelContoursCache.delete(key);
        modelContoursCache.set(key, hit);
        return hit;
    }
    const contours = modelContours(paths);
    modelContoursCache.set(key, contours);
    if (modelContoursCache.size > MODEL_CONTOURS_CACHE_MAX) {
        const oldest = modelContoursCache.keys().next().value;
        if (oldest !== undefined) {
            modelContoursCache.delete(oldest);
        }
    }
    return contours;
}

export function compareBinaryWithModel(
    raw: RawFacts,
    defaults: Record<string, string>
): { problems: string[]; digest: BinaryDigest } {
    const problems: string[] = [];
    const { model, binary } = raw;
    const digest: BinaryDigest = {
        glyphSet: binary.glyphNames.join(' '),
        glyphs: {},
        marks: '',
        kerning: '',
        cmap: '',
        gdef: '',
        gsub: '',
        metrics: '',
        names: '',
        instances: '',
        variations: {}
    };
    if (raw.error) {
        return {
            problems: [`could not read the compiled font: ${raw.error}`],
            digest
        };
    }
    const gidOf = new Map<string, number>();
    binary.glyphNames.forEach((name, gid) => {
        if (!gidOf.has(name)) gidOf.set(name, gid);
    });
    const binaryName = (glyph: ModelGlyphFacts) =>
        glyph.productionName ?? defaults[glyph.name] ?? glyph.name;
    const glyphByName = new Map(
        model.glyphs.map((glyph) => [glyph.name, glyph])
    );
    const gidOfGlyph = (name: string) => {
        const glyph = glyphByName.get(name);
        return glyph ? gidOf.get(binaryName(glyph)) : undefined;
    };

    // The glyph set: every exported glyph, under its binary name, plus one
    // glyph per variation (the compiler adds it, swapped in by rvrn).
    const variationGlyphs = model.glyphs.reduce(
        (count, glyph) => count + glyph.variations.length,
        0
    );
    const expectedCount =
        model.glyphs.length +
        (model.glyphs[0]?.name === '.notdef' ? 0 : 1) +
        variationGlyphs;
    if (binary.glyphNames.length !== expectedCount) {
        problems.push(
            `glyph count ${binary.glyphNames.length}, model exports ${expectedCount}`
        );
    }
    for (const glyph of model.glyphs) {
        if (gidOfGlyph(glyph.name) === undefined) {
            problems.push(
                `${glyph.name}: not in the compiled font as “${binaryName(glyph)}”`
            );
        }
    }

    // OpenType rounding (`write_fonts::round::OtRound`): `floor(x + 0.5)`.
    // `fontbe` rounds every source width with `ot_round()` before building
    // `hmtx` (`metrics_and_limits.rs`) and `HVAR` (`metric_variations.rs`),
    // then rounds each `HVAR` region's `i16` delta with `ot_round()`. At the
    // default location only `hmtx = max(0, otRound(width))` applies; elsewhere
    // each active region's delta rounding (±0.5) plus HarfBuzz's runtime
    // `HVAR` delta rounding (±0.5) can move the integer advance by up to 1
    // unit from `otRound(width)` (e.g. seed 76004: `M1=352, M2=515`, free
    // drawing at `slnt=-6, wght=500` with `width=448.75` → `otRound=449`,
    // residual delta `449 - (352 + 0.5*163) = 15.5 → 16`, HarfBuzz
    // `352 + round(81.5 + 16) = 450`: `|450 - 449| = 1`, though `1.25` from
    // the unrounded `448.75`).
    const otRound = (value: number): number => Math.floor(value + 0.5);
    const isDefault = (location: Location) =>
        model.axes.every(
            (axis) => (location[axis.tag] ?? axis.default) === axis.default
        );
    const advanceTolerance = (location: Location) =>
        isDefault(location) ? 0 : 1;
    // OpenType `hmtx.advanceWidth` is `uint16 >= 0`: when a glyph's default
    // station has a negative model width, `fontc` clamps `hmtx` to 0 while
    // `HVAR` stores deltas relative to the unclamped `ot_round` default,
    // shifting every non-default location by `-otRound(defaultWidth)` (seed 47001).
    const defaultClampShiftFor = (
        stations: Record<string, ModelDrawingFacts>,
        nonspacing: boolean | undefined
    ): number => {
        if (nonspacing) return 0;
        const defaultDrawing = Object.values(stations).find((d) =>
            isDefault(d.location)
        );
        if (!defaultDrawing) return 0;
        const roundedDefault = otRound(defaultDrawing.width);
        return roundedDefault < 0 ? -roundedDefault : 0;
    };

    // Outlines and advances at every station and free drawing.
    for (const glyph of model.glyphs) {
        const gid = gidOfGlyph(glyph.name);
        if (gid === undefined) continue;
        const defaultClampShift = defaultClampShiftFor(
            glyph.stations,
            glyph.nonspacing
        );
        const parts: string[] = [];
        const check = (label: string, drawing: ModelDrawingFacts) => {
            const row = binary.outlines[locationKey(drawing.location)];
            if (!row) return;
            const [path, advance] = row[gid] ?? ['', 0];
            const { contours: actual, sig, hash } = analyzeSvgPath(path);
            parts.push(`${label}:${advance}:${sig}#${hash}`);
            const width = glyph.nonspacing ? 0 : drawing.width;
            const expectedAdvance = Math.max(
                0,
                otRound(width) + defaultClampShift
            );
            if (
                Math.abs(advance - expectedAdvance) >
                advanceTolerance(drawing.location)
            ) {
                problems.push(
                    `${glyph.name} ${label}: advance ${advance}, model width ${width}`
                );
            }
            if (drawing.paths) {
                for (const problem of compareContoursCached(
                    drawing,
                    path,
                    actual
                )) {
                    problems.push(`${glyph.name} ${label}: ${problem}`);
                }
            }
        };
        for (const [stationId, drawing] of Object.entries(glyph.stations)) {
            check(stationId, drawing);
        }
        for (const drawing of glyph.free) {
            check(`free ${locationKey(drawing.location)}`, drawing);
        }
        digest.glyphs[glyph.name] = parts.sort().join('|');
    }

    // Variations: inside a range the glyph shapes to its variation glyph,
    // whose outlines at the stations are the variation's drawings.
    const parsedLocationByKey = new Map<string, Location>();
    const parseSampleLocation = (sampleKey: string): Location => {
        let parsed = parsedLocationByKey.get(sampleKey);
        if (!parsed) {
            parsed = Object.fromEntries(
                sampleKey.split(',').map((pair) => {
                    const [axis, value] = pair.split('=');
                    return [axis, Number(value)];
                })
            ) as Location;
            parsedLocationByKey.set(sampleKey, parsed);
        }
        return parsed;
    };
    for (const glyph of model.glyphs) {
        const samples = binary.variationSamples[glyph.name];
        const baseGid = gidOfGlyph(glyph.name);
        if (!samples || baseGid === undefined) continue;
        const parts: string[] = [];
        const checkedVariationGids = new Map<string, string[]>();
        for (const [sampleKey, gid] of samples) {
            const location = parseSampleLocation(sampleKey);
            const activeIndex = glyph.variations.findIndex((variation) =>
                variation.rules.every(
                    (rule) =>
                        (rule.min === undefined ||
                            (location[rule.axis] ?? 0) >= rule.min) &&
                        (rule.max === undefined ||
                            (location[rule.axis] ?? 0) <= rule.max)
                )
            );
            const active =
                activeIndex >= 0 ? glyph.variations[activeIndex] : undefined;
            parts.push(`${sampleKey}:${binary.glyphNames[gid] ?? gid}`);
            if (!active) {
                if (gid !== baseGid) {
                    problems.push(
                        `${glyph.name} at ${sampleKey}: shapes to ${binary.glyphNames[gid] ?? gid}, no variation there`
                    );
                }
                continue;
            }
            if (gid === baseGid) {
                problems.push(
                    `${glyph.name} at ${sampleKey}: not swapped for its variation`
                );
                continue;
            }
            const cacheKey = `${activeIndex}:${gid}`;
            const cachedParts = checkedVariationGids.get(cacheKey);
            if (cachedParts) {
                parts.push(...cachedParts);
                continue;
            }
            const stationParts: string[] = [];
            const variationClampShift = defaultClampShiftFor(
                active.stations,
                glyph.nonspacing
            );
            for (const [stationId, drawing] of Object.entries(
                active.stations
            )) {
                const row = binary.outlines[locationKey(drawing.location)];
                if (!row) continue;
                const [path, advance] = row[gid] ?? ['', 0];
                const width = glyph.nonspacing ? 0 : drawing.width;
                const expectedAdvance = Math.max(
                    0,
                    otRound(width) + variationClampShift
                );
                if (
                    Math.abs(advance - expectedAdvance) >
                    advanceTolerance(drawing.location)
                ) {
                    problems.push(
                        `${glyph.name} variation ${stationId}: advance ${advance}, model width ${width}`
                    );
                }
                const {
                    contours: binaryContours,
                    sig,
                    hash
                } = analyzeSvgPath(path);
                if (drawing.paths) {
                    for (const problem of compareContoursCached(
                        drawing,
                        path,
                        binaryContours
                    )) {
                        problems.push(
                            `${glyph.name} variation ${stationId}: ${problem}`
                        );
                    }
                }
                stationParts.push(`${stationId}:${advance}:${sig}#${hash}`);
            }
            checkedVariationGids.set(cacheKey, stationParts);
            parts.push(...stationParts);
        }
        digest.variations[glyph.name] = parts.join('|');
    }

    // cmap: each codepoint shapes to its glyph; no codepoint left over.
    const cmapParts: string[] = [];
    const modelCodepoints = new Set<number>();
    for (const glyph of model.glyphs) {
        const gid = gidOfGlyph(glyph.name);
        for (const codepoint of glyph.codepoints) {
            modelCodepoints.add(codepoint);
            const actual = binary.cmap[String(codepoint)];
            cmapParts.push(
                `${codepoint}:${binary.glyphNames[actual] ?? actual}`
            );
            if (gid !== undefined && actual !== gid) {
                problems.push(
                    `U+${codepoint.toString(16).toUpperCase().padStart(4, '0')}: shapes to ${binary.glyphNames[actual] ?? actual}, model maps it to ${glyph.name}`
                );
            }
        }
    }
    for (const codepoint of binary.unicodes) {
        if (!modelCodepoints.has(codepoint)) {
            problems.push(
                `U+${codepoint.toString(16).toUpperCase().padStart(4, '0')}: in the compiled cmap, on no exported glyph`
            );
        }
    }
    digest.cmap = cmapParts.sort().join(' ');

    // GDEF: Mark 3, Ligature 2, everything else a base.
    const gdef = parseGdefClasses(binary.tables.GDEF ?? null);
    const gdefParts: string[] = [];
    for (const glyph of model.glyphs) {
        const gid = gidOfGlyph(glyph.name);
        if (gid === undefined || glyph.name === '.notdef') continue;
        const expected =
            glyph.category === 'Mark'
                ? 3
                : glyph.category === 'Ligature'
                  ? 2
                  : 1;
        const actual = gdef.get(gid) ?? 0;
        gdefParts.push(`${glyph.name}:${actual}`);
        if (actual !== expected) {
            problems.push(
                `${glyph.name}: GDEF class ${actual}, category ${glyph.category} wants ${expected}`
            );
        }
    }
    digest.gdef = gdefParts.join(' ');

    // Marks: attached at base anchor minus mark anchor, relative to the pen
    // after the base, when exactly one anchor pair matches; else unmoved.
    // The compiler registers marks under the declared language systems
    // only, while kerning of Latin glyphs adds a `latn` record of its own:
    // without a declared `latn`, that leaves Latin text without mark
    // positioning (fontmake does the same). Kerning of other writing
    // scripts only adds their records.
    const latnDeclared = /^\s*languagesystem\s+latn\s+\w+\s*;/m.test(
        model.languageSystems
    );
    const latinGlyphs = new Set(
        model.glyphs
            .filter((glyph) =>
                glyph.codepoints.some((codepoint) =>
                    /\p{Script=Latin}/u.test(String.fromCodePoint(codepoint))
                )
            )
            .map((glyph) => glyph.name)
    );
    const sideGlyphs = (side: string): string[] =>
        (side.startsWith('@')
            ? [
                  ...(model.firstGroups[side.slice(1)] ?? []),
                  ...(model.secondGroups[side.slice(1)] ?? [])
              ]
            : [side]
        ).filter((name) => glyphByName.has(name));
    // fontc drops a group–group pair that is 0 at every station.
    const droppedGroupPairs = new Set(
        [
            ...new Set(
                model.stations.flatMap((station) =>
                    Object.keys(station.kerning)
                )
            )
        ].filter(
            (pair) =>
                pair.split(':').every((side) => side.startsWith('@')) &&
                model.stations.every((station) => !station.kerning[pair])
        )
    );
    const hasLatinKerning = model.stations.some((station) =>
        Object.keys(station.kerning).some((pair) => {
            if (droppedGroupPairs.has(pair)) return false;
            const sides = pair.split(':').map(sideGlyphs);
            return (
                sides.length === 2 &&
                sides.every((glyphs) => glyphs.length > 0) &&
                sides.some((glyphs) =>
                    glyphs.some((name) => latinGlyphs.has(name))
                )
            );
        })
    );
    const marksReachable = latnDeclared || !hasLatinKerning;
    const markParts: string[] = [];
    for (const [pairKey, [baseGid, markGid, dx, dy]] of Object.entries(
        binary.marks
    )) {
        markParts.push(`${pairKey}:${dx},${dy}`);
        const [names, atKey] = pairKey.split('@');
        const [baseName, markName] = names.split('+');
        const base = glyphByName.get(baseName);
        const mark = glyphByName.get(markName);
        if (!base || !mark) continue;
        // Inside one of its variation's ranges the base glyph shapes to its
        // variation glyph (the variation check above verifies that glyph).
        const pairLocation = Object.fromEntries(
            (atKey ?? '')
                .split(',')
                .filter(Boolean)
                .map((pair) => {
                    const [axis, value] = pair.split('=');
                    return [axis, Number(value)];
                })
        ) as Location;
        const baseSwapped =
            baseGid !== gidOfGlyph(baseName) &&
            base.variations.some((variation) =>
                variation.rules.every(
                    (rule) =>
                        (rule.min === undefined ||
                            (pairLocation[rule.axis] ?? 0) >= rule.min) &&
                        (rule.max === undefined ||
                            (pairLocation[rule.axis] ?? 0) <= rule.max)
                )
            );
        if (baseSwapped && markGid === gidOfGlyph(markName)) {
            continue;
        }
        if (
            baseGid !== gidOfGlyph(baseName) ||
            markGid !== gidOfGlyph(markName)
        ) {
            problems.push(
                `${pairKey}: shapes to ${binary.glyphNames[baseGid]} + ${binary.glyphNames[markGid]}`
            );
            continue;
        }
        if (base.category === 'Ligature') continue;
        const station = model.stations.find(
            (entry) => locationKey(entry.location) === atKey
        );
        const baseDrawing = station && base.stations[station.id];
        const markDrawing = station && mark.stations[station.id];
        if (!baseDrawing || !markDrawing) continue;
        const pairs = markDrawing.anchors
            .filter((anchor) => anchor.name.startsWith('_'))
            .map((anchor) => ({
                mark: anchor,
                base: baseDrawing.anchors.find(
                    (candidate) => candidate.name === anchor.name.slice(1)
                )
            }))
            .filter((pair) => pair.base);
        if (pairs.length > 1) continue;
        const row = binary.outlines[atKey];
        const baseAdvance = row ? row[baseGid][1] : baseDrawing.width;
        const expected =
            pairs.length && marksReachable
                ? [
                      Math.round(
                          pairs[0].base!.x - pairs[0].mark.x - baseAdvance
                      ),
                      Math.round(pairs[0].base!.y - pairs[0].mark.y)
                  ]
                : [0, 0];
        if (Math.abs(dx - expected[0]) > 1 || Math.abs(dy - expected[1]) > 1) {
            problems.push(
                `${pairKey}: mark at (${dx}, ${dy}), anchors put it at (${expected[0]}, ${expected[1]})`
            );
        }
    }
    digest.marks = markParts.sort().join(' ');

    // Kerning: glyph pair, then glyph–group, group–glyph, group–group. A
    // station without any pair is sparse: the compiler takes its values from
    // the other stations, so it is not checked.
    // Each station resolves its own pairs: a pair it lacks falls back to its
    // group pairs, as in fontmake and fontc.
    const documentKerning = (
        stationId: string,
        candidates: string[],
        left: string,
        right: string
    ) => {
        const documents = model.documents;
        if (!documents) return '';
        const groupsIn = (all: Record<string, string[]>, name: string) =>
            Object.entries(all)
                .filter(([, members]) => (members ?? []).includes(name))
                .map(([group]) => `@${group}`)
                .join('+') || 'none';
        const pairs = documents.kerning[stationId] ?? {};
        return `; documents: groups ${groupsIn(documents.firstGroups, left)} / ${groupsIn(documents.secondGroups, right)}, pairs ${
            candidates
                .filter((candidate) => pairs[candidate] !== undefined)
                .map((candidate) => `${candidate}=${pairs[candidate]}`)
                .join(' ') || 'none'
        }`;
    };
    const buildGroupByGlyph = (groups: Record<string, string[]>) => {
        const map = new Map<string, string>();
        for (const [groupName, members] of Object.entries(groups)) {
            for (const member of members) {
                if (!map.has(member)) {
                    map.set(member, groupName);
                }
            }
        }
        return map;
    };
    const firstGroupByGlyph = buildGroupByGlyph(model.firstGroups);
    const secondGroupByGlyph = buildGroupByGlyph(model.secondGroups);
    const stationByLocationKey = new Map<
        string,
        { station: (typeof model.stations)[number]; hasKerning: boolean }
    >();
    for (const station of model.stations) {
        const locKey = locationKey(station.location);
        if (!stationByLocationKey.has(locKey)) {
            stationByLocationKey.set(locKey, {
                station,
                hasKerning: Object.keys(station.kerning).length > 0
            });
        }
    }
    // Glyphs in right-to-left kerning kern first with their left group and
    // second with their right group (glyphsLib, fontc, babelfont).
    const rtlGlyphs = new Set<string>();
    for (const station of model.stations) {
        for (const pair of station.rtlPairs ?? []) {
            const separator = pair.indexOf(':', pair.startsWith('@') ? 1 : 0);
            const sides: Array<[string, Record<string, string[]>]> = [
                [pair.slice(0, separator), model.secondGroups],
                [pair.slice(separator + 1), model.firstGroups]
            ];
            for (const [key, groups] of sides) {
                if (key.startsWith('@')) {
                    for (const member of groups[key.slice(1)] ?? [])
                        rtlGlyphs.add(member);
                } else {
                    rtlGlyphs.add(key);
                }
            }
        }
    }
    const firstGroupOf = (name: string) =>
        (rtlGlyphs.has(name) ? secondGroupByGlyph : firstGroupByGlyph).get(
            name
        );
    const secondGroupOf = (name: string) =>
        (rtlGlyphs.has(name) ? firstGroupByGlyph : secondGroupByGlyph).get(
            name
        );
    const kernParts: string[] = [];
    for (const [pairKey, [leftGid, kern]] of Object.entries(binary.kerning)) {
        kernParts.push(`${pairKey}:${kern}`);
        const [names, atKey] = pairKey.split('@');
        const [left, right] = names.split(':');
        const stationEntry = stationByLocationKey.get(atKey);
        if (!stationEntry || !stationEntry.hasKerning) continue;
        const station = stationEntry.station;
        if (leftGid !== gidOfGlyph(left)) continue;
        const leftGroup = firstGroupOf(left);
        const rightGroup = secondGroupOf(right);
        const candidates = [
            `${left}:${right}`,
            rightGroup ? `${left}:@${rightGroup}` : null,
            leftGroup ? `@${leftGroup}:${right}` : null,
            leftGroup && rightGroup ? `@${leftGroup}:@${rightGroup}` : null
        ].filter((entry): entry is string => !!entry);
        const found = candidates.find(
            (candidate) => station.kerning[candidate] !== undefined
        );
        const expected = found ? station.kerning[found] : 0;
        if (Math.abs(kern - expected) > 0.5) {
            const groups = (all: Record<string, string[]>, name: string) =>
                Object.entries(all)
                    .filter(([, members]) => members.includes(name))
                    .map(([group]) => `@${group}`)
                    .join('+') || 'none';
            problems.push(
                `kern ${left} ${right} at ${station.id}: ${kern}, model ${expected}${found ? ` (${found})` : ''}; groups ${groups(model.firstGroups, left)} / ${groups(model.secondGroups, right)}; pairs ${candidates
                    .filter(
                        (candidate) => station.kerning[candidate] !== undefined
                    )
                    .map(
                        (candidate) =>
                            `${candidate}=${station.kerning[candidate]}`
                    )
                    .join(
                        ' '
                    )}${documentKerning(station.id, candidates, left, right)}`
            );
        }
    }
    digest.kerning = kernParts.sort().join(' ');

    // GSUB: the model's features and scripts, and its simple substitutions.
    const expectedFeatures = [
        ...new Set([
            ...model.features
                .filter((feature) => /\bsub\b/.test(feature.code))
                .map((feature) => feature.tag),
            ...(variationGlyphs ? ['rvrn'] : [])
        ])
    ].sort();
    if (
        JSON.stringify(binary.gsubFeatures) !== JSON.stringify(expectedFeatures)
    ) {
        problems.push(
            `GSUB features ${binary.gsubFeatures.join(' ') || 'none'}, model ${expectedFeatures.join(' ') || 'none'}`
        );
    }
    const scripts = new Set<string>(['DFLT']);
    for (const match of model.languageSystems.matchAll(
        /^\s*languagesystem\s+(\w+)\s+\w+\s*;/gm
    )) {
        scripts.add(match[1]);
    }
    const expectedScripts = [...scripts].sort();
    if (
        expectedFeatures.length &&
        JSON.stringify(binary.gsubScripts) !== JSON.stringify(expectedScripts)
    ) {
        problems.push(
            `GSUB scripts ${binary.gsubScripts.join(' ')}, model ${expectedScripts.join(' ')}`
        );
    }
    const subParts: string[] = [];
    for (const feature of model.features) {
        for (const match of feature.code.matchAll(
            /^\s*sub\s+(\S+)\s+by\s+(\S+)\s*;/gm
        )) {
            const from = glyphByName.get(match[1]);
            const codepoint = from?.codepoints[0];
            if (codepoint === undefined) continue;
            const actual = binary.substitutions[`${feature.tag}:${codepoint}`];
            subParts.push(
                `${feature.tag}:${match[1]}:${binary.glyphNames[actual] ?? actual}`
            );
            const expected = gidOfGlyph(match[2]);
            if (expected !== undefined && actual !== expected) {
                problems.push(
                    `${feature.tag}: ${match[1]} shapes to ${binary.glyphNames[actual] ?? actual}, feature code says ${match[2]}`
                );
            }
        }
    }
    digest.gsub = `${binary.gsubFeatures.join(' ')}|${binary.gsubScripts.join(' ')}|${subParts.sort().join(' ')}`;

    // Station metrics: the default station in OS/2, the others as MVAR
    // deltas. The x-height overshoot has no place in a TrueType font.
    const os2 = parseOs2(binary.tables['OS/2'] ?? null);
    const fvar = parseFvar(binary.tables.fvar ?? null);
    const metricParts: string[] = [];
    if (os2) {
        const metricKeys: Array<[string, keyof Os2Facts, string]> = [
            ['XHeight', 'xHeight', 'xhgt'],
            ['CapHeight', 'capHeight', 'cpht'],
            ['Ascender', 'typoAscender', 'hasc'],
            ['Descender', 'typoDescender', 'hdsc']
        ];
        for (const station of model.stations) {
            const coords = normalize(
                station.location,
                fvar.axes.length ? fvar.axes : model.axes
            );
            const deltas = mvarDeltas(binary.tables.MVAR ?? null, coords);
            for (const [metric, field, tag] of metricKeys) {
                const expected = station.metrics[metric];
                if (typeof expected !== 'number') continue;
                const actual = Math.round(
                    (os2[field] as number) + (deltas[tag] ?? 0)
                );
                metricParts.push(`${station.id}:${metric}:${actual}`);
                if (Math.abs(actual - expected) > 0.5) {
                    problems.push(
                        `${metric} at ${station.id}: ${actual} in the compiled font, model ${expected}`
                    );
                }
            }
        }
    }
    digest.metrics = metricParts.join(' ');

    // Font info: designer (name 9), version (name 5 and head), vendor (OS/2).
    const designer = binary.names['9'] ?? null;
    if ((model.designer ?? null) !== designer) {
        problems.push(
            `designer “${designer ?? ''}” in the name table, model “${model.designer ?? ''}”`
        );
    }
    const version = `${model.version[0]}.${String(model.version[1]).padStart(3, '0')}`;
    if (!String(binary.names['5'] ?? '').startsWith(`Version ${version}`)) {
        problems.push(
            `version name “${binary.names['5'] ?? ''}”, model ${version}`
        );
    }
    const revision = parseHeadRevision(binary.tables.head ?? null);
    if (revision === null || Math.abs(revision - Number(version)) > 0.001) {
        problems.push(`head revision ${revision}, model ${version}`);
    }
    if (typeof model.upm === 'number' && Number.isFinite(model.upm)) {
        const upm = parseHeadUnitsPerEm(binary.tables.head ?? null);
        if (upm === null || upm !== model.upm) {
            problems.push(`head unitsPerEm ${upm}, model ${model.upm}`);
        }
    }
    if (model.vendor && os2 && os2.vendor !== model.vendor) {
        problems.push(
            `vendor “${os2.vendor}” in OS/2, model “${model.vendor}”`
        );
    }
    if (Array.isArray(model.panose) && os2) {
        if (
            model.panose.length !== 10 ||
            os2.panose.length !== 10 ||
            model.panose.some((byte, i) => os2.panose[i] !== byte)
        ) {
            problems.push(
                `panose [${os2.panose.join(',')}] in OS/2, model [${model.panose.join(',')}]`
            );
        }
    }
    digest.names = `${designer}|${binary.names['5']}|${os2?.vendor}|${revision}|${os2 ? os2.panose.join(',') : ''}`;

    // Axes: fvar axis order, min/default/max, hidden flag, and avar segment maps.
    if (binary.tables.fvar) {
        const expectedAxes = model.axes.filter((axis) => axis.min !== axis.max);
        const actualTags = fvar.axes.map((axis) => axis.tag);
        const expectedTags = expectedAxes.map((axis) => axis.tag);
        if (JSON.stringify(actualTags) !== JSON.stringify(expectedTags)) {
            problems.push(
                `fvar axes ${actualTags.join(', ') || 'none'}, model ${expectedTags.join(', ') || 'none'}`
            );
        } else {
            for (let i = 0; i < expectedAxes.length; i += 1) {
                const exp = expectedAxes[i];
                const act = fvar.axes[i];
                if (
                    Math.abs(act.min - exp.min) > 0.01 ||
                    Math.abs(act.default - exp.default) > 0.01 ||
                    Math.abs(act.max - exp.max) > 0.01
                ) {
                    problems.push(
                        `fvar axis ${exp.tag} range [${act.min}, ${act.default}, ${act.max}], model [${exp.min}, ${exp.default}, ${exp.max}]`
                    );
                }
                if (act.hidden !== Boolean(exp.hidden)) {
                    problems.push(
                        `fvar axis ${exp.tag} hidden=${act.hidden}, model ${Boolean(exp.hidden)}`
                    );
                }
            }
        }
        const avarMaps = parseAvar(binary.tables.avar);
        const norm1d = (v: number, lo: number, def: number, hi: number) => {
            if (v === def) return 0;
            if (v < def)
                return def === lo ? 0 : Math.max(-1, (v - def) / (def - lo));
            return hi === def ? 0 : Math.min(1, (v - def) / (hi - def));
        };
        for (let i = 0; i < expectedAxes.length; i += 1) {
            const exp = expectedAxes[i];
            if (!Array.isArray(exp.map) || exp.map.length < 2) {
                continue;
            }
            const sorted = [...exp.map].sort((a, b) => a[0] - b[0]);
            const dMin = sorted[0][1];
            const dMax = sorted[sorted.length - 1][1];
            const dDef =
                sorted.find(([u]) => u === exp.default)?.[1] ?? exp.default;
            const normalized = sorted.map(([u, d]): [number, number] => [
                norm1d(u, exp.min, exp.default, exp.max),
                norm1d(d, dMin, dDef, dMax)
            ]);
            const nonIdentity = normalized.filter(
                ([from, to]) => Math.abs(from - to) > 0.001
            );
            if (!nonIdentity.length) {
                continue;
            }
            const actualMap = avarMaps?.[i] ?? null;
            if (!actualMap) {
                problems.push(
                    `avar missing segment map for axis ${exp.tag} with non-identity mapping`
                );
                continue;
            }
            for (const [expFrom, expTo] of nonIdentity) {
                const matched = actualMap.some(
                    ([actFrom, actTo]) =>
                        Math.abs(actFrom - expFrom) <= 0.002 &&
                        Math.abs(actTo - expTo) <= 0.002
                );
                if (!matched) {
                    problems.push(
                        `avar axis ${exp.tag} missing mapping (${expFrom.toFixed(3)} -> ${expTo.toFixed(3)}), got ${actualMap.map(([f, t]) => `${f.toFixed(3)}->${t.toFixed(3)}`).join(', ')}`
                    );
                }
            }
        }
    }

    // Instances: fvar named instances, by name and coordinates.
    const actualInstances = fvar.instances
        .map(
            (instance) =>
                `${binary.names[String(instance.nameId)] ?? instance.nameId}@${locationKey(instance.coordinates)}`
        )
        .sort();
    const expectedInstances = model.instances
        .map((instance) => `${instance.name}@${locationKey(instance.location)}`)
        .sort();
    if (JSON.stringify(actualInstances) !== JSON.stringify(expectedInstances)) {
        problems.push(
            `named instances ${actualInstances.join(', ') || 'none'}, model ${expectedInstances.join(', ') || 'none'}`
        );
    }
    digest.instances = actualInstances.join(' ');

    return { problems, digest };
}

/**
 * After one edit, the part of the compiled font it must change, changed:
 * the check that an edit reached the binary at all, beside the comparison
 * with the model. Kinds that keep the geometry (inserting a point on a
 * line, smooth flags, opening a contour the compiler closes, decomposing,
 * feature comments and unused classes, undo) are left to that comparison.
 * A background drawing must change nothing. Null when the edit is
 * confirmed or not checked here.
 */
export function confirmEditChanged(
    edit: FuzzEdit,
    before: BinaryDigest,
    after: BinaryDigest,
    snapshotBefore: FuzzSnapshot,
    snapshotAfter: FuzzSnapshot
): string | null {
    const changed = (left: unknown, right: unknown) =>
        JSON.stringify(left) !== JSON.stringify(right);
    const glyphChanged = (glyph: string) => {
        if (
            before.glyphs[glyph] === undefined ||
            after.glyphs[glyph] === undefined
        ) {
            // Not exported before or after: the glyph set says it.
            return changed(before.glyphSet, after.glyphSet);
        }
        return changed(before.glyphs[glyph], after.glyphs[glyph]);
    };
    const glyph = 'glyph' in edit ? edit.glyph : null;
    const need = (ok: boolean, what: string) =>
        ok
            ? null
            : `the compiled font did not change: ${what}${glyph ? ` (${glyph}: ${after.glyphs[glyph] ?? 'not exported'})` : ''}`;
    const inSet = (glyph: string) =>
        before.glyphs[glyph] !== undefined || after.glyphs[glyph] !== undefined;
    switch (edit.kind) {
        case 'outline':
        case 'width':
        case 'segment-curve':
        case 'contour-add':
        case 'path-boolean':
        case 'contour-remove':
        case 'contour-reverse':
        case 'transform':
        case 'component-add':
        case 'component-remove':
        case 'component-swap':
        case 'component-transform':
            return inSet(edit.glyph)
                ? need(
                      glyphChanged(edit.glyph),
                      `${edit.glyph}’s outline or advance`
                  )
                : null;
        case 'nudge':
            if (edit.target === 'anchor') return null;
            return inSet(edit.glyph)
                ? need(glyphChanged(edit.glyph), `${edit.glyph}’s outline`)
                : null;
        case 'free-drawing': {
            if (!inSet(edit.glyph)) return null;
            // A free drawing is added as the interpolation at its location,
            // so adding or removing one draws nothing new; the compiled font
            // must be read there, though, and match it.
            const part = `free wght=${edit.wght}:`;
            const has = (digest: BinaryDigest) =>
                (digest.glyphs[edit.glyph] ?? '').includes(part);
            if (edit.op === 'add') {
                return has(after)
                    ? null
                    : `the free drawing at wght ${edit.wght} was not read from the compiled font: ${after.glyphs[edit.glyph]}`;
            }
            if (edit.op === 'remove') {
                return has(after)
                    ? `the removed free drawing at wght ${edit.wght} is still read: ${after.glyphs[edit.glyph]}`
                    : null;
            }
            return need(
                glyphChanged(edit.glyph),
                `${edit.glyph} at its free drawing’s location`
            );
        }
        case 'variation':
            return inSet(edit.glyph)
                ? need(
                      changed(
                          before.variations[edit.glyph],
                          after.variations[edit.glyph]
                      ),
                      `${edit.glyph}’s variation`
                  )
                : null;
        case 'background':
        case 'guide': {
            const { glyphSet: _a, ...left } = before;
            const { glyphSet: _b, ...right } = after;
            return changed(left, right)
                ? `a ${edit.kind === 'guide' ? 'guide' : 'background drawing'} changed the compiled font`
                : null;
        }
        case 'unicode':
            return need(changed(before.cmap, after.cmap), 'the cmap');
        case 'glyph-add':
        case 'glyph-delete':
        case 'glyph-rename':
            return need(
                changed(before.glyphSet, after.glyphSet),
                'the glyph set'
            );
        case 'glyph-property':
            if (!inSet(edit.glyph)) return null;
            if (edit.property === 'category') {
                // Component compiles as a base, like Base.
                const was = (snapshotBefore.props[edit.glyph] as any)?.category;
                const base = (value: unknown) =>
                    value === 'Mark' ? 3 : value === 'Ligature' ? 2 : 1;
                return base(was) === base(edit.value)
                    ? null
                    : need(
                          changed(before.gdef, after.gdef),
                          `${edit.glyph}’s GDEF class`
                      );
            }
            return need(
                changed(before.glyphSet, after.glyphSet),
                `${edit.glyph}’s ${edit.property === 'exported' ? 'presence' : 'binary name'}`
            );
        case 'feature-list':
            return edit.op === 'move'
                ? null
                : need(changed(before.gsub, after.gsub), 'the GSUB features');
        case 'kern':
        case 'kern-delete': {
            const was = snapshotBefore.kerning[edit.master]?.[edit.pair];
            const now = snapshotAfter.kerning[edit.master]?.[edit.pair];
            const rtlWas = snapshotBefore.kerningRtl[edit.master]?.[edit.pair];
            const rtlNow = snapshotAfter.kerningRtl[edit.master]?.[edit.pair];
            // An RTL pair overrides an LTR one; a pair a more specific pair
            // shadows, or a station left without any pair, shows nothing.
            const effective = (ltr: unknown, rtl: unknown) => rtl ?? ltr ?? 0;
            if (!changed(effective(was, rtlWas), effective(now, rtlNow)))
                return null;
            const dirAfter = edit.rtl
                ? snapshotAfter.kerningRtl
                : snapshotAfter.kerning;
            const dirBefore = edit.rtl
                ? snapshotBefore.kerningRtl
                : snapshotBefore.kerning;
            if (!Object.keys(dirAfter[edit.master] ?? {}).length) return null;
            if (!Object.keys(dirBefore[edit.master] ?? {}).length) return null;
            if (edit.pair.includes('@')) {
                // A group pair can be shadowed by a more specific pair: the
                // comparison with the model resolves which pair wins.
                return null;
            }
            const [left, right] = edit.pair.split(':');
            if (!inSet(left) || !inSet(right)) return null;
            // A glyph-to-glyph exception set to (or deleted from) the same
            // value it already inherits from its kerning groups leaves the
            // compiled GPOS kerning for that pair unchanged.
            const groupsOf = (
                groups: Record<string, string[]> | undefined,
                glyph: string
            ) =>
                Object.entries(groups ?? {})
                    .filter(([, members]) => members.includes(glyph))
                    .map(([name]) => `@${name}`);
            const resolvedKern = (snapshot: FuzzSnapshot) => {
                const ltrPairs = snapshot.kerning[edit.master] ?? {};
                const rtlPairs = snapshot.kerningRtl[edit.master] ?? {};
                const lookup = (pair: string) =>
                    rtlPairs[pair] ?? ltrPairs[pair];
                const leftGroups = groupsOf(
                    edit.rtl ? snapshot.groups?.second : snapshot.groups?.first,
                    left
                );
                const rightGroups = groupsOf(
                    edit.rtl ? snapshot.groups?.first : snapshot.groups?.second,
                    right
                );
                const candidates = [
                    `${left}:${right}`,
                    ...rightGroups.map((rg) => `${left}:${rg}`),
                    ...leftGroups.map((lg) => `${lg}:${right}`),
                    ...leftGroups.flatMap((lg) =>
                        rightGroups.map((rg) => `${lg}:${rg}`)
                    )
                ];
                for (const candidate of candidates) {
                    const value = lookup(candidate);
                    if (value !== undefined) return value;
                }
                return 0;
            };
            if (
                !changed(
                    resolvedKern(snapshotBefore),
                    resolvedKern(snapshotAfter)
                )
            )
                return null;
            return need(
                changed(before.kerning, after.kerning),
                `kerning ${edit.pair}`
            );
        }
        case 'station-metric': {
            if (edit.key === 'XHeight overshoot') return null;
            const metric = (snapshot: FuzzSnapshot) =>
                ((snapshot.font as any).stations ?? []).find(
                    (station: any) => station.id === edit.master
                )?.metrics?.[edit.key];
            return changed(metric(snapshotBefore), metric(snapshotAfter))
                ? need(
                      changed(before.metrics, after.metrics),
                      `${edit.key} at ${edit.master}`
                  )
                : null;
        }
        case 'instance':
            return changed(
                (snapshotBefore.font as any).instances,
                (snapshotAfter.font as any).instances
            )
                ? need(
                      changed(before.instances, after.instances),
                      'the named instances'
                  )
                : null;
        case 'font-info':
            return changed(
                (snapshotBefore.font as any).info,
                (snapshotAfter.font as any).info
            )
                ? need(changed(before.names, after.names), `the ${edit.field}`)
                : null;
        default:
            return null;
    }
}

/**
 * Pure TrueType per-glyph input-digest reader mirroring `collectBinaryFacts`'s
 * `perGlyphCache.digestForGid` (including transitive composite component
 * `glyf`/`loca`/`gvar`/`hmtx` folding and fail-safe `null` on CFF/CFF2,
 * cyclic, or malformed tables), exported for Jest unit tests.
 */
export function createTrueTypeGlyphDigestReader(tables: {
    glyf?: Uint8Array | null;
    loca?: Uint8Array | null;
    hmtx?: Uint8Array | null;
    hhea?: Uint8Array | null;
    gvar?: Uint8Array | null;
    cff?: Uint8Array | null;
    cff2?: Uint8Array | null;
    numGlyphs: number;
    indexToLocFormat: number;
}): ((gid: number) => string | null) | null {
    const {
        glyf,
        loca,
        hmtx,
        hhea,
        gvar,
        cff,
        cff2,
        numGlyphs,
        indexToLocFormat
    } = tables;
    if (
        cff ||
        cff2 ||
        !glyf ||
        !loca ||
        !hmtx ||
        !hhea ||
        hhea.byteLength < 36 ||
        (indexToLocFormat !== 0 && indexToLocFormat !== 1)
    ) {
        return null;
    }
    const locaStride = indexToLocFormat === 0 ? 2 : 4;
    if (loca.byteLength < (numGlyphs + 1) * locaStride) {
        return null;
    }
    const hheaView = new DataView(
        hhea.buffer,
        hhea.byteOffset,
        hhea.byteLength
    );
    const numberOfHMetrics = hheaView.getUint16(34, false);
    if (numberOfHMetrics === 0 || hmtx.byteLength < numberOfHMetrics * 4) {
        return null;
    }
    const locaView = new DataView(
        loca.buffer,
        loca.byteOffset,
        loca.byteLength
    );
    const glyfView = new DataView(
        glyf.buffer,
        glyf.byteOffset,
        glyf.byteLength
    );
    const hmtxView = new DataView(
        hmtx.buffer,
        hmtx.byteOffset,
        hmtx.byteLength
    );
    let gvarInfo: {
        data: Uint8Array;
        view: DataView;
        isLong: boolean;
        dataArrayOffset: number;
    } | null = null;
    if (gvar) {
        if (gvar.byteLength < 20) {
            return null;
        }
        const gvarView = new DataView(
            gvar.buffer,
            gvar.byteOffset,
            gvar.byteLength
        );
        const major = gvarView.getUint16(0, false);
        const minor = gvarView.getUint16(2, false);
        const axisCount = gvarView.getUint16(4, false);
        const sharedTupleCount = gvarView.getUint16(6, false);
        const sharedTuplesOffset = gvarView.getUint32(8, false);
        const gvarGlyphCount = gvarView.getUint16(12, false);
        const flags = gvarView.getUint16(14, false);
        const dataArrayOffset = gvarView.getUint32(16, false);
        const isLong = (flags & 1) !== 0;
        const offsetsLen = (gvarGlyphCount + 1) * (isLong ? 4 : 2);
        const sharedLen = sharedTupleCount * axisCount * 2;
        if (
            major !== 1 ||
            minor !== 0 ||
            gvarGlyphCount !== numGlyphs ||
            20 + offsetsLen > gvar.byteLength ||
            sharedTuplesOffset + sharedLen > gvar.byteLength ||
            dataArrayOffset > gvar.byteLength
        ) {
            return null;
        }
        gvarInfo = { data: gvar, view: gvarView, isLong, dataArrayOffset };
    }
    const fnvSlice = (slice: Uint8Array | null): string => {
        if (!slice || slice.byteLength === 0) {
            return '0:0';
        }
        let h1 = 2166136261;
        let h2 = 0x811c9dc5 ^ slice.byteLength;
        for (let i = 0; i < slice.byteLength; i += 1) {
            const b = slice[i];
            h1 ^= b;
            h1 = Math.imul(h1, 16777619);
            h2 ^= b + (i & 0xff);
            h2 = Math.imul(h2, 16777619);
        }
        return `${slice.byteLength}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
    };
    const fnvString = (text: string): string => {
        let h1 = 2166136261;
        let h2 = 0x811c9dc5 ^ text.length;
        for (let i = 0; i < text.length; i += 1) {
            const c = text.charCodeAt(i);
            h1 ^= c;
            h1 = Math.imul(h1, 16777619);
            h2 ^= c + (i & 0xff);
            h2 = Math.imul(h2, 16777619);
        }
        return `${text.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
    };
    const parseCompositeComponents = (
        start: number,
        end: number
    ): number[] | null => {
        if (end - start < 10) {
            return null;
        }
        const componentGids: number[] = [];
        let pos = start + 10;
        while (true) {
            if (pos + 4 > end) {
                return null;
            }
            const flags = glyfView.getUint16(pos, false);
            const compGid = glyfView.getUint16(pos + 2, false);
            pos += 4;
            if (compGid >= numGlyphs) {
                return null;
            }
            pos += (flags & 0x0001) !== 0 ? 4 : 2;
            const hasScale = (flags & 0x0008) !== 0;
            const hasXYScale = (flags & 0x0040) !== 0;
            const has2x2 = (flags & 0x0080) !== 0;
            const transformBits =
                (hasScale ? 1 : 0) + (hasXYScale ? 1 : 0) + (has2x2 ? 1 : 0);
            if (transformBits > 1) {
                return null;
            }
            if (hasScale) {
                pos += 2;
            } else if (hasXYScale) {
                pos += 4;
            } else if (has2x2) {
                pos += 8;
            }
            if (pos > end) {
                return null;
            }
            componentGids.push(compGid);
            if ((flags & 0x0020) === 0) {
                break;
            }
        }
        return componentGids.length > 0 ? componentGids : null;
    };
    const glyphInputDigest = new Map<number, string | null>();
    const digestForGid = (
        gid: number,
        visiting?: Set<number>
    ): string | null => {
        if (gid < 0 || gid >= numGlyphs) {
            return null;
        }
        if (glyphInputDigest.has(gid)) {
            return glyphInputDigest.get(gid) ?? null;
        }
        if (visiting?.has(gid)) {
            return null;
        }
        const start =
            indexToLocFormat === 0
                ? locaView.getUint16(gid * 2, false) * 2
                : locaView.getUint32(gid * 4, false);
        const end =
            indexToLocFormat === 0
                ? locaView.getUint16((gid + 1) * 2, false) * 2
                : locaView.getUint32((gid + 1) * 4, false);
        if (start > end || end > glyf.byteLength) {
            glyphInputDigest.set(gid, null);
            return null;
        }
        let componentSuffix = '';
        if (end - start >= 2 && glyfView.getInt16(start, false) < 0) {
            const componentGids = parseCompositeComponents(start, end);
            if (!componentGids) {
                glyphInputDigest.set(gid, null);
                return null;
            }
            const stack = visiting ?? new Set<number>();
            stack.add(gid);
            const compDigests: string[] = [];
            let failed = false;
            for (const compGid of componentGids) {
                const compDigest = digestForGid(compGid, stack);
                if (compDigest === null) {
                    failed = true;
                    break;
                }
                compDigests.push(compDigest);
            }
            stack.delete(gid);
            if (failed) {
                glyphInputDigest.set(gid, null);
                return null;
            }
            componentSuffix = `|c:${fnvString(compDigests.join(';'))}`;
        }
        const glyfDigest = fnvSlice(glyf.subarray(start, end));
        let gvarDigest = '';
        if (gvarInfo) {
            const off0 = gvarInfo.isLong
                ? gvarInfo.view.getUint32(20 + gid * 4, false)
                : gvarInfo.view.getUint16(20 + gid * 2, false) * 2;
            const off1 = gvarInfo.isLong
                ? gvarInfo.view.getUint32(20 + (gid + 1) * 4, false)
                : gvarInfo.view.getUint16(20 + (gid + 1) * 2, false) * 2;
            const gs = gvarInfo.dataArrayOffset + off0;
            const ge = gvarInfo.dataArrayOffset + off1;
            if (gs > ge || ge > gvarInfo.data.byteLength) {
                glyphInputDigest.set(gid, null);
                return null;
            }
            gvarDigest = fnvSlice(gvarInfo.data.subarray(gs, ge));
        }
        let adv = 0;
        let lsb = 0;
        if (gid < numberOfHMetrics) {
            adv = hmtxView.getUint16(gid * 4, false);
            lsb = hmtxView.getInt16(gid * 4 + 2, false);
        } else {
            const lsbOff = numberOfHMetrics * 4 + (gid - numberOfHMetrics) * 2;
            if (lsbOff + 2 > hmtx.byteLength) {
                glyphInputDigest.set(gid, null);
                return null;
            }
            adv = hmtxView.getUint16((numberOfHMetrics - 1) * 4, false);
            lsb = hmtxView.getInt16(lsbOff, false);
        }
        const digest = `${gid}|${glyfDigest}|${gvarDigest}|${adv}:${lsb}${componentSuffix}`;
        glyphInputDigest.set(gid, digest);
        return digest;
    };
    return (gid: number) => digestForGid(gid);
}
