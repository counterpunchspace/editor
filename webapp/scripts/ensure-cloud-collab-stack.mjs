import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, execSync, spawn } from 'node:child_process';

// The editor the specs run against (CLOUD_E2E_EDITOR_URL, default the dev
// server on 8000). Its origin must be allowed by the local website and room.
const EDITOR_ORIGIN = new URL(
    process.env.CLOUD_E2E_EDITOR_URL || 'https://localhost:8000'
).origin;
const EDITOR_PORT = Number(new URL(EDITOR_ORIGIN).port) || 8000;
const FUZZ_LOCAL_ORIGINS = Array.from(
    { length: 10 },
    (_, i) => `https://localhost:${9100 + i}`
);
const EDITOR_ORIGINS = [
    ...new Set([
        EDITOR_ORIGIN,
        'https://localhost:8000',
        'http://localhost:9000',
        ...FUZZ_LOCAL_ORIGINS
    ])
].join(',');

const webappRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..'
);
const editorRoot = path.resolve(webappRoot, '..');

export const CLOUD_COLLAB_STACK_ROOT =
    process.env.CLOUD_COLLAB_STACK_ROOT ||
    path.join(os.tmpdir(), 'counterpunch-cloud-collab-e2e');
export const CLOUD_COLLAB_RUN_ID =
    process.env.CLOUD_COLLAB_RUN_ID || String(process.pid);
export const CLOUD_COLLAB_PERSIST_ROOT = path.join(
    CLOUD_COLLAB_STACK_ROOT,
    CLOUD_COLLAB_RUN_ID
);
export const CLOUD_COLLAB_PID_FILE = path.join(
    CLOUD_COLLAB_PERSIST_ROOT,
    'pids.json'
);
const ACTIVE_RUNNERS_DIR = path.join(CLOUD_COLLAB_STACK_ROOT, 'active-runs');
const CURRENT_STACK_FILE = path.join(
    CLOUD_COLLAB_STACK_ROOT,
    'current-stack.json'
);
const STACK_LOCK_DIR = path.join(CLOUD_COLLAB_STACK_ROOT, '.stack-lock');

export function registerActiveRunner(pid = process.pid) {
    fs.mkdirSync(ACTIVE_RUNNERS_DIR, { recursive: true });
    fs.writeFileSync(
        path.join(ACTIVE_RUNNERS_DIR, String(pid)),
        String(Date.now())
    );
}

export function unregisterActiveRunner(pid = process.pid) {
    fs.rmSync(path.join(ACTIVE_RUNNERS_DIR, String(pid)), { force: true });
}

export function hasOtherActiveRunners(selfPid = process.pid) {
    if (!fs.existsSync(ACTIVE_RUNNERS_DIR)) {
        return false;
    }
    let others = false;
    for (const entry of fs.readdirSync(ACTIVE_RUNNERS_DIR)) {
        const pid = Number(entry);
        if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) {
            continue;
        }
        if (pidAlive(pid)) {
            others = true;
        } else {
            fs.rmSync(path.join(ACTIVE_RUNNERS_DIR, entry), { force: true });
        }
    }
    return others;
}

async function withStackLock(fn) {
    fs.mkdirSync(CLOUD_COLLAB_STACK_ROOT, { recursive: true });
    const ownerFile = path.join(STACK_LOCK_DIR, 'owner');
    const deadline = Date.now() + 180000;
    while (true) {
        try {
            fs.mkdirSync(STACK_LOCK_DIR);
            fs.writeFileSync(ownerFile, String(process.pid));
            break;
        } catch (error) {
            if (error?.code !== 'EEXIST') {
                throw error;
            }
            // Clear stale lock if its owner process exited.
            try {
                const holder = Number(
                    fs.readFileSync(ownerFile, 'utf8').trim()
                );
                if (holder > 0 && !pidAlive(holder)) {
                    fs.rmSync(STACK_LOCK_DIR, { recursive: true, force: true });
                    continue;
                }
            } catch {
                // Owner file may not be written yet; retry shortly.
            }
            if (Date.now() >= deadline) {
                throw new Error(
                    'Timed out waiting for cloud-collab stack lock'
                );
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
    }
    try {
        return await fn();
    } finally {
        fs.rmSync(STACK_LOCK_DIR, { recursive: true, force: true });
    }
}

function readSharedStackPersistRoot() {
    if (!fs.existsSync(CURRENT_STACK_FILE)) {
        return null;
    }
    try {
        const data = JSON.parse(fs.readFileSync(CURRENT_STACK_FILE, 'utf8'));
        return typeof data?.persistRoot === 'string' ? data.persistRoot : null;
    } catch {
        return null;
    }
}

function writeSharedStackPersistRoot(persistRoot) {
    const tmp = `${CURRENT_STACK_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ persistRoot }, null, 2));
    fs.renameSync(tmp, CURRENT_STACK_FILE);
}

export function resolveWebsiteRoot() {
    if (process.env.WEBSITE_ROOT) {
        return path.resolve(process.env.WEBSITE_ROOT);
    }
    const siblings = [
        path.resolve(editorRoot, '..', 'website'),
        path.resolve(editorRoot, '_cloud_e2e', 'website'),
        path.resolve(webappRoot, '..', '..', 'website')
    ];
    return siblings.find((candidate) =>
        fs.existsSync(path.join(candidate, 'package.json'))
    );
}

export function resolveCollabRoot() {
    if (process.env.COLLAB_ROOT) {
        return path.resolve(process.env.COLLAB_ROOT);
    }
    const siblings = [
        path.resolve(editorRoot, '..', 'collab', 'collab'),
        path.resolve(editorRoot, '..', 'collab'),
        path.resolve(editorRoot, '_cloud_e2e', 'collab', 'collab'),
        path.resolve(editorRoot, '_cloud_e2e', 'collab'),
        path.resolve(webappRoot, '..', '..', 'collab', 'collab')
    ];
    return siblings.find((candidate) =>
        fs.existsSync(path.join(candidate, 'workers', 'room', 'wrangler.toml'))
    );
}

export function isPortOpen(port, host = '127.0.0.1') {
    return new Promise((resolve) => {
        const socket = net.connect({ port, host });
        socket.once('connect', () => {
            socket.end();
            resolve(true);
        });
        socket.once('error', () => resolve(false));
    });
}

export async function waitForPort(port, label, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (
            (await isPortOpen(port, '127.0.0.1')) ||
            (await isPortOpen(port, '::1'))
        ) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Timed out waiting for ${label} on port ${port}`);
}

function isLoopbackPortOpen(port) {
    return Promise.all([
        isPortOpen(port, '127.0.0.1'),
        isPortOpen(port, '::1')
    ]).then((results) => results.some(Boolean));
}

function mintLocalhostCerts(certDir) {
    fs.mkdirSync(certDir, { recursive: true });
    const certPath = path.join(certDir, 'localhost.pem');
    const keyPath = path.join(certDir, 'localhost-key.pem');
    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
        return;
    }
    execFileSync(
        'openssl',
        [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-sha256',
            '-nodes',
            '-days',
            '1',
            '-keyout',
            keyPath,
            '-out',
            certPath,
            '-subj',
            '/CN=localhost'
        ],
        { stdio: 'inherit' }
    );
}

const EXPECTED_PROTOCOL_VERSION = Number(
    /COLLAB_PROTOCOL_VERSION = (\d+)/.exec(
        fs.readFileSync(
            path.join(
                path.dirname(fileURLToPath(import.meta.url)),
                '..',
                'js',
                'generated',
                'collab-protocol-limits.ts'
            ),
            'utf8'
        )
    )?.[1]
);

function allowInsecureLocalTls() {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

async function probeJsonHealth(url) {
    try {
        const response = await fetch(url, {
            signal: AbortSignal.timeout(2500)
        });
        if (!response.ok) {
            return null;
        }
        return await response.json();
    } catch {
        return null;
    }
}

async function probeHttpOk(url) {
    try {
        const response = await fetch(url, {
            signal: AbortSignal.timeout(2500)
        });
        return response.ok;
    } catch {
        return false;
    }
}

async function probeWebsiteHealthy() {
    // wrangler pages --local serves plain HTTP on 8788; HTTPS may also work
    // when local certs are present. Require a real 2xx — a listening but
    // wedged workerd accepts TCP then returns empty replies.
    return (
        (await probeHttpOk('http://127.0.0.1:8788/')) ||
        (await probeHttpOk('https://127.0.0.1:8788/')) ||
        (await probeHttpOk('https://localhost:8788/'))
    );
}

/**
 * Corrupt / schema-mismatched local D1 still answers GET / with 200 but fails
 * every e2e bootstrap on POST /api/dev/local-cloud-session. Treat that as
 * unhealthy so ensure respawns against a freshly migrated persist.
 */
async function probeLocalCloudSessionHealthy() {
    const url = 'https://localhost:8788/api/dev/local-cloud-session';
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'Origin': EDITOR_ORIGIN
            },
            body: JSON.stringify({
                email: 'ensure-health@counterpunch.test',
                name: 'Ensure Health'
            })
        });
        return res.ok;
    } catch {
        return false;
    }
}

function pidAlive(pid) {
    if (!pid) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function killPid(pid, signal = 'SIGTERM') {
    if (!pid) {
        return;
    }
    try {
        process.kill(-pid, signal);
    } catch {
        try {
            process.kill(pid, signal);
        } catch {
            /* already gone */
        }
    }
}

function pidsListeningOnPort(port) {
    try {
        const out = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, {
            encoding: 'utf8'
        }).trim();
        if (!out) {
            return [];
        }
        return [...new Set(out.split(/\s+/).map(Number).filter(Boolean))];
    } catch {
        return [];
    }
}

function killSpawnedFromPidFile(pidFile) {
    if (!fs.existsSync(pidFile)) {
        return [];
    }
    try {
        const state = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
        const spawned = state.spawned || [];
        for (const item of spawned) {
            killPid(item?.pid);
        }
        return spawned;
    } catch {
        return [];
    }
}

async function stopTrackedStacks() {
    if (!fs.existsSync(CLOUD_COLLAB_STACK_ROOT)) {
        return;
    }
    const runs = fs.readdirSync(CLOUD_COLLAB_STACK_ROOT, {
        withFileTypes: true
    });
    for (const entry of runs) {
        if (!entry.isDirectory()) {
            continue;
        }
        killSpawnedFromPidFile(
            path.join(CLOUD_COLLAB_STACK_ROOT, entry.name, 'pids.json')
        );
    }
}

async function waitForPortClosed(port, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!(await isPortOpen(port))) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
}

async function stopListenersOnPort(port) {
    for (const pid of pidsListeningOnPort(port)) {
        killPid(pid, 'SIGTERM');
    }
    await waitForPortClosed(port, 15000);
    if (await isPortOpen(port)) {
        for (const pid of pidsListeningOnPort(port)) {
            killPid(pid, 'SIGKILL');
        }
        await waitForPortClosed(port, 5000);
    }
}

export async function stopCloudCollabPorts() {
    await stopTrackedStacks();
    await stopListenersOnPort(8787);
    await stopListenersOnPort(8788);
    await stopListenersOnPort(8786);
}

function ownedPidFileLive(persistRoot) {
    const pidFile = path.join(persistRoot, 'pids.json');
    if (!fs.existsSync(pidFile)) {
        return false;
    }
    try {
        const state = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
        const spawned = state.spawned || [];
        if (!spawned.length) {
            return false;
        }
        if (
            state.serviceTokens?.authorize !== 'e2e-p0-authorize' ||
            state.serviceTokens?.attest !== 'e2e-p0-attest' ||
            state.websiteControlUrl !== 'http://127.0.0.1:8786' ||
            // A stack started for another editor URL refuses this one's
            // requests (CORS, invite links).
            !String(state.editorOrigins || '')
                .split(',')
                .includes(EDITOR_ORIGIN)
        ) {
            return false;
        }
        return spawned.every((item) => pidAlive(item?.pid));
    } catch {
        return false;
    }
}

async function describeStackIdentity() {
    const roomHealth = await probeJsonHealth('http://127.0.0.1:8787/health');
    if (
        !roomHealth?.ok ||
        roomHealth.service !== 'room' ||
        Number(roomHealth.protocolVersion) !== EXPECTED_PROTOCOL_VERSION
    ) {
        return {
            ok: false,
            reason: `room health mismatch: ${JSON.stringify(roomHealth)}`
        };
    }
    const websiteOk = await probeHttpOk('https://localhost:8788/');
    if (!websiteOk) {
        return {
            ok: false,
            reason: 'website https://localhost:8788/ did not return HTTP 2xx'
        };
    }
    return { ok: true, reason: null };
}

async function stackIdentityMatches() {
    return (await describeStackIdentity()).ok;
}

function spawnLogged(command, args, options) {
    const { logPath, ...spawnOptions } = options;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logFd = fs.openSync(logPath, 'a');
    try {
        const child = spawn(command, args, {
            ...spawnOptions,
            detached: true,
            stdio: ['ignore', logFd, logFd]
        });
        return child;
    } finally {
        fs.closeSync(logFd);
    }
}

export function localCloudEnv() {
    return {
        ...process.env,
        LOCAL_DEV: 'true',
        LOCAL_CLOUD_DEV_ENABLED: 'true',
        AUTH_TOKEN_ALLOW_INSECURE_LOCAL_FALLBACK: 'true',
        AUTH_TOKEN_SECRET:
            process.env.AUTH_TOKEN_SECRET ||
            'counterpunch-local-dev-auth-token-secret',
        EDITOR_ALLOWED_ORIGINS: EDITOR_ORIGINS,
        EDITOR_APP_URL: EDITOR_ORIGIN,
        WEBSITE_ALLOWED_ORIGINS: `${EDITOR_ORIGINS},https://localhost:8788`,
        MAGIC_LINK_SECRET:
            process.env.MAGIC_LINK_SECRET || 'e2e-cloud-collab-magic',
        ROOM_WORKER_URL: 'http://localhost:8787',
        WEBSITE_CONTROL_URL: 'http://127.0.0.1:8786',
        CLOUD_ROOM_LIMITS_SERVICE_TOKEN: 'e2e-p0-limits',
        CLOUD_AUTHORIZE_SERVICE_TOKEN: 'e2e-p0-authorize',
        CLOUD_ATTEST_SERVICE_TOKEN: 'e2e-p0-attest',
        VALIDATOR_SHARED_TOKEN: 'e2e-p0-validator',
        COMPACTOR_SHARED_TOKEN: 'e2e-p0-compactor',
        WRANGLER_SEND_METRICS: 'false',
        NO_UPDATE_NOTIFIER: '1'
    };
}

export function isExternalCloudCollabStack() {
    if (process.env.CLOUD_COLLAB_EXTERNAL_STACK === '1') {
        return true;
    }
    const websiteUrl = (process.env.CLOUD_COLLAB_WEBSITE_URL || '').trim();
    const roomUrl = (process.env.CLOUD_COLLAB_ROOM_URL || '').trim();
    if (websiteUrl && websiteUrl !== 'https://localhost:8788') {
        return true;
    }
    if (roomUrl && roomUrl !== 'http://localhost:8787') {
        return true;
    }
    return false;
}

export async function ensureCloudCollabStack() {
    if (isExternalCloudCollabStack()) {
        console.log(
            '[cloud-collab-stack] Using external cloud-collab stack; skipping local stack startup.'
        );
        return {
            external: true,
            websiteOrigin:
                process.env.CLOUD_COLLAB_WEBSITE_URL ||
                'https://localhost:8788',
            roomOrigin:
                process.env.CLOUD_COLLAB_ROOM_URL || 'http://localhost:8787'
        };
    }
    registerActiveRunner();
    return withStackLock(() => ensureCloudCollabStackLocked());
}

async function ensureCloudCollabStackLocked() {
    allowInsecureLocalTls();
    const persistRoot = CLOUD_COLLAB_PERSIST_ROOT;
    fs.mkdirSync(path.join(persistRoot, 'website'), { recursive: true });
    fs.mkdirSync(path.join(persistRoot, 'collab'), { recursive: true });

    const websiteRoot = resolveWebsiteRoot();
    const collabRoot = resolveCollabRoot();
    if (!websiteRoot) {
        throw new Error(
            'WEBSITE_ROOT not found. Set WEBSITE_ROOT to the website repo.'
        );
    }
    if (!collabRoot) {
        throw new Error(
            'COLLAB_ROOT not found. Set COLLAB_ROOT to the collab repo (workers/room).'
        );
    }

    const websiteUp = await isLoopbackPortOpen(8788);
    const roomUp = await isLoopbackPortOpen(8787);
    const proxyUp = await isLoopbackPortOpen(8786);
    const editorUp = await isLoopbackPortOpen(EDITOR_PORT);
    const websiteHealthy = websiteUp ? await probeWebsiteHealthy() : false;
    const sessionHealthy = websiteHealthy
        ? await probeLocalCloudSessionHealthy()
        : false;
    const sharedRoot = readSharedStackPersistRoot();
    const trackedLive =
        ownedPidFileLive(persistRoot) ||
        (!!sharedRoot && ownedPidFileLive(sharedRoot));
    const canReuse =
        websiteHealthy &&
        sessionHealthy &&
        roomUp &&
        proxyUp &&
        trackedLive &&
        (await stackIdentityMatches());
    if (canReuse && editorUp) {
        console.log(
            `[ensure-cloud-collab-stack] reusing live stack (8788/8787/8786) and editor on port ${EDITOR_PORT}`
        );
        return;
    }
    if ((websiteUp || roomUp || proxyUp) && !canReuse) {
        await stopCloudCollabPorts();
        if (websiteHealthy && !sessionHealthy) {
            // Do not wipe D1 here — a transient probe failure between specs
            // must not destroy a live stack's schema. Schema is re-applied on
            // spawn via d1 execute --file schema.sql.
            console.log(
                '[ensure-cloud-collab-stack] website up but local-cloud-session unhealthy; respawning workers'
            );
        }
    }

    // After stop (or when stop cannot reclaim a listener), only reuse ports
    // whose health matches this stack. Occupied-but-unhealthy ports fail.
    const lingeringWebsite = await isLoopbackPortOpen(8788);
    const lingeringRoom = await isLoopbackPortOpen(8787);
    const lingeringProxy = await isLoopbackPortOpen(8786);
    const roomHealth = lingeringRoom
        ? await probeJsonHealth('http://127.0.0.1:8787/health')
        : null;
    const roomListenerHealthy =
        roomHealth?.ok === true &&
        roomHealth.service === 'room' &&
        Number(roomHealth.protocolVersion) === EXPECTED_PROTOCOL_VERSION;
    if (lingeringRoom && !roomListenerHealthy) {
        throw new Error(
            `failed to stop previous cloud collab stack on 8787 before respawn (health=${JSON.stringify(roomHealth)})`
        );
    }
    const lingeringWebsiteHealthy = lingeringWebsite
        ? await probeWebsiteHealthy()
        : false;
    if (lingeringWebsite && !lingeringWebsiteHealthy) {
        throw new Error(
            'failed to stop previous cloud collab stack on 8788 before respawn (website accepts TCP but returns no HTTP response)'
        );
    }

    const spawned = [];
    const children = [];
    const websiteStillUp =
        (canReuse || lingeringWebsiteHealthy) &&
        (await isLoopbackPortOpen(8788));
    const roomStillUp =
        (canReuse || lingeringRoom) &&
        roomListenerHealthy &&
        (await isLoopbackPortOpen(8787));
    const proxyStillUp =
        (canReuse || lingeringProxy) && (await isLoopbackPortOpen(8786));
    const editorStillUp = editorUp && (await isLoopbackPortOpen(EDITOR_PORT));
    const collabPersist = path.join(persistRoot, 'collab');
    fs.mkdirSync(collabPersist, { recursive: true });

    if (!editorStillUp) {
        mintLocalhostCerts(path.join(webappRoot, '.local-certs'));
        const webpackBin = path.join(
            webappRoot,
            'node_modules',
            '.bin',
            'webpack'
        );
        if (!fs.existsSync(webpackBin)) {
            throw new Error(`webpack not found at ${webpackBin}`);
        }
        const child = spawnLogged(
            webpackBin,
            ['serve', '--host', '::', '--allowed-hosts', 'all'],
            {
                cwd: webappRoot,
                env: {
                    ...localCloudEnv(),
                    PLAYWRIGHT_TEST: 'true'
                },
                logPath: path.join(persistRoot, 'editor.log')
            }
        );
        spawned.push({ name: 'editor', pid: child.pid });
        children.push(child);
    }

    if (!websiteStillUp) {
        const certScript = path.join(
            websiteRoot,
            'scripts',
            'ensure-local-https-cert.mjs'
        );
        if (fs.existsSync(certScript)) {
            await new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [certScript], {
                    cwd: websiteRoot,
                    stdio: 'inherit'
                });
                child.on('exit', (code) =>
                    code === 0
                        ? resolve()
                        : reject(
                              new Error(
                                  `ensure-local-https-cert exited ${code}`
                              )
                          )
                );
            });
        }

        const websitePersist = collabPersist;
        const websiteWrangler = path.join(
            websiteRoot,
            'node_modules',
            '.bin',
            'wrangler'
        );
        if (!fs.existsSync(websiteWrangler)) {
            throw new Error(`wrangler not found at ${websiteWrangler}`);
        }
        const websiteE2eEnv = path.join(persistRoot, 'website.e2e.env');
        fs.writeFileSync(
            websiteE2eEnv,
            [
                'LOCAL_CLOUD_DEV_ENABLED=true',
                'AUTH_TOKEN_ALLOW_INSECURE_LOCAL_FALLBACK=true',
                'AUTH_TOKEN_SECRET=counterpunch-local-dev-auth-token-secret',
                'ROOM_WORKER_URL=http://localhost:8787',
                'CLOUD_ROOM_LIMITS_SERVICE_TOKEN=e2e-p0-limits',
                'CLOUD_AUTHORIZE_SERVICE_TOKEN=e2e-p0-authorize',
                'CLOUD_ATTEST_SERVICE_TOKEN=e2e-p0-attest',
                'RESEND_API_KEY=re_123456789'
            ].join('\n') + '\n'
        );
        execFileSync(
            websiteWrangler,
            [
                'd1',
                'execute',
                'DB',
                '--local',
                '--persist-to',
                websitePersist,
                '--file',
                path.join(websiteRoot, 'schema.sql')
            ],
            {
                cwd: websiteRoot,
                stdio: 'inherit',
                env: { ...localCloudEnv(), CI: 'true' }
            }
        );
        const child = spawnLogged(
            websiteWrangler,
            [
                'pages',
                'dev',
                'webapp',
                '--persist-to',
                websitePersist,
                '--local-protocol',
                'https',
                '--https-key-path',
                '.local-certs/localhost-key.pem',
                '--https-cert-path',
                '.local-certs/localhost.pem',
                '--port',
                '8788',
                '--binding',
                'LOCAL_CLOUD_DEV_ENABLED=true',
                '--binding',
                'LOCAL_DEV=true',
                '--binding',
                'AUTH_TOKEN_ALLOW_INSECURE_LOCAL_FALLBACK=true',
                '--binding',
                'AUTH_TOKEN_SECRET=counterpunch-local-dev-auth-token-secret',
                '--binding',
                `EDITOR_ALLOWED_ORIGINS=${EDITOR_ORIGINS}`,
                '--binding',
                `EDITOR_APP_URL=${EDITOR_ORIGIN}`,
                '--binding',
                `WEBSITE_ALLOWED_ORIGINS=${EDITOR_ORIGINS},https://localhost:8788`,
                '--binding',
                'ROOM_WORKER_URL=http://localhost:8787',
                '--binding',
                'MAGIC_LINK_SECRET=e2e-cloud-collab-magic',
                '--binding',
                'CLOUD_ROOM_LIMITS_SERVICE_TOKEN=e2e-p0-limits',
                '--binding',
                'CLOUD_AUTHORIZE_SERVICE_TOKEN=e2e-p0-authorize',
                '--binding',
                'CLOUD_ATTEST_SERVICE_TOKEN=e2e-p0-attest',
                '--binding',
                'RESEND_API_KEY=re_123456789',
                '--env-file',
                websiteE2eEnv
            ],
            {
                cwd: websiteRoot,
                env: localCloudEnv(),
                logPath: path.join(persistRoot, 'website.log')
            }
        );
        spawned.push({ name: 'website', pid: child.pid });
        children.push(child);
    }

    if (!websiteStillUp) {
        await waitForPort(8788, 'website');
    } else {
        console.log(
            '[ensure-cloud-collab-stack] reusing healthy website worker on port 8788'
        );
    }

    if (!proxyStillUp) {
        const proxyLog = path.join(persistRoot, 'website-control-proxy.log');
        const child = spawnLogged(
            process.execPath,
            [path.join(webappRoot, 'scripts', 'website-control-proxy.mjs')],
            {
                cwd: webappRoot,
                env: {
                    ...localCloudEnv(),
                    PROXY_PORT: '8786',
                    WEBSITE_PORT: '8788'
                },
                logPath: proxyLog
            }
        );
        spawned.push({ name: 'website-control-proxy', pid: child.pid });
        children.push(child);
        await waitForPort(8786, 'website control proxy');
    } else {
        console.log(
            '[ensure-cloud-collab-stack] reusing website control proxy on port 8786'
        );
    }

    if (!roomStillUp) {
        const collabWrangler = path.join(
            collabRoot,
            'node_modules',
            '.bin',
            'wrangler'
        );
        if (!fs.existsSync(collabWrangler)) {
            throw new Error(`wrangler not found at ${collabWrangler}`);
        }
        const collabE2eEnv = path.join(persistRoot, 'collab.e2e.env');
        const collabRoomDevVars = path.join(
            collabRoot,
            'workers',
            'room',
            '.dev.vars'
        );
        const collabE2eEnvContents =
            [
                'VALIDATOR_SHARED_TOKEN=e2e-p0-validator',
                'COMPACTOR_SHARED_TOKEN=e2e-p0-compactor',
                'CLOUD_ROOM_LIMITS_SERVICE_TOKEN=e2e-p0-limits',
                'WEBSITE_CONTROL_URL=http://127.0.0.1:8786',
                'CLOUD_AUTHORIZE_SERVICE_TOKEN=e2e-p0-authorize',
                'CLOUD_ATTEST_SERVICE_TOKEN=e2e-p0-attest',
                // Room debug status (/room/:roomId/status, localhost and staging):
                // specs read each room’s update counters to prove traffic.
                'ROOM_STATUS_SERVICE_TOKEN=e2e-room-status',
                'AUTH_TOKEN_SECRET=counterpunch-local-dev-auth-token-secret',
                'AUTH_TOKEN_ALLOW_INSECURE_LOCAL_FALLBACK=true'
            ].join('\n') + '\n';
        fs.writeFileSync(collabE2eEnv, collabE2eEnvContents);
        fs.writeFileSync(collabRoomDevVars, collabE2eEnvContents);
        fs.writeFileSync(
            path.join(collabRoot, 'workers', 'validator', '.dev.vars'),
            collabE2eEnvContents
        );
        fs.writeFileSync(
            path.join(collabRoot, 'workers', 'compactor', '.dev.vars'),
            collabE2eEnvContents
        );
        const child = spawnLogged(
            collabWrangler,
            [
                'dev',
                '--persist-to',
                collabPersist,
                '-c',
                'workers/room/wrangler.toml',
                '-c',
                'workers/compactor/wrangler.toml',
                '-c',
                'workers/validator/wrangler.toml',
                '--var',
                'VALIDATOR_SHARED_TOKEN:e2e-p0-validator',
                '--var',
                'COMPACTOR_SHARED_TOKEN:e2e-p0-compactor',
                '--var',
                'CLOUD_ROOM_LIMITS_SERVICE_TOKEN:e2e-p0-limits',
                '--var',
                'WEBSITE_CONTROL_URL:http://127.0.0.1:8786',
                '--var',
                'CLOUD_AUTHORIZE_SERVICE_TOKEN:e2e-p0-authorize',
                '--var',
                'CLOUD_ATTEST_SERVICE_TOKEN:e2e-p0-attest',
                '--var',
                'ROOM_STATUS_SERVICE_TOKEN:e2e-room-status',
                '--var',
                `EDITOR_ALLOWED_ORIGINS:${EDITOR_ORIGINS}`,
                '--var',
                'AUTH_TOKEN_SECRET:counterpunch-local-dev-auth-token-secret',
                '--env-file',
                collabE2eEnv
            ],
            {
                cwd: collabRoot,
                env: localCloudEnv(),
                logPath: path.join(persistRoot, 'collab.log')
            }
        );
        spawned.push({ name: 'collab', pid: child.pid });
        children.push(child);
    } else {
        console.log(
            '[ensure-cloud-collab-stack] reusing healthy collab worker on port 8787'
        );
    }

    if (canReuse && fs.existsSync(CLOUD_COLLAB_PID_FILE)) {
        try {
            const previous = JSON.parse(
                fs.readFileSync(CLOUD_COLLAB_PID_FILE, 'utf8')
            );
            for (const item of previous.spawned || []) {
                if (item?.pid && !spawned.some((row) => row.pid === item.pid)) {
                    spawned.push(item);
                }
            }
        } catch {
            /* ignore corrupt pid files */
        }
    }

    fs.writeFileSync(
        CLOUD_COLLAB_PID_FILE,
        JSON.stringify(
            {
                spawned,
                reusedWebsite: websiteStillUp,
                reusedRoom: roomStillUp,
                reusedEditor: editorStillUp,
                websiteRoot,
                collabRoot,
                serviceTokens: {
                    authorize: 'e2e-p0-authorize',
                    attest: 'e2e-p0-attest'
                },
                websiteControlUrl: 'http://127.0.0.1:8786',
                editorOrigins: EDITOR_ORIGINS
            },
            null,
            2
        )
    );
    writeSharedStackPersistRoot(persistRoot);

    if (!editorStillUp) {
        await waitForPort(EDITOR_PORT, 'editor');
    } else {
        console.log(
            `[ensure-cloud-collab-stack] reusing editor on port ${EDITOR_PORT}`
        );
    }
    const editorDeadline = Date.now() + 120000;
    while (Date.now() < editorDeadline) {
        if (await probeHttpOk(`${EDITOR_ORIGIN}/?test=true`)) {
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!(await probeHttpOk(`${EDITOR_ORIGIN}/?test=true`))) {
        throw new Error(
            `editor ${EDITOR_ORIGIN}/?test=true did not return HTTP 2xx`
        );
    }
    if (!roomStillUp) {
        await waitForPort(8787, 'collab room');
    }
    const identityDeadline = Date.now() + 120000;
    while (Date.now() < identityDeadline) {
        if (await stackIdentityMatches()) {
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!(await stackIdentityMatches())) {
        const identity = await describeStackIdentity();
        throw new Error(
            `Cloud collab stack started but health/protocol identity did not match (${identity.reason})`
        );
    }
    for (const child of children) {
        child.unref();
    }
}

const isMain =
    process.argv[1] &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    ensureCloudCollabStack().catch((error) => {
        console.error('[ensure-cloud-collab-stack]', error);
        process.exit(1);
    });
}
