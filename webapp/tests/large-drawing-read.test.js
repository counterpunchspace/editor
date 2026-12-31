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

/** Every text that went out of or into the font data while `run` ran. */
async function textsDuring(run) {
    const backend = getRustDocBackend();
    const texts = [];
    const spies = Object.keys(backend)
        .filter(
            (name) => /^doc_/.test(name) && typeof backend[name] === 'function'
        )
        .map((name) => {
            const call = backend[name];
            return jest.spyOn(backend, name).mockImplementation((...args) => {
                const result = call(...args);
                for (const text of [...args, result]) {
                    if (typeof text === 'string')
                        texts.push({ name, path: args[1], size: text.length });
                }
                return result;
            });
        });
    try {
        await run();
    } finally {
        spies.forEach((spy) => spy.mockRestore());
    }
    return texts;
}

function openLarge() {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const c = openCanvasWithPeer([
        glyph('n', 110, {
            shapes: [box(0, 0, 100, 100)],
            format_specific: Object.fromEntries(
                Array.from({ length: ENTRIES }, (_, i) => [`key${i}`, ENTRY])
            )
        })
    ]);
    c.edit('n');
    c.editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
    return c;
}

const isLarge = ({ size }) => size > 100_000;

test('an edit of a drawing with a very large format_specific reads and writes it in parts', async () => {
    const c = openLarge();
    try {
        const texts = await textsDuring(async () => {
            await c.press('ArrowRight');
            await c.editor.flushPendingKeyboardPreviewCommit();
        });
        expect(c.theirs('n').shapes[0].nodes[0].x).toBe(1);
        expect(Object.keys(c.theirs('n').format_specific)).toHaveLength(
            ENTRIES
        );
        expect(texts.length).toBeGreaterThan(0);
        expect(texts.filter(isLarge)).toEqual([]);
    } finally {
        c.close();
    }
});

test('the check before an update goes to the compiler leaves a very large format_specific out', () => {
    const c = openLarge();
    const fontManager = require('../js/font-manager').default;
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const backend = getRustDocBackend();
    const whole = jest.spyOn(backend, 'yrs_map_from_ydrawing');
    try {
        const id = 'M1';
        const check = () =>
            fontManager.workerDrawingTargetsAreResting([
                { glyphName: 'n', layerId: id }
            ]);
        expect(check()).toBe(true);
        c.engine
            .getYValue(['glyphs', 'n', 'layers', id])
            .set('width', 'not a number');
        expect(check()).toBe(false);
        expect(whole).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledTimes(1);
    } finally {
        whole.mockRestore();
        errors.mockRestore();
        c.close();
    }
});
