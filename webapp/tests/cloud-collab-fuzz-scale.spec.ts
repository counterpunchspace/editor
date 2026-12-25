/**
 * Scale & regime-crossing cloud collaboration fuzz tier.
 *
 * Unlike `cloud-collab-fuzz.spec.ts` (which uses a small ~21-glyph fixture and
 * overrides `adoptRoomLayout`), this tier runs against `Fustat.glyphs` (1,058
 * glyphs) with NO layout monkey-patching so real thresholds are exercised:
 *   - >= 500 glyphs local-sparse open (`local-owner`) + UI `Save As -> Cloud`
 *   - Multi-batch `POST /pack` seeding with 0 per-glyph DO wakeups
 *   - `?sparse=true` cold-start with injected WASM-or-/pack delay + Save As guard
 *   - > 16 distinct glyphs edited across full browser (M), sparse browser (S),
 *     and `counterpunch-py` (`pyPeer`) to trigger natural live-glyph LRU eviction
 *   - Real server-side compaction + fresh browser & `counterpunch-py` parity
 *
 * Run with:
 *   CLOUD_COLLAB_FUZZ=1 CLOUD_COLLAB_E2E=1 npx playwright test \
 *     --project=cloud-collab-fuzz-scale
 * Or via replay:
 *   npm run fuzz:replay -- --scale --seed <n> [--steps 18]
 */
import { test, expect } from './fixtures';
import {
    type BrowserContext,
    type Page,
    type Response
} from '@playwright/test';
import {
    waitForCanvasReady,
    waitForFontLoaded,
    waitForOpenSessionReady
} from './helpers/snapshot-helper';
import {
    installEditingFontCompileTracker,
    waitForBridgeReady,
    waitForEditingCompile
} from './helpers/change-bridge-cross-window';
import {
    LOCAL_EDITOR_ORIGIN,
    LOCAL_ROOM_ORIGIN,
    LOCAL_WEBSITE_ORIGIN,
    attachCloudCollabCookies,
    bootstrapCloudCollabSession,
    cleanupCloudCollabUsers,
    makeCloudCollabEmails
} from './helpers/cloud-collab-session';
import {
    assertNoSilentBailouts,
    assertServiceReachable,
    collectPageErrors,
    editorHrefWithTestMode,
    expectOpenAndSeedTrafficBudget,
    gotoEditorPage,
    markOpenTraffic,
    recordCloudRoomTraffic,
    waitForCloudLiveIdle,
    type CloudRoomTraffic
} from './helpers/cloud-collab-three-window';
import { requestDebugRoomControl } from './helpers/cloud-collab-e2e';
import { CloudCollabPyPeer } from './helpers/cloud-collab-py-peer';
import { makeSeededRandom } from './helpers/seeded-random';

const SEED =
    process.env.FUZZ_SEED === 'random'
        ? Math.floor(Math.random() * 0x7fffffff)
        : Number(process.env.FUZZ_SEED ?? 20261222);
const SCALE_STEPS = Number(
    process.env.FUZZ_SCALE_STEPS ?? process.env.FUZZ_STEPS ?? 20
);

type GlyphSummary = {
    width: number;
    firstNode: [number, number] | null;
};

async function readGlyphSummaries(
    page: Page,
    glyphNames: string[],
    stationId: string
): Promise<Record<string, GlyphSummary | null>> {
    return page.evaluate(
        ({ names, station }) => {
            const font = (window as any).currentFontModel;
            const out: Record<string, GlyphSummary | null> = {};
            for (const name of names) {
                const glyph = font?.findGlyph?.(name);
                const drawing =
                    glyph?.findDrawingById?.(station) ?? glyph?.drawings?.[0];
                if (!drawing) {
                    out[name] = null;
                    continue;
                }
                const paths = drawing.paths ?? [];
                let firstNode: [number, number] | null = null;
                for (const path of paths) {
                    const nodes = path?.nodes;
                    if (Array.isArray(nodes) && nodes.length > 0) {
                        firstNode = [
                            Math.round(Number(nodes[0].x) * 1000) / 1000,
                            Math.round(Number(nodes[0].y) * 1000) / 1000
                        ];
                        break;
                    }
                }
                out[name] = {
                    width: Math.round(Number(drawing.width ?? 0) * 1000) / 1000,
                    firstNode
                };
            }
            return out;
        },
        { names: glyphNames, station: stationId }
    );
}

async function applyBrowserGlyphEdit(
    page: Page,
    glyphName: string,
    stationId: string,
    dw: number,
    dx: number,
    dy: number
): Promise<void> {
    await page.evaluate(
        async ({ name, station, deltaW, deltaX, deltaY }) => {
            const w = window as any;
            const bridge = w.changeBridge;
            let lastHydrated: string[] = [];
            const attemptTrace: Array<{
                attempt: number;
                blockers: number;
                hydrated: number;
                working: number;
                held: number;
            }> = [];
            if (
                w.fontManager?.getSparseResidencyMode?.() === 'cloud' &&
                typeof w.fontManager?.ensureSparseHydration === 'function'
            ) {
                for (let attempt = 0; attempt < 3; attempt++) {
                    const blockers: string[] =
                        w.patchSyncEngine?.listSparseWriteBlockers?.([name]) ??
                        [];
                    if (
                        attempt > 0 &&
                        blockers.length === 0 &&
                        w.currentFontModel?.findGlyph?.(name)
                    ) {
                        break;
                    }
                    lastHydrated = await w.fontManager.ensureSparseHydration({
                        glyphNames: [name, ...blockers],
                        purpose: 'ui'
                    });
                    attemptTrace.push({
                        attempt,
                        blockers: blockers.length,
                        hydrated: lastHydrated.length,
                        working:
                            w.patchSyncEngine?.listSparseWorkingGlyphIds?.()
                                ?.length ?? -1,
                        held:
                            w.patchSyncEngine?.listLiveGlyphDocumentIds?.()
                                ?.length ?? -1
                    });
                }
            }
            const postBlockers: string[] =
                w.patchSyncEngine?.listSparseWriteBlockers?.([name]) ?? [];
            if (postBlockers.length > 0) {
                throw new Error(
                    `scale-fuzz: post-hydrate blockers remain for ${name} (mode=${w.fontManager?.getSparseResidencyMode?.()}, previewOnly=${w.cloudPlugin?._sparsePreviewOnly}, postBlockers=${postBlockers.length}:${postBlockers.slice(0, 8).join(',')}, attempts=${JSON.stringify(attemptTrace)})`
                );
            }
            const font = w.currentFontModel;
            const glyph = font?.findGlyph?.(name);
            const drawing =
                glyph?.findDrawingById?.(station) ?? glyph?.drawings?.[0];
            if (!glyph || !drawing) {
                throw new Error(
                    `scale-fuzz: glyph ${name}/${station} not available (hasGlyph=${!!glyph}, hydrated=${JSON.stringify(lastHydrated)}, glyphsLen=${font?.glyphs?.length ?? -1})`
                );
            }
            bridge.beginTransaction(`Scale fuzz edit ${name}`, null, {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
            try {
                drawing.width = Number(drawing.width ?? 0) + deltaW;
                const paths = drawing.paths ?? [];
                for (const path of paths) {
                    const nodes = path?.nodes;
                    if (Array.isArray(nodes) && nodes.length > 0) {
                        nodes[0].x = Number(nodes[0].x) + deltaX;
                        nodes[0].y = Number(nodes[0].y) + deltaY;
                        break;
                    }
                }
            } finally {
                bridge.endTransaction();
            }
        },
        {
            name: glyphName,
            station: stationId,
            deltaW: dw,
            deltaX: dx,
            deltaY: dy
        }
    );
}

test.describe.configure({ mode: 'serial' });

test.describe('cloud collaboration scale fuzz (Fustat regime thresholds)', () => {
    test(`scale regime fuzz (seed=${SEED}, steps=${SCALE_STEPS})`, async ({
        browser,
        request
    }) => {
        test.setTimeout(Math.max(480000, SCALE_STEPS * 15000 + 240000));
        await Promise.all([
            assertServiceReachable(request, `${LOCAL_EDITOR_ORIGIN}/`),
            assertServiceReachable(
                request,
                `${LOCAL_WEBSITE_ORIGIN}/api/auth/me`
            ),
            assertServiceReachable(request, `${LOCAL_ROOM_ORIGIN}/health`)
        ]);

        const random = makeSeededRandom(SEED);
        const pick = <T>(list: readonly T[]): T =>
            list[Math.floor(random() * list.length)];
        const runId = `scale-${SEED}-${Date.now().toString(36)}`;
        const emails = makeCloudCollabEmails(runId);
        const ownerSession = await bootstrapCloudCollabSession(
            request,
            emails.owner,
            'owner'
        );
        const contexts: BrowserContext[] = [];
        const roomTraffic: CloudRoomTraffic[] = [];
        let pyPeer: CloudCollabPyPeer | null = null;
        let failed = false;
        const log: string[] = [];
        const record = (msg: string) => {
            log.push(msg);
            console.log(`[fuzz-scale] ${msg}`);
        };

        const createOwnerContext = async (): Promise<BrowserContext> => {
            const context = await browser.newContext();
            if (LOCAL_WEBSITE_ORIGIN !== 'https://localhost:8788') {
                await context.addInitScript((origin) => {
                    (window as any).__COUNTERPUNCH_LOCAL_WEBSITE_URL__ = origin;
                }, LOCAL_WEBSITE_ORIGIN);
            }
            roomTraffic.push(recordCloudRoomTraffic(context));
            await attachCloudCollabCookies(context, ownerSession);
            contexts.push(context);
            return context;
        };

        try {
            record(`start seed=${SEED} steps=${SCALE_STEPS}`);
            const ownerContext = await createOwnerContext();
            const mainPage = await ownerContext.newPage();
            const mainErrors = await collectPageErrors(mainPage);

            // 1. Open Fustat.glyphs from memory (local-sparse >= 500 glyphs)
            record('open Fustat.glyphs from memory');
            await gotoEditorPage(
                mainPage,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=${encodeURIComponent('memory:///user/Fustat.glyphs')}`
                )
            );
            await waitForCanvasReady(mainPage);
            await waitForFontLoaded(mainPage);
            await waitForOpenSessionReady(mainPage, 'Fustat.glyphs');
            await waitForBridgeReady(mainPage);

            const beforeSave = await mainPage.evaluate(() => ({
                mode: (window as any).fontManager?.getSparseResidencyMode?.(),
                hasSparse:
                    (window as any).patchSyncEngine?.hasSparseWorkingSet?.() ??
                    null,
                canSaveAs: (window as any).saveButton?.canSaveAs?.() ?? null
            }));
            expect(beforeSave.mode).toBe('local-owner');
            expect(beforeSave.hasSparse).toBe(true);
            expect(beforeSave.canSaveAs).toBe(true);

            // 2. Seed to Cloud via real user-facing Save As dialog (no layout override)
            record('Save As -> Cloud via UI dialog');
            const seedMark = markOpenTraffic(...roomTraffic);
            await mainPage.evaluate(() => {
                void (window as any).saveFontAs?.();
            });
            const dialog = mainPage.locator('.font-window-save-as');
            await expect(dialog).toBeVisible({ timeout: 15000 });
            const cloudBtn = dialog.locator('[data-dest="cloud"]');
            await expect(cloudBtn).toBeEnabled({ timeout: 30000 });
            await cloudBtn.click();
            const assetName = `FustatScale-${runId}`;
            await dialog.locator('[data-name]').fill(assetName);

            let rejectFinalize: (error: Error) => void = () => undefined;
            const finalizeFailed = new Promise<never>((_resolve, reject) => {
                rejectFinalize = reject;
            });
            const onResponse = async (res: Response) => {
                if (
                    /\/api\/cloud\/assets\/[^/]+\/finalize$/.test(res.url()) &&
                    !res.ok()
                ) {
                    const body = await res.text().catch(() => '');
                    rejectFinalize(
                        new Error(`finalize failed: ${res.status()} ${body}`)
                    );
                }
            };
            mainPage.on('response', onResponse);
            const seedStartMs = Date.now();
            try {
                await dialog.locator('[data-go]').click();
                await Promise.race([
                    expect(dialog).toBeHidden({ timeout: 180000 }),
                    finalizeFailed
                ]);
            } finally {
                mainPage.off('response', onResponse);
            }

            const savedPath = await mainPage.evaluate(
                () => (window as any).fontManager?.currentFont?.path ?? null
            );
            expect(savedPath).toBeTruthy();
            expect(
                await mainPage.evaluate(
                    () =>
                        (
                            window as any
                        ).fontManager?.currentFont?.isCloudBacked?.() === true
                )
            ).toBe(true);
            const assetId = String(savedPath).replace(/^cloud:\/\/\/+/, '');
            await waitForOpenSessionReady(mainPage, assetId);
            await waitForBridgeReady(mainPage);
            await installEditingFontCompileTracker(mainPage);
            await waitForEditingCompile(mainPage, { settleMs: 0 });
            await waitForCloudLiveIdle(mainPage, 60000);
            const countUniqueRoomCalls = (
                targetPage: Page,
                mark: ReturnType<typeof markOpenTraffic>
            ) => {
                const normalizeHttpWsUrl = (rawUrl: string): string =>
                    rawUrl
                        .replace(/^wss:/i, 'https:')
                        .replace(/^ws:/i, 'http:')
                        .split('#')[0];
                const recorderIdx = roomTraffic.findIndex((recorder) =>
                    recorder.sockets.some((sock) => sock.page === targetPage)
                );
                const socketStart =
                    recorderIdx >= 0
                        ? (mark.socketCounts[recorderIdx] ?? 0)
                        : 0;
                const openedWsEvents =
                    recorderIdx >= 0
                        ? roomTraffic[recorderIdx].sockets
                              .slice(socketStart)
                              .filter(
                                  (sock) =>
                                      sock.page === targetPage &&
                                      sock.event === 'open'
                              )
                        : [];
                const openedWsUrls = new Set(
                    openedWsEvents.map((sock) => normalizeHttpWsUrl(sock.url))
                );
                // Exclude WebSocket HTTP upgrade requests already counted in
                // `wsCalls` so room call counts reflect unique round-trips.
                const httpCalls = roomTraffic.reduce(
                    (sum, recorder, idx) =>
                        sum +
                        recorder.requests
                            .slice(mark.requestCounts[idx] ?? 0)
                            .filter((req) => {
                                if (req.page !== targetPage) return false;
                                if (/^wss?:/i.test(req.url)) return false;
                                if (
                                    req.method === 'GET' &&
                                    openedWsUrls.has(
                                        normalizeHttpWsUrl(req.url)
                                    )
                                ) {
                                    return false;
                                }
                                return true;
                            }).length,
                    0
                );
                return httpCalls + openedWsEvents.length;
            };
            const fustatSeedMs = Date.now() - seedStartMs;
            const seedRoomCalls = countUniqueRoomCalls(mainPage, seedMark);
            record(
                `fustatSeedMs=${fustatSeedMs}ms seedRoomCalls=${seedRoomCalls}`
            );

            expectOpenAndSeedTrafficBudget({
                label: 'scale: Save As -> Cloud',
                mode: 'seed',
                page: mainPage,
                recorders: roomTraffic,
                since: seedMark
            });

            const afterSave = await mainPage.evaluate(() => ({
                mode: (window as any).fontManager?.getSparseResidencyMode?.(),
                canSaveAs: (window as any).saveButton?.canSaveAs?.() ?? null,
                glyphCount:
                    (window as any).currentFontModel?.glyphs?.length ?? 0,
                roomLayout: (window as any).patchSyncEngine?.roomLayout ?? null
            }));
            expect(afterSave.mode).toBe('full');
            expect(afterSave.canSaveAs).toBe(true);
            expect(afterSave.glyphCount).toBeGreaterThanOrEqual(500);
            record(
                `seeded ${afterSave.glyphCount} glyphs (asset=${assetId}, layout=${JSON.stringify(afterSave.roomLayout)})`
            );

            // Pick 24 outline glyphs (> 16 live glyph LRU cap) from the real font.
            const { stationId, targetGlyphs } = await mainPage.evaluate(() => {
                const font = (window as any).currentFontModel;
                const station = String(font?.stations?.[0]?.id ?? '');
                const candidates: string[] = [];
                for (const g of font?.glyphs ?? []) {
                    const name = String(g?.name ?? '');
                    if (!name || name === '.notdef') continue;
                    const drawing =
                        g?.findDrawingById?.(station) ?? g?.drawings?.[0];
                    const paths = drawing?.paths ?? [];
                    const hasPathWithNodes = paths.some(
                        (p: any) =>
                            Array.isArray(p?.nodes) && p.nodes.length > 0
                    );
                    if (hasPathWithNodes) {
                        candidates.push(name);
                    }
                    if (candidates.length >= 24) break;
                }
                return { stationId: station, targetGlyphs: candidates };
            });
            expect(stationId).toBeTruthy();
            expect(targetGlyphs.length).toBeGreaterThanOrEqual(20);

            // 3. Open sparse window S with seeded cold-start delay & verify guards
            const delayTarget = random() < 0.5 ? 'wasm' : 'pack';
            record(
                `open sparse window S (${delayTarget} +400ms cold-start race)`
            );
            const sparseContext = await createOwnerContext();
            const sparsePage = await sparseContext.newPage();
            const sparseErrors = await collectPageErrors(sparsePage);
            let delayedCount = 0;
            const delayPattern =
                delayTarget === 'wasm' ? '**/*.wasm' : '**/room/**/pack';
            const delayRoute = async (route: any) => {
                try {
                    if (delayedCount === 0) {
                        delayedCount += 1;
                        await new Promise((r) => setTimeout(r, 400));
                    }
                    await route.fallback();
                } catch {
                    /* closed */
                }
            };
            await sparseContext.route(delayPattern, delayRoute);
            const sparseMark = markOpenTraffic(...roomTraffic);
            const sparseOpenStartMs = Date.now();
            try {
                await gotoEditorPage(
                    sparsePage,
                    editorHrefWithTestMode(
                        `${LOCAL_EDITOR_ORIGIN}/?file=${encodeURIComponent(`cloud:///${assetId}`)}&sparse=true`
                    )
                );
                await waitForCanvasReady(sparsePage);
                await waitForFontLoaded(sparsePage);
                await waitForOpenSessionReady(sparsePage, assetId);
                await waitForBridgeReady(sparsePage);
                await waitForCloudLiveIdle(sparsePage, 60000);
            } finally {
                await sparseContext
                    .unroute(delayPattern, delayRoute)
                    .catch(() => {});
            }
            const fustatHydrateSparseMs = Math.max(
                0,
                Date.now() - sparseOpenStartMs - (delayedCount > 0 ? 400 : 0)
            );
            record(
                `fustatHydrateSparseMs=${fustatHydrateSparseMs}ms (delayTarget=${delayTarget})`
            );

            await assertNoSilentBailouts(sparsePage, {
                label: `scale: sparse open (${delayTarget} race)`,
                recorders: roomTraffic,
                since: sparseMark
            });
            expectOpenAndSeedTrafficBudget({
                label: `scale: sparse open (${delayTarget} race)`,
                mode: 'open',
                page: sparsePage,
                recorders: roomTraffic,
                since: sparseMark
            });

            const sparseState = await sparsePage.evaluate(() => ({
                mode: (window as any).fontManager?.getSparseResidencyMode?.(),
                canSaveAs: (window as any).saveButton?.canSaveAs?.() ?? null,
                glyphCount:
                    (window as any).currentFontModel?.glyphs?.length ?? 0
            }));
            expect(sparseState.mode).toBe('cloud');
            expect(sparseState.canSaveAs).toBe(false);
            expect(sparseState.glyphCount).toBeLessThan(afterSave.glyphCount);

            await sparsePage.evaluate(() => {
                void (window as any).saveFontAs?.();
            });
            await expect(
                sparsePage.locator('.font-window-notice', {
                    hasText: 'Load outlines later'
                })
            ).toBeVisible({ timeout: 10000 });
            await expect(
                sparsePage.locator('.font-window-save-as')
            ).toHaveCount(0);

            // 4. Start counterpunch-py peer on the 1,058-glyph room
            record('start counterpunch-py peer');
            pyPeer = await CloudCollabPyPeer.start({
                request,
                ownerSession,
                roomId: assetId,
                glyphNames: targetGlyphs,
                newPrefix: 'scale.'
            });

            // 5. Run SCALE_STEPS seeded edits across > 16 distinct glyphs
            const touchedGlyphs = new Set<string>();
            for (let step = 0; step < SCALE_STEPS; step++) {
                // Ensure we touch at least 20 distinct glyphs across the run
                // to exercise natural >16 live-glyph LRU eviction.
                const glyph =
                    step < targetGlyphs.length
                        ? targetGlyphs[step]
                        : pick(targetGlyphs);
                touchedGlyphs.add(glyph);
                const roll = random();
                const dx = pick([3, -3, 5, -5]);
                const dy = pick([2, -2, 4, -4]);
                const dw = pick([4, -4, 6, -6]);

                if (roll < 0.25) {
                    record(
                        `step ${step}: counterpunch-py outline_node ${glyph}/${stationId} (${dx}, ${dy})`
                    );
                    const res = await pyPeer.applyBidirectionalEdit(
                        'outline_node',
                        { glyph, drawing: stationId, dx, dy }
                    );
                    expect(res.push.pushed_shards.length).toBeGreaterThan(0);
                } else if (roll < 0.65) {
                    record(
                        `step ${step}: sparse window S edit ${glyph}/${stationId} (dw=${dw}, dx=${dx}, dy=${dy})`
                    );
                    await applyBrowserGlyphEdit(
                        sparsePage,
                        glyph,
                        stationId,
                        dw,
                        dx,
                        dy
                    );
                } else {
                    record(
                        `step ${step}: full window M edit ${glyph}/${stationId} (dw=${dw}, dx=${dx}, dy=${dy})`
                    );
                    await applyBrowserGlyphEdit(
                        mainPage,
                        glyph,
                        stationId,
                        dw,
                        dx,
                        dy
                    );
                }
            }

            await Promise.all([
                waitForCloudLiveIdle(mainPage, 60000),
                waitForCloudLiveIdle(sparsePage, 60000)
            ]);
            const touchedList = [...touchedGlyphs];
            record(
                `converged after ${SCALE_STEPS} steps across ${touchedList.length} distinct glyphs`
            );

            // Hydrate all touched glyphs on sparse window S, then poll until M
            // and S agree on every touched glyph (and none are null).
            await sparsePage.evaluate(async (names) => {
                const w = window as any;
                if (
                    typeof w.fontManager?.ensureSparseHydration === 'function'
                ) {
                    await w.fontManager.ensureSparseHydration({
                        glyphNames: names,
                        purpose: 'ui'
                    });
                }
            }, touchedList);
            let expectedFromM: Record<string, GlyphSummary | null> = {};
            await expect
                .poll(
                    async () => {
                        const [mSnap, sSnap] = await Promise.all([
                            readGlyphSummaries(
                                mainPage,
                                touchedList,
                                stationId
                            ),
                            readGlyphSummaries(
                                sparsePage,
                                touchedList,
                                stationId
                            )
                        ]);
                        expectedFromM = mSnap;
                        const missingInS = touchedList.filter(
                            (name) => sSnap[name] === null
                        );
                        if (missingInS.length > 0) {
                            await sparsePage.evaluate(async (names) => {
                                await (
                                    window as any
                                ).fontManager?.ensureSparseHydration?.({
                                    glyphNames: names,
                                    purpose: 'ui'
                                });
                            }, missingInS);
                        }
                        const diffs: Record<
                            string,
                            {
                                m: GlyphSummary | null;
                                s: GlyphSummary | null;
                            }
                        > = {};
                        for (const name of touchedList) {
                            if (
                                mSnap[name] === null ||
                                sSnap[name] === null ||
                                JSON.stringify(mSnap[name]) !==
                                    JSON.stringify(sSnap[name])
                            ) {
                                diffs[name] = {
                                    m: mSnap[name],
                                    s: sSnap[name]
                                };
                            }
                        }
                        return diffs;
                    },
                    {
                        timeout: 60000,
                        message:
                            'scale: full window M and sparse window S converged on all touched glyphs',
                        intervals: [100, 250, 500]
                    }
                )
                .toEqual({});

            // 6. Real server-side compaction on font-core
            record('server-side compaction on font-core');
            const compactResp = await requestDebugRoomControl(
                mainPage,
                assetId,
                { action: 'debug-compact' }
            );
            expect(compactResp.status).toBe(200);

            // 7. Fresh full browser open + fresh counterpunch-py open parity & DO budget
            record('fresh full browser + counterpunch-py parity check');
            const freshContext = await createOwnerContext();
            const freshPage = await freshContext.newPage();
            const freshErrors = await collectPageErrors(freshPage);
            const freshWasmLogs: string[] = [];
            freshPage.on('console', (msg) => {
                const text = msg.text();
                if (
                    text.includes('[WASM]') ||
                    text.includes('[CloudOpenPhases]') ||
                    text.includes('fontc-worker')
                ) {
                    freshWasmLogs.push(text);
                }
            });
            const freshTraffic = roomTraffic[roomTraffic.length - 1];
            const freshMark = markOpenTraffic(...roomTraffic);
            const freshSocketStart = freshTraffic?.sockets.length ?? 0;
            const fullHydrateStartMs = Date.now();
            await gotoEditorPage(
                freshPage,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=${encodeURIComponent(`cloud:///${assetId}`)}`
                )
            );
            const afterGotoMs = Date.now();
            await waitForCanvasReady(freshPage);
            const afterCanvasMs = Date.now();
            await waitForFontLoaded(freshPage);
            const afterFontMs = Date.now();
            await waitForOpenSessionReady(freshPage, assetId);
            const afterSessionMs = Date.now();
            await waitForBridgeReady(freshPage);
            const afterBridgeMs = Date.now();
            await waitForCloudLiveIdle(freshPage, 60000);
            const afterLiveIdleMs = Date.now();
            const openRoomCalls = countUniqueRoomCalls(freshPage, freshMark);
            const fustatHydrateFullMs = afterLiveIdleMs - fullHydrateStartMs;
            const fustatHydrateFullPhases = {
                gotoMs: afterGotoMs - fullHydrateStartMs,
                canvasMs: afterCanvasMs - afterGotoMs,
                fontMs: afterFontMs - afterCanvasMs,
                sessionMs: afterSessionMs - afterFontMs,
                bridgeMs: afterBridgeMs - afterSessionMs,
                liveIdleMs: afterLiveIdleMs - afterBridgeMs
            };
            record(
                `fustatHydrateFullMs=${fustatHydrateFullMs}ms fustatHydrateFullPhases=${JSON.stringify(fustatHydrateFullPhases)}`
            );
            if (freshWasmLogs.length > 0) {
                record(
                    `fustatHydrateFullWasmLogs=${JSON.stringify(freshWasmLogs)}`
                );
            }

            await assertNoSilentBailouts(freshPage, {
                label: 'scale: fresh full open after compaction',
                recorders: roomTraffic,
                since: freshMark
            });
            expectOpenAndSeedTrafficBudget({
                label: 'scale: fresh full open after compaction',
                mode: 'open',
                page: freshPage,
                recorders: roomTraffic,
                since: freshMark,
                // Only glyphs with uncompacted live tails (<= touchedList.length)
                // may catch up via /live; never O(N_total_glyphs = 1,058).
                maxGlyphLiveRequests: touchedList.length
            });

            await expect
                .poll(
                    () => readGlyphSummaries(freshPage, touchedList, stationId),
                    {
                        timeout: 60000,
                        message:
                            'scale: fresh full window F matches M on all touched glyphs',
                        intervals: [50, 100, 250]
                    }
                )
                .toEqual(expectedFromM);

            // Fresh counterpunch-py open: verify 0 per-glyph /live DO wakeups + glyph parity
            const pyPull = await pyPeer.freshVerifyRaw({
                glyphNames: touchedList,
                newPrefix: 'scale.'
            });
            expect(
                pyPull.traffic?.getGlyphLiveRequests ?? 0,
                'scale: fresh counterpunch-py open_cloud must not wake per-glyph DOs'
            ).toBe(0);
            for (const gName of touchedList) {
                const pyLayers = pyPull.snapshot.glyphs[gName] as
                    Record<string, { width?: number }> | null | undefined;
                const pyDrawing = pyLayers?.[stationId];
                expect(
                    pyDrawing,
                    `scale: fresh counterpunch-py missing ${gName}/${stationId}`
                ).toBeTruthy();
                expect(
                    Math.round(Number(pyDrawing?.width ?? 0) * 1000) / 1000,
                    `scale: fresh counterpunch-py width mismatch on ${gName}`
                ).toBe(expectedFromM[gName]?.width);
            }

            expect(mainErrors).toEqual([]);
            expect(sparseErrors).toEqual([]);
            expect(freshErrors).toEqual([]);
            console.log(
                `[fuzz-scale-timings] ${JSON.stringify({
                    seed: SEED,
                    steps: SCALE_STEPS,
                    glyphCount: afterSave.glyphCount,
                    delayTarget,
                    fustatSeedMs,
                    fustatHydrateFullMs,
                    fustatHydrateSparseMs,
                    seedRoomCalls,
                    openRoomCalls
                })}`
            );
            record(`done seed=${SEED}`);
        } catch (err) {
            failed = true;
            console.log(`[fuzz-scale] FAILED seed=${SEED}\n${log.join('\n')}`);
            throw err;
        } finally {
            if (pyPeer) {
                await pyPeer.close().catch(() => {});
                pyPeer = null;
            }
            await Promise.all(
                contexts.map((context) => context.close().catch(() => {}))
            );
            try {
                await cleanupCloudCollabUsers(request, [emails.owner]);
            } catch (cleanupError) {
                console.log(`[fuzz-scale] cleanup failed: ${cleanupError}`);
                if (!failed) throw cleanupError;
            }
        }
    });
});
