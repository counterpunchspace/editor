/**
 * Python itself (Pyodide, in Node) with the font model the app gives it, on
 * a window of `structural-edits`. Scripts run through the app’s own wrapper,
 * hooks and `fonteditor.py`.
 */
const fs = require('fs');
const path = require('path');
const { getRustDocBackend } = require('../../js/rust-doc-store');
const { useFont } = require('./python-script');

const ROOT = path.join(__dirname, '../../..');
const MODEL = path.join(ROOT, 'counterpunch-py/python/counterpunch');

/** One interpreter for a test file; it takes seconds to start. */
async function startPython() {
    // Jest’s modules can’t import; Node’s own can.
    const { createRequire } = process.getBuiltinModule('module');
    const { loadPyodide } = createRequire(__filename)('pyodide');
    const python = await loadPyodide({ jsglobals: window });
    const site = `/lib/python${python.runPython(
        'import sys; f"{sys.version_info[0]}.{sys.version_info[1]}"'
    )}/site-packages/counterpunch`;
    python.FS.mkdirTree(site);
    for (const name of fs.readdirSync(MODEL))
        if (name.endsWith('.py') && name !== '__init__.py')
            python.FS.writeFile(
                `${site}/${name}`,
                fs.readFileSync(path.join(MODEL, name), 'utf8')
            );
    python.FS.writeFile(`${site}/__init__.py`, '');
    python.runPython(
        fs.readFileSync(path.join(ROOT, 'webapp/py/fonteditor.py'), 'utf8')
    );
    window.pyodide = python;
    // As `registerRustDocBackend` does in a browser.
    window[Symbol.for('counterpunch.rustDocBackend')] = getRustDocBackend();
    require('../../js/python-ui-sync');
    require('../../js/python-post-execution');
    require('../../js/python-execution-wrapper');
    window.dispatchEvent(new CustomEvent('pyodideLoaded'));
    return python;
}

/**
 * Runs `code` on the window’s font, as the console does. The script can wait
 * for the test: `await meanwhile("name")` runs that step of `steps`.
 */
async function runScript(win, code, steps = {}) {
    useFont(win);
    window.meanwhile = async (name) => {
        // Like a packet: in a task of its own.
        await new Promise((resolve) => setTimeout(resolve));
        await steps[name]();
        useFont(win);
    };
    return window.pyodide.runPythonAsync(`from js import meanwhile\n${code}`);
}

module.exports = { runScript, startPython };
