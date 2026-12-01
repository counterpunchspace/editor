/**
 * Binary LIVE_UPDATE / sync-page frame encode+decode for CloudAdapter.
 */
import type { CollaborationMessageEnvelope } from './collaboration-message';
import { FRAME_TYPE } from './generated/collab-protocol-limits';

/**
 * A frame from the room that cannot be read whole: truncated, or a chunked
 * transaction that is missing chunks. Nothing in it may apply, and no cursor
 * may move past it.
 */
export class CollabFrameError extends Error {
    constructor(detail: string) {
        super(`Malformed collaboration frame: ${detail}`);
        this.name = 'CollabFrameError';
    }
}

export function decodeCollabLiveFrames(bytes: Uint8Array): Array<{
    type: number;
    logId: number;
    payload: Uint8Array;
}> {
    const frames: Array<{
        type: number;
        logId: number;
        payload: Uint8Array;
    }> = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (offset + 16 <= bytes.byteLength) {
        const type = view.getUint32(offset, false);
        const logHi = view.getUint32(offset + 4, false);
        const logLo = view.getUint32(offset + 8, false);
        const payloadLen = view.getUint32(offset + 12, false);
        const start = offset + 16;
        const end = start + payloadLen;
        if (end > bytes.byteLength) {
            throw new CollabFrameError(
                `frame at byte ${offset} claims ${payloadLen} bytes, ${bytes.byteLength - start} arrived`
            );
        }
        frames.push({
            type,
            logId: logHi * 0x100000000 + logLo,
            payload: bytes.subarray(start, end)
        });
        offset = end;
        if (type === 3) {
            break;
        }
    }
    if (offset < bytes.byteLength && frames[frames.length - 1]?.type !== 3) {
        throw new CollabFrameError(
            `${bytes.byteLength - offset} trailing bytes are not a whole frame`
        );
    }
    return frames;
}

let cachedTextDecoder: TextDecoder | null | undefined;
let cachedTextEncoder: TextEncoder | null | undefined;

function getTextDecoder(): TextDecoder | null {
    if (cachedTextDecoder === undefined) {
        cachedTextDecoder =
            typeof TextDecoder === 'function' ? new TextDecoder() : null;
    }
    return cachedTextDecoder;
}

function getTextEncoder(): TextEncoder {
    if (!cachedTextEncoder) {
        cachedTextEncoder = new TextEncoder();
    }
    return cachedTextEncoder;
}

export function utf8Decode(bytes: Uint8Array): string {
    const decoder = getTextDecoder();
    if (decoder) {
        try {
            return decoder.decode(bytes);
        } catch {
            /* fall through */
        }
    }
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
}

export function decodeCheckpointMeta(payload: Uint8Array): {
    hasMore: boolean;
    throughLogId: number;
    lastLogId: number;
    collaborationMessageHistory: CollaborationMessageEnvelope[];
} {
    if (!payload.byteLength) {
        return {
            hasMore: false,
            throughLogId: 0,
            lastLogId: 0,
            collaborationMessageHistory: []
        };
    }
    let parsed: {
        hasMore?: boolean;
        throughLogId?: number;
        lastLogId?: number;
        collaborationMessageHistory?: CollaborationMessageEnvelope[];
    };
    try {
        parsed = JSON.parse(utf8Decode(payload)) as {
            hasMore?: boolean;
            throughLogId?: number;
            lastLogId?: number;
            collaborationMessageHistory?: CollaborationMessageEnvelope[];
        };
    } catch (error) {
        throw new CollabFrameError(
            `sync page meta is not JSON (${error instanceof Error ? error.message : String(error)})`
        );
    }
    if (
        parsed.collaborationMessageHistory !== undefined &&
        parsed.collaborationMessageHistory !== null &&
        !Array.isArray(parsed.collaborationMessageHistory)
    ) {
        throw new CollabFrameError(
            'sync page meta carries a message history that is not a list'
        );
    }
    return {
        hasMore: parsed.hasMore === true,
        throughLogId: Number(parsed.throughLogId || 0),
        lastLogId: Number(parsed.lastLogId || 0),
        collaborationMessageHistory: parsed.collaborationMessageHistory ?? []
    };
}

export type ParsedTailChunkHeader = {
    chunkIndex: number;
    totalChunks: number;
    transactionId: string;
    blob: Uint8Array;
};

export function parseTailChunkHeader(frame: {
    logId: number;
    payload: Uint8Array;
}): ParsedTailChunkHeader {
    if (frame.payload.byteLength < 12) {
        throw new CollabFrameError(
            `row ${frame.logId} carries ${frame.payload.byteLength} bytes, under its 12-byte header`
        );
    }
    const view = new DataView(
        frame.payload.buffer,
        frame.payload.byteOffset,
        frame.payload.byteLength
    );
    const chunkIndex = view.getUint32(0, false);
    const totalChunks = Math.max(1, view.getUint32(4, false));
    const txnLen = view.getUint32(8, false);
    if (12 + txnLen > frame.payload.byteLength) {
        throw new CollabFrameError(
            `row ${frame.logId} names a ${txnLen}-byte transaction id past its end`
        );
    }
    if (chunkIndex >= totalChunks) {
        throw new CollabFrameError(
            `row ${frame.logId} is chunk ${chunkIndex} of ${totalChunks}`
        );
    }
    return {
        chunkIndex,
        totalChunks,
        transactionId: utf8Decode(frame.payload.subarray(12, 12 + txnLen)),
        blob: frame.payload.subarray(12 + txnLen)
    };
}

export type TailChunkAssembler = {
    push(frame: { logId: number; payload: Uint8Array }): Uint8Array | null;
    assertComplete(): void;
};

/**
 * Shared chunked-transaction reassembler for room tail rows (frame type 2).
 * Throws `CollabFrameError` on malformed headers, inconsistent `totalChunks`,
 * or incomplete transactions at `assertComplete()`.
 */
export function createTailChunkAssembler(options?: {
    assemble?: boolean;
}): TailChunkAssembler {
    const assemble = options?.assemble !== false;
    const pending = new Map<
        string,
        { chunks: Array<Uint8Array | null>; received: number; total: number }
    >();
    return {
        push(frame: { logId: number; payload: Uint8Array }): Uint8Array | null {
            const { chunkIndex, totalChunks, transactionId, blob } =
                parseTailChunkHeader(frame);
            if (totalChunks <= 1) {
                return assemble ? blob : null;
            }
            const key = transactionId || String(frame.logId);
            let state = pending.get(key);
            if (!state) {
                state = {
                    chunks: new Array<Uint8Array | null>(totalChunks).fill(
                        null
                    ),
                    received: 0,
                    total: totalChunks
                };
                pending.set(key, state);
            }
            if (state.total !== totalChunks) {
                throw new CollabFrameError(
                    `row ${frame.logId} says ${totalChunks} chunks, earlier chunks of its transaction said ${state.total}`
                );
            }
            if (!state.chunks[chunkIndex]) {
                state.chunks[chunkIndex] = blob;
                state.received += 1;
            }
            if (state.received !== state.total) {
                return null;
            }
            pending.delete(key);
            if (!assemble) {
                return null;
            }
            const totalLen = state.chunks.reduce(
                (sum, chunk) => sum + (chunk ? chunk.byteLength : 0),
                0
            );
            const combined = new Uint8Array(totalLen);
            let offset = 0;
            for (const chunk of state.chunks) {
                combined.set(chunk as Uint8Array, offset);
                offset += (chunk as Uint8Array).byteLength;
            }
            return combined;
        },
        assertComplete(): void {
            for (const [key, state] of pending) {
                throw new CollabFrameError(
                    `transaction ${key} ended with ${state.received} of ${state.total} chunks`
                );
            }
        }
    };
}

export function assembleTailTransactionsFromFrames(
    frames: Array<{ type: number; logId: number; payload: Uint8Array }>
): Uint8Array[] {
    const assembler = createTailChunkAssembler({ assemble: true });
    const updates: Uint8Array[] = [];
    for (const frame of frames) {
        if (frame.type !== 2) {
            continue;
        }
        const update = assembler.push(frame);
        if (update) {
            updates.push(update);
        }
    }
    assembler.assertComplete();
    return updates;
}

export function decodeLiveUpdatePayload(payload: Uint8Array): {
    type: 'update';
    clientId: string;
    seq: number;
    update: Uint8Array;
    clientTransactionId: string | null;
    collaborationMessages: CollaborationMessageEnvelope[] | undefined;
} {
    if (payload.byteLength < 8) {
        throw new CollabFrameError(
            `live update header truncated (${payload.byteLength} bytes)`
        );
    }
    const view = new DataView(
        payload.buffer,
        payload.byteOffset,
        payload.byteLength
    );
    const seq = view.getInt32(0, false);
    const clientIdLen = view.getUint32(4, false);
    const updateLenOff = 8 + clientIdLen;
    if (updateLenOff + 4 > payload.byteLength) {
        throw new CollabFrameError(
            `live update clientId claims ${clientIdLen} bytes, ${payload.byteLength - 8} arrived`
        );
    }
    const clientId = utf8Decode(payload.subarray(8, updateLenOff));
    const updateLen = view.getUint32(updateLenOff, false);
    const updateStart = updateLenOff + 4;
    if (updateStart + updateLen + 4 > payload.byteLength) {
        throw new CollabFrameError(
            `live update claims ${updateLen} bytes, ${payload.byteLength - updateStart} arrived`
        );
    }
    const update = payload.subarray(updateStart, updateStart + updateLen);
    const extraLenOff = updateStart + updateLen;
    const extraLen = view.getUint32(extraLenOff, false);
    if (extraLenOff + 4 + extraLen > payload.byteLength) {
        throw new CollabFrameError(
            `live update metadata claims ${extraLen} bytes, ${payload.byteLength - extraLenOff - 4} arrived`
        );
    }
    const extraBytes = payload.subarray(
        extraLenOff + 4,
        extraLenOff + 4 + extraLen
    );
    let extra: Record<string, unknown> = {};
    if (extraLen) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(utf8Decode(extraBytes));
        } catch (error) {
            throw new CollabFrameError(
                `live update metadata is not JSON (${error instanceof Error ? error.message : String(error)})`
            );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new CollabFrameError(
                'live update metadata is not a JSON object'
            );
        }
        extra = parsed as Record<string, unknown>;
    }
    return {
        type: 'update',
        clientId,
        seq,
        update,
        clientTransactionId:
            typeof extra.clientTransactionId === 'string'
                ? extra.clientTransactionId
                : null,
        collaborationMessages: Array.isArray(extra.collaborationMessages)
            ? (extra.collaborationMessages as CollaborationMessageEnvelope[])
            : undefined
    };
}

export type LiveUpdatePayloadFields = {
    clientId: string;
    seq: number;
    update: Uint8Array;
    clientTransactionId?: string | null;
    collaborationMessages?: CollaborationMessageEnvelope[] | null;
};

function encodeLiveUpdateBuffer(
    fields: LiveUpdatePayloadFields,
    headerBytes: number
): { out: Uint8Array; payloadLen: number } {
    const extra: Record<string, unknown> = {};
    if (fields.clientTransactionId) {
        extra.clientTransactionId = fields.clientTransactionId;
    }
    if (
        Array.isArray(fields.collaborationMessages) &&
        fields.collaborationMessages.length
    ) {
        extra.collaborationMessages = fields.collaborationMessages;
    }
    const utf8 = getTextEncoder();
    const clientIdBytes = utf8.encode(String(fields.clientId || ''));
    const extraBytes = Object.keys(extra).length
        ? utf8.encode(JSON.stringify(extra))
        : new Uint8Array(0);
    const body = fields.update || new Uint8Array();
    const payloadLen =
        16 + clientIdBytes.length + body.byteLength + extraBytes.length;
    const out = new Uint8Array(headerBytes + payloadLen);
    const view = new DataView(out.buffer);
    view.setInt32(headerBytes, Number(fields.seq || 0), false);
    view.setUint32(headerBytes + 4, clientIdBytes.length, false);
    out.set(clientIdBytes, headerBytes + 8);
    const updateLenOff = headerBytes + 8 + clientIdBytes.length;
    view.setUint32(updateLenOff, body.byteLength, false);
    out.set(body, updateLenOff + 4);
    const extraLenOff = updateLenOff + 4 + body.byteLength;
    view.setUint32(extraLenOff, extraBytes.length, false);
    out.set(extraBytes, extraLenOff + 4);
    return { out, payloadLen };
}

export function encodeLiveUpdatePayload(
    fields: LiveUpdatePayloadFields
): Uint8Array {
    return encodeLiveUpdateBuffer(fields, 0).out;
}

/**
 * Wrap a LIVE_UPDATE payload in the room's length-prefixed binary frame:
 * [u32 type][u32 logId-hi][u32 logId-lo][u32 payloadLen][payload].
 * Client-originated updates carry logId 0; the room assigns the journal id.
 */
export function encodeLiveUpdateFrame(
    fields: LiveUpdatePayloadFields
): Uint8Array {
    const { out, payloadLen } = encodeLiveUpdateBuffer(fields, 16);
    const view = new DataView(out.buffer);
    view.setUint32(0, FRAME_TYPE.LIVE_UPDATE, false);
    view.setUint32(4, 0, false);
    view.setUint32(8, 0, false);
    view.setUint32(12, payloadLen, false);
    return out;
}
