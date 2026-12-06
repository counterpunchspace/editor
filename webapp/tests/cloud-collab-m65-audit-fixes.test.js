/**
 * Cycle 65 cloud/collab audit regression tests (CO-1, CT-263).
 */
const {
    CloudDurableWal,
    CloudWalPersistError
} = require('../js/cloud-durable-wal');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { collaborationMessageKey } = require('../js/collaboration-message');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { PatchSyncEngine } = require('../js/patch-sync-engine');

function makeEngine(glyphNames = ['G']) {
    const engine = new PatchSyncEngine({ windowId: 'win-m65' });
    const fontData = {
        masters: [{ id: 'M1', name: 'Regular', location: {} }],
        axes: [],
        glyphOrder: [...glyphNames],
        glyphs: glyphNames.map((name) => ({
            name,
            codepoints: [],
            layers: [
                {
                    id: 'M1',
                    master: { type: 'DefaultForMaster', master: 'M1' },
                    width: 500,
                    shapes: []
                }
            ]
        }))
    };
    engine.initFromJson(fontData);
    return engine;
}

describe('Cycle 65 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowRole;
        delete window.windowSync;
        delete window.patchSyncEngine;
        delete window.fontManager;
    });

    test('CO-1: _settleOneGlyphCatchUp settledDeletion passes { applied: false } so gen-2 resurrection revision is not poisoned in _appliedGlyphRevisions', async () => {
        const engine = makeEngine(['G']);
        try {
            const glyphId = engine._glyphIdByName.get('G');
            const docId = `glyph:${glyphId}`;
            const revGen2 = 'rev-gen2';

            // Simulate gen 1 tombstone already in catalog while shard is still
            // resident and non-empty, and gen 2 resurrection revision already
            // arrived on the feed before gen 2 catalog un-delete & glyph bytes.
            engine._glyphRevisionFeed.set(glyphId, revGen2);
            engine._glyphRevisionsAwaitingFetch.set(
                glyphId,
                new Set([revGen2])
            );

            let tombstoned = true;
            let emptied = false;
            let inModel = true;

            jest.spyOn(engine, 'isDeletedGlyphDocument').mockImplementation(
                (id) => (id === docId ? tombstoned : false)
            );
            jest.spyOn(engine, 'isEmptyGlyphDocument').mockImplementation(
                (id) => (id === docId ? emptied : false)
            );
            jest.spyOn(engine, 'catalogGlyphIsInModel').mockImplementation(
                (id) => (id === docId ? inModel : true)
            );
            jest.spyOn(
                engine,
                'materializeResidentCatalogGlyph'
            ).mockImplementation(() => {});
            const noteSpy = jest.spyOn(engine, 'noteGlyphRevisionFetched');

            const catchUpDocuments = jest.fn(async (targets) => {
                // First catch-up downloads gen 1 deletion tail: shard becomes empty.
                emptied = true;
                inModel = false;
                return targets.map((t) => t.documentId);
            });

            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-m65';
            plugin._activeAssetSizeBridge = engine;
            plugin._liveSession = {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments
            };

            // Step 1: shard is resident & non-empty so it bypasses the line-605
            // 'deleted' skip branch and runs catchUpDocuments with rev-gen2.
            plugin._enqueueGlyphCatchUp([glyphId], { includeUnloaded: true });
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(catchUpDocuments).toHaveBeenCalledTimes(1);
            expect(noteSpy).toHaveBeenCalledWith(glyphId, revGen2, {
                applied: false
            });
            // Awaiting-fetch cleared, but _appliedGlyphRevisions is NOT poisoned.
            expect(engine._glyphRevisionsAwaitingFetch.has(glyphId)).toBe(
                false
            );
            expect(engine.glyphHasCatchUpRevision(docId, revGen2)).toBe(false);

            // Step 2: gen 2 catalog un-delete clears tombstone -> catch-up must
            // actually fetch gen 2 instead of skipping with 'has revision'.
            tombstoned = false;
            catchUpDocuments.mockClear();
            plugin._enqueueGlyphCatchUp([glyphId], { includeUnloaded: true });
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(catchUpDocuments).toHaveBeenCalledTimes(1);
        } finally {
            engine.destroy();
        }
    });

    test('CO-1: _settleOneGlyphCatchUp settledDeletion via emptied shard before catalog tombstone also passes { applied: false }', async () => {
        const plugin = new CloudPlugin();
        const noteGlyphRevisionFetched = jest.fn();
        const docId = 'glyph:g-empty-tail';
        let emptied = false;

        const bridge = {
            hasSparseWorkingSet: () => false,
            hasResidentGlyphDocument: (id) => id === docId,
            isDeletedGlyphDocument: () => false,
            isEmptyGlyphDocument: (id) => id === docId && emptied,
            catalogGlyphIsInModel: () => false,
            materializeResidentCatalogGlyph: () => {},
            glyphHasCatchUpRevision: () => false,
            getGlyphRevisionToken: (id) =>
                id === 'g-empty-tail' ? 'rev-gen2' : undefined,
            listGlyphRevisionTokens: () => [
                { glyphId: 'g-empty-tail', revision: 'rev-gen2' }
            ],
            noteGlyphRevisionFetched
        };
        plugin._activeAssetId = 'asset-m65';
        plugin._activeAssetSizeBridge = bridge;
        plugin._liveSession = {
            hasSyncedLiveDocument: () => false,
            catchUpDocuments: jest.fn(async (targets) => {
                emptied = true;
                return targets.map((t) => t.documentId);
            })
        };

        plugin._enqueueGlyphCatchUp(['g-empty-tail'], {
            includeUnloaded: true
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith(
            'g-empty-tail',
            'rev-gen2',
            { applied: false }
        );
    });

    test('CO-1: normal modeled glyph catch-up still records revision as applied (CT-205 preserved)', async () => {
        const plugin = new CloudPlugin();
        const noteGlyphRevisionFetched = jest.fn();
        const docId = 'glyph:g-live';

        const bridge = {
            hasSparseWorkingSet: () => false,
            hasResidentGlyphDocument: (id) => id === docId,
            isDeletedGlyphDocument: () => false,
            isEmptyGlyphDocument: () => false,
            catalogGlyphIsInModel: () => true,
            materializeResidentCatalogGlyph: () => {},
            glyphHasCatchUpRevision: () => false,
            getGlyphRevisionToken: (id) =>
                id === 'g-live' ? 'rev-live' : undefined,
            listGlyphRevisionTokens: () => [
                { glyphId: 'g-live', revision: 'rev-live' }
            ],
            noteGlyphRevisionFetched
        };
        plugin._activeAssetId = 'asset-m65';
        plugin._activeAssetSizeBridge = bridge;
        plugin._liveSession = {
            hasSyncedLiveDocument: () => false,
            catchUpDocuments: jest.fn(async (targets) =>
                targets.map((t) => t.documentId)
            )
        };

        plugin._enqueueGlyphCatchUp(['g-live'], { includeUnloaded: true });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith(
            'g-live',
            'rev-live'
        );
    });

    test('CT-263: CloudDurableWal.holdStaged ignores keys already in _ackedKeys', async () => {
        const wal = new CloudDurableWal();
        try {
            wal._putRows = jest.fn(async () => {});
            wal._deleteKeys = jest.fn(async () => {});
            const key = {
                assetId: 'asset-m65',
                documentId: 'glyph:g1',
                clientTransactionId: 'tx-acked-1'
            };
            await wal.acknowledgeMany(key.assetId, key.documentId, [
                key.clientTransactionId
            ]);
            expect(wal.isAcknowledged(key)).toBe(true);

            wal.holdStaged(key);
            expect(wal.isHeldStaged(key)).toBe(false);
            expect(wal._heldStaged.size).toBe(0);
        } finally {
            wal.close();
        }
    });

    test('CT-263: CloudLiveSession.stageHeldUpdate racing after HTTP/WS ack does not leak _heldStaged and still drops replaceId', async () => {
        const bridge = {
            onLocalUpdate: () => () => {},
            offLocalUpdate: () => {},
            onDocumentLoaded: () => () => {},
            markDocumentBroken: jest.fn()
        };
        const session = new CloudLiveSession({
            assetId: 'asset-m65',
            websiteBaseUrl: 'https://site.test',
            token: 'token-1',
            roomUrl: 'wss://rooms.test/asset-m65',
            bridge
        });
        try {
            const wal = session._wal;
            wal._putRows = jest.fn(async () => {});
            wal._deleteKeys = jest.fn(async () => {});
            wal._lifecycle = { kind: 'ready', loaded: true };
            session._walLoadState = { kind: 'loaded' };
            const docId = 'glyph:g1';
            const makeEnvelope = (transactionId) => ({
                version: 1,
                transactionId,
                source: 'local',
                changes: [
                    {
                        path: 'glyphs.G:layers.M1.width',
                        op: 'replace',
                        oldValue: 500,
                        newValue: 520
                    }
                ],
                metadata: { windowId: 'win-m65', label: 'Edit width' }
            });

            // Stage an earlier row (`tx-old`) so we verify `replaceId` is still dropped.
            const oldEnvelope = makeEnvelope('tx-old');
            const oldKey = collaborationMessageKey(oldEnvelope);
            await session.stageHeldUpdate(
                new Uint8Array([1, 2, 3]),
                oldEnvelope,
                docId
            );
            expect(
                wal.isHeldStaged({
                    assetId: 'asset-m65',
                    documentId: docId,
                    clientTransactionId: oldKey
                })
            ).toBe(true);

            // Simulate HTTP outbox acknowledging `tx-acked` before deferred
            // `stageHeldUpdate` runs for `tx-acked`.
            const ackedEnvelope = makeEnvelope('tx-acked');
            const ackedKey = collaborationMessageKey(ackedEnvelope);
            session._rememberAckedClientTx(docId, [ackedKey]);
            await wal.acknowledgeMany('asset-m65', docId, [ackedKey]);

            const ok = await session.stageHeldUpdate(
                new Uint8Array([4, 5, 6]),
                ackedEnvelope,
                docId,
                oldKey
            );
            expect(ok).toBe(true);
            expect(wal._heldStaged.size).toBe(0);
            expect(wal.pendingCount).toBe(0);
        } finally {
            session.disconnect();
        }
    });

    test('CT-263: PatchSyncEngine._persistOutgoingInOrder calls onWritten (staged.release) on CloudWalPersistError so superseded stagedId is dropped', async () => {
        const engine = makeEngine(['G']);
        try {
            const onWritten = jest.fn();
            const quotaError = new CloudWalPersistError(
                Object.assign(new Error('Quota exceeded'), {
                    name: 'QuotaExceededError'
                })
            );
            const brokenSpy = jest.spyOn(engine, 'markDocumentBroken');
            const reportSpy = jest
                .spyOn(engine, '_reportCloudPersistFailure')
                .mockImplementation(() => {});

            engine._persistOutgoingInOrder(
                () => Promise.reject(quotaError),
                new Uint8Array([1, 2, 3]),
                'glyph:g1',
                true,
                undefined,
                onWritten
            );
            await engine.waitForPendingCloudCommits();

            expect(reportSpy).toHaveBeenCalledWith('glyph:g1', quotaError);
            expect(brokenSpy).not.toHaveBeenCalled();
            expect(onWritten).toHaveBeenCalledTimes(1);
        } finally {
            engine.destroy();
        }
    });
});
