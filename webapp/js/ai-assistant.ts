// AI Assistant for Font Editing Knowledge
// Streaming multi-round tool calling entirely on the client.
// Each round is one streaming request per tool-call cycle.
// Tools and instructions live in assistant-config.ts.

import { resolveWebsiteURL } from './website-url';
import { trackEditorEvent } from './editor-analytics';
import { withCampaignTags } from './campaign-tags';
import { Logger } from './logger';
import { fontFormatKind, fontFormatOf } from './font-windows/font-formats';
import {
    ASSISTANT_TOOLS,
    ASSISTANT_TOOL_CATEGORIES,
    AssistantTool,
    AssistantToolCategory,
    UsageMetrics
} from './assistant-config';
import tippy from 'tippy.js';
import 'tippy.js/dist/tippy.css';
import { getTheme } from './tippy-utils';
import {
    AssistantChatSession,
    type AssistantChatMessage,
    type AssistantRoundResult,
    type AssistantToolCall,
    type ChatAssistantEntry,
    type ChatFontDiffItem
} from './assistant/chat-session';
import {
    renderCompiledFontToSvg,
    renderComparisonFontSvgs,
    renderSvgToPngDataUrl
} from './assistant/font-renderer';
import {
    applyFontDiffToLiveFont,
    detectFontDiffConflicts,
    type FontDiffApplyBridge
} from './font-diff/font-diff-apply';
import type { FontDiff } from './font-diff/font-diff-model';
import { showNotice } from './font-windows/dialogs';
import { StagedFontWorkspace } from './font-diff/staged-font-workspace';
import {
    closeRustDoc,
    copyRustDoc,
    getRustDocBackend,
    getRustDocHandle,
    retainRustDocHandle,
    withSandboxWriteGuard,
    withSandboxWriteGuardSync
} from './rust-doc-store';
import { showChoiceDialog } from './ui/confirm-dialog';
import { openFontDiffPanel } from './ui/font-diff-panel/font-diff-panel';
import type { FontPreviewMode } from './ui/font-diff-panel/font-preview-card';
import {
    AssistantChatView,
    createToolCallDetailsElement,
    escapeHtml,
    formatUsageMetrics,
    highlightPython
} from './assistant/chat-view';
import { MAIN_ASSISTANT_PROFILE } from './assistant/profile';
import {
    createScriptEditorTarget,
    type PythonDocumentState,
    type PythonDocumentTarget
} from './assistant/python-target';
import {
    categorizeFeaturesForShaper as categorizeOpenTypeFeaturesForShaper,
    extractFontLanguageSystems as extractOpenTypeFontLanguageSystems,
    getFeatureDescription,
    getFeatureExecutionOrder,
    groupScriptsByShaper,
    parseFeatureClassGlyphMembers,
    resolveFeatureClassGlyphs
} from './opentype-features';
import { normalizeDocsId } from './link-navigation';
import { userspaceToDesignspace } from './locations';
import {
    type AssistantPromptExecutionContext,
    awaitActiveAssistantPythonExecutionSettled,
    getActiveAssistantPythonExecution,
    runAssistantPythonExecution
} from './assistant-execution-context';
import { awaitStableWorkerState } from './font-compilation';
import { seedCompilerFromCommittedFont } from './committed-font-seed';
import { SETTINGS_FOLDER_PATHS, settingsFolder } from './settings-folder';
import { createModalSearchControl } from './find-glyph-dialog';

function styledEl<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    cssText?: string,
    text?: string,
    className?: string
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (cssText) node.style.cssText = cssText;
    if (text !== undefined) node.textContent = text;
    return node;
}

function decodeUtf8(data: string | Uint8Array): string {
    return typeof data === 'string' ? data : new TextDecoder().decode(data);
}

function optionalTrimmedString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function sanitizeGlyphName(value: unknown): string | null {
    return typeof value === 'string' && value && value !== 'undefined'
        ? value
        : null;
}
import { getPythonDocumentKindInfo } from './python-document-kind';
import { getGlyphFilterEventAssistantView } from './glyph-filter-events';
import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';

type HandbookManifestNode = {
    id: string;
    title: string;
    kind: 'section' | 'page';
    path?: string;
    children?: HandbookManifestNode[];
};

function formatHandbookToc(nodes: HandbookManifestNode[], indent = ''): string {
    return nodes
        .map((node) => {
            if (node.kind === 'section') {
                const nested = formatHandbookToc(
                    node.children || [],
                    `${indent}  `
                );
                return `${indent}${node.title}/\n${nested}`;
            }
            return `${indent}${node.id} — ${node.title} (docs://${node.id})`;
        })
        .join('\n');
}

function normalizeHandbookTopic(topic: string): string {
    return normalizeDocsId(topic.replace(/\.\.\//g, ''));
}

function findHandbookPath(
    nodes: HandbookManifestNode[],
    topic: string
): string | null {
    const clean = normalizeHandbookTopic(topic);
    for (const node of nodes) {
        if (node.path && (node.id === clean || node.path === clean)) {
            return node.path;
        }
        if (node.children) {
            const nested = findHandbookPath(node.children, clean);
            if (nested) {
                return nested;
            }
        }
    }
    return null;
}

const console = new Logger('AIAssistant');

export { assistantErrorMessage } from './assistant/chat-session';

type BinaryFontWorkerState = {
    awaitWorkerDocumentSync?: () => Promise<void>;
    hasWorkerCacheDocument?: () => boolean;
    bootstrapWorkerCacheFromFontState?: (
        state: Uint8Array | ArrayBufferLike
    ) => Promise<void>;
    seedWorkerDocumentSet?: (
        documents: Array<{ documentId: string; bytes: Uint8Array }>
    ) => Promise<void>;
    compileCached?: (
        target: string,
        filename: string
    ) => Promise<{ result: Uint8Array }>;
    compileCommittedDebugFont?: (
        subsetGlyphs: string[],
        filename?: string,
        target?: string
    ) => Promise<{
        result: Uint8Array;
        filename: string;
        time_taken: number;
        fontHash: string;
        closureGlyphCount: number;
    }>;
};

type BinaryFontManagerState = {
    workerCacheUpdatePromise?: Promise<void> | null;
    isLocalSparseFont?: () => boolean;
    usesLocalSparseHydration?: () => boolean;
    hydrateAllLocalGlyphs?: () => Promise<void>;
    buildWorkerSeedYjsState?: () => Uint8Array | null;
    buildWorkerSeedDocumentSet?: () => Array<{
        documentId: string;
        bytes: Uint8Array;
    }> | null;
    deriveSubsetGlyphsFromText?: (text: string) => string[];
    resolveEditingTextForCompile?: (text?: string) => string;
    getEditingSubsetSnapshot?: () => string[];
    currentFont?: {
        sourcePlugin?: { getId?: () => string };
        path?: string;
        documentState: { changeVersion: number };
    };
};

type BinaryFontAnalysisWorkerState = BinaryFontWorkerState & {
    compileBinaryFont?: (
        target: string,
        filename: string,
        workerState: {
            awaitWorkerDocumentSync: () => Promise<void>;
            hasWorkerCacheDocument: () => boolean;
            getWorkerCacheUpdatePromise: () => Promise<void> | null;
            getFontRevisionKey: () => string;
        }
    ) => Promise<{ fontHash: string }>;
    getDebugCachedFontBytes?: (fontHash: string) => Promise<Uint8Array>;
    sendMessage?: (
        data: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
    inspectDebugCachedFont?: (
        fontHash: string,
        request: { fontIndex?: number; paths: string[] }
    ) => Promise<{ values: unknown[] }>;
};

type BinaryFontChildEntry = {
    path: string;
    label: string;
    kind: string;
    value: unknown;
};

type BinaryFontChildrenResult = {
    path: string;
    children: BinaryFontChildEntry[];
    truncated: boolean;
    note?: string;
};

type BinaryFontSurfaceEntry = {
    path: string;
    label: string;
    kind: 'collection' | 'leaf' | 'profile';
    description: string;
    pathTemplate?: string;
};

type BinaryFontSnapshotProfile = {
    name: string;
    description: string;
    inspectPaths: string[];
    listPaths: Array<{
        path: string;
        limit?: number;
    }>;
};

type PythonSyntaxCheck = {
    checked: boolean;
    valid: boolean;
    message: string;
    line?: number;
    offset?: number;
    text?: string;
};

const BINARY_FONT_SUMMARY_PATHS = [
    '/tables/head/unitsPerEm',
    '/tables/maxp/numGlyphs',
    '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=1/string',
    '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=2/string',
    '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=4/string',
    '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=5/string',
    '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=6/string',
    '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=0/string',
    '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=3/string'
];

const BINARY_FONT_SURFACE_COLLECTIONS: BinaryFontSurfaceEntry[] = [
    {
        path: '/tables',
        label: 'tables',
        kind: 'collection',
        description:
            'Top-level OpenType tables visible to the binary-font tools.'
    },
    {
        path: '/tables/name/records',
        label: 'name records',
        kind: 'collection',
        description:
            'Immediate `name` table records. Each child path is the exact leaf string path.',
        pathTemplate:
            '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=1/string'
    },
    {
        path: '/tables/fvar/axes',
        label: 'variation axes',
        kind: 'collection',
        description:
            'Immediate `fvar` axis records. Use the axis index to inspect leaf fields.',
        pathTemplate: '/tables/fvar/axes/index=0'
    },
    {
        path: '/tables/hmtx/metrics',
        label: 'horizontal metrics',
        kind: 'collection',
        description:
            'Glyph advance-width and side-bearing entries, addressed by glyph id.',
        pathTemplate: '/tables/hmtx/metrics/gid=42'
    },
    {
        path: '/tables/glyf',
        label: 'glyph outlines',
        kind: 'collection',
        description: 'Glyph ids that can be inspected for outline data.',
        pathTemplate: '/tables/glyf/gid=36/outline'
    }
];

const BINARY_FONT_SURFACE_LEAVES: BinaryFontSurfaceEntry[] = [
    {
        path: '/tables/head/unitsPerEm',
        label: 'unitsPerEm',
        kind: 'leaf',
        description: 'The head table units-per-em value.'
    },
    {
        path: '/tables/maxp/numGlyphs',
        label: 'numGlyphs',
        kind: 'leaf',
        description: 'The total glyph count from maxp.'
    },
    {
        path: '/tables/name/records/.../string',
        label: 'name string',
        kind: 'leaf',
        description:
            'Exact `name` string leaf values addressed by platform, encoding, language, and nameID.',
        pathTemplate:
            '/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=1/string'
    },
    {
        path: '/tables/fvar/axes/index=0/tag|minValue|defaultValue|maxValue|flags',
        label: 'axis fields',
        kind: 'leaf',
        description:
            'The individual leaf fields available beneath a variation axis node.',
        pathTemplate: '/tables/fvar/axes/index=0'
    },
    {
        path: '/tables/hmtx/metrics/gid=42/advanceWidth|sideBearing',
        label: 'metric fields',
        kind: 'leaf',
        description:
            'The individual advance-width and side-bearing leaves available for a metric node.',
        pathTemplate: '/tables/hmtx/metrics/gid=42'
    },
    {
        path: '/tables/cmap/codepoint=U+0041/gid',
        label: 'cmap gid',
        kind: 'leaf',
        description: 'Exact codepoint lookup for the cmap table.'
    },
    {
        path: '/tables/glyf/gid=36/outline',
        label: 'outline',
        kind: 'leaf',
        description: 'Exact glyph outline inspection by glyph id.'
    }
];

const BINARY_FONT_SNAPSHOT_PROFILES: BinaryFontSnapshotProfile[] = [
    {
        name: 'summary',
        description:
            'Small overview: unitsPerEm, glyph count, and the common name IDs.',
        inspectPaths: BINARY_FONT_SUMMARY_PATHS,
        listPaths: []
    },
    {
        name: 'names',
        description: 'Summary plus the full set of name records.',
        inspectPaths: BINARY_FONT_SUMMARY_PATHS,
        listPaths: [{ path: '/tables/name/records' }]
    },
    {
        name: 'variation',
        description: 'Summary plus the variation axis inventory.',
        inspectPaths: BINARY_FONT_SUMMARY_PATHS,
        listPaths: [{ path: '/tables/fvar/axes' }]
    },
    {
        name: 'metrics',
        description:
            'Summary plus a bounded sample of glyph metrics and outlines.',
        inspectPaths: BINARY_FONT_SUMMARY_PATHS,
        listPaths: [
            { path: '/tables/hmtx/metrics', limit: 32 },
            { path: '/tables/glyf', limit: 32 }
        ]
    },
    {
        name: 'review',
        description: 'Summary plus names and variation axes.',
        inspectPaths: BINARY_FONT_SUMMARY_PATHS,
        listPaths: [
            { path: '/tables/name/records' },
            { path: '/tables/fvar/axes' }
        ]
    },
    {
        name: 'full',
        description:
            'Summary plus names, variation axes, metrics, and a bounded glyph sample.',
        inspectPaths: BINARY_FONT_SUMMARY_PATHS,
        listPaths: [
            { path: '/tables/name/records' },
            { path: '/tables/fvar/axes' },
            { path: '/tables/hmtx/metrics', limit: 32 },
            { path: '/tables/glyf', limit: 32 }
        ]
    }
];

const BINARY_FONT_SUMMARY_KEYS = [
    'unitsPerEm',
    'numGlyphs',
    'familyName',
    'subfamilyName',
    'fullName',
    'version',
    'postScriptName',
    'copyright',
    'uniqueId'
] as const;

const BINARY_FONT_SNAPSHOT_LIST_KEYS: Record<string, string> = {
    '/tables/name/records': 'nameRecords',
    '/tables/fvar/axes': 'variationAxes',
    '/tables/hmtx/metrics': 'horizontalMetrics',
    '/tables/glyf': 'glyphs'
};

function matchesBinaryFontPathScope(
    entryPath: string,
    scope?: string
): boolean {
    const normalized = String(scope || '').trim();
    if (!normalized) {
        return true;
    }
    const prefix = normalized.endsWith('/') ? normalized : `${normalized}/`;
    return entryPath === normalized || entryPath.startsWith(prefix);
}

function getBinaryFontSurfaceDescription(path?: string): {
    collections: BinaryFontSurfaceEntry[];
    leaves: BinaryFontSurfaceEntry[];
    snapshotProfiles: BinaryFontSnapshotProfile[];
} {
    return {
        collections: BINARY_FONT_SURFACE_COLLECTIONS.filter((entry) =>
            matchesBinaryFontPathScope(entry.path, path)
        ),
        leaves: BINARY_FONT_SURFACE_LEAVES.filter((entry) =>
            matchesBinaryFontPathScope(entry.path, path)
        ),
        snapshotProfiles: BINARY_FONT_SNAPSHOT_PROFILES
    };
}

function searchBinaryFontSurface(
    query: string,
    withinPath?: string
): Array<Record<string, unknown>> {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) {
        return [];
    }

    const entries = [
        ...BINARY_FONT_SURFACE_COLLECTIONS,
        ...BINARY_FONT_SURFACE_LEAVES,
        ...BINARY_FONT_SNAPSHOT_PROFILES.map((profile) => ({
            path: `snapshot:${profile.name}`,
            label: profile.name,
            kind: 'profile' as const,
            description: profile.description,
            pathTemplate: profile.inspectPaths[0] || ''
        }))
    ].filter((entry) => matchesBinaryFontPathScope(entry.path, withinPath));

    return entries
        .filter((entry) =>
            [
                entry.path,
                entry.label,
                entry.kind,
                entry.description,
                entry.pathTemplate || ''
            ]
                .join('\n')
                .toLowerCase()
                .includes(normalizedQuery)
        )
        .map(({ kind, path, label, description, pathTemplate }) => ({
            kind,
            path,
            label,
            description,
            pathTemplate
        }));
}

async function searchBinaryFontChildren(
    analysisCompiler: BinaryFontAnalysisWorkerState,
    fontHash: string,
    path: string,
    query: string,
    fontIndex: number,
    limit?: number
): Promise<{
    query: string;
    fontHash: string;
    withinPath: string;
    matches: Array<Record<string, unknown>>;
}> {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) {
        return {
            query,
            fontHash,
            withinPath: path,
            matches: []
        };
    }

    const listed = await fetchBinaryFontChildren(
        analysisCompiler,
        fontHash,
        path,
        fontIndex,
        limit
    );
    const matches = listed.children
        .filter((child) =>
            JSON.stringify(child).toLowerCase().includes(normalizedQuery)
        )
        .map((child) => ({
            kind: child.kind,
            path: child.path,
            label: child.label,
            value: child.value
        }));

    return {
        query,
        fontHash,
        withinPath: path,
        matches
    };
}

async function fetchBinaryFontChildren(
    analysisCompiler: BinaryFontAnalysisWorkerState,
    fontHash: string,
    path: string,
    fontIndex: number,
    limit?: number
): Promise<BinaryFontChildrenResult> {
    if (typeof analysisCompiler.sendMessage !== 'function') {
        throw new Error(
            'list_binary_font_children is not available in the analysis compiler.'
        );
    }

    const result = await analysisCompiler.sendMessage({
        type: 'listDebugCachedFontChildren',
        fontHash,
        requestJson: JSON.stringify({
            fontIndex,
            path,
            limit
        })
    });

    if (typeof result?.result !== 'string') {
        throw new Error(
            `Worker returned no child-list result for font hash ${fontHash}`
        );
    }

    try {
        return JSON.parse(result.result) as BinaryFontChildrenResult;
    } catch (error) {
        throw new Error(
            `Worker returned invalid child-list JSON: ${String(error)}`
        );
    }
}

async function buildBinaryFontSnapshot(
    analysisCompiler: BinaryFontAnalysisWorkerState,
    fontHash: string,
    profileName: string,
    fontIndex: number
): Promise<string> {
    const normalizedProfile = profileName.trim().toLowerCase();
    const profile = BINARY_FONT_SNAPSHOT_PROFILES.find(
        (entry) => entry.name === normalizedProfile
    );
    if (!profile) {
        throw new Error(`Unknown snapshot profile: ${profileName}`);
    }

    if (typeof analysisCompiler.inspectDebugCachedFont !== 'function') {
        throw new Error(
            'snapshot_binary_font requires the binary inspection compiler.'
        );
    }

    const summary = await analysisCompiler.inspectDebugCachedFont(fontHash, {
        fontIndex,
        paths: profile.inspectPaths
    });
    const summaryRecord = Object.fromEntries(
        BINARY_FONT_SUMMARY_KEYS.map((key, index) => [
            key,
            summary.values[index] ?? null
        ])
    );

    const result: Record<string, unknown> = {
        fontHash,
        profile: profile.name,
        summary: summaryRecord
    };

    for (const listRequest of profile.listPaths) {
        const listed = await fetchBinaryFontChildren(
            analysisCompiler,
            fontHash,
            listRequest.path,
            fontIndex,
            listRequest.limit
        );
        result[
            BINARY_FONT_SNAPSHOT_LIST_KEYS[listRequest.path] ?? listRequest.path
        ] = listed;
    }

    return JSON.stringify(result);
}

const BINARY_FONT_API_DOCS = `Binary font tools use a discover -> inspect workflow.

1. Call compile_binary_font first. It returns only a stable 16-hex-digit fontHash, not a glyph count. Target "full" compiles every glyph in the committed font. Target "subset" requires text and compiles the layout closure of that text.
2. Use describe_binary_font to see which path families, child collections, and snapshot profiles are supported. This is static guidance only; it does not require a fontHash.
3. Use search_binary_font_surface to search the static binary-font surface metadata, path families, and snapshot profiles by keyword. Use this before compiling when you are still discovering the tool surface.
4. Use list_binary_font_children to enumerate the immediate children of a compiled font collection path such as /tables/name/records or /tables/fvar/axes. This requires a fontHash because it reads the compiled font.
5. Use search_binary_font_children to search actual child entries inside one compiled font subtree. It requires both fontHash and a collection path; use it after listing or when you already know the subtree you want to inspect. The legacy search_binary_font name is kept only for compatibility.
6. Use snapshot_binary_font to fetch curated bundles. Profiles are exact: summary (unitsPerEm, numGlyphs, and the common name IDs), names (summary + all name records), variation (summary + all variation axes), metrics (summary + bounded glyph metrics and glyph samples), review (summary + names + variation), and full (summary + names + variation + metrics + glyph samples).
7. Pass a fontHash to inspect_binary_font only when you already know the exact leaf paths you want. inspect_binary_font never compiles implicitly and returns {"values": [...]} in request order.

Supported exact inspection paths include:
- /tables/head/unitsPerEm
- /tables/maxp/numGlyphs
- /tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=1/string
- /tables/fvar/axes/index=0 and /tables/fvar/axes/index=0/tag|minValue|defaultValue|maxValue|flags
- /tables/hmtx/metrics/gid=42/advanceWidth|sideBearing
- /tables/cmap/codepoint=U+0041/gid
- /tables/glyf/gid=36/outline

The discovery and inspection helpers are bounded to 64 exact inspection paths, 256 list entries, 4096 raw string bytes, 256 KiB request bytes, and 64 KiB serialized output. Missing tables, records, glyphs, and cmap entries return null. Malformed fonts, invalid indexes, unknown paths, and exceeded limits fail visibly.

shape_binary_font accepts text plus an optional HarfBuzz feature map, for example {"liga": false, "kern": true}, and a userspace variationLocation. It returns glyph names, gids, advances, offsets, and clusters for the compiled hash.`;

/** Wait until the committed Yjs worker state and visible font revision settle. */
async function awaitStableBinaryFontWorkerState(
    fontManager: BinaryFontManagerState,
    fontCompilation: BinaryFontWorkerState,
    getFontRevisionKey: () => string
): Promise<void> {
    if (
        typeof fontCompilation.awaitWorkerDocumentSync !== 'function' ||
        typeof fontCompilation.hasWorkerCacheDocument !== 'function'
    ) {
        throw new Error(
            'Binary-font analysis worker synchronization is not available yet.'
        );
    }

    await awaitStableWorkerState(
        {
            awaitWorkerDocumentSync: () =>
                fontCompilation.awaitWorkerDocumentSync!(),
            hasWorkerCacheDocument: () =>
                fontCompilation.hasWorkerCacheDocument!(),
            getWorkerCacheUpdatePromise: () =>
                fontManager.workerCacheUpdatePromise,
            getFontRevisionKey
        },
        {
            unavailable:
                'Binary-font analysis worker synchronization is not available yet.',
            notReady:
                'Binary-font analysis requires the current font to finish synchronizing to the compiler worker.',
            unstable:
                'Binary-font analysis could not stabilize the current font revision. Retry after editing settles.'
        }
    );
}

type BinaryFontRuntime = {
    fontManager?: BinaryFontManagerState;
    fontCompilation?: BinaryFontWorkerState;
    fullFontCompilation?: BinaryFontAnalysisWorkerState;
    shapeTextWithFontDetailed?: (
        fontBytes: Uint8Array,
        text: string,
        options?: {
            features?:
                string | string[] | Record<string, boolean | number | string>;
            variationLocation?: Record<string, number>;
        }
    ) => Promise<{
        glyphs: string[];
        gids: number[];
        advances: number[];
        advancesY: number[];
        offsetsX: number[];
        offsetsY: number[];
        clusters: number[];
    }>;
};

function getBinaryFontRuntime(): BinaryFontRuntime {
    return window as unknown as BinaryFontRuntime;
}

function isAssistantEditPreviewActive(): boolean {
    const outlineEditor = window.glyphCanvas?.outlineEditor;
    return Boolean(
        outlineEditor?.draggingSomething ||
        outlineEditor?.isPreviewMode ||
        outlineEditor?.hasPendingKeyboardPreviewCommit()
    );
}

function assertBinaryFontMainWindow(toolName: string): void {
    if (window.windowRole && !window.windowRole.isMainWindow()) {
        throw new Error(`${toolName} is only available in the main window.`);
    }
    if (isAssistantEditPreviewActive()) {
        throw new Error(
            `${toolName} is unavailable while an edit preview is active. Retry after the edit commits.`
        );
    }
}

function requireBinaryFontAnalysisCompiler(
    toolName: string,
    options?: {
        requireSeparate?: boolean;
        requireInspect?: boolean;
        requireSendMessage?: boolean;
    }
): BinaryFontAnalysisWorkerState {
    const runtime = getBinaryFontRuntime();
    const analysisCompiler = runtime.fullFontCompilation;
    if (
        !analysisCompiler ||
        ((options?.requireSendMessage ?? true) &&
            !analysisCompiler.sendMessage) ||
        (options?.requireInspect &&
            typeof analysisCompiler.inspectDebugCachedFont !== 'function')
    ) {
        throw new Error(`${toolName} analysis compiler is not available yet.`);
    }
    if (
        options?.requireSeparate &&
        runtime.fontCompilation === analysisCompiler
    ) {
        throw new Error(`${toolName} requires a separate analysis compiler.`);
    }
    return analysisCompiler;
}

function assertOptionalPlainObject(value: unknown, name: string): void {
    if (
        value !== undefined &&
        (typeof value !== 'object' || value === null || Array.isArray(value))
    ) {
        throw new Error(`${name} must be an object when provided.`);
    }
}

function filterFiniteNumberRecord(value: unknown): Record<string, number> {
    if (!value || typeof value !== 'object') {
        return {};
    }
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).filter(
            ([, entry]) => typeof entry === 'number' && Number.isFinite(entry)
        )
    ) as Record<string, number>;
}

function requireTrimmedString(value: unknown, errorMessage: string): string {
    const trimmed = String(value || '').trim();
    if (!trimmed) {
        throw new Error(errorMessage);
    }
    return trimmed;
}

function requireBinaryFontHash(args: Record<string, unknown>): string {
    return requireTrimmedString(
        args.fontHash,
        'Missing required parameter: fontHash. Call compile_binary_font first.'
    );
}

function assertOptionalNonNegativeInt(
    value: unknown,
    name: 'fontIndex' | 'limit'
): void {
    if (
        value !== undefined &&
        (!Number.isInteger(value) || (value as number) < 0)
    ) {
        throw new Error(
            `${name} must be a non-negative integer when provided.`
        );
    }
}

async function prepareBinaryFontAnalysisWorker(
    fontManager: BinaryFontManagerState,
    editingCompiler: BinaryFontWorkerState,
    analysisCompiler: BinaryFontAnalysisWorkerState,
    getFontRevisionKey: () => string
): Promise<void> {
    const awaitStableAndCheckReady = async (): Promise<boolean> => {
        await awaitStableBinaryFontWorkerState(
            fontManager,
            editingCompiler,
            getFontRevisionKey
        );
        if (isAssistantEditPreviewActive()) {
            throw new Error(
                'Binary-font analysis is unavailable while an edit preview is active. Retry after the edit commits.'
            );
        }
        return Boolean(analysisCompiler.hasWorkerCacheDocument?.());
    };
    if (await awaitStableAndCheckReady()) return;

    if (
        fontManager.usesLocalSparseHydration?.() ??
        fontManager.isLocalSparseFont?.()
    ) {
        const fontBeforeHydration = fontManager.currentFont;
        await fontManager.hydrateAllLocalGlyphs?.();
        if (
            fontBeforeHydration !== undefined &&
            fontManager.currentFont !== fontBeforeHydration
        ) {
            throw new Error(
                'The active font changed while preparing binary-font analysis.'
            );
        }
        if (await awaitStableAndCheckReady()) return;
    }

    await seedCompilerFromCommittedFont(fontManager, analysisCompiler, {
        unavailable: 'Binary-font analysis isolated compiler is not ready yet.',
        noSnapshot:
            'Binary-font analysis could not snapshot the committed font state.'
    });
}

function getBinaryFontAnalysisWorkerState(
    analysisCompiler: BinaryFontAnalysisWorkerState
) {
    if (
        typeof analysisCompiler.awaitWorkerDocumentSync !== 'function' ||
        typeof analysisCompiler.hasWorkerCacheDocument !== 'function'
    ) {
        throw new Error(
            'Binary-font analysis isolated compiler synchronization is not ready yet.'
        );
    }
    return {
        awaitWorkerDocumentSync: () =>
            analysisCompiler.awaitWorkerDocumentSync!(),
        hasWorkerCacheDocument: () =>
            analysisCompiler.hasWorkerCacheDocument!(),
        getWorkerCacheUpdatePromise: () => null,
        getFontRevisionKey: () => 'binary-analysis-worker'
    };
}

/** By what `PatchSyncEngine.whyItemStays` answers. */
const CARD_NOT_UNDONE: Record<string, string> = {
    'gone': 'Undo didn’t run: these changes are no longer in the history. Nothing was changed.',
    'undone': 'Undo didn’t run: these changes are undone already.',
    'changed-since':
        'Undo didn’t run: you changed the same parts of the font after these changes. Undo your later changes first. Nothing was changed.'
};

class AIAssistant {
    [key: string]: any;

    messagesContainer: HTMLElement | null;
    /** “Assistant credit used up” was reported for this page. */
    reportedNoAccess = false;
    promptInput: HTMLTextAreaElement | null;
    sendButton: HTMLElement | null;
    chatContainer: HTMLElement | null;
    loginContainer: HTMLElement | null;
    subscriptionContainer: HTMLElement | null;

    isAuthenticated: boolean;
    subscription: any;
    binaryFontApiDocsViewed: boolean;
    private activeTurnBeforeHandle = new Map<
        AssistantChatSession,
        { handle: number; token: object }
    >();
    private activeTurnDiffCards = new Map<
        AssistantChatSession,
        Array<{ entry: ChatAssistantEntry; item: ChatFontDiffItem }>
    >();
    private livePromptBaseHandle: { handle: number; token: object } | null =
        null;
    private compiledFontCache = new Map<
        string,
        {
            bytes: Uint8Array;
            sourceHandle: number;
            baseHandle: number | null;
            subsetGlyphs?: string[];
            text?: string;
        }
    >();
    /** The panel's conversation. Other chats create their own sessions. */
    readonly session: AssistantChatSession;
    chatView: AssistantChatView | null;

    constructor() {
        this.messagesContainer = null;
        this.promptInput = null;
        this.sendButton = null;
        this.chatContainer = null;
        this.loginContainer = null;
        this.subscriptionContainer = null;
        this.isAuthenticated = false;
        this.subscription = null;
        this.binaryFontApiDocsViewed = false;
        this.chatView = null;
        this.session = new AssistantChatSession({
            profile: MAIN_ASSISTANT_PROFILE,
            target: createScriptEditorTarget(),
            // Late-bound, so the panel's executeToolCall and streamRound stay
            // the seams tests and callers replace.
            host: {
                executeToolCall: (toolCall, session) =>
                    this.executeToolCall(toolCall, session),
                streamRound: (...args) => this.streamRound(...args)
            },
            allowEdits:
                localStorage.getItem('assistantAllowFontEdits') === 'true',
            createStagedWorkspace: () => new StagedFontWorkspace()
        });
        this.session.on('streaming-changed', ({ streaming }) => {
            if (streaming) {
                this.showStreamIndicator();
                if (this.session.allowEdits) {
                    this.captureLivePromptBaseline();
                }
            } else {
                this.hideStreamIndicator();
            }
            this.updateAssistantEditToggle();
            if (this.sendButton)
                (this.sendButton as HTMLButtonElement).disabled = streaming;
        });
        this.session.on('usage', () => this.updateSessionMetricsBar());
        this.session.on('turn-finished', () => {
            this.finalizeSandboxTurn(this.session);
            this.releaseLivePromptBaseline();
        });
        this.session.on('reset', () => {
            this.clearSessionTurnState(this.session);
            this.updateStagedChangesIndicator();
        });

        this.initUI();
        this.checkAuthenticationStatus();
    }

    // The panel's chat state lives on its session.
    get isStreaming(): boolean {
        return this.session.isStreaming;
    }

    get abortController(): AbortController | null {
        return this.session.abortController;
    }

    get messages(): Array<{ role: string; content: string }> {
        return this.session.messages;
    }

    get conversationMessages(): AssistantChatMessage[] {
        return this.session.conversationMessages;
    }

    get sessionTotals(): UsageMetrics {
        return this.session.sessionTotals;
    }

    get allowFontEdits(): boolean {
        return this.session.allowEdits;
    }

    set allowFontEdits(value: boolean) {
        this.session.allowEdits = value;
    }

    get activePromptContext(): AssistantPromptExecutionContext | null {
        return this.session.activePromptContext;
    }

    set activePromptContext(context: AssistantPromptExecutionContext | null) {
        this.session.activePromptContext = context;
    }

    canUseAssistant() {
        return this.subscription?.canUseAssistant === true;
    }

    getWebsiteURL() {
        return resolveWebsiteURL();
    }

    async checkAuthenticationStatus() {
        if (!window.authManager) {
            setTimeout(() => this.checkAuthenticationStatus(), 100);
            return;
        }
        const originalCallback = window.authManager.onAuthStateChanged;
        window.authManager.onAuthStateChanged = (
            isAuthenticated: boolean,
            user: any,
            subscription: any
        ) => {
            this.isAuthenticated = isAuthenticated;
            this.subscription = subscription;
            this.updateAuthUI();
            if (originalCallback)
                originalCallback.call(
                    window.authManager,
                    isAuthenticated,
                    user,
                    subscription
                );
        };
        const user = await window.authManager.checkAuthStatus();
        this.isAuthenticated = !!user;
        this.subscription = window.authManager.subscription;
        this.updateAuthUI();
    }

    updateAuthUI() {
        const chatContainer = document.getElementById(
            'assistant-chat-container'
        );
        const loginContainer = document.getElementById(
            'assistant-login-container'
        );
        const subscriptionContainer = document.getElementById(
            'assistant-subscription-container'
        );
        if (!chatContainer || !loginContainer || !subscriptionContainer) return;

        if (!this.isAuthenticated) {
            chatContainer.style.display = 'flex';
            chatContainer.classList.add('assistant-input-only');
            loginContainer.style.display = 'flex';
            subscriptionContainer.style.display = 'none';
            this.lockAssistantInput(true);
        } else if (!this.canUseAssistant()) {
            if (!this.reportedNoAccess) {
                // Signed in, but the free credit is used up and there is
                // no plan: the step before an upgrade.
                this.reportedNoAccess = true;
                trackEditorEvent('Assistant credit used up');
            }
            chatContainer.style.display = 'none';
            chatContainer.classList.remove('assistant-input-only');
            loginContainer.style.display = 'none';
            subscriptionContainer.style.display = 'flex';
            this.lockAssistantInput(true);
        } else {
            chatContainer.style.display = 'flex';
            chatContainer.classList.remove('assistant-input-only');
            loginContainer.style.display = 'none';
            subscriptionContainer.style.display = 'none';
            this.lockAssistantInput(false);
        }
    }

    lockAssistantInput(locked: boolean) {
        if (this.promptInput) {
            this.promptInput.disabled = locked;
            if (locked) {
                this.promptInput.blur();
            }
        }
        if (this.sendButton) {
            (this.sendButton as HTMLButtonElement).disabled =
                locked || this.isStreaming;
        }
    }

    initUI() {
        this.promptInput = document.getElementById(
            'assistant-prompt'
        ) as HTMLTextAreaElement | null;
        this.sendButton = document.getElementById('assistant-send-btn');
        this.messagesContainer = document.getElementById('assistant-messages');
        this.chatContainer = document.getElementById(
            'assistant-chat-container'
        );
        this.loginContainer = document.getElementById(
            'assistant-login-container'
        );
        this.subscriptionContainer = document.getElementById(
            'assistant-subscription-container'
        );
        if (!this.sendButton || !this.promptInput || !this.messagesContainer) {
            console.warn('Assistant UI elements not found');
            return;
        }
        this.chatView = new AssistantChatView(
            this.messagesContainer,
            this.session
        );

        this.sendButton.addEventListener('click', (e: Event) => {
            e.stopPropagation();
            this.sendPrompt();
        });
        this.promptInput.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                this.sendPrompt();
            }
        });

        const loginBtn = document.getElementById('assistant-login-btn');
        if (loginBtn)
            loginBtn.addEventListener('click', () => {
                void window.authManager?.signIn({
                    reason: 'Sign in to use the Assistant.'
                });
            });

        const accountBtn = document.getElementById('assistant-account-btn');
        if (accountBtn)
            // A new tab, so open fonts stay open.
            accountBtn.addEventListener('click', () => {
                window.open(
                    withCampaignTags(`${this.getWebsiteURL()}/account`),
                    '_blank'
                );
            });

        document
            .getElementById('assistant-new-chat-btn')
            ?.addEventListener('click', () => this.newChat());

        const editToggle = document.getElementById(
            'assistant-edit-toggle'
        ) as HTMLButtonElement | null;
        editToggle?.addEventListener('click', () => {
            if (this.isStreaming) return;
            void this.handleEditToggleClick();
        });
        this.updateAssistantEditToggle();

        document
            .getElementById('assistant-stop-btn')
            ?.addEventListener('click', () => this.interruptPrompt());

        this.promptInput.addEventListener('input', () => {
            this.promptInput!.style.height = 'auto';
            this.promptInput!.style.height =
                Math.min(this.promptInput!.scrollHeight, 120) + 'px';
        });

        this.setupInfoModal();
    }

    updateAssistantEditToggle() {
        const editToggle = document.getElementById(
            'assistant-edit-toggle'
        ) as HTMLButtonElement | null;
        if (!editToggle) return;

        const editsAllowed = this.allowFontEdits;
        const isLocked = this.isStreaming;
        const stateLabel = editsAllowed ? 'on' : 'off';
        const label = isLocked
            ? `Assistant edits are ${stateLabel} for this prompt and locked`
            : `Assistant edits are ${stateLabel}`;

        editToggle.classList.toggle('active', editsAllowed);
        editToggle.classList.toggle('locked', isLocked);
        editToggle.disabled = isLocked;
        editToggle.setAttribute('aria-pressed', String(editsAllowed));
        editToggle.setAttribute('aria-label', label);
        editToggle.title = label;

        const icon = editToggle.querySelector('.material-symbols-outlined');
        if (icon) {
            icon.textContent = editsAllowed ? 'edit' : 'edit_off';
        }
    }

    private getLiveFontHandle(): { handle: number; fontId: string } | null {
        const fontModel = (window as any).currentFontModel;
        const currentFont = (window as any).fontManager?.currentFont;
        const handle =
            typeof fontModel?._docHandle === 'number' &&
            fontModel._docHandle > 0
                ? fontModel._docHandle
                : currentFont?.babelfontData
                  ? getRustDocHandle(currentFont.babelfontData)
                  : null;
        if (handle == null || handle <= 0) return null;
        const fontId =
            currentFont?.path || currentFont?.url || `live-font-${handle}`;
        return { handle, fontId: String(fontId) };
    }

    private getActiveWorkspaceFont(session?: AssistantChatSession): any {
        const activeSession = session ?? this.session;
        return (
            activeSession.stagedWorkspace?.getActiveWorkFont() ??
            (window as any).currentFontModel
        );
    }

    private captureLivePromptBaseline(): void {
        this.releaseLivePromptBaseline();
        const live = this.getLiveFontHandle();
        if (live) {
            try {
                const handle = copyRustDoc(live.handle);
                this.livePromptBaseHandle = {
                    handle,
                    token: retainRustDocHandle(handle)
                };
            } catch {
                this.livePromptBaseHandle = null;
            }
        }
    }

    private releaseLivePromptBaseline(): void {
        if (this.livePromptBaseHandle != null) {
            const h = this.livePromptBaseHandle.handle;
            this.livePromptBaseHandle = null;
            try {
                closeRustDoc(h);
            } catch {
                // Best-effort cleanup
            }
        }
    }

    private clearSessionTurnState(session: AssistantChatSession): void {
        const beforeEntry = this.activeTurnBeforeHandle.get(session);
        if (beforeEntry != null) {
            this.activeTurnBeforeHandle.delete(session);
            try {
                closeRustDoc(beforeEntry.handle);
            } catch {
                // Best-effort cleanup
            }
        }
        this.activeTurnDiffCards.delete(session);
    }

    private async handleEditToggleClick(): Promise<void> {
        const nextAllowed = !this.allowFontEdits;
        if (nextAllowed && this.session.stagedWorkspace?.hasStagedChanges()) {
            const choice = await this.promptStagedChangesBeforeLiveEdits();
            if (choice === 'cancel') return;
            if (choice === 'apply') {
                const applied = this.applyStagedWorkspace(this.session);
                if (!applied) return;
            } else {
                this.discardStagedWorkspace(this.session);
            }
        }
        this.allowFontEdits = nextAllowed;
        localStorage.setItem(
            'assistantAllowFontEdits',
            String(this.allowFontEdits)
        );
        this.updateAssistantEditToggle();
    }

    private async promptStagedChangesBeforeLiveEdits(): Promise<
        'apply' | 'discard' | 'cancel'
    > {
        const choice = await showChoiceDialog(
            'Unapplied Assistant Changes',
            'The Assistant has font changes from earlier prompts that aren’t applied yet. Apply them before it edits the font directly?',
            [
                { id: 'discard', label: 'Discard', style: 'danger' },
                { id: 'cancel', label: 'Cancel' },
                { id: 'apply', label: 'Apply', style: 'primary' }
            ]
        );
        return choice === 'apply' || choice === 'discard' ? choice : 'cancel';
    }

    private attachUndoAndReapplyHandlers(
        session: AssistantChatSession,
        cards: Array<{ entry: ChatAssistantEntry; item: ChatFontDiffItem }>,
        label: string,
        appliedHistoryItemId?: string | null
    ): void {
        if (cards.length === 0) return;
        let unsubscribeHistory: (() => void) | null = null;
        const cleanupHistoryWatch = () => {
            unsubscribeHistory?.();
            unsubscribeHistory = null;
        };

        const openUndoneInspect = (
            cardItem: ChatFontDiffItem,
            initialItemId?: string
        ) => {
            const latestLive = this.getLiveFontHandle();
            const latestConflicts = latestLive
                ? detectFontDiffConflicts(cardItem.diff, latestLive.handle)
                : [];
            openFontDiffPanel({
                diff: cardItem.diff,
                title: 'Proposed Font Changes',
                conflicts: latestConflicts,
                initialItemId,
                onApply: ({ overwriteConflicts }) => {
                    this.reapplyDiffCards(session, cards, label, {
                        overwriteConflicts
                    });
                }
            });
        };

        const markUndone = () => {
            for (const c of cards) {
                c.item.applied = false;
                c.item.undone = true;
                c.item.discarded = false;
                c.item.onUndo = undefined;
                c.item.onApply = () => {
                    cleanupHistoryWatch();
                    this.reapplyDiffCards(session, cards, label);
                };
                c.item.onInspect = (initialItemId?: string) => {
                    openUndoneInspect(c.item, initialItemId);
                };
                session.notifyItemUpdated(c.entry, c.item);
            }
        };

        const markApplied = () => {
            for (const { entry, item } of cards) {
                item.applied = true;
                item.discarded = false;
                item.undone = false;
                item.onApply = undefined;
                item.onDiscard = undefined;
                item.onInspect = (initialItemId?: string) => {
                    openFontDiffPanel({
                        diff: item.diff,
                        title: 'Applied Font Changes',
                        initialItemId
                    });
                };
                item.onUndo = () => {
                    const pse = (window as any).patchSyncEngine;
                    const undoResult =
                        appliedHistoryItemId &&
                        pse?.undoHistoryItem?.(appliedHistoryItemId);
                    if (!undoResult) {
                        const reason = appliedHistoryItemId
                            ? pse?.whyItemStays(appliedHistoryItemId)
                            : 'gone';
                        if (reason) showNotice(CARD_NOT_UNDONE[reason]);
                        if (reason === 'undone') markUndone();
                        return;
                    }
                    const primaryCard = cards[cards.length - 1];
                    if (primaryCard) {
                        this.refreshLiveEditorAfterFontDiffApply(
                            primaryCard.item.diff
                        );
                    }
                    markUndone();
                };
                session.notifyItemUpdated(entry, item);
            }
        };

        markApplied();

        // Keep chat cards in sync if the user presses Cmd+Z / Cmd+Shift+Z
        // outside the chat panel.
        const pse = (window as any).patchSyncEngine;
        if (
            appliedHistoryItemId &&
            typeof pse?.onCollaborationLogUpdate === 'function'
        ) {
            unsubscribeHistory = pse.onCollaborationLogUpdate(
                (
                    items: Array<{
                        historyItemId?: string | null;
                        targetHistoryItemId?: string | null;
                        historyAction?: string | null;
                    }>
                ) => {
                    const primary = cards[cards.length - 1]?.item;
                    if (!primary || primary.discarded) {
                        cleanupHistoryWatch();
                        return;
                    }
                    let latestAction: string | null = null;
                    for (const it of items) {
                        if (
                            it.historyItemId === appliedHistoryItemId ||
                            it.targetHistoryItemId === appliedHistoryItemId
                        ) {
                            latestAction = it.historyAction ?? null;
                        }
                    }
                    if (!latestAction) return;
                    if (latestAction === 'undo' && primary.applied) {
                        markUndone();
                    } else if (
                        (latestAction === 'redo' ||
                            latestAction === 'change') &&
                        primary.undone
                    ) {
                        markApplied();
                    }
                }
            );
        }
    }

    private reapplyDiffCards(
        session: AssistantChatSession,
        cards: Array<{ entry: ChatAssistantEntry; item: ChatFontDiffItem }>,
        label: string,
        options: { overwriteConflicts?: boolean } = {}
    ): boolean {
        const live = this.getLiveFontHandle();
        const bridge = (window as any).patchSyncEngine as
            FontDiffApplyBridge | undefined;
        const primaryCard = cards[cards.length - 1];
        if (!live || !bridge || !primaryCard) return false;
        const result = applyFontDiffToLiveFont(primaryCard.item.diff, {
            label,
            liveHandle: live.handle,
            bridge,
            allowOverwriteConflicts: options.overwriteConflicts === true
        });
        if (result.applied) {
            this.compiledFontCache.clear();
            this.refreshLiveEditorAfterFontDiffApply(primaryCard.item.diff);
            this.attachUndoAndReapplyHandlers(
                session,
                cards,
                label,
                result.historyItemId ?? null
            );
            return true;
        }
        openFontDiffPanel({
            diff: primaryCard.item.diff,
            title: 'Resolve Staged Font Conflicts',
            conflicts: result.conflicts,
            onApply: ({ overwriteConflicts }) => {
                this.reapplyDiffCards(session, cards, label, {
                    overwriteConflicts
                });
            }
        });
        return false;
    }

    private markSessionDiffCards(
        session: AssistantChatSession,
        status: 'applied' | 'discarded',
        label = 'Assistant changes',
        appliedHistoryItemId?: string | null
    ): void {
        const cards = this.activeTurnDiffCards.get(session) ?? [];
        if (status === 'applied') {
            this.attachUndoAndReapplyHandlers(
                session,
                cards,
                label,
                appliedHistoryItemId
            );
        } else {
            for (const { entry, item } of cards) {
                item.discarded = true;
                item.applied = false;
                item.undone = false;
                item.onUndo = undefined;
                item.onApply = undefined;
                item.onDiscard = undefined;
                item.onInspect = (initialItemId?: string) => {
                    openFontDiffPanel({
                        diff: item.diff,
                        title: 'Discarded Font Changes',
                        initialItemId
                    });
                };
                session.notifyItemUpdated(entry, item);
            }
        }
        this.activeTurnDiffCards.delete(session);
    }

    private refreshLiveEditorAfterFontDiffApply(diff: FontDiff): void {
        const model = (window as any).currentFontModel;
        model?.invalidateReverseComponentIndex?.();
        const changedNames = diff.glyphs.map((g) => g.name);
        if (model && changedNames.length > 0) {
            const dependents: string[] =
                typeof model.collectComponentDependentGlyphs === 'function'
                    ? model.collectComponentDependentGlyphs(changedNames)
                    : [];
            const allNames = new Set<string>([...changedNames, ...dependents]);
            for (const name of allNames) {
                const glyph = model.findGlyph?.(name);
                if (!glyph) continue;
                for (const d of glyph.drawings || []) {
                    d.invalidateLayoutCache?.();
                }
            }
        }
        (window as any).fontManager?.currentFont?.syncJsonFromModel?.();
        const gc = (window as any).glyphCanvas;
        const oe = gc?.outlineEditor;
        // Rebuild outlineEditor.drawingData synchronously from the live model
        // (including updated component transforms and alignment flags) so the
        // very next rAF paints both the new color and new position together.
        if (oe?.active) {
            const refreshed = oe.refreshSelectedDrawingFromModel?.();
            if (!refreshed && typeof oe.fetchDrawingData === 'function') {
                void oe.fetchDrawingData(true);
            }
        }
        window.dispatchEvent(new CustomEvent('fontModelSync'));
        if (oe?.active && typeof gc?.render === 'function') {
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => {
                    gc.render();
                });
            } else {
                gc.render();
            }
        }
    }

    private applyStagedWorkspace(
        session: AssistantChatSession,
        options: { overwriteConflicts?: boolean } = {}
    ): boolean {
        const live = this.getLiveFontHandle();
        const bridge = (window as any).patchSyncEngine as
            FontDiffApplyBridge | undefined;
        const workspace = session.stagedWorkspace;
        if (!live || !bridge || !workspace) return false;
        const label =
            session.activePromptContext?.historySummary || 'Assistant changes';
        const diffBeforeApply = workspace.getCumulativeDiff();
        const result = workspace.applyToLive({
            label,
            liveHandle: live.handle,
            bridge,
            allowOverwriteConflicts: options.overwriteConflicts === true
        });
        if (result.applied) {
            this.compiledFontCache.clear();
            if (diffBeforeApply) {
                this.refreshLiveEditorAfterFontDiffApply(diffBeforeApply);
            }
            this.markSessionDiffCards(
                session,
                'applied',
                label,
                result.historyItemId ?? null
            );
            this.updateStagedChangesIndicator();
            return true;
        }
        const diff = workspace.getCumulativeDiff();
        if (diff && !diff.isEmpty) {
            openFontDiffPanel({
                diff,
                title: 'Resolve Staged Font Conflicts',
                conflicts: result.conflicts,
                onApply: ({ overwriteConflicts }) => {
                    this.applyStagedWorkspace(session, { overwriteConflicts });
                },
                onDiscard: () => {
                    this.discardStagedWorkspace(session);
                }
            });
        }
        return false;
    }

    private updateStagedChangesIndicator(): void {
        const dot = document.getElementById('assistant-staged-dot');
        if (!dot) return;
        dot.hidden = !(
            this.session.stagedWorkspace?.hasStagedChanges() ?? false
        );
    }

    private discardStagedWorkspace(session: AssistantChatSession): void {
        this.markSessionDiffCards(session, 'discarded');
        this.clearSessionTurnState(session);
        session.stagedWorkspace?.discard();
        this.compiledFontCache.clear();
        this.updateStagedChangesIndicator();
    }

    private finalizeSandboxTurn(session: AssistantChatSession): void {
        const beforeTurnEntry = this.activeTurnBeforeHandle.get(session);
        if (beforeTurnEntry == null) return;
        this.activeTurnBeforeHandle.delete(session);
        const workspace = session.stagedWorkspace;
        if (!workspace || workspace.getState().kind !== 'active') {
            closeRustDoc(beforeTurnEntry.handle);
            this.updateStagedChangesIndicator();
            return;
        }
        const { turnDiff, cumulativeDiff } = workspace.finishTurnSnapshot(
            beforeTurnEntry.handle
        );
        if (cumulativeDiff.isEmpty) {
            workspace.discard();
            this.compiledFontCache.clear();
            if ((this.activeTurnDiffCards.get(session) ?? []).length > 0) {
                this.markSessionDiffCards(session, 'discarded');
            }
            this.updateStagedChangesIndicator();
            return;
        }
        this.updateStagedChangesIndicator();
        if (turnDiff.isEmpty) return;

        const live = this.getLiveFontHandle();
        const conflicts = live ? workspace.checkConflicts(live.handle) : [];
        const cardItem: ChatFontDiffItem = {
            kind: 'font-diff',
            diff: cumulativeDiff,
            title: 'Proposed font changes',
            conflicts,
            onInspect: (initialItemId?: string) => {
                const latestDiff =
                    workspace.getCumulativeDiff() ?? cumulativeDiff;
                const latestLive = this.getLiveFontHandle();
                const latestConflicts = latestLive
                    ? workspace.checkConflicts(latestLive.handle)
                    : conflicts;
                openFontDiffPanel({
                    diff: latestDiff,
                    title: 'Proposed Font Changes',
                    conflicts: latestConflicts,
                    initialItemId,
                    onApply: ({ overwriteConflicts }) => {
                        this.applyStagedWorkspace(session, {
                            overwriteConflicts
                        });
                    },
                    onDiscard: () => {
                        this.discardStagedWorkspace(session);
                    }
                });
            },
            onApply: () => {
                this.applyStagedWorkspace(session);
            },
            onDiscard: () => {
                this.discardStagedWorkspace(session);
            }
        };
        const entry = session.appendItemToLatestAssistantTurn(cardItem);
        if (entry) {
            const list = this.activeTurnDiffCards.get(session) ?? [];
            list.push({ entry, item: cardItem });
            this.activeTurnDiffCards.set(session, list);
        }
    }

    private computeShortFontHash(bytes: Uint8Array): string {
        let h1 = 0x811c9dc5;
        let h2 = 0x01000193;
        for (let i = 0; i < bytes.length; i += 1) {
            const b = bytes[i]!;
            h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ (b + (i & 255)), 0x85ebca6b) >>> 0;
        }
        return (
            h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
        );
    }

    private storeCompiledFontCache(
        hash: string,
        entry: {
            bytes: Uint8Array;
            sourceHandle: number;
            baseHandle: number | null;
            subsetGlyphs?: string[];
            text?: string;
        }
    ): void {
        this.compiledFontCache.set(hash, entry);
        if (this.compiledFontCache.size > 16) {
            const oldestKey = this.compiledFontCache.keys().next().value;
            if (oldestKey !== undefined) {
                this.compiledFontCache.delete(oldestKey);
            }
        }
    }

    setupInfoModal() {
        const btn = document.getElementById('assistant-info-btn');
        const modal = document.getElementById('assistant-info-modal');
        const close = document.getElementById('assistant-info-modal-close-btn');
        const content = document.getElementById('assistant-info-modal-content');
        if (!btn || !modal || !close || !content) return;

        const createLiveToolButton = (tool: AssistantTool) => {
            const properties = this.getToolParameterProperties(tool);
            const hasParameters = Object.keys(properties).length > 0;
            const infoBtn = document.createElement('button');
            infoBtn.className = 'assistant-tool-call-info-btn';
            infoBtn.textContent = 'ⓘ';
            infoBtn.title = hasParameters
                ? 'Configure and run tool'
                : 'Run tool and show current output';

            const instance = tippy(infoBtn, {
                content: this.createToolInvocationPopup(tool),
                allowHTML: true,
                interactive: true,
                appendTo: document.body,
                maxWidth: 520,
                placement: 'right',
                trigger: 'manual',
                zIndex: 99999,
                theme: getTheme(),
                popperOptions: {
                    modifiers: [
                        {
                            name: 'preventOverflow',
                            options: {
                                boundary: 'viewport',
                                padding: 12
                            }
                        }
                    ]
                },
                onMount(instance) {
                    const inner = instance.popper.querySelector(
                        '.tippy-content'
                    ) as HTMLElement | null;
                    if (inner) {
                        inner.style.maxHeight = '70vh';
                        inner.style.overflowY = 'auto';
                    }
                }
            });

            infoBtn.addEventListener('click', async (event) => {
                event.preventDefault();
                event.stopPropagation();
                instance.setContent(
                    this.createToolInvocationPopup(tool, {
                        autoRun: !hasParameters
                    })
                );
                instance.show();
            });

            return infoBtn;
        };

        const { container: search, input: searchInput } =
            createModalSearchControl('Search tool names');

        const categoryChips = styledEl(
            'div',
            undefined,
            undefined,
            'assistant-tool-category-chips'
        );
        categoryChips.setAttribute('aria-label', 'Tool categories');
        categoryChips.setAttribute('role', 'group');

        const toolList = styledEl(
            'div',
            undefined,
            undefined,
            'assistant-tool-list'
        );

        const categories = [
            ...new Set(
                ASSISTANT_TOOLS.map(
                    (tool) => ASSISTANT_TOOL_CATEGORIES[tool.function.name]
                )
            )
        ];
        let activeCategory: AssistantToolCategory | null = null;

        const renderTools = () => {
            const searchTerm = searchInput.value.trim().toLowerCase();
            toolList.replaceChildren();

            for (const category of categories) {
                if (activeCategory && category !== activeCategory) {
                    continue;
                }

                const matchingTools = ASSISTANT_TOOLS.filter(
                    (tool) =>
                        ASSISTANT_TOOL_CATEGORIES[tool.function.name] ===
                            category &&
                        tool.function.name.toLowerCase().includes(searchTerm)
                );
                if (matchingTools.length === 0) {
                    continue;
                }

                const categorySection = styledEl(
                    'section',
                    undefined,
                    undefined,
                    'assistant-tool-category'
                );
                categorySection.appendChild(
                    styledEl(
                        'h4',
                        undefined,
                        category,
                        'assistant-tool-category-title'
                    )
                );

                for (const tool of matchingTools) {
                    const section = styledEl(
                        'div',
                        'margin-bottom:16px;',
                        undefined,
                        'ai-info-section'
                    );
                    const titleRow = styledEl(
                        'div',
                        'display:flex;align-items:center;gap:6px;margin:0 0 4px 0;'
                    );
                    titleRow.append(
                        styledEl(
                            'h4',
                            'font-size:14px;margin:0;color:var(--text-primary);font-weight:600;',
                            tool.function.name
                        ),
                        createLiveToolButton(tool)
                    );

                    const properties = this.getToolParameterProperties(tool);
                    const description = styledEl(
                        'div',
                        'margin:0 0 8px 0;font-size:12px;color:var(--text-tertiary);line-height:1.5'
                    );
                    if (typeof marked !== 'undefined') {
                        description.innerHTML = marked.parse(
                            tool.function.description
                        );
                    } else {
                        description.textContent = tool.function.description;
                    }

                    const params = styledEl(
                        'div',
                        'font-size:11px;color:var(--text-faint)'
                    );
                    const paramNames = Object.keys(properties);
                    if (paramNames.length > 0) {
                        params.append(
                            styledEl('strong', undefined, 'Parameters:'),
                            ' ',
                            ...paramNames.map((name) =>
                                styledEl(
                                    'code',
                                    'background:var(--background-hover);padding:1px 4px;border-radius:3px;margin-right:4px',
                                    name
                                )
                            )
                        );
                    } else {
                        params.appendChild(
                            styledEl('em', undefined, 'No parameters')
                        );
                    }
                    section.append(titleRow, description, params);
                    categorySection.appendChild(section);
                }

                toolList.appendChild(categorySection);
            }

            if (!toolList.hasChildNodes()) {
                toolList.appendChild(
                    styledEl(
                        'p',
                        undefined,
                        'No matching tools.',
                        'assistant-tool-empty'
                    )
                );
            }
        };

        const renderCategoryChips = () => {
            categoryChips.replaceChildren();
            for (const category of [null, ...categories]) {
                const chip = document.createElement('button');
                chip.className = 'assistant-tool-category-chip';
                chip.type = 'button';
                chip.textContent = category || 'All';
                chip.setAttribute(
                    'aria-pressed',
                    String(activeCategory === category)
                );
                chip.addEventListener('click', () => {
                    activeCategory = category;
                    renderCategoryChips();
                    renderTools();
                });
                categoryChips.appendChild(chip);
            }
        };

        searchInput.addEventListener('input', renderTools);
        content.replaceChildren(search, categoryChips, toolList);
        renderCategoryChips();
        renderTools();

        // Open
        let escapeBinding: ModalEscapeBinding | null = null;
        const closeModal = () => {
            escapeBinding?.release();
            escapeBinding = null;
            modal.style.display = 'none';
        };

        btn.addEventListener('click', (e: Event) => {
            e.stopPropagation();
            modal.style.display = 'flex';
            escapeBinding?.release();
            escapeBinding = bindModalEscape(closeModal, {
                isOpen: () => modal.style.display === 'flex'
            });
            requestAnimationFrame(() => searchInput.focus());
        });

        close.addEventListener('click', closeModal);

        // Close on backdrop click
        modal.addEventListener('click', (e: Event) => {
            if (e.target === modal) closeModal();
        });
    }

    getToolParameterProperties(tool: AssistantTool): Record<string, any> {
        return ((tool.function.parameters as any)?.properties || {}) as Record<
            string,
            any
        >;
    }

    getToolRequiredParameters(tool: AssistantTool): Set<string> {
        const required = (tool.function.parameters as any)?.required;
        return new Set(Array.isArray(required) ? required : []);
    }

    shouldUseTextareaForToolParameter(
        paramName: string,
        schema: Record<string, any>
    ): boolean {
        if (schema.type === 'array' || schema.type === 'object') {
            return true;
        }

        return paramName === 'code' || paramName === 'text';
    }

    parseToolParameterValue(
        rawValue: string,
        schema: Record<string, any>
    ): any {
        const trimmed = rawValue.trim();

        if (!trimmed) {
            if (schema.type === 'array') return [];
            if (schema.type === 'object') return {};
            if (
                schema.type === 'integer' ||
                schema.type === 'number' ||
                schema.type === 'boolean'
            ) {
                return undefined;
            }
            return rawValue;
        }

        switch (schema.type) {
            case 'array': {
                if (trimmed.startsWith('[')) {
                    const parsed = JSON.parse(trimmed);
                    if (!Array.isArray(parsed)) {
                        throw new Error('Expected a JSON array.');
                    }
                    return parsed;
                }

                return trimmed
                    .split(/[\n,]/)
                    .map((value) => value.trim())
                    .filter(Boolean);
            }
            case 'integer':
            case 'number': {
                const value = Number(trimmed);
                const isInteger = schema.type === 'integer';
                if (
                    isInteger
                        ? !Number.isInteger(value)
                        : !Number.isFinite(value)
                ) {
                    throw new Error(
                        isInteger
                            ? 'Expected an integer value.'
                            : 'Expected a numeric value.'
                    );
                }
                return value;
            }
            case 'boolean': {
                if (trimmed === 'true') return true;
                if (trimmed === 'false') return false;
                throw new Error('Expected `true` or `false`.');
            }
            case 'object':
                return JSON.parse(trimmed);
            default:
                return rawValue;
        }
    }

    collectToolInvocationArguments(
        tool: AssistantTool,
        fields: Record<
            string,
            HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
        >
    ): Record<string, any> {
        const properties = this.getToolParameterProperties(tool);
        const required = this.getToolRequiredParameters(tool);
        const args: Record<string, any> = {};

        for (const [paramName, schema] of Object.entries(properties)) {
            const field = fields[paramName];
            if (!field) {
                continue;
            }

            const rawValue = field.value;
            const trimmed = rawValue.trim();
            if (!trimmed && schema.type !== 'array') {
                if (required.has(paramName)) {
                    throw new Error(`Missing required parameter: ${paramName}`);
                }
                continue;
            }

            const value = this.parseToolParameterValue(rawValue, schema);
            if (value === undefined && !required.has(paramName)) {
                continue;
            }
            args[paramName] = value;
        }

        return args;
    }

    createToolInvocationPopup(
        tool: AssistantTool,
        options: { autoRun?: boolean } = {}
    ): HTMLElement {
        const properties = this.getToolParameterProperties(tool);
        const fieldEntries = Object.entries(properties);
        const fields: Record<
            string,
            HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
        > = {};

        const wrapper = styledEl(
            'div',
            'min-width:320px;max-width:520px;padding:8px;color:var(--text-primary);'
        );
        wrapper.appendChild(
            styledEl(
                'div',
                'font-size:12px;font-weight:600;margin-bottom:8px;color:var(--text-primary);',
                tool.function.name
            )
        );
        const form = styledEl(
            'form',
            'display:flex;flex-direction:column;gap:10px;'
        );

        for (const [paramName, schema] of fieldEntries) {
            const fieldWrapper = styledEl(
                'label',
                'display:flex;flex-direction:column;gap:4px;font-size:11px;color:var(--text-primary);'
            );
            fieldWrapper.appendChild(
                styledEl('span', 'font-weight:600;', paramName)
            );

            const enumValues = Array.isArray(schema.enum)
                ? schema.enum.filter(
                      (value: unknown): value is string =>
                          typeof value === 'string'
                  )
                : [];
            const input = styledEl(
                enumValues.length > 0
                    ? 'select'
                    : this.shouldUseTextareaForToolParameter(paramName, schema)
                      ? 'textarea'
                      : 'input',
                'width:100%;box-sizing:border-box;border:1px solid var(--border-primary);border-radius:6px;padding:8px;background:var(--background-primary);color:var(--text-primary);font:inherit;font-size:11px;'
            );
            input.name = paramName;
            if (input instanceof HTMLSelectElement) {
                input.append(
                    new Option(`Choose ${paramName}`, ''),
                    ...enumValues.map(
                        (value: string) => new Option(value, value)
                    )
                );
            } else if (input instanceof HTMLTextAreaElement) {
                input.rows = schema.type === 'array' ? 4 : 6;
                if (schema.type === 'array') {
                    input.placeholder =
                        '["liga", "kern"] or one value per line';
                }
            } else {
                input.type = 'text';
            }

            if (
                !(input instanceof HTMLSelectElement) &&
                !input.placeholder &&
                typeof schema.description === 'string'
            ) {
                input.placeholder = schema.description;
            }

            fieldWrapper.appendChild(input);
            if (typeof schema.description === 'string' && schema.description) {
                fieldWrapper.appendChild(
                    styledEl(
                        'div',
                        'font-size:10px;line-height:1.4;color:var(--text-tertiary);',
                        schema.description
                    )
                );
            }

            fields[paramName] = input;
            form.appendChild(fieldWrapper);
        }

        const controls = styledEl(
            'div',
            'display:flex;align-items:center;gap:8px;flex-wrap:wrap;'
        );
        const submitButton = styledEl(
            'button',
            'border:1px solid var(--border-primary);border-radius:6px;padding:6px 10px;background:var(--background-hover);color:var(--text-primary);font-size:11px;cursor:pointer;',
            'Run tool'
        );
        submitButton.type = 'submit';
        const status = styledEl(
            'div',
            'font-size:10px;line-height:1.4;color:var(--text-tertiary);',
            fieldEntries.length > 0
                ? 'Fill parameters, then invoke this tool.'
                : 'Invoke this tool.'
        );
        controls.append(submitButton, status);
        form.appendChild(controls);

        const output = styledEl('div', 'margin-top:10px;');
        wrapper.append(form, output);

        const setOutput = (resultText: string) => {
            output.replaceChildren(
                this.createToolCallMetaElement(
                    tool.function.name,
                    argsRef,
                    resultText,
                    new Date().toLocaleTimeString()
                )
            );
        };
        let argsRef: Record<string, any> = {};

        const runTool = async () => {
            try {
                argsRef = this.collectToolInvocationArguments(tool, fields);
            } catch (error: any) {
                status.textContent = error.message || 'Invalid parameters.';
                status.style.color = 'var(--accent-red)';
                return;
            }

            submitButton.disabled = true;
            submitButton.style.opacity = '0.65';
            status.textContent = 'Running...';
            status.style.color = 'var(--text-tertiary)';

            try {
                const toolResult = await this.executeToolCall({
                    id: `info-${tool.function.name}`,
                    function: {
                        name: tool.function.name,
                        arguments: JSON.stringify(argsRef)
                    }
                });
                status.textContent = 'Completed.';
                setOutput(toolResult);
            } catch (error: any) {
                status.textContent = 'Tool call failed.';
                status.style.color = 'var(--accent-red)';
                setOutput(`Error: ${error.message}`);
                return;
            } finally {
                submitButton.disabled = false;
                submitButton.style.opacity = '1';
            }
        };

        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            await runTool();
        });

        if (options.autoRun) {
            void runTool();
        }

        return wrapper;
    }

    /** The ⓘ details of a tool call, as the panel's chat shows them. */
    createToolCallMetaElement(
        toolName: string,
        args: Record<string, unknown>,
        toolResult: string,
        timeLabel: string
    ): HTMLElement {
        return createToolCallDetailsElement(
            this.session,
            toolName,
            args,
            toolResult,
            timeLabel
        );
    }

    parseOpenTypeSearchTerms(query: string): string[] {
        return query
            .toLowerCase()
            .split(/\s+/)
            .map((term) => term.trim())
            .filter(Boolean);
    }

    parseOpenTypeClassGlyphMembers(classCode: string): Set<string> {
        return parseFeatureClassGlyphMembers(classCode);
    }

    getAllOpenTypeGlyphsInClass(
        className: string,
        classGlyphMembers: Map<string, Set<string>>,
        visited: Set<string> = new Set()
    ): Set<string> {
        return resolveFeatureClassGlyphs(className, classGlyphMembers, visited);
    }

    findOpenTypeFeatureMatchLines(
        code: string,
        searchTerms: string[],
        matchingClasses: string[]
    ): Array<{ lineNumber: number; line: string }> {
        const lines = code.split(/\r?\n/);
        const matches: Array<{ lineNumber: number; line: string }> = [];

        lines.forEach((line, index) => {
            const lineLower = line.toLowerCase();
            const matchesSearchTerm = searchTerms.some((term) =>
                lineLower.includes(term)
            );
            const matchesClassReference = matchingClasses.some((className) =>
                line.includes(`@${className}`)
            );

            if (!matchesSearchTerm && !matchesClassReference) {
                return;
            }

            matches.push({
                lineNumber: index + 1,
                line: line.replace(/\t/g, ' ').replace(/ {2,}/g, ' ').trim()
            });
        });

        return matches;
    }

    searchFontOpenTypeClassesAndFeatures(
        query: string,
        session?: AssistantChatSession
    ): string {
        const font = this.getActiveWorkspaceFont(session);
        if (!font) {
            throw new Error('No font is currently open.');
        }

        const searchTerms = this.parseOpenTypeSearchTerms(query);
        if (searchTerms.length === 0) {
            throw new Error('Search query is empty.');
        }

        const classEntries = Object.entries(
            font.features?.classes || {}
        ) as Array<[string, { code?: string }]>;
        const featureEntries = (font.features?.features || []) as Array<
            [string, { code?: string }]
        >;

        const classCodeData = new Map<string, string>();
        const classGlyphMembers = new Map<string, Set<string>>();

        classEntries.forEach(([className, classData]) => {
            const code = classData?.code || '';
            classCodeData.set(className, code);
            classGlyphMembers.set(
                className,
                this.parseOpenTypeClassGlyphMembers(code)
            );
        });

        const matchingClasses = classEntries
            .map(([className, classData]) => {
                const code = classData?.code || '';
                const directMatchText = `${className} ${code}`.toLowerCase();
                const hasDirectMatch = searchTerms.every((term) =>
                    directMatchText.includes(term)
                );
                const matchingGlyphs = Array.from(
                    this.getAllOpenTypeGlyphsInClass(
                        className,
                        classGlyphMembers
                    )
                )
                    .filter((glyph) => {
                        const glyphLower = glyph.toLowerCase();
                        return searchTerms.every((term) =>
                            glyphLower.includes(term)
                        );
                    })
                    .sort((left, right) => left.localeCompare(right));

                if (!hasDirectMatch && matchingGlyphs.length === 0) {
                    return null;
                }

                return {
                    className,
                    matchingGlyphs
                };
            })
            .filter(
                (
                    value
                ): value is { className: string; matchingGlyphs: string[] } =>
                    value !== null
            )
            .sort((left, right) =>
                left.className.localeCompare(right.className)
            );

        const matchingClassNames = matchingClasses.map(
            ({ className }) => className
        );

        const matchingFeatures = featureEntries
            .map(([tag, codeData], index) => {
                const code = codeData?.code || '';
                const searchText = `${tag} ${code}`.toLowerCase();
                const hasDirectMatch = searchTerms.every((term) =>
                    searchText.includes(term)
                );
                const referencedMatchingClasses = matchingClassNames.filter(
                    (className) => code.includes(`@${className}`)
                );

                if (!hasDirectMatch && referencedMatchingClasses.length === 0) {
                    return null;
                }

                const lineMatches = this.findOpenTypeFeatureMatchLines(
                    code,
                    searchTerms,
                    referencedMatchingClasses
                );

                return {
                    tag,
                    index,
                    lineMatches,
                    tagOnlyMatch: lineMatches.length === 0 && hasDirectMatch
                };
            })
            .filter(
                (
                    value
                ): value is {
                    tag: string;
                    index: number;
                    lineMatches: Array<{ lineNumber: number; line: string }>;
                    tagOnlyMatch: boolean;
                } => value !== null
            );

        const lines: string[] = [
            `Search query: ${query}`,
            `Parsed search terms: ${searchTerms.join(', ')}`,
            '',
            '## Matching classes',
            ...(matchingClasses.length > 0
                ? matchingClasses.map(({ className, matchingGlyphs }) =>
                      matchingGlyphs.length > 0
                          ? `- @${className} (matching glyphs: ${matchingGlyphs.join(', ')})`
                          : `- @${className}`
                  )
                : ['- (none)']),
            '',
            '## Matching features',
            ...(matchingFeatures.length > 0
                ? matchingFeatures.flatMap((feature) => {
                      const featureLines = [
                          `- ${feature.tag} # index ${feature.index}`
                      ];

                      if (feature.lineMatches.length > 0) {
                          featureLines.push(
                              ...feature.lineMatches.map(
                                  ({ lineNumber, line }) =>
                                      `  - line ${lineNumber}: ${line || '(blank line)'}`
                              )
                          );
                      } else if (feature.tagOnlyMatch) {
                          featureLines.push(
                              '  - tag/code-level match, but no individual code line matched directly'
                          );
                      }

                      return featureLines;
                  })
                : ['- (none)'])
        ];

        return lines.join('\n');
    }

    getFontFeatureSourceOrder(): string[] {
        const font = (window as any).currentFontModel;
        if (!font?.features?.features) {
            return [];
        }

        return font.features.features
            .map(([tag]: [string, unknown]) => tag)
            .filter((tag: string): tag is string => typeof tag === 'string');
    }

    extractFontLanguageSystems(): string[] {
        return extractOpenTypeFontLanguageSystems(
            (window as any).currentFontModel?.features
        );
    }

    getShapersInUse(): Map<string, string[]> {
        return groupScriptsByShaper(this.extractFontLanguageSystems());
    }

    categorizeFeaturesForShaper(
        features: Array<[string, any]>,
        executionOrder: string[]
    ): {
        usedByShaper: Array<{ tag: string; index: number }>;
        discretionary: Array<{ tag: string; index: number }>;
        postUserFeatures: Array<{ tag: string; index: number }>;
        notUsedByShaper: Array<{ tag: string; index: number }>;
    } {
        return categorizeOpenTypeFeaturesForShaper(features, executionOrder);
    }

    formatFeatureSection(
        title: string,
        features: Array<{ tag: string; index: number }>
    ): string[] {
        return [
            `### ${title}`,
            ...(features.length > 0
                ? features.map(
                      (feature) => `- ${feature.tag} # index ${feature.index}`
                  )
                : ['- (empty)']),
            ''
        ];
    }

    getFontOpenTypeInfo(session?: AssistantChatSession): string {
        const font = this.getActiveWorkspaceFont(session);
        if (!font) {
            throw new Error('No font is currently open.');
        }

        const features: Array<[string, any]> = font.features?.features || [];
        const sourceOrder = this.getFontFeatureSourceOrder();
        const shapersInUse = this.getShapersInUse();

        const lines: string[] = [
            'OpenType shaping order depends on the script-specific HarfBuzz shaper used for the current script, not on the raw order in which features are defined in the font.',
            '',
            'Other shaping engines besides HarfBuzz exist and may handle feature execution differently. Counterpunch is explicitly based on HarfBuzz, so the shaper ordering described here is HarfBuzz-specific and matches Counterpunch.',
            '',
            'The feature order below is the explicit source order as defined in the font. This is not the order in which shaping executes those features.',
            '',
            'One feature may be defined several times in the font under the same tag but with different instructions each. The shaper will execute these in the order they are defined in the font, which is why some features may appear several times in the shaper-specific sections below.',
            '',
            'The indices shown here and in the shaper-specific sections refer to the feature array as defined in the font.',
            'Since one feature may be defined several times in a font under the same tag, it is best to retrieve a feature by its index in Python code instead of looping over the feature names. Example: `font.features.features[3]` instead of searching for a feature with a specific tag, since multiple features may have the same tag.',
            '',
            '## Feature order as defined in the font',
            ...(sourceOrder.length > 0
                ? sourceOrder.map((tag, index) => `${index}. ${tag}`)
                : ['(empty)']),
            '',
            'For each shaper in use below, the output is split into up to four sections exactly like the features editor sidebar in the UI:',
            '- `Used by X shaper`: required features that this HarfBuzz shaper uses before the user-features split, ordered by the shaper. These features are not accessible in typesetting applications as user-controllable features but are controlled by the shaper based on the language of the text inferred either explicitly or implicitly.',
            '- `Discretionary (sortable)`: user-controllable features, ordered by the user-defined source sorting in the font editor. Typesetting applications typically only allow activating these discretionary features, so these are the only features that can be user-controlled in those applications. The discretionary section is sorted by the user-defined source order in the font, and also executed by the shaper in this order. Reordering these features can change the shaping outcome, so their order is critical. If glyph substitutions are not reachable, the discretionary feature order could be a culprit.',
            '- `Used by X shaper, continued`: required features that this HarfBuzz shaper uses after the user-features split, ordered by the shaper. These features are not accessible in typesetting applications as user-controllable features but are controlled by the shaper based on the language of the text inferred either explicitly or implicitly.',
            '- `Inactive for X shaper`: features present in the font but unused by that shaper, listed as the inactive remainder for that shaper.',
            ''
        ];

        if (shapersInUse.size === 0) {
            lines.push('No shapers are currently in use for this font.');
            return lines.join('\n');
        }

        for (const [shaper, scripts] of shapersInUse.entries()) {
            const shaperDisplayName =
                shaper.charAt(0).toUpperCase() + shaper.slice(1);
            const categorized = this.categorizeFeaturesForShaper(
                features,
                getFeatureExecutionOrder(shaper)
            );

            lines.push(`## ${shaperDisplayName} shaper`);
            lines.push(
                `Scripts in use for this shaper: ${scripts.join(', ') || '(none)'}`
            );
            lines.push('');
            lines.push(
                ...this.formatFeatureSection(
                    `Used by ${shaperDisplayName} shaper`,
                    categorized.usedByShaper
                )
            );
            lines.push(
                ...this.formatFeatureSection(
                    'Discretionary (sortable)',
                    categorized.discretionary
                )
            );
            lines.push(
                ...this.formatFeatureSection(
                    `Used by ${shaperDisplayName} shaper, continued`,
                    categorized.postUserFeatures
                )
            );
            lines.push(
                ...this.formatFeatureSection(
                    `Inactive for ${shaperDisplayName} shaper`,
                    categorized.notUsedByShaper
                )
            );
        }

        return lines.join('\n');
    }

    private requireDocumentEditPermission(session: AssistantChatSession): void {
        if (!session.promptAllowsDocumentEdits()) {
            throw new Error(
                `${session.profile.editDisabledHint} before changing Python code.`
            );
        }
    }

    private requirePythonTarget(
        session: AssistantChatSession
    ): PythonDocumentTarget {
        if (!session.target) {
            throw new Error('This chat has no Python document.');
        }
        return session.target;
    }

    /**
     * The revision an edit expects: the model's `expected_revision`, or
     * else the revision it last read or wrote. Either way, an edit fails
     * when the document changed since.
     */
    private expectedDocumentRevision(
        session: AssistantChatSession,
        args: Record<string, unknown>
    ): string {
        const revision =
            (typeof args.expected_revision === 'string' &&
                args.expected_revision) ||
            session.lastKnownDocumentRevision;
        if (!revision) {
            throw new Error(
                'Read the document with get_active_python_document before editing it.'
            );
        }
        return revision;
    }

    private describePythonEdit(
        state: PythonDocumentState,
        oldText: string,
        newText: string,
        target: PythonDocumentTarget
    ): string {
        return [
            `Edited ${state.path || 'untitled Python draft'} (${state.kind})`,
            `Revision: ${state.revision}`,
            'Modified, not saved',
            '',
            this.createPythonDiff(oldText, newText, target.label)
        ].join('\n');
    }

    private isManagedPythonPath(path: string): boolean {
        return (
            path.endsWith('.py') &&
            (path.startsWith(`${SETTINGS_FOLDER_PATHS.scripts}/`) ||
                path.startsWith(`${SETTINGS_FOLDER_PATHS.filters}/`))
        );
    }

    private requireManagedPythonPath(rawPath: unknown): string {
        const path = String(rawPath || '');
        if (!this.isManagedPythonPath(path)) {
            throw new Error(
                `Python files must be under ${SETTINGS_FOLDER_PATHS.scripts} or ${SETTINGS_FOLDER_PATHS.filters}.`
            );
        }
        return path;
    }

    private applyPythonDocumentEdit(
        session: AssistantChatSession,
        apply: (target: PythonDocumentTarget) => {
            state: PythonDocumentState;
            oldText: string;
            newText: string;
        }
    ): string {
        this.requireDocumentEditPermission(session);
        const target = this.requirePythonTarget(session);
        const { state, oldText, newText } = apply(target);
        session.markDocumentRead(state.revision);
        return this.describePythonEdit(state, oldText, newText, target);
    }

    private getPythonDocumentKind(
        path: string
    ): 'general-script' | 'glyph-filter' {
        return path.startsWith(`${SETTINGS_FOLDER_PATHS.filters}/`)
            ? 'glyph-filter'
            : 'general-script';
    }

    private async getPythonSettingsFolderAdapter(): Promise<{
        hasDirectory?: () => boolean;
        initialize?: () => Promise<boolean | void>;
        fileExists?: (path: string) => Promise<boolean>;
        listFilesRecursive?: (
            path: string,
            depth: number
        ) => Promise<Array<{ path: string }>>;
        readFile: (path: string) => Promise<string | Uint8Array>;
    }> {
        const adapter = settingsFolder.getAdapter();
        await settingsFolder.initialize();
        if (
            !settingsFolder.hasFolder() ||
            (await adapter.checkPermission()) !== 'granted'
        ) {
            throw new Error(
                'Choose or restore access to the Settings Folder before reading Python files.'
            );
        }
        return adapter;
    }

    private async listManagedPythonFiles(
        collection: string = 'both'
    ): Promise<
        Array<{ path: string; kind: 'general-script' | 'glyph-filter' }>
    > {
        const adapter = await this.getPythonSettingsFolderAdapter();
        if (!adapter.listFilesRecursive) {
            throw new Error('Settings Folder cannot list Python files.');
        }
        const roots =
            collection === 'scripts'
                ? [SETTINGS_FOLDER_PATHS.scripts]
                : collection === 'filters'
                  ? [SETTINGS_FOLDER_PATHS.filters]
                  : [
                        SETTINGS_FOLDER_PATHS.scripts,
                        SETTINGS_FOLDER_PATHS.filters
                    ];
        const files: Array<{
            path: string;
            kind: 'general-script' | 'glyph-filter';
        }> = [];
        for (const root of roots) {
            if (adapter.fileExists && !(await adapter.fileExists(root))) {
                continue;
            }
            const entries = await adapter.listFilesRecursive(root, 3);
            entries
                .filter((entry) => entry.path.endsWith('.py'))
                .forEach((entry) =>
                    files.push({
                        path: entry.path,
                        kind: this.getPythonDocumentKind(entry.path)
                    })
                );
        }
        return files.sort((first, second) =>
            first.path.localeCompare(second.path)
        );
    }

    private formatPythonLines(
        content: string,
        startLine: number,
        endLine: number
    ): string {
        return content
            .split(/\r?\n/)
            .slice(Math.max(0, startLine - 1), Math.max(startLine, endLine))
            .map((line, index) => `${startLine + index}: ${line}`)
            .join('\n');
    }

    private validatePythonSyntax(content: string): PythonSyntaxCheck {
        const pyodide = (window as any).pyodide;
        const runPython = pyodide?._originalRunPython || pyodide?.runPython;
        const globals = pyodide?.globals;
        if (
            !pyodide ||
            typeof runPython !== 'function' ||
            !globals ||
            typeof globals.set !== 'function'
        ) {
            return {
                checked: false,
                valid: false,
                message:
                    'Python syntax validation is not available yet. Wait for Pyodide to finish loading and validate again.'
            };
        }
        const sourceKey = '__counterpunch_assistant_python_validation_source';
        globals.set(sourceKey, content);
        try {
            const rawResult = runPython.call(
                pyodide,
                `import json

def __counterpunch_assistant_validate_syntax(source):
    try:
        compile(source, "<script-editor>", "exec")
    except SyntaxError as exc:
        return json.dumps({
            "valid": False,
            "message": exc.msg,
            "line": exc.lineno,
            "offset": exc.offset,
            "text": (exc.text or "").rstrip("\\n")
        })
    return json.dumps({"valid": True, "message": "Python syntax is valid."})

__counterpunch_assistant_validate_syntax(${sourceKey})`
            );
            const parsed = JSON.parse(String(rawResult || '{}'));
            return {
                checked: true,
                valid: parsed.valid === true,
                message:
                    typeof parsed.message === 'string'
                        ? parsed.message
                        : parsed.valid === true
                          ? 'Python syntax is valid.'
                          : 'Python syntax is invalid.',
                line: typeof parsed.line === 'number' ? parsed.line : undefined,
                offset:
                    typeof parsed.offset === 'number'
                        ? parsed.offset
                        : undefined,
                text: typeof parsed.text === 'string' ? parsed.text : undefined
            };
        } catch (error: any) {
            return {
                checked: false,
                valid: false,
                message:
                    error?.message ||
                    'Python syntax validation failed before parsing completed.'
            };
        } finally {
            if (typeof globals.delete === 'function') {
                globals.delete(sourceKey);
            }
        }
    }

    private createPythonDiff(
        oldText: string,
        newText: string,
        label: string
    ): string {
        const limit = 12;
        const oldLines = oldText.split(/\r?\n/).slice(0, limit);
        const newLines = newText.split(/\r?\n/).slice(0, limit);
        const truncated =
            oldText.split(/\r?\n/).length > limit ||
            newText.split(/\r?\n/).length > limit;
        return [
            `@@ ${label} @@`,
            ...oldLines.map((line) => `-${line}`),
            ...newLines.map((line) => `+${line}`),
            ...(truncated ? ['… diff truncated'] : [])
        ].join('\n');
    }

    async executeToolCall(
        toolCall: AssistantToolCall,
        session: AssistantChatSession = this.session
    ): Promise<string> {
        const { name, arguments: argsStr } = toolCall.function;
        const args = JSON.parse(argsStr || '{}');
        switch (name) {
            case 'handbook_toc': {
                const manifestText = await this.fetchText(
                    '/handbook/manifest.json'
                );
                const manifest = JSON.parse(manifestText) as {
                    nodes: HandbookManifestNode[];
                };
                return formatHandbookToc(manifest.nodes);
            }
            case 'handbook_topic': {
                const topic = args.topic;
                if (!topic)
                    throw new Error('Missing required parameter: topic');
                const clean = normalizeHandbookTopic(String(topic));
                let path = clean.endsWith('.md') ? clean : null;
                if (!path) {
                    const manifestText = await this.fetchText(
                        '/handbook/manifest.json'
                    );
                    const manifest = JSON.parse(manifestText) as {
                        nodes: HandbookManifestNode[];
                    };
                    path = findHandbookPath(manifest.nodes, clean);
                }
                if (!path || !path.endsWith('.md'))
                    throw new Error('Only .md files can be accessed');
                return await this.fetchText(`/handbook/${path}`);
            }
            case 'python_api_docs': {
                let res = await fetch('/API.md').catch(() => null);
                if (!res || !res.ok)
                    res = await fetch(
                        `${this.getWebsiteURL()}/data/api-docs.md`
                    );
                if (!res.ok) throw new Error('API documentation not found');
                const fullDocs = await res.text();
                const browserDocs = fullDocs
                    .replace(
                        /<!--\s*standalone-only-start\s*-->[\s\S]*?<!--\s*standalone-only-end\s*-->\n?/g,
                        ''
                    )
                    .replace(/\n{3,}/g, '\n\n')
                    .trim();
                return `${browserDocs}\n\nNote: For compiling, shaping, rendering, or inspecting binary OpenType tables in the browser assistant, use the dedicated Binary Font tools (compile_binary_font, shape_binary_font, render_font_for_user, inspect_rendered_font, inspect_binary_font) rather than Python.`;
            }
            case 'python_authoring_guide': {
                const guides: Record<string, string> = {
                    'general-script':
                        '/handbook/python/04-writing-general-scripts.md',
                    'glyph-filter':
                        '/handbook/python/05-writing-glyph-overview-filters.md'
                };
                const guidePath = guides[args.kind];
                if (!guidePath) {
                    throw new Error(
                        'Choose general-script or glyph-filter for the Python authoring guide.'
                    );
                }
                return await this.fetchText(guidePath);
            }
            case 'glyph_filter_event_types':
                return `${JSON.stringify(getGlyphFilterEventAssistantView(), null, 2)}

Write only the simple filter contract. Subscribe EVENT_TYPES only to glyph-content events that can change the classification. Do not subscribe to glyph.created, glyph.deleted, glyph.renamed, or font.stations.changed: the app handles those itself. A filter that only reads glyph names uses EVENT_TYPES = [].

The group legend lists groups alphabetically. When the groups have a natural order (severity, size, sequence), add an optional literal GROUP_ORDER list of group names; listed groups come first in that order, the rest follow alphabetically. Keep the names identical to those classify_glyph returns.

Example single-file filter:

\`\`\`python
EVENT_TYPES = ["glyph.unicode.changed"]

def classify_glyph(glyph):
    return not glyph.codepoints
\`\`\``;
            case 'list_available_fonts': {
                const pluginRegistry = (window as any).pluginRegistry;
                if (!pluginRegistry) return 'Plugin registry not available.';

                const plugins = pluginRegistry.getAll() || [];
                const results: string[] = [];
                const messages: string[] = [];

                for (const plugin of plugins) {
                    const pluginId = plugin.getId();
                    const pluginName = plugin.getName?.() || pluginId;
                    const adapter = plugin.getAdapter();
                    if (!adapter) continue;

                    // Fonts on this computer are only reachable once the user
                    // picks them, so there is no disk folder to list.
                    if (pluginId === 'disk') {
                        messages.push(
                            `💻 **This computer**: Fonts on disk open from the launcher (File → Open…), so they can't be listed here.`
                        );
                        continue;
                    }

                    const scanPath = plugin.getDefaultPath?.() || '/';

                    try {
                        const files = await adapter.scanDirectory(scanPath);
                        let found = 0;
                        for (const [name, info] of Object.entries(files)) {
                            const fileInfo = info as {
                                is_dir: boolean;
                                path: string;
                            };
                            const filePath = fileInfo.path || `/${name}`;
                            const format = fontFormatOf(name.toLowerCase());
                            if (
                                format &&
                                (fontFormatKind(format) === 'package') ===
                                    fileInfo.is_dir
                            ) {
                                results.push(
                                    `${name} — ${pluginId}:///${filePath.replace(/^\//, '')}`
                                );
                                found++;
                            }
                        }
                        if (found === 0) {
                            messages.push(
                                `📂 **${pluginName}**: No font files found.`
                            );
                        }
                    } catch {
                        messages.push(
                            `⚠️ **${pluginName}**: Could not scan — plugin may need setup.`
                        );
                    }
                }

                const output: string[] = [];
                if (results.length > 0) {
                    output.push('**Available fonts (name — URL):**');
                    output.push('');
                    output.push(...results);
                    output.push('');
                }
                if (messages.length > 0) {
                    output.push(...messages);
                }
                return output.length > 0
                    ? output.join('\n')
                    : 'No fonts found in any available storage plugin.';
            }
            case 'open_font': {
                if (session.stagedWorkspace?.hasStagedChanges()) {
                    session.stagedWorkspace.hibernate();
                }
                this.compiledFontCache.clear();
                const url = args.url;
                if (!url) throw new Error('Missing required parameter: url');

                const parsed = (window as any).parseFileUri?.(url);
                if (!parsed)
                    throw new Error(
                        `Invalid font URL: "${url}". Expected format: pluginId://path (e.g. memory://Fustat.glyphs)`
                    );

                const plugin = (window as any).pluginRegistry?.get?.(
                    parsed.pluginId
                );
                if (!plugin)
                    throw new Error(
                        `Plugin "${parsed.pluginId}" not found. Available: ${
                            ((window as any).pluginRegistry?.getAll?.() || [])
                                .map((p: any) => p.getId())
                                .join(', ') || 'none'
                        }`
                    );

                try {
                    // Check file exists before attempting to open
                    const adapter = plugin.getAdapter();
                    if (adapter && typeof adapter.fileExists === 'function') {
                        const exists = await adapter.fileExists(parsed.path);
                        if (!exists) {
                            throw new Error(
                                `File not found: ${parsed.path} (from ${url})`
                            );
                        }
                    }
                    await (window as any).openFont?.(parsed.path, undefined, {
                        sourcePluginOverride: plugin
                    });
                } catch (err: any) {
                    throw new Error(`Failed to open font: ${err.message}`);
                }

                return `Font opened successfully: ${url}`;
            }
            case 'current_font': {
                const fm = (window as any).fontManager;
                const currentFont = fm?.currentFont;
                if (!currentFont) return 'No font is currently open.';
                const pluginId = currentFont.sourcePlugin?.getId?.();
                const path = currentFont.path || '';
                const url = pluginId
                    ? `${pluginId}:///${path.replace(/^\//, '')}`
                    : path;
                return `${currentFont.name} — ${url}`;
            }
            case 'execute_python_code': {
                const code = args.code;
                if (!code) throw new Error('Missing required parameter: code');

                if (
                    !window.pyodide &&
                    typeof window.ensurePyodideReady === 'function'
                ) {
                    await window.ensurePyodideReady();
                }
                const pyodide = (window as any).pyodide;
                if (!pyodide)
                    throw new Error(
                        'Python environment not loaded yet. Please wait and try again.'
                    );

                // Stdout setup and cleanup are implementation details, not
                // user-authored Python edits. Running them through the wrapper
                // would take extra model snapshots and could re-emit the user
                // script's synthetic change set into the prompt transaction.
                if (typeof pyodide._originalRunPythonAsync !== 'function') {
                    throw new Error(
                        'Python execution wrapper is not ready yet. Please wait and try again.'
                    );
                }
                if (!window.__counterpunchPythonPostExecutionHookInstalled) {
                    throw new Error(
                        'Python edit lifecycle is not ready yet. Please wait and try again.'
                    );
                }
                if (!window.patchSyncEngine) {
                    throw new Error(
                        'Python edit bridge is not ready yet. Please wait and try again.'
                    );
                }
                const runInternalPythonAsync =
                    pyodide._originalRunPythonAsync.bind(pyodide);

                const promptContext = session.activePromptContext ?? {
                    id: `assistant-manual-tool-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                    allowFontEdits: session.editPermissions().fontEdits,
                    historySummary: 'Manual Assistant tool call'
                };

                // When live font edits are forbidden and a RustDoc-backed font
                // is open, run Python transparently against the chat's isolated
                // CoW copy under a Rust capability write guard so neither
                // Python nor plugins can mutate the live font.
                const liveForSandbox = !promptContext.allowFontEdits
                    ? this.getLiveFontHandle()
                    : null;
                const sandboxWorkspace = session.stagedWorkspace;
                if (
                    !promptContext.allowFontEdits &&
                    liveForSandbox &&
                    sandboxWorkspace
                ) {
                    if (sandboxWorkspace.getState().kind === 'idle') {
                        const fm = (window as any).fontManager;
                        if (
                            (fm?.usesLocalSparseHydration?.() ??
                                fm?.isLocalSparseFont?.()) &&
                            typeof fm?.hydrateAllLocalGlyphs === 'function'
                        ) {
                            await fm.hydrateAllLocalGlyphs();
                        }
                    }
                    const live = this.getLiveFontHandle() ?? liveForSandbox;
                    const { workHandle, workFont } =
                        sandboxWorkspace.ensureActive(live.handle, live.fontId);
                    if (!this.activeTurnBeforeHandle.has(session)) {
                        const turnHandle = sandboxWorkspace.beginTurnSnapshot();
                        this.activeTurnBeforeHandle.set(session, {
                            handle: turnHandle,
                            token: retainRustDocHandle(turnHandle)
                        });
                    }
                    const sandboxContext: AssistantPromptExecutionContext = {
                        ...promptContext,
                        sandboxWorkHandle: workHandle,
                        sandboxFont: workFont
                    };
                    return await runAssistantPythonExecution(
                        sandboxContext,
                        async () => {
                            const runInternalPythonSync =
                                typeof pyodide._originalRunPython === 'function'
                                    ? pyodide._originalRunPython.bind(pyodide)
                                    : null;
                            const stdoutSetup = `
import sys
from io import StringIO
_assistant_output_buffer = StringIO()
_assistant_original_stdout = sys.stdout
sys.stdout = _assistant_output_buffer
`;
                            const stdoutCollect = `
output = _assistant_output_buffer.getvalue()
sys.stdout = _assistant_original_stdout
del _assistant_output_buffer
del _assistant_original_stdout
output
`;
                            const stdoutRestore = `
if '_assistant_original_stdout' in dir():
    sys.stdout = _assistant_original_stdout
    del _assistant_original_stdout
if '_assistant_output_buffer' in dir():
    del _assistant_output_buffer
`;
                            // Prefer synchronous execution inside the Rust write
                            // guard whenever the script does not use `await`.
                            // Because JS is single-threaded, no timers, UI edits,
                            // or background saves can interleave while the guard
                            // is active.
                            const canRunSync =
                                runInternalPythonSync !== null &&
                                !/\bawait\b/.test(code);
                            if (canRunSync) {
                                return withSandboxWriteGuardSync(
                                    workHandle,
                                    () => {
                                        try {
                                            runInternalPythonSync(stdoutSetup);
                                            runInternalPythonSync(code);
                                            const out =
                                                runInternalPythonSync(
                                                    stdoutCollect
                                                );
                                            return out || '(no output)';
                                        } catch (err: any) {
                                            try {
                                                runInternalPythonSync(
                                                    stdoutRestore
                                                );
                                            } catch {
                                                // Best-effort stdout restore
                                            }
                                            const pythonError =
                                                window.sanitizePythonRuntimeError(
                                                    err?.message
                                                        ? String(err.message)
                                                        : String(err)
                                                );
                                            throw new Error(
                                                `Python error: ${pythonError}`
                                            );
                                        }
                                    }
                                );
                            }
                            return withSandboxWriteGuard(
                                workHandle,
                                async () => {
                                    let output = '';
                                    try {
                                        await runInternalPythonAsync(
                                            stdoutSetup
                                        );
                                        await runInternalPythonAsync(code);
                                        output =
                                            await runInternalPythonAsync(
                                                stdoutCollect
                                            );
                                    } catch (err: any) {
                                        try {
                                            await runInternalPythonAsync(
                                                stdoutRestore
                                            );
                                        } catch {
                                            // Best-effort stdout restore
                                        }
                                        const pythonError =
                                            window.sanitizePythonRuntimeError(
                                                err?.message
                                                    ? String(err.message)
                                                    : String(err)
                                            );
                                        throw new Error(
                                            `Python error: ${pythonError}`
                                        );
                                    }
                                    return output || '(no output)';
                                }
                            );
                        }
                    );
                }

                return await runAssistantPythonExecution(
                    promptContext,
                    async () => {
                        let output = '';
                        try {
                            // Stdout is shared Pyodide process state, so it must
                            // be configured inside the serialized execution.
                            await runInternalPythonAsync(`
import sys
from io import StringIO
_assistant_output_buffer = StringIO()
_assistant_original_stdout = sys.stdout
sys.stdout = _assistant_output_buffer
                            `);
                            await pyodide.runPythonAsync(code);
                            await awaitActiveAssistantPythonExecutionSettled();
                            output = await runInternalPythonAsync(`
output = _assistant_output_buffer.getvalue()
sys.stdout = _assistant_original_stdout
del _assistant_output_buffer
del _assistant_original_stdout
output
                    `);
                        } catch (err: any) {
                            const execution =
                                getActiveAssistantPythonExecution();
                            await awaitActiveAssistantPythonExecutionSettled();
                            // Restore stdout and drop temporary buffer on error
                            try {
                                await runInternalPythonAsync(`
if '_assistant_original_stdout' in dir():
    sys.stdout = _assistant_original_stdout
    del _assistant_original_stdout
if '_assistant_output_buffer' in dir():
    del _assistant_output_buffer
                        `);
                            } catch (cleanupError) {
                                console.warn(
                                    'Could not restore assistant Python stdout after an execution error',
                                    cleanupError
                                );
                            }
                            const pythonError =
                                window.sanitizePythonRuntimeError(
                                    err?.message
                                        ? String(err.message)
                                        : String(err)
                                );
                            if (execution?.commitState === 'partial') {
                                return JSON.stringify({
                                    error: `Python error: ${pythonError}`,
                                    changesCommitted: true,
                                    state: 'partial'
                                });
                            }
                            throw new Error(`Python error: ${pythonError}`);
                        }

                        return output || '(no output)';
                    }
                );
            }
            case 'get_active_python_document': {
                const state =
                    this.requirePythonTarget(session).getDocumentState();
                const kindInfo = getPythonDocumentKindInfo(state);
                const includeContent = args.include_content !== false;
                const maxChars = Math.max(0, Number(args.max_chars) || 12000);
                session.markDocumentRead(state.revision);
                return JSON.stringify({
                    ...state,
                    kind: kindInfo.kind,
                    editorKind: kindInfo.editorKind,
                    kindConfidence: kindInfo.confidence,
                    kindMessage: kindInfo.message,
                    content: includeContent
                        ? state.content.slice(0, maxChars)
                        : undefined,
                    truncated: includeContent && state.content.length > maxChars
                });
            }
            case 'list_python_files': {
                return JSON.stringify({
                    files: await this.listManagedPythonFiles(
                        String(args.collection || 'both')
                    )
                });
            }
            case 'search_python_files': {
                const query = String(args.query || '')
                    .trim()
                    .toLowerCase();
                if (!query) throw new Error('Search query is empty.');

                const adapter = await this.getPythonSettingsFolderAdapter();
                const files = await this.listManagedPythonFiles(
                    String(args.collection || 'both')
                );
                const matches: Array<{
                    path: string;
                    kind: 'general-script' | 'glyph-filter';
                    lines: string[];
                }> = [];
                for (const file of files) {
                    const content = decodeUtf8(
                        await adapter.readFile(file.path)
                    );
                    const lines = content
                        .split(/\r?\n/)
                        .map((line, index) => ({ line, index }))
                        .filter(({ line }) =>
                            line.toLowerCase().includes(query)
                        )
                        .slice(0, 3)
                        .map(
                            ({ line, index }) => `${index + 1}: ${line.trim()}`
                        );
                    if (
                        file.path.toLowerCase().includes(query) ||
                        lines.length > 0
                    ) {
                        matches.push({
                            path: file.path,
                            kind: file.kind,
                            lines
                        });
                    }
                }
                return JSON.stringify({ matches: matches.slice(0, 30) });
            }
            case 'read_python_file': {
                const path = this.requireManagedPythonPath(args.path);
                const active = session.target?.getDocumentState() ?? null;
                const adapter = await this.getPythonSettingsFolderAdapter();
                const content = decodeUtf8(
                    active && active.path === path
                        ? active.content
                        : await adapter.readFile(path)
                );
                const lines = content.split(/\r?\n/);
                const startLine = Math.max(1, Number(args.start_line) || 1);
                const endLine = Math.min(
                    lines.length,
                    Math.max(
                        startLine,
                        Number(args.end_line) || startLine + 199
                    )
                );
                return JSON.stringify({
                    path,
                    kind: this.getPythonDocumentKind(path),
                    revision:
                        active && active.path === path ? active.revision : null,
                    content: this.formatPythonLines(
                        content,
                        startLine,
                        endLine
                    ),
                    truncated: endLine < lines.length
                });
            }
            case 'open_python_document_in_editor': {
                const path = this.requireManagedPythonPath(args.path);
                const target = this.requirePythonTarget(session);
                if (!target.openFile) {
                    throw new Error(
                        'This chat cannot open other Python files.'
                    );
                }
                const opened = await target.openFile(path);
                if (!opened) throw new Error(`Could not open ${path}.`);
                return JSON.stringify(target.getDocumentState());
            }
            case 'create_python_draft_in_editor': {
                this.requireDocumentEditPermission(session);
                const target = this.requirePythonTarget(session);
                if (!target.createDraft) {
                    throw new Error('This chat cannot create Python drafts.');
                }
                const kind = args.kind;
                if (kind !== 'general-script' && kind !== 'glyph-filter') {
                    throw new Error(
                        'Draft kind must be general-script or glyph-filter.'
                    );
                }
                const state = target.createDraft(kind, args.content);
                session.markDocumentRead(state.revision);
                return JSON.stringify(state);
            }
            case 'replace_python_text_in_editor': {
                return this.applyPythonDocumentEdit(session, (target) => {
                    const oldText = String(args.old_text || '');
                    const newText = String(args.new_text || '');
                    if (!oldText) throw new Error('old_text is required.');
                    const state = target.replaceExactText(
                        oldText,
                        newText,
                        this.expectedDocumentRevision(session, args)
                    );
                    return { state, oldText, newText };
                });
            }
            case 'replace_python_document_in_editor': {
                return this.applyPythonDocumentEdit(session, (target) => {
                    if (typeof args.content !== 'string') {
                        throw new Error('content is required.');
                    }
                    const expectedRevision = this.expectedDocumentRevision(
                        session,
                        args
                    );
                    const oldText = target.getDocumentState().content;
                    const state = target.replaceContent(
                        args.content,
                        expectedRevision
                    );
                    return { state, oldText, newText: args.content };
                });
            }
            case 'validate_python_document': {
                const target = this.requirePythonTarget(session);
                const state = target.getDocumentState();
                const kindInfo = getPythonDocumentKindInfo(state);
                const syntax = this.validatePythonSyntax(state.content || '');
                const hasFilterFunction =
                    /^\s*def\s+classify_glyph\s*\(\s*glyph\s*\)\s*:/m.test(
                        state.content
                    );
                const hasEventTypes = /^\s*EVENT_TYPES\s*=/m.test(
                    state.content
                );
                const structureValid =
                    kindInfo.editorKind !== 'glyph-filter' ||
                    (hasEventTypes && hasFilterFunction);
                const messages: string[] = [];
                if (!syntax.valid) {
                    const location = syntax.line
                        ? ` on line ${syntax.line}${
                              syntax.offset ? `, column ${syntax.offset}` : ''
                          }`
                        : '';
                    messages.push(
                        syntax.checked
                            ? `Python syntax error${location}: ${syntax.message}`
                            : syntax.message
                    );
                }
                if (kindInfo.editorKind === 'glyph-filter') {
                    if (!hasEventTypes) {
                        messages.push('Glyph filters must define EVENT_TYPES.');
                    }
                    if (!hasFilterFunction) {
                        messages.push(
                            'Glyph filters must define classify_glyph(glyph).'
                        );
                    }
                }
                if (kindInfo.confidence !== 'saved-path') {
                    messages.push(kindInfo.message);
                }
                const targetProblems = target.validate?.(state) ?? [];
                messages.push(...targetProblems);
                return JSON.stringify({
                    kind: kindInfo.kind,
                    editorKind: kindInfo.editorKind,
                    kindConfidence: kindInfo.confidence,
                    kindMessage: kindInfo.message,
                    revision: state.revision,
                    valid:
                        syntax.valid &&
                        structureValid &&
                        targetProblems.length === 0,
                    syntaxChecked: syntax.checked,
                    syntaxValid: syntax.valid,
                    syntaxError: syntax.valid
                        ? null
                        : {
                              message: syntax.message,
                              line: syntax.line,
                              offset: syntax.offset,
                              text: syntax.text
                          },
                    structureValid,
                    message:
                        messages.length > 0
                            ? messages.join(' ')
                            : 'Python syntax and static structure are valid. Python was not run.'
                });
            }
            case 'get_editor_state': {
                const sm = (window as any).stateManager;
                const fm = (window as any).fontManager;
                if (!sm) throw new Error('State manager not available');

                const snapshot = sm.getStateSnapshot();
                const s = snapshot.state;

                // Build feature list with descriptions from all font-defined features
                const allFeatureTags = new Set<string>();
                const featuresIn = s.editor_opentype_features_in_subset || {};
                const featuresOut =
                    s.editor_opentype_features_not_in_subset || {};
                for (const tag of Object.keys(featuresIn))
                    allFeatureTags.add(tag);
                for (const tag of Object.keys(featuresOut))
                    allFeatureTags.add(tag);

                const features = [...allFeatureTags].sort().map((tag) => {
                    const availableToActivate = tag in featuresIn;
                    const enabledPreference = availableToActivate
                        ? featuresIn[tag] === true
                        : featuresOut[tag] === true;
                    const active =
                        availableToActivate && enabledPreference === true;
                    return {
                        tag,
                        description: getFeatureDescription(tag) || tag,
                        active,
                        enabled: enabledPreference,
                        availableToActivate,
                        // Kept for compatibility with earlier tool consumers.
                        inSubset: availableToActivate,
                        status: availableToActivate
                            ? active
                                ? 'Active now in the current editing subset.'
                                : 'Available to activate now in the current editing subset.'
                            : 'Exists in the font, but greyed out in the sidebar because the current editing subset cannot reach it yet.',
                        note: availableToActivate
                            ? active
                                ? 'This feature is on and affecting the current text.'
                                : 'Turn this on with set_editor_opentype_features when you want its effect.'
                            : 'The feature is real; it is just not reachable under the current text buffer and active feature set. Explain that to the user, then recommend enabling it with set_editor_opentype_features when its effect is wanted.'
                    };
                });

                const featureStateByTag = Object.fromEntries(
                    features.map((feature) => [feature.tag, feature.active])
                );

                const userspaceLocation = filterFiniteNumberRecord(
                    s.editor_variation_location
                );

                const axes = fm?.currentFontModel?.axes || [];
                const designspaceLocation = userspaceToDesignspace(
                    userspaceLocation as any,
                    axes
                );
                const textBufferRaw = String(s.editor_text_buffer || '');
                const textRunEditor = (window as any).glyphCanvas
                    ?.textRunEditor;
                const textRunStateMatches =
                    textRunEditor?.textBuffer === textBufferRaw;
                // The state snapshot is authoritative; only reuse parsed UI state
                // when it was derived from the same raw buffer.
                const textBufferDisplay =
                    textRunStateMatches &&
                    typeof textRunEditor.displayTextBuffer === 'string'
                        ? textRunEditor.displayTextBuffer
                        : textBufferRaw.replace(/\/\//g, '/');
                const explicitGlyphTokens = textRunStateMatches
                    ? textRunEditor.explicitGlyphTokens.map(
                          ({
                              name,
                              start,
                              end
                          }: {
                              name: string;
                              start: number;
                              end: number;
                          }) => ({ name, start, end })
                      )
                    : [];
                const liveGlyphNameBuffer = textRunStateMatches
                    ? textRunEditor.glyphNameBuffer
                    : null;
                const liveGlyphBuffer = textRunStateMatches
                    ? textRunEditor.shapedGlyphs
                    : null;
                const hasLiveShapingState =
                    Array.isArray(liveGlyphNameBuffer) &&
                    Array.isArray(liveGlyphBuffer);
                const liveCursorPosition =
                    textRunStateMatches &&
                    typeof textRunEditor.cursorPosition === 'number' &&
                    Number.isFinite(textRunEditor.cursorPosition)
                        ? textRunEditor.cursorPosition
                        : null;
                const snapshotCursor = Number(s.editor_cursor_position);
                const cursorPosition =
                    liveCursorPosition ??
                    (Number.isFinite(snapshotCursor) ? snapshotCursor : 0);
                const glyphCanvas = (window as any).glyphCanvas;
                const outlineEditor = glyphCanvas?.outlineEditor;
                const namedOutlineGlyph = sanitizeGlyphName(
                    outlineEditor?.currentGlyphName
                );
                const namedGetterGlyph = sanitizeGlyphName(
                    typeof glyphCanvas?.getCurrentGlyphName === 'function'
                        ? glyphCanvas.getCurrentGlyphName()
                        : null
                );
                const activeGlyphName =
                    outlineEditor?.active === true && namedOutlineGlyph
                        ? namedOutlineGlyph
                        : namedGetterGlyph;
                const joinLiveField = (
                    key: 'g' | 'ax' | 'cl',
                    fallback: unknown
                ) =>
                    hasLiveShapingState
                        ? liveGlyphBuffer
                              .map((glyph: Record<string, unknown>) =>
                                  String(glyph[key] ?? '')
                              )
                              .join(' ')
                        : fallback || '';

                return JSON.stringify({
                    textBufferRaw,
                    textBufferDisplay,
                    textBufferInterpretationIsCurrent: textRunStateMatches,
                    explicitGlyphTokens,
                    textBufferSyntax:
                        'Raw syntax: // is one literal slash; /glyphname is an explicit glyph reference only when it resolves. Never infer // unless textBufferRaw contains it.',
                    activeGlyphName,
                    cursorPosition,
                    glyphs: hasLiveShapingState
                        ? liveGlyphNameBuffer.join(' ')
                        : s.editor_harfbuzz_glyph_names || '',
                    gids: joinLiveField('g', s.editor_harfbuzz_gids),
                    advances: joinLiveField('ax', s.editor_harfbuzz_ax),
                    clusters: joinLiveField('cl', s.editor_harfbuzz_cl),
                    shapingStateSource: hasLiveShapingState
                        ? 'live-text-run'
                        : 'state-manager',
                    userspaceLocation,
                    designspaceLocation,
                    opentypeFeaturesExplanation:
                        'Every feature listed below exists in the font. availableToActivate true means it is reachable in the current editing subset (from the current text buffer and active feature set) and can be turned on/off immediately. availableToActivate false means the sidebar shows it greyed out: the feature still exists, but the current subset cannot reach it yet. When that happens, explain the situation clearly and recommend enabling the feature with set_editor_opentype_features if its effect is wanted. active is true only when the feature is both reachable and currently on. enabled is the on/off preference even when the feature is not currently reachable.',
                    featureStateByTag,
                    features,
                    file: s.editor_file || ''
                });
            }
            case 'set_prompt_history_summary': {
                const summary = String(args.summary || '').trim();
                if (!summary) {
                    throw new Error('Missing required parameter: summary');
                }
                if (!session.activePromptContext) {
                    throw new Error('No assistant prompt is currently running');
                }
                session.activePromptContext.historySummary = summary;
                return 'Prompt history summary will be used for subsequent edits.';
            }
            case 'get_font_opentype_info': {
                return this.getFontOpenTypeInfo(session);
            }
            case 'search_font_opentype_classes_and_features': {
                const query = args.query;
                if (query == null) {
                    throw new Error('Missing required parameter: query');
                }

                return this.searchFontOpenTypeClassesAndFeatures(
                    String(query),
                    session
                );
            }
            case 'set_editor_text_buffer': {
                const text = args.text;
                if (text == null)
                    throw new Error('Missing required parameter: text');

                const gcSet = (window as any).glyphCanvas;
                if (!gcSet?.textRunEditor)
                    throw new Error('Editor not available');

                gcSet.textRunEditor.setTextBuffer(String(text));
                return `Text buffer set to: ${text}`;
            }
            case 'set_editor_opentype_features': {
                const featureTags: string[] = args.features || [];
                const gcSet2 = (window as any).glyphCanvas;
                if (!gcSet2?.featuresManager)
                    throw new Error('Editor not available');

                const fm2 = gcSet2.featuresManager;
                await fm2.setEnabledFeatures(featureTags);

                const activeFeatures = Object.entries(fm2.featureSettings)
                    .filter(([, enabled]) => enabled)
                    .map(([tag]) => tag);

                return `Features updated. Active: ${activeFeatures.length > 0 ? activeFeatures.join(', ') : '(none)'}`;
            }
            case 'binary_font_api_docs':
                this.binaryFontApiDocsViewed = true;
                return BINARY_FONT_API_DOCS;
            case 'describe_binary_font': {
                return JSON.stringify(
                    getBinaryFontSurfaceDescription(
                        optionalTrimmedString(args.path)
                    )
                );
            }
            case 'list_binary_font_children': {
                assertBinaryFontMainWindow('list_binary_font_children');
                const analysisCompiler = requireBinaryFontAnalysisCompiler(
                    'list_binary_font_children'
                );
                const fontHash = requireBinaryFontHash(args);
                const path = requireTrimmedString(
                    args.path,
                    'Missing required parameter: path (string).'
                );
                assertOptionalNonNegativeInt(args.fontIndex, 'fontIndex');
                assertOptionalNonNegativeInt(args.limit, 'limit');

                const result = await fetchBinaryFontChildren(
                    analysisCompiler,
                    fontHash,
                    path,
                    args.fontIndex ?? 0,
                    args.limit
                );
                return JSON.stringify(result);
            }
            case 'search_binary_font_surface': {
                const query = requireTrimmedString(
                    args.query,
                    'Missing required parameter: query.'
                );
                const path = optionalTrimmedString(args.path);
                return JSON.stringify({
                    query,
                    path: path || null,
                    matches: searchBinaryFontSurface(query, path)
                });
            }
            case 'search_binary_font_children': {
                assertBinaryFontMainWindow('search_binary_font_children');
                const query = requireTrimmedString(
                    args.query,
                    'Missing required parameter: query.'
                );
                const fontHash = requireBinaryFontHash(args);
                const path = requireTrimmedString(
                    optionalTrimmedString(args.path) ||
                        optionalTrimmedString(args.withinPath),
                    'Missing required parameter: path (string).'
                );
                assertOptionalNonNegativeInt(args.fontIndex, 'fontIndex');
                assertOptionalNonNegativeInt(args.limit, 'limit');

                const analysisCompiler = requireBinaryFontAnalysisCompiler(
                    'search_binary_font_children',
                    { requireSeparate: true }
                );
                return JSON.stringify(
                    await searchBinaryFontChildren(
                        analysisCompiler,
                        fontHash,
                        path,
                        query,
                        args.fontIndex ?? 0,
                        args.limit ?? 64
                    )
                );
            }
            case 'search_binary_font': {
                const query = requireTrimmedString(
                    args.query,
                    'Missing required parameter: query.'
                );
                const surfaceMatches = searchBinaryFontSurface(
                    query,
                    optionalTrimmedString(args.path)
                );
                const fontHash = optionalTrimmedString(args.fontHash) || '';
                const withinPath = optionalTrimmedString(args.withinPath) || '';
                const matches = [...surfaceMatches];
                if (fontHash && withinPath) {
                    assertBinaryFontMainWindow('search_binary_font');
                    const analysisCompiler =
                        requireBinaryFontAnalysisCompiler('search_binary_font');
                    const childResult = await searchBinaryFontChildren(
                        analysisCompiler,
                        fontHash,
                        withinPath,
                        query,
                        typeof args.fontIndex === 'number' ? args.fontIndex : 0,
                        typeof args.limit === 'number' ? args.limit : 64
                    );
                    matches.push(...childResult.matches);
                }
                return JSON.stringify({
                    query,
                    fontHash: fontHash || null,
                    withinPath: withinPath || null,
                    matches
                });
            }
            case 'snapshot_binary_font': {
                assertBinaryFontMainWindow('snapshot_binary_font');
                const analysisCompiler = requireBinaryFontAnalysisCompiler(
                    'snapshot_binary_font',
                    { requireInspect: true }
                );
                const fontHash = requireBinaryFontHash(args);
                const profile = String(args.profile || 'summary').trim();
                assertOptionalNonNegativeInt(args.fontIndex, 'fontIndex');

                return await buildBinaryFontSnapshot(
                    analysisCompiler,
                    fontHash,
                    profile,
                    args.fontIndex ?? 0
                );
            }
            case 'compile_binary_font': {
                const target = args.target ?? 'full';
                if (
                    target !== 'full' &&
                    target !== 'subset' &&
                    target !== 'editing'
                ) {
                    throw new Error(
                        'target must be either "full" or "subset".'
                    );
                }
                const subsetTarget =
                    target === 'subset' || target === 'editing';
                const explicitGlyphNames = Array.isArray(args.glyphNames)
                    ? args.glyphNames.filter(
                          (n: unknown): n is string =>
                              typeof n === 'string' && n.length > 0
                      )
                    : [];
                if (
                    subsetTarget &&
                    typeof args.text !== 'string' &&
                    explicitGlyphNames.length === 0
                ) {
                    throw new Error(
                        'target "subset" requires text (string) or glyphNames (string[]).'
                    );
                }

                // When a staged sandbox workspace is active, compile directly
                // from the workspace's RustDoc copy so the assistant verifies
                // its own staged edits without knowing it is sandboxed.
                const stagedWorkFont =
                    session.stagedWorkspace?.getActiveWorkFont() ?? null;
                const stagedWorkHandle =
                    session.stagedWorkspace?.getActiveWorkHandle() ?? null;
                if (stagedWorkFont && stagedWorkHandle != null) {
                    const compileOpts: { subsetGlyphs?: string[] } = {};
                    if (subsetTarget) {
                        const runtime = getBinaryFontRuntime();
                        const fromText =
                            typeof args.text === 'string' &&
                            typeof runtime.fontManager
                                ?.deriveSubsetGlyphsFromText === 'function'
                                ? runtime.fontManager.deriveSubsetGlyphsFromText(
                                      args.text
                                  )
                                : [];
                        const merged = Array.from(
                            new Set([...fromText, ...explicitGlyphNames])
                        );
                        if (merged.length > 0) {
                            compileOpts.subsetGlyphs = merged;
                        }
                    }
                    const bytes = stagedWorkFont.compile(compileOpts);
                    const hash = this.computeShortFontHash(bytes);
                    this.storeCompiledFontCache(hash, {
                        bytes,
                        sourceHandle: stagedWorkHandle,
                        baseHandle:
                            session.stagedWorkspace?.getActiveBaseHandle() ??
                            null,
                        subsetGlyphs: compileOpts.subsetGlyphs,
                        text:
                            typeof args.text === 'string'
                                ? args.text
                                : undefined
                    });
                    return hash;
                }

                const runtime = getBinaryFontRuntime();
                const fontManager = runtime.fontManager;
                const editingCompiler = runtime.fontCompilation;
                if (
                    !fontManager ||
                    !editingCompiler ||
                    !runtime.fullFontCompilation
                ) {
                    throw new Error(
                        'compile_binary_font dependencies are not available yet.'
                    );
                }
                const analysisCompiler = requireBinaryFontAnalysisCompiler(
                    'compile_binary_font',
                    { requireSeparate: true, requireSendMessage: false }
                );
                assertBinaryFontMainWindow('compile_binary_font');
                const getFontRevision = () => {
                    const currentFont = fontManager.currentFont;
                    return {
                        pluginId: currentFont?.sourcePlugin?.getId?.() || '',
                        fontPath: currentFont?.path || '',
                        changeVersion:
                            currentFont?.documentState.changeVersion ?? null
                    };
                };
                await prepareBinaryFontAnalysisWorker(
                    fontManager,
                    editingCompiler,
                    analysisCompiler,
                    () => JSON.stringify(getFontRevision())
                );

                let result: { fontHash?: string };
                if (subsetTarget) {
                    if (
                        typeof fontManager.deriveSubsetGlyphsFromText !==
                        'function'
                    ) {
                        throw new Error(
                            'compile_binary_font subset target requires layout-closure support.'
                        );
                    }
                    if (
                        typeof analysisCompiler.compileCommittedDebugFont !==
                        'function'
                    ) {
                        throw new Error(
                            'compile_binary_font subset target is not available in the analysis compiler.'
                        );
                    }
                    const subsetGlyphs = fontManager.deriveSubsetGlyphsFromText(
                        args.text
                    );
                    if (!subsetGlyphs.length) {
                        throw new Error(
                            'target "subset" requires text that resolves to at least one glyph.'
                        );
                    }
                    result = await analysisCompiler.compileCommittedDebugFont(
                        subsetGlyphs,
                        'assistant-binary-font.ttf',
                        'editing'
                    );
                } else {
                    if (
                        typeof analysisCompiler.compileBinaryFont !== 'function'
                    ) {
                        throw new Error(
                            'compile_binary_font is not available in the analysis compiler.'
                        );
                    }
                    result = await analysisCompiler.compileBinaryFont(
                        'full',
                        'assistant-binary-font.ttf',
                        getBinaryFontAnalysisWorkerState(analysisCompiler)
                    );
                }
                return requireTrimmedString(
                    result.fontHash,
                    'compile_binary_font returned an empty font hash.'
                );
            }
            case 'shape_binary_font': {
                const fontHash = requireBinaryFontHash(args);
                if (typeof args.text !== 'string') {
                    throw new Error(
                        'Missing required parameter: text (string).'
                    );
                }
                assertOptionalPlainObject(args.features, 'features');
                assertOptionalPlainObject(
                    args.variationLocation,
                    'variationLocation'
                );

                const runtime = getBinaryFontRuntime();
                const shapeWithFontDetailed = runtime.shapeTextWithFontDetailed;
                if (
                    !runtime.fullFontCompilation ||
                    typeof runtime.fullFontCompilation
                        .getDebugCachedFontBytes !== 'function' ||
                    !shapeWithFontDetailed
                ) {
                    throw new Error(
                        'shape_binary_font dependencies are not available yet.'
                    );
                }
                const analysisCompiler = requireBinaryFontAnalysisCompiler(
                    'shape_binary_font',
                    { requireSeparate: true, requireSendMessage: false }
                );
                assertBinaryFontMainWindow('shape_binary_font');

                const variationLocation = filterFiniteNumberRecord(
                    args.variationLocation
                );
                const cachedEntry = this.compiledFontCache.get(fontHash);
                const fontBytes =
                    cachedEntry?.bytes ??
                    (await analysisCompiler.getDebugCachedFontBytes!(fontHash));
                const shaped = await shapeWithFontDetailed(
                    fontBytes,
                    args.text,
                    {
                        features: args.features,
                        variationLocation
                    }
                );
                return JSON.stringify({
                    fontHash,
                    text: args.text,
                    ...shaped
                });
            }
            case 'render_font_for_user': {
                const fontHash = requireBinaryFontHash(args);
                const mode = (args.mode ?? 'specimen') as FontPreviewMode;
                const variationLocation = filterFiniteNumberRecord(
                    args.variationLocation
                );
                const glyphNames = Array.isArray(args.glyphNames)
                    ? args.glyphNames.filter(
                          (n: unknown): n is string =>
                              typeof n === 'string' && n.length > 0
                      )
                    : undefined;
                const text =
                    typeof args.text === 'string' ? args.text : undefined;
                const caption =
                    typeof args.caption === 'string' ? args.caption : undefined;

                const cached = this.compiledFontCache.get(fontHash);
                let fontBytes = cached?.bytes;
                if (!fontBytes) {
                    const analysisCompiler = requireBinaryFontAnalysisCompiler(
                        'render_font_for_user',
                        { requireSeparate: true, requireSendMessage: false }
                    );
                    fontBytes =
                        await analysisCompiler.getDebugCachedFontBytes!(
                            fontHash
                        );
                }

                const renderOpts = {
                    text,
                    glyphNames,
                    variationLocation,
                    features: args.features,
                    mode,
                    showGuides: true
                };

                // Automatic Before/After against the unaltered original font
                // (staged baseHandle or live-edit pre-prompt baseline), using a
                // single unified viewBox so overlay alignment is pixel-exact.
                let baseBytes: Uint8Array | null = null;
                const baseHandle =
                    cached?.baseHandle ??
                    session.stagedWorkspace?.getActiveBaseHandle() ??
                    this.livePromptBaseHandle?.handle ??
                    null;
                if (baseHandle != null) {
                    try {
                        const backend = getRustDocBackend();
                        const compileOpts = cached?.subsetGlyphs
                            ? { subsetGlyphs: cached.subsetGlyphs }
                            : {};
                        baseBytes = backend.doc_compile(
                            baseHandle,
                            JSON.stringify(compileOpts)
                        );
                    } catch {
                        baseBytes = null;
                    }
                }

                const comparison = renderComparisonFontSvgs(
                    fontBytes,
                    baseBytes,
                    renderOpts
                );
                const afterRender = comparison.after;
                const beforeSvg = comparison.before?.svg ?? null;
                const hasBeforeAfter = comparison.hasBeforeAfter;

                session.appendItemToLatestAssistantTurn({
                    kind: 'font-preview',
                    svg: afterRender.svg,
                    beforeSvg,
                    caption,
                    mode,
                    hasBeforeAfter
                });

                return JSON.stringify({
                    rendered: true,
                    mode,
                    glyphCount: afterRender.glyphCount,
                    notdefCount: afterRender.notdefCount,
                    ...(afterRender.notdefCount > 0
                        ? {
                              warning:
                                  'Some characters rendered as .notdef (GID 0). Ensure compile_binary_font includes all characters in text or glyphNames.'
                          }
                        : {}),
                    width: afterRender.width,
                    height: afterRender.height,
                    hasBeforeAfter
                });
            }
            case 'inspect_rendered_font': {
                const fontHash = requireBinaryFontHash(args);
                const mode = (args.mode ?? 'specimen') as FontPreviewMode;
                const variationLocation = filterFiniteNumberRecord(
                    args.variationLocation
                );
                const glyphNames = Array.isArray(args.glyphNames)
                    ? args.glyphNames.filter(
                          (n: unknown): n is string =>
                              typeof n === 'string' && n.length > 0
                      )
                    : undefined;
                const text =
                    typeof args.text === 'string' ? args.text : undefined;
                const maxWidth =
                    typeof args.width === 'number' ? args.width : 1024;
                const maxHeight =
                    typeof args.height === 'number' ? args.height : 512;

                const cached = this.compiledFontCache.get(fontHash);
                let fontBytes = cached?.bytes;
                if (!fontBytes) {
                    const analysisCompiler = requireBinaryFontAnalysisCompiler(
                        'inspect_rendered_font',
                        { requireSeparate: true, requireSendMessage: false }
                    );
                    fontBytes =
                        await analysisCompiler.getDebugCachedFontBytes!(
                            fontHash
                        );
                }

                const rendered = renderCompiledFontToSvg(fontBytes, {
                    text,
                    glyphNames,
                    variationLocation,
                    features: args.features,
                    mode,
                    showGuides: args.showGuides === true
                });

                let imageDataUrl: string | null = null;
                try {
                    imageDataUrl = await renderSvgToPngDataUrl(
                        rendered.svg,
                        maxWidth,
                        maxHeight
                    );
                } catch {
                    imageDataUrl = null;
                }

                return JSON.stringify({
                    rendered: true,
                    mode,
                    glyphCount: rendered.glyphCount,
                    notdefCount: rendered.notdefCount,
                    ...(rendered.notdefCount > 0
                        ? {
                              warning:
                                  'Some characters rendered as .notdef (GID 0). Ensure compile_binary_font includes all characters in text or glyphNames.'
                          }
                        : {}),
                    width: rendered.width,
                    height: rendered.height,
                    imageDataUrl
                });
            }
            case 'inspect_binary_font': {
                assertBinaryFontMainWindow('inspect_binary_font');
                if (!this.binaryFontApiDocsViewed) {
                    throw new Error(
                        'Call binary_font_api_docs before inspect_binary_font.'
                    );
                }
                const fontHash = requireBinaryFontHash(args);
                if (!Array.isArray(args.paths)) {
                    throw new Error(
                        'Missing required parameter: paths (array of strings).'
                    );
                }
                assertOptionalNonNegativeInt(args.fontIndex, 'fontIndex');
                if (
                    args.paths.some((path: unknown) => typeof path !== 'string')
                ) {
                    throw new Error('Every inspection path must be a string.');
                }

                const analysisCompiler = requireBinaryFontAnalysisCompiler(
                    'inspect_binary_font',
                    {
                        requireSeparate: true,
                        requireInspect: true,
                        requireSendMessage: false
                    }
                );

                const result = await analysisCompiler.inspectDebugCachedFont!(
                    fontHash,
                    {
                        fontIndex: args.fontIndex,
                        paths: args.paths
                    }
                );
                return JSON.stringify(result);
            }
            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    }

    async fetchText(url: string): Promise<string> {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`Not found (HTTP ${res.status})`);
        return await res.text();
    }

    // ── Chat (AssistantChatSession does the work) ──

    streamRound(
        messages: AssistantChatMessage[],
        onChunk: (text: string) => void,
        billingRunId: string,
        signal?: AbortSignal,
        previousGenerationIds?: string[]
    ): Promise<AssistantRoundResult> {
        return this.session.streamRound(
            messages,
            onChunk,
            billingRunId,
            signal,
            previousGenerationIds
        );
    }

    async sendPrompt() {
        if (
            !this.promptInput ||
            !this.messagesContainer ||
            this.isStreaming ||
            this.promptInput.disabled
        )
            return;
        const prompt = this.promptInput.value.trim();
        if (!prompt) return;

        this.promptInput.value = '';
        this.promptInput.style.height = 'auto';
        await this.session.send(prompt);
        this.promptInput?.focus();
    }

    private interruptPrompt() {
        this.session.stop();
    }

    showStreamIndicator() {
        const el = document.getElementById('assistant-stream-indicator');
        if (el) el.style.display = 'flex';
    }

    hideStreamIndicator() {
        const el = document.getElementById('assistant-stream-indicator');
        if (el) el.style.display = 'none';
    }

    escapeHtml(text: string): string {
        return escapeHtml(text);
    }

    highlightPython(code: string): string {
        return highlightPython(code);
    }

    formatUsageMetrics(usage: UsageMetrics | null | undefined): string {
        return formatUsageMetrics(usage);
    }

    updateSessionMetricsBar(): void {
        const bar = document.getElementById('assistant-session-metrics');
        if (!bar) return;
        const isDev = window.isDevelopment?.() ?? false;
        if (!isDev) {
            bar.style.display = 'none';
            bar.textContent = '';
            return;
        }
        const s = this.sessionTotals;
        const hasData =
            s.prompt_tokens != null ||
            s.completion_tokens != null ||
            s.total_cost != null;
        const served = this.session.lastServed;
        const servedLabel = served?.model
            ? `${served.model}${served.provider ? ` (${served.provider})` : ''}${served.fallback ? ' [fallback]' : ''}`
            : '';
        const metricsText = formatUsageMetrics(s);
        const parts = [servedLabel, metricsText].filter(Boolean);
        if (parts.length === 0) {
            bar.style.display = 'none';
            return;
        }
        bar.style.display = 'inline';
        bar.textContent = parts.join(' · ');
    }

    newChat() {
        this.session.reset();
        if (this.promptInput) {
            this.promptInput.value = '';
            this.promptInput.style.height = 'auto';
        }
        this.lockAssistantInput(
            !this.isAuthenticated || !this.canUseAssistant()
        );
        this.hideStreamIndicator();
        if (this.promptInput && !this.promptInput.disabled) {
            this.promptInput.focus();
        }
    }
}

function initAssistant() {
    const checkReady = () => {
        if (window.authManager) {
            window.aiAssistant = new AIAssistant();
        } else {
            setTimeout(checkReady, 100);
        }
    };
    checkReady();
}

if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', initAssistant);
else initAssistant();

export default AIAssistant;
