import { mountModalOverlay } from '../confirm-dialog';
import { escapeHtml } from '../escape-html';

export type FontPreviewMode = 'specimen' | 'glyph-grid' | 'outlines';
export type FontPreviewCompareView = 'after' | 'before' | 'stacked' | 'overlay';

export interface FontPreviewCardOptions {
    svg: string;
    beforeSvg?: string | null;
    caption?: string;
    mode: FontPreviewMode;
    hasBeforeAfter: boolean;
    initialView?: FontPreviewCompareView;
}

function defaultCompareView(): FontPreviewCompareView {
    return 'overlay';
}

function renderSvgStageHtml(
    svg: string,
    beforeSvg: string | null | undefined,
    view: FontPreviewCompareView,
    hasBeforeAfter: boolean
): string {
    if (!hasBeforeAfter || !beforeSvg) {
        return `<div class="font-preview-stage-single">${svg}</div>`;
    }
    if (view === 'before') {
        return `<div class="font-preview-stage-single">${beforeSvg}</div>`;
    }
    if (view === 'after') {
        return `<div class="font-preview-stage-single">${svg}</div>`;
    }
    if (view === 'overlay') {
        return `<div class="font-preview-stage-overlay">
            <div class="font-preview-layer font-preview-layer-before">${beforeSvg}</div>
            <div class="font-preview-layer font-preview-layer-after">${svg}</div>
        </div>`;
    }
    return `<div class="font-preview-stage-stacked">
        <div class="font-preview-stack-row"><span class="font-preview-stack-label">Before</span>${beforeSvg}</div>
        <div class="font-preview-stack-row"><span class="font-preview-stack-label">After</span>${svg}</div>
    </div>`;
}

function renderViewSwitcherHtml(current: FontPreviewCompareView): string {
    const views: Array<{ id: FontPreviewCompareView; label: string }> = [
        { id: 'overlay', label: 'Overlay' },
        { id: 'after', label: 'After' },
        { id: 'before', label: 'Before' },
        { id: 'stacked', label: 'Before / After' }
    ];
    return `<div class="font-diff-mode-tabs">${views
        .map(
            (v) =>
                `<button type="button" class="font-diff-tab${v.id === current ? ' is-active' : ''}" data-preview-view="${v.id}">${v.label}</button>`
        )
        .join('')}</div>`;
}

export function openFontPreviewLightbox(options: FontPreviewCardOptions): void {
    let view: FontPreviewCompareView =
        options.initialView ?? defaultCompareView();
    const title = options.caption || 'Font Preview';

    const mounted = mountModalOverlay({
        innerHTML: `
            <div class="info-popup font-preview-lightbox" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
                <div class="info-popup-header">
                    <h3>${escapeHtml(title)}</h3>
                    <div class="font-preview-header-actions">
                        <div class="font-preview-lightbox-toolbar"></div>
                        <button type="button" class="info-popup-close font-preview-close-btn" aria-label="Close">
                            <span class="material-symbols-outlined">close</span>
                        </button>
                    </div>
                </div>
                <div class="font-preview-lightbox-stage"></div>
            </div>
        `,
        closeSelector: '.font-preview-close-btn',
        attributes: { 'data-font-preview-lightbox': 'true' },
        onDismiss: () => {}
    });

    const stageEl = mounted.overlay.querySelector<HTMLElement>(
        '.font-preview-lightbox-stage'
    )!;
    const toolbarEl = mounted.overlay.querySelector<HTMLElement>(
        '.font-preview-lightbox-toolbar'
    )!;

    const update = () => {
        stageEl.innerHTML = renderSvgStageHtml(
            options.svg,
            options.beforeSvg,
            view,
            options.hasBeforeAfter
        );
        if (options.hasBeforeAfter) {
            toolbarEl.innerHTML = renderViewSwitcherHtml(view);
            toolbarEl
                .querySelectorAll<HTMLButtonElement>('[data-preview-view]')
                .forEach((btn) => {
                    btn.addEventListener('click', () => {
                        view =
                            (btn.dataset
                                .previewView as FontPreviewCompareView) ?? view;
                        update();
                    });
                });
        }
    };
    update();
}

export function renderFontPreviewCard(
    options: FontPreviewCardOptions
): HTMLDivElement {
    let view: FontPreviewCompareView =
        options.initialView ?? defaultCompareView();
    const card = document.createElement('div');
    card.className = 'font-diff-summary-card font-preview-card';
    card.dataset.fontPreviewCard = 'true';

    const render = () => {
        card.innerHTML = `
            <div class="font-diff-summary-title-row">
                <span class="font-diff-summary-title">${escapeHtml(options.caption || 'Font preview')}</span>
                <div class="font-preview-card-controls">
                    ${options.hasBeforeAfter ? renderViewSwitcherHtml(view) : ''}
                </div>
            </div>
            <div class="font-preview-card-stage" role="button" tabindex="0" title="Click to enlarge" aria-label="${escapeHtml(`Enlarge ${options.caption || 'Font preview'}`)}">
                ${renderSvgStageHtml(options.svg, options.beforeSvg, view, options.hasBeforeAfter)}
            </div>
        `;
        card.querySelectorAll<HTMLButtonElement>('[data-preview-view]').forEach(
            (btn) => {
                btn.addEventListener('click', () => {
                    view =
                        (btn.dataset.previewView as FontPreviewCompareView) ??
                        view;
                    render();
                });
            }
        );
        const stage = card.querySelector<HTMLElement>(
            '.font-preview-card-stage'
        );
        const open = () =>
            openFontPreviewLightbox({ ...options, initialView: view });
        stage?.addEventListener('click', open);
        stage?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                open();
            }
        });
    };
    render();
    return card;
}
