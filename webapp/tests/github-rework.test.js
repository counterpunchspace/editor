// Tests for the reworked GitHub plugin:
// - Transparent anonymous opening via raw.githubusercontent.com (0 API content calls)
// - Rate-limit header tracking, pre-flight multi-file quota check, and 403/429 alerts
// - Full .ufo, .designspace (multi-UFO + relative paths), and .glyphspackage open & save
// - Truncated-tree fallback
// - Full spectrum of branches, PRs (same-repo & fork), tags, commits, draft PRs,
//   on-demand sign-in, Fork & PR (with fork polling + merge-upstream), and 422 recovery

if (typeof globalThis.structuredClone === 'undefined') {
    globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}

require('fake-indexeddb/auto');
const { clear } = require('idb-keyval');

const { readFolderSource } = require('../js/folder-source');
const {
    GitHubRateLimitError,
    currentGitHubRateLimit,
    resetGitHubRateLimitForTests
} = require('../js/github/github-client');
const {
    encodeGitHubRef,
    saveGitHubCredential
} = require('../js/github/github-session');
const {
    GitHubAdapter
} = require('../js/filesystem-plugins/plugins/github-adapter');
const {
    GitHubPlugin
} = require('../js/filesystem-plugins/plugins/github-plugin');
const { resolveGitHubUrlForOpen } = require('../js/github/github-url-open');

const API = 'https://api.github.com/repos/o/r';
const RAW = 'https://raw.githubusercontent.com/o/r';
const SUMMARY = { fontName: 'Fustat', glyphs: ['A'], fontLevel: false };

function makeHeaders(map = {}) {
    const lower = Object.fromEntries(
        Object.entries(map).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    return {
        get: (name) => lower[name.toLowerCase()] ?? null
    };
}

function json(body, status = 200, headers = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: makeHeaders(headers),
        json: async () => body
    };
}

function raw(textOrBytes, status = 200, headers = {}) {
    const bytes =
        typeof textOrBytes === 'string'
            ? new TextEncoder().encode(textOrBytes)
            : textOrBytes;
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: makeHeaders(headers),
        arrayBuffer: async () =>
            bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength
            )
    };
}

function routeFetch(routes) {
    const calls = [];
    global.fetch = jest.fn(async (url, init = {}) => {
        const method = init.method ?? 'GET';
        const key = `${method} ${url}`;
        calls.push({
            method,
            url,
            headers: init.headers || {},
            body: init.body ? JSON.parse(init.body) : null
        });
        const handler = routes[key];
        if (!handler) {
            throw new Error(`Unexpected request: ${key}`);
        }
        return handler(init);
    });
    return calls;
}

beforeEach(async () => {
    await clear();
    resetGitHubRateLimitForTests();
    window.open = jest.fn(() => ({ opener: null }));
});

afterEach(() => {
    delete global.fetch;
});

describe('multi-file font sources (.ufo, .designspace, .glyphspackage)', () => {
    test('opens and incrementally saves a .ufo anonymously via raw.githubusercontent.com + inline tree commit', async () => {
        const ufoTree = {
            truncated: false,
            tree: [
                {
                    path: 'sources/Font.ufo/metainfo.plist',
                    type: 'blob',
                    sha: 's1',
                    size: 10
                },
                {
                    path: 'sources/Font.ufo/fontinfo.plist',
                    type: 'blob',
                    sha: 's2',
                    size: 10
                },
                {
                    path: 'sources/Font.ufo/glyphs/contents.plist',
                    type: 'blob',
                    sha: 's3',
                    size: 10
                },
                {
                    path: 'sources/Font.ufo/glyphs/A_.glif',
                    type: 'blob',
                    sha: 's4',
                    size: 10
                },
                {
                    path: 'sources/Font.ufo/glyphs/B_.glif',
                    type: 'blob',
                    sha: 's5',
                    size: 10
                },
                // data/ and images/ should NOT be fetched.
                {
                    path: 'sources/Font.ufo/data/huge.bin',
                    type: 'blob',
                    sha: 's6',
                    size: 99999
                }
            ]
        };
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false
                }),
            [`GET ${API}/git/trees/main?recursive=1`]: () => json(ufoTree),
            [`GET ${RAW}/refs/heads/main/sources/Font.ufo/metainfo.plist`]:
                () => raw('<plist>meta</plist>'),
            [`GET ${RAW}/refs/heads/main/sources/Font.ufo/fontinfo.plist`]:
                () => raw('<plist>info</plist>'),
            [`GET ${RAW}/refs/heads/main/sources/Font.ufo/glyphs/contents.plist`]:
                () => raw('<plist>contents</plist>'),
            [`GET ${RAW}/refs/heads/main/sources/Font.ufo/glyphs/A_.glif`]:
                () => raw('<glyph name="A"/>'),
            [`GET ${RAW}/refs/heads/main/sources/Font.ufo/glyphs/B_.glif`]:
                () => raw('<glyph name="B"/>'),
            [`GET ${API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'head-1' } }),
            [`GET ${API}/git/commits/head-1`]: () =>
                json({ tree: { sha: 'tree-1' } }),
            [`POST ${API}/git/trees`]: () => json({ sha: 'tree-2' }),
            [`POST ${API}/git/commits`]: () => json({ sha: 'commit-2' }),
            [`PATCH ${API}/git/refs/heads/main`]: () => json({})
        });

        const state = {
            credential: null,
            repositories: [],
            load: async () => {}
        };
        const adapter = new GitHubAdapter(state);

        // Open anonymously.
        const { entries } = await readFolderSource(
            adapter,
            '/o/r/sources/Font.ufo',
            'ufo'
        );
        expect(Object.keys(entries).sort()).toEqual([
            'fontinfo.plist',
            'glyphs/A_.glif',
            'glyphs/B_.glif',
            'glyphs/contents.plist',
            'metainfo.plist'
        ]);
        expect(calls.filter((c) => c.url.includes('/contents/'))).toHaveLength(
            0
        );

        // Now sign in and save an edited glyph + delete another glyph.
        state.credential = { token: 'tok', login: 'tester', avatarUrl: '' };
        await adapter.writeFile(
            '/o/r/sources/Font.ufo/glyphs/A_.glif',
            '<glyph name="A" edited="1"/>'
        );
        await adapter.deleteItem('/o/r/sources/Font.ufo/glyphs/B_.glif', false);
        const result = await adapter.commit(
            { owner: 'o', repo: 'r' },
            'Edit A in Font',
            { target: { owner: 'o', repo: 'r', branch: 'main' } }
        );

        expect(result).toMatchObject({ files: 1, deleted: 1, branch: 'main' });
        expect(calls.filter((c) => c.url.includes('/git/blobs'))).toHaveLength(
            0
        );
        const treeCall = calls.find((c) => c.url === `${API}/git/trees`);
        expect(treeCall.body.tree).toEqual(
            expect.arrayContaining([
                {
                    path: 'sources/Font.ufo/glyphs/A_.glif',
                    mode: '100644',
                    type: 'blob',
                    content: '<glyph name="A" edited="1"/>'
                },
                {
                    path: 'sources/Font.ufo/glyphs/B_.glif',
                    mode: '100644',
                    type: 'blob',
                    sha: null
                }
            ])
        );
    });

    test('opens and saves a .designspace with multiple UFOs and relative ./ paths', async () => {
        const designspaceXml = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<designspace format="5.0">',
            '  <axes><axis tag="wght" name="Weight" minimum="400" default="400" maximum="700"/></axes>',
            '  <sources>',
            '    <source filename="./Regular.ufo" name="Regular"><location><dimension name="Weight" xvalue="400"/></location></source>',
            '    <source filename="masters/Bold.ufo" name="Bold"><location><dimension name="Weight" xvalue="700"/></location></source>',
            '  </sources>',
            '</designspace>'
        ].join('\n');
        const dsTree = {
            truncated: false,
            tree: [
                {
                    path: 'sources/Family.designspace',
                    type: 'blob',
                    sha: 'ds1',
                    size: designspaceXml.length
                },
                {
                    path: 'sources/Regular.ufo/fontinfo.plist',
                    type: 'blob',
                    sha: 'r1',
                    size: 10
                },
                {
                    path: 'sources/Regular.ufo/glyphs/A_.glif',
                    type: 'blob',
                    sha: 'r2',
                    size: 10
                },
                {
                    path: 'sources/masters/Bold.ufo/fontinfo.plist',
                    type: 'blob',
                    sha: 'b1',
                    size: 10
                },
                {
                    path: 'sources/masters/Bold.ufo/glyphs/A_.glif',
                    type: 'blob',
                    sha: 'b2',
                    size: 10
                }
            ]
        };
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false
                }),
            [`GET ${API}/git/trees/main?recursive=1`]: () => json(dsTree),
            [`GET ${RAW}/refs/heads/main/sources/Family.designspace`]: () =>
                raw(designspaceXml),
            [`GET ${RAW}/refs/heads/main/sources/Regular.ufo/fontinfo.plist`]:
                () => raw('reg-info'),
            [`GET ${RAW}/refs/heads/main/sources/Regular.ufo/glyphs/A_.glif`]:
                () => raw('reg-A'),
            [`GET ${RAW}/refs/heads/main/sources/masters/Bold.ufo/fontinfo.plist`]:
                () => raw('bold-info'),
            [`GET ${RAW}/refs/heads/main/sources/masters/Bold.ufo/glyphs/A_.glif`]:
                () => raw('bold-A'),
            [`GET ${API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'head-1' } }),
            [`GET ${API}/git/commits/head-1`]: () =>
                json({ tree: { sha: 'tree-1' } }),
            [`POST ${API}/git/trees`]: () => json({ sha: 'tree-2' }),
            [`POST ${API}/git/commits`]: () => json({ sha: 'commit-2' }),
            [`PATCH ${API}/git/refs/heads/main`]: () => json({})
        });

        const state = {
            credential: null,
            repositories: [],
            load: async () => {}
        };
        const adapter = new GitHubAdapter(state);

        const { entries } = await readFolderSource(
            adapter,
            '/o/r/sources/Family.designspace',
            'designspace'
        );
        expect(Object.keys(entries).sort()).toEqual([
            './Regular.ufo/fontinfo.plist',
            './Regular.ufo/glyphs/A_.glif',
            'Family.designspace',
            'masters/Bold.ufo/fontinfo.plist',
            'masters/Bold.ufo/glyphs/A_.glif'
        ]);

        // Save edits across both UFOs in one atomic commit.
        state.credential = { token: 'tok', login: 'tester', avatarUrl: '' };
        await adapter.writeFile(
            '/o/r/sources/./Regular.ufo/glyphs/A_.glif',
            'reg-A-2'
        );
        await adapter.writeFile(
            '/o/r/sources/masters/Bold.ufo/glyphs/A_.glif',
            'bold-A-2'
        );
        await adapter.commit({ owner: 'o', repo: 'r' }, 'Edit A in Family', {
            target: { owner: 'o', repo: 'r', branch: 'main' }
        });

        const treeCall = calls.find((c) => c.url === `${API}/git/trees`);
        expect(treeCall.body.tree.map((e) => e.path).sort()).toEqual([
            'sources/Regular.ufo/glyphs/A_.glif',
            'sources/masters/Bold.ufo/glyphs/A_.glif'
        ]);
    });

    test('opens and saves a .glyphspackage anonymously via raw.githubusercontent.com', async () => {
        const pkgTree = {
            truncated: false,
            tree: [
                {
                    path: 'Font.glyphspackage/fontinfo.plist',
                    type: 'blob',
                    sha: 'p1',
                    size: 10
                },
                {
                    path: 'Font.glyphspackage/order.plist',
                    type: 'blob',
                    sha: 'p2',
                    size: 10
                },
                {
                    path: 'Font.glyphspackage/glyphs/A_.glyph',
                    type: 'blob',
                    sha: 'p3',
                    size: 10
                },
                {
                    path: 'Font.glyphspackage/features/liga.fea',
                    type: 'blob',
                    sha: 'p4',
                    size: 10
                }
            ]
        };
        routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false
                }),
            [`GET ${API}/git/trees/main?recursive=1`]: () => json(pkgTree),
            [`GET ${RAW}/refs/heads/main/Font.glyphspackage/fontinfo.plist`]:
                () => raw('info'),
            [`GET ${RAW}/refs/heads/main/Font.glyphspackage/order.plist`]: () =>
                raw('(A)'),
            [`GET ${RAW}/refs/heads/main/Font.glyphspackage/glyphs/A_.glyph`]:
                () => raw('{glyphname=A;}'),
            [`GET ${RAW}/refs/heads/main/Font.glyphspackage/features/liga.fea`]:
                () => raw('feature liga {}')
        });

        const adapter = new GitHubAdapter({
            credential: null,
            repositories: [],
            load: async () => {}
        });
        const { entries } = await readFolderSource(
            adapter,
            '/o/r/Font.glyphspackage',
            'glyphspackage'
        );
        expect(Object.keys(entries).sort()).toEqual([
            'features/liga.fea',
            'fontinfo.plist',
            'glyphs/A_.glyph',
            'order.plist'
        ]);
    });
});

describe('rate-limit pre-flight check and alerts', () => {
    test('pre-computes file count and alerts BEFORE reading when API quota is insufficient', async () => {
        const ufoTree = {
            truncated: false,
            tree: [
                {
                    path: 'Font.ufo/metainfo.plist',
                    type: 'blob',
                    sha: 's1',
                    size: 10
                },
                {
                    path: 'Font.ufo/fontinfo.plist',
                    type: 'blob',
                    sha: 's2',
                    size: 10
                },
                {
                    path: 'Font.ufo/glyphs/A_.glif',
                    type: 'blob',
                    sha: 's3',
                    size: 10
                },
                {
                    path: 'Font.ufo/glyphs/B_.glif',
                    type: 'blob',
                    sha: 's4',
                    size: 10
                }
            ]
        };
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json(
                    {
                        full_name: 'o/r',
                        default_branch: 'main',
                        private: false
                    },
                    200,
                    {
                        'x-ratelimit-limit': 60,
                        'x-ratelimit-remaining': 3,
                        'x-ratelimit-reset': 1900000000
                    }
                ),
            [`GET ${API}/git/trees/main?recursive=1`]: () =>
                json(ufoTree, 200, {
                    'x-ratelimit-limit': 60,
                    'x-ratelimit-remaining': 2,
                    'x-ratelimit-reset': 1900000000
                })
        });

        const adapter = new GitHubAdapter({
            credential: null,
            repositories: [],
            load: async () => {},
            preferApiContents: true
        });

        await expect(
            readFolderSource(adapter, '/o/r/Font.ufo', 'ufo')
        ).rejects.toThrow(GitHubRateLimitError);
        // Stopped BEFORE making any /contents/ calls!
        expect(calls.filter((c) => c.url.includes('/contents/'))).toHaveLength(
            0
        );
        expect(currentGitHubRateLimit()).toMatchObject({
            limit: 60,
            remaining: 2,
            authenticated: false
        });
    });

    test('throws GitHubRateLimitError on 403 rate-limit exhaustion', async () => {
        routeFetch({
            [`GET ${API}`]: () =>
                json({ message: 'API rate limit exceeded' }, 403, {
                    'x-ratelimit-limit': 60,
                    'x-ratelimit-remaining': 0,
                    'x-ratelimit-reset': 1900000000
                })
        });
        const adapter = new GitHubAdapter({
            credential: null,
            repositories: [],
            load: async () => {}
        });
        await expect(adapter.readFile('/o/r/Font.glyphs')).rejects.toThrow(
            GitHubRateLimitError
        );
    });
});

describe('truncated trees and full ref spectrum (branch, PR, fork PR, tag, commit)', () => {
    test('falls back to per-directory listing when git tree is truncated', async () => {
        routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false
                }),
            [`GET ${API}/git/trees/main?recursive=1`]: () =>
                json({ truncated: true, tree: [] }),
            [`GET ${API}/contents/sources?ref=main`]: () =>
                json([
                    {
                        name: 'Font.glyphs',
                        path: 'sources/Font.glyphs',
                        type: 'file',
                        sha: 'f1',
                        size: 12
                    }
                ]),
            [`GET ${RAW}/refs/heads/main/sources/Font.glyphs`]: () =>
                raw('huge repo font')
        });

        const adapter = new GitHubAdapter({
            credential: null,
            repositories: [],
            load: async () => {}
        });
        const listing = await adapter.scanDirectory('/o/r/sources');
        expect(Object.keys(listing)).toEqual(['Font.glyphs']);
        const bytes = await adapter.readFile('/o/r/sources/Font.glyphs');
        expect(Buffer.from(bytes).toString('utf8')).toBe('huge repo font');
    });

    test('opens a cross-repo fork PR from the fork repository at headSha', async () => {
        const prRef = encodeGitHubRef({ kind: 'pr', number: 42 });
        routeFetch({
            [`GET ${API}/pulls/42`]: () =>
                json({
                    number: 42,
                    title: 'Fix Arabic kerning',
                    html_url: 'https://github.com/o/r/pull/42',
                    state: 'open',
                    draft: false,
                    maintainer_can_modify: true,
                    head: {
                        ref: 'fix-kerning',
                        sha: 'pr-sha-42',
                        repo: { name: 'r', owner: { login: 'contrib' } }
                    },
                    base: { ref: 'main' }
                }),
            'GET https://api.github.com/repos/contrib/r/git/trees/pr-sha-42?recursive=1':
                () =>
                    json({
                        truncated: false,
                        tree: [
                            {
                                path: 'Font.glyphs',
                                type: 'blob',
                                sha: 'b42',
                                size: 9
                            }
                        ]
                    }),
            'GET https://raw.githubusercontent.com/contrib/r/pr-sha-42/Font.glyphs':
                () => raw('fork pr font')
        });

        const adapter = new GitHubAdapter({
            credential: null,
            repositories: [],
            load: async () => {}
        });
        const bytes = await adapter.readFile(`/o/r@${prRef}/Font.glyphs`);
        expect(Buffer.from(bytes).toString('utf8')).toBe('fork pr font');
    });
});

describe('interactive save workflows (on-demand auth, direct branch, draft PR, Fork & PR, 422 recovery)', () => {
    test('prompts for sign-in on save when logged out, and commits directly to chosen branch on subsequent saves', async () => {
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false,
                    permissions: { push: true }
                }),
            [`GET ${API}/branches?per_page=100`]: () =>
                json([
                    { name: 'main', commit: { sha: 'h1' }, protected: false }
                ]),
            [`GET ${API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'h1' } }),
            [`GET ${API}/git/commits/h1`]: () => json({ tree: { sha: 't1' } }),
            [`POST ${API}/git/trees`]: () => json({ sha: 't2' }),
            [`POST ${API}/git/commits`]: () => json({ sha: 'c2' }),
            [`PATCH ${API}/git/refs/heads/main`]: () => json({})
        });

        const signIn = jest.fn(async () => {
            const cred = { token: 'tok', login: 'tester', avatarUrl: '' };
            await saveGitHubCredential(cred);
            return cred;
        });
        const chooseSavePlan = jest.fn(async () => ({
            mode: 'commit-branch',
            targetOwner: 'o',
            targetRepo: 'r',
            branch: 'main',
            baseBranch: 'main',
            openPullRequest: false
        }));

        const plugin = new GitHubPlugin({
            prompts: { signIn, chooseSavePlan }
        });
        await plugin.getAdapter().writeFile('/o/r/Font.glyphs', 'v1');
        await plugin.afterSave(SUMMARY);

        expect(signIn).toHaveBeenCalledTimes(1);
        expect(chooseSavePlan).toHaveBeenCalledTimes(1);

        // Second save reuses the remembered target without re-prompting!
        await plugin.getAdapter().writeFile('/o/r/Font.glyphs', 'v2');
        await plugin.afterSave(SUMMARY);
        expect(chooseSavePlan).toHaveBeenCalledTimes(1);
        expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
    });

    test('cancelling sign-in discards pending writes and throws AbortError', async () => {
        const plugin = new GitHubPlugin({
            prompts: {
                signIn: jest.fn(async () => null),
                chooseSavePlan: jest.fn()
            }
        });
        await plugin.getAdapter().writeFile('/o/r/Font.glyphs', 'v1');
        await expect(plugin.afterSave(SUMMARY)).rejects.toMatchObject({
            name: 'AbortError'
        });
        expect(plugin.getGitHubAdapter().pendingTargets()).toHaveLength(0);
    });

    test('supports Fork & Draft PR when the account lacks push access (server-side fork + merge-upstream)', async () => {
        await saveGitHubCredential({
            token: 'tok',
            login: 'tester',
            avatarUrl: ''
        });
        const FORK_API = 'https://api.github.com/repos/tester/r';
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false,
                    permissions: { push: false }
                }),
            [`GET ${API}/branches?per_page=100`]: () =>
                json([
                    { name: 'main', commit: { sha: 'up-1' }, protected: false }
                ]),
            [`POST ${API}/forks`]: () =>
                json({
                    owner: { login: 'tester' },
                    name: 'r',
                    default_branch: 'main'
                }),
            [`GET ${FORK_API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'fork-base' } }),
            [`POST ${FORK_API}/merge-upstream`]: () =>
                json({ message: 'Merged' }),
            [`POST ${FORK_API}/git/refs`]: () => json({}),
            [`GET ${FORK_API}/git/ref/heads/counterpunch-1`]: () =>
                json({ object: { sha: 'fork-base' } }),
            [`GET ${FORK_API}/git/commits/fork-base`]: () =>
                json({ tree: { sha: 'fork-tree-1' } }),
            [`POST ${FORK_API}/git/trees`]: () => json({ sha: 'fork-tree-2' }),
            [`POST ${FORK_API}/git/commits`]: () =>
                json({ sha: 'fork-commit-2' }),
            [`PATCH ${FORK_API}/git/refs/heads/counterpunch-1`]: () => json({}),
            [`GET ${API}/pulls?state=open&head=tester%3Acounterpunch-1&per_page=1`]:
                () => json([]),
            [`POST ${API}/pulls`]: () =>
                json({ number: 99, html_url: 'https://github.com/o/r/pull/99' })
        });

        const chooseSavePlan = jest.fn(async (ctx) => {
            expect(ctx.canPush).toBe(false);
            return {
                mode: 'fork-pr',
                targetOwner: 'o',
                targetRepo: 'r',
                branch: '',
                baseBranch: 'main',
                openPullRequest: true,
                draft: true
            };
        });

        const plugin = new GitHubPlugin({
            prompts: { signIn: jest.fn(), chooseSavePlan }
        });
        await plugin.getAdapter().writeFile('/o/r/Font.glyphs', 'fork-edit');
        await plugin.afterSave(SUMMARY);

        const prCall = calls.find(
            (c) => c.method === 'POST' && c.url === `${API}/pulls`
        );
        expect(prCall.body).toMatchObject({
            head: 'tester:counterpunch-1',
            base: 'main',
            draft: true
        });
        expect(
            calls.some(
                (c) =>
                    c.method === 'POST' &&
                    c.url === `${FORK_API}/merge-upstream`
            )
        ).toBe(true);
    });

    test('recovers from HTTP 422 non-fast-forward conflict by prompting for a new branch', async () => {
        await saveGitHubCredential({
            token: 'tok',
            login: 'tester',
            avatarUrl: ''
        });
        let patchCalls = 0;
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false,
                    permissions: { push: true }
                }),
            [`GET ${API}/branches?per_page=100`]: () =>
                json([
                    { name: 'main', commit: { sha: 'h1' }, protected: false }
                ]),
            [`GET ${API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'h1' } }),
            [`GET ${API}/git/commits/h1`]: () => json({ tree: { sha: 't1' } }),
            [`POST ${API}/git/trees`]: () => json({ sha: 't2' }),
            [`POST ${API}/git/commits`]: () => json({ sha: 'c2' }),
            [`PATCH ${API}/git/refs/heads/main`]: () => {
                patchCalls += 1;
                return json({ message: 'Update is not a fast forward' }, 422);
            },
            [`POST ${API}/git/refs`]: () => json({}),
            [`GET ${API}/git/ref/heads/rescue-branch`]: () =>
                json({ object: { sha: 'h1' } }),
            [`PATCH ${API}/git/refs/heads/rescue-branch`]: () => json({})
        });

        const chooseSavePlan = jest
            .fn()
            .mockResolvedValueOnce({
                mode: 'commit-branch',
                targetOwner: 'o',
                targetRepo: 'r',
                branch: 'main',
                baseBranch: 'main',
                openPullRequest: false
            })
            .mockResolvedValueOnce({
                mode: 'new-branch',
                targetOwner: 'o',
                targetRepo: 'r',
                branch: 'rescue-branch',
                baseBranch: 'main',
                openPullRequest: false
            });

        const plugin = new GitHubPlugin({
            prompts: { signIn: jest.fn(), chooseSavePlan }
        });
        await plugin.getAdapter().writeFile('/o/r/Font.glyphs', 'saved-work');
        await plugin.afterSave(SUMMARY);

        expect(patchCalls).toBe(1);
        expect(chooseSavePlan).toHaveBeenCalledTimes(2);
        expect(chooseSavePlan.mock.calls[1][0].conflictBranch).toBe('main');
        expect(
            calls.some((c) => c.url === `${API}/git/refs/heads/rescue-branch`)
        ).toBe(true);
    });
});

describe('resolving direct https://github.com/… URLs for ?file=', () => {
    test('resolves a branch name containing slashes via listBranches()', async () => {
        routeFetch({
            [`GET ${API}/branches?per_page=100`]: () =>
                json([
                    { name: 'main', commit: { sha: 's0' }, protected: false },
                    {
                        name: 'feature/bold',
                        commit: { sha: 's1' },
                        protected: false
                    }
                ])
        });
        const plugin = new GitHubPlugin();
        const path = await resolveGitHubUrlForOpen(
            'https://github.com/o/r/blob/feature/bold/sources/Font.glyphs',
            plugin
        );
        expect(path).toBe('/o/r@branch:feature%2Fbold/sources/Font.glyphs');
    });

    test('auto-opens a PR URL when the PR holds a single font source', async () => {
        routeFetch({
            [`GET ${API}/pulls/42`]: () =>
                json({
                    number: 42,
                    title: 'Update Fustat',
                    html_url: 'https://github.com/o/r/pull/42',
                    state: 'open',
                    draft: false,
                    maintainer_can_modify: true,
                    head: {
                        ref: 'fix-a',
                        sha: 'pr-sha-42',
                        repo: { name: 'r', owner: { login: 'o' } }
                    },
                    base: { ref: 'main' }
                }),
            [`GET ${API}/git/trees/pr-sha-42?recursive=1`]: () =>
                json({
                    truncated: false,
                    tree: [
                        { path: 'README.md', type: 'blob', sha: 'r1', size: 5 },
                        {
                            path: 'sources/Fustat.glyphs',
                            type: 'blob',
                            sha: 'f1',
                            size: 10
                        }
                    ]
                })
        });
        const plugin = new GitHubPlugin();
        const path = await resolveGitHubUrlForOpen(
            'https://github.com/o/r/pull/42',
            plugin
        );
        expect(path).toBe('/o/r@pr:42/sources/Fustat.glyphs');
    });

    test('prompts to pick a font when a commit URL holds multiple fonts', async () => {
        routeFetch({
            [`GET ${API}/git/trees/a1b2c3d?recursive=1`]: () =>
                json({
                    truncated: false,
                    tree: [
                        {
                            path: 'sources/Light.ufo/fontinfo.plist',
                            type: 'blob',
                            sha: 'l1',
                            size: 10
                        },
                        {
                            path: 'sources/Bold.ufo/fontinfo.plist',
                            type: 'blob',
                            sha: 'b1',
                            size: 10
                        }
                    ]
                })
        });
        const plugin = new GitHubPlugin();
        const pickFont = jest.fn(async (_spec, _ref, fonts) => {
            expect(fonts.map((f) => f.path)).toEqual([
                'sources/Bold.ufo',
                'sources/Light.ufo'
            ]);
            return fonts[0];
        });
        const path = await resolveGitHubUrlForOpen(
            'https://github.com/o/r/commit/a1b2c3d',
            plugin,
            { pickFont }
        );
        expect(pickFont).toHaveBeenCalledTimes(1);
        expect(path).toBe('/o/r@commit:a1b2c3d/sources/Bold.ufo');
    });
});

describe('commit and read edge cases (binary blobs, >5 MiB chunking, raw fallback, 401 retry, fork PR push)', () => {
    test('uses createBlob for binary files while keeping text files inline in the same commit', async () => {
        const calls = routeFetch({
            [`GET ${API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'h1' } }),
            [`GET ${API}/git/commits/h1`]: () => json({ tree: { sha: 't1' } }),
            [`POST ${API}/git/blobs`]: () => json({ sha: 'bin-blob-sha' }),
            [`POST ${API}/git/trees`]: () => json({ sha: 't2' }),
            [`POST ${API}/git/commits`]: () => json({ sha: 'c2' }),
            [`PATCH ${API}/git/refs/heads/main`]: () => json({})
        });
        const adapter = new GitHubAdapter({
            credential: { token: 'tok', login: 'tester', avatarUrl: '' },
            repositories: [],
            load: async () => {}
        });

        await adapter.writeFile('/o/r/sources/Font.glyphs', 'plain text');
        await adapter.writeFile(
            '/o/r/sources/preview.bin',
            new Uint8Array([0x00, 0x01, 0xff, 0x00])
        );
        await adapter.commit({ owner: 'o', repo: 'r' }, 'Mixed commit', {
            target: { owner: 'o', repo: 'r', branch: 'main' }
        });

        expect(calls.filter((c) => c.url.includes('/git/blobs'))).toHaveLength(
            1
        );
        const treeCall = calls.find((c) => c.url === `${API}/git/trees`);
        expect(treeCall.body.tree).toEqual(
            expect.arrayContaining([
                {
                    path: 'sources/Font.glyphs',
                    mode: '100644',
                    type: 'blob',
                    content: 'plain text'
                },
                {
                    path: 'sources/preview.bin',
                    mode: '100644',
                    type: 'blob',
                    sha: 'bin-blob-sha'
                }
            ])
        );
    });

    test('chains multiple createTree calls when inline payload exceeds 5 MiB', async () => {
        let treeStep = 0;
        const calls = routeFetch({
            [`GET ${API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'h1' } }),
            [`GET ${API}/git/commits/h1`]: () =>
                json({ tree: { sha: 'tree-base' } }),
            [`POST ${API}/git/trees`]: () => {
                treeStep += 1;
                return json({ sha: `tree-chunk-${treeStep}` });
            },
            [`POST ${API}/git/commits`]: () => json({ sha: 'c2' }),
            [`PATCH ${API}/git/refs/heads/main`]: () => json({})
        });
        const adapter = new GitHubAdapter({
            credential: { token: 'tok', login: 'tester', avatarUrl: '' },
            repositories: [],
            load: async () => {}
        });

        const threeMb = 'a'.repeat(3 * 1024 * 1024);
        await adapter.writeFile('/o/r/part1.glif', threeMb);
        await adapter.writeFile('/o/r/part2.glif', threeMb);
        await adapter.commit({ owner: 'o', repo: 'r' }, 'Big commit', {
            target: { owner: 'o', repo: 'r', branch: 'main' }
        });

        const treeCalls = calls.filter((c) => c.url === `${API}/git/trees`);
        expect(treeCalls).toHaveLength(2);
        expect(treeCalls[0].body.base_tree).toBe('tree-base');
        expect(treeCalls[1].body.base_tree).toBe('tree-chunk-1');
        const commitCall = calls.find((c) => c.url === `${API}/git/commits`);
        expect(commitCall.body.tree).toBe('tree-chunk-2');
    });

    test('falls back to /contents API when raw.githubusercontent.com fails and remembers it', async () => {
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false
                }),
            [`GET ${API}/git/trees/main?recursive=1`]: () =>
                json({
                    truncated: false,
                    tree: [
                        { path: 'a.glif', type: 'blob', sha: 'sa', size: 1 },
                        { path: 'b.glif', type: 'blob', sha: 'sb', size: 1 }
                    ]
                }),
            [`GET ${RAW}/refs/heads/main/a.glif`]: () => raw('nope', 404),
            [`GET ${API}/contents/a.glif?ref=main`]: () => raw('from-api-a'),
            [`GET ${API}/contents/b.glif?ref=main`]: () => raw('from-api-b')
        });
        const adapter = new GitHubAdapter({
            credential: null,
            repositories: [],
            load: async () => {}
        });

        expect(
            Buffer.from(await adapter.readFile('/o/r/a.glif')).toString()
        ).toBe('from-api-a');
        // Second file skips raw.githubusercontent.com completely.
        expect(
            Buffer.from(await adapter.readFile('/o/r/b.glif')).toString()
        ).toBe('from-api-b');
        expect(
            calls.filter((c) =>
                c.url.startsWith('https://raw.githubusercontent.com/')
            )
        ).toHaveLength(1);
    });

    test('re-prompts sign-in on 401 expired token and retries commit cleanly', async () => {
        await saveGitHubCredential({
            token: 'old',
            login: 'tester',
            avatarUrl: ''
        });
        let attempts = 0;
        routeFetch({
            [`GET ${API}`]: () => {
                attempts += 1;
                if (attempts === 1) {
                    return json({ message: 'Bad credentials' }, 401);
                }
                return json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false,
                    permissions: { push: true }
                });
            },
            [`GET ${API}/branches?per_page=100`]: () =>
                json([
                    { name: 'main', commit: { sha: 'h1' }, protected: false }
                ]),
            [`GET ${API}/git/ref/heads/main`]: () =>
                json({ object: { sha: 'h1' } }),
            [`GET ${API}/git/commits/h1`]: () => json({ tree: { sha: 't1' } }),
            [`POST ${API}/git/trees`]: () => json({ sha: 't2' }),
            [`POST ${API}/git/commits`]: () => json({ sha: 'c2' }),
            [`PATCH ${API}/git/refs/heads/main`]: () => json({})
        });

        const signIn = jest.fn(async () => {
            const fresh = { token: 'new-tok', login: 'tester', avatarUrl: '' };
            await saveGitHubCredential(fresh);
            return fresh;
        });
        const chooseSavePlan = jest.fn(async () => ({
            mode: 'commit-branch',
            targetOwner: 'o',
            targetRepo: 'r',
            branch: 'main',
            baseBranch: 'main',
            openPullRequest: false
        }));

        const plugin = new GitHubPlugin({
            prompts: { signIn, chooseSavePlan }
        });
        await plugin.getAdapter().writeFile('/o/r/Font.glyphs', 'edited');
        await plugin.afterSave(SUMMARY);

        expect(signIn).toHaveBeenCalledTimes(1);
        expect(signIn.mock.calls[0][0].reason).toMatch(
            /expired or was revoked/i
        );
        expect(plugin.getGitHubAdapter().pendingTargets()).toHaveLength(0);
    });

    test('commits directly to an open fork PR head branch when user can push to the fork', async () => {
        await saveGitHubCredential({
            token: 'tok',
            login: 'contrib',
            avatarUrl: ''
        });
        const prRef = encodeGitHubRef({ kind: 'pr', number: 42 });
        const FORK_API = 'https://api.github.com/repos/contrib/r';
        const calls = routeFetch({
            [`GET ${API}`]: () =>
                json({
                    full_name: 'o/r',
                    default_branch: 'main',
                    private: false,
                    permissions: { push: false }
                }),
            [`GET ${API}/pulls/42`]: () =>
                json({
                    number: 42,
                    title: 'Fix kerning',
                    html_url: 'https://github.com/o/r/pull/42',
                    state: 'open',
                    draft: false,
                    maintainer_can_modify: true,
                    head: {
                        ref: 'fix-kerning',
                        sha: 'fork-h1',
                        repo: { name: 'r', owner: { login: 'contrib' } }
                    },
                    base: { ref: 'main' }
                }),
            [`GET ${API}/branches?per_page=100`]: () => json([]),
            [`GET ${FORK_API}/git/ref/heads/fix-kerning`]: () =>
                json({ object: { sha: 'fork-h1' } }),
            [`GET ${FORK_API}/git/commits/fork-h1`]: () =>
                json({ tree: { sha: 'fork-t1' } }),
            [`POST ${FORK_API}/git/trees`]: () => json({ sha: 'fork-t2' }),
            [`POST ${FORK_API}/git/commits`]: () => json({ sha: 'fork-c2' }),
            [`PATCH ${FORK_API}/git/refs/heads/fix-kerning`]: () => json({})
        });

        const chooseSavePlan = jest.fn(async (ctx) => {
            expect(ctx.canPushPrHead).toBe(true);
            return {
                mode: 'commit-branch',
                targetOwner: 'contrib',
                targetRepo: 'r',
                branch: 'fix-kerning',
                baseBranch: 'main',
                openPullRequest: false
            };
        });

        const plugin = new GitHubPlugin({
            prompts: { signIn: jest.fn(), chooseSavePlan }
        });
        await plugin
            .getAdapter()
            .writeFile(`/o/r@${prRef}/Font.glyphs`, 'updated');
        await plugin.afterSave(SUMMARY);

        expect(
            calls.some(
                (c) => c.url === `${FORK_API}/git/refs/heads/fix-kerning`
            )
        ).toBe(true);
    });
});
