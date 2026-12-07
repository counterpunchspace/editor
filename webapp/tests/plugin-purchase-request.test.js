const {
    requestPluginPurchase
} = require('../js/font-destination-plugin-ui.ts');

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body
    };
}

describe('plugin purchase request', () => {
    afterEach(() => {
        delete global.fetch;
    });

    test('a dropped purchase response is paid when the store already recorded it', async () => {
        global.fetch = jest
            .fn()
            .mockResolvedValueOnce(jsonResponse({ status: 'none' }))
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 'paid',
                    invoicePdf: 'https://example.test/invoice.pdf'
                })
            );

        await expect(
            requestPluginPurchase('counterpunch-harakat', 1190)
        ).resolves.toEqual({
            outcome: 'paid',
            invoicePdf: 'https://example.test/invoice.pdf',
            hostedInvoiceUrl: undefined
        });
        expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    test('a failed purchase fetch is unreachable when the purchase was not recorded', async () => {
        global.fetch = jest
            .fn()
            .mockResolvedValueOnce(jsonResponse({ status: 'none' }))
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockRejectedValueOnce(new TypeError('Failed to fetch'));

        await expect(
            requestPluginPurchase('counterpunch-harakat', 1190)
        ).resolves.toEqual({ outcome: 'unreachable' });
    });

    test('an already paid plugin is not charged again', async () => {
        global.fetch = jest.fn().mockResolvedValueOnce(
            jsonResponse({
                status: 'paid',
                invoicePdf: 'https://example.test/invoice.pdf'
            })
        );

        await expect(
            requestPluginPurchase('counterpunch-harakat', 1190)
        ).resolves.toEqual({
            outcome: 'paid',
            invoicePdf: 'https://example.test/invoice.pdf',
            hostedInvoiceUrl: undefined
        });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(global.fetch.mock.calls[0][1]).toEqual({
            credentials: 'include'
        });
    });
});

async function flushMicrotasks(count = 16) {
    for (let i = 0; i < count; i += 1) {
        await Promise.resolve();
    }
}

describe('post-purchase plugin install flow (AP-3)', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        delete global.fetch;
        jest.resetModules();
    });

    function setupPluginManagerDom() {
        document.body.innerHTML = `
            <div id="plugin-manager-modal" style="display:none">
                <button id="plugin-manager-modal-close-btn"></button>
                <div id="plugin-manager-modal-content"></div>
            </div>
        `;
    }

    function paidPluginFixture() {
        return {
            package: 'paid-filter',
            kind: 'commercial',
            name: 'Paid Filter',
            description: 'A paid compile filter',
            currency: 'eur',
            version: '1.0.0',
            filename: 'paid_filter-1.0.0-py3-none-any.whl',
            sha256: 'abc',
            releaseNotes: null,
            purchased: false,
            priceState: 'ready',
            netCents: 1000,
            taxCents: 190,
            grossCents: 1190,
            types: []
        };
    }

    test('reports installation failure instead of claiming plugin is installed when downloadPluginWheel throws', async () => {
        setupPluginManagerDom();
        global.fetch = jest.fn().mockResolvedValueOnce(
            jsonResponse({
                status: 'paid',
                invoicePdf: 'https://example.test/invoice.pdf'
            })
        );

        await jest.isolateModulesAsync(async () => {
            const downloadPluginWheel = jest
                .fn()
                .mockRejectedValue(new Error('Checksum mismatch'));
            const invalidateCompileFilterCache = jest.fn();
            const discoverCompileFilters = jest.fn().mockResolvedValue([]);

            jest.doMock('../js/settings-folder', () => ({
                settingsFolder: {
                    getAccessState: jest.fn().mockResolvedValue('ready')
                },
                SETTINGS_FOLDER_PATHS: { plugins: '/Plugins' }
            }));
            jest.doMock('../js/compile-filter-host', () => ({
                discoverCompileFilters,
                invalidateCompileFilterCache,
                rememberPluginIdAliases: jest.fn()
            }));
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    getPluginStorageStatus: jest
                        .fn()
                        .mockResolvedValue('ready'),
                    getInstalledWheelFiles: jest.fn().mockResolvedValue([]),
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
                    downloadPluginWheel,
                    fetchPluginCatalog: jest.fn().mockResolvedValue({
                        plugins: [paidPluginFixture()],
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

            const {
                showFontDestinationPluginManager
            } = require('../js/font-destination-plugin-ui');

            await showFontDestinationPluginManager();
            const buyBtn = Array.from(
                document.querySelectorAll(
                    '#plugin-manager-modal-content button'
                )
            ).find((btn) => btn.textContent?.trim() === 'Buy');
            expect(buyBtn).toBeDefined();
            buyBtn.click();

            const payBtn = document.querySelector(
                '.plugin-purchase-sheet .dialog-button-primary'
            );
            expect(payBtn).not.toBeNull();
            payBtn.click();
            await flushMicrotasks(24);

            const sheetText =
                document.querySelector('.plugin-purchase-sheet')?.textContent ||
                '';
            expect(downloadPluginWheel).toHaveBeenCalledTimes(1);
            expect(sheetText).not.toContain('is installed and ready to use.');
            expect(sheetText).toContain('Checksum mismatch');
        });
    });

    test('invalidates compile filter cache before rediscovering filters after successful purchase', async () => {
        setupPluginManagerDom();
        global.fetch = jest.fn().mockResolvedValueOnce(
            jsonResponse({
                status: 'paid',
                invoicePdf: 'https://example.test/invoice.pdf'
            })
        );

        await jest.isolateModulesAsync(async () => {
            const callOrder = [];
            const downloadPluginWheel = jest.fn(async () => {
                callOrder.push('download');
                return new Uint8Array([1, 2, 3]);
            });
            const invalidateCompileFilterCache = jest.fn(() => {
                callOrder.push('invalidate');
            });
            const discoverCompileFilters = jest.fn(async () => {
                callOrder.push('discover');
                return [];
            });

            jest.doMock('../js/settings-folder', () => ({
                settingsFolder: {
                    getAccessState: jest.fn().mockResolvedValue('ready')
                },
                SETTINGS_FOLDER_PATHS: { plugins: '/Plugins' }
            }));
            jest.doMock('../js/compile-filter-host', () => ({
                discoverCompileFilters,
                invalidateCompileFilterCache,
                rememberPluginIdAliases: jest.fn()
            }));
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    getPluginStorageStatus: jest
                        .fn()
                        .mockResolvedValue('ready'),
                    getInstalledWheelFiles: jest.fn().mockResolvedValue([]),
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
                    downloadPluginWheel,
                    fetchPluginCatalog: jest.fn().mockResolvedValue({
                        plugins: [paidPluginFixture()],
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

            const {
                showFontDestinationPluginManager
            } = require('../js/font-destination-plugin-ui');

            await showFontDestinationPluginManager();
            const buyBtn = Array.from(
                document.querySelectorAll(
                    '#plugin-manager-modal-content button'
                )
            ).find((btn) => btn.textContent?.trim() === 'Buy');
            buyBtn.click();

            const payBtn = document.querySelector(
                '.plugin-purchase-sheet .dialog-button-primary'
            );
            payBtn.click();
            await flushMicrotasks(24);

            expect(callOrder).toEqual(['download', 'invalidate', 'discover']);
            const sheetText =
                document.querySelector('.plugin-purchase-sheet')?.textContent ||
                '';
            expect(sheetText).toContain(
                'Paid Filter is installed and ready to use.'
            );
        });
    });
});
