const MIN_VIEW_WIDTH = 600;
const MAX_VIEW_WIDTH = 1200;
const MIN_SIDEBAR_WIDTH = 100;
const MAX_SIDEBAR_WIDTH = 200;

const handles = new WeakMap<HTMLElement, ResizeObserver>();

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function lerp(min: number, max: number, ratio: number): number {
    return min + (max - min) * ratio;
}

const SIDEBAR_CSS_VARS: ReadonlyArray<readonly [string, number, number]> = [
    ['--top-row-sidebar-width', MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH],
    ['--top-row-sidebar-padding', 6, 12],
    ['--top-row-sidebar-gap', 4, 12],
    ['--top-row-sidebar-element-gap', 3, 8],
    ['--top-row-sidebar-list-bleed', 6, 12],
    ['--top-row-sidebar-section-title-margin-top', 3, 6],
    ['--top-row-sidebar-item-inline-padding', 6, 12],
    ['--top-row-sidebar-item-block-padding', 3, 5],
    ['--top-row-overview-filter-tree-inset', 4, 9],
    ['--top-row-overview-filter-node-header-inline-padding', 2, 4],
    ['--top-row-overview-filter-node-header-block-padding', 1, 3],
    ['--top-row-overview-filter-node-indent-step', 4, 8],
    ['--top-row-overview-filter-item-inline-padding', 3, 6],
    ['--top-row-overview-filter-item-block-padding', 1, 3],
    ['--top-row-overview-filter-item-base-indent', 4, 8],
    ['--top-row-overview-filter-item-indent-step', 2, 4],
    ['--top-row-overview-filter-count-inline-padding', 3, 5],
    ['--top-row-overview-filter-count-min-width', 16, 20],
    ['--top-row-fontinfo-control-inline-padding', 6, 12],
    ['--top-row-fontinfo-control-block-padding', 3, 6]
];

function applySidebarInterpolation(view: HTMLElement): void {
    const viewWidth = view.getBoundingClientRect().width;
    const ratio = clamp(
        (viewWidth - MIN_VIEW_WIDTH) / (MAX_VIEW_WIDTH - MIN_VIEW_WIDTH),
        0,
        1
    );

    for (const [cssVar, min, max] of SIDEBAR_CSS_VARS) {
        view.style.setProperty(cssVar, `${lerp(min, max, ratio)}px`);
    }
}

export function attachTopRowSidebarInterpolation(
    viewOrId: HTMLElement | string
): void {
    const view =
        typeof viewOrId === 'string'
            ? (document.getElementById(viewOrId) as HTMLElement | null)
            : viewOrId;

    if (!view || handles.has(view)) {
        return;
    }

    applySidebarInterpolation(view);

    const observer = new ResizeObserver(() => {
        applySidebarInterpolation(view);
    });

    observer.observe(view);
    handles.set(view, observer);
}
