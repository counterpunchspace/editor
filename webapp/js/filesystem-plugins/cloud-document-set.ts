import { cloneJsonValue } from '../babelfont-model';
import * as Y from '../rust-yrs';
import { applyUpdateWithIntegrity } from '../yjs-update-integrity';
import {
    applyCloudOwnedData,
    ensureImmutableGlyphId,
    listGlyphRecords,
    type CloudOwnedFontData
} from './cloud-glyph-catalog';
import {
    buildFontDepsIndex,
    glyphIdsFromCatalogEntries,
    glyphIdsFromRevisionEntries,
    hydrateSparseGlyphsToFixedPoint as hydrateSparseImpl,
    writeFontDepsYMap,
    type SparseGlyphHydrationFetch,
    type SparseHydrationSession
} from './cloud-font-deps';
import {
    fillGlyphYMap,
    fromYType,
    jsonToCoreFontMap,
    yDocToJson
} from '../change-bridge-ydoc';
import {
    isLayoutDocumentId,
    layoutDocumentIds,
    mergeLayoutDocumentsIntoFontJson,
    readRoomLayoutFromCoreDoc,
    type RoomLayout
} from './cloud-room-layout';

export {
    glyphIdsFromCatalogEntries,
    glyphIdsFromRevisionEntries,
    type SparseGlyphHydrationFetch,
    type SparseHydrationSession
};
export const FONT_CORE_DOCUMENT_ID = 'font-core';
export const FONT_DEPS_DOCUMENT_ID = 'font-deps';
export const GLYPH_REVISIONS_KEY = 'glyphRevisions';
export const GLYPH_SYNC_MAP_KEY = 'sync';
export const GLYPH_SYNC_REVISION_KEY = 'revision';
export const CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT =
    'cloudSparseResidencyChanged';
export const glyphDocumentId = (glyphId: string): string => `glyph:${glyphId}`;
export const glyphIdFromDocumentId = (id: string): string | null =>
    id.startsWith('glyph:') ? id.slice(6) || null : null;
export const isGlyphRevisionPath = (p: string | undefined | null): boolean =>
    Boolean(
        p &&
        (p === GLYPH_REVISIONS_KEY || p.startsWith(`${GLYPH_REVISIONS_KEY}.`))
    );

export function sparseHydrationSessionFromDocumentSet(
    ds: CloudDocumentSet,
    prebuiltCoreJson?: Record<string, unknown>
): SparseHydrationSession {
    return {
        assembleFontJson: () => prebuiltCoreJson ?? ds.assembleFontJson(),
        getGlyphRecord: (gid) => {
            const doc = ds.glyphDocs.get(gid);
            if (!doc) return null;
            const json = fromYType(doc.getMap('glyph')) as Record<
                string,
                unknown
            >;
            if (typeof json.id !== 'string') json.id = gid;
            return json;
        },
        loadedGlyphIds: () => ds.glyphDocs.keys(),
        applyGlyphUpdate: (id, shard) => ds.applyRemoteUpdate(id, shard.bytes),
        depsMap: () => ds.depsDoc.getMap('deps'),
        glyphRevision: (gid) =>
            ds.glyphDocs
                .get(gid)
                ?.getMap(GLYPH_SYNC_MAP_KEY)
                .get(GLYPH_SYNC_REVISION_KEY)
    };
}
export const hydrateSparseGlyphsToFixedPoint = (
    opts: Parameters<typeof hydrateSparseImpl>[0]
) =>
    hydrateSparseImpl({
        ...opts,
        sessionFromDocSet: (ds, core) =>
            sparseHydrationSessionFromDocumentSet(ds as CloudDocumentSet, core)
    });

export type EncodedShard = {
    documentId: string;
    bytes: Uint8Array;
    checkpointSha256?: string;
};

export class CloudDocumentSet {
    readonly coreDoc = new Y.Doc({ gc: true });
    readonly depsDoc = new Y.Doc({ gc: true });
    readonly glyphDocs = new Map<string, Y.Doc>();
    readonly layoutDocs = new Map<string, Y.Doc>();

    initFromFontJson(fontJson: Record<string, unknown>): CloudOwnedFontData {
        const w = cloneJsonValue(fontJson) as Record<string, unknown>;
        const owned = applyCloudOwnedData(w);
        this.coreDoc.transact(() => {
            const fm = this.coreDoc.getMap('font');
            fm.forEach((_v, k) => fm.delete(k));
            jsonToCoreFontMap(w, fm);
        });
        this.depsDoc.transact(() =>
            writeFontDepsYMap(
                this.depsDoc.getMap('deps'),
                buildFontDepsIndex(w)
            )
        );
        this.clearShards();
        for (const g of listGlyphRecords(w)) {
            const gd = new Y.Doc({ gc: true });
            gd.transact(() => fillGlyphYMap(g, gd.getMap('glyph')));
            this.glyphDocs.set(ensureImmutableGlyphId(g), gd);
        }
        return owned;
    }
    encodeDocument(id: string): Uint8Array {
        return Y.encodeStateAsUpdate(this.getDoc(id));
    }
    encodeAll(): EncodedShard[] {
        return [
            FONT_CORE_DOCUMENT_ID,
            FONT_DEPS_DOCUMENT_ID,
            ...this.layoutDocs.keys(),
            ...[...this.glyphDocs.keys()].map(glyphDocumentId)
        ].map((documentId) => ({
            documentId,
            bytes: this.encodeDocument(documentId)
        }));
    }
    roomLayout = (): RoomLayout | null =>
        readRoomLayoutFromCoreDoc(this.coreDoc);
    layoutDocumentIds = (): string[] => {
        const l = this.roomLayout();
        return l ? layoutDocumentIds(l) : [];
    };
    assembleGlyphRecords(): Record<string, unknown>[] {
        return [...this.glyphDocs].map(([gid, d]) => {
            const j = fromYType(d.getMap('glyph')) as Record<string, unknown>;
            return typeof j.id === 'string' ? j : { ...j, id: gid };
        });
    }
    assembleFontJson(): Record<string, unknown> {
        const fontMap = this.coreDoc.getMap('font');
        const core = yDocToJson(fontMap);
        const yGlyphOrder = fontMap.get('glyphOrder');
        if (yGlyphOrder instanceof Y.Array && yGlyphOrder.length > 0) {
            core.glyphOrder = yGlyphOrder.toArray().map(String);
        }
        const glyphs = this.assembleGlyphRecords();
        if (Array.isArray(core.glyphOrder) && glyphs.length > 1) {
            const rank = new Map<string, number>();
            (core.glyphOrder as string[]).forEach((name, index) => {
                if (!rank.has(name)) rank.set(name, index);
            });
            glyphs.sort((a, b) => {
                const aName = typeof a.name === 'string' ? a.name : '';
                const bName = typeof b.name === 'string' ? b.name : '';
                const aRank = rank.get(aName) ?? Number.MAX_SAFE_INTEGER;
                const bRank = rank.get(bName) ?? Number.MAX_SAFE_INTEGER;
                return aRank - bRank;
            });
        }
        core.glyphs = glyphs;
        return mergeLayoutDocumentsIntoFontJson(core, this.layoutDocs);
    }
    applyRemoteUpdate(id: string, u: Uint8Array): void {
        if (u.byteLength) applyUpdateWithIntegrity(this.getDoc(id), u, id);
    }
    destroy(): void {
        this.coreDoc.destroy();
        this.depsDoc.destroy();
        this.clearShards();
    }
    private clearShards(): void {
        for (const d of [
            ...this.layoutDocs.values(),
            ...this.glyphDocs.values()
        ])
            d.destroy();
        this.layoutDocs.clear();
        this.glyphDocs.clear();
    }
    private getDoc(id: string): Y.Doc {
        if (id === FONT_CORE_DOCUMENT_ID) return this.coreDoc;
        if (id === FONT_DEPS_DOCUMENT_ID) return this.depsDoc;
        const map = isLayoutDocumentId(id) ? this.layoutDocs : this.glyphDocs;
        const key = isLayoutDocumentId(id)
            ? id
            : id.startsWith('glyph:')
              ? id.slice(6)
              : id;
        let d = map.get(key);
        if (!d) {
            d = new Y.Doc({ gc: true });
            map.set(key, d);
        }
        return d;
    }
}
