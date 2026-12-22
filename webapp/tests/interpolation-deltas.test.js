const {
    computeGlyphInterpolationDeltas,
    normalizeDesignspaceLocation
} = require('../js/glyph-canvas/interpolation-deltas');

describe('interpolation delta trails', () => {
    const multiAxes = [
        {
            tag: 'wght',
            name: { en: 'Weight' },
            min: 400,
            default: 400,
            max: 900
        },
        {
            tag: 'wdth',
            name: { en: 'Width' },
            min: 100,
            default: 100,
            max: 150
        },
        { tag: 'slnt', name: { en: 'Slant' }, min: -14, default: 0, max: 0 }
    ];

    const multiStations = [
        { id: 'reg', location: { wght: 400, wdth: 100, slnt: 0 } },
        { id: 'bold', location: { wght: 900, wdth: 100, slnt: 0 } },
        { id: 'ext', location: { wght: 400, wdth: 150, slnt: 0 } },
        { id: 'slant', location: { wght: 400, wdth: 100, slnt: -14 } },
        { id: 'bold-ext', location: { wght: 900, wdth: 150, slnt: 0 } }
    ];

    function makeDrawing(id, stationId, { width, nodes, anchors, components }) {
        const shapes = [];
        if (nodes) {
            shapes.push({
                closed: true,
                nodes
            });
        }
        if (components) {
            for (const comp of components) {
                shapes.push({
                    reference: comp.reference,
                    transform: [1, 0, 0, 1, comp.tx, comp.ty]
                });
            }
        }
        return {
            id,
            station: { type: 'DefaultForMaster', master: stationId },
            width,
            shapes,
            anchors: anchors || []
        };
    }

    test('returns null at the default location', () => {
        const drawings = [
            makeDrawing('d-reg', 'reg', {
                width: 500,
                nodes: [
                    { x: 100, y: 0, nodetype: 'Line' },
                    { x: 200, y: 500, nodetype: 'OffCurve' }
                ]
            }),
            makeDrawing('d-bold', 'bold', {
                width: 600,
                nodes: [
                    { x: 140, y: -10, nodetype: 'Line' },
                    { x: 260, y: 520, nodetype: 'OffCurve' }
                ]
            })
        ];

        const result = computeGlyphInterpolationDeltas({
            axes: multiAxes,
            stations: multiStations,
            drawings,
            currentNormalizedLocation: { wght: 0, wdth: 0, slnt: 0 }
        });

        expect(result).toBeNull();
    });

    test('emits individual tip-to-tail region vectors for nodes, anchors, component refs, and width', () => {
        const drawings = [
            makeDrawing('d-reg', 'reg', {
                width: 500,
                nodes: [
                    { x: 100, y: 100, nodetype: 'Curve' },
                    { x: 150, y: 200, nodetype: 'OffCurve' }
                ],
                anchors: [{ name: 'top', x: 250, y: 500 }],
                components: [{ reference: 'acutecomb', tx: 220, ty: 540 }]
            }),
            // +wght: node0 (+40, -10), node1 (+50, +20), anchor (+30, +20), comp (+20, +30), width (+60)
            makeDrawing('d-bold', 'bold', {
                width: 560,
                nodes: [
                    { x: 140, y: 90, nodetype: 'Curve' },
                    { x: 200, y: 220, nodetype: 'OffCurve' }
                ],
                anchors: [{ name: 'top', x: 280, y: 520 }],
                components: [{ reference: 'acutecomb', tx: 240, ty: 570 }]
            }),
            // +wdth: node0 (+100, 0), node1 (+120, 0), anchor (+80, 0), comp (+90, 0), width (+200)
            makeDrawing('d-ext', 'ext', {
                width: 700,
                nodes: [
                    { x: 200, y: 100, nodetype: 'Curve' },
                    { x: 270, y: 200, nodetype: 'OffCurve' }
                ],
                anchors: [{ name: 'top', x: 330, y: 500 }],
                components: [{ reference: 'acutecomb', tx: 310, ty: 540 }]
            }),
            // -slnt: node0 (+20, 0), node1 (+40, 0), anchor (+100, 0), comp (+110, 0), width (0)
            makeDrawing('d-slant', 'slant', {
                width: 500,
                nodes: [
                    { x: 120, y: 100, nodetype: 'Curve' },
                    { x: 190, y: 200, nodetype: 'OffCurve' }
                ],
                anchors: [{ name: 'top', x: 350, y: 500 }],
                components: [{ reference: 'acutecomb', tx: 330, ty: 540 }]
            }),
            // 2D corner (wght=1, wdth=1): extra (-16, +8) on node0, (-20) on width
            makeDrawing('d-bold-ext', 'bold-ext', {
                width: 740,
                nodes: [
                    { x: 224, y: 98, nodetype: 'Curve' },
                    { x: 320, y: 220, nodetype: 'OffCurve' }
                ],
                anchors: [{ name: 'top', x: 360, y: 520 }],
                components: [{ reference: 'acutecomb', tx: 330, ty: 570 }]
            })
        ];

        // Evaluate at wght=0.5, wdth=0.5, slnt=-0.5 -> corner scalar = 0.25
        const result = computeGlyphInterpolationDeltas({
            axes: multiAxes,
            stations: multiStations,
            drawings,
            currentNormalizedLocation: { wght: 0.5, wdth: 0.5, slnt: -0.5 }
        });

        expect(result).not.toBeNull();
        expect(result.nodes).toHaveLength(2);

        // Node 0: on-curve, 4 individual vectors (wght, wdth, slnt, wght*wdth)
        const n0 = result.nodes[0];
        expect(n0.isOffCurve).toBe(false);
        expect(n0.originX).toBe(100);
        expect(n0.originY).toBe(100);
        expect(n0.segments).toHaveLength(4);
        expect(n0.segments[0]).toEqual({ dx: 20, dy: -5 }); // 0.5 * (40, -10)
        expect(n0.segments[1]).toEqual({ dx: 50, dy: 0 }); // 0.5 * (100, 0)
        expect(n0.segments[2]).toEqual({ dx: 10, dy: 0 }); // 0.5 * (20, 0)
        expect(n0.segments[3]).toEqual({ dx: -4, dy: 2 }); // 0.25 * (-16, +8)

        // Node 1: off-curve, 3 non-zero vectors (corner delta is 0, omitted)
        const n1 = result.nodes[1];
        expect(n1.isOffCurve).toBe(true);
        expect(n1.originX).toBe(150);
        expect(n1.originY).toBe(200);
        expect(n1.segments).toEqual([
            { dx: 25, dy: 10 },
            { dx: 60, dy: 0 },
            { dx: 20, dy: 0 }
        ]);

        // Anchor 'top'
        expect(result.anchors).toHaveLength(1);
        expect(result.anchors[0].name).toBe('top');
        expect(result.anchors[0].originX).toBe(250);
        expect(result.anchors[0].originY).toBe(500);
        expect(result.anchors[0].segments).toEqual([
            { dx: 15, dy: 10 },
            { dx: 40, dy: 0 },
            { dx: 50, dy: 0 }
        ]);

        // Component reference point
        expect(result.components).toHaveLength(1);
        expect(result.components[0].reference).toBe('acutecomb');
        expect(result.components[0].originX).toBe(220);
        expect(result.components[0].originY).toBe(540);
        expect(result.components[0].segments).toEqual([
            { dx: 10, dy: 15 },
            { dx: 45, dy: 0 },
            { dx: 55, dy: 0 }
        ]);

        // Advance width: wght (+30), wdth (+100), slnt omitted (0), corner (-5)
        expect(result.width).not.toBeNull();
        expect(result.width.originX).toBe(500);
        expect(result.width.segments).toEqual([
            { dx: 30, dy: 0 },
            { dx: 100, dy: 0 },
            { dx: -5, dy: 0 }
        ]);
    });

    test('applies liveOverride for in-progress drags and ignores background drawings', () => {
        const axes = [
            {
                tag: 'wght',
                name: { en: 'Weight' },
                min: 400,
                default: 400,
                max: 900
            }
        ];
        const stations = [
            { id: 'reg', location: { wght: 400 } },
            { id: 'bold', location: { wght: 900 } }
        ];
        const drawings = [
            makeDrawing('d-reg', 'reg', {
                width: 500,
                nodes: [{ x: 10, y: 20, nodetype: 'Line' }]
            }),
            makeDrawing('d-bold', 'bold', {
                width: 600,
                nodes: [{ x: 50, y: 20, nodetype: 'Line' }]
            }),
            {
                id: 'd-bg',
                is_background: true,
                station: { type: 'DefaultForMaster', master: 'bold' },
                width: 999,
                shapes: [
                    {
                        closed: true,
                        nodes: [{ x: 999, y: 999, nodetype: 'Line' }]
                    }
                ]
            }
        ];

        const result = computeGlyphInterpolationDeltas({
            axes,
            stations,
            drawings,
            currentNormalizedLocation: { wght: 1 },
            liveOverride: {
                drawingId: 'd-bold',
                drawingData: {
                    id: 'd-bold',
                    width: 600,
                    shapes: [
                        {
                            closed: true,
                            nodes: [{ x: 85, y: 45, nodetype: 'Line' }]
                        }
                    ],
                    anchors: []
                },
                widthOverride: 640
            }
        });

        expect(result).not.toBeNull();
        expect(result.nodes[0].segments).toEqual([{ dx: 75, dy: 25 }]);
        expect(result.width.segments).toEqual([{ dx: 140, dy: 0 }]);
    });

    test('supports intermediate free drawings via VariationModel box splitting', () => {
        const axes = [
            {
                tag: 'wght',
                name: { en: 'Weight' },
                min: 400,
                default: 400,
                max: 900
            }
        ];
        const stations = [
            { id: 'reg', location: { wght: 400 } },
            { id: 'bold', location: { wght: 900 } }
        ];
        const drawings = [
            makeDrawing('d-reg', 'reg', {
                width: 500,
                nodes: [{ x: 0, y: 0, nodetype: 'Line' }]
            }),
            {
                id: 'd-mid',
                station: { type: 'FreeFloating' },
                location: { wght: 650 }, // normalized 0.5
                width: 580,
                shapes: [
                    { closed: true, nodes: [{ x: 80, y: 0, nodetype: 'Line' }] }
                ],
                anchors: []
            },
            makeDrawing('d-bold', 'bold', {
                width: 600,
                nodes: [{ x: 100, y: 0, nodetype: 'Line' }]
            })
        ];

        // OpenType VariationModel splits [0, 0.5, 1] (delta 80) and [0.5, 1, 1] (delta 100).
        // At wght=0.5 only the intermediate tent is active (delta 80).
        const atMid = computeGlyphInterpolationDeltas({
            axes,
            stations,
            drawings,
            currentNormalizedLocation: { wght: 0.5 }
        });
        expect(atMid).not.toBeNull();
        expect(atMid.nodes[0].segments).toEqual([{ dx: 80, dy: 0 }]);

        // At wght=0.75 both tents are active: 0.5 * 80 = 40 and 0.5 * 100 = 50 -> total 90.
        const atThreeQuarters = computeGlyphInterpolationDeltas({
            axes,
            stations,
            drawings,
            currentNormalizedLocation: { wght: 0.75 }
        });
        expect(atThreeQuarters).not.toBeNull();
        expect(atThreeQuarters.nodes[0].segments).toEqual([
            { dx: 40, dy: 0 },
            { dx: 50, dy: 0 }
        ]);
    });

    test('supports babelfont-model wrapped Shape objects (isPath/asPath and isComponent/asComponent)', () => {
        const axes = [
            {
                tag: 'wght',
                name: { en: 'Weight' },
                min: 400,
                default: 400,
                max: 900
            }
        ];
        const stations = [
            { id: 'reg', location: { wght: 400 } },
            { id: 'bold', location: { wght: 900 } }
        ];
        const wrapPath = (nodes) => ({
            isPath: () => true,
            asPath: () => ({ nodes }),
            isComponent: () => false,
            asComponent: () => {
                throw new Error('not component');
            }
        });
        const wrapComp = (reference, tx, ty) => ({
            isPath: () => false,
            asPath: () => {
                throw new Error('not path');
            },
            isComponent: () => true,
            asComponent: () => ({ reference, transform: [1, 0, 0, 1, tx, ty] })
        });
        const drawings = [
            {
                id: 'd-reg',
                station: { type: 'DefaultForMaster', master: 'reg' },
                width: 500,
                shapes: [
                    wrapPath([{ x: 10, y: 20, nodetype: 'Line' }]),
                    wrapComp('acutecomb', 100, 500)
                ],
                anchors: [{ name: 'top', x: 200, y: 550 }]
            },
            {
                id: 'd-bold',
                station: { type: 'DefaultForMaster', master: 'bold' },
                width: 580,
                shapes: [
                    wrapPath([{ x: 50, y: 30, nodetype: 'Line' }]),
                    wrapComp('acutecomb', 140, 530)
                ],
                anchors: [{ name: 'top', x: 240, y: 580 }]
            }
        ];

        const result = computeGlyphInterpolationDeltas({
            axes,
            stations,
            drawings,
            currentNormalizedLocation: { wght: 1 }
        });

        expect(result).not.toBeNull();
        expect(result.nodes[0].segments).toEqual([{ dx: 40, dy: 10 }]);
        expect(result.components[0].segments).toEqual([{ dx: 40, dy: 30 }]);
        expect(result.anchors[0].segments).toEqual([{ dx: 40, dy: 30 }]);
        expect(result.width.segments).toEqual([{ dx: 80, dy: 0 }]);
    });

    test('normalizes designspace station locations through axis.map (avar)', () => {
        const axes = [
            {
                tag: 'wght',
                name: { en: 'Weight' },
                min: 200,
                default: 400,
                max: 800,
                map: [
                    [200, 30],
                    [400, 75],
                    [800, 135]
                ]
            }
        ];
        expect(normalizeDesignspaceLocation({ wght: 30 }, axes)).toEqual({
            wght: -1
        });
        expect(normalizeDesignspaceLocation({ wght: 75 }, axes)).toEqual({
            wght: 0
        });
        expect(normalizeDesignspaceLocation({ wght: 135 }, axes)).toEqual({
            wght: 1
        });

        const stations = [
            { id: 'light', location: { wght: 30 } },
            { id: 'reg', location: { wght: 75 } },
            { id: 'bold', location: { wght: 135 } }
        ];
        const drawings = [
            makeDrawing('d-light', 'light', {
                width: 544,
                components: [{ reference: 'dieresiscomb', tx: 127, ty: 0 }]
            }),
            makeDrawing('d-reg', 'reg', {
                width: 556,
                components: [{ reference: 'dieresiscomb', tx: 105, ty: 0 }]
            }),
            makeDrawing('d-bold', 'bold', {
                width: 588,
                components: [{ reference: 'dieresiscomb', tx: 80, ty: 0 }]
            })
        ];

        const result = computeGlyphInterpolationDeltas({
            axes,
            stations,
            drawings,
            currentNormalizedLocation: normalizeDesignspaceLocation(
                { wght: 135 },
                axes
            )
        });
        expect(result).not.toBeNull();
        expect(result.components[0].originX).toBe(105);
        expect(result.components[0].segments).toEqual([{ dx: -25, dy: 0 }]);
        expect(result.width.originX).toBe(556);
        expect(result.width.segments).toEqual([{ dx: 32, dy: 0 }]);
    });
});

describe('interpolation deltas setting and View menu', () => {
    beforeEach(() => {
        localStorage.clear();
        document.body.innerHTML = '';
        delete window.windowRole;
        delete window.__windowUiRuntime;
        delete window.glyphCanvas;
        jest.resetModules();
    });

    test('defaults to off and persists in windowUi localStorage', () => {
        const ui = require('../js/window-ui-state');
        expect(ui.isInterpolationDeltasVisible()).toBe(false);
        expect(localStorage.getItem('windowUi.main')).not.toContain('deltas=1');

        const events = [];
        const onChanged = (e) => events.push(e.detail.enabled);
        window.addEventListener('interpolationDeltasChanged', onChanged);

        expect(ui.toggleInterpolationDeltasVisible()).toBe(true);
        expect(ui.isInterpolationDeltasVisible()).toBe(true);
        expect(events).toEqual([true]);

        const encoded = ui.encodeWindowUi(ui.getWindowUiState());
        expect(encoded).toContain('deltas=1');

        // Re-parse from encoded string
        const decoded = ui.decodeWindowUi(encoded);
        expect(decoded.deltas).toBe(true);

        window.removeEventListener('interpolationDeltasChanged', onChanged);
    });

    test('renders Interpolation Deltas item in View menu with no shortcut', () => {
        const ui = require('../js/window-ui-state');
        const {
            createStackPreviewMenuHtml
        } = require('../js/editor-stack-preview-menu');

        window.glyphCanvas = {
            outlineEditor: {
                active: true,
                guidelinesVisible: false,
                isPairedDrawingVisible: () => false
            }
        };

        const container = document.createElement('div');
        container.innerHTML = createStackPreviewMenuHtml();
        const item = container.querySelector(
            '[data-action="toggle-interpolation-deltas"]'
        );
        expect(item).not.toBeNull();
        expect(item.getAttribute('role')).toBe('menuitemcheckbox');
        expect(item.getAttribute('aria-checked')).toBe('false');
        expect(item.querySelector('.plugin-menu-shortcut')).toBeNull();
        expect(item.classList.contains('plugin-menu-item-disabled')).toBe(
            false
        );

        ui.toggleInterpolationDeltasVisible();
        container.innerHTML = createStackPreviewMenuHtml();
        const checkedItem = container.querySelector(
            '[data-action="toggle-interpolation-deltas"]'
        );
        expect(checkedItem.getAttribute('aria-checked')).toBe('true');

        // Disabled outside edit mode
        window.glyphCanvas.outlineEditor.active = false;
        container.innerHTML = createStackPreviewMenuHtml();
        const disabledItem = container.querySelector(
            '[data-action="toggle-interpolation-deltas"]'
        );
        expect(disabledItem.getAttribute('aria-disabled')).toBe('true');
        expect(
            disabledItem.classList.contains('plugin-menu-item-disabled')
        ).toBe(true);
    });
});
