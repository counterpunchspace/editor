// What a linked window keeps for the reload that makes it the main window.
// For a cloud font: the edits the room may lack, as rows of the write-ahead
// log, from which the new main sends them. For any other font: the font’s
// documents and history, as the file on disk lacks every unsaved change.

import type { ChangeLogEntry } from './change-log';
import {
    collaborationMessageKey,
    toWireReplayValues,
    type CollaborationMessageEnvelope
} from './collaboration-message';
import { CloudDurableWal } from './cloud-durable-wal';
import { fitEnvelopeForWal } from './cloud-envelope-budget';
import { recordCollabTrace } from './collab-trace';
import type { EncodedShard } from './filesystem-plugins/cloud-document-set';
import type { PatchSyncEngine } from './patch-sync-engine';
import { unwrapRustDocProxiesForStructuredClone } from './rust-doc-store';
import { formatUrl } from './url-state';

/** URL parameter that names the handover the new main window opens. */
export const HANDOVER_QUERY_PARAM = 'handover';

/** An edit that a linked window knows of and the room may lack. */
export type UnconfirmedEdit = {
    /** The window that sent it, and the number of its message. */
    windowId: string;
    serial: number;
    documentId: string;
    update: Uint8Array;
    envelope: CollaborationMessageEnvelope;
    dependsOn?: string[];
};

export type FontHandover = {
    id: string;
    documents: EncodedShard[];
    changeLog: ChangeLogEntry[];
};

/**
 * Put edits into the write-ahead log of a cloud font. An edit keeps its id,
 * so one that main stored already stays a single row.
 */
export async function storeUnconfirmedEdits(
    assetId: string,
    edits: readonly UnconfirmedEdit[],
    bridge: PatchSyncEngine
): Promise<void> {
    if (!edits.length) return;
    const wal = new CloudDurableWal();
    try {
        await wal.load(assetId);
        for (const { documentId, update, envelope, dependsOn } of edits) {
            const { message } = fitEnvelopeForWal(
                toWireReplayValues(envelope),
                documentId
            );
            await wal.append({
                assetId,
                documentId,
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

/**
 * A window numbers its history items from 1, so their ids say which one only
 * together with the window. The new main starts from 1 again.
 */
function nameWindowsInHistory(
    entries: readonly ChangeLogEntry[]
): ChangeLogEntry[] {
    const latest = new Map<string, string>();
    const rename = (entry: ChangeLogEntry): ChangeLogEntry => {
        const { historyItemId, targetHistoryItemId } = entry;
        const id = historyItemId.includes(':')
            ? historyItemId
            : `${entry.windowId}:${historyItemId}`;
        const target =
            targetHistoryItemId &&
            (latest.get(targetHistoryItemId) ?? targetHistoryItemId);
        latest.set(historyItemId, id);
        return {
            ...entry,
            historyItemId: id,
            targetHistoryItemId: target,
            semanticChangeLogEntries:
                entry.semanticChangeLogEntries?.map(rename)
        };
    };
    return entries.map(rename);
}

/** Keep the whole font as this window has it. Returns the handover’s id. */
export async function storeFontHandover(
    bridge: PatchSyncEngine
): Promise<string> {
    const handover: FontHandover = {
        id: crypto.randomUUID(),
        documents: bridge.encodeDocumentSet(),
        changeLog: unwrapRustDocProxiesForStructuredClone(
            nameWindowsInHistory(bridge.getChangeLog())
        )
    };
    await run('readwrite', (store) => store.put(handover));
    recordCollabTrace('main-takeover-font-stored', [], {
        documents: handover.documents.length,
        historyEntries: handover.changeLog.length
    });
    return handover.id;
}

/** The font the page’s URL says a former linked window handed over. */
export async function loadFontHandover(): Promise<FontHandover | null> {
    const id = new URLSearchParams(window.location.search).get(
        HANDOVER_QUERY_PARAM
    );
    if (!id) return null;
    return (
        (await run<FontHandover | undefined>('readonly', (store) =>
            store.get(id)
        )) ?? null
    );
}

/** The new main has the font: a later reload opens the file again. */
export async function finishFontHandover(id: string): Promise<void> {
    const url = new URL(window.location.href);
    url.searchParams.delete(HANDOVER_QUERY_PARAM);
    window.history.replaceState(window.history.state, '', formatUrl(url));
    await run('readwrite', (store) => store.delete(id));
}
