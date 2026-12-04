/**
 * Mega-Round 41 collab transport / WAL / catch-up / open / save-as audit fixes.
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import {
    canReuseRoomToken,
    catchUpCloudDocument,
    CloudRefusalError,
    CloudRoomHttpError,
    isRetryablePackTransportError,
    parseRetryAfterMs
} from '../js/cloud-adapter-support';
import { unsentRowIsIntegrated } from '../js/cloud-adapter-wal-restore';
import { fetchCloudShardStateBytes } from '../js/cloud-adapter-bootstrap';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import {
    encodePackBody,
    encodePackShardFrame
} from '../js/filesystem-plugins/cloud-shard-pack';
import {
    COLLAB_PROTOCOL_VERSION,
    REQUIRED_CLOUD_COLLAB_CAPABILITIES
} from '../js/filesystem-plugins/cloud-collab-capabilities';
import { planOutboundParts } from '../js/cloud-adapter-outbound-parts';
import { MAX_YJS_PACKET_BYTES } from '../js/generated/collab-protocol-limits';

function makeJwtWithExpAndRole(expMs, role = 'editor') {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(JSON.stringify({ exp: expMs, role })).toString(
        'base64url'
    );
    return `${header}.${payload}.sig`;
}

function encodeFrame(type, logId, payload) {
    const out = new Uint8Array(16 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, type, false);
    view.setUint32(4, Math.floor(logId / 0x100000000), false);
    view.setUint32(8, logId >>> 0, false);
    view.setUint32(12, payload.byteLength, false);
    out.set(payload, 16);
    return out;
}

function encodeTailChunkPayload(transactionId, blob) {
    const txnBytes = new TextEncoder().encode(transactionId);
    const out = new Uint8Array(12 + txnBytes.byteLength + blob.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0, false);
    view.setUint32(4, 1, false);
    view.setUint32(8, txnBytes.byteLength, false);
    out.set(txnBytes, 12);
    out.set(blob, 12 + txnBytes.byteLength);
    return out;
}

function concatBytes(parts) {
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    return out;
}

describe('Mega-Round 41 collab audit fixes', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test('#1934.2: unsentRowIsIntegrated returns false when structs are present but DeleteSet is still live', () => {
        const source = new Y.Doc();
        source.getMap('glyph').set('a', 1);
        source.getMap('glyph').set('b', 2);
        const base = Y.encodeStateAsUpdate(source);
        const svBefore = Y.encodeStateVector(source);

        // Edit inserts 'c' AND deletes 'a' in one transaction.
        source.transact(() => {
            source.getMap('glyph').set('c', 3);
            source.getMap('glyph').delete('a');
        });
        const fullDelta = Y.encodeStateAsUpdate(source, svBefore);

        // Simulate a mid-part crash: room state has the inserted struct 'c'
        // but NOT the deletion of 'a'.
        const decoded = Y.decodeUpdate(fullDelta);
        const structsOnlyDoc = new Y.Doc();
        Y.applyUpdate(structsOnlyDoc, base);
        const structsOnlyUpdate = Y.encodeStateAsUpdate(
            (() => {
                const tmp = new Y.Doc();
                Y.applyUpdate(tmp, base);
                Y.applyUpdate(tmp, fullDelta);
                // Reconstruct a doc holding base + inserted 'c' without deleting 'a'
                // by applying the struct from decoded directly into a fresh doc?
                // Simpler: build an update that only encodes the structs without ds.
                return tmp;
            })()
        );
        expect(structsOnlyUpdate.byteLength).toBeGreaterThan(0);

        // Directly test with a doc that has base + 'c' (via applying fullDelta
        // then verifying) vs a doc where 'a' is NOT deleted:
        const target = new Y.Doc();
        Y.applyUpdate(target, base);
        // Manually strip the DeleteSet by creating an update with empty ds
        // using Y.encodeUpdateV2? Easier: apply a custom update that has
        // structs from `decoded.structs` and empty ds, OR verify that after
        // applying `fullDelta` it IS integrated, and when we un-delete the
        // target item's `deleted` flag it is NOT integrated.
        Y.applyUpdate(target, fullDelta);
        expect(unsentRowIsIntegrated(target, fullDelta)).toBe(true);

        // Flip the deleted struct back to live (simulating leading part landed
        // without final DeleteSet part).
        const clientStructs = target.store.clients.get(source.clientID);
        const deletedStruct = clientStructs.find((s) => s.deleted);
        expect(deletedStruct).toBeDefined();
        deletedStruct.deleted = false;
        expect(unsentRowIsIntegrated(target, fullDelta)).toBe(false);
    });

    test('#1934.1: catchUpCloudDocument merges contiguous tail parts into one applyDocumentCatchUp call', async () => {
        const d = new Y.Doc();
        d.getMap('glyph').set('name', 'A');
        const base = Y.encodeStateAsUpdate(d);
        const sv0 = Y.encodeStateVector(d);
        d.getMap('glyph').set('part1', 1);
        const u1 = Y.encodeStateAsUpdate(d, sv0);
        const sv1 = Y.encodeStateVector(d);
        d.getMap('glyph').set('part2', 2);
        const u2 = Y.encodeStateAsUpdate(d, sv1);

        const bodyBytes = concatBytes([
            encodeFrame(2, 1, encodeTailChunkPayload('tx-1', u1)),
            encodeFrame(2, 2, encodeTailChunkPayload('tx-2', u2)),
            encodeFrame(3, 2, new Uint8Array(0))
        ]);

        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers({
                'content-type': 'application/octet-stream'
            }),
            arrayBuffer: async () => bodyBytes.buffer.slice(0)
        });

        const appliedUpdates = [];
        const targetDoc = new Y.Doc();
        Y.applyUpdate(targetDoc, base);
        const bridge = {
            getDocumentInstance: () => targetDoc,
            hasResidentGlyphDocument: () => true,
            applyDocumentCatchUp: (_docId, bytes) => {
                appliedUpdates.push(bytes);
                Y.applyUpdate(targetDoc, bytes);
                return true;
            }
        };

        const ok = await catchUpCloudDocument({
            bridge,
            token: 'tok',
            roomUrl: 'https://rooms.example',
            websiteBaseUrl: 'https://site.example',
            assetId: 'asset-1',
            documentId: 'glyph:g1'
        });

        expect(ok).toBe(true);
        expect(appliedUpdates).toHaveLength(1);
        expect(targetDoc.getMap('glyph').get('part1')).toBe(1);
        expect(targetDoc.getMap('glyph').get('part2')).toBe(2);
    });

    test('#1930.3: catchUpCloudDocument stops immediately on non-transient 4xx and terminal 409 refusals', async () => {
        // 1. Non-transient 400 fails on first attempt (no 8x retry).
        const fetch400 = jest.fn().mockResolvedValue({
            ok: false,
            status: 400,
            headers: new Headers(),
            text: async () =>
                JSON.stringify({ code: 'bad_request', retryable: false })
        });
        global.fetch = fetch400;
        await expect(
            catchUpCloudDocument({
                bridge: { hasResidentGlyphDocument: () => true },
                token: 'tok',
                roomUrl: 'https://rooms.example',
                websiteBaseUrl: 'https://site.example',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                wait: async () => {}
            })
        ).rejects.toBeInstanceOf(CloudRoomHttpError);
        expect(fetch400).toHaveBeenCalledTimes(1);

        // 2. 409 with terminal refusal (`broken_journal`) throws CloudRefusalError immediately.
        const fetch409Refusal = jest.fn().mockResolvedValue({
            ok: false,
            status: 409,
            headers: new Headers(),
            text: async () => JSON.stringify({ code: 'broken_journal' })
        });
        global.fetch = fetch409Refusal;
        await expect(
            catchUpCloudDocument({
                bridge: { hasResidentGlyphDocument: () => true },
                token: 'tok',
                roomUrl: 'https://rooms.example',
                websiteBaseUrl: 'https://site.example',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                wait: async () => {}
            })
        ).rejects.toBeInstanceOf(CloudRefusalError);
        expect(fetch409Refusal).toHaveBeenCalledTimes(1);
    });

    test('#1930.1 + #1934.4: WS auth-error and bootstrap 401/403 set _staleAccessPending to force token refresh', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.example',
            documentId: 'font-core'
        });
        const ws = { close: jest.fn(), readyState: 1 };
        adapter._ws = ws;
        adapter._handleMessage(
            JSON.stringify({
                type: 'auth-error',
                code: 'token_expired',
                message: 'Token expired'
            })
        );
        expect(adapter.isStaleAccessPending).toBe(true);
        adapter.disconnect();

        // R2 bootstrap 401 inside _reconnectDirectConnection also sets _staleAccessPending.
        const refreshCalls = [];
        const adapter2 = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.example',
            documentId: 'font-core',
            refreshCredentials: async (opts) => {
                refreshCalls.push(opts);
                return {
                    token: makeJwtWithExpAndRole(Date.now() + 300_000),
                    roomUrl: 'wss://rooms.example/room/asset-1/shards/font-core'
                };
            }
        });
        adapter2._bridge = {};
        adapter2._directConnection = {
            token: makeJwtWithExpAndRole(Date.now() + 300_000),
            roomUrl: 'wss://rooms.example/room/asset-1/shards/font-core'
        };
        adapter2._scheduleReconnect = jest.fn();
        adapter2._connectWithCredentials = jest.fn().mockRejectedValue(
            new CloudRoomHttpError('R2 bootstrap failed: 401', {
                status: 401
            })
        );
        await adapter2._reconnectDirectConnection();
        expect(adapter2.isStaleAccessPending).toBe(true);
        expect(refreshCalls[0]).toEqual({ force: false });
        adapter2.disconnect();
    });

    test('#1934.3: HTTP 401 during seedRequired room reseed is non-terminal and sets _staleAccessPending', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.example',
            documentId: 'font-core'
        });
        const ws = { close: jest.fn(), send: jest.fn(), readyState: 1 };
        adapter._ws = ws;
        adapter._directConnection = {
            token: 'old-tok',
            roomUrl: 'wss://rooms.example/room/asset-1/shards/font-core'
        };
        adapter._seedRoomViaHttp = jest
            .fn()
            .mockRejectedValue(new Error('seed failed: 401 Unauthorized'));
        adapter._requestGlyphRevisions = jest.fn();
        adapter._startLiveness = jest.fn();

        adapter._handleMessage(
            JSON.stringify({
                type: 'auth-ok',
                clientId: 'c1',
                roomSchemaVersion: COLLAB_PROTOCOL_VERSION,
                capabilities: REQUIRED_CLOUD_COLLAB_CAPABILITIES,
                seedRequired: true
            })
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(adapter.isStaleAccessPending).toBe(true);
        expect(adapter._pendingTerminalCloseDetail).toBeNull();
        expect(ws.close).toHaveBeenCalledWith(4000, 'http-seed-failed');
        adapter.disconnect();
    });

    test('#1930.2: editor->viewer demotion on token refresh invokes onReadOnly and onWriteAccessLost(0) with empty outbox', async () => {
        const onReadOnly = jest.fn();
        const onWriteAccessLost = jest.fn();
        const editorToken = makeJwtWithExpAndRole(
            Date.now() + 300_000,
            'editor'
        );
        const viewerToken = makeJwtWithExpAndRole(
            Date.now() + 300_000,
            'viewer'
        );
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.example',
            token: editorToken,
            roomUrl: 'https://rooms.example',
            bridge: {},
            onReadOnly,
            onWriteAccessLost,
            refreshCredentials: async () => ({
                token: viewerToken,
                roomUrl: 'https://rooms.example'
            })
        });
        const refreshed = await session._refreshCredentialsOnce({
            force: true
        });
        expect(refreshed).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(onReadOnly).toHaveBeenCalledTimes(1);
        expect(onWriteAccessLost).toHaveBeenCalledWith(0);
        session.disconnect();
    });

    test('#1930.5: parseRetryAfterMs parses seconds and HTTP-date and fetchCloudShardStateBytes honors Retry-After', async () => {
        expect(
            parseRetryAfterMs(new Headers({ 'Retry-After': '3' }), 15_000)
        ).toBe(3000);
        expect(
            parseRetryAfterMs(new Headers({ 'Retry-After': '999' }), 15_000)
        ).toBe(15_000);
        const now = Date.UTC(2026, 0, 1, 0, 0, 0);
        const dateStr = new Date(now + 4000).toUTCString();
        expect(
            parseRetryAfterMs(
                new Headers({ 'Retry-After': dateStr }),
                15_000,
                now
            )
        ).toBe(4000);
        expect(parseRetryAfterMs(new Headers())).toBeNull();

        let calls = 0;
        global.fetch = jest.fn().mockImplementation(async () => {
            calls += 1;
            if (calls === 1) {
                return {
                    ok: false,
                    status: 429,
                    headers: new Headers({ 'Retry-After': '0' }),
                    text: async () => JSON.stringify({ code: 'rate_limit' })
                };
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'X-Checkpoint-Log-Id': '5' }),
                arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
            };
        });
        const result = await fetchCloudShardStateBytes({
            url: 'https://rooms.example/room/a/shards/font-core/state',
            token: 'tok',
            documentId: 'font-core',
            errorPrefix: 'test'
        });
        expect(result.found).toBe(true);
        expect(calls).toBe(2);
    });

    test('#1930.6: empty non-missing pack shard is recorded in missingShards so retries do not re-request it', async () => {
        const emptyFrame = encodePackShardFrame(
            'glyph:empty',
            new Uint8Array(0),
            new Uint8Array(32)
        );
        const packBody = encodePackBody([emptyFrame]);
        let delivered = false;
        const stream = {
            getReader() {
                return {
                    async read() {
                        if (!delivered) {
                            delivered = true;
                            return { done: false, value: packBody };
                        }
                        return { done: true, value: undefined };
                    },
                    releaseLock() {}
                };
            }
        };
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: stream
        });
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.example'
        });
        const missingShards = new Set();
        const accumulated = new Map();
        await adapter._hydratePackOnce(
            'tok',
            'https://rooms.example',
            ['glyph:empty'],
            undefined,
            { completed: 0, total: 1, bytesCompleted: 0, bytesTotal: 0 },
            new Set(),
            accumulated,
            missingShards
        );
        expect(missingShards.has('glyph:empty')).toBe(true);
        adapter.disconnect();
    });

    test('#1930.8: unified isRetryablePackTransportError and canReuseRoomToken', () => {
        expect(
            isRetryablePackTransportError(
                new Error('Worker exceededMemory (1102)'),
                { callerAborted: false, attempt: 0, maxAttempts: 3 }
            )
        ).toBe(true);
        expect(
            isRetryablePackTransportError(
                new CloudRefusalError('glyph:a', { code: 'broken_journal' }),
                { callerAborted: false, attempt: 0, maxAttempts: 3 }
            )
        ).toBe(false);
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        expect(
            isRetryablePackTransportError(abortErr, {
                callerAborted: false,
                attempt: 0,
                maxAttempts: 3
            })
        ).toBe(false);
        const timeoutErr = new Error('signal timed out');
        timeoutErr.name = 'TimeoutError';
        expect(
            isRetryablePackTransportError(timeoutErr, {
                callerAborted: false,
                attempt: 0,
                maxAttempts: 3,
                maxTimeoutAttempts: 1
            })
        ).toBe(true);
        expect(
            isRetryablePackTransportError(timeoutErr, {
                callerAborted: false,
                attempt: 1,
                maxAttempts: 3,
                maxTimeoutAttempts: 1
            })
        ).toBe(false);

        const freshJwt = makeJwtWithExpAndRole(Date.now() + 300_000);
        const expiringJwt = makeJwtWithExpAndRole(Date.now() + 10_000);
        expect(canReuseRoomToken(freshJwt)).toBe(true);
        expect(canReuseRoomToken(expiringJwt)).toBe(false);
        // CT-169: non-JWT mock tokens are reused when reuseNonJwt: true (save-as),
        // and refreshed when reuseNonJwt is omitted/false (open / live session).
        expect(
            canReuseRoomToken('opaque-mock-token', 120_000, {
                reuseNonJwt: true
            })
        ).toBe(true);
        expect(canReuseRoomToken('opaque-mock-token', 120_000)).toBe(false);
    });

    test('#1930.4: _disconnectCurrent aborts hydration signal and _postAssetJsonWithRetry passes syncSignal to fetch', async () => {
        const plugin = new CloudPlugin();
        const abortController = new AbortController();
        plugin._overviewHydrationState = {
            kind: 'hydrating',
            generation: plugin._hydrationGeneration,
            promise: new Promise(() => {}),
            queued: [],
            abortController
        };
        const hydrationSignal = plugin._getHydrationAbortSignal();
        expect(hydrationSignal.aborted).toBe(false);
        plugin._disconnectCurrent();
        expect(hydrationSignal.aborted).toBe(true);

        let capturedSignal = null;
        global.fetch = jest.fn().mockImplementation((_url, init) => {
            capturedSignal = init?.signal ?? null;
            return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () =>
                    reject(new Error('aborted'))
                );
            });
        });
        const pending = plugin._postAssetJsonWithRetry(
            'asset-1',
            '/layout-rooms',
            { live: [] },
            { attempts: 1, retryDelayMs: 10, logLabel: 'test' }
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(capturedSignal).not.toBeNull();
        expect(capturedSignal.aborted).toBe(false);
        plugin._disconnectCurrent();
        expect(capturedSignal.aborted).toBe(true);
        await expect(pending).resolves.toBe(false);
    });

    test('#2050: planOutboundParts omits glyphRevision on leading parts and preserves it on the final part', () => {
        const doc = new Y.Doc();
        const map = doc.getMap('glyph');
        const chunkLen = Math.ceil(MAX_YJS_PACKET_BYTES * 0.45);
        doc.transact(() => {
            map.set('k1', 'a'.repeat(chunkLen));
            map.set('k2', 'b'.repeat(chunkLen));
            map.set('k3', 'c'.repeat(chunkLen));
        });
        const update = Y.encodeStateAsUpdate(doc);
        expect(update.byteLength).toBeGreaterThanOrEqual(MAX_YJS_PACKET_BYTES);

        const envelope = {
            version: 1,
            windowId: 'win-1',
            transactionId: 'tx-parted-1',
            timestamp: Date.now(),
            source: 'local',
            label: 'Edit',
            summary: 'Edit',
            glyphRevision: 'win-1:160',
            metadata: {
                historyItemId: 'h1',
                historyAction: 'commit',
                undoScope: 'glyph',
                changedGlyphNames: ['A'],
                changedLayerIds: [],
                workerReplayTargets: []
            },
            changes: []
        };
        const parts = planOutboundParts({
            update,
            collaborationMessage: envelope,
            clientTransactionId: 'tx-parted-1'
        });
        expect(parts).not.toBeNull();
        expect(parts.length).toBeGreaterThanOrEqual(2);
        for (let i = 0; i < parts.length - 1; i += 1) {
            expect(parts[i].collaborationMessage.glyphRevision).toBeUndefined();
            expect(parts[i].collaborationMessage.part).toEqual({
                of: expect.any(String),
                index: i,
                total: parts.length
            });
        }
        const last = parts[parts.length - 1];
        expect(last.collaborationMessage.glyphRevision).toBe('win-1:160');
        expect(last.collaborationMessage.part).toBeUndefined();
    });
});
