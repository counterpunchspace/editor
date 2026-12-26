/**
 * Cycle 9 Wave 1 regression tests:
 * - CT-32: Revision-feed initial-snapshot race ignores non-reply pushes, and sparse
 *          windows still run `_catchUpFromCoreRevisionMap()` on initial snapshot.
 * - CT-33: `PatchSyncEngine.takeBackHistoryEntry` removes contiguous matching rows
 *          across mixed `historyItemId`s (acceptedIds) without stopping early on `runId`.
 * - CT-34: `CloudLiveSession.stageHeldUpdate` forwards `dependsOn` to `_inWalOrder`.
 * - PM-70: `setWorkerDocumentReplaceCallback(cb, { lazyState: true })` invokes the
 *          callback with empty bytes without eagerly calling `encodeDocumentState`.
 */

import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { FONT_CORE_DOCUMENT_ID } from '../js/filesystem-plugins/cloud-document-set';

function makeFont(glyphNames = ['A']) {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'Cycle9Test' },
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

describe('Cycle 9 Wave 1 collab & memory fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.changeBridge;
    });

    test('CT-32a: _handleGlyphRevisions ignores non-reply pushes while collecting-snapshot', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-ct32',
            documentId: FONT_CORE_DOCUMENT_ID
        });
        const applyFeed = jest.fn();
        adapter._bridge = { applyGlyphRevisionFeed: applyFeed };
        const reqSpy = jest
            .spyOn(adapter, '_requestGlyphRevisions')
            .mockImplementation(() => {
                adapter._glyphRevisionFeedState.requestInFlight = true;
            });

        adapter._glyphRevisionFeedState = {
            kind: 'collecting-snapshot',
            seq: 0,
            requestInFlight: false,
            pages: []
        };

        // Live push (reply !== true) must NOT complete the snapshot.
        adapter._handleGlyphRevisions({
            afterSeq: 0,
            seq: 5,
            revisions: [{ glyphId: 'g1', revision: 'a:1' }]
        });
        expect(adapter._glyphRevisionFeedState.kind).toBe(
            'collecting-snapshot'
        );
        expect(applyFeed).not.toHaveBeenCalled();
        expect(reqSpy).toHaveBeenCalledTimes(1);

        // Second live push while requestInFlight is true does not duplicate request.
        adapter._handleGlyphRevisions({
            afterSeq: 0,
            seq: 6,
            revisions: [{ glyphId: 'g2', revision: 'a:2' }]
        });
        expect(reqSpy).toHaveBeenCalledTimes(1);
        expect(applyFeed).not.toHaveBeenCalled();

        // Now the real reply arrives and completes the snapshot.
        adapter._handleGlyphRevisions({
            reply: true,
            afterSeq: 0,
            seq: 6,
            hasMore: false,
            revisions: [
                { glyphId: 'g1', revision: 'a:1' },
                { glyphId: 'g2', revision: 'a:2' }
            ]
        });
        expect(adapter._glyphRevisionFeedState.kind).toBe('live');
        expect(applyFeed).toHaveBeenCalledTimes(1);
        expect(applyFeed).toHaveBeenCalledWith(
            [
                { glyphId: 'g1', revision: 'a:1' },
                { glyphId: 'g2', revision: 'a:2' }
            ],
            { initial: true }
        );
        adapter.disconnect();
    });

    test('CT-32b: CloudPlugin onGlyphRevisionFeed runs _catchUpFromCoreRevisionMap even on sparse working sets', () => {
        const plugin = new CloudPlugin();
        let registeredHandler = null;
        const bridge = {
            hasSparseWorkingSet: () => true,
            onCommittedChange: jest.fn(),
            offCommittedChange: jest.fn(),
            onCoreHydrated: jest.fn(),
            offCoreHydrated: jest.fn(),
            onGlyphRevisionFeed: jest.fn((cb) => {
                registeredHandler = cb;
                return () => undefined;
            }),
            onDocumentUpdated: jest.fn(() => () => undefined),
            getGlyphRevisionMap: jest.fn(() => new Map())
        };
        const catchUpSpy = jest
            .spyOn(plugin, '_catchUpFromCoreRevisionMap')
            .mockImplementation(() => undefined);

        try {
            plugin._startTrackingActiveAssetSize('asset-ct32', bridge);
            expect(typeof registeredHandler).toBe('function');
            plugin._glyphRevisionSnapshotReady = true;
            registeredHandler(['g1'], { initial: true });
            expect(plugin._glyphRevisionSnapshotReady).toBe(false);
            expect(catchUpSpy).toHaveBeenCalledTimes(1);
        } finally {
            plugin._stopTrackingActiveAssetSize();
        }
    });

    test('CT-33: takeBackHistoryEntry removes contiguous matching entries across mixed historyItemIds', () => {
        const engine = new PatchSyncEngine('ct33-takeback');
        engine.initFromJson(makeFont(['A']));
        const base = {
            timestamp: 1,
            windowId: 'win-1',
            source: 'local',
            description: 'undo',
            path: 'glyphs.A:width',
            op: 'set',
            oldValue: 500,
            newValue: 600
        };
        engine._changeLog = [
            {
                ...base,
                id: 'e1',
                historyItemId: 'win-1:item-orig',
                historyAction: 'undo',
                targetHistoryItemId: 'win-1:item-orig'
            },
            {
                ...base,
                id: 'e2',
                historyItemId: 'win-1:item-undo-wrapper',
                historyAction: 'undo',
                targetHistoryItemId: 'win-1:item-orig'
            }
        ];

        const removed = engine.takeBackHistoryEntry({
            windowId: 'win-1',
            historyAction: 'undo',
            targetHistoryItemId: 'item-orig',
            entryHistoryItemId: 'item-undo-wrapper'
        });
        expect(removed).toBe(true);
        expect(engine._changeLog).toHaveLength(0);
    });

    test('CT-34: CloudLiveSession.stageHeldUpdate passes dependsOn into _inWalOrder', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-ct34',
            websiteBaseUrl: 'https://counterpunch.space',
            getToken: async () => 'tok'
        });
        const inWalOrderSpy = jest
            .spyOn(session, '_inWalOrder')
            .mockImplementation(async (_docId, _deps, fn) => fn());
        jest.spyOn(session, '_writeOutgoingRow').mockResolvedValue(true);

        const ok = await session.stageHeldUpdate(
            new Uint8Array([1, 2, 3]),
            {
                transactionId: 'tx-1',
                changes: []
            },
            'font-core',
            null,
            ['glyph:g1', 'glyph:g2']
        );
        expect(ok).toBe(true);
        expect(inWalOrderSpy).toHaveBeenCalledWith(
            'font-core',
            ['glyph:g1', 'glyph:g2'],
            expect.any(Function)
        );
    });

    test('PM-70: setWorkerDocumentReplaceCallback({ lazyState: true }) skips eager encodeDocumentState', () => {
        const engine = new PatchSyncEngine('pm70-lazy');
        engine.initFromJson(makeFont(['A']));
        const docIdA = engine.documentIdForPath(['glyphs', 'A']);
        const docA = engine.getDocumentInstance(docIdA);
        const delta = (() => {
            const d = new Y.Doc();
            d.clientID = 77;
            d.transact(() => d.getMap('glyph').set('production_name', 'A.alt'));
            const bytes = Y.encodeStateAsUpdate(d);
            d.destroy();
            return bytes;
        })();

        const encodeSpy = jest.spyOn(engine, 'encodeDocumentState');
        const lazyCb = jest.fn();
        engine.setWorkerDocumentReplaceCallback(lazyCb, { lazyState: true });
        engine._notifyCatchUpDocumentApplied(docIdA, delta, null, 'A', false);
        expect(encodeSpy).not.toHaveBeenCalled();
        expect(lazyCb).toHaveBeenCalledTimes(1);
        expect(lazyCb).toHaveBeenCalledWith(docIdA, new Uint8Array(0), {
            firstTimeHydration: true
        });

        // Default (non-lazy) still encodes eagerly.
        const eagerCb = jest.fn();
        engine.setWorkerDocumentReplaceCallback(eagerCb);
        engine._notifyCatchUpDocumentApplied(docIdA, delta, null, 'A', false);
        expect(encodeSpy).toHaveBeenCalledWith(docIdA);
        expect(eagerCb).toHaveBeenCalledTimes(1);
        expect(eagerCb.mock.calls[0][0]).toBe(docIdA);
        expect(eagerCb.mock.calls[0][1].byteLength).toBeGreaterThan(0);
        expect(docA.getMap('glyph').get('name')).toBe('A');
    });
});
