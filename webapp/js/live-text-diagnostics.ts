interface DiagnosticGlyph {
    index: number;
    name: string | null;
    ax: number;
    dx: number;
    cumulativeX: number;
}

export interface LiveTextDiagnosticEntry {
    sequence: number;
    timestamp: number;
    source: string;
    trace: string | null;
    text: string;
    selectedGlyphIndex: number;
    glyphs: DiagnosticGlyph[];
    totalAdvance: number;
    detail: Record<string, unknown>;
}

interface TextRunSnapshotSource {
    textBuffer?: string;
    selectedGlyphIndex?: number;
    shapedGlyphs?: Array<{
        ax?: number;
        dx?: number;
        explicitGlyphName?: string;
    }>;
    glyphNameBuffer?: string[];
}

const MAX_ENTRIES = 250;
const MAX_GLYPH_SNAPSHOT_COUNT = 120;

/** Capture the caller stack, excluding this recorder's implementation frames. */
function captureDiagnosticTrace(): string | null {
    const stack = new Error().stack;
    if (!stack) {
        return null;
    }

    return stack.split('\n').slice(2).join('\n');
}

function getDiagnosticsState(): Window['__liveTextDiagnostics'] | null {
    const diagnosticsAllowed =
        window.isDevelopment?.() || window.isTestMode?.() || window.isTest?.();
    if (!diagnosticsAllowed) {
        return null;
    }

    if (!window.__liveTextDiagnostics) {
        window.__liveTextDiagnostics = {
            enabled: true,
            entries: []
        };
    }

    return window.__liveTextDiagnostics?.enabled
        ? window.__liveTextDiagnostics
        : null;
}

/** Record a compact text-layout snapshot and caller trace when diagnostics are on. */
export function recordLiveTextDiagnostic(
    source: string,
    textRunEditor: TextRunSnapshotSource | null | undefined,
    detail: Record<string, unknown> = {}
): void {
    const state = getDiagnosticsState();
    if (!state) {
        return;
    }

    const shapedGlyphs = textRunEditor?.shapedGlyphs || [];
    const isTestEnv = Boolean(window.isTestMode?.() || window.isTest?.());
    // Avoid per-frame stack capture & large allocations during interactive
    // pan/zoom on long text runs in normal dev mode.
    if (
        !isTestEnv &&
        source === 'canvas.render' &&
        shapedGlyphs.length > MAX_GLYPH_SNAPSHOT_COUNT
    ) {
        return;
    }

    let cumulativeX = 0;
    const glyphLimit = isTestEnv
        ? shapedGlyphs.length
        : Math.min(shapedGlyphs.length, MAX_GLYPH_SNAPSHOT_COUNT);
    const glyphs: DiagnosticGlyph[] = new Array(glyphLimit);
    for (let index = 0; index < shapedGlyphs.length; index++) {
        const glyph = shapedGlyphs[index];
        const ax = Number.isFinite(glyph.ax) ? glyph.ax! : 0;
        if (index < glyphLimit) {
            glyphs[index] = {
                index,
                name:
                    glyph.explicitGlyphName ||
                    textRunEditor?.glyphNameBuffer?.[index] ||
                    null,
                ax,
                dx: Number.isFinite(glyph.dx) ? glyph.dx! : 0,
                cumulativeX
            };
        }
        cumulativeX += ax;
    }
    const entries = state.entries;
    const rawText = textRunEditor?.textBuffer || '';
    const entry: LiveTextDiagnosticEntry = {
        sequence: (entries[entries.length - 1]?.sequence || 0) + 1,
        timestamp: performance.now(),
        source,
        trace: captureDiagnosticTrace(),
        text:
            !isTestEnv && rawText.length > MAX_GLYPH_SNAPSHOT_COUNT
                ? rawText.slice(0, MAX_GLYPH_SNAPSHOT_COUNT)
                : rawText,
        selectedGlyphIndex: textRunEditor?.selectedGlyphIndex ?? -1,
        glyphs,
        totalAdvance: cumulativeX,
        detail
    };

    entries.push(entry);
    if (entries.length > MAX_ENTRIES) {
        entries.splice(0, entries.length - MAX_ENTRIES);
    }
    window.dispatchEvent(
        new CustomEvent('liveTextDiagnosticsRecorded', { detail: entry })
    );
}
