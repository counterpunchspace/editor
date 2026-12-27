/**
 * Regression tests for Script Editor initial/modified indicator state.
 */

describe('script-editor.ts modified indicator state', () => {
    let originalAce;
    let originalScriptEditor;
    let originalMatchMedia;
    let editorValue;
    let changeHandler;

    function initScriptEditor(plugin = null) {
        jest.isolateModules(() => {
            if (plugin) {
                const { pluginRegistry } = require('../js/filesystem-plugins');
                jest.spyOn(pluginRegistry, 'get').mockReturnValue(plugin);
            }
            jest.doMock('../js/settings-folder', () => ({
                SETTINGS_FOLDER_PATHS: {
                    scripts: '/Scripts',
                    filters: '/Filters'
                },
                SETTINGS_FOLDER_SOURCE_ID: 'settings',
                settingsFolder: {
                    initialize: jest.fn().mockResolvedValue(true),
                    isReady: jest.fn().mockResolvedValue(false),
                    getAdapter: jest.fn(() => null)
                }
            }));
            jest.doMock('../js/folder-permissions-dialog', () => ({
                getFolderSetupCalloutHtml: jest.fn(() => ''),
                isSettingsFolderReadySync: jest.fn(() => false),
                openFolderPermissionsDialog: jest.fn()
            }));
            require('../js/script-editor.ts');
        });
    }

    function simulateUserEdit(nextValue) {
        editorValue = nextValue;
        changeHandler?.();
    }

    beforeEach(() => {
        jest.resetModules();
        localStorage.clear();
        editorValue = '';
        changeHandler = null;

        originalAce = window.ace;
        originalScriptEditor = window.scriptEditor;
        originalMatchMedia = window.matchMedia;
        window.matchMedia = jest.fn(() => ({ matches: false }));

        document.body.innerHTML = `
            <div id="view-scripts"></div>
            <div id="script-editor"></div>
            <button id="run-script-btn"></button>
            <button id="script-file-btn"></button>
            <button id="script-file-reload-btn" style="display: none;"></button>
            <span id="script-file-modified-indicator" style="display: none;"></span>
        `;

        const mockEditor = {
            setTheme: jest.fn(),
            setOptions: jest.fn(),
            setValue: jest.fn((val) => {
                editorValue = val;
            }),
            getValue: jest.fn(() => editorValue),
            getCursorPosition: jest.fn(() => ({ row: 0, column: 0 })),
            moveCursorToPosition: jest.fn(),
            clearSelection: jest.fn(),
            focus: jest.fn(),
            container: document.getElementById('script-editor'),
            renderer: {
                $cursorLayer: { element: document.createElement('div') },
                on: jest.fn()
            },
            session: {
                setMode: jest.fn(),
                on: jest.fn((event, cb) => {
                    if (event === 'change') {
                        changeHandler = cb;
                    }
                }),
                getScrollTop: jest.fn(() => 0),
                setScrollTop: jest.fn(),
                getDocument: jest.fn(() => ({
                    indexToPosition: () => ({ row: 0, column: 0 }),
                    replace: jest.fn()
                }))
            },
            commands: {
                addCommand: jest.fn(),
                removeCommand: jest.fn()
            }
        };

        window.ace = {
            edit: jest.fn(() => mockEditor),
            require: jest.fn()
        };
    });

    afterEach(() => {
        document.body.innerHTML = '';
        localStorage.clear();
        window.ace = originalAce;
        window.scriptEditor = originalScriptEditor;
        window.matchMedia = originalMatchMedia;
        jest.dontMock('../js/settings-folder');
        jest.dontMock('../js/folder-permissions-dialog');
        jest.restoreAllMocks();
    });

    test('hides modified indicator on fresh load with default empty script and shows it after a user edit', () => {
        initScriptEditor();

        const indicator = document.getElementById(
            'script-file-modified-indicator'
        );
        expect(window.scriptEditor.editor.getValue()).toBe(
            '# Write your Python script here...\n'
        );
        expect(window.scriptEditor.isModified).toBe(false);
        expect(indicator.style.display).toBe('none');

        simulateUserEdit('# Write your Python script here...\nprint("hi")\n');
        expect(window.scriptEditor.isModified).toBe(true);
        expect(indicator.style.display).toBe('inline');

        simulateUserEdit('# Write your Python script here...\n');
        expect(window.scriptEditor.isModified).toBe(false);
        expect(indicator.style.display).toBe('none');
    });

    test('shows modified indicator on reload when an untitled script has unsaved user edits', () => {
        localStorage.setItem('pythonScript', 'print("edited")\n');

        initScriptEditor();

        const indicator = document.getElementById(
            'script-file-modified-indicator'
        );
        expect(window.scriptEditor.isModified).toBe(true);
        expect(indicator.style.display).toBe('inline');

        simulateUserEdit('# Write your Python script here...\n');
        expect(window.scriptEditor.isModified).toBe(false);
        expect(indicator.style.display).toBe('none');
    });

    test('hides modified indicator on reload with the New script template', () => {
        localStorage.setItem('pythonScript', '# New Python script\n');

        initScriptEditor();

        const indicator = document.getElementById(
            'script-file-modified-indicator'
        );
        expect(window.scriptEditor.isModified).toBe(false);
        expect(indicator.style.display).toBe('none');
    });

    test('PM-14: text typed while the file is written stays modified', async () => {
        let finishWrite;
        let written;
        initScriptEditor({
            getAdapter: () => ({
                readFile: async () => 'print(1)',
                writeFile: async (_path, data) => {
                    written =
                        typeof data === 'string'
                            ? data
                            : new TextDecoder().decode(data);
                    await new Promise((resolve) => (finishWrite = resolve));
                },
                scanDirectory: async () => ({}),
                fileExists: async () => true
            }),
            isReady: () => true
        });
        await window.scriptEditor.openFile('/a.py', 'memory');
        simulateUserEdit('print(2)');
        const saving = window.scriptEditor.save();
        while (!finishWrite) await new Promise((r) => setTimeout(r, 0));
        simulateUserEdit('print(3)');
        finishWrite();
        expect(await saving).toBe(true);
        expect(written).toBe('print(2)');
        expect(window.scriptEditor.isModified).toBe(true);
    });
});
