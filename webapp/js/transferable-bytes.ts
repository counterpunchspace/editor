/**
 * Return a standalone `ArrayBuffer` covering `bytes` so it can be transferred
 * over `postMessage`, copying only when `bytes` is a view over a shared or
 * larger buffer.
 */
export function toTransferableArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    if (
        bytes.buffer instanceof ArrayBuffer &&
        bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength
    ) {
        return bytes.buffer;
    }
    return bytes.slice().buffer;
}

/**
 * Deduplicate transferable `ArrayBuffer`s across a `postMessage` transfer list
 * so two entries sharing the same underlying buffer never throw
 * `DataCloneError`.
 */
export function adoptUniqueTransferableBytes(
    bytes: Uint8Array,
    seenBuffers: Set<Transferable>,
    transferList: Transferable[]
): Uint8Array {
    let buffer = toTransferableArrayBuffer(bytes);
    if (seenBuffers.has(buffer)) {
        buffer = bytes.slice().buffer;
    }
    seenBuffers.add(buffer);
    transferList.push(buffer);
    return new Uint8Array(buffer);
}
