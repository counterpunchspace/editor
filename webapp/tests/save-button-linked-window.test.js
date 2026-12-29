// Save in a linked window saves through the font's main window, which holds
// the file, its folder layout and the access to it.

const { editedState } = require('./helpers/document-state');

function unsavedState() {
    const state = editedState();
    state.changes.requireFullSave();
    return state;
}

/** A jQuery stand-in: every call returns itself; `ready` runs at once. */
function jqueryStub() {
    const chain = new Proxy(function () {}, {
        get: (_target, key) =>
            key === 'ready' ? (callback) => callback() : () => chain,
        apply: () => chain
    });
    return chain;
}

function mainWindow({ savesCleanly }) {
    const main = {
        windowRole: { isMainWindow: () => true },
        fontManager: {
            currentFont: {
                path: '/o/r/A.glyphspackage',
                documentState: unsavedState()
            }
        },
        saveButton: {
            handleSave: jest.fn(async () => {
                if (!savesCleanly) return 'failed';
                await main.fontManager.currentFont.documentState.runSave(
                    async () => true
                );
                return 'saved';
            })
        }
    };
    return main;
}

function linkedWindow(opener) {
    Object.defineProperty(window, 'opener', {
        value: opener,
        configurable: true
    });
    window.windowRole = {
        isLinkedWindow: () => true,
        isMainWindow: () => false
    };
    window.fontManager = {
        currentFont: {
            path: '/o/r/A.glyphspackage',
            sourcePlugin: { getId: () => 'memory' },
            documentState: unsavedState()
        },
        updateDirtyIndicator: jest.fn(async () => {}),
        hasUnsyncedChanges: () => true
    };
}

describe('Save in a linked window', () => {
    beforeAll(() => {
        global.$ = jqueryStub();
        require('../js/save-button');
    });

    afterEach(() => {
        delete window.windowRole;
        delete window.fontManager;
        delete window.glyphCanvas;
        Object.defineProperty(window, 'opener', {
            value: null,
            configurable: true
        });
    });

    test('saves through the main window and is clean afterwards', async () => {
        const main = mainWindow({ savesCleanly: true });
        linkedWindow(main);

        await window.saveButton.handleSave();

        expect(main.saveButton.handleSave).toHaveBeenCalledTimes(1);
        expect(window.fontManager.currentFont.documentState.isUnsaved).toBe(
            false
        );
        expect(
            window.fontManager.currentFont.documentState.changes.isEmpty
        ).toBe(true);
    });

    test('stays changed when the main window could not save', async () => {
        const main = mainWindow({ savesCleanly: false });
        linkedWindow(main);

        await window.saveButton.handleSave();

        expect(main.saveButton.handleSave).toHaveBeenCalledTimes(1);
        const { documentState } = window.fontManager.currentFont;
        expect(documentState.isUnsaved).toBe(true);
        expect(documentState.changes.isEmpty).toBe(false);
    });

    test('stays changed when the main window failed, clean as it reads', async () => {
        const main = mainWindow({ savesCleanly: false });
        main.fontManager.currentFont.documentState.matchSource();
        linkedWindow(main);

        await window.saveButton.handleSave();

        expect(window.fontManager.currentFont.documentState.isUnsaved).toBe(
            true
        );
    });

    test('stays changed when the main window got an edit while it saved', async () => {
        const main = mainWindow({ savesCleanly: true });
        const { documentState } = main.fontManager.currentFont;
        const save = main.saveButton.handleSave;
        main.saveButton.handleSave = async () => {
            const outcome = await save();
            documentState.noteChange();
            return outcome;
        };
        linkedWindow(main);

        await window.saveButton.handleSave();

        expect(window.fontManager.currentFont.documentState.isUnsaved).toBe(
            true
        );
    });

    test('finds the main window through another linked window', async () => {
        const main = mainWindow({ savesCleanly: true });
        const middle = {
            windowRole: { isMainWindow: () => false },
            opener: main
        };
        linkedWindow(middle);

        await window.saveButton.handleSave();

        expect(main.saveButton.handleSave).toHaveBeenCalledTimes(1);
    });

    test('a failed save says why', async () => {
        window.windowRole = { isLinkedWindow: () => false };
        window.fontManager = {
            currentFont: {
                path: '/o/r/A.glyphs',
                documentState: { isUnsaved: true },
                sourcePlugin: { getId: () => 'github', getIcon: () => '' },
                syncJsonFromModel: () => {},
                save: async () => {
                    throw new Error('tester can’t write to o/r.');
                }
            },
            hasUnsyncedChanges: () => true,
            updateDirtyIndicator: async () => {}
        };

        await window.saveButton.handleSave();

        expect(
            document.querySelector('.font-window-notice').textContent
        ).toContain('Couldn’t save: tester can’t write to o/r.');
    });

    test('a main window showing another font is not used', async () => {
        const main = mainWindow({ savesCleanly: true });
        main.fontManager.currentFont.path = '/o/r/Other.glyphs';
        linkedWindow(main);

        await window.saveButton.handleSave();

        expect(main.saveButton.handleSave).not.toHaveBeenCalled();
    });

    test('PM-401: handleSave() flushes pending keyboard preview and live kerning before syncing/saving non-cloud fonts', async () => {
        const order = [];
        let dirty = false;
        window.windowRole = { isLinkedWindow: () => false };
        window.glyphCanvas = {
            flushLiveKerningPreview: jest.fn(() => {
                order.push('flush-kerning');
            }),
            outlineEditor: {
                flushPendingKeyboardPreviewCommit: jest.fn(async () => {
                    order.push('flush-keyboard-start');
                    await Promise.resolve();
                    dirty = true;
                    order.push('flush-keyboard-done');
                })
            }
        };
        window.fontManager = {
            currentFontId: 'f1',
            currentFont: {
                path: '/local/Test.glyphs',
                documentState: { isUnsaved: false },
                sourcePlugin: { getId: () => 'memory', getIcon: () => '' },
                syncJsonFromModel: jest.fn(() => {
                    order.push('syncJsonFromModel');
                }),
                save: jest.fn(async () => {
                    order.push('save');
                })
            },
            hasUnsyncedChanges: () => dirty,
            updateDirtyIndicator: jest.fn(async () => {})
        };

        await window.saveButton.handleSave();

        expect(order).toEqual([
            'flush-kerning',
            'flush-keyboard-start',
            'flush-keyboard-done',
            'syncJsonFromModel',
            'save'
        ]);
    });
});
