/**
 * PM-26: a held arrow key in a pen field is one undo step. The canvas and the
 * engine are the real ones: a pen commit begins its transaction only after an
 * await, when the step that opened the burst has long returned.
 */
const { openCanvasWithPeer, glyph } = require('./helpers/canvas-with-peer');
const { writePathPenDataToFormatSpecific } = require('../js/pen-engine');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STEPS = 6;

describe('PM-26 held arrow keys in pen fields', () => {
    let page;
    const outline = () => JSON.stringify(page.mine('n').shapes);
    const historyItems = () =>
        new Set(page.engine.getChangeLog().map((e) => e.historyItemId)).size;
    const hold = async (field, step) => {
        for (let i = 1; i <= STEPS; i += 1) {
            page.canvas.runArrowFieldStep(field, () => step(i));
            await wait(35);
        }
        await wait(300);
    };

    beforeEach(() => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        const nodes = [
            [0, 0],
            [300, 0],
            [300, 300],
            [0, 300]
        ].map(([x, y]) => ({ x, y, nodetype: 'Line' }));
        const penPoints = nodes.map((_node, segmentIndex) => ({
            id: `pp${segmentIndex}`,
            segmentIndex,
            t: 0,
            leftWidth: 40,
            rightWidth: 40
        }));
        page = openCanvasWithPeer([
            glyph('n', 110, {
                shapes: [
                    {
                        nodes,
                        closed: true,
                        format_specific: writePathPenDataToFormatSpecific(
                            {},
                            {
                                version: 1,
                                defaultWidth: 80,
                                segmentCount: nodes.length,
                                penPoints
                            }
                        )
                    }
                ]
            })
        ]);
        page.letRefreshRun();
        page.edit('n');
        page.editor.selectedPenPointIds.add('0:pp1');
    });
    afterEach(() => {
        page.close();
        jest.restoreAllMocks();
    });

    test.each(['in', 'out'])('tension %s: one undo step', async (side) => {
        const start = outline();
        const before = historyItems();
        await hold(`pen-tension-${side}`, (i) => {
            void page.editor.setSelectedPenPointTension(side, 1 + i * 0.05);
        });
        expect(outline()).toContain('1.3');
        expect(historyItems() - before).toBe(1);
        page.engine.undo();
        expect(outline()).toBe(start);
    });

    test('a tension set without a held key is its own undo step', async () => {
        const before = historyItems();
        await hold('pen-tension-in', (i) => {
            void page.editor.setSelectedPenPointTension('in', 1 + i * 0.05);
        });
        await page.editor.setSelectedPenPointTension('in', 2);
        expect(historyItems() - before).toBe(2);
    });
});
