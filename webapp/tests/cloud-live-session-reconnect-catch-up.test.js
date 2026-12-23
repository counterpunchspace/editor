// The reconnect barrier waits for the layout rooms' sockets, then used to
// download every layout room's /state again. For these rooms /state is the
// checkpoint alone, which a synced socket already has; only rooms without a
// synced socket are loaded over HTTP now.

jest.mock('../js/cloud-adapter', () => {
    const actual = jest.requireActual('../js/cloud-adapter');
    return { ...actual, catchUpCloudDocument: jest.fn(async () => true) };
});

const { CloudLiveSession } = require('../js/cloud-live-session');

test('reconnect catch-up loads only layout rooms whose socket is not synced', async () => {
    const session = new CloudLiveSession({
        assetId: 'asset-1',
        websiteBaseUrl: 'https://editor.example',
        token: 'token',
        roomUrl: 'wss://rooms.example/room/asset-1',
        bridge: {
            layoutDocumentIds: () => ['features', 'kerning:0', 'kerning:1'],
            retiredLayoutDocumentIds: () => ['kerning:9'],
            listGlyphRevisionTokens: () => []
        },
        bootstrapMode: 'skip'
    });
    const adapter = (synced) => ({ isTransportSynced: () => synced });
    session._transportStates.set('features', {
        kind: 'socket',
        adapter: adapter(true)
    });
    session._transportStates.set('kerning:0', {
        kind: 'socket',
        adapter: adapter(true)
    });
    session._transportStates.set('kerning:1', {
        kind: 'socket',
        adapter: adapter(false)
    });
    session._transportStates.set('kerning:9', {
        kind: 'socket',
        adapter: adapter(true)
    });
    const loaded = [];
    session._catchUpDocumentsOverHttp = jest.fn(async (ids) => {
        loaded.push(...ids);
    });
    session.catchUpDocuments = jest.fn(async () => {});
    await session._catchUpLiveSubsetAndDeps();
    expect(loaded).toEqual(['kerning:1']);
});

test('CT-3: initial connect catches up stale resident liveGlyphs while still skipping up-to-date ones', async () => {
    const bridge = {
        layoutDocumentIds: () => [],
        retiredLayoutDocumentIds: () => [],
        listGlyphRevisionTokens: () => [
            { glyphId: 'g-stale', revision: 'rev-2' },
            { glyphId: 'g-fresh', revision: 'rev-1' },
            { glyphId: 'g-nonres', revision: 'rev-1' }
        ],
        listLiveGlyphDocumentIds: () => ['glyph:g-stale', 'glyph:g-fresh'],
        hasResidentGlyphDocument: (docId) =>
            docId === 'glyph:g-stale' || docId === 'glyph:g-fresh',
        glyphHasCatchUpRevision: (docId, rev) =>
            docId === 'glyph:g-fresh' && rev === 'rev-1'
    };
    const session = new CloudLiveSession({
        assetId: 'asset-ct3',
        websiteBaseUrl: 'https://editor.example',
        token: 'token',
        roomUrl: 'wss://rooms.example/room/asset-ct3',
        bridge,
        bootstrapMode: 'skip'
    });
    session._desiredDocumentIds.add('glyph:g-stale');
    session._desiredDocumentIds.add('glyph:g-fresh');
    session._desiredDocumentIds.add('glyph:g-nonres');

    const caughtUp = [];
    session._catchUpDocumentsOverHttp = jest.fn(async () => {});
    session.catchUpDocuments = jest.fn(async (targets) => {
        const ids = targets.map((t) => t.documentId);
        caughtUp.push(...ids);
        return ids;
    });

    await session._catchUpLiveSubsetAndDeps({ isInitialConnect: true });

    expect(caughtUp.sort()).toEqual(['glyph:g-nonres', 'glyph:g-stale']);
    expect(caughtUp).not.toContain('glyph:g-fresh');
});
