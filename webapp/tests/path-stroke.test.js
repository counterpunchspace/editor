import {
    expandStrokedPathContours,
    readPathStrokeSettings
} from '../js/path-stroke';
import {
    GLYPHS_ATTR_KEY,
    collectPunchFillContours
} from '../js/punch-fill-contours';
import { Font } from '../js/babelfont-model';

function bboxOf(contours) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const c of contours) {
        for (const n of c.nodes) {
            if (n.nodetype === 'OffCurve') continue;
            x0 = Math.min(x0, n.x);
            y0 = Math.min(y0, n.y);
            x1 = Math.max(x1, n.x);
            y1 = Math.max(y1, n.y);
        }
    }
    return { x0, y0, x1, y1 };
}

describe('Glyphs 3 path stroking', () => {
    test('readPathStrokeSettings parses native Glyphs attr keys', () => {
        expect(readPathStrokeSettings(undefined)).toBeNull();
        expect(
            readPathStrokeSettings({ [GLYPHS_ATTR_KEY]: { strokeWidth: 0 } })
        ).toBeNull();

        const s = readPathStrokeSettings({
            [GLYPHS_ATTR_KEY]: {
                strokeWidth: 80,
                strokeHeight: 40,
                strokePos: 0.25,
                lineCapStart: 0,
                lineCapEnd: 1,
                lineJoin: 2
            }
        });
        expect(s).toEqual({
            strokeWidth: 80,
            strokeHeight: 40,
            strokePos: 0.25,
            lineCapStart: 0,
            lineCapEnd: 1,
            lineJoin: 2
        });
    });

    test('mixed start/end caps expand independently', () => {
        const nodes = [
            { x: 100, y: 100, nodetype: 'Line' },
            { x: 300, y: 100, nodetype: 'Line' }
        ];
        const out = expandStrokedPathContours(nodes, false, {
            [GLYPHS_ATTR_KEY]: {
                strokeWidth: 40,
                lineCapStart: 0,
                lineCapEnd: 1
            }
        });
        expect(out).toHaveLength(1);
        const b = bboxOf(out);
        expect(b.x0).toBeCloseTo(100, 0);
        expect(b.x1).toBeCloseTo(320, 0);
        expect(b.y0).toBeCloseTo(80, 0);
        expect(b.y1).toBeCloseTo(120, 0);
    });

    test('variable-font cubic curve topology is identical across Thin and Bold widths', () => {
        const nodes = [
            { x: 100, y: 100, nodetype: 'Line' },
            { x: 100, y: 400, nodetype: 'OffCurve' },
            { x: 400, y: 400, nodetype: 'OffCurve' },
            { x: 400, y: 100, nodetype: 'Curve' }
        ];
        const thin = expandStrokedPathContours(nodes, false, {
            [GLYPHS_ATTR_KEY]: {
                strokeWidth: 24,
                lineCapStart: 0,
                lineCapEnd: 1,
                lineJoin: 1
            }
        });
        const bold = expandStrokedPathContours(nodes, false, {
            [GLYPHS_ATTR_KEY]: {
                strokeWidth: 140,
                strokeHeight: 96,
                lineCapStart: 0,
                lineCapEnd: 1,
                lineJoin: 1
            }
        });
        expect(thin).toHaveLength(1);
        expect(bold).toHaveLength(1);
        expect(thin[0].nodes.map((n) => n.nodetype)).toEqual(
            bold[0].nodes.map((n) => n.nodetype)
        );
    });

    test('collectPunchFillContours expands open stroked paths for canvas and tile rendering', () => {
        const shapes = [
            {
                nodes: [
                    { x: 100, y: 100, nodetype: 'Line' },
                    { x: 300, y: 100, nodetype: 'Line' }
                ],
                closed: false,
                format_specific: {
                    [GLYPHS_ATTR_KEY]: {
                        strokeWidth: 60,
                        lineCapStart: 1,
                        lineCapEnd: 1
                    }
                }
            }
        ];
        const contours = collectPunchFillContours(
            shapes,
            [1, 0, 0, 1, 0, 0],
            '#000'
        );
        expect(contours).toHaveLength(1);
        expect(contours[0].nodes.length).toBeGreaterThan(4);
    });

    test('Path.stroke and Path.boolean use native attrs, string enums, and expand in place', () => {
        const font = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [{ id: 'm1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    exported: true,
                    layers: [
                        {
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 200, y: 0, nodetype: 'Line' }
                                    ],
                                    closed: false,
                                    format_specific: {
                                        [GLYPHS_ATTR_KEY]: { customFlag: 1 }
                                    }
                                }
                            ]
                        }
                    ]
                }
            ]
        });
        const drawing = font.glyphs[0].drawings[0];
        const path = drawing.shapes[0].asPath();

        // Stroke sub-object
        expect(path.stroke.enabled).toBe(false);
        expect(path.stroke.width).toBeNull();
        expect(path.stroke.height).toBeNull();
        expect(path.stroke.capStart).toBe('butt');
        expect(path.stroke.capEnd).toBe('butt');
        expect(path.stroke.join).toBe('miter');

        path.stroke.set({
            width: 72,
            height: 48,
            position: 0.5,
            capStart: 'butt',
            capEnd: 'round',
            join: 'bevel'
        });

        expect(path.stroke.enabled).toBe(true);
        expect(path.stroke.width).toBe(72);
        expect(path.stroke.height).toBe(48);
        expect(path.stroke.capStart).toBe('butt');
        expect(path.stroke.capEnd).toBe('round');
        expect(path.stroke.join).toBe('bevel');
        expect(path.format_specific[GLYPHS_ATTR_KEY].customFlag).toBe(1);
        expect(path.format_specific[GLYPHS_ATTR_KEY].strokeWidth).toBe(72);
        expect(path.format_specific[GLYPHS_ATTR_KEY].strokeHeight).toBe(48);
        expect(path.format_specific[GLYPHS_ATTR_KEY].lineCapEnd).toBe(1);
        expect(path.format_specific[GLYPHS_ATTR_KEY].lineJoin).toBe(2);

        // Clearing height resets elliptical nib back to uniform strokeWidth
        path.stroke.height = null;
        expect(path.stroke.height).toBeNull();
        expect(
            path.format_specific[GLYPHS_ATTR_KEY].strokeHeight
        ).toBeUndefined();

        // Boolean sub-object (FIP001)
        expect(path.boolean.isSubtraction).toBe(false);
        expect(path.boolean.operation).toBeNull();
        path.boolean.isSubtraction = true;
        expect(path.boolean.isSubtraction).toBe(true);
        expect(path.boolean.operation).toBe('subtraction');
        path.boolean.clear();
        expect(path.boolean.isSubtraction).toBe(false);
        expect(path.boolean.operation).toBeNull();
        path.boolean = 'subtraction';
        expect(path.boolean.isSubtraction).toBe(true);
        path.boolean = null;
        expect(path.boolean.isSubtraction).toBe(false);

        // Expand stroke in place
        const expanded = path.stroke.expand();
        expect(expanded.length).toBe(1);
        expect(drawing.paths.length).toBe(1);
        expect(drawing.paths[0].closed).toBe(true);
        expect(drawing.paths[0].stroke.enabled).toBe(false);
        expect(drawing.paths[0].nodes.length).toBeGreaterThan(4);

        // clear removes stroke keys while preserving unrelated attrs
        drawing.paths[0].stroke.width = 40;
        expect(drawing.paths[0].stroke.enabled).toBe(true);
        drawing.paths[0].stroke.clear();
        expect(drawing.paths[0].stroke.enabled).toBe(false);
    });

    test('Glyphs 4 Node.penPoints layer on top of Path.stroke with incoming-segment ownership', () => {
        const font = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [{ id: 'm1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    exported: true,
                    layers: [
                        {
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 100, nodetype: 'Line' },
                                        { x: 400, y: 100, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ]
                        }
                    ]
                }
            ]
        });
        const path = font.glyphs[0].drawings[0].shapes[0].asPath();
        const n1 = path.nodes[1];

        expect(n1.penPoint).toBeNull();
        expect(n1.penPoints).toEqual([]);

        // Glyphs 4: pen points require base path.stroke (Kontur) and live on the segment's end node
        const ppStart = n1.addPenPoint({
            t: 0,
            width: 80,
            height: 20,
            angle: 30
        });
        const ppEnd = n1.addPenPoint({
            t: 1,
            width: 80,
            height: 20,
            angle: 30,
            progIn: 0.5,
            progOut: 1.5
        });
        expect(n1.penPoint).not.toBeNull();
        expect(ppStart.width).toBe(80);
        expect(ppStart.height).toBe(20);
        expect(ppStart.angle).toBe(30);
        expect(ppEnd.width).toBe(80);
        expect(ppEnd.progIn).toBeCloseTo(0.5, 4);
        expect(ppEnd.progOut).toBeCloseTo(1.5, 4);

        const readNodes = () =>
            path.nodes.map((n) => ({
                x: n.x,
                y: n.y,
                nodetype: n.nodetype,
                format_specific: n.format_specific
            }));

        // Without path.stroke.width > 0, expansion returns null (matches Glyphs 4 Kontur=0)
        expect(
            expandStrokedPathContours(readNodes(), false, path.format_specific)
        ).toBeNull();

        // Enable base path.stroke alongside penPoints (no mutual exclusion!)
        path.stroke.width = 40;
        expect(path.stroke.enabled).toBe(true);

        const out = expandStrokedPathContours(
            readNodes(),
            false,
            path.format_specific
        );
        expect(out).toHaveLength(1);
        const b = bboxOf(out);
        expect(b.x0).toBeCloseTo(80, 0);
        expect(b.x1).toBeCloseTo(420, 0);
        expect(b.y0).toBeCloseTo(65.36, 0);
        expect(b.y1).toBeCloseTo(134.64, 0);

        // Mid-segment swell and removal
        const mid = n1.addPenPoint({ t: 0.5, width: 140 });
        expect(n1.penPoints).toHaveLength(3);
        expect(mid.t).toBeCloseTo(0.5, 4);
        mid.remove();
        expect(n1.penPoints).toHaveLength(2);
        n1.clearPenPoints();
        expect(n1.penPoints).toHaveLength(0);
    });

    test('CT-55: node.addPenPoint records an op in PatchSyncEngine and cloneNodeData deep-clones format_specific', () => {
        const { PatchSyncEngine } = require('../js/patch-sync-engine');
        const { topologyEqualsForNodes } = require('../js/change-bridge-ydoc');
        const { cloneNodeData } = require('../js/glyph-path-geometry');

        const baseNode = {
            id: 'n1',
            x: 100,
            y: 100,
            nodetype: 'Line',
            format_specific: { 'com.schriftgestalt.Glyphs.userData': { a: 1 } }
        };
        const cloned = cloneNodeData(baseNode);
        cloned.format_specific['com.schriftgestalt.Glyphs.userData'].a = 99;
        expect(
            baseNode.format_specific['com.schriftgestalt.Glyphs.userData'].a
        ).toBe(1);
        expect(
            topologyEqualsForNodes(
                [{ id: 'n1', x: 0, y: 0, nodetype: 'Line' }],
                [
                    {
                        id: 'n1',
                        x: 0,
                        y: 0,
                        nodetype: 'Line',
                        format_specific: {}
                    }
                ]
            )
        ).toBe(true);
        expect(topologyEqualsForNodes([baseNode], [cloned])).toBe(false);

        const fontJson = {
            upm: 1000,
            version: [1, 0],
            names: { familyName: 'PenSync' },
            axes: [],
            masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    codepoints: [65],
                    exported: true,
                    layers: [
                        {
                            id: 'm1',
                            width: 600,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    id: 's1',
                                    closed: false,
                                    nodes: [
                                        {
                                            id: 'n1',
                                            x: 100,
                                            y: 100,
                                            nodetype: 'Move'
                                        },
                                        {
                                            id: 'n2',
                                            x: 400,
                                            y: 100,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ],
                            anchors: []
                        }
                    ]
                }
            ]
        };
        const prevBridge = window.changeBridge;
        const prevEngine = window.patchSyncEngine;
        const engine = new PatchSyncEngine('ct55-penpoints');
        engine.initFromJson(fontJson);
        window.changeBridge = engine;
        window.patchSyncEngine = engine;
        try {
            const font = Font.fromData(engine.getDocView());
            const n1 = font.glyphs[0].drawings[0].shapes[0].asPath().nodes[0];
            const logBefore = engine.getChangeLog().length;
            n1.addPenPoint({ t: 0, width: 80, height: 20, angle: 30 });
            expect(engine.getChangeLog().length).toBeGreaterThan(logBefore);
        } finally {
            window.changeBridge = prevBridge;
            window.patchSyncEngine = prevEngine;
        }
    });

    test('CT-59: Component.getTransformedPaths() and decompose() preserve stroke and pen-point format_specific', () => {
        const font = Font.fromData({
            upm: 1000,
            masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
            glyphs: [
                {
                    name: 'base',
                    layers: [
                        {
                            id: 'm1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    id: 'p1',
                                    closed: false,
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.userData': {
                                            strokeWidth: 40
                                        }
                                    },
                                    nodes: [
                                        {
                                            id: 'n1',
                                            x: 100,
                                            y: 100,
                                            nodetype: 'Move',
                                            format_specific: {
                                                'com.schriftgestalt.Glyphs.userData':
                                                    {
                                                        penPoints: [
                                                            { t: 0, width: 80 }
                                                        ]
                                                    }
                                            }
                                        },
                                        {
                                            id: 'n2',
                                            x: 300,
                                            y: 100,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                {
                    name: 'comp',
                    layers: [
                        {
                            id: 'm1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: [
                                {
                                    id: 'c1',
                                    reference: 'base',
                                    transform: { translation: [50, 0] }
                                }
                            ]
                        }
                    ]
                }
            ]
        });

        const compDrawing = font.findGlyph('comp').drawings[0];
        const comp = compDrawing.shapes[0].asComponent();
        const transformed = comp.getTransformedPaths();
        expect(transformed).toHaveLength(1);
        expect(
            transformed[0].format_specific?.[
                'com.schriftgestalt.Glyphs.userData'
            ]?.strokeWidth
        ).toBe(40);
        expect(
            transformed[0].nodes[0].format_specific?.[
                'com.schriftgestalt.Glyphs.userData'
            ]?.penPoints
        ).toEqual([{ t: 0, width: 80 }]);

        const decomposedCount = comp.decompose();
        expect(decomposedCount).toBe(1);
        const decomposedPath = compDrawing.shapes[0].asPath();
        expect(
            decomposedPath.format_specific?.[
                'com.schriftgestalt.Glyphs.userData'
            ]?.strokeWidth
        ).toBe(40);
        expect(
            decomposedPath.nodes[0].format_specific?.[
                'com.schriftgestalt.Glyphs.userData'
            ]?.penPoints
        ).toEqual([{ t: 0, width: 80 }]);
    });
});
