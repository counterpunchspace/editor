/**
 * Room layout 2: bulk font-wide data leaves font-core.
 *
 *   features      `font.features`, stored as in font-core (root map `font`,
 *                 key `features`)
 *   catalog:<n>   the glyph catalog, glyphId → entry, root map `catalog`
 *   kerning:<n>   kerning pairs of every station, root map `kerning`,
 *                 key `<masterId>|<l|r>|<first>:<second>` → value
 *
 * The bucket counts are fixed per asset and stored in font-core's `layout`
 * map, so every window routes a key to the same room. They are chosen with
 * room to double before a bucket reaches its budget; re-bucketing, when the
 * font outgrew its buckets or shrank to half of them, is part of a room
 * rebase. See strategy/CLOUD_COLLABORATION_ARCHITECTURE.md.
 */

import * as Y from 'yjs';
import { fromYType } from '../change-bridge-ydoc';
import { flattenKerningMap } from '../delete-glyphs-preflight';

export const FONT_FEATURES_DOCUMENT_ID = 'features';
export const CATALOG_DOCUMENT_PREFIX = 'catalog:';
export const KERNING_DOCUMENT_PREFIX = 'kerning:';
/** Same cap as collab's MAX_LAYOUT_BUCKETS. */
export const MAX_LAYOUT_BUCKETS = 1024;
export const LAYOUT_MAP_KEY = 'layout';
export const ROOM_LAYOUT_VERSION = 2;
/** The features room keeps font-core's shape: root map `font`, key `features`. */
export const FEATURES_ROOT_KEY = 'font';
export const CATALOG_ROOT_KEY = 'catalog';
export const KERNING_ROOT_KEY = 'kerning';
/**
 * Font-core map of the rooms a rebase moved away from: room id →
 * `{at, snapshot}`, the base64 Yjs snapshot of the room when it was copied.
 * Edits the copy did not include are carried over to the new rooms.
 */
export const LAYOUT_MOVED_FROM_KEY = 'layoutMovedFrom';
/**
 * Font-core map of the rooms a rebase filled: room id → `{at, client,
 * clock}`. Items of that client below that clock are the copy; a value made
 * only of them was not edited since the move.
 */
export const LAYOUT_SEEDS_KEY = 'layoutSeeds';
/** Root map of a catalog or kerning room: the values carried over into it. */
export const FORWARDED_ROOT_KEY = 'forwarded';
/** How long a rebase keeps the old rooms readable for late edits. */
export const LAYOUT_MOVE_KEEP_MS = 24 * 60 * 60 * 1000;

/** Target fill when a layout is chosen: half the budget per bucket. */
export const CATALOG_GLYPHS_PER_BUCKET = 2000;
export const KERNING_PAIRS_PER_BUCKET = 20000;

export type RoomLayout = {
    version: number;
    catalogBuckets: number;
    kerningBuckets: number;
    /**
     * First bucket index of each kind. A rebase with more buckets moves to
     * fresh room ids (base past the old ones), so old and new rooms never
     * share an id. 0 when omitted.
     */
    catalogBase?: number;
    kerningBase?: number;
};

export type LayoutDocumentKind =
    'core' | 'deps' | 'features' | 'catalog' | 'kerning' | 'glyph';

const BUCKET_RE = /^(0|[1-9][0-9]{0,3})$/;

function bucketIndexOf(documentId: string, prefix: string): number | null {
    if (!documentId.startsWith(prefix)) {
        return null;
    }
    const rest = documentId.slice(prefix.length);
    if (!BUCKET_RE.test(rest)) {
        return null;
    }
    const index = Number(rest);
    return index < MAX_LAYOUT_BUCKETS ? index : null;
}

export function catalogDocumentId(bucket: number): string {
    return `${CATALOG_DOCUMENT_PREFIX}${bucket}`;
}

export function kerningDocumentId(bucket: number): string {
    return `${KERNING_DOCUMENT_PREFIX}${bucket}`;
}

export function catalogBucketOfDocument(documentId: string): number | null {
    return bucketIndexOf(documentId, CATALOG_DOCUMENT_PREFIX);
}

export function kerningBucketOfDocument(documentId: string): number | null {
    return bucketIndexOf(documentId, KERNING_DOCUMENT_PREFIX);
}

export function layoutDocumentKind(
    documentId: string | null | undefined
): LayoutDocumentKind | null {
    const id = String(documentId || '');
    if (id === 'font-core') return 'core';
    if (id === 'font-deps') return 'deps';
    if (id === FONT_FEATURES_DOCUMENT_ID) return 'features';
    if (catalogBucketOfDocument(id) !== null) return 'catalog';
    if (kerningBucketOfDocument(id) !== null) return 'kerning';
    if (id.startsWith('glyph:') && id.length > 'glyph:'.length) return 'glyph';
    return null;
}

/** Features, catalog and kerning rooms: asset-level, but not core or deps. */
export function isLayoutDocumentId(documentId: string | null | undefined) {
    const kind = layoutDocumentKind(documentId);
    return kind === 'features' || kind === 'catalog' || kind === 'kerning';
}

let cachedLayoutTextEncoder: TextEncoder | null = null;

/** FNV-1a over UTF-8; the same in every window and in Rust. */
export function layoutHash(key: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i += 1) {
        const code = key.charCodeAt(i);
        if (code >= 0x80) {
            if (!cachedLayoutTextEncoder) {
                cachedLayoutTextEncoder = new TextEncoder();
            }
            const bytes = cachedLayoutTextEncoder.encode(key.slice(i));
            for (let j = 0; j < bytes.length; j += 1) {
                hash ^= bytes[j];
                hash = Math.imul(hash, 0x01000193) >>> 0;
            }
            return hash >>> 0;
        }
        hash ^= code;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}

export function bucketFor(key: string, buckets: number): number {
    const count = Math.max(1, Math.floor(buckets) || 1);
    return count === 1 ? 0 : layoutHash(key) % count;
}

export function chooseRoomLayout(counts: {
    glyphs: number;
    kerningPairs: number;
}): RoomLayout {
    const clamp = (value: number) =>
        Math.min(MAX_LAYOUT_BUCKETS, Math.max(1, Math.ceil(value)));
    return {
        version: ROOM_LAYOUT_VERSION,
        catalogBuckets: clamp(
            Math.max(0, counts.glyphs) / CATALOG_GLYPHS_PER_BUCKET
        ),
        kerningBuckets: clamp(
            Math.max(0, counts.kerningPairs) / KERNING_PAIRS_PER_BUCKET
        )
    };
}

/** A layout read from font-core, or null when the asset is still layout 1. */
export function parseRoomLayout(value: unknown): RoomLayout | null {
    if (!value || typeof value !== 'object') {
        return null;
    }
    const raw = value as Record<string, unknown>;
    const version = Number(raw.version);
    const catalogBuckets = Number(raw.catalogBuckets);
    const kerningBuckets = Number(raw.kerningBuckets);
    const catalogBase = Number(raw.catalogBase ?? 0);
    const kerningBase = Number(raw.kerningBase ?? 0);
    const valid = (n: number) =>
        Number.isInteger(n) && n >= 1 && n <= MAX_LAYOUT_BUCKETS;
    const validBase = (base: number, count: number) =>
        Number.isInteger(base) &&
        base >= 0 &&
        base + count <= MAX_LAYOUT_BUCKETS;
    if (
        version !== ROOM_LAYOUT_VERSION ||
        !valid(catalogBuckets) ||
        !valid(kerningBuckets) ||
        !validBase(catalogBase, catalogBuckets) ||
        !validBase(kerningBase, kerningBuckets)
    ) {
        return null;
    }
    const layout: RoomLayout = { version, catalogBuckets, kerningBuckets };
    if (catalogBase) layout.catalogBase = catalogBase;
    if (kerningBase) layout.kerningBase = kerningBase;
    return layout;
}

export function catalogRoomIds(layout: RoomLayout): string[] {
    const base = layout.catalogBase ?? 0;
    return Array.from({ length: layout.catalogBuckets }, (_, i) =>
        catalogDocumentId(base + i)
    );
}

export function kerningRoomIds(layout: RoomLayout): string[] {
    const base = layout.kerningBase ?? 0;
    return Array.from({ length: layout.kerningBuckets }, (_, i) =>
        kerningDocumentId(base + i)
    );
}

export function catalogRoomFor(layout: RoomLayout, glyphId: string): string {
    return catalogDocumentId(
        (layout.catalogBase ?? 0) + bucketFor(glyphId, layout.catalogBuckets)
    );
}

export function kerningRoomFor(layout: RoomLayout, pair: string): string {
    return kerningDocumentId(
        (layout.kerningBase ?? 0) +
            bucketFor(kerningPairFirstSide(pair), layout.kerningBuckets)
    );
}

export function layoutDocumentIds(layout: RoomLayout): string[] {
    return [
        FONT_FEATURES_DOCUMENT_ID,
        ...catalogRoomIds(layout),
        ...kerningRoomIds(layout)
    ];
}

/** Glyphs per catalog bucket and pairs per kerning bucket before a rebase. */
export const CATALOG_GLYPHS_BUCKET_BUDGET = CATALOG_GLYPHS_PER_BUCKET * 2;
export const KERNING_PAIRS_BUCKET_BUDGET = KERNING_PAIRS_PER_BUCKET * 2;

/**
 * The layout a rebase moves to, or null when the current one still suits the
 * font. The catalog or kerning grows to at least twice as many buckets when
 * one bucket outgrew its budget, and shrinks to the buckets a new font of
 * this size would get when that is half the current count or fewer (the
 * font lost at least half its glyphs or pairs since the buckets were chosen,
 * so the two rules never undo each other). Each move takes room ids past
 * every id the font has used, so a room of an earlier layout, which waits
 * out its purge on the server, is never read again. Null too when no such
 * ids are left.
 */
export function rebasedRoomLayout(
    current: RoomLayout,
    fill: {
        largestCatalogBucket: number;
        largestKerningBucket: number;
        glyphs: number;
        kerningPairs: number;
    }
): RoomLayout | null {
    const chosen = chooseRoomLayout({
        glyphs: fill.glyphs,
        kerningPairs: fill.kerningPairs
    });
    const plan = (
        count: number,
        largest: number,
        budget: number,
        chosenCount: number
    ): number | null => {
        if (largest > budget) {
            return Math.min(
                MAX_LAYOUT_BUCKETS,
                Math.max(chosenCount, count * 2)
            );
        }
        return chosenCount * 2 <= count ? chosenCount : null;
    };
    const catalogBuckets = plan(
        current.catalogBuckets,
        fill.largestCatalogBucket,
        CATALOG_GLYPHS_BUCKET_BUDGET,
        chosen.catalogBuckets
    );
    const kerningBuckets = plan(
        current.kerningBuckets,
        fill.largestKerningBucket,
        KERNING_PAIRS_BUCKET_BUDGET,
        chosen.kerningBuckets
    );
    if (catalogBuckets === null && kerningBuckets === null) {
        return null;
    }
    const freshBase = (
        base: number,
        count: number,
        nextCount: number
    ): number | null => {
        const after = base + count;
        return after + nextCount <= MAX_LAYOUT_BUCKETS ? after : null;
    };
    const next: RoomLayout = { ...current };
    if (catalogBuckets !== null) {
        const base = freshBase(
            current.catalogBase ?? 0,
            current.catalogBuckets,
            catalogBuckets
        );
        if (base === null) return null;
        next.catalogBuckets = catalogBuckets;
        next.catalogBase = base;
    }
    if (kerningBuckets !== null) {
        const base = freshBase(
            current.kerningBase ?? 0,
            current.kerningBuckets,
            kerningBuckets
        );
        if (base === null) return null;
        next.kerningBuckets = kerningBuckets;
        next.kerningBase = base;
    }
    return parseRoomLayout(next);
}

export type KerningDirection = 'l' | 'r';

export function kerningFieldDirection(field: string): KerningDirection | null {
    if (field === 'kerning') return 'l';
    if (field === 'kerning_rtl') return 'r';
    return null;
}

export function kerningFieldForDirection(direction: KerningDirection): string {
    return direction === 'l' ? 'kerning' : 'kerning_rtl';
}

/** First side of a flat pair key `first:second` (sides may be `@group`). */
export function kerningPairFirstSide(pair: string): string {
    const index = pair.indexOf(':');
    return index < 0 ? pair : pair.slice(0, index);
}

export function kerningKey(
    stationId: string,
    direction: KerningDirection,
    pair: string
): string {
    return `${stationId}|${direction}|${pair}`;
}

export function parseKerningKey(
    key: string
): { masterId: string; direction: KerningDirection; pair: string } | null {
    const first = key.indexOf('|');
    if (first <= 0) return null;
    const second = key.indexOf('|', first + 1);
    if (second < 0) return null;
    const direction = key.slice(first + 1, second);
    if (direction !== 'l' && direction !== 'r') return null;
    const pair = key.slice(second + 1);
    if (!pair) return null;
    return { masterId: key.slice(0, first), direction, pair };
}

export function kerningBucketFor(pair: string, buckets: number): number {
    return bucketFor(kerningPairFirstSide(pair), buckets);
}

export function catalogBucketFor(glyphId: string, buckets: number): number {
    return bucketFor(glyphId, buckets);
}

/** The layout stored in a font-core document, or null for layout 1. */
export function readRoomLayoutFromCoreDoc(coreDoc: Y.Doc): RoomLayout | null {
    return parseRoomLayout(coreDoc.getMap(LAYOUT_MAP_KEY).toJSON());
}

/**
 * Put features, the catalog and station kerning from the layout rooms back
 * into a font JSON assembled from font-core. Rooms that were not loaded
 * leave their part as it is.
 */
export function mergeLayoutDocumentsIntoFontJson(
    fontJson: Record<string, unknown>,
    layoutDocs: Map<string, Y.Doc>
): Record<string, unknown> {
    const features = layoutDocs.get(FONT_FEATURES_DOCUMENT_ID);
    if (features) {
        const value = features.getMap(FEATURES_ROOT_KEY).get('features');
        if (value !== undefined) {
            fontJson.features = fromYType(value);
        }
    }
    const catalog: Record<string, unknown> = {};
    let hasCatalog = false;
    const kerning = new Map<
        string,
        Record<KerningDirection, Record<string, unknown>>
    >();
    let hasKerning = false;
    for (const [documentId, doc] of layoutDocs) {
        const kind = layoutDocumentKind(documentId);
        if (kind === 'catalog') {
            hasCatalog = true;
            Object.assign(
                catalog,
                fromYType(doc.getMap(CATALOG_ROOT_KEY)) as Record<
                    string,
                    unknown
                >
            );
        } else if (kind === 'kerning') {
            hasKerning = true;
            doc.getMap(KERNING_ROOT_KEY).forEach((value, key) => {
                const parsed = parseKerningKey(key);
                if (!parsed) return;
                if (!kerning.has(parsed.masterId)) {
                    kerning.set(parsed.masterId, { l: {}, r: {} });
                }
                kerning.get(parsed.masterId)![parsed.direction][parsed.pair] =
                    value;
            });
        }
    }
    if (hasCatalog) {
        fontJson.glyphCatalog = catalog;
        fontJson.codepointIndex = codepointIndexFromCatalog(catalog);
    }
    if (hasKerning && Array.isArray(fontJson.masters)) {
        for (const station of fontJson.masters as Array<
            Record<string, unknown>
        >) {
            if (!station || typeof station !== 'object') continue;
            const pairs = kerning.get(String(station.id ?? ''));
            station.kerning = pairs?.l ?? {};
            station.kerning_rtl = pairs?.r ?? {};
        }
    }
    return fontJson;
}

/** Glyph and kerning pair counts that choose a new asset's layout. */
export function roomLayoutCounts(fontJson: Record<string, unknown>): {
    glyphs: number;
    kerningPairs: number;
} {
    const glyphs = Array.isArray(fontJson.glyphs) ? fontJson.glyphs.length : 0;
    let kerningPairs = 0;
    for (const station of Array.isArray(fontJson.masters)
        ? fontJson.masters
        : []) {
        const record = (station ?? {}) as Record<string, unknown>;
        for (const field of ['kerning', 'kerning_rtl']) {
            kerningPairs += Object.keys(
                flattenKerningMap(record[field])
            ).length;
        }
    }
    return { glyphs, kerningPairs };
}

/**
 * Codepoint → glyph ids, derived from catalog entries. Room layout 2 does
 * not store this index; every window builds it from the catalog.
 */
export function codepointIndexFromCatalog(
    catalog: Record<string, unknown> | null | undefined
): Record<string, string[]> {
    const index: Record<string, string[]> = {};
    for (const [glyphId, raw] of Object.entries(catalog ?? {})) {
        const entry = (raw ?? {}) as {
            codepoints?: unknown;
            deleted?: unknown;
        };
        if (entry.deleted === true) {
            continue;
        }
        // Stored catalogs keep codepoints as a membership map
        // (`{ "65": true }`); in memory they are an array.
        const codepoints = Array.isArray(entry.codepoints)
            ? entry.codepoints
            : entry.codepoints && typeof entry.codepoints === 'object'
              ? Object.keys(entry.codepoints as object)
              : [];
        for (const codepoint of codepoints) {
            const key = String(codepoint);
            (index[key] ??= []).includes(glyphId) || index[key].push(glyphId);
        }
    }
    return index;
}

/** The font's top-level key a layout room holds part of. */
export function layoutTopLevelKey(documentId: string): string {
    const kind = layoutDocumentKind(documentId);
    if (kind === 'features') return 'features';
    if (kind === 'catalog') return 'glyphCatalog';
    if (kind === 'kerning') return 'masters';
    return '';
}
