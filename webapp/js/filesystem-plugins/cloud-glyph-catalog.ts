import { snapshotRustDocProxy } from '../rust-doc-store';

function generateStableId(): string {
    if (
        typeof crypto !== 'undefined' &&
        typeof crypto.randomUUID === 'function'
    ) {
        return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(
        /[xy]/g,
        (placeholder) => {
            const value = Math.floor(Math.random() * 16);
            return (placeholder === 'x' ? value : (value & 0x3) | 0x8).toString(
                16
            );
        }
    );
}

export const CLOUD_PLUGIN_OWNED_KEY = 'com.counterpunch.cloud';
export const CORE_GLYPH_CATALOG_KEY = 'glyphCatalog';
export const CORE_CODEPOINT_INDEX_KEY = 'codepointIndex';

export type GlyphCatalogEntry = {
    glyphId: string;
    name: string;
    codepoints: number[];
    productionName?: string;
    latestGlyphRevision: string;
    exported?: boolean;
    deleted?: boolean;
    generation: number;
    componentIds?: string[];
};

export type CloudOwnedFontData = {
    glyphCatalog: Record<string, GlyphCatalogEntry>;
    codepointIndex: Record<string, string[]>;
};

export type CatalogChangePath = Array<string | number>;

export function asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    return value as Record<string, unknown>;
}

export function normalizeGlyphCodepoints(codepoints: unknown): number[] {
    return Array.isArray(codepoints)
        ? codepoints.filter(
              (value): value is number =>
                  typeof value === 'number' && Number.isFinite(value)
          )
        : [];
}

export function indexGlyphCodepoints(
    codepointIndex: Record<string, string[]>,
    glyphId: string,
    codepoints: readonly number[]
): void {
    for (const codepoint of codepoints) {
        const key = String(codepoint);
        const members = Array.isArray(codepointIndex[key])
            ? codepointIndex[key]
            : [];
        if (!members.includes(glyphId)) {
            members.push(glyphId);
        }
        codepointIndex[key] = members;
    }
}

export function buildGlyphCatalogEntry(
    glyphId: string,
    glyph: Record<string, unknown>,
    generation = 0
): GlyphCatalogEntry {
    return {
        glyphId,
        name: String(glyph.name || ''),
        codepoints: normalizeGlyphCodepoints(glyph.codepoints),
        productionName:
            typeof glyph.production_name === 'string'
                ? glyph.production_name
                : undefined,
        latestGlyphRevision: String(glyph.latestGlyphRevision || '0'),
        exported: glyph.exported !== false,
        deleted: glyph.deleted === true,
        generation
    };
}

function codepointIndexFromUnknown(value: unknown): Record<string, string[]> {
    const record = asRecord(value);
    if (!record) {
        return {};
    }
    const index: Record<string, string[]> = {};
    for (const [codepoint, members] of Object.entries(record)) {
        if (Array.isArray(members)) {
            index[codepoint] = members.map(String);
            continue;
        }
        const nested = asRecord(members);
        if (nested) {
            index[codepoint] = Object.keys(nested).filter(
                (glyphId) => nested[glyphId]
            );
        }
    }
    return index;
}

function codepointsFromUnknown(value: unknown): number[] {
    if (Array.isArray(value)) {
        return value.flatMap((entry) => {
            if (typeof entry === 'number' && Number.isFinite(entry)) {
                return [entry];
            }
            if (typeof entry === 'string' && Number.isFinite(Number(entry))) {
                return [Number(entry)];
            }
            return [];
        });
    }
    const record = asRecord(value);
    if (!record) {
        return [];
    }
    return Object.keys(record)
        .filter((key) => record[key])
        .map(Number)
        .filter((codepoint) => Number.isFinite(codepoint));
}

function stringIdsFromUnknown(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const entry of value) {
        if (typeof entry !== 'string' || !entry || seen.has(entry)) {
            continue;
        }
        seen.add(entry);
        ids.push(entry);
    }
    return ids;
}

export function collectGlyphComponentNames(
    glyph: Record<string, unknown>
): string[] {
    const refs: string[] = [];
    const visitShape = (shape: unknown) => {
        const shapeRecord = asRecord(shape);
        if (!shapeRecord) {
            return;
        }
        const nested = asRecord(shapeRecord.Component);
        const data = asRecord(shapeRecord.data);
        const reference =
            (typeof shapeRecord.reference === 'string' &&
                shapeRecord.reference) ||
            (typeof nested?.reference === 'string' && nested.reference) ||
            (typeof data?.reference === 'string' && data.reference) ||
            '';
        if (reference) {
            refs.push(reference);
        }
        const nestedShapes = Array.isArray(shapeRecord.shapes)
            ? shapeRecord.shapes
            : [];
        for (const child of nestedShapes) {
            visitShape(child);
        }
    };
    const drawings = Array.isArray(glyph.layers) ? glyph.layers : [];
    for (const drawing of drawings) {
        const drawingRecord = asRecord(drawing);
        if (!drawingRecord) {
            continue;
        }
        const shapes = Array.isArray(drawingRecord.shapes)
            ? drawingRecord.shapes
            : [];
        for (const shape of shapes) {
            visitShape(shape);
        }
    }
    return refs;
}

function componentIdsForGlyph(
    glyph: Record<string, unknown>,
    idByName: Map<string, string>
): string[] | undefined {
    const sourceId = ensureImmutableGlyphId(glyph);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const name of collectGlyphComponentNames(glyph)) {
        const id = idByName.get(name);
        if (!id || id === sourceId || seen.has(id)) {
            continue;
        }
        seen.add(id);
        ids.push(id);
    }
    return ids.length ? ids : undefined;
}

function catalogEntriesFromUnknown(
    value: unknown
): Record<string, GlyphCatalogEntry> | null {
    const record = asRecord(value);
    if (!record) {
        return null;
    }
    const entries: Record<string, GlyphCatalogEntry> = {};
    for (const [glyphId, entry] of Object.entries(record)) {
        const nested = asRecord(entry);
        if (!nested) {
            continue;
        }
        const id =
            typeof nested.glyphId === 'string' && nested.glyphId
                ? nested.glyphId
                : glyphId;
        entries[id] = {
            glyphId: id,
            name: typeof nested.name === 'string' ? nested.name : '',
            codepoints: codepointsFromUnknown(nested.codepoints),
            productionName:
                typeof nested.productionName === 'string'
                    ? nested.productionName
                    : undefined,
            latestGlyphRevision: String(nested.latestGlyphRevision || '0'),
            exported: nested.exported !== false,
            deleted: nested.deleted === true,
            generation: Number.isInteger(nested.generation)
                ? Number(nested.generation)
                : 0
        };
        const componentIds = stringIdsFromUnknown(nested.componentIds);
        if (componentIds.length) {
            entries[id].componentIds = componentIds;
        }
    }
    return entries;
}

export function ensureImmutableGlyphId(glyph: Record<string, unknown>): string {
    if (typeof glyph.id === 'string' && glyph.id.length > 0) {
        return glyph.id;
    }
    const id = generateStableId();
    glyph.id = id;
    return id;
}

/** Assign a stable id on every glyph in the live font JSON. */
export function stampImmutableGlyphIds(
    fontJson: Record<string, unknown>
): void {
    for (const glyph of listGlyphRecords(fontJson)) {
        ensureImmutableGlyphId(glyph);
    }
}

export function listGlyphRecords(
    fontJson: Record<string, unknown>
): Record<string, unknown>[] {
    if (Array.isArray(fontJson.glyphs)) {
        return fontJson.glyphs as Record<string, unknown>[];
    }
    if (fontJson.glyphs && typeof fontJson.glyphs === 'object') {
        return Object.values(fontJson.glyphs as Record<string, unknown>).filter(
            (glyph): glyph is Record<string, unknown> =>
                !!glyph && typeof glyph === 'object' && !Array.isArray(glyph)
        );
    }
    return [];
}

function writeOwnedToCoreJson(
    fontJson: Record<string, unknown>,
    owned: CloudOwnedFontData
): void {
    fontJson[CORE_GLYPH_CATALOG_KEY] = owned.glyphCatalog;
    fontJson[CORE_CODEPOINT_INDEX_KEY] = owned.codepointIndex;
    const formatSpecific = asRecord(fontJson.format_specific);
    if (formatSpecific && CLOUD_PLUGIN_OWNED_KEY in formatSpecific) {
        delete formatSpecific[CLOUD_PLUGIN_OWNED_KEY];
        if (Object.keys(formatSpecific).length === 0) {
            delete fontJson.format_specific;
        }
    }
}

/**
 * Mark explicit deletes in the existing catalog. A full rebuild would rewrite
 * every entry whose live body does not round-trip onto Yjs, and those packets
 * fill the room spool.
 */
export function tombstoneCloudOwnedGlyphs(
    fontJson: Record<string, unknown>,
    deletedGlyphIds: Iterable<string>
): CloudOwnedFontData {
    const existing = catalogFromCoreJson(fontJson);
    if (!existing) {
        return applyCloudOwnedData(fontJson, { deletedGlyphIds });
    }
    const deleted = new Set(
        [...deletedGlyphIds].filter((glyphId) => Boolean(glyphId))
    );
    const glyphCatalog: Record<string, GlyphCatalogEntry> = {
        ...existing.glyphCatalog
    };
    const codepointIndex: Record<string, string[]> = {
        ...existing.codepointIndex
    };
    for (const glyphId of deleted) {
        const entry = glyphCatalog[glyphId];
        if (!entry || entry.deleted === true) {
            continue;
        }
        for (const codepoint of entry.codepoints || []) {
            const key = String(codepoint);
            const members = (codepointIndex[key] || []).filter(
                (member) => member !== glyphId
            );
            if (members.length) {
                codepointIndex[key] = members;
            } else {
                delete codepointIndex[key];
            }
        }
        glyphCatalog[glyphId] = tombstoneCatalogEntry(entry);
    }
    for (const [glyphId, entry] of Object.entries(glyphCatalog)) {
        if (
            !entry.componentIds?.some((componentId) => deleted.has(componentId))
        ) {
            continue;
        }
        const componentIds = entry.componentIds.filter(
            (componentId) => !deleted.has(componentId)
        );
        const next = { ...entry };
        if (componentIds.length) {
            next.componentIds = componentIds;
        } else {
            delete next.componentIds;
        }
        glyphCatalog[glyphId] = next;
    }
    const owned: CloudOwnedFontData = { glyphCatalog, codepointIndex };
    writeOwnedToCoreJson(fontJson, owned);
    return owned;
}

export function applyCloudOwnedData(
    fontJson: Record<string, unknown>,
    options: { deletedGlyphIds?: Iterable<string> } = {}
): CloudOwnedFontData {
    const previous = catalogFromCoreJson(fontJson);
    const { entries, codepointIndex } = buildLeanGlyphCatalog(fontJson);
    const bodyIds = new Set(
        listGlyphRecords(fontJson)
            .map((glyph) => ensureImmutableGlyphId(glyph))
            .filter(Boolean)
    );
    const deletedGlyphIds = new Set(
        [...(options.deletedGlyphIds || [])].filter(Boolean)
    );
    let nextIndex = codepointIndex;
    if (previous) {
        const previousLiveIds = liveCatalogGlyphIds(previous.glyphCatalog);
        const sparseRebuild = previousLiveIds.some((id) => !bodyIds.has(id));
        if (sparseRebuild) {
            nextIndex = { ...previous.codepointIndex };
            for (const [codepoint, members] of Object.entries(codepointIndex)) {
                nextIndex[codepoint] = members;
            }
        }
        for (const [glyphId, entry] of Object.entries(previous.glyphCatalog)) {
            if (entries[glyphId] && !deletedGlyphIds.has(glyphId)) {
                const rebuilt = entries[glyphId];
                entries[glyphId] = {
                    ...rebuilt,
                    generation: entry.generation || 0,
                    ...(rebuilt.componentIds?.length
                        ? {}
                        : Array.isArray(entry.componentIds) &&
                            entry.componentIds.length
                          ? { componentIds: entry.componentIds }
                          : {})
                };
                continue;
            }
            const explicitDelete =
                deletedGlyphIds.has(glyphId) || entry.deleted === true;
            if (sparseRebuild && !explicitDelete) {
                entries[glyphId] = entry;
                continue;
            }
            entries[glyphId] = tombstoneCatalogEntry(entry);
        }
    }
    const owned: CloudOwnedFontData = {
        glyphCatalog: entries,
        codepointIndex: nextIndex
    };
    writeOwnedToCoreJson(fontJson, owned);
    return owned;
}

export type CloudOwnedGlyphPatch = {
    glyphName: string;
    addedGlyphId?: string;
    fallbackAddedGlyph?: Record<string, unknown>;
};

export function patchCloudOwnedGlyphs(
    fontJson: Record<string, unknown>,
    updates: readonly CloudOwnedGlyphPatch[]
): CloudOwnedFontData {
    const existing = catalogFromCoreJson(fontJson);
    if (!existing) {
        return applyCloudOwnedData(fontJson);
    }
    if (!updates.length) {
        return existing;
    }
    const glyphCatalog = { ...existing.glyphCatalog };
    const codepointIndex = { ...existing.codepointIndex };
    const records = listGlyphRecords(fontJson);
    const recordById = new Map<string, Record<string, unknown>>();
    const recordByName = new Map<string, Record<string, unknown>>();
    for (const entry of records) {
        const id = ensureImmutableGlyphId(entry);
        if (!recordById.has(id)) {
            recordById.set(id, entry);
        }
        const name = String(entry.name || '');
        if (name && !recordByName.has(name)) {
            recordByName.set(name, entry);
        }
    }
    const idByName = new Map<string, string>();
    for (const entry of Object.values(glyphCatalog)) {
        if (entry.name && entry.deleted !== true) {
            idByName.set(entry.name, entry.glyphId);
        }
    }
    let changed = false;
    for (const update of updates) {
        const { glyphName, addedGlyphId, fallbackAddedGlyph } = update;
        // An added glyph is matched strictly by its own id: an in-flight catch-up
        // for an earlier glyph deleted under the same name can temporarily replace
        // the body record during an async catalog-defer window, so never fall back
        // to a different id by name when `addedGlyphId` was given.
        const glyph = addedGlyphId
            ? (recordById.get(addedGlyphId) ??
              (fallbackAddedGlyph &&
              ensureImmutableGlyphId(fallbackAddedGlyph) === addedGlyphId
                  ? fallbackAddedGlyph
                  : undefined))
            : recordByName.get(glyphName);
        if (!glyph) {
            // A catalog-dirty path for a glyph the body does not list yet is not
            // a delete. Deletes arrive as explicit glyph-root removes.
            continue;
        }
        changed = true;
        const glyphId = ensureImmutableGlyphId(glyph);
        const previous = glyphCatalog[glyphId];
        for (const codepoint of Array.isArray(previous?.codepoints)
            ? previous.codepoints
            : []) {
            const key = String(codepoint);
            const members = Array.isArray(codepointIndex[key])
                ? codepointIndex[key].filter((id) => id !== glyphId)
                : [];
            if (members.length) codepointIndex[key] = members;
            else delete codepointIndex[key];
        }
        const generation = previous?.deleted
            ? (previous.generation || 0) + 1
            : previous?.generation || 0;
        const entry = buildGlyphCatalogEntry(glyphId, glyph, generation);
        if (
            previous?.name &&
            previous.name !== entry.name &&
            idByName.get(previous.name) === glyphId
        ) {
            idByName.delete(previous.name);
        }
        if (entry.name) {
            idByName.set(entry.name, glyphId);
        }
        const componentIds = componentIdsForGlyph(glyph, idByName);
        if (componentIds) {
            entry.componentIds = componentIds;
        }
        glyphCatalog[glyphId] = entry;
        indexGlyphCodepoints(codepointIndex, glyphId, entry.codepoints);
    }
    if (!changed) {
        return existing;
    }
    const owned = { glyphCatalog, codepointIndex };
    writeOwnedToCoreJson(fontJson, owned);
    return owned;
}

export function patchCloudOwnedGlyph(
    fontJson: Record<string, unknown>,
    glyphName: string,
    addedGlyphId?: string,
    fallbackAddedGlyph?: Record<string, unknown>
): CloudOwnedFontData {
    return patchCloudOwnedGlyphs(fontJson, [
        { glyphName, addedGlyphId, fallbackAddedGlyph }
    ]);
}

export function buildLeanGlyphCatalog(fontJson: Record<string, unknown>): {
    entries: Record<string, GlyphCatalogEntry>;
    codepointIndex: Record<string, string[]>;
} {
    const entries: Record<string, GlyphCatalogEntry> = {};
    const codepointIndex: Record<string, string[]> = {};
    for (const glyph of listGlyphRecords(fontJson)) {
        const glyphId = ensureImmutableGlyphId(glyph);
        if (entries[glyphId]) {
            throw new Error(`Duplicate immutable glyph id: ${glyphId}`);
        }
        const entry = buildGlyphCatalogEntry(glyphId, glyph, 0);
        entries[glyphId] = entry;
        indexGlyphCodepoints(codepointIndex, glyphId, entry.codepoints);
    }
    const idByName = new Map<string, string>();
    for (const entry of Object.values(entries)) {
        if (entry.name && entry.deleted !== true) {
            idByName.set(entry.name, entry.glyphId);
        }
    }
    for (const glyph of listGlyphRecords(fontJson)) {
        const glyphId = ensureImmutableGlyphId(glyph);
        const entry = entries[glyphId];
        if (!entry || entry.deleted === true) {
            continue;
        }
        const componentIds = componentIdsForGlyph(glyph, idByName);
        if (componentIds) {
            entry.componentIds = componentIds;
        }
    }
    return { entries, codepointIndex };
}

/** Read lean catalog/cmap from core-root maps. */
export function catalogFromCoreJson(
    coreJson: Record<string, unknown>
): CloudOwnedFontData | null {
    const topCatalog = catalogEntriesFromUnknown(
        snapshotRustDocProxy(coreJson[CORE_GLYPH_CATALOG_KEY])
    );
    if (topCatalog) {
        const topIndex = codepointIndexFromUnknown(
            snapshotRustDocProxy(coreJson[CORE_CODEPOINT_INDEX_KEY])
        );
        return {
            glyphCatalog: topCatalog,
            codepointIndex: topIndex
        };
    }
    const formatSpecific = asRecord(
        snapshotRustDocProxy(coreJson.format_specific)
    );
    const nestedOwned = asRecord(formatSpecific?.[CLOUD_PLUGIN_OWNED_KEY]);
    const nestedCatalog = catalogEntriesFromUnknown(nestedOwned?.glyphCatalog);
    if (!nestedCatalog) {
        return null;
    }
    return {
        glyphCatalog: nestedCatalog,
        codepointIndex: codepointIndexFromUnknown(nestedOwned?.codepointIndex)
    };
}

/** Read only the live glyphCatalog entries (skipping codepointIndex). */
function catalogEntriesFromCoreJson(
    coreJson: Record<string, unknown>
): Record<string, GlyphCatalogEntry> | null {
    const topCatalog = catalogEntriesFromUnknown(
        snapshotRustDocProxy(coreJson[CORE_GLYPH_CATALOG_KEY])
    );
    if (topCatalog) {
        return topCatalog;
    }
    const formatSpecific = asRecord(
        snapshotRustDocProxy(coreJson.format_specific)
    );
    const nestedOwned = asRecord(formatSpecific?.[CLOUD_PLUGIN_OWNED_KEY]);
    return catalogEntriesFromUnknown(nestedOwned?.glyphCatalog);
}

export function stripOwnedFontData<T>(fontJson: T): T {
    const record = asRecord(fontJson as unknown);
    if (!record) {
        return fontJson;
    }
    const cloned: Record<string, unknown> = { ...record };
    delete cloned[CORE_GLYPH_CATALOG_KEY];
    delete cloned[CORE_CODEPOINT_INDEX_KEY];
    const formatSpecific = asRecord(record.format_specific);
    if (formatSpecific && CLOUD_PLUGIN_OWNED_KEY in formatSpecific) {
        const nextFormatSpecific: Record<string, unknown> = {
            ...formatSpecific
        };
        delete nextFormatSpecific[CLOUD_PLUGIN_OWNED_KEY];
        if (Object.keys(nextFormatSpecific).length === 0) {
            delete cloned.format_specific;
        } else {
            cloned.format_specific = nextFormatSpecific;
        }
    }
    const stripGlyphId = (glyph: unknown): unknown => {
        const glyphRecord = asRecord(glyph);
        if (!glyphRecord || !('id' in glyphRecord)) {
            return glyph;
        }
        const nextGlyph: Record<string, unknown> = { ...glyphRecord };
        delete nextGlyph.id;
        return nextGlyph;
    };
    if (Array.isArray(record.glyphs)) {
        cloned.glyphs = record.glyphs.map(stripGlyphId);
    } else if (record.glyphs && typeof record.glyphs === 'object') {
        const nextGlyphs: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(
            record.glyphs as Record<string, unknown>
        )) {
            nextGlyphs[key] = stripGlyphId(value);
        }
        cloned.glyphs = nextGlyphs;
    }
    return cloned as T;
}

export function catalogNeedsUpdate(path: CatalogChangePath): boolean {
    if (path[0] !== 'glyphs') {
        return path[0] === 'glyphOrder';
    }
    if (path.length <= 2) {
        return true;
    }
    const field = path[2];
    if (
        field === 'name' ||
        field === 'codepoints' ||
        field === 'production_name' ||
        field === 'exported' ||
        field === 'id'
    ) {
        return true;
    }
    return isComponentReferencePath(path);
}

function isComponentReferencePath(path: CatalogChangePath): boolean {
    const changedField = String(path[path.length - 1] ?? '');
    if (changedField === 'reference') {
        return true;
    }
    const shapesAt = path.lastIndexOf('shapes');
    return (
        shapesAt >= 0 &&
        path.length === shapesAt + 2 &&
        /^\d+$/.test(String(path[shapesAt + 1] ?? ''))
    );
}

export function tombstoneCatalogEntry(
    entry: GlyphCatalogEntry
): GlyphCatalogEntry {
    return {
        glyphId: entry.glyphId,
        name: entry.name,
        codepoints: [],
        productionName: entry.productionName,
        latestGlyphRevision: entry.latestGlyphRevision,
        exported: false,
        deleted: true,
        generation: entry.deleted
            ? entry.generation || 0
            : (entry.generation || 0) + 1
    };
}

export function liveCatalogGlyphIds(
    catalog: Record<string, GlyphCatalogEntry>
): string[] {
    return Object.values(catalog)
        .filter((entry) => entry.glyphId && entry.deleted !== true)
        .map((entry) => entry.glyphId);
}

export type OverviewGlyphRecord = {
    id: string;
    name: string;
    glyphId?: string;
    codepoints: number[];
    hydrated: boolean;
};

/**
 * All-Glyphs membership for overview tiles. Catalog + glyphOrder is the
 * universe; Font.glyphs only marks which bodies are resident.
 */
/** Map live catalog glyph names to assigned Unicode codepoints. */
export function catalogCodepointsByGlyphName(
    fontJson?: Record<string, unknown> | null
): Map<string, number[]> {
    const map = new Map<string, number[]>();
    const owned = fontJson ? catalogFromCoreJson(fontJson) : null;
    if (!owned) {
        return map;
    }
    for (const entry of Object.values(owned.glyphCatalog)) {
        if (entry.deleted === true || !entry.name) {
            continue;
        }
        if (Array.isArray(entry.codepoints) && entry.codepoints.length) {
            map.set(entry.name, entry.codepoints);
        }
    }
    return map;
}

export function listOverviewGlyphRecords(options: {
    fontJson?: Record<string, unknown> | null;
    hydratedGlyphs?: readonly {
        name?: string;
        codepoints?: readonly number[];
    }[];
    hydratedGlyphNames?: readonly string[];
}): OverviewGlyphRecord[] {
    const hydratedGlyphs = options.hydratedGlyphs || [];
    const hydratedByName = new Map<
        string,
        { name?: string; codepoints?: readonly number[] }
    >();
    const hydratedNameSet = new Set<string>();
    for (const glyph of hydratedGlyphs) {
        const name = typeof glyph?.name === 'string' ? glyph.name : '';
        if (!name) {
            continue;
        }
        hydratedByName.set(name, glyph);
        hydratedNameSet.add(name);
    }
    if (options.hydratedGlyphNames) {
        for (const name of options.hydratedGlyphNames) {
            if (typeof name === 'string' && name) {
                hydratedNameSet.add(name);
            }
        }
    }
    const glyphCatalog = options.fontJson
        ? catalogEntriesFromCoreJson(options.fontJson)
        : null;
    if (!glyphCatalog) {
        if (hydratedByName.size > 0) {
            return [...hydratedByName.entries()].map(([name, glyph]) => ({
                id: name,
                name,
                codepoints: Array.isArray(glyph.codepoints)
                    ? Array.from(glyph.codepoints)
                    : [],
                hydrated: true
            }));
        }
        return [...hydratedNameSet].map((name) => ({
            id: name,
            name,
            codepoints: [],
            hydrated: true
        }));
    }

    const liveEntries = Object.values(glyphCatalog).filter(
        (entry) => entry.glyphId && entry.deleted !== true && entry.name
    );
    const byName = new Map(liveEntries.map((entry) => [entry.name, entry]));
    const rawOrder = snapshotRustDocProxy(options.fontJson?.glyphOrder);
    const order = Array.isArray(rawOrder) ? rawOrder.map(String) : [];
    const seen = new Set<string>();
    const records: OverviewGlyphRecord[] = [];
    const pushEntry = (entry: GlyphCatalogEntry) => {
        if (seen.has(entry.name)) {
            return;
        }
        seen.add(entry.name);
        records.push({
            id: entry.name,
            name: entry.name,
            glyphId: entry.glyphId,
            codepoints: Array.isArray(entry.codepoints) ? entry.codepoints : [],
            hydrated: hydratedNameSet.has(entry.name)
        });
    };
    for (const name of order) {
        const entry = byName.get(name);
        if (entry) {
            pushEntry(entry);
        }
    }
    for (const entry of liveEntries) {
        pushEntry(entry);
    }
    for (const name of hydratedNameSet) {
        if (seen.has(name)) {
            continue;
        }
        seen.add(name);
        const glyph = hydratedByName.get(name);
        records.push({
            id: name,
            name,
            codepoints: Array.isArray(glyph?.codepoints)
                ? Array.from(glyph.codepoints)
                : [],
            hydrated: true
        });
    }
    return records;
}

export function isCatalogTombstone(
    catalog: Record<string, GlyphCatalogEntry> | undefined,
    glyphId: string
): boolean {
    return catalog?.[glyphId]?.deleted === true;
}

export function incompleteCloudSeedReason(
    fontJson: Record<string, unknown>
): string | null {
    const owned = catalogFromCoreJson(fontJson);
    if (!owned) {
        return 'Cloud seed blocked: glyph catalog is missing.';
    }
    const liveIds = liveCatalogGlyphIds(owned.glyphCatalog);
    const liveIdSet = new Set(liveIds);
    const loadedIds = new Set(
        listGlyphRecords(fontJson)
            .map((glyph) => ensureImmutableGlyphId(glyph))
            .filter(Boolean)
    );
    const missingBodies = liveIds.filter((glyphId) => !loadedIds.has(glyphId));
    if (missingBodies.length) {
        return `Cloud seed blocked: ${missingBodies.length} catalog glyph(s) are not loaded.`;
    }
    const extraBodies = [...loadedIds].filter(
        (glyphId) =>
            !liveIdSet.has(glyphId) &&
            owned.glyphCatalog[glyphId]?.deleted !== true
    );
    if (extraBodies.length) {
        return 'Cloud seed blocked: glyph bodies exist outside the live catalog.';
    }
    return null;
}
