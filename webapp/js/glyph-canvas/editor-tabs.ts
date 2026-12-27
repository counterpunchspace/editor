import { isRecord as isPlainRecord } from '../type-guards';
/**
 * Versioned editor tabs storage and controller.
 *
 * Each tab stores its text, cursor position, paragraph column width/origin,
 * line height, alignment, zoom/pan viewport, and passive preview split panels.
 *
 * Storage in `font.format_specific`:
 * - Private rich/settings key: `com.counterpunch.tabs` (versioned JSON object,
 *   plist-safe: no `null` or `boolean` values so it round-trips through
 *   `.babelfont`, `.glyphs`/`.glyphspackage` `userData`, and `.ufo` `lib.plist`).
 * - Lean Glyphs compatibility key: `com.schriftgestalt.Glyphs.displayStrings`
 *   (plain `string[]` mirroring each tab's lean text).
 */

import { Logger } from '../logger';
import {
    DEFAULT_LINE_HEIGHT_PERCENT,
    DEFAULT_TEXT_ALIGN,
    isTextAlign,
    normalizeTextNewlines,
    parseLineHeightPercent,
    parseParagraphWidth,
    type TextAlign
} from './text-run-layout';
import {
    computeCenteredPan,
    computeFontCenterFromFrame,
    type SavedPreviewSplitState
} from './preview-split';
import {
    getScreenUnitScale,
    MAX_VIEWPORT_SCALE,
    MIN_VIEWPORT_SCALE,
    pointSizeToViewportScale,
    viewportScaleToPointSize
} from './point-size';
import { textLayoutControls } from './text-layout-controls';
import { GLYPHS_USER_DATA_KEY } from '../path-stroke';
import type { ViewportFrame } from './viewport';

const console = new Logger('EditorTabs');

export const COUNTERPUNCH_TABS_FORMAT_KEY = 'com.counterpunch.tabs';
export const GLYPHS_DISPLAY_STRINGS_KEY =
    'com.schriftgestalt.Glyphs.displayStrings';
export { GLYPHS_USER_DATA_KEY };
export const UFO_LIB_KEY = 'norad.lib';
export const COUNTERPUNCH_TABS_SCHEMA_VERSION = 1 as const;
const MAX_EDITOR_TABS_PAYLOAD_BYTES = 256 * 1024;

export interface SavedTabPreviewPanel {
    pointSize: number;
}

export interface SavedTabPreviewSplit {
    ratios: [number, number] | [number, number, number];
    panels:
        [SavedTabPreviewPanel] | [SavedTabPreviewPanel, SavedTabPreviewPanel];
}

export interface SavedTabViewport {
    scale: number;
    panX: number;
    panY: number;
    centerX?: number;
    centerY?: number;
    pointSize?: number;
}

export interface SavedTabLayout {
    lineHeightPercent: number;
    textAlign: TextAlign;
    paragraphWidth?: number;
    paragraphOriginX?: number;
    viewport?: SavedTabViewport;
    previewSplit?: SavedTabPreviewSplit;
}

export interface SavedEditorTab {
    id: string;
    text: string;
    cursorPosition?: number;
    layout: SavedTabLayout;
}

export interface CounterpunchTabsDocumentV1 {
    version: 1;
    activeTabId: string;
    tabs: SavedEditorTab[];
}

export type EditorTabsLoadSource = 'counterpunch' | 'glyphs' | 'default';

export interface EditorTabsHost {
    textRunEditor: {
        textBuffer: string;
        cursorPosition: number;
        lineHeightPercent: number;
        textAlign: TextAlign;
        paragraphWidth: number | null;
        paragraphOriginX: number;
        setTextBuffer: (text: string) => void;
        saveTextBuffer?: () => void;
        setLineHeightPercent: (
            percent: number,
            options?: { skipShape?: boolean }
        ) => void;
        setTextAlign: (
            align: TextAlign,
            options?: { skipShape?: boolean }
        ) => void;
        setParagraphColumn: (
            width: number | null,
            originX: number,
            options?: { skipShape?: boolean; silent?: boolean }
        ) => void;
        clearSelection: () => void;
        updateCursorVisualPosition: () => void;
        shapeText: (skipRender?: boolean) => void;
        relayoutLines: () => void;
    } | null;
    viewportManager: {
        scale: number;
        panX: number;
        panY: number;
        setScale?: (scale: number) => void;
    } | null;
    previewSplit: {
        exportState: () => SavedPreviewSplitState | null;
        applyState: (
            saved: SavedPreviewSplitState | null,
            options?: { persistLocalStorage?: boolean; notify?: boolean }
        ) => void;
    } | null;
    outlineEditor: {
        active: boolean;
        exitEditMode?: () => void;
    };
    canvas: HTMLCanvasElement | null;
    getCanvasContentFrame: () => ViewportFrame;
    exitGlyphEditMode?: () => void;
    applyInitialViewportFit?: () => Promise<void> | void;
    render: () => void;
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveFiniteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? value
        : null;
}

function roundTo(value: number, decimals: number): number {
    const factor = Math.pow(10, decimals);
    return Math.round(value * factor) / factor;
}

function parseSavedViewport(raw: unknown): SavedTabViewport | undefined {
    if (!isPlainRecord(raw)) return undefined;
    const scale = positiveFiniteNumber(raw.scale);
    const panX = finiteNumber(raw.panX);
    const panY = finiteNumber(raw.panY);
    if (scale === null || panX === null || panY === null) {
        return undefined;
    }
    const viewport: SavedTabViewport = {
        scale: roundTo(scale, 6),
        panX: roundTo(panX, 2),
        panY: roundTo(panY, 2)
    };
    const centerX = finiteNumber(raw.centerX);
    const centerY = finiteNumber(raw.centerY);
    if (centerX !== null && centerY !== null) {
        viewport.centerX = roundTo(centerX, 2);
        viewport.centerY = roundTo(centerY, 2);
    }
    const pointSize = positiveFiniteNumber(raw.pointSize);
    if (pointSize !== null) {
        viewport.pointSize = roundTo(pointSize, 2);
    }
    return viewport;
}

function parseSavedPreviewSplit(
    raw: unknown
): SavedTabPreviewSplit | undefined {
    if (!isPlainRecord(raw)) return undefined;
    const ratios = raw.ratios;
    const panels = raw.panels;
    if (!Array.isArray(ratios) || !Array.isArray(panels)) {
        return undefined;
    }

    const parsedPanels: SavedTabPreviewPanel[] = [];
    for (const entry of panels) {
        if (!isPlainRecord(entry)) return undefined;
        const pt = positiveFiniteNumber(entry.pointSize);
        if (pt === null) return undefined;
        parsedPanels.push({ pointSize: roundTo(pt, 1) });
    }

    const parsedRatios = ratios.map(positiveFiniteNumber);
    if (parsedRatios.some((r) => r === null)) return undefined;
    const nums = parsedRatios as number[];

    if (nums.length === 2 && parsedPanels.length === 1) {
        const sum = nums[0] + nums[1];
        return {
            ratios: [roundTo(nums[0] / sum, 4), roundTo(nums[1] / sum, 4)],
            panels: [parsedPanels[0]]
        };
    }

    if (nums.length === 3 && parsedPanels.length === 2) {
        const sum = nums[0] + nums[1] + nums[2];
        return {
            ratios: [
                roundTo(nums[0] / sum, 4),
                roundTo(nums[1] / sum, 4),
                roundTo(nums[2] / sum, 4)
            ],
            panels: [parsedPanels[0], parsedPanels[1]]
        };
    }

    return undefined;
}

function parseSavedLayout(raw: unknown): SavedTabLayout {
    const record = isPlainRecord(raw) ? raw : {};
    const lineHeight =
        parseLineHeightPercent(record.lineHeightPercent) ??
        DEFAULT_LINE_HEIGHT_PERCENT;
    const textAlign = isTextAlign(record.textAlign)
        ? record.textAlign
        : DEFAULT_TEXT_ALIGN;
    const layout: SavedTabLayout = {
        lineHeightPercent: roundTo(lineHeight, 2),
        textAlign
    };
    const paragraphWidth = parseParagraphWidth(record.paragraphWidth);
    if (paragraphWidth !== null) {
        layout.paragraphWidth = roundTo(paragraphWidth, 2);
    }
    const paragraphOriginX = finiteNumber(record.paragraphOriginX);
    if (paragraphOriginX !== null && Math.abs(paragraphOriginX) > 0.005) {
        layout.paragraphOriginX = roundTo(paragraphOriginX, 2);
    }
    const viewport = parseSavedViewport(record.viewport);
    if (viewport) {
        layout.viewport = viewport;
    }
    const previewSplit = parseSavedPreviewSplit(record.previewSplit);
    if (previewSplit) {
        layout.previewSplit = previewSplit;
    }
    return layout;
}

function createDefaultLayout(
    overrides?: Partial<SavedTabLayout>
): SavedTabLayout {
    const layout: SavedTabLayout = {
        lineHeightPercent:
            overrides?.lineHeightPercent ?? DEFAULT_LINE_HEIGHT_PERCENT,
        textAlign: overrides?.textAlign ?? DEFAULT_TEXT_ALIGN
    };
    if (
        overrides?.paragraphWidth !== undefined &&
        overrides.paragraphWidth > 0
    ) {
        layout.paragraphWidth = roundTo(overrides.paragraphWidth, 2);
    }
    if (
        overrides?.paragraphOriginX !== undefined &&
        Math.abs(overrides.paragraphOriginX) > 0.005
    ) {
        layout.paragraphOriginX = roundTo(overrides.paragraphOriginX, 2);
    }
    if (overrides?.viewport) {
        layout.viewport = { ...overrides.viewport };
    }
    if (overrides?.previewSplit) {
        layout.previewSplit = clonePreviewSplit(overrides.previewSplit);
    }
    return layout;
}

function clonePreviewSplit(split: SavedTabPreviewSplit): SavedTabPreviewSplit {
    if (split.ratios.length === 3 && split.panels.length === 2) {
        return {
            ratios: [split.ratios[0], split.ratios[1], split.ratios[2]],
            panels: [
                { pointSize: split.panels[0].pointSize },
                { pointSize: split.panels[1].pointSize }
            ]
        };
    }
    return {
        ratios: [split.ratios[0], split.ratios[1]],
        panels: [{ pointSize: split.panels[0].pointSize }]
    };
}

export function cloneSavedTab(
    tab: SavedEditorTab,
    newId?: string
): SavedEditorTab {
    const cloned: SavedEditorTab = {
        id: newId ?? tab.id,
        text: tab.text,
        layout: createDefaultLayout(tab.layout)
    };
    if (
        typeof tab.cursorPosition === 'number' &&
        Number.isFinite(tab.cursorPosition) &&
        tab.cursorPosition > 0
    ) {
        cloned.cursorPosition = Math.min(
            Math.round(tab.cursorPosition),
            tab.text.length
        );
    }
    return cloned;
}

function nextTabId(existingTabs: SavedEditorTab[]): string {
    const used = new Set(existingTabs.map((t) => t.id));
    let n = existingTabs.length + 1;
    while (used.has(`tab-${n}`)) {
        n += 1;
    }
    return `tab-${n}`;
}

/**
 * Parse and upgrade a versioned `com.counterpunch.tabs` document.
 * Accepts either a parsed object or a JSON string.
 */
export function parseCounterpunchTabsDocument(
    raw: unknown
): CounterpunchTabsDocumentV1 | null {
    let input: unknown = raw;
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return null;
        try {
            input = JSON.parse(trimmed);
        } catch {
            return null;
        }
    }
    if (!isPlainRecord(input)) return null;

    const version = finiteNumber(input.version);
    if (version === null || version < 1) {
        return null;
    }

    // Future schema versions (2, 3, …) can branch here; v1-compatible fields parse directly.
    return parseV1TabsDocument(input);
}

function parseV1TabsDocument(
    record: Record<string, unknown>
): CounterpunchTabsDocumentV1 | null {
    if (!Array.isArray(record.tabs) || record.tabs.length === 0) {
        return null;
    }

    const tabs: SavedEditorTab[] = [];
    const seenIds = new Set<string>();

    for (const rawTab of record.tabs) {
        if (!isPlainRecord(rawTab)) continue;
        const text =
            typeof rawTab.text === 'string'
                ? normalizeTextNewlines(rawTab.text)
                : '';
        let id =
            typeof rawTab.id === 'string' && rawTab.id.trim().length > 0
                ? rawTab.id.trim()
                : nextTabId(tabs);
        while (seenIds.has(id)) {
            id = nextTabId(tabs);
        }
        seenIds.add(id);

        const tab: SavedEditorTab = {
            id,
            text,
            layout: parseSavedLayout(rawTab.layout)
        };
        const cursor = finiteNumber(rawTab.cursorPosition);
        if (cursor !== null && cursor > 0) {
            tab.cursorPosition = Math.min(Math.round(cursor), text.length);
        }
        tabs.push(tab);
    }

    if (tabs.length === 0) {
        return null;
    }

    const requestedActiveId =
        typeof record.activeTabId === 'string' ? record.activeTabId : '';
    const activeTabId = seenIds.has(requestedActiveId)
        ? requestedActiveId
        : tabs[0].id;

    return {
        version: COUNTERPUNCH_TABS_SCHEMA_VERSION,
        activeTabId,
        tabs
    };
}

/**
 * Produce a clean, plist-safe v1 JSON object (no `null` or `boolean` values)
 * suitable for `.babelfont`, `.glyphs` `userData`, and `.ufo` `lib.plist`.
 */
export function serializeCounterpunchTabsDocument(
    doc: CounterpunchTabsDocumentV1
): CounterpunchTabsDocumentV1 {
    return {
        version: COUNTERPUNCH_TABS_SCHEMA_VERSION,
        activeTabId: doc.activeTabId,
        tabs: doc.tabs.map((tab) => cloneSavedTab(tab))
    };
}

/**
 * Extract lean plain text for Glyphs `DisplayStrings` from a tab.
 * Keeps newlines and `/glyphname` tokens that Glyphs understands.
 */
export function toLeanGlyphsDisplayString(tab: SavedEditorTab): string {
    return normalizeTextNewlines(tab.text || '');
}

export function toGlyphsDisplayStrings(
    doc: CounterpunchTabsDocumentV1
): string[] {
    return doc.tabs.map(toLeanGlyphsDisplayString);
}

function readGlyphsDisplayStrings(
    formatSpecific: Record<string, unknown> | null | undefined
): string[] | null {
    if (!formatSpecific) return null;
    const raw = formatSpecific[GLYPHS_DISPLAY_STRINGS_KEY];
    if (!Array.isArray(raw)) return null;
    const strings = raw
        .filter((entry): entry is string => typeof entry === 'string')
        .map(normalizeTextNewlines);
    return strings.length > 0 ? strings : null;
}

function readRawCounterpunchTabs(
    formatSpecific: Record<string, unknown> | null | undefined
): unknown {
    if (!formatSpecific) return null;
    if (COUNTERPUNCH_TABS_FORMAT_KEY in formatSpecific) {
        return formatSpecific[COUNTERPUNCH_TABS_FORMAT_KEY];
    }
    const userData = formatSpecific[GLYPHS_USER_DATA_KEY];
    if (isPlainRecord(userData) && COUNTERPUNCH_TABS_FORMAT_KEY in userData) {
        return userData[COUNTERPUNCH_TABS_FORMAT_KEY];
    }
    const ufoLib = formatSpecific[UFO_LIB_KEY];
    if (isPlainRecord(ufoLib) && COUNTERPUNCH_TABS_FORMAT_KEY in ufoLib) {
        return ufoLib[COUNTERPUNCH_TABS_FORMAT_KEY];
    }
    return null;
}

function arraysEqualStrings(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * Load tabs from a font's `format_specific`, reading Counterpunch's private
 * key first (direct, Glyphs `userData`, or UFO `lib`), reconciling external
 * edits in Glyphs `DisplayStrings` if present, or importing `DisplayStrings`
 * when opening a `.glyphs` file for the first time.
 */
export function readTabsFromFontFormatSpecific(
    formatSpecific: Record<string, unknown> | null | undefined,
    fallbackText: string = 'Hamburgevons'
): { doc: CounterpunchTabsDocumentV1; source: EditorTabsLoadSource } {
    const cpDoc = parseCounterpunchTabsDocument(
        readRawCounterpunchTabs(formatSpecific)
    );
    const displayStrings = readGlyphsDisplayStrings(formatSpecific);

    if (cpDoc) {
        if (
            displayStrings &&
            !arraysEqualStrings(toGlyphsDisplayStrings(cpDoc), displayStrings)
        ) {
            // Reconcile external edits made to DisplayStrings in Glyphs while
            // preserving rich settings for any tabs whose lean text still matches.
            const remaining = [...cpDoc.tabs];
            const reconciled: SavedEditorTab[] = [];
            for (const ds of displayStrings) {
                const matchIdx = remaining.findIndex(
                    (candidate) => toLeanGlyphsDisplayString(candidate) === ds
                );
                if (matchIdx >= 0) {
                    reconciled.push(remaining.splice(matchIdx, 1)[0]);
                } else {
                    reconciled.push({
                        id: nextTabId([...reconciled, ...remaining]),
                        text: ds,
                        layout: createDefaultLayout()
                    });
                }
            }
            const activeStillExists = reconciled.some(
                (t) => t.id === cpDoc.activeTabId
            );
            return {
                doc: {
                    version: COUNTERPUNCH_TABS_SCHEMA_VERSION,
                    activeTabId: activeStillExists
                        ? cpDoc.activeTabId
                        : reconciled[0].id,
                    tabs: reconciled
                },
                source: 'counterpunch'
            };
        }
        return { doc: cpDoc, source: 'counterpunch' };
    }

    if (displayStrings && displayStrings.length > 0) {
        const tabs: SavedEditorTab[] = displayStrings.map((text, index) => ({
            id: `tab-${index + 1}`,
            text,
            layout: createDefaultLayout()
        }));
        return {
            doc: {
                version: COUNTERPUNCH_TABS_SCHEMA_VERSION,
                activeTabId: tabs[0].id,
                tabs
            },
            source: 'glyphs'
        };
    }

    const defaultTab: SavedEditorTab = {
        id: 'tab-1',
        text: normalizeTextNewlines(fallbackText),
        layout: createDefaultLayout()
    };
    return {
        doc: {
            version: COUNTERPUNCH_TABS_SCHEMA_VERSION,
            activeTabId: defaultTab.id,
            tabs: [defaultTab]
        },
        source: 'default'
    };
}

/**
 * Format the beginning of a tab's text for display in the titlebar dropdown
 * button or menu item.
 */
export function formatTabPreviewLabel(
    text: string,
    maxChars: number = 24
): string {
    const sample = text ? text.slice(0, Math.max(maxChars * 4, 64)) : '';
    const normalized = normalizeTextNewlines(sample);
    if (!normalized.trim()) {
        return 'Empty tab';
    }
    const collapsed = normalized
        .replace(/\n+/g, ' ↵ ')
        .replace(/\s+/g, ' ')
        .trim();
    const chars = Array.from(collapsed);
    if (chars.length <= maxChars) {
        return collapsed;
    }
    return `${chars
        .slice(0, Math.max(1, maxChars - 1))
        .join('')
        .trimEnd()}…`;
}

function previewSplitToTabFormat(
    saved: SavedPreviewSplitState | null
): SavedTabPreviewSplit | undefined {
    if (!saved) return undefined;
    if (saved.ratios.length === 3 && saved.pointSizes.length === 2) {
        return {
            ratios: [
                roundTo(saved.ratios[0], 4),
                roundTo(saved.ratios[1], 4),
                roundTo(saved.ratios[2], 4)
            ],
            panels: [
                { pointSize: roundTo(saved.pointSizes[0], 1) },
                { pointSize: roundTo(saved.pointSizes[1], 1) }
            ]
        };
    }
    return {
        ratios: [roundTo(saved.ratios[0], 4), roundTo(saved.ratios[1], 4)],
        panels: [{ pointSize: roundTo(saved.pointSizes[0], 1) }]
    };
}

function tabFormatToPreviewSplit(
    split: SavedTabPreviewSplit | undefined
): SavedPreviewSplitState | null {
    if (!split) return null;
    if (split.ratios.length === 3 && split.panels.length === 2) {
        return {
            ratios: [split.ratios[0], split.ratios[1], split.ratios[2]],
            pointSizes: [split.panels[0].pointSize, split.panels[1].pointSize]
        };
    }
    return {
        ratios: [split.ratios[0], split.ratios[1]],
        pointSizes: [split.panels[0].pointSize]
    };
}

const FONT_SYNC_DEBOUNCE_MS = 800;

export class EditorTabsController {
    private readonly host: EditorTabsHost;
    private doc: CounterpunchTabsDocumentV1;
    private suppressCapture = false;
    private syncTimer: number | null = null;
    private pendingMarkDirty = false;
    private lastWrittenSignature: string | null = null;
    private hasLoadedFromFont = false;
    /**
     * A tab that is only looked at, such as a rule’s example. It is never
     * written to the font; `doc.activeTabId` keeps the tab to go back to.
     */
    private temporaryTab: SavedEditorTab | null = null;

    constructor(host: EditorTabsHost) {
        this.host = host;
        this.doc = {
            version: COUNTERPUNCH_TABS_SCHEMA_VERSION,
            activeTabId: 'tab-1',
            tabs: [
                {
                    id: 'tab-1',
                    text: host.textRunEditor?.textBuffer ?? 'Hamburgevons',
                    layout: createDefaultLayout()
                }
            ]
        };
    }

    getTabs(): readonly SavedEditorTab[] {
        return this.doc.tabs;
    }

    getActiveTab(): SavedEditorTab {
        return (
            this.temporaryTab ??
            this.doc.tabs.find((t) => t.id === this.doc.activeTabId) ??
            this.doc.tabs[0]
        );
    }

    get hasTemporaryTab(): boolean {
        return this.temporaryTab !== null;
    }

    /** Show `text` without adding a tab to the font. */
    openTemporaryTab(text: string): void {
        this.captureActiveTabFromCanvas({ includeViewport: true });
        const { lineHeightPercent, textAlign } = this.getActiveTab().layout;
        this.temporaryTab = {
            id: 'temporary',
            text: normalizeTextNewlines(text),
            cursorPosition: text.length,
            layout: createDefaultLayout({ lineHeightPercent, textAlign })
        };
        this.showActiveTab();
        this.notifyChanged();
    }

    /** Go back to the tab the temporary one was opened from. */
    closeTemporaryTab(): boolean {
        if (!this.temporaryTab) return false;
        this.temporaryTab = null;
        this.showActiveTab();
        this.notifyChanged();
        return true;
    }

    /** Turn the temporary tab into one of the font’s tabs. */
    keepTemporaryTab(): void {
        const kept = this.temporaryTab;
        if (!kept) return;
        this.captureActiveTabFromCanvas({ includeViewport: true });
        this.temporaryTab = null;
        kept.id = nextTabId(this.doc.tabs);
        this.doc.tabs.push(kept);
        this.doc.activeTabId = kept.id;
        this.host.textRunEditor?.saveTextBuffer?.();
        this.flushToFont({ markDirty: true });
        this.notifyChanged();
    }

    private showActiveTab(): void {
        const hasViewport = Boolean(this.getActiveTab().layout.viewport);
        this.applyActiveTabToCanvas({
            restoreViewport: hasViewport,
            restorePreviewSplit: true,
            triggerCompile: true
        });
        if (!hasViewport) void this.host.applyInitialViewportFit?.();
        this.host.canvas?.focus({ preventScroll: true });
    }

    getActiveTabIndex(): number {
        const idx = this.doc.tabs.findIndex(
            (t) => t.id === this.doc.activeTabId
        );
        return idx >= 0 ? idx : 0;
    }

    /**
     * Load saved tabs from a newly opened font's `format_specific` without
     * mutating or dirtying the font.
     */
    loadFromFont(
        formatSpecific: Record<string, unknown> | null | undefined,
        options?: {
            fallbackText?: string;
            applyToCanvas?: boolean;
            urlOverrides?: {
                text?: string;
                sparse?: boolean;
                lineHeight?: number | null;
                textAlign?: TextAlign | null;
            };
        }
    ): { source: EditorTabsLoadSource; hasSavedViewport: boolean } {
        this.cancelPendingSync();
        const fallback =
            options?.fallbackText ??
            this.host.textRunEditor?.textBuffer ??
            'Hamburgevons';
        const loaded = readTabsFromFontFormatSpecific(formatSpecific, fallback);
        this.doc = loaded.doc;
        this.temporaryTab = null;
        this.hasLoadedFromFont = true;
        this.lastWrittenSignature = this.computeSignature(this.doc);

        // Apply URL overrides to the active tab in memory (preserving all
        // other tabs in the font).
        const active = this.getActiveTab();
        const overrides = options?.urlOverrides;
        let urlOverrodeText = false;
        if (overrides?.text !== undefined) {
            active.text = normalizeTextNewlines(overrides.text);
            urlOverrodeText = true;
        } else if (overrides?.sparse) {
            active.text = '';
            urlOverrodeText = true;
        }
        if (
            overrides?.lineHeight !== undefined &&
            overrides.lineHeight !== null
        ) {
            active.layout.lineHeightPercent = overrides.lineHeight;
        }
        if (overrides?.textAlign) {
            active.layout.textAlign = overrides.textAlign;
        }
        if (urlOverrodeText) {
            delete active.layout.viewport;
            delete active.cursorPosition;
        }

        const hasSavedViewport = Boolean(active.layout.viewport);

        if (options?.applyToCanvas !== false) {
            this.applyActiveTabToCanvas({
                restoreViewport: hasSavedViewport,
                restorePreviewSplit: loaded.source === 'counterpunch',
                triggerCompile: false
            });
        }

        this.notifyChanged();
        return { source: loaded.source, hasSavedViewport };
    }

    /** Capture current live canvas text, layout, viewport, and preview splits into the active tab. */
    captureActiveTabFromCanvas(options?: {
        includeViewport?: boolean;
    }): boolean {
        if (this.suppressCapture) return false;
        const textRun = this.host.textRunEditor;
        if (!textRun) return false;

        const active = this.getActiveTab();
        active.text = normalizeTextNewlines(textRun.textBuffer || '');
        if (textRun.cursorPosition > 0) {
            active.cursorPosition = Math.min(
                textRun.cursorPosition,
                active.text.length
            );
        } else {
            delete active.cursorPosition;
        }

        active.layout.lineHeightPercent = roundTo(
            textRun.lineHeightPercent ?? DEFAULT_LINE_HEIGHT_PERCENT,
            2
        );
        active.layout.textAlign = isTextAlign(textRun.textAlign)
            ? textRun.textAlign
            : DEFAULT_TEXT_ALIGN;

        if (textRun.paragraphWidth !== null && textRun.paragraphWidth > 0) {
            active.layout.paragraphWidth = roundTo(textRun.paragraphWidth, 2);
        } else {
            delete active.layout.paragraphWidth;
        }

        if (
            Number.isFinite(textRun.paragraphOriginX) &&
            Math.abs(textRun.paragraphOriginX) > 0.005
        ) {
            active.layout.paragraphOriginX = roundTo(
                textRun.paragraphOriginX,
                2
            );
        } else {
            delete active.layout.paragraphOriginX;
        }

        if (this.host.previewSplit) {
            const exportedSplit = previewSplitToTabFormat(
                this.host.previewSplit.exportState()
            );
            if (exportedSplit) {
                active.layout.previewSplit = exportedSplit;
            } else {
                delete active.layout.previewSplit;
            }
        }

        if (options?.includeViewport !== false && this.host.viewportManager) {
            const vp = this.host.viewportManager;
            if (
                Number.isFinite(vp.scale) &&
                vp.scale > 0 &&
                Number.isFinite(vp.panX) &&
                Number.isFinite(vp.panY)
            ) {
                const viewport: SavedTabViewport = {
                    scale: roundTo(vp.scale, 6),
                    panX: roundTo(vp.panX, 2),
                    panY: roundTo(vp.panY, 2)
                };
                const frame = this.host.getCanvasContentFrame();
                if (frame.width > 0 && frame.height > 0) {
                    const center = computeFontCenterFromFrame(vp, frame);
                    if (
                        Number.isFinite(center.x) &&
                        Number.isFinite(center.y)
                    ) {
                        viewport.centerX = roundTo(center.x, 2);
                        viewport.centerY = roundTo(center.y, 2);
                    }
                }
                const pt = viewportScaleToPointSize(
                    vp.scale,
                    window.currentFontModel?.upm,
                    getScreenUnitScale()
                );
                if (Number.isFinite(pt) && pt > 0) {
                    viewport.pointSize = roundTo(pt, 2);
                }
                active.layout.viewport = viewport;
            }
        }

        return true;
    }

    /** Apply the active tab's text, layout, preview split, and viewport to the live canvas. */
    applyActiveTabToCanvas(options?: {
        restoreViewport?: boolean;
        restorePreviewSplit?: boolean;
        triggerCompile?: boolean;
    }): void {
        const textRun = this.host.textRunEditor;
        if (!textRun) return;
        const active = this.getActiveTab();

        this.suppressCapture = true;
        try {
            if (this.host.outlineEditor?.active) {
                if (typeof this.host.exitGlyphEditMode === 'function') {
                    this.host.exitGlyphEditMode();
                } else {
                    this.host.outlineEditor.exitEditMode?.();
                }
            }

            // 1. Apply preview split BEFORE restoring viewport so the primary
            //    canvas has its target frame height when centering pan!
            if (
                options?.restorePreviewSplit !== false &&
                this.host.previewSplit
            ) {
                this.host.previewSplit.applyState(
                    tabFormatToPreviewSplit(active.layout.previewSplit),
                    { persistLocalStorage: true, notify: false }
                );
            }

            // 2. Apply line height, alignment, and paragraph column.
            textRun.setLineHeightPercent(active.layout.lineHeightPercent, {
                skipShape: true
            });
            textRun.setTextAlign(active.layout.textAlign, { skipShape: true });
            textRun.setParagraphColumn(
                active.layout.paragraphWidth ?? null,
                active.layout.paragraphOriginX ?? 0,
                { skipShape: true, silent: true }
            );

            // 3. Apply text buffer and caret.
            textRun.clearSelection();
            if (options?.triggerCompile === false) {
                textRun.textBuffer = active.text;
                textRun.cursorPosition = Math.min(
                    active.cursorPosition ?? 0,
                    active.text.length
                );
                if (window.stateManager) {
                    window.stateManager.editor_text_buffer = active.text;
                    window.stateManager.editor_cursor_position =
                        textRun.cursorPosition;
                }
                textRun.shapeText(true);
            } else {
                textRun.setTextBuffer(active.text);
                textRun.cursorPosition = Math.min(
                    active.cursorPosition ?? 0,
                    active.text.length
                );
                textRun.updateCursorVisualPosition();
            }

            // 4. Restore saved zoom & pan viewport if present.
            if (options?.restoreViewport !== false && active.layout.viewport) {
                this.applyViewportSnapshot(active.layout.viewport);
            }

            textLayoutControls.render();
            textLayoutControls.syncPointSizeField();
            this.host.render();
        } finally {
            this.suppressCapture = false;
        }
    }

    /** Restore a saved tab's viewport (zoom & pan), centering on its saved font center when available. */
    applyViewportSnapshot(saved: SavedTabViewport): void {
        const vp = this.host.viewportManager;
        if (!vp) return;
        const scale =
            saved.pointSize !== undefined
                ? Math.max(
                      MIN_VIEWPORT_SCALE,
                      Math.min(
                          MAX_VIEWPORT_SCALE,
                          pointSizeToViewportScale(
                              saved.pointSize,
                              window.currentFontModel?.upm,
                              getScreenUnitScale()
                          )
                      )
                  )
                : Math.max(
                      MIN_VIEWPORT_SCALE,
                      Math.min(MAX_VIEWPORT_SCALE, saved.scale)
                  );
        vp.scale = scale;

        const frame = this.host.getCanvasContentFrame();
        if (
            saved.centerX !== undefined &&
            saved.centerY !== undefined &&
            frame.width > 0 &&
            frame.height > 0
        ) {
            const centered = computeCenteredPan(
                scale,
                frame.width,
                frame.height,
                saved.centerX,
                saved.centerY
            );
            vp.panX = frame.left + centered.panX;
            vp.panY = frame.top + centered.panY;
        } else {
            vp.panX = saved.panX;
            vp.panY = saved.panY;
        }

        if (typeof window !== 'undefined' && window.dispatchEvent) {
            window.dispatchEvent(new CustomEvent('glyphCanvasViewportChanged'));
        }
    }

    switchTab(tabId: string): boolean {
        if (tabId === this.doc.activeTabId) {
            return this.closeTemporaryTab();
        }
        const target = this.doc.tabs.find((t) => t.id === tabId);
        if (!target) {
            return false;
        }
        this.captureActiveTabFromCanvas({ includeViewport: true });
        this.temporaryTab = null;
        this.doc.activeTabId = target.id;
        this.applyActiveTabToCanvas({
            restoreViewport: Boolean(target.layout.viewport),
            restorePreviewSplit: true,
            triggerCompile: true
        });
        if (!target.layout.viewport) {
            void this.host.applyInitialViewportFit?.();
        }
        this.flushToFont({ markDirty: true });
        this.notifyChanged();
        this.host.canvas?.focus({ preventScroll: true });
        return true;
    }

    createTab(initialText: string = ''): SavedEditorTab {
        this.captureActiveTabFromCanvas({ includeViewport: true });
        const prev = this.getActiveTab();
        const newTab: SavedEditorTab = {
            id: nextTabId(this.doc.tabs),
            text: normalizeTextNewlines(initialText),
            layout: createDefaultLayout({
                lineHeightPercent: prev.layout.lineHeightPercent,
                textAlign: prev.layout.textAlign
            })
        };
        this.temporaryTab = null;
        this.doc.tabs.push(newTab);
        this.doc.activeTabId = newTab.id;
        this.applyActiveTabToCanvas({
            restoreViewport: false,
            restorePreviewSplit: true,
            triggerCompile: true
        });
        void this.host.applyInitialViewportFit?.();
        this.flushToFont({ markDirty: true });
        this.notifyChanged();
        this.host.canvas?.focus({ preventScroll: true });
        return newTab;
    }

    duplicateActiveTab(): SavedEditorTab {
        if (this.temporaryTab) {
            this.keepTemporaryTab();
            return this.getActiveTab();
        }
        this.captureActiveTabFromCanvas({ includeViewport: true });
        const activeIdx = this.getActiveTabIndex();
        const active = this.doc.tabs[activeIdx];
        const copy = cloneSavedTab(active, nextTabId(this.doc.tabs));
        this.doc.tabs.splice(activeIdx + 1, 0, copy);
        this.doc.activeTabId = copy.id;
        this.applyActiveTabToCanvas({
            restoreViewport: Boolean(copy.layout.viewport),
            restorePreviewSplit: true,
            triggerCompile: false
        });
        this.flushToFont({ markDirty: true });
        this.notifyChanged();
        this.host.canvas?.focus({ preventScroll: true });
        return copy;
    }

    closeTab(tabId: string, options?: { focusCanvas?: boolean }): boolean {
        if (this.temporaryTab) {
            if (tabId === this.temporaryTab.id) return this.closeTemporaryTab();
            if (tabId === this.doc.activeTabId) this.closeTemporaryTab();
        }
        if (this.doc.tabs.length <= 1) {
            return false;
        }
        const idx = this.doc.tabs.findIndex((t) => t.id === tabId);
        if (idx < 0) {
            return false;
        }
        const closingActive = tabId === this.doc.activeTabId;
        if (!closingActive) {
            this.captureActiveTabFromCanvas({ includeViewport: true });
        }
        this.doc.tabs.splice(idx, 1);
        if (closingActive) {
            const nextIdx = Math.min(idx, this.doc.tabs.length - 1);
            const nextTab = this.doc.tabs[nextIdx];
            this.doc.activeTabId = nextTab.id;
            this.applyActiveTabToCanvas({
                restoreViewport: Boolean(nextTab.layout.viewport),
                restorePreviewSplit: true,
                triggerCompile: true
            });
            if (!nextTab.layout.viewport) {
                void this.host.applyInitialViewportFit?.();
            }
        }
        this.flushToFont({ markDirty: true });
        this.notifyChanged();
        if (options?.focusCanvas !== false) {
            this.host.canvas?.focus({ preventScroll: true });
        }
        return true;
    }

    /**
     * Called when text, paragraph width, line height, alignment, or preview
     * split changes from user interaction.
     */
    onUserTabContentOrLayoutChanged(): void {
        if (this.suppressCapture) return;
        this.captureActiveTabFromCanvas({ includeViewport: false });
        this.notifyChanged();
        this.scheduleSyncToFont({ markDirty: true });
    }

    /**
     * Called when viewport pan/zoom changes. Syncs quietly without forcing an
     * unsaved-changes dot on a clean font; viewport is captured on flush or
     * tab transitions to avoid layout reflows on every pan/zoom frame (PM-108).
     */
    onUserViewportChanged(): void {
        if (this.suppressCapture) return;
        this.scheduleSyncToFont({ markDirty: false });
    }

    scheduleSyncToFont(options?: { markDirty?: boolean }): void {
        if (!this.hasLoadedFromFont) return;
        this.pendingMarkDirty =
            this.pendingMarkDirty || options?.markDirty === true;
        if (this.syncTimer !== null) {
            window.clearTimeout(this.syncTimer);
        }
        this.syncTimer = window.setTimeout(() => {
            this.syncTimer = null;
            const markDirty = this.pendingMarkDirty;
            this.pendingMarkDirty = false;
            this.flushToFont({ markDirty });
        }, FONT_SYNC_DEBOUNCE_MS);
    }

    cancelPendingSync(): void {
        if (this.syncTimer !== null) {
            window.clearTimeout(this.syncTimer);
            this.syncTimer = null;
        }
        this.pendingMarkDirty = false;
    }

    reset(): void {
        this.cancelPendingSync();
        this.hasLoadedFromFont = false;
        this.lastWrittenSignature = null;
    }

    /**
     * Persist the current tabs document (`com.counterpunch.tabs`) and lean
     * Glyphs `DisplayStrings` (`com.schriftgestalt.Glyphs.displayStrings`) into
     * the font's `format_specific`.
     */
    flushToFont(options?: { markDirty?: boolean; force?: boolean }): boolean {
        const markDirty = this.pendingMarkDirty || options?.markDirty === true;
        this.cancelPendingSync();
        if (!this.hasLoadedFromFont && !options?.force) {
            return false;
        }
        this.captureActiveTabFromCanvas({ includeViewport: true });
        let serialized = serializeCounterpunchTabsDocument(this.doc);
        let signature = this.computeSignature(serialized);
        if (!options?.force && signature === this.lastWrittenSignature) {
            return false;
        }

        // Linked windows inspect the main window's font and must not emit
        // unprompted font-core metadata writes during passive browsing.
        if (window.windowRole?.isLinkedWindow?.() && !options?.force) {
            return false;
        }
        if (window.cloudPlugin?.canMutateCurrentAsset?.() === false) {
            return false;
        }

        const engine = window.patchSyncEngine as
            | {
                  isReadOnly?: () => boolean;
                  isCloudBacked?: boolean;
                  syncEditorTabsFormatSpecific?: (
                      tabsDoc: CounterpunchTabsDocumentV1,
                      displayStrings: string[],
                      opts?: { markDirty?: boolean }
                  ) => boolean | void;
              }
            | undefined;
        if (engine?.isReadOnly?.()) {
            return false;
        }

        // CT-58: Skip passive viewport-only `font-core` writes on cloud-backed
        // fonts so pan/zoom doesn't churn `font-core` Y.Doc commits every 800ms.
        const isCloudBacked = Boolean(
            window.fontManager?.currentFont?.isCloudBacked?.() ||
            (
                window.cloudPlugin as
                    { getActiveAssetId?: () => string | null } | undefined
            )?.getActiveAssetId?.() ||
            engine?.isCloudBacked
        );
        if (isCloudBacked && !markDirty && !options?.force) {
            return false;
        }

        // CT-58: Keep serialized tab payloads well under MAX_YJS_PACKET_BYTES.
        if (signature.length > MAX_EDITOR_TABS_PAYLOAD_BYTES) {
            const perTabLimit = Math.max(
                1024,
                Math.floor(
                    (MAX_EDITOR_TABS_PAYLOAD_BYTES * 0.4) /
                        Math.max(1, serialized.tabs.length)
                )
            );
            serialized = {
                ...serialized,
                tabs: serialized.tabs.map((tab) =>
                    tab.text.length > perTabLimit
                        ? {
                              ...tab,
                              text: tab.text.slice(0, perTabLimit),
                              ...(tab.cursorPosition !== undefined
                                  ? {
                                        cursorPosition: Math.min(
                                            tab.cursorPosition,
                                            perTabLimit
                                        )
                                    }
                                  : {})
                          }
                        : tab
                )
            };
            signature = this.computeSignature(serialized);
            if (signature.length > MAX_EDITOR_TABS_PAYLOAD_BYTES) {
                console.warn(
                    `Skipping oversized editor tabs sync (${signature.length} bytes)`
                );
                return false;
            }
        }

        const displayStrings = toGlyphsDisplayStrings(serialized);

        if (typeof engine?.syncEditorTabsFormatSpecific === 'function') {
            try {
                const synced = engine.syncEditorTabsFormatSpecific(
                    serialized,
                    displayStrings,
                    { markDirty }
                );
                if (synced === false) {
                    this.scheduleSyncToFont({ markDirty });
                    return false;
                }
                this.lastWrittenSignature = signature;
                return true;
            } catch (error) {
                console.warn('Failed to sync editor tabs to Y.Doc:', error);
                return false;
            }
        }

        // Fallback when patchSyncEngine is unavailable (e.g. unit tests).
        if (window.fontManager?.setFormatSpecific) {
            window.fontManager.setFormatSpecific(
                COUNTERPUNCH_TABS_FORMAT_KEY,
                serialized
            );
            window.fontManager.setFormatSpecific(
                GLYPHS_DISPLAY_STRINGS_KEY,
                displayStrings
            );
            this.lastWrittenSignature = signature;
            return true;
        }

        return false;
    }

    private computeSignature(doc: CounterpunchTabsDocumentV1): string {
        try {
            return JSON.stringify(doc);
        } catch {
            return '';
        }
    }

    private notifyChanged(): void {
        if (typeof window !== 'undefined' && window.dispatchEvent) {
            window.dispatchEvent(new CustomEvent('editorTabsChanged'));
        }
    }
}
