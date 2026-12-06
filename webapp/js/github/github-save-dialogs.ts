// Inline dialogs for GitHub authentication on save, save-target selection
// (direct branch commit, PR update, new branch + regular/draft PR, Fork & PR),
// and actionable rate-limit alerts.

import { escapeHtml, icon, openDialog } from '../font-windows/dialogs';
import type {
    GitHubBranchInfo,
    GitHubPullRequestSummary,
    GitHubRateLimitError
} from './github-client';
import {
    announceGitHubSignIn,
    loadGitHubCredential,
    onGitHubSignIn,
    repositoryLabel,
    saveGitHubCredential,
    type GitHubCredential,
    type GitHubRef,
    type GitHubRepositorySpec
} from './github-session';
import { showGitHubTokenSignIn, startGitHubSignIn } from './github-dialogs';

export type GitHubSaveMode = 'commit-branch' | 'new-branch' | 'fork-pr';

export type GitHubSavePlan = {
    mode: GitHubSaveMode;
    targetOwner: string;
    targetRepo: string;
    /** Target branch (or empty string to auto-pick `counterpunch-N`). */
    branch: string;
    /** Base branch for new branches / PRs. */
    baseBranch: string;
    /** Commit SHA to branch from (for tag/commit/PR refs). */
    fromSha?: string;
    openPullRequest: boolean;
    draft?: boolean;
    prTitle?: string;
    prBody?: string;
    pullRequest?: { number: number; url: string } | null;
};

export type SavePlanPromptContext = {
    spec: GitHubRepositorySpec;
    login: string;
    ref: GitHubRef | null;
    defaultBranch: string;
    currentBranch: string | null;
    canPush: boolean;
    /** True when opened from an open PR whose head branch the user can push to. */
    canPushPrHead: boolean;
    pullRequest: GitHubPullRequestSummary | null;
    branches: GitHubBranchInfo[];
    defaultCommitMessage: string;
    /** True if the previous attempt hit a non-fast-forward conflict. */
    conflictBranch?: string | null;
};

/**
 * Prompt the user to sign in to GitHub inline (OAuth popup or access token).
 * Resolves with the new credential, or null if the user cancels.
 */
export function promptGitHubSignIn(
    options: { reason?: string } = {}
): Promise<GitHubCredential | null> {
    return new Promise((resolve) => {
        let resolved = false;
        let unsubscribe = () => {};
        const finish = (credential: GitHubCredential | null) => {
            if (resolved) return;
            resolved = true;
            unsubscribe();
            resolve(credential);
        };

        const dialog = openDialog({
            title: 'Sign in to GitHub',
            className: 'github-setup-dialog',
            onClose: () => finish(null)
        });
        dialog.body.innerHTML = `
            <p>${escapeHtml(options.reason ?? 'Sign in to GitHub to save your edits. Your unsaved changes stay in this window.')}</p>
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button" data-close>Cancel</button>
                <button type="button" class="dialog-button" data-token>Use an access token</button>
                <button type="button" class="dialog-button dialog-button-primary" data-oauth>${icon('login')}Connect GitHub</button>
            </div>`;

        unsubscribe = onGitHubSignIn(() => {
            void loadGitHubCredential().then((credential) => {
                if (credential) {
                    finish(credential);
                    dialog.close();
                }
            });
        });

        dialog.body
            .querySelector('[data-oauth]')
            ?.addEventListener('click', () => {
                startGitHubSignIn();
            });

        dialog.body
            .querySelector('[data-token]')
            ?.addEventListener('click', async () => {
                const credential = await showGitHubTokenSignIn();
                if (credential) {
                    await saveGitHubCredential(credential);
                    announceGitHubSignIn();
                    finish(credential);
                    dialog.close();
                }
            });
    });
}

/**
 * Show an actionable rate-limit alert. When unauthenticated, offers to sign in
 * immediately (raising quota from 60 to 5,000 req/hr) and returns true if the
 * user signed in so the caller can retry.
 */
export function showGitHubRateLimitDialog(
    error: GitHubRateLimitError
): Promise<boolean> {
    return new Promise((resolve) => {
        let signedIn = false;
        let unsubscribe = () => {};
        const dialog = openDialog({
            title: 'GitHub rate limit reached',
            className: 'github-setup-dialog',
            onClose: () => {
                unsubscribe();
                resolve(signedIn);
            }
        });
        const signInHint = !error.authenticated
            ? '<p class="github-setup-hint">Signing in to GitHub raises the limit from 60 to 5,000 requests per hour.</p>'
            : '';
        dialog.body.innerHTML = `
            <p>${escapeHtml(error.message)}</p>
            ${signInHint}
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button" data-close>Close</button>
                ${
                    !error.authenticated
                        ? `<button type="button" class="dialog-button" data-token>Use an access token</button>
                           <button type="button" class="dialog-button dialog-button-primary" data-oauth>Connect GitHub</button>`
                        : ''
                }
            </div>`;

        if (!error.authenticated) {
            unsubscribe = onGitHubSignIn(() => {
                void loadGitHubCredential().then((credential) => {
                    if (credential) {
                        signedIn = true;
                        dialog.close();
                    }
                });
            });
            dialog.body
                .querySelector('[data-oauth]')
                ?.addEventListener('click', () => {
                    startGitHubSignIn();
                });
            dialog.body
                .querySelector('[data-token]')
                ?.addEventListener('click', async () => {
                    const credential = await showGitHubTokenSignIn();
                    if (credential) {
                        await saveGitHubCredential(credential);
                        announceGitHubSignIn();
                        signedIn = true;
                        dialog.close();
                    }
                });
        }
    });
}

/**
 * Ask the user where this window's GitHub saves should go:
 * - commit directly to the current branch / PR head branch,
 * - create a new branch (with optional regular or Draft PR), or
 * - fork the repository server-side and open a cross-repo PR.
 */
export function promptGitHubSavePlan(
    context: SavePlanPromptContext
): Promise<GitHubSavePlan | null> {
    return new Promise((resolve) => {
        let result: GitHubSavePlan | null = null;
        const dialog = openDialog({
            title: `Save to ${repositoryLabel(context.spec)}`,
            className: 'github-setup-dialog',
            onClose: () => resolve(result)
        });

        const isReadOnlyRef =
            context.ref?.kind === 'tag' ||
            context.ref?.kind === 'commit' ||
            (context.pullRequest !== null &&
                context.pullRequest.state !== 'open');

        const canCommitDirect =
            !context.conflictBranch &&
            !isReadOnlyRef &&
            ((context.pullRequest !== null && context.canPushPrHead) ||
                (context.pullRequest === null &&
                    context.canPush &&
                    Boolean(context.currentBranch)));

        const defaultMode: GitHubSaveMode =
            !context.canPush && !canCommitDirect
                ? 'fork-pr'
                : canCommitDirect
                  ? 'commit-branch'
                  : 'new-branch';

        const baseBranch =
            context.pullRequest?.baseRef ??
            (context.currentBranch && !isReadOnlyRef
                ? context.currentBranch
                : context.defaultBranch);

        const branchNames = Array.from(
            new Set([
                baseBranch,
                context.defaultBranch,
                ...context.branches.map((b) => b.name)
            ])
        ).filter(Boolean);

        const directLabel = context.pullRequest
            ? `Commit directly to pull request #${context.pullRequest.number} (${context.pullRequest.headRef})`
            : `Commit directly to ${context.currentBranch ?? context.defaultBranch}`;

        const conflictNotice = context.conflictBranch
            ? `<p class="github-setup-error">Branch <strong>${escapeHtml(context.conflictBranch)}</strong> changed on GitHub while you were editing. Save to a new branch to keep your edits.</p>`
            : '';

        const readOnlyNotice = isReadOnlyRef
            ? `<p class="github-setup-hint">This font was opened from a read-only ref (${escapeHtml(
                  context.ref?.kind === 'tag'
                      ? `tag ${context.ref.name}`
                      : context.ref?.kind === 'commit'
                        ? `commit ${context.ref.sha.slice(0, 7)}`
                        : `closed PR #${context.pullRequest?.number ?? ''}`
              )}). Choose a new branch to save your edits.</p>`
            : '';

        const forkNotice =
            !context.canPush && !canCommitDirect
                ? `<p class="github-setup-hint"><strong>${escapeHtml(context.login)}</strong> doesn’t have push access to ${escapeHtml(repositoryLabel(context.spec))}. Counterpunch will fork it server-side into <strong>${escapeHtml(context.login)}/${escapeHtml(context.spec.repo)}</strong>, push your branch there, and open a pull request.</p>`
                : '';

        dialog.body.innerHTML = `
            ${conflictNotice}
            ${readOnlyNotice}
            ${forkNotice}
            <div class="font-window-fields">
                ${
                    canCommitDirect
                        ? `<label class="github-radio-row"><input type="radio" name="gh-save-mode" value="commit-branch"${defaultMode === 'commit-branch' ? ' checked' : ''}><span>${escapeHtml(directLabel)}</span></label>`
                        : ''
                }
                ${
                    context.canPush
                        ? `<label class="github-radio-row"><input type="radio" name="gh-save-mode" value="new-branch"${defaultMode === 'new-branch' ? ' checked' : ''}><span>Create a new branch</span></label>`
                        : `<label class="github-radio-row"><input type="radio" name="gh-save-mode" value="fork-pr"${defaultMode === 'fork-pr' ? ' checked' : ''}><span>Fork to ${escapeHtml(context.login)}/${escapeHtml(context.spec.repo)} and open a pull request</span></label>`
                }
            </div>
            <div class="font-window-fields" data-branch-options>
                <label>New branch name<span class="font-window-control">${icon('fork_right')}<input type="text" data-branch-name placeholder="Auto (counterpunch-1, …)" autocomplete="off" spellcheck="false"></span></label>
                <label>Base branch<span class="font-window-control">${icon('merge')}<select data-base-branch>${branchNames
                    .map(
                        (name) =>
                            `<option value="${escapeHtml(name)}"${name === baseBranch ? ' selected' : ''}>${escapeHtml(name)}</option>`
                    )
                    .join('')}</select></span></label>
                <label class="github-checkbox-row" data-pr-toggle-row><input type="checkbox" data-open-pr checked><span>Open a pull request</span></label>
                <label class="github-checkbox-row" data-draft-row><input type="checkbox" data-draft-pr><span>Create as draft pull request</span></label>
            </div>
            <p class="github-setup-hint">Later saves in this window commit straight to the chosen branch with an automatic message.</p>
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button" data-close>Cancel</button>
                <button type="button" class="dialog-button dialog-button-primary" data-submit>Save</button>
            </div>`;

        const branchOptions = dialog.body.querySelector(
            '[data-branch-options]'
        ) as HTMLElement;
        const branchNameInput = dialog.body.querySelector(
            '[data-branch-name]'
        ) as HTMLInputElement;
        const baseBranchSelect = dialog.body.querySelector(
            '[data-base-branch]'
        ) as HTMLSelectElement;
        const openPrToggle = dialog.body.querySelector(
            '[data-open-pr]'
        ) as HTMLInputElement;
        const prToggleRow = dialog.body.querySelector(
            '[data-pr-toggle-row]'
        ) as HTMLElement;
        const draftPrToggle = dialog.body.querySelector(
            '[data-draft-pr]'
        ) as HTMLInputElement;
        const draftRow = dialog.body.querySelector(
            '[data-draft-row]'
        ) as HTMLElement;

        const selectedMode = (): GitHubSaveMode => {
            const checked = dialog.body.querySelector<HTMLInputElement>(
                'input[name="gh-save-mode"]:checked'
            );
            return (checked?.value as GitHubSaveMode) ?? defaultMode;
        };

        const syncVisibility = () => {
            const mode = selectedMode();
            const needsBranch = mode === 'new-branch' || mode === 'fork-pr';
            branchOptions.hidden = !needsBranch;
            prToggleRow.hidden = mode === 'fork-pr';
            const willOpenPr = mode === 'fork-pr' || openPrToggle.checked;
            draftRow.hidden = !needsBranch || !willOpenPr;
        };

        dialog.body
            .querySelectorAll('input[name="gh-save-mode"]')
            .forEach((el) => el.addEventListener('change', syncVisibility));
        openPrToggle.addEventListener('change', syncVisibility);
        syncVisibility();

        dialog.body
            .querySelector('[data-submit]')
            ?.addEventListener('click', () => {
                const mode = selectedMode();
                const chosenBase = baseBranchSelect.value || baseBranch;
                if (mode === 'commit-branch') {
                    const targetOwner =
                        context.pullRequest?.headOwner ?? context.spec.owner;
                    const targetRepo =
                        context.pullRequest?.headRepo ?? context.spec.repo;
                    const branch =
                        context.pullRequest?.headRef ??
                        context.currentBranch ??
                        context.defaultBranch;
                    result = {
                        mode: 'commit-branch',
                        targetOwner,
                        targetRepo,
                        branch,
                        baseBranch: chosenBase,
                        openPullRequest: false,
                        pullRequest: context.pullRequest
                            ? {
                                  number: context.pullRequest.number,
                                  url: context.pullRequest.url
                              }
                            : null
                    };
                } else {
                    const openPr = mode === 'fork-pr' || openPrToggle.checked;
                    result = {
                        mode,
                        targetOwner: context.spec.owner,
                        targetRepo: context.spec.repo,
                        branch: branchNameInput.value.trim(),
                        baseBranch: chosenBase,
                        openPullRequest: openPr,
                        draft: openPr && draftPrToggle.checked,
                        prTitle: context.defaultCommitMessage
                    };
                }
                dialog.close();
            });
    });
}
