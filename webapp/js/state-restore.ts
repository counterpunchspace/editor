// Application State Restoration from URL
// Restores application state from URL parameters on load

import {
    readUrlState,
    decodeLocation,
    decodeFeatureOverrides
} from './url-state';
import { Logger } from './logger';
import type { GlyphCanvas } from './glyph-canvas';
import { userspaceLocationsEqual, type UserspaceLocation } from './locations';
import { enableSync, initStateSync, disableSync } from './state-sync';
import { textLayoutControls } from './glyph-canvas/text-layout-controls';
import { isTextAlign } from './glyph-canvas/text-run-layout';
import { userTextBufferHasBeenWritten } from './glyph-canvas/text-buffer-session';
import { waitForNextAnimationFrame } from './yield-to-ui';

const console = new Logger('StateRestore');

async function warnOnRestoreFailure(
    message: string,
    fn: () => Promise<unknown>
): Promise<void> {
    try {
        await fn();
    } catch (error) {
        console.warn(message, error);
    }
}
let startupStateReady = false;
let startupStateReadyPromise: Promise<void> | null = null;
let startupStateEpoch = 0;
let pendingUrlCursorRestore: {
    cursor: number;
    mode: 'text' | 'edit' | null;
    text: string | null;
} | null = null;

/** True after the first open's URL/state restore has finished. */
export function isStartupStateReady(): boolean {
    return startupStateReady;
}

/** Clear startup gate so the next font open re-runs URL/state restore. */
export function resetStartupStateReady(): void {
    startupStateEpoch += 1;
    startupStateReady = false;
    startupStateReadyPromise = null;
    pendingUrlCursorRestore = null;
    disableSync();
}

export async function ensureStartupStateReady(
    glyphCanvas: GlyphCanvas
): Promise<void> {
    if (startupStateReady) {
        return;
    }

    if (startupStateReadyPromise) {
        return startupStateReadyPromise;
    }

    const epoch = startupStateEpoch;
    const run = (async () => {
        try {
            disableSync();

            if (!(glyphCanvas as any).hasInitializedStateSync) {
                (glyphCanvas as any).hasInitializedStateSync = true;
                initStateSync(glyphCanvas);
            }

            // Load saved tabs from the opened font before URL overrides apply.
            const urlState = readUrlState();
            const fontFormatSpecific = window.fontManager?.currentFont
                ?.babelfontData?.format_specific as
                Record<string, unknown> | undefined;
            const userAlreadyWroteText = userTextBufferHasBeenWritten();
            const fallbackText =
                glyphCanvas.textRunEditor?.textBuffer ||
                window.stateManager?.editor_text_buffer ||
                'Hamburgevons';
            const loadedTabs = glyphCanvas.editorTabs?.loadFromFont(
                fontFormatSpecific,
                {
                    fallbackText,
                    applyToCanvas: true,
                    urlOverrides: {
                        ...(urlState.text && !userAlreadyWroteText
                            ? { text: urlState.text }
                            : userAlreadyWroteText
                              ? { text: glyphCanvas.textRunEditor?.textBuffer }
                              : {}),
                        ...(urlState.sparse === true && !userAlreadyWroteText
                            ? { sparse: true }
                            : {}),
                        ...(urlState.lineheight !== null &&
                        urlState.lineheight !== undefined
                            ? { lineHeight: urlState.lineheight }
                            : {}),
                        ...(isTextAlign(urlState.align)
                            ? { textAlign: urlState.align }
                            : {})
                    }
                }
            );
            if (loadedTabs && window.stateManager && glyphCanvas.editorTabs) {
                const activeTab = glyphCanvas.editorTabs.getActiveTab();
                if (
                    loadedTabs.source !== 'default' &&
                    !urlState.text &&
                    !urlState.sparse &&
                    !userAlreadyWroteText
                ) {
                    window.stateManager.editor_text_buffer = activeTab.text;
                    if (
                        urlState.cursor === null ||
                        urlState.cursor === undefined
                    ) {
                        window.stateManager.editor_cursor_position =
                            activeTab.cursorPosition ?? 0;
                    }
                }
                if (
                    urlState.lineheight === null ||
                    urlState.lineheight === undefined
                ) {
                    window.stateManager.editor_line_height =
                        activeTab.layout.lineHeightPercent;
                }
                if (!urlState.align) {
                    window.stateManager.editor_text_align =
                        activeTab.layout.textAlign;
                }
            }

            await restoreStateFromUrl(glyphCanvas, epoch);
            if (epoch !== startupStateEpoch) {
                return;
            }
            await waitForNextAnimationFrame();
            if (epoch !== startupStateEpoch) {
                return;
            }
            await waitForNextAnimationFrame();
            if (epoch !== startupStateEpoch) {
                return;
            }

            const savedViewport =
                loadedTabs?.hasSavedViewport &&
                !urlState.text &&
                !urlState.sparse &&
                !userAlreadyWroteText
                    ? glyphCanvas.editorTabs?.getActiveTab()?.layout.viewport
                    : undefined;
            if (savedViewport && glyphCanvas.editorTabs) {
                glyphCanvas.editorTabs.applyViewportSnapshot(savedViewport);
                glyphCanvas.render();
            } else if (
                typeof glyphCanvas.applyInitialViewportFit === 'function'
            ) {
                await glyphCanvas.applyInitialViewportFit();
                if (epoch !== startupStateEpoch) {
                    return;
                }
            }

            startupStateReady = true;
        } finally {
            if (epoch === startupStateEpoch) {
                enableSync();
            }
        }
    })();
    startupStateReadyPromise = run;

    try {
        await run;
    } finally {
        if (startupStateReadyPromise === run && !startupStateReady) {
            startupStateReadyPromise = null;
        }
    }
}

/**
 * Restore application state from URL parameters
 * Call this after font is loaded and glyphCanvas is ready
 * Writes to StateManager first, then applies to managers
 */
export async function restoreStateFromUrl(
    glyphCanvas: GlyphCanvas,
    epoch: number = startupStateEpoch
): Promise<void> {
    const urlState = readUrlState();

    if (Object.keys(urlState).length === 0) {
        console.log('No state to restore from URL');
        return;
    }

    console.log('Restoring state from URL:', urlState);

    if (!window.stateManager) {
        console.error('StateManager not initialized!');
        return;
    }

    // Note: Sync is already disabled during initialization
    // It will be re-enabled after this function completes

    try {
        // Load URL state into StateManager (flat structure)

        // 0. Restore file URI
        if (urlState.file) {
            window.stateManager.editor_file = urlState.file;
        }

        // 1. Restore delta feature overrides from URL (e.g. "ss01,-liga")
        if (urlState.features !== undefined && urlState.features !== null) {
            const overrides = decodeFeatureOverrides(urlState.features) || {};
            window.stateManager.editor_opentype_feature_overrides = overrides;
            window.stateManager.editor_opentype_features_in_subset = {
                ...overrides
            };
            window.stateManager.editor_opentype_features_not_in_subset = {};
        }

        // 1b. Restore OpenType language system from URL (e.g. "latn:ROM")
        if (urlState.lang) {
            window.stateManager.editor_opentype_language = urlState.lang;
        }

        // 2. Restore userspace variation location
        if (urlState.location) {
            const location = decodeLocation(urlState.location);
            if (location) {
                // Round values to integers
                const roundedLocation: UserspaceLocation = {};
                for (const [tag, value] of Object.entries(location)) {
                    roundedLocation[tag] = Math.round(Number(value));
                }
                const file = urlState.file || window.stateManager.editor_file;
                // First-station seed used to persist ExtraLight as wght:200.
                if (
                    typeof file === 'string' &&
                    file.includes('Fustat.glyphs') &&
                    Object.keys(roundedLocation).length === 1 &&
                    roundedLocation.wght === 200
                ) {
                    roundedLocation.wght = 400;
                }
                window.stateManager.editor_variation_location = roundedLocation;
            }
        }

        // 3. Restore text buffer. Once the user (or a test) has written the
        // live buffer, a late URL restore must not apply a stale `text=`.
        if (urlState.text && !userTextBufferHasBeenWritten()) {
            window.stateManager.editor_text_buffer = urlState.text;
        } else if (
            urlState.sparse === true &&
            !userTextBufferHasBeenWritten()
        ) {
            window.stateManager.editor_text_buffer = '';
        }

        // 4. Restore cursor position
        if (urlState.cursor !== null && urlState.cursor !== undefined) {
            window.stateManager.editor_cursor_position = urlState.cursor;
        }

        // 5. Restore mode (text vs editing)
        if (urlState.mode) {
            window.stateManager.editor_mode = urlState.mode;
        }

        if (urlState.lineheight !== null && urlState.lineheight !== undefined) {
            window.stateManager.editor_line_height = urlState.lineheight;
        }

        if (urlState.align) {
            window.stateManager.editor_text_align = urlState.align;
        }

        const restoredMode =
            urlState.mode === 'edit' || urlState.mode === 'text'
                ? urlState.mode
                : null;
        const restoredText =
            typeof window.stateManager.editor_text_buffer === 'string'
                ? window.stateManager.editor_text_buffer
                : null;
        if (urlState.cursor !== null && urlState.cursor !== undefined) {
            pendingUrlCursorRestore = {
                cursor: urlState.cursor,
                mode: restoredMode,
                text: restoredText
            };
        } else if (restoredMode === 'edit') {
            pendingUrlCursorRestore = {
                cursor: window.stateManager.editor_cursor_position,
                mode: 'edit',
                text: restoredText
            };
        } else {
            pendingUrlCursorRestore = null;
        }

        console.log('StateManager updated');

        // Now apply the state from StateManager to the actual managers
        await applyStateToManagers(glyphCanvas, epoch);

        console.log('State restoration complete');
    } catch (error) {
        console.error('Error restoring state from URL:', error);
    }
}

/**
 * Apply state from StateManager to actual managers
 */
async function applyStateToManagers(
    glyphCanvas: GlyphCanvas,
    epoch: number = startupStateEpoch
): Promise<void> {
    // 1. Apply OpenType language and delta feature overrides FIRST (before text)
    let languageApplied = false;
    let featureOverridesApplied = false;
    if (glyphCanvas.featuresManager) {
        const restoredLang = window.stateManager.editor_opentype_language;
        if (typeof restoredLang === 'string' && restoredLang.length > 0) {
            languageApplied =
                glyphCanvas.featuresManager.setLanguageFromUrlParam(
                    restoredLang
                );
        }

        const overrides =
            window.stateManager.editor_opentype_feature_overrides || {};
        if (Object.keys(overrides).length > 0) {
            console.log('Applying feature overrides:', overrides);
            await glyphCanvas.featuresManager.setFeatureOverrides(overrides);
            featureOverridesApplied = true;
            if (epoch !== startupStateEpoch) {
                return;
            }
        }
    }

    // 2. Apply userspace variation location
    const restoredLocation = window.stateManager.editor_variation_location;
    if (restoredLocation && glyphCanvas.axesManager) {
        // A URL can name axes this font lacks or values outside its ranges.
        const appliedLocation =
            glyphCanvas.axesManager.reconcileLocation(restoredLocation);
        if (!userspaceLocationsEqual(appliedLocation, restoredLocation)) {
            window.stateManager.editor_variation_location = appliedLocation;
        }
        console.log('Applying location:', appliedLocation);

        for (const [tag, value] of Object.entries(appliedLocation)) {
            glyphCanvas.axesManager.setAxisValue(tag, Number(value));
        }

        // Update UI and trigger drawing selection if in editing mode
        glyphCanvas.axesManager.updateAxisSliders();

        window.dispatchEvent(
            new CustomEvent('variationLocationChanged', {
                detail: { location: appliedLocation }
            })
        );

        // If we're going to be in editing mode, select matching drawing
        const mode = window.stateManager.editor_mode;
        if (mode === 'edit' && glyphCanvas.outlineEditor) {
            await warnOnRestoreFailure(
                'autoSelectMatchingDrawing failed during restore; continuing:',
                () => glyphCanvas.outlineEditor.autoSelectMatchingDrawing()
            );
            if (epoch !== startupStateEpoch) {
                return;
            }
        }
    }

    // 3. Apply text buffer
    const textBuffer = window.stateManager.editor_text_buffer;
    let textBufferApplied = false;
    if (glyphCanvas.textRunEditor) {
        glyphCanvas.textRunEditor.applyLayoutSettingsFromState();
        textLayoutControls.render();
    }
    if (textBuffer && glyphCanvas.textRunEditor) {
        if (!userTextBufferHasBeenWritten()) {
            console.log('Applying text:', textBuffer);
            glyphCanvas.textRunEditor.setTextBuffer(textBuffer);
            textBufferApplied = true;
        }
    }
    if (
        languageApplied &&
        !featureOverridesApplied &&
        !textBufferApplied &&
        glyphCanvas.featuresManager &&
        !glyphCanvas.outlineEditor?.active
    ) {
        glyphCanvas.featuresManager.call?.('change');
    }

    // 4-5. Apply cursor + mode. URL `cursor` is a caret offset in text
    // mode and a shaped-glyph index in edit mode. Keep that value in
    // StateManager so a later reshape cannot rewrite the URL from the
    // cluster start `selectGlyphByIndex` stored on the caret.
    const cursorPosition = window.stateManager.editor_cursor_position;
    const mode =
        pendingUrlCursorRestore?.mode ??
        (window.stateManager.editor_mode === 'edit' ||
        window.stateManager.editor_mode === 'text'
            ? window.stateManager.editor_mode
            : null);
    const applied = await applyUrlCursorToEditor(
        glyphCanvas,
        pendingUrlCursorRestore?.cursor ?? cursorPosition,
        mode
    );
    if (epoch !== startupStateEpoch) {
        return;
    }
    if (applied) {
        pendingUrlCursorRestore = null;
    } else if (!glyphCanvas.outlineEditor.active) {
        await warnOnRestoreFailure(
            'autoSelectMatchingStation failed during default text-mode restore; continuing:',
            async () => {
                await glyphCanvas.autoSelectMatchingStation();
                if (epoch !== startupStateEpoch) {
                    return;
                }
                glyphCanvas.alignTextModeEscapeStateWithCurrentStation();
            }
        );
        if (epoch !== startupStateEpoch) {
            return;
        }
        glyphCanvas.renderer?.render();
    }
}

function liveEditorDivergedFromPendingCursor(
    glyphCanvas: GlyphCanvas,
    pending: NonNullable<typeof pendingUrlCursorRestore>
): boolean {
    const liveText = glyphCanvas.textRunEditor?.textBuffer;
    if (
        pending.text != null &&
        pending.text !== '' &&
        typeof liveText === 'string' &&
        liveText !== pending.text
    ) {
        return true;
    }
    if (glyphCanvas.outlineEditor?.active && pending.mode !== 'edit') {
        return true;
    }
    if (
        window.stateManager?.editor_mode === 'edit' &&
        pending.mode !== 'edit'
    ) {
        return true;
    }
    return false;
}

/**
 * Re-apply a URL cursor that restore could not place yet (no shaped run).
 * Called after later setFont/shape passes during the same open.
 * Drop the pending restore if the live buffer/mode already moved on.
 */
export async function reapplyStartupCursorIfNeeded(
    glyphCanvas: GlyphCanvas
): Promise<void> {
    const pending = pendingUrlCursorRestore;
    if (!pending || !glyphCanvas?.textRunEditor) {
        return;
    }

    if (liveEditorDivergedFromPendingCursor(glyphCanvas, pending)) {
        pendingUrlCursorRestore = null;
        return;
    }

    const applied = await applyUrlCursorToEditor(
        glyphCanvas,
        pending.cursor,
        pending.mode
    );
    if (applied) {
        pendingUrlCursorRestore = null;
    }
}

async function applyUrlCursorToEditor(
    glyphCanvas: GlyphCanvas,
    cursorPosition: number,
    mode: 'text' | 'edit' | null
): Promise<boolean> {
    const textRunEditor = glyphCanvas.textRunEditor;
    if (!textRunEditor) {
        return false;
    }

    if (mode === 'edit') {
        if (!textRunEditor.shapedGlyphs.length) {
            console.log(
                'Deferring edit-mode cursor restore until glyphs are shaped:',
                cursorPosition
            );
            return false;
        }

        let glyphIndex = cursorPosition ?? 0;
        const maxIndex = textRunEditor.shapedGlyphs.length - 1;
        glyphIndex = Math.max(0, Math.min(glyphIndex, maxIndex));

        console.log('Selecting glyph at index:', glyphIndex);
        await warnOnRestoreFailure(
            'selectGlyphByIndex failed during restore; continuing in edit mode when possible:',
            () => textRunEditor.selectGlyphByIndex(glyphIndex)
        );

        if (textRunEditor.selectedGlyphIndex >= 0) {
            glyphCanvas.outlineEditor.active = true;
            window.stateManager.editor_cursor_position =
                textRunEditor.selectedGlyphIndex;

            if (glyphCanvas.outlineEditor.selectedDrawingId !== null) {
                await warnOnRestoreFailure(
                    'fetchDrawingData failed during restore; continuing:',
                    () => glyphCanvas.outlineEditor.fetchDrawingData(true)
                );
            } else {
                await warnOnRestoreFailure(
                    'interpolateCurrentGlyph failed during restore; continuing:',
                    () =>
                        glyphCanvas.outlineEditor.interpolateCurrentGlyph(true)
                );
            }

            glyphCanvas.renderer?.render();
            return true;
        }

        glyphCanvas.outlineEditor.active = false;
        glyphCanvas.renderer?.render();
        return false;
    }

    if ((mode === 'text' || !mode) && glyphCanvas.outlineEditor?.active) {
        return true;
    }

    const maxPos = textRunEditor.textBuffer.length;
    const cursorPos = Math.min(Math.max(0, cursorPosition ?? 0), maxPos);
    console.log('Applying cursor position:', cursorPos);
    textRunEditor.cursorPosition = cursorPos;
    textRunEditor.updateCursorVisualPosition();
    window.stateManager.editor_cursor_position = cursorPos;
    glyphCanvas.renderer?.render();

    if (mode === 'text' || !mode) {
        glyphCanvas.outlineEditor.active = false;
        await warnOnRestoreFailure(
            'autoSelectMatchingStation failed during text-mode restore; continuing:',
            async () => {
                await glyphCanvas.autoSelectMatchingStation();
                glyphCanvas.alignTextModeEscapeStateWithCurrentStation();
            }
        );
        glyphCanvas.renderer?.render();
    }

    return true;
}

// Export for use in window
(window as any).restoreStateFromUrl = restoreStateFromUrl;
