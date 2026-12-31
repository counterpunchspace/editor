// What a linked window keeps for the reload that makes it the main window.
// For a cloud font: the edits the room may lack, as rows of the write-ahead
// log, from which the new main sends them. For any other font: the font’s
// documents and history, as the file on disk lacks every unsaved change.

import type { ChangeLogEntry } from './change-log';
import {
    collaborationMessageKey,
    namespaceHistoryItems,
    toWireReplayValues,
    type CollaborationMessageEnvelope
} from './collaboration-message';
import { CloudDurableWal } from './cloud-durable-wal';
import { fitEnvelopeForWal } from './cloud-envelope-budget';
import { recordCollabTrace } from './collab-trace';
import type { EncodedShard } from './filesystem-plugins/cloud-document-set';
import { normalizeFileUri, type SourceBaseline } from './font-home';
import { mergeCollaborationMessages } from './generated/collab-protocol-metadata-budget';
import type { PatchSyncEngine } from './patch-sync-engine';
import { unwrapRustDocProxiesForStructuredClone } from './rust-doc-store';
import { mergeUpdates } from './rust-yrs';
import { formatUrl } from './url-state';

/** URL parameter that names the handover the new main window opens. */
export const HANDOVER_QUERY_PARAM = 'handover';

/** An edit that a linked window knows of and the room may lack. */
export type UnconfirmedEdit = {
    /**
     * The number of the message it came in, by the window that sent it. Of
     * several edits merged into this one, each window’s last.
     */
    serials: Record<string, number>;
    documentId: string;
    update: Uint8Array;
    envelope: CollaborationMessageEnvelope;
    dependsOn?: string[];
};

export type FontHandover = {
    id: string;
    createdAt: number;
    /** The font’s file: a page opens the handover only as that font. */
    uri: string;
    /** What the file held when the old main window last read or wrote it. */
    baseline: SourceBaseline;
    documents: EncodedShard[];
    changeLog: ChangeLogEntry[];
};

/**
 * Put edits into the write-ahead log of a cloud font. An edit keeps its id,
 * so one that main stored already stays a single row. Another window can have
 * stored some of them, and lack earlier ones that they build on: all go to the
 * end, in order, one window after the other.
 */
export async function storeUnconfirmedEdits(
    ...args: Parameters<typeof writeUnconfirmedEdits>
): Promise<void> {
    const write = () => writeUnconfirmedEdits(...args);
    const { locks } = navigator;
    if (locks) await locks.request(`counterpunch-keep-edits:${args[0]}`, write);
    else await write();
}

async function writeUnconfirmedEdits(
    assetId: string,
    edits: readonly UnconfirmedEdit[],
    bridge: PatchSyncEngine,
    /** Whose edits they are: no other account may send them. */
    userId: string | null
): Promise<void> {
    if (!edits.length) return;
    const wal = new CloudDurableWal();
    wal.userId = userId;
    try {
        let seq = Math.max(
            0,
            ...(await wal.load(assetId)).map((row) => row.seq ?? 0)
        );
        for (const { documentId, update, envelope, dependsOn } of edits) {
            const { message } = fitEnvelopeForWal(
                toWireReplayValues(envelope),
                documentId
            );
            await wal.append({
                assetId,
                documentId,
                seq: ++seq,
                clientTransactionId: collaborationMessageKey(message),
                dependsOn: dependsOn ?? [],
                updateBytes: update,
                collaborationMessage: message,
                collaborationMetadata: message.metadata,
                revisionObligations: [],
                state: 'applied',
                createdAt: Date.now(),
                attempts: 0,
                structuralBases: bridge.structuralBasesOf?.(documentId, update)
            });
        }
    } finally {
        wal.close();
    }
    recordCollabTrace('main-takeover-edits-stored', [], {
        asset: assetId,
        edits: edits.length
    });
}

/**
 * One edit for each document, so that a long time without an answer from main
 * doesn’t fill the memory. The font’s own document goes after the glyphs: it
 * announces their revisions.
 */
export function mergeUnconfirmedEdits(
    edits: readonly UnconfirmedEdit[]
): UnconfirmedEdit[] {
    const byDocument = new Map<string, UnconfirmedEdit[]>();
    for (const edit of edits) {
        const list = byDocument.get(edit.documentId);
        if (list) list.push(edit);
        else byDocument.set(edit.documentId, [edit]);
    }
    const merged = [...byDocument.values()].map(mergeEditsOfDocument);
    const isOfGlyph = ({ documentId }: UnconfirmedEdit) =>
        documentId.startsWith('glyph:');
    const glyphs = merged.filter(isOfGlyph);
    const dependsOn = glyphs.map(({ envelope }) =>
        collaborationMessageKey(envelope)
    );
    return [
        ...glyphs,
        ...merged
            .filter((edit) => !isOfGlyph(edit))
            .map((edit) => ({ ...edit, dependsOn }))
    ];
}

function mergeEditsOfDocument(edits: UnconfirmedEdit[]): UnconfirmedEdit {
    const [first] = edits;
    if (edits.length === 1) return { ...first, dependsOn: undefined };
    const last = edits[edits.length - 1];
    const { documentId } = first;
    const serials: Record<string, number> = {};
    for (const edit of edits)
        for (const [windowId, serial] of Object.entries(edit.serials))
            serials[windowId] = Math.max(serials[windowId] ?? 0, serial);
    const envelope = mergeCollaborationMessages(
        edits.map((edit) => toWireReplayValues(edit.envelope))
    ) as CollaborationMessageEnvelope;
    return {
        serials,
        documentId,
        update: mergeUpdates(edits.map(({ update }) => update)),
        envelope: fitEnvelopeForWal(
            {
                ...envelope,
                // An id of its own: the room may have one of these edits, and
                // would take the rest for it.
                transactionId: `${first.envelope.transactionId}+merged`,
                localSequence: last.envelope.localSequence
            },
            documentId
        ).message
    };
}

const DB_NAME = 'counterpunch-main-takeover';
const STORE = 'handovers';

function openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore(STORE, { keyPath: 'id' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () =>
            reject(new Error('The browser’s storage is blocked.'));
    });
}

async function run<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
    const database = await openDatabase();
    try {
        return await new Promise<T>((resolve, reject) => {
            const transaction = database.transaction(STORE, mode);
            const request = action(transaction.objectStore(STORE));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = () =>
                reject(
                    transaction.error ?? new Error('Storing the font failed.')
                );
        });
    } finally {
        database.close();
    }
}

/** Keep the whole font as this window has it. Returns the handover’s id. */
export async function storeFontHandover(
    bridge: PatchSyncEngine,
    { uri, baseline }: Pick<FontHandover, 'uri' | 'baseline'>
): Promise<string> {
    const handover: FontHandover = {
        id: crypto.randomUUID(),
        createdAt: Date.now(),
        uri: normalizeFileUri(uri),
        baseline,
        documents: bridge.encodeDocumentSet(),
        changeLog: unwrapRustDocProxiesForStructuredClone(
            namespaceHistoryItems(bridge.getChangeLog(), bridge.windowId)
        )
    };
    await run('readwrite', (store) => store.put(handover));
    recordCollabTrace('main-takeover-font-stored', [], {
        documents: handover.documents.length,
        historyEntries: handover.changeLog.length
    });
    return handover.id;
}

/** What a former linked window handed over to this page for the font `uri`. */
export async function loadFontHandover(
    uri: string
): Promise<FontHandover | null> {
    const id = new URLSearchParams(window.location.search).get(
        HANDOVER_QUERY_PARAM
    );
    if (!id) return null;
    const handover = await run<FontHandover | undefined>('readonly', (store) =>
        store.get(id)
    );
    return handover?.uri === normalizeFileUri(uri) ? handover : null;
}

/** The page shows a font that isn’t the one handed over, or has it by now. */
export function forgetHandoverInUrl(): void {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(HANDOVER_QUERY_PARAM)) return;
    url.searchParams.delete(HANDOVER_QUERY_PARAM);
    window.history.replaceState(window.history.state, '', formatUrl(url));
}

/** The new main has the font: a later reload opens the file again. */
export async function finishFontHandover(id: string): Promise<void> {
    forgetHandoverInUrl();
    await run('readwrite', (store) => store.delete(id));
}

/**
 * How long a handover that was never opened stays. The browser can bring its
 * window back after a long time, with work that is nowhere else.
 */
const HANDOVER_AGE_MS = 180 * 24 * 60 * 60 * 1000;

export async function deleteOldFontHandovers(): Promise<void> {
    const handovers = await run<FontHandover[]>('readonly', (store) =>
        store.getAll()
    );
    for (const { id, createdAt } of handovers)
        if (createdAt < Date.now() - HANDOVER_AGE_MS)
            await run('readwrite', (store) => store.delete(id));
}
