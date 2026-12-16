import type { HistoryUndoSurface } from './change-log';
import { parseFeatureVariationGlyphName } from './babelfont-model';

export type UndoRedoContext = {
    rootGlyphName: string | undefined;
    undoGlyphName: string | undefined;
    undoDrawingId: string | null;
    historyTargetKey: string | null;
    surface: HistoryUndoSurface;
};

/** Last undo surface from a main editing view (editor / overview / font info). */
let lastMainUndoContext: UndoRedoContext | null = null;

/** Test helper — clears sticky main-view undo context. */
export function resetUndoRedoContextStickyState(): void {
    lastMainUndoContext = null;
}

export function isViewFocused(viewIdOrSelector: string): boolean {
    const id = viewIdOrSelector.startsWith('#')
        ? viewIdOrSelector.slice(1)
        : viewIdOrSelector;
    return (
        (
            document.getElementById(id) ?? document.querySelector(`#${id}`)
        )?.classList.contains('focused') ?? false
    );
}

/** Scripts, Konsole, and Assistant own the automation undo surface. */
export function isAutomationUndoViewFocused(): boolean {
    return (
        isViewFocused('#view-scripts') ||
        isViewFocused('#view-console') ||
        isViewFocused('#view-assistant')
    );
}

function isFontInfoFeaturesTabVisible(): boolean {
    const featuresTab = document.getElementById('fontinfo-features-content');
    return Boolean(featuresTab && featuresTab.style.display !== 'none');
}

function rememberMainUndoContext(context: UndoRedoContext): UndoRedoContext {
    lastMainUndoContext = context;
    return context;
}

function buildUndoContext(
    surface: HistoryUndoSurface,
    rootGlyphName: string | undefined,
    overrides?: Partial<
        Pick<
            UndoRedoContext,
            'undoGlyphName' | 'undoDrawingId' | 'historyTargetKey'
        >
    >
): UndoRedoContext {
    return {
        rootGlyphName,
        undoGlyphName: overrides?.undoGlyphName,
        undoDrawingId: overrides?.undoDrawingId ?? null,
        historyTargetKey: overrides?.historyTargetKey ?? null,
        surface
    };
}

function resolveFeatureOrFontContext(
    rootGlyphName: string | undefined
): UndoRedoContext {
    const featureKey = isFontInfoFeaturesTabVisible()
        ? window.fontInfoManager?.getHistoryScopeTarget?.()?.key
        : null;
    return rememberMainUndoContext(
        featureKey
            ? buildUndoContext('feature', rootGlyphName, {
                  historyTargetKey: featureKey
              })
            : buildUndoContext('font', rootGlyphName)
    );
}

/**
 * Undo / History reachability follows the focused editing surface.
 *
 * Main surfaces: glyph editor, overview, Font Info.
 * Automation surface: Scripts, Konsole, Assistant (Python / AI font edits).
 * Auxiliary panels such as History do not switch the surface — they keep the
 * last main-view context (not the automation surface).
 */
export function getUndoRedoContext(): UndoRedoContext {
    const oe = window.glyphCanvas?.outlineEditor;
    const parsedStack = oe?.active ? oe.parseGlyphStack() : [];
    const currentGlyphName =
        oe?.currentGlyphName ?? window.glyphCanvas?.getCurrentGlyphName?.();
    const rootGlyphName = parsedStack[0]?.glyphName ?? currentGlyphName;
    const rawFallbackUndoGlyphName =
        parsedStack[parsedStack.length - 1]?.glyphName ?? currentGlyphName;
    const fallbackUndoGlyphName =
        (rawFallbackUndoGlyphName
            ? parseFeatureVariationGlyphName(rawFallbackUndoGlyphName)?.baseName
            : undefined) ?? rawFallbackUndoGlyphName;
    const fallbackUndoDrawingId = oe?.selectedDrawingId ?? null;
    const rememberCanvasContext = (): UndoRedoContext =>
        rememberMainUndoContext(
            buildUndoContext('canvas', rootGlyphName, {
                undoGlyphName: fallbackUndoGlyphName,
                undoDrawingId: fallbackUndoDrawingId
            })
        );

    if (isViewFocused('#view-fontinfo')) {
        return resolveFeatureOrFontContext(rootGlyphName);
    }

    if (isViewFocused('#view-overview')) {
        return rememberMainUndoContext(
            buildUndoContext('overview', rootGlyphName)
        );
    }

    if (isViewFocused('#view-editor')) {
        // Editing View / canvas surface (outline mode or text mode): kerning
        // and other editor-owned font edits join via undoSurfaceAffinity;
        // drawing-origin edits for the active or caret glyph remain reachable
        // without inventing a fake drawing id.
        return rememberCanvasContext();
    }

    // Scripts / Konsole / Assistant: undo Python- and Assistant-sourced edits
    // regardless of derived font/glyph/drawing scope. Do not sticky this as the
    // main-view context — History keeps the last Editor/Overview/Font Info.
    if (isAutomationUndoViewFocused()) {
        return buildUndoContext('automation', rootGlyphName);
    }

    // History and other auxiliary panels: keep last main editing surface,
    // re-validating live canvas/feature targets so cleared glyphs or
    // switched/deleted features do not leave stale sticky targets.
    if (lastMainUndoContext) {
        if (lastMainUndoContext.surface === 'canvas') {
            return rememberCanvasContext();
        }
        if (lastMainUndoContext.surface === 'feature') {
            return resolveFeatureOrFontContext(rootGlyphName);
        }
        return lastMainUndoContext;
    }

    // Cold start with no main view focused yet.
    return buildUndoContext('font', rootGlyphName);
}

window.getUndoRedoContext = getUndoRedoContext;
