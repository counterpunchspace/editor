/**
 * Split one Yjs update into several smaller updates.
 *
 * Delegates to the canonical Rust `counterpunch_core::update_split` engine
 * via `rust-yrs.ts` so browser and `counterpunch-py` share one implementation.
 */
import { MAX_YJS_PACKET_BYTES } from './generated/collab-protocol-limits';
import { splitYjsUpdateV1 } from './rust-yrs';

/**
 * Size the parts aim for. Half a packet leaves room in the room’s
 * uncompacted journal (its hard cap is about one packet) for the next part
 * while the previous ones are compacted.
 */
const CLOUD_UPDATE_PART_TARGET_BYTES = Math.floor(MAX_YJS_PACKET_BYTES / 2);
/**
 * Largest part. A single value that cannot be cut (a map entry, an embed)
 * may fill a part on its own up to this size.
 */
export const CLOUD_UPDATE_PART_MAX_BYTES = MAX_YJS_PACKET_BYTES - 1024;

export type SplitYjsUpdateOptions = {
    /** Size each part aims for. */
    targetBytes?: number;
    /** No part may be larger than this. */
    maxBytes?: number;
};

/**
 * Split `update` into parts of at most `maxBytes`, each aiming for
 * `targetBytes`. Returns `[update]` when it already fits, and null when one
 * value in it cannot be cut and alone exceeds `maxBytes`.
 */
export function splitYjsUpdate(
    update: Uint8Array,
    options: SplitYjsUpdateOptions = {}
): Uint8Array[] | null {
    const maxBytes = options.maxBytes ?? CLOUD_UPDATE_PART_MAX_BYTES;
    const targetBytes = Math.min(
        maxBytes,
        options.targetBytes ?? CLOUD_UPDATE_PART_TARGET_BYTES
    );
    if (update.byteLength <= maxBytes) {
        return [update];
    }
    return splitYjsUpdateV1(update, targetBytes, maxBytes);
}
