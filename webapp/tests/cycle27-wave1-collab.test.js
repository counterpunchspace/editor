import * as Y from '../js/rust-yrs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { CloudLiveSession } from '../js/cloud-live-session';
import {
    compactReplayValueIfLarge,
    createLogEntry,
    historyReplayValue,
    isCompactReplayJsonValue,
    unpackReplayValue
} from '../js/change-log';
import {
    getErrorMessage,
    isAutomatedSession,
    lruGet,
    lruSet
} from '../js/type-guards';

function makeMinimalFont(glyphs = [{ id: 'g-a', name: 'a', layers: [] }]) {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'M1', name: 'Regular', location: {} }],
        glyphs,
        glyphOrder: glyphs.map((g) => g.name)
    };
}

function makeFakeJwt(role = 'editor') {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(JSON.stringify({ role })).toString('base64url');
    return `${header}.${payload}.sig`;
}

describe('Cycle 27 Wave 1 — Collab, Memory & Utility TS fixes', () => {
    afterEach(() => {
        delete window.glyphCanvas;
        delete window.windowSync;
        delete window.windowRole;
        delete window.isTestMode;
    });

    test('CT-103: resumeAfterSignIn does not unlock read-only / write-access-lost session on transient refresh failure', async () => {
        const restoreSpy = jest.fn();
        const replaySpy = jest.fn().mockResolvedValue(undefined);
        const session = new CloudLiveSession({
            assetId: 'asset-ct103',
            token: makeFakeJwt('editor'),
            roomUrl: 'wss://rooms.example.com/room/asset-ct103',
            bridge: {},
            refreshCredentials: jest.fn().mockResolvedValue(null)
        });
        session._sessionLifecycle = {
            kind: 'active',
            writeAccess: 'read-only-lost'
        };
        jest.spyOn(session, '_refreshCredentialsOnce').mockResolvedValue(false);
        jest.spyOn(session, '_restoreWriteAccess').mockImplementation(
            restoreSpy
        );
        jest.spyOn(session, '_replayPendingHttpWal').mockImplementation(
            replaySpy
        );

        await session.resumeAfterSignIn();

        expect(restoreSpy).not.toHaveBeenCalled();
        expect(replaySpy).not.toHaveBeenCalled();
        expect(session._sessionLifecycle).toEqual({
            kind: 'active',
            writeAccess: 'read-only-lost'
        });

        // Also verify when !needsRefresh (no refreshCredentials) and writeAccess is read-only-lost:
        const sessionNoRefresh = new CloudLiveSession({
            assetId: 'asset-ct103b',
            token: makeFakeJwt('editor'),
            roomUrl: 'wss://rooms.example.com/room/asset-ct103b',
            bridge: {}
        });
        sessionNoRefresh._sessionLifecycle = {
            kind: 'active',
            writeAccess: 'read-only-lost'
        };
        const restoreSpy2 = jest
            .spyOn(sessionNoRefresh, '_restoreWriteAccess')
            .mockImplementation(() => {});
        jest.spyOn(
            sessionNoRefresh,
            '_replayPendingHttpWal'
        ).mockResolvedValue(undefined);
        jest.spyOn(
            sessionNoRefresh,
            '_pumpHttpPublishQueue'
        ).mockImplementation(() => {});

        await sessionNoRefresh.resumeAfterSignIn();
        expect(restoreSpy2).not.toHaveBeenCalled();
    });

    test('CT-104: _unloadCleanGlyphDocuments protects base glyph shard while editing a *.feaVar.N variation', () => {
        const engine = new PatchSyncEngine();
        const font = makeMinimalFont([
            { id: 'g-a', name: 'a', layers: [] },
            { id: 'g-b', name: 'b', layers: [] }
        ]);
        engine.initFromJson(font);
        window.glyphCanvas = {
            outlineEditor: { currentGlyphName: 'a.feaVar.0' }
        };

        const unloaded = engine._unloadCleanGlyphDocuments([], {
            ignorePeers: true
        });
        expect(unloaded).toContain('g-b');
        expect(unloaded).not.toContain('g-a');
        expect(engine._glyphShards.has('g-a')).toBe(true);
        engine.destroy();
    });

    test('CT-105: _syncSingleGlyphNameIndexFromDoc releases stale _glyphIdByName and unblocks waiting shard on tombstone or empty doc', () => {
        const engine = new PatchSyncEngine();
        const font = makeMinimalFont([{ id: 'g-old', name: 'a', layers: [] }]);
        engine.initFromJson(font);

        // Add a second resident live shard that also wants name 'a' (blocked by g-old).
        const docNew = new Y.Doc();
        docNew.transact(() => {
            docNew.getMap('glyph').set('name', 'a');
        });
        engine._glyphShards.set('g-new', {
            kind: 'live',
            doc: docNew,
            checkpointSha256: null
        });

        // Mark g-old tombstoned in catalog and sync its name index.
        engine._docView().glyphCatalog = {
            'g-old': { name: 'a', deleted: true },
            'g-new': { name: 'a', deleted: false }
        };
        const unblocked = engine._syncSingleGlyphNameIndexFromDoc('g-old');
        expect(unblocked).toEqual(['a']);
        expect(engine._glyphIdByName.get('a')).toBe('g-new');
        expect(engine._glyphNameById.get('g-old')).toBeUndefined();
        expect(engine._glyphNameById.get('g-new')).toBe('a');
        engine.destroy();
    });

    test('PM-211: _mustRetainShardsForLinkedPeers is false on linked windows and _flushHeldCloudPackets reuses staged update', () => {
        const engine = new PatchSyncEngine();
        window.windowSync = { peers: new Map([['main-1', {}]]) };
        window.windowRole = { isLinkedWindow: () => true };
        expect(engine._mustRetainShardsForLinkedPeers()).toBe(false);

        window.windowRole = { isLinkedWindow: () => false };
        expect(engine._mustRetainShardsForLinkedPeers()).toBe(true);

        // Verify _takeStagedHeldGroup exposes staged update + packetCount so _flushHeldCloudPackets skips Y.mergeUpdates.
        const mergeSpy = jest.spyOn(Y, 'mergeUpdates');
        const preMerged = new Uint8Array([1, 2, 3]);
        const p1 = {
            documentId: 'glyph:g-1',
            kind: 'own',
            update: new Uint8Array([1]),
            envelope: null,
            entries: []
        };
        const p2 = {
            documentId: 'glyph:g-1',
            kind: 'own',
            update: new Uint8Array([2]),
            envelope: null,
            entries: []
        };
        const cursor = new Map();
        const groupKey = engine._heldRunKey(cursor, p1);
        engine._stagedHeld.set(groupKey, {
            documentId: 'glyph:g-1',
            update: preMerged,
            envelope: {},
            stagedId: null,
            packetCount: 2,
            written: Promise.resolve()
        });
        const emitted = [];
        jest.spyOn(engine, '_persistAndDeliverToCloud').mockImplementation(
            (u) => {
                emitted.push(u);
            }
        );
        engine._flushHeldCloudPackets([p1, p2]);
        expect(mergeSpy).not.toHaveBeenCalled();
        expect(emitted).toEqual([preMerged]);
        mergeSpy.mockRestore();
        engine.destroy();
    });

    test('PM-212: large replay snapshots (>16 KiB) are compacted in _changeLog and unpacked transparently by historyReplayValue', () => {
        const bigObj = {
            id: 'L1',
            width: 500,
            payload: 'x'.repeat(20 * 1024)
        };
        const compacted = compactReplayValueIfLarge(bigObj);
        expect(isCompactReplayJsonValue(compacted)).toBe(true);
        expect(unpackReplayValue(compacted)).toEqual(bigObj);

        const smallObj = { id: 'L1', width: 500 };
        expect(compactReplayValueIfLarge(smallObj)).toBe(smallObj);

        const engine = new PatchSyncEngine();
        const entry = createLogEntry({
            timestamp: Date.now(),
            windowId: 'w1',
            windowRoleLabel: 'Main',
            historyItemId: 'h1',
            historyAction: 'change',
            transactionLabel: 'Big edit',
            transactionId: 't1',
            op: 'set',
            undoScope: 'layer',
            path: 'glyphs.a:layers.L1',
            oldValue: bigObj,
            newValue: smallObj,
            replayOldValue: bigObj,
            replayNewValue: smallObj
        });
        engine._appendChangeLogEntry(entry);
        const stored = engine._changeLog[engine._changeLog.length - 1];
        expect(isCompactReplayJsonValue(stored.replayOldValue)).toBe(true);
        expect(isCompactReplayJsonValue(stored.oldValue)).toBe(true);
        expect(historyReplayValue(stored, 'undo')).toEqual(bigObj);
        expect(historyReplayValue(stored, 'redo')).toEqual(smallObj);
        engine.destroy();
    });

    test('PM-214: shared type-guards utilities (getErrorMessage, lruGet/lruSet, isAutomatedSession)', () => {
        expect(getErrorMessage(new Error('boom'))).toBe('boom');
        expect(getErrorMessage('plain')).toBe('plain');

        const cache = new Map();
        lruSet(cache, 'a', 1, 2);
        lruSet(cache, 'b', 2, 2);
        expect(lruGet(cache, 'a')).toBe(1); // refreshes 'a'
        lruSet(cache, 'c', 3, 2); // evicts 'b'
        expect(cache.has('b')).toBe(false);
        expect(cache.get('a')).toBe(1);
        expect(cache.get('c')).toBe(3);

        window.isTestMode = () => false;
        expect(isAutomatedSession()).toBe(false);
        window.isTestMode = () => true;
        expect(isAutomatedSession()).toBe(true);
    });
});
