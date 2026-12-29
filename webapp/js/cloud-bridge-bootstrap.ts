/**
 * Typed handoff state for bootstrapping `PatchSyncEngine` from a cloud open
 * (`cloud-plugin-open.ts` -> `change-bridge-init.ts` / `cloud-adapter.ts`).
 *
 * Replaces scattered `window.__pendingCloudBridge*` / `__pendingSparse*` /
 * `__skipCloudBridgeRebindMerge` globals with a single explicit payload while
 * preserving a backward-compatible read fallback for legacy tests that set
 * the old globals directly.
 */
import type { ChangeLogEntry } from './change-log';
import type { GlyphCatalogEntry } from './filesystem-plugins/cloud-glyph-catalog';
import type { EncodedShard } from './filesystem-plugins/cloud-document-set';
import type { HydratedCloudGlyphBatchEntry } from './rust-doc-store';
import type * as Y from './rust-yrs';

export type PredecodedEncodedShard = EncodedShard & {
    /** The log id `bytes` hold every room row through (`HydratedShard`). */
    logId?: number | null;
    predecodedDoc?: Y.Doc;
};

export interface CloudBridgePrehydratedGlyphs {
    docHandle: number;
    resultsByGlyphId: ReadonlyMap<string, HydratedCloudGlyphBatchEntry>;
    catalog?: Record<string, GlyphCatalogEntry>;
}

export interface CloudBridgeBootstrapPayload {
    documents?: PredecodedEncodedShard[];
    prehydratedGlyphs?: CloudBridgePrehydratedGlyphs;
    skipRebindMerge?: boolean;
    sparseSession?: {
        workingGlyphIds: string[];
    };
    state?: Uint8Array;
    changeLog?: ChangeLogEntry[];
}

type LegacyBridgeBootstrapWindow = Window & {
    __pendingCloudBridgeBootstrap?: CloudBridgeBootstrapPayload;
    __pendingCloudBridgeBootstrapDocuments?: PredecodedEncodedShard[];
    __pendingCloudBridgePrehydratedGlyphs?: CloudBridgePrehydratedGlyphs;
    __pendingCloudBridgeBootstrapState?: Uint8Array;
    __pendingCloudBridgeBootstrapChangeLog?: ChangeLogEntry[];
    __skipCloudBridgeRebindMerge?: boolean;
    __pendingSparseSession?: boolean;
    __pendingSparseWorkingGlyphIds?: string[];
};

const skipRebindMergeBridges = new WeakSet<object>();

export function markBridgeSkipRebindMerge(bridge: object): void {
    skipRebindMergeBridges.add(bridge);
}

export function shouldSkipBridgeRebindMerge(bridge: object): boolean {
    if (skipRebindMergeBridges.has(bridge)) return true;
    const win = window as LegacyBridgeBootstrapWindow;
    if (win.__skipCloudBridgeRebindMerge) {
        skipRebindMergeBridges.add(bridge);
        queueMicrotask(() => {
            delete win.__skipCloudBridgeRebindMerge;
        });
        return true;
    }
    return false;
}

export function setPendingCloudBridgeBootstrap(
    payload: CloudBridgeBootstrapPayload
): void {
    const win = window as LegacyBridgeBootstrapWindow;
    win.__pendingCloudBridgeBootstrap = payload;
}

export function getPendingCloudBridgeBootstrap():
    CloudBridgeBootstrapPayload | undefined {
    const win = window as LegacyBridgeBootstrapWindow;
    return win.__pendingCloudBridgeBootstrap;
}

/**
 * Clear a pending bootstrap payload if it is still the active one (or
 * unconditionally when `expected` is omitted).
 */
export function clearPendingCloudBridgeBootstrap(
    expected?: CloudBridgeBootstrapPayload
): boolean {
    const win = window as LegacyBridgeBootstrapWindow;
    if (
        expected !== undefined &&
        win.__pendingCloudBridgeBootstrap !== expected
    ) {
        return false;
    }
    delete win.__pendingCloudBridgeBootstrap;
    delete win.__pendingCloudBridgeBootstrapDocuments;
    delete win.__pendingCloudBridgePrehydratedGlyphs;
    delete win.__pendingCloudBridgeBootstrapState;
    delete win.__pendingCloudBridgeBootstrapChangeLog;
    delete win.__skipCloudBridgeRebindMerge;
    delete win.__pendingSparseSession;
    delete win.__pendingSparseWorkingGlyphIds;
    return true;
}

/**
 * Atomically take and clear the pending cloud bridge bootstrap payload.
 * Falls back to legacy `window.__pendingCloudBridge*` globals when a test
 * sets them directly.
 */
export function consumePendingCloudBridgeBootstrap(): CloudBridgeBootstrapPayload | null {
    const win = window as LegacyBridgeBootstrapWindow;
    const typed = win.__pendingCloudBridgeBootstrap;
    if (typed) {
        delete win.__pendingCloudBridgeBootstrap;
        // Also clear any stray legacy keys so nothing leaks across opens.
        delete win.__pendingCloudBridgeBootstrapDocuments;
        delete win.__pendingCloudBridgePrehydratedGlyphs;
        delete win.__pendingCloudBridgeBootstrapState;
        delete win.__pendingCloudBridgeBootstrapChangeLog;
        delete win.__skipCloudBridgeRebindMerge;
        delete win.__pendingSparseSession;
        delete win.__pendingSparseWorkingGlyphIds;
        return typed;
    }

    const documents = win.__pendingCloudBridgeBootstrapDocuments;
    const prehydratedGlyphs = win.__pendingCloudBridgePrehydratedGlyphs;
    const state = win.__pendingCloudBridgeBootstrapState;
    const changeLog = win.__pendingCloudBridgeBootstrapChangeLog;
    const skipRebindMerge = win.__skipCloudBridgeRebindMerge;
    const sparseSession = win.__pendingSparseSession
        ? { workingGlyphIds: win.__pendingSparseWorkingGlyphIds ?? [] }
        : undefined;

    delete win.__pendingCloudBridgeBootstrapDocuments;
    delete win.__pendingCloudBridgePrehydratedGlyphs;
    delete win.__pendingCloudBridgeBootstrapState;
    delete win.__pendingCloudBridgeBootstrapChangeLog;
    delete win.__pendingSparseSession;
    delete win.__pendingSparseWorkingGlyphIds;

    if (
        !documents &&
        !prehydratedGlyphs &&
        !state &&
        !changeLog &&
        !skipRebindMerge &&
        !sparseSession
    ) {
        return null;
    }
    return {
        ...(documents ? { documents } : {}),
        ...(prehydratedGlyphs ? { prehydratedGlyphs } : {}),
        ...(skipRebindMerge ? { skipRebindMerge: true } : {}),
        ...(sparseSession ? { sparseSession } : {}),
        ...(state ? { state } : {}),
        ...(changeLog ? { changeLog } : {})
    };
}
