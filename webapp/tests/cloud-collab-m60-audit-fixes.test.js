/**
 * Cycle 60 cloud/collab audit regression tests (CO-1, CO-2).
 */
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    readFontDepsIndex
} = require('../js/filesystem-plugins/cloud-font-deps');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

function makeEnvelope(txId, summary = 'Edit') {
    return {
        version: 1,
        transactionId: txId,
        windowId: 'win-1',
        authorId: 'user-1',
        timestamp: 1_700_000_000_000,
        source: 'canvas',
        summary,
        changes: [
            {
                path: 'glyphs.a.layers.M1.width',
                op: 'replace',
                oldValue: 500,
                newValue: 510
            }
        ]
    };
}

function makeWalRecord(assetId, documentId, txId, createdAt, byte) {
    return {
        assetId,
        documentId,
        clientTransactionId: txId,
        updateBytes: new Uint8Array([byte]),
        collaborationMessage: makeEnvelope(txId, `Edit ${txId}`),
        createdAt,
        attempts: 0,
        state: 'applied'
    };
}

describe('Cycle 60 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowRole;
        delete window.windowSync;
    });

    test('CO-1: markSignedOut during sending-parted preserves P1 before same-ms follower P2', () => {
        const wal = new CloudDurableWal();
        const assetId = 'asset-1';
        const docId = 'glyph:g1';
        const sameTs = 1_700_000_001_000;
        const r1 = makeWalRecord(assetId, docId, 'tx-p1', sameTs, 1);
        const r2 = makeWalRecord(assetId, docId, 'tx-p2', sameTs, 2);
        wal._putRecord(`${assetId}:${docId}:tx-p1`, r1);
        wal._putRecord(`${assetId}:${docId}:tx-p2`, r2);

        const adapter = new CloudAdapter({
            assetId,
            documentId: docId,
            wal
        });
        const ws = {
            readyState: 1, // WebSocket.OPEN
            send: jest.fn(),
            close: jest.fn()
        };
        adapter._ws = ws;
        adapter._clientId = 'client-1';

        const p1 = {
            update: r1.updateBytes,
            collaborationMessage: r1.collaborationMessage,
            clientTransactionId: 'tx-p1'
        };
        const p2 = {
            update: r2.updateBytes,
            collaborationMessage: r2.collaborationMessage,
            clientTransactionId: 'tx-p2'
        };
        adapter._outboundQueueState = {
            kind: 'sending-parted',
            parted: {
                ws,
                packet: p1,
                parts: [
                    {
                        update: new Uint8Array([1]),
                        clientTransactionId: 'tx-p1#part-1/2',
                        index: 0,
                        total: 2
                    },
                    {
                        update: new Uint8Array([2]),
                        clientTransactionId: 'tx-p1',
                        index: 1,
                        total: 2
                    }
                ],
                baseTransactionId: 'tx-p1',
                next: 0,
                inFlightSeq: 1,
                retryTimer: null,
                precedingInFlight: []
            }
        };
        adapter._setOutboundPackets([p2]);

        adapter.markSignedOut();

        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual(['tx-p1', 'tx-p2']);
        expect(adapter._outboundQueueState.kind).toBe('idle');
    });

    test('CO-1: _requeueUnackedOutboxPackets preserves WAL replay order on same-ms ties and keeps unpersisted followers behind persisted WAL rows', () => {
        const wal = new CloudDurableWal();
        const assetId = 'asset-1';
        const docId = 'glyph:g1';
        const sameTs = 1_700_000_002_000;
        const r1 = makeWalRecord(assetId, docId, 'tx-1', sameTs, 1);
        const r2 = makeWalRecord(assetId, docId, 'tx-2', sameTs, 2);
        wal._putRecord(`${assetId}:${docId}:tx-1`, r1);
        wal._putRecord(`${assetId}:${docId}:tx-2`, r2);

        const adapter = new CloudAdapter({
            assetId,
            documentId: docId,
            wal
        });

        // Case A: tx-2 is already in _pendingOutboundPackets with the exact
        // same createdAt as tx-1 in WAL; tx-1 must still precede tx-2.
        adapter._setOutboundPackets([
            {
                update: r2.updateBytes,
                collaborationMessage: r2.collaborationMessage,
                clientTransactionId: 'tx-2'
            }
        ]);
        adapter._requeueUnackedOutboxPackets();
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual(['tx-1', 'tx-2']);

        // Case B: tx-3 is queued in memory before its WAL append completes;
        // persisted WAL rows tx-1 and tx-2 must still precede tx-3.
        adapter._setOutboundPackets([
            {
                update: new Uint8Array([3]),
                collaborationMessage: makeEnvelope('tx-3', 'Edit tx-3'),
                clientTransactionId: 'tx-3'
            }
        ]);
        adapter._requeueUnackedOutboxPackets();
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual(['tx-1', 'tx-2', 'tx-3']);
    });

    test('CO-2: CloudPlugin._disconnectCurrent resets _sparsePreviewOnly on main window and preserves relayed state on linked window', () => {
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const plugin = new CloudPlugin();
        plugin._sparsePreviewOnly = true;
        expect(plugin.isSparsePreviewOnly()).toBe(true);

        plugin._disconnectCurrent();
        expect(plugin.isSparsePreviewOnly()).toBe(false);

        // Linked window preserves relayed previewOnly across local disconnect
        // (matching _readOnlyEngine / relayed state preservation).
        window.windowRole = {
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        plugin._sparsePreviewOnly = true;
        plugin._disconnectCurrent();
        expect(plugin.isSparsePreviewOnly()).toBe(true);
    });

    test('PM-276: syncFontDepsFromFontJson fast path resolves resident target glyphs not yet projected into glyphCatalog', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    id: 'g-a',
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-new',
                    name: 'fuzz.new',
                    layers: [
                        {
                            id: 'M1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-comp',
                    name: 'fuzz.comp',
                    format_specific: { metric_right: '=fuzz.new' },
                    layers: [
                        {
                            id: 'M1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            format_specific: { metric_left: '=fuzz.new' },
                            shapes: [
                                {
                                    reference: 'fuzz.new',
                                    transform: {
                                        translation: [0, 0],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0]
                                    }
                                }
                            ]
                        }
                    ]
                }
            ],
            // Cloud catalog has `a` and `fuzz.comp`, but collaborator's deferred
            // catalog projection for `fuzz.new` has not arrived yet.
            glyphCatalog: {
                'g-a': {
                    glyphId: 'g-a',
                    name: 'a',
                    codepoints: [],
                    latestGlyphRevision: '1',
                    generation: 1
                },
                'g-comp': {
                    glyphId: 'g-comp',
                    name: 'fuzz.comp',
                    codepoints: [],
                    latestGlyphRevision: '1',
                    generation: 1
                }
            }
        };

        const bridge = new PatchSyncEngine();
        bridge.initFromJson(fontJson);
        try {
            bridge.syncCloudOwnedProjection({
                glyphCatalog: {
                    'g-a': {
                        glyphId: 'g-a',
                        name: 'a',
                        codepoints: [],
                        latestGlyphRevision: '1',
                        generation: 1
                    },
                    'g-comp': {
                        glyphId: 'g-comp',
                        name: 'fuzz.comp',
                        codepoints: [],
                        latestGlyphRevision: '1',
                        generation: 1
                    }
                },
                codepointIndex: {}
            });
            expect(bridge._glyphIdByName.get('fuzz.new')).toBe('g-new');
            expect(bridge.getDocView().glyphCatalog?.['g-new']).toBeUndefined();
            bridge.syncFontDepsFromFontJson(bridge.getDocView(), ['fuzz.comp']);
            const deps = readFontDepsIndex(bridge.depsDoc.getMap('deps'));
            expect(deps.edges['g-comp']?.['g-new']).toBe('both');
        } finally {
            bridge.destroy();
        }
    });
});
