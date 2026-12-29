// End-to-end in-browser test for the GitHub plugin open/edit/save flow.
// Uses page.route() to stub api.github.com and raw.githubusercontent.com so
// it exercises the real editor, SaveButton, FolderSourceState, and modals
// with zero live GitHub credentials.

import { test, expect } from './fixtures';
import { MINIMAL_UFO_FILES } from './helpers/github-ufo-fixture';

const OWNER = 'testorg';
const REPO = 'fontrepo';
const UFO_PREFIX = 'sources/TestFont.ufo';

test.describe('GitHub plugin in-browser open and save flow', () => {
    test('opens a UFO anonymously via https://github.com/…, signs in on save, commits inline to a new branch + Draft PR, and auto-commits on second save', async ({
        page
    }) => {
        const apiRequests: Array<{
            method: string;
            url: string;
            body: Record<string, unknown> | null;
        }> = [];
        const rawRequests: string[] = [];
        let commitCount = 0;

        await page.route(
            'https://raw.githubusercontent.com/**',
            async (route) => {
                const url = route.request().url();
                rawRequests.push(url);
                const marker = `/${UFO_PREFIX}/`;
                const idx = url.indexOf(marker);
                const inner = idx === -1 ? '' : url.slice(idx + marker.length);
                const content = MINIMAL_UFO_FILES[inner];
                if (content === undefined) {
                    await route.fulfill({ status: 404, body: 'Not found' });
                    return;
                }
                await route.fulfill({
                    status: 200,
                    headers: {
                        'access-control-allow-origin': '*',
                        'content-type': 'text/plain; charset=utf-8'
                    },
                    body: content
                });
            }
        );

        await page.route('https://api.github.com/**', async (route) => {
            const req = route.request();
            const method = req.method();
            const url = req.url();
            const body = req.postData()
                ? (JSON.parse(req.postData()!) as Record<string, unknown>)
                : null;
            apiRequests.push({ method, url, body });

            const fulfillJson = (data: unknown, status = 200) =>
                route.fulfill({
                    status,
                    headers: {
                        'access-control-allow-origin': '*',
                        'content-type': 'application/json',
                        'x-ratelimit-limit': '5000',
                        'x-ratelimit-remaining': '4999',
                        'x-ratelimit-reset': '1900000000'
                    },
                    body: JSON.stringify(data)
                });

            if (method === 'GET' && url === 'https://api.github.com/user') {
                await fulfillJson({ login: 'tester', avatar_url: '' });
                return;
            }
            if (
                method === 'GET' &&
                url === `https://api.github.com/repos/${OWNER}/${REPO}`
            ) {
                await fulfillJson({
                    full_name: `${OWNER}/${REPO}`,
                    default_branch: 'main',
                    private: false,
                    permissions: { push: true }
                });
                return;
            }
            if (
                method === 'GET' &&
                url.startsWith(
                    `https://api.github.com/repos/${OWNER}/${REPO}/branches`
                )
            ) {
                await fulfillJson([
                    {
                        name: 'main',
                        commit: { sha: 'head-main' },
                        protected: false
                    }
                ]);
                return;
            }
            if (
                method === 'GET' &&
                url.startsWith(
                    `https://api.github.com/repos/${OWNER}/${REPO}/git/trees/`
                )
            ) {
                const tree = Object.entries(MINIMAL_UFO_FILES).map(
                    ([rel, text], idx) => ({
                        path: `${UFO_PREFIX}/${rel}`,
                        type: 'blob',
                        sha: `sha-${idx}`,
                        size: text.length
                    })
                );
                await fulfillJson({ sha: 'tree-main', truncated: false, tree });
                return;
            }
            if (
                method === 'GET' &&
                url.includes(`/repos/${OWNER}/${REPO}/git/ref/heads/`)
            ) {
                await fulfillJson({ object: { sha: `head-${commitCount}` } });
                return;
            }
            if (
                method === 'POST' &&
                url === `https://api.github.com/repos/${OWNER}/${REPO}/git/refs`
            ) {
                await fulfillJson({ ref: body?.ref });
                return;
            }
            if (
                method === 'GET' &&
                url.includes(`/repos/${OWNER}/${REPO}/git/commits/`)
            ) {
                await fulfillJson({ tree: { sha: `tree-${commitCount}` } });
                return;
            }
            if (
                method === 'POST' &&
                url ===
                    `https://api.github.com/repos/${OWNER}/${REPO}/git/trees`
            ) {
                await fulfillJson({ sha: `new-tree-${commitCount + 1}` });
                return;
            }
            if (
                method === 'POST' &&
                url ===
                    `https://api.github.com/repos/${OWNER}/${REPO}/git/commits`
            ) {
                commitCount += 1;
                await fulfillJson({ sha: `commit-${commitCount}` });
                return;
            }
            if (
                method === 'PATCH' &&
                url.includes(`/repos/${OWNER}/${REPO}/git/refs/heads/`)
            ) {
                await fulfillJson({});
                return;
            }
            if (
                method === 'GET' &&
                url.startsWith(
                    `https://api.github.com/repos/${OWNER}/${REPO}/pulls`
                )
            ) {
                await fulfillJson([]);
                return;
            }
            if (
                method === 'POST' &&
                url === `https://api.github.com/repos/${OWNER}/${REPO}/pulls`
            ) {
                await fulfillJson({
                    number: 17,
                    html_url: `https://github.com/${OWNER}/${REPO}/pull/17`
                });
                return;
            }
            await fulfillJson({ message: `Unhandled ${method} ${url}` }, 404);
        });

        // Prevent window.open from popping a real tab when PR is created.
        await page.addInitScript(() => {
            window.open = () => null;
        });

        const githubUrl = `https://github.com/${OWNER}/${REPO}/tree/main/${UFO_PREFIX}`;
        await page.goto(
            `/?test=true&examples=core&file=${encodeURIComponent(githubUrl)}`
        );

        // Wait for the UFO to open completely via raw.githubusercontent.com.
        await page.waitForFunction(
            () => {
                const font = (window as any).fontManager?.currentFont;
                return (
                    font &&
                    font.sourcePlugin?.getId?.() === 'github' &&
                    font.name === 'TestFont'
                );
            },
            undefined,
            { timeout: 60000 }
        );

        expect(rawRequests.length).toBeGreaterThanOrEqual(
            Object.keys(MINIMAL_UFO_FILES).length
        );
        expect(
            apiRequests.filter((r) => r.url.includes('/contents/'))
        ).toHaveLength(0);

        // Address bar normalized to canonical two-slash github:// URI.
        const currentHref = decodeURIComponent(page.url());
        expect(currentHref).toContain(
            `file=github://${OWNER}/${REPO}@branch:main/${UFO_PREFIX}`
        );

        // Edit glyph A's width and record it through the normal change pipeline.
        await page.evaluate(() => {
            const fm = (window as any).fontManager;
            const model = (window as any).currentFontModel;
            const glyph = model.findGlyph('A');
            const drawing = glyph.drawings[0];
            drawing.width = 650;
            fm.currentFont.documentState.changes.recordEntries([
                { path: 'glyphs:A:layers:0:width' }
            ]);
            fm.currentFont.documentState.noteChange();
            fm.updateDirtyIndicator();
            (window as any).saveButton?.updateButtonState?.();
        });

        // 1. Trigger save while signed out, then cancel sign-in -> edits stay unsaved.
        await page.evaluate(() => {
            void (window as any).saveButton?.handleSave?.();
        });
        await page
            .locator('.github-setup-dialog .dialog-button[data-close]')
            .click();
        await page.waitForFunction(
            () => !document.querySelector('.github-setup-dialog')
        );
        const stillDirty = await page.evaluate(
            () =>
                (window as any).fontManager?.currentFont?.documentState
                    .isUnsaved
        );
        expect(stillDirty).toBe(true);

        // 2. Trigger save again -> sign in with token -> choose new branch + Draft PR.
        await page.evaluate(() => {
            void (window as any).saveButton?.handleSave?.();
        });
        await page.locator('.github-setup-dialog [data-token]').click();
        await page.locator('input[data-token]').fill('ghp_test_token');
        await page.locator('.github-setup-dialog [data-submit]').last().click();

        // Save target dialog appears -> pick new branch + Draft PR.
        const newBranchRadio = page.locator(
            'input[name="gh-save-mode"][value="new-branch"]'
        );
        await expect(newBranchRadio).toBeVisible();
        await newBranchRadio.check();
        await page.locator('input[data-branch-name]').fill('fix-a-width');
        await page.locator('input[data-draft-pr]').check();
        await page.locator('.github-setup-dialog [data-submit]').click();

        // Wait for save to complete and dirty flag to clear.
        await page.waitForFunction(
            () =>
                (window as any).fontManager?.currentFont?.documentState
                    .isUnsaved === false,
            undefined,
            { timeout: 30000 }
        );

        // Close the "Pull request opened" fallback dialog if shown.
        const closePrNotice = page.locator(
            '.info-popup button.dialog-button[data-close]'
        );
        if (await closePrNotice.isVisible()) {
            await closePrNotice.click();
        }

        // Assert inline tree commit (0 createBlob calls, only A_.glif written) and Draft PR.
        expect(
            apiRequests.filter((r) => r.url.includes('/git/blobs'))
        ).toHaveLength(0);
        const treeCalls = apiRequests.filter(
            (r) => r.method === 'POST' && r.url.endsWith('/git/trees')
        );
        expect(treeCalls).toHaveLength(1);
        const treeEntries = treeCalls[0].body?.tree as Array<{
            path: string;
            content?: string;
        }>;
        const entryPaths = treeEntries.map((e) => e.path);
        expect(entryPaths).toContain(`${UFO_PREFIX}/glyphs/A_.glif`);
        expect(entryPaths).not.toContain(`${UFO_PREFIX}/glyphs/B_.glif`);
        const aEntry = treeEntries.find(
            (e) => e.path === `${UFO_PREFIX}/glyphs/A_.glif`
        );
        expect(aEntry?.content).toContain('width="650"');

        const prCalls = apiRequests.filter(
            (r) => r.method === 'POST' && r.url.endsWith('/pulls')
        );
        expect(prCalls).toHaveLength(1);
        expect(prCalls[0].body).toMatchObject({
            head: 'fix-a-width',
            base: 'main',
            draft: true
        });

        // 3. Second edit + save commits immediately to fix-a-width without any dialog.
        await page.evaluate(() => {
            const fm = (window as any).fontManager;
            const model = (window as any).currentFontModel;
            const glyph = model.findGlyph('A');
            glyph.drawings[0].width = 680;
            fm.currentFont.documentState.changes.recordEntries([
                { path: 'glyphs:A:layers:0:width' }
            ]);
            fm.currentFont.documentState.noteChange();
            fm.updateDirtyIndicator();
            (window as any).saveButton?.updateButtonState?.();
            void (window as any).saveButton?.handleSave?.();
        });

        await page.waitForFunction(
            () =>
                (window as any).fontManager?.currentFont?.documentState
                    .isUnsaved === false,
            undefined,
            { timeout: 30000 }
        );

        const allTreeCalls = apiRequests.filter(
            (r) => r.method === 'POST' && r.url.endsWith('/git/trees')
        );
        expect(allTreeCalls).toHaveLength(2);
        const secondEntries = allTreeCalls[1].body?.tree as Array<{
            path: string;
            content?: string;
        }>;
        expect(secondEntries[0].content).toContain('width="680"');
    });
});
