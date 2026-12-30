/**
 * A Python script’s edit session on a window of `structural-edits`: real
 * engine, model and recorder. Between `start` and `end` the “script” writes
 * to the model, as Pyodide’s proxies do, and may wait.
 */
jest.mock('../../js/change-bridge-init', () => ({
    getCommittedChangeRefreshPromise: () => Promise.resolve()
}));
const { openPythonEditContext } = require('../../js/python-ui-sync');
const {
    commitPythonExecutionSyntheticChanges
} = require('../../js/python-post-execution');
const { use } = require('./structural-edits');

/** The window’s font, as the font manager has it. */
function fontOf(win) {
    win.font ??= {
        get babelfontData() {
            return win.engine.getDocView();
        },
        get babelfontJson() {
            return JSON.stringify(win.engine.getDocView());
        },
        fontModel: win.model,
        syncJsonFromModel: () => {}
    };
    return win.font;
}

function useFont(win) {
    use(win);
    window.fontManager = {
        currentFont: fontOf(win),
        updateDirtyIndicator: () => {}
    };
}

function startScript(win, code = 'await something()') {
    useFont(win);
    const context = openPythonEditContext(code);
    return {
        context,
        /** What the script does until it waits or ends. */
        run(step) {
            useFont(win);
            return step(win.model);
        },
        end(outcome = { succeeded: true }) {
            useFont(win);
            commitPythonExecutionSyntheticChanges(
                fontOf(win),
                context,
                win.engine,
                outcome
            );
            context.releaseRecordingSuppression?.();
        }
    };
}

module.exports = { fontOf, startScript, useFont };
