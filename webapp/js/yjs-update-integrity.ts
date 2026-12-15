/**
 * Integrity gates for Yjs updates crossing a border (network, linked window,
 * worker, write-ahead log, checkpoint).
 *
 * Delegates all binary update validation and pending-state checks to the
 * canonical Rust `counterpunch_core::update_integrity` engine via `rust-yrs.ts`.
 */

import * as Y from './rust-yrs';
import {
    assertCompleteGlyphStateV1,
    clearBrokenDocumentRust
} from './rust-yrs';
import { pushCollabIntegrityEvent } from './cloud-collab-integrity-debug';

export class ClockGapError extends Error {
    readonly documentId: string;
    readonly client: number;
    readonly need: number;
    readonly have: number;
    readonly reason: string;

    constructor(
        documentId: string,
        reason: string,
        client: number,
        need: number,
        have: number
    ) {
        super(
            `Refused an update for “${documentId}”: ${reason} (client ${client} needs clock ${need}, this copy has ${have}). An earlier update from that client never arrived.`
        );
        this.name = 'ClockGapError';
        this.documentId = documentId;
        this.reason = reason;
        this.client = client;
        this.need = need;
        this.have = have;
    }
}

export class BrokenDocumentError extends Error {
    readonly documentId: string;

    constructor(documentId: string, cause: Error) {
        super(
            `“${documentId}” is incomplete after a refused update and can’t be edited until the font is reloaded. ${cause.message}`
        );
        this.name = 'BrokenDocumentError';
        this.documentId = documentId;
    }
}

export class DocumentStateNotLoadedError extends Error {
    readonly documentId: string;

    constructor(documentId: string) {
        super(
            `An unsent edit for “${documentId}” can’t be restored yet: this window hasn’t loaded that document’s state from the room. The edit is kept and restored once the state is in.`
        );
        this.name = 'DocumentStateNotLoadedError';
        this.documentId = documentId;
    }
}

type BrokenRecord = { documentId: string; error: Error };

export type BrokenDocumentScope = {
    readonly records: Map<string, BrokenRecord>;
};

const brokenDocuments = new Map<Y.Doc, BrokenRecord>();
const brokenScopes = new Set<BrokenDocumentScope>();
const brokenListeners = new Set<(documentId: string, error: Error) => void>();

export function createBrokenDocumentScope(): BrokenDocumentScope {
    const scope: BrokenDocumentScope = { records: new Map() };
    brokenScopes.add(scope);
    return scope;
}

export function clearBrokenDocumentScope(scope: BrokenDocumentScope): void {
    for (const docId of scope.records.keys()) {
        clearBrokenDocumentRust(docId);
    }
    scope.records.clear();
    brokenScopes.delete(scope);
}

export function markDocumentBroken(
    doc: Y.Doc | null,
    documentId: string,
    error: Error,
    scope?: BrokenDocumentScope
): void {
    const existing =
        (doc && brokenDocuments.get(doc)) || scope?.records.get(documentId);
    const record = existing ?? { documentId, error };
    if (doc && !brokenDocuments.has(doc)) {
        brokenDocuments.set(doc, record);
        doc.once('destroy', () => brokenDocuments.delete(doc));
    }
    if (scope && !scope.records.has(documentId)) {
        scope.records.set(documentId, record);
    }
    if (existing) {
        return;
    }
    pushCollabIntegrityEvent('document-broken', {
        documentId,
        error: error.message
    });
    console.error(`[Integrity] ${error.message}`);
    for (const listener of brokenListeners) {
        listener(documentId, error);
    }
}

export function isDocumentBroken(doc: Y.Doc): boolean {
    return brokenDocuments.has(doc);
}

export function isDocumentIdBroken(
    scope: BrokenDocumentScope,
    documentId: string
): boolean {
    return scope.records.has(documentId);
}

export function getBrokenDocuments(): Array<{
    documentId: string;
    error: string;
}> {
    const records = new Set<BrokenRecord>(brokenDocuments.values());
    for (const scope of brokenScopes) {
        for (const record of scope.records.values()) {
            records.add(record);
        }
    }
    return [...records].map(({ documentId, error }) => ({
        documentId,
        error: error.message
    }));
}

export function onDocumentBroken(
    listener: (documentId: string, error: Error) => void
): () => void {
    brokenListeners.add(listener);
    return () => brokenListeners.delete(listener);
}

export function assertDocumentWritable(
    doc: Y.Doc | null,
    documentId: string,
    scope?: BrokenDocumentScope
): void {
    const record =
        (doc && brokenDocuments.get(doc)) || scope?.records.get(documentId);
    if (record) {
        throw new BrokenDocumentError(documentId, record.error);
    }
}

function parseRustIntegrityError(documentId: string, err: unknown): Error {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ClockGapError')) {
        const clientMatch = msg.match(/client\s+(\d+)/);
        const needMatch = msg.match(/(?:clock|needs?)\s+(\d+)/);
        const haveMatch = msg.match(/has\s+(\d+)/);
        return new ClockGapError(
            documentId,
            msg,
            clientMatch ? Number(clientMatch[1]) : 0,
            needMatch ? Number(needMatch[1]) : 0,
            haveMatch ? Number(haveMatch[1]) : 0
        );
    }
    return err instanceof Error ? err : new Error(msg);
}

export function assertUpdateIntegrates(
    doc: Y.Doc,
    update: Uint8Array,
    documentId: string
): void {
    if (!update?.byteLength) {
        return;
    }
    const verdict = doc.classifyUnsentRow(update, documentId);
    if (verdict.verdict === 'waiting' && verdict.gap) {
        throw parseRustIntegrityError(documentId, verdict.gap);
    }
}

export function assertNoPendingState(doc: Y.Doc, documentId: string): void {
    try {
        doc.assertEncodable(documentId);
    } catch (err) {
        throw parseRustIntegrityError(documentId, err);
    }
}

export function applyUpdateWithIntegrity(
    doc: Y.Doc,
    update: Uint8Array,
    documentId: string,
    origin?: unknown,
    scope?: BrokenDocumentScope
): boolean {
    assertDocumentWritable(doc, documentId, scope);
    if (!update?.byteLength) {
        return false;
    }
    // Clear any stale Rust-side global broken marker for a different doc instance
    // with the same documentId (scope/brokenDocuments above is authoritative per doc).
    clearBrokenDocumentRust(documentId);
    try {
        return doc.applyUpdateWithIntegrity(update, documentId, origin);
    } catch (err) {
        const parsed = parseRustIntegrityError(documentId, err);
        if (parsed instanceof ClockGapError) {
            markDocumentBroken(doc, documentId, parsed, scope);
        }
        throw parsed;
    }
}

export function applyUpdatesWithIntegrity(
    doc: Y.Doc,
    updates: Uint8Array | readonly Uint8Array[],
    documentId: string,
    origin?: unknown,
    scope?: BrokenDocumentScope
): boolean {
    if (!Array.isArray(updates)) {
        return applyUpdateWithIntegrity(
            doc,
            updates as Uint8Array,
            documentId,
            origin,
            scope
        );
    }
    const nonEmpty = updates.filter((u) => u?.byteLength > 0);
    if (!nonEmpty.length) {
        return false;
    }
    if (nonEmpty.length === 1) {
        return applyUpdateWithIntegrity(
            doc,
            nonEmpty[0],
            documentId,
            origin,
            scope
        );
    }
    assertDocumentWritable(doc, documentId, scope);
    clearBrokenDocumentRust(documentId);
    try {
        return doc.applyUpdatesWithIntegrity(nonEmpty, documentId, origin);
    } catch (err) {
        const parsed = parseRustIntegrityError(documentId, err);
        if (parsed instanceof ClockGapError) {
            markDocumentBroken(doc, documentId, parsed, scope);
        }
        throw parsed;
    }
}

export function assertCompleteGlyphState(
    update: Uint8Array,
    documentId: string
): void {
    clearBrokenDocumentRust(documentId);
    try {
        assertCompleteGlyphStateV1(update, documentId);
    } catch (err) {
        throw parseRustIntegrityError(documentId, err);
    }
}

if (typeof window !== 'undefined') {
    (
        window as Window & {
            __collabBrokenDocuments?: typeof getBrokenDocuments;
        }
    ).__collabBrokenDocuments = getBrokenDocuments;
}
