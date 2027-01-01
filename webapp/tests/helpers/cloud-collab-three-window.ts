/**
 * Shared helpers for cloud-collab three-window Playwright specs.
 */
import {
    expect,
    type APIRequestContext,
    type BrowserContext,
    type Page
} from '@playwright/test';
import { shouldIgnoreCrossWindowPageError } from './change-bridge-cross-window';
import {
    LOCAL_EDITOR_ORIGIN,
    LOCAL_ROOM_ORIGIN,
    LOCAL_WEBSITE_ORIGIN,
    cloudCollabOperatorHeaders
} from './cloud-collab-session';
import { collectBinaryFacts } from './fuzz-binary-checks';

export async function dumpCloudGlyphSync(
    page: Page,
    glyphName: string,
    drawingId: string
): Promise<Record<string, unknown>> {
    return page.evaluate(
        ({ glyphName, layerId: drawingId }) => {
            const plugin = (window as any).cloudPlugin;
            const bridge = (window as any).changeBridge;
            const glyph = (window as any).currentFontModel?.findGlyph?.(
                glyphName
            );
            const drawing = glyph?.findDrawingById?.(drawingId);
            const node = drawing?.paths?.[0]?.nodes?.[0];
            const documentId = bridge?.glyphDocumentIdForName?.(glyphName);
            const tokens = bridge?.listGlyphRevisionTokens?.() ?? [];
            const glyphId = documentId?.startsWith?.('glyph:')
                ? documentId.slice('glyph:'.length)
                : null;
            const token = tokens.find(
                (entry: { glyphId: string }) => entry.glyphId === glyphId
            );
            const transportStates: Map<string, any> | undefined =
                plugin?._liveSession?._transportStates;
            const adapters = Array.from(transportStates?.values?.() ?? [])
                .map((st: any) =>
                    (st?.kind === 'socket' ||
                        st?.kind === 'draining' ||
                        st?.kind === 'connecting') &&
                    st.adapter
                        ? st.adapter
                        : null
                )
                .filter(Boolean)
                .map((adapter: any) => {
                    const lc = adapter?.connectionLifecycleState;
                    return {
                        documentId: adapter?._documentId ?? null,
                        clientId: adapter?._clientId ?? null,
                        status: adapter?.status ?? null,
                        hasSynced: adapter?.initialSyncState?.kind === 'synced',
                        seq: adapter?._seq ?? null,
                        queuedOutbound:
                            adapter?._pendingOutboundPackets?.length ?? null,
                        pendingAcks:
                            adapter?.outboundInFlightAckCount ??
                            adapter?._outboundInFlightAcks?.size ??
                            0,
                        appliedLogId: adapter?._appliedLogId ?? null,
                        lastInboundAt: adapter?._lastInboundMessageAt ?? null,
                        terminalError:
                            lc?.kind === 'stopped' || lc?.kind === 'error'
                                ? (lc.detail ?? lc.reason ?? null)
                                : null
                    };
                });
            return {
                path: (window as any).fontManager?.currentFont?.path,
                status: plugin?.connectionStatus ?? null,
                liveIds: plugin?._liveSession?.liveDocumentIds?.() ?? null,
                documentId: documentId ?? null,
                tokenRevision: token?.revision ?? null,
                hasCatchUpRevision: !!(
                    documentId &&
                    token?.revision &&
                    bridge?.glyphHasCatchUpRevision?.(
                        documentId,
                        token.revision
                    )
                ),
                adapters,
                trace: (window as any).__cloudGlyphSyncTrace ?? null,
                tokenCount: tokens.length,
                modelXY: node ? { x: node.x, y: node.y } : null,
                subset: (
                    (
                        window as any
                    ).fontManager?.getConstrainedEditingSubsetGlyphs?.() ?? []
                ).slice(0, 24)
            };
        },
        { glyphName, layerId: drawingId }
    );
}

export async function assertServiceReachable(
    request: { get: (url: string) => Promise<{ status: () => number }> },
    url: string,
    label: string
): Promise<void> {
    try {
        await request.get(url);
    } catch (error) {
        throw new Error(
            `${label} is not reachable at ${url}. Start the cloud-collab stack (npm run test:cloud-collab) or the local website/room/editor. ${(error as Error).message}`
        );
    }
}

export async function saveCurrentFontToCloud(
    page: Page,
    name: string
): Promise<string> {
    const cloudLogs: string[] = [];
    const failedRequests: string[] = [];
    const onConsole = (msg: { text: () => string }) => {
        const text = msg.text();
        if (
            /CloudAdapter|CloudLiveSession|CloudPlugin|Connecting to room|cloud sync/i.test(
                text
            )
        ) {
            cloudLogs.push(text);
        }
    };
    page.on('console', onConsole);
    const onRequestFailed = (request: {
        url: () => string;
        failure: () => { errorText?: string } | null;
    }) => {
        const url = request.url();
        if (
            url.startsWith(LOCAL_ROOM_ORIGIN) ||
            url.startsWith(LOCAL_WEBSITE_ORIGIN) ||
            url.includes('/api/cloud/')
        ) {
            failedRequests.push(
                `${url} (${request.failure()?.errorText ?? 'unknown failure'})`
            );
        }
    };
    page.on('requestfailed', onRequestFailed);
    try {
        const result = await page.evaluate(async (assetName) => {
            const plugin = (window as any).cloudPlugin;
            if (!plugin?.saveAs) {
                return { error: 'cloudPlugin.saveAs is not available' };
            }
            try {
                if (typeof plugin.waitForSaveReady === 'function') {
                    await plugin.waitForSaveReady();
                }
                const assetId = await plugin.saveAs(assetName);
                return { assetId };
            } catch (error) {
                return {
                    error:
                        error instanceof Error ? error.message : String(error)
                };
            }
        }, name);
        if (result.error || !result.assetId) {
            const logTail = cloudLogs.slice(-40).join('\n');
            throw new Error(
                `cloud saveAs failed: ${result.error || 'missing assetId'}${logTail ? `\n${logTail}` : ''}${failedRequests.length ? `\nfailed requests:\n${failedRequests.join('\n')}` : ''}`
            );
        }
        return result.assetId;
    } finally {
        page.off('console', onConsole);
        page.off('requestfailed', onRequestFailed);
    }
}

export function editorHrefWithTestMode(href: string): string {
    const url = new URL(href, LOCAL_EDITOR_ORIGIN);
    // When parallel fuzzers share one local website (`EDITOR_APP_URL` pinned to
    // the first runner's port), rewrite localhost invite redirects back to this
    // runner's own editor origin so each run stays isolated on its own server.
    const localEditor = new URL(LOCAL_EDITOR_ORIGIN);
    if (
        url.hostname === 'localhost' &&
        localEditor.hostname === 'localhost' &&
        url.host !== localEditor.host
    ) {
        url.protocol = localEditor.protocol;
        url.host = localEditor.host;
    }
    url.searchParams.set('test', 'true');
    url.searchParams.set('examples', 'core');
    return url.toString();
}

export async function gotoEditorPage(page: Page, href: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            await page.goto(href, { waitUntil: 'load' });
            return;
        } catch (error) {
            lastError = error;
            const message =
                error instanceof Error ? error.message : String(error);
            if (!message.includes('ERR_SOCKET_NOT_CONNECTED')) {
                throw error;
            }
            await new Promise((resolve) =>
                setTimeout(resolve, 750 * (attempt + 1))
            );
        }
    }
    throw lastError;
}

export async function postRoomToken(
    page: Page,
    assetId: string
): Promise<{ status: number; role: string | null; error: string | null }> {
    return page.evaluate(async (id) => {
        const base = String(
            (window as any).authManager?.websiteURL || ''
        ).replace(/\/$/, '');
        const resp = await fetch(
            `${base}/api/cloud/assets/${encodeURIComponent(id)}/room-token`,
            {
                method: 'POST',
                credentials: 'include',
                cache: 'no-store',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ roomLayout: 2 })
            }
        );
        const text = await resp.text();
        let payload: { token?: string; error?: string } = {};
        try {
            payload = text ? JSON.parse(text) : {};
        } catch {
            payload = {};
        }
        let role: string | null = null;
        if (typeof payload.token === 'string') {
            const parts = payload.token.split('.');
            if (parts.length >= 2) {
                const json = atob(
                    parts[1]
                        .replace(/-/g, '+')
                        .replace(/_/g, '/')
                        .padEnd(
                            parts[1].length + ((4 - (parts[1].length % 4)) % 4),
                            '='
                        )
                );
                try {
                    role = JSON.parse(json).role ?? null;
                } catch {
                    role = null;
                }
            }
        }
        return {
            status: resp.status,
            role,
            error: payload.error || null
        };
    }, assetId);
}

export async function waitForRoomTokenStatus(
    page: Page,
    assetId: string,
    status: number,
    timeoutMs = 15000
): Promise<{ status: number; role: string | null; error: string | null }> {
    let last = await postRoomToken(page, assetId);
    if (last.status !== status) {
        await expect
            .poll(
                async () => {
                    last = await postRoomToken(page, assetId);
                    return last.status;
                },
                { timeout: timeoutMs, intervals: [25, 50, 100, 200] }
            )
            .toBe(status);
    }
    expect(last.status).toBe(status);
    return last;
}

export async function waitForCloudLiveIdle(
    page: Page,
    timeoutMs = 90000
): Promise<void> {
    try {
        // FS-36: Fuse waitForPendingCloudCommits + event-driven idle wait into
        // a single page.evaluate woken by `cloudConnectionStatusChanged` (with
        // a 25ms fallback interval) instead of a second `waitForFunction` IPC.
        const settled = await page.evaluate(async (timeout: number) => {
            const w = window as any;
            await w.patchSyncEngine?.waitForPendingCloudCommits?.();
            const isIdle = (): boolean => {
                const plugin = w.cloudPlugin;
                const assetId = plugin?.activeAssetId;
                return (
                    !!plugin &&
                    !!assetId &&
                    plugin.connectionStatus === 'connected' &&
                    plugin.getAssetPendingSyncCount(assetId) === 0
                );
            };
            if (isIdle()) {
                return true;
            }
            return new Promise<boolean>((resolve) => {
                let done = false;
                const finish = (ok: boolean) => {
                    if (done) return;
                    done = true;
                    window.removeEventListener(
                        'cloudConnectionStatusChanged',
                        check
                    );
                    clearInterval(pollTimer);
                    clearTimeout(timeoutTimer);
                    resolve(ok);
                };
                const check = () => {
                    if (isIdle()) finish(true);
                };
                window.addEventListener('cloudConnectionStatusChanged', check);
                const pollTimer = setInterval(check, 25);
                const timeoutTimer = setTimeout(
                    () => finish(isIdle()),
                    Math.max(100, timeout)
                );
                check();
            });
        }, timeoutMs);
        if (!settled) {
            throw new Error(`Timeout ${timeoutMs}ms exceeded`);
        }
    } catch (error) {
        const snapshot = await page.evaluate(() => {
            const plugin = (window as any).cloudPlugin;
            const assetId = plugin?.activeAssetId;
            const session = plugin?._liveSession;
            return {
                assetId,
                connectionStatus: plugin?.connectionStatus,
                connectionDetail: plugin?.getAssetConnectionDetail?.(assetId),
                pendingSyncCount: plugin?.getAssetPendingSyncCount?.(assetId),
                sessionStatus: session?.status,
                walPending: session?.pendingSyncCount,
                liveDocumentIds: session?.liveDocumentIds?.(),
                walRecords: session?._wal
                    ?.recordsFor?.()
                    ?.map(
                        (record: { documentId?: string }) => record.documentId
                    )
            };
        });
        throw new Error(
            `waitForCloudLiveIdle timed out: ${JSON.stringify(snapshot)}\n${
                error instanceof Error ? error.message : String(error)
            }`
        );
    }
}

export async function glyphNodeX(page: Page, glyphName = 'a'): Promise<number> {
    return page.evaluate((name) => {
        const glyph = (window as any).currentFontModel.findGlyph(name);
        return glyph.drawings[0].paths[0].nodes[0].x;
    }, glyphName);
}

export async function getLiveAccessSnapshot(
    page: Page
): Promise<Record<string, any>> {
    return page.evaluate(() => {
        const plugin = (window as any).cloudPlugin;
        return plugin?.getLiveAccessSnapshot?.() ?? null;
    });
}

export async function waitForLiveAccess(
    page: Page,
    predicate: (snapshot: Record<string, any>) => boolean,
    timeoutMs = 15000
): Promise<Record<string, any>> {
    let snapshot = await getLiveAccessSnapshot(page);
    if (!snapshot || !predicate(snapshot)) {
        await expect
            .poll(
                async () => {
                    snapshot = await getLiveAccessSnapshot(page);
                    return !!snapshot && predicate(snapshot);
                },
                {
                    timeout: timeoutMs,
                    intervals: [25, 50, 100, 200],
                    message:
                        'live access snapshot predicate did not become true'
                }
            )
            .toBe(true);
    }
    return snapshot;
}

export async function probeRoomShardState(
    request: APIRequestContext,
    options: {
        assetId: string;
        shardPath: string;
        token?: string | null;
        method: 'GET' | 'POST';
    }
): Promise<{ status: number; body: string }> {
    const url = `${LOCAL_ROOM_ORIGIN}/room/${encodeURIComponent(options.assetId)}/shards/${options.shardPath}/state`;
    const headers: Record<string, string> = {};
    if (options.token) {
        headers.Authorization = `Bearer ${options.token}`;
    }
    if (options.method === 'POST') {
        headers['Content-Type'] = 'application/octet-stream';
        headers['Content-Length'] = '3';
    }
    const response = await request.fetch(url, {
        method: options.method,
        headers,
        data: options.method === 'POST' ? Buffer.from([1, 2, 3]) : undefined,
        failOnStatusCode: false
    });
    return {
        status: response.status(),
        body: await response.text()
    };
}

export async function glyphShardPath(
    page: Page,
    glyphName = 'a'
): Promise<string> {
    const documentId = await page.evaluate((name) => {
        const bridge = (window as any).changeBridge;
        return bridge?.glyphDocumentIdForName?.(name) || null;
    }, glyphName);
    expect(documentId).toMatch(/^glyph:/);
    return String(documentId).replace(/:/g, '/');
}

export async function collectPageErrors(page: Page): Promise<string[]> {
    const errors: string[] = [];
    page.on('pageerror', (err) => {
        if (shouldIgnoreCrossWindowPageError(err.message)) {
            return;
        }
        console.log(`[pageerror] ${err.stack || err.message}`);
        errors.push(err.message);
    });
    return errors;
}

/** Glyph names this window holds a live cloud socket for (main windows). */
export async function liveGlyphNames(page: Page): Promise<string[]> {
    const { liveGlyphs } = await readWindowCollabWorkAndMeta(page, {
        includeLive: true
    });
    return liveGlyphs;
}

/** Point the editing text run at `text` and select the glyph at `selectedIndex`. */
export async function setEditingText(
    page: Page,
    text: string,
    selectedIndex: number
): Promise<void> {
    await page.evaluate(
        async ({ value, index }) => {
            const glyphCanvas = (window as any).glyphCanvas;
            const editor = glyphCanvas?.textRunEditor;
            editor?.setTextBuffer?.(value);
            await editor?.shapeText?.(true);
            await editor?.selectGlyphByIndex?.(index, true);
            await glyphCanvas?.doUIUpdateAsync?.();
        },
        { value: text, index: selectedIndex }
    );
}

/**
 * What the compiled editing font draws for the text run: every shaped
 * glyph’s outline and advance, read from the font HarfBuzz shapes with.
 */
export async function compiledTextRun(
    page: Page
): Promise<Array<{ path: string; advance: number }>> {
    return page.evaluate(() => {
        const editor = (window as any).glyphCanvas?.textRunEditor;
        const shaped: Array<{ g: number; ax: number }> =
            editor?.shapedGlyphs ?? [];
        return shaped.map((glyph) => ({
            path: String(editor.hbFont?.glyphToPath(glyph.g) ?? ''),
            advance: Math.round(Number(glyph.ax))
        }));
    });
}

/** Paint these glyphs’ overview tiles now, as scrolling them in would. */
export async function paintOverviewTiles(
    page: Page,
    glyphNames: string[]
): Promise<void> {
    await page.evaluate(
        (names) =>
            (window as any).glyphOverviewInstance?.refreshChangedGlyphTiles?.(
                names
            ),
        glyphNames
    );
}

/**
 * Per glyph: whether its overview tile holds an outline other than what this
 * window’s worker holds now (an empty tile fetches when shown), and that
 * worker outline at `location` for comparing windows.
 */
export async function overviewTileState(
    page: Page,
    glyphNames: string[],
    location: Record<string, number>,
    options?: { skipFixedOutlines?: boolean; onlyFixedOutlines?: boolean }
): Promise<
    Array<{ name: string; tileStale: boolean; outline: string | null }>
> {
    const raw = await collectBinaryFacts(page, {
        onlyTiles: true,
        readTiles: {
            glyphNames,
            fixedLocation: location,
            skipFixedOutlines: options?.skipFixedOutlines === true,
            onlyFixedOutlines: options?.onlyFixedOutlines === true,
            mode: 'state'
        }
    });
    return raw.tiles?.state ?? [];
}

/**
 * Digest-only variant of `overviewTileState`: returns stale tile names and a
 * SHA-256 hash of the canonical fixed-location outlines payload without
 * transferring full serialized outlines over CDP, and skips fetching
 * fixed-location outlines whenever any tile is still stale.
 */
export async function overviewTileDigest(
    page: Page,
    glyphNames: string[],
    location: Record<string, number>,
    options?: {
        skipFixedOutlines?: boolean;
        deferFixedOutlinesUntilClean?: boolean;
        onlyFixedOutlines?: boolean;
        awaitCleanMs?: number;
    }
): Promise<{ staleNames: string[]; outlinesHash: string | null }> {
    const raw = await collectBinaryFacts(page, {
        onlyTiles: true,
        readTiles: {
            glyphNames,
            fixedLocation: location,
            skipFixedOutlines: options?.skipFixedOutlines === true,
            deferFixedOutlinesUntilClean:
                options?.deferFixedOutlinesUntilClean === true,
            onlyFixedOutlines: options?.onlyFixedOutlines === true,
            awaitCleanMs: options?.awaitCleanMs ?? 0
        }
    });
    return raw.tiles ?? { staleNames: [], outlinesHash: null };
}

/**
 * For each named tile, what it drew and what the worker holds now at the
 * overview’s location (width and shapes, shortened), with the pending
 * collaborator-cascade previews: why a tile counts as stale.
 */
export async function describeStaleTiles(
    page: Page,
    glyphNames: string[]
): Promise<string[]> {
    const raw = await collectBinaryFacts(page, {
        onlyTiles: true,
        readTiles: {
            glyphNames,
            fixedLocation: {},
            mode: 'describe'
        }
    });
    return raw.tiles?.description ?? [];
}

/** Room traffic one browser context sent and received, seen by Playwright. */
export interface CloudRoomTraffic {
    frames: {
        url: string;
        direction: 'sent' | 'received';
        binary: boolean;
        bytes: number;
        page: Page;
    }[];
    requests: {
        url: string;
        method: string;
        body: string;
        page: Page | null;
        /** Filled in once the response has finished (`-1` on `requestfailed`). */
        requestBytes?: number;
        responseBytes?: number;
        status?: number;
        failureText?: string;
    }[];
    /** Socket opens and closes, in order. */
    sockets: { url: string; event: 'open' | 'close' }[];
    /** Room-token HTTP requests observed on the website origin. */
    roomTokenRequests?: { url: string; method: string; page: Page | null }[];
    /** Running count of binary WebSocket frames (O(1) quiet signature). */
    binaryFrameCount: number;
    /** Listeners notified on any binary frame, room HTTP request, or socket event. */
    onActivity?: Set<() => void>;
}

/**
 * Wait until any recorder observes a binary frame, room HTTP request, or
 * socket event, or until `timeoutMs` elapses.
 */
export async function waitForNextRoomTrafficEvent(
    recorders: CloudRoomTraffic[],
    timeoutMs: number
): Promise<void> {
    if (timeoutMs <= 0) {
        return;
    }
    await new Promise<void>((resolve) => {
        let settled = false;
        const onEvent = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            for (const recorder of recorders) {
                recorder.onActivity?.delete(onEvent);
            }
            resolve();
        };
        const timer = setTimeout(onEvent, timeoutMs);
        for (const recorder of recorders) {
            recorder.onActivity?.add(onEvent);
        }
    });
}

/**
 * Wait until `quietMs` of continuous silence passes across `recorders`
 * (resetting on every binary frame, room HTTP request, or socket event),
 * bounded by `maxWaitMs`.
 */
export async function waitForRoomTrafficQuietWindow(
    recorders: CloudRoomTraffic[],
    quietMs: number,
    maxWaitMs: number
): Promise<void> {
    if (quietMs <= 0) {
        return;
    }
    await new Promise<void>((resolve) => {
        let settled = false;
        let quietTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            if (quietTimer !== null) {
                clearTimeout(quietTimer);
            }
            clearTimeout(maxTimer);
            for (const recorder of recorders) {
                recorder.onActivity?.delete(resetQuiet);
            }
            resolve();
        };
        const resetQuiet = () => {
            if (settled) {
                return;
            }
            if (quietTimer !== null) {
                clearTimeout(quietTimer);
            }
            quietTimer = setTimeout(finish, quietMs);
        };
        const maxTimer = setTimeout(finish, Math.max(quietMs, maxWaitMs));
        for (const recorder of recorders) {
            recorder.onActivity?.add(resetQuiet);
        }
        resetQuiet();
    });
}

/**
 * Record every WebSocket frame and every HTTP request to a room, for all
 * pages of `context`, from now on. Install it before the pages open: a socket
 * opened earlier is invisible to Playwright.
 */
export function recordCloudRoomTraffic(
    context: BrowserContext
): CloudRoomTraffic {
    const traffic: CloudRoomTraffic = {
        frames: [],
        requests: [],
        sockets: [],
        roomTokenRequests: [],
        binaryFrameCount: 0,
        onActivity: new Set()
    };
    const notifyActivity = () => {
        if (!traffic.onActivity || traffic.onActivity.size === 0) {
            return;
        }
        for (const listener of [...traffic.onActivity]) {
            listener();
        }
    };
    const frameBytes = (payload: string | Buffer) =>
        typeof payload === 'string'
            ? Buffer.byteLength(payload)
            : payload.byteLength;
    const watchPage = (page: Page) => {
        page.on('websocket', (socket) => {
            const url = socket.url();
            traffic.sockets.push({ url, event: 'open' });
            notifyActivity();
            socket.on('close', () => {
                traffic.sockets.push({ url, event: 'close' });
                notifyActivity();
            });
            socket.on('framesent', (frame) => {
                const binary = typeof frame.payload !== 'string';
                if (binary) {
                    traffic.binaryFrameCount += 1;
                }
                traffic.frames.push({
                    url,
                    direction: 'sent',
                    binary,
                    bytes: frameBytes(frame.payload),
                    page
                });
                if (binary) {
                    notifyActivity();
                }
            });
            socket.on('framereceived', (frame) => {
                const binary = typeof frame.payload !== 'string';
                if (binary) {
                    traffic.binaryFrameCount += 1;
                }
                traffic.frames.push({
                    url,
                    direction: 'received',
                    binary,
                    bytes: frameBytes(frame.payload),
                    page
                });
                if (binary) {
                    notifyActivity();
                }
            });
        });
    };
    context.pages().forEach(watchPage);
    context.on('page', watchPage);
    context.on('request', (request) => {
        const reqUrl = request.url();
        if (/\/api\/cloud\/assets\/[^/]+\/room-token(?:\?|$)/.test(reqUrl)) {
            traffic.roomTokenRequests?.push({
                url: reqUrl,
                method: request.method(),
                page: (() => {
                    try {
                        return request.frame().page();
                    } catch {
                        return null;
                    }
                })()
            });
            return;
        }
        if (!/\/room\//.test(reqUrl)) {
            return;
        }
        const record: CloudRoomTraffic['requests'][number] = {
            url: reqUrl,
            method: request.method(),
            body: request.postDataBuffer()?.toString('latin1') ?? '',
            page: (() => {
                try {
                    return request.frame().page();
                } catch {
                    return null;
                }
            })()
        };
        traffic.requests.push(record);
        pendingSizes.set(request, record);
        notifyActivity();
    });
    const pendingSizes = new Map<
        import('@playwright/test').Request,
        CloudRoomTraffic['requests'][number]
    >();
    context.on('requestfinished', (request) => {
        const record = pendingSizes.get(request);
        if (!record) {
            return;
        }
        pendingSizes.delete(request);
        void Promise.all([request.sizes(), request.response()])
            .then(([sizes, response]) => {
                record.requestBytes =
                    sizes.requestBodySize + sizes.requestHeadersSize;
                record.responseBytes =
                    sizes.responseBodySize + sizes.responseHeadersSize;
                record.status = response?.status();
            })
            .catch(() => {});
    });
    context.on('requestfailed', (request) => {
        const record = pendingSizes.get(request);
        if (record) {
            record.status = -1;
            record.failureText = request.failure()?.errorText;
            pendingSizes.delete(request);
        }
    });
    return traffic;
}

/** Where both recorders stand now, to compare against after an edit. */
export function markCloudRoomTraffic(
    ...recorders: CloudRoomTraffic[]
): number[][] {
    return recorders.map((traffic) => [
        traffic.frames.length,
        traffic.requests.length,
        traffic.sockets.length
    ]);
}

/**
 * Since `mark`, the edit to glyph document `documentId` left `sender` as a
 * binary frame on that glyph’s room socket and entered `receiver` the same
 * way, and neither context touched that glyph over HTTP: no `/shards/glyph/…`
 * request and no pack that names it.
 */
export async function expectGlyphEditOverWebSocket(
    label: string,
    documentId: string,
    sender: CloudRoomTraffic,
    receiver: CloudRoomTraffic,
    mark: number[][]
): Promise<void> {
    const glyphId = documentId.replace(/^glyph:/, '');
    const shardPath = `/shards/glyph/${glyphId}`;
    const onGlyphSocket = (url: string) =>
        new URL(url).pathname.endsWith(shardPath);
    const since = (traffic: CloudRoomTraffic, index: number) => ({
        frames: traffic.frames
            .slice(mark[index][0])
            .filter((frame) => frame.binary && onGlyphSocket(frame.url)),
        requests: traffic.requests
            .slice(mark[index][1])
            .filter(
                (request) =>
                    request.url.includes(shardPath) ||
                    request.body.includes(glyphId)
            )
    });
    // The receiver already shows the edit; Playwright may report the frame
    // a moment later.
    await expect
        .poll(
            () =>
                since(sender, 0).frames.filter(
                    (frame) => frame.direction === 'sent'
                ).length,
            {
                timeout: 10000,
                intervals: [10, 25, 50, 100],
                message: `${label}: the sender sends the edit on the glyph’s socket`
            }
        )
        .toBeGreaterThan(0);
    await expect
        .poll(
            () =>
                since(receiver, 1).frames.filter(
                    (frame) => frame.direction === 'received'
                ).length,
            {
                timeout: 10000,
                intervals: [10, 25, 50, 100],
                message: `${label}: the receiver gets the edit on the glyph’s socket`
            }
        )
        .toBeGreaterThan(0);
    const socketEvents = (traffic: CloudRoomTraffic, index: number) =>
        traffic.sockets
            .slice(mark[index][2])
            .filter((entry) => onGlyphSocket(entry.url))
            .map((entry) => entry.event);
    expect(
        {
            sender: socketEvents(sender, 0),
            receiver: socketEvents(receiver, 1)
        },
        `${label}: the glyph’s sockets stay open through the edit`
    ).toEqual({ sender: [], receiver: [] });
    expect(
        [
            ...since(sender, 0).requests.map((request) => ['sender', request]),
            ...since(receiver, 1).requests.map((request) => [
                'receiver',
                request
            ])
        ].map(
            ([side, request]: any) =>
                `${side}: ${request.method} ${new URL(request.url).pathname}`
        ),
        `${label}: no HTTP request for the live glyph`
    ).toEqual([]);
}

/** A room path without asset id and token: `glyph/<name>/live`, `font-core/live`, `pack`. */
function roomRoute(url: string, glyphNameById: Map<string, string>): string {
    const path = new URL(url).pathname;
    const shard = path.match(
        /\/shards\/(glyph\/[^/]+|font-core|font-deps|features|catalog\/\d+|kerning\/\d+)(\/.*)?$/
    );
    if (shard) {
        const [, doc, rest = ''] = shard;
        // Layout 2 rooms are named like their document ids (`kerning:0`).
        const name = doc.startsWith('glyph/')
            ? `glyph/${glyphNameById.get(doc.slice('glyph/'.length)) ?? doc.slice('glyph/'.length)}`
            : doc.replace('/', ':');
        return `${name}${rest}`;
    }
    return path.replace(/^\/room\/[^/]+/, '') || '/';
}

export interface RoomTrafficSummary {
    /** Per window label: "METHOD route" → count. */
    requests: Record<string, Record<string, number>>;
    /** Per window label: every request in order, with afterLogId and status. */
    detail: Record<string, string[]>;
    /** Per window label: "socket route sent|received" → frames. */
    frames: Record<string, Record<string, number>>;
    bytes: Record<
        string,
        { httpUp: number; httpDown: number; wsUp: number; wsDown: number }
    >;
}

/**
 * What each window sent and received since `mark` (from
 * `markCloudRoomTraffic(...recorders)`), with glyph ids shown as names.
 */
export function summarizeRoomTraffic(
    recorders: CloudRoomTraffic[],
    mark: number[][],
    pageLabels: Map<Page, string>,
    glyphNameById: Map<string, string>
): RoomTrafficSummary {
    const summary: RoomTrafficSummary = {
        requests: {},
        detail: {},
        frames: {},
        bytes: {}
    };
    const label = (page: Page | null) =>
        (page && pageLabels.get(page)) || 'other';
    const bytesFor = (name: string) =>
        (summary.bytes[name] ??= {
            httpUp: 0,
            httpDown: 0,
            wsUp: 0,
            wsDown: 0
        });
    recorders.forEach((traffic, index) => {
        for (const request of traffic.requests.slice(mark[index][1])) {
            const name = label(request.page);
            const key = `${request.method} ${roomRoute(request.url, glyphNameById)}`;
            const after = new URL(request.url).searchParams.get('afterLogId');
            const detailStatus =
                request.status === -1 && request.failureText
                    ? `-1 ${request.failureText}`
                    : `${request.status ?? '?'}`;
            (summary.detail[name] ??= []).push(
                `${key}${after !== null ? ` after=${after}` : ''} → ${detailStatus} (${request.method === 'POST' ? `${request.body.length}B up` : `${request.responseBytes ?? '?'}B down`})`
            );
            // Local Wrangler’s ProxyWorker intermittently drops CORS OPTIONS
            // preflights with `Network connection lost`, aborting the browser
            // request before it ever reaches the room (`requestfailed`,
            // status -1). Keep it in `detail` for diagnostics, but only count
            // requests that actually received an HTTP response (or are in
            // flight) toward duplicate-traffic assertions.
            if (request.status === -1) {
                continue;
            }
            const bucket = (summary.requests[name] ??= {});
            bucket[key] = (bucket[key] ?? 0) + 1;
            bytesFor(name).httpUp += request.requestBytes ?? 0;
            bytesFor(name).httpDown += request.responseBytes ?? 0;
        }
        for (const frame of traffic.frames.slice(mark[index][0])) {
            if (!frame.binary) {
                continue;
            }
            const name = label(frame.page);
            const key = `${roomRoute(frame.url, glyphNameById)} ${frame.direction}`;
            const bucket = (summary.frames[name] ??= {});
            bucket[key] = (bucket[key] ?? 0) + 1;
            if (frame.direction === 'sent') {
                bytesFor(name).wsUp += frame.bytes;
            } else {
                bytesFor(name).wsDown += frame.bytes;
            }
        }
    });
    return summary;
}

export interface RoomCounters {
    updatesApplied: number;
    updateCount: number;
    updateMs: number;
    bytesIn: number;
    bytesOut: number;
    peersFannedOut: number;
    syncRequests: number;
    auths: number;
    lastLogId: number;
    lastCheckpointLogId: number;
}

/**
 * Every room of the open font: core, deps, the room layout 2 rooms and one
 * per glyph id given.
 */
export async function fontRoomDocumentIds(
    page: Page,
    glyphIds: Iterable<string>
): Promise<string[]> {
    const layoutIds: string[] = await page.evaluate(
        () => (window as any).patchSyncEngine?.layoutDocumentIds?.() ?? []
    );
    return [
        'font-core',
        'font-deps',
        ...layoutIds,
        ...[...glyphIds].map((id) => `glyph:${id}`)
    ];
}

/** Local stack only (ensure-cloud-collab-stack.mjs). */
const ROOM_STATUS_TOKEN = 'e2e-room-status';
/** Rooms per staging relay call (website `/api/dev/room-status`). */
const ROOM_STATUS_RELAY_BATCH = 40;

export type RoomStatusSession = {
    roomUrl: string;
    assetId: string;
};

/** Each room’s debug status body, keyed by document id. */
async function readRoomStatuses(
    page: Page,
    documentIds: string[],
    cachedSession?: RoomStatusSession | null
): Promise<Record<string, any>> {
    const session =
        cachedSession && cachedSession.roomUrl && cachedSession.assetId
            ? cachedSession
            : await page.evaluate(() => {
                  const s = (window as any).cloudPlugin?._liveSession;
                  return {
                      roomUrl: s?._roomUrl as string,
                      assetId: s?._options?.assetId as string
                  };
              });
    const out: Record<string, any> = {};
    if (process.env.CLOUD_COLLAB_REMOTE === '1') {
        // Staging: the website reads the rooms with the status token, for
        // the operator token. Dispatch batches concurrently with bounded
        // concurrency so fonts with >40 rooms don't pay serial relay RTTs.
        const batches: string[][] = [];
        for (
            let start = 0;
            start < documentIds.length;
            start += ROOM_STATUS_RELAY_BATCH
        ) {
            batches.push(
                documentIds.slice(start, start + ROOM_STATUS_RELAY_BATCH)
            );
        }
        const RELAY_CONCURRENCY = 4;
        for (let i = 0; i < batches.length; i += RELAY_CONCURRENCY) {
            const group = batches.slice(i, i + RELAY_CONCURRENCY);
            const bodies = await Promise.all(
                group.map(async (batch) => {
                    const response = await fetch(
                        `${LOCAL_WEBSITE_ORIGIN}/api/dev/room-status`,
                        {
                            method: 'POST',
                            headers: {
                                ...cloudCollabOperatorHeaders(),
                                'Content-Type': 'application/json'
                            },
                            body: JSON.stringify({
                                assetId: session.assetId,
                                documentIds: batch
                            })
                        }
                    );
                    const body: any = await response.json().catch(() => ({}));
                    if (!response.ok) {
                        throw new Error(
                            `room status relay: ${response.status} ${JSON.stringify(body).slice(0, 200)}`
                        );
                    }
                    return body.rooms as Record<string, any>;
                })
            );
            for (const rooms of bodies) {
                Object.assign(out, rooms);
            }
        }
        return out;
    }
    const base = new URL(session.roomUrl);
    base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:';
    const isLocalhost =
        base.hostname === 'localhost' || base.hostname === '127.0.0.1';
    const LOCAL_STATUS_BATCH = isLocalhost ? 64 : 16;
    for (
        let start = 0;
        start < documentIds.length;
        start += LOCAL_STATUS_BATCH
    ) {
        const batch = documentIds.slice(start, start + LOCAL_STATUS_BATCH);
        const entries = await Promise.all(
            batch.map(async (documentId) => {
                const url = new URL(base.toString());
                // The debug route names the room raw: `<asset>:<shard>`, colons included.
                url.pathname = `/room/${session.assetId}:${documentId}/status`;
                url.search = '';
                const retryDelaysMs = [100, 250];
                let lastError: unknown = null;
                for (
                    let attempt = 0;
                    attempt <= retryDelaysMs.length;
                    attempt++
                ) {
                    try {
                        const response = await fetch(url, {
                            headers: {
                                Authorization: `Bearer ${ROOM_STATUS_TOKEN}`
                            }
                        });
                        const body: any = await response
                            .json()
                            .catch(() => ({}));
                        if (response.ok) {
                            return [documentId, body] as const;
                        }
                        const error = new Error(
                            `room status ${documentId}: ${response.status} ${JSON.stringify(body).slice(0, 200)}`
                        );
                        if (response.status < 500) {
                            throw error;
                        }
                        lastError = error;
                    } catch (err) {
                        if (
                            err instanceof Error &&
                            /^room status .*: 4\d\d\b/.test(err.message)
                        ) {
                            throw err;
                        }
                        lastError = err;
                    }
                    if (attempt < retryDelaysMs.length) {
                        await new Promise((resolve) =>
                            setTimeout(resolve, retryDelaysMs[attempt])
                        );
                    }
                }
                throw lastError;
            })
        );
        for (const [documentId, body] of entries) {
            out[documentId] = body;
        }
    }
    return out;
}

/**
 * Each room’s own counters from its debug status (`/room/<asset>:<shard>/status`),
 * read from Node, so the reads are not part of the browser traffic
 * measured: directly on the local stack, through the website on staging.
 */
export async function readRoomCounters(
    page: Page,
    documentIds: string[],
    cachedSession?: RoomStatusSession | null
): Promise<Record<string, RoomCounters>> {
    const statuses = await readRoomStatuses(page, documentIds, cachedSession);
    const out: Record<string, RoomCounters> = {};
    for (const documentId of documentIds) {
        const body = statuses[documentId];
        const runtime = body?.operationalMetrics?.runtime ?? {};
        out[documentId] = {
            updatesApplied: Number(body?.totalUpdatesApplied ?? 0),
            updateCount: Number(runtime.update?.count ?? 0),
            updateMs: Number(runtime.update?.durationTotalMs ?? 0),
            bytesIn: Number(runtime.update?.bytesInTotal ?? 0),
            bytesOut: Number(runtime.update?.bytesOutTotal ?? 0),
            peersFannedOut: Number(runtime.update?.peersFannedOutTotal ?? 0),
            syncRequests: Number(runtime.syncRequest?.count ?? 0),
            auths: Number(runtime.auth?.count ?? 0),
            lastLogId: Number(body?.lastLogId ?? 0),
            lastCheckpointLogId: Number(body?.lastCheckpointLogId ?? 0)
        };
    }
    return out;
}

/** `after - before` per room, dropping rooms where nothing changed. */
/**
 * What each window still has running from earlier edits: glyph catch-ups
 * (in flight, queued again or waiting to retry) and collaborator cascades
 * (previews not yet stored, composites not yet checked). A cascade preview
 * settles on its own after `REMOTE_CASCADE_PREVIEW_MAX_MS` and writes the
 * glyph, so it lands in whatever is measured next.
 */
export type WindowCollabWorkAndMeta = {
    unsettledWork: string[];
    liveGlyphs: string[];
    glyphNameEntries: Array<[string, string]> | null;
    layoutIds: string[] | null;
};

/**
 * Inspect a single window’s pending catch-ups and collaborator cascades,
 * optionally also returning live glyph names and (on main) glyph-id/layout-id
 * metadata in the same CSP-safe `page.evaluate` round-trip.
 */
export async function readWindowCollabWorkAndMeta(
    page: Page,
    options: { includeLive?: boolean; wantMainMeta?: boolean } = {}
): Promise<WindowCollabWorkAndMeta> {
    const result = await settleLiveAndReadWindowCollabWorkAndMeta(page, {
        ...options,
        settleLiveFirst: false
    });
    return result.meta!;
}

/**
 * Optionally settle live document sockets first (short-circuiting if any remain
 * unsettled), then inspect pending catch-ups, collaborator cascades, live glyph
 * names, and (on main) glyph-id/layout-id metadata in one CSP-safe
 * `page.evaluate` round-trip.
 */
export async function settleLiveAndReadWindowCollabWorkAndMeta(
    page: Page,
    options: {
        includeLive?: boolean;
        wantMainMeta?: boolean;
        settleLiveFirst?: boolean;
        awaitSettledMs?: number;
    } = {}
): Promise<{
    unsettledLive: string[];
    meta: WindowCollabWorkAndMeta | null;
}> {
    return page.evaluate(
        async ({
            includeLive,
            wantMainMeta,
            settleLiveFirst,
            awaitSettledMs
        }) => {
            const w = window as any;
            const plugin = w.cloudPlugin;
            const session = plugin?._liveSession;
            if (settleLiveFirst) {
                let unsettledLive: string[] =
                    (await session?.settleLiveDocuments?.()) ?? [];
                if (unsettledLive.length > 0 && awaitSettledMs > 0) {
                    // FS-49: Wait in-page for live sockets to settle, woken by
                    // `cloudConnectionStatusChanged` with a 15ms fallback interval.
                    unsettledLive = await new Promise<string[]>((resolve) => {
                        let done = false;
                        let inFlight = false;
                        let rerun = false;
                        let latest = unsettledLive;
                        const finish = (items: string[]) => {
                            if (done) return;
                            done = true;
                            window.removeEventListener(
                                'cloudConnectionStatusChanged',
                                trigger
                            );
                            clearInterval(pollTimer);
                            clearTimeout(timeoutTimer);
                            resolve(items);
                        };
                        const runCheck = async () => {
                            if (done) return;
                            if (inFlight) {
                                rerun = true;
                                return;
                            }
                            inFlight = true;
                            try {
                                latest =
                                    (await session?.settleLiveDocuments?.()) ??
                                    [];
                                if (latest.length === 0) {
                                    finish(latest);
                                    return;
                                }
                            } finally {
                                inFlight = false;
                            }
                            if (rerun && !done) {
                                rerun = false;
                                void runCheck();
                            }
                        };
                        const trigger = () => {
                            void runCheck();
                        };
                        window.addEventListener(
                            'cloudConnectionStatusChanged',
                            trigger
                        );
                        const pollTimer = setInterval(trigger, 15);
                        const timeoutTimer = setTimeout(
                            () => finish(latest),
                            Math.max(100, awaitSettledMs)
                        );
                        trigger();
                    });
                }
                if (unsettledLive.length > 0) {
                    return { unsettledLive, meta: null };
                }
            }
            const preview = w.remoteCascadePreview;
            const catchUpWork: string[] = [];
            const catchUpStates: Map<string, any> | undefined =
                plugin?._glyphCatchUpStates;
            if (catchUpStates) {
                for (const [docId, st] of catchUpStates) {
                    if (st?.kind === 'in-flight') {
                        catchUpWork.push(`catch-up ${docId}`);
                        if (st.rerunAfter) {
                            catchUpWork.push(`catch-up again ${docId}`);
                        }
                    } else if (st?.kind === 'rerun-queued') {
                        catchUpWork.push(`catch-up again ${docId}`);
                    } else if (
                        st?.kind === 'pending-retry' &&
                        (st.queuedForRetry || st.attempts > 0)
                    ) {
                        catchUpWork.push(`catch-up retry ${docId}`);
                    }
                }
            }
            const unsettledWork = [
                ...catchUpWork,
                ...(preview?.pendingTargets ?? []).map(
                    (target: { glyphName: string; layerId: string }) =>
                        `preview ${target.glyphName}/${target.layerId}`
                ),
                ...(preview?.pendingChecks ?? []).map(
                    (glyphName: string) => `check ${glyphName}`
                )
            ];
            let liveGlyphs: string[] = [];
            if (includeLive) {
                const bridge = w.changeBridge;
                const liveIds: string[] = session?.liveDocumentIds?.() ?? [];
                liveGlyphs = liveIds
                    .filter((id) => id.startsWith('glyph:'))
                    .map(
                        (id) =>
                            bridge?._glyphNameById?.get(
                                id.slice('glyph:'.length)
                            ) ?? id
                    );
            }
            return {
                unsettledLive: [],
                meta: {
                    unsettledWork,
                    liveGlyphs,
                    glyphNameEntries: wantMainMeta
                        ? ([
                              ...(w.changeBridge?._glyphNameById ?? new Map())
                          ] as Array<[string, string]>)
                        : null,
                    layoutIds: wantMainMeta
                        ? ((w.patchSyncEngine?.layoutDocumentIds?.() ??
                              []) as string[])
                        : null
                }
            };
        },
        {
            includeLive: options.includeLive === true,
            wantMainMeta: options.wantMainMeta === true,
            settleLiveFirst: options.settleLiveFirst !== false,
            awaitSettledMs: options.awaitSettledMs ?? 0
        }
    );
}

export async function unsettledCollabWork(pages: Page[]): Promise<string[]> {
    const perPage = await Promise.all(
        pages.map(async (page, index) => {
            const { unsettledWork } = await readWindowCollabWorkAndMeta(page);
            return unsettledWork.map((item) => `window ${index}: ${item}`);
        })
    );
    return perPage.flat();
}

/** Wait until no window has catch-ups or cascades left from earlier edits. */
export async function waitForSettledCollabWork(
    pages: Page[],
    label: string,
    timeoutMs = 90000
): Promise<void> {
    // FS-48: Event-driven in-page wait across all pages in parallel, woken by
    // fontModelSync / glyphChanged / cloudConnectionStatusChanged with a 15ms
    // fallback interval (mirroring FS-36 waitForCloudLiveIdle).
    const remainingPerPage = await Promise.all(
        pages.map((page, index) =>
            page.evaluate(
                ({ timeout, windowIndex }) => {
                    const w = window as any;
                    const readUnsettled = (): string[] => {
                        const plugin = w.cloudPlugin;
                        const preview = w.remoteCascadePreview;
                        const catchUpWork: string[] = [];
                        const catchUpStates: Map<string, any> | undefined =
                            plugin?._glyphCatchUpStates;
                        if (catchUpStates) {
                            for (const [docId, st] of catchUpStates) {
                                if (st?.kind === 'in-flight') {
                                    catchUpWork.push(`catch-up ${docId}`);
                                    if (st.rerunAfter) {
                                        catchUpWork.push(
                                            `catch-up again ${docId}`
                                        );
                                    }
                                } else if (st?.kind === 'rerun-queued') {
                                    catchUpWork.push(`catch-up again ${docId}`);
                                } else if (
                                    st?.kind === 'pending-retry' &&
                                    (st.queuedForRetry || st.attempts > 0)
                                ) {
                                    catchUpWork.push(`catch-up retry ${docId}`);
                                }
                            }
                        }
                        return [
                            ...catchUpWork,
                            ...(preview?.pendingTargets ?? []).map(
                                (target: {
                                    glyphName: string;
                                    layerId: string;
                                }) =>
                                    `preview ${target.glyphName}/${target.layerId}`
                            ),
                            ...(preview?.pendingChecks ?? []).map(
                                (glyphName: string) => `check ${glyphName}`
                            )
                        ].map((item) => `window ${windowIndex}: ${item}`);
                    };

                    const initial = readUnsettled();
                    if (initial.length === 0) {
                        return initial;
                    }
                    return new Promise<string[]>((resolve) => {
                        let done = false;
                        const events = [
                            'fontModelSync',
                            'glyphChanged',
                            'cloudConnectionStatusChanged'
                        ] as const;
                        const finish = (items: string[]) => {
                            if (done) return;
                            done = true;
                            for (const eventName of events) {
                                window.removeEventListener(eventName, check);
                            }
                            clearInterval(pollTimer);
                            clearTimeout(timeoutTimer);
                            resolve(items);
                        };
                        const check = () => {
                            const items = readUnsettled();
                            if (items.length === 0) {
                                finish(items);
                            }
                        };
                        for (const eventName of events) {
                            window.addEventListener(eventName, check);
                        }
                        const pollTimer = setInterval(check, 15);
                        const timeoutTimer = setTimeout(
                            () => finish(readUnsettled()),
                            Math.max(100, timeout)
                        );
                        check();
                    });
                },
                { timeout: timeoutMs, windowIndex: index }
            )
        )
    );
    expect(
        remainingPerPage.flat(),
        `${label}: earlier catch-ups and cascades settle`
    ).toEqual([]);
}

/**
 * Fingerprint of non-keepalive room traffic across `recorders` (binary frames,
 * HTTP requests, and socket lifecycle events), used to check whether traffic
 * stayed quiet between two points.
 */
export function roomTrafficQuietSignature(
    recorders: CloudRoomTraffic[]
): string {
    return JSON.stringify(
        recorders.map((traffic) => [
            traffic.binaryFrameCount,
            traffic.requests.length,
            traffic.sockets.length
        ])
    );
}

/**
 * Start a traffic measurement once earlier work has settled: the room
 * counters and every recorder are read again until a whole `quietMs` passed
 * with no frame, request or room update. A send from an earlier step that
 * lands while the counters are read (slow on staging, through the website
 * relay) would otherwise count in the rooms but not in the frames.
 */
export async function settledRoomTrafficStart(
    page: Page,
    documentIds: string[],
    recorders: CloudRoomTraffic[],
    {
        quietMs = 2000,
        attempts = 10,
        settlePages = [],
        session = null,
        eventDriven = false,
        scopedDocIds = null,
        initialRooms = null
    }: {
        quietMs?: number;
        attempts?: number;
        settlePages?: Page[];
        session?: RoomStatusSession | null;
        eventDriven?: boolean;
        scopedDocIds?: string[] | null;
        initialRooms?: Record<string, RoomCounters> | null;
    } = {}
): Promise<{ rooms: Record<string, RoomCounters>; mark: number[][] }> {
    if (settlePages.length) {
        await waitForSettledCollabWork(settlePages, 'traffic measurement');
    }
    const updates = (rooms: Record<string, RoomCounters>) =>
        JSON.stringify(
            Object.entries(rooms).map(([id, room]) => [id, room.updatesApplied])
        );
    // Ignore text keepalive ping/pong frames when checking for quiet traffic;
    // summarizeRoomTraffic and expectGlyphEditOverWebSocket only count binary
    // frames, HTTP requests, and socket lifecycle events.
    const quietTraffic = () => roomTrafficQuietSignature(recorders);
    let mark = markCloudRoomTraffic(...recorders);
    let prevTraffic = quietTraffic();
    let rooms =
        initialRooms && scopedDocIds && scopedDocIds.length > 0
            ? {
                  ...initialRooms,
                  ...(await readRoomCounters(page, scopedDocIds, session))
              }
            : await readRoomCounters(page, documentIds, session);
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (eventDriven) {
            await waitForRoomTrafficQuietWindow(
                recorders,
                quietMs,
                Math.max(quietMs * 4, 1500)
            );
        } else {
            await page.waitForTimeout(quietMs);
        }
        const beforeRead = quietTraffic();
        const docsToRead =
            beforeRead === prevTraffic &&
            scopedDocIds &&
            scopedDocIds.length > 0
                ? scopedDocIds
                : documentIds;
        const polledRooms = await readRoomCounters(page, docsToRead, session);
        const nextRooms =
            docsToRead === documentIds
                ? polledRooms
                : { ...rooms, ...polledRooms };
        const nextTraffic = quietTraffic();
        const nextMark = markCloudRoomTraffic(...recorders);
        const quiet =
            beforeRead === prevTraffic &&
            nextTraffic === beforeRead &&
            updates(nextRooms) === updates(rooms) &&
            (!settlePages.length ||
                (await unsettledCollabWork(settlePages)).length === 0);
        mark = nextMark;
        prevTraffic = nextTraffic;
        rooms = nextRooms;
        if (quiet) {
            return { rooms, mark };
        }
    }
    throw new Error(
        `Room traffic did not settle within ${attempts} checks of ${quietMs} ms`
    );
}

export function diffRoomCounters(
    before: Record<string, RoomCounters>,
    after: Record<string, RoomCounters>
): Record<string, Partial<RoomCounters>> {
    const out: Record<string, Partial<RoomCounters>> = {};
    for (const [documentId, next] of Object.entries(after)) {
        const prev = before[documentId];
        const delta: Partial<RoomCounters> = {};
        for (const key of Object.keys(next) as (keyof RoomCounters)[]) {
            const change = next[key] - (prev?.[key] ?? 0);
            if (change) {
                delta[key] = change;
            }
        }
        if (Object.keys(delta).length) {
            out[documentId] = delta;
        }
    }
    return out;
}

/**
 * The minimum an edit may cost, derived from what the rooms actually changed:
 * every changed room took exactly one update, and nothing else moved.
 *
 * - The `uploader` (the main window that talks to the cloud for the sender)
 *   sends one frame per changed font room (font-core, font-deps) and per
 *   changed glyph it holds live, and one HTTP POST per other changed glyph.
 * - Every `downloader` (the other main windows) receives one frame per
 *   changed font room and per changed glyph it holds live, and makes one GET
 *   per other changed glyph, and nothing else.
 * - `quiet` windows (linked windows, which get everything from their main
 *   window) touch no room at all. An edit that changed nothing costs nothing.
 */
export function expectMinimalRoomTraffic(options: {
    label: string;
    traffic: RoomTrafficSummary;
    rooms: Record<string, Partial<RoomCounters>>;
    uploader: string | { name: string; live: string[] };
    downloader?: string;
    downloaders?: { name: string; live: string[] }[];
    quiet: string[];
    /** Glyphs every main window holds live (three-window spec). */
    liveGlyphs?: string[];
    /** Glyph rooms deleted/tombstoned in this step (0 GETs allowed when torn down on catalog:*). */
    deletedGlyphRooms?: Set<string>;
}): void {
    const { label, traffic, rooms, quiet, deletedGlyphRooms } = options;
    const shared = options.liveGlyphs ?? [];
    const uploader =
        typeof options.uploader === 'string'
            ? { name: options.uploader, live: shared }
            : options.uploader;
    const downloaders =
        options.downloaders ??
        (options.downloader
            ? [{ name: options.downloader, live: shared }]
            : []);
    const changed = Object.entries(rooms)
        .filter(([, delta]) => (delta.updatesApplied ?? 0) > 0)
        .map(([room]) => room)
        .sort();
    // Glyph revisions reach peers through font-core's feed (a text
    // frame, not counted here), not as a font-core update.
    expect(
        Object.fromEntries(
            changed.map((room) => [room, rooms[room].updatesApplied])
        ),
        `${label}: each changed room took exactly one update`
    ).toEqual(Object.fromEntries(changed.map((room) => [room, 1])));
    const split = (live: string[]) => {
        const held = new Set(live.map((name) => `glyph/${name}`));
        return {
            overSocket: changed.filter(
                (room) => !room.startsWith('glyph/') || held.has(room)
            ),
            overHttp: changed.filter(
                (room) => room.startsWith('glyph/') && !held.has(room)
            )
        };
    };
    // Each peer gets each room update exactly once.
    const updatesIn = (key: string) => {
        const room = key.replace(/ (sent|received)$/, '');
        return rooms[room]?.updatesApplied ?? 1;
    };
    const count = (keys: string[]) =>
        Object.fromEntries(
            keys.map((key) => [
                key,
                / (sent|received)$/.test(key) ? updatesIn(key) : 1
            ])
        );
    const up = split(uploader.live);
    expect(
        {
            requests: traffic.requests[uploader.name] ?? {},
            frames: traffic.frames[uploader.name] ?? {}
        },
        `${label}: ${uploader.name} sends each change once and fetches nothing`
    ).toEqual({
        requests: count(up.overHttp.map((room) => `POST ${room}/live`)),
        frames: count(up.overSocket.map((room) => `${room} sent`))
    });
    for (const downloader of downloaders) {
        const down = split(downloader.live);
        const actualRequests = traffic.requests[downloader.name] ?? {};
        // An already-resident glyph catches up with 1 `GET <room>/live`; an
        // unloaded/new glyph (e.g. `glyph-add` or sparse eviction) fetches the
        // folded state with 1 `GET <room>/state`. Never both, and strictly 1
        // GET per non-live changed glyph — except a glyph deleted/tombstoned in
        // this step, where PM-153 tears down the shard on `catalog:*` and skips
        // the wasted HTTP fetch (0 GETs).
        const expectedRequests = count(
            down.overHttp
                .filter(
                    (room) =>
                        !(
                            deletedGlyphRooms?.has(room) &&
                            actualRequests[`GET ${room}/live`] === undefined &&
                            actualRequests[`GET ${room}/state`] === undefined
                        )
                )
                .map((room) =>
                    actualRequests[`GET ${room}/state`] === 1 &&
                    actualRequests[`GET ${room}/live`] === undefined
                        ? `GET ${room}/state`
                        : `GET ${room}/live`
                )
        );
        expect(
            {
                requests: actualRequests,
                frames: traffic.frames[downloader.name] ?? {}
            },
            `${label}: ${downloader.name} gets each change once and nothing else`
        ).toEqual({
            requests: expectedRequests,
            frames: count(down.overSocket.map((room) => `${room} received`))
        });
    }
    for (const name of quiet) {
        expect(
            {
                requests: traffic.requests[name] ?? {},
                frames: traffic.frames[name] ?? {}
            },
            `${label}: ${name} touches no room`
        ).toEqual({ requests: {}, frames: {} });
    }
}

export type OpenTrafficMark = {
    requestCounts: number[];
    roomTokenCounts: number[];
};

export function markOpenTraffic(
    ...recorders: CloudRoomTraffic[]
): OpenTrafficMark {
    return {
        requestCounts: recorders.map((r) => r.requests.length),
        roomTokenCounts: recorders.map((r) => r.roomTokenRequests?.length ?? 0)
    };
}

/**
 * Assert that a cloud window opened without hitting silent fallback/bailout
 * paths: no 8s `startup-ready-timeout-waiting`, no unexpected `_scheduleOpenRetry`,
 * and at most one `font-core` `/pack` fetch (unless retries were fault-injected).
 */
export async function assertNoSilentBailouts(
    page: Page,
    options: {
        label: string;
        allowRetry?: boolean;
        recorders?: CloudRoomTraffic[];
        since?: OpenTrafficMark;
    }
): Promise<void> {
    const { label, allowRetry = false, recorders, since } = options;
    const diag = await page.evaluate(() => ({
        timeoutMarks: performance
            .getEntriesByType('mark')
            .filter(
                (m) =>
                    m.name === 'cp:font.lifecycle.startup-ready-timeout-waiting'
            )
            .map((m) => Math.round(m.startTime)),
        openRetryCount: Number(
            (window as any).cloudPlugin?._openRetryCount ?? 0
        )
    }));
    expect(
        diag.timeoutMarks,
        `${label}: must not hit startup-ready-timeout-waiting`
    ).toEqual([]);
    if (!allowRetry) {
        expect(
            diag.openRetryCount,
            `${label}: must not silently trigger _scheduleOpenRetry`
        ).toBe(0);
    }
    if (recorders && recorders.length > 0 && !allowRetry) {
        const fontCorePacks = recorders.flatMap((recorder, idx) =>
            recorder.requests
                .slice(since?.requestCounts[idx] ?? 0)
                .filter((req) => {
                    if (
                        req.page !== page ||
                        req.method !== 'POST' ||
                        req.status === -1 ||
                        !/\/pack(?:\?|$)/.test(req.url)
                    ) {
                        return false;
                    }
                    try {
                        const parsed = JSON.parse(req.body) as {
                            ids?: unknown[];
                        };
                        return (
                            Array.isArray(parsed?.ids) &&
                            parsed.ids.includes('font-core')
                        );
                    } catch {
                        return req.body.includes('font-core');
                    }
                })
        );
        expect(
            fontCorePacks.length,
            `${label}: expected at most 1 font-core /pack fetch on healthy open (saw ${fontCorePacks.map((r) => `${r.status ?? '?'} ${r.body.slice(0, 120)}`).join(' | ')})`
        ).toBeLessThanOrEqual(1);
    }
}

/**
 * Assert DO-cost and HTTP traffic budgets on cloud seed (`Save As -> Cloud`)
 * and cloud open / reload paths.
 */
export function expectOpenAndSeedTrafficBudget(options: {
    label: string;
    mode: 'seed' | 'open';
    page: Page;
    recorders: CloudRoomTraffic[];
    since?: OpenTrafficMark;
    allowRetry?: boolean;
    maxGlyphLiveRequests?: number;
    maxRoomTokenRequests?: number;
}): {
    packRequests: number;
    fontCorePackRequests: number;
    glyphLiveRequests: string[];
    glyphPutStateRequests: string[];
    roomTokenRequests: number;
} {
    const {
        label,
        mode,
        page,
        recorders,
        since,
        allowRetry = false,
        maxGlyphLiveRequests = 0,
        maxRoomTokenRequests = 1
    } = options;
    const pageRequests = recorders.flatMap((recorder, idx) =>
        recorder.requests
            .slice(since?.requestCounts[idx] ?? 0)
            .filter((req) => req.page === page)
    );
    const pageRoomTokens = recorders.flatMap((recorder, idx) =>
        (recorder.roomTokenRequests ?? [])
            .slice(since?.roomTokenCounts[idx] ?? 0)
            .filter((req) => req.page === page && req.method === 'POST')
    );
    const packRequests = pageRequests.filter(
        (req) => req.method === 'POST' && /\/pack(?:\?|$)/.test(req.url)
    );
    const fontCorePackRequests = packRequests.filter((req) => {
        if (req.status === -1) return false;
        try {
            const parsed = JSON.parse(req.body) as { ids?: unknown[] };
            return (
                Array.isArray(parsed?.ids) && parsed.ids.includes('font-core')
            );
        } catch {
            return req.body.includes('font-core');
        }
    });
    const glyphLiveRequests = pageRequests
        .filter(
            (req) =>
                req.method === 'GET' &&
                /glyph(?:%2F|%3A|\/|:)[^/?]+\/live(?:\?|$)/i.test(req.url)
        )
        .map((req) => req.url);
    const glyphPutStateRequests = pageRequests
        .filter(
            (req) =>
                req.method === 'PUT' &&
                /glyph(?:%2F|%3A|\/|:)[^/?]+\/state(?:\?|$)/i.test(req.url)
        )
        .map((req) => req.url);

    // How close each open comes to its limit, and with which glyphs.
    const glyphIdsFetched = glyphLiveRequests.map(
        (url) => /glyph(?:%2F|%3A|\/|:)([^/?]{8})/i.exec(url)?.[1] ?? '?'
    );
    console.log(
        `[traffic] ${label}: ${glyphLiveRequests.length} of ${maxGlyphLiveRequests} glyph GET /live (${glyphIdsFetched.join(' ')})`
    );

    if (mode === 'seed') {
        expect(
            packRequests.length,
            `${label}: cloud seed must use POST /pack batching`
        ).toBeGreaterThanOrEqual(1);
        expect(
            glyphPutStateRequests,
            `${label}: cloud seed must not fall back to per-glyph PUT /state`
        ).toEqual([]);
        expect(
            glyphLiveRequests.length,
            `${label}: cloud seed must not wake per-glyph DOs via GET /live`
        ).toBeLessThanOrEqual(maxGlyphLiveRequests);
    } else {
        expect(
            glyphLiveRequests.length,
            `${label}: cloud open must not wake per-glyph DOs via GET /live (saw ${glyphLiveRequests.slice(0, 5).join(', ')})`
        ).toBeLessThanOrEqual(maxGlyphLiveRequests);
        if (!allowRetry) {
            expect(
                fontCorePackRequests.length,
                `${label}: healthy cloud open must fetch font-core /pack at most once`
            ).toBeLessThanOrEqual(1);
            expect(
                pageRoomTokens.length,
                `${label}: healthy cloud open must request at most ${maxRoomTokenRequests} POST /room-token`
            ).toBeLessThanOrEqual(maxRoomTokenRequests);
        }
    }

    return {
        packRequests: packRequests.length,
        fontCorePackRequests: fontCorePackRequests.length,
        glyphLiveRequests,
        glyphPutStateRequests,
        roomTokenRequests: pageRoomTokens.length
    };
}
