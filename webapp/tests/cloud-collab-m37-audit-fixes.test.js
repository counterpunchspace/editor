/**
 * Regression tests for Mega-Round 37 Collab / Network / Storage / WAL / Live-Session audit (#1709.1–.8).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import { teardownSocketForReconnect } from '../js/cloud-adapter-timeouts';
import {
    CloudLiveSession,
    textRunBufferGlyphNames
} from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { validateCloudExportForFontOpen } from '../js/filesystem-plugins/plugins/cloud-plugin-support';

describe('Mega-Round 37 collab audit fixes (#1709.1–.8)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.__skipCloudBridgeRebindMerge;
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.glyphCanvas;
        delete window.cloudPlugin;
        delete window.windowRole;
        delete window.windowSync;
    });

    describe('#1709.1: _canSkipBootstrapOnReconnect invariant in _abandonSocketState', () => {
        test('teardownSocketForReconnect clears _canSkipBootstrapOnReconnect when _appliedLogId is null', () => {
            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            const fakeWs = { close: jest.fn(), readyState: 1 };
            adapter._ws = fakeWs;
            adapter._canSkipBootstrapOnReconnect = true;
            adapter._appliedLogId = null;

            teardownSocketForReconnect(adapter, {
                reason: 'liveness-timeout',
                status: { status: 'connecting', detail: 'Timed out' }
            });

            expect(adapter._canSkipBootstrapOnReconnect).toBe(false);
            expect(fakeWs.close).toHaveBeenCalled();
            adapter.disconnect();
        });

        test('_abandonSocketState clears _canSkipBootstrapOnReconnect when earliest held part logId === 1 steps _appliedLogId to 0', () => {
            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            adapter._canSkipBootstrapOnReconnect = true;
            adapter._appliedLogId = 3;
            adapter._partedInbound.accept(
                new Uint8Array([1, 2]),
                [
                    {
                        transactionId: 'tx#part-1/2',
                        source: 'local',
                        changes: [],
                        part: { of: 'tx', index: 0, total: 2 }
                    }
                ],
                undefined,
                1
            );

            adapter._abandonSocketState();

            expect(adapter._appliedLogId).toBe(0);
            expect(adapter._canSkipBootstrapOnReconnect).toBe(false);
            adapter.disconnect();
        });

        test('_abandonSocketState keeps _canSkipBootstrapOnReconnect true when _appliedLogId stays positive', () => {
            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            adapter._canSkipBootstrapOnReconnect = true;
            adapter._appliedLogId = 10;
            adapter._partedInbound.accept(
                new Uint8Array([1, 2]),
                [
                    {
                        transactionId: 'tx#part-1/2',
                        source: 'local',
                        changes: [],
                        part: { of: 'tx', index: 0, total: 2 }
                    }
                ],
                undefined,
                5
            );

            adapter._abandonSocketState();

            expect(adapter._appliedLogId).toBe(4);
            expect(adapter._canSkipBootstrapOnReconnect).toBe(true);
            adapter.disconnect();
        });
    });

    describe('#1709.2: _queueWalRowsForHttp deferred catch and single-document scoping', () => {
        test('catches rejected deferred _replayPendingHttpWal when WAL is not yet loaded', async () => {
            const session = new CloudLiveSession({
                assetId: 'asset-2',
                websiteBaseUrl: 'https://example.test',
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/asset-2',
                bridge: {}
            });
            try {
                Object.defineProperty(session._wal, 'isLoaded', {
                    value: false,
                    configurable: true
                });
                const warnSpy = jest
                    .spyOn(console, 'warn')
                    .mockImplementation(() => {});
                jest.spyOn(session, '_replayPendingHttpWal').mockRejectedValue(
                    new Error('missing envelope')
                );

                session._queueWalRowsForHttp(new Set(['glyph:g1']));
                await new Promise((resolve) => setTimeout(resolve, 0));

                expect(warnSpy).toHaveBeenCalled();
            } finally {
                session.disconnect();
            }
        });

        test('passes { documentId } to wal.replayableRecords for single-document handoff', () => {
            const session = new CloudLiveSession({
                assetId: 'asset-2b',
                websiteBaseUrl: 'https://example.test',
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/asset-2b',
                bridge: {}
            });
            try {
                Object.defineProperty(session._wal, 'isLoaded', {
                    value: true,
                    configurable: true
                });
                const replaySpy = jest
                    .spyOn(session._wal, 'replayableRecords')
                    .mockReturnValue([]);

                session._queueWalRowsForHttp(new Set(['glyph:g42']));
                expect(replaySpy).toHaveBeenCalledWith({
                    documentId: 'glyph:g42'
                });

                replaySpy.mockClear();
                session._queueWalRowsForHttp(new Set(['glyph:g1', 'glyph:g2']));
                expect(replaySpy).toHaveBeenCalledWith(undefined);
            } finally {
                session.disconnect();
            }
        });
    });

    describe('#1709.3: deleteAsset and leaveAsset disconnect when _activeAssetId matches without currentFont', () => {
        test('deleteAsset disconnects active session when currentFont is absent', async () => {
            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-del';
            jest.spyOn(plugin, '_ensureCloudUser').mockResolvedValue({
                id: 'u1'
            });
            const disconnectSpy = jest
                .spyOn(plugin, 'disconnectFromRoom')
                .mockImplementation(() => {});
            const prevFetch = globalThis.fetch;
            const fetchMock = jest.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ complete: true })
            });
            globalThis.fetch = fetchMock;
            try {
                await plugin.deleteAsset('asset-del');
            } finally {
                globalThis.fetch = prevFetch;
            }

            expect(disconnectSpy).toHaveBeenCalledTimes(1);
            expect(fetchMock).toHaveBeenCalled();
        });

        test('leaveAsset disconnects active session when currentFont is absent', async () => {
            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-leave';
            jest.spyOn(plugin, '_ensureCloudUser').mockResolvedValue({
                id: 'u1'
            });
            const disconnectSpy = jest
                .spyOn(plugin, 'disconnectFromRoom')
                .mockImplementation(() => {});
            jest.spyOn(plugin, 'removeMember').mockResolvedValue();

            await plugin.leaveAsset('asset-leave');

            expect(disconnectSpy).toHaveBeenCalledTimes(1);
        });
    });

    describe('#1709.4: Avoid scanning non-resident revision tokens on reconnect catch-up (CT-89 preserved)', () => {
        test('_catchUpLiveSubsetAndDeps keeps liveGlyphs with matchCoreRevision:false and only checks resident docs when resident < tokens', async () => {
            const checkedDocs = [];
            const bridge = {
                glyphDocumentIdForName: (name) =>
                    name === 'A' ? 'glyph:gA' : undefined,
                listLiveGlyphDocumentIds: () => [
                    'glyph:gA',
                    'glyph:gB',
                    'glyph:gC'
                ],
                listGlyphRevisionTokens: () => [
                    { glyphId: 'gA', revision: 'rA' },
                    { glyphId: 'gB', revision: 'rB' },
                    { glyphId: 'gC', revision: 'rC' },
                    { glyphId: 'gNonRes1', revision: 'r1' },
                    { glyphId: 'gNonRes2', revision: 'r2' }
                ],
                glyphHasCatchUpRevision: (docId, rev) => {
                    checkedDocs.push(`${docId}:${rev}`);
                    return docId === 'glyph:gC' && rev === 'rC';
                }
            };
            window.fontManager = { getActiveEditorGlyphName: () => 'A' };
            const session = new CloudLiveSession({
                assetId: 'asset-4',
                websiteBaseUrl: 'https://example.test',
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/asset-4',
                bridge
            });
            try {
                // Mark deps adapter synced so only glyph catch-up runs.
                session._transportStates.set('font-deps', {
                    kind: 'socket',
                    adapter: {
                        isTransportSynced: () => true,
                        disconnect: () => {}
                    }
                });
                const catchUpSpy = jest
                    .spyOn(session, 'catchUpDocuments')
                    .mockResolvedValue([]);

                await session._catchUpLiveSubsetAndDeps();

                expect(catchUpSpy).toHaveBeenCalledWith(
                    [{ documentId: 'glyph:gA' }, { documentId: 'glyph:gB' }],
                    { includeLiveDocuments: true, matchCoreRevision: false }
                );
                // gA is already in liveGlyphs; non-resident gNonRes1/gNonRes2 must not be checked.
                expect(checkedDocs).toEqual(['glyph:gB:rB', 'glyph:gC:rC']);
            } finally {
                session.disconnect();
            }
        });
    });

    describe('#1709.5: rebindToCurrentBridge skips Y.Doc encode when skipMerge is true', () => {
        test('does not call encodeDocumentState/encodeBridgeState when __skipCloudBridgeRebindMerge is true', () => {
            const oldBridge = {
                encodeDocumentState: jest.fn(() => new Uint8Array([1, 2, 3])),
                encodeBridgeState: jest.fn(() => new Uint8Array([1, 2, 3])),
                offLocalUpdate: jest.fn()
            };
            const newBridge = {
                applyYDocUpdateSilent: jest.fn(),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            const adapter = new CloudAdapter({ assetId: 'asset-5' });
            adapter._bridge = oldBridge;
            window.patchSyncEngine = newBridge;
            window.__skipCloudBridgeRebindMerge = true;

            expect(adapter.rebindToCurrentBridge()).toBe(true);
            expect(oldBridge.encodeDocumentState).not.toHaveBeenCalled();
            expect(oldBridge.encodeBridgeState).not.toHaveBeenCalled();
            expect(newBridge.applyYDocUpdateSilent).not.toHaveBeenCalled();
            adapter.disconnect();
        });

        test('still encodes and merges when __skipCloudBridgeRebindMerge is not set', () => {
            const doc = new Y.Doc();
            doc.getMap('m').set('k', 1);
            const state = Y.encodeStateAsUpdate(doc);
            doc.destroy();

            const oldBridge = {
                encodeDocumentState: jest.fn(() => state),
                offLocalUpdate: jest.fn()
            };
            const newBridge = {
                applyYDocUpdateSilent: jest.fn(),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            const adapter = new CloudAdapter({ assetId: 'asset-5b' });
            adapter._bridge = oldBridge;
            window.patchSyncEngine = newBridge;

            expect(adapter.rebindToCurrentBridge()).toBe(true);
            expect(oldBridge.encodeDocumentState).toHaveBeenCalledTimes(1);
            expect(newBridge.applyYDocUpdateSilent).toHaveBeenCalledWith(
                state,
                'font-core'
            );
            adapter.disconnect();
        });
    });

    describe('#1709.6: Zero-allocation canonical component transform check & single toJSON on glyph delete', () => {
        const wrapComponent = (transform) => ({
            glyphs: [
                {
                    name: 'Aacute',
                    layers: [
                        {
                            shapes: [{ reference: 'A', transform }]
                        }
                    ]
                }
            ]
        });

        test('validateCloudExportForFontOpen accepts canonical transforms and rejects non-canonical ones', () => {
            expect(() =>
                validateCloudExportForFontOpen(
                    wrapComponent({
                        translation: [0, 0],
                        rotation: 0,
                        scale: [1, 1],
                        skew: [0, 0],
                        order: 'RestOfTheWorld'
                    })
                )
            ).not.toThrow();
            expect(() =>
                validateCloudExportForFontOpen(
                    wrapComponent({
                        translation: [10, -5],
                        rotation: 45,
                        scale: [-1, 0.5],
                        skew: [0, 12],
                        order: 'Glyphs'
                    })
                )
            ).not.toThrow();

            // scale: [0, 1] is non-canonical because normalizeCloudComponentTransform maps 0 -> 1
            expect(() =>
                validateCloudExportForFontOpen(
                    wrapComponent({
                        translation: [0, 0],
                        rotation: 0,
                        scale: [0, 1],
                        skew: [0, 0],
                        order: 'RestOfTheWorld'
                    })
                )
            ).toThrow(TypeError);

            // NaN is non-canonical
            expect(() =>
                validateCloudExportForFontOpen(
                    wrapComponent({
                        translation: [Number.NaN, 0],
                        rotation: 0,
                        scale: [1, 1],
                        skew: [0, 0],
                        order: 'RestOfTheWorld'
                    })
                )
            ).toThrow(TypeError);

            // Extra key or wrong order is non-canonical
            expect(() =>
                validateCloudExportForFontOpen(
                    wrapComponent({
                        translation: [0, 0],
                        rotation: 0,
                        scale: [1, 1],
                        skew: [0, 0],
                        order: 'RestOfTheWorld',
                        extra: true
                    })
                )
            ).toThrow(TypeError);
            expect(() =>
                validateCloudExportForFontOpen(
                    wrapComponent({
                        translation: [0, 0],
                        rotation: 0,
                        scale: [1, 1],
                        skew: [0, 0],
                        order: 'Unknown'
                    })
                )
            ).toThrow(TypeError);
        });

        test('synchronous glyph delete calls fontModel.toJSON() once instead of twice', () => {
            const plugin = new CloudPlugin();
            const fontJson = {
                glyphs: [{ id: 'gA', name: 'A', layers: [] }],
                format_specific: {
                    'space.counterpunch.cloud': {
                        glyphCatalog: {
                            gA: { glyphId: 'gA', name: 'A' }
                        }
                    }
                }
            };
            const toJSON = jest.fn(() => fontJson);
            window.fontManager = {
                currentFont: {
                    fontModel: { toJSON }
                }
            };
            window.patchSyncEngine = {
                deferCatalogProjection: false,
                syncCloudOwnedProjection: jest.fn(),
                syncFontDepsFromFontJson: jest.fn()
            };

            plugin._syncCatalogFromCommittedChange(
                [{ op: 'remove', path: ['glyphs', 'A'] }],
                { origin: 'local', documentId: 'glyph:gA' }
            );

            expect(toJSON).toHaveBeenCalledTimes(1);
        });
    });

    describe('#1709.7: textRunBufferGlyphNames helper', () => {
        test('filters empty and sentinel "undefined" names', () => {
            window.glyphCanvas = {
                textRunEditor: {
                    glyphNameBuffer: ['A', '', 'undefined', 'B', null]
                }
            };
            expect(textRunBufferGlyphNames()).toEqual(['A', 'B']);
        });
    });

    describe('#1779: _hydrateOverviewGlyphs in full-residency mode does not re-enable sparse mode or unload resident glyphs (e.g. .notdef)', () => {
        test('skips replaceSparseWorkingGlyphIds and unloadCleanGlyphDocuments when hasSparseWorkingSet() is false', async () => {
            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-full-residency';
            const fontJson = {
                format_specific: {
                    'com.counterpunch.cloud': {
                        glyphCatalog: {
                            'id-notdef': {
                                glyphId: 'id-notdef',
                                name: '.notdef',
                                codepoints: []
                            },
                            'id-a': {
                                glyphId: 'id-a',
                                name: 'a',
                                codepoints: [97]
                            }
                        }
                    }
                },
                glyphs: [
                    { id: 'id-notdef', name: '.notdef', layers: [] },
                    { id: 'id-a', name: 'a', layers: [] }
                ]
            };
            const depsDoc = new Y.Doc();
            const replaceSparseWorkingGlyphIds = jest.fn();
            const unloadCleanGlyphDocuments = jest.fn();
            const bridge = {
                depsDoc,
                hasSparseWorkingSet: () => false,
                listSparseWorkingGlyphIds: () => [],
                replaceSparseWorkingGlyphIds,
                listLiveGlyphDocumentIds: () => [
                    'glyph:id-notdef',
                    'glyph:id-a'
                ],
                listGlyphRevisionTokens: () => [],
                isDeletedGlyphDocument: () => false,
                isEmptyGlyphDocument: () => false,
                getFontJsonSnapshot: () => fontJson,
                unloadCleanGlyphDocuments
            };
            window.patchSyncEngine = bridge;
            plugin._currentFontJson = () => fontJson;
            try {
                await plugin._hydrateOverviewGlyphs({
                    glyphNames: ['a'],
                    purpose: 'ui'
                });
                expect(replaceSparseWorkingGlyphIds).not.toHaveBeenCalled();
                expect(unloadCleanGlyphDocuments).not.toHaveBeenCalled();
            } finally {
                depsDoc.destroy();
            }
        });
    });
});
