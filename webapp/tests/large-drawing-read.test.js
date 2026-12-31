/**
 * WebAssembly memory never shrinks, so one large read costs that much for the
 * rest of the session. A drawing can hold a `format_specific` of megabytes;
 * saving an edit of it reads it in parts, never as one text.
 */
const {
    box,
    glyph,
    openCanvasWithPeer
} = require('./helpers/canvas-with-peer');
const { getRustDocBackend } = require('../js/rust-doc-store');

const ENTRY = 'x'.repeat(2048);
const ENTRIES = 600;

/** Every text the font data returned while `run` ran, largest first. */
async function readsDuring(run) {
    const backend = getRustDocBackend();
    const reads = [];
    const spies = Object.keys(backend)
        .filter(
            (name) => /^doc_/.test(name) && typeof backend[name] === 'function'
        )
        .map((name) => {
            const read = backend[name];
            return jest.spyOn(backend, name).mockImplementation((...args) => {
                const result = read(...args);
                if (typeof result === 'string')
                    reads.push({ name, path: args[1], size: result.length });
                return result;
            });
        });
    try {
        await run();
    } finally {
        spies.forEach((spy) => spy.mockRestore());
    }
    return reads.sort((a, b) => b.size - a.size);
}

test('an edit of a drawing with a very large format_specific reads it in parts', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const c = openCanvasWithPeer([
        glyph('n', 110, {
            shapes: [box(0, 0, 100, 100)],
            format_specific: Object.fromEntries(
                Array.from({ length: ENTRIES }, (_, i) => [`key${i}`, ENTRY])
            )
        })
    ]);
    try {
        c.edit('n');
        c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        const reads = await readsDuring(async () => {
            await c.press('ArrowRight');
            await c.editor.flushPendingKeyboardPreviewCommit();
        });
        expect(c.theirs('n').shapes[0].nodes[0].x).toBe(1);
        expect(Object.keys(c.theirs('n').format_specific)).toHaveLength(
            ENTRIES
        );
        expect(reads.length).toBeGreaterThan(0);
        // Writing the whole drawing back reads its `format_specific` once per
        // write (PM-46); nothing else may.
        const large = reads.filter(({ size }) => size > 100_000);
        expect(
            large.filter(({ path }) => !path.endsWith('"format_specific"]'))
        ).toEqual([]);
        expect(large.length).toBeLessThanOrEqual(2);
    } finally {
        c.close();
    }
});
