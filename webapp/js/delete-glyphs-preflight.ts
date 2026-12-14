/**
 * Pure helpers for glyph-deletion preflight and feature-code cleanup.
 * Font.preflightDeleteGlyphs / Font.deleteGlyphs own font access.
 *
 * Feature/prefix cleanup is intentionally NOT a FEA parser: it comments out
 * individual source lines that contain deleted glyph-name tokens. That keeps
 * `feature tag { ... }` wrappers intact (unlike `;`-statement deletion).
 */

import { getRustDocBackend } from './rust-doc-store';

export type GlyphDeleteFeatureLine = {
    lineNumber: number;
    text: string;
};

export type GlyphDeleteFeatureHit = {
    kind: 'feature' | 'class' | 'prefix';
    name: string;
    lines: GlyphDeleteFeatureLine[];
};

export type GlyphDeleteMetricsHit = {
    glyphName: string;
    leftKey: string | null;
    rightKey: string | null;
};

export type GlyphDeleteKernStationColumn = {
    id: string;
    label: string;
};

export type GlyphDeleteKernPair = {
    left: string;
    right: string;
    /** Parallel to GlyphDeletePreflight.kerningMasters; null = no value at that station. */
    values: Array<number | null>;
    /** True when deleteGlyphs will remove this pair (not merely drop a class member). */
    willRemove: boolean;
};

export type GlyphDeletePreflight = {
    /** Glyph-name tokens in features, classes, and prefixes. */
    featureReferences: number;
    /** Metrics keys that resolve to a deleted glyph. */
    metricsKeyReferences: number;
    /** Component instances on surviving glyphs that reference a deleted glyph. */
    componentReferences: number;
    /** Unique LTR+RTL kerning pairs that will be removed. */
    kerningPairReferences: number;
    /** Feature/class/prefix blocks with affected source lines. */
    featureHits: GlyphDeleteFeatureHit[];
    /** Surviving glyphs whose metrics keys reference deleted glyphs. */
    metricsHits: GlyphDeleteMetricsHit[];
    /** Surviving glyphs that host component refs to deleted glyphs. */
    componentGlyphNames: string[];
    /** Station columns for kerning preview tables. */
    kerningStations: GlyphDeleteKernStationColumn[];
    /** Unique LTR kerning pairs that will be removed. */
    kerningLtrHits: GlyphDeleteKernPair[];
    /** Unique RTL kerning pairs that will be removed. */
    kerningRtlHits: GlyphDeleteKernPair[];
};

function normalizeKernGroupName(groupName: string): string {
    return groupName.startsWith('@') ? groupName.slice(1) : groupName;
}

/**
 * Kerning side keys for delete preflight / cleanup.
 *
 * - related*: glyph names + every `@class` containing a deleted glyph (preview).
 * - removed*: glyph names + `@class` keys for classes that become empty after
 *   removing deleted members (pairs that deleteGlyphs actually drops).
 */
export function buildAffectedKerningKeys(
    deletedNames: ReadonlySet<string>,
    firstGroups: Record<string, string[]> | undefined,
    secondGroups: Record<string, string[]> | undefined
): {
    relatedLeftKeys: Set<string>;
    relatedRightKeys: Set<string>;
    removedLeftKeys: Set<string>;
    removedRightKeys: Set<string>;
} {
    const relatedLeftKeys = new Set<string>(deletedNames);
    const relatedRightKeys = new Set<string>(deletedNames);
    const removedLeftKeys = new Set<string>(deletedNames);
    const removedRightKeys = new Set<string>(deletedNames);

    const addClassKeys = (
        groups: Record<string, string[]> | undefined,
        related: Set<string>,
        removed: Set<string>
    ) => {
        for (const [groupName, members] of Object.entries(groups || {})) {
            if (!Array.isArray(members)) {
                continue;
            }
            if (!members.some((member) => deletedNames.has(member))) {
                continue;
            }
            const classKey = `@${normalizeKernGroupName(groupName)}`;
            related.add(classKey);
            const remaining = members.filter(
                (member) => !deletedNames.has(member)
            );
            if (remaining.length === 0) {
                removed.add(classKey);
            }
        }
    };

    addClassKeys(firstGroups, relatedLeftKeys, removedLeftKeys);
    addClassKeys(secondGroups, relatedRightKeys, removedRightKeys);
    return {
        relatedLeftKeys,
        relatedRightKeys,
        removedLeftKeys,
        removedRightKeys
    };
}

function forEachKerningEntry(
    kerning: unknown,
    acceptMap: boolean,
    onPair: (left: string, right: string, value: number) => void
): void {
    if (!kerning || typeof kerning !== 'object') {
        return;
    }
    const entries: Iterable<[unknown, unknown]> =
        acceptMap && kerning instanceof Map
            ? kerning.entries()
            : Object.entries(kerning as Record<string, unknown>);
    for (const [rawKey, value] of entries) {
        const key = String(rawKey);
        if (typeof value === 'number') {
            const separator = key.indexOf(':');
            if (separator < 0) {
                continue;
            }
            onPair(key.slice(0, separator), key.slice(separator + 1), value);
            continue;
        }
        if (!value || typeof value !== 'object') {
            continue;
        }
        const rowEntries: Iterable<[unknown, unknown]> =
            acceptMap && value instanceof Map
                ? value.entries()
                : Object.entries(value as Record<string, unknown>);
        for (const [right, pairValue] of rowEntries) {
            if (typeof pairValue === 'number') {
                onPair(key, String(right), pairValue);
            }
        }
    }
}

/**
 * Walk nested or flat kerning maps. Flat entries use "left:right" keys.
 */
export function forEachKerningPair(
    kerning: unknown,
    onPair: (left: string, right: string, value: number) => void
): void {
    forEachKerningEntry(kerning, false, onPair);
}

export function kerningPairIsAffected(
    left: string,
    right: string,
    leftKeys: ReadonlySet<string>,
    rightKeys: ReadonlySet<string>
): boolean {
    return leftKeys.has(left) || rightKeys.has(right);
}

/** Convert nested `{left: {right: n}}` maps to `"left:right"` pair keys. */
export function flattenKerningMap(kerning: unknown): Record<string, number> {
    const next: Record<string, number> = {};
    forEachKerningEntry(kerning, true, (left, right, value) => {
        next[`${left}:${right}`] = value;
    });
    return next;
}

/**
 * Drop pairs whose left/right keys are affected by a glyph deletion.
 * Storage is always flat `"left:right"` → number.
 */
export function filterKerningMap(
    kerning: unknown,
    leftKeys: ReadonlySet<string>,
    rightKeys: ReadonlySet<string>
): Record<string, number> {
    const next: Record<string, number> = {};
    forEachKerningPair(kerning, (left, right, value) => {
        if (kerningPairIsAffected(left, right, leftKeys, rightKeys)) {
            return;
        }
        next[`${left}:${right}`] = value;
    });
    return next;
}

function deletedNamesJson(deletedNames: ReadonlySet<string>): string {
    return JSON.stringify(Array.from(deletedNames));
}

function requirePreflightWasm() {
    const wasm = getRustDocBackend();
    if (!wasm?.core_count_deleted_glyph_tokens_in_feature_code) {
        throw new Error('Rust WASM preflight helpers are not loaded.');
    }
    return wasm;
}

/** Count glyph-name tokens (not comments or @classes) that match deleted names. */
export function countDeletedGlyphTokensInFeatureCode(
    code: string,
    deletedNames: ReadonlySet<string>
): number {
    if (!code || deletedNames.size === 0) return 0;
    return requirePreflightWasm()
        .core_count_deleted_glyph_tokens_in_feature_code!(
        code,
        deletedNamesJson(deletedNames)
    );
}

/**
 * Collect 1-based source lines (outside featureNames) that reference deleted
 * glyph names. Used for delete-confirm preview panels.
 */
export function collectFeatureLinesReferencingDeletedGlyphs(
    code: string,
    deletedNames: ReadonlySet<string>
): GlyphDeleteFeatureLine[] {
    if (!code || deletedNames.size === 0) return [];
    return JSON.parse(
        requirePreflightWasm()
            .core_collect_feature_lines_referencing_deleted_glyphs!(
            code,
            deletedNamesJson(deletedNames)
        )
    ) as GlyphDeleteFeatureLine[];
}

export function featureCodeReferencesDeletedGlyph(
    code: string,
    deletedNames: ReadonlySet<string>
): boolean {
    if (!code || deletedNames.size === 0) return false;
    return requirePreflightWasm().core_feature_code_references_deleted_glyph!(
        code,
        deletedNamesJson(deletedNames)
    );
}

/**
 * Remove deleted glyph-name tokens from class source (space-separated lists).
 * Preserves comments and @class references; collapses leftover whitespace.
 */
export function stripDeletedGlyphTokensFromClassCode(
    code: string,
    deletedNames: ReadonlySet<string>
): string {
    return requirePreflightWasm()
        .core_strip_deleted_glyph_tokens_from_class_code!(
        code,
        deletedNamesJson(deletedNames)
    );
}

/**
 * Comment out feature/prefix source lines that reference deleted glyphs.
 * Line-based (not `;`-statement-based) so `feature tag {` headers stay intact.
 * Skips `featureNames { }` sections (localized names/descriptions).
 */
export function commentOutFeatureLinesReferencingDeletedGlyphs(
    code: string,
    deletedNames: ReadonlySet<string>
): string {
    if (!code || deletedNames.size === 0) return code;
    return requirePreflightWasm()
        .core_comment_out_feature_lines_referencing_deleted_glyphs!(
        code,
        deletedNamesJson(deletedNames)
    );
}
