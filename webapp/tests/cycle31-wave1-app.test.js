import {
    Font,
    runStationReinterpolateWorkerBatch
} from '../js/babelfont-model';
import { materializeMixedFusedPreviewOverlay } from '../js/font-manager';
import { OutlineEditor } from '../js/glyph-canvas/outline-editor';

function makeMinimalFontJson() {
    return {
        format_version: 3,
        upm: 1000,
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {}
            }
        ],
        glyphs: [
            {
                name: 'a',
                production_name: null,
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: []
                    }
                ],
                exported: true
            },
            {
                name: 'b',
                production_name: null,
                category: 'Base',
                codepoints: [98],
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                Component: {
                                    reference: 'a',
                                    transform: [1, 0, 0, 1, 0, 0]
                                }
                            }
                        ]
                    }
                ],
                exported: true
            },
            {
                name: 'c',
                production_name: null,
                category: 'Base',
                codepoints: [99],
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: []
                    }
                ],
                exported: true
            }
        ]
    };
}

describe('Cycle 31 Wave 1 App fixes', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.fontCompilation;
        delete window.currentFontModel;
        jest.restoreAllMocks();
    });

    test('PM-249: deleteDrawingById restores removed drawing and selectedDrawingId when commitStructuralDrawingSyncAndRefresh throws', async () => {
        const fontJson = makeMinimalFontJson();
        fontJson.glyphs[0].layers.push({
            id: 'free-1',
            width: 520,
            master: { type: 'AssociatedWithMaster', master: 'M1' },
            location: { wght: 550 },
            shapes: []
        });
        const font = new Font(fontJson);
        const glyph = font.findGlyph('a');
        expect(glyph.drawings.length).toBe(2);

        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'a';
        editor.selectedDrawingId = 'free-1';
        editor.glyphStack = '';
        editor.glyphCanvas = {
            getCurrentGlyphName: () => 'a',
            render: jest.fn(),
            updatePropertiesUI: jest.fn(),
            updatePropertyPanel: jest.fn()
        };
        editor.getAuthoringGlyphName = (name) => name;
        editor.getGlyphViewByName = () => glyph;
        editor.getCurrentGlyphNameFromStack = () => 'a';
        editor.getCurrentRootGlyphName = () => 'a';
        editor.getUserspaceLocationForDrawing = () => ({ wght: 550 });
        editor.checkOutlineWriteAllowed = () => true;
        editor.clearAllSelections = jest.fn();
        editor.updateDrawingSelection = jest.fn();
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.settlePendingKeyboardPreviewBeforeAction = jest.fn(
            async () => true
        );
        editor.commitStructuralDrawingSyncAndRefresh = jest.fn(async () => {
            throw new Error('simulated sync refusal');
        });
        window.currentFontModel = font;
        window.fontManager = { currentFont: { fontModel: font } };

        const ok = await editor.deleteDrawingById('free-1');
        expect(ok).toBe(false);
        expect(
            editor.commitStructuralDrawingSyncAndRefresh
        ).toHaveBeenCalledTimes(1);
        expect(glyph.drawings.length).toBe(2);
        expect(glyph.drawings[1].id).toBe('free-1');
        expect(glyph.drawings[1].width).toBe(520);
        expect(editor.selectedDrawingId).toBe('free-1');
        expect(
            editor.syncCurrentExactDrawingDataFromModel
        ).toHaveBeenCalledTimes(1);
        expect(editor.glyphCanvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
    });

    test('PM-250 & PM-252: addGlyph and deleteGlyphs preserve component index, invalidate name caches, and roll back cleanly', () => {
        const font = new Font(makeMinimalFontJson());
        // Populate reverse component index and glyph name caches
        const revIndexBefore = font._ensureReverseComponentIndex();
        expect(revIndexBefore).toBeInstanceOf(Map);
        expect(revIndexBefore.get('a')?.has('b')).toBe(true);
        const namesBefore = font.getGlyphNamesByLengthDesc();

        // addGlyph preserves _reverseComponentIndex while invalidating name caches
        font.addGlyph('d_long_name', 'Base');
        expect(font._reverseComponentIndex).toBe(revIndexBefore);
        const namesAfterAdd = font.getGlyphNamesByLengthDesc();
        expect(namesAfterAdd).not.toBe(namesBefore);
        expect(namesAfterAdd[0]).toBe('d_long_name');

        // deleteGlyphs prunes component index in place and invalidates name caches
        font.deleteGlyphs(['b']);
        expect(font._reverseComponentIndex).toBe(revIndexBefore);
        expect(revIndexBefore.get('a')).toBeUndefined();
        expect(font.findGlyph('b')).toBeUndefined();
        expect(font.getGlyphNamesByLengthDesc()).not.toContain('b');

        // deleteGlyphs rolls back deleted glyphs at their exact indices if bridge throws
        window.fontManager = { currentFont: { fontModel: font } };
        window.patchSyncEngine = {
            assertLocalWriteAllowed: jest.fn(),
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn(),
            recordChange: jest.fn(() => {
                throw new Error('refused delete');
            }),
            recordRemove: jest.fn(() => {
                throw new Error('refused delete');
            })
        };
        const orderBefore = font.glyphs.map((g) => g.name);
        expect(() => font.deleteGlyphs(['a', 'c'])).toThrow('refused delete');
        expect(font.glyphs.map((g) => g.name)).toEqual(orderBefore);
    });

    test('PM-255: materializeMixedFusedPreviewOverlay materializes sharedPreviewTargets when forceMaterialize=true', () => {
        const result = materializeMixedFusedPreviewOverlay(
            {
                layerUpdates: [],
                sharedPreviewTargets: [{ glyphName: 'a', layerId: 'M1' }],
                changedGlyphs: ['a'],
                nonGlyphChangeHints: [],
                layerTargets: [{ glyphName: 'a', layerId: 'M1' }],
                invalidateLayoutClosure: false
            },
            (targets) =>
                targets.map((t) => ({
                    glyphName: t.glyphName,
                    layerId: t.layerId,
                    layerData: { width: 510, shapes: [] }
                })),
            (data) => ({ ...data, normalized: true }),
            true
        );

        expect(result.sharedPreviewTargets).toBeUndefined();
        expect(result.layerUpdates).toHaveLength(1);
        expect(result.layerUpdates[0].glyphName).toBe('a');
        expect(result.layerUpdates[0].layerId).toBe('M1');
        expect(result.layerUpdates[0].layerData).toMatchObject({
            width: 510,
            normalized: true
        });
    });

    test('PM-258: runStationReinterpolateWorkerBatch applies worker packet and calls afterApply', async () => {
        const afterApply = jest.fn(async () => {});
        const bridge = {
            assertLocalWriteAllowed: jest.fn(),
            applyLocalGeneratedYjsUpdate: jest.fn()
        };
        window.fontManager = {
            buildWorkerReinterpolateStationDrawingsBatch: jest.fn(async () => ({
                update: new Uint8Array([1, 2, 3]),
                metadata: {
                    layerOperations: [
                        {
                            glyphName: 'a',
                            layerId: 'M1',
                            action: 'set',
                            value: { id: 'M1', width: 500, shapes: [] }
                        }
                    ]
                }
            }))
        };
        window.fontCompilation = {
            hasWorkerCacheDocument: () => true
        };

        const ran = await runStationReinterpolateWorkerBatch('M1', {
            bridge,
            isStaleContext: () => false,
            afterApply
        });

        expect(ran).toBe(true);
        expect(bridge.applyLocalGeneratedYjsUpdate).toHaveBeenCalledTimes(1);
        expect(afterApply).toHaveBeenCalledTimes(1);

        // Stale context after await aborts before applying
        bridge.applyLocalGeneratedYjsUpdate.mockClear();
        afterApply.mockClear();
        const staleRan = await runStationReinterpolateWorkerBatch('M1', {
            bridge,
            isStaleContext: () => true,
            afterApply
        });
        expect(staleRan).toBe(false);
        expect(bridge.applyLocalGeneratedYjsUpdate).not.toHaveBeenCalled();
        expect(afterApply).not.toHaveBeenCalled();
    });
});
