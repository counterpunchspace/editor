// Signing in to GitHub, adding repositories (with or without signing in),
// browsing branches, pull requests and tags, and picking fonts to open.

import {
    GitHubClient,
    GitHubRateLimitError,
    type GitHubBranchInfo,
    type GitHubPullRequestSummary,
    type GitHubTagInfo,
    type GitHubWritableRepository
} from './github-client';
import { resolveWebsiteURL } from '../website-url';
import { fontSourcesIn, gitHubFontKey } from './github-fonts';
import {
    addGitHubRepository,
    ANONYMOUS_GITHUB_ACCOUNT,
    endGitHubChange,
    encodeGitHubRef,
    decodeGitHubRef,
    parseGitHubUrl,
    parseRepositorySpec,
    readBranch,
    removeVisibleGitHubRepository,
    repositoryLabel,
    sameRepository,
    type GitHubCredential,
    type GitHubRef,
    type GitHubRepository,
    type GitHubRepositorySpec
} from './github-session';
import { showGitHubRateLimitDialog } from './github-save-dialogs';
import {
    escapeHtml,
    icon,
    openDialog,
    reportError,
    type FontWindowDialog
} from '../font-windows/dialogs';
import {
    FONT_FORMATS,
    fontFormatKind,
    fontFormatOf
} from '../font-windows/font-formats';
import type { OpenableFont } from '../font-windows/open-documents';

const TOKEN_PAGE_URL = 'https://github.com/settings/personal-access-tokens/new';

/** The last search in the repository picker, offered again next time. */
const REPOSITORY_SEARCH_KEY = 'githubRepositorySearch';

function readRepositorySearch(): string {
    try {
        return localStorage.getItem(REPOSITORY_SEARCH_KEY) ?? '';
    } catch {
        return '';
    }
}

function writeRepositorySearch(query: string): void {
    try {
        if (query) localStorage.setItem(REPOSITORY_SEARCH_KEY, query);
        else localStorage.removeItem(REPOSITORY_SEARCH_KEY);
    } catch {
        // Storage may be unavailable; the search just isn't remembered.
    }
}

/** Resolve a ref (branch, PR, tag, commit) to the client + git ref to read its tree. */
async function resolveTreeTarget(
    credential: GitHubCredential | null,
    repository: GitHubRepository,
    ref?: GitHubRef | null
): Promise<{ client: GitHubClient; gitRef: string }> {
    const token = credential?.token ?? null;
    const baseClient = new GitHubClient({
        token,
        owner: repository.owner,
        repo: repository.repo
    });
    if (!ref) {
        return { client: baseClient, gitRef: readBranch(repository) };
    }
    if (ref.kind === 'branch' || ref.kind === 'tag') {
        return { client: baseClient, gitRef: ref.name };
    }
    if (ref.kind === 'commit') {
        return { client: baseClient, gitRef: ref.sha };
    }
    const pr = await baseClient.getPullRequest(ref.number);
    const sourceClient =
        pr.headOwner && pr.headRepo
            ? new GitHubClient({
                  token,
                  owner: pr.headOwner,
                  repo: pr.headRepo
              })
            : baseClient;
    return { client: sourceClient, gitRef: pr.headSha };
}

/** Every file path in the repository on `ref` (or its default/working branch). */
export async function listRepositoryFiles(
    credential: GitHubCredential | null,
    repository: GitHubRepository,
    ref?: GitHubRef | null
): Promise<string[]> {
    const { client, gitRef } = await resolveTreeTarget(
        credential,
        repository,
        ref
    );
    const tree = await client.getTree(gitRef);
    if (tree.truncated) {
        throw new Error(
            `${repositoryLabel(repository)} has too many files to list at once. Paste a direct GitHub URL to a font or folder instead.`
        );
    }
    return tree.entries
        .filter((entry) => entry.type === 'blob')
        .map((entry) => entry.path);
}

/**
 * Run `submit` from the dialog's primary button. While it runs the button
 * shows `busyLabel`; an error is shown in the dialog.
 */
function bindSubmit(
    dialog: FontWindowDialog,
    busyLabel: string,
    submit: () => Promise<void>,
    /** Where Enter submits; the whole dialog unless it has other fields. */
    enterScope: HTMLElement = dialog.body
): void {
    const button =
        dialog.body.querySelector<HTMLButtonElement>('[data-submit]');
    const errorLine = dialog.body.querySelector<HTMLElement>('[data-error]');
    if (!button) return;
    const idleLabel = button.textContent ?? '';
    const run = async () => {
        button.disabled = true;
        button.textContent = busyLabel;
        if (errorLine) errorLine.hidden = true;
        try {
            await submit();
        } catch (error: unknown) {
            if (error instanceof GitHubRateLimitError) {
                const signedIn = await showGitHubRateLimitDialog(error);
                if (signedIn) {
                    button.disabled = false;
                    button.textContent = idleLabel;
                    return;
                }
            }
            if (errorLine) {
                errorLine.textContent =
                    error instanceof Error
                        ? error.message
                        : 'Could not reach GitHub.';
                errorLine.hidden = false;
            }
            button.disabled = false;
            button.textContent = idleLabel;
        }
    };
    button.addEventListener('click', () => void run());
    enterScope.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !button.disabled) void run();
    });
}

/**
 * Sign in through GitHub in a popup. The popup ends on github-login.html on
 * this origin, which stores the login and announces it (onGitHubSignIn).
 */
export function startGitHubSignIn(): void {
    const url = new URL('/api/github/oauth/start', resolveWebsiteURL());
    url.searchParams.set('editor', location.origin);
    window.open(
        url.toString(),
        'counterpunch-github-sign-in',
        'popup,width=560,height=720'
    );
}

/**
 * Sign in with a pasted access token instead, for a site without the
 * GitHub sign-in or an organisation that blocks it. Resolves with the
 * credential, or null when the user cancels.
 */
export function showGitHubTokenSignIn(): Promise<GitHubCredential | null> {
    return new Promise((resolve) => {
        let result: GitHubCredential | null = null;
        const dialog = openDialog({
            title: 'Use an access token',
            className: 'github-setup-dialog',
            onClose: () => resolve(result)
        });
        dialog.body.innerHTML = `
            <div class="font-window-fields">
                <label>Access token<span class="font-window-control">${icon('key')}<input type="password" data-token autocomplete="off" spellcheck="false"></span></label>
            </div>
            <p class="github-setup-hint">Make a fine-grained token for the repositories you want to edit, with <strong>Contents</strong> and <strong>Pull requests</strong> set to <em>Read and write</em>. One token works for one owner’s repositories. It is stored in this browser, and anyone who can use this browser profile can use it. <a href="${TOKEN_PAGE_URL}" target="_blank" rel="noopener noreferrer">Create a token</a></p>
            <p class="github-setup-error" data-error hidden></p>
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button" data-close>Cancel</button>
                <button type="button" class="dialog-button dialog-button-primary" data-submit>Connect</button>
            </div>`;
        const tokenField =
            dialog.body.querySelector<HTMLInputElement>('[data-token]');
        bindSubmit(dialog, 'Connecting…', async () => {
            const token = (tokenField?.value ?? '').trim();
            if (!token) throw new Error('Paste an access token.');
            const account = await new GitHubClient({
                token,
                owner: '',
                repo: ''
            }).getAccount();
            result = { token, ...account };
            dialog.close();
        });
        tokenField?.focus();
    });
}

/**
 * The signed-in GitHub account. Resolves true when the user signs out.
 */
export function showGitHubAccount(
    credential: GitHubCredential
): Promise<boolean> {
    return new Promise((resolve) => {
        let signOut = false;
        const dialog = openDialog({
            title: 'GitHub',
            className: 'github-setup-dialog',
            onClose: () => resolve(signOut)
        });
        dialog.body.innerHTML = `
            <p class="github-account">${githubAvatarHtml(credential, 'github-account-avatar')}<span>Signed in as <strong>${escapeHtml(credential.login)}</strong>.</span></p>
            <p>You can still open public GitHub repositories after signing out; saving will ask you to sign in again, and unsaved edits stay in their windows. The repository list of ${escapeHtml(credential.login)} is kept in this browser and comes back when ${escapeHtml(credential.login)} signs in again.</p>
            <p class="github-setup-hint">Signing out removes the sign-in from this browser only. To withdraw Counterpunch’s access to your GitHub account completely, revoke it on <a href="https://github.com/settings/applications" target="_blank" rel="noopener noreferrer">GitHub’s Applications page</a>.</p>
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button dialog-button-danger" data-sign-out>Sign out</button>
                <button type="button" class="dialog-button dialog-button-primary" data-close>Done</button>
            </div>`;
        dialog.body
            .querySelector('[data-sign-out]')
            ?.addEventListener('click', () => {
                signOut = true;
                dialog.close();
            });
    });
}

/**
 * The account's picture, loaded without credentials: the launcher is
 * cross-origin isolated, and GitHub serves avatars with CORS.
 */
export function githubAvatarHtml(
    credential: GitHubCredential,
    className: string
): string {
    if (!credential.avatarUrl) return icon('account_circle');
    const url = new URL(credential.avatarUrl);
    url.searchParams.set('s', '64');
    return `<img class="${className}" src="${escapeHtml(url.toString())}" alt="" crossorigin="anonymous" referrerpolicy="no-referrer">`;
}

/**
 * Resolve an ambiguous `/tree/` or `/blob/` URL whose branch name may contain
 * `/` (e.g. `feature/bold/sources/Font.glyphs`) against the repo's branches.
 */
async function resolveAmbiguousBranchPath(
    client: GitHubClient,
    segments: string[]
): Promise<{ ref: GitHubRef; path: string | null }> {
    const branches = await client.listBranches(3).catch(() => []);
    // Match the longest branch name prefix.
    let bestMatch: string | null = null;
    for (const branch of branches) {
        const parts = branch.name.split('/');
        if (parts.length > segments.length) continue;
        if (parts.every((part, idx) => segments[idx] === part)) {
            if (!bestMatch || branch.name.length > bestMatch.length) {
                bestMatch = branch.name;
            }
        }
    }
    if (bestMatch) {
        const consumed = bestMatch.split('/').length;
        const rest = segments.slice(consumed).join('/');
        return {
            ref: { kind: 'branch', name: bestMatch },
            path: rest || null
        };
    }
    return {
        ref: { kind: 'branch', name: segments[0] },
        path: segments.length > 1 ? segments.slice(1).join('/') : null
    };
}

/**
 * Add a repository (or paste any GitHub repo, branch, PR, tag, commit, or font
 * URL). Works with or without signing in.
 */
export function showAddGitHubRepository(
    credential: GitHubCredential | null,
    alreadyAdded: GitHubRepositorySpec[],
    options: { openFont?: (font: OpenableFont) => void } = {}
): Promise<GitHubRepository | null> {
    return new Promise((resolve) => {
        let added: GitHubRepository | null = null;
        const dialog = openDialog({
            title: 'Add a GitHub repository',
            className: 'font-window-folder-fonts github-picker-dialog',
            onClose: () => resolve(added)
        });

        const signedInSection = credential
            ? `
            <p>Repositories ${escapeHtml(credential.login)} can access, or paste any public repository or GitHub URL below.</p>
            <div class="font-window-fields">
                <label>Search your repositories<span class="font-window-control">${icon('search')}<input type="search" data-search placeholder="Filter by name" autocomplete="off" spellcheck="false"></span></label>
            </div>
            <div class="font-window-list" data-list><div class="launcher-empty">Loading your repositories…</div></div>
            <details class="github-picker-more" open>
                <summary>Or enter any repository, branch, PR, or font URL</summary>
                <div class="font-window-fields">
                    <label>Repository or URL<span class="font-window-control">${icon('code')}<input type="text" data-repository placeholder="owner/repo or https://github.com/…" autocomplete="off" spellcheck="false"></span></label>
                    <label>Base branch<span class="font-window-control">${icon('fork_right')}<input type="text" data-branch placeholder="The repository’s default branch" autocomplete="off" spellcheck="false"></span></label>
                </div>
                <button type="button" class="dialog-button" data-submit>Add repository</button>
            </details>`
            : `
            <p>Enter any public GitHub repository, branch, pull request, tag, commit, or font URL. No sign-in is required to open fonts.</p>
            <div class="font-window-fields">
                <label>Repository or URL<span class="font-window-control">${icon('code')}<input type="text" data-repository placeholder="owner/repo or https://github.com/…" autocomplete="off" spellcheck="false"></span></label>
                <label>Base branch<span class="font-window-control">${icon('fork_right')}<input type="text" data-branch placeholder="The repository’s default branch" autocomplete="off" spellcheck="false"></span></label>
            </div>
            <button type="button" class="dialog-button dialog-button-primary" data-submit>Add repository</button>`;

        dialog.body.innerHTML = `
            ${signedInSection}
            <p class="github-setup-error" data-error hidden></p>
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button" data-close>Cancel</button>
            </div>`;

        const field = (name: string) =>
            dialog.body.querySelector<HTMLInputElement>(`[data-${name}]`);
        const list = dialog.body.querySelector<HTMLElement>('[data-list]');
        const errorLine = dialog.body.querySelector(
            '[data-error]'
        ) as HTMLElement;
        let repositories: GitHubWritableRepository[] = [];

        const storageAccount = credential?.login ?? ANONYMOUS_GITHUB_ACCOUNT;

        /** Check the repository with GitHub, store it, and optionally open a direct font URL. */
        const add = async (
            spec: GitHubRepositorySpec,
            explicitRef?: GitHubRef | null,
            directPath?: string | null
        ) => {
            const client = new GitHubClient({
                token: credential?.token ?? null,
                ...spec
            });
            const repository = await client.getRepository();
            const baseBranch =
                (field('branch')?.value ?? '').trim() ||
                (explicitRef?.kind === 'branch'
                    ? explicitRef.name
                    : repository.defaultBranch);
            if (!(await client.branchExists(baseBranch))) {
                throw new Error(
                    `${repository.fullName} has no branch ${baseBranch}.`
                );
            }
            const canonicalSpec =
                parseRepositorySpec(repository.fullName) ?? spec;
            added = await addGitHubRepository(
                storageAccount,
                canonicalSpec,
                baseBranch,
                { private: repository.private }
            );
            dialog.close();
            // If the user pasted a direct font URL, open it right away!
            if (directPath && options.openFont) {
                const name = directPath.split('/').pop() ?? directPath;
                const format = fontFormatOf(name);
                if (format) {
                    options.openFont({
                        key: gitHubFontKey(
                            canonicalSpec,
                            directPath,
                            explicitRef ?? null
                        ),
                        name,
                        format
                    });
                }
            }
        };

        const render = () => {
            if (!list || !credential) return;
            const query = (field('search')?.value ?? '').trim().toLowerCase();
            const shown = repositories.filter((repository) =>
                repositoryLabel(repository).toLowerCase().includes(query)
            );
            list.innerHTML = shown.length
                ? ''
                : `<div class="launcher-empty">${repositories.length ? 'No repository matches.' : 'No repositories found for this account.'}</div>`;
            for (const repository of shown) {
                const isAdded = alreadyAdded.some((spec) =>
                    sameRepository(spec, repository)
                );
                const row = document.createElement('button');
                row.type = 'button';
                row.className = 'font-window-list-row';
                row.disabled = isAdded;
                const badge = isAdded
                    ? 'Added'
                    : repository.canPush
                      ? repository.defaultBranch
                      : `${repository.defaultBranch} · read-only`;
                row.innerHTML = `${icon(repository.private ? 'lock' : 'code')}<span class="name">${escapeHtml(repositoryLabel(repository))}${repository.description ? `<small>${escapeHtml(repository.description)}</small>` : ''}</span><span class="meta">${escapeHtml(badge)}</span>`;
                row.addEventListener('click', () => {
                    errorLine.hidden = true;
                    row.disabled = true;
                    void add(repository).catch((error: unknown) => {
                        row.disabled = false;
                        errorLine.textContent =
                            error instanceof Error
                                ? error.message
                                : String(error);
                        errorLine.hidden = false;
                    });
                });
                list.append(row);
            }
        };

        const search = field('search');
        if (search) {
            search.value = readRepositorySearch();
            search.addEventListener('input', () => {
                writeRepositorySearch(search.value.trim());
                render();
            });
        }

        const enterScope =
            dialog.body.querySelector<HTMLElement>('.github-picker-more') ??
            dialog.body;
        bindSubmit(
            dialog,
            'Checking…',
            async () => {
                const raw = field('repository')?.value ?? '';
                const target = parseGitHubUrl(raw);
                if (!target) {
                    throw new Error(
                        'Enter a repository as owner/name or paste a GitHub URL.'
                    );
                }
                let ref = target.ref;
                let directPath = target.path;
                if (target.ambiguousSegments?.length) {
                    const client = new GitHubClient({
                        token: credential?.token ?? null,
                        owner: target.owner,
                        repo: target.repo
                    });
                    const resolved = await resolveAmbiguousBranchPath(
                        client,
                        target.ambiguousSegments
                    );
                    ref = resolved.ref;
                    directPath = resolved.path;
                }
                await add(
                    { owner: target.owner, repo: target.repo },
                    ref,
                    directPath
                );
            },
            enterScope
        );

        if (credential && list) {
            void new GitHubClient({
                token: credential.token,
                owner: '',
                repo: ''
            })
                .listAccessibleRepositories()
                .then((found) => {
                    repositories = found;
                    render();
                })
                .catch((error: unknown) => {
                    list.innerHTML = `<div class="launcher-empty">${escapeHtml(error instanceof Error ? error.message : String(error))}</div>`;
                });
            search?.focus();
            search?.select();
        } else {
            field('repository')?.focus();
        }
    });
}

export type GitHubRepositoriesOptions = {
    credential: GitHubCredential | null;
    repositories: GitHubRepository[];
    openFont: (font: OpenableFont) => void;
    /** Whether a window has a font from the repository open. */
    hasOpenFont: (spec: GitHubRepositorySpec) => boolean;
    /** Called after a repository was added, removed or changed. */
    onChange: () => void;
};

type RepoRefsCache = {
    branches: GitHubBranchInfo[];
    pulls: GitHubPullRequestSummary[];
    tags: GitHubTagInfo[];
};

/**
 * The added repositories with a branch/PR/tag switcher and their font sources.
 * Works with or without signing in.
 */
export function showGitHubRepositories(
    options: GitHubRepositoriesOptions
): void {
    let repositories = [...options.repositories];
    const selectedRefs = new Map<string, GitHubRef | null>();
    const refsCache = new Map<string, RepoRefsCache>();
    const dialog = openDialog({
        title: 'Open from GitHub',
        className: 'font-window-folder-fonts github-repositories-dialog'
    });

    const repoKey = (spec: GitHubRepositorySpec) =>
        repositoryLabel(spec).toLowerCase();

    /** Put `next` in place of `spec` (or add it), or remove it when null. */
    const replace = (
        spec: GitHubRepositorySpec,
        next: GitHubRepository | null
    ) => {
        const index = repositories.findIndex((entry) =>
            sameRepository(entry, spec)
        );
        if (index === -1) {
            if (next) repositories.push(next);
        } else if (next) {
            repositories[index] = next;
        } else {
            repositories.splice(index, 1);
        }
        options.onChange();
        render();
    };

    const refSelectHtml = (repository: GitHubRepository, index: number) => {
        const key = repoKey(repository);
        const currentRef = selectedRefs.get(key) ?? null;
        const currentValue = currentRef ? encodeGitHubRef(currentRef) : '';
        const cached = refsCache.get(key);
        const defaultLabel = readBranch(repository);
        if (!cached) {
            return `<select class="github-ref-select" data-ref-select="${index}" aria-label="Branch, pull request, or tag">
                <option value="">${escapeHtml(defaultLabel)} (loading refs…)</option>
            </select>`;
        }
        const branchOptions = cached.branches
            .map((b) => {
                const val = encodeGitHubRef({ kind: 'branch', name: b.name });
                return `<option value="${escapeHtml(val)}"${val === currentValue || (!currentValue && b.name === defaultLabel) ? ' selected' : ''}>${escapeHtml(b.name)}</option>`;
            })
            .join('');
        const prOptions = cached.pulls
            .map((pr) => {
                const val = encodeGitHubRef({ kind: 'pr', number: pr.number });
                const badge = pr.draft ? ' [Draft]' : '';
                const fork =
                    pr.headOwner &&
                    pr.headOwner.toLowerCase() !==
                        repository.owner.toLowerCase()
                        ? ` (${pr.headOwner}:${pr.headRef})`
                        : ` (${pr.headRef})`;
                return `<option value="${escapeHtml(val)}"${val === currentValue ? ' selected' : ''}>#${pr.number}${badge} ${escapeHtml(pr.title)}${escapeHtml(fork)}</option>`;
            })
            .join('');
        const tagOptions = cached.tags
            .map((t) => {
                const val = encodeGitHubRef({ kind: 'tag', name: t.name });
                return `<option value="${escapeHtml(val)}"${val === currentValue ? ' selected' : ''}>${escapeHtml(t.name)}</option>`;
            })
            .join('');
        return `<select class="github-ref-select" data-ref-select="${index}" aria-label="Branch, pull request, or tag">
            ${branchOptions ? `<optgroup label="Branches">${branchOptions}</optgroup>` : `<option value="">${escapeHtml(defaultLabel)}</option>`}
            ${prOptions ? `<optgroup label="Pull requests">${prOptions}</optgroup>` : ''}
            ${tagOptions ? `<optgroup label="Tags">${tagOptions}</optgroup>` : ''}
        </select>`;
    };

    const repositoryHtml = (repository: GitHubRepository, index: number) => {
        const change = repository.workingBranch
            ? `<span class="meta">Open change: ${escapeHtml(repository.workingBranch)}${
                  repository.pullRequest
                      ? `, <a href="${escapeHtml(repository.pullRequest.url)}" target="_blank" rel="noopener noreferrer">PR #${repository.pullRequest.number}</a>`
                      : ''
              }</span>
              <button type="button" class="launcher-link" data-new-change="${index}">Start a new change</button>`
            : '';
        return `
            <div class="github-repository" data-repository="${index}">
                <div class="github-repository-head">
                    ${icon(repository.private ? 'lock' : 'code')}<b>${escapeHtml(repositoryLabel(repository))}</b>
                    ${refSelectHtml(repository, index)}
                    ${change}
                    <button type="button" class="launcher-link" data-remove="${index}">Remove</button>
                </div>
                <div class="font-window-list" data-fonts="${index}"><div class="launcher-empty">Loading fonts…</div></div>
            </div>`;
    };

    const loadRefs = async (repository: GitHubRepository, index: number) => {
        const key = repoKey(repository);
        if (refsCache.has(key)) return;
        const client = new GitHubClient({
            token: options.credential?.token ?? null,
            owner: repository.owner,
            repo: repository.repo
        });
        try {
            const [branches, pulls, tags] = await Promise.all([
                client.listBranches(2),
                client.listPullRequests('open', 1),
                client.listTags(1)
            ]);
            refsCache.set(key, { branches, pulls, tags });
            const select = dialog.body.querySelector<HTMLSelectElement>(
                `[data-ref-select="${index}"]`
            );
            if (select) {
                select.outerHTML = refSelectHtml(repository, index);
            }
        } catch {
            // Leave default branch option if ref listing fails (e.g. tight rate limit).
        }
    };

    const loadFonts = async (repository: GitHubRepository, index: number) => {
        const list = dialog.body.querySelector<HTMLElement>(
            `[data-fonts="${index}"]`
        );
        if (!list) return;
        list.innerHTML = '<div class="launcher-empty">Loading fonts…</div>';
        const ref = selectedRefs.get(repoKey(repository)) ?? null;
        try {
            const fonts = fontSourcesIn(
                await listRepositoryFiles(options.credential, repository, ref)
            );
            list.innerHTML = fonts.length
                ? ''
                : '<div class="launcher-empty">No font sources in this repository.</div>';
            for (const font of fonts) {
                const row = document.createElement('button');
                row.type = 'button';
                row.className = 'font-window-list-row';
                row.innerHTML = `${icon(fontFormatKind(font.format) === 'package' ? 'deployed_code' : 'description')}<span class="name">${escapeHtml(font.path)}</span><span class="meta">${escapeHtml(FONT_FORMATS[font.format].ext)}</span>`;
                row.addEventListener('click', () => {
                    dialog.close();
                    options.openFont({
                        key: gitHubFontKey(repository, font.path, ref),
                        name: font.path.split('/').pop() ?? font.path,
                        format: font.format
                    });
                });
                list.append(row);
            }
        } catch (error: unknown) {
            if (error instanceof GitHubRateLimitError) {
                list.innerHTML = `<div class="launcher-empty">${escapeHtml(error.message)}</div>`;
                const signedIn = await showGitHubRateLimitDialog(error);
                if (signedIn) {
                    options.onChange();
                }
                return;
            }
            list.innerHTML = `<div class="launcher-empty">${escapeHtml(
                error instanceof Error ? error.message : String(error)
            )}</div>`;
        }
    };

    function render(): void {
        dialog.body.innerHTML = `
            ${
                repositories.length
                    ? repositories.map(repositoryHtml).join('')
                    : '<p>No repositories yet. Add any public repository or paste a GitHub URL to open its fonts.</p>'
            }
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button" data-add>Add repository or URL…</button>
                <button type="button" class="dialog-button" data-close>Close</button>
            </div>`;
        repositories.forEach((repository, index) => {
            void loadFonts(repository, index);
            void loadRefs(repository, index);
        });
    }

    dialog.body.addEventListener('change', (event) => {
        const select = (event.target as HTMLElement).closest<HTMLSelectElement>(
            '[data-ref-select]'
        );
        if (!select) return;
        const index = Number(select.dataset.refSelect);
        const repository = repositories[index];
        if (!repository) return;
        const decoded = select.value ? decodeGitHubRef(select.value) : null;
        selectedRefs.set(repoKey(repository), decoded);
        void loadFonts(repository, index);
    });

    dialog.body.addEventListener('click', async (event) => {
        const target = event.target as HTMLElement;
        const indexOf = (attribute: string) => {
            const value = target
                .closest(`[${attribute}]`)
                ?.getAttribute(attribute);
            return value === undefined || value === null ? null : Number(value);
        };
        try {
            if (target.closest('[data-add]')) {
                const added = await showAddGitHubRepository(
                    options.credential,
                    repositories,
                    { openFont: options.openFont }
                );
                if (added) replace(added, added);
                return;
            }
            const removeIndex = indexOf('data-remove');
            if (removeIndex !== null) {
                const repository = repositories[removeIndex];
                await removeVisibleGitHubRepository(
                    options.credential?.login ?? null,
                    repository
                );
                replace(repository, null);
                return;
            }
            const changeIndex = indexOf('data-new-change');
            if (changeIndex !== null && options.credential) {
                const repository = repositories[changeIndex];
                if (options.hasOpenFont(repository)) {
                    throw new Error(
                        `Close the fonts from ${repositoryLabel(repository)} first. They show the change you are closing.`
                    );
                }
                replace(
                    repository,
                    await endGitHubChange(options.credential.login, repository)
                );
            }
        } catch (error: unknown) {
            reportError(error);
        }
    });

    render();
}
