/**
 * Mega-Round 40 Sync / Model / Undo / Overview / Font-Info audit fixes:
 *  - #1873.5: PatchSyncEngine.getGlyphRevisionToken(glyphId) O(1) lookup
 *  - #1877.1: LinkedLivePreviewReceiver.settle() composite glyph+layer key & queued preservation
 *  - #1877.2: Sparse kerning/kern-group write-closure blockers & RemoteCascadePreview automatic-ligature check
 *  - #1875.H1: FontInfoManager.deleteFeatureItem / renameFeature stale-font & shifted-index guards
 *  - #1875.H2: GlyphOverview.commitOverviewSidebearing stale-selection & stale-font guards
 *  - #1875.H3: getUndoRedoContext re-validates sticky canvas/feature targets on auxiliary panel focus
 *  - #1875.P1: FontManager.getGlyph O(1) index + lazy width fallback in prepareCompileFacingDrawingUpdate
 *  - #1875.P2 & D1: FontInfoManager.onFontModelSynced rAF coalescing, cancel on reload/switch, table-driven refresh
 */

jest.mock('../js/ui/confirm-dialog', () => ({
    showChoiceDialog: jest.fn(),
    showConfirmDialog: jest.fn(),
    mountModalOverlay: jest.fn(() => () => {})
}));

jest.mock('../js/feature-tag-dialog', () => ({
    showFeatureTagDialog: jest.fn()
}));

const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { LinkedLivePreviewReceiver } = require('../js/linked-live-preview');
const { joinPathWithGlyphSeparator } = require('../js/change-log');
const {
    RemoteCascadePreview,
    REMOTE_CASCADE_PREVIEW_MAX_MS,
    REMOTE_CASCADE_BUSY_RETRY_MS,
    REMOTE_CASCADE_CATCH_UP_MAX_WAIT_MS
} = require('../js/remote-cascade-preview');
const {
    getUndoRedoContext,
    resetUndoRedoContextStickyState
} = require('../js/undo-redo-context');
const { showChoiceDialog } = require('../js/ui/confirm-dialog');
const { showFeatureTagDialog } = require('../js/feature-tag-dialog');
const { GENERATOR_KEY } = require('../js/skills/managed-features');

function makeSparseLigatureFontJson() {
    return {
        upm: 1000,
        axes: [
            {
                id: 'axis-wght',
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {},
                kerning: {},
                kerning_rtl: {}
            }
        ],
        first_kern_groups: { grp_a: ['a'] },
        second_kern_groups: { grp_o: ['o'] },
        format_specific: {
            'com.counterpunch.cloud': {
                glyphCatalog: {
                    'gid-a': { glyphId: 'gid-a', name: 'a', generation: 1 },
                    'gid-o': { glyphId: 'gid-o', name: 'o', generation: 1 },
                    'gid-aacute': {
                        glyphId: 'gid-aacute',
                        name: 'aacute',
                        generation: 1
                    },
                    'gid-a_o': {
                        glyphId: 'gid-a_o',
                        name: 'a_o',
                        generation: 1
                    }
                }
            }
        },
        instances: [],
        glyphs: [
            {
                id: 'gid-a',
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'm1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: []
                    }
                ]
            },
            {
                id: 'gid-o',
                name: 'o',
                category: 'Base',
                codepoints: [111],
                layers: [
                    {
                        id: 'm1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: []
                    }
                ]
            },
            {
                id: 'gid-aacute',
                name: 'aacute',
                category: 'Base',
                codepoints: [225],
                layers: [
                    {
                        id: 'm1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [
                            { reference: 'a', transform: [1, 0, 0, 1, 0, 0] }
                        ]
                    }
                ]
            },
            {
                id: 'gid-a_o',
                name: 'a_o',
                category: 'Ligature',
                codepoints: [],
                layers: [
                    {
                        id: 'm1',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 1000,
                        shapes: [
                            { reference: 'a', transform: [1, 0, 0, 1, 0, 0] },
                            { reference: 'o', transform: [1, 0, 0, 1, 500, 0] }
                        ]
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 40 sync/model/undo/overview/font-info audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        resetUndoRedoContextStickyState();
        document.body.innerHTML = '';
        delete window.currentFontModel;
        delete window.glyphCanvas;
        delete window.fontInfoManager;
        delete window.cloudPlugin;
        delete window.patchSyncEngine;
        delete window.fontManager;
    });

    describe('#1873.5 PatchSyncEngine.getGlyphRevisionToken', () => {
        test('returns exact revision token in O(1) and undefined for unknown glyphs', () => {
            const engine = new PatchSyncEngine();
            const fontJson = makeSparseLigatureFontJson();
            engine.initFromJson(fontJson);
            engine.syncCompleteFontDepsFromLoadedGlyphs(fontJson);
            engine.applyGlyphRevisionFeed(
                [
                    { glyphId: 'gid-a', revision: 'rev-1' },
                    { glyphId: 'gid-o', revision: 'rev-2' }
                ],
                { initial: true }
            );

            expect(engine.getGlyphRevisionToken('gid-a')).toBe('rev-1');
            expect(engine.getGlyphRevisionToken('gid-o')).toBe('rev-2');
            expect(engine.getGlyphRevisionToken('gid-missing')).toBeUndefined();
            engine.destroy();
        });
    });

    describe('#1943 Part A repeated revision-feed re-triggers catch-up for incomplete multipart glyph', () => {
        test('re-emits changed glyphId while resident glyph doc lacks the revision stamp, and skips once stamped', () => {
            const engine = new PatchSyncEngine();
            engine.initFromJson(makeSparseLigatureFontJson());
            const feedEvents = [];
            engine.onGlyphRevisionFeed((glyphIds, meta) => {
                feedEvents.push({ glyphIds, initial: meta.initial });
            });

            // Part 0 lands: peer receives revision 'peer:177' for resident 'gid-a'.
            const first = engine.applyGlyphRevisionFeed([
                { glyphId: 'gid-a', revision: 'peer:177' }
            ]);
            expect(first).toEqual(['gid-a']);
            expect(feedEvents).toHaveLength(1);

            // Peer fetched only Part 0 (cursor advanced, but final part's
            // GLYPH_SYNC_REVISION_KEY stamp is NOT in the glyph Y.Doc yet).
            // Part 1/2 lands and re-broadcasts 'peer:177': must still trigger catch-up!
            const second = engine.applyGlyphRevisionFeed([
                { glyphId: 'gid-a', revision: 'peer:177' }
            ]);
            expect(second).toEqual(['gid-a']);
            expect(feedEvents).toHaveLength(2);

            // Once the final part stamps 'peer:177' into the glyph Y.Doc's sync map,
            // a duplicate 'peer:177' feed event must be ignored (no redundant fetch).
            const glyphDoc = engine.getDocumentInstance('glyph:gid-a');
            glyphDoc.getMap('sync').set('revision', 'peer:177');
            expect(
                engine.glyphHasCatchUpRevision('glyph:gid-a', 'peer:177')
            ).toBe(true);

            const third = engine.applyGlyphRevisionFeed([
                { glyphId: 'gid-a', revision: 'peer:177' }
            ]);
            expect(third).toEqual([]);
            expect(feedEvents).toHaveLength(2);

            engine.destroy();
        });
    });

    describe('#1877.1 LinkedLivePreviewReceiver.settle composite keys & queued preservation', () => {
        test('unrelated glyph sharing the same station layerId does not settle active preview', async () => {
            const applied = [];
            const reverted = [];
            const receiver = new LinkedLivePreviewReceiver({
                isBusyLocally: () => false,
                applyModelDrawings: (records) => applied.push(...records),
                stageOverlay: async () => true,
                clearOverlay: async () => {},
                requestCompile: () => {},
                recompile: () => {},
                repaint: () => {},
                revertModelDrawings: (targets) => reverted.push(...targets)
            });

            receiver.receive('w1:1', {
                model: [{ glyphName: 'a', layerId: 'M1', drawing: {} }],
                overlay: []
            });
            await Promise.resolve();
            expect(receiver.isPreviewing).toBe(true);

            // Commit on p/M1 must NOT settle a/M1!
            receiver.settle(new Set(['p\u0000M1']));
            expect(receiver.isPreviewing).toBe(true);

            // Cancelling M's drag must still revert a/M1 cleanly.
            receiver.end('w1:1');
            expect(receiver.isPreviewing).toBe(false);
            expect(reverted).toEqual([{ glyphName: 'a', layerId: 'M1' }]);
            receiver.destroy();
        });

        test('partial settle removes only matching targets and does not wipe queued frame when inactive', async () => {
            let resolveStage;
            const stagePromise = new Promise((r) => {
                resolveStage = r;
            });
            const reverted = [];
            const receiver = new LinkedLivePreviewReceiver({
                isBusyLocally: () => false,
                applyModelDrawings: () => {},
                stageOverlay: () => stagePromise,
                clearOverlay: async () => {},
                requestCompile: () => {},
                recompile: () => {},
                repaint: () => {},
                revertModelDrawings: (targets) => reverted.push(...targets)
            });

            // When inactive, settle() must not clear a queued preview.
            receiver.state = {
                kind: 'active',
                applied: null,
                staleTimer: null,
                drainToken: null,
                queued: {
                    previewId: 'w1:queued',
                    payload: { model: [], overlay: [] }
                }
            };
            receiver.settle(new Set(['p\u0000M1']));
            expect(receiver.lifecycleState.queued).not.toBeNull();
            receiver.state = { kind: 'idle' };

            // Multi-target preview: settling a/M1 keeps aacute/M1 active.
            receiver.receive('w1:2', {
                model: [
                    { glyphName: 'a', layerId: 'M1', drawing: {} },
                    { glyphName: 'aacute', layerId: 'M1', drawing: {} }
                ],
                overlay: []
            });
            resolveStage(true);
            await Promise.resolve();
            await Promise.resolve();

            receiver.settle(new Set(['a\u0000M1']));
            expect(receiver.isPreviewing).toBe(true);

            receiver.end('w1:2');
            expect(reverted).toEqual([{ glyphName: 'aacute', layerId: 'M1' }]);
            receiver.destroy();
        });
    });

    describe('#1877.2 Sparse kerning/kern-group write blockers & RemoteCascadePreview ligatures', () => {
        test('blocks sparse kerning edit when ligature depending on both operands is evicted, but allows when only single-base composite is evicted', () => {
            const engine = new PatchSyncEngine();
            const fontJson = makeSparseLigatureFontJson();
            engine.initFromJson(fontJson);
            engine.syncCompleteFontDepsFromLoadedGlyphs(fontJson);

            // Non-sparse mode never blocks.
            expect(() =>
                engine.recordChange(
                    ['masters', 0],
                    'kerning',
                    {},
                    { 'a:o': -30 }
                )
            ).not.toThrow();

            // Sparse mode with a and o resident, a_o evicted -> blocks a:o kerning.
            engine.beginSparseWorkingSet(['gid-a', 'gid-o', 'gid-aacute']);
            const savedAoDoc = engine.getGlyphShardState('gid-a_o')?.doc;
            engine._glyphShards.delete('gid-a_o');
            engine._liveGlyphLruOrder.delete('gid-a_o');
            expect(() =>
                engine.recordChange(
                    ['masters', 0],
                    'kerning',
                    { 'a:o': -30 },
                    { 'a:o': -40 }
                )
            ).toThrow(/ligature glyphs that depend on this pair/i);

            // Group-based pair @grp_a:@grp_o also blocks when a_o is evicted.
            expect(() =>
                engine.recordChange(
                    ['masters', 0],
                    'kerning',
                    {},
                    { '@grp_a:@grp_o': -20 }
                )
            ).toThrow(/ligature glyphs that depend on this pair/i);

            // Kerning-group membership change for 'a' blocks while a_o is evicted.
            expect(() =>
                engine.recordChange(
                    [],
                    'first_kern_groups',
                    { grp_a: ['a'] },
                    { grp_a: [] }
                )
            ).toThrow(/Kerning groups cannot be edited yet/i);

            // If a_o is resident and only single-base aacute is evicted, a:o kerning is allowed.
            engine._setLiveGlyphShard('gid-a_o', savedAoDoc);
            engine.beginSparseWorkingSet(['gid-a', 'gid-o', 'gid-a_o']);
            engine._glyphShards.delete('gid-aacute');
            engine._liveGlyphLruOrder.delete('gid-aacute');
            expect(() =>
                engine.recordChange(
                    ['masters', 0],
                    'kerning',
                    { 'a:o': -30 },
                    { 'a:o': -50 }
                )
            ).not.toThrow();

            engine.destroy();
        });

        test('RemoteCascadePreview.noteStoredChange enqueues resident automatic ligatures on remote kerning/kern-group edits', () => {
            const repairedCalls = [];
            const preview = new RemoteCascadePreview(
                {
                    isBusyLocally: () => false,
                    recompose: () => [],
                    stageOverlay: async () => true,
                    requestCompile: () => {},
                    repaint: () => {},
                    settle: () => [],
                    repairComposites: (glyphNames) => {
                        repairedCalls.push(glyphNames);
                        return [];
                    },
                    listAutomaticLigatureGlyphNames: () => ['a_o']
                },
                {
                    now: () => 1000,
                    setTimer: () => 1,
                    clearTimer: () => {},
                    queue: () => {}
                }
            );

            preview.noteStoredChange([{ path: 'masters.0.kerning' }]);
            expect(preview.pendingChecks).toEqual(['a_o']);
            preview.flushPendingChecks();
            expect(repairedCalls).toEqual([['a_o']]);

            preview.noteStoredChange([{ path: 'first_kern_groups' }]);
            expect(preview.pendingChecks).toEqual(['a_o']);
            preview.destroy();
        });
    });

    describe('#1875.H3 getUndoRedoContext auxiliary-panel re-validation', () => {
        test('clears stale canvas glyph and re-validates feature target when History panel is focused', () => {
            document.body.innerHTML = `
                <div id="view-editor" class="focused"></div>
                <div id="view-fontinfo">
                    <div id="fontinfo-features-content" style="display: block"></div>
                </div>
                <div id="view-history"></div>
            `;
            window.glyphCanvas = {
                outlineEditor: {
                    active: true,
                    currentGlyphName: 'A',
                    selectedDrawingId: 'm1',
                    parseGlyphStack: () => [{ glyphName: 'A' }]
                }
            };
            expect(getUndoRedoContext()).toMatchObject({
                surface: 'canvas',
                undoGlyphName: 'A',
                undoDrawingId: 'm1'
            });

            // Switch focus to History and clear active canvas glyph.
            document.getElementById('view-editor').classList.remove('focused');
            document.getElementById('view-history').classList.add('focused');
            window.glyphCanvas = {
                outlineEditor: {
                    active: false,
                    currentGlyphName: undefined,
                    selectedDrawingId: null,
                    parseGlyphStack: () => []
                }
            };
            expect(getUndoRedoContext()).toMatchObject({
                surface: 'canvas',
                rootGlyphName: undefined,
                undoGlyphName: undefined,
                undoDrawingId: null
            });

            // Focus Font Info Features tab with feature:ss01:1.
            document.getElementById('view-history').classList.remove('focused');
            document.getElementById('view-fontinfo').classList.add('focused');
            let currentFeatureTarget = { key: 'feature:ss01:1' };
            window.fontInfoManager = {
                getHistoryScopeTarget: () => currentFeatureTarget
            };
            expect(getUndoRedoContext()).toMatchObject({
                surface: 'feature',
                historyTargetKey: 'feature:ss01:1'
            });

            // Focus History, then delete the feature (target becomes null).
            document
                .getElementById('view-fontinfo')
                .classList.remove('focused');
            document.getElementById('view-history').classList.add('focused');
            currentFeatureTarget = null;
            expect(getUndoRedoContext()).toMatchObject({
                surface: 'font',
                historyTargetKey: null
            });
        });
    });

    describe('#1875.H1 & P2 & D1 FontInfoManager guards and rAF coalescing', () => {
        test('deleteFeatureItem and renameFeature abort on font swap and track shifted feature index', async () => {
            const { fontInfoManager } = require('../js/font-info');
            const entry0 = ['liga', { code: 'sub f i by fi;' }];
            const entry1 = ['ss01', { code: 'sub a by a.ss01;' }];
            const fontA = {
                features: {
                    features: [entry0, entry1],
                    prefixes: {},
                    classes: {}
                }
            };
            const fontB = {
                features: {
                    features: [['ss01', { code: 'sub b by b.ss01;' }]],
                    prefixes: {},
                    classes: {}
                }
            };
            window.currentFontModel = fontA;
            const commitSpy = jest
                .spyOn(fontInfoManager, 'commitFeatureStructureChange')
                .mockImplementation(() => {});

            // 1. Font swap during renameFeature aborts cleanly.
            let resolveTag;
            showFeatureTagDialog.mockImplementationOnce(
                () =>
                    new Promise((r) => {
                        resolveTag = r;
                    })
            );
            const renamePromise = fontInfoManager.renameFeature(1);
            window.currentFontModel = fontB;
            resolveTag('ss02');
            await renamePromise;
            expect(commitSpy).not.toHaveBeenCalled();

            // 2. Collaborator inserts a feature before index 1 while delete confirm is open.
            window.currentFontModel = fontA;
            let resolveConfirm;
            jest.spyOn(
                fontInfoManager,
                'showDeleteConfirmDialog'
            ).mockImplementationOnce((_msg, cb) => {
                resolveConfirm = cb;
            });
            const deletePromise = fontInfoManager.deleteFeatureItem(
                'feature',
                1
            );
            fontA.features.features.unshift(['calt', { code: 'sub x by y;' }]);
            resolveConfirm(true);
            await deletePromise;
            expect(commitSpy).toHaveBeenCalledTimes(1);
            const mutateDoc = { features: [...fontA.features.features] };
            commitSpy.mock.calls[0][0].mutate(mutateDoc);
            // Must delete entry1 (now at index 2), NOT entry0!
            expect(mutateDoc.features).toEqual([
                ['calt', { code: 'sub x by y;' }],
                entry0
            ]);

            // 3. Font swap during deleteFeatureItem (generated code choice) aborts.
            commitSpy.mockClear();
            const genEntry = [
                'ccmp',
                {
                    code: 'sub a by b;',
                    automatic: true,
                    format_specific: { [GENERATOR_KEY]: 'test' }
                }
            ];
            const fontC = {
                counterpunchManagesFeatures: true,
                features: { features: [genEntry], prefixes: {}, classes: {} }
            };
            window.currentFontModel = fontC;
            jest.spyOn(
                fontInfoManager,
                'isManagedGeneratedCode'
            ).mockReturnValueOnce(true);
            let resolveChoice;
            showChoiceDialog.mockImplementationOnce(
                () =>
                    new Promise((r) => {
                        resolveChoice = r;
                    })
            );
            const genDeletePromise = fontInfoManager.deleteFeatureItem(
                'feature',
                0
            );
            window.currentFontModel = fontB;
            resolveChoice('delete');
            await genDeletePromise;
            expect(commitSpy).not.toHaveBeenCalled();
        });

        test('onFontModelSynced coalesces burst into one rAF and cancels pending rAF on reload', () => {
            const { fontInfoManager } = require('../js/font-info');
            const rafCallbacks = new Map();
            let nextRafId = 1;
            jest.spyOn(window, 'requestAnimationFrame').mockImplementation(
                (cb) => {
                    const id = nextRafId++;
                    rafCallbacks.set(id, cb);
                    return id;
                }
            );
            const cancelSpy = jest
                .spyOn(window, 'cancelAnimationFrame')
                .mockImplementation((id) => {
                    rafCallbacks.delete(id);
                });

            window.currentFontModel = { masters: [], axes: [] };
            fontInfoManager.currentTab = 'general';
            const renderSpy = jest
                .spyOn(fontInfoManager, 'renderGeneralContent')
                .mockImplementation(() => {});
            jest.spyOn(
                fontInfoManager,
                'preserveFontInfoScrollPosition'
            ).mockImplementation((fn) => fn());
            jest.spyOn(fontInfoManager, 'isGeneralEditing').mockReturnValue(
                false
            );

            for (let i = 0; i < 10; i += 1) {
                fontInfoManager.onFontModelSynced();
            }
            expect(rafCallbacks.size).toBe(1);

            for (const cb of [...rafCallbacks.values()]) {
                cb(0);
            }
            rafCallbacks.clear();
            expect(renderSpy).toHaveBeenCalledTimes(1);

            // Switching tabs cancels any queued rAF.
            fontInfoManager.onFontModelSynced();
            expect(rafCallbacks.size).toBe(1);
            fontInfoManager.cancelPendingModelSyncRefresh();
            expect(cancelSpy).toHaveBeenCalled();
            expect(rafCallbacks.size).toBe(0);
        });
    });

    describe('#1875.H2 GlyphOverview.commitOverviewSidebearing stale-selection & stale-font guards', () => {
        test('applies metrics key to originally selected glyph even if selection changes during hydration', async () => {
            require('../js/glyph-overview');
            const GlyphOverview = window.GlyphOverview;
            const applied = [];
            const drawingA = {
                applySidebearingInput: (side, val) => {
                    applied.push(['A', side, val]);
                    return { rejected: false };
                }
            };
            const drawingB = {
                applySidebearingInput: (side, val) => {
                    applied.push(['B', side, val]);
                    return { rejected: false };
                }
            };
            let selected = ['A'];
            const font1 = { id: 'font-1' };
            window.currentFontModel = font1;

            let resolvePrep;
            window.cloudPlugin = {
                prepareMetricsKeyInput: jest.fn(
                    () =>
                        new Promise((r) => {
                            resolvePrep = r;
                        })
                )
            };

            const mockOverview = Object.create(GlyphOverview.prototype);
            mockOverview.getSelectedGlyphNames = () => [...selected];
            mockOverview.resolveOverviewDrawingForGlyph = (name) =>
                name === 'A' ? drawingA : drawingB;
            mockOverview.canEditSparseGlyphs = () => true;
            mockOverview.updatePropertyPanel = jest.fn();

            const promise = mockOverview.commitOverviewSidebearing(
                'left',
                '=H'
            );
            // User clicks tile B while metrics-key hydration is in flight.
            selected = ['B'];
            resolvePrep(true);
            await promise;
            expect(applied).toEqual([['A', 'left', '=H']]);

            // Font swap during hydration aborts cleanly.
            applied.length = 0;
            selected = ['A'];
            const promise2 = mockOverview.commitOverviewSidebearing(
                'right',
                '=O'
            );
            window.currentFontModel = { id: 'font-2' };
            resolvePrep(true);
            await promise2;
            expect(applied).toEqual([]);
        });
    });

    describe('#1875.P1 FontManager.getGlyph O(1) index & lazy width lookup', () => {
        test('getGlyph uses O(1) cache, invalidates on in-place rename, and prepareCompileFacingDrawingUpdate skips getGlyph when width is finite', () => {
            const fontManager = require('../js/font-manager').default;
            const fm = Object.create(Object.getPrototypeOf(fontManager));
            fm._glyphByNameCache = null;
            const gA = { name: 'a', layers: [{ id: 'm1', width: 500 }] };
            const gB = { name: 'b', layers: [{ id: 'm1', width: 600 }] };
            Object.defineProperty(fm, 'currentFont', {
                value: { babelfontData: { glyphs: [gA, gB] } },
                configurable: true
            });

            expect(fm.getGlyph('a')).toBe(gA);
            expect(fm.getGlyph('b')).toBe(gB);
            expect(fm._glyphByNameCache.byName.size).toBe(2);

            // In-place rename without changing array ref/length still resolves cleanly.
            gA.name = 'a.alt';
            expect(fm.getGlyph('a.alt')).toBe(gA);
            expect(fm.getGlyph('a')).toBeNull();

            // prepareCompileFacingDrawingUpdate must NOT call getGlyph when rawDrawingData.width is finite.
            const getGlyphSpy = jest.spyOn(fm, 'getGlyph');
            const result = fm.prepareCompileFacingDrawingUpdate('b', 'm1', {
                id: 'm1',
                width: 610,
                shapes: []
            });
            expect(result.layerData.width).toBe(610);
            expect(getGlyphSpy).not.toHaveBeenCalled();

            // When rawDrawingData.width is missing, falls back to getGlyph().
            const fallback = fm.prepareCompileFacingDrawingUpdate('b', 'm1', {
                id: 'm1',
                shapes: []
            });
            expect(fallback.layerData.width).toBe(600);
            expect(getGlyphSpy).toHaveBeenCalledWith('b');
        });
    });

    describe('#1998 FontManager.ensureSparseHydrationForCompile skips stale editingSubsetSnapshotGlyphs', () => {
        test('does not re-hydrate evicted glyphs from stale editingSubsetSnapshotGlyphs when live text/buffer is active', async () => {
            const fontManager = require('../js/font-manager').default;
            const fm = Object.create(Object.getPrototypeOf(fontManager));
            fm.editingSubsetSnapshotGlyphs = [
                'idieresis',
                'dieresiscomb',
                'beh-ar',
                'a_o',
                'l'
            ];
            fm.editingSubsetSnapshotKey = 'stale';
            fm._sparseHydrationState = { kind: 'idle' };
            fm.localSparseHydrator = null;
            Object.defineProperty(fm, 'currentFont', {
                value: { changeVersion: 1 },
                configurable: true
            });
            fm.isHydrationSparse = () => true;
            fm.resolveEditingTextForCompile = () => 'lnm';
            window.glyphCanvas = {
                outlineEditor: { active: true, currentGlyphName: 'l' },
                textRunEditor: { glyphNameBuffer: ['l', 'n', 'm'] }
            };
            const ensureHydrationMock = jest.fn(async () => []);
            window.cloudPlugin = {
                activeAssetId: 'asset-1',
                ensureSparseHydration: ensureHydrationMock
            };

            await fm.ensureSparseHydrationForCompile();

            expect(ensureHydrationMock).toHaveBeenCalledTimes(1);
            expect(ensureHydrationMock.mock.calls[0][0]).toEqual({
                text: 'lnm',
                glyphNames: ['l', 'n', 'm'],
                purpose: 'ui'
            });
        });

        test('falls back to editingSubsetSnapshot only when text and live editor inputs are all empty', async () => {
            const fontManager = require('../js/font-manager').default;
            const fm = Object.create(Object.getPrototypeOf(fontManager));
            fm.editingSubsetSnapshotGlyphs = ['a', 'b'];
            fm.editingSubsetSnapshotKey = 'fallback';
            fm._sparseHydrationState = { kind: 'idle' };
            fm.localSparseHydrator = null;
            Object.defineProperty(fm, 'currentFont', {
                value: { changeVersion: 2 },
                configurable: true
            });
            fm.isHydrationSparse = () => true;
            fm.resolveEditingTextForCompile = () => '';
            window.glyphCanvas = {
                outlineEditor: { active: false, currentGlyphName: null },
                textRunEditor: { glyphNameBuffer: [] }
            };
            const ensureHydrationMock = jest.fn(async () => []);
            window.cloudPlugin = {
                activeAssetId: 'asset-1',
                ensureSparseHydration: ensureHydrationMock
            };

            await fm.ensureSparseHydrationForCompile();

            expect(ensureHydrationMock).toHaveBeenCalledTimes(1);
            expect(ensureHydrationMock.mock.calls[0][0]).toEqual({
                text: '',
                glyphNames: ['a', 'b'],
                purpose: 'ui'
            });
        });
    });

    describe('#1994 RemoteCascadePreview.expire defers settle while catch-up is in flight (bounded)', () => {
        test('defers settling while isCatchUpInFlight is true, settles once catch-up finishes or after 3x max wait', () => {
            let now = 1000;
            let scheduledCb = null;
            let scheduledDelay = null;
            let catchUpInFlight = true;
            const settled = [];
            const preview = new RemoteCascadePreview(
                {
                    isBusyLocally: () => false,
                    recompose: () => [
                        { glyphName: 'adieresis.ss01', layerId: 'M2' }
                    ],
                    stageOverlay: async () => true,
                    requestCompile: () => {},
                    repaint: () => {},
                    settle: (targets) => {
                        settled.push(...targets);
                        return targets;
                    },
                    repairComposites: () => [],
                    isCatchUpInFlight: (glyphName) =>
                        glyphName === 'adieresis.ss01' && catchUpInFlight
                },
                {
                    now: () => now,
                    setTimer: (cb, ms) => {
                        scheduledCb = cb;
                        scheduledDelay = ms;
                        return 1;
                    },
                    clearTimer: () => {
                        scheduledCb = null;
                    },
                    queue: (cb) => cb()
                }
            );

            preview.noteCollaboratorEdit([
                {
                    path: joinPathWithGlyphSeparator([
                        'glyphs',
                        'adieresis',
                        'layers',
                        'M2',
                        'anchors',
                        0,
                        'y'
                    ]),
                    oldValue: 500,
                    newValue: 540,
                    compileEditType: 'anchor'
                }
            ]);
            expect(preview.pendingTargets).toEqual([
                { glyphName: 'adieresis.ss01', layerId: 'M2' }
            ]);

            // At 10s (REMOTE_CASCADE_PREVIEW_MAX_MS): catch-up is still in flight -> defer!
            now += REMOTE_CASCADE_PREVIEW_MAX_MS;
            scheduledCb();
            expect(settled).toEqual([]);
            expect(preview.pendingTargets).toEqual([
                { glyphName: 'adieresis.ss01', layerId: 'M2' }
            ]);
            expect(scheduledDelay).toBe(REMOTE_CASCADE_BUSY_RETRY_MS);

            // At 30s (3 * REMOTE_CASCADE_PREVIEW_MAX_MS): cap reached -> settles even if still in flight!
            now = 1000 + REMOTE_CASCADE_CATCH_UP_MAX_WAIT_MS;
            scheduledCb();
            expect(settled).toEqual([
                { glyphName: 'adieresis.ss01', layerId: 'M2' }
            ]);
            expect(preview.pendingTargets).toEqual([]);
            preview.destroy();
        });
    });
});
