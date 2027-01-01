describe('Cycle 50 Wave 1 — TS App & Serialization fixes (PM-28, PM-29, PM-30, PM-31)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.patchSyncEngine;
        delete window.glyphOverviewInstance;
    });

    describe('PM-28: Empty drawing mutations persist through _getBackingRecord instead of detached toJSON() copy', () => {
        function createFontWithEmptyDrawing() {
            const { Font } = require('../js/babelfont-model');
            return Font.fromData({
                format_version: 1,
                upm: 1000,
                axes: [],
                masters: [{ id: 'm1', name: 'Regular', location: {} }],
                glyphs: [
                    {
                        name: 'space',
                        codepoints: [32],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 250
                                // `shapes` intentionally omitted (matches Rust skip_serializing_if = is_empty)
                            }
                        ]
                    },
                    {
                        name: 'A',
                        codepoints: [65],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 600,
                                shapes: []
                            }
                        ]
                    }
                ]
            });
        }

        test('drawing.format_specific and setLocalSidebearingKey persist on empty drawings with omitted shapes', () => {
            const font = createFontWithEmptyDrawing();
            const spaceGlyph = font.findGlyph('space');
            const drawing = spaceGlyph.findDrawingById('m1');
            expect(drawing).toBeTruthy();

            // Confirm toJSON() returns a normalized copy with shapes: [] when shapes is omitted
            const jsonView = drawing.toJSON();
            expect(Array.isArray(jsonView.shapes)).toBe(true);
            expect(jsonView.shapes).toEqual([]);

            // 1. Direct format_specific assignment persists to the backing store
            drawing.format_specific = { 'com.example.flag': 'kept' };
            expect(drawing.format_specific?.['com.example.flag']).toBe('kept');
            expect(
                drawing._getBackingRecord().format_specific?.[
                    'com.example.flag'
                ]
            ).toBe('kept');
            expect(drawing.toJSON().format_specific?.['com.example.flag']).toBe(
                'kept'
            );

            // 2. setLocalSidebearingKey persists to the backing store on empty drawing
            drawing.setLocalSidebearingKey('left', '=A');
            drawing.setLocalSidebearingKey('right', '=A');
            expect(drawing.getLocalSidebearingKey('left')).toBe('=A');
            expect(drawing.getLocalSidebearingKey('right')).toBe('=A');

            // 3. Clearing a sidebearing key also persists
            drawing.setLocalSidebearingKey('left', undefined);
            expect(drawing.getLocalSidebearingKey('left')).toBeUndefined();
            expect(drawing.getLocalSidebearingKey('right')).toBe('=A');
        });

        test('fontManager.syncSerializedDrawingIntoObjectModel persists metadata on empty drawings', () => {
            const fontManager = require('../js/font-manager').default;
            const font = createFontWithEmptyDrawing();
            jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
                fontModel: font
            });

            fontManager.syncSerializedDrawingIntoObjectModel('space', 'm1', {
                id: 'm1',
                name: 'Updated Space',
                width: 300,
                color: [1, 0, 0, 1],
                shapes: []
            });

            const drawing = font.findGlyph('space').findDrawingById('m1');
            expect(drawing.name).toBe('Updated Space');
            expect(drawing.width).toBe(300);
            expect(drawing.toJSON().name).toBe('Updated Space');
            expect(drawing._getBackingRecord().name).toBe('Updated Space');
        });
    });

    describe('PM-29: cloneJsonNormalizedValue fast path avoids JSON.parse/stringify on hot glyph writes', () => {
        test('clones plain objects, arrays, and primitives with JSON semantics without calling JSON.parse or JSON.stringify', () => {
            const {
                cloneJsonNormalizedValue
            } = require('../js/rust-doc-store');
            const parseSpy = jest.spyOn(JSON, 'parse');
            const stringifySpy = jest.spyOn(JSON, 'stringify');

            const shared = { x: 10, y: -0 };
            const input = {
                a: 1,
                b: 'ok',
                c: true,
                d: null,
                undef: undefined,
                fn: () => {},
                sym: Symbol('s'),
                nan: NaN,
                inf: Infinity,
                negInf: -Infinity,
                negZero: -0,
                arr: [
                    1,
                    undefined,
                    () => {},
                    Symbol('x'),
                    NaN,
                    Infinity,
                    -0,
                    shared
                ],
                nested: {
                    keep: 'yes',
                    drop: undefined,
                    sharedAgain: shared
                }
            };

            const cloned = cloneJsonNormalizedValue(input, '{"ignored":true}');

            expect(parseSpy).not.toHaveBeenCalled();
            expect(stringifySpy).not.toHaveBeenCalled();
            expect(cloned).toEqual({
                a: 1,
                b: 'ok',
                c: true,
                d: null,
                nan: null,
                inf: null,
                negInf: null,
                negZero: 0,
                arr: [1, null, null, null, null, null, 0, { x: 10, y: 0 }],
                nested: {
                    keep: 'yes',
                    sharedAgain: { x: 10, y: 0 }
                }
            });
            expect(Object.is(cloned.negZero, 0)).toBe(true);
            expect('undef' in cloned).toBe(false);
            expect('fn' in cloned).toBe(false);
            expect('sym' in cloned).toBe(false);
            expect(cloned.nested).not.toBe(input.nested);
            expect(cloned.arr).not.toBe(input.arr);
            expect(cloned.arr[7]).not.toBe(shared);
            expect(cloned.nested.sharedAgain).not.toBe(shared);
        });

        test('falls back to JSON.parse/stringify for custom toJSON, non-plain prototypes, and circular references', () => {
            const {
                cloneJsonNormalizedValue
            } = require('../js/rust-doc-store');
            const parseSpy = jest.spyOn(JSON, 'parse');

            const withToJson = {
                x: 1,
                toJSON() {
                    return { serialized: 42 };
                }
            };
            expect(cloneJsonNormalizedValue(withToJson)).toEqual({
                serialized: 42
            });
            expect(parseSpy).toHaveBeenCalledTimes(1);

            // Uses preSerializedJson on fallback when provided
            parseSpy.mockClear();
            const d = new Date('2026-01-01T00:00:00.000Z');
            expect(
                cloneJsonNormalizedValue(d, '"2026-01-01T00:00:00.000Z"')
            ).toBe('2026-01-01T00:00:00.000Z');
            expect(parseSpy).toHaveBeenCalledTimes(1);

            // Circular reference falls back and throws (matching JSON.stringify)
            const circular = {};
            circular.self = circular;
            expect(() => cloneJsonNormalizedValue(circular)).toThrow();
        });
    });

    describe('PM-30: Avoid redundant RustDoc proxy snapshots in _setDataProp, setFormatSpecificValue, _rewriteFeaturesCode, and outline-editor', () => {
        test('_setDataProp and setFormatSpecificValue skip snapshotRustDocProxy when recording is suppressed or no bridge is active', () => {
            const rustDocStore = require('../js/rust-doc-store');
            const {
                Font,
                withSuppressedModelRecording
            } = require('../js/babelfont-model');

            const font = Font.fromData({
                format_version: 1,
                upm: 1000,
                axes: [],
                masters: [{ id: 'm1', name: 'Regular', location: {} }],
                glyphs: [
                    {
                        name: 'A',
                        codepoints: [65],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 600,
                                shapes: [],
                                format_specific: { initial: 1 }
                            }
                        ]
                    }
                ]
            });

            const drawing = font.findGlyph('A').findDrawingById('m1');
            const snapshotSpy = jest.spyOn(
                rustDocStore,
                'snapshotRustDocProxy'
            );

            // No patchSyncEngine bridge attached -> neither setter should snapshot the old proxy
            delete window.patchSyncEngine;
            drawing.format_specific = { updated: 2 };
            font.findGlyph('A').codepoints = [65, 66];
            expect(snapshotSpy).not.toHaveBeenCalled();

            // With active recording bridge, but suppressed -> still skips snapshot
            const recordChange = jest.fn();
            window.patchSyncEngine = { recordChange };
            withSuppressedModelRecording(() => {
                drawing.format_specific = { suppressed: 3 };
                font.findGlyph('A').codepoints = [65, 66, 67];
            });
            expect(snapshotSpy).not.toHaveBeenCalled();
            expect(recordChange).not.toHaveBeenCalled();

            // With active recording bridge and NOT suppressed -> snapshots old value and records change
            drawing.format_specific = { recorded: 4 };
            expect(snapshotSpy).toHaveBeenCalled();
            expect(recordChange).toHaveBeenCalled();
        });

        test('_rewriteFeaturesCode fetches features JSON at most once across WASM when rewriting matching glyph', () => {
            const rustDocStore = require('../js/rust-doc-store');
            const { Font } = require('../js/babelfont-model');

            const font = Font.fromData({
                format_version: 1,
                upm: 1000,
                axes: [],
                masters: [{ id: 'm1', name: 'Regular', location: {} }],
                features: {
                    classes: {},
                    features: [['liga', { code: 'sub A B by A_B;' }]],
                    prefixes: {}
                },
                glyphs: [
                    {
                        name: 'A',
                        codepoints: [65],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 600,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'B',
                        codepoints: [66],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 600,
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            const backend = rustDocStore.getRustDocBackend();
            const featureFetchPaths = [];
            if (backend && typeof backend.doc_get_path_json === 'function') {
                const origGetPathJson = backend.doc_get_path_json.bind(backend);
                jest.spyOn(backend, 'doc_get_path_json').mockImplementation(
                    (handle, pathJson) => {
                        if (pathJson === '["features"]') {
                            featureFetchPaths.push(pathJson);
                        }
                        return origGetPathJson(handle, pathJson);
                    }
                );
            }

            const snapshotSpy = jest.spyOn(
                rustDocStore,
                'snapshotRustDocProxy'
            );

            font.renameGlyphs([['A', 'A.renamed']]);

            // Feature code was rewritten
            const updatedCode = font.features.features[0][1].code;
            expect(updatedCode).toContain('A.renamed');
            // `["features"]` fetched at most once (reused prefetchedRawJson, never double-fetched via snapshotRustDocProxy)
            expect(featureFetchPaths.length).toBeLessThanOrEqual(1);
            const featureSnapshots = snapshotSpy.mock.calls.filter(([arg]) => {
                const p = rustDocStore.getRustDocPath(arg);
                return (
                    Array.isArray(p) && p.length === 1 && p[0] === 'features'
                );
            });
            expect(featureSnapshots.length).toBe(0);
        });

        test('outline-editor skips snapshotRustDocProxy for empty guides array proxy in _reconcileDrawingBeforeDragSave', () => {
            const rustDocStore = require('../js/rust-doc-store');
            const { Font } = require('../js/babelfont-model');
            const {
                OutlineEditor
            } = require('../js/glyph-canvas/outline-editor');

            const font = Font.fromData({
                format_version: 1,
                upm: 1000,
                axes: [],
                masters: [{ id: 'm1', name: 'Regular', location: {} }],
                glyphs: [
                    {
                        name: 'A',
                        codepoints: [65],
                        layers: [
                            {
                                id: 'm1',
                                master: { DefaultForMaster: 'm1' },
                                width: 600,
                                shapes: [],
                                guides: []
                            }
                        ]
                    }
                ]
            });

            const drawing = font.findGlyph('A').findDrawingById('m1');
            const snapshotSpy = jest.spyOn(
                rustDocStore,
                'snapshotRustDocProxy'
            );

            const fakeEditor = {
                resolveCurrentWorkingDrawingWritePolicy: () => ({
                    reconcileFromStored: {
                        guides: true,
                        anchors: true,
                        width: false
                    }
                }),
                _reconcilePendingRemoteDrawingFieldsBeforeDragSave: () => null
            };
            const currentDrawingData = { guides: [{ pos: [0, 0, 0] }] };

            OutlineEditor.prototype._reconcileDrawingBeforeDragSave.call(
                fakeEditor,
                currentDrawingData,
                drawing
            );

            expect(currentDrawingData.guides).toEqual([]);
            expect(snapshotSpy).not.toHaveBeenCalled();
        });
    });

    describe('PM-31: waitForInitialOverviewRender cleans up window listener when superseded', () => {
        test('removes overviewInitialRenderComplete listener and resolves when superseded by cancelActiveOpenSession or another open session', async () => {
            const {
                waitForInitialOverviewRender,
                cancelActiveOpenSession,
                setStartupEditingCompileGateForTests
            } = require('../js/font-manager');

            window.glyphOverviewInstance = {};
            const addSpy = jest.spyOn(window, 'addEventListener');
            const removeSpy = jest.spyOn(window, 'removeEventListener');

            // Case 1: Superseded by cancelActiveOpenSession()
            const p1 = waitForInitialOverviewRender('session-1');
            const addedListener1 = addSpy.mock.calls.find(
                ([type]) => type === 'overviewInitialRenderComplete'
            )?.[1];
            expect(typeof addedListener1).toBe('function');

            cancelActiveOpenSession();
            await p1;
            expect(removeSpy).toHaveBeenCalledWith(
                'overviewInitialRenderComplete',
                addedListener1
            );

            // Case 2: Superseded when a different openSessionId fires overviewInitialRenderComplete
            addSpy.mockClear();
            removeSpy.mockClear();
            const p2 = waitForInitialOverviewRender('session-2');
            const addedListener2 = addSpy.mock.calls.find(
                ([type]) => type === 'overviewInitialRenderComplete'
            )?.[1];
            expect(typeof addedListener2).toBe('function');

            setStartupEditingCompileGateForTests({ active: true });
            // Starting a new open session via setStartupEditingCompileGateForTests calls cancelActiveOpenSession()
            await p2;
            expect(removeSpy).toHaveBeenCalledWith(
                'overviewInitialRenderComplete',
                addedListener2
            );

            // Case 3: Active wait when overviewInitialRenderComplete arrives for a different session
            // while session-3 is not the active session
            addSpy.mockClear();
            removeSpy.mockClear();
            const p3 = waitForInitialOverviewRender('session-3');
            const addedListener3 = addSpy.mock.calls.find(
                ([type]) => type === 'overviewInitialRenderComplete'
            )?.[1];
            expect(typeof addedListener3).toBe('function');

            window.dispatchEvent(
                new CustomEvent('overviewInitialRenderComplete', {
                    detail: { openSessionId: 'session-4' }
                })
            );
            await p3;
            expect(removeSpy).toHaveBeenCalledWith(
                'overviewInitialRenderComplete',
                addedListener3
            );

            cancelActiveOpenSession();
        });
    });
});
