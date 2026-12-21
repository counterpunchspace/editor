/**
 * Cycle 10 Wave 1 regression tests:
 * - CT-35: Dropping a live glyph socket re-checks still-resident dropped glyphs against
 *          announced feed revisions and triggers catch-up (via `onDroppedLiveGlyphsStale`
 *          or fallback `catchUpDocuments`).
 * - CT-36: `PatchSyncEngine.forwardRetiredLayoutEdits()` arms `_retiredLayoutForwarding`
 *          even when first called while read-only, so `setReadOnly(null)` later forwards.
 * - CT-37: `CloudAdapter._connectWithCredentials` sets `_bootstrappedRoomState = true`
 *          only when R2 bootstrap actually fetched & applied a checkpoint for the current
 *          generation (stays `false` on `if-present` 404 or stale generation).
 * - CT-38: `CloudLiveSession._catchUpLiveSubsetAndDeps` only removes document IDs that
 *          succeeded from `_httpPublishedGlyphIdsNeedingCatchUp`.
 */

import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import { CloudLiveSession } from '../js/cloud-live-session';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { FONT_CORE_DOCUMENT_ID } from '../js/filesystem-plugins/cloud-document-set';

function makeFont(glyphNames = ['A']) {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'Cycle10Test' },
        axes: [],
        masters: [{ id: 'm1', name: { dflt: 'm1' }, location: {} }],
        glyphs: glyphNames.map((name) => ({
            name,
            production_name: null,
            category: 'Base',
            codepoints: [],
            exported: true,
            layers: [
                {
                    id: 'm1',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'm1' },
                    shapes: [],
                    anchors: []
                }
            ]
        }))
    };
}

describe('Cycle 10 Wave 1 collab fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.changeBridge;
    });

    test('CT-35: closing a live glyph socket notifies onDroppedLiveGlyphsStale (or falls back to catchUpDocuments) for stale resident glyphs', () => {
        const staleCallback = jest.fn();
        const bridge = {
            hasResidentGlyphDocument: jest.fn(
                (docId) => docId === 'glyph:g1' || docId === 'glyph:g2'
            ),
            listGlyphRevisionTokens: jest.fn(() => [
                { glyphId: 'g1', revision: 'peer:5' },
                { glyphId: 'g2', revision: 'peer:2' },
                { glyphId: 'g3', revision: 'peer:9' }
            ]),
            listLiveGlyphDocumentIds: jest.fn(() => ['glyph:g1', 'glyph:g2']),
            glyphHasCatchUpRevision: jest.fn(
                (docId, rev) => docId === 'glyph:g2' && rev === 'peer:2'
            )
        };

        const session = new CloudLiveSession({
            assetId: 'asset-ct35',
            websiteBaseUrl: 'https://counterpunch.space',
            token: 'tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct35',
            bridge,
            onDroppedLiveGlyphsStale: staleCallback
        });

        // Simulate draining socket close for glyph:g1 (stale resident) and glyph:g2 (up-to-date) and glyph:g3 (unloaded).
        const makeDraining = (docId) => {
            const adapter = {
                disconnect: jest.fn(),
                unacknowledgedOutboundPackets: jest.fn(() => [])
            };
            const drain = {
                kind: 'draining',
                adapter,
                timer: null,
                pendingOutbox: null
            };
            session._transportStates.set(docId, drain);
            session._closeDrainedGlyphSocket(docId, drain, 'acknowledged');
        };

        makeDraining('glyph:g1');
        makeDraining('glyph:g2');
        makeDraining('glyph:g3');

        expect(staleCallback).toHaveBeenCalledTimes(1);
        expect(staleCallback).toHaveBeenCalledWith(['g1']);

        // Without callback, falls back to `catchUpDocuments(['glyph:g1'])`.
        const fallbackSession = new CloudLiveSession({
            assetId: 'asset-ct35-fb',
            websiteBaseUrl: 'https://counterpunch.space',
            token: 'tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct35-fb',
            bridge
        });
        const catchUpSpy = jest
            .spyOn(fallbackSession, 'catchUpDocuments')
            .mockResolvedValue(['glyph:g1']);
        const fbDrain = {
            kind: 'draining',
            adapter: {
                disconnect: jest.fn(),
                unacknowledgedOutboundPackets: jest.fn(() => [])
            },
            timer: null,
            pendingOutbox: null
        };
        fallbackSession._transportStates.set('glyph:g1', fbDrain);
        fallbackSession._closeDrainedGlyphSocket(
            'glyph:g1',
            fbDrain,
            'acknowledged'
        );
        expect(catchUpSpy).toHaveBeenCalledWith(['glyph:g1']);
    });

    test('CT-36: forwardRetiredLayoutEdits arms forwarding even while read-only so setReadOnly(null) schedules forwarding', () => {
        const engine = new PatchSyncEngine('ct36-retired');
        engine.initFromJson(makeFont(['A']));
        engine._retiredLayoutDocs = new Map([['catalog:0', new Y.Doc()]]);
        engine.setReadOnly('viewer');

        const written = engine.forwardRetiredLayoutEdits();
        expect(written).toBe(0);
        expect(engine._retiredLayoutForwarding).toBe(true);

        const scheduleSpy = jest.spyOn(engine, '_scheduleRetiredForward');
        engine.setReadOnly(null);
        expect(scheduleSpy).toHaveBeenCalledTimes(1);
    });

    test('CT-37: _connectWithCredentials keeps _bootstrappedRoomState false on if-present 404 or stale generation', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-ct37',
            documentId: FONT_CORE_DOCUMENT_ID
        });
        const bridge = new PatchSyncEngine('ct37-bridge');
        bridge.initFromJson(makeFont(['A']));

        jest.spyOn(adapter, '_prepareBridgeForConnect').mockResolvedValue(true);
        jest.spyOn(adapter, '_openWebSocket').mockResolvedValue(undefined);
        jest.spyOn(adapter, '_bootstrapFromR2').mockRejectedValue(
            new Error('no checkpoint available (room may be new)')
        );

        const gen1 = adapter._connectGenerationCounter;
        await adapter._connectWithCredentials(
            bridge,
            'tok',
            'wss://rooms.example.com/room/asset-ct37',
            { bootstrapMode: 'if-present' },
            gen1
        );
        expect(adapter._bootstrappedRoomState).toBe(false);

        // When R2 bootstrap succeeds for the current generation, _bootstrappedRoomState becomes true.
        adapter._bootstrapFromR2.mockResolvedValue(true);
        await adapter._connectWithCredentials(
            bridge,
            'tok',
            'wss://rooms.example.com/room/asset-ct37',
            { bootstrapMode: 'if-present' },
            gen1
        );
        expect(adapter._bootstrappedRoomState).toBe(true);

        // When R2 bootstrap goes stale (returns false), _bootstrappedRoomState is not flipped to true.
        adapter._bootstrappedRoomState = false;
        adapter._bootstrapFromR2.mockResolvedValue(false);
        await adapter._connectWithCredentials(
            bridge,
            'tok',
            'wss://rooms.example.com/room/asset-ct37',
            { bootstrapMode: 'if-present' },
            gen1
        );
        expect(adapter._bootstrappedRoomState).toBe(false);
        adapter.disconnect();
    });

    test('CT-38: _catchUpLiveSubsetAndDeps clears only succeeded targets from _httpPublishedGlyphIdsNeedingCatchUp', async () => {
        const bridge = {
            glyphHasCatchUpRevision: jest.fn(() => true),
            listGlyphRevisionTokens: jest.fn(() => []),
            listLiveGlyphDocumentIds: jest.fn(() => []),
            layoutDocumentIds: jest.fn(() => []),
            retiredLayoutDocumentIds: jest.fn(() => [])
        };
        const session = new CloudLiveSession({
            assetId: 'asset-ct38',
            websiteBaseUrl: 'https://counterpunch.space',
            token: 'tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct38',
            bridge
        });
        session._httpPublishedGlyphIdsNeedingCatchUp.add('glyph:ok');
        session._httpPublishedGlyphIdsNeedingCatchUp.add('glyph:failed');
        // Mark font-deps as synced so we only exercise the glyph catch-up branch.
        session._transportStates.set('font-deps', {
            kind: 'socket',
            adapter: { isTransportSynced: () => true },
            pendingOutbox: null
        });
        jest.spyOn(session, 'catchUpDocuments').mockResolvedValue(['glyph:ok']);
        jest.spyOn(session, '_catchUpDocumentsOverHttp').mockResolvedValue(
            undefined
        );

        await session._catchUpLiveSubsetAndDeps();
        expect(
            session._httpPublishedGlyphIdsNeedingCatchUp.has('glyph:ok')
        ).toBe(false);
        expect(
            session._httpPublishedGlyphIdsNeedingCatchUp.has('glyph:failed')
        ).toBe(true);
    });
});
