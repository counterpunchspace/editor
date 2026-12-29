/**
 * Cycle 2 Wave 1 regression tests:
 *  - CT-6 (FH-20): Deleted kerning pair / catalog entry in rebased layout rooms
 *    stays deleted after retired room late edits forward, even when the peer
 *    bootstrapped the rebased room from a GC'd `/state` snapshot.
 *  - Gate C Opt 3: Full-font streaming `/pack` uses 8 KiB/glyph estimate so
 *    1,058 glyphs pack into 2 parallel batches (1 wave).
 *  - Gate C Opt 5: `captureCloudSaveSeedState` reuses `preEncoded.glyphCount`
 *    and skips redundant validation when `canReusePreEncoded` is true.
 *  - Gate B: `CloudPlugin.sessionSlotState` discriminated union prevents
 *    dual-session occupancy.
 */

const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    rebasedRoomLayout
} = require('../js/filesystem-plugins/cloud-room-layout');
const {
    FULL_PACK_ESTIMATED_BYTES_PER_GLYPH,
    HYDRATE_BATCH_MAX_BYTES,
    SPARSE_ESTIMATED_BYTES_PER_GLYPH
} = require('../js/filesystem-plugins/cloud-shard-limits');
const {
    SEED_PACK_MAX_SHARDS,
    spreadPackItems
} = require('../js/filesystem-plugins/cloud-shard-pack');
const {
    chooseGlyphPackConcurrency
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const {
    captureCloudSaveSeedState
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

function makeFont() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'Cycle2Wave1' },
        axes: [],
        features: { classes: {}, prefixes: {}, features: [] },
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: Object.fromEntries(
                    Array.from({ length: 50 }, (_, i) => [`g${i}:V`, -i - 1])
                )
            }
        ],
        glyphs: ['A', 'V'].map((name, index) => ({
            name,
            production_name: null,
            category: 'Base',
            codepoints: [65 + index],
            exported: true,
            layers: [
                {
                    id: `L${index}`,
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'm1' },
                    shapes: [],
                    anchors: []
                }
            ]
        }))
    };
}

function outbox(engine) {
    const packets = [];
    engine.onLocalUpdate((update, message, entries, documentId) =>
        packets.push({ update, message, entries, documentId })
    );
    return {
        packets,
        deliverTo(target, filter = () => true) {
            const sent = packets.splice(0).filter(filter);
            for (const packet of sent) {
                target.applyRemoteUpdate(
                    packet.update,
                    packet.entries?.length ? packet.entries : undefined,
                    packet.message ? [packet.message] : undefined,
                    packet.documentId
                );
            }
            return sent;
        }
    };
}

describe('Cycle 2 Wave 1: CT-6 rebase delete preservation, Gate C, Gate B', () => {
    test('CT-6 (FH-20): deleted kerning pair stays deleted after retired kerning:0 edit forwards across GCd /state bootstrap', () => {
        const owner = new PatchSyncEngine('ct6-owner');
        const peer = new PatchSyncEngine('ct6-peer');
        try {
            owner.initFromJson(makeFont());
            owner.adoptRoomLayout(
                { version: 2, catalogBuckets: 1, kerningBuckets: 1 },
                { seedsWholeAsset: true }
            );
            peer.initFromJson({});
            peer.applyDocumentSetState(owner.encodeDocumentSet());

            const ownerOut = outbox(owner);
            const peerOut = outbox(peer);

            // Offline peer edits existing pair g1:V = -53 and adds new pair A:V = -31 on kerning:0.
            peer.recordChange(['masters', 0, 'kerning'], 'g1:V', -2, -53);
            peer.recordChange(['masters', 0, 'kerning'], 'A:V', undefined, -31);

            // Owner rebases kerning:0 -> kerning:1..2 and publishes core layout.
            const next = rebasedRoomLayout(owner.roomLayout, {
                ...owner.roomLayoutFill(),
                largestKerningBucket: 1e9
            });
            expect(owner.rebaseRoomLayout(next)).toBe(true);
            owner.publishAdoptedRoomLayout();

            // Owner deletes g1:V in the rebased kerning room.
            owner.recordChange(
                ['masters', 0, 'kerning'],
                'g1:V',
                -2,
                undefined
            );

            // Peer comes online: receives core layout update and bootstraps
            // the new kerning rooms from full /state snapshots (which GC deleted items).
            const pending = ownerOut.packets.splice(0);
            for (const packet of pending) {
                if (!packet.documentId.startsWith('kerning:')) {
                    peer.applyRemoteUpdate(
                        packet.update,
                        packet.entries?.length ? packet.entries : undefined,
                        packet.message ? [packet.message] : undefined,
                        packet.documentId
                    );
                }
            }
            for (const shard of owner.encodeDocumentSet()) {
                if (shard.documentId.startsWith('kerning:')) {
                    peer.applyDocumentCatchUp(shard.documentId, shard.bytes);
                }
            }

            // Peer replays its retired-room WAL and runs forwardRetiredLayoutEdits().
            peer.forwardRetiredLayoutEdits();
            peerOut.deliverTo(owner);
            owner.forwardRetiredLayoutEdits();
            ownerOut.deliverTo(peer);

            const peerKerning = peer.getFontJsonSnapshot().masters[0].kerning;
            const ownerKerning = owner.getFontJsonSnapshot().masters[0].kerning;

            // g1:V was deleted in the new room and MUST NOT be resurrected by -53.
            expect(peerKerning['g1:V']).toBeUndefined();
            expect(ownerKerning['g1:V']).toBeUndefined();

            // A:V was newly added offline and MUST still forward cleanly.
            expect(peerKerning['A:V']).toBe(-31);
            expect(ownerKerning['A:V']).toBe(-31);
        } finally {
            owner.destroy();
            peer.destroy();
        }
    });

    test('Gate C Opt 3: 1,058 glyphs pack into 2 parallel streaming /pack batches (1 wave)', () => {
        expect(SPARSE_ESTIMATED_BYTES_PER_GLYPH).toBe(16 * 1024);
        expect(FULL_PACK_ESTIMATED_BYTES_PER_GLYPH).toBe(8 * 1024);
        const ids = Array.from({ length: 1058 }, (_, i) => `glyph:g${i}`);
        const concurrency = chooseGlyphPackConcurrency(ids.length);
        expect(concurrency).toBe(2);
        const batches = spreadPackItems(
            ids,
            () => FULL_PACK_ESTIMATED_BYTES_PER_GLYPH,
            SEED_PACK_MAX_SHARDS,
            HYDRATE_BATCH_MAX_BYTES,
            concurrency
        );
        expect(batches).toHaveLength(2);
        expect(batches[0].length + batches[1].length).toBe(1058);
    });

    test('Gate C Opt 5: captureCloudSaveSeedState reuses preEncoded.glyphCount without re-validating', async () => {
        const prevFontManager = window.fontManager;
        const prevPatchSync = window.patchSyncEngine;
        try {
            const invalidShapeFontJson = {
                upm: 1000,
                masters: [{ id: 'm1', name: { dflt: 'Regular' } }],
                glyphs: [
                    {
                        name: 'A',
                        layers: [
                            {
                                id: 'L0',
                                width: 500,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'm1'
                                },
                                shapes: [{ Path: { nodes: [] } }]
                            }
                        ]
                    }
                ]
            };
            const bridge = {
                getFontJsonSnapshot: () => invalidShapeFontJson,
                encodeDocumentStateVector: () => new Uint8Array([1, 2, 3]),
                encodeDocumentSetForSeed: jest.fn(() => [])
            };
            window.fontManager = {
                currentFont: { documentState: { changeVersion: 7 } }
            };
            window.patchSyncEngine = bridge;

            const validCoreDoc = new Y.Doc();
            validCoreDoc.getMap('font').set('upm', 1000);
            const preEncoded = {
                bridge,
                shards: [
                    {
                        documentId: 'font-core',
                        bytes: Y.encodeStateAsUpdate(validCoreDoc)
                    }
                ],
                changeVersion: 7,
                coreStateVector: new Uint8Array([1, 2, 3]),
                glyphCount: 1058
            };
            const result = await captureCloudSaveSeedState(bridge, preEncoded);
            expect(result.glyphCount).toBe(1058);
            expect(result.shards).toBe(preEncoded.shards);
            expect(bridge.encodeDocumentSetForSeed).not.toHaveBeenCalled();
        } finally {
            window.fontManager = prevFontManager;
            window.patchSyncEngine = prevPatchSync;
        }
    });

    test('Gate B: CloudPlugin.sessionSlotState enforces single-session discriminated union', () => {
        const plugin = new CloudPlugin();
        expect(plugin.sessionSlotState).toEqual({ kind: 'disconnected' });

        const attachingSession = {
            coreAdapter: null,
            destroy: jest.fn()
        };
        plugin._attachingSession = attachingSession;
        expect(plugin.sessionSlotState).toEqual({
            kind: 'attaching',
            session: attachingSession
        });
        expect(plugin._attachingSession).toBe(attachingSession);
        expect(plugin._liveSession).toBeNull();

        const coreAdapter = { disconnect: jest.fn() };
        const liveSession = {
            coreAdapter,
            destroy: jest.fn()
        };
        plugin._liveSession = liveSession;
        expect(plugin.sessionSlotState).toEqual({
            kind: 'live',
            session: liveSession,
            coreAdapter
        });
        expect(plugin._attachingSession).toBeNull();
        expect(plugin._liveSession).toBe(liveSession);
        expect(plugin._cloudAdapter).toBe(coreAdapter);

        plugin._disconnectCurrent();
        expect(plugin.sessionSlotState).toEqual({ kind: 'disconnected' });
        expect(liveSession.destroy).toHaveBeenCalledTimes(1);
        expect(coreAdapter.disconnect).toHaveBeenCalledTimes(1);
    });
});
