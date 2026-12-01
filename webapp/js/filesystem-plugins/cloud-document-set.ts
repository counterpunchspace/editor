import * as Y from 'yjs';
import { getPathSegments } from '../change-log';
import { applyUpdateWithIntegrity } from '../yjs-update-integrity';
import {
    applyCloudOwnedData,
    catalogFromCoreJson,
    ensureImmutableGlyphId,
    liveCatalogGlyphIds,
    listGlyphRecords,
    type CloudOwnedFontData
} from './cloud-glyph-catalog';
import {
    buildFontDepsForGlyphWithIndex,
    buildFontDepsIndex,
    catalogNameIndexFromEntries,
    planCompileHydration,
    planSparseHydration,
    readFontDepsIndex,
    writeFontDepsYMap,
    type FontDepEdgeKind
} from './cloud-font-deps';
import {
    evaluateShardSizes,
    applySparseResidencyBudget,
    HYDRATE_BATCH_MAX_REQUESTS,
    type ShardSizeGate
} from './cloud-shard-limits';
import {
    fillGlyphYMap,
    fromYType,
    jsonToCoreFontMap,
    yDocToJson
} from '../change-bridge-ydoc';
import {
    isLayoutDocumentId,
    mergeLayoutDocumentsIntoFontJson,
    readRoomLayoutFromCoreDoc,
    layoutDocumentIds,
    type RoomLayout
} from './cloud-room-layout';

export const FONT_CORE_DOCUMENT_ID = 'font-core';
export const FONT_DEPS_DOCUMENT_ID = 'font-deps';
export const GLYPH_REVISIONS_KEY = 'glyphRevisions';
export const GLYPH_SYNC_MAP_KEY = 'sync';
export const GLYPH_SYNC_REVISION_KEY = 'revision';
export const GLYPH_SYNC_GENERATION_KEY = 'generation';
export const CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT =
    'cloudSparseResidencyChanged';

export function glyphDocumentId(glyphId: string): string {
    return `glyph:${glyphId}`;
}

export function glyphIdFromDocumentId(documentId: string): string | null {
    if (!documentId.startsWith('glyph:')) {
        return null;
    }
    const glyphId = documentId.slice('glyph:'.length);
    return glyphId || null;
}

export function glyphIdsFromRevisionEntries(
    entries: Array<{ path?: string | Array<string | number> | null }>
): string[] {
    return glyphIdsFromPathEntries(entries, GLYPH_REVISIONS_KEY);
}

/** Glyph ids touched by a core catalog write, including a newly added glyph. */
export function glyphIdsFromCatalogEntries(
    entries: Array<{
        path?: string | Array<string | number> | null;
        oldValue?: unknown;
        newValue?: unknown;
    }>
): string[] {
    const ids = new Set(glyphIdsFromPathEntries(entries, 'glyphCatalog'));
    for (const entry of entries) {
        const raw = entry.path;
        const path = Array.isArray(raw)
            ? raw.map(String).join('.')
            : typeof raw === 'string'
              ? raw.replace(/^\./, '')
              : '';
        if (path !== 'glyphCatalog') {
            continue;
        }
        const next =
            entry.newValue &&
            typeof entry.newValue === 'object' &&
            !Array.isArray(entry.newValue)
                ? (entry.newValue as Record<string, unknown>)
                : null;
        if (!next) {
            continue;
        }
        const previous =
            entry.oldValue &&
            typeof entry.oldValue === 'object' &&
            !Array.isArray(entry.oldValue)
                ? (entry.oldValue as Record<string, unknown>)
                : {};
        for (const glyphId of Object.keys(next)) {
            if (!(glyphId in previous)) {
                ids.add(glyphId);
            }
        }
    }
    return [...ids];
}

function glyphIdsFromPathEntries(
    entries: Array<{ path?: string | Array<string | number> | null }>,
    rootKey: string
): string[] {
    const ids = new Set<string>();
    for (const entry of entries) {
        const raw = entry.path;
        const segments = Array.isArray(raw)
            ? raw.map(String)
            : typeof raw === 'string'
              ? getPathSegments(raw.replace(/^\./, ''))
              : [];
        if (segments[0] === rootKey && segments[1]) {
            ids.add(String(segments[1]));
        }
    }
    return [...ids];
}

export function isGlyphRevisionPath(path: string | undefined | null): boolean {
    if (!path) {
        return false;
    }
    return (
        path === GLYPH_REVISIONS_KEY ||
        path.startsWith(`${GLYPH_REVISIONS_KEY}.`)
    );
}

export function shardRoomId(assetId: string, documentId: string): string {
    return `${assetId}:${documentId}`;
}

export type SparseGlyphHydrationFetch = (
    documentIds: string[]
) => Promise<Map<string, Uint8Array>>;

export type SparseHydrationSession = {
    assembleFontJson: () => Record<string, unknown>;
    /** Read one resident glyph record without assembling the full font JSON. */
    getGlyphRecord?: (glyphId: string) => Record<string, unknown> | null;
    loadedGlyphIds: () => Iterable<string>;
    applyGlyphUpdate: (documentId: string, bytes: Uint8Array) => void;
    depsMap: () => Y.Map<unknown>;
    glyphRevision: (glyphId: string) => unknown;
    /** False after the active asset or bridge has been replaced. */
    isCurrent?: () => boolean;
    /** True when the glyph's catalog entry became a tombstone mid-hydrate. */
    isDeletedGlyphDocument?: (documentId: string) => boolean;
    /** In-memory working-set remember. Must not write font-deps. */
    persistWorkingIds?: (workingIds: string[]) => void;
    afterFetchedGlyphs?: (glyphIds: string[]) => void;
};

export function sparseHydrationSessionFromDocumentSet(
    documentSet: CloudDocumentSet,
    prebuiltCoreJson?: Record<string, unknown>
): SparseHydrationSession {
    return {
        assembleFontJson: () =>
            prebuiltCoreJson ?? documentSet.assembleFontJson(),
        getGlyphRecord: (glyphId) => {
            const glyphDoc = documentSet.glyphDocs.get(glyphId);
            if (!glyphDoc) {
                return null;
            }
            const glyphJson = fromYType(glyphDoc.getMap('glyph')) as Record<
                string,
                unknown
            >;
            if (typeof glyphJson.id !== 'string') {
                glyphJson.id = glyphId;
            }
            return glyphJson;
        },
        loadedGlyphIds: () => documentSet.glyphDocs.keys(),
        applyGlyphUpdate: (documentId, bytes) => {
            documentSet.applyRemoteUpdate(documentId, bytes);
        },
        depsMap: () => documentSet.depsDoc.getMap('deps'),
        glyphRevision: (glyphId) =>
            documentSet.glyphDocs
                .get(glyphId)
                ?.getMap(GLYPH_SYNC_MAP_KEY)
                .get(GLYPH_SYNC_REVISION_KEY)
    };
}

/**
 * Hydrate a sparse glyph subset. Plan the working/hidden closure from
 * font-deps + catalog once, then fetch every missing shard. Extra HTTP
 * passes exist only when a loaded body names a component that was not in
 * that graph. Notify `afterFetchedGlyphs` once after the last apply.
 */
export async function hydrateSparseGlyphsToFixedPoint(options: {
    documentSet?: CloudDocumentSet;
    coreJson?: Record<string, unknown>;
    session?: SparseHydrationSession;
    catalogIds: string[];
    seedIds: string[];
    layoutIds?: string[];
    previousWorkingIds?: string[];
    catalog: Array<{ glyphId: string; name: string; componentIds?: string[] }>;
    fetchGlyphs: SparseGlyphHydrationFetch;
    requireFetchedGlyphs?: boolean;
    /** UI reverse-closes composites; compile only walks forward prerequisites. */
    planner?: 'ui' | 'compile';
    visibleIds?: string[];
}): Promise<{
    loadedIds: string[];
    workingIds: string[];
    hiddenIds: string[];
    fetchPasses: string[][];
    glyphBytes: Map<string, Uint8Array>;
    previewOnly: boolean;
}> {
    const session =
        options.session ||
        (options.documentSet
            ? sparseHydrationSessionFromDocumentSet(
                  options.documentSet,
                  options.coreJson
              )
            : null);
    if (!session) {
        throw new TypeError(
            'hydrateSparseGlyphsToFixedPoint requires documentSet or session'
        );
    }
    const { catalogIds, seedIds, layoutIds, fetchGlyphs } = options;
    const hydrationCatalog = options.catalog.map((entry) => ({ ...entry }));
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
    ).filter(
        (glyphId) =>
            session.isDeletedGlyphDocument?.(glyphDocumentId(glyphId)) !== true
    );
    const glyphBytes = new Map<string, Uint8Array>();
    const loadedIds = new Set(session.loadedGlyphIds());
    const fetchPasses: string[][] = [];
    const appliedIds: string[] = [];
    const depsMap = session.depsMap();
    const requiredIds = [
        ...options.seedIds,
        ...(options.layoutIds || []),
        ...(options.visibleIds || [])
    ];
    const residency = applySparseResidencyBudget({
        requiredIds,
        extraIds: (options.previousWorkingIds ?? []).filter(
            (glyphId) =>
                session.isDeletedGlyphDocument?.(glyphDocumentId(glyphId)) !==
                true
        )
    });
    const previousWorkingIds = residency.keepExtraIds;
    const previewOnly = residency.previewOnly;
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
    const canObserveDeps = typeof depsMap.observeDeep === 'function';
    if (canObserveDeps) {
        depsMap.observeDeep(onDepsChanged);
    }
    const indexLoadedGlyphs = (glyphs: Record<string, unknown>[]): void => {
        for (const glyph of glyphs) {
            const name = String(glyph.name || '');
            if (name) {
                idByName.set(name, ensureImmutableGlyphId(glyph));
            }
        }
        for (const glyph of glyphs) {
            const glyphId = ensureImmutableGlyphId(glyph);
            const targets = buildFontDepsForGlyphWithIndex(glyph, nameIndex);
            const nextEdges = Object.keys(targets).length ? targets : null;
            bodyEdgesByGlyphId.set(glyphId, nextEdges);
            if (cachedDepsEdges) {
                if (nextEdges) {
                    cachedDepsEdges[glyphId] = nextEdges;
                } else {
                    delete cachedDepsEdges[glyphId];
                }
            }
        }
    };
    const planFromLiveEdges = () => {
        if (session.isCurrent?.() === false) {
            throw new Error('Sparse hydration session changed');
        }
        if (!cachedDepsEdges || depsDirty || !canObserveDeps) {
            cachedDepsEdges = readFontDepsIndex(depsMap).edges;
            depsDirty = false;
            // Loaded glyph bodies are authoritative. Replace only their source rows
            // locally so stale projection entries cannot complete a sparse open.
            for (const [glyphId, edges] of bodyEdgesByGlyphId) {
                if (edges) {
                    cachedDepsEdges[glyphId] = edges;
                } else {
                    delete cachedDepsEdges[glyphId];
                }
            }
        }
        if (loadedIds.size > 0) {
            const unindexedIds: string[] = [];
            for (const glyphId of loadedIds) {
                if (!bodyEdgesByGlyphId.has(glyphId)) {
                    unindexedIds.push(glyphId);
                }
            }
            if (unindexedIds.length > 0) {
                if (typeof session.getGlyphRecord === 'function') {
                    const newGlyphs: Record<string, unknown>[] = [];
                    for (const glyphId of unindexedIds) {
                        const record = session.getGlyphRecord(glyphId);
                        if (record) {
                            newGlyphs.push(record);
                        }
                    }
                    if (newGlyphs.length > 0) {
                        indexLoadedGlyphs(newGlyphs);
                    }
                } else {
                    const unindexedSet = new Set(unindexedIds);
                    const fontJson = session.assembleFontJson();
                    const newGlyphs = listGlyphRecords(fontJson).filter(
                        (glyph) =>
                            unindexedSet.has(ensureImmutableGlyphId(glyph))
                    );
                    if (newGlyphs.length > 0) {
                        indexLoadedGlyphs(newGlyphs);
                    }
                }
            }
        }
        const publishedEdges = cachedDepsEdges;
        if (options.planner === 'compile') {
            return planCompileHydration({
                catalogIds: liveCatalogIds,
                seedIds,
                layoutIds,
                visibleIds: options.visibleIds,
                loadedIds,
                edges: publishedEdges,
                catalog: hydrationCatalog
            });
        }
        return planSparseHydration({
            catalogIds: liveCatalogIds,
            seedIds,
            layoutIds,
            previousWorkingIds,
            loadedIds,
            edges: publishedEdges,
            catalog: hydrationCatalog
        });
    };
    let plan!: ReturnType<typeof planFromLiveEdges>;
    try {
        plan = planFromLiveEdges();

        for (
            let pass = 0;
            pass <= Math.max(liveCatalogIds.length, catalogIds.length, 1);
            pass++
        ) {
            const missing = previewAllowedIds
                ? plan.missingIds.filter((id) => previewAllowedIds.has(id))
                : plan.missingIds;
            if (!missing.length) {
                break;
            }
            const batch = missing.slice(0, HYDRATE_BATCH_MAX_REQUESTS);
            fetchPasses.push(batch.slice());
            const documentIds = batch.map(glyphDocumentId);
            const fetched = await fetchGlyphs(documentIds);
            if (session.isCurrent?.() === false) {
                throw new Error('Sparse hydration session changed');
            }
            if (options.requireFetchedGlyphs) {
                const missingPublished = documentIds.filter(
                    (documentId) =>
                        !fetched.get(documentId)?.byteLength &&
                        session.isDeletedGlyphDocument?.(documentId) !== true
                );
                if (missingPublished.length) {
                    throw new Error(
                        `Published glyph shards not found: ${missingPublished.join(', ')}`
                    );
                }
            }
            const appliedThisPass: string[] = [];
            const skippedDeletedThisPass: string[] = [];
            for (const documentId of documentIds) {
                if (session.isDeletedGlyphDocument?.(documentId) === true) {
                    const glyphId = documentId.slice('glyph:'.length);
                    loadedIds.add(glyphId);
                    skippedDeletedThisPass.push(glyphId);
                    const bytes = fetched.get(documentId);
                    if (bytes?.byteLength) {
                        session.applyGlyphUpdate(documentId, bytes);
                    }
                    continue;
                }
                const bytes = fetched.get(documentId);
                if (!bytes?.byteLength) {
                    continue;
                }
                session.applyGlyphUpdate(documentId, bytes);
                glyphBytes.set(documentId, bytes);
                const glyphId = documentId.slice('glyph:'.length);
                loadedIds.add(glyphId);
                appliedThisPass.push(glyphId);
            }
            if (!appliedThisPass.length && !skippedDeletedThisPass.length) {
                throw new Error(
                    `Sparse glyph hydration made no progress: ${documentIds.join(', ')}`
                );
            }
            appliedIds.push(...appliedThisPass);
            plan = planFromLiveEdges();
        }
    } finally {
        if (canObserveDeps) {
            depsMap.unobserveDeep(onDepsChanged);
        }
    }

    if (plan.missingIds.length && !previewOnly) {
        throw new Error(
            `Sparse glyph hydration incomplete: ${plan.missingIds.join(', ')}`
        );
    }
    if (session.isCurrent?.() === false) {
        throw new Error('Sparse hydration session changed');
    }

    const filterLive = (ids: string[]) =>
        ids.filter(
            (id) =>
                session.isDeletedGlyphDocument?.(glyphDocumentId(id)) !== true
        );
    const liveWorkingIds = filterLive(plan.workingIds);
    const liveHiddenIds = filterLive(plan.hiddenIds);

    if (appliedIds.length) {
        session.afterFetchedGlyphs?.(appliedIds);
    }
    session.persistWorkingIds?.(liveWorkingIds);

    const knownCatalogIdSet = previewOnly
        ? new Set([...liveCatalogIds, ...catalogIds])
        : null;
    return {
        loadedIds: filterLive([...loadedIds]),
        workingIds: previewOnly
            ? filterLive(
                  [...new Set([...requiredIds, ...previousWorkingIds])].filter(
                      (id) => knownCatalogIdSet!.has(id)
                  )
              )
            : liveWorkingIds,
        hiddenIds: previewOnly ? [] : liveHiddenIds,
        fetchPasses,
        glyphBytes,
        previewOnly
    };
}

export type EncodedShard = {
    documentId: string;
    bytes: Uint8Array;
    /**
     * The sha256 of `bytes` when they are the room's checkpoint as stored
     * (a font opened from the pack). A socket then tells the room it holds
     * that checkpoint and is not sent it again.
     */
    checkpointSha256?: string;
};

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

export class CloudDocumentSet {
    readonly coreDoc: Y.Doc;
    readonly depsDoc: Y.Doc;
    readonly glyphDocs = new Map<string, Y.Doc>();
    /** Features, catalog and kerning rooms (room layout 2). */
    readonly layoutDocs = new Map<string, Y.Doc>();
    private lastEncoded = new Map<string, number>();
    private pendingUpdateBytes = new Map<string, number>();

    constructor() {
        this.coreDoc = new Y.Doc({ gc: true });
        this.depsDoc = new Y.Doc({ gc: true });
    }

    initFromFontJson(fontJson: Record<string, unknown>): CloudOwnedFontData {
        const working = cloneJson(fontJson);
        const owned = applyCloudOwnedData(working);
        const glyphs = listGlyphRecords(working);
        this.coreDoc.transact(() => {
            const fontMap = this.coreDoc.getMap('font');
            fontMap.forEach((_value, key) => fontMap.delete(key));
            jsonToCoreFontMap(working, fontMap);
        });

        this.depsDoc.transact(() => {
            writeFontDepsYMap(
                this.depsDoc.getMap('deps'),
                buildFontDepsIndex(working)
            );
        });

        for (const doc of this.glyphDocs.values()) {
            doc.destroy();
        }
        this.glyphDocs.clear();
        for (const doc of this.layoutDocs.values()) {
            doc.destroy();
        }
        this.layoutDocs.clear();

        for (const glyph of glyphs) {
            const glyphId = ensureImmutableGlyphId(glyph);
            const glyphDoc = new Y.Doc({ gc: true });
            glyphDoc.transact(() => {
                const glyphMap = glyphDoc.getMap('glyph');
                fillGlyphYMap(glyph, glyphMap);
            });
            this.glyphDocs.set(glyphId, glyphDoc);
        }

        this.lastEncoded.clear();
        this.pendingUpdateBytes.clear();
        return owned;
    }

    encodeDocument(documentId: string): Uint8Array {
        const doc = this.getDoc(documentId);
        if (!doc) {
            return new Uint8Array();
        }
        const bytes = Y.encodeStateAsUpdate(doc);
        this.lastEncoded.set(documentId, bytes.byteLength);
        this.pendingUpdateBytes.set(documentId, 0);
        return bytes;
    }

    encodeDirtyShards(dirtyIds: Iterable<string>): EncodedShard[] {
        const encoded: EncodedShard[] = [];
        for (const documentId of dirtyIds) {
            encoded.push({
                documentId,
                bytes: this.encodeDocument(documentId)
            });
        }
        return encoded;
    }

    encodeAll(): EncodedShard[] {
        return [
            {
                documentId: FONT_CORE_DOCUMENT_ID,
                bytes: this.encodeDocument(FONT_CORE_DOCUMENT_ID)
            },
            {
                documentId: FONT_DEPS_DOCUMENT_ID,
                bytes: this.encodeDocument(FONT_DEPS_DOCUMENT_ID)
            },
            ...[...this.layoutDocs.keys()].map((documentId) => ({
                documentId,
                bytes: this.encodeDocument(documentId)
            })),
            ...[...this.glyphDocs.keys()].map((glyphId) => ({
                documentId: glyphDocumentId(glyphId),
                bytes: this.encodeDocument(glyphDocumentId(glyphId))
            }))
        ];
    }

    /** The layout in font-core, or null while the asset is layout 1. */
    roomLayout(): RoomLayout | null {
        return readRoomLayoutFromCoreDoc(this.coreDoc);
    }

    /** Layout room ids this asset has, from font-core's layout. */
    layoutDocumentIds(): string[] {
        const layout = this.roomLayout();
        return layout ? layoutDocumentIds(layout) : [];
    }

    notePendingUpdate(documentId: string, byteLength: number): void {
        const current = this.pendingUpdateBytes.get(documentId) || 0;
        this.pendingUpdateBytes.set(documentId, current + byteLength);
    }

    evaluateSizes(encoded?: EncodedShard[]): ShardSizeGate {
        const shards =
            encoded ||
            [...this.lastEncoded.entries()].map(([documentId, byteLength]) => ({
                documentId,
                byteLength:
                    byteLength + (this.pendingUpdateBytes.get(documentId) || 0)
            }));
        return evaluateShardSizes(
            shards.map((shard) => ({
                documentId: shard.documentId,
                byteLength:
                    shard instanceof Object &&
                    'bytes' in shard &&
                    shard.bytes instanceof Uint8Array
                        ? shard.bytes.byteLength
                        : Number(
                              (shard as { byteLength?: number }).byteLength || 0
                          )
            }))
        );
    }

    assembleGlyphRecords(): Record<string, unknown>[] {
        const glyphs: Record<string, unknown>[] = [];
        for (const [glyphId, glyphDoc] of this.glyphDocs) {
            const glyphMap = glyphDoc.getMap('glyph');
            const glyphJson = fromYType(glyphMap) as Record<string, unknown>;
            if (typeof glyphJson.id !== 'string') {
                glyphJson.id = glyphId;
            }
            glyphs.push(glyphJson);
        }
        return glyphs;
    }

    assembleFontJson(): Record<string, unknown> {
        const core = yDocToJson(this.coreDoc.getMap('font'));
        // Glyph bodies live in glyph documents. Never keep leftover
        // `glyphs` from a pre-shard font-core Y.Map — that would assemble
        // the whole catalog on a sparse open.
        core.glyphs = this.assembleGlyphRecords();
        return mergeLayoutDocumentsIntoFontJson(core, this.layoutDocs);
    }

    applyRemoteUpdate(documentId: string, update: Uint8Array): void {
        const doc = this.getDoc(documentId);
        if (!doc || !update.byteLength) {
            return;
        }
        applyUpdateWithIntegrity(doc, update, documentId);
    }

    destroy(): void {
        this.coreDoc.destroy();
        this.depsDoc.destroy();
        for (const doc of this.layoutDocs.values()) {
            doc.destroy();
        }
        this.layoutDocs.clear();
        for (const doc of this.glyphDocs.values()) {
            doc.destroy();
        }
        this.glyphDocs.clear();
    }

    private getDoc(documentId: string): Y.Doc | null {
        if (documentId === FONT_CORE_DOCUMENT_ID) {
            return this.coreDoc;
        }
        if (documentId === FONT_DEPS_DOCUMENT_ID) {
            return this.depsDoc;
        }
        if (isLayoutDocumentId(documentId)) {
            let doc = this.layoutDocs.get(documentId);
            if (!doc) {
                doc = new Y.Doc({ gc: false });
                this.layoutDocs.set(documentId, doc);
            }
            return doc;
        }
        if (documentId.startsWith('glyph:')) {
            const glyphId = documentId.slice('glyph:'.length);
            let doc = this.glyphDocs.get(glyphId);
            if (!doc) {
                doc = new Y.Doc({ gc: false });
                this.glyphDocs.set(glyphId, doc);
            }
            return doc;
        }
        let doc = this.glyphDocs.get(documentId);
        if (!doc) {
            doc = new Y.Doc({ gc: false });
            this.glyphDocs.set(documentId, doc);
        }
        return doc;
    }
}

export function routePathToDocumentId(
    path: Array<string | number>,
    glyphIdByName?: Map<string, string>
): string {
    if (path[0] === 'glyphs' && path.length >= 2) {
        const key = String(path[1]);
        const glyphId = glyphIdByName?.get(key) || key;
        return glyphDocumentId(glyphId);
    }
    if (path[0] === 'fontDeps' || path[0] === 'deps') {
        return FONT_DEPS_DOCUMENT_ID;
    }
    return FONT_CORE_DOCUMENT_ID;
}
