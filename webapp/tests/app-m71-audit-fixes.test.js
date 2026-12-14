/**
 * Regression tests for Cycle 71 General App, Storage & UI audit fixes (AP-1..AP-5).
 */

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('AP-1 & AP-5: file-system-adapter.ts', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('AP-1: NativeAdapter.checkPermission clears pendingPermissionCheck after settling and on permission/directory changes', async () => {
        jest.doMock('idb-keyval', () => ({
            get: jest.fn(),
            set: jest.fn().mockResolvedValue(undefined),
            del: jest.fn().mockResolvedValue(undefined)
        }));
        jest.doMock('opfs-worker', () => ({
            createWorker: jest.fn()
        }));

        const { NativeAdapter } = require('../js/file-system-adapter');
        const adapter = new NativeAdapter('test-settings-handle');

        let currentPermission = 'prompt';
        const queryPermission = jest.fn(async () => currentPermission);
        const requestPermission = jest.fn(async () => {
            currentPermission = 'granted';
            return 'granted';
        });
        adapter.directoryHandle = {
            name: 'Settings',
            queryPermission,
            requestPermission
        };

        await expect(adapter.checkPermission()).resolves.toBe('prompt');
        expect(queryPermission).toHaveBeenCalledTimes(1);

        // After permission is granted, a subsequent checkPermission() must query
        // fresh state instead of returning the stale first promise forever.
        await expect(adapter.requestPermission()).resolves.toBe('granted');
        await expect(adapter.checkPermission()).resolves.toBe('granted');
        expect(queryPermission).toHaveBeenCalledTimes(2);

        // An in-flight checkPermission() must also be invalidated when
        // clearDirectory() runs so it does not linger for future calls.
        const inflight = deferred();
        queryPermission.mockImplementationOnce(() => inflight.promise);
        const stalePromise = adapter.checkPermission();
        await adapter.clearDirectory();
        await expect(adapter.checkPermission()).resolves.toBe('prompt');
        inflight.resolve('granted');
        await stalePromise;
    });

    test('AP-5: OPFSAdapter.getFS deduplicates concurrent cold-start createWorker calls and retries after failure', async () => {
        const firstWorker = deferred();
        const mockFs = {
            readFile: jest.fn().mockResolvedValue(new Uint8Array([1, 2, 3]))
        };
        const createWorker = jest
            .fn()
            .mockImplementationOnce(() => firstWorker.promise);

        jest.doMock('opfs-worker', () => ({ createWorker }));
        jest.doMock('idb-keyval', () => ({
            get: jest.fn(),
            set: jest.fn(),
            del: jest.fn()
        }));

        const { OPFSAdapter } = require('../js/file-system-adapter');
        const adapter = new OPFSAdapter('/user');

        const reads = [
            adapter.readFile('/a.ufo'),
            adapter.readFile('/b.ufo'),
            adapter.readFile('/c.ufo'),
            adapter.readFile('/d.ufo')
        ];

        expect(createWorker).toHaveBeenCalledTimes(1);
        firstWorker.resolve(mockFs);
        await Promise.all(reads);
        expect(createWorker).toHaveBeenCalledTimes(1);
        expect(mockFs.readFile).toHaveBeenCalledTimes(4);

        // Failed initialization must clear fsPromise so a subsequent call retries.
        const retryAdapter = new OPFSAdapter('/user');
        createWorker
            .mockRejectedValueOnce(new Error('worker boot failed'))
            .mockResolvedValueOnce(mockFs);
        await expect(retryAdapter.readFile('/x.ufo')).rejects.toThrow(
            'worker boot failed'
        );
        await expect(retryAdapter.readFile('/x.ufo')).resolves.toEqual(
            new Uint8Array([1, 2, 3])
        );
        expect(createWorker).toHaveBeenCalledTimes(3);
    });
});

describe('AP-2: AuthManager.checkAuthStatus request-epoch guard', () => {
    let originalAuthManager;
    let originalFetch;

    beforeEach(() => {
        jest.resetModules();
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        originalAuthManager = window.authManager;
        originalFetch = global.fetch;
        jest.doMock('../js/website-url', () => ({
            resolveWebsiteURL: jest.fn(() => 'https://counterpunch.space')
        }));
    });

    afterEach(() => {
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        window.authManager = originalAuthManager;
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test('stale 401 checkAuthStatus does not wipe a newer signed-in session or cookie', async () => {
        const bootFetch = deferred();
        global.fetch = jest
            .fn()
            .mockImplementationOnce(() => bootFetch.promise);

        require('../js/auth-manager');
        const authManager = window.authManager;
        // Finish boot check cleanly.
        bootFetch.resolve({
            ok: false,
            status: 401,
            json: async () => ({ error: 'not signed in' })
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Start a pre-login checkAuthStatus while a legacy cookie is present.
        document.cookie = 'session=legacy-cookie; Path=/';
        const stale401 = deferred();
        global.fetch.mockImplementationOnce(() => stale401.promise);
        const staleCheck = authManager.checkAuthStatus();

        // While staleCheck is in flight, a newer sign-in stores a fresh token
        // and authenticates.
        authManager.storeEditorSessionToken('fresh-session-token');
        global.fetch.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'fresh@counterpunch.test' },
                subscription: { isAdvanced: true },
                credits: { amountCents: 500 }
            })
        });
        await authManager.checkAuthStatus();
        expect(authManager.isAuthenticated()).toBe(true);
        expect(authManager.getUser()).toEqual({
            email: 'fresh@counterpunch.test'
        });

        // Now the stale 401 resolves — it must be ignored.
        stale401.resolve({
            ok: false,
            status: 401,
            json: async () => ({ error: 'stale 401' })
        });
        await staleCheck;

        expect(authManager.isAuthenticated()).toBe(true);
        expect(authManager.getUser()).toEqual({
            email: 'fresh@counterpunch.test'
        });
        expect(authManager.sessionToken).toBe('fresh-session-token');
        expect(document.cookie).toContain('editor_session=fresh-session-token');
    });

    test('stale 200 checkAuthStatus does not resurrect user after logout', async () => {
        global.fetch = jest.fn().mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'signedin@counterpunch.test' },
                subscription: null,
                credits: null
            })
        });

        require('../js/auth-manager');
        const authManager = window.authManager;
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Start a checkAuthStatus that will resolve 200 later.
        const stale200 = deferred();
        global.fetch.mockImplementationOnce(() => stale200.promise);
        const staleCheck = authManager.checkAuthStatus();

        // User logs out before staleCheck finishes.
        global.fetch.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({})
        });
        await authManager.logout();
        expect(authManager.isAuthenticated()).toBe(false);

        // Stale 200 arrives — must NOT resurrect the signed-out user.
        stale200.resolve({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'signedin@counterpunch.test' },
                subscription: null,
                credits: null
            })
        });
        await staleCheck;

        expect(authManager.isAuthenticated()).toBe(false);
        expect(authManager.getUser()).toBeNull();
    });
});

describe('AP-3: showSaveAsDialog async state & cancelled cloud save guards', () => {
    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        localStorage.clear();
        window.fontManager = {
            currentFont: {
                name: 'TestFont',
                path: '/TestFont.glyphs',
                sourcePlugin: { getId: () => 'memory' }
            }
        };
        window.authManager = {
            isAuthenticated: () => true,
            lastAuthCheckUnreachable: false
        };
    });

    afterEach(() => {
        document.body.innerHTML = '';
        localStorage.clear();
        delete window.fontManager;
        delete window.authManager;
        jest.dontMock('../js/filesystem-plugins/registry');
        jest.dontMock('../js/font-files');
        jest.restoreAllMocks();
    });

    test('does not close or persist destination when saveToCloud returns false', async () => {
        const handleSaveAs = jest.fn().mockResolvedValue(false);
        const cloudPlugin = {
            getId: () => 'cloud',
            isVisibleInUI: () => true,
            checkEligibility: jest.fn().mockResolvedValue({
                cloudHostingEnabled: true,
                maxFontsOwned: 10,
                fontsOwnedCount: 1
            }),
            getSaveAsBlocker: jest.fn().mockResolvedValue(null),
            getCurrentSaveAsWarningState: jest.fn().mockResolvedValue(null),
            handleSaveAs
        };
        const githubPlugin = {
            getId: () => 'github',
            saveAvailability: jest
                .fn()
                .mockResolvedValue({ available: false, note: 'Not connected' }),
            repositoriesForSave: jest.fn().mockResolvedValue([]),
            foldersOf: jest.fn().mockResolvedValue([])
        };
        const memoryPlugin = {
            getId: () => 'memory',
            getAdapter: () => ({
                fileExists: jest.fn().mockResolvedValue(false)
            })
        };

        jest.doMock('../js/filesystem-plugins/registry', () => ({
            pluginRegistry: {
                get: (id) =>
                    id === 'cloud'
                        ? cloudPlugin
                        : id === 'github'
                          ? githubPlugin
                          : id === 'memory'
                            ? memoryPlugin
                            : null
            }
        }));
        jest.doMock('../js/font-files', () => ({
            isPartiallyLoadedFont: () => false,
            saveCurrentFontAs: jest.fn().mockResolvedValue(undefined),
            syncEditorFileStateFromCurrentFont: jest.fn()
        }));

        const {
            showSaveAsDialog
        } = require('../js/font-windows/save-as-dialog');

        window.fontManager = {
            currentFont: {
                name: 'TestFont',
                path: '/TestFont.glyphs',
                sourcePlugin: { getId: () => 'memory' }
            }
        };

        await showSaveAsDialog({ destination: 'cloud' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        const go = document.querySelector('[data-go]');
        expect(go).not.toBeNull();
        expect(go.disabled).toBe(false);

        go.click();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(handleSaveAs).toHaveBeenCalledTimes(1);
        // Dialog must stay open and not persist 'cloud' as last destination.
        expect(document.querySelector('.font-window-save-as')).not.toBeNull();
        expect(localStorage.getItem('saveAsLastDestination')).toBeNull();
        // Clean up the open dialog so module `open` flag resets.
        document.querySelector('[data-close]').click();
    });

    test('late cloud/github resolution does not overwrite manual choice or re-enable Submit mid-save', async () => {
        const cloudCheck = deferred();
        const saveDeferred = deferred();
        const foldersOf = jest.fn().mockResolvedValue([]);

        const cloudPlugin = {
            getId: () => 'cloud',
            isVisibleInUI: () => true,
            checkEligibility: jest.fn(() => cloudCheck.promise),
            getSaveAsBlocker: jest.fn().mockResolvedValue(null),
            getCurrentSaveAsWarningState: jest.fn().mockResolvedValue(null),
            handleSaveAs: jest.fn().mockResolvedValue(true)
        };
        const githubPlugin = {
            getId: () => 'github',
            saveAvailability: jest
                .fn()
                .mockResolvedValue({ available: true, note: 'Ready' }),
            repositoriesForSave: jest
                .fn()
                .mockResolvedValue([{ owner: 'acme', repo: 'fonts' }]),
            foldersOf
        };
        const memoryPlugin = {
            getId: () => 'memory',
            getAdapter: () => ({
                fileExists: jest.fn().mockResolvedValue(false)
            })
        };

        jest.doMock('../js/filesystem-plugins/registry', () => ({
            pluginRegistry: {
                get: (id) =>
                    id === 'cloud'
                        ? cloudPlugin
                        : id === 'github'
                          ? githubPlugin
                          : id === 'memory'
                            ? memoryPlugin
                            : null
            }
        }));
        jest.doMock('../js/font-files', () => ({
            isPartiallyLoadedFont: () => false,
            saveCurrentFontAs: jest.fn(() => saveDeferred.promise),
            syncEditorFileStateFromCurrentFont: jest.fn()
        }));

        const {
            showSaveAsDialog
        } = require('../js/font-windows/save-as-dialog');

        // Start from a cloud font so defaultDestination() would switch to 'cloud'
        // once cloudCheck resolves.
        window.fontManager = {
            currentFont: {
                name: 'TestFont',
                path: '/TestFont.glyphs',
                sourcePlugin: { getId: () => 'cloud' }
            }
        };

        await showSaveAsDialog();

        // Before cloudCheck settles, user explicitly chooses Browser storage
        // and clicks Save.
        const browserBtn = document.querySelector('[data-dest="browser"]');
        const go = document.querySelector('[data-go]');
        browserBtn.click();
        expect(browserBtn.classList.contains('is-selected')).toBe(true);

        go.click();
        expect(go.disabled).toBe(true);

        // Now cloudCheck resolves while the browser save is still in flight.
        cloudCheck.resolve({
            cloudHostingEnabled: true,
            maxFontsOwned: 10,
            fontsOwnedCount: 1
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        // User's manual destination choice must be preserved and Submit must
        // stay disabled while saving is in flight.
        expect(browserBtn.classList.contains('is-selected')).toBe(true);
        expect(go.disabled).toBe(true);

        saveDeferred.resolve(undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
});

describe('AP-4: script-editor.ts async file-session & Save As rollback guards', () => {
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
            <button id="script-file-reload-btn"></button>
            <span id="script-file-modified-indicator"></span>
        `;

        let editorValue = '';
        const sessionListeners = {};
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
                    sessionListeners[event] = cb;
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
        window.alert = originalAlert;
        window.confirm = originalConfirm;
        window.matchMedia = originalMatchMedia;
        jest.dontMock('../js/filesystem-plugins');
        jest.dontMock('../js/settings-folder');
        jest.dontMock('../js/folder-permissions-dialog');
        jest.restoreAllMocks();
    });

    test('stale startFileWatcher does not leak an interval after newFile() and failed Save As restores previous path', async () => {
        const fileInfoDeferred = deferred();
        let getHandleCalls = 0;
        const mockAdapter = {
            hasDirectory: jest.fn(() => true),
            readFile: jest
                .fn()
                .mockResolvedValue(new TextEncoder().encode('# script A\n')),
            writeFile: jest
                .fn()
                .mockRejectedValue(new Error('disk write failed')),
            getHandleAtPath: jest.fn(() => {
                getHandleCalls += 1;
                if (getHandleCalls === 1) {
                    return fileInfoDeferred.promise;
                }
                return Promise.resolve({
                    getFile: async () => ({ lastModified: 1000 })
                });
            })
        };

        const mockSettingsFolder = {
            initialize: jest.fn().mockResolvedValue(true),
            isReady: jest.fn().mockResolvedValue(true),
            hasFolder: jest.fn(() => true),
            getAdapter: jest.fn(() => mockAdapter),
            showOpenFilePicker: jest.fn().mockResolvedValue(null),
            showSaveFilePicker: jest
                .fn()
                .mockResolvedValue('/Scripts/target.py')
        };

        jest.doMock('../js/filesystem-plugins', () => ({
            pluginRegistry: { get: jest.fn(() => null) }
        }));
        jest.doMock('../js/settings-folder', () => ({
            settingsFolder: mockSettingsFolder,
            SETTINGS_FOLDER_SOURCE_ID: 'settings'
        }));
        jest.doMock('../js/folder-permissions-dialog', () => ({
            getFolderSetupCalloutHtml: jest.fn(() => ''),
            isSettingsFolderReadySync: jest.fn(() => true),
            openFolderPermissionsDialog: jest.fn()
        }));

        const setIntervalSpy = jest.spyOn(window, 'setInterval');

        require('../js/script-editor');

        // Start opening /Scripts/a.py — it will pause inside startFileWatcher()
        // awaiting getHandleAtPath (fileInfoDeferred).
        const openPromise = window.scriptEditor.openFile(
            '/Scripts/a.py',
            'settings'
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        // While startFileWatcher is awaiting fileInfoDeferred, user creates a
        // new untitled file (calling stopFileWatcher).
        await window.scriptEditor.newFile();
        expect(window.scriptEditor.currentFilePath).toBeNull();

        // Now fileInfoDeferred resolves — the stale startFileWatcher MUST NOT
        // install a leaked polling interval.
        fileInfoDeferred.resolve({
            getFile: async () => ({ lastModified: 1000 })
        });
        await openPromise;
        expect(setIntervalSpy).not.toHaveBeenCalled();

        // Now open /Scripts/original.py cleanly and attempt Save As to
        // /Scripts/target.py where writeFile fails.
        await window.scriptEditor.openFile('/Scripts/original.py', 'settings');
        expect(window.scriptEditor.currentFilePath).toBe(
            '/Scripts/original.py'
        );

        const saved = await window.scriptEditor.saveAs();
        expect(saved).toBe(false);
        // currentFilePath must be restored to /Scripts/original.py, not left on /Scripts/target.py.
        expect(window.scriptEditor.currentFilePath).toBe(
            '/Scripts/original.py'
        );
    });
});
