/**
 * @jest-environment jsdom
 */
/**
 * CT-47 / CT-48: Save As to the cloud moves the open font only once the new
 * asset is finalized. Before that, a failure or Cancel changes nothing in
 * the original font; after it, the font is the new asset whatever happens.
 */
const { FontDocumentState } = require('../js/font-document-state');
const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    keptSessionRowCount,
    keptSessionRowsWritten
} = require('../js/filesystem-plugins/plugins/cloud-plugin-session-rows');

const SAVED = 'asset-b';

function glyph(id, name, codepoint) {
    return {
        id,
        name,
        codepoints: [codepoint],
        layers: [
            {
                id: `L-${name}`,
                master: { type: 'DefaultForMaster', master: 'M1' },
                width: 600,
                shapes: []
            }
        ]
    };
}

function fontJson() {
    return {
        upm: 1000,
        names: { family_name: { dflt: 'Source' } },
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: { 'A:V': -50 }
            }
        ],
        features: { features: [['kern', 'pos A V -50;']] },
        glyphs: [glyph('g-A', 'A', 65), glyph('g-V', 'V', 86)]
    };
}

describe('Save As to the cloud: finalize is the commit point', () => {
    let saved;
    let plugin;
    let bridge;
    let json;
    let seededShards;
    let duringSeed;

    beforeEach(() => {
        saved = {
            fetch: global.fetch,
            patchSyncEngine: window.patchSyncEngine,
            fontManager: window.fontManager,
            currentFontModel: window.currentFontModel
        };
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 201,
            json: async () => ({
                asset: { id: SAVED, name: 'Copy', role: 'owner' }
            }),
            text: async () => ''
        }));
        seededShards = [];
        duringSeed = () => {};
        jest.spyOn(
            CloudAdapter.prototype,
            'seedDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, shards) => {
            seededShards.push(...shards);
            duringSeed();
            return {
                coreCheckpointLogId: null,
                attestations: shards.map((shard, index) => ({
                    shardId: shard.documentId,
                    checkpointLogId: index + 1,
                    byteLength: shard.bytes.byteLength
                }))
            };
        });
        plugin = new CloudPlugin();
        jest.spyOn(plugin, '_ensureCloudUser').mockResolvedValue({ id: 'u1' });
        jest.spyOn(plugin, '_ensureCloudSizePolicy').mockResolvedValue(null);
        jest.spyOn(plugin, 'getSaveAsBlocker').mockResolvedValue(null);
        jest.spyOn(plugin, 'canAddGlyphs').mockResolvedValue({ allowed: true });
        jest.spyOn(plugin, '_fetchAssetLimits').mockResolvedValue(null);
        jest.spyOn(plugin, '_abortPendingAsset').mockResolvedValue(undefined);
        jest.spyOn(plugin, '_fetchRoomToken').mockResolvedValue({
            token: 'tok',
            roomUrl: 'https://rooms.example/room-b'
        });
        jest.spyOn(plugin, '_finalizePendingAsset').mockResolvedValue(
            undefined
        );
        json = fontJson();
        bridge = new PatchSyncEngine('win-save-as');
        bridge.initFromJson(json);
        window.patchSyncEngine = bridge;
    });

    afterEach(() => {
        plugin._disconnectCurrent();
        bridge.destroy();
        jest.restoreAllMocks();
        global.fetch = saved.fetch;
        window.patchSyncEngine = saved.patchSyncEngine;
        window.fontManager = saved.fontManager;
        window.currentFontModel = saved.currentFontModel;
        document.body.innerHTML = '';
    });

    function openFont(path) {
        window.currentFontModel = { glyphs: [], toJSON: () => json };
        window.fontManager = {
            currentFont: {
                name: 'Source',
                path,
                documentState: new FontDocumentState(() => path === 'asset-a'),
                babelfontData: json,
                fontModel: window.currentFontModel,
                isCloudBacked: () => path === 'asset-a',
                syncJsonFromModel: jest.fn()
            }
        };
    }

    function openCloudFont(readOnly) {
        openFont('asset-a');
        const session = { destroy: jest.fn(), pendingSyncCount: 0 };
        plugin._activeAssetId = 'asset-a';
        plugin._liveSession = session;
        plugin._readOnlyEngine = bridge;
        if (readOnly) bridge.setReadOnly('viewer');
        return session;
    }

    function newSession() {
        const relayed = [];
        return {
            relayed,
            destroy: jest.fn(),
            pendingSyncCount: 0,
            relayForwardedUpdate: jest.fn(async (update, _envelope, id) => {
                relayed.push({ documentId: id, update });
                return true;
            })
        };
    }

    function stateOf(engine) {
        return engine
            .encodeDocumentSet()
            .map((shard) => [
                shard.documentId,
                Buffer.from(shard.bytes).toString('base64')
            ]);
    }

    /** The font a collaborator opens from what the rooms hold. */
    function openFromRooms(relayed) {
        const documents = new Map();
        for (const { documentId, bytes } of seededShards) {
            documents.set(documentId, [bytes]);
        }
        for (const { documentId, update } of relayed) {
            documents.set(documentId, [
                ...(documents.get(documentId) ?? []),
                update
            ]);
        }
        const peer = new PatchSyncEngine('peer');
        peer.applyDocumentSetState(
            [...documents].map(([documentId, updates]) => ({
                documentId,
                bytes: Y.mergeUpdates(updates)
            }))
        );
        const snapshot = JSON.parse(JSON.stringify(peer.getFontJsonSnapshot()));
        peer.destroy();
        return snapshot;
    }

    test.each([
        ['an editor', false],
        ['a viewer', true]
    ])(
        'CT-47: a failed finalize leaves %s’s cloud font connected and as it was',
        async (_who, readOnly) => {
            const session = openCloudFont(readOnly);
            const before = stateOf(bridge);
            plugin._finalizePendingAsset.mockRejectedValue(
                new Error('finalize request failed: 503')
            );

            await expect(plugin.handleSaveAs('Copy')).rejects.toThrow('503');

            expect(session.destroy).not.toHaveBeenCalled();
            expect(plugin._liveSession).toBe(session);
            expect(plugin.activeAssetId).toBe('asset-a');
            expect(bridge.isReadOnly()).toBe(readOnly);
            expect(bridge.roomLayout).toBeNull();
            expect(stateOf(bridge)).toEqual(before);
            expect(plugin._abortPendingAsset).toHaveBeenCalledWith(SAVED);
        }
    );

    test('CT-47: a failed Save As leaves a disk font’s documents and data as they were', async () => {
        openFont('/user/Source.babelfont');
        const before = stateOf(bridge);
        const jsonBefore = JSON.stringify(json);
        plugin._finalizePendingAsset.mockRejectedValue(new Error('offline'));

        await expect(plugin.handleSaveAs('Copy')).rejects.toThrow('offline');

        expect(bridge.roomLayout).toBeNull();
        expect(stateOf(bridge)).toEqual(before);
        expect(JSON.stringify(json)).toBe(jsonBefore);
        expect(window.fontManager.currentFont.path).toBe(
            '/user/Source.babelfont'
        );
    });

    describe('CT-47: finalize without a readable answer', () => {
        let server;
        const answer = (status, body) => ({
            ok: status < 400,
            status,
            json: async () => body,
            text: async () => JSON.stringify(body)
        });

        /** The website’s asset routes; `finalize` answers each attempt. */
        beforeEach(() => {
            server = { state: 'pending', finalize: [], calls: [] };
            plugin._finalizePendingAsset.mockRestore();
            plugin._abortPendingAsset.mockRestore();
            plugin._finalizeRetryDelaysMs = [0, 0];
            jest.spyOn(
                CloudAdapter.prototype,
                'seedDocumentSet'
            ).mockImplementation(async (_token, _roomUrl, shards) => {
                seededShards.push(...shards);
                return {
                    coreCheckpointLogId: null,
                    attestations: shards.map((shard, index) => ({
                        shardId: shard.documentId,
                        checkpointLogId: index + 1,
                        checkpointSha256: 'sha',
                        byteLength: shard.bytes.byteLength
                    }))
                };
            });
            global.fetch = jest.fn(async (url, options) => {
                const route = String(url).split(`/${SAVED}`)[1];
                if (route === undefined)
                    return answer(201, {
                        asset: { id: SAVED, name: 'Copy', role: 'owner' }
                    });
                if (route !== '/seed-grant') server.calls.push(route || 'get');
                if (server.offline) throw new TypeError('Failed to fetch');
                if (route === '/finalize')
                    return (
                        server.finalize.shift() ??
                        (() => {
                            if (server.state !== 'pending')
                                return answer(409, {
                                    error: 'Asset is not pending bootstrap'
                                });
                            server.state = 'active';
                            return answer(200, { success: true });
                        })
                    )();
                if (route === '/abort') {
                    if (server.state === 'pending') server.state = 'purged';
                    return answer(200, {
                        success: true,
                        lifecycleState: server.state
                    });
                }
                if (options?.method && options.method !== 'GET')
                    throw new Error(`unexpected ${options.method}`);
                return server.state === 'active'
                    ? answer(200, { asset: { id: SAVED } })
                    : answer(404, { error: 'Not found' });
            });
            openFont('/user/Source.babelfont');
            const session = newSession();
            jest.spyOn(plugin, '_attachLiveSession').mockImplementation(
                async () => {
                    plugin._liveSession = session;
                }
            );
        });

        const finalizedButLost = () => {
            server.state = 'active';
            throw new TypeError('Failed to fetch');
        };

        test('the asset was finalized: the save goes on', async () => {
            server.finalize = [finalizedButLost];

            await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);

            expect(server.calls).toEqual(['/finalize', 'get']);
            expect(window.fontManager.currentFont.path).toBe(SAVED);
        });

        test('the server refuses a second finalize: the first one counts', async () => {
            // The first attempt still ran when the state was read.
            server.finalize = [
                () => answer(503, {}),
                () => {
                    server.state = 'active';
                    return answer(409, {
                        error: 'Asset is not pending bootstrap'
                    });
                }
            ];

            await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);
            expect(server.calls).toEqual([
                '/finalize',
                'get',
                '/finalize',
                'get'
            ]);
        });

        test('the asset was not finalized: it is finalized again', async () => {
            server.finalize = [
                () => {
                    throw new TypeError('Failed to fetch');
                }
            ];

            await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);
            expect(server.calls).toEqual(['/finalize', 'get', '/finalize']);
        });

        test('it was finalized after the last look: the rollback finds out', async () => {
            const lost = () => answer(503, {});
            server.finalize = [lost, lost, lost];
            const fetch = global.fetch;
            global.fetch = jest.fn(async (url, options) => {
                if (String(url).endsWith('/abort')) server.state = 'active';
                return await fetch(url, options);
            });

            await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);
            expect(window.fontManager.currentFont.path).toBe(SAVED);
        });

        test('a refusal fails at once and rolls back', async () => {
            server.finalize = [
                () => answer(409, { error: 'Glyph limit reached' })
            ];

            await expect(plugin.handleSaveAs('Copy')).rejects.toThrow(
                'Glyph limit reached'
            );
            expect(server.calls).toEqual(['/finalize', 'get', '/abort']);
            expect(server.state).toBe('purged');
        });

        test('nothing can be found out: the font stays as it was and the message says so', async () => {
            const before = stateOf(bridge);
            server.offline = true;

            await expect(plugin.handleSaveAs('Copy')).rejects.toThrow(
                /couldn’t find out whether the save finished/
            );
            expect(stateOf(bridge)).toEqual(before);
            expect(window.fontManager.currentFont.path).toBe(
                '/user/Source.babelfont'
            );
        });
    });

    test('CT-47: a saved disk font shares the rooms’ state and relays nothing', async () => {
        openFont('/user/Source.babelfont');
        const session = newSession();
        jest.spyOn(plugin, '_attachLiveSession').mockImplementation(
            async () => {
                plugin._liveSession = session;
                plugin._writeKeptRows(session, SAVED);
            }
        );

        await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);

        expect(bridge.roomLayout?.version).toBe(2);
        expect(session.relayed).toEqual([]);
        expect(plugin.getAssetPendingSyncCount(SAVED)).toBe(0);
        const peer = openFromRooms([]);
        expect(peer.glyphs.map((entry) => entry.name)).toEqual(['A', 'V']);
        expect(peer.features).toEqual(fontJson().features);
        expect(peer.masters[0].kerning).toEqual({ 'A:V': -50 });
    });

    describe('CT-69: deletions of a saved font', () => {
        let session;

        beforeEach(() => {
            openFont('/user/Source.babelfont');
            const font = bridge.yDoc.getMap('font');
            font.set('note', 'first');
            font.set('note', 'second');
            session = newSession();
            jest.spyOn(plugin, '_attachLiveSession').mockImplementation(
                async () => {
                    plugin._liveSession = session;
                    plugin._writeKeptRows(session, SAVED);
                }
            );
        });

        test('from before the upload are not sent again', async () => {
            // Rewrites the document’s bytes, but adds nothing to it.
            const deferred =
                plugin._applyDeferredSeedNormalizationAfterDisconnect;
            jest.spyOn(
                plugin,
                '_applyDeferredSeedNormalizationAfterDisconnect'
            ).mockImplementation((seed) => {
                deferred.call(plugin, seed);
                window.fontManager.currentFont.documentState.noteChange();
                for (const shard of seed.shards) {
                    shard.bytes = Y.mergeUpdates([
                        shard.bytes,
                        Y.encodeStateAsUpdate(new Y.Doc())
                    ]);
                }
            });
            await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);
            expect(session.relayed).toEqual([]);
        });

        test('made during the upload are sent', async () => {
            duringSeed = () => {
                duringSeed = () => {};
                bridge.yDoc.getMap('font').delete('note');
                window.fontManager.currentFont.documentState.noteChange();
            };
            await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);
            expect(session.relayed.map((row) => row.documentId)).toEqual([
                'font-core'
            ]);
            expect(openFromRooms([]).note).toBe('second');
            expect(openFromRooms(session.relayed).note).toBeUndefined();
        });
    });

    test('CT-47: when the attach fails after finalize, the font is the new asset and edits made during the upload reach it later', async () => {
        openCloudFont(false);
        duringSeed = () => {
            duringSeed = () => {};
            bridge.yDoc.getMap('font').set('note', 'typed during the upload');
        };
        jest.spyOn(plugin, '_attachLiveSession').mockRejectedValueOnce(
            new Error('cloud sync timed out')
        );
        const reconnect = jest
            .spyOn(plugin, 'connectToRoom')
            .mockResolvedValue(undefined);
        const counts = [];
        const onStatus = (event) => counts.push(event.detail.pendingSyncCount);
        window.addEventListener('cloudConnectionStatusChanged', onStatus);

        await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);
        window.removeEventListener('cloudConnectionStatusChanged', onStatus);

        expect(window.fontManager.currentFont.path).toBe(SAVED);
        expect(plugin.activeAssetId).toBe(SAVED);
        expect(plugin._abortPendingAsset).not.toHaveBeenCalled();
        // The font shows that it holds something the cloud does not.
        const kept = keptSessionRowCount(plugin, SAVED);
        expect(kept).toBeGreaterThan(0);
        expect(plugin.getAssetPendingSyncCount(SAVED)).toBe(kept);
        expect(counts).toContain(kept);

        window.dispatchEvent(new Event('online'));
        expect(reconnect).toHaveBeenCalledWith(SAVED);
        const session = newSession();
        plugin._liveSession = session;
        plugin._writeKeptRows(session, SAVED);
        await keptSessionRowsWritten(plugin);

        expect(openFromRooms(session.relayed).note).toBe(
            'typed during the upload'
        );
        expect(plugin.getAssetPendingSyncCount(SAVED)).toBe(0);
    });

    describe('edits still pending when the font is read for the upload', () => {
        let previousCanvas;
        beforeEach(() => {
            previousCanvas = window.glyphCanvas;
        });
        afterEach(() => {
            window.glyphCanvas = previousCanvas;
        });

        /**
         * A kerning value typed last. Its glyphs load first, so its commit
         * takes a moment.
         */
        function typeKerning() {
            let pending = true;
            window.glyphCanvas = {
                flushLiveKerningPreview: () => {
                    if (!pending) return undefined;
                    pending = false;
                    return new Promise((resolve) =>
                        setTimeout(resolve, 20)
                    ).then(() => {
                        json.masters[0].kerning['A:V'] = -77;
                        bridge.recordChange(
                            ['masters', 0, 'kerning'],
                            'A:V',
                            -50,
                            -77
                        );
                    });
                }
            };
        }

        test('Save As uploads a kerning value typed just before', async () => {
            openCloudFont(false);
            const session = newSession();
            jest.spyOn(plugin, '_attachLiveSession').mockImplementation(
                async () => {
                    plugin._liveSession = session;
                    plugin._writeKeptRows(session, SAVED);
                }
            );
            typeKerning();

            await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);

            expect(openFromRooms(session.relayed).masters[0].kerning).toEqual({
                'A:V': -77
            });
        });

        test('a save waits until a kerning value typed just before is in the font', async () => {
            openCloudFont(false);
            typeKerning();
            const engine = await plugin.waitForSaveReady();
            expect(
                JSON.parse(JSON.stringify(engine.getFontJsonSnapshot()))
                    .masters[0].kerning
            ).toEqual({ 'A:V': -77 });
        });
    });

    test('CT-48: Cancel during “Finalizing…” does not report a saved font as cancelled', async () => {
        openCloudFont(false);
        plugin._finalizePendingAsset.mockImplementation(async () => {
            document.querySelector('[data-action="cancel"]').click();
        });
        jest.spyOn(plugin, '_attachLiveSession').mockResolvedValue(undefined);

        await expect(plugin.handleSaveAs('Copy')).resolves.toBe(true);

        expect(window.fontManager.currentFont.path).toBe(SAVED);
        expect(plugin._abortPendingAsset).not.toHaveBeenCalled();
    });

    test('CT-48: Cancel during the upload keeps the original font and never finalizes', async () => {
        const session = openCloudFont(false);
        duringSeed = () => {
            document.querySelector('[data-action="cancel"]').click();
        };

        await expect(plugin.handleSaveAs('Copy')).resolves.toBe(false);

        expect(plugin._finalizePendingAsset).not.toHaveBeenCalled();
        expect(plugin._abortPendingAsset).toHaveBeenCalledWith(SAVED);
        expect(plugin._liveSession).toBe(session);
        expect(window.fontManager.currentFont.path).toBe('asset-a');
    });

    test('CT-47: an edit to a cloud font without a session counts as unsent', async () => {
        openCloudFont(false);
        plugin._disconnectCurrent();
        plugin._lastSessionAssetId = 'asset-a';

        await plugin
            .persistOutgoingCloudUpdate(
                new Uint8Array([1]),
                { id: 'edit' },
                'glyph:g-A'
            )
            .catch(() => undefined);

        expect(plugin.getAssetPendingSyncCount('asset-a')).toBe(1);
    });
});
