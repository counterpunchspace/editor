import * as Y from '../js/rust-yrs';
import { CloudAdapter } from '../js/cloud-adapter';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { seedCompilerFromCommittedFont } from '../js/committed-font-seed';
import { isReplayableHistoryEntry } from '../js/change-log';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { createRemoteCascadePreviewHost } from '../js/change-bridge-init';
import {
    createRustDocRootView,
    openRustDoc,
    closeRustDoc
} from '../js/rust-doc-store';

describe('Cycle 37 Wave 1 — Collab, Structural Rewrite & Serialization Purge', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('CT-148 & CT-149: _completeSyncPageUpdates advances _appliedLogId before worker reseed, gates on stateApplied, and closes for reconnect on reseed failure', () => {
        const adapter = Object.create(CloudAdapter.prototype);
        adapter._documentId = 'font-core';
        adapter._bridge = {};
        adapter._partedInbound = {
            takeAll: () => null,
            earliestHeldLogId: () => null
        };
        adapter._appliedLogId = 0;
        adapter._pendingWorkerReseed = false;
        adapter._workerRebaselineState = {
            kind: 'idle',
            syncGeneration: 0,
            needsVisibleRebaseline: false
        };
        adapter._markInitialServerStateApplied = jest.fn();
        adapter._advanceAppliedLogId = jest.fn();
        adapter._clearInitialSyncTimeout = jest.fn();
        adapter._closeForReconnect = jest.fn();
        adapter._failDocument = jest.fn();
        adapter._encodeWorkerBridgeSeed = jest.fn(() => null);
        adapter._finishInitialSyncAfterPages = jest.fn();
        adapter._applyServerStateToBridge = jest.fn(() => true);

        const origFC = window.fontCompilation;
        const origFull = window.fullFontCompilation;
        window.fontCompilation = {
            isInitialized: true,
            isSharedMemoryUnifiedMode: () => false,
            setWorkerCacheDocumentReady: jest.fn()
        };
        window.fullFontCompilation = { resetWorkerDocumentTracking: jest.fn() };
        try {
            adapter._completeSyncPageUpdates([new Uint8Array([1, 2])], {
                framed: true,
                throughLogId: 42,
                hasMore: false
            });
            // _appliedLogId advanced BEFORE reseed failed
            expect(adapter._advanceAppliedLogId).toHaveBeenCalledWith(42);
            // Reseed failure cleared timeout and closed for reconnect
            expect(adapter._clearInitialSyncTimeout).toHaveBeenCalledTimes(1);
            expect(adapter._closeForReconnect).toHaveBeenCalledWith(
                'worker-rebaseline-failed',
                'error',
                'Cloud worker rebaseline failed'
            );
            expect(adapter._finishInitialSyncAfterPages).not.toHaveBeenCalled();

            // CT-149: When _applyServerStateToBridge returns false, _appliedLogId is NOT advanced
            adapter._advanceAppliedLogId.mockClear();
            adapter._applyServerStateToBridge = jest.fn(() => false);
            adapter._completeSyncPageUpdates([new Uint8Array([1, 2])], {
                framed: true,
                throughLogId: 99,
                hasMore: false
            });
            expect(adapter._advanceAppliedLogId).not.toHaveBeenCalled();
        } finally {
            window.fontCompilation = origFC;
            window.fullFontCompilation = origFull;
        }
    });

    test('CT-150: PatchSyncEngine.applyFullState accepts an array of updates and CloudAdapter routes font-core arrays directly to applyFullState', () => {
        const src = new Y.Doc();
        src.getMap('font').set('upm', 1000);
        const u1 = Y.encodeStateAsUpdate(src);
        src.getMap('font').set('note', 'hello');
        const u2 = Y.encodeStateAsUpdate(src);
        src.destroy();

        const engine = new PatchSyncEngine();
        try {
            engine.applyFullState([u1, u2]);
            expect(engine.yDoc.getMap('font').get('upm')).toBe(1000);
            expect(engine.yDoc.getMap('font').get('note')).toBe('hello');
        } finally {
            engine.destroy();
        }

        const adapter = Object.create(CloudAdapter.prototype);
        adapter._documentId = 'font-core';
        adapter._pendingOutboundPackets = [];
        adapter._unsentRowsAwaitingRoomState = [];
        const applyFullState = jest.fn();
        const applyDocumentCatchUp = jest.fn();
        adapter._bridge = { applyFullState, applyDocumentCatchUp };
        const origFull = window.fullFontCompilation;
        window.fullFontCompilation = { resetWorkerDocumentTracking: jest.fn() };
        try {
            adapter._applyServerStateToBridge([u1, u2]);
            expect(applyFullState).toHaveBeenCalledWith([u1, u2]);
            expect(applyDocumentCatchUp).not.toHaveBeenCalled();
        } finally {
            window.fullFontCompilation = origFull;
        }
    });

    test('CT-151: createRemoteCascadePreviewHost.settle reverts union of targets and toWrite excluding written and stillPending', () => {
        const reverted = [];
        const bridge = {
            isReadOnly: () => false,
            writeLivePreviewDrawings: jest.fn(() => []),
            revertLivePreviewDrawings: jest.fn((t) => reverted.push(...t)),
            glyphDocumentIdForName: (n) => `glyph:${n}`,
            hasResidentGlyphDocument: () => true
        };
        const origFM = window.fontManager;
        const origCP = window.cloudPlugin;
        const origWR = window.windowRole;
        window.cloudPlugin = { canMutateCurrentAsset: () => true };
        window.windowRole = { isLinkedWindow: () => false };
        window.fontManager = {
            currentFont: {
                requestRecompileWithoutDataChange: jest.fn(),
                fontModel: {
                    findGlyph: () => null,
                    collectComponentDependentGlyphs: () => new Set(),
                    collectMetricsKeyDependentGlyphs: () => new Set()
                }
            }
        };
        try {
            const host = createRemoteCascadePreviewHost(bridge);
            host.settle(
                [
                    { glyphName: 'adieresis', layerId: 'M1' },
                    { glyphName: 'aacute', layerId: 'M1' }
                ],
                [],
                [{ glyphName: 'aacute', layerId: 'M1' }]
            );
            // aacute is stillPending -> excluded from final settle revert; adieresis is reverted
            expect(bridge.revertLivePreviewDrawings).toHaveBeenLastCalledWith([
                { glyphName: 'adieresis', layerId: 'M1' }
            ]);
        } finally {
            window.fontManager = origFM;
            window.cloudPlugin = origCP;
            window.windowRole = origWR;
        }
    });

    test('CT-152: seedCompilerFromCommittedFont uses seedWorkerFromSharedMemory in unified mode without encoding document set', async () => {
        const buildSet = jest.fn();
        const buildState = jest.fn();
        const seedShared = jest.fn(async () => {});
        await seedCompilerFromCommittedFont(
            {
                buildWorkerSeedDocumentSet: buildSet,
                buildWorkerSeedYjsState: buildState
            },
            {
                isSharedMemoryUnifiedMode: () => true,
                seedWorkerFromSharedMemory: seedShared,
                workerDocCacheState: { kind: 'ready' }
            },
            { unavailable: 'u', noSnapshot: 'n' }
        );
        expect(seedShared).toHaveBeenCalledTimes(1);
        expect(buildSet).not.toHaveBeenCalled();
        expect(buildState).not.toHaveBeenCalled();
    });

    test('PM-316: local glyphOrder read-back skips _syncAllGlyphsFromYDoc when RustDoc glyphs already match order', () => {
        const handle = openRustDoc({
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    id: 'g-1',
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                }
            ]
        });
        const engine = new PatchSyncEngine();
        try {
            const rootView = createRustDocRootView(handle);
            engine.initFromJson(rootView);
            const syncAllSpy = jest.spyOn(engine, '_syncAllGlyphsFromYDoc');
            engine._syncTopLevelFontKeyFromYDoc('glyphOrder');
            expect(syncAllSpy).not.toHaveBeenCalled();
        } finally {
            engine.destroy();
            closeRustDoc(handle);
        }
    });

    test('PM-317: isReplayableHistoryEntry inspects compact JSON sentinels without calling JSON.parse', () => {
        const parseSpy = jest.spyOn(JSON, 'parse');
        expect(
            isReplayableHistoryEntry({
                op: 'replace',
                path: 'glyphs.a:layers.M1',
                replayOldValue: {
                    __cpCompactJson: '  {"id":"M1","width":500}'
                },
                replayNewValue: { __cpCompactJson: '{"id":"M1","width":520}' }
            })
        ).toBe(true);
        expect(
            isReplayableHistoryEntry({
                op: 'replace',
                path: 'glyphs.a:layers.M1',
                replayOldValue: { __cpCompactJson: '"label"' },
                replayNewValue: { __cpCompactJson: '{"id":"M1"}' }
            })
        ).toBe(false);
        expect(parseSpy).not.toHaveBeenCalled();
    });

    test('PM-318: CloudPlugin prunes expired _writeClosureAttemptAt entries and settled _glyphCatchUpStates', () => {
        const plugin = Object.create(CloudPlugin.prototype);
        plugin._writeClosureHydrations = new Set();
        plugin._writeClosureAttemptAt = new Map([
            ['oldGlyph', Date.now() - 20000],
            ['recentGlyph', Date.now() - 1000]
        ]);
        plugin._glyphCatchUpStates = new Map([
            [
                'glyph:settled',
                {
                    kind: 'pending-retry',
                    attempts: 0,
                    forceBody: false,
                    queuedForRetry: false
                }
            ],
            [
                'glyph:active',
                {
                    kind: 'pending-retry',
                    attempts: 1,
                    forceBody: false,
                    queuedForRetry: true
                }
            ]
        ]);
        plugin.ensureSparseHydration = jest.fn(() => Promise.resolve([]));
        const origPSE = window.patchSyncEngine;
        window.patchSyncEngine = { listSparseWriteBlockers: () => ['b'] };
        try {
            plugin._sparseWriteBlocked('newGlyph');
            expect(plugin._writeClosureAttemptAt.has('oldGlyph')).toBe(false);
            expect(plugin._writeClosureAttemptAt.has('recentGlyph')).toBe(true);
            expect(plugin._writeClosureAttemptAt.has('newGlyph')).toBe(true);
            expect(plugin._glyphCatchUpStates.has('glyph:settled')).toBe(false);
            expect(plugin._glyphCatchUpStates.has('glyph:active')).toBe(true);
        } finally {
            window.patchSyncEngine = origPSE;
        }
    });
});
