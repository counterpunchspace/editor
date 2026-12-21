/**
 * Regression tests for Cycle 8 WASM peak memory optimizations (PM-65 through PM-68):
 * - PM-65: applyUpdateWithIntegrity / applyUpdatesWithIntegrity return `didChange` directly,
 *          and PatchSyncEngine does not attach `afterTransaction` listeners during apply.
 * - PM-66: Multi-part updates apply via `applyUpdatesWithIntegrity` without `mergeYjsUpdates`,
 *          cold-hydrate new glyph documents from `[snapshot, delta]`, and relay unmerged
 *          across `WindowSync.broadcastCloudRelayUpdate`.
 * - PM-67: `_applyDocumentCatchUp` uses `liveDoc.isUpdateNoop(part)` instead of `Y.diffUpdate`.
 * - PM-68: `relayGlyphStateToLinkedWindows` and `CloudAdapter._seedRoomViaHttp` prefer
 *          `encodeVerifiedDocumentState(documentId, { copyBytes: false })`.
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    applyUpdateWithIntegrity,
    applyUpdatesWithIntegrity,
    createBrokenDocumentScope,
    clearBrokenDocumentScope
} from '../js/yjs-update-integrity';
import { WindowSync } from '../js/window-sync';
import { CloudAdapter } from '../js/cloud-adapter';
import { relayGlyphStateToLinkedWindows } from '../js/cloud-adapter-support';
import { createLinkedWindowCatchUpEnvelope } from '../js/collaboration-message';

function drawing(id, station, width = 500) {
    return {
        id,
        width,
        master: { type: 'DefaultForMaster', master: station },
        shapes: [],
        anchors: []
    };
}

function makeFont(glyphNames = ['A', 'B']) {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'PM65Test' },
        axes: [],
        masters: [{ id: 'm1', name: { dflt: 'm1' }, location: {} }],
        glyphs: glyphNames.map((name) => ({
            name,
            production_name: null,
            category: 'Base',
            codepoints: [],
            exported: true,
            layers: [drawing('m1', 'm1')]
        }))
    };
}

function makeDocUpdate(clientID, fn) {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    doc.transact(() => fn(doc));
    const bytes = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return bytes;
}

describe('PM-65 through PM-68 WASM peak memory regressions', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.changeBridge;
    });

    test('PM-65: applyUpdateWithIntegrity & applyUpdatesWithIntegrity return didChange and skip afterTransaction listeners', () => {
        const scope = createBrokenDocumentScope();
        const target = new Y.Doc();
        const u1 = makeDocUpdate(11, (d) => d.getMap('glyph').set('name', 'A'));
        const u2 = makeDocUpdate(12, (d) =>
            d.getMap('glyph').set('width', 620)
        );

        expect(
            applyUpdateWithIntegrity(target, u1, 'glyph:pm65', 'cloud', scope)
        ).toBe(true);
        // Re-applying identical bytes is a noop -> false.
        expect(
            applyUpdateWithIntegrity(target, u1, 'glyph:pm65', 'cloud', scope)
        ).toBe(false);
        // Multi-part batch: u1 is noop, u2 advances state -> true.
        expect(
            applyUpdatesWithIntegrity(
                target,
                [u1, u2],
                'glyph:pm65',
                'cloud',
                scope
            )
        ).toBe(true);
        // Re-applying both -> false.
        expect(
            applyUpdatesWithIntegrity(
                target,
                [u1, u2],
                'glyph:pm65',
                'cloud',
                scope
            )
        ).toBe(false);

        target.destroy();
        clearBrokenDocumentScope(scope);

        // PatchSyncEngine._applyDocumentCheckpoint must not attach `afterTransaction`.
        const engine = new PatchSyncEngine('pm65-no-after-tx');
        engine.initFromJson(makeFont(['A']));
        const docIdA = engine.documentIdForPath(['glyphs', 'A']);
        const docA = engine.getDocumentInstance(docIdA);
        const onSpy = jest.spyOn(docA, 'on');
        const delta = makeDocUpdate(22, (d) =>
            d.getMap('glyph').set('exported', false)
        );
        engine.applyDocumentCheckpoint(docIdA, delta);
        const afterTxCalls = onSpy.mock.calls.filter(
            ([eventName]) => eventName === 'afterTransaction'
        );
        expect(afterTxCalls).toHaveLength(0);
    });

    test('PM-66: cold-hydrates a new glyph document from unmerged [snapshot, delta] and relays unmerged via WindowSync', async () => {
        const producer = new PatchSyncEngine('pm66-producer');
        producer.initFromJson(makeFont(['A', 'B']));
        const docIdB = producer.documentIdForPath(['glyphs', 'B']);
        const docB = producer.getDocumentInstance(docIdB);
        const snapshot = Y.encodeStateAsUpdate(docB);
        const svBefore = Y.encodeStateVector(docB);
        docB.transact(() => {
            docB.getMap('glyph').set('production_name', 'B.alt');
        });
        const delta = Y.encodeStateAsUpdate(docB, svBefore);

        // Consumer starts with only A loaded; B is cold-hydrated from [snapshot, delta].
        const consumer = new PatchSyncEngine('pm66-consumer');
        consumer.initFromJson(makeFont(['A']));
        expect(consumer.hasLoadedDocumentState(docIdB)).toBe(false);
        const ok = consumer.applyDocumentCatchUp(docIdB, [snapshot, delta]);
        expect(ok).toBe(true);
        expect(consumer.hasLoadedDocumentState(docIdB)).toBe(true);
        const hydratedDocB = consumer.getDocumentInstance(docIdB);
        expect(hydratedDocB.getMap('glyph').get('name')).toBe('B');
        expect(hydratedDocB.getMap('glyph').get('production_name')).toBe(
            'B.alt'
        );

        // WindowSync relays Uint8Array[] unmerged via `packet.updates` and receiver unpacks it.
        const prevRole = window.windowRole;
        window.windowRole = {
            sessionId: 'pm66',
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        try {
            const sent = [];
            const sender = new WindowSync(
                {
                    windowId: 'main',
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'pm66-sync'
            );
            sender._send = (msg) => sent.push(msg);
            const env = createLinkedWindowCatchUpEnvelope(docIdB, 'main');
            sender.broadcastCloudRelayUpdate([snapshot, delta], env, docIdB);
            expect(sent).toHaveLength(1);
            expect(sent[0].type).toBe('yjs-update');
            expect(sent[0].updates[0].updates).toEqual([snapshot, delta]);

            const received = [];
            const receiverBridge = {
                windowId: 'linked',
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                hasLoadedDocumentState: () => true,
                applyDocumentCatchUp: jest.fn((id, payload) => {
                    received.push({ id, payload });
                    return true;
                }),
                applyRemoteUpdate: jest.fn()
            };
            window.windowRole = {
                sessionId: 'pm66',
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };
            const receiver = new WindowSync(receiverBridge, 'pm66-sync-recv');
            receiver._queueYjsUpdate(sent[0]);
            await Promise.resolve();
            expect(received).toHaveLength(1);
            expect(received[0].id).toBe(docIdB);
            expect(Array.isArray(received[0].payload)).toBe(true);
            expect(received[0].payload).toHaveLength(2);
            expect(Array.from(received[0].payload[0])).toEqual(
                Array.from(snapshot)
            );
            expect(Array.from(received[0].payload[1])).toEqual(
                Array.from(delta)
            );
            sender.destroy?.();
            receiver.destroy?.();
        } finally {
            window.windowRole = prevRole;
        }
    });

    test('PM-67: applyDocumentCatchUp checks liveDoc.isUpdateNoop instead of calling Y.diffUpdate', () => {
        const engine = new PatchSyncEngine('pm67-noop');
        engine.initFromJson(makeFont(['A']));
        const docIdA = engine.documentIdForPath(['glyphs', 'A']);
        const docA = engine.getDocumentInstance(docIdA);
        const existingState = Y.encodeStateAsUpdate(docA);

        const diffSpy = jest.spyOn(Y, 'diffUpdate');
        const noopSpy = jest.spyOn(docA, 'isUpdateNoop');
        const ok = engine.applyDocumentCatchUp(docIdA, existingState);
        expect(ok).toBe(true);
        expect(diffSpy).not.toHaveBeenCalled();
        expect(noopSpy).toHaveBeenCalledWith(existingState);
    });

    test('PM-68: relayGlyphStateToLinkedWindows and CloudAdapter._seedRoomViaHttp prefer encodeVerifiedDocumentState(docId, { copyBytes: false })', async () => {
        const prevRole = window.windowRole;
        const prevSync = window.windowSync;
        const prevFetch = global.fetch;
        const validBytes = makeDocUpdate(33, (d) =>
            d.getMap('glyph').set('name', 'A')
        );
        const relay = jest.fn();
        const encodeVerifiedDocumentState = jest.fn(() => validBytes);
        const encodeDocumentState = jest.fn(() => validBytes);
        const bridge = {
            encodeVerifiedDocumentState,
            encodeDocumentState
        };
        window.windowRole = { isMainWindow: () => true, instanceId: 'main' };
        window.windowSync = {
            hasLinkedPeers: () => true,
            broadcastCloudRelayUpdate: relay
        };
        try {
            relayGlyphStateToLinkedWindows(bridge, 'glyph:pm68');
            expect(encodeVerifiedDocumentState).toHaveBeenCalledWith(
                'glyph:pm68',
                { copyBytes: false }
            );
            expect(encodeDocumentState).not.toHaveBeenCalled();
            expect(relay).toHaveBeenCalledTimes(1);

            encodeVerifiedDocumentState.mockClear();
            const adapter = new CloudAdapter({
                assetId: 'asset-pm68',
                documentId: 'glyph:pm68',
                websiteBaseUrl: 'https://counterpunch.space'
            });
            adapter._bridge = bridge;
            global.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ seeded: true, checkpointLogId: 1 }),
                text: async () => JSON.stringify({ seeded: true })
            }));
            await adapter._seedRoomViaHttp(
                'tok',
                'https://rooms.example.com/room/asset-pm68'
            );
            expect(encodeVerifiedDocumentState).toHaveBeenCalledWith(
                'glyph:pm68',
                { copyBytes: false }
            );
            expect(encodeDocumentState).not.toHaveBeenCalled();
            adapter.disconnect();
        } finally {
            window.windowRole = prevRole;
            window.windowSync = prevSync;
            global.fetch = prevFetch;
        }
    });
});
