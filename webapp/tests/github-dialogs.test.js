// DOM / UI modal tests for the GitHub plugin dialogs (sign-in, rate-limit,
// save-target picker, add repository/URL, branch/PR/tag browser, font picker).

if (typeof globalThis.structuredClone === 'undefined') {
    globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}

require('fake-indexeddb/auto');
const { clear } = require('idb-keyval');

// Minimal BroadcastChannel mock for jsdom so onGitHubSignIn / announceGitHubSignIn work.
class FakeBroadcastChannel {
    static channels = new Map();
    constructor(name) {
        this.name = name;
        this.onmessage = null;
        if (!FakeBroadcastChannel.channels.has(name)) {
            FakeBroadcastChannel.channels.set(name, new Set());
        }
        FakeBroadcastChannel.channels.get(name).add(this);
    }
    postMessage(data) {
        for (const peer of FakeBroadcastChannel.channels.get(this.name) || []) {
            if (peer !== this && typeof peer.onmessage === 'function') {
                peer.onmessage({ data });
            }
        }
    }
    close() {
        FakeBroadcastChannel.channels.get(this.name)?.delete(this);
    }
}
global.BroadcastChannel = FakeBroadcastChannel;

const { GitHubRateLimitError } = require('../js/github/github-client');
const {
    announceGitHubSignIn,
    loadVisibleGitHubRepositories,
    saveGitHubCredential
} = require('../js/github/github-session');
const {
    promptGitHubSavePlan,
    promptGitHubSignIn,
    showGitHubRateLimitDialog
} = require('../js/github/github-save-dialogs');
const {
    showAddGitHubRepository,
    showGitHubRepositories
} = require('../js/github/github-dialogs');
const { pickGitHubFont } = require('../js/github/github-url-open');

function json(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        json: async () => body
    };
}

beforeEach(async () => {
    await clear();
    FakeBroadcastChannel.channels.clear();
    document.body.innerHTML = '';
    window.open = jest.fn();
});

afterEach(() => {
    delete global.fetch;
});

describe('promptGitHubSignIn', () => {
    test('resolves null on Cancel', async () => {
        const promise = promptGitHubSignIn({ reason: 'Sign in to save.' });
        expect(document.body.textContent).toContain('Sign in to save.');
        document.querySelector('[data-close]').click();
        await expect(promise).resolves.toBeNull();
    });

    test('resolves with credential when OAuth popup completes via BroadcastChannel', async () => {
        const promise = promptGitHubSignIn();
        document.querySelector('[data-oauth]').click();
        expect(window.open).toHaveBeenCalled();

        await saveGitHubCredential({
            token: 'gho_123',
            login: 'octocat',
            avatarUrl: ''
        });
        announceGitHubSignIn();

        await expect(promise).resolves.toEqual({
            token: 'gho_123',
            login: 'octocat',
            avatarUrl: ''
        });
    });
});

describe('showGitHubRateLimitDialog', () => {
    test('offers sign-in when unauthenticated and resolves true after sign-in', async () => {
        const error = new GitHubRateLimitError({
            status: 403,
            message: 'Anonymous rate limit reached.',
            limit: 60,
            remaining: 0,
            resetAt: 1900000000,
            authenticated: false,
            secondary: false
        });
        const promise = showGitHubRateLimitDialog(error);
        expect(document.querySelector('[data-oauth]')).not.toBeNull();
        expect(document.querySelector('[data-token]')).not.toBeNull();

        await saveGitHubCredential({
            token: 'gho_456',
            login: 'octocat',
            avatarUrl: ''
        });
        announceGitHubSignIn();

        await expect(promise).resolves.toBe(true);
    });

    test('hides sign-in buttons when already authenticated', async () => {
        const error = new GitHubRateLimitError({
            status: 403,
            message: 'Hourly limit reached.',
            limit: 5000,
            remaining: 0,
            resetAt: 1900000000,
            authenticated: true,
            secondary: false
        });
        const promise = showGitHubRateLimitDialog(error);
        expect(document.querySelector('[data-oauth]')).toBeNull();
        document.querySelector('[data-close]').click();
        await expect(promise).resolves.toBe(false);
    });
});

describe('promptGitHubSavePlan', () => {
    const baseContext = {
        spec: { owner: 'o', repo: 'r' },
        login: 'tester',
        ref: { kind: 'branch', name: 'main' },
        defaultBranch: 'main',
        currentBranch: 'main',
        canPush: true,
        canPushPrHead: false,
        pullRequest: null,
        branches: [
            { name: 'main', sha: 's1', protected: false },
            { name: 'dev', sha: 's2', protected: false }
        ],
        defaultCommitMessage: 'Edit A in Fustat'
    };

    test('returns direct commit plan by default on a writable branch', async () => {
        const promise = promptGitHubSavePlan(baseContext);
        document.querySelector('[data-submit]').click();
        await expect(promise).resolves.toMatchObject({
            mode: 'commit-branch',
            targetOwner: 'o',
            targetRepo: 'r',
            branch: 'main',
            openPullRequest: false
        });
    });

    test('lets the user switch to new branch + Draft PR', async () => {
        const promise = promptGitHubSavePlan(baseContext);
        const newBranchRadio = document.querySelector(
            'input[name="gh-save-mode"][value="new-branch"]'
        );
        newBranchRadio.checked = true;
        newBranchRadio.dispatchEvent(new Event('change'));

        document.querySelector('[data-branch-name]').value = 'arabic-kerning';
        document.querySelector('[data-base-branch]').value = 'dev';
        document.querySelector('[data-draft-pr]').checked = true;
        document.querySelector('[data-submit]').click();

        await expect(promise).resolves.toMatchObject({
            mode: 'new-branch',
            branch: 'arabic-kerning',
            baseBranch: 'dev',
            openPullRequest: true,
            draft: true
        });
    });

    test('hides direct commit on read-only tag ref and defaults to new-branch', async () => {
        const promise = promptGitHubSavePlan({
            ...baseContext,
            ref: { kind: 'tag', name: 'v1.0.0' },
            currentBranch: null
        });
        expect(
            document.querySelector(
                'input[name="gh-save-mode"][value="commit-branch"]'
            )
        ).toBeNull();
        document.querySelector('[data-submit]').click();
        await expect(promise).resolves.toMatchObject({
            mode: 'new-branch',
            openPullRequest: true
        });
    });

    test('offers Fork & PR when the user lacks push access', async () => {
        const promise = promptGitHubSavePlan({
            ...baseContext,
            canPush: false
        });
        expect(
            document.querySelector(
                'input[name="gh-save-mode"][value="fork-pr"]'
            )
        ).not.toBeNull();
        document.querySelector('[data-draft-pr]').checked = true;
        document.querySelector('[data-submit]').click();

        await expect(promise).resolves.toMatchObject({
            mode: 'fork-pr',
            openPullRequest: true,
            draft: true
        });
    });

    test('shows conflict notice and defaults to new-branch after HTTP 422', async () => {
        const promise = promptGitHubSavePlan({
            ...baseContext,
            conflictBranch: 'main'
        });
        expect(document.body.textContent).toContain('changed on GitHub');
        expect(
            document.querySelector(
                'input[name="gh-save-mode"][value="commit-branch"]'
            )
        ).toBeNull();
        document.querySelector('[data-submit]').click();
        await expect(promise).resolves.toMatchObject({ mode: 'new-branch' });
    });
});

describe('showAddGitHubRepository and showGitHubRepositories (anonymous)', () => {
    test('adds a public repo from a pasted GitHub file URL and opens the font directly', async () => {
        global.fetch = jest.fn(async (url) => {
            if (url === 'https://api.github.com/repos/o/r') {
                return json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false
                });
            }
            if (
                url === 'https://api.github.com/repos/o/r/branches?per_page=100'
            ) {
                return json([
                    { name: 'main', commit: { sha: 's1' }, protected: false }
                ]);
            }
            if (url === 'https://api.github.com/repos/o/r/git/ref/heads/main') {
                return json({ object: { sha: 's1' } });
            }
            throw new Error(`Unexpected ${url}`);
        });

        const openFont = jest.fn();
        const promise = showAddGitHubRepository(null, [], { openFont });
        document.querySelector('[data-repository]').value =
            'https://github.com/o/r/blob/main/sources/Font.glyphs';
        document.querySelector('[data-submit]').click();

        const added = await promise;
        expect(added).toMatchObject({
            owner: 'o',
            repo: 'r',
            baseBranch: 'main'
        });
        expect(openFont).toHaveBeenCalledWith({
            key: 'github://o/r@branch:main/sources/Font.glyphs',
            name: 'Font.glyphs',
            format: 'glyphs'
        });
        expect(
            (await loadVisibleGitHubRepositories(null)).map((r) => r.repo)
        ).toEqual(['r']);
    });

    test('switches from branch to pull request in Open from GitHub and opens the PR font', async () => {
        global.fetch = jest.fn(async (url) => {
            if (
                url ===
                'https://api.github.com/repos/o/r/git/trees/main?recursive=1'
            ) {
                return json({
                    truncated: false,
                    tree: [
                        {
                            path: 'sources/Main.glyphs',
                            type: 'blob',
                            sha: 'm1',
                            size: 5
                        }
                    ]
                });
            }
            if (
                url === 'https://api.github.com/repos/o/r/branches?per_page=100'
            ) {
                return json([
                    { name: 'main', commit: { sha: 's1' }, protected: false }
                ]);
            }
            if (
                url ===
                'https://api.github.com/repos/o/r/pulls?state=open&sort=updated&direction=desc&per_page=100'
            ) {
                return json([
                    {
                        number: 42,
                        title: 'New weight',
                        html_url: 'https://github.com/o/r/pull/42',
                        state: 'open',
                        draft: false,
                        maintainer_can_modify: true,
                        head: {
                            ref: 'bold',
                            sha: 'pr-sha',
                            repo: { name: 'r', owner: { login: 'o' } }
                        },
                        base: { ref: 'main' }
                    }
                ]);
            }
            if (url === 'https://api.github.com/repos/o/r/tags?per_page=100') {
                return json([]);
            }
            if (url === 'https://api.github.com/repos/o/r/pulls/42') {
                return json({
                    number: 42,
                    title: 'New weight',
                    html_url: 'https://github.com/o/r/pull/42',
                    state: 'open',
                    draft: false,
                    maintainer_can_modify: true,
                    head: {
                        ref: 'bold',
                        sha: 'pr-sha',
                        repo: { name: 'r', owner: { login: 'o' } }
                    },
                    base: { ref: 'main' }
                });
            }
            if (
                url ===
                'https://api.github.com/repos/o/r/git/trees/pr-sha?recursive=1'
            ) {
                return json({
                    truncated: false,
                    tree: [
                        {
                            path: 'sources/Bold.ufo/fontinfo.plist',
                            type: 'blob',
                            sha: 'b1',
                            size: 5
                        }
                    ]
                });
            }
            throw new Error(`Unexpected ${url}`);
        });

        const openFont = jest.fn();
        showGitHubRepositories({
            credential: null,
            repositories: [
                {
                    owner: 'o',
                    repo: 'r',
                    baseBranch: 'main',
                    workingBranch: null,
                    pullRequest: null
                }
            ],
            openFont,
            hasOpenFont: () => false,
            onChange: jest.fn()
        });

        // Wait for initial trees + refs to load.
        await new Promise((r) => setTimeout(r, 20));
        const select = document.querySelector('[data-ref-select="0"]');
        select.value = 'pr:42';
        select.dispatchEvent(new Event('change', { bubbles: true }));

        await new Promise((r) => setTimeout(r, 20));
        const row = document.querySelector(
            '[data-fonts="0"] .font-window-list-row'
        );
        expect(row.textContent).toContain('sources/Bold.ufo');
        row.click();

        expect(openFont).toHaveBeenCalledWith({
            key: 'github://o/r@pr:42/sources/Bold.ufo',
            name: 'Bold.ufo',
            format: 'ufo'
        });
    });

    test('pickGitHubFont resolves with the clicked font', async () => {
        const promise = pickGitHubFont(
            { owner: 'o', repo: 'r' },
            { kind: 'commit', sha: 'a1b2c3d' },
            [
                { path: 'sources/A.glyphs', format: 'glyphs' },
                { path: 'sources/B.ufo', format: 'ufo' }
            ]
        );
        const rows = document.querySelectorAll('.font-window-list-row');
        expect(rows).toHaveLength(2);
        rows[1].click();
        await expect(promise).resolves.toEqual({
            path: 'sources/B.ufo',
            format: 'ufo'
        });
    });
});
