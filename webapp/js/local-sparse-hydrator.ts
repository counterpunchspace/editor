/**
 * Local Sparse / Streaming Font Open & On-Demand Glyph Hydration.
 *
 * When a large local font (e.g. CJK with 12k–15k+ glyphs) is opened,
 * `fontc-worker` parses the source once into `FONT_CACHE` and returns only
 * `coreFontJson` + `glyphCatalog` (with `component_deps` and `metrics_deps`).
 * Only the active working set is hydrated into `babelfontData` +
 * `PatchSyncEngine`; remaining glyphs are hydrated transparently on demand
 * from `fontc-worker` in milliseconds.
 */

import { Logger } from './logger';
import { fontCompilation, type OpenFontSparseResult } from './font-compilation';
import {
    indexGlyphCodepoints,
    normalizeGlyphCodepoints,
    type GlyphCatalogEntry
} from './filesystem-plugins/cloud-glyph-catalog';
import {
    type FontDepEdgeKind,
    type FontDepsIndex
} from './filesystem-plugins/cloud-font-deps';
import { glyphDocumentId } from './filesystem-plugins/cloud-document-set';
import { generateStableId } from './change-bridge-ydoc';

type FontDepsRelation = FontDepEdgeKind;

const console = new Logger('LocalSparseHydrator');

/**
 * Fonts with at least this many glyphs stay sparse after `openFontSparse`;
 * smaller fonts hydrate all glyphs in one initial batch so small test fonts
 * stay 100% resident immediately.
 */
export const LOCAL_SPARSE_GLYPH_THRESHOLD = 500;

const HYDRATE_BATCH_SIZE = 256;

export type LocalSparseBootstrapPayload = {
    coreData: Record<string, unknown>;
    glyphOrder: string[];
    glyphCatalog: Record<string, GlyphCatalogEntry>;
    codepointIndex: Record<string, string[]>;
    glyphIdByName: Map<string, string>;
    glyphNameById: Map<string, string>;
    fontDeps: FontDepsIndex;
    forwardDepsByName: Map<string, Set<string>>;
    reverseDepsByName: Map<string, Set<string>>;
    isSparse: boolean;
};

/**
 * Drop malformed components that have a missing or empty `reference` (e.g. in
 * real-world `.glyphs` files like `IBM Plex Sans KR.glyphs`) so Y.Doc geometry
 * normalization never aborts opening or hydrating the font.
 */
export function sanitizeGlyphEmptyReferenceComponents(
    glyph: Record<string, unknown>
): Record<string, unknown> {
    const layers = glyph.layers;
    if (!Array.isArray(layers)) {
        return glyph;
    }
    for (const rawLayer of layers) {
        if (!rawLayer || typeof rawLayer !== 'object') {
            continue;
        }
        const layer = rawLayer as Record<string, unknown>;
        if (!Array.isArray(layer.shapes)) {
            continue;
        }
        let dropped = 0;
        const filtered: unknown[] = [];
        for (const rawShape of layer.shapes) {
            if (!rawShape || typeof rawShape !== 'object') {
                filtered.push(rawShape);
                continue;
            }
            const shape = rawShape as Record<string, unknown>;
            const innerComponent =
                shape.Component && typeof shape.Component === 'object'
                    ? (shape.Component as Record<string, unknown>)
                    : null;
            if (innerComponent) {
                if (
                    typeof innerComponent.reference !== 'string' ||
                    !innerComponent.reference.trim()
                ) {
                    dropped += 1;
                    continue;
                }
                filtered.push(rawShape);
                continue;
            }
            const isPath =
                Array.isArray(shape.nodes) ||
                (shape.Path && typeof shape.Path === 'object');
            if (!isPath && 'reference' in shape) {
                if (
                    typeof shape.reference !== 'string' ||
                    !shape.reference.trim()
                ) {
                    dropped += 1;
                    continue;
                }
            }
            filtered.push(rawShape);
        }
        if (dropped > 0) {
            layer.shapes = filtered;
        }
    }
    return glyph;
}

function generateLocalGlyphId(_index: number): string {
    return generateStableId();
}

/**
 * Build the compact core data, glyphCatalog, codepointIndex, and fontDeps
 * dependency graph directly from `openFontSparse`'s catalog payload.
 */
export function buildLocalSparseBootstrap(
    sparseResult: OpenFontSparseResult
): LocalSparseBootstrapPayload {
    const coreData = JSON.parse(sparseResult.coreFontJson) as Record<
        string,
        unknown
    >;
    const glyphOrder = sparseResult.glyphOrder.length
        ? [...sparseResult.glyphOrder]
        : sparseResult.glyphCatalog.map((entry) => entry.name);

    const glyphIdByName = new Map<string, string>();
    const glyphNameById = new Map<string, string>();
    const glyphCatalog: Record<string, GlyphCatalogEntry> = {};
    const codepointIndex: Record<string, string[]> = {};

    for (let i = 0; i < sparseResult.glyphCatalog.length; i++) {
        const entry = sparseResult.glyphCatalog[i]!;
        const glyphId = generateLocalGlyphId(i);
        glyphIdByName.set(entry.name, glyphId);
        glyphNameById.set(glyphId, entry.name);
        const codepoints = normalizeGlyphCodepoints(entry.codepoints);
        indexGlyphCodepoints(codepointIndex, glyphId, codepoints);
        glyphCatalog[glyphId] = {
            glyphId,
            name: entry.name,
            codepoints,
            ...(entry.production_name
                ? { productionName: entry.production_name }
                : undefined),
            latestGlyphRevision: '',
            exported: entry.exported !== false,
            generation: 0
        };
    }

    const edges: Record<string, Record<string, FontDepsRelation>> = {};
    const sourceRevision: Record<string, string> = {};
    const forwardDepsByName = new Map<string, Set<string>>();
    const reverseDepsByName = new Map<string, Set<string>>();

    const addEdge = (
        sourceId: string,
        targetId: string,
        relation: 'component' | 'metrics-key'
    ) => {
        const row = edges[sourceId] ?? {};
        const prev = row[targetId];
        row[targetId] = prev && prev !== relation ? 'both' : relation;
        edges[sourceId] = row;
    };

    const addNameEdge = (
        map: Map<string, Set<string>>,
        from: string,
        to: string
    ) => {
        let set = map.get(from);
        if (!set) {
            set = new Set();
            map.set(from, set);
        }
        set.add(to);
    };

    for (const entry of sparseResult.glyphCatalog) {
        const dependentId = glyphIdByName.get(entry.name);
        if (!dependentId) continue;
        const compIds: string[] = [];
        for (const depName of entry.component_deps ?? []) {
            const sourceId = glyphIdByName.get(depName);
            if (!sourceId || sourceId === dependentId) continue;
            compIds.push(sourceId);
            addEdge(dependentId, sourceId, 'component');
            addNameEdge(forwardDepsByName, entry.name, depName);
            addNameEdge(reverseDepsByName, depName, entry.name);
        }
        if (compIds.length) {
            glyphCatalog[dependentId]!.componentIds = compIds;
        }
        for (const depName of entry.metrics_deps ?? []) {
            const sourceId = glyphIdByName.get(depName);
            if (!sourceId || sourceId === dependentId) continue;
            addEdge(dependentId, sourceId, 'metrics-key');
            addNameEdge(forwardDepsByName, entry.name, depName);
            addNameEdge(reverseDepsByName, depName, entry.name);
        }
    }

    coreData.glyphs = [];
    coreData.glyphOrder = glyphOrder;
    coreData.glyphCatalog = glyphCatalog;
    coreData.codepointIndex = codepointIndex;

    const isSparse =
        sparseResult.glyphCatalog.length >= LOCAL_SPARSE_GLYPH_THRESHOLD;

    return {
        coreData,
        glyphOrder,
        glyphCatalog,
        codepointIndex,
        glyphIdByName,
        glyphNameById,
        fontDeps: { edges, sourceRevision },
        forwardDepsByName,
        reverseDepsByName,
        isSparse
    };
}

/**
 * Compute initial working-set glyph names for a local sparse open:
 * `.notdef` + glyphs mapped from the initial text + transitive forward
 * component/metrics prerequisites (and reverse dependents for edited seeds).
 */
export function computeLocalWorkingSetNames(
    bootstrap: LocalSparseBootstrapPayload,
    seedNames: Iterable<string>,
    text?: string,
    includeReverse = false
): string[] {
    const result = new Set<string>();
    const queue: string[] = [];
    const enqueue = (name: string | undefined | null) => {
        if (!name || result.has(name) || !bootstrap.glyphIdByName.has(name)) {
            return;
        }
        result.add(name);
        queue.push(name);
    };

    if (bootstrap.glyphIdByName.has('.notdef')) {
        enqueue('.notdef');
    }
    for (const name of seedNames) {
        enqueue(name);
    }
    if (text) {
        for (const ch of text) {
            const cp = ch.codePointAt(0);
            if (cp === undefined) continue;
            const ids = bootstrap.codepointIndex[String(cp)];
            if (!ids) continue;
            for (const id of ids) {
                enqueue(bootstrap.glyphNameById.get(id));
            }
        }
    }
    // Ensure at least a handful of glyphs are hydrated if text mapped to none.
    if (result.size <= 1 && bootstrap.glyphOrder.length > 0) {
        for (const name of bootstrap.glyphOrder.slice(0, 16)) {
            enqueue(name);
        }
    }

    // Phase 1 (optional): reverse-dependent closure from seeds ONLY.
    // Never bounce from forward-discovered prerequisites back into reverse
    // dependents — doing so floods the entire connected component of a font's
    // component/metrics graph (e.g. a -> Aacute -> acutecomb -> every accented glyph).
    if (includeReverse) {
        const reverseQueue = [...queue];
        while (reverseQueue.length > 0) {
            const current = reverseQueue.pop()!;
            const reverse = bootstrap.reverseDepsByName.get(current);
            if (reverse) {
                for (const dep of reverse) {
                    if (
                        !dep ||
                        result.has(dep) ||
                        !bootstrap.glyphIdByName.has(dep)
                    ) {
                        continue;
                    }
                    result.add(dep);
                    reverseQueue.push(dep);
                    queue.push(dep);
                }
            }
        }
    }

    // Phase 2: forward prerequisite closure (components + metrics keys) from
    // seeds (and any Phase 1 reverse dependents).
    while (queue.length > 0) {
        const current = queue.pop()!;
        const forward = bootstrap.forwardDepsByName.get(current);
        if (forward) {
            for (const dep of forward) {
                enqueue(dep);
            }
        }
    }

    return [...result];
}

function hasLinkedPeerWindows(): boolean {
    const sync = window.windowSync;
    if (!sync || typeof sync.broadcastDocumentCatchUpBatch !== 'function') {
        return false;
    }
    if (typeof sync.hasLinkedPeers === 'function') {
        return sync.hasLinkedPeers();
    }
    return true;
}

export function broadcastBridgeSparseResidency(
    bridge: {
        listLiveGlyphDocumentIds?: () => string[];
        hasSparseWorkingSet?: () => boolean;
        listSparseWorkingGlyphIds?: () => string[];
    },
    previewOnly: boolean
): void {
    const sync = window.windowSync;
    if (!sync || typeof sync.broadcastSparseResidency !== 'function') {
        return;
    }
    if (typeof sync.hasLinkedPeers === 'function' && !sync.hasLinkedPeers()) {
        return;
    }
    const liveIds = bridge.listLiveGlyphDocumentIds?.() ?? [];
    sync.broadcastSparseResidency({
        sparse: bridge.hasSparseWorkingSet?.() === true,
        workingGlyphIds: bridge.listSparseWorkingGlyphIds?.() ?? [],
        residentGlyphIds: liveIds.map((documentId) =>
            documentId.startsWith('glyph:')
                ? documentId.slice('glyph:'.length)
                : documentId
        ),
        previewOnly
    });
}

export class LocalSparseHydrator {
    private bootstrap: LocalSparseBootstrapPayload;
    private queue: Promise<void> = Promise.resolve();
    private allHydrated = false;
    private disposed = false;

    constructor(bootstrap: LocalSparseBootstrapPayload) {
        this.bootstrap = bootstrap;
        this.allHydrated = !bootstrap.isSparse;
    }

    dispose(): void {
        this.disposed = true;
    }

    isActive(): boolean {
        return !this.disposed && !this.allHydrated;
    }

    getBootstrap(): LocalSparseBootstrapPayload {
        return this.bootstrap;
    }

    private async runSerialized(task: () => Promise<void>): Promise<void> {
        if (this.disposed || this.allHydrated) {
            return;
        }
        const work = this.queue.then(async () => {
            if (this.disposed || this.allHydrated) {
                return;
            }
            await task();
        });
        this.queue = work.catch(() => undefined);
        await work;
    }

    private isGlyphDocumentMissing(
        bridge: typeof window.patchSyncEngine,
        glyphId: string
    ): boolean {
        const docId = glyphDocumentId(glyphId);
        return (
            !bridge?.isTombstonedGlyphDocument?.(docId) &&
            !bridge?.hasResidentGlyphDocument?.(docId)
        );
    }

    /**
     * Synchronously hydrate `glyphNames` and their reverse/forward write closure
     * directly from `SHARED_WORKER_FONT` in shared WASM memory. Used as a
     * zero-latency safety net before local writes so editing a local sparse font
     * is never refused for non-resident dependents.
     */
    ensureHydratedSync(glyphNames: string[]): string[] {
        if (this.disposed || this.allHydrated || !glyphNames.length) {
            return [];
        }
        const bridge = window.patchSyncEngine;
        if (
            !bridge ||
            typeof bridge.hydrateLocalGlyphsFromSharedWorker !== 'function'
        ) {
            return [];
        }
        const closureNames = computeLocalWorkingSetNames(
            this.bootstrap,
            glyphNames,
            undefined,
            true
        );
        const pairs: Array<{ glyphId: string; glyphName: string }> = [];
        for (const name of closureNames) {
            const glyphId = this.bootstrap.glyphIdByName.get(name);
            if (glyphId && this.isGlyphDocumentMissing(bridge, glyphId)) {
                pairs.push({ glyphId, glyphName: name });
            }
        }
        if (!pairs.length) {
            return [];
        }
        const encodedShards = bridge.hydrateLocalGlyphsFromSharedWorker(pairs);
        if (!encodedShards?.length) {
            return [];
        }
        if (hasLinkedPeerWindows()) {
            const catchUpBatch = encodedShards.map(({ documentId, bytes }) => ({
                documentId,
                update: bytes
            }));
            window.windowSync?.broadcastDocumentCatchUpBatch?.(catchUpBatch);
        }
        broadcastBridgeSparseResidency(bridge, false);
        return pairs.map((p) => p.glyphName);
    }

    async ensureHydrated(input: {
        text?: string;
        glyphNames?: string[];
        purpose?: 'ui' | 'compile';
    }): Promise<string[]> {
        let hydratedNames: string[] = [];
        await this.runSerialized(async () => {
            const includeReverse = input.purpose !== 'compile';
            const closureNames = computeLocalWorkingSetNames(
                this.bootstrap,
                input.glyphNames ?? [],
                input.text,
                includeReverse
            );
            const bridge = window.patchSyncEngine;
            const missing = closureNames.filter((name) => {
                const glyphId = this.bootstrap.glyphIdByName.get(name);
                return (
                    !!glyphId && this.isGlyphDocumentMissing(bridge, glyphId)
                );
            });
            if (!missing.length) {
                return;
            }
            const completed = await this.hydrateMissingNames(missing);
            if (completed) {
                hydratedNames = missing;
            }
        });
        return hydratedNames;
    }

    async hydrateAll(): Promise<void> {
        await this.runSerialized(async () => {
            const bridge = window.patchSyncEngine;
            const missing: string[] = [];
            for (const [name, glyphId] of this.bootstrap.glyphIdByName) {
                if (this.isGlyphDocumentMissing(bridge, glyphId)) {
                    missing.push(name);
                }
            }
            if (missing.length) {
                const completed = await this.hydrateMissingNames(missing, {
                    skipSparseBroadcast: true,
                    singleBatch: true
                });
                if (!completed) {
                    return;
                }
            }
            if (this.disposed || window.patchSyncEngine !== bridge) {
                return;
            }
            for (const glyphId of this.bootstrap.glyphIdByName.values()) {
                if (this.isGlyphDocumentMissing(bridge, glyphId)) {
                    return;
                }
            }
            this.allHydrated = true;
            bridge?.setSparseResidency?.(false);
            if (bridge) {
                broadcastBridgeSparseResidency(bridge, false);
            }
            window.saveButton?.updateButtonState?.();
        });
    }

    private async hydrateMissingNames(
        missing: string[],
        options?: { skipSparseBroadcast?: boolean; singleBatch?: boolean }
    ): Promise<boolean> {
        const bridge = window.patchSyncEngine;
        if (!bridge || this.disposed) {
            return false;
        }
        const canUseSharedWorker =
            typeof bridge.hydrateLocalGlyphsFromSharedWorker === 'function';
        const batchSize =
            canUseSharedWorker && options?.singleBatch
                ? Math.max(1, missing.length)
                : HYDRATE_BATCH_SIZE;
        for (let offset = 0; offset < missing.length; offset += batchSize) {
            if (this.disposed || window.patchSyncEngine !== bridge) {
                return false;
            }
            const batchNames = missing.slice(offset, offset + batchSize);
            const pairs: Array<{ glyphId: string; glyphName: string }> = [];
            for (const name of batchNames) {
                const glyphId = this.bootstrap.glyphIdByName.get(name);
                if (name && glyphId) {
                    pairs.push({ glyphId, glyphName: name });
                }
            }
            let encodedShards = canUseSharedWorker
                ? bridge.hydrateLocalGlyphsFromSharedWorker!(pairs)
                : null;
            if (encodedShards === null) {
                const rawGlyphs =
                    await fontCompilation.requestGlyphsJsonBatch(batchNames);
                if (this.disposed || window.patchSyncEngine !== bridge) {
                    return false;
                }
                if (!rawGlyphs.length) {
                    continue;
                }
                const items: Array<{
                    glyphId: string;
                    glyphName: string;
                    glyphJson: Record<string, unknown>;
                }> = [];
                for (const rawGlyph of rawGlyphs) {
                    const name =
                        typeof rawGlyph.name === 'string' ? rawGlyph.name : '';
                    const glyphId = this.bootstrap.glyphIdByName.get(name);
                    if (!name || !glyphId) continue;
                    sanitizeGlyphEmptyReferenceComponents(rawGlyph);
                    rawGlyph.id = glyphId;
                    items.push({
                        glyphId,
                        glyphName: name,
                        glyphJson: rawGlyph
                    });
                }
                if (!items.length) {
                    continue;
                }
                encodedShards = bridge.hydrateLocalGlyphsFromWorker(items);
            }
            if (encodedShards.length) {
                if (this.disposed || window.patchSyncEngine !== bridge) {
                    return false;
                }
                if (!fontCompilation.isSharedMemoryUnifiedMode?.()) {
                    await fontCompilation.replaceWorkerDocuments(
                        encodedShards,
                        {
                            preserveLocalFont: true
                        }
                    );
                }
                if (hasLinkedPeerWindows()) {
                    const catchUpBatch = encodedShards.map(
                        ({ documentId, bytes }) => ({
                            documentId,
                            update: bytes
                        })
                    );
                    window.windowSync?.broadcastDocumentCatchUpBatch?.(
                        catchUpBatch
                    );
                }
                if (!options?.skipSparseBroadcast) {
                    broadcastBridgeSparseResidency(bridge, false);
                }
            }
        }
        console.log(`Hydrated ${missing.length} local sparse glyphs on demand`);
        return true;
    }
}
