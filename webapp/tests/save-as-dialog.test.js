describe('Save As dialog destination probes', () => {
    let originalFontManager;
    let originalAuthManager;

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        originalFontManager = window.fontManager;
        originalAuthManager = window.authManager;
        window.fontManager = {
            currentFont: {
                name: 'TestFont',
                path: '/TestFont.glyphs',
                documentState: { isUnsaved: false },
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
        window.fontManager = originalFontManager;
        window.authManager = originalAuthManager;
        jest.restoreAllMocks();
    });

    test('GitHub probe rejection does not wedge Cloud or cause an unhandled rejection', async () => {
        const { pluginRegistry } = require('../js/filesystem-plugins/registry');
        const cloudPlugin = {
            getId: () => 'cloud',
            isVisibleInUI: () => true,
            checkEligibility: jest.fn().mockResolvedValue({
                cloudHostingEnabled: true,
                maxFontsOwned: 10,
                fontsOwnedCount: 1
            }),
            getSaveAsBlocker: jest.fn().mockResolvedValue(null),
            getCurrentSaveAsWarningState: jest.fn().mockResolvedValue(null)
        };
        const githubPlugin = {
            getId: () => 'github',
            saveAvailability: jest
                .fn()
                .mockRejectedValue(new Error('IndexedDB unavailable')),
            repositoriesForSave: jest
                .fn()
                .mockRejectedValue(new Error('IndexedDB unavailable'))
        };
        jest.spyOn(pluginRegistry, 'get').mockImplementation((id) => {
            if (id === 'cloud') return cloudPlugin;
            if (id === 'github') return githubPlugin;
            return null;
        });

        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            const {
                showSaveAsDialog
            } = require('../js/font-windows/save-as-dialog');
            window.fontManager = {
                currentFont: {
                    name: 'TestFont',
                    path: '/TestFont.glyphs',
                    documentState: { isUnsaved: false },
                    sourcePlugin: { getId: () => 'memory' }
                }
            };
            void showSaveAsDialog();
            await new Promise((resolve) => setTimeout(resolve, 0));

            const cloudButton = document.querySelector('[data-dest="cloud"]');
            const cloudHint = document.querySelector('[data-hint="cloud"]');
            const githubButton = document.querySelector('[data-dest="github"]');
            const githubHint = document.querySelector('[data-hint="github"]');

            expect(unhandled).toEqual([]);
            expect(cloudButton.disabled).toBe(false);
            expect(cloudHint.textContent).not.toBe('Checking…');
            expect(githubButton.disabled).toBe(true);
            expect(githubHint.textContent).toBe(
                'GitHub isn’t available right now'
            );
        } finally {
            process.off('unhandledRejection', onUnhandled);
            document.querySelector('[data-close]')?.click();
        }
    });

    describe('edits the font lacks', () => {
        const { makeWindowPair } = require('./helpers/linked-window-pair');
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
        const notices = () =>
            [...document.querySelectorAll('.font-window-notice')].map(
                (notice) => notice.textContent
            );
        let pair;

        beforeEach(async () => {
            // Loading it sets up a font manager of its own.
            const { fontManager, authManager } = window;
            window.showOpenFilePicker = window.showDirectoryPicker = () => {};
            jest.doMock('../js/font-windows/document-store', () => ({
                ...jest.requireActual('../js/font-windows/document-store'),
                upsertDiskDocument: async (fields) => ({ id: 'd', ...fields })
            }));
            require('../js/font-windows/save-as-dialog');
            require('../js/filesystem-plugins/plugins/cloud-plugin-support');
            window.fontManager = fontManager;
            window.authManager = authManager;
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            pair = makeWindowPair({
                onMainEdit: () => {
                    throw new Error('broken');
                },
                mainBridge: { markDocumentBroken: () => {} }
            });
            window.windowSync = pair.main;
            pair.edit();
            await settle();
        });

        afterEach(() => {
            document.querySelector('[data-close]')?.click();
            pair.destroy();
            jest.dontMock('../js/font-windows/document-store');
            delete window.windowSync;
            delete window.windowRole;
            delete window.showSaveFilePicker;
            delete window.showOpenFilePicker;
            delete window.showDirectoryPicker;
            delete window.patchSyncEngine;
        });

        test('the size check for the cloud leaves them for a save to report', async () => {
            const {
                pluginRegistry
            } = require('../js/filesystem-plugins/registry');
            const {
                captureCloudSaveSeedState
            } = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
            const { flushPendingEdits } = require('../js/pending-edits');
            const checked = jest.fn(() =>
                captureCloudSaveSeedState().then(() => null)
            );
            jest.spyOn(pluginRegistry, 'get').mockImplementation((id) =>
                id === 'cloud'
                    ? {
                          getId: () => 'cloud',
                          isVisibleInUI: () => true,
                          checkEligibility: async () => ({
                              cloudHostingEnabled: true,
                              maxFontsOwned: 10,
                              fontsOwnedCount: 1
                          }),
                          getSaveAsBlocker: async () => null,
                          getCurrentSaveAsWarningState: checked
                      }
                    : null
            );
            // No font to measure: the check fails, but not for these edits.
            window.patchSyncEngine = {};
            const {
                showSaveAsDialog
            } = require('../js/font-windows/save-as-dialog');
            void showSaveAsDialog();
            await settle();
            expect(checked).toHaveBeenCalled();
            await expect(checked.mock.results[0].value).rejects.not.toThrow(
                'apply an edit'
            );
            await expect(flushPendingEdits()).rejects.toThrow('apply an edit');
        });

        /** Save As to this computer, clicked. */
        async function saveToDisk(disk = {}) {
            const {
                pluginRegistry
            } = require('../js/filesystem-plugins/registry');
            jest.spyOn(pluginRegistry, 'get').mockImplementation((id) =>
                id === 'disk'
                    ? {
                          getId: () => 'disk',
                          getAdapter: () => ({}),
                          document: null,
                          attachDocument() {},
                          detachDocument() {},
                          ...disk
                      }
                    : null
            );
            const {
                showSaveAsDialog
            } = require('../js/font-windows/save-as-dialog');
            void showSaveAsDialog({ destination: 'disk' });
            await settle();
            document.querySelector('[data-go]').click();
            await settle();
            await settle();
        }

        test('stop Save As before its picker, once', async () => {
            window.showSaveFilePicker = jest.fn(async () => {
                throw new DOMException('no', 'AbortError');
            });
            await saveToDisk();
            expect(window.showSaveFilePicker).not.toHaveBeenCalled();
            expect(notices()).toEqual([
                expect.stringContaining('couldn’t apply an edit')
            ]);
            document.querySelector('[data-go]').click();
            await settle();
            expect(window.showSaveFilePicker).toHaveBeenCalledTimes(1);
        });

        test('a failed save tells linked windows that the font is where it was', async () => {
            const { flushPendingEdits } = require('../js/pending-edits');
            const { messageToShow } = require('../js/missing-edits');
            await flushPendingEdits().catch(messageToShow);
            window.fontManager.currentFont.savesSettled = async () => {};
            window.fontManager.currentFont.runExclusiveSave = async () => {
                throw new Error('The disk is full.');
            };
            window.showSaveFilePicker = async () => ({
                kind: 'file',
                name: 'New.glyphs',
                isSameEntry: async () => false,
                getFile: async () => ({ size: 0 })
            });
            const events = [];
            jest.spyOn(
                window.windowSync,
                'announceFontHome'
            ).mockImplementation(() => events.push('announced'));
            await saveToDisk({
                document: { id: 'old', name: 'Old.glyphs' },
                attachDocument: ({ name }) => events.push(name)
            });
            expect(events).toEqual(['New.glyphs', 'Old.glyphs', 'announced']);
        });

        test('found after the picker: says that the file is empty', async () => {
            const { flushPendingEdits } = require('../js/pending-edits');
            const { messageToShow } = require('../js/missing-edits');
            await flushPendingEdits().catch(messageToShow);
            window.fontManager.currentFont.savesSettled = async () => {};
            window.fontManager.currentFont.runExclusiveSave = (save) => save();
            window.showSaveFilePicker = jest.fn(async () => {
                pair.edit();
                await settle();
                return {
                    kind: 'file',
                    name: 'TestFont.glyphs',
                    isSameEntry: async () => false,
                    getFile: async () => ({ size: 0 })
                };
            });
            await saveToDisk();
            expect(notices()).toEqual([
                expect.stringMatching(
                    /couldn’t apply an edit.*“TestFont.glyphs” is empty now/
                )
            ]);
            await flushPendingEdits();
        });
    });
});
