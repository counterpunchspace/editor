// The text run editor is responsible for
// - holding the Unicode buffer state
// - shaping text and updating a glyph buffer
// - cluster mapping
// - cursor movement
// - selection handling

import { Logger } from '../logger';
import { trackOpenFont } from '../edit-target';
import { isSandboxWriteGuardActive } from '../rust-doc-store';
import { isViewFocused } from '../undo-redo-context';
import {
    emitCallbacks,
    registerCallback,
    type FeaturesManager
} from './features';
import type { AxesManager } from './variations';
import type { UserspaceLocation } from '../locations';
import APP_SETTINGS from '../settings';
import { recordLiveTextDiagnostic } from '../live-text-diagnostics';
import { isCcmpShellGlyph } from '../skills/ccmp-shells';
import {
    remapSelectionAcrossComposition,
    type CompositionShapedGlyph
} from './composition-selection';
import {
    parseClipboardPayloads,
    readClipboardPayloadsAsync
} from '../clipboard';
import { get_glyph_name, get_glyph_order } from '../opentype-table-reader';
import { type GlyphBounds } from '../glyph-path-geometry';
import { Drawing } from '../babelfont-model';
import {
    collectOperandKerningGroupMemberships,
    resolvePreferredKerningPairValue,
    type KerningContainer
} from '../kerning-utils';
import * as bidi from 'bidi-js/src/index.js';

import {
    markUserTextBufferWritten,
    userTextBufferHasBeenWritten
} from './text-buffer-session';
import {
    computeEmLineHeightUnit,
    computeUsedLineHeight,
    DEFAULT_LINE_HEIGHT_PERCENT,
    DEFAULT_TEXT_ALIGN,
    defaultPasteParagraphWidthForUpm,
    findLineIndexForFontY,
    getShapedGlyphPosition,
    isTextAlign,
    layoutParagraphsToVisualLines,
    lineBaselineY,
    lineOriginX,
    lineRangeAt,
    normalizeTextNewlines,
    parseLineHeightPercent,
    parseParagraphWidth,
    splitTextLines,
    visualLineRangeAt,
    type ParagraphLayoutInfo,
    type TextAlign,
    type VisualLineInfo
} from './text-run-layout';
import { textLayoutControls } from './text-layout-controls';
import { ensureRustKernelReady } from '../rust-kernel';

export { userTextBufferHasBeenWritten };

let console: Logger = new Logger('TextRun');

/** Longest a typed character's compile holds back reshaping the text. */
const TYPED_SHAPING_WAIT_MS = 1000;

export interface ShapedGlyph {
    dx: number;
    dy: number;
    ax: number;
    ay: number;
    cl: number; // Cluster
    g: number; // Glyph ID
    explicitGlyphName?: string;
    explicitTokenStart?: number;
    explicitTokenEnd?: number;
    paragraphIndex?: number;
    lineIndex?: number;
    lineOriginX?: number;
    baselineY?: number;
    xPosition?: number;
}

interface ExplicitGlyphToken {
    name: string;
    start: number;
    end: number;
}

interface ExplicitGlyphOutlineData {
    name: string;
    width?: number;
    shapes?: any[];
    bounds?: {
        xMin: number;
        yMin: number;
        xMax: number;
        yMax: number;
    };
}

export type SpaceKeyPreviewState =
    | { kind: 'idle' }
    | { kind: 'pending'; timer: number }
    | { kind: 'preview-active' }
    | { kind: 'typed-before-release' };

const MAX_EXPLICIT_GLYPH_OUTLINE_CACHE = 64;
const MAX_HB_GLYPH_OUTLINE_CACHE = 128;

export class TextRunEditor {
    featuresManager: FeaturesManager;
    axesManager: AxesManager;
    textBuffer: string;
    shapedGlyphs: ShapedGlyph[];
    hb: any;
    /** Settles once HarfBuzz has loaded (or failed to). */
    private harfBuzzReady: Promise<void> = Promise.resolve();
    hbFont: any;
    hbFace: any;
    hbBlob: any;
    shapingHbFont: any;
    shapingHbFace: any;
    shapingHbBlob: any;
    // Stage 2 output: glyph names in current visual order
    glyphNameBuffer: string[];
    /** Codepoints typed on the keyboard whose editing compile is pending. */
    typedCodepointsAwaitingCompile: Set<number> = new Set();
    pendingPanToCursorAfterCompile: boolean = false;
    pendingCenterCursorAfterCompile: boolean = false;
    pendingApplyDefaultPasteWidth: boolean = false;
    /** Shaping deferral gate while waiting for a typed character’s compile. */
    private _shapingDeferredSince: number | null = null;
    private _shapingDeferralTimer: number | null = null;
    intrinsicGlyphAdvances: Map<string, number>;
    // GID→name map for the editing font (rebuilt when editing font changes)
    editingFontNameToGid: Map<string, number>;
    explicitGlyphTokens: ExplicitGlyphToken[];
    explicitGlyphOutlineCache: Map<string, ExplicitGlyphOutlineData>;
    explicitGlyphOutlinePending: Set<string>;
    explicitGlyphOutlineGeneration: number;
    textBufferWriteGeneration: number;
    lastTextChangeWasKeystroke: boolean;
    displayTextBuffer: string;
    displayIndexToRawStart: number[];
    displayIndexToRawEnd: number[];
    bidi: typeof bidi;
    bidiRuns: any[];
    selectedGlyphIndex: number;
    compositionSelectionHold: {
        before: CompositionShapedGlyph[];
        selectedIndex: number;
        convertedNames: Set<string>;
    } | null;
    cursorPosition: number;
    cursorVisible: boolean;
    cursorBlinkInterval: any;
    cursorX: number;
    cursorY: number;
    clusterMap: any[];
    lineHeightPercent: number;
    textAlign: TextAlign;
    paragraphWidth: number | null;
    paragraphOriginX: number;
    visualLines: VisualLineInfo[];
    paragraphLayouts: ParagraphLayoutInfo[];
    columnWidth: number;
    layoutVersion: number;
    embeddingLevels: any;
    callbacks: Record<string, Function[]>;
    selectionStart: number | null;
    selectionEnd: number | null;
    fontBlob: Uint8Array | null;
    shapingFontBlob: Uint8Array | null;
    selectedStationId: string | null; // Currently selected station ID for text mode rendering
    private _spaceKeyPreview: SpaceKeyPreviewState = { kind: 'idle' };
    saveTextBufferToFontTimer: any; // Debounce timer for saveTextBufferToFont()
    cursorStyleBeforePreview: string | null; // Cursor style before entering preview mode
    private _hbGlyphOutlineCacheFont: any = null;
    private _hbGlyphOutlineCacheEpoch = -1;
    private _hbGlyphOutlineCache: Map<
        number,
        {
            pathData: string;
            path2D: Path2D | null;
            bounds: GlyphBounds | null;
        }
    > = new Map();

    getCachedHbGlyphOutline(glyphId: number): {
        pathData: string;
        path2D: Path2D | null;
        bounds: GlyphBounds | null;
    } | null {
        const hbFont = this.hbFont;
        if (!hbFont) return null;
        const epoch =
            typeof hbFont.variationEpoch === 'number'
                ? hbFont.variationEpoch
                : 0;
        if (
            this._hbGlyphOutlineCacheFont !== hbFont ||
            this._hbGlyphOutlineCacheEpoch !== epoch
        ) {
            this._hbGlyphOutlineCacheFont = hbFont;
            this._hbGlyphOutlineCacheEpoch = epoch;
            this._hbGlyphOutlineCache.clear();
        }
        const existing = this._hbGlyphOutlineCache.get(glyphId);
        if (existing !== undefined) return existing;
        const pathData: string = String(hbFont.glyphToPath(glyphId) || '');
        const trimmed = pathData.trim();
        const path2D =
            trimmed && typeof Path2D !== 'undefined'
                ? new Path2D(pathData)
                : null;
        const bounds = trimmed
            ? Drawing.calculateSvgPathBounds(pathData)
            : null;
        const entry = { pathData, path2D, bounds };
        this._hbGlyphOutlineCache.set(glyphId, entry);
        while (this._hbGlyphOutlineCache.size > MAX_HB_GLYPH_OUTLINE_CACHE) {
            const oldestKey = this._hbGlyphOutlineCache.keys().next().value;
            if (oldestKey === undefined) break;
            this._hbGlyphOutlineCache.delete(oldestKey);
        }
        return entry;
    }

    get spaceActivatedPreview(): boolean {
        return this._spaceKeyPreview.kind === 'preview-active';
    }

    constructor(featuresManager: FeaturesManager, axesManager: AxesManager) {
        this.callbacks = {};
        this.featuresManager = featuresManager;
        this.axesManager = axesManager;
        // Default text buffer - will be overridden by font's display_string if available
        this.textBuffer =
            localStorage.getItem('glyphCanvasTextBuffer') || 'Hamburgevons';
        this.shapedGlyphs = [];
        // HarfBuzz instance and objects
        this.hb = null;
        this.hbFont = null;
        this.hbFace = null;
        this.hbBlob = null;
        this.shapingHbFont = null;
        this.shapingHbFace = null;
        this.shapingHbBlob = null;
        this.fontBlob = null;
        this.shapingFontBlob = null;

        // Stage 2 output
        this.glyphNameBuffer = [];
        this.intrinsicGlyphAdvances = new Map();
        this.editingFontNameToGid = new Map();
        this.explicitGlyphTokens = [];
        this.explicitGlyphOutlineCache = new Map();
        this.explicitGlyphOutlinePending = new Set();
        this.explicitGlyphOutlineGeneration = 0;
        this.textBufferWriteGeneration = 0;
        this.lastTextChangeWasKeystroke = false;
        this.displayTextBuffer = this.textBuffer;
        this.displayIndexToRawStart = [];
        this.displayIndexToRawEnd = [];
        this.layoutVersion = 0;

        // Bidirectional text support
        this.bidi = bidi;
        this.bidiRuns = []; // Store bidirectional runs for rendering

        // Selected glyph (glyph after cursor in logical order)
        this.selectedGlyphIndex = -1;
        this.compositionSelectionHold = null;

        // Cursor state
        this.cursorPosition = 0; // Logical position in textBuffer (0 = before first char)
        this.cursorVisible = true;
        this.cursorBlinkInterval = null;
        this.cursorX = 0; // Visual X position for rendering
        this.cursorY = 0;
        this.lineHeightPercent = DEFAULT_LINE_HEIGHT_PERCENT;
        this.textAlign = DEFAULT_TEXT_ALIGN;
        this.paragraphWidth = null;
        this.paragraphOriginX = 0;
        this.visualLines = [];
        this.paragraphLayouts = [];
        this.columnWidth = 0;
        this.clusterMap = []; // Maps logical char positions to visual glyph info
        this.embeddingLevels = null; // BiDi embedding levels for cursor logic

        // Selection state
        this.selectionStart = null; // Start of selection (null = no selection)
        this.selectionEnd = null; // End of selection

        // Station selection for text mode
        this.saveTextBufferToFontTimer = null;
        this.cursorStyleBeforePreview = null;

        this.selectedStationId = null; // No station selected by default
        this.applyLayoutSettingsFromState();
    }

    on(event: string, callback: Function) {
        registerCallback(this.callbacks, event, callback);
    }

    call(event: string, ...args: any[]) {
        emitCallbacks(this.callbacks, event, args);
    }

    init() {
        // Load HarfBuzz
        this.harfBuzzReady = this.loadHarfBuzz();
    }

    async loadHarfBuzz() {
        try {
            // Primary path: pure-Rust harfrust + skrifa in the shared WASM kernel.
            console.log('Initializing pure-Rust harfrust shaper...');
            try {
                const kernel = await ensureRustKernelReady();
                this.hb = kernel.createHarfrustHbCompat();
                console.log(
                    'harfrust initialized successfully (sharedMemory=' +
                        kernel.isSharedMemory +
                        ')'
                );
            } catch (rustErr) {
                if (typeof window.createHarfBuzz === 'function') {
                    const hbModule = await window.createHarfBuzz();
                    this.hb = window.hbjs(hbModule);
                } else {
                    throw rustErr;
                }
            }

            // Fonts that arrived while shaping was loading kept only their
            // bytes; build their shaper objects now, then shape.
            if (this.shapingFontBlob && !this.shapingHbFont) {
                this.setShapingFontBlob(this.shapingFontBlob);
            }
            if (this.fontBlob) {
                if (!this.hbFont) {
                    this.swapFontBlob(this.fontBlob);
                }
                this.shapeText();
            }
        } catch (error) {
            console.error('Error loading harfrust shaper:', error);
            console.log(
                '[TextRun]',
                'Text shaping will not be available. Glyphs will be displayed as placeholder boxes.'
            );
        }
    }

    private hasValidSelectedGlyph(): boolean {
        return (
            this.selectedGlyphIndex >= 0 &&
            this.selectedGlyphIndex < this.shapedGlyphs.length
        );
    }

    async _navigateGlyphLogical(direction: number) {
        if (!this.hasValidSelectedGlyph()) {
            return;
        }

        const currentGlyph = this.shapedGlyphs[this.selectedGlyphIndex];
        const currentClusterPos = currentGlyph.cl || 0;
        const isCurrentRTL = this.isPositionRTL(currentClusterPos);

        const step = direction * (isCurrentRTL ? -1 : 1);
        for (
            let i = this.selectedGlyphIndex + step;
            i >= 0 && i < this.shapedGlyphs.length;
            i += step
        ) {
            const glyph = this.shapedGlyphs[i];
            if ((glyph.cl || 0) === currentClusterPos) {
                await this.selectGlyphByIndex(i, true);
                return;
            }
        }

        let nextPosition = currentClusterPos + direction;
        while (nextPosition >= 0 && nextPosition <= this.textBuffer.length) {
            const isNextRTL = this.isPositionRTL(nextPosition);
            // In RTL text, when moving forward (direction=1), we want the last glyph in the cluster (base glyph)
            // When moving backward (direction=-1), we want the first glyph (which may be a mark)
            // In LTR text, we always want the first glyph
            const glyphIndex =
                isNextRTL && direction > 0
                    ? this.findLastGlyphAtClusterPosition(nextPosition)
                    : this.findFirstGlyphAtClusterPosition(nextPosition);
            if (glyphIndex >= 0) {
                await this.selectGlyphByIndex(glyphIndex, true);
                return;
            }
            nextPosition += direction;
        }
    }

    async navigateToNextGlyphLogical() {
        await this._navigateGlyphLogical(1);
    }

    async navigateToPreviousGlyphLogical() {
        await this._navigateGlyphLogical(-1);
    }

    _findGlyphAtClusterPosition(
        clusterPos: number,
        searchFromEnd = false
    ): number {
        if (!this.shapedGlyphs || this.shapedGlyphs.length === 0) {
            return -1;
        }

        const start = searchFromEnd ? this.shapedGlyphs.length - 1 : 0;
        const end = searchFromEnd ? -1 : this.shapedGlyphs.length;
        const step = searchFromEnd ? -1 : 1;

        for (let i = start; i !== end; i += step) {
            const glyph = this.shapedGlyphs[i];
            if ((glyph.cl || 0) === clusterPos) {
                return i;
            }
        }

        return -1;
    }

    findFirstGlyphAtClusterPosition(clusterPos: number): number {
        return this._findGlyphAtClusterPosition(clusterPos, false);
    }

    findLastGlyphAtClusterPosition(clusterPos: number): number {
        return this._findGlyphAtClusterPosition(clusterPos, true);
    }

    private getClusterRangeForGlyphIndex(
        glyphIndex: number
    ): { start: number; end: number } | null {
        for (const cluster of this.clusterMap) {
            const clusterEndIndex = cluster.glyphIndex + cluster.glyphCount;
            if (
                glyphIndex >= cluster.glyphIndex &&
                glyphIndex < clusterEndIndex
            ) {
                return {
                    start: cluster.start,
                    end: cluster.end
                };
            }
        }

        const glyph = this.shapedGlyphs[glyphIndex];
        if (!glyph) {
            return null;
        }

        const start = glyph.explicitTokenStart ?? glyph.cl ?? 0;
        const end = glyph.explicitTokenEnd ?? start + 1;
        return { start, end };
    }

    private syncTextBufferToStateManager() {
        if (!window.stateManager) {
            return;
        }

        window.stateManager.editor_text_buffer = this.textBuffer;
    }

    applyLayoutSettingsFromState(): void {
        const lineHeight = parseLineHeightPercent(
            window.stateManager?.editor_line_height
        );
        this.lineHeightPercent =
            lineHeight === null ? DEFAULT_LINE_HEIGHT_PERCENT : lineHeight;
        const align = window.stateManager?.editor_text_align;
        this.textAlign = isTextAlign(align) ? align : DEFAULT_TEXT_ALIGN;
    }

    setLineHeightPercent(percent: number, options?: { skipShape?: boolean }) {
        const numeric = parseLineHeightPercent(percent);
        this.lineHeightPercent =
            numeric === null ? DEFAULT_LINE_HEIGHT_PERCENT : numeric;
        if (window.stateManager) {
            window.stateManager.editor_line_height = this.lineHeightPercent;
        }
        if (!options?.skipShape) {
            this.relayoutLines();
        }
        this.call('layoutchanged');
        textLayoutControls.render();
    }

    setTextAlign(align: TextAlign, options?: { skipShape?: boolean }) {
        this.textAlign = isTextAlign(align) ? align : DEFAULT_TEXT_ALIGN;
        if (window.stateManager) {
            window.stateManager.editor_text_align = this.textAlign;
        }
        if (!options?.skipShape) {
            this.relayoutLines();
        }
        this.call('layoutchanged');
        textLayoutControls.render();
    }

    setParagraphWidth(
        width: number | null,
        options?: {
            originX?: number;
            skipShape?: boolean;
            silent?: boolean;
        }
    ): void {
        this.pendingApplyDefaultPasteWidth = false;
        this.paragraphWidth = parseParagraphWidth(width);
        if (
            typeof options?.originX === 'number' &&
            Number.isFinite(options.originX)
        ) {
            this.paragraphOriginX = options.originX;
        }
        if (!options?.skipShape) {
            this.relayoutLines();
        }
        if (!options?.silent) {
            this.call('layoutchanged');
        }
    }

    setParagraphColumn(
        width: number | null,
        originX: number,
        options?: { skipShape?: boolean; silent?: boolean }
    ): void {
        this.setParagraphWidth(width, {
            originX,
            skipShape: options?.skipShape,
            silent: options?.silent
        });
    }

    getEffectiveParagraphColumn(): {
        left: number;
        width: number;
        right: number;
        isExplicit: boolean;
    } {
        const left = Number.isFinite(this.paragraphOriginX)
            ? this.paragraphOriginX
            : 0;
        const width =
            this.paragraphWidth !== null
                ? this.paragraphWidth
                : this.columnWidth;
        return {
            left,
            width,
            right: left + width,
            isExplicit: this.paragraphWidth !== null
        };
    }

    getUsedLineHeight(): number {
        return computeUsedLineHeight(
            computeEmLineHeightUnit(window.currentFontModel?.upm),
            this.lineHeightPercent
        );
    }

    getLineCount(): number {
        if (this.visualLines.length > 0) {
            return this.visualLines.length;
        }
        return splitTextLines(this.textBuffer || '').length;
    }

    getLineRangeAt(position: number) {
        if (this.visualLines.length > 0) {
            return visualLineRangeAt(
                this.visualLines,
                position,
                (this.textBuffer || '').length
            );
        }
        return lineRangeAt(this.textBuffer || '', position);
    }

    getActiveBaselineY(): number {
        const selectedIndex = this.selectedGlyphIndex;
        if (selectedIndex >= 0 && selectedIndex < this.shapedGlyphs.length) {
            return this.shapedGlyphs[selectedIndex].baselineY ?? 0;
        }
        return lineBaselineY(
            this.getLineRangeAt(this.cursorPosition).lineIndex,
            this.getUsedLineHeight()
        );
    }

    relayoutLines() {
        this.applyMultilineLayout();
        this.buildClusterMap();
        this.updateCursorVisualPosition();
        this.call('render');
        this.call('cursormoved');
    }

    setTextBuffer(text: string) {
        this.compositionSelectionHold = null;
        this.stopWaitingForTypedCharacterCompile();
        this.pendingCenterCursorAfterCompile = false;
        this.pendingApplyDefaultPasteWidth = false;
        this.lastTextChangeWasKeystroke = false;
        this.textBuffer = normalizeTextNewlines(text || '');
        this.textBufferWriteGeneration += 1;
        markUserTextBufferWritten();
        this.syncTextBufferToStateManager();

        this.persistTextBufferToLocalStorage();

        // Save to font object via Python
        this.saveTextBufferToFont();

        // Shape text first to populate glyphNameBuffer BEFORE triggering recompilation
        // This ensures the debounced recompile has the correct subset glyph list
        this.shapeText();

        // Trigger font recompilation (debounced) - now glyphNameBuffer is populated
        this.call('textchanged', { programmatic: true });
    }

    /**
     * Remember the active glyph so the next reshape can keep it selected
     * after a composition conversion changes cluster lengths.
     */
    holdSelectionForComposition(convertedNames: readonly string[]): void {
        const index = this.selectedGlyphIndex;
        if (
            index < 0 ||
            index >= this.shapedGlyphs.length ||
            !window.glyphCanvas?.outlineEditor?.active
        ) {
            this.compositionSelectionHold = null;
            return;
        }
        this.compositionSelectionHold = {
            before: this.shapedGlyphs.map((glyph) => ({
                cluster: glyph.cl || 0,
                sourceName: this.sourceNameForShapedGlyph(glyph)
            })),
            selectedIndex: index,
            convertedNames: new Set(convertedNames)
        };
    }

    private sourceNameForShapedGlyph(glyph: ShapedGlyph): string | null {
        if (glyph.explicitGlyphName) {
            return glyph.explicitGlyphName;
        }
        const cluster = glyph.cl || 0;
        const codepoint = this.textBuffer?.codePointAt(cluster);
        if (codepoint === undefined) {
            return null;
        }
        return (
            window.currentFontModel?.findGlyphByCodepoint(codepoint)?.name ??
            window.fontManager?.findCatalogGlyphByCodepoint?.(codepoint)
                ?.name ??
            null
        );
    }

    /**
     * The font's glyph for a character the compiled editing font shaped as
     * .notdef: a glyph set not to export is left out of the compiled font,
     * yet it is still the glyph that character stands for here. Naming it
     * keeps the editor (and its live glyph room) on that glyph instead of
     * switching to .notdef. Null when the font has no glyph for the
     * character, or when the cluster holds more than this one glyph.
     */
    private sourceNameForNotdefGlyph(glyph: ShapedGlyph): string | null {
        const cluster = glyph.cl || 0;
        const clusterSize = this.shapedGlyphs.filter(
            (other) => (other.cl || 0) === cluster
        ).length;
        if (clusterSize !== 1) {
            return null;
        }
        const name = this.sourceNameForShapedGlyph(glyph);
        return name && name !== '.notdef' ? name : null;
    }

    private applyCompositionSelectionHold(): void {
        const hold = this.compositionSelectionHold;
        if (!hold || this.shapedGlyphs.length === 0) {
            return;
        }
        if (this.selectedGlyphIndex !== hold.selectedIndex) {
            this.compositionSelectionHold = null;
            return;
        }
        const result = remapSelectionAcrossComposition({
            before: hold.before,
            afterClusters: this.shapedGlyphs.map((glyph) => glyph.cl || 0),
            selectedIndex: hold.selectedIndex,
            convertedNames: hold.convertedNames
        });
        if (!result.applies) {
            this.compositionSelectionHold = null;
            return;
        }
        if (!result.changed) {
            return;
        }
        this.compositionSelectionHold = null;
        this.selectedGlyphIndex = result.index;
        const glyph = this.shapedGlyphs[result.index];
        if (glyph) {
            this.cursorPosition = glyph.cl || 0;
            this.updateCursorVisualPosition();
        }
        if (window.glyphCanvas?.outlineEditor?.active && window.stateManager) {
            window.stateManager.editor_cursor_position = result.index;
        }
    }

    async selectGlyphByIndex(glyphIndex: number, fromKeyboard = false) {
        // Select a glyph by its index in the shaped glyphs array
        const outlineEditor = window.glyphCanvas?.outlineEditor;
        if (outlineEditor) {
            if (
                outlineEditor.isDragCommitInFlight ||
                outlineEditor.draggingSomething ||
                (outlineEditor as any)._hasOpenDragTransaction
            ) {
                await outlineEditor.prepareForHistoryUndoRedo?.();
            }
            if (
                outlineEditor.active &&
                outlineEditor.hasPendingKeyboardPreviewCommit?.()
            ) {
                await outlineEditor.flushPendingKeyboardPreviewCommit?.();
            }
        }

        this.call('exitcomponentediting'); // Ensure any component editing is exited

        // Clear text selection when entering edit mode
        // Selection state is preserved but hidden until we exit edit mode
        this.clearSelection();

        // Store the previous index to pass to the event handler
        const previousIndex = this.selectedGlyphIndex;

        if (glyphIndex >= 0 && glyphIndex < this.shapedGlyphs.length) {
            const glyph = this.shapedGlyphs[glyphIndex];
            if (
                glyph?.explicitGlyphName &&
                isCcmpShellGlyph(glyph.explicitGlyphName)
            ) {
                const canvas = window.glyphCanvas;
                if (canvas?.outlineEditor?.active) {
                    canvas.exitGlyphEditMode();
                }
                this.cursorPosition =
                    glyph.explicitTokenStart ?? glyph.cl ?? this.cursorPosition;
                this.updateCursorVisualPosition();
                this.call('render');
                return;
            }

            // Update selected glyph index
            this.selectedGlyphIndex = glyphIndex;

            // Dispatch event for URL sync (in editing mode, cursor = glyph index)
            window.dispatchEvent(
                new CustomEvent('editorModeChanged', {
                    detail: { mode: 'edit' }
                })
            );
            this.selectedGlyphIndex = glyphIndex;

            // Set logical cursor position to the start of this glyph's cluster
            const clusterPos = glyph.cl || 0;
            this.cursorPosition = clusterPos;
            this.updateCursorVisualPosition();

            console.log(
                '[TextRun]',
                `Entered glyph edit mode - selected glyph at index ${this.selectedGlyphIndex}, cluster position ${clusterPos}`
            );
        } else {
            console.log(`Deselected glyph`);
        }
        this.call(
            'glyphselected',
            this.selectedGlyphIndex,
            previousIndex,
            fromKeyboard
        );
    }

    getGlyphIndexAtCursorPosition() {
        if (!this.shapedGlyphs || this.shapedGlyphs.length === 0) {
            return;
        }

        // Find the glyph at the cursor position
        const targetPosition = this.cursorPosition;
        const isRTL = this.isPositionRTL(targetPosition);

        console.log(
            '[TextRun]',
            `Looking for glyph at cursor position ${targetPosition}, isRTL: ${isRTL}`
        );

        // First, try to find a cluster that starts at this position
        let glyphIndex = -1;
        if (isRTL) {
            glyphIndex = this.findLastGlyphAtClusterPosition(targetPosition);
        } else {
            glyphIndex = this.findFirstGlyphAtClusterPosition(targetPosition);
        }

        // If no cluster starts at this position, find the glyph by logical position within its cluster
        if (glyphIndex < 0) {
            for (let i = 0; i < this.shapedGlyphs.length; i++) {
                const glyphInfo = this.isGlyphFromTypedCharacter(i);
                if (
                    glyphInfo.isTyped &&
                    glyphInfo.logicalPosition === targetPosition
                ) {
                    glyphIndex = i;
                    console.log(
                        '[TextRun]',
                        `Found glyph ${i} at logical position ${targetPosition} within its cluster`
                    );
                    break;
                }
            }
        }
        return glyphIndex;
    }

    getGlyphIndexAtClick(glyphX: number, glyphY?: number) {
        if (!this.clusterMap || this.clusterMap.length === 0) {
            return 0;
        }

        const usedLineHeight = this.getUsedLineHeight();
        const lineIndex =
            typeof glyphY === 'number' && Number.isFinite(glyphY)
                ? findLineIndexForFontY(
                      glyphY,
                      this.getLineCount(),
                      usedLineHeight
                  )
                : findLineIndexForFontY(
                      this.cursorY,
                      this.getLineCount(),
                      usedLineHeight
                  );
        const lineClusters = this.clusterMap.filter(
            (cluster) => (cluster.lineIndex ?? 0) === lineIndex
        );
        const clusters =
            lineClusters.length > 0 ? lineClusters : this.clusterMap;

        // Find closest cursor position accounting for RTL. Clicks far left/right
        // of the run snap to the nearest end — same as a normal text editor.
        let closestPos = 0;
        let closestDist = Infinity;

        // Check each cluster
        for (const cluster of clusters) {
            const startX = cluster.isRTL
                ? cluster.x + cluster.width
                : cluster.x;
            const endX = cluster.isRTL ? cluster.x : cluster.x + cluster.width;
            const dir = cluster.isRTL ? -1 : 1;

            const distStart = Math.abs(glyphX - startX);
            if (distStart < closestDist) {
                closestDist = distStart;
                closestPos = cluster.start;
            }

            const distEnd = Math.abs(glyphX - endX);
            if (distEnd < closestDist) {
                closestDist = distEnd;
                closestPos = cluster.end;
            }

            // Intermediate positions if multi-character cluster
            if (!cluster.isAtomicCluster && cluster.end - cluster.start > 1) {
                for (let i = cluster.start + 1; i < cluster.end; i++) {
                    const progress =
                        (i - cluster.start) / (cluster.end - cluster.start);
                    const intermediateX =
                        startX + dir * cluster.width * progress;
                    const distIntermediate = Math.abs(glyphX - intermediateX);
                    if (distIntermediate < closestDist) {
                        closestDist = distIntermediate;
                        closestPos = i;
                    }
                }
            }
        }

        // Ensure we don't return a position beyond the text length
        if (closestPos > this.textBuffer.length) {
            closestPos = this.textBuffer.length;
        }

        return closestPos;
    }

    private applyCursorMove(position: number, withSelection: boolean) {
        if (withSelection) {
            this.extendSelectionTo(position);
        } else {
            this.clearSelection();
            this.cursorPosition = position;
            this.updateCursorVisualPosition();
            this.call('cursormoved');
        }
    }

    moveCursorToBufferEdge(position: number, withSelection: boolean) {
        this.applyCursorMove(position, withSelection);
    }

    moveCursorToLineEdge(edge: 'start' | 'end', withSelection: boolean) {
        const line = this.getLineRangeAt(this.cursorPosition);
        let target = edge === 'start' ? line.start : line.end;
        if (
            edge === 'end' &&
            'isWrappedEnd' in line &&
            line.isWrappedEnd &&
            target > line.start
        ) {
            // Stay visually on the wrapped line rather than jumping to the
            // start of the following visual line.
            target = target - 1;
        }
        this.applyCursorMove(target, withSelection);
    }

    moveCursorVertically(direction: -1 | 1, withSelection: boolean) {
        const lineCount = this.getLineCount();
        const currentLine = this.getLineRangeAt(this.cursorPosition);
        const nextIndex = currentLine.lineIndex + direction;
        if (nextIndex < 0 || nextIndex >= lineCount) {
            return;
        }
        const target = this.getGlyphIndexAtClick(
            this.cursorX,
            lineBaselineY(nextIndex, this.getUsedLineHeight())
        );
        this.applyCursorMove(target, withSelection);
    }

    private moveCursorLogical(direction: 'backward' | 'forward') {
        const backward = direction === 'backward';
        const token = backward
            ? this.findExplicitGlyphTokenForBackspace(this.cursorPosition)
            : this.findExplicitGlyphTokenForDelete(this.cursorPosition);
        if (token) {
            this.cursorPosition = backward ? token.start : token.end;
            console.log(
                '[TextRun]',
                `Moved to ${backward ? 'start' : 'end'} of explicit glyph token:`,
                token
            );
            this.updateCursorVisualPosition();
            return;
        }

        const escapedSlash = backward
            ? this.findEscapedSlashForBackspace(this.cursorPosition)
            : this.findEscapedSlashForDelete(this.cursorPosition);
        if (escapedSlash) {
            this.cursorPosition = backward
                ? escapedSlash.start
                : escapedSlash.end;
            this.updateCursorVisualPosition();
            return;
        }

        if (
            backward
                ? this.cursorPosition > 0
                : this.cursorPosition < this.textBuffer.length
        ) {
            this.cursorPosition += backward ? -1 : 1;
            console.log(
                '[TextRun]',
                'Moved to logical position:',
                this.cursorPosition
            );
            this.updateCursorVisualPosition();
        }
    }

    moveCursorLogicalBackward() {
        this.moveCursorLogical('backward');
    }

    moveCursorLogicalForward() {
        this.moveCursorLogical('forward');
    }

    isPositionRTL(pos: number) {
        // Check if a logical position is in an RTL context
        if (!this.embeddingLevels || !this.embeddingLevels.levels) {
            return false;
        }

        if (pos < 0 || pos >= this.embeddingLevels.levels.length) {
            return false;
        }

        // Odd levels are RTL
        return this.embeddingLevels.levels[pos] % 2 === 1;
    }

    isGlyphFromTypedCharacter(glyphIndex: number) {
        // Determine if a glyph corresponds to a typed character or is a result of shaping
        // Returns: { isTyped: boolean, logicalPosition: number }

        if (glyphIndex < 0 || glyphIndex >= this.shapedGlyphs.length) {
            return { isTyped: false, logicalPosition: -1 };
        }

        const glyph = this.shapedGlyphs[glyphIndex];
        const clusterValue = glyph.cl || 0;

        // Check if there's a character at this cluster position in the original text buffer
        // If clusterValue points to a valid position in textBuffer, it's typed
        // If clusterValue points beyond or the glyph is additional (like a ligature component),
        // it's shaped

        // Single pass: count glyphs in this cluster, find the glyph’s position
        // within the cluster, and find the next cluster boundary.
        let nextClusterValue = this.textBuffer.length;
        let glyphCount = 0;
        let positionInCluster = -1;
        for (let i = 0; i < this.shapedGlyphs.length; i++) {
            const cl = this.shapedGlyphs[i].cl || 0;
            if (cl === clusterValue) {
                if (i === glyphIndex) {
                    positionInCluster = glyphCount;
                }
                glyphCount++;
            } else if (cl > clusterValue && cl < nextClusterValue) {
                nextClusterValue = cl;
            }
        }

        const characterCount = nextClusterValue - clusterValue;

        console.log(
            '[TextRun]',
            `Glyph ${glyphIndex}: cluster=${clusterValue}, pos in cluster=${positionInCluster}, chars=${characterCount}, glyphs=${glyphCount}`
        );

        // If this glyph's position in the cluster is less than the character count,
        // it corresponds to a typed character
        const isTyped = positionInCluster < characterCount;

        // The logical position depends on direction
        // For RTL, the visual buffer order is reversed from logical order
        let logicalPosition;
        if (isTyped) {
            const isRTL = this.isPositionRTL(clusterValue);
            if (isRTL) {
                // RTL: reverse the position within the cluster
                // Visual position 0 -> logical position (clusterValue + characterCount - 1)
                // Visual position 1 -> logical position (clusterValue + characterCount - 2)
                logicalPosition =
                    clusterValue + (characterCount - 1 - positionInCluster);
                console.log(
                    '[TextRun]',
                    `  RTL: visual pos ${positionInCluster} -> logical pos ${logicalPosition} (cluster ${clusterValue}, ${characterCount} chars)`
                );
            } else {
                // LTR: position is straightforward
                logicalPosition = clusterValue + positionInCluster;
                console.log(
                    '[TextRun]',
                    `  LTR: visual pos ${positionInCluster} -> logical pos ${logicalPosition}`
                );
            }
        } else {
            logicalPosition = clusterValue;
        }

        return { isTyped, logicalPosition };
    }

    getRunAtPosition(pos: number) {
        // Find which BiDi run contains this logical position
        if (!this.bidiRuns || this.bidiRuns.length === 0) {
            return null;
        }

        for (const run of this.bidiRuns) {
            if (pos >= run.start && pos < run.end) {
                console.log(
                    '[TextRun]',
                    `Position ${pos} is in ${run.direction} run [${run.start}-${run.end}]: "${run.text}"`
                );
                return run;
            }
        }

        // If at the very end, return the last run
        if (pos === this.textBuffer.length && this.bidiRuns.length > 0) {
            const lastRun = this.bidiRuns[this.bidiRuns.length - 1];
            console.log(
                '[TextRun]',
                `Position ${pos} is at end of ${lastRun.direction} run [${lastRun.start}-${lastRun.end}]: "${lastRun.text}"`
            );
            return lastRun;
        }

        console.log(`Position ${pos} is not in any run`);
        return null;
    }

    logCursorState() {
        console.log('=== Cursor State ===');
        console.log('Logical position:', this.cursorPosition);
        console.log('Visual X:', this.cursorX);
        console.log('Text buffer:', this.textBuffer);
        const run = this.getRunAtPosition(this.cursorPosition);
        if (run) {
            console.log(
                '[TextRun]',
                'Current run:',
                run.direction,
                `[${run.start}-${run.end}]`,
                `"${run.text}"`
            );
        }
        console.log('==================');
    }

    moveCursorLeft() {
        console.log('=== Move Cursor Left ===');
        this.logCursorState();

        // Left arrow = backward in logical order (decrease position)
        this.moveCursorLogicalBackward();
        this.call('cursormoved');
        this.call('render');
    }

    moveCursorRight() {
        console.log('=== Move Cursor Right ===');
        this.logCursorState();

        // Right arrow = forward in logical order (increase position)
        this.moveCursorLogicalForward();
        this.call('cursormoved');
        this.call('render');
    }

    // ==================== Selection Methods ====================

    clearSelection() {
        this.selectionStart = null;
        this.selectionEnd = null;
    }

    hasSelection() {
        return (
            this.selectionStart !== null &&
            this.selectionEnd !== null &&
            this.selectionStart !== this.selectionEnd
        );
    }

    getSelectionRange() {
        if (!this.hasSelection()) {
            return { start: this.cursorPosition, end: this.cursorPosition };
        }
        return {
            start: Math.min(this.selectionStart!, this.selectionEnd!),
            end: Math.max(this.selectionStart!, this.selectionEnd!)
        };
    }

    selectAll() {
        this.selectionStart = 0;
        this.selectionEnd = this.textBuffer.length;
        this.cursorPosition = this.textBuffer.length;
        console.log(
            '[TextRun]',
            'Selected all:',
            `"${this.textBuffer.slice(0, this.textBuffer.length)}"`,
            `[${this.selectionStart}-${this.selectionEnd}]`
        );
        this.updateCursorVisualPosition();
        this.call('cursormoved');
    }

    private setCollapsedCursor(clamped: number): void {
        this.selectionEnd = clamped;
        this.cursorPosition = clamped;
        this.updateCursorVisualPosition();
        this.call('cursormoved');
    }

    /**
     * Begin a mouse-driven text selection at `position`.
     * When `extendExisting` is true (Shift-click), keep the current selection
     * anchor (or the caret if there is none) and move only the active end.
     */
    beginMouseSelection(position: number, extendExisting = false) {
        const clamped = Math.max(0, Math.min(position, this.textBuffer.length));
        if (extendExisting) {
            if (this.selectionStart === null) {
                this.selectionStart = this.cursorPosition;
            }
        } else {
            this.selectionStart = clamped;
        }
        this.setCollapsedCursor(clamped);
    }

    /** Extend the active end of a mouse-driven selection to `position`. */
    extendMouseSelection(position: number) {
        const clamped = Math.max(0, Math.min(position, this.textBuffer.length));
        if (this.selectionStart === null) {
            this.selectionStart = this.cursorPosition;
        }
        if (this.selectionEnd === clamped && this.cursorPosition === clamped) {
            return;
        }
        this.setCollapsedCursor(clamped);
    }

    /**
     * Finish a mouse-driven selection. Collapsed ranges become a caret only
     * (no highlight), matching standard text editors.
     */
    finishMouseSelection() {
        if (!this.hasSelection()) {
            this.clearSelection();
        }
        this.updateCursorVisualPosition();
        this.call('cursormoved');
    }

    private moveCursorWithSelection(direction: 'backward' | 'forward') {
        if (!this.hasSelection()) {
            this.selectionStart = this.cursorPosition;
        }
        if (direction === 'backward') {
            this.moveCursorLogicalBackward();
        } else {
            this.moveCursorLogicalForward();
        }
        this.selectionEnd = this.cursorPosition;
        if (this.hasSelection()) {
            const range = this.getSelectionRange();
            console.log(
                '[TextRun]',
                'Selection:',
                `"${this.textBuffer.slice(range.start, range.end)}"`,
                `[${range.start}-${range.end}]`
            );
        }
        this.call('cursormoved');
        this.call('render');
    }

    moveCursorLeftWithSelection() {
        this.moveCursorWithSelection('backward');
    }

    moveCursorRightWithSelection() {
        this.moveCursorWithSelection('forward');
    }

    extendSelectionTo(position: number) {
        const clamped = Math.max(0, Math.min(position, this.textBuffer.length));
        if (!this.hasSelection() && this.selectionStart === null) {
            this.selectionStart = this.cursorPosition;
        }
        this.setCollapsedCursor(clamped);
        this.call('render');
    }

    // ==================== Clipboard Methods ====================

    async copySelection() {
        if (!this.hasSelection()) {
            return;
        }

        const range = this.getSelectionRange();
        const selectedText = this.textBuffer.slice(range.start, range.end);

        try {
            await navigator.clipboard.writeText(selectedText);
            console.log(
                '[TextRun]',
                'Copied to clipboard:',
                `"${selectedText}"`
            );
            window.glyphCanvas?.rememberClipboardPasteKind?.('text');
        } catch (err) {
            console.error('Failed to copy to clipboard:', err);
        }
    }

    private deleteSelectedTextRange(logLabel?: string): boolean {
        if (!this.hasSelection()) {
            return false;
        }
        const range = this.getSelectionRange();
        if (logLabel) {
            console.log(
                logLabel,
                `"${this.textBuffer.slice(range.start, range.end)}"`,
                `[${range.start}-${range.end}]`
            );
        }
        this.textBuffer =
            this.textBuffer.slice(0, range.start) +
            this.textBuffer.slice(range.end);
        this.cursorPosition = range.start;
        this.clearSelection();
        return true;
    }

    async cutSelection() {
        if (!this.hasSelection()) {
            return;
        }

        const { textBuffer, selectionStart, selectionEnd } = this;
        // Copy first
        await this.copySelection();
        // Only delete what was copied.
        if (
            this.textBuffer !== textBuffer ||
            this.selectionStart !== selectionStart ||
            this.selectionEnd !== selectionEnd
        ) {
            return;
        }

        // Then delete
        this.deleteSelectedTextRange('[TextRun] Cutting selection:');
        this.reshapeAndRender();
    }

    async paste() {
        if (!isViewFocused('view-editor')) {
            return;
        }

        const isFontOpen = trackOpenFont();
        try {
            // Async read so Fontra tagged MIME is visible (readText alone is not).
            const payloads = await readClipboardPayloadsAsync();
            if (!isViewFocused('view-editor')) {
                return;
            }

            // Use the same parser as the outline and overview paste routes so
            // structured drawing/glyph documents never enter the text buffer.
            const parsed = parseClipboardPayloads(payloads);
            if (parsed) {
                window.glyphCanvas?.rememberClipboardPasteKind?.(parsed.kind);
                return;
            }

            const text =
                payloads.find((payload) => payload.type === 'text/plain')
                    ?.data ?? (await navigator.clipboard.readText());
            const fallbackParsed = parseClipboardPayloads([
                { type: 'text/plain', data: text }
            ]);
            if (fallbackParsed) {
                window.glyphCanvas?.rememberClipboardPasteKind?.(
                    fallbackParsed.kind
                );
                return;
            }
            if (!text || !isFontOpen()) {
                return;
            }
            window.glyphCanvas?.rememberClipboardPasteKind?.('text');
            console.log('Pasting from clipboard:', `"${text}"`);

            // insertText already handles replacing selection
            this.insertText(text, { isPaste: true });
        } catch (err) {
            console.error('Failed to paste from clipboard:', err);
        }
    }

    insertText(text: string, options?: { isPaste?: boolean }) {
        // If there's a selection, delete it first
        this.deleteSelectedTextRange();

        // Insert text at cursor position
        const inserted = normalizeTextNewlines(text);
        const isPaste = options?.isPaste === true;
        if (isPaste && inserted.length > 0) {
            this.pendingCenterCursorAfterCompile = true;
            if (this.paragraphWidth === null) {
                this.pendingApplyDefaultPasteWidth = true;
            }
        } else if (!isPaste) {
            this.pendingCenterCursorAfterCompile = false;
            this.pendingApplyDefaultPasteWidth = false;
        }
        if (
            inserted.length > 0 &&
            this.editingFontNameToGid.size > 0 &&
            this.shapedGlyphs.length > 0
        ) {
            for (const cp of this.collectUncompiledCodepoints(inserted)) {
                this.typedCodepointsAwaitingCompile.add(cp);
            }
        }
        this.textBuffer =
            this.textBuffer.slice(0, this.cursorPosition) +
            inserted +
            this.textBuffer.slice(this.cursorPosition);
        this.cursorPosition += inserted.length;

        this.reshapeAndRender(isPaste ? 'paste' : undefined);
    }

    /**
     * Insert text at the cursor without letting an incomplete editing subset
     * temporarily replace the active edit target with a `.notdef` glyph.
     */
    insertTextPreservingSelectedGlyph(text: string): void {
        if (!this.hasValidSelectedGlyph()) {
            this.insertText(text);
            return;
        }

        const selectedCluster = this.getClusterRangeForGlyphIndex(
            this.selectedGlyphIndex
        );
        const insertionStart = this.cursorPosition;
        if (!selectedCluster || insertionStart > selectedCluster.start) {
            this.insertText(text);
            return;
        }

        // The synchronous reshape uses the current subset, which may not yet
        // contain the inserted Unicode glyph. Hide the selection for that one
        // provisional shape so edit-mode syncing cannot select its GID 0.
        this.selectedGlyphIndex = -1;
        this.insertText(text);

        const shiftedClusterStart = selectedCluster.start + text.length;
        this.selectedGlyphIndex =
            this.findFirstGlyphAtClusterPosition(shiftedClusterStart);
    }

    private deleteCharacter(direction: 'backward' | 'forward') {
        const isBackward = direction === 'backward';
        const reshapeSource = isBackward ? ('backspace' as const) : undefined;
        console.log(
            isBackward
                ? '=== Delete Backward (Backspace) ==='
                : '=== Delete Forward (Delete key) ==='
        );
        this.logCursorState();

        if (this.deleteSelectedTextRange('Deleting selection:')) {
            this.reshapeAndRender(reshapeSource);
            return;
        }

        if (
            isBackward
                ? this.cursorPosition <= 0
                : this.cursorPosition >= this.textBuffer.length
        ) {
            return;
        }

        const token = isBackward
            ? this.findExplicitGlyphTokenForBackspace(this.cursorPosition)
            : this.findExplicitGlyphTokenForDelete(this.cursorPosition);
        if (token) {
            console.log(
                '[TextRun]',
                `Deleting explicit glyph token ${token.name} at [${token.start}-${token.end}]`
            );
            this.textBuffer =
                this.textBuffer.slice(0, token.start) +
                this.textBuffer.slice(token.end);
            this.cursorPosition = token.start;
            this.reshapeAndRender(reshapeSource);
            return;
        }

        const escapedSlash = isBackward
            ? this.findEscapedSlashForBackspace(this.cursorPosition)
            : this.findEscapedSlashForDelete(this.cursorPosition);
        if (escapedSlash) {
            this.textBuffer =
                this.textBuffer.slice(0, escapedSlash.start) +
                this.textBuffer.slice(escapedSlash.end);
            this.cursorPosition = escapedSlash.start;
            this.reshapeAndRender(reshapeSource);
            return;
        }

        const deleteAt = isBackward
            ? this.cursorPosition - 1
            : this.cursorPosition;
        console.log(
            '[TextRun]',
            'Deleting char at position',
            deleteAt,
            ':',
            this.textBuffer[deleteAt]
        );
        this.textBuffer =
            this.textBuffer.slice(0, deleteAt) +
            this.textBuffer.slice(deleteAt + 1);
        this.cursorPosition = isBackward
            ? this.cursorPosition - 1
            : Math.min(this.cursorPosition, this.textBuffer.length);
        this.reshapeAndRender(reshapeSource);
    }

    deleteBackward() {
        this.deleteCharacter('backward');
    }

    deleteForward() {
        this.deleteCharacter('forward');
    }

    /**
     * A character just typed whose glyph is not in the editing font yet
     * would shape as .notdef, and Arabic letters would join to that empty
     * glyph. Keep the text as it was shaped until the compile for the new
     * text lands; it reshapes the text. If no compile lands within
     * TYPED_SHAPING_WAIT_MS, shape anyway.
     */
    private waitForTypedCharacterCompile(): boolean {
        if (this.typedCodepointsAwaitingCompile.size === 0) {
            return false;
        }
        const text = this.textBuffer || '';
        if (
            !text ||
            this.shapedGlyphs.length === 0 ||
            !this.hasTypedCharacterAwaitingCompile(text)
        ) {
            this.stopWaitingForTypedCharacterCompile();
            return false;
        }
        const now = performance.now();
        const since = this._shapingDeferredSince ?? now;
        const remaining = TYPED_SHAPING_WAIT_MS - (now - since);
        if (remaining <= 0) {
            this.stopWaitingForTypedCharacterCompile();
            return false;
        }
        this._shapingDeferredSince = since;
        if (this._shapingDeferralTimer === null) {
            const timer = window.setTimeout(() => {
                if (this._shapingDeferralTimer === timer) {
                    this._shapingDeferralTimer = null;
                }
                const shouldCenter = this.pendingCenterCursorAfterCompile;
                const shouldPan = this.pendingPanToCursorAfterCompile;
                this.pendingCenterCursorAfterCompile = false;
                this.pendingPanToCursorAfterCompile = false;
                this.shapeText();
                if (shouldCenter) {
                    this.call('cursormoved', 'paste');
                } else if (shouldPan) {
                    this.call('cursormoved');
                }
            }, remaining);
            this._shapingDeferralTimer = timer;
        }
        return true;
    }

    /**
     * Whether a typed character still in the text has an exported glyph in
     * the font that the compiled editing font does not have yet. Characters
     * the font has no glyph for shape at once, as .notdef.
     */
    private hasTypedCharacterAwaitingCompile(text: string): boolean {
        const font = window.currentFontModel;
        const compiledNames = this.editingFontNameToGid;
        for (const codepoint of [...this.typedCodepointsAwaitingCompile]) {
            const sourceGlyph =
                window.fontManager?.findCatalogGlyphByCodepoint?.(codepoint) ??
                font?.findGlyphByCodepoint?.(codepoint);
            const awaiting =
                text.includes(String.fromCodePoint(codepoint)) &&
                !!sourceGlyph &&
                sourceGlyph.exported !== false &&
                (compiledNames instanceof Map && compiledNames.size > 0
                    ? !compiledNames.has(sourceGlyph.name)
                    : !!window.fontManager?.needsEditingCompileForText?.(text));
            if (awaiting) {
                return true;
            }
            this.typedCodepointsAwaitingCompile.delete(codepoint);
        }
        return false;
    }

    private collectUncompiledCodepoints(
        text: string,
        stopOnFirst = false
    ): number[] {
        const font = window.currentFontModel;
        const seen = new Set<number>();
        const uncompiled: number[] = [];
        for (const ch of text) {
            const cp = ch.codePointAt(0);
            if (cp === undefined || cp <= 0x20 || seen.has(cp)) {
                continue;
            }
            seen.add(cp);
            const sourceGlyph =
                window.fontManager?.findCatalogGlyphByCodepoint?.(cp) ??
                font?.findGlyphByCodepoint?.(cp);
            if (
                sourceGlyph &&
                sourceGlyph.exported !== false &&
                !this.editingFontNameToGid.has(sourceGlyph.name)
            ) {
                uncompiled.push(cp);
                if (stopOnFirst) break;
            }
        }
        return uncompiled;
    }

    private isAwaitingPasteCompile(): boolean {
        const text = this.textBuffer || '';
        if (!text) {
            return false;
        }
        if (this.editingFontNameToGid.size > 0) {
            return this.collectUncompiledCodepoints(text, true).length > 0;
        }
        return Boolean(window.fontManager?.needsEditingCompileForText?.(text));
    }

    private stopWaitingForTypedCharacterCompile(): void {
        this.typedCodepointsAwaitingCompile.clear();
        if (this._shapingDeferralTimer !== null) {
            window.clearTimeout(this._shapingDeferralTimer);
            this._shapingDeferralTimer = null;
        }
        this._shapingDeferredSince = null;
    }

    reshapeAndRender(cursorMoveReason?: 'backspace' | 'paste') {
        this.call('willreshape');
        console.log('New cursor position:', this.cursorPosition);
        console.log('New text:', this.textBuffer);

        // Reshape first to populate glyphNameBuffer BEFORE triggering recompilation
        this.shapeText();

        // Save to localStorage and trigger recompilation (now glyphNameBuffer is populated)
        this.saveTextBuffer();

        // While shaping waits for a typed character's compile, the caret
        // stays where it is drawn; the reshape after the compile moves it
        // and pans once to the accurate post-compile cursor position.
        if (this._shapingDeferredSince !== null) {
            this.pendingPanToCursorAfterCompile = true;
            if (cursorMoveReason === 'paste') {
                this.pendingCenterCursorAfterCompile = true;
            }
            return;
        }
        this.updateCursorVisualPosition();

        // If text is now empty, reset cursor to the paragraph column edge
        if (this.textBuffer.length === 0) {
            this.cursorPosition = 0;
            this.cursorX =
                this.paragraphOriginX +
                lineOriginX(this.textAlign, 0, this.paragraphWidth ?? 0);
            this.cursorY = 0;
        }

        if (cursorMoveReason === 'paste') {
            if (!this.isAwaitingPasteCompile()) {
                this.pendingCenterCursorAfterCompile = false;
                this.pendingApplyDefaultPasteWidth = false;
            }
        }

        this.call('cursormoved', cursorMoveReason);
    }

    buildClusterMap() {
        this.clusterMap = [];
        this.layoutVersion++;

        const usedLineHeight = this.getUsedLineHeight();
        const visualLines =
            this.visualLines.length > 0
                ? this.visualLines
                : splitTextLines(this.textBuffer || '').map((line) => ({
                      lineIndex: line.lineIndex,
                      paragraphIndex: line.lineIndex,
                      start: line.start,
                      end: line.end,
                      newlineIndex: line.newlineIndex,
                      isWrappedEnd: false,
                      width: 0,
                      inkWidth: 0,
                      originX: this.paragraphOriginX,
                      baselineY: lineBaselineY(line.lineIndex, usedLineHeight)
                  }));
        const glyphsByLine = new Map<number, ShapedGlyph[]>();
        const glyphIndexByRef = new Map<ShapedGlyph, number>();
        const shapedGlyphs = this.shapedGlyphs || [];
        for (let i = 0; i < shapedGlyphs.length; i++) {
            const glyph = shapedGlyphs[i];
            glyphIndexByRef.set(glyph, i);
            const lineIndex = glyph.lineIndex ?? 0;
            const lineGlyphs = glyphsByLine.get(lineIndex) || [];
            lineGlyphs.push(glyph);
            glyphsByLine.set(lineIndex, lineGlyphs);
        }

        const lineWidths = visualLines.map((_, lineIndex) => {
            const lineGlyphs = glyphsByLine.get(lineIndex) || [];
            return lineGlyphs.reduce((sum, glyph) => sum + (glyph.ax || 0), 0);
        });
        const fallbackMaxWidth =
            this.paragraphWidth !== null
                ? this.paragraphWidth
                : lineWidths.reduce((max, width) => Math.max(max, width), 0);

        console.log('=== Building Cluster Map ===');
        console.log('Text buffer:', this.textBuffer);

        for (const line of visualLines) {
            const lineGlyphs = glyphsByLine.get(line.lineIndex) || [];
            const baselineY = lineBaselineY(line.lineIndex, usedLineHeight);
            const originX =
                lineGlyphs[0]?.lineOriginX ??
                (Number.isFinite(line.originX)
                    ? line.originX
                    : this.paragraphOriginX +
                      lineOriginX(
                          this.textAlign,
                          lineWidths[line.lineIndex] ?? 0,
                          fallbackMaxWidth
                      ));
            const clusterValues = new Set<number>();
            for (const glyph of lineGlyphs) {
                clusterValues.add(glyph.cl || 0);
            }
            const sortedClusters = Array.from(clusterValues).sort(
                (a, b) => a - b
            );
            const clusterBounds = new Map<number, number>();
            for (let i = 0; i < sortedClusters.length; i++) {
                const start = sortedClusters[i];
                const nextStart =
                    i < sortedClusters.length - 1
                        ? sortedClusters[i + 1]
                        : line.end;
                clusterBounds.set(start, Math.min(nextStart, line.end));
            }

            let xPosition = originX;
            let glyphOffset = 0;
            while (glyphOffset < lineGlyphs.length) {
                const glyph = lineGlyphs[glyphOffset];
                const clusterStart = glyph.cl || 0;
                const isExplicitToken = !!glyph.explicitGlyphName;
                let clusterWidth = 0;
                let j = glyphOffset;
                while (
                    j < lineGlyphs.length &&
                    (lineGlyphs[j].cl || 0) === clusterStart
                ) {
                    lineGlyphs[j].xPosition = xPosition + clusterWidth;
                    clusterWidth += lineGlyphs[j].ax || 0;
                    j++;
                }

                let clusterEnd =
                    clusterBounds.get(clusterStart) || clusterStart + 1;
                if (
                    isExplicitToken &&
                    typeof glyph.explicitTokenEnd === 'number' &&
                    glyph.explicitTokenEnd > clusterStart
                ) {
                    clusterEnd = Math.min(glyph.explicitTokenEnd, line.end);
                }
                clusterEnd = Math.min(clusterEnd, line.end);

                const isRTL = this.isPositionRTL(clusterStart);
                const globalGlyphIndex = glyphIndexByRef.get(glyph) ?? -1;
                this.clusterMap.push({
                    glyphIndex: globalGlyphIndex,
                    glyphCount: j - glyphOffset,
                    start: clusterStart,
                    end: clusterEnd,
                    x: xPosition,
                    y: baselineY,
                    width: clusterWidth,
                    lineIndex: line.lineIndex,
                    isRTL: isRTL,
                    isExplicitToken: isExplicitToken,
                    isAtomicCluster:
                        isExplicitToken ||
                        this.isEscapedSlashRange(clusterStart, clusterEnd)
                });
                xPosition += clusterWidth;
                glyphOffset = j;
            }

            if (line.newlineIndex !== null) {
                const lastCluster =
                    this.clusterMap[this.clusterMap.length - 1] || null;
                const isRTL = lastCluster?.isRTL || false;
                const newlineX = isRTL ? originX : xPosition;
                this.clusterMap.push({
                    glyphIndex: -1,
                    glyphCount: 0,
                    start: line.newlineIndex,
                    end: line.newlineIndex + 1,
                    x: newlineX,
                    y: baselineY,
                    width: 0,
                    lineIndex: line.lineIndex,
                    isRTL,
                    isExplicitToken: false,
                    isAtomicCluster: true,
                    isNewline: true
                });
            } else if (lineGlyphs.length === 0) {
                this.clusterMap.push({
                    glyphIndex: -1,
                    glyphCount: 0,
                    start: line.start,
                    end: line.start,
                    x: originX,
                    y: baselineY,
                    width: 0,
                    lineIndex: line.lineIndex,
                    isRTL: false,
                    isExplicitToken: false,
                    isAtomicCluster: true
                });
            }
        }

        console.log('===========================');
    }

    updateCursorVisualPosition() {
        // Calculate the visual X position of the cursor based on logical position
        const caretLine = this.getLineRangeAt(this.cursorPosition);
        this.cursorX =
            'originX' in caretLine &&
            typeof caretLine.originX === 'number' &&
            Number.isFinite(caretLine.originX)
                ? caretLine.originX
                : this.paragraphOriginX;
        this.cursorY = lineBaselineY(
            caretLine.lineIndex,
            this.getUsedLineHeight()
        );

        if (!this.clusterMap || this.clusterMap.length === 0) {
            return;
        }

        const pos = this.cursorPosition;
        type Cluster = (typeof this.clusterMap)[number];
        let startMatch: Cluster | null = null;
        let endMatch: Cluster | null = null;
        let insideMatch: Cluster | null = null;

        // Priority: START of a cluster > END of a cluster > INSIDE a cluster.
        for (const cluster of this.clusterMap) {
            if ((cluster.lineIndex ?? 0) !== caretLine.lineIndex) {
                continue;
            }
            if (pos === cluster.start) {
                startMatch = cluster;
                break;
            }
            if (!endMatch && pos === cluster.end && pos > cluster.start) {
                endMatch = cluster;
            } else if (
                !insideMatch &&
                pos > cluster.start &&
                pos < cluster.end
            ) {
                insideMatch = cluster;
            }
        }

        const matched = startMatch ?? endMatch ?? insideMatch;
        if (!matched) {
            console.warn(
                '[TextRun]',
                'Could not find visual position for logical position',
                pos
            );
            return;
        }

        const progress = startMatch
            ? 0
            : endMatch
              ? 1
              : (pos - matched.start) / (matched.end - matched.start);
        this.cursorX =
            matched.x +
            matched.width * (matched.isRTL ? 1 - progress : progress);
    }

    handleKeyDown(e: KeyboardEvent) {
        // Space bar - start timer to distinguish between typing space and activating preview mode
        if (e.code === 'Space' && !e.metaKey && !e.ctrlKey) {
            e.preventDefault();

            // Ignore repeats while a hold timer, preview, or flushed space is active.
            if (
                this._spaceKeyPreview.kind === 'pending' ||
                this._spaceKeyPreview.kind === 'preview-active' ||
                (this._spaceKeyPreview.kind === 'typed-before-release' &&
                    e.repeat)
            ) {
                return;
            }

            const delay = APP_SETTINGS.OUTLINE_EDITOR.PREVIEW_MODE_DELAY;
            const timer = window.setTimeout(() => {
                if (
                    this._spaceKeyPreview.kind !== 'pending' ||
                    this._spaceKeyPreview.timer !== timer
                ) {
                    return;
                }
                this._spaceKeyPreview = { kind: 'preview-active' };
                this.call('activatePreviewMode');
            }, delay);
            this._spaceKeyPreview = { kind: 'pending', timer };

            return;
        }

        this.typeHeldSpaceBeforeNextKey(e);

        const hasModifier = e.metaKey || e.ctrlKey;
        switch (e.key) {
            case 'Backspace':
                e.preventDefault();
                this.deleteBackward();
                return;
            case 'Delete':
                e.preventDefault();
                this.deleteForward();
                return;
            case 'Home':
                e.preventDefault();
                if (hasModifier) {
                    this.moveCursorToBufferEdge(0, e.shiftKey);
                } else {
                    this.moveCursorToLineEdge('start', e.shiftKey);
                }
                return;
            case 'End':
                e.preventDefault();
                if (hasModifier) {
                    this.moveCursorToBufferEdge(
                        this.textBuffer.length,
                        e.shiftKey
                    );
                } else {
                    this.moveCursorToLineEdge('end', e.shiftKey);
                }
                return;
        }

        if (hasModifier) {
            switch (e.key) {
                case 'a':
                    e.preventDefault();
                    this.selectAll();
                    return;
                case 'c':
                    e.preventDefault();
                    this.copySelection();
                    return;
                case 'x':
                    e.preventDefault();
                    this.cutSelection();
                    return;
                case 'v':
                    // Paste text only when #view-editor has .focused.
                    // Do not preventDefault when another view is focused — that would
                    // suppress the document `paste` event (overview whole-glyph paste).
                    if (isViewFocused('view-editor')) {
                        e.preventDefault();
                        this.paste();
                    }
                    return;
            }
            return;
        }

        switch (e.key) {
            case 'ArrowLeft':
                e.preventDefault();
                if (e.shiftKey) {
                    this.moveCursorLeftWithSelection();
                } else {
                    this.clearSelection();
                    this.moveCursorLeft();
                }
                return;
            case 'ArrowRight':
                e.preventDefault();
                if (e.shiftKey) {
                    this.moveCursorRightWithSelection();
                } else {
                    this.clearSelection();
                    this.moveCursorRight();
                }
                return;
            case 'Enter':
                e.preventDefault();
                this.insertText('\n');
                return;
            case 'ArrowUp':
                e.preventDefault();
                this.moveCursorVertically(-1, e.shiftKey);
                return;
            case 'ArrowDown':
                e.preventDefault();
                this.moveCursorVertically(1, e.shiftKey);
                return;
        }

        // Regular character input (no Cmd/Ctrl modifier)
        if (e.key.length === 1) {
            e.preventDefault();
            this.lastTextChangeWasKeystroke = true;
            const typedCodepoint = e.key.codePointAt(0);
            if (typedCodepoint !== undefined) {
                this.typedCodepointsAwaitingCompile.add(typedCodepoint);
            }
            // Escape literal slash typing in the raw text buffer;
            // the token parser resolves "//" back to a single Unicode slash.
            this.insertText(e.key === '/' ? '//' : e.key);
        }

        // Don't prevent default for unhandled keys - let browser shortcuts work
    }

    /**
     * A quick space press is typed on release, so a fast typist's next key
     * often goes down while the space bar is still held. Type the space
     * right then, before that key, so the text keeps the order the keys
     * were pressed in. Modifier keys alone leave the space undecided.
     */
    private typeHeldSpaceBeforeNextKey(e: KeyboardEvent): void {
        if (
            this._spaceKeyPreview.kind !== 'pending' ||
            ['Shift', 'Alt', 'Control', 'Meta', 'CapsLock'].includes(e.key)
        ) {
            return;
        }
        window.clearTimeout(this._spaceKeyPreview.timer);
        this._spaceKeyPreview = { kind: 'typed-before-release' };
        this.insertText(' ');
    }

    handleKeyUp(e: KeyboardEvent) {
        // Space bar release - either insert space or exit preview mode
        if (e.code === 'Space') {
            e.preventDefault();
            const state = this._spaceKeyPreview;
            this._spaceKeyPreview = { kind: 'idle' };

            switch (state.kind) {
                case 'idle':
                case 'typed-before-release':
                    return;
                case 'pending':
                    window.clearTimeout(state.timer);
                    this.insertText(' ');
                    return;
                case 'preview-active':
                    this.call('deactivatePreviewMode');
                    return;
            }
        }
    }

    private destroyHarfbuzzHandle(slot: 'primary' | 'shaping'): void {
        const keys =
            slot === 'primary'
                ? (['hbFont', 'hbFace', 'hbBlob'] as const)
                : ([
                      'shapingHbFont',
                      'shapingHbFace',
                      'shapingHbBlob'
                  ] as const);
        for (const key of keys) {
            this[key]?.destroy();
            this[key] = null;
        }
    }

    destroyHarfbuzz() {
        this.destroyHarfbuzzHandle('primary');
        this.destroyShapingHarfbuzz();
        this._hbGlyphOutlineCache.clear();
        this._hbGlyphOutlineCacheFont = null;
        this._hbGlyphOutlineCacheEpoch = -1;
        this._cachedGlyphOrderBlob = null;
        this._cachedGlyphOrder = null;
    }

    destroyShapingHarfbuzz() {
        this.destroyHarfbuzzHandle('shaping');
        this.shapingFontBlob = null;
        this._cachedGlyphOrderBlob = null;
        this._cachedGlyphOrder = null;
    }

    invalidateExplicitGlyphOutlineCache(): void {
        this.explicitGlyphOutlineCache.clear();
        this.explicitGlyphOutlinePending.clear();
        this.explicitGlyphOutlineGeneration += 1;
    }

    private installHarfbuzzFont(
        slot: 'primary' | 'shaping',
        fontData: Uint8Array,
        applyVariations: boolean
    ): boolean {
        const [blobField, hbBlobKey, hbFaceKey, hbFontKey] =
            slot === 'primary'
                ? (['fontBlob', 'hbBlob', 'hbFace', 'hbFont'] as const)
                : ([
                      'shapingFontBlob',
                      'shapingHbBlob',
                      'shapingHbFace',
                      'shapingHbFont'
                  ] as const);
        this[blobField] = fontData;
        if (!this.hb) return false;
        const blob = this.hb.createBlob(fontData);
        const face = this.hb.createFace(blob, 0);
        const font = this.hb.createFont(face);
        if (
            applyVariations &&
            font &&
            Object.keys(this.axesManager.variationSettings).length > 0
        ) {
            font.setVariations(this.axesManager.variationSettings);
        }
        this[hbBlobKey] = blob;
        this[hbFaceKey] = face;
        this[hbFontKey] = font;
        return true;
    }

    async setFont(fontData: Uint8Array, isInitialLoad: boolean = false) {
        console.log(
            '[TextRun]',
            '🔵 TextRunEditor.setFont() called, current textBuffer:',
            this.textBuffer,
            'isInitialLoad:',
            isInitialLoad
        );

        // A compiled font can arrive before HarfBuzz has finished loading.
        await this.harfBuzzReady;

        // Clean up old HarfBuzz objects before creating new ones to prevent memory leak
        this.destroyHarfbuzz();
        this.invalidateExplicitGlyphOutlineCache();
        if (isInitialLoad) {
            this.intrinsicGlyphAdvances.clear();
        }

        if (!this.installHarfbuzzFont('primary', fontData, false)) {
            return;
        }

        console.log('Font loaded into HarfBuzz');

        // Load display string from font only on initial load, not during recompilation
        if (isInitialLoad) {
            await this.loadTextBufferFromFont();
        }

        console.log(
            '[TextRun]',
            '🔵 TextRunEditor.setFont() completed, textBuffer is now:',
            this.textBuffer
        );

        this.rebuildEditingFontNameToGid();
    }

    setShapingFontBlob(fontData: Uint8Array): void {
        this.destroyShapingHarfbuzz();
        this.installHarfbuzzFont('shaping', fontData, true);
    }

    /**
     * Swap the HarfBuzz font blob without reshaping.
     * Used during interactive outline editing to update glyph outlines
     * while preserving existing shaped text positions (advances, kerning, GPOS).
     * The renderer reads outlines from hbFont.glyphToPath() (fresh) and
     * positions from shapedGlyphs (stale but correct for outline-only changes).
     */
    swapFontBlob(
        fontData: Uint8Array,
        options?: {
            skipRebuildNameToGid?: boolean;
            dirtyGlyphNames?: Iterable<string> | null;
        }
    ): void {
        const prevHbFont = this.hbFont;
        const canSelectivelyInvalidate =
            Boolean(options?.skipRebuildNameToGid) &&
            options?.dirtyGlyphNames != null &&
            this.editingFontNameToGid.size > 0 &&
            this._hbGlyphOutlineCacheFont === prevHbFont &&
            this._hbGlyphOutlineCache.size > 0;
        this.destroyHarfbuzz();
        this.invalidateExplicitGlyphOutlineCache();
        // Before HarfBuzz loads, keep the bytes; loadHarfBuzz reshapes them.
        if (!this.installHarfbuzzFont('primary', fontData, true)) {
            return;
        }

        if (canSelectivelyInvalidate && this.hbFont) {
            // Live outline-only previews splice only dirty glyphs at stable GIDs.
            // Keep unchanged glyphs' Path2D and bounds cached across drag frames.
            const nextEpoch =
                typeof this.hbFont.variationEpoch === 'number'
                    ? this.hbFont.variationEpoch
                    : 0;
            if (this._hbGlyphOutlineCacheEpoch === nextEpoch) {
                let allResolved = true;
                for (const name of options!.dirtyGlyphNames!) {
                    const gid = this.editingFontNameToGid.get(name);
                    if (gid === undefined) {
                        allResolved = false;
                        break;
                    }
                    this._hbGlyphOutlineCache.delete(gid);
                }
                if (allResolved) {
                    this._hbGlyphOutlineCacheFont = this.hbFont;
                }
            }
        }

        if (!(
            options?.skipRebuildNameToGid && this.editingFontNameToGid.size > 0
        )) {
            this.rebuildEditingFontNameToGid();
        }
    }

    private getActiveShapingFont(): any {
        return this.shapingHbFont || this.hbFont;
    }

    private ensureShapingFontFromCompiledEditingFont(): void {
        if (this.getActiveShapingFont()) {
            return;
        }
        const compiled = window.fontManager?.editingFont;
        if (!compiled || compiled.length === 0) {
            return;
        }
        this.swapFontBlob(compiled);
    }

    private getActiveShapingFontBlob(): Uint8Array | null {
        return this.shapingFontBlob || this.fontBlob;
    }

    // Load text buffer from font.format_specific via Python
    async loadTextBufferFromFont() {
        if (!window.APP_SETTINGS?.TEXT_DISPLAY?.LOAD_FROM_FONT) {
            return;
        }

        const wasWrittenSince = (expectedGeneration: number): boolean =>
            this.textBufferWriteGeneration !== expectedGeneration ||
            userTextBufferHasBeenWritten();

        if (wasWrittenSince(0)) {
            return;
        }

        try {
            const appId = window.APP_SETTINGS?.APP_ID;
            const key = `${appId}.display_string`;
            const generationAtStart = this.textBufferWriteGeneration;
            const result = window.fontManager?.getFormatSpecific(key);

            // If we got a display string from the font, use it (prioritize over localStorage)
            if (result !== null && result !== undefined && result !== '') {
                if (wasWrittenSince(generationAtStart)) {
                    return;
                }
                if (this.textBuffer && this.textBuffer !== result) {
                    return;
                }
                this.textBuffer = result;
                this.syncTextBufferToStateManager();
                this.persistTextBufferToLocalStorage();
                // Don't call shapeText() here - let the caller handle it after setFont completes
                // Don't save back to font - we just loaded it from there!
            } else {
                // Font doesn't have a display string, so save the current one (from localStorage or default)
                // This ensures new fonts get the display string saved
                await this.saveTextBufferToFont();
            }
        } catch (e) {
            console.warn(
                '[TextRun]',
                '❌ Failed to load text buffer from font object:',
                e
            );
        }
    }

    /** The text shown is only looked at, and saved nowhere. */
    private get isTemporaryText(): boolean {
        return window.glyphCanvas?.editorTabs?.hasTemporaryTab === true;
    }

    private persistTextBufferToLocalStorage() {
        if (this.isTemporaryText) return;
        try {
            localStorage.setItem('glyphCanvasTextBuffer', this.textBuffer);
        } catch (e) {
            console.warn(
                '[TextRun]',
                'Failed to save text buffer to localStorage:',
                e
            );
        }
    }

    // Helper to save text buffer and trigger recompilation
    saveTextBuffer() {
        this.syncTextBufferToStateManager();
        this.persistTextBufferToLocalStorage();

        // Debounce save to font object via Python (not time-critical;
        // localStorage already captures the text buffer immediately)
        this.scheduleTextBufferSaveToFont(1000);

        // Trigger font recompilation (debounced)
        this.call('textchanged');
    }

    private scheduleTextBufferSaveToFont(delayMs: number): void {
        clearTimeout(this.saveTextBufferToFontTimer);
        const isFontOpen = trackOpenFont();
        this.saveTextBufferToFontTimer = setTimeout(() => {
            this.saveTextBufferToFontTimer = null;
            // This text belongs to the font it was typed in.
            if (isFontOpen()) void this.saveTextBufferToFont();
        }, delayMs);
    }

    // Save text buffer to font.format_specific
    async saveTextBufferToFont() {
        if (this.isTemporaryText) return;
        // Defer background persistence if an async sandboxed Assistant script
        // is momentarily holding the Rust sandbox write guard.
        if (isSandboxWriteGuardActive()) {
            this.scheduleTextBufferSaveToFont(250);
            return;
        }
        const textToSave = this.textBuffer || '';
        const appId = window.APP_SETTINGS?.APP_ID;
        const key = `${appId}.display_string`;

        // Escape the text for Python string literal
        const escapedText = textToSave
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\n/g, '\\n')
            .replace(/\r/g, '\\r')
            .replace(/\t/g, '\\t');

        window.fontManager?.setFormatSpecific(key, escapedText);
    }

    shapeText(
        skipRender: boolean = false,
        variationLocation?: UserspaceLocation
    ) {
        if (this.waitForTypedCharacterCompile()) {
            return;
        }
        this.call('willreshape');
        if (!this.textBuffer) {
            this.shapedGlyphs = [];
            this.bidiRuns = [];
            this.explicitGlyphTokens = [];
            this.intrinsicGlyphAdvances.clear();
            this.applyMultilineLayout();
            this.buildClusterMap();
            this.updateCursorVisualPosition();
            this.call('render');
            return;
        }

        this.ensureShapingFontFromCompiledEditingFont();

        try {
            const previousExplicitGlyphTokens = [...this.explicitGlyphTokens];
            this.buildDisplayTextMapping();
            this.explicitGlyphTokens = this.parseExplicitGlyphTokens(
                previousExplicitGlyphTokens
            );

            // Single-stage processing with editing font.
            const shapingFont = this.getActiveShapingFont();
            if (shapingFont) {
                const location =
                    variationLocation ?? this.axesManager.variationSettings;
                if (Object.keys(location).length > 0) {
                    shapingFont.setVariations(location);
                    // Keep the drawing font's variations in lockstep so
                    // glyphHAdvance / glyphToPath for explicit tokens track
                    // the same interpolated location as reshaping.
                    if (
                        this.hbFont &&
                        this.hbFont !== shapingFont &&
                        typeof this.hbFont.setVariations === 'function'
                    ) {
                        this.hbFont.setVariations(location);
                    }
                }
                this.shapeLines(shapingFont);
            } else {
                // Explicit /.glyph tokens can still layout and paint from the
                // source model + getGlyphOutlines without a compiled binary.
                this.shapeExplicitGlyphTokensWithoutBinaryFont();
            }

            if (this.textBuffer && this.shapedGlyphs.length === 0) {
                const compiled = window.fontManager?.editingFont;
                if (compiled && compiled.length > 0) {
                    this.swapFontBlob(compiled);
                    const retryFont = this.getActiveShapingFont();
                    if (retryFont) {
                        const retryLocation =
                            variationLocation ??
                            this.axesManager.variationSettings;
                        if (Object.keys(retryLocation).length > 0) {
                            retryFont.setVariations(retryLocation);
                        }
                        this.shapeLines(retryFont);
                    }
                }
            }

            // Seed intrinsic widths from unkerned advances, then fold model
            // kerning into explicit-token adjacencies (HarfBuzz never sees
            // those pairs). Rebuild clusters after so positions match.
            this.rebuildIntrinsicGlyphAdvanceCache();
            if (this.applyModelKerningForExplicitTokenAdjacencies()) {
                this.applyMultilineLayout();
                this.buildClusterMap();
                this.updateCursorVisualPosition();
            }
            recordLiveTextDiagnostic('text.reshape.completed', this, {
                skipRender,
                variationLocation: variationLocation || null
            });

            this.applyCompositionSelectionHold();

            console.log('Shaped glyphs:', this.shapedGlyphs.length);
            if (this.bidiRuns.length > 0) {
                console.log('BiDi runs:', this.bidiRuns.length);
            }

            // Render the result (unless explicitly skipped)
            if (!skipRender) {
                this.call('render');
            }

            // Shaping can change the glyphs adjacent to the current cursor
            // without changing cursorPosition itself, so cursor-dependent UI
            // such as the kerning panel needs an explicit refresh here.
            // Always pass `skipRender: true` because either `!skipRender` just
            // rendered above or the caller owns the single atomic paint.
            this.call('cursormoved', undefined, { skipRender: true });

            // Prefetch explicit glyph outlines/advances in background for tokens
            // that are missing in the current editing font subset.
            this.prefetchExplicitGlyphOutlinesForCurrentState();
        } catch (error) {
            console.error('Error shaping text:', error);
            this.shapedGlyphs = [];
            this.bidiRuns = [];
            this.intrinsicGlyphAdvances.clear();
            this.call('render');
        }
    }

    /**
     * Fold object-model kerning into shaped advances for pairs that include at
     * least one explicit `/glyphname` token. Pure text–text pairs keep HarfBuzz
     * GPOS kerning only (no double application).
     *
     * LTR and RTL both adjust the visually-left glyph's `ax` by the preferred
     * model value (same precedence as text-mode overlays). For RTL that is the
     * Second operand; for LTR the First — matching live-preview glyph choice
     * and HB's advance-stream effect after reshape + pan anchor.
     *
     * Must run after `rebuildIntrinsicGlyphAdvanceCache` so kerning is not
     * baked into sidebearing intrinsic baselines.
     *
     * @returns true when any advance changed (caller should rebuild clusters)
     */
    applyModelKerningForExplicitTokenAdjacencies(): boolean {
        if (!this.shapedGlyphs.length) {
            return false;
        }

        const fontModel = window.currentFontModel;
        if (!fontModel?.stations?.length) {
            return false;
        }

        const station =
            (this.selectedStationId &&
                fontModel.stations.find(
                    (candidate: { id?: string }) =>
                        candidate.id === this.selectedStationId
                )) ||
            null;
        if (!station) {
            return false;
        }

        let changed = false;

        for (let i = 0; i < this.shapedGlyphs.length - 1; i++) {
            const leftGlyph = this.shapedGlyphs[i];
            const rightGlyph = this.shapedGlyphs[i + 1];
            const leftExplicit = !!leftGlyph.explicitGlyphName;
            const rightExplicit = !!rightGlyph.explicitGlyphName;
            if (!leftExplicit && !rightExplicit) {
                continue;
            }

            const leftCluster = leftGlyph.cl || 0;
            const rightCluster = rightGlyph.cl || 0;
            const leftIsRTL = this.isPositionRTL(leftCluster);
            const rightIsRTL = this.isPositionRTL(rightCluster);
            if (leftIsRTL !== rightIsRTL) {
                continue;
            }
            if ((leftGlyph.lineIndex ?? 0) !== (rightGlyph.lineIndex ?? 0)) {
                continue;
            }

            const leftName =
                leftGlyph.explicitGlyphName || this.glyphNameBuffer[i] || null;
            const rightName =
                rightGlyph.explicitGlyphName ||
                this.glyphNameBuffer[i + 1] ||
                null;
            if (!leftName || !rightName) {
                continue;
            }

            // Kerning first/second are logical pair operands. In LTR visual
            // order that is left→right; in RTL visual order left is Second
            // and right is First.
            const isRTL = leftIsRTL;
            const firstGlyphName = isRTL ? rightName : leftName;
            const secondGlyphName = isRTL ? leftName : rightName;

            // In a right-to-left pair the first glyph kerns with its left
            // group and the second with its right group.
            const firstKeys = [
                firstGlyphName,
                ...collectOperandKerningGroupMemberships(
                    fontModel,
                    firstGlyphName,
                    'first',
                    isRTL
                ).map((name) => `@${name}`)
            ];
            const secondKeys = [
                secondGlyphName,
                ...collectOperandKerningGroupMemberships(
                    fontModel,
                    secondGlyphName,
                    'second',
                    isRTL
                ).map((name) => `@${name}`)
            ];

            const kerning = (isRTL ? station.kerning_rtl : station.kerning) as
                KerningContainer | undefined;
            const value = resolvePreferredKerningPairValue(
                kerning,
                firstKeys,
                secondKeys
            );
            if (value === null || value === 0) {
                continue;
            }

            leftGlyph.ax = (leftGlyph.ax || 0) + value;
            changed = true;
        }

        return changed;
    }

    /**
     * Layout explicit /.glyphname tokens when no compiled editing font is
     * available for HarfBuzz. Advances come from the source model; outlines
     * are filled asynchronously by prefetchExplicitGlyphOutlinesForCurrentState.
     */
    private shapeExplicitGlyphTokensWithoutBinaryFont() {
        this.bidiRuns = [];
        if (!this.explicitGlyphTokens.length) {
            this.shapedGlyphs = [];
            this.glyphNameBuffer = [];
            this.buildClusterMap();
            this.updateCursorVisualPosition();
            return;
        }

        this.shapedGlyphs = this.explicitGlyphTokens.map((token) => {
            const glyph = this.buildExplicitTokenGlyph(token);
            const para = lineRangeAt(this.textBuffer || '', token.start);
            glyph.paragraphIndex = para.lineIndex;
            glyph.lineIndex = para.lineIndex;
            return glyph;
        });
        this.glyphNameBuffer = this.explicitGlyphTokens.map(
            (token) => token.name
        );
        this.applyMultilineLayout();
        this.buildClusterMap();
        this.updateCursorVisualPosition();
    }

    private resolveGlyphAdvanceFromModel(
        glyphName: string,
        options?: {
            preferLiveDrawingData?: boolean;
            tryMatchingDrawing?: boolean;
        }
    ): number | null {
        const glyphCanvas = window.glyphCanvas;
        const outlineEditor = glyphCanvas?.outlineEditor;
        if (
            outlineEditor?.active &&
            glyphCanvas?.getCurrentGlyphName?.() === glyphName
        ) {
            const liveWidth = options?.preferLiveDrawingData
                ? outlineEditor.drawingData?.width
                : (glyphCanvas as any)?.getCurrentDrawingModel?.()?.width;
            if (typeof liveWidth === 'number' && Number.isFinite(liveWidth)) {
                return liveWidth;
            }
        }
        const modelGlyph = window.currentFontModel?.findGlyph?.(glyphName);
        if (!modelGlyph) return null;
        const selectedStationDrawing =
            this.selectedStationId && modelGlyph.findDrawingByStationId
                ? modelGlyph.findDrawingByStationId(this.selectedStationId)
                : null;
        if (
            selectedStationDrawing &&
            typeof selectedStationDrawing.width === 'number' &&
            Number.isFinite(selectedStationDrawing.width)
        ) {
            return selectedStationDrawing.width;
        }
        if (options?.tryMatchingDrawing) {
            const matchingDrawing =
                outlineEditor?.findMatchingDrawing?.(glyphName);
            if (
                matchingDrawing &&
                typeof matchingDrawing.width === 'number' &&
                Number.isFinite(matchingDrawing.width)
            ) {
                return matchingDrawing.width;
            }
        }
        const fallbackDrawing = modelGlyph.drawings?.[0];
        if (
            fallbackDrawing &&
            typeof fallbackDrawing.width === 'number' &&
            Number.isFinite(fallbackDrawing.width)
        ) {
            return fallbackDrawing.width;
        }
        return null;
    }

    private resolveIntrinsicAdvanceForGlyph(
        glyphName: string,
        glyphIndex: number
    ): number | null {
        if (!glyphName) return null;
        const glyph = this.shapedGlyphs[glyphIndex];
        if (glyph?.explicitGlyphName) {
            return this.estimateExplicitGlyphAdvance(glyph.explicitGlyphName);
        }
        return this.resolveGlyphAdvanceFromModel(glyphName);
    }

    /**
     * Seed the advance baseline that `refreshGlyphAdvancesLive` measures its
     * deltas against.
     *
     * The baseline MUST come from `glyph.ax` — the value those deltas are
     * applied to. Seeding it from a model drawing width instead desynchronises
     * the two, because the object model is recomposed ahead of the compiled
     * font during a live drag. The difference then gets folded into `ax` and
     * persists as a constant per-drag offset (derived glyphs such as an
     * automatically composed `adieresis` showed a fixed phantom RSB, and the
     * viewport pan computed by `computePrecedingAdvanceDelta` inherited the
     * same error). `shapeText` masked it at commit by rebuilding `ax` from the
     * font.
     *
     * `resolveIntrinsicAdvanceForGlyph` remains the fallback for glyphs with no
     * usable shaped advance — notably explicit-name glyphs with `g === 0`,
     * which carry no real font advance and must keep their estimate.
     */
    private rebuildIntrinsicGlyphAdvanceCache(): void {
        this.intrinsicGlyphAdvances.clear();

        for (
            let glyphIndex = 0;
            glyphIndex < this.shapedGlyphs.length;
            glyphIndex++
        ) {
            const glyph = this.shapedGlyphs[glyphIndex];
            const glyphName =
                glyph.explicitGlyphName || this.glyphNameBuffer[glyphIndex];

            if (!glyphName || this.intrinsicGlyphAdvances.has(glyphName)) {
                continue;
            }

            const shapedAdvance = glyph?.ax;
            if (
                !glyph?.explicitGlyphName &&
                typeof shapedAdvance === 'number' &&
                Number.isFinite(shapedAdvance)
            ) {
                this.intrinsicGlyphAdvances.set(glyphName, shapedAdvance);
                continue;
            }

            const intrinsicAdvance = this.resolveIntrinsicAdvanceForGlyph(
                glyphName,
                glyphIndex
            );
            if (
                intrinsicAdvance !== null &&
                Number.isFinite(intrinsicAdvance)
            ) {
                this.intrinsicGlyphAdvances.set(glyphName, intrinsicAdvance);
            }
        }
    }

    buildDisplayTextMapping() {
        const rawText = this.textBuffer || '';
        const displayChars: string[] = [];
        const startMap: number[] = [];
        const endMap: number[] = [];

        let rawIndex = 0;
        while (rawIndex < rawText.length) {
            if (rawText[rawIndex] === '\n') {
                rawIndex += 1;
                continue;
            }

            if (
                rawText[rawIndex] === '/' &&
                rawIndex + 1 < rawText.length &&
                rawText[rawIndex + 1] === '/'
            ) {
                displayChars.push('/');
                startMap.push(rawIndex);
                endMap.push(rawIndex + 2);
                rawIndex += 2;
                continue;
            }

            displayChars.push(rawText[rawIndex]);
            startMap.push(rawIndex);
            endMap.push(rawIndex + 1);
            rawIndex += 1;
        }

        this.displayTextBuffer = displayChars.join('');
        this.displayIndexToRawStart = startMap;
        this.displayIndexToRawEnd = endMap;
    }

    mapDisplayStartToRaw(displayIndex: number): number {
        if (displayIndex >= this.displayIndexToRawStart.length) {
            return this.textBuffer.length;
        }
        return this.displayIndexToRawStart[displayIndex];
    }

    mapDisplayEndToRaw(displayIndex: number): number {
        if (displayIndex >= this.displayIndexToRawEnd.length) {
            return this.textBuffer.length;
        }
        return this.displayIndexToRawEnd[displayIndex];
    }

    private _cachedGlyphOrderBlob: Uint8Array | null = null;
    private _cachedGlyphOrder: string[] | null = null;

    private getCachedGlyphOrderForBlob(blob: Uint8Array): string[] | null {
        if (this._cachedGlyphOrderBlob === blob && this._cachedGlyphOrder) {
            return this._cachedGlyphOrder;
        }
        try {
            const matchingHbFont =
                blob === this.shapingFontBlob
                    ? this.shapingHbFont
                    : blob === this.fontBlob
                      ? this.hbFont
                      : null;
            const order =
                matchingHbFont?.glyphOrder?.() ?? get_glyph_order(blob);
            this._cachedGlyphOrderBlob = blob;
            this._cachedGlyphOrder = order;
            return order;
        } catch {
            return null;
        }
    }

    /**
     * Rebuild the current glyph-name buffer from the latest shaped glyph stream.
     */
    private rebuildGlyphNameBufferFromShapedGlyphs() {
        const shapingFontBlob = this.getActiveShapingFontBlob();
        if (!shapingFontBlob || !this.shapedGlyphs.length) {
            this.glyphNameBuffer = [];
            return;
        }

        const glyphOrder = this.getCachedGlyphOrderForBlob(shapingFontBlob);
        const names: string[] = [];

        for (let i = 0; i < this.shapedGlyphs.length; i++) {
            const glyph = this.shapedGlyphs[i];
            if (glyph.explicitGlyphName) {
                names.push(glyph.explicitGlyphName);
                continue;
            }

            if (!Number.isFinite(glyph.g)) {
                continue;
            }

            try {
                const name = glyphOrder
                    ? glyphOrder[glyph.g]
                    : get_glyph_name(shapingFontBlob, glyph.g);
                names.push(
                    !name || name === '.notdef'
                        ? (this.sourceNameForNotdefGlyph(glyph) ?? '.notdef')
                        : name
                );
            } catch (error) {
                console.warn(
                    '[TextRun]',
                    `Failed to resolve glyph name for gid ${glyph.g}:`,
                    error
                );
            }
        }

        this.glyphNameBuffer = names;
    }

    /**
     * Rebuild the name→GID map from the current editing font bytes.
     * Called when the editing font is reloaded.
     */
    rebuildEditingFontNameToGid() {
        this.editingFontNameToGid.clear();
        if (!this.fontBlob) {
            console.log('rebuildEditingFontNameToGid: no fontBlob, skipping');
            return;
        }
        try {
            const glyphOrder =
                this.hbFont?.glyphOrder?.() ??
                this.getCachedGlyphOrderForBlob(this.fontBlob);
            if (!glyphOrder) return;
            for (let gid = 0; gid < glyphOrder.length; gid++) {
                this.editingFontNameToGid.set(glyphOrder[gid], gid);
            }
            console.log(
                `Built editing font name→GID map: ${glyphOrder.length} glyphs, sample:`,
                Array.from(this.editingFontNameToGid.entries()).slice(0, 10)
            );
        } catch (e) {
            console.error('Failed to build editing font name→GID map:', e);
        }
    }

    /**
     * Stage 2: Shape text with editing font using BiDi-aware run processing.
     * Splits text into BiDi runs, shapes each separately, then reorders into visual order.
     * This ensures correct rendering of mixed LTR/RTL text.
     */
    shapeStage2WithBiDiRuns() {
        if (!this.hbFont || !this.hb) {
            console.log('Stage 2: skipped (no hbFont or hb)');
            this.shapedGlyphs = [];
            this.buildClusterMap();
            this.updateCursorVisualPosition();
            return;
        }

        if (Object.keys(this.axesManager.variationSettings).length > 0) {
            this.hbFont.setVariations(this.axesManager.variationSettings);
        }

        this.buildDisplayTextMapping();
        this.shapeLines(this.hbFont);
        this.applyCompositionSelectionHold();
        console.log('Stage 2 shaped glyphs:', this.shapedGlyphs.length);
    }

    isWhitespaceCharacter(char: string): boolean {
        return /\s/.test(char);
    }

    isEscapedSlashAt(text: string, index: number): boolean {
        return (
            index >= 0 &&
            index < text.length - 1 &&
            text[index] === '/' &&
            text[index + 1] === '/'
        );
    }

    isEscapedDisplaySlashAt(displayIndex: number): boolean {
        if (
            displayIndex < 0 ||
            displayIndex >= this.displayIndexToRawStart.length
        ) {
            return false;
        }

        const rawStart = this.displayIndexToRawStart[displayIndex];
        const rawEnd = this.displayIndexToRawEnd[displayIndex];

        if (rawEnd - rawStart < 2) {
            return false;
        }

        return this.isEscapedSlashAt(this.textBuffer || '', rawStart);
    }

    isEscapedSlashRange(start: number, end: number): boolean {
        if (!this.textBuffer) {
            return false;
        }
        return (
            end - start === 2 && this.isEscapedSlashAt(this.textBuffer, start)
        );
    }

    private findEscapedSlashAt(
        cursorPosition: number,
        inclusiveEnd: boolean
    ): { start: number; end: number } | null {
        const text = this.textBuffer || '';
        for (let i = 0; i < text.length - 1; i++) {
            if (!this.isEscapedSlashAt(text, i)) {
                continue;
            }
            const start = i;
            const end = i + 2;
            if (
                inclusiveEnd
                    ? cursorPosition > start && cursorPosition <= end
                    : cursorPosition >= start && cursorPosition < end
            ) {
                return { start, end };
            }
        }
        return null;
    }

    findEscapedSlashForBackspace(
        cursorPosition: number
    ): { start: number; end: number } | null {
        return this.findEscapedSlashAt(cursorPosition, true);
    }

    findEscapedSlashForDelete(
        cursorPosition: number
    ): { start: number; end: number } | null {
        return this.findEscapedSlashAt(cursorPosition, false);
    }

    parseExplicitGlyphTokens(
        previousTokens: ExplicitGlyphToken[] = []
    ): ExplicitGlyphToken[] {
        const tokens: ExplicitGlyphToken[] = [];
        const text = this.displayTextBuffer || '';
        const fontModel = window.currentFontModel;

        if (!text || !fontModel) {
            return tokens;
        }

        const previousTokenByStart = new Map<number, ExplicitGlyphToken>();
        for (const token of previousTokens) {
            previousTokenByStart.set(token.start, token);
        }

        let i = 0;
        while (i < text.length) {
            // A display slash generated from raw "//" is always literal and must
            // never start explicit glyph token parsing.
            if (this.isEscapedDisplaySlashAt(i)) {
                i++;
                continue;
            }

            if (text[i] !== '/') {
                i++;
                continue;
            }

            const start = this.mapDisplayStartToRaw(i);

            const previousToken = previousTokenByStart.get(start);
            if (
                previousToken &&
                this.shouldPreserveAppendedTokenBoundary(
                    previousToken,
                    fontModel
                )
            ) {
                tokens.push(previousToken);
                while (
                    i < text.length &&
                    this.mapDisplayStartToRaw(i) < previousToken.end
                ) {
                    i++;
                }
                continue;
            }

            const nameStart = i + 1;
            let cursor = nameStart;

            while (
                cursor < text.length &&
                text[cursor] !== '/' &&
                !this.isWhitespaceCharacter(text[cursor])
            ) {
                cursor++;
            }

            const name = text.slice(nameStart, cursor);
            if (!name) {
                i = start + 1;
                continue;
            }

            const terminator = cursor < text.length ? text[cursor] : '';
            const hasSlashTerminator = terminator === '/';
            const hasWhitespaceTerminator =
                terminator !== '' && this.isWhitespaceCharacter(terminator);
            const hasEolTerminator = terminator === '';

            // Explicit names are only valid when terminated by slash (next explicit token)
            // or by whitespace (which ends the explicit-token sequence and is not rendered),
            // or by end-of-line.
            if (
                !hasSlashTerminator &&
                !hasWhitespaceTerminator &&
                !hasEolTerminator
            ) {
                i = start + 1;
                continue;
            }

            if (!this.hasKnownGlyphName(fontModel, name)) {
                i = start + 1;
                continue;
            }

            let end = this.mapDisplayStartToRaw(cursor);
            if (hasWhitespaceTerminator) {
                end = this.mapDisplayEndToRaw(cursor);
            } else if (hasEolTerminator) {
                end = this.textBuffer.length;
            }
            tokens.push({ name, start, end });

            if (hasWhitespaceTerminator) {
                i = end;
            } else {
                i = cursor;
            }
        }

        return tokens;
    }

    private hasKnownGlyphName(fontModel: any, name: string): boolean {
        return typeof fontModel._hasKnownGlyphName === 'function'
            ? fontModel._hasKnownGlyphName(name)
            : Boolean(fontModel.findGlyph(name));
    }

    shouldPreserveAppendedTokenBoundary(
        token: ExplicitGlyphToken,
        fontModel: any
    ): boolean {
        const text = this.textBuffer || '';

        if (token.end <= token.start || token.end >= text.length) {
            return false;
        }

        const expectedTokenText = `/${token.name}`;
        if (text.slice(token.start, token.end) !== expectedTokenText) {
            return false;
        }

        // The token itself must still resolve to a glyph (resident or unhydrated sparse catalog).
        if (!this.hasKnownGlyphName(fontModel, token.name)) {
            return false;
        }

        const nextChar = text[token.end];
        if (!nextChar) {
            return false;
        }

        // Preserve boundaries when a previously valid EOL token gets text appended.
        // This keeps the token stable and treats appended text as regular text.
        return nextChar !== '/';
    }

    private findExplicitGlyphTokenAt(
        position: number,
        inclusiveEnd: boolean
    ): ExplicitGlyphToken | null {
        for (const token of this.explicitGlyphTokens) {
            if (
                inclusiveEnd
                    ? position > token.start && position <= token.end
                    : position >= token.start && position < token.end
            ) {
                return token;
            }
        }
        return null;
    }

    findExplicitGlyphTokenForBackspace(
        cursorPosition: number
    ): ExplicitGlyphToken | null {
        return this.findExplicitGlyphTokenAt(cursorPosition, true);
    }

    findExplicitGlyphTokenForDelete(
        cursorPosition: number
    ): ExplicitGlyphToken | null {
        return this.findExplicitGlyphTokenAt(cursorPosition, false);
    }

    findExplicitGlyphTokenByCluster(
        cluster: number
    ): ExplicitGlyphToken | null {
        return this.findExplicitGlyphTokenAt(cluster, false);
    }

    getCurrentVariationLocationSnapshot(): import('../locations').UserspaceLocation {
        const location: import('../locations').UserspaceLocation = {};
        const settings = this.axesManager?.variationSettings || {};
        const keys = Object.keys(settings).sort();

        for (const key of keys) {
            location[key] = settings[key];
        }

        return location;
    }

    serializeVariationLocation(
        location: import('../locations').UserspaceLocation
    ): string {
        const keys = Object.keys(location).sort();
        const normalized: Record<string, number> = {};
        for (const key of keys) {
            normalized[key] = Number(location[key]);
        }
        return JSON.stringify(normalized);
    }

    getCurrentVariationLocationKey(): string {
        return this.serializeVariationLocation(
            this.getCurrentVariationLocationSnapshot()
        );
    }

    makeExplicitGlyphCacheKey(glyphName: string, locationKey: string): string {
        return `${glyphName}|${locationKey}`;
    }

    getCachedExplicitGlyphOutline(
        glyphName: string
    ): ExplicitGlyphOutlineData | null {
        const key = this.makeExplicitGlyphCacheKey(
            glyphName,
            this.getCurrentVariationLocationKey()
        );
        const cached = this.explicitGlyphOutlineCache.get(key);
        if (!cached) return null;
        // PM-3: Refresh LRU recency on hit.
        this.explicitGlyphOutlineCache.delete(key);
        this.explicitGlyphOutlineCache.set(key, cached);
        return cached;
    }

    private setCachedExplicitGlyphOutline(
        cacheKey: string,
        outline: ExplicitGlyphOutlineData,
        isSameLocation: boolean
    ): void {
        if (
            !isSameLocation &&
            !this.explicitGlyphOutlineCache.has(cacheKey) &&
            this.explicitGlyphOutlineCache.size >=
                MAX_EXPLICIT_GLYPH_OUTLINE_CACHE
        ) {
            return;
        }
        if (this.explicitGlyphOutlineCache.has(cacheKey)) {
            this.explicitGlyphOutlineCache.delete(cacheKey);
        }
        this.explicitGlyphOutlineCache.set(cacheKey, outline);
        while (
            this.explicitGlyphOutlineCache.size >
            MAX_EXPLICIT_GLYPH_OUTLINE_CACHE
        ) {
            const oldestKey = this.explicitGlyphOutlineCache
                .keys()
                .next().value;
            if (oldestKey === undefined) break;
            this.explicitGlyphOutlineCache.delete(oldestKey);
        }
    }

    getCachedExplicitGlyphAdvance(glyphName: string): number | null {
        const outline = this.getCachedExplicitGlyphOutline(glyphName);
        if (outline && typeof outline.width === 'number') {
            return outline.width;
        }
        return null;
    }

    refreshGlyphAdvanceDeltasLive(
        glyphAdvanceDeltas: Record<string, number>,
        options: { render?: boolean } = {}
    ): boolean {
        const glyphAdvances: Record<string, number> = {};

        for (const [glyphName, advanceDelta] of Object.entries(
            glyphAdvanceDeltas
        )) {
            if (
                !Number.isFinite(advanceDelta) ||
                Math.abs(advanceDelta) <= 0.01
            ) {
                continue;
            }

            const intrinsicAdvance = this.intrinsicGlyphAdvances.get(glyphName);
            if (
                typeof intrinsicAdvance !== 'number' ||
                !Number.isFinite(intrinsicAdvance)
            ) {
                continue;
            }

            glyphAdvances[glyphName] = intrinsicAdvance + advanceDelta;
        }

        if (Object.keys(glyphAdvances).length === 0) {
            return false;
        }

        return this.refreshGlyphAdvancesLive(glyphAdvances, options);
    }

    refreshGlyphAdvancesLive(
        glyphAdvances: Record<string, number>,
        options: { render?: boolean } = {}
    ): boolean {
        recordLiveTextDiagnostic('text.advance-refresh.requested', this, {
            glyphAdvances: { ...glyphAdvances },
            render: options.render !== false
        });
        if (!this.shapedGlyphs || this.shapedGlyphs.length === 0) {
            return false;
        }

        let metricsChanged = false;
        const advanceDeltas = new Map<string, number>();

        for (const [glyphName, nextAdvance] of Object.entries(glyphAdvances)) {
            if (!Number.isFinite(nextAdvance)) {
                continue;
            }

            const previousIntrinsicAdvance =
                this.intrinsicGlyphAdvances.get(glyphName);
            if (
                previousIntrinsicAdvance === undefined ||
                !Number.isFinite(previousIntrinsicAdvance)
            ) {
                continue;
            }

            const advanceDelta = nextAdvance - previousIntrinsicAdvance;
            if (Math.abs(advanceDelta) <= 0.01) {
                continue;
            }

            advanceDeltas.set(glyphName, advanceDelta);
            this.intrinsicGlyphAdvances.set(glyphName, nextAdvance);
        }

        if (advanceDeltas.size === 0) {
            return false;
        }

        for (
            let glyphIndex = 0;
            glyphIndex < this.shapedGlyphs.length;
            glyphIndex++
        ) {
            const glyph = this.shapedGlyphs[glyphIndex];
            const glyphName =
                glyph.explicitGlyphName || this.glyphNameBuffer[glyphIndex];

            if (!glyphName) {
                continue;
            }

            const advanceDelta = advanceDeltas.get(glyphName);
            if (advanceDelta === undefined || !Number.isFinite(advanceDelta)) {
                continue;
            }

            glyph.ax = (glyph.ax || 0) + advanceDelta;
            metricsChanged = true;
        }

        if (!metricsChanged) {
            return false;
        }

        recordLiveTextDiagnostic('text.advance-refresh.applied', this, {
            glyphAdvances: { ...glyphAdvances },
            advanceDeltas: Object.fromEntries(advanceDeltas),
            render: options.render !== false
        });

        this.buildClusterMap();
        this.updateCursorVisualPosition();
        if (options.render !== false) {
            this.call('render');
        }
        return true;
    }

    async prefetchExplicitGlyphOutlinesForCurrentState() {
        if (!this.shapedGlyphs || this.shapedGlyphs.length === 0) {
            return;
        }

        // Drag-time editing compiles share the same worker as explicit-token
        // outline prefetch. Let the live editing compile win and refill any
        // missing token outlines after the drag settles.
        if (window.glyphCanvas?.outlineEditor?.draggingSomething) {
            return;
        }

        const fontComp = (window as any).fontCompilation;
        if (!fontComp || typeof fontComp.sendMessage !== 'function') {
            return;
        }

        const locationSnapshot = this.getCurrentVariationLocationSnapshot();
        const locationKey = this.serializeVariationLocation(locationSnapshot);
        const requestGeneration = this.explicitGlyphOutlineGeneration;

        const glyphNamesToFetch = new Set<string>();
        for (const glyph of this.shapedGlyphs) {
            if (!glyph.explicitGlyphName) {
                continue;
            }

            // Only prefetch when explicit token isn't available in the current editing font subset.
            if (glyph.g !== 0) {
                continue;
            }

            const cacheKey = this.makeExplicitGlyphCacheKey(
                glyph.explicitGlyphName,
                locationKey
            );
            if (this.explicitGlyphOutlineCache.has(cacheKey)) {
                continue;
            }
            if (this.explicitGlyphOutlinePending.has(cacheKey)) {
                continue;
            }

            glyphNamesToFetch.add(glyph.explicitGlyphName);
        }

        if (!glyphNamesToFetch.size) {
            return;
        }

        const requestedNames = Array.from(glyphNamesToFetch);
        for (const glyphName of requestedNames) {
            this.explicitGlyphOutlinePending.add(
                this.makeExplicitGlyphCacheKey(glyphName, locationKey)
            );
        }

        try {
            const response = await fontComp.sendMessage({
                type: 'getGlyphOutlines',
                glyphNames: requestedNames,
                location: locationSnapshot,
                flattenComponents: true
            });

            if (response?.error) {
                console.warn(
                    '[TextRun]',
                    'Explicit glyph outline prefetch failed:',
                    response.error
                );
                return;
            }

            const outlines: ExplicitGlyphOutlineData[] = JSON.parse(
                response.outlinesJson || '[]'
            );

            if (this.explicitGlyphOutlineGeneration !== requestGeneration) {
                return;
            }

            const isSameLocation =
                this.getCurrentVariationLocationKey() === locationKey;
            for (const outline of outlines) {
                if (!outline?.name) {
                    continue;
                }
                const cacheKey = this.makeExplicitGlyphCacheKey(
                    outline.name,
                    locationKey
                );
                this.setCachedExplicitGlyphOutline(
                    cacheKey,
                    outline,
                    isSameLocation
                );
            }

            // Only attempt to patch the live shapedGlyphs widths
            // and trigger a re-render when the worker's location still
            // matches the current variation location — otherwise a newer
            // shapeText() pass will seed widths via synchronous Rust
            // interpolation.
            if (!isSameLocation) {
                return;
            }

            const requestedSet = new Set(requestedNames);
            let metricsChanged = false;
            let visibleTokenFound = false;

            for (const glyph of this.shapedGlyphs) {
                const explicitName = glyph.explicitGlyphName;
                if (!explicitName || !requestedSet.has(explicitName)) {
                    continue;
                }

                visibleTokenFound = true;

                if (glyph.g !== 0) {
                    continue;
                }

                const cached = this.explicitGlyphOutlineCache.get(
                    this.makeExplicitGlyphCacheKey(explicitName, locationKey)
                );
                if (!cached || typeof cached.width !== 'number') {
                    continue;
                }

                const previousAdvance = glyph.ax || 0;
                if (Math.abs(previousAdvance - cached.width) > 0.01) {
                    glyph.ax = cached.width;
                    this.intrinsicGlyphAdvances.set(explicitName, cached.width);
                    metricsChanged = true;
                }
            }

            if (metricsChanged) {
                this.buildClusterMap();
                this.updateCursorVisualPosition();
            }

            if (visibleTokenFound) {
                this.call('render');
            }
        } catch (error) {
            console.warn(
                '[TextRun]',
                'Error during explicit glyph outline prefetch:',
                error
            );
        } finally {
            for (const glyphName of requestedNames) {
                this.explicitGlyphOutlinePending.delete(
                    this.makeExplicitGlyphCacheKey(glyphName, locationKey)
                );
            }
        }
    }

    /**
     * Prefer the compiled editing font's variation-aware advance for explicit
     * /.name tokens that are present in the subset. This is what lets drawing /
     * station switch animation update `/A` spacing the same way typed glyphs do.
     * Display-string shaping of `/A` itself cannot be reused: HarfBuzz shapes
     * the slash and name characters, not the named glyph.
     */
    private resolveExplicitGlyphAdvanceFromBinaryFont(
        glyphName: string
    ): number | null {
        const gid = this.editingFontNameToGid.get(glyphName);
        if (gid === undefined || gid === 0) {
            return null;
        }

        const fonts = [this.hbFont, this.getActiveShapingFont()];
        for (const font of fonts) {
            if (!font || typeof font.glyphHAdvance !== 'function') {
                continue;
            }
            const advance = font.glyphHAdvance(gid);
            if (typeof advance === 'number' && Number.isFinite(advance)) {
                return advance;
            }
        }

        return null;
    }

    private resolveExplicitGlyphAdvanceFromModel(
        glyphName: string
    ): number | null {
        return this.resolveGlyphAdvanceFromModel(glyphName, {
            preferLiveDrawingData: true,
            tryMatchingDrawing: true
        });
    }

    estimateExplicitGlyphAdvance(glyphName: string): number {
        const binaryAdvance =
            this.resolveExplicitGlyphAdvanceFromBinaryFont(glyphName);
        if (binaryAdvance !== null) {
            return binaryAdvance;
        }

        const cachedAdvance = this.getCachedExplicitGlyphAdvance(glyphName);
        if (cachedAdvance !== null) {
            return cachedAdvance;
        }

        const modelAdvance =
            this.resolveExplicitGlyphAdvanceFromModel(glyphName);
        if (modelAdvance !== null) {
            return modelAdvance;
        }

        return 250;
    }

    buildExplicitTokenGlyph(token: ExplicitGlyphToken): ShapedGlyph {
        const gid = this.editingFontNameToGid.get(token.name);
        return {
            dx: 0,
            dy: 0,
            ax: this.estimateExplicitGlyphAdvance(token.name),
            ay: 0,
            cl: token.start,
            g: gid ?? 0,
            explicitGlyphName: token.name,
            explicitTokenStart: token.start,
            explicitTokenEnd: token.end
        };
    }

    mergeExplicitGlyphTokensIntoShapedGlyphs(
        shapedGlyphs: ShapedGlyph[]
    ): ShapedGlyph[] {
        if (!this.explicitGlyphTokens.length) {
            return shapedGlyphs;
        }

        const merged: ShapedGlyph[] = [];
        const emittedTokenStarts = new Set<number>();

        for (const glyph of shapedGlyphs) {
            const cluster = glyph.cl || 0;
            const token = this.findExplicitGlyphTokenByCluster(cluster);

            if (!token) {
                merged.push(glyph);
                continue;
            }

            if (!emittedTokenStarts.has(token.start)) {
                merged.push(this.buildExplicitTokenGlyph(token));
                emittedTokenStarts.add(token.start);
            }
        }

        // Handle tokens that produced no clusters in the shaped stream
        for (const token of this.explicitGlyphTokens) {
            if (emittedTokenStarts.has(token.start)) {
                continue;
            }

            const tokenGlyph = this.buildExplicitTokenGlyph(token);
            let insertionIndex = merged.findIndex(
                (glyph) => (glyph.cl || 0) > token.start
            );
            if (insertionIndex < 0) {
                insertionIndex = merged.length;
            }
            merged.splice(insertionIndex, 0, tokenGlyph);
        }

        return merged;
    }

    displayRangeForRawRange(
        rawStart: number,
        rawEnd: number
    ): { start: number; end: number } {
        const starts = this.displayIndexToRawStart;
        const len = starts.length;
        if (len === 0 || rawStart >= rawEnd) {
            return { start: len, end: len };
        }
        // Binary search lower bound for rawStart (starts is non-decreasing)
        let lo = 0;
        let hi = len;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (starts[mid] < rawStart) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        const firstIdx = lo;
        if (firstIdx >= len || starts[firstIdx] >= rawEnd) {
            return { start: len, end: len };
        }
        // Binary search lower bound for rawEnd
        lo = firstIdx;
        hi = len;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (starts[mid] < rawEnd) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return { start: firstIdx, end: lo };
    }

    applyMultilineLayout() {
        let result = layoutParagraphsToVisualLines(
            this.textBuffer || '',
            this.shapedGlyphs,
            {
                paragraphWidth: this.paragraphWidth,
                paragraphOriginX: this.paragraphOriginX,
                usedLineHeight: this.getUsedLineHeight(),
                align: this.textAlign,
                isPositionRTL: (pos) => this.isPositionRTL(pos)
            }
        );
        let appliedDefaultPasteWidth = false;
        if (
            this.pendingApplyDefaultPasteWidth &&
            this.paragraphWidth === null &&
            this.shapedGlyphs.length > 0
        ) {
            if (!this.isAwaitingPasteCompile()) {
                this.pendingApplyDefaultPasteWidth = false;
                const defaultWidth = defaultPasteParagraphWidthForUpm(
                    window.currentFontModel?.upm
                );
                if (result.naturalMaxWidth > defaultWidth) {
                    this.paragraphWidth = defaultWidth;
                    appliedDefaultPasteWidth = true;
                    result = layoutParagraphsToVisualLines(
                        this.textBuffer || '',
                        this.shapedGlyphs,
                        {
                            paragraphWidth: this.paragraphWidth,
                            paragraphOriginX: this.paragraphOriginX,
                            usedLineHeight: this.getUsedLineHeight(),
                            align: this.textAlign,
                            isPositionRTL: (pos) => this.isPositionRTL(pos)
                        }
                    );
                }
            }
        }
        this.visualLines = result.visualLines;
        this.paragraphLayouts = result.paragraphs;
        this.columnWidth = result.columnWidth;
        if (appliedDefaultPasteWidth) {
            this.call('layoutchanged');
        }
    }

    shapeLines(hbFont: any) {
        const { glyphs: allGlyphs, bidiRuns: allBidiRuns } =
            this.shapeLineGlyphs(hbFont);

        this.shapedGlyphs =
            this.mergeExplicitGlyphTokensIntoShapedGlyphs(allGlyphs);
        for (const glyph of this.shapedGlyphs) {
            if (glyph.paragraphIndex === undefined) {
                const paraIndex = lineRangeAt(
                    this.textBuffer || '',
                    glyph.cl || 0
                ).lineIndex;
                glyph.paragraphIndex = paraIndex;
                if (glyph.lineIndex === undefined) {
                    glyph.lineIndex = paraIndex;
                }
            }
        }
        this.bidiRuns = allBidiRuns;
        this.rebuildGlyphNameBufferFromShapedGlyphs();
        this.applyMultilineLayout();
        this.buildClusterMap();
        this.updateCursorVisualPosition();
    }

    /**
     * Shape every line of the current text with `hbFont`, in visual order,
     * with clusters as raw text indices. Sets the BiDi embedding levels.
     */
    private shapeLineGlyphs(hbFont: any): {
        glyphs: ShapedGlyph[];
        bidiRuns: any[];
    } {
        const lines = splitTextLines(this.textBuffer || '');
        const allGlyphs: ShapedGlyph[] = [];
        const allBidiRuns: any[] = [];
        this.embeddingLevels = {
            levels: new Array(this.displayTextBuffer.length).fill(0)
        };

        for (const line of lines) {
            const displayRange = this.displayRangeForRawRange(
                line.start,
                line.end
            );
            const lineGlyphs = this.bidi
                ? this.shapeDisplaySliceWithBidi(
                      hbFont,
                      displayRange.start,
                      displayRange.end,
                      allBidiRuns
                  )
                : this.shapeDisplaySliceSimple(
                      hbFont,
                      displayRange.start,
                      displayRange.end
                  );
            for (const glyph of lineGlyphs) {
                glyph.paragraphIndex = line.lineIndex;
                glyph.lineIndex = line.lineIndex;
            }
            allGlyphs.push(...lineGlyphs);
        }
        return { glyphs: allGlyphs, bidiRuns: allBidiRuns };
    }

    private shapeTextWithHarfBuzz(
        hbFont: any,
        text: string,
        features: any,
        direction?: string
    ): ShapedGlyph[] {
        const buffer = this.hb.createBuffer();
        buffer.addText(text);
        if (direction) {
            buffer.setDirection(direction);
        }
        const shapingOptions =
            this.featuresManager?.getHarfBuzzShapingOptions?.();
        if (shapingOptions?.script && typeof buffer.setScript === 'function') {
            buffer.setScript(shapingOptions.script);
        }
        if (
            shapingOptions?.language &&
            typeof buffer.setLanguage === 'function'
        ) {
            buffer.setLanguage(shapingOptions.language);
        }
        buffer.guessSegmentProperties();
        if (features) {
            this.hb.shape(hbFont, buffer, features);
        } else {
            this.hb.shape(hbFont, buffer);
        }
        const glyphs = buffer.json() as ShapedGlyph[];
        buffer.destroy();
        return glyphs;
    }

    private getDisplaySliceText(
        displayStart: number,
        displayEnd: number
    ): string | null {
        const displayText = this.displayTextBuffer.slice(
            displayStart,
            displayEnd
        );
        return displayText || null;
    }

    shapeDisplaySliceSimple(
        hbFont: any,
        displayStart: number,
        displayEnd: number
    ): ShapedGlyph[] {
        const displayText = this.getDisplaySliceText(displayStart, displayEnd);
        if (!displayText) {
            return [];
        }

        const glyphs = this.shapeTextWithHarfBuzz(
            hbFont,
            displayText,
            this.featuresManager.getHarfBuzzFeatures()
        );
        for (const glyph of glyphs) {
            glyph.cl = this.mapDisplayStartToRaw(
                (glyph.cl || 0) + displayStart
            );
        }
        return glyphs;
    }

    shapeDisplaySliceWithBidi(
        hbFont: any,
        displayStart: number,
        displayEnd: number,
        allBidiRuns: any[]
    ): ShapedGlyph[] {
        const displayText = this.getDisplaySliceText(displayStart, displayEnd);
        if (!displayText) {
            return [];
        }

        const embedLevels = this.bidi.getEmbeddingLevels(displayText);
        for (let i = 0; i < embedLevels.levels.length; i++) {
            this.embeddingLevels.levels[displayStart + i] =
                embedLevels.levels[i];
        }

        const runs: any[] = [];
        let currentLevel = embedLevels.levels[0];
        let runStart = 0;
        for (let i = 1; i <= displayText.length; i++) {
            if (
                i === displayText.length ||
                embedLevels.levels[i] !== currentLevel
            ) {
                const runText = displayText.substring(runStart, i);
                const direction = currentLevel % 2 === 0 ? 'ltr' : 'rtl';
                const absoluteStart = displayStart + runStart;
                const absoluteEnd = displayStart + i;
                runs.push({
                    text: runText,
                    level: currentLevel,
                    direction: direction,
                    displayStart: absoluteStart,
                    displayEnd: absoluteEnd,
                    start: this.mapDisplayStartToRaw(absoluteStart),
                    end: this.mapDisplayStartToRaw(absoluteEnd)
                });
                if (i < displayText.length) {
                    currentLevel = embedLevels.levels[i];
                    runStart = i;
                }
            }
        }

        const features = this.featuresManager.getHarfBuzzFeatures();
        const shapedRuns: any[] = [];
        for (const run of runs) {
            const glyphs = this.shapeTextWithHarfBuzz(
                hbFont,
                run.text,
                features,
                run.direction
            );
            for (const glyph of glyphs) {
                glyph.cl = (glyph.cl || 0) + run.displayStart;
            }
            shapedRuns.push({
                ...run,
                glyphs
            });
        }

        // Pure single-run LTR fast path: HarfBuzz already emits glyphs in
        // visual order, so no BiDi reordering or cluster map is needed.
        if (shapedRuns.length === 1 && shapedRuns[0].level === 0) {
            const allGlyphs = shapedRuns[0].glyphs;
            for (let i = 0; i < allGlyphs.length; i++) {
                allGlyphs[i].cl = this.mapDisplayStartToRaw(
                    allGlyphs[i].cl || 0
                );
            }
            allBidiRuns.push(shapedRuns[0]);
            return allGlyphs;
        }

        const reorderedIndices = this.bidi.getReorderedIndices(
            displayText,
            embedLevels
        );
        const logicalPosToGlyphs = new Map<number, ShapedGlyph[]>();
        for (const run of shapedRuns) {
            for (const glyph of run.glyphs) {
                const clusterPos = glyph.cl || 0;
                let bucket = logicalPosToGlyphs.get(clusterPos);
                if (!bucket) {
                    bucket = [];
                    logicalPosToGlyphs.set(clusterPos, bucket);
                }
                bucket.push(glyph);
            }
        }

        const sortedClusterPositions = Array.from(
            logicalPosToGlyphs.keys()
        ).sort((a, b) => a - b);
        const clusterCount = sortedClusterPositions.length;

        const addedClusters = new Set<number>();
        const allGlyphs: ShapedGlyph[] = [];
        for (let r = 0; r < reorderedIndices.length; r++) {
            const charIdx = displayStart + reorderedIndices[r];
            // Largest clusterPos <= charIdx via binary search (O(log K))
            let lo = 0;
            let hi = clusterCount - 1;
            let found = -1;
            while (lo <= hi) {
                const mid = (lo + hi) >>> 1;
                if (sortedClusterPositions[mid] <= charIdx) {
                    found = mid;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            const clusterStart =
                found >= 0 ? sortedClusterPositions[found] : charIdx;
            if (!addedClusters.has(clusterStart)) {
                const bucket = logicalPosToGlyphs.get(clusterStart);
                if (bucket) {
                    for (let g = 0; g < bucket.length; g++) {
                        allGlyphs.push(bucket[g]);
                    }
                    addedClusters.add(clusterStart);
                }
            }
        }

        for (let i = 0; i < allGlyphs.length; i++) {
            allGlyphs[i].cl = this.mapDisplayStartToRaw(allGlyphs[i].cl || 0);
        }
        allBidiRuns.push(...shapedRuns);
        return allGlyphs;
    }

    _getGlyphPosition(glyphIndex: number) {
        return getShapedGlyphPosition(this.shapedGlyphs, glyphIndex);
    }

    computePrecedingAdvanceDelta(
        glyphAdvances: Record<string, number>
    ): number {
        if (
            !this.shapedGlyphs ||
            this.shapedGlyphs.length === 0 ||
            this.selectedGlyphIndex <= 0
        ) {
            return 0;
        }

        const selectedLine =
            this.shapedGlyphs[this.selectedGlyphIndex]?.lineIndex ?? 0;
        let delta = 0;
        const limit = Math.min(
            this.selectedGlyphIndex,
            this.shapedGlyphs.length
        );
        for (let i = 0; i < limit; i++) {
            const glyph = this.shapedGlyphs[i];
            if ((glyph.lineIndex ?? 0) !== selectedLine) {
                continue;
            }
            const name = glyph.explicitGlyphName || this.glyphNameBuffer[i];
            if (!name) continue;

            const newAdvance = glyphAdvances[name];
            if (!Number.isFinite(newAdvance)) continue;

            const previousIntrinsicAdvance =
                this.intrinsicGlyphAdvances.get(name) ?? (glyph.ax || 0);
            delta += newAdvance - previousIntrinsicAdvance;
        }
        return delta;
    }

    get selectedGlyph() {
        if (this.hasValidSelectedGlyph()) {
            return this.shapedGlyphs[this.selectedGlyphIndex];
        }
    }
}
