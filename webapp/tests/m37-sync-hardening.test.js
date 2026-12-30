jest.mock('../js/glyph-tile-renderer-fast', () => ({
    fastGlyphTileRenderer: {
        renderToCanvas: jest.fn(),
        updateThemeColors: jest.fn()
    }
}));

jest.mock('../js/glyph-overview-filters', () => ({}));

jest.mock('tippy.js', () =>
    jest.fn((_element, props = {}) => ({
        props,
        popper: global.document.createElement('div'),
        state: { isVisible: false },
        setContent: jest.fn(),
        setProps: jest.fn(),
        show: jest.fn(),
        hide: jest.fn(),
        destroy: jest.fn()
    }))
);

describe('M37 Sync / Overview / Undo / Model / FontInfo Hardening', () => {
    describe('GlyphOverview.destroy() listener cleanup (#1708.1)', () => {
        test('detaches all global window/document listeners on destroy', () => {
            jest.resetModules();
            require('../js/glyph-overview');
            const GlyphOverview = window.GlyphOverview;

            document.body.innerHTML =
                '<div id="view-overview" class="focused"></div>';
            const parent = document.createElement('div');
            document.body.appendChild(parent);

            const overview = new GlyphOverview(parent);
            overview.outlinePaintAllowed = true;
            const refreshSpy = jest
                .spyOn(overview, 'refreshChangedGlyphTiles')
                .mockResolvedValue(undefined);
            const renderSpy = jest
                .spyOn(overview, 'renderGlyphOutlines')
                .mockResolvedValue(undefined);
            const clearSelectionSpy = jest
                .spyOn(overview, 'clearSelection')
                .mockImplementation(() => {});

            overview.destroy();

            window.dispatchEvent(
                new CustomEvent('glyphChanged', {
                    detail: { glyphNames: ['a'], immediate: true }
                })
            );
            window.dispatchEvent(
                new CustomEvent('variationLocationChanged', {
                    detail: { location: { wght: 700 } }
                })
            );
            document.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
            );

            expect(refreshSpy).not.toHaveBeenCalled();
            expect(renderSpy).not.toHaveBeenCalled();
            expect(clearSelectionSpy).not.toHaveBeenCalled();
        });
    });

    describe('UndoRedoContext sticky state (#1708.2)', () => {
        test('refreshes live canvas glyph/drawing while History panel is focused and clears on reset', () => {
            jest.resetModules();
            const {
                getUndoRedoContext,
                resetUndoRedoContextStickyState
            } = require('../js/undo-redo-context');

            document.body.innerHTML = `
                <div id="view-editor" class="focused"></div>
                <div id="view-history"></div>
            `;
            window.glyphCanvas = {
                outlineEditor: {
                    active: true,
                    currentGlyphName: 'a',
                    selectedDrawingId: 'm1',
                    parseGlyphStack: () => [{ glyphName: 'a' }]
                }
            };

            const initial = getUndoRedoContext();
            expect(initial).toMatchObject({
                surface: 'canvas',
                rootGlyphName: 'a',
                undoGlyphName: 'a',
                undoDrawingId: 'm1'
            });

            // Focus History panel and switch active glyph/drawing.
            document.getElementById('view-editor').classList.remove('focused');
            document.getElementById('view-history').classList.add('focused');
            window.glyphCanvas.outlineEditor.currentGlyphName = 'b';
            window.glyphCanvas.outlineEditor.selectedDrawingId = 'm2';
            window.glyphCanvas.outlineEditor.parseGlyphStack = () => [
                { glyphName: 'b' }
            ];

            const whileHistoryFocused = getUndoRedoContext();
            expect(whileHistoryFocused).toMatchObject({
                surface: 'canvas',
                rootGlyphName: 'b',
                undoGlyphName: 'b',
                undoDrawingId: 'm2'
            });

            // Reset sticky state (as on font switch / bridge destroy).
            resetUndoRedoContextStickyState();
            const afterReset = getUndoRedoContext();
            expect(afterReset.surface).toBe('font');
        });
    });

    describe('cloneJsonValue .toJSON() fast path parity (#1708.3, PM-90)', () => {
        test('matches JSON.parse(JSON.stringify) for wrappers, toJSON(key), undefined, non-finite, and cycles', () => {
            jest.resetModules();
            const { cloneJsonValue } = require('../js/babelfont-model');

            class Wrapper {
                constructor(data) {
                    this._data = data;
                }
                toJSON() {
                    return this._data;
                }
            }

            const input = {
                station: new Wrapper({
                    id: 'm1',
                    name: { dflt: 'Regular' },
                    location: { wght: 400 },
                    dropped: undefined,
                    nan: Number.NaN,
                    inf: Number.POSITIVE_INFINITY,
                    arr: [
                        1,
                        undefined,
                        Number.NaN,
                        new Wrapper({ nested: true })
                    ]
                }),
                keyAware: {
                    toJSON(k) {
                        return { receivedKey: k };
                    }
                },
                returnsUndefined: {
                    toJSON() {
                        return undefined;
                    }
                },
                doubleToJson: {
                    toJSON() {
                        return {
                            plain: 42,
                            toJSON() {
                                return { shouldNotBeCalled: true };
                            }
                        };
                    }
                }
            };

            const expected = JSON.parse(JSON.stringify(input));
            const actual = cloneJsonValue(input);
            expect(actual).toEqual(expected);
            expect(actual.station).not.toBe(input.station._data);
            expect('dropped' in actual.station).toBe(false);
            expect('returnsUndefined' in actual).toBe(false);
            expect(actual.doubleToJson).toEqual({ plain: 42 });

            // Cyclic object must still throw TypeError like JSON.stringify.
            const cyclic = {};
            cyclic.self = cyclic;
            expect(() => cloneJsonValue(cyclic)).toThrow(TypeError);
        });
    });

    describe('FontInfoManager axis removal & tag rename (#1711.1 & #1711.2)', () => {
        function createFontInfoHarness(fontModel) {
            jest.resetModules();
            window.currentFontModel = fontModel;
            window.glyphCanvas = {
                axesManager: { updateAxesUI: jest.fn() }
            };
            const recordedBatches = [];
            window.patchSyncEngine = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                runWithoutRecording: jest.fn((fn) => fn()),
                applySyntheticChangeSet: jest.fn((label, changes) => {
                    recordedBatches.push({ label, changes });
                })
            };
            document.body.innerHTML = '';
            require('../js/font-info');
            const manager = window.fontInfoManager;
            manager.showDeleteConfirmDialog = (_msg, cb) => cb(true);
            manager.forceRefreshVisibleAxesContent = jest.fn();
            manager.forceRefreshVisibleStationsContent = jest.fn();
            manager.refreshAxisSidebarItemSummary = jest.fn();
            manager.applyLocalAxesList = jest.fn((nextAxes) => {
                fontModel.axes = nextAxes;
            });
            return { manager, recordedBatches };
        }

        test('removeSelectedAxisRecord strips multiple axes in one pass, uses op: remove when empty, and cleans FreeFloating layer locations', () => {
            const fontModel = {
                axes: [
                    {
                        tag: 'wght',
                        name: { dflt: 'Weight' },
                        min: 400,
                        default: 400,
                        max: 700
                    },
                    {
                        tag: 'wdth',
                        name: { dflt: 'Width' },
                        min: 75,
                        default: 100,
                        max: 125
                    }
                ],
                stations: [
                    {
                        id: 'm1',
                        name: { dflt: 'Regular' },
                        location: { wght: 400, wdth: 100 }
                    },
                    {
                        id: 'm2',
                        name: { dflt: 'Bold' },
                        location: { wght: 700, wdth: 125 }
                    }
                ],
                instances: [
                    {
                        id: 'i1',
                        name: { dflt: 'Medium' },
                        location: { wght: 500, wdth: 100 }
                    }
                ],
                glyphs: [
                    {
                        name: 'p',
                        data: {
                            layers: [
                                {
                                    id: 'm1',
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'm1'
                                    }
                                },
                                {
                                    id: 'free-1',
                                    master: { type: 'FreeFloating' },
                                    location: { wght: 550, wdth: 110 }
                                }
                            ]
                        }
                    }
                ]
            };

            const { manager, recordedBatches } =
                createFontInfoHarness(fontModel);
            manager.selectedAxisIndices = new Set([0, 1]);
            manager.removeSelectedAxisRecord();

            expect(recordedBatches).toHaveLength(1);
            const { changes } = recordedBatches[0];

            // Single pass per station, instance, and FreeFloating layer.
            const masterLocChanges = changes.filter(
                (c) => c.path[0] === 'masters' && c.path[2] === 'location'
            );
            expect(masterLocChanges).toHaveLength(2);
            for (const c of masterLocChanges) {
                expect(c.op).toBe('remove');
                expect(c.newValue).toBeUndefined();
            }

            const instLocChanges = changes.filter(
                (c) => c.path[0] === 'instances' && c.path[2] === 'location'
            );
            expect(instLocChanges).toHaveLength(1);
            expect(instLocChanges[0].op).toBe('remove');
            expect(instLocChanges[0].newValue).toBeUndefined();

            const freeLocChanges = changes.filter(
                (c) => c.path[0] === 'glyphs' && c.path[4] === 'location'
            );
            expect(freeLocChanges).toHaveLength(1);
            expect(freeLocChanges[0]).toEqual({
                op: 'remove',
                path: ['glyphs', 'p', 'layers', 'free-1', 'location'],
                oldValue: { wght: 550, wdth: 110 },
                newValue: undefined
            });

            // Local model matches Y.Doc ops: empty locations are deleted.
            expect('location' in fontModel.stations[0]).toBe(false);
            expect('location' in fontModel.stations[1]).toBe(false);
            expect('location' in fontModel.instances[0]).toBe(false);
            expect('location' in fontModel.glyphs[0].data.layers[1]).toBe(
                false
            );
        });

        test('removeSelectedAxisRecord keeps remaining axis tags with op: set', () => {
            const fontModel = {
                axes: [
                    {
                        tag: 'wght',
                        name: { dflt: 'Weight' },
                        min: 400,
                        default: 400,
                        max: 700
                    },
                    {
                        tag: 'wdth',
                        name: { dflt: 'Width' },
                        min: 75,
                        default: 100,
                        max: 125
                    }
                ],
                stations: [
                    {
                        id: 'm1',
                        name: { dflt: 'Regular' },
                        location: { wght: 400, wdth: 100 }
                    }
                ],
                instances: [
                    {
                        id: 'i1',
                        name: { dflt: 'Medium' },
                        location: { wght: 500, wdth: 100 }
                    }
                ],
                glyphs: [
                    {
                        name: 'p',
                        data: {
                            layers: [
                                {
                                    id: 'free-1',
                                    master: { type: 'FreeFloating' },
                                    location: { wght: 550, wdth: 110 }
                                }
                            ]
                        }
                    }
                ]
            };

            const { manager, recordedBatches } =
                createFontInfoHarness(fontModel);
            manager.selectedAxisIndices = new Set([1]); // remove only 'wdth'
            manager.removeSelectedAxisRecord();

            const { changes } = recordedBatches[0];
            expect(
                changes.find((c) => c.path.join('.') === 'masters.0.location')
            ).toEqual({
                op: 'set',
                path: ['masters', 0, 'location'],
                oldValue: { wght: 400, wdth: 100 },
                newValue: { wght: 400 }
            });
            expect(
                changes.find(
                    (c) =>
                        c.path.join('.') === 'glyphs.p.layers.free-1.location'
                )
            ).toEqual({
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'free-1', 'location'],
                oldValue: { wght: 550, wdth: 110 },
                newValue: { wght: 550 }
            });
            expect(fontModel.stations[0].location).toEqual({ wght: 400 });
            expect(fontModel.instances[0].location).toEqual({ wght: 500 });
            expect(fontModel.glyphs[0].data.layers[0].location).toEqual({
                wght: 550
            });
        });

        test('commitAxisTagFieldValue atomically rekeys stations, instances, and FreeFloating layer locations', () => {
            const fontModel = {
                axes: [
                    {
                        tag: 'wght',
                        name: { dflt: 'Weight' },
                        min: 400,
                        default: 400,
                        max: 700
                    },
                    {
                        tag: 'wdth',
                        name: { dflt: 'Width' },
                        min: 75,
                        default: 100,
                        max: 125
                    }
                ],
                stations: [
                    {
                        id: 'm1',
                        name: { dflt: 'Regular' },
                        location: { wght: 400, wdth: 100 }
                    }
                ],
                instances: [
                    {
                        id: 'i1',
                        name: { dflt: 'Expanded' },
                        location: { wght: 400, wdth: 120 }
                    }
                ],
                glyphs: [
                    {
                        name: 'p',
                        data: {
                            layers: [
                                {
                                    id: 'free-1',
                                    master: { type: 'FreeFloating' },
                                    location: { wght: 550, wdth: 110 }
                                }
                            ]
                        }
                    }
                ]
            };

            const { manager, recordedBatches } =
                createFontInfoHarness(fontModel);
            manager.commitAxisTagFieldValue(1, 'opsz');

            expect(recordedBatches).toHaveLength(1);
            const { changes } = recordedBatches[0];
            expect(changes).toEqual([
                {
                    op: 'set',
                    path: ['axes', 1, 'tag'],
                    oldValue: 'wdth',
                    newValue: 'opsz'
                },
                {
                    op: 'set',
                    path: ['masters', 0, 'location'],
                    oldValue: { wght: 400, wdth: 100 },
                    newValue: { wght: 400, opsz: 100 }
                },
                {
                    op: 'set',
                    path: ['instances', 0, 'location'],
                    oldValue: { wght: 400, wdth: 120 },
                    newValue: { wght: 400, opsz: 120 }
                },
                {
                    op: 'set',
                    path: ['glyphs', 'p', 'layers', 'free-1', 'location'],
                    oldValue: { wght: 550, wdth: 110 },
                    newValue: { wght: 550, opsz: 110 }
                }
            ]);

            expect(fontModel.axes[1].tag).toBe('opsz');
            expect(fontModel.stations[0].location).toEqual({
                wght: 400,
                opsz: 100
            });
            expect(fontModel.instances[0].location).toEqual({
                wght: 400,
                opsz: 120
            });
            expect(fontModel.glyphs[0].data.layers[0].location).toEqual({
                wght: 550,
                opsz: 110
            });
        });
    });

    describe('PatchSyncEngine layerOrder vs background drawing undo (#1763)', () => {
        test('collaborator free-drawing removal touching layerOrder does not block undo of disjoint background drawing contour, but still blocks interpolating structural undo', () => {
            jest.resetModules();
            const { PatchSyncEngine } = require('../js/patch-sync-engine');

            const engine = new PatchSyncEngine('win-m');
            engine.initFromJson({
                upm: 1000,
                axes: [
                    {
                        tag: 'wght',
                        name: { dflt: 'Weight' },
                        min: 400,
                        default: 400,
                        max: 700
                    }
                ],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: { wght: 400 }
                    },
                    {
                        id: 'M2',
                        name: { dflt: 'Bold' },
                        location: { wght: 700 }
                    }
                ],
                glyphs: [
                    {
                        name: 'p',
                        codepoints: [112],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            },
                            {
                                id: 'M2',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M2'
                                },
                                width: 560,
                                background_layer_id: 'bg-m2',
                                shapes: []
                            },
                            {
                                id: 'bg-m2',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M2'
                                },
                                width: 560,
                                is_background: true,
                                background_layer_id: 'M2',
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            engine._changeLog.push({
                id: 1,
                timestamp: Date.now(),
                windowId: 'win-m',
                windowRoleLabel: 'Main',
                historyItemId: 'history-item-162',
                historyAction: 'change',
                transactionLabel: 'Add background contour',
                op: 'add',
                path: 'glyphs.p:layers.bg-m2:shapes.0',
                oldValue: undefined,
                newValue: { id: 's0', closed: true, nodes: [] }
            });

            // Collaborator removes a free drawing on `p` (touches layers.<freeId> + layerOrder).
            engine._noteCollaboratorTouches(
                ['glyphs.p:layers.free-1:', 'glyphs.p:layerOrder'],
                [
                    {
                        id: 2,
                        timestamp: Date.now(),
                        windowId: 'win-i',
                        windowRoleLabel: 'Collab',
                        historyItemId: 'collab-free',
                        historyAction: 'change',
                        transactionLabel: 'Remove free drawing',
                        op: 'remove',
                        path: 'glyphs.p:layers.free-1',
                        oldValue: {
                            id: 'free-1',
                            master: { type: 'FreeFloating' },
                            location: { wght: 500 },
                            width: 520,
                            shapes: []
                        },
                        newValue: undefined
                    }
                ]
            );

            const bgItem = {
                id: 'history-item-162',
                transitionSeq: 0,
                entrySeqs: [0],
                replays: new Map(),
                createdSeq: 0,
                isActive: true,
                replayable: true,
                originatingGlyphName: 'p',
                originatingLayerId: 'bg-m2',
                entries: [
                    {
                        op: 'add',
                        path: 'glyphs.p:layers.bg-m2:shapes.0',
                        oldValue: undefined,
                        newValue: { id: 's0', closed: true, nodes: [] }
                    }
                ]
            };
            // Background drawing does not interpolate and is keyed by stable id → undo allowed!
            expect(
                engine._historyItemOverlapsLaterCollaboratorEdit(bgItem)
            ).toBe(false);

            const interpolatingItem = {
                id: 'history-item-interp',
                transitionSeq: 0,
                entrySeqs: [0],
                replays: new Map(),
                createdSeq: 0,
                isActive: true,
                replayable: true,
                originatingGlyphName: 'p',
                originatingLayerId: 'M2',
                entries: [
                    {
                        op: 'add',
                        path: 'glyphs.p:layers.M2:shapes.0',
                        oldValue: undefined,
                        newValue: { id: 's1', closed: true, nodes: [] }
                    }
                ]
            };
            // Interpolating structural edit IS still blocked by _collaboratorDrawingSetTouches!
            expect(
                engine._historyItemOverlapsLaterCollaboratorEdit(
                    interpolatingItem
                )
            ).toBe(true);
        });

        test('unloadCleanGlyphDocuments never evicts .notdef even when omitted from keepIds', () => {
            jest.resetModules();
            const { PatchSyncEngine } = require('../js/patch-sync-engine');

            const engine = new PatchSyncEngine('win-o2');
            engine.initFromJson({
                upm: 1000,
                axes: [
                    {
                        tag: 'wght',
                        name: { dflt: 'Weight' },
                        min: 400,
                        default: 400,
                        max: 700
                    }
                ],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: { wght: 400 }
                    }
                ],
                glyphs: [
                    {
                        name: '.notdef',
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'l',
                        codepoints: [108],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 300,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'p',
                        codepoints: [112],
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 500,
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            const notdefDocId = engine.glyphDocumentIdForName('.notdef');
            const lDocId = engine.glyphDocumentIdForName('l');
            const pDocId = engine.glyphDocumentIdForName('p');
            const notdefId = notdefDocId.replace(/^glyph:/, '');
            const lId = lDocId.replace(/^glyph:/, '');
            const pId = pDocId.replace(/^glyph:/, '');

            engine.beginSparseWorkingSet([lId]);
            const unloaded = engine.unloadCleanGlyphDocuments([lId]);

            expect(unloaded).toContain(pId);
            expect(unloaded).not.toContain(notdefId);
            expect(engine.hasResidentGlyphDocument(notdefDocId)).toBe(true);
            expect(engine.hasResidentGlyphDocument(lDocId)).toBe(true);
            expect(engine.hasResidentGlyphDocument(pDocId)).toBe(false);
        });
    });
});
