/**
 * @jest-environment jsdom
 */
/**
 * Cycle 75 General App audit regression tests (AP-1 through AP-3).
 */

async function flushMicrotasks(turns = 8) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 75 General App audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
        document.body.innerHTML = '';
        delete window.currentFontModel;
        delete window.patchSyncEngine;
        delete window.kerningEditorDialog;
        delete window.pyodide;
    });

    describe('AP-1: KerningEditorDialog clears skipNextCommit on no-op Enter/early return', () => {
        test('pressing Enter without changing value does not drop the next change edit', async () => {
            document.body.innerHTML = `
                <div id="kerning-editor-modal" style="display:none">
                    <button id="kerning-editor-modal-close-btn"></button>
                    <div id="kerning-editor-modal-content"></div>
                </div>
            `;
            const station = {
                id: 'M1',
                name: { dflt: 'Regular' },
                kerning: { 'A:V': -20 },
                kerning_rtl: {}
            };
            window.currentFontModel = {
                stations: [station],
                first_kern_groups: {},
                second_kern_groups: {}
            };

            const {
                KerningEditorDialog
            } = require('../js/kerning-editor-dialog');
            const dialog = new KerningEditorDialog();
            dialog.open();

            const input = document.querySelector('.kerning-editor-value-input');
            expect(input).not.toBeNull();
            expect(input.value).toBe('-20');

            // Press Enter without changing the cell value.
            input.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
            );
            await flushMicrotasks();

            // skipNextCommit must NOT remain stuck on the input.
            expect(input.dataset.skipNextCommit).toBeUndefined();

            // Now edit the same input and commit via change (tab/blur).
            input.value = '-50';
            input.dispatchEvent(new Event('change', { bubbles: true }));
            await flushMicrotasks();

            expect(station.kerning['A:V']).toBe(-50);
        });

        test('commitCellValue clears skipNextCommit on missing-station early return', async () => {
            document.body.innerHTML = `
                <div id="kerning-editor-modal" style="display:none">
                    <button id="kerning-editor-modal-close-btn"></button>
                    <div id="kerning-editor-modal-content"></div>
                </div>
            `;
            window.currentFontModel = {
                stations: [],
                first_kern_groups: {},
                second_kern_groups: {}
            };

            const {
                KerningEditorDialog
            } = require('../js/kerning-editor-dialog');
            const dialog = new KerningEditorDialog();
            const orphanInput = document.createElement('input');
            orphanInput.dataset.stationIndex = '0';
            orphanInput.dataset.first = 'A';
            orphanInput.dataset.second = 'V';
            orphanInput.dataset.skipNextCommit = 'true';

            await dialog.commitCellValue(orphanInput, -30);
            expect(orphanInput.dataset.skipNextCommit).toBeUndefined();
        });
    });

    describe('AP-2: FontDestinationPluginManager.installWheelIntoPyodide evicts cached modules & skill/charset caches', () => {
        test('installVerifiedWheel evicts sys.modules across all 5 entry-point groups and clears skill/charset caches before micropip.install', async () => {
            const executedScripts = [];
            window.pyodide = {
                FS: {
                    mkdirTree: jest.fn(),
                    writeFile: jest.fn(),
                    unlink: jest.fn()
                },
                runPythonAsync: jest.fn(async (code) => {
                    executedScripts.push(code);
                    return undefined;
                })
            };

            const cryptoNode = require('crypto');
            const bytes = new Uint8Array([1, 2, 3, 4]);
            const shaHex = cryptoNode
                .createHash('sha256')
                .update(bytes)
                .digest('hex');

            if (!globalThis.crypto) {
                globalThis.crypto = {};
            }
            const originalSubtle = globalThis.crypto.subtle;
            Object.defineProperty(globalThis.crypto, 'subtle', {
                configurable: true,
                value: {
                    digest: async (_alg, buf) => {
                        const hash = cryptoNode
                            .createHash('sha256')
                            .update(Buffer.from(buf))
                            .digest();
                        return hash.buffer.slice(
                            hash.byteOffset,
                            hash.byteOffset + hash.byteLength
                        );
                    }
                }
            });

            const { settingsFolder } = require('../js/settings-folder');
            const {
                FontDestinationPluginManager
            } = require('../js/font-destination-plugin-manager');

            const isReadySpy = jest
                .spyOn(settingsFolder, 'isReady')
                .mockResolvedValue(true);
            const getAdapterSpy = jest
                .spyOn(settingsFolder, 'getAdapter')
                .mockReturnValue({
                    readFile: jest.fn(async () => {
                        throw new Error('not found');
                    }),
                    writeFile: jest.fn(async () => undefined),
                    deleteItem: jest.fn(async () => undefined),
                    checkPermission: jest.fn(async () => 'granted'),
                    scanDirectory: jest.fn(async () => ({}))
                });

            try {
                const manager = new FontDestinationPluginManager();
                await manager.installVerifiedWheel(
                    'harakat_filter-2.0.0-py3-none-any.whl',
                    bytes,
                    shaHex
                );

                const installScript = executedScripts.find((script) =>
                    script.includes('micropip.install(')
                );
                expect(installScript).toBeDefined();

                for (const group of [
                    'counterpunch_font_destination_plugins',
                    'counterpunch_compile_filters',
                    'counterpunch_canvas_plugins',
                    'counterpunch_composition_plugins',
                    'counterpunch_character_set_plugins'
                ]) {
                    expect(installScript).toContain(group);
                }
                expect(installScript).toContain('sys.modules.pop');
                expect(installScript).toContain('_cp_skills');
                expect(installScript).toContain('_cp_charset_providers');
                expect(installScript).toContain('"harakat-filter"');

                // Eviction must happen BEFORE micropip.install(..., reinstall=True).
                const evictIdx = installScript.indexOf('sys.modules.pop');
                const installIdx = installScript.indexOf('micropip.install(');
                expect(evictIdx).toBeGreaterThan(-1);
                expect(evictIdx).toBeLessThan(installIdx);
            } finally {
                isReadySpy.mockRestore();
                getAdapterSpy.mockRestore();
                Object.defineProperty(globalThis.crypto, 'subtle', {
                    configurable: true,
                    value: originalSubtle
                });
            }
        });
    });

    describe('AP-3: Plugin Manager secondary Uninstall button on updatable rows refreshes compile filters', () => {
        test('clicking Uninstall on a plugin row with an available update invalidates and rediscovers compile filters', async () => {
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

            const invalidateCompileFilterCache = jest.fn();
            const discoverCompileFilters = jest.fn().mockResolvedValue([]);
            jest.doMock('../js/compile-filter-host', () => ({
                discoverCompileFilters,
                invalidateCompileFilterCache,
                rememberPluginIdAliases: jest.fn()
            }));

            const uninstall = jest.fn().mockResolvedValue(undefined);
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    getPluginStorageStatus: jest
                        .fn()
                        .mockResolvedValue('ready'),
                    getInstalledWheelFiles: jest.fn().mockResolvedValue([
                        {
                            path: '/Plugins/sample_filter-1.0.0-py3-none-any.whl',
                            is_dir: false
                        }
                    ]),
                    uninstall,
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
                                package: 'sample-filter',
                                kind: 'free',
                                name: 'Sample Filter',
                                description: 'A compile filter plugin',
                                currency: 'eur',
                                version: '2.0.0',
                                filename:
                                    'sample_filter-2.0.0-py3-none-any.whl',
                                sha256: 'abc',
                                releaseNotes: null,
                                purchased: false,
                                types: []
                            }
                        ],
                        blocked: [],
                        revoked: [],
                        billing: { state: 'ready' }
                    }),
                    fetchPluginPurchases: jest.fn().mockResolvedValue({
                        signedIn: true,
                        packages: new Set()
                    }),
                    removeRevokedPlugins: jest.fn().mockResolvedValue([])
                };
            });

            const {
                showFontDestinationPluginManager
            } = require('../js/font-destination-plugin-ui');

            await showFontDestinationPluginManager();

            const content = document.getElementById(
                'plugin-manager-modal-content'
            );
            const buttons = Array.from(content.querySelectorAll('button'));
            const updateBtn = buttons.find((btn) =>
                btn.textContent?.includes('Update to 2.0.0')
            );
            const uninstallBtn = buttons.find(
                (btn) => btn.textContent?.trim() === 'Uninstall'
            );
            expect(updateBtn).toBeDefined();
            expect(uninstallBtn).toBeDefined();

            uninstallBtn.click();
            await flushMicrotasks(16);

            expect(uninstall).toHaveBeenCalledWith(
                '/Plugins/sample_filter-1.0.0-py3-none-any.whl'
            );
            expect(invalidateCompileFilterCache).toHaveBeenCalledTimes(1);
            expect(discoverCompileFilters).toHaveBeenCalledTimes(1);
        });
    });
});
