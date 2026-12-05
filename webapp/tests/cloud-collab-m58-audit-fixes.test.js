/**
 * Cycle 58 cloud/collab audit regression tests (CO-1, SY-2).
 */
const {
    CloudPlugin,
    OFFLINE_PAUSED_READ_ONLY_REASON,
    WRITE_ACCESS_READ_ONLY_REASON
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { OFFLINE_LEVEL_EVENT } = require('../js/offline-strip');
const {
    seedGlyphIdsFromText
} = require('../js/filesystem-plugins/cloud-font-deps');

describe('Cycle 58 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowRole;
        delete window.windowSync;
        delete window.patchSyncEngine;
    });

    test('CO-1: disconnectFromRoom broadcasts detached state with readOnlyReason: null and offlineLevel: none after clearing active asset', () => {
        const plugin = new CloudPlugin();
        const broadcasted = [];
        const setReadOnly = jest.fn();
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        window.windowSync = {
            broadcastCloudConnectionStatus: (state) => broadcasted.push(state),
            notifyCloudBootstrapReady: jest.fn()
        };

        plugin._activeAssetId = 'asset-ro';
        plugin._readOnlyEngine = { setReadOnly };
        plugin._cacheAssetRole('asset-ro', 'viewer');
        plugin._offlineEditLimit.noteStatus('disconnected');
        broadcasted.length = 0;
        setReadOnly.mockClear();

        plugin.disconnectFromRoom();

        expect(setReadOnly).toHaveBeenLastCalledWith(null);
        expect(broadcasted.length).toBeGreaterThanOrEqual(1);
        const last = broadcasted[broadcasted.length - 1];
        expect(last.assetId).toBeNull();
        expect(last.status).toBe('disconnected');
        expect(last.readOnlyReason).toBeNull();
        expect(last.offlineLevel).toBe('none');
    });

    test('CO-1: linked window applyRelayedConnectionState({ assetId: null }) clears read-only engine lock even when readOnlyReason is omitted', () => {
        const plugin = new CloudPlugin();
        const setReadOnly = jest.fn();
        window.windowRole = {
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        window.patchSyncEngine = { setReadOnly };

        const offlineEvents = [];
        const onOffline = (e) => offlineEvents.push(e.detail);
        window.addEventListener(OFFLINE_LEVEL_EVENT, onOffline);
        try {
            plugin.applyRelayedConnectionState({
                assetId: 'asset-paused',
                status: 'disconnected',
                offlineLevel: 'paused',
                readOnlyReason: OFFLINE_PAUSED_READ_ONLY_REASON
            });
            expect(setReadOnly).toHaveBeenLastCalledWith(
                OFFLINE_PAUSED_READ_ONLY_REASON
            );
            expect(plugin.relayedCloudState.kind).toBe('active');

            setReadOnly.mockClear();
            offlineEvents.length = 0;

            plugin.applyRelayedConnectionState({
                assetId: null,
                status: 'disconnected'
            });

            expect(setReadOnly).toHaveBeenCalledWith(null);
            expect(plugin.relayedCloudState).toEqual({ kind: 'none' });
            expect(offlineEvents).toEqual([{ assetId: null, level: 'none' }]);

            // Also verify viewer read-only clears when assetId becomes null.
            plugin.applyRelayedConnectionState({
                assetId: 'asset-viewer',
                status: 'connected',
                offlineLevel: 'none',
                readOnlyReason: WRITE_ACCESS_READ_ONLY_REASON
            });
            setReadOnly.mockClear();
            plugin.applyRelayedConnectionState({
                assetId: null,
                status: 'disconnected'
            });
            expect(setReadOnly).toHaveBeenCalledWith(null);
        } finally {
            window.removeEventListener(OFFLINE_LEVEL_EVENT, onOffline);
        }
    });

    test('SY-2: seedGlyphIdsFromText parses chained slash-delimited glyph names without swallowing the next slash', () => {
        const fontJson = {
            glyphCatalog: {
                g1: {
                    glyphId: 'g1',
                    name: 'a.ss01',
                    codepoints: [],
                    deleted: false
                },
                g2: {
                    glyphId: 'g2',
                    name: 'b.ss01',
                    codepoints: [],
                    deleted: false
                },
                g3: {
                    glyphId: 'g3',
                    name: 'c.ss01',
                    codepoints: [],
                    deleted: false
                },
                g4: {
                    glyphId: 'g4',
                    name: 'a',
                    codepoints: [97],
                    deleted: false
                },
                g5: {
                    glyphId: 'g5',
                    name: 'slash',
                    codepoints: [47],
                    deleted: false
                }
            },
            codepointIndex: {
                97: ['g4'],
                47: ['g5']
            }
        };

        expect(seedGlyphIdsFromText(fontJson, '/a.ss01/b.ss01')).toEqual([
            'g1',
            'g2'
        ]);
        expect(
            seedGlyphIdsFromText(fontJson, '/a.ss01/b.ss01/c.ss01 a')
        ).toEqual(['g1', 'g2', 'g3', 'g4']);
        expect(seedGlyphIdsFromText(fontJson, '//a')).toEqual(['g5', 'g4']);
    });
});
