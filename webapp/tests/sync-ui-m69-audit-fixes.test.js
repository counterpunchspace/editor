/**
 * @jest-environment jsdom
 *
 * Cycle 69 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P0): add-axis-dialog.ts allowing axis-only commit with NaN
 *               existingAt or existingUser, corrupting axis.default and
 *               station/instance locations.
 *  - SY-2 (P1): glyph-filter-editor-modal.ts re-entrant openGlyphFilterEditor()
 *               mounting duplicate stacked modals and orphaning the first.
 *  - SY-3 (P1): run-python-script-dialog.ts reRunLastPythonScript() executing
 *               stale cached script content instead of reading fresh from disk.
 *  - SY-4 (P1): folder-permissions-dialog.ts paintDialog() throwing TypeError
 *               when closed mid-refresh, plus unescaped folder name in innerHTML.
 *  - SY-5 (P1): share-button.ts stale getShareState() race across font switches
 *               and unguarded duplicate concurrent mutations in runShareMutation.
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

async function flushMicrotasks(turns = 8) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 69 SY-1: AddAxisDialog blocks NaN existingAt / existingUser on axis-only commits', () => {
    let originalRaf;

    beforeEach(() => {
        document.body.innerHTML = '';
        originalRaf = window.requestAnimationFrame;
        window.requestAnimationFrame = (cb) => {
            cb(0);
            return 1;
        };
    });

    afterEach(() => {
        window.requestAnimationFrame = originalRaf;
        document.body.innerHTML = '';
    });

    function sampleFont(
        masters = [{ id: 'M1', name: 'Regular', location: {} }]
    ) {
        return {
            axes: [],
            masters,
            defaultStationId: masters[0]?.id ?? '',
            glyphCount: 10,
            braceGlyphCount: 0,
            freeDrawingCount: 0,
            instanceCount: 0
        };
    }

    test('disables commit button when count === 0 and pos-existing is cleared to NaN', async () => {
        const { openAddAxisDialog } = require('../js/add-axis-dialog');

        const promise = openAddAxisDialog({ font: sampleFont([]) });
        await flushMicrotasks();

        const overlay = document.querySelector('.add-axis-overlay');
        expect(overlay).toBeTruthy();

        const posExisting = overlay.querySelector('[data-role="pos-existing"]');
        const commitBtn = overlay.querySelector('[data-role="commit"]');
        expect(commitBtn.disabled).toBe(false);

        posExisting.value = '';
        posExisting.dispatchEvent(new Event('input', { bubbles: true }));

        expect(commitBtn.disabled).toBe(true);

        overlay.querySelector('[data-role="cancel"]').click();
        const result = await promise;
        expect(result.kind).toBe('cancel');
    });

    test('disables axis-only button when separate userspace is enabled and existing userspace is cleared to NaN', async () => {
        const { openAddAxisDialog } = require('../js/add-axis-dialog');

        const promise = openAddAxisDialog({ font: sampleFont() });
        await flushMicrotasks();

        const overlay = document.querySelector('.add-axis-overlay');
        const separateCheckbox = overlay.querySelector(
            '[data-role="opt-separate"]'
        );
        separateCheckbox.checked = true;
        separateCheckbox.dispatchEvent(new Event('change', { bubbles: true }));

        const existingUserInput = overlay.querySelector(
            '[data-mapu="existing"]'
        );
        const axisOnlyBtn = overlay.querySelector('[data-role="axis-only"]');
        expect(existingUserInput).toBeTruthy();
        expect(axisOnlyBtn.disabled).toBe(false);

        existingUserInput.value = '';
        existingUserInput.dispatchEvent(new Event('input', { bubbles: true }));

        expect(axisOnlyBtn.disabled).toBe(true);

        overlay.querySelector('[data-role="cancel"]').click();
        const result = await promise;
        expect(result.kind).toBe('cancel');
    });
});

describe('Cycle 69 SY-2: openGlyphFilterEditor prevents re-entrant duplicate modals', () => {
    let originalResizeObserver;
    let originalAce;

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        originalResizeObserver = global.ResizeObserver;
        originalAce = window.ace;
        global.ResizeObserver = class {
            observe() {}
            disconnect() {}
        };
        window.ace = {
            require: jest.fn(),
            edit: jest.fn(() => {
                let value = '';
                return {
                    getValue: () => value,
                    setValue: (v) => {
                        value = v;
                    },
                    setTheme: jest.fn(),
                    setOptions: jest.fn(),
                    setReadOnly: jest.fn(),
                    resize: jest.fn(),
                    focus: jest.fn(),
                    destroy: jest.fn(),
                    on: jest.fn(),
                    off: jest.fn(),
                    session: { setMode: jest.fn() }
                };
            })
        };
    });

    afterEach(() => {
        global.ResizeObserver = originalResizeObserver;
        window.ace = originalAce;
        document.body.innerHTML = '';
    });

    test('two concurrent openGlyphFilterEditor calls mount only a single modal overlay', async () => {
        const listDeferred = deferred();
        jest.doMock('tippy.js', () => ({
            __esModule: true,
            default: jest.fn(() => ({ hide: jest.fn(), destroy: jest.fn() }))
        }));
        jest.doMock('../js/glyph-overview-filters', () => ({
            glyphOverviewFilterManager: {
                listFilterNamesInFolder: jest.fn(() => listDeferred.promise),
                getFreeFilterName: jest.fn(async () => 'Filter 1'),
                readFilterFile: jest.fn(async () => ''),
                validateFilterSource: jest.fn(() => ({
                    errors: [],
                    eventTypes: ['glyphs']
                })),
                previewFilter: jest.fn(async () => ({
                    ok: true,
                    glyphNames: [],
                    groups: [],
                    results: {},
                    errors: []
                }))
            }
        }));
        jest.doMock('../js/glyph-filter-chat', () => ({
            createFilterChatHost: jest.fn(() => ({})),
            describeFilterToolCall: jest.fn(() => ''),
            filterChatMessages: {},
            filterChatRegistry: {
                checkout: jest.fn(() => ({
                    isStreaming: false,
                    status: '',
                    transcript: [],
                    on: jest.fn(() => () => {}),
                    stop: jest.fn(),
                    dispose: jest.fn()
                })),
                commit: jest.fn()
            }
        }));
        jest.doMock('../js/assistant/chat-view', () => ({
            AssistantChatView: jest.fn(() => ({ dispose: jest.fn() })),
            formatPythonLineDiff: jest.fn(() => '')
        }));
        jest.doMock('../js/assistant/python-target', () => ({
            AcePythonDocumentTarget: jest.fn(() => ({ dispose: jest.fn() }))
        }));
        jest.doMock('../js/glyph-overview-view', () => ({
            GlyphOverviewView: jest.fn(() => ({ destroy: jest.fn() }))
        }));

        const {
            openGlyphFilterEditor,
            closeGlyphFilterEditor
        } = require('../js/glyph-filter-editor-modal');

        const first = openGlyphFilterEditor();
        const second = openGlyphFilterEditor();

        listDeferred.resolve([]);
        await Promise.all([first, second]);

        expect(document.querySelectorAll('.info-popup-overlay').length).toBe(1);

        closeGlyphFilterEditor();
        expect(document.querySelectorAll('.info-popup-overlay').length).toBe(0);
    });
});

describe('Cycle 69 SY-3: reRunLastPythonScript reads fresh file contents from disk', () => {
    let originalPyodide;
    let originalAlert;

    beforeEach(() => {
        jest.resetModules();
        localStorage.clear();
        document.body.innerHTML = `
            <div id="run-python-script-modal" style="display:none">
                <button id="run-python-script-modal-close-btn" type="button"></button>
                <div id="run-python-script-modal-content"></div>
            </div>
        `;
        originalPyodide = window.pyodide;
        originalAlert = window.alert;
        window.alert = jest.fn();
    });

    afterEach(() => {
        window.pyodide = originalPyodide;
        window.alert = originalAlert;
        document.body.innerHTML = '';
        localStorage.clear();
    });

    test('reRunLastPythonScript executes updated script content instead of stale dialog cache', async () => {
        let diskContent = '# Title: Demo\nprint("v1")';
        const executed = [];
        window.pyodide = {
            runPythonAsync: jest.fn(async (code) => {
                executed.push(code);
            })
        };

        const adapter = {
            checkPermission: jest.fn(async () => 'granted'),
            fileExists: jest.fn(async () => true),
            listFilesRecursive: jest.fn(async () => [
                { path: '/Scripts/demo.py', is_dir: false }
            ]),
            readFile: jest.fn(async () => diskContent)
        };

        jest.doMock('../js/settings-folder', () => ({
            SETTINGS_FOLDER_PATHS: { scripts: '/Scripts' },
            settingsFolder: {
                initialize: jest.fn(async () => {}),
                hasFolder: jest.fn(() => true),
                getAdapter: jest.fn(() => adapter)
            }
        }));

        const {
            openRunPythonScriptDialog,
            reRunLastPythonScript
        } = require('../js/run-python-script-dialog');

        // 1. Open dialog and run v1 via Run button.
        await openRunPythonScriptDialog();
        const runButton = document.querySelector('.dialog-button-primary');
        expect(runButton.disabled).toBe(false);
        runButton.click();
        await flushMicrotasks();

        expect(executed).toEqual(['# Title: Demo\nprint("v1")']);

        // 2. Edit the script on disk to v2, then invoke Re-run Last Python Script.
        diskContent = '# Title: Demo\nprint("v2")';
        await reRunLastPythonScript();

        expect(executed).toEqual([
            '# Title: Demo\nprint("v1")',
            '# Title: Demo\nprint("v2")'
        ]);
    });

    test('settingsFolderAccessChanged while dialog is closed clears stale cached scripts', async () => {
        let hasFolder = true;
        let fileExistsOnDisk = true;
        window.pyodide = {
            runPythonAsync: jest.fn(async () => {})
        };
        const adapter = {
            checkPermission: jest.fn(async () => 'granted'),
            fileExists: jest.fn(async () => true),
            listFilesRecursive: jest.fn(async () => [
                { path: '/Scripts/demo.py', is_dir: false }
            ]),
            readFile: jest.fn(async () => {
                if (!fileExistsOnDisk) {
                    throw new Error('NotFoundError');
                }
                return '# Title: Demo\nprint("v1")';
            })
        };

        jest.doMock('../js/settings-folder', () => ({
            SETTINGS_FOLDER_PATHS: { scripts: '/Scripts' },
            settingsFolder: {
                initialize: jest.fn(async () => {}),
                hasFolder: jest.fn(() => hasFolder),
                getAdapter: jest.fn(() => adapter)
            }
        }));

        const {
            openRunPythonScriptDialog,
            reRunLastPythonScript
        } = require('../js/run-python-script-dialog');

        await openRunPythonScriptDialog();
        document.querySelector('.dialog-button-primary').click();
        await flushMicrotasks();
        expect(window.pyodide.runPythonAsync).toHaveBeenCalledTimes(1);

        // Folder changed while dialog is closed and script no longer exists.
        fileExistsOnDisk = false;
        window.dispatchEvent(new CustomEvent('settingsFolderAccessChanged'));
        await reRunLastPythonScript();

        expect(window.pyodide.runPythonAsync).toHaveBeenCalledTimes(1);
        expect(window.alert).toHaveBeenCalledWith('Failed to load script.');
    });
});

describe('Cycle 69 SY-4: folder-permissions-dialog closed-overlay safety and HTML escaping', () => {
    let originalShowDirectoryPicker;

    beforeEach(() => {
        jest.resetModules();
        delete window.__folderPermissionsHost;
        document.body.innerHTML = '';
        originalShowDirectoryPicker = window.showDirectoryPicker;
        window.showDirectoryPicker = function () {};
    });

    afterEach(() => {
        window.showDirectoryPicker = originalShowDirectoryPicker;
        delete window.__folderPermissionsHost;
        document.body.innerHTML = '';
    });

    test('closing dialog while refreshFolderSetupStatus is pending does not throw TypeError', async () => {
        const accessDeferred = deferred();
        jest.doMock('tippy.js', () => ({
            __esModule: true,
            default: jest.fn(() => ({ destroy: jest.fn() }))
        }));
        jest.doMock('../js/settings-folder', () => ({
            settingsFolder: {
                initialize: jest.fn(async () => {}),
                getAccessState: jest.fn(() => accessDeferred.promise),
                getFolderName: jest.fn(() => 'Counterpunch')
            }
        }));

        const {
            openFolderPermissionsDialog
        } = require('../js/folder-permissions-dialog');

        const openPromise = openFolderPermissionsDialog();
        await flushMicrotasks(2);

        const closeBtn = document.querySelector('.confirm-dialog-close-btn');
        expect(closeBtn).toBeTruthy();
        closeBtn.click();

        accessDeferred.resolve('missing');
        await expect(openPromise).resolves.toBeUndefined();
    });

    test('escapes HTML metacharacters in OS folder name inside innerHTML and title', async () => {
        const hostileFolderName = 'Fonts & <img src=x onerror=alert(1)> "Dir"';
        jest.doMock('tippy.js', () => ({
            __esModule: true,
            default: jest.fn(() => ({ destroy: jest.fn() }))
        }));
        jest.doMock('../js/settings-folder', () => ({
            settingsFolder: {
                initialize: jest.fn(async () => {}),
                getAccessState: jest.fn(async () => 'ready'),
                getFolderName: jest.fn(() => hostileFolderName)
            }
        }));

        const {
            openFolderPermissionsDialog
        } = require('../js/folder-permissions-dialog');

        await openFolderPermissionsDialog();

        const pathEl = document.querySelector('.folder-permissions-path');
        expect(pathEl).toBeTruthy();
        expect(pathEl.querySelector('img')).toBeNull();
        expect(pathEl.textContent).toBe(hostileFolderName);
        expect(pathEl.getAttribute('title')).toBe(hostileFolderName);
    });
});

describe('Cycle 69 SY-5: share-button stale getShareState race & duplicate mutation guard', () => {
    let originalCloudPlugin;
    let originalConfirm;

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML =
            '<button id="share-btn" type="button"></button>';
        originalCloudPlugin = window.cloudPlugin;
        originalConfirm = window.confirm;
        window.confirm = jest.fn(() => true);
    });

    afterEach(() => {
        window.cloudPlugin = originalCloudPlugin;
        window.confirm = originalConfirm;
        document.body.innerHTML = '';
    });

    function makeShareState(assetName, memberEmail, memberUserId) {
        return {
            asset: {
                name: assetName,
                role: 'owner',
                ownerUserId: 'owner-1',
                ownerEmail: 'owner@example.com'
            },
            permissions: { canManage: true },
            members: [
                {
                    userId: 'owner-1',
                    email: 'owner@example.com',
                    role: 'owner',
                    createdAt: 1700000000000
                },
                {
                    userId: memberUserId,
                    email: memberEmail,
                    role: 'editor',
                    createdAt: 1700000000000
                }
            ],
            invitations: [],
            ownershipTransfer: null
        };
    }

    test('stale getShareState from closed Font A dialog does not overwrite Font B dialog', async () => {
        const fontADeferred = deferred();
        const fontBDeferred = deferred();
        let callCount = 0;

        window.cloudPlugin = {
            isVisibleInUI: () => true,
            getCurrentAssetIdForSharing: () => 'asset-current',
            getShareState: jest.fn(() => {
                callCount += 1;
                return callCount === 1
                    ? fontADeferred.promise
                    : fontBDeferred.promise;
            })
        };

        require('../js/share-button');
        const shareBtn = document.getElementById('share-btn');

        // Open Font A share dialog (getShareState #1 in flight), then close it.
        shareBtn.click();
        await flushMicrotasks(2);
        document.querySelector('[data-share-dialog-action="close"]').click();

        // Reopen for Font B (getShareState #2 resolves first).
        shareBtn.click();
        fontBDeferred.resolve(
            makeShareState('Font B', 'bob@example.com', 'user-b')
        );
        await flushMicrotasks();

        const overlay = document.querySelector('.share-dialog-overlay');
        expect(overlay.textContent).toContain('Font B');
        expect(overlay.textContent).toContain('bob@example.com');

        // Now Font A's slow getShareState #1 resolves late — must be ignored.
        fontADeferred.resolve(
            makeShareState('Font A', 'alice@example.com', 'user-a')
        );
        await flushMicrotasks();

        expect(overlay.textContent).toContain('Font B');
        expect(overlay.textContent).toContain('bob@example.com');
        expect(overlay.textContent).not.toContain('Font A');
        expect(overlay.textContent).not.toContain('alice@example.com');
    });

    test('disables row action buttons and blocks duplicate concurrent mutations while isSubmitting', async () => {
        const removeDeferred = deferred();
        const removeMember = jest.fn(() => removeDeferred.promise);

        window.cloudPlugin = {
            isVisibleInUI: () => true,
            getCurrentAssetIdForSharing: () => 'asset-1',
            getShareState: jest.fn(async () =>
                makeShareState('Font A', 'alice@example.com', 'user-a')
            ),
            removeMember
        };

        require('../js/share-button');
        document.getElementById('share-btn').click();
        await flushMicrotasks();

        const firstRemoveBtn = document.querySelector(
            '[data-share-dialog-action="remove-member"]'
        );
        expect(firstRemoveBtn).toBeTruthy();
        firstRemoveBtn.click();
        await flushMicrotasks(2);

        // After clicking Remove, isSubmitting is true: re-rendered button must be disabled.
        const rerenderedRemoveBtn = document.querySelector(
            '[data-share-dialog-action="remove-member"]'
        );
        expect(rerenderedRemoveBtn.disabled).toBe(true);

        // Even if triggered programmatically while submitting, removeMember must not fire twice.
        rerenderedRemoveBtn.disabled = false;
        rerenderedRemoveBtn.click();
        await flushMicrotasks(2);

        expect(removeMember).toHaveBeenCalledTimes(1);

        removeDeferred.resolve();
        await flushMicrotasks();
    });
});
