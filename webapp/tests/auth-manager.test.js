jest.mock('../js/website-url', () => ({
    resolveWebsiteURL: jest.fn(() => 'https://counterpunch.space')
}));

describe('AuthManager.checkAuthStatus', () => {
    let originalAuthManager;
    let originalFetch;

    beforeEach(() => {
        jest.resetModules();
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        originalAuthManager = window.authManager;
        originalFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'bootstrap@counterpunch.test' },
                subscription: null,
                credits: null
            })
        });
    });

    afterEach(() => {
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        window.authManager = originalAuthManager;
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('clears stale legacy session cookies after a 401 without an editor_session token', async () => {
        require('../js/auth-manager');

        const authManager = window.authManager;
        global.fetch.mockResolvedValueOnce({
            ok: false,
            status: 401,
            json: async () => ({ error: 'invalid session' })
        });
        document.cookie = 'session=legacy-base64-token; Path=/';

        await authManager.checkAuthStatus();

        expect(document.cookie).not.toContain('session=legacy-base64-token');
        expect(document.cookie).not.toContain('editor_session=');
        expect(authManager.sessionToken).toBeNull();
        expect(authManager.isAuthenticated()).toBe(false);
    });

    it('exchanges URL handoff codes before checking auth status', async () => {
        const replaceStateSpy = jest.spyOn(window.history, 'replaceState');
        window.history.replaceState({}, '', '/?handoff=one-time-code');
        global.fetch = jest
            .fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ sessionToken: 'signed-editor-token' })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    user: { email: 'bootstrap@counterpunch.test' },
                    subscription: null,
                    credits: null
                })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    user: { email: 'bootstrap@counterpunch.test' },
                    subscription: null,
                    credits: null
                })
            });

        require('../js/auth-manager');

        const authManager = window.authManager;
        await authManager.checkAuthStatus();

        expect(global.fetch.mock.calls[0][0]).toBe(
            'https://counterpunch.space/api/auth/exchange-handoff'
        );
        expect(document.cookie).toContain('editor_session=signed-editor-token');
        expect(replaceStateSpy).toHaveBeenCalled();
        expect(window.location.search).toBe('');
    });

    it('does not log raw session cookie values when reading the editor session token', async () => {
        require('../js/auth-manager');

        const authManager = window.authManager;
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        document.cookie = 'editor_session=signed-editor-token; Path=/';
        document.cookie = 'other_cookie=visible-but-irrelevant; Path=/';

        expect(authManager.getSessionToken()).toBe('signed-editor-token');
        expect(logSpy).not.toHaveBeenCalledWith(
            '[Auth] All cookies:',
            expect.stringContaining('signed-editor-token')
        );
        expect(logSpy).not.toHaveBeenCalledWith(
            '[Auth] Found editor session cookie:',
            expect.stringContaining('signed-editor-token')
        );
    });
});

describe('AuthManager.ensureCloudSession with an unreachable website', () => {
    let originalAuthManager;
    let originalFetch;

    beforeEach(() => {
        jest.resetModules();
        originalAuthManager = window.authManager;
        originalFetch = global.fetch;
    });

    afterEach(() => {
        window.authManager = originalAuthManager;
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('does not ask the user to sign in while the website cannot be reached', async () => {
        global.fetch = jest
            .fn()
            .mockRejectedValue(new TypeError('Failed to fetch'));
        require('../js/auth-manager');
        const authManager = window.authManager;
        const signIn = jest
            .spyOn(authManager, 'signIn')
            .mockResolvedValue(null);

        await expect(authManager.ensureCloudSession()).resolves.toBeNull();
        expect(signIn).not.toHaveBeenCalled();

        // Reachable again and signed out: now the dialog is right.
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 401,
            json: async () => ({ error: 'invalid session' })
        });
        await authManager.ensureCloudSession();
        expect(signIn).toHaveBeenCalledTimes(1);
    });

    it('preserves a signed-in user and marks unreachable when /api/auth/me returns 503', async () => {
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'bootstrap@counterpunch.test' },
                subscription: { isAdvanced: true },
                credits: { amountCents: 500 }
            })
        });
        require('../js/auth-manager');
        const authManager = window.authManager;
        await authManager.checkAuthStatus();
        expect(authManager.isAuthenticated()).toBe(true);

        const authEvents = [];
        const onAuthChanged = (event) => authEvents.push(event.detail);
        window.addEventListener('authStateChanged', onAuthChanged);
        try {
            global.fetch = jest.fn().mockResolvedValue({
                ok: false,
                status: 503,
                json: async () => ({ error: 'service unavailable' })
            });

            const user = await authManager.checkAuthStatus();

            expect(user?.email).toBe('bootstrap@counterpunch.test');
            expect(authManager.isAuthenticated()).toBe(true);
            expect(authManager.subscription).toEqual({
                isAdvanced: true,
                canUseAssistant: undefined
            });
            expect(authManager.credits).toEqual({ amountCents: 500 });
            expect(authManager.lastAuthCheckUnreachable).toBe(true);
            expect(authEvents).toEqual([]);
        } finally {
            window.removeEventListener('authStateChanged', onAuthChanged);
        }
    });

    it('does not prompt to sign in on cold-load 503 from /api/auth/me', async () => {
        document.cookie = 'editor_session=valid-token; Path=/';
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 503,
            json: async () => ({ error: 'service unavailable' })
        });
        require('../js/auth-manager');
        const authManager = window.authManager;
        const signIn = jest
            .spyOn(authManager, 'signIn')
            .mockResolvedValue(null);

        await expect(authManager.ensureCloudSession()).resolves.toBeNull();
        expect(authManager.lastAuthCheckUnreachable).toBe(true);
        expect(signIn).not.toHaveBeenCalled();
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
    });
});

describe('AuthManager local cloud session', () => {
    let originalAuthManager;
    let originalFetch;

    beforeEach(() => {
        jest.resetModules();
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        originalAuthManager = window.authManager;
        originalFetch = global.fetch;
        const { resolveWebsiteURL } = require('../js/website-url');
        resolveWebsiteURL.mockReturnValue('https://localhost:8788');
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'e2e-owner@counterpunch.test' },
                subscription: null,
                credits: null
            })
        });
        require('../js/auth-manager');
    });

    afterEach(() => {
        const { resolveWebsiteURL } = require('../js/website-url');
        resolveWebsiteURL.mockReturnValue('https://counterpunch.space');
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        window.authManager = originalAuthManager;
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('does not mint local-dev over an existing editor_session cookie', async () => {
        document.cookie = 'editor_session=e2e-owner-token; Path=/';
        const authManager = window.authManager;

        await authManager.bootstrapLocalCloudSession(
            'local-dev@counterpunch.test'
        );

        expect(global.fetch).not.toHaveBeenCalledWith(
            'https://localhost:8788/api/dev/local-cloud-session',
            expect.anything()
        );
        expect(authManager.getSessionToken()).toBe('e2e-owner-token');
    });

    it('retries /api/auth/me after a local website network drop', async () => {
        jest.resetModules();
        document.cookie = 'editor_session=e2e-owner-token; Path=/';
        const { resolveWebsiteURL } = require('../js/website-url');
        resolveWebsiteURL.mockReturnValue('https://localhost:8788');
        global.fetch = jest
            .fn()
            .mockRejectedValueOnce(new TypeError('Network connection lost'))
            .mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({
                    user: { email: 'e2e-owner@counterpunch.test' },
                    subscription: null,
                    credits: null
                })
            });
        require('../js/auth-manager');
        const authManager = window.authManager;

        const user = await authManager.checkAuthStatus();

        expect(user?.email).toBe('e2e-owner@counterpunch.test');
        expect(global.fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(String(global.fetch.mock.calls[0][0])).toContain('/api/auth/me');
    });

    it('does not mint local-dev when ensureCloudSession already has a cookie', async () => {
        jest.resetModules();
        document.cookie = 'editor_session=e2e-owner-token; Path=/';
        const { resolveWebsiteURL } = require('../js/website-url');
        resolveWebsiteURL.mockReturnValue('https://localhost:8788');
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'e2e-owner@counterpunch.test' },
                subscription: null,
                credits: null
            })
        });
        require('../js/auth-manager');
        const authManager = window.authManager;

        const user = await authManager.ensureCloudSession({
            localEmail: 'local-dev@counterpunch.test'
        });

        expect(user?.email).toBe('e2e-owner@counterpunch.test');
        expect(
            global.fetch.mock.calls.some((call) =>
                String(call[0]).includes('/api/dev/local-cloud-session')
            )
        ).toBe(false);
        expect(authManager.getSessionToken()).toBe('e2e-owner-token');
    });
});

describe('AuthManager cross-tab session sync', () => {
    let originalAuthManager;
    let originalFetch;
    let originalBroadcastChannel;
    let channelInstance;

    beforeEach(() => {
        jest.resetModules();
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        originalAuthManager = window.authManager;
        originalFetch = global.fetch;
        originalBroadcastChannel = global.BroadcastChannel;
        channelInstance = null;
        global.BroadcastChannel = jest.fn().mockImplementation((name) => {
            channelInstance = {
                name,
                onmessage: null,
                postMessage: jest.fn(),
                close: jest.fn()
            };
            return channelInstance;
        });
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                user: { email: 'account1@counterpunch.test' },
                subscription: null,
                credits: null
            })
        });
    });

    afterEach(() => {
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        window.authManager = originalAuthManager;
        global.fetch = originalFetch;
        global.BroadcastChannel = originalBroadcastChannel;
        jest.restoreAllMocks();
    });

    it('clears cached sessionToken on cross-tab signed-out and adopts new cookie on signed-in without wiping it', async () => {
        require('../js/auth-manager');
        const authManager = window.authManager;
        await authManager.checkAuthStatus();

        // Tab B had cached TOKEN_1 in memory.
        authManager.sessionToken = 'revoked-token-1';
        document.cookie = 'editor_session=revoked-token-1; Path=/';

        // Tab A logs out, clearing the shared cookie and broadcasting signed-out.
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        channelInstance.onmessage({ data: { type: 'signed-out' } });

        expect(authManager.sessionToken).toBeNull();
        expect(authManager.isAuthenticated()).toBe(false);

        // Tab A signs in as a new account and broadcasts signed-in.
        document.cookie = 'editor_session=fresh-token-2; Path=/';
        global.fetch = jest.fn().mockImplementation(async (_url, init) => {
            const authHeader = init?.headers?.Authorization;
            if (authHeader === 'Bearer fresh-token-2') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        user: { email: 'account2@counterpunch.test' },
                        subscription: null,
                        credits: null
                    })
                };
            }
            return {
                ok: false,
                status: 401,
                json: async () => ({ error: 'invalid session' })
            };
        });

        channelInstance.onmessage({ data: { type: 'signed-in' } });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(global.fetch).toHaveBeenCalledWith(
            'https://counterpunch.space/api/auth/me',
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: 'Bearer fresh-token-2'
                })
            })
        );
        expect(authManager.isAuthenticated()).toBe(true);
        expect(authManager.getUser()?.email).toBe('account2@counterpunch.test');
        expect(document.cookie).toContain('editor_session=fresh-token-2');
    });

    it('prefers a newer shared editor_session cookie over stale in-memory sessionToken on checkAuthStatus', async () => {
        require('../js/auth-manager');
        const authManager = window.authManager;
        await authManager.checkAuthStatus();

        // Simulate Tab B missing signed-out while Tab A switched accounts and wrote a fresh cookie.
        authManager.sessionToken = 'stale-token-1';
        document.cookie = 'editor_session=fresh-token-2; Path=/';

        global.fetch = jest.fn().mockImplementation(async (_url, init) => {
            const authHeader = init?.headers?.Authorization;
            if (authHeader === 'Bearer fresh-token-2') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        user: { email: 'account2@counterpunch.test' },
                        subscription: null,
                        credits: null
                    })
                };
            }
            return {
                ok: false,
                status: 401,
                json: async () => ({ error: 'invalid session' })
            };
        });

        const user = await authManager.checkAuthStatus();

        expect(global.fetch).toHaveBeenCalledWith(
            'https://counterpunch.space/api/auth/me',
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: 'Bearer fresh-token-2'
                })
            })
        );
        expect(user?.email).toBe('account2@counterpunch.test');
        expect(authManager.sessionToken).toBe('fresh-token-2');
        expect(document.cookie).toContain('editor_session=fresh-token-2');
    });
});
