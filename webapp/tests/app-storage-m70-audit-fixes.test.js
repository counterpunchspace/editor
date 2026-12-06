/**
 * @jest-environment jsdom
 */

if (typeof globalThis.structuredClone === 'undefined') {
    globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}

require('fake-indexeddb/auto');
const { clear } = require('idb-keyval');

jest.mock('../js/logger', () => ({
    Logger: class {
        log() {}
        warn() {}
        error() {}
        info() {}
        debug() {}
    }
}));

describe('Cycle 70 General App Storage/Plugins audit fixes (CM-1..CM-4)', () => {
    beforeEach(async () => {
        await clear();
        jest.clearAllMocks();
        delete global.fetch;
    });

    describe('CM-1: GitHubPlugin repositoriesForSave & afterSave error cleanup', () => {
        const {
            GitHubPlugin
        } = require('../js/filesystem-plugins/plugins/github-plugin');
        const {
            addGitHubRepository,
            saveGitHubCredential
        } = require('../js/github/github-session');

        const SUMMARY = { fontName: 'Fustat', glyphs: ['A'], fontLevel: false };

        function jsonResponse(body, status = 200) {
            return {
                ok: status >= 200 && status < 300,
                status,
                headers: { get: () => null },
                json: async () => body
            };
        }

        test('repositoriesForSave clears cached loading promise on rejection so later adapter calls recover', async () => {
            await saveGitHubCredential({
                token: 'tok',
                login: 'tester',
                avatarUrl: ''
            });
            await addGitHubRepository(
                'tester',
                { owner: 'o', repo: 'r' },
                'main'
            );

            const plugin = new GitHubPlugin();
            const refreshSpy = jest
                .spyOn(plugin, 'refresh')
                .mockRejectedValueOnce(new Error('transient refresh failure'));

            await expect(plugin.repositoriesForSave()).rejects.toThrow(
                'transient refresh failure'
            );

            // Restore real refresh() — subsequent adapter calls must not stay wedged
            // on the stale rejected promise from repositoriesForSave().
            refreshSpy.mockRestore();

            await plugin
                .getAdapter()
                .writeFile('/o/r/Fustat.glyphs', 'recovered');
            expect(plugin.getGitHubAdapter().pendingTargets()).toEqual([
                { spec: { owner: 'o', repo: 'r' }, ref: null }
            ]);
        });

        test('afterSave discards pending writes on non-AbortError publish failure so a subsequent save to another repo succeeds', async () => {
            await saveGitHubCredential({
                token: 'tok',
                login: 'tester',
                avatarUrl: ''
            });
            await addGitHubRepository(
                'tester',
                { owner: 'o', repo: 'repoA' },
                'main'
            );
            await addGitHubRepository(
                'tester',
                { owner: 'o', repo: 'repoB' },
                'main'
            );

            const plugin = new GitHubPlugin();
            await plugin
                .getAdapter()
                .writeFile('/o/repoA/Font.glyphs', 'attempt-1');

            global.fetch = jest.fn(async (url) => {
                if (url === 'https://api.github.com/repos/o/repoA') {
                    return jsonResponse({
                        full_name: 'o/repoA',
                        default_branch: 'main',
                        permissions: { push: false }
                    });
                }
                return jsonResponse({ message: 'unexpected' }, 500);
            });

            await expect(plugin.afterSave(SUMMARY)).rejects.toThrow(
                'tester can’t write directly to o/repoA'
            );

            expect(plugin.getGitHubAdapter().pendingTargets()).toEqual([]);

            // Saving to repoB afterwards must only have repoB pending.
            await plugin
                .getAdapter()
                .writeFile('/o/repoB/Font.glyphs', 'attempt-2');
            expect(plugin.getGitHubAdapter().pendingTargets()).toEqual([
                { spec: { owner: 'o', repo: 'repoB' }, ref: null }
            ]);
        });

        test('afterSave discards pending writes on 401 without prompts and on 401-retry AbortError', async () => {
            await saveGitHubCredential({
                token: 'tok',
                login: 'tester',
                avatarUrl: ''
            });
            await addGitHubRepository(
                'tester',
                { owner: 'o', repo: 'r' },
                'main'
            );

            // Case 1: 401 without interactive prompts
            const headless = new GitHubPlugin();
            await headless
                .getAdapter()
                .writeFile('/o/r/Font.glyphs', 'headless-write');
            global.fetch = jest.fn(async () =>
                jsonResponse({ message: 'Bad credentials' }, 401)
            );
            await expect(headless.afterSave(SUMMARY)).rejects.toThrow(
                'Your GitHub sign-in has expired or was revoked'
            );
            expect(headless.getGitHubAdapter().pendingTargets()).toEqual([]);

            // Case 2: 401 with prompts where user signs back in, then cancels save-plan dialog
            const interactive = new GitHubPlugin({
                prompts: {
                    signIn: jest.fn(async () => ({
                        token: 'tok2',
                        login: 'tester',
                        avatarUrl: ''
                    })),
                    chooseSavePlan: jest
                        .fn()
                        .mockResolvedValueOnce({
                            mode: 'commit-branch',
                            targetOwner: 'o',
                            targetRepo: 'r',
                            branch: 'main',
                            baseBranch: 'main',
                            openPullRequest: false,
                            draft: false,
                            pullRequest: null
                        })
                        .mockResolvedValueOnce(null)
                }
            });
            await interactive
                .getAdapter()
                .writeFile('/o/r/Font.glyphs', 'interactive-write');

            let callCount = 0;
            global.fetch = jest.fn(async (url) => {
                callCount += 1;
                if (url === 'https://api.github.com/repos/o/r') {
                    return jsonResponse({
                        full_name: 'o/r',
                        default_branch: 'main',
                        permissions: { push: true }
                    });
                }
                if (url.includes('/branches')) {
                    return jsonResponse([{ name: 'main' }]);
                }
                if (callCount <= 4) {
                    return jsonResponse({ message: 'Bad credentials' }, 401);
                }
                return jsonResponse({ message: 'unexpected' }, 500);
            });

            await expect(interactive.afterSave(SUMMARY)).rejects.toMatchObject({
                name: 'AbortError'
            });
            expect(interactive.getGitHubAdapter().pendingTargets()).toEqual([]);
        });
    });

    describe('CM-2: Disk .designspace external change detection at root /', () => {
        const {
            changedPathsAffectCurrentFont,
            isPathWithinRoot
        } = require('../js/font-files');

        test('isPathWithinRoot returns true for paths under root /', () => {
            expect(isPathWithinRoot('/MyFont.designspace', '/')).toBe(true);
            expect(
                isPathWithinRoot('/MyFont-Regular.ufo/glyphs/a.glif', '/')
            ).toBe(true);
            expect(isPathWithinRoot('/', '/')).toBe(true);
        });

        test('changedPathsAffectCurrentFont matches external UFO/designspace edits for Disk root .designspace', () => {
            expect(
                changedPathsAffectCurrentFont(
                    ['/MyFont-Regular.ufo/glyphs/a.glif'],
                    '/MyFont.designspace'
                )
            ).toBe(true);
            expect(
                changedPathsAffectCurrentFont(
                    ['/MyFont.designspace'],
                    '/MyFont.designspace'
                )
            ).toBe(true);
            // Non-root paths still scope strictly to their own root.
            expect(
                changedPathsAffectCurrentFont(
                    ['/OtherFont.ufo/glyphs/a.glif'],
                    '/MyFont.ufo'
                )
            ).toBe(false);
        });
    });

    describe('CM-3: Plugin uninstall/revocation evicts all entry-point groups & refreshes compile filters', () => {
        test('uninstallWheelFromPyodide evicts sys.modules for all Counterpunch entry-point groups and clears skill/charset caches', async () => {
            const executedScripts = [];
            window.pyodide = {
                runPythonAsync: jest.fn(async (code) => {
                    executedScripts.push(code);
                    return { destinations: [], errors: [] };
                })
            };

            const { settingsFolder } = require('../js/settings-folder');
            const {
                FontDestinationPluginManager
            } = require('../js/font-destination-plugin-manager');

            const isReadySpy = jest
                .spyOn(settingsFolder, 'isReady')
                .mockResolvedValue(true);
            const deleteItem = jest.fn(async () => undefined);
            const getAdapterSpy = jest
                .spyOn(settingsFolder, 'getAdapter')
                .mockReturnValue({
                    checkPermission: jest.fn(async () => 'granted'),
                    scanDirectory: jest.fn(async () => ({})),
                    deleteItem
                });

            try {
                const manager = new FontDestinationPluginManager();
                await manager.uninstall('/Plugins/harakat_filter-1.0.0.whl');

                const uninstallScript = executedScripts.find((script) =>
                    script.includes('micropip.uninstall(installed_name)')
                );
                expect(uninstallScript).toBeDefined();
                for (const group of [
                    'counterpunch_font_destination_plugins',
                    'counterpunch_compile_filters',
                    'counterpunch_canvas_plugins',
                    'counterpunch_composition_plugins',
                    'counterpunch_character_set_plugins'
                ]) {
                    expect(uninstallScript).toContain(group);
                }
                expect(uninstallScript).toContain('_cp_skills');
                expect(uninstallScript).toContain('_cp_charset_providers');
                expect(deleteItem).toHaveBeenCalledWith(
                    '/Plugins/harakat_filter-1.0.0.whl',
                    false
                );
            } finally {
                isReadySpy.mockRestore();
                getAdapterSpy.mockRestore();
                delete window.pyodide;
            }
        });

        test('removeRevokedPlugins invalidates compile filter cache and re-discovers filters', async () => {
            const {
                fontDestinationPluginManager
            } = require('../js/font-destination-plugin-manager');
            const compileFilterHost = require('../js/compile-filter-host');
            const {
                removeRevokedPlugins
            } = require('../js/installed-plugin-manager');

            const uninstallSpy = jest
                .spyOn(fontDestinationPluginManager, 'uninstall')
                .mockResolvedValue(undefined);
            const invalidateSpy = jest.spyOn(
                compileFilterHost,
                'invalidateCompileFilterCache'
            );
            const discoverSpy = jest
                .spyOn(compileFilterHost, 'discoverCompileFilters')
                .mockResolvedValue([]);

            try {
                const removed = await removeRevokedPlugins(
                    {
                        blocked: [{ package: 'harakat', versions: ['*'] }],
                        plugins: [{ package: 'harakat', name: 'Harakat' }]
                    },
                    ['/Plugins/harakat-1.0.0-py3-none-any.whl']
                );
                expect(removed).toEqual(['Harakat']);
                expect(uninstallSpy).toHaveBeenCalledWith(
                    '/Plugins/harakat-1.0.0-py3-none-any.whl'
                );
                expect(invalidateSpy).toHaveBeenCalledTimes(1);
                expect(discoverSpy).toHaveBeenCalledTimes(1);
            } finally {
                uninstallSpy.mockRestore();
                invalidateSpy.mockRestore();
                discoverSpy.mockRestore();
                document.querySelector('.plugin-removed-toast')?.remove();
            }
        });
    });

    describe('CM-4: NativeAdapter writeFile abort on failure & trailing-slash path normalization', () => {
        const { NativeAdapter } = require('../js/file-system-adapter');

        function createMockDirectory(name = 'root') {
            const dirs = new Map();
            const files = new Map();
            const handle = {
                kind: 'directory',
                name,
                getDirectoryHandle: jest.fn(async (childName, options) => {
                    if (!childName) {
                        throw new TypeError('Empty directory name');
                    }
                    if (dirs.has(childName)) {
                        return dirs.get(childName);
                    }
                    if (options?.create) {
                        const created = createMockDirectory(childName);
                        dirs.set(childName, created);
                        return created;
                    }
                    throw new DOMException('Not found', 'NotFoundError');
                }),
                getFileHandle: jest.fn(async (childName, options) => {
                    if (!childName) {
                        throw new TypeError('Empty file name');
                    }
                    if (files.has(childName)) {
                        return files.get(childName);
                    }
                    if (options?.create) {
                        const created = {
                            kind: 'file',
                            name: childName,
                            createWritable: jest.fn()
                        };
                        files.set(childName, created);
                        return created;
                    }
                    throw new DOMException('Not found', 'NotFoundError');
                }),
                removeEntry: jest.fn(async (childName) => {
                    if (!childName) {
                        throw new TypeError('Empty entry name');
                    }
                    dirs.delete(childName);
                    files.delete(childName);
                }),
                _dirs: dirs,
                _files: files
            };
            return handle;
        }

        test('NativeAdapter.writeFile calls writable.abort() when write fails', async () => {
            const root = createMockDirectory('root');
            const abort = jest.fn(async () => undefined);
            const writable = {
                write: jest.fn(async () => {
                    throw new Error('QuotaExceededError');
                }),
                close: jest.fn(async () => undefined),
                abort
            };
            root._files.set('font.glyphs', {
                kind: 'file',
                name: 'font.glyphs',
                createWritable: jest.fn(async () => writable)
            });

            const adapter = new NativeAdapter('test-key');
            adapter.directoryHandle = root;

            await expect(
                adapter.writeFile('/font.glyphs', 'data')
            ).rejects.toThrow('QuotaExceededError');
            expect(abort).toHaveBeenCalledTimes(1);
            expect(writable.close).not.toHaveBeenCalled();
        });

        test('NativeAdapter handles trailing-slash paths cleanly in getHandleAtPath, createFolder, deleteItem, and renameItem', async () => {
            const root = createMockDirectory('root');
            const adapter = new NativeAdapter('test-key');
            adapter.directoryHandle = root;

            await adapter.createFolder('/foo/bar/');
            const barHandle = await adapter.getHandleAtPath('/foo/bar/');
            expect(barHandle.name).toBe('bar');

            const move = jest.fn(async () => undefined);
            barHandle.move = move;
            await adapter.renameItem('/foo/bar/', 'baz', true);
            expect(move).toHaveBeenCalledWith('baz');

            await adapter.deleteItem('/foo/bar/', true);
            const fooHandle = root._dirs.get('foo');
            expect(fooHandle.removeEntry).toHaveBeenCalledWith('bar', {
                recursive: true
            });

            await expect(adapter.deleteItem('/', true)).rejects.toThrow(
                'Invalid file path'
            );
            await expect(adapter.renameItem('/', 'x', true)).rejects.toThrow(
                'Invalid file path'
            );
        });
    });
});
