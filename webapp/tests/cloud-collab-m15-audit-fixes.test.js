/**
 * Targeted regression tests for Mega-Round 15 cloud-collab audit items (#1028.1–#1028.9).
 */

const Y = require('yjs');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    catchUpCloudDocument,
    loadedDocumentLogCursor,
    resetGlyphLogCursors
} = require('../js/cloud-adapter-support');
const {
    CloudDurableWal,
    walUpdateByteLength
} = require('../js/cloud-durable-wal');
const { walRecordsReadyToRestore } = require('../js/cloud-adapter-outbox');
const {
    applyCloudOwnedData,
    patchCloudOwnedGlyphs
} = require('../js/filesystem-plugins/cloud-glyph-catalog');
const { WindowSync } = require('../js/window-sync');
const {
    encodePackBody,
    encodePackShardFrame
} = require('../js/filesystem-plugins/cloud-shard-pack');

describe('Mega-Round 15 cloud-collab audit fixes (#1028)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
        resetGlyphLogCursors();
        delete window.patchSyncEngine;
        delete window.windowRole;
        delete window.fontManager;
    });

    test('#1028.1: _catchUpFromCoreRevisionMap calls listGlyphRevisionTokens only once', () => {
        const plugin = new CloudPlugin();
        const listGlyphRevisionTokens = jest.fn(() => [
            { glyphId: 'g1', revision: 'rev-1' },
            { glyphId: 'g2', revision: 'rev-2' }
        ]);
        const bridge = {
            listGlyphRevisionTokens,
            glyphHasCatchUpRevision: jest.fn(() => true),
            hasResidentGlyphDocument: jest.fn(() => true),
            hasSparseWorkingSet: jest.fn(() => true),
            noteGlyphRevisionFetched: jest.fn(),
            glyphNameForId: jest.fn((id) => id)
        };
        plugin._activeAssetSizeBridge = bridge;
        plugin._liveSession = {
            hasSyncedLiveDocument: jest.fn(() => false),
            catchUpDocuments: jest.fn(async () => [])
        };
        plugin._glyphRevisionSnapshotReady = true;
        plugin._seenGlyphRevisions = new Map([['g1', 'rev-0']]);

        plugin._catchUpFromCoreRevisionMap(['g1']);

        expect(listGlyphRevisionTokens).toHaveBeenCalledTimes(1);
    });

    test('#1028.2: _hydratePackOnce cancels reader on mid-stream abort and preserves progress', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        const frame1 = encodePackShardFrame(
            'glyph:g1',
            new Uint8Array([1, 2, 3]),
            new Uint8Array(32)
        );
        const frame2 = encodePackShardFrame(
            'glyph:g2',
            new Uint8Array([4, 5, 6]),
            new Uint8Array(32)
        );
        const bodyBytes = encodePackBody([frame1, frame2]);

        const cancel = jest.fn(async () => undefined);
        const releaseLock = jest.fn();
        const controller = new AbortController();
        let reads = 0;
        const splitAt = bodyBytes.byteLength - frame2.byteLength;
        const reader = {
            read: jest.fn(async () => {
                reads += 1;
                if (reads === 1) {
                    return {
                        done: false,
                        value: bodyBytes.subarray(0, splitAt)
                    };
                }
                controller.abort(new DOMException('Cancelled', 'AbortError'));
                return { done: false, value: bodyBytes.subarray(splitAt) };
            }),
            cancel,
            releaseLock
        };

        const originalFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            body: { getReader: () => reader }
        }));
        try {
            const onProgress = jest.fn();
            const cursor = {
                completed: 0,
                total: 2,
                bytesCompleted: 0,
                bytesTotal: 0
            };
            await expect(
                adapter._hydratePackOnce(
                    'tok',
                    'wss://rooms.example.test/room/asset-1',
                    ['glyph:g1', 'glyph:g2'],
                    { signal: controller.signal, onProgress },
                    cursor
                )
            ).rejects.toThrow();
            expect(onProgress).toHaveBeenCalledTimes(1);
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(releaseLock).toHaveBeenCalledTimes(1);
        } finally {
            globalThis.fetch = originalFetch;
            adapter.disconnect();
        }
    });

    test('#1028.3: WindowSync glyph lookups fast-path via bridge and preserve legacy catalog fallback', () => {
        const doc = new Y.Doc();
        doc.getMap('glyph').set('name', 'A');
        const validYjsBytes = Y.encodeStateAsUpdate(doc);
        const bridgeWithHelpers = {
            windowId: 'w-main',
            glyphNameForId: jest.fn((id) => (id === 'g1' ? 'A' : null)),
            glyphDocumentIdForName: jest.fn((name) =>
                name === 'A' ? 'glyph:g1' : null
            ),
            getFontJsonSnapshot: jest.fn(() => {
                throw new Error(
                    'should not scan fontJson when bridge helper resolves'
                );
            }),
            hasResidentGlyphDocument: jest.fn(() => true),
            encodeDocumentState: jest.fn(() => validYjsBytes),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            onReadOnlyChange: jest.fn(() => () => {})
        };
        const syncFast = new WindowSync(bridgeWithHelpers, 'test-fast');
        window.windowRole = { isMainWindow: () => true };
        syncFast.broadcastDocumentCatchUp = jest.fn();

        expect(syncFast._glyphNameForId('g1')).toBe('A');
        expect(syncFast._glyphIdForName('A')).toBe('g1');
        syncFast._relayResidentGlyphs(['A']);
        expect(syncFast.broadcastDocumentCatchUp).toHaveBeenCalledWith(
            'glyph:g1',
            expect.any(Uint8Array)
        );
        syncFast.destroy();

        // Legacy format_specific['com.counterpunch.cloud'] fallback (CT-59)
        // builds the fallback map only once per _relayResidentGlyphs batch.
        const getFontJsonSnapshot = jest.fn(() => ({
            format_specific: {
                'com.counterpunch.cloud': {
                    glyphCatalog: {
                        'g-legacy-1': {
                            glyphId: 'g-legacy-1',
                            name: 'LegacyA',
                            deleted: false
                        },
                        'g-legacy-2': {
                            glyphId: 'g-legacy-2',
                            name: 'LegacyB',
                            deleted: false
                        }
                    },
                    codepointIndex: {}
                }
            }
        }));
        const bridgeLegacy = {
            windowId: 'w-main-2',
            getFontJsonSnapshot,
            hasResidentGlyphDocument: jest.fn(() => true),
            encodeDocumentState: jest.fn(() => validYjsBytes),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            onReadOnlyChange: jest.fn(() => () => {})
        };
        const syncLegacy = new WindowSync(bridgeLegacy, 'test-legacy');
        syncLegacy.broadcastDocumentCatchUpBatch = jest.fn();

        expect(syncLegacy._glyphNameForId('g-legacy-1')).toBe('LegacyA');
        getFontJsonSnapshot.mockClear();
        syncLegacy._relayResidentGlyphs(['LegacyA', 'LegacyB']);
        expect(getFontJsonSnapshot).toHaveBeenCalledTimes(2);
        expect(syncLegacy.broadcastDocumentCatchUpBatch).toHaveBeenCalledTimes(
            1
        );
        expect(
            syncLegacy.broadcastDocumentCatchUpBatch.mock.calls[0][0]
        ).toHaveLength(2);
        syncLegacy.destroy();
    });

    test('#1028.4: _syncGlyphCatchUpFromCommittedChange uses _seenGlyphRevisions cache', () => {
        const plugin = new CloudPlugin();
        const listGlyphRevisionTokens = jest.fn(() => []);
        const noteGlyphRevisionFetched = jest.fn();
        plugin._activeAssetSizeBridge = {
            listGlyphRevisionTokens,
            glyphHasCatchUpRevision: jest.fn(() => true),
            noteGlyphRevisionFetched
        };
        plugin._liveSession = {
            hasSyncedLiveDocument: jest.fn(() => true)
        };
        plugin._seenGlyphRevisions = new Map([['g1', 'rev-9']]);

        plugin._syncGlyphCatchUpFromCommittedChange([], {
            origin: 'remote',
            documentId: 'glyph:g1'
        });

        expect(listGlyphRevisionTokens).not.toHaveBeenCalled();
        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith('g1', 'rev-9');
    });

    test('#1028.5: _flushCatalogProjection skips limits fetch on pure deps edits and debounces adds/deletes', () => {
        jest.useFakeTimers();
        const plugin = new CloudPlugin();
        plugin.getCurrentAssetIdForSharing = jest.fn(() => 'asset-1');
        plugin._fetchAssetLimits = jest.fn(async () => null);
        plugin._currentFontJson = () => ({
            glyphs: [{ id: 'g1', name: 'A', codepoints: [65] }]
        });
        window.patchSyncEngine = {
            syncCloudOwnedProjection: jest.fn(),
            syncFontDepsFromFontJson: jest.fn()
        };

        // Pure deps edit: must not schedule limits fetch.
        plugin._catalogProjection = {
            kind: 'queued',
            pending: {
                catalogDirty: false,
                catalogFullRebuild: false,
                deletedGlyphIds: new Set(),
                catalogGlyphs: new Set(),
                addedGlyphIds: {},
                addedGlyphRecords: {},
                depsGlyphs: new Set(['A'])
            }
        };
        plugin._flushCatalogProjection();
        jest.advanceTimersByTime(1000);
        expect(plugin._fetchAssetLimits).not.toHaveBeenCalled();

        // Rapid adds/deletes coalesce into a single debounced fetch.
        plugin._refreshAssetLimitsAfterCatalogChange();
        plugin._refreshAssetLimitsAfterCatalogChange();
        plugin._refreshAssetLimitsAfterCatalogChange();
        expect(plugin._fetchAssetLimits).not.toHaveBeenCalled();
        jest.advanceTimersByTime(500);
        expect(plugin._fetchAssetLimits).toHaveBeenCalledTimes(1);
        expect(plugin._fetchAssetLimits).toHaveBeenCalledWith('asset-1');

        // _stopTrackingActiveAssetSize cancels a pending debounced fetch.
        plugin._refreshAssetLimitsAfterCatalogChange();
        plugin._stopTrackingActiveAssetSize();
        jest.advanceTimersByTime(1000);
        expect(plugin._fetchAssetLimits).toHaveBeenCalledTimes(1);
    });

    test('#1028.6: walUpdateByteLength reads byteLength without cloning updateBytes', () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const sliceSpy = jest.spyOn(bytes, 'slice');
        const record = {
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: 'tx-1',
            attempts: 0,
            updateBytes: bytes,
            createdAt: Date.now(),
            collaborationMessage: {
                id: 'tx-1',
                transactionId: 'tx-1',
                changes: []
            }
        };

        expect(walUpdateByteLength(record)).toBe(4);
        expect(
            walUpdateByteLength({ ...record, updateBytes: bytes.buffer })
        ).toBe(4);
        expect(sliceSpy).not.toHaveBeenCalled();

        const wal = new CloudDurableWal();
        wal._records.set('asset-1:font-core:tx-1', record);
        const ready = walRecordsReadyToRestore(wal, 'asset-1', 'font-core');
        expect(ready).toHaveLength(1);
        expect(sliceSpy).not.toHaveBeenCalled();
        wal.close();
    });

    test('#1028.7: hydrateDocumentSet per-shard transport does not multiply concurrency via _runPackSlots', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        const runPackSlotsSpy = jest.spyOn(adapter, '_runPackSlots');
        const hydratePerShardSpy = jest
            .spyOn(adapter, '_hydratePerShard')
            .mockImplementation(async (_token, _roomUrl, batch) => {
                const map = new Map();
                for (const id of batch) {
                    map.set(id, new Uint8Array([1, 2, 3]));
                }
                return map;
            });

        const result = await adapter.hydrateDocumentSet(
            'tok',
            'wss://rooms.example.test/room/asset-1',
            ['glyph:g1', 'glyph:g2', 'glyph:g3'],
            { transport: 'per-shard', maxRequests: 1 }
        );

        expect(runPackSlotsSpy).not.toHaveBeenCalled();
        expect(hydratePerShardSpy).toHaveBeenCalledTimes(3);
        expect(result.size).toBe(3);
        adapter.disconnect();
    });

    test('#1028.8: catchUpCloudDocument ignores missing X-Checkpoint-Log-Id and accumulates applied across parts', async () => {
        const docInstance = {};
        const applyDocumentCatchUp = jest
            .fn()
            .mockReturnValueOnce(true)
            .mockReturnValueOnce(false);
        const bridge = {
            hasResidentGlyphDocument: () => true,
            getDocumentInstance: () => docInstance,
            applyDocumentCatchUp
        };

        // 1) State response without X-Checkpoint-Log-Id must not record 0 or crash.
        const originalFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'X-Catch-Up': 'state' }),
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
        }));
        try {
            const ok = await catchUpCloudDocument({
                bridge,
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/asset-1',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1'
            });
            expect(ok).toBe(true);
            expect(loadedDocumentLogCursor(bridge, 'glyph:g1')).toBe(0);
        } finally {
            globalThis.fetch = originalFetch;
        }

        // 2) Multi-part binary tail response: first part applies (true), second returns false -> still succeeds, history passed once.
        applyDocumentCatchUp.mockReset();
        applyDocumentCatchUp
            .mockReturnValueOnce(true)
            .mockReturnValueOnce(false);
        const makeTailFrame = (logId, txnId, body) => {
            const txnBytes = new TextEncoder().encode(txnId);
            const payload = new Uint8Array(12 + txnBytes.length + body.length);
            const pv = new DataView(payload.buffer);
            pv.setUint32(0, 0, false);
            pv.setUint32(4, 1, false);
            pv.setUint32(8, txnBytes.length, false);
            payload.set(txnBytes, 12);
            payload.set(body, 12 + txnBytes.length);
            const frame = new Uint8Array(16 + payload.length);
            const fv = new DataView(frame.buffer);
            fv.setUint32(0, 2, false);
            fv.setUint32(4, 0, false);
            fv.setUint32(8, logId, false);
            fv.setUint32(12, payload.length, false);
            frame.set(payload, 16);
            return frame;
        };
        const makeMetaFrame = (type, logId, jsonObj) => {
            const payload = jsonObj
                ? new TextEncoder().encode(JSON.stringify(jsonObj))
                : new Uint8Array(0);
            const frame = new Uint8Array(16 + payload.length);
            const fv = new DataView(frame.buffer);
            fv.setUint32(0, type, false);
            fv.setUint32(4, 0, false);
            fv.setUint32(8, logId, false);
            fv.setUint32(12, payload.length, false);
            frame.set(payload, 16);
            return frame;
        };
        const fMeta = makeMetaFrame(1, 0, {
            collaborationMessageHistory: [{ id: 'm1', changes: [] }]
        });
        const f1 = makeTailFrame(1, 'tx-1', new Uint8Array([10, 11]));
        const f2 = makeTailFrame(2, 'tx-2', new Uint8Array([20, 21]));
        const fEnd = makeMetaFrame(3, 2, null);
        const combined = new Uint8Array(
            fMeta.length + f1.length + f2.length + fEnd.length
        );
        let off = 0;
        for (const chunk of [fMeta, f1, f2, fEnd]) {
            combined.set(chunk, off);
            off += chunk.length;
        }

        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({
                'content-type': 'application/octet-stream'
            }),
            arrayBuffer: async () => combined.buffer
        }));
        try {
            const ok = await catchUpCloudDocument({
                bridge,
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/asset-1',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1'
            });
            expect(ok).toBe(true);
            expect(applyDocumentCatchUp).toHaveBeenCalledTimes(1);
            expect(applyDocumentCatchUp.mock.calls[0][1]).toEqual([
                new Uint8Array([10, 11]),
                new Uint8Array([20, 21])
            ]);
            // The history can name writes whose rows are not in the answer, so
            // it must not reach the engine as applied (CT-74).
            expect(applyDocumentCatchUp.mock.calls[0][2]).toBeUndefined();
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    test('#1028.9: patchCloudOwnedGlyphs patches multiple glyphs in one pass', () => {
        const fontJson = {
            glyphs: [
                { id: 'id-a', name: 'A', codepoints: [65] },
                { id: 'id-b', name: 'B', codepoints: [66] }
            ]
        };
        applyCloudOwnedData(fontJson);

        // Rename A -> A.alt, update B's codepoints and add a component ref to A.alt.
        fontJson.glyphs[0].name = 'A.alt';
        fontJson.glyphs[0].codepoints = [];
        fontJson.glyphs[1].codepoints = [66, 98];
        fontJson.glyphs[1].layers = [{ shapes: [{ reference: 'A.alt' }] }];

        const owned = patchCloudOwnedGlyphs(fontJson, [
            { glyphName: 'A.alt' },
            { glyphName: 'B' }
        ]);

        expect(owned.glyphCatalog['id-a'].name).toBe('A.alt');
        expect(owned.glyphCatalog['id-a'].codepoints).toEqual([]);
        expect(owned.codepointIndex['65']).toBeUndefined();
        expect(owned.glyphCatalog['id-b'].codepoints).toEqual([66, 98]);
        expect(owned.glyphCatalog['id-b'].componentIds).toEqual(['id-a']);
        expect(owned.codepointIndex['98']).toEqual(['id-b']);
    });
});
