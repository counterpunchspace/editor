/**
 * Shared helpers extracted from cloud-plugin.ts
 * (open pipeline, save-as, and live orchestration support).
 */
import { assertEncodableDocumentSet } from '../../cloud-document-encode-gate';
import {
    abortSignalWithTimeout,
    decodeBase64UrlJson,
    extractRoleFromRoomToken,
    type CloudAssetRole
} from '../../cloud-adapter-support';
import { getCloudRequestHeaders } from '../../cloud-website-api';
import type { PatchSyncEngine } from '../../patch-sync-engine';
import {
    getPathSegments,
    historyReplayValue,
    unpackReplayValue,
    type ChangeLogEntry
} from '../../change-log';
import {
    catalogFromCoreJson,
    catalogNeedsUpdate,
    liveCatalogGlyphIds,
    listGlyphRecords
} from '../cloud-glyph-catalog';
import { catalogEntriesForDepsParse, depsNeedUpdate } from '../cloud-font-deps';
import {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphIdFromDocumentId,
    type EncodedShard
} from '../cloud-document-set';
import { layoutDocumentKind } from '../cloud-room-layout';
import {
    MAX_SHARD_BYTES,
    type ShardSizeGate,
    type ShardSizeReport
} from '../cloud-shard-limits';
import {
    getRustDocBackend,
    getRustDocHandle,
    isRustDocReady
} from '../../rust-doc-store';

export { decodeBase64UrlJson, extractRoleFromRoomToken, type CloudAssetRole };

export type CloudAssetSizeWarningState = {
    visible: boolean;
    title: string;
    label: string;
    icon: string;
    tone: 'warning' | 'error';
};

export type CloudSaveSizeWarningState = CloudAssetSizeWarningState & {
    canSave: boolean;
};

/**
 * The change a committed entry made to the font. An undo packet carries the
 * undone history item's own entries, which keep the forward edit's op and
 * values: undoing a glyph add removes the glyph, undoing a delete brings it
 * back, and undoing a rename restores the old name. Readers that act on what
 * changed (the catalog) read the entry as it was applied. Redo replays the
 * forward edit, so it is read as it is.
 */
export function committedEntryAsApplied<T extends ChangeLogEntry>(entry: T): T {
    if (entry.historyAction !== 'undo') {
        return entry;
    }
    const op =
        entry.op === 'add'
            ? 'remove'
            : entry.op === 'remove'
              ? 'add'
              : entry.op;
    return {
        ...entry,
        op,
        oldValue: historyReplayValue(entry, 'redo'),
        newValue: historyReplayValue(entry, 'undo'),
        replayOldValue: entry.replayNewValue,
        replayNewValue: entry.replayOldValue
    };
}

export function deletedGlyphIdsFromCommittedEntries(
    entries: Array<{ op?: string; path?: string | Array<string | number> }>,
    fontJson: Record<string, unknown>,
    documentId?: string,
    preParsedPaths?: ReadonlyArray<Array<string | number>>
): string[] {
    const removedNames: string[] = [];
    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry.op !== 'remove') {
            continue;
        }
        const path = preParsedPaths
            ? preParsedPaths[index]
            : pathFromCommittedEntry(entry);
        if (path[0] !== 'glyphs' || path.length !== 2 || !path[1]) {
            continue;
        }
        removedNames.push(String(path[1]));
    }
    if (!removedNames.length) {
        return [];
    }
    const owned = catalogFromCoreJson(fontJson);
    const catalogIdByName = new Map<string, string>();
    for (const item of Object.values(owned?.glyphCatalog || {})) {
        if (
            item.name &&
            item.deleted !== true &&
            item.glyphId &&
            !catalogIdByName.has(item.name)
        ) {
            catalogIdByName.set(item.name, item.glyphId);
        }
    }
    let bodyIdByName: Map<string, string> | null = null;
    const ids = new Set<string>();
    const contextGlyphId = documentId
        ? glyphIdFromDocumentId(documentId)
        : null;
    for (const name of removedNames) {
        let glyphId = catalogIdByName.get(name) || '';
        if (!glyphId) {
            if (!bodyIdByName) {
                bodyIdByName = new Map<string, string>();
                for (const glyph of listGlyphRecords(fontJson)) {
                    const glyphName = String(glyph.name || '');
                    const id = String(glyph.id || '');
                    if (glyphName && id && !bodyIdByName.has(glyphName)) {
                        bodyIdByName.set(glyphName, id);
                    }
                }
            }
            glyphId = bodyIdByName.get(name) || '';
        }
        const resolved = glyphId || contextGlyphId || name;
        if (resolved) {
            ids.add(resolved);
        }
    }
    return [...ids];
}

export function catalogGlyphNameFromCommittedEntry(
    entry: {
        path?: string | Array<string | number>;
        newValue?: unknown;
        replayNewValue?: unknown;
        glyphRenames?: ReadonlyArray<{ oldName: string; newName: string }>;
    },
    preParsedPath?: Array<string | number>
): string | null {
    const path = preParsedPath ?? pathFromCommittedEntry(entry);
    if (
        !catalogNeedsUpdate(path) ||
        path[0] !== 'glyphs' ||
        path[1] === undefined ||
        path[1] === null ||
        path[1] === ''
    ) {
        return null;
    }
    // A rename commits glyphs.<oldName>.name after the model already uses
    // the new name. The catalog patch has to look the glyph up by that name.
    // Relayed linked-window envelopes strip `newValue` and carry the target
    // name in `replayNewValue` and/or `glyphRenames`.
    if (path.length >= 3 && path[2] === 'name') {
        if (typeof entry.newValue === 'string' && entry.newValue) {
            return entry.newValue;
        }
        if (typeof entry.replayNewValue === 'string' && entry.replayNewValue) {
            return entry.replayNewValue;
        }
        const oldName = String(path[1]);
        const renamed = entry.glyphRenames?.find(
            (pair) => pair.oldName === oldName && Boolean(pair.newName)
        );
        if (renamed) {
            return renamed.newName;
        }
    }
    return String(path[1]);
}

type DepsCommittedEntryLike = {
    path?: string | Array<string | number>;
    oldValue?: unknown;
    newValue?: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
    glyphRenames?: Array<{ oldName?: string; newName?: string }>;
    semanticChangeLogEntries?: DepsCommittedEntryLike[];
};

function drawingSnapshotComponentRefSet(
    snapshot: Record<string, unknown>
): Set<string> {
    const refs = new Set<string>();
    const shapes = snapshot.shapes;
    if (!Array.isArray(shapes)) return refs;
    for (const shape of shapes) {
        if (!shape || typeof shape !== 'object' || Array.isArray(shape))
            continue;
        const rec = shape as Record<string, unknown>;
        if (typeof rec.reference === 'string') {
            refs.add(rec.reference);
            continue;
        }
        const comp = rec.Component as Record<string, unknown> | undefined;
        if (typeof comp?.reference === 'string') refs.add(comp.reference);
    }
    return refs;
}

function drawingSnapshotMetricsKeysSignature(
    snapshot: Record<string, unknown>
): string {
    const fs = snapshot.format_specific;
    if (!fs || typeof fs !== 'object' || Array.isArray(fs)) return '';
    const record = fs as Record<string, unknown>;
    const pairs: string[] = [];
    for (const key of Object.keys(record).sort()) {
        if (!key.includes('MetricsKey') && !key.includes('metricsKey'))
            continue;
        const val = record[key];
        if (val !== undefined && val !== null)
            pairs.push(`${key}=${String(val)}`);
    }
    return pairs.join('\0');
}

function drawingSnapshotChangesDeps(entry: DepsCommittedEntryLike): boolean {
    const oldVal = unpackReplayValue(entry.replayOldValue ?? entry.oldValue);
    const newVal = unpackReplayValue(entry.replayNewValue ?? entry.newValue);
    if (
        !oldVal ||
        typeof oldVal !== 'object' ||
        Array.isArray(oldVal) ||
        !newVal ||
        typeof newVal !== 'object' ||
        Array.isArray(newVal)
    ) {
        // Wire-stripped or drawing add/remove: conservatively rewrite deps.
        return true;
    }
    const oldRec = oldVal as Record<string, unknown>;
    const newRec = newVal as Record<string, unknown>;
    const oldRefs = drawingSnapshotComponentRefSet(oldRec);
    const newRefs = drawingSnapshotComponentRefSet(newRec);
    if (oldRefs.size !== newRefs.size) return true;
    for (const ref of oldRefs) {
        if (!newRefs.has(ref)) return true;
    }
    return (
        drawingSnapshotMetricsKeysSignature(oldRec) !==
        drawingSnapshotMetricsKeysSignature(newRec)
    );
}

/**
 * Glyph names whose font-deps row should be rewritten for this commit.
 * A rename records the reference edit under the old name and the new name
 * on `glyphRenames` in the same glyph packet. Deps are keyed by the name
 * the model already uses.
 */
export function depsGlyphNamesFromCommittedEntries(
    entries: DepsCommittedEntryLike[],
    preParsedPaths?: ReadonlyArray<Array<string | number>>
): string[] {
    const renamedTo = new Map<string, string>();
    const flatItems: Array<{
        entry: DepsCommittedEntryLike;
        path: Array<string | number>;
    }> = [];
    const collectRenames = (entry: DepsCommittedEntryLike): void => {
        for (const rename of entry.glyphRenames || []) {
            if (
                rename.oldName &&
                rename.newName &&
                rename.oldName !== rename.newName
            ) {
                renamedTo.set(rename.oldName, rename.newName);
            }
        }
    };
    const pushEntry = (
        entry: DepsCommittedEntryLike,
        preParsed?: Array<string | number>
    ): void => {
        collectRenames(entry);
        if (entry.semanticChangeLogEntries?.length) {
            for (const sub of entry.semanticChangeLogEntries) pushEntry(sub);
            return;
        }
        flatItems.push({
            entry,
            path: preParsed ?? pathFromCommittedEntry(entry)
        });
    };
    for (let index = 0; index < entries.length; index += 1) {
        pushEntry(entries[index], preParsedPaths?.[index]);
    }
    const names = new Set<string>();
    for (const { entry, path } of flatItems) {
        if (!depsNeedUpdate(path) || path[0] !== 'glyphs' || !path[1]) continue;
        // PM-263: For 4-segment `glyphs.<name>.layers.<id>` snapshots, only
        // rewrite `font-deps` when component references or metrics-key
        // `format_specific` actually changed.
        if (
            path.length === 4 &&
            path[2] === 'layers' &&
            !drawingSnapshotChangesDeps(entry)
        ) {
            continue;
        }
        const name = String(path[1]);
        names.add(renamedTo.get(name) || name);
    }
    return [...names];
}

export function pathFromCommittedEntry(entry: {
    path?: string | Array<string | number>;
}): Array<string | number> {
    const rawPath = entry.path;
    if (Array.isArray(rawPath)) {
        return rawPath;
    }
    if (typeof rawPath === 'string') {
        return getPathSegments(rawPath);
    }
    return [];
}

const RESIDENT_CLOSURE_CORE_ROOTS = new Set([
    'features',
    'glyphs',
    'glyphOrder',
    'glyphCatalog'
]);

/** Remote edges, feature text, or a new catalog glyph can enlarge the resident closure. */
export function committedChangeAffectsResidentClosure(
    entries: Array<{ path?: string | Array<string | number> }>,
    documentId?: string
): boolean {
    if (documentId === FONT_DEPS_DOCUMENT_ID) {
        return true;
    }
    if (documentId) {
        const kind = layoutDocumentKind(documentId);
        if (kind === 'features' || kind === 'catalog') {
            return true;
        }
        if (documentId !== FONT_CORE_DOCUMENT_ID) {
            return false;
        }
    }
    return entries.some((entry) =>
        RESIDENT_CLOSURE_CORE_ROOTS.has(
            String(pathFromCommittedEntry(entry)[0] ?? '')
        )
    );
}

export function fetchCloudWebsite(
    websiteBaseUrl: string,
    path: string,
    options?: {
        method?: string;
        body?: unknown;
        cache?: RequestCache;
        signal?: AbortSignal;
        timeoutMs?: number;
    }
): Promise<Response> {
    const hasBody = options?.body !== undefined;
    return fetch(`${websiteBaseUrl}${path}`, {
        ...(options?.method ? { method: options.method } : {}),
        ...(options?.cache ? { cache: options.cache } : {}),
        credentials: 'include',
        headers: getCloudRequestHeaders(
            hasBody ? { 'Content-Type': 'application/json' } : undefined
        ),
        ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
        signal: abortSignalWithTimeout(
            options?.signal,
            options?.timeoutMs ?? 15_000
        )
    });
}

export async function fetchCloudWebsiteJson<T = Record<string, unknown>>(
    websiteBaseUrl: string,
    path: string,
    options?: {
        method?: string;
        body?: unknown;
        cache?: RequestCache;
        signal?: AbortSignal;
        timeoutMs?: number;
        defaultError?: string;
        rawErrorPrefix?: string;
    }
): Promise<T> {
    const resp = await fetchCloudWebsite(websiteBaseUrl, path, options);
    if (options?.rawErrorPrefix) {
        if (!resp.ok) {
            const body = await resp.text().catch(() => '');
            throw new Error(
                `${options.rawErrorPrefix}: ${resp.status} ${body}`
            );
        }
        return (await resp.json()) as T;
    }
    const data = (await resp.json().catch(() => ({}))) as T & {
        error?: string;
    };
    if (!resp.ok) {
        throw new Error(
            data.error ||
                options?.defaultError ||
                `Request failed (${resp.status})`
        );
    }
    return data;
}

export async function createPendingCloudAsset(options: {
    websiteBaseUrl: string;
    name: string;
    estimatedSeedBytes: number;
    estimatedGlyphCount: number;
}): Promise<CloudAsset> {
    const resp = await fetchCloudWebsite(
        options.websiteBaseUrl,
        '/api/cloud/assets',
        {
            method: 'POST',
            body: {
                name: options.name,
                estimatedSeedBytes: options.estimatedSeedBytes,
                estimatedGlyphCount: options.estimatedGlyphCount
            }
        }
    );

    if (!resp.ok) {
        const err = await resp.text().catch(() => '');
        if (resp.status === 429) {
            throw new Error(
                'Cloud save blocked: too many cloud fonts were created in a short time. Try again in a few minutes.'
            );
        }
        throw new Error(`Failed to create cloud asset: ${resp.status} ${err}`);
    }

    const data = (await resp.json()) as {
        asset: CloudAsset;
        roomToken?: string;
        roomUrl?: string;
        seedGrant?: unknown;
    };
    const asset = data.asset;
    const inlineRoomToken =
        typeof data.roomToken === 'string' && data.roomToken
            ? data.roomToken
            : typeof asset?.roomToken === 'string' && asset.roomToken
              ? asset.roomToken
              : undefined;
    const inlineRoomUrl =
        typeof data.roomUrl === 'string' && data.roomUrl
            ? data.roomUrl
            : typeof asset?.roomUrl === 'string' && asset.roomUrl
              ? asset.roomUrl
              : undefined;
    const inlineSeedGrant =
        data.seedGrant &&
        typeof data.seedGrant === 'object' &&
        !Array.isArray(data.seedGrant)
            ? data.seedGrant
            : asset?.seedGrant &&
                typeof asset.seedGrant === 'object' &&
                !Array.isArray(asset.seedGrant)
              ? asset.seedGrant
              : undefined;
    if ((inlineRoomToken && inlineRoomUrl) || inlineSeedGrant) {
        return {
            ...asset,
            ...(inlineRoomToken && inlineRoomUrl
                ? { roomToken: inlineRoomToken, roomUrl: inlineRoomUrl }
                : {}),
            ...(inlineSeedGrant ? { seedGrant: inlineSeedGrant } : {})
        };
    }
    return asset;
}

export function isUsableInlineSeedGrant(
    grant: unknown,
    options: { assetId?: string; glyphCount: number; now?: number }
): grant is Record<string, unknown> {
    if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
        return false;
    }
    const record = grant as Record<string, unknown>;
    if (
        options.assetId &&
        typeof record.assetId === 'string' &&
        record.assetId !== options.assetId
    ) {
        return false;
    }
    const expiresAt =
        typeof record.expiresAt === 'number'
            ? record.expiresAt
            : typeof record.exp === 'number'
              ? record.exp
              : null;
    const now = options.now ?? Date.now();
    if (
        expiresAt !== null &&
        (!Number.isFinite(expiresAt) || expiresAt <= now + 5_000)
    ) {
        return false;
    }
    if (
        typeof record.glyphCount === 'number' &&
        Number.isFinite(record.glyphCount) &&
        record.glyphCount < options.glyphCount
    ) {
        return false;
    }
    return true;
}

export interface CloudPendingAssetHost {
    _websiteBaseUrl: string;
    _eligibility: unknown;
    _ensureCloudUser(options: { allowSignInPrompt: boolean }): Promise<unknown>;
    _ensureCloudSizePolicy?(): Promise<unknown>;
    prepareToSeed(): Promise<void>;
    _consumePreparedSeed?(): CloudPreparedSeedShards | null;
}

export async function prepareAndCreatePendingCloudAsset(
    host: CloudPendingAssetHost,
    name: string,
    beforeCreate?: (seed: CloudSaveSeedCapture) => Promise<void> | void
): Promise<{ asset: CloudAsset; seed: CloudSaveSeedCapture }> {
    const needsLocalSparseHydrate = Boolean(
        typeof window !== 'undefined' &&
        (window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.())
    );
    // Overlap local sparse glyph hydration with cloud auth verification so
    // auth network RTT doesn't serialize ahead of local WASM hydration.
    // Defer hydration errors until auth succeeds so unauthenticated callers
    // still fail closed with 'Authentication required'.
    const localHydratePromise = needsLocalSparseHydrate
        ? Promise.resolve()
              .then(() => window.fontManager?.hydrateAllLocalGlyphs?.())
              .then(
                  () => ({ ok: true as const }),
                  (error) => ({ ok: false as const, error })
              )
        : null;
    const userPromise = host._ensureCloudUser({ allowSignInPrompt: true });
    // Overlap size-policy fetch with local hydration and seed preparation once
    // auth resolves (never before auth, to avoid double prompts or unauth calls).
    const sizePolicyPrefetch =
        typeof host._ensureCloudSizePolicy === 'function'
            ? userPromise.then((u) =>
                  u ? host._ensureCloudSizePolicy!().catch(() => null) : null
              )
            : null;
    const [user, localHydrateResult] = await Promise.all([
        userPromise,
        localHydratePromise
    ]);
    if (!user) {
        throw new Error('Authentication required');
    }
    if (localHydrateResult && !localHydrateResult.ok) {
        throw localHydrateResult.error;
    }
    void sizePolicyPrefetch;
    await host.prepareToSeed();
    const preEncoded = host._consumePreparedSeed?.() ?? null;
    const seed = await captureCloudSaveSeedState(undefined, preEncoded);
    await beforeCreate?.(seed);
    const asset = await createPendingCloudAsset({
        websiteBaseUrl: host._websiteBaseUrl,
        name,
        estimatedSeedBytes: seed.byteLength,
        estimatedGlyphCount: seed.glyphCount
    });
    // The account now owns one more font.
    host._eligibility = null;
    return { asset, seed };
}

export function normalizeCloudComponentTransform(
    transform: unknown
): Record<string, unknown> {
    if (
        !transform ||
        typeof transform !== 'object' ||
        Array.isArray(transform)
    ) {
        return {
            translation: [0, 0],
            rotation: 0,
            scale: [1, 1],
            skew: [0, 0],
            order: 'RestOfTheWorld'
        };
    }

    const record = transform as Record<string, unknown>;
    const translation = Array.isArray(record.translation)
        ? [
              Number(record.translation[0]) || 0,
              Number(record.translation[1]) || 0
          ]
        : [0, 0];
    const scale = Array.isArray(record.scale)
        ? [Number(record.scale[0]) || 1, Number(record.scale[1]) || 1]
        : [1, 1];
    const rawSkew = Array.isArray(record.skew)
        ? record.skew
        : [record.skew ?? 0, 0];

    return {
        translation,
        rotation: Number(record.rotation) || 0,
        scale,
        skew: [Number(rawSkew[0]) || 0, Number(rawSkew[1]) || 0],
        order:
            record.order === 'Glyphs' || record.order === 'RestOfTheWorld'
                ? record.order
                : 'RestOfTheWorld'
    };
}

export function formatCloudDebugTimestamp(timestamp: number): string {
    return new Date(timestamp).toISOString();
}

export function formatCloudByteCount(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }
    if (bytes >= 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    }
    if (bytes >= 1024) {
        return `${(bytes / 1024).toFixed(1)} KiB`;
    }
    return `${Math.round(bytes)} B`;
}

export function describeCloudStoredPiece(
    documentId: string,
    glyphName?: string | null
): string {
    if (documentId === FONT_CORE_DOCUMENT_ID) {
        return 'The shared font (core)';
    }
    if (documentId === FONT_DEPS_DOCUMENT_ID) {
        return 'Shared dependencies';
    }
    if (documentId.startsWith('glyph:')) {
        const name =
            typeof glyphName === 'string' && glyphName.trim()
                ? glyphName.trim()
                : null;
        return name ? `The glyph “${name}”` : 'A glyph';
    }
    return 'Part of this font';
}

export function worstCloudPieceSizeReport(
    gate: ShardSizeGate
): ShardSizeReport | null {
    const pickLargest = (reports: ShardSizeReport[]): ShardSizeReport | null =>
        [...reports].sort((a, b) => b.byteLength - a.byteLength)[0] ?? null;
    return pickLargest(gate.blocking) ?? pickLargest(gate.warnings);
}

export function cloudPieceSizeWarningState(
    report: ShardSizeReport,
    options: {
        kind: 'status' | 'save';
        glyphName?: string | null;
    }
): CloudSaveSizeWarningState {
    const piece = describeCloudStoredPiece(
        report.documentId,
        options.glyphName
    );
    const size = formatCloudByteCount(report.byteLength);
    const cap = formatCloudByteCount(MAX_SHARD_BYTES);
    if (report.status === 'blocked') {
        const prefix =
            options.kind === 'save' ? 'Cloud save blocked' : 'Cloud status';
        return {
            visible: true,
            title: `${prefix}: ${piece} exceeds the 5\u202fMiB limit (${size} of ${cap}). Save As and edits for that piece are refused.`,
            label: 'Too large',
            icon: 'cloud_alert',
            tone: 'error',
            canSave: false
        };
    }
    const prefix =
        options.kind === 'save' ? 'Cloud save warning' : 'Cloud status';
    return {
        visible: true,
        title: `${prefix}: ${piece} is near the 5\u202fMiB limit (${size} of ${cap}). Save As or an edit that would go over is refused.`,
        label: 'Near limit',
        icon: 'warning',
        tone: 'warning',
        canSave: true
    };
}

export function glyphNameForCloudDocument(
    fontJson: Record<string, unknown> | null | undefined,
    documentId: string
): string | null {
    const glyphId = glyphIdFromDocumentId(documentId);
    if (!glyphId || !fontJson) {
        return null;
    }
    const match = listGlyphRecords(fontJson).find(
        (glyph) => glyph.id === glyphId || glyph.name === glyphId
    );
    return typeof match?.name === 'string' ? match.name : null;
}

export type CloudLiveShardStats = {
    fontCoreBytes: number;
    fontDepsBytes: number;
    largestGlyphBytes: number;
    largestGlyphName: string | null;
    activeWebSocketCount: number;
};

export const EMPTY_CLOUD_LIVE_SHARD_STATS: CloudLiveShardStats = {
    fontCoreBytes: 0,
    fontDepsBytes: 0,
    largestGlyphBytes: 0,
    largestGlyphName: null,
    activeWebSocketCount: 0
};

export function escapeCloudTooltipText(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function formatCloudStatusTooltipHtml(
    statusTitle: string,
    stats: CloudLiveShardStats = EMPTY_CLOUD_LIVE_SHARD_STATS
): string {
    const largestLabel = stats.largestGlyphName
        ? `${formatCloudByteCount(stats.largestGlyphBytes)} (${stats.largestGlyphName})`
        : formatCloudByteCount(stats.largestGlyphBytes);
    return `<div class="info-popup-content cloud-status-tooltip"><p class="cloud-status-tooltip-sentence">${escapeCloudTooltipText(statusTitle)}</p><ul><li>font-core: ${escapeCloudTooltipText(formatCloudByteCount(stats.fontCoreBytes))}</li><li>font-deps: ${escapeCloudTooltipText(formatCloudByteCount(stats.fontDepsBytes))}</li><li>Largest glyph shard: ${escapeCloudTooltipText(largestLabel)}</li><li>Active WebSockets: ${Math.max(0, Math.floor(stats.activeWebSocketCount) || 0)}</li></ul></div>`;
}

function forEachCloudExportShape(
    fontJson: Record<string, unknown>,
    visitor: (shape: Record<string, unknown>) => void
): void {
    const glyphs = Array.isArray(fontJson.glyphs) ? fontJson.glyphs : [];
    for (const glyph of glyphs) {
        const glyphRecord =
            glyph && typeof glyph === 'object' && !Array.isArray(glyph)
                ? (glyph as Record<string, unknown>)
                : null;
        const drawings = Array.isArray(glyphRecord?.layers)
            ? (glyphRecord.layers as unknown[])
            : [];
        for (const drawing of drawings) {
            const shapes = Array.isArray(
                (drawing as { shapes?: unknown[] }).shapes
            )
                ? (drawing as { shapes: unknown[] }).shapes
                : [];
            for (const shape of shapes) {
                if (!shape || typeof shape !== 'object') {
                    continue;
                }
                visitor(shape as Record<string, unknown>);
            }
        }
    }
}

function isCanonicalNumericPair(actual: unknown, forbidZero = false): boolean {
    return (
        Array.isArray(actual) &&
        actual.length === 2 &&
        typeof actual[0] === 'number' &&
        typeof actual[1] === 'number' &&
        !Number.isNaN(actual[0]) &&
        !Number.isNaN(actual[1]) &&
        (!forbidZero || (actual[0] !== 0 && actual[1] !== 0))
    );
}

function isCanonicalComponentTransform(transform: unknown): boolean {
    if (
        !transform ||
        typeof transform !== 'object' ||
        Array.isArray(transform)
    ) {
        return false;
    }
    const candidate = transform as Record<string, unknown>;
    if (Object.keys(candidate).length !== 5) {
        return false;
    }
    return (
        (candidate.order === 'Glyphs' ||
            candidate.order === 'RestOfTheWorld') &&
        typeof candidate.rotation === 'number' &&
        !Number.isNaN(candidate.rotation) &&
        isCanonicalNumericPair(candidate.translation) &&
        isCanonicalNumericPair(candidate.scale, true) &&
        isCanonicalNumericPair(candidate.skew)
    );
}

export function validateCloudExportForFontOpen(
    fontJson: Record<string, unknown>,
    _operation: 'open' | 'save' = 'open'
) {
    const rustHandle = getRustDocHandle(fontJson);
    const rustBackend =
        rustHandle !== null && isRustDocReady()
            ? (getRustDocBackend() as {
                  doc_validate_cloud_export?: (handle: number) => void;
              })
            : null;
    if (
        rustHandle !== null &&
        typeof rustBackend?.doc_validate_cloud_export === 'function'
    ) {
        try {
            rustBackend.doc_validate_cloud_export(rustHandle);
            return;
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);
            throw new TypeError(message);
        }
    }

    forEachCloudExportShape(fontJson, (shapeRecord) => {
        if (
            'Path' in shapeRecord &&
            shapeRecord.Path &&
            typeof shapeRecord.Path === 'object' &&
            !Array.isArray(shapeRecord.Path)
        ) {
            throw new TypeError(
                'Wrapped Path shapes are not allowed in cloud-exported font data.'
            );
        } else if (
            'Component' in shapeRecord &&
            shapeRecord.Component &&
            typeof shapeRecord.Component === 'object' &&
            !Array.isArray(shapeRecord.Component)
        ) {
            throw new TypeError(
                'Wrapped Component shapes are not allowed in cloud-exported font data.'
            );
        }

        const pathShape = shapeRecord as {
            nodes?: unknown;
            closed?: boolean;
        };
        if (Array.isArray(pathShape.nodes)) {
            if (pathShape.closed === undefined) {
                throw new TypeError(
                    'Cloud-exported path shapes must carry an explicit closed flag.'
                );
            }
            return;
        }

        const componentShape = shapeRecord as {
            reference?: unknown;
            transform?: unknown;
        };
        if (typeof componentShape.reference === 'string') {
            if (!isCanonicalComponentTransform(componentShape.transform)) {
                throw new TypeError(
                    'Cloud-exported component shapes must carry canonical transform objects.'
                );
            }
        }
    });
}

export function glyphIdsFromCoreJson(
    coreJson: Record<string, unknown>
): string[] {
    const owned = catalogFromCoreJson(coreJson);
    if (!owned) {
        return [];
    }
    return liveCatalogGlyphIds(owned.glyphCatalog);
}

export function catalogEntriesFromCoreJson(
    coreJson: Record<string, unknown>
): Array<{ glyphId: string; name: string; componentIds?: string[] }> {
    return catalogEntriesForDepsParse(coreJson);
}

export function getCloudFontJsonFromBridge(
    bridge: Pick<PatchSyncEngine, 'getFontJsonSnapshot'>
): Record<string, unknown> | null {
    if (typeof bridge.getFontJsonSnapshot !== 'function') {
        return null;
    }
    const fontJson = bridge.getFontJsonSnapshot();
    if (!fontJson || Object.keys(fontJson).length === 0) {
        return null;
    }

    return fontJson;
}

export function assertCloudBridgeStateCanBeSaved(
    bridge: Pick<PatchSyncEngine, 'getFontJsonSnapshot'>
): void {
    const fontJson = getCloudFontJsonFromBridge(bridge);
    if (!fontJson) {
        throw new Error('No active font data to save to cloud');
    }
    validateCloudExportForFontOpen(fontJson, 'save');
}

const CLOUD_TRANSFER_TIMEOUT_FLOOR_MS = 5 * 60_000;
const CLOUD_TRANSFER_TIMEOUT_CHUNK_BYTES = 750_000;
const CLOUD_TRANSFER_TIMEOUT_PER_CHUNK_MS = 15_000;

export type CloudSaveSeedCapture = {
    bridge: PatchSyncEngine;
    fontJson: Record<string, unknown>;
    shards: EncodedShard[];
    glyphCount: number;
    byteLength: number;
    captureEncodeMs: number;
    changeVersion?: number;
    coreStateVector?: Uint8Array | null;
    deferredNormalization?: boolean;
    normalizedNonGlyphOnly?: boolean;
    postNormalizationChangeVersion?: number;
    postNormalizationCoreStateVector?: Uint8Array | null;
};

export function estimateCloudTransferTimeoutMs(
    approximateByteLength?: number | null
): number {
    if (
        typeof approximateByteLength !== 'number' ||
        !Number.isFinite(approximateByteLength) ||
        approximateByteLength <= 0
    ) {
        return CLOUD_TRANSFER_TIMEOUT_FLOOR_MS;
    }

    const estimatedChunkCount = Math.max(
        1,
        Math.ceil(approximateByteLength / CLOUD_TRANSFER_TIMEOUT_CHUNK_BYTES)
    );
    return Math.max(
        CLOUD_TRANSFER_TIMEOUT_FLOOR_MS,
        estimatedChunkCount * CLOUD_TRANSFER_TIMEOUT_PER_CHUNK_MS
    );
}

export function cloneEncodedShards(shards: EncodedShard[]): EncodedShard[] {
    return shards.map((shard) => ({
        documentId: shard.documentId,
        bytes: shard.bytes.slice()
    }));
}

export function encodedShardByteLength(shards: EncodedShard[]): number {
    return shards.reduce((sum, shard) => sum + shard.bytes.byteLength, 0);
}

export async function flushPendingCloudSaveMutations(): Promise<void> {
    const glyphCanvas = (
        window as Window & {
            glyphCanvas?: {
                flushLiveKerningPreview?: () => void;
                editorTabs?: {
                    flushToFont?: (options?: {
                        markDirty?: boolean;
                        force?: boolean;
                    }) => boolean;
                };
                outlineEditor?: {
                    flushPendingKeyboardPreviewCommit?: () => Promise<void>;
                };
            };
        }
    ).glyphCanvas;
    glyphCanvas?.flushLiveKerningPreview?.();
    glyphCanvas?.editorTabs?.flushToFont?.({ force: true });
    await glyphCanvas?.outlineEditor?.flushPendingKeyboardPreviewCommit?.();
}

export async function waitForCloudSaveBridge(
    timeoutMs = 15000
): Promise<PatchSyncEngine> {
    return await new Promise((resolve, reject) => {
        const startedAt = Date.now();

        const poll = () => {
            const bridge = window.patchSyncEngine;
            if (bridge) {
                resolve(bridge);
                return;
            }

            if (Date.now() - startedAt >= timeoutMs) {
                reject(new Error('Cloud bridge not ready for save'));
                return;
            }

            window.requestAnimationFrame(poll);
        };

        poll();
    });
}

export type CloudPreparedSeedShards = {
    bridge: PatchSyncEngine;
    shards: EncodedShard[];
    changeVersion: number | undefined;
    coreStateVector?: Uint8Array | null;
    deferredNormalization?: boolean;
    plainFontJson?: Record<string, unknown>;
    glyphCount?: number;
};

export function encodeCoreDocStateVector(
    bridge: PatchSyncEngine | null | undefined
): Uint8Array | null {
    const sv = bridge?.encodeDocumentStateVector?.(FONT_CORE_DOCUMENT_ID);
    return sv && sv.byteLength > 0 ? sv : null;
}

export function sameOptionalBytes(
    a: Uint8Array | null | undefined,
    b: Uint8Array | null | undefined
): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return uint8ArraysEqual(a, b);
}

export async function captureCloudSaveSeedState(
    preferredBridge?: PatchSyncEngine | null,
    preEncoded?: CloudPreparedSeedShards | null
): Promise<CloudSaveSeedCapture> {
    const captureStartedAt =
        typeof performance !== 'undefined' && performance.now
            ? performance.now()
            : Date.now();
    await flushPendingCloudSaveMutations();
    const liveBridge = window.patchSyncEngine;
    const bridge =
        preferredBridge && liveBridge === preferredBridge
            ? preferredBridge
            : liveBridge || (await waitForCloudSaveBridge());
    const snapshot = getCloudFontJsonFromBridge(bridge);
    if (!snapshot) {
        throw new Error('No active font data to save to cloud');
    }
    const currentChangeVersion = window.fontManager?.currentFont?.changeVersion;
    const currentCoreStateVector = encodeCoreDocStateVector(bridge);
    const canReusePreEncoded =
        !!preEncoded &&
        preEncoded.bridge === bridge &&
        preEncoded.shards.length > 0 &&
        (preEncoded.deferredNormalization === true ||
            (preEncoded.changeVersion === currentChangeVersion &&
                sameOptionalBytes(
                    preEncoded.coreStateVector,
                    currentCoreStateVector
                )));
    const fontJson =
        (canReusePreEncoded && preEncoded?.plainFontJson) || snapshot;
    if (!canReusePreEncoded) {
        validateCloudExportForFontOpen(fontJson, 'save');
    }
    const shards = canReusePreEncoded
        ? preEncoded.shards
        : typeof bridge.encodeDocumentSetForSeed === 'function'
          ? (bridge.encodeDocumentSetForSeed({ copyBytes: false }) ?? [])
          : cloneEncodedShards(bridge.encodeDocumentSet?.() ?? []);
    if (!shards.length) {
        throw new Error('No live document set to seed to cloud');
    }
    // The seed becomes the new rooms' whole state: never one with a hole.
    assertEncodableDocumentSet(shards);
    const captureEncodeMs =
        (typeof performance !== 'undefined' && performance.now
            ? performance.now()
            : Date.now()) - captureStartedAt;
    return {
        bridge,
        fontJson,
        shards,
        glyphCount:
            canReusePreEncoded && typeof preEncoded?.glyphCount === 'number'
                ? preEncoded.glyphCount
                : listGlyphRecords(fontJson).length,
        byteLength: encodedShardByteLength(shards),
        captureEncodeMs,
        ...(typeof currentChangeVersion === 'number'
            ? { changeVersion: currentChangeVersion }
            : {}),
        coreStateVector: currentCoreStateVector,
        ...(canReusePreEncoded && preEncoded?.deferredNormalization
            ? { deferredNormalization: true }
            : {})
    };
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a === b) {
        return true;
    }
    if (a.byteLength !== b.byteLength) {
        return false;
    }
    for (let index = 0; index < a.byteLength; index += 1) {
        if (a[index] !== b[index]) {
            return false;
        }
    }
    return true;
}

export function findChangedCloudSaveSeedShards(
    previousShards: ReadonlyArray<EncodedShard>,
    latestShards: ReadonlyArray<EncodedShard>
): EncodedShard[] {
    const previousById = new Map<string, Uint8Array>();
    for (const shard of previousShards) {
        previousById.set(shard.documentId, shard.bytes);
    }
    const changed: EncodedShard[] = [];
    for (const shard of latestShards) {
        const prevBytes = previousById.get(shard.documentId);
        if (!prevBytes || !uint8ArraysEqual(prevBytes, shard.bytes)) {
            changed.push(shard);
        }
    }
    return changed;
}

export async function recaptureCloudSaveSeedAfterDisconnect(
    capture: CloudSaveSeedCapture
): Promise<{ seed: CloudSaveSeedCapture; changedShards: EncodedShard[] }> {
    const liveBridge = window.patchSyncEngine;
    const bridge =
        liveBridge && liveBridge !== capture.bridge
            ? liveBridge
            : capture.bridge;
    const currentChangeVersion = window.fontManager?.currentFont?.changeVersion;
    const currentCoreStateVector = encodeCoreDocStateVector(bridge);
    if (
        bridge === capture.bridge &&
        !capture.deferredNormalization &&
        typeof capture.changeVersion === 'number' &&
        currentChangeVersion === capture.changeVersion &&
        sameOptionalBytes(capture.coreStateVector, currentCoreStateVector)
    ) {
        return { seed: capture, changedShards: [] };
    }
    // When deferred normalization ran on an otherwise untouched bridge (no
    // edits during Pass 1) and no edits landed after normalization, only
    // non-glyph shards (`font-core`, `font-deps`, layout docs) could possibly
    // have changed — avoid re-encoding 1,000+ untouched glyph shards.
    if (
        bridge === capture.bridge &&
        capture.normalizedNonGlyphOnly === true &&
        typeof capture.postNormalizationChangeVersion === 'number' &&
        currentChangeVersion === capture.postNormalizationChangeVersion &&
        sameOptionalBytes(
            capture.postNormalizationCoreStateVector,
            currentCoreStateVector
        ) &&
        typeof bridge.encodeNonGlyphShardsForSeed === 'function'
    ) {
        const latestNonGlyphShards =
            bridge.encodeNonGlyphShardsForSeed({ copyBytes: false }) ?? [];
        if (latestNonGlyphShards.length > 0) {
            const latestNonGlyphIds = new Set(
                latestNonGlyphShards.map((shard) => shard.documentId)
            );
            const previousNonGlyphCount = capture.shards.reduce(
                (count, shard) =>
                    glyphIdFromDocumentId(shard.documentId) === null
                        ? count + 1
                        : count,
                0
            );
            const allPreviousNonGlyphPresent = capture.shards.every(
                (shard) =>
                    glyphIdFromDocumentId(shard.documentId) !== null ||
                    latestNonGlyphIds.has(shard.documentId)
            );
            if (
                allPreviousNonGlyphPresent &&
                previousNonGlyphCount <= latestNonGlyphShards.length
            ) {
                const changedNonGlyphShards = findChangedCloudSaveSeedShards(
                    capture.shards,
                    latestNonGlyphShards
                );
                if (
                    changedNonGlyphShards.length === 0 &&
                    latestNonGlyphShards.length === previousNonGlyphCount
                ) {
                    return { seed: capture, changedShards: [] };
                }
                const mergedShards: EncodedShard[] = [
                    ...latestNonGlyphShards,
                    ...capture.shards.filter(
                        (shard) =>
                            glyphIdFromDocumentId(shard.documentId) !== null
                    )
                ];
                assertEncodableDocumentSet(mergedShards);
                const snapshot = getCloudFontJsonFromBridge(bridge);
                const fontJson = snapshot ?? capture.fontJson;
                return {
                    seed: {
                        ...capture,
                        bridge,
                        fontJson,
                        shards: mergedShards,
                        glyphCount: listGlyphRecords(fontJson).length,
                        byteLength: encodedShardByteLength(mergedShards),
                        changeVersion: currentChangeVersion,
                        coreStateVector: currentCoreStateVector,
                        deferredNormalization: false,
                        normalizedNonGlyphOnly: false
                    },
                    changedShards: changedNonGlyphShards
                };
            }
        }
    }
    const latestShards =
        typeof bridge.encodeDocumentSetForSeed === 'function'
            ? (bridge.encodeDocumentSetForSeed({ copyBytes: false }) ?? [])
            : cloneEncodedShards(bridge.encodeDocumentSet?.() ?? []);
    if (!latestShards.length) {
        return { seed: capture, changedShards: [] };
    }
    const changedShards = findChangedCloudSaveSeedShards(
        capture.shards,
        latestShards
    );
    if (
        bridge === capture.bridge &&
        changedShards.length === 0 &&
        latestShards.length === capture.shards.length
    ) {
        return { seed: capture, changedShards: [] };
    }
    assertEncodableDocumentSet(latestShards);
    const snapshot = getCloudFontJsonFromBridge(bridge);
    const fontJson = snapshot ?? capture.fontJson;
    return {
        seed: {
            ...capture,
            bridge,
            fontJson,
            shards: latestShards,
            glyphCount: listGlyphRecords(fontJson).length,
            byteLength: encodedShardByteLength(latestShards)
        },
        changedShards
    };
}

export async function recaptureCloudSaveSeedIfBridgeChanged(
    capture: CloudSaveSeedCapture
): Promise<CloudSaveSeedCapture> {
    const liveBridge = window.patchSyncEngine;
    if (liveBridge && liveBridge === capture.bridge) {
        return capture;
    }
    return await captureCloudSaveSeedState(liveBridge);
}

export async function waitForCloudSaveReady(): Promise<PatchSyncEngine> {
    await flushPendingCloudSaveMutations();
    const bridge = await waitForCloudSaveBridge();
    assertCloudBridgeStateCanBeSaved(bridge);
    return bridge;
}

export interface CloudAsset {
    id: string;
    name: string;
    role: CloudAssetRole;
    ownerUserId: string;
    createdAt: number;
    updatedAt: number;
    connectedPeers?: number;
    roomToken?: string;
    roomUrl?: string;
    seedGrant?: unknown;
}

export interface CloudEligibility {
    cloudHostingEnabled: boolean;
    maxFontsOwned: number | null;
    maxGlyphsPerFont?: number | null;
    snapshotRetentionDays: number | null;
    fontsOwnedCount: number;
    maxCloudAssetBytes?: number;
    warningCloudAssetBytes?: number;
    maxShardBytes?: number;
    warningShardBytes?: number;
    maxPacketBytes?: number;
    capabilities?: Record<string, number>;
    /** Present while the user's own subscription has lapsed. */
    subscriptionLapse?: { state?: string; message?: string };
}

/** Why Save As to the cloud can't start: a short note and the full reason. */
export type CloudSaveAsBlocker = { note: string; title: string };

export interface CloudAssetLimits {
    ownerUserId: string;
    maxFontsOwned: number | null;
    maxGlyphsPerFont: number | null;
    glyphCount: number;
    fontsOwnedCount: number;
    remainingGlyphs: number | null;
    maxShardBytes: number;
    warningShardBytes: number;
    maxPacketBytes?: number;
}

export interface CloudAssetMember {
    userId: string;
    email: string;
    role: CloudAssetRole;
    invitedByUserId: string | null;
    invitedByEmail: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface CloudAssetInvitation {
    id: string;
    email: string;
    role: 'editor' | 'viewer';
    targetUserId: string | null;
    targetUserEmail: string | null;
    createdAt: number;
    expiresAt: number | null;
    lastSentAt: number | null;
    resendCount: number;
}

export interface CloudOwnershipTransfer {
    id: string;
    email: string;
    targetUserId: string | null;
    targetUserEmail: string | null;
    previousOwnerRole: 'editor' | 'viewer' | 'remove';
    sourceOwnerUserId: string;
    sourceOwnerEmail: string | null;
    createdAt: number;
    expiresAt: number | null;
}

export interface CloudShareState {
    asset: CloudAsset & {
        ownerEmail?: string | null;
        accessEpoch?: number;
    };
    permissions: {
        canManage: boolean;
    };
    members: CloudAssetMember[];
    invitations: CloudAssetInvitation[];
    ownershipTransfer: CloudOwnershipTransfer | null;
}
