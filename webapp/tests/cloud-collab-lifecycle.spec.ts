import { test, expect } from './fixtures';
import { execFileSync } from 'child_process';
import * as path from 'path';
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
import {
    openInviteeOnAsset,
    prepareOwnerCloudFont
} from './helpers/cloud-collab-bootstrap';
import {
    expectNodeX,
    hangMain,
    openReadyLinkedWindow,
    takeOver
} from './helpers/main-takeover';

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
                // late: the first pack is stored and attested by the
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
                    if (phase !== 'late' || packsSeen > 1) {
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

    test('a linked window that becomes main sends the edits main never got', async ({
        browser,
        request
    }) => {
        test.setTimeout(480000);
        const runId = `takeover-${Date.now().toString(36)}`;
        const { emails, ownerContext, ownerPage, assetId } =
            await prepareOwnerCloudFont(
                browser,
                request,
                runId,
                `Fustat-takeover-${runId}`
            );
        try {
            const linked = await openReadyLinkedWindow(ownerPage);
            const second = await openReadyLinkedWindow(ownerPage);
            const inMain = await nudgeGlyphNode(ownerPage, 'a', 5, 'In main');
            await expectNodeX(linked, 'a', inMain.newX);
            await expectNodeX(second, 'a', inMain.newX);
            await waitForCloudLiveIdle(ownerPage, 60000);

            await hangMain(ownerPage);
            const inLinked = await nudgeGlyphNode(linked, 'a', 7, 'In linked');
            await expectNodeX(second, 'a', inLinked.newX);
            const inSecond = await nudgeGlyphNode(second, 'a', 11, 'In second');
            await expectNodeX(linked, 'a', inSecond.newX);
            await expectNodeX(ownerPage, 'a', inMain.newX);

            await takeOver(ownerPage, linked);
            await waitForOpenSessionReady(linked, assetId);
            await expectNodeX(linked, 'a', inSecond.newX);
            await waitForCloudLiveIdle(linked, 60000);

            // The room has them: a window that shares nothing opens the font.
            const { inviteeContext, inviteePage } = await openInviteeOnAsset(
                browser,
                request,
                linked,
                emails,
                assetId
            );
            try {
                await expectNodeX(inviteePage, 'a', inSecond.newX);
            } finally {
                await inviteeContext.close();
            }
        } finally {
            await ownerContext.close();
            await cleanupCloudCollabUsers(request, [
                emails.owner,
                emails.invitee
            ]);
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
        let pySeededAssetId: string | null = null;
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
            await fullTab.addInitScript(() => {
                const samples: Array<{
                    t: number;
                    text: string;
                    val: number;
                    max: number;
                }> = [];
                (window as any).__loadProgressSamples = samples;
                const record = () => {
                    const msg = document.querySelector(
                        '.transfer-progress-message'
                    );
                    const bar = document.querySelector(
                        '.transfer-progress-bar'
                    ) as HTMLProgressElement | null;
                    if (!msg) return;
                    const text = (msg.textContent || '').trim();
                    const val = bar
                        ? Number(bar.getAttribute('aria-valuenow') || 0)
                        : 0;
                    const max = bar
                        ? Number(bar.getAttribute('aria-valuemax') || 0)
                        : 0;
                    const last = samples[samples.length - 1];
                    if (!last || last.text !== text || last.val !== val) {
                        samples.push({ t: performance.now(), text, val, max });
                    }
                };
                const startObserving = () => {
                    if (!document.body) {
                        document.addEventListener(
                            'DOMContentLoaded',
                            startObserving,
                            { once: true }
                        );
                        return;
                    }
                    const mo = new MutationObserver(record);
                    mo.observe(document.body, {
                        childList: true,
                        subtree: true,
                        characterData: true,
                        attributes: true,
                        attributeFilter: [
                            'value',
                            'max',
                            'aria-valuenow',
                            'aria-valuemax'
                        ]
                    });
                    record();
                };
                startObserving();
            });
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
                tMs: number;
                status: number;
                shards: number;
                firstId: string;
            }> = [];
            const fullGlyphLiveRequests: string[] = [];
            const fullOpenStart = Date.now();
            fullTab.on('response', (res) => {
                if (
                    /\/room\/[^/]+\/shards\/glyph\/[^/]+\/live(?:\?|$)/.test(
                        res.url()
                    )
                ) {
                    fullGlyphLiveRequests.push(res.url());
                }
                if (/\/room\/[^/]+\/pack$/.test(res.url())) {
                    let shards = 0;
                    let firstId = '';
                    try {
                        const body = JSON.parse(
                            res.request().postData() || '{}'
                        ) as { ids?: unknown[] };
                        shards = Array.isArray(body.ids) ? body.ids.length : 0;
                        firstId = String(body.ids?.[0] || '');
                    } catch {
                        // ignore
                    }
                    fullPackRequests.push({
                        tMs: Date.now() - fullOpenStart,
                        status: res.status(),
                        shards,
                        firstId
                    });
                }
            });
            await gotoEditorPage(
                fullTab,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${assetId}`
                )
            );
            const fullGotoMs = Date.now() - fullOpenStart;
            await waitForCanvasReady(fullTab);
            const fullCanvasMs = Date.now() - fullOpenStart;
            await waitForFontLoaded(fullTab);
            const fullFontMs = Date.now() - fullOpenStart;
            await waitForOpenSessionReady(fullTab, assetId);
            const fullSessionMs = Date.now() - fullOpenStart;
            await waitForBridgeReady(fullTab);
            const fullBridgeMs = Date.now() - fullOpenStart;
            await waitForCloudLiveIdle(fullTab, 60000);
            const fullOpenWallMs = Date.now() - fullOpenStart;
            const fullOpenPhases = {
                gotoMs: fullGotoMs,
                canvasMs: fullCanvasMs,
                fontMs: fullFontMs,
                sessionMs: fullSessionMs,
                bridgeMs: fullBridgeMs,
                liveIdleMs: fullOpenWallMs
            };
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
            // Lock in cold-start WASM parallelization (no duplicate font-core fetch),
            // combined 5-shard Layout 2 structural /pack (no 2+3 waterfall),
            // and zero per-glyph /live DO wakeups on initial cloud open.
            const structuralPackRequests = fullPackRequests.filter(
                (r) => r.firstId === 'font-core'
            );
            expect(structuralPackRequests).toHaveLength(1);
            expect(structuralPackRequests[0].shards).toBe(5);
            expect(
                fullPackRequests.filter((r) => r.firstId === 'font-features')
            ).toEqual([]);
            expect(fullGlyphLiveRequests).toEqual([]);
            const fullOpenProgressStats = await fullTab.evaluate(() => {
                const samples = ((window as any).__loadProgressSamples ||
                    []) as Array<{
                    t: number;
                    text: string;
                    val: number;
                    max: number;
                }>;
                const uniqueTexts = new Set(samples.map((s) => s.text));
                return {
                    ticks: uniqueTexts.size,
                    firstText: samples[0]?.text || '',
                    lastText: samples[samples.length - 1]?.text || '',
                    texts: [...uniqueTexts]
                };
            });
            expect(fullOpenProgressStats.ticks).toBeGreaterThanOrEqual(2);
            expect(fullOpenProgressStats.firstText).toContain('Loading font…');
            expect(
                fullOpenProgressStats.texts.some(
                    (t) =>
                        t.includes('Opening font…') || t.includes('Connecting…')
                )
            ).toBe(true);
            await fullTab.close();

            // Reopen with “Load outlines later” (?sparse=true) -> 'cloud' mode, Save As refused.
            const sparseTab = await ownerContext.newPage();
            const sparseOpenLogs: string[] = [];
            const sparseGlyphLiveRequests: string[] = [];
            sparseTab.on('response', (res) => {
                if (
                    /\/room\/[^/]+\/shards\/glyph\/[^/]+\/live(?:\?|$)/.test(
                        res.url()
                    )
                ) {
                    sparseGlyphLiveRequests.push(res.url());
                }
            });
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
            const sparseGotoMs = Date.now() - sparseOpenStart;
            await waitForCanvasReady(sparseTab);
            const sparseCanvasMs = Date.now() - sparseOpenStart;
            await waitForFontLoaded(sparseTab);
            const sparseFontMs = Date.now() - sparseOpenStart;
            await waitForOpenSessionReady(sparseTab, assetId);
            const sparseSessionMs = Date.now() - sparseOpenStart;
            await waitForBridgeReady(sparseTab);
            const sparseBridgeMs = Date.now() - sparseOpenStart;
            await waitForCloudLiveIdle(sparseTab, 60000);
            const sparseOpenWallMs = Date.now() - sparseOpenStart;
            const sparseLifecycleMarks = await sparseTab.evaluate(() =>
                performance
                    .getEntriesByType('mark')
                    .filter(
                        (m) =>
                            m.name.includes('font.lifecycle') ||
                            m.name.includes('canvas.')
                    )
                    .map((m) => ({ name: m.name, t: Math.round(m.startTime) }))
            );
            const sparseOpenPhases = {
                gotoMs: sparseGotoMs,
                canvasMs: sparseCanvasMs,
                fontMs: sparseFontMs,
                sessionMs: sparseSessionMs,
                bridgeMs: sparseBridgeMs,
                liveIdleMs: sparseOpenWallMs,
                marks: sparseLifecycleMarks
            };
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
            // Lock in sparse startup compile (never hits the 8s startup-ready-timeout)
            // and zero per-glyph /live DO wakeups on initial sparse open.
            expect(
                sparseLifecycleMarks.some(
                    (m) => m.name === 'cp:font.lifecycle.editingCompileComplete'
                )
            ).toBe(true);
            expect(
                sparseLifecycleMarks.some(
                    (m) => m.name === 'cp:font.lifecycle.canvasInitialReady'
                )
            ).toBe(true);
            expect(
                sparseLifecycleMarks.some(
                    (m) =>
                        m.name ===
                        'cp:font.lifecycle.startup-ready-timeout-waiting'
                )
            ).toBe(false);
            expect(sparseGlyphLiveRequests).toEqual([]);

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

            // Load the same Fustat cloud asset from counterpunch-py and verify correctness
            // when the native `counterpunch._core` extension is built in this environment.
            const pyRepoRoot = path.resolve(__dirname, '../../counterpunch-py');
            const fustatPath = path.resolve(
                __dirname,
                '../examples/Fustat.glyphs'
            );
            const pyEnv = {
                ...process.env,
                PYTHONPATH: path.join(pyRepoRoot, 'python'),
                COUNTERPUNCH_TOKEN: ownerSession.sessionToken,
                COUNTERPUNCH_API_URL: LOCAL_WEBSITE_ORIGIN,
                COUNTERPUNCH_INSECURE_TLS: '1'
            };
            let pyAvailable = false;
            try {
                execFileSync('python3', ['-c', 'import counterpunch._core'], {
                    env: pyEnv,
                    stdio: 'ignore',
                    timeout: 15000
                });
                pyAvailable = true;
            } catch {
                console.log(
                    '[Fustat Cloud Benchmark] counterpunch._core not built in this runner; skipping counterpunch-py sub-checks'
                );
            }
            let pyLoadResult: Record<string, unknown> | null = null;
            let pySeedResult: Record<string, unknown> | null = null;
            let pySeededEditorCheck: Record<string, unknown> | null = null;
            if (pyAvailable) {
                const pyLoadScript = `
import json, time, counterpunch as cp
from counterpunch.cloud import CloudSession
glyph_live_calls = []
_orig_live = CloudSession.fetch_live_tail
def _counted_live(self, shard_id, after_log_id=0):
    if shard_id.startswith("glyph:"):
        glyph_live_calls.append(shard_id)
    return _orig_live(self, shard_id, after_log_id)
CloudSession.fetch_live_tail = _counted_live
t0 = time.perf_counter()
with cp.Font.open_cloud(${JSON.stringify(assetId)}, read_only=True, progress=True) as f:
    open_ms = (time.perf_counter() - t0) * 1000.0
    glyph_count = len(f.glyphs)
    stations = len(f.stations)
    axes = len(f.axes)
    sample = f.glyphs["A"] if "A" in f.glyphs else f.glyphs[0]
    d0 = sample.drawings[0]
    sample_info = {
        "name": sample.name,
        "drawings": len(sample.drawings),
        "width": d0.width,
        "shapes": len(d0.shapes),
    }
    kern_pairs = sum(len(s.kerning) for s in f.stations)
print(json.dumps({
    "openMs": round(open_ms, 1),
    "glyphLiveCalls": len(glyph_live_calls),
    "glyphCount": glyph_count,
    "stations": stations,
    "axes": axes,
    "kernPairs": kern_pairs,
    "sample": sample_info,
}))
`;
                const pyLoadProc = execFileSync(
                    'python3',
                    ['-c', pyLoadScript],
                    {
                        env: pyEnv,
                        encoding: 'utf-8',
                        stdio: ['ignore', 'pipe', 'pipe'],
                        timeout: 120000
                    }
                );
                const pyLoadParsed = JSON.parse(pyLoadProc.trim());
                pyLoadResult = pyLoadParsed;
                expect(pyLoadParsed.glyphCount).toBe(afterSave.glyphCount);
                expect(pyLoadParsed.stations).toBeGreaterThanOrEqual(2);
                expect(pyLoadParsed.axes).toBeGreaterThanOrEqual(1);
                expect(pyLoadParsed.sample.drawings).toBeGreaterThanOrEqual(2);
                expect(pyLoadParsed.sample.shapes).toBeGreaterThan(0);
                expect(pyLoadParsed.glyphLiveCalls).toBe(0);
                expect(pyLoadParsed.openMs).toBeLessThan(5000);

                // Seed Fustat directly from counterpunch-py to a new cloud asset,
                // verify progress reporting, reopen in counterpunch-py AND in the editor.
                const pySeedScript = `
import io, json, time, counterpunch as cp
from counterpunch.cloud import CloudProgressReporter
t_open0 = time.perf_counter()
with cp.Font.open(${JSON.stringify(fustatPath)}, automatics=False) as f:
    local_open_ms = (time.perf_counter() - t_open0) * 1000.0
    local_glyphs = len(f.glyphs)
    local_stations = len(f.stations)
    local_axes = len(f.axes)
    local_kern = sum(len(s.kerning) for s in f.stations)
    sample_local = f.glyphs["A"].drawings[0]
    local_a_width = sample_local.width
    local_a_shapes = len(sample_local.shapes)
    progress_events = []
    t_seed0 = time.perf_counter()
    new_asset_id = f.save_to_cloud(
        "Fustat Py Seed",
        progress=lambda phase, done, total: progress_events.append((phase, done, total)),
    )
    seed_ms = (time.perf_counter() - t_seed0) * 1000.0
t_reopen0 = time.perf_counter()
with cp.Font.open_cloud(new_asset_id, read_only=True, progress=True) as f2:
    reopen_ms = (time.perf_counter() - t_reopen0) * 1000.0
    rt_glyphs = len(f2.glyphs)
    rt_stations = len(f2.stations)
    rt_axes = len(f2.axes)
    rt_kern = sum(len(s.kerning) for s in f2.stations)
    sample_rt = f2.glyphs["A"].drawings[0]
    rt_a_width = sample_rt.width
    rt_a_shapes = len(sample_rt.shapes)
print(json.dumps({
    "assetId": new_asset_id,
    "localOpenMs": round(local_open_ms, 1),
    "seedMs": round(seed_ms, 1),
    "reopenMs": round(reopen_ms, 1),
    "progressTicks": len(progress_events),
    "local": {"glyphs": local_glyphs, "stations": local_stations, "axes": local_axes, "kern": local_kern, "aWidth": local_a_width, "aShapes": local_a_shapes},
    "roundTrip": {"glyphs": rt_glyphs, "stations": rt_stations, "axes": rt_axes, "kern": rt_kern, "aWidth": rt_a_width, "aShapes": rt_a_shapes},
}))
`;
                const pySeedOut = execFileSync(
                    'python3',
                    ['-c', pySeedScript],
                    {
                        env: pyEnv,
                        encoding: 'utf-8',
                        stdio: ['ignore', 'pipe', 'pipe'],
                        timeout: 120000
                    }
                );
                const pySeedParsed = JSON.parse(pySeedOut.trim());
                pySeedResult = pySeedParsed;
                pySeededAssetId = pySeedParsed.assetId;
                expect(pySeededAssetId).toBeTruthy();
                expect(pySeedParsed.progressTicks).toBeGreaterThanOrEqual(4);
                expect(pySeedParsed.roundTrip).toEqual(pySeedParsed.local);
                expect(pySeedParsed.seedMs).toBeLessThan(10000);
                expect(pySeedParsed.reopenMs).toBeLessThan(5000);

                // Open the counterpunch-py-seeded cloud asset in the browser editor and verify correctness.
                const pySeededTab = await ownerContext.newPage();
                await gotoEditorPage(
                    pySeededTab,
                    editorHrefWithTestMode(
                        `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${pySeededAssetId}`
                    )
                );
                await waitForCanvasReady(pySeededTab);
                await waitForFontLoaded(pySeededTab);
                await waitForOpenSessionReady(pySeededTab, pySeededAssetId!);
                await waitForBridgeReady(pySeededTab);
                await waitForCloudLiveIdle(pySeededTab, 60000);
                const pySeededEditorParsed = await pySeededTab.evaluate(() => {
                    const font = (window as any).currentFontModel;
                    const glyphA = font?.glyphs?.find(
                        (g: any) => g?.name === 'A'
                    );
                    const drawings = glyphA?.drawings ?? glyphA?.layers ?? [];
                    return {
                        glyphCount: font?.glyphs?.length ?? 0,
                        stationCount:
                            font?.stations?.length ??
                            font?.masters?.length ??
                            0,
                        axisCount: font?.axes?.length ?? 0,
                        aWidth: drawings?.[0]?.width ?? null,
                        aShapes: drawings?.[0]?.shapes?.length ?? 0
                    };
                });
                pySeededEditorCheck = pySeededEditorParsed;
                await pySeededTab.close();
                expect(pySeededEditorParsed.glyphCount).toBe(
                    pySeedParsed.local.glyphs
                );
                expect(pySeededEditorParsed.stationCount).toBe(
                    pySeedParsed.local.stations
                );
                expect(pySeededEditorParsed.axisCount).toBe(
                    pySeedParsed.local.axes
                );
                expect(pySeededEditorParsed.aWidth).toBe(
                    pySeedParsed.local.aWidth
                );
                expect(pySeededEditorParsed.aShapes).toBe(
                    pySeedParsed.local.aShapes
                );
            }

            console.log(
                '[Fustat Cloud Benchmark]',
                JSON.stringify({
                    glyphs: afterSave.glyphCount,
                    seedWallMs,
                    seedProgressStats,
                    fullOpenWallMs,
                    fullOpenPhases,
                    fullOpenProgressStats,
                    fullPackRequests,
                    sparseOpenWallMs,
                    sparseOpenPhases,
                    sparseResidentGlyphs: sparseReopen.glyphCount,
                    pyLoadResult,
                    pySeedResult,
                    pySeededEditorCheck,
                    logs: pageConsoleLogs.slice(-8)
                })
            );
        } finally {
            page.off('response', trackAssetCreation);
            for (const id of [createdAssetId, pySeededAssetId]) {
                if (!id) continue;
                await page
                    .evaluate(async (assetToDelete) => {
                        await (window as any).cloudPlugin?.deleteAsset?.(
                            assetToDelete
                        );
                    }, id)
                    .catch(() => undefined);
            }
            await ownerContext.close();
            await cleanupCloudCollabUsers(request, [emails.owner]);
        }
    });
});
