/**
 * CT-89: a collaborator’s edit reaches the model before the canvas shows it.
 * An edit started in between must keep it, whatever starts the edit.
 */
const {
    box,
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
            { reference: 'dot', transform: transform(500, 0) }
        ]
    }),
    glyph('dot', 46, { width: 100, shapes: [box(20, 0, 80, 60)] })
];

describe('canvas edits started before a remote edit is shown', () => {
    let c;
    const at = (drawing, shape) => drawing.shapes[shape].transform.translation;
    const node = (drawing, shape, index) => {
        const { x, y } = drawing.shapes[shape].nodes[index];
        return [x + (drawing.offset || 0), y];
    };
    const expectEqualRooms = (name) =>
        expect(c.theirs(name)).toEqual(c.mine(name));
    const settle = () => c.editor.flushPendingKeyboardPreviewCommit();

    beforeEach(() => {
        c = openCanvasWithPeer(glyphs());
        c.edit('n');
    });
    afterEach(() => c.close());

    describe('arrow key', () => {
        test('on a component', async () => {
            c.edit('q');
            c.editor.selectedComponents = [0];
            c.collaborator('q', (d) => {
                d.shapes[1].transform.translation = [500, 50];
            });
            await c.press('ArrowRight');
            await settle();
            expect(at(c.mine('q'), 1)).toEqual([500, 50]);
            expect(at(c.mine('q'), 0)).toEqual([1, 0]);
            expectEqualRooms('q');
        });

        test('on the right sidebearing of a composite', async () => {
            c.edit('q');
            c.editor.selectedSidebearingHandle = {
                side: 'right',
                editable: true
            };
            c.collaborator('q', (d) => {
                d.shapes[1].transform.translation = [500, 50];
            });
            await c.press('ArrowRight');
            await settle();
            expect(at(c.mine('q'), 1)).toEqual([500, 50]);
            expect(c.mine('q').width).toBe(661);
            expectEqualRooms('q');
        });

        test('on a point', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            c.collaborator('n', (d) => {
                d.shapes[0].nodes[2].y = 555;
            });
            await c.press('ArrowRight');
            await settle();
            expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
            expect(node(c.mine('n'), 0, 0)).toEqual([101, 0]);
            expectEqualRooms('n');
        });

        test('on the right sidebearing of an outline', async () => {
            c.editor.selectedSidebearingHandle = {
                side: 'right',
                editable: true
            };
            c.collaborator('n', (d) => {
                d.shapes[0].nodes[2].y = 555;
            });
            await c.press('ArrowRight');
            await settle();
            expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
            expect(c.mine('n').width).toBe(501);
            expectEqualRooms('n');
        });

        test('on an anchor', async () => {
            c.editor.selectedAnchors = [0];
            c.collaborator('n', (d) => {
                d.anchors[1].y = -20;
                d.shapes[0].nodes[2].y = 555;
            });
            await c.press('ArrowRight');
            await settle();
            expect(c.mine('n').anchors[1].y).toBe(-20);
            expect(c.mine('n').anchors[0].x).toBe(251);
            expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
            expectEqualRooms('n');
        });
    });

    test('typed sidebearing of a composite', async () => {
        c.edit('q');
        c.collaborator('q', (d) => {
            d.shapes[1].transform.translation = [500, 50];
        });
        const right = c.model('q').rsb;
        await c.canvas.commitPropertyPanelValue('right', String(right + 40));
        expect(at(c.mine('q'), 1)).toEqual([500, 50]);
        expect(c.mine('q').width).toBe(700);
        expectEqualRooms('q');
    });

    describe('held arrow key', () => {
        test('remote edits before, between and after presses stay', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            let y = 500;
            let presses = 0;
            for (let i = 0; i < 4; i++) {
                await c.press('ArrowRight');
                await c.press('ArrowRight');
                presses += 2;
                c.collaborator('n', (d) => {
                    d.shapes[0].nodes[2].y = ++y;
                });
            }
            await c.press('ArrowRight');
            presses += 1;
            await settle();
            expect(node(c.mine('n'), 0, 2)).toEqual([400, y]);
            expect(node(c.mine('n'), 0, 0)).toEqual([100 + presses, 0]);
            expectEqualRooms('n');
        });

        test('presses during a commit keep a remote edit made then', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            await c.press('ArrowRight');
            const flushing = settle();
            c.collaborator('n', (d) => {
                d.shapes[0].nodes[2].y = 555;
            });
            await c.press('ArrowRight');
            await flushing;
            await settle();
            expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
            expectEqualRooms('n');
        });

        test('one burst is one undo step', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            c.collaborator('n', (d) => {
                d.shapes[0].nodes[2].y = 555;
            });
            for (let i = 0; i < 3; i++) await c.press('ArrowRight');
            await settle();
            expect(node(c.mine('n'), 0, 0)).toEqual([103, 0]);
            c.engine.undo();
            expect(node(c.mine('n'), 0, 0)).toEqual([100, 0]);
            expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
            expectEqualRooms('n');
        });
    });

    describe('pointer drag', () => {
        const remoteNode = (d) => {
            d.shapes[1].nodes[2].y = 755;
        };

        test('of a point', async () => {
            c.collaborator('n', remoteNode);
            await c.drag([100, 0], [-30, 0], {
                hover: () => {
                    c.editor.hoveredPointIndex = {
                        contourIndex: 0,
                        nodeIndex: 0
                    };
                }
            });
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            expect(node(c.mine('n'), 0, 0)).toEqual([70, 0]);
            expectEqualRooms('n');
        });

        test('of a component', async () => {
            c.edit('q');
            c.collaborator('q', (d) => {
                d.shapes[1].transform.translation = [500, 50];
            });
            await c.drag([250, 250], [0, 20], {
                hover: () => {
                    c.editor.hoveredComponentIndex = 0;
                }
            });
            expect(at(c.mine('q'), 1)).toEqual([500, 50]);
            expect(at(c.mine('q'), 0)).toEqual([0, 20]);
            expectEqualRooms('q');
        });

        test('of an anchor', async () => {
            c.collaborator('n', remoteNode);
            await c.drag([250, 0], [10, -20], {
                hover: () => {
                    c.editor.hoveredAnchorIndex = 1;
                }
            });
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            const { x, y } = c.mine('n').anchors[1];
            expect([x, y]).toEqual([260, -20]);
            expectEqualRooms('n');
        });

        test('of a sidebearing', async () => {
            c.collaborator('n', remoteNode);
            await c.drag([500, 0], [25, 0], {
                hover: () => {
                    c.editor.hoveredSidebearingHandle = {
                        side: 'right',
                        editable: true
                    };
                }
            });
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            expect(c.mine('n').width).toBe(525);
            expectEqualRooms('n');
        });

        test('of a guide', async () => {
            c.collaborator('n', remoteNode);
            await c.drag([0, 300], [0, 40], {
                hover: () => {
                    c.editor.hoveredGuideHandle = {
                        scope: 'drawing',
                        index: 0
                    };
                }
            });
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            expect(c.mine('n').guides[0].pos.y).toBe(340);
            expectEqualRooms('n');
        });
    });

    describe('commands', () => {
        const remoteNode = (d) => {
            d.shapes[1].nodes[2].y = 755;
        };
        const expectTheirs = (shape = 1) => {
            expect(node(c.mine('n'), shape, 2)).toEqual([250, 755]);
            expectEqualRooms('n');
        };

        test('deleting a point', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            c.collaborator('n', remoteNode);
            await c.press('Delete');
            await settle();
            expect(c.mine('n').shapes[0].nodes).toHaveLength(3);
            expectTheirs();
        });

        test('reversing the contour under the context menu', async () => {
            c.editor.canvasContextMenuTarget = c.editor.describeContextMenuPath(
                1,
                1,
                null
            );
            c.collaborator('n', (d) => {
                d.shapes.splice(0, 1);
            });
            await c.editor.handleCanvasContextMenuAction(
                'reverse-path-direction'
            );
            const [contour] = c.mine('n').shapes;
            const at = contour.nodes.findIndex(
                ({ x, y }) => x === 250 && y === 700
            );
            expect(at).toBeGreaterThanOrEqual(0);
            // The neighbour after the corner now is the one before it.
            const next = contour.nodes[(at + 1) % 4];
            expect([next.x, next.y]).toEqual([250, 600]);
            expectEqualRooms('n');
        });

        test('toggling smooth', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            c.collaborator('n', remoteNode);
            await c.press('Enter');
            await settle();
            expectTheirs();
        });

        test('opening a contour at a node', async () => {
            c.collaborator('n', remoteNode);
            c.editor.setActiveEditTool('cut');
            await c.drag([400, 0], [0, 0], {
                hover: () => {
                    c.editor.hoveredPointIndex = {
                        contourIndex: 0,
                        nodeIndex: 1
                    };
                }
            });
            expect(c.mine('n').shapes[0].closed).toBe(false);
            expectTheirs();
        });

        test('pasting', () => {
            c.collaborator('n', remoteNode);
            c.editor.pasteFromParsedClipboard({
                kind: 'selection',
                fragment: {
                    paths: [box(0, 0, 10, 10)],
                    components: [],
                    anchors: [],
                    guides: []
                }
            });
            expect(c.mine('n').shapes).toHaveLength(3);
            expectTheirs();
        });
    });

    describe('pen tool', () => {
        const click = (x, y) =>
            c.drag([x, y], [0, 0], {
                hover: () => {
                    c.editor.hoveredPointIndex = null;
                }
            });
        const remoteNode = (d) => {
            d.shapes[1].nodes[2].y = 755;
        };
        const drawn = () =>
            c.mine('n').shapes[2]?.nodes.map(({ x, y }) => [x, y]);

        test('a new contour', async () => {
            c.collaborator('n', remoteNode);
            c.editor.setActiveEditTool('pen');
            await click(600, 100);
            await click(700, 100);
            c.editor.setActiveEditTool('select');
            expect(drawn()).toEqual([
                [600, 100],
                [700, 100]
            ]);
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            expectEqualRooms('n');
        });

        test('a remote edit between two points', async () => {
            c.editor.setActiveEditTool('pen');
            await click(600, 100);
            await click(700, 100);
            c.collaborator('n', remoteNode);
            await click(700, 200);
            c.editor.setActiveEditTool('select');
            expect(node(c.mine('n'), 1, 2)).toEqual([250, 755]);
            expect(drawn()).toEqual([
                [600, 100],
                [700, 100],
                [700, 200]
            ]);
            expectEqualRooms('n');
        });

        test('a remote edit removes the contour before the drawn one', async () => {
            c.editor.setActiveEditTool('pen');
            await click(600, 100);
            await click(700, 100);
            c.collaborator('n', (d) => {
                d.shapes.splice(0, 1);
            });
            expect(c.editor.undoActivePathDrawingStep()).toBe(true);
            await click(700, 200);
            c.editor.setActiveEditTool('select');
            expect(
                c
                    .mine('n')
                    .shapes.map(({ nodes }) => [nodes.length, nodes[0].x])
            ).toEqual([
                [4, 150],
                [2, 600]
            ]);
            expectEqualRooms('n');
        });
    });

    describe('pen tool on an open contour', () => {
        const open = () => ({ ...box(600, 0, 700, 100), closed: false });
        beforeEach(() => {
            c.close();
            c = openCanvasWithPeer([
                glyph('n', 110, {
                    shapes: [box(100, 0, 400, 500), open()]
                })
            ]);
            c.edit('n');
        });
        const extend = async () => {
            c.editor.setActiveEditTool('pen');
            c.editor.selectedPoints = [{ contourIndex: 1, nodeIndex: 3 }];
            await c.drag([600, 300], [0, 0], {
                hover: () => {
                    c.editor.hoveredPointIndex = null;
                }
            });
            expect(c.model('n').shapes[1].asPath().nodes).toHaveLength(5);
        };

        test('a remote edit of another contour keeps the new point', async () => {
            await extend();
            c.collaborator('n', (d) => {
                d.shapes[0].nodes[2].y = 555;
            });
            c.editor.setActiveEditTool('select');
            expect(node(c.mine('n'), 0, 2)).toEqual([400, 555]);
            expect(node(c.mine('n'), 1, 4)).toEqual([600, 300]);
            expectEqualRooms('n');
        });

        test('a remote edit of the same contour wins, with a notice', async () => {
            await extend();
            c.collaborator('n', (d) => {
                d.shapes[1].nodes[0].x = 590;
            });
            c.editor.setActiveEditTool('select');
            expect(c.mine('n').shapes[1].nodes).toHaveLength(4);
            expect(node(c.mine('n'), 1, 0)).toEqual([590, 0]);
            expect(document.body.textContent).toContain(
                'Your pen points in “n” weren’t saved'
            );
            expectEqualRooms('n');
        });
    });

    describe('property panel', () => {
        test('goes to the selected component after another was removed', async () => {
            c.edit('q');
            c.editor.selectedComponents = [1];
            c.collaborator('q', (d) => {
                d.shapes.splice(0, 1);
            });
            await c.canvas.commitComponentTransformPropertyPanelValue(
                'translateY',
                '33'
            );
            expect(c.mine('q').shapes).toHaveLength(1);
            expect(at(c.mine('q'), 0)).toEqual([500, 33]);
            expectEqualRooms('q');
        });

        test('changes nothing when the selected anchor is gone', async () => {
            c.editor.selectedAnchors = [0];
            c.collaborator('n', (d) => {
                d.anchors.splice(0, 1);
            });
            await c.canvas.commitAnchorPositionPropertyPanelValue('y', '99');
            expect(c.mine('n').anchors.map(({ name, y }) => [name, y])).toEqual(
                [['bottom', 0]]
            );
        });
    });

    test('a remote edit of the nudged point under a pending burst is reported', async () => {
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        await c.press('ArrowRight');
        const lost = jest.spyOn(c.editor, 'reportPreviewEditLost');
        // Arrives where nobody could write the pending burst first.
        c.model('n').shapes[0].asPath().nodes[0].y = -40;
        await c.press('ArrowRight');
        expect(lost).toHaveBeenCalledWith(
            expect.anything(),
            'conflict',
            'next-arrow-key'
        );
        expect(
            c.editor.getCurrentDrawingDataFromStack().shapes[0].nodes[0].y
        ).toBe(-40);
    });

    describe('a remote edit removes what is selected', () => {
        test('the selected point', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 1 }];
            c.collaborator('n', (d) => {
                d.shapes[0].nodes.splice(1, 1);
            });
            await c.press('ArrowRight');
            await settle();
            expect(c.editor.selectedPoints).toEqual([]);
            expect(c.mine('n').shapes[0].nodes).toHaveLength(3);
            expect(node(c.mine('n'), 0, 1)).toEqual([400, 500]);
            expectEqualRooms('n');
        });

        test('a point before the selected one', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 2 }];
            c.collaborator('n', (d) => {
                d.shapes[0].nodes.splice(1, 1);
            });
            await c.press('ArrowRight');
            await settle();
            expect(c.editor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 1 }
            ]);
            expect(node(c.mine('n'), 0, 1)).toEqual([401, 500]);
            expectEqualRooms('n');
        });

        test('the contour before the selected point’s', async () => {
            c.editor.selectedPoints = [{ contourIndex: 1, nodeIndex: 0 }];
            c.collaborator('n', (d) => {
                d.shapes.splice(0, 1);
            });
            await c.press('ArrowRight');
            await settle();
            expect(c.mine('n').shapes).toHaveLength(1);
            expect(node(c.mine('n'), 0, 0)).toEqual([151, 600]);
            expectEqualRooms('n');
        });

        test('the selected contour', async () => {
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            c.collaborator('n', (d) => {
                d.shapes.splice(0, 1);
            });
            await c.press('ArrowRight');
            await settle();
            expect(c.editor.selectedPoints).toEqual([]);
            expect(c.mine('n').shapes).toHaveLength(1);
            expect(node(c.mine('n'), 0, 0)).toEqual([150, 600]);
            expectEqualRooms('n');
        });

        test('the selected component', async () => {
            c.edit('q');
            c.editor.selectedComponents = [0];
            c.collaborator('q', (d) => {
                d.shapes.splice(0, 1);
            });
            await c.press('ArrowRight');
            await settle();
            expect(c.editor.selectedComponents).toEqual([]);
            expect(c.mine('q').shapes).toHaveLength(1);
            expect(at(c.mine('q'), 0)).toEqual([500, 0]);
            expectEqualRooms('q');
        });

        test('the selected anchor', async () => {
            c.editor.selectedAnchors = [0];
            c.collaborator('n', (d) => {
                d.anchors.splice(0, 1);
            });
            await c.press('ArrowRight');
            await settle();
            expect(c.editor.selectedAnchors).toEqual([]);
            expect(c.mine('n').anchors).toHaveLength(1);
            expect(c.mine('n').anchors[0].x).toBe(250);
            expectEqualRooms('n');
        });
    });
});
