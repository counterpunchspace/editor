/**
 * CT-89: when the canvas copy counts as in step with the model, and what the
 * selection and a drag under way do when a collaborator’s edit arrives.
 */
const { fontInterpolation } = require('../js/font-interpolation');
const { createLinkedPreviewHost } = require('../js/change-bridge-init');
const { LinkedLivePreviewReceiver } = require('../js/linked-live-preview');
const {
    box,
    clone,
    glyph,
    openCanvasWithPeer,
    transform
} = require('./helpers/canvas-with-peer');

const glyphs = () => [
    glyph('n', 110, {
        shapes: [box(100, 0, 400, 500), box(150, 600, 250, 700)],
        anchors: [
            { name: 'top', x: 250, y: 500 },
            { name: 'bottom', x: 250, y: 0 }
        ],
        guides: [{ pos: { x: 0, y: 300, angle: 0 }, name: 'mine' }]
    }),
    glyph('q', 113, {
        width: 660,
        shapes: [
            { reference: 'n', transform: transform() },
            { reference: 'dot', transform: transform(500, 0) },
            { reference: 'n', transform: transform(0, 90) }
        ]
    }),
    glyph('dot', 46, { width: 100, shapes: [box(20, 0, 80, 60)] })
];

const withBackground = () => {
    const [n] = glyphs();
    n.layers[0].background_layer_id = 'B1';
    n.layers.push({
        id: 'B1',
        width: 500,
        master: { type: 'AssociatedWithMaster', master: 'M1' },
        is_background: true,
        shapes: [box(0, 0, 50, 50), box(60, 0, 110, 50)],
        anchors: [],
        guides: []
    });
    return [n];
};

let c;
const open = (font, name, drawingId) => {
    c?.close();
    c = openCanvasWithPeer(font);
    if (name) c.edit(name, drawingId);
};
const node = (drawing, shape, index) => {
    const { x, y } = drawing.shapes[shape].nodes[index];
    return [x + (drawing.offset || 0), y];
};
const at = (drawing, shape) => drawing.shapes[shape].transform.translation;
const settle = () => c.editor.flushPendingKeyboardPreviewCommit();
const expectEqualRooms = (name, drawingId) =>
    expect(c.theirs(name, drawingId)).toEqual(c.mine(name, drawingId));
const hoverPoint = (contourIndex, nodeIndex) => () => {
    c.editor.hoveredPointIndex = { contourIndex, nodeIndex };
};

beforeEach(() => open(glyphs(), 'n'));
afterEach(() => {
    c.close();
    c = null;
});

describe('after the queued refresh', () => {
    beforeEach(() => c.letRefreshRun());

    test('the selected point is still the same point', async () => {
        c.editor.selectedPoints = [{ contourIndex: 1, nodeIndex: 0 }];
        c.collaborator('n', (d) => {
            d.shapes.splice(0, 1);
        });
        await c.refreshed();
        expect(c.editor.getCurrentDrawingDataFromStack().shapes).toHaveLength(
            1
        );
        expect(c.editor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 0 }
        ]);
        await c.press('ArrowRight');
        await settle();
        expect(node(c.mine('n'), 0, 0)).toEqual([151, 600]);
        expectEqualRooms('n');
    });

    test('Delete removes nothing when the selected contour is gone', async () => {
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        c.collaborator('n', (d) => {
            d.shapes.splice(0, 1);
        });
        await c.refreshed();
        await c.press('Delete');
        await settle();
        expect(c.editor.selectedPoints).toEqual([]);
        expect(c.mine('n').shapes[0].nodes).toHaveLength(4);
        expectEqualRooms('n');
    });
});

describe('a fetch under way', () => {
    test('does not bring an old copy back', async () => {
        c.edit('q');
        let answer;
        jest.spyOn(fontInterpolation, 'interpolateGlyph').mockReturnValue(
            new Promise((resolve) => {
                answer = resolve;
            })
        );
        const fetching = c.editor.fetchDrawingData(true);
        c.collaborator('q', (d) => {
            d.shapes[1].transform.translation = [500, 50];
        });
        answer({
            ...c.editor.getCurrentDrawingDataFromStack(),
            isInterpolated: true
        });
        await fetching;
        c.editor.selectedComponents = [0];
        await c.press('ArrowRight');
        await settle();
        expect(at(c.mine('q'), 1)).toEqual([500, 50]);
        expect(at(c.mine('q'), 0)).toEqual([1, 0]);
        expectEqualRooms('q');
    });
});

describe('station guides', () => {
    const guide = (y) => ({ x: 0, y, angle: 0 });
    const ys = () => c.stationGuides().map(({ pos }) => pos.y);
    const peerFont = () =>
        require('../js/babelfont-model').Font.fromData(c.peer.getDocView());
    const byThePeer = (change) => {
        const own = window.patchSyncEngine;
        window.patchSyncEngine = c.peer;
        window.changeBridge = c.peer;
        try {
            c.peer.beginTransaction('Collaborator', null, {
                compileChangeSource: 'keyboard-guide',
                compileEditType: 'guide'
            });
            change(peerFont().stations[0]);
            c.peer.endTransaction();
        } finally {
            window.patchSyncEngine = own;
            window.changeBridge = own;
        }
    };
    beforeEach(() => {
        byThePeer((station) => {
            for (const y of [100, 200, 300]) station.addGuide(guide(y));
        });
        expect(ys()).toEqual([100, 200, 300]);
    });

    test('Delete removes the selected one after another is gone', async () => {
        c.editor.selectedGuideHandle = { scope: 'station', index: 1 };
        byThePeer((station) => station.removeGuide(0));
        await c.press('Delete');
        expect(ys()).toEqual([300]);
    });

    test('Delete removes nothing when the selected one is gone', async () => {
        c.editor.selectedGuideHandle = { scope: 'station', index: 1 };
        byThePeer((station) => station.removeGuide(1));
        await c.press('Delete');
        expect(ys()).toEqual([100, 300]);
    });

    test('a drag moves the one that was under the pointer', async () => {
        c.editor.hoveredGuideHandle = { scope: 'station', index: 1 };
        byThePeer((station) => station.removeGuide(0));
        await c.drag([0, 200], [0, 40], { hover: () => {} });
        expect(ys()).toEqual([240, 300]);
    });

    test('a drag stays on its guide when another goes away', async () => {
        await c.drag([0, 200], [0, 40], {
            hover: () => {
                c.editor.hoveredGuideHandle = { scope: 'station', index: 1 };
            },
            during: () => byThePeer((station) => station.removeGuide(0))
        });
        expect(ys()).toEqual([240, 300]);
        expect(c.stationGuides(c.peer).map(({ pos }) => pos.y)).toEqual([
            240, 300
        ]);
    });

    test.each([
        ['released', [100, 262, 300]],
        ['cancelled', [100, 222, 300]]
    ])(
        'a drag that is %s goes on from where the peer put the guide',
        async (end, result) => {
            await c.drag([0, 200], [0, 40], {
                hover: () => {
                    c.editor.hoveredGuideHandle = {
                        scope: 'station',
                        index: 1
                    };
                },
                beforeRelease: () =>
                    byThePeer((station) => {
                        station.guides[1].pos.y = 222;
                    }),
                release: end === 'released'
            });
            c.editor.cancelActivePointerDrag();
            expect(
                window.currentFontModel.stations[0].guides.map(
                    ({ pos }) => pos.y
                )
            ).toEqual(result);
            expect(ys()).toEqual(result);
        }
    );

    test('a cancelled drag finds its guide after another is gone', async () => {
        await c.drag([0, 200], [0, 40], {
            hover: () => {
                c.editor.hoveredGuideHandle = { scope: 'station', index: 1 };
            },
            beforeRelease: () => byThePeer((station) => station.removeGuide(0)),
            release: false
        });
        c.editor.cancelActivePointerDrag();
        expect(
            window.currentFontModel.stations[0].guides.map(({ pos }) => pos.y)
        ).toEqual([200, 300]);
    });

    test('a cancelled drag leaves them where they were', async () => {
        await c.drag([0, 200], [0, 40], {
            hover: () => {
                c.editor.hoveredGuideHandle = { scope: 'station', index: 1 };
            },
            release: false
        });
        c.editor.cancelActivePointerDrag();
        expect(
            window.currentFontModel.stations[0].guides.map(({ pos }) => pos.y)
        ).toEqual([100, 200, 300]);
        expect(ys()).toEqual([100, 200, 300]);
    });
});

describe('a remote edit during a drag', () => {
    const dragFirstPoint = (during, options = {}) =>
        c.drag([100, 0], [-30, 0], {
            hover: hoverPoint(0, 0),
            during,
            ...options
        });

    test('of another point stays', async () => {
        await dragFirstPoint(() =>
            c.collaborator('n', (d) => {
                d.shapes[0].nodes[2].y = 555;
                d.shapes[1].nodes[2].y = 755;
            })
        );
        expect(node(c.mine('n'), 0, 0)).toEqual([70, 0]);
        expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
        expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
        expectEqualRooms('n');
    });

    test('that adds a contour stays', async () => {
        await dragFirstPoint(() =>
            c.collaborator('n', (d) => {
                d.shapes.push(box(600, 0, 700, 100));
            })
        );
        expect(node(c.mine('n'), 0, 0)).toEqual([70, 0]);
        expect(c.mine('n').shapes).toHaveLength(3);
        expectEqualRooms('n');
    });

    test('that removes the contour before it leaves the drag on its point', async () => {
        await c.drag([150, 600], [-30, 0], {
            hover: hoverPoint(1, 0),
            during: () =>
                c.collaborator('n', (d) => {
                    d.shapes.splice(0, 1);
                })
        });
        expect(c.mine('n').shapes).toHaveLength(1);
        expect(node(c.mine('n'), 0, 0)).toEqual([120, 600]);
        expectEqualRooms('n');
    });

    test('that removes the dragged contour wins', async () => {
        await dragFirstPoint(() =>
            c.collaborator('n', (d) => {
                d.shapes.splice(0, 1);
            })
        );
        expect(c.mine('n').shapes).toHaveLength(1);
        expect(node(c.mine('n'), 0, 0)).toEqual([150, 600]);
        expectEqualRooms('n');
    });

    test('of a component stays when another one is dragged', async () => {
        c.edit('q');
        await c.drag([250, 250], [0, 20], {
            hover: () => {
                c.editor.hoveredComponentIndex = 0;
            },
            during: () =>
                c.collaborator('q', (d) => {
                    d.shapes[1].transform.translation = [500, 50];
                })
        });
        expect(at(c.mine('q'), 0)).toEqual([0, 20]);
        expect(at(c.mine('q'), 1)).toEqual([500, 50]);
        expectEqualRooms('q');
    });

    test('stays when a guide is dragged, and so does the guide', async () => {
        await c.drag([0, 300], [0, 40], {
            hover: () => {
                c.editor.hoveredGuideHandle = { scope: 'drawing', index: 0 };
            },
            during: () =>
                c.collaborator('n', (d) => {
                    d.shapes[1].nodes[2].y = 755;
                })
        });
        expect(c.mine('n').guides[0].pos.y).toBe(340);
        expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
        expectEqualRooms('n');
    });

    test('that removes a guide before the dragged one', async () => {
        const [n] = glyphs();
        n.layers[0].guides.push(
            { pos: { x: 0, y: 400, angle: 0 }, name: 'second' },
            { pos: { x: 0, y: 500, angle: 0 }, name: 'third' }
        );
        open([n], 'n');
        await c.drag([0, 400], [0, 40], {
            hover: () => {
                c.editor.hoveredGuideHandle = { scope: 'drawing', index: 1 };
            },
            during: () =>
                c.collaborator('n', (d) => {
                    d.guides.splice(0, 1);
                })
        });
        expect(
            c.mine('n').guides.map(({ name, pos }) => [name, pos.y])
        ).toEqual([
            ['second', 440],
            ['third', 500]
        ]);
        expectEqualRooms('n');
    });

    test('stays when the drag is cancelled', async () => {
        await dragFirstPoint(
            () =>
                c.collaborator('n', (d) => {
                    d.shapes[1].nodes[2].y = 755;
                }),
            { release: false }
        );
        c.editor.cancelActivePointerDrag();
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 1 }];
        await c.press('ArrowRight');
        await settle();
        expect(node(c.mine('n'), 0, 0)).toEqual([100, 0]);
        expect(node(c.mine('n'), 0, 1)).toEqual([401, 0]);
        expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
        expectEqualRooms('n');
    });

    // An edit that commits what it has when a remote one comes in (CT-107).
    describe.each([
        ['what the drag wrote so far is recorded', true],
        ['nothing is recorded yet', false]
    ])('is no part of the drag’s undo: %s', (_when, isRecorded) => {
        const dragWith = (options) =>
            dragFirstPoint(() => {
                if (isRecorded)
                    c.engine.applySyntheticChangeSet(
                        'Move points',
                        [
                            {
                                op: 'set',
                                path: ['glyphs', 'n', 'layers', 'M1', 'width'],
                                oldValue: 500,
                                newValue: 510
                            }
                        ],
                        {
                            compileChangeSource: 'drag-outline',
                            compileEditType: null
                        }
                    );
                c.collaborator('n', (d) => {
                    d.shapes[1].nodes[2].y = 755;
                });
                expect(c.theirs('n').width).toBe(isRecorded ? 510 : 500);
            }, options);

        test('one step takes back the drag alone', async () => {
            await dragWith();
            await settle();
            expect(node(c.mine('n'), 0, 0)).toEqual([70, 0]);
            expect(c.engine.undo('n', 'M1')).not.toBeNull();
            expect(node(c.mine('n'), 0, 0)).toEqual([100, 0]);
            expect(c.mine('n').width).toBe(500);
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            expect(c.engine.canUndo('n', 'M1')).toBe(false);
            expectEqualRooms('n');
        });

        test('a cancelled drag leaves nothing to undo or redo', async () => {
            await dragWith({ release: false });
            c.editor.cancelActivePointerDrag();
            await settle();
            expect(node(c.mine('n'), 0, 0)).toEqual([100, 0]);
            expect(c.mine('n').width).toBe(500);
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            expect(c.engine.canUndo('n', 'M1')).toBe(false);
            expect(c.engine.canRedo('n', 'M1')).toBe(false);
            expectEqualRooms('n');
        });
    });
});

describe('only what the drag moved is put on top of a remote edit', () => {
    const openTwoDrawings = () => {
        const [n] = glyphs();
        n.layers.push({
            ...clone(n.layers[0]),
            id: 'L2',
            master: { type: 'AssociatedWithMaster', master: 'M1' }
        });
        open([n], 'n');
    };
    /** Let a live save write the drag so far, then drag on to `to`. */
    const dragOn = async (to) => {
        await c.editor.flushPendingDragMetricsUpdate('mouse-drag-outline');
        expect(c.model('n').shapes[0].asPath().nodes[0].x).toBe(70);
        [c.canvas.mouseX, c.canvas.mouseY] = to;
        c.editor.onMouseMove(c.mouse(...to));
    };
    test.each([
        ['on', [70, 0]],
        ['back to where it began', [100, 0]]
    ])(
        'an edit of another drawing, with the drag gone %s since the last live save',
        async (_, to) => {
            openTwoDrawings();
            await c.drag([100, 0], [-30, 10], {
                hover: hoverPoint(0, 0),
                release: false
            });
            await dragOn(to);
            c.collaborator(
                'n',
                (d) => {
                    d.shapes[1].nodes[2].y = 755;
                },
                'L2'
            );
            await c.editor.onMouseUp(c.mouse(...to));
            expect(node(c.mine('n'), 0, 0)).toEqual(to);
            expect(node(c.mine('n', 'L2'), 1, 2)).toEqual([250, 755]);
            expectEqualRooms('n');
        }
    );

    test('both move the same point', async () => {
        await c.drag([100, 0], [-30, 0], {
            hover: hoverPoint(0, 0),
            during: () =>
                c.collaborator('n', (d) => {
                    d.shapes[0].nodes[0].x += 7;
                    d.shapes[0].nodes[0].y += 5;
                })
        });
        expect(node(c.mine('n'), 0, 0)).toEqual([77, 5]);
        await c.engine.undo();
        expect(node(c.mine('n'), 0, 0)).toEqual([107, 5]);
        expectEqualRooms('n');
    });

    test('a node of a contour that is dragged as a whole', async () => {
        c.editor.selectedPoints = [0, 1, 2, 3].map((nodeIndex) => ({
            contourIndex: 0,
            nodeIndex
        }));
        await c.drag([100, 0], [-30, 0], {
            hover: hoverPoint(0, 0),
            during: () =>
                c.collaborator('n', (d) => {
                    d.shapes[0].nodes[2].x += 50;
                })
        });
        expect([0, 1, 2, 3].map((i) => node(c.mine('n'), 0, i))).toEqual([
            [70, 0],
            [370, 0],
            [420, 500],
            [70, 500]
        ]);
    });

    test('the scale of a dragged component', async () => {
        c.edit('q');
        await c.drag([250, 250], [0, 20], {
            hover: () => {
                c.editor.hoveredComponentIndex = 0;
            },
            during: () =>
                c.collaborator('q', (d) => {
                    d.shapes[0].transform.scale = [2, 2];
                    d.shapes[0].transform.translation = [30, 5];
                })
        });
        expect(c.mine('q').shapes[0].transform).toMatchObject({
            scale: [2, 2],
            translation: [30, 25]
        });
        expectEqualRooms('q');
    });

    test('the angle of a dragged guide', async () => {
        await c.drag([0, 300], [0, 40], {
            hover: () => {
                c.editor.hoveredGuideHandle = { scope: 'drawing', index: 0 };
            },
            during: () =>
                c.collaborator('n', (d) => {
                    d.guides[0].pos.angle = 45;
                })
        });
        expect(c.mine('n').guides[0].pos).toEqual({ x: 0, y: 340, angle: 45 });
    });

    test('the width while a sidebearing is dragged', async () => {
        await c.drag([0, 0], [-20, 0], {
            hover: () => {
                c.editor.hoveredSidebearingHandle = {
                    side: 'left',
                    editable: true
                };
            },
            during: () =>
                c.collaborator('n', (d) => {
                    d.width += 100;
                    d.shapes.push(box(600, 0, 700, 100));
                })
        });
        expect(c.mine('n').width).toBe(620);
        // The new contour moves along.
        expect(node(c.mine('n'), 0, 0)).toEqual([120, 0]);
        expect(node(c.mine('n'), 2, 0)).toEqual([620, 0]);
        expectEqualRooms('n');
    });

    test('a smooth point stays smooth', async () => {
        const [n] = glyphs();
        n.layers[0].shapes = [
            {
                closed: false,
                nodes: [
                    [0, 0, 'Curve'],
                    [25, 80, 'OffCurve'],
                    [70, 0, 'OffCurve'],
                    [100, 0, 'Curve', true],
                    [130, 0, 'OffCurve'],
                    [175, -80, 'OffCurve'],
                    [200, 0, 'Curve']
                ].map(([x, y, nodetype, smooth]) => ({
                    x,
                    y,
                    nodetype,
                    ...(smooth && { smooth })
                }))
            }
        ];
        open([n], 'n');
        const inLine = () => {
            const [a, b, d] = [2, 3, 4].map((i) => node(c.mine('n'), 0, i));
            return (
                (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0])
            );
        };
        await c.drag([130, 0], [0, 30], {
            hover: hoverPoint(0, 4),
            beforeRelease: () =>
                c.collaborator('n', (d) => {
                    for (const i of [2, 3, 4]) d.shapes[0].nodes[i].y += 200;
                    // Turned, so moving it on top bends the curve.
                    d.shapes[0].nodes[2].y -= 40;
                    d.shapes[0].nodes[4].y += 40;
                })
        });
        expect(node(c.mine('n'), 0, 3)).toEqual([100, 200]);
        expect(node(c.mine('n'), 0, 4)).toEqual([130, 270]);
        expect(inLine()).toBeCloseTo(0, 6);
        expectEqualRooms('n');
    });

    test('a contour that takes the place of the dragged one', async () => {
        const [n] = glyphs();
        n.layers[0].shapes.length = 1;
        open([n], 'n');
        await c.drag([100, 0], [-30, 0], {
            hover: hoverPoint(0, 0),
            during: () => {
                c.collaborator('n', (d) => {
                    d.shapes = [box(600, 600, 700, 700)];
                    d.shapes[0].closed = false;
                });
            }
        });
        expect(node(c.mine('n'), 0, 0)).toEqual([600, 600]);
        expectEqualRooms('n');
    });

    test('a point a resize would put back', async () => {
        c.editor.selectedPoints = [0, 1, 2, 3].map((nodeIndex) => ({
            contourIndex: 0,
            nodeIndex
        }));
        await c.drag([400, 250], [100, 0], {
            hover: () => {
                c.editor.hoveredResizeHandle = {
                    key: 'right',
                    x: 400,
                    y: 250,
                    actualX: 400,
                    actualY: 250,
                    xRole: 1,
                    yRole: 0,
                    cursor: 'ew-resize'
                };
            },
            during: () =>
                c.collaborator('n', (d) => {
                    d.shapes[0].nodes[2].y = 555;
                })
        });
        expect(node(c.mine('n'), 0, 2)[1]).toBe(555);
        expect(node(c.mine('n'), 0, 1)[0]).toBeGreaterThan(400);
        expectEqualRooms('n');
    });
});

describe('a remote edit while a point slides along its curve', () => {
    const wave = () => ({
        nodes: [
            [0, 0, 'Curve'],
            [25, 80, 'OffCurve'],
            [75, 80, 'OffCurve'],
            [100, 0, 'Curve'],
            [125, -80, 'OffCurve'],
            [175, -80, 'OffCurve'],
            [200, 0, 'Curve']
        ].map(([x, y, nodetype]) => ({
            x,
            y,
            nodetype,
            ...(nodetype === 'Curve' && { smooth: true })
        })),
        closed: false
    });
    const wavePoints = (drawingId) =>
        c
            .mine('n', drawingId)
            .shapes[0].nodes.map(({ x, y }) => [
                x + (c.mine('n', drawingId).offset || 0),
                y
            ])
            .flat();
    beforeEach(() => {
        const [n] = glyphs();
        n.layers[0].shapes = [wave(), box(300, 0, 400, 100)];
        n.layers.push({
            ...clone(n.layers[0]),
            id: 'L2',
            master: { type: 'AssociatedWithMaster', master: 'M1' }
        });
        open([n], 'n');
    });

    test.each([['M1'], ['L2']])(
        'after the last move, in %s: it stays, and both drawings slide',
        async (drawingId) => {
            const before = wavePoints('L2');
            await c.drag([100, 0], [18, 14], {
                hover: hoverPoint(0, 3),
                altKey: true,
                shiftKey: true,
                beforeRelease: () =>
                    c.collaborator(
                        'n',
                        (d) => {
                            d.shapes[1].nodes[2].y = 155;
                        },
                        drawingId
                    )
            });
            expect(node(c.mine('n', drawingId), 1, 2)[1]).toBe(155);
            expect(wavePoints('L2')).not.toEqual(before);
            const slid = wavePoints('M1');
            for (const [index, value] of wavePoints('L2').entries())
                expect(value).toBeCloseTo(slid[index], 6);
            expectEqualRooms('n');
            expectEqualRooms('n', 'L2');
        }
    );
});

describe('a remote edit while a pen command is written', () => {
    const penOf = (drawing, shape) =>
        JSON.stringify(drawing.shapes[shape].format_specific ?? {});

    test('stays, and so does the command', async () => {
        const plain = penOf(c.mine('n'), 0);
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        const command = c.editor.setSelectedPathsPen(true);
        c.collaborator('n', (d) => {
            d.shapes[0].nodes[2].y = 555;
            d.shapes[1].nodes[2].y = 755;
        });
        await command;
        expect(penOf(c.mine('n'), 0)).not.toBe(plain);
        expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
        expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
        expectEqualRooms('n');
    });

    test('that removes the contour before it leaves it on its contour', async () => {
        c.editor.selectedPoints = [{ contourIndex: 1, nodeIndex: 0 }];
        const command = c.editor.setSelectedPathsPen(true);
        c.collaborator('n', (d) => {
            d.shapes.splice(0, 1);
        });
        await command;
        expect(c.mine('n').shapes).toHaveLength(1);
        expect(node(c.mine('n'), 0, 0)).toEqual([150, 600]);
        expect(c.editor.hasAnySelectedPenPath()).toBe(true);
        expectEqualRooms('n');
    });
});

describe('a property typed while a nudge is being committed', () => {
    const nudge = async (selection) => {
        Object.assign(c.editor, selection);
        await c.press('ArrowRight');
        for (const key of Object.keys(selection)) c.editor[key] = [];
    };

    test('changes no other anchor when a remote edit removed its own', async () => {
        await nudge({ selectedPoints: [{ contourIndex: 0, nodeIndex: 0 }] });
        c.editor.selectedAnchors = [0];
        const commit = c.canvas.commitAnchorPositionPropertyPanelValue(
            'x',
            '333'
        );
        c.collaborator('n', (d) => {
            d.anchors.splice(0, 1);
        });
        await commit;
        expect(c.mine('n').anchors).toEqual([
            expect.objectContaining({ name: 'bottom', x: 250 })
        ]);
        expectEqualRooms('n');
    });

    test('changes no other anchor’s name either', async () => {
        await nudge({ selectedPoints: [{ contourIndex: 0, nodeIndex: 0 }] });
        c.editor.selectedAnchors = [0];
        const commit = c.canvas.commitAnchorNamePropertyPanelValue('new');
        c.collaborator('n', (d) => {
            d.anchors.splice(0, 1);
        });
        await commit;
        expect(c.mine('n').anchors.map(({ name }) => name)).toEqual(['bottom']);
        expectEqualRooms('n');
    });

    test('goes to its component after a remote edit moved it', async () => {
        c.edit('q');
        await nudge({ selectedComponents: [2] });
        c.editor.selectedComponents = [1];
        const commit = c.canvas.commitComponentTransformPropertyPanelValue(
            'translateX',
            '444'
        );
        c.collaborator('q', (d) => {
            d.shapes.splice(0, 1);
        });
        await commit;
        const { shapes } = c.mine('q');
        expect(shapes.map(({ reference }) => reference)).toEqual(['dot', 'n']);
        expect(at(c.mine('q'), 0)[0]).toBe(444);
        expect(at(c.mine('q'), 1)[0]).toBeLessThan(2);
        expectEqualRooms('q');
    });

    test('goes to its guide after a remote edit moved it', async () => {
        const [n] = glyphs();
        n.layers[0].guides.push({
            pos: { x: 0, y: 400, angle: 0 },
            name: 'other'
        });
        open([n], 'n');
        await nudge({ selectedPoints: [{ contourIndex: 0, nodeIndex: 0 }] });
        c.editor.selectedGuideHandle = { scope: 'drawing', index: 1 };
        const commit = c.canvas.commitGuidePositionPropertyPanelValue(
            'y',
            '444'
        );
        c.collaborator('n', (d) => {
            d.guides.splice(0, 1);
        });
        await commit;
        expect(
            c.mine('n').guides.map(({ name, pos }) => [name, pos.y])
        ).toEqual([['other', 444]]);
        expectEqualRooms('n');
    });
});

describe('other drawings', () => {
    test('a background drawing', async () => {
        open(withBackground(), 'n', 'B1');
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        c.collaborator(
            'n',
            (d) => {
                d.shapes[1].nodes[2].y = 77;
            },
            'B1'
        );
        await c.press('ArrowRight');
        await settle();
        expect(node(c.mine('n', 'B1'), 0, 0)).toEqual([1, 0]);
        expect(node(c.mine('n', 'B1'), 1, 2)).toEqual([110, 77]);
        expectEqualRooms('n', 'B1');
    });

    test('a component’s glyph, edited inside the composite', async () => {
        jest.spyOn(fontInterpolation, 'interpolateGlyph').mockRejectedValue(
            new Error('Interpolation cancelled')
        );
        c.edit('q');
        await c.editor.enterComponentEditing(0);
        expect(c.editor.isEditingComponent()).toBe(true);
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        c.collaborator('n', (d) => {
            d.shapes[0].nodes[2].y = 555;
        });
        await c.press('ArrowRight');
        await settle();
        expect(node(c.mine('n'), 0, 0)).toEqual([101, 0]);
        expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
        expectEqualRooms('n');
    });
});

describe('an own edit while a linked window’s live preview is shown', () => {
    let receiver;
    let before;
    beforeEach(() => {
        before = window.windowSync;
        receiver = new LinkedLivePreviewReceiver({
            ...createLinkedPreviewHost(c.engine),
            stageOverlay: async () => true,
            requestCompile() {},
            repaint: () => {
                c.editor.refreshSelectedDrawingFromModel();
            },
            clearOverlay() {},
            recompile() {}
        });
        window.windowSync = {
            takeBackLivePreview: () => receiver.takeBack()
        };
    });
    afterEach(() => {
        receiver.destroy();
        window.windowSync = before;
    });
    /** The other window nudges the first contour in the drawing it has. */
    const preview = async (drawing) => {
        const layerData = clone(drawing);
        for (const point of layerData.shapes[0].nodes) point.x += 30;
        receiver.receive('other:1', {
            model: [{ glyphName: 'n', layerId: 'M1', layerData }],
            overlay: [],
            compile: null
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const shown = c.editor.getCurrentDrawingDataFromStack();
        expect(shown.shapes).toHaveLength(drawing.shapes.length);
        expect(node(shown, 0, 0)).toEqual([130, 0]);
    };

    test('writes nothing of the preview', async () => {
        await preview(c.mine('n'));
        c.editor.selectedAnchors = [0];
        await c.press('ArrowUp');
        await settle();
        expect(node(c.mine('n'), 0, 0)).toEqual([100, 0]);
        expect(c.mine('n').anchors[0].y).toBe(501);
        expectEqualRooms('n');
    });

    test('keeps a contour the other window did not have yet', async () => {
        const older = c.mine('n');
        c.collaborator('n', (d) => {
            d.shapes.push(box(300, 600, 400, 700));
        });
        await preview(older);
        c.editor.selectedAnchors = [0];
        await c.press('ArrowUp');
        await settle();
        expect(c.mine('n').shapes).toHaveLength(3);
        expect(node(c.mine('n'), 0, 0)).toEqual([100, 0]);
        expectEqualRooms('n');
    });

    test('Delete takes out only what is selected', async () => {
        await preview(c.mine('n'));
        c.editor.selectedPoints = [{ contourIndex: 1, nodeIndex: 0 }];
        await c.press('Delete');
        expect(c.mine('n').shapes[1].nodes).toHaveLength(3);
        expect(node(c.mine('n'), 0, 0)).toEqual([100, 0]);
        expectEqualRooms('n');
    });
});

test('a read-only window changes nothing and still shows the remote edit', async () => {
    c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
    c.engine.setReadOnly('another window has taken over');
    c.collaborator('n', (d) => {
        d.shapes[0].nodes[2].y = 555;
    });
    const before = c.mine('n');
    await c.press('ArrowRight');
    await settle();
    expect(c.mine('n')).toEqual(before);
    expect(c.editor.getCurrentDrawingDataFromStack().shapes[0].nodes[2].y).toBe(
        555
    );
});

describe('replacing a component from the picker', () => {
    let pick;
    const saved = window.findGlyphDialog;
    const openPicker = (drawing, index) => {
        window.findGlyphDialog = {
            open: ({ onConfirm }) => {
                pick = async (name) => {
                    onConfirm([name]);
                    await c.canvas.flushPendingPropertyEdits();
                };
            }
        };
        c.canvas.openComponentReferencePicker(
            drawing,
            drawing.shapes[index].asComponent()
        );
    };
    afterEach(() => {
        window.findGlyphDialog = saved;
    });

    test('finds it again after a remote edit removed one before it', async () => {
        c.edit('q');
        c.editor.selectedComponents = [2];
        const drawing = c.model('q');
        openPicker(drawing, 2);
        c.collaborator('q', (d) => {
            d.shapes.splice(0, 1);
        });
        await pick('dot');
        const { shapes } = c.mine('q');
        expect(shapes.map(({ reference }) => reference)).toEqual([
            'dot',
            'dot'
        ]);
        expect(at(c.mine('q'), 1)).toEqual([0, 90]);
        expectEqualRooms('q');
    });

    test('changes nothing when it is gone', async () => {
        c.edit('q');
        c.editor.selectedComponents = [0];
        const drawing = c.model('q');
        openPicker(drawing, 0);
        c.collaborator('q', (d) => {
            d.shapes.splice(0, 1);
        });
        await pick('dot');
        expect(c.mine('q').shapes.map(({ reference }) => reference)).toEqual([
            'dot',
            'n'
        ]);
    });
});

describe('own edits need no reload', () => {
    const reloads = () => jest.spyOn(c.editor, 'reloadCanvasForEdit');

    test('after a committed arrow key', async () => {
        const reload = reloads();
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        for (let i = 0; i < 3; i++) {
            await c.press('ArrowRight');
            await settle();
        }
        expect(node(c.mine('n'), 0, 0)).toEqual([103, 0]);
        expect(reload).not.toHaveBeenCalled();
    });

    test('after a drag', async () => {
        const reload = reloads();
        for (const x of [100, 70])
            await c.drag([x, 0], [-30, 0], { hover: hoverPoint(0, 0) });
        expect(node(c.mine('n'), 0, 0)).toEqual([40, 0]);
        expect(reload).not.toHaveBeenCalled();
    });

    test.each([
        [
            'guide',
            'n',
            [0, 300],
            (editor) => {
                editor.hoveredGuideHandle = { scope: 'drawing', index: 0 };
            }
        ],
        [
            'sidebearing',
            'n',
            [0, 0],
            (editor) => {
                editor.hoveredSidebearingHandle = {
                    side: 'left',
                    editable: true
                };
            }
        ],
        [
            'anchor',
            'n',
            [250, 500],
            (editor) => {
                editor.hoveredAnchorIndex = 0;
            }
        ],
        [
            'component',
            'q',
            [250, 250],
            (editor) => {
                editor.hoveredComponentIndex = 0;
            }
        ]
    ])('after the drag of a %s', async (_, name, from, hover) => {
        c.edit(name);
        const reload = reloads();
        const before = c.mine(name);
        await c.drag(from, [20, 20], { hover: () => hover(c.editor) });
        expect(c.mine(name)).not.toEqual(before);
        c.editor.beginCanvasEdit();
        expect(reload).not.toHaveBeenCalled();
    });

    test('after a remote edit of another glyph', async () => {
        const reload = reloads();
        c.collaborator('dot', (d) => {
            d.width = 120;
        });
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        await c.press('ArrowRight');
        await settle();
        expect(reload).not.toHaveBeenCalled();
    });

    test('but a remote edit of a component’s glyph does', async () => {
        c.edit('q');
        const reload = reloads();
        c.collaborator('dot', (d) => {
            d.width = 120;
        });
        c.editor.selectedComponents = [0];
        await c.press('ArrowRight');
        await settle();
        expect(reload).toHaveBeenCalledTimes(1);
    });
});
