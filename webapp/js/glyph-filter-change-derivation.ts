import { isRecord } from './type-guards';
/**
 * Derive filter-facing semantic events from committed change-bridge entries.
 *
 * The change bridge records dotted paths such as
 * `glyphs.A:layers.<id>:shapes.0.nodes.1.x` (colon separators protect glyph
 * names and drawing IDs that themselves contain dots). This module maps those
 * paths onto the stable `GlyphFilterEventType` contract. It does **not** emit
 * `glyph.compatibility.changed`; that event is produced separately when
 * `Glyph.isCompatible` toggles (see GlyphOverviewFilterManager).
 */

import type {
    GlyphFilterChange,
    GlyphFilterEventType
} from './glyph-filter-events';
import { getPathSegments, unpackReplayValue } from './change-log';

/** Minimal committed-entry shape needed for filter event derivation. */
export interface GlyphFilterCommittedEntry {
    path: string;
    op: string;
    oldValue?: unknown;
    newValue?: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
}

export interface GlyphFilterEntryDerivation {
    /** Concrete filter events implied by this entry alone. */
    changes: GlyphFilterChange[];
    /**
     * Glyphs whose outline-compatibility boolean may have changed as a
     * result of this entry. The host rechecks `Glyph.isCompatible` and
     * emits `glyph.compatibility.changed` only on an actual toggle.
     */
    compatibilityCheckGlyphNames: string[];
    /** True when the font station list changed (may affect every glyph). */
    stationsChanged: boolean;
    /** Host-owned glyph identity changes; never exposed in EVENT_TYPES. */
    lifecycleChanges: GlyphFilterLifecycleChange[];
}

export type GlyphFilterLifecycleChange =
    | { kind: 'created'; glyphName: string }
    | { kind: 'deleted'; glyphName: string }
    | { kind: 'renamed'; glyphName: string; previousGlyphName: string };

const METRICS_KEY_SUFFIXES = [
    '.format_specific.metric_left',
    '.format_specific.metric_right',
    '.format_specific.com.schriftgestalt.Glyphs.metricLeft',
    '.format_specific.com.schriftgestalt.Glyphs.metricRight'
] as const;

/** First Unicode scalar from a codepoints value, if any. */
function firstCodepoint(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (Array.isArray(value) && typeof value[0] === 'number') {
        return value[0];
    }
    return null;
}

/** True when a shape value looks like a component instance. */
export function isComponentShapeValue(value: unknown): boolean {
    if (!isRecord(value)) {
        return false;
    }
    if (typeof value.reference === 'string') {
        return true;
    }
    const wrapped = value.Component;
    return isRecord(wrapped) && typeof wrapped.reference === 'string';
}

/** True when a shape value looks like a path contour. */
export function isPathShapeValue(value: unknown): boolean {
    if (!isRecord(value)) {
        return false;
    }
    if (Array.isArray(value.nodes)) {
        return true;
    }
    const wrapped = value.Path;
    return isRecord(wrapped) && Array.isArray(wrapped.nodes);
}

function drawingMetadata(
    glyphName: string,
    drawingId: string | undefined
): Record<string, string | string[]> {
    if (!drawingId) {
        return { glyphName };
    }
    return { glyphName, drawingIds: [drawingId] };
}

function classifyShapesArrayContents(value: unknown): {
    hasPaths: boolean;
    hasComponents: boolean;
} {
    if (!Array.isArray(value)) {
        return { hasPaths: false, hasComponents: false };
    }
    let hasPaths = false;
    let hasComponents = false;
    for (const shape of value) {
        if (isComponentShapeValue(shape)) {
            hasComponents = true;
        } else if (isPathShapeValue(shape)) {
            hasPaths = true;
        }
    }
    return { hasPaths, hasComponents };
}

function singleSubtreeEvent(
    metadata: Record<string, string | string[]>,
    type: GlyphFilterEventType,
    mayAffectCompatibility: boolean
): {
    changes: GlyphFilterChange[];
    mayAffectCompatibility: boolean;
} {
    return { changes: [{ type, metadata }], mayAffectCompatibility };
}

/**
 * Classify a committed entry under `glyphs.<name>.layers.<id>…`.
 * Returns semantic events for the touched subtree; never emits compatibility.
 */
function deriveDrawingSubtreeChanges(
    glyphName: string,
    drawingId: string | undefined,
    rest: string[],
    entry: GlyphFilterCommittedEntry
): {
    changes: GlyphFilterChange[];
    mayAffectCompatibility: boolean;
} {
    const changes: GlyphFilterChange[] = [];
    const meta = drawingMetadata(glyphName, drawingId);
    const field = rest[0];

    // Whole-drawing write / structural drawing add-remove.
    if (!field) {
        changes.push({ type: 'glyph.drawings.changed', metadata: meta });
        const unpackedOld = unpackReplayValue(
            entry.replayOldValue ?? entry.oldValue
        );
        const unpackedNew = unpackReplayValue(
            entry.replayNewValue ?? entry.newValue
        );
        for (const snapshot of [unpackedOld, unpackedNew]) {
            if (!isRecord(snapshot)) {
                continue;
            }
            const shapeInfo = classifyShapesArrayContents(snapshot.shapes);
            if (shapeInfo.hasPaths) {
                changes.push({ type: 'glyph.paths.changed', metadata: meta });
            }
            if (shapeInfo.hasComponents) {
                changes.push({
                    type: 'glyph.components.changed',
                    metadata: meta
                });
            }
            if (Array.isArray(snapshot.anchors) && snapshot.anchors.length) {
                changes.push({ type: 'glyph.anchors.changed', metadata: meta });
            }
            if (Array.isArray(snapshot.guides) && snapshot.guides.length) {
                changes.push({ type: 'glyph.guides.changed', metadata: meta });
            }
            if ('width' in snapshot) {
                changes.push({ type: 'glyph.metrics.changed', metadata: meta });
            }
            if ('location' in snapshot) {
                changes.push({
                    type: 'glyph.drawing.location.changed',
                    metadata: meta
                });
            }
        }
        // Drawing membership always can affect the compatibility set.
        return { changes, mayAffectCompatibility: true };
    }

    switch (field) {
        case 'location':
            return singleSubtreeEvent(
                meta,
                'glyph.drawing.location.changed',
                false
            );
        case 'width':
            return singleSubtreeEvent(meta, 'glyph.metrics.changed', false);
        case 'anchors':
            // Fingerprints include anchor names, so compatibility may toggle.
            return singleSubtreeEvent(meta, 'glyph.anchors.changed', true);
        case 'guides':
            return singleSubtreeEvent(meta, 'glyph.guides.changed', false);
        case 'format_specific':
            return METRICS_KEY_SUFFIXES.some((suffix) =>
                entry.path.endsWith(suffix)
            )
                ? singleSubtreeEvent(meta, 'glyph.metrics-key.changed', false)
                : { changes, mayAffectCompatibility: false };
        case 'shapes':
            return deriveShapesSubtreeChanges(meta, rest.slice(1), entry);
        default:
            // Unknown drawing field: treat as a structural drawing change.
            return singleSubtreeEvent(meta, 'glyph.drawings.changed', true);
    }
}

/**
 * Classify edits under `…shapes…` into path vs component semantic events.
 */
function deriveShapesSubtreeChanges(
    meta: Record<string, string | string[]>,
    rest: string[],
    entry: GlyphFilterCommittedEntry
): {
    changes: GlyphFilterChange[];
    mayAffectCompatibility: boolean;
} {
    const changes: GlyphFilterChange[] = [];

    const unpackedOld = unpackReplayValue(
        entry.replayOldValue ?? entry.oldValue
    );
    const unpackedNew = unpackReplayValue(
        entry.replayNewValue ?? entry.newValue
    );

    // Entire shapes array replaced.
    if (rest.length === 0) {
        const oldInfo = classifyShapesArrayContents(unpackedOld);
        const newInfo = classifyShapesArrayContents(unpackedNew);
        if (oldInfo.hasPaths || newInfo.hasPaths) {
            changes.push({ type: 'glyph.paths.changed', metadata: meta });
        }
        if (oldInfo.hasComponents || newInfo.hasComponents) {
            changes.push({ type: 'glyph.components.changed', metadata: meta });
        }
        // Ambiguous empty→empty: still signal paths as the safer default for
        // outline-affecting shape-list churn when typed content is unknown.
        if (changes.length === 0) {
            changes.push({ type: 'glyph.paths.changed', metadata: meta });
        }
        return { changes, mayAffectCompatibility: true };
    }

    // Normalize wrapped Path/Component containers:
    //   shapes.0.transform
    //   shapes.0.Component.transform
    //   shapes.0.Path.nodes.0.x
    let shapeProperty = rest[1];
    if (shapeProperty === 'Component' || shapeProperty === 'Path') {
        shapeProperty = rest[2] || shapeProperty;
    }

    // shapes.<index> add/remove/replace without a deeper property.
    if (!shapeProperty) {
        const values = [unpackedOld, unpackedNew];
        const touchedComponent = values.some(isComponentShapeValue);
        const touchedPath = values.some(isPathShapeValue);
        if (touchedComponent) {
            changes.push({ type: 'glyph.components.changed', metadata: meta });
        }
        if (touchedPath || (!touchedComponent && !touchedPath)) {
            // Untyped shape write still counts as path geometry churn when we
            // cannot prove it is a component.
            changes.push({ type: 'glyph.paths.changed', metadata: meta });
        }
        return { changes, mayAffectCompatibility: true };
    }

    switch (shapeProperty) {
        case 'reference':
            return singleSubtreeEvent(
                meta,
                'glyph.component.reference.changed',
                true
            );
        case 'transform':
            // Transforms are excluded from outline fingerprints.
            return singleSubtreeEvent(
                meta,
                'glyph.component.transform.changed',
                false
            );
        case 'nodes':
        case 'closed':
        case 'format_specific':
        case 'Path':
            return singleSubtreeEvent(meta, 'glyph.paths.changed', true);
        case 'Component':
            return singleSubtreeEvent(meta, 'glyph.components.changed', true);
        default:
            // Nested property on an existing shape: classify by old/new shape
            // when available, otherwise assume path geometry.
            return singleSubtreeEvent(
                meta,
                isComponentShapeValue(unpackedOld) ||
                    isComponentShapeValue(unpackedNew)
                    ? 'glyph.components.changed'
                    : 'glyph.paths.changed',
                true
            );
    }
}

/**
 * Map one committed change-log entry to filter events and compatibility hints.
 *
 * Committed paths use colon separators at glyph-name and drawing-id boundaries
 * (`glyphs.A:layers.<id>:anchors.0`). Always parse with `getPathSegments` —
 * never `path.split('.')`, which breaks on those separators.
 */
export function deriveGlyphFilterChangesFromCommittedEntry(
    entry: GlyphFilterCommittedEntry,
    options?: {
        stationIds?: string[];
    }
): GlyphFilterEntryDerivation {
    const path = getPathSegments(entry.path);
    const result: GlyphFilterEntryDerivation = {
        changes: [],
        compatibilityCheckGlyphNames: [],
        stationsChanged: false,
        lifecycleChanges: []
    };

    if (path[0] === 'masters') {
        // Kerning lives on stations but cannot change outline compatibility;
        // treating it as a station change rechecked every glyph per kern edit.
        result.stationsChanged = path[2] !== 'kerning';
        return result;
    }

    if (path[0] !== 'glyphs' || !path[1]) {
        return result;
    }

    const glyphName = path[1];

    if (path.length === 2 && (entry.op === 'add' || entry.op === 'remove')) {
        result.lifecycleChanges.push({
            kind: entry.op === 'add' ? 'created' : 'deleted',
            glyphName
        });
        return result;
    }

    const field = path[2];
    switch (field) {
        case 'name':
            result.lifecycleChanges.push({
                kind: 'renamed',
                glyphName: String(entry.newValue || glyphName),
                previousGlyphName: String(entry.oldValue || glyphName)
            });
            break;
        case 'codepoints':
            result.changes.push({
                type: 'glyph.unicode.changed',
                metadata: {
                    glyphName,
                    unicode: firstCodepoint(entry.newValue),
                    previousUnicode: firstCodepoint(entry.oldValue)
                }
            });
            break;
        case 'category':
            result.changes.push({
                type: 'glyph.category.changed',
                metadata: { glyphName }
            });
            break;
        case 'exported':
            result.changes.push({
                type: 'glyph.export.changed',
                metadata: { glyphName }
            });
            break;
        case 'production_name':
            result.changes.push({
                type: 'glyph.production-name.changed',
                metadata: { glyphName }
            });
            break;
        case 'format_specific':
            if (
                METRICS_KEY_SUFFIXES.some((suffix) =>
                    entry.path.endsWith(suffix)
                )
            ) {
                result.changes.push({
                    type: 'glyph.metrics-key.changed',
                    metadata: { glyphName }
                });
            }
            break;
        case 'layers': {
            const drawingId = path[3];
            // glyphs.<name>.layers (rare bulk write) or glyphs.<name>.layers.<id> add/remove
            if (
                !drawingId ||
                (path.length === 4 &&
                    (entry.op === 'add' || entry.op === 'remove'))
            ) {
                result.changes.push({
                    type: 'glyph.drawings.changed',
                    metadata: drawingMetadata(glyphName, drawingId)
                });
                result.compatibilityCheckGlyphNames.push(glyphName);
                break;
            }
            const drawingResult = deriveDrawingSubtreeChanges(
                glyphName,
                drawingId,
                path.slice(4),
                entry
            );
            result.changes.push(...drawingResult.changes);
            if (drawingResult.mayAffectCompatibility) {
                result.compatibilityCheckGlyphNames.push(glyphName);
            }
            break;
        }
    }

    return result;
}

/** Deduplicate filter changes by type + metadata identity. */
export function dedupeGlyphFilterChanges(
    changes: readonly GlyphFilterChange[]
): GlyphFilterChange[] {
    const deduplicated = new Map<string, GlyphFilterChange>();
    for (const change of changes) {
        deduplicated.set(
            `${change.type}:${JSON.stringify(change.metadata)}`,
            change
        );
    }
    return [...deduplicated.values()];
}
