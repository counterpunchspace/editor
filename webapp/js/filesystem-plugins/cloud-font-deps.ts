/**
 * font-deps shard: UUID-keyed per-edge CRDT. No ranks, packed LWW rows,
 * or stored reverse graph. Glyph shards are authoritative; this is a
 * denormalized projection repaired from converged glyph bodies.
 */

import * as Y from 'yjs';
import {
    asRecord,
    catalogFromCoreJson,
    collectGlyphComponentNames,
    ensureImmutableGlyphId,
    listGlyphRecords,
    liveCatalogGlyphIds
} from './cloud-glyph-catalog';
import {
    parseMetricsKeyText,
    type GlyphNameLookup
} from '../metrics-key-parser';

export type FontDepEdgeKind = 'component' | 'metrics-key' | 'both';

export type FontDepsIndex = {
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    sourceRevision: Record<string, string>;
};

function ensureChildMap(parent: Y.Map<unknown>, key: string): Y.Map<unknown> {
    const existing = parent.get(key);
    if (existing instanceof Y.Map) {
        return existing;
    }
    const created = new Y.Map<unknown>();
    parent.set(key, created);
    return created;
}

function mergeEdgeKind(
    left: FontDepEdgeKind | undefined,
    right: FontDepEdgeKind
): FontDepEdgeKind {
    if (!left || left === right) {
        return right;
    }
    return 'both';
}

function pushFormatSpecificMetricKeys(
    record: Record<string, unknown> | null,
    pushKey: (value: unknown) => void
): void {
    const format = asRecord(record?.format_specific);
    if (!format) {
        return;
    }
    pushKey(format.metric_left);
    pushKey(format.metric_right);
    pushKey(format.metric_width);
    pushKey(format['com.schriftgestalt.Glyphs.metricLeft']);
    pushKey(format['com.schriftgestalt.Glyphs.metricRight']);
}

function collectMetricsKeyStrings(glyph: Record<string, unknown>): string[] {
    const keys: string[] = [];
    const pushKey = (value: unknown) => {
        if (typeof value === 'string' && value.trim()) {
            keys.push(value);
        }
    };
    pushKey(glyph.leftMetricsKey);
    pushKey(glyph.rightMetricsKey);
    pushKey(glyph.widthMetricsKey);
    pushFormatSpecificMetricKeys(glyph, pushKey);
    const drawings = Array.isArray(glyph.layers) ? glyph.layers : [];
    for (const drawing of drawings) {
        const drawingRecord = asRecord(drawing);
        if (!drawingRecord) {
            continue;
        }
        pushKey(drawingRecord.leftMetricsKey);
        pushKey(drawingRecord.rightMetricsKey);
        pushKey(drawingRecord.widthMetricsKey);
        pushFormatSpecificMetricKeys(drawingRecord, pushKey);
    }
    return keys;
}

/**
 * Parse a metrics-key string against longest-first glyph names.
 * Matches the live editor grammar (`=H`, `=|H+10`, `==a@-20`).
 */
export function parseMetricsKeyReferencedNames(
    rawKey: string,
    glyphNames: GlyphNameLookup
): string[] {
    const parsed = parseMetricsKeyText(rawKey, glyphNames);
    return 'error' in parsed ? [] : parsed.referencedGlyphNames;
}

export function catalogEntriesForDepsParse(
    fontJson: Record<string, unknown>
): Array<{ glyphId: string; name: string; componentIds?: string[] }> {
    const owned = catalogFromCoreJson(fontJson);
    if (owned) {
        return Object.values(owned.glyphCatalog)
            .filter(
                (entry) =>
                    Boolean(entry.glyphId) &&
                    Boolean(entry.name) &&
                    entry.deleted !== true
            )
            .map((entry) => ({
                glyphId: entry.glyphId,
                name: entry.name,
                ...(Array.isArray(entry.componentIds) &&
                entry.componentIds.length
                    ? { componentIds: entry.componentIds }
                    : {})
            }));
    }
    return listGlyphRecords(fontJson)
        .map((glyph) => ({
            glyphId: ensureImmutableGlyphId(glyph),
            name: String(glyph.name || '')
        }))
        .filter((entry) => entry.name);
}

export type CatalogNameIndex = {
    idByName: Map<string, string>;
    namesByLength: string[];
};

let catalogNameIndexCacheEntries: Array<{
    glyphId: string;
    name: string;
    generation: number;
}> | null = null;
let catalogNameIndexCache: CatalogNameIndex | null = null;

export function catalogNameIndexCacheKeyFromEntries(
    catalog: Array<{ glyphId: string; name: string; generation?: number }>
): string {
    return catalog
        .map(
            (entry) =>
                `${entry.glyphId}\0${entry.name}\0${Number(entry.generation || 0)}`
        )
        .sort()
        .join('\n');
}

export function catalogNameIndexFromEntries(
    catalog: Array<{ glyphId: string; name: string; generation?: number }>
): CatalogNameIndex {
    if (
        catalogNameIndexCache &&
        catalogNameIndexCacheEntries &&
        catalogNameIndexCacheEntries.length === catalog.length
    ) {
        let same = true;
        for (let i = 0; i < catalog.length; i += 1) {
            const entry = catalog[i];
            const cached = catalogNameIndexCacheEntries[i];
            if (
                cached.glyphId !== entry.glyphId ||
                cached.name !== entry.name ||
                cached.generation !== Number(entry.generation || 0)
            ) {
                same = false;
                break;
            }
        }
        if (same) {
            return catalogNameIndexCache;
        }
    }
    const idByName = new Map<string, string>();
    const snapshot = new Array<{
        glyphId: string;
        name: string;
        generation: number;
    }>(catalog.length);
    for (let i = 0; i < catalog.length; i += 1) {
        const entry = catalog[i];
        snapshot[i] = {
            glyphId: entry.glyphId,
            name: entry.name,
            generation: Number(entry.generation || 0)
        };
        if (entry.name && entry.glyphId) {
            idByName.set(entry.name, entry.glyphId);
        }
    }
    let cachedNamesByLength: string[] | null = null;
    const index: CatalogNameIndex = {
        idByName,
        get namesByLength(): string[] {
            if (!cachedNamesByLength) {
                cachedNamesByLength = [...idByName.keys()].sort(
                    (left, right) => right.length - left.length
                );
            }
            return cachedNamesByLength;
        }
    };
    catalogNameIndexCacheEntries = snapshot;
    catalogNameIndexCache = index;
    return index;
}

export function buildFontDepsIndex(
    fontJson: Record<string, unknown>
): FontDepsIndex {
    const glyphs = listGlyphRecords(fontJson);
    const catalog = catalogEntriesForDepsParse(fontJson);
    const cached = catalogNameIndexFromEntries(catalog);
    const idByName = new Map(cached.idByName);
    for (const glyph of glyphs) {
        const name = String(glyph.name || '');
        if (name) {
            idByName.set(name, ensureImmutableGlyphId(glyph));
        }
    }
    const edges: Record<string, Record<string, FontDepEdgeKind>> = {};
    const sourceRevision: Record<string, string> = {};

    for (const glyph of glyphs) {
        const glyphId = ensureImmutableGlyphId(glyph);
        const targets: Record<string, FontDepEdgeKind> = {};
        for (const name of collectGlyphComponentNames(glyph)) {
            const id = idByName.get(name);
            if (id && id !== glyphId) {
                targets[id] = mergeEdgeKind(targets[id], 'component');
            }
        }
        for (const key of collectMetricsKeyStrings(glyph)) {
            for (const name of parseMetricsKeyReferencedNames(key, idByName)) {
                const id = idByName.get(name);
                if (id && id !== glyphId) {
                    targets[id] = mergeEdgeKind(targets[id], 'metrics-key');
                }
            }
        }
        if (Object.keys(targets).length) {
            edges[glyphId] = targets;
        }
        // Bootstrap snapshots have no shard revision yet. Keep this
        // deterministic; a random token would falsely mark every source stale
        // on the next repair pass.
        sourceRevision[glyphId] = String(glyph.latestGlyphRevision || '0');
    }
    return { edges, sourceRevision };
}

/** Rebuild one authoritative source using the lean core catalog for names. */
export function buildFontDepsForGlyph(
    glyph: Record<string, unknown>,
    catalog: Array<{ glyphId: string; name: string }>
): Record<string, FontDepEdgeKind> {
    return buildFontDepsForGlyphWithIndex(
        glyph,
        catalogNameIndexFromEntries(catalog)
    );
}

/** Same as buildFontDepsForGlyph, for callers patching many glyphs with one index. */
export function buildFontDepsForGlyphWithIndex(
    glyph: Record<string, unknown>,
    { idByName }: CatalogNameIndex
): Record<string, FontDepEdgeKind> {
    const sourceId = ensureImmutableGlyphId(glyph);
    const targets: Record<string, FontDepEdgeKind> = {};
    for (const name of collectGlyphComponentNames(glyph)) {
        const id = idByName.get(name);
        if (id && id !== sourceId) {
            targets[id] = mergeEdgeKind(targets[id], 'component');
        }
    }
    for (const key of collectMetricsKeyStrings(glyph)) {
        for (const name of parseMetricsKeyReferencedNames(key, idByName)) {
            const id = idByName.get(name);
            if (id && id !== sourceId) {
                targets[id] = mergeEdgeKind(targets[id], 'metrics-key');
            }
        }
    }
    return targets;
}

export function writeFontDepsYMap(
    depsMap: Y.Map<unknown>,
    index: FontDepsIndex
): void {
    const edgesMap = ensureChildMap(depsMap, 'edges');
    const revisionMap = ensureChildMap(depsMap, 'sourceRevision');
    replaceNestedEdgeMaps(edgesMap, index.edges);
    replaceScalarMap(revisionMap, index.sourceRevision);
}

export function patchSourceEdges(
    depsMap: Y.Map<unknown>,
    sourceId: string,
    nextEdges: Record<string, FontDepEdgeKind>,
    revision: string
): void {
    const edgesMap = ensureChildMap(depsMap, 'edges');
    const revisionMap = ensureChildMap(depsMap, 'sourceRevision');
    const keys = Object.keys(nextEdges);
    if (!keys.length) {
        edgesMap.delete(sourceId);
    } else {
        const sourceMap = ensureChildMap(edgesMap, sourceId);
        replaceScalarMap(sourceMap, nextEdges);
    }
    revisionMap.set(sourceId, revision);
}

export function readFontDepsIndex(depsMap: Y.Map<unknown>): FontDepsIndex {
    const edges: Record<string, Record<string, FontDepEdgeKind>> = {};
    const sourceRevision: Record<string, string> = {};
    const edgesMap = depsMap.get('edges');
    if (edgesMap instanceof Y.Map) {
        edgesMap.forEach((value, sourceId) => {
            if (!(value instanceof Y.Map)) {
                return;
            }
            const targets: Record<string, FontDepEdgeKind> = {};
            value.forEach((kind, targetId) => {
                if (
                    kind === 'component' ||
                    kind === 'metrics-key' ||
                    kind === 'both'
                ) {
                    targets[targetId] = kind;
                }
            });
            if (Object.keys(targets).length) {
                edges[sourceId] = targets;
            }
        });
    }
    const revisionMap = depsMap.get('sourceRevision');
    if (revisionMap instanceof Y.Map) {
        revisionMap.forEach((value, sourceId) => {
            if (typeof value === 'string' && value) {
                sourceRevision[sourceId] = value;
            }
        });
    }
    return { edges, sourceRevision };
}

/**
 * Directed forward close over component references stored on glyph bodies.
 * Walks every hop: `edieresis` → `dieresiscomb` → `dotaccentcomb`.
 * Glyphs whose bodies are not in `glyphs` still enter the set (so they can
 * be fetched) but cannot expose a further hop until a later pass.
 */
export function closeForwardComponentIds(options: {
    glyphs: Array<Record<string, unknown>>;
    catalog: Array<{ glyphId: string; name: string }>;
    seedIds: string[];
}): string[] {
    const idByName = new Map(
        options.catalog.map((entry) => [entry.name, entry.glyphId])
    );
    const nameById = new Map(
        options.catalog.map((entry) => [entry.glyphId, entry.name])
    );
    const glyphById = new Map<string, Record<string, unknown>>();
    const glyphByName = new Map<string, Record<string, unknown>>();
    for (const glyph of options.glyphs) {
        const id = ensureImmutableGlyphId(glyph);
        const name = String(glyph.name || '');
        if (id) {
            glyphById.set(id, glyph);
        }
        if (name) {
            glyphByName.set(name, glyph);
        }
    }
    const closed = new Set(options.seedIds.filter(Boolean));
    const queue = [...closed];
    while (queue.length) {
        const current = queue.pop()!;
        const glyph =
            glyphById.get(current) ||
            glyphByName.get(nameById.get(current) || '');
        if (!glyph) {
            continue;
        }
        for (const name of collectGlyphComponentNames(glyph)) {
            const targetId = idByName.get(name);
            if (!targetId || closed.has(targetId)) {
                continue;
            }
            closed.add(targetId);
            queue.push(targetId);
        }
    }
    return [...closed];
}

/**
 * Glyph names that reverse* from the seeds over font-deps. Composites such as
 * `adieresis` live as sources (`adieresis → a`), so cmap seed `a` only finds
 * them by inverting this graph — not by walking loaded glyph bodies.
 */
export function closeReverseComponentNamesFromDeps(options: {
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    seedNames: string[];
    catalog: Array<{ glyphId: string; name: string }>;
}): string[] {
    const nameToId = new Map(
        options.catalog.map((entry) => [entry.name, entry.glyphId])
    );
    const idToName = new Map(
        options.catalog.map((entry) => [entry.glyphId, entry.name])
    );
    const seedNameSet = new Set(options.seedNames);
    const seedIds = [
        ...new Set(
            options.seedNames
                .map((name) => nameToId.get(name))
                .filter((id): id is string => Boolean(id))
        )
    ];
    if (!seedIds.length) {
        return [];
    }
    const edges = mergeHydrationEdges(options.edges, options.catalog);
    const reverseComponentAdj = invertForwardEdges(edges, 'component');
    const working = closeSet(seedIds, reverseComponentAdj);
    const bases = encodedBaseGlyphIds({
        seedIds,
        edges,
        catalog: options.catalog
    });
    const dependents = closeSet(bases, reverseComponentAdj);
    return [...new Set([...working, ...dependents])]
        .map((id) => idToName.get(id))
        .filter((name): name is string => typeof name === 'string')
        .filter((name) => !seedNameSet.has(name));
}

export function closeComponentNamesFromFontJson(options: {
    fontJson: Record<string, unknown>;
    seedNames: string[];
}): string[] {
    const catalog = catalogEntriesForDepsParse(options.fontJson);
    const nameToId = new Map(
        catalog.map((entry) => [entry.name, entry.glyphId])
    );
    const idToName = new Map(
        catalog.map((entry) => [entry.glyphId, entry.name])
    );
    const seedIds = [
        ...new Set(
            options.seedNames
                .map((name) => nameToId.get(name))
                .filter((id): id is string => Boolean(id))
        )
    ];
    if (!seedIds.length) {
        return [];
    }
    const seedNameSet = new Set(options.seedNames);
    return closeForwardComponentIds({
        glyphs: listGlyphRecords(options.fontJson),
        catalog,
        seedIds
    })
        .map((id) => idToName.get(id))
        .filter((name): name is string => typeof name === 'string')
        .filter((name) => !seedNameSet.has(name));
}

export function mergeFontDepEdges(
    base: Record<string, Record<string, FontDepEdgeKind>>,
    extra: Record<string, Record<string, FontDepEdgeKind>>
): Record<string, Record<string, FontDepEdgeKind>> {
    const merged: Record<string, Record<string, FontDepEdgeKind>> = {};
    for (const source of [base, extra]) {
        for (const [glyphId, targets] of Object.entries(source)) {
            const mergedTargets = (merged[glyphId] ||= {});
            for (const [targetId, kind] of Object.entries(targets)) {
                mergedTargets[targetId] = mergeEdgeKind(
                    mergedTargets[targetId],
                    kind
                );
            }
        }
    }
    return merged;
}

function isLikelyMarkGlyphName(name: string): boolean {
    return (
        /(?:^|[._-])(?:comb|mark)(?:$|[._-])/i.test(name) || /comb$/i.test(name)
    );
}

type HydrationCatalogEntry = {
    glyphId: string;
    name: string;
    componentIds?: string[];
};

function mergeHydrationEdges(
    depsEdges: Record<string, Record<string, FontDepEdgeKind>>,
    catalog?: HydrationCatalogEntry[]
): Record<string, Record<string, FontDepEdgeKind>> {
    if (!catalog?.length) {
        return depsEdges;
    }
    let merged: Record<string, Record<string, FontDepEdgeKind>> | null = null;
    for (const entry of catalog) {
        const componentIds = entry.componentIds;
        if (!Array.isArray(componentIds) || !componentIds.length) {
            continue;
        }
        const sourceId = entry.glyphId;
        const existingTargets = depsEdges[sourceId];
        let nextTargets: Record<string, FontDepEdgeKind> | null = null;
        for (const targetId of componentIds) {
            if (!targetId || targetId === sourceId) {
                continue;
            }
            const current = (nextTargets ?? existingTargets)?.[targetId];
            const nextKind = mergeEdgeKind(current, 'component');
            if (nextKind === current) {
                continue;
            }
            if (!nextTargets) {
                nextTargets = existingTargets ? { ...existingTargets } : {};
            }
            nextTargets[targetId] = nextKind;
        }
        if (nextTargets) {
            if (!merged) {
                merged = { ...depsEdges };
            }
            merged[sourceId] = nextTargets;
        }
    }
    return merged ?? depsEdges;
}

/**
 * Encoded base glyphs for a cmap/text seed. A simple glyph (`a`) is its
 * own base. A composite seed (`adieresis`) contributes non-mark
 * components (`a`) so reverse-close can reach that family. Do not pass
 * layout alts through this helper — they are reverse-close origins as
 * themselves, not via their stem components.
 */
export function encodedBaseGlyphIds(options: {
    seedIds: string[];
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: Array<{ glyphId: string; name: string }>;
}): string[] {
    const bases = new Set(options.seedIds.filter(Boolean));
    const idToName = new Map(
        (options.catalog || []).map((entry) => [entry.glyphId, entry.name])
    );
    for (const seedId of [...bases]) {
        const targets = Object.entries(options.edges[seedId] || {}).filter(
            ([, kind]) => kind === 'component' || kind === 'both'
        );
        const strictIds = targets
            .filter(([, kind]) => kind === 'component')
            .map(([targetId]) => targetId);
        const bothIds = targets
            .filter(([, kind]) => kind === 'both')
            .map(([targetId]) => targetId);
        const hasMark = [...strictIds, ...bothIds].some((targetId) =>
            isLikelyMarkGlyphName(idToName.get(targetId) || '')
        );
        // A lone `both` edge is usually a sidebearing stem (`a.ss03` → `o`),
        // not an encoded letter base. Promote `both` only for composites.
        const promote = [
            ...strictIds,
            ...(hasMark || targets.length >= 2 ? bothIds : [])
        ];
        for (const componentId of promote) {
            if (!isLikelyMarkGlyphName(idToName.get(componentId) || '')) {
                bases.add(componentId);
            }
        }
    }
    return [...bases];
}

function edgeHasKind(
    kind: FontDepEdgeKind,
    wanted: 'component' | 'metrics-key',
    exact = false
): boolean {
    if (exact) {
        return kind === wanted;
    }
    return kind === wanted || kind === 'both';
}

export function invertForwardEdges(
    edges: Record<string, Record<string, FontDepEdgeKind>>,
    kind?: 'component' | 'metrics-key'
): Record<string, string[]> {
    const reverse: Record<string, string[]> = {};
    for (const [source, targets] of Object.entries(edges)) {
        for (const [target, edgeKind] of Object.entries(targets)) {
            if (kind && !edgeHasKind(edgeKind, kind)) {
                continue;
            }
            if (!reverse[target]) {
                reverse[target] = [source];
            } else {
                reverse[target].push(source);
            }
        }
    }
    return reverse;
}

function invertForwardEdgesAll(
    edges: Record<string, Record<string, FontDepEdgeKind>>
): {
    component: Record<string, string[]>;
    metricsKey: Record<string, string[]>;
    all: Record<string, string[]>;
} {
    const component: Record<string, string[]> = {};
    const metricsKey: Record<string, string[]> = {};
    const all: Record<string, string[]> = {};
    for (const [source, targets] of Object.entries(edges)) {
        for (const [target, edgeKind] of Object.entries(targets)) {
            const allList = all[target];
            if (allList) {
                allList.push(source);
            } else {
                all[target] = [source];
            }
            if (edgeHasKind(edgeKind, 'component')) {
                const compList = component[target];
                if (compList) {
                    compList.push(source);
                } else {
                    component[target] = [source];
                }
            }
            if (edgeHasKind(edgeKind, 'metrics-key')) {
                const metricsList = metricsKey[target];
                if (metricsList) {
                    metricsList.push(source);
                } else {
                    metricsKey[target] = [source];
                }
            }
        }
    }
    return { component, metricsKey, all };
}

function closeSet(
    seeds: string[],
    adjacency: Record<string, string[] | Record<string, FontDepEdgeKind>>,
    filter?: { kind: 'component' | 'metrics-key'; exact?: boolean }
): Set<string> {
    const closed = new Set(seeds);
    const queue = [...seeds];
    while (queue.length) {
        const current = queue.pop()!;
        const neighbors = adjacency[current];
        if (!neighbors) {
            continue;
        }
        if (Array.isArray(neighbors)) {
            for (const id of neighbors) {
                if (!closed.has(id)) {
                    closed.add(id);
                    queue.push(id);
                }
            }
        } else if (filter) {
            for (const [id, edgeKind] of Object.entries(neighbors)) {
                if (
                    edgeHasKind(edgeKind, filter.kind, filter.exact) &&
                    !closed.has(id)
                ) {
                    closed.add(id);
                    queue.push(id);
                }
            }
        } else {
            for (const id of Object.keys(neighbors)) {
                if (!closed.has(id)) {
                    closed.add(id);
                    queue.push(id);
                }
            }
        }
    }
    return closed;
}

/**
 * Glyphs whose stored data an edit of `editableIds` rewrites through
 * metrics keys: sidebearing inheritors (`a.wide` keyed to `a`), and from
 * there every further metrics inheritor and composite (automatic
 * composites store translations and width derived from their parts).
 * Reverse component edges out of `editableIds` themselves are not
 * followed: the working reverse close already holds those composites, and
 * a nested part (`dieresiscomb`) must reach its full write closure before
 * it is edited (`sparseWriteClosureIds`).
 */
function metricsWriteTargets(options: {
    editableIds: Iterable<string>;
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    reverseMetrics?: Record<string, string[]>;
    reverseAll?: Record<string, string[]>;
}): Set<string> {
    const editable = new Set(options.editableIds);
    const reverseMetrics =
        options.reverseMetrics ??
        invertForwardEdges(options.edges, 'metrics-key');
    const reverseAll = options.reverseAll ?? invertForwardEdges(options.edges);
    const targets = new Set<string>();
    const queue: string[] = [];
    const reach = (id: string) => {
        if (!editable.has(id) && !targets.has(id)) {
            targets.add(id);
            queue.push(id);
        }
    };
    for (const id of editable) {
        for (const inheritor of reverseMetrics[id] || []) {
            reach(inheritor);
        }
    }
    while (queue.length) {
        for (const dependent of reverseAll[queue.pop()!] || []) {
            reach(dependent);
        }
    }
    return targets;
}

/**
 * Every glyph whose stored data an edit of `sourceIds` may rewrite:
 * reverse* over component and metrics-key edges (composites rebuild from
 * their parts, metrics keys follow their source). In a sparse session all
 * of these must be resident before a source is edited, or the cascade
 * silently skips them and their stored data goes stale.
 */
export function sparseWriteClosureIds(options: {
    sourceIds: Iterable<string>;
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: HydrationCatalogEntry[];
}): string[] {
    const sources = [...new Set(options.sourceIds)].filter(Boolean);
    const closed = closeSet(
        sources,
        invertForwardEdges(mergeHydrationEdges(options.edges, options.catalog))
    );
    for (const id of sources) {
        closed.delete(id);
    }
    return [...closed];
}

export type SparseHydrationPartition = {
    workingIds: string[];
    hiddenIds: string[];
    loadIds: string[];
};

export type SparseHydrationPlan = SparseHydrationPartition & {
    missingIds: string[];
};

/**
 * Directed sparse close.
 *
 * Working: requested seeds ∪ layout alts ∪ encoded bases of seeds,
 * reverse* over component/`both` (composites of `a`), then forward*
 * over strict `component` so nested outline parts are working.
 * A `both` edge is a sidebearing plus a (often false) component tag —
 * load that stem hidden, like `n`/`l`. Layout alts come from feature
 * code, not from glyph names.
 *
 * Hidden: metrics-key and `both` sources of working (`n`, `l`, `o`) ∪
 * glyphs that inherit sidebearings from working (`a.wide` keyed to
 * `a`) ∪ those inheritors' nested components, minus working. Do not
 * reverse metrics-key or component from hidden sources (`h`/`ntilde`
 * from `n`). Do not GSUB-close the reverse set. Do not infer from
 * glyph names.
 */
export function computeSparseHydrationPartition(options: {
    seedIds: string[];
    layoutIds?: string[];
    previousWorkingIds?: string[];
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: Array<{ glyphId: string; name: string }>;
}): SparseHydrationPartition {
    const edges = mergeHydrationEdges(options.edges, options.catalog);
    const layoutIds = [...new Set(options.layoutIds || [])];
    const previousWorkingIds = [...new Set(options.previousWorkingIds || [])];
    // Promote encoded bases only for requested seeds (`adieresis` → `a`).
    // Layout alts (`a.ss03`) often have `both` edges onto unrelated stems
    // (`o`); treating those as reverse-close origins hydrates most of Latin.
    const reverseOrigins = [
        ...encodedBaseGlyphIds({
            seedIds: options.seedIds,
            edges,
            catalog: options.catalog
        }),
        ...layoutIds
    ];
    const reverseEdges = invertForwardEdgesAll(edges);
    const reverseWorking = closeSet(reverseOrigins, reverseEdges.component);
    const nestedParts = closeSet([...reverseWorking], edges, {
        kind: 'component',
        exact: true
    });
    const seedIds = new Set(options.seedIds.filter(Boolean));
    const layoutSet = new Set(layoutIds);
    const isMetricsStemOf = (id: string, family: Set<string>): boolean => {
        const parents = reverseEdges.metricsKey[id];
        if (!parents) {
            return false;
        }
        for (const source of parents) {
            if (family.has(source)) {
                return true;
            }
        }
        return false;
    };
    const working = new Set(nestedParts);
    for (const id of [...working]) {
        if (reverseWorking.has(id) || seedIds.has(id) || layoutSet.has(id)) {
            continue;
        }
        if (
            isMetricsStemOf(id, working) ||
            isMetricsStemOf(id, reverseWorking)
        ) {
            working.delete(id);
        }
    }
    // Already-chosen glyphs stay working. They do not start another reverse
    // or forward close, so a new composite or base is discovered only when
    // the caller passes those glyphs as seeds. They are editable, so their
    // write dependents below must still be resident.
    for (const id of previousWorkingIds) {
        if (
            !id ||
            working.has(id) ||
            isMetricsStemOf(id, working) ||
            isMetricsStemOf(id, reverseWorking)
        ) {
            continue;
        }
        working.add(id);
    }
    const metricsPool = closeSet([...working], options.edges, {
        kind: 'metrics-key'
    });
    const writeTargets = metricsWriteTargets({
        editableIds: working,
        edges,
        reverseMetrics: reverseEdges.metricsKey,
        reverseAll: reverseEdges.all
    });
    const inheritorParts = closeSet([...writeTargets], edges, {
        kind: 'component'
    });
    const hiddenSeeds = [
        ...new Set([...metricsPool, ...writeTargets, ...inheritorParts])
    ].filter((id) => !working.has(id));
    // Hidden support still needs all of its own forward prerequisites. Keep it
    // hidden unless it was independently promoted into the working set.
    const hiddenDependencies = closeSet(hiddenSeeds, edges);
    const hidden = [...hiddenDependencies].filter((id) => !working.has(id));
    const workingIds = [...working];
    return {
        workingIds,
        hiddenIds: hidden,
        loadIds: [...workingIds, ...hidden]
    };
}

/**
 * Compile hydration: seeds + layout + explicit visible dependents, then
 * forward component/metrics-key prerequisites only. Does not reverse-close
 * the composite family of a typed base glyph.
 */
export function planCompileHydration(options: {
    seedIds: string[];
    layoutIds?: string[];
    visibleIds?: string[];
    catalogIds: string[];
    loadedIds?: Iterable<string>;
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: Array<{ glyphId: string; name: string }>;
}): SparseHydrationPlan {
    const catalog = new Set(options.catalogIds);
    const working = [
        ...new Set([
            ...options.seedIds,
            ...(options.layoutIds || []),
            ...(options.visibleIds || [])
        ])
    ].filter((id) => id && catalog.has(id));
    if (!working.length) {
        return {
            workingIds: [],
            hiddenIds: [],
            loadIds: [],
            missingIds: []
        };
    }
    const edges = mergeHydrationEdges(options.edges, options.catalog);
    const forward = closeSet(working, edges);
    const workingSet = new Set(working);
    const hiddenIds = [...forward].filter(
        (id) => catalog.has(id) && !workingSet.has(id)
    );
    const loadIds = [...new Set([...working, ...hiddenIds])];
    const loaded = new Set(options.loadedIds || []);
    return {
        workingIds: working,
        hiddenIds,
        loadIds,
        missingIds: loadIds.filter((id) => !loaded.has(id))
    };
}

export function planSparseHydration(options: {
    seedIds: string[];
    layoutIds?: string[];
    previousWorkingIds?: string[];
    catalogIds: string[];
    loadedIds?: Iterable<string>;
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: Array<{ glyphId: string; name: string }>;
}): SparseHydrationPlan {
    const catalog = new Set(options.catalogIds);
    const hasSeeds =
        options.seedIds.length > 0 ||
        (options.layoutIds || []).length > 0 ||
        (options.previousWorkingIds || []).length > 0;
    if (!hasSeeds) {
        return {
            workingIds: [],
            hiddenIds: [],
            loadIds: [],
            missingIds: []
        };
    }
    const partition = computeSparseHydrationPartition({
        seedIds: options.seedIds,
        layoutIds: options.layoutIds,
        previousWorkingIds: options.previousWorkingIds,
        edges: options.edges,
        catalog: options.catalog
    });
    const workingIds = partition.workingIds.filter((id) => catalog.has(id));
    const hiddenIds = partition.hiddenIds.filter((id) => catalog.has(id));
    const loadIds = [...new Set([...workingIds, ...hiddenIds])];
    const loaded = new Set(options.loadedIds || []);
    return {
        workingIds,
        hiddenIds,
        loadIds,
        missingIds: loadIds.filter((id) => !loaded.has(id))
    };
}

/**
 * IDs that must be resident (working ∪ hidden). Prefer
 * `computeSparseHydrationPartition` / `planSparseHydration` when the caller
 * needs the working/hidden split.
 */
export function computeSparseHydrationSet(options: {
    seedIds: string[];
    layoutIds?: string[];
    previousWorkingIds?: string[];
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: Array<{ glyphId: string; name: string }>;
}): string[] {
    return computeSparseHydrationPartition(options).loadIds;
}

/**
 * When every live catalog glyph body is present, replace the denormalized
 * projection with a full rebuild so reverse dependents survive sparse seed.
 */
export function writeCompleteFontDepsIfLoaded(
    depsMap: Y.Map<unknown>,
    fontJson: Record<string, unknown>
): boolean {
    const glyphs = listGlyphRecords(fontJson);
    const owned = catalogFromCoreJson(fontJson);
    if (!owned) {
        return false;
    }
    const liveIds = liveCatalogGlyphIds(owned.glyphCatalog);
    const loadedIds = new Set(
        glyphs.map((glyph) => ensureImmutableGlyphId(glyph)).filter(Boolean)
    );
    if (liveIds.some((glyphId) => !loadedIds.has(glyphId))) {
        return false;
    }
    writeFontDepsYMap(depsMap, buildFontDepsIndex(fontJson));
    return true;
}

/**
 * Catalog IDs to hydrate for a UI seed set. Empty seeds load nothing.
 * OT/layout IDs are names-or-ids already resolved by the caller.
 */
export function glyphIdsForSparseHydration(options: {
    catalogIds: string[];
    seedIds?: string[];
    layoutIds?: string[];
    previousWorkingIds?: string[];
    loadedIds?: Iterable<string>;
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: Array<{ glyphId: string; name: string }>;
}): string[] {
    return planSparseHydration({
        catalogIds: options.catalogIds,
        seedIds: options.seedIds || [],
        layoutIds: options.layoutIds,
        previousWorkingIds: options.previousWorkingIds,
        loadedIds: options.loadedIds,
        edges: options.edges,
        catalog: options.catalog
    }).loadIds;
}

/** Leftover CRDT key. The editor must not persist the sparse working set here. */
const DEPS_WORKING_KEY = 'working';

export function readWorkingGlyphIds(depsMap: Y.Map<unknown>): string[] {
    const working = depsMap.get(DEPS_WORKING_KEY);
    if (!(working instanceof Y.Map) || working.size === 0) {
        return [];
    }
    const ids: string[] = [];
    working.forEach((value, glyphId) => {
        if (value === '1' && glyphId) {
            ids.push(glyphId);
        }
    });
    return ids;
}

export function writeWorkingGlyphIds(
    depsMap: Y.Map<unknown>,
    glyphIds: string[]
): void {
    replaceScalarMap(
        ensureChildMap(depsMap, DEPS_WORKING_KEY),
        Object.fromEntries(
            [...new Set(glyphIds.filter(Boolean))].map((id) => [id, '1'])
        )
    );
}

/**
 * Substitution targets of the requested seeds (`sub a by a.ss03`), not the
 * rest of the lookup (`g`, `l`, `y` in the same ss03/ss04 feature).
 */
export function layoutSubstitutionIdsFromFeatureCode(options: {
    featureCode: string;
    seedIds: string[];
    catalog: Array<{ glyphId: string; name: string }>;
}): string[] {
    return closeLayoutSubstitutionsFromFeatureCode(options);
}

/**
 * Reachability close over GSUB `sub`/`rsub` rules: 1:1 class rules,
 * multi-glyph ccmp decompositions, and init/medi/fina. A rule fires only
 * when every input slot already has a seed (no ligature-partner spill
 * from `ordn` / `sub N o period by numero`).
 */
export function closeLayoutSubstitutionsFromFeatureCode(options: {
    featureCode: string;
    seedIds: string[];
    catalog: Array<{ glyphId: string; name: string }>;
}): string[] {
    const nameToId = new Map(
        options.catalog.map((entry) => [entry.name, entry.glyphId])
    );
    const idToName = new Map(
        options.catalog.map((entry) => [entry.glyphId, entry.name])
    );
    const catalogNames = new Set(
        options.catalog.map((entry) => entry.name).filter(Boolean)
    );
    const seedNames = [
        ...new Set(
            options.seedIds
                .map((id) => idToName.get(id))
                .filter((name): name is string => Boolean(name))
        )
    ];
    if (!seedNames.length || !options.featureCode) {
        return [];
    }
    const closedNames = closeSubstitutionNames(
        options.featureCode,
        seedNames,
        catalogNames
    );
    const ids: string[] = [];
    const seen = new Set<string>();
    const seedNameSet = new Set(seedNames);
    const seedIdSet = new Set(options.seedIds);
    for (const name of closedNames) {
        if (seedNameSet.has(name)) {
            continue;
        }
        const id = nameToId.get(name);
        if (!id || seedIdSet.has(id) || seen.has(id)) {
            continue;
        }
        seen.add(id);
        ids.push(id);
    }
    return ids;
}

type SubstitutionRule = {
    inputs: string[][];
    outputs: string[][];
};

function stripFeaComments(featureCode: string): string {
    return featureCode.replace(/#[^\n]*/g, ' ');
}

function parseFeaClasses(
    featureCode: string,
    catalogNames: Set<string>
): Map<string, string[]> {
    const classes = new Map<string, string[]>();
    const pattern = /@([A-Za-z0-9._-]+)\s*=\s*\[([^\]]*)\]/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(featureCode))) {
        const members = tokenizeFeaGlyphList(match[2], classes, catalogNames);
        classes.set(match[1], members.flat());
    }
    return classes;
}

function tokenizeFeaGlyphList(
    raw: string,
    classes: Map<string, string[]>,
    catalogNames: Set<string>
): string[][] {
    const sequence: string[][] = [];
    const tokens = raw.match(/@?[A-Za-z0-9._-]+/g) || [];
    for (const token of tokens) {
        if (token.startsWith('@')) {
            const members = classes.get(token.slice(1));
            if (members?.length) {
                sequence.push([...members]);
            }
            continue;
        }
        if (catalogNames.has(token)) {
            sequence.push([token]);
        }
    }
    return sequence;
}

function parseBracketGroups(side: string): string[] {
    const groups: string[] = [];
    let rest = side;
    while (rest.length) {
        const start = rest.indexOf('[');
        if (start < 0) {
            if (rest.trim()) {
                groups.push(rest);
            }
            break;
        }
        if (start > 0) {
            groups.push(rest.slice(0, start));
        }
        const end = rest.indexOf(']', start);
        if (end < 0) {
            groups.push(rest.slice(start));
            break;
        }
        groups.push(rest.slice(start, end + 1));
        rest = rest.slice(end + 1);
    }
    return groups;
}

function parseFeaSubstitutionSide(
    side: string,
    classes: Map<string, string[]>,
    catalogNames: Set<string>
): string[][] {
    const sequence: string[][] = [];
    for (const group of parseBracketGroups(side)) {
        const trimmed = group.trim();
        if (!trimmed) {
            continue;
        }
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            const alts = tokenizeFeaGlyphList(
                trimmed.slice(1, -1),
                classes,
                catalogNames
            ).flat();
            if (alts.length) {
                sequence.push(alts);
            }
            continue;
        }
        sequence.push(...tokenizeFeaGlyphList(trimmed, classes, catalogNames));
    }
    return sequence;
}

function parseFeaSubstitutionRules(
    featureCode: string,
    catalogNames: Set<string>
): SubstitutionRule[] {
    const stripped = stripFeaComments(featureCode);
    const classes = parseFeaClasses(stripped, catalogNames);
    const rules: SubstitutionRule[] = [];
    const pattern =
        /(ignore\s+)?(?:reversesub|rsub|substitute|sub)\s+([^;]+);/gi;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(stripped))) {
        if (match[1]) {
            continue;
        }
        const clause = match[2];
        const split = clause.split(/\s+by\s+/i);
        if (split.length !== 2) {
            continue;
        }
        const inputs = parseFeaSubstitutionSide(
            split[0],
            classes,
            catalogNames
        );
        const outputs = parseFeaSubstitutionSide(
            split[1],
            classes,
            catalogNames
        );
        if (!inputs.length || !outputs.length) {
            continue;
        }
        rules.push({ inputs, outputs });
    }
    return rules;
}

function ruleOutputsForClosedSet(
    rule: SubstitutionRule,
    closed: Set<string>
): string[] {
    const triggered = rule.inputs.every((alts) =>
        alts.some((name) => closed.has(name))
    );
    if (!triggered) {
        return [];
    }
    if (
        rule.inputs.length === 1 &&
        rule.outputs.length === 1 &&
        rule.inputs[0].length === rule.outputs[0].length &&
        rule.inputs[0].length > 1
    ) {
        const added: string[] = [];
        for (let index = 0; index < rule.inputs[0].length; index++) {
            if (closed.has(rule.inputs[0][index])) {
                added.push(rule.outputs[0][index]);
            }
        }
        return added;
    }
    return rule.outputs.flat();
}

function closeSubstitutionNames(
    featureCode: string,
    seedNames: string[],
    catalogNames: Set<string>
): Set<string> {
    const closed = new Set(seedNames);
    const rules = parseFeaSubstitutionRules(featureCode, catalogNames);
    let grew = true;
    while (grew) {
        grew = false;
        for (const rule of rules) {
            const added = ruleOutputsForClosedSet(rule, closed);
            for (const name of added) {
                if (!closed.has(name) && catalogNames.has(name)) {
                    closed.add(name);
                    grew = true;
                }
            }
        }
    }
    return closed;
}

export type CloseLayoutFromFea = (
    featureCode: string,
    glyphNames: string[],
    seedNames: string[]
) => string[];

function defaultCloseLayoutFromFea(
    featureCode: string,
    glyphNames: string[],
    seedNames: string[]
): string[] {
    try {
        const wasm = require('../../wasm-dist/babelfont_fontc_web');
        if (typeof wasm.close_layout_from_fea === 'function') {
            const closed = JSON.parse(
                wasm.close_layout_from_fea(
                    featureCode,
                    JSON.stringify(glyphNames),
                    JSON.stringify(seedNames)
                )
            ) as string[];
            if (Array.isArray(closed)) {
                return closed;
            }
        }
    } catch {
        // Node tests and incomplete WASM builds fall back to the JS walker.
    }
    return [
        ...closeSubstitutionNames(featureCode, seedNames, new Set(glyphNames))
    ];
}

/**
 * close_layout(seeds) from AFDKO feature text + catalog names.
 * OT stays on the user-chosen seeds; never close_layout the reverse set.
 */
function feaBlockCode(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    const record = asRecord(value);
    if (typeof record?.code === 'string') {
        return record.code;
    }
    return '';
}

/**
 * AFDKO text from babelfont `features`. Y.Doc snapshots store
 * `features.features` as `[tag, codeString]` (see `fromYType`); on-disk JSON
 * uses `[tag, { code }]`.
 */
export function afdkoFeatureCodeFromFontJson(
    fontJson: Record<string, unknown>
): string {
    const features = fontJson.features;
    if (typeof features === 'string') {
        return features;
    }
    if (!features || typeof features !== 'object' || Array.isArray(features)) {
        return '';
    }
    const record = features as {
        classes?: Record<string, unknown>;
        prefixes?: Record<string, unknown>;
        features?: unknown[];
    };
    const parts: string[] = [];
    for (const [className, classData] of Object.entries(record.classes || {})) {
        parts.push(`@${className} = [${feaBlockCode(classData)}];\n`);
    }
    for (const [prefixName, prefix] of Object.entries(record.prefixes || {})) {
        if (prefixName !== 'anonymous') {
            parts.push(`# Prefix: ${prefixName}\n`);
        }
        const prefixCode = feaBlockCode(prefix);
        if (prefixCode) {
            parts.push(prefixCode);
        }
        parts.push('\n');
    }
    const featureEntries = Array.isArray(record.features)
        ? record.features
        : [];
    for (const entry of featureEntries) {
        const tag = Array.isArray(entry)
            ? entry[0]
            : typeof asRecord(entry)?.tag === 'string'
              ? asRecord(entry)?.tag
              : '';
        const code = Array.isArray(entry)
            ? feaBlockCode(entry[1])
            : feaBlockCode(entry);
        if (typeof tag !== 'string' || !tag) {
            continue;
        }
        parts.push(`feature ${tag} {\n${code}\n} ${tag};\n`);
    }
    return parts.join('');
}

const LAYOUT_CLOSE_CACHE_LIMIT = 32;
const LAYOUT_CLOSE_BUCKET_LIMIT = 4;
let lastLayoutCatalogNames: string[] | null = null;
let lastLayoutCatalogKey = '';
const layoutCloseBuckets: Array<{
    featureCode: string;
    catalogKey: string;
    entries: Map<string, string[]>;
}> = [];

function layoutCatalogNamesKey(catalogNames: string[]): string {
    if (
        lastLayoutCatalogNames &&
        lastLayoutCatalogNames.length === catalogNames.length
    ) {
        let same = true;
        for (let i = 0; i < catalogNames.length; i += 1) {
            if (lastLayoutCatalogNames[i] !== catalogNames[i]) {
                same = false;
                break;
            }
        }
        if (same) {
            return lastLayoutCatalogKey;
        }
    }
    const key = catalogNames.slice().sort().join('\0');
    lastLayoutCatalogNames = catalogNames;
    lastLayoutCatalogKey = key;
    return key;
}

function getLayoutCloseBucket(
    featureCode: string,
    catalogNames: string[]
): Map<string, string[]> {
    const catalogKey = layoutCatalogNamesKey(catalogNames);
    for (let i = 0; i < layoutCloseBuckets.length; i += 1) {
        const existing = layoutCloseBuckets[i];
        if (
            existing.featureCode === featureCode &&
            existing.catalogKey === catalogKey
        ) {
            // Promote hit to MRU (tail) so eviction drops the least-recently used.
            if (i !== layoutCloseBuckets.length - 1) {
                layoutCloseBuckets.splice(i, 1);
                layoutCloseBuckets.push(existing);
            }
            return existing.entries;
        }
    }
    const entries = new Map<string, string[]>();
    layoutCloseBuckets.push({ featureCode, catalogKey, entries });
    if (layoutCloseBuckets.length > LAYOUT_CLOSE_BUCKET_LIMIT) {
        layoutCloseBuckets.shift();
    }
    return entries;
}

function layoutSeedNamesKey(seedNames: string[]): string {
    return seedNames.length <= 1
        ? (seedNames[0] ?? '')
        : seedNames.slice().sort().join('\0');
}

export function layoutGlyphIdsFromFeatureCode(options: {
    featureCode: string;
    seedIds: string[];
    catalog: Array<{ glyphId: string; name: string }>;
    closeLayoutFromFea?: CloseLayoutFromFea | null;
}): string[] {
    const nameToId = new Map(
        options.catalog.map((entry) => [entry.name, entry.glyphId])
    );
    const idToName = new Map(
        options.catalog.map((entry) => [entry.glyphId, entry.name])
    );
    const seedNameList = [
        ...new Set(
            options.seedIds
                .map((id) => idToName.get(id))
                .filter((name): name is string => Boolean(name))
        )
    ];
    if (!seedNameList.length || !options.featureCode) {
        return [];
    }

    const seedIdSet = new Set(options.seedIds);
    const catalogNames = [...nameToId.keys()];
    const canCache = options.closeLayoutFromFea === undefined;
    const bucket = canCache
        ? getLayoutCloseBucket(options.featureCode, catalogNames)
        : null;
    const seedKey = canCache ? layoutSeedNamesKey(seedNameList) : '';
    if (bucket) {
        const hit = bucket.get(seedKey);
        if (hit) {
            const ids: string[] = [];
            for (const name of hit) {
                const id = nameToId.get(name);
                if (id && !seedIdSet.has(id)) {
                    ids.push(id);
                }
            }
            return ids;
        }
    }

    const closeLayout =
        options.closeLayoutFromFea === undefined
            ? defaultCloseLayoutFromFea
            : options.closeLayoutFromFea;
    if (!closeLayout) {
        throw new TypeError('close_layout_from_fea is required');
    }
    const closed = closeLayout(options.featureCode, catalogNames, seedNameList);
    const closedNames = new Set(
        Array.isArray(closed)
            ? closed.filter((name) => typeof name === 'string')
            : []
    );
    const ids: string[] = [];
    for (const name of closedNames) {
        const id = nameToId.get(name);
        if (id && !seedIdSet.has(id)) {
            ids.push(id);
        }
    }
    if (bucket) {
        bucket.set(seedKey, [...closedNames]);
        if (bucket.size > LAYOUT_CLOSE_CACHE_LIMIT) {
            const oldest = bucket.keys().next().value;
            if (oldest !== undefined) {
                bucket.delete(oldest);
            }
        }
    }
    return ids;
}

/**
 * Catalog glyph IDs encoded by `text=` characters (Unicode cmap), in first
 * appearance order. Unmapped codepoints are skipped.
 */
export function seedGlyphIdsFromText(
    fontJson: Record<string, unknown>,
    text: string
): string[] {
    if (!text) {
        return [];
    }
    const owned = catalogFromCoreJson(fontJson);
    if (!owned) {
        return [];
    }
    const liveIds = new Set(liveCatalogGlyphIds(owned.glyphCatalog));
    const nameToId = new Map(
        Object.values(owned.glyphCatalog)
            .filter((entry) => entry.deleted !== true && entry.name)
            .map((entry) => [entry.name, entry.glyphId])
    );
    const ids: string[] = [];
    const seen = new Set<string>();
    const addGlyph = (glyphId: string) => {
        if (liveIds.has(glyphId) && !seen.has(glyphId)) {
            seen.add(glyphId);
            ids.push(glyphId);
        }
    };
    const addCodepoint = (codepoint: number) => {
        const members = owned.codepointIndex[String(codepoint)] || [];
        for (const glyphId of members) {
            addGlyph(glyphId);
        }
    };
    for (const normalized of new Set([
        text,
        text.normalize('NFC'),
        text.normalize('NFD')
    ])) {
        let index = 0;
        while (index < normalized.length) {
            if (
                normalized[index] === '/' &&
                index + 1 < normalized.length &&
                normalized[index + 1] === '/'
            ) {
                addCodepoint('/'.codePointAt(0)!);
                index += 2;
                continue;
            }
            if (normalized[index] === '/') {
                let cursor = index + 1;
                while (
                    cursor < normalized.length &&
                    normalized[cursor] !== '/' &&
                    !/\s/.test(normalized[cursor])
                ) {
                    cursor += 1;
                }
                const tokenName = normalized.slice(index + 1, cursor);
                const terminator = normalized[cursor] || '';
                if (
                    tokenName &&
                    (terminator === '/' ||
                        !terminator ||
                        /\s/.test(terminator)) &&
                    nameToId.has(tokenName)
                ) {
                    addGlyph(nameToId.get(tokenName)!);
                    index =
                        cursor +
                        (terminator === '/' || /\s/.test(terminator) ? 1 : 0);
                    continue;
                }
            }
            const codepoint = normalized.codePointAt(index);
            if (codepoint === undefined) {
                index += 1;
                continue;
            }
            addCodepoint(codepoint);
            index += codepoint > 0xffff ? 2 : 1;
        }
    }
    return ids;
}

export function resolveHydrationSeeds(options: {
    fontJson: Record<string, unknown>;
    text?: string;
    glyphNames?: string[];
}): { seedIds: string[]; layoutIds: string[] } {
    const catalog = catalogEntriesForDepsParse(options.fontJson);
    const nameToId = new Map(
        catalog.map((entry) => [entry.name, entry.glyphId])
    );
    const fromText = options.text
        ? seedGlyphIdsFromText(options.fontJson, options.text)
        : [];
    const fromNames = [
        ...new Set(
            (options.glyphNames || [])
                .map((name) => nameToId.get(name))
                .filter((id): id is string => Boolean(id))
        )
    ];
    const seedIds = [...new Set([...fromText, ...fromNames])];
    if (!seedIds.length) {
        return { seedIds, layoutIds: [] };
    }
    return {
        seedIds,
        layoutIds: layoutGlyphIdsFromFeatureCode({
            featureCode: afdkoFeatureCodeFromFontJson(options.fontJson),
            seedIds,
            catalog
        })
    };
}

export function sparseHydrationSeedsFromText(
    fontJson: Record<string, unknown>,
    text: string
): { seedIds: string[]; layoutIds: string[] } {
    return resolveHydrationSeeds({ fontJson, text });
}

export function layoutSubstitutionNamesFromSeeds(options: {
    fontJson: Record<string, unknown>;
    seedNames: string[];
}): string[] {
    const catalog = catalogEntriesForDepsParse(options.fontJson);
    const nameToId = new Map(
        catalog.map((entry) => [entry.name, entry.glyphId])
    );
    const idToName = new Map(
        catalog.map((entry) => [entry.glyphId, entry.name])
    );
    const seedIds = [
        ...new Set(
            options.seedNames
                .map((name) => nameToId.get(name))
                .filter((id): id is string => Boolean(id))
        )
    ];
    if (!seedIds.length) {
        return [];
    }
    return layoutGlyphIdsFromFeatureCode({
        featureCode: afdkoFeatureCodeFromFontJson(options.fontJson),
        seedIds,
        catalog
    })
        .map((id) => idToName.get(id))
        .filter((name): name is string => Boolean(name));
}

export function seedGlyphIdsFromCoreJson(
    coreJson: Record<string, unknown>,
    preferredNames: string[] = []
): string[] {
    const owned = catalogFromCoreJson(coreJson);
    const catalog = owned ? Object.values(owned.glyphCatalog) : [];
    const nameToId = new Map<string, string>();
    const ids: string[] = [];
    for (const entry of catalog) {
        const id = entry.glyphId;
        const name = entry.name;
        if (!id) {
            continue;
        }
        ids.push(id);
        if (name) {
            nameToId.set(name, id);
        }
    }
    for (const name of preferredNames) {
        const id = nameToId.get(name);
        if (id) {
            return [id];
        }
    }
    const order = Array.isArray(coreJson.glyphOrder)
        ? coreJson.glyphOrder.map(String)
        : [];
    for (const name of order) {
        const id = nameToId.get(name);
        if (id) {
            return [id];
        }
    }
    return ids.slice(0, 1);
}

export function countYDocItems(doc: Y.Doc): number {
    let count = 0;
    doc.store.clients.forEach((structs) => {
        count += structs.length;
    });
    return count;
}

function replaceScalarMap(
    target: Y.Map<unknown>,
    next: Record<string, string>
): void {
    const nextKeys = new Set(Object.keys(next));
    for (const key of Array.from(target.keys())) {
        if (!nextKeys.has(key)) {
            target.delete(key);
        }
    }
    for (const [key, value] of Object.entries(next)) {
        if (target.get(key) !== value) {
            target.set(key, value);
        }
    }
}

function replaceNestedEdgeMaps(
    target: Y.Map<unknown>,
    next: Record<string, Record<string, FontDepEdgeKind>>
): void {
    const nextKeys = new Set(Object.keys(next));
    for (const key of Array.from(target.keys())) {
        if (!nextKeys.has(key)) {
            target.delete(key);
        }
    }
    for (const [sourceId, targets] of Object.entries(next)) {
        const sourceMap = ensureChildMap(target, sourceId);
        replaceScalarMap(sourceMap, targets);
    }
}

export function depsNeedUpdate(path: Array<string | number>): boolean {
    if (path[0] !== 'glyphs') {
        return false;
    }
    const changedField = String(path[path.length - 1] ?? '');
    // Only dependency-bearing leaves, plus whole-shape add/remove at a
    // `shapes` index. A drag, topology reorder, or plugin JSON must not
    // rebuild this glyph's dependency projection.
    if (
        changedField === 'reference' ||
        changedField === 'leftMetricsKey' ||
        changedField === 'rightMetricsKey' ||
        changedField === 'widthMetricsKey' ||
        changedField === 'metric_left' ||
        changedField === 'metric_right' ||
        changedField === 'metric_width' ||
        changedField === 'com.schriftgestalt.Glyphs.metricLeft' ||
        changedField === 'com.schriftgestalt.Glyphs.metricRight'
    ) {
        return true;
    }
    const shapesAt = path.lastIndexOf('shapes');
    if (
        changedField === 'shapes' ||
        changedField === 'format_specific' ||
        path.length === 2 ||
        (path.lastIndexOf('layers') >= 0 &&
            path.length === path.lastIndexOf('layers') + 2)
    ) {
        return true;
    }
    return (
        shapesAt >= 0 &&
        path.length === shapesAt + 2 &&
        /^\d+$/.test(String(path[shapesAt + 1] ?? ''))
    );
}
