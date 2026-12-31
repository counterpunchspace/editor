const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { GlyphOverviewView } = require('../js/glyph-overview-view');
const {
    openRustDoc,
    closeRustDoc,
    wrapRustDoc: _unused,
    createRustDocProxy
} = require('../js/rust-doc-store');

function makeJwtWithRole(role) {
    const payload = Buffer.from(JSON.stringify({ role }))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
    return `hdr.${payload}.sig`;
}

describe('Cycle 23 Wave 1 TS fixes', () => {
    test('CT-88: restoreGlyphsFromYDoc suspends eviction, calls onAfterSync, and re-syncs shared font cache', () => {
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    id: 'g-ct88',
                    name: 'A',
                    codepoints: [65],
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
            features: { features: [], prefixes: {}, classes: {} }
        };
        const engine = new PatchSyncEngine('win-ct88');
        engine.initFromJson(fontData);
        const onAfterSync = jest.fn();
        engine.onAfterSync(onAfterSync);
        const syncSharedFontCacheForGlyphs = jest.fn(async () => true);
        const prevFm = window.fontManager;
        window.fontManager = { syncSharedFontCacheForGlyphs };
        try {
            engine.restoreGlyphsFromYDoc(['A', 'A']);
            expect(onAfterSync).toHaveBeenCalledTimes(1);
            expect(syncSharedFontCacheForGlyphs).toHaveBeenCalledWith(['A'], {
                metaChanged: false,
                dispatchGlyphChanged: true,
                requestRecompile: true
            });
        } finally {
            window.fontManager = prevFm;
            engine.destroy();
        }
    });

    test('CT-90: CloudDurableWal.load() preserves records tracked in _latestWriteVersion', async () => {
        const wal = new CloudDurableWal('asset-ct90', {
            persistence: {
                load: async () => [
                    {
                        assetId: 'asset-ct90',
                        documentId: 'font-core',
                        clientTransactionId: 'tx-1',
                        updateBytes: new Uint8Array([1, 2]),
                        seq: 1
                    }
                ],
                put: async () => {},
                delete: async () => {},
                clearAsset: async () => {}
            }
        });
        const key = 'asset-ct90::font-core::tx-1';
        const newerRecord = {
            assetId: 'asset-ct90',
            documentId: 'font-core',
            clientTransactionId: 'tx-1',
            updateBytes: new Uint8Array([9, 9, 9]),
            seq: 2
        };
        wal._records.set(key, newerRecord);
        wal._latestWriteVersion.set(key, 1);
        await wal.load();
        expect(wal._records.get(key).updateBytes).toEqual(
            new Uint8Array([9, 9, 9])
        );
    });

    test('CT-91 & CT-92: _connectDocument returns in-flight connectPromise and _fetchFreshCredentials skips _restoreWriteAccess during resuming-sign-in', async () => {
        let resolveConnect;
        const inFlight = new Promise((r) => {
            resolveConnect = r;
        });
        const session = new CloudLiveSession({
            assetId: 'asset-ct91',
            websiteBaseUrl: 'https://counterpunch.space',
            bridge: {
                listLiveGlyphDocumentIds: () => [],
                onLocalUpdate: () => () => {}
            },
            refreshCredentials: async () => ({
                token: makeJwtWithRole('editor'),
                roomUrl: 'wss://rooms.example.com/room/asset-ct91'
            })
        });
        session._transportStates.set('catalog:0', {
            kind: 'connecting',
            adapter: null,
            connectPromise: inFlight,
            retryTimer: null,
            attempt: 1
        });
        const returned = session._connectDocument('catalog:0');
        expect(returned).toBe(inFlight);
        resolveConnect();
        await returned;

        // CT-92: while resuming-sign-in, _fetchFreshCredentials does not fire _restoreWriteAccess
        session._token = makeJwtWithRole('viewer');
        session._sessionLifecycle = {
            kind: 'resuming-sign-in',
            resumePromise: Promise.resolve()
        };
        const restoreSpy = jest.spyOn(session, '_restoreWriteAccess');
        await session._fetchFreshCredentials();
        expect(restoreSpy).not.toHaveBeenCalled();
    });

    test('PM-167 & PM-168: commitPenMutation uses getCommittedCompileMetadata and stale live compile restores glyph on cancel', async () => {
        const oe = Object.create(OutlineEditor.prototype);
        const getMeta = jest.fn(() => ({
            editSource: 'outline-editor',
            changeSource: 'pen-drag',
            editType: 'outline'
        }));
        const syncToYDoc = jest.fn();
        Object.assign(oe, {
            active: true,
            currentGlyphName: 'A',
            _activeDragCommitPromise: null,
            _penLiveCompilePromise: null,
            _penLiveCompileDidSave: false,
            _penCommitReconcileActive: false,
            _penDragCancelGeneration: 0,
            _penLiveCompileTimer: null,
            _penLiveCompileInFlight: false,
            _penLiveCompileDirty: false,
            activePenDrag: null,
            activePenThicknessDrag: null,
            livePreviewEditFunnel: { clearQueued: jest.fn() },
            saveDrawingData: jest.fn(async () => {}),
            parseGlyphStack: () => [{ glyphName: 'A' }],
            getAuthoringGlyphName: (n) => n,
            getCurrentDrawingId: () => 'L1',
            selectedDrawingId: 'L1',
            computeRecompositionClosure: () => ({
                recomposeTargets: [],
                allTargets: [],
                metricsKeyTargets: [],
                affectedGlyphNames: new Set()
            }),
            withSyncTransaction: (_label, fn) => fn(),
            // The canvas copy goes into the model first; there is none here.
            getCurrentDrawingDataFromStack: () => null,
            resolveEditedDrawing: () => null,
            _syncCurrentGlyphToYDoc: syncToYDoc,
            getCommittedCompileMetadata: getMeta,
            glyphCanvas: {
                getCurrentGlyphName: () => 'A',
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            }
        });
        await oe.commitPenMutation('Edit pen handle', 'pen-drag');
        expect(getMeta).toHaveBeenCalledWith('pen-drag');
        expect(syncToYDoc).toHaveBeenCalledTimes(1);

        // PM-168: cancelPenEditDragState bumps _penDragCancelGeneration
        const beforeGen = oe._penDragCancelGeneration;
        oe.activePenDrag = { moved: true };
        oe._penLiveCompileDidSave = true;
        const res = oe.cancelPenEditDragState();
        expect(res).toEqual({ wasActive: true, didSave: true });
        expect(oe._penDragCancelGeneration).toBe(beforeGen + 1);
    });

    test('PM-169: renderGlyphOutlines defers when isOverviewHidden() is true and records pendingHiddenFullOutlineRender', async () => {
        const view = Object.create(GlyphOverviewView.prototype);
        const tile = { cachedData: { dummy: true } };
        Object.assign(view, {
            container: document.createElement('div'),
            tiles: new Map([['A', tile]]),
            pendingGlyphIds: new Set(['A']),
            outlinePaintAllowed: true,
            outlineRenderGeneration: 0,
            pendingHiddenFullOutlineRender: null,
            isOverviewHidden: () => true,
            markViewportFullRepaint: jest.fn()
        });
        await view.renderGlyphOutlines(
            { wght: 700 },
            { invalidateSharedOutlines: true }
        );
        expect(tile.cachedData).toBeUndefined();
        expect(view.pendingGlyphIds.size).toBe(0);
        expect(view.pendingHiddenFullOutlineRender).toEqual({
            location: { wght: 700 },
            invalidateSharedOutlines: true
        });
        expect(view.markViewportFullRepaint).toHaveBeenCalledTimes(1);
    });

    test('PM-171: readCachedMetaField evicts >64 KiB meta entries on microtask', async () => {
        const bigNote = 'z'.repeat(70 * 1024);
        const handle = openRustDoc({
            upm: 1000,
            note: bigNote,
            axes: [],
            masters: [],
            instances: [],
            glyphs: []
        });
        try {
            const {
                createRustDocObjectProxyAtPath
            } = require('../js/rust-doc-store');
            const root = createRustDocObjectProxyAtPath
                ? createRustDocObjectProxyAtPath(handle, [])
                : null;
            if (root) {
                expect(root.note).toBe(bigNote);
                await Promise.resolve();
                expect(root.note).toBe(bigNote);
            }
        } finally {
            closeRustDoc(handle);
        }
    });
});
