// Nightly live smoke test against a dedicated throwaway GitHub sandbox repo.
//
// Proves real-world behavior that mocked fetch cannot catch:
// 1. Anonymous opening of a .ufo from raw.githubusercontent.com under real COEP
// 2. Inline token sign-in on save + inline POST /git/trees commit + Draft PR
// 3. Immediate second commit on Cmd/Ctrl+S + fresh SHA-pinned raw read-back
// 4. Full cleanup (closes Draft PR and deletes temporary branches)
//
// Required env vars:
//   FILEPLUGIN_GITHUB_SANDBOX_TOKEN  Fine-grained PAT scoped ONLY to the sandbox repo
//                                    with Contents (Read & write) and Pull requests (Read & write)
//   FILEPLUGIN_GITHUB_SANDBOX_REPO   "owner/repo" (default: counterpunchspace/github-plugin-sandbox)

import { test, expect } from './fixtures';
import { MINIMAL_UFO_FILES } from './helpers/github-ufo-fixture';

const API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';

async function ghApi(
    token: string,
    method: string,
    path: string,
    body?: unknown
): Promise<any> {
    const res = await fetch(`${API_BASE}${path}`, {
        method,
        headers: {
            'Accept': 'application/vnd.github+json',
            'Authorization': `Bearer ${token}`,
            'X-GitHub-Api-Version': API_VERSION,
            ...(body === undefined
                ? {}
                : { 'Content-Type': 'application/json' })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
            `GitHub ${method} ${path} failed (${res.status}): ${text}`
        );
    }
    return res.status === 204 ? null : res.json();
}

test.describe('GitHub plugin live sandbox smoke', () => {
    test('anonymous open via raw.githubusercontent.com, inline commit + Draft PR, second commit, and cleanup', async ({
        page
    }) => {
        const token = (
            process.env.FILEPLUGIN_GITHUB_SANDBOX_TOKEN || ''
        ).trim();
        const repoFull = (
            process.env.FILEPLUGIN_GITHUB_SANDBOX_REPO ||
            'counterpunchspace/github-plugin-sandbox'
        ).trim();
        test.skip(
            !token,
            'FILEPLUGIN_GITHUB_SANDBOX_TOKEN is not set (nightly live smoke test)'
        );

        const [owner, repo] = repoFull.split('/');
        expect(owner && repo).toBeTruthy();

        const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const baseBranch = `e2e-base-${stamp}`;
        const prBranch = `e2e-pr-${stamp}`;
        let createdPrNumber: number | null = null;
        let createdBaseBranch = false;
        let createdPrBranch = false;

        try {
            // 1. Seed a temporary base branch with a minimal UFO 3 font.
            const repoInfo = await ghApi(
                token,
                'GET',
                `/repos/${owner}/${repo}`
            );
            const defaultBranch: string = repoInfo.default_branch;
            const defaultRef = await ghApi(
                token,
                'GET',
                `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`
            );
            const defaultSha: string = defaultRef.object.sha;
            const defaultCommit = await ghApi(
                token,
                'GET',
                `/repos/${owner}/${repo}/git/commits/${defaultSha}`
            );

            await ghApi(token, 'POST', `/repos/${owner}/${repo}/git/refs`, {
                ref: `refs/heads/${baseBranch}`,
                sha: defaultSha
            });
            createdBaseBranch = true;

            const seedTree = await ghApi(
                token,
                'POST',
                `/repos/${owner}/${repo}/git/trees`,
                {
                    base_tree: defaultCommit.tree.sha,
                    tree: Object.entries(MINIMAL_UFO_FILES).map(
                        ([rel, content]) => ({
                            path: `TestFont.ufo/${rel}`,
                            mode: '100644',
                            type: 'blob',
                            content
                        })
                    )
                }
            );
            const seedCommit = await ghApi(
                token,
                'POST',
                `/repos/${owner}/${repo}/git/commits`,
                {
                    message: `Seed TestFont.ufo (${stamp})`,
                    tree: seedTree.sha,
                    parents: [defaultSha]
                }
            );
            await ghApi(
                token,
                'PATCH',
                `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(baseBranch)}`,
                { sha: seedCommit.sha, force: false }
            );

            // Log browser errors for easy CI diagnosis if anything fails.
            page.on('console', (msg) => {
                if (msg.type() === 'error' || msg.type() === 'warning') {
                    console.log(`[browser ${msg.type()}] ${msg.text()}`);
                }
            });
            page.on('pageerror', (err) => {
                console.log(`[browser pageerror] ${err.message}`);
            });

            // Prevent real popup tab when Draft PR opens.
            await page.addInitScript(() => {
                window.open = () => null;
            });

            // 2. Open the UFO anonymously via direct https://github.com/… URL.
            const githubUrl = `https://github.com/${owner}/${repo}/tree/${baseBranch}/TestFont.ufo`;
            const editorOrigin = (process.env.EDITOR_URL || '').replace(
                /\/+$/,
                ''
            );
            await page.goto(
                `${editorOrigin}/?test=true&examples=core&file=${encodeURIComponent(githubUrl)}`
            );

            const waitForFontOpen = () =>
                page.waitForFunction(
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

            // On shared CI runner IPs, anonymous api.github.com calls may hit
            // GitHub's 60 req/hr limit; if the rate-limit dialog appears, sign
            // in right there and verify the automatic retry opens the font.
            let signedInDuringOpen = false;
            const rateLimitTokenBtn = page.locator(
                '.github-setup-dialog [data-token]'
            );
            const openOutcome = await Promise.race([
                waitForFontOpen().then(() => 'opened' as const),
                rateLimitTokenBtn
                    .waitFor({ state: 'visible', timeout: 60000 })
                    .then(() => 'rate-limited' as const)
            ]);
            if (openOutcome === 'rate-limited') {
                console.log(
                    '[live-smoke] Shared runner hit anonymous rate limit; signing in via rate-limit dialog and verifying retry.'
                );
                await rateLimitTokenBtn.click();
                await page.locator('input[data-token]').fill(token);
                await page
                    .locator('.github-setup-dialog [data-submit]')
                    .last()
                    .click();
                signedInDuringOpen = true;
                await waitForFontOpen();
            }

            // 3. Edit glyph A -> Save -> inline token sign-in (if not already signed in) -> new branch + Draft PR.
            await page.evaluate(() => {
                const fm = (window as any).fontManager;
                const model = (window as any).currentFontModel;
                const glyph = model.findGlyph('A');
                glyph.drawings[0].width = 666;
                fm.currentFont.documentState.changes.recordEntries([
                    { path: 'glyphs:A:layers:0:width' }
                ]);
                fm.currentFont.documentState.noteChange();
                fm.updateDirtyIndicator();
                (window as any).saveButton?.updateButtonState?.();
                void (window as any).saveButton?.handleSave?.();
            });

            if (!signedInDuringOpen) {
                await page.locator('.github-setup-dialog [data-token]').click();
                await page.locator('input[data-token]').fill(token);
                await page
                    .locator('.github-setup-dialog [data-submit]')
                    .last()
                    .click();
            }

            const newBranchRadio = page.locator(
                'input[name="gh-save-mode"][value="new-branch"]'
            );
            await expect(newBranchRadio).toBeVisible({ timeout: 30000 });
            await newBranchRadio.check();
            await page.locator('input[data-branch-name]').fill(prBranch);
            await page.locator('input[data-draft-pr]').check();
            await page.locator('.github-setup-dialog [data-submit]').click();
            createdPrBranch = true;

            await page.waitForFunction(
                () =>
                    (window as any).fontManager?.currentFont?.documentState
                        .isUnsaved === false,
                undefined,
                { timeout: 60000 }
            );

            const closePrNotice = page.locator(
                '.info-popup button.dialog-button[data-close]'
            );
            if (await closePrNotice.isVisible()) {
                await closePrNotice.click();
            }

            // 4. Second edit -> immediate second commit on prBranch without dialog.
            await page.evaluate(() => {
                const fm = (window as any).fontManager;
                const model = (window as any).currentFontModel;
                const glyph = model.findGlyph('A');
                glyph.drawings[0].width = 699;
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
                { timeout: 60000 }
            );

            // 5. Verify the Draft PR and fresh raw.githubusercontent.com read-back.
            const pulls = await ghApi(
                token,
                'GET',
                `/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${prBranch}`)}`
            );
            expect(pulls.length).toBe(1);
            createdPrNumber = pulls[0].number;
            expect(pulls[0].draft).toBe(true);
            expect(pulls[0].base.ref).toBe(baseBranch);

            // Read the branch ref directly (strongly consistent right after
            // PATCH /git/refs; GitHub's PR summary head.sha lags briefly).
            const prBranchRef = await ghApi(
                token,
                'GET',
                `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(prBranch)}`
            );
            const headSha: string = prBranchRef.object.sha;
            const rawRes = await fetch(
                `https://raw.githubusercontent.com/${owner}/${repo}/${headSha}/TestFont.ufo/glyphs/A_.glif`
            );
            expect(rawRes.ok).toBe(true);
            const glifText = await rawRes.text();
            expect(glifText).toContain('width="699"');
        } finally {
            // 6. Always clean up: close PR and delete both temporary branches.
            if (createdPrNumber !== null) {
                await ghApi(
                    token,
                    'PATCH',
                    `/repos/${owner}/${repo}/pulls/${createdPrNumber}`,
                    { state: 'closed' }
                ).catch(() => {});
            }
            if (createdPrBranch) {
                await ghApi(
                    token,
                    'DELETE',
                    `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(prBranch)}`
                ).catch(() => {});
            }
            if (createdBaseBranch) {
                await ghApi(
                    token,
                    'DELETE',
                    `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(baseBranch)}`
                ).catch(() => {});
            }
        }
    });
});
