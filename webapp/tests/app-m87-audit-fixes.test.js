/**
 * Cycle 87 General App Audit Fixes (AP-1 – AP-2):
 * - AP-1 (P1): Single-file `saveCurrentFontAsIn` (`webapp/js/font-files.ts`)
 *   must not mutate `currentFont` identity/handles before `plugin.afterSave()`
 *   (and `getFileHandle` on disk) succeeds, so cancelling or failing GitHub
 *   Save As leaves the active font intact.
 * - AP-2 (P2): `script-editor.ts` `checkForExternalChanges()` must check
 *   `fileSessionId` after `await getFileInfo()`, so an in-flight poll from a
 *   previously opened script cannot stop or corrupt the newly opened script’s
 *   file watcher.
 */

const { OpenedFont } = require('../js/font-manager');
const { saveCurrentFontAs } = require('../js/font-files');
const { FilesystemPlugin } = require('../js/filesystem-plugins');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

class StubFilesystemPlugin extends FilesystemPlugin {
    constructor(id, { afterSaveImpl } = {}) {
        super();
        this._id = id;
        this.writes = [];
        this.afterSave = jest.fn(afterSaveImpl || (async () => undefined));
    }

    getId() {
        return this._id;
    }

    getName() {
        return this._id;
    }

    getAdapter() {
        return {
            writeFile: jest.fn(async (path, content) => {
                this.writes.push({ path, content });
            }),
            getFileHandle: jest.fn(async () => null)
        };
    }
}

describe('AP-1: saveCurrentFontAsIn preserves currentFont when afterSave fails', () => {
    let origFontManager;
    let origCloudPlugin;

    beforeEach(() => {
        origFontManager = window.fontManager;
        origCloudPlugin = window.cloudPlugin;
    });

    afterEach(() => {
        window.fontManager = origFontManager;
        window.cloudPlugin = origCloudPlugin;
        jest.restoreAllMocks();
    });

    test('cancelled afterSave (AbortError) leaves currentFont path, sourcePlugin, handles, folderSource, and hash intact', async () => {
        const disconnectFromRoom = jest.fn();
        window.cloudPlugin = { disconnectFromRoom };

        const cloudSource = new StubFilesystemPlugin('cloud');
        const githubTarget = new StubFilesystemPlugin('github', {
            afterSaveImpl: async () => {
                throw new DOMException('Save cancelled', 'AbortError');
            }
        });

        const fakeFileHandle = { kind: 'file', name: 'Orig.babelfont' };
        const fakeDirHandle = { kind: 'directory', name: 'OrigDir' };
        const fakeFolderSource = { format: 'ufo' };

        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'cloud://asset-abc',
            cloudSource
        );
        font.fileHandle = fakeFileHandle;
        font.directoryHandle = fakeDirHandle;
        font.folderSource = fakeFolderSource;
        font.sourceFileHash = 'orig-hash-123';
        font.glyphsSaveVersion = 3;
        font.documentState.changes.recordEntries([{ path: 'note' }]);

        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => false,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await expect(
            saveCurrentFontAs(githubTarget, '/owner/repo/Copy.babelfont', {
                exists: false,
                glyphsVersion: 4
            })
        ).rejects.toThrow('Save cancelled');

        expect(font.path).toBe('cloud://asset-abc');
        expect(font.sourcePlugin).toBe(cloudSource);
        expect(font.fileHandle).toBe(fakeFileHandle);
        expect(font.directoryHandle).toBe(fakeDirHandle);
        expect(font.folderSource).toBe(fakeFolderSource);
        expect(font.sourceFileHash).toBe('orig-hash-123');
        expect(font.glyphsSaveVersion).toBe(3);
        expect(font.documentState.changes.isEmpty).toBe(false);
        expect(disconnectFromRoom).not.toHaveBeenCalled();
    });

    test('network error in afterSave leaves currentFont intact, and subsequent successful Save As updates it', async () => {
        const disconnectFromRoom = jest.fn();
        window.cloudPlugin = { disconnectFromRoom };

        const cloudSource = new StubFilesystemPlugin('cloud');
        const failingGithub = new StubFilesystemPlugin('github', {
            afterSaveImpl: async () => {
                throw new Error('GitHub API 503');
            }
        });
        const succeedingGithub = new StubFilesystemPlugin('github');

        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'cloud://asset-xyz',
            cloudSource
        );
        font.sourceFileHash = 'orig-hash-xyz';

        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => false,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await expect(
            saveCurrentFontAs(failingGithub, '/owner/repo/Fail.babelfont', {
                exists: false
            })
        ).rejects.toThrow('GitHub API 503');

        expect(font.path).toBe('cloud://asset-xyz');
        expect(font.sourcePlugin).toBe(cloudSource);
        expect(font.sourceFileHash).toBe('orig-hash-xyz');
        expect(disconnectFromRoom).not.toHaveBeenCalled();

        await saveCurrentFontAs(succeedingGithub, '/owner/repo/Ok.babelfont', {
            exists: false
        });

        expect(font.path).toBe('/owner/repo/Ok.babelfont');
        expect(font.sourcePlugin).toBe(succeedingGithub);
        expect(font.sourceFileHash).not.toBe('orig-hash-xyz');
        expect(disconnectFromRoom).toHaveBeenCalledTimes(1);
    });
});

describe('AP-2: script-editor.ts checkForExternalChanges guards against stale fileSessionId', () => {
    let originalAce;
    let originalScriptEditor;
    let originalAlert;
    let originalConfirm;
    let originalMatchMedia;

    beforeEach(() => {
        jest.resetModules();
        localStorage.clear();
        localStorage.setItem('pythonScript', '# New Python script\n');
        localStorage.setItem(
            'pythonScriptSavedContent',
            '# New Python script\n'
        );
        originalAce = window.ace;
        originalScriptEditor = window.scriptEditor;
        originalAlert = window.alert;
        originalConfirm = window.confirm;
        originalMatchMedia = window.matchMedia;
        window.alert = jest.fn();
        window.confirm = jest.fn(() => true);
        window.matchMedia = jest.fn(() => ({ matches: false }));

        document.body.innerHTML = `
            <div id="view-scripts"></div>
            <div id="script-editor"></div>
            <button id="run-script-btn"></button>
            <button id="script-file-btn"></button>
            <button id="script-file-reload-btn" style="display: none;"></button>
            <span id="script-file-modified-indicator"></span>
        `;

        let editorValue = '';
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
                on: jest.fn(),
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
        window.alert = originalAlert;
        window.confirm = originalConfirm;
        window.matchMedia = originalMatchMedia;
        jest.dontMock('../js/filesystem-plugins');
        jest.dontMock('../js/settings-folder');
        jest.dontMock('../js/folder-permissions-dialog');
        jest.restoreAllMocks();
    });

    function setupScriptEditorWithMockAdapter(mockAdapter) {
        const mockSettingsFolder = {
            initialize: jest.fn().mockResolvedValue(true),
            isReady: jest.fn().mockResolvedValue(true),
            hasFolder: jest.fn(() => true),
            getAdapter: jest.fn(() => mockAdapter),
            showOpenFilePicker: jest.fn().mockResolvedValue(null),
            showSaveFilePicker: jest.fn().mockResolvedValue(null)
        };

        jest.doMock('../js/filesystem-plugins', () => ({
            pluginRegistry: { get: jest.fn(() => null) }
        }));
        jest.doMock('../js/settings-folder', () => ({
            settingsFolder: mockSettingsFolder,
            SETTINGS_FOLDER_SOURCE_ID: 'settings',
            SETTINGS_FOLDER_PATHS: {
                SCRIPTS: '/Scripts',
                PLUGINS: '/Plugins',
                METADATA: '/Metadata',
                GLYPHDATA: '/GlyphData'
            }
        }));
        jest.doMock('../js/folder-permissions-dialog', () => ({
            getFolderSetupCalloutHtml: jest.fn(() => ''),
            isSettingsFolderReadySync: jest.fn(() => true),
            openFolderPermissionsDialog: jest.fn()
        }));

        const intervals = [];
        let nextId = 100;
        const setIntervalSpy = jest
            .spyOn(window, 'setInterval')
            .mockImplementation((fn) => {
                const id = nextId++;
                intervals.push({ id, fn });
                return id;
            });
        const clearIntervalSpy = jest
            .spyOn(window, 'clearInterval')
            .mockImplementation(() => {});

        require('../js/script-editor');
        return { intervals, setIntervalSpy, clearIntervalSpy };
    }

    test('stale null getFileInfo from Script A does not stop Script B’s active watcher', async () => {
        const stalePollDeferred = deferred();
        let deferNextAPoll = false;

        const mockAdapter = {
            hasDirectory: jest.fn(() => true),
            readFile: jest.fn(async (path) =>
                new TextEncoder().encode(`# content of ${path}\n`)
            ),
            getHandleAtPath: jest.fn((path) => {
                if (path === '/Scripts/a.py') {
                    if (deferNextAPoll) {
                        deferNextAPoll = false;
                        return stalePollDeferred.promise;
                    }
                    return Promise.resolve({
                        getFile: async () => ({ lastModified: 1000 })
                    });
                }
                return Promise.resolve({
                    getFile: async () => ({ lastModified: 2000 })
                });
            }),
            scanDirectory: jest.fn(async () => ({}))
        };

        const { intervals, clearIntervalSpy } =
            setupScriptEditorWithMockAdapter(mockAdapter);

        await window.scriptEditor.openFile('/Scripts/a.py', 'settings');
        expect(intervals).toHaveLength(1);
        const pollA = intervals[0].fn;

        // Fire Script A’s poll — it pauses awaiting stalePollDeferred.
        deferNextAPoll = true;
        const stalePollPromise = pollA();

        // Switch to Script B while Script A’s poll is still in flight.
        await window.scriptEditor.openFile('/Scripts/b.py', 'settings');
        expect(intervals).toHaveLength(2);
        const scriptBIntervalId = intervals[1].id;
        clearIntervalSpy.mockClear();

        // Script A’s stale poll now resolves with null (missing file).
        stalePollDeferred.resolve(null);
        await stalePollPromise;

        // Script B’s active watcher must NOT have been stopped.
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(scriptBIntervalId);
    });

    test('stale newer mtime from Script A does not trigger reload or external-change badge on Script B', async () => {
        const stalePollDeferred = deferred();
        let deferNextAPoll = false;

        const mockAdapter = {
            hasDirectory: jest.fn(() => true),
            readFile: jest.fn(async (path) =>
                new TextEncoder().encode(`# content of ${path}\n`)
            ),
            getHandleAtPath: jest.fn((path) => {
                if (path === '/Scripts/a.py') {
                    if (deferNextAPoll) {
                        deferNextAPoll = false;
                        return stalePollDeferred.promise;
                    }
                    return Promise.resolve({
                        getFile: async () => ({ lastModified: 1000 })
                    });
                }
                return Promise.resolve({
                    getFile: async () => ({ lastModified: 2000 })
                });
            }),
            scanDirectory: jest.fn(async () => ({}))
        };

        const { intervals } = setupScriptEditorWithMockAdapter(mockAdapter);

        await window.scriptEditor.openFile('/Scripts/a.py', 'settings');
        const pollA = intervals[0].fn;

        deferNextAPoll = true;
        const stalePollPromise = pollA();

        await window.scriptEditor.openFile('/Scripts/b.py', 'settings');
        const readCallsBeforeStaleResolve =
            mockAdapter.readFile.mock.calls.length;

        // Script A’s stale poll resolves with an mtime newer than Script B’s (9999 > 2000).
        stalePollDeferred.resolve({
            getFile: async () => ({ lastModified: 9999 })
        });
        await stalePollPromise;

        // Script B must NOT have been reloaded or flagged as externally modified.
        expect(mockAdapter.readFile).toHaveBeenCalledTimes(
            readCallsBeforeStaleResolve
        );
        const reloadBtn = document.getElementById('script-file-reload-btn');
        expect(reloadBtn.style.display).toBe('none');
    });
});
