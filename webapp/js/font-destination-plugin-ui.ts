import {
    FontDestinationManifest,
    fontDestinationPluginManager
} from './font-destination-plugin-manager';
import { withCampaignTags } from './campaign-tags';
import {
    downloadPluginWheel,
    fetchPluginCatalog,
    fetchPluginPurchases,
    installedVersionFromFilename,
    pluginAction,
    removeRevokedPlugins,
    reportPlugin,
    revokedWheelPaths,
    type CatalogBilling,
    type CatalogPlugin
} from './installed-plugin-manager';
import { resolveWebsiteURL } from './website-url';
import tippy, { type Instance as TippyInstance } from 'tippy.js';
import { getTheme } from './tippy-utils';
import { Logger } from './logger';
import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';
import { createModalSearchControl } from './find-glyph-dialog';
import { createFolderSetupCallout } from './folder-permissions-dialog';
import { settingsFolder } from './settings-folder';
import {
    discoverCompileFilters,
    invalidateCompileFilterCache,
    rememberPluginIdAliases
} from './compile-filter-host';

const console = new Logger('FontDestinationPluginUI');

let pluginManagerEscapeBinding: ModalEscapeBinding | null = null;
let pluginManagerRenderGeneration = 0;

function paymentMethodText(billing: CatalogBilling): string {
    const email = billing.email ? ` (${billing.email})` : '';
    if (billing.type === 'paypal') return `PayPal${email}`;
    if (billing.type === 'link') return `Link${email}`;
    if (billing.type === 'revolut_pay') return 'Revolut Pay';
    if (billing.type === 'amazon_pay') return 'Amazon Pay';
    if (billing.type === 'klarna') return 'Klarna';
    if (billing.wallet === 'apple_pay')
        return `Apple Pay ·· ${billing.last4 || ''}`;
    if (billing.wallet === 'google_pay')
        return `Google Pay ·· ${billing.last4 || ''}`;
    if (billing.last4) {
        const brand = billing.brand
            ? billing.brand.charAt(0).toUpperCase() + billing.brand.slice(1)
            : 'Card';
        return `${brand} ·· ${billing.last4}`;
    }
    return 'Saved payment method';
}

function countryLabel(code?: string | null): string {
    if (!code) return '';
    try {
        return (
            new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code
        );
    } catch {
        return code;
    }
}

function formatEuro(cents: number): string {
    return `€${(cents / 100).toFixed(2)}`;
}

async function reloadPluginManager(content: HTMLElement): Promise<void> {
    const searchValue =
        content.querySelector<HTMLInputElement>('.plugin-manager-search')
            ?.value || '';
    const scroller =
        (content.closest('.info-popup-content') as HTMLElement | null) ||
        content;
    const scrollTop = scroller.scrollTop;
    await renderPluginManager(content);
    const input = content.querySelector<HTMLInputElement>(
        '.plugin-manager-search'
    );
    if (input && searchValue) {
        input.value = searchValue;
        input.dispatchEvent(new Event('input'));
    }
    scroller.scrollTop = scrollTop;
}

function el<K extends keyof HTMLElementTagNameMap>(
    tagName: K,
    className?: string,
    ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
    const element = document.createElement(tagName);
    if (className) element.className = className;
    if (children.length) element.append(...children);
    return element;
}

function createTextElement<K extends keyof HTMLElementTagNameMap>(
    tagName: K,
    text: string,
    className?: string
): HTMLElementTagNameMap[K] {
    return el(tagName, className, text);
}

function createButton(
    text: string,
    className: string,
    onClick?: () => void
): HTMLButtonElement {
    const button = el('button', className, text);
    button.type = 'button';
    if (onClick) button.addEventListener('click', onClick);
    return button;
}

function findInstalledWheel(
    paths: Iterable<string>,
    prefix: string
): string | undefined {
    for (const path of paths) {
        if ((path.split('/').pop() || '').startsWith(prefix)) return path;
    }
    return undefined;
}

async function installCatalogPlugin(plugin: CatalogPlugin): Promise<void> {
    await downloadPluginWheel(plugin);
    invalidateCompileFilterCache();
    await discoverCompileFilters();
}

function createMaterialIcon(
    name: string,
    extraClass = '',
    ariaHidden = true
): HTMLSpanElement {
    const icon = createTextElement(
        'span',
        name,
        extraClass
            ? `material-symbols-outlined ${extraClass}`
            : 'material-symbols-outlined'
    );
    if (ariaHidden) {
        icon.setAttribute('aria-hidden', 'true');
    }
    return icon;
}

function openPaymentMethodPage(): void {
    window.open(
        withCampaignTags(
            `${resolveWebsiteURL()}/account/payment?return=editor`
        ),
        '_blank'
    );
}

function bindDisabledAction(
    button: HTMLButtonElement,
    content: HTMLElement,
    fallbackError: string,
    run: () => Promise<boolean | void>
): void {
    button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            const shouldReload = await run();
            if (shouldReload === false) {
                button.disabled = false;
                return;
            }
            await renderPluginManager(content);
        } catch (error: unknown) {
            window.alert(
                error instanceof Error ? error.message : fallbackError
            );
            button.disabled = false;
        }
    });
}

function getModalElements(): {
    overlay: HTMLElement;
    content: HTMLElement;
    closeButton: HTMLButtonElement;
} | null {
    const overlay = document.getElementById('plugin-manager-modal');
    const content = document.getElementById('plugin-manager-modal-content');
    const closeButton = document.getElementById(
        'plugin-manager-modal-close-btn'
    ) as HTMLButtonElement | null;
    if (!overlay || !content || !closeButton) {
        return null;
    }
    return { overlay, content, closeButton };
}

function closePluginManager(): void {
    pluginManagerRenderGeneration += 1;
    pluginManagerEscapeBinding?.release();
    pluginManagerEscapeBinding = null;
    for (const instance of screenedTippies) instance.hide();
    const overlay = document.getElementById('plugin-manager-modal');
    if (overlay) {
        overlay.style.display = 'none';
    }
}

async function renderPluginManager(content: HTMLElement): Promise<void> {
    const generation = ++pluginManagerRenderGeneration;
    const isStale = () => generation !== pluginManagerRenderGeneration;
    const spinner = el('span', 'plugin-manager-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    const loading = el(
        'div',
        'plugin-manager-loading',
        spinner,
        'Searching for plugins…'
    );
    loading.setAttribute('role', 'status');
    destroyScreenedTippies();
    content.replaceChildren(loading);
    try {
        const settingsAccess = await settingsFolder.getAccessState();
        if (isStale()) return;
        if (settingsAccess !== 'ready') {
            content.replaceChildren(
                el(
                    'section',
                    'plugin-manager-storage-notice',
                    createFolderSetupCallout()
                )
            );
            return;
        }
        const storageStatus =
            await fontDestinationPluginManager.getPluginStorageStatus();
        if (isStale()) return;
        if (storageStatus !== 'ready') {
            content.replaceChildren(
                createPluginStorageNotice(storageStatus, content)
            );
            return;
        }
        const installedWheels =
            await fontDestinationPluginManager.getInstalledWheelFiles();
        if (isStale()) return;
        const installedPaths = installedWheels.map((wheel) => wheel.path);
        try {
            const catalog = await fetchPluginCatalog();
            if (isStale()) return;
            const purchases = await fetchPluginPurchases();
            if (isStale()) return;
            rememberPluginIdAliases(catalog.plugins);
            await removeRevokedPlugins(catalog, installedPaths);
            if (isStale()) return;
            const removedSet = new Set(
                revokedWheelPaths(catalog, installedPaths)
            );
            const remainingPaths = installedPaths.filter(
                (path) => !removedSet.has(path)
            );
            for (const plugin of catalog.plugins) {
                plugin.purchased =
                    plugin.purchased || purchases.packages.has(plugin.package);
            }
            destroyScreenedTippies();
            content.replaceChildren(
                renderCatalog(
                    catalog.plugins,
                    remainingPaths,
                    purchases.signedIn,
                    catalog.billing || {
                        state: purchases.signedIn ? 'payment_method' : 'sign_in'
                    },
                    content
                )
            );
            return;
        } catch (catalogError: unknown) {
            if (isStale()) return;
            console.warn('Website plugin catalog unavailable:', catalogError);
        }
        const catalogue =
            await fontDestinationPluginManager.discoverCatalogue();
        if (isStale()) return;
        const installedNames = new Set(
            installedWheels.map((wheel) => wheel.path)
        );
        const section = el(
            'section',
            'plugin-manager-section',
            createTextElement('h4', 'Font Destinations')
        );
        const diagnostics = fontDestinationPluginManager.getDiagnostics();
        if (diagnostics.length) {
            section.appendChild(createPluginDiagnostics(diagnostics));
        }

        if (!catalogue.length) {
            section.appendChild(
                createTextElement(
                    'p',
                    'No Font Destination plugins were found on GitHub.'
                )
            );
        }

        for (const manifest of catalogue) {
            section.appendChild(
                createPluginRow(manifest, installedNames, content)
            );
        }
        destroyScreenedTippies();
        content.replaceChildren(section);
    } catch (error: unknown) {
        if (isStale()) return;
        console.error('Could not load Plugin Manager:', error);
        destroyScreenedTippies();
        content.replaceChildren(
            createTextElement(
                'p',
                error instanceof Error
                    ? error.message
                    : 'Could not load Font Destination plugins.'
            )
        );
    }
}

function createPluginStorageNotice(
    storageStatus: 'settings-folder-not-connected' | 'plugins-folder-missing',
    content: HTMLElement
): HTMLElement {
    const isSettingsFolderMissing =
        storageStatus === 'settings-folder-not-connected';
    const action = createButton(
        isSettingsFolderMissing ? 'Connect Folder' : 'Create Plugins Folder',
        'dialog-button plugin-manager-action'
    );
    bindDisabledAction(
        action,
        content,
        'Could not prepare plugin storage.',
        async () => {
            if (isSettingsFolderMissing) {
                await fontDestinationPluginManager.connectSettingsFolder();
            } else {
                await fontDestinationPluginManager.createPluginsDirectory();
            }
        }
    );
    return el(
        'section',
        'plugin-manager-storage-notice',
        createTextElement(
            'h4',
            isSettingsFolderMissing
                ? 'Connect a Settings Folder'
                : 'Create the Plugins Folder'
        ),
        createTextElement(
            'p',
            isSettingsFolderMissing
                ? 'Choose the Settings Folder Counterpunch should use for Font Destination plugins.'
                : 'The connected Settings Folder has no /Plugins directory. Plugin wheels are stored there.'
        ),
        action
    );
}

function createPluginDiagnostics(messages: string[]): HTMLElement {
    return el(
        'section',
        'plugin-manager-diagnostics',
        createTextElement('h4', 'Plugin Diagnostics'),
        ...messages.map((message) => createTextElement('p', message))
    );
}

function openPurchaseSheet(
    plugin: CatalogPlugin,
    billing: CatalogBilling,
    content: HTMLElement
): void {
    document.querySelector('.plugin-purchase-sheet')?.remove();
    const card = el('div', 'plugin-purchase-card');
    const sheet = el('div', 'plugin-purchase-sheet', card);
    let escapeBinding: { release: () => void } | null = null;
    let cancelled = false;
    const isCancelled = () => cancelled;
    const close = () => {
        cancelled = true;
        escapeBinding?.release();
        sheet.remove();
    };
    const renderQuote = (current: CatalogPlugin) => {
        const meta = [
            current.creatorName ? `By ${current.creatorName}` : '',
            current.package,
            current.version ? `v${current.version}` : ''
        ].filter(Boolean);
        const header = el(
            'header',
            'plugin-purchase-header',
            createTextElement('p', 'Buy plugin', 'plugin-purchase-eyebrow'),
            createTextElement('h4', current.name),
            createTextElement('p', meta.join(' · '), 'plugin-purchase-meta')
        );

        const country =
            countryLabel(current.country) || current.countryName || '';
        const makeLine = (label: string, value: string, className = '') =>
            el(
                'div',
                `plugin-purchase-line ${className}`.trim(),
                createTextElement('dt', label),
                createTextElement('dd', value)
            );
        const summary = el(
            'dl',
            'plugin-purchase-summary',
            makeLine('Price', formatEuro(current.netCents || 0)),
            makeLine(
                country ? `VAT (${country})` : 'VAT',
                formatEuro(current.taxCents || 0)
            ),
            makeLine(
                'Total',
                formatEuro(current.grossCents || 0),
                'plugin-purchase-total'
            )
        );

        const method = el(
            'div',
            'plugin-purchase-method',
            createMaterialIcon('credit_card', 'plugin-purchase-method-icon'),
            el(
                'div',
                'plugin-purchase-method-text',
                createTextElement('span', 'Pay with', 'plugin-purchase-label'),
                createTextElement('span', paymentMethodText(billing))
            ),
            createButton(
                'Change',
                'plugin-purchase-link',
                openPaymentMethodPage
            )
        );

        const error = createTextElement('p', '', 'plugin-purchase-error');
        error.hidden = true;

        const pay = createButton(
            `Pay ${formatEuro(current.grossCents || 0)}`,
            'dialog-button dialog-button-primary',
            () => {
                void payForPlugin(current, pay, error, card, content, close);
            }
        );
        const cancel = createButton('Cancel', 'dialog-button', close);
        const actions = el('div', 'plugin-purchase-actions', cancel, pay);

        card.replaceChildren(
            header,
            summary,
            method,
            error,
            actions,
            createTextElement(
                'p',
                'The invoice is sent to you by email. Refunds within 14 days.',
                'plugin-purchase-footnote'
            )
        );
    };
    renderQuote(plugin);
    sheet.addEventListener('click', (event) => {
        if (event.target === sheet) close();
    });
    document.body.appendChild(sheet);
    escapeBinding = bindModalEscape(close);

    async function payForPlugin(
        current: CatalogPlugin,
        pay: HTMLButtonElement,
        error: HTMLElement,
        card: HTMLElement,
        host: HTMLElement,
        closeSheet: () => void
    ) {
        const payLabel = `Pay ${formatEuro(current.grossCents || 0)}`;
        const showPaymentError = (
            message: string,
            {
                resetLabel = true,
                extra
            }: { resetLabel?: boolean; extra?: Node[] } = {}
        ) => {
            error.hidden = false;
            error.textContent = message;
            if (extra) error.append(...extra);
            pay.disabled = false;
            if (resetLabel) pay.textContent = payLabel;
        };
        pay.disabled = true;
        pay.textContent = 'Paying…';
        error.hidden = true;
        const result = await requestPluginPurchase(
            current.package,
            current.grossCents || 0
        );
        if (isCancelled()) return;
        if (result.outcome === 'unreachable') {
            showPaymentError(
                'Could not reach the store. Check your purchases before trying again.'
            );
            return;
        }
        if (result.outcome === 'processing') {
            error.hidden = false;
            error.textContent = 'Payment processing';
            pay.textContent = 'Waiting…';
            const paid = await pollPluginPurchase(current.package, isCancelled);
            if (isCancelled()) return;
            if (!paid) {
                showPaymentError(
                    'The payment is still processing. It will finish in the background.',
                    { resetLabel: false }
                );
                return;
            }
            await showPurchased(current, paid, card, host, closeSheet);
            return;
        }
        if (result.outcome === 'repriced') {
            renderQuote({ ...current, ...result.quote, priceState: 'ready' });
            return;
        }
        if (result.outcome === 'requires_action') {
            window.open(result.hostedInvoiceUrl, '_blank');
            pay.textContent = 'Waiting for confirmation…';
            const paid = await pollPluginPurchase(current.package, isCancelled);
            if (isCancelled()) return;
            if (!paid) {
                showPaymentError(
                    'The payment is still waiting. Finish it in the other tab, then try again.'
                );
                return;
            }
            await showPurchased(current, paid, card, host, closeSheet);
            return;
        }
        if (result.outcome === 'failed') {
            showPaymentError(
                result.error || 'The payment method was declined.',
                {
                    extra: [
                        document.createElement('br'),
                        createButton(
                            'Change payment method',
                            'plugin-purchase-link',
                            openPaymentMethodPage
                        )
                    ]
                }
            );
            return;
        }
        await showPurchased(current, result, card, host, closeSheet);
    }
}

export type PluginPurchaseRequest =
    | {
          outcome: 'paid';
          invoicePdf?: string | null;
          hostedInvoiceUrl?: string | null;
      }
    | { outcome: 'processing' }
    | { outcome: 'requires_action'; hostedInvoiceUrl: string }
    | { outcome: 'repriced'; quote: CatalogPlugin }
    | { outcome: 'failed'; error?: string }
    | { outcome: 'unreachable' };

async function readPaidPurchase(
    url: string
): Promise<PluginPurchaseRequest | null> {
    const existing = await fetch(url, { credentials: 'include' });
    if (!existing.ok) return null;
    const prior = (await existing.json()) as {
        status?: string;
        invoicePdf?: string | null;
        hostedInvoiceUrl?: string | null;
    };
    if (prior.status !== 'paid') return null;
    return {
        outcome: 'paid',
        invoicePdf: prior.invoicePdf,
        hostedInvoiceUrl: prior.hostedInvoiceUrl
    };
}

export async function requestPluginPurchase(
    packageName: string,
    grossCents: number
): Promise<PluginPurchaseRequest> {
    const url = `${resolveWebsiteURL()}/api/plugins/${encodeURIComponent(packageName)}/purchase`;
    try {
        const prior = await readPaidPurchase(url);
        if (prior) return prior;
        const response = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ expectedGrossCents: grossCents })
        });
        const body = (await response.json().catch(() => ({}))) as {
            status?: string;
            error?: string;
            invoicePdf?: string | null;
            hostedInvoiceUrl?: string | null;
            quote?: CatalogPlugin;
        };
        if (body.status === 'processing') return { outcome: 'processing' };
        if (response.status === 409 && body.quote?.grossCents != null) {
            return { outcome: 'repriced', quote: body.quote };
        }
        if (body.status === 'requires_action' && body.hostedInvoiceUrl) {
            return {
                outcome: 'requires_action',
                hostedInvoiceUrl: body.hostedInvoiceUrl
            };
        }
        if (!response.ok || body.status !== 'paid') {
            return { outcome: 'failed', error: body.error };
        }
        return {
            outcome: 'paid',
            invoicePdf: body.invoicePdf,
            hostedInvoiceUrl: body.hostedInvoiceUrl
        };
    } catch {
        try {
            const paid = await readPaidPurchase(url);
            if (paid) return paid;
        } catch {
            // The store is still unreachable.
        }
        return { outcome: 'unreachable' };
    }
}

async function pollPluginPurchase(
    packageName: string,
    isCancelled: () => boolean = () => false
): Promise<{
    invoicePdf?: string | null;
    hostedInvoiceUrl?: string | null;
} | null> {
    const url = `${resolveWebsiteURL()}/api/plugins/${encodeURIComponent(packageName)}/purchase`;
    for (let attempt = 0; attempt < 30; attempt += 1) {
        if (isCancelled()) return null;
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (isCancelled()) return null;
        try {
            const paid = await readPaidPurchase(url);
            if (isCancelled()) return null;
            if (paid && paid.outcome === 'paid') return paid;
        } catch {
            continue;
        }
    }
    return null;
}

async function showPurchased(
    plugin: CatalogPlugin,
    purchase: { invoicePdf?: string | null; hostedInvoiceUrl?: string | null },
    card: HTMLElement,
    content: HTMLElement,
    close: () => void
): Promise<void> {
    let installError: string | null = null;
    try {
        await installCatalogPlugin(plugin);
    } catch (error: unknown) {
        installError = error instanceof Error ? error.message : String(error);
        console.warn('Plugin installed after purchase failed:', error);
    }
    const success = el(
        'div',
        'plugin-purchase-success',
        createMaterialIcon(
            installError ? 'warning' : 'check_circle',
            'plugin-purchase-success-icon'
        ),
        createTextElement('h4', 'Purchased'),
        createTextElement(
            'p',
            installError
                ? `${plugin.name} was purchased, but installation failed (${installError}). You can install it from the Plugin Manager.`
                : `${plugin.name} is installed and ready to use.`
        )
    );
    const actions = el('div', 'plugin-purchase-actions');
    const invoiceUrl = purchase.invoicePdf || purchase.hostedInvoiceUrl;
    if (invoiceUrl) {
        const link = el(
            'a',
            'dialog-button plugin-purchase-invoice',
            'View invoice'
        );
        link.href = invoiceUrl;
        link.target = '_blank';
        link.rel = 'noopener';
        actions.appendChild(link);
    }
    actions.appendChild(
        createButton('Done', 'dialog-button dialog-button-primary', () => {
            close();
            void renderPluginManager(content);
        })
    );
    card.replaceChildren(success, actions);
}

function renderCatalog(
    plugins: CatalogPlugin[],
    installedPaths: string[],
    signedIn: boolean,
    billing: CatalogBilling,
    content: HTMLElement
): HTMLElement {
    const heading = el(
        'div',
        'plugin-manager-heading',
        createTextElement('h4', 'Plugins'),
        createButton('Reload', 'plugin-manager-reload', () => {
            void reloadPluginManager(content);
        })
    );
    const { container: search, input: searchInput } = createModalSearchControl(
        'Search by name, package, or description',
        'Search plugins'
    );
    search.classList.add('plugin-manager-search-wrap');
    searchInput.classList.add('plugin-manager-search');
    const section = el('section', 'plugin-manager-section', heading, search);
    if (!plugins.length) {
        section.appendChild(
            createTextElement('p', 'No plugins are published yet.')
        );
        return section;
    }
    const empty = createTextElement('p', 'No plugins match that search.');
    empty.hidden = true;
    section.appendChild(empty);
    const rows: HTMLElement[] = [];
    for (const plugin of plugins) {
        const installed = installedVersionFromFilename(
            plugin.package,
            installedPaths
        );
        const actionName = pluginAction({
            plugin,
            installedVersion: installed,
            signedIn
        });
        const title = el(
            'h5',
            'plugin-manager-title',
            plugin.name,
            screenedMark()
        );
        if (installed) title.appendChild(installedBadge(installed));
        if (actionName === 'update' && plugin.version) {
            title.appendChild(updateBadge(plugin.version));
        }
        const details = el(
            'div',
            'plugin-manager-details',
            title,
            createTextElement('p', plugin.description)
        );
        if (
            plugin.kind === 'commercial' &&
            !plugin.purchased &&
            actionName !== 'payment-method' &&
            plugin.priceState !== 'ready'
        ) {
            details.appendChild(
                createTextElement(
                    'p',
                    actionName === 'sign-in'
                        ? 'Paid plugin · Sign in to see your price'
                        : 'Paid plugin · Price appears after you add a payment method'
                )
            );
        }
        const actions = el('div', 'plugin-manager-actions');
        if (
            actionName === 'buy' &&
            plugin.priceState === 'ready' &&
            plugin.grossCents != null
        ) {
            actions.appendChild(
                createTextElement(
                    'p',
                    `${formatEuro(plugin.grossCents)} incl. ${formatEuro(plugin.taxCents || 0)} VAT`,
                    'plugin-manager-price'
                )
            );
        }
        const uninstallInstalled = async () => {
            const path = findInstalledWheel(
                installedPaths,
                plugin.package.replaceAll('-', '_') + '-'
            );
            if (path) {
                await fontDestinationPluginManager.uninstall(path);
                invalidateCompileFilterCache();
                await discoverCompileFilters().catch(() => undefined);
            }
        };
        const actionLabels: Record<string, string> = {
            'buy': 'Buy',
            'sign-in': 'Sign in',
            'install': 'Install',
            'update': `Update to ${plugin.version}`,
            'uninstall': 'Uninstall',
            'incompatible': 'Incompatible'
        };
        const action = createButton(
            actionName === 'payment-method'
                ? 'Add a payment method to see the price'
                : actionLabels[actionName],
            actionName === 'payment-method'
                ? 'plugin-manager-pay-hint'
                : `dialog-button plugin-manager-action${pluginActionTone(actionName)}`
        );
        action.disabled = actionName === 'incompatible';
        bindDisabledAction(
            action,
            content,
            'Plugin installation failed.',
            async () => {
                if (actionName === 'sign-in') {
                    const user = await window.authManager?.signIn({
                        reason: 'Sign in to get plugins.'
                    });
                    if (!user) return false;
                } else if (actionName === 'payment-method') {
                    openPaymentMethodPage();
                    return false;
                } else if (actionName === 'buy') {
                    openPurchaseSheet(plugin, billing, content);
                    return false;
                } else if (actionName === 'uninstall' && installed) {
                    await uninstallInstalled();
                } else {
                    await installCatalogPlugin(plugin);
                }
            }
        );
        const report = createButton(
            'Report',
            'dialog-button plugin-manager-action',
            async () => {
                const reason = window.prompt(
                    'What should we know about this plugin?'
                );
                if (reason) await reportPlugin(plugin.package, reason);
            }
        );
        actions.append(action);
        if (actionName === 'update') {
            const uninstall = createButton(
                'Uninstall',
                `dialog-button plugin-manager-action${pluginActionTone('uninstall')}`
            );
            bindDisabledAction(
                uninstall,
                content,
                'Could not uninstall the plugin.',
                uninstallInstalled
            );
            actions.append(uninstall);
        }
        actions.append(report);
        const row = el('article', 'plugin-manager-row', details, actions);
        row.dataset.search =
            `${plugin.name} ${plugin.package} ${plugin.description}`.toLowerCase();
        section.appendChild(row);
        rows.push(row);
    }
    searchInput.addEventListener('input', () => {
        const query = searchInput.value.trim().toLowerCase();
        let visible = 0;
        for (const row of rows) {
            const matches =
                !query || (row.dataset.search || '').includes(query);
            row.hidden = !matches;
            if (matches) visible += 1;
        }
        empty.hidden = visible > 0;
    });
    return section;
}

const SHIELD_SVG =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 1.2 2.5 3.4v4.2c0 3.3 2.3 5.6 5.5 6.8 3.2-1.2 5.5-3.5 5.5-6.8V3.4L8 1.2Zm0 1.7 3.8 1.5v3.1c0 2.4-1.6 4.2-3.8 5.2-2.2-1-3.8-2.8-3.8-5.2V4.4L8 2.9Z"/></svg>';

const SCREENED_CHECKS = [
    'Sending data off your computer',
    'Changing the font outside its plugin type contract',
    'Crashing or hanging the editor'
];

let screenedTippies: TippyInstance[] = [];

function destroyScreenedTippies(): void {
    for (const instance of screenedTippies) instance.destroy();
    screenedTippies = [];
}

function screenedPanel(): HTMLElement {
    const icon = el('span', 'plugin-screened-panel-icon');
    icon.innerHTML = SHIELD_SVG;
    return el(
        'div',
        'plugin-screened-panel',
        el(
            'div',
            'plugin-screened-panel-header',
            icon,
            createTextElement('h5', 'Screened by Counterpunch')
        ),
        createTextElement(
            'p',
            'Before publication, every release in the Counterpunch catalog runs in a sandbox and is checked for:'
        ),
        el(
            'ul',
            undefined,
            ...SCREENED_CHECKS.map((check) =>
                el('li', undefined, createMaterialIcon('check'), check)
            )
        )
    );
}

function screenedMark(): HTMLElement {
    const mark = document.createElement('span');
    mark.className = 'plugin-screened';
    mark.tabIndex = 0;
    mark.setAttribute(
        'aria-label',
        `Screened by Counterpunch. Checked in a sandbox for: ${SCREENED_CHECKS.join(', ')}.`
    );
    mark.innerHTML = SHIELD_SVG;
    screenedTippies.push(
        tippy(mark, {
            content: screenedPanel(),
            interactive: true,
            trigger: 'mouseenter focus',
            delay: [80, 80],
            appendTo: () => document.body,
            placement: 'bottom-start',
            theme: getTheme(),
            maxWidth: 320,
            zIndex: 10003,
            onShow: (instance) => {
                instance.setProps({ theme: getTheme() });
            }
        })
    );
    return mark;
}

/** Blue for adding a plugin, red for removing it. */
function pluginActionTone(actionName: string): string {
    if (actionName === 'install' || actionName === 'update') {
        return ' dialog-button-primary';
    }
    if (actionName === 'uninstall') return ' dialog-button-danger';
    return '';
}

function createPluginBadge(
    iconName: string,
    label: string,
    extraClass = ''
): HTMLElement {
    return el(
        'span',
        extraClass
            ? `plugin-installed-badge ${extraClass}`
            : 'plugin-installed-badge',
        createMaterialIcon(iconName),
        label
    );
}

function updateBadge(version: string): HTMLElement {
    return createPluginBadge(
        'arrow_circle_up',
        `Update · v${version}`,
        'plugin-update-badge'
    );
}

function installedBadge(version?: string): HTMLElement {
    return createPluginBadge(
        'check_circle',
        version ? `Installed · v${version}` : 'Installed'
    );
}

function createPluginRow(
    manifest: FontDestinationManifest,
    installedNames: Set<string>,
    content: HTMLElement
): HTMLElement {
    const installedWheel = findInstalledWheel(
        installedNames,
        manifest.wheelAssetPrefix
    );
    const isInstalled = Boolean(installedWheel);
    const title = createTextElement(
        'h5',
        manifest.name,
        'plugin-manager-title'
    );
    if (isInstalled) title.appendChild(installedBadge());
    const details = el(
        'div',
        'plugin-manager-details',
        title,
        createTextElement('p', manifest.description)
    );
    if (manifest.imageUrl) {
        const image = el('img', 'plugin-manager-image');
        image.alt = `${manifest.name} preview`;
        image.crossOrigin = 'anonymous';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.src = manifest.imageUrl;
        details.appendChild(image);
    }
    const repository = el('a', undefined, 'View on GitHub');
    repository.href = manifest.repositoryUrl;
    repository.target = '_blank';
    repository.rel = 'noreferrer';
    details.appendChild(repository);

    const action = createButton(
        isInstalled ? 'Uninstall' : 'Install',
        `dialog-button plugin-manager-action${pluginActionTone(isInstalled ? 'uninstall' : 'install')}`
    );
    bindDisabledAction(
        action,
        content,
        'Plugin installation failed.',
        async () => {
            if (installedWheel) {
                await fontDestinationPluginManager.uninstall(installedWheel);
            } else {
                await fontDestinationPluginManager.install(manifest);
            }
        }
    );
    return el('article', 'plugin-manager-row', details, action);
}

/** Open the shared modal with catalogue entries and install controls. */
export async function showFontDestinationPluginManager(): Promise<void> {
    const elements = getModalElements();
    if (!elements) {
        return;
    }
    elements.overlay.style.display = 'flex';
    if (!pluginManagerEscapeBinding) {
        pluginManagerEscapeBinding = bindModalEscape(closePluginManager, {
            isOpen: () =>
                document.getElementById('plugin-manager-modal')?.style
                    .display === 'flex'
        });
    }
    elements.closeButton.onclick = closePluginManager;
    elements.overlay.onclick = (event) => {
        if (event.target === elements.overlay) {
            closePluginManager();
        }
    };
    await renderPluginManager(elements.content);
}
