import { expect } from '../fixtures';
import { type Page } from '@playwright/test';
import {
    openLinkedEditorWindow,
    waitForBridgeReady,
    waitForFullStateSync,
    waitForWindowSyncPeers
} from './change-bridge-cross-window';
import { waitForCanvasReady, waitForFontLoaded } from './snapshot-helper';
import { glyphNodeX } from './cloud-collab-e2e';

export async function openReadyLinkedWindow(mainPage: Page): Promise<Page> {
    const linkedPage = await openLinkedEditorWindow(mainPage);
    await waitForCanvasReady(linkedPage);
    await waitForFontLoaded(linkedPage);
    await waitForFullStateSync(linkedPage);
    await waitForBridgeReady(linkedPage);
    await waitForWindowSyncPeers(mainPage, linkedPage);
    return linkedPage;
}

/**
 * Main hears and says nothing from here on, as when it hangs and then dies.
 * One that closes in order takes its linked windows with it.
 */
export async function hangMain(mainPage: Page): Promise<void> {
    await mainPage.evaluate(() => {
        const sync = (window as any).windowSync;
        sync._handleMessage = () => undefined;
        sync._send = () => false;
    });
}

export async function expectNodeX(
    page: Page,
    glyphName: string,
    x: number
): Promise<void> {
    await expect
        .poll(() => glyphNodeX(page, glyphName), { timeout: 30000 })
        .toBe(x);
}

/** Main dies; this linked window becomes the main one, by its own button. */
export async function takeOver(
    mainPage: Page,
    linkedPage: Page
): Promise<void> {
    await mainPage.close();
    const button = linkedPage.locator(
        '#linked-make-main-banner [data-action="make-main"]'
    );
    await button.waitFor({ state: 'visible', timeout: 30000 });
    const reloaded = linkedPage.waitForEvent('load', { timeout: 60000 });
    await button.click();
    await reloaded;
    await waitForCanvasReady(linkedPage);
    await waitForFontLoaded(linkedPage);
    await waitForBridgeReady(linkedPage);
    expect(
        await linkedPage.evaluate(() => {
            const { searchParams } = new URL(location.href);
            return {
                isMain: (window as any).windowRole.isMainWindow(),
                left: ['linked', 'sync', 'handover'].filter((name) =>
                    searchParams.has(name)
                )
            };
        })
    ).toEqual({ isMain: true, left: [] });
}
