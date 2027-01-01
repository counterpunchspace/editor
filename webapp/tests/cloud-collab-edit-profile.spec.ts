import { test, expect } from './fixtures';
import { type CDPSession, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import type { Duplex } from 'node:stream';
import {
    waitForCanvasReady,
    waitForOpenSessionReady,
    openMemoryFont
} from './helpers/snapshot-helper';
import {
    waitForBridgeReady,
    installJsonCanonicalizer
} from './helpers/change-bridge-cross-window';
import {
    attachCloudCollabCookies,
    bootstrapCloudCollabSession,
    cleanupCloudCollabUsers,
    makeCloudCollabEmails
} from './helpers/cloud-collab-session';
import {
    CLOUD_TEST_FONT,
    CLOUD_TEST_FONT_URL,
    LOCAL_EDITOR_ORIGIN,
    LOCAL_ROOM_ORIGIN,
    LOCAL_WEBSITE_ORIGIN,
    assertServiceReachable,
    collectPageErrors,
    editorHrefWithTestMode,
    gotoEditorPage,
    requestDebugRoomControl,
    saveCurrentFontToCloud,
    waitForCloudLiveIdle
} from './helpers/cloud-collab-e2e';

type CpuProfileNode = {
    id: number;
    callFrame?: {
        functionName?: string;
        url?: string;
    };
    children?: number[];
};

type CpuProfile = {
    nodes?: CpuProfileNode[];
    samples?: number[];
    timeDeltas?: number[];
};

const MAX_SAMPLE_DT_US = 1000;

type WorkerCpuBucket = 'room' | 'validator' | 'compactor';

function sumActiveProfileMs(
    profile: CpuProfile | null | undefined,
    defaultBucket: WorkerCpuBucket = 'room'
): {
    totalMs: number;
    roomMs: number;
    validatorMs: number;
    compactorMs: number;
} {
    if (!profile?.nodes?.length || !profile.samples?.length) {
        return { totalMs: 0, roomMs: 0, validatorMs: 0, compactorMs: 0 };
    }
    const nodeById = new Map<number, CpuProfileNode>();
    for (const n of profile.nodes) nodeById.set(n.id, n);
    const deltas = profile.timeDeltas ?? [];
    let totalUs = 0;
    let roomUs = 0;
    let validatorUs = 0;
    let compactorUs = 0;
    for (let i = 1; i < profile.samples.length; i += 1) {
        const node = nodeById.get(profile.samples[i - 1]!);
        const fn = node?.callFrame?.functionName ?? '';
        const url = (node?.callFrame?.url ?? '').toLowerCase();
        if (
            fn === '(idle)' ||
            fn === '(program)' ||
            fn === '(root)' ||
            fn === '(garbage collector)'
        ) {
            continue;
        }
        const dt = Math.min(
            Math.max(0, Number(deltas[i] ?? 0)),
            MAX_SAMPLE_DT_US
        );
        totalUs += dt;
        if (url.includes('validator')) {
            validatorUs += dt;
        } else if (url.includes('compactor')) {
            compactorUs += dt;
        } else if (defaultBucket === 'validator') {
            validatorUs += dt;
        } else if (defaultBucket === 'compactor') {
            compactorUs += dt;
        } else {
            roomUs += dt;
        }
    }
    return {
        totalMs: totalUs / 1000,
        roomMs: roomUs / 1000,
        validatorMs: validatorUs / 1000,
        compactorMs: compactorUs / 1000
    };
}

function encodeWsTextFrame(text: string): Buffer {
    const payload = Buffer.from(text, 'utf8');
    const mask = crypto.randomBytes(4);
    let header: Buffer;
    if (payload.length < 126) {
        header = Buffer.alloc(6);
        header[0] = 0x81;
        header[1] = 0x80 | payload.length;
        mask.copy(header, 2);
    } else if (payload.length < 65536) {
        header = Buffer.alloc(8);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
        mask.copy(header, 4);
    } else {
        header = Buffer.alloc(14);
        header[0] = 0x81;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
        mask.copy(header, 10);
    }
    const masked = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i += 1) {
        masked[i] = payload[i]! ^ mask[i & 3]!;
    }
    return Buffer.concat([header, masked]);
}

class WorkerdInspectorSession {
    private socket: Duplex | null = null;
    private recvBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    private fragChunks: Buffer[] = [];
    private nextId = 1;
    private pending = new Map<
        number,
        { resolve: (v: any) => void; reject: (e: Error) => void }
    >();
    readonly defaultBucket: WorkerCpuBucket;

    constructor(defaultBucket: WorkerCpuBucket) {
        this.defaultBucket = defaultBucket;
    }

    private handleData(chunk: Buffer): void {
        this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
        while (this.recvBuf.length >= 2) {
            const b0 = this.recvBuf[0]!;
            const b1 = this.recvBuf[1]!;
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (this.recvBuf.length < 4) return;
                len = this.recvBuf.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (this.recvBuf.length < 10) return;
                len = Number(this.recvBuf.readBigUInt64BE(2));
                offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (this.recvBuf.length < offset + maskLen + len) return;
            const payload = this.recvBuf.subarray(
                offset + maskLen,
                offset + maskLen + len
            );
            this.recvBuf = this.recvBuf.subarray(offset + maskLen + len);
            if (opcode === 0x8) {
                this.close();
                return;
            }
            if (opcode === 0x9 || opcode === 0xa) continue;
            if (opcode === 0x1 || opcode === 0x0) {
                this.fragChunks.push(Buffer.from(payload));
                if (fin) {
                    const text = Buffer.concat(this.fragChunks).toString(
                        'utf8'
                    );
                    this.fragChunks = [];
                    this.handleTextMessage(text);
                }
            }
        }
    }

    private handleTextMessage(text: string): void {
        try {
            const msg = JSON.parse(text);
            if (typeof msg.id === 'number') {
                const p = this.pending.get(msg.id);
                if (p) {
                    this.pending.delete(msg.id);
                    if (msg.error) {
                        p.reject(new Error(msg.error.message || 'CDP error'));
                    } else {
                        p.resolve(msg.result);
                    }
                }
            }
        } catch {
            // ignore non-JSON frames
        }
    }

    async connectWs(wsUrl: string, origin: string): Promise<boolean> {
        try {
            const parsed = new URL(wsUrl);
            const wsKey = crypto.randomBytes(16).toString('base64');
            await new Promise<void>((resolve, reject) => {
                const req = http.request({
                    host: parsed.hostname,
                    port: Number(parsed.port || 80),
                    path: `${parsed.pathname}${parsed.search}`,
                    headers: {
                        'Connection': 'Upgrade',
                        'Upgrade': 'websocket',
                        'Sec-WebSocket-Version': '13',
                        'Sec-WebSocket-Key': wsKey,
                        'Origin': origin
                    }
                });
                const timer = setTimeout(() => {
                    req.destroy();
                    reject(new Error('inspector connect timeout'));
                }, 5000);
                req.once('upgrade', (_res, socket, head) => {
                    clearTimeout(timer);
                    this.socket = socket;
                    socket.on('data', (d: Buffer) => this.handleData(d));
                    // A crash of workerd resets the socket. Without a listener
                    // the error would end the test instead of this pass.
                    socket.on('error', (error) => {
                        for (const { reject } of this.pending.values())
                            reject(error);
                        this.close();
                    });
                    if (head && head.length > 0) this.handleData(head);
                    resolve();
                });
                req.once('response', (httpRes) => {
                    clearTimeout(timer);
                    httpRes.resume();
                    reject(
                        new Error(
                            `inspector upgrade rejected (${httpRes.statusCode})`
                        )
                    );
                });
                req.once('error', (err) => {
                    clearTimeout(timer);
                    reject(err);
                });
                req.end();
            });
            await this.send('Profiler.enable');
            await this.send('Profiler.setSamplingInterval', { interval: 250 });
            await this.send('Profiler.start');
            return true;
        } catch {
            this.close();
            return false;
        }
    }

    private send(method: string, params: Record<string, unknown> = {}) {
        return new Promise<any>((resolve, reject) => {
            if (!this.socket || this.socket.destroyed) {
                reject(new Error('inspector not connected'));
                return;
            }
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`the inspector did not answer ${method}`));
            }, 15_000);
            const settle =
                <T>(done: (value: T) => void) =>
                (value: T) => {
                    clearTimeout(timer);
                    done(value);
                };
            this.pending.set(id, {
                resolve: settle(resolve),
                reject: settle(reject)
            });
            this.socket.write(
                encodeWsTextFrame(JSON.stringify({ id, method, params }))
            );
        });
    }

    async stopAndReadProfile(): Promise<CpuProfile | null> {
        if (!this.socket || this.socket.destroyed) return null;
        try {
            const res = await this.send('Profiler.stop');
            return (res?.profile ?? null) as CpuProfile | null;
        } catch {
            return null;
        } finally {
            this.close();
        }
    }

    close(): void {
        try {
            this.socket?.destroy();
        } catch {
            // ignore
        }
        this.socket = null;
        this.recvBuf = Buffer.alloc(0);
        this.fragChunks = [];
        this.pending.clear();
    }
}

const WORKERS = ['room', 'validator', 'compactor'] as const;

/**
 * Inspector sockets of the room, validator and compactor Workers. Wrangler's
 * own inspector port lists only the room Worker; the workerd process behind
 * it listens on a random port that lists them all.
 */
async function findWorkerInspectors(
    inspectorJsonUrl: string
): Promise<Map<WorkerCpuBucket, string>> {
    const run = (command: string, args: string[]): string => {
        try {
            return execFileSync(command, args, { encoding: 'utf8' });
        } catch (error) {
            // lsof exits 1 when one of its filters matches nothing.
            return String((error as { stdout?: string }).stdout ?? '');
        }
    };
    let pid = 0;
    const listeners = run('lsof', [
        '-nP',
        '-iTCP',
        '-sTCP:LISTEN',
        '-Fpn',
        '-a',
        '-c',
        'workerd'
    ])
        .split('\n')
        .flatMap((line) => {
            if (line.startsWith('p')) pid = Number(line.slice(1));
            return line.startsWith('n')
                ? [{ pid, port: Number(line.split(':').at(-1)) }]
                : [];
        });
    const parentOf = (pid: number) =>
        Number(run('ps', ['-o', 'ppid=', '-p', String(pid)]));

    const found = new Map<WorkerCpuBucket, string>();
    const proxyPort = Number(new URL(inspectorJsonUrl).port);
    const proxy = listeners.find(({ port }) => port === proxyPort);
    if (!proxy) return found;
    const wrangler = parentOf(proxy.pid);
    for (const { pid: owner, port } of listeners) {
        if (parentOf(owner) !== wrangler) continue;
        const targets = await fetch(`http://127.0.0.1:${port}/json`, {
            signal: AbortSignal.timeout(1000)
        })
            .then((res) => res.json())
            .catch(() => []);
        for (const target of Array.isArray(targets) ? targets : []) {
            for (const name of WORKERS) {
                if (target.id === `core:user:${name}`) {
                    found.set(name, target.webSocketDebuggerUrl);
                }
            }
        }
    }
    return found;
}

/** One room’s counters, from workers/room/src/room-profile.js in collab. */
type RoomCost = {
    roomId: string;
    pendingHolds: string[];
    writes: Record<string, number>;
} & Record<(typeof COUNTERS)[number], number>;

const COUNTERS = [
    'sqlReads',
    'sqlWrites',
    'rowsRead',
    'rowsWritten',
    'doRequests',
    'activeMs',
    'httpRequests',
    'wsMessages',
    'alarmRuns',
    'setAlarmRows',
    'kvRowsRead',
    'kvRowsWritten',
    'roomLogRowsInserted',
    'roomLogRowsDeleted',
    'r2ClassA',
    'r2ClassB',
    'compactions',
    'instanceStarts',
    'billableMs',
    'inMemoryMs'
] as const;
type Counts = Record<(typeof COUNTERS)[number], number>;

function sumCounts(rooms: Iterable<Partial<Counts>>): Counts {
    const total = Object.fromEntries(COUNTERS.map((key) => [key, 0])) as Counts;
    for (const room of rooms) {
        for (const key of COUNTERS) total[key] += Number(room[key] || 0);
    }
    return total;
}

function countsSince(after: Counts, before: Counts): Counts {
    return Object.fromEntries(
        COUNTERS.map((key) => [key, after[key] - before[key]])
    ) as Counts;
}

/**
 * Reads the cost counters of every room of one font. They live in the room
 * Worker's isolate: a room may hibernate between two reads, but a restarted
 * Worker has lost them, and that fails the run.
 */
class RoomCostReader {
    private isolateId: string | null = null;

    constructor(
        private readonly assetId: string,
        private readonly token: string
    ) {}

    private async call(roomId: string, query: string, method: string) {
        const res = await fetch(
            `${LOCAL_ROOM_ORIGIN}/room/${encodeURIComponent(roomId)}/internal/profile-stats${query}`,
            { method, headers: { Authorization: `Bearer ${this.token}` } }
        );
        const body = await res.json();
        expect(res.status, JSON.stringify(body)).toBe(200);
        expect(body.profiling, 'the cost counters are off').toBe(true);
        return body;
    }

    async reset(): Promise<void> {
        const body = await this.call(this.assetId, '?all=1&reset=1', 'POST');
        this.isolateId = body.isolateId;
    }

    async read(): Promise<RoomCost[]> {
        const body = await this.call(this.assetId, '?all=1', 'GET');
        expect(
            body.isolateId,
            'the room Worker restarted, so its counters are gone'
        ).toBe(this.isolateId);
        return (body.rooms as RoomCost[]).filter(
            ({ roomId }) =>
                roomId === this.assetId ||
                roomId?.startsWith(`${this.assetId}:`)
        );
    }

    /**
     * Reads once no room has a timer, call or unread body pending, so the
     * duration is complete. A room that stays busy cannot hibernate.
     */
    async readSettled(): Promise<RoomCost[]> {
        let rooms: RoomCost[] = [];
        await expect
            .poll(
                async () => {
                    rooms = await this.read();
                    return rooms
                        .filter(({ pendingHolds }) => pendingHolds.length)
                        .map(({ roomId, pendingHolds }) => [
                            roomId,
                            pendingHolds
                        ]);
                },
                {
                    message: 'rooms that something keeps from hibernating',
                    timeout: 30000
                }
            )
            .toEqual([]);
        return rooms;
    }
}

/**
 * Counts what the pages send to a Worker from outside. Each of these is billed
 * as one Worker request: an HTTP request, the preflight the browser sends
 * before it, and the upgrade that opens a WebSocket. WebSocket messages,
 * service-binding calls (validator, compactor), calls from a Worker to a
 * Durable Object and alarms are not:
 * https://developers.cloudflare.com/workers/platform/pricing/ (read 31 Dec
 * 2026). The website’s /api routes are Pages Functions, billed the same way.
 * Not seen here: a deployed room also reports each compaction to the website,
 * one more request (0.03 per edit here, $0.01 per 1M edits).
 */
class WorkerRequestCounter {
    private byType: Record<string, number> = {};
    private preflightCount = 0;

    async watch(page: Page): Promise<void> {
        const session = await page.context().newCDPSession(page);
        // Playwright’s own request events leave the preflights out. Chrome
        // gives them the type “Other” here and names them in the initiator.
        session.on('Network.requestWillBeSent', ({ request, initiator }) =>
            this.add(request.url, initiator.type === 'preflight')
        );
        session.on('Network.webSocketCreated', ({ url }) => this.add(url));
        await session.send('Network.enable');
    }

    private add(requestUrl: string, preflight = false): void {
        const { host, pathname } = new URL(requestUrl);
        let type: string;
        if (host === new URL(LOCAL_ROOM_ORIGIN).host) {
            // Only tests call these; an alarm starts a compaction otherwise.
            if (/^\/room\/[^/]+\/(internal|control)\b/.test(pathname)) return;
            type =
                /^\/room\/[^/]+\/shards\/([^/]+)/.exec(pathname)?.[1] ?? 'hub';
        } else if (
            host === new URL(LOCAL_WEBSITE_ORIGIN).host &&
            pathname.startsWith('/api/') &&
            !pathname.startsWith('/api/dev/')
        ) {
            type = 'website';
        } else {
            return;
        }
        this.byType[type] = (this.byType[type] ?? 0) + 1;
        if (preflight) this.preflightCount += 1;
    }

    reset(): void {
        this.byType = {};
        this.preflightCount = 0;
    }

    /** Requests so far, by the type of room they ask for. */
    read(): {
        total: number;
        preflights: number;
        byType: Record<string, number>;
    } {
        return {
            total: Object.values(this.byType).reduce((sum, n) => sum + n, 0),
            preflights: this.preflightCount,
            byType: { ...this.byType }
        };
    }
}

/**
 * USD per 1M edits by billed item, at Cloudflare's published prices:
 * duration $12.50 per 1M GB-s at 128 MB, for the time a room runs or waits
 * without being able to hibernate; requests $0.15 per 1M, with 20 incoming
 * WebSocket messages to one and alarm runs included; Worker requests from
 * outside $0.30 per 1M (`WorkerRequestCounter`); rows written $1 per 1M,
 * with key-value writes and setAlarm; rows read $0.001 per 1M; R2 class A
 * $4.50 and class B $0.36 per 1M; Worker CPU $0.02 per 1M ms.
 */
function billedUsdPer1M(
    counts: Counts,
    edits: number,
    workerRequests: number,
    cpuMs: Array<number | null> = []
) {
    const items = {
        duration: (counts.billableMs / 1000) * 0.128 * 12.5,
        requests:
            (counts.httpRequests + counts.alarmRuns + counts.wsMessages / 20) *
            0.15,
        workerRequests: workerRequests * 0.3,
        rowsWritten:
            counts.rowsWritten + counts.kvRowsWritten + counts.setAlarmRows,
        rowsRead: (counts.rowsRead + counts.kvRowsRead) * 0.001,
        r2: counts.r2ClassA * 4.5 + counts.r2ClassB * 0.36,
        cpu: cpuMs.reduce<number>((sum, ms) => sum + (ms ?? 0), 0) * 0.02
    };
    const round = (usd: number) => Math.round((usd / edits) * 100) / 100;
    return {
        total: round(Object.values(items).reduce((sum, usd) => sum + usd, 0)),
        ...Object.fromEntries(
            Object.entries(items).map(([item, usd]) => [item, round(usd)])
        )
    };
}

test.describe('Normal-editing CPU & DO-cost profile', () => {
    test('measures per-edit CPU and DO billing counters across 120 realistic edits', async ({
        browser,
        request
    }) => {
        test.setTimeout(300000);
        await assertServiceReachable(
            request,
            `${LOCAL_EDITOR_ORIGIN}/?test=true`,
            'Editor'
        );
        await assertServiceReachable(
            request,
            `${LOCAL_WEBSITE_ORIGIN}/`,
            'Website'
        );
        await assertServiceReachable(
            request,
            `${LOCAL_ROOM_ORIGIN}/`,
            'Collab room'
        );

        const runId = `prof-${Date.now().toString(36)}`;
        const emails = makeCloudCollabEmails(runId);
        const ownerSession = await bootstrapCloudCollabSession(
            request,
            emails.owner,
            'owner'
        );
        const ctxM = await browser.newContext();
        const ctxO2 = await browser.newContext();
        await attachCloudCollabCookies(ctxM, ownerSession);
        await attachCloudCollabCookies(ctxO2, ownerSession);
        const pageM = await ctxM.newPage();
        const pageO2 = await ctxO2.newPage();
        const errorsM = await collectPageErrors(pageM);
        const errorsO2 = await collectPageErrors(pageO2);

        const internalToken =
            process.env.COMPACTOR_SHARED_TOKEN || 'e2e-p0-compactor';
        const inspectorUrl =
            process.env.WORKERD_INSPECTOR_URL || 'http://127.0.0.1:9237/json';

        let cdpM: CDPSession | null = null;
        const workerSessions: CDPSession[] = [];
        const profilers = new Map<WorkerCpuBucket, WorkerdInspectorSession>();

        try {
            await pageM.goto(CLOUD_TEST_FONT_URL);
            await waitForCanvasReady(pageM);
            await openMemoryFont(pageM, CLOUD_TEST_FONT);
            await waitForOpenSessionReady(pageM, CLOUD_TEST_FONT);
            await waitForBridgeReady(pageM);
            await installJsonCanonicalizer(pageM);

            const assetId = await saveCurrentFontToCloud(
                pageM,
                `EditProfile-${runId}`
            );
            expect(assetId).toBeTruthy();
            await waitForCloudLiveIdle(pageM);

            const cloudUrl = editorHrefWithTestMode(
                `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${encodeURIComponent(assetId)}`
            );
            await gotoEditorPage(pageO2, cloudUrl);
            await waitForCanvasReady(pageO2);
            await waitForOpenSessionReady(pageO2, assetId);
            await waitForBridgeReady(pageO2);
            await waitForCloudLiveIdle(pageO2);

            const targetGlyphs = await pageM.evaluate(() => {
                const b = (window as any).patchSyncEngine;
                const font = (window as any).currentFontModel;
                const names = (font?.glyphs ?? [])
                    .filter(
                        (g: any) =>
                            g?.name &&
                            g.name !== '.notdef' &&
                            (g.drawings?.[0]?.shapes?.length ?? 0) > 0
                    )
                    .slice(0, 3)
                    .map((g: any) => String(g.name));
                const docIds = names
                    .map((n: string) => b?.glyphDocumentIdForName?.(n))
                    .filter(
                        (id: unknown): id is string => typeof id === 'string'
                    );
                return { names, docIds };
            });
            expect(targetGlyphs.names.length).toBeGreaterThanOrEqual(2);

            const profiledRoomIds = [
                assetId,
                `${assetId}:font-core`,
                `${assetId}:font-deps`,
                `${assetId}:features`,
                `${assetId}:catalog:0`,
                `${assetId}:kerning:0`,
                ...targetGlyphs.docIds.map((docId) => `${assetId}:${docId}`)
            ];

            const costs = new RoomCostReader(assetId, internalToken);
            const workerRequests = new WorkerRequestCounter();
            await workerRequests.watch(pageM);
            await workerRequests.watch(pageO2);
            // Start browser main-thread + worker CDP profilers.
            cdpM = await ctxM.newCDPSession(pageM);
            await cdpM.send('Profiler.enable');
            await cdpM.send('Profiler.setSamplingInterval', { interval: 250 });
            await cdpM.send('Profiler.start');
            await cdpM.send('Target.setAutoAttach', {
                autoAttach: true,
                waitForDebuggerOnStart: false,
                flatten: true
            });

            await costs.reset();
            workerRequests.reset();

            const TOTAL_EDITS = 120;
            const g0 = targetGlyphs.names[0]!;
            const g1 = targetGlyphs.names[1]!;

            const runOutlineEdit = async (
                page: Page,
                glyphName: string,
                dx: number
            ) => {
                await page.evaluate(
                    ({ name, delta }) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const g = w.currentFontModel?.findGlyph?.(name);
                        const d = g?.drawings?.[0];
                        const node = d?.shapes?.[0]?.asPath?.()?.nodes?.[0];
                        if (!bridge || !node) return;
                        bridge.beginTransaction('profile outline edit', null, {
                            compileChangeSource: 'keyboard-outline',
                            compileEditType: 'outline'
                        });
                        try {
                            node.x = Number(node.x) + delta;
                        } finally {
                            bridge.endTransaction();
                        }
                    },
                    { name: glyphName, delta: dx }
                );
            };

            // Node outline commits alternating M and O2
            const outlineEdits = async (count: number) => {
                for (let i = 0; i < count; i += 1) {
                    const page = i % 2 === 0 ? pageM : pageO2;
                    const glyph = i % 3 === 0 ? g1 : g0;
                    await runOutlineEdit(page, glyph, i % 2 === 0 ? 2 : -1);
                }
            };

            // Kerning tweaks on M
            const kerningEdits = async (count: number, from = -10) => {
                for (let i = 0; i < count; i += 1) {
                    await pageM.evaluate(
                        ({ left, right, val }) => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const st = w.currentFontModel?.stations?.[0];
                            if (!bridge || !st) return;
                            bridge.beginTransaction(
                                'profile kern tweak',
                                null,
                                {
                                    compileChangeSource: 'kerning',
                                    compileEditType: null
                                }
                            );
                            try {
                                st.kerning = {
                                    ...(st.kerning ?? {}),
                                    [`${left}:${right}`]: val
                                };
                            } finally {
                                bridge.endTransaction();
                            }
                        },
                        { left: g0, right: g1, val: from - i }
                    );
                }
            };

            // As many undos as redos on M
            const undoRedoEdits = async (count: number) => {
                for (let i = 0; i < count / 2; i += 1) {
                    await pageM.evaluate(() => {
                        (window as any).patchSyncEngine?.undo?.();
                    });
                }
                for (let i = 0; i < count / 2; i += 1) {
                    await pageM.evaluate(() => {
                        (window as any).patchSyncEngine?.redo?.();
                    });
                }
            };

            // Multi-glyph width edits on M
            const multiGlyphEdits = async (count: number) => {
                for (let i = 0; i < count; i += 1) {
                    await pageM.evaluate(
                        ({ names, delta }) => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const font = w.currentFontModel;
                            if (!bridge || !font) return;
                            bridge.beginTransaction(
                                'profile multi-glyph',
                                null,
                                {
                                    compileChangeSource: 'metrics',
                                    compileEditType: null
                                }
                            );
                            try {
                                for (const n of names) {
                                    const d =
                                        font.findGlyph?.(n)?.drawings?.[0];
                                    if (d) d.width = Number(d.width) + delta;
                                }
                            } finally {
                                bridge.endTransaction();
                            }
                        },
                        { names: [g0, g1], delta: i % 2 === 0 ? 3 : -2 }
                    );
                }
            };

            const editBurst = async () => {
                await outlineEdits(60);
                await kerningEdits(20);
                await undoRedoEdits(20);
                await multiGlyphEdits(20);
                await waitForCloudLiveIdle(pageM);
                await waitForCloudLiveIdle(pageO2);
            };
            await editBurst();

            // The first cost formula stops here, before compaction.
            const roomsBeforeCompaction = await costs.read();
            const doStats = sumCounts(
                roomsBeforeCompaction.filter(({ roomId }) =>
                    profiledRoomIds.includes(roomId)
                )
            );

            const undeletedRows = (room: RoomCost): number =>
                Math.max(0, room.roomLogRowsInserted - room.roomLogRowsDeleted);
            const checkpointsOf = (rooms: RoomCost[]): Map<string, number> =>
                new Map(
                    rooms.map(({ roomId, writes }) => [
                        roomId,
                        Object.entries(writes)
                            .filter(([sql]) =>
                                sql.startsWith(
                                    'UPDATE room_state SET last_checkpoint_log_id'
                                )
                            )
                            .reduce((sum, [, rows]) => sum + rows, 0)
                    ])
                );

            // A room keeps its compacted rows for the two minutes in which a
            // client that just caught up may still page through them. The next
            // compaction deletes them, one billed row each.
            const settledCosts = async (): Promise<RoomCost[]> =>
                (await costs.readSettled()).map((room) => ({
                    ...room,
                    rowsWritten: room.rowsWritten + undeletedRows(room)
                }));

            // Every edit is compacted once, and that is part of its cost.
            // `start` is what was counted before the edits.
            const compact = async (
                start: RoomCost[] = []
            ): Promise<RoomCost[]> => {
                const insertedAtStart = new Map(
                    start.map((room) => [room.roomId, room.roomLogRowsInserted])
                );
                const edited = await costs.read();
                const checkpointsBefore = checkpointsOf(edited);
                const editedRoomIds = edited
                    .filter(
                        (room) =>
                            room.roomLogRowsInserted >
                            (insertedAtStart.get(room.roomId) ?? 0)
                    )
                    .map(({ roomId }) => roomId);
                const compacted = await requestDebugRoomControl(
                    pageM,
                    assetId,
                    { action: 'debug-compact' }
                );
                expect(
                    compacted.status,
                    JSON.stringify(compacted.payload)
                ).toBe(200);
                await expect
                    .poll(
                        async () => {
                            const now = checkpointsOf(await costs.read());
                            return editedRoomIds.filter(
                                (roomId) =>
                                    (now.get(roomId) ?? 0) <=
                                    (checkpointsBefore.get(roomId) ?? 0)
                            );
                        },
                        {
                            message: 'rooms that were not compacted',
                            timeout: 30000
                        }
                    )
                    .toEqual([]);
                return settledCosts();
            };
            const roomsAfterCompaction = await compact();
            const requestsOfBurst = workerRequests.read();
            // Each window’s first write to a glyph needs a preflight. None
            // counted means the browser no longer reports them.
            expect(requestsOfBurst.preflights).toBeGreaterThan(0);
            expect(requestsOfBurst.total).toBeGreaterThan(
                requestsOfBurst.preflights
            );

            const browserProfileRes = await cdpM.send('Profiler.stop');
            // A second round, one kind of edit at a time.
            for (const [editType, run] of [
                ['outline', outlineEdits],
                ['kerning', (count: number) => kerningEdits(count, -110)],
                ['undoRedo', undoRedoEdits],
                ['multiGlyph', multiGlyphEdits]
            ] as const) {
                const start = await settledCosts();
                const requestsAtStart = workerRequests.read().total;
                await run(20);
                await waitForCloudLiveIdle(pageM);
                await waitForCloudLiveIdle(pageO2);
                const after = sumCounts(await compact(start));
                console.log(
                    `[edit-cost] ${JSON.stringify({
                        editType,
                        edits: 20,
                        usdPer1M: billedUsdPer1M(
                            countsSince(after, sumCounts(start)),
                            20,
                            workerRequests.read().total - requestsAtStart
                        )
                    })}`
                );
            }

            const fatalErrorsM = errorsM.filter(
                (e) => !e.startsWith('warning:')
            );
            const fatalErrorsO2 = errorsO2.filter(
                (e) => !e.startsWith('warning:')
            );
            expect(fatalErrorsM).toEqual([]);
            expect(fatalErrorsO2).toEqual([]);
            // The Workers’ CPU needs a burst of its own: V8’s profiler sometimes
            // crashes workerd (wrangler starts it again), which would lose the
            // counters above. A crash repeats this burst and nothing else.
            const profileWorkers = async (): Promise<
                Record<WorkerCpuBucket, number>
            > => {
                await costs.reset();
                for (const [name, url] of await findWorkerInspectors(
                    inspectorUrl
                )) {
                    const session = new WorkerdInspectorSession(name);
                    if (await session.connectWs(url, new URL(url).origin)) {
                        profilers.set(name, session);
                    }
                }
                await editBurst();
                await compact();
                const cpuMs = { room: 0, validator: 0, compactor: 0 };
                for (const name of WORKERS) {
                    const profile = await profilers
                        .get(name)
                        ?.stopAndReadProfile();
                    cpuMs[name] = sumActiveProfileMs(profile, name).totalMs;
                    expect(cpuMs[name], `CPU of ${name}`).toBeGreaterThan(0);
                }
                return cpuMs;
            };
            let cpuMs: Record<WorkerCpuBucket, number> | null = null;
            for (let attempt = 1; !cpuMs; attempt += 1) {
                try {
                    cpuMs = await profileWorkers();
                } catch (error) {
                    if (attempt === 4) throw error;
                    console.log(
                        `[edit-profile] CPU pass ${attempt} failed: ${String(error).split('\n')[0]}`
                    );
                    for (const session of profilers.values()) session.close();
                    profilers.clear();
                    await pageM.waitForTimeout(5_000);
                }
            }
            const {
                room: roomMs,
                validator: validatorMs,
                compactor: compactorMs
            } = cpuMs;

            const clientAgg = sumActiveProfileMs(
                browserProfileRes?.profile as CpuProfile
            );
            const round2 = (v: number) => Math.round(v * 100) / 100;
            const roomCpuMs = round2(roomMs / TOTAL_EDITS);
            const validatorCpuMs = round2(validatorMs / TOTAL_EDITS);
            const compactorCpuMs = round2(compactorMs / TOTAL_EDITS);
            const clientCpuMs = round2(clientAgg.totalMs / TOTAL_EDITS);
            const doStorageOps = round2(
                (doStats.sqlReads + doStats.sqlWrites) / TOTAL_EDITS
            );
            const doActiveMs = round2(doStats.activeMs / TOTAL_EDITS);

            // Cloudflare Workers Paid + Durable Objects published marginal rates per 1M edits:
            // - Worker CPU: $0.02 / 1M CPU-ms
            // - DO requests: $0.15 / 1M requests
            // - DO duration (128 MB = 0.125 GB): $12.50 / 1M GB-s
            // - DO SQLite: $0.001 / 1M rows read + $1.00 / 1M rows written
            // This formula never saw the validator's and compactor's CPU, the
            // setAlarm rows, compaction, R2 or the time a room waits. It
            // stays as it was, so that cycles remain comparable; the billed
            // cost is in the next line.
            const workerCpuUsd = roomCpuMs * 0.02;
            const doReqUsd = (doStats.doRequests / TOTAL_EDITS) * 0.15;
            const doDurUsd = (doActiveMs / 1000) * 0.125 * 12.5;
            const doSqlUsd =
                (doStats.rowsRead / TOTAL_EDITS) * 0.001 +
                (doStats.rowsWritten / TOTAL_EDITS) * 1.0;
            const estUsdPer1M = round2(
                workerCpuUsd + doReqUsd + doDurUsd + doSqlUsd
            );

            console.log(
                `[edit-profile] ${JSON.stringify({
                    edits: TOTAL_EDITS,
                    roomCpuMs,
                    validatorCpuMs,
                    compactorCpuMs,
                    clientCpuMs,
                    doStorageOps,
                    doActiveMs,
                    estUsdPer1M,
                    doRequestsPerEdit: round2(doStats.doRequests / TOTAL_EDITS),
                    sqlReadsPerEdit: round2(doStats.sqlReads / TOTAL_EDITS),
                    sqlWritesPerEdit: round2(doStats.sqlWrites / TOTAL_EDITS),
                    rowsWrittenPerEdit: round2(
                        doStats.rowsWritten / TOTAL_EDITS
                    )
                })}`
            );

            // What Cloudflare bills for the same 120 edits.
            const all = sumCounts(roomsAfterCompaction);
            const allCpuMs = [roomMs, validatorMs, compactorMs];
            console.log(
                `[edit-cost] ${JSON.stringify({
                    edits: TOTAL_EDITS,
                    oldFormulaUsdPer1M: estUsdPer1M,
                    newFormulaUsdPer1M: billedUsdPer1M(
                        all,
                        TOTAL_EDITS,
                        requestsOfBurst.total,
                        allCpuMs
                    ),
                    // The total as Cycles 11 to 22 had it, before the Worker
                    // request fee was counted: compare those with this one.
                    withoutWorkerRequestsUsdPer1M: billedUsdPer1M(
                        all,
                        TOTAL_EDITS,
                        0,
                        allCpuMs
                    ).total,
                    // Compaction sends nothing from the pages.
                    ofThatCompaction: billedUsdPer1M(
                        countsSince(all, sumCounts(roomsBeforeCompaction)),
                        TOTAL_EDITS,
                        0
                    ),
                    workerRequests: requestsOfBurst,
                    perEdit: Object.fromEntries(
                        COUNTERS.map((key) => [
                            key,
                            round2(all[key] / TOTAL_EDITS)
                        ])
                    ),
                    // Edits are batched before they are sent, so requests
                    // per edit vary between runs; per journal row they don't.
                    requestsPerJournalRow: round2(
                        (doStats.httpRequests + doStats.wsMessages) /
                            Math.max(1, doStats.roomLogRowsInserted)
                    )
                })}`
            );
            const byRoomType = new Map<string, RoomCost[]>();
            for (const room of roomsAfterCompaction) {
                const type =
                    room.roomId.slice(assetId.length + 1).split(':')[0] ||
                    'hub';
                byRoomType.set(type, [...(byRoomType.get(type) ?? []), room]);
            }
            for (const [roomType, rooms] of byRoomType) {
                console.log(
                    `[edit-cost] ${JSON.stringify({
                        roomType,
                        rooms: rooms.length,
                        usdPer1M: billedUsdPer1M(
                            sumCounts(rooms),
                            TOTAL_EDITS,
                            requestsOfBurst.byType[roomType] ?? 0
                        )
                    })}`
                );
            }

            expect(doStorageOps).toBeGreaterThan(0);
        } finally {
            for (const session of profilers.values()) session.close();
            for (const s of workerSessions) {
                await s.detach().catch(() => {});
            }
            if (cdpM) await cdpM.detach().catch(() => {});
            await ctxM.close();
            await ctxO2.close();
            await cleanupCloudCollabUsers(request, [emails.owner]);
        }
    });
});
