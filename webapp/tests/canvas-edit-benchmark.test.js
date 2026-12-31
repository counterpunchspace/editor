/**
 * Opt-in: how long an arrow key, its commit and two commands take on a big
 * drawing, with real engines. Median over the runs, without the first two.
 *
 *   CANVAS_BENCH=1 npx jest tests/canvas-edit-benchmark.test.js
 *
 * Options: CANVAS_BENCH_NODES=4000, CANVAS_BENCH_RUNS=12. To compare with an
 * older commit, copy this file and helpers/canvas-with-peer.js into a
 * worktree of it.
 */
const {
    box,
    glyph,
    openCanvasWithPeer
} = require('./helpers/canvas-with-peer');
const { menu } = require('./helpers/canvas-structural-commands');

const NODES = Number(process.env.CANVAS_BENCH_NODES || 4000);
const RUNS = Number(process.env.CANVAS_BENCH_RUNS || 12);
const bench = process.env.CANVAS_BENCH === '1' ? test : test.skip;

bench(
    'arrow key, commit and commands',
    async () => {
        const shapes = Array.from({ length: NODES / 4 }, (_, i) =>
            box((i % 50) * 20, Math.floor(i / 50) * 20, (i % 50) * 20 + 10, 10)
        );
        const c = openCanvasWithPeer([glyph('n', 110, { shapes })]);
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            c.edit('n');
            c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            const times = {
                'first key': [],
                'next key': [],
                'commit': [],
                'reorder command': [],
                'reverse command': []
            };
            const time = async (what, run) => {
                const start = performance.now();
                await run();
                times[what].push(performance.now() - start);
            };
            for (let i = 0; i < RUNS + 2; i++) {
                await time('first key', () => c.press('ArrowRight'));
                await time('next key', () => c.press('ArrowRight'));
                await time('commit', () =>
                    c.editor.flushPendingKeyboardPreviewCommit()
                );
                await time('reorder command', () =>
                    c.editor.moveSelectedShapes('forward')
                );
                await time('reverse command', () =>
                    menu(c, 'reverse-path-direction', 0)
                );
                c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            }
            const lines = Object.entries(times).map(([what, all]) => {
                const sorted = all.slice(2).sort((a, b) => a - b);
                const of = (part) =>
                    sorted[Math.floor((sorted.length - 1) * part)].toFixed(1);
                return `${what}: ${of(0.5)} ms (${of(0)}–${of(1)})`;
            });
            process.stdout.write(`${NODES} nodes\n${lines.join('\n')}\n`);
        } finally {
            log.mockRestore();
            c.close();
        }
    },
    600000
);
