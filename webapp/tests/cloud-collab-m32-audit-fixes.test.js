/**
 * Mega-Round 32 Collab / Network / Storage / WAL / Live-Session audit tests
 * (#1464.1 - #1464.9).
 */
import * as Y from 'yjs';
import {
    fetchCloudDocumentStateWithLogId,
    fetchCloudShardStateBytes
} from '../js/cloud-adapter-bootstrap';
import { CloudAdapter } from '../js/cloud-adapter';
import {
    assertAndAssembleContiguousTailFrames,
    catchUpCloudDocument,
    CloudProtocolError,
    CloudRefusalError,
    CloudRoomHttpError,
    rememberLoadedDocumentLogCursor,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import {
    createTailChunkAssembler,
    CollabFrameError
} from '../js/cloud-adapter-frames';
import {
    encodePackBody,
    encodePackErrorFrame,
    PACK_MAX_SHARDS,
    spreadPackItems
} from '../js/filesystem-plugins/cloud-shard-pack';
import {
    CloudDocumentSet,
    hydrateSparseGlyphsToFixedPoint
} from '../js/filesystem-plugins/cloud-document-set';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudWalPersistError } from '../js/cloud-durable-wal';
import { hydratedShards } from './helpers/hydrated-shards';

function makeTailPayload(chunkIndex, totalChunks, txnId, blobBytes) {
    const txnBytes = new TextEncoder().encode(txnId);
    const out = new Uint8Array(12 + txnBytes.length + blobBytes.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, chunkIndex, false);
    view.setUint32(4, totalChunks, false);
    view.setUint32(8, txnBytes.length, false);
    out.set(txnBytes, 12);
    out.set(blobBytes, 12 + txnBytes.length);
    return out;
}

function encodeFrame(type, logId, payload = new Uint8Array(0)) {
    const out = new Uint8Array(16 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, type, false);
    view.setUint32(4, Math.floor(logId / 0x100000000), false);
    view.setUint32(8, logId >>> 0, false);
    view.setUint32(12, payload.byteLength, false);
    out.set(payload, 16);
    return out;
}

function streamFromChunks(chunks) {
    let index = 0;
    return {
        getReader() {
            return {
                async read() {
                    if (index >= chunks.length) {
                        return { done: true, value: undefined };
                    }
                    return { done: false, value: chunks[index++] };
                },
                releaseLock() {},
                async cancel() {}
            };
        }
    };
}

describe('Mega-Round 32 collab/storage/WAL audit fixes (#1464.1 - #1464.9)', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
        resetGlyphLogCursors();
    });

    describe('#1464.1: fetchCloudShardStateBytes retries mid-body arrayBuffer failures', () => {
        test('retries when response.arrayBuffer() throws a transient transport error', async () => {
            let calls = 0;
            globalThis.fetch = jest.fn(async () => {
                calls += 1;
                if (calls === 1) {
                    return {
                        ok: true,
                        status: 200,
                        headers: new Headers({ 'X-Checkpoint-Log-Id': '9' }),
                        arrayBuffer: async () => {
                            throw new TypeError('Failed to fetch');
                        }
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'X-Checkpoint-Log-Id': '9' }),
                    arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
                };
            });

            const state = await fetchCloudDocumentStateWithLogId({
                token: 'tok',
                roomUrl: 'wss://example.test/room',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1'
            });

            expect(calls).toBe(2);
            expect(state).toEqual({
                bytes: new Uint8Array([1, 2, 3, 4]),
                logId: 9
            });
        });

        test('returns { status: 404 } without retrying on 404', async () => {
            let calls = 0;
            globalThis.fetch = jest.fn(async () => {
                calls += 1;
                return {
                    ok: false,
                    status: 404,
                    headers: new Headers()
                };
            });

            const res = await fetchCloudShardStateBytes({
                url: 'https://example.test/room/a/shards/glyph/g1/state',
                token: 'tok',
                documentId: 'glyph:g1',
                errorPrefix: 'test'
            });

            expect(calls).toBe(1);
            expect(res).toEqual({ found: false, status: 404 });
        });
    });

    describe('#1464.2: _seedOneShard retries transient HTTP 5xx/429 responses', () => {
        test('retries 503 tail_full and succeeds on the next attempt', async () => {
            let calls = 0;
            globalThis.fetch = jest.fn(async () => {
                calls += 1;
                if (calls === 1) {
                    return {
                        ok: false,
                        status: 503,
                        text: async () => JSON.stringify({ code: 'tail_full' })
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        checkpointObjectKey: 'k1',
                        snapshotSha256: 'abc',
                        snapshotBytes: 4,
                        checkpointLogId: 1
                    })
                };
            });

            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            const row = await adapter._seedOneShard(
                'tok',
                'wss://example.test/room',
                { documentId: 'glyph:g1', bytes: new Uint8Array([1, 2, 3, 4]) },
                1,
                undefined,
                { completed: 0, total: 1, bytesCompleted: 0, bytesTotal: 4 }
            );

            expect(calls).toBe(2);
            expect(row.attestation?.shardId).toBe('glyph:g1');
            adapter.disconnect();
        });

        test('does not retry terminal refusal codes like broken_journal', async () => {
            let calls = 0;
            globalThis.fetch = jest.fn(async () => {
                calls += 1;
                return {
                    ok: false,
                    status: 500,
                    text: async () =>
                        JSON.stringify({
                            code: 'broken_journal',
                            message: 'journal unreadable'
                        })
                };
            });

            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            await expect(
                adapter._seedOneShard(
                    'tok',
                    'wss://example.test/room',
                    {
                        documentId: 'glyph:g1',
                        bytes: new Uint8Array([1, 2, 3, 4])
                    },
                    1,
                    undefined,
                    { completed: 0, total: 1, bytesCompleted: 0, bytesTotal: 4 }
                )
            ).rejects.toBeInstanceOf(CloudRefusalError);
            expect(calls).toBe(1);
            adapter.disconnect();
        });
    });

    describe('#1464.3: _hydratePackOnce preserves structured error codes on PACK_FRAME_TYPE.ERROR', () => {
        test('throws CloudRefusalError without retrying when PACK_FRAME_TYPE.ERROR carries broken_journal code', async () => {
            let calls = 0;
            const errorBody = encodePackBody([
                encodePackErrorFrame({
                    error: 'Storage unavailable',
                    code: 'broken_journal',
                    status: 500,
                    shardId: 'glyph:g1'
                })
            ]);
            globalThis.fetch = jest.fn(async () => {
                calls += 1;
                return {
                    ok: true,
                    status: 200,
                    body: streamFromChunks([errorBody])
                };
            });

            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            await expect(
                adapter._hydratePack(
                    'tok',
                    'wss://example.test/room',
                    ['glyph:g1'],
                    undefined,
                    { completed: 0, total: 1, bytesCompleted: 0, bytesTotal: 0 }
                )
            ).rejects.toBeInstanceOf(CloudRefusalError);
            expect(calls).toBe(1);
            adapter.disconnect();
        });

        test('throws CloudRoomHttpError with retryable:false without retrying', async () => {
            let calls = 0;
            const errorBody = encodePackBody([
                encodePackErrorFrame({
                    error: 'Bad shard request',
                    code: 'invalid_shard',
                    status: 400,
                    retryable: false,
                    shardId: 'glyph:g1'
                })
            ]);
            globalThis.fetch = jest.fn(async () => {
                calls += 1;
                return {
                    ok: true,
                    status: 200,
                    body: streamFromChunks([errorBody])
                };
            });

            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            await expect(
                adapter._hydratePack(
                    'tok',
                    'wss://example.test/room',
                    ['glyph:g1'],
                    undefined,
                    { completed: 0, total: 1, bytesCompleted: 0, bytesTotal: 0 }
                )
            ).rejects.toBeInstanceOf(CloudRoomHttpError);
            expect(calls).toBe(1);
            adapter.disconnect();
        });
    });

    describe('#1464.4: spreadPackItems clamps lane item cap to PACK_MAX_SHARDS', () => {
        test('never places more than PACK_MAX_SHARDS items in one lane even when maxItems exceeds it', () => {
            const items = Array.from(
                { length: PACK_MAX_SHARDS + 10 },
                (_, i) => ({ id: i, size: 10 })
            );
            const batches = spreadPackItems(
                items,
                (item) => item.size,
                PACK_MAX_SHARDS + 50,
                100 * 1024 * 1024,
                1
            );
            expect(batches.length).toBeGreaterThanOrEqual(2);
            for (const batch of batches) {
                expect(batch.length).toBeLessThanOrEqual(PACK_MAX_SHARDS);
            }
        });
    });

    describe('#1464.5: hydrateSparseGlyphsToFixedPoint caches depsMap edges and unregisters observeDeep', () => {
        test('reads depsMap once across multi-pass hydration and unobserves in finally', async () => {
            const set = new CloudDocumentSet();
            const depsMap = set.depsDoc.getMap('deps');
            const observeSpy = jest.spyOn(set.depsDoc, 'on');
            const unobserveSpy = jest.spyOn(set.depsDoc, 'off');
            const getSpy = jest.spyOn(depsMap, 'get');

            const makeGlyphBytes = (glyphId, name, componentName) => {
                const doc = new Y.Doc();
                const map = doc.getMap('glyph');
                map.set('id', glyphId);
                map.set('name', name);
                const layers = new Y.Array();
                const layer = new Y.Map();
                layer.set('id', 'l1');
                layer.set('width', 500);
                const shapes = new Y.Array();
                if (componentName) {
                    const comp = new Y.Map();
                    comp.set('reference', componentName);
                    shapes.push([comp]);
                }
                layer.set('shapes', shapes);
                layers.push([layer]);
                map.set('layers', layers);
                const bytes = Y.encodeStateAsUpdate(doc);
                doc.destroy();
                return bytes;
            };

            const bytesByDoc = new Map([
                ['glyph:g1', makeGlyphBytes('g1', 'Agrave', 'A')],
                ['glyph:g2', makeGlyphBytes('g2', 'A', null)]
            ]);

            const result = await hydrateSparseGlyphsToFixedPoint({
                documentSet: set,
                coreJson: {
                    glyphCatalog: {
                        g1: { glyphId: 'g1', name: 'Agrave', codepoints: [] },
                        g2: { glyphId: 'g2', name: 'A', codepoints: [] }
                    }
                },
                catalogIds: ['g1', 'g2'],
                seedIds: ['g1'],
                catalog: [
                    { glyphId: 'g1', name: 'Agrave' },
                    { glyphId: 'g2', name: 'A' }
                ],
                fetchGlyphs: async (docIds) =>
                    hydratedShards(docIds.map((id) => [id, bytesByDoc.get(id)]))
            });

            expect(result.fetchPasses).toEqual([['g1'], ['g2']]);
            // observeDeep registered once and cleaned up in finally
            expect(observeSpy).toHaveBeenCalledTimes(1);
            expect(unobserveSpy).toHaveBeenCalledTimes(1);
            // readFontDepsIndex reads 'edges' and 'sourceRevision' once (2 get calls total across 3 planFromLiveEdges passes)
            expect(getSpy).toHaveBeenCalledTimes(2);
            set.destroy();
        });
    });

    describe('#1464.6: _flushPendingOutboundUpdates avoids ACK timer churn and stale timer on send failure', () => {
        test('arms ACK timer only once per batch and leaves no timer armed if ws.send throws', () => {
            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._bridge = {};
            adapter._clientId = 'c1';
            adapter._wal = {
                transactionIdsFor: () => new Set(['tx1', 'tx2']),
                isHeldStaged: () => false,
                hasPendingDependencies: () => false,
                pendingCount: 2,
                health: 'ready'
            };

            const armSpy = jest.spyOn(adapter, '_armOutboundAckTimeout');

            // Case 1: ws.send throws on first packet -> timer never armed.
            adapter._ws = {
                readyState: 1,
                send: () => {
                    throw new Error('socket closed');
                }
            };
            adapter._pendingOutboundPackets = [
                {
                    update: new Uint8Array([1]),
                    clientTransactionId: 'tx1',
                    collaborationMessage: { changes: [] },
                    envelopeFitted: true
                }
            ];
            adapter._outboundFlushScheduled = true;
            adapter._flushPendingOutboundUpdates();
            expect(armSpy).not.toHaveBeenCalled();
            expect(adapter._outboundAckTimer).toBeNull();

            // Case 2: 2 packets succeed -> _armOutboundAckTimeout called once, not twice.
            adapter._ws = {
                readyState: 1,
                send: jest.fn(),
                close: jest.fn()
            };
            adapter._pendingOutboundPackets = [
                {
                    update: new Uint8Array([1]),
                    clientTransactionId: 'tx1',
                    collaborationMessage: { changes: [] },
                    envelopeFitted: true
                },
                {
                    update: new Uint8Array([2]),
                    clientTransactionId: 'tx2',
                    collaborationMessage: { changes: [] },
                    envelopeFitted: true
                }
            ];
            adapter._outboundFlushScheduled = true;
            adapter._flushPendingOutboundUpdates();
            expect(armSpy).toHaveBeenCalledTimes(1);
            expect(adapter._outboundAckTimer).not.toBeNull();
            adapter.disconnect();
        });
    });

    describe('#1464.7: catchUpCloudDocument refreshes resident state after unload mid-fetch', () => {
        test('does not falsely return true on empty tail when glyph was unloaded during first fetch', async () => {
            const docInstance = new Y.Doc();
            let residentNow = true;
            const bridge = {
                hasResidentGlyphDocument: () => residentNow,
                getDocumentInstance: () => (residentNow ? docInstance : null),
                applyDocumentCatchUp: jest.fn(() => true),
                glyphHasCatchUpRevision: () => false
            };
            rememberLoadedDocumentLogCursor(bridge, 'glyph:g1', 5, 'test');

            const terminalFrame = encodeFrame(3, 5);
            let calls = 0;
            globalThis.fetch = jest.fn(async (url) => {
                if (String(url).includes('/state')) {
                    return {
                        ok: false,
                        status: 404,
                        headers: new Headers(),
                        text: async () => ''
                    };
                }
                calls += 1;
                if (calls === 1) {
                    // Simulate glyph unloaded while first fetch was in flight.
                    residentNow = false;
                }
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({
                        'content-type': 'application/octet-stream'
                    }),
                    arrayBuffer: async () => terminalFrame.buffer
                };
            });

            const ok = await catchUpCloudDocument({
                bridge,
                token: 'tok',
                roomUrl: 'wss://example.test/room',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                maxAttempts: 2,
                wait: async () => {}
            });

            expect(calls).toBe(2);
            expect(ok).toBe(false);
        });
    });

    describe('#1464.8: stageHeldUpdate names the row it replaces, and leaves it on the device on CloudWalPersistError', () => {
        test('hands replaceId to the WAL and rethrows CloudWalPersistError when IDB persist fails', async () => {
            const dropped = [];
            const fakeWal = {
                health: 'ready',
                isLoaded: true,
                pendingCount: 0,
                load: async () => [],
                getRecord: () => undefined,
                holdStaged: jest.fn(),
                releaseStaged: jest.fn(),
                append: jest.fn(async () => {
                    throw new CloudWalPersistError(new Error('IDB full'));
                }),
                acknowledgeMany: jest.fn(async (_assetId, _docId, ids) => {
                    dropped.push(...ids);
                }),
                close: jest.fn()
            };
            const session = new CloudLiveSession({
                assetId: 'asset-1',
                token: 'tok',
                roomUrl: 'wss://example.test/room',
                websiteBaseUrl: 'https://example.test',
                bridge: {
                    onLocalUpdate: () => () => {}
                },
                wal: fakeWal
            });
            session._wal = fakeWal;

            const envelope = {
                transactionId: 'tx-new',
                timestamp: Date.now(),
                source: 'local',
                windowId: 'w1',
                label: 'Move',
                summary: 'Move',
                changes: [],
                metadata: {
                    historyItemId: 'h1',
                    historyAction: 'edit',
                    undoScope: 'glyph',
                    changedGlyphNames: ['A'],
                    changedLayerIds: [],
                    workerReplayTargets: []
                }
            };

            await expect(
                session.stageHeldUpdate(
                    new Uint8Array([1, 2, 3]),
                    envelope,
                    'glyph:g1',
                    'tx-old'
                )
            ).rejects.toBeInstanceOf(CloudWalPersistError);

            // The WAL takes the old row out of its memory, and deletes it
            // from the device only once the longer row is stored.
            expect(fakeWal.append.mock.calls[0][1]).toBe('tx-old');
            expect(dropped).toEqual([]);
            session.disconnect();
        });
    });

    describe('#1464.9: shared tail chunk assembler preserves CollabFrameError and CloudProtocolError', () => {
        test('reassembles multi-chunk transactions and throws the right error classes on mismatches', () => {
            const p0 = makeTailPayload(0, 2, 'tx1', new Uint8Array([10, 20]));
            const p1 = makeTailPayload(1, 2, 'tx1', new Uint8Array([30, 40]));
            const validFrames = [
                { type: 2, logId: 1, payload: p0 },
                { type: 2, logId: 2, payload: p1 }
            ];

            const assemble = (frames) => {
                const a = createTailChunkAssembler({ assemble: true });
                const out = [];
                for (const f of frames) {
                    const u = a.push(f);
                    if (u) out.push(u);
                }
                a.assertComplete();
                return out;
            };
            expect(assemble(validFrames)).toEqual([
                new Uint8Array([10, 20, 30, 40])
            ]);
            expect(
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    validFrames,
                    0,
                    2
                )
            ).toEqual([new Uint8Array([10, 20, 30, 40])]);

            const mismatchFrames = [
                { type: 2, logId: 1, payload: p0 },
                {
                    type: 2,
                    logId: 2,
                    payload: makeTailPayload(1, 3, 'tx1', new Uint8Array([30]))
                }
            ];
            expect(() => assemble(mismatchFrames)).toThrow(CollabFrameError);
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    mismatchFrames,
                    0,
                    2
                )
            ).toThrow(CloudProtocolError);

            const incompleteFrames = [{ type: 2, logId: 1, payload: p0 }];
            expect(() => assemble(incompleteFrames)).toThrow(CollabFrameError);
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    incompleteFrames,
                    0,
                    1
                )
            ).toThrow(CloudProtocolError);
        });
    });
});
