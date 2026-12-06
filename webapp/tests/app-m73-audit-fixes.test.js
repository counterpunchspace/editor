/**
 * @jest-environment jsdom
 */
/**
 * Cycle 73 General App audit regression tests (AP-1 through AP-4).
 */

if (typeof globalThis.structuredClone === 'undefined') {
    globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}

require('fake-indexeddb/auto');
const { clear } = require('idb-keyval');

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

async function flushMicrotasks(turns = 6) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 73 General App audit fixes', () => {
    beforeEach(async () => {
        await clear();
        document.body.innerHTML = '';
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
        document.body.innerHTML = '';
        delete global.fetch;
    });

    describe('AP-1: managed-features protects imported manual and foreign-generator prefixes/classes', () => {
        test('applyGeneratorBlocks does not delete or overwrite an imported manual prefix (automatic: undefined)', () => {
            const {
                applyGeneratorBlocks
            } = require('../js/skills/managed-features');

            const features = {
                prefixes: {
                    languagesystems: {
                        code: 'languagesystem DFLT dflt;\nlanguagesystem latn dflt;'
                    }
                },
                features: []
            };

            const afterEmpty = applyGeneratorBlocks(
                features,
                'space.counterpunch.arabic',
                '1.0.0',
                'feature:arabic',
                [
                    {
                        block: 'languagesystems',
                        tag: 'languagesystems',
                        placement: 'prefix',
                        code: ''
                    }
                ]
            );
            expect(afterEmpty).toBeNull();
            expect(features.prefixes.languagesystems.code).toBe(
                'languagesystem DFLT dflt;\nlanguagesystem latn dflt;'
            );

            const afterNonEmpty = applyGeneratorBlocks(
                features,
                'space.counterpunch.arabic',
                '1.0.0',
                'feature:arabic',
                [
                    {
                        block: 'languagesystems',
                        tag: 'languagesystems',
                        placement: 'prefix',
                        code: 'languagesystem arab dflt;'
                    }
                ]
            );
            expect(afterNonEmpty).toBeNull();
            expect(features.prefixes.languagesystems.code).toBe(
                'languagesystem DFLT dflt;\nlanguagesystem latn dflt;'
            );
        });

        test('applyGeneratorBlocks does not delete or overwrite a prefix owned by another generator', () => {
            const {
                applyGeneratorBlocks,
                GENERATOR_KEY
            } = require('../js/skills/managed-features');

            const features = {
                prefixes: {
                    languagesystems: {
                        code: 'languagesystem latn dflt;',
                        automatic: true,
                        format_specific: {
                            [GENERATOR_KEY]: {
                                generator: 'space.counterpunch.latin',
                                version: '1.0.0',
                                block: 'languagesystems',
                                capability: 'feature:latin'
                            }
                        }
                    }
                },
                features: []
            };

            const afterEmpty = applyGeneratorBlocks(
                features,
                'space.counterpunch.arabic',
                '1.0.0',
                'feature:arabic',
                [
                    {
                        block: 'languagesystems',
                        tag: 'languagesystems',
                        placement: 'prefix',
                        code: ''
                    }
                ]
            );
            expect(afterEmpty).toBeNull();

            const afterOverwrite = applyGeneratorBlocks(
                features,
                'space.counterpunch.arabic',
                '1.0.0',
                'feature:arabic',
                [
                    {
                        block: 'languagesystems',
                        tag: 'languagesystems',
                        placement: 'prefix',
                        code: 'languagesystem arab dflt;'
                    }
                ]
            );
            expect(afterOverwrite).toBeNull();
        });

        test('applyGeneratorClasses does not overwrite an imported manual class or foreign-generator class', () => {
            const {
                applyGeneratorClasses,
                GENERATOR_KEY
            } = require('../js/skills/managed-features');

            const features = {
                classes: {
                    Uppercase: { code: 'A B C' },
                    Marks: {
                        code: 'acutecomb',
                        automatic: true,
                        format_specific: {
                            [GENERATOR_KEY]: {
                                generator: 'space.counterpunch.latin',
                                version: '1.0.0',
                                block: 'marks',
                                capability: 'feature:latin'
                            }
                        }
                    }
                },
                features: []
            };

            const result = applyGeneratorClasses(
                features,
                'space.counterpunch.arabic',
                '1.0.0',
                'feature:arabic',
                [
                    { name: 'Uppercase', code: 'A B', block: 'upper' },
                    { name: 'Marks', code: 'fatha-ar', block: 'marks' }
                ]
            );
            expect(result).toBeNull();
            expect(features.classes.Uppercase.code).toBe('A B C');
            expect(features.classes.Marks.code).toBe('acutecomb');
        });
    });

    describe('AP-2: Fontra selection clipboard preserves drawingWidth as xAdvance', () => {
        test('writeClipboardDocumentToDataTransfer forwards drawingWidth into Fontra xAdvance', () => {
            const {
                FONTRA_CLIPBOARD_MIME,
                buildSelectionClipboardDocument,
                writeClipboardDocumentToDataTransfer
            } = require('../js/clipboard');

            const selection = buildSelectionClipboardDocument({
                glyphName: 'a',
                paths: [
                    {
                        closed: true,
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Line' },
                            { x: 100, y: 0, nodetype: 'Line' },
                            { x: 100, y: 500, nodetype: 'Line' }
                        ]
                    }
                ],
                components: [],
                anchors: [],
                guides: []
            });

            const stored = new Map();
            const clipboardData = {
                setData: (type, data) => stored.set(type, data)
            };

            writeClipboardDocumentToDataTransfer(
                clipboardData,
                selection,
                selection.paths,
                {
                    layerId: 'L1',
                    drawingWidth: 612,
                    codePoints: [97]
                }
            );

            const fontraRaw = stored.get(FONTRA_CLIPBOARD_MIME);
            expect(fontraRaw).toBeTruthy();
            const parsed = JSON.parse(fontraRaw);
            expect(parsed.type).toBe('fontra-layer-glyphs');
            expect(parsed.data.layerGlyphs[0].glyph.xAdvance).toBe(612);
        });
    });

    describe('AP-3: showGitHubRepositories guards stale loadFonts and loadRefs races', () => {
        test('out-of-order branch switch does not overwrite newer branch fonts with stale branch fonts', async () => {
            const {
                showGitHubRepositories
            } = require('../js/github/github-dialogs');

            const branchATree = createDeferred();
            const branchBTree = createDeferred();

            global.fetch = jest.fn(async (url) => {
                const text = String(url);
                if (text.includes('/branches?')) {
                    return jsonResponse([
                        { name: 'main', commit: { sha: '111' } },
                        { name: 'feature', commit: { sha: '222' } }
                    ]);
                }
                if (text.includes('/pulls?')) {
                    return jsonResponse([]);
                }
                if (text.includes('/tags?')) {
                    return jsonResponse([]);
                }
                if (text.includes('/git/trees/main')) {
                    return branchATree.promise;
                }
                if (text.includes('/git/trees/feature')) {
                    return branchBTree.promise;
                }
                throw new Error(`Unexpected fetch: ${text}`);
            });

            showGitHubRepositories({
                credential: null,
                repositories: [
                    {
                        owner: 'acme',
                        repo: 'fonts',
                        baseBranch: 'main',
                        workingBranch: null,
                        pullRequest: null
                    }
                ],
                openFont: jest.fn(),
                hasOpenFont: () => false,
                onChange: jest.fn()
            });

            await flushMicrotasks();

            const select = document.querySelector('[data-ref-select="0"]');
            expect(select).toBeTruthy();
            select.value = 'branch:feature';
            select.dispatchEvent(new Event('change', { bubbles: true }));

            // Newer branch ("feature") resolves first.
            branchBTree.resolve(
                jsonResponse({
                    sha: 'tree-b',
                    truncated: false,
                    tree: [
                        {
                            path: 'sources/FeatureFont.glyphs',
                            type: 'blob',
                            sha: 'b1',
                            size: 10
                        }
                    ]
                })
            );
            await flushMicrotasks();

            // Stale branch ("main") resolves second and must be ignored.
            branchATree.resolve(
                jsonResponse({
                    sha: 'tree-a',
                    truncated: false,
                    tree: [
                        {
                            path: 'sources/MainFont.glyphs',
                            type: 'blob',
                            sha: 'a1',
                            size: 10
                        }
                    ]
                })
            );
            await flushMicrotasks();

            const list = document.querySelector('[data-fonts="0"]');
            expect(list.textContent).toContain('FeatureFont.glyphs');
            expect(list.textContent).not.toContain('MainFont.glyphs');
        });

        test('removing repo 0 while loadRefs(repo0) is in flight does not overwrite repo 1 ref selector', async () => {
            const {
                showGitHubRepositories
            } = require('../js/github/github-dialogs');

            const repo0Branches = createDeferred();

            global.fetch = jest.fn(async (url) => {
                const text = String(url);
                if (text.includes('/repos/acme/first/branches')) {
                    return repo0Branches.promise;
                }
                if (text.includes('/repos/acme/second/branches')) {
                    return jsonResponse([
                        { name: 'second-only-branch', commit: { sha: '222' } }
                    ]);
                }
                if (text.includes('/pulls?') || text.includes('/tags?')) {
                    return jsonResponse([]);
                }
                if (text.includes('/git/trees/')) {
                    return jsonResponse({
                        sha: 'tree',
                        truncated: false,
                        tree: []
                    });
                }
                throw new Error(`Unexpected fetch: ${text}`);
            });

            showGitHubRepositories({
                credential: null,
                repositories: [
                    {
                        owner: 'acme',
                        repo: 'first',
                        baseBranch: 'main',
                        workingBranch: null,
                        pullRequest: null
                    },
                    {
                        owner: 'acme',
                        repo: 'second',
                        baseBranch: 'main',
                        workingBranch: null,
                        pullRequest: null
                    }
                ],
                openFont: jest.fn(),
                hasOpenFont: () => false,
                onChange: jest.fn()
            });

            await flushMicrotasks();

            // Remove repo 0 while its branch list is still pending; repo 1 shifts to index 0.
            const removeBtn = document.querySelector('[data-remove="0"]');
            expect(removeBtn).toBeTruthy();
            removeBtn.click();
            for (let i = 0; i < 20; i += 1) {
                if (
                    document.querySelectorAll('[data-repository]').length === 1
                ) {
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            expect(document.querySelectorAll('[data-repository]')).toHaveLength(
                1
            );

            // Now repo 0's stale branches resolve.
            repo0Branches.resolve(
                jsonResponse([
                    { name: 'first-stale-branch', commit: { sha: '111' } }
                ])
            );
            await flushMicrotasks();

            const remainingSelect = document.querySelector(
                '[data-ref-select="0"]'
            );
            expect(remainingSelect).toBeTruthy();
            expect(remainingSelect.textContent).toContain('second-only-branch');
            expect(remainingSelect.textContent).not.toContain(
                'first-stale-branch'
            );
        });
    });

    describe('AP-4: showSignInDialog handles API throws and Change email mid-request', () => {
        test('rejecting api.requestCode on Resend re-enables resendButton and shows error without unhandled rejection', async () => {
            const { showSignInDialog } = require('../js/sign-in-dialog');

            let callCount = 0;
            const dialogPromise = showSignInDialog({
                api: {
                    requestCode: jest.fn(async () => {
                        callCount += 1;
                        if (callCount === 1) {
                            return {
                                ok: true,
                                resendAfterSeconds: 0,
                                devCode: null
                            };
                        }
                        throw new Error('Network offline');
                    }),
                    verifyCode: jest.fn(async () => ({ ok: true }))
                },
                initialEmail: 'alice@example.com'
            });

            // Submit email to reach code step.
            document
                .querySelector('[data-step="email"]')
                .dispatchEvent(
                    new Event('submit', { bubbles: true, cancelable: true })
                );
            await flushMicrotasks();

            const resendButton = document.querySelector('[data-role="resend"]');
            expect(resendButton.disabled).toBe(false);

            // Trigger Resend, which rejects.
            resendButton.click();
            await flushMicrotasks();

            expect(resendButton.disabled).toBe(false);
            const message = document.querySelector('[data-role="message"]');
            expect(message.hidden).toBe(false);
            expect(message.textContent).toContain('Network offline');

            document.querySelector('[data-role="close"]').click();
            await expect(dialogPromise).resolves.toBe(false);
        });

        test('clicking Change email while Resend is in flight stays on email form when stale request resolves', async () => {
            const { showSignInDialog } = require('../js/sign-in-dialog');

            const resendDeferred = createDeferred();
            let callCount = 0;
            const dialogPromise = showSignInDialog({
                api: {
                    requestCode: jest.fn(() => {
                        callCount += 1;
                        if (callCount === 1) {
                            return Promise.resolve({
                                ok: true,
                                resendAfterSeconds: 0,
                                devCode: null
                            });
                        }
                        return resendDeferred.promise;
                    }),
                    verifyCode: jest.fn(async () => ({ ok: true }))
                },
                initialEmail: 'old@example.com'
            });

            document
                .querySelector('[data-step="email"]')
                .dispatchEvent(
                    new Event('submit', { bubbles: true, cancelable: true })
                );
            await flushMicrotasks();

            // Click Resend, then immediately click Change email before Resend resolves.
            document.querySelector('[data-role="resend"]').click();
            document.querySelector('[data-role="change-email"]').click();

            const emailForm = document.querySelector('[data-step="email"]');
            const codeForm = document.querySelector('[data-step="code"]');
            expect(emailForm.hidden).toBe(false);
            expect(codeForm.hidden).toBe(true);

            // Stale Resend resolves: user must remain on the email form.
            resendDeferred.resolve({
                ok: true,
                resendAfterSeconds: 30,
                devCode: null
            });
            await flushMicrotasks();

            expect(emailForm.hidden).toBe(false);
            expect(codeForm.hidden).toBe(true);

            document.querySelector('[data-role="close"]').click();
            await expect(dialogPromise).resolves.toBe(false);
        });

        test('rejecting api.verifyCode shows error message and re-enables form without unhandled rejection', async () => {
            const { showSignInDialog } = require('../js/sign-in-dialog');

            const dialogPromise = showSignInDialog({
                api: {
                    requestCode: jest.fn(async () => ({
                        ok: true,
                        resendAfterSeconds: 0,
                        devCode: null
                    })),
                    verifyCode: jest.fn(async () => {
                        throw new Error('Verify timed out');
                    })
                },
                initialEmail: 'alice@example.com'
            });

            document
                .querySelector('[data-step="email"]')
                .dispatchEvent(
                    new Event('submit', { bubbles: true, cancelable: true })
                );
            await flushMicrotasks();

            const codeInput = document.querySelector('#sign-in-code');
            codeInput.value = '123456';
            codeInput.dispatchEvent(new Event('input', { bubbles: true }));
            await flushMicrotasks();

            const message = document.querySelector('[data-role="message"]');
            expect(message.hidden).toBe(false);
            expect(message.textContent).toContain('Verify timed out');
            expect(codeInput.readOnly).toBe(false);
            expect(
                document.querySelector('[data-role="verify"]').disabled
            ).toBe(false);

            document.querySelector('[data-role="close"]').click();
            await expect(dialogPromise).resolves.toBe(false);
        });
    });
});
