const fontManager = require('../js/font-manager').default;
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    deriveEditKindsFromOperations
} = require('../js/recomposition-closure');
const {
    buildCloudOwnedAndDepsInRust,
    getRustDocBackend
} = require('../js/rust-doc-store');

describe('drawing offset storage, model sync, live preview, and recomposition', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('serializeDrawingForStorage', () => {
        test('does not leak stale originalDrawing.offset when drawingData resets offset to 0 or omits it', () => {
            const storedDrawing = {
                id: 'm1',
                width: 600,
                offset: 40,
                master: { type: 'DefaultForMaster', master: 'm1' },
                shapes: []
            };
            const fakeManager = {
                getGlyph: jest.fn(() => ({
                    name: 'A',
                    layers: [storedDrawing]
                }))
            };
            const serialize =
                fontManager.serializeDrawingForStorage.bind(fakeManager);

            // Case 1: drawingData omits offset (meaning 0)
            const omitted = serialize('A', 'm1', {
                id: 'm1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'm1' },
                shapes: []
            });
            expect(omitted).toBeTruthy();
            expect(omitted.offset).toBeUndefined();

            // Case 2: drawingData explicitly sets offset: 0
            const zeroed = serialize('A', 'm1', {
                id: 'm1',
                width: 600,
                offset: 0,
                master: { type: 'DefaultForMaster', master: 'm1' },
                shapes: []
            });
            expect(zeroed).toBeTruthy();
            expect(zeroed.offset).toBeUndefined();

            // Case 3: drawingData sets a new non-zero offset
            const updated = serialize('A', 'm1', {
                id: 'm1',
                width: 620,
                offset: -25,
                master: { type: 'DefaultForMaster', master: 'm1' },
                shapes: []
            });
            expect(updated).toBeTruthy();
            expect(updated.offset).toBe(-25);
        });
    });

    describe('syncSerializedDrawingIntoObjectModel', () => {
        test('syncs non-zero offset and clears offset when reset to 0 or omitted', () => {
            const backing = { id: 'm1', width: 600, shapes: [] };
            const syncFromEditorDrawingData = jest.fn((payload) => {
                backing.width = payload.width;
            });
            const invalidateContentCaches = jest.fn();
            const modelDrawing = {
                syncFromEditorDrawingData,
                _getBackingRecord: () => backing,
                invalidateContentCaches
            };
            const fakeManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: () => ({
                            findDrawingById: () => modelDrawing
                        })
                    }
                }
            };
            const sync =
                fontManager.syncSerializedDrawingIntoObjectModel.bind(
                    fakeManager
                );

            // Sync non-zero offset
            sync('A', 'm1', { id: 'm1', width: 640, offset: 30, shapes: [] });
            expect(syncFromEditorDrawingData).toHaveBeenCalledWith(
                expect.objectContaining({ width: 640, offset: 30 })
            );
            expect(backing.offset).toBe(30);

            // Reset offset to 0 (explicit)
            sync('A', 'm1', { id: 'm1', width: 600, offset: 0, shapes: [] });
            expect(syncFromEditorDrawingData).toHaveBeenLastCalledWith(
                expect.objectContaining({ width: 600, offset: 0 })
            );
            expect('offset' in backing).toBe(false);

            // Sync non-zero again, then reset by omitting offset
            sync('A', 'm1', { id: 'm1', width: 615, offset: -15, shapes: [] });
            expect(backing.offset).toBe(-15);
            sync('A', 'm1', { id: 'm1', width: 600, shapes: [] });
            expect('offset' in backing).toBe(false);
            expect(invalidateContentCaches).toHaveBeenCalledTimes(4);
        });

        test('fallback path without syncFromEditorDrawingData also clears stale offset when omitted', () => {
            const backing = { id: 'm1', width: 640, offset: 40, shapes: [] };
            const invalidateContentCaches = jest.fn();
            const modelDrawing = {
                _getBackingRecord: () => backing,
                invalidateContentCaches
            };
            const fakeManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: () => ({
                            findDrawingById: () => modelDrawing
                        })
                    }
                }
            };
            const sync =
                fontManager.syncSerializedDrawingIntoObjectModel.bind(
                    fakeManager
                );

            sync('A', 'm1', { id: 'm1', width: 600, shapes: [] });
            expect('offset' in backing).toBe(false);
            expect(backing.width).toBe(600);
        });
    });

    describe('PatchSyncEngine._applyDrawingDataToModelDrawing', () => {
        test('syncs and reverts offset on live preview drawings', () => {
            const engine = new PatchSyncEngine('live-preview-offset-test');
            const backing = { id: 'm1', width: 600, shapes: [] };
            const syncFromEditorDrawingData = jest.fn((payload) => {
                backing.width = payload.width;
            });
            const invalidateContentCaches = jest.fn();
            const modelDrawing = {
                syncFromEditorDrawingData,
                _getBackingRecord: () => backing,
                invalidateContentCaches
            };

            // Apply live preview with non-zero offset
            engine._applyDrawingDataToModelDrawing(modelDrawing, {
                width: 645,
                offset: 45,
                shapes: []
            });
            expect(syncFromEditorDrawingData).toHaveBeenCalledWith(
                expect.objectContaining({ width: 645, offset: 45 })
            );
            expect(backing.offset).toBe(45);

            // Revert live preview to stored drawing with omitted offset (0)
            engine._applyDrawingDataToModelDrawing(modelDrawing, {
                width: 600,
                shapes: []
            });
            expect(syncFromEditorDrawingData).toHaveBeenLastCalledWith(
                expect.objectContaining({ width: 600, offset: 0 })
            );
            expect('offset' in backing).toBe(false);
            expect(invalidateContentCaches).toHaveBeenCalledTimes(2);
            engine.destroy();
        });
    });

    describe('deriveEditKindsFromOperations', () => {
        test('classifies direct offset path ops as outline, anchor, and sidebearing', () => {
            const kinds = deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'A', 'layers', 'm1', 'offset'],
                    oldValue: 0,
                    newValue: 35
                }
            ]);
            expect(kinds.has('outline')).toBe(true);
            expect(kinds.has('anchor')).toBe(true);
            expect(kinds.has('sidebearing')).toBe(true);
            expect(kinds.has('component')).toBe(false);
        });

        test('classifies drawing-snapshot ops with offset as outline, anchor, and sidebearing', () => {
            const kindsFromNew = deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'A', 'layers', 'm1'],
                    applyMode: 'drawing-snapshot',
                    oldValue: {},
                    newValue: { offset: 20 }
                }
            ]);
            expect(kindsFromNew.has('outline')).toBe(true);
            expect(kindsFromNew.has('anchor')).toBe(true);
            expect(kindsFromNew.has('sidebearing')).toBe(true);

            const kindsFromOld = deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'A', 'layers', 'm1'],
                    applyMode: 'drawing-snapshot',
                    oldValue: { offset: 20 },
                    newValue: {}
                }
            ]);
            expect(kindsFromOld.has('outline')).toBe(true);
            expect(kindsFromOld.has('anchor')).toBe(true);
            expect(kindsFromOld.has('sidebearing')).toBe(true);
        });
    });

    describe('buildCloudOwnedAndDepsInRust', () => {
        test('returns null gracefully when WASM export is absent or throws', () => {
            const backend = getRustDocBackend();
            const original = backend.doc_build_cloud_owned_and_deps;
            try {
                backend.doc_build_cloud_owned_and_deps = undefined;
                expect(buildCloudOwnedAndDepsInRust(999999)).toBeNull();
            } finally {
                backend.doc_build_cloud_owned_and_deps = original;
            }
        });
    });
});
