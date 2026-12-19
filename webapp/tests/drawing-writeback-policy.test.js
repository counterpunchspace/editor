import { resolveWorkingDrawingWritePolicy } from '../js/glyph-canvas/drawing-writeback-policy';
import { OutlineEditor } from '../js/glyph-canvas/outline-editor';
import { Font } from '../js/babelfont-model';

describe('PM-275: resolveWorkingDrawingWritePolicy truth table', () => {
    const baseInput = {
        dragType: null,
        isPenDragOrCommit: false,
        isDraggingPoint: false,
        isDraggingComponent: false,
        selectedPointCount: 0,
        selectedComponentCount: 0,
        selectedAnchorCount: 0,
        selectedSidebearingSide: null,
        authoritativeOptionalFields: undefined,
        pendingRemoteRefreshAfterDrag: false
    };

    test('point-only drag preserves remote width, anchors, guides, format_specific', () => {
        const policy = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: 'point',
            isDraggingPoint: true,
            selectedPointCount: 2,
            pendingRemoteRefreshAfterDrag: true
        });
        expect(policy.effectiveDragType).toBe('point');
        expect(policy.writeMetrics).toBe(false);
        expect(policy.writeShapes).toBe(true);
        expect(policy.writeAnchors).toBe(false);
        expect(policy.writeGuides).toBe(false);
        expect(policy.writeFormatSpecific).toBe(false);
        expect(policy.reconcileFromStored).toEqual({
            width: true,
            shapes: false,
            anchors: true,
            guides: true,
            metadata: true,
            formatSpecific: true
        });
    });

    test('point-only keyboard nudge (PM-268/b/c/d + FH-217d/218) reconciles width, anchors & guides without clobbering', () => {
        const policy = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: null,
            selectedPointCount: 1
        });
        expect(policy.writeMetrics).toBe(false);
        expect(policy.writeShapes).toBe(true);
        expect(policy.writeAnchors).toBe(false);
        expect(policy.writeGuides).toBe(false);
        expect(policy.reconcileFromStored.anchors).toBe(true);
        expect(policy.reconcileFromStored.guides).toBe(true);
        expect(policy.reconcileFromStored.width).toBe(true);
        expect(policy.reconcileFromStored.shapes).toBe(false);
    });

    test('keyboard sidebearing nudge (dragType: null, selectedSidebearingSide set) writes metrics', () => {
        const policy = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: null,
            selectedSidebearingSide: 'right'
        });
        expect(policy.writeMetrics).toBe(true);
        expect(policy.reconcileFromStored.width).toBe(false);
    });

    test('anchor-only drag reconciles remote shapes & width, writes anchors', () => {
        const policy = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: 'anchor',
            selectedAnchorCount: 1,
            pendingRemoteRefreshAfterDrag: true
        });
        expect(policy.writeAnchors).toBe(true);
        expect(policy.writeGuides).toBe(false);
        expect(policy.reconcileFromStored.shapes).toBe(true);
        expect(policy.reconcileFromStored.anchors).toBe(false);
        expect(policy.reconcileFromStored.width).toBe(true);
        expect(policy.reconcileFromStored.guides).toBe(true);
    });

    test('mixed point + anchor drag (PM-411) writes both shapes and anchors', () => {
        const policy = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: 'point',
            isDraggingPoint: true,
            selectedPointCount: 1,
            selectedAnchorCount: 1,
            pendingRemoteRefreshAfterDrag: true
        });
        expect(policy.writeAnchors).toBe(true);
        expect(policy.writeShapes).toBe(true);
        expect(policy.reconcileFromStored.anchors).toBe(false);
        expect(policy.reconcileFromStored.shapes).toBe(false);
        expect(policy.reconcileFromStored.guides).toBe(true);
    });

    test('LSB vs RSB sidebearing drag (PM-402 / PM-416)', () => {
        const lsb = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: 'sidebearing',
            selectedSidebearingSide: 'left',
            pendingRemoteRefreshAfterDrag: true
        });
        expect(lsb.writeMetrics).toBe(true);
        expect(lsb.writeAnchors).toBe(true);
        expect(lsb.reconcileFromStored.width).toBe(false);
        expect(lsb.reconcileFromStored.shapes).toBe(false);
        expect(lsb.reconcileFromStored.anchors).toBe(false);
        expect(lsb.reconcileFromStored.guides).toBe(true);
        expect(lsb.reconcileFromStored.formatSpecific).toBe(false);

        const rsb = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: 'sidebearing',
            selectedSidebearingSide: 'right',
            pendingRemoteRefreshAfterDrag: true
        });
        expect(rsb.writeMetrics).toBe(true);
        expect(rsb.writeAnchors).toBe(true);
        expect(rsb.reconcileFromStored.width).toBe(false);
        expect(rsb.reconcileFromStored.shapes).toBe(true);
        expect(rsb.reconcileFromStored.anchors).toBe(true);
        expect(rsb.reconcileFromStored.guides).toBe(true);
        expect(rsb.reconcileFromStored.formatSpecific).toBe(false);
    });

    test('guide drag (PM-396) writes guides and reconciles shapes/anchors/width', () => {
        const policy = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: 'guide',
            pendingRemoteRefreshAfterDrag: true
        });
        expect(policy.writeGuides).toBe(true);
        expect(policy.writeAnchors).toBe(true);
        expect(policy.reconcileFromStored.guides).toBe(false);
        expect(policy.reconcileFromStored.shapes).toBe(true);
        expect(policy.reconcileFromStored.anchors).toBe(true);
        expect(policy.reconcileFromStored.width).toBe(true);
    });

    test('explicit authoritativeOptionalFields overrides anchors & guides writeback', () => {
        const policy = resolveWorkingDrawingWritePolicy({
            ...baseInput,
            dragType: null,
            authoritativeOptionalFields: [
                'anchors',
                'guides',
                'format_specific'
            ]
        });
        expect(policy.writeAnchors).toBe(true);
        expect(policy.writeGuides).toBe(true);
        expect(policy.writeFormatSpecific).toBe(true);
        expect(policy.reconcileFromStored.anchors).toBe(false);
        expect(policy.reconcileFromStored.guides).toBe(false);
    });

    test('integration: syncWorkingDrawingDataToModel preserves model anchors & guides on point-only keyboard nudge', () => {
        const font = new Font({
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
                            width: 561,
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 200, y: 0, nodetype: 'Line' },
                                        { x: 200, y: 500, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [{ name: 'top', x: 180, y: 550 }],
                            guides: [
                                {
                                    name: 'pm275-guide',
                                    pos: { x: 40, y: 0, angle: 90 }
                                }
                            ]
                        }
                    ],
                    exported: true
                }
            ]
        });
        const drawingModel = font.findGlyph('a').findDrawingById('M1');
        const editor = Object.create(OutlineEditor.prototype);
        editor._dragType = null;
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedComponents = [];
        editor.selectedAnchors = [];
        editor.selectedSidebearingHandle = null;
        editor.pendingRemoteRefreshAfterDrag = false;

        // Stale working copy missing the direct-model width/anchor/guide update
        // (reproduces Cycle 34 Seed 34002 FH-217d + FH-218: Set sidebearing
        // wrote width=561, then point-only ArrowRight flushed with stale width=546).
        const workingCopy = {
            width: 546,
            shapes: [
                {
                    nodes: [
                        { x: 10, y: 0, nodetype: 'Line' },
                        { x: 200, y: 0, nodetype: 'Line' },
                        { x: 200, y: 500, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [{ name: 'top', x: 100, y: 500 }],
            guides: []
        };

        editor.syncWorkingDrawingDataToModel(workingCopy, drawingModel, {
            invalidateShapeCache: true
        });

        expect(drawingModel.toJSON().shapes[0].nodes[0].x).toBe(10);
        expect(drawingModel.toJSON().width).toBe(561);
        expect(workingCopy.width).toBe(561);
        expect(drawingModel.toJSON().anchors).toEqual([
            { name: 'top', x: 180, y: 550 }
        ]);
        expect(drawingModel.toJSON().guides).toEqual([
            { name: 'pm275-guide', pos: { x: 40, y: 0, angle: 90 } }
        ]);
        expect(workingCopy.anchors).toEqual([{ name: 'top', x: 180, y: 550 }]);
        expect(workingCopy.guides).toEqual([
            { name: 'pm275-guide', pos: { x: 40, y: 0, angle: 90 } }
        ]);
    });
});
