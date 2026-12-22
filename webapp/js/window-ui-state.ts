import APP_SETTINGS from './settings';

const TITLE_BAR_PX = 24;
const DOCS_MIN_PX = 200;
const DEFAULT_DOCS_PX = 340;
const COLLAPSE_SLOP_PX = 5;
const SAVE_DEBOUNCE_MS = 200;
const DISABLED_PLUGIN_PREFIX = '-';

export const DEFAULT_WINDOW_UI_STRING = APP_SETTINGS.DEFAULT_WINDOW_UI_STRING;

export type OverviewDisplayMode = 'normal' | 'matrix';
export type PreviewArea = 'small' | 'medium' | 'full';

export type CanvasPluginRecord = {
    id: string;
    params: Record<string, string>;
};

export type WindowUiState = {
    docs: number | null;
    rows: { top: number; bottom: number | null };
    top: [number, number, number];
    bottom: [number, number, number, number] | null;
    filters: string[];
    overviewMode: OverviewDisplayMode;
    overviewSize: number;
    follow: boolean;
    fontinfo: string | null;
    docsPage: string | null;
    historyUnreachable: boolean;
    guides: boolean;
    metrics: boolean;
    deltas: boolean;
    preview: PreviewArea;
    plugins: CanvasPluginRecord[];
    /** Params for plugins that are off. Persisted, but not in the enabled set. */
    disabledPlugins: CanvasPluginRecord[];
    focus: string | null;
};

const DEFAULT_BOTTOM: [number, number, number, number] = [25, 25, 25, 25];
const DEFAULT_OVERVIEW_MODE: OverviewDisplayMode = 'normal';
const DEFAULT_OVERVIEW_SIZE = 2;
const DEFAULT_FOCUS_VIEW_ID = 'view-editor';

const LINKED_WINDOW_QUERY_PARAM = 'linked';

type WindowUiExtras = Omit<WindowUiState, 'docs' | 'rows' | 'top' | 'bottom'>;

/** Non-chrome prefs. Pane splits come only from `DEFAULT_WINDOW_UI_STRING`. */
function extrasDefaults(): WindowUiExtras {
    return {
        filters: [],
        overviewMode: DEFAULT_OVERVIEW_MODE,
        overviewSize: DEFAULT_OVERVIEW_SIZE,
        follow: true,
        fontinfo: null,
        docsPage: null,
        historyUnreachable: false,
        guides: false,
        metrics: false,
        deltas: false,
        preview: 'small',
        plugins: [],
        disabledPlugins: [],
        focus: DEFAULT_FOCUS_VIEW_ID
    };
}

type WindowUiRuntime = {
    loaded: boolean;
    applying: boolean;
    layoutApplied: boolean;
    slot: string | null;
    state: WindowUiState;
    lastDocsPercent: number | null;
    lastBottom: [number, number, number, number] | null;
    saveTimer: number | null;
};

function createRuntime(): WindowUiRuntime {
    return {
        loaded: false,
        applying: false,
        layoutApplied: false,
        slot: null,
        state: null as unknown as WindowUiState,
        lastDocsPercent: null,
        lastBottom: null,
        saveTimer: null
    };
}

/**
 * Bootstrap and glyph-overview are separate webpack entries, so this
 * module is evaluated twice. Keep one runtime on window so layout
 * persist cannot wipe overview mode, tile size, or other extras.
 */
function getRuntime(): WindowUiRuntime {
    const existing = window.__windowUiRuntime;
    if (existing) {
        if (existing.layoutApplied == null) {
            existing.layoutApplied = false;
        }
        return existing;
    }
    const created = createRuntime();
    created.state = cloneState(DEFAULT_STATE);
    window.__windowUiRuntime = created;
    return created;
}

function clonePluginRecords(
    records: CanvasPluginRecord[]
): CanvasPluginRecord[] {
    return records.map((plugin) => ({
        id: plugin.id,
        params: { ...plugin.params }
    }));
}

function cloneState(value: WindowUiState): WindowUiState {
    return {
        ...value,
        rows: { ...value.rows },
        top: [...value.top],
        bottom: value.bottom ? [...value.bottom] : null,
        filters: [...(value.filters || [])],
        plugins: clonePluginRecords(value.plugins),
        disabledPlugins: clonePluginRecords(value.disabledPlugins || [])
    };
}

function pluginRecordsToMap(
    records: CanvasPluginRecord[]
): Map<string, Record<string, string>> {
    const map = new Map<string, Record<string, string>>();
    for (const plugin of records) {
        map.set(plugin.id, { ...plugin.params });
    }
    return map;
}

export function getWindowUiSlot(): string {
    const role = window.windowRole;
    if (role && role.linkedOrdinal !== null) {
        return String(role.linkedOrdinal);
    }
    const linked = Number.parseInt(
        new URLSearchParams(window.location.search).get(
            LINKED_WINDOW_QUERY_PARAM
        ) || '',
        10
    );
    if (Number.isFinite(linked) && linked > 0) {
        return String(linked);
    }
    return 'main';
}

const COLLAPSED_FLEX = `0 0 ${TITLE_BAR_PX}px`;

/** Direct pane children only — nested `.view` nodes are not layout slots. */
export function getDirectRowViews(row: HTMLElement): HTMLElement[] {
    return Array.from(row.querySelectorAll(':scope > .view')) as HTMLElement[];
}

function isCollapsedFlex(flex: string): boolean {
    return /^\s*0\s+0\s+/.test(flex);
}

function parseFlexGrow(flex: string): number | null {
    const match = flex.trim().match(/^(-?\d+(?:\.\d+)?)/);
    if (!match) {
        return null;
    }
    const value = Number.parseFloat(match[1]);
    return Number.isFinite(value) ? value : null;
}

/**
 * Width-collapsed chrome tab (top row only). Bottom panes never
 * width-collapse. Open flex wins over a leftover `collapsed-width` class.
 * Unlaid-out `offsetWidth === 0` is not collapsed.
 */
export function isViewWidthCollapsed(view: HTMLElement): boolean {
    if (view.closest('.bottom-row')) {
        return false;
    }
    if (isCollapsedFlex(view.style.flex)) {
        return true;
    }
    const grow = parseFlexGrow(view.style.flex);
    if (grow != null && grow > 0) {
        return false;
    }
    const width = view.offsetWidth;
    if (width > TITLE_BAR_PX + COLLAPSE_SLOP_PX) {
        return false;
    }
    if (view.classList.contains('collapsed-width')) {
        return true;
    }
    if (width <= 0) {
        return false;
    }
    return width <= TITLE_BAR_PX + COLLAPSE_SLOP_PX;
}

function rowHasUnlaidOpenView(views: HTMLElement[]): boolean {
    return views.some(
        (view) => view.offsetWidth <= 0 && !isViewWidthCollapsed(view)
    );
}

function percentsFromWeights(weights: number[]): number[] {
    const total = weights.reduce(
        (sum, weight) => sum + (weight > 0 ? weight : 0),
        0
    );
    if (total <= 0) {
        return weights.map(() => 0);
    }
    return renormalizePercents(
        weights.map((weight) => (weight <= 0 ? 0 : (weight / total) * 100))
    );
}

function widthSharesFromViews(
    views: HTMLElement[],
    previous: number[]
): number[] {
    if (views.length === 0) {
        return previous;
    }
    if (rowHasUnlaidOpenView(views)) {
        return previous;
    }
    const next = percentsFromWeights(
        views.map((view) =>
            isViewWidthCollapsed(view) ? 0 : Math.max(view.offsetWidth, 1)
        )
    );
    if (next.every((value) => value <= 0)) {
        return previous;
    }
    return next;
}

export function renormalizePercents(values: number[]): number[] {
    const rounded = values.map((value) =>
        value <= 0 ? 0 : Math.max(0, Math.round(value))
    );
    const openIndexes: number[] = [];
    rounded.forEach((value, index) => {
        if (value > 0) {
            openIndexes.push(index);
        }
    });
    if (openIndexes.length === 0) {
        return rounded;
    }
    const sum = openIndexes.reduce((total, index) => total + rounded[index], 0);
    rounded[openIndexes[openIndexes.length - 1]] += 100 - sum;
    return rounded;
}

function parseClosedOrInt(raw: string): number | null {
    if (raw === '-' || raw === '') {
        return null;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
}

function clampOpenPercent(value: number): number {
    return Math.min(100, Math.max(1, value));
}

function coerceShareList(values: number[]): number[] {
    if (values.some((value) => value > 100)) {
        return percentsFromWeights(values);
    }
    return renormalizePercents(values);
}

let defaultWindowUiState: WindowUiState | null = null;

function coerceTopShares(values: number[]): [number, number, number] {
    const next = coerceShareList(values);
    if (next.every((value) => value <= 0)) {
        return defaultWindowUiState
            ? [...defaultWindowUiState.top]
            : ([0, 0, 0] as [number, number, number]);
    }
    return next as [number, number, number];
}

function coerceBottomShares(
    values: number[]
): [number, number, number, number] {
    const next = coerceShareList(values);
    if (next.some((value) => value <= 0)) {
        return [...DEFAULT_BOTTOM];
    }
    return next as [number, number, number, number];
}

export function parseOverviewDisplayMode(
    raw: string | null | undefined
): OverviewDisplayMode {
    if (raw === 'matrix' || raw === 'grid') {
        return 'matrix';
    }
    return 'normal';
}

export function parsePreviewArea(raw: string | null | undefined): PreviewArea {
    if (raw === 'medium' || raw === 'full') {
        return raw;
    }
    return 'small';
}

function encodePluginToken(value: string): string {
    return /[,;+:%]/.test(value) ? encodeURIComponent(value) : value;
}

function safeDecodeURIComponent(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function encodePlugins(plugins: CanvasPluginRecord[]): string {
    return plugins
        .map((plugin) =>
            [
                encodePluginToken(plugin.id),
                ...Object.entries(plugin.params).map(
                    ([key, value]) =>
                        `${encodePluginToken(key)}:${encodePluginToken(value)}`
                )
            ].join('+')
        )
        .join(',');
}

export function decodePlugins(raw: string): CanvasPluginRecord[] {
    if (!raw) return [];
    const plugins: CanvasPluginRecord[] = [];
    for (const record of raw.split(',')) {
        if (!record) continue;
        const bits = record.split('+');
        const id = safeDecodeURIComponent(bits[0] || '');
        if (!id) continue;
        const params: Record<string, string> = {};
        for (const bit of bits.slice(1)) {
            const colon = bit.indexOf(':');
            if (colon <= 0) continue;
            const key = safeDecodeURIComponent(bit.slice(0, colon));
            if (key) params[key] = safeDecodeURIComponent(bit.slice(colon + 1));
        }
        plugins.push({ id, params });
    }
    return plugins;
}

function splitEncodedPluginRecords(records: CanvasPluginRecord[]): {
    enabled: CanvasPluginRecord[];
    disabled: CanvasPluginRecord[];
} {
    const enabled: CanvasPluginRecord[] = [];
    const disabled: CanvasPluginRecord[] = [];
    for (const plugin of records) {
        if (plugin.id.startsWith(DISABLED_PLUGIN_PREFIX)) {
            const id = plugin.id.slice(DISABLED_PLUGIN_PREFIX.length);
            if (id) {
                disabled.push({ id, params: plugin.params });
            }
            continue;
        }
        enabled.push(plugin);
    }
    return { enabled, disabled };
}

function pluginsFieldRecords(ui: WindowUiState): CanvasPluginRecord[] {
    const disabled = (ui.disabledPlugins || [])
        .filter((plugin) => Object.keys(plugin.params).length > 0)
        .map((plugin) => ({
            id: `${DISABLED_PLUGIN_PREFIX}${plugin.id}`,
            params: plugin.params
        }));
    return [...ui.plugins, ...disabled];
}

function encodeFilterList(filters: string[]): string {
    return filters.filter(Boolean).map(encodeURIComponent).join(',');
}

function decodeFilterList(raw: string): string[] {
    return raw
        ? raw.split(',').filter(Boolean).map(safeDecodeURIComponent)
        : [];
}

function parseIntTuple(raw: string, length: number): number[] {
    const parts = raw.split(',').map((part) => {
        const parsed = Number.parseInt(part, 10);
        return Number.isFinite(parsed) ? parsed : 0;
    });
    while (parts.length < length) parts.push(0);
    return parts.slice(0, length);
}

const OPT_IN_BOOL_FLAGS = [
    'historyUnreachable',
    'guides',
    'metrics',
    'deltas'
] as const;

export function encodeWindowUi(ui: WindowUiState): string {
    const parts = [
        'v1',
        ui.docs == null ? 'docs=-' : `docs=${Math.round(ui.docs)}`
    ];
    if (ui.rows.bottom == null) {
        parts.push('rows=100,-');
    } else {
        const rows = renormalizePercents([ui.rows.top, ui.rows.bottom]);
        parts.push(`rows=${rows[0]},${rows[1]}`);
    }
    parts.push(`top=${renormalizePercents([...ui.top]).join(',')}`);
    const bottom = ui.bottom ?? getRuntime().lastBottom;
    if (bottom)
        parts.push(`bottom=${renormalizePercents([...bottom]).join(',')}`);
    if (ui.filters.length > 0)
        parts.push(`filter=${encodeFilterList(ui.filters)}`);
    if (
        ui.overviewMode !== DEFAULT_OVERVIEW_MODE ||
        ui.overviewSize !== DEFAULT_OVERVIEW_SIZE
    ) {
        parts.push(`overview=${ui.overviewMode},${ui.overviewSize}`);
    }
    if (!ui.follow) parts.push('follow=0');
    if (ui.fontinfo && ui.fontinfo !== 'names')
        parts.push(`fontinfo=${ui.fontinfo}`);
    if (ui.docsPage) parts.push(`docsPage=${ui.docsPage}`);
    for (const flag of OPT_IN_BOOL_FLAGS) {
        if (ui[flag]) parts.push(`${flag}=1`);
    }
    if (ui.preview !== 'small') parts.push(`preview=${ui.preview}`);
    const pluginRecords = pluginsFieldRecords(ui);
    if (pluginRecords.length > 0)
        parts.push(`plugins=${encodePlugins(pluginRecords)}`);
    if (ui.focus && ui.focus !== DEFAULT_FOCUS_VIEW_ID)
        parts.push(`focus=${ui.focus}`);
    return parts.join(';');
}

function parseWindowUi(raw: string): WindowUiState | null {
    if (!raw.startsWith('v1;')) return null;
    const fields = new Map<string, string>();
    for (const part of raw.split(';').slice(1)) {
        const eq = part.indexOf('=');
        if (eq <= 0) return null;
        fields.set(part.slice(0, eq), part.slice(eq + 1));
    }
    if (!fields.has('docs') || !fields.has('rows') || !fields.has('top')) {
        return null;
    }

    const rawDocs = parseClosedOrInt(fields.get('docs') || '-');
    const docs = rawDocs == null ? null : clampOpenPercent(rawDocs);

    const rowParts = (fields.get('rows') || '').split(',');
    const rowTop = Number.parseInt(rowParts[0] || '100', 10);
    const rowBottom = parseClosedOrInt(rowParts[1] || '-');
    let rows: WindowUiState['rows'];
    if (rowBottom == null) {
        rows = { top: 100, bottom: null };
    } else {
        const shares = coerceShareList([
            Number.isFinite(rowTop) ? rowTop : 100,
            rowBottom
        ]);
        rows = { top: shares[0], bottom: shares[1] };
    }

    const top = coerceTopShares(parseIntTuple(fields.get('top') || '', 3));
    const bottom = fields.has('bottom')
        ? coerceBottomShares(parseIntTuple(fields.get('bottom') || '', 4))
        : null;

    const next: WindowUiState = {
        ...extrasDefaults(),
        docs,
        rows,
        top,
        bottom
    };
    next.filters = decodeFilterList(fields.get('filter') || '');

    const overview = fields.get('overview');
    if (overview) {
        const [modeRaw, sizeRaw] = overview.split(',');
        next.overviewMode = parseOverviewDisplayMode(modeRaw);
        const size = Number.parseInt(
            sizeRaw || String(DEFAULT_OVERVIEW_SIZE),
            10
        );
        next.overviewSize = Number.isFinite(size)
            ? Math.min(10, Math.max(0, size))
            : DEFAULT_OVERVIEW_SIZE;
    }

    if (fields.has('follow')) next.follow = fields.get('follow') === '1';
    next.fontinfo = fields.get('fontinfo') || null;
    next.docsPage = fields.get('docsPage') || null;
    for (const flag of OPT_IN_BOOL_FLAGS) {
        if (fields.has(flag)) next[flag] = fields.get(flag) === '1';
    }
    if (fields.has('preview'))
        next.preview = parsePreviewArea(fields.get('preview'));
    if (fields.has('plugins')) {
        const split = splitEncodedPluginRecords(
            decodePlugins(fields.get('plugins') || '')
        );
        next.plugins = split.enabled;
        next.disabledPlugins = split.disabled;
    }
    if (fields.has('focus')) next.focus = fields.get('focus') || null;
    return next;
}

const parsedDefaultState = parseWindowUi(DEFAULT_WINDOW_UI_STRING);
if (!parsedDefaultState) {
    throw new Error('DEFAULT_WINDOW_UI_STRING is not a valid v1 chrome string');
}
const DEFAULT_STATE: WindowUiState = parsedDefaultState;
defaultWindowUiState = DEFAULT_STATE;

export function decodeWindowUi(raw: string | null | undefined): WindowUiState {
    if (!raw || typeof raw !== 'string') {
        return cloneState(DEFAULT_STATE);
    }
    return parseWindowUi(raw) ?? cloneState(DEFAULT_STATE);
}

function viewportWidth(): number {
    return window.innerWidth || document.documentElement.clientWidth || 1;
}

function pxToDocsPercent(px: number): number {
    return clampOpenPercent(Math.round((px / viewportWidth()) * 100));
}

function loadSlotIntoRuntime(rt: WindowUiRuntime, slot: string): WindowUiState {
    /**
     * Compact v1 chrome layout and window-local UI prefs for this window slot
     * (`main` or a linked ordinal).
     */
    const existing = localStorage.getItem(`windowUi.${slot}`);
    if (existing) {
        rt.state = decodeWindowUi(existing);
        if (rt.state.docs != null) {
            rt.lastDocsPercent = rt.state.docs;
        }
        if (rt.state.bottom) {
            rt.lastBottom = [...rt.state.bottom];
        }
        return rt.state;
    }

    rt.state = cloneState(DEFAULT_STATE);
    localStorage.setItem(`windowUi.${slot}`, DEFAULT_WINDOW_UI_STRING);
    return rt.state;
}

export function ensureWindowUiLoaded(): WindowUiState {
    const rt = getRuntime();
    const slot = getWindowUiSlot();
    if (rt.loaded && rt.slot === slot) {
        return rt.state;
    }
    const previousSlot = rt.slot;
    rt.loaded = true;
    rt.slot = slot;
    const state = loadSlotIntoRuntime(rt, slot);
    if (document.getElementById('app-shell')) {
        applyWindowUi(state);
    } else if (previousSlot != null && previousSlot !== slot) {
        rt.layoutApplied = false;
    }
    return state;
}

function persistWindowUi(): void {
    const rt = getRuntime();
    ensureWindowUiLoaded();
    const slot = rt.slot ?? getWindowUiSlot();
    localStorage.setItem(`windowUi.${slot}`, encodeWindowUi(rt.state));
}

function scheduleSave(): void {
    const rt = getRuntime();
    if (rt.applying) {
        return;
    }
    if (rt.saveTimer != null) {
        window.clearTimeout(rt.saveTimer);
    }
    rt.saveTimer = window.setTimeout(() => {
        rt.saveTimer = null;
        persistWindowUi();
    }, SAVE_DEBOUNCE_MS);
}

export function flushSaveWindowUi(): void {
    const rt = getRuntime();
    if (rt.saveTimer != null) {
        window.clearTimeout(rt.saveTimer);
        rt.saveTimer = null;
    }
    persistWindowUi();
}

export function getWindowUiState(): WindowUiState {
    return ensureWindowUiLoaded();
}

export function captureWindowUiFromDom(): WindowUiState {
    ensureWindowUiLoaded();
    const rt = getRuntime();
    if (!rt.layoutApplied) {
        return rt.state;
    }
    const state = rt.state;
    const shell = document.getElementById('app-shell');
    const docs = document.getElementById('view-docs');
    const topRow = document.querySelector('.top-row') as HTMLElement | null;
    const bottomRow = document.querySelector(
        '.bottom-row'
    ) as HTMLElement | null;

    if (shell && docs) {
        if (shell.classList.contains('docs-open')) {
            const percent = pxToDocsPercent(
                Math.max(DOCS_MIN_PX, docs.offsetWidth || DEFAULT_DOCS_PX)
            );
            state.docs = percent;
            rt.lastDocsPercent = percent;
        } else {
            state.docs = null;
        }
    }

    if (topRow && bottomRow) {
        const topHeight = topRow.offsetHeight;
        const bottomHeight = bottomRow.offsetHeight;
        const bottomClosed =
            bottomHeight > 0 && bottomHeight <= TITLE_BAR_PX + COLLAPSE_SLOP_PX;
        if (bottomClosed) {
            state.rows = { top: 100, bottom: null };
        } else if (topHeight > 0 && bottomHeight > 0) {
            const rows = percentsFromWeights([topHeight, bottomHeight]);
            state.rows = { top: rows[0], bottom: rows[1] };
        }
    }

    if (topRow) {
        const views = getDirectRowViews(topRow);
        if (views.length >= 3) {
            state.top = widthSharesFromViews(views.slice(0, 3), [
                ...state.top
            ]) as [number, number, number];
        }
    }

    if (bottomRow && state.rows.bottom != null) {
        const views = getDirectRowViews(bottomRow);
        if (views.length >= 4) {
            state.bottom = widthSharesFromViews(views.slice(0, 4), [
                ...(state.bottom || rt.lastBottom || DEFAULT_BOTTOM)
            ]) as [number, number, number, number];
            rt.lastBottom = [...state.bottom];
        }
    }

    return state;
}

function docsPercentToPx(percent: number, shell: HTMLElement | null): number {
    const width = shell?.clientWidth || viewportWidth();
    return Math.max(DOCS_MIN_PX, Math.round((percent / 100) * width));
}

function applyRowFlex(
    views: HTMLElement[],
    percents: number[],
    allowCollapse: boolean
): void {
    const shares = allowCollapse ? percents : coerceBottomShares(percents);
    shares.forEach((percent, index) => {
        const view = views[index];
        if (!view) return;
        if (allowCollapse && percent <= 0) {
            view.style.flex = COLLAPSED_FLEX;
            view.classList.add('collapsed-width');
            view.classList.remove('collapsed');
            return;
        }
        view.style.flex = `${percent} 1 0%`;
        view.classList.remove('collapsed-width', 'collapsed');
    });
}

export function applyWindowUi(
    ui: WindowUiState = ensureWindowUiLoaded()
): void {
    const rt = getRuntime();
    rt.applying = true;
    rt.state = cloneState(ui);
    try {
        const shell = document.getElementById('app-shell');
        const docs = document.getElementById('view-docs');
        if (shell && docs) {
            if (ui.docs == null) {
                docs.style.flex = '0 0 0px';
                shell.classList.remove('docs-open');
                docs.setAttribute('aria-hidden', 'true');
            } else {
                docs.style.flex = `0 0 ${docsPercentToPx(ui.docs, shell)}px`;
                shell.classList.add('docs-open');
                docs.setAttribute('aria-hidden', 'false');
                rt.lastDocsPercent = ui.docs;
            }
        }

        const topRow = document.querySelector<HTMLElement>('.top-row');
        const bottomRow = document.querySelector<HTMLElement>('.bottom-row');
        if (topRow && bottomRow) {
            if (ui.rows.bottom == null) {
                topRow.style.flex = '1';
                bottomRow.style.flex = COLLAPSED_FLEX;
            } else {
                topRow.style.flex = `${ui.rows.top / 100}`;
                bottomRow.style.flex = `${ui.rows.bottom / 100}`;
            }
        }

        if (topRow) applyRowFlex(getDirectRowViews(topRow), ui.top, true);
        if (bottomRow) {
            applyRowFlex(
                getDirectRowViews(bottomRow),
                ui.bottom ?? rt.lastBottom ?? DEFAULT_BOTTOM,
                false
            );
        }

        window.resizableViews?.syncCollapsedStatesAfterLayoutRestore();
        if (shell || topRow) rt.layoutApplied = true;
    } finally {
        rt.applying = false;
    }
}

export function applyDefaultWindowUi(): void {
    applyWindowUi(cloneState(DEFAULT_STATE));
    persistWindowUi();
}

export function saveWindowUiFromDom(): void {
    captureWindowUiFromDom();
    persistWindowUi();
}

function mutate(patch: Partial<WindowUiState>): void {
    ensureWindowUiLoaded();
    Object.assign(getRuntime().state, patch);
    scheduleSave();
}

export const getGlyphFilterIds = (): string[] => [
    ...ensureWindowUiLoaded().filters
];
export const setGlyphFilterIds = (ids: string[]): void =>
    mutate({ filters: [...new Set(ids.filter(Boolean))] });

export const getOverviewDisplayMode = (): OverviewDisplayMode =>
    ensureWindowUiLoaded().overviewMode;
export const setOverviewDisplayMode = (mode: string): void =>
    mutate({ overviewMode: parseOverviewDisplayMode(mode) });

export const getOverviewSize = (): number =>
    ensureWindowUiLoaded().overviewSize;
export const setOverviewSize = (size: number): void =>
    mutate({
        overviewSize: Number.isFinite(size)
            ? Math.min(10, Math.max(0, Math.round(size)))
            : DEFAULT_OVERVIEW_SIZE
    });

export const isOverviewFollowEnabled = (): boolean =>
    ensureWindowUiLoaded().follow;
export const setOverviewFollowEnabled = (enabled: boolean): void =>
    mutate({ follow: enabled });

export const getFontInfoSection = (): string | null =>
    ensureWindowUiLoaded().fontinfo;
export const setFontInfoSection = (section: string): void =>
    mutate({ fontinfo: section || null });

export const isHistoryUnreachableEnabled = (): boolean =>
    ensureWindowUiLoaded().historyUnreachable;
export const setHistoryUnreachableEnabled = (enabled: boolean): void =>
    mutate({ historyUnreachable: enabled });

export const isGuidelinesVisible = (): boolean => ensureWindowUiLoaded().guides;
export const setGuidelinesVisible = (visible: boolean): void =>
    mutate({ guides: visible });

export const isShowAllMetricsEnabled = (): boolean =>
    ensureWindowUiLoaded().metrics;
export const setShowAllMetricsEnabled = (enabled: boolean): void =>
    mutate({ metrics: enabled });

export const isInterpolationDeltasVisible = (): boolean =>
    ensureWindowUiLoaded().deltas;
export const setInterpolationDeltasVisible = (enabled: boolean): void =>
    mutate({ deltas: enabled });

export const getPreviewArea = (): PreviewArea => ensureWindowUiLoaded().preview;
export const setPreviewAreaPreference = (area: PreviewArea): void =>
    mutate({ preview: parsePreviewArea(area) });

export const getFocusViewId = (): string | null => ensureWindowUiLoaded().focus;
export const setFocusViewId = (viewId: string | null): void =>
    mutate({ focus: viewId });

export const getDocsPageId = (): string | null =>
    ensureWindowUiLoaded().docsPage;
export const setDocsPageId = (id: string): void => mutate({ docsPage: id });

export const isDocsOpen = (): boolean => ensureWindowUiLoaded().docs != null;

export function getDocsWidthPx(): number {
    ensureWindowUiLoaded();
    const rt = getRuntime();
    const percent = rt.state.docs ?? rt.lastDocsPercent;
    return percent == null
        ? DEFAULT_DOCS_PX
        : docsPercentToPx(percent, document.getElementById('app-shell'));
}

export const getEnabledCanvasPluginIds = (): string[] =>
    ensureWindowUiLoaded().plugins.map((plugin) => plugin.id);

export function setEnabledCanvasPluginIds(ids: string[]): void {
    ensureWindowUiLoaded();
    const state = getRuntime().state;
    const enabled = new Set(ids);
    const currentById = pluginRecordsToMap(state.plugins);
    const disabledById = pluginRecordsToMap(state.disabledPlugins);
    for (const id of currentById.keys()) {
        if (!enabled.has(id)) {
            disabledById.set(id, {
                ...(disabledById.get(id) || {}),
                ...(currentById.get(id) || {})
            });
        }
    }
    state.plugins = ids.map((id) => ({
        id,
        params: {
            ...(disabledById.get(id) || {}),
            ...(currentById.get(id) || {})
        }
    }));
    for (const id of ids) {
        disabledById.delete(id);
    }
    state.disabledPlugins = [...disabledById.entries()].map(([id, params]) => ({
        id,
        params
    }));
    scheduleSave();
}

export function getCanvasPluginParam(
    className: string,
    paramId: string
): string | null {
    const state = ensureWindowUiLoaded();
    for (const plugin of [...state.plugins, ...state.disabledPlugins]) {
        if (plugin.id === className && paramId in plugin.params) {
            return plugin.params[paramId];
        }
    }
    return null;
}

export function setCanvasPluginParam(
    className: string,
    paramId: string,
    value: string
): void {
    ensureWindowUiLoaded();
    const state = getRuntime().state;
    const plugin = state.plugins.find((entry) => entry.id === className);
    if (plugin) {
        plugin.params[paramId] = value;
        scheduleSave();
        return;
    }
    const disabled = state.disabledPlugins.find(
        (entry) => entry.id === className
    );
    if (disabled) {
        disabled.params[paramId] = value;
    } else {
        state.disabledPlugins.push({
            id: className,
            params: { [paramId]: value }
        });
    }
    scheduleSave();
}

const windowUiApi = {
    getCanvasPluginParam,
    setCanvasPluginParam,
    getEnabledCanvasPluginIds,
    setEnabledCanvasPluginIds,
    getState: getWindowUiState,
    save: saveWindowUiFromDom,
    apply: applyWindowUi
};

declare global {
    interface Window {
        windowUi: typeof windowUiApi;
        __windowUiRuntime?: WindowUiRuntime;
    }
}

window.windowUi = windowUiApi;
ensureWindowUiLoaded();

export function setPreviewArea(area: PreviewArea): void {
    const next = parsePreviewArea(area);
    setPreviewAreaPreference(next);
    window.dispatchEvent(
        new CustomEvent('editorPreviewAreaChanged', { detail: { area: next } })
    );
}
export function setShowAllMetricsPref(enabled: boolean): void {
    setShowAllMetricsEnabled(enabled);
    window.dispatchEvent(
        new CustomEvent('showAllMetricsChanged', { detail: { enabled } })
    );
}
export function toggleShowAllMetricsEnabled(): boolean {
    const next = !isShowAllMetricsEnabled();
    setShowAllMetricsPref(next);
    return next;
}
export function setInterpolationDeltasPref(enabled: boolean): void {
    setInterpolationDeltasVisible(enabled);
    window.dispatchEvent(
        new CustomEvent('interpolationDeltasChanged', { detail: { enabled } })
    );
}
export function toggleInterpolationDeltasVisible(): boolean {
    const next = !isInterpolationDeltasVisible();
    setInterpolationDeltasPref(next);
    return next;
}
export { isOverviewFollowEnabled as isOverviewFollowStackScrollEnabled };
export function setOverviewFollowStackScrollEnabled(enabled: boolean): void {
    setOverviewFollowEnabled(enabled);
    window.dispatchEvent(
        new CustomEvent('overviewFollowStackScrollChanged', {
            detail: { enabled }
        })
    );
}
export function toggleOverviewFollowStackScrollEnabled(): boolean {
    const next = !isOverviewFollowEnabled();
    setOverviewFollowStackScrollEnabled(next);
    return next;
}
