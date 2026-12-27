jest.resetModules();
const realHostPython = jest.requireActual('../js/skills/host-python.ts');
jest.mock('../js/skills/host-python', () => ({
    isPyodideEnvironmentReady: jest.fn(() => true),
    runHostPython: jest.fn(() => 'null'),
    runHostPythonAsync: jest.fn(async () => '[]'),
    waitForPyodide: jest.fn(async () => {})
}));
jest.mock('../js/glyph-data', () => ({
    glyphDataIndex: {
        ensureReady: jest.fn(async () => {}),
        getGlyphDataForUnicode: jest.fn(() => null),
        getGlyphDataForName: jest.fn(() => null)
    }
}));

const {
    isPyodideEnvironmentReady,
    runHostPython,
    runHostPythonAsync
} = require('../js/skills/host-python');
const { SkillManager } = require('../js/skills/skill-manager.ts');

// Adding the Arabic skill’s glyphs asked for the anchors of `uni0627.fina`,
// a name with no writing script, and the Python failed with
// “NameError: name 'null' is not defined”.
test('a glyph name without a writing script gives valid Python', async () => {
    const manager = new SkillManager();
    manager.ready = Promise.resolve();
    await manager.anchorsFor('uni0627.fina');
    const python = runHostPythonAsync.mock.calls.at(-1)[0];
    expect(python).toContain('builtins._cp_skill_for(json.loads("null"))');
    expect(python).not.toMatch(/(?<!")\bnull\b(?!")/);
});

test('recipeSync and kerningGroupsSync do not invoke Python before wheels are ready', () => {
    runHostPython.mockClear();
    isPyodideEnvironmentReady.mockReturnValueOnce(false);
    const manager = new SkillManager();
    expect(manager.recipeSync(0x1eac)).toBeNull();
    isPyodideEnvironmentReady.mockReturnValueOnce(false);
    expect(
        manager.kerningGroupsSync([{ name: 'A', codepoints: [0x41] }])
    ).toEqual({});
    expect(runHostPython).not.toHaveBeenCalled();
});

test('waitForPyodide awaits ensurePyodideReady even when window.pyodide is already set', async () => {
    const prevPyodide = window.pyodide;
    const prevEnsure = window.ensurePyodideReady;
    const prevReady = window.__pyodideEnvironmentReady;
    try {
        window.pyodide = { runPython: jest.fn() };
        delete window.__pyodideEnvironmentReady;
        let resolveWheels;
        const wheelsDone = new Promise((resolve) => {
            resolveWheels = resolve;
        });
        const ensureSpy = jest.fn(async () => {
            await wheelsDone;
            window.__pyodideEnvironmentReady = true;
            return window.pyodide;
        });
        window.ensurePyodideReady = ensureSpy;

        expect(realHostPython.isPyodideEnvironmentReady()).toBe(false);
        let settled = false;
        const waiting = realHostPython.waitForPyodide().then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(ensureSpy).toHaveBeenCalledTimes(1);
        expect(settled).toBe(false);

        resolveWheels();
        await waiting;
        expect(settled).toBe(true);
        expect(realHostPython.isPyodideEnvironmentReady()).toBe(true);
    } finally {
        window.pyodide = prevPyodide;
        window.ensurePyodideReady = prevEnsure;
        window.__pyodideEnvironmentReady = prevReady;
    }
});
