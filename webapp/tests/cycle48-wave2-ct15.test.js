/**
 * Cycle 48 Wave 2 — CT-15 regression tests:
 * 1. `_hydrateOverviewGlyphs` enqueues catch-up for newly hydrated/resident
 *    glyphs whose `font-core` revision advanced while `POST /pack` was in
 *    flight (and skips already-satisfied glyphs).
 * 2. `catchUpCloudDocument` does not prematurely converge an empty `/live`
 *    tail at `tailHighWater === 0` when `expectedRevision` is unsatisfied.
 */

jest.mock('../js/cloud-adapter', () => {
    const actual = jest.requireActual('../js/cloud-adapter');
    class CloudAdapter {
        constructor() {}
        hydrateDocumentSet(...args) {
            return global.__ct15HydrateDocumentSet(...args);
        }
        disconnect() {}
    }
    return { ...actual, CloudAdapter };
});

import * as Y from 'yjs';
import {
    catchUpCloudDocument,
    loadedDocumentLogCursor,
    rememberLoadedDocumentLogCursor,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { hydratedShards } from './helpers/hydrated-shards';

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

function makeCatalogFont() {
    const entry = (glyphId, name, codepoint) => ({
        glyphId,
        name,
        codepoints: [codepoint],
        latestGlyphRevision: '0',
        generation: 0,
        exported: true,
        deleted: false
    });
    return {
        glyphs: [],
        glyphCatalog: {
            'id-a': entry('id-a', 'A', 65),
            'id-b': entry('id-b', 'B', 66)
        },
        codepointIndex: { 65: ['id-a'], 66: ['id-b'] }
    };
}

describe('CT-15: post-hydrate catch-up and empty /live tail at logId 0', () => {
    describe('_hydrateOverviewGlyphs post-pack revision check', () => {
        const savedWindow = {};

        beforeEach(() => {
            savedWindow.bridge = window.patchSyncEngine;
            savedWindow.sync = window.windowSync;
            savedWindow.role = window.windowRole;
        });

        afterEach(() => {
            window.patchSyncEngine = savedWindow.bridge;
            window.windowSync = savedWindow.sync;
            window.windowRole = savedWindow.role;
            delete global.__ct15HydrateDocumentSet;
        });

        test('enqueues catch-up for a newly hydrated glyph whose font-core revision arrived during POST /pack and skips satisfied glyphs', async () => {
            const resident = new Set();
            const coreRevisions = new Map([
                ['id-a', 'rev-a-1'],
                ['id-b', 'rev-b-1']
            ]);
            const appliedRevisions = new Map();
            const depsDoc = new Y.Doc();

            const bridge = {
                depsDoc,
                refreshOwnedCatalogFromYDoc() {},
                hasSparseWorkingSet: () => true,
                listSparseWorkingGlyphIds: () => [],
                replaceSparseWorkingGlyphIds: jest.fn(),
                listLiveGlyphDocumentIds: () => [...resident],
                getGlyphRevisionToken: (glyphId) => coreRevisions.get(glyphId),
                listGlyphRevisionTokens: () =>
                    [...coreRevisions.entries()].map(([glyphId, revision]) => ({
                        glyphId,
                        revision
                    })),
                hasResidentGlyphDocument: (documentId) =>
                    resident.has(documentId),
                glyphHasCatchUpRevision: (documentId, revision) =>
                    appliedRevisions.get(documentId) === revision,
                beginDeferredAfterSync() {},
                endDeferredAfterSync() {},
                isDeletedGlyphDocument: () => false,
                isEmptyGlyphDocument: () => false,
                applyDocumentCatchUp: jest.fn((documentId) => {
                    resident.add(documentId);
                    // Simulate POST /pack delivering rev-1 snapshots.
                    if (documentId === 'glyph:id-a')
                        appliedRevisions.set(documentId, 'rev-a-1');
                    if (documentId === 'glyph:id-b')
                        appliedRevisions.set(documentId, 'rev-b-1');
                    return true;
                }),
                encodeDocumentState: jest.fn(() => new Uint8Array([1, 2, 3])),
                unloadCleanGlyphDocuments: jest.fn(() => [])
            };

            window.patchSyncEngine = bridge;
            window.windowSync = {
                hasLinkedPeers: () => false,
                broadcastDocumentCatchUp: jest.fn()
            };
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };

            global.__ct15HydrateDocumentSet = async (
                _token,
                _roomUrl,
                documentIds
            ) => {
                // Collaborator edit lands on font-core while POST /pack is in flight.
                coreRevisions.set('id-a', 'rev-a-2');
                return hydratedShards(
                    documentIds.map((documentId) => [
                        documentId,
                        new Uint8Array([9, 9])
                    ])
                );
            };

            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-ct15';
            plugin._currentFontJson = () => makeCatalogFont();
            plugin._fetchRoomToken = async () => ({
                token: 'tok',
                roomUrl: 'wss://example.test/room'
            });
            const enqueueSpy = jest
                .spyOn(plugin, '_enqueueGlyphCatchUp')
                .mockImplementation(() => {});

            try {
                await plugin._hydrateOverviewGlyphs({
                    glyphNames: ['A', 'B'],
                    purpose: 'ui'
                });

                expect(enqueueSpy).toHaveBeenCalledTimes(1);
                const [ids, opts, tokenMap] = enqueueSpy.mock.calls[0];
                expect(ids).toEqual(['id-a']);
                expect(opts).toEqual({ includeUnloaded: false });
                expect(tokenMap).toBeInstanceOf(Map);
                expect(tokenMap.get('id-a')).toBe('rev-a-2');
                expect(tokenMap.has('id-b')).toBe(false);
            } finally {
                depsDoc.destroy();
            }
        });

        test('does not enqueue catch-up when all hydrated glyphs already satisfy their font-core revisions', async () => {
            const resident = new Set();
            const coreRevisions = new Map([
                ['id-a', 'rev-a-1'],
                ['id-b', 'rev-b-1']
            ]);
            const depsDoc = new Y.Doc();

            const bridge = {
                depsDoc,
                refreshOwnedCatalogFromYDoc() {},
                hasSparseWorkingSet: () => true,
                listSparseWorkingGlyphIds: () => [],
                replaceSparseWorkingGlyphIds: jest.fn(),
                listLiveGlyphDocumentIds: () => [...resident],
                getGlyphRevisionToken: (glyphId) => coreRevisions.get(glyphId),
                listGlyphRevisionTokens: () =>
                    [...coreRevisions.entries()].map(([glyphId, revision]) => ({
                        glyphId,
                        revision
                    })),
                hasResidentGlyphDocument: (documentId) =>
                    resident.has(documentId),
                glyphHasCatchUpRevision: () => true,
                beginDeferredAfterSync() {},
                endDeferredAfterSync() {},
                isDeletedGlyphDocument: () => false,
                isEmptyGlyphDocument: () => false,
                applyDocumentCatchUp: jest.fn((documentId) => {
                    resident.add(documentId);
                    return true;
                }),
                encodeDocumentState: jest.fn(() => new Uint8Array([1, 2, 3])),
                unloadCleanGlyphDocuments: jest.fn(() => [])
            };

            window.patchSyncEngine = bridge;
            window.windowSync = {
                hasLinkedPeers: () => false,
                broadcastDocumentCatchUp: jest.fn()
            };
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };

            global.__ct15HydrateDocumentSet = async (
                _token,
                _roomUrl,
                documentIds
            ) =>
                hydratedShards(
                    documentIds.map((documentId) => [
                        documentId,
                        new Uint8Array([9, 9])
                    ])
                );

            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-ct15-clean';
            plugin._currentFontJson = () => makeCatalogFont();
            plugin._fetchRoomToken = async () => ({
                token: 'tok',
                roomUrl: 'wss://example.test/room'
            });
            const enqueueSpy = jest
                .spyOn(plugin, '_enqueueGlyphCatchUp')
                .mockImplementation(() => {});

            try {
                await plugin._hydrateOverviewGlyphs({
                    glyphNames: ['A', 'B'],
                    purpose: 'ui'
                });

                expect(enqueueSpy).not.toHaveBeenCalled();
            } finally {
                depsDoc.destroy();
            }
        });
    });

    describe('catchUpCloudDocument empty /live tail at tailHighWater === 0', () => {
        const originalFetch = globalThis.fetch;

        afterEach(() => {
            globalThis.fetch = originalFetch;
            resetGlyphLogCursors();
        });

        test('does not mark expectedRevision converged when /live returns an empty tail with tailHighWater === 0 and revisionSatisfied is false', async () => {
            const docInstance = new Y.Doc();
            const bridge = {
                hasResidentGlyphDocument: () => true,
                getDocumentInstance: () => docInstance,
                applyDocumentCatchUp: jest.fn(() => true),
                glyphHasCatchUpRevision: () => false
            };

            const emptyTailAtZero = encodeFrame(3, 0);
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Headers({
                    'content-type': 'application/octet-stream'
                }),
                arrayBuffer: async () => emptyTailAtZero.buffer
            }));

            try {
                await expect(
                    catchUpCloudDocument({
                        bridge,
                        token: 'tok',
                        roomUrl: 'wss://example.test/room',
                        websiteBaseUrl: 'https://example.test',
                        assetId: 'asset-ct15',
                        documentId: 'glyph:g1',
                        expectedRevision: 'rev-in-flight',
                        maxAttempts: 2,
                        wait: async () => {}
                    })
                ).rejects.toThrow(/empty state/i);
                expect(globalThis.fetch).toHaveBeenCalledTimes(2);
            } finally {
                docInstance.destroy();
            }
        });

        test('still converges on empty /live tail when tailHighWater > 0 even if local revision stamp differs', async () => {
            const docInstance = new Y.Doc();
            const bridge = {
                hasResidentGlyphDocument: () => true,
                getDocumentInstance: () => docInstance,
                applyDocumentCatchUp: jest.fn(() => true),
                glyphHasCatchUpRevision: () => false
            };
            rememberLoadedDocumentLogCursor(bridge, 'glyph:g1', 3, 'test');

            const emptyTailAtSeven = encodeFrame(3, 7);
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Headers({
                    'content-type': 'application/octet-stream'
                }),
                arrayBuffer: async () => emptyTailAtSeven.buffer
            }));

            try {
                const ok = await catchUpCloudDocument({
                    bridge,
                    token: 'tok',
                    roomUrl: 'wss://example.test/room',
                    websiteBaseUrl: 'https://example.test',
                    assetId: 'asset-ct15',
                    documentId: 'glyph:g1',
                    expectedRevision: 'rev-concurrent',
                    maxAttempts: 2,
                    wait: async () => {}
                });
                expect(ok).toBe(true);
                expect(loadedDocumentLogCursor(bridge, 'glyph:g1')).toBe(7);
            } finally {
                docInstance.destroy();
            }
        });
    });
});
