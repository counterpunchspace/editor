import { WindowSync } from '../js/window-sync';
import { CloudAdapter } from '../js/cloud-adapter';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import {
    recomposeCollaboratorCascade,
    recomposeStaleComposites
} from '../js/change-bridge-init';
import {
    createRustDocRootView,
    getRustDocBackend,
    openRustDoc,
    closeRustDoc
} from '../js/rust-doc-store';
import {
    catalogBucketOfDocument,
    LAYOUT_MAP_KEY
} from '../js/filesystem-plugins/cloud-room-layout';

describe('Cycle 35 Wave 1 — Collab & Memory Fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('CT-140: linked windows do not subscribe to glyph revision feed or echo glyph-revisions', () => {
        const originalRole = window.windowRole;
        const onGlyphRevisionFeed = jest.fn(() => () => {});
        const fakeBridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            onGlyphRevisionFeed,
            listGlyphRevisionTokens: jest.fn(() => [
                { glyphId: 'g-1', revision: 'peer:1' }
            ]),
            onDocumentLoaded: jest.fn(() => () => {}),
            onReadOnlyChanged: jest.fn(() => () => {}),
            getDocumentIds: () => ['font-core']
        };
        try {
            window.windowRole = {
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };
            const ws = new WindowSync(fakeBridge, {
                channelName: 'ct-140-linked'
            });
            const sendSpy = jest
                .spyOn(ws, '_send')
                .mockImplementation(() => {});
            ws._peers.add('peer-main');
            expect(onGlyphRevisionFeed).not.toHaveBeenCalled();
            ws._sendGlyphRevisions(['g-1']);
            expect(sendSpy).not.toHaveBeenCalled();
            ws.destroy();

            // Main window with 0 peers also skips sending
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            const wsMain = new WindowSync(fakeBridge, {
                channelName: 'ct-140-main'
            });
            const mainSendSpy = jest
                .spyOn(wsMain, '_send')
                .mockImplementation(() => {});
            expect(onGlyphRevisionFeed).toHaveBeenCalledTimes(1);
            wsMain._sendGlyphRevisions(['g-1']);
            expect(mainSendSpy).not.toHaveBeenCalled();
            wsMain._peers.add('peer-linked');
            wsMain._sendGlyphRevisions(['g-1']);
            expect(mainSendSpy).toHaveBeenCalledWith({
                type: 'glyph-revisions',
                revisions: [{ glyphId: 'g-1', revision: 'peer:1' }]
            });
            wsMain.destroy();
        } finally {
            window.windowRole = originalRole;
        }
    });

    test('CT-141: live glyph socket initial sync only settles pre-sync watermarked revisions', () => {
        const engine = new PatchSyncEngine();
        try {
            const glyphId = 'g-ct141';
            // Pre-sync awaiting revision and pre-sync held revision
            engine._glyphRevisionsAwaitingFetch.set(
                glyphId,
                new Set(['peerA:1'])
            );
            engine._heldGlyphRevisions.set('peerA:1-2', {
                author: 'peerA',
                start: 1,
                end: 2,
                entries: new Map([
                    [glyphId, { glyphId, revision: 'peerA:2/1-2', arrival: 1 }]
                ]),
                timer: null
            });

            const watermark = engine.captureGlyphRevisionSyncWatermark(glyphId);
            expect(watermark.awaiting).toEqual(['peerA:1']);
            expect(watermark.held).toEqual(['peerA:2/1-2']);

            // Concurrent mid-sync collaborator revisions arrive while sync-request is in flight
            engine._glyphRevisionsAwaitingFetch.get(glyphId).add('peerB:5');
            engine._heldGlyphRevisions.set('peerB:6-7', {
                author: 'peerB',
                start: 6,
                end: 7,
                entries: new Map([
                    [glyphId, { glyphId, revision: 'peerB:6/6-7', arrival: 2 }]
                ]),
                timer: null
            });

            // Initial sync completes with the pre-sync watermark
            engine.noteGlyphRevisionFetched(glyphId, undefined, { watermark });

            // Pre-sync awaiting revision was settled, concurrent mid-sync awaiting revision survives
            expect(
                engine._glyphRevisionsAwaitingFetch.get(glyphId)?.has('peerA:1')
            ).toBe(false);
            expect(
                engine._glyphRevisionsAwaitingFetch.get(glyphId)?.has('peerB:5')
            ).toBe(true);
            // Pre-sync held revision was recorded applied, concurrent mid-sync held revision was NOT
            expect(
                engine._appliedGlyphRevisions.get(glyphId)?.has('peerA:2/1-2')
            ).toBe(true);
            expect(
                engine._appliedGlyphRevisions.get(glyphId)?.has('peerB:6/6-7')
            ).toBe(false);

            // Verify CloudAdapter captures watermark on _sendInitialSyncRequest and passes it in _finishInitialSyncAfterPages
            const adapter = Object.create(CloudAdapter.prototype);
            adapter._documentId = `glyph:${glyphId}`;
            adapter._initialSyncState = {
                kind: 'awaiting-pages',
                timer: null,
                serverStateApplied: false
            };
            adapter._ws = { readyState: 1 };
            adapter._appliedLogId = 0;
            adapter._checkpointLogId = 0;
            adapter._initialSyncGlyphRevisionWatermark = null;
            adapter._pendingWorkerReseed = false;
            adapter._unsentRowsAwaitingRoomState = [];
            adapter._syncedSockets = new Set();
            adapter._pendingInboundUpdates = [];
            adapter._heldUntilLoaded = [];
            adapter._pendingOutboundPackets = [];
            const noteSpy = jest.fn();
            const captureSpy = jest.fn(() => watermark);
            adapter._bridge = {
                hasLoadedDocumentState: () => true,
                captureGlyphRevisionSyncWatermark: captureSpy,
                noteGlyphRevisionFetched: noteSpy
            };
            adapter._trySendJson = jest.fn(() => true);
            adapter._noteTransferActivity = jest.fn();
            adapter._isInitialServerStateApplied = () => true;
            adapter._transitionInitialSync = jest.fn();
            adapter._registerOutboundHook = jest.fn();
            adapter._requeueUnackedOutboxPackets = jest.fn();
            adapter._maybeMarkInitialSyncConnected = jest.fn(() =>
                Promise.resolve()
            );

            adapter._sendInitialSyncRequest(adapter._ws);
            expect(captureSpy).toHaveBeenCalledWith(glyphId);
            adapter._finishInitialSyncAfterPages();
            expect(noteSpy).toHaveBeenCalledWith(glyphId, undefined, {
                watermark
            });
            expect(adapter._initialSyncGlyphRevisionWatermark).toBeNull();
        } finally {
            engine.destroy();
        }
    });

    test('CT-142: _applyHeldPartOrFail reseeds worker when required and fails closed if scheduling fails', () => {
        const adapter = Object.create(CloudAdapter.prototype);
        adapter._applyServerStateToBridge = jest.fn();
        adapter._shouldReseedWorkerAfterServerState = jest.fn(() => true);
        adapter._scheduleWorkerBridgeSyncAfterServerState = jest.fn(
            () => false
        );
        adapter._failDocument = jest.fn();

        expect(adapter._applyHeldPartOrFail(new Uint8Array([1, 2]))).toBe(
            false
        );
        expect(
            adapter._scheduleWorkerBridgeSyncAfterServerState
        ).toHaveBeenCalledTimes(1);

        adapter._scheduleWorkerBridgeSyncAfterServerState = jest.fn(() => true);
        expect(adapter._applyHeldPartOrFail(new Uint8Array([1, 2]))).toBe(true);
    });

    test('CT-143: recomposeStaleComposites skips composites & metrics dependents with pending collaborator revision or catch-up', () => {
        const engine = new PatchSyncEngine();
        try {
            engine._glyphIdByName.set('a', 'id-a');
            engine._glyphIdByName.set('adieresis', 'id-ad');
            engine._glyphRevisionsAwaitingFetch.set(
                'id-a',
                new Set(['peer:9'])
            );
            expect(
                engine.hasPendingCollaboratorGlyphRevisionOrCatchUp('a')
            ).toBe(true);
            expect(
                engine.hasPendingCollaboratorGlyphRevisionOrCatchUp('adieresis')
            ).toBe(false);

            const rebuildSpy = jest.fn(() => true);
            const recomputeMetricsSpy = jest.fn(() => new Set(['adieresis']));
            const drawingA = { id: 'M1', shapes: [] };
            const drawingAd = {
                id: 'M1',
                shapes: [{ reference: 'a' }],
                isAutomaticAlignedDrawing: () => true,
                getMatchingDrawingOnGlyph: () => drawingA,
                invalidateContentCaches: jest.fn(),
                invalidateLayoutCache: jest.fn(),
                rebuildAutomaticComposition: rebuildSpy
            };
            const fontModel = {
                findGlyph: (name) =>
                    name === 'a'
                        ? { name: 'a', drawings: [drawingA] }
                        : name === 'adieresis'
                          ? { name: 'adieresis', drawings: [drawingAd] }
                          : null,
                collectComponentDependentGlyphs: () => new Set(['adieresis']),
                collectMetricsKeyDependentGlyphs: () => new Set(['adieresis']),
                collectMetricsKeyPrerequisiteGlyphs: () => new Set(['a']),
                recomputeMetricsKeys: recomputeMetricsSpy
            };
            const fakeBridge = {
                hasResidentGlyphDocument: () => true,
                documentIdForPath: (path) => `glyph:id-${path[1]}`,
                hasPendingCollaboratorGlyphRevisionOrCatchUp: (name) =>
                    engine.hasPendingCollaboratorGlyphRevisionOrCatchUp(name)
            };

            const targets = recomposeStaleComposites(
                fontModel,
                ['a'],
                [],
                fakeBridge
            );
            expect(targets).toEqual([]);
            expect(rebuildSpy).not.toHaveBeenCalled();
            expect(recomputeMetricsSpy).not.toHaveBeenCalled();
        } finally {
            engine.destroy();
        }
    });

    test('PM-294: catalogBucketOfDocument identifies catalog shards for shared-memory short-circuit', () => {
        expect(catalogBucketOfDocument('catalog:0')).toBe(0);
        expect(catalogBucketOfDocument('font-core')).toBeNull();
    });

    test('PM-299: recomposeCollaboratorCascade uses getRustDocView() for RustDoc fingerprinting instead of drawing.toJSON()', () => {
        const handle = openRustDoc({
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'a',
                    layers: [{ id: 'M1', width: 500, shapes: [], anchors: [] }]
                },
                {
                    name: 'adieresis',
                    layers: [{ id: 'M1', width: 500, shapes: [], anchors: [] }]
                }
            ]
        });
        try {
            const backend = getRustDocBackend();
            const fpSpy = jest.fn(() => 'fp-1');
            const origFp = backend.doc_compute_drawing_fingerprint;
            backend.doc_compute_drawing_fingerprint = fpSpy;
            try {
                const rustView = createRustDocRootView(handle);
                const toJsonSpy = jest.fn(() => ({
                    id: 'M1',
                    width: 500,
                    shapes: []
                }));
                const drawingAd = {
                    id: 'M1',
                    width: 500,
                    station: 'M1',
                    toJSON: toJsonSpy
                };
                const fontModel = {
                    getRustDocView: () => rustView,
                    findGlyph: (name) =>
                        name === 'adieresis'
                            ? { name: 'adieresis', drawings: [drawingAd] }
                            : {
                                  name: 'a',
                                  drawings: [{ id: 'M1', station: 'M1' }]
                              },
                    collectComponentDependentGlyphs: () =>
                        new Set(['adieresis']),
                    collectMetricsKeyDependentGlyphs: () => new Set(),
                    recomputeMetricsKeys: jest.fn(() => new Set())
                };
                const fakeBridge = {
                    glyphDocumentIdForName: (name) => `glyph:${name}`,
                    hasResidentGlyphDocument: () => true,
                    documentIdForPath: (path) => `glyph:${path[1]}`
                };
                const originalFontManager = window.fontManager;
                window.fontManager = { currentFont: { fontModel } };
                try {
                    recomposeCollaboratorCascade(fakeBridge, [
                        {
                            glyphName: 'a',
                            layerId: 'M1',
                            editKinds: new Set(['outline'])
                        }
                    ]);
                } finally {
                    window.fontManager = originalFontManager;
                }
                expect(fpSpy).toHaveBeenCalled();
                expect(toJsonSpy).not.toHaveBeenCalled();
            } finally {
                backend.doc_compute_drawing_fingerprint = origFp;
            }
        } finally {
            closeRustDoc(handle);
        }
    });

    test('PM-300: CloudPlugin shallow catalog builders avoid root proxy spread and model.features.toJSON()', () => {
        const originalFontManager = window.fontManager;
        try {
            const featuresToJson = jest.fn(() => ({
                features: 'feature kern {}'
            }));
            const ownKeysSpy = jest.fn();
            const rawBase = {
                glyphCatalog: { 'g-1': { name: 'a', codepoints: [97] } },
                codepointIndex: { 97: ['g-1'] },
                glyphOrder: ['a'],
                format_specific: { 'com.counterpunch.test': 1 },
                masters: [{ id: 'M1', kerning: { huge: 1 } }],
                features: { features: 'huge' }
            };
            const proxyBase = new Proxy(rawBase, {
                ownKeys(target) {
                    ownKeysSpy();
                    return Reflect.ownKeys(target);
                }
            });
            window.fontManager = {
                currentFont: {
                    babelfontData: proxyBase,
                    fontModel: {
                        format_specific: rawBase.format_specific,
                        features: { toJSON: featuresToJson },
                        resolveGlyphView: (name) =>
                            name === 'a'
                                ? {
                                      toJSON: () => ({
                                          id: 'g-1',
                                          name: 'a',
                                          layers: []
                                      })
                                  }
                                : undefined
                    }
                }
            };
            const plugin = Object.create(CloudPlugin.prototype);
            const meta = plugin._shallowMetadataFontJson();
            expect(meta.glyphCatalog).toBe(rawBase.glyphCatalog);
            expect(meta.glyphs).toEqual([]);
            expect(meta.masters).toBeUndefined();
            expect(meta.features).toBeUndefined();

            const single = plugin._shallowFontJsonForGlyphs(['a']);
            expect(single.glyphs).toEqual([
                { id: 'g-1', name: 'a', layers: [] }
            ]);
            expect(single.masters).toBeUndefined();
            expect(single.features).toBeUndefined();

            expect(ownKeysSpy).not.toHaveBeenCalled();
            expect(featuresToJson).not.toHaveBeenCalled();
        } finally {
            window.fontManager = originalFontManager;
        }
    });

    test('PM-300: PatchSyncEngine font-core update listener avoids getMap/toJSON allocations when roomLayout is unchanged', () => {
        const engine = new PatchSyncEngine();
        try {
            // Seed a valid roomLayout once
            engine.yDoc.transact(() => {
                const m = engine.yDoc.getMap(LAYOUT_MAP_KEY);
                m.set('version', 2);
                m.set('catalogBuckets', 4);
                m.set('kerningBuckets', 4);
            });
            expect(engine.roomLayout).toEqual({
                version: 2,
                catalogBuckets: 4,
                kerningBuckets: 4
            });

            const getMapSpy = jest.spyOn(engine.yDoc, 'getMap');
            // Perform unrelated font-core updates
            engine.yDoc.transact(() => {
                engine.yDoc.getMap('glyphRevisions').set('g-1', 'a:1');
            });
            // Only the 1 explicit getMap('glyphRevisions') call from the test itself,
            // zero getMap('roomLayout') / getMap('roomLayoutMovedFrom') calls from the listener!
            expect(getMapSpy).toHaveBeenCalledTimes(1);
            expect(getMapSpy).toHaveBeenCalledWith('glyphRevisions');
        } finally {
            engine.destroy();
        }
    });
});
