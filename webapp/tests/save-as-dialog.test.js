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
});
