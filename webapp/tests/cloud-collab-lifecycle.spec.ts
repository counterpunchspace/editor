import { test, expect } from './fixtures';
import { type Page, type Response } from '@playwright/test';
import {
    waitForCanvasReady,
    waitForFontLoaded,
    waitForOpenSessionReady,
    openMemoryFont
} from './helpers/snapshot-helper';
import {
    waitForBridgeReady,
    installJsonCanonicalizer,
    installFontModelSyncTracker,
    installEditingFontCompileTracker,
    installCrossWindowTrackersOnContext,
    setupEditTextMode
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
    glyphNodeX,
    gotoEditorPage,
    nudgeGlyphNode,
    saveCurrentFontToCloud,
    waitForCloudLiveIdle
} from './helpers/cloud-collab-e2e';

test.describe.configure({ mode: 'serial' });

async function currentFontPath(page: Page): Promise<string | null> {
    return page.evaluate(
        () => (window as any).fontManager?.currentFont?.path ?? null
    );
}

async function fetchAssetStatus(page: Page, assetId: string): Promise<number> {
    return page.evaluate(async (id) => {
        const base = String(
            (window as any).authManager?.websiteURL || ''
        ).replace(/\/$/, '');
        const response = await fetch(
            `${base}/api/cloud/assets/${encodeURIComponent(id)}`,
            { credentials: 'include' }
        );
        return response.status;
    }, assetId);
}

async function listVisibleAssetIds(page: Page): Promise<string[]> {
    return page.evaluate(async () => {
        const base = String(
            (window as any).authManager?.websiteURL || ''
        ).replace(/\/$/, '');
        const response = await fetch(`${base}/api/cloud/assets`, {
            credentials: 'include'
        });
        if (!response.ok) {
            return [];
        }
        const body = (await response.json()) as { assets?: { id: string }[] };
        return (body.assets || []).map((asset) => asset.id);
    });
}

async function waitForCreatedAssetId(
    page: Page,
    timeoutMs = 20000
): Promise<string> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('Timed out waiting for asset-create response'));
        }, timeoutMs);
        const onResponse = async (response: Response) => {
            if (
                response.request().method() !== 'POST' ||
                !/\/api\/cloud\/assets\/?$/.test(
                    new URL(response.url()).pathname
                ) ||
                response.status() !== 201
            ) {
                return;
            }
            try {
                const body = await response.json();
                if (body.asset?.id) {
                    clearTimeout(timer);
                    page.off('response', onResponse);
                    resolve(body.asset.id);
                }
            } catch {
                /* keep waiting for a JSON create response */
            }
        };
        page.on('response', onResponse);
    });
}

function startCloudSaveAs(
    page: Page,
    name: string
): Promise<{ assetId?: string; error?: string; name?: string }> {
    return page.evaluate(async (assetName) => {
        const plugin = (window as any).cloudPlugin;
        try {
            const assetId = await plugin.saveAs(assetName);
            return { assetId };
        } catch (error) {
            return {
                error: error instanceof Error ? error.message : String(error),
                name: error instanceof Error ? error.name : undefined
            };
        }
    }, name);
}

async function waitForTransferDialog(page: Page): Promise<void> {
    await page
        .locator('.transfer-progress-overlay [data-action="cancel"]')
        .waitFor({ state: 'visible', timeout: 180000 });
}

async function cancelTransfer(page: Page): Promise<void> {
    await waitForTransferDialog(page);
    await page
        .locator('.transfer-progress-overlay [data-action="cancel"]')
        .click({ timeout: 30000 });
}

test.describe('Cloud collab seed/load cancel and two-tab', () => {
    test('seed cancel early, mid, and late leaves no visible asset', async ({
        browser,
        request
    }) => {
        test.setTimeout(480000);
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

        const runId = `cancel-${Date.now().toString(36)}`;
        const emails = makeCloudCollabEmails(runId);
        const ownerSession = await bootstrapCloudCollabSession(
            request,
            emails.owner,
            'owner'
        );
        const ownerContext = await browser.newContext();
        await attachCloudCollabCookies(ownerContext, ownerSession);
        const page = await ownerContext.newPage();
        const errors = await collectPageErrors(page);
        try {
            await page.goto(CLOUD_TEST_FONT_URL);
            await waitForCanvasReady(page);
            await openMemoryFont(page, CLOUD_TEST_FONT);
            await waitForOpenSessionReady(page, CLOUD_TEST_FONT);
            await waitForBridgeReady(page);
            await installJsonCanonicalizer(page);

            for (const phase of ['early', 'mid', 'late'] as const) {
                // Cancel at a fixed point instead of racing the progress bar.
                // A small font uploads in a moment, so every phase holds packs.
                // early: cancel right after the asset is created.
                // mid: every shard pack is held before it reaches the room.
                // late: the first three packs are stored and attested by the
                // room; the rest are held until after the cancel.
                const packPattern = /\/room\/[^/]+\/pack(?:\?|$)/;
                let release: () => void = () => undefined;
                const released = new Promise<void>((resolve) => {
                    release = resolve;
                });
                let packsSeen = 0;
                await page.route(packPattern, async (route) => {
                    if (route.request().method() !== 'POST') {
                        await route.continue();
                        return;
                    }
                    packsSeen += 1;
                    if (phase !== 'late' || packsSeen > 3) {
                        await released;
                    }
                    await route.continue().catch(() => undefined);
                });
                const created = waitForCreatedAssetId(page);
                const savePromise = startCloudSaveAs(
                    page,
                    `Fustat-${phase}-${runId}`
                );
                const assetId = await created;
                if (phase === 'mid') {
                    await expect.poll(() => packsSeen).toBeGreaterThan(0);
                }
                if (phase === 'late') {
                    await page.waitForFunction(
                        () => {
                            const bar = document.querySelector(
                                '.transfer-progress-bar'
                            ) as HTMLProgressElement | null;
                            return !!bar && Number(bar.value) > 0;
                        },
                        undefined,
                        { timeout: 180000 }
                    );
                }
                await cancelTransfer(page);
                release();
                const result = await savePromise;
                await page.unroute(packPattern);
                expect(result.assetId).toBeFalsy();
                expect(
                    `${result.name || ''} ${result.error || ''}`.toLowerCase()
                ).toMatch(/cancel/);
                expect(await fetchAssetStatus(page, assetId)).toBe(404);
                expect(await listVisibleAssetIds(page)).not.toContain(assetId);
                expect(await currentFontPath(page)).toMatch(
                    /FustatMini\.glyphs$/
                );
                await expect(
                    page.locator('.transfer-progress-overlay')
                ).toHaveCount(0);
            }
            expect(errors).toEqual([]);
        } finally {
            await ownerContext.close();
            await cleanupCloudCollabUsers(request, [emails.owner]);
        }
    });

    test('load cancel keeps the previous font; two owner tabs converge', async ({
        browser,
        request
    }) => {
        test.setTimeout(480000);
        const runId = `twotab-${Date.now().toString(36)}`;
        const emails = makeCloudCollabEmails(runId);
        const ownerSession = await bootstrapCloudCollabSession(
            request,
            emails.owner,
            'owner'
        );
        const ownerContext = await browser.newContext();
        await attachCloudCollabCookies(ownerContext, ownerSession);
        await installCrossWindowTrackersOnContext(ownerContext);
        const page = await ownerContext.newPage();
        try {
            await page.goto(CLOUD_TEST_FONT_URL);
            await waitForCanvasReady(page);
            await openMemoryFont(page, CLOUD_TEST_FONT);
            await waitForOpenSessionReady(page, CLOUD_TEST_FONT);
            await waitForBridgeReady(page);
            const assetId = await saveCurrentFontToCloud(
                page,
                `Fustat-twotab-${runId}`
            );
            await waitForCloudLiveIdle(page, 60000);

            await page.evaluate(async () => {
                await (window as any).fontManager?.handleNewFont?.();
            });
            await waitForFontLoaded(page);
            expect(await currentFontPath(page)).not.toContain(assetId);

            // A small font loads in a moment; hold its room requests so the
            // cancel lands while the load is still running.
            const roomRequests = /\/room\/[^/]+\//;
            let releaseLoad: () => void = () => undefined;
            const loadReleased = new Promise<void>((resolve) => {
                releaseLoad = resolve;
            });
            await page.route(roomRequests, async (route) => {
                await loadReleased;
                await route.continue().catch(() => undefined);
            });
            const openPromise = page.evaluate(async (id) => {
                try {
                    await (window as any).cloudPlugin.openAsset(id);
                    return { ok: true };
                } catch (error) {
                    return {
                        error:
                            error instanceof Error
                                ? error.message
                                : String(error),
                        name: error instanceof Error ? error.name : undefined
                    };
                }
            }, assetId);
            await cancelTransfer(page);
            releaseLoad();
            const openResult = await openPromise;
            await page.unroute(roomRequests);
            expect(openResult.ok).toBeFalsy();
            expect(
                `${openResult.name || ''} ${openResult.error || ''}`.toLowerCase()
            ).toMatch(/cancel/);
            expect(await currentFontPath(page)).not.toContain(assetId);

            await gotoEditorPage(
                page,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${assetId}`
                )
            );
            await waitForCanvasReady(page);
            await waitForFontLoaded(page);
            await waitForOpenSessionReady(page, assetId);
            await waitForBridgeReady(page);
            await waitForCloudLiveIdle(page, 60000);

            const tab2 = await ownerContext.newPage();
            await gotoEditorPage(
                tab2,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${assetId}`
                )
            );
            await waitForCanvasReady(tab2);
            await waitForFontLoaded(tab2);
            await waitForOpenSessionReady(tab2, assetId);
            await waitForBridgeReady(tab2);
            await installJsonCanonicalizer(page);
            await installJsonCanonicalizer(tab2);
            await installFontModelSyncTracker(page);
            await installEditingFontCompileTracker(page);
            await setupEditTextMode(page, 'a');
            await setupEditTextMode(tab2, 'a');
            await waitForCloudLiveIdle(page, 60000);
            await waitForCloudLiveIdle(tab2, 60000);

            const first = await nudgeGlyphNode(page, 'a', 11, 'Tab one edit');
            await expect
                .poll(async () => glyphNodeX(tab2, 'a'), { timeout: 60000 })
                .toBe(first.newX);
            const second = await nudgeGlyphNode(tab2, 'a', 7, 'Tab two edit');
            expect(first.newX).toBe(first.oldX + 11);
            expect(second.newX).toBe(second.oldX + 7);
            await expect
                .poll(async () => glyphNodeX(page, 'a'), { timeout: 60000 })
                .toBe(second.newX);
            await tab2.close();
        } finally {
            await ownerContext.close();
            await cleanupCloudCollabUsers(request, [emails.owner]);
        }
    });

    test('local sparse sample font (Fustat) saves to cloud via Save As and reopens full and sparse', async ({
        browser,
        request
    }) => {
        test.setTimeout(300000);
        const runId = `fustat-sparse-save-${Date.now().toString(36)}`;
        const emails = makeCloudCollabEmails(runId);
        const ownerSession = await bootstrapCloudCollabSession(
            request,
            emails.owner,
            'owner'
        );
        const ownerContext = await browser.newContext();
        await attachCloudCollabCookies(ownerContext, ownerSession);
        await installCrossWindowTrackersOnContext(ownerContext);
        const page = await ownerContext.newPage();
        let createdAssetId: string | null = null;
        const pageConsoleLogs: string[] = [];
        page.on('console', (msg) => {
            const text = msg.text();
            if (
                text.includes('saveAs phases') ||
                text.includes('prepareToSeed phases') ||
                text.includes('seed start') ||
                text.includes('seed done')
            ) {
                pageConsoleLogs.push(text);
            }
        });
        const trackAssetCreation = async (res: Response) => {
            if (
                res.request().method() === 'POST' &&
                /\/api\/cloud\/assets\/?$/.test(res.url()) &&
                res.ok()
            ) {
                try {
                    const body = (await res.json()) as {
                        asset?: { id?: string };
                        id?: string;
                    };
                    const id = body?.asset?.id || body?.id || null;
                    if (id) createdAssetId = id;
                } catch {
                    // ignore
                }
            }
        };
        page.on('response', trackAssetCreation);
        try {
            await gotoEditorPage(
                page,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=${encodeURIComponent('memory:///user/Fustat.glyphs')}`
                )
            );
            await waitForCanvasReady(page);
            await waitForFontLoaded(page);
            await waitForOpenSessionReady(page, 'Fustat.glyphs');
            await waitForBridgeReady(page);

            // Fustat (>= 500 glyphs) opens locally sparse, never cloud-sparse.
            const beforeSave = await page.evaluate(() => ({
                mode: (window as any).fontManager?.getSparseResidencyMode?.(),
                hasSparse:
                    (window as any).patchSyncEngine?.hasSparseWorkingSet?.() ??
                    null,
                canSaveAs: (window as any).saveButton?.canSaveAs?.() ?? null
            }));
            expect(beforeSave.mode).toBe('local-owner');
            expect(beforeSave.hasSparse).toBe(true);
            expect(beforeSave.canSaveAs).toBe(true);

            // Observe progress bar updates during seeding.
            await page.evaluate(() => {
                const samples: Array<{
                    t: number;
                    val: number;
                    max: number;
                    text: string;
                }> = [];
                (window as any).__seedProgressSamples = samples;
                const obs = new MutationObserver(() => {
                    const bar = document.querySelector(
                        '.transfer-progress-bar'
                    ) as HTMLProgressElement | null;
                    const msg = document.querySelector(
                        '.transfer-progress-message'
                    );
                    if (bar) {
                        samples.push({
                            t: performance.now(),
                            val: Number(bar.getAttribute('aria-valuenow') || 0),
                            max: Number(bar.getAttribute('aria-valuemax') || 0),
                            text: msg?.textContent || ''
                        });
                    }
                });
                obs.observe(document.body, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    characterData: true
                });
                (window as any).__seedProgressObserver = obs;
            });

            // Open Save As through the real UI path and save to Cloud.
            await page.evaluate(() => {
                void (window as any).saveFontAs?.();
            });
            const dialog = page.locator('.font-window-save-as');
            await expect(dialog).toBeVisible({ timeout: 15000 });
            const cloudBtn = dialog.locator('[data-dest="cloud"]');
            await expect(cloudBtn).toBeEnabled({ timeout: 30000 });
            await cloudBtn.click();
            const assetName = `Fustat-${runId}`;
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
                        new Error(
                            `finalize request failed: ${res.status()} ${body}`
                        )
                    );
                }
            };
            page.on('response', onResponse);
            const seedWallStart = Date.now();
            try {
                await dialog.locator('[data-go]').click();
                await Promise.race([
                    expect(dialog).toBeHidden({ timeout: 180000 }),
                    finalizeFailed
                ]);
            } finally {
                page.off('response', onResponse);
            }
            const savedPath = await currentFontPath(page);
            expect(savedPath).toBeTruthy();
            const isCloudBacked = await page.evaluate(
                () =>
                    (
                        window as any
                    ).fontManager?.currentFont?.isCloudBacked?.() === true
            );
            expect(isCloudBacked).toBe(true);
            const assetId = String(savedPath).replace(/^cloud:\/\/\/+/, '');
            createdAssetId = assetId;
            await waitForCloudLiveIdle(page, 60000);
            const seedWallMs = Date.now() - seedWallStart;
            const seedProgressStats = await page.evaluate(() => {
                (window as any).__seedProgressObserver?.disconnect();
                const samples = ((window as any).__seedProgressSamples ||
                    []) as Array<{
                    t: number;
                    val: number;
                    max: number;
                    text: string;
                }>;
                const uniqueVals = new Set(
                    samples.map((s) => `${s.val}/${s.max}`)
                );
                let maxGapMs = 0;
                for (let i = 1; i < samples.length; i += 1) {
                    maxGapMs = Math.max(
                        maxGapMs,
                        samples[i].t - samples[i - 1].t
                    );
                }
                return {
                    ticks: uniqueVals.size,
                    maxGapMs: Math.round(maxGapMs),
                    firstText: samples[0]?.text || '',
                    lastText: samples[samples.length - 1]?.text || ''
                };
            });

            // After hydrating + saving to Cloud, the session must be in 'full' mode.
            const afterSave = await page.evaluate(() => ({
                mode: (window as any).fontManager?.getSparseResidencyMode?.(),
                hasSparse:
                    (window as any).patchSyncEngine?.hasSparseWorkingSet?.() ??
                    null,
                canSaveAs: (window as any).saveButton?.canSaveAs?.() ?? null,
                glyphCount:
                    (window as any).currentFontModel?.glyphs?.length ?? 0
            }));
            expect(afterSave.mode).toBe('full');
            expect(afterSave.hasSparse).toBe(false);
            expect(afterSave.canSaveAs).toBe(true);
            expect(afterSave.glyphCount).toBeGreaterThanOrEqual(500);

            // Reopen normally in a fresh tab -> 'full' mode, Save As allowed.
            const fullTab = await ownerContext.newPage();
            const fullOpenLogs: string[] = [];
            fullTab.on('console', (msg) => {
                const text = msg.text();
                if (
                    text.includes('[CloudOpenPhases]') ||
                    text.includes('[ApplyDocSetPhases]') ||
                    text.includes('[AdoptResidentPhases]')
                )
                    fullOpenLogs.push(text);
            });
            const fullPackRequests: Array<{
                status: number;
                shards: number;
            }> = [];
            fullTab.on('response', (res) => {
                if (/\/room\/[^/]+\/pack$/.test(res.url())) {
                    let shards = 0;
                    try {
                        const body = JSON.parse(
                            res.request().postData() || '{}'
                        ) as { ids?: unknown[] };
                        shards = Array.isArray(body.ids) ? body.ids.length : 0;
                    } catch {
                        // ignore
                    }
                    fullPackRequests.push({
                        status: res.status(),
                        shards
                    });
                }
            });
            const fullOpenStart = Date.now();
            await gotoEditorPage(
                fullTab,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${assetId}`
                )
            );
            await waitForCanvasReady(fullTab);
            await waitForFontLoaded(fullTab);
            await waitForOpenSessionReady(fullTab, assetId);
            await waitForBridgeReady(fullTab);
            await waitForCloudLiveIdle(fullTab, 60000);
            const fullOpenWallMs = Date.now() - fullOpenStart;
            const fullReopen = await fullTab.evaluate(() => ({
                mode: (window as any).fontManager?.getSparseResidencyMode?.(),
                hasSparse:
                    (window as any).patchSyncEngine?.hasSparseWorkingSet?.() ??
                    null,
                canSaveAs: (window as any).saveButton?.canSaveAs?.() ?? null,
                glyphCount:
                    (window as any).currentFontModel?.glyphs?.length ?? 0
            }));
            expect(fullReopen.mode).toBe('full');
            expect(fullReopen.hasSparse).toBe(false);
            expect(fullReopen.canSaveAs).toBe(true);
            await fullTab.close();

            // Reopen with “Load outlines later” (?sparse=true) -> 'cloud' mode, Save As refused.
            const sparseTab = await ownerContext.newPage();
            const sparseOpenLogs: string[] = [];
            sparseTab.on('console', (msg) => {
                const text = msg.text();
                if (text.includes('[CloudOpenPhases]'))
                    sparseOpenLogs.push(text);
            });
            const sparseOpenStart = Date.now();
            await gotoEditorPage(
                sparseTab,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${assetId}&sparse=true`
                )
            );
            await waitForCanvasReady(sparseTab);
            await waitForFontLoaded(sparseTab);
            await waitForOpenSessionReady(sparseTab, assetId);
            await waitForBridgeReady(sparseTab);
            await waitForCloudLiveIdle(sparseTab, 60000);
            const sparseOpenWallMs = Date.now() - sparseOpenStart;
            const sparseReopen = await sparseTab.evaluate(() => ({
                mode: (window as any).fontManager?.getSparseResidencyMode?.(),
                hasSparse:
                    (window as any).patchSyncEngine?.hasSparseWorkingSet?.() ??
                    null,
                canSaveAs: (window as any).saveButton?.canSaveAs?.() ?? null,
                glyphCount:
                    (window as any).currentFontModel?.glyphs?.length ?? 0
            }));
            expect(sparseReopen.mode).toBe('cloud');
            expect(sparseReopen.hasSparse).toBe(true);
            expect(sparseReopen.canSaveAs).toBe(false);
            expect(sparseReopen.glyphCount).toBeLessThan(afterSave.glyphCount);

            // Triggering Save As on a cloud-sparse font shows the “Load outlines later” notice
            // and never opens the Save As dialog.
            await sparseTab.evaluate(() => {
                void (window as any).saveFontAs?.();
            });
            await expect(
                sparseTab.locator('.font-window-notice', {
                    hasText: 'Load outlines later'
                })
            ).toBeVisible({ timeout: 10000 });
            await expect(sparseTab.locator('.font-window-save-as')).toHaveCount(
                0
            );
            await sparseTab.close();

            console.log(
                '[Fustat Cloud Benchmark]',
                JSON.stringify({
                    glyphs: afterSave.glyphCount,
                    seedWallMs,
                    seedProgressStats,
                    fullOpenWallMs,
                    fullOpenLogs,
                    fullPackRequests,
                    sparseOpenWallMs,
                    sparseOpenLogs,
                    sparseResidentGlyphs: sparseReopen.glyphCount,
                    logs: pageConsoleLogs.slice(-8)
                })
            );
        } finally {
            page.off('response', trackAssetCreation);
            if (createdAssetId) {
                await page
                    .evaluate(async (id) => {
                        await (window as any).cloudPlugin?.deleteAsset?.(id);
                    }, createdAssetId)
                    .catch(() => undefined);
            }
            await ownerContext.close();
            await cleanupCloudCollabUsers(request, [emails.owner]);
        }
    });
});
