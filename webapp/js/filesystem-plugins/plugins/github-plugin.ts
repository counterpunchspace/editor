// GitHub: open fonts transparently from public repositories without signing in,
// and save edits to branches, pull requests (including draft PRs and fork PRs),
// or server-side forks with on-demand authentication.

import { Logger } from '../../logger';
import {
    GitHubApiError,
    type GitHubPullRequestSummary
} from '../../github/github-client';
export function commitMessage(summary: SaveSummary): string {
    const font = summary.fontName || 'the font';
    if (summary.glyphs === null) return `Update ${font}`;
    const parts: string[] = [];
    if (summary.glyphs.length > 5)
        parts.push(`${summary.glyphs.length} glyphs`);
    else if (summary.glyphs.length > 0) parts.push(...summary.glyphs);
    if (summary.fontLevel) parts.push('font data');
    if (!parts.length) return `Update ${font}`;
    return `Edit ${parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`} in ${font}`;
}
import { foldersIn } from '../../github/github-fonts';
import {
    promptGitHubSavePlan,
    promptGitHubSignIn,
    type GitHubSavePlan,
    type SavePlanPromptContext
} from '../../github/github-save-dialogs';
import {
    claimGitHubWorkingBranch,
    formatGitHubRepoPrefix,
    loadGitHubCredential,
    loadVisibleGitHubRepositories,
    readBranch,
    repositoryLabel,
    saveGitHubPullRequest,
    type GitHubCredential,
    type GitHubPullRequestRef,
    type GitHubRef,
    type GitHubRepository,
    type GitHubRepositorySpec
} from '../../github/github-session';
import { FilesystemPlugin, type SaveSummary } from '../filesystem-plugin';
import {
    findGitHubRepository,
    GitHubAdapter,
    GitHubConflictError,
    type GitHubAdapterState
} from './github-adapter';
import { escapeHtml, openDialog } from '../../font-windows/dialogs';

const console = new Logger('GitHubPlugins');

const PULL_REQUEST_BODY = [
    'This pull request was opened from Counterpunch. Every save adds a commit to it.',
    '',
    'Review the change, then merge it.'
].join('\n');

export type GitHubPluginPrompts = {
    signIn: (options?: { reason?: string }) => Promise<GitHubCredential | null>;
    chooseSavePlan: (
        context: SavePlanPromptContext
    ) => Promise<GitHubSavePlan | null>;
};

export const browserGitHubPrompts: GitHubPluginPrompts = {
    signIn: promptGitHubSignIn,
    chooseSavePlan: promptGitHubSavePlan
};

function sessionPlanKey(
    spec: GitHubRepositorySpec,
    ref: GitHubRef | null
): string {
    return formatGitHubRepoPrefix(spec, ref).toLowerCase();
}

export class GitHubPlugin extends FilesystemPlugin {
    private readonly state: GitHubAdapterState;
    private readonly githubAdapter: GitHubAdapter;
    private readonly prompts: GitHubPluginPrompts | null;
    private loading: Promise<void> | null = null;
    /** Remembered save target per `(owner/repo[@ref])` for this window. */
    private readonly sessionPlans = new Map<string, GitHubSavePlan>();

    constructor(options: { prompts?: GitHubPluginPrompts | null } = {}) {
        const state: GitHubAdapterState = {
            credential: null,
            repositories: [],
            load: () => Promise.resolve()
        };
        super(new GitHubAdapter(state));
        state.load = () => this.load();
        this.state = state;
        this.githubAdapter = this.adapter as GitHubAdapter;
        this.prompts = options.prompts ?? null;
    }

    getId(): string {
        return 'github';
    }

    getName(): string {
        return 'GitHub';
    }

    getIcon(): string {
        return '<span class="material-symbols-outlined">code</span>';
    }

    getGitHubAdapter(): GitHubAdapter {
        return this.githubAdapter;
    }

    private find(spec: GitHubRepositorySpec): GitHubRepository | null {
        return findGitHubRepository(this.state.repositories, spec);
    }

    /** Take a stored repository; drop what was read from an old branch. */
    private setRepository(repository: GitHubRepository): void {
        const before = this.find(repository);
        if (!before || readBranch(before) !== readBranch(repository)) {
            this.githubAdapter.forget(repository);
        }
        this.state.repositories = before
            ? this.state.repositories.map((entry) =>
                  entry === before ? repository : entry
              )
            : [...this.state.repositories, repository];
    }

    /**
     * Read the login and visible repositories again. Public repositories
     * stay available even when signed out.
     */
    async refresh(): Promise<void> {
        const credential = await loadGitHubCredential();
        const repositories = await loadVisibleGitHubRepositories(
            credential?.login ?? null
        );
        this.state.credential = credential;
        for (const repository of repositories) this.setRepository(repository);
        this.state.repositories = repositories;
    }

    private startRefresh(): Promise<void> {
        const pending = this.refresh().catch((error: unknown) => {
            if (this.loading === pending) {
                this.loading = null;
            }
            throw error;
        });
        this.loading = pending;
        return pending;
    }

    private load(): Promise<void> {
        if (!this.loading) {
            return this.startRefresh();
        }
        return this.loading;
    }

    /** Clear any remembered save plan so the next save asks again. */
    clearSessionSavePlan(
        spec?: GitHubRepositorySpec,
        ref?: GitHubRef | null
    ): void {
        if (!spec) {
            this.sessionPlans.clear();
            return;
        }
        this.sessionPlans.delete(sessionPlanKey(spec, ref ?? null));
    }

    /** The repositories Save As can offer, read fresh. */
    async repositoriesForSave(): Promise<GitHubRepository[]> {
        await this.startRefresh();
        return [...this.state.repositories];
    }

    /** Whether a save to GitHub can work now, and why. */
    async saveAvailability(): Promise<{ available: boolean; note: string }> {
        const repositories = await this.repositoriesForSave();
        if (!this.state.credential) {
            return {
                available: true,
                note: 'Sign in to GitHub when you save'
            };
        }
        if (!repositories.length) {
            return {
                available: true,
                note: 'Enter a repository below to save to a branch or pull request'
            };
        }
        return {
            available: true,
            note: 'Saves to a branch or pull request'
        };
    }

    /** Folders of a repository, for choosing where Save As writes. */
    async foldersOf(
        spec: GitHubRepositorySpec,
        ref?: GitHubRef | null
    ): Promise<string[]> {
        return foldersIn(await this.githubAdapter.filePaths(spec, ref));
    }

    /** Ensure a valid GitHub credential, prompting inline if interactive. */
    async ensureCredential(reason?: string): Promise<GitHubCredential> {
        await this.refresh();
        if (this.state.credential) return this.state.credential;
        if (!this.prompts) {
            throw new Error(
                'You’re signed out of GitHub. Sign in again in the launcher’s GitHub group, then save again; your edits stay in this window until then.'
            );
        }
        const credential = await this.prompts.signIn({ reason });
        if (!credential) {
            throw new DOMException('GitHub sign-in cancelled', 'AbortError');
        }
        await this.refresh();
        return this.state.credential ?? credential;
    }

    /**
     * Publish the save: one commit per pending repository+ref, prompting for
     * sign-in or save target on demand if needed.
     */
    async afterSave(summary: SaveSummary): Promise<void> {
        const targets = this.githubAdapter.pendingTargets();
        if (!targets.length) return;
        let credential: GitHubCredential;
        try {
            credential = await this.ensureCredential();
        } catch (error: unknown) {
            this.githubAdapter.discardPending();
            throw error;
        }
        try {
            for (const target of targets) {
                await this.publish(
                    credential.login,
                    target.spec,
                    target.ref,
                    summary
                );
            }
        } catch (error: unknown) {
            if (error instanceof GitHubApiError && error.status === 401) {
                if (this.prompts) {
                    try {
                        const refreshed = await this.prompts.signIn({
                            reason: 'Your GitHub sign-in expired or was revoked. Sign in again to finish saving.'
                        });
                        if (!refreshed) {
                            throw new DOMException(
                                'GitHub sign-in cancelled',
                                'AbortError'
                            );
                        }
                        await this.refresh();
                        for (const target of targets) {
                            await this.publish(
                                refreshed.login,
                                target.spec,
                                target.ref,
                                summary
                            );
                        }
                        return;
                    } catch (retryError: unknown) {
                        this.githubAdapter.discardPending();
                        throw retryError;
                    }
                }
                this.githubAdapter.discardPending();
                throw new Error(
                    'Your GitHub sign-in has expired or was revoked. Sign in again in the launcher’s GitHub group, then save again; your edits stay in this window until then.'
                );
            }
            this.githubAdapter.discardPending();
            throw error;
        }
    }

    private async buildPromptContext(
        login: string,
        spec: GitHubRepositorySpec,
        ref: GitHubRef | null,
        defaultCommitMessage: string,
        conflictBranch?: string | null
    ): Promise<SavePlanPromptContext> {
        const client = this.githubAdapter.client(spec, { requireAuth: true });
        const repoInfo = await client.getRepository();
        let pullRequest: GitHubPullRequestSummary | null = null;
        let canPushPrHead = false;
        let currentBranch: string | null = null;

        if (ref?.kind === 'pr') {
            pullRequest = await client.getPullRequest(ref.number);
            if (
                pullRequest.state === 'open' &&
                pullRequest.headOwner &&
                pullRequest.headRepo
            ) {
                if (
                    pullRequest.headOwner.toLowerCase() ===
                        spec.owner.toLowerCase() &&
                    pullRequest.headRepo.toLowerCase() ===
                        spec.repo.toLowerCase()
                ) {
                    canPushPrHead = repoInfo.canPush;
                } else if (
                    pullRequest.headOwner.toLowerCase() === login.toLowerCase()
                ) {
                    canPushPrHead = true;
                } else if (
                    pullRequest.maintainerCanModify &&
                    repoInfo.canPush
                ) {
                    canPushPrHead = true;
                }
            }
            currentBranch = pullRequest.headRef;
        } else if (ref?.kind === 'branch') {
            currentBranch = ref.name;
        } else if (!ref) {
            const stored = this.find(spec);
            currentBranch = stored
                ? readBranch(stored)
                : repoInfo.defaultBranch;
        }

        const branches = await client.listBranches(2).catch(() => []);
        return {
            spec,
            login,
            ref,
            defaultBranch: repoInfo.defaultBranch,
            currentBranch,
            canPush: repoInfo.canPush,
            canPushPrHead,
            pullRequest,
            branches,
            defaultCommitMessage,
            conflictBranch: conflictBranch ?? null
        };
    }

    private async publish(
        login: string,
        spec: GitHubRepositorySpec,
        ref: GitHubRef | null,
        summary: SaveSummary
    ): Promise<void> {
        const message = commitMessage(summary);
        const key = sessionPlanKey(spec, ref);
        let plan = this.sessionPlans.get(key) ?? null;

        if (!plan && this.prompts) {
            const context = await this.buildPromptContext(
                login,
                spec,
                ref,
                message
            );
            plan = await this.prompts.chooseSavePlan(context);
            if (!plan) {
                throw new DOMException('Save cancelled', 'AbortError');
            }
            if (
                ref?.kind === 'commit' &&
                plan.mode === 'new-branch' &&
                !plan.fromSha
            ) {
                plan.fromSha = ref.sha;
            }
        }

        if (!plan) {
            // Non-interactive legacy path (used by headless callers/tests).
            await this.publishLegacy(login, spec, ref, message);
            return;
        }

        await this.executePlan(spec, ref, key, plan, message, login);
    }

    private async executePlan(
        spec: GitHubRepositorySpec,
        ref: GitHubRef | null,
        key: string,
        plan: GitHubSavePlan,
        message: string,
        login: string
    ): Promise<void> {
        if (plan.mode === 'fork-pr') {
            const fork = await this.githubAdapter.prepareFork(
                spec,
                plan.baseBranch
            );
            const branch = await this.githubAdapter.createWorkingBranch(fork, {
                fromSha: fork.baseSha,
                branchName: plan.branch || undefined
            });
            const result = await this.githubAdapter.commit(spec, message, {
                ref,
                target: { owner: fork.owner, repo: fork.repo, branch }
            });
            if (!result) return;
            // The commit is made: when the pull request fails, the next save
            // goes on with this branch instead of starting another.
            const nextPlan: GitHubSavePlan = {
                ...plan,
                mode: 'commit-branch',
                targetOwner: fork.owner,
                targetRepo: fork.repo,
                branch,
                openPullRequest: true,
                pullRequest: null
            };
            this.sessionPlans.set(key, nextPlan);
            const pullRequest = await this.githubAdapter.ensurePullRequest(
                spec,
                {
                    title: plan.prTitle || message,
                    body: plan.prBody ?? PULL_REQUEST_BODY,
                    headOwner: fork.owner,
                    headBranch: branch,
                    baseBranch: plan.baseBranch,
                    draft: plan.draft
                }
            );
            nextPlan.pullRequest = {
                number: pullRequest.number,
                url: pullRequest.url
            };
            if (pullRequest.created) {
                revealPullRequest(pullRequest, `${fork.owner}:${branch}`);
            }
            return;
        }

        if (plan.mode === 'new-branch') {
            const targetSpec = {
                owner: plan.targetOwner,
                repo: plan.targetRepo
            };
            const branch = await this.githubAdapter.createWorkingBranch(
                targetSpec,
                {
                    fromBranch: plan.baseBranch,
                    fromSha: plan.fromSha,
                    branchName: plan.branch || undefined
                }
            );
            const result = await this.githubAdapter.commit(spec, message, {
                ref,
                target: { ...targetSpec, branch }
            });
            if (!result) return;
            const nextPlan: GitHubSavePlan = {
                ...plan,
                mode: 'commit-branch',
                targetOwner: targetSpec.owner,
                targetRepo: targetSpec.repo,
                branch,
                pullRequest: null
            };
            this.sessionPlans.set(key, nextPlan);
            if (plan.openPullRequest) {
                const pullRequest = await this.githubAdapter.ensurePullRequest(
                    spec,
                    {
                        title: plan.prTitle || message,
                        body: plan.prBody ?? PULL_REQUEST_BODY,
                        headOwner: targetSpec.owner,
                        headBranch: branch,
                        baseBranch: plan.baseBranch,
                        draft: plan.draft
                    }
                );
                nextPlan.pullRequest = {
                    number: pullRequest.number,
                    url: pullRequest.url
                };
                if (pullRequest.created) {
                    revealPullRequest(pullRequest, branch);
                }
            }
            return;
        }

        // `commit-branch`: commit directly to existing branch / PR head.
        try {
            const result = await this.githubAdapter.commit(spec, message, {
                ref,
                target: {
                    owner: plan.targetOwner,
                    repo: plan.targetRepo,
                    branch: plan.branch
                }
            });
            if (!result) return;
            this.sessionPlans.set(key, plan);
            if (plan.openPullRequest && !plan.pullRequest) {
                const pullRequest = await this.githubAdapter.ensurePullRequest(
                    spec,
                    {
                        title: plan.prTitle || message,
                        body: plan.prBody ?? PULL_REQUEST_BODY,
                        headOwner: plan.targetOwner,
                        headBranch: plan.branch,
                        baseBranch: plan.baseBranch,
                        draft: plan.draft
                    }
                );
                plan.pullRequest = {
                    number: pullRequest.number,
                    url: pullRequest.url
                };
                if (pullRequest.created) {
                    revealPullRequest(pullRequest, plan.branch);
                }
            }
        } catch (error: unknown) {
            if (error instanceof GitHubConflictError && this.prompts) {
                this.sessionPlans.delete(key);
                const context = await this.buildPromptContext(
                    login,
                    spec,
                    ref,
                    message,
                    error.branch
                );
                const recovery = await this.prompts.chooseSavePlan(context);
                if (!recovery) {
                    throw new DOMException('Save cancelled', 'AbortError');
                }
                await this.executePlan(
                    spec,
                    ref,
                    key,
                    recovery,
                    message,
                    login
                );
                return;
            }
            throw error;
        }
    }

    /** Legacy non-interactive publish path (working branch + PR). */
    private async publishLegacy(
        login: string,
        spec: GitHubRepositorySpec,
        ref: GitHubRef | null,
        message: string
    ): Promise<void> {
        let repository = this.find(spec);
        if (!repository) {
            throw new Error(
                `${repositoryLabel(spec)} isn’t in the repositories of ${login}. Add it in the launcher’s GitHub group, then save again.`
            );
        }
        await this.githubAdapter.requireWriteAccess(repository);
        if (!repository.workingBranch) {
            const branch =
                await this.githubAdapter.createWorkingBranch(repository);
            const claimed = await claimGitHubWorkingBranch(
                login,
                repository,
                branch
            );
            if (!claimed?.workingBranch) {
                throw new Error(
                    `${repositoryLabel(spec)} isn’t in the repositories of ${login}. Add it in the launcher’s GitHub group, then save again.`
                );
            }
            if (claimed.workingBranch !== branch) {
                console.log(
                    `Another window started ${claimed.workingBranch} first; ${branch} stays unused.`
                );
            }
            repository = claimed;
            this.setRepository(repository);
        }

        const result = await this.githubAdapter.commit(repository, message, {
            ref
        });
        if (!result) return;
        console.log(
            `Committed ${result.commitSha} to ${result.branch} (${result.files} file(s), ${result.deleted} removed)`
        );

        const pullRequest = await this.githubAdapter.ensurePullRequest(
            repository,
            { title: message, body: PULL_REQUEST_BODY }
        );
        if (repository.pullRequest?.number !== pullRequest.number) {
            const stored = await saveGitHubPullRequest(
                login,
                repository,
                result.branch,
                { number: pullRequest.number, url: pullRequest.url }
            );
            if (stored) this.setRepository(stored);
        }
        if (pullRequest.created) {
            revealPullRequest(pullRequest, result.branch);
        }
    }
}

/**
 * Show a new pull request. A tab opened after the save's network work may
 * be blocked, so the fallback is a dialog with a link.
 */
function revealPullRequest(
    pullRequest: GitHubPullRequestRef,
    branch: string
): void {
    const tab = window.open(pullRequest.url, '_blank');
    if (tab) {
        try {
            tab.opener = null;
        } catch {
            // The tab is cross-origin; leaving its opener is harmless.
        }
        return;
    }
    const dialog = openDialog({ title: 'Pull request opened' });
    dialog.body.innerHTML = `
        <p>Your edits are on <strong>${escapeHtml(branch)}</strong>, in pull request #${pullRequest.number}. The browser did not open a tab for it.</p>
        <div class="font-window-dialog-actions">
            <button type="button" class="dialog-button" data-close>Close</button>
            <a class="dialog-button dialog-button-primary" style="text-decoration: none" href="${escapeHtml(pullRequest.url)}" target="_blank" rel="noopener noreferrer" data-close>Open pull request</a>
        </div>`;
}
