// The GitHub login and the repositories the GitHub plugin works with.
//
// One token serves the whole editor, like `gh auth login`, and is only needed
// when saving or accessing private repositories. Public repositories can be
// added and opened without signing in. Everything is in IndexedDB so every
// window shares the same state. Nothing here talks to the network.

import { del, get, set, update } from 'idb-keyval';

const CREDENTIAL_KEY = 'github-plugin-credential';
/** `{ [login]: GitHubRepository[] }`: each account keeps its own list; `''` is anonymous/public. */
const REPOSITORIES_KEY = 'github-plugin-account-repositories';

export const ANONYMOUS_GITHUB_ACCOUNT = '';

export type GitHubCredential = {
    /**
     * An OAuth token from signing in through the website (scope `repo`), or
     * a pasted fine-grained token with Contents and Pull requests write.
     */
    token: string;
    /** The account the token belongs to. */
    login: string;
    /** The account's picture, or '' when GitHub sent none. */
    avatarUrl: string;
};

const SIGN_IN_CHANNEL = 'counterpunch-github-sign-in';

/** Tell the other pages of this editor that the GitHub login changed. */
export function announceGitHubSignIn(): void {
    const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
    channel.postMessage('changed');
    channel.close();
}

/** Run `listener` when another page signs in to GitHub or out. Returns an unsubscribe function. */
export function onGitHubSignIn(listener: () => void): () => void {
    const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
    channel.onmessage = () => listener();
    return () => {
        channel.close();
    };
}

export type GitHubRepositorySpec = { owner: string; repo: string };

export type GitHubPullRequestRef = { number: number; url: string };

export type GitHubRef =
    | { kind: 'branch'; name: string }
    | { kind: 'pr'; number: number }
    | { kind: 'tag'; name: string }
    | { kind: 'commit'; sha: string };

export type GitHubRepository = GitHubRepositorySpec & {
    /** Branch the pull request merges into (and default branch for browsing). */
    baseBranch: string;
    /** Branch of the open change, or null until a save starts one. */
    workingBranch: string | null;
    pullRequest: GitHubPullRequestRef | null;
    /** Whether the repository is private (needs auth to read). */
    private?: boolean;
};

export type ParsedGitHubPath = {
    owner: string;
    repo: string;
    ref: GitHubRef | null;
    relative: string;
    prefix: string;
};

export type ParsedGitHubTarget = {
    owner: string;
    repo: string;
    ref: GitHubRef | null;
    path: string | null;
    /**
     * Raw path segments after `/tree/` or `/blob/` when a branch name may
     * contain `/`, e.g. `['feature', 'bold', 'sources', 'Font.glyphs']`.
     */
    ambiguousSegments?: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readField(
    record: Record<string, unknown>,
    key: string
): string | null {
    const value = record[key];
    return typeof value === 'string' && value ? value : null;
}

function parseCredential(value: unknown): GitHubCredential | null {
    if (!isRecord(value)) return null;
    const token = readField(value, 'token');
    const login = readField(value, 'login');
    const avatarUrl = readField(value, 'avatarUrl') ?? '';
    return token && login ? { token, login, avatarUrl } : null;
}

function parsePullRequest(value: unknown): GitHubPullRequestRef | null {
    if (!isRecord(value)) return null;
    const number = value.number;
    const url = readField(value, 'url');
    if (typeof number !== 'number' || !url) return null;
    return { number, url };
}

function parseRepository(value: unknown): GitHubRepository | null {
    if (!isRecord(value)) return null;
    const owner = readField(value, 'owner');
    const repo = readField(value, 'repo');
    const baseBranch = readField(value, 'baseBranch');
    if (!owner || !repo || !baseBranch) return null;
    const workingBranch = readField(value, 'workingBranch');
    const parsed: GitHubRepository = {
        owner,
        repo,
        baseBranch,
        workingBranch,
        pullRequest: workingBranch ? parsePullRequest(value.pullRequest) : null
    };
    if (value.private === true) parsed.private = true;
    return parsed;
}

function parseRepositories(value: unknown): GitHubRepository[] {
    if (!Array.isArray(value)) return [];
    return value
        .map(parseRepository)
        .filter((repository): repository is GitHubRepository => !!repository);
}

/** GitHub names are case-insensitive. */
export function sameRepository(
    a: GitHubRepositorySpec,
    b: GitHubRepositorySpec
): boolean {
    return (
        a.owner.toLowerCase() === b.owner.toLowerCase() &&
        a.repo.toLowerCase() === b.repo.toLowerCase()
    );
}

export function sameGitHubRef(
    a: GitHubRef | null,
    b: GitHubRef | null
): boolean {
    if (a === b) return true;
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === 'pr' && b.kind === 'pr') return a.number === b.number;
    if (a.kind === 'commit' && b.kind === 'commit') {
        return a.sha.toLowerCase() === b.sha.toLowerCase();
    }
    if (a.kind === 'branch' && b.kind === 'branch') return a.name === b.name;
    if (a.kind === 'tag' && b.kind === 'tag') return a.name === b.name;
    return false;
}

/** Encode a ref for the `repo@<encodedRef>` path segment (no raw slashes). */
export function encodeGitHubRef(ref: GitHubRef): string {
    switch (ref.kind) {
        case 'branch':
            return `branch:${encodeURIComponent(ref.name)}`;
        case 'pr':
            return `pr:${ref.number}`;
        case 'tag':
            return `tag:${encodeURIComponent(ref.name)}`;
        case 'commit':
            return `commit:${encodeURIComponent(ref.sha)}`;
    }
}

/** Decode the `<encodedRef>` part of `repo@<encodedRef>`. */
export function decodeGitHubRef(encoded: string): GitHubRef | null {
    const colon = encoded.indexOf(':');
    if (colon <= 0) return null;
    const kind = encoded.slice(0, colon);
    const raw = encoded.slice(colon + 1);
    if (!raw) return null;
    try {
        if (kind === 'branch') {
            const name = decodeURIComponent(raw);
            return name ? { kind: 'branch', name } : null;
        }
        if (kind === 'tag') {
            const name = decodeURIComponent(raw);
            return name ? { kind: 'tag', name } : null;
        }
        if (kind === 'commit') {
            const sha = decodeURIComponent(raw);
            return /^[0-9a-fA-F]{4,40}$/.test(sha)
                ? { kind: 'commit', sha }
                : null;
        }
        if (kind === 'pr') {
            const num = Number(raw);
            return Number.isInteger(num) && num > 0
                ? { kind: 'pr', number: num }
                : null;
        }
    } catch {
        return null;
    }
    return null;
}

/** Human-readable label for a ref, e.g. `main`, `PR #42`, `v1.2.0`, `a1b2c3d`. */
export function formatGitHubRefLabel(
    ref: GitHubRef | null,
    fallbackBranch?: string
): string {
    if (!ref) return fallbackBranch ?? '';
    switch (ref.kind) {
        case 'branch':
            return ref.name;
        case 'pr':
            return `PR #${ref.number}`;
        case 'tag':
            return `tag ${ref.name}`;
        case 'commit':
            return ref.sha.slice(0, 7);
    }
}

/** The adapter prefix for a repository (and optional ref). */
export function formatGitHubRepoPrefix(
    spec: GitHubRepositorySpec,
    ref?: GitHubRef | null
): string {
    return ref
        ? `/${spec.owner}/${spec.repo}@${encodeGitHubRef(ref)}`
        : `/${spec.owner}/${spec.repo}`;
}

/**
 * Normalize relative path segments inside a repository, resolving `.` and `..`
 * so `.designspace` relative UFO paths (`./Regular.ufo`, `../ufo/Bold.ufo`)
 * match git tree keys. Returns null if `..` escapes the repository root.
 */
export function normalizeRepoRelativePath(segments: string[]): string | null {
    const out: string[] = [];
    for (const seg of segments) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            if (out.length === 0) return null;
            out.pop();
        } else {
            out.push(seg);
        }
    }
    return out.join('/');
}

/**
 * Parse a GitHub adapter path (`/owner/repo/path` or `/owner/repo@ref/path`).
 */
export function parseGitHubAdapterPath(path: string): ParsedGitHubPath | null {
    const segments = path.split('/').filter(Boolean);
    if (segments.length < 2) return null;
    const owner = segments[0];
    const repoSegment = segments[1];
    const at = repoSegment.indexOf('@');
    let repo: string;
    let ref: GitHubRef | null = null;
    if (at !== -1) {
        repo = repoSegment.slice(0, at);
        ref = decodeGitHubRef(repoSegment.slice(at + 1));
        if (!repo || !ref) return null;
    } else {
        repo = repoSegment;
    }
    const relative = normalizeRepoRelativePath(segments.slice(2));
    if (relative === null) return null;
    return {
        owner,
        repo,
        ref,
        relative,
        prefix: formatGitHubRepoPrefix({ owner, repo }, ref)
    };
}

/** The branch reads use when no explicit ref is in the path. */
export function readBranch(repository: GitHubRepository): string {
    return repository.workingBranch ?? repository.baseBranch;
}

export async function loadGitHubCredential(): Promise<GitHubCredential | null> {
    try {
        return parseCredential(await get<unknown>(CREDENTIAL_KEY));
    } catch {
        return null;
    }
}

export async function saveGitHubCredential(
    credential: GitHubCredential
): Promise<void> {
    await set(CREDENTIAL_KEY, credential);
}

/**
 * Sign out. The account's repository list stays, and comes back when the
 * same account signs in again.
 */
export async function clearGitHubCredential(): Promise<void> {
    await del(CREDENTIAL_KEY);
}

/** GitHub account names are case-insensitive; `''` is the public/anonymous bucket. */
const accountKey = (login: string) => login.toLowerCase();

function readAccounts(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}

/** The repositories an account (or anonymous `''`) added, in the order added. */
export async function loadGitHubRepositories(
    login: string
): Promise<GitHubRepository[]> {
    try {
        const accounts = readAccounts(await get<unknown>(REPOSITORIES_KEY));
        return parseRepositories(accounts[accountKey(login)]);
    } catch {
        return [];
    }
}

/**
 * Repositories visible in the current session: the signed-in account's list
 * merged with any anonymously added public repositories (account entry wins).
 */
export async function loadVisibleGitHubRepositories(
    login: string | null
): Promise<GitHubRepository[]> {
    const anonymous = await loadGitHubRepositories(ANONYMOUS_GITHUB_ACCOUNT);
    if (!login) return anonymous;
    const own = await loadGitHubRepositories(login);
    const merged = [...own];
    for (const repo of anonymous) {
        if (!merged.some((entry) => sameRepository(entry, repo))) {
            merged.push(repo);
        }
    }
    return merged;
}

/**
 * Change one repository in one IndexedDB transaction, so two windows saving
 * at once do not overwrite each other. `change` gets the stored entry (null
 * when the repository is not added) and returns the new one, or null to
 * remove it. Resolves with what was stored.
 */
async function changeRepository(
    login: string,
    spec: GitHubRepositorySpec,
    change: (current: GitHubRepository | null) => GitHubRepository | null
): Promise<GitHubRepository | null> {
    let result: GitHubRepository | null = null;
    await update<unknown>(REPOSITORIES_KEY, (stored) => {
        const accounts = readAccounts(stored);
        const key = accountKey(login);
        const repositories = parseRepositories(accounts[key]);
        const index = repositories.findIndex((entry) =>
            sameRepository(entry, spec)
        );
        result = change(index === -1 ? null : repositories[index]);
        const next =
            index === -1
                ? result
                    ? [...repositories, result]
                    : repositories
                : result
                  ? repositories.map((entry, at) =>
                        at === index ? result : entry
                    )
                  : repositories.filter((_, at) => at !== index);
        return { ...accounts, [key]: next };
    });
    return result;
}

/** Add a repository, or change its base branch. An open change stays. */
export async function addGitHubRepository(
    login: string,
    spec: GitHubRepositorySpec,
    baseBranch: string,
    options?: { private?: boolean }
): Promise<GitHubRepository | null> {
    return changeRepository(login, spec, (current) => {
        if (current && current.baseBranch === baseBranch) {
            return options?.private !== undefined
                ? { ...current, private: options.private }
                : current;
        }
        const next: GitHubRepository = {
            owner: spec.owner,
            repo: spec.repo,
            baseBranch,
            workingBranch: null,
            pullRequest: null
        };
        if (options?.private) next.private = true;
        return next;
    });
}

export async function removeGitHubRepository(
    login: string,
    spec: GitHubRepositorySpec
): Promise<void> {
    await changeRepository(login, spec, () => null);
}

/** Remove a repository from both the signed-in account and anonymous buckets. */
export async function removeVisibleGitHubRepository(
    login: string | null,
    spec: GitHubRepositorySpec
): Promise<void> {
    if (login) await removeGitHubRepository(login, spec);
    await removeGitHubRepository(ANONYMOUS_GITHUB_ACCOUNT, spec);
}

/**
 * Make `branch` the repository's working branch, unless another window
 * started a change first: then that change wins and is returned.
 */
export async function claimGitHubWorkingBranch(
    login: string,
    spec: GitHubRepositorySpec,
    branch: string
): Promise<GitHubRepository | null> {
    return changeRepository(login, spec, (current) =>
        !current || current.workingBranch
            ? current
            : { ...current, workingBranch: branch, pullRequest: null }
    );
}

/** Remember the pull request of the repository's working branch. */
export async function saveGitHubPullRequest(
    login: string,
    spec: GitHubRepositorySpec,
    branch: string,
    pullRequest: GitHubPullRequestRef
): Promise<GitHubRepository | null> {
    return changeRepository(login, spec, (current) =>
        current?.workingBranch === branch
            ? { ...current, pullRequest }
            : current
    );
}

/** Close the open change; the next save starts a new one. */
export async function endGitHubChange(
    login: string,
    spec: GitHubRepositorySpec
): Promise<GitHubRepository | null> {
    return changeRepository(login, spec, (current) =>
        current ? { ...current, workingBranch: null, pullRequest: null } : null
    );
}

function isValidOwnerOrRepo(part: string): boolean {
    return /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..';
}

/**
 * Parse `owner/repo` or any GitHub URL (repo, `/tree/`, `/blob/`, `/pull/`,
 * `/commit/`, `/releases/tag/`, or `raw.githubusercontent.com`).
 */
export function parseGitHubUrl(input: string): ParsedGitHubTarget | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    // raw.githubusercontent.com/<owner>/<repo>/<ref>/<path...>
    const rawMatch = trimmed.match(
        /^(?:https?:\/\/)?raw\.githubusercontent\.com\/([^/\s]+)\/([^/\s]+)\/([^/\s#?]+)\/([^#?]+)/i
    );
    if (rawMatch) {
        const [, owner, repo, refName, filePath] = rawMatch;
        if (!isValidOwnerOrRepo(owner) || !isValidOwnerOrRepo(repo))
            return null;
        const decodedPath = filePath
            .split('/')
            .map((s) => {
                try {
                    return decodeURIComponent(s);
                } catch {
                    return s;
                }
            })
            .join('/');
        const isCommit = /^[0-9a-fA-F]{40}$/.test(refName);
        return {
            owner,
            repo,
            ref: isCommit
                ? { kind: 'commit', sha: refName }
                : { kind: 'branch', name: decodeURIComponent(refName) },
            path: decodedPath
        };
    }

    // github.com/<owner>/<repo>[/<section>/...]
    const urlMatch = trimmed.match(
        /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/([^#?]*))?(?:[#?].*)?$/i
    );
    if (urlMatch) {
        const [, owner, repo, rest = ''] = urlMatch;
        if (!isValidOwnerOrRepo(owner) || !isValidOwnerOrRepo(repo))
            return null;
        const segments = rest
            .split('/')
            .filter(Boolean)
            .map((s) => {
                try {
                    return decodeURIComponent(s);
                } catch {
                    return s;
                }
            });
        if (segments.length === 0) {
            return { owner, repo, ref: null, path: null };
        }
        const [section, ...tail] = segments;
        if (section === 'pull' && tail.length >= 1) {
            const num = Number(tail[0]);
            if (Number.isInteger(num) && num > 0) {
                return {
                    owner,
                    repo,
                    ref: { kind: 'pr', number: num },
                    path: null
                };
            }
        }
        if (section === 'commit' && tail.length >= 1) {
            const sha = tail[0];
            if (/^[0-9a-fA-F]{4,40}$/.test(sha)) {
                return {
                    owner,
                    repo,
                    ref: { kind: 'commit', sha },
                    path: null
                };
            }
        }
        if (section === 'releases' && tail[0] === 'tag' && tail.length >= 2) {
            return {
                owner,
                repo,
                ref: { kind: 'tag', name: tail.slice(1).join('/') },
                path: null
            };
        }
        if ((section === 'tree' || section === 'blob') && tail.length >= 1) {
            const first = tail[0];
            const isCommit = /^[0-9a-fA-F]{40}$/.test(first);
            const path = tail.length > 1 ? tail.slice(1).join('/') : null;
            return {
                owner,
                repo,
                ref: isCommit
                    ? { kind: 'commit', sha: first }
                    : { kind: 'branch', name: first },
                path,
                ...(tail.length > 1 && !isCommit
                    ? { ambiguousSegments: tail }
                    : {})
            };
        }
        return { owner, repo, ref: null, path: null };
    }

    // Plain `owner/repo`
    const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) return null;
    const [owner, repo] = parts;
    if (!isValidOwnerOrRepo(owner) || !isValidOwnerOrRepo(repo)) return null;
    return { owner, repo, ref: null, path: null };
}

/**
 * Read `owner/repo` or a GitHub URL. Returns null when the text names nothing
 * that can be a repository.
 */
export function parseRepositorySpec(
    input: string
): GitHubRepositorySpec | null {
    const parsed = parseGitHubUrl(input);
    return parsed ? { owner: parsed.owner, repo: parsed.repo } : null;
}

/**
 * Why Counterpunch can't push directly to a repository the account can only
 * read. (When saving, Counterpunch can fork it instead.)
 */
export function writeAccessRefusal(
    login: string,
    spec: GitHubRepositorySpec
): string {
    return `${login} can’t write directly to ${repositoryLabel(spec)}. Counterpunch can fork it to your account and open a pull request instead.`;
}

/** `owner/repo`, for menus and dialogs. */
export function repositoryLabel(spec: GitHubRepositorySpec): string {
    return `${spec.owner}/${spec.repo}`;
}
