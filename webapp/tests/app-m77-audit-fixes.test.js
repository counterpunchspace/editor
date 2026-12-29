/**
 * @jest-environment jsdom
 */
/**
 * Cycle 77 General App audit regression tests (AP-1 through AP-4).
 */

async function flushMicrotasks(turns = 12) {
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

class FakeBroadcastChannel {
    static channels = new Map();

    constructor(name) {
        this.name = name;
        this.onmessage = null;
        this._listeners = new Set();
        let peers = FakeBroadcastChannel.channels.get(name);
        if (!peers) {
            peers = new Set();
            FakeBroadcastChannel.channels.set(name, peers);
        }
        peers.add(this);
    }

    addEventListener(type, fn) {
        if (type === 'message') this._listeners.add(fn);
    }

    removeEventListener(type, fn) {
        if (type === 'message') this._listeners.delete(fn);
    }

    postMessage(data) {
        const peers = FakeBroadcastChannel.channels.get(this.name);
        if (!peers) return;
        for (const peer of peers) {
            if (peer === this) continue;
            const event = { data };
            peer.onmessage?.(event);
            for (const fn of peer._listeners) {
                fn(event);
            }
        }
    }

    close() {
        FakeBroadcastChannel.channels.get(this.name)?.delete(this);
    }

    static reset() {
        FakeBroadcastChannel.channels.clear();
    }
}

describe('Cycle 77 General App audit fixes', () => {
    const originalBroadcastChannel = global.BroadcastChannel;
    const originalFetch = global.fetch;

    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
        FakeBroadcastChannel.reset();
        global.BroadcastChannel = originalBroadcastChannel;
        global.fetch = originalFetch;
        document.body.innerHTML = '';
        localStorage.clear();
        delete window.pyodide;
        delete window.beforePythonExecution;
        delete window.afterPythonExecution;
        delete window.pythonExecutionHistoryContext;
        delete window.setFontLoadingState;
        delete window.fontManager;
        delete window.patchSyncEngine;
        delete window.saveButton;
        delete window.counterpunchWindows;
        delete window.focusView;
        delete window.getCurrentFocusedView;
        delete window.resizableViews;
        delete window.VIEW_SETTINGS;
        delete window.updateLoadingStatus;
        delete window.glyphOverviewFilterManager;
        delete window.__settingsFolderService;
    });

    describe('AP-1: python-package-lazy-loader preserves sync beforePythonExecution & awaits concurrent installs', () => {
        test('sync pyodide.runPython on a local sparse font forwards { sync: true } synchronously without leaking an async transaction', async () => {
            const hydration = deferred();
            let beginCount = 0;
            let endCount = 0;
            let suppressionDepth = 0;

            window.fontManager = {
                isLocalSparseFont: () => true,
                ensureLocalGlyphsHydrated: jest.fn(() => hydration.promise),
                hydrateAllLocalGlyphs: jest.fn(() => hydration.promise),
                currentFont: {
                    babelfontJson: '{"glyphs":[]}',
                    babelfontData: { glyphs: [] },
                    syncJsonFromModel: jest.fn()
                },
                updateDirtyIndicator: jest.fn()
            };
            window.patchSyncEngine = {
                beginTransaction: jest.fn(() => {
                    beginCount += 1;
                }),
                endTransaction: jest.fn(() => {
                    endCount += 1;
                    return { changeLogEntries: [] };
                }),
                beginRecordingSuppression: jest.fn(() => {
                    suppressionDepth += 1;
                    let released = false;
                    return () => {
                        if (!released) {
                            released = true;
                            suppressionDepth -= 1;
                        }
                    };
                }),
                setRecordingSuppressed: jest.fn(),
                applySyntheticChangeSet: jest.fn()
            };

            window.pyodide = {
                runPython: jest.fn(() => 2),
                runPythonAsync: jest.fn(async () => 2)
            };

            require('../js/python-ui-sync');
            require('../js/python-post-execution');
            require('../js/python-execution-wrapper');
            require('../js/python-package-lazy-loader');

            // Direct check: sync beforePythonExecution must return a context object, not a Promise.
            const directCtx = window.beforePythonExecution('1 + 1', {
                sync: true
            });
            expect(directCtx).toBeTruthy();
            expect(typeof directCtx.then).not.toBe('function');
            expect(directCtx.transactionStarted).toBe(true);
            // Close the transaction opened by directCtx
            await window.afterPythonExecution({ succeeded: true }, directCtx);
            expect(beginCount).toBe(1);
            expect(endCount).toBe(1);
            expect(suppressionDepth).toBe(0);

            // End-to-end sync pyodide.runPython call must balance begin/end and never trigger async hydration
            const result = window.pyodide.runPython('font.glyphs');
            expect(result).toBe(2);
            expect(
                window.fontManager.hydrateAllLocalGlyphs
            ).not.toHaveBeenCalled();

            hydration.resolve();
            await flushMicrotasks();

            expect(beginCount).toBe(2);
            expect(endCount).toBe(2);
            expect(suppressionDepth).toBe(0);
        });

        test('concurrent async Python executions importing the same lazy package wait for the in-flight install', async () => {
            const installGate = deferred();
            let numpyInstalled = false;
            let installCalls = 0;

            window.pyodide = {
                runPython: jest.fn(),
                runPythonAsync: jest.fn(async (code) => {
                    if (code.includes('micropip.install')) {
                        installCalls += 1;
                        await installGate.promise;
                        numpyInstalled = true;
                        return;
                    }
                    if (!numpyInstalled) {
                        throw new Error(
                            "ModuleNotFoundError: No module named 'numpy'"
                        );
                    }
                    return 'ok';
                })
            };

            require('../js/python-execution-wrapper');
            require('../js/python-package-lazy-loader');

            const run1 = window.pyodide.runPythonAsync('import numpy as np\n1');
            const run2 = window.pyodide.runPythonAsync('import numpy as np\n2');

            await flushMicrotasks();
            expect(installCalls).toBe(1);

            installGate.resolve();
            const [res1, res2] = await Promise.all([run1, run2]);
            expect(res1).toBe('ok');
            expect(res2).toBe('ok');
            expect(installCalls).toBe(1);
        });
    });

    describe('AP-2: font-window handover refuses takeover when cloud edits are unsynced or save is in flight', () => {
        function setupHandoverTest({
            documentKey = 'cloud://asset-1',
            currentFont,
            hasUnsyncedChanges = () => false,
            shouldShowDirtyState = () => false,
            isSaving = false
        }) {
            global.BroadcastChannel = FakeBroadcastChannel;
            window.BroadcastChannel = FakeBroadcastChannel;
            window.fontManager = {
                currentFont,
                hasUnsyncedChanges,
                shouldShowDirtyState
            };
            window.saveButton = { isSaving };
            const closeSpy = jest
                .spyOn(window, 'close')
                .mockImplementation(() => {});

            const fontWindow = require('../js/font-windows/font-window');
            window.counterpunchWindows.documentKey = documentKey;
            return { fontWindow, closeSpy };
        }

        test('refuses handover and does not close when cloud font has unsynced changes (documentState.isUnsaved is false)', async () => {
            const { fontWindow, closeSpy } = setupHandoverTest({
                currentFont: {
                    documentState: { isUnsaved: false },
                    isCloudBacked: () => true
                },
                hasUnsyncedChanges: () => true,
                shouldShowDirtyState: () => true
            });

            const replies = [];
            const requester = new FakeBroadcastChannel('counterpunch-handover');
            requester.addEventListener('message', ({ data }) => {
                if (data?.type === 'reply') replies.push(data);
            });
            requester.postMessage({
                type: 'request',
                key: 'cloud://asset-1',
                instance: 'win-new'
            });

            expect(replies).toHaveLength(1);
            expect(replies[0].ok).toBe(false);
            expect(fontWindow.isHandingOver()).toBe(false);
            expect(closeSpy).not.toHaveBeenCalled();
            requester.close();
        });

        test('refuses handover and does not close while saveButton.isSaving is true', async () => {
            const { fontWindow, closeSpy } = setupHandoverTest({
                documentKey: 'disk://doc-1/Test.ufo',
                currentFont: {
                    documentState: { isUnsaved: false },
                    isCloudBacked: () => false
                },
                isSaving: true
            });

            const replies = [];
            const requester = new FakeBroadcastChannel('counterpunch-handover');
            requester.addEventListener('message', ({ data }) => {
                if (data?.type === 'reply') replies.push(data);
            });
            requester.postMessage({
                type: 'request',
                key: 'disk://doc-1/Test.ufo',
                instance: 'win-new'
            });

            expect(replies).toHaveLength(1);
            expect(replies[0].ok).toBe(false);
            expect(fontWindow.isHandingOver()).toBe(false);
            expect(closeSpy).not.toHaveBeenCalled();
            requester.close();
        });
    });

    describe('AP-3: glyph-overview-filters refreshes on rename/delete without FileSystemObserver and cleans non-tail activeFilters on folder delete', () => {
        function createMemoryBrowserStore(initialFiles = {}, initialDirs = []) {
            const files = { ...initialFiles };
            const dirs = new Set(['/Filters', ...initialDirs]);
            const parentOf = (p) => p.slice(0, p.lastIndexOf('/'));
            return {
                files,
                dirs,
                fileExists: jest.fn(async (p) => p in files || dirs.has(p)),
                readFile: jest.fn(async (p) => files[p]),
                writeFile: jest.fn(async (p, text) => {
                    files[p] = text;
                }),
                createFolder: jest.fn(async (p) => {
                    dirs.add(p);
                }),
                renameItem: jest.fn(async (oldPath, newName) => {
                    const folder = parentOf(oldPath);
                    const nextPath = `${folder}/${newName}`;
                    files[nextPath] = files[oldPath];
                    delete files[oldPath];
                }),
                deleteItem: jest.fn(async (p, isDir) => {
                    if (isDir) {
                        for (const key of Object.keys(files)) {
                            if (key.startsWith(`${p}/`)) delete files[key];
                        }
                        for (const d of [...dirs]) {
                            if (d === p || d.startsWith(`${p}/`))
                                dirs.delete(d);
                        }
                    } else {
                        delete files[p];
                    }
                }),
                scanDirectory: jest.fn(async (p) => {
                    const entries = {};
                    for (const f of Object.keys(files)) {
                        if (parentOf(f) === p) {
                            entries[f.slice(p.length + 1)] = {
                                path: f,
                                is_dir: false
                            };
                        }
                    }
                    for (const d of dirs) {
                        if (d !== p && parentOf(d) === p) {
                            entries[d.slice(p.length + 1)] = {
                                path: d,
                                is_dir: true
                            };
                        }
                    }
                    return entries;
                }),
                listFilesRecursive: jest.fn(async (p) =>
                    Object.keys(files)
                        .filter((f) => f.startsWith(`${p}/`))
                        .map((f) => ({ path: f, is_dir: false }))
                )
            };
        }

        function setupFilterManager(store) {
            jest.doMock('idb-keyval', () => ({
                get: jest.fn(async () => undefined),
                set: jest.fn(async () => {}),
                del: jest.fn(async () => {}),
                update: jest.fn(async () => {})
            }));
            jest.doMock('tippy.js', () => ({
                __esModule: true,
                default: jest.fn(() => ({
                    props: {},
                    destroy: jest.fn(),
                    setProps: jest.fn(),
                    show: jest.fn(),
                    hide: jest.fn()
                }))
            }));
            jest.doMock('tippy.js/dist/tippy.css', () => ({}), {
                virtual: true
            });
            jest.doMock('../js/ui/confirm-dialog', () => ({
                showProceedDialog: jest.fn(async () => true)
            }));
            jest.doMock('../js/browser-filter-store', () => ({
                BrowserFilterStore: class {},
                browserFilterStore: store
            }));

            const {
                GlyphOverviewFilterManager
            } = require('../js/glyph-overview-filters');
            const manager = new GlyphOverviewFilterManager();
            manager.observerSupported = false;
            manager.sidebarContainer = document.createElement('div');
            jest.spyOn(manager, 'renderSidebar').mockImplementation(() => {});
            jest.spyOn(manager, 'updateActiveItemClasses').mockImplementation(
                () => {}
            );
            jest.spyOn(manager, 'saveActiveState').mockImplementation(() => {});
            jest.spyOn(manager, 'applyCachedFilterResults').mockImplementation(
                () => {}
            );
            jest.spyOn(manager, 'updateGroupHighlighting').mockImplementation(
                () => {}
            );
            return manager;
        }

        test('renameFilter refreshes userFilters without FileSystemObserver (OPFS browserFilterStore)', async () => {
            const store = createMemoryBrowserStore({
                '/Filters/old.py': 'def classify_glyph(g): return True\n'
            });
            const manager = setupFilterManager(store);
            await manager.discoverUserFilters(true);
            expect(manager.userFilters.map((f) => f.filePath)).toEqual([
                '/Filters/old.py'
            ]);

            const itemEl = document.createElement('div');
            const labelEl = document.createElement('span');
            labelEl.className = 'glyph-filter-item-label';
            labelEl.textContent = 'old';
            itemEl.appendChild(labelEl);
            document.body.appendChild(itemEl);

            const plugin = manager.userFilters[0];
            void manager.renameFilter(plugin, itemEl);
            const input = itemEl.querySelector('input');
            expect(input).toBeTruthy();
            input.value = 'renamed';
            input.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
            );

            await flushMicrotasks(20);
            expect(store.renameItem).toHaveBeenCalledWith(
                '/Filters/old.py',
                'renamed.py',
                false
            );
            expect(manager.userFilters.map((f) => f.filePath)).toEqual([
                '/Filters/renamed.py'
            ]);
        });

        test('deleteFilter refreshes userFilters without FileSystemObserver (OPFS browserFilterStore)', async () => {
            const store = createMemoryBrowserStore({
                '/Filters/stale.py': 'def classify_glyph(g): return True\n'
            });
            const manager = setupFilterManager(store);
            jest.spyOn(window, 'confirm').mockReturnValue(true);

            await manager.discoverUserFilters(true);
            expect(manager.userFilters).toHaveLength(1);

            await manager.deleteFilter(manager.userFilters[0]);
            expect(store.deleteItem).toHaveBeenCalledWith(
                '/Filters/stale.py',
                false
            );
            expect(manager.userFilters).toHaveLength(0);
        });

        test('deleteUserFilterFolder preserves remaining activeFilters instead of clearing all when deleted-folder filter is active', async () => {
            const store = createMemoryBrowserStore(
                {
                    '/Filters/MyFolder/inside.py':
                        'def classify_glyph(g): return True\n'
                },
                ['/Filters/MyFolder']
            );
            const manager = setupFilterManager(store);
            await manager.discoverUserFilters(true);

            const insidePlugin = manager.userFilters.find(
                (f) => f.filePath === '/Filters/MyFolder/inside.py'
            );
            const otherPlugin = {
                path: 'basic',
                keyword: 'com.context.allglyphs',
                display_name: 'All Glyphs',
                isUserFilter: false,
                classifications: new Map()
            };
            expect(insidePlugin).toBeTruthy();

            // insidePlugin is the activeFilter tail alongside otherPlugin.
            manager.activeFilters = [otherPlugin, insidePlugin];

            await manager.deleteUserFilterFolder({
                path: 'user/MyFolder',
                displayName: 'MyFolder',
                children: new Map(),
                plugins: [insidePlugin],
                expanded: true
            });

            expect(manager.activeFilters).toEqual([otherPlugin]);
        });
    });

    describe('AP-4: DocsViewer clears failed manifest loadPromise and guards stale showPage responses', () => {
        function mountDocsDom() {
            Element.prototype.scrollIntoView = jest.fn();
            document.body.innerHTML = `
                <div id="app-shell">
                    <div class="container"></div>
                    <div id="docs-divider"></div>
                    <aside id="view-docs">
                        <nav id="docs-toc"></nav>
                        <article id="docs-article"></article>
                        <button id="docs-close-btn" type="button"></button>
                    </aside>
                </div>
            `;
            window.VIEW_SETTINGS = { animation: { enabled: false } };
            window.focusView = jest.fn();
            window.getCurrentFocusedView = jest.fn(() => 'view-docs');
        }

        const MANIFEST = {
            version: 1,
            defaultId: 'page-a',
            nodes: [
                {
                    id: 'page-a',
                    title: 'Page A',
                    kind: 'page',
                    path: 'page-a.md'
                },
                {
                    id: 'page-b',
                    title: 'Page B',
                    kind: 'page',
                    path: 'page-b.md'
                }
            ]
        };

        test('retries manifest loading after a transient fetch failure', async () => {
            mountDocsDom();
            let manifestAttempts = 0;
            global.fetch = jest.fn(async (url) => {
                if (String(url).includes('manifest.json')) {
                    manifestAttempts += 1;
                    if (manifestAttempts === 1) {
                        throw new Error('offline');
                    }
                    return {
                        ok: true,
                        json: async () => MANIFEST,
                        text: async () => JSON.stringify(MANIFEST)
                    };
                }
                return {
                    ok: true,
                    text: async () => '# Hello Page A'
                };
            });

            const { DocsViewer } = require('../js/docs-viewer');
            const viewer = new DocsViewer();

            await expect(viewer.open('page-a')).rejects.toThrow('offline');
            await viewer.open('page-a');

            expect(manifestAttempts).toBe(2);
            expect(
                document.getElementById('docs-article').textContent
            ).toContain('Hello Page A');
        });

        test('ignores stale showPage response when a newer page already rendered', async () => {
            mountDocsDom();
            const pageAFetch = deferred();

            global.fetch = jest.fn(async (url) => {
                const s = String(url);
                if (s.includes('manifest.json')) {
                    return {
                        ok: true,
                        json: async () => MANIFEST
                    };
                }
                if (s.includes('page-a.md')) {
                    return {
                        ok: true,
                        text: () => pageAFetch.promise
                    };
                }
                if (s.includes('page-b.md')) {
                    return {
                        ok: true,
                        text: async () => '# Page B Content'
                    };
                }
                throw new Error(`Unexpected fetch: ${s}`);
            });

            const { DocsViewer } = require('../js/docs-viewer');
            const viewer = new DocsViewer();

            const openA = viewer.open('page-a');
            await flushMicrotasks();
            const openB = viewer.open('page-b');
            await openB;

            expect(
                document.getElementById('docs-article').textContent
            ).toContain('Page B Content');

            // Now resolve the slower, stale page-a fetch.
            pageAFetch.resolve('# Stale Page A Content');
            await openA;

            expect(
                document.getElementById('docs-article').textContent
            ).toContain('Page B Content');
            expect(
                document.getElementById('docs-article').textContent
            ).not.toContain('Stale Page A Content');
        });
    });
});
