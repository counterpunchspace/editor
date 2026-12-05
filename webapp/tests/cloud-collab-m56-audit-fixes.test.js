/**
 * Cycle 56 cloud/collab audit regression tests (CO-1, CO-2, CO-3).
 */
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');

function makeCatchUpHost(overrides = {}) {
    const engine = new PatchSyncEngine();
    const bridge = {
        listGlyphRevisionTokens: () => [{ glyphId: 'g1', revision: 'rev-1' }],
        glyphDocumentIdForName: (name) => (name === 'A' ? 'glyph:g1' : null),
        glyphNameForId: (id) => (id === 'g1' ? 'A' : null),
        hasResidentGlyphDocument: () => true,
        isDeletedGlyphDocument: () => false,
        isEmptyGlyphDocument: () => false,
        catalogGlyphIsInModel: () => true,
        glyphHasCatchUpRevision: () => false,
        noteGlyphRevisionFetched: jest.fn(),
        noteGlyphCatchUpInFlight: (docId, active) =>
            engine.noteGlyphCatchUpInFlight(docId, active),
        noteGlyphCatchUpPending: (docId, pending) =>
            engine.noteGlyphCatchUpPending(docId, pending),
        ...overrides.bridge
    };
    const catchUpDocuments = jest.fn(async (targets) =>
        targets.map((t) => t.documentId)
    );
    const session = {
        hasSyncedLiveDocument: () => false,
        catchUpDocuments,
        ...overrides.session
    };
    const host = {
        _liveSession: session,
        _activeAssetId: 'asset-co1',
        _activeAssetSizeBridge: bridge,
        _seenGlyphRevisions: new Map([['g1', 'rev-1']]),
        _glyphRevisionSnapshotReady: true,
        _glyphCatchUpStates: new Map(),
        _glyphCatchUpRetryTimer: null,
        _updateConnectionStatus: jest.fn(),
        _scheduleResidentClosureHydration: jest.fn(),
        ...cloudPluginCatchUpMethods,
        ...overrides.host
    };
    return { host, bridge, engine, session, catchUpDocuments };
}

describe('Cycle 56 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('CO-1: re-enqueuing a retry-queued glyph before the 1500ms retry timer clears noteGlyphCatchUpPending and leaves no guard leak', async () => {
        jest.useFakeTimers();
        const { host, engine, catchUpDocuments } = makeCatchUpHost();

        // 1. Schedule a retry for g1 (sets pending-retry with queuedForRetry: true
        //    and adds 'glyph:g1' to PatchSyncEngine._glyphCatchUpPending).
        host._scheduleGlyphCatchUpRetry(['g1']);
        expect(engine._glyphCatchUpPending.has('glyph:g1')).toBe(true);
        expect(engine._glyphCatchUpInFlight.has('glyph:g1')).toBe(false);
        expect(engine.hasGlyphCatchUp('glyph:g1')).toBe(true);

        // 2. Before the 1500ms timer fires, a new catch-up is enqueued directly.
        host._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
        expect(catchUpDocuments).toHaveBeenCalledTimes(1);
        expect(engine._glyphCatchUpInFlight.has('glyph:g1')).toBe(true);
        expect(engine._glyphCatchUpPending.has('glyph:g1')).toBe(false);

        // 3. Let the catch-up promise settle.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // 4. Advance past the 1500ms retry timer.
        jest.advanceTimersByTime(1600);

        // Guard must be completely cleared (no permanent 'pending' leak).
        expect(engine._glyphCatchUpPending.has('glyph:g1')).toBe(false);
        expect(engine._glyphCatchUpInFlight.has('glyph:g1')).toBe(false);
        expect(engine.hasGlyphCatchUp('glyph:g1')).toBe(false);
        expect(engine.glyphCatchUpGuardCount).toBe(0);
        expect(host._glyphCatchUpStates.has('glyph:g1')).toBe(false);
    });

    test('CO-1: settling a retry-queued glyph early clears queuedForRetry and noteGlyphCatchUpPending so the timer does not re-enqueue it', () => {
        jest.useFakeTimers();
        let hasRevision = false;
        const { host, engine, catchUpDocuments } = makeCatchUpHost({
            bridge: {
                glyphHasCatchUpRevision: () => hasRevision
            }
        });

        // 1. Schedule a retry for g1.
        host._scheduleGlyphCatchUpRetry(['g1']);
        expect(engine._glyphCatchUpPending.has('glyph:g1')).toBe(true);

        // 2. The glyph already holds the revision when _enqueueGlyphCatchUp checks it.
        hasRevision = true;
        host._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });

        // Settling must immediately clear the pending unload guard and prune state.
        expect(engine._glyphCatchUpPending.has('glyph:g1')).toBe(false);
        expect(engine.hasGlyphCatchUp('glyph:g1')).toBe(false);
        expect(host._glyphCatchUpStates.has('glyph:g1')).toBe(false);

        // 3. Advancing past the 1500ms retry timer must NOT trigger a redundant fetch.
        jest.advanceTimersByTime(1600);
        expect(catchUpDocuments).not.toHaveBeenCalled();
    });
});
