/**
 * Gate for bytes that stand for a whole document: seeds, linked-window
 * snapshots and catch-ups, Save As. They must never carry a hole.
 */
import * as Y from './rust-yrs';
import { assertEncodableStateV1 } from './rust-yrs';
import {
    assertNoPendingState,
    BrokenDocumentError,
    getBrokenDocuments
} from './yjs-update-integrity';

/**
 * Throws while `documentId` is recorded as broken in any active scope.
 */
export function assertDocumentNotBroken(documentId: string): void {
    const broken = getBrokenDocuments().find(
        (entry) => entry.documentId === documentId
    );
    if (broken) {
        throw new BrokenDocumentError(documentId, new Error(broken.error));
    }
}

/**
 * O(1) gate for a live in-memory Rust `yrs::Doc`: checks broken status and
 * verifies that the store holds no unplaced structs or deletions.
 */
export function assertEncodableLiveDoc(doc: Y.Doc, documentId: string): void {
    assertDocumentNotBroken(documentId);
    assertNoPendingState(doc, documentId);
}

/**
 * Throws while the document is marked broken, or when the encoded state
 * holds changes yrs could not place.
 */
export function assertEncodableDocumentState(
    bytes: Uint8Array,
    documentId: string
): void {
    assertDocumentNotBroken(documentId);
    if (!bytes.byteLength) {
        return;
    }
    assertEncodableStateV1(bytes, documentId);
}

/** The same gate for every shard of a seed (Save As, room move). */
export function assertEncodableDocumentSet(
    shards: ReadonlyArray<{ documentId: string; bytes: Uint8Array }>
): void {
    for (const shard of shards) {
        assertEncodableDocumentState(shard.bytes, shard.documentId);
    }
}
