const {
    beginUserScript,
    getActiveReadOnlyModelGuardReason,
    withReadOnlyModelGuard,
    withReadOnlyModelGuardAsync
} = require('../js/read-only-model-guard.ts');
const guard = require('../js/read-only-model-guard.ts');
const { Font } = require('../js/babelfont-model.ts');
const {
    runHostPython,
    runHostPythonAsync
} = require('../js/skills/host-python.ts');

function makeTestFont() {
    return new Font({
        upm: 1000,
        version: [1, 0],
        axes: [],
        masters: [
            {
                id: 'm-reg',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                guides: [],
                kerning: {},
                kerning_rtl: {}
            }
        ],
        instances: [],
        names: { family_name: { dflt: 'GuardTest' } },
        first_kern_groups: {},
        second_kern_groups: {},
        features: { classes: {}, prefixes: {}, features: [] },
        glyphs: [
            {
                name: 'a',
                category: 'Base',
                codepoints: [97],
                exported: true,
                layers: [
                    {
                        id: 'a-reg',
                        width: 500,
                        shapes: [],
                        anchors: [],
                        guides: [],
                        master: { type: 'DefaultForMaster', master: 'm-reg' },
                        is_background: false
                    }
                ]
            }
        ]
    });
}

describe('read-only model guard', () => {
    test('blocks font mutations inside withReadOnlyModelGuard and restores writability afterward', () => {
        const font = makeTestFont();
        const drawing = font.findGlyph('a').drawings[0];

        expect(getActiveReadOnlyModelGuardReason()).toBeNull();

        expect(() =>
            withReadOnlyModelGuard('glyph filter classification', () => {
                expect(getActiveReadOnlyModelGuardReason()).toBe(
                    'glyph filter classification'
                );
                drawing.width = 999;
            })
        ).toThrow(
            /Font mutations are not allowed during glyph filter classification/
        );

        expect(drawing.width).toBe(500);
        expect(getActiveReadOnlyModelGuardReason()).toBeNull();

        // Mutations work again once the guard exits
        drawing.width = 600;
        expect(drawing.width).toBe(600);
    });

    test('supports nested guards and async guards', async () => {
        const font = makeTestFont();
        await withReadOnlyModelGuardAsync('outer plugin', async () => {
            expect(getActiveReadOnlyModelGuardReason()).toBe('outer plugin');
            withReadOnlyModelGuard('inner filter', () => {
                expect(getActiveReadOnlyModelGuardReason()).toBe(
                    'inner filter'
                );
                expect(() => font.addGlyph('b')).toThrow(/inner filter/);
            });
            expect(getActiveReadOnlyModelGuardReason()).toBe('outer plugin');
            expect(() => font.addGlyph('b')).toThrow(/outer plugin/);
        });
        expect(getActiveReadOnlyModelGuardReason()).toBeNull();
    });

    /** Runs `fn` with a frame of Pyodide on the stack, as a call from Python. */
    const fromPython = new Function(
        'fn',
        'return fn();\n//# sourceURL=https://localhost/pyodide/pyodide.asm.mjs'
    );

    test('while a plugin waits, the user can edit and Python still cannot', async () => {
        const font = makeTestFont();
        const drawing = font.findGlyph('a').drawings[0];
        let finishPlugin;
        const plugin = withReadOnlyModelGuardAsync(
            'slow plugin',
            () => new Promise((resolve) => (finishPlugin = resolve))
        );
        let finishOther;
        const other = withReadOnlyModelGuardAsync(
            'other plugin',
            () => new Promise((resolve) => (finishOther = resolve))
        );

        drawing.width = 600;
        expect(drawing.width).toBe(600);
        const pythonEdit = () => fromPython(() => (drawing.width = 1));
        expect(pythonEdit).toThrow(/other plugin/);

        // The calls end in the order they started, not in reverse.
        finishPlugin();
        await plugin;
        expect(pythonEdit).toThrow(/other plugin/);
        finishOther();
        await other;
        pythonEdit();
        expect(drawing.width).toBe(1);
    });

    test('a script of the user’s can change the font while a plugin waits', async () => {
        const drawing = makeTestFont().findGlyph('a').drawings[0];
        let finishPlugin;
        const plugin = withReadOnlyModelGuardAsync(
            'slow plugin',
            () => new Promise((resolve) => (finishPlugin = resolve))
        );
        const endUserScript = beginUserScript();
        fromPython(() => (drawing.width = 700));
        expect(drawing.width).toBe(700);
        // A plugin on the stack itself is still refused.
        expect(() =>
            withReadOnlyModelGuard('filter', () =>
                fromPython(() => (drawing.width = 1))
            )
        ).toThrow(/filter/);
        endUserScript();
        expect(() => fromPython(() => (drawing.width = 1))).toThrow(
            /slow plugin/
        );
        finishPlugin();
        await plugin;
    });

    test('runPython and runPythonAsync run as the user’s script', async () => {
        const originalPyodide = window.pyodide;
        const drawing = makeTestFont().findGlyph('a').drawings[0];
        const edit = (width) =>
            fromPython(() => {
                drawing.width = width;
            });
        window.pyodide = {
            runPython: () => edit(701),
            runPythonAsync: async () => edit(702)
        };
        let finishPlugin;
        const plugin = withReadOnlyModelGuardAsync(
            'slow plugin',
            () => new Promise((resolve) => (finishPlugin = resolve))
        );
        try {
            jest.isolateModules(() => {
                jest.doMock('../js/read-only-model-guard', () => guard);
                require('../js/python-execution-wrapper.ts');
            });
            window.pyodide.runPython('');
            expect(drawing.width).toBe(701);
            await window.pyodide.runPythonAsync('');
            expect(drawing.width).toBe(702);
            expect(() => edit(1)).toThrow(/slow plugin/);
        } finally {
            finishPlugin();
            await plugin;
            window.pyodide = originalPyodide;
        }
    });

    test('runHostPython and runHostPythonAsync enforce read-only by default unless allowModelMutation is true', async () => {
        const originalPyodide = window.pyodide;
        const observed = [];
        window.pyodide = {
            _originalRunPython: (code) => {
                observed.push([code, getActiveReadOnlyModelGuardReason()]);
                return 'ok';
            },
            _originalRunPythonAsync: async (code) => {
                observed.push([code, getActiveReadOnlyModelGuardReason()]);
                return 'ok-async';
            }
        };
        try {
            runHostPython('sync_read');
            await runHostPythonAsync('async_read');
            runHostPython('sync_write', { allowModelMutation: true });
            await runHostPythonAsync('async_write', {
                allowModelMutation: true
            });

            expect(observed).toEqual([
                ['sync_read', 'read-only plugin or skill execution'],
                ['async_read', 'read-only plugin or skill execution'],
                ['sync_write', null],
                ['async_write', null]
            ]);
        } finally {
            window.pyodide = originalPyodide;
        }
    });
});
