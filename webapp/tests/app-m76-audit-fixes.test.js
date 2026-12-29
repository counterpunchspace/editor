/**
 * @jest-environment jsdom
 */
/**
 * Cycle 76 General App audit regression tests (AP-1 through AP-5).
 */

async function flushMicrotasks(turns = 10) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function jqueryStub() {
    const chain = new Proxy(function () {}, {
        get: (_target, key) =>
            key === 'ready' ? (callback) => callback() : () => chain,
        apply: () => chain
    });
    return chain;
}

describe('Cycle 76 General App audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
        document.body.innerHTML = '';
        localStorage.clear();
        delete window.saveButton;
        delete window.saveFontAs;
        delete window.fontManager;
        delete window.windowRole;
        delete window.pyodide;
        delete window.ensurePyodideReady;
        delete window.term;
        delete window.runPythonScriptDialog;
        delete window.pluginRegistry;
        delete window.stateManager;
        delete window.isTestMode;
        delete window.isDevelopment;
        delete window.authManager;
        delete window.cloudPlugin;
        delete global.$;
    });

    describe('AP-1: SaveButton.handleSave() routes in-place vs Save As correctly', () => {
        function setupSaveButton(currentFont) {
            global.$ = jqueryStub();
            window.windowRole = {
                isLinkedWindow: () => false,
                isMainWindow: () => true
            };
            window.saveFontAs = jest.fn(async () => {});
            window.fontManager = {
                currentFont,
                currentFontId: 'font-1',
                hasUnsyncedChanges: () => true,
                updateDirtyIndicator: jest.fn(async () => {})
            };
            require('../js/save-button');
        }

        test('saves a disk .ufo folder source in place without opening Save As', async () => {
            const save = jest.fn(async () => {});
            setupSaveButton({
                path: '/MyFont.ufo',
                name: 'MyFont.ufo',
                documentState: { isUnsaved: true },
                fileHandle: undefined,
                folderSource: { format: 'ufo' },
                sourcePlugin: { getId: () => 'disk', getIcon: () => '' },
                syncJsonFromModel: jest.fn(),
                save
            });

            await window.saveButton.handleSave();

            expect(window.saveFontAs).not.toHaveBeenCalled();
            expect(save).toHaveBeenCalledTimes(1);
        });

        test('saves a Browser storage (memory) font in place without opening Save As', async () => {
            const save = jest.fn(async () => {});
            setupSaveButton({
                path: '/MyFont.glyphs',
                name: 'MyFont.glyphs',
                documentState: { isUnsaved: true },
                fileHandle: undefined,
                folderSource: undefined,
                sourcePlugin: { getId: () => 'memory', getIcon: () => '' },
                syncJsonFromModel: jest.fn(),
                save
            });

            await window.saveButton.handleSave();

            expect(window.saveFontAs).not.toHaveBeenCalled();
            expect(save).toHaveBeenCalledTimes(1);
        });

        test('redirects an unsaved memory untitled.babelfont to Save As', async () => {
            const save = jest.fn(async () => {});
            setupSaveButton({
                path: 'untitled.babelfont',
                name: 'Untitled',
                documentState: { isUnsaved: true },
                fileHandle: undefined,
                folderSource: undefined,
                sourcePlugin: { getId: () => 'memory', getIcon: () => '' },
                syncJsonFromModel: jest.fn(),
                save
            });

            await window.saveButton.handleSave();

            expect(window.saveFontAs).toHaveBeenCalledTimes(1);
            expect(save).not.toHaveBeenCalled();
        });

        test('redirects a read-only GitHub format (.ttf) to Save As instead of calling save()', async () => {
            const save = jest.fn(async () => {});
            setupSaveButton({
                path: '/owner/repo/Test.ttf',
                name: 'Test.ttf',
                documentState: { isUnsaved: true },
                fileHandle: undefined,
                folderSource: undefined,
                sourcePlugin: { getId: () => 'github', getIcon: () => '' },
                syncJsonFromModel: jest.fn(),
                save
            });

            await window.saveButton.handleSave();

            expect(window.saveFontAs).toHaveBeenCalledTimes(1);
            expect(save).not.toHaveBeenCalled();
        });
    });

    describe('AP-2: createWritable() aborts stream on write/close failure', () => {
        test('OpenedFont.save() aborts writable stream when disk write fails', async () => {
            const { OpenedFont } = require('../js/font-manager');
            const abort = jest.fn(async () => {});
            const close = jest.fn(async () => {});
            const write = jest.fn(async () => {
                throw new Error('ENOSPC: no space left on device');
            });
            const fileHandle = {
                queryPermission: jest.fn(async () => 'granted'),
                requestPermission: jest.fn(async () => 'granted'),
                createWritable: jest.fn(async () => ({
                    write,
                    close,
                    abort
                }))
            };
            const diskPlugin = {
                getId: () => 'disk',
                getAdapter: () => ({}),
                afterSave: jest.fn(async () => {})
            };
            const font = OpenedFont.fromResidentData(
                {
                    upm: 1000,
                    axes: [],
                    masters: [{ id: 'M1', name: { dflt: 'Regular' } }],
                    glyphs: []
                },
                {
                    toJSONParts: () => ({
                        before: '{"upm":1000,"axes":[],"masters":[{"id":"M1","name":{"dflt":"Regular"}}],"glyphs":',
                        glyphs: [],
                        after: '}'
                    })
                },
                '/Test.babelfont',
                diskPlugin,
                fileHandle
            );

            await expect(font.save()).rejects.toThrow('ENOSPC');
            expect(abort).toHaveBeenCalledTimes(1);
            expect(close).not.toHaveBeenCalled();
        });
    });

    describe('AP-3: Cross-plugin Save As from Cloud to folder source strips cloud-owned metadata', () => {
        test('saveCurrentFontAs to .ufo strips format_specific cloud catalog and glyph ids', async () => {
            const sourceWasmOps = require('../js/source-wasm-ops');
            const mockCallSourceWasmOp = jest
                .spyOn(sourceWasmOps, 'callSourceWasmOp')
                .mockImplementation(async (op) => {
                    if (op === 'save_font_source_entries') {
                        return JSON.stringify({
                            files: { 'metainfo.plist': '<plist/>' },
                            removed: []
                        });
                    }
                    return '[]';
                });

            const { OpenedFont } = require('../js/font-manager');
            const { saveCurrentFontAs } = require('../js/font-files');
            const {
                stripOwnedFontData
            } = require('../js/filesystem-plugins/cloud-glyph-catalog');

            const cloudPlugin = {
                getId: () => 'cloud',
                getAdapter: () => ({}),
                stripOwnedFontData: jest.fn((data) => stripOwnedFontData(data)),
                afterSave: jest.fn(async () => {})
            };
            const diskAdapter = {
                checkPermission: jest.fn(async () => 'granted'),
                requestPermission: jest.fn(async () => 'granted'),
                writeFile: jest.fn(async () => {}),
                deleteItem: jest.fn(async () => {}),
                getDirectoryHandle: () => ({ name: 'root' })
            };
            const diskPlugin = {
                getId: () => 'disk',
                getAdapter: () => diskAdapter,
                afterSave: jest.fn(async () => {})
            };

            const fontData = {
                upm: 1000,
                axes: [],
                masters: [{ id: 'M1', name: { dflt: 'Regular' } }],
                glyphCatalog: { A: { id: 'g-1' } },
                codepointIndex: { 65: 'A' },
                format_specific: {
                    'com.counterpunch.cloud': {
                        glyphCatalog: { A: { id: 'g-1' } }
                    },
                    'org.example.keep': { ok: true }
                },
                glyphs: [
                    {
                        id: 'g-1',
                        name: 'A',
                        category: 'Base',
                        codepoints: [65],
                        layers: [{ id: 'M1', width: 600, shapes: [] }]
                    }
                ]
            };
            const fontModel = {
                toJSONParts: () => {
                    const { glyphs, ...rest } = fontData;
                    const shell = JSON.stringify({
                        ...rest,
                        glyphs: '__GLYPHS__'
                    });
                    const [before, after] = shell.split('"__GLYPHS__"');
                    return {
                        before,
                        glyphs: glyphs.map((g) => JSON.stringify(g)),
                        after
                    };
                }
            };

            const currentFont = OpenedFont.fromResidentData(
                fontData,
                fontModel,
                'cloud://asset-123',
                cloudPlugin
            );
            window.cloudPlugin = { disconnectFromRoom: jest.fn() };
            window.fontManager = {
                currentFont,
                isLocalSparseFont: () => false,
                updateFontDisplay: jest.fn(async () => {}),
                updateDirtyIndicator: jest.fn(async () => {})
            };

            await saveCurrentFontAs(diskPlugin, '/Exported.ufo', {
                exists: false
            });

            expect(cloudPlugin.stripOwnedFontData).toHaveBeenCalledTimes(1);
            const saveCall = mockCallSourceWasmOp.mock.calls.find(
                ([op]) => op === 'save_font_source_entries'
            );
            expect(saveCall).toBeDefined();
            const serializedInput = JSON.parse(saveCall[1][1]);
            expect(serializedInput.glyphCatalog).toBeUndefined();
            expect(serializedInput.codepointIndex).toBeUndefined();
            expect(
                serializedInput.format_specific?.['com.counterpunch.cloud']
            ).toBeUndefined();
            expect(
                serializedInput.format_specific?.['org.example.keep']
            ).toEqual({
                ok: true
            });
            expect(serializedInput.glyphs[0].id).toBeUndefined();
        });
    });

    describe('AP-4: run-python-script-dialog guards concurrent execution via isRunning', () => {
        test('reRunLastPythonScript ignores overlapping calls while a script is already running', async () => {
            document.body.innerHTML = `
                <div id="run-python-script-modal" style="display:none">
                    <button id="run-python-script-modal-close-btn"></button>
                    <div id="run-python-script-modal-content"></div>
                </div>
            `;
            localStorage.setItem(
                'runPythonScriptLastRun',
                JSON.stringify({
                    path: '/Scripts/demo.py',
                    title: 'Demo'
                })
            );

            const readFile = jest.fn(async () => 'print("hi")');
            jest.doMock('../js/settings-folder', () => ({
                SETTINGS_FOLDER_PATHS: { scripts: '/Scripts' },
                settingsFolder: {
                    initialize: jest.fn(async () => true),
                    hasFolder: () => true,
                    getAdapter: () => ({
                        checkPermission: async () => 'granted',
                        fileExists: async () => true,
                        listFilesRecursive: async () => [],
                        readFile
                    })
                }
            }));

            const runGate = deferred();
            const runPythonAsync = jest.fn(() => runGate.promise);
            window.pyodide = { runPythonAsync };

            const {
                reRunLastPythonScript
            } = require('../js/run-python-script-dialog');

            const firstRun = reRunLastPythonScript();
            await flushMicrotasks();
            expect(runPythonAsync).toHaveBeenCalledTimes(1);

            // Second overlapping call must be ignored while first is running.
            const secondRun = reRunLastPythonScript();
            await flushMicrotasks();
            expect(runPythonAsync).toHaveBeenCalledTimes(1);

            runGate.resolve();
            await Promise.all([firstRun, secondRun]);
            expect(runPythonAsync).toHaveBeenCalledTimes(1);
        });
    });

    describe('AP-2 & AP-5: launcher-page OPFS abort, sequenced refresh(), and single updatefound listener', () => {
        function setupLauncherDom() {
            document.body.innerHTML = `
                <span id="launcher-version"></span>
                <button id="launcher-new-font"></button>
                <button id="launcher-sample-font"></button>
                <button id="launcher-open"></button>
                <button id="launcher-open-folder"></button>
                <div id="launcher-drop-zone"></div>
                <div id="launcher-unsupported" hidden></div>
                <div id="launcher-folder-route"></div>
                <button id="launcher-theme"></button>
                <div id="launcher-recents"></div>
                <span id="launcher-open-count"></span>
                <button id="launcher-update-info"></button>
                <div id="launcher-update" hidden>
                    <span id="launcher-update-label"></span>
                    <button id="launcher-update-button"></button>
                    <a id="launcher-update-changelog" hidden></a>
                </div>
            `;
            window.matchMedia = jest.fn(() => ({
                matches: false,
                addEventListener: jest.fn()
            }));
        }

        function mockLauncherDeps(overrides = {}) {
            jest.doMock('../js/auth-manager', () => ({}));
            jest.doMock('../js/editor-analytics', () => ({
                trackEditorEvent: jest.fn()
            }));
            jest.doMock('../js/font-windows/pending-opens', () => ({}));
            jest.doMock('../js/font-windows/window-registry', () => ({
                documentOpenState: () => null,
                fontWindows: () => [],
                initWindowRegistry: jest.fn(),
                onWindowsChange: jest.fn(),
                unlinkedFontWindows: () => []
            }));
            jest.doMock('../js/font-windows/file-access', () => ({
                isAbortError: () => false,
                supportsFileAccess: true
            }));
            jest.doMock('../js/font-windows/disk-documents', () => ({
                diskDocumentKey: (doc) => `disk://${doc.id}/${doc.name}`,
                documentFromHandle: jest.fn(),
                folderChain: jest.fn(async () => []),
                pickFontFile: jest.fn(),
                pickFontFolder: jest.fn()
            }));
            jest.doMock('../js/github/github-session', () => ({
                announceGitHubSignIn: jest.fn(),
                clearGitHubCredential: jest.fn(async () => {}),
                loadGitHubCredential: jest.fn(async () => null),
                onGitHubSignIn: jest.fn(),
                loadVisibleGitHubRepositories: jest.fn(async () => []),
                saveGitHubCredential: jest.fn(async () => {})
            }));
            jest.doMock('../js/github/github-dialogs', () => ({
                githubAvatarHtml: () => '',
                showAddGitHubRepository: jest.fn(),
                showGitHubAccount: jest.fn(),
                showGitHubRepositories: jest.fn(),
                showGitHubTokenSignIn: jest.fn(),
                startGitHubSignIn: jest.fn()
            }));
            jest.doMock('../js/update-info', () => ({
                showUpdateInfo: jest.fn()
            }));
            jest.doMock('../js/app-update', () => ({
                activateUpdate: jest.fn(),
                isAutoUpdateEnabled: () => true,
                onNewVersionActive: jest.fn(),
                releaseNotesUrl: () => '',
                waitingUpdate: jest.fn(async () => null),
                workerVersion: jest.fn(async () => null)
            }));
            jest.doMock('../js/font-windows/document-store', () => ({
                allDiskDocuments:
                    overrides.allDiskDocuments ?? jest.fn(async () => []),
                allRecentFonts: jest.fn(async () => []),
                deleteDiskDocument: jest.fn(async () => {}),
                removeRecentFont: jest.fn(async () => {})
            }));
            jest.doMock('../js/example-fonts', () => ({
                fetchExampleFiles:
                    overrides.fetchExampleFiles ?? jest.fn(async () => []),
                isExampleFontPath: () => false,
                loadExampleManifest:
                    overrides.loadExampleManifest ?? jest.fn(async () => null)
            }));
        }

        test('AP-2: writeOpfsFile aborts writable stream when OPFS write rejects', async () => {
            setupLauncherDom();
            window.isTestMode = () => true;

            const abort = jest.fn(async () => {});
            const close = jest.fn(async () => {});
            const write = jest.fn(async () => {
                throw new Error('QuotaExceededError');
            });
            const fileHandle = {
                createWritable: jest.fn(async () => ({ write, close, abort }))
            };
            const userDir = {
                getFileHandle: jest.fn(async (_name, opts) => {
                    if (opts?.create) return fileHandle;
                    throw new Error('NotFound');
                }),
                getDirectoryHandle: jest.fn(async () => {
                    throw new Error('NotFound');
                }),
                keys: async function* () {}
            };
            const rootDir = {
                getDirectoryHandle: jest.fn(async () => userDir)
            };
            Object.defineProperty(navigator, 'storage', {
                value: { getDirectory: jest.fn(async () => rootDir) },
                configurable: true
            });

            mockLauncherDeps({
                loadExampleManifest: jest.fn(async () => [
                    { destination: 'user/Fustat.glyphs' }
                ]),
                fetchExampleFiles: jest.fn(async () => [
                    { name: 'user/Fustat.glyphs' }
                ])
            });

            require('../js/launcher/launcher-page');
            await flushMicrotasks(20);

            expect(write).toHaveBeenCalledTimes(1);
            expect(abort).toHaveBeenCalledTimes(1);
            expect(close).not.toHaveBeenCalled();
        });

        test('AP-5a: stale overlapping refresh() does not overwrite newer launcher state', async () => {
            setupLauncherDom();
            window.isTestMode = () => true;

            const firstDocs = deferred();
            const secondDocs = deferred();
            const allDiskDocuments = jest
                .fn()
                .mockImplementationOnce(() => firstDocs.promise)
                .mockImplementationOnce(() => secondDocs.promise)
                .mockImplementation(async () => [
                    {
                        id: 'doc-new',
                        name: 'NewFont.glyphs',
                        format: 'glyphs',
                        addedAt: 2000
                    }
                ]);

            mockLauncherDeps({ allDiskDocuments });
            require('../js/launcher/launcher-page');

            // Trigger a second refresh via focus before the first finishes.
            window.dispatchEvent(new Event('focus'));

            // Second (newer) refresh finishes first.
            secondDocs.resolve([
                {
                    id: 'doc-new',
                    name: 'NewFont.glyphs',
                    format: 'glyphs',
                    addedAt: 2000
                }
            ]);
            await flushMicrotasks(20);
            expect(
                document.getElementById('launcher-recents').textContent
            ).toContain('NewFont.glyphs');

            // First (stale) refresh resolves later with deleted/old doc.
            firstDocs.resolve([
                {
                    id: 'doc-old',
                    name: 'DeletedFont.glyphs',
                    format: 'glyphs',
                    addedAt: 1000
                }
            ]);
            await flushMicrotasks(20);

            const text =
                document.getElementById('launcher-recents').textContent;
            expect(text).toContain('NewFont.glyphs');
            expect(text).not.toContain('DeletedFont.glyphs');
        });

        test('AP-5b: checkForUpdate() attaches updatefound listener at most once per registration', async () => {
            setupLauncherDom();
            window.isTestMode = () => false;
            window.isDevelopment = () => false;

            const addEventListener = jest.fn();
            const registration = {
                addEventListener,
                update: jest.fn(async () => {})
            };
            Object.defineProperty(navigator, 'serviceWorker', {
                value: {
                    controller: {},
                    getRegistration: jest.fn(async () => registration)
                },
                configurable: true
            });

            let now = 1_000_000;
            jest.spyOn(Date, 'now').mockImplementation(() => now);

            mockLauncherDeps();
            require('../js/launcher/launcher-page');
            await flushMicrotasks(15);

            // Advance past UPDATE_CHECK_THROTTLE_MS (60s) and trigger focus twice.
            now += 70_000;
            window.dispatchEvent(new Event('focus'));
            await flushMicrotasks(15);

            now += 70_000;
            window.dispatchEvent(new Event('focus'));
            await flushMicrotasks(15);

            expect(registration.update).toHaveBeenCalledTimes(3);
            const updateFoundCalls = addEventListener.mock.calls.filter(
                ([eventName]) => eventName === 'updatefound'
            );
            expect(updateFoundCalls).toHaveLength(1);
        });
    });
});
