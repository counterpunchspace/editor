// GitHub REST calls for the GitHub filesystem plugin.
//
// Reads work with or without a token: public repositories read file contents
// from raw.githubusercontent.com pinned to a commit SHA (zero REST API quota),
// while metadata, trees, branches, PRs, tags, and writes use api.github.com.
// Every request goes through bounded concurrency limiters, and API responses
// update the live rate-limit tracker.

const API_BASE = 'https://api.github.com';
const RAW_BASE = 'https://raw.githubusercontent.com';
const API_VERSION = '2022-11-28';
/** GitHub asks for fewer than 100 concurrent API requests per user. */
const MAX_CONCURRENT_REQUESTS = 4;
/** Raw CDN fetches have no REST API quota and tolerate higher concurrency. */
const MAX_CONCURRENT_RAW_REQUESTS = 10;

export type GitHubRateLimit = {
    limit: number;
    remaining: number;
    /** Unix timestamp in seconds when the window resets. */
    resetAt: number;
    authenticated: boolean;
};

export type GitHubRepositoryInfo = {
    fullName: string;
    owner: string;
    repo: string;
    defaultBranch: string;
    private: boolean;
    /** Whether the signed-in account may push branches to it. */
    canPush: boolean;
};

/** A repository returned by the signed-in account's repository picker. */
export type GitHubWritableRepository = {
    owner: string;
    repo: string;
    defaultBranch: string;
    private: boolean;
    canPush: boolean;
    description: string;
};

export type GitHubBranchInfo = {
    name: string;
    sha: string;
    protected: boolean;
};

export type GitHubTagInfo = {
    name: string;
    sha: string;
};

export type GitHubPullRequestSummary = {
    number: number;
    title: string;
    url: string;
    state: 'open' | 'closed';
    merged: boolean;
    draft: boolean;
    headRef: string;
    headSha: string;
    headOwner: string | null;
    headRepo: string | null;
    baseRef: string;
    maintainerCanModify: boolean;
};

export type GitHubDirectoryEntry = {
    name: string;
    path: string;
    type: 'file' | 'dir';
    sha: string;
    size: number;
};

/** Enough for accounts in big organisations, without paging forever. */
const MAX_REPOSITORY_PAGES = 10;

export type GitHubTreeEntry = {
    /** Path inside the repository, with no leading slash. */
    path: string;
    type: 'blob' | 'tree';
    sha: string;
    size: number;
};

export type GitHubTree = {
    sha: string;
    entries: GitHubTreeEntry[];
    truncated: boolean;
};

export type GitHubTreeWriteEntry =
    { path: string; sha: string | null } | { path: string; content: string };

export type GitHubPullRequestInfo = {
    number: number;
    url: string;
};

export type GitHubClientOptions = {
    token?: string | null;
    owner: string;
    repo: string;
};

export class GitHubApiError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = 'GitHubApiError';
        this.status = status;
    }
}

export class GitHubRateLimitError extends GitHubApiError {
    readonly limit: number | null;
    readonly remaining: number;
    readonly resetAt: number | null;
    readonly authenticated: boolean;
    readonly secondary: boolean;

    constructor(options: {
        status: number;
        message: string;
        limit: number | null;
        remaining: number;
        resetAt: number | null;
        authenticated: boolean;
        secondary: boolean;
    }) {
        super(options.status, options.message);
        this.name = 'GitHubRateLimitError';
        this.limit = options.limit;
        this.remaining = options.remaining;
        this.resetAt = options.resetAt;
        this.authenticated = options.authenticated;
        this.secondary = options.secondary;
    }
}

let lastRateLimit: GitHubRateLimit | null = null;

/** Latest rate-limit snapshot observed from api.github.com headers. */
export function currentGitHubRateLimit(): GitHubRateLimit | null {
    return lastRateLimit ? { ...lastRateLimit } : null;
}

/** Reset the cached rate-limit state (used in unit tests). */
export function resetGitHubRateLimitForTests(): void {
    lastRateLimit = null;
}

function recordRateLimitHeaders(
    headers: Pick<Headers, 'get'>,
    authenticated: boolean
): void {
    const limitRaw = headers.get('x-ratelimit-limit');
    const remainingRaw = headers.get('x-ratelimit-remaining');
    const resetRaw = headers.get('x-ratelimit-reset');
    if (limitRaw === null || remainingRaw === null) return;
    const limit = Number(limitRaw);
    const remaining = Number(remainingRaw);
    const resetAt = Number(resetRaw);
    if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return;
    lastRateLimit = {
        limit,
        remaining,
        resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : 0,
        authenticated
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
    record: Record<string, unknown>,
    key: string,
    context: string
): string {
    const value = record[key];
    if (typeof value !== 'string' || !value) {
        throw new Error(`GitHub returned ${context} without ${key}.`);
    }
    return value;
}

function encodePath(path: string): string {
    return path
        .replace(/^\/+/, '')
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
}

function createLimiter(maxConcurrent: number) {
    let active = 0;
    const waiting: Array<() => void> = [];
    return async function withSlot<T>(run: () => Promise<T>): Promise<T> {
        if (active >= maxConcurrent) {
            await new Promise<void>((resolve) => waiting.push(resolve));
        }
        active += 1;
        try {
            return await run();
        } finally {
            active -= 1;
            waiting.shift()?.();
        }
    };
}

const withRequestSlot = createLimiter(MAX_CONCURRENT_REQUESTS);
const withRawRequestSlot = createLimiter(MAX_CONCURRENT_RAW_REQUESTS);

/** The path of the next page from a `Link` header, or null on the last. */
function nextPagePath(link: string | null): string | null {
    const next = link
        ?.split(',')
        .find((part) => part.includes('rel="next"'))
        ?.match(/<([^>]+)>/)?.[1];
    if (!next) return null;
    const url = new URL(next);
    return url.origin === API_BASE ? `${url.pathname}${url.search}` : null;
}

/** Bytes as base64, in chunks so long files do not overflow the stack. */
export function bytesToBase64(bytes: Uint8Array): string {
    const chunkSize = 0x8000;
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(
            ...bytes.subarray(offset, offset + chunkSize)
        );
    }
    return btoa(binary);
}

function formatResetTime(resetAt: number | null): string {
    return resetAt && Number.isFinite(resetAt) && resetAt > 0
        ? new Date(resetAt * 1000).toLocaleTimeString()
        : 'shortly';
}

async function buildApiError(
    response: Response,
    authenticated: boolean
): Promise<GitHubApiError> {
    let detail = '';
    try {
        const body: unknown = await response.json();
        if (isRecord(body) && typeof body.message === 'string') {
            detail = body.message;
        }
        if (
            isRecord(body) &&
            Array.isArray(body.errors) &&
            body.errors.length > 0
        ) {
            const first: unknown = body.errors[0];
            if (isRecord(first) && typeof first.message === 'string') {
                detail = `${detail} ${first.message}`.trim();
            }
        }
    } catch {
        // No JSON body; the status text below is all there is.
    }
    if (response.status === 401) {
        return new GitHubApiError(
            401,
            'GitHub rejected the token. Check that it has not expired.'
        );
    }
    if (response.status === 403 || response.status === 429) {
        const remainingRaw = response.headers.get('x-ratelimit-remaining');
        const limitRaw = response.headers.get('x-ratelimit-limit');
        const resetRaw = response.headers.get('x-ratelimit-reset');
        const retryAfter = response.headers.get('retry-after');
        const isPrimaryRateLimit = remainingRaw === '0';
        const isSecondaryRateLimit =
            response.status === 429 ||
            retryAfter !== null ||
            /rate limit/i.test(detail);
        if (isPrimaryRateLimit || isSecondaryRateLimit) {
            const resetAt =
                resetRaw && Number.isFinite(Number(resetRaw))
                    ? Number(resetRaw)
                    : retryAfter && Number.isFinite(Number(retryAfter))
                      ? Math.floor(Date.now() / 1000) + Number(retryAfter)
                      : null;
            const limit =
                limitRaw && Number.isFinite(Number(limitRaw))
                    ? Number(limitRaw)
                    : null;
            const when = formatResetTime(resetAt);
            const message = authenticated
                ? `GitHub rate limit reached; it resets at ${when}.`
                : `GitHub’s anonymous rate limit (${limit ?? 60} requests/hour) was reached; it resets at ${when}. Sign in to GitHub to raise the limit to 5,000 requests/hour.`;
            return new GitHubRateLimitError({
                status: response.status,
                message,
                limit,
                remaining: 0,
                resetAt,
                authenticated,
                secondary: !isPrimaryRateLimit
            });
        }
        return new GitHubApiError(
            response.status,
            detail || 'GitHub refused the request.'
        );
    }
    if (response.status === 404) {
        return new GitHubApiError(
            404,
            'GitHub could not find that repository, branch or file.'
        );
    }
    return new GitHubApiError(
        response.status,
        `GitHub request failed (${response.status})${detail ? `: ${detail}` : '.'}`
    );
}

function parsePullRequestSummary(
    value: unknown
): GitHubPullRequestSummary | null {
    if (!isRecord(value)) return null;
    const number = value.number;
    const title = value.title;
    const url = value.html_url;
    const state = value.state;
    if (
        typeof number !== 'number' ||
        typeof title !== 'string' ||
        typeof url !== 'string' ||
        (state !== 'open' && state !== 'closed')
    ) {
        return null;
    }
    const head = isRecord(value.head) ? value.head : null;
    const base = isRecord(value.base) ? value.base : null;
    if (!head || !base) return null;
    const headRef = typeof head.ref === 'string' ? head.ref : '';
    const headSha = typeof head.sha === 'string' ? head.sha : '';
    const baseRef = typeof base.ref === 'string' ? base.ref : '';
    if (!headRef || !headSha || !baseRef) return null;
    const headRepoObj = isRecord(head.repo) ? head.repo : null;
    const headRepoOwner =
        headRepoObj && isRecord(headRepoObj.owner)
            ? headRepoObj.owner.login
            : null;
    const headRepoName = headRepoObj ? headRepoObj.name : null;
    return {
        number,
        title,
        url,
        state,
        merged: Boolean(value.merged_at) || value.merged === true,
        draft: value.draft === true,
        headRef,
        headSha,
        headOwner: typeof headRepoOwner === 'string' ? headRepoOwner : null,
        headRepo: typeof headRepoName === 'string' ? headRepoName : null,
        baseRef,
        maintainerCanModify: value.maintainer_can_modify === true
    };
}

export class GitHubClient {
    private readonly token: string | null;
    private readonly owner: string;
    private readonly repo: string;

    constructor(options: GitHubClientOptions) {
        this.token = options.token?.trim() || null;
        this.owner = options.owner;
        this.repo = options.repo;
    }

    /** Whether this client sends an Authorization token. */
    get isAuthenticated(): boolean {
        return this.token !== null;
    }

    /** `owner/repo` of the repository this client works with. */
    get repository(): string {
        return `${this.owner}/${this.repo}`;
    }

    private repoPath(suffix: string): string {
        return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(
            this.repo
        )}${suffix}`;
    }

    private refPath(branch: string): string {
        return this.repoPath(`/git/ref/heads/${encodePath(branch)}`);
    }

    /** Update and create use the plural reference path. */
    private refsPath(branch: string): string {
        return this.repoPath(`/git/refs/heads/${encodePath(branch)}`);
    }

    private async request(
        method: string,
        path: string,
        options: { body?: unknown; accept?: string } = {}
    ): Promise<Response> {
        const headers: Record<string, string> = {
            'Accept': options.accept ?? 'application/vnd.github+json',
            'X-GitHub-Api-Version': API_VERSION,
            ...(options.body === undefined
                ? {}
                : { 'Content-Type': 'application/json' })
        };
        if (this.token) {
            headers['Authorization'] = `Bearer ${this.token}`;
        }
        const response = await withRequestSlot(() =>
            fetch(`${API_BASE}${path}`, {
                method,
                cache: 'no-store',
                headers,
                body:
                    options.body === undefined
                        ? undefined
                        : JSON.stringify(options.body)
            })
        );
        if (response.headers) {
            recordRateLimitHeaders(response.headers, this.isAuthenticated);
        }
        if (!response.ok) {
            throw await buildApiError(response, this.isAuthenticated);
        }
        return response;
    }

    private async json(
        method: string,
        path: string,
        parse: (value: unknown) => unknown,
        body?: unknown
    ): Promise<unknown> {
        const response = await this.request(method, path, { body });
        return parse(await response.json());
    }

    /**
     * Current core REST API rate limit. GitHub documents that `GET /rate_limit`
     * does not count against the rate limit itself.
     */
    async getRateLimit(): Promise<GitHubRateLimit> {
        const value = await this.json('GET', '/rate_limit', (body) => body);
        if (
            !isRecord(value) ||
            !isRecord(value.resources) ||
            !isRecord(value.resources.core)
        ) {
            throw new Error('GitHub returned an unexpected rate-limit record.');
        }
        const core = value.resources.core;
        const limit = typeof core.limit === 'number' ? core.limit : 60;
        const remaining =
            typeof core.remaining === 'number' ? core.remaining : 0;
        const resetAt = typeof core.reset === 'number' ? core.reset : 0;
        const snapshot: GitHubRateLimit = {
            limit,
            remaining,
            resetAt,
            authenticated: this.isAuthenticated
        };
        lastRateLimit = snapshot;
        return snapshot;
    }

    /** The account the token belongs to. Needs no repository access. */
    async getAccount(): Promise<{ login: string; avatarUrl: string }> {
        const value = await this.json('GET', '/user', (body) => body);
        if (!isRecord(value)) {
            throw new Error('GitHub returned an unexpected account record.');
        }
        return {
            login: requireString(value, 'login', 'the account'),
            avatarUrl:
                typeof value.avatar_url === 'string' ? value.avatar_url : ''
        };
    }

    /**
     * Repositories the signed-in account can access: its own, ones it
     * collaborates on, and its organisations' that allow this app. Most
     * recently pushed first.
     */
    async listAccessibleRepositories(
        options: { writableOnly?: boolean } = {}
    ): Promise<GitHubWritableRepository[]> {
        const found: GitHubWritableRepository[] = [];
        let path: string | null =
            '/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100';
        for (let page = 0; path && page < MAX_REPOSITORY_PAGES; page += 1) {
            const response = await this.request('GET', path);
            const value: unknown = await response.json();
            if (!Array.isArray(value)) {
                throw new Error('GitHub returned no repository list.');
            }
            for (const item of value) {
                if (!isRecord(item) || !isRecord(item.owner)) continue;
                const canPush =
                    isRecord(item.permissions) &&
                    item.permissions.push === true;
                if (options.writableOnly && !canPush) {
                    continue;
                }
                const owner = item.owner.login;
                const repo = item.name;
                const defaultBranch = item.default_branch;
                if (
                    typeof owner !== 'string' ||
                    typeof repo !== 'string' ||
                    typeof defaultBranch !== 'string'
                ) {
                    continue;
                }
                found.push({
                    owner,
                    repo,
                    defaultBranch,
                    private: item.private === true,
                    canPush,
                    description:
                        typeof item.description === 'string'
                            ? item.description
                            : ''
                });
            }
            path = nextPagePath(response.headers?.get('link') ?? null);
        }
        return found;
    }

    /** Every repository the account can push to. */
    async listWritableRepositories(): Promise<GitHubWritableRepository[]> {
        return this.listAccessibleRepositories({ writableOnly: true });
    }

    async getRepository(): Promise<GitHubRepositoryInfo> {
        const value = await this.json('GET', this.repoPath(''), (body) => body);
        if (!isRecord(value)) {
            throw new Error('GitHub returned an unexpected repository record.');
        }
        const fullName = requireString(value, 'full_name', 'the repository');
        const [ownerFromFull, repoFromFull] = fullName.split('/');
        return {
            fullName,
            owner: ownerFromFull || this.owner,
            repo: repoFromFull || this.repo,
            defaultBranch: requireString(
                value,
                'default_branch',
                'the repository'
            ),
            private: value.private === true,
            canPush:
                isRecord(value.permissions) && value.permissions.push === true
        };
    }

    async listBranches(maxPages = 5): Promise<GitHubBranchInfo[]> {
        const branches: GitHubBranchInfo[] = [];
        let path: string | null = this.repoPath('/branches?per_page=100');
        for (let page = 0; path && page < maxPages; page += 1) {
            const response = await this.request('GET', path);
            const value: unknown = await response.json();
            if (!Array.isArray(value)) break;
            for (const item of value) {
                if (!isRecord(item) || !isRecord(item.commit)) continue;
                const name = item.name;
                const sha = item.commit.sha;
                if (typeof name !== 'string' || typeof sha !== 'string') {
                    continue;
                }
                branches.push({
                    name,
                    sha,
                    protected: item.protected === true
                });
            }
            path = nextPagePath(response.headers?.get('link') ?? null);
        }
        return branches;
    }

    async listTags(maxPages = 3): Promise<GitHubTagInfo[]> {
        const tags: GitHubTagInfo[] = [];
        let path: string | null = this.repoPath('/tags?per_page=100');
        for (let page = 0; path && page < maxPages; page += 1) {
            const response = await this.request('GET', path);
            const value: unknown = await response.json();
            if (!Array.isArray(value)) break;
            for (const item of value) {
                if (!isRecord(item) || !isRecord(item.commit)) continue;
                const name = item.name;
                const sha = item.commit.sha;
                if (typeof name !== 'string' || typeof sha !== 'string') {
                    continue;
                }
                tags.push({ name, sha });
            }
            path = nextPagePath(response.headers?.get('link') ?? null);
        }
        return tags;
    }

    async listPullRequests(
        state: 'open' | 'closed' | 'all' = 'open',
        maxPages = 3
    ): Promise<GitHubPullRequestSummary[]> {
        const pulls: GitHubPullRequestSummary[] = [];
        let path: string | null = this.repoPath(
            `/pulls?state=${state}&sort=updated&direction=desc&per_page=100`
        );
        for (let page = 0; path && page < maxPages; page += 1) {
            const response = await this.request('GET', path);
            const value: unknown = await response.json();
            if (!Array.isArray(value)) break;
            for (const item of value) {
                const parsed = parsePullRequestSummary(item);
                if (parsed) pulls.push(parsed);
            }
            path = nextPagePath(response.headers?.get('link') ?? null);
        }
        return pulls;
    }

    async getPullRequest(number: number): Promise<GitHubPullRequestSummary> {
        const value = await this.json(
            'GET',
            this.repoPath(`/pulls/${number}`),
            (body) => body
        );
        const parsed = parsePullRequestSummary(value);
        if (!parsed) {
            throw new Error(`GitHub returned no pull request #${number}.`);
        }
        return parsed;
    }

    async branchExists(branch: string): Promise<boolean> {
        try {
            await this.request('GET', this.refPath(branch));
            return true;
        } catch (error: unknown) {
            if (error instanceof GitHubApiError && error.status === 404) {
                return false;
            }
            throw error;
        }
    }

    async getBranchHead(branch: string): Promise<string> {
        const value = await this.json(
            'GET',
            this.refPath(branch),
            (body) => body
        );
        if (!isRecord(value) || !isRecord(value.object)) {
            throw new Error(`GitHub returned no head for branch ${branch}.`);
        }
        return requireString(value.object, 'sha', 'the branch');
    }

    /** Resolve any ref (branch, tag, or commit SHA) to its full commit SHA. */
    async getCommitSha(ref: string): Promise<string> {
        const response = await this.request(
            'GET',
            this.repoPath(`/commits/${encodePath(ref)}`),
            { accept: 'application/vnd.github.sha' }
        );
        const sha = (await response.text()).trim();
        if (!sha) {
            throw new Error(`GitHub returned no commit SHA for ${ref}.`);
        }
        return sha;
    }

    async createBranch(branch: string, fromSha: string): Promise<void> {
        await this.request('POST', this.repoPath('/git/refs'), {
            body: { ref: `refs/heads/${branch}`, sha: fromSha }
        });
    }

    async updateBranch(branch: string, sha: string): Promise<void> {
        await this.request('PATCH', this.refsPath(branch), {
            body: { sha, force: false }
        });
    }

    async getCommitTree(commitSha: string): Promise<string> {
        const value = await this.json(
            'GET',
            this.repoPath(`/git/commits/${commitSha}`),
            (body) => body
        );
        if (!isRecord(value) || !isRecord(value.tree)) {
            throw new Error('GitHub returned a commit without a tree.');
        }
        return requireString(value.tree, 'sha', 'the commit');
    }

    async getTree(ref: string, recursive = true): Promise<GitHubTree> {
        const suffix = recursive ? '?recursive=1' : '';
        const value = await this.json(
            'GET',
            this.repoPath(`/git/trees/${encodePath(ref)}${suffix}`),
            (body) => body
        );
        if (!isRecord(value) || !Array.isArray(value.tree)) {
            throw new Error('GitHub returned no file tree.');
        }
        const entries: GitHubTreeEntry[] = [];
        for (const item of value.tree) {
            if (!isRecord(item)) continue;
            const path = item.path;
            const sha = item.sha;
            const type = item.type;
            if (typeof path !== 'string' || typeof sha !== 'string') continue;
            if (type !== 'blob' && type !== 'tree') continue;
            entries.push({
                path,
                sha,
                type,
                size: typeof item.size === 'number' ? item.size : 0
            });
        }
        return {
            sha: typeof value.sha === 'string' ? value.sha : '',
            entries,
            truncated: value.truncated === true
        };
    }

    /** List a single directory via the Contents API (used for truncated trees). */
    async listDirectory(
        path: string,
        ref: string
    ): Promise<GitHubDirectoryEntry[]> {
        const clean = path.replace(/^\/+|\/+$/g, '');
        const apiPath = clean
            ? `/contents/${encodePath(clean)}?ref=${encodeURIComponent(ref)}`
            : `/contents?ref=${encodeURIComponent(ref)}`;
        const value = await this.json('GET', this.repoPath(apiPath), (b) => b);
        if (!Array.isArray(value)) {
            throw new Error(
                `GitHub returned no directory listing for ${path}.`
            );
        }
        const entries: GitHubDirectoryEntry[] = [];
        for (const item of value) {
            if (!isRecord(item)) continue;
            const name = item.name;
            const itemPath = item.path;
            const sha = item.sha;
            const type = item.type;
            if (
                typeof name !== 'string' ||
                typeof itemPath !== 'string' ||
                typeof sha !== 'string'
            ) {
                continue;
            }
            if (type !== 'file' && type !== 'dir') continue;
            entries.push({
                name,
                path: itemPath,
                type,
                sha,
                size: typeof item.size === 'number' ? item.size : 0
            });
        }
        return entries;
    }

    /** The file's bytes at `ref`, read through the raw contents API endpoint. */
    async getFileBytes(path: string, ref: string): Promise<Uint8Array> {
        const response = await this.request(
            'GET',
            this.repoPath(
                `/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`
            ),
            { accept: 'application/vnd.github.raw' }
        );
        return new Uint8Array(await response.arrayBuffer());
    }

    /**
     * The file's bytes from raw.githubusercontent.com (public repos only).
     * Uses zero REST API rate-limit quota and sends no custom headers to avoid
     * CORS preflight requests.
     */
    async getFileBytesRaw(path: string, ref: string): Promise<Uint8Array> {
        const url = `${RAW_BASE}/${encodeURIComponent(this.owner)}/${encodeURIComponent(
            this.repo
        )}/${encodePath(ref)}/${encodePath(path)}`;
        const response = await withRawRequestSlot(() =>
            fetch(url, { mode: 'cors' })
        );
        if (!response.ok) {
            throw new GitHubApiError(
                response.status,
                `GitHub raw fetch failed (${response.status}) for ${path}.`
            );
        }
        return new Uint8Array(await response.arrayBuffer());
    }

    async createBlob(bytes: Uint8Array): Promise<string> {
        const value = await this.json(
            'POST',
            this.repoPath('/git/blobs'),
            (body) => body,
            { content: bytesToBase64(bytes), encoding: 'base64' }
        );
        if (!isRecord(value)) {
            throw new Error('GitHub returned no blob for the uploaded file.');
        }
        return requireString(value, 'sha', 'the new blob');
    }

    /**
     * A tree with `baseTree` as its parent. Text files may pass inline
     * `content` to avoid per-file `createBlob` calls; a null `sha` deletes
     * that path.
     */
    async createTree(
        baseTree: string,
        entries: GitHubTreeWriteEntry[]
    ): Promise<string> {
        const tree = entries.map((entry) =>
            'content' in entry
                ? {
                      path: entry.path,
                      mode: '100644',
                      type: 'blob',
                      content: entry.content
                  }
                : {
                      path: entry.path,
                      mode: '100644',
                      type: 'blob',
                      sha: entry.sha
                  }
        );
        const value = await this.json(
            'POST',
            this.repoPath('/git/trees'),
            (body) => body,
            { base_tree: baseTree, tree }
        );
        if (!isRecord(value)) {
            throw new Error('GitHub returned no tree for the commit.');
        }
        return requireString(value, 'sha', 'the new tree');
    }

    async createCommit(
        message: string,
        treeSha: string,
        parentShas: string[]
    ): Promise<string> {
        const value = await this.json(
            'POST',
            this.repoPath('/git/commits'),
            (body) => body,
            { message, tree: treeSha, parents: parentShas }
        );
        if (!isRecord(value)) {
            throw new Error('GitHub returned no commit.');
        }
        return requireString(value, 'sha', 'the new commit');
    }

    async findOpenPullRequest(
        branch: string,
        headOwner = this.owner
    ): Promise<GitHubPullRequestInfo | null> {
        const query = new URLSearchParams({
            state: 'open',
            head: `${headOwner}:${branch}`,
            per_page: '1'
        });
        const value = await this.json(
            'GET',
            this.repoPath(`/pulls?${query.toString()}`),
            (body) => body
        );
        if (!Array.isArray(value) || value.length === 0) return null;
        const first: unknown = value[0];
        if (!isRecord(first)) return null;
        const number = first.number;
        const url = first.html_url;
        if (typeof number !== 'number' || typeof url !== 'string') return null;
        return { number, url };
    }

    async createPullRequest(options: {
        title: string;
        body: string;
        head: string;
        base: string;
        draft?: boolean;
    }): Promise<GitHubPullRequestInfo> {
        const value = await this.json(
            'POST',
            this.repoPath('/pulls'),
            (body) => body,
            options
        );
        if (!isRecord(value)) {
            throw new Error('GitHub returned no pull request.');
        }
        const number = value.number;
        const url = value.html_url;
        if (typeof number !== 'number' || typeof url !== 'string') {
            throw new Error('GitHub returned no pull request.');
        }
        return { number, url };
    }

    /**
     * Fork this repository server-side into the signed-in user's account
     * (or return the existing fork). Nothing is downloaded to the browser.
     */
    async forkRepository(): Promise<{
        owner: string;
        repo: string;
        defaultBranch: string;
    }> {
        const value = await this.json(
            'POST',
            this.repoPath('/forks'),
            (body) => body,
            {}
        );
        if (!isRecord(value) || !isRecord(value.owner)) {
            throw new Error('GitHub returned no fork record.');
        }
        return {
            owner: requireString(value.owner, 'login', 'the fork'),
            repo: requireString(value, 'name', 'the fork'),
            defaultBranch: requireString(value, 'default_branch', 'the fork')
        };
    }

    /**
     * Wait for a newly created fork's branch ref to finish initializing
     * server-side, returning its head commit SHA.
     */
    async waitForBranch(
        branch: string,
        maxAttempts = 10,
        delayMs = 1000
    ): Promise<string> {
        let lastError: unknown;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            try {
                return await this.getBranchHead(branch);
            } catch (error: unknown) {
                lastError = error;
                if (
                    !(error instanceof GitHubApiError) ||
                    (error.status !== 404 && error.status !== 409)
                ) {
                    throw error;
                }
                if (attempt + 1 < maxAttempts) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, delayMs)
                    );
                }
            }
        }
        throw (
            lastError ??
            new Error(
                `Fork ${this.repository} took too long to finish initializing.`
            )
        );
    }

    /**
     * Sync an existing fork's branch with its upstream repository server-side.
     * Returns true if synced or already up to date, false if merge conflicted.
     */
    async mergeUpstream(branch: string): Promise<boolean> {
        try {
            await this.request('POST', this.repoPath('/merge-upstream'), {
                body: { branch }
            });
            return true;
        } catch (error: unknown) {
            if (
                error instanceof GitHubApiError &&
                (error.status === 409 || error.status === 422)
            ) {
                return false;
            }
            throw error;
        }
    }
}
