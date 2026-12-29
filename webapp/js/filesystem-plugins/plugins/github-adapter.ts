// File access for the GitHub plugin.
//
// Paths carry the repository and an optional ref, so every repository+ref has
// its own folder and document key:
//   `/owner/repo/path/inside/repo` (default / active branch)
//   `/owner/repo@branch:feature%2Fbold/path/inside/repo`
//   `/owner/repo@pr:42/path/inside/repo`
//   `/owner/repo@tag:v1.2.0/path/inside/repo`
//   `/owner/repo@commit:a1b2c3d/path/inside/repo`
//
// Public repositories read file contents from raw.githubusercontent.com (zero
// REST API quota) and fall back to api.github.com/contents for private repos
// or when raw fails. Writes buffer in memory and become one atomic commit via
// inline git trees (avoiding per-file createBlob storms on UFOs and packages).

import { Logger } from '../../logger';
import type { FileInfo, FileSystemAdapter } from '../../file-system-adapter';
import { resolveRelativePath } from '../../relative-path';
import {
    currentGitHubRateLimit,
    GitHubApiError,
    GitHubClient,
    GitHubRateLimitError,
    type GitHubPullRequestSummary,
    type GitHubRepositoryInfo,
    type GitHubTreeEntry,
    type GitHubTreeWriteEntry
} from '../../github/github-client';
import {
    formatGitHubRepoPrefix,
    parseGitHubAdapterPath,
    readBranch,
    repositoryLabel,
    sameRepository,
    writeAccessRefusal,
    type GitHubCredential,
    type GitHubRef,
    type GitHubRepository,
    type GitHubRepositorySpec
} from '../../github/github-session';

const console = new Logger('GitHubPlugins');

export function findGitHubRepository(
    repositories: readonly GitHubRepository[],
    spec: GitHubRepositorySpec
): GitHubRepository | null {
    return repositories.find((entry) => sameRepository(entry, spec)) ?? null;
}

/** Keep a UFO's files in memory, but do not grow without a limit. */
const MAX_BLOB_CACHE_BYTES = 64 * 1024 * 1024;

/** Working branches are `counterpunch-1` … `counterpunch-N`. */
const MAX_WORKING_BRANCH_NUMBER = 50;

/** Safe batch limits for inline `POST /git/trees` payloads. */
const MAX_TREE_CHUNK_BYTES = 5 * 1024 * 1024;
const MAX_TREE_CHUNK_ENTRIES = 1500;

/** State the plugin fills in; the adapter reads it on every call. */
export type GitHubAdapterState = {
    credential: GitHubCredential | null;
    repositories: GitHubRepository[];
    /**
     * Resolves once the stored login and repositories are read. A window
     * reads and saves without having listed anything first.
     */
    load: () => Promise<void>;
    /**
     * Optional override for tests or environments that want to disable
     * raw.githubusercontent.com and force API `/contents` reads.
     */
    preferApiContents?: boolean;
};

export type GitHubCommitResult = {
    branch: string;
    commitSha: string;
    files: number;
    deleted: number;
    owner: string;
    repo: string;
};

export type GitHubPullRequestResult = {
    number: number;
    url: string;
    created: boolean;
};

export type GitHubCommitTarget = {
    /** Repository to push the commit to (may be a fork). */
    owner: string;
    repo: string;
    /** Branch on `owner/repo` to commit onto. */
    branch: string;
};

/** Thrown when `updateBranch` fails because the remote branch moved (HTTP 422). */
export class GitHubConflictError extends GitHubApiError {
    readonly branch: string;

    constructor(branch: string, message: string) {
        super(422, message);
        this.name = 'GitHubConflictError';
        this.branch = branch;
    }
}

type Pending = {
    spec: GitHubRepositorySpec;
    ref: GitHubRef | null;
    /** Files written in the current save, by path inside the repository. */
    writes: Map<string, Uint8Array>;
    /** Files removed in the current save, by path inside the repository. */
    deletes: Set<string>;
};

export type ResolvedGitHubContext = {
    /** Repository named in the adapter path. */
    spec: GitHubRepositorySpec;
    /** Stored repository record, if it was added to the launcher. */
    stored: GitHubRepository | null;
    /** Explicit ref from the path, or null for the repository's default/active branch. */
    pathRef: GitHubRef | null;
    /** Repository where the git tree and blobs actually live (differs for fork PRs). */
    sourceSpec: GitHubRepositorySpec;
    /** Git ref passed to api.github.com (`getTree`, `/contents`). */
    gitRef: string;
    /** Ref segment passed to raw.githubusercontent.com (`refs/heads/...`, `refs/tags/...`, or SHA). */
    rawRef: string;
    /** Whether the source repository is known to be private. */
    isPrivate: boolean;
    /** Pull request metadata when `pathRef.kind === 'pr'`. */
    pullRequest: GitHubPullRequestSummary | null;
    /** Normalized path inside the repository. */
    relative: string;
    /** Adapter prefix (`/owner/repo` or `/owner/repo@ref`). */
    prefix: string;
};

type CachedTree =
    | { truncated: false; files: Map<string, GitHubTreeEntry> }
    | { truncated: true; dirs: Map<string, Map<string, FileInfo>> };

function isGitHubApiError(error: unknown): error is GitHubApiError {
    return error instanceof GitHubApiError;
}

function isDeletion(entry: GitHubTreeWriteEntry): boolean {
    return 'sha' in entry && entry.sha === null;
}

function repositoryKey(spec: GitHubRepositorySpec): string {
    return `${spec.owner}/${spec.repo}`.toLowerCase();
}

function pendingKey(spec: GitHubRepositorySpec, ref: GitHubRef | null): string {
    return formatGitHubRepoPrefix(spec, ref).toLowerCase();
}

function decodeUtf8Text(bytes: Uint8Array): string | null {
    // Reject NUL bytes (binary files like TTF/PNG/ZIP) before decoding.
    for (let i = 0; i < bytes.length; i += 1) {
        if (bytes[i] === 0) return null;
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
}

export class GitHubAdapter implements FileSystemAdapter {
    private readonly state: GitHubAdapterState;
    private trees = new Map<string, CachedTree>();
    private repoInfoCache = new Map<string, GitHubRepositoryInfo>();
    private prCache = new Map<string, GitHubPullRequestSummary>();
    private latestCommitShas = new Map<string, string>();
    private rawDisabledRepos = new Set<string>();
    private blobCache = new Map<string, Uint8Array>();
    private blobCacheBytes = 0;
    private readonly pending = new Map<string, Pending>();

    constructor(state: GitHubAdapterState) {
        this.state = state;
    }

    /** The folder of a repository, e.g. `/owner/repo` or `/owner/repo@pr:42`. */
    static repoPrefix(
        spec: GitHubRepositorySpec,
        ref?: GitHubRef | null
    ): string {
        return formatGitHubRepoPrefix(spec, ref);
    }

    /** Drop cached trees/PRs for a repository (e.g. after a commit or branch switch). */
    forget(spec: GitHubRepositorySpec): void {
        const key = repositoryKey(spec);
        for (const treeKey of [...this.trees.keys()]) {
            if (treeKey.startsWith(`${key}@`)) this.trees.delete(treeKey);
        }
        for (const prKey of [...this.prCache.keys()]) {
            if (prKey.startsWith(`${key}#`)) this.prCache.delete(prKey);
        }
        for (const shaKey of [...this.latestCommitShas.keys()]) {
            if (shaKey.startsWith(`${key}@`)) {
                this.latestCommitShas.delete(shaKey);
            }
        }
    }

    /** Discard buffered writes and deletes (e.g. when a save is cancelled). */
    discardPending(spec?: GitHubRepositorySpec, ref?: GitHubRef | null): void {
        if (!spec) {
            this.pending.clear();
            return;
        }
        if (ref !== undefined) {
            this.pending.delete(pendingKey(spec, ref));
            return;
        }
        const key = repositoryKey(spec);
        for (const [entryKey, entry] of [...this.pending.entries()]) {
            if (repositoryKey(entry.spec) === key) {
                this.pending.delete(entryKey);
            }
        }
    }

    /** Repositories (and refs) with writes or deletes waiting for `commit`. */
    pendingTargets(): Array<{
        spec: GitHubRepositorySpec;
        ref: GitHubRef | null;
    }> {
        return [...this.pending.values()]
            .filter((entry) => entry.writes.size > 0 || entry.deletes.size > 0)
            .map((entry) => ({ spec: entry.spec, ref: entry.ref }));
    }

    /** Repositories with writes or deletes waiting for `commit`. */
    pendingRepositories(): GitHubRepositorySpec[] {
        return this.pendingTargets().map((entry) => entry.spec);
    }

    /** Create a GitHubClient (token is optional for public reads). */
    client(
        spec: GitHubRepositorySpec,
        options: { requireAuth?: boolean } = {}
    ): GitHubClient {
        const token = this.state.credential?.token ?? null;
        if (options.requireAuth && !token) {
            throw new Error('Connect GitHub first.');
        }
        return new GitHubClient({ token, owner: spec.owner, repo: spec.repo });
    }

    private findRepository(
        spec: GitHubRepositorySpec
    ): GitHubRepository | null {
        return findGitHubRepository(this.state.repositories, spec);
    }

    private async getRepoInfo(
        spec: GitHubRepositorySpec
    ): Promise<GitHubRepositoryInfo> {
        const key = repositoryKey(spec);
        const cached = this.repoInfoCache.get(key);
        if (cached) return cached;
        const info = await this.client(spec).getRepository();
        this.repoInfoCache.set(key, info);
        return info;
    }

    private async getPullRequestInfo(
        spec: GitHubRepositorySpec,
        number: number
    ): Promise<GitHubPullRequestSummary> {
        const key = `${repositoryKey(spec)}#${number}`;
        const cached = this.prCache.get(key);
        if (cached) return cached;
        const pr = await this.client(spec).getPullRequest(number);
        this.prCache.set(key, pr);
        return pr;
    }

    /** Resolve an adapter path into its full GitHub repository + ref context. */
    async resolvePath(path: string): Promise<ResolvedGitHubContext> {
        await this.state.load();
        const parsed = parseGitHubAdapterPath(path);
        if (!parsed) {
            throw new Error(
                'Choose a folder inside a repository. GitHub paths start with /owner/repo.'
            );
        }
        const spec: GitHubRepositorySpec = {
            owner: parsed.owner,
            repo: parsed.repo
        };
        const stored = this.findRepository(spec);
        let sourceSpec = spec;
        let gitRef: string;
        let rawRef: string;
        let isPrivate = stored?.private === true;
        let pullRequest: GitHubPullRequestSummary | null = null;

        if (!parsed.ref) {
            if (stored) {
                gitRef = readBranch(stored);
            } else {
                const info = await this.getRepoInfo(spec);
                gitRef = info.defaultBranch;
                isPrivate = info.private;
            }
            const knownSha = this.latestCommitShas.get(
                `${repositoryKey(sourceSpec)}@${gitRef}`
            );
            rawRef = knownSha ?? `refs/heads/${gitRef}`;
        } else if (parsed.ref.kind === 'branch') {
            gitRef = parsed.ref.name;
            const knownSha = this.latestCommitShas.get(
                `${repositoryKey(sourceSpec)}@${gitRef}`
            );
            rawRef = knownSha ?? `refs/heads/${gitRef}`;
        } else if (parsed.ref.kind === 'tag') {
            gitRef = parsed.ref.name;
            rawRef = `refs/tags/${parsed.ref.name}`;
        } else if (parsed.ref.kind === 'commit') {
            gitRef = parsed.ref.sha;
            rawRef = parsed.ref.sha;
        } else {
            // Pull request (same-repo or cross-repo fork).
            pullRequest = await this.getPullRequestInfo(
                spec,
                parsed.ref.number
            );
            if (pullRequest.headOwner && pullRequest.headRepo) {
                sourceSpec = {
                    owner: pullRequest.headOwner,
                    repo: pullRequest.headRepo
                };
            }
            const knownSha = this.latestCommitShas.get(
                `${repositoryKey(sourceSpec)}@${pullRequest.headRef}`
            );
            gitRef = knownSha ?? pullRequest.headSha;
            rawRef = gitRef;
        }

        if (!isPrivate) {
            const cachedInfo = this.repoInfoCache.get(
                repositoryKey(sourceSpec)
            );
            if (cachedInfo?.private) isPrivate = true;
        }

        return {
            spec,
            stored,
            pathRef: parsed.ref,
            sourceSpec,
            gitRef,
            rawRef,
            isPrivate,
            pullRequest,
            relative: parsed.relative,
            prefix: parsed.prefix
        };
    }

    private pendingFor(
        spec: GitHubRepositorySpec,
        ref: GitHubRef | null
    ): Pending {
        const key = pendingKey(spec, ref);
        let entry = this.pending.get(key);
        if (!entry) {
            entry = { spec, ref, writes: new Map(), deletes: new Set() };
            this.pending.set(key, entry);
        }
        return entry;
    }

    private getPending(
        spec: GitHubRepositorySpec,
        ref: GitHubRef | null
    ): Pending | undefined {
        return this.pending.get(pendingKey(spec, ref));
    }

    private adapterPath(prefix: string, relative: string): string {
        return relative ? `${prefix}/${relative}` : prefix;
    }

    private async loadTree(ctx: ResolvedGitHubContext): Promise<CachedTree> {
        const treeKey = `${repositoryKey(ctx.sourceSpec)}@${ctx.gitRef}`;
        const cached = this.trees.get(treeKey);
        if (cached) return cached;
        const tree = await this.client(ctx.sourceSpec).getTree(ctx.gitRef);
        if (tree.truncated) {
            console.log(
                `Tree for ${repositoryLabel(ctx.sourceSpec)}@${ctx.gitRef} is truncated; falling back to per-directory listing.`
            );
            const fallback: CachedTree = { truncated: true, dirs: new Map() };
            this.trees.set(treeKey, fallback);
            return fallback;
        }
        const files = new Map<string, GitHubTreeEntry>();
        for (const entry of tree.entries) {
            if (entry.type === 'blob') files.set(entry.path, entry);
        }
        console.log(
            `Loaded ${files.size} files from ${repositoryLabel(ctx.sourceSpec)}@${ctx.gitRef}`
        );
        const result: CachedTree = { truncated: false, files };
        this.trees.set(treeKey, result);
        return result;
    }

    /** Files as the user sees them (when the tree is not truncated). */
    private async visibleFiles(
        ctx: ResolvedGitHubContext
    ): Promise<Map<string, number> | null> {
        const tree = await this.loadTree(ctx);
        if (tree.truncated) return null;
        const pending = this.getPending(ctx.spec, ctx.pathRef);
        const files = new Map<string, number>();
        for (const [path, entry] of tree.files) {
            if (!pending?.deletes.has(path)) files.set(path, entry.size);
        }
        for (const [path, bytes] of pending?.writes ?? []) {
            files.set(path, bytes.length);
        }
        return files;
    }

    /** Repository paths of the file, or every file below the folder. */
    private async pathsUnder(
        ctx: ResolvedGitHubContext,
        relative: string
    ): Promise<string[]> {
        const files = await this.visibleFiles(ctx);
        const prefix = relative ? `${relative}/` : '';
        if (files) {
            return [...files.keys()].filter(
                (path) =>
                    path === relative || (prefix && path.startsWith(prefix))
            );
        }
        // Truncated tree: recursively list directory via Contents API.
        const found: string[] = [];
        const walk = async (dir: string): Promise<void> => {
            const entries = await this.client(ctx.sourceSpec).listDirectory(
                dir,
                ctx.gitRef
            );
            for (const entry of entries) {
                if (entry.type === 'dir') {
                    await walk(entry.path);
                } else {
                    found.push(entry.path);
                }
            }
        };
        await walk(relative);
        return found;
    }

    /**
     * `/` holds the owners of the added repositories and `/owner` holds that
     * owner's added repositories. Deeper paths are inside a repository.
     */
    private shallowEntries(path: string): Record<string, FileInfo> | null {
        const segments = path.split('/').filter(Boolean);
        if (segments.length >= 2) return null;
        const folder = (itemPath: string): FileInfo => ({
            path: itemPath,
            is_dir: true,
            size: 0,
            mtime: ''
        });
        const items: Record<string, FileInfo> = {};
        for (const repository of this.state.repositories) {
            if (segments.length === 0) {
                items[repository.owner] = folder(`/${repository.owner}`);
            } else if (
                repository.owner.toLowerCase() === segments[0].toLowerCase()
            ) {
                items[repository.repo] = folder(
                    GitHubAdapter.repoPrefix(repository)
                );
            }
        }
        return items;
    }

    async scanDirectory(path: string): Promise<Record<string, FileInfo>> {
        await this.state.load();
        const shallow = this.shallowEntries(path);
        if (shallow) return shallow;
        const ctx = await this.resolvePath(path);
        const tree = await this.loadTree(ctx);
        if (tree.truncated) {
            return this.scanTruncatedDirectory(ctx, tree);
        }
        const files = (await this.visibleFiles(ctx))!;
        const base = ctx.relative ? `${ctx.relative.replace(/\/+$/, '')}/` : '';
        const items: Record<string, FileInfo> = {};
        for (const [filePath, size] of files) {
            if (!filePath.startsWith(base)) continue;
            const rest = filePath.slice(base.length);
            if (!rest) continue;
            const slash = rest.indexOf('/');
            const name = slash === -1 ? rest : rest.slice(0, slash);
            if (items[name]) continue;
            const isDir = slash !== -1;
            items[name] = {
                path: this.adapterPath(ctx.prefix, `${base}${name}`),
                is_dir: isDir,
                size: isDir ? 0 : size,
                mtime: ''
            };
        }
        return items;
    }

    private async scanTruncatedDirectory(
        ctx: ResolvedGitHubContext,
        tree: Extract<CachedTree, { truncated: true }>
    ): Promise<Record<string, FileInfo>> {
        const dirKey = ctx.relative.replace(/\/+$/, '');
        let cached = tree.dirs.get(dirKey);
        if (!cached) {
            const entries = await this.client(ctx.sourceSpec).listDirectory(
                dirKey,
                ctx.gitRef
            );
            cached = new Map<string, FileInfo>();
            for (const entry of entries) {
                cached.set(entry.name, {
                    path: this.adapterPath(ctx.prefix, entry.path),
                    is_dir: entry.type === 'dir',
                    size: entry.type === 'dir' ? 0 : entry.size,
                    mtime: ''
                });
            }
            tree.dirs.set(dirKey, cached);
        }
        const items: Record<string, FileInfo> = {};
        const pending = this.getPending(ctx.spec, ctx.pathRef);
        const base = dirKey ? `${dirKey}/` : '';
        for (const [name, info] of cached) {
            const rel = `${base}${name}`;
            if (!info.is_dir && pending?.deletes.has(rel)) continue;
            items[name] = info;
        }
        for (const [rel, bytes] of pending?.writes ?? []) {
            if (!rel.startsWith(base)) continue;
            const rest = rel.slice(base.length);
            if (!rest) continue;
            const slash = rest.indexOf('/');
            const name = slash === -1 ? rest : rest.slice(0, slash);
            const isDir = slash !== -1;
            items[name] = {
                path: this.adapterPath(ctx.prefix, `${base}${name}`),
                is_dir: isDir,
                size: isDir ? 0 : bytes.length,
                mtime: ''
            };
        }
        return items;
    }

    /** Every file path in a repository (optionally at a specific ref). */
    async filePaths(
        spec: GitHubRepositorySpec,
        ref?: GitHubRef | null
    ): Promise<string[]> {
        await this.state.load();
        const ctx = await this.resolvePath(
            formatGitHubRepoPrefix(spec, ref ?? null)
        );
        const files = await this.visibleFiles(ctx);
        if (!files) {
            throw new Error(
                `${repositoryLabel(spec)} has too many files to list all at once. Paste a direct folder or font URL instead.`
            );
        }
        return [...files.keys()];
    }

    /**
     * Whether file reads for `ctx` will use `raw.githubusercontent.com`
     * (0 REST API calls) or `api.github.com/contents` (1 API call per file).
     */
    private willUseRawContents(ctx: ResolvedGitHubContext): boolean {
        if (this.state.preferApiContents) return false;
        if (ctx.isPrivate) return false;
        return !this.rawDisabledRepos.has(repositoryKey(ctx.sourceSpec));
    }

    /**
     * Pre-flight rate-limit check before reading a multi-file source (.ufo,
     * .designspace, .glyphspackage). When reads use raw.githubusercontent.com
     * this is a no-op (0 REST calls needed). When reads must use the REST API,
     * it counts uncached files and throws `GitHubRateLimitError` before
     * starting if remaining hourly quota is insufficient.
     */
    async checkRateLimitForFiles(folderPaths: string[]): Promise<void> {
        if (folderPaths.length === 0) return;
        const firstCtx = await this.resolvePath(folderPaths[0]);
        if (this.willUseRawContents(firstCtx)) return;

        const tree = await this.loadTree(firstCtx);
        let neededApiReads = 0;
        if (!tree.truncated) {
            for (const filePath of folderPaths) {
                const parsed = parseGitHubAdapterPath(filePath);
                if (!parsed) continue;
                const entry = tree.files.get(parsed.relative);
                if (entry && this.blobCache.has(entry.sha)) continue;
                neededApiReads += 1;
            }
        } else {
            neededApiReads = folderPaths.length;
        }
        if (neededApiReads === 0) return;

        let rateLimit = currentGitHubRateLimit();
        if (!rateLimit) {
            try {
                rateLimit = await this.client(
                    firstCtx.sourceSpec
                ).getRateLimit();
            } catch {
                // If /rate_limit itself fails, proceed and let real errors surface.
                return;
            }
        }
        if (neededApiReads > rateLimit.remaining) {
            const when =
                rateLimit.resetAt > 0
                    ? new Date(rateLimit.resetAt * 1000).toLocaleTimeString()
                    : 'shortly';
            const message = rateLimit.authenticated
                ? `Opening this font requires ${neededApiReads} GitHub API reads, but only ${rateLimit.remaining} remain in your hourly quota (resets at ${when}).`
                : `Opening this font requires ${neededApiReads} GitHub API reads, but only ${rateLimit.remaining} of ${rateLimit.limit} anonymous reads remain (resets at ${when}). Sign in to GitHub to raise the limit to 5,000 requests/hour.`;
            throw new GitHubRateLimitError({
                status: 403,
                message,
                limit: rateLimit.limit,
                remaining: rateLimit.remaining,
                resetAt: rateLimit.resetAt || null,
                authenticated: rateLimit.authenticated,
                secondary: false
            });
        }
    }

    /** Never leads into another repository. */
    async readNearby(
        folder: string,
        relativePath: string
    ): Promise<string | Uint8Array | null> {
        try {
            const ctx = await this.resolvePath(folder);
            const relative = resolveRelativePath(ctx.relative, relativePath);
            if (!relative) return null;
            const path = this.adapterPath(ctx.prefix, relative);
            // A failed read would switch from raw contents to GitHub’s API.
            return (await this.fileExists(path))
                ? await this.readFile(path)
                : null;
        } catch {
            return null;
        }
    }

    async readFile(path: string): Promise<string | Uint8Array> {
        const ctx = await this.resolvePath(path);
        const pending = this.getPending(ctx.spec, ctx.pathRef);
        const pendingWrite = pending?.writes.get(ctx.relative);
        if (pendingWrite) return pendingWrite;
        if (pending?.deletes.has(ctx.relative)) {
            throw new Error(
                `${ctx.relative} is not in ${repositoryLabel(ctx.sourceSpec)} on ${ctx.gitRef}.`
            );
        }
        return this.readRepoFile(ctx, ctx.relative);
    }

    private async readRepoFile(
        ctx: ResolvedGitHubContext,
        relative: string
    ): Promise<Uint8Array> {
        const tree = await this.loadTree(ctx);
        let blobSha: string | null = null;
        if (!tree.truncated) {
            const entry = tree.files.get(relative);
            if (!entry) {
                throw new Error(
                    `${relative} is not in ${repositoryLabel(ctx.sourceSpec)} on ${ctx.gitRef}.`
                );
            }
            blobSha = entry.sha;
            const cached = this.blobCache.get(blobSha);
            if (cached) return cached;
        }

        const sourceClient = this.client(ctx.sourceSpec);
        let bytes: Uint8Array;
        if (this.willUseRawContents(ctx)) {
            try {
                bytes = await sourceClient.getFileBytesRaw(
                    relative,
                    ctx.rawRef
                );
            } catch (error: unknown) {
                // Fall back to the REST Contents API (e.g., private repo not
                // yet flagged private, or raw.githubusercontent.com blocked).
                console.warn(
                    `Raw fetch failed for ${repositoryLabel(ctx.sourceSpec)}/${relative}; falling back to GitHub API.`,
                    error
                );
                this.rawDisabledRepos.add(repositoryKey(ctx.sourceSpec));
                bytes = await sourceClient.getFileBytes(relative, ctx.gitRef);
            }
        } else {
            bytes = await sourceClient.getFileBytes(relative, ctx.gitRef);
        }

        if (blobSha) this.cacheBlob(blobSha, bytes);
        return bytes;
    }

    private cacheBlob(sha: string, bytes: Uint8Array): void {
        if (bytes.length > MAX_BLOB_CACHE_BYTES) return;
        if (this.blobCacheBytes + bytes.length > MAX_BLOB_CACHE_BYTES) {
            this.blobCache.clear();
            this.blobCacheBytes = 0;
        }
        this.blobCache.set(sha, bytes);
        this.blobCacheBytes += bytes.length;
    }

    async writeFile(path: string, content: string | Uint8Array): Promise<void> {
        await this.state.load();
        const parsed = parseGitHubAdapterPath(path);
        if (!parsed) {
            throw new Error(
                'Choose a folder inside a repository. GitHub paths start with /owner/repo.'
            );
        }
        if (!parsed.relative) {
            throw new Error(
                'Choose a folder inside the repository to save in.'
            );
        }
        const pending = this.pendingFor(
            { owner: parsed.owner, repo: parsed.repo },
            parsed.ref
        );
        pending.writes.set(
            parsed.relative,
            typeof content === 'string'
                ? new TextEncoder().encode(content)
                : content
        );
        pending.deletes.delete(parsed.relative);
    }

    async createFolder(path: string): Promise<void> {
        // Git stores no empty folders: a folder exists once it holds a file.
        await this.state.load();
        if (!parseGitHubAdapterPath(path)) {
            throw new Error(
                'Choose a folder inside a repository. GitHub paths start with /owner/repo.'
            );
        }
    }

    async deleteItem(path: string, isDir: boolean): Promise<void> {
        const ctx = await this.resolvePath(path);
        const targets = isDir
            ? await this.pathsUnder(ctx, ctx.relative)
            : [ctx.relative];
        const pending = this.pendingFor(ctx.spec, ctx.pathRef);
        for (const target of targets) {
            pending.writes.delete(target);
            pending.deletes.add(target);
        }
    }

    async renameItem(
        oldPath: string,
        newName: string,
        isDir: boolean
    ): Promise<void> {
        const ctx = await this.resolvePath(oldPath);
        const parent = ctx.relative.includes('/')
            ? ctx.relative.slice(0, ctx.relative.lastIndexOf('/'))
            : '';
        const target = parent ? `${parent}/${newName}` : newName;
        const sources = isDir
            ? await this.pathsUnder(ctx, ctx.relative)
            : [ctx.relative];
        const pending = this.pendingFor(ctx.spec, ctx.pathRef);
        for (const source of sources) {
            const bytes =
                pending.writes.get(source) ??
                (await this.readRepoFile(ctx, source));
            const moved = `${target}${source.slice(ctx.relative.length)}`;
            pending.writes.set(moved, bytes);
            pending.writes.delete(source);
            pending.deletes.add(source);
        }
    }

    async fileExists(path: string): Promise<boolean> {
        await this.state.load();
        const shallow = this.shallowEntries(path);
        if (shallow) {
            return (
                path.split('/').filter(Boolean).length === 0 ||
                Object.keys(shallow).length > 0
            );
        }
        let ctx: ResolvedGitHubContext;
        try {
            ctx = await this.resolvePath(path);
        } catch {
            return false;
        }
        const files = await this.visibleFiles(ctx);
        if (files) {
            if (files.has(ctx.relative)) return true;
            const prefix = ctx.relative ? `${ctx.relative}/` : '';
            if (!prefix) return true;
            for (const key of files.keys()) {
                if (key.startsWith(prefix)) return true;
            }
            return false;
        }
        // Truncated tree: check parent directory listing.
        if (!ctx.relative) return true;
        const slash = ctx.relative.lastIndexOf('/');
        const parentDir = slash === -1 ? '' : ctx.relative.slice(0, slash);
        const name =
            slash === -1 ? ctx.relative : ctx.relative.slice(slash + 1);
        try {
            const listing = await this.scanDirectory(
                this.adapterPath(ctx.prefix, parentDir)
            );
            return Object.prototype.hasOwnProperty.call(listing, name);
        } catch {
            return false;
        }
    }

    /**
     * Send buffered writes and deletes as one atomic commit on `target` (or on
     * `repository.workingBranch` for legacy callers). Text files are sent
     * inline in `POST /git/trees` (chunked at 5 MiB) so saving a UFO or
     * `.glyphspackage` avoids per-file `createBlob` rate limits.
     */
    async commit(
        repository: GitHubRepository | GitHubRepositorySpec,
        message: string,
        options?: {
            ref?: GitHubRef | null;
            target?: GitHubCommitTarget;
        }
    ): Promise<GitHubCommitResult | null> {
        const ref = options?.ref ?? null;
        const target: GitHubCommitTarget = options?.target ?? {
            owner: repository.owner,
            repo: repository.repo,
            branch:
                'workingBranch' in repository && repository.workingBranch
                    ? repository.workingBranch
                    : ''
        };
        if (!target.branch) {
            throw new Error(
                `${repositoryLabel(repository)} has no target branch to commit to.`
            );
        }
        const pending = this.getPending(repository, ref);
        if (!pending || (!pending.writes.size && !pending.deletes.size)) {
            return null;
        }
        const writes = new Map(pending.writes);
        const deletes = new Set(pending.deletes);
        const targetClient = this.client(target, { requireAuth: true });

        const headSha = await targetClient.getBranchHead(target.branch);
        let baseTree = await targetClient.getCommitTree(headSha);

        const allEntries: Array<{
            entry: GitHubTreeWriteEntry;
            approxBytes: number;
        }> = [];
        for (const [path, bytes] of writes) {
            const text = decodeUtf8Text(bytes);
            if (text !== null) {
                allEntries.push({
                    entry: { path, content: text },
                    approxBytes: bytes.length + path.length + 64
                });
            } else {
                const sha = await targetClient.createBlob(bytes);
                allEntries.push({
                    entry: { path, sha },
                    approxBytes: path.length + 96
                });
            }
        }
        for (const path of deletes) {
            if (!writes.has(path)) {
                allEntries.push({
                    entry: { path, sha: null },
                    approxBytes: path.length + 64
                });
            }
        }

        // Chunk `createTree` calls to stay comfortably under request size limits.
        let chunk: GitHubTreeWriteEntry[] = [];
        let chunkBytes = 0;
        const flushChunk = async () => {
            if (chunk.length === 0) return;
            try {
                baseTree = await targetClient.createTree(baseTree, chunk);
            } catch (error: unknown) {
                // GitHub refuses to delete a file the branch doesn't have.
                // It is gone already, so go on without that deletion.
                if (
                    !isGitHubApiError(error) ||
                    error.status !== 422 ||
                    !chunk.some(isDeletion)
                )
                    throw error;
                const tree = await targetClient.getTree(baseTree);
                const present = new Set(tree.entries.map(({ path }) => path));
                const possible = chunk.filter(
                    (entry) => !isDeletion(entry) || present.has(entry.path)
                );
                if (tree.truncated || possible.length === chunk.length)
                    throw error;
                if (possible.length > 0)
                    baseTree = await targetClient.createTree(
                        baseTree,
                        possible
                    );
            }
            chunk = [];
            chunkBytes = 0;
        };
        for (const item of allEntries) {
            if (
                chunk.length > 0 &&
                (chunk.length >= MAX_TREE_CHUNK_ENTRIES ||
                    chunkBytes + item.approxBytes > MAX_TREE_CHUNK_BYTES)
            ) {
                await flushChunk();
            }
            chunk.push(item.entry);
            chunkBytes += item.approxBytes;
        }
        await flushChunk();

        const commitSha = await targetClient.createCommit(message, baseTree, [
            headSha
        ]);
        try {
            await targetClient.updateBranch(target.branch, commitSha);
        } catch (error: unknown) {
            if (isGitHubApiError(error) && error.status === 422) {
                throw new GitHubConflictError(
                    target.branch,
                    `Branch ${target.branch} on ${repositoryLabel(target)} changed on GitHub while you were editing. Save to a new branch to keep your edits.`
                );
            }
            throw error;
        }

        for (const [path, bytes] of writes) {
            if (pending.writes.get(path) === bytes) pending.writes.delete(path);
        }
        for (const path of deletes) pending.deletes.delete(path);

        this.forget(repository);
        if (!sameRepository(repository, target)) {
            this.forget(target);
        }
        this.latestCommitShas.set(
            `${repositoryKey(target)}@${target.branch}`,
            commitSha
        );

        console.log(
            `Committed ${writes.size} file(s) and removed ${deletes.size} on ${repositoryLabel(target)}@${target.branch}`
        );
        return {
            owner: target.owner,
            repo: target.repo,
            branch: target.branch,
            commitSha,
            files: writes.size,
            deleted: deletes.size
        };
    }

    /** Check whether the signed-in account can push to `spec`. */
    async canPushTo(spec: GitHubRepositorySpec): Promise<boolean> {
        try {
            const info = await this.client(spec, {
                requireAuth: true
            }).getRepository();
            this.repoInfoCache.set(repositoryKey(spec), info);
            return info.canPush;
        } catch (error: unknown) {
            if (isGitHubApiError(error) && error.status === 404) {
                return false;
            }
            throw error;
        }
    }

    /**
     * Refuse a repository the signed-in account can't push to, with an
     * explanation.
     */
    async requireWriteAccess(repository: GitHubRepositorySpec): Promise<void> {
        const canPush = await this.canPushTo(repository);
        if (!canPush) {
            throw new Error(
                writeAccessRefusal(
                    this.state.credential?.login ?? 'This account',
                    repository
                )
            );
        }
    }

    /**
     * Create a branch on `spec` from `baseRefOrSha` (either a named branch or
     * a commit SHA). If `preferredName` is given, creates that exact branch;
     * otherwise picks the first free `counterpunch-1`, `counterpunch-2`, …
     */
    async createWorkingBranch(
        spec: GitHubRepositorySpec & { baseBranch?: string },
        options?: { fromSha?: string; fromBranch?: string; branchName?: string }
    ): Promise<string> {
        const client = this.client(spec, { requireAuth: true });
        const baseSha =
            options?.fromSha ??
            (await client.getBranchHead(
                options?.fromBranch ?? spec.baseBranch ?? 'main'
            ));
        if (options?.branchName) {
            await client.createBranch(options.branchName, baseSha);
            return options.branchName;
        }
        for (let index = 1; index <= MAX_WORKING_BRANCH_NUMBER; index += 1) {
            const branch = `counterpunch-${index}`;
            try {
                await client.createBranch(branch, baseSha);
                return branch;
            } catch (error: unknown) {
                // 422: the reference already exists. Take the next number.
                if (isGitHubApiError(error) && error.status === 422) continue;
                throw error;
            }
        }
        throw new Error(
            `Could not create a working branch: counterpunch-1 to counterpunch-${MAX_WORKING_BRANCH_NUMBER} are all taken.`
        );
    }

    /**
     * Ensure a server-side fork of `upstream` exists under the signed-in user's
     * account, wait for its branch ref to initialize, and sync it with upstream.
     */
    async prepareFork(
        upstream: GitHubRepositorySpec,
        baseBranch: string
    ): Promise<{ owner: string; repo: string; baseSha: string }> {
        const upstreamClient = this.client(upstream, { requireAuth: true });
        const fork = await upstreamClient.forkRepository();
        const forkClient = this.client(fork, { requireAuth: true });
        const branchToSync = baseBranch || fork.defaultBranch;
        let baseSha = await forkClient.waitForBranch(branchToSync);
        // Sync an existing fork server-side so the PR starts from upstream HEAD.
        const synced = await forkClient.mergeUpstream(branchToSync);
        if (synced) {
            baseSha = await forkClient.getBranchHead(branchToSync);
        }
        return { owner: fork.owner, repo: fork.repo, baseSha };
    }

    /** The open pull request for a branch, created when missing. */
    async ensurePullRequest(
        repository: GitHubRepositorySpec & {
            baseBranch?: string;
            workingBranch?: string | null;
        },
        options: {
            title: string;
            body: string;
            headBranch?: string;
            headOwner?: string;
            baseBranch?: string;
            draft?: boolean;
        }
    ): Promise<GitHubPullRequestResult> {
        const headBranch = options.headBranch ?? repository.workingBranch ?? '';
        const baseBranch =
            options.baseBranch ?? repository.baseBranch ?? 'main';
        const headOwner = options.headOwner ?? repository.owner;
        if (!headBranch) {
            throw new Error(
                'A pull request needs a working branch. Save the font first.'
            );
        }
        const client = this.client(repository, { requireAuth: true });
        const existing = await client.findOpenPullRequest(
            headBranch,
            headOwner
        );
        if (existing) return { ...existing, created: false };
        const headParam =
            headOwner.toLowerCase() === repository.owner.toLowerCase()
                ? headBranch
                : `${headOwner}:${headBranch}`;
        try {
            const created = await client.createPullRequest({
                title: options.title,
                body: options.body,
                head: headParam,
                base: baseBranch,
                ...(options.draft ? { draft: true } : {})
            });
            return { ...created, created: true };
        } catch (error: unknown) {
            if (isGitHubApiError(error) && error.status === 422) {
                throw new Error(
                    `GitHub could not open a pull request from ${headParam} to ${baseBranch}. If that branch was already merged, start a new branch and save again.`
                );
            }
            throw error;
        }
    }
}
