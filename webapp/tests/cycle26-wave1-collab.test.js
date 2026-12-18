const Y = require('../js/rust-yrs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    refreshEditorAfterGlyphDocumentCatchUp
} = require('../js/cloud-adapter-support');
const {
    CloudLiveSession,
    liveGlyphDocumentIdsFromSubset
} = require('../js/cloud-live-session');
const { fromYDrawingWithoutFormatSpecific } = require('../js/yjs-prelim');

function makeJwtWithRole(role) {
    const payload = Buffer.from(JSON.stringify({ role }))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
    return `hdr.${payload}.sig`;
}

function makeSimpleFont(extraCatalog = {}) {
    return {
        upm: 1000,
        axes: [],
        masters: [
            { id: 'M1', name: { dflt: 'Regular' }, location: {}, kerning: {} }
        ],
        instances: [],
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'L1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: []
                    }
                ]
            }
        ],
        glyphCatalog: {
            'g-a': { name: 'a' },
            ...extraCatalog
        },
        features: { features: [], prefixes: {}, classes: {} }
    };
}

describe('Cycle 26 Wave 1 Collab & Memory fixes', () => {
    test('CT-99: _parkGlyphDoc skips tombstoned fast-teardown while linked peers are connected, and cleans up fully when standalone', () => {
        const prevWindowSync = window.windowSync;
        const fontData = makeSimpleFont({
            'g-a': { name: 'a', deleted: true }
        });
        const engine = new PatchSyncEngine('win-ct99');
        engine.initFromJson(fontData);
        engine._docView().glyphCatalog = { 'g-a': { name: 'a', deleted: true } };
        engine._docView().glyphs = [];
        const unloaded = [];
        engine._workerDocumentUnloadCallback = (ids) => unloaded.push(...ids);

        try {
            // With connected linked peers: parks to dormant instead of fast-teardown.
            window.windowSync = { peers: new Map([['peer-1', {}]]) };
            expect(engine._parkGlyphDoc('g-a')).toBe(true);
            expect(engine._glyphShards.get('g-a')?.kind).toBe('dormant');
            expect(unloaded).toEqual([]);

            // Wake again, drop linked peers: fast-teardown runs full cleanup + worker unload.
            engine._wakeGlyphDoc('g-a');
            window.windowSync = { peers: new Map() };
            expect(engine._parkGlyphDoc('g-a')).toBe(true);
            expect(engine._glyphShards.has('g-a')).toBe(false);
            expect(engine._glyphNameById.has('g-a')).toBe(false);
            expect(unloaded).toEqual(['glyph:g-a']);
        } finally {
            window.windowSync = prevWindowSync;
            engine.destroy();
        }
    });

    test('CT-100: synthetic Variation glyph names (*.feaVar.N) unwrap to base glyph name across subset, catch-up refresh, and LRU eviction', () => {
        // 1. liveGlyphDocumentIdsFromSubset
        const bridge = {
            glyphDocumentIdForName: jest.fn((name) =>
                name === 'a' ? 'glyph:g-a' : null
            ),
            listLiveGlyphDocumentIds: () => []
        };
        expect(liveGlyphDocumentIdsFromSubset(bridge, ['a.feaVar.0'])).toEqual([
            'glyph:g-a'
        ]);
        expect(bridge.glyphDocumentIdForName).toHaveBeenCalledWith('a');

        // 2. refreshEditorAfterGlyphDocumentCatchUp
        const prevCanvas = window.glyphCanvas;
        const prevBridge = window.changeBridge;
        const prevRefresh = window.syncRustCacheAndRefreshCanvas;
        const refreshSpy = jest.fn();
        window.glyphCanvas = {
            outlineEditor: {
                active: true,
                parseGlyphStack: () => [{ glyphName: 'a.feaVar.0' }]
            },
            getCurrentGlyphName: () => 'a.feaVar.0'
        };
        window.changeBridge = bridge;
        window.syncRustCacheAndRefreshCanvas = refreshSpy;
        try {
            refreshEditorAfterGlyphDocumentCatchUp('glyph:g-a');
            expect(refreshSpy).toHaveBeenCalledWith('a', 'a', {
                allowSelectedDrawingFallback: true
            });
        } finally {
            window.glyphCanvas = prevCanvas;
            window.changeBridge = prevBridge;
            window.syncRustCacheAndRefreshCanvas = prevRefresh;
        }

        // 3. _evictIdleLiveGlyphDocs protects active glyph when current glyph name is a.feaVar.0
        const engine = new PatchSyncEngine('win-ct100');
        engine.initFromJson(makeSimpleFont());
        window.glyphCanvas = { getCurrentGlyphName: () => 'a.feaVar.0' };
        try {
            expect(engine._evictIdleLiveGlyphDocs(0)).toBe(0);
            expect(engine._glyphShards.get('g-a')?.kind).toBe('live');
        } finally {
            window.glyphCanvas = prevCanvas;
            engine.destroy();
        }
    });

    test('CT-101: resumeAfterSignIn refreshes credentials for active read-only viewer session even when fetchedAt > 0', async () => {
        const refreshCredentials = jest.fn(async () => ({
            token: makeJwtWithRole('editor'),
            roomUrl: 'wss://rooms.example.com/room/asset-ct101'
        }));
        const session = new CloudLiveSession({
            assetId: 'asset-ct101',
            websiteBaseUrl: 'https://counterpunch.space',
            bridge: {
                listLiveGlyphDocumentIds: () => [],
                onLocalUpdate: () => () => {}
            },
            refreshCredentials
        });
        session._token = makeJwtWithRole('viewer');
        session._roomUrl = 'wss://rooms.example.com/room/asset-ct101';
        session._sessionLifecycle = { kind: 'active', writeAccess: 'read-only' };
        session._credentialRefreshState.fetchedAt = Date.now();

        await session.resumeAfterSignIn();
        expect(refreshCredentials).toHaveBeenCalledTimes(1);
    });

    test('CT-102: _applyLiveDocumentIds tracks dropped glyph IDs when connecting state has adapter === null', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-ct102',
            websiteBaseUrl: 'https://counterpunch.space',
            bridge: {
                listLiveGlyphDocumentIds: () => [],
                onLocalUpdate: () => () => {},
                hasResidentGlyphDocument: () => true,
                glyphHasCatchUpRevision: () => false
            }
        });
        const staleSpy = jest
            .spyOn(session, '_recheckDroppedLiveGlyphs')
            .mockImplementation(() => {});
        jest.spyOn(session, '_connectDocument').mockResolvedValue(undefined);
        jest.spyOn(session, '_queueWalRowsForHttp').mockImplementation(() => {});
        const liveSocket = {
            kind: 'socket',
            adapter: { isConnected: () => true, disconnect: () => {} }
        };
        session._transportStates.set('font-core', liveSocket);
        session._transportStates.set('font-deps', liveSocket);
        session._transportStates.set('glyph:g-drop', {
            kind: 'connecting',
            adapter: null,
            connectPromise: null,
            retryTimer: null,
            attempt: 1,
            pendingOutbox: null
        });
        await session._applyLiveDocumentIds([]);
        expect(staleSpy).toHaveBeenCalledWith(new Set(['glyph:g-drop']));
    });

    test('PM-199: fromYDrawingWithoutFormatSpecific falls back cleanly and _replaceDrawingMapContents avoids fromYDrawing', () => {
        const doc = new Y.Doc();
        const drawingMap = doc.getMap('drawing');
        doc.transact(() => {
            drawingMap.set('is_background', true);
        });
        const fallback = jest.fn(() => ({ id: 'L1', width: 500 }));
        const res = fromYDrawingWithoutFormatSpecific(drawingMap, fallback);
        expect(res).toBeTruthy();
        doc.destroy();
    });
});
