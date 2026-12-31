/**
 * font-deps shard: UUID-keyed per-edge CRDT. No ranks, packed LWW rows,
 * or stored reverse graph. Glyph shards are authoritative; this is a
 * denormalized projection repaired from converged glyph bodies.
 */

import * as Y from '../rust-yrs';
import {
    asRecord,
    catalogFromCoreJson,
    collectGlyphComponentNames,
    ensureImmutableGlyphId,
    listGlyphRecords,
    liveCatalogGlyphIds
} from './cloud-glyph-catalog';
import type { HydratedShard } from '../cloud-adapter-shard-io';
import { getPathSegments, unpackReplayValue } from '../change-log';
import {
    getRustDocHandle,
    getRustDocMetaRevision,
    getRustDocTopologyRevision,
    parseMetricsKeyText,
    type GlyphNameLookup
} from '../rust-doc-store';
import {
    applySparseResidencyBudget,
    HYDRATE_BATCH_MAX_REQUESTS
} from './cloud-shard-limits';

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

function pushRecordMetricKeys(
    record: Record<string, unknown> | null,
    pushKey: (value: unknown) => void
): void {
    if (!record) return;
    pushKey(record.leftMetricsKey);
    pushKey(record.rightMetricsKey);
    pushKey(record.widthMetricsKey);
    const format = asRecord(record.format_specific);
    if (!format) return;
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
    pushRecordMetricKeys(glyph, pushKey);
    for (const drawing of Array.isArray(glyph.layers) ? glyph.layers : []) {
        pushRecordMetricKeys(asRecord(drawing), pushKey);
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

let catalogEntriesMemo: {
    docHandle: number;
    metaRevision: number;
    topologyRevision: number;
    entries: Array<{ glyphId: string; name: string; componentIds?: string[] }>;
} | null = null;

export function catalogEntriesForDepsParse(
    fontJson: Record<string, unknown>
): Array<{ glyphId: string; name: string; componentIds?: string[] }> {
    const docHandle = getRustDocHandle(fontJson);
    let metaRevision: number | null = null;
    let topologyRevision: number | null = null;
    if (docHandle !== null && docHandle > 0) {
        metaRevision = getRustDocMetaRevision(docHandle);
        topologyRevision = getRustDocTopologyRevision(docHandle);
        if (
            metaRevision > 0 &&
            topologyRevision > 0 &&
            catalogEntriesMemo &&
            catalogEntriesMemo.docHandle === docHandle &&
            catalogEntriesMemo.metaRevision === metaRevision &&
            catalogEntriesMemo.topologyRevision === topologyRevision
        ) {
            return catalogEntriesMemo.entries;
        }
    }
    const owned = catalogFromCoreJson(fontJson);
    let entries: Array<{
        glyphId: string;
        name: string;
        componentIds?: string[];
    }>;
    if (owned) {
        entries = Object.values(owned.glyphCatalog)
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
    } else {
        entries = listGlyphRecords(fontJson)
            .map((glyph) => ({
                glyphId: ensureImmutableGlyphId(glyph),
                name: String(glyph.name || '')
            }))
            .filter((entry) => entry.name);
    }
    if (
        docHandle !== null &&
        docHandle > 0 &&
        metaRevision !== null &&
        metaRevision > 0 &&
        topologyRevision !== null &&
        topologyRevision > 0
    ) {
        catalogEntriesMemo = {
            docHandle,
            metaRevision,
            topologyRevision,
            entries
        };
    }
    return entries;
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

export function catalogNameIndexFromEntries(
    catalog: Array<{ glyphId: string; name: string; generation?: number }>
): CatalogNameIndex {
    if (
        catalogNameIndexCache &&
        catalogNameIndexCacheEntries?.length === catalog.length &&
        catalog.every((entry, i) => {
            const cached = catalogNameIndexCacheEntries![i];
            return (
                cached.glyphId === entry.glyphId &&
                cached.name === entry.name &&
                cached.generation === Number(entry.generation || 0)
            );
        })
    ) {
        return catalogNameIndexCache;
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
    const nameIndex: CatalogNameIndex = {
        idByName,
        namesByLength: cached.namesByLength
    };
    const edges: Record<string, Record<string, FontDepEdgeKind>> = {};
    const sourceRevision: Record<string, string> = {};

    for (const glyph of glyphs) {
        const glyphId = ensureImmutableGlyphId(glyph);
        const targets = buildFontDepsForGlyphWithIndex(glyph, nameIndex);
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

/** Write one glyph’s row; an unchanged row writes nothing, so sends nothing. */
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
        if (edgesMap.has(sourceId)) edgesMap.delete(sourceId);
    } else {
        const sourceMap = ensureChildMap(edgesMap, sourceId);
        replaceScalarMap(sourceMap, nextEdges);
    }
    if (revisionMap.get(sourceId) !== revision)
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

/** Component names of a glyph that is not loaded, from font-deps and catalog. */
export function componentNamesFromDeps(
    depsMap: Y.Map<unknown>,
    fontJson: Record<string, unknown>,
    glyphName: string
): string[] {
    const catalog = catalogEntriesForDepsParse(fontJson);
    const entry = catalog.find(({ name }) => name === glyphName);
    if (!entry) return [];
    const componentIds = new Set(entry.componentIds);
    const edges = depsMap.get('edges');
    const targets = edges instanceof Y.Map ? edges.get(entry.glyphId) : null;
    if (targets instanceof Y.Map)
        targets.forEach((kind, targetId) => {
            if (kind !== 'metrics-key') componentIds.add(targetId);
        });
    if (!componentIds.size) return [];
    return catalog
        .filter(({ glyphId }) => componentIds.has(glyphId))
        .map(({ name }) => name);
}

function buildCatalogMaps(catalog: Array<{ glyphId: string; name: string }>): {
    nameToId: Map<string, string>;
    idToName: Map<string, string>;
} {
    const nameToId = new Map<string, string>();
    const idToName = new Map<string, string>();
    for (const entry of catalog) {
        nameToId.set(entry.name, entry.glyphId);
        idToName.set(entry.glyphId, entry.name);
    }
    return { nameToId, idToName };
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
    const { nameToId: idByName, idToName: nameById } = buildCatalogMaps(
        options.catalog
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
function uniqueMappedValues(
    keys: readonly string[],
    map: Map<string, string>
): string[] {
    const out = new Set<string>();
    for (const key of keys) {
        const value = map.get(key);
        if (value) out.add(value);
    }
    return [...out];
}

export function closeReverseComponentNamesFromDeps(options: {
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    seedNames: string[];
    catalog: Array<{ glyphId: string; name: string }>;
}): string[] {
    const { nameToId, idToName } = buildCatalogMaps(options.catalog);
    const seedNameSet = new Set(options.seedNames);
    const seedIds = uniqueMappedValues(options.seedNames, nameToId);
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

function resolveCatalogSeedIds(
    fontJson: Record<string, unknown>,
    seedNames: string[]
): {
    catalog: ReturnType<typeof catalogEntriesForDepsParse>;
    idToName: Map<string, string>;
    seedIds: string[];
} | null {
    const catalog = catalogEntriesForDepsParse(fontJson);
    const { nameToId, idToName } = buildCatalogMaps(catalog);
    const seedIds = uniqueMappedValues(seedNames, nameToId);
    return seedIds.length ? { catalog, idToName, seedIds } : null;
}

export function closeComponentNamesFromFontJson(options: {
    fontJson: Record<string, unknown>;
    seedNames: string[];
}): string[] {
    const resolved = resolveCatalogSeedIds(options.fontJson, options.seedNames);
    if (!resolved) {
        return [];
    }
    const seedNameSet = new Set(options.seedNames);
    return closeForwardComponentIds({
        glyphs: listGlyphRecords(options.fontJson),
        catalog: resolved.catalog,
        seedIds: resolved.seedIds
    })
        .map((id) => resolved.idToName.get(id))
        .filter((name): name is string => typeof name === 'string')
        .filter((name) => !seedNameSet.has(name));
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

function pushReverseEdge(
    map: Record<string, string[]>,
    target: string,
    source: string
): void {
    const list = map[target];
    if (list) {
        list.push(source);
    } else {
        map[target] = [source];
    }
}

export function invertForwardEdges(
    edges: Record<string, Record<string, FontDepEdgeKind>>,
    kind?: 'component' | 'metrics-key'
): Record<string, string[]> {
    const reverse: Record<string, string[]> = {};
    for (const [source, targets] of Object.entries(edges)) {
        for (const [target, edgeKind] of Object.entries(targets)) {
            if (!kind || edgeHasKind(edgeKind, kind)) {
                pushReverseEdge(reverse, target, source);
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
            pushReverseEdge(all, target, source);
            if (edgeHasKind(edgeKind, 'component')) {
                pushReverseEdge(component, target, source);
            }
            if (edgeHasKind(edgeKind, 'metrics-key')) {
                pushReverseEdge(metricsKey, target, source);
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
    const visit = (id: string) => {
        if (!closed.has(id)) {
            closed.add(id);
            queue.push(id);
        }
    };
    while (queue.length) {
        const neighbors = adjacency[queue.pop()!];
        if (!neighbors) continue;
        if (Array.isArray(neighbors)) {
            neighbors.forEach(visit);
        } else if (filter) {
            for (const [id, edgeKind] of Object.entries(neighbors)) {
                if (edgeHasKind(edgeKind, filter.kind, filter.exact)) visit(id);
            }
        } else {
            Object.keys(neighbors).forEach(visit);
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
 * Downstream dependents reachable by one or more reverse edges
 * (`reverse+(sourceIds)`), without pulling in upstream forward prerequisites.
 */
export function sparseReverseDependentIds(options: {
    sourceIds: Iterable<string>;
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: HydrationCatalogEntry[];
}): string[] {
    const sources = [...new Set(options.sourceIds)].filter(Boolean);
    if (!sources.length) {
        return [];
    }
    const mergedEdges = mergeHydrationEdges(options.edges, options.catalog);
    const reverseEdges = invertForwardEdges(mergedEdges);
    const dependents = new Set<string>();
    const queue = [...sources];
    while (queue.length) {
        const neighbors = reverseEdges[queue.pop()!];
        if (!neighbors) continue;
        for (const id of neighbors) {
            if (!dependents.has(id)) {
                dependents.add(id);
                queue.push(id);
            }
        }
    }
    return [...dependents];
}

/**
 * Every glyph that must be resident before `sourceIds` are edited or
 * replayed: downstream dependents (`reverse*` over component and metrics-key
 * edges, so composites and metrics-key inheritors stay in sync) and all
 * upstream prerequisites (`forward*` over `sourceIds ∪ reverse*(sourceIds)`,
 * so rebuilding a composite or resolving a metrics key never reads an
 * unloaded component/base).
 */
export function sparseWriteClosureIds(options: {
    sourceIds: Iterable<string>;
    edges: Record<string, Record<string, FontDepEdgeKind>>;
    catalog?: HydrationCatalogEntry[];
}): string[] {
    const sources = [...new Set(options.sourceIds)].filter(Boolean);
    const mergedEdges = mergeHydrationEdges(options.edges, options.catalog);
    const reverseClosed = closeSet(sources, invertForwardEdges(mergedEdges));
    const closed = closeSet([...sources, ...reverseClosed], mergedEdges);
    for (const id of reverseClosed) {
        closed.add(id);
    }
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
    const newlyRequestedWorking = new Set(nestedParts);
    for (const id of [...newlyRequestedWorking]) {
        if (reverseWorking.has(id) || seedIds.has(id) || layoutSet.has(id)) {
            continue;
        }
        if (
            isMetricsStemOf(id, newlyRequestedWorking) ||
            isMetricsStemOf(id, reverseWorking)
        ) {
            newlyRequestedWorking.delete(id);
        }
    }
    // Already-chosen glyphs stay working. They do not start another reverse
    // or forward close, so a new composite or base is discovered only when
    // the caller passes those glyphs as seeds. They are editable, so their
    // write dependents below must still be resident.
    // Emit surviving `previousWorkingIds` first (oldest-to-newest) and append
    // newly requested working IDs at the tail (newest-last) so
    // `trimPreviousWorkingIds` (`extras.slice(-(budget - required.length))`)
    // evicts least-recently-requested glyphs instead of newest ones.
    const survivingPreviousWorking: string[] = [];
    for (const id of previousWorkingIds) {
        if (
            !id ||
            newlyRequestedWorking.has(id) ||
            isMetricsStemOf(id, newlyRequestedWorking) ||
            isMetricsStemOf(id, reverseWorking)
        ) {
            continue;
        }
        survivingPreviousWorking.push(id);
    }
    const working = new Set([
        ...survivingPreviousWorking,
        ...newlyRequestedWorking
    ]);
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

const EMPTY_HYDRATION_PLAN: SparseHydrationPlan = {
    workingIds: [],
    hiddenIds: [],
    loadIds: [],
    missingIds: []
};

function finalizeHydrationPlan(
    workingIds: string[],
    hiddenIds: string[],
    loadedIds?: Iterable<string>
): SparseHydrationPlan {
    const loadIds = [...new Set([...workingIds, ...hiddenIds])];
    const loaded = new Set(loadedIds || []);
    return {
        workingIds,
        hiddenIds,
        loadIds,
        missingIds: loadIds.filter((id) => !loaded.has(id))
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
        return EMPTY_HYDRATION_PLAN;
    }
    const edges = mergeHydrationEdges(options.edges, options.catalog);
    const forward = closeSet(working, edges);
    const workingSet = new Set(working);
    const hiddenIds = [...forward].filter(
        (id) => catalog.has(id) && !workingSet.has(id)
    );
    return finalizeHydrationPlan(working, hiddenIds, options.loadedIds);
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
        return EMPTY_HYDRATION_PLAN;
    }
    const partition = computeSparseHydrationPartition({
        seedIds: options.seedIds,
        layoutIds: options.layoutIds,
        previousWorkingIds: options.previousWorkingIds,
        edges: options.edges,
        catalog: options.catalog
    });
    return finalizeHydrationPlan(
        partition.workingIds.filter((id) => catalog.has(id)),
        partition.hiddenIds.filter((id) => catalog.has(id)),
        options.loadedIds
    );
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

const afdkoFeatureCodeCache = new Map<
    number,
    { metaRevision: number; code: string }
>();

/**
 * AFDKO text from babelfont `features`. Y.Doc snapshots store
 * `features.features` as `[tag, codeString]` (see `fromYType`); on-disk JSON
 * uses `[tag, { code }]`.
 */
export function afdkoFeatureCodeFromFontJson(
    fontJson: Record<string, unknown>
): string {
    const docHandle = getRustDocHandle(fontJson);
    const metaRevision =
        docHandle !== null && docHandle > 0
            ? getRustDocMetaRevision(docHandle)
            : null;
    if (docHandle !== null && metaRevision !== null && metaRevision > 0) {
        const hit = afdkoFeatureCodeCache.get(docHandle);
        if (hit && hit.metaRevision === metaRevision) {
            return hit.code;
        }
    }
    const features = fontJson.features;
    if (typeof features === 'string') {
        if (docHandle !== null && metaRevision !== null && metaRevision > 0) {
            afdkoFeatureCodeCache.set(docHandle, {
                metaRevision,
                code: features
            });
            if (afdkoFeatureCodeCache.size > 8) {
                const oldest = afdkoFeatureCodeCache.keys().next().value;
                if (oldest !== undefined) afdkoFeatureCodeCache.delete(oldest);
            }
        }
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
    const code = parts.join('');
    if (docHandle !== null && metaRevision !== null && metaRevision > 0) {
        afdkoFeatureCodeCache.set(docHandle, { metaRevision, code });
        if (afdkoFeatureCodeCache.size > 8) {
            const oldest = afdkoFeatureCodeCache.keys().next().value;
            if (oldest !== undefined) afdkoFeatureCodeCache.delete(oldest);
        }
    }
    return code;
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
        lastLayoutCatalogNames?.length === catalogNames.length &&
        catalogNames.every((name, i) => lastLayoutCatalogNames![i] === name)
    ) {
        return lastLayoutCatalogKey;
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

function mapNamesToUnseededIds(
    names: Iterable<string>,
    nameToId: Map<string, string>,
    seedIdSet: Set<string>
): string[] {
    const ids: string[] = [];
    for (const name of names) {
        const id = nameToId.get(name);
        if (id && !seedIdSet.has(id)) {
            ids.push(id);
        }
    }
    return ids;
}

export function layoutGlyphIdsFromFeatureCode(options: {
    featureCode: string;
    seedIds: string[];
    catalog: Array<{ glyphId: string; name: string }>;
    closeLayoutFromFea?: CloseLayoutFromFea | null;
}): string[] {
    const { nameToId, idToName } = buildCatalogMaps(options.catalog);
    const seedNameList = uniqueMappedValues(options.seedIds, idToName);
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
    const hit = bucket?.get(seedKey);
    if (hit) {
        return mapNamesToUnseededIds(hit, nameToId, seedIdSet);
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
    if (bucket) {
        bucket.set(seedKey, [...closedNames]);
        if (bucket.size > LAYOUT_CLOSE_CACHE_LIMIT) {
            const oldest = bucket.keys().next().value;
            if (oldest !== undefined) {
                bucket.delete(oldest);
            }
        }
    }
    return mapNamesToUnseededIds(closedNames, nameToId, seedIdSet);
}

/**
 * Catalog glyph IDs encoded by `text=` characters (Unicode cmap), in first
 * appearance order. Unmapped codepoints are skipped.
 */
let seedCatalogMemo: {
    docHandle: number;
    metaRevision: number;
    liveIds: Set<string>;
    nameToId: Map<string, string>;
    codepointIndex: Record<string, string[]>;
} | null = null;

function resolveSeedCatalogTables(fontJson: Record<string, unknown>): {
    liveIds: Set<string>;
    nameToId: Map<string, string>;
    codepointIndex: Record<string, string[]>;
} | null {
    const docHandle = getRustDocHandle(fontJson);
    const metaRevision =
        docHandle !== null && docHandle > 0
            ? getRustDocMetaRevision(docHandle)
            : null;
    if (
        docHandle !== null &&
        metaRevision !== null &&
        metaRevision > 0 &&
        seedCatalogMemo &&
        seedCatalogMemo.docHandle === docHandle &&
        seedCatalogMemo.metaRevision === metaRevision
    ) {
        return seedCatalogMemo;
    }
    const owned = catalogFromCoreJson(fontJson);
    if (!owned) {
        return null;
    }
    const liveIds = new Set(liveCatalogGlyphIds(owned.glyphCatalog));
    const nameToId = new Map(
        Object.values(owned.glyphCatalog)
            .filter((entry) => entry.deleted !== true && entry.name)
            .map((entry) => [entry.name, entry.glyphId])
    );
    const result = {
        liveIds,
        nameToId,
        codepointIndex: owned.codepointIndex
    };
    if (docHandle !== null && metaRevision !== null && metaRevision > 0) {
        seedCatalogMemo = { docHandle, metaRevision, ...result };
    }
    return result;
}

export function seedGlyphIdsFromText(
    fontJson: Record<string, unknown>,
    text: string
): string[] {
    if (!text) {
        return [];
    }
    const tables = resolveSeedCatalogTables(fontJson);
    if (!tables) {
        return [];
    }
    const { liveIds, nameToId, codepointIndex } = tables;
    const ids: string[] = [];
    const seen = new Set<string>();
    const seenCodepoints = new Set<number>();
    const addGlyph = (glyphId: string) => {
        if (liveIds.has(glyphId) && !seen.has(glyphId)) {
            seen.add(glyphId);
            ids.push(glyphId);
        }
    };
    const addCodepoint = (codepoint: number) => {
        if (seenCodepoints.has(codepoint)) {
            return;
        }
        seenCodepoints.add(codepoint);
        const members = codepointIndex[String(codepoint)] || [];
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
                    index = cursor + (/\s/.test(terminator) ? 1 : 0);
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
    const { nameToId } = buildCatalogMaps(catalog);
    const fromText = options.text
        ? seedGlyphIdsFromText(options.fontJson, options.text)
        : [];
    const fromNames = uniqueMappedValues(options.glyphNames || [], nameToId);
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

export function layoutSubstitutionNamesFromSeeds(options: {
    fontJson: Record<string, unknown>;
    seedNames: string[];
}): string[] {
    const resolved = resolveCatalogSeedIds(options.fontJson, options.seedNames);
    if (!resolved) {
        return [];
    }
    return layoutGlyphIdsFromFeatureCode({
        featureCode: afdkoFeatureCodeFromFontJson(options.fontJson),
        seedIds: resolved.seedIds,
        catalog: resolved.catalog
    })
        .map((id) => resolved.idToName.get(id))
        .filter((name): name is string => Boolean(name));
}

function pruneRemovedYMapKeys(
    target: Y.Map<unknown>,
    next: Record<string, unknown>
): void {
    const nextKeys = new Set(Object.keys(next));
    for (const key of Array.from(target.keys())) {
        if (!nextKeys.has(key)) {
            target.delete(key);
        }
    }
}

function replaceScalarMap(
    target: Y.Map<unknown>,
    next: Record<string, string>
): void {
    pruneRemovedYMapKeys(target, next);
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
    pruneRemovedYMapKeys(target, next);
    for (const [sourceId, targets] of Object.entries(next)) {
        replaceScalarMap(ensureChildMap(target, sourceId), targets);
    }
}

const DEPS_UPDATE_FIELDS = new Set([
    'reference',
    'leftMetricsKey',
    'rightMetricsKey',
    'widthMetricsKey',
    'metric_left',
    'metric_right',
    'metric_width',
    'com.schriftgestalt.Glyphs.metricLeft',
    'com.schriftgestalt.Glyphs.metricRight',
    'shapes',
    'format_specific'
]);

export function depsNeedUpdate(path: Array<string | number>): boolean {
    if (path[0] !== 'glyphs') {
        return false;
    }
    const changedField = String(path[path.length - 1] ?? '');
    // Only dependency-bearing leaves, plus whole-shape add/remove at a
    // `shapes` index. A drag, topology reorder, or plugin JSON must not
    // rebuild this glyph's dependency projection.
    if (
        DEPS_UPDATE_FIELDS.has(changedField) ||
        path.length === 2 ||
        (path.lastIndexOf('layers') >= 0 &&
            path.length === path.lastIndexOf('layers') + 2)
    ) {
        return true;
    }
    const shapesAt = path.lastIndexOf('shapes');
    return (
        shapesAt >= 0 &&
        path.length === shapesAt + 2 &&
        /^\d+$/.test(String(path[shapesAt + 1] ?? ''))
    );
}

export type SparseGlyphHydrationFetch = (
    documentIds: string[]
) => Promise<Map<string, HydratedShard>>;
export type SparseHydrationSession = {
    assembleFontJson: () => Record<string, unknown>;
    getGlyphRecord?: (glyphId: string) => Record<string, unknown> | null;
    loadedGlyphIds: () => Iterable<string>;
    applyGlyphUpdate: (documentId: string, shard: HydratedShard) => void;
    depsMap: () => Y.Map<unknown>;
    glyphRevision: (glyphId: string) => unknown;
    isCurrent?: () => boolean;
    isDeletedGlyphDocument?: (documentId: string) => boolean;
    persistWorkingIds?: (workingIds: string[]) => void;
    afterFetchedGlyphs?: (glyphIds: string[]) => void;
};

export async function hydrateSparseGlyphsToFixedPoint(options: {
    documentSet?: {
        assembleFontJson: () => Record<string, unknown>;
        glyphDocs: Map<string, Y.Doc>;
        depsDoc: Y.Doc;
        applyRemoteUpdate: (documentId: string, bytes: Uint8Array) => void;
    };
    coreJson?: Record<string, unknown>;
    session?: SparseHydrationSession;
    catalogIds: string[];
    seedIds: string[];
    layoutIds?: string[];
    previousWorkingIds?: string[];
    catalog: Array<{ glyphId: string; name: string; componentIds?: string[] }>;
    fetchGlyphs: SparseGlyphHydrationFetch;
    requireFetchedGlyphs?: boolean;
    planner?: 'ui' | 'compile';
    visibleIds?: string[];
    sessionFromDocSet?: (
        ds: NonNullable<typeof options.documentSet>,
        coreJson?: Record<string, unknown>
    ) => SparseHydrationSession;
}): Promise<{
    loadedIds: string[];
    workingIds: string[];
    hiddenIds: string[];
    fetchPasses: string[][];
    glyphShards: Map<string, HydratedShard>;
    previewOnly: boolean;
}> {
    const session =
        options.session ||
        (options.documentSet && options.sessionFromDocSet
            ? options.sessionFromDocSet(options.documentSet, options.coreJson)
            : null);
    if (!session)
        throw new TypeError(
            'hydrateSparseGlyphsToFixedPoint requires documentSet or session'
        );
    const { catalogIds, seedIds, layoutIds, fetchGlyphs } = options;
    const hydrationCatalog = options.catalog.map((e) => ({ ...e }));
    const gDocId = (id: string) => `glyph:${id}`;
    const liveCatalogIds = liveCatalogGlyphIds(
        catalogFromCoreJson(session.assembleFontJson())?.glyphCatalog ||
            Object.fromEntries(
                catalogIds.map((glyphId) => [
                    glyphId,
                    {
                        glyphId,
                        name: '',
                        codepoints: [],
                        latestGlyphRevision: '0',
                        generation: 0
                    }
                ])
            )
    ).filter((id) => session.isDeletedGlyphDocument?.(gDocId(id)) !== true);
    const glyphShards = new Map<string, HydratedShard>();
    const loadedIds = new Set(session.loadedGlyphIds());
    const fetchPasses: string[][] = [],
        appliedIds: string[] = [];
    const depsMap = session.depsMap();
    const requiredIds = [
        ...seedIds,
        ...(layoutIds || []),
        ...(options.visibleIds || [])
    ];
    const residency = applySparseResidencyBudget({
        requiredIds,
        extraIds: (options.previousWorkingIds ?? []).filter(
            (id) => session.isDeletedGlyphDocument?.(gDocId(id)) !== true
        )
    });
    const previousWorkingIds = residency.keepExtraIds,
        previewOnly = residency.previewOnly;
    const previewAllowedIds = previewOnly
        ? new Set([...requiredIds, ...previousWorkingIds])
        : null;
    const cachedNameIndex = catalogNameIndexFromEntries(hydrationCatalog);
    const idByName = new Map(cachedNameIndex.idByName);
    const nameIndex = {
        idByName,
        get namesByLength(): string[] {
            return cachedNameIndex.namesByLength;
        }
    };
    const bodyEdgesByGlyphId = new Map<
        string,
        Record<string, FontDepEdgeKind> | null
    >();
    let cachedDepsEdges: Record<
        string,
        Record<string, FontDepEdgeKind>
    > | null = null;
    let depsDirty = true;
    const onDepsChanged = (): void => {
        depsDirty = true;
    };
    const depsDoc = (
        depsMap as unknown as {
            doc?: {
                on?: (event: string, cb: () => void) => void;
                off?: (event: string, cb: () => void) => void;
            } | null;
        }
    ).doc;
    const canObserveDeps =
        typeof depsDoc?.on === 'function' && typeof depsDoc?.off === 'function';
    if (canObserveDeps) depsDoc!.on!('update', onDepsChanged);

    const indexLoaded = (glyphs: Record<string, unknown>[]) => {
        for (const g of glyphs) {
            const n = String(g.name || '');
            if (n) idByName.set(n, ensureImmutableGlyphId(g));
        }
        for (const g of glyphs) {
            const gid = ensureImmutableGlyphId(g),
                t = buildFontDepsForGlyphWithIndex(g, nameIndex);
            const next = Object.keys(t).length ? t : null;
            bodyEdgesByGlyphId.set(gid, next);
            if (cachedDepsEdges) {
                if (next) cachedDepsEdges[gid] = next;
                else delete cachedDepsEdges[gid];
            }
        }
    };
    const planLive = () => {
        if (session.isCurrent?.() === false)
            throw new Error('Sparse hydration session changed');
        if (!cachedDepsEdges || depsDirty || !canObserveDeps) {
            cachedDepsEdges = readFontDepsIndex(depsMap).edges;
            depsDirty = false;
            for (const [gid, edges] of bodyEdgesByGlyphId) {
                if (edges) cachedDepsEdges[gid] = edges;
                else delete cachedDepsEdges[gid];
            }
        }
        if (loadedIds.size > 0) {
            const unindexed = [...loadedIds].filter(
                (id) => !bodyEdgesByGlyphId.has(id)
            );
            if (unindexed.length > 0) {
                const newGlyphs =
                    typeof session.getGlyphRecord === 'function'
                        ? unindexed
                              .map((id) => session.getGlyphRecord!(id))
                              .filter((r): r is Record<string, unknown> =>
                                  Boolean(r)
                              )
                        : (() => {
                              const s = new Set(unindexed);
                              return listGlyphRecords(
                                  session.assembleFontJson()
                              ).filter((g) => s.has(ensureImmutableGlyphId(g)));
                          })();
                if (newGlyphs.length) indexLoaded(newGlyphs);
            }
        }
        return options.planner === 'compile'
            ? planCompileHydration({
                  catalogIds: liveCatalogIds,
                  seedIds,
                  layoutIds,
                  visibleIds: options.visibleIds,
                  loadedIds,
                  edges: cachedDepsEdges,
                  catalog: hydrationCatalog
              })
            : planSparseHydration({
                  catalogIds: liveCatalogIds,
                  seedIds,
                  layoutIds,
                  previousWorkingIds,
                  loadedIds,
                  edges: cachedDepsEdges,
                  catalog: hydrationCatalog
              });
    };

    let plan!: ReturnType<typeof planLive>;
    try {
        plan = planLive();
        for (
            let pass = 0;
            pass <= Math.max(liveCatalogIds.length, catalogIds.length, 1);
            pass++
        ) {
            const missing = previewAllowedIds
                ? plan.missingIds.filter((id) => previewAllowedIds.has(id))
                : plan.missingIds;
            if (!missing.length) break;
            const batch = missing.slice(0, HYDRATE_BATCH_MAX_REQUESTS);
            fetchPasses.push(batch.slice());
            const documentIds = batch.map(gDocId);
            const fetched = await fetchGlyphs(documentIds);
            if (session.isCurrent?.() === false)
                throw new Error('Sparse hydration session changed');
            if (options.requireFetchedGlyphs) {
                const miss = documentIds.filter(
                    (d) =>
                        !fetched.get(d)?.bytes.byteLength &&
                        session.isDeletedGlyphDocument?.(d) !== true
                );
                if (miss.length)
                    throw new Error(
                        `Published glyph shards not found: ${miss.join(', ')}`
                    );
            }
            const appliedPass: string[] = [],
                skippedPass: string[] = [];
            for (const documentId of documentIds) {
                const shard = fetched.get(documentId),
                    gid = documentId.slice(6);
                if (session.isDeletedGlyphDocument?.(documentId) === true) {
                    loadedIds.add(gid);
                    skippedPass.push(gid);
                    if (shard?.bytes.byteLength)
                        session.applyGlyphUpdate(documentId, shard);
                    continue;
                }
                if (!shard?.bytes.byteLength) continue;
                session.applyGlyphUpdate(documentId, shard);
                glyphShards.set(documentId, shard);
                loadedIds.add(gid);
                appliedPass.push(gid);
            }
            if (!appliedPass.length && !skippedPass.length)
                throw new Error(
                    `Sparse glyph hydration made no progress: ${documentIds.join(', ')}`
                );
            appliedIds.push(...appliedPass);
            plan = planLive();
        }
    } finally {
        if (canObserveDeps) depsDoc!.off!('update', onDepsChanged);
    }
    if (plan.missingIds.length && !previewOnly)
        throw new Error(
            `Sparse glyph hydration incomplete: ${plan.missingIds.join(', ')}`
        );
    if (session.isCurrent?.() === false)
        throw new Error('Sparse hydration session changed');
    const filterLive = (ids: string[]) =>
        ids.filter(
            (id) => session.isDeletedGlyphDocument?.(gDocId(id)) !== true
        );
    const liveWorkingIds = filterLive(plan.workingIds),
        liveHiddenIds = filterLive(plan.hiddenIds);
    if (appliedIds.length) session.afterFetchedGlyphs?.(appliedIds);
    session.persistWorkingIds?.(liveWorkingIds);
    const known = previewOnly
        ? new Set([...liveCatalogIds, ...catalogIds])
        : null;
    return {
        loadedIds: filterLive([...loadedIds]),
        workingIds: previewOnly
            ? filterLive(
                  [...new Set([...requiredIds, ...previousWorkingIds])].filter(
                      (id) => known!.has(id)
                  )
              )
            : liveWorkingIds,
        hiddenIds: previewOnly ? [] : liveHiddenIds,
        fetchPasses,
        glyphShards,
        previewOnly
    };
}

function glyphIdsFromPathEntries(
    entries: Array<{ path?: string | Array<string | number> | null }>,
    rootKey: string
): string[] {
    const ids = new Set<string>();
    for (const e of entries) {
        const segs = Array.isArray(e.path)
            ? e.path.map(String)
            : typeof e.path === 'string'
              ? getPathSegments(e.path.replace(/^\./, ''))
              : [];
        if (segs[0] === rootKey && segs[1]) ids.add(String(segs[1]));
    }
    return [...ids];
}
export const glyphIdsFromRevisionEntries = (
    entries: Array<{ path?: string | Array<string | number> | null }>
): string[] => glyphIdsFromPathEntries(entries, 'glyphRevisions');
export function glyphIdsFromCatalogEntries(
    entries: Array<{
        path?: string | Array<string | number> | null;
        oldValue?: unknown;
        newValue?: unknown;
        replayOldValue?: unknown;
        replayNewValue?: unknown;
    }>
): string[] {
    const ids = new Set(glyphIdsFromPathEntries(entries, 'glyphCatalog'));
    for (const e of entries) {
        const path = Array.isArray(e.path)
            ? e.path.map(String).join('.')
            : typeof e.path === 'string'
              ? e.path.replace(/^\./, '')
              : '';
        const nextVal = unpackReplayValue(e.replayNewValue ?? e.newValue);
        if (
            path !== 'glyphCatalog' ||
            !nextVal ||
            typeof nextVal !== 'object' ||
            Array.isArray(nextVal)
        )
            continue;
        const rawPrev = unpackReplayValue(e.replayOldValue ?? e.oldValue);
        const prev =
            rawPrev && typeof rawPrev === 'object' && !Array.isArray(rawPrev)
                ? (rawPrev as Record<string, unknown>)
                : {};
        for (const k of Object.keys(nextVal as Record<string, unknown>))
            if (!(k in prev)) ids.add(k);
    }
    return [...ids];
}
