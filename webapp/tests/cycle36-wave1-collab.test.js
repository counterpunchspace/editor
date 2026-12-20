import { catchUpCloudDocument } from '../js/cloud-adapter-support';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { CloudLiveSession } from '../js/cloud-live-session';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    COMPACT_REPLAY_JSON_THRESHOLD_BYTES,
    isCompactReplayJsonValue
} from '../js/change-log';
import { isOverviewOutlineUnaffectedEntry } from '../js/committed-change-policy';

describe('Cycle 36 Wave 1 — Collab, Speed & Memory Fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('CT-144: catchUpCloudDocument with forceBody fetches /state directly and never short-circuits on empty /live tail', async () => {
        const fetchedUrls = [];
        const origFetch = global.fetch;
        global.fetch = jest.fn(async (url) => {
            const s = String(url);
            fetchedUrls.push(s);
            if (s.includes('/state')) {
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => null },
                    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
                };
            }
            return {
                ok: true,
                status: 200,
                headers: {
                    get: (k) =>
                        k.toLowerCase() === 'x-tail-high-water' ? '5' : null
                },
                arrayBuffer: async () => new ArrayBuffer(0)
            };
        });
        try {
            const appliedStates = [];
            const fakeBridge = {
                hasResidentGlyphDocument: () => true,
                getDocumentInstance: () => ({ id: 1 }),
                getGlyphLogCursor: () => 5,
                setGlyphLogCursor: jest.fn(),
                applyDocumentCatchUp: jest.fn((_docId, bytes) => {
                    appliedStates.push(bytes);
                    return true;
                }),
                glyphHasCatchUpRevision: () => true,
                isEmptyGlyphDocument: () => true,
                isDeletedGlyphDocument: () => false,
                isTombstonedGlyphDocument: () => false
            };

            const ok = await catchUpCloudDocument({
                roomUrl: 'https://rooms.example/room/asset-1',
                token: 'tok',
                documentId: 'glyph:g-force',
                bridge: fakeBridge,
                forceBody: true,
                maxAttempts: 1
            });
            expect(ok).toBe(true);
            expect(fetchedUrls.some((u) => u.includes('/state'))).toBe(true);
            expect(fetchedUrls.some((u) => u.includes('/live'))).toBe(false);
            expect(appliedStates.length).toBe(1);
        } finally {
            global.fetch = origFetch;
        }
    });

    test('CT-145: CloudPlugin.stageHeldCloudUpdate forwards 5th dependsOn argument to session.stageHeldUpdate', async () => {
        const plugin = Object.create(CloudPlugin.prototype);
        const stageHeldUpdate = jest.fn(async () => true);
        plugin._routeOutboxWrite = jest.fn((_docId, fn) =>
            fn({ stageHeldUpdate })
        );
        const update = new Uint8Array([1, 2]);
        const env = { clientTransactionId: 'tx-1' };
        const res = await plugin.stageHeldCloudUpdate(
            update,
            env,
            'glyph:g-1',
            'prev-tx',
            ['font-core']
        );
        expect(res).toBe(true);
        expect(stageHeldUpdate).toHaveBeenCalledWith(
            update,
            env,
            'glyph:g-1',
            'prev-tx',
            ['font-core']
        );
    });

    test('CT-146: _enqueueDependentPublish serializes behind _inWalOrder when _queueHttpPacket returns null (duplicate)', async () => {
        const session = Object.create(CloudLiveSession.prototype);
        session._wal = { health: 'ready' };
        session._queueHttpPacket = jest.fn(() => null);
        const inWalOrderSpy = jest.fn((_docId, _txId, fn) => fn());
        session._inWalOrder = inWalOrderSpy;

        const durable = await session._enqueueDependentPublish(
            'glyph:g-dup',
            new Uint8Array([1, 2]),
            { clientTransactionId: 'tx-dup' }
        );
        expect(inWalOrderSpy).toHaveBeenCalledTimes(1);
        expect(durable).toBe(true);

        session._wal = { health: 'degraded' };
        const degraded = await session._enqueueDependentPublish(
            'glyph:g-dup',
            new Uint8Array([1, 2]),
            { clientTransactionId: 'tx-dup' }
        );
        expect(degraded).toBe(false);
    });

    test('PM-304: _syncTopLevelFontKeyFromYDoc reports catalogMutatedGlyphs=false for metadata-only catalog sync and true when tombstoning a modeled glyph', () => {
        const engine = new PatchSyncEngine();
        try {
            const fontData = {
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: 'Regular', location: {} }],
                glyphs: [
                    {
                        id: 'g-1',
                        name: 'a',
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    }
                ],
                glyphCatalog: {
                    'g-1': { name: 'a', codepoints: [97] }
                }
            };
            engine.initFromJson(fontData);
            // Update codepoints only (does not add/drop/alias glyphs in fontRecord.glyphs)
            engine.yDoc.transact(() => {
                const catMap = engine.yDoc.getMap('font').get('glyphCatalog');
                catMap.set('g-1', {
                    name: 'a',
                    codepoints: [97, 65]
                });
            });
            expect(engine._syncTopLevelFontKeyFromYDoc('glyphCatalog')).toBe(
                false
            );

            // Tombstone g-1 in catalog -> drops modeled glyph 'a' -> catalogMutatedGlyphs=true
            engine.yDoc.transact(() => {
                const catMap = engine.yDoc.getMap('font').get('glyphCatalog');
                catMap.set('g-1', {
                    name: 'a',
                    deleted: true,
                    generation: 1
                });
            });
            expect(engine._syncTopLevelFontKeyFromYDoc('glyphCatalog')).toBe(
                true
            );
        } finally {
            engine.destroy();
        }
    });

    test('PM-305: isOverviewOutlineUnaffectedEntry treats fontDeps and codepointIndex as outline-unaffected', () => {
        expect(isOverviewOutlineUnaffectedEntry({ path: 'fontDeps' })).toBe(
            true
        );
        expect(isOverviewOutlineUnaffectedEntry({ path: 'fontDeps.a' })).toBe(
            true
        );
        expect(
            isOverviewOutlineUnaffectedEntry({ path: 'codepointIndex' })
        ).toBe(true);
        expect(
            isOverviewOutlineUnaffectedEntry({ path: 'codepointIndex.97' })
        ).toBe(true);
    });

    test('PM-307: distinct object oldValue/newValue >= 256 B are summarized when replay values are present', () => {
        expect(COMPACT_REPLAY_JSON_THRESHOLD_BYTES).toBe(2 * 1024);
        const engine = new PatchSyncEngine();
        try {
            const mediumDistinctOld = {
                width: 500,
                shapes: Array.from({ length: 4 }, (_, i) => ({
                    closed: true,
                    nodes: [{ x: i * 10, y: i * 20, nodetype: 'Line' }]
                }))
            };
            const mediumDistinctNew = {
                width: 520,
                shapes: Array.from({ length: 4 }, (_, i) => ({
                    closed: true,
                    nodes: [{ x: i * 10, y: i * 20, nodetype: 'Line' }]
                }))
            };
            const largePayload = {
                width: 520,
                shapes: Array.from({ length: 50 }, (_, i) => ({
                    closed: true,
                    nodes: [{ x: i * 10, y: i * 20, nodetype: 'Line' }]
                }))
            };
            engine._appendChangeLogEntries([
                {
                    id: 'e-1',
                    timestamp: Date.now(),
                    windowId: 'main',
                    op: 'replace',
                    path: 'glyphs.a:layers.M1',
                    oldValue: mediumDistinctOld,
                    newValue: mediumDistinctNew,
                    replayOldValue: largePayload,
                    replayNewValue: largePayload
                }
            ]);
            const stored = engine._changeLog[engine._changeLog.length - 1];
            expect(isCompactReplayJsonValue(stored.replayOldValue)).toBe(true);
            expect(isCompactReplayJsonValue(stored.replayNewValue)).toBe(true);
            expect(typeof stored.oldValue).toBe('string');
            expect(typeof stored.newValue).toBe('string');
        } finally {
            engine.destroy();
        }
    });
});
