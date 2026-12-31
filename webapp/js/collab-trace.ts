/**
 * An opt-in record of how collaboration changed this window, for the cloud
 * fuzz and e2e specs: every remote update applied, every committed local
 * change, undo and redo, and every step of the collaborator-cascade preview,
 * with a short fingerprint of each drawing involved.
 *
 * Recording is off unless `window.__collabTrace` exists. The specs create it
 * before the app loads, in any build, staging included; nothing else does,
 * so a normal session pays one property check per event.
 */

import { decomposedAffineToAffine } from './glyph-path-geometry';

export interface CollabTraceEntry {
    sequence: number;
    /** `performance.now()` in milliseconds, rounded. */
    at: number;
    kind: string;
    /** Glyph names the event touched, for filtering. */
    glyphs: string[];
    detail: Record<string, unknown>;
}

export interface CollabTraceState {
    enabled: boolean;
    entries: CollabTraceEntry[];
    sequence?: number;
}

const MAX_ENTRIES = 1000;

function traceState(): CollabTraceState | null {
    const state =
        typeof window !== 'undefined' ? window.__collabTrace : undefined;
    return state?.enabled ? state : null;
}

export function isCollabTraceOn(): boolean {
    return traceState() !== null;
}

/** Record one event; a no-op unless the trace is on. */
export function recordCollabTrace(
    kind: string,
    glyphs: Iterable<string>,
    detail: Record<string, unknown> = {}
): void {
    const state = traceState();
    if (!state) {
        return;
    }
    state.sequence = (state.sequence ?? 0) + 1;
    state.entries.push({
        sequence: state.sequence,
        at: Math.round(performance.now()),
        kind,
        glyphs: [...new Set(glyphs)],
        detail
    });
    if (state.entries.length > MAX_ENTRIES) {
        state.entries.splice(0, state.entries.length - MAX_ENTRIES);
    }
}

export function hashString(text: string): string {
    // FNV-1a: enough to tell two drawings apart in a trace.
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

type CanonicalShape =
    | { reference: string; transform: number[] }
    | { closed: boolean; nodes: Array<[number, number, string, number]> };

/** A drawing reduced to what is drawn, independent of ids and defaults. */
export type CanonicalDrawing = {
    width: number | null;
    shapes: CanonicalShape[];
    anchors: Array<[string, number, number]>;
};

const round = (value: unknown): number =>
    typeof value === 'number' ? Math.round(value * 1000) / 1000 : NaN;

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function canonicalShape(
    shape: unknown,
    xOffset: number = 0
): CanonicalShape | null {
    const raw = asRecord(shape);
    if (!raw) {
        return null;
    }
    const record = asRecord(raw.Component) ?? asRecord(raw.Path) ?? raw;
    if (typeof record.reference === 'string') {
        const rawTransform = record.transform;
        const affine =
            Array.isArray(rawTransform) && rawTransform.length >= 6
                ? [
                      Number(rawTransform[0]),
                      Number(rawTransform[1]),
                      Number(rawTransform[2]),
                      Number(rawTransform[3]),
                      Number(rawTransform[4]),
                      Number(rawTransform[5])
                  ]
                : decomposedAffineToAffine(
                      (asRecord(rawTransform) ?? {}) as Parameters<
                          typeof decomposedAffineToAffine
                      >[0]
                  );
        if (xOffset !== 0) {
            affine[4] += xOffset;
        }
        return {
            reference: record.reference,
            transform: affine.map(round)
        };
    }
    const nodes = Array.isArray(record.nodes) ? record.nodes : [];
    return {
        closed: record.closed !== false,
        nodes: nodes.map((node) => {
            const point = asRecord(node) ?? {};
            const x = typeof point.x === 'number' ? point.x + xOffset : point.x;
            return [
                round(x),
                round(point.y),
                String(point.nodetype ?? point.type ?? ''),
                point.smooth === true ? 1 : 0
            ];
        })
    };
}

/** Width, shapes and anchors of a drawing (model object or JSON), or null. */
export function canonicalDrawing(drawing: unknown): CanonicalDrawing | null {
    let record = asRecord(drawing);
    // A model drawing gives a view of the font data, and that gives plain
    // values at once; read one by one, each value is a call into Rust.
    while (typeof record?.toJSON === 'function') {
        record = asRecord((record.toJSON as () => unknown)());
    }
    if (!record) {
        return null;
    }
    const xOffset =
        record._offsetApplied === true
            ? 0
            : typeof record.offset === 'number' &&
                Number.isFinite(record.offset)
              ? record.offset
              : 0;
    return {
        width: typeof record.width === 'number' ? round(record.width) : null,
        shapes: (Array.isArray(record.shapes) ? record.shapes : [])
            .map((shape) => canonicalShape(shape, xOffset))
            .filter((shape): shape is CanonicalShape => shape !== null),
        anchors: (Array.isArray(record.anchors) ? record.anchors : [])
            .map((anchor): [string, number, number] => {
                const point = asRecord(anchor) ?? {};
                const x =
                    typeof point.x === 'number' ? point.x + xOffset : point.x;
                return [String(point.name ?? ''), round(x), round(point.y)];
            })
            .sort((left, right) => left[0].localeCompare(right[0]))
    };
}

/** Where two drawings first differ, in words, or null when they match. */
export function describeDrawingDifference(
    left: CanonicalDrawing | null,
    right: CanonicalDrawing | null
): string | null {
    if (!left || !right) {
        return left === right
            ? null
            : `${left ? 'only left' : 'only right'} exists`;
    }
    if (left.width !== right.width) {
        return `width ${left.width} vs ${right.width}`;
    }
    const shapeCount = Math.max(left.shapes.length, right.shapes.length);
    for (let index = 0; index < shapeCount; index += 1) {
        const a = JSON.stringify(left.shapes[index] ?? null);
        const b = JSON.stringify(right.shapes[index] ?? null);
        if (a !== b) {
            return `shape ${index}: ${a.slice(0, 300)} vs ${b.slice(0, 300)}`;
        }
    }
    const anchorsLeft = JSON.stringify(left.anchors);
    const anchorsRight = JSON.stringify(right.anchors);
    if (anchorsLeft !== anchorsRight) {
        return `anchors ${anchorsLeft} vs ${anchorsRight}`;
    }
    return null;
}

/**
 * `w<width> #<hash>` of a drawing's canonical form, so the model's and the
 * documents' fingerprints of one drawing compare; `-` for a missing drawing.
 */
export function drawingFingerprint(drawing: unknown): string {
    const canonical = canonicalDrawing(drawing);
    if (!canonical) {
        return '-';
    }
    return `w${canonical.width} #${hashString(JSON.stringify(canonical))}`;
}
