import { test, expect } from './fixtures';
import { type CDPSession, type Page } from '@playwright/test';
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
            this.pending.set(id, { resolve, reject });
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

class WorkerdInspectorClient {
    private sessions: WorkerdInspectorSession[] = [];

    async connect(inspectorJsonUrl: string): Promise<boolean> {
        try {
            const res = await fetch(inspectorJsonUrl);
            if (!res.ok) return false;
            const targets = (await res.json()) as Array<{
                webSocketDebuggerUrl?: string;
                title?: string;
                url?: string;
            }>;
            if (!Array.isArray(targets) || targets.length === 0) return false;
            const origin = new URL(inspectorJsonUrl).origin;
            const seenUrls = new Set<string>();
            const candidates: Array<{
                wsUrl: string;
                defaultBucket: WorkerCpuBucket;
            }> = [];
            for (const target of targets) {
                const wsUrl = target?.webSocketDebuggerUrl;
                if (!wsUrl || seenUrls.has(wsUrl)) continue;
                seenUrls.add(wsUrl);
                const meta =
                    `${target.title ?? ''} ${target.url ?? ''}`.toLowerCase();
                const defaultBucket: WorkerCpuBucket = meta.includes(
                    'validator'
                )
                    ? 'validator'
                    : meta.includes('compactor')
                      ? 'compactor'
                      : 'room';
                candidates.push({ wsUrl, defaultBucket });
            }
            if (candidates.length === 0) return false;
            const connected = await Promise.all(
                candidates.map(async ({ wsUrl, defaultBucket }) => {
                    const session = new WorkerdInspectorSession(defaultBucket);
                    const ok = await session.connectWs(wsUrl, origin);
                    return ok ? session : null;
                })
            );
            this.sessions = connected.filter(
                (s): s is WorkerdInspectorSession => s !== null
            );
            return this.sessions.length > 0;
        } catch {
            this.close();
            return false;
        }
    }

    async stopAndReadProfiles(): Promise<
        Array<{ profile: CpuProfile; defaultBucket: WorkerCpuBucket }>
    > {
        const current = this.sessions;
        this.sessions = [];
        if (current.length === 0) return [];
        const results = await Promise.all(
            current.map(async (session) => ({
                profile: await session.stopAndReadProfile(),
                defaultBucket: session.defaultBucket
            }))
        );
        return results.filter(
            (
                entry
            ): entry is {
                profile: CpuProfile;
                defaultBucket: WorkerCpuBucket;
            } => entry.profile !== null
        );
    }

    close(): void {
        for (const session of this.sessions) {
            session.close();
        }
        this.sessions = [];
    }
}

async function fetchProfileStats(
    roomIds: string[],
    token: string,
    reset = false
): Promise<{
    sqlReads: number;
    sqlWrites: number;
    rowsRead: number;
    rowsWritten: number;
    doRequests: number;
    activeMs: number;
}> {
    const totals = {
        sqlReads: 0,
        sqlWrites: 0,
        rowsRead: 0,
        rowsWritten: 0,
        doRequests: 0,
        activeMs: 0
    };
    for (const roomId of roomIds) {
        const res = await fetch(
            `${LOCAL_ROOM_ORIGIN}/room/${encodeURIComponent(roomId)}/internal/profile-stats${reset ? '?reset=1' : ''}`,
            {
                method: reset ? 'POST' : 'GET',
                headers: { Authorization: `Bearer ${token}` }
            }
        ).catch(() => null);
        if (!res || !res.ok) continue;
        const data = (await res.json()) as Partial<typeof totals>;
        totals.sqlReads += Number(data.sqlReads || 0);
        totals.sqlWrites += Number(data.sqlWrites || 0);
        totals.rowsRead += Number(data.rowsRead || 0);
        totals.rowsWritten += Number(data.rowsWritten || 0);
        totals.doRequests += Number(data.doRequests || 0);
        totals.activeMs += Number(data.activeMs || 0);
    }
    return totals;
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
        const workerd = new WorkerdInspectorClient();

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

            // Reset DO profile stats right before the 120-edit burst.
            await fetchProfileStats(profiledRoomIds, internalToken, true);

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

            // Start workerd V8 CPU profiler.
            await workerd.connect(inspectorUrl);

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

            // 1) 60 node outline commits alternating M and O2
            for (let i = 0; i < 60; i += 1) {
                const page = i % 2 === 0 ? pageM : pageO2;
                const glyph = i % 3 === 0 ? g1 : g0;
                await runOutlineEdit(page, glyph, i % 2 === 0 ? 2 : -1);
            }

            // 2) 20 kerning tweaks on M
            for (let i = 0; i < 20; i += 1) {
                await pageM.evaluate(
                    ({ left, right, val }) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const st = w.currentFontModel?.stations?.[0];
                        if (!bridge || !st) return;
                        bridge.beginTransaction('profile kern tweak', null, {
                            compileChangeSource: 'kerning',
                            compileEditType: null
                        });
                        try {
                            st.kerning = {
                                ...(st.kerning ?? {}),
                                [`${left}:${right}`]: val
                            };
                        } finally {
                            bridge.endTransaction();
                        }
                    },
                    { left: g0, right: g1, val: -10 - i }
                );
            }

            // 3) 20 undo/redo operations (10 undo + 10 redo) on M
            for (let i = 0; i < 10; i += 1) {
                await pageM.evaluate(() => {
                    (window as any).patchSyncEngine?.undo?.();
                });
            }
            for (let i = 0; i < 10; i += 1) {
                await pageM.evaluate(() => {
                    (window as any).patchSyncEngine?.redo?.();
                });
            }

            // 4) 20 multi-glyph width edits on M
            for (let i = 0; i < 20; i += 1) {
                await pageM.evaluate(
                    ({ names, delta }) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const font = w.currentFontModel;
                        if (!bridge || !font) return;
                        bridge.beginTransaction('profile multi-glyph', null, {
                            compileChangeSource: 'metrics',
                            compileEditType: null
                        });
                        try {
                            for (const n of names) {
                                const d = font.findGlyph?.(n)?.drawings?.[0];
                                if (d) d.width = Number(d.width) + delta;
                            }
                        } finally {
                            bridge.endTransaction();
                        }
                    },
                    { names: [g0, g1], delta: i % 2 === 0 ? 3 : -2 }
                );
            }

            await waitForCloudLiveIdle(pageM);
            await waitForCloudLiveIdle(pageO2);

            // Trigger compaction on the hottest glyph shard so compactor CPU is captured.
            const hotRoomId = `${assetId}:${targetGlyphs.docIds[0]}`;
            await fetch(
                `${LOCAL_ROOM_ORIGIN}/room/${encodeURIComponent(hotRoomId)}/compact`,
                {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${internalToken}` }
                }
            ).catch(() => null);

            const [browserProfileRes, workerdProfiles, doStats] =
                await Promise.all([
                    cdpM.send('Profiler.stop'),
                    workerd.stopAndReadProfiles(),
                    fetchProfileStats(profiledRoomIds, internalToken, false)
                ]);

            const clientAgg = sumActiveProfileMs(
                browserProfileRes?.profile as CpuProfile
            );
            const workerdAgg = workerdProfiles.reduce(
                (acc, { profile, defaultBucket }) => {
                    const part = sumActiveProfileMs(profile, defaultBucket);
                    acc.totalMs += part.totalMs;
                    acc.roomMs += part.roomMs;
                    acc.validatorMs += part.validatorMs;
                    acc.compactorMs += part.compactorMs;
                    return acc;
                },
                { totalMs: 0, roomMs: 0, validatorMs: 0, compactorMs: 0 }
            );

            const round2 = (v: number) => Math.round(v * 100) / 100;
            const roomCpuMs = round2(workerdAgg.roomMs / TOTAL_EDITS);
            const validatorCpuMs = round2(workerdAgg.validatorMs / TOTAL_EDITS);
            const compactorCpuMs = round2(workerdAgg.compactorMs / TOTAL_EDITS);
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
            const workerCpuUsd =
                (roomCpuMs + validatorCpuMs + compactorCpuMs) * 0.02;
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

            const fatalErrorsM = errorsM.filter(
                (e) => !e.startsWith('warning:')
            );
            const fatalErrorsO2 = errorsO2.filter(
                (e) => !e.startsWith('warning:')
            );
            expect(fatalErrorsM).toEqual([]);
            expect(fatalErrorsO2).toEqual([]);
            expect(doStorageOps).toBeGreaterThan(0);
        } finally {
            workerd.close();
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
