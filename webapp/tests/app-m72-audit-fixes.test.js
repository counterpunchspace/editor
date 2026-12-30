/**
 * Cycle 72 General App audit regression tests (AP-1 through AP-5).
 */

describe('Cycle 72 General App audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
        document.body.innerHTML = '';
        delete window.showSaveFilePicker;
        delete window.fontManager;
        delete window.pyodide;
        delete window.stateManager;
        delete window.editorPluginsUI;
    });

    describe('AP-1: clipboard/svg.ts flips multi-path SVGs around shared bounds', () => {
        test('preserves relative vertical positions across separate <path> elements on round-trip', () => {
            const {
                parseSvg,
                serializePathsToSvg
            } = require('../js/clipboard/svg');
            // Stem at y=0..500 and dot above it at y=600..700 (like letter "i").
            const stem = {
                closed: true,
                nodes: [
                    { x: 100, y: 0, nodetype: 'Line' },
                    { x: 200, y: 0, nodetype: 'Line' },
                    { x: 200, y: 500, nodetype: 'Line' },
                    { x: 100, y: 500, nodetype: 'Line' }
                ]
            };
            const dot = {
                closed: true,
                nodes: [
                    { x: 100, y: 600, nodetype: 'Line' },
                    { x: 200, y: 600, nodetype: 'Line' },
                    { x: 200, y: 700, nodetype: 'Line' },
                    { x: 100, y: 700, nodetype: 'Line' }
                ]
            };

            const svg = serializePathsToSvg([stem, dot]);
            expect(svg).toBeTruthy();
            expect((svg.match(/<path\b/g) || []).length).toBe(2);

            const parsed = parseSvg(svg);
            expect(parsed).toBeTruthy();
            expect(parsed.paths).toHaveLength(2);

            const yRanges = parsed.paths.map((path) => ({
                minY: Math.min(...path.nodes.map((n) => n.y)),
                maxY: Math.max(...path.nodes.map((n) => n.y))
            }));
            // Stem is the taller shape (height 500), dot is the shorter shape (height 100).
            const parsedStem = yRanges.find((r) => r.maxY - r.minY === 500);
            const parsedDot = yRanges.find((r) => r.maxY - r.minY === 100);
            expect(parsedStem).toEqual({ minY: 0, maxY: 500 });
            expect(parsedDot).toEqual({ minY: 600, maxY: 700 });
            // Dot must remain ABOVE the stem in font space (Y up).
            expect(parsedDot.minY).toBeGreaterThan(parsedStem.maxY);
        });
    });

    describe('AP-2: github-save-dialogs.ts defaults to commit-branch for open PR on upstream repo', () => {
        test('selects commit-branch (not fork-pr) when canPush is false but canPushPrHead is true', async () => {
            const {
                promptGitHubSavePlan
            } = require('../js/github/github-save-dialogs');

            const planPromise = promptGitHubSavePlan({
                spec: { owner: 'upstream', repo: 'font-repo' },
                login: 'alice',
                ref: { kind: 'pr', number: 42 },
                defaultBranch: 'main',
                currentBranch: 'fix-kerning',
                canPush: false,
                canPushPrHead: true,
                pullRequest: {
                    number: 42,
                    state: 'open',
                    title: 'Fix kerning',
                    url: 'https://github.com/upstream/font-repo/pull/42',
                    headRef: 'fix-kerning',
                    headSha: 'abc1234',
                    headOwner: 'alice',
                    headRepo: 'font-repo',
                    baseRef: 'main'
                },
                branches: [{ name: 'main', sha: 'def5678' }],
                defaultCommitMessage: 'Update font'
            });

            const checkedRadios = document.querySelectorAll(
                'input[name="gh-save-mode"]:checked'
            );
            expect(checkedRadios).toHaveLength(1);
            expect(checkedRadios[0]?.value).toBe('commit-branch');
            const forkRadio = document.querySelector(
                'input[name="gh-save-mode"][value="fork-pr"]'
            );
            expect(forkRadio?.checked).toBe(false);
            expect(forkRadio?.hasAttribute('checked')).toBe(false);
            const branchOptions = document.querySelector(
                '[data-branch-options]'
            );
            expect(branchOptions?.hidden).toBe(true);

            document.querySelector('[data-submit]').click();
            const plan = await planPromise;
            expect(plan).toMatchObject({
                mode: 'commit-branch',
                targetOwner: 'alice',
                targetRepo: 'font-repo',
                branch: 'fix-kerning',
                openPullRequest: false
            });
        });
    });

    describe('AP-3: AssistantChatSession guards multi-tool loop, backoff, and post-reset state', () => {
        const makeProfile = () => ({
            id: 'test',
            tools: [
                {
                    type: 'function',
                    function: {
                        name: 'tool_a',
                        description: '',
                        parameters: {}
                    }
                },
                {
                    type: 'function',
                    function: {
                        name: 'tool_b',
                        description: '',
                        parameters: {}
                    }
                }
            ],
            editPermissions: (toggle) => ({
                fontEdits: false,
                documentEdits: toggle
            }),
            editDisabledHint: 'Turn editing on',
            buildSystemPrompt: async () => 'system'
        });

        test('stop() during tool call #1 prevents tool call #2 from executing', async () => {
            const {
                AssistantChatSession
            } = require('../js/assistant/chat-session');
            const executed = [];
            let resolveToolA;
            const executeToolCall = jest.fn((call) => {
                executed.push(call.function.name);
                if (call.function.name === 'tool_a') {
                    return new Promise((resolve) => {
                        resolveToolA = resolve;
                    });
                }
                return Promise.resolve('ran tool_b');
            });
            const streamRound = jest.fn().mockResolvedValueOnce({
                text: '',
                toolCalls: [
                    { id: 'c1', function: { name: 'tool_a', arguments: '{}' } },
                    { id: 'c2', function: { name: 'tool_b', arguments: '{}' } }
                ],
                done: true
            });

            const session = new AssistantChatSession({
                profile: makeProfile(),
                host: { executeToolCall, streamRound },
                allowEdits: true
            });

            const sendPromise = session.send('Run two tools');
            await Promise.resolve();
            await Promise.resolve();
            expect(executed).toEqual(['tool_a']);

            session.stop();
            resolveToolA('done a');

            const reason = await sendPromise;
            expect(reason).toBe('stopped');
            expect(executed).toEqual(['tool_a']);
            expect(streamRound).toHaveBeenCalledTimes(1);
        });

        test('reset() during in-flight turn prevents stale usage, errors, and turn-finished from polluting new chat', async () => {
            const {
                AssistantChatSession
            } = require('../js/assistant/chat-session');
            let rejectRound;
            let capturedOnChunk;
            const streamRound = jest.fn(
                (_messages, onChunk) =>
                    new Promise((_resolve, reject) => {
                        capturedOnChunk = onChunk;
                        rejectRound = reject;
                    })
            );
            const session = new AssistantChatSession({
                profile: makeProfile(),
                host: {
                    executeToolCall: jest.fn(),
                    streamRound
                },
                allowEdits: true
            });

            const turnFinished = jest.fn();
            session.on('turn-finished', turnFinished);

            const sendPromise = session.send('First chat');
            await Promise.resolve();

            // User starts a New Chat while the first request is in flight.
            session.reset();
            expect(session.isStreaming).toBe(false);
            expect(session.transcript).toEqual([]);

            // Late chunk and non-abort error from the old request arrive after reset.
            capturedOnChunk('stale chunk');
            rejectRound(new Error('late network error'));

            await sendPromise;
            expect(session.transcript).toEqual([]);
            expect(session.sessionTotals).toEqual({});
            expect(turnFinished).not.toHaveBeenCalled();
        });

        test('stop() aborts reconnect backoff immediately without waiting for timer', async () => {
            const {
                AssistantChatSession
            } = require('../js/assistant/chat-session');
            const streamRound = jest.fn().mockResolvedValueOnce({
                text: '',
                toolCalls: null,
                done: false,
                connectionDropped: true,
                dropError: 'dropped'
            });
            const session = new AssistantChatSession({
                profile: makeProfile(),
                host: {
                    executeToolCall: jest.fn(),
                    streamRound
                },
                allowEdits: true
            });

            const start = Date.now();
            const sendPromise = session.send('Hello');
            await Promise.resolve();
            await Promise.resolve();
            expect(session.status).toContain('Reconnecting');

            session.stop();
            const reason = await sendPromise;
            const elapsed = Date.now() - start;

            expect(reason).toBe('stopped');
            expect(elapsed).toBeLessThan(350);
            expect(streamRound).toHaveBeenCalledTimes(1);
        });
    });

    describe('AP-4: binary-font-export.ts guards font identity across unsaved fonts and compileFullFont()', () => {
        function setupBinaryExportMocks(initialFont) {
            const persistedDestinations = new Map();
            const writeMock = jest.fn().mockResolvedValue(undefined);
            const closeMock = jest.fn().mockResolvedValue(undefined);
            const createWritableMock = jest.fn().mockResolvedValue({
                write: writeMock,
                close: closeMock
            });
            const setPersistedMock = jest.fn((key, value) => {
                persistedDestinations.set(key, value);
                return Promise.resolve();
            });
            const alertSpy = jest.spyOn(window, 'alert').mockImplementation();
            let resolvePicker;
            const showSaveFilePickerMock = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolvePicker = resolve;
                    })
            );
            let resolveCompile;
            const compileCachedMock = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveCompile = resolve;
                    })
            );

            window.fontManager = {
                currentFont: initialFont,
                workerCacheUpdatePromise: null,
                buildWorkerSeedYjsState: jest.fn(() => new Uint8Array([4, 5])),
                buildWorkerSeedDocumentSet: jest.fn(() => [
                    { documentId: 'font-core', bytes: new Uint8Array([4, 5]) }
                ]),
                getGlyphResidency: jest.fn(() => ({ resident: 2, total: 2 })),
                hydrateAllLocalGlyphs: jest.fn().mockResolvedValue(undefined)
            };
            window.showSaveFilePicker = showSaveFilePickerMock;

            jest.doMock('../js/font-compilation', () => ({
                awaitStableWorkerState: jest.fn().mockResolvedValue(undefined),
                fontCompilation: {
                    awaitWorkerDocumentSync: jest
                        .fn()
                        .mockResolvedValue(undefined),
                    hasWorkerCacheDocument: jest.fn(() => true)
                },
                fullFontCompilation: {
                    bootstrapWorkerCacheFromFontState: jest
                        .fn()
                        .mockResolvedValue(undefined),
                    seedWorkerDocumentSet: jest
                        .fn()
                        .mockResolvedValue(undefined),
                    compileCached: compileCachedMock,
                    setCompileFeatureOverlay: jest.fn(),
                    sendMessage: jest.fn().mockResolvedValue(undefined)
                }
            }));
            jest.doMock('../js/logger', () => ({
                Logger: class {
                    log() {}
                    warn() {}
                    error() {}
                }
            }));
            jest.doMock('idb-keyval', () => ({
                get: jest.fn((key) =>
                    Promise.resolve(persistedDestinations.get(key))
                ),
                set: setPersistedMock,
                del: jest.fn().mockResolvedValue(undefined)
            }));
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    deliverExportedFont: jest.fn()
                }
            }));
            jest.doMock('../js/ui/confirm-dialog', () => ({
                showProceedDialog: jest.fn().mockResolvedValue(true)
            }));

            return {
                alertSpy,
                createWritableMock,
                setPersistedMock,
                getResolvePicker: () => resolvePicker,
                getResolveCompile: () => resolveCompile
            };
        }

        test('aborts export when switching between two unsaved fonts while picker is open', async () => {
            const unsavedA = { documentState: { changeVersion: 1 } };
            const unsavedB = { documentState: { changeVersion: 1 } };
            const ctx = setupBinaryExportMocks(unsavedA);
            const { exportBinaryFontAs } = require('../js/binary-font-export');

            const exportPromise = exportBinaryFontAs();
            for (let i = 0; i < 6; i++) await Promise.resolve();

            // Switch to a different unsaved font (both have storageKey === null).
            window.fontManager.currentFont = unsavedB;
            ctx.getResolvePicker()({
                name: 'UnsavedA.ttf',
                createWritable: ctx.createWritableMock
            });

            await exportPromise;
            expect(ctx.createWritableMock).not.toHaveBeenCalled();
            expect(ctx.alertSpy).toHaveBeenCalledWith(
                expect.stringContaining('active font changed')
            );
        });

        test('aborts write and destination caching when active font switches during compileFullFont()', async () => {
            const fontA = {
                path: '/fonts/A.babelfont',
                documentState: { changeVersion: 1 },
                sourcePlugin: { getId: () => 'disk' }
            };
            const fontB = {
                path: '/fonts/B.babelfont',
                documentState: { changeVersion: 1 },
                sourcePlugin: { getId: () => 'disk' }
            };
            const ctx = setupBinaryExportMocks(fontA);
            const { exportBinaryFontAs } = require('../js/binary-font-export');

            const exportPromise = exportBinaryFontAs();
            for (let i = 0; i < 6; i++) await Promise.resolve();

            ctx.getResolvePicker()({
                name: 'A.ttf',
                createWritable: ctx.createWritableMock
            });
            for (let i = 0; i < 100 && !ctx.getResolveCompile(); i++)
                await Promise.resolve();

            // Switch font while compileCached is in flight.
            window.fontManager.currentFont = fontB;
            ctx.getResolveCompile()({
                result: new Uint8Array([9, 9, 9]),
                filename: 'A.ttf',
                time_taken: 5
            });

            await exportPromise;
            expect(ctx.createWritableMock).not.toHaveBeenCalled();
            expect(ctx.setPersistedMock).not.toHaveBeenCalled();
            expect(ctx.alertSpy).toHaveBeenCalledWith(
                expect.stringContaining('active font changed')
            );
        });
    });

    describe('AP-5: CanvasPluginManager.discoverPlugins() avoids destroyed PyProxy calls and concurrent leaks', () => {
        test('does not invoke destroyed PyProxy during in-flight rediscovery and destroys stale concurrent results', async () => {
            const deferredRuns = [];
            jest.doMock('../js/skills/host-python', () => ({
                ...jest.requireActual('../js/skills/host-python'),
                runHostPythonAsync: jest.fn(
                    () =>
                        new Promise((resolve) => {
                            deferredRuns.push(resolve);
                        })
                )
            }));
            jest.doMock('../js/logger', () => ({
                Logger: class {
                    log() {}
                    warn() {}
                    error() {}
                }
            }));
            jest.doMock('../js/window-ui-state', () => ({
                getEnabledCanvasPluginIds: () => ['p1'],
                setEnabledCanvasPluginIds: jest.fn()
            }));

            window.pyodide = {
                toPy: jest.fn(() => ({ destroy: jest.fn() }))
            };

            const {
                CanvasPluginManager
            } = require('../js/canvas-plugin-manager');
            const manager = new CanvasPluginManager();

            const makePluginProxy = (label) => {
                let destroyed = false;
                const draw_above = jest.fn(() => {
                    if (destroyed) {
                        throw new Error(
                            `PyProxy ${label} has already been destroyed`
                        );
                    }
                });
                const destroy = jest.fn(() => {
                    destroyed = true;
                });
                return {
                    label,
                    instance: { draw_above, destroy },
                    destroy,
                    draw_above
                };
            };

            const p1Old = makePluginProxy('old');
            const discovery1 = manager.discoverPlugins();
            deferredRuns.shift()({
                toJs: () => [
                    {
                        name: 'Plugin 1',
                        version: '1.0.0',
                        entry_point: 'p1',
                        instance: p1Old.instance
                    }
                ],
                destroy: jest.fn()
            });
            await discovery1;

            // Start rediscovery #2 and concurrent rediscovery #3.
            const discovery2 = manager.discoverPlugins();
            // Old proxy was destroyed; a canvas draw during the await must NOT call it.
            expect(p1Old.destroy).toHaveBeenCalledTimes(1);
            await manager.drawPluginsAbove({}, 'A', {}, {});
            expect(p1Old.draw_above).not.toHaveBeenCalled();

            const discovery3 = manager.discoverPlugins();
            const p1Stale = makePluginProxy('stale-run-2');
            const p1Fresh = makePluginProxy('fresh-run-3');

            // Resolve run #3 first, then stale run #2.
            const resolveRun2 = deferredRuns.shift();
            const resolveRun3 = deferredRuns.shift();
            resolveRun3({
                toJs: () => [
                    {
                        name: 'Plugin 1 Fresh',
                        version: '2.0.0',
                        entry_point: 'p1',
                        instance: p1Fresh.instance
                    }
                ],
                destroy: jest.fn()
            });
            await discovery3;

            resolveRun2({
                toJs: () => [
                    {
                        name: 'Plugin 1 Stale',
                        version: '1.5.0',
                        entry_point: 'p1',
                        instance: p1Stale.instance
                    }
                ],
                destroy: jest.fn()
            });
            await discovery2;

            // Stale run #2's proxy must be destroyed and must NOT overwrite fresh run #3.
            expect(p1Stale.destroy).toHaveBeenCalledTimes(1);
            expect(p1Fresh.destroy).not.toHaveBeenCalled();
            await manager.drawPluginsAbove({}, 'A', {}, {});
            expect(p1Fresh.draw_above).toHaveBeenCalledTimes(1);
            expect(p1Stale.draw_above).not.toHaveBeenCalled();
        });
    });
});
