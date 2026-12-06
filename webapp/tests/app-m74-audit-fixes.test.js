/**
 * @jest-environment jsdom
 */
/**
 * Cycle 74 General App audit regression tests (AP-1 through AP-4).
 */

if (typeof globalThis.structuredClone === 'undefined') {
    globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        json: async () => body
    };
}

function bytesResponse(text, status = 200) {
    const bytes = new TextEncoder().encode(text);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        arrayBuffer: async () =>
            bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength
            )
    };
}

async function flushMicrotasks(turns = 8) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 74 General App audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
        jest.useRealTimers();
        document.body.innerHTML = '';
        delete global.fetch;
        delete window.currentFontModel;
        delete window.fontCompilation;
        delete window.findGlyphDialog;
    });

    describe('AP-1: GitHubAdapter.forget clears latestCommitShas and readFile honors pending.deletes', () => {
        function createAdapter() {
            const {
                GitHubAdapter
            } = require('../js/filesystem-plugins/plugins/github-adapter');
            return new GitHubAdapter({
                credential: {
                    token: 'ghp_test',
                    login: 'tester',
                    avatarUrl: null
                },
                repositories: [
                    {
                        owner: 'acme',
                        repo: 'fonts',
                        defaultBranch: 'main',
                        baseBranch: 'main',
                        workingBranch: null,
                        private: false
                    }
                ],
                load: () => Promise.resolve()
            });
        }

        test('forget() clears latestCommitShas while commit() preserves the newly committed SHA', async () => {
            const rawUrls = [];
            let remoteTreeSha = 'blob-sha-1';
            let remoteHeadSha = 'commit-sha-0';
            let commitCounter = 0;

            global.fetch = jest.fn(async (url, init) => {
                const href = String(url);
                const method = (init?.method || 'GET').toUpperCase();

                if (href.startsWith('https://raw.githubusercontent.com/')) {
                    rawUrls.push(href);
                    if (href.includes('/commit-sha-1/')) {
                        return bytesResponse('content-v1');
                    }
                    if (href.includes('/refs/heads/main/')) {
                        return bytesResponse('content-v2');
                    }
                    return bytesResponse('unexpected-raw', 404);
                }

                if (href.includes('/git/ref/heads/main') && method === 'GET') {
                    return jsonResponse({ object: { sha: remoteHeadSha } });
                }
                if (href.includes('/git/commits/') && method === 'GET') {
                    return jsonResponse({ tree: { sha: 'base-tree-sha' } });
                }
                if (href.endsWith('/git/trees') && method === 'POST') {
                    return jsonResponse({ sha: 'new-tree-sha' });
                }
                if (href.endsWith('/git/commits') && method === 'POST') {
                    commitCounter += 1;
                    return jsonResponse({ sha: `commit-sha-${commitCounter}` });
                }
                if (
                    href.includes('/git/refs/heads/main') &&
                    method === 'PATCH'
                ) {
                    return jsonResponse({
                        object: { sha: `commit-sha-${commitCounter}` }
                    });
                }
                if (href.includes('/git/trees/main?recursive=1')) {
                    return jsonResponse({
                        sha: 'tree-sha',
                        truncated: false,
                        tree: [
                            {
                                path: 'font.glyphs',
                                type: 'blob',
                                sha: remoteTreeSha,
                                size: 10
                            }
                        ]
                    });
                }
                throw new Error(`Unexpected fetch: ${method} ${href}`);
            });

            const adapter = createAdapter();
            await adapter.writeFile('/acme/fonts/font.glyphs', 'content-v1');
            const committed = await adapter.commit(
                { owner: 'acme', repo: 'fonts' },
                'Update font',
                { target: { owner: 'acme', repo: 'fonts', branch: 'main' } }
            );
            expect(committed?.commitSha).toBe('commit-sha-1');

            // Immediately after commit(), raw fetch should pin to commit-sha-1
            // so Fastly's branch CDN cache cannot serve stale bytes.
            const v1Bytes = await adapter.readFile('/acme/fonts/font.glyphs');
            expect(new TextDecoder().decode(v1Bytes)).toBe('content-v1');
            expect(rawUrls[0]).toContain('/commit-sha-1/font.glyphs');

            // Remote branch advances to commit-sha-2 with a new blob SHA, and
            // the adapter forgets cached state for the repository.
            remoteHeadSha = 'commit-sha-2';
            remoteTreeSha = 'blob-sha-2';
            adapter.forget({ owner: 'acme', repo: 'fonts' });

            // After forget(), raw fetch must NOT use stale commit-sha-1 or
            // poison blobCache under blob-sha-2.
            const v2Bytes = await adapter.readFile('/acme/fonts/font.glyphs');
            expect(new TextDecoder().decode(v2Bytes)).toBe('content-v2');
            expect(rawUrls[1]).toContain('/refs/heads/main/font.glyphs');
        });

        test('readFile() throws not-found when file is buffered in pending.deletes', async () => {
            global.fetch = jest.fn(async (url) => {
                const href = String(url);
                if (href.includes('/git/trees/main?recursive=1')) {
                    return jsonResponse({
                        sha: 'tree-sha',
                        truncated: false,
                        tree: [
                            {
                                path: 'font.glyphs',
                                type: 'blob',
                                sha: 'blob-sha-1',
                                size: 10
                            }
                        ]
                    });
                }
                if (href.startsWith('https://raw.githubusercontent.com/')) {
                    return bytesResponse('remote-content');
                }
                throw new Error(`Unexpected fetch: ${href}`);
            });

            const adapter = createAdapter();
            await adapter.deleteItem('/acme/fonts/font.glyphs', false);

            await expect(
                adapter.readFile('/acme/fonts/font.glyphs')
            ).rejects.toThrow(/font\.glyphs/);
        });
    });

    describe('AP-2: whole-glyph clipboard paste preserves FreeFloating free drawings', () => {
        function makeFont(axisTags = ['wght']) {
            const { Font } = require('../js/babelfont-model');
            const font = new Font({
                upm: 1000,
                version: [1, 0],
                axes: axisTags.map((tag) => ({
                    name: { dflt: tag },
                    tag,
                    id: `axis-${tag}`,
                    min: 100,
                    max: 900,
                    default: 400
                })),
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: Object.fromEntries(
                            axisTags.map((tag) => [tag, 400])
                        )
                    }
                ],
                glyphs: []
            });
            return font;
        }

        test('roundtrips FreeFloating free drawing with location and outlines', () => {
            const {
                applyPasteGlyphsDocument,
                buildGlyphsClipboardDocument,
                serializeFontMastersForClipboard,
                serializeGlyphForClipboard
            } = require('../js/clipboard');

            const sourceFont = makeFont(['wght']);
            const sourceGlyph = sourceFont.addGlyph('a', 'Base');
            const free = sourceGlyph.addDrawing(550, { type: 'FreeFloating' });
            free.location = { wght: 600 };
            free.leftMetricsKey = '=o';
            const path = free.addPath(true);
            path.nodes = [
                { x: 10, y: 20, nodetype: 'Line' },
                { x: 110, y: 20, nodetype: 'Line' },
                { x: 110, y: 120, nodetype: 'Line' }
            ];
            free.addAnchor(60, 140, 'top');

            const serialized = serializeGlyphForClipboard(sourceGlyph);
            const doc = {
                format: 'counterpunch-json',
                ...buildGlyphsClipboardDocument(
                    [serialized],
                    serializeFontMastersForClipboard(sourceFont)
                )
            };

            const targetFont = makeFont(['wght']);
            const result = applyPasteGlyphsDocument(doc, {
                font: targetFont,
                glyphExists: () => true
            });

            expect(result.error).toBeUndefined();
            expect(result.warnings).toEqual([]);
            const pasted = targetFont.findGlyph('a');
            const rawLayers = pasted.data.layers;
            const pastedFree = rawLayers.find(
                (l) => l.master?.type === 'FreeFloating'
            );
            expect(pastedFree).toBeDefined();
            expect(pastedFree.width).toBe(550);
            expect(pastedFree.location).toEqual({ wght: 600 });
            expect(pastedFree.shapes).toHaveLength(1);
            expect(pastedFree.anchors).toHaveLength(1);
            expect(pastedFree.anchors[0].name).toBe('top');
        });

        test('skips FreeFloating free drawing and warns when target axis is missing', () => {
            const { applyPasteGlyphsDocument } = require('../js/clipboard');
            const targetFont = makeFont(['wght']);
            const result = applyPasteGlyphsDocument(
                {
                    format: 'counterpunch-json',
                    kind: 'glyphs',
                    version: 1,
                    masters: [{ id: 'M1', name: 'Regular' }],
                    glyphs: [
                        {
                            name: 'a',
                            layers: [
                                {
                                    master: {
                                        type: 'DefaultForMaster',
                                        masterIndex: 0
                                    },
                                    width: 500,
                                    paths: [],
                                    components: [],
                                    anchors: [],
                                    guides: []
                                },
                                {
                                    master: { type: 'FreeFloating' },
                                    location: { wdth: 75 },
                                    width: 450,
                                    paths: [
                                        {
                                            closed: true,
                                            nodes: [
                                                {
                                                    x: 0,
                                                    y: 0,
                                                    nodetype: 'Line'
                                                },
                                                {
                                                    x: 10,
                                                    y: 0,
                                                    nodetype: 'Line'
                                                }
                                            ]
                                        }
                                    ],
                                    components: [],
                                    anchors: [],
                                    guides: []
                                }
                            ]
                        }
                    ]
                },
                { font: targetFont, glyphExists: () => true }
            );

            expect(result.error).toBeUndefined();
            expect(result.warnings[0]).toMatch(/Skipped 1 free drawing/);
            expect(targetFont.findGlyph('a').data.layers).toHaveLength(1);
        });

        test('preserves FreeFloating drawing inside featureVariations with axisRules', () => {
            const { applyPasteGlyphsDocument } = require('../js/clipboard');
            const targetFont = makeFont(['wght']);
            const axisRules = [{ min: 600, max: 900 }];
            const result = applyPasteGlyphsDocument(
                {
                    format: 'counterpunch-json',
                    kind: 'glyphs',
                    version: 1,
                    masters: [{ id: 'M1', name: 'Regular' }],
                    glyphs: [
                        {
                            name: 'dollar',
                            layers: [
                                {
                                    master: {
                                        type: 'DefaultForMaster',
                                        masterIndex: 0
                                    },
                                    width: 500,
                                    paths: [],
                                    components: [],
                                    anchors: [],
                                    guides: []
                                }
                            ],
                            featureVariations: [
                                {
                                    axisRules,
                                    layers: [
                                        {
                                            master: { type: 'FreeFloating' },
                                            location: { wght: 750 },
                                            width: 520,
                                            paths: [
                                                {
                                                    closed: true,
                                                    nodes: [
                                                        {
                                                            x: 0,
                                                            y: 0,
                                                            nodetype: 'Line'
                                                        },
                                                        {
                                                            x: 20,
                                                            y: 0,
                                                            nodetype: 'Line'
                                                        }
                                                    ]
                                                }
                                            ],
                                            components: [],
                                            anchors: [],
                                            guides: []
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                { font: targetFont, glyphExists: () => true }
            );

            expect(result.error).toBeUndefined();
            const rawLayers = targetFont.findGlyph('dollar').data.layers;
            const variationFree = rawLayers.find(
                (l) => l.master?.type === 'FreeFloating'
            );
            expect(variationFree).toBeDefined();
            expect(variationFree.location).toEqual({ wght: 750 });
            expect(
                variationFree.format_specific?.[
                    'com.schriftgestalt.Glyphs.attr'
                ]?.axisRules
            ).toEqual(axisRules);
        });
    });

    describe('AP-3: Plugin Manager revoked-wheel filtering, renderGeneration guard, and purchase polling cancellation', () => {
        test('refreshPluginUpdateCount excludes blocked plugins removed by applyBlockedPlugins', async () => {
            const uninstall = jest.fn().mockResolvedValue(undefined);
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    getInstalledWheelFiles: jest.fn().mockResolvedValue([
                        {
                            path: '/Plugins/bad_pkg-1.0.0-py3-none-any.whl',
                            is_dir: false
                        }
                    ]),
                    uninstall
                }
            }));
            jest.doMock('../js/compile-filter-host', () => ({
                discoverCompileFilters: jest.fn().mockResolvedValue([]),
                invalidateCompileFilterCache: jest.fn(),
                rememberPluginIdAliases: jest.fn()
            }));

            global.fetch = jest.fn(async () =>
                jsonResponse({
                    plugins: [
                        {
                            package: 'bad-pkg',
                            kind: 'free',
                            name: 'Bad Pkg',
                            description: 'Blocked plugin',
                            currency: 'eur',
                            version: '2.0.0',
                            filename: 'bad_pkg-2.0.0-py3-none-any.whl',
                            sha256: 'abc',
                            releaseNotes: null,
                            purchased: false,
                            types: []
                        }
                    ],
                    blocked: [{ package: 'bad-pkg', versions: ['1.0.0'] }],
                    revoked: []
                })
            );

            const {
                refreshPluginUpdateCount
            } = require('../js/installed-plugin-manager');
            const count = await refreshPluginUpdateCount();
            expect(uninstall).toHaveBeenCalledWith(
                '/Plugins/bad_pkg-1.0.0-py3-none-any.whl'
            );
            expect(count).toBe(0);
        });

        test('renderPluginManager omits revoked wheels from installed state and guards overlapping renders + tippy cleanup', async () => {
            document.body.innerHTML = `
                <div id="plugin-manager-modal" style="display: none">
                    <button id="plugin-manager-modal-close-btn"></button>
                    <div id="plugin-manager-modal-content"></div>
                </div>
            `;

            const tippyInstances = [];
            jest.doMock('tippy.js', () => ({
                __esModule: true,
                default: jest.fn(() => {
                    const inst = {
                        hide: jest.fn(),
                        destroy: jest.fn()
                    };
                    tippyInstances.push(inst);
                    return inst;
                })
            }));
            jest.doMock('../js/settings-folder', () => ({
                settingsFolder: {
                    getAccessState: jest.fn().mockResolvedValue('ready')
                },
                SETTINGS_FOLDER_PATHS: { plugins: '/Plugins' }
            }));
            jest.doMock('../js/compile-filter-host', () => ({
                discoverCompileFilters: jest.fn().mockResolvedValue([]),
                invalidateCompileFilterCache: jest.fn(),
                rememberPluginIdAliases: jest.fn()
            }));
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    getPluginStorageStatus: jest
                        .fn()
                        .mockResolvedValue('ready'),
                    getInstalledWheelFiles: jest.fn().mockResolvedValue([
                        {
                            path: '/Plugins/revoked_pkg-1.0.0-py3-none-any.whl',
                            is_dir: false
                        }
                    ]),
                    uninstall: jest.fn().mockResolvedValue(undefined),
                    getDiagnostics: jest.fn().mockReturnValue([]),
                    discoverCatalogue: jest.fn().mockResolvedValue([])
                }
            }));

            const slowCatalog = createDeferred();
            const fastCatalog = createDeferred();
            let catalogCall = 0;

            jest.doMock('../js/installed-plugin-manager', () => {
                const actual = jest.requireActual(
                    '../js/installed-plugin-manager'
                );
                return {
                    ...actual,
                    fetchPluginCatalog: jest.fn(() => {
                        catalogCall += 1;
                        return catalogCall === 1
                            ? slowCatalog.promise
                            : fastCatalog.promise;
                    }),
                    fetchPluginPurchases: jest.fn().mockResolvedValue({
                        signedIn: true,
                        packages: new Set()
                    }),
                    removeRevokedPlugins: jest
                        .fn()
                        .mockResolvedValue(['Revoked Pkg'])
                };
            });

            const {
                showFontDestinationPluginManager
            } = require('../js/font-destination-plugin-ui');

            const firstOpen = showFontDestinationPluginManager();
            await flushMicrotasks();
            const secondOpen = showFontDestinationPluginManager();
            await flushMicrotasks();

            // Newer (second) render resolves first with revoked_pkg revoked.
            fastCatalog.resolve({
                plugins: [
                    {
                        package: 'revoked-pkg',
                        kind: 'free',
                        name: 'Revoked Pkg',
                        description: 'Fresh catalog entry',
                        currency: 'eur',
                        version: '1.0.0',
                        filename: 'revoked_pkg-1.0.0-py3-none-any.whl',
                        sha256: 'abc',
                        releaseNotes: null,
                        purchased: false,
                        types: []
                    }
                ],
                blocked: [],
                revoked: ['revoked-pkg'],
                billing: { state: 'ready' }
            });
            await secondOpen;

            const content = document.getElementById(
                'plugin-manager-modal-content'
            );
            // Revoked plugin must render as Install (not Uninstall / Installed).
            expect(content.textContent).toContain('Revoked Pkg');
            expect(content.textContent).not.toContain('Installed · v1.0.0');
            expect(
                content.querySelector('.plugin-manager-action')?.textContent
            ).toBe('Install');

            const tippiesAfterSecond = tippyInstances.length;
            expect(tippiesAfterSecond).toBe(1);

            // Older (first) render resolves late with stale data.
            slowCatalog.resolve({
                plugins: [
                    {
                        package: 'stale-pkg',
                        kind: 'free',
                        name: 'Stale Pkg',
                        description: 'Old render',
                        currency: 'eur',
                        version: '1.0.0',
                        filename: 'stale_pkg-1.0.0-py3-none-any.whl',
                        sha256: 'def',
                        releaseNotes: null,
                        purchased: false,
                        types: []
                    }
                ],
                blocked: [],
                revoked: [],
                billing: { state: 'ready' }
            });
            await firstOpen;

            // Stale render must NOT overwrite DOM or allocate extra tippy instances.
            expect(content.textContent).toContain('Revoked Pkg');
            expect(content.textContent).not.toContain('Stale Pkg');
            expect(tippyInstances).toHaveLength(tippiesAfterSecond);
        });

        test('closing the purchase sheet cancels pollPluginPurchase', async () => {
            jest.useFakeTimers();
            document.body.innerHTML = `
                <div id="plugin-manager-modal" style="display: none">
                    <button id="plugin-manager-modal-close-btn"></button>
                    <div id="plugin-manager-modal-content"></div>
                </div>
            `;

            jest.doMock('tippy.js', () => ({
                __esModule: true,
                default: jest.fn(() => ({
                    hide: jest.fn(),
                    destroy: jest.fn()
                }))
            }));
            jest.doMock('../js/settings-folder', () => ({
                settingsFolder: {
                    getAccessState: jest.fn().mockResolvedValue('ready')
                },
                SETTINGS_FOLDER_PATHS: { plugins: '/Plugins' }
            }));
            jest.doMock('../js/compile-filter-host', () => ({
                discoverCompileFilters: jest.fn().mockResolvedValue([]),
                invalidateCompileFilterCache: jest.fn(),
                rememberPluginIdAliases: jest.fn()
            }));
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    getPluginStorageStatus: jest
                        .fn()
                        .mockResolvedValue('ready'),
                    getInstalledWheelFiles: jest.fn().mockResolvedValue([]),
                    uninstall: jest.fn().mockResolvedValue(undefined),
                    getDiagnostics: jest.fn().mockReturnValue([]),
                    discoverCatalogue: jest.fn().mockResolvedValue([])
                }
            }));
            jest.doMock('../js/installed-plugin-manager', () => {
                const actual = jest.requireActual(
                    '../js/installed-plugin-manager'
                );
                return {
                    ...actual,
                    fetchPluginCatalog: jest.fn().mockResolvedValue({
                        plugins: [
                            {
                                package: 'pro-pkg',
                                kind: 'commercial',
                                name: 'Pro Pkg',
                                description: 'Commercial plugin',
                                currency: 'eur',
                                version: '1.0.0',
                                filename: 'pro_pkg-1.0.0-py3-none-any.whl',
                                sha256: 'abc',
                                releaseNotes: null,
                                purchased: false,
                                priceState: 'ready',
                                netCents: 1000,
                                taxCents: 190,
                                grossCents: 1190,
                                types: []
                            }
                        ],
                        blocked: [],
                        revoked: [],
                        billing: {
                            state: 'ready',
                            brand: 'visa',
                            last4: '4242'
                        }
                    }),
                    fetchPluginPurchases: jest.fn().mockResolvedValue({
                        signedIn: true,
                        packages: new Set()
                    }),
                    removeRevokedPlugins: jest.fn().mockResolvedValue([])
                };
            });

            let purchasePollCalls = 0;
            global.fetch = jest.fn(async (url, init) => {
                const method = (init?.method || 'GET').toUpperCase();
                if (method === 'POST') {
                    return jsonResponse({ status: 'processing' });
                }
                purchasePollCalls += 1;
                return jsonResponse({ status: 'processing' });
            });

            const {
                showFontDestinationPluginManager
            } = require('../js/font-destination-plugin-ui');

            await showFontDestinationPluginManager();
            const buyBtn = document.querySelector('.plugin-manager-action');
            buyBtn.click();

            const sheet = document.querySelector('.plugin-purchase-sheet');
            expect(sheet).not.toBeNull();
            const payBtn = sheet.querySelector('.dialog-button-primary');
            const cancelBtn = sheet.querySelector(
                '.plugin-purchase-actions .dialog-button:not(.dialog-button-primary)'
            );

            payBtn.click();
            await flushMicrotasks();
            // 1 initial GET + 1 POST have run; polling is now waiting on setTimeout(2000).
            const callsBeforeClose = purchasePollCalls;

            // User closes the sheet while polling is active.
            cancelBtn.click();
            expect(document.querySelector('.plugin-purchase-sheet')).toBeNull();

            // Advancing timers must not trigger any further poll fetches.
            await jest.advanceTimersByTimeAsync(10_000);
            expect(purchasePollCalls).toBe(callsBeforeClose);
        });
    });

    describe('AP-4: FindGlyphDialog.renderVisiblePreviews guards stale open generations', () => {
        test('stale getGlyphOutlines response from a previous font does not overwrite new font previews or pendingGlyphNames', async () => {
            const renderToCanvas = jest.fn();
            jest.doMock('../js/glyph-tile-renderer-fast', () => ({
                fastGlyphTileRenderer: { renderToCanvas }
            }));

            global.requestAnimationFrame = (callback) => {
                callback(0);
                return 1;
            };

            document.body.innerHTML = `
                <div id="find-glyph-modal" style="display: none">
                    <h3 id="find-glyph-modal-title">Find Glyph</h3>
                    <button id="find-glyph-modal-close-btn"></button>
                    <div id="find-glyph-modal-content"></div>
                </div>
            `;

            const fontARequest = createDeferred();
            const fontBRequest = createDeferred();
            let callCount = 0;

            window.fontCompilation = {
                sendMessage: jest.fn(() => {
                    callCount += 1;
                    return callCount === 1
                        ? fontARequest.promise
                        : fontBRequest.promise;
                })
            };

            window.currentFontModel = {
                glyphs: [{ name: 'A', codepoints: [0x41] }]
            };

            require('../js/find-glyph-dialog');
            Object.defineProperty(
                document.querySelector('.find-glyph-list'),
                'clientHeight',
                { configurable: true, get: () => 500 }
            );

            // Open on Font A (starts fontARequest).
            window.findGlyphDialog.open();
            expect(window.fontCompilation.sendMessage).toHaveBeenCalledTimes(1);

            // Switch to Font B and reopen while Font A's request is still pending.
            window.currentFontModel = {
                glyphs: [{ name: 'A', codepoints: [0x41] }]
            };
            window.findGlyphDialog.open();
            expect(window.fontCompilation.sendMessage).toHaveBeenCalledTimes(2);

            // Stale Font A response resolves first.
            fontARequest.resolve({
                outlinesJson: JSON.stringify([{ name: 'A', tag: 'font-A' }])
            });
            await flushMicrotasks();

            // Must NOT draw Font A's outline onto Font B's canvas.
            expect(renderToCanvas).not.toHaveBeenCalled();

            // Now Font B's response resolves.
            fontBRequest.resolve({
                outlinesJson: JSON.stringify([{ name: 'A', tag: 'font-B' }])
            });
            await flushMicrotasks();

            expect(renderToCanvas).toHaveBeenCalledTimes(1);
            expect(renderToCanvas.mock.calls[0][0]).toEqual({
                name: 'A',
                tag: 'font-B'
            });
        });
    });
});
