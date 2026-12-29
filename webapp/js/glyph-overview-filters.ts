// Glyph Overview Filters
// Manages hierarchical filter sidebar with Python plugin-based dynamic filters

import type { Instance as TippyInstance } from 'tippy.js';
import 'tippy.js/dist/tippy.css';
import { Logger } from './logger';
import { NativeAdapter } from './file-system-adapter';
import { BrowserFilterStore, browserFilterStore } from './browser-filter-store';
import {
    createFolderSetupCallout,
    isSettingsFolderReadySync
} from './folder-permissions-dialog';
import {
    settingsFolder,
    SETTINGS_FOLDER_PATHS,
    SETTINGS_FOLDER_SOURCE_ID
} from './settings-folder';
import { attachCursorContextMenu } from './tippy-utils';
import {
    buildGlyphFilterLegendGroups,
    sortGlyphFilterGroupNames,
    countGlyphsPerGroup,
    renderGlyphFilterLegend
} from './glyph-filter-legend';
import {
    nextFreeFilterName,
    normalizeFilterName,
    validateFilterName
} from './glyph-filter-names';
import {
    MANAGED_FILE_CHANGED_EVENT,
    cancelManagedFileInternalWrite,
    dispatchManagedFileChanged,
    extractManagedChangedPaths,
    markManagedFileInternalWrite,
    normalizeManagedPath,
    wereAllBasenamesInternalWrites,
    wereAllManagedPathsInternalWrites
} from './managed-file-events';
import type { ManagedFileChangedDetail } from './managed-file-events';
import {
    isGlyphFilterEventType,
    type GlyphFilterChange,
    type GlyphFilterChangeBatch,
    type GlyphFilterEventType
} from './glyph-filter-events';
import { listOverviewGlyphRecords } from './filesystem-plugins/cloud-glyph-catalog';
import {
    dedupeGlyphFilterChanges,
    deriveGlyphFilterChangesFromCommittedEntry,
    type GlyphFilterLifecycleChange
} from './glyph-filter-change-derivation';
import { getGlyphFilterIds, setGlyphFilterIds } from './window-ui-state';
import { filterChatRegistry } from './glyph-filter-chat';
import { showProceedDialog } from './ui/confirm-dialog';
import { glyphDataIndex } from './glyph-data';
import { syncTruncatedTitle } from './ui/escape-html';
import {
    combineGlyphFilterResults,
    nextGlyphFilterSelection,
    type GlyphFilterCombineMode
} from './glyph-filter-selection';
import { QA_CORPUS_READY_EVENT } from './auto-qa/auto-qa-corpus';
import { glyphNamesWithQaIssues } from './auto-qa/auto-qa-matcher';
import { runRustBatchOutlineCompatibilitySummary } from './rust-doc-store';
import {
    BUILTIN_JS_FILTER_KEYWORDS,
    classifyEncodedGlyph,
    createBuiltinFilterDescriptors
} from './glyph-filter-builtins';
import { pyProxyToJs, runHostPythonAsync } from './skills/host-python';
import { withReadOnlyModelGuard } from './read-only-model-guard';

/** Drag data type of a user filter being moved between folders. */
const USER_FILTER_DRAG_TYPE = 'application/x-counterpunch-user-filter';
const USER_FILTER_MAX_FOLDER_DEPTH = 2;

const console = new Logger('GlyphOverviewFilters');

/** Glyph edits that can change that glyph's own Auto QA status. */
const QA_GLYPH_EVENT_TYPES: ReadonlySet<GlyphFilterEventType> = new Set([
    'glyph.unicode.changed',
    'glyph.paths.changed',
    'glyph.components.changed',
    'glyph.component.reference.changed',
    'glyph.anchors.changed',
    'glyph.drawings.changed'
]);

/** Quiet time after the last edit before Auto QA rechecks the whole font. */
const QA_FULL_RECHECK_DELAY_MS = 1500;

const FILTER_PATHS: Record<string, string> = {
    'basic': 'Basic',
    'basic/glyph_categories': 'Encoding',
    'basic/debugging': 'Debugging',
    'categories': 'Categories',
    'scripts': 'Writing Scripts'
};

const FILTER_SECTION_COMBINE: Record<string, GlyphFilterCombineMode> = {
    categories: 'any',
    scripts: 'any'
};

/** Section key of user filters for combining. */
const USER_FILTER_SECTION = 'user';

export interface FilterResult {
    glyph_name: string;
    group?: string; // Single group keyword
    groups?: string[]; // Array of group keywords (for multi-group support)
    color?: string; // Primary resolved hex color (used for display)
    colors?: string[]; // Array of resolved hex colors for all groups
}

export interface GroupDefinition {
    description: string;
    color: string; // Hex color
}

interface GlyphFilterPlugin {
    path: string;
    keyword: string;
    display_name: string;
    instance: any; // Python plugin instance
    eventTypes: GlyphFilterEventType[];
    groups?: Record<string, GroupDefinition>;
    lastResults?: FilterResult[];
    glyphCount?: number;
    hasError?: boolean; // True if last run resulted in an error
    hasNoFilterFunction?: boolean; // True if plugin lacks classify_glyph
    isUserFilter?: boolean; // True if this is a user-defined filter from disk
    /** Leave the sidebar entry out while the filter matches no glyphs. */
    hideWhenEmpty?: boolean;
    unicodeCategories?: ReadonlySet<string>;
    unicodeScripts?: ReadonlySet<string>;
    /** Position within its sidebar folder, before unordered filters. */
    sortOrder?: number;
    /** Group names shown first in the legend, in this order. */
    groupOrder?: readonly string[];
    filePath?: string; // Path to .py file for user filters
    pythonCode?: string; // Source code for user filters
    validationDiagnostic?: string;
    classifications: Map<string, GlyphClassification>;
    sourceLoaded?: boolean;
    sourceNamespace?: string;
    cachedDataVersion?: number;
    cachedOpenGeneration?: number;
}

type FilterPyodide = {
    globals: {
        get?: (name: string) => unknown;
        set: (name: string, value: unknown) => void;
        has?: (name: string) => boolean;
        delete?: (name: string) => void;
    };
    runPython?: (code: string) => unknown;
    _originalRunPython?: (code: string) => unknown;
};

const FILTER_NEEDS_HYDRATION_SENTINEL = '__CP_FILTER_NEEDS_HYDRATION__';

const FILTER_SOURCE_LOAD_USER = [
    'globals()[__glyph_filter_namespace] = {}',
    'exec(__glyph_filter_source, globals()[__glyph_filter_namespace])',
    "if not callable(globals()[__glyph_filter_namespace].get('classify_glyph')):",
    "    raise ValueError('Missing classify_glyph(glyph).')"
].join('\n');

const FILTER_SOURCE_LOAD_INSTANCE = [
    "if not callable(getattr(__glyph_filter_instance, 'classify_glyph', None)):",
    "    raise ValueError('Missing classify_glyph(glyph).')"
].join('\n');

const FILTER_CLASSIFY_BATCH = [
    'if __glyph_filter_is_user:',
    '    _ns = globals()[__glyph_filter_namespace]',
    "    _classify = _ns.get('classify_glyph')",
    'else:',
    "    _classify = getattr(__glyph_filter_instance, 'classify_glyph', None)",
    '_cp_classify_filter_glyphs(__glyph_filter_glyphs, _classify)'
].join('\n');

interface GlyphClassification {
    groups: Array<{ name: string; color: string }>;
    own?: boolean;
}

/** A glyph's writing scripts, and the one it belongs to itself. */
interface GlyphScripts {
    /** Script_Extensions codes, or the Script name; [''] for none. */
    scripts: readonly string[];
    /** Script name, or the name suffix's writing script; '' for none. */
    own: string;
}

interface FilterExecutionResult {
    results: FilterResult[];
    groups: Record<string, GroupDefinition>;
    status: string;
}

interface TreeNode {
    path: string;
    displayName: string;
    children: Map<string, TreeNode>;
    plugins: GlyphFilterPlugin[];
    element?: HTMLElement;
    expanded: boolean;
}

interface RefreshPluginsOptions {
    deferCounts?: boolean;
}

const ALL_GLYPHS_FILTER_KEYWORD = 'com.context.allglyphs';

/** Wait after a new font model before counting filters without the overview. */
const OPEN_RECOUNT_FALLBACK_MS = 3000;

/** A problem in unsaved filter code. `line` is 1-based when known. */
export interface GlyphFilterSourceError {
    kind: 'syntax' | 'contract' | 'runtime' | 'timeout';
    message: string;
    line?: number;
}

export interface GlyphFilterSourceValidation {
    eventTypes: GlyphFilterEventType[];
    /** GROUP_ORDER names; empty when the filter has none. */
    groupOrder: string[];
    errors: GlyphFilterSourceError[];
}

export interface GlyphFilterPreviewGroup {
    name: string;
    /** CSS color; empty when the group has none. */
    color: string;
    count: number;
}

/** Dry run of unsaved filter code on the open font. */
export interface GlyphFilterPreviewResult {
    ok: boolean;
    /** Matching glyphs in font order (overview glyph ids are names). */
    glyphNames: string[];
    results: FilterResult[];
    /** Groups in legend order (GROUP_ORDER, then by name) with glyph counts. */
    groups: GlyphFilterPreviewGroup[];
    eventTypes: GlyphFilterEventType[];
    errors: GlyphFilterSourceError[];
}

/** Namespace keyword for dry runs; never collides with `user.*` filters. */
const PREVIEW_FILTER_KEYWORD = 'preview';

const FILTER_SYNTAX_CHECK = [
    'def _cp_filter_syntax_error(source):',
    '    try:',
    "        compile(source, '<filter>', 'exec')",
    '    except SyntaxError as error:',
    "        return f'{error.lineno or 0}\\n{error.msg}'",
    "    return ''",
    '_cp_filter_syntax_error(__glyph_filter_check_source)'
].join('\n');

/** Empty batch requests a host-owned full cache rebuild. */
const FULL_FILTER_REBUILD_BATCH: GlyphFilterChangeBatch = { changes: [] };

export class GlyphOverviewFilterManager {
    private plugins: GlyphFilterPlugin[] = [];
    private userFilters: GlyphFilterPlugin[] = [];
    private loaded: boolean = false;
    private sidebarContainer: HTMLElement | null = null;
    private groupLegendContainer: HTMLElement | null = null;
    private glyphOverview: any = null;
    private glyphDataCache: {
        key: string;
        categories: Map<string, string>;
        scripts: Map<string, GlyphScripts>;
        catalogCodepoints: Map<string, number[]>;
        overviewRecords: ReturnType<typeof listOverviewGlyphRecords>;
        overviewGlyphs: ReadonlyArray<{ name: string }>;
        hydratedCount: number;
    } | null = null;
    /** Active filters in click order; the last one owns the group legend. */
    private activeFilters: GlyphFilterPlugin[] = [];
    private activeGroupFilters: Set<string> = new Set(); // Selected group keywords for filtering (not colors)
    private selectedGlyphGroups: Set<string> = new Set(); // Groups that selected glyphs belong to
    private groupElements: Map<string, HTMLElement> = new Map(); // Map group keyword to legend element
    private rootNode: TreeNode;
    private userFiltersNode: TreeNode;
    private pendingActiveFilters: string[] = [];
    private readonly USER_FILTERS_PATH = SETTINGS_FOLDER_PATHS.filters;
    private readonly FILTER_TIMEOUT_MS = 5000;
    private fileSystemObserver: any = null; // FileSystemObserver instance
    private observerSupported: boolean = 'FileSystemObserver' in window;
    private tippyInstances: TippyInstance[] = []; // Context menu instances
    private refreshRetryTimer: number | null = null;
    private deferredCountRefreshScheduled: boolean = false;
    private pluginRefreshInFlight: boolean = false;
    private openRecountPending: boolean = false;
    private openGeneration: number = 0;
    private openRecountFallbackTimer: number | null = null;
    private filterWorkChain: Promise<void> = Promise.resolve();
    private inFlightCountRequests: number = 0;
    private userFilterScanGeneration: number = 0;
    private pendingUserFilterChangeRecords: unknown[] = [];
    private pendingUserFilterChangePaths: Set<string> = new Set();
    private userFilterChangeFlushScheduled: boolean = false;
    /** True while discoverUserFilters is running for a queued file change. */
    private userFilterChangeFlushInFlight: boolean = false;
    private managedFileChangeListener: EventListener;
    private glyphCompatibilityByName: Map<string, boolean> = new Map();
    private glyphQaIssuesByName: Map<string, boolean> = new Map();
    private static readonly PYTHON_FILTER_SLICE_BUDGET_MS = 8;
    private static readonly PYTHON_FILTER_INITIAL_BATCH_SIZE = 16;
    private static readonly PYTHON_FILTER_MAX_BATCH_SIZE = 512;
    private qaFullRecheckTimer: ReturnType<typeof setTimeout> | null = null;
    constructor() {
        this.rootNode = this.buildEmptyTree();
        this.userFiltersNode = this.buildUserFiltersTree();
        this.loadActiveState();
        this.managedFileChangeListener = (event: Event) => {
            const detail = (event as CustomEvent<ManagedFileChangedDetail>)
                .detail;
            if (!detail || detail.pluginId !== SETTINGS_FOLDER_SOURCE_ID)
                return;
            const paths = extractManagedChangedPaths(detail);
            if (
                paths.length > 0 &&
                !paths.some((path) => this.isUserFilterPath(path))
            )
                return;
            this.queueUserFilterFileChangeRefresh({
                paths,
                records: detail.records || []
            });
        };
        window.addEventListener(
            MANAGED_FILE_CHANGED_EVENT,
            this.managedFileChangeListener
        );
        window.addEventListener('fontLoaded', () => {
            this.openGeneration += 1;
            this.openRecountPending = true;
        });
        window.addEventListener('fontModelReady', () => {
            this.scheduleOpenRecountFallback();
        });
        window.addEventListener(
            'filteredBooleanCompatibilityUpdated',
            (event: Event) => {
                const glyphNames = (
                    event as CustomEvent<{ glyphNames?: string[] }>
                ).detail?.glyphNames;
                if (!Array.isArray(glyphNames) || glyphNames.length === 0)
                    return;
                void this.enqueueFilterWork(async () => {
                    const changes = this.collectCompatibilityToggleChanges(
                        glyphNames,
                        false
                    );
                    if (!changes.length) return;
                    await this.handleCommittedGlyphFilterBatch({
                        changes: dedupeGlyphFilterChanges(changes)
                    });
                });
            }
        );
        window.addEventListener(QA_CORPUS_READY_EVENT, () => {
            this.scheduleQaFullRecheck();
        });
    }
    /** The filter that owns the group legend and the tile colors. */
    private get activeFilter(): GlyphFilterPlugin | null {
        return this.activeFilters[this.activeFilters.length - 1] ?? null;
    }
    /** Select only `plugin`, or nothing. */
    private set activeFilter(plugin: GlyphFilterPlugin | null) {
        this.activeFilters = plugin ? [plugin] : [];
    }
    private isActive(plugin: GlyphFilterPlugin): boolean {
        return this.activeFilters.includes(plugin);
    }
    private filterId(plugin: GlyphFilterPlugin): string {
        return `${plugin.path}/${plugin.keyword}`;
    }
    private combineMode(plugin: GlyphFilterPlugin): {
        section: string;
        mode: GlyphFilterCombineMode;
    } {
        const section = plugin.isUserFilter
            ? USER_FILTER_SECTION
            : plugin.path.split('/', 1)[0] || '';
        return { section, mode: FILTER_SECTION_COMBINE[section] ?? 'all' };
    }
    /**
     * The overview counts the filters after its first render of a new font
     * (`fontReady`). When an open never gets there, count anyway once the
     * new font model has been installed for a while, so the sidebar doesn't
     * keep empty counts. A later open restarts the wait.
     */
    private scheduleOpenRecountFallback(): void {
        if (this.openRecountFallbackTimer !== null)
            window.clearTimeout(this.openRecountFallbackTimer);
        const generation = this.openGeneration;
        this.openRecountFallbackTimer = window.setTimeout(() => {
            this.openRecountFallbackTimer = null;
            if (
                generation === this.openGeneration &&
                this.loaded &&
                this.openRecountPending &&
                !this.pluginRefreshInFlight &&
                window.currentFontModel
            )
                void this.refreshPlugins({ deferCounts: true });
        }, OPEN_RECOUNT_FALLBACK_MS);
    }
    private enqueueFilterWork(work: () => Promise<void>): Promise<void> {
        const run = this.filterWorkChain.then(work, work);
        this.filterWorkChain = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }
    private normalizeFilterPath(path: string): string {
        return normalizeManagedPath(path);
    }
    private isUserFilterPath(path: string): boolean {
        const normalizedPath = this.normalizeFilterPath(path);
        const filtersRoot = this.normalizeFilterPath(this.USER_FILTERS_PATH);
        return (
            normalizedPath === filtersRoot ||
            normalizedPath.startsWith(`${filtersRoot}/`)
        );
    }
    private isPythonFilterPath(path: string): boolean {
        return this.isUserFilterPath(path) && path.endsWith('.py');
    }
    /**
     * Resolve Filters-root FileSystemObserver records to Settings Folder paths
     * such as `/Filters/foo.py` so they can match internal-write markers from
     * Script Editor saves.
     */
    private resolveFilterObserverRecordPaths(records: unknown[]): string[] {
        const filtersRoot = this.normalizeFilterPath(this.USER_FILTERS_PATH);
        const paths = new Set<string>();
        for (const record of records) {
            if (!record || typeof record !== 'object') continue;
            const changedRecord = record as {
                changedHandle?: { name?: string };
                relativePathComponents?: unknown;
                relativePathMovedFrom?: unknown;
            };
            const relativeComponents = changedRecord.relativePathComponents;
            if (
                Array.isArray(relativeComponents) &&
                relativeComponents.length > 0 &&
                relativeComponents.every(
                    (component) => typeof component === 'string'
                )
            ) {
                paths.add(
                    normalizeManagedPath(
                        `${filtersRoot}/${relativeComponents.join('/')}`
                    )
                );
                continue;
            }
            const name = changedRecord.changedHandle?.name;
            if (typeof name === 'string' && name.trim())
                paths.add(normalizeManagedPath(`${filtersRoot}/${name}`));
            const movedFrom = changedRecord.relativePathMovedFrom;
            if (
                Array.isArray(movedFrom) &&
                movedFrom.length > 0 &&
                movedFrom.every((component) => typeof component === 'string')
            ) {
                paths.add(
                    normalizeManagedPath(
                        `${filtersRoot}/${movedFrom.join('/')}`
                    )
                );
            }
        }
        return [...paths];
    }
    private queueUserFilterFileChangeRefresh({
        paths = [],
        records = []
    }: {
        paths?: string[];
        records?: unknown[];
    }): void {
        let isRelevant = false;
        for (const path of paths) {
            if (this.isUserFilterPath(path)) {
                isRelevant = true;
                this.pendingUserFilterChangePaths.add(
                    this.normalizeFilterPath(path)
                );
            }
        }
        for (const record of records) {
            if (!record || typeof record !== 'object') continue;
            const changedRecord = record as any;
            const changedName = changedRecord.changedHandle?.name || '';
            if (
                changedName.endsWith('.py') ||
                changedRecord.type === 'appeared' ||
                changedRecord.type === 'disappeared' ||
                changedRecord.type === 'moved'
            ) {
                isRelevant = true;
                this.pendingUserFilterChangeRecords.push(record);
            }
        }
        if (!isRelevant) return;
        // Coalesce: if a flush is already scheduled or running, just keep the
        // pending paths/records. A trailing microtask runs after in-flight work.
        if (this.userFilterChangeFlushScheduled) return;
        this.userFilterChangeFlushScheduled = true;
        if (this.userFilterChangeFlushInFlight) return;
        queueMicrotask(() => {
            void this.flushUserFilterFileChangeRefresh();
        });
    }
    private async flushUserFilterFileChangeRefresh(): Promise<void> {
        this.userFilterChangeFlushScheduled = false;
        this.userFilterChangeFlushInFlight = true;
        try {
            // Collect everything that arrives while we are about to refresh,
            // then rediscover once. Overlapping FSO echoes during discovery
            // should not produce a second sidebar reload.
            const records: unknown[] = [];
            const changedPaths = new Set<string>();
            do {
                records.push(...this.pendingUserFilterChangeRecords.splice(0));
                for (const path of this.pendingUserFilterChangePaths)
                    changedPaths.add(path);
                this.pendingUserFilterChangePaths.clear();
                // Yield once so any same-turn observer callbacks can enqueue.
                await Promise.resolve();
            } while (
                this.pendingUserFilterChangeRecords.length > 0 ||
                this.pendingUserFilterChangePaths.size > 0
            );
            await this.applyUserFilterFileChangeRefresh(records, [
                ...changedPaths
            ]);
        } finally {
            this.userFilterChangeFlushInFlight = false;
            if (this.userFilterChangeFlushScheduled) {
                this.userFilterChangeFlushScheduled = false;
                if (
                    this.pendingUserFilterChangeRecords.length > 0 ||
                    this.pendingUserFilterChangePaths.size > 0
                ) {
                    this.userFilterChangeFlushScheduled = true;
                    queueMicrotask(() => {
                        void this.flushUserFilterFileChangeRefresh();
                    });
                }
            }
        }
    }
    private async applyUserFilterFileChangeRefresh(
        records: unknown[],
        changedPaths: string[]
    ): Promise<void> {
        if (!records.length && !changedPaths.length) return;
        const movedPy: { oldName: string; newName: string }[] = [];
        const modifiedPy = new Set<string>();
        for (const record of records) {
            if (!record || typeof record !== 'object') continue;
            const changedRecord = record as any;
            const name = changedRecord.changedHandle?.name || '';
            if (!name.endsWith('.py')) continue;
            if (changedRecord.type === 'moved') {
                const oldPath = changedRecord.relativePathMovedFrom;
                if (oldPath && oldPath.length > 0) {
                    movedPy.push({
                        oldName: oldPath[oldPath.length - 1],
                        newName: name
                    });
                }
            } else if (changedRecord.type === 'modified')
                modifiedPy.add(name.replace(/\.py$/, ''));
        }
        const activeUserFilterKeyword = this.activeFilter?.isUserFilter
            ? this.activeFilter.keyword
            : null;
        const activeUserFilterDisplayName = this.activeFilter?.isUserFilter
            ? this.activeFilter.display_name
            : null;
        const activeUserFilterPath = this.activeFilter?.isUserFilter
            ? this.activeFilter.filePath
            : null;
        let renamedToName: string | null = null;
        if (movedPy.length > 0 && activeUserFilterDisplayName) {
            for (const moved of movedPy) {
                const oldDisplayName = moved.oldName.replace(/\.py$/, '');
                if (activeUserFilterDisplayName === oldDisplayName) {
                    renamedToName = moved.newName.replace(/\.py$/, '');
                    break;
                }
            }
        }
        const activeFilterModifiedByPath =
            !!activeUserFilterPath &&
            changedPaths.some(
                (path) =>
                    this.isPythonFilterPath(path) &&
                    this.normalizeFilterPath(path) ===
                        this.normalizeFilterPath(activeUserFilterPath)
            );
        const activeFilterModifiedByName =
            !!activeUserFilterDisplayName &&
            modifiedPy.has(activeUserFilterDisplayName);
        const activeFilterModified =
            activeFilterModifiedByPath || activeFilterModifiedByName;
        console.log(
            '[GlyphOverviewFilters]',
            'User filter file change detected, refreshing user filters',
            { activeUserFilterKeyword, changedPaths, movedPy }
        );
        await this.discoverUserFilters(true, renamedToName);
        if (
            (renamedToName || activeFilterModified) &&
            this.activeFilter?.isUserFilter
        ) {
            this.invalidatePluginCache(this.activeFilter);
            await this.runFilter(this.activeFilter);
        }
    }
    /**
     * Where user filters live: the Settings Folder, or the browser while
     * none is set up or its access needs renewal (filters made in the tour).
     */
    private filterStore(): NativeAdapter | BrowserFilterStore {
        const adapter = settingsFolder.getAdapter();
        return this.isDiskAdapterLike(adapter) &&
            adapter.hasDirectory() &&
            isSettingsFolderReadySync()
            ? adapter
            : browserFilterStore;
    }
    private isDiskAdapterLike(adapter: unknown): adapter is NativeAdapter {
        if (!adapter || typeof adapter !== 'object') return false;
        const candidate = adapter as {
            hasDirectory?: unknown;
            initialize?: unknown;
            fileExists?: unknown;
            listFilesRecursive?: unknown;
            readFile?: unknown;
        };
        return (
            typeof candidate.hasDirectory === 'function' &&
            typeof candidate.initialize === 'function' &&
            typeof candidate.fileExists === 'function' &&
            typeof candidate.listFilesRecursive === 'function' &&
            typeof candidate.readFile === 'function'
        );
    }
    private createTreeNode(path: string, displayName: string): TreeNode {
        return {
            path,
            displayName,
            children: new Map(),
            plugins: [],
            expanded: true
        };
    }
    /**
     * Build empty tree structure from FILTER_PATHS
     */
    private buildEmptyTree(): TreeNode {
        const root = this.createTreeNode('', 'Filters');
        // Build tree from path definitions
        for (const pathKey of Object.keys(FILTER_PATHS)) {
            const parts = pathKey.split('/');
            let currentNode = root;
            for (let i = 0; i < parts.length; i++) {
                const part = parts[i];
                const fullPath = parts.slice(0, i + 1).join('/');
                if (!currentNode.children.has(part)) {
                    currentNode.children.set(
                        part,
                        this.createTreeNode(
                            fullPath,
                            FILTER_PATHS[fullPath] || part
                        )
                    );
                }
                currentNode = currentNode.children.get(part)!;
            }
        }
        return root;
    }
    /**
     * Build empty tree structure for user filters
     */
    private buildUserFiltersTree(): TreeNode {
        return this.createTreeNode('user', 'User Filters');
    }
    /**
     * Load active filter ids from this window's UI string.
     */
    private loadActiveState(): void {
        this.pendingActiveFilters = getGlyphFilterIds();
    }
    /** Save active filter ids, in click order, on this window slot. */
    private saveActiveState(): void {
        setGlyphFilterIds(
            this.activeFilters.map((plugin) => this.filterId(plugin))
        );
    }
    /**
     * Initialize with sidebar container and glyph overview reference
     */
    initialize(
        sidebarContainer: HTMLElement,
        glyphOverview: any,
        groupLegendContainer?: HTMLElement
    ): void {
        this.sidebarContainer = sidebarContainer;
        this.glyphOverview = glyphOverview;
        this.groupLegendContainer = groupLegendContainer || null;
        // Full name as tooltip on filter names cut off by the sidebar width
        sidebarContainer.addEventListener('mouseover', (event) => {
            const label = (event.target as Element | null)?.closest?.(
                '.glyph-filter-item-label'
            );
            if (label instanceof HTMLElement) syncTruncatedTitle(label);
        });
        // Render initial sidebar structure
        this.renderSidebar();
    }
    /** Main-thread Pyodide already owns package installation. */
    async syncWorkerPackages(packages: string[]): Promise<void> {
        void packages;
    }
    /** Route one committed semantic batch to only subscribed filters. */
    async handleCommittedGlyphFilterBatch(
        batch: GlyphFilterChangeBatch
    ): Promise<void> {
        if (batch.changes.length === 0 || !window.currentFontModel) return;
        this.glyphDataCache = null;
        const changedEventTypes = new Set(batch.changes.map((c) => c.type));
        const subscribedPlugins = this.getAllLoadedPlugins().filter((plugin) =>
            plugin.eventTypes.some((eventType) =>
                changedEventTypes.has(eventType)
            )
        );
        if (subscribedPlugins.length === 0) return;
        const generation = this.openGeneration;
        let sliceStart = performance.now();
        for (const plugin of subscribedPlugins) {
            if (generation !== this.openGeneration) return;
            const changed = await this.applyCommittedChanges(
                plugin,
                batch.changes
            );
            if (generation !== this.openGeneration) return;
            if (!changed) continue;
            this.refreshPluginUi(plugin);
            sliceStart = await this.maybeYieldFilterSlice(sliceStart);
        }
    }
    private refreshPluginUi(plugin: GlyphFilterPlugin): void {
        if (this.isActive(plugin)) this.applyCachedFilterResults(plugin);
        else this.updatePluginCount(plugin);
    }
    private async maybeYieldFilterSlice(sliceStart: number): Promise<number> {
        if (
            performance.now() - sliceStart >=
            GlyphOverviewFilterManager.PYTHON_FILTER_SLICE_BUDGET_MS
        ) {
            await this.yieldToMainThread();
            return performance.now();
        }
        return sliceStart;
    }
    private seedGlyphBooleanState(
        stateByName: Map<string, boolean>,
        readValue: (glyph: any) => boolean
    ): void {
        stateByName.clear();
        const glyphs = window.currentFontModel?.glyphs;
        if (!Array.isArray(glyphs)) return;
        for (const glyph of glyphs) {
            if (typeof glyph?.name === 'string' && glyph.name)
                stateByName.set(glyph.name, readValue(glyph));
        }
    }
    /**
     * Resolve incompatible glyph names for the current font in one Rust pass
     * (only falling back to JS `glyph.isCompatible` for multi-drawing glyphs
     * whose tree contains a subtraction cutter, or when WASM is unavailable).
     */
    private resolveBatchIncompatibleGlyphNames(
        glyphs: ReadonlyArray<{ name: string }>
    ): Set<string> | null {
        const font = window.currentFontModel;
        const docHandle = (
            font as unknown as { _docHandle?: number } | null | undefined
        )?._docHandle;
        if (typeof docHandle !== 'number' || docHandle <= 0) return null;
        const summary = runRustBatchOutlineCompatibilitySummary(docHandle);
        if (!summary) return null;
        const incompatible = new Set<string>(summary.incompatibleGlyphNames);
        if (summary.subtractionGlyphNames.length > 0) {
            const byName = new Map<string, { isCompatible?: unknown }>();
            for (const g of glyphs) {
                byName.set(g.name, g as { isCompatible?: unknown });
            }
            for (const name of summary.subtractionGlyphNames) {
                if (incompatible.has(name)) continue;
                const glyph = byName.get(name) ?? font?.findGlyph?.(name);
                if (glyph && !glyph.isCompatible) {
                    incompatible.add(name);
                }
            }
        }
        return incompatible;
    }
    /** Snapshot every glyph's `isCompatible` without emitting events. */
    seedGlyphCompatibilityState(): void {
        const glyphs = window.currentFontModel?.glyphs;
        if (!Array.isArray(glyphs)) {
            this.glyphCompatibilityByName.clear();
            return;
        }
        const namedGlyphs = glyphs.filter(
            (g) => typeof g?.name === 'string' && g.name.length > 0
        );
        const batchIncompatible =
            namedGlyphs.length > 16
                ? this.resolveBatchIncompatibleGlyphNames(namedGlyphs)
                : null;
        if (batchIncompatible !== null) {
            this.glyphCompatibilityByName.clear();
            for (const glyph of namedGlyphs) {
                this.glyphCompatibilityByName.set(
                    glyph.name,
                    !batchIncompatible.has(glyph.name)
                );
            }
            return;
        }
        this.seedGlyphBooleanState(this.glyphCompatibilityByName, (g) =>
            Boolean(g.isCompatible)
        );
    }
    private getFontGlyphNames(): string[] {
        const glyphs = window.currentFontModel?.glyphs;
        if (!Array.isArray(glyphs)) return [];
        return glyphs
            .map((g: { name?: string }) => g?.name)
            .filter(
                (name: unknown): name is string =>
                    typeof name === 'string' && name.length > 0
            );
    }
    private collectGlyphBooleanToggles(
        glyphNames: Iterable<string> | 'all',
        stateByName: Map<string, boolean>,
        readValue: (glyph: any) => boolean,
        buildChange: (
            glyphName: string,
            value: boolean,
            glyph: any
        ) => GlyphFilterChange
    ): GlyphFilterChange[] {
        const changes: GlyphFilterChange[] = [];
        const font = window.currentFontModel;
        if (!font) return changes;
        const names =
            glyphNames === 'all'
                ? this.getFontGlyphNames()
                : [...new Set(glyphNames)];
        if (glyphNames === 'all' && stateByName.size > 0) {
            const liveNames = new Set(names);
            for (const existing of stateByName.keys()) {
                if (!liveNames.has(existing)) {
                    stateByName.delete(existing);
                }
            }
        }
        for (const glyphName of names) {
            const glyph =
                typeof font.findGlyph === 'function'
                    ? font.findGlyph(glyphName)
                    : Array.isArray(font.glyphs)
                      ? font.glyphs.find(
                            (c: { name?: string }) => c?.name === glyphName
                        )
                      : undefined;
            if (!glyph) {
                stateByName.delete(glyphName);
                continue;
            }
            const nextValue = readValue(glyph);
            const previous = stateByName.get(glyphName);
            stateByName.set(glyphName, nextValue);
            // First observation seeds state only — a toggle requires a prior known value.
            if (previous === undefined || previous === nextValue) continue;
            changes.push(buildChange(glyphName, nextValue, glyph));
        }
        return changes;
    }
    private hasCompatibilitySubscriber(): boolean {
        return this.getAllLoadedPlugins().some((p) =>
            p.eventTypes.includes('glyph.compatibility.changed')
        );
    }
    /** Recheck outline compatibility and emit `glyph.compatibility.changed` on toggles. */
    private collectCompatibilityToggleChanges(
        glyphNames: Iterable<string>,
        recheckAllGlyphs: boolean
    ): GlyphFilterChange[] {
        if (!this.hasCompatibilitySubscriber()) return [];
        return this.collectGlyphBooleanToggles(
            recheckAllGlyphs ? 'all' : glyphNames,
            this.glyphCompatibilityByName,
            (g) => Boolean(g.isCompatible),
            (glyphName, compatible, glyph) => ({
                type: 'glyph.compatibility.changed',
                metadata: {
                    glyphName,
                    compatible,
                    drawingIds: Array.isArray(glyph.drawings)
                        ? glyph.drawings
                              .map((d: { id?: string }) => d?.id)
                              .filter(
                                  (id: unknown): id is string =>
                                      typeof id === 'string' && id.length > 0
                              )
                        : []
                }
            })
        );
    }
    private hasQaSubscriber(): boolean {
        return this.getAllLoadedPlugins().some((p) =>
            p.eventTypes.includes('glyph.qa.changed')
        );
    }
    /** Snapshot every glyph's `hasQaIssues` without emitting events. */
    seedGlyphQaState(): void {
        const font = window.currentFontModel;
        const glyphs = font?.glyphs;
        if (!font || !Array.isArray(glyphs)) {
            this.glyphQaIssuesByName.clear();
            return;
        }
        if (glyphs.length > 16 && typeof font.findGlyph === 'function') {
            const issueNames = glyphNamesWithQaIssues(font);
            this.glyphQaIssuesByName.clear();
            for (const glyph of glyphs) {
                if (typeof glyph?.name === 'string' && glyph.name) {
                    this.glyphQaIssuesByName.set(
                        glyph.name,
                        issueNames.has(glyph.name)
                    );
                }
            }
            return;
        }
        this.seedGlyphBooleanState(this.glyphQaIssuesByName, (g) =>
            Boolean(g.hasQaIssues)
        );
    }
    /** Recheck `hasQaIssues` and emit `glyph.qa.changed` on toggles. */
    collectQaToggleChanges(
        glyphNames: Iterable<string> | 'all'
    ): GlyphFilterChange[] {
        if (!this.hasQaSubscriber()) return [];
        return this.collectGlyphBooleanToggles(
            glyphNames,
            this.glyphQaIssuesByName,
            (g) => Boolean(g.hasQaIssues),
            (glyphName, hasQaIssues) => ({
                type: 'glyph.qa.changed',
                metadata: { glyphName, hasQaIssues }
            })
        );
    }
    /**
     * Corpus labels compare each glyph with its peers in the font, so an
     * edit to one glyph can change another glyph's status. Those rechecks
     * cover the whole font, so they wait until edits pause and run once.
     */
    private scheduleQaFullRecheck(): void {
        if (!this.hasQaSubscriber()) return;
        if (this.qaFullRecheckTimer) clearTimeout(this.qaFullRecheckTimer);
        this.qaFullRecheckTimer = setTimeout(() => {
            this.qaFullRecheckTimer = null;
            void this.enqueueFilterWork(async () => {
                const changes = this.collectQaToggleChanges('all');
                if (changes.length)
                    await this.handleCommittedGlyphFilterBatch({ changes });
            });
        }, QA_FULL_RECHECK_DELAY_MS);
    }
    /**
     * Derive the filter-facing semantic contract from committed change paths.
     * Path classification is delegated to glyph-filter-change-derivation.ts;
     * compatibility events are appended only when `Glyph.isCompatible` toggles.
     */
    async handleCommittedChangeEntries(
        entries: Array<{
            path: string;
            op: string;
            oldValue: unknown;
            newValue: unknown;
        }>
    ): Promise<void> {
        const changes: GlyphFilterChange[] = [];
        const lifecycleChanges: GlyphFilterLifecycleChange[] = [];
        const compatibilityCheckGlyphNames = new Set<string>();
        const qaCheckGlyphNames = new Set<string>();
        let qaPeersMayChange = false;
        let stationsChanged = false;
        for (const entry of entries) {
            const derived = deriveGlyphFilterChangesFromCommittedEntry(entry);
            changes.push(...derived.changes);
            lifecycleChanges.push(...derived.lifecycleChanges);
            for (const change of derived.changes) {
                const glyphName = change.metadata.glyphName;
                if (
                    typeof glyphName === 'string' &&
                    QA_GLYPH_EVENT_TYPES.has(change.type)
                ) {
                    qaCheckGlyphNames.add(glyphName);
                    qaPeersMayChange ||= change.type !== 'glyph.paths.changed';
                }
            }
            if (derived.lifecycleChanges.length || derived.stationsChanged)
                qaPeersMayChange = true;
            for (const glyphName of derived.compatibilityCheckGlyphNames)
                compatibilityCheckGlyphNames.add(glyphName);
            if (derived.stationsChanged) stationsChanged = true;
            for (const lifecycle of derived.lifecycleChanges) {
                if (lifecycle.kind === 'deleted') {
                    this.glyphCompatibilityByName.delete(lifecycle.glyphName);
                    this.glyphQaIssuesByName.delete(lifecycle.glyphName);
                } else if (lifecycle.kind === 'created') {
                    compatibilityCheckGlyphNames.add(lifecycle.glyphName);
                    qaCheckGlyphNames.add(lifecycle.glyphName);
                } else {
                    this.glyphCompatibilityByName.delete(
                        lifecycle.previousGlyphName
                    );
                    this.glyphQaIssuesByName.delete(
                        lifecycle.previousGlyphName
                    );
                    compatibilityCheckGlyphNames.add(lifecycle.glyphName);
                    qaCheckGlyphNames.add(lifecycle.glyphName);
                }
            }
        }
        changes.push(
            ...this.collectCompatibilityToggleChanges(
                compatibilityCheckGlyphNames,
                stationsChanged
            ),
            ...this.collectQaToggleChanges(qaCheckGlyphNames)
        );
        if (qaPeersMayChange) this.scheduleQaFullRecheck();
        await this.applyLifecycleChanges(lifecycleChanges);
        await this.handleCommittedGlyphFilterBatch({
            changes: dedupeGlyphFilterChanges(changes)
        });
    }
    /** Apply host-owned glyph identity maintenance to every loaded filter. */
    private async applyLifecycleChanges(
        lifecycleChanges: readonly GlyphFilterLifecycleChange[]
    ): Promise<void> {
        if (!lifecycleChanges.length || !window.currentFontModel) return;
        this.glyphDataCache = null;
        const generation = this.openGeneration;
        let sliceStart = performance.now();
        for (const plugin of this.getAllLoadedPlugins()) {
            if (generation !== this.openGeneration) return;
            const glyphsToClassify: object[] = [];
            for (const change of lifecycleChanges) {
                if (change.kind === 'deleted') {
                    plugin.classifications.delete(change.glyphName);
                    continue;
                }
                if (change.kind === 'renamed')
                    plugin.classifications.delete(change.previousGlyphName);
                const glyph = window.currentFontModel.findGlyph(
                    change.glyphName
                );
                if (glyph) glyphsToClassify.push(glyph);
            }
            if (glyphsToClassify.length > 0) {
                const cancelled = await this.classifyGlyphsChunked(
                    plugin,
                    glyphsToClassify,
                    () => generation !== this.openGeneration
                );
                if (cancelled) return;
            }
            this.derivePluginResults(plugin);
            this.refreshPluginUi(plugin);
            sliceStart = await this.maybeYieldFilterSlice(sliceStart);
        }
    }
    private getAllLoadedPlugins(): GlyphFilterPlugin[] {
        return [...this.plugins, ...this.userFilters];
    }
    private invalidatePluginCache(
        plugin: GlyphFilterPlugin,
        updateDom: boolean = true
    ): void {
        plugin.classifications.clear();
        plugin.lastResults = undefined;
        plugin.cachedDataVersion = undefined;
        plugin.cachedOpenGeneration = undefined;
        // Keep sourceLoaded so font-open rebuilds reuse already-exec'd Python.
        // Drop the displayed count so the sidebar shows "—" while a reload
        // runs (event-engine batches, font open, file-change re-run).
        plugin.glyphCount = undefined;
        if (updateDom) this.updatePluginCount(plugin);
    }
    private isCatalogOnlyBuiltinPlugin(plugin: GlyphFilterPlugin): boolean {
        return (
            plugin.keyword === ALL_GLYPHS_FILTER_KEYWORD ||
            plugin.keyword === 'com.context.encoded' ||
            plugin.keyword === 'com.context.unencoded' ||
            plugin.unicodeCategories !== undefined ||
            plugin.unicodeScripts !== undefined
        );
    }
    private isLocalSparseFont(): boolean {
        const manager = window.fontManager as
            | {
                  isLocalSparseFont?: () => boolean;
                  usesLocalSparseHydration?: () => boolean;
              }
            | undefined;
        return Boolean(
            manager?.usesLocalSparseHydration?.() ??
            manager?.isLocalSparseFont?.()
        );
    }
    private async ensureLocalSparseGlyphsForPythonFilter(): Promise<void> {
        const manager = window.fontManager as
            | {
                  isLocalSparseFont?: () => boolean;
                  usesLocalSparseHydration?: () => boolean;
                  hydrateAllLocalGlyphs?: () => Promise<void>;
              }
            | undefined;
        if (
            manager?.usesLocalSparseHydration?.() ??
            manager?.isLocalSparseFont?.()
        )
            await manager.hydrateAllLocalGlyphs?.();
    }
    private async ensurePyodideLoaded(): Promise<void> {
        if (typeof window.ensurePyodideReady === 'function')
            await window.ensurePyodideReady();
    }
    private selectFallbackAllGlyphsFilter(
        fallbackToFirst = false
    ): GlyphFilterPlugin | null {
        const filter =
            this.plugins.find((p) => p.keyword === ALL_GLYPHS_FILTER_KEYWORD) ??
            (fallbackToFirst ? this.plugins[0] : undefined);
        if (filter) this.activeFilter = filter;
        return filter ?? null;
    }
    private isBuiltinJsPlugin(plugin: GlyphFilterPlugin): boolean {
        return (
            BUILTIN_JS_FILTER_KEYWORDS.has(plugin.keyword) ||
            plugin.unicodeCategories !== undefined ||
            plugin.unicodeScripts !== undefined
        );
    }
    /**
     * Discover built-in glyph filters in pure JS (no Pyodide required),
     * plus any installed Python glyph filter plugins if Pyodide is already loaded.
     */
    async discoverPlugins(): Promise<void> {
        try {
            console.log('Discovering glyph filter plugins...');
            this.rootNode = this.buildEmptyTree();
            this.plugins = [];
            for (const descriptor of createBuiltinFilterDescriptors()) {
                if (!this.isValidPath(descriptor.path)) continue;
                const plugin: GlyphFilterPlugin = {
                    path: descriptor.path,
                    keyword: descriptor.keyword,
                    display_name: descriptor.display_name,
                    instance: null,
                    groups: {},
                    eventTypes: descriptor.eventTypes,
                    hideWhenEmpty: descriptor.hideWhenEmpty,
                    unicodeCategories: descriptor.unicodeCategories,
                    unicodeScripts: descriptor.unicodeScripts,
                    sortOrder: descriptor.sortOrder,
                    groupOrder: [],
                    classifications: new Map()
                };
                this.plugins.push(plugin);
                const node = this.findNode(plugin.path);
                if (node) node.plugins.push(plugin);
            }
            if (window.pyodide) await this.mergePythonEntryPointPlugins();
            console.log(
                `Discovered ${this.plugins.length} glyph filter plugin(s):`,
                this.plugins.map((p) => p.display_name)
            );
            this.loaded = true;
            // Apply pending active filter if any
            if (this.pendingActiveFilters.length > 0) {
                this.activeFilters = this.pendingActiveFilters
                    .map((fullId) =>
                        this.plugins.find((p) => this.filterId(p) === fullId)
                    )
                    .filter((entry): entry is GlyphFilterPlugin => !!entry);
                this.pendingActiveFilters = [];
            }
            // If no active filter, select "All Glyphs" as default
            if (!this.activeFilter && this.plugins.length > 0)
                this.selectFallbackAllGlyphsFilter(true);
            // Re-render sidebar with plugins
            this.renderSidebar();
            await this.discoverUserFilters();
            if (window.currentFontModel)
                await this.refreshPlugins({ deferCounts: true });
        } catch (error) {
            console.error('Failed to discover plugins:', error);
            this.plugins = [];
        }
    }
    /**
     * Discover any additional third-party Python glyph filter entry points
     * once Pyodide is lazily initialized.
     */
    async discoverPythonPlugins(): Promise<void> {
        if (!window.pyodide) return;
        const added = await this.mergePythonEntryPointPlugins();
        if (added > 0) {
            this.renderSidebar();
            if (window.currentFontModel)
                await this.refreshPlugins({ deferCounts: true });
        }
    }
    private async mergePythonEntryPointPlugins(): Promise<number> {
        if (!window.pyodide) return 0;
        const existingKeywords = new Set(this.plugins.map((p) => p.keyword));
        const pluginsResult = await runHostPythonAsync(`
            import sys
            from importlib.metadata import entry_points
            discovered_plugins = []
            if sys.version_info >= (3, 10):
                eps = entry_points(group='counterpunch_glyphfilter_plugins')
            else:
                eps = entry_points().get('counterpunch_glyphfilter_plugins', [])
            for ep in eps:
                try:
                    plugin_class = ep.load()
                    plugin_instance = plugin_class()
                    discovered_plugins.append({
                        'path': getattr(plugin_instance, 'path', ''),
                        'keyword': getattr(plugin_instance, 'keyword', ep.name),
                        'display_name': getattr(plugin_instance, 'display_name', ep.name),
                        'event_types': list(getattr(plugin_instance, 'event_types', [])),
                        'hide_when_empty': bool(getattr(plugin_instance, 'hide_when_empty', False)),
                        'unicode_categories': list(getattr(plugin_instance, 'unicode_categories', None) or []) or None,
                        'sort_order': getattr(plugin_instance, 'sort_order', None),
                        'unicode_scripts': list(getattr(plugin_instance, 'unicode_scripts', None) or []) or None,
                        'group_order': list(getattr(plugin_instance, 'group_order', None) or []),
                        'instance': plugin_instance
                    })
                except Exception as e:
                    print(f"[GlyphOverviewFilters] Error loading plugin {ep.name}: {e}")
                    import traceback
                    traceback.print_exc()
            discovered_plugins
        `);
        interface RawDiscoveredFilterPlugin {
            path: string;
            keyword: string;
            display_name: string;
            event_types?: unknown;
            hide_when_empty?: unknown;
            unicode_categories?: unknown;
            sort_order?: unknown;
            unicode_scripts?: unknown;
            group_order?: unknown;
            instance?: {
                visible?: () => unknown;
                destroy?: () => void;
            } | null;
        }
        const rawPlugins = pyProxyToJs<RawDiscoveredFilterPlugin[]>(
            pluginsResult,
            { fallback: [] }
        );
        let added = 0;
        for (const rawPlugin of rawPlugins) {
            if (existingKeywords.has(rawPlugin.keyword)) {
                rawPlugin.instance?.destroy?.();
                continue;
            }
            try {
                const instance = rawPlugin.instance;
                if (instance && instance.visible) {
                    const isVisible = instance.visible();
                    if (!isVisible) {
                        instance.destroy?.();
                        continue;
                    }
                }
            } catch (error) {
                console.error(
                    `Error checking visibility for ${rawPlugin.keyword}:`,
                    error
                );
            }
            if (!this.isValidPath(rawPlugin.path)) {
                rawPlugin.instance?.destroy?.();
                continue;
            }
            const eventTypes = Array.isArray(rawPlugin.event_types)
                ? rawPlugin.event_types.filter(
                      (eventType: unknown): eventType is GlyphFilterEventType =>
                          typeof eventType === 'string' &&
                          isGlyphFilterEventType(eventType)
                  )
                : [];
            if (
                eventTypes.length === 0 &&
                rawPlugin.keyword !== ALL_GLYPHS_FILTER_KEYWORD
            ) {
                rawPlugin.instance?.destroy?.();
                continue;
            }
            const plugin: GlyphFilterPlugin = {
                path: rawPlugin.path,
                keyword: rawPlugin.keyword,
                display_name: rawPlugin.display_name,
                instance: rawPlugin.instance ?? null,
                groups: {},
                eventTypes,
                classifications: new Map(),
                hideWhenEmpty: rawPlugin.hide_when_empty === true,
                unicodeCategories: this.stringSet(rawPlugin.unicode_categories),
                unicodeScripts: this.stringSet(rawPlugin.unicode_scripts),
                sortOrder:
                    typeof rawPlugin.sort_order === 'number'
                        ? rawPlugin.sort_order
                        : undefined,
                groupOrder: Array.isArray(rawPlugin.group_order)
                    ? rawPlugin.group_order.filter(
                          (name: unknown): name is string =>
                              typeof name === 'string'
                      )
                    : []
            };
            this.plugins.push(plugin);
            existingKeywords.add(plugin.keyword);
            const node = this.findNode(plugin.path);
            if (node) node.plugins.push(plugin);
            added += 1;
        }
        return added;
    }
    /**
     * Discover user-defined filters from /Filters/ in the Settings Folder
     * @param skipObserverSetup - If true, skip setting up file system observer (used when called from observer callback)
     * @param renamedToDisplayName - If provided, look for filter with this display_name when keyword match fails (for renames)
     */
    async discoverUserFilters(
        skipObserverSetup: boolean = false,
        renamedToDisplayName: string | null = null
    ): Promise<void> {
        return this.enqueueFilterWork(() =>
            this.discoverUserFiltersWork(
                skipObserverSetup,
                renamedToDisplayName
            )
        );
    }
    private async discoverUserFiltersWork(
        skipObserverSetup: boolean = false,
        renamedToDisplayName: string | null = null
    ): Promise<void> {
        const scanGeneration = ++this.userFilterScanGeneration;
        const isCurrentScan = () =>
            scanGeneration === this.userFilterScanGeneration;
        const previousUserFilters = this.userFilters;
        // Reset user filters tree
        this.userFiltersNode = this.buildUserFiltersTree();
        this.userFilters = [];
        // Ensure adapter is initialized (restores directory handle from IndexedDB)
        await settingsFolder.initialize();
        if (!isCurrentScan()) return;
        const candidateAdapter = this.filterStore();
        const adapter =
            candidateAdapter !== browserFilterStore &&
            'checkPermission' in candidateAdapter &&
            typeof candidateAdapter.checkPermission === 'function' &&
            (await candidateAdapter.checkPermission()) !== 'granted'
                ? browserFilterStore
                : candidateAdapter;
        if (!isCurrentScan()) return;
        try {
            // Check if /Filters exists
            const filtersPath = this.USER_FILTERS_PATH;
            const exists = await adapter.fileExists(filtersPath);
            if (!isCurrentScan()) return;
            if (!exists) {
                console.log(`${filtersPath} does not exist`);
                this.renderSidebar();
                return;
            }
            // Scan for .py files recursively (max 3 levels)
            const files = await adapter.listFilesRecursive(filtersPath, 3);
            if (!isCurrentScan()) return;
            const pyFiles = files.filter((f) => f.path.endsWith('.py'));
            console.log(`Found ${pyFiles.length} user filter file(s)`);
            for (const file of pyFiles) {
                // Extract relative path from /Filters/ (used in both
                // success and error paths, so compute it outside try).
                const relativePath = file.path
                    .substring(filtersPath.length + 1)
                    .replace(/\.py$/, '');
                const pathParts = relativePath.split('/');
                const fileName = pathParts.pop()!;
                const folderPath = pathParts.join('/');
                const registerUserFilter = (
                    details: Pick<
                        GlyphFilterPlugin,
                        | 'eventTypes'
                        | 'groupOrder'
                        | 'validationDiagnostic'
                        | 'pythonCode'
                    >
                ) => {
                    const userFilter: GlyphFilterPlugin = {
                        path: folderPath ? `user/${folderPath}` : 'user',
                        keyword: `user.${relativePath.replace(/\//g, '.')}`,
                        display_name: fileName,
                        instance: null, // Will be created at runtime
                        groups: {},
                        isUserFilter: true,
                        filePath: file.path,
                        classifications: new Map(),
                        ...details
                    };
                    this.userFilters.push(userFilter);
                    this.addUserFilterToTree(userFilter, folderPath);
                };
                try {
                    // Read file content
                    const content = await adapter.readFile(file.path);
                    if (!isCurrentScan()) return;
                    const code =
                        typeof content === 'string'
                            ? content
                            : new TextDecoder().decode(content);
                    const inspection = this.inspectUserFilterSource(code);
                    registerUserFilter({
                        eventTypes: inspection.eventTypes,
                        groupOrder: inspection.groupOrder,
                        validationDiagnostic: inspection.diagnostic,
                        pythonCode: code
                    });
                } catch (error) {
                    console.error(
                        `Error loading user filter ${file.path}:`,
                        error
                    );
                    // Still show the filter with an error diagnostic so the
                    // user can see and edit it even when inspection fails.
                    registerUserFilter({
                        eventTypes: [],
                        validationDiagnostic:
                            error instanceof Error
                                ? error.message
                                : String(error),
                        pythonCode: ''
                    });
                }
            }
            // Folders show even when they hold no filters yet.
            const folders = await this.listUserFilterFolders();
            if (!isCurrentScan()) return;
            for (const folder of folders) this.addUserFolderToTree(folder);
            console.log(
                `Loaded ${this.userFilters.length} user filter(s):`,
                this.userFilters.map((f) => f.display_name)
            );
            if (!isCurrentScan()) return;
            // Point active user filters at the reloaded ones. A renamed
            // legend owner is found by its new name.
            if (this.activeFilters.some((f) => f.isUserFilter)) {
                const owner = this.activeFilter;
                const restored = this.activeFilters
                    .map((active) => {
                        if (!active.isUserFilter) return active;
                        return (
                            this.userFilters.find(
                                (f) => f.keyword === active.keyword
                            ) ??
                            (active === owner && renamedToDisplayName
                                ? this.userFilters.find(
                                      (f) =>
                                          f.display_name ===
                                          renamedToDisplayName
                                  )
                                : undefined)
                        );
                    })
                    .filter((f): f is GlyphFilterPlugin => !!f);
                if (restored.length > 0) {
                    const dropped = restored.length < this.activeFilters.length;
                    this.activeFilters = restored;
                    if (dropped) {
                        this.saveActiveState();
                        if (window.currentFontModel && isCurrentScan()) {
                            for (const active of [...this.activeFilters]) {
                                if (this.canUseCachedFilterResults(active))
                                    this.applyCachedFilterResults(active);
                                else await this.runFilter(active);
                            }
                        }
                    }
                } else {
                    // Filter was renamed/deleted, fall back to "All Glyphs"
                    const allGlyphsFilter =
                        this.selectFallbackAllGlyphsFilter();
                    if (
                        allGlyphsFilter &&
                        window.currentFontModel &&
                        isCurrentScan()
                    )
                        await this.runFilter(allGlyphsFilter);
                }
            }
            if (!isCurrentScan()) return;
            this.restoreUserFilterRuntimeState(previousUserFilters);
            this.renderSidebar();
            await this.countUserFiltersIfIdle();
            if (!isCurrentScan()) return;
            // Set up file system observer for auto-refresh (skip if called from observer)
            if (
                !skipObserverSetup &&
                isCurrentScan() &&
                !(adapter instanceof BrowserFilterStore)
            )
                await this.setupFileSystemObserver(adapter);
        } catch (error) {
            if (isCurrentScan())
                console.error('Error discovering user filters:', error);
        }
    }
    private restoreUserFilterRuntimeState(
        previousUserFilters: GlyphFilterPlugin[]
    ): void {
        if (previousUserFilters.length === 0 || this.userFilters.length === 0)
            return;
        const previousByKeyword = new Map(
            previousUserFilters.map((filter) => [filter.keyword, filter])
        );
        for (const filter of this.userFilters) {
            const prior = previousByKeyword.get(filter.keyword);
            if (!prior || prior.pythonCode !== filter.pythonCode) continue;
            filter.classifications = prior.classifications;
            filter.lastResults = prior.lastResults;
            filter.groups = prior.groups;
            filter.sourceLoaded = prior.sourceLoaded;
            filter.sourceNamespace = prior.sourceNamespace;
            filter.cachedDataVersion = prior.cachedDataVersion;
            filter.cachedOpenGeneration = prior.cachedOpenGeneration;
            filter.glyphCount = prior.glyphCount;
            filter.hasError = prior.hasError;
            filter.hasNoFilterFunction = prior.hasNoFilterFunction;
            filter.instance = prior.instance;
        }
    }
    private shouldCountUserFiltersNow(): boolean {
        return (
            !!window.currentFontModel &&
            !this.openRecountPending &&
            !this.pluginRefreshInFlight
        );
    }
    private async countUserFiltersIfIdle(): Promise<void> {
        if (!this.shouldCountUserFiltersNow()) return;
        const generation = this.userFilterScanGeneration;
        for (const filter of this.userFilters) {
            if (generation !== this.userFilterScanGeneration) return;
            if (filter.validationDiagnostic) continue;
            if (this.canUseCachedFilterResults(filter)) {
                this.updatePluginCount(filter);
                continue;
            }
            await this.runPluginForCount(filter);
        }
    }
    private inspectUserFilterSource(code: string): {
        eventTypes: GlyphFilterEventType[];
        groupOrder?: string[];
        diagnostic?: string;
    } {
        // An empty list is valid: a filter that only reads glyph names has no
        // content events, and the host re-checks created, renamed and deleted
        // glyphs for every filter.
        const eventTypesMatch =
            code.match(/^\s*EVENT_TYPES\s*=\s*([\[\(\{])([\s\S]*?)[\]\)\}]/m) ??
            code.match(/^\s*EVENT_TYPES\s*=\s*set\s*\(()()\s*\)/m);
        if (!eventTypesMatch) {
            return {
                eventTypes: [],
                diagnostic: 'Missing literal EVENT_TYPES.'
            };
        }
        const quotedEvents = [
            ...eventTypesMatch[2].matchAll(/['"]([^'"]+)['"]/g)
        ].map((match) => match[1]);
        const onlyQuotedEvents =
            eventTypesMatch[2].replace(/['"][^'"]*['"]|#[^\n]*|[\s,]/g, '') ===
            '';
        if (
            !onlyQuotedEvents ||
            quotedEvents.some((eventType) => !isGlyphFilterEventType(eventType))
        ) {
            return {
                eventTypes: [],
                diagnostic:
                    'EVENT_TYPES must be a literal list, tuple, or set of supported content events.'
            };
        }
        if (!/^\s*def\s+classify_glyph\s*\(\s*glyph\s*\)\s*:/m.test(code)) {
            return {
                eventTypes: [],
                diagnostic: 'Missing classify_glyph(glyph).'
            };
        }
        // Only quoted names, commas, whitespace and comments between the
        // brackets, so names may contain brackets themselves.
        const groupOrderMatch = code.match(
            /^\s*GROUP_ORDER\s*=\s*[\[\(]((?:[\s,]|#[^\n]*|'[^'\n]*'|"[^"\n]*")*)[\]\)]/m
        );
        const groupOrder = groupOrderMatch
            ? [
                  ...groupOrderMatch[1].matchAll(
                      /'([^'\n]*)'|"([^"\n]*)"|#[^\n]*/g
                  )
              ]
                  .filter((match) => !match[0].startsWith('#'))
                  .map((match) => match[1] ?? match[2])
            : [];
        if (!groupOrderMatch && /^\s*GROUP_ORDER\s*=/m.test(code)) {
            return {
                eventTypes: [],
                diagnostic:
                    'GROUP_ORDER, when present, must be a literal list of group names.'
            };
        }
        return {
            eventTypes: [...new Set(quotedEvents)] as GlyphFilterEventType[],
            groupOrder
        };
    }
    /**
     * Check unsaved filter code: Python syntax (when Pyodide is loaded), a
     * literal EVENT_TYPES and classify_glyph(glyph). Runs nothing.
     */
    validateFilterSource(code: string): GlyphFilterSourceValidation {
        const errors: GlyphFilterSourceError[] = [];
        const pyodide = window.pyodide as FilterPyodide | undefined;
        if (pyodide) {
            pyodide.globals.set('__glyph_filter_check_source', code);
            try {
                const syntax = this.runFilterPython(FILTER_SYNTAX_CHECK);
                if (typeof syntax === 'string' && syntax) {
                    const newline = syntax.indexOf('\n');
                    const line = Number(syntax.slice(0, newline));
                    errors.push({
                        kind: 'syntax',
                        message: syntax.slice(newline + 1),
                        ...(line > 0 ? { line } : {})
                    });
                }
            } finally {
                this.deleteFilterGlobal(pyodide, '__glyph_filter_check_source');
            }
        }
        const inspection = this.inspectUserFilterSource(code);
        if (inspection.diagnostic)
            errors.push({ kind: 'contract', message: inspection.diagnostic });
        return {
            eventTypes: inspection.eventTypes,
            groupOrder: inspection.groupOrder ?? [],
            errors
        };
    }
    /**
     * Dry run: classify every glyph of the open font with unsaved `code`
     * through the same Python path as a saved user filter. Leaves the plugin
     * cache, the active filter, the overview and the sidebar alone.
     */
    private dropFilterNamespace(namespace: string): void {
        try {
            this.getFilterPyodide().globals.set(
                '__glyph_filter_namespace',
                namespace
            );
            this.runFilterPython(
                'globals().pop(__glyph_filter_namespace, None)'
            );
        } catch (error) {
            console.warn('Could not drop filter namespace:', error);
        }
    }
    async previewFilter(code: string): Promise<GlyphFilterPreviewResult> {
        const empty = (
            errors: GlyphFilterSourceError[],
            eventTypes: GlyphFilterEventType[] = []
        ): GlyphFilterPreviewResult => ({
            ok: false,
            glyphNames: [],
            results: [],
            groups: [],
            eventTypes,
            errors
        });
        let validation: GlyphFilterSourceValidation;
        try {
            validation = this.validateFilterSource(code);
        } catch (error) {
            return empty([
                {
                    kind: 'runtime',
                    message:
                        error instanceof Error ? error.message : String(error)
                }
            ]);
        }
        if (validation.errors.length > 0)
            return empty(validation.errors, validation.eventTypes);
        const font = window.currentFontModel;
        if (!font) {
            return empty(
                [{ kind: 'runtime', message: 'No font is open.' }],
                validation.eventTypes
            );
        }
        await this.ensurePyodideLoaded();
        const tryLazyCatalog =
            this.isLocalSparseFont() &&
            typeof (window.pyodide as FilterPyodide | undefined)?.globals
                ?.get === 'function';
        if (!tryLazyCatalog) {
            await this.ensureLocalSparseGlyphsForPythonFilter();
        }
        const plugin: GlyphFilterPlugin = {
            path: 'user',
            keyword: PREVIEW_FILTER_KEYWORD,
            display_name: 'Preview',
            instance: null,
            groups: {},
            eventTypes: validation.eventTypes,
            isUserFilter: true,
            pythonCode: code,
            classifications: new Map()
        };
        let timedOut = false;
        let timeoutId: number | undefined;
        try {
            await Promise.race([
                (async () => {
                    const initialGlyphs = tryLazyCatalog
                        ? this.getCatalogOverviewGlyphs(true)
                        : font.glyphs || [];
                    try {
                        const cancelled = await this.classifyGlyphsChunked(
                            plugin,
                            initialGlyphs,
                            () => timedOut
                        );
                        if (!cancelled) this.derivePluginResults(plugin);
                    } catch (error) {
                        const message =
                            error instanceof Error
                                ? error.message
                                : String(error);
                        if (
                            tryLazyCatalog &&
                            message.includes(FILTER_NEEDS_HYDRATION_SENTINEL)
                        ) {
                            await this.ensureLocalSparseGlyphsForPythonFilter();
                            if (timedOut) return;
                            plugin.classifications.clear();
                            const cancelled = await this.classifyGlyphsChunked(
                                plugin,
                                font.glyphs || [],
                                () => timedOut
                            );
                            if (!cancelled) this.derivePluginResults(plugin);
                        } else {
                            throw error;
                        }
                    }
                })(),
                new Promise<never>((_, reject) => {
                    timeoutId = window.setTimeout(() => {
                        timedOut = true;
                        reject(
                            new Error(
                                `Filter timed out after ${this.FILTER_TIMEOUT_MS}ms`
                            )
                        );
                    }, this.FILTER_TIMEOUT_MS);
                })
            ]);
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);
            return empty(
                [
                    {
                        kind: message.startsWith('Filter timed out')
                            ? 'timeout'
                            : 'runtime',
                        message
                    }
                ],
                validation.eventTypes
            );
        } finally {
            window.clearTimeout(timeoutId);
            if (plugin.sourceNamespace)
                this.dropFilterNamespace(plugin.sourceNamespace);
        }
        const { results, usedGroupKeywords, augmentedGroups } =
            this.processFilterResults(
                plugin.lastResults || [],
                plugin.groups || {}
            );
        const counts = countGlyphsPerGroup(results);
        const groups: GlyphFilterPreviewGroup[] = sortGlyphFilterGroupNames(
            usedGroupKeywords,
            validation.groupOrder
        ).map((name) => ({
            name,
            color: augmentedGroups[name]?.color || '',
            count: counts.get(name) || 0
        }));
        const byName = new Map(
            results.map((result) => [result.glyph_name, result])
        );
        const ordered: FilterResult[] = [];
        const orderedSource = tryLazyCatalog
            ? this.getCatalogOverviewGlyphs(true)
            : font.glyphs || [];
        for (const glyph of orderedSource) {
            const result = byName.get(glyph.name);
            if (result) ordered.push(result);
        }
        return {
            ok: true,
            glyphNames: ordered.map((result) => result.glyph_name),
            results: ordered,
            groups,
            eventTypes: validation.eventTypes,
            errors: []
        };
    }
    /**
     * Set up FileSystemObserver to watch for changes in the filters directory
     */
    private async setupFileSystemObserver(
        adapter: NativeAdapter
    ): Promise<void> {
        // Disconnect existing observer if any
        if (this.fileSystemObserver) {
            try {
                this.fileSystemObserver.disconnect();
            } catch (e) {
                // Ignore disconnect errors
            }
            this.fileSystemObserver = null;
        }
        // Check if FileSystemObserver is supported (Chrome 133+)
        if (!this.observerSupported) {
            console.log(
                'FileSystemObserver not supported, using manual refresh'
            );
            return;
        }
        try {
            // Get the filters directory handle
            const filtersPath = this.USER_FILTERS_PATH;
            const handle = await (adapter as any).getHandleAtPath(filtersPath);
            if (!handle || handle.kind !== 'directory') {
                console.log('Cannot get directory handle for observer');
                return;
            }
            // Create observer
            const FileSystemObserver = (window as any).FileSystemObserver;
            this.fileSystemObserver = new FileSystemObserver(
                async (records: any[]) => {
                    // Log all records for debugging (full object)
                    for (const r of records) {
                        console.log(
                            '[GlyphOverviewFilters]',
                            'Record:',
                            JSON.stringify({
                                type: r.type,
                                changedHandleName: r.changedHandle?.name,
                                relativePathComponents:
                                    r.relativePathComponents,
                                relativePathMovedFrom: r.relativePathMovedFrom,
                                root: r.root?.name
                            })
                        );
                    }
                    // Check if any .py files were affected
                    let needsRefresh = false;
                    for (const record of records) {
                        const name = record.changedHandle?.name || '';
                        if (name.endsWith('.py')) needsRefresh = true;
                        else if (
                            record.type === 'appeared' ||
                            record.type === 'disappeared'
                        )
                            needsRefresh = true;
                    }
                    if (!needsRefresh) return;
                    // Script Editor / in-app writes already refresh via
                    // managedFileChanged. Suppress FileSystemObserver echoes
                    // for those same paths for the full internal-write TTL
                    // (createWritable can emit more than one record/callback).
                    const observedPaths =
                        this.resolveFilterObserverRecordPaths(records);
                    const pyBasenames = records
                        .map((record) =>
                            record && typeof record === 'object'
                                ? (
                                      record as {
                                          changedHandle?: { name?: string };
                                      }
                                  ).changedHandle?.name
                                : undefined
                        )
                        .filter(
                            (name): name is string =>
                                typeof name === 'string' && name.endsWith('.py')
                        );
                    const suppressEcho =
                        (observedPaths.length > 0 &&
                            wereAllManagedPathsInternalWrites(
                                SETTINGS_FOLDER_SOURCE_ID,
                                observedPaths
                            )) ||
                        (pyBasenames.length > 0 &&
                            wereAllBasenamesInternalWrites(
                                SETTINGS_FOLDER_SOURCE_ID,
                                pyBasenames
                            ));
                    if (suppressEcho) {
                        console.log(
                            '[GlyphOverviewFilters]',
                            'Ignoring FileSystemObserver echo of internal filter write',
                            { observedPaths, pyBasenames }
                        );
                        return;
                    }
                    console.log(
                        '[GlyphOverviewFilters]',
                        'File system change detected, refreshing user filters'
                    );
                    this.queueUserFilterFileChangeRefresh({ records });
                }
            );
            // Start observing the filters directory
            await this.fileSystemObserver.observe(handle, { recursive: true });
            console.log('FileSystemObserver watching', filtersPath);
        } catch (error) {
            console.error('Failed to set up FileSystemObserver:', error);
        }
    }
    /**
     * Add a user filter to the user filters tree structure
     */
    private ensureUserFolderNode(folderPath: string): TreeNode {
        const parts = folderPath.split('/');
        let currentNode = this.userFiltersNode;
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (!currentNode.children.has(part)) {
                currentNode.children.set(
                    part,
                    this.createTreeNode(
                        `user/${parts.slice(0, i + 1).join('/')}`,
                        part
                    )
                );
            }
            currentNode = currentNode.children.get(part)!;
        }
        return currentNode;
    }
    private addUserFilterToTree(
        filter: GlyphFilterPlugin,
        folderPath: string
    ): void {
        if (!folderPath) {
            this.userFiltersNode.plugins.push(filter);
            return;
        }
        this.ensureUserFolderNode(folderPath).plugins.push(filter);
    }
    /** Add an (empty) folder, relative to Filters/, to the user tree. */
    private addUserFolderToTree(folderPath: string): void {
        this.ensureUserFolderNode(folderPath);
    }
    /** Folders under Filters/, relative to it, down to the nesting limit. */
    async listUserFilterFolders(): Promise<string[]> {
        const adapter = this.filterStore();
        const folders: string[] = [];
        const scan = async (relative: string, depth: number) => {
            if (depth > USER_FILTER_MAX_FOLDER_DEPTH) return;
            const path = relative
                ? `${this.USER_FILTERS_PATH}/${relative}`
                : this.USER_FILTERS_PATH;
            let entries: Record<string, { is_dir?: boolean }>;
            try {
                entries = await adapter.scanDirectory(path);
            } catch {
                return;
            }
            for (const [name, info] of Object.entries(entries)) {
                if (!info.is_dir || name.startsWith('.')) continue;
                const child = relative ? `${relative}/${name}` : name;
                folders.push(child);
                await scan(child, depth + 1);
            }
        };
        if (await adapter.fileExists(this.USER_FILTERS_PATH)) await scan('', 1);
        return folders;
    }
    /** Settings Folder path of a user tree folder node (`user/A/B`). */
    private userFolderFsPath(node: TreeNode): string {
        const relative = node.path.replace(/^user\/?/, '');
        return relative
            ? `${this.USER_FILTERS_PATH}/${relative}`
            : this.USER_FILTERS_PATH;
    }
    private userFolderDepth(node: TreeNode): number {
        const relative = node.path.replace(/^user\/?/, '');
        return relative ? relative.split('/').length : 0;
    }
    private isUserFolderNode(node: TreeNode): boolean {
        return node.path === 'user' || node.path.startsWith('user/');
    }
    /**
     * Check if a path is valid (exists in FILTER_PATHS)
     */
    private isValidPath(path: string): boolean {
        return path in FILTER_PATHS;
    }
    /** Fold a sidebar section (e.g. `categories`) for this page load. */
    collapseSection(path: string): void {
        const node = this.findNode(path);
        if (!node || !node.expanded) return;
        node.expanded = false;
        this.renderSidebar();
    }
    /**
     * Find a tree node by path
     */
    private findNode(path: string): TreeNode | null {
        if (!path) return this.rootNode;
        const parts = path.split('/');
        let currentNode = this.rootNode;
        for (const part of parts) {
            const child = currentNode.children.get(part);
            if (!child) return null;
            currentNode = child;
        }
        return currentNode;
    }
    /**
     * Render the sidebar tree structure
     */
    private renderSidebar(): void {
        if (!this.sidebarContainer) return;
        // Clean up existing tippy instances
        this.tippyInstances.forEach((instance) => instance.destroy());
        this.tippyInstances = [];
        // Clear existing content
        this.sidebarContainer.innerHTML = '';
        // Create header
        const header = document.createElement('div');
        header.className = 'editor-section-title';
        header.textContent = 'Filters';
        this.sidebarContainer.appendChild(header);
        // Render tree nodes for built-in plugins
        const treeContainer = document.createElement('div');
        treeContainer.className = 'glyph-filter-tree';
        this.renderTreeNode(this.rootNode, treeContainer, 0);
        this.sidebarContainer.appendChild(treeContainer);
        // Render User Filters section
        this.renderUserFiltersSection();
        this.updateEmptyFilterVisibility();
    }
    /**
     * Render the User Filters section with refresh button
     */
    private renderUserFiltersSection(): void {
        if (!this.sidebarContainer) return;
        // Check if Settings Folder is available
        const settingsAdapter = settingsFolder.getAdapter();
        const hasSettingsFolder =
            this.isDiskAdapterLike(settingsAdapter) &&
            settingsAdapter.hasDirectory() &&
            isSettingsFolderReadySync();
        // Create header with refresh button
        const header = document.createElement('div');
        header.className = 'editor-section-title glyph-filter-user-header';
        const titleSpan = document.createElement('span');
        titleSpan.textContent = 'User Filters';
        header.appendChild(titleSpan);
        const buttonContainer = document.createElement('div');
        buttonContainer.className = 'glyph-filter-header-buttons';
        const addHeaderButton = (
            className: string,
            title: string,
            icon: string,
            onClick: (button: HTMLButtonElement) => Promise<void>
        ): void => {
            const button = document.createElement('button');
            button.className = className;
            button.title = title;
            button.innerHTML = `<span class="material-symbols-outlined">${icon}</span>`;
            button.addEventListener('click', async (e) => {
                e.stopPropagation();
                await onClick(button);
            });
            buttonContainer.appendChild(button);
        };
        // Without a Settings Folder, new filters are kept in the browser.
        addHeaderButton(
            'glyph-filter-new-btn',
            'Create new filter',
            'add',
            () => this.openFilterEditor(null)
        );
        if (hasSettingsFolder) {
            addHeaderButton(
                'glyph-filter-new-folder-btn',
                'Create new folder',
                'create_new_folder',
                () => this.promptNewUserFolder(this.userFiltersNode)
            );
            addHeaderButton(
                'glyph-filter-refresh-btn',
                'Refresh user filters',
                'refresh',
                async (refreshBtn) => {
                    refreshBtn.classList.add('spinning');
                    await this.discoverUserFilters();
                    refreshBtn.classList.remove('spinning');
                }
            );
        }
        header.appendChild(buttonContainer);
        this.sidebarContainer.appendChild(header);
        // Render user filters tree
        const userTreeContainer = document.createElement('div');
        userTreeContainer.className =
            'glyph-filter-tree glyph-filter-user-tree';
        if (!hasSettingsFolder) {
            // Filters kept in the browser stay usable above the setup hint.
            this.renderUserFiltersTree(this.userFiltersNode, userTreeContainer);
            userTreeContainer.appendChild(createFolderSetupCallout());
        } else if (
            this.userFilters.length === 0 &&
            this.userFiltersNode.children.size === 0
        ) {
            const emptyMsg = document.createElement('div');
            emptyMsg.className = 'glyph-filter-empty';
            emptyMsg.textContent = `No filters in ${this.USER_FILTERS_PATH}`;
            userTreeContainer.appendChild(emptyMsg);
        } else {
            // Render user filters tree (root-level plugins first, then folders)
            this.renderUserFiltersTree(this.userFiltersNode, userTreeContainer);
        }
        if (hasSettingsFolder) {
            // Dropping on the section title or on empty space moves a filter
            // to the top level of Filters/.
            this.setupUserFilterDropTarget(header, this.userFiltersNode);
            this.setupUserFilterDropTarget(
                userTreeContainer,
                this.userFiltersNode
            );
        }
        this.userTreeContainer = userTreeContainer;
        this.sidebarContainer.appendChild(userTreeContainer);
    }
    /**
     * Recursively render a tree node and its children
     */
    private renderTreeNode(
        node: TreeNode,
        container: HTMLElement,
        depth: number
    ): void {
        // Render child nodes (categories) - sorted alphabetically
        const sortedChildren = Array.from(node.children.entries()).sort(
            ([keyA], [keyB]) =>
                keyA.localeCompare(keyB, undefined, { sensitivity: 'base' })
        );
        for (const [, childNode] of sortedChildren) {
            const nodeElement = document.createElement('div');
            nodeElement.className = 'glyph-filter-node';
            nodeElement.style.setProperty(
                '--glyph-filter-node-depth',
                String(depth)
            );
            // Category header with expand/collapse toggle
            const header = document.createElement('div');
            header.className = 'glyph-filter-node-header';
            const toggle = document.createElement('span');
            toggle.className = 'glyph-filter-toggle material-symbols-outlined';
            toggle.textContent = childNode.expanded
                ? 'expand_more'
                : 'chevron_right';
            toggle.addEventListener('click', (e) => {
                e.stopPropagation();
                childNode.expanded = !childNode.expanded;
                toggle.textContent = childNode.expanded
                    ? 'expand_more'
                    : 'chevron_right';
                childContent.style.display = childNode.expanded ? '' : 'none';
            });
            const label = document.createElement('span');
            label.className = 'glyph-filter-node-label';
            label.textContent = childNode.displayName;
            header.appendChild(toggle);
            header.appendChild(label);
            nodeElement.appendChild(header);
            // Child content container
            const childContent = document.createElement('div');
            childContent.className = 'glyph-filter-node-content';
            childContent.style.display = childNode.expanded ? '' : 'none';
            if (this.isUserFolderNode(childNode)) {
                header.classList.add('glyph-filter-user-folder');
                // The whole folder block, so dropping on a filter inside
                // it lands in this folder.
                this.setupUserFilterDropTarget(nodeElement, childNode);
                this.setupUserFolderContextMenu(header, childNode, () => {
                    childNode.expanded = true;
                    toggle.textContent = 'expand_more';
                    childContent.style.display = '';
                    return childContent;
                });
            }
            // Plugins with a sort order first, then alphabetically
            const sortedPlugins = [...childNode.plugins].sort(
                (a, b) =>
                    (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity) ||
                    a.display_name.localeCompare(b.display_name, undefined, {
                        sensitivity: 'base'
                    })
            );
            for (const plugin of sortedPlugins) {
                const pluginElement = this.renderPluginItem(plugin, depth + 1);
                childContent.appendChild(pluginElement);
            }
            // Recursively render children
            this.renderTreeNode(childNode, childContent, depth + 1);
            nodeElement.appendChild(childContent);
            container.appendChild(nodeElement);
            childNode.element = nodeElement;
        }
    }
    /**
     * Render user filters tree with root-level plugins first, then folders
     */
    private renderUserFiltersTree(
        node: TreeNode,
        container: HTMLElement
    ): void {
        // Render root-level plugins first (filters directly in /Filters/)
        // Sort alphabetically
        const sortedPlugins = [...node.plugins].sort((a, b) =>
            a.display_name.localeCompare(b.display_name, undefined, {
                sensitivity: 'base'
            })
        );
        for (const plugin of sortedPlugins) {
            const pluginElement = this.renderPluginItem(plugin, 0);
            container.appendChild(pluginElement);
        }
        // Then the folders, each with its header, filters and subfolders.
        this.renderTreeNode(node, container, 0);
    }
    /**
     * Render a single plugin item
     */
    private renderPluginItem(
        plugin: GlyphFilterPlugin,
        depth: number
    ): HTMLElement {
        const item = document.createElement('div');
        item.className = 'glyph-filter-item sidebar-item';
        item.dataset.pluginKeyword = plugin.keyword; // For reliable lookup
        if (this.isActive(plugin)) item.classList.add('active');
        if (plugin.hideWhenEmpty) item.dataset.hideWhenEmpty = 'true';
        item.style.setProperty('--glyph-filter-item-depth', String(depth));
        const label = document.createElement('span');
        label.className = 'glyph-filter-item-label';
        label.textContent = plugin.validationDiagnostic
            ? `${plugin.display_name} (Invalid)`
            : plugin.display_name;
        const count = document.createElement('span');
        count.className = 'glyph-filter-item-count';
        count.textContent = plugin.validationDiagnostic
            ? 'Error'
            : plugin.glyphCount !== undefined
              ? String(plugin.glyphCount)
              : '—';
        if (plugin.validationDiagnostic) {
            item.classList.add('has-error');
            item.title = plugin.validationDiagnostic;
        }
        item.appendChild(label);
        item.appendChild(count);
        // Click to activate filter
        item.addEventListener('click', async (event) => {
            await this.activateFilter(plugin, event);
        });
        // Add context menu for user filters
        if (plugin.isUserFilter && plugin.filePath) {
            this.setupUserFilterContextMenu(item, plugin);
            const filePath = plugin.filePath;
            item.draggable = true;
            item.addEventListener('dragstart', (event) => {
                event.dataTransfer?.setData(USER_FILTER_DRAG_TYPE, filePath);
                if (event.dataTransfer)
                    event.dataTransfer.effectAllowed = 'move';
                item.classList.add('dragging');
            });
            item.addEventListener('dragend', () => {
                item.classList.remove('dragging');
            });
        }
        return item;
    }
    private attachUserFilterContextMenu(
        element: HTMLElement,
        items: Array<
            | {
                  action: string;
                  icon: string;
                  label: string;
                  danger?: boolean;
              }
            | 'divider'
        >,
        onAction: (action: string | null) => void | Promise<void>
    ): void {
        const bodyHtml = items
            .map((item) =>
                item === 'divider'
                    ? '<div class="plugin-menu-divider"></div>'
                    : `<div class="plugin-menu-item${item.danger ? ' plugin-menu-item-danger' : ''}" data-action="${item.action}"><span class="material-symbols-outlined">${item.icon}</span><span>${item.label}</span></div>`
            )
            .join('');
        const menuHtml = `<div class="plugin-menu">${bodyHtml}</div>`;
        this.tippyInstances.push(
            attachCursorContextMenu(element, {
                backdropClass: 'user-filter-context-backdrop',
                offset: [0, 0],
                zIndex: 9999,
                buildHtml: () => menuHtml,
                onAction
            })
        );
    }
    /**
     * Setup context menu for a user filter item
     */
    private setupUserFilterContextMenu(
        element: HTMLElement,
        plugin: GlyphFilterPlugin
    ): void {
        const filePath = plugin.filePath!;
        this.attachUserFilterContextMenu(
            element,
            [
                { action: 'edit-filter', icon: 'tune', label: 'Edit Filter…' },
                {
                    action: 'open-script-editor',
                    icon: 'code',
                    label: 'Open in Script Editor'
                },
                { action: 'rename', icon: 'edit', label: 'Rename' },
                'divider',
                {
                    action: 'delete',
                    icon: 'delete',
                    label: 'Delete',
                    danger: true
                }
            ],
            async (action) => {
                switch (action) {
                    case 'edit-filter':
                        await this.openFilterEditor(filePath);
                        break;
                    case 'open-script-editor':
                        await this.openFilterInScriptEditor(filePath);
                        break;
                    case 'rename':
                        await this.renameFilter(plugin, element);
                        break;
                    case 'delete':
                        await this.deleteFilter(plugin);
                        break;
                }
            }
        );
        element.addEventListener('dblclick', (e) => {
            e.preventDefault();
            void this.openFilterEditor(filePath);
        });
    }
    private reportFilterError(
        logPrefix: string,
        alertPrefix: string,
        error: unknown
    ): void {
        console.error(logPrefix, error);
        const message =
            error instanceof Error
                ? error.message
                : typeof (error as { message?: unknown })?.message === 'string'
                  ? (error as { message: string }).message
                  : String(error);
        alert(`${alertPrefix}: ${message}`);
    }
    /** Open the glyph filter editor for a filter, or for a new one. */
    async openFilterEditor(filePath: string | null): Promise<void> {
        try {
            const { openGlyphFilterEditor } =
                await import('./glyph-filter-editor-modal');
            await openGlyphFilterEditor({ filePath });
        } catch (error) {
            this.reportFilterError(
                'Could not open the filter editor:',
                'Could not open the filter editor',
                error
            );
        }
    }
    /**
     * Open a user filter file in the Script Editor
     */
    private async openFilterInScriptEditor(filePath: string): Promise<void> {
        if (window.scriptEditor && window.scriptEditor.openFile) {
            try {
                await window.scriptEditor.openFile(
                    filePath,
                    SETTINGS_FOLDER_SOURCE_ID
                );
                console.log(`Opened ${filePath} in Script Editor`);
            } catch (error) {
                this.reportFilterError(
                    'Error opening in Script Editor:',
                    'Failed to open file in Script Editor',
                    error
                );
            }
        } else {
            console.error('Script Editor not available');
            alert('Script Editor not available');
        }
    }
    /**
     * Activate a filter plugin. A plain click selects only this filter;
     * Shift, Cmd or Ctrl adds or removes it. Filters that already have
     * results for the open font reuse them instead of re-executing.
     */
    private async activateFilter(
        plugin: GlyphFilterPlugin,
        event?: MouseEvent
    ): Promise<void> {
        const loaded = this.getAllLoadedPlugins();
        const allGlyphs = loaded.find(
            (p) => p.keyword === ALL_GLYPHS_FILTER_KEYWORD
        );
        const nextIds = nextGlyphFilterSelection(
            this.activeFilters.map((p) => this.filterId(p)),
            this.filterId(plugin),
            !!(event?.shiftKey || event?.metaKey || event?.ctrlKey),
            allGlyphs ? this.filterId(allGlyphs) : ''
        );
        const next = nextIds
            .map((id) => loaded.find((p) => this.filterId(p) === id))
            .filter((p): p is GlyphFilterPlugin => !!p);
        if (
            next.length === 0 ||
            (next.length === this.activeFilters.length &&
                next.every((p, index) => p === this.activeFilters[index]))
        )
            return;
        this.activeFilters = next;
        this.updateActiveItemClasses();
        this.updateEmptyFilterVisibility();
        this.saveActiveState();
        const dataVersion = this.getCurrentDataVersion();
        for (const active of next) {
            if (this.canUseCachedFilterResults(active, dataVersion))
                this.applyCachedFilterResults(active);
            else await this.runFilter(active);
        }
    }
    private updateActiveItemClasses(): void {
        this.sidebarContainer
            ?.querySelectorAll<HTMLElement>('.glyph-filter-item')
            .forEach((item) => {
                const keyword = item.dataset.pluginKeyword;
                item.classList.toggle(
                    'active',
                    this.activeFilters.some((p) => p.keyword === keyword)
                );
            });
    }
    /**
     * Hide filters marked `hide_when_empty` while they match no glyphs, and
     * folders whose filters are all hidden that way. Active filters stay
     * visible; folders without filters (empty user folders) are left
     * alone. With `plugin`, only its entry and the
     * folders around it are updated, so counting many filters stays cheap.
     */
    /**
     * Not counted yet, or without glyphs to show. Hiding uncounted filters
     * keeps long sparse lists (174 writing scripts) from flashing up while
     * a font opens. A writing script filter also counts as empty when it
     * only has glyphs it shares with another writing script (Arabic digits
     * in Thaana), so a Latin and Arabic font doesn't list every writing
     * script that borrows from them.
     */
    private hasNoGlyphsOfItsOwn(plugin: GlyphFilterPlugin): boolean {
        if (plugin.glyphCount === undefined) return true;
        if (plugin.glyphCount === 0) return true;
        if (plugin.unicodeScripts === undefined) return false;
        for (const classification of plugin.classifications.values()) {
            if (classification.own) return false;
        }
        return true;
    }
    private updateEmptyFilterVisibility(plugin?: GlyphFilterPlugin): void {
        if (!this.sidebarContainer) return;
        const plugins = plugin ? [plugin] : this.getAllLoadedPlugins();
        const items: HTMLElement[] = [];
        for (const candidate of plugins) {
            if (!candidate.hideWhenEmpty) continue;
            const item = this.sidebarContainer.querySelector<HTMLElement>(
                `.glyph-filter-item[data-plugin-keyword="${candidate.keyword}"]`
            );
            if (!item) continue;
            const empty =
                this.hasNoGlyphsOfItsOwn(candidate) &&
                !candidate.hasError &&
                !this.isActive(candidate);
            // Inline style, because `.sidebar-item` sets `display`
            // and would override the `hidden` attribute.
            item.style.display = empty ? 'none' : '';
            items.push(item);
        }
        let nodes: HTMLElement[];
        if (plugin) {
            nodes = [];
            let node =
                items[0]?.parentElement?.closest<HTMLElement>(
                    '.glyph-filter-node'
                );
            while (node) {
                nodes.push(node);
                node =
                    node.parentElement?.closest<HTMLElement>(
                        '.glyph-filter-node'
                    );
            }
        } else {
            nodes = Array.from(
                this.sidebarContainer.querySelectorAll<HTMLElement>(
                    '.glyph-filter-node'
                )
            ).reverse();
        }
        for (const node of nodes) {
            const nodeItems =
                node.querySelectorAll<HTMLElement>('.glyph-filter-item');
            const empty =
                nodeItems.length > 0 &&
                Array.from(nodeItems).every(
                    (item) =>
                        item.style.display === 'none' &&
                        !!item.dataset.hideWhenEmpty
                );
            node.style.display = empty ? 'none' : '';
        }
    }
    /**
     * Run a filter plugin and apply results.
     * An empty change batch forces a host-owned cache rebuild.
     */
    async runFilter(
        plugin: GlyphFilterPlugin,
        changeBatch: GlyphFilterChangeBatch = FULL_FILTER_REBUILD_BATCH
    ): Promise<void> {
        if (plugin.validationDiagnostic) {
            plugin.hasError = true;
            plugin.glyphCount = 0;
            this.updatePluginCount(plugin);
            this.glyphOverview?.showFilterError(
                plugin.display_name,
                plugin.validationDiagnostic
            );
            return;
        }
        if (!window.currentFontModel) {
            console.error('Font not available');
            return;
        }
        if (changeBatch.changes.length === 0) {
            this.seedGlyphCompatibilityState();
            if (plugin.eventTypes.includes('glyph.qa.changed'))
                this.seedGlyphQaState();
        }
        try {
            console.log(`Running filter: ${plugin.display_name}`);
            await this.rebuildFilterCache(plugin);
            this.applyCachedFilterResults(plugin);
        } catch (error) {
            console.error(
                `Error running filter ${plugin.display_name}:`,
                error
            );
            // Mark plugin as having an error
            plugin.hasError = true;
            this.updatePluginCount(plugin);
            // Show error inline in glyph overview
            if (this.glyphOverview) {
                // For user filters, pass file path and code to enable "Fix with AI" button
                if (
                    plugin.isUserFilter &&
                    plugin.filePath &&
                    plugin.pythonCode
                ) {
                    this.glyphOverview.showFilterError(
                        plugin.display_name,
                        error,
                        0,
                        plugin.filePath,
                        plugin.pythonCode
                    );
                } else {
                    this.glyphOverview.showFilterError(
                        plugin.display_name,
                        error
                    );
                }
            }
        }
    }
    private canUseCachedFilterResults(
        plugin: GlyphFilterPlugin,
        _dataVersion?: number | null
    ): boolean {
        const cachedGeneration = plugin.cachedOpenGeneration ?? 0;
        const sourceReady =
            this.isBuiltinJsPlugin(plugin) || plugin.sourceLoaded === true;
        const hasCachedData =
            Array.isArray(plugin.lastResults) ||
            typeof plugin.glyphCount === 'number';
        return (
            sourceReady &&
            hasCachedData &&
            cachedGeneration === this.openGeneration &&
            !plugin.hasError &&
            !plugin.hasNoFilterFunction
        );
    }
    private stampFilterCache(plugin: GlyphFilterPlugin): void {
        plugin.cachedOpenGeneration = this.openGeneration;
        plugin.cachedDataVersion = this.getCurrentDataVersion() ?? undefined;
    }
    private getCurrentDataVersion(): number | null {
        const version =
            window.fontManager?.currentFont?.documentState.changeVersion;
        return typeof version === 'number' ? version : null;
    }
    /** Compatibility sentinel for count-refresh callers; no font is serialized. */
    private getCurrentFontSnapshotJson(): string | null {
        return window.currentFontModel ? 'main-thread' : null;
    }
    private applyCachedFilterResults(plugin: GlyphFilterPlugin): void {
        if (!Array.isArray(plugin.lastResults))
            this.materializePluginResults(plugin);
        // Re-resolve colors and legend entries from the current host cache.
        const { results, usedGroupKeywords, augmentedGroups } =
            this.processFilterResults(
                plugin.lastResults || [],
                plugin.groups || {}
            );
        plugin.lastResults = results;
        plugin.groups = augmentedGroups;
        plugin.glyphCount = results.length;
        plugin.hasError = false;
        this.updatePluginCount(plugin);
        if (plugin === this.activeFilter)
            this.updateGroupLegend(plugin, usedGroupKeywords);
        if (this.isActive(plugin)) this.applyActiveFilterResults();
    }
    private scheduleRefreshRetry(delayMs: number = 200): void {
        if (this.refreshRetryTimer !== null) return;
        this.refreshRetryTimer = window.setTimeout(async () => {
            this.refreshRetryTimer = null;
            if (!window.currentFontModel || !this.loaded) return;
            await this.refreshPlugins();
        }, delayMs);
    }
    private async rebuildFilterCache(
        plugin: GlyphFilterPlugin,
        shouldCancel?: () => boolean
    ): Promise<void> {
        const generation = this.openGeneration;
        const isCancelled = (): boolean =>
            generation !== this.openGeneration || shouldCancel?.() === true;
        const isPythonPlugin = !this.isBuiltinJsPlugin(plugin);
        const tryLazyCatalogForPython =
            isPythonPlugin &&
            this.isLocalSparseFont() &&
            typeof (window.pyodide as FilterPyodide | undefined)?.globals
                ?.get === 'function';
        if (isPythonPlugin) {
            await this.ensurePyodideLoaded();
            if (isCancelled()) return;
            if (!tryLazyCatalogForPython) {
                await this.ensureLocalSparseGlyphsForPythonFilter();
                if (isCancelled()) return;
            }
        }
        // Filters read `glyph.glyphData`; before the catalog loads it is
        // empty and every glyph would land in No Category. A failed load
        // still classifies, without glyph data.
        if (
            plugin.keyword !== ALL_GLYPHS_FILTER_KEYWORD &&
            !glyphDataIndex.isReady()
        ) {
            await glyphDataIndex.ensureReady().catch((error) => {
                console.warn('Glyph Data unavailable for filters:', error);
            });
        }
        plugin.classifications.clear();
        const hydratedGlyphs = window.currentFontModel?.glyphs || [];
        let glyphs: ReadonlyArray<{ name?: string }> = hydratedGlyphs;
        if (this.isCatalogOnlyBuiltinPlugin(plugin)) {
            glyphs = this.getCatalogOverviewGlyphs(
                plugin.keyword === ALL_GLYPHS_FILTER_KEYWORD
            );
        } else if (tryLazyCatalogForPython) {
            glyphs = this.getCatalogOverviewGlyphs(true);
        }
        if (this.isBuiltinJsPlugin(plugin)) this.classifyGlyphs(plugin, glyphs);
        else {
            try {
                const cancelled = await this.classifyGlyphsChunked(
                    plugin,
                    glyphs,
                    isCancelled
                );
                if (cancelled) return;
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                if (
                    tryLazyCatalogForPython &&
                    message.includes(FILTER_NEEDS_HYDRATION_SENTINEL)
                ) {
                    // Filter accessed a non-catalog glyph property (e.g.
                    // drawings, anchors, width); hydrate remaining glyphs and
                    // classify the full resident font.
                    await this.ensureLocalSparseGlyphsForPythonFilter();
                    if (isCancelled()) return;
                    plugin.classifications.clear();
                    const fullGlyphs = window.currentFontModel?.glyphs || [];
                    const cancelled = await this.classifyGlyphsChunked(
                        plugin,
                        fullGlyphs,
                        isCancelled
                    );
                    if (cancelled) return;
                } else {
                    throw error;
                }
            }
        }
        this.derivePluginResults(plugin);
        this.stampFilterCache(plugin);
    }
    /**
     * Resolve overview glyph records merged with hydrated `Glyph` models once
     * per font version so all ~185 catalog-only built-in filters share one
     * catalog snapshot instead of re-reading `babelfontData.glyphCatalog`.
     */
    private getCatalogOverviewGlyphs(
        preferCatalogOrder: boolean = false
    ): ReadonlyArray<{ name: string }> {
        const lookups = this.glyphDataLookups();
        if (lookups) return lookups.overviewGlyphs;
        const hydratedGlyphs = window.currentFontModel?.glyphs || [];
        const catalogRecords = listOverviewGlyphRecords({
            fontJson: window.fontManager?.currentFont?.babelfontData,
            hydratedGlyphs
        });
        if (
            preferCatalogOrder ||
            catalogRecords.length > hydratedGlyphs.length
        ) {
            const hydratedByName = new Map<string, { name: string }>();
            for (const glyph of hydratedGlyphs) {
                if (typeof glyph?.name === 'string' && glyph.name)
                    hydratedByName.set(glyph.name, glyph);
            }
            return catalogRecords.map(
                (record) => hydratedByName.get(record.name) ?? record
            );
        }
        return hydratedGlyphs.filter(
            (glyph) => typeof glyph?.name === 'string' && glyph.name.length > 0
        );
    }
    /**
     * Classify all uncached catalog-only built-in filters (All Glyphs,
     * Encoded/Unencoded, Categories, and Writing Scripts) in a single pass
     * over the cached overview glyph list and update their sidebar badges in
     * one DOM sweep.
     */
    private async rebuildCatalogBuiltinFilterCaches(
        plugins: readonly GlyphFilterPlugin[],
        generation: number
    ): Promise<void> {
        const dataVersion = this.getCurrentDataVersion();
        const uncached = plugins.filter(
            (plugin) =>
                this.isCatalogOnlyBuiltinPlugin(plugin) &&
                !this.canUseCachedFilterResults(plugin, dataVersion)
        );
        if (uncached.length === 0 || !window.currentFontModel) return;
        const needsGlyphData = uncached.some(
            (plugin) => plugin.keyword !== ALL_GLYPHS_FILTER_KEYWORD
        );
        if (needsGlyphData && !glyphDataIndex.isReady()) {
            await glyphDataIndex.ensureReady().catch((error) => {
                console.warn('Glyph Data unavailable for filters:', error);
            });
            if (generation !== this.openGeneration) return;
        }
        const glyphs = this.getCatalogOverviewGlyphs(true);
        let allGlyphsPlugin: GlyphFilterPlugin | null = null;
        let encodedPlugin: GlyphFilterPlugin | null = null;
        let unencodedPlugin: GlyphFilterPlugin | null = null;
        const categoryByCode = new Map<string, GlyphFilterPlugin[]>();
        const scriptByKey = new Map<string, GlyphFilterPlugin[]>();
        for (const plugin of uncached) {
            plugin.classifications.clear();
            if (plugin.keyword === ALL_GLYPHS_FILTER_KEYWORD) {
                allGlyphsPlugin = plugin;
            } else if (plugin.keyword === 'com.context.encoded') {
                encodedPlugin = plugin;
            } else if (plugin.keyword === 'com.context.unencoded') {
                unencodedPlugin = plugin;
            } else if (plugin.unicodeCategories !== undefined) {
                for (const code of plugin.unicodeCategories) {
                    let list = categoryByCode.get(code);
                    if (!list) {
                        list = [];
                        categoryByCode.set(code, list);
                    }
                    list.push(plugin);
                }
            } else if (plugin.unicodeScripts !== undefined) {
                for (const key of plugin.unicodeScripts) {
                    let list = scriptByKey.get(key);
                    if (!list) {
                        list = [];
                        scriptByKey.set(key, list);
                    }
                    list.push(plugin);
                }
            }
        }
        const checkCategories = categoryByCode.size > 0;
        const checkScripts = scriptByKey.size > 0;
        const emptyClassification: GlyphClassification = { groups: [] };
        const matchedScripts = new Set<GlyphFilterPlugin>();
        for (const glyph of glyphs) {
            const name = glyph.name;
            if (!name) continue;
            if (allGlyphsPlugin) {
                allGlyphsPlugin.classifications.set(name, emptyClassification);
            }
            if (encodedPlugin || unencodedPlugin) {
                const codepoints = (glyph as { codepoints?: readonly number[] })
                    .codepoints;
                if (Array.isArray(codepoints) && codepoints.length > 0) {
                    if (encodedPlugin) {
                        const groups = classifyEncodedGlyph({ codepoints });
                        if (groups) {
                            encodedPlugin.classifications.set(name, { groups });
                        }
                    }
                } else if (unencodedPlugin) {
                    unencodedPlugin.classifications.set(
                        name,
                        emptyClassification
                    );
                }
            }
            if (checkCategories) {
                const category = this.unicodeCategoryOf(glyph);
                const matching = categoryByCode.get(category);
                if (matching) {
                    for (const plugin of matching) {
                        plugin.classifications.set(name, emptyClassification);
                    }
                }
            }
            if (checkScripts) {
                const { scripts, own } = this.unicodeScriptsOf(glyph);
                matchedScripts.clear();
                for (const script of scripts) {
                    const matching = scriptByKey.get(script);
                    if (!matching) continue;
                    for (const plugin of matching) {
                        if (matchedScripts.has(plugin)) continue;
                        matchedScripts.add(plugin);
                        plugin.classifications.set(name, {
                            groups: [],
                            own: plugin.unicodeScripts!.has(own)
                        });
                    }
                }
            }
        }
        for (const plugin of uncached) {
            plugin.glyphCount = plugin.classifications.size;
            plugin.hasError = false;
            plugin.hasNoFilterFunction = false;
            plugin.lastResults = undefined;
            plugin.groups = {};
            this.stampFilterCache(plugin);
        }
        this.batchUpdatePluginCounts(uncached);
    }
    private async applyCommittedChanges(
        plugin: GlyphFilterPlugin,
        changes: readonly GlyphFilterChange[]
    ): Promise<boolean> {
        const generation = this.openGeneration;
        const names = new Set<string>();
        for (const change of changes) {
            const glyphName = change.metadata.glyphName;
            if (plugin.eventTypes.includes(change.type)) {
                if (typeof glyphName === 'string') {
                    names.add(glyphName);
                    if (change.type === 'glyph.unicode.changed') {
                        for (const name of this.dottedGlyphNames(glyphName))
                            names.add(name);
                    }
                }
            }
        }
        if (names.size === 0) return false;
        const glyphsToClassify: object[] = [];
        for (const name of names) {
            const glyph = window.currentFontModel?.findGlyph(name);
            if (glyph) glyphsToClassify.push(glyph);
            else plugin.classifications.delete(name);
        }
        if (glyphsToClassify.length > 0) {
            const cancelled = await this.classifyGlyphsChunked(
                plugin,
                glyphsToClassify,
                () => generation !== this.openGeneration
            );
            if (cancelled) return false;
        }
        this.derivePluginResults(plugin);
        return true;
    }
    /**
     * Glyphs named `<baseName>.<suffix>`. `Glyph.glyphData` reads their
     * Unicode data from the base glyph, so they change with its code point.
     */
    private dottedGlyphNames(baseName: string): string[] {
        return this.getFontGlyphNames().filter(
            (name) => name !== baseName && name.split('.', 1)[0] === baseName
        );
    }
    /** A Set of a plugin's string list attribute, or undefined. */
    private stringSet(value: unknown): ReadonlySet<string> | undefined {
        return Array.isArray(value) &&
            value.every((item: unknown) => typeof item === 'string')
            ? new Set<string>(value)
            : undefined;
    }
    /**
     * Per-glyph lookups shared by all category and writing script filters,
     * kept until the font changes, the glyph data catalog loads or another
     * font opens. Committed changes also clear them, also when they don't
     * mark the font dirty (collaborators' edits). Null when the font has no
     * change version to key them on.
     */
    private glyphDataLookups(): {
        categories: Map<string, string>;
        scripts: Map<string, GlyphScripts>;
        catalogCodepoints: Map<string, number[]>;
        overviewRecords: ReturnType<typeof listOverviewGlyphRecords>;
        overviewGlyphs: ReadonlyArray<{ name: string }>;
        hydratedCount: number;
    } | null {
        const version = this.getCurrentDataVersion();
        if (version === null) return null;
        const hydratedGlyphs = window.currentFontModel?.glyphs || [];
        const hydratedCount = hydratedGlyphs.length;
        const key = `${this.openGeneration}:${version}:${glyphDataIndex.isReady()}:${hydratedCount}`;
        if (this.glyphDataCache?.key !== key) {
            const overviewRecords = listOverviewGlyphRecords({
                fontJson: window.fontManager?.currentFont?.babelfontData,
                hydratedGlyphs
            });
            const catalogCodepoints = new Map<string, number[]>();
            for (const record of overviewRecords) {
                if (record.name && record.codepoints?.length)
                    catalogCodepoints.set(record.name, record.codepoints);
            }
            const hydratedByName = new Map<string, { name: string }>();
            for (const glyph of hydratedGlyphs) {
                if (typeof glyph?.name === 'string' && glyph.name)
                    hydratedByName.set(glyph.name, glyph);
            }
            const overviewGlyphs = overviewRecords.map(
                (record) => hydratedByName.get(record.name) ?? record
            );
            this.glyphDataCache = {
                key,
                categories: new Map(),
                scripts: new Map(),
                catalogCodepoints,
                overviewRecords,
                overviewGlyphs,
                hydratedCount
            };
        }
        return this.glyphDataCache;
    }
    /**
     * Resolve GlyphData for either a hydrated `Glyph` model object or an
     * unhydrated `OverviewGlyphRecord` (matching `Glyph.glyphData` semantics).
     */
    private resolveGlyphDataForFilter(glyph: {
        name: string;
        codepoints?: number[];
        glyphData?: {
            general_category?: unknown;
            script?: unknown;
            script_extensions?: unknown;
        };
    }):
        | {
              general_category?: unknown;
              script?: unknown;
              script_extensions?: unknown;
          }
        | undefined {
        if ('glyphData' in glyph) return glyph.glyphData;
        const baseName = glyph.name.split('.', 1)[0] || glyph.name;
        const catalogCodepoints = this.glyphDataLookups()?.catalogCodepoints;
        const baseModel =
            baseName !== glyph.name
                ? window.currentFontModel?.findGlyph?.(baseName)
                : undefined;
        const baseCodepoints =
            baseName !== glyph.name
                ? (baseModel?.codepoints ?? catalogCodepoints?.get(baseName))
                : glyph.codepoints;
        const hasBase =
            baseName !== glyph.name &&
            (Boolean(baseModel) || catalogCodepoints?.has(baseName) === true);
        const targetName = hasBase ? baseName : glyph.name;
        const targetCodepoints = hasBase ? baseCodepoints : glyph.codepoints;
        return (
            glyphDataIndex.getGlyphDataForUnicode(
                targetCodepoints?.slice(0, 1)
            ) ||
            glyphDataIndex.getGlyphDataForName(targetName) ||
            (hasBase ? undefined : glyphDataIndex.getGlyphDataForName(baseName))
        );
    }
    /** A glyph's Unicode general category, or '' when glyph data has none. */
    private unicodeCategoryOf(glyph: { name: string }): string {
        const categories = this.glyphDataLookups()?.categories;
        const cached = categories?.get(glyph.name);
        if (cached !== undefined) return cached;
        const data = this.resolveGlyphDataForFilter(
            glyph as {
                name: string;
                codepoints?: number[];
                glyphData?: { general_category?: unknown };
            }
        );
        const category =
            typeof data?.general_category === 'string'
                ? data.general_category
                : '';
        categories?.set(glyph.name, category);
        return category;
    }
    /**
     * A glyph's writing scripts: its Script_Extensions codes, or its Script
     * name when it has none. Its own writing script is its Script. Glyphs
     * without glyph data take the writing script of their name suffix
     * (`lam_alef-ar`) when the catalog ties that suffix to one.
     */
    private unicodeScriptsOf(glyph: { name: string }): GlyphScripts {
        const lookups = this.glyphDataLookups()?.scripts;
        const cached = lookups?.get(glyph.name);
        if (cached !== undefined) return cached;
        const data = this.resolveGlyphDataForFilter(
            glyph as {
                name: string;
                codepoints?: number[];
                glyphData?: { script?: unknown; script_extensions?: unknown };
            }
        );
        let result: GlyphScripts = { scripts: [''], own: '' };
        if (data) {
            const own = typeof data.script === 'string' ? data.script : '';
            const extensions =
                typeof data.script_extensions === 'string'
                    ? data.script_extensions.split(/\s+/).filter(Boolean)
                    : Array.isArray(data.script_extensions)
                      ? data.script_extensions.filter(
                            (code: unknown): code is string =>
                                typeof code === 'string'
                        )
                      : [];
            result = {
                scripts: extensions.length > 0 ? extensions : [own],
                own
            };
        } else {
            const baseName = glyph.name.split('.', 1)[0] || '';
            const dash = baseName.lastIndexOf('-');
            const suffixScript =
                dash > 0
                    ? glyphDataIndex.scriptForNameSuffix(
                          baseName.slice(dash + 1)
                      )
                    : undefined;
            if (suffixScript)
                result = { scripts: [suffixScript], own: suffixScript };
        }
        lookups?.set(glyph.name, result);
        return result;
    }
    private yieldToMainThread(): Promise<void> {
        return new Promise((resolve) => {
            window.setTimeout(resolve, 0);
        });
    }
    /**
     * Classify glyphs in adaptive time-budgeted slices so Python filters yield
     * back to the browser between chunks instead of freezing the UI. Returns
     * `true` when aborted early by `shouldCancel`.
     */
    private async classifyGlyphsChunked(
        plugin: GlyphFilterPlugin,
        glyphs: ReadonlyArray<{ name?: string }>,
        shouldCancel?: () => boolean
    ): Promise<boolean> {
        if (
            this.isBuiltinJsPlugin(plugin) ||
            glyphs.length <=
                GlyphOverviewFilterManager.PYTHON_FILTER_INITIAL_BATCH_SIZE
        ) {
            if (shouldCancel?.()) return true;
            this.classifyGlyphs(plugin, glyphs);
            return false;
        }
        const namedGlyphs = glyphs.filter(
            (glyph): glyph is { name: string } =>
                typeof glyph?.name === 'string' && glyph.name.length > 0
        );
        if (namedGlyphs.length === 0) return false;
        this.ensureFilterSource(plugin);
        let offset = 0;
        let batchSize =
            GlyphOverviewFilterManager.PYTHON_FILTER_INITIAL_BATCH_SIZE;
        while (offset < namedGlyphs.length) {
            if (shouldCancel?.()) return true;
            const batch = namedGlyphs.slice(offset, offset + batchSize);
            const startedAt = performance.now();
            this.classifyGlyphs(plugin, batch);
            const elapsedMs = performance.now() - startedAt;
            offset += batch.length;
            if (offset < namedGlyphs.length) {
                if (elapsedMs <= 0) {
                    batchSize = Math.min(
                        GlyphOverviewFilterManager.PYTHON_FILTER_MAX_BATCH_SIZE,
                        batchSize * 2
                    );
                } else {
                    const scaled = Math.round(
                        batchSize *
                            (GlyphOverviewFilterManager.PYTHON_FILTER_SLICE_BUDGET_MS /
                                elapsedMs)
                    );
                    batchSize = Math.max(
                        1,
                        Math.min(
                            GlyphOverviewFilterManager.PYTHON_FILTER_MAX_BATCH_SIZE,
                            Math.min(batchSize * 2, scaled)
                        )
                    );
                }
                await this.yieldToMainThread();
            }
        }
        return shouldCancel?.() === true;
    }
    private classifyGlyphs(
        plugin: GlyphFilterPlugin,
        glyphs: ReadonlyArray<{ name?: string }>
    ): void {
        const namedGlyphs = glyphs.filter(
            (glyph): glyph is { name: string } =>
                typeof glyph?.name === 'string' && glyph.name.length > 0
        );
        if (namedGlyphs.length === 0) return;
        if (plugin.keyword === ALL_GLYPHS_FILTER_KEYWORD) {
            for (const glyph of namedGlyphs)
                plugin.classifications.set(glyph.name, { groups: [] });
            return;
        }
        const classifyBy = (
            classify: (
                glyph: (typeof namedGlyphs)[number]
            ) => GlyphClassification['groups'] | null
        ) => {
            for (const glyph of namedGlyphs) {
                const groups = classify(glyph);
                if (groups) plugin.classifications.set(glyph.name, { groups });
                else plugin.classifications.delete(glyph.name);
            }
        };
        if (plugin.keyword === 'com.context.encoded') {
            classifyBy((glyph) =>
                classifyEncodedGlyph(
                    glyph as { codepoints?: readonly number[] }
                )
            );
            return;
        }
        if (plugin.keyword === 'com.context.unencoded') {
            classifyBy((glyph) => {
                const codepoints = (glyph as { codepoints?: readonly number[] })
                    .codepoints;
                return !Array.isArray(codepoints) || codepoints.length === 0
                    ? []
                    : null;
            });
            return;
        }
        if (plugin.keyword === 'com.context.incompatible_outlines') {
            const batchIncompatible =
                namedGlyphs.length > 16
                    ? this.resolveBatchIncompatibleGlyphNames(namedGlyphs)
                    : null;
            if (batchIncompatible !== null) {
                classifyBy((glyph) =>
                    batchIncompatible.has(glyph.name) ? [] : null
                );
                return;
            }
            classifyBy((glyph) =>
                !(glyph as { isCompatible?: unknown }).isCompatible ? [] : null
            );
            return;
        }
        if (plugin.keyword === 'com.context.auto_qa_issues') {
            const font = window.currentFontModel;
            if (
                font &&
                namedGlyphs.length > 16 &&
                typeof font.findGlyph === 'function'
            ) {
                const issueNames = glyphNamesWithQaIssues(font);
                classifyBy((glyph) => (issueNames.has(glyph.name) ? [] : null));
                return;
            }
            classifyBy((glyph) =>
                (glyph as { hasQaIssues?: unknown }).hasQaIssues ? [] : null
            );
            return;
        }
        if (plugin.unicodeScripts !== undefined) {
            const wanted = plugin.unicodeScripts;
            for (const glyph of namedGlyphs) {
                const { scripts, own } = this.unicodeScriptsOf(glyph);
                if (scripts.some((script) => wanted.has(script))) {
                    plugin.classifications.set(glyph.name, {
                        groups: [],
                        own: wanted.has(own)
                    });
                } else plugin.classifications.delete(glyph.name);
            }
            return;
        }
        if (plugin.unicodeCategories !== undefined) {
            const wanted = plugin.unicodeCategories;
            classifyBy((glyph) =>
                wanted.has(this.unicodeCategoryOf(glyph)) ? [] : null
            );
            return;
        }
        this.ensureFilterSource(plugin);
        const pyodide = this.getFilterPyodide();
        const batchRunner =
            typeof pyodide.globals.get === 'function'
                ? pyodide.globals.get('_cp_classify_filter_batch')
                : undefined;
        if (typeof batchRunner === 'function') {
            const names = namedGlyphs.map((glyph) => glyph.name);
            let hasCatalogOnly = false;
            const catalogFlags = namedGlyphs.map((glyph) => {
                const isCatalogOnly =
                    (glyph as { hydrated?: boolean }).hydrated === false;
                if (isCatalogOnly) hasCatalogOnly = true;
                return isCatalogOnly;
            });
            try {
                const rawResult = withReadOnlyModelGuard(
                    'glyph filter classification',
                    () =>
                        batchRunner(
                            namedGlyphs,
                            names,
                            hasCatalogOnly ? catalogFlags : null,
                            plugin.isUserFilter
                                ? plugin.sourceNamespace
                                : plugin.instance,
                            plugin.isUserFilter === true,
                            hasCatalogOnly
                                ? (g: {
                                      name: string;
                                      codepoints?: number[];
                                  }) => this.resolveGlyphDataForFilter(g)
                                : null
                        )
                );
                const converted = this.toJsObject(rawResult);
                for (const [glyphName, classification] of Object.entries(
                    converted
                )) {
                    this.applyGlyphClassification(
                        plugin,
                        glyphName,
                        classification
                    );
                }
            } finally {
                (batchRunner as { destroy?: () => void }).destroy?.();
            }
            return;
        }
        pyodide.globals.set('__glyph_filter_glyphs', namedGlyphs);
        pyodide.globals.set(
            '__glyph_filter_is_user',
            plugin.isUserFilter === true
        );
        if (plugin.isUserFilter) {
            pyodide.globals.set(
                '__glyph_filter_namespace',
                plugin.sourceNamespace
            );
        } else pyodide.globals.set('__glyph_filter_instance', plugin.instance);
        try {
            const converted = this.toJsObject(
                withReadOnlyModelGuard('glyph filter classification', () =>
                    this.runFilterPython(FILTER_CLASSIFY_BATCH)
                )
            );
            for (const [glyphName, classification] of Object.entries(
                converted
            )) {
                this.applyGlyphClassification(
                    plugin,
                    glyphName,
                    classification
                );
            }
        } finally {
            this.deleteFilterGlobal(
                pyodide,
                '__glyph_filter_glyphs',
                '__glyph_filter_is_user',
                plugin.isUserFilter
                    ? '__glyph_filter_namespace'
                    : '__glyph_filter_instance'
            );
        }
    }
    private applyGlyphClassification(
        plugin: GlyphFilterPlugin,
        glyphName: string,
        classification: unknown
    ): void {
        plugin.classifications.delete(glyphName);
        if (classification === false) return;
        if (classification === true) {
            plugin.classifications.set(glyphName, { groups: [] });
            return;
        }
        if (!classification || typeof classification !== 'object') {
            throw new Error(
                'classify_glyph() must return True, False, or a mapping with groups.'
            );
        }
        const groups = (classification as { groups?: unknown }).groups;
        if (!Array.isArray(groups) || groups.length === 0) {
            throw new Error(
                'A classification mapping must contain a non-empty groups list.'
            );
        }
        const normalizedGroups = groups.map((group) => {
            if (
                !group ||
                typeof group !== 'object' ||
                typeof (group as { name?: unknown }).name !== 'string' ||
                !(group as { name: string }).name.trim() ||
                typeof (group as { color?: unknown }).color !== 'string' ||
                !(group as { color: string }).color.trim()
            ) {
                throw new Error(
                    'Each classification group requires non-empty name and color strings.'
                );
            }
            return {
                name: (group as { name: string }).name,
                color: (group as { color: string }).color
            };
        });
        plugin.classifications.set(glyphName, { groups: normalizedGroups });
    }
    private getFilterPyodide(): FilterPyodide {
        const pyodide = window.pyodide as FilterPyodide | undefined;
        if (!pyodide) throw new Error('Pyodide is not available.');
        return pyodide;
    }
    private runFilterPython(code: string): unknown {
        const pyodide = this.getFilterPyodide();
        const run = pyodide._originalRunPython || pyodide.runPython;
        if (typeof run !== 'function')
            throw new Error('Pyodide runPython is not available.');
        return run.call(pyodide, code);
    }
    private toJsObject(value: unknown): Record<string, unknown> {
        const converted = pyProxyToJs<unknown>(value, {
            createPyProxies: false,
            passThrough: true
        });
        return converted && typeof converted === 'object'
            ? (converted as Record<string, unknown>)
            : {};
    }
    private deleteFilterGlobal(
        pyodide: FilterPyodide,
        ...keys: string[]
    ): void {
        if (!pyodide.globals.delete) return;
        for (const key of keys) {
            if (pyodide.globals.has && !pyodide.globals.has(key)) continue;
            try {
                pyodide.globals.delete(key);
            } catch {
                // Pyodide's globals proxy raises KeyError when a key is absent.
            }
        }
    }
    private ensureFilterSource(plugin: GlyphFilterPlugin): void {
        if (plugin.sourceLoaded) return;
        const pyodide = this.getFilterPyodide();
        plugin.sourceNamespace = `__glyph_filter_${plugin.keyword.replace(/[^A-Za-z0-9_]/g, '_')}`;
        pyodide.globals.set('__glyph_filter_namespace', plugin.sourceNamespace);
        try {
            if (plugin.isUserFilter) {
                pyodide.globals.set(
                    '__glyph_filter_source',
                    plugin.pythonCode || ''
                );
                this.runFilterPython(FILTER_SOURCE_LOAD_USER);
            } else {
                pyodide.globals.set('__glyph_filter_instance', plugin.instance);
                this.runFilterPython(FILTER_SOURCE_LOAD_INSTANCE);
            }
        } finally {
            this.deleteFilterGlobal(
                pyodide,
                '__glyph_filter_namespace',
                plugin.isUserFilter
                    ? '__glyph_filter_source'
                    : '__glyph_filter_instance'
            );
        }
        plugin.sourceLoaded = true;
    }
    private materializePluginResults(plugin: GlyphFilterPlugin): void {
        const groups: Record<string, GroupDefinition> = {};
        const results: FilterResult[] = [];
        for (const [glyphName, classification] of plugin.classifications) {
            const names: string[] = [];
            for (const group of classification.groups) {
                names.push(group.name);
                groups[group.name] = {
                    description: group.name,
                    color: group.color
                };
            }
            results.push({ glyph_name: glyphName, groups: names });
        }
        plugin.groups = groups;
        plugin.lastResults = results;
    }
    private derivePluginResults(plugin: GlyphFilterPlugin): void {
        this.materializePluginResults(plugin);
        plugin.glyphCount = plugin.lastResults?.length ?? 0;
        plugin.hasError = false;
        plugin.hasNoFilterFunction = false;
    }
    /** Legacy internal adapter kept for count-refresh callers during migration. */
    private async executeFilter(
        plugin: GlyphFilterPlugin,
        _unusedSnapshot: string | null,
        _unusedBatch: GlyphFilterChangeBatch,
        shouldCancel?: () => boolean
    ): Promise<FilterExecutionResult> {
        await this.rebuildFilterCache(plugin, shouldCancel);
        return {
            results: plugin.lastResults || [],
            groups: plugin.groups || {},
            status: 'ok'
        };
    }
    /**
     * Process filter results: consolidate duplicates, normalize groups, resolve colors
     * This is used by both runFilter and runPluginForCount to ensure consistent handling.
     * Also auto-generates group definitions for raw colors without definitions.
     */
    private processFilterResults(
        results: FilterResult[],
        groups: Record<string, GroupDefinition>
    ): {
        results: FilterResult[];
        usedGroupKeywords: Set<string>;
        augmentedGroups: Record<string, GroupDefinition>;
    } {
        // Consolidate results: merge entries for the same glyph name
        // This handles the case where a glyph is yielded multiple times with different groups
        const consolidatedMap = new Map<string, FilterResult>();
        for (const result of results) {
            const existing = consolidatedMap.get(result.glyph_name);
            if (existing) {
                // Merge groups from both entries
                const existingGroups =
                    existing.groups || (existing.group ? [existing.group] : []);
                const newGroups =
                    result.groups || (result.group ? [result.group] : []);
                // Combine and deduplicate groups
                const mergedGroups = [
                    ...new Set([...existingGroups, ...newGroups])
                ];
                existing.groups = mergedGroups;
                // Clear 'group' field since we now have 'groups' array
                delete existing.group;
            } else consolidatedMap.set(result.glyph_name, { ...result });
        }
        let processedResults = Array.from(consolidatedMap.values());
        // Create augmented groups that includes auto-generated definitions for raw colors
        const augmentedGroups: Record<string, GroupDefinition> = { ...groups };
        // Normalize results: ensure 'groups' array and resolve colors
        // and collect all used group keywords
        const usedGroupKeywords = new Set<string>();
        processedResults = processedResults.map((result) => {
            // Build the groups array from either 'groups' or 'group'
            let resultGroups: string[] = [];
            if (result.groups && Array.isArray(result.groups))
                resultGroups = result.groups;
            else if (result.group) resultGroups = [result.group];
            // Collect used groups and auto-generate definitions for raw colors
            for (const g of resultGroups) {
                if (groups[g]) {
                    // Has a definition, use it
                    usedGroupKeywords.add(g);
                } else if (g) {
                    // No definition - check if the browser recognizes it as a valid CSS color
                    if (!augmentedGroups[g]) {
                        const isValidColor = this.isValidCssColor(g);
                        augmentedGroups[g] = {
                            description: g,
                            color: isValidColor ? g : '' // Empty string = no color
                        };
                    }
                    usedGroupKeywords.add(g);
                }
            }
            // Resolve group keywords to colors
            // Priority: 1) Match group definition key → use its color (if defined)
            //           2) No color defined → skip (no coloration)
            const resolvedColors: string[] = [];
            for (const g of resultGroups) {
                if (augmentedGroups[g] && augmentedGroups[g].color)
                    resolvedColors.push(augmentedGroups[g].color);
                // If no color defined, don't add anything - no coloration for this group
            }
            return {
                ...result,
                groups: resultGroups,
                color: resolvedColors[0] || undefined, // Primary color for display
                colors: resolvedColors.length > 0 ? resolvedColors : undefined
            };
        });
        return {
            results: processedResults,
            usedGroupKeywords,
            augmentedGroups
        };
    }
    /**
     * Check if a string is a valid CSS color by asking the browser to parse it
     * Returns true for hex, rgb(), hsl(), and named colors like 'red', 'lightblue'
     */
    private isValidCssColor(value: string): boolean {
        // Use a temporary element to test if browser recognizes the color
        const tempEl = document.createElement('div');
        tempEl.style.color = '';
        tempEl.style.color = value;
        // If the browser accepted the color, the style won't be empty
        // Note: invalid colors result in empty string
        return tempEl.style.color !== '';
    }
    private applyCountBadgeToElement(
        item: Element,
        plugin: GlyphFilterPlugin
    ): void {
        const count = item.querySelector('.glyph-filter-item-count');
        if (!count) return;
        if (plugin.hasError) {
            count.innerHTML =
                '<span class="material-symbols-outlined glyph-filter-error-icon">warning</span>';
            count.classList.add('has-error');
        } else if (plugin.hasNoFilterFunction) {
            count.textContent = '—';
            count.classList.remove('has-error');
        } else {
            count.textContent = String(plugin.glyphCount ?? '—');
            count.classList.remove('has-error');
        }
    }
    /**
     * Update the glyph count display for a plugin
     */
    private updatePluginCount(plugin: GlyphFilterPlugin): void {
        // Find the plugin item by keyword attribute
        const item = this.sidebarContainer?.querySelector(
            `.glyph-filter-item[data-plugin-keyword="${plugin.keyword}"]`
        );
        if (!item) return;
        this.applyCountBadgeToElement(item, plugin);
        if (plugin.hideWhenEmpty) this.updateEmptyFilterVisibility(plugin);
    }
    /**
     * Update sidebar count badges for many plugins in a single DOM sweep
     * followed by one visibility pass (avoids O(N^2) DOM scans across the
     * 174 writing-script filters).
     */
    private batchUpdatePluginCounts(
        plugins: readonly GlyphFilterPlugin[]
    ): void {
        if (!this.sidebarContainer || plugins.length === 0) return;
        const itemByKeyword = new Map<string, HTMLElement>();
        this.sidebarContainer
            .querySelectorAll<HTMLElement>(
                '.glyph-filter-item[data-plugin-keyword]'
            )
            .forEach((item) => {
                const kw = item.dataset.pluginKeyword;
                if (kw) itemByKeyword.set(kw, item);
            });
        let anyHideWhenEmpty = false;
        for (const plugin of plugins) {
            const item = itemByKeyword.get(plugin.keyword);
            if (item) this.applyCountBadgeToElement(item, plugin);
            if (plugin.hideWhenEmpty) anyHideWhenEmpty = true;
        }
        if (anyHideWhenEmpty) this.updateEmptyFilterVisibility();
    }
    /**
     * Update the group legend section based on filter results
     */
    private updateGroupLegend(
        plugin: GlyphFilterPlugin,
        usedGroupKeywords: Set<string>
    ): void {
        if (!this.groupLegendContainer) return;
        // Reset group filters
        this.activeGroupFilters.clear();
        const groups =
            usedGroupKeywords.size === 0 || !plugin.groups
                ? []
                : buildGlyphFilterLegendGroups(
                      plugin.groups,
                      usedGroupKeywords,
                      plugin.lastResults,
                      plugin.groupOrder
                  );
        // Click to toggle group filter by keyword
        this.groupElements = renderGlyphFilterLegend(
            this.groupLegendContainer,
            groups,
            (keyword, item, event) => {
                this.toggleGroupFilter(keyword, item, event);
            }
        );
        // Update highlighting for currently selected glyphs
        this.updateGroupHighlighting();
    }
    /**
     * Toggle a group filter on/off by keyword.
     * Normal click: selects only the clicked group.
     * Shift/Cmd/Ctrl click: adds/removes the clicked group from multi-selection.
     */
    private toggleGroupFilter(
        groupKeyword: string,
        itemElement: HTMLElement,
        event?: MouseEvent
    ): void {
        const isMultiSelect =
            event?.shiftKey || event?.metaKey || event?.ctrlKey;
        if (isMultiSelect) {
            // Multi-select mode: toggle individual group
            if (this.activeGroupFilters.has(groupKeyword)) {
                this.activeGroupFilters.delete(groupKeyword);
                itemElement.classList.remove('active');
            } else {
                this.activeGroupFilters.add(groupKeyword);
                itemElement.classList.add('active');
            }
        } else {
            // Single-select mode: toggle if already selected, otherwise select only this group
            if (
                this.activeGroupFilters.has(groupKeyword) &&
                this.activeGroupFilters.size === 1
            ) {
                // Clicking on the only selected group - unselect it
                this.activeGroupFilters.clear();
                itemElement.classList.remove('active');
            } else {
                // Clear all active filters first
                this.activeGroupFilters.clear();
                // Remove active class from all legend items
                if (this.groupLegendContainer) {
                    this.groupLegendContainer
                        .querySelectorAll('.glyph-filter-legend-item.active')
                        .forEach((el: any) => el.classList.remove('active'));
                }
                // Add this group
                this.activeGroupFilters.add(groupKeyword);
                itemElement.classList.add('active');
            }
        }
        // Apply group filter to glyph overview
        this.applyActiveFilterResults();
    }
    /**
     * Clear all group filter selections
     */
    public clearGroupSelection(): void {
        this.activeGroupFilters.clear();
        // Remove active class from all legend items
        if (this.groupLegendContainer) {
            this.groupLegendContainer
                .querySelectorAll('.glyph-filter-legend-item.active')
                .forEach((el: any) => el.classList.remove('active'));
        }
        // Re-apply filter to show all results
        this.applyActiveFilterResults();
    }
    /**
     * Show the glyphs that pass every active filter. Selected legend groups
     * first narrow the legend owner's glyphs (any selected group matches).
     * Tiles keep only the legend owner's colors.
     */
    private applyActiveFilterResults(): void {
        const owner = this.activeFilter;
        if (!this.glyphOverview || !owner) return;
        const ownerResults = (owner.lastResults ?? []).filter(
            (result) =>
                this.activeGroupFilters.size === 0 ||
                (result.groups ?? []).some((groupKeyword) =>
                    this.activeGroupFilters.has(groupKeyword)
                )
        );
        const others = this.activeFilters.filter((p) => p !== owner);
        const results = combineGlyphFilterResults<FilterResult>([
            { ...this.combineMode(owner), results: ownerResults },
            ...others.map((plugin) => ({
                ...this.combineMode(plugin),
                results: (plugin.lastResults ?? []).map((result) => ({
                    glyph_name: result.glyph_name
                }))
            }))
        ]);
        if (results.length === 0 && this.activeGroupFilters.size === 0) {
            this.glyphOverview.showFilterNotice(
                this.activeFilters.map((p) => p.display_name).join(', '),
                others.length > 0
                    ? 'No glyphs match the selected filters.'
                    : 'Filter executed successfully but returned no results.',
                'info'
            );
            return;
        }
        this.glyphOverview.setActiveFilter(results);
        this.glyphOverview.updateSelectedGlyphGroups();
    }
    /**
     * Update which groups are highlighted based on selected glyphs
     * Called from GlyphOverview when selection changes
     */
    public updateSelectedGlyphGroups(groups: Set<string>): void {
        this.selectedGlyphGroups = groups;
        this.updateGroupHighlighting();
    }
    /**
     * Update visual highlighting of group legend items based on selected glyphs
     */
    private updateGroupHighlighting(): void {
        if (!this.groupLegendContainer) return;
        // Update all group elements
        this.groupElements.forEach((element, keyword) => {
            if (this.selectedGlyphGroups.has(keyword))
                element.classList.add('selected-glyph-group');
            else element.classList.remove('selected-glyph-group');
        });
    }
    /**
     * Refresh all plugins (re-run active filter and update counts)
     */
    async refreshPlugins(options: RefreshPluginsOptions = {}): Promise<void> {
        return this.enqueueFilterWork(() => this.refreshPluginsWork(options));
    }
    private async refreshPluginsWork(
        options: RefreshPluginsOptions = {}
    ): Promise<void> {
        const generation = this.openGeneration;
        const hasActiveFilters = this.activeFilters.length > 0;
        const fontSnapshotJson =
            hasActiveFilters || !options.deferCounts
                ? this.getCurrentFontSnapshotJson()
                : null;
        if ((hasActiveFilters || !options.deferCounts) && !fontSnapshotJson) {
            this.scheduleRefreshRetry();
            return;
        }
        this.pluginRefreshInFlight = true;
        let deferredToBackground = false;
        try {
            const invalidated: GlyphFilterPlugin[] = [];
            for (const plugin of this.getAllLoadedPlugins()) {
                if (!this.canUseCachedFilterResults(plugin)) {
                    this.invalidatePluginCache(plugin, false);
                    invalidated.push(plugin);
                }
            }
            if (invalidated.length > 0)
                this.batchUpdatePluginCounts(invalidated);
            for (const active of [...this.activeFilters]) {
                if (generation !== this.openGeneration) return;
                if (this.canUseCachedFilterResults(active))
                    this.applyCachedFilterResults(active);
                else await this.runFilter(active);
            }
            if (generation !== this.openGeneration) return;
            // Populate all catalog-only built-in filter counts (Encoding,
            // Categories, Writing Scripts) in a single ~5ms pass right away so
            // the sidebar is immediately populated without waiting on a timer.
            const nonActiveCatalogPlugins = this.getAllLoadedPlugins().filter(
                (plugin) =>
                    !this.isActive(plugin) &&
                    this.isCatalogOnlyBuiltinPlugin(plugin)
            );
            if (nonActiveCatalogPlugins.length > 0) {
                await this.rebuildCatalogBuiltinFilterCaches(
                    nonActiveCatalogPlugins,
                    generation
                );
            }
            if (generation !== this.openGeneration) return;
            if (options.deferCounts) {
                // Defer the remaining non-catalog filters (outline
                // compatibility, Auto QA, and Python filters) until after the
                // browser paints the initial frame.
                this.deferredCountRefreshScheduled = true;
                deferredToBackground = true;
                window.setTimeout(() => {
                    this.deferredCountRefreshScheduled = false;
                    if (generation !== this.openGeneration) {
                        this.finishOpenRecount(generation);
                        return;
                    }
                    void this.enqueueFilterWork(async () => {
                        try {
                            await this.refreshNonActivePluginCounts(
                                fontSnapshotJson,
                                generation
                            );
                        } finally {
                            this.finishOpenRecount(generation);
                        }
                    });
                }, 0);
                return;
            }
            await this.refreshNonActivePluginCounts(
                fontSnapshotJson,
                generation
            );
        } finally {
            if (!deferredToBackground) this.finishOpenRecount(generation);
        }
    }
    private finishOpenRecount(generation?: number): void {
        this.pluginRefreshInFlight = false;
        if (generation === undefined || generation === this.openGeneration)
            this.openRecountPending = false;
    }
    private async refreshNonActivePluginCounts(
        fontSnapshotJson: string | null = null,
        generation: number = this.openGeneration
    ): Promise<void> {
        if (generation !== this.openGeneration) return;
        const snapshotJson =
            fontSnapshotJson || this.getCurrentFontSnapshotJson();
        if (!snapshotJson) {
            this.scheduleRefreshRetry();
            return;
        }
        const allPlugins = this.getAllLoadedPlugins();
        const nonActiveCatalogPlugins = allPlugins.filter(
            (plugin) =>
                !this.isActive(plugin) &&
                this.isCatalogOnlyBuiltinPlugin(plugin)
        );
        if (nonActiveCatalogPlugins.length > 0) {
            await this.rebuildCatalogBuiltinFilterCaches(
                nonActiveCatalogPlugins,
                generation
            );
            if (generation !== this.openGeneration) return;
        }
        // Run remaining built-in plugins (compatibility, Auto QA) and Python
        // plugins/user filters to update counts.
        let sliceStart = performance.now();
        for (const plugin of allPlugins) {
            if (generation !== this.openGeneration) return;
            if (
                this.isActive(plugin) ||
                this.isCatalogOnlyBuiltinPlugin(plugin)
            )
                continue;
            await this.runPluginForCount(
                plugin,
                snapshotJson,
                FULL_FILTER_REBUILD_BATCH,
                generation
            );
            sliceStart = await this.maybeYieldFilterSlice(sliceStart);
        }
    }
    /**
     * Run a plugin just to get the count (without applying to overview)
     */
    private async runPluginForCount(
        plugin: GlyphFilterPlugin,
        fontSnapshotJson: string | null = null,
        changeBatch: GlyphFilterChangeBatch = FULL_FILTER_REBUILD_BATCH,
        generation: number = this.openGeneration
    ): Promise<void> {
        if (!window.currentFontModel || generation !== this.openGeneration)
            return;
        if (plugin.validationDiagnostic) {
            plugin.hasError = true;
            plugin.glyphCount = 0;
            this.updatePluginCount(plugin);
            return;
        }
        const dataVersion = this.getCurrentDataVersion();
        if (this.canUseCachedFilterResults(plugin, dataVersion)) {
            plugin.glyphCount =
                plugin.glyphCount ?? plugin.lastResults?.length ?? 0;
            plugin.hasError = false;
            this.updatePluginCount(plugin);
            return;
        }
        const snapshotJson =
            fontSnapshotJson || this.getCurrentFontSnapshotJson();
        if (!snapshotJson) {
            this.scheduleRefreshRetry();
            return;
        }
        this.inFlightCountRequests += 1;
        let countTimeoutId: number | null = null;
        let timedOut = false;
        try {
            const countTimeoutMs = this.FILTER_TIMEOUT_MS + 2000;
            const execResult = (await Promise.race([
                this.executeFilter(
                    plugin,
                    snapshotJson,
                    changeBatch,
                    () => timedOut || generation !== this.openGeneration
                ),
                new Promise<never>((_, reject) => {
                    countTimeoutId = window.setTimeout(() => {
                        countTimeoutId = null;
                        timedOut = true;
                        reject(
                            new Error(
                                `Count refresh timeout after ${countTimeoutMs}ms`
                            )
                        );
                    }, countTimeoutMs);
                })
            ])) as FilterExecutionResult;
            if (generation !== this.openGeneration) return;
            if (!this.isActive(plugin)) {
                plugin.glyphCount = plugin.classifications.size;
                plugin.hasError = false;
                plugin.lastResults = undefined;
                plugin.groups = {};
                plugin.cachedDataVersion =
                    dataVersion === null ? undefined : dataVersion;
                this.updatePluginCount(plugin);
                return;
            }
            const results = execResult.results;
            plugin.groups = execResult.groups;
            // Process results (consolidate duplicates, normalize groups)
            const groups = plugin.groups || {};
            const { results: processedResults, augmentedGroups } =
                this.processFilterResults(results, groups);
            plugin.glyphCount = processedResults.length;
            plugin.hasError = false;
            plugin.lastResults = processedResults;
            plugin.groups = augmentedGroups;
            plugin.cachedDataVersion =
                dataVersion === null ? undefined : dataVersion;
            this.updatePluginCount(plugin);
        } catch (error) {
            console.error(
                `Error running plugin ${plugin.display_name} for count:`,
                error
            );
            plugin.hasError = true;
            this.updatePluginCount(plugin);
        } finally {
            if (countTimeoutId !== null) {
                window.clearTimeout(countTimeoutId);
                countTimeoutId = null;
            }
            this.inFlightCountRequests = Math.max(
                0,
                this.inFlightCountRequests - 1
            );
        }
    }
    private isPluginCountResolved(plugin: GlyphFilterPlugin): boolean {
        if (plugin.hasError || plugin.hasNoFilterFunction) return true;
        return (
            typeof plugin.glyphCount === 'number' &&
            Number.isFinite(plugin.glyphCount)
        );
    }
    getPluginCountResolutionStatus(): {
        loaded: boolean;
        inFlightCountRequests: number;
        deferredCountRefreshScheduled: boolean;
        refreshRetryPending: boolean;
        renderedPluginCount: number;
        unresolvedPlugins: Array<{
            keyword: string;
            displayName: string;
            hasError: boolean;
            hasNoFilterFunction: boolean;
            glyphCount: number | null;
        }>;
    } {
        const allLoadedPlugins = [...this.plugins, ...this.userFilters];
        const renderedKeywords = this.sidebarContainer
            ? Array.from(
                  this.sidebarContainer.querySelectorAll(
                      '.glyph-filter-item[data-plugin-keyword]'
                  )
              )
                  .map((item) =>
                      (item as HTMLElement).dataset.pluginKeyword?.trim()
                  )
                  .filter((keyword): keyword is string => Boolean(keyword))
            : [];
        const pluginsToValidate =
            renderedKeywords.length > 0
                ? allLoadedPlugins.filter((plugin) =>
                      renderedKeywords.includes(plugin.keyword)
                  )
                : allLoadedPlugins;
        const unresolvedPlugins = pluginsToValidate
            .filter((plugin) => !this.isPluginCountResolved(plugin))
            .map((plugin) => ({
                keyword: plugin.keyword,
                displayName: plugin.display_name,
                hasError: Boolean(plugin.hasError),
                hasNoFilterFunction: Boolean(plugin.hasNoFilterFunction),
                glyphCount:
                    typeof plugin.glyphCount === 'number'
                        ? plugin.glyphCount
                        : null
            }));
        return {
            loaded: this.loaded,
            inFlightCountRequests: this.inFlightCountRequests,
            deferredCountRefreshScheduled: this.deferredCountRefreshScheduled,
            refreshRetryPending: this.refreshRetryTimer !== null,
            renderedPluginCount: pluginsToValidate.length,
            unresolvedPlugins
        };
    }
    /**
     * Returns true once every currently loaded plugin has produced a stable count
     * (number, error state, or explicit no-filter-function state).
     */
    areAllLoadedPluginCountsResolved(): boolean {
        const status = this.getPluginCountResolutionStatus();
        return (
            status.loaded &&
            !status.refreshRetryPending &&
            !status.deferredCountRefreshScheduled &&
            status.inFlightCountRequests <= 0 &&
            status.renderedPluginCount !== 0 &&
            status.unresolvedPlugins.length === 0
        );
    }
    private async listFilterStoreEntries(
        folder: string
    ): Promise<Array<[string, { is_dir: boolean }]>> {
        const adapter = this.filterStore();
        if (!(await adapter.fileExists(folder))) return [];
        return Object.entries(await adapter.scanDirectory(folder));
    }
    /**
     * Names (without `.py`) of the filter files directly in `folder`.
     */
    async listFilterNamesInFolder(
        folder: string = this.USER_FILTERS_PATH
    ): Promise<string[]> {
        return (await this.listFilterStoreEntries(folder))
            .filter(
                ([name, info]) =>
                    !info.is_dir && name.toLowerCase().endsWith('.py')
            )
            .map(([name]) => name.slice(0, -3));
    }
    /** First free "New Filter", "New Filter 2", … in the Filters folder. */
    async getFreeFilterName(baseName: string = 'New Filter'): Promise<string> {
        return nextFreeFilterName(
            await this.listFilterNamesInFolder(),
            baseName
        );
    }
    private withManagedFilterWrite<T>(
        paths: string[],
        work: () => Promise<T>,
        cancelOnError = true
    ): Promise<T> {
        for (const path of paths)
            markManagedFileInternalWrite(SETTINGS_FOLDER_SOURCE_ID, path);
        const cancel = () => {
            if (cancelOnError) {
                for (const path of paths) {
                    cancelManagedFileInternalWrite(
                        SETTINGS_FOLDER_SOURCE_ID,
                        path
                    );
                }
            }
        };
        try {
            const promise = work();
            if (cancelOnError) promise.then(undefined, cancel);
            return promise;
        } catch (error) {
            cancel();
            throw error;
        }
    }
    /**
     * Write a new filter file `<folder>/<name>.py` with `code`, without any
     * UI, then refresh the sidebar. Rejects an invalid or taken name.
     * @returns the new file's path
     */
    async createFilterFile(
        name: string,
        code: string,
        folder: string = this.USER_FILTERS_PATH
    ): Promise<string> {
        const adapter = this.filterStore();
        const nameError = validateFilterName(
            name,
            await this.listFilterNamesInFolder(folder)
        );
        if (nameError) throw new Error(nameError);
        const filePath = `${folder}/${normalizeFilterName(name)}.py`;
        await this.withManagedFilterWrite([filePath], () =>
            adapter.writeFile(filePath, code)
        );
        console.log('[GlyphOverviewFilters] Created new filter:', filePath);
        // FileSystemObserver echo is suppressed via the internal-write marker.
        await this.discoverUserFilters();
        return filePath;
    }
    /** Current text of a filter file in the Settings Folder. */
    async readFilterFile(filePath: string): Promise<string> {
        const adapter = this.filterStore();
        const content = await adapter.readFile(filePath);
        return typeof content === 'string'
            ? content
            : new TextDecoder().decode(content);
    }
    /**
     * Write `code` to an existing filter file, renaming it first when
     * `newName` differs. The sidebar and an active filter refresh the same way
     * as after a Script Editor save or a sidebar rename.
     * @returns the file's path after the rename
     */
    async saveFilterFile(
        filePath: string,
        code: string,
        newName?: string
    ): Promise<string> {
        const adapter = this.filterStore();
        const slash = filePath.lastIndexOf('/');
        const folder = filePath.slice(0, slash);
        const oldFileName = filePath.slice(slash + 1);
        const oldName = normalizeFilterName(oldFileName);
        let targetPath = filePath;
        const records: unknown[] = [];
        if (newName !== undefined && normalizeFilterName(newName) !== oldName) {
            const nameError = validateFilterName(
                newName,
                await this.listFilterNamesInFolder(folder),
                oldName
            );
            if (nameError) throw new Error(nameError);
            const newFileName = `${normalizeFilterName(newName)}.py`;
            targetPath = `${folder}/${newFileName}`;
            await this.withManagedFilterWrite(
                [filePath, targetPath],
                () => adapter.renameItem(filePath, newFileName, false),
                false
            );
            filterChatRegistry.rename(filePath, targetPath);
            records.push({
                type: 'moved',
                changedHandle: { name: newFileName },
                relativePathMovedFrom: [oldFileName],
                relativePathComponents: [newFileName]
            });
        }
        await this.withManagedFilterWrite([targetPath], () =>
            adapter.writeFile(targetPath, code)
        );
        dispatchManagedFileChanged({
            pluginId: SETTINGS_FOLDER_SOURCE_ID,
            source: 'glyph-filter-editor',
            paths: [targetPath],
            records,
            internalWrite: true
        });
        return targetPath;
    }
    // ── User filter folders ─────────────────────────────────────────────
    private userTreeContainer: HTMLElement | null = null;
    /** Names of the folders directly in `folder`. */
    private async listFolderNamesIn(folder: string): Promise<string[]> {
        return (await this.listFilterStoreEntries(folder))
            .filter(([, info]) => info.is_dir)
            .map(([name]) => name);
    }
    /**
     * Ask for a folder name inline at the top of `parent` and create it.
     * Same input and rules as renaming a filter.
     */
    async promptNewUserFolder(
        parent: TreeNode,
        host?: HTMLElement
    ): Promise<void> {
        if (this.userFolderDepth(parent) >= USER_FILTER_MAX_FOLDER_DEPTH)
            return;
        const container = host ?? this.userTreeContainer;
        if (!container) return;
        container.querySelector('.glyph-filter-empty')?.remove();
        const row = document.createElement('div');
        row.className = 'glyph-filter-node-header glyph-filter-new-folder';
        row.style.setProperty(
            '--glyph-filter-node-depth',
            String(this.userFolderDepth(parent))
        );
        row.innerHTML =
            '<span class="glyph-filter-toggle material-symbols-outlined">folder</span>';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'glyph-filter-rename-input';
        input.placeholder = 'Folder name';
        row.appendChild(input);
        container.prepend(row);
        const name = await this.promptInlineNameInput(input, () => {
            row.remove();
        });
        if (name === null || !name.trim()) {
            this.renderSidebar();
            return;
        }
        try {
            await this.createUserFilterFolder(
                this.userFolderFsPath(parent),
                name
            );
        } catch (error) {
            alert(error instanceof Error ? error.message : String(error));
            this.renderSidebar();
        }
    }
    private promptInlineNameInput(
        input: HTMLInputElement,
        cleanup: () => void,
        options: { select?: boolean; stopEscapePropagation?: boolean } = {}
    ): Promise<string | null> {
        input.addEventListener('click', (e) => e.stopPropagation());
        input.focus();
        if (options.select) input.select();
        return new Promise<string | null>((resolve) => {
            let done = false;
            const finish = (value: string | null) => {
                if (done) return;
                done = true;
                cleanup();
                resolve(value);
            };
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    finish(input.value);
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    if (options.stopEscapePropagation !== false)
                        e.stopPropagation();
                    finish(null);
                }
            });
            input.addEventListener('blur', () => finish(input.value));
        });
    }
    private removeActiveFiltersMatching(
        predicate: (plugin: GlyphFilterPlugin) => boolean
    ): void {
        if (!this.activeFilters.some(predicate)) return;
        const remaining = this.activeFilters.filter((p) => !predicate(p));
        if (remaining.length === 0) this.clearActiveFilter();
        else {
            this.activeFilters = remaining;
            this.updateActiveItemClasses();
            this.saveActiveState();
            this.applyCachedFilterResults(this.activeFilter!);
        }
    }
    private dispatchUserFilterMoved(
        fromPath: string,
        toPath: string,
        fileName: string
    ): void {
        const relative = (path: string) =>
            path.slice(this.USER_FILTERS_PATH.length + 1).split('/');
        dispatchManagedFileChanged({
            pluginId: SETTINGS_FOLDER_SOURCE_ID,
            source: 'glyph-filter-editor',
            paths: [fromPath, toPath],
            records: [
                {
                    type: 'moved',
                    changedHandle: { name: fileName },
                    relativePathMovedFrom: relative(fromPath),
                    relativePathComponents: relative(toPath)
                }
            ],
            internalWrite: true
        });
    }
    /** Create `<parentFolder>/<name>` and refresh the sidebar. */
    async createUserFilterFolder(
        parentFolder: string,
        name: string
    ): Promise<string> {
        const adapter = this.filterStore();
        const trimmed = name.trim();
        const nameError = validateFilterName(
            trimmed,
            await this.listFolderNamesIn(parentFolder),
            undefined,
            'folder'
        );
        if (nameError) throw new Error(nameError);
        const folderPath = `${parentFolder}/${trimmed}`;
        await this.withManagedFilterWrite(
            [folderPath],
            () => adapter.createFolder(folderPath),
            false
        );
        await this.discoverUserFilters(true);
        return folderPath;
    }
    /**
     * Delete a folder under Filters/. A folder with filters or subfolders
     * asks first and says what goes with it.
     */
    async deleteUserFilterFolder(node: TreeNode): Promise<void> {
        const adapter = this.filterStore();
        const folderPath = this.userFolderFsPath(node);
        if (folderPath === this.USER_FILTERS_PATH) return;
        const files = await adapter.listFilesRecursive(folderPath, 3);
        const filters = files.filter((file) => file.path.endsWith('.py'));
        const otherFiles = files.length - filters.length;
        const subfolders = (await this.listUserFilterFolders()).filter(
            (folder) =>
                `${this.USER_FILTERS_PATH}/${folder}`.startsWith(
                    `${folderPath}/`
                )
        ).length;
        const contents: string[] = [];
        if (filters.length) {
            contents.push(
                `${filters.length} filter${filters.length === 1 ? '' : 's'}`
            );
        }
        if (subfolders) {
            contents.push(
                `${subfolders} subfolder${subfolders === 1 ? '' : 's'}`
            );
        }
        if (otherFiles) {
            contents.push(
                `${otherFiles} other file${otherFiles === 1 ? '' : 's'}`
            );
        }
        if (contents.length) {
            const proceed = await showProceedDialog(
                `Delete folder “${node.displayName}”?`,
                `It contains ${
                    contents.length > 1
                        ? `${contents.slice(0, -1).join(', ')} and ${contents[contents.length - 1]}`
                        : contents[0]
                }, which will be deleted with it. This cannot be undone.`,
                { proceedLabel: 'Delete', danger: true }
            );
            if (!proceed) return;
        }
        try {
            await this.withManagedFilterWrite(
                [folderPath, ...files.map((file) => file.path)],
                () => adapter.deleteItem(folderPath, true),
                false
            );
            const inside = (path: string | undefined) =>
                !!path && path.startsWith(`${folderPath}/`);
            for (const file of filters) filterChatRegistry.remove(file.path);
            this.removeActiveFiltersMatching((p) => inside(p.filePath));
            await this.discoverUserFilters(true);
        } catch (error) {
            this.reportFilterError(
                'Error deleting filter folder:',
                'Error deleting folder',
                error
            );
        }
    }
    /**
     * Move a user filter into another folder under Filters/. A filter with
     * the same name there is replaced only after the user confirms.
     * @returns the new path, or null when nothing moved
     */
    async moveUserFilter(
        filePath: string,
        targetFolder: string
    ): Promise<string | null> {
        const adapter = this.filterStore();
        const slash = filePath.lastIndexOf('/');
        const sourceFolder = filePath.slice(0, slash);
        const fileName = filePath.slice(slash + 1);
        if (sourceFolder === targetFolder) return null;
        if (
            targetFolder !== this.USER_FILTERS_PATH &&
            !targetFolder.startsWith(`${this.USER_FILTERS_PATH}/`)
        )
            return null;
        const name = normalizeFilterName(fileName);
        const existing = (
            await this.listFilterNamesInFolder(targetFolder)
        ).find((other) => other.toLowerCase() === name.toLowerCase());
        if (existing !== undefined) {
            const folderName =
                targetFolder === this.USER_FILTERS_PATH
                    ? 'Filters'
                    : targetFolder.slice(targetFolder.lastIndexOf('/') + 1);
            const replace = await showProceedDialog(
                `Replace “${existing}”?`,
                `A filter named “${existing}” already exists in “${folderName}”. Replace it with the one you are moving? This cannot be undone.`,
                { proceedLabel: 'Replace', danger: true }
            );
            if (!replace) return null;
        }
        const targetPath = `${targetFolder}/${fileName}`;
        try {
            const code = await this.readFilterFile(filePath);
            const existingPath =
                existing !== undefined
                    ? `${targetFolder}/${existing}.py`
                    : null;
            await this.withManagedFilterWrite(
                existingPath
                    ? [filePath, targetPath, existingPath]
                    : [filePath, targetPath],
                async () => {
                    if (existingPath) {
                        // Removed first, so a name that differs only in case does
                        // not keep the old spelling on case-insensitive disks.
                        await adapter.deleteItem(existingPath, false);
                        filterChatRegistry.remove(existingPath);
                    }
                    await adapter.writeFile(targetPath, code);
                    await adapter.deleteItem(filePath, false);
                },
                false
            );
        } catch (error) {
            this.reportFilterError(
                'Error moving filter:',
                'Error moving filter',
                error
            );
            await this.discoverUserFilters(true);
            return null;
        }
        filterChatRegistry.rename(filePath, targetPath);
        // Same refresh as a rename: an active filter stays active.
        this.dispatchUserFilterMoved(filePath, targetPath, fileName);
        return targetPath;
    }
    /** Accept user filters dropped on a folder (or the Filters root). */
    private setupUserFilterDropTarget(
        element: HTMLElement,
        folder: TreeNode
    ): void {
        const carriesFilter = (event: DragEvent) =>
            !!event.dataTransfer?.types.includes(USER_FILTER_DRAG_TYPE);
        element.addEventListener('dragover', (event) => {
            if (!carriesFilter(event)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            element.classList.add('drop-target');
        });
        element.addEventListener('dragleave', (event) => {
            if (
                event.relatedTarget instanceof Node &&
                element.contains(event.relatedTarget)
            )
                return;
            element.classList.remove('drop-target');
        });
        element.addEventListener('drop', (event) => {
            if (!carriesFilter(event)) return;
            event.preventDefault();
            event.stopPropagation();
            element.classList.remove('drop-target');
            const filePath = event.dataTransfer?.getData(USER_FILTER_DRAG_TYPE);
            if (filePath) {
                void this.moveUserFilter(
                    filePath,
                    this.userFolderFsPath(folder)
                );
            }
        });
    }
    /** Context menu of a user filter folder: new subfolder, delete. */
    private setupUserFolderContextMenu(
        element: HTMLElement,
        node: TreeNode,
        openContent: () => HTMLElement
    ): void {
        const canNest =
            this.userFolderDepth(node) < USER_FILTER_MAX_FOLDER_DEPTH;
        this.attachUserFilterContextMenu(
            element,
            [
                ...(canNest
                    ? [
                          {
                              action: 'new-subfolder',
                              icon: 'create_new_folder',
                              label: 'New Subfolder…'
                          },
                          'divider' as const
                      ]
                    : []),
                {
                    action: 'delete-folder',
                    icon: 'folder_delete',
                    label: 'Delete Folder…',
                    danger: true
                }
            ],
            (action) => {
                if (action === 'new-subfolder')
                    void this.promptNewUserFolder(node, openContent());
                else if (action === 'delete-folder')
                    void this.deleteUserFilterFolder(node);
            }
        );
    }
    /** Select a user filter in the sidebar, e.g. one the editor just created. */
    activateUserFilterByPath(filePath: string): void {
        const filter = this.userFilters.find((f) => f.filePath === filePath);
        if (!filter) return;
        const element = this.sidebarContainer?.querySelector<HTMLElement>(
            `.glyph-filter-item[data-plugin-keyword="${filter.keyword}"]`
        );
        if (element) void this.activateFilter(filter);
    }
    /**
     * Rename a filter file
     */
    private async renameFilter(
        plugin: GlyphFilterPlugin,
        element: HTMLElement
    ): Promise<void> {
        const filePath = plugin.filePath;
        if (!filePath) return;
        const adapter = this.filterStore();
        // Find the label element
        const labelElement = element.querySelector(
            '.glyph-filter-item-label'
        ) as HTMLElement;
        if (!labelElement) return;
        const fileName = filePath.split('/').pop() || '';
        // Strip .py extension for display
        const displayName = fileName.endsWith('.py')
            ? fileName.slice(0, -3)
            : fileName;
        // Create inline input
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'glyph-filter-rename-input';
        input.value = displayName;
        // Replace label with input
        labelElement.style.display = 'none';
        labelElement.parentNode!.insertBefore(input, labelElement.nextSibling);
        const submitted = await this.promptInlineNameInput(
            input,
            () => {
                if (input.parentNode) input.remove();
                labelElement.style.display = '';
            },
            { select: true, stopEscapePropagation: false }
        );
        if (submitted === null) return;
        let newName = submitted.trim();
        if (!newName || normalizeFilterName(newName) === displayName) return;
        try {
            const folder = filePath.slice(0, filePath.lastIndexOf('/'));
            const nameError = validateFilterName(
                newName,
                await this.listFilterNamesInFolder(folder),
                displayName
            );
            if (nameError) {
                alert(nameError);
                return;
            }
            newName = `${normalizeFilterName(newName)}.py`;
            const targetPath = `${folder}/${newName}`;
            await this.withManagedFilterWrite([filePath, targetPath], () =>
                adapter.renameItem(filePath, newName, false)
            );
            filterChatRegistry.rename(filePath, targetPath);
            console.log(
                '[GlyphOverviewFilters] Renamed:',
                filePath,
                '->',
                newName
            );
            // Refresh directly via managed-file event so OPFS and browsers
            // without FileSystemObserver stay in sync while suppressing
            // duplicate FileSystemObserver echoes.
            this.dispatchUserFilterMoved(filePath, targetPath, newName);
        } catch (error) {
            this.reportFilterError(
                '[GlyphOverviewFilters] Error renaming filter:',
                'Error renaming filter',
                error
            );
        }
    }
    /**
     * Delete a filter file
     */
    private async deleteFilter(plugin: GlyphFilterPlugin): Promise<void> {
        const filePath = plugin.filePath;
        if (!filePath) return;
        const fileName = filePath.split('/').pop() || '';
        // Confirm deletion
        if (!confirm(`Delete filter "${fileName}"?\n\nThis cannot be undone.`))
            return;
        const adapter = this.filterStore();
        try {
            await this.withManagedFilterWrite([filePath], () =>
                adapter.deleteItem(filePath, false)
            );
            console.log('[GlyphOverviewFilters] Deleted:', filePath);
            filterChatRegistry.remove(filePath);
            // Drop a deleted filter from the selection
            this.removeActiveFiltersMatching((p) => p === plugin);
            // Refresh directly so OPFS and browsers without FileSystemObserver
            // remove the deleted filter immediately; internal-write suppresses
            // duplicate FileSystemObserver echoes.
            await this.discoverUserFilters(true);
        } catch (error) {
            this.reportFilterError(
                '[GlyphOverviewFilters] Error deleting filter:',
                'Error deleting filter',
                error
            );
        }
    }
    /**
     * Get the list of loaded plugins
     */
    getPlugins(): GlyphFilterPlugin[] {
        return this.plugins;
    }
    /**
     * Check if plugins have been loaded
     */
    isLoaded(): boolean {
        return this.loaded;
    }
    /**
     * Get the currently active filter
     */
    getActiveFilter(): GlyphFilterPlugin | null {
        return this.activeFilter;
    }
    /**
     * Clear the active filter
     */
    clearActiveFilter(): void {
        if (this.activeFilter) {
            this.activeFilter = null;
            this.updateActiveItemClasses();
            this.saveActiveState();
            if (this.glyphOverview) this.glyphOverview.setActiveFilter(null);
            // Clear selected glyph groups highlighting
            this.selectedGlyphGroups.clear();
            this.updateGroupHighlighting();
        }
    }
}

// Create singleton instance
export const glyphOverviewFilterManager = new GlyphOverviewFilterManager();

// Make available on window for debugging
(window as any).glyphOverviewFilterManager = glyphOverviewFilterManager;
