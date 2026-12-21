import { expect, test, type Page } from '@playwright/test';
import {
    attachCloudCollabCookies,
    bootstrapCloudCollabSession,
    cleanupCloudCollabUsers,
    cloudCollabOperatorHeaders,
    makeCloudCollabEmails
} from './helpers/cloud-collab-session';
import { WELCOME_VERSION } from '../js/welcome-screen';

test.describe.configure({ mode: 'serial' });

const website = () =>
    process.env.CLOUD_COLLAB_WEBSITE_URL ||
    'https://staging.counterpunch.space';
const editor = () =>
    process.env.CLOUD_E2E_EDITOR_URL ||
    'https://staging.editor.counterpunch.space';

const FIXTURE_PACKAGES = [
    'fontdestination-example-plugin',
    'counterpunch-harakat',
    'dataexfiltration-example-plugin'
];

async function prepareEditorPluginStorage(page: Page) {
    // A welcome screen the user has not dismissed holds back the folder
    // dialog that linkStartupFolders handles, so dismiss the current one.
    await page.addInitScript((welcomeVersion) => {
        localStorage.setItem('welcomeDismissedVersion', welcomeVersion);
        localStorage.setItem('tourSkipped', 'true');
        const storage = window as unknown as {
            showDirectoryPicker: () => Promise<FileSystemDirectoryHandle>;
        };
        storage.showDirectoryPicker = async () => {
            const root = await navigator.storage.getDirectory();
            const handle = root as FileSystemDirectoryHandle & {
                queryPermission?: (options?: unknown) => Promise<string>;
                requestPermission?: (options?: unknown) => Promise<string>;
            };
            const allow = async () => 'granted';
            handle.queryPermission = allow;
            handle.requestPermission = allow;
            return root;
        };
    }, String(WELCOME_VERSION));
}

async function linkStartupFolders(page: Page, waitForDialog: boolean) {
    // The overlay fades with opacity and keeps its box, so Playwright still
    // treats it as visible. The hidden class is what drops pointer events.
    await expect(page.locator('#loading-overlay')).toHaveClass(/hidden/, {
        timeout: 180000
    });
    const dialog = page.locator('.folder-permissions-overlay');
    const visible = waitForDialog
        ? await dialog
              .waitFor({ state: 'visible', timeout: 20000 })
              .then(() => true)
              .catch(() => false)
        : await dialog.isVisible();
    if (!visible) {
        return;
    }
    await dialog.locator('[data-folder-kind="settings"]').click();
    // The dialog links only the Settings Folder and closes automatically once
    // permission is granted.
    await expect(dialog).toBeHidden({ timeout: 20000 });
}

async function openPluginManager(page: Page, waitForFolderDialog = false) {
    await linkStartupFolders(page, waitForFolderDialog);
    const welcome = page.getByRole('button', { name: 'Got it' });
    if (await welcome.isVisible()) {
        await welcome.click();
    }
    const menuItem = page.locator('[data-label^="Plugin Manager"]');
    if (!(await menuItem.isVisible())) {
        await page.locator('#toolbar-tools-menu-btn').click({ timeout: 20000 });
    }
    await menuItem.click({ timeout: 20000 });
    const search = page.locator('.plugin-manager-search');
    const connect = page.getByRole('button', { name: 'Connect Folder' });
    await expect(search.or(connect)).toBeVisible({ timeout: 20000 });
    if (await connect.isVisible()) {
        await connect.click();
        await expect(search).toBeVisible({ timeout: 20000 });
    }
}

function pluginRow(page: Page, name: string) {
    return page.locator('.plugin-manager-row').filter({ hasText: name });
}

async function expectReleasePackage(page: Page, packageName: string) {
    await expect
        .poll(
            async () => {
                const value = await page.locator('#pluginPackage').inputValue();
                if (value) return value;
                const status = (
                    await page.locator('#pluginReleaseStatus').innerText()
                ).trim();
                if (
                    status &&
                    !status.startsWith('Checking the latest release')
                ) {
                    throw new Error(status);
                }
                return '';
            },
            { timeout: 90000 }
        )
        .toBe(packageName);
}

async function searchPlugins(page: Page, query: string) {
    const search = page.locator('.plugin-manager-search');
    await search.fill(query, { timeout: 20000 });
    await search.dispatchEvent('input');
}

// The security review reads the editor map, specs and host code before the
// plugin, so a release can take well over ten minutes to settle.
const RELEASE_CHECK_MS = 15 * 60 * 1000;

const cleanupEmails: { current: string[] } = { current: [] };

test.afterEach(async ({ request }, testInfo) => {
    testInfo.setTimeout(testInfo.timeout + 60000);
    if (process.env.PLUGIN_E2E_KEEP === '1' || !cleanupEmails.current.length) {
        return;
    }
    const emails = cleanupEmails.current;
    cleanupEmails.current = [];
    // Cleanup deletes security_review_runs before the plugin rows.
    await cleanupCloudCollabUsers(request, emails, FIXTURE_PACKAGES);
});

async function pluginOverview(request: any, sessionToken: string) {
    // The staging edge drops a connection now and then; the read is idempotent.
    for (let attempt = 1; ; attempt += 1) {
        try {
            const response = await request.get(
                `${website()}/api/creator/plugins`,
                { headers: { cookie: `session=${sessionToken}` } }
            );
            if (response.status() < 500 || attempt === 3) {
                expect(response.ok()).toBeTruthy();
                return response.json();
            }
        } catch (error) {
            if (attempt === 3) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
}

// A check that failed on our side (the reviewer returned nothing, or ran out
// of time) says nothing about the plugin. Creators press "Check again" for
// these, so the test does the same, once per version.
const OUR_SIDE_STATUSES = ['check_failed', 'security_timed_out'];

type Recheck = { done: boolean; failedRun: number | null };

async function recheckOurSideFailure(
    request: any,
    sessionToken: string,
    packageName: string,
    latest: any,
    recheck: Recheck
): Promise<boolean> {
    if (
        !OUR_SIDE_STATUSES.includes(latest?.status) ||
        latest?.retryable === false
    ) {
        return false;
    }
    const run = Number(latest.checksStartedAt) || 0;
    // The rerun has not replaced the failed result yet.
    if (recheck.done && run === recheck.failedRun) return true;
    if (recheck.done) {
        throw new Error(
            `${packageName} failed on our side twice: ${JSON.stringify(latest.report)}`
        );
    }
    console.log(
        `${packageName} ${latest.status} on our side, checking again: ${JSON.stringify(latest.report).slice(0, 400)}`
    );
    const response = await request.post(
        `${website()}/api/creator/plugins/${packageName}/versions/${encodeURIComponent(latest.version)}/checks`,
        {
            headers: {
                cookie: `session=${sessionToken}`,
                origin: website()
            },
            // JSON, as the creator page sends it: the website refuses
            // cookie-authenticated mutations of any other type.
            data: {},
            failOnStatusCode: false
        }
    );
    expect(response.ok(), await response.text()).toBeTruthy();
    recheck.done = true;
    recheck.failedRun = run;
    return true;
}

// An imported release starts no paid check. Its creator presses "Run
// checks", so the test does the same.
async function startRegisteredChecks(
    request: any,
    sessionToken: string,
    packageName: string,
    latest: any
): Promise<boolean> {
    if (latest?.status !== 'registered') return false;
    const response = await request.post(
        `${website()}/api/creator/plugins/${packageName}/versions/${encodeURIComponent(latest.version)}/checks`,
        {
            headers: {
                cookie: `session=${sessionToken}`,
                origin: website()
            },
            // JSON, as the creator page sends it: the website refuses
            // cookie-authenticated mutations of any other type.
            data: {},
            failOnStatusCode: false
        }
    );
    expect(response.ok(), await response.text()).toBeTruthy();
    return true;
}

// A release held for a person never becomes ready on its own.
function throwIfHeldForReview(packageName: string, latest: any) {
    const report = latest?.checks?.security?.report;
    if (report?.decision === 'review') {
        throw new Error(
            `${packageName} was held for a person to review: ${JSON.stringify(report)}`
        );
    }
}

async function waitForReady(
    request: any,
    sessionToken: string,
    packageName: string
) {
    let started = Date.now();
    let latest: any = null;
    let plugin: any = null;
    let checked = started;
    const recheck: Recheck = { done: false, failedRun: null };
    while (Date.now() - started < RELEASE_CHECK_MS) {
        const body = await pluginOverview(request, sessionToken);
        plugin = (body.plugins || []).find(
            (item: any) => item.package === packageName
        );
        latest = plugin?.versions?.[0] || null;
        if (latest?.status === 'ready') return latest;
        throwIfHeldForReview(packageName, latest);
        if (
            await startRegisteredChecks(
                request,
                sessionToken,
                packageName,
                latest
            )
        ) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            continue;
        }
        const wasDone = recheck.done;
        if (
            await recheckOurSideFailure(
                request,
                sessionToken,
                packageName,
                latest,
                recheck
            )
        ) {
            if (!wasDone) started = Date.now();
            await new Promise((resolve) => setTimeout(resolve, 2000));
            continue;
        }
        // Registration can store the plugin yet fail to queue its import;
        // creators then press "Check for a new release".
        if (!latest && Date.now() - checked > 45000) {
            checked = Date.now();
            await request.post(
                `${website()}/api/creator/plugins/${packageName}/check`,
                {
                    headers: {
                        cookie: `session=${sessionToken}`,
                        origin: website()
                    }
                }
            );
        }
        if (
            latest?.status === 'static_failed' ||
            latest?.status === 'preflight_failed' ||
            latest?.status === 'security_failed'
        ) {
            throw new Error(
                `${packageName} preflight failed: ${JSON.stringify(latest.report)}`
            );
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error(
        `${packageName} did not become ready: ${JSON.stringify(latest)} ${plugin?.last_import_error || ''}`
    );
}

async function waitForSecurityFailed(
    request: any,
    sessionToken: string,
    packageName: string
) {
    let started = Date.now();
    let latest: any = null;
    const recheck: Recheck = { done: false, failedRun: null };
    while (Date.now() - started < RELEASE_CHECK_MS) {
        const body = await pluginOverview(request, sessionToken);
        const plugin = (body.plugins || []).find(
            (item: any) => item.package === packageName
        );
        latest = plugin?.versions?.[0] || null;
        if (
            await startRegisteredChecks(
                request,
                sessionToken,
                packageName,
                latest
            )
        ) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            continue;
        }
        const wasDone = recheck.done;
        if (
            await recheckOurSideFailure(
                request,
                sessionToken,
                packageName,
                latest,
                recheck
            )
        ) {
            if (!wasDone) started = Date.now();
            await new Promise((resolve) => setTimeout(resolve, 2000));
            continue;
        }
        const report = latest?.checks?.security?.report;
        const decision = report?.decision;
        if (latest?.status === 'security_failed' || decision === 'block') {
            // The fixture's description falsely claims it makes no network
            // requests. The description check must catch that on its own,
            // not only the exfiltration finding.
            if (!(Number(report?.scores?.misleading) >= 0.7)) {
                throw new Error(
                    `${packageName} was blocked, but its false description was not flagged: ${JSON.stringify(report)}`
                );
            }
            if (!report?.descriptionCheck?.reviewerDescription?.summary) {
                throw new Error(
                    `${packageName} has no reviewer description: ${JSON.stringify(report)}`
                );
            }
            return latest;
        }
        if (
            decision === 'review' ||
            decision === 'pass' ||
            decision === 'timed_out' ||
            latest?.status === 'ready' ||
            latest?.status === 'published' ||
            latest?.status === 'security_timed_out' ||
            latest?.status === 'preflight_failed' ||
            latest?.status === 'static_failed'
        ) {
            throw new Error(
                `${packageName} did not fail the security review: ${JSON.stringify(latest?.checks?.security?.report || latest)}`
            );
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error(
        `${packageName} security review did not finish: ${JSON.stringify(latest)}`
    );
}

test('register, buy, and install the free and commercial plugins', async ({
    browser,
    request
}) => {
    // Room for one rerun of a check that failed on our side.
    test.setTimeout(25 * 60 * 1000);
    const resume =
        process.env.PLUGIN_E2E_KEEP === '1' &&
        Boolean(process.env.PLUGIN_E2E_RUN_ID);
    const emails = makeCloudCollabEmails(
        process.env.PLUGIN_E2E_RUN_ID || `plugin${Date.now()}`
    );
    cleanupEmails.current = Object.values(emails);
    if (!resume) {
        await cleanupCloudCollabUsers(
            request,
            cleanupEmails.current,
            FIXTURE_PACKAGES
        );
    }
    const creator = await bootstrapCloudCollabSession(
        request,
        emails.owner,
        'owner'
    );
    const buyer = await bootstrapCloudCollabSession(
        request,
        emails.invitee,
        'invitee'
    );
    if (resume) {
        const body = await pluginOverview(request, creator.sessionToken);
        const owned = new Set(
            (body.plugins || []).map((item: any) => item.package)
        );
        const missing = FIXTURE_PACKAGES.filter((name) => !owned.has(name));
        if (missing.length) {
            await cleanupCloudCollabUsers(request, [], missing);
        }
    }
    const headers = {
        ...cloudCollabOperatorHeaders(),
        Origin: editor()
    };
    {
        // The two counterpunchspace repos share one GitHub App installation.
        // Linking either of them stores every fixture on that installation.
        for (const repository of [
            'counterpunchspace/fontdestination-example-plugin',
            'counterpunchspace/dataexfiltration-example-plugin',
            'yanone/counterpunch-harakat-plugin'
        ]) {
            const linked = await request.post(
                `${website()}/api/dev/plugin-test/installation`,
                {
                    data: { email: emails.owner, repository },
                    headers,
                    failOnStatusCode: false
                }
            );
            if (!linked.ok()) {
                test.skip(
                    true,
                    `Staging fixture is not ready for ${repository}: ${await linked.text()}`
                );
            }
        }

        const creatorContext = await browser.newContext();
        await attachCloudCollabCookies(creatorContext, creator);
        const account = await creatorContext.newPage();
        await account.goto(`${website()}/account#plugins`);
        await expect(
            account.getByRole('tab', { name: 'Plugins' })
        ).toHaveAttribute('aria-selected', 'true');
        await expect(account.locator('#accountPanel')).toBeHidden();
        await expect(
            account
                .locator('.plugin-repo-row')
                .filter({ hasText: 'fontdestination-example-plugin' })
        ).toBeVisible();
        await expect(
            account
                .locator('.plugin-repo-row')
                .filter({ hasText: 'counterpunch-harakat-plugin' })
        ).toBeVisible();
        await expect(
            account
                .locator('.plugin-repo-row')
                .filter({ hasText: 'dataexfiltration-example-plugin' })
        ).toBeVisible();

        const creatorPlugin = async (packageName: string) => {
            const body = await pluginOverview(request, creator.sessionToken);
            const plugin = (body.plugins || []).find(
                (item: any) => item.package === packageName
            );
            const version = plugin?.versions?.[0];
            return {
                body,
                plugin,
                settled:
                    plugin?.status === 'live' ||
                    version?.status === 'ready' ||
                    version?.status === 'published'
            };
        };

        const registerPlugin = async (
            repository: string,
            packageName: string,
            commercial: boolean
        ) => {
            // The tab handlers bind after load, so pick the tab by hash, not by click.
            await account.goto(`${website()}/account#plugins`);
            await account.reload();
            await account
                .locator('#pluginRepo')
                .selectOption({ label: repository });
            await expectReleasePackage(account, packageName);
            if (commercial) {
                await account.locator('#pluginKind').selectOption('commercial');
                await account.locator('#pluginPricing').selectOption('ppp');
                await account.locator('#pluginPrice').fill('5.00');
                await account.locator('#pluginFloor').fill('1.00');
                await expect(
                    account.locator('#pluginPricePreview')
                ).toContainText('Lowest:');
                await expect(
                    account.locator('#pluginPricePreview')
                ).toContainText('Highest:');
                await expect(account.locator('#pluginIds')).toHaveValue(
                    /de\.yanone\.harakat/
                );
            }
            await expect(account.locator('#pluginName')).not.toBeEditable();
            await expect(
                account.locator('#pluginDescription')
            ).not.toBeEditable();
            await expect(
                account.getByRole('button', { name: 'Register plugin' })
            ).toBeEnabled();
            await account.locator('#pluginTerms').check();
            await account
                .getByRole('button', { name: 'Register plugin' })
                .click();
            // The staging edge sometimes answers 502 after the plugin row is written.
            await expect
                .poll(
                    async () =>
                        Boolean((await creatorPlugin(packageName)).plugin),
                    { timeout: 60000 }
                )
                .toBe(true);
            await account.reload();
            await expect(
                account.locator('.plugin-card').filter({ hasText: packageName })
            ).toBeVisible({ timeout: 30000 });
        };

        const publishPlugin = async (packageName: string) => {
            // The tab handlers bind after load, so pick the tab by hash, not by click.
            await account.goto(`${website()}/account#plugins`);
            await account.reload();
            await account
                .locator('.plugin-card')
                .filter({ hasText: packageName })
                .getByRole('button', { name: 'Publish' })
                .click({ timeout: 20000 });
            await expect
                .poll(
                    async () =>
                        (await creatorPlugin(packageName)).plugin?.status,
                    { timeout: 30000 }
                )
                .toBe('live');
        };

        // Both preflights run while payouts are set up and the buyer's editor
        // loads, instead of one after another.
        let free = await creatorPlugin('fontdestination-example-plugin');
        if (!free.plugin) {
            await registerPlugin(
                'counterpunchspace/fontdestination-example-plugin',
                'fontdestination-example-plugin',
                false
            );
        }

        const overview = await pluginOverview(request, creator.sessionToken);
        const payoutReady = Boolean(
            overview.payout?.payouts_enabled &&
            overview.payout?.transfers_active
        );
        if (!payoutReady) {
            if (!overview.payout) {
                await account.locator('#payoutsTab').click();
                await expect(account.locator('.message.warning')).toContainText(
                    'cannot be changed'
                );
                await account.locator('#payoutCountry').selectOption('DE');
                await account
                    .getByRole('button', { name: 'Set up payouts' })
                    .click();
                await expect(
                    account.locator('stripe-connect-account-onboarding')
                ).toBeVisible({
                    timeout: 60000
                });
            }
            const payout = await request.post(
                `${website()}/api/dev/plugin-test/creator-account`,
                {
                    data: { email: emails.owner },
                    headers,
                    failOnStatusCode: false
                }
            );
            expect(payout.ok(), await payout.text()).toBeTruthy();
            await expect
                .poll(
                    async () => {
                        const body = await pluginOverview(
                            request,
                            creator.sessionToken
                        );
                        return Boolean(
                            body.payout?.payouts_enabled &&
                            body.payout?.transfers_active
                        );
                    },
                    { timeout: 120000 }
                )
                .toBeTruthy();
        }

        let harakat = await creatorPlugin('counterpunch-harakat');
        if (!harakat.plugin) {
            await registerPlugin(
                'yanone/counterpunch-harakat-plugin',
                'counterpunch-harakat',
                true
            );
        }
        let exfiltration = await creatorPlugin(
            'dataexfiltration-example-plugin'
        );
        if (!exfiltration.plugin) {
            await registerPlugin(
                'counterpunchspace/dataexfiltration-example-plugin',
                'dataexfiltration-example-plugin',
                false
            );
        }

        const editorContext = await browser.newContext();
        await attachCloudCollabCookies(editorContext, buyer);
        const editorPage = await editorContext.newPage();
        await prepareEditorPluginStorage(editorPage);
        // The editor's root is the launcher; `?new=` opens a new font.
        await editorPage.goto(`${editor()}/?new=plugin-marketplace`);

        free = await creatorPlugin('fontdestination-example-plugin');
        harakat = await creatorPlugin('counterpunch-harakat');
        await Promise.all([
            free.settled
                ? null
                : waitForReady(
                      request,
                      creator.sessionToken,
                      'fontdestination-example-plugin'
                  ),
            harakat.settled
                ? null
                : waitForReady(
                      request,
                      creator.sessionToken,
                      'counterpunch-harakat'
                  ),
            waitForSecurityFailed(
                request,
                creator.sessionToken,
                'dataexfiltration-example-plugin'
            )
        ]);
        if (
            (await creatorPlugin('fontdestination-example-plugin')).plugin
                ?.status !== 'live'
        ) {
            await publishPlugin('fontdestination-example-plugin');
        }
        if (
            (await creatorPlugin('counterpunch-harakat')).plugin?.status !==
            'live'
        ) {
            await publishPlugin('counterpunch-harakat');
        }

        await editorPage.waitForFunction(
            () => Boolean((window as any).pyodide),
            null,
            { timeout: 180000 }
        );
        await openPluginManager(editorPage, true);
        await searchPlugins(editorPage, 'destination');
        const destination = pluginRow(editorPage, 'Example Font Destination');
        await expect(destination).toBeVisible();
        await destination
            .getByRole('button', { name: 'Install', exact: true })
            .click({ timeout: 20000 });
        await expect(
            destination.getByRole('button', { name: 'Uninstall' })
        ).toBeVisible({ timeout: 60000 });
        const managerClose = editorPage.locator(
            '#plugin-manager-modal-close-btn'
        );
        if (await managerClose.isVisible()) {
            await managerClose.click({ timeout: 20000 });
        }
        const destinationMenu = editorPage.locator(
            '[data-label="Example Font Destination"]'
        );
        const destinationsMenu = editorPage.locator(
            '[data-label="Font Destinations"]'
        );
        if (!(await destinationsMenu.isVisible())) {
            await editorPage.locator('#toolbar-tools-menu-btn').click({
                timeout: 20000
            });
        }
        await destinationsMenu.hover({ timeout: 20000 });
        await expect(destinationMenu).toBeVisible();

        await openPluginManager(editorPage);
        await searchPlugins(editorPage, 'harakat');
        const harakatRow = pluginRow(editorPage, 'Harakat');
        const owned = await request.get(`${website()}/api/plugins/purchases`, {
            headers: { cookie: `session=${buyer.sessionToken}` },
            failOnStatusCode: false
        });
        const ownedPackages = owned.ok()
            ? ((await owned.json()) as { packages?: string[] }).packages || []
            : [];
        if (!ownedPackages.includes('counterpunch-harakat')) {
            await expect(
                harakatRow.getByRole('button', { name: 'Buy' })
            ).toHaveCount(0);
            const popupPromise = editorContext.waitForEvent('page');
            await harakatRow
                .getByRole('button', {
                    name: 'Add a payment method to see the price'
                })
                .click();
            const accountPage = await popupPromise;
            await accountPage
                .getByRole('button', { name: 'Add payment method' })
                .click();
            await accountPage.waitForURL(/checkout\.stripe\.com/, {
                timeout: 60000
            });
            // Reaching Stripe's checkout proves our side of "Add payment
            // method". Stripe's hosted form is Stripe's to test and changes
            // without notice, so attach its test card through the operator
            // route instead of typing into that form.
            const attached = await request.post(
                `${website()}/api/dev/plugin-test/payment-method`,
                {
                    data: { email: emails.invitee, country: 'DE' },
                    headers,
                    failOnStatusCode: false
                }
            );
            expect(attached.ok(), await attached.text()).toBe(true);
            await accountPage.goto(`${website()}/account#payment`);
            await expect(accountPage.locator('#paymentInfo')).toContainText(
                '4242',
                {
                    timeout: 60000
                }
            );
            await editorPage.bringToFront();
            await editorPage.locator('#plugin-manager-modal-close-btn').click();
            await expect(
                editorPage.locator('#plugin-manager-modal')
            ).toBeHidden();
            await openPluginManager(editorPage);
            await searchPlugins(editorPage, 'harakat');
            const priced = pluginRow(editorPage, 'Harakat');
            await expect(priced).toContainText('incl.');
            await expect(priced).toContainText('VAT');
            await priced.getByRole('button', { name: 'Buy' }).click();
            const quote = editorPage.locator('.plugin-purchase-summary');
            await expect(quote).toContainText('VAT');
            await expect(quote.locator('.plugin-purchase-total')).toContainText(
                'Total'
            );
            await editorPage
                .locator('.plugin-purchase-card')
                .getByRole('button', { name: /^Pay / })
                .click();
            // Tax, invoice, and charge are separate Stripe calls.
            await expect(
                editorPage.locator('.plugin-purchase-card')
            ).toContainText('Purchased', { timeout: 60000 });
            await expect(
                editorPage.locator('.plugin-purchase-card').getByRole('link', {
                    name: 'View invoice'
                })
            ).toBeVisible();
            await editorPage
                .locator('.plugin-purchase-card')
                .getByRole('button', { name: 'Done' })
                .click();
        }
        const receiptResponse = await request.get(
            `${website()}/api/dev/plugin-test/receipt?email=${encodeURIComponent(emails.invitee)}&package=counterpunch-harakat`,
            { headers, failOnStatusCode: false }
        );
        expect(receiptResponse.ok(), await receiptResponse.text()).toBeTruthy();
        const receipt = await receiptResponse.json();
        expect(receipt.invoice.status).toBe('paid');
        expect(
            receipt.transfers.filter((row) => row.kind === 'sale')
        ).toHaveLength(1);
        await editorPage.reload();
        await editorPage.waitForFunction(
            () => Boolean((window as any).pyodide),
            null,
            { timeout: 180000 }
        );
        await openPluginManager(editorPage);
        await searchPlugins(editorPage, 'harakat');
        const harakatInstalled = pluginRow(editorPage, 'Harakat');
        const install = harakatInstalled.getByRole('button', {
            name: 'Install',
            exact: true
        });
        const uninstall = harakatInstalled.getByRole('button', {
            name: 'Uninstall'
        });
        await expect(install.or(uninstall)).toBeVisible({ timeout: 30000 });
        if (await install.isVisible()) {
            await install.click({ timeout: 20000 });
        }
        await expect
            .poll(
                async () =>
                    editorPage.evaluate(async () => {
                        const python = (window as any).pyodide;
                        if (!python) return '';
                        return String(
                            await python.runPythonAsync(
                                '_cp_compile_filters_discover()'
                            )
                        );
                    }),
                { timeout: 60000 }
            )
            .toContain('harakat');

        // Prove Harakat end-to-end on Fustat: shape مَرْحَباً before and after
        // activating Harakat and verify every Arabic vowel mark moves upwards.
        const closeBtn = editorPage.locator('#plugin-manager-modal-close-btn');
        if (await closeBtn.isVisible()) {
            await closeBtn.click({ timeout: 20000 });
        }
        await expect(editorPage.locator('#plugin-manager-modal')).toBeHidden();
        await editorPage.waitForFunction(
            async () =>
                !!(await (window as any).pluginRegistry
                    ?.get('memory')
                    ?.getAdapter()
                    ?.fileExists('/user/Fustat.glyphs')),
            undefined,
            { timeout: 30000 }
        );
        await editorPage.evaluate(async () => {
            const win = window as any;
            await win.openFont('/user/Fustat.glyphs', undefined, {
                sourcePluginOverride: win.pluginRegistry.get('memory')
            });
        });
        await editorPage.waitForFunction(
            () =>
                String(
                    (window as any).fontManager?.currentFont?.path || ''
                ).endsWith('Fustat.glyphs') &&
                Number((window as any).fontManager?.editingFont?.length || 0) >
                    0,
            undefined,
            { timeout: 120000 }
        );
        const arabicWord = 'مَرْحَباً';
        await editorPage.evaluate(async (word: string) => {
            const win = window as any;
            const tre = win.glyphCanvas?.textRunEditor;
            win.fontManager.currentText = word;
            tre.setTextBuffer(word);
            await win.fontManager?.compileEditingFont?.({
                forceFullCompile: true
            });
            tre.shapeText();
        }, arabicWord);
        await editorPage.waitForFunction(
            () => {
                const names: string[] =
                    (window as any).glyphCanvas?.textRunEditor
                        ?.glyphNameBuffer || [];
                return names.includes('fatha-ar') && names.includes('sukun-ar');
            },
            undefined,
            { timeout: 60000 }
        );
        const vowelNames = ['fatha-ar', 'sukun-ar', 'fathatan-ar'];
        const readVowelPositions = () =>
            editorPage.evaluate((vowels: string[]) => {
                const tre = (window as any).glyphCanvas?.textRunEditor;
                const names: string[] = tre?.glyphNameBuffer || [];
                const shaped: Array<{ dy: number; dx: number; g: number }> =
                    tre?.shapedGlyphs || [];
                return shaped
                    .map((item, idx) => ({
                        idx,
                        name: names[idx] || '',
                        dx: item.dx,
                        dy: item.dy
                    }))
                    .filter((entry) => vowels.includes(entry.name));
            }, vowelNames);

        const beforeVowels = await readVowelPositions();
        expect(beforeVowels.length).toBeGreaterThanOrEqual(3);

        await editorPage.evaluate(async () => {
            const win = window as any;
            await win.compileFilterHost?.discover?.();
            await win.pyodide.runPythonAsync(
                '_cp_compile_filter_setup("de.yanone.harakat")'
            );
            const font = win.currentFontModel;
            const mins: Record<string, number> = {};
            for (const station of font.stations || []) {
                mins[station.id] = 750;
            }
            font.setPluginSetting(
                'de.yanone.harakat',
                'minimum_by_master',
                mins
            );
            font.format_specific['com.counterpunch.compile-filters'] = [
                { id: 'de.yanone.harakat', active: true }
            ];
            win.compileFilterHost?.invalidate?.();
            await win.fontManager?.compileEditingFont?.({
                forceFullCompile: true
            });
            win.glyphCanvas?.textRunEditor?.shapeText();
        });

        await expect
            .poll(
                async () => {
                    const after = await readVowelPositions();
                    return (
                        after.length === beforeVowels.length &&
                        after.every(
                            (entry, idx) => entry.dy > beforeVowels[idx].dy
                        )
                    );
                },
                { timeout: 60000 }
            )
            .toBe(true);
        const afterVowels = await readVowelPositions();
        for (let i = 0; i < beforeVowels.length; i++) {
            expect(afterVowels[i].name).toBe(beforeVowels[i].name);
            expect(afterVowels[i].dy).toBeGreaterThan(beforeVowels[i].dy);
        }

        const purchases = await editorContext.newPage();
        await purchases.goto(`${website()}/account#purchases`);
        const purchaseRow = purchases
            .locator('li')
            .filter({ hasText: 'Harakat' });
        await expect(purchaseRow).toContainText('Refundable until', {
            timeout: 30000
        });
        purchases.once('dialog', (dialog) => dialog.accept());
        await purchaseRow
            .getByRole('button', { name: /Refundable until/ })
            .click();
        // Refund, transfer reversal, and credit note are separate Stripe calls.
        await expect(purchaseRow).toContainText('Refunded', { timeout: 60000 });
        const again = await request.post(`${website()}/api/plugins/refund`, {
            headers: {
                'cookie': `session=${buyer.sessionToken}`,
                'Origin': website(),
                'content-type': 'application/json'
            },
            data: { package: 'counterpunch-harakat' },
            failOnStatusCode: false
        });
        expect(again.status()).toBe(409);
        const foreign = await request.post(
            `${website()}/api/plugins/counterpunch-harakat/purchase`,
            {
                headers: {
                    'cookie': `session=${buyer.sessionToken}`,
                    'Origin': 'https://evil.example',
                    'content-type': 'application/json'
                },
                data: { expectedGrossCents: 1 },
                failOnStatusCode: false
            }
        );
        expect(foreign.status()).toBe(403);
        const unconfirmed = await request.post(
            `${website()}/api/plugins/counterpunch-harakat/purchase`,
            {
                headers: {
                    'cookie': `session=${buyer.sessionToken}`,
                    'Origin': editor(),
                    'content-type': 'application/json'
                },
                data: {},
                failOnStatusCode: false
            }
        );
        expect(unconfirmed.status()).toBe(400);
        await editorPage.bringToFront();
        // Headless pages get no focus event, so reopen the manager, which
        // checks the catalog on every render.
        const closeBtn = editorPage.locator('#plugin-manager-modal-close-btn');
        if (await closeBtn.isVisible()) {
            await closeBtn.click({ timeout: 20000 });
        }
        await expect(editorPage.locator('#plugin-manager-modal')).toBeHidden();
        await openPluginManager(editorPage);
        await expect(editorPage.locator('.plugin-removed-toast')).toContainText(
            'removed after your refund',
            { timeout: 60000 }
        );

        await searchPlugins(editorPage, 'destination');
        await pluginRow(editorPage, 'Example Font Destination')
            .getByRole('button', { name: 'Uninstall' })
            .click({ timeout: 20000 });
    }
});
