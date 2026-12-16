/**
 * Cycle 12 Wave 1 regression tests:
 * - CT-43: `_catchUpLiveSubsetAndDeps` settles partial-batch `succeeded` glyphs
 *          (clearing `_httpPublishedGlyphIdsNeedingCatchUp` + calling
 *          `noteGlyphRevisionFetched`) even when `catchUpDocuments` rejects.
 * - CT-44: `_publishHttpHead` post-ack catch-up snapshots pre-fetch feed revision
 *          and calls `noteGlyphRevisionFetched` on success.
 * - CT-45: `resumeAfterSignIn` chains `didBootstrapRoomState() !== true ->
 *          _catchUpJoinedLayoutRooms` via `_connectAndCatchUpLayoutRoom`.
 * - CT-46: `_enqueueGlyphCatchUp` session-swap cleanup re-enqueues targets that
 *          did not reach tail even when `hadAgain` is false.
 * - CW-87: `_patchDrawingFromYDocInner` dispatches to `yrs_drawing_to_rust_doc`
 *          directly when available.
 * - CW-88: `_collectDrawingFingerprintSnapshot` dispatches to
 *          `doc_compute_drawing_fingerprint` directly when available.
 */

import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { getRustDocBackend } from '../js/rust-doc-store';
import * as cloudAdapterSupport from '../js/cloud-adapter-support';

function makeFont(glyphNames = ['A']) {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'Cycle12Test' },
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

describe('Cycle 12 Wave 1 collab & direct-Rust fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.changeBridge;
    });

    test('CT-43: _catchUpLiveSubsetAndDeps settles partial-batch succeeded glyphs before rethrowing', async () => {
        const noteFetched = jest.fn();
        const bridge = {
            glyphHasCatchUpRevision: jest.fn(() => true),
            listGlyphRevisionTokens: jest.fn(() => [
                { glyphId: 'ok', revision: 'peer:5' },
                { glyphId: 'bad', revision: 'peer:6' }
            ]),
            listLiveGlyphDocumentIds: jest.fn(() => []),
            layoutDocumentIds: jest.fn(() => []),
            retiredLayoutDocumentIds: jest.fn(() => []),
            noteGlyphRevisionFetched: noteFetched,
            beginDeferredAfterSync: jest.fn(),
            endDeferredAfterSync: jest.fn()
        };
        const session = new CloudLiveSession({
            assetId: 'asset-ct43',
            websiteBaseUrl: 'https://counterpunch.space',
            token: 'tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct43',
            bridge
        });
        session._httpPublishedGlyphIdsNeedingCatchUp.add('glyph:ok');
        session._httpPublishedGlyphIdsNeedingCatchUp.add('glyph:bad');

        // Make `catchUpCloudDocument` succeed for glyph:ok and reject for glyph:bad
        // so `catchUpDocuments` attaches a real `catchUpBatchOutcome` to the thrown error.
        jest.spyOn(
            cloudAdapterSupport,
            'catchUpCloudDocument'
        ).mockImplementation(async ({ documentId }) => {
            if (documentId === 'glyph:ok') return true;
            throw new Error('simulated failure for glyph:bad');
        });

        await expect(session._catchUpLiveSubsetAndDeps()).rejects.toThrow(
            'simulated failure for glyph:bad'
        );
        expect(
            session._httpPublishedGlyphIdsNeedingCatchUp.has('glyph:ok')
        ).toBe(false);
        expect(
            session._httpPublishedGlyphIdsNeedingCatchUp.has('glyph:bad')
        ).toBe(true);
        expect(noteFetched).toHaveBeenCalledTimes(1);
        expect(noteFetched).toHaveBeenCalledWith('ok', 'peer:5');
        session.disconnect();
    });

    test('CT-44: _publishHttpHead post-ack catch-up settles pre-fetch feed revision on success', async () => {
        const noteFetched = jest.fn();
        const bridge = {
            hasLoadedDocumentState: jest.fn(() => true),
            listGlyphRevisionTokens: jest.fn(() => [
                { glyphId: 'g1', revision: 'peer:7' }
            ]),
            noteGlyphRevisionFetched: noteFetched
        };
        const session = new CloudLiveSession({
            assetId: 'asset-ct44',
            websiteBaseUrl: 'https://counterpunch.space',
            token: 'tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct44',
            bridge
        });
        // Seed a cursor of 10 so acked.lastLogId=15 > expectedLogId=11 triggers catch-up.
        cloudAdapterSupport.rememberGlyphLogCursor(bridge, 'glyph:g1', 10);

        jest.spyOn(
            cloudAdapterSupport,
            'publishCloudDocumentUpdate'
        ).mockImplementation(async ({ onAck }) => {
            onAck?.({ lastLogId: 15, partCount: 1 });
            return true;
        });
        const catchUpSpy = jest
            .spyOn(session, 'catchUpDocuments')
            .mockResolvedValue(['glyph:g1']);

        const packet = {
            update: new Uint8Array([1, 2, 3]),
            collaborationMessage: {
                transactionId: 'tx-ct44',
                changes: []
            },
            seq: 1,
            partSeqs: null,
            walRecord: null,
            written: true,
            envelopeFitted: true
        };
        const outbox = {
            packets: [packet],
            phase: {
                kind: 'sending',
                attempts: 0,
                refreshed: false,
                lastRefreshedToken: null
            }
        };
        session._transportStates.set('glyph:g1', {
            kind: 'http',
            outbox
        });

        await session._publishHttpHead('glyph:g1', outbox, packet);
        await Promise.resolve();
        await Promise.resolve();

        expect(catchUpSpy).toHaveBeenCalledWith(
            [{ documentId: 'glyph:g1' }],
            { includeLiveDocuments: false, matchCoreRevision: false }
        );
        expect(noteFetched).toHaveBeenCalledTimes(1);
        expect(noteFetched).toHaveBeenCalledWith('g1', 'peer:7');
        expect(
            session._httpPublishedGlyphIdsNeedingCatchUp.has('glyph:g1')
        ).toBe(false);
        session.disconnect();
    });

    test('CT-45: resumeAfterSignIn catches up joined layout rooms when didBootstrapRoomState is not true', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-ct45',
            websiteBaseUrl: 'https://counterpunch.space',
            token: 'tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct45',
            bridge: {}
        });
        session._desiredDocumentIds.add('catalog:0');
        const layoutAdapter = {
            didBootstrapRoomState: jest.fn(() => false),
            resumeAfterSignIn: jest.fn(),
            disconnect: jest.fn()
        };
        jest.spyOn(session, '_connectDocument').mockImplementation(
            async (docId) => {
                if (docId === 'catalog:0') {
                    session._transportStates.set(docId, {
                        kind: 'socket',
                        adapter: layoutAdapter,
                        pendingOutbox: null
                    });
                }
            }
        );
        const catchUpLayoutSpy = jest
            .spyOn(session, '_catchUpJoinedLayoutRooms')
            .mockImplementation(() => undefined);
        jest.spyOn(session, '_pumpHttpPublishQueue').mockImplementation(
            () => undefined
        );
        jest.spyOn(session, '_replayPendingHttpWal').mockResolvedValue(
            undefined
        );

        await session.resumeAfterSignIn();
        await Promise.resolve();

        expect(catchUpLayoutSpy).toHaveBeenCalledTimes(1);
        expect(catchUpLayoutSpy).toHaveBeenCalledWith(['catalog:0']);
        session.disconnect();
    });

    test('CT-46: session swap during glyph catch-up re-enqueues targets that did not reach tail', async () => {
        const plugin = new CloudPlugin();
        const bridge = {
            hasResidentGlyphDocument: jest.fn(() => true),
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            listGlyphRevisionTokens: jest.fn(() => [
                { glyphId: 'g1', revision: 'peer:1' },
                { glyphId: 'g2', revision: 'peer:2' }
            ]),
            glyphHasCatchUpRevision: jest.fn(() => false)
        };
        let resolveBatch;
        const oldSession = {
            hasLiveDocument: jest.fn(() => false),
            catchUpDocuments: jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveBatch = resolve;
                    })
            )
        };
        const newSession = {
            hasLiveDocument: jest.fn(() => false),
            catchUpDocuments: jest.fn(() => Promise.resolve([]))
        };
        plugin._activeAssetId = 'asset-ct46';
        plugin._activeAssetSizeBridge = bridge;
        plugin._liveSession = oldSession;

        plugin._enqueueGlyphCatchUp(['g1', 'g2'], { includeUnloaded: true });
        expect(oldSession.catchUpDocuments).toHaveBeenCalledTimes(1);

        // Swap to a new live session on the same bridge before the batch resolves.
        plugin._liveSession = newSession;
        const reenqueueSpy = jest.spyOn(plugin, '_enqueueGlyphCatchUp');

        // Only glyph:g1 reached tail; glyph:g2 did NOT.
        resolveBatch(['glyph:g1']);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(reenqueueSpy).toHaveBeenCalledWith(['g2'], {
            includeUnloaded: true
        });
    });

    test('CW-87 & CW-88: direct Rust dispatch for _patchDrawingFromYDocInner and _collectDrawingFingerprintSnapshot', () => {
        const engine = new PatchSyncEngine('cw87-cw88');
        engine.initFromJson(makeFont(['A']));
        const backend = getRustDocBackend();

        // CW-87: spy/mock `yrs_drawing_to_rust_doc`
        const hadDrawFn = typeof backend.yrs_drawing_to_rust_doc === 'function';
        const drawSpy = hadDrawFn
            ? jest.spyOn(backend, 'yrs_drawing_to_rust_doc')
            : (backend.yrs_drawing_to_rust_doc = jest.fn(() => true));

        // CW-88: spy/mock `doc_compute_drawing_fingerprint`
        const hadFpFn =
            typeof backend.doc_compute_drawing_fingerprint === 'function';
        const fpSpy = hadFpFn
            ? jest.spyOn(backend, 'doc_compute_drawing_fingerprint')
            : (backend.doc_compute_drawing_fingerprint = jest.fn(
                  () => 'rust-fp-m1'
              ));

        try {
            const patched = engine._patchDrawingFromYDocInner({
                glyphName: 'A',
                layerId: 'm1'
            });
            expect(patched).toBe(true);
            expect(drawSpy).toHaveBeenCalledTimes(1);

            const snap = engine._collectDrawingFingerprintSnapshot([
                { glyphName: 'A', layerId: 'm1' }
            ]);
            expect(fpSpy).toHaveBeenCalledTimes(1);
            expect(snap.size).toBe(1);
            const [entry] = [...snap.values()];
            expect(entry.glyphName).toBe('A');
            expect(entry.layerId).toBe('m1');
            expect(typeof entry.fingerprint).toBe('string');
            expect(entry.fingerprint.length).toBeGreaterThan(0);
        } finally {
            if (!hadDrawFn) delete backend.yrs_drawing_to_rust_doc;
            if (!hadFpFn) delete backend.doc_compute_drawing_fingerprint;
        }
    });
});
