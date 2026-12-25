/**
 * Authentication helper for Font Editor
 * Handles cross-domain authentication with fonteditorwebsite
 */

import { resolveWebsiteURL } from './website-url';
import { trackEditorEvent } from './editor-analytics';
import { getCampaignTags, withCampaignTags } from './campaign-tags';
import {
    describeLoginCodeError,
    parseLoginCodeErrorBody
} from './sign-in-code';
import {
    showSignInDialog,
    type RequestCodeOutcome,
    type VerifyCodeOutcome
} from './sign-in-dialog';
import { getSessionTokenFromCookie } from './state-manager';

const SIGN_IN_EMAIL_KEY = 'signInEmail';
const AUTH_CHANNEL_NAME = 'counterpunch-auth';
const NETWORK_ERROR_MESSAGE =
    'Network error. Check your connection and try again.';

type AuthChannelMessage = { type: 'signed-in' | 'signed-out' };

export type SignInOptions = {
    /** Why sign-in is needed, shown in the dialog. */
    reason?: string;
};

type AuthUser = {
    email?: string;
    [key: string]: unknown;
};

type AuthSubscription = {
    isAdvanced?: boolean;
    canUseAssistant?: boolean;
    productId?: string | null;
    [key: string]: unknown;
};

type AuthCapabilities = {
    canUseAssistant?: boolean;
    [key: string]: unknown;
};

type AuthCredits = {
    amountCents?: number;
    overageAllowed?: boolean;
    [key: string]: unknown;
};

type LocalCloudBootstrapResponse = {
    sessionToken: string;
    user: AuthUser & {
        id: string;
        email: string;
        name: string | null;
    };
};

type EnsureCloudSessionOptions = {
    localEmail?: string;
    /** Open the sign-in dialog when nobody is signed in (default true). */
    allowSignInPrompt?: boolean;
    reason?: string;
};

export { getSessionTokenFromCookie };

class AuthManager {
    websiteURL: string;
    user: AuthUser | null;
    subscription: AuthSubscription | null;
    credits: AuthCredits | null;
    sessionToken: string | null = null;
    private localCloudBootstrapPromise: Promise<AuthUser | null> | null = null;
    private initialAuthBootstrapPromise: Promise<void> | null = null;
    private inFlightAuthCheckPromise: Promise<AuthUser | null> | null = null;
    private inFlightAuthCheckEpoch = 0;
    private signInPromise: Promise<AuthUser | null> | null = null;
    private authChannel: BroadcastChannel | null = null;
    private announcedAuthenticated: boolean | null = null;
    /** The last session check failed because the website was unreachable. */
    lastAuthCheckUnreachable = false;
    /** False until the first session check has answered or failed. */
    authChecked = false;
    private campaignReturnReported = false;
    private authCheckEpoch = 0;

    constructor() {
        this.websiteURL = this.getWebsiteURL();
        this.user = null;
        this.subscription = null;
        this.credits = null;
        this.initialAuthBootstrapPromise = this.checkURLForSessionToken()
            .catch((error) => {
                console.error('[Auth] URL auth bootstrap failed:', error);
            })
            .finally(() => {
                this.initialAuthBootstrapPromise = null;
            });

        this.checkAuthStatus();
        this.listenToOtherTabs();

        // Re-check auth status when tab becomes visible
        // (in case user subscribed in another tab and returns)
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) {
                this.checkAuthStatus();
            }
        });
    }

    private postWebsiteJson(
        path: string,
        body: Record<string, unknown>,
        options?: {
            credentials?: RequestCredentials;
            headers?: Record<string, string>;
        }
    ): Promise<Response> {
        return fetch(`${this.websiteURL}${path}`, {
            method: 'POST',
            ...(options?.credentials
                ? { credentials: options.credentials }
                : undefined),
            headers: {
                ...options?.headers,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        });
    }

    private applySignedOutState(clearUser: boolean): null {
        if (clearUser) {
            this.user = null;
        }
        this.subscription = null;
        this.credits = null;
        this.onAuthStateChanged(false, null, null);
        return null;
    }

    /**
     * Check URL for session token passed from login redirect
     */
    async checkURLForSessionToken(): Promise<void> {
        const urlParams = new URLSearchParams(window.location.search);
        const handoffCode = urlParams.get('handoff');

        if (handoffCode) {
            console.log('[Auth] Auth handoff code found in URL');
            try {
                const response = await this.postWebsiteJson(
                    '/api/auth/exchange-handoff',
                    { code: handoffCode },
                    { credentials: 'include' }
                );

                if (!response.ok) {
                    const body = await response.text().catch(() => '');
                    throw new Error(
                        `auth handoff exchange failed: ${response.status} ${body}`
                    );
                }

                const data = (await response.json()) as {
                    sessionToken?: string;
                };
                if (typeof data.sessionToken === 'string') {
                    this.storeEditorSessionToken(data.sessionToken, false);
                }
            } finally {
                urlParams.delete('handoff');
                this.replaceUrlAuthParams(urlParams);
            }
            return;
        }

        console.log('[Auth] No auth handoff code in URL');
    }

    private replaceUrlAuthParams(urlParams: URLSearchParams): void {
        const newURL =
            window.location.pathname +
            (urlParams.toString() ? '?' + urlParams.toString() : '') +
            window.location.hash;
        window.history.replaceState({}, '', newURL);
    }

    private storeEditorSessionToken(
        sessionToken: string,
        bumpEpoch = true
    ): void {
        const isLocalHost =
            window.location.hostname === 'localhost' ||
            window.location.hostname === '127.0.0.1';
        const secureFlag =
            window.location.protocol === 'https:' && !isLocalHost
                ? 'Secure; '
                : '';
        const cookieString = `editor_session=${sessionToken}; ${secureFlag}SameSite=Lax; Max-Age=2592000; Path=/`;

        document.cookie = cookieString;
        this.sessionToken = sessionToken;
        if (bumpEpoch) {
            this.authCheckEpoch += 1;
        }
    }

    getWebsiteURL(): string {
        return resolveWebsiteURL();
    }

    isLocalWebsiteURL(): boolean {
        return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+/.test(
            this.websiteURL
        );
    }

    /**
     * Check current authentication status with the website
     */
    /**
     * A signed-in account arrived through a campaign link: the website
     * credits its later payments to that campaign. Once per page; the
     * server ignores repeats.
     */
    private reportCampaignReturn(headers: Record<string, string>): void {
        const tags = getCampaignTags();
        if (this.campaignReturnReported || !tags.utm_campaign) return;
        this.campaignReturnReported = true;
        void this.postWebsiteJson(
            '/api/campaigns/return',
            { trackingParams: tags },
            { credentials: 'include', headers }
        ).catch(() => {});
    }

    checkAuthStatus(): Promise<AuthUser | null> {
        // Coalesce concurrent callers on the same auth epoch instead of
        // cancelling the in-flight `/api/auth/me` and firing a duplicate one.
        if (
            this.inFlightAuthCheckPromise &&
            this.inFlightAuthCheckEpoch === this.authCheckEpoch
        ) {
            return this.inFlightAuthCheckPromise;
        }
        const epoch = ++this.authCheckEpoch;
        this.inFlightAuthCheckEpoch = epoch;
        const promise = this._runCheckAuthStatus(epoch).finally(() => {
            if (this.inFlightAuthCheckPromise === promise) {
                this.inFlightAuthCheckPromise = null;
            }
        });
        this.inFlightAuthCheckPromise = promise;
        return promise;
    }

    private async _runCheckAuthStatus(epoch: number): Promise<AuthUser | null> {
        if (this.initialAuthBootstrapPromise) {
            await this.initialAuthBootstrapPromise;
            if (epoch !== this.authCheckEpoch) {
                return this.user;
            }
        }

        try {
            // Prefer the shared editor_session cookie over a cached in-memory
            // token so a sign-in in another tab isn't overwritten by a stale
            // token (which would 401 and wipe the new cookie).
            const cookieToken = this.getSessionToken();
            const sessionToken = cookieToken || this.sessionToken;
            if (cookieToken) {
                this.sessionToken = cookieToken;
            }
            const hasLocalSessionArtifacts = document.cookie
                .split(';')
                .map((cookie) => cookie.trim())
                .some(
                    (cookie) =>
                        cookie.startsWith('editor_session=') ||
                        cookie.startsWith('session=')
                );
            console.log('[Auth] Checking auth status...');
            console.log('[Auth] Website URL:', this.websiteURL);

            const headers: Record<string, string> = {};
            if (sessionToken) {
                headers.Authorization = `Bearer ${sessionToken}`;
            }

            const response = await this.fetchAuthMeWithLocalRetry(headers);
            if (epoch !== this.authCheckEpoch) {
                return this.user;
            }
            this.lastAuthCheckUnreachable = false;

            console.log('[Auth] API response status:', response.status);

            if (response.ok) {
                const data = (await response.json()) as {
                    user: AuthUser;
                    subscription: AuthSubscription;
                    capabilities?: AuthCapabilities;
                    credits: AuthCredits;
                };
                if (epoch !== this.authCheckEpoch) {
                    return this.user;
                }
                console.log('[Auth] API response data:', data);
                // Set together with the user: a page drawn in between must
                // not take a pending session for a signed-out one.
                this.authChecked = true;
                this.user = data.user;
                this.subscription = data.subscription
                    ? {
                          ...data.subscription,
                          ...data.capabilities,
                          canUseAssistant:
                              data.capabilities?.canUseAssistant ??
                              data.subscription.canUseAssistant
                      }
                    : data.capabilities
                      ? {
                            ...data.capabilities,
                            canUseAssistant: data.capabilities.canUseAssistant
                        }
                      : null;
                this.credits = data.credits;
                if (this.user?.email) {
                    this.rememberSignInEmail(this.user.email);
                }
                console.log('[Auth] Subscription:', this.subscription);
                console.log('[Auth] Credits:', this.credits);
                this.onAuthStateChanged(true, this.user, this.subscription);
                this.reportCampaignReturn(headers);
                return this.user;
            } else {
                const errorData = await response.json().catch(() => ({}));
                if (epoch !== this.authCheckEpoch) {
                    return this.user;
                }
                if (response.status >= 500) {
                    console.warn(
                        '[Auth] Auth check returned transient server error:',
                        response.status,
                        errorData
                    );
                    this.lastAuthCheckUnreachable = true;
                    this.authChecked = true;
                    return this.user ?? this.applySignedOutState(false);
                }
                console.log('[Auth] Authentication failed:', errorData);
                if (response.status === 401 && hasLocalSessionArtifacts) {
                    this.clearLocalSessionToken();
                }
                this.authChecked = true;
                return this.applySignedOutState(true);
            }
        } catch (error) {
            if (epoch !== this.authCheckEpoch) {
                return this.user;
            }
            console.error('[Auth] Failed to check auth status:', error);
            const offline =
                (typeof navigator !== 'undefined' &&
                    navigator.onLine === false) ||
                error instanceof TypeError;
            this.lastAuthCheckUnreachable = offline;
            this.authChecked = true;
            if (offline && this.user) {
                return this.user;
            }
            return this.applySignedOutState(true);
        }
    }

    async fetchAuthMeWithLocalRetry(
        headers: Record<string, string>
    ): Promise<Response> {
        const isLocalWebsite = this.isLocalWebsiteURL();
        const maxAttempts = isLocalWebsite ? 4 : 1;
        let localPort = '8788';
        if (isLocalWebsite) {
            try {
                localPort = new URL(this.websiteURL).port || '8788';
            } catch {
                localPort = '8788';
            }
        }
        const localWebsiteCandidates = isLocalWebsite
            ? [
                  this.websiteURL,
                  `https://localhost:${localPort}`,
                  `https://127.0.0.1:${localPort}`,
                  `http://localhost:${localPort}`,
                  `http://127.0.0.1:${localPort}`,
                  `http://[::1]:${localPort}`
              ].filter((url, index, all) => all.indexOf(url) === index)
            : [this.websiteURL];
        let lastResponse: Response | null = null;
        let lastError: unknown = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            for (const candidateWebsiteURL of localWebsiteCandidates) {
                const authMeUrl = new URL('/api/auth/me', candidateWebsiteURL);
                if (isLocalWebsite) {
                    authMeUrl.searchParams.set('_ts', String(Date.now()));
                }

                try {
                    const response = await fetch(authMeUrl.toString(), {
                        credentials: 'include',
                        cache: 'no-store',
                        headers
                    });
                    lastError = null;
                    lastResponse = response;

                    // Prefer the first candidate that returns anything other than 404.
                    if (response.status !== 404) {
                        if (this.websiteURL !== candidateWebsiteURL) {
                            console.log(
                                '[Auth] Switched local website endpoint candidate:',
                                candidateWebsiteURL
                            );
                            this.websiteURL = candidateWebsiteURL;
                        }
                        return response;
                    }
                } catch (error) {
                    lastError = error;
                    console.warn(
                        '[Auth] /api/auth/me network error:',
                        candidateWebsiteURL,
                        error instanceof Error ? error.message : String(error)
                    );
                }
            }

            if (!isLocalWebsite || attempt >= maxAttempts) {
                break;
            }

            console.warn(
                '[Auth] /api/auth/me failed on all local loopback candidates, retrying...',
                `attempt ${attempt}/${maxAttempts}`
            );

            await new Promise((resolve) => setTimeout(resolve, 250));
        }

        if (!lastResponse && lastError) {
            throw lastError;
        }
        return lastResponse as Response;
    }

    async bootstrapLocalCloudSession(
        email = 'local-dev@counterpunch.test'
    ): Promise<AuthUser | null> {
        if (!this.isLocalWebsiteURL()) {
            return this.checkAuthStatus();
        }

        if (this.sessionToken || this.getSessionToken()) {
            return this.checkAuthStatus();
        }

        if (this.localCloudBootstrapPromise) {
            return this.localCloudBootstrapPromise;
        }

        this.localCloudBootstrapPromise = (async () => {
            const response = await this.postWebsiteJson(
                '/api/dev/local-cloud-session',
                { email }
            );

            if (!response.ok) {
                const body = await response.text().catch(() => '');
                throw new Error(
                    `local cloud session bootstrap failed: ${response.status} ${body}`
                );
            }

            const data = (await response.json()) as LocalCloudBootstrapResponse;

            this.storeEditorSessionToken(data.sessionToken);

            return await this.checkAuthStatus();
        })();

        try {
            return await this.localCloudBootstrapPromise;
        } finally {
            this.localCloudBootstrapPromise = null;
        }
    }

    async ensureCloudSession(
        options: EnsureCloudSessionOptions = {}
    ): Promise<AuthUser | null> {
        if (this.authChecked && this.user) {
            return this.user;
        }
        const currentUser = await this.checkAuthStatus();
        if (currentUser) {
            return currentUser;
        }

        const hasExistingSession = Boolean(
            this.sessionToken || this.getSessionToken()
        );
        if (hasExistingSession && this.isLocalWebsiteURL()) {
            for (let attempt = 1; attempt <= 3; attempt++) {
                await new Promise((resolve) =>
                    setTimeout(resolve, 150 * attempt)
                );
                const retried = await this.checkAuthStatus();
                if (retried) {
                    return retried;
                }
            }
            return null;
        }

        if (this.isLocalWebsiteURL()) {
            return await this.bootstrapLocalCloudSession(options.localEmail);
        }

        // An unreachable website says nothing about the session: asking the
        // user to sign in would block a cloud open that retries once the
        // network is back (a reload while offline, for example).
        if (
            (typeof navigator !== 'undefined' && navigator.onLine === false) ||
            this.lastAuthCheckUnreachable
        ) {
            return this.user;
        }

        if (options.allowSignInPrompt !== false) {
            return await this.signIn({ reason: options.reason });
        }

        return null;
    }

    /**
     * Get session token from cookie
     */
    getSessionToken(): string | null {
        return getSessionTokenFromCookie();
    }

    /**
     * Sign in without leaving the page: a dialog asks for the email, then
     * the emailed code. Resolves with the user, or null when cancelled.
     * Calls while the dialog is open share it.
     */
    signIn(options: SignInOptions = {}): Promise<AuthUser | null> {
        if (this.user) {
            return Promise.resolve(this.user);
        }
        if (!this.signInPromise) {
            trackEditorEvent('Sign-in shown', {
                reason: options.reason ?? ''
            });
            this.signInPromise = showSignInDialog({
                reason: options.reason,
                initialEmail: this.rememberedSignInEmail(),
                onEmailUsed: (email) => this.rememberSignInEmail(email),
                api: {
                    requestCode: (email) => this.requestSignInCode(email),
                    verifyCode: (email, code) =>
                        this.verifySignInCode(email, code)
                }
            })
                .then((signedIn) => (signedIn ? this.user : null))
                .finally(() => {
                    this.signInPromise = null;
                });
        }
        return this.signInPromise;
    }

    private async requestSignInCode(
        email: string
    ): Promise<RequestCodeOutcome> {
        try {
            const response = await this.postWebsiteJson(
                '/api/auth/request-code',
                {
                    email,
                    trackingParams: getCampaignTags()
                }
            );
            const body: unknown = await response.json().catch(() => ({}));
            if (!response.ok) {
                const error = parseLoginCodeErrorBody(body);
                return {
                    ok: false,
                    message: describeLoginCodeError(error, response.status),
                    retryAfterSeconds: error.retryAfterSeconds ?? null
                };
            }
            const data =
                body && typeof body === 'object'
                    ? (body as Record<string, unknown>)
                    : {};
            return {
                ok: true,
                resendAfterSeconds:
                    typeof data.resendAfterSeconds === 'number'
                        ? data.resendAfterSeconds
                        : 30,
                devCode: typeof data.devCode === 'string' ? data.devCode : null
            };
        } catch {
            return {
                ok: false,
                message: NETWORK_ERROR_MESSAGE,
                retryAfterSeconds: null
            };
        }
    }

    private async verifySignInCode(
        email: string,
        code: string
    ): Promise<VerifyCodeOutcome> {
        let response: Response;
        let body: unknown;
        try {
            response = await this.postWebsiteJson(
                '/api/auth/verify-code',
                { email, code },
                { credentials: 'include' }
            );
            body = await response.json().catch(() => ({}));
        } catch {
            return { ok: false, message: NETWORK_ERROR_MESSAGE, locked: false };
        }
        if (!response.ok) {
            const error = parseLoginCodeErrorBody(body);
            return {
                ok: false,
                message: describeLoginCodeError(error, response.status),
                locked: error.code === 'too_many_attempts'
            };
        }
        const token =
            body && typeof body === 'object'
                ? (body as Record<string, unknown>).sessionToken
                : null;
        if (typeof token !== 'string' || !token) {
            return {
                ok: false,
                message:
                    'The website did not return a session for the editor. Try again.',
                locked: false
            };
        }
        this.storeEditorSessionToken(token);
        const user = await this.checkAuthStatus();
        if (!user) {
            return {
                ok: false,
                message:
                    'Signed in, but the account could not be loaded. Try again.',
                locked: false
            };
        }
        this.postToOtherTabs({ type: 'signed-in' });
        return { ok: true };
    }

    /**
     * This browser holds a session the website hasn't confirmed yet: from
     * page load until the first session check answers. Most likely signed
     * in, so pages can show that instead of a log-in prompt.
     */
    isSessionPending(): boolean {
        return (
            !this.authChecked && !this.user && this.getSessionToken() !== null
        );
    }

    /** The email last signed in with in this browser, or ''. */
    rememberedSignInEmail(): string {
        try {
            return localStorage.getItem(SIGN_IN_EMAIL_KEY) ?? '';
        } catch {
            return '';
        }
    }

    private rememberSignInEmail(email: string): void {
        try {
            localStorage.setItem(SIGN_IN_EMAIL_KEY, email);
        } catch {
            // Private mode or blocked storage: prefilling is a convenience.
        }
    }

    /** Other editor tabs share the cookie but not the in-memory user. */
    private listenToOtherTabs(): void {
        if (typeof BroadcastChannel === 'undefined') {
            return;
        }
        this.authChannel = new BroadcastChannel(AUTH_CHANNEL_NAME);
        this.authChannel.onmessage = (
            event: MessageEvent<AuthChannelMessage>
        ) => {
            if (event.data?.type === 'signed-out') {
                this.resetSignedOutState();
            } else if (event.data?.type === 'signed-in') {
                this.sessionToken = null;
                void this.checkAuthStatus();
            }
        };
    }

    private postToOtherTabs(message: AuthChannelMessage): void {
        this.authChannel?.postMessage(message);
    }

    /**
     * Check if user is authenticated
     */
    isAuthenticated() {
        return this.user !== null;
    }

    /**
     * Get current user
     */
    getUser() {
        return this.user;
    }

    /**
     * Callback for auth state changes
     * Override this in your app
     */
    onAuthStateChanged(
        isAuthenticated: boolean,
        user: AuthUser | null,
        subscription: AuthSubscription | null
    ) {
        console.log(
            '[Auth] Auth state changed:',
            isAuthenticated,
            user,
            subscription
        );
        this.updateSettingsUI(isAuthenticated, user, subscription);
        // Only on a change: checkAuthStatus runs on every tab focus.
        if (this.announcedAuthenticated !== isAuthenticated) {
            this.announcedAuthenticated = isAuthenticated;
            window.dispatchEvent(
                new CustomEvent('authStateChanged', {
                    detail: { isAuthenticated }
                })
            );
        }
    }

    /**
     * Update settings panel UI based on auth state
     */
    updateSettingsUI(
        isAuthenticated: boolean,
        user: AuthUser | null,
        subscription: AuthSubscription | null
    ) {
        const loggedIn = document.getElementById('settings-logged-in');
        const loggedOut = document.getElementById('settings-logged-out');
        const userEmail = document.getElementById('settings-user-email');
        const creditsEl = document.getElementById('settings-credits');

        if (!loggedIn || !loggedOut || !userEmail) {
            return; // Settings panel not ready yet
        }

        if (isAuthenticated && user) {
            loggedIn.style.display = 'block';
            loggedOut.style.display = 'none';

            // Display email and subscription status
            let statusText = user.email ?? '';
            if (subscription?.isAdvanced) {
                statusText += ' • Advanced';
            } else if (subscription?.productId) {
                statusText += ' • Basic';
            } else {
                statusText += ' • No subscription';
            }
            userEmail.textContent = statusText;

            // Display credit balance
            if (creditsEl) {
                if (this.credits && this.credits.amountCents !== undefined) {
                    const euros = (this.credits.amountCents / 100).toFixed(2);
                    const overageText = this.credits.overageAllowed
                        ? ' • Overage enabled'
                        : '';
                    creditsEl.textContent = `€${euros} credits remaining${overageText}`;
                } else if (subscription?.isAdvanced) {
                    creditsEl.textContent = 'Loading credits...';
                } else {
                    creditsEl.textContent = '';
                }
            }
        } else {
            loggedIn.style.display = 'none';
            loggedOut.style.display = 'block';
        }
    }

    /**
     * Clear stale editor-domain session tokens after website verification fails.
     */
    clearLocalSessionToken() {
        document.cookie = 'editor_session=; Max-Age=0; Path=/';
        document.cookie = 'session=; Max-Age=0; Path=/';
        this.sessionToken = null;
        this.authCheckEpoch += 1;
    }

    /**
     * Logout - clears session only on the editor domain
     */
    async logout() {
        await this.revokeSessionOnServer();
        this.clearLocalSessionToken();
        this.resetSignedOutState();
        this.postToOtherTabs({ type: 'signed-out' });
    }

    /**
     * Signing out ends the session everywhere: the website bumps the account
     * epoch, so every copy of the token stops working. Signing out locally
     * still happens if the website cannot be reached.
     */
    private async revokeSessionOnServer(): Promise<void> {
        const token = this.sessionToken || this.getSessionToken();
        try {
            const response = await this.postWebsiteJson(
                '/api/auth/logout',
                {},
                {
                    credentials: 'include',
                    headers: token
                        ? { Authorization: `Bearer ${token}` }
                        : undefined
                }
            );
            if (!response.ok) {
                console.warn(
                    `[Auth] Server sign-out failed with ${response.status}`
                );
            }
        } catch (error) {
            console.warn('[Auth] Server sign-out failed:', error);
        }
    }

    private resetSignedOutState() {
        this.authCheckEpoch += 1;
        this.sessionToken = null;
        this.user = null;
        this.subscription = null;
        this.credits = null;
        this.localCloudBootstrapPromise = null;
        window.cloudPlugin?.disconnectFromRoom?.();
        this.onAuthStateChanged(false, null, null);
    }
}

// Create global auth manager instance
window.authManager = new AuthManager();

// Set up settings panel login/logout buttons when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSettingsAuth);
} else {
    initSettingsAuth();
}

function initSettingsAuth() {
    const actions: Array<[string, () => void]> = [
        ['settings-login-btn', () => void window.authManager.signIn()],
        [
            'settings-account-btn',
            () =>
                window.open(
                    withCampaignTags(
                        `${window.authManager.websiteURL}/account`
                    ),
                    '_blank'
                )
        ],
        ['settings-logout-btn', () => void window.authManager.logout()]
    ];
    for (const [id, onClick] of actions) {
        document.getElementById(id)?.addEventListener('click', onClick);
    }

    // Update UI with current auth state
    window.authManager.updateSettingsUI(
        window.authManager.isAuthenticated(),
        window.authManager.getUser(),
        window.authManager.subscription
    );
}
